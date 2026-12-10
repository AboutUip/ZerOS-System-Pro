/**
 * @module ZerOS.Hardware.Dma.DescriptorBit
 * @description ZDMA1 描述符 FLAGS 与 STATUS
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 位号按 Hardware-Contract §3：
 * FLAGS bit0 TO_DEV，bit1 FROM_DEV，bit2 IE，bit3 FENCE，bit4 FIRST，bit5 LAST。
 * STATUS bit0 OWN，bit1 DONE，bit2 ERROR，bit3 CANCELLED。
 * 没有在合同里点名的位不是合法发布值。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. FLAGS
 *   2. STATUS
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Dma {
      /* ------------------------------------------------------------------ */
      /* 1. FLAGS                                                            */
      /* ------------------------------------------------------------------ */

      /** 描述符 FLAGS。驱动在置 OWN 之前写好。 */
      export const FlagBit = {
        /** 内存到设备。映射需要让设备读。 */
        ToDev: 0x1,
        /** 设备到内存。映射需要让设备写。 */
        FromDev: 0x2,
        /** 这一笔完成后把电平线拉高。 */
        Ie: 0x4,
        /** 设备侧顺序。同一队列本来就不能越过它。 */
        Fence: 0x8,
        /** 合同里的链首标记。参考模型不另做聚集。 */
        First: 0x10,
        /** 合同里的链尾标记。参考模型不另做聚集。 */
        Last: 0x20,
      } as const;

      /** FLAGS 里合同点过名的位。其余位在发布时必须是 0。 */
      export const FlagKnown = FlagBit.ToDev
        | FlagBit.FromDev
        | FlagBit.Ie
        | FlagBit.Fence
        | FlagBit.First
        | FlagBit.Last;

      /* ------------------------------------------------------------------ */
      /* 2. STATUS                                                           */
      /* ------------------------------------------------------------------ */

      /** 描述符 STATUS。驱动发布时只置 OWN，完成位由设备回写。 */
      export const StatusBit = {
        /** 驱动交给设备。设备退休时清掉。 */
        Own: 0x1,
        /** 设备已经退休这一笔。 */
        Done: 0x2,
        /** 这一笔失败。与 DONE 同时置位。 */
        Error: 0x4,
        /** 复位把还在途中的描述符中止。 */
        Cancelled: 0x8,
      } as const;
    }
  }
}
