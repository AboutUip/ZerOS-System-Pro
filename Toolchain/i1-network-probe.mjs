/**
 * I1 line-104 network probe (reusable, self-contained, honest bases).
 *
 * Fixed-environment workloads from Toolchain/i1-workload-manifest.mjs:
 *   - network-internal-1mib-data
 *      1 MiB internal-link data phase p95 <= 20 ms.
 *   - network-internal-64mib-throughput
 *      64 MiB steady-state internal-link throughput >= 50% of same-host
 *      binary transfer control; payload counted once.
 *   - network-rtt20-100mbit-16mib
 *      16 MiB over 20 ms RTT, 0 loss, sufficient window and controlled
 *      100 Mbit/s link; effective >= 70 Mbit/s; no per-segment stop-and-wait.
 *   - network-silent-destination
 *      Silent destination interactive request total deadline <= 800 ms;
 *      normal target must not sleep the full budget; explicit long wait
 *      semantics reported separately.
 *
 * Honest bases and harnesses (also written to plan.json/notes.md):
 *   nic-wire-znc2
 *      Real zeros-nic server (`--wire virtual`) on fixed port 8766, two real
 *      ZNC2 `/nic2` WebSocket virtual ports in an isolated segment
 *      (`virtual:i1bench`).  The 1 MiB sample sends one 1 MiB Ethernet frame;
 *      the 64 MiB sample sends 64 such frames in ZNC2 batches.  The receiver
 *      runs in its own Node process so the benchmark does not serialize both
 *      endpoints in one JS event loop; it verifies every byte and the wall
 *      clock runs from TX submit to RX complete.  This measures the NIC
 *      internal virtual wire (host-side wire path), NOT a browser guest
 *      application; the headed browser page is still launched as the fixed
 *      environment session.  host-control is a same-host loopback TCP binary
 *      transfer of the identical 64 MiB payload on an ephemeral port, counted
 *      once.  This limitation is recorded in every cell.
 *   guest-page
 *      Real headed product page over CDP with real keyboard input, fixed
 *      ports 5181/8765/8766, clean temporary Chrome profile, debug=0
 *      status-only trace and flags restored in finally.  Silent destination
 *      runs `/app/netecho` against a virtual-switch peer in three modes:
 *        normal    ARP+UDP echo (must answer promptly, not sleep 800 ms)
 *        silent    no ARP reply (silent at network level)
 *        arp-only  ARP reply but no UDP echo (silent at application level)
 *      Explicit long wait uses `ping -c 1 -W 1.5 10.0.0.1` (user-visible
 *      `-W` semantics) and is reported outside the 800 ms interactive gate.
 *   controlled-link
 *      Capability detection reads the NIC server sources (virtual-switch
 *      shaping options `--delay-ms/--rate-mbit/--loss-percent`) and
 *      Driver/Nic/tcp.obr (`TcpMaxWindow` vs the 250000 B BDP of
 *      100 Mbit/s x 20 ms RTT).  The default `--controlled-link=detect`
 *      mode only verifies those preconditions and never fabricates a transfer:
 *      planned samples are retained as status="blocked" with null values and
 *      the detected blockers/preconditions recorded (never zero-filled or
 *      relabeled).  Optional `--controlled-link=virtual-time` runs a
 *      deterministic virtual wire/peer with real compiled product OBR guests
 *      (tcp.obr/net.obr/niclib.obr) on the native CPU emulator, exact 20 ms
 *      RTT propagation, 0 loss, 100 Mbit/s strict serialization, and the
 *      product's real max window.  That mode is labelled
 *      `basis: "virtual-time-emulation"`, `realTime: false`,
 *      `fixedEnvironmentEligible: false`; it is a diagnostic comparison and
 *      never claims a real fixed-environment pass, and it still records
 *      window-insufficient when applicable.
 *
 * Usage:
 *   node Toolchain/i1-network-probe.mjs --out=<dir> [options]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");

export const I1_NETWORK_SCHEMA = "zeros.zap-rewrite.i1-network-probe/1";
export const I1_NETWORK_PLAN_SCHEMA = "zeros.zap-rewrite.i1-network-plan/1";
export const I1_NETWORK_SUMMARY_SCHEMA = "zeros.zap-rewrite.i1-network-summary/1";
export const I1_NETWORK_DRY_RUN_SCHEMA = "zeros.zap-rewrite.i1-network-dry-run/1";
export const I1_NETWORK_SOURCE_STATE_SCHEMA = "zeros.zap-rewrite.i1-network-source-state/1";

export const I1_NETWORK_FIXED_PORTS = Object.freeze({
  preview: 5181,
  nas: 8765,
  forbiddenPreview: 5173,
  nic: 8766,
});
export const I1_NETWORK_NIC_URL = "ws://127.0.0.1:8766/nic";
export const I1_NETWORK_NIC2_URL = "ws://127.0.0.1:8766/nic2";
export const I1_NETWORK_BENCH_SEGMENT = "i1bench";
export const I1_NETWORK_GATES = Object.freeze({
  hotRoundsMin: 5,
  warmupPerRoundMin: 5,
  scoredPerRoundMin: 30,
});
export const I1_NETWORK_PROFILES = Object.freeze({
  single: Object.freeze({ rounds: 1, warmup: 0, scored: 1 }),
  hot: Object.freeze({
    rounds: I1_NETWORK_GATES.hotRoundsMin,
    warmup: I1_NETWORK_GATES.warmupPerRoundMin,
    scored: I1_NETWORK_GATES.scoredPerRoundMin,
  }),
});
export const I1_NETWORK_CAPTURE = Object.freeze({
  scratchBaseBits: 542607360,
  capOut: 6144,
  errCountBits: 542607360 + 49216,
  errRingBits: 542607360 + 49280,
  capErr: 2032,
});

const DEBUG_PORT_DEFAULT = 9421;
const CHROME_WINDOW_WIDTH_DEFAULT = 1280;
const CHROME_WINDOW_HEIGHT_DEFAULT = 900;
const MAX_DIMENSION = 2048;
const NORMAL_TIMEOUT_MS_DEFAULT = 15000;
const PRE_ENTER_DELAY_MS_DEFAULT = 120;
const BUILD_ID = "2026-12-23-w57-i1-network-v1";
const GUEST_TEMP_PREFIX = "i1-network-";
const MIB = 1024 * 1024;

export const I1_NETWORK_WORKLOAD_IDS = Object.freeze([
  "network-internal-1mib-data",
  "network-internal-64mib-throughput",
  "network-rtt20-100mbit-16mib",
  "network-silent-destination",
]);

export const I1_NETWORK_HARNESSES = Object.freeze({
  "nic-wire-znc2": Object.freeze({
    id: "nic-wire-znc2",
    real: true,
    fixedEnvironmentEligible: true,
    route: "internal-link",
    description: "real zeros-nic --wire virtual server on 8766 with two raw ZNC2 /nic2 WebSocket virtual ports in isolated segment virtual:i1bench (receiver in a separate Node process); wall-clock TX-submit to RX-complete; full byte verification",
    limitation: "measures the real NIC internal virtual wire path host-side; it does not drive a browser guest transfer application, so it is not a guest-app end-to-end claim",
    payloadCountedOnce: true,
  }),
  "guest-page": Object.freeze({
    id: "guest-page",
    real: true,
    fixedEnvironmentEligible: true,
    route: "guest-virtual-ui",
    description: "real headed product page over CDP with real keyboard input, fixed preview 5181 + single NAS 8765 + NIC virtual wire 8766, clean temporary profile, debug=0 status-only trace",
    limitation: "commands are limited to shipped guest binaries (/app/netecho, ping); explicit long wait uses ping -W user-visible semantics and is reported separately",
  }),
  "controlled-link-detect": Object.freeze({
    id: "controlled-link-detect",
    real: true,
    fixedEnvironmentEligible: true,
    route: "detect-and-block",
    description: "detects NIC wire impairment support, host traffic-control availability and product TCP receive window vs BDP; never fabricates a transfer: all planned samples are retained as blocked with null values and the detected blockers/preconditions recorded",
  }),
  "virtual-time-emulation": Object.freeze({
    id: "virtual-time-emulation",
    real: false,
    realTime: false,
    fixedEnvironmentEligible: false,
    route: "virtual-time-guest-link",
    description: "deterministic virtual wire with real compiled product OBR guest images (tcp.obr/net.obr/niclib.obr) on native CPU emulator, exact 20 ms RTT propagation, 0 loss, 100 Mbit/s strict serialization, real product max receive window; logical virtual time",
    limitation: "diagnostic emulation only; NOT a real wall-clock fixed-environment run and never eligible for a real-environment pass claim; window-insufficient is still recorded if the product max window is below BDP",
  }),
});

export const I1_NETWORK_SILENT_CELLS = Object.freeze({
  normal: Object.freeze({
    id: "normal",
    command: "/app/netecho",
    peerMode: "echo",
    expectedExitCode: 0,
    expectedStdoutIncludes: "netecho ok 7",
    timeoutMs: NORMAL_TIMEOUT_MS_DEFAULT,
    scoredInteractive: false,
    description: "normal target with ARP+UDP echo peer; must answer promptly and never sleep the full 800 ms budget",
  }),
  silent: Object.freeze({
    id: "silent",
    command: "/app/netecho",
    peerMode: "silent",
    expectedExitCode: 4,
    expectedStdoutIncludes: null,
    timeoutMs: NORMAL_TIMEOUT_MS_DEFAULT,
    scoredInteractive: true,
    description: "interactive /app/netecho to a link-level silent destination (no ARP/UDP reply); total submit-to-prompt must be <= 800 ms",
  }),
  silentUdp: Object.freeze({
    id: "silent-udp",
    command: "/app/netecho",
    peerMode: "arp-only",
    expectedExitCode: 4,
    expectedStdoutIncludes: null,
    timeoutMs: NORMAL_TIMEOUT_MS_DEFAULT,
    scoredInteractive: false,
    description: "application-silent destination (ARP reply, no UDP echo); reported separately as secondary silent measurement",
  }),
  longWait: Object.freeze({
    id: "long-wait",
    command: "ping -c 1 -W 1.5 10.0.0.1",
    peerMode: "arp-only",
    expectedExitCode: 1,
    expectedStdoutIncludes: "1 packets transmitted, 0 received",
    timeoutMs: NORMAL_TIMEOUT_MS_DEFAULT,
    scoredInteractive: false,
    explicitLongWait: true,
    waitMs: 1500,
    description: "explicit user-visible long connection wait (`ping -W 1.5`, seconds) reported separately from the 800 ms interactive deadline",
  }),
});

export const I1_NETWORK_WORKLOADS = Object.freeze({
  "network-internal-1mib-data": Object.freeze({
    id: "network-internal-1mib-data",
    title: "1 MiB internal-link data phase",
    metric: "duration-ms",
    metricField: "dataPhaseMs",
    unit: "ms",
    payloadBytes: MIB,
    phase: "data",
    route: "internal link",
    harness: "nic-wire-znc2",
    basis: I1_NETWORK_HARNESSES["nic-wire-znc2"],
    threshold: Object.freeze({ p95MaxMs: 20 }),
    zhcnThreshold: "p95 <= 20 ms",
    requiresNic: true,
    requiresPageRuntime: true,
    samplePlan: "hot",
  }),
  "network-internal-64mib-throughput": Object.freeze({
    id: "network-internal-64mib-throughput",
    title: "64 MiB steady-state internal-link throughput vs same-host binary transfer",
    metric: "throughput-mib-s",
    metricField: "throughputMibS",
    unit: "MiB/s",
    payloadBytes: 64 * MIB,
    route: "internal link",
    comparison: "same-host binary transfer",
    harness: "nic-wire-znc2",
    hostControlHarness: "loopback-tcp-binary-transfer",
    basis: I1_NETWORK_HARNESSES["nic-wire-znc2"],
    threshold: Object.freeze({ hostControlRatioMin: 0.5 }),
    zhcnThreshold: "internal median >= 50% of same-host control median; payload counted once",
    requiresNic: true,
    requiresPageRuntime: true,
    requiresHostControl: true,
    samplePlan: "hot",
    throughput: Object.freeze({
      operation: "network-transfer",
      payloadBytes: 64 * MIB,
      operations: 1,
      internalLegs: Object.freeze(["send", "receive"]),
      countedOnce: true,
    }),
  }),
  "network-rtt20-100mbit-16mib": Object.freeze({
    id: "network-rtt20-100mbit-16mib",
    title: "16 MiB over 20 ms RTT, 0 loss, sufficient window and controlled 100 Mbit/s link",
    metric: "throughput-mbit-s",
    metricField: "throughputMbitS",
    unit: "Mbit/s",
    payloadBytes: 16 * MIB,
    load: Object.freeze({ payloadMiB: 16, rttMs: 20, loss: 0, linkMbit: 100, window: "sufficient" }),
    route: "controlled-link",
    harness: "controlled-link-detect",
    threshold: Object.freeze({ minEffectiveMbit: 70, forbidPerSegmentStopAndWait: true }),
    zhcnThreshold: "effective >= 70 Mbit/s, no per-segment stop-and-wait, sufficient window precondition",
    requiresNic: false,
    requiresPageRuntime: false,
    samplePlan: "hot",
    throughput: Object.freeze({
      operation: "network-transfer",
      payloadBytes: 16 * MIB,
      operations: 1,
      internalLegs: Object.freeze(["send", "receive"]),
      countedOnce: true,
    }),
  }),
  "network-silent-destination": Object.freeze({
    id: "network-silent-destination",
    title: "Silent destination interactive request total deadline <= 800 ms; normal target must not sleep full budget; explicit long connection wait reported separately",
    metric: "duration-ms",
    metricField: "totalMs",
    unit: "ms",
    load: Object.freeze({ request: "interactive request to silent destination", deadlineMs: 800 }),
    route: "guest-page",
    harness: "guest-page",
    basis: I1_NETWORK_HARNESSES["guest-page"],
    threshold: Object.freeze({ maxMs: 800 }),
    zhcnThreshold: "silent request total <= 800 ms; normal target answers promptly (not sleeping full budget); explicit long wait separate",
    requiresNic: true,
    requiresPageRuntime: true,
    cells: I1_NETWORK_SILENT_CELLS,
    samplePlan: "hot",
  }),
});

export const I1_NETWORK_CONTROLLED_LINK_CONSTANTS = Object.freeze({
  payloadBytes: 16 * MIB,
  rttMs: 20,
  loss: 0,
  linkMbit: 100,
  minEffectiveMbit: 70,
  oneWayMs: 10,
  requiredWindowBytes: 250000,
  bdpFormula: "linkMbit * 1e6 * rttMs / 1000 / 8",
  serializationFormula: "frameBytes * 8 / (linkMbit * 1e6) * 1000 ms",
  referenceNicWireModes: Object.freeze(["virtual", "virtual:SEGMENT", "loopback", "udp:HOST:PORT", "radio"]),
  referenceTransferFrameBytes: MIB,
  referenceTransferBatchBytes: 16 * MIB,
  referenceTransferPackets: 1024,
  referenceTransferQueues: 8,
});

export const I1_NETWORK_BLOCKERS = Object.freeze({
  "controlled-link-impairment-unavailable": Object.freeze({
    code: "controlled-link-impairment-unavailable",
    summary: "No real controlled 20 ms RTT / 0 loss / 100 Mbit/s impairment is available in the fixed environment.",
    detail: "The NIC server sources expose no delay, loss or rate shaping options and host traffic-control (OS QoS/netem) requires elevated privileges and alters host networking, which this probe does not attempt. The probe refuses to fake 20 ms/100 Mbit/s shaping with sleeps or synthetic busy loops.",
    requiredForRealRun: "real impairment support in NIC wire or approved privileged host traffic control with recorded shaping rules, plus product receive window >= BDP (250000 B at 20 ms RTT / 100 Mbit/s)",
  }),
  "controlled-link-transfer-not-run": Object.freeze({
    code: "controlled-link-transfer-not-run",
    summary: "Controlled-link preconditions are detected, but detect mode does not execute a real transfer.",
    detail: "`--controlled-link=detect` is capability detection only. Use a dedicated real shaped-link harness run for acceptance evidence; blocked samples retain value=null/measured=null/maxSuccess=null.",
  }),
  "window-insufficient": Object.freeze({
    code: "window-insufficient",
    summary: "Product TCP receive window is below the 100 Mbit/s x 20 ms RTT bandwidth-delay product.",
    detail: "The 'sufficient window' precondition in the manifest cannot be satisfied by the current Driver/Nic/tcp.obr implementation; measured evidence records the detected TcpMaxWindow and BDP instead of silently lowering the window condition.",
  }),
  "nic-binary-missing": Object.freeze({
    code: "nic-binary-missing",
    summary: "zeros-nic binary not found for this variant root.",
    detail: "Build ZerOS-PRO/Hardware/Nic/Server or pass --nic-bin / ZEROS_I1_NIC_BIN; this probe never silently substitutes another variant's binary.",
  }),
  "session-launch-failed": Object.freeze({
    code: "session-launch-failed",
    summary: "Fixed environment session could not be launched.",
    detail: "All planned samples of the affected run are retained as missing/failed with value=null; nothing is zero-filled.",
  }),
  "page-command-failed": Object.freeze({
    code: "page-command-failed",
    summary: "Guest page command did not produce the expected prompt/output.",
    detail: "The raw sample is retained with status failed/timeout/crash and value=null; the target check fails honestly.",
  }),
});

export const I1_NETWORK_BASES = Object.freeze({
  nicWire: I1_NETWORK_HARNESSES["nic-wire-znc2"],
  guestPage: I1_NETWORK_HARNESSES["guest-page"],
  controlledDetect: I1_NETWORK_HARNESSES["controlled-link-detect"],
  virtualTime: I1_NETWORK_HARNESSES["virtual-time-emulation"],
  hostControl: Object.freeze({
    id: "loopback-tcp-binary-transfer",
    real: true,
    payloadBytes: 64 * MIB,
    countedOnce: true,
    description: "same-host loopback TCP binary transfer of the identical 64 MiB deterministic payload on an ephemeral 127.0.0.1 port; connection established before timing; payload bytes counted once as bytes / wall clock; sender/receiver byte count and sampled pattern verified",
  }),
  internalWireTransfer: Object.freeze({
    payloadBytes64MiB: 64 * MIB,
    frameBytes: MIB,
    batchBytes: 16 * MIB,
    framesPerBatchMaxFor1MiB: 15,
    zc2Config: "real ZNC2 config frameBytes=1 MiB, batchBytes=16 MiB, packets=1024, rxQueues=8, txQueues=8",
    throughputAccounting: "effective payload bytes / wall clock from first TX submit to final RX complete; 64 MiB counted once; framing/length prefixes and WebSocket overhead are not added as payload",
  }),
});

export const I1_NETWORK_DRY_RUN_NOTE = "Dry run does not modify flags/roots, check/open fixed ports, launch Chrome/Vite/NAS/NIC servers, compile guests, open control sockets, or start any network impairment.";

/* ------------------------------- utilities -------------------------------- */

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

