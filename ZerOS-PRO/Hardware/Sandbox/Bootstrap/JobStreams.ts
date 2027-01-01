/** The job's only service authority is a private input stream, output stream and exit. */
import type { ZerOS as Runtime } from "../../Cpu/Native/ZbinRuntime";
import { ZerOS as Core } from "../../Cpu/Native/Zcp3Core";
import { ZerOS as Clock } from "../../Clock/Bootstrap/HostClock";
import {
  zcp3ReadU64, zcp3U64Bytes, zcp3CheckSvcOverlap, zcp3ParseVectors, zcp3TotalVectorBytes,
  zcp3WriteOutputBytes, zcp3LocalReply,
} from "../../Cpu/Native/ServiceWire";

const status = Core.Hardware.Cpu.Zcp3Status;
type Installation = Runtime.Hardware.Cpu.ZbinRuntimeInstallation;

export class JobStreams {
  private input = new Uint8Array(0);
  private cursor = 0;
  private output = new Uint8Array(0);
  private capacity = 0;
  private used = 0;
  private lastTag = 0n;
  private image: Installation | null = null;
  exit: bigint | null = null;
  overflow = false;

  bind(image: Installation, input: Uint8Array, capacity: number): void {
    this.image = image;
    this.input = Uint8Array.from(input);
    this.capacity = capacity;
    // The read-only startup record carries no host handles, argv or environment.
    const entry = image.stackTop;
    if (entry === null) throw new Error("sandbox requires a stack");
    const block = new Uint8Array(64);
    const view = new DataView(block.buffer);
    view.setBigUint64(32, entry + 40n, true);
    for (const offset of [40, 48, 56]) view.setBigUint64(offset, 1n, true);
    image.memory.mapReadOnlySnapshot(entry, block, "sandbox:entry");
    image.core.setRegister(1, entry);
  }

  result(code: bigint): Uint8Array {
    const bytes = new Uint8Array(16 + this.used);
    bytes.set(zcp3U64Bytes(code));
    bytes.set(zcp3U64Bytes(BigInt(this.used)), 8);
    bytes.set(this.output.subarray(0, this.used), 16);
    return bytes;
  }

  release(): void {
    this.input = new Uint8Array(0);
    this.output = new Uint8Array(0);
    this.image = null;
  }

  svc(envelope: Uint8Array, address: bigint): number | null {
    const image = this.image;
    if (image === null) throw new Error("unbound sandbox job");
    const h = Array.from({ length: 12 }, (_, i) => zcp3ReadU64(envelope, 8 * i));
    const [endpoint, generation, queue, tag = 0n, op, object, ip = 0n, ic = 0n, optr = 0n, oc = 0n, deadline = 0n, cq = 0n] = h;
    if (cq === 0n || cq % 8n !== 0n) throw new Error("invalid sandbox CQ");
    image.memory.validateRange(cq, 64n, { write: true, ramOnly: true });
    const inputs = zcp3ParseVectors(image.memory, ip, ic, false, address);
    const outputs = zcp3ParseVectors(image.memory, optr, oc, true, address);
    zcp3CheckSvcOverlap(address, cq, ip, ic, optr, oc, inputs, outputs);
    const reply = (code: number, detail = 0n, data?: Uint8Array): number => {
      const used = data === undefined ? 0 : zcp3WriteOutputBytes(image, outputs, data);
      return zcp3LocalReply(image, h, cq, code, BigInt(used), detail);
    };
    if (endpoint !== 1n || generation !== 1n || queue !== 1n || object !== 0n) return reply(status.Denied);
    if (tag <= this.lastTag) return reply(status.Invalid);
    this.lastTag = tag;
    if (deadline !== 0n && Clock.Hardware.Clock.nowNs() >= deadline) return reply(status.Timeout);
    if (op !== 4n && op !== 7n && op !== 8n) return reply(status.Denied);
    const request = new Uint8Array(Number(zcp3TotalVectorBytes(inputs)));
    let at = 0;
    for (const vector of inputs) {
      request.set(image.memory.readRange(vector.address, vector.length), at);
      at += Number(vector.length);
    }
    const first = zcp3ReadU64(request, 0);
    if (op === 4n) {
      if (request.length !== 8) return reply(status.Invalid);
      this.exit = first;
      return null;
    }
    const count = zcp3ReadU64(request, 8);
    const room = zcp3TotalVectorBytes(outputs);
    if (op === 7n) {
      if (first !== 0n) return reply(status.Denied);
      if (request.length !== 16) return reply(status.Invalid);
      const n = Math.min(Number(count), this.input.length - this.cursor);
      if (room < BigInt(n + 8)) return reply(status.Small, BigInt(n + 8));
      const bytes = new Uint8Array(n + 8);
      bytes.set(zcp3U64Bytes(BigInt(n)));
      bytes.set(this.input.subarray(this.cursor, this.cursor + n), 8);
      this.cursor += n;
      return reply(status.Ok, 0n, bytes);
    }
    if (first !== 1n) return reply(status.Denied);
    if (BigInt(request.length) !== count + 16n) return reply(status.Invalid);
    if (room < 8n) return reply(status.Small, 8n);
    const end = this.used + Number(count);
    if (end > this.capacity) {
      this.overflow = true;
      return null;
    }
    if (end > this.output.length) {
      const grown = new Uint8Array(Math.min(this.capacity, Math.max(end, this.output.length * 2)));
      grown.set(this.output);
      this.output = grown;
    }
    this.output.set(request.subarray(16), this.used);
    this.used = end;
    return reply(status.Ok, 0n, zcp3U64Bytes(count));
  }
}
