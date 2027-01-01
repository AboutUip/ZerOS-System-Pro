/** Exercise the display consumer with real frame/bitmap admission and software canvas I/O. */
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const displayRoot = fileURLToPath(new URL("../ZerOS-PRO/Hardware/Display/", import.meta.url));
const { outputFiles } = await build({
  stdin: { resolveDir: displayRoot, contents: `
    export { ZerOS as Host } from "./Host/AcceptGpuFrame";
    export { ZerOS as Device } from "./Device/DisplayDevice";
    export { ZerOS as Resolution } from "./Structure/Resolution";` },
  bundle: true, write: false, format: "esm", platform: "node",
});
const { Host, Device, Resolution } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);
const { acceptGpuFrame, acceptGpuBitmap } = Host.Hardware.Display;
const { displayDevice } = Device.Hardware.Display;
const { isResolution } = Resolution.Hardware.Display;

// Exercise the 32K edge and the full 64 Mi-pixel limit without a 256 MiB canvas.
assert.equal(isResolution(32768, 2048), true);
assert.equal(isResolution(2048, 32768), true);
for (const [width, height] of [[32769, 1], [1, 32769], [32768, 2049], [0, 1], [1.5, 16]]) {
  assert.equal(isResolution(width, height), false, `${width}×${height}`);
}
displayDevice.SetResolution(32768, 1);
const epoch = displayDevice.Epoch;
assert.throws(() => displayDevice.SetResolution(32768, 2049), /分辨率超出协议范围/u);
assert.equal(displayDevice.Epoch, epoch);
assert.equal(displayDevice.Width, 32768);

// Only the browser canvas sink is substituted. The actual singleton admits frames.
globalThis.window = { setTimeout: () => 0, clearTimeout: () => {} };
const context = {
  puts: 0,
  draws: [],
  drawImage(...args) { this.draws.push(args); },
  createImageData(width, height) { return { width, height, data: new Uint8ClampedArray(width * height * 4) }; },
  putImageData(image) { this.puts++; this.lastImage = image; },
};
displayDevice.canvas = { width: 0, height: 0 };
displayDevice.context = context;
displayDevice.SetResolution(32, 16);
displayDevice.EndLoading();
const pixels = new Uint32Array(32 * 16);
pixels[0] = 0x123456;
pixels[pixels.length - 1] = 0xfedcba;
acceptGpuFrame(32, 16, pixels);
assert.equal(displayDevice.Framebuffer, pixels);
assert.deepEqual([...context.lastImage.data.slice(0, 4)], [0x12, 0x34, 0x56, 255]);
assert.deepEqual([...context.lastImage.data.slice(-4)], [0xfe, 0xdc, 0xba, 255]);
const invalid = pixels.slice();
invalid[invalid.length - 1] = 0x1000000;
const puts = context.puts;
assert.throws(() => acceptGpuFrame(16, 32, pixels), /帧尺寸/u);
assert.throws(() => acceptGpuFrame(32, 16, pixels.subarray(1)), /帧长度/u);
assert.throws(() => acceptGpuFrame(32, 16, invalid), /非法像素/u);
assert.equal(context.puts, puts);
assert.equal(displayDevice.Framebuffer, pixels);

function bitmap(width, height) {
  return { width, height, closes: 0, close() { this.closes++; } };
}
const wrongSize = bitmap(16, 32);
assert.throws(() => acceptGpuBitmap(16, 32, wrongSize), /位图尺寸/u);
assert.equal(wrongSize.closes, 1);
assert.deepEqual(context.draws, []);
const full = bitmap(32, 16);
acceptGpuBitmap(32, 16, full);
assert.equal(context.draws.at(-1)[0], full);
const patch = bitmap(3, 2);
acceptGpuBitmap(32, 16, patch, 29, 14);
assert.deepEqual(context.draws.at(-1), [patch, 29, 14]);
assert.deepEqual(displayDevice.LastDamage, [{ x: 29, y: 14, w: 3, h: 2 }]);
const ticket = displayDevice.LastTicket;
assert.equal(displayDevice.Feedback(ticket).visible, 1);
assert.equal(displayDevice.Framebuffer, pixels, "bitmap presentation does not rewrite pixel-backed storage");
const overhang = bitmap(3, 2);
const draws = context.draws.length;
assert.throws(() => acceptGpuBitmap(32, 16, overhang, 30, 14), /位图超出面板/u);
assert.equal(overhang.closes, 1);
assert.equal(context.draws.length, draws);
assert.equal(displayDevice.LastTicket, ticket, "rejected patch does not consume a presentation ticket");
console.log("gpu-consumer-coverage: actual display consumer admits pixel/bitmap frames and rejects bad shapes/pixels at ZDP2 bounds");
