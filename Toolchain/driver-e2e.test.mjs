#!/usr/bin/env node
/*
 * End-to-end driver test for the real stack:
 *   host input -> DeviceBus mailbox -> real .zo drivers (kbd/mouse/inputdev)
 *   -> service 171 inputHub -> kernel console/shell (and legacy input-ring fallback).
 *
 * The test builds fresh artifacts in a temporary work directory:
 *   - current guest kernel/firmware/drivers with the current obrc;
 *   - current TypeScript Board/Memory/Cpu/Core/Gpu host dispatchers with esbuild;
 *   - the preserved headless Machine.mjs harness (patched in the temp copy only).
 *
 * Each boot scenario runs in its own Node child process so kernel/host workers
 * are always torn down cleanly between boots.  No product Root/binaries are
 * modified.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import WebSocket from "ws";
import { build } from "esbuild";
import {
  firmwareTargets,
  formatDriverMeta,
  formatDriversIndex,
  guestTargets,
  kernelTarget,
  kernelZbinArgs,
} from "./Build/Plan.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const obrc = path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
const lib = path.join(repo, "Compiler/ObrCompiler/lib");
const memoryDir = path.join(repo, "ZerOS-PRO/Hardware/Memory");
const boardDir = path.join(repo, "ZerOS-PRO/Hardware/Motherboard");
const preservedWork = process.env.ZEROS_E2E_PRESERVED_WORK
  ? path.resolve(repo, process.env.ZEROS_E2E_PRESERVED_WORK)
  : path.join(repo, "dev/Debug/ZAP-Rewrite/20261226-w60-final-closeout/scaling/nonblocking/work");
const srcBuild = path.join(preservedWork, "headless");
const productRoot = process.env.ZEROS_E2E_PRODUCT_ROOT
  ? path.resolve(repo, process.env.ZEROS_E2E_PRODUCT_ROOT)
  : path.join(repo, "ZerOS-PRO/Hardware/Nas/Root");
const RESULT_PREFIX = "##ZEROS_DRIVER_E2E_RESULT##";
const DRIVER_NAMES = ["kbd", "mouse", "inputdev"];
/* Full legacy shell/console glyph UX is reported with a p99<=50 ms sanity ceiling
   (driver data-path target and control-plane gates are 1 ms / 5 ms). */
const KEY_P95_LIMIT_MS = 50;
const KEY_P99_LIMIT_MS = 50;
const KEY_MAX_LIMIT_MS = 1000;
const TARGET_P99_LIMIT_MS = 1;
const CONTROL_P99_LIMIT_MS = 5;
const BOOT_TIMEOUT_MS = Number(process.env.ZEROS_E2E_BOOT_TIMEOUT_MS ?? 120000);
const LATENCY_BOUNDARY = "glyph UX: start=performance.now() immediately before session.sendKeyDown(4,0)/"
  + "sendTextCommit('b'); end=first readback observation of the new trailing glyph in the active console prompt row "
  + "(single-row cell read from the console grid); includes legacy shell/console echo and readback polling; excludes GPU scanout";
const TARGET_LATENCY_BOUNDARY = "default input target: start=performance.now() immediately before "
  + "session.sendKeyUp(4,0); end=first Board-worker snapshot observation of the DeviceBus H2G mailbox producer advance "
  + "for default virtual keyboard slot 0; includes host queue serialization, board worker publish and mailbox visibility "
  + "polling; excludes guest driver consumption";
const CONTROL_LATENCY_BOUNDARY = "control plane: elapsed across one live DeviceBus insert+update+remove cycle on slot 15 "
  + "through the real board worker (validation, generation/hotplug sequence updates, mailbox reset and guest wake); "
  + "no matching driver metadata is installed for that test slot";

class LargeFrameWebSocket extends WebSocket {
  constructor(url) {
    super(url, { maxPayload: 536870912 + 1024, perMessageDeflate: false });
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function stringify(value) {
  return JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? item.toString() : item));
}

async function waitFor(predicate, label, timeout = 30000, interval = 10) {
  const started = performance.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (performance.now() - started > timeout) {
      throw new Error(`timeout after ${String(timeout)} ms waiting for ${label}`);
    }
    if (interval <= 0) {
      await new Promise((resolve) => setImmediate(resolve));
    } else {
      await sleep(interval);
    }
  }
}

