import { installTerminalObservation, waitForTerminal, typeTerminalCommand, isTraceClosed } from "./i1-terminal-observe.mjs";
import { probePort, probePorts, isolatedViteArguments } from "./i1-vite.mjs";
/**
 * I1 fixed-environment browser sampler (independent command probes).
 *
 * Drives the real product page in a foreground headed Chrome through CDP with
 * real keyboard events on fixed ports (Vite preview 15181, single NAS 18765),
 * clean temporary browser profiles, closed host trace (boot/debug=0), and
 * records submit-to-prompt timings from the page Enter keydown timestamp to the
 * shell prompt observed in the terminal grid. The current guest runs independent sessions.
 * Copy workloads collect trace-independent PerfProbe service marks and keep
 * submit-to-prompt time separately from the two copy phases.
 * Unsupported workloads are rejected rather than synthesized. Missing/timeout/
 * crash samples are recorded as non-ok status objects and never filled/dropped.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isolatedGuestRoot, nasArguments, prepareEvidenceDirectory, requireBuiltGuest, requireTerminalGuest } from "./i1-guest-root.mjs";
import { COMMAND_FIXTURE_LOAD, createCommandFixtures } from "./i1-command-fixtures.mjs";
import { protocolById } from "../Compiler/Debugger/Tools/protocol-constants.generated.mjs";
import { environmentFingerprint, summarizeSamples } from "./i1-bench-lib.mjs";
import {
  I1_RUNNER_SAMPLES_SCHEMA,
  buildSamplePlan,
} from "./i1-bench-runner.mjs";
import { getWorkloadById } from "./i1-workload-manifest.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const runnerScript = path.join(here, "i1-bench-runner.mjs");

export const I1_SAMPLER_METADATA_SCHEMA = "zeros.performance.i1-browser-sampler/1";
export const I1_SAMPLER_FIXED_PORTS = probePorts();

export const I1_BROWSER_WORKLOADS = Object.freeze({
  "cmd-wc-1mib": Object.freeze({
    id: "cmd-wc-1mib",
    command: "wc -l /temp/test/mid-1m.txt",
    expectedStdout: "34541 /temp/test/mid-1m.txt",
    timeoutMs: 60000,
  }),
  "cmd-head-1mib": Object.freeze({
    id: "cmd-head-1mib",
    command: "head -n 10 /temp/test/mid-1m.txt",
    timeoutMs: 60000,
  }),
  "cmd-file-6.3mib": Object.freeze({
    id: "cmd-file-6.3mib",
    command: "file /temp/test/big.txt",
    timeoutMs: 60000,
  }),
  "cmd-cp-1mib": Object.freeze({
    id: "cmd-cp-1mib",
    command: "cp /temp/test/mid-1m.txt /temp/test/copy-me.txt",
    timeoutMs: 60000,
    persistence: Object.freeze({
      source: "mid-1m.txt",
      destination: "copy-me.txt",
    }),
  }),
  "cmd-ls-1000": Object.freeze({
    id: "cmd-ls-1000",
    command: "ls /temp/test/many",
    timeoutMs: 120000,
  }),
  "cmd-cat-controlled-short": Object.freeze({
    id: "cmd-cat-controlled-short",
    command: "cat /temp/test/cat-short.txt",
    timeoutMs: 60000,
  }),
  "storage-cp-1mib-data": Object.freeze({
    id: "storage-cp-1mib-data",
    command: "cp /temp/test/mid-1m.txt /temp/test/copy-me.txt",
    timeoutMs: 60000,
    persistence: Object.freeze({
      source: "mid-1m.txt",
      destination: "copy-me.txt",
    }),
    phaseProbe: "cp",
    phaseMetric: "data",
  }),
  "storage-cp-1mib-e2e": Object.freeze({
    id: "storage-cp-1mib-e2e",
    command: "cp /temp/test/mid-1m.txt /temp/test/copy-me.txt",
    timeoutMs: 60000,
    persistence: Object.freeze({
      source: "mid-1m.txt",
      destination: "copy-me.txt",
    }),
    phaseProbe: "cp",
    phaseMetric: "non-data",
  }),
});

const FIXTURE_FILES = ["mid-1m.txt", "big.txt", "cat-short.txt", "small.txt"];
const FIXTURE_DIRECTORY = "many";
export const COPY_OPERATIONS = Object.freeze(Object.fromEntries(
  protocolById("ZKABI2").tables.find(({ name }) => name === "KABIOperation").rows
    .filter(({ name }) => ["open", "close", "read", "write", "pread", "pwrite", "flush", "exit", "wait", "stat"].includes(name))
    .map(({ name, code }) => [name, code]),
));

function sha256(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function sha256File(file) {
  return sha256(fs.readFileSync(file));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function findChromeExecutable() {
  const explicit = process.env.ZEROS_I1_CHROME;
  if (typeof explicit === "string" && explicit.length > 0) return explicit;
  const bases = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA]
    .filter((value) => typeof value === "string" && value.length > 0);
  const relatives = [
    ["Google", "Chrome", "Application", "chrome.exe"],
    ["Microsoft", "Edge", "Application", "msedge.exe"],
    ["Chromium", "Application", "chrome.exe"],
  ];
  for (const base of bases) {
    for (const relative of relatives) {
      const candidate = path.join(base, ...relative);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function parseArgs(argv) {
  const valueFlags = new Set([
    "--workloads",
    "--workload",
    "--out",
    "--root",
    "--chrome",
    "--rounds",
    "--limit-runs",
    "--generated-at",
    "--key-delay",
  ]);
  const options = {
    workloads: "cmd-wc-1mib",
    out: null,
    root: repo,
    chrome: findChromeExecutable(),
    rounds: undefined,
    limitRuns: null,
    generatedAt: undefined,
    keyDelay: 15,
    planOnly: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (raw === "--help" || raw === "-h") {
      options.help = true;
      continue;
    }
    if (raw === "--plan-only") {
      options.planOnly = true;
      continue;
    }
    const equal = raw.indexOf("=");
    const flag = equal >= 0 ? raw.slice(0, equal) : raw;
    if (!valueFlags.has(flag)) throw new Error(`unknown option ${JSON.stringify(raw)}`);
    let value;
    if (equal >= 0) value = raw.slice(equal + 1);
    else {
      value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`${flag} requires a value`);
      index += 1;
    }
    if (flag === "--workloads" || flag === "--workload") options.workloads = value;
    else if (flag === "--out") options.out = path.resolve(value);
    else if (flag === "--root") options.root = path.resolve(value);
    else if (flag === "--chrome") options.chrome = path.resolve(value);
    else if (flag === "--rounds") options.rounds = Number(value);
    else if (flag === "--limit-runs") options.limitRuns = Number(value);
    else if (flag === "--generated-at") options.generatedAt = value;
    else if (flag === "--key-delay") options.keyDelay = Number(value);
  }
  if (!options.help) {
    if (options.out === null) throw new Error("--out=<dir> is required");
    if (options.rounds !== undefined && (!Number.isSafeInteger(options.rounds) || options.rounds < 1)) throw new Error("--rounds must be a positive integer");
    if (options.limitRuns !== null && (!Number.isSafeInteger(options.limitRuns) || options.limitRuns < 1)) throw new Error("--limit-runs must be a positive integer");
    if (!Number.isFinite(options.keyDelay) || options.keyDelay < 0) throw new Error("--key-delay must be >= 0");
    if (options.chrome !== null) options.chrome = path.resolve(options.chrome);
    if (!options.planOnly) {
      if (options.chrome === null || !fs.existsSync(options.chrome)) throw new Error("chrome executable not found; pass --chrome=<path> or set ZEROS_I1_CHROME");
    }
  }
  return options;
}

export function usage() {
  return [
    "I1 fixed-environment browser sampler",
    "Usage: node Toolchain/i1-browser-sampler.mjs --workloads=<id[,id]> --out=<dir> [options]",
    "",
    "Options:",
    "  --workloads=<id[,id]>   Supported command workloads (default cmd-wc-1mib)",
    "  --out=<dir>             Evidence directory for raw run.json / plan / reports",
    "  --root=<dir>        Product worktree (default current worktree)",
    "  --chrome=<path>         Chrome executable (or ZEROS_I1_CHROME; auto-detected when unset)",
    "  --rounds=<n>            Override rounds (must be >= hotRoundsMin=5)",
    "  --key-delay=<ms>        Per-key CDP delay (default 15)",
    "  --generated-at=<iso>    Fixed generatedAt timestamp",
    "  --limit-runs=<n>        Debug only: stop after n runs (run will not verify)",
    "  --plan-only             Write plan.json and exit without launching browsers",
    "  --help                  Show this help",
    "",
    `Supported workloads: ${Object.keys(I1_BROWSER_WORKLOADS).join(", ")}`,
    "",
    "Copy-phase workloads attach the product PerfProbe; set ZEROS_GUEST_ROOT to a disposable built root.",
  ].join("\n");
}

function variantPaths(root) {
  const nasRoot = isolatedGuestRoot(root);
  return {
    root,
    nasServer: path.join(root, "ZerOS-PRO", "Hardware", "Nas", "Server", "serve.mjs"),
    nasRoot,
    viteCli: path.join(root, "Toolchain", "node_modules", "vite", "bin", "vite.js"),
    debugFlag: path.join(nasRoot, "boot", "debug"),
    displayFlag: path.join(nasRoot, "boot", "display"),
    tempRoot: path.join(nasRoot, "temp"),
  };
}

function kernelInfo(nasRoot) {
  const file = path.join(nasRoot, "kernel", "start");
  const bytes = fs.readFileSync(file);
  return {
    path: file,
    format: bytes.subarray(0, 4).toString("ascii"),
    fileBytes: bytes.length,
    sha256: sha256(bytes),
  };
}

function fileInfo(file) {
  if (!fs.existsSync(file)) return null;
  const bytes = fs.readFileSync(file);
  return { fileBytes: bytes.length, sha256: sha256(bytes) };
}

function fixtureManifest(rootDir) {
  const files = {};
  for (const name of FIXTURE_FILES) {
    const file = path.join(rootDir, name);
    if (!fs.existsSync(file)) throw new Error(`missing fixture ${file}`);
    const stat = fs.statSync(file);
    files[name] = { bytes: stat.size, sha256: sha256File(file) };
  }
  const manyDir = path.join(rootDir, FIXTURE_DIRECTORY);
  if (!fs.existsSync(manyDir) || !fs.statSync(manyDir).isDirectory()) throw new Error(`missing fixture directory ${manyDir}`);
  const names = fs.readdirSync(manyDir).sort();
  files[FIXTURE_DIRECTORY] = {
    entries: names.length,
    namesSha256: sha256(names.join("\n")),
    sampleNames: names.slice(0, 5),
  };
  return files;
}

function prepareFixtures(paths, created) {
  const destination = path.join(paths.tempRoot, "test");
  if (!fs.existsSync(destination)) {
    createCommandFixtures(destination);
    created.push({ type: "dir", path: destination });
  }
  const manifest = fixtureManifest(destination);
  if (manifest["mid-1m.txt"].bytes !== COMMAND_FIXTURE_LOAD.midBytes
    || manifest["big.txt"].bytes !== COMMAND_FIXTURE_LOAD.bigBytes
    || manifest.many.entries !== COMMAND_FIXTURE_LOAD.manyEntries) {
    throw new Error(`command fixtures do not match benchmark loads: ${destination}`);
  }
  const mid = fs.readFileSync(path.join(destination, "mid-1m.txt"), "utf8").replace(/\r/g, "");
  return {
    destination,
    manifest,
    expected: {
      head: mid.split("\n").slice(0, 10).join("\n"),
      cat: fs.readFileSync(path.join(destination, "cat-short.txt"), "utf8").replace(/\r/g, "").replace(/\n$/, ""),
      ls: fs.readdirSync(path.join(destination, FIXTURE_DIRECTORY)).sort(),
    },
  };
}

function detectChromeVersion(chromePath) {
  const ps = spawnSync(
    "powershell",
    ["-NoProfile", "-Command", `(Get-Item -LiteralPath '${chromePath.replace(/'/g, "''")}').VersionInfo.ProductVersion`],
    { encoding: "utf8", timeout: 15000, windowsHide: true },
  );
  const value = (ps.stdout ?? "").trim();
  if (ps.status === 0 && value.length > 0) return value;
  return "unknown";
}

function detectHostInfo(chromePath) {
  const cpus = os.cpus();
  let gpuName = "unknown";
  let gpuDriver = "unknown";
  let powerScheme = "unknown";
  try {
    const ps = spawnSync(
      "powershell",
      ["-NoProfile", "-Command", "Get-CimInstance Win32_VideoController | Select-Object -First 1 -Property Name,DriverVersion | ConvertTo-Json -Compress"],
      { encoding: "utf8", timeout: 20000, windowsHide: true },
    );
    const parsed = JSON.parse((ps.stdout ?? "").trim() || "null");
    if (parsed !== null) {
      if (typeof parsed.Name === "string") gpuName = parsed.Name;
      if (typeof parsed.DriverVersion === "string") gpuDriver = parsed.DriverVersion;
    }
  } catch {
    /* keep unknown; never invent hardware fields */
  }
  try {
    const out = spawnSync("powercfg", ["/getactivescheme"], { encoding: "utf8", timeout: 10000, windowsHide: true });
    if (out.status === 0) powerScheme = (out.stdout ?? "").trim();
  } catch {
    /* keep unknown */
  }
  return {
    host: os.hostname(),
    platform: process.platform,
    release: os.release(),
    arch: os.arch(),
    nodeVersion: process.version,
    cpuModel: cpus[0]?.model ?? "unknown",
    logicalCpus: cpus.length,
    totalMemBytes: os.totalmem(),
    gpu: { name: gpuName, driver: gpuDriver },
    powerScheme,
    chromePath,
    chromeVersion: detectChromeVersion(chromePath),
  };
}

