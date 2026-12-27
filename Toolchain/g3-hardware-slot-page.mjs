/**
 * Real-browser/WebGPU G1 + G3 2K hardware-slot harness page.
 *
 * Bundled and served by Toolchain/g3-hardware-slot.mjs for a real browser with
 * a WebGPU hardware adapter. Every value saved in the report is measured in
 * the page (no invented timings/checksums, no fallback values claimed as
 * hardware). A separate `?mode=software` / GPU-disabled run emits a
 * `kind: "software-fallback"` report using the CPU reference device and the
 * real input/display/font sessions, never mixed into hardware pass/fail.
 */
import { ZerOS as AccelMod } from "../ZerOS-PRO/Hardware/Gpu/Bootstrap/WebGpuAccel";
import { ZerOS as RuntimeMod } from "../ZerOS-PRO/Hardware/Gpu/Bootstrap/GpuRuntime";
import { ZerOS as FontSessionMod } from "../ZerOS-PRO/Hardware/Gpu/Font/FontSession";
import { ZerOS as FontBytesMod } from "../ZerOS-PRO/Hardware/Gpu/Font/FontBytes";
import { ZerOS as TtfCheckMod } from "../ZerOS-PRO/Hardware/Gpu/Test/TtfCheck";
import { ZerOS as SwapchainMod } from "../ZerOS-PRO/Hardware/Display/Structure/DisplaySwapchain";
import { ZerOS as DisplayProtocolMod } from "../ZerOS-PRO/Hardware/Display/Structure/DisplayProtocol";
import { ZerOS as GpuProtocolMod } from "../ZerOS-PRO/Hardware/Gpu/Structure/GpuProtocol";
import { ZerOS as UiGlyphMod } from "../ZerOS-PRO/Hardware/Gpu/Structure/UiGlyph";
import { ZerOS as InputBridgeMod } from "../ZerOS-PRO/Hardware/Keyboard/Host/InputHostBridge";
import { ZerOS as InputProtocolMod } from "../ZerOS-PRO/Hardware/Keyboard/Structure/InputProtocol";
import {
  ACCEPTANCE_TARGETS,
  REPORT_SCHEMA_VERSION,
  REPORT_TYPE,
  buildU32Inputs,
  checksumU32,
  computeDroppedFrameRatio,
  dispatchValue,
  expectedDispatchChecksum,
  expectedReduceValue,
  parseHarnessConfig,
  sha256Hex,
  sha256Json,
  stats,
  toHex32,
} from "./g1-g3-harness-lib.mjs";

const Accel = AccelMod.Hardware.Gpu;
const Runtime = RuntimeMod.Hardware.Gpu;
const {
  accel,
  accelImmediate,
  resize,
  flushScreen,
  handoffSnapshot,
  snapshot: snapshotAccel,
  viewOrigin,
  accelResourceSnapshot,
  accelProtocolSnapshot,
  accelDeviceSnapshot,
  accelTransferSnapshot,
  setDeviceLimitOverride,
  destroyDevices,
} = Accel;
const { gpuComputeProfile, computeRouteFor, gpuComputeDispatch, gpuComputeReduce } = Runtime;
const { createFontSession } = FontSessionMod.Hardware.Gpu;
const { stageFontBytes } = FontBytesMod.Hardware.Gpu;
const { squareFontBytes, cjkFontBytes } = TtfCheckMod.Hardware.Gpu;
const { DisplaySwapchain, SwapchainSurfaceCount } = SwapchainMod.Hardware.Display;
const { unionDamageRects, Zdp2Status } = DisplayProtocolMod.Hardware.Display;
const {
  createCpuReferenceEndpoint,
  DrawOp,
  Format,
  Status,
  encodeBatch,
  drawCommand,
  packRgba,
} = GpuProtocolMod.Hardware.Gpu.Protocol;
const { UiGlyphRows } = UiGlyphMod.Hardware.Gpu;
const { KeyboardHostQueue } = InputBridgeMod.Hardware.Keyboard;
const { PointerHostQueue } = InputBridgeMod.Hardware.Pointer;
const { Zkp2Action } = InputProtocolMod.Hardware.Keyboard;

const now = () => performance.now();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const raf = () => new Promise((resolve) => requestAnimationFrame(resolve));

const floatBits = (value) => {
  const buffer = new ArrayBuffer(8);
  const view = new DataView(buffer);
  view.setFloat64(0, value, true);
  return view.getBigUint64(0, true);
};
const intBits = (value) => floatBits(value);
const errorText = (error) => (error instanceof Error ? error.message : String(error));

function timed(ms, promise, label) {
  let timer = 0;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true, label }), ms);
  });
  return Promise.race([
    promise.then((value) => ({ timedOut: false, value }), (error) => ({ timedOut: false, error })),
    timeout,
  ]).finally(() => clearTimeout(timer));
}

function collectEnvironment() {
  return {
    userAgent: navigator.userAgent,
    platform: navigator.platform ?? null,
    hardwareConcurrency: navigator.hardwareConcurrency ?? null,
    devicePixelRatio: globalThis.devicePixelRatio ?? null,
    screen: globalThis.screen
      ? { width: globalThis.screen.width, height: globalThis.screen.height, availWidth: globalThis.screen.availWidth, availHeight: globalThis.screen.availHeight }
      : null,
    crossOriginIsolated: globalThis.crossOriginIsolated === true,
    webgpuAvailable: typeof navigator.gpu === "object" && navigator.gpu !== null,
    secureContext: globalThis.isSecureContext === true,
  };
}

const LIMIT_KEYS = [
  "maxTextureDimension1D", "maxTextureDimension2D", "maxTextureDimension3D", "maxTextureArrayLayers",
  "maxBindGroups", "maxBindGroupsPlusVertexBuffers", "maxBindingsPerBindGroup",
  "maxDynamicUniformBuffersPerPipelineLayout", "maxDynamicStorageBuffersPerPipelineLayout",
  "maxSampledTexturesPerShaderStage", "maxSamplersPerShaderStage", "maxStorageBuffersPerShaderStage",
  "maxStorageTexturesPerShaderStage", "maxUniformBuffersPerShaderStage", "maxUniformBufferBindingSize",
  "maxStorageBufferBindingSize", "minUniformBufferOffsetAlignment", "minStorageBufferOffsetAlignment",
  "maxVertexBuffers", "maxBufferSize", "maxVertexAttributes", "maxVertexBufferArrayStride",
  "maxInterStageShaderVariables", "maxColorAttachments", "maxColorAttachmentBytesPerSample",
  "maxComputeWorkgroupStorageSize", "maxComputeInvocationsPerWorkgroup", "maxComputeWorkgroupSizeX",
  "maxComputeWorkgroupSizeY", "maxComputeWorkgroupSizeZ", "maxComputeWorkgroupsPerDimension",
];

function readLimits(source) {
  const out = {};
  if (source === null || typeof source !== "object") return out;
  for (const key of LIMIT_KEYS) {
    const value = source[key];
    if (typeof value === "number") out[key] = value;
  }
  return out;
}

async function probeAdapter() {
  const base = {
    ok: false,
    error: null,
    info: null,
    infoSource: null,
    limits: {},
    features: [],
    isFallbackAdapter: null,
    hardwareAdapter: false,
  };
  const gpu = navigator.gpu;
  if (typeof gpu !== "object" || gpu === null) {
    return { ...base, error: "navigator.gpu is unavailable" };
  }
  try {
    const adapter = await gpu.requestAdapter({ powerPreference: "high-performance" });
    if (adapter === null) {
      return { ...base, error: "requestAdapter returned null" };
    }
    let info = adapter.info ?? null;
    let infoSource = info !== null ? "adapter.info" : null;
    if (info === null && typeof adapter.requestAdapterInfo === "function") {
      try {
        info = await adapter.requestAdapterInfo();
        infoSource = "requestAdapterInfo";
      } catch {
        info = null;
      }
    }
    const infoOut = info === null
      ? { vendor: "", architecture: "", device: "", description: "" }
      : {
        vendor: info.vendor ?? "",
        architecture: info.architecture ?? "",
        device: info.device ?? "",
        description: info.description ?? "",
      };
    const fallbackFromInfo = typeof info?.isFallbackAdapter === "boolean" ? info.isFallbackAdapter : null;
    const fallbackFromAdapter = typeof adapter.isFallbackAdapter === "boolean" ? adapter.isFallbackAdapter : null;
    const isFallbackAdapter = fallbackFromAdapter ?? fallbackFromInfo;
    const joined = `${infoOut.vendor} ${infoOut.architecture} ${infoOut.device} ${infoOut.description}`.toLowerCase();
    const looksSoftware = /swiftshader|llvmpipe|software|basic render|microsoft basic/.test(joined);
    const hardwareAdapter = isFallbackAdapter === true
      ? false
      : (isFallbackAdapter === false ? !looksSoftware : !looksSoftware);
    return {
      ok: true,
      error: null,
      info: infoOut,
      infoSource,
      limits: readLimits(adapter.limits),
      features: typeof adapter.features === "object" && adapter.features !== null ? [...adapter.features] : [],
      isFallbackAdapter,
      hardwareAdapter,
    };
  } catch (error) {
    return { ...base, error: errorText(error) };
  }
}

async function fetchBuildMeta() {
  try {
    const response = await fetch("/meta.json", { cache: "no-store" });
    if (!response.ok) return { available: false, error: `meta HTTP ${String(response.status)}` };
    const meta = await response.json();
    return { available: true, ...meta };
  } catch (error) {
    return { available: false, error: errorText(error) };
  }
}

function jsonText(value, space) {
  return JSON.stringify(value, (_key, item) => {
    if (typeof item !== "bigint") return item;
    const asNumber = Number(item);
    return Number.isSafeInteger(asNumber) ? asNumber : item.toString();
  }, space);
}

