import { ZerOS as MachineRoot } from "../../Machine/MachineLayout.generated";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Sandbox {
      export const SandboxConfig = {
        Protocol: "ZSP2",
        ExchangeProtocol: "ZXD2",
        OfficialPort: 4,
        Endpoint: 5n,
        ImageBytes: MachineRoot.Hardware.Machine.ImageBudgetOctets,
        MemoryBytes: 256 * 1024 * 1024,
        Jobs: 16,
      } as const;
    }
  }
}