function runTool(tool, args, cwd, timeout = 600000, env = process.env) {
  const result = spawnSync(tool, args, {
    cwd,
    env,
    encoding: "utf8",
    windowsHide: true,
    timeout,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0 || result.error !== undefined) {
    throw new Error(
      `${path.basename(tool)} ${args.join(" ")} failed (status=${String(result.status)}):\n`
      + `${result.stdout ?? ""}\n${result.stderr ?? ""}\n${result.error?.message ?? ""}`,
    );
  }
  return result;
}

function patchHostNasBridge(text) {
  if (text.includes("NasVerbStatx")) return { text, patched: false };
  const withPath = /const withPath = verb === NasVerbStat \|\| verb === NasVerbStat64 \|\| verb === NasVerbOpen \|\| verb === NasVerbMkdir \|\| verb === NasVerbRemove \|\| verb === NasVerbRename \|\| verb === NasVerbReaddir \|\| verb === NasVerbUtime \|\| verb === NasVerbMeta;/u;
  if (!withPath.test(text)) return null;
  let out = text.replace(
    withPath,
    "const withPath = verb === NasVerbStat || verb === NasVerbStat64 || verb === NasVerbOpen || verb === NasVerbMkdir || verb === NasVerbRemove || verb === NasVerbRename || verb === NasVerbReaddir || verb === NasVerbUtime || verb === NasVerbMeta || verb === 17 || verb === 18 || verb === 19 || verb === 20 || verb === 21;",
  );
  const renameBranch = /(\n([ \t]*))\} else if \(verb === NasVerbRename\) \{/u;
  if (!renameBranch.test(out)) return null;
  out = out.replace(renameBranch, (match, lead, indent) => [
    `${lead}} else if (verb === 18 || verb === 19 || verb === 21) {`,
    `${indent}  const second = takePath(request, first.next);`,
    `${indent}  if (second === null) {`,
    `${indent}    return { status: NasStatusBadName, bytes: empty };`,
    `${indent}  }`,
    `${indent}  if (verb !== 19 && second.next !== request.length) {`,
    `${indent}    return { status: NasStatusBadArgument, bytes: empty };`,
    `${indent}  }`,
    `${indent}  if (verb === 19 && request.length - second.next > TransferCeil) {`,
    `${indent}    return { status: NasStatusTooLong, bytes: empty };`,
    `${indent}  }`,
    `${lead}} else if (verb === NasVerbRename) {`,
  ].join("\n"));
  return { text: out, patched: true };
}

function relativeImport(fromDir, targetWithoutExt) {
  let rel = path.relative(fromDir, targetWithoutExt).split(path.sep).join("/");
  if (!rel.startsWith(".")) rel = `./${rel}`;
  return rel;
}

function readAllFilesRecursive(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...readAllFilesRecursive(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function removeDirWithRetries(dir) {
  if (!dir || !fs.existsSync(dir)) return;
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 125 });
}

async function registerTempBinMeta(rootDir, guestPath) {
  const metaPath = path.join(rootDir, ".zeros-meta.json");
  const metadata = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  const state = metadata.__zeros_state__ ?? { nextIno: 1 };
  if (!Number.isInteger(state.nextIno) || state.nextIno < 1) state.nextIno = 1;
  const ino = state.nextIno;
  state.nextIno = ino + 1;
  metadata.__zeros_state__ = state;
  const context = "system_u:object_r:bin_t:s0";
  metadata[guestPath] = {
    ino,
    dev: 2,
    context,
    defaultContext: context,
    xattrs: {},
    generation: 1,
    mode: 0o755,
    uid: 0,
    gid: 0,
  };
  const ordered = {};
  for (const key of Object.keys(metadata).sort((left, right) => left.localeCompare(right, "en"))) {
    ordered[key] = metadata[key];
  }
  fs.writeFileSync(metaPath, `${JSON.stringify(ordered)}\n`, "utf8");
}

const HANDOVER_PROBE_SOURCE = `#VERSION 2
#DYN
import obr.sys.print;
import obr.sys.os;
import obr.proc.proc;
import obr.proc.exit;
import memory;

deRfun putNum(long home, long value): void {
  if (value < 0L) {
    obr::print::byte(home, 45L);
    value = 0L - value;
  }
  long div = 1L;
  long temp = value;
  while (temp >= 10L) {
    temp = temp / 10L;
    div = div * 10L;
  }
  long rest = value;
  while (div > 0L) {
    obr::print::byte(home, 48L + rest / div % 10L);
    rest = rest % div;
    div = div / 10L;
  }
}

deRfun main(): int {
  long home = obr::proc::home();
  memory::store64(2L, home + 64L);
  long len = obr::os::svc(57L);
  memory::store64(0L, home + 128L);
  obr::print::text(home, "hstate len ");
  putNum(home, len);
  if (len >= 8L) {
    obr::print::text(home, " frame ");
    putNum(home, memory::load64(home + 131072L));
  }
  if (len >= 24L) {
    obr::print::text(home, " x ");
    putNum(home, memory::load64(home + 131136L));
    obr::print::text(home, " y ");
    putNum(home, memory::load64(home + 131200L));
  }
  obr::print::text(home, "\\n");
  obr::print::flush(home);
  obr::exit::once(0);
  return 0;
}
`;

async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/*
 * Build a fresh disposable work tree.  Root is copied exactly once from the
 * read-only product Root; all mutable artifacts are written only under work.
 */
async function buildWork() {
  assert.ok(fs.existsSync(obrc), `obrc not found at ${obrc}`);
  assert.ok(fs.existsSync(srcBuild), `preserved headless assets not found at ${srcBuild}`);
  assert.ok(fs.existsSync(path.join(srcBuild, "Machine.mjs")), "preserved Machine.mjs missing");
  assert.ok(fs.existsSync(productRoot), `product Root not found at ${productRoot}`);

  const tmpBase = path.join(repo, "dev", "tmp");
  fs.mkdirSync(tmpBase, { recursive: true });
  const work = fs.mkdtempSync(path.join(tmpBase, "driver-e2e-"));
  const rootDir = path.join(work, "Root");
  const firmwareDir = path.join(work, "firmware");
  const outBuild = path.join(work, "headless");
  console.log(`[driver-e2e] work=${work}`);

  try {
    console.log("[driver-e2e] copying product Root into temp work tree...");
    fs.cpSync(productRoot, rootDir, { recursive: true });
    // Never mix a fresh kernel with a pre-upgrade prompt or line-editor ABI.
    // Profile and history changes are confined to this disposable guest.
    for (const target of guestTargets(repo).filter(t => ['os/sh', 'lib/obr.text.line'].includes(t.id))) {
      const output = path.join(rootDir, target.id);
      runTool(obrc, [...target.sources, '--legacy', ...target.flags, '-o', output], work);
    }
    fs.writeFileSync(path.join(rootDir, 'etc', 'shrc'), 'SH_THEME=classic\nunset PS1\nHISTFILE=/dev/null\n');
    fs.rmSync(path.join(rootDir, 'home', 'root', '.shrc'), { force: true });
    fs.rmSync(path.join(rootDir, "tmp", "boot.log"), { force: true });
    fs.writeFileSync(
      path.join(rootDir, "etc", "init.conf"),
      [
        "# driver e2e",
        "[console-shell]",
        "exec=/os/sh",
        "user=0",
        "group=0",
        "console=1",
        "restart=never",
        "enabled=yes",
        "",
      ].join("\n"),
      "utf8",
    );

    console.log("[driver-e2e] compiling current guest kernel...");
    const kernel = kernelTarget(repo);
    const kernelPlan = path.join(work, "kernel-plan.json");
    fs.writeFileSync(
      kernelPlan,
      JSON.stringify({
        id: "kernel",
        sources: kernel.sources.map((item) => path.resolve(item)),
        includes: kernel.includes.map((item) => path.resolve(item)),
        linkFlags: kernel.linkFlags,
        output: path.join(rootDir, "kernel", "start"),
        zbinArgs: kernelZbinArgs,
      }),
      "utf8",
    );
    runTool(
      process.execPath,
      [
        path.join(repo, "ZerOS-PRO/Hardware/Nas/Server/build-kernel.mjs"),
        "--zbin",
        "--cache-dir",
        path.join(repo, ".cache", "zbin"),
        "--verbose",
      ],
      repo,
      1500000,
      { ...process.env, ZEROS_ZBIN_KERNEL_PLAN: kernelPlan },
    );

    console.log("[driver-e2e] compiling current firmware...");
    fs.mkdirSync(firmwareDir, { recursive: true });
    const programs = new Map();
    for (const target of firmwareTargets(repo)) {
      const output = path.join(firmwareDir, target.id);
      runTool(
        obrc,
        [
          ...target.sources,
          "--legacy",
          ...target.flags.filter((flag) => flag !== "-debug"),
          "-o",
          output,
        ],
        work,
      );
      programs.set(target.exportName, output);
    }

    console.log("[driver-e2e] compiling real legacy ZPB1 drivers (kbd/mouse/inputdev)...");
    const driversDir = path.join(rootDir, "drivers");
    fs.mkdirSync(driversDir, { recursive: true });
    const driverTargets = guestTargets(repo);
    const metaNames = [];
    for (const name of DRIVER_NAMES) {
      const target = driverTargets.find((item) => item.id === `drivers/${name}`);
      assert.ok(target, `guest target drivers/${name} missing`);
      assert.ok(target.driverMeta, `driver metadata for ${name} missing`);
      const out = path.join(driversDir, `${name}.zo`);
      runTool(
        obrc,
        [
          ...target.sources,
          "--legacy",
          "-pie",
          "-slot",
          "0",
          "-flat",
          ...target.includes.flatMap((dir) => ["-I", dir]),
          "-o",
          out,
        ],
        work,
      );
      const magic = fs.readFileSync(out).subarray(0, 4).toString("ascii");
      assert.equal(magic, "ZPB1", `${name}.zo must compile to legacy ZPB1 magic`);
      fs.writeFileSync(`${out}.drvmeta`, formatDriverMeta(target.driverMeta), "utf8");
      metaNames.push(`${name}.zo.drvmeta`);
    }
    fs.writeFileSync(path.join(driversDir, "drivers.index"), formatDriversIndex(metaNames), "utf8");

    console.log("[driver-e2e] compiling test-only 24-byte handover probe into temp Root/bin...");
    const probeSource = path.join(work, "hstate.obr");
    fs.writeFileSync(probeSource, HANDOVER_PROBE_SOURCE, "utf8");
    runTool(
      obrc,
      [
        probeSource,
        path.join(lib, "obr/proc/proc.obr"),
        path.join(lib, "obr/sys/print.obr"),
        path.join(lib, "obr/proc/exit.obr"),
        ...[memoryDir, boardDir, lib].flatMap((dir) => ["-I", dir]),
        "--legacy",
        "-pie",
        "-slot",
        "0",
        "-o",
        path.join(rootDir, "bin", "hstate"),
      ],
      work,
    );
    registerTempBinMeta(rootDir, "/bin/hstate");

    console.log("[driver-e2e] rebuilding shared print library...");
    runTool(
      obrc,
      [
        path.join(lib, "obr/sys/print.obr"),
        path.join(lib, "obr/proc/proc.obr"),
        "--legacy",
        ...[memoryDir, boardDir, lib].flatMap((dir) => ["-I", dir]),
        "-shared",
        "-slot",
        "0",
        "-o",
        path.join(rootDir, "lib", "obr.sys.print.zdll"),
      ],
      work,
    );

    // Save pristine driver directory for per-scenario resets between child boots.
    const baselineDrivers = path.join(work, "baseline-drivers");
    fs.cpSync(driversDir, baselineDrivers, { recursive: true });

    console.log("[driver-e2e] staging preserved headless harness (temp copy)...");
    fs.cpSync(srcBuild, outBuild, { recursive: true });
    const machinePath = path.join(outBuild, "Machine.mjs");
    let machineText = fs.readFileSync(machinePath, "utf8");
    const nasPatch = patchHostNasBridge(machineText);
    assert.ok(nasPatch !== null, "cannot patch NAS bridge in preserved Machine.mjs");
    machineText = nasPatch.text;

    const start = machineText.indexOf("    logoProgram = [");
    const endMarker = "    loadProgramSites = [];";
    const end = machineText.indexOf(endMarker, start);
    assert.ok(start >= 0 && end >= 0, "cannot locate embedded firmware in preserved Machine.mjs");
    const assignments = ["logoProgram", "biosProgram", "loadProgram"].map((name) => {
      const programPath = programs.get(name);
      assert.ok(programPath, `compiled firmware ${name} missing`);
      const bytes = JSON.stringify(Array.from(fs.readFileSync(programPath)));
      return `    ${name} = ${bytes};\n    ${name}Sites = [];`;
    }).join("\n");
    machineText = machineText.slice(0, start) + assignments + machineText.slice(end + endMarker.length);

    const resultAnchor = `            const message = record["message"];\n            if (kind === MailMessage.Trace) {`;
    assert.ok(machineText.includes(resultAnchor), "cannot locate onBoardMessage anchor");
    machineText = machineText.replace(
      resultAnchor,
      `            const message = record["message"];\n            if (kind === "e2e-devicebus-result") { globalThis.__zerosE2eResolve?.(record); return; }\n            if (kind === MailMessage.Trace) {`,
    );
    const objAnchor = `          _Motherboard.Motherboard = {`;
    assert.ok(machineText.includes(objAnchor), "cannot locate Motherboard object anchor");
    machineText = machineText.replace(
      objAnchor,
      `          _Motherboard.Motherboard = {\n            E2eSend(message) { sendBoard(message); },`,
    );
    fs.writeFileSync(machinePath, machineText, "utf8");

    console.log("[driver-e2e] bundling current TypeScript host dispatchers with esbuild...");
    const shimPath = path.join(work, "worker-shim.ts");
    fs.writeFileSync(
      shimPath,
      `
import { Worker as NodeWorker } from "node:worker_threads";
function normalizeTransfer(options: any): any[] | undefined {
  let raw: any;
  if (Array.isArray(options)) raw = options;
  else if (typeof options === "object" && options !== null) {
    const transfer = (options as any).transfer;
    if (Array.isArray(transfer)) raw = transfer;
  }
  if (raw === undefined) return undefined;
  const out: any[] = [];
  for (const item of raw) {
    if (item instanceof ArrayBuffer) out.push(item);
    else if (ArrayBuffer.isView(item)) out.push(item.buffer);
    else if (typeof item === "object" && item !== null) out.push(item);
  }
  return out;
}
class HeadlessWorker {
  inner: NodeWorker;
  listeners: any[] = [];
  messageHandler: any = null;
  errorHandler: any = null;
  constructor(options: any) {
    this.inner = new NodeWorker(options.entry, {
      workerData: {
        bundle: options.bundle,
        acceptPath: options.acceptPath,
        name: options.name,
        readyKind: options.readyKind,
        faultKind: options.faultKind,
        kind: options.kind,
        detail: options.detail ?? 0,
        host: (globalThis as any).__zerosHeadless,
      },
    });
    this.inner.on("message", (data: any) => {
      const event = { data, target: this, type: "message" };
      this.messageHandler?.(event);
      for (const record of this.listeners.slice()) if (record.type === "message") record.listener(event);
    });
    this.inner.on("messageerror", (error: any) => this.emitError(error));
    this.inner.on("error", (error: any) => this.emitError(error));
  }
  emitError(error: any): void {
    const event = { message: error.message, filename: error.fileName ?? "", lineno: 0, colno: 0, error, type: "error" };
    this.errorHandler?.(event);
    for (const record of this.listeners.slice()) if (record.type === "error") record.listener(event);
  }
  postMessage(message: any, options?: any): void {
    const transfer = normalizeTransfer(options);
    if (transfer !== undefined) this.inner.postMessage(message, transfer);
    else this.inner.postMessage(message);
  }
  addEventListener(type: string, listener: any): void { this.listeners.push({ type, listener }); }
  removeEventListener(type: string, listener: any): void {
    const index = this.listeners.findIndex((record) => record.type === type && record.listener === listener);
    if (index >= 0) this.listeners.splice(index, 1);
  }
  terminate(): any { return this.inner.terminate(); }
  set onmessage(handler: any) { this.messageHandler = handler; }
  get onmessage(): any { return this.messageHandler; }
  set onerror(handler: any) { this.errorHandler = handler; }
  get onerror(): any { return this.errorHandler; }
}
function host(): any {
  const config = (globalThis as any).__zerosHeadless;
  if (config === undefined) throw new Error("[ZeroS.Headless.QueuedWorker] __zerosHeadless is not configured");
  return config;
}
function open(kind: string, acceptPath: string, name: string, ordinal = 0): any {
  const config = host();
  const bundle = config.bundles[kind];
  if (bundle === undefined) throw new Error("[ZeroS.Headless.QueuedWorker] no bundle for " + kind);
  const record = { kind, name, ordinal, at: Date.now() };
  const hostState = globalThis as any;
  const spawns = hostState.__zerosWorkerSpawns ?? [];
  spawns.push(record);
  hostState.__zerosWorkerSpawns = spawns;
  return new HeadlessWorker({ bundle, entry: config.workerEntry, name, acceptPath, readyKind: config.readyKind, faultKind: config.faultKind, kind: 0, detail: ordinal });
}
export namespace ZerOS {
  export namespace Hardware {
    export namespace Motherboard {
      export function openBoardWorker(): any { return open("board", "ZerOS.Hardware.Motherboard.acceptBoardMessage", "ZerOS.Hardware.Motherboard"); }
      export function openMemoryWorker(): any { return open("memory", "ZerOS.Hardware.Memory.acceptMemoryMessage", "ZerOS.Hardware.Memory"); }
      export function openCpuWorker(): any { return open("cpu", "ZerOS.Hardware.Cpu.acceptCpuMessage", "ZerOS.Hardware.Cpu"); }
      export function openCoreWorker(ordinal: number): any { return open("core", "ZerOS.Hardware.Cpu.acceptCoreMessage", "ZerOS.Hardware.Cpu.Core", ordinal); }
      export function openGpuWorker(): any { return open("gpu", "ZerOS.Hardware.Gpu.acceptGpuMessage", "ZerOS.Hardware.Gpu"); }
    }
  }
}
`,
      "utf8",
    );

    const wrapperPath = path.join(work, "board-e2e-entry.ts");
    const importBoard = relativeImport(work, path.join(repo, "ZerOS-PRO/Hardware/Motherboard/Host/BoardDispatch"));
    const importBus = relativeImport(work, path.join(repo, "ZerOS-PRO/Hardware/DeviceBus/Host/DeviceBusPage"));
    const importSeat = relativeImport(work, path.join(repo, "ZerOS-PRO/Hardware/Motherboard/Seat/DeviceBusSeat"));
    fs.writeFileSync(
      wrapperPath,
      `
import { ZerOS as Board } from ${JSON.stringify(importBoard)};
import { ZerOS as Bus } from ${JSON.stringify(importBus)};
import { ZerOS as Seat } from ${JSON.stringify(importSeat)};
const send = (message: any) => (globalThis as any).postMessage(message);
function acceptBoardMessage(data: any): void {
  const record = data as any;
  if (record && record.kind === "e2e-devicebus") {
    try {
      let result: any;
      const page = Bus.Hardware.DeviceBus;
      switch (record.op) {
        case "snapshot": result = page.deviceBusSnapshot(); break;
        case "ring": result = page.deviceBusRingState(record.slot, record.direction); break;
        case "hostSend": result = page.deviceBusHostSend(record.slot, new Uint8Array(record.bytes)); if (result && result.ok) Seat.Hardware.Motherboard.notifyDeviceBusHostActivity(); break;
        case "hostSendPartial": result = page.deviceBusHostSendPartial(record.slot, new Uint8Array(record.bytes)); if (result && result.ok) Seat.Hardware.Motherboard.notifyDeviceBusHostActivity(); break;
        case "hostReceive": result = page.deviceBusHostReceive(record.slot, record.maxBytes); break;
        case "insert": result = Seat.Hardware.Motherboard.insertDevice(record.slot, record.descriptor); break;
        case "update": result = Seat.Hardware.Motherboard.updateDevice(record.slot, record.descriptor); break;
        case "replace": result = Seat.Hardware.Motherboard.replaceDevice(record.slot, record.descriptor); break;
        case "remove": result = Seat.Hardware.Motherboard.removeDevice(record.slot); break;
        case "hotplug": result = Seat.Hardware.Motherboard.hotplugDevice(record.descriptor); break;
        case "bootDeviceBus": result = Seat.Hardware.Motherboard.bootDeviceBus(); break;
        default: throw new Error("unknown e2e-devicebus op " + String(record.op));
      }
      send({ kind: "e2e-devicebus-result", id: record.id, ok: true, result });
    } catch (error: unknown) {
      send({ kind: "e2e-devicebus-result", id: record.id, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }
  return Board.Hardware.Motherboard.acceptBoardMessage(data);
}
export const ZerOS = { Hardware: { Motherboard: { acceptBoardMessage } } };
`,
      "utf8",
    );

    const workerShimPlugin = {
      name: "headless-worker-shim",
      setup(buildApi) {
        buildApi.onResolve({ filter: /QueuedWorker(\.ts)?$/ }, () => ({ path: shimPath }));
      },
    };
    const dispatches = [
      ["board", wrapperPath],
      ["memory", path.join(repo, "ZerOS-PRO/Hardware/Memory/Host/MemoryDispatch.ts")],
      ["cpu", path.join(repo, "ZerOS-PRO/Hardware/Cpu/Host/CpuDispatch.ts")],
      ["core", path.join(repo, "ZerOS-PRO/Hardware/Cpu/Host/CoreDispatch.ts")],
      ["gpu", path.join(repo, "ZerOS-PRO/Hardware/Gpu/Host/GpuDispatch.ts")],
    ];
    for (const [key, entry] of dispatches) {
      await build({
        entryPoints: [entry],
        outfile: path.join(outBuild, `${key}.mjs`),
        bundle: true,
        format: "esm",
        platform: "node",
        target: "node22",
        plugins: [workerShimPlugin],
        logLevel: "silent",
      });
    }

    const workerEntry = path.join(outBuild, "worker-entry.mjs");
    fs.writeFileSync(
      workerEntry,
      `
import { parentPort, workerData } from "node:worker_threads";
import { pathToFileURL } from "node:url";
import WebSocket from ${JSON.stringify(import.meta.resolve("ws"))};
class LargeFrameWebSocket extends WebSocket {
  constructor(url) { super(url, { maxPayload: 536870912 + 1024, perMessageDeflate: false }); }
}
globalThis.WebSocket = LargeFrameWebSocket;
globalThis.self = globalThis;
globalThis.crossOriginIsolated = true;
globalThis.__zerosHeadless = workerData.host;
if (typeof globalThis.ImageBitmap !== "function") globalThis.ImageBitmap = class ImageBitmap {};
globalThis.postMessage = (message) => parentPort.postMessage(message);
const pending = [];
let accept = null;
parentPort.on("message", (data) => { if (accept === null) pending.push(data); else accept(data); });
const mod = await import(pathToFileURL(workerData.bundle).href);
let value = mod;
for (const part of workerData.acceptPath.split(".")) value = value?.[part];
if (typeof value !== "function") throw new Error("missing accept " + workerData.acceptPath);
accept = value;
for (const data of pending.splice(0)) accept(data);
parentPort.postMessage({ kind: "ready" });
`,
      "utf8",
    );

    return { work, rootDir, outBuild, baselineDrivers };
  } catch (error) {
    if (process.env.KEEP !== "1") removeDirWithRetries(work);
    throw error;
  }
}

function makeSyntheticDescriptor(device) {
  return {
    class: "input.synthetic",
    vendor: "ZerOS",
    device,
    protocol: "TEST",
    resourceMask: 1,
    state: 1,
  };
}

function prepareScenarioDrivers(work, baselineDrivers, scenario) {
  const driversDir = path.join(work, "Root", "drivers");
  removeDirWithRetries(driversDir);
  fs.cpSync(baselineDrivers, driversDir, { recursive: true });

  if (scenario === "main") {
    return;
  }
  if (scenario === "fallback") {
    // Empty index: no driver metadata is discovered; legacy input rings must drive shell/console.
    fs.writeFileSync(path.join(driversDir, "drivers.index"), "", "utf8");
    return;
  }
  if (scenario === "failure") {
    for (const name of fs.readdirSync(driversDir)) {
      fs.rmSync(path.join(driversDir, name), { force: true });
    }
    const meta = (moduleName, cls, protocol) => formatDriverMeta({
      module: moduleName,
      version: "1.0.0",
      abi: 1,
      matches: [{ class: cls, protocol }],
    });
    fs.writeFileSync(path.join(driversDir, "corrupt.zo.drvmeta"), Buffer.from([0xff, 0xfe, 0x00, 0x67, 0x61, 0x72, 0x62, 0x61, 0x67, 0x65]));
    fs.writeFileSync(path.join(driversDir, "corrupt.zo"), Buffer.from("not a real driver image\n"));
    fs.writeFileSync(
      path.join(driversDir, "mismatch.zo.drvmeta"),
      "obr-driver-meta 1\nmodule mismatch\nversion 1.0.0\nabi 2\nmatch class=input.keyboard protocol=ZKP2\n",
      "utf8",
    );
    fs.writeFileSync(path.join(driversDir, "mismatch.zo"), Buffer.from("wrong ABI driver payload\n"));
    fs.writeFileSync(path.join(driversDir, "empty.zo.drvmeta"), "", "utf8");
    fs.writeFileSync(
      path.join(driversDir, "badkbd.zo.drvmeta"),
      meta("badkbd", "input.keyboard", "ZKP2"),
      "utf8",
    );
    fs.writeFileSync(path.join(driversDir, "badkbd.zo"), Buffer.from("bad driver image\n"));
    fs.writeFileSync(
      path.join(driversDir, "missingptr.zo.drvmeta"),
      meta("missingptr", "input.pointer", "ZPP2"),
      "utf8",
    );
    const indexNames = [
      "missing.zo.drvmeta",
      "corrupt.zo.drvmeta",
      "mismatch.zo.drvmeta",
      "empty.zo.drvmeta",
      "badkbd.zo.drvmeta",
      "missingptr.zo.drvmeta",
    ];
    fs.writeFileSync(path.join(driversDir, "drivers.index"), formatDriversIndex(indexNames), "utf8");
    return;
  }
  throw new Error(`unknown scenario ${scenario}`);
}

function spawnChild(work, scenario, nasPort) {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(import.meta.url), "--child", work, scenario, String(nasPort)],
    {
      cwd: repo,
      encoding: "utf8",
      windowsHide: true,
      timeout: 300000,
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  const markerLine = stdout.split(/\r?\n/u).find((line) => line.startsWith(RESULT_PREFIX));
  if (markerLine === undefined) {
    throw new Error(
      `child scenario ${scenario} produced no result marker (status=${String(result.status)}${result.error ? `, ${result.error.message}` : ""})\n`
      + `--- stdout tail ---\n${stdout.slice(-8000)}\n--- stderr tail ---\n${stderr.slice(-8000)}`,
    );
  }
  let payload;
  try {
    payload = JSON.parse(markerLine.slice(RESULT_PREFIX.length));
  } catch (error) {
    throw new Error(`cannot parse child result for ${scenario}: ${error.message}\n${markerLine.slice(0, 2000)}`);
  }
  if (result.status !== 0 || payload.ok !== true) {
    const detail = payload.ok
      ? "child exited nonzero despite ok result"
      : payload.error ?? "unknown child error";
    throw new Error(
      `scenario ${scenario} failed (status=${String(result.status)}): ${detail}\n`
      + `debug=${stringify(payload.debug ?? null)}\n`
      + `--- stdout tail ---\n${stdout.slice(-4000)}\n--- stderr tail ---\n${stderr.slice(-4000)}`,
    );
  }
  return payload;
}

async function runParent() {
  const startedAt = Date.now();
  const buildResult = await buildWork();
  const { work } = buildResult;
  const results = {};
  try {
    for (const scenario of ["main", "fallback", "failure"]) {
      prepareScenarioDrivers(work, buildResult.baselineDrivers, scenario);
      fs.rmSync(path.join(work, "Root", "tmp", "boot.log"), { force: true });
      const port = await getFreePort();
      console.log(`[driver-e2e] booting scenario=${scenario} on isolated NAS port ${port}...`);
      const payload = spawnChild(work, scenario, port);
      results[scenario] = payload.result;
      const summary = payload.result.summary ?? {};
      console.log(`[driver-e2e] scenario=${scenario} ok ${stringify(summary)}`);
    }

    const key = results.main.latency.key;
    const commit = results.main.latency.textCommit;
    const target = results.main.targetLatency.visibility;
    const consume = results.main.targetLatency.consume;
    const control = results.main.controlLatency.cycle;
    for (const [label, stats] of [["key", key], ["textCommit", commit]]) {
      assertLatencyGates(stats, `${label} glyph latency`);
    }
    assert.ok(
      target.p99 <= TARGET_P99_LIMIT_MS,
      `default input target visibility p99 ${target.p99} ms > ${TARGET_P99_LIMIT_MS} ms (stats=${stringify(target)})`,
    );
    assert.ok(
      control.p99 <= CONTROL_P99_LIMIT_MS,
      `control-plane insert/update/remove p99 ${control.p99} ms > ${CONTROL_P99_LIMIT_MS} ms (stats=${stringify(control)})`,
    );
    assert.equal(results.main.faults, 0, "main scenario faults");
    assert.equal(results.fallback.faults, 0, "fallback scenario faults");
    assert.equal(results.failure.faults, 0, "failure scenario faults");

    console.log(
      `driver-e2e ok (${((Date.now() - startedAt) / 1000).toFixed(1)}s): `
      + `3 isolated real boots; hub kbd/mouse + ZPP2 pointer console visible; legacy fallback; `
      + `inputdev insert/replace/term/remove/reinsert with handover; failure isolation; `
      + `key-latency n=${key.count} p50=${key.p50}ms p95=${key.p95}ms p99=${key.p99}ms max=${key.max}ms; `
      + `textCommit n=${commit.count} p50=${commit.p50}ms p95=${commit.p95}ms p99=${commit.p99}ms max=${commit.max}ms; `
      + `target-visibility n=${target.count} p50=${target.p50}ms p95=${target.p95}ms p99=${target.p99}ms max=${target.max}ms; `
      + `target-consume n=${consume.count} p50=${consume.p50}ms p95=${consume.p95}ms p99=${consume.p99}ms max=${consume.max}ms; `
      + `control-hotplug n=${control.count} p50=${control.p50}ms p95=${control.p95}ms p99=${control.p99}ms max=${control.max}ms`,
    );
    console.log(`latency boundary: ${LATENCY_BOUNDARY}`);
    console.log(`target boundary: ${TARGET_LATENCY_BOUNDARY}`);
    console.log(`control boundary: ${CONTROL_LATENCY_BOUNDARY}`);
  } finally {
    if (process.env.KEEP === "1") {
      console.log(`[driver-e2e] KEEP=1, preserving ${work}`);
    } else {
      console.log("[driver-e2e] cleaning temp work tree...");
      removeDirWithRetries(work);
    }
  }
}

/* ----------------------------- child helpers ----------------------------- */

function toBig(value) {
  return typeof value === "bigint" ? value : BigInt(value);
}

function toNum(value) {
  return typeof value === "bigint" ? Number(value) : Number(value);
}

function slotOf(snapshot, slotId) {
  return snapshot.slots.find((entry) => entry.slotId === slotId) ?? null;
}

function mailboxOf(snapshot, slotId) {
  return snapshot.mailboxes.find((entry) => entry.slotId === slotId) ?? null;
}

// The test boots its own root session at / with the default configuration.
const promptText = 'root@zeros:/#';
function findCommandOutput(rows, cmd) {
  const wanted = `${promptText} ${cmd}`;
  let index = -1;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (rows[i] === wanted) {
      index = i;
      break;
    }
  }
  if (index < 0) return null;
  let end = -1;
  for (let i = index + 1; i < rows.length; i += 1) {
    if (rows[i].startsWith(promptText)) {
      end = i;
      break;
    }
  }
  if (end < 0) return null;
  return rows.slice(index + 1, end).map((line) => line.replace(/\s+$/u, "")).filter((line) => line.trim().length > 0);
}