function publishReport(report, statusText) {
  globalThis.__G1_G3_HARDWARE_REPORT__ = report;
  globalThis.__G3_HARDWARE_REPORT__ = report;
  const status = document.getElementById("status");
  if (status !== null && typeof statusText === "string") status.textContent = statusText;
  const pre = document.getElementById("report");
  if (pre !== null) pre.textContent = jsonText(report, 2);
}

function setItem(report, name, item) {
  report.items[name] = {
    ok: item.ok === true,
    error: item.ok === true ? null : (item.error ?? "failed"),
  };
  return item;
}

function timingsOut(timings) {
  if (timings === null || timings === undefined) return null;
  return {
    uploadMs: Number(timings.uploadMs),
    submitMs: Number(timings.submitMs),
    waitMs: Number(timings.waitMs),
    downloadMs: Number(timings.downloadMs),
    cleanupMs: Number(timings.cleanupMs),
    totalMs: Number(timings.totalMs),
    computeNs: Number(timings.computeNs),
  };
}

/* -------------------------------------------------------------------------- */
/* Software fallback report (separate; never mixed into hardware pass)         */
/* -------------------------------------------------------------------------- */

function expectOk(result, label) {
  if (result?.ok !== true) {
    throw new Error(`${label}: ${String(result?.code ?? "failed")} ${String(result?.message ?? "")}`.trim());
  }
  return result.value;
}

async function runSoftwareFallback(reason) {
  const result = {
    ok: false,
    error: null,
    runSeparate: true,
    gpuDisabled: reason === "forced-software" || reason === "no-webgpu" || reason === "no-adapter" || reason === "fallback-adapter",
    reason,
    basicDrawOk: false,
    computeUnsupportedOk: false,
    displayOk: false,
    inputOk: false,
    fontOk: false,
    details: {},
  };
  try {
    const device = createCpuReferenceEndpoint();
    const dst = expectOk(device.surface(16n, 16n, Format.Rgba8), "software surface").handle;
    const RED = packRgba(255, 0, 0, 255);
    const BLACK = packRgba(0, 0, 0, 255);
    const submitted = expectOk(device.batch(encodeBatch([
      drawCommand(DrawOp.Clear, dst, BigInt(BLACK)),
      drawCommand(DrawOp.Fill, dst, 2n, 2n, 4n, 4n, BigInt(RED)),
    ])), "software draw batch");
    expectOk(device.wait(submitted.fence), "software wait");
    const pixel = expectOk(device.download(dst, BigInt((2 * 16 + 2) * 4), 4n), "software download").data;
    result.basicDrawOk = pixel[0] === 255 && pixel[1] === 0 && pixel[2] === 0 && pixel[3] === 255;
    if (!result.basicDrawOk) throw new Error(`software draw pixel mismatch: ${Array.from(pixel).join(",")}`);

    const left = expectOk(device.buffer(8n), "left").handle;
    const right = expectOk(device.buffer(8n), "right").handle;
    const out = expectOk(device.buffer(8n), "out").handle;
    expectOk(device.upload(left, 0n, Uint8Array.of(1, 0, 0, 0, 2, 0, 0, 0)), "left upload");
    expectOk(device.upload(right, 0n, Uint8Array.of(3, 0, 0, 0, 4, 0, 0, 0)), "right upload");
    const dispatch = device.batch(encodeBatch([drawCommand(DrawOp.Dispatch, out, left, right, 2n, 0n)]));
    const reduce = device.batch(encodeBatch([drawCommand(DrawOp.Reduce, out, left, 2n, 0n)]));
    result.computeUnsupportedOk = dispatch?.ok === false && dispatch.code === Status.Unsupported
      && reduce?.ok === false && reduce.code === Status.Unsupported;
    result.details.compute = { dispatch: dispatch?.code ?? null, reduce: reduce?.code ?? null };

    const swapchain = new DisplaySwapchain({ outputs: 2 });
    const c1 = swapchain.configure(1, 64, 32);
    const c2 = swapchain.configure(2, 32, 64);
    swapchain.submitForeground(1, "fg-a", [{ x: 0, y: 0, w: 32, h: 32 }]);
    swapchain.submitForeground(1, "fg-b", [{ x: 32, y: 0, w: 32, h: 32 }]);
    const p1 = swapchain.presentNext(1);
    const completed = swapchain.completePresent(1, p1.fence, 1000);
    swapchain.submitForeground(2, "o2", [{ x: 0, y: 0, w: 32, h: 64 }]);
    const p2 = swapchain.presentNext(2);
    swapchain.completePresent(2, p2.fence, 1001);
    result.displayOk = c1.status === Zdp2Status.Ok && c2.status === Zdp2Status.Ok
      && p1.status === Zdp2Status.Ok && completed.feedback.visible === 1
      && p2.status === Zdp2Status.Ok && p1.surfaceIndex === 0 && p2.surfaceIndex === 0
      && p1.surfaceId !== p2.surfaceId && SurfaceCountOk();
    result.details.display = {
      swapchainSurfaceCount: SwapchainSurfaceCount,
      outputs: 2,
      p1: p1.status,
      p2: p2.status,
      feedback: completed.feedback.visible,
    };

    const keyboard = new KeyboardHostQueue();
    const keyPush = keyboard.key(Zkp2Action.KeyDown, 4, 0, 10);
    const textPush = keyboard.textCommit("中文输入", 20);
    const keyRead = keyboard.read(4);
    const pointer = new PointerHostQueue();
    const moved = pointer.moveBatch([
      { x: 10, y: 20, time: 10 },
      { x: 15, y: 24, time: 20 },
      { x: 30, y: 20, time: 30 },
    ]);
    result.inputOk = keyPush.status === 0 && textPush.status === 0 && keyRead.status === 0
      && keyRead.events.length >= 2 && moved.status === 0 && moved.events.length === 1
      && new TextDecoder().decode(keyRead.events[1].text) === "中文输入";
    result.details.input = { keyboardEvents: keyRead.events.length, pointerEvents: moved.events.length };

    const session = createFontSession();
    const font = cjkFontBytes();
    const opened = session.command(40, floatBits(0), floatBits(font.length), floatBits(8), 0n, font);
    const selected = opened.ok ? session.command(41, floatBits(opened.id), floatBits(0), floatBits(0), 0n, null) : { ok: false };
    const scalars = new Uint8Array(8);
    new DataView(scalars.buffer).setUint32(0, 0x4e2d, true);
    new DataView(scalars.buffer).setUint32(4, 0x6587, true);
    const drawn = selected.ok ? session.command(42, floatBits(0), floatBits(2), 0n, 0n, scalars) : { ok: false };
    result.fontOk = opened.ok === true && selected.ok === true && drawn.ok === true && drawn.ink.length === 2;
    result.details.font = { faceId: opened.ok ? opened.id : null, glyphs: drawn.ok ? drawn.ink.length : 0 };

    result.ok = result.basicDrawOk && result.computeUnsupportedOk && result.displayOk && result.inputOk && result.fontOk;
    if (!result.ok) result.error = "one or more software fallback checks failed";
    return result;
  } catch (error) {
    result.error = errorText(error);
    result.ok = false;
    return result;
  }
}

function SurfaceCountOk() {
  return SwapchainSurfaceCount === 3;
}

/* -------------------------------------------------------------------------- */
/* Font atlas + >32MiB face + >4096 scalars + CJK pixels                       */
/* -------------------------------------------------------------------------- */

async function samplePixel(x, y) {
  return accel(48, floatBits(x), floatBits(y), 0n, 0n);
}

async function clearBlack() {
  await accel(3, floatBits(0), floatBits(0), floatBits(0), floatBits(1));
  await accel(5, floatBits(1), 0n, 0n, 0n);
  await accel(6, floatBits(1), floatBits(1), floatBits(1), floatBits(1));
}

function expectedAtlasBit(code, x, y, cellWidth, cellHeight) {
  const index = code - 0x20;
  const sourceCol = Math.min(4, Math.floor(((x + 0.5) / cellWidth) * 5));
  const sourceRow = Math.min(6, Math.floor(((y + 0.5) / cellHeight) * 7));
  const bits = UiGlyphRows[index * 7 + sourceRow] ?? 0;
  return ((bits >> (4 - sourceCol)) & 1) !== 0;
}