function cleanDeep(value) {
  if (typeof value === "string") return cleanText(value);
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map((item) => cleanDeep(item));
  if (value !== null && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[cleanText(key)] = cleanDeep(item);
    return out;
  }
  return value;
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

function parsePositiveInt(text, name) {
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
  return value;
}

function parseNonNegativeInt(text, name) {
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer`);
  return value;
}

export function resolveSelectedWorkloads(spec) {
  const raw = typeof spec === "string" && spec.trim().length > 0 ? spec.trim() : "all";
  if (raw === "all") return [...I1_NETWORK_WORKLOAD_IDS];
  const ids = raw.split(",").map((item) => item.trim()).filter((item) => item.length > 0);
  if (ids.length === 0) throw new Error("--workloads must not be empty");
  const out = [];
  for (const id of ids) {
    if (!I1_NETWORK_WORKLOAD_IDS.includes(id)) throw new Error(`unknown network workload ${JSON.stringify(id)}`);
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

export function parseArgs(argv, env = process.env) {
  const options = {
    help: false,
    out: null,
    root: repo,
    oldRoot: env.ZEROS_I1_OLD_ROOT ?? null,
    chrome: findChromeExecutable(env),
    nicBin: env.ZEROS_I1_NIC_BIN ?? null,
    workloads: "all",
    variants: null,
    first: "old",
    profile: "single",
    rounds: null,
    warmup: null,
    scored: null,
    width: CHROME_WINDOW_WIDTH_DEFAULT,
    height: CHROME_WINDOW_HEIGHT_DEFAULT,
    debugPort: DEBUG_PORT_DEFAULT,
    keyDelay: 0,
    preEnterDelayMs: PRE_ENTER_DELAY_MS_DEFAULT,
    normalTimeoutMs: NORMAL_TIMEOUT_MS_DEFAULT,
    controlledLink: "detect",
    limitRuns: null,
    generatedAt: undefined,
    planOnly: false,
    dryRun: false,
  };
  // allow a fresh default first only when old root will be selected later
  options.first = null;
  const flagMap = {
    "--out": "out",
    "--root": "root",
    "--old-root": "oldRoot",
    "--chrome": "chrome",
    "--nic-bin": "nicBin",
    "--workloads": "workloads",
    "--variants": "variants",
    "--first": "first",
    "--profile": "profile",
    "--rounds": "rounds",
    "--warmup": "warmup",
    "--scored": "scored",
    "--width": "width",
    "--height": "height",
    "--debug-port": "debugPort",
    "--key-delay": "keyDelay",
    "--pre-enter-delay": "preEnterDelayMs",
    "--normal-timeout": "normalTimeoutMs",
    "--controlled-link": "controlledLink",
    "--limit-runs": "limitRuns",
    "--generated-at": "generatedAt",
  };
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    if (arg === "--plan-only") {
      options.planOnly = true;
      continue;
    }
    if (arg === "--dry-run") {
      options.dryRun = true;
      continue;
    }
    if (!arg.startsWith("--")) throw new Error(`unexpected argument ${JSON.stringify(arg)}`);
    const eq = arg.indexOf("=");
    if (eq < 0) throw new Error(`option requires --name=value form: ${arg}`);
    const key = arg.slice(0, eq);
    const value = arg.slice(eq + 1);
    if (!(key in flagMap)) throw new Error(`unknown option ${key}`);
    const field = flagMap[key];
    if (field === "variants") options.variants = value;
    else options[field] = value;
  }
  if (options.help) return options;
  if (options.out === null || options.out.length === 0) throw new Error("--out=<dir> is required");
  options.out = path.resolve(options.out);
  options.root = path.resolve(options.root);
  if (options.oldRoot !== null && options.oldRoot.length > 0) options.oldRoot = path.resolve(options.oldRoot);
  else options.oldRoot = null;
  if (typeof options.nicBin === "string" && options.nicBin.length > 0) options.nicBin = path.resolve(options.nicBin);
  else options.nicBin = null;
  if (typeof options.chrome === "string" && options.chrome.length > 0) options.chrome = path.resolve(options.chrome);
  else options.chrome = null;
  if (options.profile !== "single" && options.profile !== "hot") throw new Error("--profile must be single or hot");
  const profileDefaults = I1_NETWORK_PROFILES[options.profile];
  if (options.rounds !== null) options.rounds = parsePositiveInt(options.rounds, "--rounds");
  else options.rounds = profileDefaults.rounds;
  if (options.warmup !== null) options.warmup = parseNonNegativeInt(options.warmup, "--warmup");
  else options.warmup = profileDefaults.warmup;
  if (options.scored !== null) options.scored = parsePositiveInt(options.scored, "--scored");
  else options.scored = profileDefaults.scored;
  options.width = parsePositiveInt(options.width, "--width");
  options.height = parsePositiveInt(options.height, "--height");
  if (options.width > MAX_DIMENSION || options.height > MAX_DIMENSION) {
    throw new Error(`--width/--height must be <= ${String(MAX_DIMENSION)} (2K cap)`);
  }
  options.debugPort = parsePositiveInt(options.debugPort, "--debug-port");
  if (options.debugPort < 1024 || options.debugPort > 65535) throw new Error("--debug-port must be a valid TCP port");
  if ([
    I1_NETWORK_FIXED_PORTS.preview,
    I1_NETWORK_FIXED_PORTS.nas,
    I1_NETWORK_FIXED_PORTS.forbiddenPreview,
    I1_NETWORK_FIXED_PORTS.nic,
  ].includes(options.debugPort)) {
    throw new Error("--debug-port collides with fixed probe ports 5181/8765/8766/5173");
  }
  if (!Number.isFinite(Number(options.keyDelay)) || Number(options.keyDelay) < 0) throw new Error("--key-delay must be >= 0");
  options.keyDelay = Number(options.keyDelay);
  if (!Number.isFinite(Number(options.preEnterDelayMs)) || Number(options.preEnterDelayMs) < 0) throw new Error("--pre-enter-delay must be >= 0");
  options.preEnterDelayMs = Number(options.preEnterDelayMs);
  options.normalTimeoutMs = parsePositiveInt(options.normalTimeoutMs, "--normal-timeout");
  if (options.limitRuns !== null) options.limitRuns = parsePositiveInt(options.limitRuns, "--limit-runs");
  if (options.controlledLink !== "detect" && options.controlledLink !== "virtual-time") {
    throw new Error("--controlled-link must be detect or virtual-time");
  }
  if (options.generatedAt !== undefined) {
    if (!Number.isFinite(Date.parse(options.generatedAt))) throw new Error("--generated-at must be an ISO timestamp");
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
  if (options.first === null || options.first === undefined) {
    options.first = options.variants.includes("old") ? "old" : "new";
  }
  if (options.first !== "old" && options.first !== "new") throw new Error("--first must be old or new");
  // Keep a valid first for single-variant plans.
  if (!options.variants.includes(options.first)) options.first = options.variants[0];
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
    "I1 line-104 honest network probe (fixed environment: headed Chrome <=2K, Vite 5181, single NAS 8765, NIC 8766; 5173 forbidden)",
    "Usage: node Toolchain/i1-network-probe.mjs --out=<dir> [options]",
    "",
    "Options:",
    "  --out=<dir>                Evidence output directory (required)",
    "  --root=<dir>               Current product worktree root (default current worktree)",
    "  --old-root=<dir>           Sealed old root (or ZEROS_I1_OLD_ROOT); enables old/new alternation",
    "  --chrome=<path>            Chrome/Edge executable (or ZEROS_I1_CHROME / auto-detect)",
    "  --nic-bin=<path>           zeros-nic binary (or ZEROS_I1_NIC_BIN; per-variant auto-discovery otherwise)",
    "  --workloads=<list>         Workload ids, or all (default all)",
    "  --variants=old,new         Variant list (default old,new when old-root set, else new)",
    "  --first=old|new            First variant in alternating old/new rounds (default old when selected)",
    "  --profile=single|hot       single: 1 round/0 warmup/1 scored; hot: 5/5/30",
    "  --rounds=<n>               Override rounds",
    "  --warmup=<n>               Override warmup samples per workload per run",
    "  --scored=<n>               Override scored samples per workload per run",
    "  --width=<n> --height=<n>   Chrome window (default 1280x900, both <=2048, headed)",
    "  --debug-port=<n>           CDP port (default 9421; must not collide with 5181/8765/8766/5173)",
    "  --key-delay=<ms>           Per-key CDP delay (default 0)",
    "  --pre-enter-delay=<ms>     Pause after typing before Enter (default 120)",
    "  --normal-timeout=<ms>      Page command timeout (default 15000)",
    "  --controlled-link=detect|virtual-time",
    "                             detect: capability/precondition detection only; never fabricates a transfer (default)",
    "                             virtual-time: deterministic virtual-time guest-only diagnostic, not real-time/fixed-env pass evidence",
    "  --limit-runs=<n>           Debug only: limit planned variant runs (incomplete evidence)",
    "  --generated-at=<iso>       Fixed generatedAt timestamp",
    "  --plan-only                Write plan.json only; no filesystem validation/browser/ports",
    "  --dry-run                  Validate paths/binaries/capabilities; no browser/ports/sockets",
    "  --help                     Show this help",
    "",
    `Workloads: ${I1_NETWORK_WORKLOAD_IDS.join(", ")}`,
    "Fixed ports: 5181 (Vite), 8765 (single NAS), 8766 (NIC virtual), 5173 forbidden; debug-port must not collide.",
    "True 20 ms RTT / 0 loss / 100 Mbit/s controlled impairment is NOT faked: detect mode records",
    "  detected blockers (controlled-link-impairment-unavailable, window-insufficient) or preconditions met",
    "  (TcpMaxWindow >= BDP 250000 B) and never claims a transfer it did not run.",
    "Raw samples retained; failed/blocked samples are null (never zero-filled); SHA256SUMS covers evidence; UTF-8 without NUL.",
  ].join("\n");
}

/* ------------------------------ statistics -------------------------------- */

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

export function computeThroughputMibS(payloadBytes, elapsedMs) {
  if (!Number.isFinite(payloadBytes) || payloadBytes <= 0 || !Number.isFinite(elapsedMs) || elapsedMs <= 0) return null;
  return (payloadBytes / MIB) / (elapsedMs / 1000);
}

export function computeThroughputMbitS(payloadBytes, elapsedMs) {
  if (!Number.isFinite(payloadBytes) || payloadBytes <= 0 || !Number.isFinite(elapsedMs) || elapsedMs <= 0) return null;
  return (payloadBytes * 8) / (elapsedMs / 1000) / 1e6;
}

export function computeBdpBytes(rttMs, linkMbit) {
  if (!Number.isFinite(rttMs) || rttMs < 0 || !Number.isFinite(linkMbit) || linkMbit <= 0) return null;
  return (linkMbit * 1e6 * rttMs) / 1000 / 8;
}

export function serializationMsForBytes(bytes, linkMbit) {
  if (!Number.isFinite(bytes) || bytes < 0 || !Number.isFinite(linkMbit) || linkMbit <= 0) return null;
  return (bytes * 8) / (linkMbit * 1e6) * 1000;
}

/* --------------------------- virtual link helper --------------------------- */

export function createVirtualLinkState(options = {}) {
  const rttMs = options.rttMs ?? I1_NETWORK_CONTROLLED_LINK_CONSTANTS.rttMs;
  const linkMbit = options.linkMbit ?? I1_NETWORK_CONTROLLED_LINK_CONSTANTS.linkMbit;
  const loss = options.loss ?? I1_NETWORK_CONTROLLED_LINK_CONSTANTS.loss;
  if (!Number.isFinite(rttMs) || rttMs < 0) throw new Error("rttMs must be >= 0");
  if (!Number.isFinite(linkMbit) || linkMbit <= 0) throw new Error("linkMbit must be > 0");
  if (!Number.isFinite(loss) || loss < 0 || loss > 1) throw new Error("loss must be in [0,1]");
  return {
    rttMs,
    linkMbit,
    loss,
    oneWayMs: rttMs / 2,
    nextFree: Object.create(null),
    reservedFrames: 0,
    reservedBytes: 0,
    droppedFrames: 0,
  };
}

export function planVirtualTransmission(link, direction, bytes, nowMs, options = {}) {
  if (!Number.isFinite(bytes) || bytes <= 0) throw new Error("frame bytes must be > 0");
  if (!Number.isFinite(nowMs) || nowMs < 0) throw new Error("nowMs must be >= 0");
  const serializationMs = serializationMsForBytes(bytes, link.linkMbit);
  const startAt = Math.max(nowMs, link.nextFree[direction] ?? 0);
  const endAt = startAt + serializationMs;
  const dropped = options.drop === true;
  if (!dropped) link.nextFree[direction] = endAt;
  if (dropped) link.droppedFrames += 1;
  else {
    link.reservedFrames += 1;
    link.reservedBytes += bytes;
  }
  return {
    direction,
    bytes,
    serializationMs,
    startAt,
    endAt,
    isWireEnd: false,
    deliveryAt: endAt + link.oneWayMs,
    dropped,
  };
}

function frameTcpInfo(entry) {
  if (entry?.tcp !== undefined && entry.tcp !== null) return entry.tcp;
  if (entry?.frame instanceof Uint8Array) {
    const info = parseTcpFrame(entry.frame);
    return info === null ? null : { seq: info.seq, ack: info.ack, flags: info.flags, payloadLength: info.payload.length };
  }
  return null;
}

export function computeFirstFlightStopAndWait(frames) {
  const list = Array.isArray(frames) ? frames : [];
  const clientData = [];
  for (const entry of list) {
    if (entry?.from !== "client") continue;
    const info = frameTcpInfo(entry);
    if (info !== null && (info.payloadLength ?? 0) > 0) {
      clientData.push({ seq: info.seq, len: info.payloadLength, sentAt: entry.sentAt, at: entry.at });
    }
  }
  if (clientData.length === 0) return { firstFlightSegments: 0, stopAndWait: null, dataSegments: 0 };
  const first = clientData[0];
  const firstEnd = (first.seq + first.len) >>> 0;
  const firstSent = first.sentAt;
  let firstFlight = 0;
  for (const item of clientData) {
    if (item.sentAt > firstSent) break;
    firstFlight += 1;
  }
  let firstAckAt = null;
  for (const entry of list) {
    if (entry?.from !== "server") continue;
    const info = frameTcpInfo(entry);
    if (info === null) continue;
    if ((info.flags & 0x10) === 0) continue;
    if (((info.ack - firstEnd) >>> 0) < 0x80000000 && info.ack !== first.seq) {
      firstAckAt = entry.sentAt ?? entry.at;
      break;
    }
  }
  let beforeAck = 0;
  for (const item of clientData) {
    if (firstAckAt !== null && item.sentAt >= firstAckAt) break;
    beforeAck += 1;
  }
  const maxFirstFlight = Math.max(firstFlight, beforeAck);
  return {
    firstFlightSegments: firstFlight,
    dataSegmentsBeforeFirstAck: beforeAck,
    maxUnackedDataSegmentsObserved: maxFirstFlight,
    stopAndWait: maxFirstFlight < 2,
    dataSegments: clientData.length,
  };
}

/* ------------------------------- capabilities ------------------------------ */

function variantPaths(root) {
  const nasRoot = path.join(root, "ZerOS-PRO", "Hardware", "Nas", "Root");
  return {
    root,
    nasServer: path.join(root, "ZerOS-PRO", "Hardware", "Nas", "Server", "serve.mjs"),
    nasRoot,
    tempRoot: path.join(nasRoot, "temp"),
    tmpRoot: path.join(nasRoot, "tmp"),
    viteCli: path.join(root, "Toolchain", "node_modules", "vite", "bin", "vite.js"),
    debugFlag: path.join(nasRoot, "boot", "debug"),
    displayFlag: path.join(nasRoot, "boot", "display"),
    kernel: path.join(nasRoot, "kernel", "start"),
    osSh: path.join(nasRoot, "os", "sh"),
    tcpSource: path.join(root, "Driver", "Nic", "tcp.obr"),
    nicMainSource: path.join(root, "ZerOS-PRO", "Hardware", "Nic", "Server", "src", "main.rs"),
    nicZnc2Source: path.join(root, "ZerOS-PRO", "Hardware", "Nic", "Server", "src", "znc2.rs"),
    nicSwitchSource: path.join(root, "ZerOS-PRO", "Hardware", "Nic", "Server", "src", "switch.rs"),
    nicWireSource: path.join(root, "ZerOS-PRO", "Hardware", "Nic", "Server", "src", "wire.rs"),
    obrc: path.join(root, "Compiler", "ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc"),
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
    return true;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  return true;
}

function displayFixedBytes(width, height) {
  return Buffer.from([width & 255, (width >> 8) & 255, height & 255, (height >> 8) & 255]);
}

function displayAutoBytes() {
  return Buffer.from("auto\n", "utf8");
}

function displayBytesInfo(width, height, mode) {
  return mode === "fixed"
    ? { mode, width, height, bytes: displayFixedBytes(width, height).length, hex: displayFixedBytes(width, height).toString("hex") }
    : { mode: "auto", bytes: displayAutoBytes().length, hex: displayAutoBytes().toString("hex") };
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

function gitValue(root, args) {
  try {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8", timeout: 15000, windowsHide: true });
    return result.status === 0 ? cleanText(result.stdout).trim() : null;
  } catch {
    return null;
  }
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

function findNicBinaryForRoot(options, root, variant) {
  if (typeof options.nicBin === "string" && options.nicBin.length > 0) {
    if (fs.existsSync(options.nicBin)) {
      return { path: path.resolve(options.nicBin), source: "explicit", variant, note: "explicit --nic-bin/ZEROS_I1_NIC_BIN used for this variant" };
    }
    return null;
  }
  const exe = process.platform === "win32" ? "zeros-nic.exe" : "zeros-nic";
  const candidates = [
    path.join(root, "ZerOS-PRO", "Hardware", "Nic", "Server", "target", "x86_64-pc-windows-gnu", "release", exe),
    path.join(root, "ZerOS-PRO", "Hardware", "Nic", "Server", "target", "release", exe),
    path.join(root, "Tools", "nic", exe),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return { path: candidate, source: "auto", variant, note: null };
  }
  return null;
}

export function detectTcpMaxWindow(root) {
  const file = variantPaths(root).tcpSource;
  if (!fs.existsSync(file)) return { available: false, maxWindowBytes: null, source: file, reason: "Driver/Nic/tcp.obr not found" };
  const text = fs.readFileSync(file, "utf8");
  const match = /const\s+long\s+TcpMaxWindow\s*=\s*(\d+)L/.exec(text);
  if (!match) return { available: false, maxWindowBytes: null, source: file, reason: "TcpMaxWindow constant not found" };
  return { available: true, maxWindowBytes: Number(match[1]), source: file, reason: null };
}

export function detectNicServerWireCapabilities(root) {
  const paths = variantPaths(root);
  const files = [paths.nicMainSource, paths.nicZnc2Source, paths.nicSwitchSource, paths.nicWireSource];
  const present = files.filter((file) => fs.existsSync(file));
  let combined = "";
  for (const file of present) combined += fs.readFileSync(file, "utf8");
  const helpMatch = /zeros-nic \[--addr[^\n"]*--wire ([^\n"]+)/.exec(combined);
  const helpWire = helpMatch ? helpMatch[1].trim() : null;
  const impairmentPatterns = [
    /--delay\b/, /--latency\b/, /--rate\b/, /--loss\b/, /--impair\b/, /--shaper\b/,
    /\bnetem\b/i, /token_bucket/i, /traffic[_-]?control/i, /rate[_-]?limit/i,
  ];
  const matched = impairmentPatterns.filter((pattern) => pattern.test(combined)).map((pattern) => pattern.source);
  const wireModes = [];
  if (/virtual/.test(combined)) wireModes.push("virtual");
  if (/virtual:/.test(combined)) wireModes.push("virtual:SEGMENT");
  if (/loopback/.test(combined)) wireModes.push("loopback");
  if (/udp:/.test(combined)) wireModes.push("udp:HOST:PORT");
  if (/"radio"|radio\b/.test(combined)) wireModes.push("radio");
  const znc2 = fs.existsSync(paths.nicZnc2Source) ? fs.readFileSync(paths.nicZnc2Source, "utf8") : "";
  const maxFrame = /const MAX_FRAME_BYTES: u64 = ([^;]+);/.exec(znc2);
  const maxBatch = /const MAX_BATCH_BYTES: u64 = ([^;]+);/.exec(znc2);
  const maxPackets = /const MAX_PACKETS: u64 = ([^;]+);/.exec(znc2);
  return {
    root,
    sourceFilesPresent: present.map((file) => path.basename(file)),
    sourceFilesMissing: files.filter((file) => !fs.existsSync(file)).map((file) => path.basename(file)),
    helpWire,
    wireModes,
    impairmentOptionsSupported: matched.length > 0,
    impairmentMatchedPatterns: matched,
    supportsRttLossRateImpairment: matched.length > 0,
    maxFrameBytesExpr: maxFrame ? maxFrame[1].trim() : null,
    maxBatchBytesExpr: maxBatch ? maxBatch[1].trim() : null,
    maxPacketsExpr: maxPackets ? maxPackets[1].trim() : null,
    note: matched.length > 0
      ? "NIC server sources expose shaping options; detection scans server sources for explicit delay/rate/loss options."
      : "NIC reference wire forwards Ethernet frames through VirtualSwitch with no delay/loss/rate impairment options; detection scans server sources for explicit shaping options.",
  };
}

export function detectControlledLinkCapability(options, roots = []) {
  const uniqueRoots = [...new Set(roots.filter(Boolean))];
  const perRoot = {};
  let minMaxWindow = null;
  let allMaxWindowsDetected = uniqueRoots.length > 0;
  let allImpairmentSupported = uniqueRoots.length > 0;
  for (const root of uniqueRoots) {
    const maxWindow = detectTcpMaxWindow(root);
    const nic = detectNicServerWireCapabilities(root);
    perRoot[root] = { maxWindow, nic };
    if (maxWindow.available) {
      minMaxWindow = minMaxWindow === null ? maxWindow.maxWindowBytes : Math.min(minMaxWindow, maxWindow.maxWindowBytes);
    } else {
      allMaxWindowsDetected = false;
    }
    if (!nic.impairmentOptionsSupported) allImpairmentSupported = false;
  }
  const bdpBytes = computeBdpBytes(
    I1_NETWORK_CONTROLLED_LINK_CONSTANTS.rttMs,
    I1_NETWORK_CONTROLLED_LINK_CONSTANTS.linkMbit,
  );
  const maxWindowBytes = minMaxWindow;
  const windowSufficient = allMaxWindowsDetected && maxWindowBytes !== null && maxWindowBytes >= bdpBytes;
  const impairmentAvailable = allImpairmentSupported;
  const hostTrafficControl = {
    attempted: false,
    available: false,
    requiredPrivilege: "elevated OS network QoS/traffic-control (Windows netsh/New-NetQosPolicy or equivalent) or a NIC wire shaper",
    reason: "host traffic control requires elevated privileges and alters host networking; this probe refuses to modify host networking or fake 20 ms / 100 Mbit/s with sleeps or synthetic loops",
  };
  const blockers = [];
  if (!impairmentAvailable && !hostTrafficControl.available) blockers.push("controlled-link-impairment-unavailable");
  if (!windowSufficient) blockers.push("window-insufficient");
  return {
    workloadId: "network-rtt20-100mbit-16mib",
    required: {
      payloadBytes: I1_NETWORK_CONTROLLED_LINK_CONSTANTS.payloadBytes,
      rttMs: I1_NETWORK_CONTROLLED_LINK_CONSTANTS.rttMs,
      loss: I1_NETWORK_CONTROLLED_LINK_CONSTANTS.loss,
      linkMbit: I1_NETWORK_CONTROLLED_LINK_CONSTANTS.linkMbit,
      bdpBytes,
      window: "sufficient (receive window >= BDP)",
    },
    detected: {
      maxWindowBytes,
      maxWindowSource: uniqueRoots.length === 1 ? perRoot[uniqueRoots[0]].maxWindow : Object.fromEntries(uniqueRoots.map((root) => [root, perRoot[root].maxWindow])),
      windowSufficient,
      bdpBytes,
      requiredWindowBytes: I1_NETWORK_CONTROLLED_LINK_CONSTANTS.requiredWindowBytes,
      nicImpairmentSupported: impairmentAvailable,
      nicWireModes: [...new Set(Object.values(perRoot).flatMap((item) => item.nic.wireModes))],
      hostTrafficControl,
    },
    perRoot,
    blockers,
    blockerDetails: blockers.map((code) => I1_NETWORK_BLOCKERS[code]),
    mode: options?.controlledLink ?? "detect",
    virtualTimeHarnessAvailable: true,
    virtualTimeHarnessBasis: I1_NETWORK_HARNESSES["virtual-time-emulation"],
    realControlledHarnessAvailable: impairmentAvailable || hostTrafficControl.available,
    honestVerdict: blockers.length === 0
      ? "real controlled-link preconditions detected (NIC shaping options and product window >= BDP); a real shaped transfer run is required for acceptance evidence and detect mode does not fabricate one"
      : "blocked honestly: fixed environment has no real controlled impairment and/or product TCP window is below BDP; no fake 20ms/100Mbit claim",
    note: "Detection reads NIC server sources and Driver/Nic/tcp.obr only; it opens no sockets, modifies no host networking and launches nothing.",
  };
}

function analyzeRootCapabilities(root, options, plan) {
  const paths = variantPaths(root);
  const nicBin = findNicBinaryForRoot(options, root, plan.variants.find((variant) => (variant === "old" ? options.oldRoot : options.root) === root) ?? "new");
  const apps = {
    netecho: {
      guestPath: "/app/netecho",
      hostFile: hostPathForGuest(root, "/app/netecho"),
      present: fs.existsSync(hostPathForGuest(root, "/app/netecho")),
    },
    ping: {
      guestPath: "/bin/ping",
      hostFile: hostPathForGuest(root, "/bin/ping"),
      present: fs.existsSync(hostPathForGuest(root, "/bin/ping")),
    },
    optionalNetfetch: {
      guestPath: "/app/nethttp/fetch",
      hostFile: hostPathForGuest(root, "/app/nethttp/fetch"),
      present: fs.existsSync(hostPathForGuest(root, "/app/nethttp/fetch")),
    },
  };
  return {
    root,
    exists: fs.existsSync(root),
    nasServer: fs.existsSync(paths.nasServer),
    viteCli: fs.existsSync(paths.viteCli),
    obrc: fs.existsSync(paths.obrc),
    debugFlag: flagInfo(paths.debugFlag),
    displayFlag: flagInfo(paths.displayFlag),
    kernel: kernelInfo(root),
    apps,
    tcp: detectTcpMaxWindow(root),
    nicWire: detectNicServerWireCapabilities(root),
    nicBinary: nicBin,
    nicBinaryPresent: nicBin !== null,
    nicBinarySource: nicBin?.source ?? null,
    nicBinarySha256: nicBin !== null && fs.existsSync(nicBin.path) ? sha256File(nicBin.path) : null,
  };
}

/* ------------------------------ plan and dry-run --------------------------- */

export function buildNetworkPlan(options) {
  const selection = resolveSelectedWorkloads(options.workloads ?? "all");
  const variants = Array.isArray(options.variants) && options.variants.length > 0 ? options.variants : ["new"];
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
  const controlledLinkMode = options.controlledLink ?? "detect";
  if (controlledLinkMode !== "detect" && controlledLinkMode !== "virtual-time") throw new Error("controlledLink must be detect or virtual-time");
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
  const workloads = {};
  for (const id of selection) {
    const def = I1_NETWORK_WORKLOADS[id];
    const metadata = {
      id: def.id,
      title: def.title,
      metric: def.metric,
      metricField: def.metricField,
      unit: def.unit,
      harness: id === "network-rtt20-100mbit-16mib" ? (controlledLinkMode === "virtual-time" ? "virtual-time-emulation" : "controlled-link-detect") : def.harness,
      threshold: def.threshold,
      requiresNic: def.requiresNic,
      requiresHostControl: def.requiresHostControl === true,
      requiresPageRuntime: def.requiresPageRuntime === true,
      basis: id === "network-rtt20-100mbit-16mib"
        ? (controlledLinkMode === "virtual-time" ? I1_NETWORK_HARNESSES["virtual-time-emulation"] : I1_NETWORK_HARNESSES["controlled-link-detect"])
        : def.basis,
    };
    if (def.cells !== undefined) metadata.cells = def.cells;
    if (def.load !== undefined) metadata.load = def.load;
    if (def.payloadBytes !== undefined) metadata.payloadBytes = def.payloadBytes;
    if (def.throughput !== undefined) metadata.throughput = def.throughput;
    workloads[id] = Object.freeze(metadata);
  }
  const requiresNic = selection.some((id) => I1_NETWORK_WORKLOADS[id].requiresNic === true);
  const requiresPageRuntime = selection.some((id) => id === "network-silent-destination" || I1_NETWORK_WORKLOADS[id].requiresPageRuntime === true);
  const rttActive = selection.includes("network-rtt20-100mbit-16mib") && controlledLinkMode === "virtual-time";
  const rttBlocked = selection.includes("network-rtt20-100mbit-16mib") && controlledLinkMode === "detect";
  const anyRuntimeSession = selection.some((id) => id !== "network-rtt20-100mbit-16mib" && I1_NETWORK_WORKLOADS[id].requiresPageRuntime === true);
  return {
    schema: I1_NETWORK_PLAN_SCHEMA,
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
    controlledLinkMode,
    totalPlannedSamples: runs.length * selection.length * (warmup + scored),
    totalPlannedVerifications: runs.length * selection.length,
    runs,
    gates: {
      hotRoundsMin: I1_NETWORK_GATES.hotRoundsMin,
      warmupPerRoundMin: I1_NETWORK_GATES.warmupPerRoundMin,
      scoredPerRoundMin: I1_NETWORK_GATES.scoredPerRoundMin,
      hotProfileSatisfied: options.profile === "hot"
        && rounds >= I1_NETWORK_GATES.hotRoundsMin
        && warmup >= I1_NETWORK_GATES.warmupPerRoundMin
        && scored >= I1_NETWORK_GATES.scoredPerRoundMin,
    },
    fixedPorts: { ...I1_NETWORK_FIXED_PORTS },
    runtime: {
      anySession: anyRuntimeSession,
      requiresNic,
      requiresPageRuntime,
      requiresHostControl: selection.includes("network-internal-64mib-throughput"),
      rttActiveVirtualTime: rttActive,
      rttBlockedByDetect: rttBlocked,
      chrome: { headed: true, width: options.width, height: options.height, maxDimension: MAX_DIMENSION, cleanTemporaryProfile: true, foreground: true },
      trace: { debugFlagValue: 0, statusOnly: true, traceOffForScoring: true, flagsRestoredInFinally: true },
      note: "Headed Chrome <=2K, Vite 5181, single NAS 8765 and NIC 8766 are used only in run mode; virtual-time diagnostic 20ms/100Mbit mode is guest-only and not real-time fixed-environment evidence.",
    },
    workloads,
    bases: {
      nicWire: I1_NETWORK_BASES.nicWire,
      guestPage: I1_NETWORK_BASES.guestPage,
      hostControl: I1_NETWORK_BASES.hostControl,
      internalWireTransfer: I1_NETWORK_BASES.internalWireTransfer,
      controlledLink: controlledLinkMode === "virtual-time" ? I1_NETWORK_HARNESSES["virtual-time-emulation"] : I1_NETWORK_HARNESSES["controlled-link-detect"],
      silentCells: I1_NETWORK_SILENT_CELLS,
    },
  };
}

export function buildDryRunReport(options) {
  const plan = buildNetworkPlan({
    workloads: options.workloads,
    variants: options.variants,
    first: options.first,
    rounds: options.rounds,
    warmup: options.warmup,
    scored: options.scored,
    profile: options.profile,
    controlledLink: options.controlledLink,
    generatedAt: options.generatedAt,
    width: options.width,
    height: options.height,
  });
  const roots = [...new Set(plan.variants.map((variant) => (variant === "old" ? options.oldRoot : options.root)).filter(Boolean))];
  const rootChecks = {};
  for (const root of roots) {
    rootChecks[root] = analyzeRootCapabilities(root, options, plan);
  }
  const controlledLink = detectControlledLinkCapability(options, roots);
  const neededNicRoots = roots.filter(() => plan.runtime.requiresNic);
  const nicChecks = roots.map((root) => {
    const info = rootChecks[root];
    return {
      root,
      variant: plan.variants.find((variant) => (variant === "old" ? options.oldRoot : options.root) === root) ?? null,
      needed: plan.runtime.requiresNic,
      binary: info.nicBinary,
      present: info.nicBinaryPresent,
    };
  });
  const silentSelected = plan.selection.includes("network-silent-destination");
  const silentApps = roots.map((root) => ({
    root,
    netecho: rootChecks[root].apps.netecho,
    ping: rootChecks[root].apps.ping,
  }));
  const checks = {
    rootExists: roots.length > 0 && roots.every((root) => rootChecks[root].exists === true),
    nasServerPresent: roots.length > 0 && roots.every((root) => rootChecks[root].nasServer === true),
    viteCliPresent: roots.length > 0 && roots.every((root) => rootChecks[root].viteCli === true),
    chromePresent: options.chrome !== null && fs.existsSync(options.chrome),
    oldRootProvidedWhenOldSelected: !plan.variants.includes("old") || options.oldRoot !== null,
    nicBinaryAvailableWhenNeeded: !plan.runtime.requiresNic || nicChecks.every((item) => item.present === true),
    silentGuestAppsAvailableWhenNeeded: !silentSelected || silentApps.every((item) => item.netecho.present === true && item.ping.present === true),
    controlledLinkHonestyRecorded: controlledLink.honestVerdict.length > 0 && Array.isArray(controlledLink.blockers),
    rttDetectBlockerRecorded: !plan.selection.includes("network-rtt20-100mbit-16mib")
      || plan.controlledLinkMode !== "detect"
      || controlledLink.blockers.every((code) => Object.hasOwn(I1_NETWORK_BLOCKERS, code)),
    windowConditionExplicit: typeof controlledLink.detected.windowSufficient === "boolean"
      && controlledLink.detected.bdpBytes === 250000,
    fixedPortsRecorded: plan.fixedPorts.preview === 5181 && plan.fixedPorts.nas === 8765 && plan.fixedPorts.nic === 8766 && plan.fixedPorts.forbiddenPreview === 5173,
  };
  return {
    schema: I1_NETWORK_DRY_RUN_SCHEMA,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    ok: Object.values(checks).every((value) => value === true),
    options: {
      root: options.root,
      oldRoot: options.oldRoot,
      chrome: options.chrome,
      nicBin: options.nicBin,
      workloads: options.workloads,
      variants: plan.variants,
      first: plan.first,
      profile: options.profile,
      rounds: plan.rounds,
      warmup: plan.warmup,
      scored: plan.scored,
      width: options.width,
      height: options.height,
      debugPort: options.debugPort,
      controlledLink: options.controlledLink,
    },
    plan,
    checks,
    roots: rootChecks,
    nicBinaries: nicChecks,
    nicRootsNeeded: neededNicRoots.length,
    silentGuestApps: silentApps,
    controlledLink,
    blockers: {
      "network-rtt20-100mbit-16mib": plan.selection.includes("network-rtt20-100mbit-16mib")
        ? (plan.controlledLinkMode === "virtual-time"
          ? {
              mode: "virtual-time",
              realBasis: false,
              fixedEnvironmentEligible: false,
              detectedBlockers: controlledLink.blockers,
              note: "virtual-time diagnostic runs real compiled guest TCP stack on a deterministic 20ms/0-loss/100Mbit virtual wire; it is not real wall clock and never claims a real fixed-environment pass; window-insufficient is recorded if detected.",
            }
          : {
              mode: "detect",
              blockers: controlledLink.blockers.map((code) => I1_NETWORK_BLOCKERS[code]),
              note: "detect mode performs capability detection only; planned samples are retained as status=blocked, value=null, measured=null, maxSuccess=null with detected blockers/preconditions; no 20ms/100Mbit faking.",
            })
        : null,
    },
    harnesses: I1_NETWORK_HARNESSES,
    bases: plan.bases,
    note: I1_NETWORK_DRY_RUN_NOTE,
  };
}

/* --------------------------- ZNC2 wire helpers ----------------------------- */

const U64_MASK = (1n << 64n) - 1n;

function writeU64Le(target, at, value) {
  let remaining = BigInt(value) & U64_MASK;
  for (let index = 0; index < 8; index += 1) {
    target[at + index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
}

export function readU64Le(bytes, at = 0) {
  let value = 0n;
  for (let index = 0; index < 8; index += 1) {
    value |= BigInt(bytes[at + index] ?? 0) << BigInt(index * 8);
  }
  return value;
}

export const ZNC2_OPS = Object.freeze({
  link: 1,
  tx: 2,
  rx: 3,
  stats: 4,
  txQueue: 5,
  rxQueue: 6,
  statsQueue: 7,
});
export const ZNC2_STATUS = Object.freeze({ ok: 0, invalid: 1, again: 7, small: 11, lost: 15 });

export function encodeZnc2Config(config) {
  const frameBytes = config?.frameBytes ?? I1_NETWORK_CONTROLLED_LINK_CONSTANTS.referenceTransferFrameBytes;
  const batchBytes = config?.batchBytes ?? I1_NETWORK_CONTROLLED_LINK_CONSTANTS.referenceTransferBatchBytes;
  const packets = config?.packets ?? I1_NETWORK_CONTROLLED_LINK_CONSTANTS.referenceTransferPackets;
  const rxQueues = config?.rxQueues ?? I1_NETWORK_CONTROLLED_LINK_CONSTANTS.referenceTransferQueues;
  const txQueues = config?.txQueues ?? I1_NETWORK_CONTROLLED_LINK_CONSTANTS.referenceTransferQueues;
  const endpoint = config?.endpoint ?? 1;
  const generation = config?.generation ?? 1;
  const out = new Uint8Array(68);
  writeU64Le(out, 0, 4);
  out.set(Buffer.from("ZNC2", "ascii"), 8);
  writeU64Le(out, 12, endpoint);
  writeU64Le(out, 20, generation);
  writeU64Le(out, 28, frameBytes);
  writeU64Le(out, 36, batchBytes);
  writeU64Le(out, 44, packets);
  writeU64Le(out, 52, rxQueues);
  writeU64Le(out, 60, txQueues);
  return out;
}

export function encodeZnc2Batch(frames) {
  let total = 0;
  for (const frame of frames) {
    if (!(frame instanceof Uint8Array) || frame.length === 0) throw new Error("ZNC2 batch frames must be non-empty Uint8Array");
    total += 8 + frame.length;
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const frame of frames) {
    writeU64Le(out, at, frame.length);
    at += 8;
    out.set(frame, at);
    at += frame.length;
  }
  return out;
}

export function parseZnc2Batch(batch) {
  const frames = [];
  let at = 0;
  while (at < batch.length) {
    if (at + 8 > batch.length) throw new Error(`truncated ZNC2 batch length at ${String(at)}`);
    const length = Number(readU64Le(batch, at));
    at += 8;
    if (!Number.isSafeInteger(length) || length < 1 || at + length > batch.length) {
      throw new Error(`invalid ZNC2 batch frame length ${String(length)} at ${String(at)}`);
    }
    frames.push(batch.subarray(at, at + length));
    at += length;
  }
  return frames;
}

export function encodeZnc2LinkRequest() {
  const out = new Uint8Array(8);
  writeU64Le(out, 0, ZNC2_OPS.link);
  return out;
}

export function encodeZnc2TxRequest(framesOrBatch) {
  const batch = framesOrBatch?.batch instanceof Uint8Array
    ? framesOrBatch.batch
    : (Array.isArray(framesOrBatch) ? encodeZnc2Batch(framesOrBatch) : framesOrBatch);
  if (!(batch instanceof Uint8Array) || batch.length === 0) throw new Error("TX batch must be non-empty");
  const out = new Uint8Array(16 + batch.length);
  writeU64Le(out, 0, ZNC2_OPS.tx);
  writeU64Le(out, 8, batch.length);
  out.set(batch, 16);
  return out;
}

export function encodeZnc2RxRequest(limit, waitMs = 0) {
  const out = new Uint8Array(waitMs > 0 ? 24 : 16);
  writeU64Le(out, 0, ZNC2_OPS.rx);
  writeU64Le(out, 8, limit);
  if (waitMs > 0) writeU64Le(out, 16, waitMs);
  return out;
}

export function encodeZnc2StatsRequest() {
  const out = new Uint8Array(8);
  writeU64Le(out, 0, ZNC2_OPS.stats);
  return out;
}

export function decodeZnc2LinkReply(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 40) return { ok: false, status: bytes?.[0] === undefined ? null : Number(readU64Le(bytes, 0)), reason: "short-link-reply" };
  const status = Number(readU64Le(bytes, 0));
  if (status !== ZNC2_STATUS.ok) return { ok: false, status, link: null };
  return {
    ok: true,
    status,
    link: {
      up: Number(readU64Le(bytes, 8)) === 1,
      mtu: readU64Le(bytes, 16),
      mac: readU64Le(bytes, 24),
      internal: Number(readU64Le(bytes, 32)) !== 0,
    },
  };
}

export function decodeZnc2TxReply(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 16) return { ok: false, status: bytes?.[0] === undefined ? null : Number(readU64Le(bytes, 0)), sent: null };
  const status = Number(readU64Le(bytes, 0));
  return { ok: status === ZNC2_STATUS.ok, status, sent: Number(readU64Le(bytes, 8)) };
}

export function decodeZnc2RxReply(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 8) return { ok: false, status: null, batch: null, frames: null, reason: "short-rx-reply" };
  const status = Number(readU64Le(bytes, 0));
  if (status !== ZNC2_STATUS.ok) return { ok: false, status, batch: null, frames: null };
  if (bytes.length < 16) return { ok: false, status, batch: null, frames: null, reason: "short-rx-batch-header" };
  const batchLength = Number(readU64Le(bytes, 8));
  if (!Number.isSafeInteger(batchLength) || batchLength < 1 || 16 + batchLength > bytes.length) {
    return { ok: false, status, batch: null, frames: null, reason: "invalid-rx-batch-length" };
  }
  const batch = bytes.subarray(16, 16 + batchLength);
  let frames;
  try {
    frames = parseZnc2Batch(batch);
  } catch (error) {
    return { ok: false, status, batch: null, frames: null, reason: error.message };
  }
  return { ok: true, status, batch, frames, sourceBuffer: bytes.buffer };
}

export function decodeZnc2StatsReply(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 40) return { ok: false, status: null };
  const status = Number(readU64Le(bytes, 0));
  if (status !== ZNC2_STATUS.ok) return { ok: false, status };
  return {
    ok: true,
    status,
    txFrames: readU64Le(bytes, 8),
    rxFrames: readU64Le(bytes, 16),
    dropped: readU64Le(bytes, 24),
    backlog: readU64Le(bytes, 32),
  };
}

export function deterministicPayloadByte(index, seed = 0x5a) {
  return ((index * 31 + (seed & 0xff) * 17 + 7) % 251) & 0xff;
}

export function makeDeterministicFrame(length, options = {}) {
  if (!Number.isSafeInteger(length) || length < 14) throw new Error("Ethernet frame length must be >= 14");
  const seed = options.seed ?? 0x5a;
  const dstMac = options.dstMac ?? Uint8Array.from([0x02, 0x00, 0x00, 0x00, 0x00, 0x22]);
  const srcMac = options.srcMac ?? Uint8Array.from([0x02, 0x00, 0x00, 0x00, 0x00, 0x11]);
  const etherType = options.etherType ?? 0x88b5;
  const frame = new Uint8Array(length);
  frame.set(dstMac, 0);
  frame.set(srcMac, 6);
  frame[12] = (etherType >>> 8) & 0xff;
  frame[13] = etherType & 0xff;
  for (let index = 14; index < length; index += 1) {
    frame[index] = deterministicPayloadByte(index - 14, seed);
  }
  // Never emit an all-zero payload for the fixture.
  if (length > 14 && frame[14] === 0) frame[14] = 0x5a;
  return frame;
}

export function makeDeterministic64MiBPayload(seed = 0x5a) {
  const buffer = Buffer.allocUnsafe(64 * MIB);
  const base = deterministicPayloadByte;
  for (let octet = 0; octet < buffer.length; octet += 1) {
    buffer[octet] = base(octet, seed);
  }
  return buffer;
}

/* ------------------------------ NIC peer ---------------------------------- */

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

export function createNicPeerState(mode = "echo") {
  return {
    mode,
    connected: false,
    framesReceived: 0,
    arpRequests: 0,
    arpReplies: 0,
    icmpReplies: 0,
    udpEchoes: 0,
    ignoredSilent: 0,
    otherFrames: 0,
    errors: 0,
    lastActivityAt: null,
    peerMac: "20:00:00:00:00:01",
    peerIp: "10.0.0.1",
  };
}

export function nicPeerFrameReply(etherFrame, state) {
  const ether = etherFrame;
  if (!(ether instanceof Uint8Array) || ether.length < 14) return null;
  const mode = state.mode ?? "echo";
  if (mode === "silent") {
    state.ignoredSilent += 1;
    state.otherFrames += 1;
    return null;
  }
  const guestMac = Array.from(ether.subarray(6, 12));
  const type = peerU16(ether, 12);
  if (type === 0x0806 && ether.length >= 42) {
    if (peerU16(ether, 20) !== 1 || peerU32(ether, 38) !== PEER_IP) return null;
    state.arpRequests += 1;
    state.arpReplies += 1;
    return peerArpReply(ether, guestMac);
  }
  if (mode === "arp-only") {
    state.otherFrames += 1;
    return null;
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
    this.chain = Promise.resolve();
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
        await sleep(100);
      }
    }
    return false;
  }

  request(payload, timeoutMs = 3000) {
    const run = async () => {
      if (this.ws === null) throw new Error("peer socket closed");
      return await new Promise((resolve, reject) => {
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
    };
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => {});
    return next;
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
    try { this.ws?.close(); } catch { /* ignore */ }
    try { await Promise.race([this.loopPromise, sleep(500)]); } catch { /* ignore */ }
    this.state.connected = false;
  }

  snapshot() {
    return { ...this.state };
  }
}

function encodeClientWsFrame(payload) {
  const length = payload.length;
  const headerLength = length < 126 ? 2 : (length <= 0xffff ? 4 : 10);
  const payloadStart = ((headerLength + 6 + 3) >> 2) << 2;
  const out = new Uint8Array(payloadStart + length + 3);
  const frameStart = payloadStart - 4 - headerLength;
  let at = frameStart;
  out[at] = 0x82;
  at += 1;
  if (length < 126) {
    out[at] = 0x80 | length;
    at += 1;
  } else if (length <= 0xffff) {
    out[at] = 0x80 | 126;
    at += 1;
    out[at] = (length >>> 8) & 0xff;
    out[at + 1] = length & 0xff;
    at += 2;
  } else {
    out[at] = 0x80 | 127;
    at += 1;
    let remaining = BigInt(length);
    for (let index = 7; index >= 0; index -= 1) {
      out[at + index] = Number(remaining & 0xffn);
      remaining >>= 8n;
    }
    at += 8;
  }
  const mask = [0x37, 0xfa, 0x21, 0x3d];
  out[at] = mask[0];
  out[at + 1] = mask[1];
  out[at + 2] = mask[2];
  out[at + 3] = mask[3];
  out.set(payload, payloadStart);
  const words = length >>> 2;
  if (words > 0 && ((out.byteOffset + payloadStart) & 3) === 0) {
    const maskWord = (mask[0] | (mask[1] << 8) | (mask[2] << 16) | (mask[3] << 24)) >>> 0;
    const view = new Uint32Array(out.buffer, out.byteOffset + payloadStart, words);
    for (let index = 0; index < words; index += 1) {
      view[index] = (view[index] ^ maskWord) >>> 0;
    }
  } else {
    for (let index = 0; index < words * 4; index += 1) {
      out[payloadStart + index] ^= mask[index & 3];
    }
  }
  for (let index = words * 4; index < length; index += 1) {
    out[payloadStart + index] ^= mask[index & 3];
  }
  return out.subarray(frameStart, payloadStart + length);
}

export class Znc2Endpoint {
  constructor(url, config) {
    this.url = url;
    this.config = config;
    this.socket = null;
    this.chain = Promise.resolve();
    this.pending = null;
    this.receive = new Uint8Array(0);
    this.receiveStart = 0;
    this.receiveEnd = 0;
    this.headBuffer = new Uint8Array(0);
    this.activeFrame = null;
    this.activeFrameMissing = 0;
    this.activeFrameTotal = 0;
    this.activeHeaderLength = 0;
    this.receivePool = [];
    this.receivePoolByBuffer = new Map();
    this.frameCache = new WeakMap();
    this.closed = false;
  }

  acquireReceiveBuffer(size) {
    for (let index = 0; index < this.receivePool.length; index += 1) {
      const candidate = this.receivePool[index];
      if (candidate.length >= size) {
        this.receivePool.splice(index, 1);
        return candidate;
      }
    }
    const buffer = new Uint8Array(size);
    this.receivePoolByBuffer.set(buffer.buffer, buffer);
    return buffer;
  }

  releaseReceiveBuffer(arrayBuffer) {
    const buffer = this.receivePoolByBuffer.get(arrayBuffer);
    if (buffer === undefined) return false;
    if (this.receivePool.includes(buffer)) return false;
    if (this.receivePool.length < 16) this.receivePool.push(buffer);
    return true;
  }

  async open(timeoutMs = 5000) {
    const parsed = new URL(this.url);
    if (parsed.protocol !== "ws:") throw new Error("ZNC2 URL must be ws://");
    const key = crypto.randomBytes(16).toString("base64");
    await new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: parsed.hostname, port: Number(parsed.port) }, () => {
        socket.write(
          `GET ${parsed.pathname}${parsed.search} HTTP/1.1\r\n`
          + `Host: ${parsed.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
          + `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        );
      });
      socket.setNoDelay(true);
      let handshake = Buffer.alloc(0);
      let ready = false;
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error("ZNC2 open timeout"));
      }, timeoutMs);
      socket.on("data", (chunk) => {
        if (!ready) {
          handshake = Buffer.concat([handshake, chunk]);
          const end = handshake.indexOf("\r\n\r\n");
          if (end < 0) return;
          const head = handshake.subarray(0, end).toString("latin1");
          if (!head.startsWith("HTTP/1.1 101")) {
            clearTimeout(timer);
            socket.destroy();
            reject(new Error("ZNC2 handshake failed"));
            return;
          }
          ready = true;
          clearTimeout(timer);
          this.socket = socket;
          const rest = handshake.subarray(end + 4);
          resolve();
          if (rest.length > 0) this.onData(rest);
          return;
        }
        this.onData(chunk);
      });
      socket.on("error", (error) => {
        if (!ready) clearTimeout(timer);
        reject(error);
        this.failPending(error instanceof Error ? error : new Error(String(error)));
      });
      socket.on("close", () => {
        this.closed = true;
        this.failPending(new Error("ZNC2 socket closed"));
      });
    });
    this.sendFrame(encodeZnc2Config(this.config));
    return this;
  }

  failPending(error) {
    const pending = this.pending;
    if (pending === null) return;
    this.pending = null;
    clearTimeout(pending.timer);
    pending.reject(error);
  }

  prepareFrame(message) {
    let frame = this.frameCache.get(message);
    if (frame === undefined) {
      frame = encodeClientWsFrame(message);
      if (message.length >= 65536) this.frameCache.set(message, frame);
    }
    return frame;
  }

  sendFrame(message) {
    if (this.socket === null || this.closed) throw new Error("ZNC2 socket closed");
    const frame = this.prepareFrame(message);
    this.socket.write(frame);
  }

  onData(chunk) {
    let source = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    let offset = 0;
    while (offset < source.length || this.activeFrame !== null) {
      if (this.activeFrame === null) {
        const needHead = this.headBuffer.length < 2 ? 2 - this.headBuffer.length : 0;
        if (needHead > 0) {
          const take = Math.min(needHead, source.length - offset);
          const next = new Uint8Array(this.headBuffer.length + take);
          next.set(this.headBuffer, 0);
          next.set(source.subarray(offset, offset + take), this.headBuffer.length);
          this.headBuffer = next;
          offset += take;
          if (this.headBuffer.length < 2) return;
        }
        const first = this.headBuffer[0];
        const second = this.headBuffer[1];
        let header = 2;
        let length = second & 0x7f;
        if (length === 126) {
          if (this.headBuffer.length < 4) {
            const need = 4 - this.headBuffer.length;
            const take = Math.min(need, source.length - offset);
            if (take > 0) {
              const next = new Uint8Array(this.headBuffer.length + take);
              next.set(this.headBuffer, 0);
              next.set(source.subarray(offset, offset + take), this.headBuffer.length);
              this.headBuffer = next;
              offset += take;
            }
            if (this.headBuffer.length < 4) return;
          }
          length = (this.headBuffer[2] << 8) | this.headBuffer[3];
          header = 4;
        } else if (length === 127) {
          if (this.headBuffer.length < 10) {
            const need = 10 - this.headBuffer.length;
            const take = Math.min(need, source.length - offset);
            if (take > 0) {
              const next = new Uint8Array(this.headBuffer.length + take);
              next.set(this.headBuffer, 0);
              next.set(source.subarray(offset, offset + take), this.headBuffer.length);
              this.headBuffer = next;
              offset += take;
            }
            if (this.headBuffer.length < 10) return;
          }
          let value = 0;
          for (let index = 0; index < 8; index += 1) value = value * 256 + this.headBuffer[2 + index];
          if (!Number.isSafeInteger(value)) {
            this.socket?.destroy();
            return;
          }
          length = value;
          header = 10;
        }
        if ((second & 0x80) !== 0) header += 4;
        const frame = this.acquireReceiveBuffer(header + length);
        frame.set(this.headBuffer, 0);
        this.activeFrame = frame;
        this.activeHeaderLength = header;
        this.activeFrameTotal = header + length;
        this.activeFrameMissing = header + length - this.headBuffer.length;
        this.headBuffer = new Uint8Array(0);
        continue;
      }
      if (this.activeFrameMissing > 0) {
        if (offset >= source.length) return;
        const take = Math.min(this.activeFrameMissing, source.length - offset);
        const writeAt = this.activeFrameTotal - this.activeFrameMissing;
        this.activeFrame.set(source.subarray(offset, offset + take), writeAt);
        this.activeFrameMissing -= take;
        offset += take;
        if (this.activeFrameMissing > 0) return;
      }
      const frame = this.activeFrame;
      const header = this.activeHeaderLength;
      const total = this.activeFrameTotal;
      const opcode = frame[0] & 0x0f;
      const payload = frame.subarray(header, total);
      this.activeFrame = null;
      this.activeHeaderLength = 0;
      this.activeFrameTotal = 0;
      if (opcode === 0x2) {
        const pending = this.pending;
        if (pending !== null) {
          this.pending = null;
          clearTimeout(pending.timer);
          pending.resolve(payload);
        }
      } else if (opcode === 0x8) {
        this.socket?.end();
      } else if (opcode === 0x9) {
        this.sendFrame(payload);
      }
    }
  }

  request(message, timeoutMs = 5000) {
    const run = async () => {
      if (this.socket === null || this.closed) throw new Error("ZNC2 socket closed");
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (this.pending !== null) this.pending = null;
          reject(new Error("ZNC2 request timeout"));
        }, timeoutMs);
        this.pending = { resolve, reject, timer };
        try {
          this.sendFrame(message);
        } catch (error) {
          this.pending = null;
          clearTimeout(timer);
          reject(error);
        }
      });
    };
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => {});
    return next;
  }

  async link() {
    const bytes = await this.request(encodeZnc2LinkRequest());
    return decodeZnc2LinkReply(bytes);
  }

  async txRequest(requestBytes, timeoutMs = 10000) {
    const bytes = await this.request(requestBytes, timeoutMs);
    return decodeZnc2TxReply(bytes);
  }

  async rx(limit, waitMs = 5000, timeoutMs = 15000) {
    const bytes = await this.request(encodeZnc2RxRequest(limit, waitMs), timeoutMs);
    return decodeZnc2RxReply(bytes);
  }

  async stats() {
    const bytes = await this.request(encodeZnc2StatsRequest());
    return decodeZnc2StatsReply(bytes);
  }

  close() {
    this.closed = true;
    try { this.socket?.destroy(); } catch { /* ignore */ }
    this.socket = null;
  }
}

/* ---------------------------- TCP frame parser ----------------------------- */

function put8(bytes, offset, value) {
  bytes[offset] = value & 255;
}
function put16be(bytes, offset, value) {
  bytes[offset] = (value >>> 8) & 255;
  bytes[offset + 1] = value & 255;
}
function put32be(bytes, offset, value) {
  bytes[offset] = (value >>> 24) & 255;
  bytes[offset + 1] = (value >>> 16) & 255;
  bytes[offset + 2] = (value >>> 8) & 255;
  bytes[offset + 3] = value & 255;
}
function get16be(bytes, offset) {
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}
function get32be(bytes, offset) {
  return (((bytes[offset] ?? 0) << 24) | ((bytes[offset + 1] ?? 0) << 16) | ((bytes[offset + 2] ?? 0) << 8) | (bytes[offset + 3] ?? 0)) >>> 0;
}
function fold16(sum) {
  let value = sum;
  while (value > 0xffff) value = (value & 0xffff) + (value >>> 16);
  return value;
}
function sumBytes(bytes, offset, length, acc = 0) {
  let sum = acc;
  let index = 0;
  while (index + 1 < length) {
    sum += get16be(bytes, offset + index);
    index += 2;
  }
  if (index < length) sum += (bytes[offset + index] ?? 0) << 8;
  return sum;
}
function putMacBE(bytes, offset, mac) {
  for (let index = 0; index < 6; index += 1) {
    bytes[offset + index] = Number((mac >> BigInt(40 - index * 8)) & 255n);
  }
}
function buildArpReplyVirtual(dstMac, dstIp, peerMac = 0x200000000001n, peerIp = 0x0a000001) {
  const frame = new Uint8Array(60);
  putMacBE(frame, 0, dstMac);
  putMacBE(frame, 6, peerMac);
  put16be(frame, 12, 0x0806);
  put16be(frame, 14, 1);
  put16be(frame, 16, 0x0800);
  put8(frame, 18, 6);
  put8(frame, 19, 4);
  put16be(frame, 20, 2);
  putMacBE(frame, 22, peerMac);
  put32be(frame, 28, peerIp);
  putMacBE(frame, 32, dstMac);
  put32be(frame, 38, dstIp);
  return frame;
}
export function parseTcpFrame(frame) {
  if (!(frame instanceof Uint8Array) || frame.length < 54 || get16be(frame, 12) !== 0x0800 || frame[23] !== 6) return null;
  const total = get16be(frame, 16);
  const header = ((frame[46] ?? 0) >> 4) * 4;
  if (header < 20 || total < 20 + header || frame.length < 14 + total) return null;
  const payloadLength = total - 20 - header;
  let mss = null;
  let option = 20;
  while (option < header) {
    const kind = frame[34 + option] ?? 0;
    if (kind === 0) break;
    if (kind === 1) {
      option += 1;
      continue;
    }
    if (option + 1 >= header) break;
    const length = frame[34 + option + 1] ?? 0;
    if (length < 2 || option + length > header) break;
    if (kind === 2 && length === 4) mss = get16be(frame, 34 + option + 2);
    option += length;
  }
  return {
    srcPort: get16be(frame, 34),
    dstPort: get16be(frame, 36),
    seq: get32be(frame, 38),
    ack: get32be(frame, 42),
    flags: frame[47] ?? 0,
    window: get16be(frame, 48),
    mss,
    payload: Uint8Array.from(frame.subarray(34 + header, 34 + header + payloadLength)),
  };
}
function parseArpFrame(frame) {
  if (!(frame instanceof Uint8Array) || frame.length < 42 || get16be(frame, 12) !== 0x0806) return null;
  return { op: get16be(frame, 20), senderIp: get32be(frame, 28), targetIp: get32be(frame, 38) };
}

/* ------------------------------- page hook -------------------------------- */

export function pageInstallExpression() {
  const raw = String.raw`(async () => {
    if (globalThis.__i1Network) {
      try { await globalThis.__i1Network.detach(); } catch (_) {}
    }
    const urls = performance.getEntriesByType('resource').map((entry) => entry.name);
    const traceUrl = urls.find((url) => url.includes('/Diagnostics/Host/TracePage.ts'));
    const boardUrl = urls.find((url) => url.includes('/Motherboard/Bootstrap/Motherboard.ts'));
    if (!traceUrl || !boardUrl) throw new Error('missing page modules');
    const traceMod = await import(traceUrl);
    const boardMod = await import(boardUrl);
    const traceStatus = traceMod.ZerOS.Hardware.Diagnostics.traceStatus;
    const page = boardMod.ZerOS.Hardware.Motherboard.Motherboard;
    const ScratchBaseBits = __SCRATCH_BASE_BITS__;
    const CapOut = __CAP_OUT__;
    const ErrCountBits = __ERR_COUNT_BITS__;
    const ErrRingBits = __ERR_RING_BITS__;
    const CapErr = __CAP_ERR__;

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

    const probe = {
      installedAt: performance.now(),
      errors: [],
      armed: false,
      generation: 0,
      beforePrompts: 0,
      enter: null,
      waitPrompt: null,
      keyListener: null,
    };

    probe.traceStatus = () => traceStatus();

    probe.startKeyHook = () => {
      if (probe.keyListener !== null) return true;
      probe.keyListener = (event) => {
        if (!probe.armed || event.key !== 'Enter' || event.repeat || probe.enter !== null) return;
        probe.enter = {
          at: performance.now(),
          ts: Number.isFinite(event.timeStamp) ? event.timeStamp : null,
        };
      };
      window.addEventListener('keydown', probe.keyListener, true);
      return true;
    };

    probe.snapshotCounts = async () => ({
      out: String(await readWord(ScratchBaseBits)),
      err: String(await readWord(ErrCountBits)),
    });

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

    probe.prepareTiming = () => {
      probe.generation += 1;
      const token = probe.generation;
      probe.beforePrompts = traceStatus().Prompts;
      probe.enter = null;
      probe.waitPrompt = null;
      probe.armed = true;
      probe.startKeyHook();
      (async () => {
        while (probe.generation === token) {
          let status = null;
          try { status = traceStatus(); } catch (error) { probe.errors.push('traceStatus: ' + String(error && error.message || error)); }
          if (status !== null && status.Prompts > probe.beforePrompts) {
            const at = performance.now();
            probe.armed = false;
            probe.waitPrompt = { at, prompts: status.Prompts, status: status.Status, trace: status };
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
      })();
      return { armed: true, beforePrompts: probe.beforePrompts };
    };

    probe.cancelTiming = () => {
      probe.generation += 1;
      probe.armed = false;
      return true;
    };

    probe.waitPromptState = () => probe.waitPrompt;
    probe.enterState = () => probe.enter;

    probe.detach = async () => {
      probe.generation += 1;
      probe.armed = false;
      if (probe.keyListener !== null) {
        window.removeEventListener('keydown', probe.keyListener, true);
        probe.keyListener = null;
      }
      return true;
    };

    globalThis.__i1Network = probe;
    probe.startKeyHook();
    return { ok: true, installedAt: probe.installedAt, trace: traceStatus(), errors: probe.errors };
  })()`;
  return raw
    .replace("__SCRATCH_BASE_BITS__", String(I1_NETWORK_CAPTURE.scratchBaseBits))
    .replace("__CAP_OUT__", String(I1_NETWORK_CAPTURE.capOut))
    .replace("__ERR_COUNT_BITS__", String(I1_NETWORK_CAPTURE.errCountBits))
    .replace("__ERR_RING_BITS__", String(I1_NETWORK_CAPTURE.errRingBits))
    .replace("__CAP_ERR__", String(I1_NETWORK_CAPTURE.capErr));
}

/* ------------------------------ CDP helpers -------------------------------- */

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

/* --------------------------- process/port helpers -------------------------- */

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
    } catch { /* retry */ }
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
  logs[name] = "";
  child.on("error", (error) => {
    child.__spawnError = error;
    logs[name] = `${logs[name] ?? ""}\n[spawn error] ${cleanText(error.message)}\n`;
  });
  child.stdout?.on("data", (chunk) => {
    logs[name] += cleanText(chunk.toString());
  });
  child.stderr?.on("data", (chunk) => {
    logs[name] += cleanText(chunk.toString());
  });
  processes.push({ name, child });
  return child;
}

function killProcessTree(pid) {
  if (pid === undefined || pid === null) return;
  try {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", timeout: 10000, windowsHide: true });
  } catch { /* best-effort cleanup */ }
}

async function waitForProcessesExit(processes, timeoutMs) {
  const done = () => processes.every((entry) => {
    const child = entry?.child;
    if (child === undefined || child === null) return true;
    if (child.__spawnError !== undefined) return true;
    return child.exitCode !== null || child.signalCode !== null;
  });
  const deadline = Date.now() + timeoutMs;
  while (!done() && Date.now() < deadline) await sleep(100);
  return done();
}

/* --------------------------- host control server --------------------------- */

class HostControlServer {
  constructor(payloadSize = 64 * MIB, options = {}) {
    this.payloadSize = payloadSize;
    this.logs = options.logs ?? null;
    this.processes = options.processes ?? null;
    this.name = options.name ?? "host-control";
    this.child = null;
    this.port = null;
    this.samples = 0;
    this.readyBuffer = "";
    this.closed = false;
    this.client = null;
    this.clientBuffer = "";
    this.active = null;
  }

  async start() {
    const child = spawn(
      process.execPath,
      [fileURLToPath(import.meta.url), "--host-control-worker", String(this.payloadSize)],
      { cwd: repo, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: process.env },
    );
    this.child = child;
    if (this.logs !== null) this.logs[this.name] = "";
    this.processes?.push({ name: this.name, child });
    child.stderr.on("data", (chunk) => {
      if (this.logs !== null) this.logs[this.name] = `${this.logs[this.name] ?? ""}${cleanText(chunk.toString())}`;
    });
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("host control server ready timeout")), 10000);
      const onData = (chunk) => {
        this.readyBuffer += chunk.toString();
        const newline = this.readyBuffer.indexOf("\n");
        if (newline < 0) return;
        const line = this.readyBuffer.slice(0, newline).trim();
        child.stdout.off("data", onData);
        clearTimeout(timer);
        try {
          const value = JSON.parse(line);
          if (value.ready !== true || !Number.isSafeInteger(value.port)) throw new Error("bad host control ready message");
          resolve(value.port);
        } catch (error) {
          reject(error);
        }
      };
      child.stdout.on("data", onData);
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("exit", (code, signal) => {
        if (this.port === null) {
          clearTimeout(timer);
          reject(new Error(`host control server exited early code=${String(code)} signal=${String(signal)}`));
        }
      });
    });
    this.port = port;
    child.stdout.resume();
    await this.connectClient();
    return this.port;
  }

  failActive(error) {
    const active = this.active;
    this.active = null;
    if (active !== null) {
      clearTimeout(active.timer);
      active.reject(error);
    }
  }

  async connectClient() {
    if (this.port === null) throw new Error("host control server has no port");
    const client = net.connect({ host: "127.0.0.1", port: this.port });
    client.setNoDelay(true);
    this.client = client;
    this.clientBuffer = "";
    client.on("data", (chunk) => {
      this.clientBuffer += chunk.toString();
      for (;;) {
        const newline = this.clientBuffer.indexOf("\n");
        if (newline < 0) break;
        const line = this.clientBuffer.slice(0, newline).trim();
        this.clientBuffer = this.clientBuffer.slice(newline + 1);
        if (line.length === 0) continue;
        const active = this.active;
        this.active = null;
        if (active === null) continue;
        clearTimeout(active.timer);
        try {
          const value = JSON.parse(line);
          if (value.ok !== true) {
            active.reject(new Error(`host control verification failed: ${String(value.error ?? "pattern mismatch")}`));
            continue;
          }
          active.resolve({
            bytesReceived: Number(value.bytesReceived),
            sampledPatternOk: value.sampledPatternOk === true,
            elapsedMs: performance.now() - active.startedAt,
          });
        } catch (error) {
          active.reject(error instanceof Error ? error : new Error(String(error)));
        }
      }
    });
    client.on("error", (error) => {
      if (this.client === client) this.client = null;
      this.failActive(error instanceof Error ? error : new Error(String(error)));
    });
    client.on("close", () => {
      if (this.client === client) this.client = null;
      this.failActive(new Error("host control connection closed before reply"));
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("host control connect timeout")), 10000);
      client.once("connect", () => {
        clearTimeout(timer);
        resolve();
      });
      client.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
  }

  async sample(payload, timeoutMs = 30000) {
    if (this.port === null) throw new Error("host control server not started");
    if (!(payload instanceof Uint8Array) || payload.length !== this.payloadSize) throw new Error("host control payload size mismatch");
    if (this.client === null || this.client.destroyed) await this.connectClient();
    const result = await new Promise((resolve, reject) => {
      const active = {
        startedAt: performance.now(),
        resolve,
        reject,
        timer: null,
      };
      active.timer = setTimeout(() => {
        if (this.active === active) this.active = null;
        reject(new Error("host control timeout"));
      }, timeoutMs);
      this.active = active;
      this.client.write(payload, (error) => {
        if (error && this.active === active) {
          this.active = null;
          clearTimeout(active.timer);
          reject(error);
        }
      });
    });
    this.samples += 1;
    return result;
  }

  async close() {
    if (this.client !== null) {
      try { this.client.destroy(); } catch { /* ignore */ }
      this.client = null;
    }
    this.failActive(new Error("host control closed"));
    if (this.child !== null) {
      const child = this.child;
      if (child.exitCode === null && child.signalCode === null) {
        try { child.stdin?.end(); } catch { /* ignore */ }
        await Promise.race([
          new Promise((resolve) => child.once("exit", resolve)),
          sleep(1000),
        ]);
        if (child.exitCode === null && child.signalCode === null) killProcessTree(child.pid);
      }
      this.child = null;
    }
    this.closed = true;
  }
}

/* ------------------------- fixed-environment session ----------------------- */

function chromeArgsFor(options, profile) {
  return [
    `--remote-debugging-port=${String(options.debugPort)}`,
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    `--window-size=${String(options.width)},${String(options.height)}`,
    "--window-position=0,0",
    "--force-device-scale-factor=1",
    "--new-window",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
    "--disable-features=CalculateNativeWinOcclusion",
    `http://localhost:${String(I1_NETWORK_FIXED_PORTS.preview)}/`,
  ];
}

async function startNicServerForSession(options, root, variant, logs, processes) {
  const resolved = findNicBinaryForRoot(options, root, variant);
  if (resolved === null) {
    return { started: false, missing: true, errorCode: "nic-binary-missing", bin: null, child: null, address: `127.0.0.1:${String(I1_NETWORK_FIXED_PORTS.nic)}`, wire: "virtual" };
  }
  if (await isPortOpen(I1_NETWORK_FIXED_PORTS.nic)) {
    return { started: false, missing: false, errorCode: "nic-port-in-use", error: `NIC port ${String(I1_NETWORK_FIXED_PORTS.nic)} already in use`, bin: null, child: null, address: `127.0.0.1:${String(I1_NETWORK_FIXED_PORTS.nic)}`, wire: "virtual" };
  }
  const child = startLoggedProcess(
    "nic",
    resolved.path,
    ["--addr", `127.0.0.1:${String(I1_NETWORK_FIXED_PORTS.nic)}`, "--wire", "virtual"],
    root,
    logs,
    processes,
  );
  if (child.__spawnError !== undefined) {
    return { started: false, missing: false, errorCode: "nic-spawn-failed", error: cleanText(child.__spawnError.message), bin: resolved.path, child, address: `127.0.0.1:${String(I1_NETWORK_FIXED_PORTS.nic)}`, wire: "virtual" };
  }
  const deadline = Date.now() + 12000;
  let open = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    if (await isPortOpen(I1_NETWORK_FIXED_PORTS.nic)) {
      open = true;
      break;
    }
    await sleep(100);
  }
  if (!open) {
    return { started: false, missing: false, errorCode: "nic-start-timeout", error: `timeout waiting for zeros-nic on ${String(I1_NETWORK_FIXED_PORTS.nic)}: ${logs.nic ?? ""}`, bin: resolved.path, child, address: `127.0.0.1:${String(I1_NETWORK_FIXED_PORTS.nic)}`, wire: "virtual" };
  }
  const endpointMacs = {};
  return {
    started: true,
    missing: false,
    bin: resolved.path,
    binSource: resolved.source,
    child,
    address: `127.0.0.1:${String(I1_NETWORK_FIXED_PORTS.nic)}`,
    wire: "virtual",
    benchSegment: I1_NETWORK_BENCH_SEGMENT,
    pair: null,
    peer: null,
    peerState: null,
    endpointMacs,
  };
}

function benchUrl(which) {
  return `${I1_NETWORK_NIC2_URL}?wire=virtual:${encodeURIComponent(I1_NETWORK_BENCH_SEGMENT)}`;
}

function jsonBigIntSafe(value) {
  return JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? item.toString() : item));
}

