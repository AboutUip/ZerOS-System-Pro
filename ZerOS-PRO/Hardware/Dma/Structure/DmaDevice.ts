/**
 * @module ZerOS.Hardware.Dma.DmaDevice
 * @description DMA 参考设备对外的宿主表面
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只描述自检和将来的主板节拍能调用的操作。
 * 不实现寄存器，不提供驱动，也不表示虚拟硬件已经补齐。
 * `mapRegion` 仍是测试映射，只给 DMA 自己的自检把 IOVA 标成已映射。
 * 接到 IOMMU 域的查找不在这张表面上。这也不表示设备已经坐上主板。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. DmaDevice
 */

import type { ZerOS as MmioRoot } from "./MmioResult";
import type { ZerOS as MapRoot } from "./MappedRange";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Dma {
      /**
       * 一块已经上电复位的 DMA 参考设备。
       * `read` / `write` 的 offset 相对 BAR0。`bits` 必须是 32。
       * `mapRegion` 不是 MMIO。它只给自检把 IOVA 标成已映射。
       * `service` 才是设备退休描述符的节拍。写门铃只改 TAIL。
       */
      export interface DmaDevice {
        read(offset: number, bits: number): MmioRoot.Hardware.Dma.MmioResult;
        write(offset: number, bits: number, value: number): MmioRoot.Hardware.Dma.MmioResult;
        mapRegion(region: MapRoot.Hardware.Dma.MappedRange): void;
        unmapRegion(iova: number): void;
        service(queue: number, limit: number): number;
        /** 电平线当前是否为高。 */
        lineAsserted(): boolean;
        /** 参考模型自检用的线号。不是 MachineSpec 的分配。 */
        irqLine(): number;
      }
    }
  }
}