async function runFontPath() {
  const result = {
    ok: false,
    error: null,
    faceId: null,
    cjkFaceId: null,
    fontBytes: 0,
    fontDrawScalars: 0,
    submitMs: null,
    atlas: {},
    bigFontPixels: {},
    cjkPixels: {},
  };
  let bigFont = null;
  try {
    /* 5x7 screen glyph atlas path. */
    resize(64, 32);
    await clearBlack();
    const code = 0x41;
    const cellW = 4;
    const cellH = 8;
    let ink = null;
    let blank = null;
    for (let y = 0; y < cellH && (ink === null || blank === null); y += 1) {
      for (let x = 0; x < cellW && (ink === null || blank === null); x += 1) {
        const on = expectedAtlasBit(code, x, y, cellW, cellH);
        if (on && ink === null) ink = [x, y];
        if (!on && blank === null) blank = [x, y];
      }
    }
    await accel(34, floatBits(code), floatBits(0), floatBits(0), floatBits(cellH));
    await flushScreen();
    const inkPixel = ink === null ? null : await samplePixel(ink[0], ink[1]);
    const blankPixel = blank === null ? null : await samplePixel(blank[0], blank[1]);
    result.atlas = {
      code,
      inkSample: ink,
      inkPixel: inkPixel === null ? null : toHex32(inkPixel),
      blankSample: blank,
      blankPixel: blankPixel === null ? null : toHex32(blankPixel),
      pixelOk: inkPixel === 0xffffff && blankPixel === 0x000000,
    };

    /* >32 MiB face and >4096 scalar FontDraw reaching real WebGPU pixels. */
    resize(64, 32);
    await clearBlack();
    const base = squareFontBytes();
    const bigLength = 32 * 1024 * 1024 + 4096;
    bigFont = new Uint8Array(bigLength);
    bigFont.set(base, 0);
    stageFontBytes(bigFont);
    const faceStart = now();
    const face = await accel(40, floatBits(0), floatBits(bigLength), floatBits(8), 0n);
    result.faceId = face;
    await accel(41, floatBits(face), floatBits(0), floatBits(8), 0n);
    const scalarCount = 4097;
    const scalars = new Uint8Array(scalarCount * 4);
    for (let index = 0; index < scalarCount; index += 1) scalars[index * 4] = 0x41;
    stageFontBytes(scalars);
    await accel(42, floatBits(0), floatBits(scalarCount), 0n, 0n);
    await flushScreen();
    result.submitMs = now() - faceStart;
    result.fontBytes = bigLength;
    result.fontDrawScalars = scalarCount;
    const on = await samplePixel(4, 4);
    const off = await samplePixel(16, 16);
    result.bigFontPixels = { on: toHex32(on), off: toHex32(off), ok: on === 0xffffff && off === 0x000000 };
    bigFont = null;

    /* CJK glyphs use the supplied format-12 font mapping, not '?'. */
    resize(64, 32);
    await clearBlack();
    const cjk = cjkFontBytes();
    stageFontBytes(cjk);
    const cjkFace = await accel(40, floatBits(0), floatBits(cjk.length), floatBits(8), 0n);
    result.cjkFaceId = cjkFace;
    await accel(41, floatBits(cjkFace), floatBits(0), floatBits(8), 0n);
    const cjkScalars = new Uint8Array(8);
    new DataView(cjkScalars.buffer).setUint32(0, 0x4e2d, true);
    new DataView(cjkScalars.buffer).setUint32(4, 0x6587, true);
    stageFontBytes(cjkScalars);
    await accel(42, floatBits(0), floatBits(2), 0n, 0n);
    await flushScreen();
    const first = await samplePixel(4, 4);
    const second = await samplePixel(12, 4);
    const beyond = await samplePixel(20, 4);
    result.cjkPixels = {
      first: toHex32(first),
      second: toHex32(second),
      beyond: toHex32(beyond),
      ok: first === 0xffffff && second === 0xffffff && beyond === 0x000000,
    };
    result.ok = face >= 1 && cjkFace >= 1 && result.atlas.pixelOk
      && result.bigFontPixels.ok && result.cjkPixels.ok;
    if (!result.ok) result.error = "font atlas/large face/CJK pixel check failed";
    return result;
  } catch (error) {
    result.error = errorText(error);
    result.ok = false;
    return result;
  } finally {
    bigFont = null;
  }
}

/* -------------------------------------------------------------------------- */
/* Compute 1M dispatch/reduce + real crossover route                           */
/* -------------------------------------------------------------------------- */

async function runCompute() {
  const result = {
    ok: false,
    error: null,
    elements: 1048576,
    requiredMinElements: 1048576,
    timestampQuery: false,
    dispatch: null,
    reduce: null,
    dispatchOps: [],
    reduceOps: [],
  };
  const errors = [];
  try {
    const n = 1048576;
    const { left, right } = buildU32Inputs(n);
    const ops = [0, 1, 2, 3];
    for (const op of ops) {
      const expected = expectedDispatchChecksum(left, right, op);
      const started = now();
      const computed = await Accel.computeDispatch(left, right, op);
      const elapsedMs = now() - started;
      const entry = {
        ok: false,
        error: null,
        op,
        elements: n,
        checksum: null,
        expectedChecksum: expected,
        timings: null,
        fence: null,
        elapsedMs,
      };
      if (computed === null) {
        entry.error = "WebGPU computeDispatch returned null";
        errors.push(entry.error);
      } else {
        const actual = checksumU32(computed.values);
        entry.checksum = actual;
        entry.timings = timingsOut(computed.timings);
        entry.fence = computed.fence.toString();
        entry.ok = actual === expected && computed.values.length === n
          && [0, 1, n >> 1, n - 1].every((index) => computed.values[index] === dispatchValue(left[index], right[index], op));
        if (!entry.ok) {
          entry.error = `dispatch op ${String(op)} checksum/pixel mismatch (${String(actual)} vs ${String(expected)})`;
          errors.push(entry.error);
        }
      }
      result.dispatchOps.push(entry);
      if (op === 0) result.dispatch = entry;
    }
    for (const op of ops) {
      const expected = expectedReduceValue(left, op);
      const started = now();
      const reduced = await Accel.computeReduce(left, op);
      const elapsedMs = now() - started;
      const entry = {
        ok: false,
        error: null,
        op,
        elements: n,
        checksum: toHex32(expected),
        expectedChecksum: toHex32(expected),
        value: null,
        expectedValue: expected,
        timings: null,
        fence: null,
        elapsedMs,
      };
      if (reduced === null) {
        entry.error = "WebGPU computeReduce returned null";
        errors.push(entry.error);
      } else {
        entry.value = reduced.value >>> 0;
        entry.checksum = toHex32(entry.value);
        entry.timings = timingsOut(reduced.timings);
        entry.fence = reduced.fence.toString();
        entry.ok = entry.value === expected;
        if (!entry.ok) {
          entry.error = `reduce op ${String(op)} mismatch ${String(entry.value)} vs ${String(expected)}`;
          errors.push(entry.error);
        }
      }
      result.reduceOps.push(entry);
      if (op === 0) result.reduce = entry;
    }
    const snapshot = accelDeviceSnapshot();
    result.timestampQuery = snapshot.computeTimestampSupport;
    result.computeFence = snapshot.computeFence.toString();
    result.ok = errors.length === 0;
    if (!result.ok) result.error = errors.join("; ");
    return result;
  } catch (error) {
    result.error = errorText(error);
    result.ok = false;
    return result;
  }
}

async function runCrossover() {
  const result = {
    ok: false,
    error: null,
    sizes: [4096, 65536, 1048576, 4194304],
    profiles: [],
    routeVerification: [],
    crossoverElements: null,
    dispatchNote: "gpuComputeProfile compares WebGPU totalMs and reference protocol totalMs (dispatch op 0)",
  };
  try {
    const sizes = result.sizes;
    const rawProfiles = await gpuComputeProfile(sizes);
    result.profiles = rawProfiles.map((profile) => ({
      elements: profile.elements,
      webgpuTotalMs: profile.webgpuTotalMs,
      referenceTotalMs: profile.referenceTotalMs,
      chosen: profile.chosen,
      selectedRoute: computeRouteFor(profile.elements),
    }));
    let firstWebgpuAfterReference = null;
    let sawReference = false;
    for (const profile of result.profiles) {
      if (profile.chosen === "reference") sawReference = true;
      if (profile.chosen === "webgpu" && sawReference && firstWebgpuAfterReference === null) {
        firstWebgpuAfterReference = profile.elements;
      }
    }
    result.crossoverElements = firstWebgpuAfterReference;
    const verifyErrors = [];
    for (const size of [4096, 1048576]) {
      const { left, right } = buildU32Inputs(size);
      const route = computeRouteFor(size);
      const dispatchStart = now();
      const dispatched = await gpuComputeDispatch(left, right, 0);
      const dispatchMs = now() - dispatchStart;
      const expected = expectedDispatchChecksum(left, right, 0);
      const actual = checksumU32(dispatched.values);
      const dispatchOk = dispatched.values.length === size && actual === expected;
      if (!dispatchOk) verifyErrors.push(`route dispatch ${String(size)} checksum mismatch`);
      const reduceStart = now();
      const reduced = await gpuComputeReduce(left, 3);
      const reduceMs = now() - reduceStart;
      const expectedReduced = expectedReduceValue(left, 3);
      const reduceOk = (reduced.value >>> 0) === expectedReduced;
      if (!reduceOk) verifyErrors.push(`route reduce ${String(size)} mismatch`);
      result.routeVerification.push({
        ok: dispatchOk && reduceOk,
        elements: size,
        route,
        dispatch: {
          ok: dispatchOk,
          checksum: actual,
          expectedChecksum: expected,
          elapsedMs: dispatchMs,
          timings: timingsOut(dispatched.timings),
          fence: dispatched.fence.toString(),
        },
        reduce: {
          ok: reduceOk,
          value: reduced.value >>> 0,
          expectedValue: expectedReduced,
          elapsedMs: reduceMs,
          timings: timingsOut(reduced.timings),
          fence: reduced.fence.toString(),
        },
      });
    }
    const profileOk = result.profiles.length === 4
      && result.profiles.every((item) => Number.isFinite(item.referenceTotalMs) && item.referenceTotalMs >= 0
        && (item.webgpuTotalMs === null || (Number.isFinite(item.webgpuTotalMs) && item.webgpuTotalMs >= 0)))
      && result.profiles.every((item) => item.selectedRoute === item.chosen);
    const routeOk = verifyErrors.length === 0 && result.routeVerification.every((item) => item.ok);
    result.ok = profileOk && routeOk;
    if (!result.ok) result.error = verifyErrors.length > 0 ? verifyErrors.join("; ") : "crossover profile incomplete";
    return result;
  } catch (error) {
    result.error = errorText(error);
    result.ok = false;
    return result;
  }
}

/* -------------------------------------------------------------------------- */
/* Draw: slicing, atlas/instances, resource fence, semantics, device.loss     */
/* -------------------------------------------------------------------------- */

function makeQuadBytes(vertices, indices) {
  const bytes = new Uint8Array(vertices.length * 24 + indices.length * 4);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < vertices.length; index += 1) {
    const vertex = vertices[index];
    const at = index * 24;
    view.setFloat32(at, vertex.x, true);
    view.setFloat32(at + 4, vertex.y, true);
    view.setFloat32(at + 8, vertex.z ?? 0, true);
    view.setFloat32(at + 12, vertex.u, true);
    view.setFloat32(at + 16, vertex.v, true);
    bytes[at + 20] = vertex.r ?? 255;
    bytes[at + 21] = vertex.g ?? 255;
    bytes[at + 22] = vertex.b ?? 255;
    bytes[at + 23] = vertex.a ?? 255;
  }
  const base = vertices.length * 24;
  for (let index = 0; index < indices.length; index += 1) {
    view.setUint32(base + index * 4, indices[index], true);
  }
  return bytes;
}