/**
 * Separate-process ZNC2 receiver for the internal-wire throughput workload.
 * Keeping sender and receiver in independent JS event loops avoids measuring
 * a single Node event loop's serialization of both endpoints while the real
 * zeros-nic server, WebSocket/TCP wire, byte verification and wall clock stay
 * unchanged.
 */
class RxWorker {
  constructor(child, session, name) {
    this.child = child;
    this.session = session;
    this.name = name;
    this.buffer = "";
    this.ready = null;
    this.active = null;
    this.control = [];
    this.closed = false;
    child.stdout.on("data", (chunk) => this.onData(chunk));
    child.stderr.on("data", (chunk) => {
      if (session?.logs) session.logs[name] = `${session.logs[name] ?? ""}${cleanText(chunk.toString())}`;
    });
    child.on("error", (error) => this.fail(error instanceof Error ? error : new Error(String(error))));
    child.on("exit", (code, signal) => {
      if (!this.closed) this.fail(new Error(`rx worker exited code=${String(code)} signal=${String(signal)}`));
    });
  }

  static async start(session, name, url, config, processes) {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--rx-worker", url, JSON.stringify(config)], {
      cwd: repo,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: process.env,
    });
    if (session?.logs) session.logs[name] = "";
    processes.push({ name, child });
    const worker = new RxWorker(child, session, name);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("rx worker ready timeout")), 15000);
      worker.onReady = (msg) => {
        clearTimeout(timer);
        worker.ready = msg;
        resolve(msg);
      };
      worker.onReadyError = (error) => {
        clearTimeout(timer);
        reject(error);
      };
    });
    return worker;
  }

  send(message) {
    if (this.closed || this.child.stdin === null) throw new Error("rx worker stdin closed");
    this.child.stdin.write(`${jsonBigIntSafe(message)}\n`);
  }

  fail(error) {
    if (this.ready === null) this.onReadyError?.(error);
    if (this.active !== null) {
      clearTimeout(this.active.timer);
      this.active.armedReject(error);
      this.active.doneReject(error);
      this.active = null;
    }
    for (const pending of this.control.splice(0)) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  }

  onData(chunk) {
    this.buffer += chunk.toString();
    for (;;) {
      const newline = this.buffer.indexOf("\n");
      if (newline < 0) return;
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line.length === 0) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      this.onMessage(message);
    }
  }

  onMessage(message) {
    if (message.type === "ready") {
      this.onReady?.(message);
      return;
    }
    if (message.type === "rx-armed" && this.active !== null) {
      this.active.armedResolve();
      return;
    }
    if (message.type === "rx-complete" && this.active !== null) {
      this.active.completedAt = performance.now();
      this.active.complete = message;
      return;
    }
    if (message.type === "rx-verified" && this.active !== null) {
      const active = this.active;
      this.active = null;
      clearTimeout(active.timer);
      active.doneResolve({
        completedAt: active.completedAt ?? performance.now(),
        complete: active.complete ?? {},
        verified: message.verified === true,
        framesReceived: Number(message.framesReceived ?? active.complete?.framesReceived ?? 0),
        extras: Number(message.extras ?? 0),
        rxErrors: Array.isArray(message.rxErrors) ? message.rxErrors.map((item) => cleanText(String(item))) : [],
      });
      return;
    }
    if (message.type === "stats" || message.type === "link") {
      const pending = this.control.shift();
      if (pending !== undefined) {
        clearTimeout(pending.timer);
        pending.resolve(message.value);
      }
      return;
    }
    if (message.type === "error") {
      const error = new Error(cleanText(message.message ?? "rx worker error"));
      if (this.active !== null) this.fail(error);
    }
  }

  startReceive({ limit, waitMs, timeoutMs, expectedFrames }) {
    if (this.active !== null) throw new Error("rx worker already receiving");
    let armedResolve;
    let armedReject;
    let doneResolve;
    let doneReject;
    const armed = new Promise((resolve, reject) => { armedResolve = resolve; armedReject = reject; });
    const done = new Promise((resolve, reject) => { doneResolve = resolve; doneReject = reject; });
    const timer = setTimeout(() => {
      const error = new Error("rx worker receive timeout");
      this.fail(error);
    }, Math.max(30000, timeoutMs + 10000));
    this.active = { armedResolve, armedReject, doneResolve, doneReject, timer, completedAt: null, complete: null };
    this.send({ type: "rx", limit, waitMs, timeoutMs, expectedFrames });
    return { armed, done };
  }

  requestControl(type) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`rx worker ${type} timeout`)), 10000);
      this.control.push({ type, resolve, reject, timer });
      this.send({ type });
    });
  }

  async stats() {
    return await this.requestControl("stats");
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.child.stdin?.end(); } catch { /* ignore */ }
    killProcessTree(this.child.pid);
  }
}

