/**
 * @module ZerOS.Hardware.Nas.NasRuntime
 * @description ZNP1 会话与参考服务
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
import type { ZerOS as MessageRoot } from "../Structure/NasMessage";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Nas {
      const WordOctets = ConfigRoot.Hardware.Nas.NasConfig.WordOctets;
      const PathMax = ConfigRoot.Hardware.Nas.NasConfig.PathMax;
      const TransferCeil = ConfigRoot.Hardware.Nas.NasConfig.TransferCeil;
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
      const NasVerbStat = VerbRoot.Hardware.Nas.NasVerbStat;
      const NasVerbOpen = VerbRoot.Hardware.Nas.NasVerbOpen;
      const NasVerbClose = VerbRoot.Hardware.Nas.NasVerbClose;
      const NasVerbRead = VerbRoot.Hardware.Nas.NasVerbRead;
      const NasVerbWrite = VerbRoot.Hardware.Nas.NasVerbWrite;
      const NasVerbMkdir = VerbRoot.Hardware.Nas.NasVerbMkdir;
      const NasVerbRemove = VerbRoot.Hardware.Nas.NasVerbRemove;
      const NasVerbRename = VerbRoot.Hardware.Nas.NasVerbRename;
      const NasVerbReaddir = VerbRoot.Hardware.Nas.NasVerbReaddir;
      const NasVerbUtime = VerbRoot.Hardware.Nas.NasVerbUtime;
      const NasVerbMeta = VerbRoot.Hardware.Nas.NasVerbMeta;
      const NasVerbSpace = VerbRoot.Hardware.Nas.NasVerbSpace;
      const runtimePrefix = "[ZerOS.Hardware.Nas.NasRuntime]";

      type NasRequest = MessageRoot.Hardware.Nas.NasRequest;
      type NasReply = MessageRoot.Hardware.Nas.NasReply;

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
          data: "",
          limit: 0,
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

      function encodeBase64(octets: readonly number[] | Uint8Array): string {
        let text = "";
        for (const value of octets) {
          text += String.fromCharCode(value & 255);
        }
        return btoa(text);
      }

      function decodeBase64(text: string): Uint8Array | null {
        try {
          const raw = atob(text);
          const bytes = new Uint8Array(raw.length);
          /* 缓冲从 0 对齐。满一个字的连续八位组按小端机器字写入，不够一个字的尾巴仍逐字节。 */
          const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
          const whole = Math.trunc(raw.length / WordOctets) * WordOctets;
          let index = 0;
          for (; index < whole; index += WordOctets) {
            let packed = 0n;
            for (let place = 0; place < WordOctets; place += 1) {
              packed |= BigInt(raw.charCodeAt(index + place) & 255) << BigInt(place * 8);
            }
            view.setBigUint64(index, packed, true);
          }
          for (; index < raw.length; index += 1) {
            bytes[index] = raw.charCodeAt(index);
          }
          return bytes;
        } catch {
          return null;
        }
      }

      function asReply(value: unknown): NasReply | null {
        if (typeof value !== "object" || value === null) {
          return null;
        }
        const record = value as Record<string, unknown>;
        const status = record["status"];
        if (typeof status !== "number" || !Number.isInteger(status)) {
          return null;
        }
        const kind = record["kind"];
        const size = record["size"];
        const handle = record["handle"];
        const name = record["name"];
        const data = record["data"];
        const mtime = record["mtime"];
        const mode = record["mode"];
        const uid = record["uid"];
        const gid = record["gid"];
        return {
          status,
          kind: typeof kind === "number" ? kind : 0,
          size: typeof size === "number" ? size : 0,
          handle: typeof handle === "number" ? handle : 0,
          name: typeof name === "string" ? name : "",
          data: typeof data === "string" ? data : "",
          length: typeof record["length"] === "number" ? record["length"] : 0,
          mtime: typeof mtime === "number" && Number.isSafeInteger(mtime) ? mtime : Number.NaN,
          mode: typeof mode === "number" && Number.isSafeInteger(mode) ? mode : 0,
          uid: typeof uid === "number" && Number.isSafeInteger(uid) ? uid : 0,
          gid: typeof gid === "number" && Number.isSafeInteger(gid) ? gid : 0,
        };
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
            data: encodeBase64(session.stage),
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
          if (!Number.isInteger(fetched.handle) || fetched.handle < 1 || fetched.handle > 0xffff) {
            session.execStatus = NasStatusIo;
            return word(NasStatusIo);
          }
          return word(NasStatusOk, 0, octetOf(fetched.handle, 0), octetOf(fetched.handle, 1));
        }
        if (verb === NasVerbRead) {
          const bytes = decodeBase64(fetched.data);
          if (bytes === null || bytes.length > TransferCeil) {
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
          let bytes: Uint8Array | null = null;
          if (typeof fetched.data === "string" && fetched.data.length > 0) {
            /* 参考服务一次回一批：data 是 15 字节头 + 名字的连续记录。 */
            bytes = decodeBase64(fetched.data);
            if (bytes === null) {
              session.execStatus = NasStatusIo;
              return word(NasStatusIo);
            }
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

      /** 正在等服务答复的一笔。超时和断开都只结算一次。 */
      interface NasWaiter {
        done: boolean;
        readonly resolve: (reply: NasReply) => void;
        readonly reject: (error: Error) => void;
        readonly timer: ReturnType<typeof setTimeout>;
      }

      /** 已经打开的那条连接。断开后清空，下一笔再连。 */
      let nasSocket: WebSocket | null = null;

      /** 正在握手的那一次。避免两笔同时各开一条。 */
      let nasOpening: Promise<WebSocket> | null = null;

      /** 按送出顺序等答复。服务也按这个顺序回。 */
      const nasWaiters: NasWaiter[] = [];

      function settleWaiter(waiter: NasWaiter, reply: NasReply | null, error: Error | null): void {
        if (waiter.done) {
          return;
        }
        waiter.done = true;
        clearTimeout(waiter.timer);
        const index = nasWaiters.indexOf(waiter);
        if (index >= 0) {
          nasWaiters.splice(index, 1);
        }
        if (reply !== null) {
          waiter.resolve(reply);
          return;
        }
        waiter.reject(error ?? new Error(`${runtimePrefix} 服务没有应答`));
      }

      function dropSocket(current: WebSocket): void {
        if (nasSocket === current) {
          nasSocket = null;
        }
        const pending = nasWaiters.splice(0, nasWaiters.length);
        const error = new Error(`${runtimePrefix} 服务没有应答`);
        for (const waiter of pending) {
          settleWaiter(waiter, null, error);
        }
      }

      /**
       * 连上参考服务。
       * 已经开着就复用。握手超时或失败时，这一笔按未应答处理，不留下半开的套接字。
       */
      function openSocket(): Promise<WebSocket> {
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
          const socket = new WebSocket(ServiceUrl);
          const timer = setTimeout((): void => {
            socket.close();
            fail(new Error(`${runtimePrefix} 服务没有应答`));
          }, ServiceTimeoutMs);
          socket.addEventListener("open", (): void => {
            if (settled) {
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
            const waiter = nasWaiters.shift();
            if (waiter === undefined) {
              return;
            }
            const text = typeof event.data === "string" ? event.data : "";
            let parsed: unknown;
            try {
              parsed = JSON.parse(text);
            } catch {
              settleWaiter(waiter, null, new Error(`${runtimePrefix} 服务答复不完整`));
              return;
            }
            const reply = asReply(parsed);
            if (reply === null) {
              settleWaiter(waiter, null, new Error(`${runtimePrefix} 服务答复不完整`));
              return;
            }
            settleWaiter(waiter, reply, null);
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

      /**
       * 送出一笔并等对应的那条答复。
       * 连接还没有时先握手。服务没起来、超时或答复不是 JSON 时抛出，调用方当成未就绪。
       */
      async function postNas(request: NasRequest): Promise<NasReply> {
        const socket = await openSocket();
        return await new Promise<NasReply>((resolve, reject): void => {
          const waiter: NasWaiter = {
            done: false,
            resolve,
            reject,
            timer: setTimeout((): void => {
              settleWaiter(waiter, null, new Error(`${runtimePrefix} 服务没有应答`));
              socket.close();
            }, ServiceTimeoutMs),
          };
          nasWaiters.push(waiter);
          try {
            socket.send(JSON.stringify(request));
          } catch {
            settleWaiter(waiter, null, new Error(`${runtimePrefix} 服务没有应答`));
          }
        });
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
          const made = await postNas({ ...emptyRequest(), op: "mkdir", path: "/boot" });
          if (made.status !== NasStatusOk && made.status !== NasStatusExists) {
            return;
          }
          const opened = await postNas({ ...emptyRequest(), op: "open", path: "/boot/display", mode: ModeWrite });
          if (opened.status !== NasStatusOk || !Number.isInteger(opened.handle) || opened.handle < 1) {
            return;
          }
          handle = opened.handle;
          const written = await postNas({
            ...emptyRequest(),
            op: "write",
            handle,
            offset: 0,
            length: octets.length,
            data: encodeBase64(octets),
          });
          if (written.status !== NasStatusOk || written.length !== octets.length) {
            return;
          }
        } catch {
          /* 服务没起来时设置留在这一次运行里，下次再写。 */
        } finally {
          if (handle >= 1) {
            try {
              await postNas({ ...emptyRequest(), op: "close", handle });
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
          const looked = await postNas({ ...emptyRequest(), op: "stat", path });
          if (looked.status !== NasStatusOk || looked.kind !== NasKindFile || looked.size !== 1) {
            return null;
          }
          const opened = await postNas({ ...emptyRequest(), op: "open", path, mode: ModeRead });
          if (opened.status !== NasStatusOk || !Number.isInteger(opened.handle) || opened.handle < 1) {
            return null;
          }
          handle = opened.handle;
          const read = await postNas({
            ...emptyRequest(),
            op: "read",
            handle,
            offset: 0,
            length: 1,
          });
          if (read.status !== NasStatusOk || read.length !== 1) {
            return null;
          }
          const bytes = decodeBase64(read.data);
          const byte = bytes?.[0];
          if (byte === undefined) {
            return null;
          }
          return byte;
        } catch {
          return null;
        } finally {
          if (handle >= 1) {
            try {
              await postNas({ ...emptyRequest(), op: "close", handle });
            } catch {
              /* 连接已经断了，句柄随服务进程收掉。 */
            }
          }
        }
      }

      /**
       * 读一个文本文件。只用于调试对照表；上限 16 MiB，失败返回 null。
       * 分块读，避免一次把整份 JSON/WebSocket 帧撑大。
       */
      export async function readNasText(path: string): Promise<string | null> {
        const limit = 16 * 1024 * 1024;
        const chunk = 1024 * 1024;
        let handle = 0;
        try {
          const looked = await postNas({ ...emptyRequest(), op: "stat", path });
          if (looked.status !== NasStatusOk || looked.kind !== NasKindFile || !Number.isInteger(looked.size) || looked.size < 0 || looked.size > limit) {
            return null;
          }
          const opened = await postNas({ ...emptyRequest(), op: "open", path, mode: ModeRead });
          if (opened.status !== NasStatusOk || !Number.isInteger(opened.handle) || opened.handle < 1) {
            return null;
          }
          handle = opened.handle;
          const total = looked.size;
          const out = new Uint8Array(total);
          let offset = 0;
          while (offset < total) {
            const want = Math.min(chunk, total - offset);
            const read = await postNas({
              ...emptyRequest(),
              op: "read",
              handle,
              offset,
              length: want,
            });
            if (read.status !== NasStatusOk || read.length < 1) {
              return null;
            }
            const bytes = decodeBase64(read.data);
            if (bytes?.length !== read.length) {
              return null;
            }
            out.set(bytes, offset);
            offset += bytes.length;
          }
          return new TextDecoder().decode(out);
        } catch {
          return null;
        } finally {
          if (handle >= 1) {
            try {
              await postNas({ ...emptyRequest(), op: "close", handle });
            } catch {
              /* 连接已经断了，句柄随服务进程收掉。 */
            }
          }
        }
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
          const made = await postNas({ ...emptyRequest(), op: "mkdir", path: "/boot" });
          if (made.status !== NasStatusOk && made.status !== NasStatusExists) {
            return;
          }
          const opened = await postNas({ ...emptyRequest(), op: "open", path, mode: ModeWrite });
          if (opened.status !== NasStatusOk || !Number.isInteger(opened.handle) || opened.handle < 1) {
            return;
          }
          handle = opened.handle;
          const written = await postNas({
            ...emptyRequest(),
            op: "write",
            handle,
            offset: 0,
            length: 1,
            data: encodeBase64([byte]),
          });
          if (written.status !== NasStatusOk || written.length !== 1) {
            return;
          }
        } catch {
          /* 服务没起来时这一档只留在这一次运行里。 */
        } finally {
          if (handle >= 1) {
            try {
              await postNas({ ...emptyRequest(), op: "close", handle });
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
       * 把有符号毫秒写成 8 个小端八位组。
       * 不是安全整数时返回 false，调用方按内部失败处理，不得写成 0。
       */
      function writeSigned(bytes: Uint8Array, offset: number, value: number): boolean {
        if (!Number.isSafeInteger(value)) {
          return false;
        }
        let rest = BigInt(value);
        if (rest < 0n) {
          rest += 1n << 64n;
        }
        for (let index = 0; index < 8; index += 1) {
          bytes[offset + index] = Number(rest & 255n);
          rest >>= 8n;
        }
        return true;
      }

      /**
       * 把服务答复收成 offer 的应答八位组。
       * 查看是种类、4 个小端大小、8 个小端修改时间，一共 13 个八位组。
       * 打开是 2 个小端句柄。列目录是服务已经排好的记录。其余成功操作没有应答。
       */
      function replyBytes(verb: number, reply: NasReply): Uint8Array | null {
        if (verb === NasVerbStat) {
          if (reply.kind !== NasKindFile && reply.kind !== NasKindDirectory) {
            return null;
          }
          if (!Number.isInteger(reply.size) || reply.size < 0 || reply.size > 0xffffffff) {
            return null;
          }
          if (!Number.isSafeInteger(reply.mode) || reply.mode < 0 || reply.mode > 0xffffffff
            || !Number.isSafeInteger(reply.uid) || reply.uid < 0 || reply.uid > 0xffffffff
            || !Number.isSafeInteger(reply.gid) || reply.gid < 0 || reply.gid > 0xffffffff) {
            return null;
          }
          const bytes = new Uint8Array(25);
          bytes[0] = reply.kind;
          bytes[1] = reply.size & 255;
          bytes[2] = (reply.size >>> 8) & 255;
          bytes[3] = (reply.size >>> 16) & 255;
          bytes[4] = (reply.size >>> 24) & 255;
          if (!writeSigned(bytes, 5, reply.mtime)) {
            return null;
          }
          bytes[13] = reply.mode & 255;
          bytes[14] = (reply.mode >>> 8) & 255;
          bytes[15] = (reply.mode >>> 16) & 255;
          bytes[16] = (reply.mode >>> 24) & 255;
          bytes[17] = reply.uid & 255;
          bytes[18] = (reply.uid >>> 8) & 255;
          bytes[19] = (reply.uid >>> 16) & 255;
          bytes[20] = (reply.uid >>> 24) & 255;
          bytes[21] = reply.gid & 255;
          bytes[22] = (reply.gid >>> 8) & 255;
          bytes[23] = (reply.gid >>> 16) & 255;
          bytes[24] = (reply.gid >>> 24) & 255;
          return bytes;
        }
        if (verb === NasVerbOpen) {
          if (!Number.isInteger(reply.handle) || reply.handle < 1 || reply.handle > 0xffff) {
            return null;
          }
          return Uint8Array.of(reply.handle & 255, (reply.handle >>> 8) & 255);
        }
        if (verb === NasVerbClose || verb === NasVerbMkdir || verb === NasVerbRemove || verb === NasVerbRename || verb === NasVerbUtime || verb === NasVerbMeta) {
          return new Uint8Array(0);
        }
        if (verb === NasVerbSpace) {
          const bytes = new Uint8Array(16);
          if (!writeSigned(bytes, 0, reply.size) || !writeSigned(bytes, 8, reply.length)) {
            return null;
          }
          return bytes;
        }
        if (verb === NasVerbReaddir) {
          const bytes = decodeBase64(reply.data);
          if (bytes === null) {
            return null;
          }
          if (bytes.length !== reply.length) {
            return null;
          }
          return bytes;
        }
        return null;
      }

      /**
       * 一次完成一条带路径的操作。请求布局见 ZNP1。
       * 这不是新的操作码。返回前不留下会话。失败时 bytes 为空。
       */
      export async function offerCall(request: Uint8Array, replyMax: number): Promise<{ readonly status: number; readonly bytes: Uint8Array }> {
        const empty = new Uint8Array(0);
        if (!Number.isInteger(replyMax) || replyMax < 0 || replyMax > 268435456) {
          return { status: NasStatusBadArgument, bytes: empty };
        }
        if (request.length < 8 || request.length > TransferCeil) {
          return { status: NasStatusBadArgument, bytes: empty };
        }
        if (live.locked) {
          return { status: NasStatusBusy, bytes: empty };
        }
        const verb = request[0] ?? 0;
        const mode = request[1] ?? 0;
        const start = u32(request[2] ?? 0, request[3] ?? 0, request[4] ?? 0, request[5] ?? 0);
        const span = u16(request[6] ?? 0, request[7] ?? 0);
        if (verb === NasVerbWrite) {
          const data = request.subarray(8);
          if (span < 1 || span > 0xffff || data.length > TransferCeil) {
            return { status: data.length > TransferCeil ? NasStatusTooLong : NasStatusBadHandle, bytes: empty };
          }
          try {
            const fetched = await postNas({
              ...emptyRequest(),
              op: "write",
              handle: span,
              offset: start,
              length: data.length,
              data: encodeBase64(data),
            });
            if (fetched.status !== NasStatusOk || !Number.isInteger(fetched.length) || fetched.length < 0) {
              return { status: fetched.status === NasStatusOk ? NasStatusIo : fetched.status, bytes: empty };
            }
            const bytes = new Uint8Array(8);
            let rest = fetched.length;
            for (let index = 0; index < 8; index += 1) {
              bytes[index] = rest & 255;
              rest = Math.floor(rest / 256);
            }
            return { status: NasStatusOk, bytes };
          } catch {
            return { status: NasStatusNotReady, bytes: empty };
          }
        }
        let path0 = "";
        let path1 = "";
        const withPath = verb === NasVerbStat || verb === NasVerbOpen || verb === NasVerbMkdir || verb === NasVerbRemove || verb === NasVerbRename || verb === NasVerbReaddir || verb === NasVerbUtime || verb === NasVerbMeta;
        let atime = 0;
        let mtime = 0;
        let metaMode = 0;
        let metaUid = 0;
        let metaGid = 0;
        if (withPath) {
          const first = takePath(request, 8);
          if (first === null) {
            return { status: NasStatusBadName, bytes: empty };
          }
          path0 = first.text;
          if (verb === NasVerbUtime) {
            if (first.next + 16 !== request.length) {
              return { status: NasStatusBadArgument, bytes: empty };
            }
            atime = s64(request, first.next);
            mtime = s64(request, first.next + 8);
          } else if (verb === NasVerbMeta) {
            if (first.next + 12 !== request.length) {
              return { status: NasStatusBadArgument, bytes: empty };
            }
            metaMode = u32(request[first.next] ?? 0, request[first.next + 1] ?? 0, request[first.next + 2] ?? 0, request[first.next + 3] ?? 0);
            metaUid = u32(request[first.next + 4] ?? 0, request[first.next + 5] ?? 0, request[first.next + 6] ?? 0, request[first.next + 7] ?? 0);
            metaGid = u32(request[first.next + 8] ?? 0, request[first.next + 9] ?? 0, request[first.next + 10] ?? 0, request[first.next + 11] ?? 0);
          } else if (verb === NasVerbRename) {
            const second = takePath(request, first.next);
            if (second === null) {
              return { status: NasStatusBadName, bytes: empty };
            }
            if (second.next !== request.length) {
              return { status: NasStatusBadName, bytes: empty };
            }
            path1 = second.text;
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
        if (verb === NasVerbClose && (start < 1 || start > 0xffff)) {
          return { status: NasStatusBadHandle, bytes: empty };
        }
        /* 窗口长度 0 表示预算就是这次 offer 的应答上限，不再卡在 16 位。 */
        const readLimit = span === 0 ? replyMax : span;
        if (verb === NasVerbReaddir && (readLimit < 1 || readLimit > TransferCeil)) {
          return { status: NasStatusTooLong, bytes: empty };
        }
        const asked: NasRequest = {
          ...emptyRequest(),
          op: verb === NasVerbStat ? "stat"
            : verb === NasVerbOpen ? "open"
              : verb === NasVerbClose ? "close"
                : verb === NasVerbMkdir ? "mkdir"
                  : verb === NasVerbRemove ? "remove"
                    : verb === NasVerbRename ? "rename"
                      : verb === NasVerbUtime ? "utime"
                        : verb === NasVerbMeta ? "meta"
                          : verb === NasVerbSpace ? "space"
                            : "readdir",
          path: path0,
          from: path0,
          to: path1,
          handle: start,
          mode: verb === NasVerbMeta ? metaMode : mode,
          offset: verb === NasVerbUtime ? atime : verb === NasVerbMeta ? metaUid : start,
          length: verb === NasVerbUtime ? mtime : verb === NasVerbMeta ? metaGid : 0,
          index: start,
          limit: verb === NasVerbReaddir ? readLimit : 0,
        };
        wipe(live);
        live.locked = true;
        try {
          const fetched = await postNas(asked);
          if (fetched.status !== NasStatusOk) {
            return { status: fetched.status, bytes: empty };
          }
          const bytes = replyBytes(verb, fetched);
          if (bytes === null) {
            return { status: NasStatusIo, bytes: empty };
          }
          if (bytes.length > replyMax) {
            return { status: NasStatusTooLong, bytes: empty };
          }
          return { status: NasStatusOk, bytes };
        } catch {
          return { status: NasStatusNotReady, bytes: empty };
        } finally {
          live.locked = false;
        }
      }

      /**
       * 按句柄读一段，等价于 Begin、设句柄、设窗口、Exec、一次取走、End。
       * 会话在返回前结束。服务没有应答时状态是未就绪，不留下会话。
       * 每个句柄用独立会话，两个应用读不同文件可以同时在途，不共用 live 会话。
       * 请求长度就是应用要的长度；大块由 cat/wc 这样的调用方一次要 64 KiB。
       */
      export async function readHandle(handle: number, offset: number, count: number): Promise<{ readonly status: number; readonly bytes: Uint8Array }> {
        const empty = new Uint8Array(0);
        if (!Number.isInteger(handle) || handle < 1 || handle > 65535) {
          return { status: NasStatusBadHandle, bytes: empty };
        }
        if (!Number.isInteger(offset) || offset < 0 || offset > 0xffffffff) {
          return { status: NasStatusBadArgument, bytes: empty };
        }
        if (!Number.isInteger(count) || count < 0 || count > TransferCeil) {
          return { status: count > TransferCeil ? NasStatusTooLong : NasStatusBadArgument, bytes: empty };
        }
        if (count === 0) {
          return { status: NasStatusOk, bytes: empty };
        }
        /* 不做“多读后丢弃”：readHandle 只请求调用方要的字节。
           顺序读的预取由上层显式合并，不能在这里放大后丢掉。 */
        const want = count;
        if (live.locked) {
          return { status: NasStatusBusy, bytes: empty };
        }
        wipe(live);
        live.locked = true;
        live.handle = handle;
        live.offset = offset;
        live.length = want;
        const payload = Uint8Array.of(NasOpcodeExec, NasVerbRead, 0, 0, 0, 0, 0, 0);
        const fault = serviceFault(live, payload);
        if (fault !== null) {
          live.locked = false;
          return { status: fault, bytes: empty };
        }
        if (count === 0) {
          live.locked = false;
          return { status: NasStatusOk, bytes: empty };
        }
        let fetched: NasReply | null = null;
        try {
          fetched = await postNas(buildRequest(live, payload));
        } catch {
          fetched = null;
        }
        if (fetched === null) {
          live.locked = false;
          return { status: NasStatusNotReady, bytes: empty };
        }
        const replied = applyExec(live, payload, fetched);
        const status = replied[0] ?? NasStatusIo;
        if (status !== NasStatusOk) {
          live.locked = false;
          return { status, bytes: empty };
        }
        const remain = live.result.length - live.pullAt;
        const amount = Math.min(count, remain < 0 ? 0 : remain);
        const bytes = new Uint8Array(amount);
        for (let index = 0; index < amount; index += 1) {
          bytes[index] = live.result[live.pullAt + index] ?? 0;
        }
        live.pullAt += amount;
        live.locked = false;
        return { status: NasStatusOk, bytes };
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
          fetched = await postNas(plan.request);
        } catch {
          fetched = null;
        }
        return acceptNasWord(live, direction, payload, fetched);
      }

    }
  }
}
