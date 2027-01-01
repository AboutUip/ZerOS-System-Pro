import type { ZerOS as ExpansionRoot } from "../../Motherboard/Slot/Expansion/ExpansionProvider";
import { ZerOS as RuntimeRoot } from "../Bootstrap/SandboxRuntime";
import { ZerOS as ConfigRoot } from "../Config/SandboxConfig";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Sandbox {
      const config = ConfigRoot.Hardware.Sandbox.SandboxConfig;
      const sandbox = RuntimeRoot.Hardware.Sandbox.createSandboxRuntime();
      type Completion = RuntimeRoot.Hardware.Sandbox.Completion;

      /** Queue callers must forward the absolute deadline for run. */
      export const ReferenceSandboxProvider = {
        ProviderId: "ZerOS-Reference-Sandbox",
        ProviderVendor: "ZerOS-Team",
        ActiveProtocol: config.ExchangeProtocol,
        DeviceProtocol: config.Protocol,
        RemoteQueue: { endpoint: config.Endpoint, generation: 1n, queues: 1 },
        Load(): void { sandbox.reset(); },
        Boot(): void { sandbox.reset(); },
        Exchange(): Uint8Array { throw new Error("ZSP2 requires a queue submission"); },
        async Queue(queue: number, op: number, object: number, inputs: readonly Uint8Array[], outputs: readonly number[], deadline = 0n): Promise<Completion> {
          const invalid = { status: 1, detail: 0, result: new Uint8Array() };
          if (queue !== 1 || object !== 0 || outputs.some(n => !Number.isSafeInteger(n) || n < 1)) return invalid;
          let size = 0;
          for (const vector of inputs) {
            if (vector.length === 0) return invalid;
            size += vector.length;
            if (size > config.ImageBytes + 16) return { ...invalid, status: 6 };
          }
          const input = new Uint8Array(size);
          let cursor = 0;
          for (const vector of inputs) { input.set(vector, cursor); cursor += vector.length; }
          return sandbox.submit(op, input, outputs.reduce((sum, n) => sum + n, 0), deadline);
        },
      } satisfies ExpansionRoot.Hardware.Motherboard.Slot.ExpansionProvider;
    }
  }
}
