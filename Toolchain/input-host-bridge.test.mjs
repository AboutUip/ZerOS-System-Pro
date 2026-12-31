/**
 * G2 host integration: live keyboard/pointer publishers use the ZKP2/ZPP2
 * protocol queues for event order, UTF-8 text commits, pressed-key snapshots,
 * coalesced pointer moves, wheel and overflow accounting.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const { outputFiles } = await build({
  stdin: {
    contents: `export { ZerOS as Bridge } from "./Host/InputHostBridge";
      export { ZerOS as Layout } from "./Structure/KeyboardLayout";
      export { ZerOS as Protocol } from "./Structure/InputProtocol";`,
    resolveDir: path.resolve(here, "../ZerOS-PRO/Hardware/Keyboard"),
    sourcefile: "input-host-bridge-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { KeyboardHostQueue, splitTextCommit } = module.Bridge.Hardware.Keyboard;
const { PointerHostQueue } = module.Bridge.Hardware.Pointer;
const { Zkp2Action, Zkp2Status, Zkp2Modifier } = module.Protocol.Hardware.Keyboard;
const { Zpp2Status } = module.Protocol.Hardware.Pointer;

/* Keypad hits retain numeric usages. The OS supplies navigation via .key
   when NumLock is off or Shift temporarily inverts it. */
{
  const {keypadUsage, hidUsageOfCode} = module.Layout.Hardware.Keyboard;
  const nav = ['Insert','End','ArrowDown','PageDown','ArrowLeft','Clear','ArrowRight','Home','ArrowUp','PageUp'];
  for (const [i,key] of nav.entries()) {
    const code = `Numpad${i}`;
    assert.equal(keypadUsage(code, String(i)), i === 0 ? 98 : 88+i);
    assert.equal(keypadUsage(code,key), hidUsageOfCode(key==='Clear' ? 'NumpadClear' : key));
  }
  assert.equal(keypadUsage('NumpadDecimal','Delete'), 76);
  assert.equal(keypadUsage('NumpadDecimal',','), 133);
  assert.equal(keypadUsage('NumpadDecimal','.'), 99);
  assert.equal(keypadUsage('NumpadComma','.'), 99);
  for (const [i,op] of ['Divide','Multiply','Subtract','Add','Enter'].entries()) {
    assert.equal(hidUsageOfCode('Numpad'+op),84+i);
  }
  assert.equal(hidUsageOfCode('NumpadEqual'), 103);
  assert.equal(hidUsageOfCode('NumLock'), 83);
}

/* Keyboard ordering, repeat, pressed snapshot and drain. */
{
  let now = 100;
  const queue = new KeyboardHostQueue();
  assert.equal(queue.key(Zkp2Action.KeyDown, 4, Zkp2Modifier.Shift, now).status, Zkp2Status.Ok);
  now = 110;
  assert.equal(queue.key(Zkp2Action.KeyDown, 4, 0, now).status, Zkp2Status.Ok);
  now = 120;
  assert.equal(queue.key(Zkp2Action.KeyRepeat, 4, 0, now).status, Zkp2Status.Ok);
  now = 130;
  assert.equal(queue.key(Zkp2Action.KeyUp, 4, 0, now).status, Zkp2Status.Ok);
  const read = queue.read(4);
  assert.equal(read.status, Zkp2Status.Ok);
  assert.deepEqual(read.events.map((event) => event.action), [
    Zkp2Action.KeyDown,
    Zkp2Action.KeyDown,
    Zkp2Action.KeyRepeat,
    Zkp2Action.KeyUp,
  ]);
  const snap = queue.snapshot();
  assert.equal(snap.status, Zkp2Status.Ok);
  assert.equal(snap.sequence, 4);
  assert.deepEqual(snap.pressed, [{ seat: 1, key: 4 }]);
  assert.equal(queue.stats.accepted, 4);
  assert.equal(queue.stats.pushed, 4);
}

/* 64 KiB UTF-8 text commit and chunking of larger pastes without splitting scalars. */
{
  const queue = new KeyboardHostQueue();
  const emoji = "😀".repeat(16384);
  assert.equal(new TextEncoder().encode(emoji).length, 65536);
  assert.equal(queue.textCommit(emoji, 1).status, Zkp2Status.Ok);
  const read = queue.read(1);
  assert.equal(read.events[0].text.length, 65536);
  assert.equal(queue.stats.textEvents, 1);
  assert.equal(queue.stats.textBytes, 65536);

  const big = "中😀a".repeat(30000);
  const chunks = splitTextCommit(big, 65536);
  assert.ok(chunks.length >= 2);
  assert.equal(chunks.join(""), big);
  for (const chunk of chunks) {
    assert.equal(queue.textCommit(chunk).status, Zkp2Status.Ok);
    assert.equal(queue.read(1).events[0].text.length, new TextEncoder().encode(chunk).length);
  }
  assert.equal(queue.stats.textEvents, 1 + chunks.length);
}