async function ensureBenchPair(session) {
  const nic = session.nic;
  if (nic === null || nic?.started !== true) return null;
  if (nic.pair !== null) return nic.pair;
  if (nic.pairError !== undefined && nic.pairError !== null) return null;
  try {
    if (await isPortOpen(I1_NETWORK_FIXED_PORTS.nic) === false) throw new Error("NIC port not open for bench pair");
    const configBase = {
      frameBytes: I1_NETWORK_CONTROLLED_LINK_CONSTANTS.referenceTransferFrameBytes,
      batchBytes: I1_NETWORK_CONTROLLED_LINK_CONSTANTS.referenceTransferBatchBytes,
      packets: I1_NETWORK_CONTROLLED_LINK_CONSTANTS.referenceTransferPackets,
      rxQueues: I1_NETWORK_CONTROLLED_LINK_CONSTANTS.referenceTransferQueues,
      txQueues: I1_NETWORK_CONTROLLED_LINK_CONSTANTS.referenceTransferQueues,
      generation: 1,
    };
    const a = new Znc2Endpoint(benchUrl("a"), { ...configBase, endpoint: 11 });
    await a.open(5000);
    const linkA = await a.link();
    if (!linkA.ok || !linkA.link?.up) {
      a.close();
      throw new Error(`bench pair link failed: a=${JSON.stringify(linkA)}`);
    }
    const statsA = await a.stats();
    const pair = {
      a,
      b: null,
      rxWorker: null,
      session,
      configBase,
      linkA: linkA.link,
      linkB: null,
      macA: linkA.link.mac.toString(16),
      macB: null,
      initialStats: { a: statsA, b: null },
      createdAt: new Date().toISOString(),
    };
    nic.pair = pair;
    return pair;
  } catch (error) {
    nic.pairError = cleanText(error instanceof Error ? error.message : String(error));
    return null;
  }
}

async function ensureSingleBenchReceiver(pair) {
  if (pair.b !== null) return pair.b;
  if (pair.rxWorker !== null) return null;
  const b = new Znc2Endpoint(benchUrl("b"), { ...pair.configBase, endpoint: 12 });
  await b.open(5000);
  const linkB = await b.link();
  if (!linkB.ok || !linkB.link?.up) {
    b.close();
    throw new Error(`bench single receiver link failed: ${JSON.stringify(linkB)}`);
  }
  const statsB = await b.stats();
  pair.b = b;
  pair.linkB = linkB.link;
  pair.macB = linkB.link.mac.toString(16);
  pair.initialStats.b = statsB;
  return b;
}

async function ensureWorkerBenchReceiver(pair) {
  if (pair.rxWorker !== null) return pair.rxWorker;
  if (pair.b !== null) {
    try { pair.b.close(); } catch { /* ignore */ }
    pair.b = null;
    await sleep(80);
  }
  const rxWorker = await RxWorker.start(
    pair.session,
    "nic-rx",
    benchUrl("b"),
    { ...pair.configBase, endpoint: 12 },
    pair.session.processes,
  );
  const linkB = { ok: rxWorker.ready?.link?.ok === true, link: rxWorker.ready?.link?.link ?? null };
  if (!linkB.ok || !linkB.link?.up) {
    rxWorker.close();
    throw new Error(`bench worker receiver link failed: ${JSON.stringify(linkB)}`);
  }
  pair.rxWorker = rxWorker;
  pair.linkB = linkB.link;
  pair.macB = String(linkB.link.mac);
  pair.initialStats.b = rxWorker.ready?.stats ?? null;
  return rxWorker;
}

async function ensureNicPeer(session) {
  const nic = session.nic;
  if (nic === null || nic?.started !== true) return null;
  if (nic.peer !== null) return nic.peer;
  if (nic.peerError !== undefined && nic.peerError !== null) return null;
  try {
    const peerState = createNicPeerState("echo");
    const peer = new VirtualNicPeer(I1_NETWORK_NIC_URL, peerState);
    const connected = await peer.connect(8000);
    if (!connected) throw new Error("timeout connecting local NIC peer to fixed NIC server");
    peer.start();
    nic.peer = peer;
    nic.peerState = peerState;
    return peer;
  } catch (error) {
    nic.peerError = cleanText(error instanceof Error ? error.message : String(error));
    return null;
  }
}

