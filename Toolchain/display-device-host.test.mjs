/**
 * G2 host integration: live DisplayDevice uses the ZDP2 protocol core for
 * mode epochs, presentation tickets, fence/latch feedback, damage unions,
 * and invalid-frame rejection without corrupting protocol state.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

globalThis.window = {
  setTimeout: () => 0,
  clearTimeout: () => {},
};
const here = path.dirname(fileURLToPath(import.meta.url));
const { outputFiles } = await build({
  entryPoints: [path.resolve(here, "../ZerOS-PRO/Hardware/Display/Device/DisplayDevice.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
let module;
try {
  module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
} catch (error) {
  console.error("display-device import failed:", error instanceof Error ? error.message : String(error));
  console.error((error instanceof Error ? error.stack ?? "" : "").split("\n").slice(0, 4).join("\n").slice(0, 500));
  process.exit(1);
}
const { DisplayDevice } = module.ZerOS.Hardware.Display;

function makeContext() {
  return {
    imageSmoothingEnabled: false,
    drawImage() {},
    createImageData(width, height) {
      return { width, height, data: new Uint8ClampedArray(width * height * 4) };
    },
    putImageData(image) {
      this.lastImage = image;
    },
  };
}

function makeDisplay() {
  const device = new DisplayDevice();
  const context = makeContext();
  // Attach a minimal fake canvas without touching the DOM.
  device.canvas = { width: 0, height: 0 };
  device.context = context;
  return { device, context };
}

/* Initial mode is configured with epoch 1 and default period. */
{
  const device = new DisplayDevice();
  assert.equal(device.Epoch, 1);
  const mode = device.Mode();
  assert.equal(mode.epoch, 1);
  assert.equal(mode.width, 640);
  assert.equal(mode.height, 480);
  assert.equal(mode.period, Math.round(1e9 / 60));
  assert.equal(device.Pending().ticket, 0);
}

/* Resolution changes advance the ZDP2 epoch; ZDP2 limits now exceed 16K edge
   and 16M pixels while still rejecting out-of-range requests. */
{
  const { device } = makeDisplay();
  device.SetResolution(320, 200);
  assert.equal(device.Epoch, 2);
  assert.equal(device.Width, 320);
  assert.equal(device.Height, 200);
  assert.equal(device.Mode().epoch, 2);
  assert.equal(device.Mode().width, 320);

  device.SetResolution(32768, 1);
  assert.equal(device.Width, 32768);
  assert.equal(device.Mode().epoch, 3);
  assert.throws(() => device.SetResolution(32768, 2049), /分辨率超出协议范围/u);
  assert.throws(() => device.SetResolution(0, 10), /分辨率超出协议范围/u);
  assert.equal(device.Epoch, 3);

  device.SetHertz(120);
  assert.equal(device.Mode().period, Math.round(1e9 / 120));
}

/* Redraw presents through ZDP2 with a ticket, fence completion, latch/feedback,
   and normalized full-frame damage. */
{
  const { device, context } = makeDisplay();
  device.SetResolution(64, 48);
  device.Framebuffer[0] = 0x123456;
  device.Redraw();
  assert.ok(device.LastTicket > 0);
  assert.deepEqual(device.LastDamage, [{ x: 0, y: 0, w: 64, h: 48 }]);
  const feedback = device.Feedback(device.LastTicket);
  assert.equal(feedback.status, 0);
  assert.equal(feedback.visible, 1);
  assert.ok(feedback.timestamp > 0);
  assert.equal(device.Pending().ticket, 0);
  assert.equal(context.lastImage.width, 64);
  assert.equal(context.lastImage.data[0], 0x12);
  assert.equal(context.lastImage.data[1], 0x34);
  assert.equal(context.lastImage.data[2], 0x56);
}

/* Partial patch damage is normalized; both latched frames keep feedback. */
{
  const { device } = makeDisplay();
  device.SetResolution(100, 80);
  device.Redraw();
  const first = device.LastTicket;
  const bitmap = { width: 10, height: 6, close() {} };
  device.ShowPatch(20, 30, bitmap);
  assert.ok(device.LastTicket > first);
  assert.deepEqual(device.LastDamage, [{ x: 20, y: 30, w: 10, h: 6 }]);
  const oldFeedback = device.Feedback(first);
  assert.equal(oldFeedback.status, 0);
  assert.equal(oldFeedback.visible, 1);
  assert.ok(oldFeedback.timestamp > 0);
  const patch = device.Feedback(device.LastTicket);
  assert.equal(patch.status, 0);
  assert.equal(patch.visible, 1);
}

/* Invalid pixel frames are rejected before fence completion; the next valid
   present terminates the failed ticket as visible=0. */
{
  const { device } = makeDisplay();
  device.SetResolution(8, 8);
  device.Framebuffer[0] = 0x1ffffff;
  assert.throws(() => device.Redraw(), /非法像素/u);
  const failedTicket = device.LastTicket;
  assert.ok(failedTicket > 0);
  assert.equal(device.Pending().ticket, failedTicket);
  assert.equal(device.Pending().fenceComplete, false);
  device.Framebuffer[0] = 0;
  device.Redraw();
  const failedFeedback = device.Feedback(failedTicket);
  assert.equal(failedFeedback.status, 0);
  assert.equal(failedFeedback.visible, 0);
  assert.equal(device.Feedback(device.LastTicket).visible, 1);
}

/* Successful presents rotate across three ZDP2 surfaces per output. */
{
  const { device } = makeDisplay();
  device.SetResolution(64, 48);
  /* SetResolution with an attached context already presents one frame on swap0. */
  assert.equal(device.LastSurface, "out1-swap0");
  const surfaces = [];
  for (let index = 0; index < 4; index += 1) {
    device.Framebuffer[0] = index;
    device.Redraw();
    surfaces.push(device.LastSurface);
  }
  assert.deepEqual(surfaces, ["out1-swap1", "out1-swap2", "out1-swap0", "out1-swap1"]);
  device.SetResolution(32, 24);
  assert.equal(device.LastSurface, "out1-swap0", "resolution reset returns to first swap surface");
}

console.log("display-device-host: ZDP2 epochs/tickets/fences/feedback/damage/3-surface rotation verified on live DisplayDevice");
