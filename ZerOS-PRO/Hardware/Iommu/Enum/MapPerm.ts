/**
 * @module ZerOS.Hardware.Iommu.MapPerm
 * @description 安装映射时的方向
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * ADR-013 写了三种方向：TO_DEV 只读、FROM_DEV 只写、双向读写。
 * 名字用这三档，不另加可执行映射。这一轮没有 DMA 描述符，方向由宿主安装页表时传入。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. MapPerm
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Iommu {
      /** 叶页表项的 R/W。两级 AND 之后仍然是这一档。 */
      export const MapPerm = {
        /** 设备读内存。R=1，W=0。 */
        ToDevice: "to-device",
        /** 设备写内存。R=0，W=1。 */
        FromDevice: "from-device",
        /** 双向。R=1，W=1。 */
        Both: "both",
      } as const;

      /** `MapPerm` 的取值。 */
      export type MapPermCode = (typeof MapPerm)[keyof typeof MapPerm];
    }
  }
}
