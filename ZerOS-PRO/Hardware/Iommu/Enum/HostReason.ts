/**
 * @module ZerOS.Hardware.Iommu.HostReason
 * @description 宿主操作被拒绝的原因
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 这些字符串不是 MMIO 寄存器位。自检直接操作设备时用它们区分拒绝原因。
 * 页表故障仍走 FaultReason，不在这里再写一遍。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 绑定
 *   2. 映射与分配
 *   3. 释放与重建
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Iommu {
      /* ------------------------------------------------------------------ */
      /* 1. 绑定                                                             */
      /* ------------------------------------------------------------------ */

      /** `bind` 失败。成功时没有原因码。 */
      export const BindReason = {
        /** 设备号不是 0 到 2^32-1 的整数。 */
        BadDevice: "bad-device",
        /** 这台设备已经有一个域。 */
        Busy: "busy",
        /** 16 个域都已绑定。 */
        Full: "full",
      } as const;

      /** `BindReason` 的取值。 */
      export type BindReasonCode = (typeof BindReason)[keyof typeof BindReason];

      /* ------------------------------------------------------------------ */
      /* 2. 映射与分配                                                       */
      /* ------------------------------------------------------------------ */

      /** `map` / `plantPte` / `alloc` 失败。 */
      export const MapReason = {
        /** 域号不在 0 到域数减一。 */
        BadDomain: "bad-domain",
        /** 这个域还没有设备。 */
        Unbound: "unbound",
        /** 域已经因故障冻住，不能再装映射。 */
        Frozen: "frozen",
        /** 设备复位已记下，页表还不能改。 */
        Resetting: "resetting",
        /** 页表已经释放，要先重建域。 */
        NoTables: "no-tables",
        /** IOVA 或物理地址不是 4 KiB 对齐。 */
        Misaligned: "misaligned",
        /** IOVA 落在 0 到 64 KiB。 */
        NullGuard: "null-guard",
        /** 这一页是前一次分配留下的保护页。 */
        Guard: "guard",
        /** 这一页已经有存在位。 */
        Overlap: "overlap",
        /** 物理页落在 MMIO 窗口里，不能进 DMA 域。 */
        Mmio: "mmio",
        /** 地址不是可用的页号。 */
        BadAddress: "bad-address",
        /** 方向不是合同写的三档之一。 */
        BadPerm: "bad-perm",
        /** 字节数不是正的页倍数。 */
        BadSize: "bad-size",
        /** 32 位 IOVA 里已经放不下这次分配和它的保护页。 */
        NoSpace: "no-space",
      } as const;

      /** `MapReason` 的取值。 */
      export type MapReasonCode = (typeof MapReason)[keyof typeof MapReason];

      /* ------------------------------------------------------------------ */
      /* 3. 释放与重建                                                       */
      /* ------------------------------------------------------------------ */

      /** `releaseTables` / `unbind` / `resetDevice` / `rebuild` 失败。 */
      export const StepReason = {
        /** 域号不在范围内。 */
        BadDomain: "bad-domain",
        /** 这个域还没有设备。 */
        Unbound: "unbound",
        /** 失效还没完成，或已经超时隔离。 */
        InvalidatePending: "invalidate-pending",
        /** 还没有一次盖住该域的失效完成。 */
        NotCovered: "not-covered",
        /** 页表还在，不能先解绑。 */
        TablesHeld: "tables-held",
        /** 还没有记下设备复位，不能重建。 */
        NeedReset: "need-reset",
      } as const;

      /** `StepReason` 的取值。 */
      export type StepReasonCode = (typeof StepReason)[keyof typeof StepReason];
    }
  }
}
