/**
 * G2 guest input wire host: ZKP2/ZPP2 ring publication through the shared
 * InputRingPage. Verifies ready gating, descriptor/arena layout, pointer slot
 * layout, producer publication and overflow reporting.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const { outputFiles } = await build({
  stdin: {
    contents: `export { ZerOS as Layout } from "./Config/InputWireLayout";
      export { ZerOS as Page } from "./Host/InputRingPage";
      export { ZerOS as Publisher } from "./Host/InputWirePublisher";
      export { ZerOS as Protocol } from "../Keyboard/Structure/InputProtocol";
      export { ZerOS as MachineLayout } from "../Machine/MachineLayout.generated";
      export { ZerOS as ApBootLayout } from "../Machine/ApBoot.generated";`,
    resolveDir: path.resolve(here, "../ZerOS-PRO/Hardware/Input"),
    sourcefile: "input-wire-host-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const L = module.Layout.Hardware.Input;
const Machine = module.MachineLayout.Hardware.Machine;
const ApBoot = module.ApBootLayout.Hardware.Machine.ApBootLayout;
const inputwireMr = fs.readFileSync(path.resolve(here, "../ZerOS-PRO/Kernel/Fs/inputwire.mr"), "utf8");

/* G3-R regression: the input ring overlay must stay outside the dynamic
   console arena and other reserved supervisor memory. The earlier hardcoded
   range sat inside ConsoleArenaOrigin..End, so scrollback growth overwrote the
   keyboard ring header and permanently desynchronised event sequences. */
assert.ok(L.InputRingBaseBit >= Machine.ConsoleArenaEndBits
  || L.InputRingEndBit <= Machine.ConsoleArenaOriginBits, "input ring does not overlap console arena");
assert.ok(L.InputRingBaseBit >= Machine.WindowLimitBits, "input ring lives in the free supervisor tail after WindowLimit");
assert.ok(L.InputRingEndBit <= Number(ApBoot.RecordBaseBits), "input ring ends before the AP boot record");
assert.ok(L.InputRingEndBit <= Machine.NasHoldBits, "input ring ends before NAS hold");
assert.ok(L.InputRingBaseBit % 64 === 0 && L.InputRingEndBit % 8 === 0, "input ring bounds are aligned");
assert.ok(L.InputRingEndBit - L.InputRingBaseBit <= L.InputRingPageBytes * 8, "input ring page covers the ring bounds");
const mrValue = (name) => {
  const match = new RegExp(`const long ${name} = (\\d+)L;`).exec(inputwireMr);
  assert.ok(match !== null, `inputwire.mr defines ${name}`);
  return Number(match[1]);
};
assert.equal(mrValue("InputRingBaseBits"), L.InputRingBaseBit, "guest input ring base matches host");
assert.equal(mrValue("InputKbdBaseBits"), L.InputKeyboardBaseBit, "guest keyboard ring base matches host");
assert.equal(mrValue("InputKbdDescBaseBits"), L.InputKeyboardDescBaseBit, "guest keyboard descriptor base matches host");
assert.equal(mrValue("InputKbdArenaBaseBits"), L.InputKeyboardArenaBaseBit, "guest keyboard arena base matches host");
assert.equal(mrValue("InputKbdEndBits"), L.InputKeyboardEndBit, "guest keyboard end matches host");
assert.equal(mrValue("InputPointerBaseBits"), L.InputPointerBaseBit, "guest pointer ring base matches host");
assert.equal(mrValue("InputPointerEventBits"), L.InputPointerEventsBaseBit, "guest pointer event base matches host");
assert.equal(mrValue("InputPointerEndBits"), L.InputPointerEndBit, "guest pointer end matches host");
const Page = module.Page.Hardware.Input;
const { InputWirePublisher } = module.Publisher.Hardware.Input;
const Keyboard = module.Protocol.Hardware.Keyboard;
const Pointer = module.Protocol.Hardware.Pointer;
const { serializeKeyboardEvent } = Keyboard;
const { serializePointerEvent } = Pointer;

