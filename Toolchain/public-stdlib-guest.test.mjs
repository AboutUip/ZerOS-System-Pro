/**
 * Real guest probe for the public standard-library modules that previously
 * only had source or native-double coverage.
 *
 * It compiles two fresh Obr programs with obrc:
 *   - fixtures/public-stdlib-guest-binary.obr: obr.fs.binary read/write/append/
 *     copy plus missing, identity, non-regular and MaxBytes/TooBig error paths;
 *   - fixtures/public-stdlib-guest-core.obr: obr.fs.attr, obr.fs.directory,
 *     obr.fs.watch and obr.term.termio key paths.
 *
 * When the preserved headless product bundle and guest Root are present, the
 * test copies the Root into a unique temporary directory, rebuilds the current
 * kernel/firmware/shared print into that copy, boots the real guest shell and
 * runs the probes.  When that preserved runtime is absent the test still
 * compiles the probes and reports an explicit compile-only limitation.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import WebSocket from "ws";
import { firmwareTargets, kernelTarget, kernelZbinArgs } from "./Build/Plan.mjs";

class LargeFrameWebSocket extends WebSocket {
  constructor(url) {
    super(url, { maxPayload: 536870912 + 1024, perMessageDeflate: false });
  }
}

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const suffix = process.platform === "win32" ? ".exe" : "";
const obrc = path.join(repo, "Compiler/ObrCompiler", `obrc${suffix}`);
const lib = path.join(repo, "Compiler/ObrCompiler/lib");
/* Optional isolated compiler/library overrides for validating a compiler fix
   without touching the repository's public libraries. Defaults to the repo. */
const probeObrc = process.env.PUBLIC_STDLIB_GUEST_OBRC
  ? path.resolve(repo, process.env.PUBLIC_STDLIB_GUEST_OBRC)
  : obrc;
const probeLib = process.env.PUBLIC_STDLIB_GUEST_LIB
  ? path.resolve(repo, process.env.PUBLIC_STDLIB_GUEST_LIB)
  : lib;
const memory = path.join(repo, "ZerOS-PRO/Hardware/Memory");
const motherboard = path.join(repo, "ZerOS-PRO/Hardware/Motherboard");
const preservedWork = path.join(
  repo,
  "dev/Debug/ZAP-Rewrite/20261226-w60-final-closeout/scaling/nonblocking/work",
);
const srcBuild = path.join(preservedWork, "headless");
const preservedRoot = path.join(preservedWork, "Root");
const productRoot = path.join(repo, "ZerOS-PRO/Hardware/Nas/Root");
const unique = `${process.pid}-${Date.now().toString(36)}`;
const guestCore = `/bin/pstd-core-${unique}`;
const guestBinary = `/bin/pstd-binary-${unique}`;
const guestBase = `/temp/pstd-${unique}`;
const nasPort = 20000 + ((process.pid * 37) % 20000);
const markers = {
  core: "PUBLIC_STDLIB_CORE_OK",
  binary: "PUBLIC_STDLIB_BINARY_OK",
};

