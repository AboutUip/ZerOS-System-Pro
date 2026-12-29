/**
 * I1 96 interactive / directory / read / controlled-network / explicit-long
 * command probe (real product page, old/new alternating sessions).
 *
 * This file is intentionally self-contained.  It drives the current worktree's
 * real page and (when --old-root is supplied) the sealed old root through CDP
 * with real keyboard input on fixed ports:
 *   - Vite preview/dev port 5181 (strictPort; forbidden port 5173)
 *   - single NAS instance port 8765
 *   - fixed NIC service port 8766 ONLY when a selected workload needs the NIC
 *     (a fresh zeros-nic --wire virtual child + a built-in local ARP/ICMP/UDP
 *     echo peer are started by this probe and torn down in finally)
 *
 * Normal workloads (default gate: every scored sample < 1000 ms):
 *   interactive-pwd, interactive-id, directory-ls-temp, file-head-small,
 *   write-cp-small, network-nic, network-netecho
 * plus optional network-http-fetch (only when both roots ship
 * /app/nethttp/fetch; not selected by default).
 *
 * Explicit long workloads (NOT held to the <1 s gate; first byte is NEVER
 * treated as completion):
 *   long-sleep  ("sleep 1", no output; first observable result is operation
 *                complete when PerfProbe timeline is available, else null)
 *   long-stream ("seq 1 10000", observable output-ring progress; sealed old 1.0.0
 *                baseline corrupts redirected seq output above ~11,042 lines,
 *                so 10k keeps old/new result comparability; the new seq fix is
 *                separately verified at 12k+ and edge values)
 *   long-task   ("wc -l /temp/test/big.txt", larger task)
 *
 * Metrics are always honest and never zero-filled:
 *   - submitToPromptMs: page Enter keydown -> status-only trace prompt count
 *     increment (page performance.now clock).
 *   - totalCompletionMs: PerfProbe prompt-present mark when the new-side
 *     trace-off PerfProbe timeline is attached, otherwise observed prompt
 *     status update; completionBasis states which.
 *   - firstRealResultMs / firstOutputMs: PerfProbe first-output mark when
 *     attached, otherwise first observed output-ring count growth; for
 *     no-output sleep this is explicitly operation-complete or null.
 *   - progress: page-side output-ring count polling (long workloads only)
 *     retained raw; intermediateProgressObserved only true for multiple
 *     distinct increasing output counts before completion.
 *   - Old release PerfProbe lacks the trace-independent command timeline, so
 *     old timeline fields are null with an explicit reason, never 0.
 *
 * Verification phase (outside timed samples) redirects stdout through the
 * real guest shell:
 *     <command> > /tmp/i1-interactive-verify.out
 * and reads that host-side NAS file back to compute the canonical
 * resultSha256 (stdout normalized + "\n--ERR--\n" + stderr), checks expected
 * stdout/stderr/exit, event completeness, trace-off status-only records=0 and
 * write persistence (redirect file persistence; actual source/destination
 * SHA-256 for write-cp-small).  Timed samples capture stdout/stderr from the
 * guest console capture ring and retain every raw sample (ok/invalid/timeout/
 * crash/missing), never dropped or zero-filled.
 *
 * Cleanup: /boot/debug is forced to 0 for every variant root during runs and
 * restored byte-for-byte in finally; temporary fixture copies, capture files,
 * Chrome profiles and all child processes are removed.  Evidence files are
 * UTF-8 without NUL and SHA256SUMS covers every evidence file except itself.
 *
 * Usage:
 *   node Toolchain/i1-interactive-probe.mjs --out=<dir> [options]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");

export const I1_INTERACTIVE_SCHEMA = "zeros.zap-rewrite.i1-interactive-probe/1";
export const I1_INTERACTIVE_PLAN_SCHEMA = "zeros.zap-rewrite.i1-interactive-plan/1";
export const I1_INTERACTIVE_SUMMARY_SCHEMA = "zeros.zap-rewrite.i1-interactive-summary/1";
export const I1_INTERACTIVE_SOURCE_STATE_SCHEMA = "zeros.zap-rewrite.i1-interactive-source-state/1";
export const I1_INTERACTIVE_FIXED_PORTS = Object.freeze({
  preview: 5181,
  nas: 8765,
  forbiddenPreview: 5173,
  nic: 8766,
});
export const I1_INTERACTIVE_NIC_URL = "ws://127.0.0.1:8766/nic";
export const I1_INTERACTIVE_NIC2_URL = "ws://127.0.0.1:8766/nic2";
export const I1_INTERACTIVE_GATES = Object.freeze({
  normalMaxMs: 1000,
  hotRoundsMin: 5,
  warmupPerRoundMin: 5,
  scoredPerRoundMin: 30,
});
export const I1_INTERACTIVE_CAPTURE = Object.freeze({
  scratchBaseBits: 542607360,
  capOut: 6144,
  errCountBits: 542607360 + 49216,
  errRingBits: 542607360 + 49280,
  capErr: 2032,
  verifyGuestPath: "/tmp/i1-interactive-verify.out",
  persistGuestPath: "/tmp/i1-interactive-persisted.txt",
});
export const I1_INTERACTIVE_PROFILES = Object.freeze({
  single: Object.freeze({ rounds: 1, warmup: 0, scored: 1 }),
  hot: Object.freeze({
    rounds: I1_INTERACTIVE_GATES.hotRoundsMin,
    warmup: I1_INTERACTIVE_GATES.warmupPerRoundMin,
    scored: I1_INTERACTIVE_GATES.scoredPerRoundMin,
  }),
});

const BUILD_ID = "2026-12-22-w56-i1-interactive-v1";
const DEBUG_PORT_DEFAULT = 9421;
const CHROME_WINDOW_WIDTH = 1280;
const CHROME_WINDOW_HEIGHT = 900;
const PROGRESS_POLL_MS_DEFAULT = 20;
const PRE_ENTER_DELAY_MS_DEFAULT = 120;
const NORMAL_TIMEOUT_MS_DEFAULT = 15000;
const LONG_TIMEOUT_MS_DEFAULT = 90000;
const STREAM_COUNT_DEFAULT = 10000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function sha256File(file) {
  return sha256(fs.readFileSync(file));
}

function cleanText(value) {
  return String(value ?? "").replace(/\u0000/g, "");
}

function stabilizeValue(value, seen = new Set()) {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) return null;
    return value;
  }
  if (seen.has(value)) return "[cycle]";
  seen.add(value);
  if (Array.isArray(value)) {
    const out = value.map((item) => stabilizeValue(item, seen));
    seen.delete(value);
    return out;
  }
  const out = {};
  for (const key of Object.keys(value).sort()) out[key] = stabilizeValue(value[key], seen);
  seen.delete(value);
  return out;
}

function stableHash(value) {
  return sha256(JSON.stringify(stabilizeValue(value)));
}

function environmentIdentity(info) {
  return {
    host: info?.host ?? null,
    platform: info?.platform ?? null,
    release: info?.release ?? null,
    arch: info?.arch ?? null,
    nodeVersion: info?.nodeVersion ?? null,
    cpuModel: info?.cpuModel ?? null,
    logicalCpus: info?.logicalCpus ?? null,
    totalMemBytes: info?.totalMemBytes ?? null,
    gpu: info?.gpu ?? null,
    powerSchemeGuid: info?.powerSchemeGuid ?? null,
    chromePath: info?.chromePath ?? null,
    chromeVersion: info?.chromeVersion ?? null,
  };
}

function findChromeExecutable(env = process.env) {
  const explicit = env.ZEROS_I1_CHROME;
  if (typeof explicit === "string" && explicit.length > 0 && fs.existsSync(explicit)) return path.resolve(explicit);
  const bases = [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA]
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

/* -------------------------------------------------------------------------- */
/* workload registry                                                          */
/* -------------------------------------------------------------------------- */

const WORKLOAD_DEFINITIONS = [
  {
    id: "interactive-pwd",
    group: "normal",
    title: "pwd interactive builtin",
    command: "pwd",
    expectedStdout: "/",
    expectedStderr: "",
    expectedExitCode: 0,
    timeoutMs: NORMAL_TIMEOUT_MS_DEFAULT,
    threshold: Object.freeze({ maxMs: I1_INTERACTIVE_GATES.normalMaxMs }),
  },
  {
    id: "interactive-id",
    group: "normal",
    title: "id interactive command",
    command: "id",
    expectedStdout: "uid=0 gid=0",
    expectedStderr: "",
    expectedExitCode: 0,
    timeoutMs: NORMAL_TIMEOUT_MS_DEFAULT,
    threshold: Object.freeze({ maxMs: I1_INTERACTIVE_GATES.normalMaxMs }),
  },
  {
    id: "directory-ls-temp",
    group: "normal",
    title: "ls /temp/test directory query",
    command: "ls /temp/test",
    expectedStdout: null,
    expectedStdoutCheck: "fixture-token-set",
    expectedFixtureGuestPath: "/temp/test",
    expectedStderr: "",
    expectedExitCode: 0,
    timeoutMs: NORMAL_TIMEOUT_MS_DEFAULT,
    threshold: Object.freeze({ maxMs: I1_INTERACTIVE_GATES.normalMaxMs }),
  },
  {
    id: "file-head-small",
    group: "normal",
    title: "head -n 2 /temp/test/small.txt file read",
    command: "head -n 2 /temp/test/small.txt",
    expectedStdout: "ZerOS is a browser virtual machine.\nZerOS is a browser virtual machine.",
    expectedStderr: "",
    expectedExitCode: 0,
    timeoutMs: NORMAL_TIMEOUT_MS_DEFAULT,
    threshold: Object.freeze({ maxMs: I1_INTERACTIVE_GATES.normalMaxMs }),
  },
  {
    id: "write-cp-small",
    group: "normal",
    title: "cp small file write persistence check",
    command: "cp /temp/test/small.txt /tmp/i1-interactive-persisted.txt",
    expectedStdout: "",
    expectedStderr: "",
    expectedExitCode: 0,
    timeoutMs: NORMAL_TIMEOUT_MS_DEFAULT,
    threshold: Object.freeze({ maxMs: I1_INTERACTIVE_GATES.normalMaxMs }),
    persistence: Object.freeze({
      sourceGuest: "/temp/test/small.txt",
      destinationGuest: "/tmp/i1-interactive-persisted.txt",
    }),
  },
  {
    id: "network-nic",
    group: "normal",
    title: "/app/nic loopback self-check",
    command: "/app/nic",
    expectedStdout: "nic self-check ok",
    expectedStderr: "",
    expectedExitCode: 0,
    timeoutMs: NORMAL_TIMEOUT_MS_DEFAULT,
    threshold: Object.freeze({ maxMs: I1_INTERACTIVE_GATES.normalMaxMs }),
    network: true,
    requiresNicServer: true,
  },
  {
    id: "network-netecho",
    group: "normal",
    title: "/app/netecho controlled UDP echo",
    command: "/app/netecho",
    expectedStdout: "netecho ok 7",
    expectedStderr: "",
    expectedExitCode: 0,
    timeoutMs: NORMAL_TIMEOUT_MS_DEFAULT,
    threshold: Object.freeze({ maxMs: I1_INTERACTIVE_GATES.normalMaxMs }),
    network: true,
    requiresNicServer: true,
    requiresPeer: true,
  },
  {
    id: "network-http-fetch",
    group: "normal",
    title: "optional /app/nethttp/fetch (only when present in both roots)",
    command: "/app/nethttp/fetch",
    expectedStdout: null,
    expectedStdoutCheck: "exit-only",
    expectedStderr: null,
    expectedExitCode: 0,
    timeoutMs: 30000,
    threshold: Object.freeze({ maxMs: I1_INTERACTIVE_GATES.normalMaxMs }),
    network: true,
    requiresNicServer: true,
    optional: true,
    defaultSelected: false,
    availabilityGuestPath: "/app/nethttp/fetch",
  },
  {
    id: "long-sleep",
    group: "long",
    title: "explicit sleep 1 (no output; completion is wake/prompt, never first byte)",
    command: "sleep 1",
    expectedStdout: "",
    expectedStderr: "",
    expectedExitCode: 0,
    timeoutMs: LONG_TIMEOUT_MS_DEFAULT,
    long: true,
    expectsOutput: false,
    threshold: null,
  },
  {
    id: "long-stream",
    group: "long",
    title: "explicit long stream seq 1 10000 (progress and completion reported separately)",
    command: `seq 1 ${String(STREAM_COUNT_DEFAULT)}`,
    expectedStdout: null,
    expectedStdoutCheck: "stream-sequence",
    streamCount: STREAM_COUNT_DEFAULT,
    expectedStderr: "",
    expectedExitCode: 0,
    timeoutMs: LONG_TIMEOUT_MS_DEFAULT,
    long: true,
    expectsOutput: true,
    threshold: null,
  },
  {
    id: "long-task",
    group: "long",
    title: "explicit larger task wc -l /temp/test/big.txt",
    command: "wc -l /temp/test/big.txt",
    expectedStdout: null,
    expectedStdoutCheck: "big-line-count",
    bigGuestPath: "/temp/test/big.txt",
    expectedStderr: "",
    expectedExitCode: 0,
    timeoutMs: LONG_TIMEOUT_MS_DEFAULT,
    long: true,
    expectsOutput: true,
    threshold: null,
  },
];

export const I1_INTERACTIVE_WORKLOADS = Object.freeze(
  Object.fromEntries(WORKLOAD_DEFINITIONS.map((definition) => [definition.id, Object.freeze(definition)])),
);

export const I1_INTERACTIVE_DEFAULT_WORKLOAD_IDS = Object.freeze(
  WORKLOAD_DEFINITIONS.filter((definition) => definition.defaultSelected !== false).map((definition) => definition.id),
);

export const I1_INTERACTIVE_NORMAL_IDS = Object.freeze(
  WORKLOAD_DEFINITIONS.filter((definition) => definition.group === "normal" && definition.optional !== true).map((definition) => definition.id),
);

export const I1_INTERACTIVE_LONG_IDS = Object.freeze(
  WORKLOAD_DEFINITIONS.filter((definition) => definition.group === "long").map((definition) => definition.id),
);