async function waitCommandOutput(session, cmd, timeout = 15000) {
  return await waitFor(async () => {
    const grid = await session.readGridText();
    const out = findCommandOutput(grid.rows, cmd);
    return out === null ? null : { out, text: grid.text };
  }, `shell command ${cmd}`, timeout, 5);
}

async function runCommand(session, cmd, timeout = 15000) {
  const accepted = session.sendTextCommit(`${cmd}\n`);
  assert.ok(accepted > 0, `sendTextCommit rejected command ${cmd}`);
  return await waitCommandOutput(session, cmd, timeout);
}

// Raw HID input reaches the same kernel decoder with or without the keyboard
// driver. No browser key translation or text commit is used for these keys.
async function verifyKeypad(session) {
  assert.ok(session.sendTextCommit('echo ') > 0);
  // Keypad 7 + 0 . 5 / 2 - 1, then keypad Enter.
  for (const usage of [95, 87, 98, 99, 93, 84, 90, 86, 89, 88]) {
    assert.equal(session.sendKeyDown(usage,0),true);
    session.sendKeyUp(usage,0);
  }
  const {out} = await waitCommandOutput(session, 'echo 7+0.5/2-1');
  assert.deepEqual(out,['7+0.5/2-1']);
}

async function runCount(session, tag) {
  const { out } = await runCommand(session, `drv count ${tag}`);
  const line = out.find((entry) => entry.startsWith("count "));
  assert.ok(line, `drv count output missing: ${stringify(out)}`);
  return Number(line.slice("count ".length).trim());
}

