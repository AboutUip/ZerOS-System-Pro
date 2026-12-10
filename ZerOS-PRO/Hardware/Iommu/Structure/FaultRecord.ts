/**
 * @module ZerOS.Hardware.Iommu.FaultRecord
 * @description 第一次故障锁存的记录
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 合同要求故障记下 `{device, iova, reason}`，ADR-013 还记下 domain。
 * 这是宿主能读到的那一份，不是新的 MMIO 寄存器。
 * 重复故障不覆盖它。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. FaultRecord
 */

import type { ZerOS as ReasonRoot } from "../Enum/FaultReason";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Iommu {
      /** 域被冻住时留下的第一笔。 */
      export interface FaultRecord {
        /** 绑定到该域的设备号。 */
        readonly device: number;
        /** 域号。生命周期内不复用，直到解绑。 */
        readonly domain: number;
        /** 触发故障的低 32 位 IOVA。 */
        readonly iova: number;
        /** 四类原因之一。 */
        readonly reason: ReasonRoot.Hardware.Iommu.FaultReasonCode;
      }
    }
  }
}
