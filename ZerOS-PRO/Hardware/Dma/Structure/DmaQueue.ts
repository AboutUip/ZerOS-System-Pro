/**
 * @module ZerOS.Hardware.Dma.DmaQueue
 * @description 一个队列引擎的宿主表面
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只描述一个队列怎么被 BAR 壳调用。
 * 不解码门铃页地址，也不拥有 ZBAR1 公共头。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. DmaQueueEngine
 */

import type { ZerOS as EffectRoot } from "../Enum/RegisterEffect";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Dma {
      /**
       * 一个队列的寄存器和退休引擎。
       * `read` 返回 null 表示这个偏移不是环寄存器。
       */
      export interface DmaQueueEngine {
        read(register: number): number | null;
        write(register: number, value: number): EffectRoot.Hardware.Dma.RegisterEffectCode;
        /** 按顺序最多退休 `limit` 条。门铃本身不调用它。 */
        service(limit: number): number;
        /** 掩掉本队列之后的复位：中止在途描述符，再把寄存器清回上电值。 */
        reset(): void;
        /** 这段 IOVA 是否还被本队列的环或已发布描述符占用。 */
        uses(iova: number, length: number): boolean;
        /** 当前 ERROR_CODE。 */
        errorBits(): number;
        /** 有没有还没被读走的 IE。 */
        irqPending(): boolean;
      }
    }
  }
}
