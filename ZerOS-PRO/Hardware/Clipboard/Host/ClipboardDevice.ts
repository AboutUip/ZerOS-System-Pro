import { ZerOS as BusRoot } from "../../DeviceBus/Host/DeviceBusPage";
import { ZerOS as LayoutRoot } from "../../DeviceBus/Config/DeviceBusLayout";
import { ZerOS as InputRoot } from "../../Input/Host/InputRingPage";
import { ZerOS as WireRoot } from "../Structure/ClipboardProtocol";

export namespace ZerOS.Hardware.Clipboard {
  const Bus = BusRoot.Hardware.DeviceBus;
  const Layout = LayoutRoot.Hardware.DeviceBus;
  const Input = InputRoot.Hardware.Input;
  const Wire = WireRoot.Hardware.Clipboard;
  const Status = Wire.ClipboardStatus;
  type Status = WireRoot.Hardware.Clipboard.ClipboardStatus;
  type Header = WireRoot.Hardware.Clipboard.ClipboardHeader;
  type Reply = WireRoot.Hardware.Clipboard.ClipboardReply;
  type Call = WireRoot.Hardware.Clipboard.ClipboardCall;
  const Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const Empty = new Uint8Array(0);

  interface Transaction {
    readonly headerBytes: Uint8Array;
    readonly serial: number;
    readonly deadline: number;
    readonly timer: ReturnType<typeof setTimeout>;
    header: Header | null;
    body: Uint8Array;
    offset: number;
    phase: "header" | "body" | "browser" | "reply" | "done";
    response: readonly Uint8Array[];
    segment: number;
  }

  /** The only host consumer/producer of this slot's byte streams. */
  export class ClipboardDevice {
    private readonly words = Input.inputRingWords();
    private readonly generationIndex: number;
    private readonly leaseIndex: number;
    private readonly ackIndex: number;
    private transaction: Transaction | null = null;
    private focusEpoch: number;
    private lease = 0n;
    private serial = 0;
    private stopped = false;

    public constructor(
      private readonly slot: number,
      private generation: bigint,
      private readonly page: MessagePort,
      private readonly focus: Int32Array,
      private readonly wakeGuest: () => void,
    ) {
      const index = (bit: number): number => (bit - Bus.deviceBusPageBaseBit()) / 64;
      this.generationIndex = index(Bus.deviceBusSlotBaseBit(slot));
      this.leaseIndex = index(Bus.deviceBusRingBaseBit(slot, "g2h") + 256);
      this.ackIndex = index(Bus.deviceBusRingBaseBit(slot, "h2g") + 256);
      this.focusEpoch = Atomics.load(focus, 0);
      page.onmessage = (event: MessageEvent<Reply | null>): void => {
        this.syncScope();
        if (event.data !== null) this.complete(event.data);
        Input.notifyMailboxActivity();
      };
      void this.run();
    }

    public stop(): void {
      this.stopped = true;
      this.clearTransaction();
      this.page.close();
      Input.notifyMailboxActivity();
    }

    private clearTransaction(): void {
      if (this.transaction !== null) {
        clearTimeout(this.transaction.timer);
        if (this.transaction.phase === "browser") this.page.postMessage(null);
      }
      this.transaction = null;
    }

    private resetSlot(): void {
      this.clearTransaction();
      if (BigInt.asUintN(64, Atomics.load(this.words, this.generationIndex)) !== this.generation) {
        this.stop();
        return;
      }
      const next = Bus.updateDevice(this.slot, Wire.ClipboardDescriptor);
      if (!next.ok) {
        this.stop();
        return;
      }
      this.generation = next.generation;
      this.lease = 0n;
      this.wakeGuest();
    }

    private syncScope(): boolean {
      if (this.stopped) return false;
      if (BigInt.asUintN(64, Atomics.load(this.words, this.generationIndex)) !== this.generation) {
        this.stop();
        return false;
      }
      const focus = Atomics.load(this.focus, 0);
      if (focus !== this.focusEpoch) {
        this.focusEpoch = focus;
        this.resetSlot();
        return false;
      }
      const lease = Atomics.load(this.words, this.leaseIndex);
      if (lease !== this.lease) {
        this.clearTransaction();
        // Until ack, the new owner cannot publish; discard only the retired owner's input.
        Bus.deviceBusHostReceive(this.slot, Layout.DeviceBusMailboxByte.CapacityBytes);
        this.lease = lease;
        Atomics.store(this.words, this.ackIndex, lease);
        this.wakeGuest();
      }
      return lease !== 0n;
    }

    private async run(): Promise<void> {
      for (;;) {
        const observed = Input.mailboxActivity();
        if (this.syncScope()) this.pump();
        if (this.stopped) return;
        await Input.waitMailboxActivity(observed);
      }
    }

