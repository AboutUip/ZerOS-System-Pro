/** Wire.md synchronous service memory checks, shared by task and sandbox address spaces. */
import type { ZerOS as Runtime } from "./ZbinRuntime";
import { ZerOS as Core } from "./Zcp3Core";
import { ProtocolIds, protocolById } from "../../Machine/ProtocolConstants.generated";

const statusTable = protocolById(ProtocolIds.ZXD2)?.tables.find(table => table.name === "Status");
if (statusTable === undefined) throw new Error("missing ZXD2 Status registry");
const statuses = new Set(statusTable.rows.map(row => BigInt(row.code)));
export function isWireStatus(value: bigint): boolean { return statuses.has(value); }

type ZbinRuntimeInstallation = Runtime.Hardware.Cpu.ZbinRuntimeInstallation;
const Zcp3ExecError = Core.Hardware.Cpu.Zcp3ExecError;
const Zcp3Status = Core.Hardware.Cpu.Zcp3Status;
const Zcp3MemoryAccessErrorClass = Core.Hardware.Cpu.Zcp3MemoryAccessError;

export interface Zcp3SvcVector {
  readonly address: bigint;
  readonly length: bigint;
}

const Zcp3BridgeMaxTransferBytes = 1048576n;
const Zcp3BridgeMaxVectors = 64n;

export function zcp3ReadU64(bytes: Uint8Array, at: number): bigint {
  let value = 0n;
  for (let index = 7; index >= 0; index -= 1) {
    value = (value << 8n) | BigInt(bytes[at + index] ?? 0);
  }
  return value;
}

export function zcp3U64Bytes(value: bigint): Uint8Array {
  const out = new Uint8Array(8);
  let current = BigInt.asUintN(64, value);
  for (let index = 0; index < 8; index += 1) {
    out[index] = Number(current & 0xffn);
    current >>= 8n;
  }
  return out;
}

function zcp3RangesOverlap(aStart: bigint, aEnd: bigint, bStart: bigint, bEnd: bigint): boolean {
  return aStart < bEnd && bStart < aEnd;
}

export function zcp3CheckSvcOverlap(
  envelopeAddress: bigint,
  replyAddress: bigint,
  inPointer: bigint,
  inCount: bigint,
  outPointer: bigint,
  outCount: bigint,
  inputs: readonly Zcp3SvcVector[],
  outputs: readonly Zcp3SvcVector[],
): void {
  const envelopeEnd = envelopeAddress + 96n;
  const replyEnd = replyAddress === 0n ? 0n : replyAddress + 64n;
  const inTableEnd = inPointer === 0n ? 0n : inPointer + inCount * 16n;
  const outTableEnd = outPointer === 0n ? 0n : outPointer + outCount * 16n;
  const overlapFail = (detail: string, address: bigint): never => {
    throw new Zcp3ExecError(Zcp3Status.Invalid, `svc overlapping storage: ${detail}`, address);
  };
  if (replyAddress !== 0n) {
    if (zcp3RangesOverlap(replyAddress, replyEnd, envelopeAddress, envelopeEnd)) {
      overlapFail("reply CQ overlaps envelope", replyAddress);
    }
    if (inPointer !== 0n && zcp3RangesOverlap(replyAddress, replyEnd, inPointer, inTableEnd)) {
      overlapFail("reply CQ overlaps input vector table", replyAddress);
    }
    if (outPointer !== 0n && zcp3RangesOverlap(replyAddress, replyEnd, outPointer, outTableEnd)) {
      overlapFail("reply CQ overlaps output vector table", replyAddress);
    }
    for (const input of inputs) {
      if (zcp3RangesOverlap(replyAddress, replyEnd, input.address, input.address + input.length)) {
        overlapFail("reply CQ overlaps input bytes", replyAddress);
      }
    }
  }
  for (let index = 0; index < outputs.length; index += 1) {
    const output = outputs[index];
    if (output === undefined) {
      continue;
    }
    const start = output.address;
    const end = start + output.length;
    if (zcp3RangesOverlap(start, end, envelopeAddress, envelopeEnd)) {
      overlapFail("output bytes overlap envelope", start);
    }
    if (replyAddress !== 0n && zcp3RangesOverlap(start, end, replyAddress, replyEnd)) {
      overlapFail("output bytes overlap reply CQ", start);
    }
    if (inPointer !== 0n && zcp3RangesOverlap(start, end, inPointer, inTableEnd)) {
      overlapFail("output bytes overlap input vector table", start);
    }
    if (outPointer !== 0n && zcp3RangesOverlap(start, end, outPointer, outTableEnd)) {
      overlapFail("output bytes overlap output vector table", start);
    }
    for (const input of inputs) {
      if (zcp3RangesOverlap(start, end, input.address, input.address + input.length)) {
        overlapFail("output bytes overlap input bytes", start);
      }
    }
    for (let other = index + 1; other < outputs.length; other += 1) {
      const next = outputs[other];
      if (next === undefined) {
        continue;
      }
      if (zcp3RangesOverlap(start, end, next.address, next.address + next.length)) {
        overlapFail("output bytes overlap another output", start);
      }
    }
  }
}