async function launchVariantSession(options, variant, runIndex, root, plan, allProfiles) {
  for (const port of [I1_NETWORK_FIXED_PORTS.preview, I1_NETWORK_FIXED_PORTS.nas, options.debugPort]) {
    if (await isPortOpen(port)) throw new Error(`port ${String(port)} is already in use`);
  }
  if (plan.runtime.requiresNic && await isPortOpen(I1_NETWORK_FIXED_PORTS.nic)) {
    throw new Error(`port ${String(I1_NETWORK_FIXED_PORTS.nic)} is already in use`);
  }
  const paths = variantPaths(root);
  if (!fs.existsSync(paths.nasServer)) throw new Error(`NAS server not found: ${paths.nasServer}`);
  if (!fs.existsSync(paths.viteCli)) throw new Error(`Vite CLI not found: ${paths.viteCli}`);
  const logsLocal = {};
  const processesLocal = [];
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), `zeros-i1-network-${variant}-`));
  allProfiles.push(profile);
  let ws = null;
  let failure = null;
  const session = {
    variant,
    root,
    runIndex,
    debugPort: options.debugPort,
    profile,
    logs: logsLocal,
    processes: processesLocal,
    cdp: null,
    ws: null,
    nic: null,
    hostControl: null,
    hostControlError: null,
    marksCount: 0,
    install: null,
    chromeArgs: null,
    browserForeground: true,
  };
  try {
    const nas = startLoggedProcess("nas", process.execPath, [paths.nasServer], root, logsLocal, processesLocal);
    if (nas.__spawnError !== undefined) throw new Error(`NAS spawn failed: ${cleanText(nas.__spawnError.message)}`);
    if (nas.exitCode !== null) throw new Error(`NAS exited early with code ${String(nas.exitCode)}`);
    await waitHttp(`http://127.0.0.1:${String(I1_NETWORK_FIXED_PORTS.nas)}/fs`, 30000);
    const vite = startLoggedProcess(
      "vite",
      process.execPath,
      [paths.viteCli, "--port", String(I1_NETWORK_FIXED_PORTS.preview), "--strictPort"],
      path.join(root, "Toolchain"),
      logsLocal,
      processesLocal,
    );
    if (vite.__spawnError !== undefined) throw new Error(`Vite spawn failed: ${cleanText(vite.__spawnError.message)}`);
    if (vite.exitCode !== null) throw new Error(`Vite exited early with code ${String(vite.exitCode)}`);
    await waitHttp(`http://localhost:${String(I1_NETWORK_FIXED_PORTS.preview)}/`, 120000);
    if (plan.runtime.requiresNic) {
      session.nic = await startNicServerForSession(options, root, variant, logsLocal, processesLocal);
    }
    const chromeArgs = chromeArgsFor(options, profile);
    session.chromeArgs = chromeArgs;
    startLoggedProcess("chrome", options.chrome, chromeArgs, root, logsLocal, processesLocal);
    let target = null;
    for (let attempt = 0; attempt < 600 && target === null; attempt += 1) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${String(options.debugPort)}/json/list`, { signal: AbortSignal.timeout(1000) })).json();
        target = list.find((item) => item.type === "page") ?? null;
      } catch { /* wait for devtools */ }
      if (target === null) await sleep(100);
    }
    if (target === null) throw new Error("no CDP page target");
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP websocket open timeout")), 10000);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("CDP websocket error"));
      }, { once: true });
    });
    session.ws = ws;
    const cdp = new CdpSession(ws);
    session.cdp = cdp;
    await cdp.send("Runtime.enable");
    await cdp.send("Log.enable");
    await cdp.send("Page.enable");
    await cdp.send("Page.bringToFront");
    try { await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }); } catch { /* best effort */ }
    try {
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: options.width,
        height: options.height,
        deviceScaleFactor: 1,
        mobile: false,
      });
    } catch { /* best effort */ }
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
    session.marksCount = marks.length;
    await sleep(800);
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 100, y: 100, button: "left", clickCount: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: 100, y: 100, button: "left", clickCount: 1 });
    await sleep(120);
    const install = JSON.parse(await cdp.evaluate(`(async()=>JSON.stringify(await ${pageInstallExpression()}))()`));
    if (!install || install.ok !== true) throw new Error(`network page hook install failed: ${JSON.stringify(install)}`);
    session.install = install;
    if (plan.runtime.requiresHostControl) {
      try {
        const server = new HostControlServer(64 * MIB, {
          logs: logsLocal,
          processes: processesLocal,
          name: "host-control",
        });
        await server.start();
        session.hostControl = server;
      } catch (error) {
        session.hostControlError = cleanText(error instanceof Error ? error.message : String(error));
      }
    }
    return session;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    if (failure !== null) {
      try { ws?.close(); } catch { /* ignore */ }
      try { await session.nic?.peer?.close(); } catch { /* ignore */ }
      try { session.nic?.pair?.rxWorker?.close(); } catch { /* ignore */ }
      try { session.nic?.pair?.a?.close(); session.nic?.pair?.b?.close(); } catch { /* ignore */ }
      try { await session.hostControl?.close(); } catch { /* ignore */ }
      for (const entry of processesLocal) killProcessTree(entry.child?.pid);
      await sleep(300);
      await waitPortClosed(I1_NETWORK_FIXED_PORTS.preview, 3000);
      await waitPortClosed(I1_NETWORK_FIXED_PORTS.nas, 3000);
      await waitPortClosed(I1_NETWORK_FIXED_PORTS.nic, 3000);
      await waitPortClosed(options.debugPort, 3000);
      try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
    }
  }
}

async function closeVariantSession(session, logsAll, tag, processesAll) {
  try {
    await session.cdp?.evaluate("window.__i1Network && typeof window.__i1Network.detach === 'function' ? (async()=>JSON.stringify(await window.__i1Network.detach()))() : null");
  } catch { /* ignore */ }
  try {
    await Promise.race([session.cdp?.send("Browser.close"), sleep(1500)]);
  } catch { /* ignore */ }
  try { session.ws?.close(); } catch { /* ignore */ }
  try { await session.nic?.peer?.close(); } catch { /* ignore */ }
  try { session.nic?.pair?.rxWorker?.close(); } catch { /* ignore */ }
  try {
    session.nic?.pair?.a?.close();
    session.nic?.pair?.b?.close();
  } catch { /* ignore */ }
  try { await session.hostControl?.close(); } catch { /* ignore */ }
  for (const entry of session.processes) killProcessTree(entry.child?.pid);
  for (const [name, text] of Object.entries(session.logs)) logsAll[`${tag}-${name}`] = text;
  await sleep(250);
  for (const entry of session.processes) killProcessTree(entry.child?.pid);
  const processesExited = await waitForProcessesExit(session.processes, 5000);
  const previewPortReleased = await waitPortClosed(I1_NETWORK_FIXED_PORTS.preview, 4000);
  const nasPortReleased = await waitPortClosed(I1_NETWORK_FIXED_PORTS.nas, 4000);
  const nicPortReleased = await waitPortClosed(I1_NETWORK_FIXED_PORTS.nic, 4000);
  const debugPortReleased = await waitPortClosed(session.debugPort ?? DEBUG_PORT_DEFAULT, 3000);
  try { fs.rmSync(session.profile, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 }); } catch { /* ignore */ }
  const profileRemoved = !fs.existsSync(session.profile);
  processesAll.push(...session.processes);
  return {
    profileRemoved,
    processesExited,
    previewPortReleased,
    nasPortReleased,
    nicPortReleased,
    debugPortReleased,
    browserForeground: session.browserForeground === true,
  };
}

function consoleErrorsFrom(events) {
  const errors = [];
  for (const event of events) {
    if (event.method === "Runtime.exceptionThrown") {
      errors.push({ source: "exception", text: cleanText(event.params?.exceptionDetails?.text ?? event.params?.exceptionDetails?.exception?.description ?? "exception") });
    } else if (event.method === "Log.entryAdded" && event.params?.entry?.level === "error") {
      const entry = event.params.entry;
      const text = cleanText(entry.text ?? "log error");
      const url = cleanText(entry.url ?? "");
      if (text.includes("favicon") || url.includes("favicon")) continue;
      if (entry.source === "network" && /127\.0\.0\.1:8773\/session/.test(text)) {
        errors.push({ source: "optional-shell-bridge", text, url, ignored: true });
        continue;
      }
      errors.push({ source: "log", text, url });
    }
  }
  return errors;
}

/* --------------------------- guest page commands --------------------------- */

function normalizeOutputText(value) {
  return cleanText(value ?? "").replace(/\r/g, "");
}

function resultSha256Of(stdout, stderr) {
  return sha256(Buffer.from(`${normalizeOutputText(stdout)}\n--ERR--\n${normalizeOutputText(stderr)}`, "utf8"));
}

function traceIsStatusOnlyClean(status) {
  return status !== null && typeof status === "object"
    && Number(status.Records) === 0
    && Number(status.Dropped) === 0
    && Number(status.Overwritten) === 0
    && Number(status.Rejected) === 0;
}

async function runCommandCell(session, cell, options) {
  const cdp = session.cdp;
  const peer = session.nic?.peer ?? null;
  if (peer !== null && peer.state !== undefined) {
    peer.state.mode = cell.peerMode;
    await sleep(10);
  }
  const peerBefore = peer?.snapshot?.() ?? null;
  let beforeStatus = null;
  try { beforeStatus = await cdp.evaluate("window.__i1Network.traceStatus()"); } catch { beforeStatus = null; }
  const beforePrompts = Number(beforeStatus?.Prompts ?? 0);
  let beforeCounts = { out: "0", err: "0" };
  try {
    beforeCounts = JSON.parse(await cdp.evaluate("(async()=>JSON.stringify(await window.__i1Network.snapshotCounts()))()"));
  } catch { /* keep zero */ }
  await cdp.evaluate("(()=>JSON.stringify(window.__i1Network.prepareTiming()))()");
  const typeStart = performance.now();
  await cdp.typeText(cell.command, options.keyDelay);
  if (options.preEnterDelayMs > 0) await sleep(options.preEnterDelayMs);
  const hostEnterBefore = performance.now();
  await cdp.pressEnter();
  const hostEnterAfter = performance.now();
  const timeoutMs = options.normalTimeoutMs;
  const deadline = performance.now() + timeoutMs;
  let wait = null;
  while (performance.now() < deadline) {
    try {
      const raw = await cdp.evaluate("window.__i1Network.waitPromptState() ? JSON.stringify(window.__i1Network.waitPromptState()) : null");
      if (raw) {
        wait = JSON.parse(raw);
        break;
      }
    } catch { /* retry */ }
    await sleep(1);
  }
  const hostDetectedAt = performance.now();
  if (wait === null) {
    try { await cdp.evaluate("window.__i1Network.cancelTiming()"); } catch { /* ignore */ }
    return {
      cellId: cell.id,
      command: cell.command,
      peerMode: cell.peerMode,
      status: "timeout",
      message: `timeout waiting for prompt after ${String(timeoutMs)}ms`,
      submitToPromptMs: null,
      exitCode: null,
      stdout: null,
      stderr: null,
      resultSha256: null,
      eventComplete: false,
      traceOffClean: false,
      traceStatus: beforeStatus,
      peerDelta: null,
      peerConnected: peer !== null,
      typedMs: hostEnterBefore - typeStart,
      hostDetectMs: hostDetectedAt - hostEnterAfter,
      at: new Date().toISOString(),
    };
  }
  const enter = JSON.parse(await cdp.evaluate("JSON.stringify(window.__i1Network.enterState() || null)"));
  let output;
  try {
    output = JSON.parse(await cdp.evaluate(
      `(async()=>JSON.stringify(await window.__i1Network.readResult(${JSON.stringify(beforeCounts.out)}, ${JSON.stringify(beforeCounts.err)}, ${JSON.stringify(cell.command)})))()`,
    ));
  } catch (error) {
    output = { stdout: "", stderr: "", error: error instanceof Error ? error.message : String(error) };
  }
  let traceAfter = output.status ?? null;
  if (!traceAfter) {
    try { traceAfter = await cdp.evaluate("window.__i1Network.traceStatus()"); } catch { traceAfter = null; }
  }
  const peerAfter = peer?.snapshot?.() ?? null;
  const peerDelta = peerBefore !== null && peerAfter !== null
    ? {
        framesReceived: peerAfter.framesReceived - peerBefore.framesReceived,
        arpRequests: peerAfter.arpRequests - peerBefore.arpRequests,
        arpReplies: peerAfter.arpReplies - peerBefore.arpReplies,
        icmpReplies: peerAfter.icmpReplies - peerBefore.icmpReplies,
        udpEchoes: peerAfter.udpEchoes - peerBefore.udpEchoes,
        ignoredSilent: peerAfter.ignoredSilent - peerBefore.ignoredSilent,
        otherFrames: peerAfter.otherFrames - peerBefore.otherFrames,
        errors: peerAfter.errors - peerBefore.errors,
      }
    : null;
  const stdout = normalizeOutputText(output.stdout ?? "");
  const stderr = normalizeOutputText(output.stderr ?? "");
  const exitCode = Number.isFinite(wait.status) ? wait.status : null;
  const eventComplete = Number.isFinite(wait.prompts) && wait.prompts > beforePrompts;
  const traceOffClean = traceIsStatusOnlyClean(traceAfter);
  const submitToPromptMs = enter && Number.isFinite(enter.at) && Number.isFinite(wait.at) ? wait.at - enter.at : null;
  const exitMatched = exitCode === cell.expectedExitCode;
  const stdoutMatched = cell.expectedStdoutIncludes === null || cell.expectedStdoutIncludes === undefined
    ? true
    : stdout.includes(cell.expectedStdoutIncludes);
  const timingValid = Number.isFinite(submitToPromptMs) && submitToPromptMs > 0;
  let status = "ok";
  let message;
  if (!timingValid) {
    status = "invalid";
    message = `invalid submit-to-prompt timing enterAt=${String(enter?.at)} promptAt=${String(wait.at)}`;
  } else if (!exitMatched) {
    status = "invalid";
    message = `exit code ${String(exitCode)} != expected ${String(cell.expectedExitCode)}`;
  } else if (!stdoutMatched) {
    status = "invalid";
    message = `stdout missing expected ${JSON.stringify(cell.expectedStdoutIncludes)}: ${JSON.stringify(stdout)}`;
  } else if (!eventComplete) {
    status = "invalid";
    message = "prompt event incomplete";
  } else if (!traceOffClean) {
    status = "invalid";
    message = "trace off status-only check failed";
  }
  if (cell.peerMode === "echo" && peer === null) {
    status = "invalid";
    message = "normal target requires connected NIC echo peer";
  }
  return {
    cellId: cell.id,
    command: cell.command,
    peerMode: cell.peerMode,
    status,
    message: message ?? null,
    submitToPromptMs: timingValid ? submitToPromptMs : null,
    hostDetectedMs: hostDetectedAt - hostEnterAfter,
    typedMs: hostEnterBefore - typeStart,
    exitCode,
    expectedExitCode: cell.expectedExitCode,
    exitMatched,
    expectedStdoutIncludes: cell.expectedStdoutIncludes ?? null,
    stdoutMatched,
    stdout,
    stderr,
    resultSha256: resultSha256Of(stdout, stderr),
    eventComplete,
    promptsBefore: beforePrompts,
    promptsAfter: wait.prompts ?? null,
    traceOffClean,
    traceStatus: traceAfter,
    peerDelta,
    peerConnected: peer !== null,
    at: new Date().toISOString(),
  };
}

function silentNormalPass(normal, silentMs) {
  if (normal?.status !== "ok") return false;
  const ms = normal.submitToPromptMs;
  if (!Number.isFinite(ms) || ms <= 0 || ms >= 800) return false;
  if (Number.isFinite(silentMs) && ms >= silentMs) return false;
  return true;
}

async function runSilentTimedSample(session, options, meta) {
  const normalCell = I1_NETWORK_SILENT_CELLS.normal;
  const silentCell = I1_NETWORK_SILENT_CELLS.silent;
  const normal = await runCommandCell(session, normalCell, options);
  const silent = await runCommandCell(session, silentCell, options);
  const silentMs = silent.status === "ok" ? silent.submitToPromptMs : null;
  const normalMs = normal.status === "ok" ? normal.submitToPromptMs : null;
  const status = silent.status === "ok" ? "ok" : silent.status;
  return {
    status,
    phase: meta.phase,
    round: meta.round,
    variant: meta.variant,
    slot: meta.slot,
    workloadId: "network-silent-destination",
    metric: "duration-ms",
    value: status === "ok" ? silentMs : null,
    totalMs: status === "ok" ? silentMs : null,
    normalMs,
    normalOk: normal.status === "ok",
    normalPromptNotFullBudget: silentNormalPass(normal, silentMs),
    normal,
    silent,
    resultSha256: silent.resultSha256,
    traceOffClean: normal.traceOffClean === true && silent.traceOffClean === true,
    message: status === "ok" ? (normal.status === "ok" ? null : `normal target failed: ${normal.message ?? normal.status}`) : (silent.message ?? silent.status),
    at: new Date().toISOString(),
  };
}

async function runSilentVerification(session, options, meta) {
  const cells = {};
  for (const cellId of ["normal", "silent", "silentUdp", "longWait"]) {
    const cell = I1_NETWORK_SILENT_CELLS[cellId];
    const run = await runCommandCell(session, cell, options);
    cells[cellId] = {
      ...run,
      explicitLongWait: cell.explicitLongWait === true,
      configuredWaitMs: cell.waitMs ?? null,
    };
  }
  const allOk = Object.values(cells).every((item) => item.status === "ok");
  const canonical = Object.entries(cells).map(([id, item]) => ({
    cellId: id,
    exitCode: item.exitCode,
    stdout: item.stdout,
    stderr: item.stderr,
  }));
  const longWait = cells.longWait;
  const verification = {
    status: allOk ? "ok" : "failed",
    phase: "verify",
    round: meta.round,
    variant: meta.variant,
    slot: 0,
    workloadId: "network-silent-destination",
    cells,
    silentMs: cells.silent.submitToPromptMs,
    normalMs: cells.normal.submitToPromptMs,
    silentUdpMs: cells.silentUdp.submitToPromptMs,
    explicitLongWait: {
      reportedSeparately: true,
      command: longWait.command,
      configuredWaitMs: longWait.configuredWaitMs,
      totalMs: longWait.submitToPromptMs,
      exitCode: longWait.exitCode,
      stdout: longWait.stdout,
      thresholdApplied: false,
      semantics: "explicit user-visible ping -W long wait; not scored against the 800 ms interactive request deadline",
    },
    resultSha256: sha256(Buffer.from(JSON.stringify(canonical), "utf8")),
    allCellsOk: allOk,
    message: allOk ? null : Object.entries(cells).filter(([, item]) => item.status !== "ok").map(([id, item]) => `${id}:${item.status}:${item.message ?? ""}`).join("; "),
    at: new Date().toISOString(),
  };
  return verification;
}

/* ------------------------- NIC wire transfer samples ----------------------- */

function buildNicTransferPlan(payloadBytes, baseFrame) {
  if (payloadBytes === MIB) {
    return {
      payloadBytes: MIB,
      expectedFrames: 1,
      batchFrameCounts: [1],
      txRequests: [encodeZnc2TxRequest([baseFrame])],
      rxLimit: 8 + MIB,
      frameSha256: sha256(baseFrame),
    };
  }
  if (payloadBytes === 64 * MIB) {
    const counts = [15, 15, 15, 15, 4];
    const txRequests = counts.map((count) => encodeZnc2TxRequest(Array.from({ length: count }, () => baseFrame)));
    return {
      payloadBytes: 64 * MIB,
      expectedFrames: 64,
      batchFrameCounts: counts,
      txRequests,
      rxLimit: I1_NETWORK_CONTROLLED_LINK_CONSTANTS.referenceTransferBatchBytes,
      frameSha256: sha256(baseFrame),
    };
  }
  throw new Error(`unsupported NIC wire payload ${String(payloadBytes)}`);
}

async function transferNicWireWorker(pair, plan, baseFrame, timeoutMs, tStart) {
  const receive = pair.rxWorker.startReceive({
    limit: plan.rxLimit,
    waitMs: 5000,
    timeoutMs,
    expectedFrames: plan.expectedFrames,
  });
  await receive.armed;
  await sleep(plan.expectedFrames === 1 ? 2 : 5);
  for (const request of plan.txRequests) pair.a.prepareFrame(request);
  const t0 = performance.now();
  const txStatuses = [];
  let txError = null;
  let txDoneAt = t0;
  const txLoop = (async () => {
    for (const request of plan.txRequests) {
      const tx = await pair.a.txRequest(request, timeoutMs);
      txStatuses.push({ ok: tx.ok, status: tx.status, sent: tx.sent });
      if (!tx.ok) {
        txError = `tx status=${String(tx.status)}`;
        break;
      }
    }
    txDoneAt = performance.now();
  })();
  const rx = await receive.done;
  const t1 = rx.completedAt;
  await txLoop;
  const elapsedMs = t1 - t0;
  const rxErrors = [...rx.rxErrors];
  const verified = txError === null
    && rxErrors.length === 0
    && rx.verified === true
    && rx.framesReceived === plan.expectedFrames;
  const wallMs = performance.now() - tStart;
  const result = {
    status: verified && elapsedMs > 0 ? "ok" : "failed",
    elapsedMs: elapsedMs > 0 ? elapsedMs : null,
    framesReceived: rx.framesReceived,
    extras: rx.extras,
    txStatuses,
    rxErrors,
    txError,
    verified,
    frameSha256: plan.frameSha256,
    baseFrameBytes: baseFrame.length,
    payloadBytes: plan.payloadBytes,
    throughputMibS: computeThroughputMibS(plan.payloadBytes, elapsedMs),
    message: verified ? null : (txError ?? rxErrors[0] ?? "frame verification mismatch or empty timing"),
    rxTransport: "separate-node-process",
  };
  if (plan.expectedFrames === 1) {
    return { ...result, txAckMs: null };
  }
  return {
    ...result,
    txDoneMs: txDoneAt - t0,
    rxTailMs: Math.max(0, t1 - txDoneAt),
    wallMs,
  };
}

async function transferNicWire(pair, plan, baseFrame, timeoutMs = 30000) {
  const tStart = performance.now();
  if (plan.expectedFrames > 1) await ensureWorkerBenchReceiver(pair);
  else if (pair.b === null && pair.rxWorker === null) await ensureSingleBenchReceiver(pair);
  if (pair.rxWorker && (plan.expectedFrames > 1 || pair.b === null)) {
    return await transferNicWireWorker(pair, plan, baseFrame, timeoutMs, tStart);
  }
  let rxFrames = [];
  let rxErrors = [];
  let rxExtras = 0;
  let lastRxAt = 0;
  let txStatuses = [];
  let txError = null;
  if (plan.expectedFrames === 1) {
    const rxPromise = pair.b.rx(plan.rxLimit, 5000, timeoutMs);
    await sleep(2);
    const t0 = performance.now();
    const txPromise = pair.a.txRequest(plan.txRequests[0], timeoutMs);
    const rx = await rxPromise;
    const t1 = performance.now();
    const tx = await txPromise;
    txStatuses.push(tx);
    if (tx.ok) {
      if (rx.ok) {
        rxFrames = rx.frames ?? [];
        if (rxFrames.length > plan.expectedFrames) rxExtras += rxFrames.length - plan.expectedFrames;
      } else {
        rxErrors.push(`rx status=${String(rx.status)} ${rx.reason ?? ""}`.trim());
      }
    } else {
      txError = `tx status=${String(tx.status)}`;
      if (rx.ok) {
        rxFrames = rx.frames ?? [];
      } else {
        rxErrors.push(`rx status=${String(rx.status)} ${rx.reason ?? ""}`.trim());
      }
    }
    const elapsedMs = t1 - t0;
    const verified = txError === null && rxErrors.length === 0 && rxFrames.length === plan.expectedFrames
      && rxFrames.every((frame) => frame.length === baseFrame.length && Buffer.compare(frame, baseFrame) === 0);
    if (rx.ok && rx.sourceBuffer) pair.b.releaseReceiveBuffer(rx.sourceBuffer);
    return {
      status: verified && elapsedMs > 0 ? "ok" : "failed",
      elapsedMs: elapsedMs > 0 ? elapsedMs : null,
      txAckMs: null,
      framesReceived: rxFrames.length,
      extras: rxExtras,
      txStatuses: txStatuses.map((item) => ({ ok: item.ok, status: item.status, sent: item.sent })),
      rxErrors,
      txError,
      verified,
      frameSha256: plan.frameSha256,
      baseFrameBytes: baseFrame.length,
      payloadBytes: plan.payloadBytes,
      throughputMibS: computeThroughputMibS(plan.payloadBytes, elapsedMs),
      message: verified ? null : (txError ?? rxErrors[0] ?? "frame verification mismatch or empty timing"),
    };
  }
  const rxSourceBuffers = new Set();
  const receiveLoop = (async () => {
    while (rxFrames.length < plan.expectedFrames) {
      const rx = await pair.b.rx(plan.rxLimit, 5000, timeoutMs);
      if (!rx.ok) {
        rxErrors.push(`rx status=${String(rx.status)} ${rx.reason ?? ""}`.trim());
        break;
      }
      if (rx.sourceBuffer) rxSourceBuffers.add(rx.sourceBuffer);
      for (const frame of rx.frames ?? []) {
        if (rxFrames.length < plan.expectedFrames) rxFrames.push(frame);
        else rxExtras += 1;
      }
      lastRxAt = performance.now();
    }
    return lastRxAt;
  })();
  await sleep(5);
  for (const request of plan.txRequests) pair.a.prepareFrame(request);
  const t0 = performance.now();
  for (const request of plan.txRequests) {
    const tx = await pair.a.txRequest(request, timeoutMs);
    txStatuses.push({ ok: tx.ok, status: tx.status, sent: tx.sent });
    if (!tx.ok) {
      txError = `tx status=${String(tx.status)}`;
      break;
    }
  }
  const txDoneAt = performance.now();
  const t1 = await receiveLoop;
  const elapsedMs = t1 - t0;
  const verified = txError === null && rxErrors.length === 0 && rxFrames.length === plan.expectedFrames
    && rxFrames.every((frame) => frame.length === baseFrame.length && Buffer.compare(frame, baseFrame) === 0);
  for (const sourceBuffer of rxSourceBuffers) pair.b.releaseReceiveBuffer(sourceBuffer);
  const wallMs = performance.now() - tStart;
  return {
    status: verified && elapsedMs > 0 ? "ok" : "failed",
    elapsedMs: elapsedMs > 0 ? elapsedMs : null,
    txDoneMs: txDoneAt - t0,
    rxTailMs: Math.max(0, t1 - txDoneAt),
    wallMs,
    framesReceived: rxFrames.length,
    extras: rxExtras,
    txStatuses,
    rxErrors,
    txError,
    verified,
    frameSha256: plan.frameSha256,
    baseFrameBytes: baseFrame.length,
    payloadBytes: plan.payloadBytes,
    throughputMibS: computeThroughputMibS(plan.payloadBytes, elapsedMs),
    message: verified ? null : (txError ?? rxErrors[0] ?? "frame verification mismatch or empty timing"),
  };
}

async function runNicWireSample(session, payloadBytes, options, meta) {
  const pair = await ensureBenchPair(session);
  if (pair === null) {
    const error = session.nic?.missing ? "nic-binary-missing" : (session.nic?.errorCode ?? session.nic?.pairError ?? session.nic?.error ?? "nic-wire-unavailable");
    return {
      status: "blocked",
      phase: meta.phase,
      round: meta.round,
      variant: meta.variant,
      slot: meta.slot,
      workloadId: meta.workloadId,
      value: null,
      message: error,
      blocker: session.nic?.missing ? I1_NETWORK_BLOCKERS["nic-binary-missing"] : null,
      at: new Date().toISOString(),
    };
  }
  if (session.__nicBaseFrame === undefined) {
    session.__nicBaseFrame = makeDeterministicFrame(MIB, { seed: 0x5a });
    session.__nicPlan1 = buildNicTransferPlan(MIB, session.__nicBaseFrame);
    session.__nicPlan64 = buildNicTransferPlan(64 * MIB, session.__nicBaseFrame);
  }
  try {
    if (payloadBytes === MIB) await ensureSingleBenchReceiver(pair);
    else await ensureWorkerBenchReceiver(pair);
  } catch (error) {
    return {
      status: "failed",
      phase: meta.phase,
      round: meta.round,
      variant: meta.variant,
      slot: meta.slot,
      workloadId: meta.workloadId,
      value: null,
      dataPhaseMs: null,
      throughputMibS: null,
      message: cleanText(error instanceof Error ? error.message : String(error)),
      at: new Date().toISOString(),
    };
  }
  const plan = payloadBytes === MIB ? session.__nicPlan1 : session.__nicPlan64;
  const statsBefore = session.nic?.pair?.initialStats;
  let transfer;
  try {
    transfer = await transferNicWire(pair, plan, session.__nicBaseFrame, 30000);
  } catch (error) {
    transfer = {
      status: "failed",
      elapsedMs: null,
      framesReceived: 0,
      verified: false,
      message: cleanText(error instanceof Error ? error.message : String(error)),
    };
  }
  const statsAfterA = await pair.a.stats().catch(() => null);
  const statsAfterB = await (pair.rxWorker ? pair.rxWorker.stats() : pair.b.stats()).catch(() => null);
  const value = transfer.status === "ok" && transfer.elapsedMs !== null
    ? (payloadBytes === MIB ? transfer.elapsedMs : transfer.throughputMibS)
    : null;
  const sample = {
    status: value === null ? "failed" : "ok",
    phase: meta.phase,
    round: meta.round,
    variant: meta.variant,
    slot: meta.slot,
    workloadId: meta.workloadId,
    metric: payloadBytes === MIB ? "duration-ms" : "throughput-mib-s",
    value,
    dataPhaseMs: payloadBytes === MIB && value !== null ? value : null,
    throughputMibS: payloadBytes !== MIB && value !== null ? value : null,
    payloadBytes,
    route: "internal link",
    harness: "nic-wire-znc2",
    basisNote: "host-side real zeros-nic virtual wire (ZNC2 segment virtual:i1bench, separate receiver process); not a browser guest application transfer",
    raw: {
      ...transfer,
      statsBefore: statsBefore ?? null,
      statsAfterA,
      statsAfterB,
      baseFrameSha256: session.__nicPlan1.frameSha256,
    },
    message: transfer.message ?? null,
    at: new Date().toISOString(),
  };
  return sample;
}

async function runHostControlSample(session, payload, options, meta) {
  if (session.hostControl === null) {
    return {
      status: "failed",
      phase: meta.phase,
      round: meta.round,
      variant: meta.variant,
      slot: meta.slot,
      workloadId: "network-internal-64mib-throughput",
      value: null,
      throughputMibS: null,
      elapsedMs: null,
      harness: "loopback-tcp-binary-transfer",
      message: session.hostControlError ?? "host control server not started",
      at: new Date().toISOString(),
    };
  }
  try {
    const result = await session.hostControl.sample(payload, 30000);
    const throughput = computeThroughputMibS(payload.length, result.elapsedMs);
    const ok = result.bytesReceived === payload.length && result.sampledPatternOk === true && throughput !== null && throughput > 0;
    return {
      status: ok ? "ok" : "failed",
      phase: meta.phase,
      round: meta.round,
      variant: meta.variant,
      slot: meta.slot,
      workloadId: "network-internal-64mib-throughput",
      metric: "throughput-mib-s",
      value: ok ? throughput : null,
      throughputMibS: ok ? throughput : null,
      elapsedMs: result.elapsedMs,
      payloadBytes: payload.length,
      bytesReceived: result.bytesReceived,
      sampledPatternOk: result.sampledPatternOk,
      countedOnce: true,
      harness: "loopback-tcp-binary-transfer",
      basisNote: "same-host loopback TCP binary transfer of identical 64 MiB payload on ephemeral 127.0.0.1 port (receiving server in a separate Node process); connection established before timing; counted once",
      resultSha256: sha256(payload),
      message: ok ? null : "host control verification failed",
      at: new Date().toISOString(),
    };
  } catch (error) {
    return {
      status: "failed",
      phase: meta.phase,
      round: meta.round,
      variant: meta.variant,
      slot: meta.slot,
      workloadId: "network-internal-64mib-throughput",
      value: null,
      throughputMibS: null,
      elapsedMs: null,
      harness: "loopback-tcp-binary-transfer",
      message: cleanText(error instanceof Error ? error.message : String(error)),
      at: new Date().toISOString(),
    };
  }
}

/* ---------------------- virtual-time controlled-link ----------------------- */

function guestClientSource(windowBytes) {
  return `import net;
import tcp;
import memory;
const long Home = 16777216L;
const long PayloadAt = 37748736L;
const long StatsAt = 33554432L;
const long Chunk = 1048576L;
const long Chunks = 16L;
const long Total = 16777216L;
deRfun put(long index, long value): void { memory::store64(value, Home + 65536L + index * 64L); }
deRfun main(): int {
  long home = Home;
  if (tcp::setOptions(home, ${windowBytes}L, 1460L) != 0L) { put(0L, -100L); return 1; }
  if (tcp::setTiming(home, 1000L, 200L, 60000L, 0L, 8L) != 0L) { put(0L, -101L); return 1; }
  NetConfig cfg;
  cfg.ok = 1L;
  cfg.mac = 2199023255553L;
  cfg.ip = 167772162L;
  cfg.prefix = 24L;
  cfg.gateway = 167772161L;
  cfg.wire = net::WireVirtual;
  cfg.host = 0L;
  cfg.port = 0L;
  cfg.wireText = "virtual:lab";
  if (net::ready(home, cfg) != net::StatusOk) { put(0L, -103L); return 2; }
  long conn = tcp::connect(home, cfg, 167772161L, 7000L, 5000L);
  put(1L, conn);
  if (conn < 0L) { return 3; }
  long sent = 0L;
  long chunk = 0L;
  while (chunk < Chunks) {
    long rc = tcp::sendTimeout(home, conn, home + PayloadAt, Chunk, 30000L);
    if (rc != 0L) { put(4L, rc); put(2L, sent); return 5; }
    sent = sent + Chunk;
    chunk = chunk + 1L;
  }
  put(2L, sent);
  if (tcp::stats(home, conn, home + StatsAt) != 0L) { return 4; }
  return sent == Total ? 0 : 6;
}
`;
}

function guestServerSource(windowBytes) {
  return `import net;
import tcp;
import memory;
const long Home = 16777216L;
const long StatsAt = 33554432L;
const long DeliveryAt = 262144L;
const long Expect = 16777216L;
deRfun put(long index, long value): void { memory::store64(value, Home + 65536L + index * 64L); }
deRfun octet(long address): long { return memory::loadOctet(address) & 255L; }
deRfun main(): int {
  long home = Home;
  if (tcp::setOptions(home, ${windowBytes}L, 1460L) != 0L) { put(0L, -100L); return 1; }
  if (tcp::setTiming(home, 1000L, 200L, 60000L, 0L, 8L) != 0L) { put(0L, -101L); return 1; }
  NetConfig cfg;
  cfg.ok = 1L;
  cfg.mac = 35184372088833L;
  cfg.ip = 167772161L;
  cfg.prefix = 24L;
  cfg.gateway = 167772162L;
  cfg.wire = net::WireVirtual;
  cfg.host = 0L;
  cfg.port = 0L;
  cfg.wireText = "virtual:lab";
  if (net::ready(home, cfg) != net::StatusOk) { put(0L, -103L); return 2; }
  long conn = tcp::accept(home, cfg, 7000L, 5000L);
  put(1L, conn);
  if (conn < 0L) { return 3; }
  long got = 0L;
  long ok = 1L;
  while (got < Expect) {
    long n = tcp::recv(home, conn, 30000L);
    if (n <= 0L) { put(4L, n); break; }
    long check = 0L;
    while (check < 3L && check < n) {
      long pos = 0L;
      if (check == 1L) { pos = n / 2L; }
      if (check == 2L) { pos = n - 1L; }
      long idx = (got + pos) % 1048576L;
      long want = (idx * 3L + 7L) % 256L;
      if (octet(home + DeliveryAt + pos * 8L) != want) { ok = 0L; }
      check = check + 1L;
    }
    got = got + n;
  }
  put(2L, got);
  put(3L, ok);
  if (tcp::stats(home, conn, home + StatsAt) != 0L) { return 5; }
  return (got == Expect && ok == 1L) ? 0 : 6;
}
`;
}

const VIRTUAL_HOME_BIT = 16777216n;
const VIRTUAL_ENTRY_BIT = 96n;
const VIRTUAL_BUFFER_BYTES = 20_000_000;
const VIRTUAL_PAYLOAD_AT = 37748736n;
const VIRTUAL_STATS_AT = 33554432n;
const VIRTUAL_RESULT_AT = 65536n;
const VIRTUAL_DELIVERY_AT = 262144n;
const VIRTUAL_CLIENT_MAC = 2199023255553n;
const VIRTUAL_PEER_MAC = 35184372088833n;
const VIRTUAL_PEER_IP = 167772161;
const VIRTUAL_GUEST_IP = 167772162;

function virtualReadI64(memory, bit) {
  const at = Number(bit / 8n);
  let value = 0n;
  const signBit = 1n << 63n;
  const wordMask = (1n << 64n) - 1n;
  for (let index = 0; index < 8; index += 1) value |= BigInt(memory[at + index] ?? 0) << BigInt(index * 8);
  const masked = value & wordMask;
  return masked >= signBit ? masked - (wordMask + 1n) : masked;
}

function virtualReadBytes(memory, bit, length) {
  const at = Number(bit / 8n);
  return Uint8Array.from(memory.subarray(at, at + length));
}

function virtualWriteBytes(memory, bit, bytes) {
  memory.set(bytes, Number(bit / 8n));
}

function virtualMakeGuest(name, bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 16 || bytes[0] !== 0x5a || bytes[1] !== 0x4e || bytes[2] !== 0x42 || bytes[3] !== 0x31) {
    throw new Error(`${name} is not a ZNB1 native image`);
  }
  if (bytes.length > VIRTUAL_BUFFER_BYTES) throw new Error(`${name} image too large`);
  const memory = new Uint8Array(VIRTUAL_BUFFER_BYTES);
  memory.set(bytes, 0);
  return {
    name,
    script: false,
    memory,
    state: null,
    halted: false,
    rax: 0n,
    waiting: false,
    wakeAt: 0,
    rxQueue: [],
    pendingWaitMs: 0,
    port: {
      limitBit: BigInt(memory.length) * 8n,
      load(bit) {
        return memory[Number(bit / 8n)] ?? 0;
      },
      store(bit, value) {
        const index = Number(bit / 8n);
        if (index < 0 || index >= memory.length) throw new Error(`virtual write out of range ${bit.toString()}`);
        memory[index] = value & 255;
      },
      loadNumber(bit) {
        return memory[bit >> 3] ?? 0;
      },
      storeNumber(bit, value) {
        const index = bit >> 3;
        if (index < 0 || index >= memory.length) throw new Error(`virtual write out of range ${bit.toString()}`);
        memory[index] = value & 255;
      },
    },
  };
}

function virtualResultWord(side, index) {
  return virtualReadI64(side.memory, VIRTUAL_HOME_BIT + VIRTUAL_RESULT_AT + BigInt(index) * 64n);
}

function virtualStatWord(side, index) {
  return virtualReadI64(side.memory, VIRTUAL_HOME_BIT + VIRTUAL_STATS_AT + BigInt(index) * 64n);
}

function virtualPreparePayload(guest, length) {
  const at = Number((VIRTUAL_HOME_BIT + VIRTUAL_PAYLOAD_AT) / 8n);
  for (let index = 0; index < length; index += 1) {
    guest.memory[at + index] = (index * 3 + 7) & 255;
  }
}

function virtualParseTcpSummary(frame) {
  const info = parseTcpFrame(frame);
  return info === null ? null : { seq: info.seq, ack: info.ack, flags: info.flags, payloadLength: info.payload.length };
}

function virtualRecordTcpFrame(net, from, frame, at) {
  const parsed = virtualParseTcpSummary(frame);
  if (parsed === null) return;
  net.frames.push({ from: from.name, to: "", tcp: parsed, sentAt: net.now, at });
}

function virtualMakeNet(link) {
  return {
    now: 0,
    link,
    order: 0,
    timers: [],
    nodes: [],
    frames: [],
    dropped: 0,
    dataStartAt: null,
    dataEndAt: null,
  };
}

function virtualScheduleToGuest(net, guest, frame, at) {
  guest.rxQueue.push({ frame: Uint8Array.from(frame), at, order: net.order });
  net.order += 1;
  guest.rxQueue.sort((left, right) => left.at - right.at || left.order - right.order);
  if (guest.waiting && guest.wakeAt > at) guest.wakeAt = at;
}

function virtualSendFromGuest(net, from, frame) {
  const copy = Uint8Array.from(frame);
  const dest = net.nodes.find((node) => node !== from && !node.script);
  const direction = from.name === "client" ? "c2s" : "s2c";
  const reverse = from.name === "client" ? "s2c" : "c2s";
  const link = net.link;
  const parsedArp = parseArpFrame(copy);
  const tx = planVirtualTransmission(link, direction, copy.length, net.now);
  if (tx.dropped) {
    net.dropped += 1;
    return;
  }
  if (dest !== undefined && parsedArp !== null && parsedArp.op === 1 && parsedArp.targetIp === VIRTUAL_PEER_IP) {
    virtualRecordTcpFrame(net, from, copy, tx.deliveryAt);
    const guestMac = (() => {
      let mac = 0n;
      for (let index = 6; index < 12; index += 1) mac = (mac << 8n) | BigInt(copy[index] ?? 0);
      return mac;
    })();
    const guestIp = from.name === "client" ? VIRTUAL_GUEST_IP : VIRTUAL_PEER_IP;
    const reply = buildArpReplyVirtual(guestMac, guestIp, VIRTUAL_PEER_MAC, VIRTUAL_PEER_IP);
    const replyTx = planVirtualTransmission(link, reverse, reply.length, tx.deliveryAt);
    if (replyTx.dropped) {
      net.dropped += 1;
      return;
    }
    virtualRecordTcpFrame(net, { name: from.name === "client" ? "server" : "client" }, reply, replyTx.deliveryAt);
    virtualScheduleToGuest(net, from, reply, replyTx.deliveryAt);
    return;
  }
  virtualRecordTcpFrame(net, from, copy, tx.deliveryAt);
  if (dest === undefined) return;
  virtualScheduleToGuest(net, dest, copy, tx.deliveryAt);
}

function virtualFireDueTimer(net) {
  let best = -1;
  for (let index = 0; index < net.timers.length; index += 1) {
    const timer = net.timers[index];
    if (timer.at > net.now) continue;
    if (best < 0 || timer.at < net.timers[best].at || (timer.at === net.timers[best].at && timer.order < net.timers[best].order)) best = index;
  }
  if (best < 0) return false;
  const [timer] = net.timers.splice(best, 1);
  net.now = Math.max(net.now, timer.at);
  timer.run();
  return true;
}

function virtualHandleSvc(net, side, service) {
  const memory = side.memory;
  if (service === 5n) return 2n;
  if (service === 30n) {
    const at = Number((VIRTUAL_HOME_BIT + 128n) / 8n);
    const now = BigInt(Math.max(0, Math.round(net.now)));
    for (let index = 0; index < 8; index += 1) memory[at + index] = Number((now >> BigInt(index * 8)) & 255n);
    return 0n;
  }
  if (service === 65n) return VIRTUAL_HOME_BIT;
  if (service === 41n) {
    const write = (offset, value) => {
      const at = Number((VIRTUAL_HOME_BIT + offset) / 8n);
      const big = BigInt(value);
      for (let index = 0; index < 8; index += 1) memory[at + index] = Number((big >> BigInt(index * 8)) & 255n);
    };
    write(192n, 262144n);
    write(256n, 8n);
    write(320n, 2n);
    return 0n;
  }
  if (service === 45n) {
    const at = Number((VIRTUAL_HOME_BIT + 256n) / 8n);
    for (let index = 0; index < 8; index += 1) memory[at + index] = 0;
    return 0n;
  }
  if (service === 42n) {
    const length = Number(virtualReadI64(memory, VIRTUAL_HOME_BIT + 128n));
    const address = Number(virtualReadI64(memory, VIRTUAL_HOME_BIT + 192n));
    if (length < 1 || length > 262144 || address < 0) return -7n;
    const frame = virtualReadBytes(memory, BigInt(address), length);
    virtualSendFromGuest(net, side, frame);
    return 0n;
  }
  if (service === 43n) {
    const capacity = Number(virtualReadI64(memory, VIRTUAL_HOME_BIT + 128n));
    const address = Number(virtualReadI64(memory, VIRTUAL_HOME_BIT + 192n));
    if (capacity < 0 || capacity > 262144 || address < 0) return -7n;
    while (side.rxQueue.length > 0 && side.rxQueue[0].at <= net.now) {
      const item = side.rxQueue.shift();
      if (item.frame.length > capacity) return -4n;
      virtualWriteBytes(memory, BigInt(address), item.frame);
      return BigInt(item.frame.length);
    }
    const waitRaw = Number(virtualReadI64(memory, VIRTUAL_HOME_BIT + 384n));
    side.pendingWaitMs = Number.isFinite(waitRaw) && waitRaw > 0 ? waitRaw : 0;
    return -1n;
  }
  throw new Error(`${side.name} unimplemented virtual service ${service}`);
}

function virtualHandleEscape(net, side, escape) {
  const regs = escape.regs;
  if (escape.opcode === 1) {
    side.state.reg[regs[0]] = 0n;
    return "cont";
  }
  if (escape.opcode === 5) {
    const rawService = side.state.reg[regs[1]] ?? 0n;
    const signedService = rawService >= (1n << 63n) ? rawService - (1n << 64n) : rawService;
    const result = virtualHandleSvc(net, side, signedService);
    side.state.reg[regs[0]] = result;
    if (signedService === 43n && result === -1n) {
      const waitMs = side.pendingWaitMs ?? 0;
      side.pendingWaitMs = 0;
      if (waitMs > 0) {
        side.waiting = true;
        side.wakeAt = net.now + waitMs;
        if (side.rxQueue.length > 0 && side.rxQueue[0].at < side.wakeAt) {
          side.wakeAt = Math.max(net.now, side.rxQueue[0].at);
        }
      }
      return "yield";
    }
    return "cont";
  }
  if (escape.opcode === 11) {
    const rawSeat = side.state.reg[regs[1]] ?? 0n;
    const rawField = side.state.reg[regs[2]] ?? 0n;
    const seatValue = rawSeat >= (1n << 63n) ? rawSeat - (1n << 64n) : rawSeat;
    const fieldValue = rawField >= (1n << 63n) ? rawField - (1n << 64n) : rawField;
    side.state.reg[regs[0]] = seatValue === 1n && fieldValue === 8n ? VIRTUAL_HOME_BIT : 0n;
    return "cont";
  }
  if (escape.opcode === 27) {
    const rawMs = side.state.reg[regs[0]] ?? 0n;
    const signedMs = rawMs >= (1n << 63n) ? rawMs - (1n << 64n) : rawMs;
    const ms = Number(signedMs);
    const wait = Math.max(0, Math.min(1000, Number.isFinite(ms) ? ms : 0));
    side.waiting = true;
    side.wakeAt = net.now + wait;
    return "yield";
  }
  throw new Error(`${side.name} unimplemented virtual escape opcode ${escape.opcode}`);
}

async function virtualSlice(native, net, side, limit = 50_000_000) {
  let steps = 0;
  while (steps < limit) {
    steps += 1;
    let outcome;
    try {
      outcome = native.stepNative(side.state, side.port);
    } catch (error) {
      throw new Error(`${side.name} fault rip=${side.state.rip.toString()} ${native.nativeFaultDetail()} ${error instanceof Error ? error.message : ""}`);
    }
    if (outcome === "cont") continue;
    if (outcome === "halt") {
      side.halted = true;
      side.rax = virtualReadI64(side.state.reg, 0n);
      return;
    }
    if (outcome === "fault" || outcome === "syscall" || typeof outcome === "string") {
      throw new Error(`${side.name} stopped ${String(outcome)} rip=${side.state.rip.toString()} ${native.nativeFaultDetail()}`);
    }
    if (outcome.kind !== "escape") throw new Error(`${side.name} unknown virtual stop`);
    const action = virtualHandleEscape(net, side, outcome);
    side.state.rip = outcome.next;
    if (action === "yield") return;
  }
  throw new Error(`${side.name} virtual instruction limit rip=${side.state.rip.toString()} now=${net.now}`);
}

async function virtualRunNet(native, net) {
  let guard = 0;
  while (true) {
    const guests = net.nodes.filter((node) => !node.script);
    if (guests.every((guest) => guest.halted)) return;
    while (virtualFireDueTimer(net)) {
      guard += 1;
      if (guard > 5_000_000) throw new Error("virtual net timer guard");
    }
    for (const guest of guests) {
      if (guest.halted) continue;
      if (!guest.waiting || guest.wakeAt <= net.now) {
        guest.waiting = false;
        await virtualSlice(native, net, guest);
        guard += 1;
        if (guard > 5_000_000) throw new Error("virtual net slice guard");
      }
    }
    while (virtualFireDueTimer(net)) {
      guard += 1;
      if (guard > 5_000_000) throw new Error("virtual net timer guard 2");
    }
    if (guests.every((guest) => guest.halted)) return;
    const runnable = guests.some((guest) => !guest.halted && (!guest.waiting || guest.wakeAt <= net.now));
    if (runnable) continue;
    let next = Number.POSITIVE_INFINITY;
    for (const guest of guests) {
      if (!guest.halted && guest.waiting && guest.wakeAt < next) next = guest.wakeAt;
      if (guest.rxQueue.length > 0 && guest.rxQueue[0].at < next) next = guest.rxQueue[0].at;
    }
    for (const timer of net.timers) if (timer.at < next) next = timer.at;
    if (!Number.isFinite(next)) {
      throw new Error(`virtual time deadlock now=${net.now} guests=${guests.map((guest) => `${guest.name}:halt=${guest.halted},wait=${guest.waiting},wake=${guest.wakeAt}`).join(";")}`);
    }
    net.now = Math.max(net.now, next);
  }
}

async function loadVirtualNativeModules(root) {
  const toolchainRequire = createRequire(path.join(repo, "Toolchain", "package.json"));
  const { build } = toolchainRequire("esbuild");
  const { outputFiles } = await build({
    stdin: {
      contents: `export { ZerOS as NativeRoot } from "./ZerOS-PRO/Hardware/Cpu/Native/NativeRun.ts";
        export { ZerOS as StateRoot } from "./ZerOS-PRO/Hardware/Cpu/Structure/NativeState.ts";`,
      resolveDir: root,
      sourcefile: "i1-network-virtual-entry.ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "es2022",
  });
  const mod = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
  return {
    stepNative: mod.NativeRoot.Hardware.Cpu.stepNative,
    nativeFaultDetail: mod.NativeRoot.Hardware.Cpu.nativeFaultDetail,
    freshNativeState: mod.StateRoot.Hardware.Cpu.freshNativeState,
  };
}

function compileVirtualGuest(root, scratch, name, source) {
  const paths = variantPaths(root);
  const obrc = fs.existsSync(paths.obrc)
    ? paths.obrc
    : path.join(root, "Compiler", "ObrCompiler", "obrc");
  if (!fs.existsSync(obrc)) throw new Error(`obrc not found for ${root}: ${obrc}`);
  const sourcePath = path.join(scratch, `${name}.obr`);
  const output = path.join(scratch, name);
  fs.writeFileSync(sourcePath, source, "utf8");
  const includes = [
    path.join(root, "Driver", "Nic"),
    path.join(root, "ZerOS-PRO", "Hardware", "Memory"),
    path.join(root, "ZerOS-PRO", "Hardware", "Motherboard"),
    path.join(root, "Compiler", "ObrCompiler", "lib"),
  ];
  const sources = [
    sourcePath,
    path.join(root, "Driver", "Nic", "tcp.obr"),
    path.join(root, "Driver", "Nic", "net.obr"),
    path.join(root, "Driver", "Nic", "niclib.obr"),
    path.join(root, "Compiler", "ObrCompiler", "lib", "obr", "proc", "proc.obr"),
  ];
  const args = [...sources, ...includes.flatMap((dir) => ["-I", dir]), "-o", output];
  const result = spawnSync(obrc, args, { cwd: root, encoding: "utf8", timeout: 120000, windowsHide: true });
  if (result.status !== 0 || !fs.existsSync(output)) {
    throw new Error(`${name} guest compile failed status=${String(result.status)} ${cleanText(result.stdout ?? "")}${cleanText(result.stderr ?? "")}`);
  }
  return { output, sourcePath, log: cleanText(`${result.stdout ?? ""}${result.stderr ?? ""}`) };
}

async function ensureVirtualHarness(root, cache, logs) {
  if (cache.has(root)) return cache.get(root);
  const entry = { ok: false, error: null, scratch: null, native: null, clientBytes: null, serverBytes: null, maxWindowBytes: null, compileLogs: [] };
  cache.set(root, entry);
  try {
    const maxWindow = detectTcpMaxWindow(root);
    if (!maxWindow.available) throw new Error(`TcpMaxWindow unavailable: ${maxWindow.reason}`);
    const windowBytes = Math.min(maxWindow.maxWindowBytes, 1048576);
    entry.maxWindowBytes = maxWindow.maxWindowBytes;
    entry.configuredWindowBytes = windowBytes;
    entry.scratch = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-i1-network-virtual-"));
    const native = await loadVirtualNativeModules(root);
    entry.native = native;
    const client = compileVirtualGuest(root, entry.scratch, "virtual-client", guestClientSource(windowBytes));
    const server = compileVirtualGuest(root, entry.scratch, "virtual-server", guestServerSource(windowBytes));
    entry.clientBytes = fs.readFileSync(client.output);
    entry.serverBytes = fs.readFileSync(server.output);
    entry.compileLogs.push({ name: "virtual-client", log: client.log }, { name: "virtual-server", log: server.log });
    entry.ok = true;
    logs[`virtual-compile-${path.basename(root)}`] = entry.compileLogs.map((item) => `[${item.name}]\n${item.log}`).join("\n");
  } catch (error) {
    entry.error = cleanText(error instanceof Error ? error.message : String(error));
    logs[`virtual-compile-${path.basename(root)}`] = entry.error;
  }
  return entry;
}

async function runVirtualTimeSample(root, harness, meta) {
  const constants = I1_NETWORK_CONTROLLED_LINK_CONSTANTS;
  const base = {
    phase: meta.phase,
    round: meta.round,
    variant: meta.variant,
    slot: meta.slot,
    workloadId: "network-rtt20-100mbit-16mib",
    metric: "throughput-mbit-s",
    harness: "virtual-time-emulation",
    realTime: false,
    fixedEnvironmentEligible: false,
  };
  if (harness === null || harness.ok !== true) {
    return {
      ...base,
      status: "failed",
      value: null,
      throughputMbitS: null,
      message: `virtual-time harness unavailable: ${harness?.error ?? "not prepared"}`,
      at: new Date().toISOString(),
    };
  }
  const bdpBytes = computeBdpBytes(constants.rttMs, constants.linkMbit);
  const configuredWindowBytes = harness.configuredWindowBytes;
  const windowSufficient = configuredWindowBytes >= bdpBytes;
  const preconditionMet = windowSufficient && constants.rttMs === 20 && constants.loss === 0 && constants.linkMbit === 100;
  const link = createVirtualLinkState({ rttMs: constants.rttMs, linkMbit: constants.linkMbit, loss: constants.loss });
  const net = virtualMakeNet(link);
  const client = virtualMakeGuest("client", harness.clientBytes);
  const server = virtualMakeGuest("server", harness.serverBytes);
  client.state = harness.native.freshNativeState(VIRTUAL_ENTRY_BIT);
  server.state = harness.native.freshNativeState(VIRTUAL_ENTRY_BIT);
  virtualPreparePayload(client, MIB);
  net.nodes.push(client, server);
  const wallStart = performance.now();
  try {
    await virtualRunNet(harness.native, net);
  } catch (error) {
    return {
      ...base,
      status: "failed",
      value: null,
      throughputMbitS: null,
      message: cleanText(error instanceof Error ? error.message : String(error)),
      windowBytes: configuredWindowBytes,
      maxWindowBytes: harness.maxWindowBytes,
      bdpBytes,
      windowSufficient,
      preconditionMet,
      at: new Date().toISOString(),
    };
  }
  const wallMs = performance.now() - wallStart;
  const clientRax = client.rax;
  const serverRax = server.rax;
  const clientResult = {
    conn: virtualResultWord(client, 1),
    sent: virtualResultWord(client, 2),
    stats: Array.from({ length: 14 }, (_, index) => virtualStatWord(client, index)),
  };
  const serverResult = {
    conn: virtualResultWord(server, 1),
    got: virtualResultWord(server, 2),
    payloadOk: virtualResultWord(server, 3),
    recvCode: virtualResultWord(server, 4),
    stats: Array.from({ length: 14 }, (_, index) => virtualStatWord(server, index)),
  };
  const clientData = net.frames.filter((entry) => entry.from === "client" && (entry.tcp?.payloadLength ?? 0) > 0);
  const dataStartAt = clientData.length > 0 ? Math.min(...clientData.map((entry) => entry.sentAt)) : null;
  const dataEndAt = clientData.length > 0 ? Math.max(...clientData.map((entry) => entry.at)) : null;
  const transferMs = dataStartAt !== null && dataEndAt !== null ? dataEndAt - dataStartAt : null;
  const effectiveMbit = transferMs !== null && transferMs > 0
    ? computeThroughputMbitS(constants.payloadBytes, transferMs)
    : null;
  const stopAndWait = computeFirstFlightStopAndWait(net.frames);
  const correctnessOk = clientRax === 0n
    && serverRax === 0n
    && clientResult.sent === BigInt(constants.payloadBytes)
    && serverResult.got === BigInt(constants.payloadBytes)
    && serverResult.payloadOk === 1n
    && net.dropped === 0;
  const measurementOk = correctnessOk && effectiveMbit !== null && effectiveMbit > 0;
  return {
    ...base,
    status: measurementOk ? "ok" : "failed",
    value: measurementOk ? effectiveMbit : null,
    throughputMbitS: measurementOk ? effectiveMbit : null,
    transferMs: transferMs !== null && transferMs > 0 ? transferMs : null,
    wallMs,
    virtualNowMs: net.now,
    payloadBytes: constants.payloadBytes,
    rttMs: constants.rttMs,
    loss: constants.loss,
    linkMbit: constants.linkMbit,
    windowBytes: configuredWindowBytes,
    maxWindowBytes: harness.maxWindowBytes,
    bdpBytes,
    windowSufficient,
    preconditionMet,
    stopAndWait: stopAndWait.stopAndWait,
    firstFlightSegments: stopAndWait.firstFlightSegments,
    dataSegmentsBeforeFirstAck: stopAndWait.dataSegmentsBeforeFirstAck,
    dataSegments: stopAndWait.dataSegments,
    retransmitsClient: clientResult.stats[10] ?? null,
    retransmitsServer: serverResult.stats[10] ?? null,
    clientRax: clientRax.toString(),
    serverRax: serverRax.toString(),
    clientResult: {
      conn: clientResult.conn.toString(),
      sent: clientResult.sent.toString(),
      stats: clientResult.stats.map((value) => value.toString()),
    },
    serverResult: {
      conn: serverResult.conn.toString(),
      got: serverResult.got.toString(),
      payloadOk: serverResult.payloadOk.toString(),
      recvCode: serverResult.recvCode.toString(),
      stats: serverResult.stats.map((value) => value.toString()),
    },
    correctnessOk,
    preconditionBlocker: preconditionMet ? null : (windowSufficient ? null : I1_NETWORK_BLOCKERS["window-insufficient"]),
    message: measurementOk
      ? (preconditionMet ? null : "measured virtual-time transfer; precondition window-sufficient not met (window-insufficient)")
      : "virtual-time guest transfer failed or was not verified",
    at: new Date().toISOString(),
  };
}

function controlledLinkDetectBlockers(capability) {
  const codes = capability.blockers.length > 0 ? capability.blockers : ["controlled-link-transfer-not-run"];
  return codes.map((code) => I1_NETWORK_BLOCKERS[code] ?? { code });
}

function blockedControlledLinkSample(meta, capability) {
  return {
    status: "blocked",
    phase: meta.phase,
    round: meta.round,
    variant: meta.variant,
    slot: meta.slot,
    workloadId: "network-rtt20-100mbit-16mib",
    metric: "throughput-mbit-s",
    value: null,
    throughputMbitS: null,
    measured: null,
    maxSuccess: null,
    harness: "controlled-link-detect",
    realTime: false,
    fixedEnvironmentEligible: false,
    blockers: controlledLinkDetectBlockers(capability),
    detected: capability.detected,
    message: capability.honestVerdict,
    at: new Date().toISOString(),
  };
}

function blockedControlledLinkVerification(meta, capability) {
  return {
    status: "blocked",
    phase: "verify",
    round: meta.round,
    variant: meta.variant,
    slot: 0,
    workloadId: "network-rtt20-100mbit-16mib",
    value: null,
    resultSha256: null,
    blockers: controlledLinkDetectBlockers(capability),
    message: capability.honestVerdict,
    at: new Date().toISOString(),
  };
}

/* ------------------------------- reporting -------------------------------- */

function makeVariantReport(workloadId, variant, plan, runs, options) {
  const def = I1_NETWORK_WORKLOADS[workloadId];
  const targetApplicable = !plan.variants.includes("new") || variant === "new";
  const variantRuns = runs.filter((run) => run.variant === variant);
  const samples = variantRuns.flatMap((run) => (run.samples ?? []).filter((sample) => sample.workloadId === workloadId));
  const verifications = variantRuns.flatMap((run) => (run.verifications ?? []).filter((item) => item.workloadId === workloadId));
  const warmup = samples.filter((sample) => sample.phase === "warmup");
  const scored = samples.filter((sample) => sample.phase === "scored");
  const expectedCount = variantRuns.length * (plan.warmup + plan.scored);
  const hostControls = variantRuns.flatMap((run) => (run.hostControls ?? []).filter((item) => item.workloadId === workloadId));
  const hostWarmup = hostControls.filter((item) => item.phase === "warmup");
  const hostScored = hostControls.filter((item) => item.phase === "scored");
  const mainStats = statsOfSamples(scored, def.metricField, { requirePositive: true });
  const normalStats = workloadId === "network-silent-destination"
    ? statsOfSamples(scored, "normalMs", { requirePositive: true })
    : null;
  const hostStats = workloadId === "network-internal-64mib-throughput"
    ? statsOfSamples(hostScored, "throughputMibS", { requirePositive: true })
    : null;
  const samplesAllOk = samples.length === expectedCount && samples.every((sample) => sample.status === "ok");
  const allSamplesPresent = samples.length === expectedCount;
  const verificationOk = verifications.length >= variantRuns.length
    && verifications.length > 0
    && verifications.every((item) => item.status === "ok");
  const maxSuccess = mainStats.stats !== null ? mainStats.stats.max : null;
  const checks = {};
  const reasons = [];
  let targetPass = false;
  let status = mainStats.stats !== null ? "failed" : "blocked";
  let failure = null;
  let measured = mainStats.stats;
  let extra = {};
  if (workloadId === "network-internal-1mib-data") {
    checks.samplesAllOk = samplesAllOk;
    checks.verificationOk = verificationOk;
    checks.p95Within20ms = mainStats.stats !== null && mainStats.stats.p95 <= def.threshold.p95MaxMs;
    targetPass = targetApplicable
      ? samplesAllOk && verificationOk && checks.p95Within20ms
      : samplesAllOk && verificationOk;
    if (!samplesAllOk) reasons.push(`not all planned samples ok (${samples.length}/${expectedCount})`);
    if (!verificationOk) reasons.push("verification not ok");
    if (targetApplicable && !checks.p95Within20ms) reasons.push(mainStats.stats === null ? "no valid measured samples" : `p95 ${mainStats.stats.p95} > ${def.threshold.p95MaxMs} ms`);
  } else if (workloadId === "network-internal-64mib-throughput") {
    const ratio = mainStats.stats !== null && hostStats?.stats !== null && hostStats.stats.p50 > 0
      ? mainStats.stats.p50 / hostStats.stats.p50
      : null;
    const hostAllOk = hostControls.length === expectedCount && hostControls.every((item) => item.status === "ok");
    checks.samplesAllOk = samplesAllOk;
    checks.hostControlsAllOk = hostAllOk;
    checks.verificationOk = verificationOk;
    checks.ratioWithinThreshold = ratio !== null && ratio >= def.threshold.hostControlRatioMin;
    checks.payloadCountedOnce = true;
    targetPass = targetApplicable
      ? samplesAllOk && hostAllOk && verificationOk && checks.ratioWithinThreshold
      : samplesAllOk && hostAllOk && verificationOk;
    extra = {
      hostControl: {
        harness: "loopback-tcp-binary-transfer",
        expectedCount,
        samples: hostControls.length,
        warmupCount: hostWarmup.length,
        scoredCount: hostScored.length,
        stats: hostStats?.stats ?? null,
        allOk: hostAllOk,
        countedOnce: true,
        payloadBytes: 64 * MIB,
      },
      ratioOfMedianP50: ratio,
      hostControlRatioMin: def.threshold.hostControlRatioMin,
      internalMedianMibS: mainStats.stats?.p50 ?? null,
      hostControlMedianMibS: hostStats?.stats?.p50 ?? null,
    };
    if (!samplesAllOk) reasons.push(`internal samples not all ok (${samples.length}/${expectedCount})`);
    if (!hostAllOk) reasons.push(`host control samples not all ok (${hostControls.length}/${expectedCount})`);
    if (!verificationOk) reasons.push("verification not ok");
    if (targetApplicable && !checks.ratioWithinThreshold) reasons.push(ratio === null ? "ratio unavailable (missing internal or host control samples)" : `internal/host median ratio ${ratio.toFixed(4)} < ${def.threshold.hostControlRatioMin}`);
  } else if (workloadId === "network-rtt20-100mbit-16mib") {
    if (plan.controlledLinkMode === "detect") {
      const blockedAll = samples.length === expectedCount
        && samples.every((sample) => sample.status === "blocked" && sample.value === null && sample.measured === null && sample.maxSuccess === null);
      const blockersFromSamples = [...new Set(samples.flatMap((sample) => (sample.blockers ?? []).map((item) => item.code)))];
      checks.samplesAllOk = false;
      checks.verificationOk = false;
      checks.blockedExplicitly = blockedAll;
      checks.measuredNull = mainStats.stats === null;
      checks.maxSuccessNull = maxSuccess === null;
      targetPass = false;
      measured = null;
      status = "blocked";
      const detectBlockerCodes = blockersFromSamples.length > 0
        ? blockersFromSamples
        : (options.controlledLink?.blockers?.length > 0 ? options.controlledLink.blockers : ["controlled-link-transfer-not-run"]);
      const detected = options.controlledLink?.detected ?? {};
      extra = {
        blockers: detectBlockerCodes.map((code) => I1_NETWORK_BLOCKERS[code] ?? { code }),
        blockedSamples: samples.filter((sample) => sample.status === "blocked").length,
        plannedSamples: expectedCount,
        measuredNull: mainStats.stats === null,
        maxSuccessNull: maxSuccess === null,
        detectedWindowBytes: detected.maxWindowBytes ?? null,
        requiredWindowBytes: detected.requiredWindowBytes ?? 250000,
        windowSufficient: detected.windowSufficient ?? null,
        nicImpairmentSupported: detected.nicImpairmentSupported ?? null,
        note: detectBlockerCodes.includes("controlled-link-transfer-not-run")
          ? "detect mode performs capability detection only and did not execute a real controlled transfer; planned samples retained blocked with value=null/measured=null/maxSuccess=null."
          : "No fake 20ms/100Mbit claim: preconditions are not met; planned samples retained with value=null/measured=null/maxSuccess=null.",
      };
      failure = {
        code: detectBlockerCodes[0] ?? "controlled-link-transfer-not-run",
        message: `blocked honestly: ${detectBlockerCodes.join(", ")}; detected TcpMaxWindow=${String(detected.maxWindowBytes ?? "unknown")} B, BDP=${String(detected.bdpBytes ?? 250000)} B`,
        reasons: [...detectBlockerCodes],
        detail: I1_NETWORK_BLOCKERS[detectBlockerCodes[0] ?? "controlled-link-transfer-not-run"] ?? null,
      };
      reasons.push(...failure.reasons);
    } else {
      const samplesVirtualOk = samples.length === expectedCount && samples.every((sample) => sample.status === "ok");
      const preconditionAll = samples.length > 0 && samples.every((sample) => sample.preconditionMet === true && sample.windowSufficient === true);
      const stopAndWaitAll = samples.length > 0 && samples.every((sample) => sample.stopAndWait === false);
      checks.samplesAllOk = samplesVirtualOk;
      checks.verificationOk = verificationOk;
      checks.preconditionWindowSufficient = preconditionAll;
      checks.effectiveAtLeast70 = mainStats.stats !== null && mainStats.stats.p50 >= def.threshold.minEffectiveMbit;
      checks.forbidPerSegmentStopAndWait = stopAndWaitAll;
      checks.realTimeFixedEnvironmentEvidence = false;
      targetPass = false; // diagnostic only, never a real fixed-environment pass
      status = mainStats.stats !== null ? "failed" : "blocked";
      extra = {
        basis: I1_NETWORK_HARNESSES["virtual-time-emulation"],
        realTime: false,
        fixedEnvironmentEligible: false,
        diagnosticThresholdPass: samplesVirtualOk && verificationOk && preconditionAll && checks.effectiveAtLeast70 && stopAndWaitAll,
        windowSufficient: samples.every((sample) => sample.windowSufficient === true),
        measuredWindowBytes: samples[0]?.windowBytes ?? null,
        bdpBytes: samples[0]?.bdpBytes ?? null,
        preconditionMet: preconditionAll,
        stopAndWaitForbidden: stopAndWaitAll,
        effectiveMedianMbitS: mainStats.stats?.p50 ?? null,
        note: "deterministic virtual-time emulation with real compiled product OBR guest images; diagnostic only, NOT real wall-clock fixed-environment pass evidence; window-insufficient still recorded.",
      };
      if (!samplesVirtualOk) reasons.push(`virtual-time samples not all ok (${samples.length}/${expectedCount})`);
      if (!verificationOk) reasons.push("virtual-time verification not ok");
      if (!preconditionAll) reasons.push("precondition not met: sufficient window (TcpMaxWindow below BDP)");
      if (!checks.effectiveAtLeast70) reasons.push(mainStats.stats === null ? "no valid virtual-time samples" : `virtual median effective ${mainStats.stats.p50.toFixed(3)} < ${def.threshold.minEffectiveMbit} Mbit/s`);
      if (!stopAndWaitAll) reasons.push("per-segment stop-and-wait detected");
      reasons.push("virtual-time-emulation is not real-time fixed-environment evidence");
      const harnessFailed = samples.some((sample) => sample.status === "failed" && typeof sample.windowBytes !== "number");
      failure = {
        code: harnessFailed ? "virtual-time-harness-failed" : (preconditionAll ? "virtual-time-diagnostic-only" : "window-insufficient"),
        message: reasons.join("; "),
        reasons: [...reasons],
        detail: harnessFailed ? null : (preconditionAll ? null : I1_NETWORK_BLOCKERS["window-insufficient"]),
      };
    }
  } else if (workloadId === "network-silent-destination") {
    const normalPromptPass = normalStats?.stats !== null
      && normalStats.stats.max < 800
      && scored.length > 0
      && scored.every((sample) => sample.normalPromptNotFullBudget === true || sample.status !== "ok");
    const silentWithin800 = mainStats.stats !== null && mainStats.stats.max <= def.threshold.maxMs;
    const verificationsOk = verificationOk;
    const longWaitRecorded = verifications.length > 0 && verifications.every((item) =>
      item.explicitLongWait !== undefined
      && item.explicitLongWait.reportedSeparately === true
      && item.explicitLongWait.thresholdApplied === false
      && Number.isFinite(item.explicitLongWait.totalMs));
    const silentUdpValues = verifications.map((item) => item.silentUdpMs).filter((value) => Number.isFinite(value) && value > 0);
    checks.samplesAllOk = samplesAllOk;
    checks.verificationOk = verificationsOk;
    checks.silentWithin800ms = silentWithin800;
    checks.normalTargetPrompt = normalPromptPass;
    checks.explicitLongWaitSeparate = longWaitRecorded;
    targetPass = targetApplicable
      ? samplesAllOk && verificationsOk && silentWithin800 && normalPromptPass && longWaitRecorded
      : samplesAllOk && verificationsOk && longWaitRecorded && normalStats?.stats !== null;
    extra = {
      normalStats: normalStats?.stats ?? null,
      normalWithin800ms: normalStats?.stats !== null && normalStats.stats.max < 800,
      normalNotSleepingFullBudget: normalPromptPass,
      silentMaxMs: mainStats.stats?.max ?? null,
      silentUdpVerificationStats: silentUdpValues.length > 0 ? summarizeSamples(silentUdpValues) : null,
      explicitLongWait: verifications.map((item) => item.explicitLongWait ?? null).filter(Boolean),
      cells: I1_NETWORK_SILENT_CELLS,
      note: "normal target must respond promptly; silent request total deadline <=800ms; explicit ping -W 1.5 long wait is reported separately with its own semantics, not held to 800ms.",
    };
    if (!samplesAllOk) reasons.push(`silent samples not all ok (${samples.length}/${expectedCount})`);
    if (!verificationsOk) reasons.push("verification not ok");
    if (!silentWithin800) reasons.push(mainStats.stats === null ? "no valid silent samples" : `silent max ${mainStats.stats.max.toFixed(3)} > ${def.threshold.maxMs} ms`);
    if (!normalPromptPass) reasons.push("normal target did not answer promptly below 800 ms budget");
    if (!longWaitRecorded) reasons.push("explicit long wait semantics not recorded separately");
  }
  if (!targetPass && failure === null) {
    const code = status === "blocked" ? "blocked" : "target-failed";
    failure = {
      code,
      message: reasons.length > 0 ? reasons.join("; ") : "target check failed",
      reasons: reasons.slice(),
    };
  }
  if (targetPass) status = "pass";
  else if (mainStats.stats === null && status === "failed" && samples.every((sample) => sample.status === "blocked")) status = "blocked";
  const verificationHashes = [...new Set(verifications.map((item) => item.resultSha256).filter((value) => typeof value === "string" && value.length > 0))].sort();
  return {
    workloadId,
    variant,
    ok: targetPass,
    status,
    harness: plan.workloads[workloadId]?.harness ?? def.harness,
    metric: def.metric,
    metricField: def.metricField,
    unit: def.unit,
    thresholds: def.threshold,
    targetApplicable,
    runs: variantRuns.length,
    planned: {
      runs: plan.runs.filter((run) => run.variant === variant).length,
      samplesPerRun: plan.warmup + plan.scored,
      samples: plan.runs.filter((run) => run.variant === variant).length * (plan.warmup + plan.scored),
      verifications: plan.runs.filter((run) => run.variant === variant).length,
    },
    executed: {
      runs: variantRuns.length,
      warmup: warmup.length,
      scored: scored.length,
      verifications: verifications.length,
      hostControls: hostControls.length,
    },
    allSamplesPresent,
    allSamplesOk: samplesAllOk,
    verificationOk,
    stats: mainStats.stats,
    measured,
    maxSuccess,
    checks,
    failure,
    reasons,
    extra,
    resultSha256: verificationHashes.length === 1 ? verificationHashes[0] : null,
    verificationHashes,
    verificationCells: verifications.map((item) => ({
      status: item.status,
      round: item.round,
      cells: item.cells ? Object.fromEntries(Object.entries(item.cells).map(([id, cell]) => [id, {
        status: cell.status,
        exitCode: cell.exitCode,
        submitToPromptMs: cell.submitToPromptMs,
        stdout: cell.stdout,
        stderr: cell.stderr,
        eventComplete: cell.eventComplete,
        traceOffClean: cell.traceOffClean,
        peerDelta: cell.peerDelta,
      }])) : null,
      explicitLongWait: item.explicitLongWait ?? null,
      silentMs: item.silentMs ?? null,
      normalMs: item.normalMs ?? null,
      silentUdpMs: item.silentUdpMs ?? null,
      message: item.message ?? null,
      resultSha256: item.resultSha256 ?? null,
    })),
    warmup,
    scored,
    hostControls,
    verifications,
  };
}

export function buildNetworkReport(plan, options, context) {
  const { runs, capability, controlledLink, provenance, environment, cleanup, sessionErrors, fatalError, logs, scratchCleanup } = context;
  const workloads = {};
  const targetVariant = plan.variants.includes("new") ? "new" : plan.variants[0];
  let allTargetsPass = true;
  for (const workloadId of plan.selection) {
    const def = I1_NETWORK_WORKLOADS[workloadId];
    const variants = {};
    for (const variant of plan.variants) {
      variants[variant] = makeVariantReport(workloadId, variant, plan, runs, { controlledLink });
    }
    const targetOk = variants[targetVariant].ok;
    if (!targetOk) allTargetsPass = false;
    const hashSets = plan.variants.map((variant) => variants[variant].verificationHashes);
    const hashMatch = plan.variants.length < 2
      ? null
      : hashSets.every((set) => set.length === hashSets[0].length && set.every((value, index) => value === hashSets[0][index]));
    const baselineComparable = plan.variants.every((variant) => variants[variant].verificationOk);
    const reasons = [];
    const baselineReasons = [];
    if (!hashMatch && hashMatch !== null) {
      if (baselineComparable) {
        reasons.push("verification result hash mismatch across variants");
        allTargetsPass = false;
      } else {
        baselineReasons.push("old baseline verification failed or is unsupported; result hash comparison recorded as mismatch");
      }
    }
    const targetPass = targetOk && (baselineComparable ? hashMatch !== false : true);
    const blocked = plan.variants.some((variant) => variants[variant].status === "blocked");
    workloads[workloadId] = {
      workloadId,
      title: def.title,
      harness: plan.workloads[workloadId]?.harness ?? def.harness,
      metric: def.metric,
      unit: def.unit,
      threshold: def.threshold,
      targetVariant,
      targetPass,
      blocked,
      resultHashMatch: hashMatch,
      baselineComparable,
      reasons: [
        ...reasons,
        ...baselineReasons,
        ...plan.variants.flatMap((variant) => (variants[variant].ok || variant !== targetVariant ? [] : [`${variant}: ${variants[variant].reasons.join("; ")}`])),
      ],
      baselineReasons: [
        ...baselineReasons,
        ...plan.variants.flatMap((variant) => (variant === targetVariant || variants[variant].ok ? [] : [`${variant}: ${variants[variant].reasons.join("; ")}`])),
      ],
      variants,
    };
  }
  const plannedRuns = options.limitRuns !== null ? plan.runs.slice(0, options.limitRuns) : plan.runs;
  const plannedSlotCount = plan.selection.length * (plan.warmup + plan.scored);
  const inventoryProblems = [];
  if (runs.length !== plannedRuns.length) inventoryProblems.push(`runs ${runs.length} != ${plannedRuns.length}`);
  for (const planRun of plannedRuns) {
    const run = runs.find((item) => item.position === planRun.position);
    if (run === undefined) {
      inventoryProblems.push(`missing run position ${planRun.position}`);
      continue;
    }
    for (const workloadId of plan.selection) {
      const samples = (run.samples ?? []).filter((sample) => sample.workloadId === workloadId);
      if (samples.length !== plan.warmup + plan.scored) {
        inventoryProblems.push(`${planRun.label} ${workloadId}: samples ${samples.length} != ${plan.warmup + plan.scored}`);
      }
      for (const phase of ["warmup", "scored"]) {
        const expectedSlots = phase === "warmup" ? plan.warmup : plan.scored;
        const seen = new Set(samples.filter((sample) => sample.phase === phase).map((sample) => sample.slot));
        for (let slot = 0; slot < expectedSlots; slot += 1) {
          if (!seen.has(slot)) inventoryProblems.push(`${planRun.label} ${workloadId} missing ${phase}[${slot}]`);
        }
      }
      const verifications = (run.verifications ?? []).filter((item) => item.workloadId === workloadId);
      if (verifications.length < 1) inventoryProblems.push(`${planRun.label} ${workloadId} missing verification`);
    }
  }
  const allSamples = runs.flatMap((run) => [...(run.samples ?? []), ...(run.hostControls ?? []), ...(run.verifications ?? [])]);
  const zeroFillProblems = [];
  for (const run of runs) {
    for (const item of [...(run.samples ?? []), ...(run.hostControls ?? [])]) {
      if (item.status !== "ok" && (item.value === 0 || item.measured === 0 || item.throughputMibS === 0 || item.dataPhaseMs === 0 || item.totalMs === 0)) {
        zeroFillProblems.push(`${run.label} ${item.workloadId} ${item.status} emitted zero value`);
      }
      if (item.status === "ok" && (typeof item.value !== "number" || item.value <= 0)) {
        zeroFillProblems.push(`${run.label} ${item.workloadId} ok sample missing positive value`);
      }
      if (item.status === "blocked" && (item.value !== null || item.measured !== null || item.maxSuccess !== null)) {
        zeroFillProblems.push(`${run.label} ${item.workloadId} blocked sample has non-null value/measured/maxSuccess`);
      }
    }
  }
  const traceFalse = allSamples.filter((item) => item.traceOffClean !== undefined && item.traceOffClean !== null && item.traceOffClean !== true);
  const realConsoleErrors = runs.flatMap((run) => (run.consoleErrors ?? []).filter((item) => item.ignored !== true));
  const evidenceChecks = {
    noFatalError: fatalError === null,
    noSessionErrors: (sessionErrors ?? []).length === 0,
    allSamplesRetained: inventoryProblems.length === 0,
    zeroFillAbsent: zeroFillProblems.length === 0,
    traceOffStatusOnlyClean: traceFalse.length === 0,
    debugFlagsZeroDuringRuns: cleanup.flags.debugFlagsZeroDuringRuns === true,
    debugFlagsRestored: cleanup.flags.debugRestored === true,
    displayFlagsRestored: cleanup.flags.displayRestored === true,
    profilesRemoved: cleanup.profilesRemoved === true,
    processesCleaned: cleanup.processesCleaned === true,
    fixedPortsReleased: cleanup.serverPortsReleased === true && cleanup.debugPortReleased === true,
    noRealConsoleErrors: realConsoleErrors.length === 0,
    noZeroThroughputPlaceholders: zeroFillProblems.length === 0,
    rttDetectBlockedExplicitly: !plan.selection.includes("network-rtt20-100mbit-16mib") || plan.controlledLinkMode !== "detect"
      || plan.variants.every((variant) => workloads["network-rtt20-100mbit-16mib"]?.variants?.[variant]?.checks?.blockedExplicitly === true
        && workloads["network-rtt20-100mbit-16mib"]?.variants?.[variant]?.extra?.measuredNull === true
        && workloads["network-rtt20-100mbit-16mib"]?.variants?.[variant]?.extra?.maxSuccessNull === true),
    hostControlMeasuredFor64MiB: !plan.selection.includes("network-internal-64mib-throughput")
      || plan.variants.every((variant) => (workloads["network-internal-64mib-throughput"]?.variants?.[variant]?.extra?.hostControl?.scoredCount ?? 0) > 0
        && workloads["network-internal-64mib-throughput"]?.variants?.[variant]?.extra?.hostControl?.countedOnce === true),
    virtualTimeNotClaimedReal: !plan.selection.includes("network-rtt20-100mbit-16mib") || plan.controlledLinkMode !== "virtual-time"
      || plan.variants.every((variant) => workloads["network-rtt20-100mbit-16mib"]?.variants?.[variant]?.checks?.realTimeFixedEnvironmentEvidence === false),
  };
  const evidenceFailed = Object.entries(evidenceChecks).filter(([, value]) => value !== true).map(([name]) => name);
  const probeOk = fatalError === null
    && (sessionErrors ?? []).length === 0
    && inventoryProblems.length === 0
    && zeroFillProblems.length === 0
    && traceFalse.length === 0
    && cleanup.flags.debugFlagsZeroDuringRuns === true
    && cleanup.flags.debugRestored === true
    && cleanup.flags.displayRestored === true
    && cleanup.profilesRemoved === true
    && cleanup.processesCleaned === true
    && cleanup.serverPortsReleased === true
    && cleanup.debugPortReleased === true
    && realConsoleErrors.length === 0
    && evidenceChecks.rttDetectBlockedExplicitly === true
    && evidenceChecks.hostControlMeasuredFor64MiB === true
    && evidenceChecks.virtualTimeNotClaimedReal === true;
  const evidenceComplete = probeOk
    && plan.gates.hotProfileSatisfied
    && plan.variants.length === 2
    && options.limitRuns === null;
  const targetsPass = allTargetsPass && Object.values(workloads).every((item) => item.targetPass === true);
  const ok = evidenceComplete && targetsPass;
  const finishedAt = new Date().toISOString();
  const report = {
    schema: I1_NETWORK_SCHEMA,
    buildId: BUILD_ID,
    startedAt: context.startedAt,
    finishedAt,
    ok,
    probeOk,
    evidenceComplete,
    targetsPass,
    error: fatalError !== null ? cleanText(fatalError) : (evidenceFailed.length > 0 ? `evidence checks: ${evidenceFailed.join(", ")}` : (targetsPass ? null : "one or more workload target checks failed or are blocked")),
    evidenceChecks,
    evidenceFailed,
    inventoryProblems,
    zeroFillProblems,
    options: {
      root: options.root,
      oldRoot: options.oldRoot,
      chrome: options.chrome,
      nicBin: options.nicBin,
      workloads: options.workloads,
      variants: plan.variants,
      first: plan.first,
      profile: options.profile,
      rounds: plan.rounds,
      warmup: plan.warmup,
      scored: plan.scored,
      width: options.width,
      height: options.height,
      debugPort: options.debugPort,
      keyDelay: options.keyDelay,
      preEnterDelayMs: options.preEnterDelayMs,
      normalTimeoutMs: options.normalTimeoutMs,
      controlledLink: options.controlledLink,
      limitRuns: options.limitRuns,
    },
    fixedPorts: { ...I1_NETWORK_FIXED_PORTS },
    plan,
    provenance,
    environment,
    controlledLink,
    capabilities: capability,
    workloads,
    runs,
    sessionErrors,
    cleanup,
    scratchCleanup,
    processLogs: Object.keys(logs ?? {}),
    notes: buildNotes({
      plan,
      report: {
        ok,
        evidenceComplete,
        targetsPass,
        evidenceChecks,
        workloads,
        controlledLink,
        cleanup,
        sessionErrors,
      },
    }),
  };
  return report;
}

export function buildNotes(reportOrInput) {
  const report = reportOrInput?.report ?? reportOrInput;
  const plan = reportOrInput?.plan ?? report?.plan;
  const lines = [];
  lines.push("# I1 line-104 network probe notes");
  lines.push("");
  lines.push("## Bases (honest definitions)");
  lines.push("");
  for (const [id, harness] of Object.entries(I1_NETWORK_HARNESSES)) {
    lines.push(`- \`${id}\` (real=${String(harness.real)}, fixedEnvironmentEligible=${String(harness.fixedEnvironmentEligible)}): ${harness.description}`);
    if (harness.limitation) lines.push(`  - limitation: ${harness.limitation}`);
  }
  lines.push("");
  lines.push("## Workload mapping");
  lines.push("");
  lines.push("- `network-internal-1mib-data`: real zeros-nic virtual wire ZNC2 segment `virtual:i1bench`, one 1 MiB frame, full byte verification; data phase = wall clock TX submit -> RX complete; p95 <= 20 ms.");
  lines.push("- `network-internal-64mib-throughput`: real zeros-nic virtual wire 64 MiB = 64 x 1 MiB frames in ZNC2 batches with the receiver ZNC2 endpoint in a separate Node process (independent JS event loop; every byte verified in that receiver process); payload counted once; compared to same-run same-host loopback TCP 64 MiB binary control (ephemeral 127.0.0.1 port, receiving server also in a separate Node process, counted once); internal/host median ratio >= 0.5 for the new variant. The old baseline records the same measurements without gating new-variant thresholds.");
  lines.push("- `network-rtt20-100mbit-16mib`: default `--controlled-link=detect` performs capability detection only (NIC shaping options, host traffic-control availability, TcpMaxWindow vs BDP 250000 B) and never fabricates a transfer; planned samples are retained blocked with value=null/measured=null/maxSuccess=null and the detected blockers/preconditions recorded. Optional `--controlled-link=virtual-time` runs a deterministic virtual-time guest harness (real compiled OBR guest images, exact 20 ms RTT propagation, 0 loss, 100 Mbit/s strict serialization, real product max window) and is explicitly labelled non-real-time, not fixed-environment eligible, and never claims a pass if window-insufficient.");
  lines.push("- `network-silent-destination`: real headed page + `/app/netecho` + local virtual-switch peer modes: normal (ARP+UDP echo, must answer promptly <800 ms), silent (no ARP reply, total deadline <=800 ms), arp-only application-silent (secondary), explicit long wait `ping -c 1 -W 1.5 10.0.0.1` reported separately with user-visible `-W` semantics.");
  lines.push("");
  lines.push("## Fixed environment");
  lines.push("");
  lines.push("- Headed Chrome <= 2K, clean temporary profile, foreground page; Vite fixed port 5181 (strictPort; 5173 forbidden); single NAS on 8765; NIC virtual wire on 8766; `/boot/debug` forced to 0 status-only trace and restored byte-for-byte; display flag set to fixed requested size and restored byte-for-byte.");
  lines.push("- Raw samples retained (including blocked/failed/missing); failed/blocked values are null, never zero-filled; host control counted once; evidence UTF-8 without NUL and covered by SHA256SUMS except SHA256SUMS itself.");
  lines.push("");
  if (report?.controlledLink !== undefined) {
    lines.push("## Controlled-link detection");
    lines.push("");
    lines.push(`- blockers: ${JSON.stringify(report.controlledLink.blockers)}`);
    lines.push(`- maxWindowBytes: ${String(report.controlledLink.detected?.maxWindowBytes)}; BDP: ${String(report.controlledLink.detected?.bdpBytes)}; windowSufficient: ${String(report.controlledLink.detected?.windowSufficient)}`);
    lines.push(`- NIC impairment supported: ${String(report.controlledLink.detected?.nicImpairmentSupported)}; host traffic control attempted: ${String(report.controlledLink.detected?.hostTrafficControl?.attempted)}`);
    lines.push(`- verdict: ${report.controlledLink.honestVerdict}`);
    lines.push("");
  }
  if (report?.evidenceChecks !== undefined) {
    lines.push("## Evidence checks");
    lines.push("");
    for (const [name, value] of Object.entries(report.evidenceChecks)) lines.push(`- ${name}: ${String(value)}`);
    lines.push("");
  }
  if (report?.workloads !== undefined) {
    lines.push("## Workload outcomes");
    lines.push("");
    for (const [id, item] of Object.entries(report.workloads)) {
      lines.push(`- ${id}: targetPass=${String(item.targetPass)} blocked=${String(item.blocked)} reasons=${JSON.stringify(item.reasons)}`);
      for (const [variant, data] of Object.entries(item.variants ?? {})) {
        lines.push(`  - ${variant}: status=${data.status} stats=${data.stats ? JSON.stringify(data.stats) : "null"} maxSuccess=${data.maxSuccess === null ? "null" : Number(data.maxSuccess).toFixed(3)} checks=${JSON.stringify(data.checks)} failure=${data.failure ? data.failure.code : "null"}`);
        if (data.extra?.hostControl) lines.push(`    - hostControl: ${JSON.stringify(data.extra.hostControl)} ratio=${data.extra.ratioOfMedianP50 ?? "null"}`);
        if (data.extra?.explicitLongWait) lines.push(`    - explicitLongWait: ${JSON.stringify(data.extra.explicitLongWait)}`);
      }
    }
    lines.push("");
  }
  if (report?.cleanup !== undefined) {
    lines.push("## Cleanup");
    lines.push("");
    lines.push(`- flags: ${JSON.stringify(report.cleanup.flags)}`);
    lines.push(`- profilesRemoved: ${String(report.cleanup.profilesRemoved)}; processesCleaned: ${String(report.cleanup.processesCleaned)}; serverPortsReleased: ${String(report.cleanup.serverPortsReleased)}; debugPortReleased: ${String(report.cleanup.debugPortReleased)}`);
    lines.push("");
  }
  lines.push("## Later run commands (only when ports 5181/8765/8766 are free)");
  lines.push("");
  lines.push("```powershell");
  lines.push("node Toolchain/i1-network-probe.mjs --out=<evidence-dir> --plan-only --variants=old,new --first=old --profile=hot");
  lines.push("node Toolchain/i1-network-probe.mjs --out=<evidence-dir> --dry-run --root=<worktree-root> --old-root=<sealed-old-root> --chrome=<chrome-path>");
  lines.push("node Toolchain/i1-network-probe.mjs --out=<evidence-dir> --root=<worktree-root> --old-root=<sealed-old-root> --variants=old,new --first=old --profile=single --workloads=network-internal-1mib-data,network-internal-64mib-throughput,network-silent-destination --nic-bin=<zeros-nic.exe> --width=1280 --height=900 --debug-port=9421");
  lines.push("```");
  lines.push("");
  lines.push("For the virtual-time diagnostic (guest-only, not real-time fixed-environment evidence):");
  lines.push("");
  lines.push("```powershell");
  lines.push("node Toolchain/i1-network-probe.mjs --out=<dir> --profile=single --workloads=network-rtt20-100mbit-16mib --controlled-link=virtual-time --variants=new");
  lines.push("```");
  lines.push("");
  return `${lines.join("\n")}\n`;
}