async function runSliceTest() {
  const result = { ok: false, error: null };
  let actualLimit = null;
  let forcedEdge = 64;
  try {
    actualLimit = accelDeviceSnapshot().limits?.maxTextureDimension2D ?? null;
    if (typeof actualLimit !== "number" || actualLimit < 1) {
      throw new Error("no live WebGPU device limit available");
    }
    forcedEdge = Math.min(64, actualLimit);
    setDeviceLimitOverride({ maxTextureDimension2D: forcedEdge });
    resize(forcedEdge, forcedEdge);
    await accel(3, floatBits(0), floatBits(0), floatBits(0), floatBits(1));
    await accel(5, floatBits(1), 0n, 0n, 0n);
    const size = Math.max(128, forcedEdge * 2);
    const texture = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const at = (y * size + x) * 4;
        const top = y < size / 2;
        const left = x < size / 2;
        if (top && left) {
          texture[at] = 255;
        } else if (top && !left) {
          texture[at + 1] = 255;
        } else if (!top && left) {
          texture[at + 2] = 255;
        } else {
          texture[at] = 255;
          texture[at + 1] = 255;
          texture[at + 2] = 255;
        }
        texture[at + 3] = 255;
      }
    }
    stageFontBytes(texture);
    const textureId = await accel(46, floatBits(0), floatBits(size), floatBits(size), floatBits(0));
    const quad = makeQuadBytes([
      { x: 0, y: 0, u: 0, v: 0 },
      { x: forcedEdge, y: 0, u: 1, v: 0 },
      { x: forcedEdge, y: forcedEdge, u: 1, v: 1 },
      { x: 0, y: forcedEdge, u: 0, v: 1 },
    ], [0, 1, 2, 0, 2, 3]);
    stageFontBytes(quad);
    await accel(47, floatBits(0), floatBits(0), floatBits(6 * 1048576 + 4), floatBits(textureId));
    const quarter = Math.floor(forcedEdge / 4);
    const threeQuarter = Math.floor((forcedEdge * 3) / 4);
    const half = Math.floor(forcedEdge / 2);
    const sampleCoordinates = [
      [quarter, quarter, 0xff0000, "top-left"],
      [threeQuarter, quarter, 0x00ff00, "top-right"],
      [quarter, threeQuarter, 0x0000ff, "bottom-left"],
      [threeQuarter, threeQuarter, 0xffffff, "bottom-right"],
      [half - 1, half - 1, 0xff0000, "seam-tl"],
      [half, half - 1, 0x00ff00, "seam-tr"],
      [half - 1, half, 0x0000ff, "seam-bl"],
      [half, half, 0xffffff, "seam-br"],
    ];
    const samples = [];
    for (const [x, y, expectedValue, label] of sampleCoordinates) {
      const actual = await samplePixel(x, y);
      samples.push({ label, x, y, actual: toHex32(actual), expected: toHex32(expectedValue), ok: actual === expectedValue });
    }
    const before = accelResourceSnapshot();
    const solid = new Uint8Array(size * size * 4);
    for (let index = 0; index < solid.length; index += 4) {
      solid[index] = 255;
      solid[index + 1] = 255;
      solid[index + 2] = 0;
      solid[index + 3] = 255;
    }
    stageFontBytes(solid);
    await accel(46, floatBits(0), floatBits(size), floatBits(size), floatBits(textureId));
    stageFontBytes(quad);
    await accel(47, floatBits(0), floatBits(0), floatBits(6 * 1048576 + 4), floatBits(textureId));
    const overwritePixel = await samplePixel(16, 16);
    const immediate = accelResourceSnapshot();
    await raf();
    await sleep(30);
    await raf();
    const drained = accelResourceSnapshot();
    const tilesExpected = Math.ceil(size / forcedEdge) ** 2;
    result.tilesExpected = tilesExpected;
    result.size = size;
    result.effectiveLimit = forcedEdge;
    result.actualLimit = actualLimit;
    result.forcedLimit = true;
    result.textureId = textureId;
    result.samples = samples;
    result.overwritePixel = toHex32(overwritePixel);
    result.textureGenerationBefore = before.textureGeneration;
    result.textureGenerationAfter = immediate.textureGeneration;
    result.drawFenceBefore = before.drawFence.toString();
    result.drawFenceAfter = immediate.drawFence.toString();
    result.retiredTilesPendingImmediate = immediate.retiredTilesPending;
    result.retiredTilesPendingDrained = drained.retiredTilesPending;
    result.submitCountDelta = immediate.submitCount - before.submitCount;
    result.ok = samples.every((item) => item.ok)
      && overwritePixel === 0xffff00
      && immediate.textureGeneration > before.textureGeneration
      && immediate.drawFence > before.drawFence
      && drained.retiredTilesPending === 0;
    if (!result.ok) result.error = "texture slice pixels/generation/fence check failed";
    return result;
  } catch (error) {
    result.error = errorText(error);
    result.ok = false;
    return result;
  } finally {
    setDeviceLimitOverride(null);
  }
}

async function runInstancesTest() {
  const result = { ok: false, error: null };
  try {
    resize(128, 64);
    await clearBlack();
    const bytes = new Uint8Array(3 * 24 + 3 * 4 + 2 * 24);
    const view = new DataView(bytes.buffer);
    const local = [[0, 0], [20, 0], [0, 20]];
    for (let index = 0; index < 3; index += 1) {
      const at = index * 24;
      view.setFloat32(at, local[index][0], true);
      view.setFloat32(at + 4, local[index][1], true);
      view.setFloat32(at + 8, 0, true);
      view.setFloat32(at + 12, 0, true);
      view.setFloat32(at + 16, 0, true);
      bytes[at + 20] = 255;
      bytes[at + 21] = 255;
      bytes[at + 22] = 255;
      bytes[at + 23] = 255;
    }
    const indexAt = 3 * 24;
    for (let index = 0; index < 3; index += 1) view.setUint32(indexAt + index * 4, index, true);
    const instanceAt = indexAt + 12;
    const instances = [
      { x: 4, y: 4, sx: 1, sy: 1, r: 255, g: 0, b: 0, a: 255 },
      { x: 40, y: 4, sx: 1, sy: 1, r: 0, g: 0, b: 255, a: 255 },
    ];
    for (let index = 0; index < instances.length; index += 1) {
      const at = instanceAt + index * 24;
      const item = instances[index];
      view.setFloat32(at, item.x, true);
      view.setFloat32(at + 4, item.y, true);
      view.setFloat32(at + 8, item.sx, true);
      view.setFloat32(at + 12, item.sy, true);
      bytes[at + 16] = item.r;
      bytes[at + 17] = item.g;
      bytes[at + 18] = item.b;
      bytes[at + 19] = item.a;
    }
    stageFontBytes(bytes);
    await accel(49, floatBits(0), floatBits(0), floatBits(1048576 * 3 + 3), floatBits(1048576 * 2 + 0));
    const first = await samplePixel(10, 10);
    const second = await samplePixel(46, 10);
    const between = await samplePixel(28, 10);
    result.instanceCount = 2;
    result.pixels = { first: toHex32(first), second: toHex32(second), between: toHex32(between) };
    result.ok = first === 0xff0000 && second === 0x0000ff && between === 0x000000;
    if (!result.ok) result.error = "instanced pixel check failed";
    return result;
  } catch (error) {
    result.error = errorText(error);
    result.ok = false;
    return result;
  }
}

async function drawLegacyTriangle(z, r, g, b) {
  await accel(6, floatBits(r), floatBits(g), floatBits(b), floatBits(1));
  await accel(10, floatBits(3), 0n, 0n, 0n);
  const verts = [
    [-1, -1, z],
    [3, -1, z],
    [-1, 3, z],
  ];
  for (const [x, y, vz] of verts) {
    await accel(7, floatBits(x), floatBits(y), floatBits(vz), 0n);
  }
  await accel(11, 0n, 0n, 0n, 0n);
}

async function runRasterSemantics() {
  const result = { ok: false, error: null };
  try {
    /* Alpha blending on the real WebGPU screen pipeline. */
    resize(32, 32);
    await clearBlack();
    await accel(6, floatBits(1), floatBits(0), floatBits(0), floatBits(0.5));
    await accel(33, floatBits(0), floatBits(0), floatBits(16), floatBits(16));
    await flushScreen();
    const alphaPixel = await samplePixel(4, 4);
    const alphaR = (alphaPixel >>> 16) & 255;
    const alphaOk = alphaR >= 0x70 && alphaR <= 0x90 && ((alphaPixel >>> 8) & 255) === 0 && (alphaPixel & 255) === 0;

    /* Depth test + occlusion on the real WebGPU legacy pipeline. */
    resize(8, 8);
    await accel(3, floatBits(0), floatBits(0), floatBits(0), floatBits(1));
    await accel(4, floatBits(1), 0n, 0n, 0n);
    await accel(23, floatBits(1), 0n, 0n, 0n);
    await accel(26, floatBits(1), 0n, 0n, 0n);
    await accel(5, floatBits(3), 0n, 0n, 0n);
    await drawLegacyTriangle(-0.5, 0, 1, 0);
    const nearGreen = await samplePixel(4, 4);
    await drawLegacyTriangle(0.5, 1, 0, 0);
    const farRed = await samplePixel(4, 4);
    await drawLegacyTriangle(-0.75, 0, 0, 1);
    const nearerBlue = await samplePixel(4, 4);
    const depthOk = nearGreen === 0x00ff00 && farRed === 0x00ff00 && nearerBlue === 0x0000ff;
    result.alpha = { pixel: toHex32(alphaPixel), ok: alphaOk };
    result.depthOcclusion = {
      nearGreen: toHex32(nearGreen),
      farRedOccluded: toHex32(farRed),
      nearerBlue: toHex32(nearerBlue),
      ok: depthOk,
    };
    result.ok = alphaOk && depthOk;
    if (!result.ok) result.error = "alpha or depth/occlusion pixel check failed";
    return result;
  } catch (error) {
    result.error = errorText(error);
    result.ok = false;
    return result;
  }
}

