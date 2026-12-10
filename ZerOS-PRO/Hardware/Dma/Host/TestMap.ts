/**
 * @module ZerOS.Hardware.Dma.TestMap
 * @description 设备自检用的 IOVA 区间表
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只回答一段 IOVA 有没有被标成已映射、方向够不够。
 * 不建页表，不走 ZIOMMU1，也不在宿主里写 ChaCha 或内核算法。
 * NULL guard 即使被错误标上，查询仍然拒绝。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. createTestMap
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as ConfigRoot } from "../Config/DmaConfig";
import { ZerOS as HitRoot } from "../Enum/MapHit";
import type { ZerOS as MapRoot } from "../Structure/MappedRange";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Dma {
      const U32Max = ConfigRoot.Hardware.Dma.U32Max;
      const IovaSpaceBytes = ConfigRoot.Hardware.Dma.IovaSpaceBytes;
      const NullGuardBytes = ConfigRoot.Hardware.Dma.NullGuardBytes;
      const MapHit = HitRoot.Hardware.Dma.MapHit;
      const mapPrefix = "[ZerOS.Hardware.Dma.TestMap]";

      type MappedRange = MapRoot.Hardware.Dma.MappedRange;
      type MapQuery = MapRoot.Hardware.Dma.MapQuery;
      type MapTable = MapRoot.Hardware.Dma.MapTable;

      /* ------------------------------------------------------------------ */
      /* 2. 区间表                                                           */
      /* ------------------------------------------------------------------ */

      function overlaps(left: number, leftLength: number, right: number, rightLength: number): boolean {
        return left < right + rightLength && right < left + leftLength;
      }

      /**
       * 一块空的测试映射。
       * 映射记录按起点保存。查询要求整段落在同一条记录里，不把相邻记录拼成一段。
       */
      export function createTestMap(): MapTable {
        const regions: MappedRange[] = [];

        function fail(message: string): never {
          throw new Error(`${mapPrefix} ${message}`);
        }

        function mapRegion(region: MappedRange): void {
          const { iova, length, toDev, fromDev, bytes } = region;
          /* (1) 形状先核对。非法区间是测试台的错误，不是描述符 fault。 */
          if (!Number.isInteger(iova) || iova < 0 || iova > U32Max) {
            fail("range is outside the 32-bit IOVA space");
          }
          if (!Number.isInteger(length) || length < 1 || iova + length > IovaSpaceBytes) {
            fail("range is outside the 32-bit IOVA space");
          }
          if (!(bytes instanceof Uint8Array) || bytes.length !== length) {
            fail("range length does not match the bytes");
          }
          if (!toDev && !fromDev) {
            fail("range has no direction");
          }
          /* (2) guard 不能被标成可用。合同把 IOVA 0–64 KiB 留空。 */
          if (iova < NullGuardBytes) {
            fail("range intersects the null guard");
          }
          for (const existing of regions) {
            if (overlaps(iova, length, existing.iova, existing.length)) {
              fail("range overlaps");
            }
          }
          regions.push(region);
        }

        function region(iova: number): MappedRange | null {
          for (const existing of regions) {
            if (existing.iova === iova) {
              return existing;
            }
          }
          return null;
        }

        function unmap(iova: number): void {
          const index = regions.findIndex((existing) => existing.iova === iova);
          if (index < 0) {
            fail("unknown iova");
          }
          regions.splice(index, 1);
        }

        function lookup(iova: number, length: number, toDev: boolean, fromDev: boolean): MapQuery {
          /* 长度和空间先于“没有这条映射”。0 字节和越出 32 位都不是一次合法搬运。 */
          if (!Number.isInteger(iova) || !Number.isInteger(length) || iova < 0 || iova > U32Max || length < 1) {
            return { hit: MapHit.Overflow, span: null };
          }
          if (iova + length > IovaSpaceBytes) {
            return { hit: MapHit.Overflow, span: null };
          }
          if (iova < NullGuardBytes) {
            return { hit: MapHit.Guard, span: null };
          }
          for (const existing of regions) {
            if (iova < existing.iova || iova + length > existing.iova + existing.length) {
              continue;
            }
            const toOk = !toDev || existing.toDev;
            const fromOk = !fromDev || existing.fromDev;
            if (!toOk || !fromOk) {
              return { hit: MapHit.Permission, span: null };
            }
            return {
              hit: MapHit.Ok,
              span: {
                bytes: existing.bytes,
                offset: iova - existing.iova,
              },
            };
          }
          return { hit: MapHit.Missing, span: null };
        }

        return { mapRegion, region, unmap, lookup };
      }
    }
  }
}
