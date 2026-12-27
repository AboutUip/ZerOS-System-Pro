/**
 * G3 three-surface swapchain + foreground/background queue regression:
 * exercises the pure DisplaySwapchain over the real ZDP2 protocol core:
 * 0-1-2-0 surface rotation, foreground latest-only queue, background coalescing
 * with damage union, independent outputs, and old-frame discard feedback.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const swapchainPath = path.resolve(here, "../ZerOS-PRO/Hardware/Display/Structure/DisplaySwapchain.ts");
const protocolPath = path.resolve(here, "../ZerOS-PRO/Hardware/Display/Structure/DisplayProtocol.ts");
const { outputFiles } = await build({
  stdin: {
    contents: `export { ZerOS as Swapchain } from ${JSON.stringify(swapchainPath)};\nexport { ZerOS as Protocol } from ${JSON.stringify(protocolPath)};\n`,
    resolveDir: here,
    loader: "js",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { DisplaySwapchain, SwapchainSurfaceCount } = module.Swapchain.Hardware.Display;
const Zdp2Status = module.Protocol.Hardware.Display.Zdp2Status;

assert.equal(SwapchainSurfaceCount, 3);

/* Three-surface rotation and old-frame discard feedback. */
{
  const swapchain = new DisplaySwapchain({ outputs: 1 });
  const configured = swapchain.configure(1, 64, 32);
  assert.equal(configured.status, Zdp2Status.Ok);
  swapchain.setPeriod(1, 16_666_667);

  const seenSurfaces = [];
  const fenceList = [];
  let latestPresented = null;
  for (let index = 0; index < 4; index += 1) {
    const damage = index === 0
      ? [{ x: 0, y: 0, w: 64, h: 32 }]
      : [{ x: index, y: 0, w: 4, h: 4 }];
    swapchain.submitForeground(1, `frame-${String(index)}`, damage);
    const presented = swapchain.presentNext(1);
    assert.equal(presented.status, Zdp2Status.Ok);
    assert.equal(presented.frame.payload, `frame-${String(index)}`);
    seenSurfaces.push(presented.surfaceIndex);
    fenceList.push(presented.fence);
    latestPresented = presented;
    if (index < 2) {
      const completed = swapchain.completePresent(1, presented.fence, 1000 + index);
      assert.equal(completed.status, Zdp2Status.Ok);
      assert.equal(completed.feedback.visible, 1);
      assert.equal(completed.feedback.status, Zdp2Status.Ok);
    }
  }
  assert.deepEqual(seenSurfaces, [0, 1, 2, 0], "three surfaces rotate 0-1-2-0");
  assert.equal(swapchain.surfaces(1).length, 3);
  assert.equal(new Set(swapchain.surfaces(1).map((surface) => surface.id)).size, 3);

  /* The third present was not latched before the fourth superseded it. */
  const superseded = swapchain.feedback(3);
  assert.equal(superseded.status, Zdp2Status.Ok);
  assert.equal(superseded.visible, 0, "superseded old frame reports visible=0 feedback");
  const completedLatest = swapchain.completePresent(1, latestPresented.fence, 1003);
  assert.equal(completedLatest.status, Zdp2Status.Ok);
  const latest = swapchain.feedback(4);
  assert.equal(latest.status, Zdp2Status.Ok);
  assert.equal(latest.visible, 1, "latest frame becomes visible after latch");
  const stats = swapchain.stats();
  assert.equal(stats.presentedForeground, 4);
  assert.equal(stats.latchedTickets, 3);
  assert.equal(stats.supersededTickets >= 1, true);
}

/* Foreground latest-only queue and background coalescing with damage union. */
{
  const swapchain = new DisplaySwapchain({ outputs: 1 });
  swapchain.configure(1, 100, 50);

  swapchain.submitBackground(1, "bg-1", [{ x: 0, y: 0, w: 10, h: 10 }]);
  swapchain.submitBackground(1, "bg-2", [{ x: 20, y: 5, w: 10, h: 10 }]);
  swapchain.submitForeground(1, "fg-1", [{ x: 0, y: 0, w: 100, h: 50 }]);
  swapchain.submitForeground(1, "fg-2", [{ x: 0, y: 0, w: 100, h: 50 }]);
  assert.equal(swapchain.stats().discardedQueuedFrames, 2, "superseded background and foreground frames are counted");

  const first = swapchain.presentNext(1);
  assert.equal(first.status, Zdp2Status.Ok);
  assert.equal(first.frame.kind, "foreground", "foreground queue has priority over background");
  assert.equal(first.frame.payload, "fg-2");
  swapchain.completePresent(1, first.fence, 2000);

  const second = swapchain.presentNext(1);
  assert.equal(second.status, Zdp2Status.Ok);
  assert.equal(second.frame.kind, "background");
  assert.equal(second.frame.payload, "bg-2");
  assert.deepEqual(second.damage, [
    { x: 0, y: 0, w: 10, h: 10 },
    { x: 20, y: 5, w: 10, h: 10 },
  ], "background coalescing unions old and new damage");
  const pending = swapchain.pending(1);
  assert.equal(pending.ticket, second.ticket);
  assert.deepEqual(pending.damage, second.damage);
  swapchain.completePresent(1, second.fence, 3000);

  const empty = swapchain.presentNext(1);
  assert.equal(empty.status, Zdp2Status.Again, "no queued frame returns Again");
  assert.equal(empty.ticket, 0);
}

/* Independent outputs rotate and latch without stealing each other's tickets. */
{
  const swapchain = new DisplaySwapchain({ outputs: 2 });
  swapchain.configure(1, 64, 32);
  swapchain.configure(2, 32, 64);
  swapchain.submitForeground(1, "out1-a", []);
  swapchain.submitForeground(2, "out2-a", []);
  const one = swapchain.presentNext(1);
  const two = swapchain.presentNext(2);
  assert.equal(one.status, Zdp2Status.Ok);
  assert.equal(two.status, Zdp2Status.Ok);
  assert.equal(one.surfaceIndex, 0);
  assert.equal(two.surfaceIndex, 0);
  assert.notEqual(one.surfaceId, two.surfaceId);
  assert.equal(swapchain.epochOf(1), 1);
  assert.equal(swapchain.epochOf(2), 1);
  swapchain.completePresent(1, one.fence, 4000);
  swapchain.completePresent(2, two.fence, 4001);
  assert.equal(swapchain.feedback(one.ticket).visible, 1);
  assert.equal(swapchain.feedback(two.ticket).visible, 1);
  assert.equal(swapchain.pending(1).ticket, 0);
  assert.equal(swapchain.pending(2).ticket, 0);

  /* Reconfigure changes epoch and resets surface rotation. */
  const reconfigured = swapchain.configure(1, 128, 64);
  assert.equal(reconfigured.status, Zdp2Status.Ok);
  assert.equal(reconfigured.epoch, 2);
  swapchain.submitForeground(1, "out1-new", []);
  const rotated = swapchain.presentNext(1);
  assert.equal(rotated.status, Zdp2Status.Ok);
  assert.equal(rotated.surfaceIndex, 0);
}

console.log("display-swapchain: 3-surface rotation, foreground/background queues, damage union and old-frame feedback verified");
