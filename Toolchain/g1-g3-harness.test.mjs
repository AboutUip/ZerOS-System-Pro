/**
 * W36 G1/G3 harness contract test (headless/static, no browser launched).
 *
 * Validates shared helpers, report structure, 2K acceptance schema scope,
 * static contract of the browser page, esbuild browser bundle, and the
 * --serve extraction endpoints (GET page/meta/bundle, POST /__report -> file)
 * against an ephemeral 127.0.0.1 server.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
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
  percentile,
  reduceCombine,
  reduceIdentity,
  sha256Hex,
  stats,
  toHex32,
  validateG1G3Report,
} from "./g1-g3-harness-lib.mjs";
import { buildHarnessPage, createHarnessServer, plan } from "./g3-hardware-slot.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");

/* Helpers. */
assert.equal(percentile([1, 2, 3, 4], 50), 2);
assert.equal(percentile([1, 2, 3, 4], 95), 4);
assert.deepEqual(stats([]), { count: 0, min: null, p50: null, p95: null, p99: null, max: null, mean: null });
assert.deepEqual(stats([1, 2, 3]), { count: 3, min: 1, p50: 2, p95: 3, p99: 3, max: 3, mean: 2 });
const cfg = parseHarnessConfig("?seconds=15&mode=software&warmup=3");
assert.equal(cfg.seconds, 15);
assert.equal(cfg.durationMs, 15000);
assert.equal(cfg.mode, "software");
assert.equal(cfg.warmupFrames, 3);
assert.equal(parseHarnessConfig("?seconds=9999").seconds, 900);
assert.equal(parseHarnessConfig("").seconds, 60);
assert.equal(parseHarnessConfig("").mode, "hardware");
assert.equal(ACCEPTANCE_TARGETS.mixed.width, 2560);
assert.equal(ACCEPTANCE_TARGETS.mixed.height, 1440);
assert.equal(ACCEPTANCE_TARGETS.max.width, 2560);
assert.equal(ACCEPTANCE_TARGETS.max.height, 1600);

