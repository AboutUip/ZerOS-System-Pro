/**
 * @module ZerOS.Hardware.Clock.MmioResult
 * @description 一次定时器寄存器访问的结果
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只描述读或写的两种结局，不执行访问。
 * 成功时 `value` 是 32 位读数；写成功时 `value` 为 0。
 * 失败时没有数据。比较器不因这次失败而改变。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. MmioDone / MmioFailed
 */

import type { ZerOS as FaultRoot } from "../Enum/MmioFault";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Clock {
      /** 对齐的 32 位访问完成。 */
      export interface MmioDone {
        readonly ok: true;
        /** 读到的寄存器字。写成功时是 0。 */
        readonly value: number;
      }

      /** 访问被拒绝。设备状态与访问前相同。 */
      export interface MmioFailed {
        readonly ok: false;
        readonly fault: FaultRoot.Hardware.Clock.MmioFaultCode;
      }

      /** 一次寄存器访问的两种结局。 */
      export type MmioResult = MmioDone | MmioFailed;
    }
  }
}
