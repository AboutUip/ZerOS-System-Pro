/**
 * @module ZerOS.Hardware.Entropy.HealthGate
 * @description RCT / APT 门的形状
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只描述逐字节健康门返回什么。
 * 计数器在 Host 里。这里不采样，也不锁存设备寄存器。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. HealthGate
 */

import type { ZerOS as BitRoot } from "../Enum/TrngBit";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Entropy {
      /**
       * 逐字节 RCT 与 APT。
       * `push` 返回 0 表示这个字节通过；返回 ADR-014 的 RCT 或 APT 错误码表示刚刚失败。
       * 失败后 APT 窗口从失败字节重新开始，RCT 连续计数不清。
       */
      export interface HealthGate {
        reset(): void;
        push(byte: number): BitRoot.Hardware.Entropy.ErrorCodeValue;
      }
    }
  }
}