    private start(): Transaction {
      const serial = ++this.serial;
      const timer = setTimeout((): void => {
        if (!this.syncScope() || this.transaction?.serial !== serial) return;
        if (this.transaction.phase === "browser") {
          this.page.postMessage(null);
          this.respond(this.transaction, Status.Expired);
          Input.notifyMailboxActivity();
        } else if (this.transaction.phase !== "done") {
          this.resetSlot(); // A partly consumed frame cannot be replaced in-place.
        }
      }, Wire.ClipboardTimeoutMs);
      return {
        headerBytes: new Uint8Array(Wire.ClipboardHeaderBytes), serial,
        deadline: Date.now() + Wire.ClipboardTimeoutMs, timer,
        header: null, body: Empty, offset: 0, phase: "header", response: [], segment: 0,
      };
    }

    private pump(): void {
      let work = this.transaction;
      if (work === null) {
        const chunk = Bus.deviceBusHostReceive(this.slot, Wire.ClipboardHeaderBytes);
        if (!chunk.ok) return;
        this.transaction = work = this.start();
        work.headerBytes.set(chunk.bytes);
        work.offset = chunk.count;
        this.wakeGuest();
      }
      if (work.phase === "header" && this.fill(work, work.headerBytes)) {
        const header = work.header = Wire.readClipboardHeader(work.headerBytes);
        work.offset = 0;
        if (header.magic !== Wire.ClipboardMagic || header.version !== Wire.ClipboardVersion
          || header.id === 0n || header.status !== 0n
          || (!Wire.clipboardReadOp(header.op) && header.op !== Wire.ClipboardOp.Write && header.op !== Wire.ClipboardOp.ConfirmWrite)) {
          this.respond(work, Status.Invalid);
        } else if (header.bytes > BigInt(Wire.ClipboardTextLimit)) {
          this.respond(work, Status.TooLarge);
        } else {
          work.phase = "body";
          if (!Wire.clipboardReadOp(header.op)) work.body = new Uint8Array(Number(header.bytes));
        }
      }
      if (work.phase === "body" && this.fill(work, work.body)) this.callBrowser(work);
      if (work.phase === "reply") this.flush(work);
    }

    private fill(work: Transaction, buffer: Uint8Array): boolean {
      while (work.offset < buffer.length) {
        const chunk = Bus.deviceBusHostReceive(this.slot, Math.min(buffer.length - work.offset, Layout.DeviceBusMailboxByte.CapacityBytes));
        if (!chunk.ok) return false;
        buffer.set(chunk.bytes, work.offset);
        work.offset += chunk.count;
        this.wakeGuest();
      }
      return true;
    }

    private callBrowser(work: Transaction): void {
      if (!this.syncScope() || this.transaction !== work || work.header === null) return;
      if ((this.focusEpoch & 1) === 0) {
        this.respond(work, Status.Stale);
        return;
      }
      let text: string;
      try {
        text = Decoder.decode(work.body);
      } catch {
        this.respond(work, Status.Invalid);
        return;
      }
      work.body = Empty;
      work.phase = "browser";
      const call: Call = {
        serial: work.serial, focus: this.focusEpoch, deadline: work.deadline,
        words: this.words, generationIndex: this.generationIndex, leaseIndex: this.leaseIndex,
        generation: BigInt.asIntN(64, this.generation), lease: this.lease,
        read: Wire.clipboardReadOp(work.header.op),
        confirm: work.header.op === Wire.ClipboardOp.ConfirmRead || work.header.op === Wire.ClipboardOp.ConfirmWrite,
        capacity: Number(work.header.bytes), text,
      };
      this.page.postMessage(call);
    }

    private complete(reply: Reply): void {
      const work = this.transaction;
      if (work?.phase !== "browser" || reply.serial !== work.serial || work.header === null) return;
      const max = Wire.clipboardReadOp(work.header.op) ? Number(work.header.bytes) : 0;
      if (Date.now() >= work.deadline) this.respond(work, Status.Expired);
      else if (reply.bytes.length > max) this.respond(work, Status.Invalid);
      else this.respond(work, reply.status, reply.bytes);
    }

    private respond(work: Transaction, status: Status, bytes = Empty): void {
      work.phase = "reply";
      work.offset = 0;
      work.response = [Wire.clipboardHeader(Wire.ClipboardOp.Result, work.header?.id ?? 0n, status, bytes.length), bytes];
    }

    private flush(work: Transaction): void {
      let bytes = work.response[work.segment];
      while (bytes !== undefined) {
        if (!this.syncScope() || this.transaction !== work) return;
        if (work.offset < bytes.length) {
          const pushed = Bus.deviceBusHostSendPartial(this.slot, bytes.subarray(work.offset));
          if (!pushed.ok) return;
          work.offset += pushed.count;
          this.wakeGuest();
          if (work.offset < bytes.length) return;
        }
        work.offset = 0;
        work.segment += 1;
        bytes = work.response[work.segment];
      }
      work.phase = "done";
      work.response = [];
      clearTimeout(work.timer);
    }
  }
}