export function zcp3TotalVectorBytes(vectors: readonly Zcp3SvcVector[]): bigint {
  let total = 0n;
  for (const vector of vectors) {
    total += vector.length;
  }
  return total;
}

export function zcp3WriteOutputBytes(
  installation: ZbinRuntimeInstallation,
  vectors: readonly Zcp3SvcVector[],
  bytes: Uint8Array,
): number {
  let at = 0;
  for (const vector of vectors) {
    if (at >= bytes.length) {
      break;
    }
    const take = Math.min(bytes.length - at, Number(vector.length));
    if (take > 0) {
      installation.memory.writeRange(vector.address, BigInt(take), bytes.subarray(at, at + take));
      at += take;
    }
  }
  return at;
}

export function zcp3WriteCq(
  installation: ZbinRuntimeInstallation,
  header: readonly bigint[],
  replyAddress: bigint,
  status: number,
  used: bigint,
  detail: bigint,
): void {
  if (replyAddress === 0n) {
    return;
  }
  const cq = new Uint8Array(64);
  for (let index = 0; index < 4; index += 1) {
    cq.set(zcp3U64Bytes(header[index] ?? 0n), index * 8);
  }
  cq.set(zcp3U64Bytes(BigInt(status)), 32);
  cq.set(zcp3U64Bytes(used), 40);
  cq.set(zcp3U64Bytes(detail), 48);
  const timestamp = BigInt(Math.floor(performance.now() * 1000000));
  cq.set(zcp3U64Bytes(timestamp), 56);
  installation.memory.writeRange(replyAddress, 64n, cq);
}

export function zcp3ParseVectors(
  memory: ZbinRuntimeInstallation["memory"],
  pointer: bigint,
  count: bigint,
  write: boolean,
  envelopeAddress: bigint,
): Zcp3SvcVector[] {
  if (count === 0n) {
    if (pointer !== 0n) {
      throw new Zcp3ExecError(Zcp3Status.Invalid, "svc empty vector table pointer must be zero", envelopeAddress);
    }
    return [];
  }
  if (pointer === 0n || (pointer & 7n) !== 0n) {
    throw new Zcp3ExecError(Zcp3Status.Invalid, "svc vector table pointer is not 8-byte aligned", pointer);
  }
  if (count > Zcp3BridgeMaxVectors) {
    throw new Zcp3ExecError(Zcp3Status.Overflow, "svc vector count exceeds the bridge limit", pointer);
  }
  const tableBytes = count * 16n;
  try {
    memory.validateRange(pointer, tableBytes, { read: true, allowDevice: false });
  } catch (error: unknown) {
    if (error instanceof Zcp3MemoryAccessErrorClass) {
      throw new Zcp3ExecError(error.status, `svc vector table: ${error.detail}`, error.address);
    }
    throw error;
  }
  const table = memory.readRange(pointer, tableBytes, { allowDevice: false });
  const vectors: Zcp3SvcVector[] = [];
  let total = 0n;
  const countNumber = Number(count);
  for (let index = 0; index < countNumber; index += 1) {
    const address = zcp3ReadU64(table, index * 16);
    const length = zcp3ReadU64(table, index * 16 + 8);
    if (length === 0n) {
      throw new Zcp3ExecError(Zcp3Status.Invalid, "svc vector length must be positive", address);
    }
    total += length;
    if (total > Zcp3BridgeMaxTransferBytes) {
      throw new Zcp3ExecError(Zcp3Status.Overflow, "svc vector bytes exceed the bridge limit", address);
    }
    try {
      memory.validateRange(address, length, write ? { write: true, allowDevice: false } : { read: true, allowDevice: false });
    } catch (error: unknown) {
      if (error instanceof Zcp3MemoryAccessErrorClass) {
        throw new Zcp3ExecError(error.status, `svc vector buffer: ${error.detail}`, error.address);
      }
      throw error;
    }
    vectors.push({ address, length });
  }
  return vectors;
}

export function zcp3LocalReply(
  installation: ZbinRuntimeInstallation,
  header: readonly bigint[],
  replyAddress: bigint,
  status: number,
  used = 0n,
  detail = 0n,
): number {
  zcp3WriteCq(installation, header, replyAddress, status, used, detail);
  return status;
}
