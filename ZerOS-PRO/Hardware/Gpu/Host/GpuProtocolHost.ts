/**
 * @module ZerOS.Hardware.Gpu.GpuProtocolHost
 * @description Live host adapter for the ZGP2 GPU protocol device.
 *
 * The adapter owns a ZGP2 device used by the GPU runtime and accelerator:
 * frame surfaces track resolution generations, texture resources are explicit
 * surfaces with upload/drop lifecycle, and compute batches exercise the real
 * dispatch/reduce path with upload, fence wait and readback accounting.
 */
import { ZerOS as ProtocolRoot } from "../Structure/GpuProtocol";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Gpu {
      const createDevice = ProtocolRoot.Hardware.Gpu.Protocol.createDevice;
      const ExtensionConfig = ProtocolRoot.Hardware.Gpu.Protocol.ExtensionConfig;
      const Format = ProtocolRoot.Hardware.Gpu.Protocol.Format;
      const DrawOp = ProtocolRoot.Hardware.Gpu.Protocol.DrawOp;
      const encodeBatch = ProtocolRoot.Hardware.Gpu.Protocol.encodeBatch;
      const drawCommand = ProtocolRoot.Hardware.Gpu.Protocol.drawCommand;
      type GpuDevice = ProtocolRoot.Hardware.Gpu.Protocol.GpuDevice;
      type GpuConfig = ProtocolRoot.Hardware.Gpu.Protocol.GpuConfig;
      type Result<T> = ProtocolRoot.Hardware.Gpu.Protocol.Result<T>;
      type UsageSnapshot = ProtocolRoot.Hardware.Gpu.Protocol.UsageSnapshot;
      type DeviceCounters = ProtocolRoot.Hardware.Gpu.Protocol.DeviceCounters;
      type GpuResourceHandle = bigint;

      /** 宿主时钟换算成纳秒；协议设备的 dispatchNs/reduceNs 用同一把钟。 */
      function hostNowNs(): bigint {
        return BigInt(Math.floor(performance.now() * 1000000));
      }

      /**
       * 一次通用计算的分段耗时。computeNs 取协议设备计数器，只含命令执行；
       * totalMs 含资源建立/上传、批提交、fence 等待、下载和回收。
       */
      export interface GpuComputeTimings {
        readonly uploadMs: number;
        readonly submitMs: number;
        readonly waitMs: number;
        readonly downloadMs: number;
        readonly cleanupMs: number;
        readonly totalMs: number;
        readonly computeNs: bigint;
      }

      export interface GpuComputeSummary {
        readonly kind: "dispatch" | "reduce";
        readonly elements: number;
        readonly op: number;
        readonly fence: bigint;
        readonly timings: GpuComputeTimings;
        readonly result: number;
      }

      export interface GpuProtocolSnapshot {
        readonly protocolId: "ZGP2";
        readonly mode: "gpu-reference" | "cpu-reference";
        readonly generation: bigint;
        readonly frameWidth: number;
        readonly frameHeight: number;
        readonly frameHandle: bigint | null;
        readonly frameBytes: bigint;
        readonly lastFence: bigint;
        readonly framesPresented: number;
        readonly usage: UsageSnapshot;
        readonly counters: DeviceCounters;
        readonly lastCompute: GpuComputeSummary | null;
      }

      export interface GpuComputeResult {
        readonly values: Uint32Array;
        readonly fence: bigint;
        readonly timings: GpuComputeTimings;
      }

      export interface GpuReduceResult {
        readonly value: number;
        readonly fence: bigint;
        readonly timings: GpuComputeTimings;
      }

      function unwrap<T>(result: Result<T>, label: string): T {
        if (!result.ok) {
          throw new Error(`[ZerOS.Hardware.Gpu.GpuProtocolHost] ${label}: ${result.code} ${result.message}`.trim());
        }
        return result.value;
      }

      export class GpuProtocolHost {
        private readonly device: GpuDevice;
        private frameHandle: bigint | null = null;
        private frameWidth = 0;
        private frameHeight = 0;
        private frameBytes = 0n;
        /* Packed RGB frames are expanded directly into the protocol device's sparse RGBA pages. */
        private scratchHandle: bigint | null = null;
        private lastFence = 0n;
        private framesPresented = 0;
        private lastCompute: GpuComputeSummary | null = null;

        public constructor(config: GpuConfig = ExtensionConfig, generation = 1n, nowNs?: () => bigint) {
          this.device = createDevice(config, { generation, nowNs: nowNs ?? hostNowNs });
        }

        public get generation(): bigint {
          return this.device.generation;
        }

        public get currentFrame(): { readonly width: number; readonly height: number; readonly handle: bigint | null } {
          return { width: this.frameWidth, height: this.frameHeight, handle: this.frameHandle };
        }

        /** Rebuild the frame surface for a new resolution; the old surface is dropped. */
        public configureFrame(width: number, height: number): bigint {
          if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
            throw new Error("[ZerOS.Hardware.Gpu.GpuProtocolHost] frame size must be positive integers");
          }
          this.dropHandle(this.frameHandle);
          this.frameHandle = null;
          this.frameBytes = 0n;
          const created = unwrap(
            this.device.surface(BigInt(width), BigInt(height), Format.Rgba8),
            "frame surface",
          );
          this.frameHandle = created.handle;
          this.frameWidth = width;
          this.frameHeight = height;
          this.frameBytes = created.bytes;
          return created.handle;
        }

        /** Upload a complete RGB frame as RGBA8 and complete a protocol fence. */
        public presentPixels(pixels: Uint32Array, width: number, height: number): bigint {
          if (pixels.length !== width * height) {
            throw new Error("[ZerOS.Hardware.Gpu.GpuProtocolHost] frame length mismatch");
          }
          if (this.frameHandle === null || this.frameWidth !== width || this.frameHeight !== height) {
            this.configureFrame(width, height);
          }
          const handle = this.frameHandle;
          if (handle === null) {
            throw new Error("[ZerOS.Hardware.Gpu.GpuProtocolHost] frame surface is missing");
          }
          unwrap(this.device.uploadPackedRgba8(handle, 0n, pixels, width * height), "frame pixel upload");
          if (this.scratchHandle === null) {
            this.scratchHandle = unwrap(this.device.buffer(4n), "scratch buffer").handle;
            unwrap(this.device.upload(this.scratchHandle, 0n, new Uint8Array(4)), "scratch upload");
          }
          const scratch = this.scratchHandle;
          const submitted = unwrap(
            this.device.batch(encodeBatch([drawCommand(DrawOp.Copy, scratch, 0n, scratch, 0n, 4n)])),
            "frame fence batch",
          );
          unwrap(this.device.wait(submitted.fence), "frame fence wait");
          this.lastFence = submitted.fence;
          this.framesPresented += 1;
          return submitted.fence;
        }

        /** Read back the last uploaded frame bytes (RGBA8). */
        public downloadFrame(): Uint8Array {
          const handle = this.frameHandle;
          if (handle === null || this.frameBytes === 0n) {
            return new Uint8Array(0);
          }
          const result = unwrap(this.device.download(handle, 0n, this.frameBytes), "frame download");
          return result.data.slice();
        }

        /** Create a zeroed protocol buffer resource for a resident compute/upload buffer. */
        public createBuffer(length: number): bigint {
          if (!Number.isSafeInteger(length) || length < 1) {
            throw new Error("[ZerOS.Hardware.Gpu.GpuProtocolHost] buffer length must be a positive safe integer");
          }
          return unwrap(this.device.buffer(BigInt(length)), "buffer resource").handle;
        }

        /** Create a protocol surface for a live texture resource. */
        public createSurface(width: number, height: number, format = Format.Rgba8): bigint {
          if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
            throw new Error("[ZerOS.Hardware.Gpu.GpuProtocolHost] texture size is invalid");
          }
          return unwrap(
            this.device.surface(BigInt(width), BigInt(height), format),
            "surface resource",
          ).handle;
        }

        /** Upload raw bytes into any resource handle. */
        public uploadResource(handle: GpuResourceHandle, bytes: Uint8Array): void {
          unwrap(this.device.upload(handle, 0n, bytes), "resource upload");
        }

        /** Download raw bytes from any resource handle. */
        public downloadResource(handle: GpuResourceHandle, length: number): Uint8Array {
          return unwrap(this.device.download(handle, 0n, BigInt(length)), "resource download").data.slice();
        }

        /** Drop a resource; returns whether storage was reclaimed immediately. */
        public dropResource(handle: GpuResourceHandle | null): boolean {
          return this.dropHandle(handle);
        }

        private dropHandle(handle: bigint | null): boolean {
          if (handle === null) {
            return false;
          }
          const result = this.device.drop(handle);
          if (!result.ok) {
            return false;
          }
          return result.value.reclaimed;
        }

        /** Increment the device generation and reclaim all resources (device lost recovery). */
        public loseDevice(): bigint {
          const lost = unwrap(this.device.loseDevice(), "lose device");
          this.frameHandle = null;
          this.frameWidth = 0;
          this.frameHeight = 0;
          this.frameBytes = 0n;
          this.scratchHandle = null;
          this.lastCompute = null;
          return lost.generation;
        }

        /** Run one generic ZGP2 dispatch batch over the requested element count. */
        public computeDispatch(
          left: Uint32Array,
          right: Uint32Array,
          op: number,
        ): GpuComputeResult {
          if (left.length < 1 || left.length !== right.length) {
            throw new Error("[ZerOS.Hardware.Gpu.GpuProtocolHost] dispatch inputs must have equal positive length");
          }
          const count = left.length;
          const byteLength = count * 4;
          const leftBytes = new Uint8Array(left.buffer, left.byteOffset, byteLength);
          const rightBytes = new Uint8Array(right.buffer, right.byteOffset, byteLength);
          const started = performance.now();
          const before = this.device.counters();
          const leftHandle = unwrap(this.device.buffer(BigInt(byteLength)), "dispatch left buffer").handle;
          const rightHandle = unwrap(this.device.buffer(BigInt(byteLength)), "dispatch right buffer").handle;
          const outHandle = unwrap(this.device.buffer(BigInt(byteLength)), "dispatch out buffer").handle;
          let uploadMs = 0;
          let submitMs = 0;
          let waitMs = 0;
          let downloadMs = 0;
          try {
            const uploadStarted = performance.now();
            unwrap(this.device.upload(leftHandle, 0n, leftBytes), "dispatch left upload");
            unwrap(this.device.upload(rightHandle, 0n, rightBytes), "dispatch right upload");
            uploadMs = performance.now() - uploadStarted;
            const submitStarted = performance.now();
            const submitted = unwrap(
              this.device.batch(encodeBatch([
                drawCommand(DrawOp.Dispatch, outHandle, leftHandle, rightHandle, BigInt(count), BigInt(op)),
              ])),
              "dispatch batch",
            );
            submitMs = performance.now() - submitStarted;
            const waitStarted = performance.now();
            unwrap(this.device.wait(submitted.fence), "dispatch wait");
            waitMs = performance.now() - waitStarted;
            const downloadStarted = performance.now();
            const downloaded = unwrap(this.device.download(outHandle, 0n, BigInt(byteLength)), "dispatch download").data;
            downloadMs = performance.now() - downloadStarted;
            const values = new Uint32Array(count);
            new Uint8Array(values.buffer).set(downloaded);
            const cleanupStarted = performance.now();
            this.dropHandle(leftHandle);
            this.dropHandle(rightHandle);
            this.dropHandle(outHandle);
            const cleanupMs = performance.now() - cleanupStarted;
            const after = this.device.counters();
            const computeNs = after.dispatchNs >= before.dispatchNs ? after.dispatchNs - before.dispatchNs : 0n;
            const timings: GpuComputeTimings = {
              uploadMs,
              submitMs,
              waitMs,
              downloadMs,
              cleanupMs,
              totalMs: performance.now() - started,
              computeNs,
            };
            this.lastFence = submitted.fence;
            this.lastCompute = { kind: "dispatch", elements: count, op, fence: submitted.fence, timings, result: count };
            return { values, fence: submitted.fence, timings };
          } catch (error: unknown) {
            this.dropHandle(leftHandle);
            this.dropHandle(rightHandle);
            this.dropHandle(outHandle);
            throw error;
          }
        }

        /** Run one generic ZGP2 reduce batch over the requested element count. */
        public computeReduce(values: Uint32Array, op: number): GpuReduceResult {
          if (values.length < 1) {
            throw new Error("[ZerOS.Hardware.Gpu.GpuProtocolHost] reduce input must not be empty");
          }
          const count = values.length;
          const byteLength = count * 4;
          const inputBytes = new Uint8Array(values.buffer, values.byteOffset, byteLength);
          const started = performance.now();
          const before = this.device.counters();
          const inputHandle = unwrap(this.device.buffer(BigInt(byteLength)), "reduce input buffer").handle;
          const resultHandle = unwrap(this.device.buffer(4n), "reduce result buffer").handle;
          let uploadMs = 0;
          let submitMs = 0;
          let waitMs = 0;
          let downloadMs = 0;
          try {
            const uploadStarted = performance.now();
            unwrap(this.device.upload(inputHandle, 0n, inputBytes), "reduce input upload");
            uploadMs = performance.now() - uploadStarted;
            const submitStarted = performance.now();
            const submitted = unwrap(
              this.device.batch(encodeBatch([
                drawCommand(DrawOp.Reduce, resultHandle, inputHandle, BigInt(count), BigInt(op)),
              ])),
              "reduce batch",
            );
            submitMs = performance.now() - submitStarted;
            const waitStarted = performance.now();
            unwrap(this.device.wait(submitted.fence), "reduce wait");
            waitMs = performance.now() - waitStarted;
            const downloadStarted = performance.now();
            const downloaded = unwrap(this.device.download(resultHandle, 0n, 4n), "reduce download").data;
            downloadMs = performance.now() - downloadStarted;
            const value = new DataView(downloaded.buffer, downloaded.byteOffset, 4).getUint32(0, true);
            const cleanupStarted = performance.now();
            this.dropHandle(inputHandle);
            this.dropHandle(resultHandle);
            const cleanupMs = performance.now() - cleanupStarted;
            const after = this.device.counters();
            const computeNs = after.reduceNs >= before.reduceNs ? after.reduceNs - before.reduceNs : 0n;
            const timings: GpuComputeTimings = {
              uploadMs,
              submitMs,
              waitMs,
              downloadMs,
              cleanupMs,
              totalMs: performance.now() - started,
              computeNs,
            };
            this.lastFence = submitted.fence;
            this.lastCompute = { kind: "reduce", elements: count, op, fence: submitted.fence, timings, result: value };
            return { value, fence: submitted.fence, timings };
          } catch (error: unknown) {
            this.dropHandle(inputHandle);
            this.dropHandle(resultHandle);
            throw error;
          }
        }

        public snapshot(): GpuProtocolSnapshot {
          return {
            protocolId: "ZGP2",
            mode: this.device.mode,
            generation: this.device.generation,
            frameWidth: this.frameWidth,
            frameHeight: this.frameHeight,
            frameHandle: this.frameHandle,
            frameBytes: this.frameBytes,
            lastFence: this.lastFence,
            framesPresented: this.framesPresented,
            usage: this.device.usage(),
            counters: this.device.counters(),
            lastCompute: this.lastCompute,
          };
        }
      }

      export function createGpuProtocolHost(config: GpuConfig = ExtensionConfig, generation = 1n): GpuProtocolHost {
        return new GpuProtocolHost(config, generation);
      }
    }
  }
}