async function readHandoverProbe(session, tag) {
  const { out } = await runCommand(session, `hstate ${tag}`, 20000);
  const line = out.find((entry) => entry.startsWith("hstate len "));
  assert.ok(line, `unexpected hstate output: ${stringify(out)}`);
  const match = /^hstate len (-?\d+)(?: frame (-?\d+) x (-?\d+) y (-?\d+))?$/u.exec(line);
  assert.ok(match, `cannot parse hstate output: ${line}`);
  const len = Number(match[1]);
  if (len !== 24) {
    return { len, frame: null, x: null, y: null };
  }
  assert.ok(
    match[2] !== undefined && match[3] !== undefined && match[4] !== undefined,
    `24-byte handover probe missing frame/x/y: ${line}`,
  );
  const state = {
    len,
    frame: Number(match[2]),
    x: Number(match[3]),
    y: Number(match[4]),
  };
  assert.ok(
    state.frame >= 0 && state.x >= 0 && state.x < 80 && state.y >= 0 && state.y < 24,
    `handover probe state out of range: ${stringify(state)}`,
  );
  return state;
}

async function waitHandover(session, baseTag, predicate, label, timeout = 5000) {
  let serial = 0;
  let last = null;
  try {
    return await waitFor(async () => {
      serial += 1;
      last = await readHandoverProbe(session, `${baseTag}${String(serial).padStart(3, "0")}`);
      return predicate(last) ? last : null;
    }, label, timeout, 20);
  } catch (error) {
    error.message += ` (last handover probe=${stringify(last)})`;
    throw error;
  }
}

function driverLine(out, filename) {
  return out.find((line) => line.includes(`/drivers/${filename}`)) ?? null;
}

function parseDriverPid(line, filename) {
  const match = /^pid (\d+) /u.exec(line);
  assert.ok(match, `cannot parse pid from driver line: ${line}`);
  return Number(match[1]);
}

async function waitPrompt(session, timeout = 15000) {
  return await waitFor(async () => {
    const grid = await session.readGridText();
    return grid.text.endsWith(promptText) ? grid : null;
  }, "shell prompt", timeout, 10);
}

