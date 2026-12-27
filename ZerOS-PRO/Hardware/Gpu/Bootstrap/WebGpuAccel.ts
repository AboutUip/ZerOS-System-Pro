/**
 * @module ZerOS.Hardware.Gpu.WebGpuAccel
 * @description 用 WebGPU 执行 gpu.accel
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 固定功能管线：矩阵、顶点、纹理、清除和绘制。
 * 屏幕矩形、圆角、椭圆和屏幕字形按颜色目标的像素坐标画，不使用矩阵栈。
 * 这些图元先记在列表里，到 present、读回，或下一条要占用颜色目标的三维绘制时，一次提交。
 * 只在显卡线程里使用。浏览器必须提供 WebGPU。
 * 没有绘制时不改帧存储，节点树的合成结果保持原样。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 状态与设备
 *   3. 命令
 *   4. 读回帧与位图
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as OpRoot } from "../Enum/AccelOp";
import { ZerOS as ConfigRoot } from "../Config/GpuConfig";
import { ZerOS as GlyphRoot } from "../Structure/UiGlyph";
import { ZerOS as MemoryRoot } from "./VideoMemory";
import { ZerOS as FontBytesRoot } from "../Font/FontBytes";
import { ZerOS as FontSessionRoot } from "../Font/FontSession";
import { type ZerOS as StampRoot } from "../Structure/FontStamp";
import { ZerOS as ProtocolHostRoot } from "../Host/GpuProtocolHost";
import type { ZerOS as ProtocolHostTypes } from "../Host/GpuProtocolHost";
import { ZerOS as ProtocolRoot } from "../Structure/GpuProtocol";
import { ZerOS as SoftwareRoot } from "./SoftwareAccel";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Gpu {
      const Op = OpRoot.Hardware.Gpu.AccelOp;
      const FrameEdgeMax = ConfigRoot.Hardware.Gpu.Config.FrameEdgeMax;
      const FramePixelMaxCount = ConfigRoot.Hardware.Gpu.Config.FramePixelMaxCount;
      const takeFontBytes = FontBytesRoot.Hardware.Gpu.takeFontBytes;
      const machineFont = FontSessionRoot.Hardware.Gpu.machineFont;
      type FontStamp = StampRoot.Hardware.Gpu.FontStamp;
      const glyphRows = GlyphRoot.Hardware.Gpu.UiGlyphRows;
      const readBytes = MemoryRoot.Hardware.Gpu.readBytes;
      const accelPrefix = "[ZerOS.Hardware.Gpu.WebGpuAccel]";
      const GpuProtocolHost = ProtocolHostRoot.Hardware.Gpu.GpuProtocolHost;
      const Format = ProtocolRoot.Hardware.Gpu.Protocol.Format;
      const textureProtocol = new GpuProtocolHost();
      const protocolTextures = new Map<number, bigint>();
      const DefaultTextureCacheMaxEntries = 256;
      const DefaultTextureCacheMaxBytes = 64 * 1024 * 1024;
      type SoftwareCheckpoint = SoftwareRoot.Hardware.Gpu.ScreenBatchCheckpoint;
      let backendState: "auto" | "webgpu" | "software" = "auto";
      let backendReason = "auto";
      let preparedDevice: GPUDevice | null = null;
      let backendPrepared = false;
      let frameSized = false;

      const shader = `
struct Uniforms {
  mvp: mat4x4<f32>,
  useTex: f32,
  useLight: f32,
}
@group(0) @binding(0) var<uniform> u: Uniforms;
@group(0) @binding(1) var tex: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;

struct Vin {
  @location(0) pos: vec3<f32>,
  @location(1) color: vec4<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) normal: vec3<f32>,
}
struct Vout {
  @builtin(position) clip: vec4<f32>,
  @location(0) color: vec4<f32>,
  @location(1) uv: vec2<f32>,
  @location(2) normal: vec3<f32>,
}

@vertex fn vs(v: Vin) -> Vout {
  var o: Vout;
  o.clip = u.mvp * vec4<f32>(v.pos, 1.0);
  o.color = v.color;
  o.uv = v.uv;
  o.normal = v.normal;
  return o;
}

@fragment fn fs(i: Vout) -> @location(0) vec4<f32> {
  let sampled = textureSample(tex, samp, i.uv);
  let mixed = mix(vec4<f32>(1.0, 1.0, 1.0, 1.0), sampled, u.useTex);
  let len = length(i.normal);
  let facing = select(1.0, max(dot(i.normal / len, vec3<f32>(0.0, 0.0, 1.0)), 0.0), len > 0.0);
  let lit = mix(1.0, facing, u.useLight);
  return i.color * mixed * vec4<f32>(lit, lit, lit, 1.0);
}
`;

      /**
       * 屏幕路径专用。mode 0 整格着色，1 是圆角矩形，2 是内切椭圆。
       * 片段坐标是像素中心，原点在左上。圆角半径收到较短边的一半。
       */
      const screenShader = `
struct Uniforms {
  mvp: mat4x4<f32>,
  useTex: f32,
}
@group(0) @binding(0) var<uniform> u: Uniforms;
@group(0) @binding(1) var tex: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;

struct Vin {
  @location(0) pos: vec3<f32>,
  @location(1) color: vec4<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) normal: vec3<f32>,
  @location(4) shape: vec4<f32>,
  @location(5) box: vec4<f32>,
  @location(6) clip: vec4<f32>,
}
struct Vout {
  @builtin(position) pixel: vec4<f32>,
  @location(0) color: vec4<f32>,
  @location(1) uv: vec2<f32>,
  @location(2) normal: vec3<f32>,
  @location(3) @interpolate(flat) shape: vec4<f32>,
  @location(4) @interpolate(flat) box: vec4<f32>,
  @location(5) @interpolate(flat) clip: vec4<f32>,
}

@vertex fn vs(v: Vin) -> Vout {
  var o: Vout;
  o.pixel = u.mvp * vec4<f32>(v.pos, 1.0);
  o.color = v.color;
  o.uv = v.uv;
  o.normal = v.normal;
  o.shape = v.shape;
  o.box = v.box;
  o.clip = v.clip;
  return o;
}

@fragment fn fs(i: Vout) -> @location(0) vec4<f32> {
  let sampled = textureSample(tex, samp, i.uv);
  let mixed = mix(vec4<f32>(1.0, 1.0, 1.0, 1.0), sampled, max(i.normal.x, 0.0));
  let p = i.pixel.xy;
  if (i.shape.z > 0.5) {
    if (p.x < i.clip.x || p.y < i.clip.y || p.x >= i.clip.x + i.clip.z || p.y >= i.clip.y + i.clip.w) {
      discard;
    }
  }
  let half = i.box.zw * 0.5;
  let center = i.box.xy + half;
  if (i.shape.x > 0.5 && i.shape.x < 1.5) {
    let r = min(max(i.shape.y, 0.0), min(half.x, half.y));
    let q = abs(p - center) - (half - vec2<f32>(r, r));
    let d = length(max(q, vec2<f32>(0.0, 0.0))) + min(max(q.x, q.y), 0.0) - r;
    if (d > 0.0) {
      discard;
    }
  }
  if (i.shape.x > 1.5) {
    let n = (p - center) / half;
    if (dot(n, n) > 1.0) {
      discard;
    }
  }
  return i.color * mixed;
}
`;

      /**
       * 把颜色目标原样盖满一张画布。
       * 顶点是铺满裁剪空间的三角形。片段位置就是纹理像素，原点在左上，不用采样器，避免过滤把界面糊掉。
       */
      const viewShader = `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var<uniform> origin: vec2<u32>;

@vertex fn vs(@builtin(vertex_index) index: u32) -> @builtin(position) vec4<f32> {
  var x = -1.0;
  var y = -1.0;
  if (index == 1u) {
    x = 3.0;
  }
  if (index == 2u) {
    y = 3.0;
  }
  return vec4<f32>(x, y, 0.0, 1.0);
}

@fragment fn fs(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let at = vec2<i32>(floor(pos.xy)) + vec2<i32>(origin);
  return textureLoad(src, at, 0);
}
`;

      /**
       * ZGP2 通用计算：dispatch/reduce 的真实 WebGPU compute shader。
       * 工作项与 ZGP2 Pipeline 登记一致：dispatch 逐元素模 2^32 计算；reduce 原子归约到单个 u32。
       */
      const computeDispatchShader = `
struct Params {
  n: u32,
  op: u32,
}
@group(0) @binding(0) var<storage, read> left: array<u32>;
@group(0) @binding(1) var<storage, read> right: array<u32>;
@group(0) @binding(2) var<storage, read_write> dst: array<u32>;
@group(0) @binding(3) var<uniform> params: Params;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let index = id.x;
  if (index >= params.n) {
    return;
  }
  let a = left[index];
  let b = right[index];
  var value: u32;
  if (params.op == 0u) {
    value = a + b;
  } else if (params.op == 1u) {
    value = a - b;
  } else if (params.op == 2u) {
    value = a * b;
  } else {
    value = a ^ b;
  }
  dst[index] = value;
}
`;

      const computeReduceShader = `
struct Params {
  n: u32,
  op: u32,
}
@group(0) @binding(0) var<storage, read> src: array<u32>;
@group(0) @binding(1) var<storage, read_write> dst: array<atomic<u32>>;
@group(0) @binding(2) var<uniform> params: Params;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let index = id.x;
  if (index >= params.n) {
    return;
  }
  let value = src[index];
  if (params.op == 0u) {
    atomicAdd(&dst[0], value);
  } else if (params.op == 1u) {
    atomicMin(&dst[0], value);
  } else if (params.op == 2u) {
    atomicMax(&dst[0], value);
  } else {
    atomicXor(&dst[0], value);
  }
}
`;

      /** 客机 ZGP2 索引三角形：顶点 24 B（x,y,z,u,v f32 + RGBA8 预乘颜色），屏幕坐标左上原点。 */
      const zgp2TriangleShader = `
struct Frame {
  width: f32,
  height: f32,
}
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var tex: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;

struct Vin {
  @location(0) pos: vec3<f32>,
  @location(1) uv: vec2<f32>,
  @location(2) color: vec4<f32>,
}
struct Vout {
  @builtin(position) clip: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) color: vec4<f32>,
}

@vertex fn vs(v: Vin) -> Vout {
  var o: Vout;
  let clipX = (v.pos.x / max(frame.width, 1.0)) * 2.0 - 1.0;
  let clipY = 1.0 - (v.pos.y / max(frame.height, 1.0)) * 2.0;
  o.clip = vec4<f32>(clipX, clipY, v.pos.z, 1.0);
  o.uv = v.uv;
  o.color = v.color;
  return o;
}

@fragment fn fs(i: Vout) -> @location(0) vec4<f32> {
  let sampled = textureSample(tex, samp, clamp(i.uv, vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 1.0)));
  return i.color * sampled;
}
`;

      /** 客机 ZGP2 实例化三角形：实例表提供平移/缩放与染色。 */
      const zgp2InstancedShader = `
struct Frame {
  width: f32,
  height: f32,
}
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var tex: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;

struct Vin {
  @location(0) pos: vec3<f32>,
  @location(1) uv: vec2<f32>,
  @location(2) color: vec4<f32>,
}
struct Inst {
  @location(3) transform: vec4<f32>,
  @location(4) tint: vec4<f32>,
}
struct Vout {
  @builtin(position) clip: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) color: vec4<f32>,
}

@vertex fn vs(v: Vin, inst: Inst) -> Vout {
  var o: Vout;
  let px = v.pos.x * inst.transform.z + inst.transform.x;
  let py = v.pos.y * inst.transform.w + inst.transform.y;
  let clipX = (px / max(frame.width, 1.0)) * 2.0 - 1.0;
  let clipY = 1.0 - (py / max(frame.height, 1.0)) * 2.0;
  o.clip = vec4<f32>(clipX, clipY, v.pos.z, 1.0);
  o.uv = v.uv;
  o.color = v.color * inst.tint;
  return o;
}

@fragment fn fs(i: Vout) -> @location(0) vec4<f32> {
  let sampled = textureSample(tex, samp, clamp(i.uv, vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 1.0)));
  return i.color * sampled;
}
`;

      function fail(message: string): never {
        throw new Error(`${accelPrefix} ${message}`);
      }

      function hostGpu(): GPU | null {
        const host = globalThis as { readonly navigator?: { readonly gpu?: unknown } };
        const gpu = host.navigator?.gpu;
        if (typeof gpu !== "object" || gpu === null) {
          return null;
        }
        return gpu as GPU;
      }

      function softwareActive(): boolean {
        return backendState === "software";
      }

      function adapterLooksSoftware(adapter: GPUAdapter): boolean {
        const record = adapter as unknown as {
          readonly isFallbackAdapter?: unknown;
          readonly info?: Record<string, unknown> | null;
        };
        if (record.isFallbackAdapter === true) {
          return true;
        }
        const info = record.info;
        if (info !== null && typeof info === "object") {
          const parts: string[] = [];
          for (const key of ["vendor", "architecture", "device", "description"]) {
            const value = info[key];
            if (typeof value === "string") {
              parts.push(value);
            }
          }
          if (/swiftshader|llvmpipe|software|basic render|microsoft basic/i.test(parts.join(" "))) {
            return true;
          }
        }
        return false;
      }

      /**
       * 在显卡线程坐上之前判断走真实 WebGPU 还是 CPU 软件回退。
       * explicitSoftware 来自页面 ?gpu=software；设备或适配器不可用也会诚实回退，
       * 不产生启动错误，也不把软件结果冒充硬件设备。
       */
      export async function prepareAccelBackend(explicitSoftware: boolean): Promise<{
        readonly backend: "webgpu" | "software";
        readonly reason: string;
      }> {
        if (backendState !== "auto") {
          return { backend: backendState, reason: backendReason };
        }
        const gpu = hostGpu();
        if (explicitSoftware || gpu === null) {
          backendState = "software";
          backendReason = explicitSoftware ? "forced-software" : "no-webgpu";
          backendPrepared = true;
          if (frameSized) {
            SoftwareRoot.Hardware.Gpu.resize(width, height);
          }
          return { backend: "software", reason: backendReason };
        }
        let adapter: GPUAdapter | null = null;
        for (let attempt = 0; attempt < 3 && adapter === null; attempt += 1) {
          try {
            adapter = await Promise.race([
              gpu.requestAdapter(),
              new Promise<null>((resolve) => {
                setTimeout((): void => {
                  resolve(null);
                }, 2000);
              }),
            ]);
          } catch {
            adapter = null;
          }
          if (adapter === null) {
            await new Promise<void>((resolve) => {
              setTimeout(resolve, 150);
            });
          }
        }
        if (adapter === null || adapterLooksSoftware(adapter)) {
          backendState = "software";
          backendReason = adapter === null ? "no-adapter" : "software-adapter";
          backendPrepared = true;
          if (frameSized) {
            SoftwareRoot.Hardware.Gpu.resize(width, height);
          }
          return { backend: "software", reason: backendReason };
        }
        let created: GPUDevice | null = null;
        try {
          created = await Promise.race([
            adapter.requestDevice(),
            new Promise<null>((resolve) => {
              setTimeout((): void => {
                resolve(null);
              }, 5000);
            }),
          ]);
        } catch {
          created = null;
        }
        if (created === null) {
          backendState = "software";
          backendReason = "no-device";
          backendPrepared = true;
          if (frameSized) {
            SoftwareRoot.Hardware.Gpu.resize(width, height);
          }
          return { backend: "software", reason: backendReason };
        }
        preparedDevice = created;
        backendState = "webgpu";
        backendReason = "webgpu";
        backendPrepared = true;
        return { backend: "webgpu", reason: backendReason };
      }

      export function accelBackendSnapshot(): {
        readonly backend: "webgpu" | "software";
        readonly reason: string;
        readonly software: boolean;
        readonly hardware: boolean;
        readonly prepared: boolean;
      } {
        const software = softwareActive();
        return {
          backend: software ? "software" : "webgpu",
          reason: backendState === "auto" ? (hostGpu() === null ? "unprepared" : "auto") : backendReason,
          software,
          hardware: !software,
          prepared: backendPrepared,
        };
      }

      /**
       * 还原浮点用的八个字节。
       * 进度条、圆角和每个字形都要把寄存器里的位型换回浮点。每次新开一块，一帧会生出几千个短命对象。
       */
      const floatBits = new DataView(new ArrayBuffer(8));

      /** 寄存器里的二进制 64 位型，按小端还原成有限浮点。 */
      function f64(bits: bigint): number {
        floatBits.setBigInt64(0, BigInt.asIntN(64, bits), true);
        const value = floatBits.getFloat64(0, true);
        if (!Number.isFinite(value)) {
          fail("加速参数不是有限数");
        }
        return value;
      }

      function iarg(bits: bigint): number {
        return Math.trunc(f64(bits));
      }

      function identity(): Float32Array {
        const m = new Float32Array(16);
        m[0] = 1;
        m[5] = 1;
        m[10] = 1;
        m[15] = 1;
        return m;
      }

      function multiply(left: Float32Array, right: Float32Array): Float32Array {
        const out = new Float32Array(16);
        for (let column = 0; column < 4; column += 1) {
          for (let row = 0; row < 4; row += 1) {
            let sum = 0;
            for (let k = 0; k < 4; k += 1) {
              sum += (left[k * 4 + row] ?? 0) * (right[column * 4 + k] ?? 0);
            }
            out[column * 4 + row] = sum;
          }
        }
        return out;
      }

      let width = 1;
      let height = 1;
      let drawn = false;
      /** 帧尺寸每变一次加一。和已经交出的那一次对上，才不算分辨率变化。 */
      let sizeEpoch = 0;
      let publishedSizeEpoch = 0;
      /** queue.submit 的次数。空 present 不得让它增加。 */
      let gpuSubmits = 0;
      let deviceCreateCount = 0;
      let deviceLostCount = 0;
      let deviceLostPromiseCount = 0;
      let lastDeviceLoss: { readonly reason: string; readonly message: string } | null = null;
      let deviceLimitOverride: DeviceLimitOverride | null = null;
      let readbackOps = 0;
      let readbackBytes = 0;
      let presentSnapshots = 0;
      interface DeviceLimitOverride {
        maxTextureDimension2D?: number;
        maxBufferSize?: number;
        maxStorageBufferBindingSize?: number;
      }
      let colorReady = false;
      let device: GPUDevice | null = null;
      let color: GPUTexture | null = null;
      let depth: GPUTexture | null = null;
      /**
       * 颜色目标和深度目标的视图只建一次。
       * 每一帧都 createView，浏览器会把旧视图留到队列结束才回收。
       * 加载圈一直在画，视图越积越多，同一次提交就越来越慢。
       * 换了纹理必须丢掉，否则还会画到已经作废的那张上。
       */
      let colorView: GPUTextureView | null = null;
      let depthView: GPUTextureView | null = null;
      let pipeline: GPURenderPipeline | null = null;
      let uniform: GPUBuffer | null = null;
      let vertices: GPUBuffer | null = null;
      let readback: GPUBuffer | null = null;
      /** 交给页面的画布。尺寸一变就丢掉，下一帧按新分辨率再要一张。 */
      let viewCanvas: OffscreenCanvas | null = null;
      let viewContext: GPUCanvasContext | null = null;
      let viewPipe: GPURenderPipeline | null = null;
      let viewOriginBuffer: GPUBuffer | null = null;
      let viewGroup: GPUBindGroup | null = null;
      /** 这一帧真正改过的像素。下一次位图只交这块，不再整帧读回。 */
      let inkLeft = 0;
      /**
       * 这一次提交里的横带。页面先按同样的矩形挪已经画上的像素，再贴脏块。
       * 每条是源 y、目的 y、高、宽。
       */
      const viewBands: number[] = [];
      let inkTop = 0;
      let inkRight = 0;
      let inkBottom = 0;
      let inkAny = false;
      let postedX = 0;
      let postedY = 0;
      let bind: GPUBindGroup | null = null;
      let sampler: GPUSampler | null = null;
      let white: GPUTexture | null = null;
      let gpuTexture: GPUTexture | null = null;
      let pipelineKey = "";

      const modelStack: Float32Array[] = [identity()];
      const projStack: Float32Array[] = [identity()];
      let matrixMode = 0;
      let near = -1;
      let far = 1;
      let clearRed = 0;
      let clearGreen = 0;
      let clearBlue = 0;
      let clearAlpha = 1;
      let clearZ = 1;
      let red = 1;
      let green = 1;
      let blue = 1;
      let alpha = 1;
      let cornerRadius = 0;
      let u = 0;
      let v = 0;
      let nx = 0;
      let ny = 0;
      let nz = 1;
      const floatsPerVertex = 12;
      /** 屏幕顶点比三维多三组：形状、包围盒、剪裁。三维的 DrawArrays 仍用 12。 */
      const screenFloats = 24;
      let viewportX = 0;
      let viewportY = 0;
      let viewportW = 1;
      let viewportH = 1;
      let scissorX = 0;
      let scissorY = 0;
      let scissorW = 1;
      let scissorH = 1;
      let depthOn = false;
      let blendOn = false;
      let cullOn = false;
      let scissorOn = false;
      let textureOn = false;
      let lightOn = false;
      let blendSrc = 2;
      let blendDst = 3;
      let depthFunc = 1;
      let cullFace = 1;
      let frontCw = false;
      let depthReady = false;
      let primitive = 0;
      let batch: number[] = [];
      let nextTexture = 1;
      let boundTexture = 0;
      const textures = new Map<number, { readonly w: number; readonly h: number; readonly rgba: Uint8Array }>();
      const textureVersions = new Map<number, number>();
      let textureBytes = 0;
      let textureGeneration = 0;
      let textureCacheMaxEntries = DefaultTextureCacheMaxEntries;
      let textureCacheMaxBytes = DefaultTextureCacheMaxBytes;
      let evictedTextures = 0;
      interface Zgp2TextureTile {
        readonly x: number;
        readonly y: number;
        readonly w: number;
        readonly h: number;
        readonly texture: GPUTexture;
        readonly view: GPUTextureView;
      }
      interface Zgp2TextureSet {
        readonly version: number;
        readonly w: number;
        readonly h: number;
        readonly tiles: readonly Zgp2TextureTile[];
      }
      const zgp2TextureCache = new Map<number, Zgp2TextureSet>();
      let zgp2TrianglePipeline: GPURenderPipeline | null = null;
      let zgp2InstancedPipeline: GPURenderPipeline | null = null;
      let zgp2Uniform: GPUBuffer | null = null;
      let zgp2DrawFence = 0n;
      let zgp2RetiredTilesPending = 0;
      let zgp2WhiteView: GPUTextureView | null = null;
      let screenPipeline: GPURenderPipeline | null = null;
      /** 同一纹理的矩形、圆角、椭圆和字形记在一份顶点里，到提交时再画。 */
      let screenVertices: GPUBuffer | null = null;
      let screenVertexBytes = 0;
      let screenGroup: GPUBindGroup | null = null;
      /**
       * 一次清除和它后面的图元是一段。
       * 下一次清除再开一段。提交时一段一个渲染通道，整份只进一次队列。
       */
      interface ScreenPass {
        clearColor: boolean;
        red: number;
        green: number;
        blue: number;
        alpha: number;
        clearDepth: boolean;
        z: number;
        /** 这一段第一个顶点在 scratch 里的下标。 */
        first: number;
        /** 这一段的顶点个数。 */
        count: number;
        /** 为真时这一段不画顶点，只把颜色目标里的一条横带从 srcY 抄到 dstY。 */
        band: boolean;
        srcY: number;
        dstY: number;
        bandH: number;
        bandW: number;
      }
      /** 横带拷贝的中转。和颜色目标同尺寸，颜色目标换掉时一起丢掉。 */
      let bandScratch: GPUTexture | null = null;
      const screenPasses: ScreenPass[] = [];
      /**
       * 屏幕顶点写在这一块里。每个角再 new 一个短数组的话，CPU 页一帧有几百个字形，
       * 鼠标连着动时回收会把页面线程拖住。提交前先抄出这一帧：准备设备会让出，下一批从开头写。
       */
      let screenScratch = new Float32Array(65536);
      let screenUsed = 0;
      /** 只清深度时先记下，下一段或提交时再用。 */
      let screenDepthPending = false;
      /** 每次真正提交屏幕图元就加一。批次失败时据此判断旧检查点是否已被提交。 */
      let flushEpoch = 0;

      /**
       * 一批屏幕命令开始前的可回滚状态。
       * 只记尚未提交的图元、脏区、横带和屏幕绘制状态，不复制顶点缓冲。
       */
      interface HardwareScreenBatchCheckpoint {
        readonly passCount: number;
        readonly tail: ScreenPass | null;
        readonly used: number;
        readonly depthPending: boolean;
        readonly inkAny: boolean;
        readonly inkLeft: number;
        readonly inkTop: number;
        readonly inkRight: number;
        readonly inkBottom: number;
        readonly bandCount: number;
        readonly flushEpoch: number;
        readonly sizeEpoch: number;
        readonly red: number;
        readonly green: number;
        readonly blue: number;
        readonly alpha: number;
        readonly clearRed: number;
        readonly clearGreen: number;
        readonly clearBlue: number;
        readonly clearAlpha: number;
        readonly clearZ: number;
        readonly scissorX: number;
        readonly scissorY: number;
        readonly scissorW: number;
        readonly scissorH: number;
        readonly cornerRadius: number;
        readonly depthOn: boolean;
        readonly blendOn: boolean;
        readonly cullOn: boolean;
        readonly scissorOn: boolean;
        readonly textureOn: boolean;
        readonly lightOn: boolean;
      }

      export type ScreenBatchCheckpoint = HardwareScreenBatchCheckpoint | SoftwareCheckpoint;

      /** 记下当前还没提交的屏幕状态，失败时用它整批撤回。 */
      export function beginScreenBatch(): ScreenBatchCheckpoint {
        if (softwareActive()) {
          return SoftwareRoot.Hardware.Gpu.beginScreenBatch();
        }
        const last = screenPasses[screenPasses.length - 1];
        return {
          passCount: screenPasses.length,
          tail: last === undefined ? null : { ...last },
          used: screenUsed,
          depthPending: screenDepthPending,
          inkAny,
          inkLeft,
          inkTop,
          inkRight,
          inkBottom,
          bandCount: viewBands.length,
          flushEpoch,
          sizeEpoch,
          red,
          green,
          blue,
          alpha,
          clearRed,
          clearGreen,
          clearBlue,
          clearAlpha,
          clearZ,
          scissorX,
          scissorY,
          scissorW,
          scissorH,
          cornerRadius,
          depthOn,
          blendOn,
          cullOn,
          scissorOn,
          textureOn,
          lightOn,
        };
      }

      /**
       * 撤回一批失败命令留下的未提交屏幕状态。
       * 批内已经提交过或换过尺寸时旧检查点不再有效，不能把已画出的内容再放回去。
       */
      export function rollbackScreenBatch(checkpoint: ScreenBatchCheckpoint | null): void {
        if (checkpoint === null) {
          return;
        }
        if ("software" in checkpoint) {
          SoftwareRoot.Hardware.Gpu.rollbackScreenBatch(checkpoint);
          return;
        }
        if (checkpoint.flushEpoch !== flushEpoch || checkpoint.sizeEpoch !== sizeEpoch) {
          return;
        }
        screenPasses.length = checkpoint.passCount;
        if (checkpoint.tail !== null) {
          screenPasses[checkpoint.passCount - 1] = { ...checkpoint.tail };
        }
        screenUsed = checkpoint.used;
        screenDepthPending = checkpoint.depthPending;
        inkAny = checkpoint.inkAny;
        inkLeft = checkpoint.inkLeft;
        inkTop = checkpoint.inkTop;
        inkRight = checkpoint.inkRight;
        inkBottom = checkpoint.inkBottom;
        viewBands.length = checkpoint.bandCount;
        red = checkpoint.red;
        green = checkpoint.green;
        blue = checkpoint.blue;
        alpha = checkpoint.alpha;
        clearRed = checkpoint.clearRed;
        clearGreen = checkpoint.clearGreen;
        clearBlue = checkpoint.clearBlue;
        clearAlpha = checkpoint.clearAlpha;
        clearZ = checkpoint.clearZ;
        scissorX = checkpoint.scissorX;
        scissorY = checkpoint.scissorY;
        scissorW = checkpoint.scissorW;
        scissorH = checkpoint.scissorH;
        cornerRadius = checkpoint.cornerRadius;
        depthOn = checkpoint.depthOn;
        blendOn = checkpoint.blendOn;
        cullOn = checkpoint.cullOn;
        scissorOn = checkpoint.scissorOn;
        textureOn = checkpoint.textureOn;
        lightOn = checkpoint.lightOn;
      }
      let fontTexture: GPUTexture | null = null;
      const glyphColumns = 5;
      const glyphBand = 7;
      const glyphCount = 95;

      function currentStack(): Float32Array[] {
        return matrixMode === 1 ? projStack : modelStack;
      }

      function top(): Float32Array {
        const stack = currentStack();
        const matrix = stack[stack.length - 1];
        if (matrix === undefined) {
          fail("矩阵栈是空的");
        }
        return matrix;
      }

      function replaceTop(matrix: Float32Array): void {
        const stack = currentStack();
        stack[stack.length - 1] = matrix;
      }

      /**
       * 颜色或深度纹理换掉之后，挂在上面的视图和拷贝绑定组一并作废。
       * 不在这里 destroy：上一份命令可能还在队列里引用它们，等浏览器自己收。
       */
      function dropTargetViews(): void {
        colorView = null;
        depthView = null;
        viewGroup = null;
      }

      /**
       * 设备丢失后丢掉所有绑定在该设备上的 GPU 资源。
       * CPU 侧纹理表与逻辑状态保留，下一次绘制经 ensure() 重建设备资源。
       */
      function effectiveDeviceLimits(active: GPUDevice): {
        readonly maxTextureDimension2D: number;
        readonly maxBufferSize: number;
        readonly maxStorageBufferBindingSize: number;
      } {
        const override = deviceLimitOverride;
        const maxTextureDimension2D = override?.maxTextureDimension2D === undefined
          ? active.limits.maxTextureDimension2D
          : Math.min(active.limits.maxTextureDimension2D, override.maxTextureDimension2D);
        const maxBufferSize = override?.maxBufferSize === undefined
          ? active.limits.maxBufferSize
          : Math.min(active.limits.maxBufferSize, override.maxBufferSize);
        const maxStorageBufferBindingSize = override?.maxStorageBufferBindingSize === undefined
          ? active.limits.maxStorageBufferBindingSize
          : Math.min(active.limits.maxStorageBufferBindingSize, override.maxStorageBufferBindingSize);
        return { maxTextureDimension2D, maxBufferSize, maxStorageBufferBindingSize };
      }

      function handleDeviceLost(lost: GPUDevice, info?: { readonly reason?: string; readonly message?: string }): void {
        if (device !== lost) {
          return;
        }
        deviceLostCount += 1;
        lastDeviceLoss = {
          reason: info?.reason ?? "unknown",
          message: info?.message ?? "",
        };
        device = null;
        color = null;
        depth = null;
        colorView = null;
        depthView = null;
        pipeline = null;
        uniform = null;
        vertices = null;
        readback = null;
        viewCanvas = null;
        viewContext = null;
        viewPipe = null;
        viewOriginBuffer = null;
        viewGroup = null;
        /* 位图交接画布池也绑定在旧设备上，换代后必须换新画布和上下文。 */
        handCanvases.length = 0;
        handContexts.length = 0;
        handBusy.length = 0;
        bind = null;
        sampler = null;
        white = null;
        gpuTexture = null;
        pipelineKey = "";
        zgp2TrianglePipeline = null;
        zgp2InstancedPipeline = null;
        zgp2Uniform = null;
        zgp2WhiteView = null;
        zgp2TextureCache.clear();
        zgp2RetiredTilesPending = 0;
        screenPipeline = null;
        screenVertices = null;
        screenVertexBytes = 0;
        screenGroup = null;
        bandScratch = null;
        fontTexture = null;
        colorReady = false;
        depthReady = false;
        drawn = false;
        sizeEpoch += 1;
      }

      /** 帧尺寸变化后丢掉旧的颜色目标，下次绘制再按新尺寸建立。 */
      export function resize(nextWidth: number, nextHeight: number): void {
        width = nextWidth;
        height = nextHeight;
        frameSized = true;
        if (softwareActive()) {
          SoftwareRoot.Hardware.Gpu.resize(nextWidth, nextHeight);
          return;
        }
        viewportW = nextWidth;
        viewportH = nextHeight;
        scissorW = nextWidth;
        scissorH = nextHeight;
        color = null;
        depth = null;
        bandScratch = null;
        dropTargetViews();
        readback = null;
        viewCanvas = null;
        viewContext = null;
        viewGroup = null;
        pipeline = null;
        colorReady = false;
        depthReady = false;
        /* 旧的颜色目标已经丢掉。挂着的 drawn 不能让下一帧误以为还有没交的像素。 */
        drawn = false;
        if (screenPasses.length === 0 && screenUsed === 0 && !screenDepthPending) {
          inkAny = false;
        }
        sizeEpoch += 1;
      }

      /** 同一张颜色纹理始终返回同一个视图。第一次用到才创建。 */
      function colorAttachment(texture: GPUTexture): GPUTextureView {
        return colorView ??= texture.createView();
      }

      /** 同一张深度纹理始终返回同一个视图。 */
      function depthAttachment(texture: GPUTexture): GPUTextureView {
        return depthView ??= texture.createView();
      }

      async function ensure(): Promise<GPUDevice> {
        if (device !== null && color !== null) {
          return device;
        }
        /* DOM 把 navigator.gpu 标成必定存在。没开 WebGPU 的浏览器运行时仍是空的，先按未知值看一眼。 */
        const hostGpu: unknown = navigator.gpu;
        if (typeof hostGpu !== "object" || hostGpu === null) {
          fail("浏览器没有 WebGPU");
        }
        const gpu = navigator.gpu;
        if (device === null) {
          let created: GPUDevice | null = preparedDevice;
          preparedDevice = null;
          if (created === null) {
            /* 首次打开页面时浏览器的 GPU 进程可能还没起来，requestAdapter 会长时间不返回。
               每 2 秒让出一次、最多等 16 秒；超时才报错，避免第一次进页面永远停在主板线程。 */
            let adapter: GPUAdapter | null = null;
            for (let attempt = 0; attempt < 8 && adapter === null; attempt += 1) {
              adapter = await Promise.race([
                gpu.requestAdapter(),
                new Promise<null>((resolve) => {
                  setTimeout((): void => {
                    resolve(null);
                  }, 2000);
                }),
              ]);
              if (adapter === null) {
                await new Promise<void>((resolve) => {
                  setTimeout(resolve, 250);
                });
              }
            }
            if (adapter === null) {
              fail("没有 WebGPU 适配器");
            }
            created = await Promise.race([
              adapter.requestDevice(),
              new Promise<null>((resolve) => {
                setTimeout((): void => {
                  resolve(null);
                }, 8000);
              }),
            ]);
            if (created === null) {
              fail("WebGPU 设备没有就绪");
            }
          }
          device = created;
          deviceCreateCount += 1;
          void created.lost.then((info): void => {
            deviceLostPromiseCount += 1;
            handleDeviceLost(created, info);
          });
          sampler = device.createSampler({ magFilter: "nearest", minFilter: "nearest" });
          white = device.createTexture({
            size: { width: 1, height: 1 },
            format: "rgba8unorm",
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
          });
          const whiteBytes = new Uint8Array(256);
          whiteBytes[0] = 255;
          whiteBytes[1] = 255;
          whiteBytes[2] = 255;
          whiteBytes[3] = 255;
          device.queue.writeTexture(
            { texture: white },
            whiteBytes,
            { bytesPerRow: 256 },
            { width: 1, height: 1 },
          );
          buildFont(device);
          uniform = device.createBuffer({
            size: 96,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
          });
        }
        const active = device;
        const limits = effectiveDeviceLimits(active);
        if (width < 1 || height < 1 || width > limits.maxTextureDimension2D || height > limits.maxTextureDimension2D) {
          fail("帧尺寸超过设备纹理上限");
        }
        const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
        const readbackSize = bytesPerRow * height;
        if (readbackSize > limits.maxBufferSize) {
          fail("帧读回缓冲超过设备缓冲上限");
        }
        /* 旧纹理已经空了。若视图还指着它，下一帧会画到已经丢掉的目标上。 */
        dropTargetViews();
        color = active.createTexture({
          size: { width, height },
          format: "rgba8unorm",
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
        });
        depth = active.createTexture({
          size: { width, height },
          format: "depth24plus",
          usage: GPUTextureUsage.RENDER_ATTACHMENT,
        });
        readback = active.createBuffer({
          size: readbackSize,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        });
        pipeline = null;
        return active;
      }

      function blendFactor(code: number): GPUBlendFactor {
        const table: readonly GPUBlendFactor[] = [
          "zero",
          "one",
          "src-alpha",
          "one-minus-src-alpha",
          "dst-alpha",
          "one-minus-dst-alpha",
          "src",
          "one-minus-src",
          "dst",
          "one-minus-dst",
        ];
        const factor = table[code];
        if (factor === undefined) {
          fail("没有这种混合因子");
        }
        return factor;
      }

      function depthCompare(): GPUCompareFunction {
        if (!depthOn) {
          return "always";
        }
        const table: readonly GPUCompareFunction[] = [
          "never",
          "less",
          "equal",
          "less-equal",
          "greater",
          "not-equal",
          "greater-equal",
          "always",
        ];
        const compare = table[depthFunc];
        if (compare === undefined) {
          fail("没有这种深度比较");
        }
        return compare;
      }

      function pipelineFor(active: GPUDevice): GPURenderPipeline {
        const key = [
          blendOn ? "1" : "0",
          String(blendSrc),
          String(blendDst),
          depthOn ? "1" : "0",
          String(depthFunc),
          cullOn ? "1" : "0",
          String(cullFace),
          frontCw ? "1" : "0",
          String(primitive),
        ].join(":");
        if (pipeline !== null && pipelineKey === key) {
          return pipeline;
        }
        const module = active.createShaderModule({ code: shader });
        const format = "rgba8unorm" as const;
        let topology: GPUPrimitiveTopology = "triangle-list";
        if (primitive === 0) {
          topology = "point-list";
        } else if (primitive === 1) {
          topology = "line-list";
        } else if (primitive === 2) {
          topology = "line-strip";
        } else if (primitive === 4) {
          topology = "triangle-strip";
        }
        const src = blendFactor(blendSrc);
        const dst = blendFactor(blendDst);
        const colorTarget = blendOn
          ? {
            format,
            blend: {
              color: { srcFactor: src, dstFactor: dst, operation: "add" as const },
              alpha: { srcFactor: "one" as const, dstFactor: "one-minus-src-alpha" as const, operation: "add" as const },
            },
          }
          : { format };
        pipeline = active.createRenderPipeline({
          layout: "auto",
          vertex: {
            module,
            entryPoint: "vs",
            buffers: [{
              arrayStride: floatsPerVertex * 4,
              attributes: [
                { shaderLocation: 0, offset: 0, format: "float32x3" },
                { shaderLocation: 1, offset: 12, format: "float32x4" },
                { shaderLocation: 2, offset: 28, format: "float32x2" },
                { shaderLocation: 3, offset: 36, format: "float32x3" },
              ],
            }],
          },
          fragment: {
            module,
            entryPoint: "fs",
            targets: [colorTarget],
          },
          primitive: {
            topology,
            cullMode: !cullOn || cullFace === 2 ? "none" : cullFace === 0 ? "front" : "back",
            frontFace: frontCw ? "cw" : "ccw",
          },
          depthStencil: {
            format: "depth24plus",
            depthWriteEnabled: depthOn,
            depthCompare: depthCompare(),
          },
        });
        pipelineKey = key;
        bind = null;
        return pipeline;
      }

      function bindGroup(active: GPUDevice, pipe: GPURenderPipeline): GPUBindGroup {
        if (bind !== null) {
          return bind;
        }
        const view = (textureOn && gpuTexture !== null ? gpuTexture : white);
        if (view === null || sampler === null || uniform === null) {
          fail("WebGPU 资源还没有建立");
        }
        bind = active.createBindGroup({
          layout: pipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: uniform } },
            { binding: 1, resource: view.createView() },
            { binding: 2, resource: sampler },
          ],
        });
        return bind;
      }

      function mvp(): Float32Array {
        const projection = projStack[projStack.length - 1] ?? identity();
        const model = modelStack[modelStack.length - 1] ?? identity();
        const clip = identity();
        /* OpenGL 的 z 是 -1 到 1。WebGPU 的 z 是 0 到 1。y 仍向上，视口把上边映到纹理第 0 行。 */
        clip[10] = 0.5;
        clip[14] = 0.5;
        return multiply(clip, multiply(projection, model));
      }

      async function draw(list: number[], mode: number): Promise<void> {
        if (list.length < floatsPerVertex) {
          return;
        }
        if (cullOn && cullFace === 2) {
          return;
        }
        if (!(viewportW > 0) || !(viewportH > 0)) {
          fail("视口宽或高不是正数");
        }
        let scissorLeft = 0;
        let scissorTop = 0;
        let scissorWidth = width;
        let scissorHeight = height;
        if (scissorOn) {
          scissorLeft = Math.max(0, Math.min(width, scissorX));
          scissorTop = Math.max(0, Math.min(height, scissorY));
          scissorWidth = Math.max(0, Math.min(width - scissorLeft, scissorW));
          scissorHeight = Math.max(0, Math.min(height - scissorTop, scissorH));
          if (scissorWidth < 1 || scissorHeight < 1) {
            return;
          }
        }
        const active = await ensure();
        if (color === null || depth === null || uniform === null) {
          fail("颜色目标还没有建立");
        }
        primitive = mode;
        const pipe = pipelineFor(active);
        const packed = new Float32Array(20);
        packed.set(mvp());
        packed[16] = textureOn ? 1 : 0;
        packed[17] = lightOn ? 1 : 0;
        active.queue.writeBuffer(uniform, 0, packed);
        const data = new Float32Array(list);
        if (vertices !== null) {
          vertices.destroy();
        }
        vertices = active.createBuffer({
          size: Math.max(data.byteLength, floatsPerVertex * 4),
          usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
        });
        active.queue.writeBuffer(vertices, 0, data);
        const encoder = active.createCommandEncoder();
        const pass = encoder.beginRenderPass({
          colorAttachments: [{
            view: colorAttachment(color),
            loadOp: colorReady ? "load" : "clear",
            clearValue: { r: clearRed, g: clearGreen, b: clearBlue, a: clearAlpha },
            storeOp: "store",
          }],
          depthStencilAttachment: {
            view: depthAttachment(depth),
            depthLoadOp: depthReady ? "load" : "clear",
            depthClearValue: clearZ,
            depthStoreOp: "store",
          },
        });
        pass.setPipeline(pipe);
        pass.setBindGroup(0, bindGroup(active, pipe));
        pass.setViewport(viewportX, viewportY, viewportW, viewportH, 0, 1);
        if (scissorOn) {
          pass.setScissorRect(scissorLeft, scissorTop, scissorWidth, scissorHeight);
        }
        pass.setVertexBuffer(0, vertices);
        pass.draw(list.length / floatsPerVertex);
        pass.end();
        active.queue.submit([encoder.finish()]);
        gpuSubmits += 1;
        colorReady = true;
        depthReady = true;
        drawn = true;
      }

      function pushVertex(x: number, y: number, z: number): void {
        batch.push(x, y, z, red, green, blue, alpha, u, v, nx, ny, nz);
      }

      function cornerAt(source: number[], index: number, n: number): number[] {
        const start = index + n * floatsPerVertex;
        return source.slice(start, start + floatsPerVertex);
      }

      function expandQuads(source: number[]): number[] {
        const out: number[] = [];
        const quad = floatsPerVertex * 4;
        for (let index = 0; index + quad <= source.length; index += quad) {
          out.push(
            ...cornerAt(source, index, 0),
            ...cornerAt(source, index, 1),
            ...cornerAt(source, index, 2),
            ...cornerAt(source, index, 0),
            ...cornerAt(source, index, 2),
            ...cornerAt(source, index, 3),
          );
        }
        return out;
      }

      function expandFan(source: number[]): number[] {
        const out: number[] = [];
        const count = Math.floor(source.length / floatsPerVertex);
        for (let index = 1; index + 1 < count; index += 1) {
          out.push(
            ...cornerAt(source, 0, 0),
            ...cornerAt(source, 0, index),
            ...cornerAt(source, 0, index + 1),
          );
        }
        return out;
      }

      async function paint(source: number[], mode: number): Promise<void> {
        if (mode === 5) {
          await draw(expandFan(source), 3);
          return;
        }
        if (mode === 6) {
          await draw(expandQuads(source), 3);
          return;
        }
        if (mode < 0 || mode > 4) {
          fail("没有这种图元");
        }
        await draw(source, mode);
      }

      function capability(code: number, enabled: boolean): void {
        if (code === 1) {
          depthOn = enabled;
        } else if (code === 2) {
          blendOn = enabled;
        } else if (code === 3) {
          cullOn = enabled;
        } else if (code === 4) {
          scissorOn = enabled;
        } else if (code === 5) {
          textureOn = enabled;
          bind = null;
        } else if (code === 6) {
          lightOn = enabled;
          return;
        } else {
          fail("没有这种能力");
        }
        pipeline = null;
        bind = null;
      }

      function touchTexture(id: number): void {
        const image = textures.get(id);
        if (image === undefined) {
          return;
        }
        textures.delete(id);
        textures.set(id, image);
      }

      /** Retire GPU textures only after submitted work using them has finished. */
      function retireGpuTextures(active: GPUDevice | null, targets: readonly GPUTexture[]): void {
        if (targets.length === 0) {
          return;
        }
        if (active === null) {
          for (const texture of targets) {
            texture.destroy();
          }
          return;
        }
        zgp2RetiredTilesPending += targets.length;
        const release = (): void => {
          for (const texture of targets) {
            texture.destroy();
          }
          zgp2RetiredTilesPending = Math.max(0, zgp2RetiredTilesPending - targets.length);
        };
        void active.queue.onSubmittedWorkDone().then(release, release);
      }

      function evictTexture(id: number, active: GPUDevice | null = device): boolean {
        const image = textures.get(id);
        if (image === undefined) {
          return false;
        }
        textures.delete(id);
        textureBytes = Math.max(0, textureBytes - image.rgba.byteLength);
        textureVersions.delete(id);
        const protocolHandle = protocolTextures.get(id);
        if (protocolHandle !== undefined) {
          protocolTextures.delete(id);
          textureProtocol.dropResource(protocolHandle);
        }
        const tileSet = zgp2TextureCache.get(id);
        if (tileSet !== undefined) {
          zgp2TextureCache.delete(id);
          retireGpuTextures(active, tileSet.tiles.map((tile) => tile.texture));
        }
        if (boundTexture === id) {
          boundTexture = 0;
          const stale = gpuTexture;
          gpuTexture = null;
          bind = null;
          if (stale !== null) {
            retireGpuTextures(active, [stale]);
          }
        }
        evictedTextures += 1;
        return true;
      }

      function enforceTextureCacheLimit(active: GPUDevice | null = device): void {
        while (textures.size > 1 && (textures.size > textureCacheMaxEntries || textureBytes > textureCacheMaxBytes)) {
          const oldest = textures.keys().next().value;
          if (oldest === undefined || !evictTexture(oldest, active)) {
            break;
          }
        }
      }

      export interface AccelTextureCacheLimits {
        readonly maxEntries: number;
        readonly maxBytes: number;
      }

      /** Host-side cache tuning/inspection (tests and bounded runtime profiles). */
      export function configureAccelTextureCache(limits: Partial<AccelTextureCacheLimits> | null): AccelTextureCacheLimits {
        if (softwareActive()) {
          return SoftwareRoot.Hardware.Gpu.configureAccelTextureCache(limits);
        }
        if (limits === null) {
          textureCacheMaxEntries = DefaultTextureCacheMaxEntries;
          textureCacheMaxBytes = DefaultTextureCacheMaxBytes;
        } else {
          if (limits.maxEntries !== undefined) {
            if (!Number.isSafeInteger(limits.maxEntries) || limits.maxEntries < 1) {
              fail("texture cache maxEntries must be a positive safe integer");
            }
            textureCacheMaxEntries = limits.maxEntries;
          }
          if (limits.maxBytes !== undefined) {
            if (!Number.isSafeInteger(limits.maxBytes) || limits.maxBytes < 1) {
              fail("texture cache maxBytes must be a positive safe integer");
            }
            textureCacheMaxBytes = limits.maxBytes;
          }
        }
        enforceTextureCacheLimit();
        return { maxEntries: textureCacheMaxEntries, maxBytes: textureCacheMaxBytes };
      }

      /** Drop one logical texture (CPU RGBA, protocol surface, GPU tiles) with deferred destroy. */
      export function dropAccelTexture(id: number): boolean {
        if (softwareActive()) {
          return SoftwareRoot.Hardware.Gpu.dropAccelTexture(id);
        }
        return evictTexture(id, device);
      }

      /** 把当前绑定的纹理送进 WebGPU。设备还没建立时先留在内存里，下次绑定再送。 */
      function updateProtocolTexture(id: number, w: number, h: number, rgba: Uint8Array): void {
        const old = protocolTextures.get(id);
        if (old !== undefined) {
          textureProtocol.dropResource(old);
        }
        const handle = textureProtocol.createSurface(w, h, Format.Rgba8);
        textureProtocol.uploadResource(handle, rgba);
        protocolTextures.set(id, handle);
      }

      /** ZGP2 纹理资源统计（live WebGpuAccel 路径）。 */
      export function accelProtocolSnapshot(): ProtocolHostRoot.Hardware.Gpu.GpuProtocolSnapshot & { readonly textureCount: number } {
        if (softwareActive()) {
          return SoftwareRoot.Hardware.Gpu.accelProtocolSnapshot();
        }
        return { ...textureProtocol.snapshot(), textureCount: protocolTextures.size };
      }

      /** 实时资源代、ZGP2 绘制 fence 与延迟销毁待处理瓦片数。 */
      export function accelResourceSnapshot(): {
        readonly textureCount: number;
        readonly textureBytes: number;
        readonly textureGeneration: number;
        readonly evictedTextures: number;
        readonly maxTextureEntries: number;
        readonly maxTextureBytes: number;
        readonly retiredTilesPending: number;
        readonly submitCount: number;
        readonly drawFence: bigint;
      } {
        if (softwareActive()) {
          return SoftwareRoot.Hardware.Gpu.accelResourceSnapshot();
        }
        return {
          textureCount: textures.size,
          textureBytes,
          textureGeneration,
          evictedTextures,
          maxTextureEntries: textureCacheMaxEntries,
          maxTextureBytes: textureCacheMaxBytes,
          retiredTilesPending: zgp2RetiredTilesPending,
          submitCount: gpuSubmits,
          drawFence: zgp2DrawFence,
        };
      }

      /** 验收用：在真实设备上模拟较小的逻辑限制，强制走切片路径；null 恢复实际限制。 */
      export function setDeviceLimitOverride(limits: DeviceLimitOverride | null): void {
        if (softwareActive()) {
          SoftwareRoot.Hardware.Gpu.setDeviceLimitOverride(limits);
          return;
        }
        if (limits === null) {
          deviceLimitOverride = null;
          return;
        }
        const check = (value: number | undefined, name: string): void => {
          if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) {
            fail(`${name} must be a positive safe integer`);
          }
        };
        check(limits.maxTextureDimension2D, "maxTextureDimension2D");
        check(limits.maxBufferSize, "maxBufferSize");
        check(limits.maxStorageBufferBindingSize, "maxStorageBufferBindingSize");
        deviceLimitOverride = {
          ...(limits.maxTextureDimension2D === undefined ? {} : { maxTextureDimension2D: limits.maxTextureDimension2D }),
          ...(limits.maxBufferSize === undefined ? {} : { maxBufferSize: limits.maxBufferSize }),
          ...(limits.maxStorageBufferBindingSize === undefined ? {} : { maxStorageBufferBindingSize: limits.maxStorageBufferBindingSize }),
        };
      }

      /** 验收用：显式读回与呈现计数的实时快照。 */
      export function accelTransferSnapshot(): {
        readonly readbackOps: number;
        readonly readbackBytes: number;
        readonly presentSnapshots: number;
        readonly submitCount: number;
      } {
        if (softwareActive()) {
          return SoftwareRoot.Hardware.Gpu.accelTransferSnapshot();
        }
        return {
          readbackOps,
          readbackBytes,
          presentSnapshots,
          submitCount: gpuSubmits,
        };
      }

      function registerTexture(id: number, w: number, h: number, rgba: Uint8Array): void {
        const previous = textures.get(id);
        if (previous !== undefined) {
          textureBytes = Math.max(0, textureBytes - previous.rgba.byteLength);
        }
        /* Re-insert at the MRU end so eviction is least-recently-used. */
        textures.delete(id);
        textures.set(id, { w, h, rgba });
        textureBytes += rgba.byteLength;
        updateProtocolTexture(id, w, h, rgba);
        textureVersions.set(id, (textureVersions.get(id) ?? 0) + 1);
        textureGeneration += 1;
        if (id >= nextTexture) {
          nextTexture = id + 1;
        }
        enforceTextureCacheLimit();
      }

      /**
       * 把 ZGP2 逻辑纹理按设备实际 maxTextureDimension2D 切成不超限的物理瓦片。
       * 内容版本变化时重建瓦片；旧瓦片等队列完成后延迟销毁。
       */
      function zgp2TextureTiles(active: GPUDevice, id: number): Zgp2TextureSet {
        const image = textures.get(id);
        if (image === undefined) {
          fail(`纹理 ${String(id)} 不存在`);
        }
        const version = textureVersions.get(id) ?? 0;
        const cached = zgp2TextureCache.get(id);
        if (cached?.version === version) {
          touchTexture(id);
          return cached;
        }
        if (cached !== undefined) {
          retireGpuTextures(active, cached.tiles.map((tile) => tile.texture));
        }
        const edge = Math.max(1, Math.floor(effectiveDeviceLimits(active).maxTextureDimension2D));
        const tiles: Zgp2TextureTile[] = [];
        for (let y = 0; y < image.h; y += edge) {
          const th = Math.min(edge, image.h - y);
          for (let x = 0; x < image.w; x += edge) {
            const tw = Math.min(edge, image.w - x);
            const texture = active.createTexture({
              size: { width: tw, height: th },
              format: "rgba8unorm",
              usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
            });
            const stride = Math.ceil((tw * 4) / 256) * 256;
            const padded = new Uint8Array(stride * th);
            for (let row = 0; row < th; row += 1) {
              const from = ((y + row) * image.w + x) * 4;
              padded.set(image.rgba.subarray(from, from + tw * 4), row * stride);
            }
            active.queue.writeTexture(
              { texture },
              padded,
              { bytesPerRow: stride },
              { width: tw, height: th },
            );
            tiles.push({ x, y, w: tw, h: th, texture, view: texture.createView() });
          }
        }
        const set: Zgp2TextureSet = { version, w: image.w, h: image.h, tiles };
        zgp2TextureCache.set(id, set);
        touchTexture(id);
        return set;
      }

      interface Zgp2ClipVertex {
        readonly x: number;
        readonly y: number;
        readonly z: number;
        readonly u: number;
        readonly v: number;
        readonly r: number;
        readonly g: number;
        readonly b: number;
        readonly a: number;
      }

      function clipZgp2Edge(
        polygon: readonly Zgp2ClipVertex[],
        axis: "u" | "v",
        bound: number,
        keepGreater: boolean,
      ): Zgp2ClipVertex[] {
        const out: Zgp2ClipVertex[] = [];
        if (polygon.length === 0) {
          return out;
        }
        const inside = (point: Zgp2ClipVertex): boolean => (
          keepGreater ? point[axis] >= bound - 1e-7 : point[axis] <= bound + 1e-7
        );
        for (let index = 0; index < polygon.length; index += 1) {
          const current = polygon[index];
          const previous = polygon[(index + polygon.length - 1) % polygon.length];
          if (current === undefined || previous === undefined) {
            continue;
          }
          const currentInside = inside(current);
          const previousInside = inside(previous);
          if (currentInside !== previousInside) {
            const denominator = current[axis] - previous[axis];
            const raw = Math.abs(denominator) < 1e-12 ? 0 : (bound - previous[axis]) / denominator;
            const t = Math.max(0, Math.min(1, raw));
            out.push({
              x: previous.x + (current.x - previous.x) * t,
              y: previous.y + (current.y - previous.y) * t,
              z: previous.z + (current.z - previous.z) * t,
              u: previous.u + (current.u - previous.u) * t,
              v: previous.v + (current.v - previous.v) * t,
              r: previous.r + (current.r - previous.r) * t,
              g: previous.g + (current.g - previous.g) * t,
              b: previous.b + (current.b - previous.b) * t,
              a: previous.a + (current.a - previous.a) * t,
            });
          }
          if (currentInside) {
            out.push(current);
          }
        }
        return out;
      }

      function encodeZgp2TriangleBytes(
        vertices: readonly Zgp2ClipVertex[],
        indices: readonly number[],
      ): { readonly vertexBytes: Uint8Array; readonly indexBytes: Uint8Array } {
        const vertexBytes = new Uint8Array(vertices.length * 24);
        const view = new DataView(vertexBytes.buffer);
        for (let index = 0; index < vertices.length; index += 1) {
          const vertex = vertices[index];
          if (vertex === undefined) {
            continue;
          }
          const at = index * 24;
          view.setFloat32(at, vertex.x, true);
          view.setFloat32(at + 4, vertex.y, true);
          view.setFloat32(at + 8, vertex.z, true);
          view.setFloat32(at + 12, vertex.u, true);
          view.setFloat32(at + 16, vertex.v, true);
          const byte = (value: number): number => Math.max(0, Math.min(255, Math.round(value)));
          view.setUint8(at + 20, byte(vertex.r));
          view.setUint8(at + 21, byte(vertex.g));
          view.setUint8(at + 22, byte(vertex.b));
          view.setUint8(at + 23, byte(vertex.a));
        }
        const indexBytes = new Uint8Array(indices.length * 4);
        const indexView = new DataView(indexBytes.buffer);
        for (let index = 0; index < indices.length; index += 1) {
          indexView.setUint32(index * 4, indices[index] ?? 0, true);
        }
        return { vertexBytes, indexBytes };
      }

      /** 从原始 24 B 顶点表取出可裁剪属性。颜色按 0..255 存，便于裁剪插值与回写。 */
      function decodeZgp2TriangleVertices(bytes: Uint8Array, count: number): Zgp2ClipVertex[] {
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const vertices: Zgp2ClipVertex[] = [];
        for (let index = 0; index < count; index += 1) {
          const at = index * 24;
          vertices.push({
            x: view.getFloat32(at, true),
            y: view.getFloat32(at + 4, true),
            z: view.getFloat32(at + 8, true),
            u: view.getFloat32(at + 12, true),
            v: view.getFloat32(at + 16, true),
            r: bytes[at + 20] ?? 0,
            g: bytes[at + 21] ?? 0,
            b: bytes[at + 22] ?? 0,
            a: bytes[at + 23] ?? 0,
          });
        }
        return vertices;
      }

      function zgp2TrianglePipelineFor(active: GPUDevice): GPURenderPipeline {
        if (zgp2TrianglePipeline !== null) {
          return zgp2TrianglePipeline;
        }
        const module = active.createShaderModule({ code: zgp2TriangleShader });
        zgp2TrianglePipeline = active.createRenderPipeline({
          layout: "auto",
          vertex: {
            module,
            entryPoint: "vs",
            buffers: [{
              arrayStride: 24,
              stepMode: "vertex",
              attributes: [
                { shaderLocation: 0, offset: 0, format: "float32x3" },
                { shaderLocation: 1, offset: 12, format: "float32x2" },
                { shaderLocation: 2, offset: 20, format: "unorm8x4" },
              ],
            }],
          },
          fragment: {
            module,
            entryPoint: "fs",
            targets: [{
              format: "rgba8unorm",
              blend: {
                color: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
                alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
              },
            }],
          },
          primitive: {
            topology: "triangle-list",
            cullMode: "none",
            frontFace: "ccw",
          },
        });
        return zgp2TrianglePipeline;
      }

      function zgp2InstancedPipelineFor(active: GPUDevice): GPURenderPipeline {
        if (zgp2InstancedPipeline !== null) {
          return zgp2InstancedPipeline;
        }
        const module = active.createShaderModule({ code: zgp2InstancedShader });
        zgp2InstancedPipeline = active.createRenderPipeline({
          layout: "auto",
          vertex: {
            module,
            entryPoint: "vs",
            buffers: [
              {
                arrayStride: 24,
                stepMode: "vertex",
                attributes: [
                  { shaderLocation: 0, offset: 0, format: "float32x3" },
                  { shaderLocation: 1, offset: 12, format: "float32x2" },
                  { shaderLocation: 2, offset: 20, format: "unorm8x4" },
                ],
              },
              {
                arrayStride: 24,
                stepMode: "instance",
                attributes: [
                  { shaderLocation: 3, offset: 0, format: "float32x4" },
                  { shaderLocation: 4, offset: 16, format: "unorm8x4" },
                ],
              },
            ],
          },
          fragment: {
            module,
            entryPoint: "fs",
            targets: [{
              format: "rgba8unorm",
              blend: {
                color: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
                alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
              },
            }],
          },
          primitive: {
            topology: "triangle-list",
            cullMode: "none",
            frontFace: "ccw",
          },
        });
        return zgp2InstancedPipeline;
      }

      async function drawZgp2Triangles(
        vertexBytes: Uint8Array,
        indexBytes: Uint8Array,
        vertexCount: number,
        indexCount: number,
        textureId: number,
        instanceBytes: Uint8Array | null = null,
        instanceCount = 1,
      ): Promise<number> {
        if (vertexCount < 1 || vertexCount > 1048576 || indexCount < 3 || indexCount > 1048576 || indexCount % 3 !== 0) {
          fail("三角形的顶点数或索引数不合法");
        }
        if (vertexBytes.byteLength !== vertexCount * 24 || indexBytes.byteLength !== indexCount * 4) {
          fail("三角形缓冲长度不匹配");
        }
        if (instanceBytes !== null) {
          if (!Number.isInteger(instanceCount) || instanceCount < 1 || instanceCount > 1048576) {
            fail("实例个数不合法");
          }
          if (instanceBytes.byteLength !== instanceCount * 24) {
            fail("实例缓冲长度不匹配");
          }
        }
        const active = await ensure();
        if (color === null || sampler === null || white === null) {
          fail("颜色目标还没有建立");
        }
        const activeLimits = effectiveDeviceLimits(active);
        if (activeLimits.maxTextureDimension2D < width || activeLimits.maxTextureDimension2D < height) {
          fail("帧尺寸超过设备纹理上限");
        }
        let tiles: readonly Zgp2TextureTile[];
        let logicalWidth = 1;
        let logicalHeight = 1;
        if (textureId === 0) {
          zgp2WhiteView ??= white.createView();
          tiles = [{ x: 0, y: 0, w: 1, h: 1, texture: white, view: zgp2WhiteView }];
        } else {
          const set = zgp2TextureTiles(active, textureId);
          logicalWidth = set.w;
          logicalHeight = set.h;
          tiles = set.tiles;
        }
        if (tiles.length === 0) {
          fail("纹理没有可用瓦片");
        }
        const pipeline = instanceBytes === null
          ? zgp2TrianglePipelineFor(active)
          : zgp2InstancedPipelineFor(active);
        const uniform = zgp2Uniform ??= active.createBuffer({
          size: 16,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
        active.queue.writeBuffer(uniform, 0, new Float32Array([width, height, 0, 0]));
        const buffers: GPUBuffer[] = [];
        let instanceBuffer: GPUBuffer | null = null;
        if (instanceBytes !== null) {
          instanceBuffer = active.createBuffer({
            size: instanceBytes.byteLength,
            usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
          });
          active.queue.writeBuffer(instanceBuffer, 0, instanceBytes);
          buffers.push(instanceBuffer);
        }
        interface Zgp2DrawItem {
          readonly vertexBuffer: GPUBuffer;
          readonly indexBuffer: GPUBuffer;
          readonly count: number;
          readonly view: GPUTextureView;
        }
        const items: Zgp2DrawItem[] = [];
        const pushItem = (
          vertices: Uint8Array,
          indices: Uint8Array,
          count: number,
          view: GPUTextureView,
        ): void => {
          const vertexBuffer = active.createBuffer({
            size: vertices.byteLength,
            usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
          });
          active.queue.writeBuffer(vertexBuffer, 0, vertices);
          const indexBuffer = active.createBuffer({
            size: indices.byteLength,
            usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
          });
          active.queue.writeBuffer(indexBuffer, 0, indices);
          buffers.push(vertexBuffer, indexBuffer);
          items.push({ vertexBuffer, indexBuffer, count, view });
        };
        if (tiles.length === 1) {
          const tile = tiles[0];
          if (tile === undefined) {
            fail("纹理没有可用瓦片");
          }
          pushItem(vertexBytes, indexBytes, indexCount, tile.view);
        } else {
          const sourceVertices = decodeZgp2TriangleVertices(vertexBytes, vertexCount);
          const sourceIndices = new DataView(indexBytes.buffer, indexBytes.byteOffset, indexBytes.byteLength);
          for (const tile of tiles) {
            const u0 = tile.x / logicalWidth;
            const u1 = (tile.x + tile.w) / logicalWidth;
            const v0 = tile.y / logicalHeight;
            const v1 = (tile.y + tile.h) / logicalHeight;
            const clippedVertices: Zgp2ClipVertex[] = [];
            const clippedIndices: number[] = [];
            for (let base = 0; base < indexCount; base += 3) {
              const i0 = sourceIndices.getUint32(base * 4, true);
              const i1 = sourceIndices.getUint32((base + 1) * 4, true);
              const i2 = sourceIndices.getUint32((base + 2) * 4, true);
              if (i0 >= vertexCount || i1 >= vertexCount || i2 >= vertexCount) {
                fail("三角形索引超出顶点表");
              }
              const a = sourceVertices[i0];
              const b = sourceVertices[i1];
              const c = sourceVertices[i2];
              if (a === undefined || b === undefined || c === undefined) {
                continue;
              }
              let polygon: Zgp2ClipVertex[] = [a, b, c];
              polygon = clipZgp2Edge(polygon, "u", u0, true);
              polygon = clipZgp2Edge(polygon, "u", u1, false);
              polygon = clipZgp2Edge(polygon, "v", v0, true);
              polygon = clipZgp2Edge(polygon, "v", v1, false);
              if (polygon.length < 3) {
                continue;
              }
              const first = clippedVertices.length;
              for (const point of polygon) {
                const localU = Math.max(0, Math.min(1, (point.u - u0) / (u1 - u0)));
                const localV = Math.max(0, Math.min(1, (point.v - v0) / (v1 - v0)));
                clippedVertices.push({ ...point, u: localU, v: localV });
              }
              for (let index = 1; index + 1 < polygon.length; index += 1) {
                clippedIndices.push(first, first + index, first + index + 1);
              }
            }
            if (clippedIndices.length === 0) {
              continue;
            }
            const encoded = encodeZgp2TriangleBytes(clippedVertices, clippedIndices);
            pushItem(encoded.vertexBytes, encoded.indexBytes, clippedIndices.length, tile.view);
          }
        }
        if (items.length === 0) {
          return 0;
        }
        const encoder = active.createCommandEncoder();
        const pass = encoder.beginRenderPass({
          colorAttachments: [{
            view: colorAttachment(color),
            loadOp: colorReady ? "load" : "clear",
            clearValue: { r: clearRed, g: clearGreen, b: clearBlue, a: clearAlpha },
            storeOp: "store",
          }],
        });
        pass.setPipeline(pipeline);
        for (const item of items) {
          const bindGroup = active.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: { buffer: uniform } },
              { binding: 1, resource: item.view },
              { binding: 2, resource: sampler },
            ],
          });
          pass.setBindGroup(0, bindGroup);
          pass.setVertexBuffer(0, item.vertexBuffer);
          if (instanceBuffer !== null) {
            pass.setVertexBuffer(1, instanceBuffer);
          }
          pass.setIndexBuffer(item.indexBuffer, "uint32");
          pass.drawIndexed(item.count, instanceBytes === null ? 1 : instanceCount);
        }
        pass.end();
        active.queue.submit([encoder.finish()]);
        gpuSubmits += 1;
        zgp2DrawFence += 1n;
        colorReady = true;
        drawn = true;
        markFull();
        const releaseBuffers = (): void => {
          for (const buffer of buffers) {
            buffer.destroy();
          }
        };
        void active.queue.onSubmittedWorkDone().then(releaseBuffers, releaseBuffers);
        return 0;
      }

      async function sampleZgp2Pixel(x: number, y: number): Promise<number> {
        if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= width || y >= height) {
          fail("像素坐标不在帧内");
        }
        await flushScreen();
        const active = await ensure();
        if (!drawn || color === null) {
          return 0;
        }
        const buffer = active.createBuffer({
          size: 256,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        });
        const encoder = active.createCommandEncoder();
        encoder.copyTextureToBuffer(
          { texture: color, origin: { x, y, z: 0 } },
          { buffer, bytesPerRow: 256 },
          { width: 1, height: 1, depthOrArrayLayers: 1 },
        );
        active.queue.submit([encoder.finish()]);
        readbackOps += 1;
        readbackBytes += 4;
        await buffer.mapAsync(GPUMapMode.READ);
        const bytes = new Uint8Array(buffer.getMappedRange());
        const packed = ((bytes[0] ?? 0) << 16) | ((bytes[1] ?? 0) << 8) | (bytes[2] ?? 0);
        buffer.unmap();
        buffer.destroy();
        return packed;
      }

      function uploadBound(): void {
        const previous = gpuTexture;
        gpuTexture = null;
        bind = null;
        const image = textures.get(boundTexture);
        if (image === undefined) {
          if (previous !== null) {
            retireGpuTextures(device, [previous]);
          }
          return;
        }
        if (device === null) {
          return;
        }
        touchTexture(boundTexture);
        const boundLimits = effectiveDeviceLimits(device);
        if (image.w > boundLimits.maxTextureDimension2D || image.h > boundLimits.maxTextureDimension2D) {
          fail("绑定纹理超过设备纹理上限");
        }
        if (previous !== null) {
          retireGpuTextures(device, [previous]);
        }
        gpuTexture = device.createTexture({
          size: { width: image.w, height: image.h },
          format: "rgba8unorm",
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        });
        const stride = Math.ceil((image.w * 4) / 256) * 256;
        const padded = new Uint8Array(stride * image.h);
        for (let row = 0; row < image.h; row += 1) {
          padded.set(image.rgba.subarray(row * image.w * 4, (row + 1) * image.w * 4), row * stride);
        }
        device.queue.writeTexture(
          { texture: gpuTexture },
          padded,
          { bytesPerRow: stride },
          { width: image.w, height: image.h },
        );
      }

      /**
       * 把 5×7 字形铺成一张最近邻图集。
       * 每个码点占 5 列，bit 4 是左列，第 0 行是字的上边。图集只建一次。
       */
      function buildFont(active: GPUDevice): void {
        if (fontTexture !== null) {
          return;
        }
        if (glyphRows.length !== glyphCount * glyphBand) {
          fail("屏幕字形表长度不对");
        }
        const atlasWidth = glyphCount * glyphColumns;
        const ink = new Uint8Array(atlasWidth * glyphBand * 4);
        for (let glyph = 0; glyph < glyphCount; glyph += 1) {
          for (let row = 0; row < glyphBand; row += 1) {
            const bits = glyphRows[glyph * glyphBand + row];
            if (bits === undefined) {
              fail("屏幕字形表缺了一行");
            }
            for (let column = 0; column < glyphColumns; column += 1) {
              const on = (bits & (1 << (4 - column))) !== 0;
              const offset = (row * atlasWidth + glyph * glyphColumns + column) * 4;
              ink[offset] = on ? 255 : 0;
              ink[offset + 1] = on ? 255 : 0;
              ink[offset + 2] = on ? 255 : 0;
              ink[offset + 3] = on ? 255 : 0;
            }
          }
        }
        fontTexture = active.createTexture({
          size: { width: atlasWidth, height: glyphBand },
          format: "rgba8unorm",
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        });
        const stride = Math.ceil((atlasWidth * 4) / 256) * 256;
        const padded = new Uint8Array(stride * glyphBand);
        for (let row = 0; row < glyphBand; row += 1) {
          padded.set(ink.subarray(row * atlasWidth * 4, (row + 1) * atlasWidth * 4), row * stride);
        }
        active.queue.writeTexture(
          { texture: fontTexture },
          padded,
          { bytesPerRow: stride },
          { width: atlasWidth, height: glyphBand },
        );
      }

      function clampUnit(value: number): number {
        if (value < 0) {
          return 0;
        }
        if (value > 1) {
          return 1;
        }
        return value;
      }

      /** 字号小于 2 时格子宽是 1，否则是字号除以 2 向零截断。 */
      function glyphAdvance(size: number): number {
        if (size < 2) {
          return 1;
        }
        return Math.trunc(size / 2);
      }

      /**
       * 屏幕像素矩形或字形是否盖住剪裁后的颜色目标。
       * 完全落在外面就不必画，也不把这一帧算成已经绘制。
       */
      function coversTarget(x: number, y: number, cellWidth: number, cellHeight: number): boolean {
        let left = 0;
        let top = 0;
        let right = width;
        let bottom = height;
        if (scissorOn) {
          left = Math.max(left, scissorX);
          top = Math.max(top, scissorY);
          right = Math.min(right, scissorX + scissorW);
          bottom = Math.min(bottom, scissorY + scissorH);
        }
        const hitLeft = Math.max(left, x);
        const hitTop = Math.max(top, y);
        const hitRight = Math.min(right, x + cellWidth);
        const hitBottom = Math.min(bottom, y + cellHeight);
        return hitRight - hitLeft >= 1 && hitBottom - hitTop >= 1;
      }

      function screenPipe(active: GPUDevice): GPURenderPipeline {
        if (screenPipeline !== null) {
          return screenPipeline;
        }
        const module = active.createShaderModule({ code: screenShader });
        screenPipeline = active.createRenderPipeline({
          layout: "auto",
          vertex: {
            module,
            entryPoint: "vs",
            buffers: [{
              arrayStride: screenFloats * 4,
              attributes: [
                { shaderLocation: 0, offset: 0, format: "float32x3" },
                { shaderLocation: 1, offset: 12, format: "float32x4" },
                { shaderLocation: 2, offset: 28, format: "float32x2" },
                { shaderLocation: 3, offset: 36, format: "float32x3" },
                { shaderLocation: 4, offset: 48, format: "float32x4" },
                { shaderLocation: 5, offset: 64, format: "float32x4" },
                { shaderLocation: 6, offset: 80, format: "float32x4" },
              ],
            }],
          },
          fragment: {
            module,
            entryPoint: "fs",
            targets: [{
              format: "rgba8unorm",
              blend: {
                color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha", operation: "add" },
                alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
              },
            }],
          },
          primitive: { topology: "triangle-list", cullMode: "none", frontFace: "ccw" },
          depthStencil: {
            format: "depth24plus",
            depthWriteEnabled: false,
            depthCompare: "always",
          },
        });
        return screenPipeline;
      }

      /** 还没有图元时开一段。这一段记下当时的清除色，隐式清屏不会被后面的改色带走。 */
      function screenTail(): ScreenPass {
        const last = screenPasses[screenPasses.length - 1];
        if (last !== undefined && !last.band) {
          return last;
        }
        const created: ScreenPass = {
          clearColor: false,
          red: clearRed,
          green: clearGreen,
          blue: clearBlue,
          alpha: clearAlpha,
          clearDepth: screenDepthPending,
          z: clearZ,
          first: screenUsed / screenFloats,
          count: 0,
          band: false,
          srcY: 0,
          dstY: 0,
          bandH: 0,
          bandW: 0,
        };
        screenDepthPending = false;
        screenPasses.push(created);
        return created;
      }

      /** 顶点要写到的位置超出现有缓冲时加倍。只抄已经写入的前缀。 */
      function ensureScreen(count: number): void {
        const need = screenUsed + count;
        if (need <= screenScratch.length) {
          return;
        }
        let size = screenScratch.length;
        while (size < need) {
          size *= 2;
        }
        const next = new Float32Array(size);
        next.set(screenScratch.subarray(0, screenUsed));
        screenScratch = next;
      }

      /** 按与原来每个角相同的 24 个数写下标，不再为这个角分配数组。 */
      function writeScreenVertex(
        at: number,
        px: number,
        py: number,
        su: number,
        sv: number,
        font: number,
        mode: number,
        radius: number,
        clipOn: number,
        originX: number,
        originY: number,
        cellWidth: number,
        cellHeight: number,
        tintR: number,
        tintG: number,
        tintB: number,
        tintA: number,
      ): void {
        const scratch = screenScratch;
        scratch[at] = px;
        scratch[at + 1] = py;
        scratch[at + 2] = 0;
        scratch[at + 3] = tintR;
        scratch[at + 4] = tintG;
        scratch[at + 5] = tintB;
        scratch[at + 6] = tintA;
        scratch[at + 7] = su;
        scratch[at + 8] = sv;
        scratch[at + 9] = font;
        scratch[at + 10] = 0;
        scratch[at + 11] = 0;
        scratch[at + 12] = mode;
        scratch[at + 13] = radius;
        scratch[at + 14] = clipOn;
        scratch[at + 15] = 0;
        scratch[at + 16] = originX;
        scratch[at + 17] = originY;
        scratch[at + 18] = cellWidth;
        scratch[at + 19] = cellHeight;
        scratch[at + 20] = scissorX;
        scratch[at + 21] = scissorY;
        scratch[at + 22] = scissorW;
        scratch[at + 23] = scissorH;
      }

      /**
       * 颜色清除并进当前段。这段已经有图元时另开一段，好让清除发生在那些图元之后。
       * 只清深度先挂起，不单独占一次提交。
       */
      function markInk(x: number, y: number, cellWidth: number, cellHeight: number): void {
        const left = Math.max(0, Math.floor(x));
        const top = Math.max(0, Math.floor(y));
        const right = Math.min(width, Math.ceil(x + cellWidth));
        const bottom = Math.min(height, Math.ceil(y + cellHeight));
        if (right <= left || bottom <= top) {
          return;
        }
        if (!inkAny) {
          inkLeft = left;
          inkTop = top;
          inkRight = right;
          inkBottom = bottom;
          inkAny = true;
          return;
        }
        if (left < inkLeft) {
          inkLeft = left;
        }
        if (top < inkTop) {
          inkTop = top;
        }
        if (right > inkRight) {
          inkRight = right;
        }
        if (bottom > inkBottom) {
          inkBottom = bottom;
        }
      }

      function markFull(): void {
        inkLeft = 0;
        inkTop = 0;
        inkRight = width;
        inkBottom = height;
        inkAny = true;
      }

      function recordClear(mask: number): void {
        const colorBit = (mask & 1) !== 0;
        const depthBit = (mask & 2) !== 0;
        if (depthBit) {
          screenDepthPending = true;
        }
        if (!colorBit) {
          return;
        }
        /* 清颜色会改整帧。这一次位图必须把整幅交出去，不能只交后面画上的那一行。 */
        markFull();
        const last = screenPasses[screenPasses.length - 1];
        if (last?.count === 0 && !last.band) {
          last.clearColor = true;
          last.red = clearRed;
          last.green = clearGreen;
          last.blue = clearBlue;
          last.alpha = clearAlpha;
          if (screenDepthPending) {
            last.clearDepth = true;
            last.z = clearZ;
            screenDepthPending = false;
          }
          return;
        }
        screenPasses.push({
          clearColor: true,
          red: clearRed,
          green: clearGreen,
          blue: clearBlue,
          alpha: clearAlpha,
          clearDepth: screenDepthPending,
          z: clearZ,
          first: screenUsed / screenFloats,
          count: 0,
          band: false,
          srcY: 0,
          dstY: 0,
          bandH: 0,
          bandW: 0,
        });
        screenDepthPending = false;
      }

      /**
       * 用颜色目标自己的像素坐标记一个矩形、圆角、椭圆或字形。
       * shape 的 x 是 0 实心、1 圆角、2 椭圆。法线 x 为 1 时采样字形。
       * 半径、包围盒和剪裁都写在顶点上，不同图元可以留在同一次绘制里。
       * 原点在左上，y 向下。不碰矩阵栈，也不看混合开关；透明度总是按源透明度叠上去。
       */
      function pushScreenQuad(x: number, y: number, cellWidth: number, cellHeight: number, u0: number, v0: number, u1: number, v1: number, font: number, mode: number, radius: number, coverage = 1): void {
        markInk(x, y, cellWidth, cellHeight);
        const tintR = clampUnit(red);
        const tintG = clampUnit(green);
        const tintB = clampUnit(blue);
        const tintA = clampUnit(alpha * coverage);
        const left = (x / width) * 2 - 1;
        const right = ((x + cellWidth) / width) * 2 - 1;
        const top = 1 - (y / height) * 2;
        const bottom = 1 - ((y + cellHeight) / height) * 2;
        const clipOn = scissorOn ? 1 : 0;
        const pass = screenTail();
        const quad = screenFloats * 6;
        ensureScreen(quad);
        const base = screenUsed;
        writeScreenVertex(base, left, top, u0, v0, font, mode, radius, clipOn, x, y, cellWidth, cellHeight, tintR, tintG, tintB, tintA);
        writeScreenVertex(base + screenFloats, right, top, u1, v0, font, mode, radius, clipOn, x, y, cellWidth, cellHeight, tintR, tintG, tintB, tintA);
        writeScreenVertex(base + screenFloats * 2, right, bottom, u1, v1, font, mode, radius, clipOn, x, y, cellWidth, cellHeight, tintR, tintG, tintB, tintA);
        writeScreenVertex(base + screenFloats * 3, left, top, u0, v0, font, mode, radius, clipOn, x, y, cellWidth, cellHeight, tintR, tintG, tintB, tintA);
        writeScreenVertex(base + screenFloats * 4, right, bottom, u1, v1, font, mode, radius, clipOn, x, y, cellWidth, cellHeight, tintR, tintG, tintB, tintA);
        writeScreenVertex(base + screenFloats * 5, left, bottom, u0, v1, font, mode, radius, clipOn, x, y, cellWidth, cellHeight, tintR, tintG, tintB, tintA);
        screenUsed = base + quad;
        pass.count += 6;
      }

      /**
       * 把记下的屏幕图元一次提交。
       * 每一段清除是一个渲染通道，顶点在通道之间按顺序画，队列只收这一份命令。
       */
      /** 横带先落到这张中转纹理，再写回颜色目标，源和目的重叠时也不会读到已经盖掉的像素。 */
      function scratchBand(active: GPUDevice, source: GPUTexture): GPUTexture {
        if (bandScratch !== null && bandScratch.width === source.width && bandScratch.height === source.height) {
          return bandScratch;
        }
        if (bandScratch !== null) {
          bandScratch.destroy();
        }
        bandScratch = active.createTexture({
          size: { width: source.width, height: source.height },
          format: "rgba8unorm",
          usage: GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST,
        });
        return bandScratch;
      }

      export async function flushScreen(): Promise<void> {
        if (softwareActive()) {
          await SoftwareRoot.Hardware.Gpu.flushScreen();
          return;
        }
        const passes = screenPasses.splice(0);
        const used = screenUsed;
        /* 准备设备会让出线程。先把这一帧抄出来，下一批字形才能从缓冲开头接着写。 */
        const snapshot = used > 0 ? screenScratch.slice(0, used) : null;
        screenUsed = 0;
        if (screenDepthPending) {
          passes.push({
            clearColor: false,
            red: clearRed,
            green: clearGreen,
            blue: clearBlue,
            alpha: clearAlpha,
            clearDepth: true,
            z: clearZ,
            first: 0,
            count: 0,
            band: false,
            srcY: 0,
            dstY: 0,
            bandH: 0,
            bandW: 0,
          });
          screenDepthPending = false;
        }
        if (passes.length === 0) {
          return;
        }
        flushEpoch += 1;
        const active = await ensure();
        buildFont(active);
        if (color === null || depth === null || uniform === null || sampler === null || fontTexture === null) {
          fail("颜色目标还没有建立");
        }
        const pipe = screenPipe(active);
        const mvp = new Float32Array(17);
        mvp.set(identity());
        active.queue.writeBuffer(uniform, 0, mvp);
        const draws: { readonly first: number; readonly count: number }[] = [];
        for (const pass of passes) {
          draws.push({ first: pass.first, count: pass.count });
        }
        let buffer = screenVertices;
        if (snapshot !== null) {
          const data = snapshot;
          const bytes = data.byteLength;
          if (buffer === null || screenVertexBytes < bytes) {
            if (buffer !== null) {
              buffer.destroy();
            }
            const size = Math.max(bytes, screenVertexBytes * 2, 4096);
            buffer = active.createBuffer({
              size,
              usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
            });
            screenVertices = buffer;
            screenVertexBytes = size;
          }
          active.queue.writeBuffer(buffer, 0, data);
        }
        const group = screenGroup ?? active.createBindGroup({
          layout: pipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: uniform } },
            { binding: 1, resource: fontTexture.createView() },
            { binding: 2, resource: sampler },
          ],
        });
        screenGroup = group;
        const encoder = active.createCommandEncoder();
        let painted = false;
        for (let index = 0; index < passes.length; index += 1) {
          const pass = passes[index];
          const draw = draws[index];
          if (pass === undefined || draw === undefined) {
            continue;
          }
          if (pass.band) {
            const scratch = scratchBand(active, color);
            encoder.copyTextureToTexture(
              { texture: color, origin: { x: 0, y: pass.srcY, z: 0 } },
              { texture: scratch, origin: { x: 0, y: 0, z: 0 } },
              { width: pass.bandW, height: pass.bandH, depthOrArrayLayers: 1 },
            );
            encoder.copyTextureToTexture(
              { texture: scratch, origin: { x: 0, y: 0, z: 0 } },
              { texture: color, origin: { x: 0, y: pass.dstY, z: 0 } },
              { width: pass.bandW, height: pass.bandH, depthOrArrayLayers: 1 },
            );
            painted = true;
            colorReady = true;
            continue;
          }
          const clearColor = pass.clearColor || (!colorReady && draw.count > 0);
          const gpuPass = encoder.beginRenderPass({
            colorAttachments: [{
              view: colorAttachment(color),
              loadOp: clearColor ? "clear" : "load",
              clearValue: { r: pass.red, g: pass.green, b: pass.blue, a: pass.alpha },
              storeOp: "store",
            }],
            depthStencilAttachment: {
              view: depthAttachment(depth),
              depthLoadOp: pass.clearDepth || !depthReady ? "clear" : "load",
              depthClearValue: pass.z,
              depthStoreOp: "store",
            },
          });
          if (draw.count > 0 && buffer !== null) {
            gpuPass.setPipeline(pipe);
            gpuPass.setBindGroup(0, group);
            gpuPass.setViewport(0, 0, width, height, 0, 1);
            gpuPass.setVertexBuffer(0, buffer);
            gpuPass.draw(draw.count, 1, draw.first, 0);
          }
          gpuPass.end();
          if (pass.clearColor || draw.count > 0 || pass.clearDepth) {
            colorReady = true;
          }
          if (pass.clearColor || draw.count > 0) {
            painted = true;
          }
          depthReady = true;
        }
        active.queue.submit([encoder.finish()]);
        gpuSubmits += 1;
        if (painted) {
          drawn = true;
        }
      }

      function paintScreen(mode: number, a: number, b: number, c: number, d: number): number {
        if (mode === 2 || mode === 3) {
          if (c < 0 || d < 0) {
            fail("矩形宽或高是负数");
          }
          if (c === 0 || d === 0 || !coversTarget(a, b, c, d)) {
            return 0;
          }
          const radius = mode === 2 ? cornerRadius : 0;
          const sdf = mode === 2 ? 1 : 2;
          pushScreenQuad(a, b, c, d, 0, 0, 1, 1, 0, sdf, radius);
          return 0;
        }
        let x = 0;
        let y = 0;
        let cellWidth = 0;
        let cellHeight = 0;
        let u0 = 0;
        let u1 = 1;
        const v0 = 0;
        const v1 = 1;
        const font = mode === 1 ? 1 : 0;
        if (mode === 1) {
          if (d < 1) {
            fail("字形字号小于 1");
          }
          if (a < 0x20 || a > 0x7e) {
            fail("字形码点不在 0x20 到 0x7E");
          }
          x = b;
          y = c;
          cellHeight = d;
          cellWidth = glyphAdvance(d);
          const index = a - 0x20;
          const atlasWidth = glyphCount * glyphColumns;
          u0 = (index * glyphColumns) / atlasWidth;
          u1 = ((index + 1) * glyphColumns) / atlasWidth;
        } else {
          if (c < 0 || d < 0) {
            fail("矩形宽或高是负数");
          }
          if (c === 0 || d === 0) {
            return 0;
          }
          x = a;
          y = b;
          cellWidth = c;
          cellHeight = d;
        }
        if (!coversTarget(x, y, cellWidth, cellHeight)) {
          return 0;
        }
        pushScreenQuad(x, y, cellWidth, cellHeight, u0, v0, u1, v1, font, 0, 0);
        return 0;
      }

      /** 这些操作只改屏幕列表或它的状态，不能把已经记下的图元提前提交。 */
      function screenHolds(op: number): boolean {
        return op === Op.Fill
          || op === Op.CopyBand
          || op === Op.ScreenGlyph
          || op === Op.Color
          || op === Op.Corner
          || op === Op.Round
          || op === Op.Ellipse
          || op === Op.Scissor
          || op === Op.ClearColor
          || op === Op.ClearDepth
          || op === Op.Clear
          || op === Op.Frame
          || op === Op.Enable
          || op === Op.Disable;
      }

      /**
       * 只追加屏幕图元或改它的状态，不提交，也不等待。
       * 不是这类操作时返回 null。调用方先把已经记下的图元提交，再走会等待的那条。
       * 进度条的轨道、填充和亮线，以及每个字形，都是这类操作。
       */
      function heldAccel(op: number, a: bigint, b: bigint, c: bigint, d: bigint): number | null {
        if (!screenHolds(op)) {
          return null;
        }
        if (op === Op.Scissor) {
          scissorX = Math.trunc(f64(a));
          scissorY = Math.trunc(f64(b));
          scissorW = Math.trunc(f64(c));
          scissorH = Math.trunc(f64(d));
          return 0;
        }
        if (op === Op.ClearColor) {
          clearRed = f64(a);
          clearGreen = f64(b);
          clearBlue = f64(c);
          clearAlpha = f64(d);
          return 0;
        }
        if (op === Op.ClearDepth) {
          clearZ = f64(a);
          return 0;
        }
        if (op === Op.Clear) {
          recordClear(iarg(a));
          return 0;
        }
        if (op === Op.Color) {
          red = f64(a);
          green = f64(b);
          blue = f64(c);
          alpha = f64(d);
          return 0;
        }
        if (op === Op.Enable) {
          capability(iarg(a), true);
          return 0;
        }
        if (op === Op.Disable) {
          capability(iarg(a), false);
          return 0;
        }
        if (op === Op.Corner) {
          const radius = f64(a);
          if (radius < 0) {
            fail("圆角半径是负数");
          }
          cornerRadius = radius;
          return 0;
        }
        if (op === Op.CopyBand) {
          const srcY = iarg(a);
          const dstY = iarg(b);
          const bandH = iarg(c);
          const bandW = iarg(d);
          if (srcY < 0 || dstY < 0 || bandH < 0 || bandW < 0) {
            fail("横带坐标或宽高是负数");
          }
          if (bandH === 0) {
            return 0;
          }
          const span = bandW === 0 ? width : bandW;
          if (srcY + bandH > height || dstY + bandH > height || span > width) {
            fail("横带越出颜色目标");
          }
          /* 页面先搬旧画布再贴脏块；本帧在横带之前画下的像素还没到页面。
             页面搬动时会把旧像素（例如上一帧的光标）一起带走，所以把已记下的
             脏区按本横带的位移再记一遍，让补丁在新位置盖住旧像素。 */
          if (inkAny) {
            const shift = dstY - srcY;
            const left = inkLeft;
            const top = inkTop;
            const right = inkRight;
            const bottom = inkBottom;
            markInk(left, top + shift, right - left, bottom - top);
          }
          screenPasses.push({
            clearColor: false,
            red: clearRed,
            green: clearGreen,
            blue: clearBlue,
            alpha: clearAlpha,
            clearDepth: false,
            z: clearZ,
            first: screenUsed / screenFloats,
            count: 0,
            band: true,
            srcY,
            dstY,
            bandH,
            bandW: span,
          });
          /* 旧像素由页面立刻挪走，不必等整条横带从显卡读回来。
             新露出的行由后面的填充和字形标进脏矩形，只上传那一条。
             不要把整条横带再标进脏矩形：读回整帧才会又慢又顿。 */
          viewBands.push(srcY, dstY, bandH, span);
          return 0;
        }
        if (op === Op.Frame) {
          const edge = f64(a);
          if (edge === 0) {
            return width;
          }
          if (edge === 1) {
            return height;
          }
          fail("没有这条帧边");
        }
        if (op === Op.Fill || op === Op.Round || op === Op.Ellipse || op === Op.ScreenGlyph) {
          const mode = op === Op.ScreenGlyph ? 1 : op === Op.Round ? 2 : op === Op.Ellipse ? 3 : 0;
          return paintScreen(mode, iarg(a), iarg(b), iarg(c), iarg(d));
        }
        fail("没有这种加速操作");
      }

      /** 给一批屏幕命令用。做不到当场完成时返回 null。 */
      export function accelImmediate(op: number, a: bigint, b: bigint, c: bigint, d: bigint): number | null {
        if (softwareActive()) {
          return SoftwareRoot.Hardware.Gpu.accelImmediate(op, a, b, c, d);
        }
        return heldAccel(op, a, b, c, d);
      }

      /**
       * 把一枚字形掩码按当前颜色盖上去。合成和 Fill 一样，完全落在目标外的行不提交。
       * coverage 是 0..255 的像素覆盖率，按比例乘进当前颜色透明度，边缘做 A8 混合。
       */
      function paintStamp(stamp: FontStamp): void {
        for (let row = 0; row < stamp.height; row += 1) {
          let column = 0;
          while (column < stamp.width) {
            const first = stamp.coverage[row * stamp.width + column] ?? 0;
            if (first === 0) {
              column += 1;
              continue;
            }
            let end = column + 1;
            while (end < stamp.width && (stamp.coverage[row * stamp.width + end] ?? 0) === first) {
              end += 1;
            }
            const run = end - column;
            if (run > 0 && coversTarget(stamp.x + column, stamp.y + row, run, 1)) {
              pushScreenQuad(stamp.x + column, stamp.y + row, run, 1, 0, 0, 1, 1, 0, 0, 0, first / 255);
            }
            column = end;
          }
        }
      }

      /**
       * 字体面三条命令。字节已经由执行核心从线性位元读出。
       * 失败时一条图章都不追加，颜色目标保持调用前的内容。
       */
      function paintFont(op: number, a: bigint, b: bigint, c: bigint, d: bigint): number {
        const answer = machineFont().command(op, a, b, c, d, takeFontBytes());
        if (!answer.ok) {
          fail("font command was rejected");
        }
        for (const stamp of answer.ink) {
          paintStamp(stamp);
        }
        return answer.id;
      }

      /**
       * 执行一条加速命令。
       * 返回值写入调用方的结果寄存器；多数命令返回 0，生成纹理时返回新编号。
       * 屏幕图元只追加。要画到三维管线或读像素之前，才把列表提交。
       * 字体面在追加之前解析。失败不把已经记下的屏幕图元提前提交。
       */
      export async function accel(op: number, a: bigint, b: bigint, c: bigint, d: bigint): Promise<number> {
        if (softwareActive()) {
          return SoftwareRoot.Hardware.Gpu.accel(op, a, b, c, d);
        }
        if (op === Op.FontFace || op === Op.FontSelect || op === Op.FontDraw) {
          return paintFont(op, a, b, c, d);
        }
        const held = heldAccel(op, a, b, c, d);
        if (held !== null) {
          return held;
        }
        await flushScreen();
        if (op === Op.TextureUpload) {
          const w = iarg(b);
          const h = iarg(c);
          const requested = iarg(d);
          const pixels = w * h;
          if (
            w < 1 || h < 1 || w > FrameEdgeMax || h > FrameEdgeMax
            || requested < 0 || requested > 1048576
            || !Number.isSafeInteger(pixels) || pixels > FramePixelMaxCount
          ) {
            fail("纹理上传参数不合法");
          }
          const raw = takeFontBytes();
          if (raw?.byteLength !== pixels * 4) {
            fail("纹理上传字节长度不匹配");
          }
          const id = requested === 0 ? nextTexture : requested;
          registerTexture(id, w, h, raw.slice());
          return id;
        }
        if (op === Op.DrawTriangles) {
          const packed = iarg(c);
          const textureId = iarg(d);
          if (packed < 1 || textureId < 0 || textureId > 1048576) {
            fail("三角形绘制参数不合法");
          }
          const vertexCount = packed % 1048576;
          const indexCount = Math.floor(packed / 1048576);
          const raw = takeFontBytes();
          const vertexBytesLength = vertexCount * 24;
          if (raw?.byteLength !== vertexBytesLength + indexCount * 4) {
            fail("三角形缓冲长度不匹配");
          }
          const vertexBytes = raw.subarray(0, vertexBytesLength);
          const indexBytes = raw.subarray(vertexBytesLength);
          return drawZgp2Triangles(vertexBytes, indexBytes, vertexCount, indexCount, textureId);
        }
        if (op === Op.DrawInstances) {
          const packed = iarg(c);
          const packedInstances = iarg(d);
          if (packed < 1 || packedInstances < 1048576) {
            fail("实例化三角形参数不合法");
          }
          const vertexCount = packed % 1048576;
          const indexCount = Math.floor(packed / 1048576);
          const instanceCount = Math.floor(packedInstances / 1048576);
          const textureId = packedInstances % 1048576;
          if (
            vertexCount < 1 || indexCount < 3 || indexCount % 3 !== 0
            || instanceCount < 1 || instanceCount > 1048576 || textureId < 0 || textureId >= 1048576
          ) {
            fail("实例化三角形参数不合法");
          }
          const raw = takeFontBytes();
          const vertexBytesLength = vertexCount * 24;
          const indexBytesLength = indexCount * 4;
          const instanceBytesLength = instanceCount * 24;
          if (raw?.byteLength !== vertexBytesLength + indexBytesLength + instanceBytesLength) {
            fail("实例化三角形缓冲长度不匹配");
          }
          const vertexBytes = raw.subarray(0, vertexBytesLength);
          const indexBytes = raw.subarray(vertexBytesLength, vertexBytesLength + indexBytesLength);
          const instanceBytes = raw.subarray(vertexBytesLength + indexBytesLength);
          return drawZgp2Triangles(
            vertexBytes,
            indexBytes,
            vertexCount,
            indexCount,
            textureId,
            instanceBytes,
            instanceCount,
          );
        }
        if (op === Op.SamplePixel) {
          return sampleZgp2Pixel(iarg(a), iarg(b));
        }
        if (op === Op.Viewport) {
          viewportX = f64(a);
          viewportY = f64(b);
          viewportW = f64(c);
          viewportH = f64(d);
          return 0;
        }
        if (op === Op.Vertex) {
          pushVertex(f64(a), f64(b), f64(c));
          return 0;
        }
        if (op === Op.TexCoord) {
          u = f64(a);
          v = f64(b);
          return 0;
        }
        if (op === Op.Normal) {
          nx = f64(a);
          ny = f64(b);
          nz = f64(c);
          return 0;
        }
        if (op === Op.Begin) {
          primitive = iarg(a);
          batch = [];
          return 0;
        }
        if (op === Op.End) {
          const source = batch;
          batch = [];
          await paint(source, primitive);
          return 0;
        }
        if (op === Op.MatrixMode) {
          matrixMode = iarg(a) === 1 ? 1 : 0;
          return 0;
        }
        if (op === Op.LoadIdentity) {
          replaceTop(identity());
          return 0;
        }
        if (op === Op.PushMatrix) {
          if (currentStack().length >= 32) {
            fail("矩阵栈已满");
          }
          currentStack().push(top().slice());
          return 0;
        }
        if (op === Op.PopMatrix) {
          if (currentStack().length < 2) {
            fail("矩阵栈不能再弹出");
          }
          currentStack().pop();
          return 0;
        }
        if (op === Op.Translate) {
          const m = identity();
          m[12] = f64(a);
          m[13] = f64(b);
          m[14] = f64(c);
          replaceTop(multiply(top(), m));
          return 0;
        }
        if (op === Op.Rotate) {
          const axisX = f64(b);
          const axisY = f64(c);
          const axisZ = f64(d);
          const length = Math.hypot(axisX, axisY, axisZ);
          if (length === 0) {
            return 0;
          }
          const angle = f64(a) * Math.PI / 180;
          const cosine = Math.cos(angle);
          const sine = Math.sin(angle);
          const turn = 1 - cosine;
          const ux = axisX / length;
          const uy = axisY / length;
          const uz = axisZ / length;
          const m = identity();
          m[0] = turn * ux * ux + cosine;
          m[1] = turn * ux * uy + sine * uz;
          m[2] = turn * ux * uz - sine * uy;
          m[4] = turn * ux * uy - sine * uz;
          m[5] = turn * uy * uy + cosine;
          m[6] = turn * uy * uz + sine * ux;
          m[8] = turn * ux * uz + sine * uy;
          m[9] = turn * uy * uz - sine * ux;
          m[10] = turn * uz * uz + cosine;
          replaceTop(multiply(top(), m));
          return 0;
        }
        if (op === Op.Scale) {
          const m = identity();
          m[0] = f64(a);
          m[5] = f64(b);
          m[10] = f64(c);
          replaceTop(multiply(top(), m));
          return 0;
        }
        if (op === Op.Ortho) {
          const left = f64(a);
          const right = f64(b);
          const bottom = f64(c);
          const topEdge = f64(d);
          if (right === left || topEdge === bottom || far === near) {
            fail("投影的两边重合");
          }
          const m = identity();
          m[0] = 2 / (right - left);
          m[5] = 2 / (topEdge - bottom);
          m[10] = -2 / (far - near);
          m[12] = -(right + left) / (right - left);
          m[13] = -(topEdge + bottom) / (topEdge - bottom);
          m[14] = -(far + near) / (far - near);
          replaceTop(multiply(top(), m));
          return 0;
        }
        if (op === Op.OrthoDepth) {
          near = f64(a);
          far = f64(b);
          return 0;
        }
        if (op === Op.Frustum) {
          const left = f64(a);
          const right = f64(b);
          const bottom = f64(c);
          const topEdge = f64(d);
          if (near <= 0 || far <= 0 || right === left || topEdge === bottom || far === near) {
            fail("视锥的近远或左右不成立");
          }
          const m = identity();
          m[0] = (2 * near) / (right - left);
          m[5] = (2 * near) / (topEdge - bottom);
          m[8] = (right + left) / (right - left);
          m[9] = (topEdge + bottom) / (topEdge - bottom);
          m[10] = -(far + near) / (far - near);
          m[11] = -1;
          m[14] = -(2 * far * near) / (far - near);
          m[15] = 0;
          replaceTop(multiply(top(), m));
          return 0;
        }
        if (op === Op.FrustumDepth) {
          near = f64(a);
          far = f64(b);
          return 0;
        }
        if (op === Op.GenTexture) {
          const id = nextTexture;
          const rgba = new Uint8Array([255, 255, 255, 255]);
          registerTexture(id, 1, 1, rgba);
          return id;
        }
        if (op === Op.BindTexture) {
          boundTexture = iarg(a);
          uploadBound();
          return 0;
        }
        if (op === Op.TexImage) {
          const w = iarg(a);
          const h = iarg(b);
          const address = iarg(c);
          if (boundTexture < 1) {
            fail("还没有绑定纹理");
          }
          if (w < 1 || h < 1) {
            fail("纹理边长小于 1");
          }
          const rgba = readBytes(address, w * h * 4);
          registerTexture(boundTexture, w, h, rgba);
          uploadBound();
          return 0;
        }
        if (op === Op.DrawArrays) {
          const mode = iarg(a);
          const first = iarg(b);
          const count = iarg(c);
          if (first < 0 || count < 0) {
            fail("DrawArrays 的起点或个数小于 0");
          }
          const start = first * floatsPerVertex;
          const end = start + count * floatsPerVertex;
          if (end > batch.length) {
            fail("DrawArrays 超出已提交的顶点");
          }
          await paint(batch.slice(start, end), mode);
          return 0;
        }
        if (op === Op.BlendFunc) {
          blendFactor(iarg(a));
          blendFactor(iarg(b));
          blendSrc = iarg(a);
          blendDst = iarg(b);
          pipeline = null;
          return 0;
        }
        if (op === Op.DepthFunc) {
          const func = iarg(a);
          if (func < 0 || func > 7) {
            fail("没有这种深度比较");
          }
          depthFunc = func;
          pipeline = null;
          return 0;
        }
        if (op === Op.CullFace) {
          const face = iarg(a);
          if (face < 0 || face > 2) {
            fail("没有这种剔除面");
          }
          cullFace = face;
          pipeline = null;
          return 0;
        }
        if (op === Op.FrontFace) {
          const order = iarg(a);
          if (order !== 0 && order !== 1) {
            fail("没有这种绕序");
          }
          frontCw = order === 1;
          pipeline = null;
          return 0;
        }
        fail("没有这种加速操作");
      }

      /** OffscreenCanvas 的 getContext 返回联合类型。WebGPU 上下文才有 configure。 */
      function isGpuCanvas(context: RenderingContext | OffscreenRenderingContext): context is GPUCanvasContext {
        return "configure" in context && "getCurrentTexture" in context;
      }

      /**
       * 还有没交出去的绘制、损伤或分辨率。
       * 空 present 看到它就得走原来的提交，不能拿上一帧充数。
       */
      export function gpuNeedsSubmit(): boolean {
        if (softwareActive()) {
          return SoftwareRoot.Hardware.Gpu.gpuNeedsSubmit();
        }
        return sizeEpoch !== publishedSizeEpoch
          || drawn
          || inkAny
          || screenPasses.length > 0
          || screenUsed > 0
          || screenDepthPending
          || viewBands.length > 0;
      }

      /** 这一帧的像素已经交过。尺寸变化从此算进已呈现。 */
      export function noteGpuPublished(): void {
        if (softwareActive()) {
          SoftwareRoot.Hardware.Gpu.noteGpuPublished();
          return;
        }
        publishedSizeEpoch = sizeEpoch;
      }

      /** 已经向 GPU 提交的次数。 */
      export function gpuSubmitCount(): number {
        if (softwareActive()) {
          return SoftwareRoot.Hardware.Gpu.gpuSubmitCount();
        }
        return gpuSubmits;
      }

      /** 最近一次位图相对整帧的左上角。整幅时是 0,0。 */
      export function viewOrigin(): { readonly x: number; readonly y: number } {
        if (softwareActive()) {
          return SoftwareRoot.Hardware.Gpu.viewOrigin();
        }
        return { x: postedX, y: postedY };
      }

      /**
       * 取走这一帧的横带。颜色目标的横带已经算进脏矩形，这里通常是空的。
       */
      export function takeViewBands(): readonly number[] {
        if (softwareActive()) {
          return SoftwareRoot.Hardware.Gpu.takeViewBands();
        }
        const copy = viewBands.slice();
        viewBands.length = 0;
        return copy;
      }

      /* ------------------------------------------------------------------ */
      /* ZGP2 通用计算：真实 WebGPU compute shader                            */
      /* ------------------------------------------------------------------ */

      type WebGpuComputeTimings = ProtocolHostTypes.Hardware.Gpu.GpuComputeTimings;
      type WebGpuComputeResult = ProtocolHostTypes.Hardware.Gpu.GpuComputeResult;
      type WebGpuReduceResult = ProtocolHostTypes.Hardware.Gpu.GpuReduceResult;
      const ComputeWorkItemsMax = 4194304;

      let computeDevice: GPUDevice | null = null;
      let computeDevicePending: Promise<GPUDevice | null> | null = null;
      let computeTimestampSupport = false;
      let computeDispatchPipeline: GPUComputePipeline | null = null;
      let computeReducePipeline: GPUComputePipeline | null = null;
      let computeFence = 0n;
      let computeDeviceCreateCount = 0;
      let computeDeviceLostCount = 0;
      let computeDeviceLostPromiseCount = 0;
      let lastComputeDeviceLoss: { readonly reason: string; readonly message: string } | null = null;

      /** 没有 navigator.gpu 时返回 null，由调用方走 ZGP2 参考设备；不阻塞输入和启动。 */
      async function ensureComputeDevice(): Promise<GPUDevice | null> {
        if (computeDevice !== null) {
          return computeDevice;
        }
        if (computeDevicePending !== null) {
          return computeDevicePending;
        }
        const hostGpu = (globalThis as { readonly navigator?: { readonly gpu?: unknown } }).navigator?.gpu;
        if (typeof hostGpu !== "object" || hostGpu === null) {
          return null;
        }
        const gpu = hostGpu as GPU;
        computeDevicePending = (async (): Promise<GPUDevice | null> => {
          let adapter: GPUAdapter | null = null;
          try {
            adapter = await gpu.requestAdapter();
          } catch {
            return null;
          }
          if (adapter === null) {
            return null;
          }
          let created: GPUDevice | null = null;
          if (adapter.features.has("timestamp-query")) {
            try {
              created = await adapter.requestDevice({ requiredFeatures: ["timestamp-query"] });
            } catch {
              created = null;
            }
          }
          if (created === null) {
            try {
              created = await adapter.requestDevice();
            } catch {
              return null;
            }
          }
          computeTimestampSupport = created.features.has("timestamp-query");
          computeDispatchPipeline = null;
          computeReducePipeline = null;
          computeDevice = created;
          computeDeviceCreateCount += 1;
          void created.lost.then((info): void => {
            computeDeviceLostPromiseCount += 1;
            if (computeDevice === created) {
              computeDeviceLostCount += 1;
              lastComputeDeviceLoss = {
                reason: info.reason,
                message: info.message,
              };
              computeDevice = null;
              computeDispatchPipeline = null;
              computeReducePipeline = null;
              computeTimestampSupport = false;
            }
          });
          return created;
        })();
        try {
          return await computeDevicePending;
        } finally {
          computeDevicePending = null;
        }
      }

      function computePipelineFor(active: GPUDevice, kind: "dispatch" | "reduce"): GPUComputePipeline {
        if (kind === "dispatch") {
          computeDispatchPipeline ??= active.createComputePipeline({
            layout: "auto",
            compute: {
              module: active.createShaderModule({ code: computeDispatchShader }),
              entryPoint: "main",
            },
          });
          return computeDispatchPipeline;
        }
        computeReducePipeline ??= active.createComputePipeline({
          layout: "auto",
          compute: {
            module: active.createShaderModule({ code: computeReduceShader }),
            entryPoint: "main",
          },
        });
        return computeReducePipeline;
      }

      interface ComputeTimestampResources {
        readonly querySet: GPUQuerySet;
        readonly queryBuffer: GPUBuffer;
        readonly readback: GPUBuffer;
      }

      function allocateComputeTimestamps(active: GPUDevice): ComputeTimestampResources | null {
        if (!computeTimestampSupport) {
          return null;
        }
        return {
          querySet: active.createQuerySet({ type: "timestamp", count: 2 }),
          queryBuffer: active.createBuffer({
            size: 16,
            usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
          }),
          readback: active.createBuffer({
            size: 16,
            usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
          }),
        };
      }

      function destroyComputeTimestamps(resources: ComputeTimestampResources | null): void {
        if (resources === null) {
          return;
        }
        resources.querySet.destroy();
        resources.queryBuffer.destroy();
        resources.readback.destroy();
      }

      function computeTimings(
        started: number,
        uploadMs: number,
        submitMs: number,
        waitMs: number,
        downloadMs: number,
        cleanupMs: number,
        computeNs: bigint,
      ): WebGpuComputeTimings {
        return {
          uploadMs,
          submitMs,
          waitMs,
          downloadMs,
          cleanupMs,
          totalMs: performance.now() - started,
          computeNs,
        };
      }

      async function readComputeStampNanoseconds(resources: ComputeTimestampResources | null): Promise<bigint> {
        if (resources === null) {
          return 0n;
        }
        try {
          await resources.readback.mapAsync(GPUMapMode.READ);
          const view = new BigUint64Array(resources.readback.getMappedRange());
          const begin = view[0] ?? 0n;
          const end = view[1] ?? 0n;
          resources.readback.unmap();
          return end >= begin ? end - begin : 0n;
        } catch {
          return 0n;
        }
      }

      async function computeDispatchSliced(
        active: GPUDevice,
        left: Uint32Array,
        right: Uint32Array,
        op: number,
        count: number,
        maxBindingBytes: number,
      ): Promise<WebGpuComputeResult> {
        const chunkElements = Math.max(1, Math.floor(maxBindingBytes / 4));
        const bufferBytes = Math.min(count, chunkElements) * 4;
        const started = performance.now();
        let uploadMs = 0;
        let submitMs = 0;
        let waitMs = 0;
        let downloadMs = 0;
        let cleanupMs = 0;
        let computeNs = 0n;
        const values = new Uint32Array(count);
        const valuesBytes = new Uint8Array(values.buffer);
        const leftBytes = new Uint8Array(left.buffer, left.byteOffset, count * 4);
        const rightBytes = new Uint8Array(right.buffer, right.byteOffset, count * 4);
        let leftBuffer: GPUBuffer | null = null;
        let rightBuffer: GPUBuffer | null = null;
        let outBuffer: GPUBuffer | null = null;
        let paramBuffer: GPUBuffer | null = null;
        let readback: GPUBuffer | null = null;
        let timestamps: ComputeTimestampResources | null = null;
        try {
          const uploadStarted = performance.now();
          leftBuffer = active.createBuffer({
            size: bufferBytes,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
          });
          rightBuffer = active.createBuffer({
            size: bufferBytes,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
          });
          outBuffer = active.createBuffer({
            size: bufferBytes,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
          });
          paramBuffer = active.createBuffer({
            size: 8,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
          });
          readback = active.createBuffer({
            size: bufferBytes,
            usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
          });
          timestamps = allocateComputeTimestamps(active);
          uploadMs += performance.now() - uploadStarted;
          const pipeline = computePipelineFor(active, "dispatch");
          const bindGroup = active.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: { buffer: leftBuffer } },
              { binding: 1, resource: { buffer: rightBuffer } },
              { binding: 2, resource: { buffer: outBuffer } },
              { binding: 3, resource: { buffer: paramBuffer } },
            ],
          });
          for (let offset = 0; offset < count; offset += chunkElements) {
            const n = Math.min(chunkElements, count - offset);
            const bytes = n * 4;
            const chunkUploadStarted = performance.now();
            active.queue.writeBuffer(leftBuffer, 0, leftBytes.subarray(offset * 4, offset * 4 + bytes));
            active.queue.writeBuffer(rightBuffer, 0, rightBytes.subarray(offset * 4, offset * 4 + bytes));
            active.queue.writeBuffer(paramBuffer, 0, new Uint32Array([n, op]));
            uploadMs += performance.now() - chunkUploadStarted;
            const chunkSubmitStarted = performance.now();
            const encoder = active.createCommandEncoder();
            const pass = encoder.beginComputePass(
              timestamps === null
                ? undefined
                : {
                  timestampWrites: {
                    querySet: timestamps.querySet,
                    beginningOfPassWriteIndex: 0,
                    endOfPassWriteIndex: 1,
                  },
                },
            );
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, bindGroup);
            pass.dispatchWorkgroups(Math.ceil(n / 64));
            pass.end();
            if (timestamps !== null) {
              encoder.resolveQuerySet(timestamps.querySet, 0, 2, timestamps.queryBuffer, 0);
              encoder.copyBufferToBuffer(timestamps.queryBuffer, 0, timestamps.readback, 0, 16);
            }
            encoder.copyBufferToBuffer(outBuffer, 0, readback, 0, bytes);
            active.queue.submit([encoder.finish()]);
            submitMs += performance.now() - chunkSubmitStarted;
            const chunkWaitStarted = performance.now();
            await active.queue.onSubmittedWorkDone();
            waitMs += performance.now() - chunkWaitStarted;
            const chunkDownloadStarted = performance.now();
            computeNs += await readComputeStampNanoseconds(timestamps);
            await readback.mapAsync(GPUMapMode.READ);
            const mapped = new Uint8Array(readback.getMappedRange());
            valuesBytes.set(mapped.subarray(0, bytes), offset * 4);
            readback.unmap();
            downloadMs += performance.now() - chunkDownloadStarted;
          }
          const cleanupStarted = performance.now();
          leftBuffer.destroy();
          rightBuffer.destroy();
          outBuffer.destroy();
          paramBuffer.destroy();
          readback.destroy();
          destroyComputeTimestamps(timestamps);
          leftBuffer = null;
          rightBuffer = null;
          outBuffer = null;
          paramBuffer = null;
          readback = null;
          timestamps = null;
          cleanupMs = performance.now() - cleanupStarted;
          computeFence += 1n;
          return {
            values,
            fence: computeFence,
            timings: computeTimings(started, uploadMs, submitMs, waitMs, downloadMs, cleanupMs, computeNs),
          };
        } catch (error: unknown) {
          leftBuffer?.destroy();
          rightBuffer?.destroy();
          outBuffer?.destroy();
          paramBuffer?.destroy();
          readback?.destroy();
          destroyComputeTimestamps(timestamps);
          throw error;
        }
      }

      async function computeReduceSliced(
        active: GPUDevice,
        values: Uint32Array,
        op: number,
        count: number,
        maxBindingBytes: number,
      ): Promise<WebGpuReduceResult> {
        const chunkElements = Math.max(1, Math.floor(maxBindingBytes / 4));
        const bufferBytes = Math.min(count, chunkElements) * 4;
        const identity = op === 1 ? 0xffffffff : 0;
        let accumulator = identity;
        const started = performance.now();
        let uploadMs = 0;
        let submitMs = 0;
        let waitMs = 0;
        let downloadMs = 0;
        let cleanupMs = 0;
        let computeNs = 0n;
        const inputBytes = new Uint8Array(values.buffer, values.byteOffset, count * 4);
        let inputBuffer: GPUBuffer | null = null;
        let resultBuffer: GPUBuffer | null = null;
        let paramBuffer: GPUBuffer | null = null;
        let readback: GPUBuffer | null = null;
        let timestamps: ComputeTimestampResources | null = null;
        try {
          const uploadStarted = performance.now();
          inputBuffer = active.createBuffer({
            size: bufferBytes,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
          });
          resultBuffer = active.createBuffer({
            size: 4,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
          });
          paramBuffer = active.createBuffer({
            size: 8,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
          });
          readback = active.createBuffer({
            size: 4,
            usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
          });
          timestamps = allocateComputeTimestamps(active);
          uploadMs += performance.now() - uploadStarted;
          const pipeline = computePipelineFor(active, "reduce");
          const bindGroup = active.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: { buffer: inputBuffer } },
              { binding: 1, resource: { buffer: resultBuffer } },
              { binding: 2, resource: { buffer: paramBuffer } },
            ],
          });
          for (let offset = 0; offset < count; offset += chunkElements) {
            const n = Math.min(chunkElements, count - offset);
            const bytes = n * 4;
            const chunkUploadStarted = performance.now();
            active.queue.writeBuffer(inputBuffer, 0, inputBytes.subarray(offset * 4, offset * 4 + bytes));
            active.queue.writeBuffer(resultBuffer, 0, new Uint32Array([identity]));
            active.queue.writeBuffer(paramBuffer, 0, new Uint32Array([n, op]));
            uploadMs += performance.now() - chunkUploadStarted;
            const chunkSubmitStarted = performance.now();
            const encoder = active.createCommandEncoder();
            const pass = encoder.beginComputePass(
              timestamps === null
                ? undefined
                : {
                  timestampWrites: {
                    querySet: timestamps.querySet,
                    beginningOfPassWriteIndex: 0,
                    endOfPassWriteIndex: 1,
                  },
                },
            );
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, bindGroup);
            pass.dispatchWorkgroups(Math.ceil(n / 64));
            pass.end();
            if (timestamps !== null) {
              encoder.resolveQuerySet(timestamps.querySet, 0, 2, timestamps.queryBuffer, 0);
              encoder.copyBufferToBuffer(timestamps.queryBuffer, 0, timestamps.readback, 0, 16);
            }
            encoder.copyBufferToBuffer(resultBuffer, 0, readback, 0, 4);
            active.queue.submit([encoder.finish()]);
            submitMs += performance.now() - chunkSubmitStarted;
            const chunkWaitStarted = performance.now();
            await active.queue.onSubmittedWorkDone();
            waitMs += performance.now() - chunkWaitStarted;
            const chunkDownloadStarted = performance.now();
            computeNs += await readComputeStampNanoseconds(timestamps);
            await readback.mapAsync(GPUMapMode.READ);
            const partial = (new Uint32Array(readback.getMappedRange())[0] ?? 0) >>> 0;
            readback.unmap();
            if (op === 0) {
              accumulator = (accumulator + partial) >>> 0;
            } else if (op === 1) {
              accumulator = Math.min(accumulator, partial);
            } else if (op === 2) {
              accumulator = Math.max(accumulator, partial);
            } else {
              accumulator = (accumulator ^ partial) >>> 0;
            }
            downloadMs += performance.now() - chunkDownloadStarted;
          }
          const cleanupStarted = performance.now();
          inputBuffer.destroy();
          resultBuffer.destroy();
          paramBuffer.destroy();
          readback.destroy();
          destroyComputeTimestamps(timestamps);
          inputBuffer = null;
          resultBuffer = null;
          paramBuffer = null;
          readback = null;
          timestamps = null;
          cleanupMs = performance.now() - cleanupStarted;
          computeFence += 1n;
          return {
            value: accumulator,
            fence: computeFence,
            timings: computeTimings(started, uploadMs, submitMs, waitMs, downloadMs, cleanupMs, computeNs),
          };
        } catch (error: unknown) {
          inputBuffer?.destroy();
          resultBuffer?.destroy();
          paramBuffer?.destroy();
          readback?.destroy();
          destroyComputeTimestamps(timestamps);
          throw error;
        }
      }

      /**
       * 用真实 WebGPU compute shader 执行 ZGP2 dispatch。
       * 无 WebGPU 设备时返回 null，不伪造硬件计时。
       */
      export async function computeDispatch(
        left: Uint32Array,
        right: Uint32Array,
        op: number,
      ): Promise<WebGpuComputeResult | null> {
        if (left.length < 1 || left.length !== right.length) {
          fail("dispatch 输入长度必须相等且为正");
        }
        if (left.length > ComputeWorkItemsMax) {
          fail("dispatch 工作项超过上限");
        }
        if (!Number.isInteger(op) || op < 0 || op > 3) {
          fail("dispatch 操作码不在 0 到 3");
        }
        if (softwareActive()) {
          return null;
        }
        const active = await ensureComputeDevice();
        if (active === null) {
          return null;
        }
        const count = left.length;
        const byteLength = count * 4;
        const computeLimits = effectiveDeviceLimits(active);
        const maxBindingBytes = Math.max(4, Math.min(computeLimits.maxBufferSize, computeLimits.maxStorageBufferBindingSize));
        if (byteLength > maxBindingBytes) {
          return computeDispatchSliced(active, left, right, op, count, maxBindingBytes);
        }
        const started = performance.now();
        let uploadMs = 0;
        let submitMs = 0;
        let waitMs = 0;
        let downloadMs = 0;
        let cleanupMs = 0;
        const leftBytes = new Uint8Array(left.buffer, left.byteOffset, byteLength);
        const rightBytes = new Uint8Array(right.buffer, right.byteOffset, byteLength);
        let leftBuffer: GPUBuffer | null = null;
        let rightBuffer: GPUBuffer | null = null;
        let outBuffer: GPUBuffer | null = null;
        let paramBuffer: GPUBuffer | null = null;
        let readback: GPUBuffer | null = null;
        let timestamps: ComputeTimestampResources | null = null;
        try {
          const uploadStarted = performance.now();
          leftBuffer = active.createBuffer({
            size: byteLength,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
          });
          rightBuffer = active.createBuffer({
            size: byteLength,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
          });
          outBuffer = active.createBuffer({
            size: byteLength,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
          });
          paramBuffer = active.createBuffer({
            size: 8,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
          });
          readback = active.createBuffer({
            size: byteLength,
            usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
          });
          timestamps = allocateComputeTimestamps(active);
          active.queue.writeBuffer(leftBuffer, 0, leftBytes);
          active.queue.writeBuffer(rightBuffer, 0, rightBytes);
          active.queue.writeBuffer(paramBuffer, 0, new Uint32Array([count, op]));
          uploadMs = performance.now() - uploadStarted;
          const pipeline = computePipelineFor(active, "dispatch");
          const bindGroup = active.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: { buffer: leftBuffer } },
              { binding: 1, resource: { buffer: rightBuffer } },
              { binding: 2, resource: { buffer: outBuffer } },
              { binding: 3, resource: { buffer: paramBuffer } },
            ],
          });
          const submitStarted = performance.now();
          const encoder = active.createCommandEncoder();
          const pass = encoder.beginComputePass(
            timestamps === null
              ? undefined
              : {
                timestampWrites: {
                  querySet: timestamps.querySet,
                  beginningOfPassWriteIndex: 0,
                  endOfPassWriteIndex: 1,
                },
              },
          );
          pass.setPipeline(pipeline);
          pass.setBindGroup(0, bindGroup);
          pass.dispatchWorkgroups(Math.ceil(count / 64));
          pass.end();
          if (timestamps !== null) {
            encoder.resolveQuerySet(timestamps.querySet, 0, 2, timestamps.queryBuffer, 0);
            encoder.copyBufferToBuffer(timestamps.queryBuffer, 0, timestamps.readback, 0, 16);
          }
          encoder.copyBufferToBuffer(outBuffer, 0, readback, 0, byteLength);
          active.queue.submit([encoder.finish()]);
          submitMs = performance.now() - submitStarted;
          const waitStarted = performance.now();
          await active.queue.onSubmittedWorkDone();
          waitMs = performance.now() - waitStarted;
          const downloadStarted = performance.now();
          const computeNs = await readComputeStampNanoseconds(timestamps);
          await readback.mapAsync(GPUMapMode.READ);
          const mapped = new Uint8Array(readback.getMappedRange());
          const values = new Uint32Array(count);
          new Uint8Array(values.buffer).set(mapped.subarray(0, byteLength));
          readback.unmap();
          downloadMs = performance.now() - downloadStarted;
          const cleanupStarted = performance.now();
          leftBuffer.destroy();
          rightBuffer.destroy();
          outBuffer.destroy();
          paramBuffer.destroy();
          readback.destroy();
          destroyComputeTimestamps(timestamps);
          leftBuffer = null;
          rightBuffer = null;
          outBuffer = null;
          paramBuffer = null;
          readback = null;
          timestamps = null;
          cleanupMs = performance.now() - cleanupStarted;
          computeFence += 1n;
          return {
            values,
            fence: computeFence,
            timings: computeTimings(started, uploadMs, submitMs, waitMs, downloadMs, cleanupMs, computeNs),
          };
        } catch (error: unknown) {
          leftBuffer?.destroy();
          rightBuffer?.destroy();
          outBuffer?.destroy();
          paramBuffer?.destroy();
          readback?.destroy();
          destroyComputeTimestamps(timestamps);
          throw error;
        }
      }

      /**
       * 用真实 WebGPU compute shader 执行 ZGP2 reduce。原子归约结果写到单个 u32。
       * 无 WebGPU 设备时返回 null。
       */
      export async function computeReduce(values: Uint32Array, op: number): Promise<WebGpuReduceResult | null> {
        if (values.length < 1) {
          fail("reduce 输入不能为空");
        }
        if (values.length > ComputeWorkItemsMax) {
          fail("reduce 工作项超过上限");
        }
        if (!Number.isInteger(op) || op < 0 || op > 3) {
          fail("reduce 操作码不在 0 到 3");
        }
        if (softwareActive()) {
          return null;
        }
        const active = await ensureComputeDevice();
        if (active === null) {
          return null;
        }
        const count = values.length;
        const byteLength = count * 4;
        const computeLimits = effectiveDeviceLimits(active);
        const maxBindingBytes = Math.max(4, Math.min(computeLimits.maxBufferSize, computeLimits.maxStorageBufferBindingSize));
        if (byteLength > maxBindingBytes) {
          return computeReduceSliced(active, values, op, count, maxBindingBytes);
        }
        const identity = op === 1 ? 0xffffffff : 0;
        const started = performance.now();
        let uploadMs = 0;
        let submitMs = 0;
        let waitMs = 0;
        let downloadMs = 0;
        let cleanupMs = 0;
        const inputBytes = new Uint8Array(values.buffer, values.byteOffset, byteLength);
        let inputBuffer: GPUBuffer | null = null;
        let resultBuffer: GPUBuffer | null = null;
        let paramBuffer: GPUBuffer | null = null;
        let readback: GPUBuffer | null = null;
        let timestamps: ComputeTimestampResources | null = null;
        try {
          const uploadStarted = performance.now();
          inputBuffer = active.createBuffer({
            size: byteLength,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
          });
          resultBuffer = active.createBuffer({
            size: 4,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
          });
          paramBuffer = active.createBuffer({
            size: 8,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
          });
          readback = active.createBuffer({
            size: 4,
            usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
          });
          timestamps = allocateComputeTimestamps(active);
          active.queue.writeBuffer(inputBuffer, 0, inputBytes);
          active.queue.writeBuffer(resultBuffer, 0, new Uint32Array([identity]));
          active.queue.writeBuffer(paramBuffer, 0, new Uint32Array([count, op]));
          uploadMs = performance.now() - uploadStarted;
          const pipeline = computePipelineFor(active, "reduce");
          const bindGroup = active.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: { buffer: inputBuffer } },
              { binding: 1, resource: { buffer: resultBuffer } },
              { binding: 2, resource: { buffer: paramBuffer } },
            ],
          });
          const submitStarted = performance.now();
          const encoder = active.createCommandEncoder();
          const pass = encoder.beginComputePass(
            timestamps === null
              ? undefined
              : {
                timestampWrites: {
                  querySet: timestamps.querySet,
                  beginningOfPassWriteIndex: 0,
                  endOfPassWriteIndex: 1,
                },
              },
          );
          pass.setPipeline(pipeline);
          pass.setBindGroup(0, bindGroup);
          pass.dispatchWorkgroups(Math.ceil(count / 64));
          pass.end();
          if (timestamps !== null) {
            encoder.resolveQuerySet(timestamps.querySet, 0, 2, timestamps.queryBuffer, 0);
            encoder.copyBufferToBuffer(timestamps.queryBuffer, 0, timestamps.readback, 0, 16);
          }
          encoder.copyBufferToBuffer(resultBuffer, 0, readback, 0, 4);
          active.queue.submit([encoder.finish()]);
          submitMs = performance.now() - submitStarted;
          const waitStarted = performance.now();
          await active.queue.onSubmittedWorkDone();
          waitMs = performance.now() - waitStarted;
          const downloadStarted = performance.now();
          const computeNs = await readComputeStampNanoseconds(timestamps);
          await readback.mapAsync(GPUMapMode.READ);
          const value = (new Uint32Array(readback.getMappedRange())[0] ?? 0) >>> 0;
          readback.unmap();
          downloadMs = performance.now() - downloadStarted;
          const cleanupStarted = performance.now();
          inputBuffer.destroy();
          resultBuffer.destroy();
          paramBuffer.destroy();
          readback.destroy();
          destroyComputeTimestamps(timestamps);
          inputBuffer = null;
          resultBuffer = null;
          paramBuffer = null;
          readback = null;
          timestamps = null;
          cleanupMs = performance.now() - cleanupStarted;
          computeFence += 1n;
          return {
            value,
            fence: computeFence,
            timings: computeTimings(started, uploadMs, submitMs, waitMs, downloadMs, cleanupMs, computeNs),
          };
        } catch (error: unknown) {
          inputBuffer?.destroy();
          resultBuffer?.destroy();
          paramBuffer?.destroy();
          readback?.destroy();
          destroyComputeTimestamps(timestamps);
          throw error;
        }
      }

      /**
       * 准备一张刚好盖住这块脏矩形的画布。
       * 浏览器画布的像素格式常常不是 rgba8unorm，所以不用纹理拷贝，改画一个铺满的三角形。
       * 尺寸没变就沿用上一张。位图被拿走之后，下一次 getCurrentTexture 会换新纹理。
       */
      /** 设备代、实际/生效限制、compute 资源代与 fence 的实时快照。 */
      export function accelDeviceSnapshot(): {
        readonly deviceAvailable: boolean;
        readonly deviceGeneration: number;
        readonly deviceCreateCount: number;
        readonly deviceLostCount: number;
        readonly deviceLostPromiseCount: number;
        readonly lastDeviceLoss: { readonly reason: string; readonly message: string } | null;
        readonly limits: {
          readonly maxTextureDimension2D: number;
          readonly maxBufferSize: number;
          readonly maxStorageBufferBindingSize: number;
        } | null;
        readonly effectiveLimits: {
          readonly maxTextureDimension2D: number;
          readonly maxBufferSize: number;
          readonly maxStorageBufferBindingSize: number;
        } | null;
        readonly forcedLimits: DeviceLimitOverride | null;
        readonly computeDeviceAvailable: boolean;
        readonly computeDeviceCreateCount: number;
        readonly computeDeviceLostCount: number;
        readonly computeDeviceLostPromiseCount: number;
        readonly lastComputeDeviceLoss: { readonly reason: string; readonly message: string } | null;
        readonly computeTimestampSupport: boolean;
        readonly computeFence: bigint;
      } {
        if (softwareActive()) {
          return SoftwareRoot.Hardware.Gpu.accelDeviceSnapshot();
        }
        const active = device;
        const forced = deviceLimitOverride === null
          ? null
          : {
            ...(deviceLimitOverride.maxTextureDimension2D === undefined ? {} : { maxTextureDimension2D: deviceLimitOverride.maxTextureDimension2D }),
            ...(deviceLimitOverride.maxBufferSize === undefined ? {} : { maxBufferSize: deviceLimitOverride.maxBufferSize }),
            ...(deviceLimitOverride.maxStorageBufferBindingSize === undefined ? {} : { maxStorageBufferBindingSize: deviceLimitOverride.maxStorageBufferBindingSize }),
          };
        return {
          deviceAvailable: active !== null,
          deviceGeneration: deviceCreateCount,
          deviceCreateCount,
          deviceLostCount,
          deviceLostPromiseCount,
          lastDeviceLoss,
          limits: active === null
            ? null
            : {
              maxTextureDimension2D: active.limits.maxTextureDimension2D,
              maxBufferSize: active.limits.maxBufferSize,
              maxStorageBufferBindingSize: active.limits.maxStorageBufferBindingSize,
            },
          effectiveLimits: active === null ? null : effectiveDeviceLimits(active),
          forcedLimits: forced,
          computeDeviceAvailable: computeDevice !== null,
          computeDeviceCreateCount,
          computeDeviceLostCount,
          computeDeviceLostPromiseCount,
          lastComputeDeviceLoss,
          computeTimestampSupport,
          computeFence,
        };
      }

      /** 验收/停机：销毁当前绘制与计算设备，等待真实 device.lost 承诺。 */
      export async function destroyDevices(): Promise<{
        readonly drawLost: { readonly reason: string; readonly message: string } | null;
        readonly computeLost: { readonly reason: string; readonly message: string } | null;
      }> {
        if (softwareActive()) {
          return SoftwareRoot.Hardware.Gpu.destroyDevices();
        }
        const drawDevice = device;
        let drawLost: Promise<{ readonly reason: string; readonly message: string } | null> = Promise.resolve(null);
        if (drawDevice !== null) {
          handleDeviceLost(drawDevice, { reason: "destroyed", message: "destroyed by acceptance harness" });
          drawDevice.destroy();
          drawLost = drawDevice.lost.then(
            (info): { readonly reason: string; readonly message: string } => ({
              reason: info.reason,
              message: info.message,
            }),
            (): null => null,
          );
        }
        const compute = computeDevice;
        let computeLost: Promise<{ readonly reason: string; readonly message: string } | null> = Promise.resolve(null);
        if (compute !== null) {
          computeDevice = null;
          computeDispatchPipeline = null;
          computeReducePipeline = null;
          computeTimestampSupport = false;
          computeDeviceLostCount += 1;
          lastComputeDeviceLoss = { reason: "destroyed", message: "destroyed by acceptance harness" };
          compute.destroy();
          computeLost = compute.lost.then(
            (info): { readonly reason: string; readonly message: string } => ({
              reason: info.reason,
              message: info.message,
            }),
            (): null => null,
          );
        }
        const [draw, computed] = await Promise.all([drawLost, computeLost]);
        return { drawLost: draw, computeLost: computed };
      }

      function ensureView(active: GPUDevice, patchWidth: number, patchHeight: number): OffscreenCanvas {
        const existing = viewCanvas;
        if (
          existing !== null
          && existing.width === patchWidth
          && existing.height === patchHeight
          && viewContext !== null
          && viewPipe !== null
          && viewOriginBuffer !== null
        ) {
          return existing;
        }
        const canvas = new OffscreenCanvas(patchWidth, patchHeight);
        const context = canvas.getContext("webgpu");
        if (context === null || !isGpuCanvas(context)) {
          fail("画面画布没有 WebGPU 上下文");
        }
        const format = navigator.gpu.getPreferredCanvasFormat();
        context.configure({
          device: active,
          format,
          alphaMode: "opaque",
        });
        viewCanvas = canvas;
        viewContext = context;
        /* 统一缓冲的绑定长度必须是 16 的倍数。只要 8 字节时绑定会失败，
           位图做不成，每个键都退回整帧读回。 */
        viewOriginBuffer ??= active.createBuffer({
          size: 16,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
        if (viewPipe === null) {
          const module = active.createShaderModule({ code: viewShader });
          viewPipe = active.createRenderPipeline({
            layout: "auto",
            vertex: { module, entryPoint: "vs" },
            fragment: {
              module,
              entryPoint: "fs",
              targets: [{ format }],
            },
            primitive: { topology: "triangle-list" },
          });
        }
        return canvas;
      }

      /**
       * 把颜色目标里这块矩形提交到画布。
       * 提交之后同一条队列上的后续绘制排在这次拷贝后面。
       * 位图要等这次提交做完再拿走，这里不等。
       */
      function paintView(active: GPUDevice, source: GPUTexture, originX: number, originY: number, patchWidth: number, patchHeight: number): OffscreenCanvas {
        const canvas = ensureView(active, patchWidth, patchHeight);
        const context = viewContext;
        const pipe = viewPipe;
        const originBuffer = viewOriginBuffer;
        if (context === null || pipe === null || originBuffer === null) {
          fail("画面画布还没有建立");
        }
        const packed = new Uint32Array([originX, originY]);
        active.queue.writeBuffer(originBuffer, 0, packed);
        /* 源纹理不变就复用绑定组。每一帧新建一份，会和视图一样越积越慢。 */
        const group = viewGroup ??= active.createBindGroup({
          layout: pipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: colorAttachment(source) },
            { binding: 1, resource: { buffer: originBuffer } },
          ],
        });
        const encoder = active.createCommandEncoder();
        const pass = encoder.beginRenderPass({
          colorAttachments: [{
            /* 位图被拿走后，画布换上一张新纹理。这一张的视图不能留到下一帧。 */
            view: context.getCurrentTexture().createView(),
            loadOp: "clear",
            storeOp: "store",
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
          }],
        });
        pass.setPipeline(pipe);
        pass.setBindGroup(0, group);
        pass.draw(3);
        pass.end();
        active.queue.submit([encoder.finish()]);
        gpuSubmits += 1;
        postedX = originX;
        postedY = originY;
        return canvas;
      }

      /**
       * 把颜色目标里这块矩形画进位图。
       * 先等这一次提交做完，再把画布交出去。位图拿走之后画布是空的，下一帧会再画。
       * 只交改过的那一块。整帧读回会让每个键都等一两百毫秒。
       */
      async function copyColor(active: GPUDevice, source: GPUTexture, originX: number, originY: number, patchWidth: number, patchHeight: number): Promise<ImageBitmap> {
        const canvas = paintView(active, source, originX, originY, patchWidth, patchHeight);
        await active.queue.onSubmittedWorkDone();
        presentSnapshots += 1;
        return canvas.transferToImageBitmap();
      }

      /**
       * 交位图的画布池。一张还在被拿走时，下一帧用另一张。
       * 池里都忙就再加一张。提交进队列后就可以画下一帧，不必等显卡把上一张读完。
       */
      const handCanvases: (OffscreenCanvas | null)[] = [];
      const handContexts: (GPUCanvasContext | null)[] = [];
      const handBusy: boolean[] = [];

      function takeHandCanvas(): number {
        for (let index = 0; index < handBusy.length; index += 1) {
          if (handBusy[index] !== true) {
            handBusy[index] = true;
            return index;
          }
        }
        const index = handCanvases.length;
        handCanvases.push(null);
        handContexts.push(null);
        handBusy.push(true);
        return index;
      }

      function ensureHandCanvas(active: GPUDevice, index: number, patchWidth: number, patchHeight: number): OffscreenCanvas {
        const existing = handCanvases[index];
        const context = handContexts[index];
        /* 下标可能越出数组，existing 和 context 都可能是 undefined。null 与 undefined 都要排除。 */
        if (
          existing !== undefined
          && existing !== null
          && context !== undefined
          && context !== null
          && existing.width === patchWidth
          && existing.height === patchHeight
        ) {
          return existing;
        }
        const canvas = new OffscreenCanvas(patchWidth, patchHeight);
        const created = canvas.getContext("webgpu");
        if (created === null || !isGpuCanvas(created)) {
          fail("画面画布没有 WebGPU 上下文");
        }
        const format = navigator.gpu.getPreferredCanvasFormat();
        created.configure({
          device: active,
          format,
          alphaMode: "opaque",
        });
        handCanvases[index] = canvas;
        handContexts[index] = created;
        viewOriginBuffer ??= active.createBuffer({
          size: 16,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
        if (viewPipe === null) {
          const module = active.createShaderModule({ code: viewShader });
          viewPipe = active.createRenderPipeline({
            layout: "auto",
            vertex: { module, entryPoint: "vs" },
            fragment: {
              module,
              entryPoint: "fs",
              targets: [{ format }],
            },
            primitive: { topology: "triangle-list" },
          });
        }
        return canvas;
      }

      /**
       * 提交这一帧的画面后立刻允许下一条绘制。
       * accepted 在拷贝命令进入队列时完成。picture 等显卡做完再拿走位图。
       * 没有加速绘制时 picture 是空，调用方改走像素副本。
       */
      export function handoffSnapshot(): {
        readonly accepted: Promise<void>;
        readonly picture: Promise<ImageBitmap | null>;
      } {
        if (softwareActive()) {
          return SoftwareRoot.Hardware.Gpu.handoffSnapshot();
        }
        let settled = false;
        let acceptHandoff!: () => void;
        let rejectHandoff!: (error: Error) => void;
        const accepted = new Promise<void>((resolve, reject): void => {
          acceptHandoff = (): void => {
            if (!settled) {
              settled = true;
              resolve();
            }
          };
          rejectHandoff = (error: Error): void => {
            if (!settled) {
              settled = true;
              reject(error);
            }
          };
        });
        const picture = (async (): Promise<ImageBitmap | null> => {
          const index = takeHandCanvas();
          try {
            await flushScreen();
            const active = device;
            const source = color;
            if (!drawn || active === null || source === null) {
              acceptHandoff();
              return null;
            }
            const originX = inkAny ? inkLeft : 0;
            const originY = inkAny ? inkTop : 0;
            const patchWidth = inkAny ? Math.max(1, inkRight - inkLeft) : width;
            const patchHeight = inkAny ? Math.max(1, inkBottom - inkTop) : height;
            inkAny = false;
            const canvas = ensureHandCanvas(active, index, patchWidth, patchHeight);
            const context = handContexts[index];
            const pipe = viewPipe;
            const originBuffer = viewOriginBuffer;
            if (context === undefined || context === null || pipe === null || originBuffer === null) {
              fail("画面画布还没有建立");
            }
            const packed = new Uint32Array([originX, originY]);
            active.queue.writeBuffer(originBuffer, 0, packed);
            const group = viewGroup ??= active.createBindGroup({
              layout: pipe.getBindGroupLayout(0),
              entries: [
                { binding: 0, resource: colorAttachment(source) },
                { binding: 1, resource: { buffer: originBuffer } },
              ],
            });
            const encoder = active.createCommandEncoder();
            const pass = encoder.beginRenderPass({
              colorAttachments: [{
                view: context.getCurrentTexture().createView(),
                loadOp: "clear",
                storeOp: "store",
                clearValue: { r: 0, g: 0, b: 0, a: 1 },
              }],
            });
            pass.setPipeline(pipe);
            pass.setBindGroup(0, group);
            pass.draw(3);
            pass.end();
            active.queue.submit([encoder.finish()]);
            gpuSubmits += 1;
            postedX = originX;
            postedY = originY;
            drawn = false;
            acceptHandoff();
            await active.queue.onSubmittedWorkDone();
            presentSnapshots += 1;
            return canvas.transferToImageBitmap();
          } catch (error: unknown) {
            handCanvases[index] = null;
            handContexts[index] = null;
            viewGroup = null;
            const wrapped = error instanceof Error ? error : new Error("present handoff failed");
            rejectHandoff(wrapped);
            throw wrapped;
          } finally {
            handBusy[index] = false;
          }
        })();
        return { accepted, picture };
      }

      /**
       * 加速器刚画过时，交出一张位图，不再把每个像素读回成整数。
       * 位图只覆盖这一帧改过的矩形，左上角在 viewOrigin。
       * 还没画过就返回空，调用方继续用节点树合成的帧。失败时也返回空，同一幅仍可以走读回。
       */
      export async function snapshot(): Promise<ImageBitmap | null> {
        if (softwareActive()) {
          return SoftwareRoot.Hardware.Gpu.snapshot();
        }
        await flushScreen();
        const active = device;
        const source = color;
        if (!drawn || active === null || source === null) {
          return null;
        }
        const originX = inkAny ? inkLeft : 0;
        const originY = inkAny ? inkTop : 0;
        const patchWidth = inkAny ? Math.max(1, inkRight - inkLeft) : width;
        const patchHeight = inkAny ? Math.max(1, inkBottom - inkTop) : height;
        inkAny = false;
        try {
          const bitmap = await copyColor(active, source, originX, originY, patchWidth, patchHeight);
          drawn = false;
          return bitmap;
        } catch {
          viewCanvas = null;
          viewContext = null;
          viewGroup = null;
          return null;
        }
      }

      async function copyColorTarget(
        frame: Uint32Array,
        frameWidth: number,
        frameHeight: number,
        requireDrawn: boolean,
      ): Promise<boolean> {
        await flushScreen();
        if (requireDrawn && !drawn) {
          return false;
        }
        if (
          device === null
          || color === null
          || readback === null
          || !colorReady
          || width !== frameWidth
          || height !== frameHeight
          || frame.length < frameWidth * frameHeight
        ) {
          return false;
        }
        const bytesPerRow = Math.ceil((frameWidth * 4) / 256) * 256;
        const encoder = device.createCommandEncoder();
        encoder.copyTextureToBuffer(
          { texture: color },
          { buffer: readback, bytesPerRow },
          { width: frameWidth, height: frameHeight },
        );
        device.queue.submit([encoder.finish()]);
        gpuSubmits += 1;
        readbackOps += 1;
        readbackBytes += frameWidth * frameHeight * 4;
        await readback.mapAsync(GPUMapMode.READ);
        const bytes = new Uint8Array(readback.getMappedRange());
        let pixel = 0;
        for (let y = 0; y < frameHeight; y += 1) {
          let offset = y * bytesPerRow;
          const rowEnd = pixel + frameWidth;
          while (pixel < rowEnd) {
            const red = bytes[offset] ?? 0;
            const green = bytes[offset + 1] ?? 0;
            const blue = bytes[offset + 2] ?? 0;
            frame[pixel] = (red << 16) | (green << 8) | blue;
            offset += 4;
            pixel += 1;
          }
        }
        readback.unmap();
        drawn = false;
        inkAny = false;
        return true;
      }

      /**
       * 把最近一次加速绘制读回帧存储。
       * 还没绘制过就什么都不写，节点树合成的像素留在帧里。
       * 自检和启动画面仍走这里。稳态画面用 snapshot，不再整帧读回。
       */
      export async function blit(frame: Uint32Array, frameWidth: number, frameHeight: number): Promise<void> {
        if (softwareActive()) {
          await SoftwareRoot.Hardware.Gpu.blit(frame, frameWidth, frameHeight);
          return;
        }
        await copyColorTarget(frame, frameWidth, frameHeight, true);
      }

      /**
       * 把颜色目标当前内容读回帧存储，不要求这一拍还有新的绘制。
       * 仅在位图交接拿不到画面时兜底，避免回退到启动时留下的旧帧。
       */
      export async function blitCurrent(frame: Uint32Array, frameWidth: number, frameHeight: number): Promise<boolean> {
        if (softwareActive()) {
          return SoftwareRoot.Hardware.Gpu.blitCurrent(frame, frameWidth, frameHeight);
        }
        return copyColorTarget(frame, frameWidth, frameHeight, false);
      }
    }
  }
}
