/**
 * Driver host bus: DeviceBus v1 shared-page layout, dynamic hotplug/generation,
 * H2G/G2H atomic mailboxes, default virtual keyboard/pointer delivery alongside
 * the legacy ZKP2/ZPP2 input rings, and multi-path shared-page mapping checks.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const { outputFiles } = await build({
  stdin: {
    contents: `export { ZerOS as Layout } from "./Config/InputWireLayout";
      export { ZerOS as Page } from "./Host/InputRingPage";
      export { ZerOS as Publisher } from "./Host/InputWirePublisher";
      export { ZerOS as BusLayout } from "../DeviceBus/Config/DeviceBusLayout";
      export { ZerOS as Bus } from "../DeviceBus/Host/DeviceBusPage";
      export { ZerOS as VirtualInput } from "../DeviceBus/Host/DefaultVirtualInput";
      export { ZerOS as Seats } from "../Motherboard/Seat/DeviceBusSeat";
      export { ZerOS as Protocol } from "../Keyboard/Structure/InputProtocol";
      export { ZerOS as MachineLayout } from "../Machine/MachineLayout.generated";
      export { ZerOS as ApBootLayout } from "../Machine/ApBoot.generated";`,
    resolveDir: path.resolve(here, "../ZerOS-PRO/Hardware/Input"),
    sourcefile: "driver-host-bus-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const L = module.Layout.Hardware.Input;
const Page = module.Page.Hardware.Input;
const { InputWirePublisher } = module.Publisher.Hardware.Input;
const BL = module.BusLayout.Hardware.DeviceBus;
const Bus = module.Bus.Hardware.DeviceBus;
const VirtualInput = module.VirtualInput.Hardware.DeviceBus;
const Seats = module.Seats.Hardware.Motherboard;
const Keyboard = module.Protocol.Hardware.Keyboard;
const Pointer = module.Protocol.Hardware.Pointer;
const Machine = module.MachineLayout.Hardware.Machine;
const ApBoot = module.ApBootLayout.Hardware.Machine.ApBootLayout;

/* ========================================================================== */
/* 1. Layout contract                                                         */
/* ========================================================================== */
assert.equal(L.InputRingBaseBit, 676000000, "legacy input ring base unchanged");
assert.equal(L.InputKeyboardBaseBit, 676000000);
assert.equal(L.InputPointerBaseBit, 701500032);
assert.equal(L.InputPointerEndBit, 704646784);
assert.equal(L.InputRingEndBit, 704646784, "legacy input ring end unchanged");
assert.equal(L.DeviceBusBaseBit, 704646784, "DeviceBus directly follows the input rings");
assert.equal(L.DeviceBusBaseBits, 704646784);
assert.equal(L.DeviceBusBitLength, 2097152, "DeviceBus is 256 KiB");
assert.equal(L.DeviceBusBytes, 262144);
assert.equal(L.DeviceBusEndBit, 706743936);
assert.equal(L.SharedPageBaseBit, L.InputRingBaseBit);
assert.equal(L.SharedPageEndBit, L.DeviceBusEndBit);
assert.equal(L.InputRingPageBytes, 3842992, "shared page covers input rings + DeviceBus");
assert.equal(L.DeviceBusBaseOffsetBytes, 3580848);
assert.ok(L.InputRingPageBytes % 8 === 0, "page size aligned for BigInt64Array");
assert.ok(L.DeviceBusBaseBit % 64 === 0 && L.DeviceBusEndBit % 8 === 0, "DeviceBus bounds aligned");
assert.ok(L.DeviceBusEndBit <= Number(ApBoot.RecordBaseBits), "DeviceBus ends before AP boot record");
assert.ok(L.DeviceBusEndBit <= Machine.NasHoldBits, "DeviceBus ends before NAS hold");

assert.equal(BL.DeviceBusMagic, 0x32534244n);
assert.equal(BL.DeviceBusVersion, 1n);
assert.equal(BL.DeviceBusMaxSlots, 16);
assert.equal(BL.DeviceBusHeaderBit.Magic, 0);
assert.equal(BL.DeviceBusHeaderBit.Version, 64);
assert.equal(BL.DeviceBusHeaderBit.SlotCount, 128);
assert.equal(BL.DeviceBusHeaderBit.HotplugSeq, 192);
assert.equal(BL.DeviceBusSlotBit.TableBase, 1024);
assert.equal(BL.DeviceBusSlotBit.Stride, 4096);
assert.equal(BL.DeviceBusSlotBit.Generation, 0);
assert.equal(BL.DeviceBusSlotBit.State, 64);
assert.equal(BL.DeviceBusSlotBit.ResourceMask, 128);
assert.equal(BL.DeviceBusSlotBit.Reserved, 192);
assert.equal(BL.DeviceBusSlotBit.ClassName, 256);
assert.equal(BL.DeviceBusSlotBit.Vendor, 768);
assert.equal(BL.DeviceBusSlotBit.Device, 1280);
assert.equal(BL.DeviceBusSlotBit.Protocol, 1792);
assert.equal(BL.DeviceBusMailboxBit.Base, 131072);
assert.equal(BL.DeviceBusMailboxBit.SlotStride, 98304);
/* Contract deviation: G2H base is 33792 bits (1024 header + 32768 data) instead
   of the contract's 32768 bits, which would overlap the last 128 bytes of H2G data. */
assert.equal(BL.DeviceBusMailboxBit.ContractSecondRing, 32768);
assert.equal(BL.DeviceBusMailboxBit.SecondRing, 33792);
assert.equal(BL.DeviceBusMailboxByte.SecondRing, 4224);
assert.ok(BL.DeviceBusMailboxBit.SecondRing >= 1024 + 4096 * 8, "G2H header does not overlap H2G payload");
assert.equal(BL.DeviceBusMailboxBit.Producer, 0);
assert.equal(BL.DeviceBusMailboxBit.Consumer, 64);
assert.equal(BL.DeviceBusMailboxBit.Generation, 128);
assert.equal(BL.DeviceBusMailboxBit.Overflow, 192);
assert.equal(BL.DeviceBusMailboxBit.HeaderEnd, 1024);
assert.equal(BL.DeviceBusMailboxBit.DataCapacityBytes, 4096);

