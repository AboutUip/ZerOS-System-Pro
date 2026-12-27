/**
 * @module ZerOS.Hardware.Motherboard.FaultDelivery
 * @description 失败是送上面板还是只能写控制台
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 能画的失败只画一次。显卡来源，或错误帧自己没画成，改走控制台，不再求显卡画第二帧。
 * 显卡来源即使已经呈过一帧，仍然写控制台。
 * 不归类失败，也不执行指令。调用方把画和写控制台两件事交进来。
 * 真要送出去的失败，在画停机帧之前追加到 NAS 的 /var/log/crash.log。
 * 写日志不等待、不抛出：盘不在或服务没起来时，仍要画蓝屏。
 * 审计记录不静默覆盖或截掉：正文分块追加，超长文本带显式 truncated/omitted 字段。
 * 日志失败/丢弃计入 faultDeliveryStats，不假装成功。
 * 通电前的失败帧核对在页面线程直接调用去向判断，那不是真失败，也不落盘。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 去向
 *   3. 崩溃日志
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import type { ZerOS as FaultRoot } from "../../Cpu/Structure/FaultRecord";
import { ZerOS as SourceRoot } from "../../Cpu/Enum/FaultSource";
import { ZerOS as NasRoot } from "../../Nas/Bootstrap/NasRuntime";
import { ZerOS as NasStatusRoot } from "../../Nas/Enum/NasStatus";
import { ZerOS as NasVerbRoot } from "../../Nas/Enum/NasVerb";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Motherboard {
      type FaultRecord = FaultRoot.Hardware.Cpu.FaultRecord;
      const FaultSourceGpu = SourceRoot.Hardware.Cpu.FaultSourceGpu;
      const offerCall = NasRoot.Hardware.Nas.offerCall;
      const NasStatusOk = NasStatusRoot.Hardware.Nas.NasStatusOk;
      const NasStatusExists = NasStatusRoot.Hardware.Nas.NasStatusExists;
      const NasVerbClose = NasVerbRoot.Hardware.Nas.NasVerbClose;
      const NasVerbMkdir = NasVerbRoot.Hardware.Nas.NasVerbMkdir;
      const NasVerbOpen = NasVerbRoot.Hardware.Nas.NasVerbOpen;
      const NasVerbWrite = NasVerbRoot.Hardware.Nas.NasVerbWrite;
      /** 客路径。NAS 服务把它落到 Hardware/Nas/Root/var/log/crash.log。 */
      const CrashLogDir = "/var/log";
      const CrashLogPath = "/var/log/crash.log";
      /** ZNP2 打开方式 3：追加，缺文件时创建。 */
      const ModeAppend = 3;
      /** 一次写入帧的正文上限；更大的崩溃正文按块追加，不再因 60 KiB 静默丢弃。 */
      const CrashWriteChunk = 256 * 1024;

      /* ------------------------------------------------------------------ */
      /* 2. 去向                                                             */
      /* ------------------------------------------------------------------ */

      /** draw 送面板。console 只写控制台。drop 是已经呈过一帧，后来的失败不再呈。 */
      export type FaultChannel = "draw" | "console" | "drop";

      export interface FaultDeliveryStats {
        /** 进入 crash.log 队列的条数。 */
        readonly Queued: number;
        /** 已完整写入 NAS 的条数。 */
        readonly Logged: number;
        /** 写入失败或服务不可用的条数。 */
        readonly Failed: number;
        /** 因为已经有错误帧而抑制的重复上报条数。 */
        readonly Suppressed: number;
        /** 已写入的字节数。 */
        readonly Bytes: number;
        /** 当前仍在排队的条数。 */
        readonly Pending: number;
        /** 最近一次失败原因；没有失败时为空串。 */
        readonly LastError: string;
      }

      let queued = 0;
      let logged = 0;
      let failed = 0;
      let suppressed = 0;
      let writtenBytes = 0;
      let lastError = "";
      let pendingChain: Promise<void> = Promise.resolve();

      export function faultDeliveryStats(): FaultDeliveryStats {
        return {
          Queued: queued,
          Logged: logged,
          Failed: failed,
          Suppressed: suppressed,
          Bytes: writtenBytes,
          Pending: Math.max(0, queued - logged - failed),
          LastError: lastError,
        };
      }

      /** 等待当前排队的崩溃日志落盘（最多 timeoutMs）；返回是否已经清空。 */
      export async function settleFaultDelivery(timeoutMs = 3000): Promise<boolean> {
        if (Math.max(0, queued - logged - failed) === 0) {
          return true;
        }
        await Promise.race([
          pendingChain,
          new Promise<void>((resolve): void => {
            setTimeout(resolve, Math.max(1, timeoutMs));
          }),
        ]);
        return Math.max(0, queued - logged - failed) === 0;
      }

      /**
       * 这一条失败该往哪送。
       * 显卡来源和画不出来的失败每次都写控制台，即使面板上已经有一帧。
       * alreadyShown 只挡住再画第二帧。控制台不看这个标记。
       * 要送出去的这一条在返回前交给落盘。已经呈过一帧的重复失败不再落盘，但会计数。
       */
      export function faultChannel(record: FaultRecord, alreadyShown: boolean): FaultChannel {
        if (!record.Window || record.Source === FaultSourceGpu) {
          noteFaultLog(record);
          return "console";
        }
        if (alreadyShown) {
          suppressed += 1;
          return "drop";
        }
        noteFaultLog(record);
        return "draw";
      }

      /* ------------------------------------------------------------------ */
      /* 3. 崩溃日志                                                         */
      /* ------------------------------------------------------------------ */

      /**
       * 只有主板线程带着 NAS 会话。页面线程上的通电核对也会调用去向判断，
       * 但那是演练，不是一次机器失败，不能写进崩溃日志。
       * 浏览器 Worker 和 Node worker_threads 都没有 document 而带 postMessage。
       */
      function hostWorker(): boolean {
        const scope = globalThis as unknown as {
          readonly WorkerGlobalScope?: unknown;
          readonly document?: unknown;
          readonly postMessage?: unknown;
          readonly self?: unknown;
        };
        if (typeof scope.WorkerGlobalScope !== "undefined") {
          return true;
        }
        return typeof scope.document === "undefined"
          && typeof scope.self !== "undefined"
          && scope.self === globalThis
          && typeof scope.postMessage === "function";
      }

      /** 日志只留可打印 ASCII。字段换行会让下一行被读成另一条记录。 */
      function ascii(value: string): string {
        let out = "";
        for (let index = 0; index < value.length; index += 1) {
          const code = value.charCodeAt(index);
          out += code >= 0x20 && code <= 0x7e ? value.charAt(index) : "?";
        }
        return out;
      }

      /**
       * 一次失败的全文。完整地址、请求号和宿主/客机栈都在，栈一帧一行。
       * 不写寄存器或内存转储；截断/省略字段显式记录计数。
       */
      export function formatCrashLog(record: FaultRecord): string {
        const lines: string[] = [];
        lines.push("[crash] begin");
        lines.push(`[crash] code=${String(record.Code)}`);
        lines.push(`[crash] source=${String(record.Source)}`);
        lines.push(`[crash] text=${ascii(record.Text)}`);
        lines.push(`[crash] core=${String(record.Core)}`);
        lines.push(`[crash] index=${String(record.Index)}`);
        lines.push(`[crash] op=${ascii(record.Op)}`);
        lines.push(`[crash] site=${ascii(record.Site)}`);
        lines.push(`[crash] address=${ascii(record.Address)}`);
        lines.push(`[crash] request=${ascii(record.Request)}`);
        lines.push(`[crash] at=${String(record.At)}`);
        lines.push(`[crash] truncated=${record.Truncated ? "yes" : "no"}`);
        lines.push(`[crash] stackCount=${String(record.Stack.length)}`);
        lines.push(`[crash] stackOmitted=${String(record.OmittedHostFrames)}`);
        for (const frame of record.Stack) {
          lines.push(`[crash] stack=${ascii(frame)}`);
        }
        lines.push(`[crash] guestStackCount=${String(record.GuestStack.length)}`);
        lines.push(`[crash] guestStackOmitted=${String(record.OmittedGuestFrames)}`);
        for (const frame of record.GuestStack) {
          lines.push(`[crash] guestStack=${ascii(frame)}`);
        }
        lines.push("[crash] end");
        return `${lines.join("\n")}\n`;
      }

      /** 带计数字符串的一条路径请求。请求头 8 个八位组，后面是两字节长度和正文。 */
      function pathRequest(verb: number, path: string, mode = 0): Uint8Array {
        const bytes = ascii(path);
        const request = new Uint8Array(10 + bytes.length);
        request[0] = verb & 0xff;
        request[1] = mode & 0xff;
        request[8] = bytes.length & 0xff;
        request[9] = (bytes.length >>> 8) & 0xff;
        for (let index = 0; index < bytes.length; index += 1) {
          request[10 + index] = bytes.charCodeAt(index) & 0xff;
        }
        return request;
      }

      /**
       * 追加一条说明。先建 /var 和 /var/log，再按追加方式打开、分块写、关闭。
       * 服务没起来、会话正忙或任何一步失败都只返回失败原因，不向调用方抛。
       */
      function statusCode(status: number): number {
        return status !== 0 ? status : 1;
      }

      async function appendCrashLog(text: string): Promise<number> {
        let handle = 0;
        try {
          const varMade = await offerCall(pathRequest(NasVerbMkdir, "/var"), 0);
          if (varMade.status !== NasStatusOk && varMade.status !== NasStatusExists) {
            return -statusCode(varMade.status);
          }
          const made = await offerCall(pathRequest(NasVerbMkdir, CrashLogDir), 0);
          if (made.status !== NasStatusOk && made.status !== NasStatusExists) {
            return -statusCode(made.status);
          }
          const opened = await offerCall(pathRequest(NasVerbOpen, CrashLogPath, ModeAppend), 2);
          if (opened.status !== NasStatusOk || opened.bytes.length < 2) {
            return -statusCode(opened.status);
          }
          handle = (opened.bytes[0] ?? 0) | ((opened.bytes[1] ?? 0) << 8);
          if (handle < 1) {
            return -1;
          }
          const body = new TextEncoder().encode(text);
          let writtenTotal = 0;
          while (writtenTotal < body.length) {
            const piece = body.subarray(writtenTotal, Math.min(body.length, writtenTotal + CrashWriteChunk));
            const write = new Uint8Array(8 + piece.length);
            write[0] = NasVerbWrite;
            write[6] = handle & 0xff;
            write[7] = (handle >>> 8) & 0xff;
            write.set(piece, 8);
            const reply = await offerCall(write, 8);
            if (reply.status !== NasStatusOk) {
              return -statusCode(reply.status);
            }
            const done = reply.bytes.length >= 8
              ? Number(new DataView(reply.bytes.buffer, reply.bytes.byteOffset, 8).getBigUint64(0, true))
              : piece.length;
            if (done < 1) {
              return -5;
            }
            writtenTotal += done;
          }
          return writtenTotal;
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
          return -1;
        } finally {
          if (handle >= 1) {
            const close = new Uint8Array(8);
            close[0] = NasVerbClose;
            close[2] = handle & 0xff;
            close[3] = (handle >>> 8) & 0xff;
            try {
              await offerCall(close, 0);
            } catch {
              /* 连接已经断了，句柄随服务进程收掉。 */
            }
          }
        }
      }

      /**
       * 记下这一次失败。排一次异步追加，立刻返回，画面不等盘。
       * 写入失败显式计入 Failed/LastError；不静默吞掉。
       */
      function noteFaultLog(record: FaultRecord): void {
        if (!hostWorker()) {
          return;
        }
        try {
          const text = formatCrashLog(record);
          queued += 1;
          pendingChain = pendingChain.then(
            async (): Promise<void> => {
              const result = await appendCrashLog(text);
              const bytes = new TextEncoder().encode(text).length;
              if (result >= 0) {
                logged += 1;
                writtenBytes += bytes;
              } else {
                failed += 1;
                if (lastError.length === 0) {
                  lastError = `crash log append failed (${String(result)})`;
                }
              }
            },
            (): void => {
              failed += 1;
              lastError = "crash log queue rejected";
            },
          );
        } catch (error) {
          failed += 1;
          lastError = error instanceof Error ? error.message : String(error);
        }
      }
    }
  }
}
