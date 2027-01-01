/** ZSP2 job ownership. Each job has a fresh, unprivileged ZCP3 address space. */
import { ZerOS as ConfigRoot } from "../Config/SandboxConfig";
import { ZerOS as ContractRoot } from "../../Cpu/Native/ImageContract";
import { ZerOS as RuntimeRoot } from "../../Cpu/Native/ZbinRuntime";
import { ZerOS as CoreRoot } from "../../Cpu/Native/Zcp3Core";
import { ZerOS as ClockRoot } from "../../Clock/Bootstrap/HostClock";
import { JobStreams } from "./JobStreams";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Sandbox {
      const Config = ConfigRoot.Hardware.Sandbox.SandboxConfig;
      const Status = CoreRoot.Hardware.Cpu.Zcp3Status;
      const Runtime = RuntimeRoot.Hardware.Cpu.ZbinRuntime;
      const inspectImage = ContractRoot.Hardware.Cpu.inspectImage;
      const now = ClockRoot.Hardware.Clock.nowNs;
      type ImageInspection = ContractRoot.Hardware.Cpu.ImageInspection;

      export interface SandboxRuntimeOptions {
        readonly imageBytesMax?: number;
        readonly memoryBytesMax?: number;
        readonly jobs?: number;
      }

      interface Job {
        readonly image: RuntimeRoot.Hardware.Cpu.ZbinRuntimeInstallation;
        readonly resident: bigint;
        readonly budget: bigint;
        readonly streams: JobStreams;
        state: "created" | "running" | "finished" | "destroyed";
        started: bigint;
        elapsed: bigint;
      }

      export interface Completion {
        readonly status: number;
        readonly detail: number;
        readonly result: Uint8Array;
      }

      function complete(status: number, words: readonly bigint[] = [], detail = 0): Completion {
        const result = new Uint8Array(words.length * 8);
        const view = new DataView(result.buffer);
        words.forEach((word, index) => { view.setBigUint64(index * 8, word, true); });
        return { status, detail, result };
      }

      export interface SandboxRuntimeHandle {
        readonly imageBytesMax: number;
        validateImage(octets: Uint8Array): ImageInspection;
        submit(op: number, input: Uint8Array, capacity: number, deadline: bigint): Promise<Completion>;
        reset(): void;
      }

      export function createSandboxRuntime(options: SandboxRuntimeOptions = {}): SandboxRuntimeHandle {
        const imageBytesMax = options.imageBytesMax ?? Config.ImageBytes;
        const memoryBytesMax = options.memoryBytesMax ?? Config.MemoryBytes;
        const maxJobs = options.jobs ?? Config.Jobs;
        for (const value of [imageBytesMax, memoryBytesMax, maxJobs]) {
          if (!Number.isSafeInteger(value) || value < 1) throw new RangeError("invalid ZSP2 budget");
        }
        const jobs = new Map<bigint, Job>();
        let lastId = 0n;
        let resident = 0n;

        function validateImage(octets: Uint8Array): ImageInspection {
          return inspectImage(octets, { role: "exec", maxEffectiveImageBytes: BigInt(imageBytesMax) });
        }

        function destroy(id: bigint, job: Job): void {
          job.state = "destroyed";
          resident -= job.resident;
          jobs.delete(id);
        }

        async function submit(op: number, input: Uint8Array, capacity: number, deadline: bigint): Promise<Completion> {
          if (!Number.isSafeInteger(capacity) || capacity < 0 || deadline < 0n) return complete(Status.Invalid);
          if (deadline !== 0n && now() >= deadline) return complete(Status.Timeout);
          if (op !== 1 && op !== 2 && op !== 3 && op !== 4) return complete(Status.Unsupported);
          const header = op === 1 || op === 2 ? 16 : 8;
          if (input.length < header) return complete(Status.Invalid);
          const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
          const first = view.getBigUint64(0, true);
          if (header === 16 ? view.getBigUint64(8, true) !== BigInt(input.length - header) : input.length !== header) {
            return complete(Status.Invalid);
          }
          if (op === 1) {
            if (first === 0n) return complete(Status.Invalid);
            if (capacity < 8) return complete(Status.Small, [], 8);
            if (jobs.size >= maxJobs || first > BigInt(memoryBytesMax) || input.length - header > imageBytesMax) {
              return complete(Status.Resource);
            }
            try {
              const bytes = input.slice(header);
              const plan = validateImage(bytes).plan;
              if (plan === null || plan.totalMappedBytes > first || resident + plan.totalMappedBytes > BigInt(memoryBytesMax)) {
                return complete(Status.Resource);
              }
              const streams = new JobStreams();
              const runtime = new Runtime({ memoryLimitBytes: first, maxEffectiveImageBytes: BigInt(imageBytesMax), blockBytes: first,
                platform: { svc: (envelope, address): number | null => streams.svc(envelope, address) },
              });
              const image = runtime.loadExecutable(bytes, { role: "exec", supervisor: false });
              if (deadline !== 0n && now() >= deadline) return complete(Status.Timeout);
              image.memory.setDirtyTracking(false);
              const id = ++lastId;
              jobs.set(id, { image, streams, budget: first, state: "created", started: 0n, elapsed: 0n, resident: image.totalMappedBytes });
              resident += image.totalMappedBytes;
              return complete(Status.Ok, [id]);
            } catch (error: unknown) {
              if (error instanceof RangeError || (error instanceof RuntimeRoot.Hardware.Cpu.ZbinRuntimeError && error.code === "ZBIN_RUNTIME_ALLOC")) {
                return complete(Status.Resource);
              }
              return complete(Status.Invalid);
            }
          }
          const job = jobs.get(first);
          if (job === undefined) return complete(Status.Stale);
          if (op === 4) {
            destroy(first, job);
            return complete(Status.Ok);
          }
          if (op === 3) {
            if (capacity < 24) return complete(Status.Small, [], 24);
            const running = job.state === "running";
            return complete(Status.Ok, [running ? 1n : 0n, running ? now() - job.started : job.elapsed, job.resident]);
          }
          if (job.state !== "created") return complete(job.state === "running" ? Status.Busy : Status.Stale);
          if (deadline === 0n) return complete(Status.Invalid);
          if (capacity < 16) return complete(Status.Small, [], 16);
          if (BigInt(input.length - header) > job.budget) return complete(Status.Resource);
          job.started = now();
          job.state = "running";
          try {
            job.streams.bind(job.image, input.subarray(header), Math.min(capacity - 16, Number(job.budget)));
            while (jobs.get(first) === job) {
              if (now() >= deadline) return complete(Status.Timeout);
              const result = job.image.runSlice(16384, { preemptStride: 64, shouldPreempt: () => now() >= deadline });
              if (now() >= deadline) return complete(Status.Timeout);
              if (job.streams.overflow) return complete(Status.Resource);
              if (result.kind === "halt" || job.streams.exit !== null) {
                return { status: Status.Ok, detail: 0, result: job.streams.result(job.streams.exit ?? job.image.core.getRegister(0)) };
              }
              if (result.kind === "fault" || result.kind === "service-wait") return complete(Status.Fault);
              await new Promise<void>(resolve => { setTimeout(resolve, 0); });
            }
            return complete(Status.Cancelled);
          } catch {
            return complete(Status.Fault);
          } finally {
            job.streams.release();
            job.elapsed = now() - job.started;
            if (jobs.has(first)) job.state = "finished";
          }
        }
        return { imageBytesMax, validateImage, submit, reset(): void { for (const [id, job] of jobs) destroy(id, job); } };
      }
    }
  }
}