/* ========================================================================== */
/* 2. Page bind / header init                                                 */
/* ========================================================================== */
assert.equal(Bus.bindDeviceBusBuffer(new SharedArrayBuffer(L.InputRingPageBytes - 8)), false);
assert.equal(Page.bindInputRingBuffer(new SharedArrayBuffer(L.InputRingPageBytes - 8)), false);
const pageBuffer = new SharedArrayBuffer(L.InputRingPageBytes);
assert.equal(Bus.bindDeviceBusBuffer(pageBuffer), true);
assert.equal(Page.inputRingBuffer(), pageBuffer, "DeviceBus and InputRing share one SAB");
VirtualInput.resetDefaultVirtualInput();
assert.equal(Bus.initializeDeviceBus(), true, "fresh page initializes once");
assert.equal(Bus.initializeDeviceBus(), false, "initialization is idempotent");
let header = Bus.deviceBusHeader();
assert.equal(header.magic, 0x32534244n);
assert.equal(header.version, 1n);
assert.equal(header.slotCount, 16);
assert.equal(header.hotplugSeq, 0n);
const dbBase = L.DeviceBusBaseBit;
assert.equal(Page.inputRingReadWide(dbBase + 0, 8), 0x32534244n, "raw magic at +0 bits LE");
assert.equal(Page.inputRingReadWide(dbBase + 64, 8), 1n, "raw version at +64 bits");
assert.equal(Page.inputRingReadWide(dbBase + 128, 8), 16n, "raw slotCount at +128 bits");
assert.equal(Page.inputRingReadWide(dbBase + 192, 8), 0n, "raw hotplugSeq at +192 bits");
const rawView = new DataView(pageBuffer);
assert.equal(rawView.getBigUint64(L.DeviceBusBaseOffsetBytes + 0, true), 0x32534244n);
assert.equal(rawView.getBigUint64(L.DeviceBusBaseOffsetBytes + 8, true), 1n);
assert.equal(rawView.getBigUint64(L.DeviceBusBaseOffsetBytes + 16, true), 16n);
assert.equal(Page.inputRingReadWide(dbBase + 256, 8), 0n, "reserved header words remain zero");
assert.equal(Page.inputRingReadWide(dbBase + 512, 8), 0n);

