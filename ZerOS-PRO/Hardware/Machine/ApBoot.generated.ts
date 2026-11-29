/* 自动生成，不要手改。源：Toolchain/gen-machine-layout.mjs + Hardware/Machine/BringupSpec.json */
/* bringup spec 827059c63d22b22e */
export namespace ZerOS {
  export namespace Hardware {
    export namespace Machine {
      export const ApBootLayout = {
        Schema: "zeros.bringup.spec/1",
        ProbeCore: 3n,
        RecordBaseBytes: 100207360n,
        RecordBaseBits: 801658880n,
        RecordBytes: 256n,
        RecordAlignBytes: 64n,
        MaxAps: 1n,
        KcpuBaseBytes: 100208640n,
        KcpuBaseBits: 801669120n,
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
        BootStackTopBits: 802062336n,
        IrqStackTopOffsetBytes: 81920n,
        IrqStackTopBits: 802324480n,
        DeadlineMs: 5000n,
        StartupWindowBaseBytes: 100208640n,
        StartupWindowBaseBits: 801669120n,
        StartupWindowEndBytes: 134348800n,
        StartupWindowEndBits: 1074790400n,
        StartupWindowBytes: 34140160n,
        StartupWindowBits: 273121280n,
      } as const;
    }
  }
}
