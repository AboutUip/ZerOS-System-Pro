/**
 * @module ZerOS.Hardware.Dma.MappedRange
 * @description 测试映射的区间和查询形状
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 这是设备自检用的映射记录，不是 ZIOMMU1 页表，也不是 MMIO 寄存器。
 * 字节数组由调用方持有。设备回写描述符时写进同一块数组，不另抄一份。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. MappedRange
 *   2. 查询结果
 *   3. MapTable
 */

import type { ZerOS as HitRoot } from "../Enum/MapHit";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Dma {
      /* ------------------------------------------------------------------ */
      /* 1. MappedRange                                                      */
      /* ------------------------------------------------------------------ */

      /**
       * 一段已经标成映射的 IOVA。
       * `toDev` 允许设备读内存，`fromDev` 允许设备写内存。双向两个都置。
       */
      export interface MappedRange {
        /** 区间起点，32 位 IOVA。 */
        readonly iova: number;
        /** 区间字节数。必须和 `bytes.length` 相同。 */
        readonly length: number;
        /** 设备可以读这段。对应描述符 TO_DEV。 */
        readonly toDev: boolean;
        /** 设备可以写这段。对应描述符 FROM_DEV，也对应描述符回写。 */
        readonly fromDev: boolean;
        /** 调用方的字节。描述符环和缓冲都放在这里。 */
        readonly bytes: Uint8Array;
      }

      /* ------------------------------------------------------------------ */
      /* 2. 查询结果                                                         */
      /* ------------------------------------------------------------------ */

      /** 查询命中时，描述符字节在 `bytes` 里的起点。 */
      export interface MapSpan {
        readonly bytes: Uint8Array;
        /** 相对于 `bytes` 的字节下标，对应该次查询的 IOVA。 */
        readonly offset: number;
      }

      /** 一次区间查询。未命中时 `span` 是 null。 */
      export interface MapQuery {
        readonly hit: HitRoot.Hardware.Dma.MapHitCode;
        readonly span: MapSpan | null;
      }

      /* ------------------------------------------------------------------ */
      /* 3. MapTable                                                         */
      /* ------------------------------------------------------------------ */

      /**
       * 设备内部的测试映射表。
       * `region` 按映射时的起点查找。解映射必须用同一个起点。
       */
      export interface MapTable {
        mapRegion(region: MappedRange): void;
        region(iova: number): MappedRange | null;
        unmap(iova: number): void;
        lookup(iova: number, length: number, toDev: boolean, fromDev: boolean): MapQuery;
      }
    }
  }
}
