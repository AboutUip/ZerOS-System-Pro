/**
 * @module ZerOS.Hardware.Entropy.HealthGate
 * @description RCT 与 APT 的逐字节实现
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 按 ADR-014 §2.4 的截止值检查原始字节。
 * 不做 stuck（那要时钟和 FIFO），不吸收熵池，不产出 DRBG。
 * 失败只返回错误码；寄存器锁存由设备做。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. createHealthGate
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as ConfigRoot } from "../Config/EntropyConfig";
import { ZerOS as BitRoot } from "../Enum/TrngBit";
import type { ZerOS as GateRoot } from "../Structure/HealthGate";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Entropy {
      const RctCutoff = ConfigRoot.Hardware.Entropy.RctCutoff;
      const AptWindowBytes = ConfigRoot.Hardware.Entropy.AptWindowBytes;
      const AptCutoff = ConfigRoot.Hardware.Entropy.AptCutoff;
      const ErrorCode = BitRoot.Hardware.Entropy.ErrorCode;
      type ErrorCodeValue = BitRoot.Hardware.Entropy.ErrorCodeValue;
      const gatePrefix = "[ZerOS.Hardware.Entropy.HealthGate]";

      /**
       * 新建一台独立的字节门。
       * 每块设备自己持有，SOFT_RESET 时 `reset`，不和别的设备共用计数。
       */
      export function createHealthGate(): GateRoot.Hardware.Entropy.HealthGate {
        /* RCT 跨窗口连续计。-1 表示还没有字节，避免把 0 当成“已经重复”。 */
        let lastByte = -1;
        let run = 0;
        /* APT 是非重叠窗口。失败字节成为下一窗的第一个样本。 */
        const counts = new Uint16Array(256);
        let filled = 0;

        function reset(): void {
          lastByte = -1;
          run = 0;
          counts.fill(0);
          filled = 0;
        }

        function push(byte: number): ErrorCodeValue {
          if (!Number.isInteger(byte) || byte < 0 || byte > 255) {
            throw new Error(`${gatePrefix} health byte is out of range`);
          }
          /* (1) RCT：连续相同字节数到截止就失败。计数留着，给下一次调用接着用。 */
          if (byte === lastByte) {
            run += 1;
          } else {
            lastByte = byte;
            run = 1;
          }
          if (run >= RctCutoff) {
            return ErrorCode.Rct;
          }
          /* (2) APT：窗口内某个值达到截止就失败，并从该字节重开窗口。 */
          const seen = counts[byte];
          if (seen === undefined) {
            throw new Error(`${gatePrefix} health histogram missed a byte`);
          }
          const next = seen + 1;
          if (next >= AptCutoff) {
            counts.fill(0);
            counts[byte] = 1;
            filled = 1;
            return ErrorCode.Apt;
          }
          counts[byte] = next;
          filled += 1;
          /* (3) 满窗且没有超截止，整窗作废重计。RCT 不在这里清。 */
          if (filled === AptWindowBytes) {
            counts.fill(0);
            filled = 0;
          }
          return ErrorCode.None;
        }

        return { reset, push };
      }
    }
  }
}
