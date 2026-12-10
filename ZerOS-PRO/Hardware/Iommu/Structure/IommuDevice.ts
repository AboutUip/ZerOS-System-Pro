/**
 * @module ZerOS.Hardware.Iommu.IommuDevice
 * @description IOMMU 参考模型的宿主表面
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只描述自检能调用的操作。
 * 不实现寄存器，不接主板，也不提供驱动或系统调用。
 * `read` / `write` 的 offset 相对平台块起点，不是客户机的 BAR。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. IommuDevice
 */

import type { ZerOS as AccessRoot } from "../Enum/BusAccess";
import type { ZerOS as PermRoot } from "../Enum/MapPerm";
import type { ZerOS as CommandRoot } from "./CommandResult";
import type { ZerOS as SnapshotRoot } from "./DomainSnapshot";
import type { ZerOS as FaultRoot } from "./FaultRecord";
import type { ZerOS as MmioRoot } from "./MmioResult";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Iommu {
      /**
       * 一块已经上电的 ZIOMMU1 平台块。
       * 映射和翻译是宿主侧的页表操作，对应内核装页，不是客机驱动寄存器。
       */
      export interface IommuDevice {
        read(offset: number, bits: number): MmioRoot.Hardware.Iommu.MmioResult;
        write(offset: number, bits: number, value: number): MmioRoot.Hardware.Iommu.MmioResult;
        /** 给一台设备分配一个空域。同一设备不能有第二个域。 */
        bind(deviceId: number): CommandRoot.Hardware.Iommu.BindResult;
        /** 把一页物理地址装进域。空指针保护区和 MMIO 窗口会被拒绝。 */
        map(
          domain: number,
          iova: number,
          pa: number,
          perm: PermRoot.Hardware.Iommu.MapPermCode,
        ): CommandRoot.Hardware.Iommu.MapResult;
        /**
         * 把调用方给的 32 位字写进叶项。
         * 用来放进合同禁止的位，正常映射走 `map`。
         */
        plantPte(domain: number, iova: number, pte: number): CommandRoot.Hardware.Iommu.MapResult;
        /** 往已经存在的上一级表项里或进若干位，不新建表项。 */
        plantPgdBits(domain: number, iova: number, bits: number): CommandRoot.Hardware.Iommu.MapResult;
        /** 按两级页表翻译。故障会冻住该域。 */
        translate(
          domain: number,
          iova: number,
          access: AccessRoot.Hardware.Iommu.BusAccessCode,
          iovaHi: number,
        ): CommandRoot.Hardware.Iommu.TranslateResult;
        /** 首适配分配 IOVA，并在后面留一页未映射的保护页。 */
        alloc(domain: number, bytes: number): CommandRoot.Hardware.Iommu.AllocResult;
        /** 只有盖住该域的失效已经完成，才释放页表和 IOVA。 */
        releaseTables(domain: number): CommandRoot.Hardware.Iommu.StepResult;
        /** 页表还在时不能解绑，域号也不收回。 */
        unbind(domain: number): CommandRoot.Hardware.Iommu.StepResult;
        /** 记下设备已经复位。不释放页表，也不自动解除冻结。 */
        resetDevice(domain: number): CommandRoot.Hardware.Iommu.StepResult;
        /** 页表已释放并且设备复位已记下之后，重新建一个空域。 */
        rebuild(domain: number): CommandRoot.Hardware.Iommu.StepResult;
        /**
         * 测试台注入：下一次失效停在未完成。
         * 不是寄存器。超时之后再关掉注入也不会把页表放掉。
         */
        injectInvalidateStall(on: boolean): void;
        /** 虚拟时钟向前走，不真正睡眠。用来碰到 100 ms 上限。 */
        advance(milliseconds: number): void;
        /** 故障电平线当前是否为高。屏蔽后为低，状态位仍可在寄存器里读到。 */
        lineAsserted(): boolean;
        /** MachineSpec 分配的故障线号。 */
        irqLine(): number;
        /** 平台块物理基址。 */
        baseBytes(): number;
        /** 第一笔故障。还没有故障时是 null。 */
        faultRecord(): FaultRoot.Hardware.Iommu.FaultRecord | null;
        /** 故障审计笔数，含第一笔。 */
        auditCount(): number;
        domainSnapshot(domain: number): SnapshotRoot.Hardware.Iommu.DomainSnapshot;
        /**
         * 叶项原字。
         * 页表还在但这一页没装时是 0。页表已经释放时是 null。
         */
        pteAt(domain: number, iova: number): number | null;
      }
    }
  }
}
