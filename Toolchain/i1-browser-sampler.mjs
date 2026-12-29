/**
 * I1 fixed-environment browser sampler (old/new alternating command probes).
 *
 * Drives the real product page in a foreground headed Chrome through CDP with
 * real keyboard events on fixed ports (Vite preview 5181, single NAS 8765),
 * clean temporary browser profiles, status-only trace (boot/debug=0), and
 * records submit-to-prompt timings from the page Enter keydown timestamp to the
 * guest prompt status update. The sealed old 1.0.0 release copy and the current
 * worktree are launched in the order produced by i1-bench-runner's alternation
 * plan. Raw samples are written as a standard run.json bundle and verified /
 * reported by Toolchain/i1-bench-runner.mjs.
 *
 * This sampler supports the command workloads listed in I1_BROWSER_WORKLOADS
 * plus the 1 MiB cp phase workloads (`storage-cp-1mib-data` and
 * `storage-cp-1mib-e2e`). For phase workloads the new product page attaches the
 * trace-independent PerfProbe page in trace-off mode (status-only ZTrace stays
 * at Records=0), clears it before every sample, and derives syscall/service
 * phase durations from SvcEnter/SvcLeave marks. The old sealed release has no
 * per-service PerfProbe marks, so old phase samples are recorded honestly as
 * unsupported/missing with the e2e time retained separately, never zero-filled.
 * Unsupported workloads are rejected rather than synthesized. Missing/timeout/
 * crash samples are recorded as non-ok status objects and never filled/dropped.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { environmentFingerprint, summarizeSamples } from "./i1-bench-lib.mjs";
import {
  I1_RUNNER_SAMPLES_SCHEMA,
  buildSamplePlan,
} from "./i1-bench-runner.mjs";
import { getWorkloadById } from "./i1-workload-manifest.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const runnerScript = path.join(here, "i1-bench-runner.mjs");

export const I1_SAMPLER_METADATA_SCHEMA = "zeros.zap-rewrite.i1-browser-sampler/1";
export const I1_SAMPLER_FIXED_PORTS = Object.freeze({ preview: 5181, nas: 8765, forbiddenPreview: 5173 });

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
const SCRATCH_BASE_BITS = 542607360;
const CAP_OUT = 6144;
const ERR_COUNT_BITS = SCRATCH_BASE_BITS + 49216;
const ERR_RING_BITS = SCRATCH_BASE_BITS + 49280;
const CAP_ERR = 2032;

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
    "--old-root",
    "--new-root",
    "--chrome",
    "--first",
    "--rounds",
    "--limit-runs",
    "--generated-at",
    "--key-delay",
  ]);
  const options = {
    workloads: "cmd-wc-1mib",
    out: null,
    oldRoot: process.env.ZEROS_I1_OLD_ROOT ?? null,
    newRoot: repo,
    chrome: findChromeExecutable(),
    first: "old",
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
    else if (flag === "--old-root") options.oldRoot = path.resolve(value);
    else if (flag === "--new-root") options.newRoot = path.resolve(value);
    else if (flag === "--chrome") options.chrome = path.resolve(value);
    else if (flag === "--first") options.first = value;
    else if (flag === "--rounds") options.rounds = Number(value);
    else if (flag === "--limit-runs") options.limitRuns = Number(value);
    else if (flag === "--generated-at") options.generatedAt = value;
    else if (flag === "--key-delay") options.keyDelay = Number(value);
  }
  if (!options.help) {
    if (options.out === null) throw new Error("--out=<dir> is required");
    if (options.first !== "old" && options.first !== "new") throw new Error("--first must be old or new");
    if (options.rounds !== undefined && (!Number.isSafeInteger(options.rounds) || options.rounds < 1)) throw new Error("--rounds must be a positive integer");
    if (options.limitRuns !== null && (!Number.isSafeInteger(options.limitRuns) || options.limitRuns < 1)) throw new Error("--limit-runs must be a positive integer");
    if (!Number.isFinite(options.keyDelay) || options.keyDelay < 0) throw new Error("--key-delay must be >= 0");
    if (options.oldRoot !== null) options.oldRoot = path.resolve(options.oldRoot);
    if (options.chrome !== null) options.chrome = path.resolve(options.chrome);
    if (!options.planOnly) {
      if (options.oldRoot === null) throw new Error("--old-root=<dir> (or ZEROS_I1_OLD_ROOT) is required for sampling");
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
    "  --old-root=<dir>        Sealed old release root (or ZEROS_I1_OLD_ROOT)",
    "  --new-root=<dir>        New product worktree (default current worktree)",
    "  --chrome=<path>         Chrome executable (or ZEROS_I1_CHROME; auto-detected when unset)",
    "  --first=old|new         First variant in alternation (default old)",
    "  --rounds=<n>            Override rounds (must be >= hotRoundsMin=5)",
    "  --key-delay=<ms>        Per-key CDP delay (default 15)",
    "  --generated-at=<iso>    Fixed generatedAt timestamp",
    "  --limit-runs=<n>        Debug only: stop after n runs (run will not verify)",
    "  --plan-only             Write plan.json and exit without launching browsers",
    "  --help                  Show this help",
    "",
    `Supported workloads: ${Object.keys(I1_BROWSER_WORKLOADS).join(", ")}`,
    "",
    "Phase workloads: storage-cp-1mib-data and storage-cp-1mib-e2e attach PerfProbe only",
    "in the new worktree; old release phase values are recorded as unsupported/missing.",
  ].join("\n");
}

function variantPaths(root) {
  return {
    root,
    nasServer: path.join(root, "ZerOS-PRO", "Hardware", "Nas", "Server", "serve.mjs"),
    nasRoot: path.join(root, "ZerOS-PRO", "Hardware", "Nas", "Root"),
    viteCli: path.join(root, "Toolchain", "node_modules", "vite", "bin", "vite.js"),
    debugFlag: path.join(root, "ZerOS-PRO", "Hardware", "Nas", "Root", "boot", "debug"),
    displayFlag: path.join(root, "ZerOS-PRO", "Hardware", "Nas", "Root", "boot", "display"),
    tempRoot: path.join(root, "ZerOS-PRO", "Hardware", "Nas", "Root", "temp"),
  };
}

function kernelInfo(root) {
  const file = path.join(root, "ZerOS-PRO", "Hardware", "Nas", "Root", "kernel", "start");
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

function prepareFixtures(options, created) {
  const oldPaths = variantPaths(options.oldRoot);
  const newPaths = variantPaths(options.newRoot);
  const source = path.join(oldPaths.tempRoot, "test");
  const destination = path.join(newPaths.tempRoot, "test");
  if (!fs.existsSync(source)) throw new Error(`fixture source directory not found: ${source}`);
  const sourceManifest = fixtureManifest(source);
  if (fs.existsSync(destination)) {
    const existingManifest = fixtureManifest(destination);
    if (JSON.stringify(existingManifest) !== JSON.stringify(sourceManifest)) {
      throw new Error(`existing ${destination} does not match fixture source ${source}; refusing to overwrite`);
    }
  } else {
    fs.mkdirSync(destination, { recursive: true });
    created.push({ type: "dir", path: destination });
    for (const name of FIXTURE_FILES) {
      fs.copyFileSync(path.join(source, name), path.join(destination, name));
    }
    fs.cpSync(path.join(source, FIXTURE_DIRECTORY), path.join(destination, FIXTURE_DIRECTORY), { recursive: true });
  }
  const destinationManifest = fixtureManifest(destination);
  if (JSON.stringify(destinationManifest) !== JSON.stringify(sourceManifest)) {
    throw new Error("fixture copy verification mismatch");
  }
  return { source, destination, manifest: sourceManifest };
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

function gitValue(root, args) {
  const out = spawnSync("git", args, { cwd: root, encoding: "utf8", timeout: 15000, windowsHide: true });
  if (out.status !== 0) return null;
  return (out.stdout ?? "").trim();
}

function readFlagFile(file) {
  return fs.existsSync(file) ? fs.readFileSync(file) : null;
}

function writeFlagFile(file, bytes) {
  if (bytes === null) {
    fs.rmSync(file, { force: true });
    return;
  }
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
      if (response.status > 0) return response.status;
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

function pageInstallExpression() {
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
    const page = boardMod.ZerOS.Hardware.Motherboard.Motherboard;
    let phaseProbeApi = null;
    let phaseProbeTimer = null;
    async function loadPerfProbeApi() {
      const mod = await import(perfUrl);
      return mod && mod.ZerOS && mod.ZerOS.Hardware && mod.ZerOS.Hardware.Diagnostics
        ? mod.ZerOS.Hardware.Diagnostics
        : null;
    }
    const ScratchBaseBits = ${SCRATCH_BASE_BITS};
    const CapOut = ${CAP_OUT};
    const ErrCountBits = ${ERR_COUNT_BITS};
    const ErrRingBits = ${ERR_RING_BITS};
    const CapErr = ${CAP_ERR};
    async function readWord(bitAddress) {
      const bytes = await page.ReadKernel(bitAddress, 8);
      let value = 0n;
      for (let i = 0; i < bytes.length && i < 8; i += 1) value |= BigInt(bytes[i] ?? 0) << BigInt(i * 8);
      return value;
    }
    async function readCapture(origin, capacity, before, after) {
      const count = after - before;
      if (count <= 0n) return new Uint8Array(0);
      const take = count > BigInt(capacity) ? BigInt(capacity) : count;
      const start = Number((after - take) % BigInt(capacity));
      const length = Number(take);
      const first = Math.min(length, capacity - start);
      const head = await page.ReadKernel(origin + start * 8, first);
      if (first === length) return head;
      const tail = await page.ReadKernel(origin, length - first);
      const bytes = new Uint8Array(length);
      bytes.set(head, 0);
      bytes.set(tail, first);
      return bytes;
    }
    function plainText(bytes) {
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
        .replace(/\\u001b\\[[0-9;?]*[A-Za-z]/g, '')
        .replace(/\\u001b./g, '')
        .replace(/\\r/g, '')
        .replace(/\\u0000/g, '');
    }
    function visibleText(bytes, command) {
      let text = plainText(bytes);
      if (text.startsWith(command)) text = text.slice(command.length);
      if (text.startsWith('\\n')) text = text.slice(1);
      const prompt = text.lastIndexOf('\\u250c\\u2500\\u2500(');
      if (prompt >= 0) text = text.slice(0, prompt);
      const line = text.lastIndexOf('\\n');
      const tail = line >= 0 ? text.slice(line + 1) : text;
      if (/^\\(.*\\)\\[.*\\]#\\s*$/.test(tail)) text = line >= 0 ? text.slice(0, line) : '';
      return text.replace(/\\n$/, '');
    }
    window.__lastKeydownAt = null;
    if (!window.__i1KeyHook) {
      window.__i1KeyHook = (e) => { window.__lastKeydownAt = performance.now(); };
      window.addEventListener('keydown', window.__i1KeyHook, true);
    }
    window.__i1Bench = {
      traceStatus,
      async snapshotCounts() {
        return { out: String(await readWord(ScratchBaseBits)), err: String(await readWord(ErrCountBits)) };
      },
      async readResult(beforeOut, beforeErr, command) {
        let out = await readWord(ScratchBaseBits);
        let err = await readWord(ErrCountBits);
        for (let t = 0; t < 12; t += 1) {
          await new Promise((r) => setTimeout(r, 20));
          const nextOut = await readWord(ScratchBaseBits);
          const nextErr = await readWord(ErrCountBits);
          if (nextOut === out && nextErr === err) break;
          out = nextOut;
          err = nextErr;
        }
        const outBytes = await readCapture(ScratchBaseBits + 64, CapOut, BigInt(beforeOut), out);
        const errBytes = await readCapture(ErrRingBits, CapErr, BigInt(beforeErr), err);
        return {
          stdout: visibleText(outBytes, command),
          stderr: plainText(errBytes),
          outCount: String(out),
          errCount: String(err),
          status: traceStatus(),
        };
      },
      prepareTiming() {
        window.__benchEnter = { at: null };
        if (!window.__enterHook) {
          window.__enterHook = (e) => {
            if (e.key === 'Enter' && window.__benchEnter && window.__benchEnter.at === null) {
              window.__benchEnter.at = performance.now();
            }
          };
          window.addEventListener('keydown', window.__enterHook, true);
        }
        const beforePrompts = traceStatus().Prompts;
        window.__waitPrompt = null;
        (async () => {
          const st = () => traceStatus();
          while (st().Prompts <= beforePrompts) {
            await new Promise((r) => setTimeout(r, 0));
          }
          window.__waitPrompt = { at: performance.now(), prompts: st().Prompts, status: st().Status };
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
              reason: 'old release PerfProbe lacks trace-independent cross-worker calibration and per-service phase access',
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
        let startAt = null;
        for (const entry of entries) {
          if (entry.Kind === 11) { startAt = entry.At; break; }
        }
        const keepKinds = new Set([11, 12, 13, 16, 17, 21, 35, 36, 37, 38, 39]);
        const keepSvcIds = new Set([4, 5, 6, 7, 8, 21, 28, 78, 79]);
        const filtered = [];
        for (const entry of entries) {
          if (!keepKinds.has(entry.Kind)) continue;
          if (startAt !== null && entry.Kind !== 11 && entry.At < startAt) continue;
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
 * Primary data phase = sum of service 78 (readInto) + service 79 (writeFrom)
 * SvcEnter->SvcLeave durations in the command window. Non-data phase = service
 * 5 open durations + explicit service 6 close durations (if any) + the window
 * from service 28 (exit, where deferred fd close/NAS sync happens) SvcEnter to
 * service 21 (wait/reap) SvcLeave. Missing/overflowed marks fail closed and
 * never zero-fill.
 */
