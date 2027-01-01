/**
 * @module ZerOS.Hardware.Cpu.CpuSelfCheck
 * @description CPU 在核心挂载之后的自检
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 核对已挂载核心的停止状态、调度和保持位，再核对寄存器与一次访存。
 * UTF-8 在寄存器核对里，由核心 1 执行 Kernel/Text 编出的程序。
 * 寄存器核对之前，还会跑直循环、用户核失败、系统调用恢复和上下文槽。
 * 那些核对各自交还核心。自检结束时 0 号核心回到停止。写过的内存八位组恢复为 0。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. runCpuSelfCheck
 *   3. runCpuRegisterCheck
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as StateRoot } from "../Enum/CoreRunState";
import { ZerOS as RuntimeRoot } from "../Bootstrap/CpuRuntime";
import { ZerOS as OpcodeRoot } from "../../Motherboard/Enum/MemoryOpcode";
import { ZerOS as Zcp3Root } from "../Native/Zcp3Core";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      const CoreStateHalted = StateRoot.Hardware.Cpu.CoreStateHalted;
      const CoreStateRunning = StateRoot.Hardware.Cpu.CoreStateRunning;
      const declaredCount = RuntimeRoot.Hardware.Cpu.declaredCount;
      const coreState = RuntimeRoot.Hardware.Cpu.coreState;
      const coreIsHalted = RuntimeRoot.Hardware.Cpu.coreIsHalted;
      const schedule = RuntimeRoot.Hardware.Cpu.schedule;
      const halt = RuntimeRoot.Hardware.Cpu.halt;
      const clearInstalled = RuntimeRoot.Hardware.Cpu.clearInstalled;
      const restoreMounted = RuntimeRoot.Hardware.Cpu.restoreMounted;
      const pass = RuntimeRoot.Hardware.Cpu.pass;
      const take = RuntimeRoot.Hardware.Cpu.take;
      const place = RuntimeRoot.Hardware.Cpu.place;
      const add = RuntimeRoot.Hardware.Cpu.add;
      const binary = RuntimeRoot.Hardware.Cpu.binary;
      const load = RuntimeRoot.Hardware.Cpu.load;
      const store = RuntimeRoot.Hardware.Cpu.store;
      const MemoryOpcodeLoadOctet = OpcodeRoot.Hardware.Motherboard.MemoryOpcodeLoadOctet;
      const MemoryOpcodeStoreOctet = OpcodeRoot.Hardware.Motherboard.MemoryOpcodeStoreOctet;
      const MemoryOpcodeLoad64 = OpcodeRoot.Hardware.Motherboard.MemoryOpcodeLoad64;
      const MemoryOpcodeStore64 = OpcodeRoot.Hardware.Motherboard.MemoryOpcodeStore64;
      const clearGate = RuntimeRoot.Hardware.Cpu.clearGate;
      const checkPrefix = "[ZerOS.Hardware.Cpu.CpuSelfCheck]";

      function fail(message: string): never {
        throw new Error(`${checkPrefix} ${message}`);
      }

      /**
       * 核心已经全部挂上之后调用。
       * 单核实现只检查调度和停止。两个及以上核心再检查一次传递。
       */
      export function runCpuSelfCheck(): void {
        const count = declaredCount();
        if (count < 1) {
          fail("the core count has not been declared");
        }
        for (let ordinal = 0; ordinal < count; ordinal += 1) {
          if (coreState(ordinal) !== CoreStateHalted) {
            fail("a newly mounted core was not halted");
          }
        }
        schedule(0);
        if (coreState(0) !== CoreStateRunning) {
          fail("the core was still not running after schedule");
        }
        halt(0);
        if (coreState(0) !== CoreStateHalted) {
          fail("the core was still running after halt");
        }
        if (count >= 2) {
          pass(0, 1, 7n);
          if (take(1) !== 7n) {
            fail("the latch value is not the integer that was passed");
          }
          let emptyRejected = false;
          try {
            take(1);
          } catch {
            emptyRejected = true;
          }
          if (!emptyRejected) {
            fail("an empty latch was still taken");
          }
        }
      }

      function selfCheckErrorText(error: unknown): string {
        return error instanceof Error ? error.message : String(error);
      }

      /**
       * 失败后把自检装过的映像从每一颗已挂载核心上拿走。
       * 已经停下的核心直接清映像并交还窗口；状态不对时先记录，再试着 halt 一次。
       * 还有序列在跑就明确记下「映像留在原地」，不假装清干净了。
       */
      function cleanupMountedCoresAfterFailure(): string[] {
        const cleanupErrors: string[] = [];
        const mounted = declaredCount();
        clearGate();
        for (let ordinal = 0; ordinal < mounted; ordinal += 1) {
          try {
            if (!coreIsHalted(ordinal)) {
              const state = coreState(ordinal);
              cleanupErrors.push(`core ${String(ordinal)} was not halted when the check failed (state ${String(state)})`);
              try {
                halt(ordinal);
              } catch (error: unknown) {
                cleanupErrors.push(`core ${String(ordinal)} could not be halted: ${selfCheckErrorText(error)}`);
                continue;
              }
              if (!coreIsHalted(ordinal)) {
                cleanupErrors.push(`core ${String(ordinal)} still has a sequence in flight; its test image was left in place`);
                continue;
              }
            }
            clearInstalled(ordinal);
            restoreMounted(ordinal);
          } catch (error: unknown) {
            cleanupErrors.push(`core ${String(ordinal)} cleanup failed: ${selfCheckErrorText(error)}`);
          }
        }
        return cleanupErrors;
      }

      /** Probe the actual ZCP3 data path, including guard failures and W^X. */
      function checkZcp3Memory(): void {
        const Cpu = Zcp3Root.Hardware.Cpu;
        const memory = new Cpu.Zcp3Memory([{
          kind: "ram", start: 4096n, memory: new Uint8Array(4096), readable: true, writable: true, executable: false,
        }]);
        memory.storeWord(4096n, 8, 0x8877665544332211n);
        if (memory.loadWord(4097n, 1) !== 0x22n) fail("incorrect ZCP3 memory byte order");
        for (const check of [(): unknown => memory.fetchInstruction(4096n), (): unknown => memory.loadWord(8191n, 8)]) {
          try { check(); } catch (error: unknown) {
            if (error instanceof Cpu.Zcp3MemoryAccessError) continue;
            throw error;
          }
          fail("ZCP3 access outside rights or guard was accepted");
        }
      }

      /** 日常冷启动核实真实寄存器、访存、浮点、比较与清理，诊断启动还执行映像回归。 */
      export async function runCpuRegisterCheck(diagnostics = true): Promise<void> {
        let failure: unknown = null;
        let cleanupErrors: string[] = [];
        try {
          if (diagnostics) {
            checkZcp3Memory();
          }
          schedule(0);
          const placedLeft = await place(0, 0, 1n);
          const placedRight = await place(0, 1, 2n);
          if (placedLeft.Value !== 1n || placedRight.Value !== 2n) {
            fail("place did not write the integer into the register");
          }
          const sum = await add(0, 2, 0, 1);
          if (sum.Value !== 3n) {
            fail("add was not the exact sum of the two registers");
          }
          await store(0, MemoryOpcodeStoreOctet, 0n, 2);
          try {
            const loaded = await load(0, MemoryOpcodeLoadOctet, 0n, 3);
            if (loaded.Value !== 3n) {
              fail("load did not read back the sum stored from the register");
            }
            await place(0, 0, -2n);
            await place(0, 1, 3n);
            const product = await binary(0, "mul", 2, 0, 1);
            if (product.Value !== -6n) {
              fail("mul was not the exact product");
            }
            await store(0, MemoryOpcodeStore64, 64n, 2);
            const signed = await load(0, MemoryOpcodeLoad64, 64n, 3);
            if (signed.Value !== -6n) {
              fail("load did not read the two's-complement negative back into the register");
            }
            await place(0, 2, 0n);
            await store(0, MemoryOpcodeStore64, 64n, 2);
            await place(0, 0, 0x4000000000000000n);
            await place(0, 1, 0x4008000000000000n);
            const scaled = await binary(0, "fmul", 2, 0, 1);
            if (scaled.Value !== 0x4018000000000000n) {
              fail("float multiply did not produce the binary64 of 6");
            }
            const remainder = await binary(0, "fmod", 2, 0, 1);
            if (remainder.Value !== 0x4000000000000000n) {
              fail("float remainder did not produce the binary64 of 2");
            }
            await place(0, 0, -1n);
            await place(0, 1, 2n);
            const order = await binary(0, "lt", 2, 0, 1);
            if (order.Value !== 1n) {
              fail("lt did not compare the negative in mathematical integer order");
            }
          } finally {
            await place(0, 2, 0n);
            await store(0, MemoryOpcodeStoreOctet, 0n, 2);
            halt(0);
          }
          /* release 把窗口收成 0。装入程序和内核不是客程序，第一条写栈要回到刚挂载。 */
          const mounted = declaredCount();
          for (let ordinal = 1; ordinal < mounted; ordinal += 1) {
            restoreMounted(ordinal);
          }
        } catch (error: unknown) {
          failure = error;
        } finally {
          /* 中途失败时 0 号和 3 号可能还装着除零样本，3 号还可能带着客核心窗口。
             清理失败只记录，原错误仍然是这次探针失败的主体。 */
          if (failure !== null) {
            cleanupErrors = cleanupMountedCoresAfterFailure();
          }
        }
        if (failure !== null) {
          if (cleanupErrors.length === 0) {
            throw failure instanceof Error ? failure : new Error(selfCheckErrorText(failure), { cause: failure });
          }
          throw new Error(`${selfCheckErrorText(failure)}; cleanup failed: ${cleanupErrors.join("; ")}`, { cause: failure });
        }
      }
    }
  }
}
