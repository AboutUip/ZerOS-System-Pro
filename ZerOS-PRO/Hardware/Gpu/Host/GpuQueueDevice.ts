import { ZerOS as GpuCore } from "../Structure/GpuProtocol";
import type { ZerOS as GpuTypes } from "../Structure/GpuProtocol";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Gpu {
      const protocol = GpuCore.Hardware.Gpu.Protocol;
      type GpuDevice = GpuTypes.Hardware.Gpu.Protocol.GpuDevice;
      type Result<T> = GpuTypes.Hardware.Gpu.Protocol.Result<T>;

      const maxBindings = 16;
      const maxResources = 1024;
      const maxTransfer = 65536;
      const config = {
        ...protocol.SoftwareConfig,
        residentBytes: 8n * 1024n * 1024n,
        bufferBytes: 8n * 1024n * 1024n,
        pixels: 2n * 1024n * 1024n,
        workItems: 262144n,
        compute: 1,
      };
      const status = {
        OK: 0n, INVALID: 1n, UNSUPPORTED: 2n, OVERFLOW: 5n,
        RESOURCE: 6n, LOST: 15n, TIMEOUT: 13n,
      } as const satisfies Record<GpuTypes.Hardware.Gpu.Protocol.ProtocolCode, bigint>;

      interface Binding {
        readonly device: GpuDevice;
        readonly resources: Set<bigint>;
        request: Uint8Array | undefined;
        reply: Uint8Array | undefined;
        fence: bigint | undefined;
        lost: boolean;
      }

      export interface GpuQueueOptions {
        /** Clock from the motherboard, in guest monotonic nanoseconds. */
        readonly nowNs: () => bigint;
        /** Set supervisor device attention, including while the owner is blocked. */
        readonly notify: () => void;
        /** Schedule the next device turn. This callback must not run it inline. */
        readonly schedule?: (work: () => void) => void;
      }

      function words(...values: readonly bigint[]): Uint8Array {
        const data = new Uint8Array(values.length * 8);
        const view = new DataView(data.buffer);
        values.forEach((value, i) => { view.setBigUint64(i * 8, value, true); });
        return data;
      }

      function response<T>(result: Result<T>, fields: (value: T) => readonly bigint[]): Uint8Array {
        return result.ok ? words(status.OK, ...fields(result.value)) : words(status[result.code]);
      }

      /** The offscreen GPU queue. No linkage to console surfaces or legacy accelerators. */
      export class GpuQueueDevice {
        private readonly bindings = new Map<bigint, Binding>();
        private readonly ready = new Set<bigint>();
        private readonly schedule: (work: () => void) => void;
        private scheduled = false;
        private lastBinding = 0n;

        constructor(private readonly options: GpuQueueOptions) {
          this.schedule = options.schedule ?? ((work): void => { setTimeout(work, 0); });
        }

        open(key: bigint): number {
          if (key <= this.lastBinding || key > 0x7fffffffn) return -22;
          if (this.bindings.size >= maxBindings) return -24;
          const device = protocol.createDevice(config, {
            generation: key, autoComplete: false, nowNs: this.options.nowNs,
          });
          this.bindings.set(key, { device, resources: new Set(), request: undefined, reply: undefined, fence: undefined, lost: false });
          this.lastBinding = key;
          return 0;
        }

        submit(key: bigint, bytes: Uint8Array): number {
          const binding = this.bindings.get(key);
          if (binding === undefined) return -9;
          if (binding.lost) return -32;
          if (bytes.length < 8 || bytes.length > maxTransfer) return -22;
          if (binding.request !== undefined || binding.reply !== undefined) return -11;
          binding.request = Uint8Array.from(bytes);
          this.enqueue(key);
          return 0;
        }

        receive(key: bigint, bytes: number): Uint8Array | number {
          const binding = this.bindings.get(key);
          if (binding === undefined) return -9;
          if (!Number.isSafeInteger(bytes) || bytes < 8 || bytes > maxTransfer) return -22;
          const reply = binding.reply;
          if (reply === undefined) return binding.lost ? -32 : -11;
          if (reply.length > bytes) return -34;
          binding.reply = undefined;
          return reply;
        }

        close(key: bigint): number {
          if (!this.bindings.delete(key)) return -9;
          this.ready.delete(key);
          this.options.notify();
          return 0;
        }

        reset(): void {
          this.bindings.clear();
          this.ready.clear();
          this.lastBinding = 0n;
          this.options.notify();
        }

        private enqueue(key: bigint): void {
          this.ready.add(key);
          if (this.scheduled) return;
          this.scheduled = true;
          this.schedule(() => { this.run(); });
        }

        private run(): void {
          this.scheduled = false;
          const key = this.ready.values().next().value;
          if (key === undefined) return;
          this.ready.delete(key);
          const binding = this.bindings.get(key);
          if (binding !== undefined) {
            try {
              if (binding.fence !== undefined) {
                const done = binding.device.complete(binding.fence);
                if (!done.ok || done.value.completed !== 1n) throw new Error("ZGP2 completion failed");
                binding.fence = undefined;
              } else if (binding.request !== undefined) {
                const request = binding.request;
                binding.request = undefined;
                binding.reply = this.execute(binding, request);
                this.options.notify();
              }
            } catch {
              const needsReply = binding.request !== undefined || binding.reply !== undefined || binding.fence === undefined;
              binding.device.loseDevice();
              binding.resources.clear();
              binding.lost = true;
              binding.fence = undefined;
              binding.request = undefined;
              binding.reply = needsReply ? words(status.LOST) : undefined;
              this.options.notify();
            }
            // Complete a queued batch before later commands on its binding;
            // other bindings already ready get their turn first.
            if (this.bindings.get(key) === binding && this.hasWork(binding)) {
              this.ready.add(key);
            }
          }
          const next = this.ready.values().next().value;
          if (next !== undefined) this.enqueue(next);
        }

        private hasWork(binding: Binding): boolean {
          return binding.fence !== undefined || binding.request !== undefined;
        }

        private execute(binding: Binding, input: Uint8Array): Uint8Array {
          const device = binding.device;
          const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
          const get = (i: number): bigint => view.getBigUint64(i * 8, true);
          const size = input.length;
          const invalid = (): Uint8Array => words(status.INVALID);
          const created = (result: ReturnType<GpuDevice["buffer"]>): Uint8Array => response(result, ({ handle }) => {
            binding.resources.add(handle);
            return [handle];
          });
          switch (get(0)) {
            case 1n: // buffer(length)
              if (size !== 16) return invalid();
              if (binding.resources.size >= maxResources) return words(status.RESOURCE);
              return created(device.buffer(get(1)));
            case 2n: // surface(width, height, format)
              if (size !== 32 || get(3) > 3n) return invalid();
              if (binding.resources.size >= maxResources) return words(status.RESOURCE);
              return created(device.surface(get(1), get(2), Number(get(3))));
            case 3n: // upload(resource, offset, data:bytes)
              if (size < 32 || get(3) !== BigInt(size - 32)) return invalid();
              return response(device.upload(get(1), get(2), input.subarray(32)), ({ written }) => [written]);
            case 4n: { // download(resource, offset, length)
              if (size !== 32 || get(3) > BigInt(maxTransfer - 16)) return invalid();
              const result = device.download(get(1), get(2), get(3));
              if (!result.ok) return words(status[result.code]);
              const reply = new Uint8Array(16 + result.value.data.length);
              reply.set(words(status.OK, result.value.bytes));
              reply.set(result.value.data, 16);
              return reply;
            }
            case 5n: { // batch(commands:bytes)
              if (size < 16 || get(1) !== BigInt(size - 16)) return invalid();
              const result = device.batch(input.subarray(16));
              return response(result, ({ fence }) => {
                binding.fence = fence;
                return [fence];
              });
            }
            case 6n: // wait(fence)
              if (size !== 16) return invalid();
              return response(device.wait(get(1)), ({ finishedNs }) => [finishedNs]);
            case 7n: // drop(resource)
              if (size !== 16) return invalid();
              return response(device.drop(get(1)), () => { binding.resources.delete(get(1)); return []; });
            case 8n: { // usage()
              if (size !== 8) return invalid();
              const { residentBytes, allocatedBytes, copiesBytes, readbacksBytes } = device.usage();
              return words(status.OK, residentBytes, allocatedBytes, copiesBytes, readbacksBytes);
            }
            default:
              return words(status.UNSUPPORTED);
          }
        }
      }
    }
  }
}
