/** MMIO gate miss shared with the motherboard's DMA and IOMMU checks. */
export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      export class MmioMiss extends Error {
        readonly bit: bigint;
        constructor(bit: bigint) {
          super("MMIO transaction requires a device response");
          this.bit = bit;
        }
      }
    }
  }
}
