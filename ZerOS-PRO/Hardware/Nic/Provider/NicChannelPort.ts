import { ZerOS as RuntimeRoot } from "../Bootstrap/NicRuntime";
import type { ZerOS as SessionRoot } from "../Bootstrap/NicWireSession";
import { ZerOS as ConfigRoot } from "../Config/NicConfig";
import { ZerOS as WireRoot } from "../Structure/NicWire";

const runtime = RuntimeRoot.Hardware.Nic;
const wire = WireRoot.Hardware.Nic;
const config = ConfigRoot.Hardware.Nic.NicConfig;
type Session = SessionRoot.Hardware.Nic.NicWireSession;

export const ChannelReplyMax = 65576;
export const ChannelSubmit = 1;
export const ChannelPoll = 2147483648;
export const ChannelCancel = 4;
export const ChannelReady = 5;
const Attach = 256n;
const Invalid = (): Uint8Array<ArrayBuffer> => wire.encodeNicErrorReply(wire.NicWireStatus.Invalid);

interface AttachOptions {
  name: string;
  rx: bigint;
  tx: bigint;
}

interface PortLease extends AttachOptions {
  generation: number;
  session: Session | null;
  bound: boolean;
  pending: boolean;
  reply: Uint8Array<ArrayBuffer> | null;
}

function attachOptions(request: Uint8Array<ArrayBuffer>): AttachOptions | null {
  if (request.length < 25 || request.length > 64) return null;
  const fields = new DataView(request.buffer, request.byteOffset, request.byteLength);
  const rx = fields.getBigUint64(8, true);
  const tx = fields.getBigUint64(16, true);
  if (rx < 1n || tx < 1n || rx > config.ZNC2Queues || tx > config.ZNC2Queues) return null;
  const name = new TextDecoder().decode(request.subarray(24));
  const udp = /^udp:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3}):(\d{1,5})$/.exec(name);
  if (udp !== null) {
    const octets = udp.slice(1, 5).map(Number);
    const port = Number(udp[5]);
    if (octets.some(octet => octet > 255) || octets.every(octet => octet === 0)
        || octets.every(octet => octet === 255) || port < 1 || port > 65535) return null;
    return { name: `udp:${octets.join(".")}:${String(port)}`, rx, tx };
  }
  if (name === "radio" || name === "loopback" || name === "virtual" || /^virtual:[a-z0-9_-]{1,32}$/i.test(name)) {
    return { name: name.toLowerCase(), rx, tx };
  }
  return null;
}

export class NicChannelPort {
  private lease: PortLease | null = null;

  reset(): void {
    const previous = this.lease;
    this.lease = null;
    previous?.session?.close();
  }

  cancel(generation: number): void {
    const lease = this.lease;
    if (lease?.generation !== generation) return;
    this.reset();
  }

  submit(input: Uint8Array): boolean {
    if (input.length < 16 || input.length > ChannelReplyMax + 16) return false;
    const generation = Number(new DataView(input.buffer, input.byteOffset, input.byteLength).getBigUint64(0, true));
    if (!Number.isInteger(generation) || generation < 1 || generation > 0x7fffffff) return false;
    const lease = this.lease ??= {
      generation, session: null, bound: false, pending: false, reply: null, name: "radio", rx: 1n, tx: 1n,
    };
    if (lease.generation !== generation || lease.pending || lease.reply !== null) return false;
    lease.pending = true;
    void this.transact(lease, Uint8Array.from(input.subarray(8))).catch(() => {
      lease.session?.close();
      lease.session = null;
      lease.bound = false;
      return wire.encodeNicErrorReply(wire.NicWireStatus.Lost);
    }).then(reply => {
      if (this.lease === lease) {
        lease.reply = reply.length <= ChannelReplyMax ? reply : wire.encodeNicErrorReply(wire.NicWireStatus.Fault);
        lease.pending = false;
      }
    });
    return true;
  }

  take(generation: number, limit: number): Uint8Array {
    const lease = this.lease;
    if (lease?.generation !== generation || lease.reply === null || lease.reply.length > limit) {
      return new Uint8Array();
    }
    const reply = lease.reply;
    lease.reply = null;
    return reply;
  }

