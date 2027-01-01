/**
 * npm run boot:zbin:probe [-- --single=2 | --negative]
 * Node 22+, local Chromium, obrc and zbin-tool. Each case owns a fresh empty
 * volume, ROM directory, Vite cache, browser profile and loopback listeners.
 * Sizes refer to ImageContract effective imageBytes, including zero-fill.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { createServer as createHttpServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "vite";
import { isCliMain } from "./Build/CliMain.mjs";
import { firmwareTargets } from "./Build/Plan.mjs";
import { browserExecutable } from "./browser-executable.mjs";
import { nasBrowserPipe } from "./nas-kiosk.mjs";
import { redirectGuestEndpoints } from "./i1-vite.mjs";
import { startServer } from "../ZerOS-PRO/Hardware/Nas/Server/serve.mjs";
import { createFixtureContext, buildZasmFixture, MIB } from "./zbin-load-fixtures.mjs";
import { inspectImageBytes, inspectImageFile } from "./image-contract-host.mjs";

const repo = path.resolve(import.meta.dirname, "..");
const sizes = [2, 16, 32, 64];

function temporaryBase() {
  const base = path.resolve(process.env.ZEROS_TEST_TMP || os.tmpdir());
  const excluded = [path.join(repo, "ZerOS-PRO/Hardware/Nas"), process.env.ZEROS_GUEST_ROOT].filter(Boolean);
  function check(directory) {
    for (const volume of excluded) {
      const relative = path.relative(volume, directory);
      assert.ok(path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`),
        "temporary workspace must be outside NAS volumes");
    }
  }
  check(base);
  const resolved = fs.realpathSync.native(base);
  check(resolved);
  return resolved;
}

function kernelFaultSource(dataMemorySize, dataTailOffset) {
  const data = Buffer.alloc(32, 0);
  return [
    ".kind executable",
    ".entry 0",
    ".stack 65536",
    `.data ${data.toString("hex")}`,
    `.datamem ${dataMemorySize}`,
    ".export data_target data 0 8",
    `.export data_tail data ${dataTailOffset} 8`,
    ".export kernel_entry code 0 48",
    ".reloc code 8 0 address 0",
    "const r1,0,0,0,0,0",
    "call r61,r1,0,0,0,0",
    "halt",
    "",
  ].join("\n");
}

function buildKernelFixture(work, mib) {
  fs.mkdirSync(work, { recursive: true });
  const ctx = createFixtureContext(repo, work);
  const sites = "100\tkernelfault.obr\tkernelEntry\n101\tkernelfault.obr\tkernelEntry\n102\tkernelfault.obr\tkernelEntry\n";
  const base = buildZasmFixture(ctx, {
    name: "kernel-fault-base",
    kind: "executable",
    source: kernelFaultSource(32n, 24n),
    sites,
    basePc: "0x1000",
  });
  const baseInspection = inspectImageBytes(base.bytes, { role: "exec" });
  const target = BigInt(mib) * MIB;
  const delta = target - baseInspection.effectiveImageBytes;
  assert.ok(delta > 0n, `kernel fault base already exceeds ${mib} MiB`);
  const dataMemorySize = 32n + delta;
  const dataTailOffset = dataMemorySize - 8n;
  const fixture = buildZasmFixture(ctx, {
    name: `kernel-fault-${String(mib)}mib`,
    kind: "executable",
    source: kernelFaultSource(dataMemorySize, dataTailOffset),
    sites,
    basePc: "0x1000",
  });
  // CpuRuntime places firmware above the physical bridge. Resolve the actual
  // entry via the product loader, independently of the worker fault record.
  const start = 1n << 40n;
  const inspection = inspectImageBytes(fixture.bytes, {
    role: "exec", addressSpace: { start, end: start + 256n * MIB },
  });
  assert.equal(inspection.effectiveImageBytes, target, `kernel fixture exact ${mib} MiB effective imageBytes`);
  return {
    bytes: fixture.bytes,
    mib,
    target: target.toString(),
    fileBytes: fixture.bytes.length,
    effectiveImageBytes: inspection.effectiveImageBytes.toString(),
    entry: inspection.plan.main.entry.address,
  };
}

function checkFirmware(rom) {
  const counts = {};
  for (const { name } of firmwareTargets(repo)) {
    const { zbin } = inspectImageFile(path.join(rom, name), { role: "exec" });
    const code = zbin.sections.find(section => section.type === 1).bytes;
    const view = new DataView(code.buffer, code.byteOffset, code.byteLength);
    const selectors = [];
    for (let i = 0; i < code.length; i += 16) {
      if (view.getUint16(i, true) === 56) selectors.push(view.getBigUint64(i + 8, true));
    }
    counts[name] = selectors.length;
    if (name === "Load") {
      assert.ok(selectors.includes(0x10025n), "Load must use platform install");
      assert.ok(selectors.includes(0x10001n), "Load must use platform schedule");
    }
  }
  return counts;
}

// Observe the same Board Worker events as firmware-boot. No replacement ROM,
// CPU hook, guest input or simulated fault is involved.
function observeBoard() {
  const events = globalThis.__probe = { faults: [], stops: [] };
  globalThis.Worker = class extends Worker {
    constructor(...args) {
      super(...args);
      this.addEventListener("message", ({ data }) => {
        if (data?.kind === "fault" || data?.kind === "fault-log") {
          events.faults.push({ Core: data.core, Index: data.index, Op: data.op,
            Address: data.address, Text: data.message, Code: data.code });
        }
        if (data?.kind === "core-stop" && data.snapshot?.Mode === "zcp3") {
          events.stops.push({ core: data.ordinal, reason: data.reason, pc: data.snapshot.Pc,
            result: data.snapshot.Registers[0] });
        }
      });
    }
  };
}

async function boot(pipe, url, nasPort, negative, result, timeout) {
  const page = await pipe.attach();
  const endpoints = new Set();
  page.onEvent(({ method, params }) => {
    if (method === "Network.webSocketCreated") endpoints.add(params.url);
  });
  await page.send("Network.enable");
  await page.send("Page.enable");
  await page.send("Page.addScriptToEvaluateOnNewDocument", { source: `(${observeBoard.toString()})();` });
  const navigation = await page.send("Page.navigate", { url });
  assert.equal(navigation.errorText, undefined);
  const end = Date.now() + timeout;
  let rejectionAt;
  for (;;) {
    const state = await page.send("Runtime.evaluate", { returnByValue: true, expression: `
      globalThis.__probe && ({...globalThis.__probe, marks: globalThis.__zerosBoot?.map(m => m.Name) ?? []})` });
    assert.ok(!state.exceptionDetails, state.exceptionDetails?.text);
    const { marks = [], faults = [], stops = [] } = state.result.value ?? {};
    Object.assign(result, { bootMarks: marks, fault: faults[0] ?? null, stops, promptAbsent: !marks.includes("prompt") });
    assert.ok(!marks.includes("boot") && !marks.includes("prompt"), "unexpected normal kernel boot");
    if (negative) {
      assert.deepEqual(faults, [], "unexpected fault during truncated boot");
      assert.ok(!marks.includes("load-go") && !stops.some(stop => stop.core === 2), "truncated image reached core 2");
      if (marks.includes("guest-54")) rejectionAt ??= Date.now();
      if (rejectionAt !== undefined && Date.now() - rejectionAt >= 2500) break;
    } else if (faults.length) {
      assert.equal(faults.length, 1);
      break;
    }
    assert.ok(Date.now() < end, `boot timed out: ${marks.join(",")}`);
    await delay(200);
  }
  assert.deepEqual([...endpoints], [`ws://127.0.0.1:${nasPort}/fs`]);
  const marks = result.bootMarks;
  for (const name of ["logo", "loader", "bios", "bios-go", "load-enter", "load-open", "load-read"]) {
    assert.ok(marks.includes(name), `missing ${name}`);
  }
  assert.ok(marks.indexOf("load-enter") < marks.indexOf("load-open") && marks.indexOf("load-open") < marks.indexOf("load-read"));
  assert.equal(marks.includes("load-go"), !negative);
  assert.equal(marks.includes("guest-54"), negative);
  assert.ok(!marks.some(mark => ["flag-done", "flag-ack", "boot-loading"].includes(mark)));
  if (negative) {
    // Load writes 2 at byte 744; BIOS emits guest-54 after presenting failure.
    // boot-loading (52) is now exclusive to the successful flag value 1.
    assert.ok(marks.indexOf("guest-54") > marks.indexOf("load-read"));
    assert.ok(result.stops.some(s => s.core === 3 && s.reason === 0 && BigInt(s.result) === 0n), "Load did not halt normally");
    assert.ok(result.stops.some(s => s.core === 0 && s.reason === 0 && BigInt(s.result) === 1n), "BIOS did not return failure");
    result.checks = { rejectedBeforeCore2Execution: true, noTargetFault: true, biosRejected: true };
  } else {
    const fault = result.fault;
    assert.equal(fault.Core, 2);
    assert.equal(fault.Index, 1);
    assert.equal(fault.Op, "call");
    assert.match(fault.Text, /\bDENIED at 0x[\da-f]+: .*mapping is not executable/iu);
    const pc = BigInt(/\bat (0x[\da-f]+):/iu.exec(fault.Text)[1]);
    assert.equal(pc, BigInt(fault.Address));
    assert.equal(pc - BigInt(result.fixture.entry), 0x10n, "fault must be the DATA call at entry+0x10");
    result.checks = { targetCoreFault: true, faultPc0x10: true, faultMappingNotExecutable: true, faultDenied: true };
  }
  Object.assign(result.checks, { loaderRequested: true, noKernelBootMark: true, noPromptMark: true });
}

async function runCase(base, mib, negative, timeout) {
  const temp = fs.mkdtempSync(path.join(base, "w34-rom-"));
  const root = path.join(temp, "Root");
  const kernel = path.join(root, "kernel", "start");
  const rom = path.join(temp, "ROM");
  const result = { schema: "zeros.w34.boot-zbin-case/2", kind: negative ? "negative" : "positive", mib, ok: false };
  const cleanup = [];
  try {
    process.env.ZEROS_GUEST_ROOT = root;
    process.env.ZEROS_FIRMWARE_DIR = rom;
    process.env.ZEROS_FIRMWARE_PREBUILT = "0";
    process.env.ZEROS_ZBIN_OBRC = path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
    const { bytes, entry, ...fixture } = buildKernelFixture(path.join(temp, "fixtures"), mib);
    const injected = negative ? bytes.subarray(0, bytes.length - 1) : bytes;
    if (negative) assert.throws(() => inspectImageBytes(injected, { role: "exec" }),
      error => ["ZBIN_TRUNCATED", "IMAGE_FORMAT"].includes(error.code));
    result.fixture = { ...fixture, entry: `0x${entry.toString(16)}`, injectedBytes: injected.length,
      sha256: createHash("sha256").update(injected).digest("hex") };
    fs.mkdirSync(path.dirname(kernel), { recursive: true });
    fs.mkdirSync(path.join(root, "boot"));
    fs.writeFileSync(kernel, injected, { flag: "wx" });
    const nas = await startServer(root, 0);
    cleanup.push(async () => { await nas.close(); assert.equal(nas.server.listening, false); });
    result.port = nas.port;
    const vite = await createServer({
      configFile: path.join(import.meta.dirname, "vite.config.ts"), cacheDir: path.join(temp, "vite"),
      logLevel: "error", server: { middlewareMode: true, ws: false, hmr: false, watch: null,
        headers: { "Content-Security-Policy": `connect-src 'self' ws://127.0.0.1:${nas.port}` } },
      plugins: [{ name: "w34-isolated-boot", enforce: "pre",
        transformIndexHtml: { order: "post", handler: html => html.replace('<script type="module" src="/@vite/client"></script>', "") },
        transform: (code, id) => redirectGuestEndpoints(code, id, { nas: nas.port, nic: nas.port }),
      }],
    });
    cleanup.push(() => vite.close());
    result.platformInstructions = checkFirmware(rom);
    const http = createHttpServer(vite.middlewares);
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    cleanup.push(async () => {
      const closed = once(http, "close");
      http.close();
      http.closeAllConnections();
      await closed;
      assert.equal(http.listening, false);
    });
    result.httpPort = http.address().port;
    const child = spawn(browserExecutable(process.env.CHROME_PATH), ["--headless=new", "--disable-gpu",
      "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-sync",
      "--disable-extensions", "--remote-debugging-pipe", `--user-data-dir=${path.join(temp, "profile")}`, "about:blank"],
    { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], windowsHide: true });
    const pipe = nasBrowserPipe(child, () => {});
    cleanup.push(async () => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, "exit");
      const timer = setTimeout(() => child.kill(), 3000);
      try { await pipe.shutdown(); await exited; } finally { clearTimeout(timer); }
      assert.equal(child.exitCode, 0, "browser failed to exit cleanly");
    });
    await boot(pipe, `http://127.0.0.1:${result.httpPort}/?gpu=software`, nas.port, negative, result, timeout);
    assert.ok(fs.readFileSync(kernel).equals(injected), "fixture changed while booting");
    result.ok = true;
  } catch (error) {
    result.error = error.stack ?? String(error);
  } finally {
    const failures = [];
    for (const close of cleanup.reverse()) {
      try { await close(); } catch (error) { failures.push(String(error)); }
    }
    try {
      fs.rmSync(temp, { recursive: true, force: true, maxRetries: 12 });
      assert.ok(!fs.existsSync(temp));
    } catch (error) { failures.push(String(error)); }
    result.reclaimed = failures.length === 0;
    if (!result.reclaimed) { result.ok = false; result.cleanupErrors = failures; }
  }
  return result;
}

if (isCliMain(import.meta)) {
  const args = process.argv.slice(2);
  const selected = args.filter(arg => !arg.startsWith("--timeout="));
  const timeout = Number(args.find(arg => arg.startsWith("--timeout="))?.slice(10) ?? 90000);
  assert.ok(Number.isSafeInteger(timeout) && timeout > 0, "invalid timeout");
  assert.ok(selected.length <= 1 && selected.every(arg => arg === "--negative" || sizes.some(n => arg === `--single=${n}`)),
    "expected --single=2|16|32|64 or --negative; paths and ports are allocated privately");
  const base = temporaryBase();
  const cases = [];
  for (const choice of selected.length ? selected : [...sizes.map(n => `--single=${n}`), "--negative"]) {
    const negative = choice === "--negative";
    const result = await runCase(base, negative ? 2 : Number(choice.slice(9)), negative, timeout);
    cases.push(result);
    if (!result.ok) { process.exitCode = 1; break; }
  }
  console.log(JSON.stringify(selected.length ? cases[0] : {
    schema: "zeros.w34.boot-zbin-probe/2", ok: cases.length === sizes.length + 1 && cases.every(c => c.ok), sizesMiB: sizes, cases,
  }, null, 2));
}
