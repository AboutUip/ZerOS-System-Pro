import { ZerOS as Clock } from "../../Clock/Bootstrap/HostClock";
import { ZerOS as Gpu } from "../../Gpu/Host/GpuQueueDevice";
import { ZerOS as Layout } from "../../Machine/MachineLayout.generated";
import { ZerOS as Locks } from "../../Cpu/Native/SmpLockPage";
import { ZerOS as Input } from "../../Input/Config/InputWireLayout";

interface PhysicalRam {
  readByteSpan(address: bigint, bytes: number): Uint8Array;
  writeByteSpan(address: bigint, data: Uint8Array): void;
}

const Machine = Layout.Hardware.Machine;
const lock = Locks.Hardware.Cpu;
const reserved = [
  [0n, 4096n],
  [BigInt(Machine.MapArenaOriginBits) / 8n, BigInt(Machine.MapArenaEndBits) / 8n],
  [BigInt(lock.SmpLockBaseBit) / 8n, BigInt(lock.SmpLockBaseBit + lock.SmpLockBitLength) / 8n],
  [BigInt(Input.Hardware.Input.SharedPageBaseBit) / 8n, BigInt(Input.Hardware.Input.SharedPageEndBit) / 8n],
] as const;

/** Only the supervisor's private CPU-to-board channel can reach this seat. */
export class GpuQueueSeat {
  private readonly device: Gpu.Hardware.Gpu.GpuQueueDevice;

  constructor(private readonly ram: PhysicalRam, notify: () => void) {
    this.device = new Gpu.Hardware.Gpu.GpuQueueDevice({ nowNs: Clock.Hardware.Clock.nowNs, notify });
  }

  reset(): void { this.device.reset(); }

  transfer(action: bigint, binding: bigint, address: bigint, bytes: bigint): bigint {
    if (binding <= 0n || binding > 0x7fffffffffffffffn) return -22n;
    if (action === 1n || action === 4n) {
      if (address !== 0n || bytes !== 0n) return -22n;
      return BigInt(action === 1n ? this.device.open(binding) : this.device.close(binding));
    }
    if ((action !== 2n && action !== 3n) || bytes < 8n || bytes > 65536n) return -22n;
    if (address < 0n || address > BigInt(Machine.RamBytes) - bytes
      || reserved.some(([start, end]) => address < end && start < address + bytes)) return -14n;
    // MemoryLink already takes byte coordinates. Do not probe the destination by reading it.
    if (action === 2n) {
      const snapshot = this.ram.readByteSpan(address, Number(bytes));
      if (snapshot.length !== Number(bytes)) return -14n;
      return BigInt(this.device.submit(binding, snapshot));
    }
    const result = this.device.receive(binding, Number(bytes));
    if (typeof result === "number") return BigInt(result);
    this.ram.writeByteSpan(address, result);
    return BigInt(result.length);
  }
}
