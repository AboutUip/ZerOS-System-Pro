/* @generated cores AP layout. Source: BringupSpec.cores.json; spec 5019a48d9a34d007. */
export namespace ZerOS {
  export namespace Hardware {
    export namespace Machine {
      export const CoreApBoot = {
        Schema: "zeros.bringup.cores/1",
        ProbeCores: [1, 2, 3, 4, 5, 6, 7] as const,
        MaxAps: 7,
        RecordBaseBits(core: number): bigint {
          return (132096n + BigInt(core) * 256n) * 8n;
        },
        KcpuBaseBits(core: number): bigint {
          if (core < 1) return 0n;
          return 1048576n + BigInt(core + 1) * 268435456n - 1048576n;
        },
        AckBits(core: number): bigint {
          if (core < 1) return 0n;
          return CoreApBoot.KcpuBaseBits(core) + 2048n;
        },
        CanaryBits(core: number): bigint {
          if (core < 1) return 0n;
          return CoreApBoot.KcpuBaseBits(core) + 1048064n;
        },
        StartupWindowBaseBits(core: number): bigint {
          if (core < 1) return 0n;
          return 1048576n + BigInt(core) * 268435456n;
        },
        StartupWindowBits: 268435456n,
        UserWindowEndBits(core: number): bigint {
          return CoreApBoot.KcpuBaseBits(core);
        },
        VIrqPageBits(core: number): bigint {
          return CoreApBoot.UserWindowEndBits(core) - 32768n;
        },
        TvbrBaseBits(core: number): bigint {
          return (16777216n + BigInt(core) * 4096n) * 8n;
        },
        DeadlineMs: 5000n,
      } as const;
    }
  }
}
