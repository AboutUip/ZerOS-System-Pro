/**
 * I1 line-99 `storage-random-sizes` probe (random incompressible data at
 * 1/16/64/512 MiB on the local NAS, old/new alternating slots).
 *
 * This file is self-contained and does not modify other probes or product
 * files.  It drives the real page over CDP with real typed keyboard input on
 * the fixed environment:
 *   - Vite preview/dev on port 5181 (strictPort; 5173 is forbidden)
 *   - one NAS process at a time on port 8765 (never two instances)
 *   - headed Chrome window <= 2K (default 1280x720), fresh temporary profile
 *     and fresh Chrome process per slot
 *   - /boot/debug=0 status-only trace and fixed /boot/display bytes for every
 *     selected root; both flags are restored byte-for-byte in finally.
 *
 * Modes and bases (honest definitions, also written into plan.json/notes.md):
 *   read          dd if=/temp/test/rand-<size>m.bin of=/dev/null bs=1m status=none
 *                 (guest reads the staged fixture through the NAS read path and
 *                 discards to /dev/null; no NAS output file is written)
 *   write         dd if=/dev/urandom of=/tmp/i1-storage-random-write-<size>m.bin
 *                    bs=1m count=<size> status=none
 *                 (guest ChaCha20 DRBG bytes -> NAS /tmp file; pure write leg;
 *                 destination size/SHA-256/randomness verified, then removed)
 *   bidirectional cp /temp/test/rand-<size>m.bin /tmp/i1-storage-random-copy-<size>m.bin
 *                 (copy exercising NAS read+write legs; destination SHA-256
 *                 must equal the staged fixture SHA-256, then removed; main
 *                 throughput counts payload bytes once and totalIoMibPerSec
 *                 records both legs)
 *   hot           warm path within a single session after explicit warmup
 *                 samples; no cache drop is attempted.  Host page cache,
 *                 Node/NAS process and browser buffers may be warm.
 *   cold          NOT claimed.  A guaranteed true cold drop cannot be
 *                 performed in this fixed Windows local-NAS environment without
 *                 a privileged host cache flush (and the guest exposes no
 *                 host drop_caches control).  Cold cells are reported as failed
 *                 with error cold-cache-drop-unavailable, measured=null and
 *                 maxSuccess=null; warm data is never relabeled as cold.
 *
 * Throughput basis: effective payload MiB / submit-to-prompt wall clock
 * (page Enter keydown -> status-only trace prompt increment).  Every planned
 * sample slot is retained (ok/timeout/invalid/crash/missing); missing or
 * failed samples are null, never zero-filled.  Failed cells keep failure error
 * and positive maxSuccess (highest successful probe of the same variant)
 * instead of emitting zero throughput.
 *
 * Fixtures: 1/16/64 MiB fixtures in the sealed old root are verified by actual
 * SHA-256 and randomness; 512 MiB is absent there and is generated
 * deterministically (AES-256-CTR zero stream, fixed seed) into staging copies
 * for every selected root, verified for identical SHA-256, and removed in
 * finally together with guest /tmp outputs.  The sealed old root is never
 * permanently modified.
 *
 * Usage:
 *   node Toolchain/i1-storage-random-probe.mjs --out=<dir> [options]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");

export const I1_STORAGE_RANDOM_SCHEMA = "zeros.zap-rewrite.i1-storage-random-probe/1";
export const I1_STORAGE_RANDOM_PLAN_SCHEMA = "zeros.zap-rewrite.i1-storage-random-plan/1";
export const I1_STORAGE_RANDOM_SUMMARY_SCHEMA = "zeros.zap-rewrite.i1-storage-random-summary/1";
export const I1_STORAGE_RANDOM_SOURCE_STATE_SCHEMA = "zeros.zap-rewrite.i1-storage-random-source-state/1";
export const I1_STORAGE_RANDOM_FIXTURES_SCHEMA = "zeros.zap-rewrite.i1-storage-random-fixtures/1";
export const I1_STORAGE_RANDOM_DRY_RUN_SCHEMA = "zeros.zap-rewrite.i1-storage-random-dry-run/1";

export const I1_STORAGE_RANDOM_FIXED_PORTS = Object.freeze({ preview: 5181, nas: 8765, forbiddenPreview: 5173 });
export const I1_STORAGE_RANDOM_SIZES_MIB = Object.freeze([1, 16, 64, 512]);
export const I1_STORAGE_RANDOM_MODES = Object.freeze(["cold", "hot", "read", "write", "bidirectional"]);
export const I1_STORAGE_RANDOM_DIRECTIONS = Object.freeze(["read", "write", "bidirectional"]);
export const I1_STORAGE_RANDOM_CACHE_STATES = Object.freeze(["hot", "cold"]);
export const I1_STORAGE_RANDOM_GATES = Object.freeze({
  hotRoundsMin: 5,
  warmupPerRoundMin: 5,
  scoredPerRoundMin: 30,
});
export const I1_STORAGE_RANDOM_PROFILES = Object.freeze({
  single: Object.freeze({ rounds: 1, warmup: 0, scored: 1 }),
  hot: Object.freeze({
    rounds: I1_STORAGE_RANDOM_GATES.hotRoundsMin,
    warmup: I1_STORAGE_RANDOM_GATES.warmupPerRoundMin,
    scored: I1_STORAGE_RANDOM_GATES.scoredPerRoundMin,
  }),
});
export const I1_STORAGE_RANDOM_CAPTURE = Object.freeze({
  scratchBaseBits: 542607360,
  capOut: 6144,
  errCountBits: 542607360 + 49216,
  errRingBits: 542607360 + 49280,
  capErr: 2032,
});

const BUILD_ID = "2026-12-23-w57-i1-storage-random-v1";
const DEBUG_PORT_DEFAULT = 9421;
const CHROME_WINDOW_DEFAULT_WIDTH = 1280;
const CHROME_WINDOW_DEFAULT_HEIGHT = 720;
const MAX_DIMENSION = 2048;
const SAMPLE_TIMEOUT_DEFAULT = 300000;
const PRE_ENTER_DELAY_DEFAULT = 120;
const PROFILE_SINGLE = I1_STORAGE_RANDOM_PROFILES.single;
const PROFILE_HOT = I1_STORAGE_RANDOM_PROFILES.hot;
const DISPLAY_FIXED_PRESETS = Object.freeze([[640, 480], [800, 600], [1024, 768], [1280, 720], [1920, 1080]]);
const GUEST_TEMP_PREFIX = "i1-storage-random-";

/* ------------------------------ basis metadata ---------------------------- */

export const I1_STORAGE_RANDOM_HOT_BASIS = Object.freeze({
  label: "hot",
  guaranteed: true,
  cacheDropAttempted: false,
  basis: "warm path inside one session after explicit warmup samples; no cache drop between samples",
  limitation: "Host OS page cache, Node/NAS process caches and browser/NAS runtime buffers may stay warm; these numbers are hot/warm-path throughput, not media cold throughput.",
});

export const I1_STORAGE_RANDOM_COLD_BASIS = Object.freeze({
  label: "cold",
  supported: false,
  guaranteed: false,
  attempted: false,
  status: "failed",
  code: "cold-cache-drop-unavailable",
  procedure: "No cache-drop is attempted or claimed. A guaranteed cold basis would require discarding the host Windows file-system page cache for each fixture (plus Node/NAS and browser caches) before every cold sample; this probe has no unprivileged guaranteed API to evict those caches and the guest exposes no host drop_caches/flush-cache control for the local NAS. Reading a thrash file or opening a fresh handle would only be an unverified heuristic and cannot guarantee cold media access.",
  limitation: "A true cold cache state cannot be guaranteed in this fixed local-NAS environment; warm/hot measurements are refused as cold labels.",
  refusal: "Cold cells are recorded explicitly as failed with error cold-cache-drop-unavailable and measured=null; no zero throughput placeholder is synthesized, and maxSuccess=null because no cold sample succeeded.",
});

export const I1_STORAGE_RANDOM_MODE_DEFINITIONS = Object.freeze({
  read: Object.freeze({
    id: "read",
    axis: "direction",
    defaultCacheState: "hot",
    commandTemplate: "dd if=/temp/test/rand-{size}m.bin of=/dev/null bs=1m status=none",
    readsGuestFixture: true,
    writesGuestFile: false,
    payloadBasis: "fixture bytes read once",
    description: "guest dd reads the staged random fixture through the NAS read path with bs=1m and discards all bytes to /dev/null; no NAS output file is written",
  }),
  write: Object.freeze({
    id: "write",
    axis: "direction",
    defaultCacheState: "hot",
    commandTemplate: "dd if=/dev/urandom of=/tmp/i1-storage-random-write-{size}m.bin bs=1m count={size} status=none",
    readsGuestFixture: false,
    writesGuestFile: true,
    payloadBasis: "random incompressible bytes written once",
    description: "guest dd writes count=<size> MiB of ChaCha20 DRBG bytes from /dev/urandom to a NAS /tmp file; pure NAS write leg; destination bytes/SHA-256/randomness are checked and the file is removed",
  }),
  bidirectional: Object.freeze({
    id: "bidirectional",
    axis: "direction",
    defaultCacheState: "hot",
    commandTemplate: "cp /temp/test/rand-{size}m.bin /tmp/i1-storage-random-copy-{size}m.bin",
    readsGuestFixture: true,
    writesGuestFile: true,
    payloadBasis: "fixture bytes copied once (effective payload); total I/O = 2x in totalIoMibPerSec",
    description: "guest cp copies the staged random fixture to a NAS /tmp file exercising NAS read and write legs; destination SHA-256 must equal fixture SHA-256 and is removed",
  }),
  hot: Object.freeze({
    id: "hot",
    axis: "cache-state",
    basis: I1_STORAGE_RANDOM_HOT_BASIS,
  }),
  cold: Object.freeze({
    id: "cold",
    axis: "cache-state",
    basis: I1_STORAGE_RANDOM_COLD_BASIS,
  }),
});

export const I1_STORAGE_RANDOM_GENERATION = Object.freeze({
  sizeMiB: 512,
  name: "rand-512m.bin",
  guestPath: "/temp/test/rand-512m.bin",
  bytes: 512 * 1024 * 1024,
  seed: "zeros-i1-storage-random-512m-v1",
  algorithm: "aes-256-ctr zero stream (key/iv derived by SHA-256 from fixed seed)",
  chunkBytes: 1024 * 1024,
});

const OLD_FIXTURE_EXPECTATIONS = Object.freeze({
  1: Object.freeze({
    name: "rand-1m.bin",
    bytes: 1024 * 1024,
    sha256: "d26b9f0828affb171e7492e320cc2d83565c7bf71cc4bc36fd79db855208f915",
  }),
  16: Object.freeze({
    name: "rand-16m.bin",
    bytes: 16 * 1024 * 1024,
    sha256: "3a74161f6f305011915fa74d9c3eb953210aceba35502d7897e8c5a416f78fc1",
  }),
  64: Object.freeze({
    name: "rand-64m.bin",
    bytes: 64 * 1024 * 1024,
    sha256: "2bbc65b09ce64cfbdf44fc5c0d415b4aa563e62ff0d5fd34702a9680ef6ffb23",
  }),
});

function makeFixtureSpec(sizeMiB) {
  if (sizeMiB === 512) {
    return Object.freeze({
      sizeMiB: 512,
      bytes: 512 * 1024 * 1024,
      name: "rand-512m.bin",
      guestPath: "/temp/test/rand-512m.bin",
      source: "deterministic-generated",
      oldExpectedSha256: null,
      generator: I1_STORAGE_RANDOM_GENERATION,
    });
  }
  const expected = OLD_FIXTURE_EXPECTATIONS[sizeMiB];
  if (expected === undefined) throw new Error(`unsupported storage-random size ${String(sizeMiB)} MiB`);
  return Object.freeze({
    sizeMiB,
    bytes: expected.bytes,
    name: expected.name,
    guestPath: `/temp/test/${expected.name}`,
    source: "sealed-old-fixture",
    oldExpectedSha256: expected.sha256,
    generator: null,
  });
}

export const I1_STORAGE_RANDOM_FIXTURE_SPECS = Object.freeze(
  I1_STORAGE_RANDOM_SIZES_MIB.map((sizeMiB) => makeFixtureSpec(sizeMiB)),
);

export const I1_STORAGE_RANDOM_RANDOMNESS_LIMITS = Object.freeze({
  chiSquareMax: 500,
  adjacentRepeatMin: 0.001,
  adjacentRepeatMax: 0.008,
  gzipRatioMin: 0.98,
  maxFrequencyDeviationMax: 0.25,
  minDistinctBytes: 256,
});

/* --------------------------------- utils ---------------------------------- */

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function sha256File(file) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function cleanText(value) {
  return String(value ?? "").replace(/\u0000/g, "");
}

function cleanDeep(value) {
  if (typeof value === "string") return cleanText(value);
  if (Array.isArray(value)) return value.map(cleanDeep);
  if (value !== null && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value)) out[key] = cleanDeep(value[key]);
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

function fixtureSpecFor(sizeMiB) {
  const spec = I1_STORAGE_RANDOM_FIXTURE_SPECS.find((item) => item.sizeMiB === sizeMiB);
  if (spec === undefined) throw new Error(`unsupported storage-random size ${String(sizeMiB)} MiB`);
  return spec;
}

function parseIntegerList(text, allowed, label) {
  const raw = Array.isArray(text) ? text : String(text ?? "").split(",");
  const values = [];
  for (const item of raw) {
    const token = String(item).trim();
    if (token.length === 0) continue;
    const value = Number(token);
    if (!Number.isSafeInteger(value) || !allowed.includes(value)) {
      throw new Error(`${label} must contain values from ${allowed.join(",")}`);
    }
    if (values.includes(value)) throw new Error(`${label} contains duplicate value ${String(value)}`);
    values.push(value);
  }
  if (values.length === 0) throw new Error(`${label} must not be empty`);
  return allowed.filter((item) => values.includes(item));
}

function parseModeList(text) {
  const raw = Array.isArray(text) ? text : String(text ?? "").split(",");
  const values = [];
  for (const item of raw) {
    const token = String(item).trim();
    if (token.length === 0) continue;
    if (!I1_STORAGE_RANDOM_MODES.includes(token)) {
      throw new Error(`--modes must contain values from ${I1_STORAGE_RANDOM_MODES.join(",")}`);
    }
    if (values.includes(token)) throw new Error(`--modes contains duplicate value ${token}`);
    values.push(token);
  }
  if (values.length === 0) throw new Error("--modes must not be empty");
  return I1_STORAGE_RANDOM_MODES.filter((item) => values.includes(item));
}

export function resolveStorageSelection(sizesInput = I1_STORAGE_RANDOM_SIZES_MIB, modesInput = I1_STORAGE_RANDOM_MODES) {
  const sizesMiB = parseIntegerList(sizesInput, [...I1_STORAGE_RANDOM_SIZES_MIB], "sizesMiB");
  const modes = parseModeList(modesInput);
  const explicitDirections = modes.filter((mode) => I1_STORAGE_RANDOM_DIRECTIONS.includes(mode));
  const directions = explicitDirections.length > 0 ? explicitDirections : [...I1_STORAGE_RANDOM_DIRECTIONS];
  const includeHot = explicitDirections.length > 0 || modes.includes("hot");
  const includeCold = modes.includes("cold");
  const cacheStates = [
    ...(includeHot ? ["hot"] : []),
    ...(includeCold ? ["cold"] : []),
  ];
  return {
    sizesMiB,
    modes,
    directions,
    includeHot,
    includeCold,
    cacheStates,
    completeSizes: I1_STORAGE_RANDOM_SIZES_MIB.every((size) => sizesMiB.includes(size)),
    completeModes: I1_STORAGE_RANDOM_MODES.every((mode) => modes.includes(mode)),
    completeDirections: I1_STORAGE_RANDOM_DIRECTIONS.every((direction) => directions.includes(direction)),
  };
}

/* --------------------------------- CLI ------------------------------------ */

