import type { ZerOS as CoreRoot } from "../Native/Zcp3Core";
import { ZerOS as MachineRoot } from "../../Machine/MachineLayout.generated";

/** Isolated physical bus for the IRQ diagnostics' real device routes and sparse RAM. */
export function irqBus(
  load: (bit: bigint, length: number) => Uint8Array | string,
  store: (bit: bigint, bytes: Uint8Array) => string | null,
): CoreRoot.Hardware.Cpu.Zcp3BridgeMemoryMapping {
  function read(address: bigint, length: number): Uint8Array {
    const bytes = load(address * 8n, length);
    if (typeof bytes === "string") throw new Error(bytes);
    return bytes;
  }
  function write(address: bigint, bytes: Uint8Array): void {
    const error = store(address * 8n, bytes);
    if (error !== null) throw new Error(error);
  }
  return {
    kind: "bridge", start: 0n, length: BigInt(MachineRoot.Hardware.Machine.LineBytes), readable: true, writable: true,
    read(address, width): bigint {
      const bytes = read(address, width);
      let value = 0n;
      for (let i = width - 1; i >= 0; i--) value = (value << 8n) | BigInt(bytes[i] ?? 0);
      return value;
    },
    write(address, value, width): void {
      const bytes = new Uint8Array(width);
      for (let i = 0; i < width; i++) bytes[i] = Number((value >> BigInt(i * 8)) & 255n);
      write(address, bytes);
    },
    readBytes: (address, length): Uint8Array => read(address, Number(length)),
    writeBytes: write,
  };
}
