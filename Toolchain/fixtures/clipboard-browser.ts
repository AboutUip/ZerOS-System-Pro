import { ZerOS as KeyboardRoot } from "../../ZerOS-PRO/Hardware/Display/Host/PublishKeyboard";
import { ZerOS as SealRoot } from "../../ZerOS-PRO/Hardware/Display/Host/DomSeal";
import { ZerOS as InputRoot } from "../../ZerOS-PRO/Hardware/Input/Host/InputRingPage";
import { ZerOS as KeyboardWireRoot } from "../../ZerOS-PRO/Hardware/Keyboard/Structure/InputProtocol";
import { ZerOS as PageRoot } from "../../ZerOS-PRO/Hardware/Clipboard/Host/ClipboardPage";
import { ZerOS as DeviceRoot } from "../../ZerOS-PRO/Hardware/Clipboard/Host/ClipboardDevice";
import { ZerOS as ProtocolRoot } from "../../ZerOS-PRO/Hardware/Clipboard/Structure/ClipboardProtocol";
import { ZerOS as BusRoot } from "../../ZerOS-PRO/Hardware/DeviceBus/Host/DeviceBusPage";
import { ZerOS as LayoutRoot } from "../../ZerOS-PRO/Hardware/DeviceBus/Config/DeviceBusLayout";

const canvas = document.querySelector("canvas")!;
const input = InputRoot.Hardware.Input;
const bus = BusRoot.Hardware.DeviceBus;
const wire = ProtocolRoot.Hardware.Clipboard;
const events: unknown[] = [];
bus.initializeDeviceBus();
const keySlot = bus.hotplugDevice({ className: "input.keyboard", protocol: "ZKP2" });

KeyboardRoot.Hardware.Display.publishKeyboard(canvas, (frame) => {
  const event = KeyboardWireRoot.Hardware.Keyboard.parseKeyboardEvent(frame).event!;
  events.push([event.key, event.action, event.modifiers, new TextDecoder().decode(event.text)]);
  if (!bus.deviceBusHostSend(keySlot.slotId, frame).ok || !bus.deviceBusGuestReceive(keySlot.slotId, 4096).ok) {
    throw new Error("fixture keyboard mailbox did not advance");
  }
});

const slot = bus.hotplugDevice(wire.ClipboardDescriptor);
let notify = (): void => {};
PageRoot.Hardware.Clipboard.openClipboardPage((port, focus) => {
  new DeviceRoot.Hardware.Clipboard.ClipboardDevice(slot.slotId, slot.generation, port, new Int32Array(focus), () => notify());
}, canvas);
SealRoot.Hardware.Display.sealHostPage(canvas);
const h2g = bus.deviceBusRingBaseBit(slot.slotId, "h2g");
const g2h = bus.deviceBusRingBaseBit(slot.slotId, "g2h");
let lease = 0n;

async function until<T>(take: () => T | null): Promise<T> {
  for (;;) {
    const wait = new Promise<void>((resolve) => { notify = resolve; });
    const result = take();
    if (result !== null) return result;
    await wait;
  }
}

async function transact(read: boolean, text = "", confirm = false): Promise<{ status: number; text: string }> {
  input.inputRingWriteWide(g2h + 256, 8, ++lease);
  await until(() => input.inputRingReadWide(h2g + 256, 8) === lease ? true : null);
  input.inputRingWriteWide(h2g + 64, 8, bus.deviceBusRingState(slot.slotId, "h2g")!.producer);
  const body = new TextEncoder().encode(text);
  const op = read ? (confirm ? wire.ClipboardOp.ConfirmRead : wire.ClipboardOp.Read)
    : (confirm ? wire.ClipboardOp.ConfirmWrite : wire.ClipboardOp.Write);
  const header = wire.clipboardHeader(op, lease, 0, read ? 1024 : body.length);
  const bytes = new Uint8Array(header.length + body.length);
  bytes.set(header);
  bytes.set(body, header.length);
  if (!bus.deviceBusGuestSend(slot.slotId, bytes).ok) throw new Error("send failed");
  input.notifyMailboxActivity();
  const reply = await until(() => {
    const data = bus.deviceBusGuestReceive(slot.slotId, 4096);
    return data.ok ? data.bytes : null;
  });
  const parsed = wire.readClipboardHeader(reply);
  if (parsed.id !== lease || parsed.bytes !== BigInt(reply.length - header.length)) throw new Error("invalid result");
  input.inputRingWriteWide(g2h + 256, 8, 0n);
  return { status: Number(parsed.status), text: new TextDecoder().decode(reply.subarray(header.length)) };
}

// A synthetic published display, solely for checking observer addressing and visibility.
const machineLayout = {
  BitsPerByte: 8, SupervisorOriginBits: 0, ConsoleArenaOriginBits: 16000, ConsoleArenaEndBits: 32768,
  ConsoleHeaderBits: 1024, ConsoleRowHeaderBits: 64, ConsoleCellBits: 32, ConsoleAttrBits: 64,
};
const gridMemory = new Uint8Array(4096);
const gridView = new DataView(gridMemory.buffer);
const word = (byte: number, value: number): void => gridView.setBigUint64(byte, BigInt(value), true);
const directory = 2000, base = 2256, stride = 72;
word(1680, directory); word(1688, 1); word(directory, base);
[0x434f4e31, 5, 3, 2, 2, stride].forEach((value, index) => word(base + 8 * index, value));
const row = (index: number, scalars: number[]): void => {
  const at = base + 128 + index * stride;
  gridView.setUint32(at, scalars.length, true);
  scalars.forEach((scalar, column) => gridView.setUint32(at + 8 + 4 * column, scalar, true));
};
row(0, [0x4e2d, 0, 65]); row(1, [88]); row(2, [66]);
async function readKernel(bit: number, count: number): Promise<Uint8Array> {
  return input.inputRingReadSpan(BigInt(bit), count) ?? gridMemory.slice(bit / 8, bit / 8 + count);
}
Object.assign(globalThis, { fixture: {
  events, transact, readKernel, machineLayout, busLayout: LayoutRoot.Hardware.DeviceBus,
  keyboardStats: KeyboardRoot.Hardware.Display.keyboardProtocolStats,
} });
