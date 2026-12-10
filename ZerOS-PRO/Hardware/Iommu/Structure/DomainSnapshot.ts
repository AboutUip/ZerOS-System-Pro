/**
 * @module ZerOS.Hardware.Iommu.DomainSnapshot
 * @description 一个域的只读快照
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 给自检查冻结、隔离和页表是否还在。
 * 不提供修改域的方法。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. DomainSnapshot
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Iommu {
      /** 某一个域此刻的状态。未绑定时 `device` 为 0，要以 `bound` 为准。 */
      export interface DomainSnapshot {
        readonly bound: boolean;
        readonly device: number;
        readonly frozen: boolean;
        readonly isolated: boolean;
        readonly deviceReset: boolean;
        readonly tablesHeld: boolean;
        /** 第一次故障之后又发生的次数。 */
        readonly repeatFaults: number;
      }
    }
  }
}
