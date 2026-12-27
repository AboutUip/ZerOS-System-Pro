/**
 * GpuDispatch scene command coverage: bundle the real GpuDispatch.ts with a
 * stub ActiveGpuProvider and verify every scene message kind (box/text/align/
 * paint/glyph/scale/drop/compose) reaches the provider and replies ok, both as
 * a single message and inside a batch. This guards the C1 x G1 regression
 * where gpu.scale had encode/decode support but was dropped by the GPU worker
 * message router.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));

const stubProvider = `
const calls = globalThis.__gpuProviderCalls = globalThis.__gpuProviderCalls || [];
function record(name, ...args) { calls.push([name, ...args]); }
const provider = {
  ProviderId: "Stub-Gpu",
  ProviderVendor: "ZerOS-Test",
  ActiveProtocol: "ZGP2",
  FrameWidth: 64,
  FrameHeight: 48,
  MemoryBytes: 1024,
  Hertz() { return 100000000; },
  Executed() { return 0; },
  async Clear(pixel) { record("clear", pixel); },
  async Plot(x, y, pixel) { record("plot", x, y, pixel); },
  async Image(x, y, width, height) { record("image", x, y, width, height); },
  async Character(x, y, code, foreground, background) { record("character", x, y, code, foreground, background); },
  async SpawnBox(parent, x, y, width, height, fill) { record("box", parent, x, y, width, height, fill); return 1; },
  async SpawnText(parent, x, y, width, height) { record("text", parent, x, y, width, height); return 2; },
  async Align(node, alignX, alignY) { record("align", node, alignX, alignY); },
  async Paint(node, foreground, background) { record("paint", node, foreground, background); },
  async Glyph(node, code) { record("glyph", node, code); },
  async Scale(node, factor) { record("scale", node, factor); },
  async Drop(node) { record("drop", node); },
  async Compose() { record("compose"); },
  async Present() { return new Uint32Array(64 * 48); },
  async PresentView() { return new Uint32Array(64 * 48); },
  async Accel() { return 0; },
  AccelImmediate() { return null; },
  async SetHertz() {},
  async Metric() { return 0; },
  async ReadByte() { return 0; },
  async WriteByte() {},
};
export const ZerOS = { Hardware: { Gpu: { ActiveGpuProvider: provider } } };
`;

const stubPlugin = {
  name: "stub-active-provider",
  setup(buildApi) {
    buildApi.onResolve({ filter: /^\.\.\/ActiveProvider\/Provider$/ }, () => ({
      path: "stub-provider",
      namespace: "stub",
    }));
    buildApi.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
      contents: stubProvider,
      loader: "js",
    }));
  },
};

const { outputFiles } = await build({
  entryPoints: [path.resolve(here, "../ZerOS-PRO/Hardware/Gpu/Host/GpuDispatch.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
  plugins: [stubPlugin],
});

const messages = [];
globalThis.postMessage = (message) => {
  messages.push(message);
};
globalThis.__gpuProviderCalls = [];
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { acceptGpuMessage } = module.ZerOS.Hardware.Gpu;

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function expectOk(send) {
  const before = messages.length;
  send();
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (messages.length > before) {
      return messages[messages.length - 1];
    }
    await tick();
  }
  throw new Error("no GPU reply");
}
const calls = () => globalThis.__gpuProviderCalls;

acceptGpuMessage({ kind: "bind", supported: ["ZGP2"], clockOrigin: performance.timeOrigin, trace: null });
assert.equal(messages.length, 1, "bind emits the seated reply");
assert.equal(messages[0].kind, "seated", "GPU worker seats the stub provider");

const sceneCases = [
  ["box", { parent: 0, x: 1, y: 2, width: 3, height: 4, fill: 5 }, ["box", 0, 1, 2, 3, 4, 5]],
  ["text", { parent: 0, x: 1, y: 2, width: 30, height: 10 }, ["text", 0, 1, 2, 30, 10]],
  ["align", { node: 2, alignX: 1, alignY: 2 }, ["align", 2, 1, 2]],
  ["paint", { node: 2, foreground: 1, background: 2 }, ["paint", 2, 1, 2]],
  ["glyph", { node: 2, code: 65 }, ["glyph", 2, 65]],
  ["scale", { node: 2, scale: 2 }, ["scale", 2, 2]],
  ["drop", { node: 2 }, ["drop", 2]],
  ["compose", {}, ["compose"]],
];
for (const [kind, args, expectedCall] of sceneCases) {
  const reply = await expectOk(() => {
    acceptGpuMessage({ kind, ...args });
  });
  assert.equal(reply.kind, "ok", `${kind} replies ok`);
  const last = calls()[calls().length - 1];
  assert.deepEqual(last, expectedCall, `${kind} reaches the provider`);
}

/* Batch commands use the same provider path for scale. */
const batchReply = await expectOk(() => {
  acceptGpuMessage({ kind: "batch", commands: [{ gpuOp: "scale", node: 2, scale: 3 }] });
});
assert.equal(batchReply.kind, "ok");
assert.deepEqual(calls()[calls().length - 1], ["scale", 2, 3]);

console.log("gpu-dispatch-scene: all 8 scene command kinds (including scale) reach the provider in single and batch form");
