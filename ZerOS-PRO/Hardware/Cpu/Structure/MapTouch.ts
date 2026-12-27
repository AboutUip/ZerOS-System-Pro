/**
 * @module ZerOS.Hardware.Cpu.MapTouch
 * @description 一次映射读要不要调页
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只描述查询结果的形状。不分配，也不访问扩展口。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 调页请求
 *   2. 查询结果
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      /**
       * 某一页还没进线性字节空间。
       * `offset` 是句柄里的字节 u64 偏移。`count` 是这一页里仍属于 rN 的八位组数，不超过一页。
       * `address` 是这一页在线性字节空间里的起始字节 u64 地址。
       */
      export interface FillPage {
        readonly port: number;
        readonly handle: number;
        readonly offset: bigint;
        readonly address: bigint;
        readonly count: number;
        readonly generation: number;
      }

      /**
       * 连续缺页合并成的一次搬运请求。`count` 是整段八位组数（可跨多页），
       * `pageCount` 是这段包含的页数；同一映射、同一代、偏移与地址连续才合并。
       */
      export interface FillRun {
        readonly port: number;
        readonly handle: number;
        readonly offset: bigint;
        readonly address: bigint;
        readonly count: number;
        readonly pageCount: number;
        readonly generation: number;
      }

      /**
       * 一次读或写落在哪。
       * `ram` 是映射区以外，按原来的线性字节空间做。
       * `ready` 是映射区内、需要的页都已经调入。
       * `fill` 是还缺的页，调用方必须先搬运再读。
       * `fault` 是落在映射区但没有整段落在一次仍有效的映射里。
       */
      export type MapTouch =
        | { readonly kind: "ram" }
        | { readonly kind: "ready" }
        | { readonly kind: "fill"; readonly pages: readonly FillPage[] }
        | { readonly kind: "fault" };

      /** 一次仍有效的映射占的字节 u64 范围。卸下时先把这些八位组写成 0。 */
      export interface MapRegion {
        readonly address: bigint;
        readonly octets: bigint;
      }
    }
  }
}