/* ------------------------------ file writers ------------------------------- */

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
  fs.writeFileSync(file, `${JSON.stringify(cleanDeep(value), null, 2)}\n`, "utf8");
}

function writeText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, cleanText(text), "utf8");
}

function detectHostInfo(chrome) {
  return {
    platform: process.platform,
    arch: process.arch,
    release: os.release(),
    node: process.version,
    cpus: os.cpus().length,
    totalMemBytes: os.totalmem(),
    chrome: chrome ?? null,
    chromeSha256: chrome !== null && fs.existsSync(chrome) ? sha256File(chrome) : null,
    fixedPorts: { ...I1_NETWORK_FIXED_PORTS },
    maxChromeDimension: MAX_DIMENSION,
    capturedAt: new Date().toISOString(),
  };
}

function fillRunMissingSamples(runResult, planRun, selection, reason) {
  for (const workloadId of selection) {
    const def = I1_NETWORK_WORKLOADS[workloadId];
    for (const phase of ["warmup", "scored"]) {
      const count = phase === "warmup" ? planRun.warmup : planRun.scored;
      for (let slot = 0; slot < count; slot += 1) {
        const exists = runResult.samples.some((sample) => sample.workloadId === workloadId && sample.phase === phase && sample.slot === slot);
        if (!exists) {
          runResult.samples.push({
            status: "missing",
            phase,
            round: planRun.round,
            variant: planRun.variant,
            slot,
            workloadId,
            metric: def.metric,
            value: null,
            message: reason,
            at: new Date().toISOString(),
          });
        }
      }
    }
    const hasVerification = runResult.verifications.some((item) => item.workloadId === workloadId);
    if (!hasVerification) {
      runResult.verifications.push({
        status: "missing",
        phase: "verify",
        round: planRun.round,
        variant: planRun.variant,
        slot: 0,
        workloadId,
        value: null,
        resultSha256: null,
        message: reason,
        at: new Date().toISOString(),
      });
    }
  }
}