async function waitMailboxDrained(session, req, slot, minProducer = 0n, timeout = 10000) {
  return await waitFor(async () => {
    const snapshot = await req("snapshot");
    const mailbox = mailboxOf(snapshot, slot);
    if (!mailbox) return null;
    const h2g = mailbox.h2g;
    return toBig(h2g.consumer) === toBig(h2g.producer) && toBig(h2g.producer) >= minProducer
      ? mailbox
      : null;
  }, `mailbox slot ${String(slot)} drained with producer>=${minProducer.toString()}`, timeout, 2);
}

async function scrollHeader(session) {
  const grid = await session.readGridText();
  assert.ok(grid.base && grid.base !== "0", "console grid base missing");
  const base = BigInt(grid.base);
  const headerBytes = await session.page.ReadKernel(Number(base), 72);
  const header = new DataView(headerBytes.buffer, headerBytes.byteOffset, headerBytes.byteLength);
  const rows = Number(header.getBigUint64(16, true));
  const visibleRows = Number(header.getBigUint64(24, true));
  const rowBits = Number(header.getBigUint64(40, true));
  const scroll = base + 1024n + BigInt(rows * rowBits);
  const readWord = async (offset) => {
    const bytes = await session.page.ReadKernel(Number(scroll + BigInt(offset)), 8);
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(0, true);
  };
  return {
    base: base.toString(),
    rows,
    visibleRows,
    rowBits,
    count: Number(await readWord(448)),
    view: Number(await readWord(576)),
  };
}

function hashPixels(pixels) {
  let hash = 2166136261 >>> 0;
  for (let i = 0; i < pixels.length; i += 1) {
    hash ^= pixels[i];
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return `${hash.toString(16)}:${pixels.length}`;
}

function currentFrameHash(session) {
  const frame = session.latestFrame();
  if (!frame || !frame.pixels || frame.pixels.length === 0) return null;
  return hashPixels(frame.pixels);
}

async function waitFrameChange(session, beforeHash, timeout = 5000) {
  return await waitFor(() => {
    const frame = session.latestFrame();
    if (!frame || !frame.pixels || frame.pixels.length === 0) return null;
    const hash = hashPixels(frame.pixels);
    return hash !== beforeHash ? { hash, width: frame.width, height: frame.height, length: frame.pixels.length } : null;
  }, "rendered frame pixel change", timeout, 10);
}

async function runSeq50(session) {
  session.sendTextCommit("seq 1 50\n");
  await waitFor(async () => {
    const grid = await session.readGridText();
    return grid.rows.some((row) => row.trim() === "50") && grid.text.endsWith(promptText) ? grid : null;
  }, "seq 1 50 output and prompt", 15000, 10);
}

function assertNoFaults(session, label) {
  const faults = session.faults();
  assert.ok(Array.isArray(faults), `${label}: faults() must return an array`);
  assert.equal(faults.length, 0, `${label}: unexpected faults ${stringify(faults)}`);
}

function percentile(sorted, q) {
  const rank = Math.ceil(q * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, rank))];
}

function summarizeSamples(samples) {
  assert.ok(samples.length > 0, "latency samples empty");
  const sorted = [...samples].sort((a, b) => a - b);
  const round = (value) => Number(value.toFixed(3));
  return {
    count: samples.length,
    min: round(sorted[0]),
    p50: round(percentile(sorted, 0.5)),
    p95: round(percentile(sorted, 0.95)),
    p99: round(percentile(sorted, 0.99)),
    max: round(sorted[sorted.length - 1]),
    mean: round(samples.reduce((sum, value) => sum + value, 0) / samples.length),
    samples: samples.map(round),
  };
}

function assertLatencyGates(stats, label) {
  assert.ok(
    stats.p95 <= KEY_P95_LIMIT_MS,
    `${label} p95 ${stats.p95} ms > ${KEY_P95_LIMIT_MS} ms (stats=${stringify(stats)})`,
  );
  assert.ok(
    stats.p99 <= KEY_P99_LIMIT_MS,
    `${label} p99 ${stats.p99} ms > ${KEY_P99_LIMIT_MS} ms (stats=${stringify(stats)})`,
  );
  assert.ok(
    stats.max < KEY_MAX_LIMIT_MS,
    `${label} max ${stats.max} ms >= ${KEY_MAX_LIMIT_MS} ms (stats=${stringify(stats)})`,
  );
}

async function makePromptRowReader(session) {
  const probe = await waitPrompt(session, 5000);
  const base = BigInt(probe.base);
  const headerBytes = await session.page.ReadKernel(Number(base), 72);
  const header = new DataView(headerBytes.buffer, headerBytes.byteOffset, headerBytes.byteLength);
  const cols = Number(header.getBigUint64(8, true));
  const rows = Number(header.getBigUint64(16, true));
  const firstRow = Number(header.getBigUint64(32, true));
  const rowBits = Number(header.getBigUint64(40, true));
  assert.ok(cols > 0 && rows > 0 && rowBits >= 64 && rowBits % 8 === 0, `invalid console header for latency readback: cols=${cols} rows=${rows} rowBits=${rowBits}`);
  const logical = Math.max(0, probe.rows.length - 1);
  const physical = ((firstRow + logical) % rows + rows) % rows;
  const rowStart = base + 1024n + BigInt(physical * rowBits);
  const maxCells = Math.min(cols, promptText.length + 2);
  const readBytes = 8 + maxCells * 4;
  return async () => {
    const bytes = await session.page.ReadKernel(Number(rowStart), readBytes);
    assert.equal(bytes.length, readBytes, "short console prompt row readback");
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const len = Math.min(Number(view.getBigUint64(0, true)), maxCells);
    let line = "";
    for (let col = 0; col < len; col += 1) {
      const scalar = view.getUint32(8 + col * 4, true);
      if (scalar === 0) line += " ";
      else if (scalar >= 32 && scalar <= 126) line += String.fromCharCode(scalar);
      else if (scalar >= 9472 && scalar <= 9599) line += scalar === 9472 ? "-" : scalar === 9474 ? "|" : "+";
      else line += "?";
    }
    return line.replace(/\s+$/u, "");
  };
}

async function measureLatency(session, req, mode, count, warmup) {
  const samples = [];
  const readPromptRow = await makePromptRowReader(session);
  for (let i = 0; i < warmup + count; i += 1) {
    await waitPrompt(session, 5000);
    await waitMailboxDrained(session, req, 0, 0n, 5000);
    const started = performance.now();
    let expected;
    if (mode === "key") {
      const accepted = session.sendKeyDown(4, 0);
      assert.equal(accepted, true, `sample ${i}: keydown 'a' publication rejected`);
      expected = `${promptText} a`;
    } else if (mode === "commit") {
      const accepted = session.sendTextCommit("b");
      assert.ok(accepted > 0, `sample ${i}: textCommit publication rejected`);
      expected = `${promptText} b`;
    } else {
      throw new Error(`unknown latency mode ${mode}`);
    }
    await waitFor(async () => {
      const line = await readPromptRow();
      return line.endsWith(expected) ? line : null;
    }, `${mode} latency glyph sample ${i}`, 3000, 0);
    const elapsed = performance.now() - started;
    if (i >= warmup) samples.push(elapsed);

    if (mode === "key") {
      session.sendKeyUp(4, 0);
    }
    session.sendKeyDown(42, 0);
    session.sendKeyUp(42, 0);
    await waitFor(async () => {
      const grid = await session.readGridText();
      return grid.text.endsWith(promptText) ? grid : null;
    }, `${mode} latency cleanup ${i}`, 3000, 0);
    await waitMailboxDrained(session, req, 0, 0n, 5000);
  }
  return summarizeSamples(samples);
}

async function measureTargetLatency(session, req, count, warmup) {
  const visibility = [];
  const consumed = [];
  for (let i = 0; i < warmup + count; i += 1) {
    await waitMailboxDrained(session, req, 0, 0n, 5000);
    const before = mailboxOf(await req("snapshot"), 0);
    assert.ok(before, "default keyboard mailbox missing before target latency sample");
    const baseProd = toBig(before.h2g.producer);
    const baseCons = toBig(before.h2g.consumer);
    const started = performance.now();
    const accepted = session.sendKeyUp(4, 0);
    assert.equal(accepted, true, `target latency sample ${i}: keyup publication rejected`);
    let seenProd = null;
    let seenCons = null;
    await waitFor(async () => {
      const snapshot = await req("snapshot");
      const mailbox = mailboxOf(snapshot, 0);
      if (seenProd === null && toBig(mailbox.h2g.producer) > baseProd) {
        seenProd = performance.now() - started;
      }
      if (seenCons === null && toBig(mailbox.h2g.consumer) > baseCons) {
        seenCons = performance.now() - started;
      }
      return seenProd !== null && seenCons !== null ? mailbox : null;
    }, `default input target latency sample ${i}`, 5000, 0);
    if (i >= warmup) {
      visibility.push(seenProd);
      consumed.push(seenCons);
    }
  }
  const summary = summarizeSamples(visibility);
  summary.consume = summarizeSamples(consumed);
  return summary;
}

async function measureControlLatency(req, count, warmup) {
  const samples = [];
  const descriptor = (index, protocol) => ({
    class: "perf.device",
    vendor: "ZerOS",
    device: `E2e${index}`,
    protocol,
    resourceMask: 1,
    state: 1,
  });
  for (let i = 0; i < warmup + count; i += 1) {
    const started = performance.now();
    const inserted = await req("insert", { slot: 15, descriptor: descriptor(i, "PERF1") });
    assert.ok(inserted.ok && inserted.code === "ok", `control latency sample ${i}: insert failed ${stringify(inserted)}`);
    const updated = await req("update", { slot: 15, descriptor: descriptor(i, "PERF2") });
    assert.ok(updated.ok && updated.code === "ok", `control latency sample ${i}: update failed ${stringify(updated)}`);
    const removed = await req("remove", { slot: 15 });
    assert.ok(removed.ok && removed.code === "ok", `control latency sample ${i}: remove failed ${stringify(removed)}`);
    const elapsed = performance.now() - started;
    if (i >= warmup) samples.push(elapsed);
  }
  return summarizeSamples(samples);
}