function readFlagFile(file) {
  return fs.existsSync(file) ? fs.readFileSync(file) : null;
}

function writeFlagFile(file, bytes) {
  if (bytes === null) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
}

async function isPortOpen(port) {
  const net = await import("node:net");
  return await new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(1000);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => resolve(false));
    socket.connect(port, "127.0.0.1");
  });
}

async function waitHttp(url, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (new URL(url).pathname === "/fs" ? response.status === 426 : response.ok) return response.status;
    } catch {
      /* retry until timeout */
    }
    await sleep(300);
  }
  throw new Error(`timeout waiting for ${url} after ${timeoutMs}ms`);
}

function keyInfo(character) {
  if (character === "\n" || character === "\r") return { key: "Enter", code: "Enter", keyCode: 13 };
  if (character === "\t") return { key: "Tab", code: "Tab", keyCode: 9 };
  if (character === "\b" || character === "\u007f") return { key: "Backspace", code: "Backspace", keyCode: 8 };
  if (character === " ") return { key: " ", code: "Space", keyCode: 32 };
  if (character === "-") return { key: "-", code: "Minus", keyCode: 189 };
  if (character === "=") return { key: "=", code: "Equal", keyCode: 187 };
  if (character === "[") return { key: "[", code: "BracketLeft", keyCode: 219 };
  if (character === "]") return { key: "]", code: "BracketRight", keyCode: 221 };
  if (character === "/") return { key: "/", code: "Slash", keyCode: 191 };
  if (character === ".") return { key: ".", code: "Period", keyCode: 190 };
  if (character === ">") return { key: ">", code: "Period", keyCode: 190, shift: true };
  if (character === "<") return { key: "<", code: "Comma", keyCode: 188, shift: true };
  if (character === ",") return { key: ",", code: "Comma", keyCode: 188 };
  if (character === ";") return { key: ";", code: "Semicolon", keyCode: 186 };
  if (character === "'") return { key: "'", code: "Quote", keyCode: 222 };
  if (character === "\\") return { key: "\\", code: "Backslash", keyCode: 220 };
  if (character === "`") return { key: "`", code: "Backquote", keyCode: 192 };
  if (character >= "a" && character <= "z") return { key: character, code: `Key${character.toUpperCase()}`, keyCode: character.toUpperCase().charCodeAt(0) };
  if (character >= "A" && character <= "Z") return { key: character, code: `Key${character}`, keyCode: character.charCodeAt(0), shift: true };
  if (character >= "0" && character <= "9") return { key: character, code: `Digit${character}`, keyCode: character.charCodeAt(0) };
  return null;
}

