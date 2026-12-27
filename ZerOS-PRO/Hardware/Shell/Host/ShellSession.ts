/**
 * @file ShellSession.ts
 * @desc 把外部命令送进这一页里的 ZerOS 壳，并取回它写到控制台的正文。
 *
 * 当前目录留在客机壳里。这一页刷新后客机重新启动，目录回到起点。
 * Node 服务重启只会让这条连接重连，不会另开一个壳。
 */

import { ZerOS as LayoutRoot } from "../../Machine/MachineLayout.generated";
import { ZerOS as MotherboardRoot } from "../../Motherboard/Bootstrap/Motherboard";
import { ZerOS as TracePageRoot } from "../../Diagnostics/Host/TracePage";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Shell {
      const ScratchBaseBits = LayoutRoot.Hardware.Machine.ScratchBaseBits;
      const CapOut = 6144;
      const CapErr = 2032;
      const ErrCountBits = ScratchBaseBits + 49216;
      const ErrRingBits = ScratchBaseBits + 49280;
      const page = MotherboardRoot.Hardware.Motherboard.Motherboard;
      const traceStatus = TracePageRoot.Hardware.Diagnostics.traceStatus;
      const SessionUrl = "ws://127.0.0.1:8773/session";

      interface FeedHost {
        ZerOSFeedText?: (text: string) => Promise<number>;
      }

      interface CommandMessage {
        readonly type: string;
        readonly id: number;
        readonly command: string;
      }

      function sleep(ms: number): Promise<void> {
        return new Promise((resolve) => {
          setTimeout(resolve, ms);
        });
      }

      let kernelChain: Promise<void> = Promise.resolve();

      function readKernel(address: number, length: number): Promise<Uint8Array> {
        const run = kernelChain.then(() => page.ReadKernel(address, length));
        kernelChain = run.then(() => undefined, () => undefined);
        return run;
      }

      async function readWord(bitAddress: number): Promise<bigint> {
        const bytes = await readKernel(bitAddress, 8);
        let value = 0n;
        for (let index = 0; index < bytes.length && index < 8; index += 1) {
          value |= BigInt(bytes[index] ?? 0) << BigInt(index * 8);
        }
        return value;
      }

      async function readCapture(origin: number, capacity: number, before: bigint, after: bigint): Promise<Uint8Array> {
        const count = after - before;
        if (count <= 0n) {
          return new Uint8Array(0);
        }
        const take = count > BigInt(capacity) ? BigInt(capacity) : count;
        const start = Number((after - take) % BigInt(capacity));
        const length = Number(take);
        const first = Math.min(length, capacity - start);
        const head = await readKernel(origin + start * 8, first);
        if (first === length) {
          return head;
        }
        const tail = await readKernel(origin, length - first);
        const bytes = new Uint8Array(length);
        bytes.set(head, 0);
        bytes.set(tail, first);
        return bytes;
      }

      function plainText(bytes: Uint8Array): string {
        // eslint-disable-next-line no-control-regex
        return new TextDecoder("utf-8", { fatal: false }).decode(bytes).replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replace(/\u001b./g, "").replace(/\r/g, "");
      }

      function visibleText(bytes: Uint8Array, command: string): string {
        let text = plainText(bytes);
        if (text.startsWith(command)) {
          text = text.slice(command.length);
        }
        if (text.startsWith("\n")) {
          text = text.slice(1);
        }
        const prompt = text.lastIndexOf("┌──(");
        if (prompt >= 0) {
          text = text.slice(0, prompt);
        }
        const line = text.lastIndexOf("\n");
        const tail = line >= 0 ? text.slice(line + 1) : text;
        if (/^\(.*\)\[.*\]#\s*$/.test(tail)) {
          text = line >= 0 ? text.slice(0, line) : "";
        }
        return text.replace(/\n$/, "");
      }

      async function settledCounts(outAt: number, errAt: number): Promise<readonly [bigint, bigint]> {
        let out = await readWord(outAt);
        let err = await readWord(errAt);
        for (let turn = 0; turn < 12; turn += 1) {
          /* CPU 线程把抓取环和计数异步落到主板，先让这一次写有机会全部可见。 */
          await sleep(20);
          const nextOut = await readWord(outAt);
          const nextErr = await readWord(errAt);
          if (nextOut === out && nextErr === err) {
            return [out, err];
          }
          out = nextOut;
          err = nextErr;
        }
        return [out, err];
      }

      async function shellReady(): Promise<void> {
        const host = globalThis as { __zerosBoot?: readonly { readonly Name: string }[] };
        for (;;) {
          if (traceStatus().Prompts > 0) {
            return;
          }
          const marks = host.__zerosBoot;
          if (marks?.some((mark) => mark.Name === "prompt") === true) {
            return;
          }
          await sleep(50);
        }
      }

      async function runInGuest(command: string): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
        await shellReady();
        await settledCounts(ScratchBaseBits, ErrCountBits);
        const beforeOut = await readWord(ScratchBaseBits);
        const beforeErr = await readWord(ErrCountBits);
        const beforePrompt = traceStatus().Prompts;
        const feed = (globalThis as FeedHost).ZerOSFeedText;
        if (feed === undefined) {
          return { code: -1, stdout: "", stderr: "ZerOS shell is not ready" };
        }
        await feed(`${command}\n`);
        for (;;) {
          if (traceStatus().Prompts > beforePrompt) {
            break;
          }
          await sleep(30);
        }
        const [afterOut, afterErr] = await settledCounts(ScratchBaseBits, ErrCountBits);
        const outBytes = await readCapture(ScratchBaseBits + 64, CapOut, beforeOut, afterOut);
        const errBytes = await readCapture(ErrRingBits, CapErr, beforeErr, afterErr);
        const status = traceStatus().Status;
        return {
          code: status,
          stdout: visibleText(outBytes, command),
          stderr: visibleText(errBytes, ""),
        };
      }

      /**
       * 接上这一页的壳。连接断了就重连。
       * pagehide 之后不再重连：刷新会启动新客机，旧目录不带过去。
       */
      export function startShellSession(): void {
        let leave = false;
        window.addEventListener("pagehide", () => {
          leave = true;
        });
        let guestChain: Promise<void> = Promise.resolve();
        const runQueued = (command: string): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> => {
          const run = guestChain.then(() => runInGuest(command));
          guestChain = run.then(() => undefined, () => undefined);
          return run;
        };
        const connect = (): void => {
          if (leave) {
            return;
          }
          const socket = new WebSocket(SessionUrl);
          socket.addEventListener("message", (event: MessageEvent): void => {
            if (typeof event.data !== "string") {
              return;
            }
            let message: CommandMessage;
            try {
              message = JSON.parse(event.data) as CommandMessage;
            } catch {
              return;
            }
            if (message.type !== "command" || !Number.isInteger(message.id) || typeof message.command !== "string") {
              return;
            }
            void runQueued(message.command).then((result) => {
              if (socket.readyState === WebSocket.OPEN) {
                socket.send(JSON.stringify({ type: "result", id: message.id, ...result }));
              }
            }, (error: unknown) => {
              if (socket.readyState === WebSocket.OPEN) {
                const messageText = error instanceof Error ? error.message : "shell bridge failed";
                socket.send(JSON.stringify({ type: "result", id: message.id, code: -1, stdout: "", stderr: messageText }));
              }
            });
          });
          socket.addEventListener("close", (event: CloseEvent) => {
            if (!leave && event.code !== 4000) {
              setTimeout(connect, 400);
            }
          });
        };
        connect();
      }
    }
  }
}
