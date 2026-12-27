/**
 * @module ZerOS.Hardware.Sandbox.SandboxRuntime
 * @description 沙盒里的程序文本与一次执行结果
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 按 ZSP2 收下文本、启动一次客程序、记下通过或失败。
 * 程序本身的异常只改状态。这一层不抛出那些异常。
 * 协议违规（方向、命令、超长追加）仍然抛出，那是交换本身不合法。
 * createSandboxRuntime 允许按端口/配置覆盖文本预算、故障说明预算和客核心。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 配置与工厂
 *   3. 默认实例与兼容导出
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as AssembleRoot } from "../Host/Assemble";
import { ZerOS as ConfigRoot } from "../Config/SandboxConfig";
import { ZerOS as StatusRoot } from "../Enum/SandboxStatus";
import { ZerOS as TracePageRoot } from "../../Diagnostics/Host/TracePage";
import { ZerOS as TraceOpRoot } from "../../Diagnostics/Enum/TraceOp";
import { ZerOS as MachineLayoutRoot } from "../../Machine/MachineLayout.generated";
import { ZerOS as ImageContractRoot } from "../../Cpu/Native/ImageContract";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Sandbox {
      const WordOctets = ConfigRoot.Hardware.Sandbox.SandboxConfig.WordOctets;
      const CommandReset = ConfigRoot.Hardware.Sandbox.SandboxConfig.CommandReset;
      const CommandAppend = ConfigRoot.Hardware.Sandbox.SandboxConfig.CommandAppend;
      const CommandRun = ConfigRoot.Hardware.Sandbox.SandboxConfig.CommandRun;
      const QueryStatus = ConfigRoot.Hardware.Sandbox.SandboxConfig.QueryStatus;
      const QueryTextLength = ConfigRoot.Hardware.Sandbox.SandboxConfig.QueryTextLength;
      const QueryFaultLength = ConfigRoot.Hardware.Sandbox.SandboxConfig.QueryFaultLength;
      const QueryFault = ConfigRoot.Hardware.Sandbox.SandboxConfig.QueryFault;
      const QueryRegister = ConfigRoot.Hardware.Sandbox.SandboxConfig.QueryRegister;
      const SandboxStatusEmpty = StatusRoot.Hardware.Sandbox.SandboxStatusEmpty;
      const SandboxStatusArmed = StatusRoot.Hardware.Sandbox.SandboxStatusArmed;
      const SandboxStatusRunning = StatusRoot.Hardware.Sandbox.SandboxStatusRunning;
      const SandboxStatusPassed = StatusRoot.Hardware.Sandbox.SandboxStatusPassed;
      const SandboxStatusFailed = StatusRoot.Hardware.Sandbox.SandboxStatusFailed;
      const assemble = AssembleRoot.Hardware.Sandbox.assemble;
      const traceInstant = TracePageRoot.Hardware.Diagnostics.traceInstant;
      const TraceOp = TraceOpRoot.Hardware.Diagnostics.TraceOp;
      const TraceLayer = TraceOpRoot.Hardware.Diagnostics.TraceLayer;
      const TraceHostEvent = TraceOpRoot.Hardware.Diagnostics.TraceHostEvent;
      const CoreSlotBits = ConfigRoot.Hardware.Sandbox.SandboxConfig.CoreSlotBits;
      const DataFloor = ConfigRoot.Hardware.Sandbox.SandboxConfig.DataFloor;
      const runtimePrefix = "[ZerOS.Hardware.Sandbox.SandboxRuntime]";
      const inspectImage = ImageContractRoot.Hardware.Cpu.inspectImage;
      type ImageInspection = ImageContractRoot.Hardware.Cpu.ImageInspection;

      export interface SandboxRuntimeOptions {
        readonly textMax?: number;
        readonly faultMax?: number;
        readonly guestCore?: number;
        readonly imageBytesMax?: number;
      }

      export interface SandboxRuntimeHandle {
        readonly textMax: number;
        readonly faultMax: number;
        readonly guestCore: number;
        readonly imageBytesMax: number;
        exchangeWord(direction: number, payload: Uint8Array): Uint8Array;
        takeLaunch(): { readonly lines: readonly string[]; readonly ticket: number } | null;
        noteGuestResult(resultTicket: number, ok: boolean, message: string, values: readonly bigint[]): void;
        /** ZSP2 只接受完整可执行映像，使用与普通装入相同的 ImageContract 校验与有效 imageBytes 预算。 */
        validateImage(octets: Uint8Array): ImageInspection;
      }

      function runtimeFail(message: string): never {
        throw new Error(`${runtimePrefix} ${message}`);
      }

      function optionInteger(value: unknown, fallback: number, minimum: number, maximum: number, name: string): number {
        const chosen = value === undefined ? fallback : value;
        if (typeof chosen !== "number" || !Number.isSafeInteger(chosen) || chosen < minimum || chosen > maximum) {
          runtimeFail(`${name} 超出范围`);
        }
        return chosen;
      }

      /** 创建一个独立沙盒实例；默认预算来自配置，不再写死 4096/256/客核 1。 */
      export function createSandboxRuntime(options: SandboxRuntimeOptions = {}): SandboxRuntimeHandle {
        const textMax = optionInteger(options.textMax, ConfigRoot.Hardware.Sandbox.SandboxConfig.TextMax, 1, Number.MAX_SAFE_INTEGER, "textMax");
        const faultMax = optionInteger(options.faultMax, ConfigRoot.Hardware.Sandbox.SandboxConfig.FaultMax, 0, Number.MAX_SAFE_INTEGER, "faultMax");
        const guestCore = optionInteger(options.guestCore, ConfigRoot.Hardware.Sandbox.SandboxConfig.GuestCore, 1, MachineLayoutRoot.Hardware.Machine.CoreCount - 1, "guestCore");
        const imageBytesMax = optionInteger(
          options.imageBytesMax,
          ImageContractRoot.Hardware.Cpu.ImageBudgetOctets,
          1,
          Number.MAX_SAFE_INTEGER,
          "imageBytesMax",
        );

        let status = SandboxStatusEmpty;
        let text = "";
        let fault = "";
        let ticket = 0;
        let launch: { readonly lines: readonly string[]; readonly ticket: number } | null = null;
        const registers = new Array<bigint>(8).fill(0n);

        function fail(message: string): never {
          throw new Error(`${runtimePrefix} ${message}`);
        }

        function decodeWord(payload: Uint8Array): bigint {
          if (payload.length !== WordOctets) {
            fail("沙盒交换的载荷不是 8 个八位组");
          }
          let word = 0n;
          for (let index = 0; index < WordOctets; index += 1) {
            const octet = payload[index] ?? 0;
            word += BigInt(octet) << BigInt(index * 8);
          }
          return word;
        }

        function encodeWord(word: bigint): Uint8Array {
          const octets = new Uint8Array(WordOctets);
          let rest = word;
          for (let index = 0; index < WordOctets; index += 1) {
            octets[index] = Number(rest & 0xffn);
            rest >>= 8n;
          }
          return octets;
        }

        function octetAt(word: bigint, index: number): number {
          return Number((word >> BigInt(index * 8)) & 0xffn);
        }

        function reset(): void {
          ticket += 1;
          text = "";
          fault = "";
          launch = null;
          status = SandboxStatusEmpty;
          for (let index = 0; index < registers.length; index += 1) {
            registers[index] = 0n;
          }
        }

        function appendText(word: bigint): void {
          if (status === SandboxStatusRunning) {
            fail("程序还在执行，不能追加文本");
          }
          const count = octetAt(word, 1);
          if (count < 1 || count > WordOctets - 2) {
            fail("追加长度不在 1 到 6");
          }
          if (text.length + count > textMax) {
            fail(`程序文本超过预算 ${String(textMax)} 个八位组`);
          }
          let piece = "";
          for (let index = 0; index < count; index += 1) {
            const code = octetAt(word, index + 2);
            if (code !== 0x0a && (code < 0x20 || code > 0x7e)) {
              fail("程序文本不是可打印 ASCII 或换行");
            }
            piece += String.fromCharCode(code);
          }
          text += piece;
          fault = "";
          status = SandboxStatusArmed;
        }

        function relocateGuestLine(line: string): string {
          const shift = guestCore * CoreSlotBits;
          return line.replace(/\d+/g, (token) => {
            const value = Number(token);
            if (!Number.isSafeInteger(value) || value < DataFloor) {
              return token;
            }
            return String(value + shift);
          });
        }

        function armRun(): bigint {
          if (status === SandboxStatusRunning) {
            return BigInt(status);
          }
          if (text.length < 1) {
            fault = `${runtimePrefix} 没有程序`;
            if (fault.length > faultMax) {
              fault = fault.slice(0, faultMax);
            }
            status = SandboxStatusFailed;
            return BigInt(status);
          }
          let lines: string[];
          try {
            lines = assemble(text.split("\n").map(relocateGuestLine));
          } catch (error: unknown) {
            fault = error instanceof Error ? error.message : `${runtimePrefix} 程序文本无法展开`;
            if (fault.length > faultMax) {
              fault = fault.slice(0, faultMax);
            }
            status = SandboxStatusFailed;
            return BigInt(status);
          }
          ticket += 1;
          launch = { lines, ticket };
          status = SandboxStatusRunning;
          fault = "";
          return BigInt(status);
        }

        function query(word: bigint): bigint {
          const code = octetAt(word, 0);
          if (code === QueryStatus) {
            return BigInt(status);
          }
          if (code === QueryTextLength) {
            return BigInt(text.length);
          }
          if (code === QueryFaultLength) {
            return BigInt(fault.length);
          }
          if (code === QueryFault) {
            const start = octetAt(word, 1);
            let packed = 0n;
            for (let index = 0; index < WordOctets; index += 1) {
              const source = start + index;
              const charCode = source < fault.length ? fault.charCodeAt(source) : 0;
              packed += BigInt(charCode & 0xff) << BigInt(index * 8);
            }
            return packed;
          }
          if (code >= QueryRegister && code < QueryRegister + registers.length) {
            const value = registers[code - QueryRegister] ?? 0n;
            return value & 0xffffffffffffffffn;
          }
          fail("沙盒没有这种读回请求");
        }

        function accept(word: bigint): bigint {
          const command = octetAt(word, 0);
          if (command === CommandReset) {
            reset();
            return BigInt(status);
          }
          if (command === CommandAppend) {
            appendText(word);
            return BigInt(text.length);
          }
          if (command === CommandRun) {
            return armRun();
          }
          fail("沙盒没有这种命令");
        }

        function exchangeWord(direction: number, payload: Uint8Array): Uint8Array {
          const word = decodeWord(payload);
          if (direction === 0) {
            const command = Number(word & 0xffffn);
            traceInstant(TraceOp.HostEvent, TraceLayer.Host, -1, TraceHostEvent.Sandbox, command);
            return encodeWord(accept(word));
          }
          if (direction === 1) {
            return encodeWord(query(word));
          }
          fail("沙盒交换方向不是 0 或 1");
        }

        function takeLaunch(): { readonly lines: readonly string[]; readonly ticket: number } | null {
          const pending = launch;
          launch = null;
          return pending;
        }

        function noteGuestResult(
          resultTicket: number,
          ok: boolean,
          message: string,
          values: readonly bigint[],
        ): void {
          if (resultTicket !== ticket || status !== SandboxStatusRunning) {
            return;
          }
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, -1, TraceHostEvent.SandboxResult, ok ? 1 : 0);
          for (let index = 0; index < registers.length; index += 1) {
            registers[index] = values[index] ?? 0n;
          }
          if (ok) {
            fault = "";
            status = SandboxStatusPassed;
            return;
          }
          fault = message.length > 0 ? message : `${runtimePrefix} 客程序失败`;
          if (fault.length > faultMax) {
            fault = fault.slice(0, faultMax);
          }
          status = SandboxStatusFailed;
        }

        function validateImage(octets: Uint8Array): ImageInspection {
          return inspectImage(octets, {
            role: "exec",
            maxEffectiveImageBytes: BigInt(imageBytesMax),
          });
        }

        return {
          textMax,
          faultMax,
          guestCore,
          imageBytesMax,
          exchangeWord,
          takeLaunch,
          noteGuestResult,
          validateImage,
        };
      }

      const defaultRuntime = createSandboxRuntime();

      /**
       * 一次交换。
       * 方向 0 改文本或启动。方向 1 只读状态、故障和寄存器。
       */
      export function exchangeWord(direction: number, payload: Uint8Array): Uint8Array {
        return defaultRuntime.exchangeWord(direction, payload);
      }

      /**
       * 取走刚刚由运行命令留下的启动请求。
       * 没有新请求时返回空。调用方负责把它交给 CPU。
       */
      export function takeLaunch(): { readonly lines: readonly string[]; readonly ticket: number } | null {
        return defaultRuntime.takeLaunch();
      }

      /**
       * CPU 把客程序的结局送回来。
       * 票号对不上说明期间已经复位或开始了下一次，这次结果丢掉。
       */
      export function noteGuestResult(
        resultTicket: number,
        ok: boolean,
        message: string,
        values: readonly bigint[],
      ): void {
        defaultRuntime.noteGuestResult(resultTicket, ok, message, values);
      }
    }
  }
}