async function sendEcho(session, req, slot, payload, label) {
  const bytes = Array.from(payload);
  const before = await req("snapshot");
  const beforeMailbox = mailboxOf(before, slot);
  assert.ok(beforeMailbox, `${label}: mailbox slot ${slot} missing before send`);
  const sent = await req("hostSend", { slot, bytes });
  assert.ok(sent && sent.ok && sent.count === bytes.length, `${label}: hostSend failed ${stringify(sent)}`);
  const received = [];
  await waitFor(async () => {
    const result = await req("hostReceive", { slot, maxBytes: 4096 });
    if (result && result.ok && result.count > 0) {
      for (const value of result.bytes) received.push(Number(value));
    } else if (result && !result.ok && result.code !== "empty") {
      throw new Error(`${label}: hostReceive failed ${stringify(result)}`);
    }
    assert.ok(received.length <= bytes.length, `${label}: over-echo ${received.length} > ${bytes.length}`);
    return received.length === bytes.length;
  }, `${label}: echoed bytes`, 10000, 5);
  assert.deepEqual(received, bytes, `${label}: echoed payload mismatch`);
  const afterMailbox = await waitMailboxDrained(session, req, slot, toBig(beforeMailbox.h2g.producer) + BigInt(bytes.length), 10000);
  assert.equal(toBig(afterMailbox.g2h.consumer), toBig(afterMailbox.g2h.producer), `${label}: g2h mailbox not drained`);
  return {
    sentBytes: bytes.length,
    echo: received,
    h2gProducer: toBig(afterMailbox.h2g.producer).toString(),
    h2gConsumer: toBig(afterMailbox.h2g.consumer).toString(),
  };
}

async function assertMailboxMatchesSlot(session, req, slot, label) {
  const snapshot = await req("snapshot");
  const slotInfo = slotOf(snapshot, slot);
  const mailbox = mailboxOf(snapshot, slot);
  assert.ok(slotInfo && mailbox, `${label}: slot/mailbox missing`);
  assert.equal(slotInfo.state, 1, `${label}: slot state`);
  assert.equal(toBig(slotInfo.generation), toBig(mailbox.h2g.generation), `${label}: h2g generation matches slot`);
  assert.equal(toBig(slotInfo.generation), toBig(mailbox.g2h.generation), `${label}: g2h generation matches slot`);
  return snapshot;
}

/* ----------------------------- main scenario ----------------------------- */