/* Composition preview / clear / commit actions preserve order and UTF-8 bytes. */
{
  const queue = new KeyboardHostQueue();
  assert.equal(queue.composePreview("zhong", 10).status, Zkp2Status.Ok);
  assert.equal(queue.composePreview("中", 20).status, Zkp2Status.Ok);
  assert.equal(queue.composeClear(30).status, Zkp2Status.Ok);
  assert.equal(queue.composePreview("你", 40).status, Zkp2Status.Ok);
  assert.equal(queue.textCommit("你好", 50).status, Zkp2Status.Ok);
  const read = queue.read(10);
  assert.equal(read.status, Zkp2Status.Ok);
  assert.deepEqual(read.events.map((event) => event.action), [
    Zkp2Action.ComposePreview,
    Zkp2Action.ComposePreview,
    Zkp2Action.ComposeClear,
    Zkp2Action.ComposePreview,
    Zkp2Action.TextCommit,
  ]);
  assert.equal(new TextDecoder().decode(read.events[1].text), "中");
  assert.equal(read.events[2].text.length, 0);
  assert.equal(new TextDecoder().decode(read.events[4].text), "你好");
}

/* Keyboard backpressure and explicit overflow resync. */
{
  const queue = new KeyboardHostQueue({ events: 1 });
  assert.equal(queue.key(Zkp2Action.KeyDown, 1, 0, 10).status, Zkp2Status.Ok);
  assert.equal(queue.key(Zkp2Action.KeyDown, 2, 0, 20).status, Zkp2Status.Again);
  assert.equal(queue.stats.rejected, 1);
  assert.equal(queue.read(4).events.length, 1);
  assert.equal(queue.reportOverflow(), Zkp2Status.Overflow);
  assert.equal(queue.stats.overflow, 1);
  assert.equal(queue.read(4).status, Zkp2Status.Overflow);
  assert.equal(queue.snapshot().status, Zkp2Status.Ok);
  assert.equal(queue.key(Zkp2Action.KeyUp, 1, 0, 30).status, Zkp2Status.Ok);
}

/* Pointer batch merging: consecutive moves become one event with exact deltas. */
{
  const pointer = new PointerHostQueue();
  const merged = pointer.moveBatch([
    { x: 10, y: 20, time: 10 },
    { x: 15, y: 24, time: 20 },
    { x: 30, y: 20, time: 30 },
  ]);
  assert.equal(merged.status, Zpp2Status.Ok);
  assert.equal(merged.events.length, 1);
  const event = merged.events[0];
  assert.equal(event.x, 30n);
  assert.equal(event.y, 20n);
  assert.equal(event.dx, 30n);
  assert.equal(event.dy, 20n);
  assert.equal(event.time, 30);
  assert.equal(pointer.position.x, 30n);
  assert.equal(pointer.position.y, 20n);
  assert.ok(pointer.stats.merged >= 2);
  assert.equal(pointer.snapshot().active[0].x, 30n);

  /* Button bits, wheel event, identity and repeated move delta. */
  pointer.setPointerIdentity(2, 1, 3);
  assert.equal(pointer.button(1, true, 30, 20, 40).status, Zpp2Status.Ok);
  assert.equal(pointer.position.buttons, 1);
  assert.equal(pointer.button(3, true, 30, 20, 50).status, Zpp2Status.Ok);
  assert.equal(pointer.position.buttons, 5);
  assert.equal(pointer.button(1, false, 30, 20, 60).status, Zpp2Status.Ok);
  assert.equal(pointer.position.buttons, 4);
  const wheel = pointer.wheel(30, 20, -3n, 2n, 70);
  assert.equal(wheel.status, Zpp2Status.Ok);
  assert.equal(wheel.events[0].wheelX, -3n);
  assert.equal(wheel.events[0].wheelY, 2n);
  assert.equal(wheel.events[0].pointer, 2);
  assert.equal(wheel.events[0].epoch, 3);
}

/* Pointer explicit overflow stops delivery until snapshot resync. */
{
  const pointer = new PointerHostQueue({ events: 1 });
  assert.equal(pointer.move(10, 10, 10).status, Zpp2Status.Ok);
  assert.equal(pointer.reportOverflow(), Zpp2Status.Overflow);
  assert.equal(pointer.stats.overflow, 1);
  assert.equal(pointer.move(20, 10, 20).status, Zpp2Status.Overflow);
  assert.equal(pointer.snapshot().status, Zpp2Status.Ok);
  assert.equal(pointer.move(30, 10, 30).status, Zpp2Status.Ok);
}

/* Configurable pointer/text limits are honored by host queues instead of defaults. */
{
  const pointer = new PointerHostQueue({ pointers: 40 });
  assert.equal(pointer.pointersLimit, 40);
  pointer.setPointerIdentity(40, 1, 1);
  const moved = pointer.move(5, 6, 10);
  assert.equal(moved.status, Zpp2Status.Ok);
  assert.equal(moved.events[0].pointer, 40, "pointer identity accepts configured pointer count > 32");
  pointer.setPointerIdentity(41, 1, 1);
  assert.equal(pointer.move(7, 8, 20).events[0].pointer, 40, "out-of-range pointer identity ignored");
  const keyboard = new KeyboardHostQueue({ textBytes: 128 });
  assert.equal(keyboard.textBytesLimit, 128, "keyboard text limit comes from configured queue");
}

console.log("input-host-bridge: ZKP2/ZPP2 live keyboard/pointer queues ok");
