/* @generated cores machine layout. Source: MachineSpec.cores.json; spec 9d309d5d61db7010. */
export namespace ZerOS {
  export namespace Hardware {
    export namespace Machine {
      export const CoreLayout = {
        Schema: "zeros.machine.spec/1",
        ResidentCore: 0,
        SandboxCore: 0,
        SandboxMode: "off",
        LoaderCore: 3,
        UserCores: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15] as const,
        SlotBits: 268435456n,
        DataFloorBits: 1048576n,
        KcpuReserveBytes: 131072n,
        KcpuReserveBits: 1048576n,
        UserWindowBits: 267386880n,
        KcpuBaseBits(core: number): bigint {
          if (core < 1) return 0n;
          return 1048576n + BigInt(core + 1) * 268435456n - 1048576n;
        },
        UserWindowEndBits(core: number): bigint {
          if (core < 1) return 1048576n + BigInt(core + 1) * 268435456n;
          return CoreLayout.KcpuBaseBits(core);
        },
        VIrqPageBits(core: number): bigint {
          if (core < 1) return 0n;
          return CoreLayout.UserWindowEndBits(core) - 32768n;
        },
      } as const;
    }
  }
}