const inputs = buildU32Inputs(128);
for (let index = 0; index < 128; index += 1) {
  assert.equal(checksumU32(Uint32Array.of(dispatchValue(inputs.left[index], inputs.right[index], index % 4))), checksumU32(Uint32Array.of(dispatchValue(inputs.left[index], inputs.right[index], index % 4))));
}
assert.equal(expectedDispatchChecksum(inputs.left, inputs.right, 0), checksumU32(inputs.left.map((value, index) => dispatchValue(value, inputs.right[index], 0))));
for (let op = 0; op < 4; op += 1) {
  let acc = reduceIdentity(op);
  const expected = expectedReduceValue(inputs.left, op);
  for (const value of inputs.left) acc = reduceCombine(acc, value, op);
  assert.equal(acc, expected);
}
assert.equal(toHex32(0x1234abcd), "0x1234abcd");
const dropped = computeDroppedFrameRatio([16, 16, 50, 16], 16.6667);
assert.equal(dropped.droppedFrames, 2);
assert.equal(dropped.droppedFrameRatio > 0, true);
assert.equal((await sha256Hex("abc")).length, 64);
assert.equal(await sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");

/* Plan and acceptance schema stay at 2K max 2560x1600 and never target larger modes. */
const planJson = JSON.parse(execFileSync(process.execPath, [path.join(here, "g3-hardware-slot.mjs"), "--plan"], {
  cwd: repo,
  encoding: "utf8",
}));
assert.equal(planJson.kind, "g1-g3-hardware-slot-plan");
assert.equal(planJson.status, "pending-external-hardware-slot");
assert.deepEqual(planJson.acceptanceMaxResolution, { width: 2560, height: 1600 });
assert.equal(plan.status, "pending-external-hardware-slot");
assert.equal("compute" in plan.requiredMetrics, true);
assert.equal("crossover" in plan.requiredMetrics, true);
assert.equal("display" in plan.requiredMetrics, true);
assert.equal("softwareFallback" in plan.requiredMetrics, true);
const planText = JSON.stringify(planJson);
assert.ok(!/3840|7680|2160|4320|\b4K\b|\b8K\b/.test(planText), "plan has no 4K/8K acceptance targets");
const schemaText = read("Toolchain/g1-g3-acceptance.schema.json");
const schema = JSON.parse(schemaText);
assert.equal(schema.properties.schemaVersion.const, 2);
assert.ok(schemaText.includes('"const": 2560'));
assert.ok(schemaText.includes('"const": 1600'));
assert.ok(!/\b3840\b|\b7680\b|\b2160\b|\b4320\b/.test(schemaText), "acceptance schema excludes 4K/8K modes");
assert.ok(schemaText.includes("mixed60s") && schemaText.includes("tripleBuffer2K") && schemaText.includes("highRefresh120"));

/* Static page contract: real browser WebGPU paths + required acceptance checks. */
const pageSource = read("Toolchain/g3-hardware-slot-page.mjs");
const webgpuSource = read("ZerOS-PRO/Hardware/Gpu/Bootstrap/WebGpuAccel.ts");
for (const marker of [
  "__G1_G3_HARDWARE_REPORT__",
  "__G3_HARDWARE_REPORT__",
  "navigator.gpu",
  "requestAdapter",
  "isFallbackAdapter",
  "computeDispatch",
  "computeReduce",
  "gpuComputeProfile",
  "1048576",
  "4194304",
  "setDeviceLimitOverride",
  "destroyDevices",
  "DisplaySwapchain",
  "accelDeviceSnapshot",
  "accelTransferSnapshot",
  "handoffSnapshot",
  "seconds",
  "__report",
  "mode === \"software\"",
  "software-fallback",
  "2560",
  "1600",
  "readbacksBytes",
  "copiesBytes",
  "rawSamplesSha256",
  "droppedFrameRatio",
  "firstFrameMs",
  "cjkFontBytes",
  "32 * 1024 * 1024",
  "4097",
  "highRefreshAvailable",
]) {
  assert.ok(pageSource.includes(marker), `page contract missing ${marker}`);
}
assert.ok(!/3840|7680|2160|4320/.test(pageSource), "page has no 4K/8K target dimensions");
for (const marker of ["created.lost.then", "destroyDevices", "setDeviceLimitOverride", "computeDispatchSliced", "computeReduceSliced", "accelDeviceSnapshot"]) {
  assert.ok(webgpuSource.includes(marker), `WebGpuAccel contract missing ${marker}`);
}
assert.ok(webgpuSource.includes("device.lost") || webgpuSource.includes("created.lost"), "real device.lost promise path present");

/* Report structure validator fixture (hardware + software). */
const hardwareReport = {
  schemaVersion: REPORT_SCHEMA_VERSION,
  reportType: REPORT_TYPE,
  kind: "hardware",
  capturedAt: new Date().toISOString(),
  status: "measured-external-hardware-slot",
  environment: { userAgent: "test", webgpuAvailable: true, crossOriginIsolated: true },
  items: { fonts: { ok: true, error: null }, display: { ok: true, error: null } },
  adapter: { ok: true, error: null, isFallbackAdapter: false, hardwareAdapter: true },
  compute: {
    ok: true,
    error: null,
    elements: 1048576,
    dispatch: {
      ok: true,
      error: null,
      elements: 1048576,
      checksum: "0x00000000",
      timings: { uploadMs: 0, submitMs: 0, waitMs: 0, downloadMs: 0, cleanupMs: 0, totalMs: 0, computeNs: 0 },
    },
    reduce: {
      ok: true,
      error: null,
      elements: 1048576,
      checksum: "0x00000000",
      timings: { uploadMs: 0, submitMs: 0, waitMs: 0, downloadMs: 0, cleanupMs: 0, totalMs: 0, computeNs: 0 },
    },
  },
  crossover: { ok: true, error: null, profiles: [4096, 65536, 1048576, 4194304].map((elements) => ({ elements })) },
  draw: {
    ok: true,
    error: null,
    slice: { ok: true, error: null },
    atlas: { ok: true, error: null },
    instances: { ok: true, error: null },
    resourceFence: { ok: true, error: null },
    deviceLoss: { ok: true, error: null },
  },
  display: {
    ok: true,
    error: null,
    swapchain: { ok: true, error: null },
    mixed60s: {
      ok: true,
      error: null,
      width: 2560,
      height: 1440,
      durationMs: 60000,
      frames: 3600,
      fps: 60,
      frameIntervalMs: stats([16.7]),
      submitMs: stats([2]),
      droppedFrameRatio: 0,
      firstFrameMs: 10,
      readbacksBytes: 0,
      copiesBytes: 0,
      rawSamplesSha256: "0".repeat(64),
    },
    tripleBuffer2K: {
      ok: true,
      error: null,
      width: 2560,
      height: 1440,
      surfaceCount: 3,
      surfaceRotation: [0, 1, 2, 0, 1, 2],
      fps: 60,
      durationMs: 60000,
    },
    highRefresh120: { ok: true, error: null, detectedHz: 120, highRefreshAvailable: true, frameIntervalMs: stats([8.3]) },
  },
};
assert.deepEqual(validateG1G3Report(hardwareReport), []);
const softwareReport = {
  schemaVersion: REPORT_SCHEMA_VERSION,
  reportType: REPORT_TYPE,
  kind: "software-fallback",
  capturedAt: new Date().toISOString(),
  status: "measured-software-fallback",
  environment: { userAgent: "test", webgpuAvailable: false, crossOriginIsolated: true },
  items: { softwareFallback: { ok: true, error: null } },
  fallback: {
    ok: true,
    error: null,
    runSeparate: true,
    gpuDisabled: true,
    basicDrawOk: true,
    computeUnsupportedOk: true,
    displayOk: true,
    inputOk: true,
    fontOk: true,
  },
};
assert.deepEqual(validateG1G3Report(softwareReport), []);
const broken = JSON.parse(JSON.stringify(hardwareReport));
broken.adapter.isFallbackAdapter = true;
assert.ok(validateG1G3Report(broken).some((error) => error.includes("fallback")));
const missingItemError = JSON.parse(JSON.stringify(hardwareReport));
missingItemError.items.bad = { ok: false, error: null };
assert.ok(validateG1G3Report(missingItemError).some((error) => error.includes("failed item")));

/* Browser esbuild bundle and --serve extraction endpoints (no browser launched). */
const bundle = await buildHarnessPage();
assert.ok(bundle.length > 100000, `browser harness bundle is unexpectedly small (${String(bundle.length)} bytes)`);
assert.ok(bundle.includes("__G1_G3_HARDWARE_REPORT__"));
assert.ok(bundle.includes("__G1_G3_RUN__"));
assert.ok(!bundle.includes("node:"), "browser bundle must not import Node builtins");

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "g1-g3-harness-"));
const outPath = path.join(tempDir, "report.json");
const server = await createHarnessServer({
  port: 0,
  outPath,
  repoDir: repo,
  bundle,
  log: () => {},
  meta: { available: true, head: "test-head", dirty: false, node: process.version, platform: process.platform },
});
try {
  const pageResponse = await fetch(server.url);
  assert.equal(pageResponse.status, 200);
  assert.equal(pageResponse.headers.get("cross-origin-opener-policy"), "same-origin");
  assert.equal(pageResponse.headers.get("cross-origin-embedder-policy"), "require-corp");
  const pageHtml = await pageResponse.text();
  assert.ok(pageHtml.includes("stage canvas") || pageHtml.includes('id="stage"'));
  assert.ok(pageHtml.includes("/harness.js"));
  assert.ok(pageHtml.includes("Download JSON"));

  const metaResponse = await fetch(`${server.url}meta.json`);
  assert.equal(metaResponse.status, 200);
  const meta = await metaResponse.json();
  assert.equal(meta.head, "test-head");
  assert.equal(meta.available, true);

  const bundleResponse = await fetch(`${server.url}harness.js`);
  assert.equal(bundleResponse.status, 200);
  assert.equal(await bundleResponse.text(), bundle);

  const health = await (await fetch(`${server.url}__health`)).json();
  assert.equal(health.ok, true);
  assert.equal(health.savedCount, 0);

  const postResponse = await fetch(`${server.url}__report`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(softwareReport),
  });
  assert.equal(postResponse.status, 200);
  const postJson = await postResponse.json();
  assert.equal(postJson.ok, true);
  assert.equal(postJson.path, outPath);
  const savedText = fs.readFileSync(outPath, "utf8");
  assert.ok(!savedText.includes("\u0000"), "saved report has no NUL");
  assert.deepEqual(JSON.parse(savedText), softwareReport);
  const savedMeta = fs.readFileSync(outPath);
  assert.equal(savedMeta.includes(0), false, "saved report bytes have no NUL");

  const badResponse = await fetch(`${server.url}__report`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "[]",
  });
  assert.equal(badResponse.status, 400);
  const badJson = await badResponse.json();
  assert.equal(badJson.ok, false);
} finally {
  await server.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
}

