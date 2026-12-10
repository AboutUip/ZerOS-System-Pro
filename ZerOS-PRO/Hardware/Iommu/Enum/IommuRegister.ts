/**
 * @module ZerOS.Hardware.Iommu.IommuRegister
 * @description ZIOMMU1 控制块偏移
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只列 ADR-013 §2.5 / Hardware-Contract §4 已经点名的寄存器，顺序与那张表相同。
 * ZIOMMU1.md 写明偏移由协议冻结，但正文只给了名字，没有数字。
 * 这里按名单从平台块起点每 4 字节排一个字，不插入合同没写的寄存器。
 * 不解释读写副作用。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. IommuRegister
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Iommu {
      /**
       * 相对 `MachineSpec.iommu.baseBytes` 的偏移。
       * `0x02C` 起直到页尾是空洞：读 0，写忽略。
       */
      export const IommuRegister = {
        /** `0x000` CTRL。使能、故障中断使能、复位。 */
        Ctrl: 0x000,
        /** `0x004` STATUS。ready / error / 当前域数。只读。 */
        Status: 0x004,
        /** `0x008` FAULT_STATUS。故障有效和原因。只读。 */
        FaultStatus: 0x008,
        /** `0x00C` FAULT_ADDR。触发故障的 IOVA。只读。 */
        FaultAddr: 0x00c,
        /** `0x010` FAULT_DOMAIN。触发故障的域号。只读。 */
        FaultDomain: 0x010,
        /** `0x014` FAULT_IRQ。故障线配置与确认。 */
        FaultIrq: 0x014,
        /** `0x018` INVALIDATE。发起失效。 */
        Invalidate: 0x018,
        /** `0x01C` INVALIDATE_ADDR。地址失效用的 IOVA。 */
        InvalidateAddr: 0x01c,
        /** `0x020` INVALIDATE_DOMAIN。域失效用的域号。 */
        InvalidateDomain: 0x020,
        /** `0x024` INVALIDATE_COMPLETE。失效做完才是 1。只读。 */
        InvalidateComplete: 0x024,
        /** `0x028` DOMAIN_COUNT。域数上限。只读。 */
        DomainCount: 0x028,
      } as const;
    }
  }
}
