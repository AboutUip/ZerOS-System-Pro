/**
 * @module ZerOS.Hardware.Dma.MapHit
 * @description 测试映射的查询结果
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 这不是 ZIOMMU1 寄存器，也不是页表项。
 * 自检和 IOMMU 适配都用它区分：区间可用、没有映射、方向不对、落在 NULL guard、或超出 32 位 IOVA。
 * 队列再把后四类收成合同里的越界或权限。适配器负责问域，这一份枚举不走路表。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. MapHit
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Dma {
      /** 一次 IOVA 区间查询的结果。 */
      export const MapHit = {
        /** 整段都在一条已映射区间里，方向也够。 */
        Ok: "ok",
        /** 没有任何已映射区间盖住整段。 */
        Missing: "missing",
        /** 盖住了，但是方向不够。 */
        Permission: "permission",
        /** 与 IOVA `0–64 KiB` 相交。 */
        Guard: "guard",
        /** 不是正的长度，或越过 32 位空间。 */
        Overflow: "overflow",
      } as const;

      /** `MapHit` 的取值。 */
      export type MapHitCode = (typeof MapHit)[keyof typeof MapHit];
    }
  }
}