async function runDeviceLoss() {
  const result = {
    ok: false,
    error: null,
    lostPromiseObserved: false,
    lostObserved: false,
    rebuilt: false,
    generationBefore: null,
    generationAfter: null,
    lostReason: null,
    lostMessage: null,
    recoveredFrameSha256: null,
  };
  try {
    resize(8, 8);
    await clearBlack();
    await accel(6, floatBits(1), floatBits(0), floatBits(0), floatBits(1));
    await accel(33, floatBits(0), floatBits(0), floatBits(8), floatBits(8));
    await flushScreen();
    const beforePixel = await samplePixel(4, 4);
    const before = accelDeviceSnapshot();
    result.generationBefore = before.deviceGeneration;
    const destroyed = await timed(10000, destroyDevices(), "device.lost");
    if (destroyed.timedOut) {
      result.error = "device.lost promise did not resolve within 10 s";
      return result;
    }
    if (destroyed.error !== undefined) {
      result.error = errorText(destroyed.error);
      return result;
    }
    const lostInfo = destroyed.value?.drawLost ?? null;
    result.lostPromiseObserved = lostInfo !== null;
    result.lostReason = lostInfo?.reason ?? null;
    result.lostMessage = lostInfo?.message ?? null;
    const afterDestroy = accelDeviceSnapshot();
    result.lostObserved = afterDestroy.deviceLostCount > before.deviceLostCount
      && afterDestroy.deviceLostPromiseCount > before.deviceLostPromiseCount;
    resize(8, 8);
    await clearBlack();
    await accel(6, floatBits(1), floatBits(0), floatBits(0), floatBits(1));
    await accel(33, floatBits(0), floatBits(0), floatBits(8), floatBits(8));
    await flushScreen();
    const recoveredPixel = await samplePixel(4, 4);
    const after = accelDeviceSnapshot();
    result.generationAfter = after.deviceGeneration;
    const sampleBytes = new Uint8Array(16);
    let cursor = 0;
    for (let y = 2; y <= 6; y += 4) {
      for (let x = 2; x <= 6; x += 4) {
        const value = await samplePixel(x, y);
        sampleBytes[cursor++] = (value >>> 16) & 255;
        sampleBytes[cursor++] = (value >>> 8) & 255;
        sampleBytes[cursor++] = value & 255;
        sampleBytes[cursor++] = 255;
      }
    }
    result.indices = cursor / 4;
    result.beforePixel = toHex32(beforePixel);
    result.recoveredPixel = toHex32(recoveredPixel);
    result.recoveredFrameSha256 = await sha256Hex(sampleBytes);
    result.rebuilt = after.deviceCreateCount > before.deviceCreateCount
      && after.deviceAvailable === true
      && beforePixel === 0xff0000 && recoveredPixel === 0xff0000;
    result.ok = result.lostPromiseObserved && result.lostObserved && result.rebuilt
      && typeof result.recoveredFrameSha256 === "string" && result.recoveredFrameSha256.length === 64;
    if (!result.ok) result.error = "device.lost/rebuild check failed";
    return result;
  } catch (error) {
    result.error = errorText(error);
    result.ok = false;
    return result;
  }
}

/* -------------------------------------------------------------------------- */
/* Display: swapchain protocol + 2K mixed/triple/high-refresh                  */
/* -------------------------------------------------------------------------- */

function runSwapchainProtocol() {
  const result = { ok: false, error: null };
  try {
    let clock = 1000;
    const swapchain = new DisplaySwapchain({ outputs: 2, nowNs: () => clock });
    const c1 = swapchain.configure(1, 2560, 1440);
    const c2 = swapchain.configure(2, 64, 32);
    swapchain.setPeriod(1, 16666667);
    swapchain.submitForeground(1, "fg-a", [{ x: 0, y: 0, w: 1280, h: 1440 }]);
    clock += 10;
    swapchain.submitForeground(1, "fg-b", [{ x: 1280, y: 0, w: 1280, h: 1440 }]);
    const fgFirst = swapchain.presentNext(1);
    const union = fgFirst.damage;
    swapchain.completePresent(1, fgFirst.fence, 2000);
    swapchain.submitBackground(1, "bg-a", [{ x: 20, y: 5, w: 8, h: 8 }]);
    swapchain.submitBackground(1, "bg-b", [{ x: 40, y: 10, w: 8, h: 8 }]);
    swapchain.submitForeground(1, "fg-c", [{ x: 0, y: 16, w: 16, h: 8 }]);
    swapchain.submitForeground(2, "out2-a", [{ x: 0, y: 0, w: 64, h: 32 }]);
    const out2 = swapchain.presentNext(2);
    swapchain.completePresent(2, out2.fence, 2001);
    const fgSecond = swapchain.presentNext(1);
    const sup = swapchain.feedback(fgSecond.ticket);
    const bgSecond = swapchain.presentNext(1);
    const superseded = bgSecond.supersededTicket === fgSecond.ticket;
    const oldFeedback = swapchain.feedback(fgSecond.ticket);
    swapchain.completePresent(1, bgSecond.fence, 3000);
    const latestFeedback = swapchain.feedback(bgSecond.ticket);
    swapchain.submitForeground(1, "fg-d", [{ x: 0, y: 0, w: 2560, h: 1440 }]);
    const fgThird = swapchain.presentNext(1);
    swapchain.completePresent(1, fgThird.fence, 3001);
    const statsOut = swapchain.stats();
    const rotation = [fgFirst.surfaceIndex, fgSecond.surfaceIndex, bgSecond.surfaceIndex, fgThird.surfaceIndex];
    const backgroundUnionOk = bgSecond.frame?.kind === "background"
      && bgSecond.damage.some((rect) => rect.x === 20 && rect.y === 5)
      && bgSecond.damage.some((rect) => rect.x === 40 && rect.y === 10)
      && bgSecond.damage.some((rect) => rect.x === 0 && rect.y === 16);
    result.outputs = 2;
    result.surfaceCount = SwapchainSurfaceCount;
    result.rotation = rotation;
    result.foregroundPriority = fgFirst.frame?.payload === "fg-b" && fgSecond.frame?.kind === "foreground";
    result.damageUnion = union;
    result.backgroundDamageUnion = bgSecond.damage;
    result.backgroundUnionOk = backgroundUnionOk;
    result.independentOutputs = c2.status === Zdp2Status.Ok && out2.surfaceId !== fgFirst.surfaceId
      && out2.surfaceId.startsWith("out2-") && fgFirst.surfaceId.startsWith("out1-");
    result.oldFrameDiscardFeedback = {
      supersededTicket: superseded,
      oldVisible: oldFeedback.visible,
      latestVisible: latestFeedback.visible,
      supVisible: sup.visible,
    };
    result.stats = statsOut;
    result.surfaceIds = swapchain.surfaces(1).map((surface) => surface.id);
    result.ok = c1.status === Zdp2Status.Ok && c2.status === Zdp2Status.Ok
      && SwapchainSurfaceCount === 3
      && rotation[0] === 0 && rotation[1] === 1 && rotation[2] === 2 && rotation[3] === 0
      && union.some((rect) => rect.w === 2560 && rect.h === 1440)
      && result.foregroundPriority && backgroundUnionOk && result.independentOutputs
      && superseded && oldFeedback.visible === 0 && latestFeedback.visible === 1
      && statsOut.supersededTickets >= 1 && statsOut.discardedQueuedFrames >= 2
      && new Set(result.surfaceIds).size === 3;
    if (!result.ok) result.error = "swapchain protocol check failed";
    return result;
  } catch (error) {
    result.error = errorText(error);
    result.ok = false;
    return result;
  }
}

function heldOp(op, a, b, c, d) {
  const value = accelImmediate(op, a, b, c, d);
  if (value === null) {
    throw new Error(`op ${String(op)} is not an immediate screen-list command`);
  }
  return value;
}

async function measureIdleCadence(frames) {
  const intervals = [];
  let last = null;
  for (let index = 0; index < frames; index += 1) {
    const ts = await raf();
    if (last !== null) intervals.push(ts - last);
    last = ts;
  }
  const summary = stats(intervals);
  const baselineMs = summary.p50 ?? null;
  return {
    intervals,
    stats: summary,
    baselineMs,
    detectedHz: baselineMs !== null && baselineMs > 0 ? 1000 / baselineMs : null,
    frames: intervals.length,
  };
}

function makeStageContext() {
  const canvas = document.getElementById("stage");
  if (canvas === null) {
    throw new Error("stage canvas is missing");
  }
  const ctx = canvas.getContext("2d", { alpha: false });
  if (ctx === null) {
    throw new Error("stage canvas 2D context unavailable");
  }
  return { canvas, ctx };
}