async function scenarioMain(session, req) {
  const bootMs = 0;
  const bootStarted = performance.now();
  await waitFor(
    () => session.bootMarks().some((mark) => mark.Name === "prompt"),
    "boot prompt",
    BOOT_TIMEOUT_MS,
    20,
  );
  await waitPrompt(session, 15000);
  assertNoFaults(session, "main after boot");
  const bootElapsed = Number((performance.now() - bootStarted).toFixed(1));

  const initialSnapshot = await req("snapshot");
  const kbdSlot = slotOf(initialSnapshot, 0);
  const ptrSlot = slotOf(initialSnapshot, 1);
  assert.ok(kbdSlot && ptrSlot, "default virtual input slots missing");
  assert.equal(kbdSlot.state, 1, "keyboard slot state");
  assert.equal(kbdSlot.className, "input.keyboard", "keyboard slot class");
  assert.equal(kbdSlot.protocol, "ZKP2", "keyboard slot protocol");
  assert.equal(ptrSlot.state, 1, "pointer slot state");
  assert.equal(ptrSlot.className, "input.pointer", "pointer slot class");
  assert.equal(ptrSlot.protocol, "ZPP2", "pointer slot protocol");

  // Physical keyboard frames must walk host -> DeviceBus mailbox -> kbd.zo -> hub -> shell.
  const fedCount = await session.feed("drv list h0\n", 5);
  assert.ok(fedCount > 0, "physical key feed produced events");
  const physicalList = await waitCommandOutput(session, "drv list h0", 15000);
  const kbdLine = driverLine(physicalList.out, "kbd.zo");
  const mouseLine = driverLine(physicalList.out, "mouse.zo");
  assert.ok(kbdLine, `kbd.zo missing from physical drv list: ${stringify(physicalList.out)}`);
  assert.ok(mouseLine, `mouse.zo missing from physical drv list: ${stringify(physicalList.out)}`);
  assert.equal(driverLine(physicalList.out, "inputdev.zo"), null, "inputdev should not be loaded before insert");
  assert.equal(await runCount(session, "c0"), 2, "initial managed driver count");
  await verifyKeypad(session);

  const kbdMailboxAfterFeed = await assertMailboxMatchesSlot(session, req, 0, "after physical feed");
  const kbdH2g = kbdMailboxAfterFeed.mailboxes.find((item) => item.slotId === 0).h2g;
  assert.ok(toBig(kbdH2g.consumer) > 0n, "kbd.zo must consume keyboard mailbox frames");
  assert.equal(toBig(kbdH2g.consumer), toBig(kbdH2g.producer), "keyboard mailbox should be drained after shell output");

  // Latency and hub/legacy ring invariants while kbd.zo is active.
  const latencyWireBefore = await session.inputWireState();
  const latencySnapBefore = await req("snapshot");
  const latencyKey = await measureLatency(session, req, "key", 100, 5);
  const latencyCommit = await measureLatency(session, req, "commit", 100, 5);
  const latencyWireAfter = await session.inputWireState();
  const latencySnapAfter = await req("snapshot");
  const keystrokesLegacyProducer = latencyWireAfter.keyboard.producer - latencyWireBefore.keyboard.producer;
  const keystrokesLegacyConsumerDelta = latencyWireAfter.keyboard.consumer - latencyWireBefore.keyboard.consumer;
  assert.ok(keystrokesLegacyProducer > 0, "legacy keyboard producer must advance on host input");
  assert.equal(
    keystrokesLegacyConsumerDelta,
    0,
    "legacy keyboard consumer must remain frozen while kbd hub endpoint is active",
  );
  const kbdHubBefore = toBig(latencySnapBefore.mailboxes.find((item) => item.slotId === 0).h2g.consumer);
  const kbdHubAfter = toBig(latencySnapAfter.mailboxes.find((item) => item.slotId === 0).h2g.consumer);
  assert.ok(kbdHubAfter > kbdHubBefore, "kbd hub mailbox consumer must advance during latency samples");

  // Pointer path: host ZPP2 -> slot1 mailbox -> mouse.zo -> hub -> console scrollback + rendered frame.
  await runSeq50(session);
  await waitPrompt(session, 5000);
  const scroll0 = await scrollHeader(session);
  assert.ok(scroll0.count > 0, "seq output should create scrollback history");
  const frameHash0 = await waitFor(() => currentFrameHash(session), "initial rendered frame", 5000, 20);
  const pointerWire0 = await session.inputWireState();
  const pointerSnap0 = await req("snapshot");
  const ptrH2g0 = toBig(mailboxOf(pointerSnap0, 1).h2g.producer);

  const wheel1 = session.sendPointerWheel(10, 10, 0, -1000);
  assert.equal(wheel1, 1, "first pointer wheel event publication");
  const pointerMailbox1 = await waitMailboxDrained(session, req, 1, ptrH2g0 + 96n, 5000);
  const ptrDelta1 = toBig(pointerMailbox1.h2g.producer) - ptrH2g0;
  assert.ok(ptrDelta1 >= 96n && ptrDelta1 % 96n === 0n, `pointer mailbox bytes should be ZPP2 frames, got ${ptrDelta1.toString()}`);
  const scroll1 = await waitFor(async () => {
    const header = await scrollHeader(session);
    return header.view > scroll0.view ? header : null;
  }, "first wheel changes console scroll view", 5000, 10);
  assert.equal(scroll1.count, scroll0.count, "wheel scrollback count should remain stable");
  const frame1 = await waitFrameChange(session, frameHash0);

  const wheel2 = session.sendPointerWheel(10, 10, 0, -1000);
  assert.equal(wheel2, 1, "second pointer wheel event publication");
  const ptrH2g1 = toBig(pointerMailbox1.h2g.producer);
  const pointerMailbox2 = await waitMailboxDrained(session, req, 1, ptrH2g1 + 96n, 5000);
  const ptrDelta2 = toBig(pointerMailbox2.h2g.producer) - ptrH2g1;
  assert.ok(ptrDelta2 >= 96n && ptrDelta2 % 96n === 0n, `second pointer mailbox bytes should be ZPP2 frames, got ${ptrDelta2.toString()}`);
  const scroll2 = await waitFor(async () => {
    const header = await scrollHeader(session);
    return header.view > scroll1.view ? header : null;
  }, "second wheel changes console scroll view", 5000, 10);
  const frame2 = await waitFrameChange(session, frame1.hash);

  const pointerWire1 = await session.inputWireState();
  assert.ok(pointerWire1.pointer.producer > pointerWire0.pointer.producer, "legacy pointer producer must advance on wheel");
  assert.equal(
    pointerWire1.pointer.consumer,
    pointerWire0.pointer.consumer,
    "legacy pointer consumer must remain frozen while mouse hub endpoint is active",
  );

  // Inputdev hotplug / stale generation / handover / restart / remove / reinsert loop.
  const insertResult = await req("insert", { slot: 2, descriptor: makeSyntheticDescriptor("LoopV1") });
  assert.ok(insertResult.ok && insertResult.code === "ok", `insert failed ${stringify(insertResult)}`);
  assert.equal(insertResult.slotId, 2, "inserted slot id");
  const insertGen = toBig(insertResult.generation);
  assert.ok(insertGen > 0n, "insert generation must advance");

  const payload1 = new TextEncoder().encode("hello-driver-echo");
  const echo1 = await sendEcho(session, req, 2, payload1, "inputdev insert echo");
  const listAfterInsert = await runCommand(session, "drv list h1");
  const inputLine1 = driverLine(listAfterInsert.out, "inputdev.zo");
  assert.ok(inputLine1, `inputdev.zo missing after insert: ${stringify(listAfterInsert.out)}`);
  assert.ok(driverLine(listAfterInsert.out, "kbd.zo") && driverLine(listAfterInsert.out, "mouse.zo"), "kbd/mouse must remain listed");
  assert.equal(await runCount(session, "c1"), 3, "driver count after inputdev insert");
  const snapInsert = await assertMailboxMatchesSlot(session, req, 2, "inputdev inserted");
  assert.equal(toBig(slotOf(snapInsert, 2).generation), insertGen, "slot2 generation after insert");

  const replaceResult = await req("replace", { slot: 2, descriptor: makeSyntheticDescriptor("LoopV2") });
  assert.ok(replaceResult.ok && replaceResult.code === "ok", `replace failed ${stringify(replaceResult)}`);
  const replaceGen = toBig(replaceResult.generation);
  assert.ok(replaceGen > insertGen, "replace must advance generation");
  const payload2 = new Uint8Array([1, 2, 3, 250, 251, 0, 65]);
  const echo2 = await sendEcho(session, req, 2, payload2, "inputdev replace generation echo");
  const snapReplace = await assertMailboxMatchesSlot(session, req, 2, "inputdev replaced");
  assert.equal(toBig(slotOf(snapReplace, 2).generation), replaceGen, "slot2 generation after replace");
  const stateAfterReplace = await waitHandover(
    session,
    "11",
    (state) => state.len === 24 && state.frame > 0,
    "24-byte handover state saved on replace SIGTERM",
  );
  /* Advance the replacement generation's in-memory frame counter well past the
     predecessor's saved value so the later term/remove handover payloads are
     distinguishable even when a fresh generation happens to land on the same
     small frame number. */
  for (let index = 0; index < 16; index += 1) {
    const warm = new TextEncoder().encode(`handover-warm-${index}`);
    await sendEcho(session, req, 2, warm, `inputdev pre-term echo ${index}`);
  }

  const listForTerm = await runCommand(session, "drv list h2");
  const termLine = driverLine(listForTerm.out, "inputdev.zo");
  assert.ok(termLine, "inputdev line before term");
  const termPid = parseDriverPid(termLine, "inputdev.zo");
  const termCommand = await runCommand(session, `drv term ${termPid}`, 15000);
  assert.ok(termCommand.out.some((line) => line.includes("terminated")), `drv term output ${stringify(termCommand.out)}`);
  const stateAfterTerm = await waitHandover(
    session,
    "12",
    (state) => state.len === 24 && state.frame > stateAfterReplace.frame,
    "24-byte handover state saved on SIGTERM stop",
  );
  let termListSerial = 0;
  await waitFor(async () => {
    termListSerial += 1;
    const { out } = await runCommand(session, `drv list h3${termListSerial}`);
    return driverLine(out, "inputdev.zo") === null ? out : null;
  }, "inputdev stopped after drv term (manual stop is not auto-restarted)", 5000, 50);
  const listAfterTerm = await runCommand(session, "drv list h3");
  assert.ok(driverLine(listAfterTerm.out, "kbd.zo") && driverLine(listAfterTerm.out, "mouse.zo"), "kbd/mouse must survive inputdev term");
  assert.equal(await runCount(session, "c2"), 2, "driver count after manual term");

  const removeResult = await req("remove", { slot: 2 });
  assert.ok(removeResult.ok && removeResult.code === "ok", `remove failed ${stringify(removeResult)}`);
  const removeGen = toBig(removeResult.generation);
  assert.ok(removeGen > replaceGen, "remove must advance generation");
  let removeListSerial = 0;
  await waitFor(async () => {
    removeListSerial += 1;
    const { out } = await runCommand(session, `drv list h4${removeListSerial}`);
    return driverLine(out, "inputdev.zo") === null ? out : null;
  }, "inputdev removed from driver list", 5000, 50);
  assert.equal(await runCount(session, "c3"), 2, "driver count after inputdev remove");
  const absentSend = await req("hostSend", { slot: 2, bytes: [1, 2, 3] });
  assert.ok(!absentSend.ok && absentSend.code === "absent", `hostSend after remove should be absent: ${stringify(absentSend)}`);

  const reinsertResult = await req("insert", { slot: 2, descriptor: makeSyntheticDescriptor("LoopV4") });
  assert.ok(reinsertResult.ok && reinsertResult.code === "ok", `reinsert failed ${stringify(reinsertResult)}`);
  const reinsertGen = toBig(reinsertResult.generation);
  assert.ok(reinsertGen > removeGen, "reinsert must start a new generation");
  const payload4 = new Uint8Array([254, 0, 1, 2, 127, 128, 255, 65, 66]);
  const echo4 = await sendEcho(session, req, 2, payload4, "inputdev reinsert echo");
  const snapReinsert = await assertMailboxMatchesSlot(session, req, 2, "inputdev reinserted");
  assert.equal(toBig(slotOf(snapReinsert, 2).generation), reinsertGen, "slot2 generation after reinsert");

  /* Removing a live custom device sends SIGTERM, lets the driver export its
     current-generation handover, revokes endpoints/claims, and removes it. */
  const removeRunning = await req("remove", { slot: 2 });
  assert.ok(removeRunning.ok && removeRunning.code === "ok", `remove running device failed ${stringify(removeRunning)}`);
  const removeRunningGen = toBig(removeRunning.generation);
  assert.ok(removeRunningGen > reinsertGen, "removing live device must advance generation");
  const stateAfterRemove = await waitHandover(
    session,
    "13",
    (state) => state.len === 24 && state.frame !== stateAfterTerm.frame,
    "24-byte handover state saved on live device removal",
  );
  let removeRunningSerial = 0;
  await waitFor(async () => {
    removeRunningSerial += 1;
    const { out } = await runCommand(session, `drv list h5${removeRunningSerial}`);
    return driverLine(out, "inputdev.zo") === null ? out : null;
  }, "live inputdev removed from driver list", 5000, 50);
  assert.equal(await runCount(session, "c4"), 2, "driver count after live remove");

  const reinsertAgain = await req("insert", { slot: 2, descriptor: makeSyntheticDescriptor("LoopV5") });
  assert.ok(reinsertAgain.ok && reinsertAgain.code === "ok", `second reinsert failed ${stringify(reinsertAgain)}`);
  const reinsertAgainGen = toBig(reinsertAgain.generation);
  assert.ok(reinsertAgainGen > removeRunningGen, "second reinsert must start a new generation");
  const payload5 = new TextEncoder().encode("after-reinsert-term-echo");
  const echo5 = await sendEcho(session, req, 2, payload5, "inputdev second reinsert echo");
  const listFinal = await runCommand(session, "drv list h6");
  assert.ok(driverLine(listFinal.out, "inputdev.zo"), "inputdev.zo missing after reinsert");
  assert.ok(driverLine(listFinal.out, "kbd.zo") && driverLine(listFinal.out, "mouse.zo"), "kbd/mouse missing at end");
  assert.equal(await runCount(session, "c5"), 3, "driver count after second reinsert");
  const targetLatency = await measureTargetLatency(session, req, 100, 10);
  const controlLatency = await measureControlLatency(req, 50, 5);
  const listAfterPerf = await runCommand(session, "drv list h7");
  assert.ok(driverLine(listAfterPerf.out, "kbd.zo") && driverLine(listAfterPerf.out, "mouse.zo") && driverLine(listAfterPerf.out, "inputdev.zo"), "drivers must survive performance samples");
  assert.equal(await runCount(session, "c6"), 3, "driver count after performance samples");
  assertNoFaults(session, "main end");

  return {
    summary: {
      bootMs: bootElapsed,
      keyP50: latencyKey.p50,
      keyP95: latencyKey.p95,
      keyP99: latencyKey.p99,
      keyMax: latencyKey.max,
      commitP95: latencyCommit.p95,
      commitP99: latencyCommit.p99,
      targetP50: targetLatency.p50,
      targetP95: targetLatency.p95,
      targetP99: targetLatency.p99,
      targetMax: targetLatency.max,
      controlP50: controlLatency.p50,
      controlP95: controlLatency.p95,
      controlP99: controlLatency.p99,
      controlMax: controlLatency.max,
      handoverStates: [stateAfterReplace, stateAfterTerm, stateAfterRemove],
      generations: [toNum(insertGen), toNum(replaceGen), toNum(removeGen), toNum(reinsertGen), toNum(removeRunningGen), toNum(reinsertAgainGen)],
    },
    bootMs: bootElapsed,
    initial: { fedCount, drivers: physicalList.out },
    latency: { boundary: LATENCY_BOUNDARY, key: latencyKey, textCommit: latencyCommit },
    targetLatency: { boundary: TARGET_LATENCY_BOUNDARY, visibility: targetLatency, consume: targetLatency.consume },
    controlLatency: { boundary: CONTROL_LATENCY_BOUNDARY, cycle: controlLatency },
    legacy: {
      keyboardHub: {
        producerDelta: keystrokesLegacyProducer,
        consumerDelta: keystrokesLegacyConsumerDelta,
        hubConsumerBefore: kbdHubBefore.toString(),
        hubConsumerAfter: kbdHubAfter.toString(),
      },
      pointerHub: {
        producerBefore: pointerWire0.pointer.producer,
        producerAfter: pointerWire1.pointer.producer,
        consumerBefore: pointerWire0.pointer.consumer,
        consumerAfter: pointerWire1.pointer.consumer,
      },
    },
    pointer: {
      scrollBefore: scroll0,
      scrollAfter1: scroll1,
      scrollAfter2: scroll2,
      frameHashBefore: frameHash0,
      frameHashAfter1: frame1.hash,
      frameHashAfter2: frame2.hash,
      frame1,
      frame2,
      mailboxBytes1: ptrDelta1.toString(),
      mailboxBytes2: ptrDelta2.toString(),
    },
    hotplug: {
      echo1,
      echo2,
      echo4,
      echo5,
      handoverStates: [stateAfterReplace, stateAfterTerm, stateAfterRemove],
      generations: [toNum(insertGen), toNum(replaceGen), toNum(removeGen), toNum(reinsertGen), toNum(removeRunningGen), toNum(reinsertAgainGen)],
      termPid,
      terminatedAfterTerm: true,
      removedRunningGeneration: toNum(removeRunningGen),
    },
    faults: session.faults().length,
  };
}

/* --------------------------- fallback scenario --------------------------- */