function resetHeader(baseOffset, magic, param) {
  const h = L.InputHeaderOffset;
  Page.inputRingHeaderStore(baseOffset + h.Magic, magic);
  Page.inputRingHeaderStore(baseOffset + h.Generation, 1n);
  Page.inputRingHeaderStore(baseOffset + h.Events, 4096n);
  Page.inputRingHeaderStore(baseOffset + h.Param, param);
  Page.inputRingHeaderStore(baseOffset + h.Producer, 0n);
  Page.inputRingHeaderStore(baseOffset + h.Consumer, 0n);
  Page.inputRingHeaderStore(baseOffset + h.Overflow, 0n);
  Page.inputRingHeaderStore(baseOffset + h.OverflowCount, 0n);
  Page.inputRingHeaderStore(baseOffset + h.Invalid, 0n);
  Page.inputRingHeaderStore(baseOffset + h.Ready, 1n);
}

function keyboardFrame(time, action, key, text = "") {
  const queue = Keyboard.createKeyboardEventQueue();
  const input = { sequence: 1, time, seat: 1, key, action, modifiers: 0 };
  if (text.length > 0) input.text = text;
  assert.equal(queue.pushBatch([input]).status, Keyboard.Zkp2Status.Ok);
  return serializeKeyboardEvent(queue.read(1).events[0]);
}

function pointerFrame(sequence, wheelY) {
  const queue = Pointer.createPointerEventQueue();
  assert.equal(
    queue.pushBatch([{
      sequence,
      time: sequence,
      pointer: 1,
      output: 1,
      epoch: 1,
      x: 256n,
      y: 512n,
      dx: 0n,
      dy: 0n,
      wheelX: 0n,
      wheelY,
      buttons: 0,
    }]).status,
    Pointer.Zpp2Status.Ok,
  );
  return serializePointerEvent(queue.read(1).events[0]);
}

/* Keyboard ring: frames are queued until ready, then published with descriptor+arena. */
{
  const h = L.InputHeaderOffset;
  Page.inputRingHeaderStore(L.InputKeyboardBaseOffsetBytes + h.Magic, 0n);
  Page.inputRingHeaderStore(L.InputKeyboardBaseOffsetBytes + h.Ready, 0n);
  const pushed = [];
  const publisher = new InputWirePublisher("keyboard", { onPushed: (frame) => pushed.push(frame) });
  const frame = keyboardFrame(1, Keyboard.Zkp2Action.TextCommit, 0, "你好");
  assert.equal(publisher.push(frame), false);
  assert.equal(publisher.pendingCount, 1);
  resetHeader(L.InputKeyboardBaseOffsetBytes, L.InputMagicKeyboard, L.InputHeaderTextBytes);
  assert.equal(publisher.flush(), 1);
  assert.equal(publisher.pendingCount, 0);
  assert.equal(pushed.length, 1);
  assert.equal(Page.inputRingHeaderLoad(L.InputKeyboardBaseOffsetBytes + h.Producer), 1n);
  assert.equal(Page.inputRingHeaderLoad(L.InputKeyboardBaseOffsetBytes + h.Consumer), 0n);
  const desc = Page.inputRingData().getBigUint64(L.InputKeyboardDescOffsetBytes, true);
  const offset = Number(desc & 0xffffffffn);
  const length = Number(desc >> 32n);
  assert.equal(offset, 0);
  assert.equal(length, frame.length);
  const stored = Page.inputRingReadSpan(
    BigInt(L.InputKeyboardArenaBaseBit + offset * 8),
    length,
  );
  assert.deepEqual([...stored], [...frame]);
  Page.inputRingHeaderStore(L.InputKeyboardBaseOffsetBytes + h.Consumer, 1n);
  const frame2 = keyboardFrame(2, Keyboard.Zkp2Action.KeyDown, 0x28);
  assert.equal(publisher.push(frame2), true);
  const desc2 = Page.inputRingData().getBigUint64(L.InputKeyboardDescOffsetBytes + 8, true);
  assert.equal(Number(desc2 & 0xffffffffn), 0);
  assert.equal(Number(desc2 >> 32n), frame2.length);
  assert.equal(Page.inputRingHeaderLoad(L.InputKeyboardBaseOffsetBytes + h.Producer), 2n);
}

