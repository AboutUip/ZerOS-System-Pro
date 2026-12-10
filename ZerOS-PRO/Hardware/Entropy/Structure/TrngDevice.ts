/**
 * @module ZerOS.Hardware.Entropy.TrngDevice
 * @description 熵设备对外的宿主表面
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只描述参考模型能被自检和将来的主板节拍调用的操作。
 * 不实现寄存器，也不提供驱动、系统调用或 DRBG。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. TrngOptions
 *   2. TrngDevice
 */

import type { ZerOS as MmioRoot } from "./MmioResult";
import type { ZerOS as SourceRoot } from "./RawEntropy";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Entropy {
      /**
       * 创建时可以换源和时钟。
       * 都不传时用宿主 `crypto.getRandomValues` 和 `Date.now`。
       * 这是测试台和主板的注入点，不是 MMIO。
       */
      export interface TrngOptions {
        readonly source?: SourceRoot.Hardware.Entropy.RawEntropy;
        /** 返回单调毫秒。测试台给虚拟时钟。 */
        readonly now?: () => number;
      }

      /**
       * 一块已经上电复位的 TRNG。
       * `read` / `write` 的 offset 相对 BAR0。`bits` 必须是 32。
       * `pump` 是宿主采样节拍，不是客机寄存器。
       */
      export interface TrngDevice {
        read(offset: number, bits: number): MmioRoot.Hardware.Entropy.MmioResult;
        write(offset: number, bits: number, value: number): MmioRoot.Hardware.Entropy.MmioResult;
        /** 向源要一整条 FIFO 的新字。源这一拍给多少就收多少。 */
        pump(): void;
        /** 虚拟时钟向前走，然后采样，再检查 stuck。 */
        advance(milliseconds: number): void;
        /** 电平线当前是否为高。 */
        lineAsserted(): boolean;
        /** MachineSpec 分配的线号。 */
        irqLine(): number;
      }
    }
  }
}