  ready(generation: number): number {
    const lease = this.lease;
    return lease !== null && lease.generation === generation ? lease.reply?.length ?? 0 : 0;
  }

  private async transact(lease: PortLease, bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
    const op = new DataView(bytes.buffer).getBigUint64(0, true);
    if (op === Attach) {
      const options = attachOptions(bytes);
      if (options === null) return Invalid();
      if (options.name !== lease.name || options.rx !== lease.rx || options.tx !== lease.tx) {
        lease.session?.close();
        lease.session = null;
        lease.bound = false;
        Object.assign(lease, options);
      }
      const link = await this.link(lease);
      if (link.link?.up !== true) return wire.encodeNicErrorReply(link.status === 0 ? wire.NicWireStatus.Lost : link.status);
      const reply = new Uint8Array(56);
      const words = new DataView(reply.buffer);
      const kind = lease.name === "radio" ? config.WireRadio : lease.name === "loopback" ? config.WireLoopback
        : lease.name.startsWith("udp:") ? config.WireUdp : config.WireVirtual;
      words.setBigUint64(8, BigInt(kind), true);
      words.setBigUint64(16, lease.rx, true);
      words.setBigUint64(24, lease.tx, true);
      words.setBigUint64(32, link.link.mtu, true);
      words.setBigUint64(40, link.link.mac, true);
      words.setBigUint64(48, kind === config.WireRadio ? 1n : 0n, true);
      return reply;
    }

    let request: WireRoot.Hardware.Nic.NicRequest;
    try { request = wire.decodeNicRequest(bytes); } catch { return Invalid(); }
    if (request.op === wire.NicOpLink) {
      const reply = await this.link(lease);
      return reply.link === null ? wire.encodeNicErrorReply(reply.status) : wire.encodeNicLinkReply(reply.link);
    }
    if (!lease.bound || lease.session?.isOpen !== true) return wire.encodeNicErrorReply(wire.NicWireStatus.Closed);
    if (request.op === wire.NicOpTxQueue && (request.queue < 1n || request.queue > lease.tx)) return Invalid();
    if (request.op === wire.NicOpRxQueue && (request.queue < 1n || request.queue > lease.rx)) return Invalid();
    if (request.op === wire.NicOpStatsQueue && (request.queue < 1n || request.queue > (lease.rx > lease.tx ? lease.rx : lease.tx))) return Invalid();
    if ("waitMs" in request && (request.waitMs ?? 0n) > 60000n) return Invalid();
    if ("limit" in request && (request.limit < 1n || request.limit > 65560n)) return Invalid();
    if ((request.op === wire.NicOpRx || request.op === wire.NicOpRxQueue) && (request.waitMs ?? 0n) > 0n) {
      const deadline = performance.now() + Number(request.waitMs);
      while (this.lease === lease) {
        const slice = Math.max(0, Math.min(25, Math.ceil(deadline - performance.now())));
        const chunk = wire.encodeNicRequest({ ...request, waitMs: slice });
        const reply = await this.session(lease).request(chunk, BigInt(slice));
        if (new DataView(reply.buffer).getBigUint64(0, true) !== BigInt(wire.NicWireStatus.Again) || slice === 0) return reply;
      }
      return wire.encodeNicErrorReply(wire.NicWireStatus.Lost);
    }
    return this.session(lease).request(bytes);
  }

  private session(lease: PortLease): Session {
    return lease.session ??= runtime.createChannelSession(lease.name === "radio" ? "radio:data" : lease.name, lease.rx, lease.tx);
  }

  private async link(lease: PortLease): Promise<WireRoot.Hardware.Nic.NicLinkReply> {
    const reply = await this.session(lease).link();
    lease.bound = reply.link?.up === true;
    if (reply.link !== null) {
      const limit = 65552 - (reply.link.internal ? 0 : 14);
      return { ...reply, link: { ...reply.link, mtu: reply.link.mtu > BigInt(limit) ? BigInt(limit) : reply.link.mtu } };
    }
    return reply;
  }
}