fs.mkdirSync(path.join(repo, "dev", "tmp"), { recursive: true });
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "public-stdlib-guest-"));
const rootDir = path.join(work, "Root");
const rootBin = path.join(rootDir, "bin");
const rootTemp = path.join(rootDir, "temp");
const rootTmp = path.join(rootDir, "tmp");
const keepWork = process.env.PUBLIC_STDLIB_GUEST_KEEP === "1";
const evidence = {
  ok: false,
  schema: "zeros.public-stdlib-guest/1",
  nasPort,
  mode: "compile-only",
  executionSkipped: null,
  compile: {},
  guest: {},
  markers: [],
};
let session = null;
let closeServer = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
async function waitFor(predicate, label, timeout = 180000, interval = 500) {
  const started = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error(`timeout waiting ${label}`);
    await sleep(interval);
  }
}
function runTool(tool, args) {
  const result = spawnSync(tool, args, {
    cwd: work,
    encoding: "utf8",
    windowsHide: true,
    timeout: 600000,
  });
  assert.equal(
    result.status,
    0,
    `${path.basename(tool)} ${args.join(" ")} failed:\n${result.stdout}\n${result.stderr}\n${result.error ?? ""}`,
  );
  return result;
}
function compileFixture(label, fixtureName, replacements, outputPath) {
  let source = fs.readFileSync(path.join(here, "fixtures", fixtureName), "utf8");
  for (const [token, value] of Object.entries(replacements)) {
    source = source.replaceAll(token, value);
  }
  const sourcePath = path.join(work, `${label}.obr`);
  fs.writeFileSync(sourcePath, source, "utf8");
  const includes = [probeLib, memory, motherboard].flatMap((dir) => ["-I", dir]);
  const result = spawnSync(
    probeObrc,
    [
      sourcePath,
      path.join(probeLib, "obr/proc/exit.obr"),
      "--legacy",
      "-pie",
      "-slot",
      "0",
      "-debug",
      "-zap",
      ...includes,
      "-o",
      outputPath,
    ],
    { cwd: work, encoding: "utf8", windowsHide: true, timeout: 300000 },
  );
  const summary = {
    ok: result.status === 0,
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    outputPath,
  };
  evidence.compile[label] = summary;
  return summary;
}
function latestKernelSourceMtime() {
  let latest = 0;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else latest = Math.max(latest, fs.statSync(full).mtimeMs);
    }
  };
  walk(path.join(repo, "ZerOS-PRO/Kernel"));
  return latest;
}
/* The preserved headless host bundle predates the ZNP2 statx/xattr verbs
   (17..21).  Its NAS transport only validates old verbs and rejects new ones
   with BadArgument before forwarding them to the current NAS server.  Patch a
   temporary copy of that host bridge only; the guest kernel and NAS server are
   always current source.  A fresh headless bundle that knows NasVerbStatx is
   used unmodified. */
