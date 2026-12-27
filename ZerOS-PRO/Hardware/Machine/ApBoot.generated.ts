/* 自动生成，不要手改。源：Toolchain/gen-machine-layout.mjs + Hardware/Machine/BringupSpec.json */
/* bringup spec 740f940d68ccfe6a */
export namespace ZerOS {
  export namespace Hardware {
    export namespace Machine {
      export const ApBootLayout = {
        Schema: "zeros.bringup.spec/1",
        ProbeCore: 3n,
        RecordBaseBytes: 99461888n,
        RecordBaseBits: 795695104n,
        RecordBytes: 256n,
        RecordAlignBytes: 64n,
        MaxAps: 1n,
        KcpuBaseBytes: 99463168n,
        KcpuBaseBits: 795705344n,
        KcpuControlBytes: 32768n,
        KcpuBootStackBytes: 16384n,
        KcpuEmergencyStackBytes: 16384n,
        KcpuIrqStackBytes: 16384n,
        KcpuIdleStackBytes: 16384n,
        KcpuTotalBytes: 98304n,
        KcpuTotalBits: 786432n,
        KcpuAlignBytes: 4096n,
        KcpuMaxAps: 1n,
        KcpuAckOffsetBytes: 256n,
        KcpuAckOffsetBits: 2048n,
        KcpuNonceOffsetBytes: 120n,
        KcpuNonceOffsetBits: 960n,
        BootStackTopOffsetBytes: 49152n,
        BootStackTopBits: 796098560n,
        IrqStackTopOffsetBytes: 81920n,
        IrqStackTopBits: 796360704n,
        DeadlineMs: 5000n,
        StartupWindowBaseBytes: 99463168n,
        StartupWindowBaseBits: 795705344n,
        StartupWindowEndBytes: 134348800n,
        StartupWindowEndBits: 1074790400n,
        StartupWindowBytes: 34885632n,
        StartupWindowBits: 279085056n,
      } as const;
    }
  }
}