export function deriveCpPhase(probe, e2eMs = null) {
  const base = { e2eMs: Number.isFinite(e2eMs) ? e2eMs : null };
  const formulas = {
    data: "sum of paired service 78 readInto + service 79 writeFrom SvcEnter->SvcLeave durations inside the command window",
    dataWindow: "first service 78 SvcEnter -> last service 79 SvcLeave (may include destination open because cp opens destination after reading source)",
    nonData: "service 5 openTotalMs (source+destination opens) + explicit service 6 close durations (0 calls in directFast cp) + exitCloseReapMs (wait service 21 SvcLeave - exit service 28 SvcEnter; covers deferred fd close, NAS file.sync flush, exit teardown and reap wakeup/reply)",
    flush: "cp has no separate fsync syscall; NAS store close calls file.sync() for write handles before file.close(). Kernel defers single-source cp closes to exit service 28 fdTableFree, so close includes flush inside exitCloseReapMs. Legacy PerfProbeKind.Flush marks the first writeFrom(79) end and is NOT treated as fsync.",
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
  const commandStart = entries.find((entry) => entry.Kind === 11 || entry.KindName === "command-start") ?? null;
  if (commandStart === null) {
    return { ...base, ok: false, reason: "missing-command-start-mark", formulas };
  }
  const commandStartAt = Number(commandStart.At);
  const windowEntries = entries.filter((entry) => Number(entry.At) >= commandStartAt);
  const pending = new Map();
  const callsById = new Map();
  const unpairedEnters = [];
  let unmatchedLeaves = 0;
  for (const entry of windowEntries) {
    const isEnter = entry.Kind === 16 || entry.KindName === "svc-enter";
    const isLeave = entry.Kind === 17 || entry.KindName === "svc-leave";
    if (!isEnter && !isLeave) continue;
    const service = Number(entry.Id) & 0xffff;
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
      unpairedEnters.push(record);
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

  const readsAll = callsOf(78);
  const writesAll = callsOf(79);
  const cpCores = new Set();
  for (const call of [...readsAll, ...writesAll]) cpCores.add(call.core);
  for (const enter of unpairedEnters) {
    if (enter.service === 28) cpCores.add(enter.core);
  }
  const inCpCores = (call) => cpCores.size === 0 || cpCores.has(call.core);
  const reads = readsAll.filter(inCpCores);
  const writes = writesAll.filter(inCpCores);
  const opens = callsOf(5).filter(inCpCores);
  const closes = callsOf(6).filter(inCpCores);
  const stats = callsOf(4).filter(inCpCores);
  const exits = unpairedEnters
    .filter((enter) => enter.service === 28 && (cpCores.size === 0 || cpCores.has(enter.core)))
    .sort((left, right) => left.enterAt - right.enterAt);
  const waits = callsOf(21).slice().sort((left, right) => (left.enterAt - right.enterAt) || (left.leaveAt - right.leaveAt));
  let waitCall = null;
  for (const call of waits) {
    if (waitCall === null || call.leaveAt > waitCall.leaveAt) waitCall = call;
  }

  const readMs = sumDurations(reads);
  const writeMs = sumDurations(writes);
  const dataPhaseMs = readMs !== null && writeMs !== null ? readMs + writeMs : null;
  const firstReadEnterAt = reads.length > 0 ? reads[0].enterAt : null;
  const lastWriteLeaveAt = writes.length > 0 ? writes[writes.length - 1].leaveAt : null;
  const readEnterToLastWriteLeaveMs = firstReadEnterAt !== null && lastWriteLeaveAt !== null
    ? (lastWriteLeaveAt - firstReadEnterAt) / 1000
    : null;
  const openTotalMs = sumDurations(opens);
  const opensBeforeRead = firstReadEnterAt === null ? [] : opens.filter((call) => call.enterAt < firstReadEnterAt);
  const opensAfterRead = firstReadEnterAt === null ? [] : opens.filter((call) => call.enterAt >= firstReadEnterAt);
  const openSourceMs = firstReadEnterAt === null ? null : sumDurations(opensBeforeRead);
  const openDestMs = firstReadEnterAt === null ? null : sumDurations(opensAfterRead);
  const explicitCloseMs = sumDurations(closes);
  const exitEnterAt = exits.length > 0 ? exits[exits.length - 1].enterAt : null;
  const waitEnterAt = waitCall !== null ? waitCall.enterAt : null;
  const waitLeaveAt = waitCall !== null ? waitCall.leaveAt : null;
  const waitServiceMs = waitCall !== null ? waitCall.durationMs : null;
  const exitCloseReapMs = exitEnterAt !== null && waitLeaveAt !== null && waitLeaveAt >= exitEnterAt
    ? (waitLeaveAt - exitEnterAt) / 1000
    : null;
  const explicitClosePart = explicitCloseMs === null ? 0 : explicitCloseMs;
  const nonDataPhaseMs = openTotalMs !== null && exitCloseReapMs !== null
    ? openTotalMs + explicitClosePart + exitCloseReapMs
    : null;
  const openDestPlusCloseReapMs = openDestMs !== null && exitCloseReapMs !== null
    ? openDestMs + explicitClosePart + exitCloseReapMs
    : null;
  const dataOk = dataPhaseMs !== null && dataPhaseMs > 0 && reads.length > 0 && writes.length > 0;
  const nonDataOk = nonDataPhaseMs !== null && nonDataPhaseMs > 0 && opens.length > 0;
  const reasons = [];
  if (!dataOk) reasons.push(dataPhaseMs === null ? "missing-read-or-write-service-78/79" : "non-positive-data-phase");
  if (!nonDataOk) reasons.push(nonDataPhaseMs === null ? "missing-open-or-exit/wait-close-reap-marks" : "non-positive-non-data-phase");
  const promptEntry = entries.find((entry) => entry.Kind === 21 || entry.KindName === "prompt") ?? null;
  return {
    ...base,
    ok: dataOk && nonDataOk,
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
    exitCloseReapMs,
    waitServiceMs,
    waitEnterAt,
    waitLeaveAt,
    exitEnterAt,
    openDestPlusCloseReapMs,
    nonDataPhaseMs,
    service78Calls: reads.map(compactServiceCall),
    service79Calls: writes.map(compactServiceCall),
    service5Calls: opens.map(compactServiceCall),
    service6Calls: closes.map(compactServiceCall),
    service21Calls: waits.map(compactServiceCall),
    service4Count: stats.length,
    service28Enters: exits.map((enter) => ({ core: enter.core, enterAt: enter.enterAt })),
    service28LeaveCount: callsOf(28).length,
    unmatchedLeaves,
    unpairedEnters: unpairedEnters.length,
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
  const paths = variantPaths(variant === "old" ? options.oldRoot : options.newRoot);
  if (!fs.existsSync(paths.nasServer)) throw new Error(`NAS server not found: ${paths.nasServer}`);
  if (!fs.existsSync(paths.viteCli)) throw new Error(`Vite CLI not found: ${paths.viteCli}`);
  if (await isPortOpen(I1_SAMPLER_FIXED_PORTS.preview)) throw new Error(`preview port ${I1_SAMPLER_FIXED_PORTS.preview} is already in use`);
  if (await isPortOpen(I1_SAMPLER_FIXED_PORTS.nas)) throw new Error(`NAS port ${I1_SAMPLER_FIXED_PORTS.nas} is already in use`);
  const logs = {};
  const processes = [];
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), `zeros-i1-${variant}-`));
  const debugPort = 9400 + (runIndex % 40);
  let ws = null;
  let failure = null;
  try {
    const logDir = path.join(outDir, "process-logs");
    fs.mkdirSync(logDir, { recursive: true });
    startLoggedProcess("nas", process.execPath, [paths.nasServer], variant === "old" ? options.oldRoot : options.newRoot, logs, logDir, processes);
    await waitHttp(`http://127.0.0.1:${I1_SAMPLER_FIXED_PORTS.nas}/fs`, 30000);
    startLoggedProcess("vite", process.execPath, [paths.viteCli, "--port", String(I1_SAMPLER_FIXED_PORTS.preview), "--strictPort"], path.join(variant === "old" ? options.oldRoot : options.newRoot, "Toolchain"), logs, logDir, processes);
    await waitHttp(`http://localhost:${I1_SAMPLER_FIXED_PORTS.preview}/`, 90000);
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
      `http://localhost:${I1_SAMPLER_FIXED_PORTS.preview}/`,
    ], variant === "old" ? options.oldRoot : options.newRoot, logs, logDir, processes);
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
    let marks = [];
    for (let attempt = 0; attempt < 600; attempt += 1) {
      try {
        marks = JSON.parse((await cdp.evaluate("JSON.stringify(globalThis.__zerosBoot ?? [])")) || "[]");
      } catch {
        marks = [];
      }
      if (marks.some((mark) => mark && (mark.Name === "prompt" || mark.Name === "term-up"))) break;
      await sleep(200);
    }
    if (!marks.some((mark) => mark && (mark.Name === "prompt" || mark.Name === "term-up"))) {
      throw new Error(`${variant} page did not reach prompt mark`);
    }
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
  const beforePromptsRaw = await session.cdp.evaluate("window.__i1Bench.traceStatus()");
  const beforePrompts = beforePromptsRaw.Prompts;
  const beforeCountsRaw = await session.cdp.evaluate("(async()=>JSON.stringify(await window.__i1Bench.snapshotCounts()))()");
  const beforeCounts = JSON.parse(beforeCountsRaw);
  await session.cdp.evaluate("window.__i1Bench.prepareTiming()");
  if (phaseAttached) {
    await session.cdp.evaluate("window.__i1Bench.phaseProbeClear()");
  }
  const typeStart = performance.now();
  await session.cdp.typeText(command, options.keyDelay);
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
      ...(phaseWorkload ? { executionStatus: "timeout", e2eMs: null, phaseUnsupported: meta.variant === "old" && !phaseAttached } : {}),
    };
  }
  const enterAt = await session.cdp.evaluate("window.__i1Bench.enterAt()");
  const submitToPromptMs = enterAt !== null && wait.at !== null ? wait.at - enterAt : null;
  if (submitToPromptMs === null || !Number.isFinite(submitToPromptMs) || submitToPromptMs <= 0) {
    return {
      status: "invalid",
      message: `invalid submit-to-prompt timing enterAt=${String(enterAt)} promptAt=${String(wait.at)}`,
      ...(phaseWorkload ? { executionStatus: "invalid", e2eMs: null, phaseUnsupported: meta.variant === "old" && !phaseAttached } : {}),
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
      reason: meta.variant === "old"
        ? "old-release-does-not-expose-per-service-phase-probe"
        : `phase-probe-unavailable: ${session.phaseProbe?.reason ?? "not-attached"}`,
      phaseUnsupported: meta.variant === "old",
    };
  }
  let phaseTrace = null;
  if (phaseWorkload && !phaseAttached) {
    phaseTrace = await session.cdp.evaluate("window.__i1Bench.traceStatus()");
  }
  let stdout = null;
  let stderr = null;
  let resultSha256 = null;
  let statusAfter = null;
  let captureMissing = false;
  if (meta.includeOutput === true) {
    const output = JSON.parse(await session.cdp.evaluate(
      `(async()=>JSON.stringify(await window.__i1Bench.readResult(${JSON.stringify(beforeCounts.out)}, ${JSON.stringify(beforeCounts.err)}, ${JSON.stringify(command)})))()`,
    ));
    stdout = String(output.stdout ?? "").replace(/\r/g, "");
    stderr = String(output.stderr ?? "").replace(/\r/g, "");
    if (typeof meta.verifyCaptureFile === "string") {
      /* Verification captures stdout through a real shell redirect so old
         systems whose kernel shellcap ring drops multi-byte print output still
         produce the same observable result evidence as the new system. */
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
    statusAfter = await session.cdp.evaluate("window.__i1Bench.traceStatus()");
  }
  const exitCode = Number.isFinite(wait.status) ? wait.status : null;
  const executionStatus = captureMissing ? "invalid" : "ok";
  let status = executionStatus;
  let value = submitToPromptMs;
  let message = captureMissing ? `missing verification capture file ${String(meta.verifyCaptureFile)}` : undefined;
  let phaseUnsupported = false;
  if (phaseWorkload) {
    phaseUnsupported = meta.variant === "old" && !phaseAttached;
    if (!phaseAttached) {
      status = "missing";
      value = null;
      message = meta.variant === "old"
        ? "old release does not expose separate PerfProbe per-service phase marks; cp phase unsupported (e2eSubmitToPromptMs retained in e2eMs)"
        : `phase probe unavailable: ${session.phaseProbe?.reason ?? "not-attached"}`;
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
  const sample = {
    status,
    ...(message === undefined ? {} : { message }),
    value,
    phase: meta.phase,
    round: meta.round,
    variant: meta.variant,
    slot: meta.slot,
    command,
    exitCode,
    ...(phaseWorkload ? {
      executionStatus,
      ...(phaseUnsupported ? { phaseUnsupported: true } : {}),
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
    eventComplete: wait.prompts > beforePrompts,
    ...(statusAfter !== null
      ? { traceRecords: statusAfter.Records, traceDropped: statusAfter.Dropped, traceStatus: statusAfter }
      : phaseProbeSnapshot !== null && phaseProbeSnapshot.trace !== undefined
        ? { traceRecords: phaseProbeSnapshot.trace.Records, traceDropped: phaseProbeSnapshot.trace.Dropped, traceStatus: phaseProbeSnapshot.trace }
        : phaseTrace !== null
          ? { traceRecords: phaseTrace.Records, traceDropped: phaseTrace.Dropped, traceStatus: phaseTrace }
          : {}),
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
    const rootPaths = variantPaths(variant === "old" ? options.oldRoot : options.newRoot);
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

function correctnessForWorkload(workloadId, results) {
  const definition = I1_BROWSER_WORKLOADS[workloadId];
  const phaseWorkload = typeof definition.phaseProbe === "string";
  const persistenceApplicable = definition.persistence !== undefined;
  const variants = {};
  let allOk = true;
  let allZeroExit = true;
  let eventCompleteness = true;
  let writePersistence = persistenceApplicable ? true : null;
  for (const variant of ["old", "new"]) {
    const variantResults = results.filter((item) => item.variant === variant);
    const verification = variantResults[0]?.verification ?? null;
    const samples = variantResults.flatMap((item) => [...item.round.warmup, ...item.round.scored]);
    const executionSampleOk = samples.every((sample) =>
      sample.status === "ok" || (phaseWorkload && sample.phaseUnsupported === true && sample.executionStatus === "ok"));
    const phaseSupported = variantResults.length > 0 && samples.length > 0 &&
      samples.every((sample) => sample.status === "ok") &&
      (verification === null || verification.status === "ok");
    const eventOk = samples.every((sample) => {
      const executed = sample.status === "ok" || (phaseWorkload && sample.phaseUnsupported === true && sample.executionStatus === "ok");
      return !executed || sample.eventComplete === true;
    });
    const exitZero = samples.every((sample) => {
      const executed = sample.status === "ok" || (phaseWorkload && sample.phaseUnsupported === true && sample.executionStatus === "ok");
      return !executed || sample.exitCode === 0;
    });
    const persistence = persistenceApplicable
      ? variantResults.length > 0 && variantResults.every((item) => item.verification.writePersistence === true)
      : null;
    const verificationExecutionOk = verification !== null && (
      verification.status === "ok" ||
      (phaseWorkload && variant === "old" && verification.phaseUnsupported === true && verification.executionStatus === "ok")
    );
    const verificationOk = verificationExecutionOk &&
      (definition.expectedStdout === undefined || verification.stdout === definition.expectedStdout);
    const resultSha256 = verification !== null && typeof verification.resultSha256 === "string" ? verification.resultSha256 : null;
    const variantOk = verificationOk && executionSampleOk && eventOk && exitZero &&
      (persistenceApplicable ? persistence === true : true);
    variants[variant] = {
      ok: variantOk,
      exitCode: exitZero ? 0 : 1,
      resultSha256,
      verificationStdout: verification?.stdout ?? null,
      verificationStderr: verification?.stderr ?? null,
      samples: samples.length,
      failedSamples: samples.filter((sample) => sample.status !== "ok").length,
      phaseUnsupportedSamples: samples.filter((sample) => sample.phaseUnsupported === true).length,
      phaseSupported,
      writePersistence: persistence,
    };
    allOk = allOk && variantOk;
    allZeroExit = allZeroExit && exitZero;
    eventCompleteness = eventCompleteness && eventOk;
    if (persistenceApplicable) writePersistence = writePersistence === true && persistence === true;
  }
  const hashes = [variants.old.resultSha256, variants.new.resultSha256].filter((value) => typeof value === "string");
  const hashMatch = hashes.length === 2 && hashes[0] === hashes[1];
  if (!hashMatch) allOk = false;
  return {
    ok: allOk,
    exitCode: allZeroExit ? 0 : 1,
    ...(hashMatch ? { resultSha256: hashes[0] } : {}),
    ...(persistenceApplicable ? { writePersistence } : {}),
    eventCompleteness,
    variants,
    ...(phaseWorkload ? {
      phaseSupport: {
        old: variants.old?.phaseSupported === true,
        new: variants.new?.phaseSupported === true,
        oldUnsupportedReason: variants.old?.phaseSupported === true
          ? null
          : "old release does not expose per-service PerfProbe SvcEnter/SvcLeave phase marks",
      },
    } : {}),
    unmeasuredFields: ["droppedFrameRate"],
    droppedFrameRateNote: "command workloads do not capture frame-presentation drop counters; field omitted instead of fabricating 0",
    ...(hashMatch ? {} : { mismatch: true }),
  };
}

function statsOfNumbers(values) {
  const numbers = values.filter((value) => typeof value === "number" && Number.isFinite(value));
  if (numbers.length === 0) return null;
  return summarizeSamples(numbers);
}

function scoredSamplesFor(results, variant) {
  return results
    .filter((item) => item.variant === variant)
    .flatMap((item) => item.round.scored);
}

function allSamplesFor(results, variant) {
  return results
    .filter((item) => item.variant === variant)
    .flatMap((item) => [...item.round.warmup, ...item.round.scored]);
}

function buildPhaseReport(workloadIds, resultsByWorkload, plan, generatedAt, outDir) {
  const workloads = {};
  for (const workloadId of workloadIds) {
    const definition = I1_BROWSER_WORKLOADS[workloadId];
    if (typeof definition?.phaseProbe !== "string") continue;
    const workload = getWorkloadById(workloadId);
    const results = resultsByWorkload[workloadId] ?? [];
    const primaryField = definition.phaseMetric === "data" ? "dataPhaseMs" : "nonDataPhaseMs";
    const newScored = scoredSamplesFor(results, "new");
    const oldScored = scoredSamplesFor(results, "old");
    const newOk = newScored.filter((sample) => sample.status === "ok" && sample.cpPhase?.ok === true);
    const primaryValues = newScored
      .filter((sample) => sample.status === "ok")
      .map((sample) => sample.value)
      .filter((value) => typeof value === "number" && Number.isFinite(value) && value > 0);
    const newStats = statsOfNumbers(primaryValues);
    const oldMissing = oldScored.filter((sample) => sample.phaseUnsupported === true);
    const oldExecuted = oldScored.filter((sample) => typeof sample.e2eMs === "number" && Number.isFinite(sample.e2eMs));
    const newExecuted = newScored.filter((sample) => typeof sample.e2eMs === "number" && Number.isFinite(sample.e2eMs));
    const componentStats = {
      readMs: statsOfNumbers(newOk.map((sample) => sample.cpPhase.readMs)),
      writeMs: statsOfNumbers(newOk.map((sample) => sample.cpPhase.writeMs)),
      readEnterToLastWriteLeaveMs: statsOfNumbers(newOk.map((sample) => sample.cpPhase.readEnterToLastWriteLeaveMs)),
      openTotalMs: statsOfNumbers(newOk.map((sample) => sample.cpPhase.openTotalMs)),
      openSourceMs: statsOfNumbers(newOk.map((sample) => sample.cpPhase.openSourceMs)),
      openDestMs: statsOfNumbers(newOk.map((sample) => sample.cpPhase.openDestMs)),
      explicitCloseMs: statsOfNumbers(newOk.map((sample) => sample.cpPhase.explicitCloseMs)),
      exitCloseReapMs: statsOfNumbers(newOk.map((sample) => sample.cpPhase.exitCloseReapMs)),
      waitServiceMs: statsOfNumbers(newOk.map((sample) => sample.cpPhase.waitServiceMs)),
      openDestPlusCloseReapMs: statsOfNumbers(newOk.map((sample) => sample.cpPhase.openDestPlusCloseReapMs)),
      dataPhaseMs: statsOfNumbers(newOk.map((sample) => sample.cpPhase.dataPhaseMs)),
      nonDataPhaseMs: statsOfNumbers(newOk.map((sample) => sample.cpPhase.nonDataPhaseMs)),
      e2eSubmitToPromptMs: {
        new: statsOfNumbers(newExecuted.map((sample) => sample.e2eMs)),
        old: statsOfNumbers(oldExecuted.map((sample) => sample.e2eMs)),
      },
    };
    const counts = {
      newScored: newScored.length,
      newScoredOk: newScored.filter((sample) => sample.status === "ok").length,
      newScoredFailed: newScored.filter((sample) => sample.status !== "ok").length,
      oldScored: oldScored.length,
      oldScoredOk: oldScored.filter((sample) => sample.status === "ok").length,
      oldPhaseUnsupported: oldMissing.length,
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
      service28LeaveCountDistribution: [...new Set(newOk.map((sample) => sample.cpPhase.service28LeaveCount))].sort((a, b) => a - b),
      traceRecordsDistribution: {
        new: [...new Set(newScored.map((sample) => sample.traceRecords).filter((value) => Number.isFinite(value)))].sort((a, b) => a - b),
        old: [...new Set(oldScored.map((sample) => sample.traceRecords).filter((value) => Number.isFinite(value)))].sort((a, b) => a - b),
      },
      traceDroppedDistribution: {
        new: [...new Set(newScored.map((sample) => sample.traceDropped).filter((value) => Number.isFinite(value)))].sort((a, b) => a - b),
        old: [...new Set(oldScored.map((sample) => sample.traceDropped).filter((value) => Number.isFinite(value)))].sort((a, b) => a - b),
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
    const oldBaselineReason = "old sealed 1.0.0 release has no per-service PerfProbe SvcEnter/SvcLeave marks or cross-worker trace-off phase access; data/non-data phases are unsupported/missing, never zero-filled (submit-to-prompt e2e retained separately)";
    workloads[workloadId] = {
      workloadId,
      metric: definition.phaseMetric,
      primaryValueField: primaryField,
      title: workload?.title ?? workloadId,
      thresholds,
      checks,
      thresholdOk: thresholds !== null ? (newStats !== null && thresholdOk) : null,
      newStats,
      oldStats: null,
      oldBaseline: {
        supported: false,
        reason: oldBaselineReason,
        scoredSamples: oldScored.length,
        unsupportedScoredSamples: oldMissing.length,
        oldE2eSubmitToPromptMs: componentStats.e2eSubmitToPromptMs.old,
      },
      newE2eSubmitToPromptMs: componentStats.e2eSubmitToPromptMs.new,
      counts,
      phaseShape,
      components: componentStats,
      newFailureReasons: newFailedReasons,
      okSamples: newOk.length,
      ...(firstNewOk === null ? {} : { formulas: firstNewOk.formulas }),
      definitions: {
        dataPhaseMs: "sum of paired service 78 readInto + service 79 writeFrom SvcEnter->SvcLeave durations inside the command window (after command-start mark)",
        readEnterToLastWriteLeaveMs: "first service 78 SvcEnter -> last service 79 SvcLeave; may include destination open because cp opens destination after reading source",
        nonDataPhaseMs: "openTotalMs (service 5 source+destination opens) + explicitCloseMs (service 6 close calls if any; 0 calls in directFast cp) + exitCloseReapMs",
        exitCloseReapMs: "wait service 21 SvcLeave minus exit service 28 SvcEnter; includes deferred fd close in fdTableFree, NAS close file.sync() flush, exit teardown, and parent reap wakeup/reply",
        e2eMs: "page Enter keydown to guest prompt status update (submit-to-prompt retained separately and not used as the phase primary value)",
      },
      flushSemantics: firstNewOk?.formulas?.flush ?? "NA",
    };
  }
  return {
    schema: "zeros.zap-rewrite.i1-browser-sampler-cp-phase/1",
    generatedAt,
    outDir,
    traceMode: "status-only ZTrace (boot/debug=0); PerfProbe attached only for new phase workloads; old phase values unsupported",
    workloads,
  };
}

function evaluatePhaseThresholds(workloadId, phaseEntry) {
  const workload = getWorkloadById(workloadId);
  const thresholds = workload?.thresholds ?? null;
  if (thresholds === null) return { applicable: false, ok: null, reason: "no-threshold" };
  if (phaseEntry === undefined) return { applicable: true, ok: false, reason: "missing-phase-entry", thresholds };
  if (phaseEntry.newStats === null) {
    return { applicable: true, ok: false, reason: "missing-new-phase-stats", thresholds, checks: phaseEntry.checks, oldBaseline: phaseEntry.oldBaseline, newFailureReasons: phaseEntry.newFailureReasons };
  }
  return {
    applicable: true,
    ok: phaseEntry.thresholdOk === true,
    thresholds,
    checks: phaseEntry.checks,
    newStats: phaseEntry.newStats,
    oldStats: null,
    source: "new-scored-cp-phase-from-PerfProbe",
    primaryValueField: phaseEntry.primaryValueField,
    metric: phaseEntry.metric,
    oldBaselineSupported: false,
    oldBaselineReason: phaseEntry.oldBaseline.reason,
  };
}

function evaluateThresholds(workloadId, runnerReport) {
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
    checks.maxMs = { actual: stats.max, limit: thresholds.maxMs, ok: stats.max <= thresholds.maxMs };
    ok = ok && checks.maxMs.ok;
  }
  return { applicable: true, ok, thresholds, checks, newStats: stats, oldStats: entry.variantSummary?.old ?? null };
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
    first: options.first,
    rounds: options.rounds,
    generatedAt: options.generatedAt,
  });
  const outDir = options.out;
  fs.mkdirSync(outDir, { recursive: true });
  writeJson(path.join(outDir, "plan.json"), plan);
  if (options.planOnly) {
    process.stdout.write(`${JSON.stringify({ ok: true, outDir, plan: path.join(outDir, "plan.json"), workloads: plan.selection }, null, 2)}\n`);
    return 0;
  }
  for (const flag of [plan.workloads[0]?.collection?.runs?.[0]?.warmup, plan.workloads[0]?.collection?.runs?.[0]?.scored, plan.gates]) {
    if (flag === undefined) throw new Error("invalid plan");
  }
  const newKernel = kernelInfo(options.newRoot);
  const oldKernel = kernelInfo(options.oldRoot);
  const newPaths = variantPaths(options.newRoot);
  const oldPaths = variantPaths(options.oldRoot);
  const newCommit = gitValue(options.newRoot, ["rev-parse", "HEAD"]);
  const gitStatus = gitValue(options.newRoot, ["status", "--porcelain"]);
  const oldVersionFile = path.join(options.oldRoot, "VERSION");
  const oldVersion = fs.existsSync(oldVersionFile) ? fs.readFileSync(oldVersionFile, "utf8").trim() : "unknown";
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
    for (const root of [options.oldRoot, options.newRoot]) {
      const paths = variantPaths(root);
      debugBackups.set(paths.debugFlag, readFlagFile(paths.debugFlag));
      displayBackups.set(paths.displayFlag, readFlagFile(paths.displayFlag));
      if (debugBackups.get(paths.debugFlag) !== null) writeFlagFile(paths.debugFlag, Buffer.from([0]));
    }
    fixtures = prepareFixtures(options, created);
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
  const oldFixtures = fixtureManifest(fixturesSourcePath(options.oldRoot));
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
      fixtureFiles: oldFixtures,
    },
  };
  const environmentAfter = {
    ...hostAfter,
    runConditions: environment.runConditions,
  };
  const build = {
    id: `i1-browser-sampler-${String(newCommit ?? "unknown").slice(0, 12)}-old-${oldVersion}`,
    sampler: "Toolchain/i1-browser-sampler.mjs",
    commit: newCommit,
    dirty: gitStatus !== null && gitStatus.length > 0,
    newKernel,
    oldKernel,
    oldVersion,
    newOsSh: fileInfo(path.join(newPaths.nasRoot, "os", "sh")),
    oldOsSh: fileInfo(path.join(oldPaths.nasRoot, "os", "sh")),
    fixtures: oldFixtures,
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
      correctness: results.length > 0 ? correctnessForWorkload(workloadId, results) : { ok: false, eventCompleteness: false },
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
    schema: "zeros.zap-rewrite.i1-browser-sampler-fixtures/1",
    oldRoot: options.oldRoot,
    newRoot: options.newRoot,
    fixtures: oldFixtures,
    afterRunOldFixtures: oldFixtures,
    temporaryNewFixturesRemoved: created.every((item) => !fs.existsSync(item.path)),
  };
  writeJson(path.join(outDir, "fixtures.json"), fixtureVerification);
  const metadata = {
    schema: I1_SAMPLER_METADATA_SCHEMA,
    startedAt,
    finishedAt: new Date().toISOString(),
    options: {
      workloads: workloadIds,
      oldRoot: options.oldRoot,
      newRoot: options.newRoot,
      chrome: options.chrome,
      first: options.first,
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
    oldVersion,
    newCommit,
    dirty: build.dirty,
    newKernel,
    oldKernel,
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
    phaseReportOk: phaseReport.schema === "zeros.zap-rewrite.i1-browser-sampler-cp-phase/1",
    allNewThresholdsOk: phaseThresholdsOk,
    allCorrectnessOk: phaseCorrectnessOk,
    oldBaselineUnsupported: phaseWorkloadIds.map((id) => ({
      workloadId: id,
      supported: false,
      reason: phaseReport.workloads[id]?.oldBaseline?.reason ?? "old release lacks per-service phase probe",
      unsupportedScoredSamples: phaseReport.workloads[id]?.oldBaseline?.unsupportedScoredSamples ?? 0,
    })),
    runnerStrictGateNote: "i1-bench-runner --verify/--report fail only/partly because old phase samples are honestly recorded as status=missing (no per-service marks in old release); new-side absolute thresholds are evaluated from raw new scored samples in phase-report.json and performanceThresholds, never zero-filled",
  };
  const summary = {
    schema: "zeros.zap-rewrite.i1-browser-sampler-summary/1",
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
    samplerOk: samplerErrors.length === 0 && verify?.ok === true && report?.ok === true,
    debugRestored,
    displayRestored,
    evidence: listRelativeFiles(outDir).filter((rel) => rel !== "SHA256SUMS" && rel !== "summary.json"),
  };
  writeJson(path.join(outDir, "summary.json"), summary);
  writeSha256Sums(outDir);
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  return summary.samplerOk ? 0 : 1;
}

function fixturesSourcePath(oldRoot) {
  return path.join(variantPaths(oldRoot).tempRoot, "test");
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