export function parseArgs(argv, env = process.env) {
  const valueFlags = new Set([
    "--out",
    "--root",
    "--old-root",
    "--fixture-source",
    "--chrome",
    "--variants",
    "--first",
    "--profile",
    "--rounds",
    "--warmup",
    "--scored",
    "--sizes",
    "--modes",
    "--width",
    "--height",
    "--debug-port",
    "--timeout",
    "--key-delay",
    "--pre-enter-delay",
    "--limit-runs",
    "--generated-at",
  ]);
  const envOldRoot = typeof env.ZEROS_I1_OLD_ROOT === "string" && env.ZEROS_I1_OLD_ROOT.length > 0
    ? path.resolve(env.ZEROS_I1_OLD_ROOT)
    : null;
  const options = {
    out: null,
    root: repo,
    oldRoot: envOldRoot,
    fixtureSource: null,
    chrome: findChromeExecutable(env),
    variants: null,
    first: "old",
    profile: "hot",
    rounds: undefined,
    warmup: undefined,
    scored: undefined,
    sizes: [...I1_STORAGE_RANDOM_SIZES_MIB],
    modes: [...I1_STORAGE_RANDOM_MODES],
    width: CHROME_WINDOW_DEFAULT_WIDTH,
    height: CHROME_WINDOW_DEFAULT_HEIGHT,
    debugPort: DEBUG_PORT_DEFAULT,
    timeoutMs: SAMPLE_TIMEOUT_DEFAULT,
    keyDelay: 0,
    preEnterDelayMs: PRE_ENTER_DELAY_DEFAULT,
    limitRuns: null,
    generatedAt: undefined,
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
    else if (flag === "--variants") options.variants = value;
    else if (flag === "--first") options.first = value;
    else if (flag === "--profile") options.profile = value;
    else if (flag === "--rounds") options.rounds = Number(value);
    else if (flag === "--warmup") options.warmup = Number(value);
    else if (flag === "--scored") options.scored = Number(value);
    else if (flag === "--sizes") options.sizes = value;
    else if (flag === "--modes") options.modes = value;
    else if (flag === "--width") options.width = Number(value);
    else if (flag === "--height") options.height = Number(value);
    else if (flag === "--debug-port") options.debugPort = Number(value);
    else if (flag === "--timeout") options.timeoutMs = Number(value);
    else if (flag === "--key-delay") options.keyDelay = Number(value);
    else if (flag === "--pre-enter-delay") options.preEnterDelayMs = Number(value);
    else if (flag === "--limit-runs") options.limitRuns = Number(value);
    else if (flag === "--generated-at") options.generatedAt = value;
  }
  if (options.help) return options;
  if (options.out === null) throw new Error("--out=<dir> is required");
  if (!(options.profile in I1_STORAGE_RANDOM_PROFILES)) {
    throw new Error(`--profile must be one of ${Object.keys(I1_STORAGE_RANDOM_PROFILES).join(", ")}`);
  }
  if (options.first !== "old" && options.first !== "new") throw new Error("--first must be old or new");
  const profile = I1_STORAGE_RANDOM_PROFILES[options.profile];
  options.rounds = options.rounds ?? profile.rounds;
  options.warmup = options.warmup ?? profile.warmup;
  options.scored = options.scored ?? profile.scored;
  for (const [name, value, min] of [
    ["--rounds", options.rounds, 1],
    ["--warmup", options.warmup, 0],
    ["--scored", options.scored, 1],
    ["--timeout", options.timeoutMs, 1],
  ]) {
    if (!Number.isSafeInteger(value) || value < min) throw new Error(`${name} must be an integer >= ${String(min)}`);
  }
  if (options.limitRuns !== null && (!Number.isSafeInteger(options.limitRuns) || options.limitRuns < 1)) {
    throw new Error("--limit-runs must be an integer >= 1");
  }
  for (const [name, value, min] of [
    ["--key-delay", options.keyDelay, 0],
    ["--pre-enter-delay", options.preEnterDelayMs, 0],
  ]) {
    if (!Number.isFinite(value) || value < min) throw new Error(`${name} must be >= ${String(min)}`);
  }
  if (!Number.isSafeInteger(options.width) || options.width < 640 || options.width > MAX_DIMENSION) {
    throw new Error(`--width must be an integer in [640, ${MAX_DIMENSION}] (headed Chrome <= 2K)`);
  }
  if (!Number.isSafeInteger(options.height) || options.height < 480 || options.height > MAX_DIMENSION) {
    throw new Error(`--height must be an integer in [480, ${MAX_DIMENSION}] (headed Chrome <= 2K)`);
  }
  if (!Number.isSafeInteger(options.debugPort) || options.debugPort < 1024 || options.debugPort > 65535) {
    throw new Error("--debug-port must be a valid TCP port");
  }
  if ([
    I1_STORAGE_RANDOM_FIXED_PORTS.preview,
    I1_STORAGE_RANDOM_FIXED_PORTS.nas,
    I1_STORAGE_RANDOM_FIXED_PORTS.forbiddenPreview,
  ].includes(options.debugPort)) {
    throw new Error("--debug-port collides with fixed probe ports 5181/8765/5173");
  }
  if (options.generatedAt !== undefined) {
    if (!Number.isFinite(Date.parse(options.generatedAt))) throw new Error("--generated-at must be an ISO timestamp");
  }
  options.sizes = parseIntegerList(options.sizes, [...I1_STORAGE_RANDOM_SIZES_MIB], "--sizes");
  options.modes = parseModeList(options.modes);
  if (options.variants !== null) {
    const parsed = String(options.variants).split(",").map((item) => item.trim()).filter((item) => item.length > 0);
    if (parsed.length === 0 || parsed.some((item) => item !== "old" && item !== "new") || new Set(parsed).size !== parsed.length) {
      throw new Error("--variants must be one or both of old,new (no duplicates)");
    }
    options.variants = parsed;
  } else {
    options.variants = options.oldRoot !== null ? ["old", "new"] : ["new"];
  }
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
    "I1 line-99 storage-random-sizes probe (random incompressible 1/16/64/512 MiB on local NAS)",
    "Usage: node Toolchain/i1-storage-random-probe.mjs --out=<dir> [options]",
    "",
    "Options:",
    "  --out=<dir>             Evidence directory (required; cleaned at start)",
    "  --root=<dir>            Current product worktree root (default current worktree)",
    "  --old-root=<dir>        Sealed old root (or ZEROS_I1_OLD_ROOT); enables old/new alternation",
    "  --fixture-source=<dir>  Source directory for 1/16/64 MiB fixtures (default old-root temp/test)",
    "  --chrome=<path>         Chrome/Edge executable (or ZEROS_I1_CHROME / auto-detect)",
    "  --variants=old,new      Variant list (default old,new when old-root set, else new)",
    "  --first=old|new         First variant in alternating old/new slots (default old)",
    "  --profile=hot|single    hot: 5 rounds x 5 warmup + 30 scored (default); single: 1/0/1 smoke",
    "  --rounds=<n>            Override rounds (hot gate min 5)",
    "  --warmup=<n>            Override warmup samples per cell per slot",
    "  --scored=<n>            Override scored samples per cell per slot (hot gate min 30)",
    "  --sizes=<list>          Sizes from 1,16,64,512 MiB (default all)",
    "  --modes=<list>          Modes from cold,hot,read,write,bidirectional (default all)",
    "  --width=<n>             Display/Chrome width <= 2048 (default 1280)",
    "  --height=<n>            Display/Chrome height <= 2048 (default 720)",
    "  --debug-port=<n>        CDP port (default 9421; must not collide with 5181/8765/5173)",
    "  --timeout=<ms>          Per-sample submit-to-prompt timeout (default 300000)",
    "  --key-delay=<ms>        Per-key CDP delay (default 0)",
    "  --pre-enter-delay=<ms>  Pause after typing before Enter (default 120)",
    "  --limit-runs=<n>        Debug only: limit planned runs (incomplete evidence)",
    "  --generated-at=<iso>    Fixed generatedAt timestamp",
    "  --plan-only             Write plan.json only; no fixtures/browser/ports",
    "  --dry-run               Validate options/paths/fixtures/chrome; no fixtures/browser/ports",
    "  --help                  Show this help",
    "",
    "Modes: read=dd fixture -> /dev/null; write=dd /dev/urandom -> /tmp; bidirectional=cp fixture -> /tmp.",
    "Hot = warm path inside one session after warmup (no cache drop). Cold = refused/failed with explicit error",
    "cold-cache-drop-unavailable; a guaranteed cache drop cannot be provided here, so warm data is never labeled cold.",
    "Fixed ports 5181 (Vite preview) and 8765 (single NAS instance); 5173 is forbidden.",
    "Old/new slots alternate on one fixed environment; headed Chrome <=2K with fresh temporary profile per slot;",
    "boot/debug=0 status-only trace; /boot/debug and /boot/display bytes are restored in finally.",
    "Fixtures: old 1/16/64 MiB verified by SHA-256/randomness; missing 512 MiB is generated deterministically",
    "(AES-256-CTR zero stream, seed zeros-i1-storage-random-512m-v1) for old/new roots, SHA-256 compared, then removed.",
    "Failed/out-of-range cells keep error and positive maxSuccess (never zero throughput placeholders).",
    "Evidence files are UTF-8 without NUL and covered by SHA256SUMS.",
  ].join("\n");
}

/* ------------------------------- statistics ------------------------------- */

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
  let nonOkCount = 0;
  const list = Array.isArray(samples) ? samples : [];
  for (const sample of list) {
    if (sample?.status === "ok") {
      const value = sample[field];
      if (typeof value === "number" && Number.isFinite(value) && (!requirePositive || value > 0)) values.push(value);
    } else {
      nonOkCount += 1;
    }
  }
  return {
    field,
    sampleCount: list.length,
    validCount: values.length,
    nonOkCount,
    stats: values.length > 0 ? summarizeSamples(values) : null,
  };
}

/* --------------------------------- plan ----------------------------------- */

function commandForDirection(sizeMiB, direction) {
  const spec = fixtureSpecFor(sizeMiB);
  if (direction === "read") {
    return `dd if=${spec.guestPath} of=/dev/null bs=1m status=none`;
  }
  if (direction === "write") {
    return `dd if=/dev/urandom of=/tmp/i1-storage-random-write-${String(sizeMiB)}m.bin bs=1m count=${String(sizeMiB)} status=none`;
  }
  if (direction === "bidirectional") {
    return `cp ${spec.guestPath} /tmp/i1-storage-random-copy-${String(sizeMiB)}m.bin`;
  }
  throw new Error(`unknown direction ${String(direction)}`);
}

function destinationForDirection(sizeMiB, direction) {
  if (direction === "write") return `/tmp/i1-storage-random-write-${String(sizeMiB)}m.bin`;
  if (direction === "bidirectional") return `/tmp/i1-storage-random-copy-${String(sizeMiB)}m.bin`;
  return null;
}

function makeCellTemplate(sizeMiB, cacheState, direction) {
  const spec = fixtureSpecFor(sizeMiB);
  const id = `${String(sizeMiB)}MiB:${cacheState}:${direction}`;
  if (cacheState === "cold") {
    return {
      id,
      sizeMiB,
      bytes: spec.bytes,
      fixtureName: spec.name,
      fixtureGuestPath: spec.guestPath,
      cacheState: "cold",
      direction,
      supported: false,
      basis: I1_STORAGE_RANDOM_COLD_BASIS,
      failureCode: I1_STORAGE_RANDOM_COLD_BASIS.code,
      command: null,
      destinationGuest: null,
      payloadBytes: spec.bytes,
      effectivePayloadMiB: sizeMiB,
    };
  }
  return {
    id,
    sizeMiB,
    bytes: spec.bytes,
    fixtureName: spec.name,
    fixtureGuestPath: spec.guestPath,
    cacheState: "hot",
    direction,
    supported: true,
    basis: I1_STORAGE_RANDOM_HOT_BASIS,
    command: commandForDirection(sizeMiB, direction),
    destinationGuest: destinationForDirection(sizeMiB, direction),
    payloadBytes: spec.bytes,
    effectivePayloadMiB: sizeMiB,
    totalIoMiB: direction === "bidirectional" ? sizeMiB * 2 : sizeMiB,
    definition: I1_STORAGE_RANDOM_MODE_DEFINITIONS[direction],
  };
}

export function buildStorageRandomPlan(options) {
  const selection = resolveStorageSelection(
    options.sizes ?? options.sizesMiB ?? I1_STORAGE_RANDOM_SIZES_MIB,
    options.modes ?? I1_STORAGE_RANDOM_MODES,
  );
  const variants = Array.isArray(options.variants) && options.variants.length > 0
    ? options.variants
    : ["new"];
  for (const variant of variants) {
    if (variant !== "old" && variant !== "new") throw new Error(`invalid variant ${JSON.stringify(variant)}`);
  }
  if (new Set(variants).size !== variants.length) throw new Error("duplicate variants");
  const profileName = options.profile ?? "hot";
  const profileDefaults = I1_STORAGE_RANDOM_PROFILES[profileName] ?? PROFILE_HOT;
  const rounds = options.rounds ?? profileDefaults.rounds;
  const warmup = options.warmup ?? profileDefaults.warmup;
  const scored = options.scored ?? profileDefaults.scored;
  if (!Number.isSafeInteger(rounds) || rounds < 1) throw new Error("rounds must be a positive integer");
  if (!Number.isSafeInteger(warmup) || warmup < 0) throw new Error("warmup must be a non-negative integer");
  if (!Number.isSafeInteger(scored) || scored < 1) throw new Error("scored must be a positive integer");
  let first = options.first ?? "old";
  if (first !== "old" && first !== "new") throw new Error("first must be old or new");
  let order;
  if (variants.length === 2) {
    if (!variants.includes(first)) first = variants[0];
    order = [first, first === "old" ? "new" : "old"];
  } else {
    order = [variants[0]];
    first = variants[0];
  }
  const cells = [];
  if (selection.includeHot) {
    for (const sizeMiB of selection.sizesMiB) {
      for (const direction of selection.directions) cells.push(makeCellTemplate(sizeMiB, "hot", direction));
    }
  }
  if (selection.includeCold) {
    for (const sizeMiB of selection.sizesMiB) {
      for (const direction of selection.directions) cells.push(makeCellTemplate(sizeMiB, "cold", direction));
    }
  }
  const hotCells = cells.filter((cell) => cell.cacheState === "hot");
  const coldCells = cells.filter((cell) => cell.cacheState === "cold");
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
        plannedSamples: hotCells.length * (warmup + scored),
        plannedVerifications: hotCells.length,
        hotCellIds: hotCells.map((cell) => cell.id),
      });
    }
  }
  const display = displayBytesInfo(options.width ?? CHROME_WINDOW_DEFAULT_WIDTH, options.height ?? CHROME_WINDOW_DEFAULT_HEIGHT);
  const profile = profileName;
  const hotProfileSatisfied = profile === "hot"
    && rounds >= I1_STORAGE_RANDOM_GATES.hotRoundsMin
    && warmup >= I1_STORAGE_RANDOM_GATES.warmupPerRoundMin
    && scored >= I1_STORAGE_RANDOM_GATES.scoredPerRoundMin;
  return {
    schema: I1_STORAGE_RANDOM_PLAN_SCHEMA,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    workloadId: "storage-random-sizes",
    metric: "throughput-mib-s",
    unit: "MiB/s",
    profile,
    selection: {
      ...selection,
      fixtureSpecs: selection.sizesMiB.map((sizeMiB) => {
        const spec = fixtureSpecFor(sizeMiB);
        return {
          sizeMiB: spec.sizeMiB,
          bytes: spec.bytes,
          name: spec.name,
          guestPath: spec.guestPath,
          source: spec.source,
          oldExpectedSha256: spec.oldExpectedSha256,
          generator: spec.generator,
        };
      }),
    },
    variants,
    first,
    order,
    rounds,
    warmup,
    scored,
    totalPlannedSamples: runs.length * hotCells.length * (warmup + scored),
    totalPlannedVerifications: runs.length * hotCells.length,
    totalPlannedColdRefusals: runs.length * coldCells.length,
    runs,
    cells,
    hotCells,
    coldCells,
    gates: {
      hotRoundsMin: I1_STORAGE_RANDOM_GATES.hotRoundsMin,
      warmupPerRoundMin: I1_STORAGE_RANDOM_GATES.warmupPerRoundMin,
      scoredPerRoundMin: I1_STORAGE_RANDOM_GATES.scoredPerRoundMin,
      hotProfileSatisfied,
      completeSizeSelection: selection.completeSizes,
      completeModeSelection: selection.completeModes,
      bothVariantsSelected: variants.length === 2 && variants.includes("old") && variants.includes("new"),
    },
    fixedPorts: { ...I1_STORAGE_RANDOM_FIXED_PORTS },
    display: {
      width: options.width ?? CHROME_WINDOW_DEFAULT_WIDTH,
      height: options.height ?? CHROME_WINDOW_DEFAULT_HEIGHT,
      flagBytes: display.bytes.length,
      flagHex: display.hex,
      mode: display.mode,
      maxDimension: MAX_DIMENSION,
    },
    trace: { debugFlag: 0, mode: "status-only" },
    environmentPolicy: {
      singleNasInstance: true,
      singleViteInstance: true,
      freshChromeProfilePerSlot: true,
      freshChromeProcessPerSlot: true,
      headedChrome: true,
      maxDimension: MAX_DIMENSION,
      restoreBootDebugAndDisplayBytes: true,
      fixedPorts: { ...I1_STORAGE_RANDOM_FIXED_PORTS },
    },
    bases: {
      hot: I1_STORAGE_RANDOM_HOT_BASIS,
      cold: I1_STORAGE_RANDOM_COLD_BASIS,
      directions: {
        read: I1_STORAGE_RANDOM_MODE_DEFINITIONS.read,
        write: I1_STORAGE_RANDOM_MODE_DEFINITIONS.write,
        bidirectional: I1_STORAGE_RANDOM_MODE_DEFINITIONS.bidirectional,
      },
      throughput: "effective payload MiB / submit-to-prompt seconds; submit-to-prompt = page Enter keydown to status-only trace prompt increment",
    },
    thresholds: {
      reportAllSizesAndModes: true,
      zeroThroughputPlaceholderAllowed: false,
    },
  };
}

/* ----------------------------- randomness/fixtures ------------------------ */

function buildRandomnessResult({ bytes, sha256Value, histogram, adjacentEqual, sample, expectedFrequencies }) {
  const total = bytes;
  const limits = I1_STORAGE_RANDOM_RANDOMNESS_LIMITS;
  const expected = total / 256;
  let chiSquare = 0;
  let minFrequency = null;
  let maxFrequency = 0;
  let distinctBytes = 0;
  let maxDeviation = 0;
  let entropy = 0;
  for (let index = 0; index < 256; index += 1) {
    const count = histogram[index];
    if (count > 0) distinctBytes += 1;
    if (minFrequency === null || count < minFrequency) minFrequency = count;
    if (count > maxFrequency) maxFrequency = count;
    if (expected > 0) {
      const delta = (count - expected) / expected;
      chiSquare += (delta * delta) * expected;
      if (Math.abs(delta) > maxDeviation) maxDeviation = Math.abs(delta);
      const p = count / total;
      if (p > 0) entropy -= p * Math.log2(p);
    }
  }
  const adjacentRepeatRate = total > 1 ? adjacentEqual / (total - 1) : 0;
  const gzipCompressedBytes = sample.length > 0 ? zlib.deflateRawSync(sample, { level: 9 }).length : 0;
  const gzipRatio = sample.length > 0 ? gzipCompressedBytes / sample.length : 0;
  const reasons = [];
  if (total <= 0) reasons.push("empty file");
  if (distinctBytes < limits.minDistinctBytes) reasons.push(`distinct bytes ${distinctBytes} < ${limits.minDistinctBytes}`);
  if (chiSquare > limits.chiSquareMax) reasons.push(`chi-square ${chiSquare.toFixed(2)} > ${limits.chiSquareMax}`);
  if (adjacentRepeatRate < limits.adjacentRepeatMin || adjacentRepeatRate > limits.adjacentRepeatMax) {
    reasons.push(`adjacent repeat rate ${adjacentRepeatRate.toFixed(6)} outside [${limits.adjacentRepeatMin}, ${limits.adjacentRepeatMax}]`);
  }
  if (gzipRatio < limits.gzipRatioMin) reasons.push(`gzip ratio ${gzipRatio.toFixed(4)} < ${limits.gzipRatioMin}`);
  if (maxDeviation > limits.maxFrequencyDeviationMax) reasons.push(`max frequency deviation ${(maxDeviation * 100).toFixed(2)}% > ${(limits.maxFrequencyDeviationMax * 100).toFixed(2)}%`);
  return {
    bytes: total,
    sha256: sha256Value,
    distinctBytes,
    minFrequency,
    maxFrequency,
    expectedFrequency: expected,
    maxFrequencyDeviation: maxDeviation,
    chiSquare,
    entropyBitsPerByte: entropy,
    adjacentRepeatRate,
    gzipSampleBytes: sample.length,
    gzipCompressedBytes,
    gzipRatio,
    expectedFrequencies: expectedFrequencies ?? null,
    randomOk: reasons.length === 0,
    randomReasons: reasons,
    limits: { ...limits },
  };
}