function drawPartialScene(width, height, frameIndex, state) {
  const winW = 560;
  const winH = 360;
  const margin = 80;
  const rangeX = Math.max(1, width - winW - margin * 2);
  const rangeY = Math.max(1, height - winH - margin * 2);
  const nx = margin + Math.round((Math.sin(frameIndex * 0.017) * 0.5 + 0.5) * rangeX);
  const ny = margin + Math.round((Math.cos(frameIndex * 0.013) * 0.5 + 0.5) * rangeY);
  const prev = state.window;
  const bgR = 0.07;
  const bgG = 0.09;
  const bgB = 0.12;
  const damage = [];
  if (prev !== null) {
    heldOp(6, floatBits(bgR), floatBits(bgG), floatBits(bgB), floatBits(1));
    heldOp(33, floatBits(prev.x - 2), floatBits(prev.y - 2), floatBits(prev.w + 4), floatBits(prev.h + 4));
    damage.push({ x: prev.x - 2, y: prev.y - 2, w: prev.w + 4, h: prev.h + 4 });
  }
  heldOp(6, floatBits(0.12), floatBits(0.16), floatBits(0.22), floatBits(1));
  heldOp(33, floatBits(nx), floatBits(ny), floatBits(winW), floatBits(winH));
  heldOp(6, floatBits(0.22), floatBits(0.32), floatBits(0.46), floatBits(1));
  heldOp(33, floatBits(nx), floatBits(ny), floatBits(winW), floatBits(36));
  heldOp(6, floatBits(0.92), floatBits(0.95), floatBits(1), floatBits(1));
  heldOp(34, floatBits(65 + (frameIndex % 26)), floatBits(nx + 12), floatBits(ny + 8), floatBits(16));
  for (let line = 0; line < 8; line += 1) {
    const lineY = ny + 52 + ((line * 34 + state.scroll) % (winH - 96));
    const glyphCount = 36;
    for (let column = 0; column < glyphCount; column += 1) {
      const code = 0x21 + ((line * 7 + column + Math.floor(state.scroll / 8)) % 0x5d);
      heldOp(34, floatBits(code), floatBits(nx + 16 + column * 9), floatBits(lineY), floatBits(12));
    }
  }
  heldOp(6, floatBits(0.3), floatBits(0.4), floatBits(0.55), floatBits(1));
  heldOp(33, floatBits(nx + winW - 18), floatBits(ny + 48), floatBits(6), floatBits(winH - 64));
  heldOp(6, floatBits(0.9), floatBits(0.65), floatBits(0.2), floatBits(1));
  const barY = ny + 48 + Math.round(((state.scroll % 240) / 240) * (winH - 84));
  heldOp(33, floatBits(nx + winW - 18), floatBits(barY), floatBits(6), floatBits(24));
  if (prev === null) {
    damage.push({ x: 0, y: 0, w: width, h: height });
  }
  damage.push({ x: nx, y: ny, w: winW, h: winH });
  state.window = { x: nx, y: ny, w: winW, h: winH };
  state.scroll += 7;
  const clamped = damage.map((rect) => {
    const x0 = Math.max(0, Math.min(width, Math.floor(rect.x)));
    const y0 = Math.max(0, Math.min(height, Math.floor(rect.y)));
    const x1 = Math.max(x0, Math.min(width, Math.ceil(rect.x + rect.w)));
    const y1 = Math.max(y0, Math.min(height, Math.ceil(rect.y + rect.h)));
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }).filter((rect) => rect.w > 0 && rect.h > 0);
  return unionDamageRects(clamped);
}