/* Execute the page bundle in software-fallback mode against minimal DOM stubs
   (real product CPU reference/display/input/font modules run in the bundle). */
await import("data:text/javascript;base64," + Buffer.from(bundle).toString("base64") + "#software-fallback-test");
assert.equal(typeof globalThis.__G1_G3_RUN__, "function");
const postedReports = [];
const elements = {
  status: { textContent: "" },
  report: { textContent: "" },
  download: { onclick: null, click() {} },
  copy: { onclick: null, textContent: "Copy JSON" },
  stage: { style: {}, getContext: () => null, width: 0, height: 0 },
};
Object.defineProperty(globalThis, "document", {
  value: {
    readyState: "complete",
    getElementById: (id) => elements[id] ?? null,
    createElement: () => ({ click() {}, remove() {}, style: {} }),
    body: { appendChild() {} },
    addEventListener() {},
  },
  configurable: true,
  writable: true,
});
Object.defineProperty(globalThis, "location", {
  value: { search: "?mode=software&seconds=5" },
  configurable: true,
  writable: true,
});
Object.defineProperty(globalThis, "navigator", {
  value: {
    userAgent: "node-software-stub",
    platform: "node",
    hardwareConcurrency: 2,
    gpu: undefined,
  },
  configurable: true,
  writable: true,
});
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const target = String(url);
  if (target === "/meta.json") {
    return new Response(JSON.stringify({ available: true, head: "software-stub", dirty: true, node: process.version, platform: process.platform }), { status: 200 });
  }
  if (target === "/__report") {
    const parsed = JSON.parse(String(init.body ?? ""));
    postedReports.push(parsed);
    return new Response(JSON.stringify({ ok: true, path: "memory://software-report.json" }), { status: 200 });
  }
  throw new Error(`unexpected fetch ${target}`);
};
try {
  const softwareReport = await globalThis.__G1_G3_RUN__();
  assert.equal(softwareReport.kind, "software-fallback");
  assert.equal(softwareReport.ok, true, `software report failed: ${String(softwareReport.error)} ${JSON.stringify(softwareReport.fallback)}`);
  assert.equal(softwareReport.status, "measured-software-fallback");
  assert.equal(softwareReport.fallback.runSeparate, true);
  assert.equal(softwareReport.fallback.basicDrawOk, true);
  assert.equal(softwareReport.fallback.computeUnsupportedOk, true);
  assert.equal(softwareReport.fallback.displayOk, true);
  assert.equal(softwareReport.fallback.inputOk, true);
  assert.equal(softwareReport.fallback.fontOk, true);
  assert.equal(softwareReport.items.softwareFallback.ok, true);
  assert.equal(softwareReport.extraction.serverSaved, true);
  assert.equal(softwareReport.extraction.savedPath, "memory://software-report.json");
  assert.equal(postedReports.length, 1);
  assert.equal(postedReports[0].kind, "software-fallback");
  assert.ok(!JSON.stringify(softwareReport).includes("\u0000"));
  assert.deepEqual(validateG1G3Report(softwareReport), []);
  assert.ok(elements.report.textContent.includes("\"software-fallback\""));
  assert.equal(typeof elements.download.onclick, "function");
} finally {
  globalThis.fetch = realFetch;
  delete globalThis.document;
  delete globalThis.location;
}

console.log("g1-g3-harness: helpers, 2K schema, page contract, esbuild bundle, /__report extraction and software-fallback page path verified");