/* ========================================================================== */
/* 3. Dynamic slots / generation / hotplug                                    */
/* ========================================================================== */
function readCStringBits(baseBit) {
  const bytes = [];
  for (let i = 0; i < 64 && bytes.length < 64; i += 1) {
    const value = Page.inputRingReadByteAt(baseBit + i * 8);
    if (value === 0) {
      break;
    }
    bytes.push(value);
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

{
  const first = Seats.registerExpansionDeviceSlot(5, {
    className: "net.virtual",
    vendor: "Acme",
    device: "E1000",
    protocol: "ZNET1",
    resourceMask: 1,
  });
  assert.equal(first.ok, true);
  assert.equal(first.code, "ok");
  assert.equal(first.slotId, 5);
  assert.equal(first.generation, 1n);
  assert.equal(first.hotplugSeq, 1n);
  const slotBaseBit = dbBase + 1024 + 5 * 4096;
  assert.equal(Page.inputRingReadWide(slotBaseBit + 0, 8), 1n, "slot generation at +0");
  assert.equal(Page.inputRingReadWide(slotBaseBit + 64, 8), 1n, "slot state present at +64");
  assert.equal(Page.inputRingReadWide(slotBaseBit + 128, 8), 1n, "resourceMask at +128");
  assert.equal(readCStringBits(slotBaseBit + 256), "net.virtual", "class at +256 bits");
  assert.equal(readCStringBits(slotBaseBit + 768), "Acme", "vendor at +768 bits");
  assert.equal(readCStringBits(slotBaseBit + 1280), "E1000", "device at +1280 bits");
  assert.equal(readCStringBits(slotBaseBit + 1792), "ZNET1", "protocol at +1792 bits");
  assert.equal(Page.inputRingReadByteAt(slotBaseBit + 256 + "net.virtual".length * 8), 0, "NUL padded class");
  let slot = Bus.deviceBusSlot(5);
  assert.equal(slot.state, 1);
  assert.equal(slot.generation, 1n);
  assert.equal(slot.resourceMask, 1n);
  assert.equal(slot.class, "net.virtual");
  assert.equal(slot.className, "net.virtual");
  assert.equal(slot.vendor, "Acme");
  assert.equal(slot.device, "E1000");
  assert.equal(slot.protocol, "ZNET1");

  const occupied = Seats.registerExpansionDeviceSlot(5, { className: "other" });
  assert.equal(occupied.ok, false);
  assert.equal(occupied.code, "occupied");
  assert.equal(occupied.generation, 1n);
  assert.equal(Bus.deviceBusHeader().hotplugSeq, 1n, "failed insert does not bump hotplugSeq");

  for (const [slotId, descriptor] of [
    [-1, { className: "x" }],
    [16, { className: "x" }],
    [2, { className: "" }],
    [2, { className: "a".repeat(65) }],
    [2, { className: "ok", protocol: "p".repeat(65) }],
    [2, { className: "ok", resourceMask: -1 }],
    [2, { className: "ok", state: 0 }],
  ]) {
    const bad = Seats.registerExpansionDeviceSlot(slotId, descriptor);
    assert.equal(bad.ok, false, `invalid descriptor rejected (${slotId})`);
    assert.equal(bad.code, "invalid");
  }
  let seq = Bus.deviceBusHeader().hotplugSeq;
  const boundary = Seats.registerExpansionDeviceSlot(2, { className: "c".repeat(64), protocol: "p".repeat(64) });
  assert.equal(boundary.ok, true, "64-byte string fits fixed field without padding");
  assert.equal(boundary.hotplugSeq, seq + 1n);
  assert.equal(Bus.deviceBusSlot(2).className, "c".repeat(64));
  const removedBoundary = Seats.removeExpansionDeviceSlot(2);
  assert.equal(removedBoundary.ok, true);
  assert.equal(removedBoundary.hotplugSeq, seq + 2n);
  seq = removedBoundary.hotplugSeq;

  const updated = Seats.updateExpansionDeviceSlot(5, {
    className: "net.virtual2",
    vendor: "Acme2",
    device: "E2000",
    protocol: "ZNET2",
    resourceMask: 3,
  });
  assert.equal(updated.ok, true);
  assert.equal(updated.generation, 2n);
  assert.equal(updated.hotplugSeq, seq + 1n);
  seq = updated.hotplugSeq;
  slot = Bus.deviceBusSlot(5);
  assert.equal(slot.generation, 2n);
  assert.equal(slot.resourceMask, 3n);
  assert.equal(slot.className, "net.virtual2");
  assert.equal(slot.protocol, "ZNET2");
  assert.equal(Bus.deviceBusRingState(5, "h2g").generation, 2n);
  assert.equal(Bus.deviceBusRingState(5, "g2h").generation, 2n);

  const replaced = Seats.replaceExpansionDeviceSlot(5, { className: "net.virtual3", protocol: "ZNET3" });
  assert.equal(replaced.ok, true);
  assert.equal(replaced.generation, 3n);
  assert.equal(replaced.hotplugSeq, seq + 1n);
  seq = replaced.hotplugSeq;
  const insertedOnEmpty = Seats.replaceExpansionDeviceSlot(6, { className: "test.device", protocol: "T1" });
  assert.equal(insertedOnEmpty.ok, true);
  assert.equal(insertedOnEmpty.generation, 1n);
  assert.equal(insertedOnEmpty.hotplugSeq, seq + 1n);
  seq = insertedOnEmpty.hotplugSeq;
  const removed = Seats.removeExpansionDeviceSlot(6);
  assert.equal(removed.ok, true);
  assert.equal(removed.generation, 2n);
  assert.equal(removed.hotplugSeq, seq + 1n);
  seq = removed.hotplugSeq;
  const slot6 = Bus.deviceBusSlot(6);
  assert.equal(slot6.state, 0);
  assert.equal(slot6.generation, 2n);
  assert.equal(slot6.resourceMask, 0n);
  assert.equal(slot6.className, "");
  assert.equal(Bus.deviceBusRingState(6, "h2g").generation, 2n);
  assert.equal(Bus.deviceBusRingState(6, "h2g").producer, 0n);
  const removeAgain = Seats.removeExpansionDeviceSlot(6);
  assert.equal(removeAgain.ok, false);
  assert.equal(removeAgain.code, "absent");
  assert.equal(Bus.deviceBusHeader().hotplugSeq, seq, "failed removal keeps hotplugSeq");
  const reinserted = Seats.registerExpansionDeviceSlot(6, { className: "test.device", protocol: "T2" });
  assert.equal(reinserted.ok, true);
  assert.equal(reinserted.generation, 3n);
  assert.equal(reinserted.hotplugSeq, seq + 1n);
  seq = reinserted.hotplugSeq;
  const hot = Seats.hotplugExpansionDevice({ className: "video.virtual", protocol: "ZV1" });
  assert.equal(hot.ok, true);
  assert.equal(hot.slotId, 0, "first never-used empty slot chosen");
  assert.equal(hot.hotplugSeq, seq + 1n);
  assert.equal(Seats.removeExpansionDeviceSlot(0).ok, true);
}

/* ========================================================================== */
/* 4. Default virtual keyboard/pointer on dynamic slots                       */
/* ========================================================================== */
function keyboardFrame(sequence, action, key, text = "") {
  const queue = Keyboard.createKeyboardEventQueue();
  const input = { sequence: 1, time: sequence, seat: 1, key, action, modifiers: 0 };
  if (text.length > 0) {
    input.text = text;
  }
  assert.equal(queue.pushBatch([input]).status, Keyboard.Zkp2Status.Ok);
  return Keyboard.serializeKeyboardEvent(queue.read(1).events[0]);
}

function keyboardTextFrame(sequence, text) {
  const queue = Keyboard.createKeyboardEventQueue();
  assert.equal(
    queue.pushBatch([{
      sequence: 1,
      time: sequence,
      seat: 1,
      key: 0,
      action: Keyboard.Zkp2Action.TextCommit,
      modifiers: 0,
      text,
    }]).status,
    Keyboard.Zkp2Status.Ok,
  );
  return Keyboard.serializeKeyboardEvent(queue.read(1).events[0]);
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
  return Pointer.serializePointerEvent(queue.read(1).events[0]);
}

{
  /* Fresh defaults: slot 0 keyboard and slot 1 pointer; slot 0 was used/removed earlier. */
  assert.equal(Seats.registerExpansionDeviceSlot(0, VirtualInput.DefaultVirtualKeyboardDescriptor).ok, true);
  assert.equal(Seats.registerExpansionDeviceSlot(1, VirtualInput.DefaultVirtualPointerDescriptor).ok, true);
  const kbSlot = Bus.deviceBusSlot(0);
  const pSlot = Bus.deviceBusSlot(1);
  assert.equal(kbSlot.state, 1);
  assert.equal(kbSlot.className, "input.keyboard");
  assert.equal(kbSlot.protocol, "ZKP2");
  assert.equal(kbSlot.resourceMask, 1n);
  assert.equal(pSlot.state, 1);
  assert.equal(pSlot.className, "input.pointer");
  assert.equal(pSlot.protocol, "ZPP2");
  assert.equal(pSlot.resourceMask, 1n);
  const seqBefore = Bus.deviceBusHeader().hotplugSeq;
  VirtualInput.ensureDefaultVirtualInputDevices();
  assert.equal(Bus.deviceBusHeader().hotplugSeq, seqBefore, "default ensure idempotent");
  assert.equal(Bus.deviceBusSlot(5).generation, 3n);

  Page.initializeInputRings();
  const oldKb = new InputWirePublisher("keyboard");
  const oldPtr = new InputWirePublisher("pointer");
  const kb1 = keyboardFrame(1, Keyboard.Zkp2Action.KeyDown, 0x04);
  const kb2 = keyboardFrame(2, Keyboard.Zkp2Action.TextCommit, 0, "你好");
  const ptr1 = pointerFrame(1, -512n);

  /* Same host frame goes to the legacy ring and the dynamic H2G mailbox. */
  assert.equal(oldKb.push(kb1), true);
  assert.equal(VirtualInput.publishVirtualKeyboardFrame(kb1), true);
  assert.equal(oldPtr.push(ptr1), true);
  assert.equal(VirtualInput.publishVirtualPointerFrame(ptr1), true);

  const kh = L.InputHeaderOffset;
  assert.equal(Page.inputRingHeaderLoad(L.InputKeyboardBaseOffsetBytes + kh.Producer), 1n, "legacy keyboard ring still publishes");
  assert.equal(Page.inputRingHeaderLoad(L.InputPointerBaseOffsetBytes + kh.Producer), 1n, "legacy pointer ring still publishes");
  const oldDesc = Page.inputRingData().getBigUint64(L.InputKeyboardDescOffsetBytes, true);
  const oldLen = Number(oldDesc >> 32n);
  const oldBytes = Page.inputRingReadSpan(BigInt(L.InputKeyboardArenaBaseBit + Number(oldDesc & 0xffffffffn) * 8), oldLen);
  assert.deepEqual([...oldBytes], [...kb1], "legacy keyboard arena frame unchanged");

  let ring0 = Bus.deviceBusRingState(0, "h2g");
  assert.equal(ring0.generation, Bus.deviceBusSlot(0).generation);
  assert.equal(ring0.producer, BigInt(kb1.length), "keyboard frame delivered once to slot 0 H2G");
  assert.equal(ring0.consumer, 0n);
  assert.equal(ring0.overflow, 0n);
  const kb0Bits = Bus.deviceBusMailboxBaseBit(0) + 1024;
  const rawKb = Page.inputRingReadSpan(BigInt(kb0Bits), kb1.length);
  assert.deepEqual([...rawKb], [...kb1], "H2G mailbox data matches ZKP2 frame exactly");

  const ring1 = Bus.deviceBusRingState(1, "h2g");
  assert.equal(ring1.producer, BigInt(ptr1.length), "pointer frame delivered once to slot 1 H2G");
  const ptr1Bits = Bus.deviceBusMailboxBaseBit(1) + 1024;
  assert.deepEqual([...Page.inputRingReadSpan(BigInt(ptr1Bits), ptr1.length)], [...ptr1]);

  assert.equal(VirtualInput.publishVirtualKeyboardFrame(kb2), true);
  ring0 = Bus.deviceBusRingState(0, "h2g");
  assert.equal(ring0.producer, BigInt(kb1.length + kb2.length));
  const recv1 = Bus.deviceBusGuestReceive(0, kb1.length);
  assert.equal(recv1.ok, true);
  assert.equal(recv1.count, kb1.length);
  assert.deepEqual([...recv1.bytes], [...kb1]);
  assert.equal(Bus.deviceBusRingState(0, "h2g").consumer, BigInt(kb1.length));
  const recv2 = Bus.deviceBusGuestReceive(0, 4096);
  assert.deepEqual([...recv2.bytes], [...kb2]);
  assert.equal(recv2.count, kb2.length);
  assert.equal(Bus.deviceBusGuestReceive(0, 4096).code, "empty");

  /* Malformed frames are rejected without advancing the mailbox. */
  const prodBefore = Bus.deviceBusRingState(0, "h2g").producer;
  assert.equal(VirtualInput.publishVirtualKeyboardFrame(new Uint8Array(55)), false);
  assert.equal(VirtualInput.publishVirtualKeyboardFrame(new Uint8Array(56)), false, "text length field must match");
  assert.equal(VirtualInput.publishVirtualPointerFrame(new Uint8Array(95)), false);
  assert.equal(Bus.deviceBusRingState(0, "h2g").producer, prodBefore);

  /* Removing a default virtual device stops mailbox delivery; legacy ring continues. */
  const removedKb = Seats.removeExpansionDeviceSlot(0);
  assert.equal(removedKb.ok, true);
  assert.equal(Bus.deviceBusRingState(0, "h2g").producer, 0n);
  const kb3 = keyboardFrame(3, Keyboard.Zkp2Action.KeyUp, 0x04);
  assert.equal(VirtualInput.publishVirtualKeyboardFrame(kb3), false, "no delivery while removed");
  assert.equal(Bus.deviceBusRingState(0, "h2g").producer, 0n);
  assert.equal(oldKb.push(kb3), true, "legacy fallback ring still works while device removed");
  assert.equal(Page.inputRingHeaderLoad(L.InputKeyboardBaseOffsetBytes + kh.Producer), 2n);
  const foreign = Seats.registerExpansionDeviceSlot(0, { className: "other.device", protocol: "X" });
  assert.equal(foreign.ok, true);
  assert.equal(VirtualInput.publishVirtualKeyboardFrame(kb3), false, "no delivery to replaced class");
  assert.equal(Bus.deviceBusRingState(0, "h2g").producer, 0n);
  assert.equal(Seats.replaceExpansionDeviceSlot(0, VirtualInput.DefaultVirtualKeyboardDescriptor).ok, true);
  assert.equal(VirtualInput.publishVirtualKeyboardFrame(kb3), true, "delivery resumes after restore");
  assert.equal(Bus.deviceBusRingState(0, "h2g").producer, BigInt(kb3.length));
  assert.equal(Bus.deviceBusGuestReceive(0, 4096).count, kb3.length);
}

/* ========================================================================== */
/* 5. Large keyboard frame streaming across 4 KiB mailbox capacity            */
/* ========================================================================== */
{
  const largeText = "x".repeat(5000);
  const big = keyboardTextFrame(77, largeText);
  assert.equal(big.length, 5056);
  const bigSlot = Bus.deviceBusSlot(0);
  assert.equal(bigSlot.className, "input.keyboard");
  assert.equal(VirtualInput.defaultVirtualInputPendingBytes(), 0);
  const baseProd = Bus.deviceBusRingState(0, "h2g").producer;
  const baseCons = Bus.deviceBusRingState(0, "h2g").consumer;
  assert.equal(baseProd, baseCons);
  assert.equal(VirtualInput.publishVirtualKeyboardFrame(big), true);
  assert.equal(Bus.deviceBusRingState(0, "h2g").producer, baseProd + 4096n, "first chunk fills mailbox capacity");
  assert.equal(Bus.deviceBusRingState(0, "h2g").overflow, 0n, "normal backpressure does not overflow");
  assert.equal(VirtualInput.defaultVirtualInputPendingBytes(), big.length - 4096);
  const first = Bus.deviceBusGuestReceive(0, 4096);
  assert.deepEqual([...first.bytes], [...big.subarray(0, 4096)]);
  assert.equal(VirtualInput.flushDefaultVirtualInput(), big.length - 4096);
  assert.equal(VirtualInput.defaultVirtualInputPendingBytes(), 0);
  assert.equal(Bus.deviceBusRingState(0, "h2g").producer, baseProd + BigInt(big.length));
  const rest = Bus.deviceBusGuestReceive(0, 4096);
  assert.equal(rest.count, big.length - 4096);
  assert.deepEqual([...rest.bytes], [...big.subarray(4096)]);
  const combined = new Uint8Array(first.count + rest.count);
  combined.set(first.bytes, 0);
  combined.set(rest.bytes, first.count);
  assert.deepEqual([...combined], [...big], "reassembled large frame equals original");

  /* Removing the slot while a large frame is pending drops the stale remainder. */
  assert.equal(Bus.deviceBusGuestReceive(0, 4096).code, "empty");
  assert.equal(VirtualInput.publishVirtualKeyboardFrame(big), true);
  assert.ok(VirtualInput.defaultVirtualInputPendingBytes() > 0);
  assert.equal(Seats.removeExpansionDeviceSlot(0).ok, true);
  assert.equal(VirtualInput.flushDefaultVirtualInput(), 0);
  assert.equal(VirtualInput.defaultVirtualInputPendingBytes(), 0);
  assert.equal(Seats.registerExpansionDeviceSlot(0, VirtualInput.DefaultVirtualKeyboardDescriptor).ok, true);
}

/* ========================================================================== */
/* 6. Generic H2G/G2H rings, wrap, overflow, generation checks                */
/* ========================================================================== */
{
  /* Slot 5 holds net.virtual3 gen 3 with mailbox at slot 5. */
  const slotId = 5;
  assert.equal(Bus.deviceBusSlot(slotId).generation, 3n);
  const capacity = 4096;
  const payload = Uint8Array.from({ length: capacity }, (_, index) => (index * 37 + 11) & 0xff);
  const sent = Bus.deviceBusHostSend(slotId, payload);
  assert.equal(sent.ok, true);
  assert.equal(sent.count, capacity);
  assert.equal(Bus.deviceBusRingState(slotId, "h2g").producer, 4096n);
  const full = Bus.deviceBusHostSend(slotId, new Uint8Array([1]));
  assert.equal(full.ok, false);
  assert.equal(full.code, "overflow");
  assert.equal(Bus.deviceBusRingState(slotId, "h2g").producer, 4096n, "overflow does not move producer");
  assert.equal(Bus.deviceBusRingState(slotId, "h2g").overflow, 1n);
  const got = Bus.deviceBusGuestReceive(slotId, capacity);
  assert.equal(got.ok, true);
  assert.deepEqual([...got.bytes], [...payload]);
  assert.equal(Bus.deviceBusRingState(slotId, "h2g").consumer, 4096n);

  /* Wrap around ring end with a full-capacity write at sequence 8192. */
  const wrapped = Bus.deviceBusHostSend(slotId, payload);
  assert.equal(wrapped.ok, true);
  assert.equal(Bus.deviceBusRingState(slotId, "h2g").producer, 8192n);
  assert.equal(Bus.deviceBusRingState(slotId, "h2g").consumer, 4096n);
  const gotWrap = Bus.deviceBusGuestReceive(slotId, capacity);
  assert.deepEqual([...gotWrap.bytes], [...payload], "ring wrap preserves byte order");
  assert.equal(Bus.deviceBusGuestReceive(slotId, capacity).code, "empty");

  /* G2H: guest/kernel producer, host consumer. */
  const reply = Uint8Array.from({ length: 100 }, (_, index) => index);
  const guestSend = Bus.deviceBusGuestSend(slotId, reply);
  assert.equal(guestSend.ok, true);
  assert.equal(Bus.deviceBusRingState(slotId, "g2h").producer, 100n);
  const hostRead = Bus.deviceBusHostReceive(slotId, 40);
  assert.equal(hostRead.ok, true);
  assert.equal(hostRead.count, 40);
  assert.deepEqual([...hostRead.bytes], [...reply.subarray(0, 40)]);
  assert.equal(Bus.deviceBusRingState(slotId, "g2h").consumer, 40n);
  const hostReadRest = Bus.deviceBusHostReceive(slotId, 4096);
  assert.equal(hostReadRest.count, 60);
  assert.deepEqual([...hostReadRest.bytes], [...reply.subarray(40)]);
  assert.equal(Bus.deviceBusHostReceive(slotId, 4096).code, "empty");
  assert.equal(Bus.deviceBusHostReceive(slotId, 4097).code, "invalid");
  assert.equal(Bus.deviceBusGuestSend(slotId, new Uint8Array(capacity).fill(7)).ok, true);
  const gFull = Bus.deviceBusGuestSend(slotId, new Uint8Array([9]));
  assert.equal(gFull.ok, false);
  assert.equal(gFull.code, "overflow");
  assert.equal(Bus.deviceBusRingState(slotId, "g2h").overflow, 1n);
  /* Oversized producer-consumer distance is treated as overflow. */
  const mb = Bus.deviceBusMailboxBaseBit(slotId);
  const g2hBase = mb + BL.DeviceBusMailboxBit.SecondRing;
  const consumerG = Bus.deviceBusRingState(slotId, "g2h").consumer;
  const producerG = Bus.deviceBusRingState(slotId, "g2h").producer;
  assert.equal(producerG - consumerG, 4096n);
  Page.inputRingWriteWide(g2hBase + 0, 8, consumerG + 5000n);
  const stretched = Bus.deviceBusHostReceive(slotId, 4096);
  assert.equal(stretched.ok, false);
  assert.equal(stretched.code, "overflow");
  assert.equal(Bus.deviceBusRingState(slotId, "g2h").overflow, 2n);
  Page.inputRingWriteWide(g2hBase + 0, 8, producerG);
  assert.equal(Bus.deviceBusHostReceive(slotId, 4096).ok, true);
  assert.equal(Bus.deviceBusHostReceive(slotId, 4096).code, "empty");

  /* Stale ring generation rejects both host send and host receive. */
  const gen = Bus.deviceBusSlot(slotId).generation;
  const h2gBase = mb;
  Page.inputRingWriteWide(h2gBase + 128, 8, gen - 1n);
  const staleSend = Bus.deviceBusHostSend(slotId, new Uint8Array([1, 2, 3]));
  assert.equal(staleSend.ok, false);
  assert.equal(staleSend.code, "stale");
  assert.equal(Bus.deviceBusRingState(slotId, "h2g").producer, 8192n, "stale send does not write");
  const staleRecv = Bus.deviceBusGuestReceive(slotId, 4096);
  assert.equal(staleRecv.ok, false);
  assert.equal(staleRecv.code, "stale");
  /* Updating the device resets the generation and re-initializes mailbox headers. */
  const renewed = Seats.updateExpansionDeviceSlot(slotId, {
    className: "net.virtual4",
    protocol: "ZNET4",
    resourceMask: 1,
  });
  assert.equal(renewed.ok, true);
  assert.equal(renewed.generation, gen + 1n);
  assert.equal(Bus.deviceBusRingState(slotId, "h2g").generation, gen + 1n);
  assert.equal(Bus.deviceBusRingState(slotId, "h2g").producer, 0n);
  assert.equal(Bus.deviceBusRingState(slotId, "h2g").consumer, 0n);
  assert.equal(Bus.deviceBusRingState(slotId, "h2g").overflow, 0n);
  assert.equal(Bus.deviceBusHostSend(slotId, Uint8Array.from([4, 5, 6])).ok, true);
  const fresh = Bus.deviceBusGuestReceive(slotId, 4096);
  assert.deepEqual([...fresh.bytes], [4, 5, 6]);
}

/* ========================================================================== */
/* 7. Multi-path shared page mapping                                          */
/* ========================================================================== */
{
  assert.equal(Page.inputRingContainsBit(L.InputRingBaseBit), true);
  assert.equal(Page.inputRingContainsBit(L.InputRingEndBit - 8), true);
  assert.equal(Page.inputRingContainsBit(L.DeviceBusBaseBit), true, "shared page contains DeviceBus base");
  assert.equal(Page.inputRingContainsBit(L.DeviceBusEndBit - 8), true);
  assert.equal(Page.inputRingContainsBit(L.DeviceBusEndBit), false);
  assert.equal(Page.inputRingContainsOctet(L.DeviceBusBaseBit / 8), true);
  assert.equal(Page.inputRingContainsOctet(L.DeviceBusEndBit / 8), false);

  const probe = Uint8Array.from([9, 8, 7, 6, 5, 4, 3, 2, 1, 0]);
  const tailBit = L.DeviceBusBaseBit + 230000 * 8;
  assert.equal(Page.inputRingWriteSpan(BigInt(tailBit), probe), true);
  assert.deepEqual([...Page.inputRingReadSpan(BigInt(tailBit), probe.length)], [...probe]);
  assert.equal(Page.inputRingWriteSpan(BigInt(L.DeviceBusEndBit - 16), new Uint8Array(4)), false);
  assert.equal(Page.inputRingWriteSpan(BigInt(L.DeviceBusEndBit), new Uint8Array(1)), false);
  assert.equal(Page.inputRingReadSpan(BigInt(L.DeviceBusEndBit - 8), 2), null);

  /* Aligned wide access in DeviceBus metadata goes through the shared atomic path. */
  const headerBit = L.DeviceBusBaseBit + 0;
  assert.equal(Page.inputRingReadWide(headerBit, 8), 0x32534244n);
  const emptySlotBase = L.DeviceBusBaseBit + 1024 + 15 * 4096;
  assert.equal(Page.inputRingWriteWide(emptySlotBase + 192, 8, 0n), true);
  assert.equal(Page.inputRingReadWide(emptySlotBase + 192, 8), 0n);
  assert.equal(Page.inputRingReadWide(L.DeviceBusEndBit, 8), null);

  /* All CPU host paths reference the expanded shared page end (legacy ring path intact). */
  const read = (relative) => fs.readFileSync(path.join(repo, relative), "utf8");
  const cpuRuntime = read("ZerOS-PRO/Hardware/Cpu/Bootstrap/CpuRuntime.ts");
  const nativeCore = read("ZerOS-PRO/Hardware/Cpu/Native/NativeCore.ts");
  const cpuSeat = read("ZerOS-PRO/Hardware/Motherboard/Seat/CpuSeat.ts");
  const boardDispatch = read("ZerOS-PRO/Hardware/Motherboard/Host/BoardDispatch.ts");
  const boardRuntime = read("ZerOS-PRO/Hardware/Motherboard/Bootstrap/BoardRuntime.ts");
  const expansionSeat = read("ZerOS-PRO/Hardware/Motherboard/Seat/ExpansionSeat.ts");
  assert.ok(cpuRuntime.includes("SharedPageEndBit") && cpuRuntime.includes("SharedPageBaseBit"));
  assert.ok(nativeCore.includes("SharedPageEndBit") && nativeCore.includes("SharedPageBaseBit"));
  assert.ok(cpuSeat.includes("inputRingContainsBit") && cpuSeat.includes("inputRingBuffer"));
  assert.ok(boardDispatch.includes("publishVirtualKeyboardFrame") && boardDispatch.includes("publishVirtualPointerFrame"));
  assert.ok(boardDispatch.includes("flushVirtualInputFrames"));
  assert.ok(boardRuntime.includes("bootDeviceBus"));
  assert.ok(expansionSeat.includes("bootDeviceBus"));
}

/* ========================================================================== */
/* 8. Snapshot sanity                                                         */
/* ========================================================================== */
{
  const snapshot = Bus.deviceBusSnapshot();
  assert.equal(snapshot.header.magic, 0x32534244n);
  assert.equal(snapshot.slots.length, 16);
  assert.equal(snapshot.mailboxes.length, 16);
  assert.equal(snapshot.slots[0].className, "input.keyboard");
  assert.equal(snapshot.slots[1].className, "input.pointer");
  assert.equal(snapshot.slots[5].className, "net.virtual4");
  assert.equal(snapshot.mailboxes[0].h2g.generation, snapshot.slots[0].generation);
}

/* ========================================================================== */
/* 9. Millisecond-level host performance evidence                             */
/* ========================================================================== */
{
  const now = () => performance.now();
  const percentile = (samples, fraction) => {
    const sorted = [...samples].sort((left, right) => left - right);
    const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1));
    return sorted[index];
  };
  const stats = (samples) => ({
    n: samples.length,
    p50Ms: Number(percentile(samples, 0.5).toFixed(4)),
    p95Ms: Number(percentile(samples, 0.95).toFixed(4)),
    p99Ms: Number(percentile(samples, 0.99).toFixed(4)),
    maxMs: Number(Math.max(...samples).toFixed(4)),
  });

  /* Make sure default slots are present and drained before timing. */
  if (Bus.deviceBusSlot(0).state !== 1) {
    assert.equal(Seats.registerExpansionDeviceSlot(0, VirtualInput.DefaultVirtualKeyboardDescriptor).ok, true);
  }
  if (Bus.deviceBusSlot(1).state !== 1) {
    assert.equal(Seats.registerExpansionDeviceSlot(1, VirtualInput.DefaultVirtualPointerDescriptor).ok, true);
  }
  while (Bus.deviceBusGuestReceive(0, 4096).ok) { /* drain */ }
  while (Bus.deviceBusGuestReceive(1, 4096).ok) { /* drain */ }

  const kbBench = keyboardFrame(1, Keyboard.Zkp2Action.KeyDown, 0x04);
  const ptrBench = pointerFrame(1, 0n);
  const kbPublish = [];
  const kbVisible = [];
  const ptrPublish = [];
  const ptrVisible = [];
  for (let i = 0; i < 900; i += 1) {
    if (i >= 80) {
      const t0 = now();
      const published = VirtualInput.publishVirtualKeyboardFrame(kbBench);
      const t1 = now();
      if (!published) {
        throw new Error("keyboard benchmark publish failed");
      }
      const received = Bus.deviceBusGuestReceive(0, 4096);
      const t2 = now();
      if (received.count !== kbBench.length) {
        throw new Error("keyboard benchmark receive mismatch");
      }
      kbPublish.push(t1 - t0);
      kbVisible.push(t2 - t0);

      const p0 = now();
      const pPublished = VirtualInput.publishVirtualPointerFrame(ptrBench);
      const p1 = now();
      if (!pPublished) {
        throw new Error("pointer benchmark publish failed");
      }
      const pReceived = Bus.deviceBusGuestReceive(1, 4096);
      const p2 = now();
      if (pReceived.count !== ptrBench.length) {
        throw new Error("pointer benchmark receive mismatch");
      }
      ptrPublish.push(p1 - p0);
      ptrVisible.push(p2 - p0);
    }
  }
  const kbPublishStats = stats(kbPublish);
  const kbVisibleStats = stats(kbVisible);
  const ptrPublishStats = stats(ptrPublish);
  const ptrVisibleStats = stats(ptrVisible);

  /* Legacy publisher + DeviceBus mirror, same path as BoardDispatch receive. */
  const oldKb = new InputWirePublisher("keyboard");
  const oldPtr = new InputWirePublisher("pointer");
  const dualPublish = [];
  for (let i = 0; i < 600; i += 1) {
    const t0 = now();
    oldKb.push(kbBench);
    VirtualInput.publishVirtualKeyboardFrame(kbBench);
    oldPtr.push(ptrBench);
    VirtualInput.publishVirtualPointerFrame(ptrBench);
    const t1 = now();
    Bus.deviceBusGuestReceive(0, 4096);
    Bus.deviceBusGuestReceive(1, 4096);
    if (i >= 80) {
      dualPublish.push(t1 - t0);
    }
  }
  const dualPublishStats = stats(dualPublish);

  /* Dynamic hotplug / generation update / removal stays sub-millisecond. */
  const hotplugSamples = [];
  for (let i = 0; i < 650; i += 1) {
    const t0 = now();
    const inserted = Seats.registerExpansionDeviceSlot(7, {
      className: "perf.device",
      vendor: "ZerOS",
      device: `D${i}`,
      protocol: "PERF1",
      resourceMask: 1,
    });
    if (!inserted.ok) {
      throw new Error("hotplug benchmark insert failed");
    }
    const updated = Seats.updateExpansionDeviceSlot(7, {
      className: "perf.device",
      protocol: "PERF2",
      resourceMask: 1,
    });
    if (!updated.ok) {
      throw new Error("hotplug benchmark update failed");
    }
    const removed = Seats.removeExpansionDeviceSlot(7);
    if (!removed.ok) {
      throw new Error("hotplug benchmark remove failed");
    }
    const t1 = now();
    if (i >= 80) {
      hotplugSamples.push(t1 - t0);
    }
  }
  const hotplugStats = stats(hotplugSamples);

  /* Fallback switch: remove default device -> legacy ring still accepts;
     restore default -> mailbox delivery resumes. */
  const fallbackSamples = [];
  for (let i = 0; i < 650; i += 1) {
    const t0 = now();
    const removed = Seats.removeExpansionDeviceSlot(0);
    if (!removed.ok) {
      throw new Error("fallback benchmark remove failed");
    }
    if (VirtualInput.publishVirtualKeyboardFrame(kbBench) !== false) {
      throw new Error("fallback benchmark expected mailbox rejection while removed");
    }
    if (!oldKb.push(kbBench)) {
      throw new Error("legacy fallback ring push failed");
    }
    const restored = Seats.replaceExpansionDeviceSlot(0, VirtualInput.DefaultVirtualKeyboardDescriptor);
    if (!restored.ok) {
      throw new Error("fallback benchmark restore failed");
    }
    if (!VirtualInput.publishVirtualKeyboardFrame(kbBench)) {
      throw new Error("fallback benchmark mailbox resume failed");
    }
    const received = Bus.deviceBusGuestReceive(0, 4096);
    if (received.count !== kbBench.length) {
      throw new Error("fallback benchmark receive mismatch");
    }
    const t1 = now();
    if (i >= 80) {
      fallbackSamples.push(t1 - t0);
    }
  }
  const fallbackStats = stats(fallbackSamples);

  /* Bus restart (rebind page + header init + default virtual slots) on fresh SAB. */
  const restartSamples = [];
  for (let i = 0; i < 8; i += 1) {
    const t0 = now();
    const fresh = new SharedArrayBuffer(L.InputRingPageBytes);
    if (!Bus.bindDeviceBusBuffer(fresh)) {
      throw new Error("restart benchmark bind failed");
    }
    VirtualInput.ensureDefaultVirtualInputDevices();
    if (Bus.deviceBusSlot(0).className !== "input.keyboard" || Bus.deviceBusSlot(1).className !== "input.pointer") {
      throw new Error("restart benchmark defaults missing");
    }
    if (Bus.deviceBusSlot(0).protocol !== "ZKP2" || Bus.deviceBusSlot(1).protocol !== "ZPP2") {
      throw new Error("restart benchmark default protocols missing");
    }
    if (Bus.deviceBusHeader().hotplugSeq !== 2n) {
      throw new Error("fresh bus default boot must insert two devices");
    }
    VirtualInput.ensureDefaultVirtualInputDevices();
    if (Bus.deviceBusHeader().hotplugSeq !== 2n) {
      throw new Error("default ensure must be idempotent");
    }
    restartSamples.push(now() - t0);
  }
  const restartStats = stats(restartSamples);
  /* Restore the original page for any later diagnostics. */
  assert.equal(Bus.bindDeviceBusBuffer(pageBuffer), true);

  /* Host-side default input path is synchronous, allocation-light and has no
     timer/dwell in the hot path; p99 budget is 1 ms for mailbox visibility and
     dual legacy+DeviceBus publish. Hotplug/fallback/restart are budgeted <5 ms
     to absorb shared-VM GC/scheduler tail pauses; typical p99 is well below
     1 ms in the printed evidence. Kernel/driver integrated E2E (claim/recv ->
     inputHub 171 -> consolePoll) must be measured on the merged tree. */
  assert.ok(kbPublishStats.p99Ms <= 1, `keyboard publish p99 ${kbPublishStats.p99Ms} ms > 1 ms`);
  assert.ok(kbVisibleStats.p99Ms <= 1, `keyboard mailbox visibility p99 ${kbVisibleStats.p99Ms} ms > 1 ms`);
  assert.ok(ptrPublishStats.p99Ms <= 1, `pointer publish p99 ${ptrPublishStats.p99Ms} ms > 1 ms`);
  assert.ok(ptrVisibleStats.p99Ms <= 1, `pointer mailbox visibility p99 ${ptrVisibleStats.p99Ms} ms > 1 ms`);
  assert.ok(dualPublishStats.p99Ms <= 1, `legacy+DeviceBus dual publish p99 ${dualPublishStats.p99Ms} ms > 1 ms`);
  assert.ok(hotplugStats.p99Ms <= 5, `hotplug cycle p99 ${hotplugStats.p99Ms} ms > 5 ms`);
  assert.ok(fallbackStats.p99Ms <= 5, `fallback switch cycle p99 ${fallbackStats.p99Ms} ms > 5 ms`);
  assert.ok(restartStats.p99Ms <= 5, `bus restart p99 ${restartStats.p99Ms} ms > 5 ms`);
  console.log("driver-host-bus perf " + JSON.stringify({
    keyboardPublish: kbPublishStats,
    keyboardMailboxVisible: kbVisibleStats,
    pointerPublish: ptrPublishStats,
    pointerMailboxVisible: ptrVisibleStats,
    dualLegacyAndDeviceBusPublish: dualPublishStats,
    hotplugInsertUpdateRemove: hotplugStats,
    fallbackSwitchCycle: fallbackStats,
    busRestartInitDefaults: restartStats,
  }));
}

console.log("driver-host-bus: DeviceBus layout, hotplug, mailboxes, default virtual input and shared-page mapping ok");
