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
      /** ZNP1 打开方式 3：追加，缺文件时创建。 */
      const ModeAppend = 3;
      /** 一条说明的上界。超过就当这次写失败，不写半条。 */
      const CrashLogLimit = 60000;

      /* ------------------------------------------------------------------ */
      /* 2. 去向                                                             */
      /* ------------------------------------------------------------------ */

      /** draw 送面板。console 只写控制台。drop 是已经呈过一帧，后来的失败不再呈。 */
      export type FaultChannel = "draw" | "console" | "drop";

      /**
       * 这一条失败该往哪送。
       * 显卡来源和画不出来的失败每次都写控制台，即使面板上已经有一帧。
       * alreadyShown 只挡住再画第二帧。控制台不看这个标记。
       * 要送出去的这一条在返回前交给落盘。已经呈过一帧的重复失败不再落盘。
       */
      export function faultChannel(record: FaultRecord, alreadyShown: boolean): FaultChannel {
        if (!record.Window || record.Source === FaultSourceGpu) {
          noteFaultLog(record);
          return "console";
        }
        if (alreadyShown) {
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
       */
      function hostWorker(): boolean {
        const scope = globalThis as unknown as { readonly WorkerGlobalScope?: unknown };
        return typeof scope.WorkerGlobalScope !== "undefined";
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
       * 一次失败的全文。七个协议字段和宿主栈都在，栈一帧一行。
       * 字段名和值都是 ASCII，不写寄存器或内存转储。
       */
      function crashText(record: FaultRecord): string {
        const lines: string[] = [];
        lines.push("[crash] begin");
        lines.push(`[crash] code=${String(record.Code)}`);
        lines.push(`[crash] source=${String(record.Source)}`);
        lines.push(`[crash] text=${ascii(record.Text)}`);
        lines.push(`[crash] core=${String(record.Core)}`);
        lines.push(`[crash] index=${String(record.Index)}`);
        lines.push(`[crash] op=${ascii(record.Op)}`);
        lines.push(`[crash] site=${ascii(record.Site)}`);
        lines.push(`[crash] at=${String(record.At)}`);
        lines.push(`[crash] stackCount=${String(record.Stack.length)}`);
        for (const frame of record.Stack) {
          lines.push(`[crash] stack=${ascii(frame)}`);
        }
        lines.push(`[crash] guestStackCount=${String(record.GuestStack.length)}`);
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
       * 追加一条说明。先建 /var 和 /var/log，再按追加方式打开、写、关闭。
       * 服务没起来、会话正忙或任何一步失败都只返回，不向调用方抛。
       */
      async function appendCrashLog(text: string): Promise<void> {
        try {
          const varMade = await offerCall(pathRequest(NasVerbMkdir, "/var"), 0);
          if (varMade.status !== NasStatusOk && varMade.status !== NasStatusExists) {
            return;
          }
          const made = await offerCall(pathRequest(NasVerbMkdir, CrashLogDir), 0);
          if (made.status !== NasStatusOk && made.status !== NasStatusExists) {
            return;
          }
          const opened = await offerCall(pathRequest(NasVerbOpen, CrashLogPath, ModeAppend), 2);
          if (opened.status !== NasStatusOk || opened.bytes.length < 2) {
            return;
          }
          const handle = (opened.bytes[0] ?? 0) | ((opened.bytes[1] ?? 0) << 8);
          if (handle < 1) {
            return;
          }
          try {
            const body = new TextEncoder().encode(text);
            const write = new Uint8Array(8 + body.length);
            write[0] = NasVerbWrite;
            write[6] = handle & 0xff;
            write[7] = (handle >>> 8) & 0xff;
            write.set(body, 8);
            await offerCall(write, 8);
          } finally {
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
        } catch {
          /* 日志不是失败画面的一部分。这里不能把异常带回去。 */
        }
      }

      /**
       * 记下这一次失败。只排一次异步追加，立刻返回，画面不等盘。
       * 调用方已经拿到同一份记录；这里读失败也不会改记录。
       */
      function noteFaultLog(record: FaultRecord): void {
        if (!hostWorker()) {
          return;
        }
        try {
          const text = crashText(record);
          if (text.length > CrashLogLimit) {
            return;
          }
          void appendCrashLog(text).catch((): void => undefined);
        } catch {
          /* 组装说明失败时保持原记录，仍然画蓝屏。 */
        }
      }
    }
  }
}