/* Pointer ring: fixed 96-byte slots and wheel values preserved. */
{
  const h = L.InputHeaderOffset;
  resetHeader(L.InputPointerBaseOffsetBytes, L.InputMagicPointer, L.InputHeaderPointers);
  const pushed = [];
  const publisher = new InputWirePublisher("pointer", { onPushed: (frame) => pushed.push(frame) });
  const frame = pointerFrame(1, -512n);
  assert.equal(publisher.push(frame), true);
  assert.equal(pushed.length, 1);
  assert.equal(Page.inputRingHeaderLoad(L.InputPointerBaseOffsetBytes + h.Producer), 1n);
  const slot = Page.inputRingReadSpan(BigInt(L.InputPointerEventsBaseBit), 96);
  assert.deepEqual([...slot], [...frame]);
  assert.equal(new DataView(slot.buffer, slot.byteOffset, 96).getBigInt64(80, true), -512n);
  assert.equal(publisher.push(new Uint8Array(95)), false);
}

/* Queue full reports OVERFLOW explicitly and stops advancing producer. */
{
  const h = L.InputHeaderOffset;
  resetHeader(L.InputKeyboardBaseOffsetBytes, L.InputMagicKeyboard, L.InputHeaderTextBytes);
  Page.inputRingHeaderStore(L.InputKeyboardBaseOffsetBytes + h.Producer, 4096n);
  Page.inputRingHeaderStore(L.InputKeyboardBaseOffsetBytes + h.Consumer, 0n);
  const publisher = new InputWirePublisher("keyboard");
  const frame = keyboardFrame(4097, Keyboard.Zkp2Action.KeyDown, 0x04);
  assert.equal(publisher.push(frame), false);
  assert.equal(Page.inputRingHeaderLoad(L.InputKeyboardBaseOffsetBytes + h.Producer), 4096n);
  assert.equal(Page.inputRingHeaderLoad(L.InputKeyboardBaseOffsetBytes + h.Overflow), 1n);
  assert.equal(Page.inputRingHeaderLoad(L.InputKeyboardBaseOffsetBytes + h.OverflowCount), 1n);
  assert.equal(publisher.statistics.overflow, 1);
}

/* Pre-ready queue drops a malformed frame and still publishes the valid one. */
{
  const h = L.InputHeaderOffset;
  Page.inputRingHeaderStore(L.InputKeyboardBaseOffsetBytes + h.Magic, 0n);
  Page.inputRingHeaderStore(L.InputKeyboardBaseOffsetBytes + h.Ready, 0n);
  const publisher = new InputWirePublisher("keyboard");
  assert.equal(publisher.push(new Uint8Array(20)), false);
  const valid = keyboardFrame(1, Keyboard.Zkp2Action.KeyDown, 0x04);
  assert.equal(publisher.push(valid), false);
  assert.equal(publisher.pendingCount, 2);
  resetHeader(L.InputKeyboardBaseOffsetBytes, L.InputMagicKeyboard, L.InputHeaderTextBytes);
  assert.equal(publisher.flush(), 1);
  assert.equal(publisher.pendingCount, 0);
  assert.equal(Page.inputRingHeaderLoad(L.InputKeyboardBaseOffsetBytes + h.Producer), 1n);
  const desc = Page.inputRingData().getBigUint64(L.InputKeyboardDescOffsetBytes, true);
  assert.equal(Number(desc >> 32n), valid.length);
  assert.equal(publisher.statistics.dropped, 1);
}

/* Malformed frame while ready is rejected without moving Producer. */
{
  const h = L.InputHeaderOffset;
  resetHeader(L.InputKeyboardBaseOffsetBytes, L.InputMagicKeyboard, L.InputHeaderTextBytes);
  const publisher = new InputWirePublisher("keyboard");
  assert.equal(publisher.push(new Uint8Array(55)), false);
  assert.equal(Page.inputRingHeaderLoad(L.InputKeyboardBaseOffsetBytes + h.Producer), 0n);
  assert.equal(publisher.push(new Uint8Array(56 + L.InputKeyboardTextBytes + 1)), false);
  assert.equal(Page.inputRingHeaderLoad(L.InputKeyboardBaseOffsetBytes + h.Producer), 0n);
  assert.equal(publisher.statistics.dropped, 2);
}