function patchHostNasBridge(text) {
  if (text.includes("NasVerbStatx")) {
    return { text, patched: false };
  }
  const withPath = /const withPath = verb === NasVerbStat \|\| verb === NasVerbStat64 \|\| verb === NasVerbOpen \|\| verb === NasVerbMkdir \|\| verb === NasVerbRemove \|\| verb === NasVerbRename \|\| verb === NasVerbReaddir \|\| verb === NasVerbUtime \|\| verb === NasVerbMeta;/u;
  if (!withPath.test(text)) {
    return null;
  }
  let out = text.replace(withPath,
    "const withPath = verb === NasVerbStat || verb === NasVerbStat64 || verb === NasVerbOpen || verb === NasVerbMkdir || verb === NasVerbRemove || verb === NasVerbRename || verb === NasVerbReaddir || verb === NasVerbUtime || verb === NasVerbMeta || verb === 17 || verb === 18 || verb === 19 || verb === 20 || verb === 21;");
  const renameBranch = /(\n([ \t]*))\} else if \(verb === NasVerbRename\) \{/u;
  if (!renameBranch.test(out)) {
    return null;
  }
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
/* Current kernels observe host attention through CPU query field 21 so idle
   drivers wake on input without timer polling.  The preserved headless host
   bundle predates that field; patch a temporary copy so this stdlib probe can
   still boot the current product kernel. */
function patchHostCpuAttention(text) {
  if (text.includes("field === 21")) {
    return { text, patched: false };
  }
  const failSite = '        fail("unknown CPU field");';
  if (!text.includes(failSite)) {
    return null;
  }
  let out = text.replace(
    failSite,
    '        if (field === 21) {\n          return 0n;\n        }\n        fail("unknown CPU field");',
  );
  const guestSite = `        if (field === 20 && index === 0) {
          return true;
        }`;
  if (!out.includes(guestSite)) {
    return null;
  }
  out = out.replace(
    guestSite,
    `${guestSite}
        if (field === 21 && index === 0) {
          return true;
        }`,
  );
  const nativeSite = `        if (seatNumber === 1 && fieldNumber === 20 && indexNumber === 0) {
          const value = queryCpu(20, 0);
          requireOrdinal(ordinal).Executed += 1;
          return value;
        }`;
  if (!out.includes(nativeSite)) {
    return null;
  }
  out = out.replace(
    nativeSite,
    `${nativeSite}
        if (seatNumber === 1 && fieldNumber === 21 && indexNumber === 0) {
          const value = queryCpu(21, 0);
          requireOrdinal(ordinal).Executed += 1;
          return value;
        }`,
  );
  const zcp3Site = `            if (seatNumber === 1 && fieldNumber === 20 && indexNumber === 0) {
              const value = queryCpu(20, 0);
              mounted.Executed += 1;
              return value;
            }`;
  if (!out.includes(zcp3Site)) {
    return null;
  }
  out = out.replace(
    zcp3Site,
    `${zcp3Site}
            if (seatNumber === 1 && fieldNumber === 21 && indexNumber === 0) {
              const value = queryCpu(21, 0);
              mounted.Executed += 1;
              return value;
            }`,
  );
  return { text: out, patched: true };
}
function buildCurrentBootAssets(outBuild, rebuildKernel) {
  if (rebuildKernel) {
    const kernel = kernelTarget(repo);
    const kernelOutput = path.join(rootDir, "kernel", "start");
    runTool(obrc, [
      ...kernel.sources,
      ...kernel.includes.flatMap((dir) => ["-I", dir]),
      ...kernelZbinArgs,
      ...kernel.linkFlags,
      "-o",
      kernelOutput,
    ]);
    evidence.kernelRebuilt = true;
  } else {
    assert.ok(fs.existsSync(path.join(rootDir, "kernel/start")), "missing current guest kernel");
    evidence.kernelRebuilt = false;
  }

  const firmwareDir = path.join(work, "firmware");
  fs.mkdirSync(firmwareDir, { recursive: true });
  const programs = new Map();
  for (const target of firmwareTargets(repo)) {
    const output = path.join(firmwareDir, target.id);
    runTool(obrc, [
      ...target.sources,
      "--legacy",
      ...target.flags.filter((flag) => flag !== "-debug"),
      "-o",
      output,
    ]);
    programs.set(target.exportName, output);
  }
  const machinePath = path.join(outBuild, "Machine.mjs");
  const machineText = fs.readFileSync(machinePath, "utf8");
  const start = machineText.indexOf("    logoProgram = [");
  const endMarker = "    loadProgramSites = [];";
  const end = machineText.indexOf(endMarker, start);
  assert.ok(start >= 0 && end >= 0, "cannot locate inlined firmware in preserved Machine.mjs");
  const assignments = ["logoProgram", "biosProgram", "loadProgram"].map((name) => {
    const bytes = JSON.stringify(Array.from(fs.readFileSync(programs.get(name))));
    return `    ${name} = ${bytes};\n    ${name}Sites = [];`;
  }).join("\n");
  fs.writeFileSync(machinePath, machineText.slice(0, start) + assignments + machineText.slice(end + endMarker.length));
}

const productKernel = path.join(productRoot, "kernel/start");
const productRootFresh = fs.existsSync(path.join(productRoot, "os/sh"))
  && fs.existsSync(productKernel)
  && fs.statSync(productKernel).mtimeMs >= latestKernelSourceMtime();
const rootSource = productRootFresh ? productRoot : preservedRoot;
const rebuildKernel = !productRootFresh;
const runtimeAvailable = fs.existsSync(obrc)
  && fs.existsSync(path.join(srcBuild, "Machine.mjs"))
  && fs.existsSync(path.join(rootSource, "kernel/start"));
assert.ok(fs.existsSync(obrc), `missing compiler ${obrc}`);

const coreDir = `${guestBase}/core`;
const binDir = `${guestBase}/bin`;
const pathReplacements = {
  "@CORE_DIR@": coreDir,
  "@ATTR_FILE@": `${coreDir}/attr.txt`,
  "@WATCH_FILE@": `${coreDir}/watch.txt`,
  "@DATA@": `${binDir}/data.bin`,
  "@COPY@": `${binDir}/copy.bin`,
  "@APPEND@": `${binDir}/append.bin`,
  "@EMPTY@": `${binDir}/empty.bin`,
  "@SUBDIR@": `${binDir}/sub`,
  "@MISSING@": `${binDir}/missing.bin`,
  "@BAD@": `${binDir}/bad.bin`,
};

try {
  if (runtimeAvailable) {
    evidence.rootSource = productRootFresh ? "product" : "preserved";
    fs.cpSync(rootSource, rootDir, { recursive: true });
  }
  fs.mkdirSync(rootBin, { recursive: true });
  fs.mkdirSync(rootTemp, { recursive: true });
  fs.mkdirSync(rootTmp, { recursive: true });

  const coreBuild = compileFixture(
    "core",
    "public-stdlib-guest-core.obr",
    pathReplacements,
    path.join(rootDir, guestCore.slice(1)),
  );
  const binaryBuild = compileFixture(
    "binary",
    "public-stdlib-guest-binary.obr",
    pathReplacements,
    path.join(rootDir, guestBinary.slice(1)),
  );

  if (!runtimeAvailable) {
    evidence.executionSkipped = "missing preserved headless Machine.mjs or guest Root";
    assert.equal(coreBuild.ok, true, `core compile failed:\n${coreBuild.stdout}\n${coreBuild.stderr}`);
    assert.equal(binaryBuild.ok, true, `binary compile failed:\n${binaryBuild.stdout}\n${binaryBuild.stderr}`);
    evidence.ok = true;
    process.stdout.write(`${JSON.stringify({
      ok: evidence.ok,
      schema: evidence.schema,
      mode: evidence.mode,
      executionSkipped: evidence.executionSkipped,
      compiled: { core: coreBuild.ok, binary: binaryBuild.ok },
    }, null, 2)}\n`);
  } else {
    evidence.mode = "real-guest";

    /* Stage the unique guest directories for the probes. */
    const hostCore = path.join(rootDir, coreDir.slice(1));
    const hostBin = path.join(rootDir, binDir.slice(1));
    fs.mkdirSync(hostCore, { recursive: true });
    fs.mkdirSync(path.join(hostBin, "sub"), { recursive: true });

    /* A headless shell without the login gate; the service manager owns the console. */
    fs.rmSync(path.join(rootTmp, "boot.log"), { force: true });
    fs.writeFileSync(path.join(rootDir, "etc", "init.conf"), [
      "# public-stdlib-guest headless probe",
      "[console-shell]",
      "exec=/os/sh",
      "user=0",
      "group=0",
      "console=1",
      "restart=never",
      "enabled=yes",
      "",
    ].join("\n"), "utf8");

    /* Rebuild the shared print library into the temporary Root for the shell. */
    const sharedPrint = path.join(rootDir, "lib", "obr.sys.print.zdll");
    runTool(obrc, [
      path.join(lib, "obr/sys/print.obr"),
      path.join(lib, "obr/proc/proc.obr"),
      "--legacy",
      ...[memory, motherboard, lib].flatMap((dir) => ["-I", dir]),
      "-shared",
      "-slot",
      "0",
      "-o",
      sharedPrint,
    ]);
    assert.ok(fs.existsSync(sharedPrint), `missing rebuilt shared print ${sharedPrint}`);

    const outBuild = path.join(work, "headless");
    fs.mkdirSync(outBuild, { recursive: true });
    const patchedNasFiles = [];
    const patchedCpuFiles = [];
    for (const name of fs.readdirSync(srcBuild)) {
      const from = path.join(srcBuild, name);
      if (!fs.statSync(from).isFile()) continue;
      const to = path.join(outBuild, name);
      if (name.endsWith(".mjs")) {
        let text = fs.readFileSync(from, "utf8")
          .split("ws://127.0.0.1:8765/fs")
          .join(`ws://127.0.0.1:${nasPort}/fs`);
        if (name === "BoardDispatch.mjs" || name === "Machine.mjs") {
          const patched = patchHostNasBridge(text);
          assert.ok(patched !== null, `cannot locate preserved NAS host bridge in ${name}`);
          text = patched.text;
          if (patched.patched) patchedNasFiles.push(name);
        }
        if (name === "CpuDispatch.mjs") {
          const patched = patchHostCpuAttention(text);
          assert.ok(patched !== null, "cannot locate preserved CPU query field handler in CpuDispatch.mjs");
          text = patched.text;
          if (patched.patched) patchedCpuFiles.push(name);
        }
        fs.writeFileSync(to, text);
      } else {
        fs.copyFileSync(from, to);
      }
    }
    evidence.hostNasBridgePatched = patchedNasFiles.length > 0;
    const limitations = [];
    if (patchedNasFiles.length > 0) {
      limitations.push(`predates ZNP2 statx/xattr verbs (${patchedNasFiles.join(", ")})`);
    }
    if (patchedCpuFiles.length > 0) {
      limitations.push(`predates CPU query field 21 (${patchedCpuFiles.join(", ")})`);
    }
    if (limitations.length > 0) {
      evidence.runtimeLimitation = `preserved headless host bundle ${limitations.join(" and ")}; patched temporary host copy`;
    }
    buildCurrentBootAssets(outBuild, rebuildKernel);

    const workerEntry = path.join(outBuild, "worker-entry.mjs");
    fs.writeFileSync(workerEntry, `
import { parentPort, workerData } from "node:worker_threads";
import { pathToFileURL } from "node:url";
import WebSocket from ${JSON.stringify(import.meta.resolve("ws"))};
class LargeFrameWebSocket extends WebSocket {
  constructor(url) {
    super(url, { maxPayload: 536870912 + 1024, perMessageDeflate: false });
  }
}
globalThis.WebSocket = LargeFrameWebSocket;
globalThis.self = globalThis;
globalThis.crossOriginIsolated = true;
globalThis.__zerosHeadless = workerData.host;
if (typeof globalThis.ImageBitmap !== "function") globalThis.ImageBitmap = class ImageBitmap {};
globalThis.postMessage = (message) => parentPort.postMessage(message);
const pending = [];
let accept = null;
parentPort.on("message", (data) => {
  if (accept === null) pending.push(data);
  else accept(data);
});
const mod = await import(pathToFileURL(workerData.bundle).href);
let value = mod;
for (const part of workerData.acceptPath.split(".")) value = value?.[part];
if (typeof value !== "function") throw new Error("missing accept " + workerData.acceptPath);
accept = value;
for (const data of pending.splice(0)) accept(data);
parentPort.postMessage({ kind: "ready" });
`, "utf8");
    const manifestPath = path.join(outBuild, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    manifest.workerEntry = workerEntry;
    manifest.outputDir = outBuild;
    manifest.machine = path.join(outBuild, "Machine.mjs");
    for (const key of Object.keys(manifest.bundles)) {
      manifest.bundles[key] = path.join(outBuild, path.basename(manifest.bundles[key]));
    }
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    globalThis.__zerosHeadless = {
      workerEntry: manifest.workerEntry,
      readyKind: manifest.readyKind,
      faultKind: manifest.faultKind,
      bundles: manifest.bundles,
    };

    const serve = await import(pathToFileURL(path.join(repo, "ZerOS-PRO/Hardware/Nas/Server/serve.mjs")).href);
    const provision = await import(pathToFileURL(path.join(repo, "ZerOS-PRO/Hardware/Nas/Server/provision.mjs")).href);
    provision.seedDisplay();
    provision.seedDebug();
    const started = await serve.startServer(rootDir, nasPort);
    closeServer = started.close;
    globalThis.WebSocket = LargeFrameWebSocket;
    const machine = await import(pathToFileURL(path.join(outBuild, "Machine.mjs")).href);
    session = await machine.start({ width: 640, height: 480, hertz: 60, quietFrames: true });
    await waitFor(() => session.bootMarks().some((mark) => mark.Name === "prompt"), "shell prompt", 75000, 1000);
    evidence.booted = true;
    const grid = async () => (await session.readGridText()).text;

    if (coreBuild.ok) {
      await session.feed(`${guestCore}\n`, 20);
      await waitFor(async () => /PUBLIC_STDLIB_CORE_RESULT=\d+/u.test(await grid()), "core probe result", 120000, 400);
      await sleep(500);
      const coreOutput = await grid();
      const coreResult = Number(/PUBLIC_STDLIB_CORE_RESULT=(\d+)/u.exec(coreOutput)?.[1] ?? -1);
      evidence.guest.core = {
        result: coreResult,
        markers: [markers.core].filter((marker) => coreOutput.includes(marker)),
      };
    }
    if (binaryBuild.ok) {
      await session.feed(`${guestBinary}\n`, 20);
      await waitFor(async () => /PUBLIC_STDLIB_BINARY_RESULT=\d+/u.test(await grid()), "binary probe result", 120000, 400);
      await sleep(500);
      const binaryOutput = await grid();
      const binaryResult = Number(/PUBLIC_STDLIB_BINARY_RESULT=(\d+)/u.exec(binaryOutput)?.[1] ?? -1);
      evidence.guest.binary = {
        result: binaryResult,
        markers: [markers.binary].filter((marker) => binaryOutput.includes(marker)),
      };
    }
    const output = await grid();
    evidence.output = output;
    evidence.markers = [markers.core, markers.binary].filter((marker) => output.includes(marker));
    evidence.faults = session.faults();
    if (coreBuild.ok || binaryBuild.ok) {
      assert.deepEqual(evidence.faults, [], `guest reported hidden faults:\n${JSON.stringify(evidence.faults, null, 2)}`);
    }

    assert.equal(coreBuild.ok, true, `core compile failed:\n${coreBuild.stdout}\n${coreBuild.stderr}`);
    assert.equal(binaryBuild.ok, true, `binary compile failed:\n${binaryBuild.stdout}\n${binaryBuild.stderr}`);
    if (coreBuild.ok) {
      assert.equal(evidence.guest.core.result, 0, `guest core probe failed:\n${output}`);
      assert.ok(evidence.guest.core.markers.includes(markers.core), `guest core output is missing ${markers.core}:\n${output}`);
    }
    if (binaryBuild.ok) {
      assert.equal(evidence.guest.binary.result, 0, `guest binary probe failed:\n${output}`);
      assert.ok(evidence.guest.binary.markers.includes(markers.binary), `guest binary output is missing ${markers.binary}:\n${output}`);
    }
    evidence.ok = true;
    const summary = {
      ok: evidence.ok,
      schema: evidence.schema,
      mode: evidence.mode,
      nasPort,
      markers: evidence.markers,
      compile: {
        core: coreBuild.ok,
        binary: binaryBuild.ok,
      },
      guest: evidence.guest,
    };
    if (evidence.runtimeLimitation) summary.runtimeLimitation = evidence.runtimeLimitation;
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  }
} catch (error) {
  evidence.error = error instanceof Error ? `${error.stack ?? error.message}` : String(error);
  try { evidence.grid = (await session?.readGridText?.())?.text ?? null; } catch { /* closed */ }
  try { evidence.bootMarks = session?.bootMarks?.() ?? null; } catch { /* closed */ }
  try { evidence.faults = evidence.faults ?? session?.faults?.() ?? null; } catch { /* closed */ }
  try { evidence.lastFault = session?.lastFault?.() ?? null; } catch { /* closed */ }
  try { evidence.nasDiagnostics = session?.nasDiagnostics?.() ?? null; } catch { /* closed */ }
  try { evidence.bootLog = await session?.readNasFile?.("/tmp/boot.log") ?? null; } catch { /* closed */ }
  if (keepWork) evidence.workDir = work;
  process.stderr.write(`${evidence.error}\n`);
  process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
  process.exitCode = 1;
} finally {
  try { session?.stop?.(); } catch { /* closed */ }
  /* The preserved host bundle may keep workers/upgrade connections alive; bound shutdown. */
  try { await Promise.race([closeServer?.(), sleep(5000)]); } catch { /* closed */ }
  if (keepWork) {
    process.stdout.write(`kept work directory: ${work}\n`);
  } else {
    try { fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* ignore */ }
  }
  await sleep(300);
  process.exit(process.exitCode ?? 0);
}