export function resolveSelectedWorkloads(spec) {
  const raw = typeof spec === "string" && spec.trim().length > 0 ? spec.trim() : "all";
  if (raw === "all") return [...I1_INTERACTIVE_DEFAULT_WORKLOAD_IDS];
  if (raw === "normal") return [...I1_INTERACTIVE_NORMAL_IDS];
  if (raw === "long") return [...I1_INTERACTIVE_LONG_IDS];
  const ids = raw.split(",").map((item) => item.trim()).filter((item) => item.length > 0);
  if (ids.length === 0) throw new Error("--workloads must not be empty");
  const out = [];
  for (const id of ids) {
    if (!(id in I1_INTERACTIVE_WORKLOADS)) {
      throw new Error(`unknown interactive workload ${JSON.stringify(id)} (supported: ${Object.keys(I1_INTERACTIVE_WORKLOADS).join(", ")})`);
    }
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

export function publicWorkloadMetadata(id) {
  const definition = I1_INTERACTIVE_WORKLOADS[id];
  if (definition === undefined) throw new Error(`unknown workload ${id}`);
  const copy = { ...definition };
  delete copy.availabilityGuestPath;
  return copy;
}

export function lineCountOfFile(file) {
  const data = fs.readFileSync(file);
  let lines = 0;
  for (let index = 0; index < data.length; index += 1) {
    if (data[index] === 10) lines += 1;
  }
  return lines;
}

function streamSequenceText(count) {
  const lines = [];
  for (let index = 1; index <= count; index += 1) lines.push(String(index));
  return lines.join("\n");
}

export function expectedStdoutFor(id, context = {}) {
  const definition = I1_INTERACTIVE_WORKLOADS[id];
  if (definition === undefined) throw new Error(`unknown workload ${id}`);
  if (definition.expectedStdoutCheck === "stream-sequence") return streamSequenceText(definition.streamCount ?? STREAM_COUNT_DEFAULT);
  if (definition.expectedStdoutCheck === "big-line-count") {
    if (!Number.isSafeInteger(context.bigLines) || context.bigLines < 0) return null;
    return `${String(context.bigLines)} /temp/test/big.txt`;
  }
  if (definition.expectedStdoutCheck === "fixture-token-set" || definition.expectedStdoutCheck === "exit-only") return null;
  return definition.expectedStdout ?? null;
}

/* -------------------------------------------------------------------------- */
/* CLI                                                                        */
/* -------------------------------------------------------------------------- */

export function parseArgs(argv, env = process.env) {
  const valueFlags = new Set([
    "--out",
    "--root",
    "--old-root",
    "--fixture-source",
    "--chrome",
    "--workloads",
    "--variants",
    "--first",
    "--profile",
    "--rounds",
    "--warmup",
    "--scored",
    "--key-delay",
    "--progress-poll",
    "--debug-port",
    "--limit-runs",
    "--generated-at",
    "--nic-bin",
    "--pre-enter-delay",
    "--normal-timeout",
    "--long-timeout",
  ]);
  const envOldRoot = typeof env.ZEROS_I1_OLD_ROOT === "string" && env.ZEROS_I1_OLD_ROOT.length > 0
    ? path.resolve(env.ZEROS_I1_OLD_ROOT)
    : null;
  const envNicBin = typeof env.ZEROS_I1_NIC_BIN === "string" && env.ZEROS_I1_NIC_BIN.length > 0
    ? path.resolve(env.ZEROS_I1_NIC_BIN)
    : null;
  const options = {
    out: null,
    root: repo,
    oldRoot: envOldRoot,
    fixtureSource: null,
    chrome: findChromeExecutable(env),
    workloads: "all",
    variants: null,
    first: "old",
    profile: "single",
    rounds: undefined,
    warmup: undefined,
    scored: undefined,
    keyDelay: 0,
    progressPollMs: PROGRESS_POLL_MS_DEFAULT,
    debugPort: DEBUG_PORT_DEFAULT,
    limitRuns: null,
    generatedAt: undefined,
    nicBin: envNicBin,
    preEnterDelayMs: PRE_ENTER_DELAY_MS_DEFAULT,
    normalTimeoutMs: NORMAL_TIMEOUT_MS_DEFAULT,
    longTimeoutMs: LONG_TIMEOUT_MS_DEFAULT,
    planOnly: false,
    dryRun: false,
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
    if (raw === "--dry-run") {
      options.dryRun = true;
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
    if (flag === "--out") options.out = path.resolve(value);
    else if (flag === "--root") options.root = path.resolve(value);
    else if (flag === "--old-root") options.oldRoot = path.resolve(value);
    else if (flag === "--fixture-source") options.fixtureSource = path.resolve(value);
    else if (flag === "--chrome") options.chrome = path.resolve(value);
    else if (flag === "--workloads") options.workloads = value;
    else if (flag === "--variants") options.variants = value;
    else if (flag === "--first") options.first = value;
    else if (flag === "--profile") options.profile = value;
    else if (flag === "--rounds") options.rounds = Number(value);
    else if (flag === "--warmup") options.warmup = Number(value);
    else if (flag === "--scored") options.scored = Number(value);
    else if (flag === "--key-delay") options.keyDelay = Number(value);
    else if (flag === "--progress-poll") options.progressPollMs = Number(value);
    else if (flag === "--debug-port") options.debugPort = Number(value);
    else if (flag === "--limit-runs") options.limitRuns = Number(value);
    else if (flag === "--generated-at") options.generatedAt = value;
    else if (flag === "--nic-bin") options.nicBin = path.resolve(value);
    else if (flag === "--pre-enter-delay") options.preEnterDelayMs = Number(value);
    else if (flag === "--normal-timeout") options.normalTimeoutMs = Number(value);
    else if (flag === "--long-timeout") options.longTimeoutMs = Number(value);
  }
  if (options.help) return options;
  if (options.out === null) throw new Error("--out=<dir> is required");
  if (!(options.profile in I1_INTERACTIVE_PROFILES)) {
    throw new Error(`--profile must be one of ${Object.keys(I1_INTERACTIVE_PROFILES).join(", ")}`);
  }
  if (options.first !== "old" && options.first !== "new") throw new Error("--first must be old or new");
  const profile = I1_INTERACTIVE_PROFILES[options.profile];
  options.rounds = options.rounds ?? profile.rounds;
  options.warmup = options.warmup ?? profile.warmup;
  options.scored = options.scored ?? profile.scored;
  for (const [name, value, min] of [
    ["--rounds", options.rounds, 1],
    ["--warmup", options.warmup, 0],
    ["--scored", options.scored, 1],
    ["--limit-runs", options.limitRuns, 1],
    ["--progress-poll", options.progressPollMs, 1],
    ["--normal-timeout", options.normalTimeoutMs, 1],
    ["--long-timeout", options.longTimeoutMs, 1],
  ]) {
    if (value === null && name === "--limit-runs") continue;
    if (!Number.isSafeInteger(value) || value < min) throw new Error(`${name} must be an integer >= ${String(min)}`);
  }
  for (const [name, value, min] of [
    ["--key-delay", options.keyDelay, 0],
    ["--pre-enter-delay", options.preEnterDelayMs, 0],
  ]) {
    if (!Number.isFinite(value) || value < min) throw new Error(`${name} must be >= ${String(min)}`);
  }
  if (!Number.isSafeInteger(options.debugPort) || options.debugPort < 1024 || options.debugPort > 65535) {
    throw new Error("--debug-port must be a valid TCP port");
  }
  if ([
    I1_INTERACTIVE_FIXED_PORTS.preview,
    I1_INTERACTIVE_FIXED_PORTS.nas,
    I1_INTERACTIVE_FIXED_PORTS.forbiddenPreview,
    I1_INTERACTIVE_FIXED_PORTS.nic,
    I1_INTERACTIVE_FIXED_PORTS.forbiddenPreview,
  ].includes(options.debugPort)) {
    throw new Error("--debug-port collides with fixed probe ports 5181/8765/8766/5173");
  }
  if (options.generatedAt !== undefined) {
    const parsed = Date.parse(options.generatedAt);
    if (!Number.isFinite(parsed)) throw new Error("--generated-at must be an ISO timestamp");
  }
  if (options.variants !== null) {
    const parsed = options.variants.split(",").map((item) => item.trim()).filter((item) => item.length > 0);
    if (parsed.length === 0 || parsed.some((item) => item !== "old" && item !== "new") || new Set(parsed).size !== parsed.length) {
      throw new Error("--variants must be one or both of old,new (no duplicates)");
    }
    options.variants = parsed;
  } else {
    options.variants = options.oldRoot !== null ? ["old", "new"] : ["new"];
  }
  resolveSelectedWorkloads(options.workloads);
  if (options.planOnly || options.dryRun) return options;
  if (!fs.existsSync(options.root)) throw new Error(`--root does not exist: ${options.root}`);
  if (options.variants.includes("old")) {
    if (options.oldRoot === null) throw new Error("--old-root=<dir> (or ZEROS_I1_OLD_ROOT) is required when old variant is selected");
    if (!fs.existsSync(options.oldRoot)) throw new Error(`--old-root does not exist: ${options.oldRoot}`);
  }
  if (options.chrome === null || !fs.existsSync(options.chrome)) {
    throw new Error("chrome executable not found; pass --chrome=<path> or set ZEROS_I1_CHROME");
  }
  return options;
}

export function usage() {
  return [
    "I1 96 interactive / directory / read / network / explicit-long command probe",
    "Usage: node Toolchain/i1-interactive-probe.mjs --out=<dir> [options]",
    "",
    "Options:",
    "  --out=<dir>             Evidence directory (required)",
    "  --root=<dir>            Current product worktree root (default current worktree)",
    "  --old-root=<dir>        Sealed old root (or ZEROS_I1_OLD_ROOT); enables old/new alternation",
    "  --fixture-source=<dir>  Direct /temp/test fixture directory to copy when a variant lacks it",
    "  --chrome=<path>         Chrome/Edge executable (or ZEROS_I1_CHROME / auto-detect)",
    "  --workloads=<list>      Workload ids, or normal | long | all (default all; optional http not in all)",
    "  --variants=old,new      Variant list (default old,new when old-root set, else new)",
    "  --first=old|new         First variant in alternating old/new rounds (default old)",
    "  --profile=single|hot    single: 1 round/0 warmup/1 scored; hot: 5/5/30",
    "  --rounds=<n>            Override rounds (hot gate min 5)",
    "  --warmup=<n>            Override warmup samples per workload per run",
    "  --scored=<n>            Override scored samples per workload per run (hot gate min 30)",
    "  --key-delay=<ms>        Per-key CDP delay (default 0)",
    "  --pre-enter-delay=<ms>  Pause after typing before Enter (default 120)",
    "  --progress-poll=<ms>    Long-task page output-ring poll interval (default 20)",
    "  --normal-timeout=<ms>   Normal sample timeout override (default 15000)",
    "  --long-timeout=<ms>     Long sample timeout override (default 90000)",
    "  --debug-port=<n>        CDP port (default 9421; must not collide with 5181/8765/8766/5173)",
    "  --nic-bin=<path>        zeros-nic binary for network workloads (or ZEROS_I1_NIC_BIN)",
    "  --limit-runs=<n>        Debug only: limit planned variant runs (incomplete evidence)",
    "  --generated-at=<iso>    Fixed generatedAt timestamp",
    "  --plan-only             Write plan.json only; no fixtures/browser/ports",
    "  --dry-run               Validate options/paths/fixtures/NIC binary; no fixtures/browser/ports",
    "  --help                  Show this help",
    "",
    `Normal workloads: ${I1_INTERACTIVE_NORMAL_IDS.join(", ")}`,
    `Optional: network-http-fetch (only when /app/nethttp/fetch exists in selected roots)`,
    `Long workloads: ${I1_INTERACTIVE_LONG_IDS.join(", ")}`,
    "",
    "Fixed ports 5181 (Vite), 8765 (single NAS) and 5181/8765/5173/8766 guards; 5173 is forbidden.",
    "NIC port 8766 and the local ARP/ICMP/UDP echo peer are started ONLY for network workloads.",
    "Trace is status-only (boot/debug=0) for every run; old/new /boot/debug bytes are restored in finally.",
  ].join("\n");
}

/* -------------------------------------------------------------------------- */
/* statistics and plan                                                        */
/* -------------------------------------------------------------------------- */

export function summarizeSamples(values) {
  if (!Array.isArray(values)) throw new TypeError("values must be an array");
  const numbers = [];
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new TypeError(`values[${String(index)}] must be a finite number`);
    }
    numbers.push(value);
  }
  if (numbers.length === 0) return null;
  const sorted = numbers.slice().sort((left, right) => left - right);
  const rank = (quantile) => {
    const product = quantile * sorted.length;
    const rounded = Math.round(product);
    const value = Math.abs(product - rounded) < 1e-9 ? rounded : Math.ceil(product);
    return sorted[Math.min(sorted.length - 1, Math.max(0, value - 1))];
  };
  let sum = 0;
  for (const value of sorted) sum += value;
  return {
    count: sorted.length,
    min: sorted[0],
    p50: rank(0.5),
    p95: rank(0.95),
    p99: rank(0.99),
    max: sorted[sorted.length - 1],
    mean: sum / sorted.length,
  };
}

export function statsOfSamples(samples, field, options = {}) {
  const requirePositive = options.requirePositive !== false;
  const values = [];
  let validCount = 0;
  let nonOkCount = 0;
  for (const sample of Array.isArray(samples) ? samples : []) {
    if (sample?.status === "ok") {
      const value = sample[field];
      if (typeof value === "number" && Number.isFinite(value) && (!requirePositive || value > 0)) {
        values.push(value);
        validCount += 1;
      }
    } else {
      nonOkCount += 1;
    }
  }
  return {
    field,
    sampleCount: Array.isArray(samples) ? samples.length : 0,
    validCount,
    nonOkCount,
    stats: values.length > 0 ? summarizeSamples(values) : null,
  };
}

export function buildInteractivePlan(options) {
  const selection = resolveSelectedWorkloads(options.workloads ?? "all");
  const variants = Array.isArray(options.variants) && options.variants.length > 0
    ? options.variants
    : ["new"];
  for (const variant of variants) {
    if (variant !== "old" && variant !== "new") throw new Error(`invalid variant ${JSON.stringify(variant)}`);
  }
  if (new Set(variants).size !== variants.length) throw new Error("duplicate variants");
  const rounds = options.rounds ?? 1;
  const warmup = options.warmup ?? 0;
  const scored = options.scored ?? 1;
  if (!Number.isSafeInteger(rounds) || rounds < 1) throw new Error("rounds must be a positive integer");
  if (!Number.isSafeInteger(warmup) || warmup < 0) throw new Error("warmup must be a non-negative integer");
  if (!Number.isSafeInteger(scored) || scored < 1) throw new Error("scored must be a positive integer");
  let first = options.first ?? "old";
  if (first !== "old" && first !== "new") throw new Error("first must be old or new");
  let order;
  if (variants.length === 2) {
    if (!variants.includes(first)) first = variants[0];
    const second = first === "old" ? "new" : "old";
    order = [first, second];
  } else {
    order = [variants[0]];
    first = variants[0];
  }
  const network = selection.some((id) => I1_INTERACTIVE_WORKLOADS[id].network === true);
  const peer = selection.some((id) => I1_INTERACTIVE_WORKLOADS[id].requiresPeer === true);
  const long = selection.some((id) => I1_INTERACTIVE_WORKLOADS[id].long === true);
  const runs = [];
  for (let round = 1; round <= rounds; round += 1) {
    for (const variant of order) {
      runs.push({
        position: runs.length,
        round,
        variant,
        label: `round-${String(round).padStart(2, "0")}-${variant}`,
        warmup,
        scored,
        workloads: selection.slice(),
      });
    }
  }
  return {
    schema: I1_INTERACTIVE_PLAN_SCHEMA,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    selection,
    selectionSpec: options.workloads ?? "all",
    profile: options.profile ?? "single",
    variants,
    first,
    order,
    rounds,
    warmup,
    scored,
    totalPlannedSamples: runs.length * selection.length * (warmup + scored) + runs.length * selection.length,
    runs,
    gates: {
      normalMaxMs: I1_INTERACTIVE_GATES.normalMaxMs,
      hotRoundsMin: I1_INTERACTIVE_GATES.hotRoundsMin,
      warmupPerRoundMin: I1_INTERACTIVE_GATES.warmupPerRoundMin,
      scoredPerRoundMin: I1_INTERACTIVE_GATES.scoredPerRoundMin,
      hotProfileSatisfied: options.profile === "hot" && rounds >= I1_INTERACTIVE_GATES.hotRoundsMin
        && warmup >= I1_INTERACTIVE_GATES.warmupPerRoundMin
        && scored >= I1_INTERACTIVE_GATES.scoredPerRoundMin,
    },
    fixedPorts: { ...I1_INTERACTIVE_FIXED_PORTS },
    network: {
      needed: network,
      peerNeeded: peer,
      nicAddress: `127.0.0.1:${String(I1_INTERACTIVE_FIXED_PORTS.nic)}`,
      nicUrl: I1_INTERACTIVE_NIC_URL,
      nic2Url: I1_INTERACTIVE_NIC2_URL,
      wire: "virtual",
      note: "NIC server and local echo peer are started only when at least one selected workload needs the NIC.",
    },
    long: {
      needed: long,
      note: "PerfProbe is attached only when a long workload is selected; old release timeline unsupported and recorded null.",
    },
    workloads: Object.fromEntries(selection.map((id) => [id, publicWorkloadMetadata(id)])),
  };
}

/* -------------------------------------------------------------------------- */
/* fixture handling and filesystem helpers                                    */
/* -------------------------------------------------------------------------- */

function variantPaths(root) {
  const nasRoot = path.join(root, "ZerOS-PRO", "Hardware", "Nas", "Root");
  return {
    root,
    nasServer: path.join(root, "ZerOS-PRO", "Hardware", "Nas", "Server", "serve.mjs"),
    nasRoot,
    tempRoot: path.join(nasRoot, "temp"),
    tmpRoot: path.join(nasRoot, "tmp"),
    fixtureDir: path.join(nasRoot, "temp", "test"),
    viteCli: path.join(root, "Toolchain", "node_modules", "vite", "bin", "vite.js"),
    debugFlag: path.join(nasRoot, "boot", "debug"),
    displayFlag: path.join(nasRoot, "boot", "display"),
    kernel: path.join(nasRoot, "kernel", "start"),
    osSh: path.join(nasRoot, "os", "sh"),
  };
}

function hostPathForGuest(root, guestPath) {
  const normalized = path.posix.normalize(String(guestPath));
  if (!normalized.startsWith("/")) throw new Error(`guest path must be absolute: ${guestPath}`);
  if (normalized.includes("..")) throw new Error(`guest path escapes root: ${guestPath}`);
  const relative = normalized.slice(1).split("/").filter((part) => part.length > 0);
  return path.join(root, "ZerOS-PRO", "Hardware", "Nas", "Root", ...relative);
}

function fileInfo(file) {
  if (!fs.existsSync(file)) return null;
  const data = fs.readFileSync(file);
  return { path: file, bytes: data.length, sha256: sha256(data) };
}

function flagInfo(file) {
  if (!fs.existsSync(file)) return null;
  const data = fs.readFileSync(file);
  return { path: file, bytes: data.length, hex: data.toString("hex"), values: [...data] };
}

function readFlagBytes(file) {
  return fs.existsSync(file) ? fs.readFileSync(file) : null;
}

function restoreFlagBytes(file, bytes) {
  if (bytes === null) {
    fs.rmSync(file, { force: true });
    return !fs.existsSync(file);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  return Buffer.compare(fs.readFileSync(file), bytes) === 0;
}

function fixtureManifest(dir) {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`fixture directory not found: ${dir}`);
  const names = fs.readdirSync(dir).sort();
  for (const required of ["small.txt", "big.txt"]) {
    if (!names.includes(required)) throw new Error(`fixture directory missing required file ${required}: ${dir}`);
  }
  const smallFile = path.join(dir, "small.txt");
  const bigFile = path.join(dir, "big.txt");
  const smallBytes = fs.readFileSync(smallFile);
  const bigBytes = fs.readFileSync(bigFile);
  return {
    names,
    small: { bytes: smallBytes.length, sha256: sha(smallBytes) },
    big: { bytes: bigBytes.length, sha256: sha(bigBytes) },
    bigLines: (() => {
      let count = 0;
      for (let index = 0; index < bigBytes.length; index += 1) if (bigBytes[index] === 10) count += 1;
      return count;
    })(),
  };
}

function sha(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function fixtureKey(manifest) {
  return JSON.stringify({
    names: manifest.names,
    small: manifest.small,
    big: manifest.big,
  });
}

function prepareFixtures(options, selectedRoots) {
  const roots = selectedRoots.slice();
  const destinations = roots.map((root) => variantPaths(root).fixtureDir);
  const oldFixture = options.oldRoot !== null ? variantPaths(options.oldRoot).fixtureDir : null;
  const source = options.fixtureSource
    ?? (oldFixture !== null && fs.existsSync(oldFixture) ? oldFixture : destinations[0]);
  if (!fs.existsSync(source)) {
    throw new Error(`fixture source directory not found: ${source}; pass --fixture-source=<dir>`);
  }
  const sourceManifest = fixtureManifest(source);
  const created = [];
  for (const destination of destinations) {
    if (path.resolve(destination).toLowerCase() === path.resolve(source).toLowerCase()) continue;
    if (fs.existsSync(destination)) {
      const existing = fixtureManifest(destination);
      if (fixtureKey(existing) !== fixtureKey(sourceManifest)) {
        throw new Error(`existing fixture directory ${destination} does not match source ${source}; refusing to overwrite`);
      }
      continue;
    }
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.cpSync(source, destination, { recursive: true });
    created.push(destination);
    const copied = fixtureManifest(destination);
    if (fixtureKey(copied) !== fixtureKey(sourceManifest)) {
      throw new Error(`fixture copy verification mismatch: ${destination}`);
    }
  }
  return {
    source,
    destinations,
    manifest: sourceManifest,
    created,
  };
}

function cleanupFixtures(fixtureState) {
  if (fixtureState === null || fixtureState === undefined) return true;
  for (const destination of fixtureState.created ?? []) {
    fs.rmSync(destination, { recursive: true, force: true });
  }
  return (fixtureState.created ?? []).every((destination) => !fs.existsSync(destination));
}

function verifyFixturesAfter(fixtureState) {
  if (fixtureState === null || fixtureState === undefined) {
    return { applicable: false, sourceUnchanged: true, destinationsOk: true, ok: true };
  }
  let sourceUnchanged = false;
  let sourceAfter = null;
  try {
    if (fs.existsSync(fixtureState.source)) {
      sourceAfter = fixtureManifest(fixtureState.source);
      sourceUnchanged = fixtureKey(sourceAfter) === fixtureKey(fixtureState.manifest);
    }
  } catch {
    sourceUnchanged = false;
  }
  const destinationChecks = [];
  for (const destination of fixtureState.destinations ?? []) {
    const created = (fixtureState.created ?? []).includes(destination);
    if (created) {
      destinationChecks.push({ destination, created: true, removed: !fs.existsSync(destination), ok: !fs.existsSync(destination) });
    } else if (!fs.existsSync(destination)) {
      destinationChecks.push({ destination, created: false, exists: false, ok: false });
    } else {
      let same = false;
      try {
        same = fixtureKey(fixtureManifest(destination)) === fixtureKey(fixtureState.manifest);
      } catch {
        same = false;
      }
      destinationChecks.push({ destination, created: false, exists: true, unchanged: same, ok: same });
    }
  }
  const destinationsOk = destinationChecks.every((item) => item.ok === true);
  return {
    applicable: true,
    sourceUnchanged,
    sourceAfter,
    destinationChecks,
    destinationsOk,
    ok: sourceUnchanged && destinationsOk,
  };
}

function listRelativeFiles(dir, prefix = "") {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
    const full = path.join(dir, ...rel.split("/"));
    if (entry.isDirectory()) out.push(...listRelativeFiles(full, rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out.sort();
}

export function writeSha256Sums(dir) {
  const files = listRelativeFiles(dir).filter((rel) => rel !== "SHA256SUMS");
  const lines = [];
  for (const rel of files) {
    const full = path.join(dir, ...rel.split("/"));
    const data = fs.readFileSync(full);
    if (data.includes(0)) throw new Error(`evidence file contains NUL: ${rel}`);
    lines.push(`${sha256(data)}  ${rel}`);
  }
  fs.writeFileSync(path.join(dir, "SHA256SUMS"), `${lines.join("\n")}\n`, "utf8");
  return files;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}
`, "utf8");
}

function writeText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, cleanText(text), "utf8");
}

/* -------------------------------------------------------------------------- */
/* host environment / provenance                                              */
/* -------------------------------------------------------------------------- */

function powershellText(script) {
  const result = spawnSync("powershell", ["-NoProfile", "-Command", script], {
    encoding: "utf8",
    timeout: 20000,
    windowsHide: true,
  });
  return cleanText(result.stdout ?? "").trim();
}

function detectHostInfo(chromePath) {
  let chromeVersion = null;
  try {
    const out = powershellText(`(Get-Item -LiteralPath ${JSON.stringify(chromePath)}).VersionInfo.ProductVersion`);
    if (out.length > 0) chromeVersion = out.split(/\r?\n/)[0].trim();
  } catch {
    /* ignore */
  }
  let gpu = [];
  let cpuModel = null;
  let logicalCpus = os.cpus().length;
  let powerSchemeGuid = null;
  try {
    const raw = powershellText(
      "Get-CimInstance Win32_VideoController | Select-Object Name,CurrentHorizontalResolution,CurrentVerticalResolution,CurrentRefreshRate,DriverVersion | ConvertTo-Json -Depth 3 -Compress",
    );
    if (raw.length > 0) gpu = JSON.parse(raw);
    if (!Array.isArray(gpu)) gpu = gpu ? [gpu] : [];
  } catch {
    gpu = [];
  }
  try {
    const raw = powershellText("Get-CimInstance Win32_Processor | Select-Object -First 1 Name,NumberOfLogicalProcessors | ConvertTo-Json -Compress");
    if (raw.length > 0) {
      const info = JSON.parse(raw);
      if (typeof info.Name === "string") cpuModel = info.Name.trim();
      if (Number.isFinite(info.NumberOfLogicalProcessors)) logicalCpus = info.NumberOfLogicalProcessors;
    }
  } catch {
    /* ignore */
  }
  try {
    const raw = powershellText("powercfg /getactivescheme");
    const match = raw.match(/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/);
    if (match) powerSchemeGuid = match[0];
  } catch {
    /* ignore */
  }
  return {
    host: os.hostname(),
    platform: os.platform(),
    release: os.release(),
    arch: os.arch(),
    nodeVersion: process.version,
    cpuModel,
    logicalCpus,
    totalMemBytes: os.totalmem(),
    freeMemBytes: os.freemem(),
    gpu: gpu.map((item) => ({
      name: String(item?.Name ?? ""),
      currentWidth: item?.CurrentHorizontalResolution ?? null,
      currentHeight: item?.CurrentVerticalResolution ?? null,
      currentRefreshRate: item?.CurrentRefreshRate ?? null,
      driverVersion: String(item?.DriverVersion ?? ""),
    })),
    powerSchemeGuid,
    chromePath,
    chromeVersion,
  };
}

function gitValue(root, args) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8", timeout: 15000, windowsHide: true });
  if (result.status !== 0) return null;
  return cleanText(result.stdout).trim();
}

function kernelInfo(root) {
  const file = variantPaths(root).kernel;
  if (!fs.existsSync(file)) return null;
  const data = fs.readFileSync(file);
  let format = "unknown";
  if (data.length >= 4) {
    const magic = data.subarray(0, 4).toString("latin1");
    if (magic === "ZBIN") format = "ZBIN";
    else if (magic.startsWith("ZNB")) format = magic;
    else if (magic === "ZPB1") format = "ZPB1";
  }
  return { path: file, bytes: data.length, sha256: sha256(data), format };
}

function rootProvenance(root) {
  if (root === null || root === undefined) return null;
  const paths = variantPaths(root);
  const status = gitValue(root, ["status", "--porcelain"]);
  const versionFile = path.join(root, "VERSION");
  return {
    path: root,
    exists: fs.existsSync(root),
    gitHead: gitValue(root, ["rev-parse", "HEAD"]),
    dirty: status === null ? null : status.length > 0,
    version: fs.existsSync(versionFile) ? cleanText(fs.readFileSync(versionFile, "utf8")).trim() : null,
    kernel: kernelInfo(root),
    osSh: fileInfo(paths.osSh),
    debugBefore: flagInfo(paths.debugFlag),
    displayBefore: flagInfo(paths.displayFlag),
  };
}

/* -------------------------------------------------------------------------- */
/* process / ports / NIC server + built-in peer                               */
/* -------------------------------------------------------------------------- */

async function isPortOpen(port) {
  return await new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(600);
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

async function waitPortClosed(port, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await isPortOpen(port))) return true;
    await sleep(150);
  }
  return !(await isPortOpen(port));
}

async function waitHttp(url, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1200) });
      if (response.status > 0) return response.status;
    } catch {
      /* retry */
    }
    await sleep(250);
  }
  throw new Error(`timeout waiting for ${url}`);
}

function startLoggedProcess(name, command, args, cwd, logs, processes) {
  const child = spawn(command, args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    env: process.env,
  });
  logs[name] = logs[name] ?? "";
  child.stdout?.on("data", (chunk) => {
    logs[name] += cleanText(chunk.toString());
  });
  child.stderr?.on("data", (chunk) => {
    logs[name] += cleanText(chunk.toString());
  });
  child.on("error", (error) => {
    logs[name] += `\n[spawn error] ${cleanText(error.message)}\n`;
  });
  processes.push({ name, child });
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

function findNicBinary(options) {
  if (typeof options.nicBin === "string" && options.nicBin.length > 0) {
    return fs.existsSync(options.nicBin) ? path.resolve(options.nicBin) : null;
  }
  const exe = process.platform === "win32" ? "zeros-nic.exe" : "zeros-nic";
  const roots = [options.root, options.oldRoot].filter((value) => typeof value === "string" && value.length > 0);
  const candidates = [];
  for (const root of roots) {
    candidates.push(
      path.join(root, "ZerOS-PRO", "Hardware", "Nic", "Server", "target", "x86_64-pc-windows-gnu", "release", exe),
      path.join(root, "ZerOS-PRO", "Hardware", "Nic", "Server", "target", "release", exe),
      path.join(root, "Tools", "nic", exe),
    );
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function createNicPeerState() {
  return {
    mode: "arp-icmp-udp-echo",
    connected: false,
    framesReceived: 0,
    arpRequests: 0,
    arpReplies: 0,
    icmpReplies: 0,
    udpEchoes: 0,
    otherFrames: 0,
    errors: 0,
    lastActivityAt: null,
    peerMac: "20:00:00:00:00:01",
    peerIp: "10.0.0.1",
  };
}

function peerU16(bytes, at) {
  return ((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0);
}

function peerU32(bytes, at) {
  return (((bytes[at] ?? 0) << 24) | ((bytes[at + 1] ?? 0) << 16) | ((bytes[at + 2] ?? 0) << 8) | (bytes[at + 3] ?? 0)) >>> 0;
}

function peerPut16(bytes, at, value) {
  bytes[at] = (value >>> 8) & 255;
  bytes[at + 1] = value & 255;
}

function peerPut32(bytes, at, value) {
  bytes[at] = (value >>> 24) & 255;
  bytes[at + 1] = (value >>> 16) & 255;
  bytes[at + 2] = (value >>> 8) & 255;
  bytes[at + 3] = value & 255;
}

function peerChecksum(bytes, at, length, initial) {
  let sum = initial;
  for (let index = 0; index + 1 < length; index += 2) {
    sum += ((bytes[at + index] ?? 0) << 8) | (bytes[at + index + 1] ?? 0);
    sum = (sum & 0xffff) + (sum >>> 16);
  }
  if (length & 1) sum += (bytes[at + length - 1] ?? 0) << 8;
  while (sum >>> 16) sum = (sum & 0xffff) + (sum >>> 16);
  return (~sum) & 0xffff;
}

function peerEthernet(destination, source, type, payload) {
  const out = new Uint8Array(14 + payload.length);
  out.set(destination, 0);
  out.set(source, 6);
  peerPut16(out, 12, type);
  out.set(payload, 14);
  return out;
}

const PEER_MAC = [0x20, 0, 0, 0, 0, 1];
const PEER_IP = 0x0a000001;
const PEER_GUEST_IP = 0x0a000002;

function peerArpReply(request, guestMac) {
  const out = new Uint8Array(28);
  peerPut16(out, 0, 1);
  peerPut16(out, 2, 0x0800);
  out[4] = 6;
  out[5] = 4;
  peerPut16(out, 6, 2);
  out.set(PEER_MAC, 8);
  peerPut32(out, 14, PEER_IP);
  out.set(guestMac, 18);
  peerPut32(out, 24, PEER_GUEST_IP);
  return peerEthernet(guestMac, PEER_MAC, 0x0806, out);
}

function peerIcmpReply(request, guestMac) {
  const ipAt = 14;
  const ihl = (request[ipAt] & 15) * 4;
  const icmpAt = ipAt + ihl;
  const payloadLength = Math.max(0, ((request[16] << 8) | request[17]) - ihl);
  const out = new Uint8Array(14 + 20 + payloadLength);
  const ip = 14;
  peerPut16(out, ip, 0x4500);
  peerPut16(out, ip + 2, 20 + payloadLength);
  peerPut16(out, ip + 4, peerU16(request, ip + 4));
  peerPut16(out, ip + 6, 0);
  out[ip + 8] = 64;
  out[ip + 9] = 1;
  peerPut32(out, ip + 12, PEER_IP);
  peerPut32(out, ip + 16, peerU32(request, ip + 12));
  peerPut16(out, ip + 10, peerChecksum(out, ip, 20, 0));
  const icmp = ip + 20;
  out[icmp] = 0;
  out[icmp + 1] = 0;
  peerPut16(out, icmp + 2, 0);
  out.set(request.subarray(icmpAt + 4, icmpAt + payloadLength), icmp + 4);
  peerPut16(out, icmp + 2, peerChecksum(out, icmp, payloadLength, 0));
  out.set(guestMac, 0);
  out.set(PEER_MAC, 6);
  peerPut16(out, 12, 0x0800);
  return out;
}

function peerUdpEcho(request, guestMac) {
  const ipAt = 14;
  const ihl = (request[ipAt] & 15) * 4;
  const udpAt = ipAt + ihl;
  const udpLength = peerU16(request, udpAt + 4);
  const payloadLength = Math.max(0, udpLength - 8);
  const out = new Uint8Array(14 + 20 + 8 + payloadLength);
  out.set(guestMac, 0);
  out.set(PEER_MAC, 6);
  peerPut16(out, 12, 0x0800);
  const ip = 14;
  peerPut16(out, ip, 0x4500);
  peerPut16(out, ip + 2, 20 + 8 + payloadLength);
  peerPut16(out, ip + 4, 0);
  peerPut16(out, ip + 6, 0);
  out[ip + 8] = 64;
  out[ip + 9] = 17;
  peerPut32(out, ip + 12, PEER_IP);
  peerPut32(out, ip + 16, peerU32(request, ip + 12));
  peerPut16(out, ip + 10, peerChecksum(out, ip, 20, 0));
  const udp = ip + 20;
  peerPut16(out, udp, peerU16(request, udpAt + 2));
  peerPut16(out, udp + 2, peerU16(request, udpAt));
  peerPut16(out, udp + 4, 8 + payloadLength);
  peerPut16(out, udp + 6, 0);
  out.set(request.subarray(udpAt + 8, udpAt + udpLength), udp + 8);
  return out;
}

export function nicPeerFrameReply(etherFrame, state) {
  const ether = etherFrame;
  if (ether.length < 14) return null;
  const guestMac = Array.from(ether.subarray(6, 12));
  const type = peerU16(ether, 12);
  if (type === 0x0806 && ether.length >= 42) {
    if (peerU16(ether, 20) !== 1 || peerU32(ether, 38) !== PEER_IP) return null;
    state.arpRequests += 1;
    state.arpReplies += 1;
    return peerArpReply(ether, guestMac);
  }
  if (type === 0x0800 && ether.length >= 42) {
    if (ether[23] === 17) {
      if (peerU32(ether, 30) !== PEER_IP) return null;
      const ihl = (ether[14] & 15) * 4;
      if (peerU16(ether, 14 + ihl + 2) !== 7) return null;
      state.udpEchoes += 1;
      return peerUdpEcho(ether, guestMac);
    }
    if (ether[23] === 1 && peerU32(ether, 30) === PEER_IP && ether[34] === 8) {
      state.icmpReplies += 1;
      return peerIcmpReply(ether, guestMac);
    }
  }
  state.otherFrames += 1;
  return null;
}

class VirtualNicPeer {
  constructor(url, state) {
    this.url = url;
    this.state = state;
    this.ws = null;
    this.running = false;
    this.loopPromise = null;
  }

  async connect(timeoutMs = 10000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        this.ws = await new Promise((resolve, reject) => {
          const ws = new WebSocket(this.url);
          ws.binaryType = "arraybuffer";
          const timer = setTimeout(() => {
            try { ws.close(); } catch { /* ignore */ }
            reject(new Error("peer open timeout"));
          }, 2000);
          ws.addEventListener("open", () => {
            clearTimeout(timer);
            resolve(ws);
          }, { once: true });
          ws.addEventListener("error", () => {
            clearTimeout(timer);
            reject(new Error("peer open failed"));
          }, { once: true });
        });
        this.state.connected = true;
        return true;
      } catch {
        this.state.errors += 1;
        await sleep(100);
      }
    }
    return false;
  }

  request(payload, timeoutMs = 3000) {
    return new Promise((resolve, reject) => {
      if (this.ws === null) {
        reject(new Error("peer socket closed"));
        return;
      }
      const timer = setTimeout(() => {
        this.ws?.removeEventListener("message", listener);
        reject(new Error("peer request timeout"));
      }, timeoutMs);
      const listener = (event) => {
        clearTimeout(timer);
        this.ws?.removeEventListener("message", listener);
        const data = event.data;
        if (data instanceof ArrayBuffer) resolve(new Uint8Array(data));
        else if (ArrayBuffer.isView(data)) resolve(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
        else reject(new Error("peer reply is not binary"));
      };
      this.ws.addEventListener("message", listener);
      try {
        this.ws.send(payload);
      } catch (error) {
        clearTimeout(timer);
        this.ws.removeEventListener("message", listener);
        reject(error);
      }
    });
  }

  async runLoop() {
    while (this.running) {
      try {
        const reply = await this.request(Uint8Array.of(2));
        if (reply[0] === 0 && reply.length > 1) {
          this.state.framesReceived += 1;
          const frame = reply.subarray(1);
          const outbound = nicPeerFrameReply(frame, this.state);
          if (outbound !== null) {
            const send = await this.request(new Uint8Array([1, ...outbound]));
            if (send[0] !== 0) this.state.errors += 1;
            this.state.lastActivityAt = new Date().toISOString();
          }
        } else if (reply[0] !== 1) {
          this.state.errors += 1;
        }
      } catch {
        if (!this.running) break;
        this.state.errors += 1;
      }
      await sleep(5);
    }
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.loopPromise = this.runLoop();
  }

  async close() {
    this.running = false;
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
    try {
      await Promise.race([this.loopPromise, sleep(500)]);
    } catch {
      /* ignore */
    }
    this.state.connected = false;
  }

  snapshot() {
    return { ...this.state };
  }
}

async function startNicStack(options, logs, processes) {
  const nicBin = findNicBinary(options);
  if (nicBin === null) {
    throw new Error("network workload selected but zeros-nic binary not found; pass --nic-bin=<path> or set ZEROS_I1_NIC_BIN");
  }
  if (await isPortOpen(I1_INTERACTIVE_FIXED_PORTS.nic)) {
    throw new Error(`NIC port ${String(I1_INTERACTIVE_FIXED_PORTS.nic)} is already in use`);
  }
  const child = startLoggedProcess(
    "nic",
    nicBin,
    ["--addr", `127.0.0.1:${String(I1_INTERACTIVE_FIXED_PORTS.nic)}`, "--wire", "virtual"],
    options.root,
    logs,
    processes,
  );
  const deadline = Date.now() + 12000;
  let open = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    if (await isPortOpen(I1_INTERACTIVE_FIXED_PORTS.nic)) {
      open = true;
      break;
    }
    await sleep(100);
  }
  if (!open) throw new Error(`timeout waiting for zeros-nic on port ${String(I1_INTERACTIVE_FIXED_PORTS.nic)}: ${logs.nic}`);
  const peerState = createNicPeerState();
  const peer = new VirtualNicPeer(I1_INTERACTIVE_NIC_URL, peerState);
  const connected = await peer.connect(8000);
  if (!connected) {
    peerState.errors += 1;
    throw new Error("timeout connecting local NIC echo peer to fixed NIC server");
  }
  peer.start();
  return {
    started: true,
    bin: nicBin,
    address: `127.0.0.1:${String(I1_INTERACTIVE_FIXED_PORTS.nic)}`,
    wire: "virtual",
    pid: child.pid ?? null,
    peer,
    peerState,
    logName: "nic",
  };
}

async function stopNicStack(nic) {
  if (nic === null || nic === undefined) return true;
  try {
    await nic.peer?.close();
  } catch {
    /* ignore */
  }
  return true;
}

/* -------------------------------------------------------------------------- */
/* CDP and page hook                                                          */
/* -------------------------------------------------------------------------- */

class CdpSession {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
    ws.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(JSON.stringify(message.error)));
        else resolve(message.result);
      } else if (message.method) {
        this.events.push(message);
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
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "Runtime.evaluate failed";
      throw new Error(String(detail));
    }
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
  const raw = String.raw`(async () => {
    if (globalThis.__i1Interactive) {
      try { await globalThis.__i1Interactive.detach(); } catch (_) {}
    }
    const urls = performance.getEntriesByType('resource').map((entry) => entry.name);
    const traceUrl = urls.find((url) => url.includes('/Diagnostics/Host/TracePage.ts'));
    const boardUrl = urls.find((url) => url.includes('/Motherboard/Bootstrap/Motherboard.ts'));
    if (!traceUrl || !boardUrl) throw new Error('missing page modules');
    const perfUrl = urls.find((url) => url.includes('/Diagnostics/Host/PerfProbePage.ts'))
      || new URL('PerfProbePage.ts', traceUrl).href;
    const traceMod = await import(traceUrl);
    const boardMod = await import(boardUrl);
    const traceStatus = traceMod.ZerOS.Hardware.Diagnostics.traceStatus;
    const page = boardMod.ZerOS.Hardware.Motherboard.Motherboard;
    const ScratchBaseBits = __SCRATCH_BASE_BITS__;
    const CapOut = __CAP_OUT__;
    const ErrCountBits = __ERR_COUNT_BITS__;
    const ErrRingBits = __ERR_RING_BITS__;
    const CapErr = __CAP_ERR__;
    let perfApi = null;
    let perfTimer = null;
    let perfAttached = false;
    let perfReason = null;

    function nowMicros() {
      if (!perfAttached || perfApi === null || typeof perfApi.perfNowMicros !== 'function') return null;
      try { return perfApi.perfNowMicros(); } catch (_) { return null; }
    }

    async function readWord(bitAddress) {
      const bytes = await page.ReadKernel(bitAddress, 8);
      let value = 0n;
      for (let index = 0; index < bytes.length && index < 8; index += 1) {
        value |= BigInt(bytes[index] ?? 0) << BigInt(index * 8);
      }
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
        .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')
        .replace(/\u001b./g, '')
        .replace(/\r/g, '')
        .replace(/\u0000/g, '');
    }

    function visibleText(bytes, command) {
      let text = plainText(bytes);
      if (text.startsWith(command)) text = text.slice(command.length);
      if (text.startsWith('\n')) text = text.slice(1);
      const prompt = text.lastIndexOf('\u250c\u2500\u2500(');
      if (prompt >= 0) text = text.slice(0, prompt);
      const line = text.lastIndexOf('\n');
      const tail = line >= 0 ? text.slice(line + 1) : text;
      if (/^\(.*\)\[.*\]#\s*$/.test(tail)) text = line >= 0 ? text.slice(0, line) : '';
      return text.replace(/\n$/, '');
    }

    async function loadPerfProbeApi() {
      try {
        const mod = await import(perfUrl);
        perfApi = mod && mod.ZerOS && mod.ZerOS.Hardware && mod.ZerOS.Hardware.Diagnostics
          ? mod.ZerOS.Hardware.Diagnostics
          : null;
      } catch (error) {
        perfApi = null;
        perfReason = 'import failed: ' + String(error && error.message || error);
      }
      return perfApi;
    }

    const probe = {
      installedAt: performance.now(),
      errors: [],
      armed: false,
      generation: 0,
      beforePrompts: 0,
      enter: null,
      waitPrompt: null,
      progress: [],
      trackProgress: false,
      progressPollMs: 20,
      keyListener: null,
    };

    probe.attachPerfProbe = async (options) => {
      await loadPerfProbeApi();
      const capabilities = {
        openPerfProbePage: !!perfApi && typeof perfApi.openPerfProbePage === 'function',
        servicePerfProbeCalibration: !!perfApi && typeof perfApi.servicePerfProbeCalibration === 'function',
        perfProbeSnapshot: !!perfApi && typeof perfApi.perfProbeSnapshot === 'function',
        clearPerfProbe: !!perfApi && typeof perfApi.clearPerfProbe === 'function',
        perfNowMicros: !!perfApi && typeof perfApi.perfNowMicros === 'function',
        boardPerfProbe: typeof page.PerfProbe === 'function',
      };
      const required = ['openPerfProbePage', 'servicePerfProbeCalibration', 'perfProbeSnapshot', 'clearPerfProbe', 'perfNowMicros', 'boardPerfProbe'];
      const supported = required.every((key) => capabilities[key] === true);
      if (!supported) {
        perfReason = 'PerfProbe lacks trace-independent command timeline API (expected for sealed old release)';
        return { attached: false, reason: perfReason, capabilities, trace: traceStatus() };
      }
      try {
        const capacity = options && Number.isFinite(options.capacity) ? Math.trunc(options.capacity) : 4096;
        const buffer = perfApi.openPerfProbePage(0, { capacity });
        page.PerfProbe(buffer);
        perfAttached = true;
        if (perfTimer === null) {
          perfTimer = setInterval(() => {
            try { perfApi.servicePerfProbeCalibration(); } catch (_) {}
          }, 4);
        }
        return {
          attached: true,
          capacity: typeof perfApi.perfProbeCapacity === 'function' ? perfApi.perfProbeCapacity() : capacity,
          pageBytes: buffer.byteLength,
          capabilities,
          trace: traceStatus(),
        };
      } catch (error) {
        perfAttached = false;
        perfReason = 'attach failed: ' + String(error && error.message || error);
        return { attached: false, reason: perfReason, capabilities, trace: traceStatus() };
      }
    };

    probe.stopPerfCalibration = () => {
      if (perfTimer !== null) {
        clearInterval(perfTimer);
        perfTimer = null;
      }
      return true;
    };

    probe.perfClear = () => {
      if (!perfAttached || perfApi === null) return { cleared: false, reason: perfReason };
      perfApi.clearPerfProbe();
      return { cleared: true };
    };

    const keepKinds = new Set([11, 12, 13, 15, 16, 17, 18, 19, 20, 21, 22, 35, 36, 37, 38, 39]);
    const keepSvcIds = new Set([4, 5, 6, 21, 28, 78, 79]);

    probe.perfSnapshot = (options) => {
      if (!perfAttached || perfApi === null) {
        return { available: false, reason: perfReason, trace: traceStatus() };
      }
      const limit = options && Number.isFinite(options.limit) ? Math.trunc(options.limit) : 16384;
      const snap = perfApi.perfProbeSnapshot(limit);
      const entries = Array.isArray(snap.Entries) ? snap.Entries : [];
      const filtered = [];
      for (const entry of entries) {
        if (!keepKinds.has(entry.Kind)) continue;
        if (entry.Kind === 16 || entry.Kind === 17) {
          const service = Number(entry.Id) & 0xffff;
          if (!keepSvcIds.has(service)) continue;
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
    };

    probe.traceStatus = () => traceStatus();

    probe.startKeyHook = () => {
      if (probe.keyListener !== null) return true;
      probe.keyListener = (event) => {
        if (!probe.armed || event.key !== 'Enter' || event.repeat || probe.enter !== null) return;
        probe.enter = {
          at: performance.now(),
          perfMicros: nowMicros(),
          ts: Number.isFinite(event.timeStamp) ? event.timeStamp : null,
        };
      };
      window.addEventListener('keydown', probe.keyListener, true);
      return true;
    };

    probe.snapshotCounts = async () => {
      return {
        out: String(await readWord(ScratchBaseBits)),
        err: String(await readWord(ErrCountBits)),
      };
    };

    probe.readResult = async (beforeOut, beforeErr, command) => {
      let out = await readWord(ScratchBaseBits);
      let err = await readWord(ErrCountBits);
      for (let turn = 0; turn < 12; turn += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        const nextOut = await readWord(ScratchBaseBits);
        const nextErr = await readWord(ErrCountBits);
        if (nextOut === out && nextErr === err) break;
        out = nextOut;
        err = nextErr;
      }
      const beforeOutValue = BigInt(beforeOut);
      const beforeErrValue = BigInt(beforeErr);
      const outDelta = out >= beforeOutValue ? out - beforeOutValue : null;
      const errDelta = err >= beforeErrValue ? err - beforeErrValue : null;
      const outBytes = await readCapture(ScratchBaseBits + 64, CapOut, beforeOutValue, out);
      const errBytes = await readCapture(ErrRingBits, CapErr, beforeErrValue, err);
      return {
        stdout: visibleText(outBytes, command),
        stderr: plainText(errBytes),
        outCount: String(out),
        errCount: String(err),
        outDelta: outDelta === null ? null : String(outDelta),
        errDelta: errDelta === null ? null : String(errDelta),
        outTruncated: outDelta !== null && outDelta > BigInt(CapOut),
        errTruncated: errDelta !== null && errDelta > BigInt(CapErr),
        outCapturedBytes: outBytes.length,
        errCapturedBytes: errBytes.length,
        status: traceStatus(),
      };
    };

    probe.prepareTiming = (options) => {
      const trackProgress = options && options.trackProgress === true;
      const pollMs = options && Number.isFinite(options.pollMs) ? Math.max(1, Math.trunc(options.pollMs)) : 20;
      probe.generation += 1;
      const token = probe.generation;
      probe.beforePrompts = traceStatus().Prompts;
      probe.enter = null;
      probe.waitPrompt = null;
      probe.progress = [];
      probe.trackProgress = trackProgress;
      probe.progressPollMs = pollMs;
      probe.armed = true;
      probe.startKeyHook();

      if (trackProgress) {
        (async () => {
          while (probe.generation === token && probe.waitPrompt === null) {
            let out = null;
            let err = null;
            try {
              out = String(await readWord(ScratchBaseBits));
              err = String(await readWord(ErrCountBits));
            } catch (error) {
              probe.errors.push('progress read: ' + String(error && error.message || error));
            }
            if (probe.generation !== token || probe.waitPrompt !== null) break;
            probe.progress.push({ at: performance.now(), perfMicros: nowMicros(), out, err });
            await new Promise((resolve) => setTimeout(resolve, pollMs));
          }
        })();
      }

      (async () => {
        while (probe.generation === token) {
          let status = null;
          try { status = traceStatus(); } catch (error) {
            probe.errors.push('traceStatus: ' + String(error && error.message || error));
          }
          if (status !== null && status.Prompts > probe.beforePrompts) {
            const at = performance.now();
            const perfMicros = nowMicros();
            probe.armed = false;
            probe.waitPrompt = {
              at,
              perfMicros,
              prompts: status.Prompts,
              status: status.Status,
              trace: status,
            };
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
      })();
      return { armed: true, beforePrompts: probe.beforePrompts, trackProgress, pollMs };
    };

    probe.cancelTiming = () => {
      probe.generation += 1;
      probe.armed = false;
      return true;
    };

    probe.waiting = () => ({
      armed: probe.armed,
      enter: probe.enter,
      waitPrompt: probe.waitPrompt,
      progress: probe.progress,
    });

    probe.enterState = () => probe.enter;
    probe.waitPromptState = () => probe.waitPrompt;
    probe.progressState = () => probe.progress;

    probe.detach = async () => {
      probe.generation += 1;
      probe.armed = false;
      if (probe.keyListener !== null) {
        try { window.removeEventListener('keydown', probe.keyListener, true); } catch (_) {}
        probe.keyListener = null;
      }
      if (perfTimer !== null) {
        clearInterval(perfTimer);
        perfTimer = null;
      }
      try { if (perfAttached && typeof page.PerfProbe === 'function') page.PerfProbe(null); } catch (_) {}
      try { if (perfAttached && perfApi && typeof perfApi.closePerfProbePage === 'function') perfApi.closePerfProbePage(); } catch (_) {}
      perfAttached = false;
      return true;
    };

    globalThis.__i1Interactive = probe;
    probe.startKeyHook();
    return {
      ok: true,
      trace: traceStatus(),
      canvas: (() => {
        const canvas = document.querySelector('canvas');
        return canvas ? { width: canvas.width, height: canvas.height } : null;
      })(),
    };
  })()`;
  return raw
    .replaceAll("__SCRATCH_BASE_BITS__", String(I1_INTERACTIVE_CAPTURE.scratchBaseBits))
    .replaceAll("__CAP_OUT__", String(I1_INTERACTIVE_CAPTURE.capOut))
    .replaceAll("__ERR_COUNT_BITS__", String(I1_INTERACTIVE_CAPTURE.errCountBits))
    .replaceAll("__ERR_RING_BITS__", String(I1_INTERACTIVE_CAPTURE.errRingBits))
    .replaceAll("__CAP_ERR__", String(I1_INTERACTIVE_CAPTURE.capErr));
}

function consoleErrorsFrom(events) {
  const errors = [];
  for (const event of events) {
    if (event.method === "Runtime.exceptionThrown") {
      errors.push({
        source: "exception",
        text: cleanText(event.params?.exceptionDetails?.exception?.description ?? event.params?.exceptionDetails?.text ?? "unknown"),
        ignored: false,
      });
    } else if (event.method === "Log.entryAdded" && event.params?.entry?.level === "error") {
      const entry = event.params.entry;
      const text = cleanText(entry.text ?? "");
      const url = cleanText(entry.url ?? "");
      if (entry.source === "network" && /127\.0\.0\.1:8773\/session/.test(text)) {
        errors.push({ source: "optional-shell-bridge", text, url, ignored: true });
      } else {
        errors.push({ source: entry.source ?? "log", text, url, ignored: false });
      }
    }
  }
  return errors;
}

/* -------------------------------------------------------------------------- */
/* long-task timeline derivation                                              */
/* -------------------------------------------------------------------------- */

function markByKind(entries, kindName, kindNumber, predicate = null) {
  for (const entry of entries) {
    if (entry.KindName === kindName || entry.Kind === kindNumber) {
      if (predicate === null || predicate(entry)) return entry;
    }
  }
  return null;
}

function lastMarkByKind(entries, kindName, kindNumber, predicate = null) {
  let found = null;
  for (const entry of entries) {
    if (entry.KindName === kindName || entry.Kind === kindNumber) {
      if (predicate === null || predicate(entry)) found = entry;
    }
  }
  return found;
}

export function deriveLongMetrics(input) {
  const definition = input.definition ?? {};
  const enter = input.enter ?? null;
  const prompt = input.prompt ?? null;
  const rawEntries = Array.isArray(input.timelineEntries) ? input.timelineEntries.slice() : [];
  const entries = rawEntries
    .filter((entry) => entry !== null && typeof entry === "object")
    .sort((left, right) => (Number(left.At) - Number(right.At)) || (Number(left.Seq ?? 0) - Number(right.Seq ?? 0)));
  const perfAttached = input.perfAttached === true;
  const enterPerf = enter && Number.isFinite(enter.perfMicros) ? Number(enter.perfMicros) : null;
  const canUsePerf = perfAttached && enterPerf !== null && entries.length > 0;
  const commandStart = markByKind(entries, "command-start", 11);
  const commandStartAt = commandStart !== null && Number.isFinite(commandStart.At) ? Number(commandStart.At) : null;
  const afterStart = commandStartAt === null
    ? entries
    : entries.filter((entry) => Number(entry.At) >= commandStartAt - 1000);
  const promptMark = markByKind(afterStart, "prompt", 21);
  const promptMarkAt = promptMark !== null && Number.isFinite(promptMark.At) ? Number(promptMark.At) : null;
  const beforePrompt = promptMarkAt === null
    ? afterStart
    : afterStart.filter((entry) => Number(entry.At) <= promptMarkAt + 1000);
  const spawnMark = markByKind(afterStart, "spawn", 13);
  const firstOutputMark = markByKind(beforePrompt, "first-output", 35);
  const operationCompleteMark = lastMarkByKind(beforePrompt, "operation-complete", 36);
  const flushMark = lastMarkByKind(beforePrompt, "flush", 37);
  const reapMark = lastMarkByKind(beforePrompt, "reap", 38);
  const promptPresentMark = markByKind(
    entries,
    "prompt-present",
    39,
    (entry) => promptMarkAt === null || Number(entry.At) >= promptMarkAt - 1000,
  );

  const relToEnterMs = (mark) => {
    if (!canUsePerf || mark === null || enterPerf === null) return null;
    const at = Number(mark.At);
    if (!Number.isFinite(at)) return null;
    const delta = (at - enterPerf) / 1000;
    return Number.isFinite(delta) && delta >= 0 ? delta : null;
  };

  const promptStatusMs = enter && prompt
    && Number.isFinite(enter.at) && Number.isFinite(prompt.at)
    ? prompt.at - enter.at
    : null;

  const commandStartMs = relToEnterMs(commandStart);
  const spawnMs = relToEnterMs(spawnMark);
  let firstPerfOutputMs = relToEnterMs(firstOutputMark);
  /* The shell writes its next prompt through service 8 just before service 35
     emits Prompt.  That prompt paint can also set FirstOutput when the command
     itself produced no output (e.g. sleep), after the child exit/operation
     complete mark.  Never treat a post-completion console write as command
     output. */
  if (firstOutputMark !== null && operationCompleteMark !== null
    && Number(firstOutputMark.At) >= Number(operationCompleteMark.At)) {
    firstPerfOutputMs = null;
  }
  const operationCompleteMs = relToEnterMs(operationCompleteMark);
  const flushMs = relToEnterMs(flushMark);
  const reapMs = relToEnterMs(reapMark);
  const promptMarkMs = relToEnterMs(promptMark);
  const promptPresentMs = relToEnterMs(promptPresentMark);

  let beforeOut = null;
  try {
    beforeOut = BigInt(String(input.beforeOut ?? "0"));
  } catch {
    beforeOut = null;
  }
  const progressRaw = [];
  if (Array.isArray(input.progressSamples) && enter && Number.isFinite(enter.at)) {
    for (const item of input.progressSamples) {
      if (item === null || typeof item !== "object" || !Number.isFinite(item.at)) continue;
      if (item.at < enter.at) continue;
      /* The shell writes its next prompt into the console capture ring just
         before service 21 increments Prompts.  Exclude the final 10 ms window
         so prompt glyph bytes can never be mistaken for command output
         progress (especially on the old side without a PerfProbe timeline). */
      if (prompt && Number.isFinite(prompt.at) && item.at >= prompt.at - 10) continue;
      let delta = null;
      if (beforeOut !== null && item.out !== null && item.out !== undefined) {
        try {
          const current = BigInt(String(item.out));
          const rawDelta = current - beforeOut;
          if (rawDelta >= 0n && rawDelta <= BigInt(Number.MAX_SAFE_INTEGER)) delta = Number(rawDelta);
        } catch {
          delta = null;
        }
      }
      progressRaw.push({
        at: item.at,
        perfMicros: Number.isFinite(item.perfMicros) ? item.perfMicros : null,
        elapsedMs: item.at - enter.at,
        out: item.out ?? null,
        err: item.err ?? null,
        outputBytesDelta: delta,
      });
    }
  }
  /* 按 Enter 后壳会把换行回显进控制台，输出环计数先 +1；这不是命令结果。
     原始采样仍完整保留在 progressRaw，首输出/进度只认大于 1 字节的增量。 */
  const positiveProgress = progressRaw.filter((item) => item.outputBytesDelta !== null && item.outputBytesDelta > 1);
  const distinctOutputDeltas = [...new Set(positiveProgress.map((item) => item.outputBytesDelta))];
  const firstProgressSample = positiveProgress.length > 0 ? positiveProgress[0] : null;
  const lastProgressSample = positiveProgress.length > 0 ? positiveProgress[positiveProgress.length - 1] : null;
  const firstPollOutputMs = firstProgressSample === null ? null : firstProgressSample.elapsedMs;
  const lastProgressMs = lastProgressSample === null ? null : lastProgressSample.elapsedMs;
  const completionForProgress = Number.isFinite(promptStatusMs) ? promptStatusMs : null;
  const intermediateProgressObserved = distinctOutputDeltas.length >= 2
    && lastProgressMs !== null
    && (completionForProgress === null || lastProgressMs < completionForProgress - 1);

  const expectsOutput = definition.expectsOutput !== false;
  let firstOutputMs = null;
  let firstOutputBasis = "none-observed";
  if (!expectsOutput) {
    /* No-output workloads ignore console FirstOutput marks entirely; their
       first real result is operation complete (or explicitly null on old). */
    firstOutputBasis = "not-output-workload";
  } else if (firstPerfOutputMs !== null && Number.isFinite(firstPerfOutputMs)) {
    firstOutputMs = firstPerfOutputMs;
    firstOutputBasis = "perfprobe-first-output";
  } else if (firstPollOutputMs !== null && Number.isFinite(firstPollOutputMs)) {
    firstOutputMs = firstPollOutputMs;
    firstOutputBasis = "page-output-ring-poll";
  }

  let firstRealResultMs = null;
  let firstResultBasis = "none";
  if (expectsOutput) {
    firstRealResultMs = firstOutputMs;
    firstResultBasis = firstOutputMs === null ? "none-observed" : firstOutputBasis;
  } else if (operationCompleteMs !== null && Number.isFinite(operationCompleteMs)) {
    firstRealResultMs = operationCompleteMs;
    firstResultBasis = "perfprobe-operation-complete-no-output";
  } else {
    firstRealResultMs = null;
    firstResultBasis = "unavailable-no-output-and-no-timeline";
  }

  let totalCompletionMs = null;
  let completionBasis = null;
  if (promptPresentMs !== null && Number.isFinite(promptPresentMs) && promptPresentMs > 0) {
    totalCompletionMs = promptPresentMs;
    completionBasis = "perfprobe-prompt-presented";
  } else if (promptStatusMs !== null && Number.isFinite(promptStatusMs) && promptStatusMs > 0) {
    totalCompletionMs = promptStatusMs;
    completionBasis = "page-prompt-status";
  }

  return {
    workloadId: definition.id ?? null,
    metricBasis: canUsePerf ? "perfprobe+page-hooks" : "page-hooks-only",
    perfProbeAttached: perfAttached,
    perfTimelineAvailable: canUsePerf,
    perfTimelineReason: canUsePerf
      ? null
      : (perfAttached ? "no-timeline-marks-in-command-window" : "PerfProbe omitted or unsupported on this variant"),
    submitToPromptMs: Number.isFinite(promptStatusMs) ? promptStatusMs : null,
    commandStartMs,
    spawnMs,
    firstOutputMs,
    firstOutputBasis,
    firstByteMs: expectsOutput ? firstOutputMs : null,
    firstRealResultMs,
    firstResultBasis,
    operationCompleteMs,
    flushMs,
    reapMs,
    promptMarkMs,
    promptPresentMs,
    totalCompletionMs,
    completionBasis,
    firstByteIsCompletion: false,
    progressSampleCount: positiveProgress.length,
    progressRawSampleCount: progressRaw.length,
    progressDistinctOutputCounts: distinctOutputDeltas.length,
    progressIncrements: Math.max(0, distinctOutputDeltas.length - 1),
    intermediateProgressObserved,
    firstProgressMs: firstPollOutputMs,
    lastProgressMs,
    progressTimeline: progressRaw,
    outstandingMarks: {
      commandStart: commandStart !== null,
      spawn: spawnMark !== null,
      firstOutput: firstOutputMark !== null,
      operationComplete: operationCompleteMark !== null,
      flush: flushMark !== null,
      reap: reapMark !== null,
      prompt: promptMark !== null,
      promptPresent: promptPresentMark !== null,
    },
    timelines: {
      enterPerfMicros: enterPerf,
      firstOutputAt: firstOutputMark !== null ? Number(firstOutputMark.At) : null,
      operationCompleteAt: operationCompleteMark !== null ? Number(operationCompleteMark.At) : null,
      promptAt: promptMark !== null ? Number(promptMark.At) : null,
      promptPresentAt: promptPresentMark !== null ? Number(promptPresentMark.At) : null,
    },
    completionObserved: totalCompletionMs !== null && totalCompletionMs > 0,
    honest: totalCompletionMs !== null && totalCompletionMs > 0 && totalCompletionMs <= 1e9,
  };
}

/* -------------------------------------------------------------------------- */
/* verification / sample execution                                            */
/* -------------------------------------------------------------------------- */

function normalizeVerificationStdout(rawBytes) {
  return rawBytes.toString("utf8").replace(/\r/g, "").replace(/\n$/, "");
}

function checkExpectedStdout(definition, actual, context) {
  if (!definition.expectedStdoutCheck) {
    if (typeof definition.expectedStdout !== "string") return { ok: true, mode: "not-specified" };
    return { ok: actual === definition.expectedStdout, mode: "exact", expectedSha256: sha256(Buffer.from(definition.expectedStdout, "utf8")) };
  }
  if (definition.expectedStdoutCheck === "fixture-token-set") {
    const tokens = actual.split(/\s+/).filter((item) => item.length > 0).sort();
    const expectedTokens = (context.fixtureNames ?? []).filter((name) => !name.startsWith(".")).sort();
    return {
      ok: JSON.stringify(tokens) === JSON.stringify(expectedTokens),
      mode: "fixture-token-set",
      actualTokens: tokens,
      expectedTokens,
    };
  }
  if (definition.expectedStdoutCheck === "stream-sequence") {
    const expected = expectedStdoutFor(definition.id, context);
    return {
      ok: actual === expected,
      mode: "stream-sequence",
      expectedBytes: Buffer.byteLength(expected, "utf8"),
      expectedSha256: sha256(Buffer.from(expected, "utf8")),
    };
  }
  if (definition.expectedStdoutCheck === "big-line-count") {
    const expected = expectedStdoutFor(definition.id, context);
    return {
      ok: expected !== null && actual === expected,
      mode: "big-line-count",
      expected: expected === null ? null : expected,
      expectedLines: context.bigLines ?? null,
    };
  }
  if (definition.expectedStdoutCheck === "exit-only") {
    return { ok: true, mode: "exit-only" };
  }
  return { ok: false, mode: "unknown-check" };
}

async function runCommandSample(session, definition, command, meta, options, fixtureContext, networkState) {
  const cdp = session.cdp;
  const beforeStatus = await cdp.evaluate("window.__i1Interactive.traceStatus()");
  const beforePrompts = beforeStatus?.Prompts ?? 0;
  const beforeCounts = JSON.parse(await cdp.evaluate("(async()=>JSON.stringify(await window.__i1Interactive.snapshotCounts()))()"));
  const includeProbe = meta.includeProbe === true && session.perfSetup?.attached === true;
  if (includeProbe) await cdp.evaluate("window.__i1Interactive.perfClear()");
  const peerBefore = networkState?.peer?.snapshot() ?? null;
  await cdp.evaluate(`(()=>JSON.stringify(window.__i1Interactive.prepareTiming({ trackProgress: ${definition.long === true ? "true" : "false"}, pollMs: ${String(options.progressPollMs)} })))()`);
  const typeStart = performance.now();
  try {
    await cdp.typeText(command, options.keyDelay);
  } catch (error) {
    return {
      status: "crash",
      phase: meta.phase,
      workloadId: definition.id,
      round: meta.round,
      variant: meta.variant,
      slot: meta.slot,
      command,
      message: error instanceof Error ? error.message : String(error),
    };
  }
  if (options.preEnterDelayMs > 0) await sleep(options.preEnterDelayMs);
  let progressBaseOut = beforeCounts.out;
  if (definition.long === true) {
    try {
      let previous = null;
      for (let attempt = 0; attempt < 30; attempt += 1) {
        const current = JSON.parse(await cdp.evaluate("(async()=>JSON.stringify(await window.__i1Interactive.snapshotCounts()))()"));
        if (previous !== null && current.out === previous.out && current.err === previous.err) {
          progressBaseOut = current.out;
          break;
        }
        previous = current;
        await sleep(8);
      }
      if (progressBaseOut === beforeCounts.out && previous?.out !== undefined) progressBaseOut = previous.out;
    } catch {
      progressBaseOut = beforeCounts.out;
    }
  }
  const hostEnterBefore = performance.now();
  await cdp.pressEnter();
  const hostEnterAfter = performance.now();
  const timeoutMs = definition.long === true ? options.longTimeoutMs : options.normalTimeoutMs;
  const deadline = performance.now() + timeoutMs;
  let wait = null;
  while (performance.now() < deadline) {
    try {
      const raw = await cdp.evaluate("window.__i1Interactive.waitPromptState() ? JSON.stringify(window.__i1Interactive.waitPromptState()) : null");
      if (raw) {
        wait = JSON.parse(raw);
        break;
      }
    } catch {
      /* retry until timeout */
    }
    await sleep(1);
  }
  const hostDetectedAt = performance.now();
  if (wait === null) {
    try {
      await cdp.evaluate("window.__i1Interactive.cancelTiming()");
    } catch {
      /* ignore */
    }
    return {
      status: "timeout",
      phase: meta.phase,
      workloadId: definition.id,
      round: meta.round,
      variant: meta.variant,
      slot: meta.slot,
      command,
      value: null,
      message: `timeout waiting for prompt after ${String(timeoutMs)}ms`,
      typedMs: hostEnterBefore - typeStart,
      hostDetectMs: hostDetectedAt - hostEnterAfter,
      promptsBefore: beforePrompts,
      promptsAfter: null,
      eventComplete: false,
      exitCode: null,
      at: new Date().toISOString(),
    };
  }
  const enter = JSON.parse(await cdp.evaluate("JSON.stringify(window.__i1Interactive.enterState())"));
  const progress = JSON.parse(await cdp.evaluate("JSON.stringify(window.__i1Interactive.progressState() || [])"));
  let probeSnapshot = null;
  if (includeProbe) {
    /* PromptPresent is emitted by the frame-presentation path on the next
       presented frame; wait briefly after the prompt-status mark before taking
       the timeline snapshot.  Its At timestamp is recorded by the page, so this
       host-side wait never inflates the measured completion latency. */
    await sleep(100);
    try {
      probeSnapshot = JSON.parse(await cdp.evaluate("JSON.stringify(window.__i1Interactive.perfSnapshot({ limit: 16384 }))"));
    } catch (error) {
      probeSnapshot = {
        available: false,
        reason: `snapshot failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  let output;
  let captureFile = null;
  if (meta.captureGuestPath) {
    const hostCapture = hostPathForGuest(session.root, meta.captureGuestPath);
    let rawOutput = null;
    let rawError = null;
    let outputBytes = null;
    let stdout = "";
    let captureMissing = false;
    try {
      output = JSON.parse(await cdp.evaluate(
        `(async()=>JSON.stringify(await window.__i1Interactive.readResult(${JSON.stringify(beforeCounts.out)}, ${JSON.stringify(beforeCounts.err)}, ${JSON.stringify(command)})))()`,
      ));
    } catch (error) {
      output = { stdout: "", stderr: "", error: error instanceof Error ? error.message : String(error) };
    }
    let lastSize = -1;
    let stableReads = 0;
    const settleDeadline = Date.now() + 3000;
    while (Date.now() < settleDeadline) {
      if (fs.existsSync(hostCapture)) {
        const size = fs.statSync(hostCapture).size;
        if (size === lastSize && size > 0) {
          stableReads += 1;
          if (stableReads >= 2) break;
        } else {
          lastSize = size;
          stableReads = 0;
        }
      }
      await sleep(50);
    }
    if (fs.existsSync(hostCapture)) {
      rawOutput = fs.readFileSync(hostCapture);
      outputBytes = rawOutput.length;
      stdout = normalizeVerificationStdout(rawOutput);
      fs.rmSync(hostCapture, { force: true });
    } else {
      captureMissing = true;
    }
    const stderr = String(output.stderr ?? "").replace(/\r/g, "");
    const captureSha256 = rawOutput === null ? null : sha256(rawOutput);
    captureFile = {
      guestPath: meta.captureGuestPath,
      hostPath: hostCapture,
      exists: rawOutput !== null,
      bytes: outputBytes,
      sha256: captureSha256,
      removed: !fs.existsSync(hostCapture),
      redirectWritePersistence: rawOutput !== null,
    };
    output = {
      ...output,
      stdout,
      stderr,
      captureMissing,
      captureFile,
      resultSha256: sha256(Buffer.from(`${stdout}\n--ERR--\n${stderr}`, "utf8")),
    };
  } else {
    try {
      output = JSON.parse(await cdp.evaluate(
        `(async()=>JSON.stringify(await window.__i1Interactive.readResult(${JSON.stringify(beforeCounts.out)}, ${JSON.stringify(beforeCounts.err)}, ${JSON.stringify(command)})))()`,
      ));
    } catch (error) {
      output = { stdout: "", stderr: "", error: error instanceof Error ? error.message : String(error) };
    }
    output = {
      ...output,
      stdout: String(output.stdout ?? "").replace(/\r/g, ""),
      stderr: String(output.stderr ?? "").replace(/\r/g, ""),
      resultSha256: sha256(Buffer.from(`${String(output.stdout ?? "").replace(/\r/g, "")}\n--ERR--\n${String(output.stderr ?? "").replace(/\r/g, "")}`, "utf8")),
    };
  }
  let traceAfter = output.status ?? (await cdp.evaluate("window.__i1Interactive.traceStatus()"));
  if (meta.captureGuestPath) {
    try {
      traceAfter = await cdp.evaluate("window.__i1Interactive.traceStatus()");
    } catch {
      /* use output status */
    }
  }
  const peerAfter = networkState?.peer?.snapshot() ?? null;
  const peerDelta = peerBefore !== null && peerAfter !== null
    ? {
        framesReceived: peerAfter.framesReceived - peerBefore.framesReceived,
        arpRequests: peerAfter.arpRequests - peerBefore.arpRequests,
        arpReplies: peerAfter.arpReplies - peerBefore.arpReplies,
        icmpReplies: peerAfter.icmpReplies - peerBefore.icmpReplies,
        udpEchoes: peerAfter.udpEchoes - peerBefore.udpEchoes,
        errors: peerAfter.errors - peerBefore.errors,
      }
    : null;

  const submitToPromptMs = enter && Number.isFinite(enter.at) && Number.isFinite(wait.at) ? wait.at - enter.at : null;
  const typedMs = hostEnterBefore - typeStart;
  const hostDetectMs = hostDetectedAt - hostEnterAfter;
  const exitCode = Number.isFinite(wait.status) ? wait.status : null;
  const eventComplete = Number.isFinite(wait.prompts) && wait.prompts > beforePrompts;
  const traceRecords = traceAfter?.Records ?? null;
  const traceDropped = traceAfter?.Dropped ?? null;
  const traceOverwritten = traceAfter?.Overwritten ?? null;
  const traceRejected = traceAfter?.Rejected ?? null;
  const traceClean = traceRecords === 0 && traceDropped === 0 && traceOverwritten === 0 && traceRejected === 0;

  let persistence = null;
  if (definition.persistence !== undefined && meta.phase === "verify") {
    const sourceFile = hostPathForGuest(session.root, definition.persistence.sourceGuest);
    const destinationFile = hostPathForGuest(session.root, definition.persistence.destinationGuest);
    const sourceExists = fs.existsSync(sourceFile);
    const destinationExists = fs.existsSync(destinationFile);
    const sourceSha = sourceExists ? sha256File(sourceFile) : null;
    const destinationSha = destinationExists ? sha256File(destinationFile) : null;
    persistence = {
      applicable: true,
      sourceGuest: definition.persistence.sourceGuest,
      destinationGuest: definition.persistence.destinationGuest,
      sourceExists,
      destinationExists,
      sourceSha256: sourceSha,
      destinationSha256: destinationSha,
      match: sourceExists && destinationExists && sourceSha !== null && sourceSha === destinationSha,
      destinationRemovedAfterCheck: false,
      method: "actual guest-written /tmp file SHA-256 compared to /temp/test/small.txt on host NAS root",
    };
    if (destinationExists) fs.rmSync(destinationFile, { force: true });
    persistence.destinationRemovedAfterCheck = !fs.existsSync(destinationFile);
  } else if (definition.persistence !== undefined) {
    const destinationFile = hostPathForGuest(session.root, definition.persistence.destinationGuest);
    if (fs.existsSync(destinationFile)) fs.rmSync(destinationFile, { force: true });
  }

  let longMetrics = null;
  if (definition.long === true) {
    longMetrics = deriveLongMetrics({
      definition,
      enter,
      prompt: wait,
      timelineEntries: probeSnapshot?.entries ?? [],
      progressSamples: progress,
      beforeOut: progressBaseOut,
      perfAttached: probeSnapshot?.available === true,
    });
  }

  let status = "ok";
  let message = undefined;
  if (!(Number.isFinite(submitToPromptMs) && submitToPromptMs > 0)) {
    status = "invalid";
    message = `invalid submit-to-prompt timing enterAt=${String(enter?.at)} promptAt=${String(wait.at)}`;
  } else if (exitCode !== definition.expectedExitCode) {
    status = "invalid";
    message = `exit code ${String(exitCode)} != expected ${String(definition.expectedExitCode)}`;
  } else if (!eventComplete) {
    status = "invalid";
    message = "prompt count did not advance";
  } else if (!traceClean) {
    status = "invalid";
    message = `trace not clean Records=${String(traceRecords)} Dropped=${String(traceDropped)} Overwritten=${String(traceOverwritten)} Rejected=${String(traceRejected)}`;
  } else if (output.captureMissing === true) {
    status = "invalid";
    message = `missing verification capture file ${String(meta.captureGuestPath)}`;
  }
  if (definition.long === true && status === "ok" && longMetrics !== null && longMetrics.honest !== true) {
    status = "invalid";
    message = "long completion not honestly measured (no completion timestamp)";
  }
  if (definition.requiresPeer === true && status === "ok" && (!(peerDelta?.udpEchoes >= 1))) {
    status = "invalid";
    message = `network peer did not observe UDP echo (delta=${JSON.stringify(peerDelta)})`;
  }

  const sample = {
    status,
    ...(message === undefined ? {} : { message }),
    phase: meta.phase,
    workloadId: definition.id,
    round: meta.round,
    variant: meta.variant,
    slot: meta.slot,
    command,
    value: status === "ok" ? submitToPromptMs : (submitToPromptMs !== null && Number.isFinite(submitToPromptMs) ? submitToPromptMs : null),
    submitToPromptMs,
    enterAt: enter?.at ?? null,
    enterPerfMicros: enter?.perfMicros ?? null,
    promptAt: wait.at,
    promptPerfMicros: wait.perfMicros ?? null,
    exitCode,
    expectedExitCode: definition.expectedExitCode,
    promptsBefore: beforePrompts,
    promptsAfter: wait.prompts ?? null,
    promptsDelta: Number.isFinite(wait.prompts) ? wait.prompts - beforePrompts : null,
    eventComplete,
    traceRecords,
    traceDropped,
    traceOverwritten,
    traceRejected,
    traceStatus: traceAfter,
    traceOffClean: traceClean,
    stdout: output.stdout ?? "",
    stderr: output.stderr ?? "",
    stdoutBytes: Buffer.byteLength(String(output.stdout ?? ""), "utf8"),
    stderrBytes: Buffer.byteLength(String(output.stderr ?? ""), "utf8"),
    stdoutSha256: sha256(Buffer.from(String(output.stdout ?? ""), "utf8")),
    stderrSha256: sha256(Buffer.from(String(output.stderr ?? ""), "utf8")),
    resultSha256: output.resultSha256 ?? null,
    outCount: output.outCount ?? null,
    errCount: output.errCount ?? null,
    progressBaseOut: definition.long === true ? progressBaseOut : null,
    outDelta: output.outDelta ?? null,
    errDelta: output.errDelta ?? null,
    outTruncated: output.outTruncated === true,
    errTruncated: output.errTruncated === true,
    outCapturedBytes: output.outCapturedBytes ?? null,
    errCapturedBytes: output.errCapturedBytes ?? null,
    captureFile: captureFile === null ? null : captureFile,
    persistence,
    peerDelta,
    typedMs,
    hostDetectMs,
    longMetrics,
    probeSnapshot: definition.long === true ? probeSnapshot : null,
    progressRaw: definition.long === true ? progress : null,
    at: new Date().toISOString(),
  };
  if (meta.phase === "verify") {
    sample.expectedCheck = checkExpectedStdout(definition, output.stdout ?? "", fixtureContext);
    sample.stderrMatched = definition.expectedStderr === null || (output.stderr ?? "") === definition.expectedStderr;
    sample.stdoutMatched = sample.expectedCheck.ok === true;
    sample.expectedExitMatched = exitCode === definition.expectedExitCode;
  }
  return sample;
}

/* -------------------------------------------------------------------------- */
/* variant session lifecycle                                                  */
/* -------------------------------------------------------------------------- */

async function launchVariantSession(options, variant, runIndex) {
  const root = variant === "old" ? options.oldRoot : options.root;
  const paths = variantPaths(root);
  if (!fs.existsSync(paths.nasServer)) throw new Error(`NAS server not found: ${paths.nasServer}`);
  if (!fs.existsSync(paths.viteCli)) throw new Error(`Vite CLI not found: ${paths.viteCli}`);
  if (await isPortOpen(I1_INTERACTIVE_FIXED_PORTS.preview)) throw new Error(`preview port ${String(I1_INTERACTIVE_FIXED_PORTS.preview)} is already in use`);
  if (await isPortOpen(I1_INTERACTIVE_FIXED_PORTS.nas)) throw new Error(`NAS port ${String(I1_INTERACTIVE_FIXED_PORTS.nas)} is already in use`);
  const debugPort = options.debugPort;
  if (await isPortOpen(debugPort)) throw new Error(`CDP debug port ${String(debugPort)} is already in use`);
  const logsLocal = {};
  const processesLocal = [];
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), `zeros-i1-interactive-${variant}-`));
  let ws = null;
  let failure = null;
  try {
    const nas = startLoggedProcess("nas", process.execPath, [paths.nasServer], root, logsLocal, processesLocal);
    if (nas.exitCode !== null) throw new Error(`NAS exited early with code ${String(nas.exitCode)}`);
    await waitHttp(`http://127.0.0.1:${String(I1_INTERACTIVE_FIXED_PORTS.nas)}/fs`, 30000);
    const vite = startLoggedProcess(
      "vite",
      process.execPath,
      [paths.viteCli, "--port", String(I1_INTERACTIVE_FIXED_PORTS.preview), "--strictPort"],
      path.join(root, "Toolchain"),
      logsLocal,
      processesLocal,
    );
    if (vite.exitCode !== null) throw new Error(`Vite exited early with code ${String(vite.exitCode)}`);
    await waitHttp(`http://localhost:${String(I1_INTERACTIVE_FIXED_PORTS.preview)}/`, 120000);
    const chromeArgs = [
      `--remote-debugging-port=${String(debugPort)}`,
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      `--window-size=${String(CHROME_WINDOW_WIDTH)},${String(CHROME_WINDOW_HEIGHT)}`,
      "--window-position=20,20",
      "--new-window",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      "--disable-features=CalculateNativeWinOcclusion",
      `http://localhost:${String(I1_INTERACTIVE_FIXED_PORTS.preview)}/`,
    ];
    startLoggedProcess("chrome", options.chrome, chromeArgs, root, logsLocal, processesLocal);
    let target = null;
    for (let attempt = 0; attempt < 300 && target === null; attempt += 1) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${String(debugPort)}/json/list`, { signal: AbortSignal.timeout(1000) })).json();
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
    const cdp = new CdpSession(ws);
    await cdp.send("Runtime.enable");
    await cdp.send("Log.enable");
    await cdp.send("Page.enable");
    await cdp.send("Page.bringToFront");
    try {
      await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    } catch {
      /* best effort */
    }
    let marks = [];
    for (let attempt = 0; attempt < 900; attempt += 1) {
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
    const install = JSON.parse(await cdp.evaluate(`(async()=>JSON.stringify(await ${pageInstallExpression()}))()`));
    if (!install || install.ok !== true) throw new Error(`interactive page hook install failed: ${JSON.stringify(install)}`);
    return {
      cdp,
      ws,
      root,
      paths,
      variant,
      runIndex,
      debugPort,
      profile,
      logs: logsLocal,
      processes: processesLocal,
      marksCount: marks.length,
      install,
      perfSetup: null,
      phaseProbeCalibration: null,
      debugFlagWasZero: readFlagBytes(paths.debugFlag) !== null && readFlagBytes(paths.debugFlag).length === 1 && readFlagBytes(paths.debugFlag)[0] === 0,
    };
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    if (failure !== null) {
      try { ws?.close(); } catch { /* ignore */ }
      for (const entry of processesLocal) killProcessTree(entry.child?.pid);
      await sleep(400);
      try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { /* ignore */ }
    }
  }
}

async function closeVariantSession(session, outDir, tag, logsAll, processesAll) {
  try {
    await session.cdp.evaluate("(async()=>{ if (window.__i1Interactive && typeof window.__i1Interactive.detach === 'function') return JSON.stringify(await window.__i1Interactive.detach()); return null; })()");
  } catch {
    /* ignore */
  }
  try {
    await Promise.race([session.cdp.send("Browser.close"), sleep(1500)]);
  } catch {
    /* ignore */
  }
  try { session.ws.close(); } catch { /* ignore */ }
  await sleep(300);
  for (const entry of session.processes) killProcessTree(entry.child?.pid);
  for (const [name, text] of Object.entries(session.logs)) logsAll[`${tag}-${name}`] = text;
  await waitPortClosed(I1_INTERACTIVE_FIXED_PORTS.preview, 4000);
  await waitPortClosed(I1_INTERACTIVE_FIXED_PORTS.nas, 4000);
  await sleep(150);
  await waitPortClosed(session.debugPort ?? DEBUG_PORT_DEFAULT, 3000);
  try {
    fs.rmSync(session.profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    /* ignore */
  }
  processesAll.push(...session.processes);
  return !fs.existsSync(session.profile);
}

/* -------------------------------------------------------------------------- */
/* report aggregation and notes                                               */
/* -------------------------------------------------------------------------- */

function collectVariantResults(runs, workloadId, variant) {
  const selectedRuns = runs.filter((run) => run.variant === variant);
  const verifications = [];
  const warmup = [];
  const scored = [];
  for (const run of selectedRuns) {
    for (const verification of run.verifications ?? []) {
      if (verification.workloadId === workloadId) verifications.push({ ...verification, round: run.round, runPosition: run.position });
    }
    for (const sample of run.samples ?? []) {
      if (sample.workloadId !== workloadId) continue;
      if (sample.phase === "warmup") warmup.push(sample);
      else if (sample.phase === "scored") scored.push(sample);
    }
  }
  return { runs: selectedRuns.length, verifications, warmup, scored };
}

function verificationCorrectness(definition, verification, context, variant, networkInfo) {
  if (verification === null || verification === undefined) {
    return { ok: false, reasons: ["missing verification sample"] };
  }
  const reasons = [];
  if (verification.status !== "ok") reasons.push(`verification status ${String(verification.status)}: ${String(verification.message ?? "")}`);
  if (verification.exitCode !== definition.expectedExitCode) reasons.push(`verification exit ${String(verification.exitCode)} != ${String(definition.expectedExitCode)}`);
  if (verification.stdoutMatched !== true) reasons.push("verification stdout mismatch");
  if (verification.stderrMatched !== true) reasons.push(`verification stderr mismatch: ${JSON.stringify(verification.stderr)}`);
  if (verification.eventComplete !== true) reasons.push("verification prompt event incomplete");
  if (verification.traceOffClean !== true) reasons.push("verification trace not clean");
  if (verification.captureFile?.redirectWritePersistence !== true) reasons.push("verification redirect capture file was not persisted");
  if (definition.persistence !== undefined) {
    if (verification.persistence?.applicable !== true || verification.persistence?.match !== true) {
      reasons.push("write persistence SHA-256 mismatch");
    }
  }
  if (definition.requiresPeer === true && !(verification.peerDelta?.udpEchoes >= 1)) {
    reasons.push("network peer did not observe UDP echo during verification");
  }
  if (definition.requiresNicServer === true && networkInfo?.started !== true) {
    reasons.push("NIC server not started for network workload");
  }
  if (definition.expectedStdoutCheck === "fixture-token-set") {
    const tokens = (verification.expectedCheck?.actualTokens ?? []).slice().sort();
    const expectedTokens = [...(context.fixtureNames ?? [])].filter((name) => !name.startsWith(".")).sort();
    if (JSON.stringify(tokens) !== JSON.stringify(expectedTokens)) reasons.push("fixture token set mismatch");
  }
  return { ok: reasons.length === 0, reasons };
}

function buildWorkloadReport(workloadId, plan, runs, fixtureContext, networkInfo) {
  const definition = I1_INTERACTIVE_WORKLOADS[workloadId];
  const variants = {};
  let allOk = true;
  const reasons = [];
  const variantNames = [...new Set(runs.map((run) => run.variant))];
  if (variantNames.length === 0) {
    allOk = false;
    reasons.push("no runs executed for workload");
  }
  for (const variant of variantNames) {
    const collected = collectVariantResults(runs, workloadId, variant);
    const verificationChecks = collected.verifications.map((verification) => ({
      round: verification.round,
      runPosition: verification.runPosition,
      status: verification.status,
      resultSha256: verification.resultSha256 ?? null,
      ...verificationCorrectness(definition, verification, fixtureContext, variant, networkInfo),
    }));
    const collectedSamples = [...collected.warmup, ...collected.scored];
    const scoredStats = statsOfSamples(collected.scored, "value", { requirePositive: true });
    const longFieldStats = (field, requirePositive) => {
      const values = [];
      let nonOk = 0;
      for (const sample of collected.scored) {
        if (sample.status !== "ok") {
          nonOk += 1;
          continue;
        }
        const value = sample.longMetrics?.[field];
        if (typeof value === "number" && Number.isFinite(value) && (!requirePositive || value > 0)) {
          values.push(value);
        }
      }
      return {
        field: `longMetrics.${field}`,
        sampleCount: collected.scored.length,
        validCount: values.length,
        nonOkCount: nonOk,
        stats: values.length > 0 ? summarizeSamples(values) : null,
      };
    };
    const longStats = definition.long === true
      ? {
          submitToPromptMs: longFieldStats("submitToPromptMs", true),
          totalCompletionMs: longFieldStats("totalCompletionMs", true),
          firstRealResultMs: longFieldStats("firstRealResultMs", false),
          firstOutputMs: longFieldStats("firstOutputMs", false),
          promptPresentMs: longFieldStats("promptPresentMs", true),
          commandStartMs: longFieldStats("commandStartMs", false),
          operationCompleteMs: longFieldStats("operationCompleteMs", false),
          progressSampleCount: longFieldStats("progressSampleCount", false),
          progressIncrements: longFieldStats("progressIncrements", false),
          completionBasisDistribution: [...new Set(collected.scored.map((sample) => sample.longMetrics?.completionBasis ?? null))],
          firstOutputBasisDistribution: [...new Set(collected.scored.map((sample) => sample.longMetrics?.firstOutputBasis ?? null))],
          intermediateProgressObservedSamples: collected.scored.filter((sample) => sample.longMetrics?.intermediateProgressObserved === true).length,
        }
      : null;
    const plannedCounts = {
      warmup: collected.runs * plan.warmup,
      scored: collected.runs * plan.scored,
    };
    const check = {
      executions: collected.scored.length >= plannedCounts.scored && collected.warmup.length >= plannedCounts.warmup,
      allSamplesOk: collected.scored.every((sample) => sample.status === "ok"),
      allWarmupOk: collected.warmup.every((sample) => sample.status === "ok"),
      allExitCodes: collectedSamples.every((sample) => sample.exitCode === definition.expectedExitCode),
      allEventsComplete: collectedSamples.every((sample) => sample.eventComplete === true),
      allTraceOffClean: collectedSamples.every((sample) => sample.traceOffClean === true),
      verificationsOk: verificationChecks.length > 0 && verificationChecks.every((item) => item.ok === true),
      resultHashesPresent: collected.verifications.filter((item) => typeof item.resultSha256 === "string").length === collected.verifications.length,
      resultHashesConsistentWithinVariant: (() => {
        const hashes = [...new Set(collected.verifications.map((item) => item.resultSha256).filter((item) => typeof item === "string"))];
        return hashes.length <= 1;
      })(),
      writePersistence: definition.persistence === undefined
        ? null
        : collected.verifications.length > 0 && collected.verifications.every((item) => item.persistence?.match === true),
      peerObserved: definition.requiresPeer === true
        ? collected.verifications.length > 0
          && collected.verifications.every((item) => item.peerDelta?.udpEchoes >= 1)
          && collected.scored.every((sample) => sample.peerDelta?.udpEchoes >= 1 || sample.status !== "ok")
        : null,
      droppedFrames: null,
    };
    if (definition.threshold?.maxMs !== undefined) {
      check.normalThreshold = scoredStats.stats !== null && scoredStats.stats.max < definition.threshold.maxMs;
      check.normalThresholdStrict = true;
      check.normalThresholdLimitMs = definition.threshold.maxMs;
    } else {
      check.normalThreshold = null;
    }
    let longPerfInfo = null;
    if (definition.long === true) {
      const longSamples = collected.scored.filter((sample) => sample.status === "ok");
      const longSampleList = collected.scored;
      const perfAttachedHere = collected.verifications.some((item) => item.probeSnapshot?.available === true)
        || longSampleList.some((sample) => sample.probeSnapshot?.available === true);
      const perfClean = longSampleList.every((sample) => {
        const snapshot = sample.probeSnapshot;
        if (snapshot === null || snapshot === undefined || snapshot.available !== true) return true;
        return snapshot.dropped === 0 && snapshot.overwritten === 0 && snapshot.rejected === 0;
      });
      check.longCompletionObserved = longSamples.length > 0 && longSamples.every((sample) => sample.longMetrics?.completionObserved === true);
      check.longFirstByteNeverCompletion = collectedSamples.every((sample) => sample.longMetrics?.firstByteIsCompletion === false);
      check.longTimelineHonest = longSamples.every((sample) => sample.longMetrics?.honest === true && typeof sample.longMetrics?.completionBasis === "string");
      check.longProgressCaptured = collected.scored.every((sample) => Array.isArray(sample.longMetrics?.progressTimeline));
      check.longPerfProbeRingClean = perfClean;
      check.longFirstRealResultObservedWhenPerfAttached = !perfAttachedHere
        || longSamples.every((sample) => typeof sample.longMetrics?.firstRealResultMs === "number" && Number.isFinite(sample.longMetrics.firstRealResultMs) && sample.longMetrics.firstRealResultMs >= 0);
      longPerfInfo = {
        promptPresentedObserved: longSamples.some((sample) => sample.longMetrics?.completionBasis === "perfprobe-prompt-presented"),
        completionBasisDistribution: [...new Set(longSamples.map((sample) => sample.longMetrics?.completionBasis ?? null))],
        firstOutputBasisDistribution: [...new Set(longSamples.map((sample) => sample.longMetrics?.firstOutputBasis ?? null))],
        perfProbeAttached: perfAttachedHere,
        probeRingClean: perfClean,
        note: "old release has no trace-independent command PerfProbe timeline; old completion uses observed page prompt status and progress uses page output polling, nulls are never zero-filled",
      };
    }
    const variantReasons = [];
    for (const [name, value] of Object.entries(check)) {
      if (value === false) variantReasons.push(`${variant}: ${name} failed`);
    }
    for (const item of verificationChecks) {
      if (!item.ok) variantReasons.push(`${variant}: verification round ${String(item.round)} failed: ${item.reasons.join("; ")}`);
    }
    const variantOk = variantReasons.length === 0;
    allOk = allOk && variantOk;
    reasons.push(...variantReasons);
    variants[variant] = {
      ok: variantOk,
      reasons: variantReasons,
      runs: collected.runs,
      plannedCounts,
      executed: {
        verifications: collected.verifications.length,
        warmup: collected.warmup.length,
        scored: collected.scored.length,
      },
      verificationChecks,
      verifications: collected.verifications,
      warmup: collected.warmup,
      scored: collected.scored,
      stats: scoredStats.stats,
      longStats,
      longPerf: longPerfInfo,
      checks: check,
      resultSha256: collected.verifications[0]?.resultSha256 ?? null,
      verificationStdout: collected.verifications[0]?.stdout ?? null,
      verificationStderr: collected.verifications[0]?.stderr ?? null,
    };
  }
  const hashPairs = variantNames.map((variant) => variants[variant].resultSha256).filter((value) => typeof value === "string");
  const hashMatch = variantNames.length >= 2
    ? hashPairs.length === variantNames.length && hashPairs.every((value) => value === hashPairs[0])
    : null;
  if (hashMatch === false) {
    allOk = false;
    reasons.push(`result hash mismatch across variants: ${JSON.stringify(Object.fromEntries(variantNames.map((variant) => [variant, variants[variant].resultSha256])))}`);
  }
  const droppedFramesNote = "command/interactive workloads do not capture frame-presentation drop counters; droppedFrames omitted instead of fabricating 0";
  return {
    workloadId,
    title: definition.title,
    group: definition.group,
    long: definition.long === true,
    network: definition.network === true,
    thresholds: definition.threshold ? { ...definition.threshold, strict: true } : null,
    ok: allOk,
    reasons,
    variants,
    resultHashMatch: hashMatch,
    resultSha256: hashMatch === true ? hashPairs[0] : null,
    unmeasuredFields: ["droppedFrames"],
    droppedFramesNote,
    definitions: definition.long === true
      ? {
          submitToPromptMs: "page Enter keydown performance.now -> status-only trace Prompts increment (always recorded)",
          totalCompletionMs: "PerfProbe PromptPresent mark relative to Enter (new side when attached), else observed page prompt-status ms; never first-byte",
          firstOutputMs: "PerfProbe FirstOutput mark relative to Enter when attached, else first output-ring growth seen by page polling; null when no output observed",
          firstRealResultMs: "output workloads: firstOutputMs; sleep/no-output: PerfProbe OperationComplete mark relative to Enter or null (never zero-filled)",
          progress: "page-side output-ring count polling retained raw; intermediateProgressObserved requires >=2 distinct increasing output counts before prompt",
          firstByteIsCompletion: false,
        }
      : null,
  };
}

function buildReport(plan, options, provenance, environmentBefore, environmentAfter, fixtureState, runs, extra) {
  const fixtureContext = {
    fixtureNames: fixtureState?.manifest?.names ?? [],
    bigLines: fixtureState?.manifest?.bigLines ?? null,
  };
  const workloads = {};
  for (const id of plan.selection) {
    workloads[id] = buildWorkloadReport(id, plan, runs, fixtureContext, extra.network);
  }
  const consoleErrors = extra.sessionConsoleErrors ?? [];
  const realConsoleErrors = consoleErrors.filter((item) => item.ignored !== true);
  const allSamples = runs.flatMap((run) => [...(run.verifications ?? []), ...(run.samples ?? [])]);
  const traceOffCleanAll = allSamples.every((sample) => sample.traceOffClean === true || sample.traceRecords === 0 && sample.traceDropped === 0 && sample.traceOverwritten === 0 && sample.traceRejected === 0);
  const allWorkloadsOk = Object.values(workloads).every((item) => item.ok === true);
  const executedRuns = runs.length;
  const plannedRuns = plan.runs.length;
  const environmentStable = stableHash(environmentIdentity(environmentBefore)) === stableHash(environmentIdentity(environmentAfter));
  const globalChecks = {
    runsComplete: executedRuns === plannedRuns,
    allWorkloadsOk,
    traceOffStatusOnlyClean: traceOffCleanAll,
    debugFlagsWereZeroDuringRuns: extra.debugFlagsZeroDuringRuns === true,
    debugFlagsRestored: extra.debugRestored === true,
    displayFlagsUntouched: extra.displayRestored === true,
    profilesRemoved: extra.profilesRemoved === true,
    processesCleaned: extra.processesCleaned === true,
    fixturesCleaned: extra.fixturesCleaned === true,
    fixturesSourceUnchanged: extra.fixtureAfter?.sourceUnchanged === true,
    fixtureDestinationsOk: extra.fixtureAfter?.destinationsOk === true,
    environmentStable,
    noRealConsoleErrors: realConsoleErrors.length === 0,
    noSessionErrors: (extra.sessionErrors ?? []).length === 0,
    networkServerStartedIfNeeded: plan.network.needed ? extra.network?.started === true : true,
    networkStartedOnlyIfNeeded: plan.network.needed
      ? extra.network?.started === true
      : extra.network?.started !== true,
    networkServerStopped: extra.networkStopped === true,
  };
  const failedChecks = Object.entries(globalChecks).filter(([, value]) => value !== true).map(([name]) => name);
  const failedWorkloads = Object.entries(workloads).filter(([, item]) => item.ok !== true).map(([id]) => id);
  const ok = failedChecks.length === 0 && failedWorkloads.length === 0 && (extra.sessionErrors ?? []).length === 0 && extra.fatalError === null;
  return {
    schema: I1_INTERACTIVE_SCHEMA,
    buildId: BUILD_ID,
    startedAt: extra.startedAt,
    finishedAt: new Date().toISOString(),
    ok,
    error: extra.fatalError,
    sessionErrors: extra.sessionErrors ?? [],
    options: {
      root: options.root,
      oldRoot: options.oldRoot,
      fixtureSource: options.fixtureSource,
      chrome: options.chrome,
      workloads: options.workloads,
      selection: plan.selection,
      variants: plan.variants,
      first: plan.first,
      profile: options.profile,
      rounds: plan.rounds,
      warmup: plan.warmup,
      scored: plan.scored,
      keyDelay: options.keyDelay,
      preEnterDelayMs: options.preEnterDelayMs,
      progressPollMs: options.progressPollMs,
      debugPort: options.debugPort,
      limitRuns: options.limitRuns,
      nicBin: extra.network?.bin ?? options.nicBin,
    },
    fixedPorts: { ...I1_INTERACTIVE_FIXED_PORTS },
    plan,
    provenance: {
      root: provenance.newRoot,
      oldRoot: provenance.oldRoot,
      toolPath: fileURLToPath(import.meta.url),
      toolSha256: sha256File(fileURLToPath(import.meta.url)),
      ...provenance.flags,
    },
    environment: {
      before: environmentBefore,
      after: environmentAfter,
      fingerprintBefore: stableHash(environmentIdentity(environmentBefore)),
      fingerprintAfter: stableHash(environmentIdentity(environmentAfter)),
      stable: environmentStable,
    },
    fixtures: fixtureState === null ? null : {
      source: fixtureState.source,
      destinations: fixtureState.destinations,
      manifest: fixtureState.manifest,
      created: fixtureState.created,
      cleaned: extra.fixturesCleaned,
      after: extra.fixtureAfter ?? null,
    },
    network: extra.network ?? null,
    setup: {
      sessions: runs.map((run) => ({
        position: run.position,
        round: run.round,
        variant: run.variant,
        perfSetup: run.perfSetup,
        phaseProbeCalibration: run.phaseProbeCalibration,
        marksCount: run.marksCount,
        install: run.install,
      })),
      consoleErrors,
      ignoredOptionalShellBridgeErrors: consoleErrors.filter((item) => item.ignored === true).length,
      realConsoleErrors,
    },
    workloads,
    runs: runs.map((run) => ({
      position: run.position,
      round: run.round,
      variant: run.variant,
      label: run.label,
      root: run.root,
      perfSetup: run.perfSetup,
      phaseProbeCalibration: run.phaseProbeCalibration,
      marksCount: run.marksCount,
      install: run.install,
      consoleErrors: run.consoleErrors ?? [],
      verifications: run.verifications ?? [],
      samples: run.samples ?? [],
    })),
    checks: globalChecks,
    failedChecks,
    failedWorkloads,
    logs: extra.logs ?? [],
    limitsNote: "normal workloads: every scored sample < 1000 ms (maxMs gate); long workloads are explicit and gate on honest completion/progress metrics, not <1 s.",
  };
}

function buildSummary(report, outDir) {
  const workloads = {};
  for (const [id, workload] of Object.entries(report.workloads)) {
    const variants = {};
    for (const [variant, data] of Object.entries(workload.variants)) {
      variants[variant] = {
        ok: data.ok,
        runs: data.runs,
        executed: data.executed,
        plannedCounts: data.plannedCounts,
        stats: data.stats,
        longStats: data.longStats,
        checks: data.checks,
        resultSha256: data.resultSha256,
        verificationStdoutSha256: data.verificationStdout === null ? null : sha256(Buffer.from(data.verificationStdout, "utf8")),
        verificationStderrSha256: data.verificationStderr === null ? null : sha256(Buffer.from(data.verificationStderr, "utf8")),
        failureCount: data.scored.filter((sample) => sample.status !== "ok").length + data.warmup.filter((sample) => sample.status !== "ok").length,
      };
    }
    workloads[id] = {
      title: workload.title,
      group: workload.group,
      long: workload.long,
      network: workload.network,
      thresholds: workload.thresholds,
      ok: workload.ok,
      reasons: workload.reasons,
      resultHashMatch: workload.resultHashMatch,
      resultSha256: workload.resultSha256,
      unmeasuredFields: workload.unmeasuredFields,
      droppedFramesNote: workload.droppedFramesNote,
      variants,
    };
  }
  const rawFiles = listRelativeFiles(outDir).filter((rel) => rel !== "SHA256SUMS" && rel !== "summary.json");
  return {
    schema: I1_INTERACTIVE_SUMMARY_SCHEMA,
    generatedAt: report.finishedAt,
    outDir,
    ok: report.ok,
    error: report.error,
    options: report.options,
    plan: {
      schema: report.plan.schema,
      selection: report.plan.selection,
      variants: report.plan.variants,
      first: report.plan.first,
      rounds: report.plan.rounds,
      warmup: report.plan.warmup,
      scored: report.plan.scored,
      runsPlanned: report.plan.runs.length,
      runsExecuted: report.runs.length,
    },
    checks: report.checks,
    failedChecks: report.failedChecks,
    failedWorkloads: report.failedWorkloads,
    workloads,
    evidence: [...rawFiles, "summary.json"],
    rawSamplesRetained: report.runs.reduce((sum, run) => sum + (run.samples?.length ?? 0) + (run.verifications?.length ?? 0), 0),
  };
}

function buildNotes(report) {
  const lines = [];
  lines.push("# I1 96 interactive / network / long-task probe");
  lines.push("");
  lines.push(`- schema: \`${report.schema}\``);
  lines.push(`- started: ${report.startedAt} / finished: ${report.finishedAt}`);
  lines.push(`- ok: **${String(report.ok)}**${report.error ? ` — ${String(report.error).split(/\r?\n/)[0]}` : ""}`);
  lines.push(`- root: \`${report.options.root}\`; old root: \`${String(report.options.oldRoot)}\``);
  lines.push(`- selection: ${report.plan.selection.join(", ")}`);
  lines.push(`- plan: variants=${report.plan.variants.join("/")}, first=${report.plan.first}, rounds=${String(report.plan.rounds)}, warmup=${String(report.plan.warmup)}, scored=${String(report.plan.scored)}`);
  lines.push(`- fixed ports: ${JSON.stringify(report.fixedPorts)}`);
  lines.push(`- trace-off status-only: ${String(report.checks.traceOffStatusOnlyClean)}; debug flags zero during runs: ${String(report.checks.debugFlagsWereZeroDuringRuns)}; restored: ${String(report.checks.debugFlagsRestored)}`);
  lines.push(`- network NIC server started: ${String(report.network?.started === true)}; peer: ${JSON.stringify(report.network?.peer ?? null)}`);
  lines.push("");
  lines.push("## Workloads");
  lines.push("");
  lines.push("| workload | ok | variant | n scored | p50 ms | p95 ms | p99 ms | max ms | hash | notes |");
  lines.push("| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |");
  for (const [id, workload] of Object.entries(report.workloads)) {
    for (const [variant, data] of Object.entries(workload.variants)) {
      const stats = data.longStats?.totalCompletionMs?.stats ?? data.stats;
      const hash = data.resultSha256 === null ? "n/a" : `${data.resultSha256.slice(0, 12)}…`;
      const note = data.ok ? "ok" : data.reasons.slice(0, 2).join("; ");
      lines.push(`| ${id} | ${String(workload.ok)} | ${variant} | ${String(data.executed.scored)} | ${stats ? stats.p50.toFixed(3) : "n/a"} | ${stats ? stats.p95.toFixed(3) : "n/a"} | ${stats ? stats.p99.toFixed(3) : "n/a"} | ${stats ? stats.max.toFixed(3) : "n/a"} | ${hash} | ${note} |`);
    }
  }
  lines.push("");
  lines.push("## Metric definitions");
  lines.push("");
  lines.push("- Normal workloads: primary metric is page Enter keydown -> status-only trace prompt increment; gate is every scored sample < 1000 ms (strict).");
  lines.push("- Long workloads: `submitToPromptMs` is status prompt; `totalCompletionMs` uses PerfProbe `prompt-present` when available on the new side, else observed prompt status; `firstRealResultMs`/`firstOutputMs` use PerfProbe `first-output` when available, else first output-ring growth observed by page polling; for `sleep 1` first real result is `operation-complete` or null (never fake 0).");
  lines.push("- `firstByteIsCompletion` is always false; `progress` comes from page-side output-ring polling retained raw, and `intermediateProgressObserved` requires multiple distinct increasing outputs before prompt.");
  lines.push("- Old release PerfProbe timeline is unsupported (no trace-independent command marks); old timeline fields are null with explicit reason, while page prompt/output hooks remain active.");
  lines.push("");
  lines.push("## Checks");
  lines.push("");
  for (const [name, value] of Object.entries(report.checks)) lines.push(`- ${name}: ${String(value)}`);
  lines.push("");
  lines.push("## Notes / gaps");
  lines.push("");
  lines.push("- `droppedFrames` is not captured by these command workloads and is omitted (null/unmeasured) rather than fabricated as 0.");
  lines.push("- `network-http-fetch` is optional and not in the default selection; it requires /app/nethttp/fetch in every selected root.");
  lines.push("- Evidence files are UTF-8 without NUL and covered by SHA256SUMS (except SHA256SUMS itself).");
  return `${lines.join("\n")}\n`;
}

/* -------------------------------------------------------------------------- */
/* main run                                                                   */
/* -------------------------------------------------------------------------- */

async function runProbe(options) {
  const startedAt = new Date().toISOString();
  const outDir = options.out;
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const plan = buildInteractivePlan({
    workloads: options.workloads,
    variants: options.variants,
    first: options.first,
    rounds: options.rounds,
    warmup: options.warmup,
    scored: options.scored,
    profile: options.profile,
    generatedAt: options.generatedAt,
  });
  writeJson(path.join(outDir, "plan.json"), plan);
  const selection = plan.selection;
  const roots = [...new Set(plan.variants.map((variant) => (variant === "old" ? options.oldRoot : options.root)).filter(Boolean))];
  const logs = {};
  const processes = [];
  const sessionErrors = [];
  const runs = [];
  const flagBackups = new Map();
  const displayBackups = new Map();
  let fixtureState = null;
  let fixturesCleaned = false;
  let networkState = null;
  let networkStopped = true;
  let fatalError = null;
  let fixtureAfter = null;
  let debugRestored = false;
  let debugFlagsStayedZero = false;
  let displayRestored = false;
  let profilesRemoved = true;
  let processesCleaned = true;
  let debugFlagsZeroDuringRuns = false;
  const hostBefore = detectHostInfo(options.chrome);
  const provenance = {
    newRoot: rootProvenance(options.root),
    oldRoot: rootProvenance(options.oldRoot),
    flags: {},
  };

  try {
    for (const workloadId of selection) {
      const definition = I1_INTERACTIVE_WORKLOADS[workloadId];
      if (definition.optional === true && typeof definition.availabilityGuestPath === "string") {
        for (const root of roots) {
          const hostFile = hostPathForGuest(root, definition.availabilityGuestPath);
          if (!fs.existsSync(hostFile)) {
            throw new Error(`optional workload ${workloadId} unavailable: missing ${definition.availabilityGuestPath} in ${root}`);
          }
        }
      }
    }
    for (const root of roots) {
      const paths = variantPaths(root);
      flagBackups.set(paths.debugFlag, readFlagBytes(paths.debugFlag));
      displayBackups.set(paths.displayFlag, readFlagBytes(paths.displayFlag));
      fs.mkdirSync(path.dirname(paths.debugFlag), { recursive: true });
      fs.writeFileSync(paths.debugFlag, Buffer.from([0]));
    }
    debugFlagsZeroDuringRuns = [...flagBackups.keys()].every((file) => {
      const bytes = readFlagBytes(file);
      return bytes !== null && bytes.length === 1 && bytes[0] === 0;
    });
    fixtureState = prepareFixtures(options, roots);
    writeJson(path.join(outDir, "fixtures.json"), {
      schema: "zeros.zap-rewrite.i1-interactive-fixtures/1",
      generatedAt: startedAt,
      source: fixtureState.source,
      destinations: fixtureState.destinations,
      manifest: fixtureState.manifest,
      created: fixtureState.created,
    });
    if (plan.network.needed) {
      networkState = await startNicStack(options, logs, processes);
      networkStopped = false;
    }
    const plannedRuns = options.limitRuns !== null ? plan.runs.slice(0, options.limitRuns) : plan.runs;
    for (let index = 0; index < plannedRuns.length; index += 1) {
      const planRun = plannedRuns[index];
      const tag = `run-${String(planRun.position + 1).padStart(2, "0")}-${planRun.variant}`;
      let session = null;
      const runResult = {
        position: planRun.position,
        round: planRun.round,
        variant: planRun.variant,
        label: planRun.label,
        root: planRun.variant === "old" ? options.oldRoot : options.root,
        perfSetup: null,
        phaseProbeCalibration: null,
        marksCount: 0,
        install: null,
        consoleErrors: [],
        verifications: [],
        samples: [],
      };
      try {
        session = await launchVariantSession(options, planRun.variant, index);
        runResult.marksCount = session.marksCount;
        runResult.install = session.install;
        if (plan.long.needed) {
          const attachRaw = await session.cdp.evaluate("(async()=>JSON.stringify(await window.__i1Interactive.attachPerfProbe({ capacity: 4096 })))()");
          session.perfSetup = JSON.parse(attachRaw);
          if (session.perfSetup.attached === true) {
            const deadline = Date.now() + 5000;
            while (Date.now() < deadline) {
              await sleep(25);
              const metaRaw = await session.cdp.evaluate("JSON.stringify(window.__i1Interactive.perfSnapshot({ limit: 0 }))");
              const meta = JSON.parse(metaRaw);
              session.phaseProbeCalibration = meta.clockCalibration ?? null;
              if (session.phaseProbeCalibration !== null && session.phaseProbeCalibration.Samples >= 1) break;
            }
            await session.cdp.evaluate("window.__i1Interactive.stopPerfCalibration()");
            await sleep(80);
          }
        } else {
          session.perfSetup = { attached: false, reason: "no long workload selected; PerfProbe not attached" };
        }
        runResult.perfSetup = session.perfSetup;
        runResult.phaseProbeCalibration = session.phaseProbeCalibration;
        const fixtureContext = {
          fixtureNames: fixtureState.manifest.names,
          bigLines: fixtureState.manifest.bigLines,
        };
        let aborted = false;
        for (const workloadId of selection) {
          const definition = I1_INTERACTIVE_WORKLOADS[workloadId];
          if (aborted) {
            runResult.verifications.push({
              status: "missing",
              phase: "verify",
              workloadId,
              round: planRun.round,
              variant: planRun.variant,
              command: `${definition.command} > ${I1_INTERACTIVE_CAPTURE.verifyGuestPath}`,
              message: "session aborted after earlier timeout/crash",
            });
            continue;
          }
          try {
            fs.rmSync(hostPathForGuest(session.root, I1_INTERACTIVE_CAPTURE.verifyGuestPath), { force: true });
            if (definition.persistence !== undefined) {
              fs.rmSync(hostPathForGuest(session.root, definition.persistence.destinationGuest), { force: true });
            }
            const verification = await runCommandSample(
              session,
              definition,
              `${definition.command} > ${I1_INTERACTIVE_CAPTURE.verifyGuestPath}`,
              {
                phase: "verify",
                round: planRun.round,
                variant: planRun.variant,
                slot: 0,
                captureGuestPath: I1_INTERACTIVE_CAPTURE.verifyGuestPath,
                includeProbe: definition.long === true,
              },
              options,
              fixtureContext,
              networkState,
            );
            runResult.verifications.push(verification);
            if (verification.status === "timeout" || verification.status === "crash") aborted = true;
            process.stderr.write(`[i1-interactive] ${planRun.label} ${workloadId} verify ${verification.status}\n`);
          } catch (error) {
            const failure = {
              status: "crash",
              phase: "verify",
              workloadId,
              round: planRun.round,
              variant: planRun.variant,
              command: `${definition.command} > ${I1_INTERACTIVE_CAPTURE.verifyGuestPath}`,
              message: error instanceof Error ? error.message : String(error),
            };
            runResult.verifications.push(failure);
            aborted = true;
            process.stderr.write(`[i1-interactive] ${planRun.label} ${workloadId} verify crash: ${failure.message}\n`);
          }
        }
        const samplePhases = [
          ["warmup", planRun.warmup],
          ["scored", planRun.scored],
        ];
        for (const workloadId of selection) {
          const definition = I1_INTERACTIVE_WORKLOADS[workloadId];
          for (const [phase, count] of samplePhases) {
            for (let slot = 0; slot < count; slot += 1) {
              if (aborted) {
                runResult.samples.push({
                  status: "missing",
                  phase,
                  workloadId,
                  round: planRun.round,
                  variant: planRun.variant,
                  slot,
                  command: definition.command,
                  message: "session aborted after earlier timeout/crash",
                  at: new Date().toISOString(),
                });
                continue;
              }
              try {
                const sample = await runCommandSample(
                  session,
                  definition,
                  definition.command,
                  {
                    phase,
                    round: planRun.round,
                    variant: planRun.variant,
                    slot,
                    includeProbe: definition.long === true,
                  },
                  options,
                  fixtureContext,
                  networkState,
                );
                runResult.samples.push(sample);
                if (sample.status === "timeout" || sample.status === "crash") aborted = true;
                if (phase === "scored") {
                  process.stderr.write(`[i1-interactive] ${planRun.label} ${workloadId} ${phase}[${String(slot)}] ${sample.status} value=${sample.value === null ? "null" : Number(sample.value).toFixed(3)}\n`);
                }
              } catch (error) {
                const failure = {
                  status: "crash",
                  phase,
                  workloadId,
                  round: planRun.round,
                  variant: planRun.variant,
                  slot,
                  command: definition.command,
                  message: error instanceof Error ? error.message : String(error),
                  at: new Date().toISOString(),
                };
                runResult.samples.push(failure);
                aborted = true;
              }
            }
          }
        }
        runResult.consoleErrors = consoleErrorsFrom(session.cdp.events);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        sessionErrors.push({ runPosition: planRun.position, variant: planRun.variant, message });
        process.stderr.write(`[i1-interactive] ${tag} session error: ${message}\n`);
      } finally {
        if (session !== null) {
          const removed = await closeVariantSession(session, outDir, tag, logs, processes);
          profilesRemoved = profilesRemoved && removed;
        }
        runs.push(runResult);
      }
    }
  } catch (error) {
    fatalError = error instanceof Error ? error.stack ?? error.message : String(error);
  } finally {
    try {
      await stopNicStack(networkState);
      networkStopped = true;
    } catch {
      networkStopped = false;
    }
    for (const entry of processes) killProcessTree(entry.child?.pid);
    const processDeadline = Date.now() + 2500;
    while (Date.now() < processDeadline) {
      const alive = processes.some((entry) => entry.child !== undefined
        && entry.child.exitCode === null && entry.child.signalCode === null);
      if (!alive) break;
      await sleep(100);
    }
    for (const entry of processes) {
      if (entry.child !== undefined && entry.child.exitCode === null && entry.child.signalCode === null) processesCleaned = false;
    }
    for (const root of roots) {
      try {
        fs.rmSync(hostPathForGuest(root, I1_INTERACTIVE_CAPTURE.verifyGuestPath), { force: true });
        fs.rmSync(hostPathForGuest(root, I1_INTERACTIVE_CAPTURE.persistGuestPath), { force: true });
      } catch {
        /* best-effort temp cleanup */
      }
    }
    fixturesCleaned = cleanupFixtures(fixtureState);
    fixtureAfter = verifyFixturesAfter(fixtureState);
    debugFlagsStayedZero = flagBackups.size > 0 && [...flagBackups.keys()].every((file) => {
      const bytes = readFlagBytes(file);
      return bytes !== null && bytes.length === 1 && bytes[0] === 0;
    });
    const debugRestoredMap = {};
    const displayRestoredMap = {};
    for (const [file, bytes] of flagBackups) {
      try {
        debugRestoredMap[file] = restoreFlagBytes(file, bytes);
      } catch {
        debugRestoredMap[file] = false;
      }
    }
    for (const [file, bytes] of displayBackups) {
      try {
        const now = readFlagBytes(file);
        if (bytes === null || now === null) displayRestoredMap[file] = bytes === now;
        else displayRestoredMap[file] = Buffer.compare(bytes, now) === 0;
      } catch {
        displayRestoredMap[file] = false;
      }
    }
    debugRestored = Object.values(debugRestoredMap).every((value) => value === true);
    displayRestored = Object.values(displayRestoredMap).every((value) => value === true);
    provenance.flags = {
      debugBefore: Object.fromEntries([...flagBackups].map(([file, bytes]) => [file, bytes === null ? null : { bytes: bytes.length, hex: bytes.toString("hex") }])),
      debugRestoredMap,
      displayRestoredMap,
      debugWrittenHex: "00",
      debugRestored,
      displayRestored,
      profilesRemoved,
      processesCleaned,
      fixturesCleaned,
      networkStopped,
    };
  }
  const hostAfter = detectHostInfo(options.chrome);
  const report = buildReport(
    plan,
    options,
    provenance,
    hostBefore,
    hostAfter,
    fixtureState,
    runs,
    {
      startedAt,
      network: networkState === null ? null : {
        started: networkState.started,
        bin: networkState.bin,
        address: networkState.address,
        wire: networkState.wire,
        pid: networkState.pid,
        peer: networkState.peer?.snapshot() ?? null,
      },
      networkStopped,
      sessionErrors,
      sessionConsoleErrors: runs.flatMap((run) => run.consoleErrors ?? []),
      debugFlagsZeroDuringRuns: debugFlagsZeroDuringRuns && debugFlagsStayedZero,
      debugFlagsStayedZero,
      debugRestored,
      displayRestored,
      profilesRemoved,
      processesCleaned,
      fixturesCleaned,
      fixtureAfter,
      fatalError,
      logs: Object.keys(logs),
    },
  );
  if (!report.ok && report.error === null) {
    const parts = [];
    if (report.failedChecks.length > 0) parts.push(`checks: ${report.failedChecks.join(", ")}`);
    if (report.failedWorkloads.length > 0) parts.push(`workloads: ${report.failedWorkloads.join(", ")}`);
    if (sessionErrors.length > 0) parts.push(`sessionErrors: ${sessionErrors.length}`);
    report.error = parts.join("; ");
  }
  for (const [name, text] of Object.entries(logs)) {
    writeText(path.join(outDir, "process-logs", `${name}.log`), text);
  }
  if (fixtureState !== null) {
    writeJson(path.join(outDir, "fixtures.json"), {
      schema: "zeros.zap-rewrite.i1-interactive-fixtures/1",
      generatedAt: report.finishedAt,
      source: fixtureState.source,
      destinations: fixtureState.destinations,
      manifest: fixtureState.manifest,
      created: fixtureState.created,
      cleaned: fixturesCleaned,
      after: fixtureAfter,
      sourceUnchanged: fixtureAfter?.sourceUnchanged === true,
    });
  }
  writeJson(path.join(outDir, "report.json"), report);
  writeText(path.join(outDir, "notes.md"), buildNotes(report));
  writeJson(path.join(outDir, "source-state.json"), {
    schema: I1_INTERACTIVE_SOURCE_STATE_SCHEMA,
    generatedAt: report.finishedAt,
    tool: fileInfo(fileURLToPath(import.meta.url)),
    newRoot: provenance.newRoot,
    oldRoot: provenance.oldRoot,
    fixtures: fixtureState === null ? null : { source: fixtureState.source, manifest: fixtureState.manifest },
  });
  const summary = buildSummary(report, outDir);
  writeJson(path.join(outDir, "summary.json"), summary);
  const sums = writeSha256Sums(outDir);
  process.stdout.write(`${JSON.stringify({
    ok: report.ok,
    error: report.error,
    outDir,
    plan: summary.plan,
    workloads: Object.fromEntries(Object.entries(summary.workloads).map(([id, item]) => [id, {
      ok: item.ok,
      resultHashMatch: item.resultHashMatch,
      resultSha256: item.resultSha256,
      variants: Object.fromEntries(Object.entries(item.variants).map(([variant, data]) => [variant, {
        ok: data.ok,
        executed: data.executed,
        stats: data.stats,
        longCompletion: data.longStats?.totalCompletionMs?.stats ?? null,
      }])),
    }])),
    failedChecks: report.failedChecks,
    failedWorkloads: report.failedWorkloads,
    sha256sumsEntries: sums.length,
  }, null, 2)}\n`);
  if (!report.ok) process.exitCode = 1;
  return report.ok ? 0 : 1;
}

function buildDryRunReport(options) {
  const plan = buildInteractivePlan({
    workloads: options.workloads,
    variants: options.variants,
    first: options.first,
    rounds: options.rounds,
    warmup: options.warmup,
    scored: options.scored,
    profile: options.profile,
    generatedAt: options.generatedAt,
  });
  const roots = [...new Set(plan.variants.map((variant) => (variant === "old" ? options.oldRoot : options.root)).filter(Boolean))];
  const rootChecks = {};
  for (const root of roots) {
    const paths = variantPaths(root);
    const oldFixture = options.fixtureSource
      ?? (options.oldRoot !== null ? variantPaths(options.oldRoot).fixtureDir : null);
    const fixtureOk = fs.existsSync(paths.fixtureDir) || (oldFixture !== null && fs.existsSync(oldFixture));
    rootChecks[root] = {
      exists: fs.existsSync(root),
      nasServer: fs.existsSync(paths.nasServer),
      viteCli: fs.existsSync(paths.viteCli),
      debugFlag: flagInfo(paths.debugFlag),
      displayFlag: flagInfo(paths.displayFlag),
      fixtureDir: paths.fixtureDir,
      fixturePresentOrSource: fixtureOk,
      kernel: kernelInfo(root),
    };
  }
  const oldFixture = options.fixtureSource
    ?? (options.oldRoot !== null ? variantPaths(options.oldRoot).fixtureDir : null);
  const source = oldFixture ?? (roots.length > 0 ? variantPaths(roots[0]).fixtureDir : null);
  let fixtureManifestInfo = null;
  let fixtureError = null;
  try {
    if (source === null) throw new Error("no fixture source");
    fixtureManifestInfo = fixtureManifest(source);
  } catch (error) {
    fixtureError = error instanceof Error ? error.message : String(error);
  }
  const nicRequired = plan.network.needed;
  const nicBin = nicRequired ? findNicBinary(options) : null;
  const optionalChecks = [];
  for (const id of plan.selection) {
    const definition = I1_INTERACTIVE_WORKLOADS[id];
    if (definition.optional !== true || typeof definition.availabilityGuestPath !== "string") continue;
    const missingRoots = roots.filter((root) => !fs.existsSync(hostPathForGuest(root, definition.availabilityGuestPath)));
    optionalChecks.push({
      workloadId: id,
      guestPath: definition.availabilityGuestPath,
      ok: missingRoots.length === 0,
      missingRoots,
    });
  }
  const checks = {
    rootExists: roots.every((root) => rootChecks[root].exists),
    nasServerPresent: roots.every((root) => rootChecks[root].nasServer),
    viteCliPresent: roots.every((root) => rootChecks[root].viteCli),
    chromePresent: options.chrome !== null && fs.existsSync(options.chrome),
    fixturesAvailable: fixtureError === null,
    optionalWorkloadsAvailable: optionalChecks.every((item) => item.ok === true),
    nicBinaryAvailableWhenNeeded: nicRequired ? nicBin !== null : true,
    oldRootProvidedWhenOldSelected: !plan.variants.includes("old") || options.oldRoot !== null,
  };
  return {
    schema: "zeros.zap-rewrite.i1-interactive-dry-run/1",
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    ok: Object.values(checks).every((value) => value === true),
    options: {
      root: options.root,
      oldRoot: options.oldRoot,
      fixtureSource: options.fixtureSource,
      chrome: options.chrome,
      workloads: options.workloads,
      variants: plan.variants,
      first: plan.first,
      profile: options.profile,
      rounds: plan.rounds,
      warmup: plan.warmup,
      scored: plan.scored,
      debugPort: options.debugPort,
      nicBin: options.nicBin,
    },
    plan,
    checks,
    chrome: options.chrome,
    fixtureSource: source,
    fixtureManifest: fixtureManifestInfo,
    fixtureError,
    nic: {
      needed: nicRequired,
      peerNeeded: plan.network.peerNeeded,
      bin: nicBin,
      binResolved: nicBin !== null,
      fixedPort: I1_INTERACTIVE_FIXED_PORTS.nic,
    },
    roots: rootChecks,
    optionalWorkloads: optionalChecks,
    note: "Dry run does not modify fixtures/flags, check ports, launch browsers/NAS/NIC/Vite, or touch Chrome.",
  };
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  if (options.planOnly) {
    const plan = buildInteractivePlan({
      workloads: options.workloads,
      variants: options.variants,
      first: options.first,
      rounds: options.rounds,
      warmup: options.warmup,
      scored: options.scored,
      profile: options.profile,
      generatedAt: options.generatedAt,
    });
    fs.mkdirSync(options.out, { recursive: true });
    writeJson(path.join(options.out, "plan.json"), plan);
    process.stdout.write(`${JSON.stringify({
      ok: true,
      outDir: options.out,
      plan: path.join(options.out, "plan.json"),
      selection: plan.selection,
      variants: plan.variants,
      first: plan.first,
      rounds: plan.rounds,
      warmup: plan.warmup,
      scored: plan.scored,
      runs: plan.runs.length,
      network: plan.network,
      long: plan.long,
    }, null, 2)}\n`);
    return 0;
  }
  if (options.dryRun) {
    const report = buildDryRunReport(options);
    fs.mkdirSync(options.out, { recursive: true });
    writeJson(path.join(options.out, "plan.json"), report.plan);
    writeJson(path.join(options.out, "dry-run.json"), report);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.ok ? 0 : 1;
  }
  return await runProbe(options);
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