export function analyzeRandomBuffer(buffer) {
  const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const histogram = new Array(256).fill(0);
  let adjacentEqual = 0;
  let previous = -1;
  for (let index = 0; index < data.length; index += 1) {
    const byte = data[index];
    histogram[byte] += 1;
    if (index > 0 && byte === previous) adjacentEqual += 1;
    previous = byte;
  }
  const sample = data.subarray(0, Math.min(data.length, 1024 * 1024));
  return buildRandomnessResult({
    bytes: data.length,
    sha256Value: sha256(data),
    histogram,
    adjacentEqual,
    sample,
    expectedFrequencies: null,
  });
}

export function analyzeRandomFile(file) {
  const stat = fs.statSync(file);
  if (!stat.isFile()) throw new Error(`not a regular file: ${file}`);
  const histogram = new Array(256).fill(0);
  const hash = crypto.createHash("sha256");
  const sampleTarget = Math.min(Number(stat.size), 1024 * 1024);
  const sample = Buffer.allocUnsafe(sampleTarget);
  let sampleFilled = 0;
  let adjacentEqual = 0;
  let previous = -1;
  let total = 0;
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      hash.update(buffer.subarray(0, read));
      if (sampleFilled < sampleTarget) {
        const take = Math.min(read, sampleTarget - sampleFilled);
        buffer.copy(sample, sampleFilled, 0, take);
        sampleFilled += take;
      }
      for (let index = 0; index < read; index += 1) {
        const byte = buffer[index];
        histogram[byte] += 1;
        if (total > 0 && byte === previous) adjacentEqual += 1;
        previous = byte;
        total += 1;
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  return buildRandomnessResult({
    bytes: total,
    sha256Value: hash.digest("hex"),
    histogram,
    adjacentEqual,
    sample: sample.subarray(0, sampleFilled),
    expectedFrequencies: null,
  });
}

function deterministicSeedMaterial(seed) {
  const key = crypto.createHash("sha256").update(`zeros-i1-storage-random-fixture-key:${seed}`).digest();
  const iv = crypto.createHash("sha256").update(`zeros-i1-storage-random-fixture-iv:${seed}`).digest().subarray(0, 16);
  return { key, iv, keySha256: sha256(key), ivSha256: sha256(iv) };
}

export function deterministicRandomFixtureMetadata(seed = I1_STORAGE_RANDOM_GENERATION.seed) {
  const material = deterministicSeedMaterial(seed);
  return {
    algorithm: I1_STORAGE_RANDOM_GENERATION.algorithm,
    seed,
    keySha256: material.keySha256,
    ivSha256: material.ivSha256,
    chunkBytes: I1_STORAGE_RANDOM_GENERATION.chunkBytes,
  };
}

export function generateDeterministicRandomFixture(dest, bytes, seed = I1_STORAGE_RANDOM_GENERATION.seed) {
  if (!Number.isSafeInteger(bytes) || bytes < 1) throw new Error("bytes must be a positive safe integer");
  const material = deterministicSeedMaterial(seed);
  const cipher = crypto.createCipheriv("aes-256-ctr", material.key, material.iv);
  const chunkSize = Math.min(I1_STORAGE_RANDOM_GENERATION.chunkBytes, Math.max(1, bytes));
  const zero = Buffer.alloc(chunkSize);
  const histogram = new Array(256).fill(0);
  const sampleTarget = Math.min(bytes, 1024 * 1024);
  const sample = Buffer.allocUnsafe(sampleTarget);
  let sampleFilled = 0;
  let adjacentEqual = 0;
  let previous = -1;
  let total = 0;
  const hash = crypto.createHash("sha256");
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const fd = fs.openSync(dest, "wx");
  try {
    while (total < bytes) {
      const want = Math.min(chunkSize, bytes - total);
      const chunk = cipher.update(zero.subarray(0, want));
      hash.update(chunk);
      let written = 0;
      while (written < chunk.length) {
        written += fs.writeSync(fd, chunk, written, chunk.length - written);
      }
      if (sampleFilled < sampleTarget) {
        const take = Math.min(chunk.length, sampleTarget - sampleFilled);
        chunk.copy(sample, sampleFilled, 0, take);
        sampleFilled += take;
      }
      for (let index = 0; index < chunk.length; index += 1) {
        const byte = chunk[index];
        histogram[byte] += 1;
        if (total > 0 && byte === previous) adjacentEqual += 1;
        previous = byte;
        total += 1;
      }
      if (chunk.length === 0) throw new Error("deterministic stream produced no output");
    }
    const final = cipher.final();
    if (final.length > 0) throw new Error("aes-256-ctr final produced unexpected bytes");
    fs.fsyncSync(fd);
  } catch (error) {
    try {
      fs.closeSync(fd);
    } catch {
      /* ignore */
    }
    fs.rmSync(dest, { force: true });
    throw error;
  }
  fs.closeSync(fd);
  const randomness = buildRandomnessResult({
    bytes: total,
    sha256Value: hash.digest("hex"),
    histogram,
    adjacentEqual,
    sample: sample.subarray(0, sampleFilled),
    expectedFrequencies: null,
  });
  return {
    path: dest,
    bytes: total,
    sha256: randomness.sha256,
    randomness,
    generator: deterministicRandomFixtureMetadata(seed),
  };
}

export function hashDeterministicRandomFixture(bytes, seed = I1_STORAGE_RANDOM_GENERATION.seed) {
  if (!Number.isSafeInteger(bytes) || bytes < 1) throw new Error("bytes must be a positive safe integer");
  const material = deterministicSeedMaterial(seed);
  const cipher = crypto.createCipheriv("aes-256-ctr", material.key, material.iv);
  const chunkSize = Math.min(I1_STORAGE_RANDOM_GENERATION.chunkBytes, bytes);
  const zero = Buffer.alloc(chunkSize);
  const hash = crypto.createHash("sha256");
  let total = 0;
  while (total < bytes) {
    const want = Math.min(chunkSize, bytes - total);
    const chunk = cipher.update(zero.subarray(0, want));
    hash.update(chunk);
    total += chunk.length;
  }
  cipher.final();
  return hash.digest("hex");
}

function dirEntrySnapshot(dir) {
  if (!fs.existsSync(dir)) return null;
  const stat = fs.statSync(dir);
  if (!stat.isDirectory()) return { kind: "file", size: stat.size };
  const entries = {};
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const entryStat = fs.statSync(full);
    entries[name] = entryStat.isDirectory() ? "dir" : `${entryStat.size}`;
  }
  return entries;
}

function sameSnapshot(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function ensureDirTracked(dir, state) {
  if (fs.existsSync(dir)) return;
  const missing = [];
  let current = dir;
  while (!fs.existsSync(current)) {
    missing.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  fs.mkdirSync(dir, { recursive: true });
  for (const created of missing.reverse()) {
    if (!state.createdDirs.includes(created)) state.createdDirs.push(created);
  }
}

function verifyTargetFile(target, spec, expectedSha256) {
  if (!fs.existsSync(target)) throw new Error(`staged fixture missing: ${target}`);
  const stat = fs.statSync(target);
  if (!stat.isFile()) throw new Error(`staged fixture is not a file: ${target}`);
  if (stat.size !== spec.bytes) throw new Error(`fixture size mismatch for ${target}: ${stat.size} != ${spec.bytes}`);
  const actualSha = sha256File(target);
  if (actualSha !== expectedSha256) throw new Error(`fixture SHA-256 mismatch for ${target}: ${actualSha} != ${expectedSha256}`);
  return actualSha;
}

export function stageFixtures(options, rootsInput, sizesMiBInput) {
  const roots = [...new Set(rootsInput ?? [options.root])];
  const selectedSizes = parseIntegerList(
    sizesMiBInput ?? options.sizes ?? I1_STORAGE_RANDOM_SIZES_MIB,
    [...I1_STORAGE_RANDOM_SIZES_MIB],
    "sizesMiB",
  );
  const oldFixtureDir = options.oldRoot !== null && options.oldRoot !== undefined
    ? variantPaths(options.oldRoot).fixtureDir
    : null;
  const newFixtureDir = variantPaths(options.root).fixtureDir;
  const fixtureSource = options.fixtureSource
    ?? (oldFixtureDir !== null && fs.existsSync(oldFixtureDir) ? oldFixtureDir : newFixtureDir);
  const state = {
    schema: I1_STORAGE_RANDOM_FIXTURES_SCHEMA,
    generatedAt: new Date().toISOString(),
    roots,
    selectedSizes,
    fixtureSource,
    specs: {},
    createdFiles: [],
    createdDirs: [],
    tempRoots: [],
    sourceChecks: [],
    preExistingChecks: [],
    beforeSnapshots: [],
    cleanup: null,
  };
  const snapshotDirs = new Set();
  for (const root of roots) snapshotDirs.add(variantPaths(root).fixtureDir);
  if (oldFixtureDir !== null) snapshotDirs.add(oldFixtureDir);
  if (fs.existsSync(fixtureSource)) snapshotDirs.add(fixtureSource);
  for (const dir of snapshotDirs) state.beforeSnapshots.push({ dir, before: dirEntrySnapshot(dir) });
  try {
    for (const sizeMiB of selectedSizes) {
      const spec = fixtureSpecFor(sizeMiB);
      if (spec.source === "sealed-old-fixture") {
        let sourcePath = null;
        for (const candidate of [
          path.join(fixtureSource, spec.name),
          ...(oldFixtureDir !== null ? [path.join(oldFixtureDir, spec.name)] : []),
          ...roots.map((root) => hostPathForGuest(root, spec.guestPath)),
        ]) {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            sourcePath = candidate;
            break;
          }
        }
        if (sourcePath === null) {
          throw new Error(`fixture source missing ${spec.name} for ${String(sizeMiB)} MiB; pass --fixture-source=<dir>`);
        }
        const sourceAnalysis = analyzeRandomFile(sourcePath);
        if (sourceAnalysis.bytes !== spec.bytes) {
          throw new Error(`source fixture bytes mismatch ${sourcePath}: ${sourceAnalysis.bytes} != ${spec.bytes}`);
        }
        if (sourceAnalysis.sha256 !== spec.oldExpectedSha256) {
          throw new Error(`source fixture SHA-256 mismatch ${sourcePath}: ${sourceAnalysis.sha256} != ${spec.oldExpectedSha256}`);
        }
        if (!sourceAnalysis.randomOk) {
          throw new Error(`source fixture failed randomness check ${sourcePath}: ${sourceAnalysis.randomReasons.join("; ")}`);
        }
        state.sourceChecks.push({ path: sourcePath, bytes: spec.bytes, sha256: sourceAnalysis.sha256 });
        for (const root of roots) {
          const target = hostPathForGuest(root, spec.guestPath);
          if (fs.existsSync(target)) {
            const actualSha = verifyTargetFile(target, spec, spec.oldExpectedSha256);
            state.preExistingChecks.push({ path: target, bytes: spec.bytes, sha256: actualSha });
            continue;
          }
          ensureDirTracked(path.dirname(target), state);
          fs.copyFileSync(sourcePath, target);
          state.createdFiles.push(target);
          const actualSha = verifyTargetFile(target, spec, spec.oldExpectedSha256);
          if (actualSha !== spec.oldExpectedSha256) throw new Error("copied fixture verification failed");
        }
        state.specs[sizeMiB] = {
          sizeMiB,
          bytes: spec.bytes,
          name: spec.name,
          guestPath: spec.guestPath,
          source: spec.source,
          sourcePath,
          oldExpectedSha256: spec.oldExpectedSha256,
          sha256: sourceAnalysis.sha256,
          randomness: sourceAnalysis,
          generator: null,
          targets: roots.map((root) => {
            const target = hostPathForGuest(root, spec.guestPath);
            return {
              root,
              path: target,
              created: state.createdFiles.includes(target),
              preExisting: !state.createdFiles.includes(target),
              verifiedSha256: sourceAnalysis.sha256,
            };
          }),
        };
      } else {
        const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-i1-storage-random-512m-"));
        state.tempRoots.push(tempRoot);
        const tempPath = path.join(tempRoot, spec.name);
        const generated = generateDeterministicRandomFixture(tempPath, spec.bytes, spec.generator.seed);
        let expectedSha = generated.sha256;
        for (const root of roots) {
          const target = hostPathForGuest(root, spec.guestPath);
          if (fs.existsSync(target)) {
            const actualSha = verifyTargetFile(target, spec, expectedSha);
            state.preExistingChecks.push({ path: target, bytes: spec.bytes, sha256: actualSha });
            continue;
          }
          ensureDirTracked(path.dirname(target), state);
          fs.copyFileSync(tempPath, target);
          state.createdFiles.push(target);
          verifyTargetFile(target, spec, expectedSha);
        }
        state.specs[sizeMiB] = {
          sizeMiB,
          bytes: spec.bytes,
          name: spec.name,
          guestPath: spec.guestPath,
          source: spec.source,
          sourcePath: null,
          oldExpectedSha256: null,
          sha256: expectedSha,
          randomness: generated.randomness,
          generator: generated.generator,
          targets: roots.map((root) => {
            const target = hostPathForGuest(root, spec.guestPath);
            return {
              root,
              path: target,
              created: state.createdFiles.includes(target),
              preExisting: !state.createdFiles.includes(target),
              verifiedSha256: expectedSha,
            };
          }),
        };
      }
    }
  } catch (error) {
    state.cleanup = cleanupStagedFixtures(state);
    const wrapped = new Error(`${error instanceof Error ? error.message : String(error)} (staging cleanup ok=${String(state.cleanup.ok)})`);
    wrapped.cause = error;
    wrapped.cleanup = state.cleanup;
    throw wrapped;
  }
  return state;
}

export function cleanupStagedFixtures(state) {
  if (state === null || state === undefined) {
    return { applicable: false, ok: true, removedFiles: [], remainingCreatedFiles: [], removedTempRoots: [], removedDirs: [], remainingCreatedDirs: [], snapshotChecks: [], preExistingChecks: [], sourceChecks: [], residue: [] };
  }
  const removedFiles = [];
  for (const file of state.createdFiles ?? []) {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      /* recorded below */
    }
    if (!fs.existsSync(file)) removedFiles.push(file);
  }
  const removedTempRoots = [];
  for (const dir of state.tempRoots ?? []) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* recorded below */
    }
    if (!fs.existsSync(dir)) removedTempRoots.push(dir);
  }
  const removedDirs = [];
  const remainingCreatedDirs = [];
  const dirs = (state.createdDirs ?? []).slice().sort((left, right) => right.length - left.length);
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    try {
      fs.rmdirSync(dir);
    } catch {
      /* non-empty or still in use */
    }
    if (!fs.existsSync(dir)) removedDirs.push(dir);
    else remainingCreatedDirs.push(dir);
  }
  const remainingCreatedFiles = (state.createdFiles ?? []).filter((file) => fs.existsSync(file));
  const remainingTempRoots = (state.tempRoots ?? []).filter((dir) => fs.existsSync(dir));
  const snapshotChecks = [];
  for (const item of state.beforeSnapshots ?? []) {
    const after = dirEntrySnapshot(item.dir);
    snapshotChecks.push({
      dir: item.dir,
      before: item.before,
      after,
      ok: sameSnapshot(item.before, after),
    });
  }
  const preExistingChecks = [];
  for (const item of state.preExistingChecks ?? []) {
    let ok = false;
    let actualSha256 = null;
    try {
      if (fs.existsSync(item.path) && fs.statSync(item.path).isFile()) {
        actualSha256 = sha256File(item.path);
        ok = actualSha256 === item.sha256 && fs.statSync(item.path).size === item.bytes;
      }
    } catch {
      ok = false;
    }
    preExistingChecks.push({ path: item.path, expectedSha256: item.sha256, actualSha256, ok });
  }
  const sourceChecks = [];
  for (const item of state.sourceChecks ?? []) {
    let ok = false;
    let actualSha256 = null;
    try {
      if (fs.existsSync(item.path) && fs.statSync(item.path).isFile()) {
        actualSha256 = sha256File(item.path);
        ok = actualSha256 === item.sha256 && fs.statSync(item.path).size === item.bytes;
      }
    } catch {
      ok = false;
    }
    sourceChecks.push({ path: item.path, expectedSha256: item.sha256, actualSha256, ok });
  }
  const residue = [
    ...remainingCreatedFiles.map((file) => ({ kind: "file", path: file })),
    ...remainingTempRoots.map((dir) => ({ kind: "temp-root", path: dir })),
    ...remainingCreatedDirs.map((dir) => ({ kind: "dir", path: dir })),
    ...snapshotChecks.filter((item) => item.ok !== true).map((item) => ({ kind: "snapshot", path: item.dir })),
  ];
  return {
    applicable: true,
    ok: remainingCreatedFiles.length === 0
      && remainingTempRoots.length === 0
      && remainingCreatedDirs.length === 0
      && snapshotChecks.every((item) => item.ok === true)
      && preExistingChecks.every((item) => item.ok === true)
      && sourceChecks.every((item) => item.ok === true),
    removedFiles,
    remainingCreatedFiles,
    removedTempRoots,
    remainingTempRoots,
    removedDirs,
    remainingCreatedDirs,
    snapshotChecks,
    preExistingChecks,
    sourceChecks,
    residue,
  };
}

