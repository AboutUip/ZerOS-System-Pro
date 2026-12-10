/**
 * @module ZerOS.Hardware.Dma.Descriptor
 * @description 已经从字节里读出的一条 ZDMA1 描述符
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只承载 32 字节布局里的字段。不分配环，也不判断映射。
 * `reserved` 单独留下，是因为合同要求这 8 字节必须为 0，设备要能看见它。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. Descriptor
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Dma {
      /** 一条描述符的字段。多字节数都按小端从环字节里读出。 */
      export interface Descriptor {
        /** IOVA 低 32 位。 */
        readonly iovaLo: number;
        /** IOVA 高 32 位。v1 必须是 0。 */
        readonly iovaHi: number;
        /** 字节长度。 */
        readonly length: number;
        /** FLAGS。 */
        readonly flags: number;
        /** STATUS。 */
        readonly status: number;
        /** 驱动令牌。设备原样回写。 */
        readonly cookie: bigint;
        /** 末尾 8 字节。不是 0 就是保留位错误。 */
        readonly reserved: bigint;
      }
    }
  }
}