export function pageInstallExpression() {
  return `(async () => {
    const urls = performance.getEntriesByType('resource').map((e) => e.name);
    const traceUrl = urls.find((u) => u.includes('/Diagnostics/Host/TracePage.ts'));
    const boardUrl = urls.find((u) => u.includes('/Motherboard/Bootstrap/Motherboard.ts'));
    if (!traceUrl || !boardUrl) throw new Error('missing page modules');
    const perfUrl = urls.find((u) => u.includes('/Diagnostics/Host/PerfProbePage.ts'))
      ?? new URL('PerfProbePage.ts', traceUrl).href;
    const traceMod = await import(traceUrl);
    const boardMod = await import(boardUrl);
    const traceStatus = traceMod.ZerOS.Hardware.Diagnostics.traceStatus;
    const terminal = globalThis.__i1Terminal;
    const page = boardMod.ZerOS.Hardware.Motherboard.Motherboard;
    let phaseProbeApi = null;
    let phaseProbeTimer = null;
    async function loadPerfProbeApi() {
      const mod = await import(perfUrl);
      return mod && mod.ZerOS && mod.ZerOS.Hardware && mod.ZerOS.Hardware.Diagnostics
        ? mod.ZerOS.Hardware.Diagnostics
        : null;
    }
    window.__lastKeydownAt = null;
    if (!window.__i1KeyHook) {
      window.__i1KeyHook = (e) => { window.__lastKeydownAt = performance.now(); };
      window.addEventListener('keydown', window.__i1KeyHook, true);
    }
    window.__i1Bench = {
      traceStatus,
      snapshotCounts: () => terminal.counts(),
      readResult: () => {
        const result = terminal.result();
        return { stdout: result.text, stderr: '', terminalMerged: true, outTruncated: result.truncated };
      },
      prepareTiming() {
        const timing = { at: null };
        window.__benchEnter = timing;
        if (!window.__enterHook) {
          window.__enterHook = (e) => {
            if (e.key === 'Enter' && window.__benchEnter && window.__benchEnter.at === null) {
              window.__benchEnter.at = performance.now();
              window.__benchEnter.perfMicros = phaseProbeApi?.perfNowMicros() ?? null;
            }
          };
          window.addEventListener('keydown', window.__enterHook, true);
        }
        const beforePrompts = terminal.status().Prompts;
        window.__waitPrompt = null;
        (async () => {
          const st = () => terminal.status();
          while (window.__benchEnter === timing && st().Prompts <= beforePrompts) {
            await new Promise((r) => setTimeout(r, 0));
          }
          if (window.__benchEnter === timing) window.__waitPrompt = { at: st().ObservedAt, prompts: st().Prompts, status: st().Status };
        })();
      },
      enterAt() { return window.__benchEnter ? window.__benchEnter.at : null; },
      waitPrompt() { return window.__waitPrompt; },
      async attachPhaseProbe(options) {
        try {
          if (phaseProbeApi !== null) {
            return { attached: true, reused: true, capacity: phaseProbeApi.perfProbeCapacity(), trace: traceStatus() };
          }
          const perf = await loadPerfProbeApi();
          const capabilities = {
            openPerfProbePage: !!perf && typeof perf.openPerfProbePage === 'function',
            servicePerfProbeCalibration: !!perf && typeof perf.servicePerfProbeCalibration === 'function',
            perfProbeSnapshot: !!perf && typeof perf.perfProbeSnapshot === 'function',
            clearPerfProbe: !!perf && typeof perf.clearPerfProbe === 'function',
            boardPerfProbe: typeof page.PerfProbe === 'function',
          };
          const supported = capabilities.openPerfProbePage && capabilities.servicePerfProbeCalibration
            && capabilities.perfProbeSnapshot && capabilities.clearPerfProbe && capabilities.boardPerfProbe;
          if (!supported) {
            return {
              attached: false,
              reason: 'PerfProbe lacks trace-independent cross-worker calibration and per-service phase access',
              capabilities,
              trace: traceStatus(),
            };
          }
          const capacity = options && Number.isFinite(options.capacity) ? Math.trunc(options.capacity) : 4096;
          const buffer = perf.openPerfProbePage(0, { capacity });
          page.PerfProbe(buffer);
          phaseProbeApi = perf;
          if (phaseProbeTimer === null) {
            phaseProbeTimer = setInterval(() => {
              try { perf.servicePerfProbeCalibration(); } catch (_) {}
            }, 4);
          }
          return {
            attached: true,
            capacity: typeof perf.perfProbeCapacity === 'function' ? perf.perfProbeCapacity() : capacity,
            pageBytes: buffer.byteLength,
            trace: traceStatus(),
            capabilities,
          };
        } catch (error) {
          return { attached: false, reason: String(error && error.message || error) };
        }
      },
      phaseProbeClear() {
        if (phaseProbeApi === null) return { cleared: false, reason: 'phase-probe-not-attached' };
        phaseProbeApi.clearPerfProbe();
        return { cleared: true };
      },
      phaseProbeSnapshot(options) {
        if (phaseProbeApi === null) return { available: false, reason: 'phase-probe-not-attached' };
        const limit = options && Number.isFinite(options.limit) ? Math.trunc(options.limit) : 16384;
        const snap = phaseProbeApi.perfProbeSnapshot(limit);
        const entries = Array.isArray(snap.Entries) ? snap.Entries : [];
        const startAt = window.__benchEnter?.perfMicros ?? null;
        const endAt = startAt !== null && window.__waitPrompt !== null
          ? startAt + Math.ceil((window.__waitPrompt.at - window.__benchEnter.at) * 1000) : null;
        const keepKinds = new Set([16, 17]);
        const keepSvcIds = new Set(${JSON.stringify(Object.values(COPY_OPERATIONS))});
        const filtered = [];
        for (const entry of entries) {
          if (!keepKinds.has(entry.Kind)) continue;
          if (startAt !== null && entry.At < startAt) continue;
          if (endAt !== null && entry.At > endAt) continue;
          if (entry.Kind === 16 || entry.Kind === 17) {
            const svc = Number(entry.Id) & 0xffff;
            if (!keepSvcIds.has(svc)) continue;
          }
          filtered.push({
            Seq: entry.Seq,
            Kind: entry.Kind,
            KindName: entry.KindName,
            Core: entry.Core,
            At: entry.At,
            Id: entry.Id,
            A: entry.A,
            B: entry.B,
            C: entry.C,
            Request: entry.Request,
          });
        }
        return {
          available: true,
          enabled: snap.Enabled === true,
          mode: snap.Mode ?? null,
          records: snap.Records,
          dropped: snap.Dropped,
          overwritten: snap.Overwritten,
          rejected: snap.Rejected,
          written: snap.Written,
          capacity: snap.Capacity,
          pageBytes: snap.PageBytes,
          audit: snap.Audit === true,
          clock: snap.Clock,
          commandWindow: startAt === null || endAt === null ? null : { startAt, endAt, basis: 'page-enter-to-terminal-prompt' },
          clockCalibration: snap.ClockCalibration,
          trace: traceStatus(),
          totalEntries: entries.length,
          entries: filtered,
        };
      },
      phaseProbeStopCalibration() {
        if (phaseProbeTimer !== null) {
          clearInterval(phaseProbeTimer);
          phaseProbeTimer = null;
        }
        return true;
      },
      detachPhaseProbe() {
        if (phaseProbeTimer !== null) {
          clearInterval(phaseProbeTimer);
          phaseProbeTimer = null;
        }
        try {
          if (typeof page.PerfProbe === 'function') page.PerfProbe(null);
        } catch (_) {}
        try {
          if (phaseProbeApi && typeof phaseProbeApi.closePerfProbePage === 'function') {
            phaseProbeApi.closePerfProbePage();
          }
        } catch (_) {}
        phaseProbeApi = null;
        return true;
      },
      canvasInfo() {
        const c = document.querySelector('canvas');
        return c ? { width: c.width, height: c.height } : null;
      },
    };
    return { trace: traceStatus(), traceUrl, boardUrl, canvas: window.__i1Bench.canvasInfo() };
  })()`;
}

function sumDurations(calls) {
  if (!Array.isArray(calls) || calls.length === 0) return null;
  let total = 0;
  for (const call of calls) total += call.durationMs;
  return total;
}

function compactServiceCall(call) {
  return {
    core: call.core,
    enterAt: call.enterAt,
    leaveAt: call.leaveAt,
    durationMs: call.durationMs,
  };
}

/**
 * Derive trace-off 1 MiB cp phase durations from compact PerfProbe records.
 * Time paired ZKABI2 operations in the command window. Deferred close is
 * included in the exit-to-reap interval; explicit flush and close must finish
 * before that interval. Missing or overwritten marks fail closed.
 */
