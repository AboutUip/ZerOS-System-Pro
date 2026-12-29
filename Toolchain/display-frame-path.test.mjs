/**
 * L81 regression: full GPU frames are accepted by taking ownership of the
 * transferred pixel buffer and validating/converting in one pass, instead of
 * validating every pixel, copying the whole frame, then validating again.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

globalThis.window = {
  setTimeout: () => 0,
  clearTimeout: () => {},
};
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");

const accept = read("ZerOS-PRO/Hardware/Display/Host/AcceptGpuFrame.ts");
const deviceSource = read("ZerOS-PRO/Hardware/Display/Device/DisplayDevice.ts");
const displaySource = read("ZerOS-PRO/Hardware/Display/Bootstrap/Display.ts");
assert.ok(!accept.includes("isPixel"), "AcceptGpuFrame no longer runs a separate full-frame pixel validation loop");
assert.ok(!accept.includes("Framebuffer.set(pixels)"), "AcceptGpuFrame no longer copies the whole frame with set");
assert.ok(accept.includes("Display.PresentFrame(pixels, damage)"), "AcceptGpuFrame hands pixel ownership to Display.PresentFrame");
assert.ok(deviceSource.includes("public PresentFrame(pixels: Uint32Array, damage?: readonly DamageRect[]): void"));
assert.ok(deviceSource.includes("this.framebuffer = pixels;"), "PresentFrame takes ownership without full copy");
assert.ok(deviceSource.includes("private convertPixels(source: Uint32Array, image: ImageData): void"));
assert.ok(deviceSource.includes("private ensureImage(): ImageData"));
assert.ok(deviceSource.includes("this.convertPixels(pixels, image);"));
assert.ok(deviceSource.includes("this.convertPixels(source, image);"));
assert.ok(displaySource.includes("PresentFrame(pixels: Uint32Array"));

const { outputFiles } = await build({
  entryPoints: [path.resolve(repo, "ZerOS-PRO/Hardware/Display/Device/DisplayDevice.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { DisplayDevice } = module.ZerOS.Hardware.Display;

function makeContext() {
  return {
    imageSmoothingEnabled: false,
    drawImage() {},
    createImageData(width, height) {
      return { width, height, data: new Uint8ClampedArray(width * height * 4) };
    },
    putImageData(image) {
      this.putCount = (this.putCount ?? 0) + 1;
      this.lastImage = image;
    },
  };
}
function makeDisplay() {
  const device = new DisplayDevice();
  const context = makeContext();
  device.canvas = { width: 0, height: 0 };
  device.context = context;
  return { device, context };
}

{
  const { device, context } = makeDisplay();
  device.SetResolution(16, 8);
  const external = new Uint32Array(16 * 8);
  external[0] = 0xabcdef;
  external[external.length - 1] = 0x102030;
  const before = context.putCount ?? 0;
  device.PresentFrame(external);
  assert.equal(device.Framebuffer, external, "external frame becomes framebuffer without a full copy");
  assert.equal(context.putCount, before + 1, "valid frame is presented once");
  assert.equal(context.lastImage.data[0], 0xab);
  assert.equal(context.lastImage.data[1], 0xcd);
  assert.equal(context.lastImage.data[2], 0xef);
  const last = external.length - 1;
  assert.equal(context.lastImage.data[last * 4], 0x10);
  assert.equal(context.lastImage.data[last * 4 + 1], 0x20);
  assert.equal(context.lastImage.data[last * 4 + 2], 0x30);
  assert.equal(context.lastImage.data[last * 4 + 3], 255);
  assert.ok(device.LastTicket > 0);
  assert.deepEqual(device.LastDamage, [{ x: 0, y: 0, w: 16, h: 8 }]);

  const oldFramebuffer = device.Framebuffer;
  const bad = new Uint32Array(16 * 8);
  bad[0] = 0x123456;
  bad[bad.length - 1] = 0x1ffffff;
  const putsBefore = context.putCount ?? 0;
  assert.throws(() => device.PresentFrame(bad), /非法像素/u);
  assert.equal(device.Framebuffer, oldFramebuffer, "invalid frame does not replace framebuffer");
  assert.equal(context.putCount, putsBefore, "invalid frame does not touch canvas");
}

{
  const { device, context } = makeDisplay();
  device.SetResolution(8, 8);
  device.Framebuffer[0] = 0x1ffffff;
  const putsBefore = context.putCount ?? 0;
  assert.throws(() => device.Redraw(), /非法像素/u);
  assert.equal(context.putCount, putsBefore, "direct Redraw still rejects invalid framebuffer atomically");
}

console.log("display-frame-path: PresentFrame fuses validation+RGBA and takes pixel ownership; no full-frame copy or second validation; invalid frame atomic");