function emptyCleanup(reason) {
  return {
    flags: {
      debugBefore: {},
      displayBefore: {},
      debugWrittenHex: "00",
      displayWrittenHex: null,
      debugFlagsZeroDuringRuns: false,
      debugRestored: true,
      displayRestored: true,
    },
    profilesRemoved: true,
    processesCleaned: true,
    serverPortsReleased: true,
    debugPortReleased: true,
    note: reason,
  };
}

/* --------------------------------- run ------------------------------------ */

async function runWorkloadForRun(runResult, planRun, workloadId, session, options, context) {
  const plan = context.plan;
  const def = I1_NETWORK_WORKLOADS[workloadId];
  const phases = [["warmup", planRun.warmup], ["scored", planRun.scored]];
  if (workloadId === "network-rtt20-100mbit-16mib" && plan.controlledLinkMode === "detect") {
    for (const [phase, count] of phases) {
      for (let slot = 0; slot < count; slot += 1) {
        runResult.samples.push(blockedControlledLinkSample({ phase, round: planRun.round, variant: planRun.variant, slot }, context.controlledLink));
      }
    }
    runResult.verifications.push(blockedControlledLinkVerification({ round: planRun.round, variant: planRun.variant }, context.controlledLink));
    return;
  }
  if (workloadId === "network-rtt20-100mbit-16mib" && plan.controlledLinkMode === "virtual-time") {
    const root = planRun.variant === "old" ? options.oldRoot : options.root;
    const harness = await ensureVirtualHarness(root, context.virtualHarnessCache, context.logs);
    const verifyMeta = { phase: "verify", round: planRun.round, variant: planRun.variant, slot: 0 };
    const verifySample = await runVirtualTimeSample(root, harness, verifyMeta);
    runResult.verifications.push({
      status: verifySample.status === "ok" ? "ok" : verifySample.status,
      phase: "verify",
      round: planRun.round,
      variant: planRun.variant,
      slot: 0,
      workloadId,
      frameSha256: null,
      payloadBytes: I1_NETWORK_CONTROLLED_LINK_CONSTANTS.payloadBytes,
      verified: verifySample.status === "ok" && verifySample.correctnessOk === true,
      transfer: verifySample,
      resultSha256: verifySample.status === "ok" ? sha256(Buffer.from(JSON.stringify({
        payloadBytes: verifySample.payloadBytes,
        clientRax: verifySample.clientRax,
        serverRax: verifySample.serverRax,
        clientSent: verifySample.clientResult?.sent ?? null,
        serverGot: verifySample.serverResult?.got ?? null,
        serverPayloadOk: verifySample.serverResult?.payloadOk ?? null,
      }), "utf8")) : null,
      message: verifySample.message ?? null,
      at: new Date().toISOString(),
    });
    for (const [phase, count] of phases) {
      for (let slot = 0; slot < count; slot += 1) {
        const sample = await runVirtualTimeSample(root, harness, { phase, round: planRun.round, variant: planRun.variant, slot });
        runResult.samples.push(sample);
        if (phase === "scored") process.stderr.write(`[i1-network] ${planRun.label} ${workloadId} ${phase}[${String(slot)}] ${sample.status} Mbit/s=${sample.value === null ? "null" : Number(sample.value).toFixed(3)} windowSufficient=${String(sample.windowSufficient)} stopAndWait=${String(sample.stopAndWait)}\n`);
      }
    }
    return;
  }
  if (workloadId === "network-internal-1mib-data" || workloadId === "network-internal-64mib-throughput") {
    const payloadBytes = workloadId === "network-internal-1mib-data" ? MIB : 64 * MIB;
    const pair = await ensureBenchPair(session);
    if (pair === null) {
      const reason = session.nic?.missing ? "nic-binary-missing" : (session.nic?.errorCode ?? session.nic?.pairError ?? session.nic?.error ?? "nic-wire-unavailable");
      runResult.verifications.push({
        status: session.nic?.missing ? "blocked" : "failed",
        phase: "verify",
        round: planRun.round,
        variant: planRun.variant,
        slot: 0,
        workloadId,
        value: null,
        resultSha256: null,
        blocker: session.nic?.missing ? I1_NETWORK_BLOCKERS["nic-binary-missing"] : null,
        message: reason,
        at: new Date().toISOString(),
      });
      for (const [phase, count] of phases) {
        for (let slot = 0; slot < count; slot += 1) {
          runResult.samples.push({
            status: session.nic?.missing ? "blocked" : "failed",
            phase,
            round: planRun.round,
            variant: planRun.variant,
            slot,
            workloadId,
            metric: def.metric,
            value: null,
            dataPhaseMs: null,
            throughputMibS: null,
            message: reason,
            blocker: session.nic?.missing ? I1_NETWORK_BLOCKERS["nic-binary-missing"] : null,
            at: new Date().toISOString(),
          });
        }
      }
      return;
    }
    if (session.__nicBaseFrame === undefined) {
      session.__nicBaseFrame = makeDeterministicFrame(MIB, { seed: 0x5a });
      session.__nicPlan1 = buildNicTransferPlan(MIB, session.__nicBaseFrame);
      session.__nicPlan64 = buildNicTransferPlan(64 * MIB, session.__nicBaseFrame);
    }
    const transferPlan = payloadBytes === MIB ? session.__nicPlan1 : session.__nicPlan64;
    const verifyTransfer = await transferNicWire(pair, transferPlan, session.__nicBaseFrame, 30000).catch((error) => ({
      status: "failed",
      verified: false,
      message: cleanText(error instanceof Error ? error.message : String(error)),
    }));
    const verifyRecord = {
      status: verifyTransfer.status === "ok" && verifyTransfer.verified === true ? "ok" : "failed",
      phase: "verify",
      round: planRun.round,
      variant: planRun.variant,
      slot: 0,
      workloadId,
      payloadBytes,
      verified: verifyTransfer.verified === true,
      frameSha256: transferPlan.frameSha256,
      resultSha256: transferPlan.frameSha256,
      transfer: verifyTransfer,
      message: verifyTransfer.message ?? null,
      at: new Date().toISOString(),
    };
    if (workloadId === "network-internal-64mib-throughput") {
      const verifyHost = await runHostControlSample(session, context.payload64, options, { phase: "verify", round: planRun.round, variant: planRun.variant, slot: 0 });
      verifyRecord.hostControl = verifyHost;
      verifyRecord.hostControlOk = verifyHost.status === "ok";
    }
    runResult.verifications.push(verifyRecord);
    if (verifyRecord.status !== "ok") {
      runResult.error = `${workloadId} verification failed: ${verifyRecord.message ?? "unknown"}`;
    }
    for (const [phase, count] of phases) {
      for (let slot = 0; slot < count; slot += 1) {
        const sample = await runNicWireSample(session, payloadBytes, options, {
          phase,
          round: planRun.round,
          variant: planRun.variant,
          slot,
          workloadId,
        });
        if (workloadId === "network-internal-64mib-throughput") {
          const host = await runHostControlSample(session, context.payload64, options, { phase, round: planRun.round, variant: planRun.variant, slot });
          runResult.hostControls.push(host);
          sample.hostControl = {
            status: host.status,
            throughputMibS: host.throughputMibS,
            elapsedMs: host.elapsedMs,
            countedOnce: true,
            message: host.message,
          };
          sample.ratio = sample.value !== null && host.value !== null ? sample.value / host.value : null;
          sample.hostControlOk = host.status === "ok";
        }
        runResult.samples.push(sample);
        if (phase === "scored") process.stderr.write(`[i1-network] ${planRun.label} ${workloadId} ${phase}[${String(slot)}] ${sample.status} value=${sample.value === null ? "null" : Number(sample.value).toFixed(3)}${sample.hostControl ? ` host=${sample.hostControl.throughputMibS === null ? "null" : Number(sample.hostControl.throughputMibS).toFixed(3)}` : ""}\n`);
      }
    }
    return;
  }
  if (workloadId === "network-silent-destination") {
    await ensureNicPeer(session);
    const verify = await runSilentVerification(session, options, { round: planRun.round, variant: planRun.variant });
    runResult.verifications.push(verify);
    if (verify.status !== "ok") runResult.error = `silent verification failed: ${verify.message}`;
    for (const [phase, count] of phases) {
      for (let slot = 0; slot < count; slot += 1) {
        const sample = await runSilentTimedSample(session, options, {
          phase,
          round: planRun.round,
          variant: planRun.variant,
          slot,
        });
        runResult.samples.push(sample);
        if (phase === "scored") process.stderr.write(`[i1-network] ${planRun.label} ${workloadId} ${phase}[${String(slot)}] ${sample.status} silentMs=${sample.value === null ? "null" : Number(sample.value).toFixed(3)} normalMs=${sample.normalMs === null ? "null" : Number(sample.normalMs).toFixed(3)}\n`);
      }
    }
    return;
  }
  throw new Error(`unhandled workload ${workloadId}`);
}