export function deriveCpPhase(probe, e2eMs = null) {
  const base = { e2eMs: Number.isFinite(e2eMs) ? e2eMs : null };
  const formulas = {
    data: "sum of paired ZKABI2 read/pread and write/pwrite durations",
    dataWindow: "first read enter to last write leave, including any intervening operations",
    nonData: "open + explicit flush + explicit close + exit enter to parent wait leave",
    flush: "ZKABI2 flush is timed separately when called. A deferred NAS sync/close is included in exit-to-reap, without counting it again.",
  };
  if (!probe || probe.available !== true) {
    return { ...base, ok: false, reason: probe?.reason ?? "phase-probe-unavailable", formulas };
  }
  if (probe.enabled !== true) {
    return { ...base, ok: false, reason: "phase-probe-disabled", formulas };
  }
  if ((probe.dropped ?? 0) > 0 || (probe.overwritten ?? 0) > 0 || (probe.rejected ?? 0) > 0) {
    return {
      ...base,
      ok: false,
      reason: `phase-probe-ring-not-clean dropped=${String(probe.dropped ?? 0)} overwritten=${String(probe.overwritten ?? 0)} rejected=${String(probe.rejected ?? 0)}`,
      probeCounts: {
        records: probe.records ?? null,
        written: probe.written ?? null,
        dropped: probe.dropped ?? null,
        overwritten: probe.overwritten ?? null,
        rejected: probe.rejected ?? null,
        capacity: probe.capacity ?? null,
      },
      formulas,
    };
  }
  const records = Array.isArray(probe.entries) ? probe.entries : [];
  if (records.length === 0) {
    return { ...base, ok: false, reason: "empty-probe-snapshot", formulas };
  }
  const entries = records.slice().sort((left, right) => (Number(left.At) - Number(right.At)) || (Number(left.Seq) - Number(right.Seq)));
  const commandStart = entries.find((entry) => entry.Kind === 11 || entry.KindName === "command-start");
  const commandStartAt = probe.commandWindow?.startAt ?? commandStart?.At;
  const commandEndAt = probe.commandWindow?.endAt ?? Infinity;
  if (!Number.isFinite(commandStartAt) || commandEndAt <= commandStartAt) {
    return { ...base, ok: false, reason: "missing-command-window", formulas };
  }
  const windowEntries = entries.filter((entry) => Number(entry.At) >= commandStartAt && Number(entry.At) <= commandEndAt);
  const pending = new Map();
  const callsById = new Map();
  const enters = [];
  let unmatchedLeaves = 0;
  for (const entry of windowEntries) {
    const isEnter = entry.Kind === 16 || entry.KindName === "svc-enter";
    const isLeave = entry.Kind === 17 || entry.KindName === "svc-leave";
    if (!isEnter && !isLeave) continue;
    const service = Number(entry.Id) & 0xffff;
    if (!Object.values(COPY_OPERATIONS).includes(service)) continue;
    const core = Number(entry.Core);
    const key = `${String(core)}:${String(service)}`;
    if (isEnter) {
      const record = { core, service, enterAt: Number(entry.At), seq: Number(entry.Seq) };
      let queue = pending.get(key);
      if (queue === undefined) {
        queue = [];
        pending.set(key, queue);
      }
      queue.push(record);
      enters.push(record);
      continue;
    }
    const queue = pending.get(key);
    if (queue === undefined || queue.length === 0) {
      unmatchedLeaves += 1;
      continue;
    }
    const enter = queue.shift();
    const leaveAt = Number(entry.At);
    const call = {
      core,
      service,
      enterAt: enter.enterAt,
      leaveAt,
      durationMs: (leaveAt - enter.enterAt) / 1000,
    };
    let list = callsById.get(service);
    if (list === undefined) {
      list = [];
      callsById.set(service, list);
    }
    list.push(call);
  }
  for (const list of callsById.values()) {
    list.sort((left, right) => (left.enterAt - right.enterAt) || (left.leaveAt - right.leaveAt));
  }
  const callsOf = (service) => callsById.get(service) ?? [];

  const readsAll = [...callsOf(COPY_OPERATIONS.read), ...callsOf(COPY_OPERATIONS.pread)].sort((a, b) => a.enterAt - b.enterAt);
  const writesAll = [...callsOf(COPY_OPERATIONS.write), ...callsOf(COPY_OPERATIONS.pwrite)].sort((a, b) => a.enterAt - b.enterAt);
  const cpCores = new Set();
  for (const call of [...readsAll, ...writesAll]) cpCores.add(call.core);
  const inCpCores = (call) => cpCores.size === 0 || cpCores.has(call.core);
  const reads = readsAll.filter(inCpCores);
  const writes = writesAll.filter(inCpCores);
  const opens = callsOf(COPY_OPERATIONS.open).filter(inCpCores);
  const closes = callsOf(COPY_OPERATIONS.close).filter(inCpCores);
  const flushes = callsOf(COPY_OPERATIONS.flush).filter(inCpCores);
  const stats = callsOf(COPY_OPERATIONS.stat).filter(inCpCores);
  const exits = enters
    .filter((enter) => enter.service === COPY_OPERATIONS.exit && inCpCores(enter))
    .sort((left, right) => left.enterAt - right.enterAt);
  const waits = callsOf(COPY_OPERATIONS.wait);
  let waitCall = null;
  for (const call of waits) {
    if (waitCall === null || call.leaveAt > waitCall.leaveAt) waitCall = call;
  }

  const readMs = sumDurations(reads);
  const writeMs = sumDurations(writes);
  const dataPhaseMs = readMs !== null && writeMs !== null ? readMs + writeMs : null;
  const firstReadEnterAt = reads.length > 0 ? reads[0].enterAt : null;
  const lastWriteLeaveAt = writes.length > 0 ? Math.max(...writes.map((call) => call.leaveAt)) : null;
  const readEnterToLastWriteLeaveMs = firstReadEnterAt !== null && lastWriteLeaveAt !== null
    ? (lastWriteLeaveAt - firstReadEnterAt) / 1000
    : null;
  const openTotalMs = sumDurations(opens);
  const opensBeforeRead = firstReadEnterAt === null ? [] : opens.filter((call) => call.enterAt < firstReadEnterAt);
  const opensAfterRead = firstReadEnterAt === null ? [] : opens.filter((call) => call.enterAt >= firstReadEnterAt);
  const openSourceMs = firstReadEnterAt === null ? null : sumDurations(opensBeforeRead);
  const openDestMs = firstReadEnterAt === null ? null : sumDurations(opensAfterRead);
  const explicitCloseMs = sumDurations(closes);
  const explicitFlushMs = sumDurations(flushes);
  const exitEnterAt = exits.length > 0 ? exits[exits.length - 1].enterAt : null;
  const waitEnterAt = waitCall !== null ? waitCall.enterAt : null;
  const waitLeaveAt = waitCall !== null ? waitCall.leaveAt : null;
  const waitServiceMs = waitCall !== null ? waitCall.durationMs : null;
  const exitCloseReapMs = exitEnterAt !== null && waitLeaveAt !== null && waitLeaveAt >= exitEnterAt
    ? (waitLeaveAt - exitEnterAt) / 1000
    : null;
  const explicitFinalizeMs = (explicitCloseMs ?? 0) + (explicitFlushMs ?? 0);
  const nonDataPhaseMs = openTotalMs !== null && exitCloseReapMs !== null
    ? openTotalMs + explicitFinalizeMs + exitCloseReapMs
    : null;
  const openDestPlusCloseReapMs = openDestMs !== null && exitCloseReapMs !== null
    ? openDestMs + explicitFinalizeMs + exitCloseReapMs
    : null;
  const dataOk = dataPhaseMs !== null && dataPhaseMs > 0 && reads.length > 0 && writes.length > 0;
  const nonDataOk = nonDataPhaseMs !== null && nonDataPhaseMs > 0 && opens.length >= 2;
  const reasons = [];
  if (!dataOk) reasons.push(dataPhaseMs === null ? "missing-ZKABI2-read-or-write" : "non-positive-data-phase");
  if (!nonDataOk) reasons.push(nonDataPhaseMs === null ? "missing-open-or-exit/wait-close-reap-marks" : "non-positive-non-data-phase");
  const pendingCalls = [...pending.values()].flat();
  if (unmatchedLeaves > 0 || pendingCalls.some((enter) => enter.service !== COPY_OPERATIONS.exit)) reasons.push("unmatched-operation-marks");
  if (exitEnterAt !== null && [...opens, ...closes, ...flushes].some((call) => call.leaveAt > exitEnterAt)) reasons.push("operation-overlaps-exit-to-reap");
  const promptEntry = entries.find((entry) => entry.Kind === 21 || entry.KindName === "prompt") ?? null;
  return {
    ...base,
    ok: reasons.length === 0,
    dataOk,
    nonDataOk,
    reason: reasons.length === 0 ? null : reasons.join("; "),
    dataPhaseMs,
    readMs,
    writeMs,
    readCount: reads.length,
    writeCount: writes.length,
    readEnterToLastWriteLeaveMs,
    openTotalMs,
    openSourceMs,
    openDestMs,
    openCount: opens.length,
    explicitCloseMs,
    explicitCloseCalls: closes.length,
    explicitFlushMs,
    explicitFlushCalls: flushes.length,
    exitCloseReapMs,
    waitServiceMs,
    waitEnterAt,
    waitLeaveAt,
    exitEnterAt,
    openDestPlusCloseReapMs,
    nonDataPhaseMs,
    readCalls: reads.map(compactServiceCall),
    writeCalls: writes.map(compactServiceCall),
    openCalls: opens.map(compactServiceCall),
    closeCalls: closes.map(compactServiceCall),
    flushCalls: flushes.map(compactServiceCall),
    waitCalls: waits.map(compactServiceCall),
    statCount: stats.length,
    exitEnters: exits.map((enter) => ({ core: enter.core, enterAt: enter.enterAt })),
    exitLeaveCount: callsOf(COPY_OPERATIONS.exit).length,
    unmatchedLeaves,
    unpairedEnters: pendingCalls.length,
    commandStartAt,
    promptAt: promptEntry !== null ? Number(promptEntry.At) : null,
    probeCounts: {
      records: probe.records ?? null,
      written: probe.written ?? null,
      dropped: probe.dropped ?? null,
      overwritten: probe.overwritten ?? null,
      rejected: probe.rejected ?? null,
      capacity: probe.capacity ?? null,
      totalEntries: probe.totalEntries ?? null,
    },
    clockCalibration: probe.clockCalibration ?? null,
    formulas,
  };
}

export function cpPhasePrimaryValue(phase, metric) {
  if (!phase || phase.ok !== true) return null;
  if (metric === "data") return phase.dataOk === true && Number.isFinite(phase.dataPhaseMs) && phase.dataPhaseMs > 0 ? phase.dataPhaseMs : null;
  if (metric === "non-data") return phase.nonDataOk === true && Number.isFinite(phase.nonDataPhaseMs) && phase.nonDataPhaseMs > 0 ? phase.nonDataPhaseMs : null;
  return null;
}

class CdpSession {
  constructor(ws, browserProcess, port, profile, processes) {
    this.ws = ws;
    this.browserProcess = browserProcess;
    this.port = port;
    this.profile = profile;
    this.processes = processes;
    this.nextId = 1;
    this.pending = new Map();
    ws.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(JSON.stringify(message.error)));
        else resolve(message.result);
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result?.value;
  }

  async key(type, info, extra = {}) {
    await this.send("Input.dispatchKeyEvent", {
      type,
      key: info.key,
      code: info.code,
      windowsVirtualKeyCode: info.keyCode,
      nativeVirtualKeyCode: info.keyCode,
      modifiers: info.shift ? 8 : 0,
      ...extra,
    });
  }

  async typeText(text, keyDelayMs) {
    for (const character of Array.from(text)) {
      const info = keyInfo(character);
      if (info === null) throw new Error(`unsupported key ${JSON.stringify(character)}`);
      await this.key("rawKeyDown", info);
      await this.key("char", { key: character, code: "" }, { text: character, unmodifiedText: character });
      await this.key("keyUp", info);
      if (keyDelayMs > 0) await sleep(keyDelayMs);
    }
  }

  async pressEnter() {
    const info = keyInfo("\n");
    await this.key("rawKeyDown", info);
    await this.key("char", { key: "\r", code: "" }, { text: "\r", unmodifiedText: "\r" });
    await this.key("keyUp", info);
  }
}

function startLoggedProcess(name, command, args, cwd, logs, logDir, processes) {
  const child = spawn(command, args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    env: process.env,
  });
  logs[name] = "";
  child.stdout?.on("data", (chunk) => {
    logs[name] += chunk.toString();
  });
  child.stderr?.on("data", (chunk) => {
    logs[name] += chunk.toString();
  });
  child.__logDir = logDir;
  processes.push(child);
  return child;
}

function killProcessTree(pid) {
  if (pid === undefined || pid === null) return;
  try {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", timeout: 10000, windowsHide: true });
  } catch {
    /* best-effort cleanup */
  }
}

