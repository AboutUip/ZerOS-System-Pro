/**
 * Shared pure helpers for the W36 G1/G3 browser hardware-slot harness.
 * Browser/Node safe: Web Crypto for SHA-256, no DOM or Node imports.
 */

export const REPORT_SCHEMA_VERSION = 2;
export const REPORT_TYPE = "g1-g3-hardware-slot-report";
export const ACCEPTANCE_MAX_WIDTH = 2560;
export const ACCEPTANCE_MAX_HEIGHT = 1600;
export const ACCEPTANCE_TARGETS = Object.freeze({
  mixed: Object.freeze({ width: 2560, height: 1440 }),
  max: Object.freeze({ width: 2560, height: 1600 }),
});

export const REQUIRED_COMPUTE_TIMING_KEYS = Object.freeze([
  "uploadMs",
  "submitMs",
  "waitMs",
  "downloadMs",
  "cleanupMs",
  "totalMs",
  "computeNs",
]);

export function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const clamped = Math.min(100, Math.max(0, p));
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((clamped / 100) * sorted.length) - 1));
  return sorted[index] ?? null;
}

export function stats(values) {
  if (!Array.isArray(values) || values.length === 0) {
    return { count: 0, min: null, p50: null, p95: null, p99: null, max: null, mean: null };
  }
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  for (const value of values) {
    sum += value;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  const sorted = values.slice().sort((left, right) => left - right);
  return {
    count: values.length,
    min,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max,
    mean: sum / values.length,
  };
}

export function parseHarnessConfig(search) {
  const params = new URLSearchParams(search ?? "");
  const readInt = (name, fallback, min, max) => {
    const raw = params.get(name);
    if (raw === null || raw.trim() === "") return fallback;
    const value = Number.parseInt(raw, 10);
    if (!Number.isFinite(value)) return fallback;
    return Math.min(max, Math.max(min, value));
  };
  const seconds = readInt("seconds", 60, 1, 900);
  const modeValue = params.get("mode");
  const mode = modeValue === "software" ? "software" : "hardware";
  const warmupFrames = readInt("warmup", 5, 0, 120);
  const resolutionFrames = readInt("resolutionFrames", 12, 2, 240);
  const highRefreshFrames = readInt("highRefreshFrames", 240, 30, 1200);
  return {
    seconds,
    durationMs: seconds * 1000,
    mode,
    warmupFrames,
    resolutionFrames,
    highRefreshFrames,
    label: params.get("label") ?? null,
  };
}

export function toHex32(value) {
  return `0x${(value >>> 0).toString(16).padStart(8, "0")}`;
}

export function dispatchValue(a, b, op) {
  if (op === 0) return (a + b) >>> 0;
  if (op === 1) return (a - b) >>> 0;
  if (op === 2) return Math.imul(a, b) >>> 0;
  return (a ^ b) >>> 0;
}

export function reduceCombine(acc, value, op) {
  if (op === 0) return (acc + value) >>> 0;
  if (op === 1) return Math.min(acc, value) >>> 0;
  if (op === 2) return Math.max(acc, value) >>> 0;
  return (acc ^ value) >>> 0;
}

export function reduceIdentity(op) {
  return op === 1 ? 0xffffffff : 0;
}

export function buildU32Inputs(count) {
  const left = new Uint32Array(count);
  const right = new Uint32Array(count);
  for (let index = 0; index < count; index += 1) {
    left[index] = (Math.imul(index, 2654435761) + 12345) >>> 0;
    right[index] = (Math.imul(index, 40503) + (index & 0xff) + 7) >>> 0;
  }
  return { left, right };
}

export function checksumU32(values) {
  let hash = 2166136261 >>> 0;
  for (let index = 0; index < values.length; index += 1) {
    hash ^= values[index] ?? 0;
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return toHex32(hash);
}

export function expectedDispatchChecksum(left, right, op) {
  let hash = 2166136261 >>> 0;
  for (let index = 0; index < left.length; index += 1) {
    hash ^= dispatchValue(left[index] ?? 0, right[index] ?? 0, op);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return toHex32(hash);
}

export function expectedReduceValue(values, op) {
  let acc = reduceIdentity(op);
  for (let index = 0; index < values.length; index += 1) {
    acc = reduceCombine(acc, values[index] ?? 0, op);
  }
  return acc >>> 0;
}

export function bytesToHex(bytes) {
  let out = "";
  for (let index = 0; index < bytes.length; index += 1) {
    out += (bytes[index] ?? 0).toString(16).padStart(2, "0");
  }
  return out;
}

export async function sha256Hex(input) {
  const subtle = globalThis.crypto?.subtle;
  if (subtle === undefined) {
    throw new Error("Web Crypto SHA-256 is unavailable");
  }
  let bytes;
  if (typeof input === "string") {
    bytes = new TextEncoder().encode(input);
  } else if (input instanceof Uint8Array) {
    bytes = input;
  } else if (ArrayBuffer.isView(input)) {
    bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  } else if (input instanceof ArrayBuffer) {
    bytes = new Uint8Array(input);
  } else {
    bytes = new TextEncoder().encode(JSON.stringify(input));
  }
  const digest = await subtle.digest("SHA-256", bytes);
  return bytesToHex(new Uint8Array(digest));
}

export async function sha256Json(value) {
  return sha256Hex(JSON.stringify(value));
}

export function computeDroppedFrameRatio(intervalsMs, baselineMs) {
  if (!Array.isArray(intervalsMs) || intervalsMs.length === 0 || !(baselineMs > 0)) {
    return { droppedFrames: 0, droppedFrameRatio: 0, sampledFrames: Array.isArray(intervalsMs) ? intervalsMs.length : 0 };
  }
  const threshold = baselineMs * 1.5;
  let droppedFrames = 0;
  for (const interval of intervalsMs) {
    if (!(interval > 0)) continue;
    const missed = Math.max(0, Math.round(interval / baselineMs) - 1);
    if (interval > threshold) droppedFrames += Math.max(1, missed);
  }
  return {
    droppedFrames,
    droppedFrameRatio: droppedFrames / (intervalsMs.length + droppedFrames),
    sampledFrames: intervalsMs.length,
  };
}

function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateG1G3Report(report) {
  const errors = [];
  const requireKeys = (object, keys, prefix) => {
    if (!isObject(object)) {
      errors.push(`${prefix}: expected object`);
      return false;
    }
    for (const key of keys) {
      if (!(key in object)) errors.push(`${prefix}.${key}: missing`);
    }
    return true;
  };
  if (!requireKeys(report, ["schemaVersion", "kind", "reportType", "capturedAt", "status", "environment", "items"], "report")) {
    return errors;
  }
  if (report.schemaVersion !== REPORT_SCHEMA_VERSION) errors.push(`schemaVersion must be ${REPORT_SCHEMA_VERSION}`);
  if (report.reportType !== REPORT_TYPE) errors.push(`reportType must be ${REPORT_TYPE}`);
  if (report.kind !== "hardware" && report.kind !== "software-fallback") {
    errors.push("kind must be hardware or software-fallback");
  }
  if (typeof report.capturedAt !== "string" || Number.isNaN(Date.parse(report.capturedAt))) {
    errors.push("capturedAt must be ISO date-time");
  }
  if (!isObject(report.items)) {
    errors.push("items must be an object");
  } else {
    for (const [name, item] of Object.entries(report.items)) {
      if (!isObject(item) || typeof item.ok !== "boolean") {
        errors.push(`items.${name}: expected {ok:boolean,error:string|null}`);
        continue;
      }
      if (!("error" in item)) errors.push(`items.${name}.error: missing`);
      if (item.ok === false && (typeof item.error !== "string" || item.error.length === 0)) {
        errors.push(`items.${name}: failed item must carry an error string`);
      }
      if (item.ok === true && item.error !== null) {
        errors.push(`items.${name}: ok item must carry error=null`);
      }
    }
  }
  if (report.kind === "hardware") {
    if (requireKeys(report.adapter, ["ok", "error", "isFallbackAdapter", "hardwareAdapter"], "adapter")) {
      if (report.adapter.ok !== true) errors.push("hardware report requires adapter.ok=true");
      if (report.adapter.isFallbackAdapter === true) errors.push("hardware report must not use a fallback adapter");
    }
    if (requireKeys(report.compute, ["ok", "error", "elements", "dispatch", "reduce"], "compute")) {
      if (!Number.isInteger(report.compute.elements) || report.compute.elements < 1048576) {
        errors.push("compute.elements must be >= 1048576");
      }
      for (const key of ["dispatch", "reduce"]) {
        const entry = report.compute[key];
        if (!requireKeys(entry, ["ok", "error", "elements", "checksum", "timings"], `compute.${key}`)) continue;
        if (requireKeys(entry.timings, REQUIRED_COMPUTE_TIMING_KEYS, `compute.${key}.timings`)) {
          for (const timing of REQUIRED_COMPUTE_TIMING_KEYS) {
            const value = entry.timings[timing];
            if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
              errors.push(`compute.${key}.timings.${timing} must be non-negative number`);
            }
          }
        }
      }
    }
    if (requireKeys(report.crossover, ["ok", "error", "profiles"], "crossover")) {
      if (!Array.isArray(report.crossover.profiles) || report.crossover.profiles.length < 4) {
        errors.push("crossover.profiles must contain 4096/65536/1048576/4194304 entries");
      }
    }
    if (requireKeys(report.draw, ["ok", "error", "slice", "atlas", "instances", "resourceFence", "deviceLoss"], "draw")) {
      for (const name of ["slice", "atlas", "instances", "resourceFence", "deviceLoss"]) {
        const item = report.draw[name];
        if (!requireKeys(item, ["ok", "error"], `draw.${name}`)) continue;
      }
    }
    if (requireKeys(report.display, ["ok", "error", "swapchain", "mixed60s", "tripleBuffer2K", "highRefresh120"], "display")) {
      const mixed = report.display.mixed60s;
      if (requireKeys(mixed, ["ok", "error", "width", "height", "durationMs", "frames", "fps", "frameIntervalMs", "submitMs", "droppedFrameRatio", "firstFrameMs", "readbacksBytes", "copiesBytes", "rawSamplesSha256"], "display.mixed60s")) {
        if (mixed.width !== ACCEPTANCE_TARGETS.mixed.width || mixed.height !== ACCEPTANCE_TARGETS.mixed.height) {
          errors.push("display.mixed60s must target 2560x1440");
        }
        if (mixed.readbacksBytes !== 0) errors.push("display.mixed60s steady readbacksBytes must be 0");
        if (mixed.copiesBytes !== 0) errors.push("display.mixed60s steady copiesBytes must be 0");
      }
      const triple = report.display.tripleBuffer2K;
      if (requireKeys(triple, ["ok", "error", "width", "height", "surfaceCount", "surfaceRotation", "fps", "durationMs"], "display.tripleBuffer2K")) {
        if (triple.width !== ACCEPTANCE_TARGETS.mixed.width || triple.height !== ACCEPTANCE_TARGETS.mixed.height) {
          errors.push("display.tripleBuffer2K must target 2560x1440");
        }
        if (triple.surfaceCount !== 3) errors.push("display.tripleBuffer2K.surfaceCount must be 3");
      }
    }
  } else if (report.kind === "software-fallback") {
    if (requireKeys(report.fallback, ["ok", "error", "runSeparate", "gpuDisabled", "basicDrawOk", "computeUnsupportedOk", "displayOk", "inputOk"], "fallback")) {
      if (report.fallback.runSeparate !== true) errors.push("fallback.runSeparate must be true");
    }
  }
  return errors;
}