/* Consumer ahead of Producer looks not-ready and retries instead of writing. */
{
  const h = L.InputHeaderOffset;
  resetHeader(L.InputKeyboardBaseOffsetBytes, L.InputMagicKeyboard, L.InputHeaderTextBytes);
  Page.inputRingHeaderStore(L.InputKeyboardBaseOffsetBytes + h.Producer, 1n);
  Page.inputRingHeaderStore(L.InputKeyboardBaseOffsetBytes + h.Consumer, 2n);
  const publisher = new InputWirePublisher("keyboard");
  const frame = keyboardFrame(2, Keyboard.Zkp2Action.KeyDown, 0x04);
  assert.equal(publisher.push(frame), false);
  assert.equal(publisher.pendingCount, 1);
  assert.equal(Page.inputRingHeaderLoad(L.InputKeyboardBaseOffsetBytes + h.Producer), 1n);
  Page.inputRingHeaderStore(L.InputKeyboardBaseOffsetBytes + h.Consumer, 1n);
  assert.equal(publisher.flush(), 1);
  assert.equal(Page.inputRingHeaderLoad(L.InputKeyboardBaseOffsetBytes + h.Producer), 2n);
}

/* Pointer ring overflow stops publication and counts the overflow. */
{
  const h = L.InputHeaderOffset;
  resetHeader(L.InputPointerBaseOffsetBytes, L.InputMagicPointer, L.InputHeaderPointers);
  Page.inputRingHeaderStore(L.InputPointerBaseOffsetBytes + h.Producer, 4096n);
  Page.inputRingHeaderStore(L.InputPointerBaseOffsetBytes + h.Consumer, 0n);
  const publisher = new InputWirePublisher("pointer");
  assert.equal(publisher.push(pointerFrame(1, 0n)), false);
  assert.equal(Page.inputRingHeaderLoad(L.InputPointerBaseOffsetBytes + h.Producer), 4096n);
  assert.equal(Page.inputRingHeaderLoad(L.InputPointerBaseOffsetBytes + h.Overflow), 1n);
  assert.equal(Page.inputRingHeaderLoad(L.InputPointerBaseOffsetBytes + h.OverflowCount), 1n);
}

/* initializeInputRings is idempotent and preserves producer/consumer counters. */
{
  const h = L.InputHeaderOffset;
  assert.equal(Page.bindInputRingBuffer(new SharedArrayBuffer(L.InputRingPageBytes)), true);
  Page.initializeInputRings();
  assert.equal(Page.inputRingHeaderLoad(L.InputKeyboardBaseOffsetBytes + h.Magic), L.InputMagicKeyboard);
  assert.equal(Page.inputRingHeaderLoad(L.InputKeyboardBaseOffsetBytes + h.Ready), 1n);
  assert.equal(Page.inputRingHeaderLoad(L.InputPointerBaseOffsetBytes + h.Magic), L.InputMagicPointer);
  assert.equal(Page.inputRingHeaderLoad(L.InputPointerBaseOffsetBytes + h.Ready), 1n);
  Page.inputRingHeaderStore(L.InputKeyboardBaseOffsetBytes + h.Producer, 7n);
  Page.inputRingHeaderStore(L.InputKeyboardBaseOffsetBytes + h.Consumer, 5n);
  Page.inputRingHeaderStore(L.InputKeyboardBaseOffsetBytes + h.OverflowCount, 2n);
  Page.inputRingHeaderStore(L.InputKeyboardBaseOffsetBytes + h.Ready, 0n);
  Page.initializeInputRings();
  assert.equal(Page.inputRingHeaderLoad(L.InputKeyboardBaseOffsetBytes + h.Producer), 7n);
  assert.equal(Page.inputRingHeaderLoad(L.InputKeyboardBaseOffsetBytes + h.Consumer), 5n);
  assert.equal(Page.inputRingHeaderLoad(L.InputKeyboardBaseOffsetBytes + h.OverflowCount), 2n);
  assert.equal(Page.inputRingHeaderLoad(L.InputKeyboardBaseOffsetBytes + h.Ready), 1n);
}

console.log("input-wire-host: ZKP2/ZPP2 shared ring publisher ok");
