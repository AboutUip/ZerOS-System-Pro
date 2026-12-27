/**
 * @module ZerOS.Hardware.Nic.NicWire
 * @description ZNC2 线格式、操作编解码与收发队列参考核心
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 按 Documents/Protocol/PhysicalHardware/Nic/ZNC2.md 与 Expansion/Wire.md
 * 实现配置、批次、操作请求/答复的二进制编解码，以及纯内存的队列/流控参考
 * 核心。所有字均为小端 u64；不依赖浏览器、DOM、Node 或宿主网络。
 *
 * 线布局摘要：
 *   配置 = text("ZNC2"), u64 endpoint, u64 generation,
 *          frameBytes, batchBytes, packets, rxQueues, txQueues
 *   批次 = 重复 (u64 size, frame[size])
 *   请求 = u64 op + 该操作的有序输入（tx 的 batch 为 bytes：u64 长度 + 字节）
 *   答复 = u64 status + OK 时的结果字（失败答复只有 status）
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 常量
 *   2. 类型
 *   3. 校验与字节工具
 *   4. 配置编解码
 *   5. 批次编解码
 *   6. 操作请求编解码
 *   7. 结果与答复编解码
 *   8. 收发队列参考核心
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Nic {
      /* ------------------------------------------------------------------ */
      /* 1. 常量                                                             */
      /* ------------------------------------------------------------------ */

      /** 协议标识，ASCII 固定为这四个字节。 */
      export const NicProtocolId = "ZNC2";

      /** NCOperation 编号。未登记编号保留。 */
      export const NicOpLink = 1;
      export const NicOpTx = 2;
      export const NicOpRx = 3;
      export const NicOpStats = 4;
      export const NicOpTxQueue = 5;
      export const NicOpRxQueue = 6;
      export const NicOpStatsQueue = 7;

      /** 外链以太帧头长度：目的 MAC、源 MAC、EtherType。 */
      export const NicFrameHeaderBytes = 14;
      /** 内部链路原始字节帧的最小长度。 */
      export const NicMinFrameBytes = 1;
      /** 外链以太帧的最小长度。 */
      export const NicEthernetMinFrameBytes = NicFrameHeaderBytes;

      /** 配置固定长度：8 + 4 + 6 * 8 = 68 B。 */
      export const NicConfigBytes = 68;
      /** MAC 数值只占低 48 位。 */
      export const NicMacMax = 0xffffffffffffn;
      /** 参考核心每队列默认深度（帧）；这是参考实现选择，不是协议上限。 */
      export const NicDefaultQueueDepth = 256;

      /** 共同 Wire 状态码中 ZNC2 会用到的登记编号。 */
      export const NicWireStatus = {
        Ok: 0,
        Invalid: 1,
        Unsupported: 2,
        Denied: 3,
        Fault: 4,
        Overflow: 5,
        Resource: 6,
        Again: 7,
        Busy: 8,
        Stale: 9,
        NotFound: 10,
        Small: 11,
        Cancelled: 12,
        Timeout: 13,
        Io: 14,
        Lost: 15,
        Closed: 16,
        Exists: 17,
      } as const;

      /* ------------------------------------------------------------------ */
      /* 2. 类型                                                             */
      /* ------------------------------------------------------------------ */

      export type NicU64 = bigint | number;

      export interface NicWireConfig {
        readonly frameBytes: bigint;
        readonly batchBytes: bigint;
        readonly packets: bigint;
        readonly rxQueues: bigint;
        readonly txQueues: bigint;
      }

      export interface NicWireEndpoint extends NicWireConfig {
        readonly endpoint: bigint;
        readonly generation: bigint;
      }

      export interface NicWireConfigInput {
        readonly frameBytes: NicU64;
        readonly batchBytes: NicU64;
        readonly packets: NicU64;
        readonly rxQueues: NicU64;
        readonly txQueues: NicU64;
      }

      export interface NicWireEndpointInput extends NicWireConfigInput {
        readonly endpoint: NicU64;
        readonly generation: NicU64;
      }

      export interface NicBatchLimits {
        readonly frameBytes?: NicU64;
        readonly batchBytes?: NicU64;
        readonly packets?: NicU64;
        readonly minFrameBytes?: number;
      }

      export interface NicLinkState {
        readonly up: boolean;
        readonly mtu: bigint;
        readonly mac: bigint;
        readonly internal: boolean;
      }

      export interface NicLinkStateInput {
        readonly up: boolean;
        readonly mtu: NicU64;
        readonly mac: NicU64;
        readonly internal: boolean;
      }

      export interface NicLinkPatch {
        readonly up?: boolean;
        readonly mtu?: NicU64;
        readonly mac?: NicU64;
        readonly internal?: boolean;
      }

      export interface NicStats {
        readonly txFrames: bigint;
        readonly rxFrames: bigint;
        readonly dropped: bigint;
        readonly backlog: bigint;
      }

      export interface NicStatsInput {
        readonly txFrames: NicU64;
        readonly rxFrames: NicU64;
        readonly dropped: NicU64;
        readonly backlog: NicU64;
      }

      export interface NicTxOutcome {
        readonly status: number;
        readonly sent: bigint;
      }

      export interface NicRxOutcome {
        readonly status: number;
        readonly frames: readonly Uint8Array<ArrayBuffer>[];
        readonly batch: Uint8Array<ArrayBuffer>;
        readonly needed: bigint;
      }

      export interface NicCoreOptions extends NicLinkPatch {
        readonly queueDepth?: number;
      }

      export type NicOperation =
        | typeof NicOpLink
        | typeof NicOpTx
        | typeof NicOpRx
        | typeof NicOpStats
        | typeof NicOpTxQueue
        | typeof NicOpRxQueue
        | typeof NicOpStatsQueue;

      export type NicRequest =
        | { readonly op: typeof NicOpLink }
        | { readonly op: typeof NicOpTx; readonly batch: Uint8Array<ArrayBuffer> }
        | { readonly op: typeof NicOpRx; readonly limit: bigint; readonly waitMs?: bigint }
        | { readonly op: typeof NicOpStats }
        | { readonly op: typeof NicOpTxQueue; readonly queue: bigint; readonly batch: Uint8Array<ArrayBuffer> }
        | { readonly op: typeof NicOpRxQueue; readonly queue: bigint; readonly limit: bigint; readonly waitMs?: bigint }
        | { readonly op: typeof NicOpStatsQueue; readonly queue: bigint };

      export type NicRequestInput =
        | { readonly op: typeof NicOpLink }
        | { readonly op: typeof NicOpTx; readonly batch: Uint8Array<ArrayBuffer> }
        | { readonly op: typeof NicOpRx; readonly limit: NicU64; readonly waitMs?: NicU64 }
        | { readonly op: typeof NicOpStats }
        | { readonly op: typeof NicOpTxQueue; readonly queue: NicU64; readonly batch: Uint8Array<ArrayBuffer> }
        | { readonly op: typeof NicOpRxQueue; readonly queue: NicU64; readonly limit: NicU64; readonly waitMs?: NicU64 }
        | { readonly op: typeof NicOpStatsQueue; readonly queue: NicU64 };

      export interface NicRxResult {
        readonly batch: Uint8Array<ArrayBuffer>;
        readonly frames: readonly Uint8Array<ArrayBuffer>[];
      }

      export interface NicLinkReply {
        readonly status: number;
        readonly link: NicLinkState | null;
      }

      export interface NicTxReply {
        readonly status: number;
        readonly sent: bigint | null;
      }

      export interface NicStatsReply {
        readonly status: number;
        readonly stats: NicStats | null;
      }

      export interface NicRxReply {
        readonly status: number;
        readonly batch: Uint8Array<ArrayBuffer> | null;
        readonly frames: readonly Uint8Array<ArrayBuffer>[] | null;
      }

      /* ------------------------------------------------------------------ */
      /* 3. 校验与字节工具                                                   */
      /* ------------------------------------------------------------------ */

      const U64Max = 0xffffffffffffffffn;
      const MaxSafeBigInt = BigInt(Number.MAX_SAFE_INTEGER);
      const ProtocolIdBytes = Uint8Array.of(0x5a, 0x4e, 0x43, 0x32);
      const KnownStatusMax = 17;

      /** 线格式或参数错误。核心操作的业务失败用 status 返回，不抛这个错。 */
      export class NicWireError extends Error {
        constructor(message: string) {
          super(`[ZerOS.Hardware.Nic.NicWire] ${message}`);
          this.name = "NicWireError";
        }
      }

      function fail(message: string): never {
        throw new NicWireError(message);
      }

      function tryU64(value: NicU64): bigint | null {
        if (typeof value === "bigint") {
          return value >= 0n && value <= U64Max ? value : null;
        }
        if (!Number.isSafeInteger(value) || value < 0) {
          return null;
        }
        return BigInt(value);
      }

      function unsigned64(value: NicU64, name: string): bigint {
        const word = tryU64(value);
        if (word === null) {
          fail(`${name} 不在 u64 范围内`);
        }
        return word;
      }

      function positiveU64(value: NicU64, name: string): bigint {
        const word = unsigned64(value, name);
        if (word === 0n) {
          fail(`${name} 必须为正`);
        }
        return word;
      }

      function macU64(value: NicU64, name: string): bigint {
        const word = unsigned64(value, name);
        if (word > NicMacMax) {
          fail(`${name} 超出 48 位`);
        }
        return word;
      }

      function flagWord(value: unknown, name: string): bigint {
        if (typeof value !== "boolean") {
          fail(`${name} 必须是 0/1`);
        }
        return value ? 1n : 0n;
      }

      function decodeFlag(word: bigint, name: string): boolean {
        if (word === 0n) {
          return false;
        }
        if (word === 1n) {
          return true;
        }
        fail(`${name} 必须是 0/1`);
      }

      function statusFromWord(word: bigint): number {
        if (word > BigInt(KnownStatusMax)) {
          fail("status 未登记");
        }
        return Number(word);
      }

      function statusValue(value: NicU64, name: string): number {
        return statusFromWord(unsigned64(value, name));
      }

      function isBytes(value: unknown): value is Uint8Array {
        return value instanceof Uint8Array;
      }

      function dataViewOf(
        bytes: Uint8Array<ArrayBuffer>,
        offset = 0,
        length = bytes.byteLength - offset,
      ): DataView<ArrayBuffer> {
        return new DataView(bytes.buffer, bytes.byteOffset + offset, length);
      }

      function subBytes(
        bytes: Uint8Array<ArrayBuffer>,
        offset: number,
        length: number,
      ): Uint8Array<ArrayBuffer> {
        return new Uint8Array(bytes.buffer, bytes.byteOffset + offset, length);
      }

      function copyFrame(frame: Uint8Array): Uint8Array<ArrayBuffer> {
        const copy = new Uint8Array(frame.length);
        copy.set(frame);
        return copy;
      }

      function normalizeEndpointConfig(input: NicWireEndpointInput): NicWireEndpoint {
        const endpoint = positiveU64(input.endpoint, "endpoint");
        const generation = positiveU64(input.generation, "generation");
        const frameBytes = positiveU64(input.frameBytes, "frameBytes");
        const batchBytes = positiveU64(input.batchBytes, "batchBytes");
        const packets = positiveU64(input.packets, "packets");
        const rxQueues = positiveU64(input.rxQueues, "rxQueues");
        const txQueues = positiveU64(input.txQueues, "txQueues");
        return { endpoint, generation, frameBytes, batchBytes, packets, rxQueues, txQueues };
      }

      interface NormalizedLimits {
        readonly frameBytes: bigint | null;
        readonly batchBytes: bigint | null;
        readonly packets: bigint | null;
        readonly minFrameBytes: number;
      }

      function normalizeBatchLimits(limits?: NicBatchLimits): NormalizedLimits {
        const minFrameBytes = limits?.minFrameBytes ?? NicMinFrameBytes;
        if (!Number.isSafeInteger(minFrameBytes) || minFrameBytes < 1) {
          fail("minFrameBytes 必须为正整数");
        }
        return {
          frameBytes: limits?.frameBytes === undefined ? null : positiveU64(limits.frameBytes, "frameBytes"),
          batchBytes: limits?.batchBytes === undefined ? null : positiveU64(limits.batchBytes, "batchBytes"),
          packets: limits?.packets === undefined ? null : positiveU64(limits.packets, "packets"),
          minFrameBytes,
        };
      }

      type FrameMeasure =
        | { readonly ok: true; readonly bytes: bigint; readonly count: number }
        | { readonly ok: false; readonly reason: string };

      function inspectFrames(frames: readonly Uint8Array[], limits: NormalizedLimits): FrameMeasure {
        if (!Array.isArray(frames) || frames.length === 0) {
          return { ok: false, reason: "batch 必须至少有一帧" };
        }
        if (limits.packets !== null && BigInt(frames.length) > limits.packets) {
          return { ok: false, reason: "帧数超出 packets" };
        }
        let total = 0n;
        for (const frame of frames) {
          if (!isBytes(frame)) {
            return { ok: false, reason: "帧不是八位组数组" };
          }
          const length = frame.length;
          if (length < limits.minFrameBytes) {
            return { ok: false, reason: `帧长度小于 ${String(limits.minFrameBytes)} B` };
          }
          if (limits.frameBytes !== null && BigInt(length) > limits.frameBytes) {
            return { ok: false, reason: "帧超出 frameBytes" };
          }
          total += 8n + BigInt(length);
          if (total > MaxSafeBigInt) {
            return { ok: false, reason: "batch 超出可分配范围" };
          }
        }
        if (limits.batchBytes !== null && total > limits.batchBytes) {
          return { ok: false, reason: "batch 总字节超出 batchBytes" };
        }
        return { ok: true, bytes: total, count: frames.length };
      }

      function checkedMeasure(frames: readonly Uint8Array[], limits: NormalizedLimits): {
        readonly bytes: bigint;
        readonly count: number;
      } {
        const measure = inspectFrames(frames, limits);
        if (!measure.ok) {
          fail(measure.reason);
        }
        return { bytes: measure.bytes, count: measure.count };
      }

      function parseFrameWord(word: bigint, remaining: number, limits: NormalizedLimits): number {
        if (word === 0n) {
          fail("帧长度为零");
        }
        if (word < BigInt(limits.minFrameBytes)) {
          fail(`帧长度小于 ${String(limits.minFrameBytes)} B`);
        }
        if (limits.frameBytes !== null && word > limits.frameBytes) {
          fail("帧超出 frameBytes");
        }
        if (word > BigInt(remaining)) {
          fail("帧被截断");
        }
        return Number(word);
      }

      /**
       * 校验已编码 batch 的结构，不复制帧。解码器/请求编码器共用。
       */
      function parseEncodedBatch(
        bytes: Uint8Array<ArrayBuffer>,
        limits: NormalizedLimits,
      ): Uint8Array<ArrayBuffer>[] {
        if (bytes.length === 0) {
          fail("batch 为空");
        }
        if (limits.batchBytes !== null && BigInt(bytes.length) > limits.batchBytes) {
          fail("batch 总字节超出 batchBytes");
        }
        const view = dataViewOf(bytes);
        const frames: Uint8Array<ArrayBuffer>[] = [];
        let at = 0;
        while (at < bytes.length) {
          if (bytes.length - at < 8) {
            fail("批帧长度字被截断");
          }
          if (limits.packets !== null && BigInt(frames.length) >= limits.packets) {
            fail("帧数超出 packets");
          }
          const size = view.getBigUint64(at, true);
          at += 8;
          const length = parseFrameWord(size, bytes.length - at, limits);
          frames.push(subBytes(bytes, at, length));
          at += length;
        }
        if (frames.length === 0) {
          fail("batch 为空");
        }
        return frames;
      }

      /* ------------------------------------------------------------------ */
      /* 4. 配置编解码                                                       */
      /* ------------------------------------------------------------------ */

      /**
       * 配置 = text("ZNC2"), endpoint, generation, 五个必选字段，均小端 u64。
       * 不接受缺省、别名或扩展尾部。
       */
      export function encodeNicConfig(config: NicWireEndpointInput): Uint8Array<ArrayBuffer> {
        const normalized = normalizeEndpointConfig(config);
        const bytes = new Uint8Array(NicConfigBytes);
        const view = dataViewOf(bytes);
        view.setBigUint64(0, BigInt(ProtocolIdBytes.length), true);
        bytes.set(ProtocolIdBytes, 8);
        view.setBigUint64(12, normalized.endpoint, true);
        view.setBigUint64(20, normalized.generation, true);
        view.setBigUint64(28, normalized.frameBytes, true);
        view.setBigUint64(36, normalized.batchBytes, true);
        view.setBigUint64(44, normalized.packets, true);
        view.setBigUint64(52, normalized.rxQueues, true);
        view.setBigUint64(60, normalized.txQueues, true);
        return bytes;
      }

      export function decodeNicConfig(bytes: Uint8Array<ArrayBuffer>): NicWireEndpoint {
        if (bytes.length < 8) {
          fail("配置缺少 id 长度字");
        }
        const view = dataViewOf(bytes);
        const idLength = view.getBigUint64(0, true);
        if (idLength !== BigInt(ProtocolIdBytes.length)) {
          fail("配置 id 长度不是 4");
        }
        if (bytes.length < 12) {
          fail("配置 id 被截断");
        }
        for (let index = 0; index < ProtocolIdBytes.length; index += 1) {
          if (bytes[8 + index] !== ProtocolIdBytes[index]) {
            fail("配置 id 不是 ZNC2");
          }
        }
        if (bytes.length !== NicConfigBytes) {
          fail(bytes.length < NicConfigBytes ? "配置被截断" : "配置尾部有多余字节");
        }
        const endpoint = view.getBigUint64(12, true);
        const generation = view.getBigUint64(20, true);
        const frameBytes = view.getBigUint64(28, true);
        const batchBytes = view.getBigUint64(36, true);
        const packets = view.getBigUint64(44, true);
        const rxQueues = view.getBigUint64(52, true);
        const txQueues = view.getBigUint64(60, true);
        const endpointValue = positiveU64(endpoint, "endpoint");
        const generationValue = positiveU64(generation, "generation");
        const frameValue = positiveU64(frameBytes, "frameBytes");
        const batchValue = positiveU64(batchBytes, "batchBytes");
        const packetsValue = positiveU64(packets, "packets");
        const rxValue = positiveU64(rxQueues, "rxQueues");
        const txValue = positiveU64(txQueues, "txQueues");
        return {
          endpoint: endpointValue,
          generation: generationValue,
          frameBytes: frameValue,
          batchBytes: batchValue,
          packets: packetsValue,
          rxQueues: rxValue,
          txQueues: txValue,
        };
      }

      /* ------------------------------------------------------------------ */
      /* 5. 批次编解码                                                       */
      /* ------------------------------------------------------------------ */

      /** 编码重复的 (u64 size, frame[size])，无填充，总长含长度字。 */
      export function encodeNicBatch(
        frames: readonly Uint8Array[],
        limits?: NicBatchLimits,
      ): Uint8Array<ArrayBuffer> {
        const normalized = normalizeBatchLimits(limits);
        const measure = checkedMeasure(frames, normalized);
        const bytes = new Uint8Array(Number(measure.bytes));
        const view = dataViewOf(bytes);
        let at = 0;
        for (const frame of frames) {
          view.setBigUint64(at, BigInt(frame.length), true);
          at += 8;
          bytes.set(frame, at);
          at += frame.length;
        }
        return bytes;
      }

      /** 解码 batch；总字节含长度字不得超过 limits.batchBytes。 */
      export function decodeNicBatch(
        bytes: Uint8Array<ArrayBuffer>,
        limits?: NicBatchLimits,
      ): readonly Uint8Array<ArrayBuffer>[] {
        return parseEncodedBatch(bytes, normalizeBatchLimits(limits));
      }

      /* ------------------------------------------------------------------ */
      /* 6. 操作请求编解码                                                   */
      /* ------------------------------------------------------------------ */

      function encodeSingleWord(op: number): Uint8Array<ArrayBuffer> {
        const bytes = new Uint8Array(8);
        dataViewOf(bytes).setBigUint64(0, BigInt(op), true);
        return bytes;
      }

      /**
       * 请求 = u64 op + 登记的有序输入。
       * link/stats 无输入；tx 输入 batch:bytes；rx 输入 limit 一个字。
       */
      export function encodeNicRequest(request: NicRequestInput): Uint8Array<ArrayBuffer> {
        switch (request.op) {
          case NicOpLink:
            return encodeSingleWord(NicOpLink);
          case NicOpStats:
            return encodeSingleWord(NicOpStats);
          case NicOpTx: {
            parseEncodedBatch(request.batch, normalizeBatchLimits());
            const bytes = new Uint8Array(16 + request.batch.length);
            const view = dataViewOf(bytes);
            view.setBigUint64(0, BigInt(NicOpTx), true);
            view.setBigUint64(8, BigInt(request.batch.length), true);
            bytes.set(request.batch, 16);
            return bytes;
          }
          case NicOpRx: {
            const limit = unsigned64(request.limit, "limit");
            const wait = request.waitMs === undefined ? 0n : unsigned64(request.waitMs, "waitMs");
            /* Compact 16-byte request stays non-blocking; waitMs > 0 appends
               the optional u64 timeout (24-byte form). */
            const bytes = new Uint8Array(wait === 0n ? 16 : 24);
            const view = dataViewOf(bytes);
            view.setBigUint64(0, BigInt(NicOpRx), true);
            view.setBigUint64(8, limit, true);
            if (wait !== 0n) {
              view.setBigUint64(16, wait, true);
            }
            return bytes;
          }
          case NicOpTxQueue: {
            const queue = positiveU64(request.queue, "queue");
            parseEncodedBatch(request.batch, normalizeBatchLimits());
            const bytes = new Uint8Array(24 + request.batch.length);
            const view = dataViewOf(bytes);
            view.setBigUint64(0, BigInt(NicOpTxQueue), true);
            view.setBigUint64(8, queue, true);
            view.setBigUint64(16, BigInt(request.batch.length), true);
            bytes.set(request.batch, 24);
            return bytes;
          }
          case NicOpRxQueue: {
            const queue = positiveU64(request.queue, "queue");
            const limit = unsigned64(request.limit, "limit");
            const wait = request.waitMs === undefined ? 0n : unsigned64(request.waitMs, "waitMs");
            const bytes = new Uint8Array(wait === 0n ? 24 : 32);
            const view = dataViewOf(bytes);
            view.setBigUint64(0, BigInt(NicOpRxQueue), true);
            view.setBigUint64(8, queue, true);
            view.setBigUint64(16, limit, true);
            if (wait !== 0n) {
              view.setBigUint64(24, wait, true);
            }
            return bytes;
          }
          case NicOpStatsQueue: {
            const queue = positiveU64(request.queue, "queue");
            const bytes = new Uint8Array(16);
            const view = dataViewOf(bytes);
            view.setBigUint64(0, BigInt(NicOpStatsQueue), true);
            view.setBigUint64(8, queue, true);
            return bytes;
          }
          default:
            return fail("未知操作");
        }
      }

      export function decodeNicRequest(bytes: Uint8Array<ArrayBuffer>): NicRequest {
        if (bytes.length < 8) {
          fail("请求缺少操作字");
        }
        const view = dataViewOf(bytes);
        const op = view.getBigUint64(0, true);
        if (op === BigInt(NicOpLink)) {
          if (bytes.length !== 8) {
            fail("link 请求尾部有多余字节");
          }
          return { op: NicOpLink };
        }
        if (op === BigInt(NicOpStats)) {
          if (bytes.length !== 8) {
            fail("stats 请求尾部有多余字节");
          }
          return { op: NicOpStats };
        }
        if (op === BigInt(NicOpTx)) {
          if (bytes.length < 16) {
            fail("tx 请求缺少 batch 长度字");
          }
          const length = view.getBigUint64(8, true);
          const remaining = BigInt(bytes.length - 16);
          if (length !== remaining) {
            fail(length > remaining ? "tx batch 被截断" : "tx 请求尾部有多余字节");
          }
          if (length === 0n) {
            fail("tx batch 为空");
          }
          const batch = subBytes(bytes, 16, bytes.length - 16);
          parseEncodedBatch(batch, normalizeBatchLimits());
          return { op: NicOpTx, batch };
        }
        if (op === BigInt(NicOpRx)) {
          if (bytes.length < 16) {
            fail("rx 请求缺少 limit 字");
          }
          if (bytes.length !== 16 && bytes.length !== 24) {
            fail("rx 请求长度只能是 16 或 24");
          }
          const limit = view.getBigUint64(8, true);
          if (bytes.length === 24) {
            return { op: NicOpRx, limit, waitMs: view.getBigUint64(16, true) };
          }
          return { op: NicOpRx, limit };
        }
        if (op === BigInt(NicOpTxQueue)) {
          if (bytes.length < 24) {
            fail("txQueue 请求缺少 queue 或 batch 长度字");
          }
          const queue = view.getBigUint64(8, true);
          positiveU64(queue, "queue");
          const length = view.getBigUint64(16, true);
          const remaining = BigInt(bytes.length - 24);
          if (length !== remaining) {
            fail(length > remaining ? "txQueue batch 被截断" : "txQueue 请求尾部有多余字节");
          }
          if (length === 0n) {
            fail("txQueue batch 为空");
          }
          const batch = subBytes(bytes, 24, bytes.length - 24);
          parseEncodedBatch(batch, normalizeBatchLimits());
          return { op: NicOpTxQueue, queue, batch };
        }
        if (op === BigInt(NicOpRxQueue)) {
          if (bytes.length < 24) {
            fail("rxQueue 请求缺少 queue 或 limit 字");
          }
          if (bytes.length !== 24 && bytes.length !== 32) {
            fail("rxQueue 请求长度只能是 24 或 32");
          }
          const queue = view.getBigUint64(8, true);
          positiveU64(queue, "queue");
          const limit = view.getBigUint64(16, true);
          if (bytes.length === 32) {
            return { op: NicOpRxQueue, queue, limit, waitMs: view.getBigUint64(24, true) };
          }
          return { op: NicOpRxQueue, queue, limit };
        }
        if (op === BigInt(NicOpStatsQueue)) {
          if (bytes.length !== 16) {
            fail("statsQueue 请求必须正好 16 B");
          }
          const queue = view.getBigUint64(8, true);
          positiveU64(queue, "queue");
          return { op: NicOpStatsQueue, queue };
        }
        fail(`未知操作 ${op.toString()}`);
      }

      /* ------------------------------------------------------------------ */
      /* 7. 结果与答复编解码                                                 */
      /* ------------------------------------------------------------------ */

      interface OpenedReply {
        readonly status: number;
        readonly body: Uint8Array<ArrayBuffer> | null;
      }

      function openNicReply(bytes: Uint8Array<ArrayBuffer>): OpenedReply {
        if (bytes.length < 8) {
          fail("答复缺少 status 字");
        }
        const status = statusFromWord(dataViewOf(bytes).getBigUint64(0, true));
        if (status !== NicWireStatus.Ok) {
          if (bytes.length !== 8) {
            fail("失败答复不能带正文");
          }
          return { status, body: null };
        }
        return { status, body: subBytes(bytes, 8, bytes.length - 8) };
      }

      /** link 结果：up, mtu, mac, internal 四个字。 */
      export function encodeNicLinkResult(link: NicLinkStateInput): Uint8Array<ArrayBuffer> {
        const bytes = new Uint8Array(32);
        const view = dataViewOf(bytes);
        view.setBigUint64(0, flagWord(link.up, "up"), true);
        view.setBigUint64(8, unsigned64(link.mtu, "mtu"), true);
        view.setBigUint64(16, macU64(link.mac, "mac"), true);
        view.setBigUint64(24, flagWord(link.internal, "internal"), true);
        return bytes;
      }

      export function decodeNicLinkResult(bytes: Uint8Array<ArrayBuffer>): NicLinkState {
        if (bytes.length !== 32) {
          fail("link 结果不是 4 个字");
        }
        const view = dataViewOf(bytes);
        const up = decodeFlag(view.getBigUint64(0, true), "up");
        const mtu = view.getBigUint64(8, true);
        const mac = view.getBigUint64(16, true);
        if (mac > NicMacMax) {
          fail("mac 超出 48 位");
        }
        const internal = decodeFlag(view.getBigUint64(24, true), "internal");
        return { up, mtu, mac, internal };
      }

      /** tx 结果：sent 一个字。 */
      export function encodeNicTxResult(sent: NicU64): Uint8Array<ArrayBuffer> {
        const bytes = new Uint8Array(8);
        dataViewOf(bytes).setBigUint64(0, unsigned64(sent, "sent"), true);
        return bytes;
      }

      export function decodeNicTxResult(bytes: Uint8Array<ArrayBuffer>): bigint {
        if (bytes.length !== 8) {
          fail("tx 结果不是 1 个字");
        }
        return dataViewOf(bytes).getBigUint64(0, true);
      }

      /** rx 结果：batch:bytes，即 u64 长度加 batch 字节。 */
      export function encodeNicRxResult(
        batch: Uint8Array<ArrayBuffer>,
        limits?: NicBatchLimits,
      ): Uint8Array<ArrayBuffer> {
        parseEncodedBatch(batch, normalizeBatchLimits(limits));
        const bytes = new Uint8Array(8 + batch.length);
        dataViewOf(bytes).setBigUint64(0, BigInt(batch.length), true);
        bytes.set(batch, 8);
        return bytes;
      }

      export function decodeNicRxResult(
        bytes: Uint8Array<ArrayBuffer>,
        limits?: NicBatchLimits,
      ): NicRxResult {
        if (bytes.length < 8) {
          fail("rx 结果缺少 batch 长度字");
        }
        const length = dataViewOf(bytes).getBigUint64(0, true);
        if (length !== BigInt(bytes.length - 8)) {
          fail(length > BigInt(bytes.length - 8) ? "rx batch 被截断" : "rx 结果尾部有多余字节");
        }
        if (length === 0n) {
          fail("rx batch 为空");
        }
        const batch = subBytes(bytes, 8, bytes.length - 8);
        const frames = parseEncodedBatch(batch, normalizeBatchLimits(limits));
        return { batch, frames };
      }

      /** stats 结果：txFrames rxFrames dropped backlog 四个字。 */
      export function encodeNicStatsResult(stats: NicStatsInput): Uint8Array<ArrayBuffer> {
        const bytes = new Uint8Array(32);
        const view = dataViewOf(bytes);
        view.setBigUint64(0, unsigned64(stats.txFrames, "txFrames"), true);
        view.setBigUint64(8, unsigned64(stats.rxFrames, "rxFrames"), true);
        view.setBigUint64(16, unsigned64(stats.dropped, "dropped"), true);
        view.setBigUint64(24, unsigned64(stats.backlog, "backlog"), true);
        return bytes;
      }

      export function decodeNicStatsResult(bytes: Uint8Array<ArrayBuffer>): NicStats {
        if (bytes.length !== 32) {
          fail("stats 结果不是 4 个字");
        }
        const view = dataViewOf(bytes);
        return {
          txFrames: view.getBigUint64(0, true),
          rxFrames: view.getBigUint64(8, true),
          dropped: view.getBigUint64(16, true),
          backlog: view.getBigUint64(24, true),
        };
      }

      /** 失败答复只有一个 status 字；status 不能为 OK。 */
      export function encodeNicErrorReply(status: NicU64): Uint8Array<ArrayBuffer> {
        const value = statusValue(status, "status");
        if (value === NicWireStatus.Ok) {
          fail("错误答复 status 不能为 OK");
        }
        const bytes = new Uint8Array(8);
        dataViewOf(bytes).setBigUint64(0, BigInt(value), true);
        return bytes;
      }

      export function encodeNicLinkReply(link: NicLinkStateInput): Uint8Array<ArrayBuffer> {
        const result = encodeNicLinkResult(link);
        const bytes = new Uint8Array(8 + result.length);
        dataViewOf(bytes).setBigUint64(0, 0n, true);
        bytes.set(result, 8);
        return bytes;
      }

      export function decodeNicLinkReply(bytes: Uint8Array<ArrayBuffer>): NicLinkReply {
        const opened = openNicReply(bytes);
        if (opened.body === null) {
          return { status: opened.status, link: null };
        }
        return { status: NicWireStatus.Ok, link: decodeNicLinkResult(opened.body) };
      }

      export function encodeNicTxReply(sent: NicU64): Uint8Array<ArrayBuffer> {
        const result = encodeNicTxResult(sent);
        const bytes = new Uint8Array(8 + result.length);
        dataViewOf(bytes).setBigUint64(0, 0n, true);
        bytes.set(result, 8);
        return bytes;
      }

      export function decodeNicTxReply(bytes: Uint8Array<ArrayBuffer>): NicTxReply {
        const opened = openNicReply(bytes);
        if (opened.body === null) {
          return { status: opened.status, sent: null };
        }
        return { status: NicWireStatus.Ok, sent: decodeNicTxResult(opened.body) };
      }

      export function encodeNicRxReply(
        batch: Uint8Array<ArrayBuffer>,
        limits?: NicBatchLimits,
      ): Uint8Array<ArrayBuffer> {
        const result = encodeNicRxResult(batch, limits);
        const bytes = new Uint8Array(8 + result.length);
        dataViewOf(bytes).setBigUint64(0, 0n, true);
        bytes.set(result, 8);
        return bytes;
      }

      export function decodeNicRxReply(
        bytes: Uint8Array<ArrayBuffer>,
        limits?: NicBatchLimits,
      ): NicRxReply {
        const opened = openNicReply(bytes);
        if (opened.body === null) {
          return { status: opened.status, batch: null, frames: null };
        }
        const result = decodeNicRxResult(opened.body, limits);
        return { status: NicWireStatus.Ok, batch: result.batch, frames: result.frames };
      }

      export function encodeNicStatsReply(stats: NicStatsInput): Uint8Array<ArrayBuffer> {
        const result = encodeNicStatsResult(stats);
        const bytes = new Uint8Array(8 + result.length);
        dataViewOf(bytes).setBigUint64(0, 0n, true);
        bytes.set(result, 8);
        return bytes;
      }

      export function decodeNicStatsReply(bytes: Uint8Array<ArrayBuffer>): NicStatsReply {
        const opened = openNicReply(bytes);
        if (opened.body === null) {
          return { status: opened.status, stats: null };
        }
        return { status: NicWireStatus.Ok, stats: decodeNicStatsResult(opened.body) };
      }

      /* ------------------------------------------------------------------ */
      /* 8. 收发队列参考核心                                                 */
      /* ------------------------------------------------------------------ */

      /** 帧上限扣除头部后的最大 MTU；外链扣 14 B 以太头，内链不扣。 */
      export function nicMaxMtu(config: NicWireConfig, internal: boolean): bigint {
        if (internal) {
          return config.frameBytes;
        }
        const header = BigInt(NicFrameHeaderBytes);
        return config.frameBytes >= header ? config.frameBytes - header : 0n;
      }

      interface QueueRef {
        readonly id: bigint;
        readonly key: string;
      }

      function parseQueue(queue: NicU64, count: bigint): QueueRef | null {
        const id = tryU64(queue);
        if (id === null || id < 1n || id > count) {
          return null;
        }
        return { id, key: id.toString() };
      }

      function rxOutcome(status: number, needed = 0n): NicRxOutcome {
        return { status, frames: [], batch: new Uint8Array(0), needed };
      }

      interface NicRxWaiter {
        readonly queueId: bigint;
        readonly queueKey: string;
        readonly limit: bigint;
        readonly resolve: (outcome: NicRxOutcome) => void;
        readonly timer?: ReturnType<typeof setTimeout>;
      }

      /**
       * 纯内存参考核心。队列按绑定方向各自从 1 编号并按需创建；队列深度是参考
       * 实现参数，不从配置预先分配。所有方法同步执行，waitRx 返回可等待事件。
       */
      export class NicReferenceCore {
        readonly config: NicWireEndpoint;
        private readonly depth: number;
        private linkUp: boolean;
        private linkMtu: bigint;
        private linkMac: bigint;
        private linkInternal: boolean;
        private readonly txQueues = new Map<string, Uint8Array<ArrayBuffer>[]>();
        private readonly rxQueues = new Map<string, Uint8Array<ArrayBuffer>[]>();
        private waiters: NicRxWaiter[] = [];
        private pumping = false;
        private txFramesCount = 0n;
        private rxFramesCount = 0n;
        private droppedCount = 0n;
        private backlogCount = 0n;
        private readonly txQueueCounts = new Map<string, bigint>();
        private readonly rxQueueCounts = new Map<string, bigint>();
        private readonly droppedQueueCounts = new Map<string, bigint>();

        constructor(config: NicWireEndpointInput, options: NicCoreOptions = {}) {
          this.config = normalizeEndpointConfig(config);
          const depth = options.queueDepth ?? NicDefaultQueueDepth;
          if (!Number.isSafeInteger(depth) || depth < 1) {
            fail("queueDepth 必须为正整数");
          }
          this.depth = depth;
          this.linkUp = options.up ?? true;
          this.linkInternal = options.internal ?? false;
          this.linkMac = options.mac === undefined ? 0n : macU64(options.mac, "mac");
          const maxMtu = nicMaxMtu(this.config, this.linkInternal);
          const mtu = options.mtu === undefined ? maxMtu : unsigned64(options.mtu, "mtu");
          if (mtu > maxMtu) {
            fail("mtu 不能超过帧上限扣头");
          }
          this.linkMtu = mtu;
        }

        /** 当前链路状态：up/mtu/mac/internal。 */
        link(): NicLinkState {
          return {
            up: this.linkUp,
            mtu: this.linkMtu,
            mac: this.linkMac,
            internal: this.linkInternal,
          };
        }

        /** 调整链路；合法性先整体核对，非法补丁不改任何状态。 */
        configureLink(patch: NicLinkPatch): void {
          const nextInternal = patch.internal ?? this.linkInternal;
          const maxMtu = nicMaxMtu(this.config, nextInternal);
          const nextMtu = patch.mtu === undefined ? this.linkMtu : unsigned64(patch.mtu, "mtu");
          if (nextMtu > maxMtu) {
            fail("mtu 不能超过帧上限扣头");
          }
          const nextMac = patch.mac === undefined ? this.linkMac : macU64(patch.mac, "mac");
          const nextUp = patch.up ?? this.linkUp;
          this.linkInternal = nextInternal;
          this.linkMtu = nextMtu;
          this.linkMac = nextMac;
          if (!nextUp) {
            this.bringDown();
          } else {
            this.linkUp = true;
          }
        }

        /** 断链：丢弃队列、计数丢帧、唤醒等待者并返回 LOST。 */
        disconnect(): void {
          this.bringDown();
        }

        /** 重新上线；同代统计继续累计。 */
        connect(): void {
          this.linkUp = true;
        }

        /** 发送一批帧：全批预检，队满零进展 AGAIN，部分容量返回已接收前缀。 */
        tx(queue: NicU64, frames: readonly Uint8Array[]): NicTxOutcome {
          const reference = parseQueue(queue, this.config.txQueues);
          if (reference === null) {
            return { status: NicWireStatus.Invalid, sent: 0n };
          }
          if (!this.linkUp) {
            return { status: NicWireStatus.Lost, sent: 0n };
          }
          const measure = inspectFrames(frames, normalizeBatchLimits(this.frameLimits()));
          if (!measure.ok) {
            return { status: NicWireStatus.Invalid, sent: 0n };
          }
          let queued = this.txQueues.get(reference.key);
          if (queued === undefined) {
            queued = [];
            this.txQueues.set(reference.key, queued);
          }
          const available = this.depth - queued.length;
          if (available <= 0) {
            return { status: NicWireStatus.Again, sent: 0n };
          }
          const accepted = Math.min(frames.length, available);
          for (const frame of frames.slice(0, accepted)) {
            queued.push(copyFrame(frame));
          }
          this.txFramesCount += BigInt(accepted);
          this.txQueueCounts.set(
            reference.key,
            (this.txQueueCounts.get(reference.key) ?? 0n) + BigInt(accepted),
          );
          return { status: NicWireStatus.Ok, sent: BigInt(accepted) };
        }

        /** 取走 TX 队列头部的帧，用于模拟链路消费或检查每队列顺序。 */
        drainTx(queue: NicU64, maxFrames?: number): readonly Uint8Array<ArrayBuffer>[] {
          const reference = parseQueue(queue, this.config.txQueues);
          if (reference === null) {
            fail("TX 队列号不合法");
          }
          if (maxFrames !== undefined && (!Number.isSafeInteger(maxFrames) || maxFrames < 0)) {
            fail("maxFrames 必须为非负整数");
          }
          const queued = this.txQueues.get(reference.key);
          if (queued === undefined || queued.length === 0) {
            return [];
          }
          const count = maxFrames === undefined ? queued.length : Math.min(queued.length, maxFrames);
          return queued.splice(0, count);
        }

        /** 向 RX 队列注入一帧；队满尾丢并计入 dropped。 */
        receive(queue: NicU64, frame: Uint8Array): number {
          const reference = parseQueue(queue, this.config.rxQueues);
          if (reference === null) {
            return NicWireStatus.Invalid;
          }
          if (!this.linkUp) {
            return NicWireStatus.Lost;
          }
          const measure = inspectFrames([frame], normalizeBatchLimits(this.frameLimits()));
          if (!measure.ok) {
            return NicWireStatus.Invalid;
          }
          let queued = this.rxQueues.get(reference.key);
          if (queued === undefined) {
            queued = [];
            this.rxQueues.set(reference.key, queued);
          }
          if (queued.length >= this.depth) {
            this.droppedCount += 1n;
            this.droppedQueueCounts.set(
              reference.key,
              (this.droppedQueueCounts.get(reference.key) ?? 0n) + 1n,
            );
            return NicWireStatus.Again;
          }
          queued.push(copyFrame(frame));
          this.backlogCount += 1n;
          this.pumpWaiters(reference.key);
          return NicWireStatus.Ok;
        }

        /**
         * 取一批接收帧：limit 是返回 batch 字节上限。
         * 第一帧放不下返回 SMALL 并保留队头；空队列返回 AGAIN（应等待事件）。
         */
        rx(queue: NicU64, limit: NicU64): NicRxOutcome {
          const reference = parseQueue(queue, this.config.rxQueues);
          if (reference === null) {
            return rxOutcome(NicWireStatus.Invalid);
          }
          if (!this.linkUp) {
            return rxOutcome(NicWireStatus.Lost);
          }
          const limitWord = tryU64(limit);
          if (limitWord === null) {
            return rxOutcome(NicWireStatus.Invalid);
          }
          const queued = this.rxQueues.get(reference.key);
          if (queued === undefined || queued.length === 0) {
            return rxOutcome(NicWireStatus.Again);
          }
          const head = queued[0];
          if (head === undefined) {
            return rxOutcome(NicWireStatus.Again);
          }
          const headNeed = 8n + BigInt(head.length);
          const budget = limitWord < this.config.batchBytes ? limitWord : this.config.batchBytes;
          if (headNeed > budget) {
            return rxOutcome(NicWireStatus.Small, headNeed);
          }
          const chosen: Uint8Array<ArrayBuffer>[] = [];
          let total = 0n;
          for (const frame of queued) {
            if (BigInt(chosen.length) >= this.config.packets) {
              break;
            }
            const need = 8n + BigInt(frame.length);
            if (total + need > limitWord || total + need > this.config.batchBytes) {
              break;
            }
            chosen.push(frame);
            total += need;
          }
          if (chosen.length === 0) {
            return rxOutcome(NicWireStatus.Small, headNeed);
          }
          const batch = encodeNicBatch(chosen);
          queued.splice(0, chosen.length);
          this.rxFramesCount += BigInt(chosen.length);
          this.rxQueueCounts.set(
            reference.key,
            (this.rxQueueCounts.get(reference.key) ?? 0n) + BigInt(chosen.length),
          );
          this.backlogCount -= BigInt(chosen.length);
          this.pumpWaiters(reference.key);
          return { status: NicWireStatus.Ok, frames: chosen, batch, needed: 0n };
        }

        /** 等待可取的 RX 批次；有数据立即完成，断链时以 LOST 唤醒。 */
        waitRx(queue: NicU64, limit: NicU64, waitMs?: NicU64): Promise<NicRxOutcome> {
          const immediate = this.rx(queue, limit);
          if (immediate.status !== NicWireStatus.Again) {
            return Promise.resolve(immediate);
          }
          const reference = parseQueue(queue, this.config.rxQueues);
          const limitWord = tryU64(limit);
          if (reference === null || limitWord === null) {
            return Promise.resolve(immediate);
          }
          const waitWord = waitMs === undefined ? null : tryU64(waitMs);
          if (waitMs !== undefined && waitWord === null) {
            return Promise.resolve(rxOutcome(NicWireStatus.Invalid));
          }
          if (waitWord === 0n) {
            return Promise.resolve(immediate);
          }
          return new Promise<NicRxOutcome>((resolve) => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const waiter: NicRxWaiter = {
              queueId: reference.id,
              queueKey: reference.key,
              limit: limitWord,
              resolve: (outcome): void => {
                if (timer !== undefined) {
                  clearTimeout(timer);
                }
                resolve(outcome);
              },
              ...(waitWord === null
                ? {}
                : {
                    timer: setTimeout((): void => {
                      const index = this.waiters.indexOf(waiter);
                      if (index >= 0) {
                        this.waiters.splice(index, 1);
                        resolve(rxOutcome(NicWireStatus.Again));
                      }
                    }, Number(waitWord)),
                  }),
            };
            if (waitWord !== null) {
              timer = waiter.timer;
            }
            this.waiters.push(waiter);
          });
        }

        /** 当前代累计与待收帧数。 */
        stats(): NicStats {
          return {
            txFrames: this.txFramesCount,
            rxFrames: this.rxFramesCount,
            dropped: this.droppedCount,
            backlog: this.backlogCount,
          };
        }

        /** 指定队列号的发送/接收计数、该 RX 队列的丢帧与积压。 */
        statsQueue(queue: NicU64): NicStats {
          const id = tryU64(queue);
          const maxQueues = this.config.txQueues > this.config.rxQueues
            ? this.config.txQueues
            : this.config.rxQueues;
          if (id === null || id < 1n || id > maxQueues) {
            fail("队列号超出配置");
          }
          const key = id.toString();
          const queued = this.rxQueues.get(key);
          return {
            txFrames: this.txQueueCounts.get(key) ?? 0n,
            rxFrames: this.rxQueueCounts.get(key) ?? 0n,
            dropped: this.droppedQueueCounts.get(key) ?? 0n,
            backlog: BigInt(queued === undefined ? 0 : queued.length),
          };
        }

        private frameLimits(): NicBatchLimits {
          return {
            frameBytes: this.config.frameBytes,
            batchBytes: this.config.batchBytes,
            packets: this.config.packets,
            minFrameBytes: this.linkInternal ? NicMinFrameBytes : NicEthernetMinFrameBytes,
          };
        }

        private bringDown(): void {
          this.linkUp = false;
          for (const queued of this.txQueues.values()) {
            this.droppedCount += BigInt(queued.length);
          }
          for (const [key, queued] of this.rxQueues.entries()) {
            this.droppedCount += BigInt(queued.length);
            if (queued.length > 0) {
              this.droppedQueueCounts.set(
                key,
                (this.droppedQueueCounts.get(key) ?? 0n) + BigInt(queued.length),
              );
            }
          }
          this.txQueues.clear();
          this.rxQueues.clear();
          this.backlogCount = 0n;
          const pending = this.waiters;
          this.waiters = [];
          for (const waiter of pending) {
            if (waiter.timer !== undefined) {
              clearTimeout(waiter.timer);
            }
            waiter.resolve(rxOutcome(NicWireStatus.Lost));
          }
        }

        private pumpWaiters(queueKey: string): void {
          if (this.pumping || !this.linkUp) {
            return;
          }
          this.pumping = true;
          try {
            let index = 0;
            while (index < this.waiters.length) {
              const waiter = this.waiters[index];
              if (waiter === undefined) {
                index += 1;
                continue;
              }
              if (waiter.queueKey !== queueKey) {
                index += 1;
                continue;
              }
              const outcome = this.rx(waiter.queueId, waiter.limit);
              if (outcome.status === NicWireStatus.Again) {
                break;
              }
              this.waiters.splice(index, 1);
              if (waiter.timer !== undefined) {
                clearTimeout(waiter.timer);
              }
              waiter.resolve(outcome);
            }
          } finally {
            this.pumping = false;
          }
        }
      }
    }
  }
}