async function verifyLegacyPointer(session) {
  await runSeq50(session);
  await waitPrompt(session, 5000);
  const scroll0 = await scrollHeader(session);
  assert.ok(scroll0.count > 0, "scrollback content missing in legacy pointer test");
  const frameHash0 = await waitFor(() => currentFrameHash(session), "fallback initial frame", 5000, 20);
  const wire0 = await session.inputWireState();
  const sent = session.sendPointerWheel(10, 10, 0, -1000);
  assert.equal(sent, 1, "legacy pointer wheel event publication");
  const scroll1 = await waitFor(async () => {
    const header = await scrollHeader(session);
    return header.view > scroll0.view ? header : null;
  }, "legacy pointer wheel changes scroll view", 5000, 10);
  const wire1 = await waitFor(async () => {
    const wire = await session.inputWireState();
    return wire.pointer.producer > wire0.pointer.producer
      && wire.pointer.consumer === wire.pointer.producer
      ? wire
      : null;
  }, "legacy pointer ring consumed", 5000, 10);
  const frame = await waitFrameChange(session, frameHash0);
  return {
    scrollBefore: scroll0,
    scrollAfter: scroll1,
    frameHashBefore: frameHash0,
    frameHashAfter: frame.hash,
    wireBefore: wire0.pointer,
    wireAfter: wire1.pointer,
  };
}

async function scenarioFallback(session, req) {
  const bootStarted = performance.now();
  await waitFor(
    () => session.bootMarks().some((mark) => mark.Name === "prompt"),
    "fallback boot prompt",
    BOOT_TIMEOUT_MS,
    20,
  );
  await waitPrompt(session, 15000);
  const bootMs = Number((performance.now() - bootStarted).toFixed(1));
  assertNoFaults(session, "fallback after boot");

  const list0 = await runCommand(session, "drv list fb0");
  assert.ok(
    list0.out.some((line) => line.includes("drv: no .zo tasks")),
    `fallback drv list should have no tasks: ${JSON.stringify(list0.out)}`,
  );
  assert.equal(await runCount(session, "fc0"), 0, "fallback driver count");
  await verifyKeypad(session);
  const wireBefore = await session.inputWireState();

  const echo = await runCommand(session, "echo fallback-legacy-ok");
  assert.ok(
    echo.out.some((line) => line.includes("fallback-legacy-ok")),
    `fallback shell output missing token: ${JSON.stringify(echo.out)}`,
  );
  const wireAfterKeyboard = await waitFor(async () => {
    const wire = await session.inputWireState();
    return wire.keyboard.producer > wireBefore.keyboard.producer
      && wire.keyboard.consumer === wire.keyboard.producer
      ? wire
      : null;
  }, "legacy keyboard ring drained", 10000, 10);

  const pointer = await verifyLegacyPointer(session);
  const list1 = await runCommand(session, "drv list fb1");
  assert.ok(list1.out.some((line) => line.includes("drv: no .zo tasks")), "fallback must remain without managed drivers");
  assertNoFaults(session, "fallback end");

  return {
    summary: {
      bootMs,
      drivers: 0,
      kbdProducerDelta: wireAfterKeyboard.keyboard.producer - wireBefore.keyboard.producer,
      pointerProducerDelta: pointer.wireAfter.producer - pointer.wireBefore.producer,
    },
    bootMs,
    keyboard: {
      wireBefore: wireBefore.keyboard,
      wireAfter: wireAfterKeyboard.keyboard,
      shellOutput: echo.out,
    },
    pointer,
    faults: session.faults().length,
  };
}

/* --------------------------- failure-isolation scenario -------------------------- */

async function scenarioFailure(session, req) {
  const bootStarted = performance.now();
  await waitFor(
    () => session.bootMarks().some((mark) => mark.Name === "prompt"),
    "failure boot prompt",
    BOOT_TIMEOUT_MS,
    20,
  );
  await waitPrompt(session, 15000);
  const bootMs = Number((performance.now() - bootStarted).toFixed(1));
  assertNoFaults(session, "failure after boot");

  // Give failed spawn attempts/retries time to settle, then require an empty managed list.
  await sleep(600);
  assertNoFaults(session, "failure after driver retries settle");
  const list0 = await runCommand(session, "drv list fi0");
  assert.ok(
    list0.out.some((line) => line.includes("drv: no .zo tasks")),
    `failure isolation should load no live tasks: ${JSON.stringify(list0.out)}`,
  );
  assert.equal(await runCount(session, "fic0"), 0, "failure isolation driver count");
  const wireBefore = await session.inputWireState();

  const echo = await runCommand(session, "echo failure-isolation-ok");
  assert.ok(
    echo.out.some((line) => line.includes("failure-isolation-ok")),
    `failure-isolation shell output missing token: ${JSON.stringify(echo.out)}`,
  );
  const wireAfterKeyboard = await waitFor(async () => {
    const wire = await session.inputWireState();
    return wire.keyboard.producer > wireBefore.keyboard.producer
      && wire.keyboard.consumer === wire.keyboard.producer
      ? wire
      : null;
  }, "failure isolation legacy keyboard ring drained", 10000, 10);

  const pointer = await verifyLegacyPointer(session);
  const list1 = await runCommand(session, "drv list fi1");
  assert.ok(
    list1.out.some((line) => line.includes("drv: no .zo tasks")),
    `failure isolation driver list should stay empty: ${JSON.stringify(list1.out)}`,
  );
  assertNoFaults(session, "failure end");

  return {
    summary: {
      bootMs,
      drivers: 0,
      kbdProducerDelta: wireAfterKeyboard.keyboard.producer - wireBefore.keyboard.producer,
      pointerProducerDelta: pointer.wireAfter.producer - pointer.wireBefore.producer,
    },
    bootMs,
    keyboard: {
      wireBefore: wireBefore.keyboard,
      wireAfter: wireAfterKeyboard.keyboard,
      shellOutput: echo.out,
    },
    pointer,
    faults: session.faults().length,
  };
}

/* ------------------------------- child entry ------------------------------ */

async function runChild() {
  const work = path.resolve(process.argv[3]);
  const scenario = process.argv[4];
  const nasPort = Number(process.argv[5]);
  const rootDir = path.join(work, "Root");
  const outBuild = path.join(work, "headless");
  let session = null;
  let closeServer = null;
  let payload = null;

  try {
    assert.ok(Number.isInteger(nasPort) && nasPort > 0 && nasPort < 65536, `invalid NAS port ${process.argv[5]}`);
    for (const file of readAllFilesRecursive(outBuild)) {
      if (!file.endsWith(".mjs")) continue;
      const text = fs.readFileSync(file, "utf8");
      const updated = text.replace(/ws:\/\/127\.0\.0\.1:\d+\/fs/g, `ws://127.0.0.1:${nasPort}/fs`);
      if (updated !== text) fs.writeFileSync(file, updated, "utf8");
    }
    globalThis.__zerosHeadless = {
      workerEntry: path.join(outBuild, "worker-entry.mjs"),
      readyKind: "ready",
      faultKind: "fault",
      bundles: {
        board: path.join(outBuild, "board.mjs"),
        memory: path.join(outBuild, "memory.mjs"),
        cpu: path.join(outBuild, "cpu.mjs"),
        core: path.join(outBuild, "core.mjs"),
        gpu: path.join(outBuild, "gpu.mjs"),
      },
    };
    assert.ok(fs.existsSync(path.join(rootDir, "boot", "display")), "temp Root /boot/display missing");
    assert.ok(fs.existsSync(path.join(rootDir, "boot", "debug")), "temp Root /boot/debug missing");
    const serve = await import(pathToFileURL(path.join(repo, "ZerOS-PRO/Hardware/Nas/Server/serve.mjs")).href);
    const started = await serve.startServer(rootDir, nasPort);
    closeServer = started.close;
    globalThis.WebSocket = LargeFrameWebSocket;
    const machine = await import(pathToFileURL(path.join(outBuild, "Machine.mjs")).href + `?t=${Date.now()}`);
    const originalLog = console.log;
    console.log = (...args) => {
      if (!String(args[0]).includes("boot mark")) originalLog(...args);
    };
    session = await machine.start({ width: 640, height: 480, hertz: 60, quietFrames: true });

    const pending = new Map();
    globalThis.__zerosE2eResolve = (record) => {
      const item = pending.get(record.id);
      if (!item) return;
      pending.delete(record.id);
      clearTimeout(item.timer);
      if (record.ok === true) item.resolve(record.result);
      else item.reject(new Error(`e2e-devicebus ${record.op ?? ""} failed: ${record.error ?? "unknown"}`));
    };
    const req = (op, extra = {}) => new Promise((resolve, reject) => {
      const id = `e2e-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`e2e-devicebus ${op} timed out after 8000 ms`));
      }, 8000);
      pending.set(id, { resolve, reject, timer });
      session.page.E2eSend({ kind: "e2e-devicebus", id, op, ...extra });
    });

    const scenarios = {
      main: scenarioMain,
      fallback: scenarioFallback,
      failure: scenarioFailure,
    };
    assert.ok(scenarios[scenario], `unknown scenario ${scenario}`);
    const result = await scenarios[scenario](session, req);
    payload = { scenario, ok: true, result };
  } catch (error) {
    let debug = null;
    try {
      if (session) {
        const grid = await session.readGridText();
        let bootLog = null;
        try {
          bootLog = await session.readNasFile("/tmp/boot.log");
        } catch {}
        debug = {
          gridTail: grid.text.slice(-4000),
          gridRows: grid.rows.slice(-40),
          faults: session.faults(),
          bootMarks: session.bootMarks(),
          inputWire: await session.inputWireState(),
          bootLog: typeof bootLog === "string" ? bootLog.slice(-6000) : bootLog,
        };
      }
    } catch (debugError) {
      debug = { debugError: debugError?.message ?? String(debugError) };
    }
    payload = {
      scenario,
      ok: false,
      error: error?.stack ?? String(error),
      debug,
    };
  } finally {
    try { session?.stop?.(); } catch {}
    try {
      if (closeServer) await Promise.race([closeServer(), sleep(2000)]);
    } catch {}
    await sleep(50);
  }

  process.stdout.write(`${RESULT_PREFIX}${stringify(payload)}\n`);
  process.exit(payload.ok ? 0 : 1);
}

if (process.argv[2] === "--child") {
  await runChild();
} else {
  await runParent();
}
