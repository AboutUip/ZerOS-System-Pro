/**
 * @module ZerOS.Hardware.Expansion.Zxd2Device
 * @description ZXD2 BAR 参考设备：寄存器、BAR 内 SQ/CQ、门铃和完成中断
 *
 * 不读客机 RAM，也不调用 MemoryLink。SQ/CQ/输入/结果都在 BAR 自己的
 * 64 KiB 页里，因此门铃处理可以安全地异步离开 MemoryLink 事务。
 */

import { ZerOS as ConfigRoot } from "../Config/Zxd2Config";
import { ZerOS as RegRoot } from "../Enum/Zxd2Register";
import { ZerOS as IommuConfigRoot } from "../../Iommu/Config/IommuConfig";
import { ZerOS as MapPerm } from "../../Iommu/Enum/MapPerm";
import { ZerOS as CtrlBit } from "../../Iommu/Enum/CtrlBit";
import { ZerOS as InvalidateBit } from "../../Iommu/Enum/InvalidateBit";
import { ZerOS as IommuRegister } from "../../Iommu/Enum/IommuRegister";
import { ZerOS as LookupHost } from "../../Dma/Host/IommuLookup";
import { ZerOS as MapHit } from "../../Dma/Enum/MapHit";
import type { ZerOS as IommuDeviceRoot } from "../../Iommu/Structure/IommuDevice";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Expansion {
      const BarSizeBytes = ConfigRoot.Hardware.Expansion.BarSizeBytes;
      const WordBytes = ConfigRoot.Hardware.Expansion.WordBytes;
      const MmioBits = ConfigRoot.Hardware.Expansion.MmioBits;
      const Depth = ConfigRoot.Hardware.Expansion.Depth;
      const SqBytes = ConfigRoot.Hardware.Expansion.SqBytes;
      const CqBytes = ConfigRoot.Hardware.Expansion.CqBytes;
      const InputBytes = ConfigRoot.Hardware.Expansion.InputBytes;
      const ResultBytes = ConfigRoot.Hardware.Expansion.ResultBytes;
      const Magic = ConfigRoot.Hardware.Expansion.Magic;
      const Abi = ConfigRoot.Hardware.Expansion.Abi;
      const Endpoint = ConfigRoot.Hardware.Expansion.Endpoint;
      const Generation = ConfigRoot.Hardware.Expansion.Generation;
      const QueueCount = ConfigRoot.Hardware.Expansion.QueueCount;
      const Caps = ConfigRoot.Hardware.Expansion.CapsSq
        | ConfigRoot.Hardware.Expansion.CapsCq
        | ConfigRoot.Hardware.Expansion.CapsIrq
        | ConfigRoot.Hardware.Expansion.CapsAsync;
      const BulkBase = ConfigRoot.Hardware.Expansion.BulkBase;
      const BulkBytes = ConfigRoot.Hardware.Expansion.BulkBytes;
      const LeaseDeviceId = ConfigRoot.Hardware.Expansion.LeaseDeviceId;
      const LeasePaBase = ConfigRoot.Hardware.Expansion.LeasePaBase;
      const BigBytes = ConfigRoot.Hardware.Expansion.BigLeaseBytes;
      const BigPaBase = ConfigRoot.Hardware.Expansion.BigLeasePaBase;
      const PageBytes = IommuConfigRoot.Hardware.Iommu.PageBytes;
      const createIommuLookup = LookupHost.Hardware.Dma.createIommuLookup;
      const IrqBaseLine = ConfigRoot.Hardware.Expansion.IrqBaseLine;
      const IrqLineCount = ConfigRoot.Hardware.Expansion.IrqLineCount;
      const Reg = RegRoot.Hardware.Expansion.Zxd2Register;
      const QueueField = RegRoot.Hardware.Expansion.Zxd2QueueField;
      const Fault = RegRoot.Hardware.Expansion.Zxd2Fault;
      const MapPermBoth = MapPerm.Hardware.Iommu.MapPerm.Both;
      const IommuReg = IommuRegister.Hardware.Iommu.IommuRegister;
      const CtrlEnable = CtrlBit.Hardware.Iommu.CtrlBit.Enable;
      const InvalidateDomain = InvalidateBit.Hardware.Iommu.InvalidateBit.Domain;
      const HitOk = MapHit.Hardware.Dma.MapHit.Ok;

      type IommuDevice = IommuDeviceRoot.Hardware.Iommu.IommuDevice;

      export interface Zxd2MmioResult {
        readonly ok: boolean;
        readonly value: number;
        readonly fault: string;
      }

      export interface Zxd2QueueReply {
        readonly status: number;
        readonly detail: number;
        readonly result: Uint8Array;
      }

      export type Zxd2Queue = (
        queue: number,
        op: number,
        object: number,
        inputs: readonly Uint8Array[],
        outputs: readonly number[],
      ) => Promise<Zxd2QueueReply>;

      export interface Zxd2DeviceOptions {
        readonly queue?: Zxd2Queue;
        readonly onLevel?: (line: number, high: boolean) => void;
        readonly iommu?: IommuDevice | undefined;
        /** 全机单调纳秒；默认 performance.now 折 ns，测试可注入。 */
        readonly nowNs?: () => bigint;
      }

      export interface Zxd2Device {
        read(offset: number, bits: number): Zxd2MmioResult;
        write(offset: number, bits: number, value: number): Zxd2MmioResult;
        lineAsserted(): boolean;
        irqLine(): number;
        /** 等已经排队的门铃处理完。自检用；客机靠 IRQ/CQ 等待。 */
        settle(): Promise<void>;
      }

      function ok(value = 0): Zxd2MmioResult {
        return { ok: true, value, fault: "" };
      }

      function fault(message: string): Zxd2MmioResult {
        return { ok: false, value: 0, fault: message };
      }

      function u64(view: DataView, offset: number): bigint {
        return view.getBigUint64(offset, true);
      }

      function small(value: bigint): number | null {
        if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
          return null;
        }
        return Number(value);
      }

      function empty(): Uint8Array {
        return new Uint8Array(0);
      }

      export function createZxd2Device(options: Zxd2DeviceOptions = {}): Zxd2Device {
        const bar = new Uint8Array(BarSizeBytes);
        const view = new DataView(bar.buffer);
        const nowNs = options.nowNs ?? ((): bigint => BigInt(Math.floor(performance.now() * 1000000)));
        const QueueSlots = QueueCount + 1;
        const sqTails: number[] = new Array<number>(QueueSlots).fill(0);
        const cqTails: number[] = new Array<number>(QueueSlots).fill(0);
        const cqHeads: number[] = new Array<number>(QueueSlots).fill(0);
        let irqMask = 0;
        let pending = 0;
        const queueSqBase = (queue: number): number => Reg.SqRing + queue * Reg.SqRingStride;
        const queueCqBase = (queue: number): number => Reg.CqRing + queue * Reg.CqRingStride;
        const queueResultBase = (queue: number): number => Reg.ResultRing + queue * Reg.ResultRingStride;
        function totalPending(): number {
          let sum = 0;
          for (let queue = 0; queue < QueueSlots; queue += 1) {
            sum += (cqTails[queue] ?? 0) - (cqHeads[queue] ?? 0);
          }
          return sum;
        }
        function refreshLines(): void {
          pending = totalPending();
          for (let queue = 0; queue < QueueSlots && queue < IrqLineCount; queue += 1) {
            const active = irqMask === 0 && ((cqTails[queue] ?? 0) > (cqHeads[queue] ?? 0));
            options.onLevel?.(IrqBaseLine + queue, active);
          }
        }

        function recomputePending(): void {
          refreshLines();
        }
        let completed = 0;
        let error = 0;
        let lastStatus = 0;
        let idle: Promise<void> = Promise.resolve();
        let leaseDomain = -1;
        let leaseIova = 0;
        let leaseActive = false;
        let leaseLookup: ReturnType<typeof createIommuLookup> | null = null;
        let bigBuffer: Uint8Array | null = null;
        let bigLookup: ReturnType<typeof createIommuLookup> | null = null;
        let bigIova = 0;
        let bigHeadLo = 0;
        let bigTailLo = 0;

        function teardownLease(): void {
          const iommu = options.iommu;
          if (leaseDomain >= 0 && iommu !== undefined) {
            iommu.write(IommuReg.InvalidateDomain, 32, leaseDomain);
            iommu.write(IommuReg.Invalidate, 32, InvalidateDomain);
            iommu.releaseTables(leaseDomain);
            iommu.unbind(leaseDomain);
          }
          leaseDomain = -1;
          leaseIova = 0;
          leaseActive = false;
          leaseLookup = null;
          bigBuffer = null;
          bigLookup = null;
          bigIova = 0;
          bigHeadLo = 0;
          bigTailLo = 0;
        }

        function acquireLease(): boolean {
          if (leaseActive) {
            return true;
          }
          if (leaseDomain >= 0) {
            leaseActive = true;
            return true;
          }
          const iommu = options.iommu;
          if (iommu === undefined) {
            return false;
          }
          const ctrl = iommu.read(IommuReg.Ctrl, 32);
          if (ctrl.ok) {
            iommu.write(IommuReg.Ctrl, 32, (ctrl.value | CtrlEnable) >>> 0);
          }
          const bound = iommu.bind(LeaseDeviceId);
          if (!bound.ok) {
            return false;
          }
          const domain = bound.domain;
          const allocated = iommu.alloc(domain, BulkBytes);
          if (!allocated.ok) {
            iommu.unbind(domain);
            return false;
          }
          const iova = allocated.iova;
          const pages = new Map<number, Uint8Array>();
          for (let page = 0; page < BulkBytes / PageBytes; page += 1) {
            const pa = LeasePaBase + page * PageBytes;
            const bytes = bar.subarray(BulkBase + page * PageBytes, BulkBase + (page + 1) * PageBytes);
            const mapped = iommu.map(domain, iova + page * PageBytes, pa, MapPermBoth);
            if (!mapped.ok) {
              iommu.write(IommuReg.InvalidateDomain, 32, domain);
              iommu.write(IommuReg.Invalidate, 32, InvalidateDomain);
              iommu.releaseTables(domain);
              iommu.unbind(domain);
              return false;
            }
            pages.set(pa, bytes);
          }
          const lookup = createIommuLookup(iommu, domain, pages);
          const check = lookup(iova, BulkBytes, false, true);
          if (check.hit !== HitOk || check.span === null) {
            iommu.write(IommuReg.InvalidateDomain, 32, domain);
            iommu.write(IommuReg.Invalidate, 32, InvalidateDomain);
            iommu.releaseTables(domain);
            iommu.unbind(domain);
            return false;
          }
          leaseDomain = domain;
          leaseIova = iova;
          leaseLookup = lookup;
          leaseActive = true;
          return true;
        }

        function writeLease(bytes: Uint8Array): boolean {
          if (!leaseActive || leaseLookup === null) {
            return false;
          }
          if (bytes.length === 0) {
            return true;
          }
          const looked = leaseLookup(leaseIova, bytes.length, false, true);
          if (looked.hit !== HitOk || looked.span === null) {
            return false;
          }
          looked.span.bytes.set(bytes);
          return true;
        }

        function ensureBigLease(): boolean {
          if (bigLookup !== null) {
            return true;
          }
          if (leaseDomain < 0 && !acquireLease()) {
            return false;
          }
          const iommu = options.iommu;
          if (iommu === undefined || leaseDomain < 0) {
            return false;
          }
          const allocated = iommu.alloc(leaseDomain, BigBytes);
          if (!allocated.ok) {
            return false;
          }
          const iova = allocated.iova;
          const buffer = new Uint8Array(BigBytes);
          const pages = new Map<number, Uint8Array>();
          const pageCount = BigBytes / PageBytes;
          for (let page = 0; page < pageCount; page += 1) {
            const pa = BigPaBase + page * PageBytes;
            const bytes = buffer.subarray(page * PageBytes, (page + 1) * PageBytes);
            const mapped = iommu.map(leaseDomain, iova + page * PageBytes, pa, MapPermBoth);
            if (!mapped.ok) {
              return false;
            }
            pages.set(pa, bytes);
          }
          const lookup = createIommuLookup(iommu, leaseDomain, pages);
          const check = lookup(iova, BigBytes, false, true);
          if (check.hit !== HitOk || check.span === null) {
            return false;
          }
          bigBuffer = buffer;
          bigLookup = lookup;
          bigIova = iova;
          return true;
        }

        function fillBigLease(pattern: number): boolean {
          if (!ensureBigLease() || bigLookup === null || bigBuffer === null) {
            return false;
          }
          const whole = bigLookup(bigIova, BigBytes, false, true);
          if (whole.hit !== HitOk || whole.span === null) {
            return false;
          }
          whole.span.bytes.fill(pattern & 0xff);
          const head = bigLookup(bigIova, 4, true, false);
          const tail = bigLookup(bigIova + BigBytes - 4, 4, true, false);
          if (head.hit !== HitOk || head.span === null || tail.hit !== HitOk || tail.span === null) {
            return false;
          }
          const readLo = (bytes: Uint8Array): number => (bytes[0] ?? 0)
            + ((bytes[1] ?? 0) * 256)
            + ((bytes[2] ?? 0) * 65536)
            + ((bytes[3] ?? 0) * 16777216);
          bigHeadLo = readLo(head.span.bytes);
          bigTailLo = readLo(tail.span.bytes);
          return true;
        }

        function writeBigLease(bytes: Uint8Array): boolean {
          if (!ensureBigLease() || bigLookup === null) {
            return false;
          }
          if (bytes.length > BigBytes) {
            return false;
          }
          const whole = bigLookup(bigIova, bytes.length, false, true);
          if (whole.hit !== HitOk || whole.span === null) {
            return false;
          }
          whole.span.bytes.set(bytes);
          const head = bigLookup(bigIova, 4, true, false);
          const tail = bigLookup(bigIova + bytes.length - 4, 4, true, false);
          if (head.hit !== HitOk || head.span === null || tail.hit !== HitOk || tail.span === null) {
            return false;
          }
          const readLo = (value: Uint8Array): number => (value[0] ?? 0)
            + ((value[1] ?? 0) * 256)
            + ((value[2] ?? 0) * 65536)
            + ((value[3] ?? 0) * 16777216);
          bigHeadLo = readLo(head.span.bytes);
          bigTailLo = readLo(tail.span.bytes);
          return true;
        }

        function setError(code: number): void {
          error = code;
        }

        function putCq(queue: number, tag: bigint, status: number, detail: number, result: Uint8Array, bulk = false, forcedUsed = -1): void {
          const slot = (cqTails[queue] ?? 0) % Depth;
          const at = queueCqBase(queue) + slot * CqBytes;
          const used = forcedUsed >= 0 ? forcedUsed : bulk ? result.length : Math.min(result.length, ResultBytes);
          view.setBigUint64(at + 0, BigInt(Endpoint), true);
          view.setBigUint64(at + 8, BigInt(Generation), true);
          view.setBigUint64(at + 16, BigInt(queue), true);
          view.setBigUint64(at + 24, tag, true);
          view.setBigUint64(at + 32, BigInt(status), true);
          view.setBigUint64(at + 40, BigInt(used), true);
          view.setBigUint64(at + 48, BigInt(detail), true);
          view.setBigUint64(at + 56, nowNs(), true);
          const resultAt = queueResultBase(queue) + slot * ResultBytes;
          bar.fill(0, resultAt, resultAt + ResultBytes);
          if (!bulk) {
            for (let i = 0; i < used; i += 1) {
              bar[resultAt + i] = result[i] ?? 0;
            }
          }
          cqTails[queue] = (cqTails[queue] ?? 0) + 1;
          completed += 1;
          lastStatus = status;
          refreshLines();
        }

        async function process(queueIndex: number, index: number): Promise<void> {
          let tag = 0n;
          try {
            const at = queueSqBase(queueIndex) + (index % Depth) * SqBytes;
            const endpoint = u64(view, at);
            const generation = u64(view, at + 8);
            const queueRaw = u64(view, at + 16);
            tag = u64(view, at + 24);
            const opRaw = u64(view, at + 32);
            const objectRaw = u64(view, at + 40);
            const inPtrRaw = u64(view, at + 48);
            const inCountRaw = u64(view, at + 56);
            const outPtrRaw = u64(view, at + 64);
            const outCountRaw = u64(view, at + 72);
            const deadline = u64(view, at + 80);
            const queue = small(queueRaw);
            const op = small(opRaw);
            const object = small(objectRaw);
            const inPtr = small(inPtrRaw);
            const inCount = small(inCountRaw);
            const outPtr = small(outPtrRaw);
            const outCount = small(outCountRaw);
            // ZNP2 volumeUsage has an empty request. An empty vector table
            // has no backing address and must not be read from the BAR.
            const volumeQuery = queue !== 0 && op === 30;
            const badCommon = endpoint !== BigInt(Endpoint) || generation !== BigInt(Generation)
              || queue === null || queue !== queueIndex || queue < 0 || queue > QueueCount
              || tag < 1n || op === null || object === null
              || inPtr === null || inCount === null || outPtr === null || outCount === null
              || (volumeQuery ? object !== 0 || inCount !== 0 || inPtr !== 0 : inPtr < Reg.InputRing);
            if (badCommon) {
              setError(1);
              putCq(queueIndex, tag, 1, 0, empty());
              return;
            }
            /* 绝对期限：尚未调用后端的项到期直接终态 TIMEOUT，不产生输出副作用。 */
            if (deadline > 0n && nowNs() >= deadline) {
              setError(13);
              putCq(queueIndex, tag, 13, 0, empty());
              return;
            }
            const inputs: Uint8Array[] = [];
            let outputs: number[] = [];
            let bulk = false;
            if (queue === 0) {
              if (outPtr !== 0 || outCount > 64 || op < 1 || op > 4 || inCount < 1 || inCount > 64
                || inPtr + inCount * 8 > Reg.InputRing + InputBytes) {
                setError(1);
                putCq(queueIndex, tag, 1, 0, empty());
                return;
              }
              for (let i = 0; i < inCount; i += 1) {
                const offset = inPtr + i * 8;
                inputs.push(bar.slice(offset, offset + 8));
              }
              outputs = op === 3 || op === 4 ? [8] : [];
            } else {
              /* 数据队列 1..8：NAS 数据操作，inPtr/inCount 是输入字节区间。
                 outPtr=1 时 outCount 是 IOMMU 租约 bulk 窗的字节数。 */
              /* 不接 NAS 的参考验证 op 15：单请求填充并校验 512 MiB IOMMU 大租约。 */
              if (op === 15) {
                if (inCount !== 8 || outPtr !== 0 || outCount !== 0
                  || inPtr + 8 > Reg.InputRing + InputBytes) {
                  setError(1);
                  putCq(queueIndex, tag, 1, 0, empty());
                  return;
                }
                const pattern = bar[inPtr] ?? 0;
                if (!fillBigLease(pattern)) {
                  setError(14);
                  putCq(queueIndex, tag, 14, 0, empty(), false, 0);
                  return;
                }
                putCq(queueIndex, tag, 0, 0, empty(), false, BigBytes);
                return;
              }
              if ((!volumeQuery && inCount < 1) || inCount > InputBytes
                || inPtr + inCount > Reg.InputRing + InputBytes
                || (outPtr !== 0 && outPtr !== 1)) {
                setError(1);
                putCq(queueIndex, tag, 1, 0, empty());
                return;
              }
              bulk = outPtr === 1;
              if (bulk) {
                if (outCount < 1 || outCount > BigBytes) {
                  setError(1);
                  putCq(queueIndex, tag, 1, 0, empty());
                  return;
                }
              } else if (outCount > 64) {
                setError(1);
                putCq(queueIndex, tag, 1, 0, empty());
                return;
              }
              if (inCount > 0) inputs.push(bar.slice(inPtr, inPtr + inCount));
              outputs = outCount > 0 ? [outCount] : [];
            }
            const backend = options.queue;
            const reply = backend === undefined
              ? { status: 2, detail: 0, result: empty() }
              : await backend(queue, op, object, inputs, outputs);
            if (bulk && reply.status === 0 && reply.result.length > 0) {
              const useBig = outCount > BulkBytes || reply.result.length > BulkBytes;
              const stored = useBig ? writeBigLease(reply.result) : writeLease(reply.result);
              if (!stored) {
                setError(14);
                putCq(queueIndex, tag, 14, 0, empty(), true);
                return;
              }
            }
            putCq(queueIndex, tag, reply.status, reply.detail, reply.result, bulk);
          } catch {
            setError(14);
            putCq(queueIndex, tag, 7, 0, empty());
          }
        }

        function schedule(queue: number, index: number): void {
          /* 门铃是顺序公布；后来的处理链在前一条之后跑。 */
          idle = idle.then((): Promise<void> => process(queue, index));
        }

        function inRing(offset: number, base: number, size: number): boolean {
          return offset >= base && offset + WordBytes <= base + size && offset % WordBytes === 0;
        }

        function ringRead(offset: number, base: number, size: number): Zxd2MmioResult {
          if (!inRing(offset, base, size)) {
            return fault(Fault.Unsupported);
          }
          const at = offset;
          return ok(view.getUint32(at, true));
        }

        function ringWrite(offset: number, base: number, size: number, value: number): Zxd2MmioResult {
          if (!inRing(offset, base, size)) {
            return fault(Fault.Unsupported);
          }
          view.setUint32(offset, value >>> 0, true);
          return ok();
        }

        function queueField(offset: number): { readonly queue: number; readonly field: number } | null {
          const rel = offset - Reg.QueueRegBase;
          if (rel < 0 || rel >= QueueSlots * Reg.QueueStride) {
            return null;
          }
          const queue = Math.floor(rel / Reg.QueueStride);
          const field = rel - queue * Reg.QueueStride;
          if (queue < 0 || queue >= QueueSlots || field % WordBytes !== 0) {
            return null;
          }
          return { queue, field };
        }

        function sumQueue(values: readonly number[]): number {
          let sum = 0;
          for (const value of values) {
            sum += value;
          }
          return sum;
        }

        function writeQueueTail(queue: number, value: number): Zxd2MmioResult {
          const tail = sqTails[queue] ?? 0;
          if (value === tail) {
            return ok();
          }
          if (value < tail) {
            setError(1);
            return fault(Fault.Tail);
          }
          if (value - (cqHeads[queue] ?? 0) > Depth) {
            setError(6);
            return fault(Fault.Full);
          }
          sqTails[queue] = value;
          /* 一次门铃公布累计下标可为批描述符推进多项；按序入队，不超信用。 */
          for (let index = tail; index < value; index += 1) {
            schedule(queue, index);
          }
          return ok();
        }

        function writeQueueHead(queue: number, value: number): Zxd2MmioResult {
          const head = cqHeads[queue] ?? 0;
          const tail = cqTails[queue] ?? 0;
          if (value < head || value > tail) {
            setError(1);
            return fault(Fault.Tail);
          }
          cqHeads[queue] = value;
          recomputePending();
          return ok();
        }

        function readRegister(offset: number): Zxd2MmioResult {
          const qf = queueField(offset);
          if (qf !== null) {
            const q = qf.queue;
            switch (qf.field) {
              case QueueField.SqTail: return ok(sqTails[q] ?? 0);
              case QueueField.CqHead: return ok(cqHeads[q] ?? 0);
              case QueueField.CqTail: return ok(cqTails[q] ?? 0);
              case QueueField.IrqStatus: return ok(Math.max(0, (cqTails[q] ?? 0) - (cqHeads[q] ?? 0)));
              case QueueField.SqBase: return ok(queueSqBase(q));
              case QueueField.CqBase: return ok(queueCqBase(q));
              case QueueField.ResultBase: return ok(queueResultBase(q));
              case QueueField.InputBase: return ok(Reg.InputRing);
              case QueueField.Credits: return ok(Math.max(0, Depth - ((sqTails[q] ?? 0) - (cqHeads[q] ?? 0))));
              default: return fault(Fault.Unsupported);
            }
          }
          switch (offset) {
            case Reg.Magic: return ok(Magic);
            case Reg.Abi: return ok(Abi);
            case Reg.Endpoint: return ok(Endpoint);
            case Reg.Generation: return ok(Generation);
            case Reg.Queues: return ok(QueueCount);
            case Reg.Depth: return ok(Depth);
            case Reg.Caps: return ok(Caps);
            case Reg.CompletedLo: return ok(completed >>> 0);
            case Reg.CompletedHi: return ok(Math.floor(completed / 4294967296));
            case Reg.SqTail: return ok(sumQueue(sqTails));
            case Reg.CqHead: return ok(sumQueue(cqHeads));
            case Reg.CqTail: return ok(sumQueue(cqTails));
            case Reg.IrqStatus: return ok(totalPending());
            case Reg.IrqMask: return ok(irqMask);
            case Reg.Error: return ok(error);
            case Reg.Status: return ok(lastStatus);
            case Reg.SqBase: return ok(queueSqBase(0));
            case Reg.CqBase: return ok(queueCqBase(0));
            case Reg.ResultBase: return ok(queueResultBase(0));
            case Reg.InputBase: return ok(Reg.InputRing);
            case Reg.LeaseState: return ok(leaseActive ? 1 : 0);
            case Reg.LeaseIovaLo: return ok(leaseIova >>> 0);
            case Reg.LeaseIovaHi: return ok(Math.floor(leaseIova / 4294967296));
            case Reg.LeaseBytes: return ok(BulkBytes);
            case Reg.RegionCount: return ok(1);
            case Reg.RegionSize: return ok(BarSizeBytes);
            case Reg.RegionRights: return ok(1 | 2 | 4);
            case Reg.RegionWidths: return ok(4 | 8);
            case Reg.BigState: return ok(bigLookup !== null ? 1 : 0);
            case Reg.BigIovaLo: return ok(bigIova >>> 0);
            case Reg.BigIovaHi: return ok(Math.floor(bigIova / 4294967296));
            case Reg.BigBytes: return ok(BigBytes);
            case Reg.BigHeadLo: return ok(bigHeadLo);
            case Reg.BigTailLo: return ok(bigTailLo);
            case Reg.BigPaLo: return ok(BigPaBase >>> 0);
            case Reg.BigPaHi: return ok(Math.floor(BigPaBase / 4294967296));
            default: return fault(Fault.Unsupported);
          }
        }

        function writeRegister(offset: number, value: number): Zxd2MmioResult {
          const qf = queueField(offset);
          if (qf !== null) {
            const q = qf.queue;
            switch (qf.field) {
              case QueueField.SqTail: return writeQueueTail(q, value);
              case QueueField.CqHead: return writeQueueHead(q, value);
              case QueueField.IrqStatus:
                if ((value & 1) !== 0) {
                  cqHeads[q] = cqTails[q] ?? 0;
                  recomputePending();
                }
                return ok();
              default: return fault(Fault.Unsupported);
            }
          }
          switch (offset) {
            case Reg.SqTail: return writeQueueTail(0, value);
            case Reg.CqHead: return writeQueueHead(0, value);
            case Reg.IrqStatus: {
              if ((value & 1) !== 0) {
                cqHeads[0] = cqTails[0] ?? 0;
                recomputePending();
              }
              return ok();
            }
            case Reg.IrqMask: {
              irqMask = value & 1;
              refreshLines();
              return ok();
            }
            case Reg.Error: {
              if (value === 0) {
                error = 0;
                return ok();
              }
              return fault(Fault.Unsupported);
            }
            case Reg.LeaseAcquire: {
              if ((value & 1) !== 0 && !acquireLease()) {
                setError(14);
                return fault(Fault.Lease);
              }
              return ok();
            }
            case Reg.LeaseRelease: {
              if ((value & 1) !== 0) {
                teardownLease();
              }
              return ok();
            }
            case Reg.Magic:
            case Reg.Abi:
            case Reg.Endpoint:
            case Reg.Generation:
            case Reg.Queues:
            case Reg.Depth:
            case Reg.Caps:
            case Reg.CompletedLo:
            case Reg.CompletedHi:
            case Reg.CqTail:
            case Reg.Status:
            case Reg.SqBase:
            case Reg.CqBase:
            case Reg.ResultBase:
            case Reg.InputBase:
            case Reg.LeaseState:
            case Reg.LeaseIovaLo:
            case Reg.LeaseIovaHi:
            case Reg.LeaseBytes:
            case Reg.RegionCount:
            case Reg.RegionSize:
            case Reg.RegionRights:
            case Reg.RegionWidths:
            case Reg.BigState:
            case Reg.BigIovaLo:
            case Reg.BigIovaHi:
            case Reg.BigBytes:
            case Reg.BigHeadLo:
            case Reg.BigTailLo:
            case Reg.BigPaLo:
            case Reg.BigPaHi:
              return fault(Fault.Unsupported);
            default:
              return fault(Fault.Unsupported);
          }
        }

        return {
          read(offset: number, bits: number): Zxd2MmioResult {
            if (bits !== MmioBits) {
              return fault(Fault.Width);
            }
            if (!Number.isInteger(offset) || offset < 0 || offset % WordBytes !== 0 || offset + WordBytes > BarSizeBytes) {
              return fault(Fault.Align);
            }
            if (offset >= Reg.SqRing && offset < Reg.SqRing + QueueSlots * Reg.SqRingStride) {
              return ringRead(offset, Reg.SqRing, QueueSlots * Reg.SqRingStride);
            }
            if (offset >= Reg.CqRing && offset < Reg.CqRing + QueueSlots * Reg.CqRingStride) {
              return ringRead(offset, Reg.CqRing, QueueSlots * Reg.CqRingStride);
            }
            if (offset >= Reg.ResultRing && offset < Reg.ResultRing + QueueSlots * Reg.ResultRingStride) {
              return ringRead(offset, Reg.ResultRing, QueueSlots * Reg.ResultRingStride);
            }
            if (offset >= Reg.InputRing && offset < Reg.InputRing + InputBytes) {
              return ringRead(offset, Reg.InputRing, InputBytes);
            }
            if (offset >= BulkBase && offset < BulkBase + BulkBytes) {
              if (!leaseActive) {
                return fault(Fault.Lease);
              }
              return ringRead(offset, BulkBase, BulkBytes);
            }
            return readRegister(offset);
          },
          write(offset: number, bits: number, value: number): Zxd2MmioResult {
            if (bits !== MmioBits) {
              return fault(Fault.Width);
            }
            if (!Number.isInteger(offset) || offset < 0 || offset % WordBytes !== 0 || offset + WordBytes > BarSizeBytes) {
              return fault(Fault.Align);
            }
            if (offset >= Reg.SqRing && offset < Reg.SqRing + QueueSlots * Reg.SqRingStride) {
              return ringWrite(offset, Reg.SqRing, QueueSlots * Reg.SqRingStride, value);
            }
            if (offset >= Reg.CqRing && offset < Reg.CqRing + QueueSlots * Reg.CqRingStride) {
              return ringWrite(offset, Reg.CqRing, QueueSlots * Reg.CqRingStride, value);
            }
            if (offset >= Reg.ResultRing && offset < Reg.ResultRing + QueueSlots * Reg.ResultRingStride) {
              return ringWrite(offset, Reg.ResultRing, QueueSlots * Reg.ResultRingStride, value);
            }
            if (offset >= Reg.InputRing && offset < Reg.InputRing + InputBytes) {
              return ringWrite(offset, Reg.InputRing, InputBytes, value);
            }
            if (offset >= BulkBase && offset < BulkBase + BulkBytes) {
              return fault(Fault.Unsupported);
            }
            return writeRegister(offset, value >>> 0);
          },
          lineAsserted(): boolean {
            return pending > 0 && irqMask === 0;
          },
          irqLine(): number {
            return IrqBaseLine;
          },
          settle(): Promise<void> {
            return idle;
          },
        };
      }


    }
  }
}