export function cleanupGuestTempFiles(rootsInput) {
  const results = [];
  for (const root of [...new Set(rootsInput ?? [])]) {
    const tmpDir = hostPathForGuest(root, "/tmp");
    const removed = [];
    if (fs.existsSync(tmpDir) && fs.statSync(tmpDir).isDirectory()) {
      for (const name of fs.readdirSync(tmpDir)) {
        if (!name.startsWith(GUEST_TEMP_PREFIX)) continue;
        const full = path.join(tmpDir, name);
        fs.rmSync(full, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        if (!fs.existsSync(full)) removed.push({ name, path: full });
      }
    }
    const remaining = fs.existsSync(tmpDir)
      ? fs.readdirSync(tmpDir).filter((name) => name.startsWith(GUEST_TEMP_PREFIX))
      : [];
    results.push({ root, tmpDir, removed, remaining, ok: remaining.length === 0 });
  }
  return { ok: results.every((item) => item.ok === true), results };
}

/* --------------------------- paths / provenance ---------------------------- */

function variantPaths(root) {
  const nasRoot = path.join(root, "ZEROS-PRO", "Hardware", "Nas", "Root");
  return {
    root,
    nasServer: path.join(root, "ZEROS-PRO", "Hardware", "Nas", "Server", "serve.mjs"),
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
  return path.join(root, "ZEROS-PRO", "Hardware", "Nas", "Root", ...relative);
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

function displayFixedBytes(width, height) {
  return Buffer.from([width & 255, (width >> 8) & 255, height & 255, (height >> 8) & 255]);
}

function displayAutoBytes(width, height) {
  return Buffer.from([width & 255, (width >> 8) & 255, height & 255, (height >> 8) & 255, 1]);
}

function displayBytesInfo(width, height) {
  const fixed = DISPLAY_FIXED_PRESETS.some(([w, h]) => w === width && h === height);
  const bytes = fixed ? displayFixedBytes(width, height) : displayAutoBytes(width, height);
  return { bytes, hex: bytes.toString("hex"), length: bytes.length, mode: fixed ? "fixed" : "auto" };
}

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
  return result.status === 0 ? cleanText(result.stdout).trim() : null;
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

/* ------------------------------ process/ports ------------------------------ */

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
  } catch {
    /* best-effort cleanup */
  }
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

/* ------------------------------- CDP/page hook ----------------------------- */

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
    const result = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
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
  if (character === "_") return { key: "_", code: "Minus", keyCode: 189, shift: true };
  if (character === "=") return { key: "=", code: "Equal", keyCode: 187 };
  if (character === "[") return { key: "[", code: "BracketLeft", keyCode: 219 };
  if (character === "]") return { key: "]", code: "BracketRight", keyCode: 221 };
  if (character === "/") return { key: "/", code: "Slash", keyCode: 191 };
  if (character === ".") return { key: ".", code: "Period", keyCode: 190 };
  if (character === ">") return { key: ">", code: "Period", keyCode: 190, shift: true };
  if (character === "<") return { key: "<", code: "Comma", keyCode: 188, shift: true };
  if (character === ",") return { key: ",", code: "Comma", keyCode: 188 };
  if (character === ";") return { key: ";", code: "Semicolon", keyCode: 186 };
  if (character === ":") return { key: ":", code: "Semicolon", keyCode: 186, shift: true };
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
    if (globalThis.__i1StorageRandom) {
      try { await globalThis.__i1StorageRandom.detach(); } catch (_) {}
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
        probe.enter = { at: performance.now(), ts: Number.isFinite(event.timeStamp) ? event.timeStamp : null };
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

    probe.waiting = () => ({ armed: probe.armed, enter: probe.enter, waitPrompt: probe.waitPrompt });
    probe.enterState = () => probe.enter;
    probe.waitPromptState = () => probe.waitPrompt;

    probe.detach = async () => {
      probe.generation += 1;
      probe.armed = false;
      if (probe.keyListener !== null) {
        try { window.removeEventListener('keydown', probe.keyListener, true); } catch (_) {}
        probe.keyListener = null;
      }
      return true;
    };

    globalThis.__i1StorageRandom = probe;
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
    .replaceAll("__SCRATCH_BASE_BITS__", String(I1_STORAGE_RANDOM_CAPTURE.scratchBaseBits))
    .replaceAll("__CAP_OUT__", String(I1_STORAGE_RANDOM_CAPTURE.capOut))
    .replaceAll("__ERR_COUNT_BITS__", String(I1_STORAGE_RANDOM_CAPTURE.errCountBits))
    .replaceAll("__ERR_RING_BITS__", String(I1_STORAGE_RANDOM_CAPTURE.errRingBits))
    .replaceAll("__CAP_ERR__", String(I1_STORAGE_RANDOM_CAPTURE.capErr));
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

/* --------------------------- session lifecycle ----------------------------- */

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
    `http://localhost:${String(I1_STORAGE_RANDOM_FIXED_PORTS.preview)}/`,
  ];
}

async function launchVariantSession(options, variant, runIndex, root, allProfiles) {
  const paths = variantPaths(root);
  if (!fs.existsSync(paths.nasServer)) throw new Error(`NAS server not found: ${paths.nasServer}`);
  if (!fs.existsSync(paths.viteCli)) throw new Error(`Vite CLI not found: ${paths.viteCli}`);
  for (const port of [I1_STORAGE_RANDOM_FIXED_PORTS.preview, I1_STORAGE_RANDOM_FIXED_PORTS.nas, options.debugPort]) {
    if (await isPortOpen(port)) throw new Error(`port ${String(port)} is already in use`);
  }
  const logsLocal = {};
  const processesLocal = [];
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), `zeros-i1-storage-random-${variant}-`));
  allProfiles.push(profile);
  let ws = null;
  let failure = null;
  try {
    const nas = startLoggedProcess("nas", process.execPath, [paths.nasServer], root, logsLocal, processesLocal);
    if (nas.__spawnError !== undefined) throw new Error(`NAS spawn failed: ${cleanText(nas.__spawnError.message)}`);
    if (nas.exitCode !== null) throw new Error(`NAS exited early with code ${String(nas.exitCode)}`);
    await waitHttp(`http://127.0.0.1:${String(I1_STORAGE_RANDOM_FIXED_PORTS.nas)}/fs`, 30000);
    const vite = startLoggedProcess(
      "vite",
      process.execPath,
      [paths.viteCli, "--port", String(I1_STORAGE_RANDOM_FIXED_PORTS.preview), "--strictPort"],
      path.join(root, "Toolchain"),
      logsLocal,
      processesLocal,
    );
    if (vite.__spawnError !== undefined) throw new Error(`Vite spawn failed: ${cleanText(vite.__spawnError.message)}`);
    if (vite.exitCode !== null) throw new Error(`Vite exited early with code ${String(vite.exitCode)}`);
    await waitHttp(`http://localhost:${String(I1_STORAGE_RANDOM_FIXED_PORTS.preview)}/`, 120000);
    const chromeArgs = chromeArgsFor(options, profile);
    startLoggedProcess("chrome", options.chrome, chromeArgs, root, logsLocal, processesLocal);
    let target = null;
    for (let attempt = 0; attempt < 600 && target === null; attempt += 1) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${String(options.debugPort)}/json/list`, { signal: AbortSignal.timeout(1000) })).json();
        target = list.find((item) => item.type === "page") ?? null;
      } catch {
        /* wait for devtools */
      }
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
    try {
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: options.width,
        height: options.height,
        deviceScaleFactor: 1,
        mobile: false,
      });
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
    const install = JSON.parse(await cdp.evaluate(`JSON.stringify(await ${pageInstallExpression()})`));
    if (!install || install.ok !== true) throw new Error(`storage page hook install failed: ${JSON.stringify(install)}`);
    return {
      cdp,
      ws,
      root,
      paths,
      variant,
      runIndex,
      debugPort: options.debugPort,
      profile,
      logs: logsLocal,
      processes: processesLocal,
      marksCount: marks.length,
      install,
      chromeArgs,
      browserForeground: true,
    };
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    if (failure !== null) {
      try { ws?.close(); } catch { /* ignore */ }
      for (const entry of processesLocal) killProcessTree(entry.child?.pid);
      await sleep(400);
      await waitPortClosed(I1_STORAGE_RANDOM_FIXED_PORTS.preview, 3000);
      await waitPortClosed(I1_STORAGE_RANDOM_FIXED_PORTS.nas, 3000);
      await waitPortClosed(options.debugPort, 3000);
      try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
    }
  }
}

async function closeVariantSession(session, logsAll, tag, processesAll) {
  try {
    await session.cdp.evaluate("window.__i1StorageRandom && typeof window.__i1StorageRandom.detach === 'function' ? JSON.stringify(await window.__i1StorageRandom.detach()) : null");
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
  let processesExited = await waitForProcessesExit(session.processes, 5000);
  if (!processesExited) {
    for (const entry of session.processes) killProcessTree(entry.child?.pid);
    await sleep(250);
    processesExited = await waitForProcessesExit(session.processes, 3000);
  }
  const previewPortReleased = await waitPortClosed(I1_STORAGE_RANDOM_FIXED_PORTS.preview, 4000);
  const nasPortReleased = await waitPortClosed(I1_STORAGE_RANDOM_FIXED_PORTS.nas, 4000);
  const debugPortReleased = await waitPortClosed(session.debugPort, 3000);
  try {
    fs.rmSync(session.profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* ignore */
  }
  const profileRemoved = !fs.existsSync(session.profile);
  processesAll.push(...session.processes);
  return {
    profileRemoved,
    processesExited,
    previewPortReleased,
    nasPortReleased,
    debugPortReleased,
    browserForeground: session.browserForeground === true,
  };
}

/* ------------------------------ sample execution --------------------------- */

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

function inspectDestination(hostFile, cell, fixtureInfo) {
  const info = {
    guestPath: cell.destinationGuest,
    hostPath: hostFile,
    exists: false,
    bytes: null,
    sha256: null,
    expectedBytes: cell.bytes,
    sizeOk: false,
    randomness: null,
    randomOk: false,
    fixtureGuestPath: cell.fixtureGuestPath,
    fixtureSha256: fixtureInfo?.sha256 ?? null,
    fixtureHashMatch: null,
    sha256ComparableAcrossVariants: cell.direction === "bidirectional",
    removed: false,
  };
  if (hostFile === null || hostFile === undefined) return null;
  if (fs.existsSync(hostFile)) {
    info.exists = true;
    const analysis = analyzeRandomFile(hostFile);
    info.bytes = analysis.bytes;
    info.sha256 = analysis.sha256;
    info.sizeOk = analysis.bytes === cell.bytes;
    info.randomness = {
      distinctBytes: analysis.distinctBytes,
      chiSquare: analysis.chiSquare,
      adjacentRepeatRate: analysis.adjacentRepeatRate,
      gzipRatio: analysis.gzipRatio,
      maxFrequencyDeviation: analysis.maxFrequencyDeviation,
      randomOk: analysis.randomOk,
      randomReasons: analysis.randomReasons,
    };
    info.randomOk = analysis.randomOk;
    if (cell.direction === "bidirectional") {
      info.fixtureHashMatch = info.sizeOk && info.sha256 === info.fixtureSha256;
    } else {
      info.fixtureHashMatch = null;
    }
  }
  try {
    fs.rmSync(hostFile, { force: true });
  } catch {
    /* recorded below */
  }
  info.removed = !fs.existsSync(hostFile);
  return info;
}

function baseSampleFields(cell, meta) {
  return {
    status: "missing",
    phase: meta.phase,
    cellId: cell.id,
    direction: cell.direction,
    cacheState: cell.cacheState,
    sizeMiB: cell.sizeMiB,
    payloadBytes: cell.payloadBytes,
    effectivePayloadMiB: cell.effectivePayloadMiB,
    totalIoMiB: cell.direction === "bidirectional" ? cell.sizeMiB * 2 : cell.sizeMiB,
    round: meta.round,
    variant: meta.variant,
    slot: meta.slot,
    command: cell.command,
    fixtureGuestPath: cell.fixtureGuestPath,
    destinationGuest: cell.destinationGuest,
    value: null,
    throughputMibS: null,
    durationMs: null,
    submitToPromptMs: null,
    totalIoMibPerSec: null,
    exitCode: null,
    expectedExitCode: 0,
    eventComplete: false,
    traceOffClean: false,
    stdout: null,
    stderr: null,
    stdoutSha256: null,
    stderrSha256: null,
    resultSha256: null,
    destination: null,
    at: new Date().toISOString(),
  };
}

function makeMissingSample(cell, meta, message) {
  return {
    ...baseSampleFields(cell, meta),
    status: "missing",
    message: cleanText(message),
    messageKind: "missing-not-executed",
  };
}

function makeCrashSample(cell, meta, error) {
  return {
    ...baseSampleFields(cell, meta),
    status: "crash",
    message: cleanText(error instanceof Error ? error.message : String(error)),
  };
}

async function runGenericCommandSample(session, cell, meta, plan, options, fixtureState) {
  const cdp = session.cdp;
  const fixtureInfo = fixtureState?.specs?.[cell.sizeMiB] ?? null;
  const destinationHost = cell.destinationGuest === null ? null : hostPathForGuest(session.root, cell.destinationGuest);
  if (destinationHost !== null) fs.rmSync(destinationHost, { force: true });
  const base = baseSampleFields(cell, meta);
  let beforeStatus;
  try {
    beforeStatus = await cdp.evaluate("window.__i1StorageRandom.traceStatus()");
  } catch (error) {
    return makeCrashSample(cell, meta, error);
  }
  const beforePrompts = beforeStatus?.Prompts ?? 0;
  let beforeCounts;
  try {
    beforeCounts = JSON.parse(await cdp.evaluate("(async()=>JSON.stringify(await window.__i1StorageRandom.snapshotCounts()))()"));
  } catch (error) {
    return makeCrashSample(cell, meta, error);
  }
  try {
    await cdp.evaluate("(()=>JSON.stringify(window.__i1StorageRandom.prepareTiming()))()");
  } catch (error) {
    return makeCrashSample(cell, meta, error);
  }
  const typeStart = performance.now();
  try {
    await cdp.typeText(cell.command, options.keyDelay);
  } catch (error) {
    return makeCrashSample(cell, meta, error);
  }
  if (options.preEnterDelayMs > 0) await sleep(options.preEnterDelayMs);
  const hostEnterBefore = performance.now();
  await cdp.pressEnter();
  const hostEnterAfter = performance.now();
  const deadline = performance.now() + options.timeoutMs;
  let wait = null;
  while (performance.now() < deadline) {
    try {
      const raw = await cdp.evaluate("window.__i1StorageRandom.waitPromptState() ? JSON.stringify(window.__i1StorageRandom.waitPromptState()) : null");
      if (raw) {
        wait = JSON.parse(raw);
        break;
      }
    } catch {
      /* retry until deadline */
    }
    await sleep(1);
  }
  const hostDetectedAt = performance.now();
  if (wait === null) {
    try {
      await cdp.evaluate("window.__i1StorageRandom.cancelTiming()");
    } catch {
      /* ignore */
    }
    if (destinationHost !== null) fs.rmSync(destinationHost, { force: true });
    const removedAfterTimeout = destinationHost === null ? null : !fs.existsSync(destinationHost);
    return {
      ...base,
      status: "timeout",
      message: `timeout waiting for prompt after ${String(options.timeoutMs)}ms`,
      typedMs: hostEnterBefore - typeStart,
      hostDetectMs: hostDetectedAt - hostEnterAfter,
      promptsBefore: beforePrompts,
      promptsAfter: null,
      destination: destinationHost === null ? null : { hostPath: destinationHost, removed: removedAfterTimeout, removedAfterTimeout },
    };
  }
  let enter = null;
  let output = null;
  try {
    enter = JSON.parse(await cdp.evaluate("JSON.stringify(window.__i1StorageRandom.enterState())"));
  } catch {
    enter = null;
  }
  try {
    output = JSON.parse(await cdp.evaluate(
      `(async()=>JSON.stringify(await window.__i1StorageRandom.readResult(${JSON.stringify(beforeCounts.out)}, ${JSON.stringify(beforeCounts.err)}, ${JSON.stringify(cell.command)})))()`,
    ));
  } catch (error) {
    output = {
      stdout: null,
      stderr: null,
      error: error instanceof Error ? error.message : String(error),
      status: null,
    };
  }
  let traceAfter = null;
  try {
    traceAfter = await cdp.evaluate("window.__i1StorageRandom.traceStatus()");
  } catch {
    traceAfter = output?.status ?? null;
  }
  const destination = destinationHost === null ? null : inspectDestination(destinationHost, cell, fixtureInfo);
  const exitCode = wait !== null && Number.isFinite(wait.status) ? wait.status : null;
  const eventComplete = wait !== null && Number.isFinite(wait.prompts) && wait.prompts > beforePrompts;
  const traceRecords = traceAfter?.Records ?? null;
  const traceDropped = traceAfter?.Dropped ?? null;
  const traceOverwritten = traceAfter?.Overwritten ?? null;
  const traceRejected = traceAfter?.Rejected ?? null;
  const traceClean = traceIsStatusOnlyClean(traceAfter);
  const stdout = output?.stdout === null || output?.stdout === undefined ? null : normalizeOutputText(output.stdout);
  const stderr = output?.stderr === null || output?.stderr === undefined ? null : normalizeOutputText(output.stderr);
  const durationMs = enter !== null && Number.isFinite(enter.at) && wait !== null && Number.isFinite(wait.at)
    ? wait.at - enter.at
    : null;
  const submitToPromptMs = durationMs;
  const rawThroughput = durationMs !== null && durationMs > 0 ? (cell.sizeMiB * 1000) / durationMs : null;
  const reasons = [];
  if (typeof output?.error === "string") reasons.push(`readResult error: ${output.error}`);
  if (!(typeof submitToPromptMs === "number" && Number.isFinite(submitToPromptMs) && submitToPromptMs > 0)) {
    reasons.push(`invalid submit-to-prompt timing enterAt=${String(enter?.at)} promptAt=${String(wait?.at)}`);
  }
  if (exitCode !== 0) reasons.push(`exit code ${String(exitCode)} != expected 0`);
  if (!eventComplete) reasons.push("prompt count did not advance");
  if (!traceClean) reasons.push(`trace not clean Records=${String(traceRecords)} Dropped=${String(traceDropped)} Overwritten=${String(traceOverwritten)} Rejected=${String(traceRejected)}`);
  if (stdout !== "") reasons.push(`stdout mismatch: expected empty, got ${JSON.stringify(stdout)}`);
  if (stderr !== "") reasons.push(`stderr mismatch: expected empty, got ${JSON.stringify(stderr)}`);
  if (cell.direction === "write") {
    if (destination === null || destination.exists !== true) reasons.push("write destination missing");
    else {
      if (destination.sizeOk !== true) reasons.push(`write destination bytes ${String(destination.bytes)} != ${String(cell.bytes)}`);
      if (destination.randomOk !== true) reasons.push(`write destination failed randomness check: ${(destination.randomness?.randomReasons ?? []).join("; ")}`);
    }
    if (destination !== null && destination.removed !== true) reasons.push("write destination not removed");
  }
  if (cell.direction === "bidirectional") {
    if (destination === null || destination.exists !== true) reasons.push("bidirectional destination missing");
    else {
      if (destination.sizeOk !== true) reasons.push(`bidirectional destination bytes ${String(destination.bytes)} != ${String(cell.bytes)}`);
      if (destination.fixtureHashMatch !== true) reasons.push(`bidirectional destination SHA-256 ${String(destination.sha256)} != fixture ${String(destination.fixtureSha256)}`);
    }
    if (destination !== null && destination.removed !== true) reasons.push("bidirectional destination not removed");
  }
  if (cell.direction === "read" && fixtureInfo === null) reasons.push("fixture metadata missing");
  const status = reasons.length === 0 ? "ok" : "invalid";
  const sample = {
    ...base,
    status,
    ...(reasons.length > 0 ? { message: reasons.join("; "), messageKind: reasons[0].startsWith("timeout") ? "timeout" : "validation" } : {}),
    value: status === "ok" ? rawThroughput : null,
    throughputMibS: status === "ok" ? rawThroughput : null,
    durationMs: durationMs !== null && Number.isFinite(durationMs) ? durationMs : null,
    submitToPromptMs: submitToPromptMs !== null && Number.isFinite(submitToPromptMs) ? submitToPromptMs : null,
    totalIoMibPerSec: status === "ok" && cell.direction === "bidirectional" ? rawThroughput * 2 : null,
    enterAt: enter?.at ?? null,
    promptAt: wait?.at ?? null,
    exitCode,
    promptsBefore: beforePrompts,
    promptsAfter: wait?.prompts ?? null,
    promptsDelta: Number.isFinite(wait?.prompts) ? wait.prompts - beforePrompts : null,
    eventComplete,
    traceRecords,
    traceDropped,
    traceOverwritten,
    traceRejected,
    traceStatus: traceAfter,
    traceOffClean: traceClean,
    stdout,
    stderr,
    stdoutBytes: stdout === null ? null : Buffer.byteLength(stdout, "utf8"),
    stderrBytes: stderr === null ? null : Buffer.byteLength(stderr, "utf8"),
    stdoutSha256: stdout === null ? null : sha256(Buffer.from(stdout, "utf8")),
    stderrSha256: stderr === null ? null : sha256(Buffer.from(stderr, "utf8")),
    resultSha256: stdout === null || stderr === null ? null : resultSha256Of(stdout, stderr),
    outCount: output?.outCount ?? null,
    errCount: output?.errCount ?? null,
    outDelta: output?.outDelta ?? null,
    errDelta: output?.errDelta ?? null,
    outTruncated: output?.outTruncated === true,
    errTruncated: output?.errTruncated === true,
    destination,
    fixture: fixtureInfo === null ? null : {
      guestPath: fixtureInfo.guestPath,
      hostPath: hostPathForGuest(session.root, fixtureInfo.guestPath),
      bytes: fixtureInfo.bytes,
      sha256: fixtureInfo.sha256,
      hashVerifiedAtStage: fixtureInfo.sha256 === fixtureInfo.randomness?.sha256,
    },
    typedMs: hostEnterBefore - typeStart,
    hostDetectMs: hostDetectedAt - hostEnterAfter,
    at: new Date().toISOString(),
  };
  if (meta.phase === "verify") {
    sample.correctness = { ok: status === "ok", reasons: reasons.slice() };
  }
  return sample;
}

async function runTimedSample(session, cell, meta, plan, options, fixtureState) {
  return await runGenericCommandSample(session, cell, meta, plan, options, fixtureState);
}

async function runVerificationSample(session, cell, meta, plan, options, fixtureState) {
  const sample = await runGenericCommandSample(session, cell, meta, plan, options, fixtureState);
  const reasons = [];
  if (sample.status !== "ok") reasons.push(`verification status ${sample.status}: ${String(sample.message ?? "")}`);
  if (sample.exitCode !== 0) reasons.push(`verification exit ${String(sample.exitCode)} != 0`);
  if (sample.eventComplete !== true) reasons.push("verification prompt event incomplete");
  if (sample.traceOffClean !== true) reasons.push("verification trace not clean");
  if (sample.stdout !== "") reasons.push(`verification stdout mismatch: ${JSON.stringify(sample.stdout)}`);
  if (sample.stderr !== "") reasons.push(`verification stderr mismatch: ${JSON.stringify(sample.stderr)}`);
  if (cell.direction === "bidirectional") {
    if (sample.destination?.exists !== true) reasons.push("verification bidirectional destination missing");
    if (sample.destination?.fixtureHashMatch !== true) reasons.push("verification bidirectional destination SHA-256 mismatch");
  }
  if (cell.direction === "write") {
    if (sample.destination?.exists !== true) reasons.push("verification write destination missing");
    if (sample.destination?.sizeOk !== true) reasons.push("verification write destination size mismatch");
    if (sample.destination?.randomOk !== true) reasons.push("verification write destination randomness check failed");
  }
  if (cell.direction === "read" && sample.fixture?.hostPath && !fs.existsSync(sample.fixture.hostPath)) {
    reasons.push("verification read fixture missing on host");
  }
  if (sample.destination !== null && sample.destination !== undefined && sample.destination.removed !== true) {
    reasons.push("verification destination not removed");
  }
  sample.correctness = { ok: reasons.length === 0, reasons };
  if (reasons.length > 0) {
    sample.verificationOk = false;
  } else {
    sample.verificationOk = true;
  }
  return sample;
}

/* ------------------------------- aggregation ------------------------------- */

function cellLoadOf(cell) {
  return {
    variant: cell.variant,
    sizeMiB: cell.sizeMiB,
    bytes: cell.bytes,
    direction: cell.direction,
    cacheState: cell.cacheState,
    command: cell.command,
  };
}

function selectMaxSuccess(failedCell, collectedValuesByCell) {
  const candidates = [];
  const sameCellValues = collectedValuesByCell.get(failedCell.id) ?? [];
  for (const item of sameCellValues) candidates.push(item);
  for (const [id, values] of collectedValuesByCell.entries()) {
    const info = collectedValuesByCell.meta?.get?.(id);
    if (info === undefined) continue;
    if (info.variant !== failedCell.variant) continue;
    if (info.cacheState !== "hot") continue;
    if (info.sizeMiB >= failedCell.sizeMiB) continue;
    if (info.direction !== failedCell.direction) continue;
    for (const item of values) candidates.push({ ...item, sameCell: false });
  }
  if (candidates.length === 0) {
    for (const [id, values] of collectedValuesByCell.entries()) {
      const info = collectedValuesByCell.meta?.get?.(id);
      if (info === undefined) continue;
      if (info.variant !== failedCell.variant) continue;
      if (info.cacheState !== "hot") continue;
      if (info.sizeMiB >= failedCell.sizeMiB) continue;
      for (const item of values) candidates.push({ ...item, sameCell: false });
    }
  }
  let best = null;
  for (const item of candidates) {
    if (!(typeof item.value === "number" && Number.isFinite(item.value) && item.value > 0)) continue;
    if (best === null || item.value > best.value) best = item;
  }
  if (best === null) return null;
  return {
    value: best.value,
    unit: "MiB/s",
    load: {
      variant: failedCell.variant,
      sizeMiB: best.sizeMiB,
      bytes: best.sizeMiB * 1024 * 1024,
      direction: best.direction,
      cacheState: "hot",
      command: best.command,
      round: best.round,
      slot: best.slot,
    },
    source: best.sameCell ? "same-cell earlier positive scored sample" : "highest positive scored throughput among smaller-size successful cells",
  };
}

export function aggregateCellReports(runs, plan, options = {}) {
  const inputRuns = Array.isArray(runs) ? runs : [];
  const variants = plan.variants ?? [...new Set(inputRuns.map((run) => run.variant))];
  const cells = [];
  const collectedValuesByCell = new Map();
  collectedValuesByCell.meta = new Map();
  const hotTemplates = (plan.cells ?? []).filter((cell) => cell.cacheState === "hot");
  const coldTemplates = (plan.cells ?? []).filter((cell) => cell.cacheState === "cold");
  const perVariantRunCount = (variant) => inputRuns.filter((run) => run.variant === variant).length;
  const rawSamplesFor = (variant, cell) => {
    const out = [];
    for (const run of inputRuns) {
      if (run.variant !== variant) continue;
      for (const sample of run.samples ?? []) {
        if (sample.variant !== variant) continue;
        if (sample.sizeMiB !== cell.sizeMiB) continue;
        if (sample.direction !== cell.direction) continue;
        if ((sample.cacheState ?? "hot") !== "hot") continue;
        out.push({ ...sample, round: run.round });
      }
    }
    return out;
  };
  const rawVerificationsFor = (variant, cell) => {
    const out = [];
    for (const run of inputRuns) {
      if (run.variant !== variant) continue;
      for (const verification of run.verifications ?? []) {
        if (verification.variant !== variant) continue;
        if (verification.sizeMiB !== cell.sizeMiB) continue;
        if (verification.direction !== cell.direction) continue;
        out.push({ ...verification, round: run.round });
      }
    }
    return out;
  };

  /* First pass: collect all positive scored throughput values for maxSuccess. */
  for (const variant of variants) {
    for (const template of hotTemplates) {
      const cellKey = `${variant}:${template.id}`;
      const values = [];
      for (const sample of rawSamplesFor(variant, template)) {
        if (sample.phase !== "scored") continue;
        if (sample.status !== "ok") continue;
        if (!(typeof sample.throughputMibS === "number" && Number.isFinite(sample.throughputMibS) && sample.throughputMibS > 0)) continue;
        values.push({
          value: sample.throughputMibS,
          sizeMiB: template.sizeMiB,
          direction: template.direction,
          command: template.command,
          variant,
          round: sample.round,
          slot: sample.slot,
          sameCell: true,
        });
      }
      collectedValuesByCell.set(cellKey, values);
      collectedValuesByCell.meta.set(cellKey, {
        variant,
        sizeMiB: template.sizeMiB,
        direction: template.direction,
        cacheState: "hot",
      });
    }
  }

  for (const variant of variants) {
    const runsForVariant = perVariantRunCount(variant);
    for (const template of hotTemplates) {
      const samples = rawSamplesFor(variant, template);
      const warmup = samples.filter((sample) => sample.phase === "warmup");
      const scored = samples.filter((sample) => sample.phase === "scored");
      const verifications = rawVerificationsFor(variant, template);
      const expectedWarmup = runsForVariant * plan.warmup;
      const expectedScored = runsForVariant * plan.scored;
      const expectedTotal = expectedWarmup + expectedScored;
      const statusCounts = {};
      for (const sample of samples) statusCounts[sample.status] = (statusCounts[sample.status] ?? 0) + 1;
      const nonOkSamples = samples.filter((sample) => sample.status !== "ok");
      const okScored = scored.filter((sample) => sample.status === "ok"
        && typeof sample.throughputMibS === "number"
        && Number.isFinite(sample.throughputMibS)
        && sample.throughputMibS > 0);
      const verificationReasons = [];
      if (runsForVariant === 0) verificationReasons.push("no runs executed for variant");
      if (verifications.length !== runsForVariant) {
        verificationReasons.push(`verification inventory mismatch: expected ${String(runsForVariant)} got ${String(verifications.length)}`);
      }
      for (const verification of verifications) {
        if (verification.correctness?.ok !== true) {
          verificationReasons.push(`round ${String(verification.round)} verification failed: ${(verification.correctness?.reasons ?? [verification.message ?? verification.status]).join("; ")}`);
        }
      }
      if (samples.length !== expectedTotal) {
        verificationReasons.push(`sample inventory mismatch: expected ${String(expectedTotal)} got ${String(samples.length)}`);
      }
      const scoredValues = okScored.map((sample) => sample.throughputMibS);
      const warmupValues = warmup
        .filter((sample) => sample.status === "ok" && typeof sample.throughputMibS === "number" && Number.isFinite(sample.throughputMibS) && sample.throughputMibS > 0)
        .map((sample) => sample.throughputMibS);
      const allSamplesOk = samples.length > 0 && samples.every((sample) => sample.status === "ok");
      const collected = runsForVariant > 0
        && verificationReasons.length === 0
        && allSamplesOk
        && samples.length === expectedTotal
        && scored.length === expectedScored
        && scoredValues.length === expectedScored
        && scoredValues.length > 0
        && scoredValues.every((value) => Number.isFinite(value) && value > 0);
      const cell = {
        id: `${variant}:${template.id}`,
        variant,
        sizeMiB: template.sizeMiB,
        bytes: template.bytes,
        cacheState: "hot",
        direction: template.direction,
        modeLabel: template.direction,
        command: template.command,
        fixtureGuestPath: template.fixtureGuestPath,
        destinationGuest: template.destinationGuest,
        basis: template.basis,
        status: collected ? "collected" : "failed",
        ok: collected,
        failure: null,
        maxSuccess: null,
        measured: null,
        sampleInventory: {
          expectedWarmup,
          expectedScored,
          expectedTotal,
          recordedWarmup: warmup.length,
          recordedScored: scored.length,
          recordedTotal: samples.length,
          okScored: okScored.length,
          nonOkScored: scored.length - okScored.length,
          missing: statusCounts.missing ?? 0,
          statusCounts,
        },
        verification: {
          expected: runsForVariant,
          recorded: verifications.length,
          ok: verifications.filter((item) => item.correctness?.ok === true).length,
          reasons: verificationReasons,
          resultSha256s: verifications.map((item) => item.resultSha256 ?? null),
          perRound: verifications.map((item) => ({
            round: item.round,
            status: item.status,
            correctnessOk: item.correctness?.ok === true,
            resultSha256: item.resultSha256 ?? null,
            exitCode: item.exitCode ?? null,
            eventComplete: item.eventComplete === true,
            traceOffClean: item.traceOffClean === true,
            destinationSha256: item.destination?.sha256 ?? null,
            destinationFixtureHashMatch: item.destination?.fixtureHashMatch ?? null,
            destinationRandomOk: item.destination?.randomOk ?? null,
            reasons: item.correctness?.reasons ?? [],
          })),
        },
      };
      if (collected) {
        const perRound = [];
        for (const round of [...new Set(scored.map((sample) => sample.round))].sort((a, b) => a - b)) {
          const roundSamples = scored.filter((sample) => sample.round === round);
          const roundValues = roundSamples
            .filter((sample) => sample.status === "ok" && typeof sample.throughputMibS === "number" && sample.throughputMibS > 0)
            .map((sample) => sample.throughputMibS);
          const stats = roundValues.length > 0 ? summarizeSamples(roundValues) : null;
          perRound.push({
            round,
            sampleCount: roundSamples.length,
            validCount: roundValues.length,
            nonOkCount: roundSamples.length - roundValues.length,
            stats,
            medianMs: stats === null ? null : stats.p50,
          });
        }
        cell.measured = {
          samples: okScored.map((sample) => ({
            status: "ok",
            value: sample.throughputMibS,
            throughputMibS: sample.throughputMibS,
            durationMs: sample.durationMs,
            totalIoMibPerSec: sample.totalIoMibPerSec,
            round: sample.round,
            slot: sample.slot,
          })),
          summary: summarizeSamples(scoredValues),
          perRound,
          warmupSummary: summarizeSamples(warmupValues),
          unit: "MiB/s",
          basis: "effective payload MiB / submit-to-prompt seconds",
        };
      } else {
        const reasons = [];
        if (runsForVariant === 0) reasons.push("no runs executed for variant");
        for (const reason of verificationReasons) reasons.push(reason);
        if (samples.length !== expectedTotal) reasons.push(`expected ${String(expectedTotal)} sample slots, recorded ${String(samples.length)}`);
        for (const sample of nonOkSamples.slice(0, 5)) {
          reasons.push(`${sample.phase ?? "sample"} round ${String(sample.round)} slot ${String(sample.slot)} status ${sample.status}: ${String(sample.message ?? "")}`);
        }
        if (nonOkSamples.length > 5) reasons.push(`... ${String(nonOkSamples.length - 5)} more non-ok samples retained in report.runs`);
        if (reasons.length === 0) reasons.push("cell did not meet collected criteria");
        let kind = "other";
        const firstNonOk = nonOkSamples[0] ?? null;
        const hasTimeout = nonOkSamples.some((sample) => sample.status === "timeout");
        const hasCrash = nonOkSamples.some((sample) => sample.status === "crash");
        const hasMissing = nonOkSamples.some((sample) => sample.status === "missing");
        const hasInvalid = nonOkSamples.some((sample) => sample.status === "invalid");
        if (runsForVariant === 0) kind = "missing-sample";
        else if (verificationReasons.length > 0 && nonOkSamples.length === 0) {
          const firstVerification = verifications.find((item) => item.correctness?.ok !== true);
          if (firstVerification?.status === "timeout") kind = "timeout";
          else if (firstVerification?.status === "crash") kind = "crash";
          else kind = "protocol-error";
        } else if (template.sizeMiB === 512 && (hasTimeout || hasInvalid || hasMissing || hasCrash || nonOkSamples.length > 0)) {
          kind = "out-of-range";
        } else if (hasTimeout) kind = "timeout";
        else if (hasCrash) kind = "crash";
        else if (hasMissing) kind = "missing-sample";
        else if (hasInvalid) kind = "other";
        const errorMessage = reasons.join("; ");
        cell.failure = {
          kind,
          code: template.sizeMiB === 512 ? "512m-capacity-or-execution-failure" : "cell-execution-failure",
          message: errorMessage.length > 0 ? errorMessage : "cell failed",
          attemptedLoad: {
            sizeMiB: template.sizeMiB,
            bytes: template.bytes,
            direction: template.direction,
            cacheState: "hot",
            command: template.command,
          },
          firstNonOkStatus: firstNonOk?.status ?? null,
        };
        cell.maxSuccess = selectMaxSuccess(cell, collectedValuesByCell);
        cell.measured = null;
      }
      cells.push(cell);
    }
    for (const template of coldTemplates) {
      cells.push({
        id: `${variant}:${template.id}`,
        variant,
        sizeMiB: template.sizeMiB,
        bytes: template.bytes,
        cacheState: "cold",
        direction: template.direction,
        modeLabel: "cold",
        command: null,
        fixtureGuestPath: template.fixtureGuestPath,
        destinationGuest: null,
        basis: I1_STORAGE_RANDOM_COLD_BASIS,
        status: "failed",
        ok: false,
        failure: {
          kind: "other",
          code: I1_STORAGE_RANDOM_COLD_BASIS.code,
          message: `${I1_STORAGE_RANDOM_COLD_BASIS.limitation} ${I1_STORAGE_RANDOM_COLD_BASIS.procedure}`,
          attemptedLoad: {
            sizeMiB: template.sizeMiB,
            bytes: template.bytes,
            direction: template.direction,
            cacheState: "cold",
          },
          firstNonOkStatus: null,
          unsupported: true,
        },
        maxSuccess: null,
        measured: null,
        sampleInventory: {
          expectedWarmup: 0,
          expectedScored: 0,
          expectedTotal: 0,
          recordedWarmup: 0,
          recordedScored: 0,
          recordedTotal: 0,
          okScored: 0,
          nonOkScored: 0,
          missing: 0,
          statusCounts: {},
          notAttempted: true,
        },
        verification: {
          expected: 0,
          recorded: 0,
          ok: 0,
          reasons: [I1_STORAGE_RANDOM_COLD_BASIS.code],
          resultSha256s: [],
          perRound: [],
        },
      });
    }
  }
  return cells;
}

export function buildModeCoverage(cells, plan) {
  const selected = plan.selection ?? resolveStorageSelection(plan.sizes ?? I1_STORAGE_RANDOM_SIZES_MIB, plan.modes ?? I1_STORAGE_RANDOM_MODES);
  const variants = plan.variants ?? [...new Set(cells.map((cell) => cell.variant))];
  const cellFor = (variant, sizeMiB, cacheState, direction) => cells.find((cell) => cell.variant === variant
    && cell.sizeMiB === sizeMiB
    && cell.cacheState === cacheState
    && cell.direction === direction) ?? null;
  const notCollected = (reason) => ({
    status: "not-collected",
    ok: false,
    reason,
    failure: null,
    maxSuccess: null,
    measured: null,
  });
  const entries = [];
  for (const sizeMiB of I1_STORAGE_RANDOM_SIZES_MIB) {
    const sizeSelected = selected.sizesMiB?.includes(sizeMiB) ?? false;
    for (const mode of I1_STORAGE_RANDOM_MODES) {
      const entry = {
        sizeMiB,
        mode,
        modeSelected: selected.modes?.includes(mode) ?? false,
        sizeSelected,
        basis: null,
        status: "not-collected",
        variants: {},
      };
      if (!sizeSelected || !entry.modeSelected) {
        const reason = !sizeSelected ? `size ${String(sizeMiB)} MiB excluded by --sizes` : `mode ${mode} excluded by --modes`;
        for (const variant of variants) entry.variants[variant] = notCollected(reason);
        entry.status = "not-collected";
        entries.push(entry);
        continue;
      }
      if (I1_STORAGE_RANDOM_DIRECTIONS.includes(mode)) {
        const directionsSelected = selected.directions?.includes(mode) ?? false;
        const includeHot = selected.includeHot === true;
        entry.basis = {
          cacheState: "hot",
          direction: mode,
          supportedHot: includeHot,
          note: "direction mode is measured on the hot/warm-path basis; cold is reported separately as refused",
        };
        if (!includeHot || !directionsSelected) {
          for (const variant of variants) entry.variants[variant] = notCollected("direction hot measurement excluded by --modes");
          entry.status = "not-collected";
        } else {
          let anyCollected = false;
          let anyFailed = false;
          for (const variant of variants) {
            const cell = cellFor(variant, sizeMiB, "hot", mode);
            if (cell === null) entry.variants[variant] = notCollected("cell absent from plan");
            else {
              entry.variants[variant] = cell;
              if (cell.status === "collected") anyCollected = true;
              else anyFailed = true;
            }
          }
          entry.status = anyFailed ? "failed" : (anyCollected ? "collected" : "not-collected");
        }
      } else if (mode === "hot") {
        entry.basis = I1_STORAGE_RANDOM_HOT_BASIS;
        const directionsSelected = selected.includeHot === true;
        if (!directionsSelected) {
          for (const variant of variants) entry.variants[variant] = notCollected("hot mode excluded by --modes");
          entry.status = "not-collected";
        } else {
          let anyFailed = false;
          let anyCollected = false;
          for (const variant of variants) {
            const directionCells = {};
            for (const direction of I1_STORAGE_RANDOM_DIRECTIONS) {
              const cell = cellFor(variant, sizeMiB, "hot", direction);
              directionCells[direction] = cell ?? notCollected("direction not selected");
              if (cell?.status === "failed") anyFailed = true;
              if (cell?.status === "collected") anyCollected = true;
            }
            entry.variants[variant] = { cells: directionCells };
          }
          entry.status = anyFailed ? "failed" : (anyCollected ? "collected" : "not-collected");
        }
      } else if (mode === "cold") {
        entry.basis = I1_STORAGE_RANDOM_COLD_BASIS;
        const coldSelected = selected.includeCold === true;
        if (!coldSelected) {
          for (const variant of variants) entry.variants[variant] = notCollected("cold mode excluded by --modes");
          entry.status = "not-collected";
        } else {
          let anyFailed = false;
          for (const variant of variants) {
            const directionCells = {};
            for (const direction of I1_STORAGE_RANDOM_DIRECTIONS) {
              const cell = cellFor(variant, sizeMiB, "cold", direction);
              directionCells[direction] = cell ?? {
                status: "failed",
                ok: false,
                failure: { kind: "other", code: I1_STORAGE_RANDOM_COLD_BASIS.code, message: I1_STORAGE_RANDOM_COLD_BASIS.limitation },
                maxSuccess: null,
                measured: null,
              };
              if (directionCells[direction].status === "failed") anyFailed = true;
            }
            entry.variants[variant] = { cells: directionCells };
          }
          entry.status = anyFailed ? "failed" : "not-collected";
        }
      }
      entries.push(entry);
    }
  }
  return entries;
}

export function auditZeroThroughputPlaceholders(runs, cells) {
  const violations = [];
  for (const run of Array.isArray(runs) ? runs : []) {
    for (const sample of run.samples ?? []) {
      if (sample.status === "ok") {
        if (!(typeof sample.throughputMibS === "number" && Number.isFinite(sample.throughputMibS) && sample.throughputMibS > 0)) {
          violations.push({ kind: "ok-sample-without-positive-throughput", variant: sample.variant, round: sample.round, slot: sample.slot, cellId: sample.cellId, throughputMibS: sample.throughputMibS ?? null });
        }
      }
      if (sample.throughputMibS === 0) {
        violations.push({ kind: "zero-throughput-placeholder", variant: sample.variant, round: sample.round, slot: sample.slot, cellId: sample.cellId });
      }
      if (sample.value === 0) {
        violations.push({ kind: "zero-value-placeholder", variant: sample.variant, round: sample.round, slot: sample.slot, cellId: sample.cellId });
      }
    }
  }
  for (const cell of Array.isArray(cells) ? cells : []) {
    if (cell.maxSuccess !== null) {
      if (!(typeof cell.maxSuccess?.value === "number" && Number.isFinite(cell.maxSuccess.value) && cell.maxSuccess.value > 0)) {
        violations.push({ kind: "non-positive-max-success", cellId: cell.id, maxSuccess: cell.maxSuccess });
      }
    }
    if (cell.status === "failed" && cell.measured !== null) {
      violations.push({ kind: "failed-cell-has-measured", cellId: cell.id });
    }
    if (cell.status === "collected") {
      if (cell.failure !== null) violations.push({ kind: "collected-cell-has-failure", cellId: cell.id });
      if (cell.maxSuccess !== null) violations.push({ kind: "collected-cell-has-max-success", cellId: cell.id });
      if (cell.measured?.summary === null || cell.measured?.summary === undefined || !(cell.measured.summary.max > 0)) {
        violations.push({ kind: "collected-cell-missing-positive-summary", cellId: cell.id });
      }
    }
    if (cell.failure?.message !== undefined && cleanText(cell.failure.message).length === 0) {
      violations.push({ kind: "failed-cell-empty-error", cellId: cell.id });
    }
  }
  return { ok: violations.length === 0, violations };
}

export function verifySampleInventory(runs, plan, options = {}) {
  const expectedRuns = options.limitRuns !== null && options.limitRuns !== undefined
    ? Math.min(plan.runs.length, options.limitRuns)
    : plan.runs.length;
  const hotCells = (plan.cells ?? []).filter((cell) => cell.cacheState === "hot");
  const plannedCells = hotCells.length;
  const perRunExpectedSamples = plannedCells * (plan.warmup + plan.scored);
  const perRunExpectedVerifications = plannedCells;
  const mismatches = [];
  for (let index = 0; index < expectedRuns; index += 1) {
    const planRun = plan.runs[index];
    const run = runs.find((item) => item.position === planRun.position) ?? null;
    if (run === null) {
      mismatches.push({ position: planRun.position, kind: "missing-run", expected: perRunExpectedSamples, actual: 0 });
      continue;
    }
    const sampleCount = run.samples?.length ?? 0;
    const verificationCount = run.verifications?.length ?? 0;
    if (sampleCount !== perRunExpectedSamples) {
      mismatches.push({ position: planRun.position, variant: run.variant, kind: "sample-inventory", expected: perRunExpectedSamples, actual: sampleCount });
    }
    if (verificationCount !== perRunExpectedVerifications) {
      mismatches.push({ position: planRun.position, variant: run.variant, kind: "verification-inventory", expected: perRunExpectedVerifications, actual: verificationCount });
    }
  }
  const executedRuns = runs.length;
  return {
    ok: mismatches.length === 0 && executedRuns === expectedRuns,
    expectedRuns,
    executedRuns,
    plannedCells,
    perRunExpectedSamples,
    perRunExpectedVerifications,
    plannedSamples: expectedRuns * perRunExpectedSamples,
    recordedSamples: runs.reduce((sum, run) => sum + (run.samples?.length ?? 0), 0),
    plannedVerifications: expectedRuns * perRunExpectedVerifications,
    recordedVerifications: runs.reduce((sum, run) => sum + (run.verifications?.length ?? 0), 0),
    mismatches,
  };
}

/* --------------------------------- notes ---------------------------------- */

function formatStats(stats) {
  if (stats === null || stats === undefined) return "n/a";
  return `p50=${stats.p50.toFixed(3)} p95=${stats.p95.toFixed(3)} p99=${stats.p99.toFixed(3)} max=${stats.max.toFixed(3)}`;
}

export function buildNotes(report) {
  const lines = [];
  lines.push("# I1 storage-random-sizes probe notes");
  lines.push("");
  lines.push(`- schema: ${report.schema}`);
  lines.push(`- buildId: ${report.buildId}`);
  lines.push(`- startedAt: ${report.startedAt}`);
  lines.push(`- finishedAt: ${report.finishedAt}`);
  lines.push(`- ok: ${String(report.ok)}; evidenceComplete: ${String(report.evidenceComplete)}`);
  lines.push(`- profile: ${report.plan.profile}; rounds=${String(report.plan.rounds)} warmup=${String(report.plan.warmup)} scored=${String(report.plan.scored)}`);
  lines.push(`- variants: ${report.plan.variants.join(",")}; first=${report.plan.first}; order per round=${report.plan.order.join(",")}`);
  lines.push(`- fixed ports: preview=${String(I1_STORAGE_RANDOM_FIXED_PORTS.preview)} nas=${String(I1_STORAGE_RANDOM_FIXED_PORTS.nas)} forbidden=${String(I1_STORAGE_RANDOM_FIXED_PORTS.forbiddenPreview)}`);
  lines.push(`- display: ${String(report.plan.display.width)}x${String(report.plan.display.height)} (${report.plan.display.mode}, bytes=${report.plan.display.flagHex}); trace: debug=0 status-only`);
  lines.push(`- chrome: ${String(report.environment?.chromePath ?? "n/a")} ${String(report.environment?.chromeVersion ?? "")}`.trim());
  lines.push("");
  lines.push("## Mode definitions and basis");
  lines.push("");
  lines.push("- read: `dd if=/temp/test/rand-<size>m.bin of=/dev/null bs=1m status=none` (NAS read leg, bytes discarded to /dev/null).");
  lines.push("- write: `dd if=/dev/urandom of=/tmp/i1-storage-random-write-<size>m.bin bs=1m count=<size> status=none` (guest ChaCha20 DRBG bytes -> NAS write leg; destination verified/randomness-checked/removed).");
  lines.push("- bidirectional: `cp /temp/test/rand-<size>m.bin /tmp/i1-storage-random-copy-<size>m.bin` (NAS read+write legs; destination SHA-256 must equal fixture SHA-256/removed; effective throughput counts payload once, totalIoMibPerSec records 2x).");
  lines.push("- throughput: effective payload MiB / submit-to-prompt seconds; submit-to-prompt = page Enter keydown -> status-only trace prompt increment.");
  lines.push(`- hot basis: ${I1_STORAGE_RANDOM_HOT_BASIS.basis}. ${I1_STORAGE_RANDOM_HOT_BASIS.limitation}`);
  lines.push(`- cold basis: REFUSED / FAILED (${I1_STORAGE_RANDOM_COLD_BASIS.code}). ${I1_STORAGE_RANDOM_COLD_BASIS.limitation}`);
  lines.push(`- cold procedure/limitation: ${I1_STORAGE_RANDOM_COLD_BASIS.procedure}`);
  lines.push(`- cold refusal: ${I1_STORAGE_RANDOM_COLD_BASIS.refusal}`);
  lines.push("");
  lines.push("## Fixtures");
  lines.push("");
  for (const spec of Object.values(report.fixtures?.specs ?? {})) {
    lines.push(`- ${String(spec.sizeMiB)} MiB: ${spec.name} (${spec.guestPath}) bytes=${String(spec.bytes)} sha256=${spec.sha256} source=${spec.source}${spec.generator ? ` generator=${spec.generator.algorithm} seed=${spec.generator.seed}` : ""}`);
    for (const target of spec.targets ?? []) {
      lines.push(`  - target ${target.root}: created=${String(target.created)} preExisting=${String(target.preExisting)} verifiedSha256=${target.verifiedSha256}`);
    }
  }
  lines.push("");
  lines.push("## Cell results (old/new)");
  lines.push("");
  lines.push("| variant | size MiB | cache | direction | status | ok/total scored | stats MiB/s | failure / maxSuccess |");
  lines.push("| --- | ---: | --- | --- | --- | --- | --- | --- |");
  for (const cell of report.cells) {
    let statsText = "n/a";
    let failureText = "";
    if (cell.status === "collected") {
      statsText = formatStats(cell.measured?.summary ?? null);
    } else if (cell.status === "failed") {
      const failure = cell.failure === null ? "n/a" : `${cell.failure.kind}/${cell.failure.code ?? ""}: ${cell.failure.message}`;
      const maxSuccess = cell.maxSuccess === null ? "null" : `${cell.maxSuccess.value.toFixed(3)} MiB/s at ${String(cell.maxSuccess.load.sizeMiB)} MiB ${cell.maxSuccess.load.direction}`;
      failureText = `error=${failure}; maxSuccess=${maxSuccess}`;
    } else {
      failureText = cell.reason ?? "";
    }
    const scoredOk = cell.sampleInventory?.okScored ?? 0;
    const scoredTotal = cell.sampleInventory?.expectedScored ?? 0;
    lines.push(`| ${cell.variant} | ${String(cell.sizeMiB)} | ${cell.cacheState} | ${cell.direction} | ${cell.status} | ${String(scoredOk)}/${String(scoredTotal)} | ${statsText} | ${failureText} |`);
  }
  lines.push("");
  lines.push("## Checks");
  lines.push("");
  for (const [name, value] of Object.entries(report.checks ?? {})) {
    lines.push(`- ${name}: ${typeof value === "object" && value !== null ? JSON.stringify(value) : String(value)}`);
  }
  if (report.failedChecks?.length > 0) lines.push(`- failedChecks: ${report.failedChecks.join(", ")}`);
  lines.push("");
  lines.push("## Cleanup");
  lines.push("");
  lines.push(`- flags debug restored=${String(report.provenance?.flags?.debugRestored)} display restored=${String(report.provenance?.flags?.displayRestored)}`);
  lines.push(`- profilesRemoved=${String(report.provenance?.flags?.profilesRemoved)} processesCleaned=${String(report.provenance?.flags?.processesCleaned)}`);
  lines.push(`- fixtures cleanup ok=${String(report.fixturesCleanup?.ok)} residue=${String(report.fixturesCleanup?.residue?.length ?? 0)} guestTempOk=${String(report.guestTempCleanup?.ok)}`);
  lines.push(`- cold summary: ${String(report.summary?.counts?.coldFailedCells)} cold cells recorded failed with ${I1_STORAGE_RANDOM_COLD_BASIS.code}`);
  lines.push("");
  return `${lines.join("\n")}\n`;
}

/* --------------------------------- dry run -------------------------------- */

export function buildDryRunReport(options) {
  const plan = buildStorageRandomPlan({
    sizes: options.sizes,
    modes: options.modes,
    variants: options.variants,
    first: options.first,
    rounds: options.rounds,
    warmup: options.warmup,
    scored: options.scored,
    profile: options.profile,
    width: options.width,
    height: options.height,
    generatedAt: options.generatedAt,
  });
  const variants = plan.variants;
  const roots = [...new Set(variants.map((variant) => (variant === "old" ? options.oldRoot : options.root)).filter(Boolean))];
  const oldFixtureDir = options.oldRoot !== null && options.oldRoot !== undefined
    ? variantPaths(options.oldRoot).fixtureDir
    : null;
  const sourceDir = options.fixtureSource
    ?? (oldFixtureDir !== null && fs.existsSync(oldFixtureDir) ? oldFixtureDir : (roots.length > 0 ? variantPaths(roots[0]).fixtureDir : null));
  const rootChecks = {};
  for (const root of roots) {
    const paths = variantPaths(root);
    rootChecks[root] = {
      exists: fs.existsSync(root),
      nasServer: fs.existsSync(paths.nasServer),
      viteCli: fs.existsSync(paths.viteCli),
      debugFlag: flagInfo(paths.debugFlag),
      displayFlag: flagInfo(paths.displayFlag),
      kernel: kernelInfo(root),
    };
  }
  const fixtureChecks = [];
  let fixturesReady = true;
  for (const spec of plan.selection.fixtureSpecs) {
    const specFull = fixtureSpecFor(spec.sizeMiB);
    const targetChecks = [];
    for (const root of roots) {
      const target = hostPathForGuest(root, specFull.guestPath);
      const exists = fs.existsSync(target);
      let actualSha256 = null;
      let bytes = null;
      let shaOk = null;
      let randomnessOk = null;
      let randomness = null;
      if (exists) {
        bytes = fs.statSync(target).size;
        if (spec.source === "sealed-old-fixture") {
          actualSha256 = sha256File(target);
          shaOk = actualSha256 === spec.oldExpectedSha256;
        } else {
          actualSha256 = sha256File(target);
          shaOk = true;
          const generatedSha = hashDeterministicRandomFixture(specFull.bytes, specFull.generator.seed);
          shaOk = actualSha256 === generatedSha;
        }
        try {
          const analysis = analyzeRandomFile(target);
          randomness = {
            distinctBytes: analysis.distinctBytes,
            chiSquare: analysis.chiSquare,
            adjacentRepeatRate: analysis.adjacentRepeatRate,
            gzipRatio: analysis.gzipRatio,
            randomOk: analysis.randomOk,
            randomReasons: analysis.randomReasons,
          };
          randomnessOk = analysis.randomOk;
        } catch {
          randomnessOk = false;
        }
      } else if (spec.source === "sealed-old-fixture") {
        const sourceFile = sourceDir === null ? null : path.join(sourceDir, spec.name);
        const sourceOk = sourceFile !== null && fs.existsSync(sourceFile) && fs.statSync(sourceFile).isFile();
        if (sourceOk) {
          actualSha256 = sha256File(sourceFile);
          shaOk = actualSha256 === spec.oldExpectedSha256;
          bytes = fs.statSync(sourceFile).size;
          try {
            const analysis = analyzeRandomFile(sourceFile);
            randomnessOk = analysis.randomOk;
            randomness = { distinctBytes: analysis.distinctBytes, chiSquare: analysis.chiSquare, adjacentRepeatRate: analysis.adjacentRepeatRate, gzipRatio: analysis.gzipRatio, randomOk: analysis.randomOk };
          } catch {
            randomnessOk = false;
          }
        } else {
          shaOk = false;
          randomnessOk = false;
          fixturesReady = false;
        }
      }
      const ready = exists ? (shaOk === true && randomnessOk !== false) : (spec.source === "sealed-old-fixture" ? shaOk === true && randomnessOk === true : true);
      if (!ready) fixturesReady = false;
      targetChecks.push({
        root,
        path: target,
        mode: exists ? "pre-existing" : (spec.source === "sealed-old-fixture" ? "copy-from-source" : "generate-deterministic-then-stage"),
        exists,
        bytes,
        sha256: actualSha256,
        expectedSha256: spec.source === "sealed-old-fixture" ? spec.oldExpectedSha256 : null,
        shaOk,
        randomnessOk,
        randomness,
        ready,
      });
    }
    fixtureChecks.push({
      sizeMiB: spec.sizeMiB,
      name: spec.name,
      guestPath: spec.guestPath,
      bytes: spec.bytes,
      source: spec.source,
      oldExpectedSha256: spec.oldExpectedSha256,
      generator: spec.generator,
      targets: targetChecks,
    });
  }
  const checks = {
    rootExists: roots.every((root) => rootChecks[root]?.exists === true),
    nasServerPresent: roots.every((root) => rootChecks[root]?.nasServer === true),
    viteCliPresent: roots.every((root) => rootChecks[root]?.viteCli === true),
    chromePresent: options.chrome !== null && options.chrome !== undefined && fs.existsSync(options.chrome),
    oldRootProvidedWhenOldSelected: !variants.includes("old") || (options.oldRoot !== null && fs.existsSync(options.oldRoot)),
    fixturesReady,
    sizesSelectionComplete: plan.selection.completeSizes,
    modesSelectionComplete: plan.selection.completeModes,
    bothVariantsSelected: plan.gates.bothVariantsSelected,
    coldUnsupportedDocumented: I1_STORAGE_RANDOM_COLD_BASIS.supported === false
      && I1_STORAGE_RANDOM_COLD_BASIS.guaranteed === false
      && typeof I1_STORAGE_RANDOM_COLD_BASIS.limitation === "string"
      && I1_STORAGE_RANDOM_COLD_BASIS.limitation.length > 0,
  };
  return {
    schema: I1_STORAGE_RANDOM_DRY_RUN_SCHEMA,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    ok: Object.values(checks).every((value) => value === true),
    options: {
      root: options.root,
      oldRoot: options.oldRoot,
      fixtureSource: options.fixtureSource,
      chrome: options.chrome,
      variants: plan.variants,
      first: plan.first,
      profile: options.profile,
      rounds: plan.rounds,
      warmup: plan.warmup,
      scored: plan.scored,
      sizes: plan.selection.sizesMiB,
      modes: plan.selection.modes,
      width: options.width,
      height: options.height,
      debugPort: options.debugPort,
      timeoutMs: options.timeoutMs,
    },
    plan,
    checks,
    roots: rootChecks,
    fixtureSource: sourceDir,
    fixtures: fixtureChecks,
    coldBasis: I1_STORAGE_RANDOM_COLD_BASIS,
    hotBasis: I1_STORAGE_RANDOM_HOT_BASIS,
    note: "Dry run does not modify fixtures/flags, check ports, launch browsers/NAS/Vite, or touch Chrome.",
  };
}

/* ---------------------------------- run ----------------------------------- */

function buildSummary(report) {
  const cells = report.cells ?? [];
  const collected = cells.filter((cell) => cell.status === "collected");
  const failed = cells.filter((cell) => cell.status === "failed");
  const coldFailed = failed.filter((cell) => cell.cacheState === "cold");
  const failedWithMaxSuccess = failed.filter((cell) => cell.maxSuccess !== null);
  const failedWithoutMaxSuccess = failed.filter((cell) => cell.maxSuccess === null && cell.cacheState !== "cold");
  const output = {
    schema: I1_STORAGE_RANDOM_SUMMARY_SCHEMA,
    generatedAt: report.finishedAt,
    ok: report.ok,
    evidenceComplete: report.evidenceComplete,
    error: report.error,
    plan: {
      profile: report.plan.profile,
      variants: report.plan.variants,
      first: report.plan.first,
      order: report.plan.order,
      rounds: report.plan.rounds,
      warmup: report.plan.warmup,
      scored: report.plan.scored,
      totalPlannedSamples: report.plan.totalPlannedSamples,
      totalPlannedVerifications: report.plan.totalPlannedVerifications,
      hotProfileSatisfied: report.plan.gates.hotProfileSatisfied,
      sizesMiB: report.plan.selection.sizesMiB,
      modes: report.plan.selection.modes,
    },
    counts: {
      cells: cells.length,
      collected: collected.length,
      failed: failed.length,
      failedWithMaxSuccess: failedWithMaxSuccess.length,
      failedWithoutMaxSuccess: failedWithoutMaxSuccess.length,
      coldFailedCells: coldFailed.length,
    },
    cells: cells.map((cell) => ({
      id: cell.id,
      variant: cell.variant,
      sizeMiB: cell.sizeMiB,
      cacheState: cell.cacheState,
      direction: cell.direction,
      status: cell.status,
      ok: cell.ok,
      sampleInventory: cell.sampleInventory,
      verification: cell.verification,
      failure: cell.failure,
      maxSuccess: cell.maxSuccess,
      measured: cell.measured,
    })),
    modeCoverage: report.modeCoverage,
    checks: report.checks,
    failedChecks: report.failedChecks,
    fixtureSummary: Object.values(report.fixtures?.specs ?? {}).map((spec) => ({
      sizeMiB: spec.sizeMiB,
      name: spec.name,
      guestPath: spec.guestPath,
      bytes: spec.bytes,
      sha256: spec.sha256,
      source: spec.source,
      generator: spec.generator,
      targets: spec.targets,
    })),
    cleanup: {
      flags: report.provenance?.flags ?? null,
      fixtures: report.fixturesCleanup ?? null,
      guestTemp: report.guestTempCleanup ?? null,
    },
  };
  return output;
}

async function runProbe(options) {
  const startedAt = new Date().toISOString();
  const outDir = options.out;
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const logDir = path.join(outDir, "process-logs");
  fs.mkdirSync(logDir, { recursive: true });
  const plan = buildStorageRandomPlan({
    sizes: options.sizes,
    modes: options.modes,
    variants: options.variants,
    first: options.first,
    rounds: options.rounds,
    warmup: options.warmup,
    scored: options.scored,
    profile: options.profile,
    width: options.width,
    height: options.height,
    generatedAt: options.generatedAt,
  });
  writeJson(path.join(outDir, "plan.json"), plan);
  const roots = [...new Set(plan.variants.map((variant) => (variant === "old" ? options.oldRoot : options.root)).filter(Boolean))];
  for (const root of roots) {
    const paths = variantPaths(root);
    if (!fs.existsSync(paths.nasServer)) throw new Error(`NAS server not found: ${paths.nasServer}`);
    if (!fs.existsSync(paths.viteCli)) throw new Error(`Vite CLI not found: ${paths.viteCli}`);
  }
  const logs = {};
  const processes = [];
  const runs = [];
  const allProfiles = [];
  const sessionErrors = [];
  const flagBackups = new Map();
  const displayBackups = new Map();
  let fixtureState = null;
  let fixturesCleanup = null;
  let guestTempCleanup = null;
  let fatalError = null;
  let debugFlagsStayedZero = false;
  let debugRestored = false;
  let displayRestored = false;
  let profilesRemoved = false;
  let processesCleaned = false;
  let serverPortsReleased = false;
  let debugPortReleased = false;
  let flagsDebugZeroDuringRuns = false;
  let emergencyActive = false;
  const emergencyCleanup = () => {
    if (!emergencyActive) return;
    emergencyActive = false;
    try {
      for (const [file, bytes] of flagBackups) restoreFlagBytes(file, bytes);
    } catch {
      /* best effort */
    }
    try {
      for (const [file, bytes] of displayBackups) restoreFlagBytes(file, bytes);
    } catch {
      /* best effort */
    }
    try {
      for (const file of fixtureState?.createdFiles ?? []) fs.rmSync(file, { force: true });
    } catch {
      /* best effort */
    }
    try {
      for (const dir of fixtureState?.tempRoots ?? []) fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
    try {
      for (const dir of (fixtureState?.createdDirs ?? []).slice().sort((left, right) => right.length - left.length)) {
        try {
          fs.rmdirSync(dir);
        } catch {
          /* non-empty */
        }
      }
    } catch {
      /* best effort */
    }
    try {
      for (const entry of processes) killProcessTree(entry.child?.pid);
    } catch {
      /* best effort */
    }
  };
  const emergencySignal = () => {
    emergencyCleanup();
    process.exit(130);
  };
  const hostBefore = detectHostInfo(options.chrome);
  const provenance = {
    newRoot: rootProvenance(options.root),
    oldRoot: rootProvenance(options.oldRoot),
    flags: {},
    toolSha256: sha256File(fileURLToPath(import.meta.url)),
    toolPath: fileURLToPath(import.meta.url),
  };
  const displayWritten = displayBytesInfo(options.width, options.height);
  try {
    for (const root of roots) {
      const paths = variantPaths(root);
      flagBackups.set(paths.debugFlag, readFlagBytes(paths.debugFlag));
      displayBackups.set(paths.displayFlag, readFlagBytes(paths.displayFlag));
      fs.mkdirSync(path.dirname(paths.debugFlag), { recursive: true });
      fs.mkdirSync(path.dirname(paths.displayFlag), { recursive: true });
      fs.writeFileSync(paths.debugFlag, Buffer.from([0]));
      fs.writeFileSync(paths.displayFlag, displayWritten.bytes);
    }
    flagsDebugZeroDuringRuns = [...flagBackups.keys()].every((file) => {
      const bytes = readFlagBytes(file);
      return bytes !== null && bytes.length === 1 && bytes[0] === 0;
    });
    fixtureState = stageFixtures(options, roots, options.sizes);
    emergencyActive = true;
    process.once("exit", emergencyCleanup);
    process.once("SIGINT", emergencySignal);
    process.once("SIGTERM", emergencySignal);
    const plannedRuns = options.limitRuns !== null ? plan.runs.slice(0, options.limitRuns) : plan.runs;
    const hotCells = plan.cells.filter((cell) => cell.cacheState === "hot");
    for (let index = 0; index < plannedRuns.length; index += 1) {
      const planRun = plannedRuns[index];
      const variant = planRun.variant;
      const root = variant === "old" ? options.oldRoot : options.root;
      const tag = `run-${String(planRun.position + 1).padStart(2, "0")}-${variant}`;
      const runResult = {
        position: planRun.position,
        round: planRun.round,
        variant,
        label: planRun.label,
        root,
        session: null,
        verifications: [],
        samples: [],
        consoleErrors: [],
        cleanup: null,
        error: null,
        at: new Date().toISOString(),
      };
      let session = null;
      try {
        session = await launchVariantSession(options, variant, index, root, allProfiles);
        runResult.session = {
          marksCount: session.marksCount,
          install: session.install,
          chromeArgs: session.chromeArgs,
          browserForeground: session.browserForeground,
          debugFlagHex: flagInfo(session.paths.debugFlag)?.hex ?? null,
          displayFlagHex: flagInfo(session.paths.displayFlag)?.hex ?? null,
        };
        let aborted = false;
        const abortedReason = "session aborted after earlier timeout/crash";
        const makeAbortedVerification = (cell, message) => ({
          status: "missing",
          phase: "verify",
          cellId: cell.id,
          direction: cell.direction,
          cacheState: "hot",
          sizeMiB: cell.sizeMiB,
          round: planRun.round,
          variant,
          slot: 0,
          command: cell.command,
          message,
          correctness: { ok: false, reasons: [message] },
          eventComplete: false,
          traceOffClean: false,
          exitCode: null,
          stdout: null,
          stderr: null,
          resultSha256: null,
          destination: null,
          at: new Date().toISOString(),
        });
        /* Verify then sample each cell in ascending size order.  A timeout on
           the 512 MiB cell therefore cannot erase already-recorded lower-size
           samples of the same session; remaining slots are retained as missing. */
        for (const cell of hotCells) {
          if (aborted) {
            runResult.verifications.push(makeAbortedVerification(cell, abortedReason));
            for (const [phase, count] of [["warmup", plan.warmup], ["scored", plan.scored]]) {
              for (let slot = 0; slot < count; slot += 1) {
                runResult.samples.push(makeMissingSample(cell, { phase, round: planRun.round, variant, slot }, abortedReason));
              }
            }
            continue;
          }
          try {
            const verification = await runVerificationSample(session, cell, {
              phase: "verify",
              round: planRun.round,
              variant,
              slot: 0,
            }, plan, options, fixtureState);
            runResult.verifications.push(verification);
            if (verification.status === "timeout" || verification.status === "crash") aborted = true;
            process.stderr.write(`[i1-storage-random] ${planRun.label} ${String(cell.sizeMiB)}Min ${cell.direction} verify ${verification.status}${verification.correctness?.ok === false ? ` reasons=${verification.correctness.reasons.join("; ")}` : ""}\n`);
          } catch (error) {
            const message = cleanText(error instanceof Error ? error.message : String(error));
            const crashVerification = {
              ...makeAbortedVerification(cell, message),
              status: "crash",
              correctness: { ok: false, reasons: [message] },
            };
            runResult.verifications.push(crashVerification);
            aborted = true;
            process.stderr.write(`[i1-storage-random] ${planRun.label} ${String(cell.sizeMiB)}Min ${cell.direction} verify crash: ${crashVerification.message}\n`);
          }
          for (const [phase, count] of [["warmup", plan.warmup], ["scored", plan.scored]]) {
            for (let slot = 0; slot < count; slot += 1) {
              const meta = { phase, round: planRun.round, variant, slot };
              if (aborted) {
                runResult.samples.push(makeMissingSample(cell, meta, abortedReason));
                continue;
              }
              try {
                const sample = await runTimedSample(session, cell, meta, plan, options, fixtureState);
                runResult.samples.push(sample);
                if (sample.status === "timeout" || sample.status === "crash") aborted = true;
                if (phase === "scored") {
                  process.stderr.write(`[i1-storage-random] ${planRun.label} ${String(cell.sizeMiB)}Min ${cell.direction} ${phase}[${String(slot)}] ${sample.status} MiB/s=${sample.throughputMibS === null ? "null" : Number(sample.throughputMibS).toFixed(3)}${sample.message ? ` msg=${sample.message}` : ""}\n`);
                }
              } catch (error) {
                const crash = makeCrashSample(cell, meta, error);
                runResult.samples.push(crash);
                aborted = true;
              }
            }
          }
        }
        runResult.consoleErrors = consoleErrorsFrom(session.cdp.events);
      } catch (error) {
        const message = cleanText(error instanceof Error ? error.stack ?? error.message : String(error));
        runResult.error = message;
        sessionErrors.push({ runPosition: planRun.position, variant, round: planRun.round, message });
        process.stderr.write(`[i1-storage-random] ${tag} session error: ${message}\n`);
        for (const cell of hotCells) {
          if (!runResult.verifications.some((item) => item.cellId === cell.id && item.phase === "verify")) {
            runResult.verifications.push({
              status: "missing",
              phase: "verify",
              cellId: cell.id,
              direction: cell.direction,
              cacheState: "hot",
              sizeMiB: cell.sizeMiB,
              round: planRun.round,
              variant,
              slot: 0,
              command: cell.command,
              message: `session error: ${message}`,
              correctness: { ok: false, reasons: [`session error: ${message}`] },
              eventComplete: false,
              traceOffClean: false,
              exitCode: null,
              stdout: null,
              stderr: null,
              resultSha256: null,
              destination: null,
              at: new Date().toISOString(),
            });
          }
          for (const [phase, count] of [["warmup", plan.warmup], ["scored", plan.scored]]) {
            for (let slot = 0; slot < count; slot += 1) {
              const meta = { phase, round: planRun.round, variant, slot };
              if (!runResult.samples.some((item) => item.cellId === cell.id && item.phase === phase && item.slot === slot)) {
                runResult.samples.push(makeMissingSample(cell, meta, `session error: ${message}`));
              }
            }
          }
        }
      } finally {
        if (session !== null) {
          try {
            const cleanup = await closeVariantSession(session, logs, tag, processes);
            runResult.cleanup = cleanup;
          } catch (error) {
            runResult.cleanup = { profileRemoved: !fs.existsSync(session.profile), error: cleanText(error instanceof Error ? error.message : String(error)) };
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
    try {
      await waitForProcessesExit(processes, 4000);
    } catch {
      /* best effort */
    }
    for (const root of roots) {
      try {
        cleanupGuestTempFiles([root]);
      } catch {
        /* recorded by final cleanup below */
      }
    }
    guestTempCleanup = cleanupGuestTempFiles(roots);
    try {
      fixturesCleanup = cleanupStagedFixtures(fixtureState);
    } catch (error) {
      fixturesCleanup = { applicable: fixtureState !== null, ok: false, error: cleanText(error instanceof Error ? error.message : String(error)), residue: [{ kind: "cleanup-error", message: String(error) }] };
    }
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
        displayRestoredMap[file] = restoreFlagBytes(file, bytes);
      } catch {
        displayRestoredMap[file] = false;
      }
    }
    debugRestored = Object.values(debugRestoredMap).every((value) => value === true);
    displayRestored = Object.values(displayRestoredMap).every((value) => value === true);
    for (const profile of allProfiles) {
      try {
        fs.rmSync(profile, { recursive: true, force: true, maxRetries: 7, retryDelay: 150 });
      } catch {
        /* swept below */
      }
    }
    profilesRemoved = allProfiles.every((profile) => !fs.existsSync(profile))
      && runs.every((run) => run.cleanup === null || run.cleanup?.profileRemoved === true || run.cleanup?.error !== undefined);
    serverPortsReleased = !(await isPortOpen(I1_STORAGE_RANDOM_FIXED_PORTS.preview))
      && !(await isPortOpen(I1_STORAGE_RANDOM_FIXED_PORTS.nas));
    debugPortReleased = !(await isPortOpen(options.debugPort));
    processesCleaned = processes.every((entry) => entry.child === undefined || entry.child.exitCode !== null || entry.child.signalCode !== null || entry.child.__spawnError !== undefined)
      && runs.every((run) => run.cleanup === null || run.cleanup?.processesExited !== false)
      && serverPortsReleased
      && debugPortReleased;
    provenance.flags = {
      debugBefore: Object.fromEntries([...flagBackups].map(([file, bytes]) => [file, bytes === null ? null : { bytes: bytes.length, hex: bytes.toString("hex") }])),
      displayBefore: Object.fromEntries([...displayBackups].map(([file, bytes]) => [file, bytes === null ? null : { bytes: bytes.length, hex: bytes.toString("hex") }])),
      debugWrittenHex: "00",
      displayWrittenHex: displayWritten.hex,
      displayWrittenMode: displayWritten.mode,
      debugRestoredMap,
      displayRestoredMap,
      debugFlagsZeroDuringRuns: flagsDebugZeroDuringRuns,
      debugFlagsStayedZero,
      debugRestored,
      displayRestored,
      profilesRemoved,
      processesCleaned,
      serverPortsReleased,
      debugPortReleased,
    };
    emergencyActive = false;
    process.removeListener("exit", emergencyCleanup);
    process.removeListener("SIGINT", emergencySignal);
    process.removeListener("SIGTERM", emergencySignal);
  }
  const hostAfter = detectHostInfo(options.chrome);
  const cells = aggregateCellReports(runs, plan, { limitRuns: options.limitRuns });
  const modeCoverage = buildModeCoverage(cells, plan);
  const zeroAudit = auditZeroThroughputPlaceholders(runs, cells);
  const sampleInventory = verifySampleInventory(runs, plan, { limitRuns: options.limitRuns });
  const allResultHashesMatch = (() => {
    const byCell = new Map();
    for (const cell of cells) {
      if (cell.cacheState !== "hot" || cell.status !== "collected") continue;
      for (const round of cell.verification.perRound ?? []) {
        if (round.correctnessOk !== true || typeof round.resultSha256 !== "string") continue;
        const key = `${String(cell.sizeMiB)}:${cell.direction}`;
        if (!byCell.has(key)) byCell.set(key, new Map());
        const map = byCell.get(key);
        if (!map.has(cell.variant)) map.set(cell.variant, new Set());
        map.get(cell.variant).add(round.resultSha256);
      }
    }
    const mismatches = [];
    for (const [key, variantMap] of byCell.entries()) {
      if (variantMap.size < 2) continue;
      const sets = [...variantMap.values()];
      const first = [...sets[0]].sort().join(",");
      for (const set of sets.slice(1)) {
        if ([...set].sort().join(",") !== first) {
          mismatches.push({ cell: key, hashes: Object.fromEntries([...variantMap.entries()].map(([variant, hashes]) => [variant, [...hashes]])) });
        }
      }
    }
    return { ok: mismatches.length === 0, mismatches };
  })();
  const fixtureHashesMatchAcrossRoots = fixtureState !== null
    && plan.selection.sizesMiB.every((sizeMiB) => {
      const spec = fixtureState.specs?.[sizeMiB];
      if (spec === undefined) return false;
      const targets = spec.targets ?? [];
      return targets.length === roots.length
        && targets.every((target) => target.verifiedSha256 === spec.sha256)
        && targets.every((target) => !target.created || !fs.existsSync(target.path));
    });
  const coldCells = cells.filter((cell) => cell.cacheState === "cold");
  const coldCellsExplicit = !plan.selection.includeCold || (coldCells.length > 0 && coldCells.every((cell) => cell.status === "failed"
    && cell.failure?.code === I1_STORAGE_RANDOM_COLD_BASIS.code
    && cell.measured === null
    && cell.maxSuccess === null
    && typeof cell.failure?.message === "string"
    && cell.failure.message.length > 0));
  const checks = {
    noFatalError: fatalError === null,
    noSessionLaunchErrors: sessionErrors.length === 0,
    hotProfileSatisfied: plan.gates.hotProfileSatisfied,
    completeSizeSelection: plan.gates.completeSizeSelection,
    completeModeSelection: plan.gates.completeModeSelection,
    bothVariantsSelected: plan.gates.bothVariantsSelected,
    allSizesAndModesCovered: modeCoverage.length === I1_STORAGE_RANDOM_SIZES_MIB.length * I1_STORAGE_RANDOM_MODES.length
      && I1_STORAGE_RANDOM_SIZES_MIB.every((size) => modeCoverage.some((entry) => entry.sizeMiB === size))
      && I1_STORAGE_RANDOM_MODES.every((mode) => modeCoverage.some((entry) => entry.mode === mode)),
    zeroThroughputPlaceholdersAbsent: zeroAudit.ok,
    allSamplesRetained: sampleInventory.ok,
    resultHashMatchAcrossVariants: allResultHashesMatch.ok,
    traceOffStatusOnlyClean: runs.every((run) => (run.samples ?? []).every((sample) => sample.traceStatus === null || sample.traceStatus === undefined || sample.traceOffClean === true)
      && (run.verifications ?? []).every((verification) => verification.traceStatus === null || verification.traceStatus === undefined || verification.traceOffClean === true)),
    debugFlagsZeroDuringRuns: flagsDebugZeroDuringRuns && debugFlagsStayedZero,
    debugFlagsRestored: debugRestored,
    displayFlagsRestored: displayRestored,
    profilesRemoved,
    processesCleaned,
    serverPortsReleased,
    debugPortReleased,
    fixturesCleanupOk: fixturesCleanup !== null && fixturesCleanup.ok === true,
    guestTempCleanupOk: guestTempCleanup !== null && guestTempCleanup.ok === true,
    fixtureHashesMatchAcrossRoots,
    coldCellsExplicitAndRefused: coldCellsExplicit,
    oldNewAlternation: plan.runs.every((run, index) => run.position === index)
      && plan.runs.every((run) => plan.variants.length < 2
        || plan.order.includes(run.variant))
      && plan.runs.every((run, index) => {
        if (plan.variants.length < 2) return true;
        const expected = plan.order[index % plan.order.length];
        return run.variant === expected;
      }),
  };
  const failedChecks = Object.entries(checks).filter(([, value]) => value !== true).map(([name]) => name);
  const probeOk = fatalError === null
    && sessionErrors.length === 0
    && checks.zeroThroughputPlaceholdersAbsent
    && checks.allSamplesRetained
    && checks.allSizesAndModesCovered
    && checks.coldCellsExplicitAndRefused
    && checks.debugFlagsZeroDuringRuns
    && checks.debugFlagsRestored
    && checks.displayFlagsRestored
    && checks.profilesRemoved
    && checks.processesCleaned
    && checks.fixturesCleanupOk
    && checks.guestTempCleanupOk
    && checks.fixtureHashesMatchAcrossRoots
    && checks.resultHashMatchAcrossVariants
    && checks.traceOffStatusOnlyClean
    && checks.oldNewAlternation
    && checks.noFatalError;
  const evidenceComplete = probeOk
    && plan.gates.hotProfileSatisfied
    && plan.gates.completeSizeSelection
    && plan.gates.completeModeSelection
    && plan.gates.bothVariantsSelected
    && options.limitRuns === null;
  const ok = probeOk && evidenceComplete;
  const finishedAt = new Date().toISOString();
  const report = {
    schema: I1_STORAGE_RANDOM_SCHEMA,
    buildId: BUILD_ID,
    startedAt,
    finishedAt,
    ok,
    probeOk,
    evidenceComplete,
    error: fatalError !== null ? cleanText(fatalError) : (failedChecks.length > 0 ? `checks: ${failedChecks.join(", ")}` : null),
    options: {
      root: options.root,
      oldRoot: options.oldRoot,
      fixtureSource: options.fixtureSource,
      chrome: options.chrome,
      variants: plan.variants,
      first: plan.first,
      profile: options.profile,
      rounds: plan.rounds,
      warmup: plan.warmup,
      scored: plan.scored,
      sizes: options.sizes,
      modes: options.modes,
      width: options.width,
      height: options.height,
      debugPort: options.debugPort,
      timeoutMs: options.timeoutMs,
      keyDelay: options.keyDelay,
      preEnterDelayMs: options.preEnterDelayMs,
      limitRuns: options.limitRuns,
    },
    fixedPorts: { ...I1_STORAGE_RANDOM_FIXED_PORTS },
    plan,
    provenance: {
      ...provenance,
      flags: provenance.flags ?? {},
    },
    environment: hostBefore,
    environmentAfter: hostAfter,
    fixtures: fixtureState === null ? null : {
      schema: I1_STORAGE_RANDOM_FIXTURES_SCHEMA,
      generatedAt: fixtureState.generatedAt,
      fixtureSource: fixtureState.fixtureSource,
      roots: fixtureState.roots,
      specs: fixtureState.specs,
      createdFiles: fixtureState.createdFiles,
      createdDirs: fixtureState.createdDirs,
      tempRoots: fixtureState.tempRoots,
    },
    fixturesCleanup,
    guestTempCleanup,
    runs,
    cells,
    modeCoverage,
    summary: null,
    checks,
    failedChecks,
    sessionErrors,
    coldBasis: I1_STORAGE_RANDOM_COLD_BASIS,
    hotBasis: I1_STORAGE_RANDOM_HOT_BASIS,
    zeroThroughputAudit: zeroAudit,
    sampleInventory,
    gates: plan.gates,
  };
  const summary = buildSummary(report);
  report.summary = {
    counts: summary.counts,
    cells: summary.cells.map((cell) => ({ id: cell.id, status: cell.status, failure: cell.failure, maxSuccess: cell.maxSuccess, measured: cell.measured?.summary ?? null })),
    checks: summary.checks,
    failedChecks: summary.failedChecks,
  };
  for (const [name, text] of Object.entries(logs)) {
    writeText(path.join(logDir, `${name}.log`), text);
  }
  writeJson(path.join(outDir, "fixtures.json"), {
    schema: I1_STORAGE_RANDOM_FIXTURES_SCHEMA,
    generatedAt: finishedAt,
    fixtureSource: fixtureState?.fixtureSource ?? null,
    roots,
    specs: fixtureState?.specs ?? {},
    cleanup: fixturesCleanup,
    guestTempCleanup,
  });
  writeJson(path.join(outDir, "source-state.json"), {
    schema: I1_STORAGE_RANDOM_SOURCE_STATE_SCHEMA,
    generatedAt: finishedAt,
    tool: fileInfo(fileURLToPath(import.meta.url)),
    newRoot: provenance.newRoot,
    oldRoot: provenance.oldRoot,
    fixtures: fixtureState === null ? null : {
      fixtureSource: fixtureState.fixtureSource,
      specs: Object.fromEntries(Object.entries(fixtureState.specs).map(([size, spec]) => [size, {
        sizeMiB: spec.sizeMiB,
        name: spec.name,
        guestPath: spec.guestPath,
        bytes: spec.bytes,
        sha256: spec.sha256,
        source: spec.source,
        generator: spec.generator,
        randomness: spec.randomness,
        targets: spec.targets,
      }])),
    },
    coldBasis: I1_STORAGE_RANDOM_COLD_BASIS,
    hotBasis: I1_STORAGE_RANDOM_HOT_BASIS,
  });
  writeJson(path.join(outDir, "report.json"), report);
  writeJson(path.join(outDir, "summary.json"), summary);
  writeText(path.join(outDir, "notes.md"), buildNotes(report));
  const sums = writeSha256Sums(outDir);
  process.stdout.write(`${JSON.stringify({
    ok: report.ok,
    probeOk: report.probeOk,
    evidenceComplete: report.evidenceComplete,
    error: report.error,
    outDir,
    plan: summary.plan,
    counts: summary.counts,
    failedChecks: report.failedChecks,
    cells: summary.cells.map((cell) => ({
      id: cell.id,
      status: cell.status,
      p50: cell.measured ? cell.measured.p50 : null,
      p95: cell.measured ? cell.measured.p95 : null,
      error: cell.failure ? cell.failure.message : null,
      maxSuccess: cell.maxSuccess,
    })),
    sha256sumsEntries: sums.length,
  }, null, 2)}\n`);
  return report.ok ? 0 : 1;
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  if (options.planOnly) {
    const plan = buildStorageRandomPlan({
      sizes: options.sizes,
      modes: options.modes,
      variants: options.variants,
      first: options.first,
      rounds: options.rounds,
      warmup: options.warmup,
      scored: options.scored,
      profile: options.profile,
      width: options.width,
      height: options.height,
      generatedAt: options.generatedAt,
    });
    fs.mkdirSync(options.out, { recursive: true });
    writeJson(path.join(options.out, "plan.json"), plan);
    process.stdout.write(`${JSON.stringify({
      ok: true,
      outDir: options.out,
      plan: path.join(options.out, "plan.json"),
      variants: plan.variants,
      first: plan.first,
      order: plan.order,
      rounds: plan.rounds,
      warmup: plan.warmup,
      scored: plan.scored,
      runs: plan.runs.length,
      sizesMiB: plan.selection.sizesMiB,
      modes: plan.selection.modes,
      hotCells: plan.hotCells.length,
      coldCells: plan.coldCells.length,
      totalPlannedSamples: plan.totalPlannedSamples,
      totalPlannedVerifications: plan.totalPlannedVerifications,
      hotProfileSatisfied: plan.gates.hotProfileSatisfied,
      coldBasis: plan.bases.cold,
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