async function launchVariantSession(options, variant, runIndex, outDir, rootStates) {
  const paths = variantPaths(options.root);
  if (!fs.existsSync(paths.nasServer)) throw new Error(`NAS server not found: ${paths.nasServer}`);
  if (!fs.existsSync(paths.viteCli)) throw new Error(`Vite CLI not found: ${paths.viteCli}`);
  if (await isPortOpen(I1_SAMPLER_FIXED_PORTS.preview)) throw new Error(`preview port ${I1_SAMPLER_FIXED_PORTS.preview} is already in use`);
  if (await isPortOpen(I1_SAMPLER_FIXED_PORTS.nas)) throw new Error(`NAS port ${I1_SAMPLER_FIXED_PORTS.nas} is already in use`);
  const logs = {};
  const processes = [];
  const debugPort = probePort("debug", 19421);
  if ([I1_SAMPLER_FIXED_PORTS.preview, I1_SAMPLER_FIXED_PORTS.nas].includes(debugPort) || await isPortOpen(debugPort)) {
    throw new Error(`CDP debug port ${debugPort} is unavailable`);
  }
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), `zeros-i1-${variant}-`));
  let ws = null;
  let failure = null;
  try {
    const logDir = path.join(outDir, "process-logs");
    fs.mkdirSync(logDir, { recursive: true });
    startLoggedProcess("nas", process.execPath, nasArguments(paths.nasServer, paths.nasRoot, I1_SAMPLER_FIXED_PORTS.nas), options.root, logs, logDir, processes);
    await waitHttp(`http://127.0.0.1:${I1_SAMPLER_FIXED_PORTS.nas}/fs`, 30000);
    startLoggedProcess("vite", process.execPath, isolatedViteArguments(paths.viteCli, I1_SAMPLER_FIXED_PORTS), path.join(options.root, "Toolchain"), logs, logDir, processes);
    await waitHttp(`http://127.0.0.1:${I1_SAMPLER_FIXED_PORTS.preview}/`, 90000);
    const browser = startLoggedProcess("chrome", options.chrome, [
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--window-size=1280,900",
      "--window-position=20,20",
      "--new-window",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      "--disable-features=CalculateNativeWinOcclusion",
      "about:blank",
    ], options.root, logs, logDir, processes);
    let target = null;
    for (let attempt = 0; attempt < 300 && target === null; attempt += 1) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`, { signal: AbortSignal.timeout(1000) })).json();
        target = list.find((item) => item.type === "page") ?? null;
      } catch {
        /* wait for devtools */
      }
      if (target === null) await sleep(100);
    }
    if (target === null) throw new Error("no CDP page target");
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    const cdp = new CdpSession(ws, browser, debugPort, profile, processes);
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");
    await cdp.send("Page.bringToFront");
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await installTerminalObservation(cdp);
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${I1_SAMPLER_FIXED_PORTS.preview}/?g3r=1` });
    await waitForTerminal(cdp);
    const marks = await cdp.evaluate("globalThis.__zerosBoot ?? []");
    await sleep(1200);
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 100, y: 100, button: "left", clickCount: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: 100, y: 100, button: "left", clickCount: 1 });
    await sleep(150);
    const install = await cdp.evaluate(pageInstallExpression());
    return { cdp, logs, processes, profile, variant, runIndex, paths, install };
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    if (failure !== null) {
      try {
        ws?.close();
      } catch {
        /* ignore */
      }
      for (const child of processes) killProcessTree(child.pid);
      await sleep(400);
      try {
        fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch {
        /* ignore */
      }
    }
  }
}

async function closeVariantSession(session, outDir) {
  const logDir = path.join(outDir, "process-logs");
  fs.mkdirSync(logDir, { recursive: true });
  try {
    await session.cdp.evaluate("window.__i1Bench && typeof window.__i1Bench.detachPhaseProbe === 'function' ? window.__i1Bench.detachPhaseProbe() : null");
  } catch {
    /* ignore probe cleanup; browser teardown still proceeds */
  }
  try {
    await session.cdp.send("Browser.close");
  } catch {
    /* ignore */
  }
  try {
    session.cdp.ws.close();
  } catch {
    /* ignore */
  }
  await sleep(300);
  for (const child of session.processes) killProcessTree(child.pid);
  await sleep(400);
  try {
    fs.rmSync(session.profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    /* ignore */
  }
  const tag = `${session.variant}-run${String(session.runIndex).padStart(2, "0")}`;
  for (const [name, text] of Object.entries(session.logs)) {
    fs.writeFileSync(path.join(logDir, `${tag}-${name}.log`), text, "utf8");
  }
}

async function runCommandSample(session, definition, command, options, meta) {
  const phaseWorkload = typeof definition.phaseProbe === "string";
  const phaseAttached = phaseWorkload && session.phaseProbe !== null && session.phaseProbe !== undefined && session.phaseProbe.attached === true;
  const beforePromptsRaw = await session.cdp.evaluate("globalThis.__i1Terminal.status()");
  const beforePrompts = beforePromptsRaw?.Prompts ?? null;
  const beforeCountsRaw = await session.cdp.evaluate("(async()=>JSON.stringify(await window.__i1Bench.snapshotCounts()))()");
  const beforeCounts = JSON.parse(beforeCountsRaw);
  await session.cdp.evaluate("window.__i1Bench.prepareTiming()");
  if (phaseAttached) {
    await session.cdp.evaluate("window.__i1Bench.phaseProbeClear()");
  }
  const typeStart = performance.now();
  await typeTerminalCommand(session.cdp, command, options.keyDelay, definition.timeoutMs ?? 60000);
  await sleep(120);
  const hostEnterBefore = performance.now();
  await session.cdp.pressEnter();
  const hostEnterAfter = performance.now();
  let wait = null;
  const timeoutMs = definition.timeoutMs ?? 60000;
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const raw = await session.cdp.evaluate("window.__i1Bench.waitPrompt() ? JSON.stringify(window.__i1Bench.waitPrompt()) : null");
    if (raw) {
      wait = JSON.parse(raw);
      break;
    }
    await sleep(1);
  }
  const hostDetectedAt = performance.now();
  if (wait === null) {
    return {
      status: "timeout",
      message: `timeout waiting for prompt after ${String(timeoutMs)}ms`,
      typedMs: hostEnterBefore - typeStart,
      ...(phaseWorkload ? { executionStatus: "timeout", e2eMs: null } : {}),
    };
  }
  const enterAt = await session.cdp.evaluate("window.__i1Bench.enterAt()");
  const submitToPromptMs = enterAt !== null && wait.at !== null ? wait.at - enterAt : null;
  if (submitToPromptMs === null || !Number.isFinite(submitToPromptMs) || submitToPromptMs <= 0) {
    return {
      status: "invalid",
      message: `invalid submit-to-prompt timing enterAt=${String(enterAt)} promptAt=${String(wait.at)}`,
      ...(phaseWorkload ? { executionStatus: "invalid", e2eMs: null } : {}),
    };
  }
  let phaseProbeSnapshot = null;
  let cpPhase = null;
  if (phaseAttached) {
    try {
      const snapshotRaw = await session.cdp.evaluate("JSON.stringify(window.__i1Bench.phaseProbeSnapshot({ limit: 16384 }))");
      phaseProbeSnapshot = JSON.parse(snapshotRaw);
      cpPhase = deriveCpPhase(phaseProbeSnapshot, submitToPromptMs);
    } catch (error) {
      cpPhase = {
        ok: false,
        reason: `phase-probe-snapshot-failed: ${error instanceof Error ? error.message : String(error)}`,
        e2eMs: submitToPromptMs,
      };
    }
  } else if (phaseWorkload) {
    cpPhase = {
      ok: false,
      e2eMs: submitToPromptMs,
      reason: `phase-probe-unavailable: ${session.phaseProbe?.reason ?? "not-attached"}`,
    };
  }
  const traceAfter = await session.cdp.evaluate("window.__i1Bench.traceStatus()").catch(() => null);
  const traceOffClean = isTraceClosed(traceAfter);
  let stdout = null;
  let stderr = null;
  let resultSha256 = null;
  let captureMissing = false;
  if (meta.includeOutput === true) {
    const output = JSON.parse(await session.cdp.evaluate(
      `(async()=>JSON.stringify(await window.__i1Bench.readResult(${JSON.stringify(beforeCounts.out)}, ${JSON.stringify(beforeCounts.err)}, ${JSON.stringify(command)})))()`,
    ));
    stdout = String(output.stdout ?? "").replace(/\r/g, "");
    stderr = String(output.stderr ?? "").replace(/\r/g, "");
    if (typeof meta.verifyCaptureFile === "string") {
      stderr = String(output.stdout ?? "").replace(/\r/g, "");
      if (output.outTruncated === true) captureMissing = true;
      /* Read the complete redirected output independently of the capture ring. */
      if (fs.existsSync(meta.verifyCaptureFile)) {
        const raw = fs.readFileSync(meta.verifyCaptureFile);
        stdout = raw.toString("utf8").replace(/\r/g, "").replace(/\n$/, "");
        fs.rmSync(meta.verifyCaptureFile, { force: true });
      } else {
        stdout = "";
        captureMissing = true;
      }
    }
    resultSha256 = sha256(Buffer.from(`${stdout}\n--ERR--\n${stderr}`, "utf8"));
  }
  const exitCode = Number.isFinite(wait.status) ? wait.status : null;
  const executionStatus = captureMissing || !traceOffClean ? "invalid" : "ok";
  let status = executionStatus;
  let value = submitToPromptMs;
  let message = captureMissing ? `missing verification capture file ${String(meta.verifyCaptureFile)}` : undefined;
  if (phaseWorkload) {
    if (!phaseAttached) {
      status = "missing";
      value = null;
      message = `phase probe unavailable: ${session.phaseProbe?.reason ?? "not-attached"}`;
    } else if (captureMissing) {
      status = "invalid";
      value = null;
    } else {
      const primary = cpPhasePrimaryValue(cpPhase, definition.phaseMetric);
      if (primary === null) {
        status = "invalid";
        value = null;
        message = `cp phase measurement invalid (${definition.phaseMetric}): ${cpPhase?.reason ?? "missing-phase-value"}`;
      } else {
        status = "ok";
        value = primary;
      }
    }
  }
  if (!traceOffClean) {
    status = "invalid";
    value = null;
    message = "missing or non-closed host trace status";
  }
  const sample = {
    status,
    ...(message === undefined ? {} : { message }),
    value,
    phase: meta.phase,
    round: meta.round,
    variant: meta.variant,
    slot: meta.slot,
    command,
    observationBasis: "terminal-grid-wall",
    outputBasis: meta.verifyCaptureFile ? "redirected-stdout-and-terminal-remainder" : null,
    exitCode,
    ...(phaseWorkload ? {
      executionStatus,
      e2eMs: submitToPromptMs,
      submitToPromptMs,
      cpPhase,
      ...(phaseProbeSnapshot === null ? {} : { probe: phaseProbeSnapshot }),
    } : {}),
    ...(resultSha256 === null ? {} : {
      resultSha256,
      stdoutSha256: sha256(Buffer.from(stdout, "utf8")),
      stderrSha256: sha256(Buffer.from(stderr, "utf8")),
      stdout,
      stderr,
    }),
    promptsBefore: beforePrompts,
    promptsAfter: wait.prompts,
    eventComplete: Number.isInteger(beforePrompts) && Number.isInteger(wait.prompts) && wait.prompts > beforePrompts,
    traceRecords: traceAfter?.Records ?? null,
    traceDropped: traceAfter?.Dropped ?? null,
    traceStatus: traceAfter,
    traceOffClean,
    typedMs: hostEnterBefore - typeStart,
    hostDetectMs: hostDetectedAt - hostEnterAfter,
    at: new Date().toISOString(),
  };
  return sample;
}

