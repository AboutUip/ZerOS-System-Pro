/**
 * @module ZerOS.Hardware.Dma.IommuLookup
 * @description 把 DMA 队列的 IOVA 查找接到一个 IOMMU 域
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只做一件事：队列要查一段 IOVA 时，问已经落地的那台 IOMMU 上的某一个域。
 * 整段都翻译成功、方向也够，并且这些物理页是调用方登记过的同一块字节，才返回 `MapHit.Ok`。
 * 没映射、越界、保留位或高半地址按 `MapHit.Missing`；方向不够按 `MapHit.Permission`；
 * 起点落在 NULL guard 按 `MapHit.Guard`。队列自己再把这些收成合同里的错误位。
 * 域已经因故障冻住时，翻译不会再给出成功，这里也就不能把旧页表当成还能用的映射。
 *
 * 不建域，不写 CTRL，不修改页表，不分配 IOVA，不写描述符。
 * 不把 ChaCha、内核分配器或驱动放进宿主，也不接主板。
 * IOMMU 只返回物理地址。字节仍由调用方按页交来，本文件不另做一套内存总控。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. createIommuLookup
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as DmaConfigRoot } from "../Config/DmaConfig";
import { ZerOS as HitRoot } from "../Enum/MapHit";
import { ZerOS as IommuConfigRoot } from "../../Iommu/Config/IommuConfig";
import { ZerOS as AccessRoot } from "../../Iommu/Enum/BusAccess";
import { ZerOS as ReasonRoot } from "../../Iommu/Enum/FaultReason";
import type { ZerOS as CommandRoot } from "../../Iommu/Structure/CommandResult";
import type { ZerOS as DeviceRoot } from "../../Iommu/Structure/IommuDevice";
import type { ZerOS as QueueRoot } from "./DmaQueue";
import type { ZerOS as MapRoot } from "../Structure/MappedRange";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Dma {
      const U32Max = DmaConfigRoot.Hardware.Dma.U32Max;
      const IovaSpaceBytes = DmaConfigRoot.Hardware.Dma.IovaSpaceBytes;
      const NullGuardBytes = DmaConfigRoot.Hardware.Dma.NullGuardBytes;
      const PageBytes = IommuConfigRoot.Hardware.Iommu.PageBytes;
      const GuardBytes = IommuConfigRoot.Hardware.Iommu.GuardBytes;
      const DomainCount = IommuConfigRoot.Hardware.Iommu.DomainCount;
      const PaLimit = IommuConfigRoot.Hardware.Iommu.PaLimit;
      const MapHit = HitRoot.Hardware.Dma.MapHit;
      const BusAccess = AccessRoot.Hardware.Iommu.BusAccess;
      const FaultReason = ReasonRoot.Hardware.Iommu.FaultReason;
      const lookupPrefix = "[ZerOS.Hardware.Dma.IommuLookup]";

      type IommuDevice = DeviceRoot.Hardware.Iommu.IommuDevice;
      type QueueLookup = QueueRoot.Hardware.Dma.QueueLookup;
      type MapQuery = MapRoot.Hardware.Dma.MapQuery;
      type MapSpan = MapRoot.Hardware.Dma.MapSpan;
      type MapHitCode = HitRoot.Hardware.Dma.MapHitCode;
      type BusAccessCode = AccessRoot.Hardware.Iommu.BusAccessCode;
      type TranslateFault = CommandRoot.Hardware.Iommu.TranslateFault;

      /* ------------------------------------------------------------------ */
      /* 2. 查找                                                             */
      /* ------------------------------------------------------------------ */

      function asNumber(value: number): number {
        /* 两边在类型里都是同一个字面量。收成 number 后，合同改掉一边才会在这里失败。 */
        return value;
      }

      function pageBase(value: number): number {
        return value - (value % PageBytes);
      }

      function pageOff(value: number): number {
        return value % PageBytes;
      }

      function miss(hit: MapHitCode): MapQuery {
        return { hit, span: null };
      }

      function accessesOf(toDev: boolean, fromDev: boolean): readonly BusAccessCode[] {
        const wanted: BusAccessCode[] = [];
        if (toDev) {
          wanted.push(BusAccess.Read);
        }
        if (fromDev) {
          wanted.push(BusAccess.Write);
        }
        return wanted;
      }

      /**
       * 把 IOMMU 的失败收成队列已经认识的命中码。
       * 域号本身不合法不是描述符 fault，要在 guard 判断之前抛出，避免把没绑定的域说成空指针保护区。
       * 保留位和高半地址没有单独的 `MapHit`。队列会把除权限以外的失败收成越界，所以这里用 Missing。
       */
      function classify(reason: TranslateFault, start: number): MapHitCode {
        if (reason === "bad-domain" || reason === "unbound") {
          throw new Error(`${lookupPrefix} domain is not bound`);
        }
        if (start < NullGuardBytes) {
          return MapHit.Guard;
        }
        switch (reason) {
          case FaultReason.Permission:
            return MapHit.Permission;
          case FaultReason.OutOfRange:
          case FaultReason.Reserved:
          case FaultReason.IovaHi:
            return MapHit.Missing;
          default: {
            const unexpected: never = reason;
            throw new Error(`${lookupPrefix} unknown translation fault ${String(unexpected)}`);
          }
        }
      }

      /**
       * 构造一次查找。
       * `domain` 必须是这台 IOMMU 上已经绑定的域。CTRL 要由调用方打开，这里不写寄存器。
       * `pages` 的键是页对齐物理地址，值必须是一页字节。构造时复制这份登记；
       * 之后再往调用方的 Map 里加页，不会进这一次查找。字节数组仍是同一块，描述符回写才看得见。
       */
      export interface IommuLookupOptions {
        readonly domainCount?: number;
      }

      export function createIommuLookup(
        device: IommuDevice,
        domain: number,
        pages: ReadonlyMap<number, Uint8Array>,
        options: IommuLookupOptions = {},
      ): QueueLookup {
        /* 两套合同的空指针保护区必须是同一段，否则 Guard 和 IOMMU 故障会对不上。 */
        if (asNumber(NullGuardBytes) !== asNumber(GuardBytes)) {
          throw new Error(`${lookupPrefix} null guard does not match the IOMMU`);
        }
        const domainCount = options.domainCount ?? DomainCount;
        if (!Number.isInteger(domainCount) || domainCount < 1 || domainCount > 255) {
          throw new Error(`${lookupPrefix} domainCount must be an integer in 1..255`);
        }
        if (!Number.isInteger(domain) || domain < 0 || domain >= domainCount) {
          throw new Error(`${lookupPrefix} domain is outside the block`);
        }
        const stored = new Map<number, Uint8Array>();
        for (const [pa, bytes] of pages) {
          if (!Number.isInteger(pa) || pa < 0 || pageOff(pa) !== 0 || pa >= PaLimit) {
            throw new Error(`${lookupPrefix} physical page is outside the translated space`);
          }
          if (!(bytes instanceof Uint8Array) || bytes.length !== PageBytes) {
            throw new Error(`${lookupPrefix} physical page length does not match the IOMMU page`);
          }
          stored.set(pa, bytes);
        }

        function requirePage(pa: number): Uint8Array {
          const bytes = stored.get(pa);
          if (bytes === undefined) {
            throw new Error(`${lookupPrefix} translated page has no bytes`);
          }
          return bytes;
        }

        /**
         * 成功翻译之后，把物理页拼回调用方的字节。
         * 描述符回写必须落在原来的数组上。物理页不连续，或不是同一块缓冲的相邻视图，就不能假装完成。
         */
        function locate(pas: readonly number[], length: number): MapSpan {
          const firstPa = pas[0];
          if (firstPa === undefined) {
            throw new Error(`${lookupPrefix} translation produced no page`);
          }
          const intra = pageOff(firstPa);
          const bytes0 = requirePage(pageBase(firstPa));
          let cover = bytes0;
          for (let index = 1; index < pas.length; index += 1) {
            const pa = pas[index];
            const prev = pas[index - 1];
            if (pa === undefined || prev === undefined) {
              throw new Error(`${lookupPrefix} translation produced no page`);
            }
            const base = pageBase(pa);
            const prevBase = pageBase(prev);
            if (base !== prevBase + PageBytes) {
              throw new Error(`${lookupPrefix} translated pages are not contiguous`);
            }
            const next = requirePage(base);
            if (next.buffer !== cover.buffer || next.byteOffset !== cover.byteOffset + cover.byteLength) {
              throw new Error(`${lookupPrefix} translated pages are not one buffer`);
            }
            cover = next;
          }
          const start = bytes0.byteOffset + intra;
          const end = start + length;
          const coverEnd = bytes0.byteOffset + (pas.length * PageBytes);
          if (end > coverEnd || end > bytes0.buffer.byteLength) {
            throw new Error(`${lookupPrefix} translated range leaves its buffer`);
          }
          return {
            bytes: new Uint8Array(bytes0.buffer, start, length),
            offset: 0,
          };
        }

        function probe(at: number, access: BusAccessCode, start: number): MapQuery | number {
          const translated = device.translate(domain, at, access, 0);
          if (!translated.ok) {
            return miss(classify(translated.reason, start));
          }
          if (pageOff(translated.pa) !== pageOff(at)) {
            throw new Error(`${lookupPrefix} translation offset does not match the IOVA`);
          }
          return translated.pa;
        }

        const lookup: QueueLookup = (iova, length, toDev, fromDev): MapQuery => {
          /* (1) 形状先于翻译。0 字节和越出 32 位不是一次总线访问，不能拿去冻域。 */
          if (!Number.isInteger(iova) || !Number.isInteger(length) || iova < 0 || iova > U32Max || length < 1) {
            return miss(MapHit.Overflow);
          }
          if (length > IovaSpaceBytes - iova) {
            return miss(MapHit.Overflow);
          }
          const wanted = accessesOf(toDev, fromDev);
          /* (2) NULL guard 优先于方向。有方向时仍问一次域，让故障把域冻住，结果仍是 Guard。 */
          if (iova < NullGuardBytes) {
            const access = wanted[0];
            if (access !== undefined) {
              /* 返回值故意丢掉：guard 不能因为翻译偶然成功就变成 Ok。冻结是这次访问的副作用。 */
              void probe(iova, access, iova);
            }
            return miss(MapHit.Guard);
          }
          /* (3) 两个方向都没要。这不是总线事务，返回权限不足，避免误伤只写页。 */
          if (wanted.length === 0) {
            return miss(MapHit.Permission);
          }
          /* (4) 逐页问这个域。前面的页成功、后面的页失败时，不能把整段当成已映射。 */
          const firstPage = pageBase(iova);
          const lastPage = pageBase(iova + length - 1);
          const pas: number[] = [];
          let page = firstPage;
          for (;;) {
            const at = page === firstPage ? iova : page;
            let pa = 0;
            for (const access of wanted) {
              const found = probe(at, access, iova);
              if (typeof found !== "number") {
                return found;
              }
              pa = found;
            }
            pas.push(pa);
            if (page === lastPage) {
              break;
            }
            const next = (page + PageBytes) >>> 0;
            if (next <= page) {
              throw new Error(`${lookupPrefix} page walk wrapped`);
            }
            page = next;
          }
          return { hit: MapHit.Ok, span: locate(pas, length) };
        };
        return lookup;
      }
    }
  }
}
