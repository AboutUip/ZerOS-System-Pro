import { ZerOS as Config } from "../Config/ClockConfig";
import { ZerOS as Registers } from "../Enum/TimerRegister";

const { WordBytes, ZclkMagic, ZclkVersion, U32Max } = Config.Hardware.Clock;
const { Magic, Version, CountHi, RealtimeHi } = Registers.Hardware.Clock.TimerRegister;
const Active = 0;
const Count = 1;
const Realtime = 2;
const Slots = 3;

/** Single writer: the seated board timer. No time source or guest memory here.
 * A signed slot can represent every u32 high half and the unlatched -1 sentinel.
 * Each CPU binding has its own page; a revoked page is never reactivated. */
export class ClockReadPage {
  readonly buffer = new SharedArrayBuffer(Slots * BigInt64Array.BYTES_PER_ELEMENT);
  private readonly words = new BigInt64Array(this.buffer);

  constructor() {
    this.words[Count] = -1n;
    this.words[Realtime] = -1n;
  }

  activate(): void {
    if (Atomics.compareExchange(this.words, Active, 0n, 1n) < 0n) throw new Error("revoked clock page");
  }
  revoke(): void { Atomics.store(this.words, Active, -1n); }

  publish(realtime: boolean, high: number | null): void {
    Atomics.store(this.words, realtime ? Realtime : Count, high === null ? -1n : BigInt(high));
  }
}

export function clockReadView(buffer: SharedArrayBuffer): BigInt64Array | null {
  return buffer.byteLength === Slots * BigInt64Array.BYTES_PER_ELEMENT ? new BigInt64Array(buffer) : null;
}

export function clockReaderRevoked(words: BigInt64Array): boolean {
  return Atomics.load(words, Active) < 0n;
}

/** Null routes through the ordinary MMIO transaction, including high-first
 * reads that must actually sample the device. Low reads always take that path. */
export function readPublishedClock(words: BigInt64Array, offset: number, width: number): bigint | null {
  if (width !== WordBytes || Atomics.load(words, Active) !== 1n) return null;
  if (offset === Magic) return BigInt(ZclkMagic);
  if (offset === Version) return BigInt(ZclkVersion);
  if (offset !== CountHi && offset !== RealtimeHi) return null;
  const high = Atomics.load(words, offset === CountHi ? Count : Realtime);
  return high >= 0n && high <= BigInt(U32Max) && Atomics.load(words, Active) === 1n ? high : null;
}
