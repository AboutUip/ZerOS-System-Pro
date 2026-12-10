/**
 * @module ZerOS.Hardware.Entropy.Capability
 * @description ZBAR1 能力项编号与标志
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * ADR-013 列出标准能力的名字和 flags 的位，没有另给一张编号表。
 * 编号按该名单的顺序从 1 起，只为了能力项的 id 字段有稳定的字。
 * 发现 REG_BLOCK 时同时核对 id、offset 和 length。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. CapId
 *   2. CapFlag
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Entropy {
      /* ------------------------------------------------------------------ */
      /* 1. CapId                                                            */
      /* ------------------------------------------------------------------ */

      /**
       * 标准能力 id。
       * 顺序就是 ADR-013 写的 REG_BLOCK、DMA、MSI、COHERENCY、RESET、ERROR_LOG、IRQ、DOORBELL_PAGE。
       */
      export const CapId = {
        RegBlock: 1,
        Dma: 2,
        Msi: 3,
        Coherency: 4,
        Reset: 5,
        ErrorLog: 6,
        Irq: 7,
        DoorbellPage: 8,
      } as const;

      /* ------------------------------------------------------------------ */
      /* 2. CapFlag                                                          */
      /* ------------------------------------------------------------------ */

      /** 能力项 flags。bit4–7 必须为 0。TRNG 的 REG_BLOCK 只置 REQUIRED。 */
      export const CapFlag = {
        /** 未知的 required 能力拒绝绑定。 */
        Required: 0x1,
        /** 仅 REG_BLOCK 内的整页可以给用户映射。TRNG 不置这一位。 */
        UserMappable: 0x2,
        /** 用户映射是否可写。未置位则只读。TRNG 不置这一位。 */
        Writeable: 0x4,
        /** 指向用户门铃页。TRNG 没有门铃页。 */
        DoorbellPage: 0x8,
      } as const;
    }
  }
}