async function runVariantRun(options, variant, planRun, definition, runIndex, outDir) {
  const session = await launchVariantSession(options, variant, runIndex, outDir);
  try {
    const phaseWorkload = typeof definition.phaseProbe === "string";
    if (phaseWorkload) {
      const attachRaw = await session.cdp.evaluate("(async()=>JSON.stringify(await window.__i1Bench.attachPhaseProbe({ capacity: 4096 })))()");
      session.phaseProbe = JSON.parse(attachRaw);
      if (session.phaseProbe.attached === true) {
        const calDeadline = performance.now() + 3000;
        session.phaseProbeCalibration = null;
        while (performance.now() < calDeadline) {
          await sleep(25);
          const metaRaw = await session.cdp.evaluate("JSON.stringify(window.__i1Bench.phaseProbeSnapshot({ limit: 0 }))");
          const meta = JSON.parse(metaRaw);
          session.phaseProbeCalibration = meta.clockCalibration ?? null;
          if (session.phaseProbeCalibration !== null && session.phaseProbeCalibration.Samples >= 1) break;
        }
        await session.cdp.evaluate("window.__i1Bench.phaseProbeStopCalibration()");
        await sleep(100);
      }
    }
    const warmup = [];
    const scored = [];
    const rootPaths = variantPaths(options.root);
    const fixtureDir = path.join(rootPaths.tempRoot, "test");
    const verifyCaptureName = ".i1-verify-out";
    const verifyCaptureFile = path.join(fixtureDir, verifyCaptureName);
    fs.rmSync(verifyCaptureFile, { force: true });
    const verification = await runCommandSample(
      session,
      definition,
      `${definition.command} > /temp/test/${verifyCaptureName}`,
      options,
      {
        phase: "verify",
        round: planRun.round,
        variant,
        slot: 0,
        includeOutput: true,
        verifyCaptureFile,
      },
    );
    fs.rmSync(verifyCaptureFile, { force: true });
    let persistenceOk = null;
    let persistenceCheck = null;
    const verificationExecutionOk = verification.status === "ok" || verification.executionStatus === "ok";
    if (verificationExecutionOk && definition.persistence !== undefined) {
      const source = path.join(fixtureDir, definition.persistence.source);
      const destination = path.join(fixtureDir, definition.persistence.destination);
      const sourceExists = fs.existsSync(source);
      const destinationExists = fs.existsSync(destination);
      const sourceSha256 = sourceExists ? sha256File(source) : null;
      const destinationSha256 = destinationExists ? sha256File(destination) : null;
      persistenceOk = sourceExists && destinationExists && sourceSha256 !== null && sourceSha256 === destinationSha256;
      persistenceCheck = {
        source: `/temp/test/${definition.persistence.source}`,
        destination: `/temp/test/${definition.persistence.destination}`,
        sourceSha256,
        destinationSha256,
        destinationExists,
        match: persistenceOk,
        method: "actual source/destination SHA-256 after verification cp (outside timed samples)",
      };
    }
    for (let slot = 0; slot < planRun.warmup; slot += 1) {
      try {
        warmup.push(await runCommandSample(session, definition, definition.command, options, {
          phase: "warmup",
          round: planRun.round,
          variant,
          slot,
          includeOutput: false,
        }));
      } catch (error) {
        warmup.push({ status: "crash", message: error instanceof Error ? error.message : String(error) });
      }
    }
    for (let slot = 0; slot < planRun.scored; slot += 1) {
      try {
        scored.push(await runCommandSample(session, definition, definition.command, options, {
          phase: "scored",
          round: planRun.round,
          variant,
          slot,
          includeOutput: slot === 0,
        }));
      } catch (error) {
        scored.push({ status: "crash", message: error instanceof Error ? error.message : String(error) });
      }
    }
    return {
      variant,
      runIndex,
      label: planRun.label,
      workLoadId: definition.id,
      round: {
        round: planRun.round,
        label: planRun.label,
        variant,
        warmup,
        scored,
      },
      verification: {
        ...verification,
        writePersistence: persistenceOk,
        ...(persistenceCheck === null ? {} : { persistenceCheck }),
      },
      ...(phaseWorkload ? {
        phaseProbe: session.phaseProbe ?? null,
        phaseProbeCalibration: session.phaseProbeCalibration ?? null,
      } : {}),
      install: session.install,
    };
  } finally {
    await closeVariantSession(session, outDir);
  }
}

function correctnessForWorkload(workloadId, results, expected) {
  const definition = I1_BROWSER_WORKLOADS[workloadId];
  const samples = results.flatMap((item) => [...item.round.warmup, ...item.round.scored]);
  const verifications = results.map((item) => item.verification);
  const allRecords = [...samples, ...verifications];
  const exitZero = allRecords.length > 0 && allRecords.every((record) => record.exitCode === 0);
  const eventCompleteness = allRecords.length > 0 && allRecords.every((record) => record.eventComplete === true);
  const resultSha256 = verifications[0]?.resultSha256;
  const outputOk = (stdout) => {
    const program = definition.command.split(" ", 1)[0];
    if (program === "ls") {
      const names = stdout?.trim().split(/\s+/).sort();
      return names?.length === expected.ls.length && names.every((name, index) => name === expected.ls[index]);
    }
    if (program === "file") return stdout === "/temp/test/big.txt: ASCII text";
    if (program === "cp") return stdout === "";
    return stdout === (definition.expectedStdout ?? expected[program]);
  };
  const outputMatches = typeof resultSha256 === "string" && verifications.every((record) => record.resultSha256 === resultSha256
    && record.stderr === "" && outputOk(record.stdout));
  const writePersistence = definition.persistence === undefined ? null : verifications.every((record) => record.writePersistence === true);
  return {
    ok: samples.length > 0 && exitZero && eventCompleteness && outputMatches && writePersistence !== false
      && allRecords.every((record) => record.status === "ok"),
    exitCode: exitZero ? 0 : 1,
    eventCompleteness,
    ...(resultSha256 == null ? {} : { resultSha256 }),
    ...(writePersistence === null ? {} : { writePersistence }),
    unmeasuredFields: ["droppedFrameRate"],
    droppedFrameRateNote: "Command workloads do not measure frame-presentation drops; no zero is fabricated.",
  };
}

function statsOfNumbers(values) {
  const numbers = values.filter((value) => typeof value === "number" && Number.isFinite(value));
  if (numbers.length === 0) return null;
  return summarizeSamples(numbers);
}

