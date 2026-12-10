/**
 * @module ZerOS.Hardware.Iommu.MmioResult
 * @description 一次平台块 MMIO 的结果
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只描述读或写的结果，不执行访问。
 * 成功时 `value` 是 32 位读数；写成功时 `value` 为 0。
 * 失败时没有数据，只有 fault 分类。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. MmioDone / MmioFailed
 */

import type { ZerOS as FaultRoot } from "../Enum/MmioFault";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Iommu {
      /** 对齐的 32 位访问完成。 */
      export interface MmioDone {
        readonly ok: true;
        /** 读到的寄存器字。写成功时是 0。 */
        readonly value: number;
      }

      /** 总线 fault。这一次访问不改寄存器。 */
      export interface MmioFailed {
        readonly ok: false;
        readonly fault: FaultRoot.Hardware.Iommu.MmioFaultCode;
      }

      /** 一次平台块访问的两种结局。 */
      export type MmioResult = MmioDone | MmioFailed;
    }
  }
}
