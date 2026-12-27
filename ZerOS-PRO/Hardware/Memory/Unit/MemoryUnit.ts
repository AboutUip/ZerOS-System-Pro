/**
 * @module ZerOS.Hardware.Memory.Unit
 * @description 单颗内存颗粒单元（MemoryUnit）
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 仅承载 MemoryUnit 类：CellCount、UnitOrdinal、InitState、SparseByteSpace 分页正文、
 * Events / Signals / Exceptions，以及颗粒内端口 ReadBit / WriteBit / ReadOctet / WriteOctet。
 * 枚举量、Uint32 门闩、八位组门闩与 CellCount 推导已拆至 Enum/、Structure/。
 * 不提供跨颗粒地址（那在总控上）。本颗上的多八位组整数是小端，并且不得跨出本颗。
 *
 * 异常策略（实现侧约定，非 ZMP2 强制）：
 *   优先写入 Exceptions；先检查 → 再 try；可处理自消化；不可处理再抛。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 配置面 / Uint32 / 八位组 / CellCount / 位元 / 枚举量 / 结构 / 异常工厂导入
 *   2. MemoryUnit 类
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as MemoryConfigRoot } from "../Config/MemoryConfig";
import { ZerOS as Uint32Root } from "../Structure/Uint32";
import { ZerOS as OctetValueRoot } from "../Structure/OctetValue";
import { ZerOS as CellCountRoot } from "../Structure/CellCount";
import type { ZerOS as BitValueRoot } from "../Enum/BitValue";
import { ZerOS as UnitInitStateRoot } from "../Enum/UnitInitState";
import type { ZerOS as MemoryEventRoot } from "../Structure/MemoryEvent";
import type { ZerOS as MemorySignalRoot } from "../Structure/MemorySignal";
import { ZerOS as MemoryExceptionRoot } from "../Structure/MemoryException";
import { ZerOS as ExceptionCategoryRoot } from "../Enum/ExceptionCategory";
import { ZerOS as ExceptionCodeRoot } from "../Enum/ExceptionCode";
import { ZerOS as EventCodeRoot } from "../Enum/EventCode";
import { ZerOS as SignalCodeRoot } from "../Enum/SignalCode";
import { ZerOS as SideChannelRoot } from "../Structure/SideChannel";
import { ZerOS as IntegerWidthRoot } from "../Enum/IntegerWidth";
import { ZerOS as LittleEndianRoot } from "../Structure/LittleEndian";
import { ZerOS as SparseSpaceRoot } from "../Space/SparseByteSpace";
import { ZerOS as RamPagePoolRoot } from "../Space/RamPagePool";
import { ZerOS as BitCompatRoot } from "../Compatibility/Zmp1BitProtocol";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Memory {
      /* -------------------------------------------------------------------- */
      /* 2. MemoryUnit                                                         */
      /* -------------------------------------------------------------------- */

      /**
       * MemoryUnit：单颗内存颗粒实例。
       *
       * 总控负责关联；本类是存储本体 + 事件/信号/异常侧信道。
       * 端口是 ReadBit / WriteBit / ReadOctet / WriteOctet，且仅在 InitState 为 0x4 时成功。
       * UnitOrdinal 由总控在创建时指定，本类不分配序号。
       */
      export class MemoryUnit {
        /**
         * 八位组容量（ZMP2 §4.15 `UnitSizeBytes`）。
         * 生产正文完全由 SparseByteSpace 以 4 KiB 页按需承载；不再提供整颗
         * 连续 Cells 数组或物化入口，读写必须经字节/位端口与 ReadBytes/WriteBytes。
         */
        public readonly SizeBytes: number = 0;
        private space: SparseSpaceRoot.Hardware.Memory.SparseByteSpace | null = null;

        /** 是否已经建立分页后备元数据（首次端口访问后为真）。诊断和测试用。 */
        public get IsCommitted(): boolean {
          return this.space !== null;
        }

        /** 已实际分配的页字节数；未触达页不分配。 */
        public get ResidentBytes(): bigint {
          return this.space === null ? 0n : this.space.residentBytes();
        }

        private ensureSpace(): SparseSpaceRoot.Hardware.Memory.SparseByteSpace {
          if (this.space === null) {
            const space = SparseSpaceRoot.Hardware.Memory.createSparseByteSpace(4096);
            const id = space.reserve(0n, BigInt(this.SizeBytes));
            if (id === null) {
              throw new Error("[ZerOS.Hardware.Memory.MemoryUnit] 无法保留颗粒字节区间");
            }
            const basePage = Number(this.UnitOrdinal) * Math.max(1, Math.floor(this.SizeBytes / 4096));
            space.setPageAllocator((pageIndex: bigint): Uint8Array | null => {
              if (pageIndex < 0n || pageIndex > BigInt(Number.MAX_SAFE_INTEGER)) {
                return null;
              }
              return RamPagePoolRoot.Hardware.Memory.allocateRamPage(basePage + Number(pageIndex));
            });
            this.space = space;
          }
          return this.space;
        }

        private readOctetAt(index: number): number {
          return this.ensureSpace().readByte(BigInt(index));
        }

        private writeOctetAt(index: number, value: number): void {
          this.ensureSpace().writeByte(BigInt(index), value);
        }

        /** 从颗粒内局部字节下标读入目标切片；未写入页按零页返回且不分配。 */
        public ReadBytes(local: number, target: Uint8Array, targetOffset: number, count: number): void {
          if (!Number.isSafeInteger(local) || local < 0 || !Number.isSafeInteger(count) || count < 0 || local + count > this.SizeBytes) {
            throw new RangeError("[ZerOS.Hardware.Memory.MemoryUnit] ReadBytes range is outside the unit");
          }
          if (count === 0) {
            return;
          }
          this.ensureSpace().readInto(BigInt(local), BigInt(count), target, targetOffset);
        }

        /** 把源切片写入颗粒内局部字节下标；只分配本次触达的页。 */
        public WriteBytes(local: number, source: Uint8Array, sourceOffset: number, count: number): void {
          if (!Number.isSafeInteger(local) || local < 0 || !Number.isSafeInteger(count) || count < 0 || local + count > this.SizeBytes) {
            throw new RangeError("[ZerOS.Hardware.Memory.MemoryUnit] WriteBytes range is outside the unit");
          }
          if (count === 0) {
            return;
          }
          this.ensureSpace().write(BigInt(local), source, sourceOffset, BigInt(count));
        }

        /** Release 清零一个八位组；只触达已有页，不分配新页。 */
        public ClearOctet(octetIndex: number): void {
          if (!Number.isSafeInteger(octetIndex) || octetIndex < 0 || octetIndex >= this.SizeBytes) {
            return;
          }
          if (this.space !== null) {
            this.space.fill(BigInt(octetIndex), 1n, 0);
          }
        }

        /** Release 清零一个位元；只触达已有页，不分配新页。 */
        public ClearBit(octetIndex: number, bit: number): void {
          if (!Number.isSafeInteger(octetIndex) || octetIndex < 0 || octetIndex >= this.SizeBytes || bit < 0 || bit > 7) {
            return;
          }
          if (this.space !== null) {
            const current = this.space.readByte(BigInt(octetIndex));
            this.space.writeByte(BigInt(octetIndex), current & (0xff ^ (1 << bit)));
          }
        }

        /**
         * 位元个数（ZMP2 §4.15 规范字段名 `CellCount`）。
         *
         * 成功实例化：必须等于 UnitSizeBytes × BitsPerByte，且为 Uint32。
         * 失败实例化：必须为 0。
         */
        public readonly CellCount: Uint32Root.Hardware.Memory.Uint32;

        /**
         * 颗粒序号（ZMP2 §4.19 规范字段名 `UnitOrdinal`）。
         *
         * 由总控按创建顺序指定：0 起、连续、不重复，且小于 UnitCount。
         * 阶段 D 升到 0x4 时不得改写。它不是 UnitIndexId，也不是 MemoryId。
         */
        public readonly UnitOrdinal: Uint32Root.Hardware.Memory.Uint32;

        /**
         * 初始化状态（ZMP2 §4.12 主路径）。
         * 本类（实例化）：操作前 0x0 → 进行中 0x1 → 成功 0x3 / 失败 0x2 / Abort 0x5。
         * 总控在全部初始化逻辑完成后：成功路径 0x3 → 0x4（正式可用）。
         */
        public InitState: UnitInitStateRoot.Hardware.Memory.UnitInitState;

        /**
         * 事件数组（ZMP2 §4.13）：元素为 MemoryEvent 壳。
         */
        public readonly Events: MemoryEventRoot.Hardware.Memory.MemoryEvent[];

        /**
         * 信号数组（ZMP2 §4.13）：元素为 MemorySignal 壳。
         */
        public readonly Signals: MemorySignalRoot.Hardware.Memory.MemorySignal[];

        /**
         * 异常数组（ZMP2 §4.13）：元素为 MemoryException。
         */
        public readonly Exceptions: MemoryExceptionRoot.Hardware.Memory.MemoryException[];

        /**
         * 构造一颗内存单元（ZMP2 主路径阶段 A→B→C）。
         *
         * 流水线：
         *   (1) 侧信道空数组；InitState = 0x0（未执行任何操作前）
         *   (2) InitState = 0x1（进入实例化）
         *   (3) UnitOrdinal 必须已是 Uint32；否则空存储体 + Abort + 0x5
         *   (4) UnitSizeBytes 重新过 Uint32 门闩且 ≥ 1；否则空存储体 + Abort + 0x5
         *   (5) CellCount = UnitSizeBytes × BitsPerByte 必须仍是 Uint32；否则同上
         *   (6) 分配八位组并清零；成功 → 0x3；分配失败 → 空存储体 + 异常 + 0x2
         */
        public constructor(unitOrdinal: Uint32Root.Hardware.Memory.Uint32) {
          // —— (1) 侧信道就位；操作前必须为 0x0 ——
          this.Events = [];
          this.Signals = [];
          this.Exceptions = [];
          this.InitState =
            UnitInitStateRoot.Hardware.Memory.UnitInitStateCode.InvalidPending;

          // —— (2) 进入实例化：必须为 0x1 ——
          this.InitState =
            UnitInitStateRoot.Hardware.Memory.UnitInitStateCode.Preparing;

          // —— (3) 序号先钉死。非法序号不能冒充第 0 颗去占存储体 ——
          const gatedOrdinal: Uint32Root.Hardware.Memory.Uint32 | null =
            Uint32Root.Hardware.Memory.toUint32(unitOrdinal);
          this.UnitOrdinal =
            gatedOrdinal ?? Uint32Root.Hardware.Memory.Uint32Zero;
          if (gatedOrdinal === null) {
            this.CellCount = Uint32Root.Hardware.Memory.Uint32Zero;
            this.recordExceptionOrAbort({
              ExceptionCode:
                ExceptionCodeRoot.Hardware.Memory.ExceptionCodeValue.Unspecified,
              ExceptionCategory:
                ExceptionCategoryRoot.Hardware.Memory.ExceptionCategoryCode.Abort,
              ExceptionSummary: `UnitOrdinal=${String(unitOrdinal)} 不是 Uint32，颗粒无法编号`,
              ExceptionChain: {
                Source: "ZerOS.Hardware.Memory.MemoryUnit.constructor",
                Field: "UnitOrdinal",
                Value: unitOrdinal,
              },
            });
            this.InitState =
              UnitInitStateRoot.Hardware.Memory.UnitInitStateCode.Unrecoverable;
            this.recordLifecycle();
            return;
          }

          const rawSize: number =
            MemoryConfigRoot.Hardware.Memory.Config.UnitSizeBytes;
          const size: Uint32Root.Hardware.Memory.Uint32 | null =
            Uint32Root.Hardware.Memory.toUint32(rawSize);
          const maxUnitSize: Uint32Root.Hardware.Memory.Uint32 =
            CellCountRoot.Hardware.Memory.MaxUnitSizeBytes;

          // —— (4) 先检查：非 Uint32 或小于 1（Abort → 无法恢复终局 0x5）——
          // 存储体先置空，再记异常：异常工厂若抛出，字段也已经赋值。
          if (size === null || size < 1) {
            this.CellCount = Uint32Root.Hardware.Memory.Uint32Zero;
            this.recordExceptionOrAbort({
              ExceptionCode:
                ExceptionCodeRoot.Hardware.Memory.ExceptionCodeValue
                  .IllegalUnitSizeBytes,
              ExceptionCategory:
                ExceptionCategoryRoot.Hardware.Memory.ExceptionCategoryCode
                  .Abort,
              ExceptionSummary: `非法颗粒大小 UnitSizeBytes=${String(rawSize)}，须为 1 至 ${String(maxUnitSize)} 的整数`,
              ExceptionChain: {
                Source: "ZerOS.Hardware.Memory.MemoryUnit.constructor",
                Field: "UnitSizeBytes",
                Value: rawSize,
              },
            });
            this.InitState =
              UnitInitStateRoot.Hardware.Memory.UnitInitStateCode.Unrecoverable;
            this.recordLifecycle();
            return;
          }

          // —— (5) 位元数必须精确落入 Uint32；超出则颗粒无法形成 ——
          const cellCount: Uint32Root.Hardware.Memory.Uint32 | null =
            CellCountRoot.Hardware.Memory.cellCountFromUnitSize(size);
          if (cellCount === null) {
            this.CellCount = Uint32Root.Hardware.Memory.Uint32Zero;
            this.recordExceptionOrAbort({
              ExceptionCode:
                ExceptionCodeRoot.Hardware.Memory.ExceptionCodeValue
                  .IllegalUnitSizeBytes,
              ExceptionCategory:
                ExceptionCategoryRoot.Hardware.Memory.ExceptionCategoryCode
                  .Abort,
              ExceptionSummary: `非法颗粒大小 UnitSizeBytes=${String(size)}，展开后的 CellCount 超出 Uint32`,
              ExceptionChain: {
                Source: "ZerOS.Hardware.Memory.MemoryUnit.constructor",
                Field: "UnitSizeBytes",
                Value: size,
                BitsPerByte:
                  MemoryConfigRoot.Hardware.Memory.Config.BitsPerByte,
              },
            });
            this.InitState =
              UnitInitStateRoot.Hardware.Memory.UnitInitStateCode.Unrecoverable;
            this.recordLifecycle();
            return;
          }

          // —— (6) 只记长度；SparseByteSpace 元数据与页在首次端口访问时按需建立 ——
          // 8 GiB 由 4096 颗 2 MiB 颗粒组成，构造时一次分配会把浏览器内存直接吃满。
          this.SizeBytes = size;
          this.CellCount = cellCount;
          this.InitState =
            UnitInitStateRoot.Hardware.Memory.UnitInitStateCode.InitComplete;
          this.recordLifecycle();
        }

        /**
         * 阶段 D 只把 0x3 升到 0x4。
         * 存储体、序号都不改。同时记下 BecameActive，并把 Usable 电平拉高。
         */
        public promoteToActive(): void {
          const complete: UnitInitStateRoot.Hardware.Memory.UnitInitState =
            UnitInitStateRoot.Hardware.Memory.UnitInitStateCode.InitComplete;
          if (this.InitState !== complete) {
            return;
          }
          this.InitState =
            UnitInitStateRoot.Hardware.Memory.UnitInitStateCode.Active;
          this.recordLifecycle();
        }

        /**
         * 将异常写入本单元 Exceptions。
         * 工厂失败则兜底 Unspecified/Severe；兜底仍失败则抛出。
         */
        private recordExceptionOrAbort(params: {
          readonly ExceptionCode: number;
          readonly ExceptionCategory: ExceptionCategoryRoot.Hardware.Memory.ExceptionCategory;
          readonly ExceptionSummary: string;
          readonly ExceptionChain: object;
        }): void {
          const built: MemoryExceptionRoot.Hardware.Memory.MemoryException | null =
            MemoryExceptionRoot.Hardware.Memory.createMemoryException(params);
          if (built !== null) {
            this.Exceptions.push(built);
            return;
          }

          const fallback: MemoryExceptionRoot.Hardware.Memory.MemoryException | null =
            MemoryExceptionRoot.Hardware.Memory.createMemoryException({
              ExceptionCode:
                ExceptionCodeRoot.Hardware.Memory.ExceptionCodeValue
                  .Unspecified,
              ExceptionCategory:
                ExceptionCategoryRoot.Hardware.Memory.ExceptionCategoryCode
                  .Severe,
              ExceptionSummary:
                "MemoryException 形态校验失败，已拒绝原始上报",
              ExceptionChain: {
                Source:
                  "ZerOS.Hardware.Memory.MemoryUnit.recordExceptionOrAbort",
                Rejected: params,
              },
            });
          if (fallback !== null) {
            this.Exceptions.push(fallback);
            return;
          }

          throw new Error(
            `[ZerOS.Hardware.Memory.MemoryUnit] 无法写入合规 MemoryException，构造中止`,
          );
        }

        /**
         * 读取一个位元（ZMP2 §4.17 规范方法名 `ReadBit`）。
         *
         * 成功时返回 0 或 1。失败时先写入本单元 Exceptions，再抛出，
         * 因此不会用返回值冒充成功。检查顺序：正式可用 → 下标。
         */
        public ReadBit(
          CellIndex: Uint32Root.Hardware.Memory.Uint32,
        ): BitValueRoot.Hardware.Memory.BitValue {
          this.requireActiveForPort();
          const place: BitCompatRoot.Hardware.Memory.UnitBitSite | null = this.locateBit(CellIndex);
          if (place === null) {
            this.failPort({
              ExceptionCode:
                ExceptionCodeRoot.Hardware.Memory.ExceptionCodeValue
                  .BitIndexOutOfRange,
              ExceptionCategory:
                ExceptionCategoryRoot.Hardware.Memory.ExceptionCategoryCode
                  .Abort,
              ExceptionSummary: `CellIndex=${String(CellIndex)} 越出位元范围 CellCount=${String(this.CellCount)}`,
              ExceptionChain: {
                Source: "ZerOS.Hardware.Memory.MemoryUnit.ReadBit",
                Field: "CellIndex",
                Value: CellIndex,
                CellCount: this.CellCount,
              },
            });
          }

          const octet: number = this.readOctetAt(place.octetIndex);
          return BitCompatRoot.Hardware.Memory.readBitFromOctet(octet, place);
        }

        /**
         * 写入一个位元（ZMP2 §4.17 规范方法名 `WriteBit`）。
         *
         * 只改目标位。失败时存储体保持调用前的样子，并先记异常再抛出。
         * 检查顺序：正式可用 → 下标 → 位元值。
         */
        public WriteBit(
          CellIndex: Uint32Root.Hardware.Memory.Uint32,
          BitValue: number,
        ): void {
          this.requireActiveForPort();
          const place: BitCompatRoot.Hardware.Memory.UnitBitSite | null = this.locateBit(CellIndex);
          if (place === null) {
            this.failPort({
              ExceptionCode:
                ExceptionCodeRoot.Hardware.Memory.ExceptionCodeValue
                  .BitIndexOutOfRange,
              ExceptionCategory:
                ExceptionCategoryRoot.Hardware.Memory.ExceptionCategoryCode
                  .Abort,
              ExceptionSummary: `CellIndex=${String(CellIndex)} 越出位元范围 CellCount=${String(this.CellCount)}`,
              ExceptionChain: {
                Source: "ZerOS.Hardware.Memory.MemoryUnit.WriteBit",
                Field: "CellIndex",
                Value: CellIndex,
                CellCount: this.CellCount,
              },
            });
          }

          if (BitValue !== 0 && BitValue !== 1) {
            this.failPort({
              ExceptionCode:
                ExceptionCodeRoot.Hardware.Memory.ExceptionCodeValue
                  .IllegalBitValue,
              ExceptionCategory:
                ExceptionCategoryRoot.Hardware.Memory.ExceptionCategoryCode
                  .Abort,
              ExceptionSummary: `BitValue=${String(BitValue)} 不是 0 或 1`,
              ExceptionChain: {
                Source: "ZerOS.Hardware.Memory.MemoryUnit.WriteBit",
                Field: "BitValue",
                Value: BitValue,
              },
            });
          }

          const octet: number = this.readOctetAt(place.octetIndex);
          const next = BitCompatRoot.Hardware.Memory.writeBitInOctet(octet, place, BitValue === 0 ? 0 : 1);
          this.writeOctetAt(place.octetIndex, next & 0xff);
        }

        /**
         * 读取一个八位组（ZMP2 §4.18 规范方法名 `ReadOctet`）。
         *
         * 成功时返回 0–255 的整数，也就是该载体里 8 个位元的当前打包值。
         * 失败时先写入本单元 Exceptions，再抛出。检查顺序：正式可用 → 下标。
         */
        public ReadOctet(
          OctetIndex: Uint32Root.Hardware.Memory.Uint32,
        ): OctetValueRoot.Hardware.Memory.OctetValue {
          this.requireActiveForPort();
          const index: number | null = this.locateOctet(OctetIndex);
          if (index === null) {
            this.failPort({
              ExceptionCode:
                ExceptionCodeRoot.Hardware.Memory.ExceptionCodeValue
                  .OctetIndexOutOfRange,
              ExceptionCategory:
                ExceptionCategoryRoot.Hardware.Memory.ExceptionCategoryCode
                  .Abort,
              ExceptionSummary: `OctetIndex=${String(OctetIndex)} 越出八位组范围 length=${String(this.SizeBytes)}`,
              ExceptionChain: {
                Source: "ZerOS.Hardware.Memory.MemoryUnit.ReadOctet",
                Field: "OctetIndex",
                Value: OctetIndex,
                OctetCount: this.SizeBytes,
              },
            });
          }

          const octet: number = this.readOctetAt(index);
          const gated: OctetValueRoot.Hardware.Memory.OctetValue | null =
            OctetValueRoot.Hardware.Memory.toOctetValue(octet);
          if (gated === null) {
            this.failPort({
              ExceptionCode:
                ExceptionCodeRoot.Hardware.Memory.ExceptionCodeValue
                  .Unspecified,
              ExceptionCategory:
                ExceptionCategoryRoot.Hardware.Memory.ExceptionCategoryCode
                  .Abort,
              ExceptionSummary: `八位组下标 ${String(index)} 的载体不是 0–255`,
              ExceptionChain: {
                Source: "ZerOS.Hardware.Memory.MemoryUnit.ReadOctet",
                Field: "OctetIndex",
                Value: index,
              },
            });
          }
          return gated;
        }

        /**
         * 写入一个八位组（ZMP2 §4.18 规范方法名 `WriteOctet`）。
         *
         * 这一下改掉该组里的全部 8 个位元，其它八位组保持不变。
         * 检查顺序：正式可用 → 下标 → 写入值。失败时不写入。
         */
        public WriteOctet(
          OctetIndex: Uint32Root.Hardware.Memory.Uint32,
          OctetValue: number,
        ): void {
          this.requireActiveForPort();
          const index: number | null = this.locateOctet(OctetIndex);
          if (index === null) {
            this.failPort({
              ExceptionCode:
                ExceptionCodeRoot.Hardware.Memory.ExceptionCodeValue
                  .OctetIndexOutOfRange,
              ExceptionCategory:
                ExceptionCategoryRoot.Hardware.Memory.ExceptionCategoryCode
                  .Abort,
              ExceptionSummary: `OctetIndex=${String(OctetIndex)} 越出八位组范围 length=${String(this.SizeBytes)}`,
              ExceptionChain: {
                Source: "ZerOS.Hardware.Memory.MemoryUnit.WriteOctet",
                Field: "OctetIndex",
                Value: OctetIndex,
                OctetCount: this.SizeBytes,
              },
            });
          }

          const gated: OctetValueRoot.Hardware.Memory.OctetValue | null =
            OctetValueRoot.Hardware.Memory.toOctetValue(OctetValue);
          if (gated === null) {
            this.failPort({
              ExceptionCode:
                ExceptionCodeRoot.Hardware.Memory.ExceptionCodeValue
                  .IllegalOctetValue,
              ExceptionCategory:
                ExceptionCategoryRoot.Hardware.Memory.ExceptionCategoryCode
                  .Abort,
              ExceptionSummary: `OctetValue=${String(OctetValue)} 不是 0–255 的整数`,
              ExceptionChain: {
                Source: "ZerOS.Hardware.Memory.MemoryUnit.WriteOctet",
                Field: "OctetValue",
                Value: OctetValue,
              },
            });
          }

          this.writeOctetAt(index, gated);
        }

        /**
         * 读取一个小端整数（ZMP2 §4.24 规范方法名 `ReadInteger`）。
         * 宽度只允许 2、4、8。跨度必须整段落在本颗里面。
         * 检查顺序：正式可用 → 宽度 → 跨度。
         */
        public ReadInteger(
          OctetIndex: Uint32Root.Hardware.Memory.Uint32,
          OctetWidth: number,
        ): bigint {
          const width: IntegerWidthRoot.Hardware.Memory.IntegerWidth | null =
            this.requireIntegerSpan(OctetIndex, OctetWidth);
          const octets: number[] = [];
          let step = 0;
          while (step < width) {
            const index: Uint32Root.Hardware.Memory.Uint32 =
              Uint32Root.Hardware.Memory.uint32OrThrow(
                OctetIndex + step,
                "ZerOS.Hardware.Memory.MemoryUnit.ReadInteger",
              );
            octets.push(this.ReadOctet(index));
            step += 1;
          }
          return LittleEndianRoot.Hardware.Memory.signedFromLittleEndian(octets);
        }

        /**
         * 写入一个小端整数（ZMP2 §4.24 规范方法名 `WriteInteger`）。
         * 最低下标的八位组是最低有效字节。失败时一个八位组都不改。
         * 检查顺序：正式可用 → 宽度 → 跨度 → 值。
         */
        public WriteInteger(
          OctetIndex: Uint32Root.Hardware.Memory.Uint32,
          OctetWidth: number,
          IntegerValue: bigint,
        ): void {
          const width: IntegerWidthRoot.Hardware.Memory.IntegerWidth | null =
            this.requireIntegerSpan(OctetIndex, OctetWidth);
          const octets: number[] | null =
            LittleEndianRoot.Hardware.Memory.unpackLittleEndian(IntegerValue, width);
          if (octets === null) {
            this.failPort({
              ExceptionCode:
                ExceptionCodeRoot.Hardware.Memory.ExceptionCodeValue
                  .IllegalIntegerValue,
              ExceptionCategory:
                ExceptionCategoryRoot.Hardware.Memory.ExceptionCategoryCode.Abort,
              ExceptionSummary: `IntegerValue 超出宽度 ${String(width)} 的八位组`,
              ExceptionChain: {
                Source: "ZerOS.Hardware.Memory.MemoryUnit.WriteInteger",
                Field: "IntegerValue",
              },
            });
          }
          let step = 0;
          while (step < octets.length) {
            if (octets[step] === undefined) {
              this.failPort({
                ExceptionCode:
                  ExceptionCodeRoot.Hardware.Memory.ExceptionCodeValue.IllegalIntegerValue,
                ExceptionCategory:
                  ExceptionCategoryRoot.Hardware.Memory.ExceptionCategoryCode.Abort,
                ExceptionSummary: "小端拆开的八位组不完整，一个八位组都没写",
                ExceptionChain: {
                  Source: "ZerOS.Hardware.Memory.MemoryUnit.WriteInteger",
                  Field: "IntegerValue",
                },
              });
            }
            step += 1;
          }
          step = 0;
          while (step < octets.length) {
            const octet: number | undefined = octets[step];
            if (octet === undefined) {
              this.failPort({
                ExceptionCode:
                  ExceptionCodeRoot.Hardware.Memory.ExceptionCodeValue.IllegalIntegerValue,
                ExceptionCategory:
                  ExceptionCategoryRoot.Hardware.Memory.ExceptionCategoryCode.Abort,
                ExceptionSummary: "小端拆开的八位组不完整，一个八位组都没写",
                ExceptionChain: {
                  Source: "ZerOS.Hardware.Memory.MemoryUnit.WriteInteger",
                  Field: "IntegerValue",
                },
              });
            }
            const index: Uint32Root.Hardware.Memory.Uint32 =
              Uint32Root.Hardware.Memory.uint32OrThrow(
                OctetIndex + step,
                "ZerOS.Hardware.Memory.MemoryUnit.WriteInteger",
              );
            this.WriteOctet(index, octet);
            step += 1;
          }
        }

        /**
         * 整数端口的共同门闩。通过之后宽度一定是 2、4 或 8，跨度也落在本颗里。
         */
        private requireIntegerSpan(
          octetIndex: Uint32Root.Hardware.Memory.Uint32,
          octetWidth: number,
        ): IntegerWidthRoot.Hardware.Memory.IntegerWidth {
          this.requireActiveForPort();
          const width: IntegerWidthRoot.Hardware.Memory.IntegerWidth | null =
            IntegerWidthRoot.Hardware.Memory.toIntegerWidth(octetWidth);
          if (width === null) {
            this.failPort({
              ExceptionCode:
                ExceptionCodeRoot.Hardware.Memory.ExceptionCodeValue
                  .IllegalIntegerWidth,
              ExceptionCategory:
                ExceptionCategoryRoot.Hardware.Memory.ExceptionCategoryCode.Abort,
              ExceptionSummary: `OctetWidth=${String(octetWidth)} 不是 2、4 或 8`,
              ExceptionChain: {
                Source: "ZerOS.Hardware.Memory.MemoryUnit.requireIntegerSpan",
                Field: "OctetWidth",
                Value: octetWidth,
              },
            });
          }
          if (BigInt(octetIndex) + BigInt(width) > BigInt(this.SizeBytes)) {
            this.failPort({
              ExceptionCode:
                ExceptionCodeRoot.Hardware.Memory.ExceptionCodeValue
                  .IntegerSpanOutOfRange,
              ExceptionCategory:
                ExceptionCategoryRoot.Hardware.Memory.ExceptionCategoryCode.Abort,
              ExceptionSummary: `从八位组 ${String(octetIndex)} 起的 ${String(width)} 个八位组越出本颗`,
              ExceptionChain: {
                Source: "ZerOS.Hardware.Memory.MemoryUnit.requireIntegerSpan",
                Field: "OctetIndex",
                Value: octetIndex,
              },
            });
          }
          return width;
        }

        /**
         * 状态落到 0x2 / 0x3 / 0x4 / 0x5 时记一条事件，并刷新 Usable / Fault。
         * 0x0 与 0x1 是过渡态，不记。
         */
        private recordLifecycle(): void {
          const faultState: UnitInitStateRoot.Hardware.Memory.UnitInitState =
            UnitInitStateRoot.Hardware.Memory.UnitInitStateCode.InitFault;
          const complete: UnitInitStateRoot.Hardware.Memory.UnitInitState =
            UnitInitStateRoot.Hardware.Memory.UnitInitStateCode.InitComplete;
          const active: UnitInitStateRoot.Hardware.Memory.UnitInitState =
            UnitInitStateRoot.Hardware.Memory.UnitInitStateCode.Active;
          const unrecoverable: UnitInitStateRoot.Hardware.Memory.UnitInitState =
            UnitInitStateRoot.Hardware.Memory.UnitInitStateCode.Unrecoverable;
          const usable: SignalCodeRoot.Hardware.Memory.SignalLevel =
            this.InitState === active ? 1 : 0;
          const fault: SignalCodeRoot.Hardware.Memory.SignalLevel =
            this.InitState === faultState || this.InitState === unrecoverable ? 1 : 0;
          SideChannelRoot.Hardware.Memory.upsertSignal(
            this.Signals,
            SignalCodeRoot.Hardware.Memory.SignalCodeValue.Usable,
            usable,
            this.UnitOrdinal,
          );
          SideChannelRoot.Hardware.Memory.upsertSignal(
            this.Signals,
            SignalCodeRoot.Hardware.Memory.SignalCodeValue.Fault,
            fault,
            this.UnitOrdinal,
          );
          let eventCode: EventCodeRoot.Hardware.Memory.EventCode | null = null;
          if (this.InitState === complete) {
            eventCode = EventCodeRoot.Hardware.Memory.EventCodeValue.Instantiated;
          } else if (this.InitState === active) {
            eventCode = EventCodeRoot.Hardware.Memory.EventCodeValue.BecameActive;
          } else if (this.InitState === faultState) {
            eventCode = EventCodeRoot.Hardware.Memory.EventCodeValue.InitFailed;
          } else if (this.InitState === unrecoverable) {
            eventCode = EventCodeRoot.Hardware.Memory.EventCodeValue.BecameUnrecoverable;
          }
          if (eventCode === null) {
            return;
          }
          SideChannelRoot.Hardware.Memory.appendEvent(
            this.Events,
            eventCode,
            this.UnitOrdinal,
            Uint32Root.Hardware.Memory.Uint32Zero,
          );
        }

        /**
         * 存储端口只在正式可用时开门。其它 InitState 一律 UnitNotActive，
         * 即使下标同时越界，也不改报成越界。位元端口与八位组端口共用这一道门。
         */
        private requireActiveForPort(): void {
          const active: UnitInitStateRoot.Hardware.Memory.UnitInitState =
            UnitInitStateRoot.Hardware.Memory.UnitInitStateCode.Active;
          if (this.InitState === active) {
            return;
          }
          this.failPort({
            ExceptionCode:
              ExceptionCodeRoot.Hardware.Memory.ExceptionCodeValue
                .UnitNotActive,
            ExceptionCategory:
              ExceptionCategoryRoot.Hardware.Memory.ExceptionCategoryCode.Abort,
            ExceptionSummary: `存储端口要求 InitState=0x4，当前为 ${String(this.InitState)}`,
            ExceptionChain: {
              Source: "ZerOS.Hardware.Memory.MemoryUnit.requireActiveForPort",
              Field: "InitState",
              Value: this.InitState,
            },
          });
        }

        /**
         * 把 CellIndex 拆成八位组下标与位权重。
         * 下标不是 Uint32，或 ≥ CellCount 时返回 null，由调用方记越界。
         */
        private locateBit(
          cellIndex: Uint32Root.Hardware.Memory.Uint32,
        ): BitCompatRoot.Hardware.Memory.UnitBitSite | null {
          const gated: Uint32Root.Hardware.Memory.Uint32 | null =
            Uint32Root.Hardware.Memory.toUint32(cellIndex);
          if (gated === null || gated >= this.CellCount) {
            return null;
          }
          /* 配置面 BitsPerByte 固定为 8；位元协议由 Zmp1BitProtocol 隔离换算。 */
          const site = BitCompatRoot.Hardware.Memory.splitUnitBitCell(gated);
          if (site === null || site.octetIndex >= this.SizeBytes) {
            return null;
          }
          return site;
        }

        /**
         * 八位组下标必须是 Uint32，并且小于颗粒字节容量。
         * 失败颗粒长度为 0，因此没有任何合法下标。
         */
        private locateOctet(
          octetIndex: Uint32Root.Hardware.Memory.Uint32,
        ): number | null {
          const gated: Uint32Root.Hardware.Memory.Uint32 | null =
            Uint32Root.Hardware.Memory.toUint32(octetIndex);
          if (gated === null || gated >= this.SizeBytes) {
            return null;
          }
          return gated;
        }

        /**
         * 端口失败：Exceptions 先记下 Abort，再抛出，调用方拿不到成功返回。
         * 抛出是官方实现的宿主映射；协议要求的是不得正常返回成功值。
         */
        private failPort(params: {
          readonly ExceptionCode: number;
          readonly ExceptionCategory: ExceptionCategoryRoot.Hardware.Memory.ExceptionCategory;
          readonly ExceptionSummary: string;
          readonly ExceptionChain: object;
        }): never {
          this.recordExceptionOrAbort(params);
          throw new Error(
            `[ZerOS.Hardware.Memory.MemoryUnit] ${params.ExceptionSummary}`,
          );
        }
      }

    }
  }
}
