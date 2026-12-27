/**
 * @module ZerOS.Hardware.Nas.NasFrame
 * @description ZNP2/ZXD2 迁移用的二进制帧 v1
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只放客户端与参考服务之间的 24 字节小端帧头，以及 OFFER/CARRY 的载荷。
 * 这是迁移的第一片，不是 ZNP2 全量实现：flags 保留为 0，OFFER 正文仍沿用
 * 当前 Offer 请求向量；文本 JSON 通路继续服务尚未迁移的调用方。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 常量
 *   2. 编解码
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Nas {
      /* ------------------------------------------------------------------ */
      /* 1. 常量                                                             */
      /* ------------------------------------------------------------------ */

      /** 帧头魔数。小端写出后是 32 50 4E 5A。 */
      export const NasFrameMagic = 0x5a4e5032;

      /** 帧版本。v1 只收 2；将来扩 FIRST/LAST 时改这里并换主标识。 */
      export const NasFrameVersion = 2;

      /** 帧头八位组数。 */
      export const NasFrameHeader = 24;

      /** OFFER：请求/应答都是一次带路径的操作。 */
      export const NasFrameKindOffer = 0;

      /** CARRY：按句柄搬运一段字节。 */
      export const NasFrameKindCarry = 1;

      /** ZXD2 控制队列：poll/wait/barrier/cancel。 */
      export const NasFrameKindControl = 2;

      /** ZXD2 远端 SQ/CQ：96 B 提交、64 B 完成加结果。 */
      export const NasFrameKindQueue = 3;

      /** 单次搬运上界，与 NasConfig.TransferCeil 相同。 */
      export const NasFrameTransferCeil = 536870912;

      /**
       * 载荷上界。最大值是 ZXD2 远端完成：64 B CQ 头加 512 MiB 结果。
       * 不能沿用 v1 的 +24，否则满 512 MiB 读取会在编码应答时被拒绝。
       */
      export const NasFramePayloadCeil = NasFrameTransferCeil + 64;

      const framePrefix = "[ZerOS.Hardware.Nas.NasFrame]";

      export interface NasFrame {
        readonly kind: number;
        readonly flags: number;
        readonly tag: bigint;
        readonly payload: Uint8Array<ArrayBuffer>;
      }

      export interface NasBinaryReply {
        readonly status: number;
        readonly bytes: Uint8Array<ArrayBuffer>;
      }

      /* ------------------------------------------------------------------ */
      /* 2. 编解码                                                           */
      /* ------------------------------------------------------------------ */

      function fail(message: string): never {
        throw new Error(`${framePrefix} ${message}`);
      }

      function unsigned64(value: bigint, name: string): bigint {
        if (value < 0n || value > 0xffffffffffffffffn) {
          fail(`${name} 超出 u64`);
        }
        return value;
      }

      function unsignedNumber(value: number, name: string): bigint {
        if (!Number.isSafeInteger(value) || value < 0) {
          fail(`${name} 不是非负安全整数`);
        }
        return BigInt(value);
      }

      /**
       * 写一帧。tag 原样回显，便于调用方把答复配回请求。
       * 载荷超过上界时抛出，不分配半帧。
       */
      export function encodeNasFrame(kind: number, tag: bigint, payload: Uint8Array): Uint8Array<ArrayBuffer> {
        if (kind !== NasFrameKindOffer && kind !== NasFrameKindCarry && kind !== NasFrameKindControl && kind !== NasFrameKindQueue) {
          fail("帧种类不在 v1 范围内");
        }
        if (payload.length > NasFramePayloadCeil) {
          fail("载荷超出上界");
        }
        const bytes = new Uint8Array(NasFrameHeader + payload.length);
        const view = new DataView(bytes.buffer);
        view.setUint32(0, NasFrameMagic, true);
        view.setUint8(4, NasFrameVersion);
        view.setUint8(5, kind);
        /* v1 没有定义任何标志位，写 0 留扩展。 */
        view.setUint16(6, 0, true);
        view.setBigUint64(8, unsigned64(tag, "tag"), true);
        view.setBigUint64(16, BigInt(payload.length), true);
        bytes.set(payload, NasFrameHeader);
        return bytes;
      }

      /**
       * 读一帧。魔数、版本、标志、种类和长度都严格核对。
       * 截短与尾部多余都拒绝；不把坏长度当成 0。
       */
      export function decodeNasFrame(data: ArrayBuffer): NasFrame {
        if (data.byteLength < NasFrameHeader) {
          fail("帧头不足 24 个八位组");
        }
        const view = new DataView(data);
        const magic = view.getUint32(0, true);
        if (magic !== NasFrameMagic) {
          fail("魔数不对");
        }
        const version = view.getUint8(4);
        if (version !== NasFrameVersion) {
          fail("帧版本不对");
        }
        const kind = view.getUint8(5);
        if (kind !== NasFrameKindOffer && kind !== NasFrameKindCarry && kind !== NasFrameKindControl && kind !== NasFrameKindQueue) {
          fail("帧种类不在 v1 范围内");
        }
        const flags = view.getUint16(6, true);
        if (flags !== 0) {
          fail("v1 不接受非零标志");
        }
        const length = view.getBigUint64(16, true);
        if (length > BigInt(NasFramePayloadCeil)) {
          fail("帧长超出上界");
        }
        const payloadLength = Number(length);
        if (data.byteLength !== NasFrameHeader + payloadLength) {
          fail("帧长与头不符");
        }
        return {
          kind,
          flags,
          tag: view.getBigUint64(8, true),
          payload: new Uint8Array(data, NasFrameHeader, payloadLength),
        };
      }

      /** OFFER 载荷：u64 应答上限加原样 Offer 请求向量。 */
      export function encodeNasOfferPayload(replyMax: number, request: Uint8Array): Uint8Array<ArrayBuffer> {
        if (!Number.isInteger(replyMax) || replyMax < 0 || replyMax > NasFrameTransferCeil) {
          fail("应答上限超出搬运上界");
        }
        if (request.length > NasFrameTransferCeil) {
          fail("请求向量超出搬运上界");
        }
        const bytes = new Uint8Array(8 + request.length);
        const view = new DataView(bytes.buffer);
        view.setBigUint64(0, BigInt(replyMax), true);
        bytes.set(request, 8);
        return bytes;
      }

      /** OFFER 整帧：帧头、u64 应答上限和请求向量一次写出，避免两次整块复制。 */
      export function encodeNasOfferFrame(tag: bigint, replyMax: number, request: Uint8Array): Uint8Array<ArrayBuffer> {
        if (!Number.isInteger(replyMax) || replyMax < 0 || replyMax > NasFrameTransferCeil) {
          fail("应答上限超出搬运上界");
        }
        if (request.length > NasFrameTransferCeil) {
          fail("请求向量超出搬运上界");
        }
        const payloadLength = 8 + request.length;
        if (payloadLength > NasFramePayloadCeil) {
          fail("载荷超出上界");
        }
        const bytes = new Uint8Array(NasFrameHeader + payloadLength);
        return encodeNasOfferFrameInto(bytes, tag, replyMax, request);
      }

      /** Encode an OFFER frame into caller-provided storage; returns the used view. */
      export function encodeNasOfferFrameInto(
        target: Uint8Array<ArrayBuffer>,
        tag: bigint,
        replyMax: number,
        request: Uint8Array,
      ): Uint8Array<ArrayBuffer> {
        if (!Number.isInteger(replyMax) || replyMax < 0 || replyMax > NasFrameTransferCeil) {
          fail("应答上限超出搬运上界");
        }
        if (request.length > NasFrameTransferCeil) {
          fail("请求向量超出搬运上界");
        }
        const payloadLength = 8 + request.length;
        if (payloadLength > NasFramePayloadCeil) {
          fail("载荷超出上界");
        }
        const total = NasFrameHeader + payloadLength;
        if (target.length < total) {
          fail("目标缓冲不够放下这一帧");
        }
        const view = new DataView(target.buffer, target.byteOffset, total);
        view.setUint32(0, NasFrameMagic, true);
        view.setUint8(4, NasFrameVersion);
        view.setUint8(5, NasFrameKindOffer);
        view.setUint16(6, 0, true);
        view.setBigUint64(8, unsigned64(tag, "tag"), true);
        view.setBigUint64(16, BigInt(payloadLength), true);
        view.setBigUint64(NasFrameHeader, BigInt(replyMax), true);
        target.set(request, NasFrameHeader + 8);
        return target.subarray(0, total);
      }

      /** CARRY 载荷：u64 句柄、u64 偏移、u64 个数。 */
      export function encodeNasCarryPayload(handle: number, offset: number, count: number): Uint8Array<ArrayBuffer> {
        const bytes = new Uint8Array(24);
        const view = new DataView(bytes.buffer);
        view.setBigUint64(0, unsignedNumber(handle, "句柄"), true);
        view.setBigUint64(8, unsignedNumber(offset, "偏移"), true);
        view.setBigUint64(16, unsignedNumber(count, "个数"), true);
        return bytes;
      }

      /** ZXD2 控制载荷：u8 op、u8 queue、u8 targetQueue、u8 reserved、u32 value、4 字节保留。 */
      export function encodeNasControlPayload(op: number, queue: number, targetQueue: number, value: number): Uint8Array<ArrayBuffer> {
        if (!Number.isInteger(op) || op < 1 || op > 4
            || !Number.isInteger(queue) || queue < 1 || queue > 8
            || !Number.isInteger(targetQueue) || targetQueue < 0 || targetQueue > 8
            || !Number.isInteger(value) || value < 0 || value > 0xffffffff) {
          fail("控制载荷参数不合法");
        }
        const bytes = new Uint8Array(16);
        const view = new DataView(bytes.buffer);
        view.setUint8(0, op);
        view.setUint8(1, queue);
        view.setUint8(2, targetQueue);
        view.setUint32(4, value, true);
        return bytes;
      }

      export function decodeNasControlPayload(payload: Uint8Array<ArrayBuffer>): {
        readonly op: number;
        readonly queue: number;
        readonly targetQueue: number;
        readonly value: number;
      } {
        if (payload.length !== 16) {
          fail("控制载荷不是 16 个八位组");
        }
        const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
        return {
          op: view.getUint8(0),
          queue: view.getUint8(1),
          targetQueue: view.getUint8(2),
          value: view.getUint32(4, true),
        };
      }

      /** ZXD2 SQ 的 12 个字（96 B）。 */
      export interface NasZxd2Sq {
        readonly endpoint: bigint;
        readonly generation: bigint;
        readonly queue: bigint;
        readonly tag: bigint;
        readonly op: bigint;
        readonly object?: bigint;
        readonly inPtr?: bigint;
        readonly inCount?: bigint;
        readonly outPtr?: bigint;
        readonly outCount?: bigint;
        readonly deadline?: bigint;
        readonly reply?: bigint;
      }

      export interface NasZxd2Cq {
        readonly endpoint: bigint;
        readonly generation: bigint;
        readonly queue: bigint;
        readonly tag: bigint;
        readonly status: bigint;
        readonly used: bigint;
        readonly detail: bigint;
        readonly timestamp: bigint;
      }

      function zxd2U64(value: bigint | number | undefined, name: string): bigint {
        const out = typeof value === "bigint"
          ? value
          : typeof value === "number" && Number.isSafeInteger(value)
            ? BigInt(value)
            : null;
        if (out === null || out < 0n || out > 0xffffffffffffffffn) {
          fail(`${name} 不在 u64 范围内`);
        }
        return out;
      }

      function zxd2Positive(value: bigint | number | undefined, name: string): bigint {
        const out = zxd2U64(value, name);
        if (out === 0n) {
          fail(`${name} 必须为正`);
        }
        return out;
      }

      export function encodeNasZxd2Sq(entry: NasZxd2Sq): Uint8Array<ArrayBuffer> {
        const bytes = new Uint8Array(96);
        const view = new DataView(bytes.buffer);
        view.setBigUint64(0, zxd2Positive(entry.endpoint, "endpoint"), true);
        view.setBigUint64(8, zxd2Positive(entry.generation, "generation"), true);
        view.setBigUint64(16, zxd2U64(entry.queue, "queue"), true);
        view.setBigUint64(24, zxd2Positive(entry.tag, "tag"), true);
        view.setBigUint64(32, zxd2U64(entry.op, "op"), true);
        view.setBigUint64(40, zxd2U64(entry.object ?? 0n, "object"), true);
        view.setBigUint64(48, zxd2U64(entry.inPtr ?? 0n, "inPtr"), true);
        view.setBigUint64(56, zxd2U64(entry.inCount ?? 0n, "inCount"), true);
        view.setBigUint64(64, zxd2U64(entry.outPtr ?? 0n, "outPtr"), true);
        view.setBigUint64(72, zxd2U64(entry.outCount ?? 0n, "outCount"), true);
        view.setBigUint64(80, zxd2U64(entry.deadline ?? 0n, "deadline"), true);
        view.setBigUint64(88, zxd2U64(entry.reply ?? 0n, "reply"), true);
        return bytes;
      }

      export function decodeNasZxd2Cq(payload: Uint8Array<ArrayBuffer>): NasZxd2Cq {
        if (payload.length !== 64) {
          fail("CQ 不是 64 个八位组");
        }
        const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
        return {
          endpoint: view.getBigUint64(0, true),
          generation: view.getBigUint64(8, true),
          queue: view.getBigUint64(16, true),
          tag: view.getBigUint64(24, true),
          status: view.getBigUint64(32, true),
          used: view.getBigUint64(40, true),
          detail: view.getBigUint64(48, true),
          timestamp: view.getBigUint64(56, true),
        };
      }

      /**
       * 远端提交：u64 总字节数、96 B SQ、输入长度、输出容量和实际输入。
       * 本地指针与 reply 必须为零。
       */
      export function encodeNasRemoteSubmit(
        entry: NasZxd2Sq,
        inputs: readonly Uint8Array[] = [],
        outputs: readonly (bigint | number)[] = [],
      ): Uint8Array<ArrayBuffer> {
        if (zxd2U64(entry.inPtr ?? 0n, "inPtr") !== 0n
          || zxd2U64(entry.outPtr ?? 0n, "outPtr") !== 0n
          || zxd2U64(entry.reply ?? 0n, "reply") !== 0n) {
          fail("远端提交不能带本地指针或 reply");
        }
        if (inputs.length > 4096 || outputs.length > 4096) {
          fail("向量表条数超出范围");
        }
        const sq = encodeNasZxd2Sq({
          ...entry,
          inPtr: 0n,
          outPtr: 0n,
          reply: 0n,
          inCount: BigInt(inputs.length),
          outCount: BigInt(outputs.length),
        });
        const totalInput = inputs.reduce((sum, input) => sum + input.length, 0);
        const bodyBytes = 96 + inputs.length * 8 + outputs.length * 8 + totalInput;
        const bytes = new Uint8Array(8 + bodyBytes);
        const view = new DataView(bytes.buffer);
        view.setBigUint64(0, BigInt(bodyBytes), true);
        bytes.set(sq, 8);
        let at = 8 + 96;
        for (const input of inputs) {
          view.setBigUint64(at, BigInt(input.length), true);
          at += 8;
        }
        for (const output of outputs) {
          view.setBigUint64(at, zxd2U64(output, "输出容量"), true);
          at += 8;
        }
        for (const input of inputs) {
          bytes.set(input, at);
          at += input.length;
        }
        return bytes;
      }

      /** 远端响应：64 B CQ 加 used 个八位组结果。 */
      export function decodeNasRemoteCompletion(payload: Uint8Array<ArrayBuffer>): {
        readonly cq: NasZxd2Cq;
        readonly result: Uint8Array<ArrayBuffer>;
      } {
        if (payload.length < 64) {
          fail("远端响应不到 64 B");
        }
        const cq = decodeNasZxd2Cq(payload.subarray(0, 64));
        const used = Number(cq.used);
        if (!Number.isSafeInteger(used) || used < 0 || 64 + used !== payload.length) {
          fail("CQ 的 used 与实际结果长度不符");
        }
        return { cq, result: payload.subarray(64) };
      }

      /** 应答载荷：u8 状态加原始答复或数据。失败答复不带正文。 */
      export function decodeNasBinaryReply(payload: Uint8Array<ArrayBuffer>): NasBinaryReply {
        const status = payload[0];
        if (status === undefined) {
          fail("应答没有状态八位组");
        }
        if (status !== 0 && payload.length !== 1) {
          fail("失败应答带多余正文");
        }
        return { status, bytes: payload.subarray(1) };
      }
    }
  }
}