function buildPhaseReport(workloadIds, resultsByWorkload, plan, generatedAt, outDir) {
  const workloads = {};
  for (const workloadId of workloadIds) {
    const definition = I1_BROWSER_WORKLOADS[workloadId];
    if (typeof definition?.phaseProbe !== "string") continue;
    const workload = getWorkloadById(workloadId);
    const results = resultsByWorkload[workloadId] ?? [];
    const primaryField = definition.phaseMetric === "data" ? "dataPhaseMs" : "nonDataPhaseMs";
    const newScored = results.flatMap((item) => item.round.scored);
    const newOk = newScored.filter((sample) => sample.status === "ok" && sample.cpPhase?.ok === true);
    const primaryValues = newScored
      .filter((sample) => sample.status === "ok")
      .map((sample) => sample.value)
      .filter((value) => typeof value === "number" && Number.isFinite(value) && value > 0);
    const newStats = statsOfNumbers(primaryValues);
    const newExecuted = newScored.filter((sample) => typeof sample.e2eMs === "number" && Number.isFinite(sample.e2eMs));
    const componentStats = {
      readMs: statsOfNumbers(newOk.map((sample) => sample.cpPhase.readMs)),
      writeMs: statsOfNumbers(newOk.map((sample) => sample.cpPhase.writeMs)),
      readEnterToLastWriteLeaveMs: statsOfNumbers(newOk.map((sample) => sample.cpPhase.readEnterToLastWriteLeaveMs)),
      openTotalMs: statsOfNumbers(newOk.map((sample) => sample.cpPhase.openTotalMs)),
      openSourceMs: statsOfNumbers(newOk.map((sample) => sample.cpPhase.openSourceMs)),
      openDestMs: statsOfNumbers(newOk.map((sample) => sample.cpPhase.openDestMs)),
      explicitCloseMs: statsOfNumbers(newOk.map((sample) => sample.cpPhase.explicitCloseMs)),
      explicitFlushMs: statsOfNumbers(newOk.map((sample) => sample.cpPhase.explicitFlushMs)),
      exitCloseReapMs: statsOfNumbers(newOk.map((sample) => sample.cpPhase.exitCloseReapMs)),
      waitServiceMs: statsOfNumbers(newOk.map((sample) => sample.cpPhase.waitServiceMs)),
      openDestPlusCloseReapMs: statsOfNumbers(newOk.map((sample) => sample.cpPhase.openDestPlusCloseReapMs)),
      dataPhaseMs: statsOfNumbers(newOk.map((sample) => sample.cpPhase.dataPhaseMs)),
      nonDataPhaseMs: statsOfNumbers(newOk.map((sample) => sample.cpPhase.nonDataPhaseMs)),
      e2eSubmitToPromptMs: statsOfNumbers(newExecuted.map((sample) => sample.e2eMs)),
    };
    const counts = {
      newScored: newScored.length,
      newScoredOk: newScored.filter((sample) => sample.status === "ok").length,
      newScoredFailed: newScored.filter((sample) => sample.status !== "ok").length,
    };
    const newFailedReasons = [...new Set(newScored
      .filter((sample) => sample.status !== "ok")
      .map((sample) => `${sample.status}: ${sample.message ?? sample.cpPhase?.reason ?? "unknown"}`))];
    const newReads = newOk.map((sample) => sample.cpPhase.readCount);
    const newWrites = newOk.map((sample) => sample.cpPhase.writeCount);
    const newOpens = newOk.map((sample) => sample.cpPhase.openCount);
    const newCloses = newOk.map((sample) => sample.cpPhase.explicitCloseCalls);
    const phaseShape = {
      readCountDistribution: [...new Set(newReads)].sort((a, b) => a - b),
      writeCountDistribution: [...new Set(newWrites)].sort((a, b) => a - b),
      openCountDistribution: [...new Set(newOpens)].sort((a, b) => a - b),
      explicitCloseCallDistribution: [...new Set(newCloses)].sort((a, b) => a - b),
      exitLeaveCountDistribution: [...new Set(newOk.map((sample) => sample.cpPhase.exitLeaveCount))].sort((a, b) => a - b),
      traceRecordsDistribution: {
        new: [...new Set(newScored.map((sample) => sample.traceRecords).filter((value) => Number.isFinite(value)))].sort((a, b) => a - b),
      },
      traceDroppedDistribution: {
        new: [...new Set(newScored.map((sample) => sample.traceDropped).filter((value) => Number.isFinite(value)))].sort((a, b) => a - b),
      },
    };
    const firstNewOk = newOk[0]?.cpPhase ?? null;
    const thresholds = workload?.thresholds ?? null;
    const checks = {};
    let thresholdOk = false;
    if (thresholds !== null && newStats !== null) {
      thresholdOk = true;
      if (typeof thresholds.p95MaxMs === "number") {
        checks.p95MaxMs = { actual: newStats.p95, limit: thresholds.p95MaxMs, ok: newStats.p95 <= thresholds.p95MaxMs };
        thresholdOk = thresholdOk && checks.p95MaxMs.ok;
      }
      if (typeof thresholds.maxMs === "number") {
        checks.maxMs = { actual: newStats.max, limit: thresholds.maxMs, ok: newStats.max <= thresholds.maxMs };
        thresholdOk = thresholdOk && checks.maxMs.ok;
      }
    }
    workloads[workloadId] = {
      workloadId,
      metric: definition.phaseMetric,
      primaryValueField: primaryField,
      title: workload?.title ?? workloadId,
      thresholds,
      checks,
      thresholdOk: thresholds !== null ? (newStats !== null && thresholdOk) : null,
      newStats,
      newE2eSubmitToPromptMs: componentStats.e2eSubmitToPromptMs,
      counts,
      phaseShape,
      components: componentStats,
      newFailureReasons: newFailedReasons,
      okSamples: newOk.length,
      ...(firstNewOk === null ? {} : { formulas: firstNewOk.formulas }),
      definitions: {
        dataPhaseMs: "sum of paired ZKABI2 read/pread and write/pwrite calls after command-start",
        readEnterToLastWriteLeaveMs: "first read entry to last write return, including any intervening calls",
        nonDataPhaseMs: "openTotalMs + explicitFlushMs + explicitCloseMs + exitCloseReapMs",
        exitCloseReapMs: "parent wait return minus child exit entry, including deferred close/flush and parent notification",
        e2eMs: "page Enter keydown to shell prompt observed in the terminal grid (submit-to-prompt retained separately and not used as the phase primary value)",
      },
      flushSemantics: firstNewOk?.formulas?.flush ?? "NA",
    };
  }
  return {
    schema: "zeros.performance.i1-browser-sampler-cp-phase/1",
    generatedAt,
    outDir,
    traceMode: "Host trace closed (boot/debug=0); prompt and exit status from tty1 grid; PerfProbe attached only for copy phase workloads",
    workloads,
  };
}

function evaluatePhaseThresholds(workloadId, phaseEntry) {
  const workload = getWorkloadById(workloadId);
  const thresholds = workload?.thresholds ?? null;
  if (thresholds === null) return { applicable: false, ok: null, reason: "no-threshold" };
  if (phaseEntry === undefined) return { applicable: true, ok: false, reason: "missing-phase-entry", thresholds };
  if (phaseEntry.newStats === null) {
    return { applicable: true, ok: false, reason: "missing-copy-phase-stats", thresholds, checks: phaseEntry.checks };
  }
  return {
    applicable: true,
    ok: phaseEntry.thresholdOk === true,
    thresholds,
    checks: phaseEntry.checks,
    newStats: phaseEntry.newStats,
    source: "new-scored-cp-phase-from-PerfProbe",
    primaryValueField: phaseEntry.primaryValueField,
    metric: phaseEntry.metric,
  };
}

