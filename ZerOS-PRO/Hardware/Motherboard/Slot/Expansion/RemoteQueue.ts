import { ZerOS as Clock } from "../../../Clock/Bootstrap/HostClock";
import type { ZerOS as Providers } from "./ExpansionProvider";

type Provider = Providers.Hardware.Motherboard.Slot.ExpansionProvider;
interface Response { readonly status: number; readonly bytes: Uint8Array }

/** One Wire.md remote SQ, length tables and concatenated input. Never deserialize pointers. */
export async function offerRemoteQueue(
  binding: NonNullable<Provider["RemoteQueue"]>, tags: Map<number, bigint>, request: Uint8Array, replyMax: number,
  submit: (...args: Parameters<NonNullable<Provider["Queue"]>>) => Promise<Awaited<ReturnType<NonNullable<Provider["Queue"]>>> | null>,
): Promise<Response> {
  const invalid = { status: 1, bytes: new Uint8Array() };
  if (!Number.isSafeInteger(replyMax) || replyMax < 72 || request.length < 104) return invalid;
  const view = new DataView(request.buffer, request.byteOffset, request.byteLength);
  const get = (i: number): bigint => view.getBigUint64(i * 8, true);
  const queue = Number(get(3));
  const tag = get(4);
  const deadline = get(11);
  const count = get(8) + get(10);
  if (get(0) !== BigInt(request.length - 8) || get(1) !== binding.endpoint || get(2) !== binding.generation
    || queue < 1 || queue > binding.queues || tag <= (tags.get(queue) ?? 0n)
    || get(5) > BigInt(Number.MAX_SAFE_INTEGER) || get(6) > BigInt(Number.MAX_SAFE_INTEGER)
    || get(7) !== 0n || get(9) !== 0n || get(12) !== 0n || count > 4096n || 104n + count * 8n > BigInt(request.length)) return invalid;
  let cursor = 104 + Number(count) * 8;
  let capacity = 0;
  const inputs: Uint8Array[] = [];
  const outputs: number[] = [];
  for (let i = 0; i < Number(count); i++) {
    const size = get(13 + i);
    if (size === 0n) return invalid;
    if (i < Number(get(8))) {
      if (size > BigInt(request.length - cursor)) return invalid;
      inputs.push(request.subarray(cursor, cursor + Number(size)));
      cursor += Number(size);
    } else {
      if (size > BigInt(replyMax - 72 - capacity)) return invalid;
      outputs.push(Number(size));
      capacity += Number(size);
    }
  }
  if (cursor !== request.length) return invalid;
  const echo = Uint8Array.from(request.subarray(8, 40));
  tags.set(queue, tag);
  const reply = await submit(queue, Number(get(5)), Number(get(6)), inputs, outputs, deadline);
  if (reply === null || reply.result.length > capacity || (reply.status !== 0 && reply.result.length !== 0)) return invalid;
  const bytes = new Uint8Array(72 + reply.result.length);
  const cq = new DataView(bytes.buffer);
  cq.setBigUint64(0, BigInt(bytes.length - 8), true);
  bytes.set(echo, 8);
  cq.setBigUint64(40, BigInt(reply.status), true);
  cq.setBigUint64(48, BigInt(reply.result.length), true);
  cq.setBigUint64(56, BigInt(reply.detail), true);
  cq.setBigUint64(64, Clock.Hardware.Clock.nowNs(), true);
  bytes.set(reply.result, 72);
  return { status: 0, bytes };
}
