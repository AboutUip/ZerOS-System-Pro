/**
 * @module ZerOS.Hardware.Cpu.LinearMap
 * @description 把扩展口句柄按页映射进线性字节空间
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 实现 ZCP3 的 mmap / munmap。映射区在全部核心窗口之上，和普通内存分开，
 * 卸下之后这段地址再读必须失败，即使字节还留在存储体里。
 * 地址、长度和偏移全部使用字节 u64 bigint；页号只在证明落在页表范围内之后
 * 才转成 Number 下标。某一页第一次被碰到时，调用方用一次搬运读入这一页属于
 * rN 的八位组。同一页记下之后，再读不再给出搬运请求。
 * 本文件不访问扩展口，也不写内存。搬运和清零由主板座位完成。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 一张映射表
 *   3. 这台机器的表
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as CpuConfigRoot } from "../Config/CpuConfig";
import { ZerOS as MachineLayoutRoot } from "../../Machine/MachineLayout.generated";
import { ZerOS as MapConfigRoot } from "../Config/MapConfig";
import { ZerOS as AddressRoot } from "../../Memory/Structure/ByteAddress";
import { type ZerOS as TouchRoot } from "../Structure/MapTouch";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      const PageBytes = MapConfigRoot.Hardware.Cpu.Config.MapPageBytes;
      const LengthMin = MapConfigRoot.Hardware.Cpu.Config.MapLengthMin;
      const LengthMax = MapConfigRoot.Hardware.Cpu.Config.MapLengthMax;
      const DataFloor = CpuConfigRoot.Hardware.Cpu.Config.RelocateDataFloor;
      const SlotBits = CpuConfigRoot.Hardware.Cpu.Config.RelocateSlotBits;
      const CoreCount = CpuConfigRoot.Hardware.Cpu.Config.OfficialCoreCount;
      const MapArenaEndBits = MachineLayoutRoot.Hardware.Machine.MapArenaEndBits;
      const checkedByteRange = AddressRoot.Hardware.Memory.checkedByteRange;
      const toByteU64 = AddressRoot.Hardware.Memory.toByteU64;
      const isByteU64 = AddressRoot.Hardware.Memory.isByteU64;
      const localOffsetToNumber = AddressRoot.Hardware.Memory.localOffsetToNumber;

      type FillPage = TouchRoot.Hardware.Cpu.FillPage;
      type FillRun = TouchRoot.Hardware.Cpu.FillRun;
      type MapTouch = TouchRoot.Hardware.Cpu.MapTouch;
      type MapRegion = TouchRoot.Hardware.Cpu.MapRegion;

      const PageBytesBig = BigInt(PageBytes);
      const LengthMinBig = BigInt(LengthMin);
      const LengthMaxBig = BigInt(LengthMax);

      interface LiveMap {
        readonly address: bigint;
        readonly length: bigint;
        readonly pages: bigint;
        readonly port: number;
        readonly handle: number;
        readonly resident: boolean[];
        readonly generation: number;
      }

      function pageIndexNumber(value: bigint, bound: bigint): number | null {
        return localOffsetToNumber(value, bound + 1n);
      }

      /* ---------------------------------------------------------------------- */
      /* 2. 一张映射表                                                           */
      /* ---------------------------------------------------------------------- */

      export interface LinearMap {
        /** 映射区起点，含。字节 u64 地址。 */
        readonly origin: bigint;
        /** 映射区终点，不含。字节 u64 地址。 */
        readonly limit: bigint;
        /** 仍有效的映射个数。 */
        liveCount(): number;
        /**
         * 保留一段。长度单位字节；成功返回起始字节 u64 地址。
         * 长度、端口或句柄不合法，或映射区放不下，返回 null，表不动。
         */
        map(port: number, handle: number, length: bigint | number): bigint | null;
        /** 起始字节地址和当时的 rN 都对上才卸下。对不上返回 false，表不动。 */
        unmap(address: bigint, length: bigint | number): boolean;
        /** 卸下前要清掉的字节范围。对不上返回 null。 */
        region(address: bigint, length: bigint | number): MapRegion | null;
        /** 这一段读或写要不要调页。不改表。 */
        touch(address: bigint, byteCount: bigint | number): MapTouch;
        /** 这一页所属映射代是否仍然存在。 */
        current(address: bigint, generation: number): boolean;
        /** 这一页已经完整写进线性字节空间。地址必须是 touch 给出的页起点。 */
        note(address: bigint): void;
        /** 丢掉全部映射。自检收尾用，不代替 munmap 的清零。 */
        forgetAll(): void;
      }

      /**
       * 建一张空表。
       * origin 与 limit 是字节 u64 地址，必须 origin < limit。
       */
      export function createLinearMap(origin: bigint, limit: bigint): LinearMap {
        const live: LiveMap[] = [];
        const usable = isByteU64(origin) && isByteU64(limit) && limit > origin;
        let nextGeneration = 1;

        function pagesOf(length: bigint): bigint {
          return (length + PageBytesBig - 1n) / PageBytesBig;
        }

        function endOf(item: LiveMap): bigint {
          return item.address + item.pages * PageBytesBig;
        }

        function logicalEndOf(item: LiveMap): bigint {
          return item.address + item.length;
        }

        function find(address: bigint, length: bigint): LiveMap | null {
          for (const item of live) {
            if (item.address === address && item.length === length) {
              return item;
            }
          }
          return null;
        }

        function covering(address: bigint, end: bigint): LiveMap | null {
          for (const item of live) {
            if (address >= item.address && end <= logicalEndOf(item)) {
              return item;
            }
          }
          return null;
        }

        return {
          origin,
          limit,
          liveCount(): number {
            return live.length;
          },
          map(port: number, handle: number, length: bigint | number): bigint | null {
            if (!usable) {
              return null;
            }
            if (!Number.isInteger(port) || port < 0 || !Number.isInteger(handle) || handle < 0) {
              return null;
            }
            const size = toByteU64(length);
            if (size === null || size < LengthMinBig || size > LengthMaxBig || checkedByteRange(origin, size) === null) {
              return null;
            }
            const pages = pagesOf(size);
            const pageCount = localOffsetToNumber(pages, LengthMaxBig);
            if (pageCount === null || pageCount > LengthMax) {
              return null;
            }
            const span = pages * PageBytesBig;
            const ordered = live.slice().sort((left, right): number => {
              if (left.address < right.address) {
                return -1;
              }
              if (left.address > right.address) {
                return 1;
              }
              return 0;
            });
            let at = origin;
            for (const item of ordered) {
              if (at + span <= item.address) {
                break;
              }
              const itemEnd = endOf(item);
              if (itemEnd > at) {
                at = itemEnd;
              }
            }
            if (checkedByteRange(at, span) === null || at + span > limit) {
              return null;
            }
            const resident: boolean[] = [];
            for (let page = 0; page < pageCount; page += 1) {
              resident.push(false);
            }
            live.push({ address: at, length: size, pages, port, handle, resident, generation: nextGeneration });
            nextGeneration += 1;
            return at;
          },
          unmap(address: bigint, length: bigint | number): boolean {
            const size = toByteU64(length);
            if (size === null) {
              return false;
            }
            const index = live.findIndex((item): boolean => item.address === address && item.length === size);
            if (index < 0) {
              return false;
            }
            live.splice(index, 1);
            return true;
          },
          region(address: bigint, length: bigint | number): MapRegion | null {
            const size = toByteU64(length);
            const item = size === null ? null : find(address, size);
            if (item === null) {
              return null;
            }
            return { address: item.address, octets: item.pages * PageBytesBig };
          },
          touch(address: bigint, byteCount: bigint | number): MapTouch {
            const size = toByteU64(byteCount);
            if (size === null || size < 1n || !isByteU64(address)) {
              return { kind: "ram" };
            }
            const range = checkedByteRange(address, size);
            if (range === null) {
              return { kind: "fault" };
            }
            const end = range.end;
            /* 整段都在映射区下面，或整段都从终点起，才是普通内存。跨过边界不能当普通读。 */
            if (end <= origin || address >= limit) {
              return { kind: "ram" };
            }
            if (address < origin || end > limit) {
              return { kind: "fault" };
            }
            const item = covering(address, end);
            if (item === null) {
              return { kind: "fault" };
            }
            const startByte = address - item.address;
            const endByte = startByte + size;
            const firstBig = startByte / PageBytesBig;
            const lastBig = (endByte - 1n) / PageBytesBig;
            const first = pageIndexNumber(firstBig, item.pages);
            const last = pageIndexNumber(lastBig, item.pages);
            if (first === null || last === null) {
              return { kind: "fault" };
            }
            const pages: FillPage[] = [];
            for (let page = first; page <= last; page += 1) {
              if (item.resident[page] === true) {
                continue;
              }
              const pageOffset = BigInt(page) * PageBytesBig;
              const countBig = item.length - pageOffset;
              const count = countBig < PageBytesBig ? Number(countBig) : PageBytes;
              if (count < 1) {
                continue;
              }
              pages.push({
                port: item.port,
                handle: item.handle,
                offset: pageOffset,
                address: item.address + pageOffset,
                count,
                generation: item.generation,
              });
            }
            if (pages.length === 0) {
              return { kind: "ready" };
            }
            return { kind: "fill", pages };
          },
          current(address: bigint, generation: number): boolean {
            if (address < origin || address >= limit) {
              return false;
            }
            const item = live.find((candidate): boolean => {
              return candidate.generation === generation && address >= candidate.address && address < endOf(candidate);
            });
            return item !== undefined;
          },
          note(address: bigint): void {
            for (const item of live) {
              if (address < item.address) {
                continue;
              }
              if (address >= endOf(item)) {
                continue;
              }
              const pageByte = address - item.address;
              const page = pageIndexNumber(pageByte / PageBytesBig, item.pages);
              if (page === null) {
                return;
              }
              const slot = item.resident[page];
              if (slot !== undefined) {
                item.resident[page] = true;
                return;
              }
            }
          },
          forgetAll(): void {
            live.splice(0, live.length);
          },
        };
      }

      /**
       * 按查询结果把缺的页一次补齐。
       * 搬运返回的八位组个数必须正好是这一页的 count。少一个字节也不记成已调入，
       * 这样失败不会留下还能接着读的半页。全部写完才返回。
       */
      export async function bringIn(
        map: LinearMap,
        address: bigint,
        byteCount: number,
        carry: (page: FillPage) => Promise<Uint8Array | null>,
        write: (address: bigint, bytes: Uint8Array) => void,
      ): Promise<void> {
        const plan = map.touch(address, byteCount);
        if (plan.kind === "ram" || plan.kind === "ready") {
          return;
        }
        if (plan.kind === "fault") {
          throw new Error("map request was rejected");
        }
        for (const page of plan.pages) {
          const bytes = await carry(page);
          if (!map.current(page.address, page.generation)) {
            throw new Error("map request was rejected");
          }
          if (bytes === null) {
            throw new Error("map request was rejected");
          }
          if (bytes.length !== page.count) {
            throw new Error("map request was rejected");
          }
          write(page.address, bytes);
          if (page.count < PageBytes) {
            /* EOF tail within the final page is zero-filled before the page is
               marked resident; accesses beyond the logical length fault. */
            write(page.address + BigInt(page.count), new Uint8Array(PageBytes - page.count));
          }
          map.note(page.address);
        }
      }

      /**
       * 连续缺页合并版本：同一映射/代且偏移、地址连续的多页合成一次 carry。
       * 1 MiB 对齐冷映射只发 1 笔搬运；随机缺页各自成笔，读放大可直接计数。
       */
      export async function bringInRanges(
        map: LinearMap,
        address: bigint,
        byteCount: number,
        carry: (run: FillRun) => Promise<Uint8Array | null>,
        write: (address: bigint, bytes: Uint8Array) => void,
      ): Promise<void> {
        const plan = map.touch(address, byteCount);
        if (plan.kind === "ram" || plan.kind === "ready") {
          return;
        }
        if (plan.kind === "fault") {
          throw new Error("map request was rejected");
        }
        const groups: { run: FillRun; pages: FillPage[] }[] = [];
        for (const page of plan.pages) {
          const last = groups[groups.length - 1];
          if (last !== undefined) {
            const run = last.run;
            if (run.port === page.port
                && run.handle === page.handle
                && run.generation === page.generation
                && run.offset + BigInt(run.count) === page.offset
                && run.address + BigInt(run.count) === page.address) {
              last.run = {
                ...run,
                count: run.count + page.count,
                pageCount: run.pageCount + 1,
              };
              last.pages.push(page);
              continue;
            }
          }
          groups.push({
            run: {
              port: page.port,
              handle: page.handle,
              offset: page.offset,
              address: page.address,
              count: page.count,
              pageCount: 1,
              generation: page.generation,
            },
            pages: [page],
          });
        }
        for (const group of groups) {
          const bytes = await carry(group.run);
          if (bytes?.length !== group.run.count) {
            throw new Error("map request was rejected");
          }
          for (const page of group.pages) {
            if (!map.current(page.address, page.generation)) {
              throw new Error("map request was rejected");
            }
          }
          write(group.run.address, bytes);
          const last = group.pages[group.pages.length - 1];
          if (last !== undefined && last.count < PageBytes) {
            write(group.run.address + BigInt(group.run.count), new Uint8Array(PageBytes - last.count));
          }
          for (const page of group.pages) {
            map.note(page.address);
          }
        }
      }

      /* ---------------------------------------------------------------------- */
      /* 3. 这台机器的表                                                         */
      /* ---------------------------------------------------------------------- */

      /**
       * The mapped-file arena follows the core slots and ends at the task pool.
       * 机器布局以位地址给出，这里只在模块边界做一次整八位组折算。
       */
      const machineOrigin = BigInt(DataFloor + CoreCount * SlotBits) / 8n;
      const machineLimit = BigInt(MapArenaEndBits) / 8n;
      const machine = createLinearMap(machineOrigin, machineLimit);

      /** 主板和 mmap 指令共用这一张表。核心线程各有自己的模块副本，不能在那边记。 */
      export function machineMap(): LinearMap {
        return machine;
      }
    }
  }
}