export function evaluateThresholds(workloadId, runnerReport) {
  const workload = getWorkloadById(workloadId);
  const entry = runnerReport.workloads?.find((item) => item.id === workloadId);
  const thresholds = workload?.thresholds ?? null;
  if (thresholds === null) return { applicable: false, ok: null, reason: "no-threshold" };
  if (entry === undefined || entry.variantSummary === null) {
    return { applicable: true, ok: false, reason: "missing-variant-summary", thresholds };
  }
  const stats = entry.variantSummary?.new ?? null;
  if (stats === null) return { applicable: true, ok: false, reason: "missing-new-variant", thresholds };
  const checks = {};
  let ok = true;
  if (typeof thresholds.p95MaxMs === "number") {
    checks.p95MaxMs = { actual: stats.p95, limit: thresholds.p95MaxMs, ok: stats.p95 <= thresholds.p95MaxMs };
    ok = ok && checks.p95MaxMs.ok;
  }
  if (typeof thresholds.maxMs === "number") {
    checks.maxMs = { actual: stats.max, limit: thresholds.maxMs, ok: stats.max < thresholds.maxMs };
    ok = ok && checks.maxMs.ok;
  }
  return { applicable: true, ok, thresholds, checks, stats };
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function listRelativeFiles(dir, prefix = "") {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
    const full = path.join(dir, ...rel.split("/"));
    if (entry.isDirectory()) out.push(...listRelativeFiles(full, rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out.sort();
}

export function writeSha256Sums(dir) {
  const files = listRelativeFiles(dir)
    .filter((rel) => rel !== "SHA256SUMS" && !rel.startsWith("verify-") && rel !== "report.json")
    .sort();
  const lines = files.map((rel) => `${sha256File(path.join(dir, ...rel.split("/")))}  ${rel}`);
  fs.writeFileSync(path.join(dir, "SHA256SUMS"), `${lines.join("\n")}\n`, "utf8");
  return files;
}

function runRunner(args) {
  const result = spawnSync(process.execPath, [runnerScript, ...args], {
    cwd: repo,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 120000,
    windowsHide: true,
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  const workloadIds = options.workloads.split(",").map((item) => item.trim()).filter((item) => item.length > 0);
  if (workloadIds.length === 0) throw new Error("workload selection must not be empty");
  for (const workloadId of workloadIds) {
    if (!(workloadId in I1_BROWSER_WORKLOADS)) {
      throw new Error(`unsupported browser-sampler workload ${JSON.stringify(workloadId)} (supported: ${Object.keys(I1_BROWSER_WORKLOADS).join(", ")})`);
    }
    const workload = getWorkloadById(workloadId);
    if (workload === undefined || workload.collectionMode !== "samples") {
      throw new Error(`workload ${workloadId} is not a sampled I1 workload`);
    }
  }
  const plan = buildSamplePlan({
    workloadIds,
    rounds: options.rounds,
    generatedAt: options.generatedAt,
  });
  const outDir = options.out;
  prepareEvidenceDirectory(outDir);
  writeJson(path.join(outDir, "plan.json"), plan);
  if (options.planOnly) {
    process.stdout.write(`${JSON.stringify({ ok: true, outDir, plan: path.join(outDir, "plan.json"), workloads: plan.selection }, null, 2)}\n`);
    return 0;
  }
  for (const flag of [plan.workloads[0]?.collection?.runs?.[0]?.warmup, plan.workloads[0]?.collection?.runs?.[0]?.scored, plan.gates]) {
    if (flag === undefined) throw new Error("invalid plan");
  }
  const newPaths = variantPaths(options.root);
  const commands = new Set(workloadIds.map((id) => `/bin/${I1_BROWSER_WORKLOADS[id].command.split(" ", 1)[0]}`));
  const guestImages = await requireBuiltGuest(options.root, newPaths.nasRoot, ["/kernel/start", "/os/sh", ...commands]);
  requireTerminalGuest(newPaths.nasRoot);
  const newKernel = kernelInfo(newPaths.nasRoot);
  const debugBackups = new Map();
  const displayBackups = new Map();
  const created = [];
  const hostBefore = detectHostInfo(options.chrome);
  let firstCanvas = null;
  let lastCanvas = null;
  const workloadResults = {};
  const samplerErrors = [];
  let fixtures = null;
  let runsExecuted = 0;
  const startedAt = new Date().toISOString();
  try {
    {
      const paths = newPaths;
      debugBackups.set(paths.debugFlag, readFlagFile(paths.debugFlag));
      displayBackups.set(paths.displayFlag, readFlagFile(paths.displayFlag));
      writeFlagFile(paths.debugFlag, Buffer.from([0]));
    }
    fixtures = prepareFixtures(newPaths, created);
    for (const planWorkload of plan.workloads) {
      const workloadId = planWorkload.id;
      const definition = I1_BROWSER_WORKLOADS[workloadId];
      const results = [];
      for (const planRun of planWorkload.collection.runs) {
        if (options.limitRuns !== null && runsExecuted >= options.limitRuns) break;
        const variant = planRun.variant;
        const result = await runVariantRun(options, variant, planRun, definition, runsExecuted, outDir);
        results.push(result);
        runsExecuted += 1;
        const canvas = result.install?.canvas ?? null;
        if (canvas !== null) {
          if (firstCanvas === null) firstCanvas = canvas;
          lastCanvas = canvas;
        }
        process.stdout.write(`[sampler] ${workloadId} ${planRun.label} variant=${variant} warmup=${result.round.warmup.length} scored=${result.round.scored.length}\n`);
      }
      workloadResults[workloadId] = results;
    }
  } catch (error) {
    samplerErrors.push({
      kind: "sampler-error",
      status: "crash",
      scope: "sampler",
      message: error instanceof Error ? `${error.message}` : String(error),
      stack: error instanceof Error ? error.stack ?? null : null,
    });
    process.stderr.write(`[sampler] error: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  } finally {
    for (const [file, bytes] of debugBackups) {
      writeFlagFile(file, bytes);
    }
    for (const [file, bytes] of displayBackups) {
      writeFlagFile(file, bytes);
    }
    for (const item of created) {
      if (item.type === "dir") fs.rmSync(item.path, { recursive: true, force: true });
    }
  }
  const displayRestored = [...displayBackups].every(([file, bytes]) => {
    const now = readFlagFile(file);
    if (bytes === null || now === null) return bytes === now;
    return Buffer.compare(bytes, now) === 0;
  });
  const debugRestored = [...debugBackups].every(([file, bytes]) => {
    const now = readFlagFile(file);
    if (bytes === null || now === null) return bytes === now;
    return Buffer.compare(bytes, now) === 0;
  });
  const hostAfter = detectHostInfo(options.chrome);
  const fixtureFiles = fixtures?.manifest ?? null;
  const environment = {
    ...hostBefore,
    runConditions: {
      previewPort: I1_SAMPLER_FIXED_PORTS.preview,
      nasPort: I1_SAMPLER_FIXED_PORTS.nas,
      forbiddenPreviewPort: I1_SAMPLER_FIXED_PORTS.forbiddenPreview,
      singleNasInstance: true,
      foregroundBrowser: true,
      cleanTemporaryBrowserProfile: true,
      traceOffForScoring: true,
      browserWindow: { width: 1280, height: 900 },
      displayCanvas: firstCanvas,
      keyDelayMs: options.keyDelay,
      fixtureFiles: fixtureFiles,
    },
  };
  const environmentAfter = {
    ...hostAfter,
    runConditions: environment.runConditions,
  };
  const build = {
    id: `i1-browser-sampler-${newKernel.sha256.slice(0, 12)}`,
    sampler: "Toolchain/i1-browser-sampler.mjs",
    samplerSha256: sha256File(fileURLToPath(import.meta.url)),
    guestImages,
    newKernel,
    newOsSh: fileInfo(path.join(newPaths.nasRoot, "os", "sh")),
    fixtures: fixtureFiles,
    command: plan.selection,
    generatedAt: plan.generatedAt,
  };
  const environmentFingerprintSha256 = environmentFingerprint(environment);
  const buildFingerprintSha256 = environmentFingerprint(build);
  const workloads = {};
  for (const planWorkload of plan.workloads) {
    const workloadId = planWorkload.id;
    const results = workloadResults[workloadId] ?? [];
    workloads[workloadId] = {
      benchmark: {
        id: workloadId,
        kind: planWorkload.kind,
        unit: planWorkload.sampleUnit,
        metric: planWorkload.metric,
        unitLabel: planWorkload.unit,
        load: planWorkload.load,
      },
      rounds: results.map((item) => item.round),
      correctness: results.length > 0 ? correctnessForWorkload(workloadId, results, fixtures.expected) : { ok: false, eventCompleteness: false },
    };
    if (samplerErrors.length > 0) {
      workloads[workloadId].failures = samplerErrors;
    }
  }
  const run = {
    schema: I1_RUNNER_SAMPLES_SCHEMA,
    generatedAt: plan.generatedAt,
    environment,
    environmentAfter,
    environmentFingerprintSha256,
    build,
    buildFingerprintSha256,
    plan,
    gates: plan.gates,
    workloads,
  };
  writeJson(path.join(outDir, "run.json"), run);
  const fixtureVerification = {
    schema: "zeros.performance.i1-browser-sampler-fixtures/1",
    root: options.root,
    guestRoot: newPaths.nasRoot,
    fixtures: fixtureFiles,
    temporaryNewFixturesRemoved: created.every((item) => !fs.existsSync(item.path)),
  };
  writeJson(path.join(outDir, "fixtures.json"), fixtureVerification);
  const metadata = {
    schema: I1_SAMPLER_METADATA_SCHEMA,
    startedAt,
    finishedAt: new Date().toISOString(),
    options: {
      workloads: workloadIds,
      root: options.root,
    guestRoot: newPaths.nasRoot,
      chrome: options.chrome,
      rounds: options.rounds ?? plan.rounds,
      limitRuns: options.limitRuns,
      keyDelay: options.keyDelay,
      outDir,
    },
    plan: { schema: plan.schema, rounds: plan.rounds, gates: plan.gates, selection: plan.selection },
    runsExecuted,
    samplerErrors,
    debugRestored,
    displayRestored,
    hostBefore,
    hostAfter,
    fixtures,
    newKernel,
  };
  writeJson(path.join(outDir, "sampler.json"), metadata);
  const phaseReport = buildPhaseReport(workloadIds, workloadResults, plan, plan.generatedAt, outDir);
  const phaseWorkloadIds = Object.keys(phaseReport.workloads);
  if (phaseWorkloadIds.length > 0) {
    writeJson(path.join(outDir, "phase-report.json"), phaseReport);
  }
  writeSha256Sums(outDir);
  const verifyRun = runRunner(["--verify", `--run-dir=${outDir}`, "--require-hashes"]);
  fs.writeFileSync(path.join(outDir, "verify.json"), verifyRun.stdout, "utf8");
  const reportRun = runRunner(["--report", `--run-dir=${outDir}`, "--require-hashes"]);
  fs.writeFileSync(path.join(outDir, "report.json"), reportRun.stdout, "utf8");
  let verify = null;
  let report = null;
  try {
    verify = JSON.parse(verifyRun.stdout);
  } catch {
    verify = { ok: false, parseError: verifyRun.stdout.slice(0, 400), stderr: verifyRun.stderr };
  }
  try {
    report = JSON.parse(reportRun.stdout);
  } catch {
    report = { ok: false, parseError: reportRun.stdout.slice(0, 400), stderr: reportRun.stderr };
  }
  const thresholdEvaluation = {};
  for (const workloadId of workloadIds) {
    const phaseEntry = phaseReport.workloads?.[workloadId];
    thresholdEvaluation[workloadId] = phaseEntry !== undefined
      ? evaluatePhaseThresholds(workloadId, phaseEntry)
      : evaluateThresholds(workloadId, report);
  }
  const phaseThresholdsOk = phaseWorkloadIds.every((id) => thresholdEvaluation[id]?.ok === true);
  const phaseCorrectnessOk = phaseWorkloadIds.every((id) => workloads[id]?.correctness?.ok === true);
  const phaseAcceptance = phaseWorkloadIds.length === 0 ? null : {
    report: "phase-report.json",
    workloads: phaseWorkloadIds,
    phaseReportOk: phaseReport.schema === "zeros.performance.i1-browser-sampler-cp-phase/1",
    allNewThresholdsOk: phaseThresholdsOk,
    allCorrectnessOk: phaseCorrectnessOk,
  };
  const summary = {
    schema: "zeros.performance.i1-browser-sampler-summary/1",
    generatedAt: plan.generatedAt,
    outDir,
    workloads: workloadIds,
    runsExecuted,
    environmentFingerprintSha256,
    buildFingerprintSha256,
    runnerVerify: { ok: verify?.ok === true, exitCode: verifyRun.status },
    runnerReport: { ok: report?.ok === true, exitCode: reportRun.status },
    performanceThresholds: thresholdEvaluation,
    ...(phaseAcceptance === null ? {} : {
      phaseAcceptance,
      phaseAcceptanceOk: samplerErrors.length === 0 && phaseThresholdsOk && phaseCorrectnessOk,
    }),
    ok: samplerErrors.length === 0 && verify?.ok === true && report?.ok === true
      && debugRestored && displayRestored && fixtureVerification.temporaryNewFixturesRemoved
      && Object.values(thresholdEvaluation).every((result) => result.ok === true || result.applicable === false),
    debugRestored,
    displayRestored,
    evidence: listRelativeFiles(outDir).filter((rel) => rel !== "SHA256SUMS" && rel !== "summary.json"),
  };
  writeJson(path.join(outDir, "summary.json"), summary);
  writeSha256Sums(outDir);
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  return summary.ok ? 0 : 1;
}

const invokedPath = process.argv[1] === undefined ? null : path.resolve(process.argv[1]);
const modulePath = fileURLToPath(import.meta.url);
if (invokedPath !== null && invokedPath.toLowerCase() === modulePath.toLowerCase()) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
