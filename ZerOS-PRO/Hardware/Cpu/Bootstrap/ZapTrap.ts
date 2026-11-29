/**
 * @module ZerOS.Hardware.Cpu.ZapTrap
 * @description 解析并校验 ZAP 直线 trap body，计算用户窗口内的 vIRQ 页
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只解析文本，不执行，不改核心。handler 必须是无标签、无控制流的直线序列，
 * 最后一条必须访存，宿主才有确定的结束边界。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 合同
 *   3. 解析
 *   4. 页面
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as InstructionRoot } from "../Structure/CpuInstruction";

/* -------------------------------------------------------------------------- */
/* 2. 合同                                                                     */
/* -------------------------------------------------------------------------- */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      type CpuInstruction = InstructionRoot.Hardware.Cpu.CpuInstruction;
      const parseCpuInstruction = InstructionRoot.Hardware.Cpu.parseCpuInstruction;

      /** handler 最多条数。宿主一次按这个长度收尾，不进入 shell 代码。 */
      export const ZapTrapHandlerLimit = 64;
      /** vIRQ 页固定 4 KiB。 */
      export const ZapTrapPageBytes = 4096;
      /** vIRQ 页与用户窗口末尾的距离（位）。 */
      export const ZapTrapPageBits = ZapTrapPageBytes * 8;

      const ZapTrapLocalOps = new Set<string>([
        "place", "add", "sub", "and", "or", "xor", "shl", "shr",
        "eq", "lt", "le", "gt", "ge", "not",
      ]);
      const ZapTrapMemoryOps = new Set<string>(["ldi", "sti"]);

      /** 一条 handler 是否允许。拒绝跳转、调用、系统调用、栈/帧和特权 op。 */
      export function zapTrapStepAllowed(step: CpuInstruction): boolean {
        if (ZapTrapLocalOps.has(step.Op) || ZapTrapMemoryOps.has(step.Op)) {
          return true;
        }
        return false;
      }

      /**
       * 解析 handler 文本。空行和 # 注释跳过。
       * 失败返回 null，调用方保持原状态；不抛，不部分登记。
       */
      export function parseZapTrapHandler(text: string): CpuInstruction[] | null {
        const lines = text.split(/\r?\n/u);
        const steps: CpuInstruction[] = [];
        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed.length < 1 || trimmed.startsWith("#")) {
            continue;
          }
          const step = parseCpuInstruction(trimmed);
          if (step === null || !zapTrapStepAllowed(step)) {
            return null;
          }
          steps.push(step);
          if (steps.length > ZapTrapHandlerLimit) {
            return null;
          }
        }
        if (steps.length < 1) {
          return null;
        }
        const last = steps[steps.length - 1];
        if (last === undefined || !ZapTrapMemoryOps.has(last.Op)) {
          return null;
        }
        return steps;
      }

      /** vIRQ 页位地址。窗口不足 4 KiB 或地址不落在窗口内时返回 null。 */
      export function zapTrapPageBits(boundOrigin: bigint, boundLength: bigint): bigint | null {
        if (boundLength < BigInt(ZapTrapPageBits) || boundLength % 8n !== 0n) {
          return null;
        }
        const page = boundOrigin + boundLength - BigInt(ZapTrapPageBits);
        if (page < boundOrigin) {
          return null;
        }
        return page;
      }
    }
  }
}
