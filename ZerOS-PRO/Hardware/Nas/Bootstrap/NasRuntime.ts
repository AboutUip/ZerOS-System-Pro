/**
 * @module ZerOS.Hardware.Nas.NasRuntime
 * @description ZNP2 会话与参考服务
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 把 8 个八位组收成一次路径或文件操作。
 * 需要服务时用一条 WebSocket 询问官方 Node 进程。服务没启动只返回未就绪。
 * 句柄表在服务进程里，不在客程序的地址空间里。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 会话
 *   3. 交换
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as ConfigRoot } from "../Config/NasConfig";
import { ZerOS as KindRoot } from "../Enum/NasKind";
import { ZerOS as OpcodeRoot } from "../Enum/NasOpcode";
import { ZerOS as StatusRoot } from "../Enum/NasStatus";
import { ZerOS as VerbRoot } from "../Enum/NasVerb";
import { pageNasEndpoint, takeNasLaunch } from "./NasLaunch";
import { ZerOS as FrameRoot } from "../Structure/NasFrame";
import type { ZerOS as MessageRoot } from "../Structure/NasMessage";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Nas {
      const WordOctets = ConfigRoot.Hardware.Nas.NasConfig.WordOctets;
      const PathMax = ConfigRoot.Hardware.Nas.NasConfig.PathMax;
      const TransferCeil = ConfigRoot.Hardware.Nas.NasConfig.TransferCeil;
      const HandleIdMax = ConfigRoot.Hardware.Nas.NasConfig.HandleIdMax;
      const StageMax = ConfigRoot.Hardware.Nas.NasConfig.StageMax;
      const ServiceUrl = ConfigRoot.Hardware.Nas.NasConfig.ServiceUrl;
      const ServiceTimeoutMs = ConfigRoot.Hardware.Nas.NasConfig.ServiceTimeoutMs;
      const ModeRead = ConfigRoot.Hardware.Nas.NasConfig.ModeRead;
      const ModeWrite = ConfigRoot.Hardware.Nas.NasConfig.ModeWrite;
      const ModeAppend = ConfigRoot.Hardware.Nas.NasConfig.ModeAppend;
      const NasKindFile = KindRoot.Hardware.Nas.NasKindFile;
      const NasKindDirectory = KindRoot.Hardware.Nas.NasKindDirectory;
      const NasOpcodeReset = OpcodeRoot.Hardware.Nas.NasOpcodeReset;
      const NasOpcodePathAppend = OpcodeRoot.Hardware.Nas.NasOpcodePathAppend;
      const NasOpcodePathKeep = OpcodeRoot.Hardware.Nas.NasOpcodePathKeep;
      const NasOpcodeSetHandle = OpcodeRoot.Hardware.Nas.NasOpcodeSetHandle;
      const NasOpcodeSetRange = OpcodeRoot.Hardware.Nas.NasOpcodeSetRange;
      const NasOpcodeStage = OpcodeRoot.Hardware.Nas.NasOpcodeStage;
      const NasOpcodeExec = OpcodeRoot.Hardware.Nas.NasOpcodeExec;
      const NasOpcodePull = OpcodeRoot.Hardware.Nas.NasOpcodePull;
      const NasOpcodeBegin = OpcodeRoot.Hardware.Nas.NasOpcodeBegin;
      const NasOpcodeEnd = OpcodeRoot.Hardware.Nas.NasOpcodeEnd;
      const NasStatusOk = StatusRoot.Hardware.Nas.NasStatusOk;
      const NasStatusNotReady = StatusRoot.Hardware.Nas.NasStatusNotReady;
      const NasStatusBadHandle = StatusRoot.Hardware.Nas.NasStatusBadHandle;
      const NasStatusBadName = StatusRoot.Hardware.Nas.NasStatusBadName;
      const NasStatusTooLong = StatusRoot.Hardware.Nas.NasStatusTooLong;
      const NasStatusIo = StatusRoot.Hardware.Nas.NasStatusIo;
      const NasStatusBusy = StatusRoot.Hardware.Nas.NasStatusBusy;
      const NasStatusNoSession = StatusRoot.Hardware.Nas.NasStatusNoSession;
      const NasStatusExists = StatusRoot.Hardware.Nas.NasStatusExists;
      const NasStatusBadArgument = StatusRoot.Hardware.Nas.NasStatusBadArgument;
      const NasStatusLost = StatusRoot.Hardware.Nas.NasStatusLost;
      const NasVerbStat = VerbRoot.Hardware.Nas.NasVerbStat;
      const NasVerbStat64 = VerbRoot.Hardware.Nas.NasVerbStat64;
      const NasVerbList = VerbRoot.Hardware.Nas.NasVerbList;
      const NasVerbRelease = VerbRoot.Hardware.Nas.NasVerbRelease;
      const NasVerbOpen = VerbRoot.Hardware.Nas.NasVerbOpen;
      const NasVerbClose = VerbRoot.Hardware.Nas.NasVerbClose;
      const NasVerbRead = VerbRoot.Hardware.Nas.NasVerbRead;
      const NasVerbWrite = VerbRoot.Hardware.Nas.NasVerbWrite;
      const NasVerbWrite64 = VerbRoot.Hardware.Nas.NasVerbWrite64;
      const NasVerbMkdir = VerbRoot.Hardware.Nas.NasVerbMkdir;
      const NasVerbRemove = VerbRoot.Hardware.Nas.NasVerbRemove;
      const NasVerbRename = VerbRoot.Hardware.Nas.NasVerbRename;
      const NasVerbReaddir = VerbRoot.Hardware.Nas.NasVerbReaddir;
      const NasVerbUtime = VerbRoot.Hardware.Nas.NasVerbUtime;
      const NasVerbMeta = VerbRoot.Hardware.Nas.NasVerbMeta;
      const NasVerbSpace = VerbRoot.Hardware.Nas.NasVerbSpace;
      const NasVerbStatx = VerbRoot.Hardware.Nas.NasVerbStatx;
      const NasVerbGetxattr = VerbRoot.Hardware.Nas.NasVerbGetxattr;
      const NasVerbSetxattr = VerbRoot.Hardware.Nas.NasVerbSetxattr;
      const NasVerbListxattr = VerbRoot.Hardware.Nas.NasVerbListxattr;
      const NasVerbRemovexattr = VerbRoot.Hardware.Nas.NasVerbRemovexattr;
      const NasVerbWire = VerbRoot.Hardware.Nas.NasVerbWire;
      const NasFrameKindOffer = FrameRoot.Hardware.Nas.NasFrameKindOffer;
      const NasFrameKindCarry = FrameRoot.Hardware.Nas.NasFrameKindCarry;
      const NasFrameKindControl = FrameRoot.Hardware.Nas.NasFrameKindControl;
      const NasFrameKindQueue = FrameRoot.Hardware.Nas.NasFrameKindQueue;
      const encodeNasFrame = FrameRoot.Hardware.Nas.encodeNasFrame;
      const decodeNasFrame = FrameRoot.Hardware.Nas.decodeNasFrame;
      const encodeNasOfferFrame = FrameRoot.Hardware.Nas.encodeNasOfferFrame;
      const encodeNasOfferFrameInto = FrameRoot.Hardware.Nas.encodeNasOfferFrameInto;
      const encodeNasCarryPayload = FrameRoot.Hardware.Nas.encodeNasCarryPayload;
      const encodeNasControlPayload = FrameRoot.Hardware.Nas.encodeNasControlPayload;
      const encodeNasRemoteSubmit = FrameRoot.Hardware.Nas.encodeNasRemoteSubmit;
      const decodeNasRemoteCompletion = FrameRoot.Hardware.Nas.decodeNasRemoteCompletion;
      const decodeNasBinaryReply = FrameRoot.Hardware.Nas.decodeNasBinaryReply;
      const runtimePrefix = "[ZerOS.Hardware.Nas.NasRuntime]";

      type NasRequest = MessageRoot.Hardware.Nas.NasRequest;
      type NasReply = MessageRoot.Hardware.Nas.NasReply;
      type NasBinaryReply = FrameRoot.Hardware.Nas.NasBinaryReply;

      /** 一次规划。reject 不改会话。fetch 才询问服务。 */
      interface NasPlan {
        readonly kind: "local" | "reject" | "fetch";
        readonly status: number;
        readonly request: NasRequest;
      }

      interface NasSession {
        locked: boolean;
        builder: number[];
        path0: number[];
        path1: number[];
        handle: number;
        offset: number;
        length: number;
        stage: number[];
        result: Uint8Array;
        pullAt: number;
        execStatus: number;
      }

      const live = blankSession();

      /* 小读自动合并：一次读取把同句柄的窗口提前取回并缓存，顺序小读命中时不再发
         CARRY。写/打开/关闭/改名等会改文件的操作清除缓存，避免读到过期字节。 */
      const ReadAheadOctets = ConfigRoot.Hardware.Nas.NasConfig.TransferFloor;
      const ReadAheadWindowOctets = ReadAheadOctets * 4;
      const ReadAheadAlign = 4096;
      /* 缓存只影响往返次数，不承担正确性：限制在途窗口数避免多句柄顺序读占满宿主堆。 */
      const ReadCacheWindows = 16;
      interface ReadCacheEntry {
        readonly start: number;
        readonly requested: number;
        readonly bytes: Uint8Array;
      }
      const readCache = new Map<number, ReadCacheEntry>();
      let readCacheHits = 0;
      let readCacheMisses = 0;
      let readCacheFetches = 0;
      let readCacheBytesServed = 0;
      let readCacheEvictions = 0;

      function invalidateReadCache(): void {
        readCache.clear();
      }

      export function resetReadCache(): void {
        readCache.clear();
        readCacheHits = 0;
        readCacheMisses = 0;
        readCacheFetches = 0;
        readCacheBytesServed = 0;
        readCacheEvictions = 0;
      }

      export function readCacheStats(): {
        readonly hits: number;
        readonly misses: number;
        readonly fetches: number;
        readonly bytesServed: number;
        readonly cachedHandles: number;
        readonly evictions: number;
      } {
        return {
          hits: readCacheHits,
          misses: readCacheMisses,
          fetches: readCacheFetches,
          bytesServed: readCacheBytesServed,
          cachedHandles: readCache.size,
          evictions: readCacheEvictions,
        };
      }

      function readPlan(offset: number, count: number): { readonly start: number; readonly bytes: number } {
        if (count > ReadAheadOctets || offset > Number.MAX_SAFE_INTEGER - ReadAheadWindowOctets * 2) {
          return { start: offset, bytes: count };
        }
        const aligned = Math.floor(offset / ReadAheadAlign) * ReadAheadAlign;
        let end = aligned + ReadAheadWindowOctets;
        if (end < offset + count) end = offset + count;
        if (end - aligned > TransferCeil) return { start: offset, bytes: count };
        return { start: aligned, bytes: end - aligned };
      }

      function readCacheLookup(handle: number, offset: number, count: number): Uint8Array | null {
        const entry = readCache.get(handle);
        if (entry === undefined) return null;
        const rel = offset - entry.start;
        if (rel < 0 || rel >= entry.bytes.length) return null;
        if (rel + count > entry.bytes.length && entry.bytes.length === entry.requested) return null;
        const take = Math.min(count, entry.bytes.length - rel);
        if (take < 0) return null;
        readCache.delete(handle);
        readCache.set(handle, entry);
        readCacheHits += 1;
        readCacheBytesServed += take;
        return entry.bytes.subarray(rel, rel + take);
      }

      function readCacheStore(handle: number, requestedOffset: number, requestedCount: number, fetchStart: number, fetchCount: number, bytes: Uint8Array): Uint8Array | null {
        if (bytes.length > fetchCount) return null;
        if (bytes.length > 0) {
          if (!readCache.has(handle) && readCache.size >= ReadCacheWindows) {
            const oldest = readCache.keys().next().value;
            if (oldest !== undefined) {
              readCache.delete(oldest);
              readCacheEvictions += 1;
            }
          }
          readCache.set(handle, { start: fetchStart, requested: fetchCount, bytes });
        }
        const rel = requestedOffset - fetchStart;
        if (rel < 0 || rel >= bytes.length) return new Uint8Array(0);
        const take = Math.min(requestedCount, bytes.length - rel);
        readCacheBytesServed += take;
        return bytes.subarray(rel, rel + take);
      }

      function fail(message: string): never {
        throw new Error(`${runtimePrefix} ${message}`);
      }

      function blankSession(): NasSession {
        return {
          locked: false,
          builder: [],
          path0: [],
          path1: [],
          handle: 0,
          offset: 0,
          length: 0,
          stage: [],
          result: new Uint8Array(0),
          pullAt: 0,
          execStatus: 0,
        };
      }

      function emptyRequest(): NasRequest {
        return {
          op: "",
          path: "",
          from: "",
          to: "",
          handle: 0,
          mode: 0,
          offset: 0,
          length: 0,
          index: 0,
          dataBytes: new Uint8Array(0),
          limit: 0,
          snapshot: 0,
          cursor: 0,
        };
      }

      function wipe(session: NasSession): void {
        session.locked = false;
        session.builder = [];
        session.path0 = [];
        session.path1 = [];
        session.handle = 0;
        session.offset = 0;
        session.length = 0;
        session.stage = [];
        session.result = new Uint8Array(0);
        session.pullAt = 0;
        session.execStatus = 0;
      }

      function word(status: number, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0, b7 = 0): Uint8Array {
        return Uint8Array.of(status & 255, b1 & 255, b2 & 255, b3 & 255, b4 & 255, b5 & 255, b6 & 255, b7 & 255);
      }

      function octetOf(value: number, place: number): number {
        return Math.trunc(value / 256 ** place) & 255;
      }

      function u16(low: number, high: number): number {
        return (low & 255) + (high & 255) * 256;
      }

      function u32(b0: number, b1: number, b2: number, b3: number): number {
        return (b0 & 255) + (b1 & 255) * 256 + (b2 & 255) * 65536 + (b3 & 255) * 16777216;
      }

      function s64(octets: ArrayLike<number>, at: number): number {
        let value = 0n;
        for (let index = 0; index < 8; index += 1) {
          value |= BigInt((octets[at + index] ?? 0) & 255) << BigInt(index * 8);
        }
        if (value >= 9223372036854775808n) value -= 18446744073709551616n;
        return Number(value);
      }

      function requireWord(direction: number, payload: Uint8Array): void {
        if (direction !== 0) {
          fail("交换方向不是 0");
        }
        if (payload.length !== WordOctets) {
          fail("载荷不是 8 个八位组");
        }
      }

      function textFromOctets(octets: readonly number[]): string | null {
        try {
          return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(octets));
        } catch {
          return null;
        }
      }

      /**
       * 服务类操作若不能发出，返回状态码。
       * 能发出时返回 null。不修改会话。
       */
      function serviceFault(session: NasSession, payload: Uint8Array): number | null {
        const opcode = payload[0] ?? 0;
        if (opcode === NasOpcodeReset) {
          return null;
        }
        if (!session.locked) {
          return NasStatusNoSession;
        }
        const verb = payload[1] ?? 0;
        if (
          verb !== NasVerbStat
          && verb !== NasVerbOpen
          && verb !== NasVerbClose
          && verb !== NasVerbRead
          && verb !== NasVerbWrite
          && verb !== NasVerbMkdir
          && verb !== NasVerbRemove
          && verb !== NasVerbRename
          && verb !== NasVerbReaddir
          && verb !== NasVerbUtime
          && verb !== NasVerbMeta
          && verb !== NasVerbSpace
        ) {
          return NasStatusBadArgument;
        }
        const mode = payload[2] ?? 0;
        if (verb === NasVerbOpen && (mode < ModeRead || mode > ModeAppend)) {
          return NasStatusBadArgument;
        }
        if (verb === NasVerbRead || verb === NasVerbWrite || verb === NasVerbClose) {
          if (session.handle < 1) {
            return NasStatusBadHandle;
          }
        }
        /* 成功长度只有 16 位。更长的阶段报 7，不发给服务，树不动。 */
        if (verb === NasVerbWrite && session.stage.length > StageMax) {
          return NasStatusTooLong;
        }
        if (verb === NasVerbStat || verb === NasVerbOpen || verb === NasVerbMkdir || verb === NasVerbRemove || verb === NasVerbReaddir || verb === NasVerbUtime) {
          if (textFromOctets(session.path0) === null) {
            return NasStatusBadName;
          }
        }
        if (verb === NasVerbUtime && session.stage.length !== 16) {
          return NasStatusBadArgument;
        }
        if (verb === NasVerbRename) {
          if (textFromOctets(session.path0) === null || textFromOctets(session.path1) === null) {
            return NasStatusBadName;
          }
        }
        return null;
      }

      function buildRequest(session: NasSession, payload: Uint8Array): NasRequest {
        const opcode = payload[0] ?? 0;
        if (opcode === NasOpcodeReset) {
          return { ...emptyRequest(), op: "ping" };
        }
        const verb = payload[1] ?? 0;
        const mode = payload[2] ?? 0;
        const path0 = textFromOctets(session.path0) ?? "";
        const path1 = textFromOctets(session.path1) ?? "";
        if (verb === NasVerbStat) {
          return { ...emptyRequest(), op: "stat", path: path0 };
        }
        if (verb === NasVerbOpen) {
          return { ...emptyRequest(), op: "open", path: path0, mode };
        }
        if (verb === NasVerbClose) {
          return { ...emptyRequest(), op: "close", handle: session.handle };
        }
        if (verb === NasVerbRead) {
          return { ...emptyRequest(), op: "read", handle: session.handle, offset: session.offset, length: session.length };
        }
        if (verb === NasVerbWrite) {
          return {
            ...emptyRequest(),
            op: "write",
            handle: session.handle,
            offset: session.offset,
            length: session.stage.length,
            dataBytes: Uint8Array.from(session.stage),
          };
        }
        if (verb === NasVerbMkdir) {
          return { ...emptyRequest(), op: "mkdir", path: path0 };
        }
        if (verb === NasVerbRemove) {
          return { ...emptyRequest(), op: "remove", path: path0 };
        }
        if (verb === NasVerbRename) {
          return { ...emptyRequest(), op: "rename", from: path0, to: path1 };
        }
        if (verb === NasVerbUtime) {
          return {
            ...emptyRequest(),
            op: "utime",
            path: path0,
            offset: s64(session.stage, 0),
            length: s64(session.stage, 8),
          };
        }
        if (verb === NasVerbSpace) {
          return { ...emptyRequest(), op: "space" };
        }
        /* 列目录：头 8 字节里带起始下标和应答预算，按预算一次回一批。 */
        const readStart = u32(payload[2] ?? 0, payload[3] ?? 0, payload[4] ?? 0, payload[5] ?? 0);
        const readSpan = u16(payload[6] ?? 0, payload[7] ?? 0);
        return {
          ...emptyRequest(),
          op: "readdir",
          path: path0,
          index: readStart > 0 ? readStart : session.offset,
          limit: readSpan,
        };
      }

      function applyExec(session: NasSession, payload: Uint8Array, fetched: NasReply): Uint8Array {
        const verb = payload[1] ?? 0;
        session.stage = [];
        session.result = new Uint8Array(0);
        session.pullAt = 0;
        session.execStatus = fetched.status;
        if (fetched.status !== NasStatusOk) {
          return word(fetched.status);
        }
        if (verb === NasVerbStat) {
          if (!Number.isInteger(fetched.size) || fetched.size < 0 || fetched.size > 0xffffffff) {
            session.execStatus = NasStatusTooLong;
            return word(NasStatusTooLong);
          }
          if (fetched.kind !== NasKindFile && fetched.kind !== NasKindDirectory) {
            session.execStatus = NasStatusIo;
            return word(NasStatusIo);
          }
          return word(
            NasStatusOk,
            fetched.kind,
            octetOf(fetched.size, 0),
            octetOf(fetched.size, 1),
            octetOf(fetched.size, 2),
            octetOf(fetched.size, 3),
          );
        }
        if (verb === NasVerbOpen) {
          if (!Number.isInteger(fetched.handle) || fetched.handle < 1 || fetched.handle > HandleIdMax) {
            session.execStatus = NasStatusIo;
            return word(NasStatusIo);
          }
          return word(NasStatusOk, 0, octetOf(fetched.handle, 0), octetOf(fetched.handle, 1));
        }
        if (verb === NasVerbRead) {
          const bytes = fetched.dataBytes;
          if (!(bytes instanceof Uint8Array) || bytes.length > TransferCeil) {
            session.execStatus = NasStatusIo;
            return word(NasStatusIo);
          }
          session.result = bytes;
          session.execStatus = NasStatusOk;
          return word(NasStatusOk, 0, octetOf(bytes.length, 0), octetOf(bytes.length, 1));
        }
        if (verb === NasVerbWrite) {
          const written = fetched.length;
          if (!Number.isInteger(written) || written < 0 || written > TransferCeil) {
            session.execStatus = NasStatusIo;
            return word(NasStatusIo);
          }
          return word(NasStatusOk, 0, octetOf(written, 0), octetOf(written, 1));
        }
        if (verb === NasVerbReaddir) {
          let bytes: Uint8Array;
          if (fetched.dataBytes instanceof Uint8Array && fetched.dataBytes.length > 0) {
            bytes = fetched.dataBytes;
            if (Number.isInteger(fetched.length) && bytes.length !== fetched.length) {
              session.execStatus = NasStatusIo;
              return word(NasStatusIo);
            }
          } else {
            try {
              bytes = new TextEncoder().encode(fetched.name);
            } catch {
              session.execStatus = NasStatusIo;
              return word(NasStatusIo);
            }
          }
          if (bytes.length < 1 || bytes.length > 65535) {
            session.execStatus = NasStatusTooLong;
            return word(NasStatusTooLong);
          }
          session.result = bytes;
          session.execStatus = NasStatusOk;
          return word(NasStatusOk, 0, octetOf(bytes.length, 0), octetOf(bytes.length, 1));
        }
        return word(NasStatusOk);
      }

      function acceptLocal(session: NasSession, payload: Uint8Array): Uint8Array {
        const opcode = payload[0] ?? 0;
        if (opcode === NasOpcodeBegin) {
          if (session.locked) {
            return word(NasStatusBusy);
          }
          wipe(session);
          session.locked = true;
          return word(NasStatusOk);
        }
        if (opcode === NasOpcodeEnd) {
          session.locked = false;
          return word(NasStatusOk);
        }
        if (opcode === NasOpcodePull) {
          if (!session.locked) {
            return word(NasStatusNoSession);
          }
          if (session.execStatus !== NasStatusOk && session.result.length === 0) {
            return word(session.execStatus);
          }
          const amount = Math.min(6, session.result.length - session.pullAt);
          const packed = word(NasStatusOk, amount);
          for (let index = 0; index < amount; index += 1) {
            packed[index + 2] = session.result[session.pullAt + index] ?? 0;
          }
          session.pullAt += amount;
          return packed;
        }
        if (!session.locked) {
          return word(NasStatusNoSession);
        }
        if (opcode === NasOpcodePathAppend || opcode === NasOpcodeStage) {
          const count = payload[1] ?? 0;
          if (!Number.isInteger(count) || count < 1 || count > 6) {
            return word(NasStatusBadArgument);
          }
          const target = opcode === NasOpcodePathAppend ? session.builder : session.stage;
          const limit = opcode === NasOpcodePathAppend ? PathMax : StageMax;
          if (target.length + count > limit) {
            return word(NasStatusTooLong);
          }
          const chunk: number[] = [];
          for (let index = 0; index < count; index += 1) {
            const unit = payload[index + 2] ?? 0;
            if (opcode === NasOpcodePathAppend && (unit === 0 || unit === 0x5c || unit === 0x3a)) {
              return word(NasStatusBadName);
            }
            chunk.push(unit);
          }
          for (const unit of chunk) {
            target.push(unit);
          }
          return word(NasStatusOk);
        }
        if (opcode === NasOpcodePathKeep) {
          const slot = payload[1] ?? 0;
          if (slot !== 0 && slot !== 1) {
            return word(NasStatusBadArgument);
          }
          const copy = session.builder.slice();
          if (slot === 0) {
            session.path0 = copy;
          } else {
            session.path1 = copy;
          }
          session.builder = [];
          return word(NasStatusOk);
        }
        if (opcode === NasOpcodeSetHandle) {
          session.handle = u16(payload[1] ?? 0, payload[2] ?? 0);
          return word(NasStatusOk);
        }
        if (opcode === NasOpcodeSetRange) {
          const length = u16(payload[5] ?? 0, payload[6] ?? 0);
          if (length > TransferCeil) {
            return word(NasStatusTooLong);
          }
          session.offset = u32(payload[1] ?? 0, payload[2] ?? 0, payload[3] ?? 0, payload[4] ?? 0);
          session.length = length;
          return word(NasStatusOk);
        }
        return word(NasStatusBadArgument);
      }

      function acceptNasWord(session: NasSession, direction: number, payload: Uint8Array, fetched: NasReply | null): Uint8Array {
        requireWord(direction, payload);
        const opcode = payload[0] ?? 0;
        if (opcode === NasOpcodeReset) {
          const status = fetched === null ? NasStatusNotReady : fetched.status;
          wipe(session);
          return word(status === NasStatusOk ? NasStatusOk : status);
        }
        if (opcode === NasOpcodeExec) {
          const fault = serviceFault(session, payload);
          if (fault !== null) {
            return word(fault);
          }
          if (fetched === null) {
            return word(NasStatusNotReady);
          }
          return applyExec(session, payload, fetched);
        }
        return acceptLocal(session, payload);
      }

      /**
       * 规划这一字要不要询问服务。
       * 不修改会话。方向或长度不合法时抛出，那是交换失败。
       */
      export function planNasWord(session: NasSession, direction: number, payload: Uint8Array): NasPlan {
        requireWord(direction, payload);
        const opcode = payload[0] ?? 0;
        if (opcode !== NasOpcodeReset && opcode !== NasOpcodeExec) {
          return { kind: "local", status: NasStatusOk, request: emptyRequest() };
        }
        const fault = serviceFault(session, payload);
        if (fault !== null) {
          return { kind: "reject", status: fault, request: emptyRequest() };
        }
        return { kind: "fetch", status: NasStatusOk, request: buildRequest(session, payload) };
      }

      /**
       * 用已经拿到的服务答复推进一份独立会话。
       * fetched 为 null 表示服务没有应答。自检使用它，不访问网络。
       */
      export function exchangePrepared(
        session: NasSession,
        direction: number,
        payload: Uint8Array,
        fetched: NasReply | null,
      ): Uint8Array {
        const plan = planNasWord(session, direction, payload);
        if (plan.kind === "reject") {
          return word(plan.status);
        }
        return acceptNasWord(session, direction, payload, plan.kind === "fetch" ? fetched : null);
      }

      /** 新的一份会话，与引导后那份实时会话分开。 */
      export function createNasSession(): NasSession {
        return blankSession();
      }

      /**
       * 正在等服务答复的一笔。超时和断开都只结算一次。
       * 请求共用这一条 FIFO：服务按收到的顺序回，先挂上的 waiter 收先到的那一帧，
       * 再核对 kind/tag；文本帧在服务端按 1003 关闭，不进入答复链。
       */
      interface NasWaiterBase {
        done: boolean;
        readonly tag: bigint;
        readonly reject: (error: Error) => void;
        readonly timer: ReturnType<typeof setTimeout>;
      }

      interface NasBinaryWaiter extends NasWaiterBase {
        readonly binary: true;
        readonly raw?: false;
        readonly kind: number;
        readonly accept: (reply: NasBinaryReply) => void;
      }

      interface NasRawWaiter extends NasWaiterBase {
        readonly binary: true;
        readonly raw: true;
        readonly kind: number;
        readonly accept: (payload: Uint8Array<ArrayBuffer>) => void;
      }

      type NasWaiter = NasBinaryWaiter | NasRawWaiter;

      /** 已经打开的那条连接。断开后清空，下一笔再连。 */
      let serviceUrl: string = pageNasEndpoint() ?? ServiceUrl;
      let launch = takeNasLaunch();
      let supervisorProtocol: string | undefined;
      let nasSocket: WebSocket | null = null;

      /** 正在握手的那一次。避免两笔同时各开一条。 */
      let nasOpening: Promise<WebSocket> | null = null;

      /** 按送出顺序等答复。服务也按这个顺序回。 */
      const nasWaiters: NasWaiter[] = [];

      /** NAS 会话诊断：请求号、答复、超时和最近一次操作。 */
      let nasRequestSeq = 0;
      let nasReplies = 0;
      let nasTimeouts = 0;
      let nasLastRequestId = 0;
      let nasLastOp = "";
      let nasLastPath = "";

      export interface NasDiagnostics {
        readonly Requests: number;
        readonly Replies: number;
        readonly Timeouts: number;
        readonly LastRequestId: number;
        readonly LastOp: string;
        readonly LastPath: string;
      }

      export function nasDiagnostics(): NasDiagnostics {
        return {
          Requests: nasRequestSeq,
          Replies: nasReplies,
          Timeouts: nasTimeouts,
          LastRequestId: nasLastRequestId,
          LastOp: nasLastOp,
          LastPath: nasLastPath,
        };
      }

      /** 大块传输的超时按字节数增长，不再被固定 3 秒卡死。 */
      export function nasTimeoutForBytes(bytes: number, baseMs: number = ServiceTimeoutMs): number {
        const safe = Number.isFinite(bytes) && bytes > 0 ? Math.ceil(bytes) : 0;
        return baseMs + Math.ceil(safe / (4 * 1024 * 1024)) * 1000;
      }

      /** 二进制帧的标号。从 1 起，回绕时跳过 0（0 留给坏帧回显）。 */
      let frameTag = 0n;

      function nextFrameTag(): bigint {
        frameTag = (frameTag + 1n) & 0xffffffffffffffffn;
        if (frameTag === 0n) {
          frameTag = 1n;
        }
        return frameTag;
      }

      function finishWaiter(waiter: NasWaiter): void {
        if (waiter.done) {
          return;
        }
        waiter.done = true;
        clearTimeout(waiter.timer);
        const index = nasWaiters.indexOf(waiter);
        if (index >= 0) {
          nasWaiters.splice(index, 1);
        }
      }

      function rejectWaiter(waiter: NasWaiter, error: Error): void {
        if (waiter.done) {
          return;
        }
        finishWaiter(waiter);
        waiter.reject(error);
      }

      function dropSocket(current: WebSocket): void {
        if (nasSocket !== current) return;
        nasSocket = null;
        invalidateReadCache();
        const pending = nasWaiters.splice(0, nasWaiters.length);
        const error = new Error(`${runtimePrefix} 服务没有应答`);
        for (const waiter of pending) {
          rejectWaiter(waiter, error);
        }
      }

      /** 关掉当前连接，并让在途等待项按未应答结束。 */
      export function closeNasService(): void {
        invalidateReadCache();
        launch = undefined;
        supervisorProtocol = undefined;
        nasOpening = null;
        const old = nasSocket;
        nasSocket = null;
        const pending = nasWaiters.splice(0, nasWaiters.length);
        const error = new Error(`${runtimePrefix} 服务连接已关闭`);
        for (const waiter of pending) {
          rejectWaiter(waiter, error);
        }
        if (old !== null) {
          old.close();
        }
      }

      /** 测试或替代服务可以换 URL；换址会关掉旧连接和旧等待项。 */
      export function setNasServiceUrl(url: string, grant?: string): void {
        if (typeof url !== "string" || !url.startsWith("ws://")) {
          fail("NAS URL 不是 ws://");
        }
        closeNasService();
        serviceUrl = url;
        supervisorProtocol = grant;
      }

      /**
       * 连上参考服务。
       * 已经开着就复用。握手超时或失败时，这一笔按未应答处理，不留下半开的套接字。
       */
      function openSocket(): Promise<WebSocket> {
        if (launch !== undefined) {
          const pending = launch;
          return pending.then(binding => {
            if (launch === pending) {
              if (!/^ws:\/\/127\.0\.0\.1:[0-9]+\/fs$/u.test(binding.endpoint) || !/^[a-f0-9]{64}$/u.test(binding.grant)) {
                throw new Error(`${runtimePrefix} 服务绑定无效`);
              }
              setNasServiceUrl(binding.endpoint, binding.grant);
            }
            return openSocket();
          });
        }
        if (nasSocket !== null && nasSocket.readyState === WebSocket.OPEN) {
          return Promise.resolve(nasSocket);
        }
        if (nasOpening !== null) {
          return nasOpening;
        }
        const opening = new Promise<WebSocket>((resolve, reject): void => {
          let settled = false;
          const fail = (error: Error): void => {
            if (settled) {
              return;
            }
            settled = true;
            if (nasOpening === opening) {
              nasOpening = null;
            }
            reject(error);
          };
          const grant = supervisorProtocol;
          supervisorProtocol = undefined;
          const socket = grant === undefined ? new WebSocket(serviceUrl) : new WebSocket(serviceUrl, ["zeros-supervisor", grant]);
          /* 二进制帧按 ArrayBuffer 交回；非二进制答复视为类型不符。 */
          socket.binaryType = "arraybuffer";
          const timer = setTimeout((): void => {
            socket.close();
            fail(new Error(`${runtimePrefix} 服务没有应答`));
          }, ServiceTimeoutMs);
          socket.addEventListener("open", (): void => {
            if (settled || nasOpening !== opening || (grant !== undefined && socket.protocol !== "zeros-supervisor")) {
              clearTimeout(timer);
              socket.close();
              fail(new Error(`${runtimePrefix} 服务绑定已失效`));
              return;
            }
            settled = true;
            clearTimeout(timer);
            nasSocket = socket;
            if (nasOpening === opening) {
              nasOpening = null;
            }
            resolve(socket);
          });
          socket.addEventListener("message", (event: MessageEvent): void => {
            if (nasSocket !== socket) return;
            const waiter = nasWaiters.shift();
            if (waiter === undefined) {
              return;
            }
            if (!(event.data instanceof ArrayBuffer)) {
              rejectWaiter(waiter, new Error(`${runtimePrefix} 服务答复类型不符`));
              return;
            }
            let frame;
            try {
              frame = decodeNasFrame(event.data);
            } catch {
              rejectWaiter(waiter, new Error(`${runtimePrefix} 服务答复不完整`));
              return;
            }
            if (frame.kind !== waiter.kind || frame.tag !== waiter.tag) {
              rejectWaiter(waiter, new Error(`${runtimePrefix} 服务答复与请求不对应`));
              return;
            }
            if (waiter.raw === true) {
              finishWaiter(waiter);
              waiter.accept(frame.payload);
              return;
            }
            let reply: NasBinaryReply;
            try {
              reply = decodeNasBinaryReply(frame.payload);
            } catch {
              rejectWaiter(waiter, new Error(`${runtimePrefix} 服务答复不完整`));
              return;
            }
            finishWaiter(waiter);
            waiter.accept(reply);
          });
          socket.addEventListener("close", (): void => {
            clearTimeout(timer);
            fail(new Error(`${runtimePrefix} 服务没有应答`));
            dropSocket(socket);
          });
          socket.addEventListener("error", (): void => {
            fail(new Error(`${runtimePrefix} 服务没有应答`));
          });
        });
        nasOpening = opening;
        return opening;
      }

      function nasReply(status: number, fields: Partial<NasReply> = {}): NasReply {
        return {
          status, kind: 0, size: 0, handle: 0, name: "", dataBytes: new Uint8Array(0),
          length: 0, mtime: Number.NaN, mode: 0, uid: 0, gid: 0, snapshot: 0, next: 0, end: 0,
          ...fields,
        };
      }

      function encodeOfferHead(verb: number, mode = 0, start = 0, span = 0): Uint8Array {
        const bytes = new Uint8Array(8);
        bytes[0] = verb;
        bytes[1] = mode;
        const view = new DataView(bytes.buffer);
        view.setUint32(2, start >>> 0, true);
        view.setUint16(6, span, true);
        return bytes;
      }

      function encodePathBlock(guestPath: string): Uint8Array | null {
        let encoded: Uint8Array;
        try {
          encoded = new TextEncoder().encode(guestPath);
        } catch {
          return null;
        }
        if (encoded.length > PathMax) return null;
        const bytes = new Uint8Array(2 + encoded.length);
        new DataView(bytes.buffer).setUint16(0, encoded.length, true);
        bytes.set(encoded, 2);
        return bytes;
      }

      function joinBytes(...parts: readonly Uint8Array[]): Uint8Array {
        let total = 0;
        for (const part of parts) total += part.length;
        const out = new Uint8Array(total);
        let at = 0;
        for (const part of parts) {
          out.set(part, at);
          at += part.length;
        }
        return out;
      }

      async function carryFetch(handle: number, offset: number, count: number, timeoutMs: number = ServiceTimeoutMs): Promise<{ readonly status: number; readonly bytes: Uint8Array }> {
        const empty = new Uint8Array(0);
        const tag = nextFrameTag();
        try {
          const frame = encodeNasFrame(NasFrameKindCarry, tag, encodeNasCarryPayload(handle, offset, count));
          const reply = await postFrame(frame, tag, NasFrameKindCarry, timeoutMs);
          if (reply.status !== NasStatusOk) return { status: reply.status, bytes: empty };
          if (reply.bytes.length > count) return { status: NasStatusIo, bytes: empty };
          return { status: NasStatusOk, bytes: reply.bytes };
        } catch {
          return { status: NasStatusNotReady, bytes: empty };
        }
      }

      async function carryReadRaw(handle: number, offset: number, count: number, timeoutMs: number = ServiceTimeoutMs): Promise<{ readonly status: number; readonly bytes: Uint8Array }> {
        const empty = new Uint8Array(0);
        if (!Number.isInteger(handle) || handle < 1 || handle > HandleIdMax) {
          return { status: NasStatusBadHandle, bytes: empty };
        }
        if (!Number.isSafeInteger(offset) || offset < 0) {
          return { status: NasStatusBadArgument, bytes: empty };
        }
        if (!Number.isInteger(count) || count < 0 || count > TransferCeil) {
          return { status: count > TransferCeil ? NasStatusTooLong : NasStatusBadArgument, bytes: empty };
        }
        if (count === 0) return { status: NasStatusOk, bytes: empty };
        if (count > ReadAheadOctets) {
          readCacheFetches += 1;
          const reply = await carryFetch(handle, offset, count, timeoutMs);
          if (reply.status !== NasStatusOk) return reply;
          return { status: NasStatusOk, bytes: reply.bytes };
        }
        const cached = readCacheLookup(handle, offset, count);
        if (cached !== null) return { status: NasStatusOk, bytes: cached };
        const plan = readPlan(offset, count);
        if (plan.bytes > ReadAheadWindowOctets + ReadAheadAlign) {
          readCacheMisses += 1;
          readCacheFetches += 1;
          const reply = await carryFetch(handle, offset, count, timeoutMs);
          if (reply.status !== NasStatusOk) return reply;
          return { status: NasStatusOk, bytes: reply.bytes };
        }
        readCacheMisses += 1;
        readCacheFetches += 1;
        const reply = await carryFetch(handle, plan.start, plan.bytes, timeoutMs);
        if (reply.status !== NasStatusOk) return reply;
        const bytes = readCacheStore(handle, offset, count, plan.start, plan.bytes, reply.bytes);
        if (bytes === null) return { status: NasStatusIo, bytes: empty };
        return { status: NasStatusOk, bytes };
      }

      /**
       * 内部请求转二进制 OFFER/CARRY，不经过 JSON 或 Base64。
       * 供旧 xchg 会话、引导写小文件和调试读文本共用。
       */
      async function postNasBinary(request: NasRequest, timeoutMs: number = ServiceTimeoutMs): Promise<NasReply> {
        if (request.op === "open" || request.op === "close" || request.op === "write" || request.op === "mkdir" || request.op === "remove" || request.op === "rename" || request.op === "utime") {
          invalidateReadCache();
        }
        nasRequestSeq += 1;
        nasLastRequestId = nasRequestSeq;
        nasLastOp = request.op;
        nasLastPath = request.path;
        const done = (reply: NasReply): NasReply => {
          nasReplies += 1;
          return reply;
        };
        try {
          if (request.op === "ping") {
            const reply = await postOffer(encodeOfferHead(NasVerbSpace), 16, timeoutMs);
            return done(nasReply(reply.status));
          }
          const pathBlock = encodePathBlock(request.path);
          if (request.op === "stat" || request.op === "stat64") {
            if (pathBlock === null) return done(nasReply(NasStatusBadName));
            const reply = await postOffer(joinBytes(encodeOfferHead(NasVerbStat64), pathBlock), 29, timeoutMs);
            if (reply.status !== NasStatusOk) return done(nasReply(reply.status));
            if (reply.bytes.length !== 29) return done(nasReply(NasStatusIo));
            const view = new DataView(reply.bytes.buffer, reply.bytes.byteOffset, reply.bytes.byteLength);
            const rawSize = view.getBigUint64(1, true);
            const size = rawSize > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(rawSize);
            const mtimeNs = view.getBigInt64(9, true);
            return done(nasReply(NasStatusOk, {
              kind: reply.bytes[0] ?? 0,
              size,
              mtime: Number(mtimeNs / 1000000n),
              mode: view.getUint32(17, true),
              uid: view.getUint32(21, true),
              gid: view.getUint32(25, true),
            }));
          }
          if (request.op === "open") {
            if (pathBlock === null) return done(nasReply(NasStatusBadName));
            const reply = await postOffer(joinBytes(encodeOfferHead(NasVerbOpen, request.mode), pathBlock), 2, timeoutMs);
            if (reply.status !== NasStatusOk) return done(nasReply(reply.status));
            if (reply.bytes.length < 2) return done(nasReply(NasStatusIo));
            return done(nasReply(NasStatusOk, { handle: (reply.bytes[0] ?? 0) | ((reply.bytes[1] ?? 0) << 8) }));
          }
          if (request.op === "close") {
            const reply = await postOffer(encodeOfferHead(NasVerbClose, 0, request.handle, 0), 0, timeoutMs);
            return done(nasReply(reply.status));
          }
          if (request.op === "read") {
            const result = await carryReadRaw(request.handle, request.offset, request.length, timeoutMs);
            return done(nasReply(result.status, { dataBytes: result.bytes, length: result.bytes.length }));
          }
          if (request.op === "write") {
            if (!(request.dataBytes instanceof Uint8Array)) return done(nasReply(NasStatusBadArgument));
            if (!Number.isSafeInteger(request.offset) || request.offset < 0) return done(nasReply(NasStatusBadArgument));
            if (request.dataBytes.length > TransferCeil) return done(nasReply(NasStatusTooLong));
            const header = new Uint8Array(16 + request.dataBytes.length);
            header[0] = NasVerbWrite64;
            const view = new DataView(header.buffer);
            view.setUint16(6, request.handle, true);
            view.setBigUint64(8, BigInt(request.offset), true);
            header.set(request.dataBytes, 16);
            const reply = await postOffer(header, 8, timeoutMs);
            if (reply.status !== NasStatusOk) return done(nasReply(reply.status));
            if (reply.bytes.length !== 8) return done(nasReply(NasStatusIo));
            const written = new DataView(reply.bytes.buffer, reply.bytes.byteOffset, 8).getBigUint64(0, true);
            return done(nasReply(NasStatusOk, { length: written > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(written) }));
          }
          if (request.op === "mkdir" || request.op === "remove") {
            if (pathBlock === null) return done(nasReply(NasStatusBadName));
            const verb = request.op === "mkdir" ? NasVerbMkdir : NasVerbRemove;
            const reply = await postOffer(joinBytes(encodeOfferHead(verb), pathBlock), 0, timeoutMs);
            return done(nasReply(reply.status));
          }
          if (request.op === "rename") {
            const fromBlock = encodePathBlock(request.from);
            const toBlock = encodePathBlock(request.to);
            if (fromBlock === null || toBlock === null) return done(nasReply(NasStatusBadName));
            const reply = await postOffer(joinBytes(encodeOfferHead(NasVerbRename), fromBlock, toBlock), 0, timeoutMs);
            return done(nasReply(reply.status));
          }
          if (request.op === "utime") {
            if (pathBlock === null) return done(nasReply(NasStatusBadName));
            if (!Number.isSafeInteger(request.offset) || !Number.isSafeInteger(request.length)) return done(nasReply(NasStatusBadArgument));
            const times = new Uint8Array(16);
            const view = new DataView(times.buffer);
            view.setBigInt64(0, BigInt(request.offset), true);
            view.setBigInt64(8, BigInt(request.length), true);
            const reply = await postOffer(joinBytes(encodeOfferHead(NasVerbUtime), pathBlock, times), 0, timeoutMs);
            return done(nasReply(reply.status));
          }
          if (request.op === "space") {
            const reply = await postOffer(encodeOfferHead(NasVerbSpace), 16, timeoutMs);
            if (reply.status !== NasStatusOk) return done(nasReply(reply.status));
            if (reply.bytes.length !== 16) return done(nasReply(NasStatusIo));
            const view = new DataView(reply.bytes.buffer, reply.bytes.byteOffset, 16);
            return done(nasReply(NasStatusOk, {
              size: Number(view.getBigInt64(0, true)),
              length: Number(view.getBigInt64(8, true)),
            }));
          }
          if (request.op === "readdir") {
            if (pathBlock === null) return done(nasReply(NasStatusBadName));
            if (!Number.isInteger(request.index) || request.index < 0) return done(nasReply(NasStatusBadArgument));
            const limit = Number.isInteger(request.limit) && request.limit > 0 ? Math.min(request.limit, 65535) : 0;
            const reply = await postOffer(joinBytes(encodeOfferHead(NasVerbReaddir, 0, request.index, limit), pathBlock), 65535, timeoutMs);
            if (reply.status !== NasStatusOk) return done(nasReply(reply.status));
            return done(nasReply(NasStatusOk, { dataBytes: reply.bytes, length: reply.bytes.length }));
          }
          return done(nasReply(NasStatusNotReady));
        } catch {
          nasTimeouts += 1;
          return nasReply(NasStatusNotReady);
        }
      }

      /**
       * 送出一帧二进制并等同一 tag 的二进制答复。
       * 与 postNas 共用连接、握手和 FIFO；服务也按收到顺序回。
       */
      async function postFrame(frame: Uint8Array<ArrayBuffer>, tag: bigint, kind: number, timeoutMs: number = ServiceTimeoutMs): Promise<NasBinaryReply> {
        const socket = await openSocket();
        return await new Promise<NasBinaryReply>((resolve, reject): void => {
          const waiter: NasBinaryWaiter = {
            done: false,
            binary: true,
            tag,
            kind,
            accept: resolve,
            reject,
            timer: setTimeout((): void => {
              rejectWaiter(waiter, new Error(`${runtimePrefix} 服务没有应答`));
              socket.close();
            }, timeoutMs),
          };
          nasWaiters.push(waiter);
          try {
            socket.send(frame);
          } catch {
            rejectWaiter(waiter, new Error(`${runtimePrefix} 服务没有应答`));
          }
        });
      }

      /** 送一帧并原样收载荷；ZXD2 的 CQ 不是 NAS 应答，不能走 decodeNasBinaryReply。 */
      async function postRawFrame(
        frame: Uint8Array<ArrayBuffer>,
        tag: bigint,
        kind: number,
        timeoutMs: number = ServiceTimeoutMs,
      ): Promise<Uint8Array<ArrayBuffer>> {
        const socket = await openSocket();
        return await new Promise<Uint8Array<ArrayBuffer>>((resolve, reject): void => {
          const waiter: NasRawWaiter = {
            done: false,
            binary: true,
            raw: true,
            tag,
            kind,
            accept: resolve,
            reject,
            timer: setTimeout((): void => {
              rejectWaiter(waiter, new Error(`${runtimePrefix} 服务没有应答`));
              socket.close();
            }, timeoutMs),
          };
          nasWaiters.push(waiter);
          try {
            socket.send(frame);
          } catch {
            rejectWaiter(waiter, new Error(`${runtimePrefix} 服务没有应答`));
          }
        });
      }

      const Zxd2OpCancel = 1;
      const Zxd2OpBarrier = 2;
      const Zxd2OpPoll = 3;
      const Zxd2OpWait = 4;

      function zxd2Word(value: number): Uint8Array<ArrayBuffer> {
        const bytes = new Uint8Array(8);
        new DataView(bytes.buffer).setBigUint64(0, BigInt(value), true);
        return bytes;
      }

      export interface NasQueueReply {
        readonly status: number;
        readonly detail: number;
        readonly used: number;
        readonly result: Uint8Array<ArrayBuffer>;
      }

      /** 通过 ZXD2 远端 SQ/CQ 提交控制队列操作；不是 16 B 兼容控制帧。 */
      export async function queueCall(
        queue: number,
        op: number,
        object: number,
        inputs: readonly Uint8Array[],
        outputs: readonly number[],
      ): Promise<NasQueueReply> {
        /* 队列操作可能写/截断/改名；统一保守作废小读缓存，随后读会重新合并取回。 */
        invalidateReadCache();
        const tag = nextFrameTag();
        let frame: Uint8Array<ArrayBuffer>;
        try {
          frame = encodeNasFrame(
            NasFrameKindQueue,
            tag,
            encodeNasRemoteSubmit({
              endpoint: 1n,
              generation: 1n,
              queue: BigInt(queue),
              tag,
              op: BigInt(op),
              object: BigInt(object),
            }, inputs, outputs),
          );
        } catch {
          return { status: 1, detail: 0, used: 0, result: new Uint8Array(0) };
        }
        try {
          const outputBytes = outputs.reduce((sum, item) => sum + item, 0);
          const inputBytes = inputs.reduce((sum, item) => sum + item.length, 0);
          const totalBytes = outputBytes + inputBytes;
          const timeoutMs = totalBytes > 1048576
            ? ServiceTimeoutMs + Math.ceil(totalBytes / (8 * 1024 * 1024)) * 1000
            : ServiceTimeoutMs;
          /* Private updates include a file flush, replacement and directory flush. */
          const payload = await postRawFrame(frame, tag, NasFrameKindQueue, op === 29 ? timeoutMs * 3 : timeoutMs);
          const { cq, result } = decodeNasRemoteCompletion(payload);
          return {
            status: Number(cq.status),
            detail: Number(cq.detail),
            used: Number(cq.used),
            result,
          };
        } catch {
          return { status: op === 29 ? NasStatusLost : 7, detail: 0, used: 0, result: new Uint8Array(0) };
        } finally {
          if (op === 29) frame.fill(0);
        }
      }

      export function pollQueueSq(queue: number): Promise<NasQueueReply> {
        return queueCall(0, Zxd2OpPoll, 0, [zxd2Word(queue)], [8]);
      }

      export function waitQueueSq(queue: number, min: number): Promise<NasQueueReply> {
        return queueCall(0, Zxd2OpWait, 0, [zxd2Word(queue), zxd2Word(min)], [8]);
      }

      export function barrierQueueSq(queue: number, through: number): Promise<NasQueueReply> {
        return queueCall(0, Zxd2OpBarrier, queue, [zxd2Word(through)], []);
      }

      export function cancelTagSq(queue: number, targetTag: number): Promise<NasQueueReply> {
        return queueCall(0, Zxd2OpCancel, 0, [zxd2Word(queue), zxd2Word(targetTag)], []);
      }

      /**
       * 把面板宽高写到客路径 `/boot/display`。
       * 前四个八位组，小端：宽的低 8 位、宽的高 8 位、高的低 8 位、高的高 8 位。
       * 第五个八位组是模式：0 固定档，1 auto。写入总是带上它，避免上次的 1 留在文件末尾。
       * 只有四个八位组的旧文件没有这个字节，固件仍把它当成固定档。
       * 这次询问不进入客机会话，装入程序正在读盘时也不会把会话冲掉。
       * 服务没起来、或这一笔失败时直接返回，不抛出。
       */
      export async function saveDisplaySize(width: number, height: number, followWindow = false): Promise<void> {
        if (!Number.isInteger(width) || width < 1 || width > 16384 || !Number.isInteger(height) || height < 1 || height > 16384) {
          return;
        }
        /* 0 固定档，1 auto。前四个八位组在 auto 时是这次客户区，不是预设档。 */
        const mode = followWindow ? 1 : 0;
        const octets = [width & 255, (width >> 8) & 255, height & 255, (height >> 8) & 255, mode];
        let handle = 0;
        try {
          const made = await postNasBinary({ ...emptyRequest(), op: "mkdir", path: "/boot" });
          if (made.status !== NasStatusOk && made.status !== NasStatusExists) {
            return;
          }
          const opened = await postNasBinary({ ...emptyRequest(), op: "open", path: "/boot/display", mode: ModeWrite });
          if (opened.status !== NasStatusOk || !Number.isInteger(opened.handle) || opened.handle < 1) {
            return;
          }
          handle = opened.handle;
          const written = await postNasBinary({
            ...emptyRequest(),
            op: "write",
            handle,
            offset: 0,
            length: octets.length,
            dataBytes: Uint8Array.from(octets),
          });
          if (written.status !== NasStatusOk || written.length !== octets.length) {
            return;
          }
        } catch {
          /* 服务没起来时设置留在这一次运行里，下次再写。 */
        } finally {
          if (handle >= 1) {
            try {
              await postNasBinary({ ...emptyRequest(), op: "close", handle });
            } catch {
              /* 连接已经断了，句柄随服务进程收掉。 */
            }
          }
        }
      }

      /**
       * 读客路径上的一个八位组。
       * 服务没起来、不是正好一个八位组的文件、或这一笔失败时返回 null，调用方保持原值。
       * 这次询问不进入客机会话。
       */
      export async function readBootOctet(path: string): Promise<number | null> {
        let handle = 0;
        try {
          const looked = await postNasBinary({ ...emptyRequest(), op: "stat", path });
          if (looked.status !== NasStatusOk || looked.kind !== NasKindFile || looked.size !== 1) {
            return null;
          }
          const opened = await postNasBinary({ ...emptyRequest(), op: "open", path, mode: ModeRead });
          if (opened.status !== NasStatusOk || !Number.isInteger(opened.handle) || opened.handle < 1) {
            return null;
          }
          handle = opened.handle;
          const read = await postNasBinary({
            ...emptyRequest(),
            op: "read",
            handle,
            offset: 0,
            length: 1,
          });
          if (read.status !== NasStatusOk || read.length !== 1) {
            return null;
          }
          const byte = read.dataBytes[0];
          if (byte === undefined) {
            return null;
          }
          return byte;
        } catch {
          return null;
        } finally {
          if (handle >= 1) {
            try {
              await postNasBinary({ ...emptyRequest(), op: "close", handle });
            } catch {
              /* 连接已经断了，句柄随服务进程收掉。 */
            }
          }
        }
      }

      export interface ReadNasTextOptions {
        readonly maxBytes?: number;
        readonly chunkBytes?: number;
        /** 超过 maxBytes 时允许只读前面的 maxBytes 字节并显式标记 Truncated。 */
        readonly allowTruncated?: boolean;
        readonly timeoutMs?: number;
      }

      export interface ReadNasTextResult {
        readonly Text: string | null;
        readonly Bytes: number;
        readonly Size: number;
        readonly Limit: number;
        readonly Truncated: boolean;
        readonly Error: string;
        readonly RequestId: number;
      }

      /** 调试文本上限按资源伸缩：浏览器按 deviceMemory 的 1/32，默认 64 MiB，最高 256 MiB。 */
      export function defaultNasTextLimit(): number {
        const host = globalThis as { readonly navigator?: { readonly deviceMemory?: number } };
        const deviceMemory = host.navigator?.deviceMemory;
        const floor = 64 * 1024 * 1024;
        const ceil = 256 * 1024 * 1024;
        if (typeof deviceMemory === "number" && Number.isFinite(deviceMemory) && deviceMemory > 0) {
          const bytes = Math.floor(deviceMemory * 1024 * 1024 * 1024 / 32);
          return Math.max(floor, Math.min(ceil, bytes));
        }
        return floor;
      }

      /**
       * 读一个文本文件。用于调试对照表/日志；默认上限 64 MiB 或按内存伸缩。
       * 分块读，每块超时按字节数增长；失败原因、是否截断和请求号都显式返回。
       */
      export async function readNasTextDetailed(
        path: string,
        options: ReadNasTextOptions = {},
      ): Promise<ReadNasTextResult> {
        const limit = Number.isFinite(options.maxBytes) && (options.maxBytes ?? 0) > 0
          ? Math.floor(options.maxBytes ?? 0)
          : defaultNasTextLimit();
        const chunk = Number.isFinite(options.chunkBytes) && (options.chunkBytes ?? 0) > 0
          ? Math.floor(options.chunkBytes ?? 0)
          : 1024 * 1024;
        const allowTruncated = options.allowTruncated === true;
        let handle = 0;
        let size = 0;
        let readBytes = 0;
        try {
          const looked = await postNasBinary({ ...emptyRequest(), op: "stat", path });
          if (looked.status !== NasStatusOk || looked.kind !== NasKindFile || !Number.isInteger(looked.size) || looked.size < 0) {
            return { Text: null, Bytes: 0, Size: 0, Limit: limit, Truncated: false, Error: "stat failed", RequestId: nasLastRequestId };
          }
          size = looked.size;
          const truncated = size > limit;
          if (truncated && !allowTruncated) {
            return { Text: null, Bytes: 0, Size: size, Limit: limit, Truncated: true, Error: `file exceeds limit ${String(limit)}`, RequestId: nasLastRequestId };
          }
          const total = truncated ? limit : size;
          const opened = await postNasBinary({ ...emptyRequest(), op: "open", path, mode: ModeRead });
          if (opened.status !== NasStatusOk || !Number.isInteger(opened.handle) || opened.handle < 1) {
            return { Text: null, Bytes: 0, Size: size, Limit: limit, Truncated: truncated, Error: "open failed", RequestId: nasLastRequestId };
          }
          handle = opened.handle;
          const out = new Uint8Array(total);
          let offset = 0;
          while (offset < total) {
            const want = Math.min(chunk, total - offset);
            const timeoutMs = Number.isFinite(options.timeoutMs) && (options.timeoutMs ?? 0) > 0
              ? Math.floor(options.timeoutMs ?? 0)
              : nasTimeoutForBytes(want);
            const read = await postNasBinary({
              ...emptyRequest(),
              op: "read",
              handle,
              offset,
              length: want,
            }, timeoutMs);
            if (read.status !== NasStatusOk || read.length < 1) {
              return { Text: null, Bytes: offset, Size: size, Limit: limit, Truncated: truncated, Error: `read failed at ${String(offset)}`, RequestId: nasLastRequestId };
            }
            const bytes = read.dataBytes;
            if (!(bytes instanceof Uint8Array) || bytes.length !== read.length) {
              return { Text: null, Bytes: offset, Size: size, Limit: limit, Truncated: truncated, Error: `bad read payload at ${String(offset)}`, RequestId: nasLastRequestId };
            }
            out.set(bytes, offset);
            offset += bytes.length;
            readBytes = offset;
          }
          return {
            Text: new TextDecoder().decode(out),
            Bytes: readBytes,
            Size: size,
            Limit: limit,
            Truncated: truncated,
            Error: truncated ? `truncated at ${String(limit)} of ${String(size)} bytes` : "",
            RequestId: nasLastRequestId,
          };
        } catch (error) {
          return {
            Text: null,
            Bytes: readBytes,
            Size: size,
            Limit: limit,
            Truncated: false,
            Error: error instanceof Error ? error.message : String(error),
            RequestId: nasLastRequestId,
          };
        } finally {
          if (handle >= 1) {
            try {
              await postNasBinary({ ...emptyRequest(), op: "close", handle });
            } catch {
              /* 连接已经断了，句柄随服务进程收掉。 */
            }
          }
        }
      }

      export async function readNasText(path: string): Promise<string | null> {
        const result = await readNasTextDetailed(path);
        return result.Text;
      }

      /**
       * 把一个八位组写到客路径。目录不存在时先建 `/boot` 这一层。
       * 服务没起来、或这一笔失败时直接返回，不抛出。不进入客机会话。
       */
      export async function saveBootOctet(path: string, byte: number): Promise<void> {
        if (!Number.isInteger(byte) || byte < 0 || byte > 255) {
          return;
        }
        let handle = 0;
        try {
          const made = await postNasBinary({ ...emptyRequest(), op: "mkdir", path: "/boot" });
          if (made.status !== NasStatusOk && made.status !== NasStatusExists) {
            return;
          }
          const opened = await postNasBinary({ ...emptyRequest(), op: "open", path, mode: ModeWrite });
          if (opened.status !== NasStatusOk || !Number.isInteger(opened.handle) || opened.handle < 1) {
            return;
          }
          handle = opened.handle;
          const written = await postNasBinary({
            ...emptyRequest(),
            op: "write",
            handle,
            offset: 0,
            length: 1,
            dataBytes: Uint8Array.of(byte),
          });
          if (written.status !== NasStatusOk || written.length !== 1) {
            return;
          }
        } catch {
          /* 服务没起来时这一档只留在这一次运行里。 */
        } finally {
          if (handle >= 1) {
            try {
              await postNasBinary({ ...emptyRequest(), op: "close", handle });
            } catch {
              /* 连接已经断了，句柄随服务进程收掉。 */
            }
          }
        }
      }

      /** 从请求里取出一条计数字符串。放不下或不是 UTF-8 时返回空。 */
      function takePath(request: Uint8Array, at: number): { readonly text: string; readonly next: number } | null {
        if (at + 2 > request.length) {
          return null;
        }
        const count = u16(request[at] ?? 0, request[at + 1] ?? 0);
        if (count > PathMax || at + 2 + count > request.length) {
          return null;
        }
        const slice: number[] = [];
        for (let index = 0; index < count; index += 1) {
          slice.push(request[at + 2 + index] ?? 0);
        }
        const text = textFromOctets(slice);
        if (text === null) {
          return null;
        }
        return { text, next: at + 2 + count };
      }

      /**
       * 二进制 OFFER 的一笔。请求向量原样交给服务，服务回状态加正文。
       * 与文本通路共用 FIFO；tag 由服务原样回显，答复对不上就按未应答处理。
       */
      let offerFrameScratch: Uint8Array<ArrayBuffer> | null = null;
      let offerFrameBusy = false;

      async function postOffer(request: Uint8Array, replyMax: number, timeoutMs: number = ServiceTimeoutMs): Promise<{ readonly status: number; readonly bytes: Uint8Array }> {
        const tag = nextFrameTag();
        const need = 32 + request.length;
        let frame: Uint8Array<ArrayBuffer>;
        let reused = false;
        if (!offerFrameBusy) {
          if (offerFrameScratch === null || offerFrameScratch.length < need) {
            offerFrameScratch = new Uint8Array(need);
          }
          offerFrameBusy = true;
          reused = true;
          frame = encodeNasOfferFrameInto(offerFrameScratch, tag, replyMax, request);
        } else {
          frame = encodeNasOfferFrame(tag, replyMax, request);
        }
        try {
          const reply = await postFrame(frame, tag, NasFrameKindOffer, timeoutMs);
          if (reply.status !== NasStatusOk) {
            return { status: reply.status, bytes: new Uint8Array(0) };
          }
          if (reply.bytes.length > replyMax) {
            return { status: NasStatusTooLong, bytes: new Uint8Array(0) };
          }
          return { status: NasStatusOk, bytes: reply.bytes };
        } catch {
          const status = request[0] === NasVerbWire ? NasStatusLost : NasStatusNotReady;
          return { status, bytes: new Uint8Array(0) };
        } finally {
          if (request[0] === NasVerbWire && request[1] === 29) frame.fill(0);
          if (reused) {
            offerFrameBusy = false;
          }
        }
      }

      /**
       * 一次完成一条带路径的操作。请求布局见 ZNP2。
       * 这里保留原有的全部输入校验，然后原样放进二进制 OFFER；
       * 服务用同一套布局解析，写入数据不再经过 Base64。
       * 这不是新的操作码。返回前不留下会话。失败时 bytes 为空。
       */
      export async function offerCall(request: Uint8Array, replyMax: number, timeoutMs: number = ServiceTimeoutMs): Promise<{ readonly status: number; readonly bytes: Uint8Array }> {
        const empty = new Uint8Array(0);
        if (!Number.isInteger(replyMax) || replyMax < 0 || replyMax > TransferCeil) {
          return { status: NasStatusBadArgument, bytes: empty };
        }
        if (request.length < 8 || request.length > TransferCeil) {
          return { status: NasStatusBadArgument, bytes: empty };
        }
        if (live.locked) {
          return { status: NasStatusBusy, bytes: empty };
        }
        const verb = request[0] ?? 0;
        if (verb === NasVerbWire) {
          wipe(live);
          live.locked = true;
          try {
            /* The server validates the ZNP2 fields. Open with truncation and resize change cached reads. */
            invalidateReadCache();
            return await postOffer(request, replyMax, request[1] === 29 ? timeoutMs * 3 : timeoutMs);
          } finally {
            live.locked = false;
          }
        }
        const mode = request[1] ?? 0;
        const start = u32(request[2] ?? 0, request[3] ?? 0, request[4] ?? 0, request[5] ?? 0);
        const span = u16(request[6] ?? 0, request[7] ?? 0);
        if (verb === NasVerbOpen || verb === NasVerbClose || verb === NasVerbWrite || verb === NasVerbWrite64 || verb === NasVerbMkdir || verb === NasVerbRemove || verb === NasVerbRename || verb === NasVerbUtime || verb === NasVerbMeta || verb === NasVerbSetxattr || verb === NasVerbRemovexattr) {
          invalidateReadCache();
        }
        if (verb === NasVerbWrite) {
          const data = request.subarray(8);
          if (span < 1 || span > HandleIdMax || data.length > TransferCeil) {
            return { status: data.length > TransferCeil ? NasStatusTooLong : NasStatusBadHandle, bytes: empty };
          }
          const written = await postOffer(request, replyMax, timeoutMs);
          if (written.status === NasStatusOk && written.bytes.length !== 8) {
            return { status: NasStatusIo, bytes: empty };
          }
          return written;
        }
        if (verb === NasVerbWrite64) {
          if (request.length < 16 || mode !== 0 || start !== 0) {
            return { status: NasStatusBadArgument, bytes: empty };
          }
          const handle = (request[6] ?? 0) | ((request[7] ?? 0) << 8);
          if (handle < 1 || handle > HandleIdMax) {
            return { status: NasStatusBadHandle, bytes: empty };
          }
          let offset = 0n;
          for (let index = 7; index >= 0; index -= 1) {
            offset = (offset << 8n) | BigInt(request[8 + index] ?? 0);
          }
          if (offset > BigInt(Number.MAX_SAFE_INTEGER)) {
            return { status: NasStatusBadArgument, bytes: empty };
          }
          if (request.length - 16 > TransferCeil) {
            return { status: NasStatusTooLong, bytes: empty };
          }
          const written = await postOffer(request, replyMax, timeoutMs);
          if (written.status === NasStatusOk && written.bytes.length !== 8) {
            return { status: NasStatusIo, bytes: empty };
          }
          return written;
        }
        if (verb === NasVerbRelease) {
          if (request.length !== 8 || start < 1) {
            return { status: NasStatusBadArgument, bytes: empty };
          }
          return await postOffer(request, replyMax, timeoutMs);
        }
        if (verb === NasVerbList) {
          if (request.length < 24 || mode !== 0) {
            return { status: NasStatusBadArgument, bytes: empty };
          }
          const limitView = new DataView(request.buffer, request.byteOffset, request.byteLength);
          const snapshot = limitView.getBigUint64(2, true);
          const cursor = limitView.getBigUint64(10, true);
          const limit = limitView.getUint32(18, true);
          if (snapshot > BigInt(Number.MAX_SAFE_INTEGER) || cursor > BigInt(Number.MAX_SAFE_INTEGER)) {
            return { status: NasStatusBadArgument, bytes: empty };
          }
          if (limit > TransferCeil - 25 || limit + 25 > replyMax) {
            return { status: NasStatusTooLong, bytes: empty };
          }
          const first = takePath(request, 22);
          if (first?.next !== request.length) {
            return { status: NasStatusBadName, bytes: empty };
          }
          const listed = await postOffer(request, replyMax, timeoutMs);
          if (listed.status !== NasStatusOk) {
            return listed;
          }
          if (listed.bytes.length < 25) {
            return { status: NasStatusIo, bytes: empty };
          }
          return listed;
        }
        const withPath = verb === NasVerbStat || verb === NasVerbStat64 || verb === NasVerbStatx || verb === NasVerbOpen || verb === NasVerbMkdir || verb === NasVerbRemove || verb === NasVerbRename || verb === NasVerbReaddir || verb === NasVerbUtime || verb === NasVerbMeta || verb === NasVerbGetxattr || verb === NasVerbSetxattr || verb === NasVerbListxattr || verb === NasVerbRemovexattr;
        if (withPath) {
          const first = takePath(request, 8);
          if (first === null) {
            return { status: NasStatusBadName, bytes: empty };
          }
          if (verb === NasVerbUtime) {
            if (first.next + 16 !== request.length) {
              return { status: NasStatusBadArgument, bytes: empty };
            }
          } else if (verb === NasVerbMeta) {
            if (first.next + 12 !== request.length) {
              return { status: NasStatusBadArgument, bytes: empty };
            }
          } else if (verb === NasVerbRename) {
            const second = takePath(request, first.next);
            if (second === null) {
              return { status: NasStatusBadName, bytes: empty };
            }
            if (second.next !== request.length) {
              return { status: NasStatusBadName, bytes: empty };
            }
          } else if (verb === NasVerbGetxattr || verb === NasVerbRemovexattr) {
            const second = takePath(request, first.next);
            if (second === null) {
              return { status: NasStatusBadName, bytes: empty };
            }
            if (second.next !== request.length) {
              return { status: NasStatusBadArgument, bytes: empty };
            }
          } else if (verb === NasVerbSetxattr) {
            const second = takePath(request, first.next);
            if (second === null) {
              return { status: NasStatusBadName, bytes: empty };
            }
            if (request.length - second.next > TransferCeil) {
              return { status: NasStatusTooLong, bytes: empty };
            }
          } else if (first.next !== request.length) {
            return { status: NasStatusBadArgument, bytes: empty };
          }
        } else if (verb === NasVerbSpace) {
          if (request.length !== 8) {
            return { status: NasStatusBadArgument, bytes: empty };
          }
        } else if (verb !== NasVerbClose || request.length !== 8) {
          return { status: NasStatusBadArgument, bytes: empty };
        }
        if (verb === NasVerbOpen && (mode < ModeRead || mode > ModeAppend)) {
          return { status: NasStatusBadArgument, bytes: empty };
        }
        if (verb === NasVerbClose && (start < 1 || start > HandleIdMax)) {
          return { status: NasStatusBadHandle, bytes: empty };
        }
        /* 窗口长度 0 表示预算就是这次 offer 的应答上限，不再卡在 16 位。 */
        const readLimit = span === 0 ? replyMax : span;
        if (verb === NasVerbReaddir && (readLimit < 1 || readLimit > TransferCeil)) {
          return { status: NasStatusTooLong, bytes: empty };
        }
        wipe(live);
        live.locked = true;
        try {
          return await postOffer(request, replyMax, timeoutMs);
        } finally {
          live.locked = false;
        }
      }

      /**
       * ZNP2 list64：snapshot/cursor/next/total 都是 wire u64，limit 是记录正文预算。
       * snapshot=0 时新建快照；limit=0 只取头（含 total），用来定位静态尾部。
       */
      export async function listCall(path: string, snapshot: number, cursor: number, limit: number): Promise<{
        readonly status: number;
        readonly snapshot: number;
        readonly next: number;
        readonly total: number;
        readonly end: number;
        readonly bytes: Uint8Array;
      }> {
        const empty = new Uint8Array(0);
        const encoded = new TextEncoder().encode(path);
        const rejected = (status: number): { readonly status: number; readonly snapshot: number; readonly next: number; readonly total: number; readonly end: number; readonly bytes: Uint8Array } => ({ status, snapshot: 0, next: 0, total: 0, end: 0, bytes: empty });
        if (encoded.length > PathMax) {
          return rejected(NasStatusTooLong);
        }
        if (!Number.isSafeInteger(snapshot) || snapshot < 0
            || !Number.isSafeInteger(cursor) || cursor < 0
            || !Number.isInteger(limit) || limit < 0 || limit > TransferCeil - 25) {
          return rejected(NasStatusBadArgument);
        }
        const request = new Uint8Array(24 + encoded.length);
        const view = new DataView(request.buffer);
        request[0] = NasVerbList;
        request[1] = 0;
        view.setBigUint64(2, BigInt(snapshot), true);
        view.setBigUint64(10, BigInt(cursor), true);
        view.setUint32(18, limit, true);
        view.setUint16(22, encoded.length, true);
        request.set(encoded, 24);
        const listed = await offerCall(request, limit + 25);
        if (listed.status !== NasStatusOk || listed.bytes.length < 25) {
          return rejected(listed.status === NasStatusOk ? NasStatusIo : listed.status);
        }
        const header = new DataView(listed.bytes.buffer, listed.bytes.byteOffset, listed.bytes.byteLength);
        const snap = header.getBigUint64(0, true);
        const next = header.getBigUint64(8, true);
        const total = header.getBigUint64(16, true);
        if (snap > BigInt(Number.MAX_SAFE_INTEGER) || next > BigInt(Number.MAX_SAFE_INTEGER) || total > BigInt(Number.MAX_SAFE_INTEGER)) {
          return rejected(NasStatusIo);
        }
        return {
          status: NasStatusOk,
          snapshot: Number(snap),
          next: Number(next),
          total: Number(total),
          end: header.getUint8(24),
          bytes: listed.bytes.subarray(25),
        };
      }

      /** ZXD2 控制帧：poll/wait/barrier/cancel。 */
      export async function controlCall(
        op: number,
        queue: number,
        targetQueue: number,
        value: number,
      ): Promise<{ readonly status: number; readonly ready: number }> {
        const empty = { status: NasStatusBadArgument, ready: 0 } as const;
        let payload: Uint8Array<ArrayBuffer>;
        try {
          payload = encodeNasControlPayload(op, queue, targetQueue, value);
        } catch {
          return empty;
        }
        const tag = nextFrameTag();
        try {
          const reply = await postFrame(encodeNasFrame(NasFrameKindControl, tag, payload), tag, NasFrameKindControl);
          if (reply.status !== NasStatusOk) {
            return { status: reply.status, ready: 0 };
          }
          if (reply.bytes.length < 2) {
            return { status: NasStatusIo, ready: 0 };
          }
          return {
            status: NasStatusOk,
            ready: (reply.bytes[0] ?? 0) | ((reply.bytes[1] ?? 0) << 8),
          };
        } catch {
          return { status: NasStatusNotReady, ready: 0 };
        }
      }

      export function pollQueue(queue: number): Promise<{ readonly status: number; readonly ready: number }> {
        return controlCall(3, queue, 0, 0);
      }

      export function waitQueue(queue: number, min: number): Promise<{ readonly status: number; readonly ready: number }> {
        return controlCall(4, queue, 0, min);
      }

      export function barrierQueue(queue: number, through: number): Promise<{ readonly status: number; readonly ready: number }> {
        return controlCall(2, queue, 0, through);
      }

      export function cancelTag(targetQueue: number, targetTag: number): Promise<{ readonly status: number; readonly ready: number }> {
        return controlCall(1, targetQueue, targetQueue, targetTag);
      }

      /** ZNP2 release：丢弃一个目录快照。 */
      export async function releaseCall(snapshot: number): Promise<number> {
        if (!Number.isInteger(snapshot) || snapshot < 1) {
          return NasStatusBadArgument;
        }
        const request = new Uint8Array(8);
        const view = new DataView(request.buffer);
        request[0] = NasVerbRelease;
        view.setUint32(2, snapshot, true);
        return (await offerCall(request, 0)).status;
      }

      /**
       * 按句柄读一段。二进制 CARRY 把句柄、偏移、个数按 u64 发给服务。
       * 小读按同句柄窗口自动放大并缓存，后续顺序读直接切缓存，减少逐小请求往返；
       * 超过窗口的大读按调用方长度直读。写/打开/关闭等修改操作会清空缓存。
       * 每个句柄用独立会话，两个应用读不同文件可以同时在途，不共用 live 会话。
       */
      export async function readHandle(handle: number, offset: number, count: number): Promise<{ readonly status: number; readonly bytes: Uint8Array }> {
        const empty = new Uint8Array(0);
        if (!Number.isInteger(handle) || handle < 1 || handle > HandleIdMax) {
          return { status: NasStatusBadHandle, bytes: empty };
        }
        /* CARRY 的偏移是 u64；JS 数字只到 2^53 为止，再大仍拒绝，不静默截断。 */
        if (!Number.isSafeInteger(offset) || offset < 0) {
          return { status: NasStatusBadArgument, bytes: empty };
        }
        if (!Number.isInteger(count) || count < 0 || count > TransferCeil) {
          return { status: count > TransferCeil ? NasStatusTooLong : NasStatusBadArgument, bytes: empty };
        }
        if (count === 0) {
          return { status: NasStatusOk, bytes: empty };
        }
        if (count > ReadAheadOctets) {
          if (live.locked) {
            return { status: NasStatusBusy, bytes: empty };
          }
          wipe(live);
          live.locked = true;
          live.handle = handle;
          live.offset = offset;
          live.length = count;
          try {
            readCacheFetches += 1;
            const reply = await carryFetch(handle, offset, count);
            if (reply.status !== NasStatusOk) {
              return { status: reply.status, bytes: empty };
            }
            return { status: NasStatusOk, bytes: reply.bytes };
          } finally {
            live.locked = false;
          }
        }
        const cached = readCacheLookup(handle, offset, count);
        if (cached !== null) {
          return { status: NasStatusOk, bytes: cached };
        }
        const plan = readPlan(offset, count);
        readCacheMisses += 1;
        readCacheFetches += 1;
        if (live.locked) {
          return { status: NasStatusBusy, bytes: empty };
        }
        wipe(live);
        live.locked = true;
        live.handle = handle;
        live.offset = plan.start;
        live.length = plan.bytes;
        try {
          const reply = await carryFetch(handle, plan.start, plan.bytes);
          if (reply.status !== NasStatusOk) {
            return { status: reply.status, bytes: empty };
          }
          const bytes = readCacheStore(handle, offset, count, plan.start, plan.bytes, reply.bytes);
          if (bytes === null) {
            return { status: NasStatusIo, bytes: empty };
          }
          return { status: NasStatusOk, bytes };
        } finally {
          live.locked = false;
        }
      }

      /**
       * 一次取走拉回缓冲里尚未取走的字节，至多 4096。
       * 游标只前进实际取走的个数。状态规则与 Pull 相同，这不是新的操作码。
       */
      export function drainPull(max: number): { readonly status: number; readonly bytes: Uint8Array } {
        if (!Number.isInteger(max) || max < 0 || max > TransferCeil) {
          fail("一次拉回的长度超出搬运上界");
        }
        if (!live.locked) {
          return { status: NasStatusNoSession, bytes: new Uint8Array(0) };
        }
        if (live.execStatus !== NasStatusOk && live.result.length === 0) {
          return { status: live.execStatus, bytes: new Uint8Array(0) };
        }
        const remain = live.result.length - live.pullAt;
        const amount = Math.min(max, remain < 0 ? 0 : remain);
        const bytes = new Uint8Array(amount);
        for (let index = 0; index < amount; index += 1) {
          bytes[index] = live.result[live.pullAt + index] ?? 0;
        }
        live.pullAt += amount;
        return { status: NasStatusOk, bytes };
      }

      /**
       * 实时会话上的一次交换。
       * 服务没启动、超时或网络失败时返回未就绪，不抛出。
       */
      export async function exchangeWord(direction: number, payload: Uint8Array): Promise<Uint8Array> {
        const plan = planNasWord(live, direction, payload);
        if (plan.kind === "reject") {
          return word(plan.status);
        }
        if (plan.kind === "local") {
          return acceptNasWord(live, direction, payload, null);
        }
        let fetched: NasReply | null = null;
        try {
          fetched = await postNasBinary(plan.request);
        } catch {
          fetched = null;
        }
        return acceptNasWord(live, direction, payload, fetched);
      }

    }
  }
}