async function runDisplay(config, report) {
  const result = {
    ok: false,
    error: null,
    swapchain: null,
    resolution2K: null,
    resolution2KMax: null,
    resolutionChange: null,
    mixed60s: null,
    tripleBuffer2K: null,
    highRefresh120: null,
  };
  const errors = [];
  try {
    result.swapchain = runSwapchainProtocol();
    if (!result.swapchain.ok) errors.push(`swapchain: ${result.swapchain.error ?? "failed"}`);

    /* Short 2K and max 2K (2560x1600) resolution probes. */
    for (const [label, width, height] of [
      ["resolution2K", ACCEPTANCE_TARGETS.mixed.width, ACCEPTANCE_TARGETS.mixed.height],
      ["resolution2KMax", ACCEPTANCE_TARGETS.max.width, ACCEPTANCE_TARGETS.max.height],
    ]) {
      const probe = { ok: false, error: null, width, height, colorBytes: width * height * 4, frames: 0, submitCountDelta: 0, bitmapWidth: null, bitmapHeight: null };
      try {
        const before = accelTransferSnapshot();
        const resBefore = accelResourceSnapshot();
        resize(width, height);
        const started = now();
        await accel(3, floatBits(0.05), floatBits(0.08), floatBits(0.12), floatBits(1));
        await accel(5, floatBits(1), 0n, 0n, 0n);
        await accel(6, floatBits(0.9), floatBits(0.5), floatBits(0.1), floatBits(1));
        await accel(33, floatBits(40), floatBits(40), floatBits(width - 80), floatBits(120));
        await accel(34, floatBits(65), floatBits(64), floatBits(56), floatBits(32));
        const bitmap = await snapshotAccel();
        probe.submitMs = now() - started;
        probe.frames = 1;
        probe.submitCountDelta = accelResourceSnapshot().submitCount - resBefore.submitCount;
        const transfer = accelTransferSnapshot();
        probe.readbackOpsDelta = transfer.readbackOps - before.readbackOps;
        probe.presentSnapshotsDelta = transfer.presentSnapshots - before.presentSnapshots;
        if (bitmap !== null) {
          probe.bitmapWidth = bitmap.width;
          probe.bitmapHeight = bitmap.height;
          if (typeof bitmap.close === "function") bitmap.close();
        }
        probe.ok = probe.submitCountDelta > 0 && probe.bitmapWidth !== null && probe.bitmapWidth <= width && probe.bitmapHeight <= height;
        if (!probe.ok) probe.error = "2K probe did not submit or produce a bitmap";
      } catch (error) {
        probe.error = errorText(error);
      }
      result[label] = probe;
      if (!probe.ok) errors.push(`${label}: ${probe.error ?? "failed"}`);
    }

    /* Resolution changes with real GPU redraws and epoch/surface reset. */
    {
      const change = { ok: false, error: null, steps: [] };
      try {
        for (const [width, height] of [[640, 480], [1920, 1080], [2560, 1440]]) {
          resize(width, height);
          await accel(3, floatBits(0.1), floatBits(0.1), floatBits(0.1), floatBits(1));
          await accel(5, floatBits(1), 0n, 0n, 0n);
          await accel(6, floatBits(0.8), floatBits(0.2), floatBits(0.2), floatBits(1));
          await accel(33, floatBits(0), floatBits(0), floatBits(width), floatBits(height));
          await flushScreen();
          const pixel = await samplePixel(Math.floor(width / 2), Math.floor(height / 2));
          change.steps.push({ width, height, pixel: toHex32(pixel), ok: pixel === 0xcc3333 });
        }
        change.ok = change.steps.every((item) => item.ok);
        if (!change.ok) change.error = "resolution change pixel mismatch";
      } catch (error) {
        change.error = errorText(error);
      }
      result.resolutionChange = change;
      if (!change.ok) errors.push(`resolutionChange: ${change.error ?? "failed"}`);
    }

    /* High refresh cadence measured from real rAF callbacks. */
    const idle = await measureIdleCadence(config.highRefreshFrames);
    const detectedHz = idle.detectedHz;
    const highRefresh = {
      ok: false,
      error: null,
      frames: idle.frames,
      frameIntervalMs: idle.stats,
      detectedHz,
      measuredHz: detectedHz,
      highRefreshAvailable: detectedHz !== null && detectedHz >= 100,
      meets120: detectedHz !== null && detectedHz >= 110,
      note: "rAF cadence in foreground window; a 120 Hz panel reports ~120 Hz here",
    };
    if (detectedHz === null || detectedHz < 30) {
      highRefresh.error = "rAF cadence below 30 Hz; keep the page foregrounded and visible";
    } else {
      highRefresh.ok = true;
    }
    result.highRefresh120 = highRefresh;
    if (!highRefresh.ok) errors.push(`highRefresh120: ${highRefresh.error ?? "failed"}`);

    /* 2K mixed scroll/input/window + 3-surface triple-buffer loop. */
    const mixed = {
      ok: false,
      error: null,
      width: ACCEPTANCE_TARGETS.mixed.width,
      height: ACCEPTANCE_TARGETS.mixed.height,
      durationMs: config.durationMs,
      elapsedMs: 0,
      frames: 0,
      fps: null,
      frameIntervalMs: stats([]),
      submitMs: stats([]),
      waitMs: stats([]),
      presentMs: stats([]),
      droppedFrames: 0,
      droppedFrameRatio: 0,
      baselineIntervalMs: idle.baselineMs,
      baselineHz: detectedHz,
      firstFrameMs: null,
      readbacksBytes: 0,
      copiesBytes: 0,
      submitCountDelta: 0,
      presentSnapshotsDelta: 0,
      scrollTicks: 0,
      windowChanges: 0,
      inputEvents: 0,
      rawSamplesSha256: null,
      errors: [],
    };
    const triple = {
      ok: false,
      error: null,
      width: ACCEPTANCE_TARGETS.mixed.width,
      height: ACCEPTANCE_TARGETS.mixed.height,
      durationMs: config.durationMs,
      surfaceCount: SwapchainSurfaceCount,
      surfaceIds: [],
      surfaceRotation: [],
      rotationOk: false,
      frames: 0,
      fps: null,
      presentedFrames: 0,
      feedbackVisible: 0,
      minFpsTarget: 30,
    };
    try {
      if (accelDeviceSnapshot().limits === null || accelDeviceSnapshot().limits.maxTextureDimension2D < ACCEPTANCE_TARGETS.mixed.width
        || accelDeviceSnapshot().limits.maxTextureDimension2D < ACCEPTANCE_TARGETS.mixed.height) {
        const maxDim = accelDeviceSnapshot().limits?.maxTextureDimension2D ?? 0;
        throw new Error(`device maxTextureDimension2D ${String(maxDim)} cannot hold 2K 2560x1440 target`);
      }
      const { canvas, ctx } = makeStageContext();
      canvas.width = ACCEPTANCE_TARGETS.mixed.width;
      canvas.height = ACCEPTANCE_TARGETS.mixed.height;
      const swapchain = new DisplaySwapchain({ outputs: 1 });
      const configured = swapchain.configure(1, ACCEPTANCE_TARGETS.mixed.width, ACCEPTANCE_TARGETS.mixed.height);
      if (configured.status !== Zdp2Status.Ok) throw new Error("DisplaySwapchain rejected 2K configure");
      const keyboard = new KeyboardHostQueue();
      const pointer = new PointerHostQueue();
      let syntheticDomEvents = 0;
      const domListener = () => { syntheticDomEvents += 1; };
      window.addEventListener("keydown", domListener, { passive: true });
      window.addEventListener("pointermove", domListener, { passive: true });
      resize(ACCEPTANCE_TARGETS.mixed.width, ACCEPTANCE_TARGETS.mixed.height);
      const scene = { window: null, scroll: 0 };
      const protocolBefore = accelProtocolSnapshot();
      const transferBefore = accelTransferSnapshot();
      const resourceBefore = accelResourceSnapshot();
      const frameIntervals = [];
      const submitSamples = [];
      const waitSamples = [];
      const presentSamples = [];
      const start = now();
      let lastRafTs = null;
      let firstFrameMs = null;
      let frameIndex = 0;
      let presentedFrames = 0;
      let feedbackVisible = 0;
      let lastWindowChange = start;
      let lastInput = start;
      const loopDeadline = start + config.durationMs;
      while (now() < loopDeadline) {
        const rafTs = await raf();
        const frameStart = now();
        if (lastRafTs !== null) frameIntervals.push(rafTs - lastRafTs);
        lastRafTs = rafTs;
        try {
          if (frameIndex === 0) {
            await accel(3, floatBits(0.07), floatBits(0.09), floatBits(0.12), floatBits(1));
            await accel(5, floatBits(1), 0n, 0n, 0n);
          }
          const damage = drawPartialScene(ACCEPTANCE_TARGETS.mixed.width, ACCEPTANCE_TARGETS.mixed.height, frameIndex, scene);
          mixed.scrollTicks += 1;
          if (now() - lastWindowChange >= 5000) {
            canvas.style.width = frameIndex % 10 === 0 ? "100%" : "92%";
            canvas.style.maxHeight = frameIndex % 10 === 0 ? "94vh" : "84vh";
            mixed.windowChanges += 1;
            lastWindowChange = now();
          }
          if (now() - lastInput >= 1000) {
            const stamp = Math.floor(now() * 1000);
            keyboard.key(Zkp2Action.KeyDown, 0x41, 0, stamp);
            keyboard.textCommit("a", stamp + 1);
            const read = keyboard.read(16);
            if (read.status === 0) mixed.inputEvents += read.events.length;
            pointer.moveBatch([
              { x: (frameIndex * 13) % ACCEPTANCE_TARGETS.mixed.width, y: (frameIndex * 7) % ACCEPTANCE_TARGETS.mixed.height, time: stamp },
              { x: ((frameIndex + 1) * 13) % ACCEPTANCE_TARGETS.mixed.width, y: ((frameIndex + 1) * 7) % ACCEPTANCE_TARGETS.mixed.height, time: stamp + 4 },
            ]);
            const pointerRead = pointer.read(8);
            if (pointerRead.status === 0) mixed.inputEvents += pointerRead.events.length;
            if (typeof KeyboardEvent === "function") window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
            if (typeof PointerEvent === "function") window.dispatchEvent(new PointerEvent("pointermove", { clientX: 10, clientY: 10 }));
            lastInput = now();
          }
          swapchain.submitForeground(1, frameIndex, damage);
          const presented = swapchain.presentNext(1);
          if (presented.status !== Zdp2Status.Ok) throw new Error(`swapchain present failed: ${String(presented.status)}`);
          if (triple.surfaceRotation.length < 8) triple.surfaceRotation.push(presented.surfaceIndex);
          const submitStart = now();
          const handoff = handoffSnapshot();
          await handoff.accepted;
          const submitMs = now() - submitStart;
          submitSamples.push(submitMs);
          const waitStart = now();
          const bitmap = await handoff.picture;
          waitSamples.push(now() - waitStart);
          if (bitmap === null) throw new Error("handoffSnapshot returned null bitmap for 2K frame");
          const presentStart = now();
          const origin = viewOrigin();
          ctx.drawImage(bitmap, origin.x, origin.y);
          if (typeof bitmap.close === "function") bitmap.close();
          presentSamples.push(now() - presentStart);
          const completed = swapchain.completePresent(1, presented.fence, Math.round(now() * 1e6));
          if (completed.status === Zdp2Status.Ok) {
            presentedFrames += 1;
            feedbackVisible = completed.feedback.visible;
          }
          const frameEnd = now();
          if (firstFrameMs === null) firstFrameMs = frameEnd - start;
          frameIndex += 1;
        } catch (error) {
          mixed.errors.push({ frame: frameIndex, message: errorText(error) });
          break;
        }
      }
      window.removeEventListener("keydown", domListener);
      window.removeEventListener("pointermove", domListener);
      const elapsedMs = now() - start;
      const protocolAfter = accelProtocolSnapshot();
      const transferAfter = accelTransferSnapshot();
      const resourceAfter = accelResourceSnapshot();
      const readbacksBytes = (transferAfter.readbackBytes - transferBefore.readbackBytes)
        + Number(protocolAfter.usage.readbacksBytes - protocolBefore.usage.readbacksBytes);
      const copiesBytes = Number(protocolAfter.usage.copiesBytes - protocolBefore.usage.copiesBytes);
      const submitCountDelta = resourceAfter.submitCount - resourceBefore.submitCount;
      const presentSnapshotsDelta = transferAfter.presentSnapshots - transferBefore.presentSnapshots;
      /* The acceptance workload is defined at a 60 Hz foreground target.  On a
         high-refresh panel report the panel-baseline ratio separately, but the
         primary droppedFrameRatio is measured against the 60 Hz target. */
      const targetIntervalMs = 1000 / 60;
      const dropped = computeDroppedFrameRatio(frameIntervals, targetIntervalMs);
      const displayBaselineDropped = computeDroppedFrameRatio(frameIntervals, idle.baselineMs ?? targetIntervalMs);
      const raw = { frameIntervalsMs: frameIntervals, submitMs: submitSamples, waitMs: waitSamples, presentMs: presentSamples };
      const rawSamplesSha256 = await sha256Json(raw);
      mixed.elapsedMs = elapsedMs;
      mixed.frames = frameIndex;
      mixed.fps = elapsedMs > 0 ? (frameIndex * 1000) / elapsedMs : null;
      mixed.frameIntervalMs = stats(frameIntervals);
      mixed.submitMs = stats(submitSamples);
      mixed.waitMs = stats(waitSamples);
      mixed.presentMs = stats(presentSamples);
      mixed.targetHz = 60;
      mixed.targetIntervalMs = targetIntervalMs;
      mixed.droppedFrames = dropped.droppedFrames;
      mixed.droppedFrameRatio = dropped.droppedFrameRatio;
      mixed.displayBaselineDroppedFrames = displayBaselineDropped.droppedFrames;
      mixed.displayBaselineDroppedFrameRatio = displayBaselineDropped.droppedFrameRatio;
      mixed.firstFrameMs = firstFrameMs;
      mixed.readbacksBytes = readbacksBytes;
      mixed.copiesBytes = copiesBytes;
      mixed.submitCountDelta = submitCountDelta;
      mixed.presentSnapshotsDelta = presentSnapshotsDelta;
      mixed.syntheticDomEvents = syntheticDomEvents;
      mixed.rawSamples = raw;
      mixed.rawSamplesSha256 = rawSamplesSha256;
      mixed.errors = mixed.errors;
      mixed.ok = mixed.errors.length === 0
        && elapsedMs >= Math.max(1, config.durationMs - 250)
        && frameIndex > 0
        && readbacksBytes === 0
        && copiesBytes === 0
        && submitCountDelta > 0
        && presentSnapshotsDelta === frameIndex
        && (mixed.frameIntervalMs?.p95 ?? Infinity) <= 20
        && mixed.droppedFrameRatio < 0.01
        && firstFrameMs !== null && firstFrameMs < 1000;
      if (!mixed.ok) {
        mixed.error = mixed.errors.length > 0
          ? mixed.errors[0].message
          : (readbacksBytes !== 0 || copiesBytes !== 0 ? "steady loop performed unexpected readback/copy"
            : ((mixed.frameIntervalMs?.p95 ?? Infinity) > 20 ? `2K p95 ${String(mixed.frameIntervalMs?.p95)} ms above 20 ms`
              : (mixed.droppedFrameRatio >= 0.01 ? `2K dropped frame ratio ${String(mixed.droppedFrameRatio)} >= 1%`
                : (firstFrameMs === null || firstFrameMs >= 1000 ? "first frame at or above 1 s" : "mixed loop incomplete"))));
      }
      triple.surfaceIds = swapchain.surfaces(1).map((surface) => surface.id);
      triple.frames = frameIndex;
      triple.fps = mixed.fps;
      triple.presentedFrames = presentedFrames;
      triple.feedbackVisible = feedbackVisible;
      triple.rotationOk = triple.surfaceRotation.length >= 6
        && triple.surfaceRotation.slice(0, 6).join(",") === "0,1,2,0,1,2"
        && triple.surfaceIds.length === 3 && new Set(triple.surfaceIds).size === 3;
      triple.ok = triple.rotationOk && frameIndex > 0 && typeof triple.fps === "number" && triple.fps >= triple.minFpsTarget
        && mixed.errors.length === 0 && elapsedMs >= Math.max(1, config.durationMs - 250);
      if (!triple.ok) {
        triple.error = !triple.rotationOk ? "three-surface rotation check failed"
          : (mixed.errors.length > 0 ? mixed.errors[0].message : `2K triple-buffer fps ${String(triple.fps)} below 30 or duration incomplete`);
      }
    } catch (error) {
      mixed.error = errorText(error);
      triple.error = errorText(error);
    }
    result.mixed60s = mixed;
    result.tripleBuffer2K = triple;
    if (!mixed.ok) errors.push(`mixed60s: ${mixed.error ?? "failed"}`);
    if (!triple.ok) errors.push(`tripleBuffer2K: ${triple.error ?? "failed"}`);
    result.ok = errors.length === 0
      && result.swapchain.ok && result.resolution2K.ok && result.resolution2KMax.ok
      && result.resolutionChange.ok && result.mixed60s.ok && result.tripleBuffer2K.ok
      && result.highRefresh120.ok;
    if (!result.ok) result.error = errors.join("; ") || result.mixed60s.error || "display check failed";
    return result;
  } catch (error) {
    result.error = errorText(error);
    result.ok = false;
    return result;
  }
}

