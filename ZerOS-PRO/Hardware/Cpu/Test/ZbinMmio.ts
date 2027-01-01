import { ZerOS as RuntimeRoot } from "../Native/ZbinRuntime";
import { ZerOS as MachineRoot } from "../../Machine/MachineLayout.generated";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      /** Test bus: only the selected BAR and private witness RAM are accessible. */
      export function runMmioImage(image: Uint8Array, ram: Map<number, number>,
        isRegister: (octet: number) => boolean, read: (bit: bigint) => Uint8Array,
        write: (bit: bigint, bytes: Uint8Array) => void, limit: number): bigint {
        const start = BigInt(MachineRoot.Hardware.Machine.LineBytes);
        const runtime = new RuntimeRoot.Hardware.Cpu.ZbinRuntime({
          addressSpace: { start, end: start * 2n },
          extraMappings: [{
            kind: "bridge", start: 0n, length: start, readable: true, writable: true,
            read(address, width): bigint {
              const octet = Number(address);
              if (isRegister(octet)) {
                if (width !== 4 || address % 4n !== 0n) throw new Error("unaligned MMIO read");
                const bytes = read(address * 8n);
                return BigInt(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true));
              }
              let value = 0n;
              for (let i = 0; i < width; i++) value |= BigInt(ram.get(octet + i) ?? 0) << BigInt(i * 8);
              return value;
            },
            write(address, value, width): void {
              const octet = Number(address);
              if (isRegister(octet)) {
                if (width !== 4 || address % 4n !== 0n) throw new Error("unaligned MMIO write");
                const bytes = new Uint8Array(4);
                new DataView(bytes.buffer).setUint32(0, Number(value), true);
                write(address * 8n, bytes);
                return;
              }
              for (let i = 0; i < width; i++) ram.set(octet + i, Number((value >> BigInt(i * 8)) & 255n));
            },
          }],
        });
        const loaded = runtime.loadExecutable(image, { supervisor: true });
        const result = loaded.runSlice(limit);
        if (result.kind !== "halt") throw new Error(result.fault?.message ?? result.kind);
        return loaded.core.getRegister(0);
      }
    }
  }
}