async function runProbe(options) {
  const startedAt = new Date().toISOString();
  const outDir = options.out;
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const logDir = path.join(outDir, "process-logs");
  fs.mkdirSync(logDir, { recursive: true });
  const plan = buildNetworkPlan({
    workloads: options.workloads,
    variants: options.variants,
    first: options.first,
    rounds: options.rounds,
    warmup: options.warmup,
    scored: options.scored,
    profile: options.profile,
    controlledLink: options.controlledLink,
    generatedAt: options.generatedAt,
    width: options.width,
    height: options.height,
  });
  writeJson(path.join(outDir, "plan.json"), plan);
  const selection = plan.selection;
  const roots = [...new Set(plan.variants.map((variant) => (variant === "old" ? options.oldRoot : options.root)).filter(Boolean))];
  const capability = Object.fromEntries(roots.map((root) => [root, analyzeRootCapabilities(root, options, plan)]));
  const controlledLink = detectControlledLinkCapability(options, roots);
  const hostBefore = detectHostInfo(options.chrome);
  const logs = {};
  const processes = [];
  const runs = [];
  const sessionErrors = [];
  const allProfiles = [];
  const flagBackups = new Map();
  const displayBackups = new Map();
  const virtualHarnessCache = new Map();
  const scratchDirs = new Set();
  let fatalError = null;
  let debugFlagsZeroDuringRuns = false;
  let debugRestored = true;
  let displayRestored = true;
  let profilesRemoved = true;
  let processesCleaned = true;
  let serverPortsReleased = true;
  let debugPortReleased = true;
  let payload64 = null;
  let displayWritten = { mode: "auto", width: options.width, height: options.height, hex: null };
  const provenance = {
    schema: I1_NETWORK_SOURCE_STATE_SCHEMA,
    newRoot: rootProvenance(options.root),
    oldRoot: rootProvenance(options.oldRoot),
    toolPath: fileURLToPath(import.meta.url),
    toolSha256: sha256File(fileURLToPath(import.meta.url)),
    flags: {},
  };
  try {
    if (plan.selection.includes("network-internal-64mib-throughput")) {
      payload64 = makeDeterministic64MiBPayload(0x5a);
    }
    if (plan.runtime.anySession) {
      for (const root of roots) {
        const paths = variantPaths(root);
        flagBackups.set(paths.debugFlag, readFlagBytes(paths.debugFlag));
        displayBackups.set(paths.displayFlag, readFlagBytes(paths.displayFlag));
        fs.mkdirSync(path.dirname(paths.debugFlag), { recursive: true });
        fs.writeFileSync(paths.debugFlag, Buffer.from([0]));
      }
      const displayBytes = displayFixedBytes(options.width, options.height);
      displayWritten = { mode: "fixed", width: options.width, height: options.height, bytes: displayBytes.length, hex: displayBytes.toString("hex") };
      for (const root of roots) {
        const paths = variantPaths(root);
        fs.mkdirSync(path.dirname(paths.displayFlag), { recursive: true });
        fs.writeFileSync(paths.displayFlag, displayBytes);
      }
      debugFlagsZeroDuringRuns = roots.every((root) => {
        const bytes = readFlagBytes(variantPaths(root).debugFlag);
        return bytes !== null && bytes.length === 1 && bytes[0] === 0;
      });
    } else {
      debugFlagsZeroDuringRuns = true;
      debugRestored = true;
      displayRestored = true;
    }
    const plannedRuns = options.limitRuns !== null ? plan.runs.slice(0, options.limitRuns) : plan.runs;
    for (let index = 0; index < plannedRuns.length; index += 1) {
      const planRun = plannedRuns[index];
      const root = planRun.variant === "old" ? options.oldRoot : options.root;
      const tag = `run-${String(planRun.position + 1).padStart(2, "0")}-${planRun.variant}`;
      const runResult = {
        position: planRun.position,
        round: planRun.round,
        variant: planRun.variant,
        label: planRun.label,
        root,
        samples: [],
        verifications: [],
        hostControls: [],
        consoleErrors: [],
        session: null,
        launchRetries: [],
        cleanup: null,
        error: null,
      };
      let session = null;
      try {
        if (plan.runtime.anySession) {
          for (let attempt = 1; attempt <= 2; attempt += 1) {
            try {
              session = await launchVariantSession(options, planRun.variant, index, root, plan, allProfiles);
              break;
            } catch (error) {
              const message = cleanText(error instanceof Error ? error.message : String(error));
              runResult.launchRetries.push({ attempt, message });
              if (attempt >= 2) throw error;
              process.stderr.write(`[i1-network] ${tag} launch attempt ${String(attempt)} failed: ${message}; retrying\n`);
              await sleep(500);
            }
          }
          runResult.session = {
            variant: session.variant,
            root: session.root,
            debugPort: session.debugPort,
            marksCount: session.marksCount,
            install: session.install ? { ok: session.install.ok, installedAt: session.install.installedAt, trace: session.install.trace } : null,
            chromeArgs: session.chromeArgs,
            browserForeground: session.browserForeground,
            nic: session.nic === null ? null : {
              started: session.nic.started,
              missing: session.nic.missing,
              bin: session.nic.bin,
              binSource: session.nic.binSource ?? null,
              errorCode: session.nic.errorCode ?? null,
              error: session.nic.error ?? null,
              wire: session.nic.wire,
              benchSegment: session.nic.benchSegment ?? null,
              pairError: session.nic.pairError ?? null,
              peerError: session.nic.peerError ?? null,
            },
            hostControlReady: session.hostControl !== null,
            hostControlError: session.hostControlError,
          };
        }
        for (const workloadId of selection) {
          try {
            await runWorkloadForRun(runResult, planRun, workloadId, session, options, {
              plan,
              controlledLink,
              payload64,
              virtualHarnessCache,
              logs,
            });
          } catch (error) {
            const message = cleanText(error instanceof Error ? error.stack ?? error.message : String(error));
            runResult.error = runResult.error === null ? `${workloadId}: ${message}` : `${runResult.error}; ${workloadId}: ${message}`;
            process.stderr.write(`[i1-network] ${tag} ${workloadId} error: ${message}\n`);
          }
        }
        if (session !== null) runResult.consoleErrors = consoleErrorsFrom(session.cdp.events);
        fillRunMissingSamples(runResult, planRun, selection, runResult.error ?? "not executed");
      } catch (error) {
        const message = cleanText(error instanceof Error ? error.stack ?? error.message : String(error));
        sessionErrors.push({ runPosition: planRun.position, variant: planRun.variant, message });
        runResult.error = message;
        process.stderr.write(`[i1-network] ${tag} session error: ${message}\n`);
        fillRunMissingSamples(runResult, planRun, selection, `session error: ${message}`);
      } finally {
        if (session !== null) {
          try {
            runResult.cleanup = await closeVariantSession(session, logs, tag, processes);
          } catch (error) {
            runResult.cleanup = { error: cleanText(error instanceof Error ? error.message : String(error)) };
          }
        }
        runs.push(runResult);
      }
    }
  } catch (error) {
    fatalError = error instanceof Error ? error.stack ?? error.message : String(error);
  } finally {
    for (const entry of processes) killProcessTree(entry.child?.pid);
    await sleep(300);
    await waitForProcessesExit(processes, 5000);
    for (const run of runs) {
      if (run.cleanup !== null && run.cleanup !== undefined) {
        if (run.cleanup.profileRemoved !== true) profilesRemoved = false;
        if (run.cleanup.processesExited !== true) processesCleaned = false;
        if (run.cleanup.previewPortReleased !== true || run.cleanup.nasPortReleased !== true || run.cleanup.nicPortReleased !== true) serverPortsReleased = false;
        if (run.cleanup.debugPortReleased !== true) debugPortReleased = false;
      }
    }
    for (const profile of allProfiles) {
      try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 7, retryDelay: 150 }); } catch { /* swept below */ }
    }
    profilesRemoved = profilesRemoved && allProfiles.every((profile) => !fs.existsSync(profile));
    serverPortsReleased = serverPortsReleased
      && !(await isPortOpen(I1_NETWORK_FIXED_PORTS.preview))
      && !(await isPortOpen(I1_NETWORK_FIXED_PORTS.nas))
      && !(await isPortOpen(I1_NETWORK_FIXED_PORTS.nic));
    debugPortReleased = !(await isPortOpen(options.debugPort));
    processesCleaned = processesCleaned && processes.every((entry) => entry.child === undefined || entry.child.exitCode !== null || entry.child.signalCode !== null || entry.child.__spawnError !== undefined);
    if (plan.runtime.anySession) {
      debugFlagsZeroDuringRuns = debugFlagsZeroDuringRuns && roots.every((root) => {
        const bytes = readFlagBytes(variantPaths(root).debugFlag);
        return bytes !== null && bytes.length === 1 && bytes[0] === 0;
      });
    }
    const debugRestoredMap = {};
    const displayRestoredMap = {};
    for (const [file, bytes] of flagBackups) {
      try { debugRestoredMap[file] = restoreFlagBytes(file, bytes); } catch { debugRestoredMap[file] = false; }
    }
    for (const [file, bytes] of displayBackups) {
      try { displayRestoredMap[file] = restoreFlagBytes(file, bytes); } catch { displayRestoredMap[file] = false; }
    }
    debugRestored = Object.values(debugRestoredMap).every((value) => value === true);
    displayRestored = Object.values(displayRestoredMap).every((value) => value === true);
    for (const dir of scratchDirs) {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
    }
    for (const entry of virtualHarnessCache.values()) {
      if (entry?.scratch) {
        try { fs.rmSync(entry.scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
      }
    }
    provenance.flags = {
      debugBefore: Object.fromEntries([...flagBackups].map(([file, bytes]) => [file, bytes === null ? null : { bytes: bytes.length, hex: bytes.toString("hex") }])),
      displayBefore: Object.fromEntries([...displayBackups].map(([file, bytes]) => [file, bytes === null ? null : { bytes: bytes.length, hex: bytes.toString("hex") }])),
      debugWrittenHex: "00",
      displayWrittenHex: displayWritten.hex,
      displayWrittenMode: displayWritten.mode,
      debugRestoredMap,
      displayRestoredMap,
      debugFlagsZeroDuringRuns,
      debugRestored,
      displayRestored,
      profilesRemoved,
      processesCleaned,
      serverPortsReleased,
      debugPortReleased,
    };
  }
  const hostAfter = detectHostInfo(options.chrome);
  const cleanup = {
    flags: {
      debugBefore: provenance.flags.debugBefore ?? {},
      displayBefore: provenance.flags.displayBefore ?? {},
      debugWrittenHex: "00",
      displayWrittenHex: displayWritten.hex,
      displayWrittenMode: displayWritten.mode,
      debugRestoredMap: provenance.flags.debugRestoredMap ?? {},
      displayRestoredMap: provenance.flags.displayRestoredMap ?? {},
      debugFlagsZeroDuringRuns,
      debugRestored,
      displayRestored,
      profilesRemoved,
      processesCleaned,
      serverPortsReleased,
      debugPortReleased,
    },
    profilesRemoved,
    processesCleaned,
    serverPortsReleased,
    debugPortReleased,
    displayWritten,
    chromeProfiles: allProfiles.length,
    note: plan.runtime.anySession === false ? "no fixed-environment session launched for this selection; flags/ports untouched" : null,
  };
  const scratchCleanup = {
    dirsAttempted: [...scratchDirs, ...Object.values(Object.fromEntries(virtualHarnessCache)).map((entry) => entry?.scratch).filter(Boolean)],
    removed: true,
  };
  for (const [name, text] of Object.entries(logs)) writeText(path.join(logDir, `${name}.log`), text);
  const report = buildNetworkReport(plan, options, {
    runs,
    capability,
    controlledLink,
    provenance,
    environment: {
      before: hostBefore,
      after: hostAfter,
      fixedPorts: { ...I1_NETWORK_FIXED_PORTS },
      headedChrome: plan.runtime.anySession,
      width: options.width,
      height: options.height,
      debugFlagValueDuringRuns: plan.runtime.anySession ? 0 : null,
      traceMode: "status-only debug=0 during runs; restored after",
    },
    cleanup,
    sessionErrors,
    fatalError,
    logs,
    scratchCleanup,
    startedAt,
  });
  const summary = {
    schema: I1_NETWORK_SUMMARY_SCHEMA,
    generatedAt: report.finishedAt,
    ok: report.ok,
    probeOk: report.probeOk,
    evidenceComplete: report.evidenceComplete,
    targetsPass: report.targetsPass,
    error: report.error,
    outDir,
    plan: {
      profile: plan.profile,
      variants: plan.variants,
      first: plan.first,
      order: plan.order,
      rounds: plan.rounds,
      warmup: plan.warmup,
      scored: plan.scored,
      selection: plan.selection,
      controlledLinkMode: plan.controlledLinkMode,
      totalPlannedSamples: plan.totalPlannedSamples,
      totalPlannedVerifications: plan.totalPlannedVerifications,
      hotProfileSatisfied: plan.gates.hotProfileSatisfied,
    },
    counts: {
      runs: runs.length,
      samples: runs.reduce((sum, run) => sum + run.samples.length, 0),
      verifications: runs.reduce((sum, run) => sum + run.verifications.length, 0),
      hostControls: runs.reduce((sum, run) => sum + run.hostControls.length, 0),
      sessionErrors: sessionErrors.length,
    },
    controlledLink: {
      blockers: controlledLink.blockers,
      maxWindowBytes: controlledLink.detected.maxWindowBytes,
      bdpBytes: controlledLink.detected.bdpBytes,
      windowSufficient: controlledLink.detected.windowSufficient,
      nicImpairmentSupported: controlledLink.detected.nicImpairmentSupported,
      hostTrafficControlAttempted: controlledLink.detected.hostTrafficControl.attempted,
      honestVerdict: controlledLink.honestVerdict,
    },
    workloads: Object.fromEntries(Object.entries(report.workloads).map(([id, item]) => [id, {
      targetPass: item.targetPass,
      blocked: item.blocked,
      resultHashMatch: item.resultHashMatch,
      reasons: item.reasons,
      variants: Object.fromEntries(Object.entries(item.variants).map(([variant, data]) => [variant, {
        ok: data.ok,
        status: data.status,
        stats: data.stats,
        measured: data.measured,
        maxSuccess: data.maxSuccess,
        checks: data.checks,
        failure: data.failure,
        extra: data.extra,
        executed: data.executed,
      }])),
    }])),
    evidenceFailed: report.evidenceFailed,
    cleanup: {
      flags: report.cleanup.flags,
      profilesRemoved,
      processesCleaned,
      serverPortsReleased,
      debugPortReleased,
    },
  };
  writeJson(path.join(outDir, "report.json"), report);
  writeJson(path.join(outDir, "summary.json"), summary);
  writeText(path.join(outDir, "notes.md"), report.notes);
  const sums = writeSha256Sums(outDir);
  process.stdout.write(`${JSON.stringify({
    ok: report.ok,
    probeOk: report.probeOk,
    evidenceComplete: report.evidenceComplete,
    targetsPass: report.targetsPass,
    error: report.error,
    outDir,
    counts: summary.counts,
    workloads: Object.fromEntries(Object.entries(summary.workloads).map(([id, item]) => [id, {
      targetPass: item.targetPass,
      blocked: item.blocked,
      variants: Object.fromEntries(Object.entries(item.variants).map(([variant, data]) => [variant, {
        status: data.status,
        p50: data.stats?.p50 ?? null,
        p95: data.stats?.p95 ?? null,
        max: data.stats?.max ?? null,
        maxSuccess: data.maxSuccess,
        failure: data.failure?.code ?? null,
        extra: data.extra,
      }])),
    }])),
    sha256sumsEntries: sums.length,
  }, null, 2)}\n`);
  return report.ok ? 0 : 1;
}

export async function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  if (options.planOnly) {
    const plan = buildNetworkPlan({
      workloads: options.workloads,
      variants: options.variants,
      first: options.first,
      rounds: options.rounds,
      warmup: options.warmup,
      scored: options.scored,
      profile: options.profile,
      controlledLink: options.controlledLink,
      generatedAt: options.generatedAt,
      width: options.width,
      height: options.height,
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
      order: plan.order,
      rounds: plan.rounds,
      warmup: plan.warmup,
      scored: plan.scored,
      runs: plan.runs.length,
      totalPlannedSamples: plan.totalPlannedSamples,
      totalPlannedVerifications: plan.totalPlannedVerifications,
      controlledLinkMode: plan.controlledLinkMode,
      workloads: plan.workloads,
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

async function runRxWorkerCli(url, configText) {
  const config = JSON.parse(configText);
  const b = new Znc2Endpoint(url, config);
  await b.open(5000);
  const baseFrame = makeDeterministicFrame(MIB, { seed: 0x5a });
  const send = (message) => process.stdout.write(`${jsonBigIntSafe(message)}\n`);
  const link = await b.link();
  const stats = await b.stats();
  send({
    type: "ready",
    link: link.ok ? { ...link, mac: link.link.mac.toString(16) } : link,
    stats,
  });
  if (!link.ok || !link.link?.up) {
    b.close();
    return;
  }
  let buffer = "";
  const handle = async (command) => {
    if (command.type === "rx") {
      const rxFrames = [];
      const rxErrors = [];
      const buffers = new Set();
      let extras = 0;
      const loop = (async () => {
        while (rxFrames.length < command.expectedFrames) {
          let rx;
          try {
            rx = await b.rx(command.limit, command.waitMs, command.timeoutMs);
          } catch (error) {
            rxErrors.push(cleanText(error instanceof Error ? error.message : String(error)));
            break;
          }
          if (!rx.ok) {
            rxErrors.push(`rx status=${String(rx.status)} ${rx.reason ?? ""}`.trim());
            break;
          }
          if (rx.sourceBuffer) buffers.add(rx.sourceBuffer);
          for (const frame of rx.frames ?? []) {
            if (rxFrames.length < command.expectedFrames) rxFrames.push(frame);
            else extras += 1;
          }
        }
      })();
      send({ type: "rx-armed" });
      await loop;
      send({ type: "rx-complete", framesReceived: rxFrames.length });
      const verified = rxErrors.length === 0
        && rxFrames.length === command.expectedFrames
        && rxFrames.every((frame) => frame.length === baseFrame.length && Buffer.compare(frame, baseFrame) === 0);
      for (const sourceBuffer of buffers) b.releaseReceiveBuffer(sourceBuffer);
      send({
        type: "rx-verified",
        verified,
        framesReceived: rxFrames.length,
        extras,
        rxErrors,
      });
      return;
    }
    if (command.type === "stats") {
      const value = await b.stats();
      send({ type: "stats", value });
      return;
    }
    if (command.type === "link") {
      const value = await b.link();
      send({ type: "link", value });
      return;
    }
    if (command.type === "close") {
      b.close();
      process.exit(0);
    }
  };
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) break;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line.length === 0) continue;
      let command;
      try { command = JSON.parse(line); } catch { continue; }
      handle(command).catch((error) => {
        send({ type: "error", message: cleanText(error instanceof Error ? error.message : String(error)) });
      });
    }
  });
  await new Promise(() => {});
}

async function runHostControlWorkerCli(payloadSizeText) {
  const payloadSize = Number(payloadSizeText);
  if (!Number.isSafeInteger(payloadSize) || payloadSize < 1) throw new Error("invalid host control payload size");
  const server = net.createServer((socket) => {
    socket.setNoDelay(true);
    let count = 0;
    let sampledOk = true;
    socket.on("data", (chunk) => {
      let offset = 0;
      while (offset < chunk.length) {
        if (count + (chunk.length - offset) > payloadSize) {
          socket.end(`${JSON.stringify({ ok: false, error: "overflow" })}\n`);
          return;
        }
        const remaining = payloadSize - count;
        const take = Math.min(remaining, chunk.length - offset);
        const sampleCount = Math.min(4, take);
        for (let index = 0; index < sampleCount; index += 1) {
          if (chunk[offset + index] !== deterministicPayloadByte(count + index, 0x5a)) sampledOk = false;
          if (chunk[offset + take - 1 - index] !== deterministicPayloadByte(count + take - 1 - index, 0x5a)) sampledOk = false;
        }
        count += take;
        offset += take;
        if (count >= payloadSize) {
          socket.write(`${JSON.stringify({ ok: sampledOk, bytesReceived: count, sampledPatternOk: sampledOk })}\n`);
          count = 0;
          sampledOk = true;
        }
      }
    });
    socket.on("error", () => {});
  });
  const port = await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("host control worker has no TCP address"));
        return;
      }
      resolve(address.port);
    });
  });
  process.stdout.write(`${JSON.stringify({ ready: true, port })}\n`);
  process.stdin.resume();
  const stop = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 800);
  };
  process.stdin.on("end", stop);
  process.stdin.on("close", stop);
}

const invokedPath = process.argv[1] === undefined ? null : path.resolve(process.argv[1]);
const modulePath = fileURLToPath(import.meta.url);
if (process.argv[2] === "--rx-worker") {
  runRxWorkerCli(process.argv[3], process.argv[4]).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
} else if (process.argv[2] === "--host-control-worker") {
  runHostControlWorkerCli(process.argv[3]).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
} else if (invokedPath !== null && invokedPath.toLowerCase() === modulePath.toLowerCase()) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