/* -------------------------------------------------------------------------- */
/* Report orchestration + extraction                                           */
/* -------------------------------------------------------------------------- */

async function postReport(report) {
  try {
    const response = await fetch("/__report", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: jsonText(report),
    });
    const payload = await response.json();
    if (!response.ok || payload?.ok !== true) {
      return { ok: false, error: payload?.error ?? `HTTP ${String(response.status)}`, path: null };
    }
    return { ok: true, error: null, path: payload.path ?? null };
  } catch (error) {
    return { ok: false, error: errorText(error), path: null };
  }
}

function installExtraction(report) {
  const download = document.getElementById("download");
  if (download !== null) {
    download.onclick = () => {
      const blob = new Blob([jsonText(globalThis.__G1_G3_HARDWARE_REPORT__, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `g1-g3-${report.kind}-${Date.now()}.json`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    };
  }
  const copy = document.getElementById("copy");
  if (copy !== null) {
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(jsonText(globalThis.__G1_G3_HARDWARE_REPORT__, 2));
        copy.textContent = "Copied";
      } catch (error) {
        copy.textContent = `Copy failed: ${errorText(error)}`;
      }
    };
  }
}

let running = false;

async function runAll() {
  if (running) {
    return globalThis.__G1_G3_HARDWARE_REPORT__;
  }
  running = true;
  const config = parseHarnessConfig(globalThis.location?.search ?? "");
  const report = {
    schemaVersion: REPORT_SCHEMA_VERSION,
    reportType: REPORT_TYPE,
    kind: config.mode === "software" ? "software-fallback" : "hardware",
    capturedAt: new Date().toISOString(),
    completedAt: null,
    status: "running",
    ok: false,
    error: null,
    acceptanceMaxResolution: { width: 2560, height: 1600 },
    config,
    build: null,
    environment: collectEnvironment(),
    adapter: null,
    compute: null,
    crossover: null,
    draw: null,
    display: null,
    fallback: null,
    items: {},
    raw: {},
    extraction: null,
  };
  globalThis.__G1_G3_HARDWARE_REPORT__ = report;
  globalThis.__G3_HARDWARE_REPORT__ = report;
  const setStatus = (text) => {
    const status = document.getElementById("status");
    if (status !== null) status.textContent = text;
  };
  try {
    report.build = await fetchBuildMeta();
    setStatus("probing WebGPU adapter...");
    report.adapter = await probeAdapter();
    publishReport(report);

    const forceSoftware = config.mode === "software";
    const noHardware = !report.adapter.ok || report.adapter.hardwareAdapter !== true;
    if (forceSoftware || noHardware) {
      const reason = forceSoftware ? "forced-software"
        : (!report.environment.webgpuAvailable ? "no-webgpu"
          : (!report.adapter.ok ? "no-adapter" : "fallback-adapter"));
      report.kind = "software-fallback";
      setStatus(`running software fallback (${reason})...`);
      const fallback = await runSoftwareFallback(reason);
      report.fallback = fallback;
      report.items.softwareFallback = { ok: fallback.ok, error: fallback.ok ? null : fallback.error };
      report.ok = fallback.ok;
      report.status = fallback.ok ? "measured-software-fallback" : "failed-software-fallback";
      report.completedAt = new Date().toISOString();
      report.extraction = {
        globalKeys: ["__G1_G3_HARDWARE_REPORT__", "__G3_HARDWARE_REPORT__"],
        serverEndpoint: "/__report",
        downloadButton: true,
      };
      const posted = await postReport(report);
      report.extraction.serverSaved = posted.ok;
      report.extraction.savedPath = posted.path;
      report.extraction.serverError = posted.error;
      publishReport(report, `done: ${report.status}`);
      installExtraction(report);
      running = false;
      return report;
    }

    setStatus("running font atlas / >32MiB / >4096 glyph tests...");
    const fonts = await runFontPath();
    report.fonts = setItem(report, "fonts", fonts);
    publishReport(report, "running 1M compute + crossover...");

    const compute = await runCompute();
    report.compute = setItem(report, "compute", compute);
    publishReport(report, "running crossover profile...");

    const crossover = await runCrossover();
    report.crossover = setItem(report, "crossover", crossover);
    publishReport(report, "running draw slice / instance / raster / device.loss tests...");

    const draw = {
      ok: false,
      error: null,
      slice: null,
      atlas: null,
      instances: null,
      rasterSemantics: null,
      resourceFence: null,
      deviceLoss: null,
    };
    const slice = await runSliceTest();
    draw.slice = setItem(report, "draw.slice", slice);
    const instances = await runInstancesTest();
    draw.instances = setItem(report, "draw.instances", instances);
    const semantics = await runRasterSemantics();
    draw.rasterSemantics = setItem(report, "draw.rasterSemantics", semantics);
    draw.atlas = setItem(report, "draw.atlas", {
      ok: fonts.ok,
      error: fonts.ok ? null : fonts.error,
      fontBytes: fonts.fontBytes,
      fontDrawScalars: fonts.fontDrawScalars,
      faceId: fonts.faceId,
      cjkFaceId: fonts.cjkFaceId,
      atlas: fonts.atlas,
      bigFontPixels: fonts.bigFontPixels,
      cjkPixels: fonts.cjkPixels,
      submitMs: fonts.submitMs,
    });
    const resourceFence = {
      ok: slice.ok && slice.textureGenerationAfter > slice.textureGenerationBefore
        && slice.drawFenceAfter !== slice.drawFenceBefore
        && slice.retiredTilesPendingDrained === 0,
      error: null,
      textureGeneration: slice.textureGenerationAfter ?? null,
      textureGenerationBefore: slice.textureGenerationBefore ?? null,
      drawFence: slice.drawFenceAfter ?? null,
      drawFenceBefore: slice.drawFenceBefore ?? null,
      retiredTilesPendingImmediate: slice.retiredTilesPendingImmediate ?? null,
      retiredTilesPendingDrained: slice.retiredTilesPendingDrained ?? null,
      submitCountDelta: slice.submitCountDelta ?? 0,
      retiredDestroyedAfterFence: slice.retiredTilesPendingDrained === 0,
    };
    if (!resourceFence.ok) resourceFence.error = "texture generation/fence/deferred destroy check failed";
    draw.resourceFence = setItem(report, "draw.resourceFence", resourceFence);
    const deviceLoss = await runDeviceLoss();
    draw.deviceLoss = setItem(report, "draw.deviceLoss", deviceLoss);
    draw.ok = slice.ok && instances.ok && semantics.ok && fonts.ok && resourceFence.ok && deviceLoss.ok;
    if (!draw.ok) {
      const failed = Object.entries(draw)
        .filter(([key, value]) => key !== "ok" && key !== "error" && value !== null && typeof value === "object" && value.ok === false)
        .map(([key, value]) => `${key}: ${value.error ?? "failed"}`);
      draw.error = failed.join("; ");
    }
    report.draw = setItem(report, "draw", draw);
    publishReport(report, `running display swapchain + 2K ${String(config.seconds)}s mixed/triple-buffer...`);

    const display = await runDisplay(config, report);
    report.display = setItem(report, "display", display);
    report.adapter.deviceSnapshot = accelDeviceSnapshot();
    report.raw.display = {
      rawSamplesSha256: display.mixed60s?.rawSamplesSha256 ?? null,
      sampleCount: display.mixed60s?.rawSamples?.frameIntervalsMs?.length ?? 0,
    };
    report.softwareFallback = {
      runSeparate: true,
      mode: "software",
      command: "open this harness with ?mode=software in a GPU-disabled/separate browser profile",
      note: "Software fallback is reported separately; hardware pass never includes fallback samples.",
    };
    const allOk = Object.values(report.items).every((item) => item.ok === true)
      && report.adapter.ok === true && report.adapter.hardwareAdapter === true
      && report.adapter.isFallbackAdapter !== true;
    report.ok = allOk;
    report.status = allOk ? "measured-external-hardware-slot" : "failed-or-partial";
    report.error = allOk ? null : Object.entries(report.items).filter(([, item]) => !item.ok).map(([name, item]) => `${name}: ${item.error}`).join("; ");
    report.completedAt = new Date().toISOString();
    report.extraction = {
      globalKeys: ["__G1_G3_HARDWARE_REPORT__", "__G3_HARDWARE_REPORT__"],
      serverEndpoint: "/__report",
      downloadButton: true,
    };
    setStatus("saving report...");
    const posted = await postReport(report);
    report.extraction.serverSaved = posted.ok;
    report.extraction.savedPath = posted.path;
    report.extraction.serverError = posted.error;
    publishReport(report, `done: ${report.status}`);
    installExtraction(report);
    running = false;
    return report;
  } catch (error) {
    report.status = "failed-error";
    report.ok = false;
    report.error = errorText(error);
    report.completedAt = new Date().toISOString();
    report.items.harness = { ok: false, error: report.error };
    publishReport(report, `failed: ${report.error}`);
    installExtraction(report);
    running = false;
    return report;
  }
}

globalThis.__G1_G3_RUN__ = runAll;
globalThis.__g3RunHardwareSlot = runAll;
globalThis.__G1_G3_EXTRACT__ = () => globalThis.__G1_G3_HARDWARE_REPORT__;
globalThis.__G1_G3_DOWNLOAD__ = () => {
  const button = document.getElementById("download");
  if (button !== null) button.click();
};

if (typeof document !== "undefined" && document !== null) {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
      installExtraction(globalThis.__G1_G3_HARDWARE_REPORT__ ?? { kind: "hardware" });
      void runAll();
    }, { once: true });
  } else {
    installExtraction(globalThis.__G1_G3_HARDWARE_REPORT__ ?? { kind: "hardware" });
    void runAll();
  }
}
