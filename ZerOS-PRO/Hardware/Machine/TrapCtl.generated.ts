/* 自动生成，不要手改。源：Toolchain/gen-machine-layout.mjs + Hardware/Machine/BringupSpec.json。 */
/* bringup spec 827059c63d22b22e */
export namespace ZerOS {
  export namespace Hardware {
    export namespace Machine {
      export const BringupLayout = {
        Schema: "zeros.bringup.spec/1",
        TrapCtlBaseBytes: 84017152n,
        TrapCtlBaseBits: 672137216n,
        TrapCtlBytes: 256n,
        IrqStackBytes: 16384n,
        TrapCtlTotalBytes: 16640n,
        TrapCtlAlignBytes: 4096n,
        TrapCtlEntrySymbol: "timerTrapEntry",
        TrapCtlFieldBytes: {
          Magic: 0n,
          Version: 8n,
          IrqStackTopBits: 16n,
          TimerEntryPc: 24n,
          TimerDeadlineNs: 32n,
          TimerTrapCount: 40n,
          TimerPending: 48n,
          TimerLost: 56n,
          TimerLateMaxNs: 64n,
          IrqStackHighWater: 72n,
          Safe: 80n,
          InTrap: 88n,
          GuestSelfTicks: 96n,
          Reserved: 104n,
        } as const,
        TrapCtlFieldBits: {
          Magic: 0n,
          Version: 64n,
          IrqStackTopBits: 128n,
          TimerEntryPc: 192n,
          TimerDeadlineNs: 256n,
          TimerTrapCount: 320n,
          TimerPending: 384n,
          TimerLost: 448n,
          TimerLateMaxNs: 512n,
          IrqStackHighWater: 576n,
          Safe: 640n,
          InTrap: 704n,
          GuestSelfTicks: 768n,
          Reserved: 832n,
        } as const,
      } as const;
    }
  }
}
