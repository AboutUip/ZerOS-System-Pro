/**
 * @module ZerOS.Hardware.Cpu.Zcp3Core
 * @description ZCP3 固定 16 B 指令编解码、RAM/MMIO 内存模型与全部 57 条已登记指令执行器
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只消费 Documents/Protocol/PhysicalHardware/Cpu 的 ZCP3 登记与 CallingConvention /
 * Blocks 规则：严格字段校验的解码/编码、64 个 64 位寄存器、16 B 取指与 PC 语义、
 * 57 个操作码的语义执行、同步陷入帧与 trapret、块指令的预验证、结构化故障与
 * 源位置、只读/可执行映射、MMIO 设备回调限制，以及可抢占的有界执行片。
 * 不实现内核调度、进程、文件、驱动或 GPU 后端；系统服务与队列绑定通过显式
 * 平台钩子接入，未接绑定或未提供钩子时返回受控 UNSUPPORTED。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 常量、状态与类型
 *   2. 操作码登记表
 *   3. 故障与源位置
 *   4. 严格解码与编码
 *   5. 内存模型（RAM、只读/可执行映射、MMIO 设备、原子与块访问检查）
 *   6. 执行核心（取指、单步、陷入、57 指令、有界切片）
 */

import { ZerOS as ScanvRoot } from "../Structure/Scanv";
import { ZerOS as CpuConfigRoot } from "../Config/CpuConfig";
import { ZerOS as CompareRoot } from "../../Memory/Compare";
import { ZerOS as ChecksumRoot } from "../../Memory/Checksum";
import { ZerOS as FloatRoot } from "./FloatOps";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      /* -------------------------------------------------------------------- */
      /* 1. 常量、状态与类型                                                  */
      /* -------------------------------------------------------------------- */

      export const Zcp3InstructionBytes = 16;
      export const Zcp3RegisterCount = CpuConfigRoot.Hardware.Cpu.Config.RegisterCount;
      export const Zcp3OpcodeCount = 57;
      const FloatOps = FloatRoot.Hardware.Cpu;
      export const Zcp3WordBytes = 8;
      export const Zcp3TrapFrameWords = 74;
      export const Zcp3TrapFrameBytes = 592;
      export const Zcp3DefaultBlockBytes = 64n * 1024n * 1024n;
      export const Zcp3DefaultVectors = 1024n;

      export const Zcp3U64Limit = 1n << 64n;
      export const Zcp3U64Max = Zcp3U64Limit - 1n;
      export const Zcp3I64Min = -(1n << 63n);
      export const Zcp3I64Max = (1n << 63n) - 1n;
      export const Zcp3CanonicalNaN = 0x7ff8000000000000n;

      export const Zcp3Status = {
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
      } as const;

      export type Zcp3StatusCode = (typeof Zcp3Status)[keyof typeof Zcp3Status];

      export const Zcp3StatusNames: readonly string[] = [
        "OK",
        "INVALID",
        "UNSUPPORTED",
        "DENIED",
        "FAULT",
        "OVERFLOW",
        "RESOURCE",
        "AGAIN",
        "BUSY",
        "STALE",
        "NOTFOUND",
        "SMALL",
        "CANCELLED",
        "TIMEOUT",
      ];

      export function zcp3StatusName(status: number): string {
        return Zcp3StatusNames[status] ?? "UNKNOWN";
      }

      export const Zcp3UsesD = 1;
      export const Zcp3UsesA = 2;
      export const Zcp3UsesB = 4;
      export const Zcp3UsesC = 8;
      export const Zcp3UsesW = 16;
      export const Zcp3UsesI = 32;

      export type Zcp3FieldName =
        | "opcode"
        | "D"
        | "A"
        | "B"
        | "C"
        | "W"
        | "reserved"
        | "I"
        | "Pc"
        | "Target"
        | "Line"
        | "-";

      export type Zcp3CodecErrorCode =
        | "UnknownOpcode"
        | "ReservedByteNonZero"
        | "NopNonZero"
        | "RegisterOutOfRange"
        | "UnusedFieldNonZero"
        | "WidthNotAllowed"
        | "InvalidWidth"
        | "FieldConstraint"
        | "InvalidInstructionSize"
        | "PcMisaligned"
        | "PcOutOfRange"
        | "PcOverflow"
        | "BranchTargetOverflow"
        | "BranchTargetMisaligned";

      export interface Zcp3Instruction {
        readonly opcode: number;
        readonly D: number;
        readonly A: number;
        readonly B: number;
        readonly C: number;
        readonly W: number;
        readonly I: bigint;
      }

      export interface Zcp3SourceSite {
        readonly line: number;
        readonly file?: string;
        readonly function?: string;
      }

      export interface Zcp3SourceLocation {
        readonly file: string | null;
        readonly line: number;
        readonly functionName: string | null;
      }

      export interface Zcp3DecodeLocation {
        readonly pc?: bigint;
        readonly instructionIndex?: number;
        readonly source?: Zcp3SourceLocation | null;
      }

      export interface Zcp3QueueItem {
        readonly binding: bigint;
        readonly queue: bigint;
      }

      export interface Zcp3QueuePlatform {
        submit(binding: bigint, envelopes: readonly Uint8Array[], core: Zcp3Core): number | bigint;
        complete(binding: bigint, queue: bigint, capacity: number, core: Zcp3Core): readonly Uint8Array[];
        waitAny(items: readonly Zcp3QueueItem[], deadline: bigint, core: Zcp3Core): number | bigint | null;
      }

      export interface Zcp3Platform {
        readonly platformCall?: (group: bigint, operation: bigint, args: readonly bigint[], core: Zcp3Core,
          address: bigint) => number | bigint | null;
        readonly svc?: (envelope: Uint8Array, address: bigint, core: Zcp3Core) => number | bigint | null;
        readonly queue?: Zcp3QueuePlatform;
        readonly fence?: (core: Zcp3Core) => void;
      }

      /** Host completion capability. Each invocation, even at the same PC, has a fresh identity. */
      export interface Zcp3PlatformCall {
        readonly group: bigint;
        readonly operation: bigint;
        readonly args: readonly bigint[];
        readonly address: bigint;
        readonly pc: bigint;
      }

      // ZCP3 §3.2. Reserved selectors are not delegated to a host handler.
      const platformArity: readonly (Readonly<Record<number, number>> | undefined)[] = [
        undefined,
        { 1:1, 2:1, 3:2, 6:1, 7:3, 8:0, 9:1, 14:1, 15:0, 16:1, 17:1, 18:1, 19:1, 20:0,
          21:2, 22:2, 23:5, 24:1, 25:2, 26:2, 31:0, 33:1, 34:3, 35:2, 36:0, 37:3, 39:2, 40:2,
          41:2, 42:5, 43:1, 44:2, 45:3, 46:2, 47:3, 48:1, 49:5, 50:4, 51:5, 52:5, 53:1, 54:5, 55:4 },
        { 1:3 }, { 1:5, 2:0 }, { 1:1, 2:2, 3:3, 4:3, 5:5, 6:5 }, { 1:3, 2:3, 3:2 }, { 1:2, 2:4, 3:0, 4:0 },
      ];

      export interface Zcp3CoreOptions {
        readonly pc?: bigint;
        readonly mode?: 0 | 1;
        readonly space?: bigint;
        readonly epoch?: bigint;
        readonly context?: bigint;
        readonly stackTop?: bigint;
        readonly codeBase?: bigint;
        readonly sourceFile?: string;
        readonly sourceSites?: readonly (Zcp3SourceSite | null)[];
        readonly blockBytes?: bigint;
        readonly vectors?: bigint;
        readonly platform?: Zcp3Platform;
        readonly registers?: readonly bigint[];
        readonly trapEntry?: bigint;
        readonly trapStackTop?: bigint;
      }

      export interface Zcp3CoreState {
        readonly pc: bigint;
        readonly registers: readonly bigint[];
        readonly mode: 0 | 1;
        readonly space: bigint;
        readonly epoch: bigint;
        readonly context: bigint;
        readonly stackTop: bigint;
        readonly trapEntry: bigint;
        readonly trapStackTop: bigint;
        readonly trapDepth: number;
        readonly continuation: bigint;
        readonly halted: boolean;
        readonly faulted: boolean;
        readonly retired: number;
      }

      export interface Zcp3StepOutcome {
        readonly kind: "continue" | "halt" | "yield" | "trap" | "fault";
        readonly pc: bigint;
        readonly nextPc: bigint;
        readonly instruction: Zcp3Instruction | null;
        readonly fault: Zcp3Fault | null;
        readonly trapKind: "service" | "fault" | null;
      }

      export interface Zcp3RunHooks {
        readonly shouldPreempt?: () => boolean;
        readonly onStep?: (outcome: Zcp3StepOutcome, core: Zcp3Core) => void;
        /** Poll shouldPreempt every N instructions (default 1; onStep forces 1). */
        readonly preemptStride?: number;
      }

      export interface Zcp3RunResult {
        readonly kind: "halt" | "yield" | "preempted" | "fault" | "limit" | "service-wait";
        readonly steps: number;
        readonly fault: Zcp3Fault | null;
        readonly state: Zcp3CoreState;
      }

      /* -------------------------------------------------------------------- */
      /* 2. 操作码登记表                                                      */
      /* -------------------------------------------------------------------- */

      export interface Zcp3OpcodeInfo {
        readonly opcode: number;
        readonly name: string;
        readonly uses: number;
        readonly signedI: boolean;
        readonly minI: bigint;
        readonly maxI: bigint;
        readonly minB: number;
        readonly minC: number;
      }

      const OpD = Zcp3UsesD;
      const OpA = Zcp3UsesA;
      const OpB = Zcp3UsesB;
      const OpC = Zcp3UsesC;
      const OpW = Zcp3UsesW;
      const OpI = Zcp3UsesI;

      function opcode(
        code: number,
        name: string,
        uses: number,
        signedI: boolean,
        minI: bigint,
        maxI: bigint,
        minB: number,
        minC: number,
      ): Zcp3OpcodeInfo {
        return { opcode: code, name, uses, signedI, minI, maxI, minB, minC };
      }

      const kDAB = OpD | OpA | OpB;
      const kDA = OpD | OpA;
      const kDABC = OpD | OpA | OpB | OpC;

      export const Zcp3Opcodes: readonly Zcp3OpcodeInfo[] = [
        opcode(0, "nop", 0, false, 0n, Zcp3U64Max, 0, 0),
        opcode(1, "const", OpD | OpI, false, 0n, Zcp3U64Max, 0, 0),
        opcode(2, "mov", kDA, false, 0n, Zcp3U64Max, 0, 0),
        opcode(3, "add", kDAB, false, 0n, Zcp3U64Max, 0, 0),
        opcode(4, "sub", kDAB, false, 0n, Zcp3U64Max, 0, 0),
        opcode(5, "mul", kDAB, false, 0n, Zcp3U64Max, 0, 0),
        opcode(6, "udiv", kDAB, false, 0n, Zcp3U64Max, 0, 0),
        opcode(7, "sdiv", kDAB, false, 0n, Zcp3U64Max, 0, 0),
        opcode(8, "rem", kDAB, false, 0n, Zcp3U64Max, 0, 0),
        opcode(9, "and", kDAB, false, 0n, Zcp3U64Max, 0, 0),
        opcode(10, "or", kDAB, false, 0n, Zcp3U64Max, 0, 0),
        opcode(11, "xor", kDAB, false, 0n, Zcp3U64Max, 0, 0),
        opcode(12, "shl", kDAB, false, 0n, Zcp3U64Max, 0, 0),
        opcode(13, "shr", kDAB, false, 0n, Zcp3U64Max, 0, 0),
        opcode(14, "sar", kDAB, false, 0n, Zcp3U64Max, 0, 0),
        opcode(15, "eq", kDAB, false, 0n, Zcp3U64Max, 0, 0),
        opcode(16, "lt", kDAB, false, 0n, Zcp3U64Max, 0, 0),
        opcode(17, "ult", kDAB, false, 0n, Zcp3U64Max, 0, 0),
        opcode(18, "load", OpD | OpA | OpW | OpI, true, 0n, Zcp3U64Max, 0, 0),
        opcode(19, "store", OpA | OpB | OpW | OpI, true, 0n, Zcp3U64Max, 0, 0),
        opcode(20, "cas", kDABC, false, 0n, Zcp3U64Max, 0, 0),
        opcode(21, "fetchadd", kDAB, false, 0n, Zcp3U64Max, 0, 0),
        opcode(22, "fence", 0, false, 0n, Zcp3U64Max, 0, 0),
        opcode(23, "jz", OpA | OpI, true, 0n, Zcp3U64Max, 0, 0),
        opcode(24, "jnz", OpA | OpI, true, 0n, Zcp3U64Max, 0, 0),
        opcode(25, "jump", OpA | OpI, true, 0n, Zcp3U64Max, 0, 0),
        opcode(26, "call", OpD | OpA | OpI, true, 0n, Zcp3U64Max, 0, 0),
        opcode(27, "svc", kDA, false, 0n, Zcp3U64Max, 0, 0),
        opcode(28, "yield", 0, false, 0n, Zcp3U64Max, 0, 0),
        opcode(29, "move", kDABC, false, 0n, Zcp3U64Max, 0, 0),
        opcode(30, "repeat", kDABC, false, 0n, Zcp3U64Max, 0, 0),
        opcode(31, "movev", kDAB, false, 0n, Zcp3U64Max, 0, 0),
        opcode(32, "compare", kDABC, false, 0n, Zcp3U64Max, 0, 0),
        opcode(33, "locate", kDABC | OpI, false, 1n, Zcp3U64Max, 0, 0),
        opcode(34, "scanv", kDABC, false, 0n, Zcp3U64Max, 0, 0),
        opcode(35, "transcode", kDABC, false, 0n, Zcp3U64Max, 0, 0),
        opcode(36, "submit", kDABC, false, 0n, Zcp3U64Max, 0, 1),
        opcode(37, "complete", kDABC | OpI, false, 1n, Zcp3U64Max, 0, 0),
        opcode(38, "waitany", kDABC, false, 0n, Zcp3U64Max, 1, 0),
        opcode(39, "trapret", OpA, false, 0n, Zcp3U64Max, 0, 0),
        opcode(40, "halt", 0, false, 0n, Zcp3U64Max, 0, 0),
        opcode(41, "fadd", kDAB, false, 0n, Zcp3U64Max, 0, 0),
        opcode(42, "fsub", kDAB, false, 0n, Zcp3U64Max, 0, 0),
        opcode(43, "fmul", kDAB, false, 0n, Zcp3U64Max, 0, 0),
        opcode(44, "fdiv", kDAB, false, 0n, Zcp3U64Max, 0, 0),
        opcode(45, "flt", kDAB, false, 0n, Zcp3U64Max, 0, 0),
        opcode(46, "itof", kDA, false, 0n, Zcp3U64Max, 0, 0),
        opcode(47, "ftoi", kDA, false, 0n, Zcp3U64Max, 0, 0),
        opcode(48, "spread", kDABC | OpI, false, 1n, Zcp3U64Max, 0, 0),
        opcode(49, "span", kDABC, false, 0n, Zcp3U64Max, 0, 0),
        opcode(50, "scan", kDABC | OpI, false, 0n, 5n, 0, 0),
        opcode(51, "vector", kDABC | OpI, false, 0n, 3n, 0, 0),
        opcode(52, "trapset", OpA | OpB, false, 0n, Zcp3U64Max, 0, 0),
        opcode(53, "sum16", kDABC, false, 0n, Zcp3U64Max, 0, 0),
        opcode(54, "f32op", kDAB | OpI, false, 0n, 12n, 0, 0),
        opcode(55, "f128op", kDAB | OpI, false, 0n, 14n, 0, 0),
        opcode(56, "platform", kDAB | OpI, false, 0n, 0xffffffffn, 0, 0),
      ];

      export function findZcp3Opcode(code: number): Zcp3OpcodeInfo | null {
        if (!Number.isInteger(code) || code < 0 || code >= Zcp3Opcodes.length) {
          return null;
        }
        return Zcp3Opcodes[code] ?? null;
      }

      function usesField(info: Zcp3OpcodeInfo, field: Zcp3FieldName): boolean {
        if (field === "D") return (info.uses & OpD) !== 0;
        if (field === "A") return (info.uses & OpA) !== 0;
        if (field === "B") return (info.uses & OpB) !== 0;
        if (field === "C") return (info.uses & OpC) !== 0;
        if (field === "W") return (info.uses & OpW) !== 0;
        if (field === "I") return (info.uses & OpI) !== 0;
        return false;
      }

      /* -------------------------------------------------------------------- */
      /* 3. 故障与源位置                                                      */
      /* -------------------------------------------------------------------- */

      export interface Zcp3FaultInit {
        readonly status: number;
        readonly code?: string;
        readonly detail: string;
        readonly pc: bigint;
        readonly instructionIndex?: number;
        readonly field?: Zcp3FieldName | null;
        readonly mnemonic?: string | null;
        readonly address?: bigint | null;
        readonly source?: Zcp3SourceLocation | null;
      }

      export class Zcp3Fault extends Error {
        readonly status: number;
        readonly statusName: string;
        readonly code: string;
        readonly detail: string;
        readonly pc: bigint;
        readonly instructionIndex: number;
        readonly field: Zcp3FieldName | null;
        readonly mnemonic: string | null;
        readonly address: bigint | null;
        readonly source: Zcp3SourceLocation | null;

        constructor(init: Zcp3FaultInit) {
          const statusName = zcp3StatusName(init.status);
          const code = init.code ?? statusName;
          const instructionIndex = init.instructionIndex ?? -1;
          const field = init.field ?? null;
          const mnemonic = init.mnemonic ?? null;
          const address = init.address ?? null;
          const source = init.source ?? null;
          const where = source !== null
            ? ` (${source.file ?? "<source>"}:${source.line.toString()})`
            : "";
          const fieldText = field !== null && field !== "-" ? ` field=${field}` : "";
          super(
            `ZCP3 ${code} at instruction #${instructionIndex.toString()}${where} `
              + `pc=0x${init.pc.toString(16).padStart(16, "0")}${fieldText}: ${init.detail}`,
          );
          this.name = "Zcp3Fault";
          this.status = init.status;
          this.statusName = statusName;
          this.code = code;
          this.detail = init.detail;
          this.pc = init.pc;
          this.instructionIndex = instructionIndex;
          this.field = field;
          this.mnemonic = mnemonic;
          this.address = address;
          this.source = source;
        }
      }

      export class Zcp3ExecError extends Error {
        readonly status: number;
        readonly detail: string;
        readonly address: bigint | null;
        readonly field: Zcp3FieldName | null;

        constructor(status: number, detail: string, address: bigint | null = null, field: Zcp3FieldName | null = null) {
          super(detail);
          this.name = "Zcp3ExecError";
          this.status = status;
          this.detail = detail;
          this.address = address;
          this.field = field;
        }
      }

      /**
       * step() signals a suspended svc or platform instruction without retirement.
       * Only svc retries its hook; platform uses an explicit completion token.
       */
      export class Zcp3ServiceWait extends Error {
        readonly envelopeAddress: bigint;

        constructor(envelopeAddress: bigint) {
          super(`ZCP3 waits for completion at 0x${envelopeAddress.toString(16)}`);
          this.name = "Zcp3ServiceWait";
          this.envelopeAddress = envelopeAddress;
        }
      }

      /* -------------------------------------------------------------------- */
      /* 4. 严格解码与编码                                                    */
      /* -------------------------------------------------------------------- */

      function codecFault(
        code: Zcp3CodecErrorCode,
        field: Zcp3FieldName,
        detail: string,
        location: Zcp3DecodeLocation | undefined,
      ): Zcp3Fault {
        const status = code === "UnknownOpcode" ? Zcp3Status.Unsupported : Zcp3Status.Invalid;
        const init: Zcp3FaultInit = {
          status,
          code,
          detail,
          pc: location?.pc ?? 0n,
          instructionIndex: location?.instructionIndex ?? -1,
          field,
          source: location?.source ?? null,
        };
        return new Zcp3Fault(init);
      }

      export function validateZcp3Instruction(
        instruction: Zcp3Instruction,
        location?: Zcp3DecodeLocation,
      ): void {
        const info = findZcp3Opcode(instruction.opcode);
        if (info === null) {
          throw codecFault("UnknownOpcode", "opcode", `unknown opcode ${instruction.opcode.toString()}`, location);
        }
        if (instruction.opcode === 0) {
          const registers: readonly [number, Zcp3FieldName][] = [
            [instruction.D, "D"],
            [instruction.A, "A"],
            [instruction.B, "B"],
            [instruction.C, "C"],
          ];
          for (const [value, field] of registers) {
            if (value !== 0) {
              throw codecFault("NopNonZero", field, `nop field ${field} must be zero`, location);
            }
          }
          if (instruction.W !== 0) {
            throw codecFault("NopNonZero", "W", "nop field W must be zero", location);
          }
          if (instruction.I !== 0n) {
            throw codecFault("NopNonZero", "I", "nop field I must be zero", location);
          }
          return;
        }
        const registerValues: readonly [number, Zcp3FieldName][] = [
          [instruction.D, "D"],
          [instruction.A, "A"],
          [instruction.B, "B"],
          [instruction.C, "C"],
        ];
        for (const [value, field] of registerValues) {
          if (usesField(info, field)) {
            if (!Number.isInteger(value) || value < 0 || value >= Zcp3RegisterCount) {
              throw codecFault(
                "RegisterOutOfRange",
                field,
                `register ${value.toString()} is outside r0..r63`,
                location,
              );
            }
          } else if (value !== 0) {
            throw codecFault("UnusedFieldNonZero", field, `unused field ${field} must be zero`, location);
          }
        }
        if (instruction.opcode === 55) {
          const pairFields: readonly [number, Zcp3FieldName][] = [
            [instruction.D, "D"],
            [instruction.A, "A"],
            [instruction.B, "B"],
          ];
          for (const [value, field] of pairFields) {
            if (usesField(info, field) && value > 62) {
              throw codecFault(
                "RegisterOutOfRange",
                field,
                `f128op register pair base r${value.toString()} is outside r0..r62`,
                location,
              );
            }
          }
        }
        if (usesField(info, "W")) {
          if (instruction.W !== 1 && instruction.W !== 2 && instruction.W !== 4 && instruction.W !== 8) {
            throw codecFault(
              "InvalidWidth",
              "W",
              `load/store W must be 1, 2, 4, or 8; got ${instruction.W.toString()}`,
              location,
            );
          }
        } else if (instruction.W !== 0) {
          throw codecFault("WidthNotAllowed", "W", `${info.name} does not accept W; W must be zero`, location);
        }
        if (usesField(info, "I")) {
          if (!info.signedI) {
            if (instruction.I < info.minI || instruction.I > info.maxI) {
              throw codecFault(
                "FieldConstraint",
                "I",
                `${info.name} immediate ${instruction.I.toString()} is outside [`
                  + `${info.minI.toString()}, ${info.maxI.toString()}]`,
                location,
              );
            }
          }
        } else if (instruction.I !== 0n) {
          throw codecFault("UnusedFieldNonZero", "I", `${info.name} does not accept I; I must be zero`, location);
        }
        if (info.minB !== 0 && instruction.B < info.minB) {
          throw codecFault("FieldConstraint", "B", `${info.name} B must be at least ${info.minB.toString()}`, location);
        }
        if (info.minC !== 0 && instruction.C < info.minC) {
          throw codecFault("FieldConstraint", "C", `${info.name} C must be at least ${info.minC.toString()}`, location);
        }
      }

      export function encodeZcp3(
        instruction: Zcp3Instruction,
        location?: Zcp3DecodeLocation,
      ): Uint8Array {
        validateZcp3Instruction(instruction, location);
        const out = new Uint8Array(Zcp3InstructionBytes);
        out[0] = instruction.opcode & 0xff;
        out[1] = (instruction.opcode >>> 8) & 0xff;
        out[2] = instruction.D;
        out[3] = instruction.A;
        out[4] = instruction.B;
        out[5] = instruction.C;
        out[6] = instruction.W;
        out[7] = 0;
        const immediate = BigInt.asUintN(64, instruction.I);
        for (let index = 0; index < 8; index += 1) {
          out[8 + index] = Number((immediate >> BigInt(index * 8)) & 0xffn);
        }
        return out;
      }

      export function decodeZcp3(
        bytes: Uint8Array,
        location?: Zcp3DecodeLocation,
      ): Zcp3Instruction {
        if (bytes.length !== Zcp3InstructionBytes) {
          throw codecFault(
            "InvalidInstructionSize",
            "-",
            `ZCP3 instruction must be exactly 16 bytes; got ${bytes.length.toString()}`,
            location,
          );
        }
        const opcodeValue = (bytes[0] ?? 0) | ((bytes[1] ?? 0) << 8);
        const info = findZcp3Opcode(opcodeValue);
        if (info === null) {
          throw codecFault("UnknownOpcode", "opcode", `unknown opcode ${opcodeValue.toString()}`, location);
        }
        if ((bytes[7] ?? 0) !== 0) {
          throw codecFault(
            "ReservedByteNonZero",
            "reserved",
            `byte 7 is reserved and must be zero; got ${(bytes[7] ?? 0).toString()}`,
            location,
          );
        }
        let immediate = 0n;
        for (let index = 0; index < 8; index += 1) {
          immediate |= BigInt(bytes[8 + index] ?? 0) << BigInt(index * 8);
        }
        const instruction: Zcp3Instruction = {
          opcode: opcodeValue,
          D: bytes[2] ?? 0,
          A: bytes[3] ?? 0,
          B: bytes[4] ?? 0,
          C: bytes[5] ?? 0,
          W: bytes[6] ?? 0,
          I: immediate,
        };
        validateZcp3Instruction(instruction, location);
        return instruction;
      }

      /* -------------------------------------------------------------------- */
      /* 5. 内存模型（RAM、只读/可执行映射、MMIO 设备、原子与块访问检查）      */
      /* -------------------------------------------------------------------- */

      export class Zcp3MemoryConfigError extends Error {
        readonly code: string;

        constructor(code: string, message: string) {
          super(message);
          this.name = "Zcp3MemoryConfigError";
          this.code = code;
        }
      }

      export class Zcp3MemoryAccessError extends Error {
        readonly status: number;
        readonly statusName: string;
        readonly detail: string;
        readonly address: bigint;

        constructor(status: number, detail: string, address: bigint) {
          super(`${zcp3StatusName(status)} @0x${address.toString(16)}: ${detail}`);
          this.name = "Zcp3MemoryAccessError";
          this.status = status;
          this.statusName = zcp3StatusName(status);
          this.detail = detail;
          this.address = address;
        }
      }

      export interface Zcp3RamMemoryMapping {
        readonly kind?: "ram";
        readonly start: bigint;
        readonly memory: Uint8Array;
        readonly readable: boolean;
        readonly writable: boolean;
        readonly executable: boolean;
        readonly label?: string;
      }

      export interface Zcp3DeviceMemoryMapping {
        readonly kind: "device";
        readonly start: bigint;
        readonly length: bigint;
        readonly readable: boolean;
        readonly writable: boolean;
        readonly executable?: boolean;
        readonly label?: string;
        readonly read?: (offset: bigint, width: number) => bigint;
        readonly write?: (offset: bigint, value: bigint, width: number) => void;
      }

      /**
       * Synchronous bridge mapping for an external address space (for example
       * a system image's byte-addressed machine window). Byte ranges are
       * not limited to eight bytes and are not tracked as dirty RAM; the
       * callbacks translate offsets and commit them to the external backing.
       */
      export interface Zcp3BridgeMemoryMapping {
        readonly kind: "bridge";
        readonly start: bigint;
        readonly length: bigint;
        readonly readable: boolean;
        readonly writable: boolean;
        readonly executable?: boolean;
        readonly label?: string;
        readonly read?: (offset: bigint, width: number) => bigint;
        readonly write?: (offset: bigint, value: bigint, width: number) => void;
        readonly readNumber?: (offset: number, width: number) => bigint;
        readonly writeNumber?: (offset: number, value: bigint, width: number) => void;
        readonly readBytes?: (offset: bigint, length: bigint) => Uint8Array;
        readonly writeBytes?: (offset: bigint, bytes: Uint8Array) => void;
        readonly fillBytes?: (offset: bigint, length: bigint, value: number) => void;
        readonly compareBytes?: (leftOffset: bigint, rightOffset: bigint, length: bigint) => number | null;
        readonly moveBytes?: (sourceOffset: bigint, destOffset: bigint, length: bigint) => boolean;
      }

      export type Zcp3MemoryMapping = Zcp3RamMemoryMapping | Zcp3DeviceMemoryMapping | Zcp3BridgeMemoryMapping;

      export interface Zcp3MemoryMappingInfo {
        readonly kind: "ram" | "device" | "bridge";
        readonly start: bigint;
        readonly length: bigint;
        readonly readable: boolean;
        readonly writable: boolean;
        readonly executable: boolean;
        readonly label: string | null;
      }

      interface NormalizedMapping {
        readonly kind: "ram" | "device" | "bridge";
        readonly start: bigint;
        readonly end: bigint;
        readonly length: bigint;
        readonly readable: boolean;
        readonly writable: boolean;
        readonly executable: boolean;
        readonly label: string | null;
        memory: Uint8Array | null;
        view: DataView | null;
        cow?: boolean;
        inherited?: { users: number };
        shared?: { readonly pool: Zcp3SharedPages; readonly key: bigint; readonly offset: bigint;
          readonly base: bigint; readonly length: bigint };
        readonly read: ((offset: bigint, width: number) => bigint) | null;
        readonly write: ((offset: bigint, value: bigint, width: number) => void) | null;
        readonly readNumber: ((offset: number, width: number) => bigint) | null;
        readonly writeNumber: ((offset: number, value: bigint, width: number) => void) | null;
        readonly startNumber: number;
        readonly endNumber: number;
        readonly lengthNumber: number;
        readonly readBytes: ((offset: bigint, length: bigint) => Uint8Array) | null;
        readonly writeBytes: ((offset: bigint, bytes: Uint8Array) => void) | null;
        readonly fillBytes: ((offset: bigint, length: bigint, value: number) => void) | null;
        readonly compareBytes: ((leftOffset: bigint, rightOffset: bigint, length: bigint) => number | null) | null;
        readonly moveBytes: ((sourceOffset: bigint, destOffset: bigint, length: bigint) => boolean) | null;
      }

      interface ResolvedSegment {
        readonly mapping: NormalizedMapping;
        readonly offset: bigint;
        readonly length: bigint;
        readonly address: bigint;
      }

      interface ResolveOptions {
        readonly read?: boolean;
        readonly write?: boolean;
        readonly execute?: boolean;
        readonly allowDevice?: boolean;
        readonly ramOnly?: boolean;
      }

      function bytesToUintLe(bytes: Uint8Array): bigint {
        let value = 0n;
        for (let index = bytes.length - 1; index >= 0; index -= 1) {
          value = (value << 8n) | BigInt(bytes[index] ?? 0);
        }
        return value;
      }

      function uintToBytesLe(value: bigint, width: number): Uint8Array {
        const out = new Uint8Array(width);
        let current = BigInt.asUintN(width * 8, value);
        for (let index = 0; index < width; index += 1) {
          out[index] = Number(current & 0xffn);
          current >>= 8n;
        }
        return out;
      }

      function readU64Le(bytes: Uint8Array, at: number): bigint {
        let value = 0n;
        for (let index = 7; index >= 0; index -= 1) {
          value = (value << 8n) | BigInt(bytes[at + index] ?? 0);
        }
        return value;
      }

      function writeU64Le(bytes: Uint8Array, at: number, value: bigint): void {
        let current = BigInt.asUintN(64, value);
        for (let index = 0; index < 8; index += 1) {
          bytes[at + index] = Number(current & 0xffn);
          current >>= 8n;
        }
      }

      export interface Zcp3DirtyRange {
        readonly start: bigint;
        readonly end: bigint;
        readonly label: string | null;
      }

      interface SharedPage { readonly bytes: Uint8Array; users: number; initialized: number }

      /** One table per machine. A generation is issued monotonically by the supervisor. */
      export class Zcp3SharedPages {
        private highest = 0n;
        private readonly objects = new Map<bigint, Map<bigint, SharedPage>>();

        prepare(key: bigint, offset: bigint, page: number, logical: number, source: Uint8Array):
          { pages: Uint8Array[]; commit: () => void } | null {
          const owner = this.objects.get(key);
          if (owner === undefined && key <= this.highest) return null;
          const next = new Map(owner);
          const pages: Uint8Array[] = [];
          const updates: (() => void)[] = [];
          for (let i = 0; i < source.length; i += page) {
            const id = offset + BigInt(i);
            const count = Math.min(page, logical - i);
            const existing = next.get(id);
            if (existing !== undefined && existing.bytes.length !== page) return null;
            const item = existing ?? { bytes: new Uint8Array(page), users: 0, initialized: 0 };
            next.set(id, item);
            const from = item.initialized;
            const addition = count > from ? source.slice(i + from, i + count) : null;
            updates.push((): void => {
              if (addition !== null) {
                item.bytes.set(addition, from);
                item.initialized = count;
              }
              item.users++;
            });
            pages.push(item.bytes.subarray(0, count));
          }
          return { pages, commit: (): void => {
            this.objects.set(key, next);
            for (const update of updates) update();
            if (key > this.highest) this.highest = key;
          } };
        }

        retain(key: bigint, offset: bigint): void {
          const page = this.objects.get(key)?.get(offset);
          if (page === undefined) throw new Error("stale shared backing");
          page.users++;
        }

        release(key: bigint, offset: bigint): void {
          const owner = this.objects.get(key);
          const page = owner?.get(offset);
          if (owner === undefined || page === undefined) return;
          if (--page.users === 0) owner.delete(offset);
          if (owner.size === 0) this.objects.delete(key);
        }
      }

      export class Zcp3Memory {
        private mappings: readonly NormalizedMapping[];
        private readonly anonymous = new Set<NormalizedMapping>();
        private generation = 0n;
        // Fork siblings can change sharing without changing each other's Wire generation.
        private family = { revision: 0 };
        private usage?: { generation: bigint; revision: number; page: bigint; origin: bigint; length: bigint;
          totals: { residentBytes: bigint; sharedBytes: bigint; virtualBytes: bigint } };

        get mappingGeneration(): bigint { return this.generation; }
        private readonly dirtyValue = new Map<NormalizedMapping, { start: bigint; end: bigint }>();
        private dirtyTracking = true;
        private hitMappingA: NormalizedMapping | null = null;
        private hitMappingB: NormalizedMapping | null = null;

        /** Disable dirty-range bookkeeping for mappings that are never mirrored back. */
        setDirtyTracking(enabled: boolean): void {
          this.dirtyTracking = enabled;
          if (!enabled) {
            this.dirtyValue.clear();
          }
        }

        constructor(mappings: readonly Zcp3MemoryMapping[]) {
          const normalized: NormalizedMapping[] = [];
          for (const mapping of mappings) {
            const start = mapping.start;
            if (start < 0n || start >= Zcp3U64Limit) {
              throw new Zcp3MemoryConfigError(
                "MEMORY_MAP_ADDRESS",
                `mapping start 0x${start.toString(16)} is outside u64`,
              );
            }
            let length: bigint;
            let memory: Uint8Array | null = null;
            let read: ((offset: bigint, width: number) => bigint) | null = null;
            let write: ((offset: bigint, value: bigint, width: number) => void) | null = null;
            let readNumber: ((offset: number, width: number) => bigint) | null = null;
            let writeNumber: ((offset: number, value: bigint, width: number) => void) | null = null;
            let readBytes: ((offset: bigint, length: bigint) => Uint8Array) | null = null;
            let writeBytes: ((offset: bigint, bytes: Uint8Array) => void) | null = null;
            let fillBytes: ((offset: bigint, length: bigint, value: number) => void) | null = null;
            let compareBytes: ((leftOffset: bigint, rightOffset: bigint, length: bigint) => number | null) | null = null;
            let moveBytes: ((sourceOffset: bigint, destOffset: bigint, length: bigint) => boolean) | null = null;
            let executable: boolean;
            let kind: "ram" | "device" | "bridge";
            if (mapping.kind === "device") {
              kind = "device";
              length = mapping.length;
              if (mapping.executable === true) {
                throw new Zcp3MemoryConfigError("MEMORY_MAP_EXEC", "device/MMIO mapping must not be executable");
              }
              executable = false;
              read = mapping.read ?? null;
              write = mapping.write ?? null;
            } else if (mapping.kind === "bridge") {
              kind = "bridge";
              length = mapping.length;
              if (mapping.executable === true) {
                throw new Zcp3MemoryConfigError("MEMORY_MAP_EXEC", "bridge mapping must not be executable");
              }
              executable = false;
              read = mapping.read ?? null;
              write = mapping.write ?? null;
              readNumber = mapping.readNumber ?? null;
              writeNumber = mapping.writeNumber ?? null;
              readBytes = mapping.readBytes ?? null;
              writeBytes = mapping.writeBytes ?? null;
              fillBytes = mapping.fillBytes ?? null;
              compareBytes = mapping.compareBytes ?? null;
              moveBytes = mapping.moveBytes ?? null;
            } else {
              kind = "ram";
              memory = mapping.memory;
              length = BigInt(memory.length);
              executable = mapping.executable;
            }
            if (length <= 0n) {
              throw new Zcp3MemoryConfigError("MEMORY_MAP_LENGTH", "mapping length must be positive");
            }
            const end = start + length;
            if (end > Zcp3U64Limit) {
              throw new Zcp3MemoryConfigError("MEMORY_MAP_RANGE", `mapping at 0x${start.toString(16)} wraps past 2^64`);
            }
            if (mapping.writable && executable) {
              throw new Zcp3MemoryConfigError(
                "MEMORY_MAP_WX",
                `mapping at 0x${start.toString(16)} must not be both writable and executable`,
              );
            }
            const safeLimit = 9007199254740991n;
            const startNumber = start <= safeLimit ? Number(start) : -1;
            const endNumber = end <= safeLimit ? Number(end) : -1;
            const lengthNumber = length <= safeLimit ? Number(length) : -1;
            normalized.push({
              kind,
              start,
              end,
              length,
              readable: mapping.readable,
              writable: mapping.writable,
              executable,
              label: mapping.label ?? null,
              memory,
              view: memory === null ? null : new DataView(memory.buffer, memory.byteOffset, memory.byteLength),
              read,
              write,
              readNumber,
              writeNumber,
              startNumber,
              endNumber,
              lengthNumber,
              readBytes,
              writeBytes,
              fillBytes,
              compareBytes,
              moveBytes,
            });
          }
          normalized.sort((left: NormalizedMapping, right: NormalizedMapping): number => {
            if (left.start < right.start) return -1;
            if (left.start > right.start) return 1;
            return 0;
          });
          for (let index = 1; index < normalized.length; index += 1) {
            const previous = normalized[index - 1];
            const current = normalized[index];
            if (previous !== undefined && current !== undefined && current.start < previous.end) {
              throw new Zcp3MemoryConfigError(
                "MEMORY_MAP_OVERLAP",
                `mapping at 0x${current.start.toString(16)} overlaps mapping ending at 0x${previous.end.toString(16)}`,
              );
            }
          }
          this.mappings = normalized;
          /* Every RAM mapping starts dirty so the guest window mirrors the
             complete initial image (including zero-fill DATA/arena) before
             the first supervisor service call. */
          for (const mapping of normalized) {
            if (mapping.kind === "ram") {
              this.markDirty(mapping, mapping.start, mapping.end);
            }
          }
        }

        /** Commit a whole relocated module in one publication. Existing mappings retain their identity. */
        appendRamMappings(mappings: readonly Zcp3RamMemoryMapping[]): void {
          if (mappings.length === 0) return;
          const candidates = new Zcp3Memory(mappings).mappings;
          const merged = [...this.mappings, ...candidates].sort((a, b) => a.start < b.start ? -1 : a.start === b.start ? 0 : 1);
          let end = 0n;
          const buffers = new Set<ArrayBufferLike>();
          for (const mapping of this.mappings) if (mapping.memory !== null) buffers.add(mapping.memory.buffer);
          for (const mapping of candidates) {
            if (mapping.kind !== "ram" || mapping.memory === null || !(mapping.memory.buffer instanceof ArrayBuffer)
              || buffers.has(mapping.memory.buffer)) throw new Zcp3MemoryConfigError("MEMORY_MAP_OVERLAP", "expected exclusive RAM backing");
            buffers.add(mapping.memory.buffer);
          }
          for (const mapping of merged) {
            if (mapping.start < end) throw new Zcp3MemoryConfigError("MEMORY_MAP_OVERLAP", "module overlaps existing memory");
            end = mapping.end;
          }
          this.mappings = merged;
          this.hitMappingA = null;
          this.hitMappingB = null;
          for (const mapping of candidates) this.markDirty(mapping, mapping.start, mapping.end);
          this.generation++;
        }

        /** Eager RAM: count backed pages, including untouched sections and partial final pages.
         * The bound window is reserved once; only mappings outside it extend virtual size. */
        memoryUsage(page: bigint, origin: bigint, length: bigint): Readonly<{
          residentBytes: bigint; sharedBytes: bigint; virtualBytes: bigint;
        }> {
          const cached = this.usage;
          if (cached?.generation === this.generation && cached.revision === this.family.revision
            && cached.page === page && cached.origin === origin && cached.length === length) return cached.totals;
          let residentBytes = 0n, sharedBytes = 0n, virtualBytes = length;
          let end = 0n, sharedEnd = 0n;
          const explicit = new Set<ArrayBufferLike>();
          for (const m of this.mappings) {
            if (m.kind !== "ram" || m.memory === null) continue;
            const start = m.start - m.start % page;
            const limit = (m.end + page - 1n) / page * page;
            const from = start > end ? start : end;
            end = limit;
            const lo = from > origin ? from : origin;
            const hi = limit < origin + length ? limit : origin + length;
            virtualBytes += limit - from - (hi > lo ? hi - lo : 0n);
            if (m.shared !== undefined) {
              if (explicit.has(m.memory.buffer)) continue;
              explicit.add(m.memory.buffer);
            }
            residentBytes += limit - from;
            if (m.shared !== undefined || (m.inherited?.users ?? 0) > 1) {
              sharedBytes += limit - (start > sharedEnd ? start : sharedEnd);
              sharedEnd = limit;
            }
          }
          const totals = { residentBytes, sharedBytes, virtualBytes };
          this.usage = { generation: this.generation, revision: this.family.revision, page, origin, length, totals };
          return totals;
        }

        private dropInherited(mapping: NormalizedMapping): void {
          if (mapping.inherited === undefined) return;
          mapping.inherited.users--;
          delete mapping.inherited;
          this.family.revision++;
        }

        /** Immutable segments can be shared indefinitely. Writable RAM splits on first mutation. */
        forkMemory(): Zcp3Memory {
          const child = new Zcp3Memory([]);
          child.dirtyTracking = this.dirtyTracking;
          child.generation = this.generation;
          child.mappings = this.mappings.map(mapping => {
            if (mapping.kind !== "ram") throw new Zcp3MemoryConfigError("MEMORY_MAP_ADDRESS", "cannot inherit a device mapping");
            const copy = { ...mapping, cow: mapping.writable && mapping.shared === undefined };
            if (this.anonymous.has(mapping)) child.anonymous.add(copy);
            return copy;
          });
          child.family = this.family;
          this.family.revision++;
          for (const [index, copy] of child.mappings.entries()) {
            const mapping = this.mappings[index];
            if (mapping === undefined) throw new Error("missing fork source");
            const shared = mapping.shared;
            if (shared !== undefined) shared.pool.retain(shared.key, shared.offset);
            else {
              const refs = mapping.inherited ??= { users: 1 };
              refs.users++;
              copy.inherited = refs;
              if (mapping.writable) mapping.cow = true;
            }
          }
          return child;
        }

        /** Release only when the last thread or saved context leaves this space. */
        dispose(): void {
          for (const mapping of this.mappings) {
            const link = mapping.shared;
            if (link !== undefined) link.pool.release(link.key, link.offset);
            this.dropInherited(mapping);
          }
          this.mappings = [];
          this.dirtyValue.clear();
          this.anonymous.clear();
          this.hitMappingA = this.hitMappingB = null;
          this.generation++;
        }

        shareAnonymous(pool: Zcp3SharedPages, address: bigint, length: bigint, key: bigint,
          offset: bigint, logical: bigint, page: bigint): bigint {
          if (key <= 0n || key > Zcp3I64Max || page <= 0n || address % page !== 0n || offset < 0n || offset % page !== 0n
            || length <= 0n || length % page !== 0n || logical <= length - page || logical > length
            || offset + logical > Zcp3I64Max) return -22n;
          const old = this.findMapping(address);
          if (old === null || !this.anonymous.has(old) || old.memory === null || old.start !== address
            || old.length !== length || old.shared !== undefined || old.cow === true) return -13n;
          const transaction = pool.prepare(key, offset, Number(page), Number(logical), old.memory);
          if (transaction === null) return -116n;
          const parts: NormalizedMapping[] = [];
          let at = address;
          for (const bytes of transaction.pages) {
            // Only the logical prefix of the last page is accessible to this mapping.
            const size = BigInt(bytes.length);
            parts.push({ ...old, start: at, end: at + size, length: size, startNumber: Number(at),
              endNumber: Number(at + size), lengthNumber: bytes.length, memory: bytes,
              view: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
              shared: { pool, key, offset: offset + at - address, base: address, length } });
            at += page;
          }
          const next = this.mappings.flatMap(item => item === old ? parts : [item]);
          transaction.commit();
          this.dropInherited(old);
          for (const part of parts) delete part.inherited;
          this.mappings = next;
          this.anonymous.delete(old);
          this.dirtyValue.delete(old);
          for (const part of parts) this.anonymous.add(part);
          this.hitMappingA = this.hitMappingB = null;
          this.generation++;
          return length;
        }

        hasSharedRange(start: bigint, length: bigint): boolean {
          return this.mappings.some(m => m.shared !== undefined && m.start < start + length && start < m.end);
        }

        /** Resolve shared-page aliases without exposing any mutable backing to the caller. */
        aliases(start: bigint, length: bigint, other: Zcp3Memory, target: bigint, bytes: bigint): boolean {
          if (length === 0n || bytes === 0n) return false;
          if (this === other && start < target + bytes && target < start + length) return true;
          // Index only the leased pages. A long transfer may cross thousands of pages.
          const leased = new Map<ArrayBufferLike, NormalizedMapping[]>();
          for (let i = other.firstEndingAfter(target); i < other.mappings.length; i++) {
            const right = other.mappings[i];
            if (right === undefined || right.start >= target + bytes) break;
            if (right.shared === undefined || right.memory === null) continue;
            const group = leased.get(right.memory.buffer);
            if (group === undefined) leased.set(right.memory.buffer, [right]);
            else group.push(right);
          }
          if (leased.size === 0) return false;
          for (let i = this.firstEndingAfter(start); i < this.mappings.length; i++) {
            const left = this.mappings[i];
            if (left === undefined || left.start >= start + length) break;
            if (left.shared === undefined || left.memory === null) continue;
            const group = leased.get(left.memory.buffer);
            if (group?.some(right => start - left.start < target + bytes - right.start
              && target - right.start < start + length - left.start) === true) return true;
          }
          return false;
        }

        private detach(mapping: NormalizedMapping): void {
          if (mapping.cow !== true || mapping.memory === null) return;
          if ((mapping.inherited?.users ?? 0) > 1) {
            const bytes = Uint8Array.from(mapping.memory);
            const view = new DataView(bytes.buffer);
            mapping.memory = bytes;
            mapping.view = view;
          }
          this.dropInherited(mapping);
          mapping.cow = false;
        }

        /** Publish an immutable, non-executable snapshot in a previously unmapped interval. */
        mapReadOnlySnapshot(start: bigint, bytes: Uint8Array, label: string): void {
          this.insertRam(start, bytes.slice(), true, false, label);
        }

        private insertRam(start: bigint, memory: Uint8Array, readable: boolean, writable: boolean, label: string): NormalizedMapping {
          const candidate = new Zcp3Memory([{
            kind: "ram", start, memory, readable, writable, executable: false, label,
          }]).mappings[0];
          if (candidate === undefined || this.mappings.some(mapping => mapping.start < candidate.end && candidate.start < mapping.end)) {
            throw new Zcp3MemoryConfigError("MEMORY_MAP_OVERLAP", "RAM overlaps an existing mapping");
          }
          this.mappings = [...this.mappings, candidate].sort((a, b) => a.start < b.start ? -1 : 1);
          this.generation++;
          return candidate;
        }

        /** Mutate only owned anonymous intervals. No executable or device mappings. */
        anonymousRange(action: bigint, address: bigint, bytes: bigint, rights: bigint,
          floor: bigint, limit: bigint, page: bigint, leases: readonly { address: bigint; length: bigint }[]): bigint {
          if (action !== 2n && action !== 3n && action !== 4n) return -38n;
          if (page <= 0n || bytes <= 0n || bytes % page !== 0n || address < 0n || address % page !== 0n
            || floor < 0n || limit > Zcp3U64Limit || limit <= floor) return -22n;
          if (action === 4n ? rights !== 0n : rights < 1n || rights > 3n) return -13n;
          const read = (rights & 1n) !== 0n;
          const write = (rights & 2n) !== 0n;
          if (action === 2n) {
            const align = (value: bigint): bigint => (value + page - 1n) / page * page;
            let start = address === 0n ? align(floor === 0n ? page : floor) : address;
            if (start < floor) return -13n;
            for (const mapping of this.mappings) {
              if (mapping.end <= start) continue;
              if (start + bytes <= mapping.start) break;
              if (address !== 0n) return -17n;
              start = align(mapping.end);
            }
            if (start + bytes > limit || bytes > BigInt(Number.MAX_SAFE_INTEGER)) return -12n;
            try {
              const candidate = this.insertRam(start, new Uint8Array(Number(bytes)), read, write, "anonymous");
              this.anonymous.add(candidate);
              return start;
            } catch (error: unknown) {
              if (error instanceof RangeError) return -12n;
              throw error;
            }
          }
          if (address < floor || address + bytes > limit) return -13n;
          const current = this.findMapping(address);
          if (current === null || !this.anonymous.has(current)) return -13n;
          const link = current.shared;
          if (current.start !== address || (link === undefined ? current.length !== bytes : link.base !== address || link.length !== bytes)) return -22n;
          if ((read && !current.readable) || (write && !current.writable)) return -13n;
          if (leases.some(item => item.length > 0n && item.address < address + bytes && address < item.address + item.length)) return -16n;
          if (link !== undefined) {
            const parts = this.mappings.filter(item => item.shared?.base === address);
            const replacements = action === 4n ? [] : parts.map(item => ({ ...item, readable: read, writable: write }));
            const next = this.mappings.flatMap(item => item === current ? replacements : item.shared?.base === address ? [] : [item]);
            for (const item of parts) {
              this.anonymous.delete(item);
              this.dirtyValue.delete(item);
              if (action === 4n && item.shared !== undefined) item.shared.pool.release(item.shared.key, item.shared.offset);
            }
            for (const item of replacements) this.anonymous.add(item);
            this.mappings = next;
            this.hitMappingA = this.hitMappingB = null;
            this.generation++;
            return 0n;
          }
          const next = action === 4n ? null : { ...current, readable: read, writable: write };
          const dirty = this.dirtyValue.get(current);
          this.mappings = next === null ? this.mappings.filter(item => item !== current)
            : this.mappings.map(item => item === current ? next : item);
          this.anonymous.delete(current);
          if (next === null) this.dropInherited(current);
          this.dirtyValue.delete(current);
          if (next !== null) {
            this.anonymous.add(next);
            if (dirty !== undefined) this.dirtyValue.set(next, dirty);
          }
          this.hitMappingA = null;
          this.hitMappingB = null;
          this.generation++;
          return 0n;
        }

        private markDirty(mapping: NormalizedMapping, start: bigint, end: bigint): void {
          if (!this.dirtyTracking || mapping.kind !== "ram" || end <= start) {
            return;
          }
          const current = this.dirtyValue.get(mapping);
          if (current === undefined) {
            this.dirtyValue.set(mapping, { start, end });
            return;
          }
          if (start < current.start) {
            current.start = start;
          }
          if (end > current.end) {
            current.end = end;
          }
        }

        dirtyRanges(): readonly Zcp3DirtyRange[] {
          const out: Zcp3DirtyRange[] = [];
          for (const mapping of this.mappings) {
            const dirty = this.dirtyValue.get(mapping);
            if (dirty === undefined) {
              continue;
            }
            out.push({ start: dirty.start, end: dirty.end, label: mapping.label });
          }
          return out;
        }

        clearDirtyRanges(): void {
          this.dirtyValue.clear();
        }

        describeMappings(): readonly Zcp3MemoryMappingInfo[] {
          return this.mappings.map((mapping: NormalizedMapping): Zcp3MemoryMappingInfo => ({
            kind: mapping.kind,
            start: mapping.start,
            length: mapping.length,
            readable: mapping.readable,
            writable: mapping.writable,
            executable: mapping.executable,
            label: mapping.label,
          }));
        }

        private firstEndingAfter(address: bigint): number {
          let low = 0;
          let high = this.mappings.length;
          while (low < high) {
            const middle = (low + high) >>> 1;
            const mapping = this.mappings[middle];
            if (mapping === undefined || address < mapping.end) high = middle;
            else low = middle + 1;
          }
          return low;
        }

        private findMapping(address: bigint): NormalizedMapping | null {
          const mapping = this.mappings[this.firstEndingAfter(address)];
          return mapping !== undefined && mapping.start <= address ? mapping : null;
        }

        private findMappingCached(address: bigint): NormalizedMapping | null {
          const first = this.hitMappingA;
          if (first !== null && address >= first.start && address < first.end) {
            return first;
          }
          const second = this.hitMappingB;
          if (second !== null && address >= second.start && address < second.end) {
            this.hitMappingA = second;
            this.hitMappingB = first;
            return second;
          }
          const found = this.findMapping(address);
          if (found !== null) {
            this.hitMappingB = this.hitMappingA;
            this.hitMappingA = found;
          }
          return found;
        }

        private resolve(start: bigint, length: bigint, options: ResolveOptions): readonly ResolvedSegment[] {
          if (length === 0n) {
            return [];
          }
          if (length < 0n || start < 0n) {
            throw new Zcp3MemoryAccessError(Zcp3Status.Overflow, "negative address or length", start);
          }
          const end = start + length;
          if (end > Zcp3U64Limit) {
            throw new Zcp3MemoryAccessError(Zcp3Status.Overflow, "address range overflows u64", start);
          }
          const segments: ResolvedSegment[] = [];
          let cursor = start;
          let remaining = length;
          while (remaining > 0n) {
            const mapping = this.findMapping(cursor);
            if (mapping === null) {
              throw new Zcp3MemoryAccessError(Zcp3Status.Fault, "unmapped memory", cursor);
            }
            if (options.ramOnly === true && mapping.kind !== "ram") {
              throw new Zcp3MemoryAccessError(
                Zcp3Status.Denied,
                "operation requires a RAM mapping",
                cursor,
              );
            }
            if (options.allowDevice !== true && mapping.kind === "device") {
              throw new Zcp3MemoryAccessError(
                Zcp3Status.Denied,
                "device/MMIO mapping is not accessible for this operation",
                cursor,
              );
            }
            if (options.read === true && !mapping.readable) {
              throw new Zcp3MemoryAccessError(Zcp3Status.Denied, "mapping is not readable", cursor);
            }
            if (options.write === true && !mapping.writable) {
              throw new Zcp3MemoryAccessError(Zcp3Status.Denied, "mapping is not writable", cursor);
            }
            if (options.execute === true && !mapping.executable) {
              throw new Zcp3MemoryAccessError(Zcp3Status.Denied, "mapping is not executable", cursor);
            }
            const available = mapping.end - cursor;
            const take = available < remaining ? available : remaining;
            segments.push({
              mapping,
              offset: cursor - mapping.start,
              length: take,
              address: cursor,
            });
            cursor += take;
            remaining -= take;
          }
          return segments;
        }

        validateRange(start: bigint, length: bigint, options: ResolveOptions = {}): void {
          this.resolve(start, length, options);
        }

        fetchInstruction(address: bigint): Uint8Array {
          return this.readRange(address, BigInt(Zcp3InstructionBytes), {
            execute: true,
            allowDevice: false,
          });
        }

        validateExecutableTarget(address: bigint): void {
          if (address < 0n || address >= Zcp3U64Limit) {
            throw new Zcp3MemoryAccessError(Zcp3Status.Fault, "control flow target is outside u64", address);
          }
          this.resolve(address, BigInt(Zcp3InstructionBytes), {
            read: true,
            execute: true,
            allowDevice: false,
          });
        }

        readRange(
          start: bigint,
          length: bigint,
          options: { readonly allowDevice?: boolean; readonly execute?: boolean } = {},
        ): Uint8Array {
          const segments = this.resolve(start, length, {
            read: true,
            execute: options.execute === true,
            allowDevice: options.allowDevice === true,
          });
          if (length === 0n) {
            return new Uint8Array(0);
          }
          if (length > BigInt(Number.MAX_SAFE_INTEGER)) {
            throw new Zcp3MemoryAccessError(Zcp3Status.Overflow, "range length exceeds host safe integer", start);
          }
          const total = Number(length);
          if (segments.length === 1) {
            const segment = segments[0];
            if (segment?.mapping.kind === "device") {
              if (total > 8) {
                throw new Zcp3MemoryAccessError(
                  Zcp3Status.Denied,
                  "device/MMIO access wider than 8 bytes is not allowed",
                  start,
                );
              }
              if (segment.mapping.read === null) {
                throw new Zcp3MemoryAccessError(Zcp3Status.Denied, "device/MMIO mapping has no read callback", start);
              }
              const value = segment.mapping.read(segment.offset, total);
              return uintToBytesLe(value, total);
            }
            if (segment?.mapping.kind === "bridge") {
              if (total <= 8 && segment.mapping.read !== null) {
                return uintToBytesLe(segment.mapping.read(segment.offset, total), total);
              }
              if (segment.mapping.readBytes !== null) {
                const raw = segment.mapping.readBytes(segment.offset, BigInt(total));
                if (raw.length !== total) {
                  throw new Zcp3MemoryAccessError(Zcp3Status.Fault, "bridge read length mismatch", start);
                }
                return raw;
              }
              throw new Zcp3MemoryAccessError(Zcp3Status.Denied, "bridge mapping has no read callback", start);
            }
          }
          for (const segment of segments) {
            if (segment.mapping.kind === "device") {
              throw new Zcp3MemoryAccessError(
                Zcp3Status.Denied,
                "device/MMIO access must stay within one mapping and at most 8 bytes",
                segment.address,
              );
            }
          }
          const out = new Uint8Array(total);
          let at = 0;
          for (const segment of segments) {
            if (segment.length > BigInt(Number.MAX_SAFE_INTEGER)) {
              throw new Zcp3MemoryAccessError(Zcp3Status.Overflow, "segment too large", segment.address);
            }
            const count = Number(segment.length);
            if (segment.mapping.kind === "bridge") {
              let part: Uint8Array;
              if (count <= 8 && segment.mapping.read !== null) {
                part = uintToBytesLe(segment.mapping.read(segment.offset, count), count);
              } else if (segment.mapping.readBytes !== null) {
                const raw = segment.mapping.readBytes(segment.offset, BigInt(count));
                if (raw.length !== count) {
                  throw new Zcp3MemoryAccessError(Zcp3Status.Fault, "bridge read length mismatch", segment.address);
                }
                part = raw;
              } else {
                throw new Zcp3MemoryAccessError(Zcp3Status.Denied, "bridge mapping has no read callback", segment.address);
              }
              out.set(part, at);
              at += count;
              continue;
            }
            const memory = segment.mapping.memory;
            if (memory === null) {
              throw new Zcp3MemoryAccessError(Zcp3Status.Fault, "RAM mapping has no backing", segment.address);
            }
            const offset = Number(segment.offset);
            if (offset < 0 || offset + count > memory.length) {
              throw new Zcp3MemoryAccessError(Zcp3Status.Fault, "RAM mapping bounds mismatch", segment.address);
            }
            out.set(memory.subarray(offset, offset + count), at);
            at += count;
          }
          return out;
        }

        writeRange(
          start: bigint,
          length: bigint,
          bytes: Uint8Array,
          options: { readonly allowDevice?: boolean } = {},
        ): void {
          if (length > BigInt(Number.MAX_SAFE_INTEGER)) {
            throw new Zcp3MemoryAccessError(Zcp3Status.Overflow, "range length exceeds host safe integer", start);
          }
          const total = Number(length);
          if (bytes.length !== total) {
            throw new Zcp3MemoryAccessError(
              Zcp3Status.Invalid,
              `write length mismatch: expected ${total.toString()} bytes, got ${bytes.length.toString()}`,
              start,
            );
          }
          const segments = this.resolve(start, length, {
            write: true,
            allowDevice: options.allowDevice === true,
          });
          if (length === 0n) {
            return;
          }
          if (segments.length === 1) {
            const segment = segments[0];
            if (segment?.mapping.kind === "device") {
              if (total > 8) {
                throw new Zcp3MemoryAccessError(
                  Zcp3Status.Denied,
                  "device/MMIO access wider than 8 bytes is not allowed",
                  start,
                );
              }
              if (segment.mapping.write === null) {
                throw new Zcp3MemoryAccessError(Zcp3Status.Denied, "device/MMIO mapping has no write callback", start);
              }
              segment.mapping.write(segment.offset, bytesToUintLe(bytes), total);
              return;
            }
            if (segment?.mapping.kind === "bridge") {
              if (total <= 8 && segment.mapping.write !== null) {
                segment.mapping.write(segment.offset, bytesToUintLe(bytes), total);
                return;
              }
              if (segment.mapping.writeBytes !== null) {
                segment.mapping.writeBytes(segment.offset, bytes);
                return;
              }
              throw new Zcp3MemoryAccessError(Zcp3Status.Denied, "bridge mapping has no write callback", start);
            }
          }
          for (const segment of segments) {
            if (segment.mapping.kind === "device") {
              throw new Zcp3MemoryAccessError(
                Zcp3Status.Denied,
                "device/MMIO access must stay within one mapping and at most 8 bytes",
                segment.address,
              );
            }
          }
          for (const segment of segments) this.detach(segment.mapping);
          let at = 0;
          for (const segment of segments) {
            if (segment.length > BigInt(Number.MAX_SAFE_INTEGER)) {
              throw new Zcp3MemoryAccessError(Zcp3Status.Overflow, "segment too large", segment.address);
            }
            const count = Number(segment.length);
            const part = bytes.subarray(at, at + count);
            if (segment.mapping.kind === "bridge") {
              if (count <= 8 && segment.mapping.write !== null) {
                segment.mapping.write(segment.offset, bytesToUintLe(part), count);
              } else if (segment.mapping.writeBytes !== null) {
                segment.mapping.writeBytes(segment.offset, part);
              } else {
                throw new Zcp3MemoryAccessError(Zcp3Status.Denied, "bridge mapping has no write callback", segment.address);
              }
              at += count;
              continue;
            }
            const memory = segment.mapping.memory;
            if (memory === null) {
              throw new Zcp3MemoryAccessError(Zcp3Status.Fault, "RAM mapping has no backing", segment.address);
            }
            const offset = Number(segment.offset);
            if (offset < 0 || offset + count > memory.length) {
              throw new Zcp3MemoryAccessError(Zcp3Status.Fault, "RAM mapping bounds mismatch", segment.address);
            }
            memory.set(part, offset);
            this.markDirty(segment.mapping, segment.address, segment.address + segment.length);
            at += count;
          }
        }

        moveRange(source: bigint, dest: bigint, length: bigint): boolean {
          if (length === 0n) {
            return true;
          }
          if (length < 0n || length > BigInt(Number.MAX_SAFE_INTEGER)) {
            return false;
          }
          const sourceSegments = this.resolve(source, length, { read: true, allowDevice: false });
          const destSegments = this.resolve(dest, length, { write: true, allowDevice: false });
          if (sourceSegments.length !== 1 || destSegments.length !== 1) {
            return false;
          }
          const from = sourceSegments[0];
          const to = destSegments[0];
          if (from === undefined || to === undefined) {
            return false;
          }
          if (from.mapping !== to.mapping || from.mapping.kind !== "bridge") {
            return false;
          }
          const move = from.mapping.moveBytes;
          if (move === null) {
            return false;
          }
          return move(from.offset, to.offset, length);
        }

        fillRange(start: bigint, length: bigint, value: number, options: { readonly allowDevice?: boolean } = {}): void {
          const segments = this.resolve(start, length, {
            write: true,
            allowDevice: options.allowDevice === true,
          });
          if (length === 0n) {
            return;
          }
          for (const segment of segments) this.detach(segment.mapping);
          for (const segment of segments) {
            if (segment.mapping.kind === "device") {
              throw new Zcp3MemoryAccessError(
                Zcp3Status.Denied,
                "device/MMIO mapping is not accessible for fill",
                segment.address,
              );
            }
            if (segment.length > BigInt(Number.MAX_SAFE_INTEGER)) {
              throw new Zcp3MemoryAccessError(Zcp3Status.Overflow, "segment too large", segment.address);
            }
            const count = Number(segment.length);
            if (segment.mapping.kind === "bridge") {
              const byte = value & 0xff;
              if (segment.mapping.fillBytes !== null) {
                segment.mapping.fillBytes(segment.offset, segment.length, byte);
                continue;
              }
              if (segment.mapping.writeBytes !== null) {
                const chunk = new Uint8Array(Math.min(count, 65536));
                chunk.fill(byte);
                let done = 0;
                while (done < count) {
                  const take = Math.min(chunk.length, count - done);
                  segment.mapping.writeBytes(segment.offset + BigInt(done), chunk.subarray(0, take));
                  done += take;
                }
                continue;
              }
              throw new Zcp3MemoryAccessError(Zcp3Status.Denied, "bridge mapping has no fill callback", segment.address);
            }
            const memory = segment.mapping.memory;
            if (memory === null) {
              throw new Zcp3MemoryAccessError(Zcp3Status.Fault, "RAM mapping has no backing", segment.address);
            }
            const offset = Number(segment.offset);
            memory.fill(value & 0xff, offset, offset + count);
            this.markDirty(segment.mapping, segment.address, segment.address + segment.length);
          }
        }

        compareRange(left: bigint, right: bigint, length: bigint): number | null {
          if (length === 0n) {
            return 0;
          }
          if (length < 0n || length > BigInt(Number.MAX_SAFE_INTEGER)) {
            return null;
          }
          const leftSegments = this.resolve(left, length, { read: true, allowDevice: false });
          const rightSegments = this.resolve(right, length, { read: true, allowDevice: false });
          if (leftSegments.length !== 1 || rightSegments.length !== 1) {
            return null;
          }
          const first = leftSegments[0];
          const second = rightSegments[0];
          if (first === undefined || second === undefined) {
            return null;
          }
          if (first.mapping.kind === "bridge" && second.mapping.kind === "bridge"
            && first.mapping === second.mapping && first.mapping.compareBytes !== null) {
            return first.mapping.compareBytes(first.offset, second.offset, first.length);
          }
          if (first.mapping.kind === "ram" && second.mapping.kind === "ram") {
            const leftMemory = first.mapping.memory;
            const rightMemory = second.mapping.memory;
            if (leftMemory === null || rightMemory === null) {
              return null;
            }
            const count = Number(first.length);
            const leftOffset = Number(first.offset);
            const rightOffset = Number(second.offset);
            if (!Number.isSafeInteger(count) || !Number.isSafeInteger(leftOffset) || !Number.isSafeInteger(rightOffset)
              || leftOffset + count > leftMemory.length || rightOffset + count > rightMemory.length) {
              return null;
            }
            let index = 0;
            if ((leftMemory.byteOffset + leftOffset) % 4 === 0 && (rightMemory.byteOffset + rightOffset) % 4 === 0) {
              const words = count >>> 2;
              const leftWords = new Uint32Array(leftMemory.buffer, leftMemory.byteOffset + leftOffset, words);
              const rightWords = new Uint32Array(rightMemory.buffer, rightMemory.byteOffset + rightOffset, words);
              while (index < words * 4) {
                const word = index >>> 2;
                if (leftWords[word] !== rightWords[word]) {
                  for (let octet = index; octet < index + 4; octet += 1) {
                    const difference = (leftMemory[leftOffset + octet] ?? 0) - (rightMemory[rightOffset + octet] ?? 0);
                    if (difference !== 0) return difference < 0 ? -1 : 1;
                  }
                }
                index += 4;
              }
            }
            while (index < count) {
              const difference = (leftMemory[leftOffset + index] ?? 0) - (rightMemory[rightOffset + index] ?? 0);
              if (difference !== 0) return difference < 0 ? -1 : 1;
              index += 1;
            }
            return 0;
          }
          return null;
        }

        // A hot 64-bit access can use a numeric offset only when both operands
        // and their sum are exact. Keep the mapping (never the backing view)
        // so COW, permission changes and remaps use the current storage.
        load64Cached(base: bigint, displacement: number): bigint | null {
          const origin = Number(base);
          const address = origin + displacement;
          if (!Number.isSafeInteger(origin) || !Number.isSafeInteger(address)) return null;
          const first = this.hitMappingA;
          const m = first !== null && address >= first.startNumber && address < first.endNumber ? first : this.hitMappingB;
          if (m?.kind !== "ram" || !m.readable || m.view === null || m.startNumber < 0
            || address < m.startNumber || address > m.endNumber - 8) return null;
          return m.view.getBigUint64(address - m.startNumber, true);
        }

        store64Cached(base: bigint, displacement: number, value: bigint): boolean {
          if (this.dirtyTracking) return false;
          const origin = Number(base);
          const address = origin + displacement;
          if (!Number.isSafeInteger(origin) || !Number.isSafeInteger(address)) return false;
          const first = this.hitMappingA;
          const m = first !== null && address >= first.startNumber && address < first.endNumber ? first : this.hitMappingB;
          if (m?.kind !== "ram" || !m.writable || m.view === null || m.cow === true || m.startNumber < 0
            || address < m.startNumber || address > m.endNumber - 8) return false;
          m.view.setBigUint64(address - m.startNumber, value, true);
          return true;
        }

        loadWord(address: bigint, width: number): bigint {
          if ((width === 1 || width === 2 || width === 4 || width === 8) && address >= 0n) {
            const addrNum = Number(address);
            if (Number.isSafeInteger(addrNum)) {
              let mapping = this.hitMappingA;
              if (mapping === null || addrNum < mapping.startNumber || addrNum >= mapping.endNumber) {
                const second = this.hitMappingB;
                if (second !== null && addrNum >= second.startNumber && addrNum < second.endNumber) {
                  this.hitMappingA = second;
                  this.hitMappingB = mapping;
                  mapping = second;
                } else {
                  mapping = null;
                }
              }
              if (mapping?.readable === true) {
                const offset = addrNum - mapping.startNumber;
                if (mapping.kind === "ram") {
                  const memory = mapping.memory;
                  const view = mapping.view;
                  if (memory !== null && view !== null && offset >= 0 && offset + width <= memory.length) {
                    if (width === 8) return view.getBigUint64(offset, true);
                    if (width === 4) return BigInt(view.getUint32(offset, true));
                    if (width === 2) return BigInt(view.getUint16(offset, true));
                    return BigInt(view.getUint8(offset));
                  }
                } else if (mapping.kind === "bridge" && mapping.readNumber !== null) {
                  if (offset >= 0 && offset + width <= mapping.lengthNumber) {
                    return mapping.readNumber(offset, width);
                  }
                }
              }
            }
          }
          if (Number.isInteger(width) && width >= 1 && width <= 8 && address >= 0n) {
            const mapping = this.findMappingCached(address);
            if (mapping?.readable === true) {
              const addrNum = mapping.startNumber >= 0 ? Number(address) : -1;
              if (mapping.startNumber >= 0 && Number.isSafeInteger(addrNum) && addrNum >= mapping.startNumber && addrNum < mapping.endNumber) {
                const offset = addrNum - mapping.startNumber;
                if (mapping.kind === "ram") {
                  const memory = mapping.memory;
                  const view = mapping.view;
                  if (memory !== null && view !== null && offset >= 0 && offset + width <= memory.length) {
                    if (width === 1) return BigInt(view.getUint8(offset));
                    if (width === 2) return BigInt(view.getUint16(offset, true));
                    if (width === 4) return BigInt(view.getUint32(offset, true));
                    if (width === 8) return view.getBigUint64(offset, true);
                    let value = 0n;
                    for (let index = 0; index < width; index += 1) {
                      value |= BigInt(memory[offset + index] ?? 0) << BigInt(index * 8);
                    }
                    return value;
                  }
                } else if (mapping.kind === "bridge") {
                  if ((width === 1 || width === 2 || width === 4 || width === 8) && mapping.readNumber !== null && offset + width <= mapping.lengthNumber) {
                    return mapping.readNumber(offset, width);
                  }
                  const end = address + BigInt(width);
                  if (end <= mapping.end && mapping.read !== null) {
                    return BigInt.asUintN(width * 8, mapping.read(address - mapping.start, width));
                  }
                } else {
                  const end = address + BigInt(width);
                  if (end <= mapping.end && mapping.read !== null) {
                    return BigInt.asUintN(width * 8, mapping.read(address - mapping.start, width));
                  }
                }
              } else if (mapping.kind === "ram") {
                const memory = mapping.memory;
                const view = mapping.view;
                if (memory !== null && view !== null) {
                  const offset = Number(address - mapping.start);
                  if (Number.isSafeInteger(offset) && offset >= 0 && offset + width <= memory.length) {
                    if (width === 1) return BigInt(view.getUint8(offset));
                    if (width === 2) return BigInt(view.getUint16(offset, true));
                    if (width === 4) return BigInt(view.getUint32(offset, true));
                    if (width === 8) return view.getBigUint64(offset, true);
                    let value = 0n;
                    for (let index = 0; index < width; index += 1) {
                      value |= BigInt(memory[offset + index] ?? 0) << BigInt(index * 8);
                    }
                    return value;
                  }
                }
              } else {
                const end = address + BigInt(width);
                if (end <= mapping.end && mapping.read !== null) {
                  return BigInt.asUintN(width * 8, mapping.read(address - mapping.start, width));
                }
              }
            }
          }
          return bytesToUintLe(this.readRange(address, BigInt(width), { allowDevice: true }));
        }

        storeWord(address: bigint, width: number, value: bigint): void {
          if ((width === 1 || width === 2 || width === 4 || width === 8) && address >= 0n) {
            const addrNum = Number(address);
            if (Number.isSafeInteger(addrNum)) {
              let mapping = this.hitMappingA;
              if (mapping === null || addrNum < mapping.startNumber || addrNum >= mapping.endNumber) {
                const second = this.hitMappingB;
                if (second !== null && addrNum >= second.startNumber && addrNum < second.endNumber) {
                  this.hitMappingA = second;
                  this.hitMappingB = mapping;
                  mapping = second;
                } else {
                  mapping = null;
                }
              }
              if (mapping?.writable === true) {
                if (mapping.cow === true) this.detach(mapping);
                const offset = addrNum - mapping.startNumber;
                if (mapping.kind === "ram") {
                  const memory = mapping.memory;
                  const view = mapping.view;
                  if (memory !== null && view !== null && offset >= 0 && offset + width <= memory.length) {
                    if (width === 8) {
                      view.setBigUint64(offset, BigInt.asUintN(64, value), true);
                    } else if (width === 4) {
                      view.setUint32(offset, Number(value & 0xffffffffn), true);
                    } else if (width === 2) {
                      view.setUint16(offset, Number(value & 0xffffn), true);
                    } else {
                      view.setUint8(offset, Number(value & 0xffn));
                    }
                    if (this.dirtyTracking) {
                      this.markDirty(mapping, address, address + BigInt(width));
                    }
                    return;
                  }
                } else if (mapping.kind === "bridge" && mapping.writeNumber !== null) {
                  if (offset >= 0 && offset + width <= mapping.lengthNumber) {
                    mapping.writeNumber(offset, BigInt.asUintN(width * 8, value), width);
                    return;
                  }
                }
              }
            }
          }
          if (Number.isInteger(width) && width >= 1 && width <= 8 && address >= 0n) {
            const mapping = this.findMappingCached(address);
            if (mapping?.writable === true) {
              if (mapping.cow === true) this.detach(mapping);
              const addrNum = mapping.startNumber >= 0 ? Number(address) : -1;
              if (mapping.startNumber >= 0 && Number.isSafeInteger(addrNum) && addrNum >= mapping.startNumber && addrNum < mapping.endNumber) {
                const offset = addrNum - mapping.startNumber;
                if (mapping.kind === "ram") {
                  const memory = mapping.memory;
                  const view = mapping.view;
                  if (memory !== null && view !== null && offset >= 0 && offset + width <= memory.length) {
                    if (width === 1) {
                      view.setUint8(offset, Number(value & 0xffn));
                    } else if (width === 2) {
                      view.setUint16(offset, Number(value & 0xffffn), true);
                    } else if (width === 4) {
                      view.setUint32(offset, Number(value & 0xffffffffn), true);
                    } else if (width === 8) {
                      view.setBigUint64(offset, BigInt.asUintN(64, value), true);
                    } else {
                      let current = BigInt.asUintN(width * 8, value);
                      for (let index = 0; index < width; index += 1) {
                        memory[offset + index] = Number(current & 0xffn);
                        current >>= 8n;
                      }
                    }
                    if (this.dirtyTracking) {
                      this.markDirty(mapping, address, address + BigInt(width));
                    }
                    return;
                  }
                } else if (mapping.kind === "bridge") {
                  if ((width === 1 || width === 2 || width === 4 || width === 8) && mapping.writeNumber !== null && offset + width <= mapping.lengthNumber) {
                    mapping.writeNumber(offset, BigInt.asUintN(width * 8, value), width);
                    return;
                  }
                  const end = address + BigInt(width);
                  if (end <= mapping.end && mapping.write !== null) {
                    mapping.write(address - mapping.start, BigInt.asUintN(width * 8, value), width);
                    return;
                  }
                } else {
                  const end = address + BigInt(width);
                  if (end <= mapping.end && mapping.write !== null) {
                    mapping.write(address - mapping.start, BigInt.asUintN(width * 8, value), width);
                    return;
                  }
                }
              } else if (mapping.kind === "ram") {
                const memory = mapping.memory;
                const view = mapping.view;
                if (memory !== null && view !== null) {
                  const offset = Number(address - mapping.start);
                  if (Number.isSafeInteger(offset) && offset >= 0 && offset + width <= memory.length) {
                    if (width === 1) {
                      view.setUint8(offset, Number(value & 0xffn));
                    } else if (width === 2) {
                      view.setUint16(offset, Number(value & 0xffffn), true);
                    } else if (width === 4) {
                      view.setUint32(offset, Number(value & 0xffffffffn), true);
                    } else if (width === 8) {
                      view.setBigUint64(offset, BigInt.asUintN(64, value), true);
                    } else {
                      let current = BigInt.asUintN(width * 8, value);
                      for (let index = 0; index < width; index += 1) {
                        memory[offset + index] = Number(current & 0xffn);
                        current >>= 8n;
                      }
                    }
                    if (this.dirtyTracking) {
                      this.markDirty(mapping, address, address + BigInt(width));
                    }
                    return;
                  }
                }
              } else {
                const end = address + BigInt(width);
                if (end <= mapping.end && mapping.write !== null) {
                  mapping.write(address - mapping.start, BigInt.asUintN(width * 8, value), width);
                  return;
                }
              }
            }
          }
          this.writeRange(address, BigInt(width), uintToBytesLe(value, width), { allowDevice: true });
        }

        assertAtomicRam(address: bigint): void {
          this.resolve(address, 8n, {
            read: true,
            write: true,
            allowDevice: false,
            ramOnly: true,
          });
        }

        snapshotRam(address: bigint, length: number): Uint8Array {
          if (!Number.isInteger(length) || length < 0) {
            throw new Zcp3MemoryConfigError("MEMORY_SNAPSHOT", "snapshot length must be a non-negative integer");
          }
          return this.readRange(address, BigInt(length), { allowDevice: false });
        }
      }

      /* -------------------------------------------------------------------- */
      /* 6. 执行核心（取指、单步、陷入、57 指令、有界切片）                    */
      /* -------------------------------------------------------------------- */

      interface ExecResult {
        readonly kind: "continue" | "halt" | "yield" | "trap" | "service-wait";
        readonly trapKind: "service" | "fault" | null;
      }

      const ExecContinue: ExecResult = { kind: "continue", trapKind: null };
      const ExecHalt: ExecResult = { kind: "halt", trapKind: null };
      const ExecYield: ExecResult = { kind: "yield", trapKind: null };
      const ExecServiceTrap: ExecResult = { kind: "trap", trapKind: "service" };
      const ExecServiceWait: ExecResult = { kind: "service-wait", trapKind: null };
      const Zcp3InstructionBytesBig = BigInt(Zcp3InstructionBytes);
      const Zcp3InstructionMaskBig = BigInt(Zcp3InstructionBytes - 1);
      const Zcp3NextPcLimit = Zcp3U64Max - Zcp3InstructionBytesBig;

      interface MovevEntry {
        readonly to: bigint;
        readonly from: bigint;
        readonly bytes: bigint;
      }

      function strictUtf8Scalars(bytes: Uint8Array): number[] | null {
        const scalars: number[] = [];
        let index = 0;
        while (index < bytes.length) {
          const lead = bytes[index] ?? 0;
          if (lead < 0x80) {
            scalars.push(lead);
            index += 1;
            continue;
          }
          let need = 0;
          let codePoint = 0;
          let secondMin = 0x80;
          let secondMax = 0xbf;
          if (lead >= 0xc2 && lead <= 0xdf) {
            need = 1;
            codePoint = lead & 0x1f;
          } else if (lead === 0xe0) {
            need = 2;
            codePoint = lead & 0x0f;
            secondMin = 0xa0;
          } else if ((lead >= 0xe1 && lead <= 0xec) || (lead >= 0xee && lead <= 0xef)) {
            need = 2;
            codePoint = lead & 0x0f;
          } else if (lead === 0xed) {
            need = 2;
            codePoint = lead & 0x0f;
            secondMax = 0x9f;
          } else if (lead === 0xf0) {
            need = 3;
            codePoint = lead & 0x07;
            secondMin = 0x90;
          } else if (lead >= 0xf1 && lead <= 0xf3) {
            need = 3;
            codePoint = lead & 0x07;
          } else if (lead === 0xf4) {
            need = 3;
            codePoint = lead & 0x07;
            secondMax = 0x8f;
          } else {
            return null;
          }
          if (index + need >= bytes.length) {
            return null;
          }
          const second = bytes[index + 1] ?? 0;
          if (second < secondMin || second > secondMax) {
            return null;
          }
          codePoint = (codePoint << 6) | (second & 0x3f);
          for (let step = 2; step <= need; step += 1) {
            const next = bytes[index + step] ?? 0;
            if (next < 0x80 || next > 0xbf) {
              return null;
            }
            codePoint = (codePoint << 6) | (next & 0x3f);
          }
          if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
            return null;
          }
          scalars.push(codePoint);
          index += need + 1;
        }
        return scalars;
      }

      function encodeUtf8Scalar(codePoint: number, out: number[]): void {
        if (codePoint < 0x80) {
          out.push(codePoint);
        } else if (codePoint < 0x800) {
          out.push(0xc0 | (codePoint >>> 6), 0x80 | (codePoint & 0x3f));
        } else if (codePoint < 0x10000) {
          out.push(
            0xe0 | (codePoint >>> 12),
            0x80 | ((codePoint >>> 6) & 0x3f),
            0x80 | (codePoint & 0x3f),
          );
        } else {
          out.push(
            0xf0 | (codePoint >>> 18),
            0x80 | ((codePoint >>> 12) & 0x3f),
            0x80 | ((codePoint >>> 6) & 0x3f),
            0x80 | (codePoint & 0x3f),
          );
        }
      }

      function isWhitespace(octet: number): boolean {
        return octet === 9 || octet === 10 || octet === 11 || octet === 12 || octet === 13 || octet === 32;
      }

      const ScanvStatusOverflow = ScanvRoot.Hardware.Cpu.ScanvStatusOverflow;
      const scanvBytes = ScanvRoot.Hardware.Cpu.scanvBytes;
      const compareOctets = CompareRoot.Hardware.Memory.compareOctets;
      const fold16 = ChecksumRoot.Hardware.Memory.fold16;
      const sum16Octets = ChecksumRoot.Hardware.Memory.sum16Octets;
      const Zcp3Sum16BlockLimit = BigInt(ChecksumRoot.Hardware.Memory.MemorySum16MaxOctets);
      const MaxSafeBigInt = BigInt(Number.MAX_SAFE_INTEGER);


      interface Zcp3MainEntry {
        readonly instruction: Zcp3Instruction;
        readonly op: number;
        readonly a: number;
        readonly b: number;
        readonly c: number;
        readonly d: number;
        readonly w: number;
        readonly imm: bigint;
        readonly signedI: bigint;
        readonly displacement: number;
        readonly nextPc: bigint;
        readonly nextPcNumber: number;
        readonly branchValid: boolean;
        readonly branchTarget: bigint;
        readonly branchTargetNumber: number;
        // Monomorphic successor, valid only within this decoded mapping generation.
        checkedBase: bigint | null;
        checkedTarget: bigint;
        checkedNumber: number;
        nextEntry: Zcp3MainEntry | undefined;
        takenEntry: Zcp3MainEntry | undefined;
      }

      export class Zcp3Core {
        private readonly memoryValue: Zcp3Memory;
        private readonly registersValue: bigint[];
        private pcValue: bigint;
        private pcNumberValue = -1;
        private serviceWaitAddressValue: bigint | null = null;
        private platformSubmitting = false;
        private platformPending: Zcp3PlatformCall | null = null;
        private platformCompletion: number | bigint | Zcp3ExecError | null = null;
        private modeValue: 0 | 1;
        private spaceValue: bigint;
        private epochValue: bigint;
        private contextValue: bigint;
        private stackTopValue: bigint;
        private trapEntryValue: bigint;
        private trapStackTopValue: bigint;
        private trapDepthValue: number;
        private continuationValue: bigint;
        private haltedValue: boolean;
        private faultedValue: boolean;
        private retiredValue: number;
        private lastFaultValue: Zcp3Fault | null;
        private readonly codeBaseValue: bigint;
        private readonly codeBaseNumber: number;
        private readonly decodedMain: (Zcp3MainEntry | undefined)[] = [];
        private readonly decodedOther = new Map<bigint, Zcp3Instruction>();
        private readonly validatedTargets = new Set<bigint>();
        private decodedGeneration = -1n;

        private refreshDecoded(): void {
          if (this.decodedGeneration === this.memoryValue.mappingGeneration) return;
          this.decodedMain.length = 0;
          this.decodedOther.clear();
          this.validatedTargets.clear();
          this.decodedGeneration = this.memoryValue.mappingGeneration;
        }
        private lastCompactFault: Zcp3Fault | null = null;
        private readonly sourceFileValue: string | null;
        private readonly sourceSitesValue: readonly (Zcp3SourceSite | null)[];
        private readonly blockBytesLimit: bigint;
        private readonly vectorsLimit: bigint;
        private readonly platformValue: Zcp3Platform | null;
        private readonly floatBytes: ArrayBuffer;
        private readonly floatView: DataView;

        constructor(memory: Zcp3Memory, options: Zcp3CoreOptions = {}) {
          this.memoryValue = memory;
          this.registersValue = new Array<bigint>(Zcp3RegisterCount).fill(0n);
          if (options.registers !== undefined) {
            for (let index = 0; index < options.registers.length && index < Zcp3RegisterCount; index += 1) {
              const value = options.registers[index];
              if (value !== undefined) {
                this.registersValue[index] = BigInt.asUintN(64, value);
              }
            }
          }
          this.pcValue = BigInt.asUintN(64, options.pc ?? 0n);
          {
            const initialPcNumber = Number(this.pcValue);
            this.pcNumberValue = Number.isSafeInteger(initialPcNumber) ? initialPcNumber : -1;
          }
          this.modeValue = options.mode ?? 0;
          this.spaceValue = options.space ?? 0n;
          this.epochValue = options.epoch ?? 1n;
          this.contextValue = options.context ?? 1n;
          this.stackTopValue = options.stackTop ?? 0n;
          this.trapEntryValue = options.trapEntry ?? 0n;
          this.trapStackTopValue = options.trapStackTop ?? 0n;
          this.trapDepthValue = 0;
          this.continuationValue = 0n;
          this.haltedValue = false;
          this.faultedValue = false;
          this.retiredValue = 0;
          this.lastFaultValue = null;
          this.codeBaseValue = options.codeBase ?? 0n;
          this.codeBaseNumber = this.codeBaseValue <= MaxSafeBigInt ? Number(this.codeBaseValue) : -1;
          this.sourceFileValue = options.sourceFile ?? null;
          this.sourceSitesValue = options.sourceSites ?? [];
          this.blockBytesLimit = options.blockBytes ?? Zcp3DefaultBlockBytes;
          this.vectorsLimit = options.vectors ?? Zcp3DefaultVectors;
          if (this.blockBytesLimit <= 0n || this.blockBytesLimit > Zcp3U64Max) {
            throw new Zcp3MemoryConfigError("ZCP3_CONFIG", "blockBytes must be a positive u64");
          }
          if (this.vectorsLimit <= 0n || this.vectorsLimit > Zcp3U64Max) {
            throw new Zcp3MemoryConfigError("ZCP3_CONFIG", "vectors must be a positive u64");
          }
          this.platformValue = options.platform ?? null;
          this.floatBytes = new ArrayBuffer(8);
          this.floatView = new DataView(this.floatBytes);
        }

        get memory(): Zcp3Memory {
          return this.memoryValue;
        }

        /** Construct a stopped user context. A fork consumes the suspended svc once,
         * without calling its platform hook or inheriting the parent's pending state. */
        branchUser(memory: Zcp3Memory, context: bigint, entry: bigint, stack: bigint, argument: bigint): Zcp3Core {
          if (this.modeValue !== 0 || this.trapDepthValue !== 0 || this.haltedValue || this.faultedValue) {
            throw new Zcp3ExecError(Zcp3Status.Denied, "not a suspended user context");
          }
          const fork = entry === 0n;
          const registers = fork ? this.registersValue.slice() : new Array<bigint>(Zcp3RegisterCount).fill(0n);
          let pc = entry;
          if (fork) {
            const svc = this.decodeInstructionAt(this.pcValue);
            if (svc.opcode !== 27 || this.serviceWaitAddressValue !== this.reg(svc.A)) {
              throw new Zcp3ExecError(Zcp3Status.Stale, "no suspended service");
            }
            pc = this.pcValue + BigInt(Zcp3InstructionBytes);
            registers[svc.D] = 0n;
          } else {
            registers[1] = argument;
            registers[61] = stack - 16n;
            registers[63] = stack - 16n;
          }
          if ((pc & 15n) !== 0n) throw new Zcp3ExecError(Zcp3Status.Invalid, "unaligned entry");
          memory.validateExecutableTarget(pc);
          return new Zcp3Core(memory, {
            registers, pc, context, mode: 0, space: fork ? context : this.spaceValue, epoch: this.epochValue,
            stackTop: fork ? this.stackTopValue : stack, codeBase: this.codeBaseValue,
            vectors: this.vectorsLimit, blockBytes: this.blockBytesLimit,
            ...(this.platformValue === null ? {} : { platform: this.platformValue }),
          });
        }

        get retired(): number { return this.retiredValue; }

        get pc(): bigint {
          return this.pcValue;
        }

        inSupervisorMode(): boolean {
          return this.modeValue === 1;
        }

        getRegister(index: number): bigint {
          if (!Number.isInteger(index) || index < 0 || index >= Zcp3RegisterCount) {
            throw new RangeError(`ZCP3 register index ${index.toString()} is outside r0..r63`);
          }
          return this.registersValue[index] ?? 0n;
        }

        setRegister(index: number, value: bigint): void {
          if (!Number.isInteger(index) || index < 0 || index >= Zcp3RegisterCount) {
            throw new RangeError(`ZCP3 register index ${index.toString()} is outside r0..r63`);
          }
          this.registersValue[index] = BigInt.asUintN(64, value);
        }

        setPc(pc: bigint): void {
          if (this.platformSubmitting || this.platformPending !== null) {
            throw new Zcp3ExecError(Zcp3Status.Invalid, "cannot redirect an in-flight platform call");
          }
          this.pcValue = BigInt.asUintN(64, pc);
          this.serviceWaitAddressValue = null;
          this.syncPcNumber();
        }

        private syncPcNumber(): void {
          const value = Number(this.pcValue);
          this.pcNumberValue = Number.isSafeInteger(value) ? value : -1;
        }

        state(): Zcp3CoreState {
          return {
            pc: this.pcValue,
            registers: this.registersValue.slice(),
            mode: this.modeValue,
            space: this.spaceValue,
            epoch: this.epochValue,
            context: this.contextValue,
            stackTop: this.stackTopValue,
            trapEntry: this.trapEntryValue,
            trapStackTop: this.trapStackTopValue,
            trapDepth: this.trapDepthValue,
            continuation: this.continuationValue,
            halted: this.haltedValue,
            faulted: this.faultedValue,
            retired: this.retiredValue,
          };
        }

        /** Host-only: install the dedicated trap/IRQ stack top for supervisor traps. */
        armInterruptTrapStack(top: bigint): void {
          if (top !== 0n && ((top & 15n) !== 0n || top < BigInt(Zcp3TrapFrameBytes))) {
            throw new Zcp3ExecError(Zcp3Status.Invalid, "interrupt trap stack top is invalid", top);
          }
          this.trapStackTopValue = top;
        }

        /**
         * Host-only: enter a supervisor external-interrupt handler at an
         * instruction boundary. A normal trapReturn(frame) restores the exact
         * interrupted state, while the handler runs on the dedicated IRQ stack.
         */
        enterExternalTrap(entry: bigint, meta: bigint): boolean {
          if (this.haltedValue || this.faultedValue || this.platformSubmitting || this.platformPending !== null) {
            return false;
          }
          // Pending lines may nest at entry, before the handler has allocated locals.
          // Never place a nested frame across a handler's live stack.
          if (this.trapStackTopValue === 0n || (this.trapDepthValue !== 0
            && (this.pcValue !== entry || this.registersValue[63] !== this.trapStackTopValue))) {
            return false;
          }
          if ((entry & BigInt(Zcp3InstructionBytes - 1)) !== 0n
            || (this.trapStackTopValue & BigInt(Zcp3InstructionBytes - 1)) !== 0n
            || this.trapStackTopValue < BigInt(Zcp3TrapFrameBytes)) {
            return false;
          }
          const frameAddress = this.trapStackTopValue - BigInt(Zcp3TrapFrameBytes);
          try {
            this.memoryValue.validateRange(frameAddress, BigInt(Zcp3TrapFrameBytes), {
              read: true,
              write: true,
              allowDevice: false,
            });
            this.validateBranchTarget(entry, "external interrupt entry");
          } catch (error: unknown) {
            if (error instanceof Zcp3MemoryAccessError) {
              return false;
            }
            throw error;
          }
          const frame = new Uint8Array(Zcp3TrapFrameBytes);
          for (let index = 0; index < Zcp3RegisterCount; index += 1) {
            writeU64Le(frame, index * 8, this.registersValue[index] ?? 0n);
          }
          writeU64Le(frame, 64 * 8, this.pcValue);
          writeU64Le(frame, 65 * 8, BigInt(this.modeValue));
          writeU64Le(frame, 66 * 8, this.spaceValue);
          writeU64Le(frame, 67 * 8, this.epochValue);
          writeU64Le(frame, 68 * 8, 0n);
          writeU64Le(frame, 69 * 8, BigInt.asUintN(64, meta));
          writeU64Le(frame, 70 * 8, this.pcValue);
          writeU64Le(frame, 71 * 8, this.continuationValue);
          writeU64Le(frame, 72 * 8, this.contextValue);
          writeU64Le(frame, 73 * 8, this.stackTopValue);
          try {
            this.memoryValue.writeRange(frameAddress, BigInt(Zcp3TrapFrameBytes), frame, { allowDevice: false });
          } catch (error: unknown) {
            if (error instanceof Zcp3MemoryAccessError) {
              return false;
            }
            throw error;
          }
          this.modeValue = 1;
          this.registersValue[1] = frameAddress;
          this.registersValue[2] = BigInt.asUintN(64, meta);
          this.registersValue[63] = frameAddress;
          this.pcValue = entry;
          this.syncPcNumber();
          this.trapStackTopValue = frameAddress;
          this.trapDepthValue += 1;
          return true;
        }

        private reg(index: number): bigint {
          return this.registersValue[index] ?? 0n;
        }

        private writeResult(instruction: Zcp3Instruction, value: bigint): void {
          this.registersValue[instruction.D] = value;
        }

        private instructionIndexAt(pc: bigint): number {
          const delta = pc - this.codeBaseValue;
          if (delta < 0n || delta % BigInt(Zcp3InstructionBytes) !== 0n) {
            return -1;
          }
          const index = Number(delta / BigInt(Zcp3InstructionBytes));
          return Number.isSafeInteger(index) ? index : -1;
        }

        private sourceAt(pc: bigint): Zcp3SourceLocation | null {
          const index = this.instructionIndexAt(pc);
          if (index < 0) {
            return null;
          }
          const site = this.sourceSitesValue[index];
          if (site === undefined || site === null || site.line <= 0) {
            return null;
          }
          return {
            file: site.file ?? this.sourceFileValue,
            line: site.line,
            functionName: site.function ?? null,
          };
        }

        private runtimeFault(
          status: number,
          detail: string,
          pc: bigint,
          instruction: Zcp3Instruction | null,
          address: bigint | null = null,
          field: Zcp3FieldName | null = null,
          code?: string,
        ): Zcp3Fault {
          const init: Zcp3FaultInit = {
            status,
            detail,
            pc,
            instructionIndex: this.instructionIndexAt(pc),
            field,
            mnemonic: instruction === null ? null : (findZcp3Opcode(instruction.opcode)?.name ?? null),
            address,
            source: this.sourceAt(pc),
          };
          if (code !== undefined) {
            return new Zcp3Fault({ ...init, code });
          }
          return new Zcp3Fault(init);
        }

        private nextPcOf(pc: bigint): bigint {
          if (pc > Zcp3NextPcLimit) {
            throw new Zcp3ExecError(Zcp3Status.Overflow, "pc + 16 overflows 64-bit address space");
          }
          return pc + Zcp3InstructionBytesBig;
        }

        private addSigned(base: bigint, immediate: bigint, what: string): bigint {
          const target = base + BigInt.asIntN(64, immediate);
          if (target < 0n || target > Zcp3U64Max) {
            throw new Zcp3ExecError(Zcp3Status.Overflow, `${what} overflows 64-bit address space`, base);
          }
          return target;
        }

        private rangeEnd(base: bigint, count: bigint, what: string): bigint {
          if (base < 0n || base > Zcp3U64Max) {
            throw new Zcp3ExecError(Zcp3Status.Overflow, `${what} base address overflows u64`, base);
          }
          const end = base + count;
          if (end > Zcp3U64Limit) {
            throw new Zcp3ExecError(Zcp3Status.Overflow, `${what} range overflows u64`, base);
          }
          return end;
        }

        private validateBranchTarget(target: bigint, what: string): void {
          if ((target & BigInt(Zcp3InstructionBytes - 1)) !== 0n) {
            throw new Zcp3ExecError(Zcp3Status.Fault, `${what} target is not 16-byte aligned`, target);
          }
          if (this.validatedTargets.has(target)) {
            return;
          }
          try {
            this.memoryValue.validateExecutableTarget(target);
          } catch (error: unknown) {
            if (error instanceof Zcp3MemoryAccessError) {
              if (error.status === Zcp3Status.Fault && error.address === target) {
                throw new Zcp3ExecError(error.status, `${what} target is not in an executable mapping`, target);
              }
              throw error;
            }
            throw error;
          }
          if (this.validatedTargets.size > 65536) {
            this.validatedTargets.clear();
          }
          this.validatedTargets.add(target);
        }

        private safeNumber(value: bigint, what: string): number {
          if (value < 0n || value > MaxSafeBigInt) {
            throw new Zcp3ExecError(Zcp3Status.Overflow, `${what} ${value.toString()} exceeds host range`);
          }
          return Number(value);
        }

        private enterTrap(
          trapKind: "service" | "fault",
          pc: bigint,
          resumePc: bigint,
          reason: bigint,
          detail: bigint,
        ): boolean {
          if (this.trapEntryValue === 0n || this.trapStackTopValue === 0n) {
            return false;
          }
          if ((this.trapEntryValue & BigInt(Zcp3InstructionBytes - 1)) !== 0n) {
            return false;
          }
          if ((this.trapStackTopValue & BigInt(Zcp3InstructionBytes - 1)) !== 0n) {
            return false;
          }
          if (this.trapStackTopValue < BigInt(Zcp3TrapFrameBytes)) {
            return false;
          }
          const frameAddress = this.trapStackTopValue - BigInt(Zcp3TrapFrameBytes);
          try {
            this.memoryValue.validateRange(frameAddress, BigInt(Zcp3TrapFrameBytes), {
              read: true,
              write: true,
              allowDevice: false,
            });
            this.memoryValue.validateExecutableTarget(this.trapEntryValue);
          } catch (error: unknown) {
            if (error instanceof Zcp3MemoryAccessError) {
              return false;
            }
            throw error;
          }
          const frame = new Uint8Array(Zcp3TrapFrameBytes);
          for (let index = 0; index < Zcp3RegisterCount; index += 1) {
            writeU64Le(frame, index * 8, this.registersValue[index] ?? 0n);
          }
          writeU64Le(frame, 64 * 8, pc);
          writeU64Le(frame, 65 * 8, BigInt(this.modeValue));
          writeU64Le(frame, 66 * 8, this.spaceValue);
          writeU64Le(frame, 67 * 8, this.epochValue);
          writeU64Le(frame, 68 * 8, reason);
          writeU64Le(frame, 69 * 8, detail);
          writeU64Le(frame, 70 * 8, resumePc);
          writeU64Le(frame, 71 * 8, this.continuationValue);
          writeU64Le(frame, 72 * 8, this.contextValue);
          writeU64Le(frame, 73 * 8, this.stackTopValue);
          try {
            this.memoryValue.writeRange(frameAddress, BigInt(Zcp3TrapFrameBytes), frame, { allowDevice: false });
          } catch (error: unknown) {
            if (error instanceof Zcp3MemoryAccessError) {
              return false;
            }
            throw error;
          }
          this.modeValue = 1;
          this.registersValue[1] = frameAddress;
          this.registersValue[2] = trapKind === "service" ? 1n : 2n;
          this.pcValue = this.trapEntryValue;
          this.syncPcNumber();
          this.trapStackTopValue = frameAddress;
          this.trapDepthValue += 1;
          return true;
        }

        private handleFault(
          fault: Zcp3Fault,
          instruction: Zcp3Instruction | null,
          pc: bigint,
          resumePc: bigint,
        ): Zcp3StepOutcome {
          const detailAddress = fault.address !== null && fault.address !== 0n
            ? fault.address
            : (pc !== 0n ? pc : 1n);
          const trapped = this.enterTrap("fault", pc, resumePc, BigInt(fault.status), detailAddress);
          if (trapped) {
            this.lastFaultValue = fault;
            return {
              kind: "trap",
              pc,
              nextPc: this.pcValue,
              instruction,
              fault,
              trapKind: "fault",
            };
          }
          this.faultedValue = true;
          this.haltedValue = true;
          this.lastFaultValue = fault;
          return {
            kind: "fault",
            pc,
            nextPc: this.pcValue,
            instruction,
            fault,
            trapKind: null,
          };
        }

        private finish(nextPc: bigint): ExecResult {
          this.pcValue = nextPc;
          const nextNumber = Number(nextPc);
          this.pcNumberValue = Number.isSafeInteger(nextNumber) ? nextNumber : -1;
          this.retiredValue += 1;
          return ExecContinue;
        }

        private finishStop(nextPc: bigint, halted: boolean): ExecResult {
          this.pcValue = nextPc;
          const nextNumber = Number(nextPc);
          this.pcNumberValue = Number.isSafeInteger(nextNumber) ? nextNumber : -1;
          this.retiredValue += 1;
          if (halted) {
            this.haltedValue = true;
            return ExecHalt;
          }
          return ExecYield;
        }

        private floatFromBits(bits: bigint): number {
          this.floatView.setBigUint64(0, BigInt.asUintN(64, bits), true);
          return this.floatView.getFloat64(0, true);
        }

        private bitsFromFloat(value: number): bigint {
          if (Number.isNaN(value)) {
            return Zcp3CanonicalNaN;
          }
          this.floatView.setFloat64(0, value, true);
          return this.floatView.getBigUint64(0, true);
        }

        private encodeFrameStateWords(state: readonly bigint[]): Uint8Array {
          const bytes = new Uint8Array(state.length * 8);
          for (let index = 0; index < state.length; index += 1) {
            writeU64Le(bytes, index * 8, state[index] ?? 0n);
          }
          return bytes;
        }

        private parseStateWords(bytes: Uint8Array): bigint[] | null {
          if (bytes.length !== 12 * 8) {
            return null;
          }
          const words: bigint[] = [];
          for (let index = 0; index < 12; index += 1) {
            words.push(readU64Le(bytes, index * 8));
          }
          return words;
        }

        private validateScanState(words: readonly bigint[]): boolean {
          if (words.length !== 12) {
            return false;
          }
          for (let index = 0; index < 12; index += 1) {
            const word = words[index];
            if (word === undefined || word < 0n || word > MaxSafeBigInt) {
              return false;
            }
          }
          const inWord = words[6] ?? 0n;
          const need = words[8] ?? 0n;
          const partial = words[9] ?? 0n;
          const minCode = words[10] ?? 0n;
          const needle = words[11] ?? 0n;
          if (inWord !== 0n && inWord !== 1n) return false;
          if (need > 3n) return false;
          if (partial > 0x10ffffn) return false;
          if (minCode > 0xffn) return false;
          if (needle > 255n) return false;
          return true;
        }

        private executeInstruction(
          instruction: Zcp3Instruction,
          pc: bigint,
        ): ExecResult {
          const op = instruction.opcode;
          if (op === 0) {
            return this.finish(this.nextPcOf(pc));
          }
          if (op === 1) {
            this.writeResult(instruction, instruction.I);
            return this.finish(this.nextPcOf(pc));
          }
          if (op === 2) {
            this.writeResult(instruction, this.reg(instruction.A));
            return this.finish(this.nextPcOf(pc));
          }
          if (op >= 3 && op <= 17) {
            const left = this.reg(instruction.A);
            const right = this.reg(instruction.B);
            let result: bigint;
            switch (op) {
              case 3:
                result = BigInt.asUintN(64, left + right);
                break;
              case 4:
                result = BigInt.asUintN(64, left - right);
                break;
              case 5:
                result = BigInt.asUintN(64, left * right);
                break;
              case 6:
                if (right === 0n) throw new Zcp3ExecError(Zcp3Status.Invalid, "udiv by zero");
                result = left / right;
                break;
              case 7: {
                if (right === 0n) throw new Zcp3ExecError(Zcp3Status.Invalid, "sdiv by zero");
                const signedLeft = BigInt.asIntN(64, left);
                const signedRight = BigInt.asIntN(64, right);
                result = BigInt.asUintN(64, signedLeft / signedRight);
                break;
              }
              case 8:
                if (right === 0n) throw new Zcp3ExecError(Zcp3Status.Invalid, "rem by zero");
                result = left % right;
                break;
              case 9:
                result = left & right;
                break;
              case 10:
                result = left | right;
                break;
              case 11:
                result = left ^ right;
                break;
              case 12:
                result = BigInt.asUintN(64, left << (right & 63n));
                break;
              case 13:
                result = left >> (right & 63n);
                break;
              case 14:
                result = BigInt.asUintN(64, BigInt.asIntN(64, left) >> (right & 63n));
                break;
              case 15:
                result = left === right ? 1n : 0n;
                break;
              case 16:
                result = BigInt.asIntN(64, left) < BigInt.asIntN(64, right) ? 1n : 0n;
                break;
              default:
                result = left < right ? 1n : 0n;
                break;
            }
            this.writeResult(instruction, result);
            return this.finish(this.nextPcOf(pc));
          }
          if (op === 18) {
            const address = this.addSigned(this.reg(instruction.A), instruction.I, "load address");
            const value = this.memoryValue.loadWord(address, instruction.W);
            this.writeResult(instruction, value);
            return this.finish(this.nextPcOf(pc));
          }
          if (op === 19) {
            const address = this.addSigned(this.reg(instruction.A), instruction.I, "store address");
            this.memoryValue.storeWord(address, instruction.W, this.reg(instruction.B));
            return this.finish(this.nextPcOf(pc));
          }
          if (op === 20) {
            const address = this.reg(instruction.A);
            if ((address & 7n) !== 0n) {
              throw new Zcp3ExecError(Zcp3Status.Fault, "cas address is not 8-byte aligned", address);
            }
            this.memoryValue.assertAtomicRam(address);
            const oldValue = this.memoryValue.loadWord(address, 8);
            if (oldValue === this.reg(instruction.B)) {
              this.memoryValue.storeWord(address, 8, this.reg(instruction.C));
            }
            this.writeResult(instruction, oldValue);
            return this.finish(this.nextPcOf(pc));
          }
          if (op === 21) {
            const address = this.reg(instruction.A);
            if ((address & 7n) !== 0n) {
              throw new Zcp3ExecError(Zcp3Status.Fault, "fetchadd address is not 8-byte aligned", address);
            }
            this.memoryValue.assertAtomicRam(address);
            const oldValue = this.memoryValue.loadWord(address, 8);
            this.memoryValue.storeWord(address, 8, BigInt.asUintN(64, oldValue + this.reg(instruction.B)));
            this.writeResult(instruction, oldValue);
            return this.finish(this.nextPcOf(pc));
          }
          if (op === 22) {
            if (this.platformValue?.fence !== undefined) {
              this.platformValue.fence(this);
            }
            return this.finish(this.nextPcOf(pc));
          }
          if (op === 23 || op === 24) {
            const nextPc = this.nextPcOf(pc);
            const isZero = this.reg(instruction.A) === 0n;
            const take = op === 23 ? isZero : !isZero;
            if (!take) {
              return this.finish(nextPc);
            }
            const target = this.addSigned(nextPc, instruction.I, op === 23 ? "jz target" : "jnz target");
            this.validateBranchTarget(target, op === 23 ? "jz" : "jnz");
            return this.finish(target);
          }
          if (op === 25) {
            const target = this.addSigned(this.reg(instruction.A), instruction.I, "jump target");
            this.validateBranchTarget(target, "jump");
            return this.finish(target);
          }
          if (op === 26) {
            const nextPc = this.nextPcOf(pc);
            const target = this.addSigned(this.reg(instruction.A), instruction.I, "call target");
            this.validateBranchTarget(target, "call");
            this.writeResult(instruction, nextPc);
            return this.finish(target);
          }
          if (op === 56) return this.executePlatform(instruction, pc);
          if (op === 27) {
            const envelopeAddress = this.reg(instruction.A);
            if ((envelopeAddress & 7n) !== 0n) {
              throw new Zcp3ExecError(Zcp3Status.Fault, "svc envelope is not 8-byte aligned", envelopeAddress);
            }
            this.memoryValue.validateRange(envelopeAddress, 96n, { read: true, allowDevice: false });
            const envelope = this.memoryValue.readRange(envelopeAddress, 96n, { allowDevice: false });
            const cq = readU64Le(envelope, 88);
            if (cq === 0n || (cq & 7n) !== 0n) {
              throw new Zcp3ExecError(Zcp3Status.Invalid, "svc requires a nonzero aligned CQ", cq);
            }
            this.memoryValue.validateRange(cq, 64n, { write: true, allowDevice: false });
            const nextPc = this.nextPcOf(pc);
            if (this.trapEntryValue !== 0n) {
              const delivered = this.enterTrap("service", pc, nextPc, 0n, envelopeAddress);
              if (!delivered) {
                throw new Zcp3ExecError(Zcp3Status.Fault, "svc trap delivery failed: trap stack or entry unavailable", envelopeAddress);
              }
              return ExecServiceTrap;
            }
            const svcHook = this.platformValue?.svc;
            if (svcHook !== undefined) {
              const result = svcHook(envelope, envelopeAddress, this);
              if (result === null) {
                this.serviceWaitAddressValue = envelopeAddress;
                return ExecServiceWait;
              }
              this.serviceWaitAddressValue = null;
              if (typeof result !== "number" && typeof result !== "bigint") {
                throw new Zcp3ExecError(Zcp3Status.Invalid, "svc platform returned a non-integer status");
              }
              if (typeof result === "number" && !Number.isInteger(result)) {
                throw new Zcp3ExecError(Zcp3Status.Invalid, "svc platform returned a non-integer status");
              }
              this.writeResult(instruction, BigInt.asUintN(64, BigInt(result)));
              return this.finish(nextPc);
            }
            throw new Zcp3ExecError(
              Zcp3Status.Unsupported,
              "svc requires a supervisor trap entry or platform service handler",
              envelopeAddress,
            );
          }
          if (op === 28) {
            return this.finishStop(this.nextPcOf(pc), false);
          }
          if (op === 29) {
            const dest = this.reg(instruction.A);
            const source = this.reg(instruction.B);
            const count = this.reg(instruction.C);
            if (count === 0n) {
              this.writeResult(instruction, 0n);
              return this.finish(this.nextPcOf(pc));
            }
            this.rangeEnd(source, count, "move source");
            this.rangeEnd(dest, count, "move destination");
            this.memoryValue.validateRange(source, count, { read: true, allowDevice: false });
            this.memoryValue.validateRange(dest, count, { write: true, allowDevice: false });
            if (this.memoryValue.moveRange(source, dest, count)) {
              this.writeResult(instruction, count);
              return this.finish(this.nextPcOf(pc));
            }
            const snapshot = this.memoryValue.readRange(source, count, { allowDevice: false });
            this.memoryValue.writeRange(dest, count, snapshot, { allowDevice: false });
            this.writeResult(instruction, count);
            return this.finish(this.nextPcOf(pc));
          }
          if (op === 30) {
            const dest = this.reg(instruction.A);
            const fillValue = Number(this.reg(instruction.B) & 0xffn);
            const count = this.reg(instruction.C);
            if (count === 0n) {
              this.writeResult(instruction, 0n);
              return this.finish(this.nextPcOf(pc));
            }
            this.rangeEnd(dest, count, "repeat destination");
            this.memoryValue.validateRange(dest, count, { write: true, allowDevice: false });
            this.memoryValue.fillRange(dest, count, fillValue, { allowDevice: false });
            this.writeResult(instruction, count);
            return this.finish(this.nextPcOf(pc));
          }
          if (op === 31) {
            const tableAddress = this.reg(instruction.A);
            const tripleCount = this.reg(instruction.B);
            if (tripleCount === 0n) {
              this.writeResult(instruction, 0n);
              return this.finish(this.nextPcOf(pc));
            }
            if (tripleCount > Zcp3U64Max / 24n) {
              throw new Zcp3ExecError(Zcp3Status.Overflow, "movev table size overflows u64");
            }
            const tableBytes = tripleCount * 24n;
            this.rangeEnd(tableAddress, tableBytes, "movev table");
            this.memoryValue.validateRange(tableAddress, tableBytes, { read: true, allowDevice: false });
            const table = this.memoryValue.readRange(tableAddress, tableBytes, { allowDevice: false });
            const countNum = this.safeNumber(tripleCount, "movev triple count");
            const entries: MovevEntry[] = [];
            let totalBytes = 0n;
            for (let index = 0; index < countNum; index += 1) {
              const offset = index * 24;
              const to = readU64Le(table, offset);
              const from = readU64Le(table, offset + 8);
              const bytes = readU64Le(table, offset + 16);
              totalBytes += bytes;
              if (totalBytes > Zcp3U64Max) {
                throw new Zcp3ExecError(Zcp3Status.Overflow, "movev total byte count overflows u64");
              }
              if (bytes > 0n) {
                this.rangeEnd(from, bytes, "movev source");
                this.rangeEnd(to, bytes, "movev destination");
                this.memoryValue.validateRange(from, bytes, { read: true, allowDevice: false });
                this.memoryValue.validateRange(to, bytes, { write: true, allowDevice: false });
              }
              entries.push({ to, from, bytes });
            }
            for (const entry of entries) {
              if (entry.bytes === 0n) continue;
              const snapshot = this.memoryValue.readRange(entry.from, entry.bytes, { allowDevice: false });
              this.memoryValue.writeRange(entry.to, entry.bytes, snapshot, { allowDevice: false });
            }
            this.writeResult(instruction, totalBytes);
            return this.finish(this.nextPcOf(pc));
          }
          if (op === 32) {
            const leftAddress = this.reg(instruction.A);
            const rightAddress = this.reg(instruction.B);
            const count = this.reg(instruction.C);
            if (count === 0n) {
              this.writeResult(instruction, 0n);
              return this.finish(this.nextPcOf(pc));
            }
            this.rangeEnd(leftAddress, count, "compare left");
            this.rangeEnd(rightAddress, count, "compare right");
            this.memoryValue.validateRange(leftAddress, count, { read: true, allowDevice: false });
            this.memoryValue.validateRange(rightAddress, count, { read: true, allowDevice: false });
            let order = this.memoryValue.compareRange(leftAddress, rightAddress, count);
            if (order === null) {
              const left = this.memoryValue.readRange(leftAddress, count, { allowDevice: false });
              const right = this.memoryValue.readRange(rightAddress, count, { allowDevice: false });
              order = compareOctets(left, right);
            }
            this.writeResult(instruction, BigInt.asUintN(64, BigInt(order)));
            return this.finish(this.nextPcOf(pc));
          }
          if (op === 33) {
            const address = this.reg(instruction.A);
            const count = this.reg(instruction.B);
            const needle = Number(this.reg(instruction.C) & 0xffn);
            const nth = instruction.I;
            if (count === 0n || nth > count) {
              if (count !== 0n) {
                this.rangeEnd(address, count, "locate input");
                this.memoryValue.validateRange(address, count, { read: true, allowDevice: false });
              }
              this.writeResult(instruction, Zcp3U64Max);
              return this.finish(this.nextPcOf(pc));
            }
            this.rangeEnd(address, count, "locate input");
            this.memoryValue.validateRange(address, count, { read: true, allowDevice: false });
            const input = this.memoryValue.readRange(address, count, { allowDevice: false });
            let hits = 0n;
            let found = -1;
            for (let index = 0; index < input.length; index += 1) {
              if ((input[index] ?? 0) === needle) {
                hits += 1n;
                if (hits === nth) {
                  found = index;
                  break;
                }
              }
            }
            this.writeResult(instruction, found < 0 ? Zcp3U64Max : BigInt(found));
            return this.finish(this.nextPcOf(pc));
          }
          if (op === 34) {
            const inputAddress = this.reg(instruction.A);
            const count = this.reg(instruction.B);
            const stateAddress = this.reg(instruction.C);
            if (count === 0n) {
              this.writeResult(instruction, 0n);
              return this.finish(this.nextPcOf(pc));
            }
            const inputEnd = this.rangeEnd(inputAddress, count, "scanv input");
            const stateEnd = this.rangeEnd(stateAddress, 96n, "scanv state");
            if (inputAddress < stateEnd && stateAddress < inputEnd) {
              throw new Zcp3ExecError(Zcp3Status.Invalid, "scanv state overlaps input bytes", stateAddress);
            }
            this.memoryValue.validateRange(inputAddress, count, { read: true, allowDevice: false });
            this.memoryValue.validateRange(stateAddress, 96n, {
              read: true,
              write: true,
              allowDevice: false,
            });
            const input = this.memoryValue.readRange(inputAddress, count, { allowDevice: false });
            const stateBytes = this.memoryValue.readRange(stateAddress, 96n, { allowDevice: false });
            const words = this.parseStateWords(stateBytes);
            if (words === null) {
              throw new Zcp3ExecError(Zcp3Status.Invalid, "scanv state is not 12 words");
            }
            const outcome = scanvBytes(input, words);
            if (!outcome.ok) {
              if (outcome.status === ScanvStatusOverflow) {
                throw new Zcp3ExecError(Zcp3Status.Overflow, "scanv counter overflow", stateAddress);
              }
              throw new Zcp3ExecError(Zcp3Status.Invalid, "scanv input or state is invalid", stateAddress);
            }
            const encoded = this.encodeFrameStateWords(outcome.state);
            this.memoryValue.writeRange(stateAddress, 96n, encoded, { allowDevice: false });
            this.writeResult(instruction, count);
            return this.finish(this.nextPcOf(pc));
          }
          if (op === 35) {
            const inputAddress = this.reg(instruction.A);
            const inputBytes = this.reg(instruction.B);
            const recordAddress = this.reg(instruction.C);
            if (inputBytes === 0n) {
              this.writeResult(instruction, 0n);
              return this.finish(this.nextPcOf(pc));
            }
            this.rangeEnd(recordAddress, 24n, "transcode record");
            this.memoryValue.validateRange(recordAddress, 24n, { read: true, allowDevice: false });
            const record = this.memoryValue.readRange(recordAddress, 24n, { allowDevice: false });
            const target = readU64Le(record, 0);
            const capacity = readU64Le(record, 8);
            const direction = readU64Le(record, 16);
            if (direction !== 0n && direction !== 1n) {
              throw new Zcp3ExecError(Zcp3Status.Invalid, `transcode direction ${direction.toString()} is not 0 or 1`, recordAddress);
            }
            this.rangeEnd(inputAddress, inputBytes, "transcode input");
            this.memoryValue.validateRange(inputAddress, inputBytes, { read: true, allowDevice: false });
            const input = this.memoryValue.readRange(inputAddress, inputBytes, { allowDevice: false });
            let output: Uint8Array;
            if (direction === 0n) {
              const scalars = strictUtf8Scalars(input);
              if (scalars === null) {
                throw new Zcp3ExecError(Zcp3Status.Invalid, "transcode input is not valid UTF-8", inputAddress);
              }
              const needed = scalars.length * 4;
              if (capacity < BigInt(needed)) {
                throw new Zcp3ExecError(
                  Zcp3Status.Small,
                  `transcode capacity ${capacity.toString()} is below required ${needed.toString()} bytes`,
                  target,
                );
              }
              output = new Uint8Array(needed);
              const view = new DataView(output.buffer, output.byteOffset, output.byteLength);
              for (let index = 0; index < scalars.length; index += 1) {
                view.setUint32(index * 4, scalars[index] ?? 0, true);
              }
            } else {
              if (input.length % 4 !== 0) {
                throw new Zcp3ExecError(Zcp3Status.Invalid, "transcode u32 input length is not a multiple of 4", inputAddress);
              }
              const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
              const encoded: number[] = [];
              for (let offset = 0; offset < input.length; offset += 4) {
                const scalar = view.getUint32(offset, true);
                if (scalar > 0x10ffff || (scalar >= 0xd800 && scalar <= 0xdfff)) {
                  throw new Zcp3ExecError(Zcp3Status.Invalid, `transcode scalar 0x${scalar.toString(16)} is not valid`, inputAddress);
                }
                encodeUtf8Scalar(scalar, encoded);
              }
              if (capacity < BigInt(encoded.length)) {
                throw new Zcp3ExecError(
                  Zcp3Status.Small,
                  `transcode capacity ${capacity.toString()} is below required ${encoded.length.toString()} bytes`,
                  target,
                );
              }
              output = Uint8Array.from(encoded);
            }
            const outputLength = BigInt(output.length);
            const targetEnd = this.rangeEnd(target, outputLength, "transcode target");
            const inputEnd = inputAddress + inputBytes;
            if (target < inputEnd && inputAddress < targetEnd) {
              throw new Zcp3ExecError(Zcp3Status.Invalid, "transcode target overlaps input; in-place overwrite forbidden", target);
            }
            this.memoryValue.validateRange(target, outputLength, { write: true, allowDevice: false });
            this.memoryValue.writeRange(target, outputLength, output, { allowDevice: false });
            this.writeResult(instruction, outputLength);
            return this.finish(this.nextPcOf(pc));
          }
          if (op === 36) {
            const binding = this.reg(instruction.A);
            const envelopesAddress = this.reg(instruction.B);
            const count = this.reg(instruction.C);
            if (count === 0n || count > this.vectorsLimit) {
              throw new Zcp3ExecError(
                Zcp3Status.Invalid,
                `submit count ${count.toString()} is outside 1..${this.vectorsLimit.toString()}`,
                envelopesAddress,
              );
            }
            if ((envelopesAddress & 7n) !== 0n) {
              throw new Zcp3ExecError(Zcp3Status.Fault, "submit envelope array is not 8-byte aligned", envelopesAddress);
            }
            if (count > Zcp3U64Max / 96n) {
              throw new Zcp3ExecError(Zcp3Status.Overflow, "submit envelope array size overflows u64");
            }
            const tableBytes = count * 96n;
            this.rangeEnd(envelopesAddress, tableBytes, "submit envelopes");
            this.memoryValue.validateRange(envelopesAddress, tableBytes, { read: true, allowDevice: false });
            const table = this.memoryValue.readRange(envelopesAddress, tableBytes, { allowDevice: false });
            const countNum = this.safeNumber(count, "submit count");
            const envelopes: Uint8Array[] = [];
            for (let index = 0; index < countNum; index += 1) {
              envelopes.push(table.slice(index * 96, index * 96 + 96));
            }
            const queue = this.platformValue?.queue;
            if (queue === undefined) {
              throw new Zcp3ExecError(Zcp3Status.Unsupported, "submit requires a bound queue platform", binding);
            }
            const accepted = queue.submit(binding, envelopes, this);
            let acceptedBig: bigint;
            if (typeof accepted === "number") {
              if (!Number.isInteger(accepted)) {
                throw new Zcp3ExecError(Zcp3Status.Invalid, "submit platform returned a non-integer count");
              }
              acceptedBig = BigInt(accepted);
            } else {
              acceptedBig = accepted;
            }
            if (acceptedBig < 0n || acceptedBig > count) {
              throw new Zcp3ExecError(Zcp3Status.Invalid, "submit platform count is outside 0..C");
            }
            this.writeResult(instruction, acceptedBig);
            return this.finish(this.nextPcOf(pc));
          }
          if (op === 37) {
            const binding = this.reg(instruction.A);
            const queue = this.reg(instruction.B);
            const outputAddress = this.reg(instruction.C);
            const capacity = instruction.I;
            if (capacity === 0n || capacity > this.vectorsLimit) {
              throw new Zcp3ExecError(
                Zcp3Status.Invalid,
                `complete capacity ${capacity.toString()} is outside 1..${this.vectorsLimit.toString()}`,
                outputAddress,
              );
            }
            if ((outputAddress & 7n) !== 0n) {
              throw new Zcp3ExecError(Zcp3Status.Fault, "complete output array is not 8-byte aligned", outputAddress);
            }
            if (capacity > Zcp3U64Max / 64n) {
              throw new Zcp3ExecError(Zcp3Status.Overflow, "complete output array size overflows u64");
            }
            const outputBytes = capacity * 64n;
            this.rangeEnd(outputAddress, outputBytes, "complete output");
            this.memoryValue.validateRange(outputAddress, outputBytes, { write: true, allowDevice: false });
            const queuePlatform = this.platformValue?.queue;
            if (queuePlatform === undefined) {
              throw new Zcp3ExecError(Zcp3Status.Unsupported, "complete requires a bound queue platform", binding);
            }
            const capacityNum = this.safeNumber(capacity, "complete capacity");
            const entries = queuePlatform.complete(binding, queue, capacityNum, this);
            if (entries.length > capacityNum) {
              throw new Zcp3ExecError(Zcp3Status.Invalid, "complete platform returned more entries than capacity");
            }
            for (const entry of entries) {
              if (!(entry instanceof Uint8Array) || entry.length !== 64) {
                throw new Zcp3ExecError(Zcp3Status.Invalid, "complete platform entry must be 64-byte CQ");
              }
            }
            const written = new Uint8Array(entries.length * 64);
            for (let index = 0; index < entries.length; index += 1) {
              const entry = entries[index];
              if (entry !== undefined) {
                written.set(entry, index * 64);
              }
            }
            if (written.length > 0) {
              this.memoryValue.writeRange(outputAddress, BigInt(written.length), written, { allowDevice: false });
            }
            this.writeResult(instruction, BigInt(entries.length));
            return this.finish(this.nextPcOf(pc));
          }
          if (op === 38) {
            const tableAddress = this.reg(instruction.A);
            const itemCount = this.reg(instruction.B);
            const deadline = this.reg(instruction.C);
            if (itemCount === 0n || itemCount > this.vectorsLimit) {
              throw new Zcp3ExecError(
                Zcp3Status.Invalid,
                `waitany item count ${itemCount.toString()} is outside 1..${this.vectorsLimit.toString()}`,
                tableAddress,
              );
            }
            if ((tableAddress & 7n) !== 0n) {
              throw new Zcp3ExecError(Zcp3Status.Fault, "waitany table is not 8-byte aligned", tableAddress);
            }
            this.rangeEnd(tableAddress, itemCount * 16n, "waitany table");
            this.memoryValue.validateRange(tableAddress, itemCount * 16n, { read: true, allowDevice: false });
            const table = this.memoryValue.readRange(tableAddress, itemCount * 16n, { allowDevice: false });
            const countNum = this.safeNumber(itemCount, "waitany item count");
            const items: Zcp3QueueItem[] = [];
            for (let index = 0; index < countNum; index += 1) {
              items.push({
                binding: readU64Le(table, index * 16),
                queue: readU64Le(table, index * 16 + 8),
              });
            }
            const queuePlatform = this.platformValue?.queue;
            if (queuePlatform === undefined) {
              throw new Zcp3ExecError(Zcp3Status.Unsupported, "waitany requires a bound queue platform", tableAddress);
            }
            const ready = queuePlatform.waitAny(items, deadline, this);
            if (ready === null) {
              this.writeResult(instruction, Zcp3U64Max);
              return this.finish(this.nextPcOf(pc));
            }
            let readyBig: bigint;
            if (typeof ready === "number") {
              if (!Number.isInteger(ready)) {
                throw new Zcp3ExecError(Zcp3Status.Invalid, "waitany platform returned a non-integer index");
              }
              readyBig = BigInt(ready);
            } else {
              readyBig = ready;
            }
            if (readyBig < 0n) {
              this.writeResult(instruction, Zcp3U64Max);
              return this.finish(this.nextPcOf(pc));
            }
            if (readyBig >= itemCount) {
              throw new Zcp3ExecError(Zcp3Status.Invalid, "waitany platform index is outside item table");
            }
            this.writeResult(instruction, readyBig);
            return this.finish(this.nextPcOf(pc));
          }
          if (op === 39) {
            if (this.modeValue !== 1) {
              throw new Zcp3ExecError(Zcp3Status.Denied, "trapret is supervisor-only");
            }
            if (this.trapDepthValue <= 0 || this.trapStackTopValue === 0n) {
              throw new Zcp3ExecError(Zcp3Status.Denied, "trapret has no active trap frame");
            }
            const frameAddress = this.reg(instruction.A);
            if (frameAddress !== this.trapStackTopValue) {
              throw new Zcp3ExecError(
                Zcp3Status.Invalid,
                "trapret frame pointer does not match the active trap stack top",
                frameAddress,
              );
            }
            this.memoryValue.validateRange(frameAddress, BigInt(Zcp3TrapFrameBytes), {
              read: true,
              allowDevice: false,
            });
            const frame = this.memoryValue.readRange(frameAddress, BigInt(Zcp3TrapFrameBytes), { allowDevice: false });
            const frameMode = readU64Le(frame, 65 * 8);
            const frameSpace = readU64Le(frame, 66 * 8);
            const frameEpoch = readU64Le(frame, 67 * 8);
            const frameResume = readU64Le(frame, 70 * 8);
            const frameContinuation = readU64Le(frame, 71 * 8);
            const frameContext = readU64Le(frame, 72 * 8);
            const frameStackTop = readU64Le(frame, 73 * 8);
            if (frameMode !== 0n && frameMode !== 1n) {
              throw new Zcp3ExecError(Zcp3Status.Invalid, "trapret frame mode must be 0 or 1", frameAddress);
            }
            if (frameContext !== this.contextValue || frameSpace !== this.spaceValue || frameEpoch !== this.epochValue) {
              throw new Zcp3ExecError(Zcp3Status.Stale, "trapret frame context/space/epoch does not match current context", frameAddress);
            }
            if (frameContinuation !== 0n) {
              throw new Zcp3ExecError(Zcp3Status.Unsupported, "trapret continuation is not supported by this host", frameAddress);
            }
            if ((frameResume & BigInt(Zcp3InstructionBytes - 1)) !== 0n) {
              throw new Zcp3ExecError(Zcp3Status.Fault, "trapret resumePC is not 16-byte aligned", frameResume);
            }
            this.validateBranchTarget(frameResume, "trapret");
            const nextStackTop = frameAddress + BigInt(Zcp3TrapFrameBytes);
            if (nextStackTop > Zcp3U64Max) {
              throw new Zcp3ExecError(Zcp3Status.Overflow, "trapret stack pop overflows u64", frameAddress);
            }
            for (let index = 0; index < Zcp3RegisterCount; index += 1) {
              this.registersValue[index] = readU64Le(frame, index * 8);
            }
            this.modeValue = frameMode === 1n ? 1 : 0;
            this.spaceValue = frameSpace;
            this.epochValue = frameEpoch;
            this.contextValue = frameContext;
            this.stackTopValue = frameStackTop;
            this.continuationValue = 0n;
            this.pcValue = frameResume;
            this.syncPcNumber();
            this.trapStackTopValue = nextStackTop;
            this.trapDepthValue -= 1;
            this.retiredValue += 1;
            return ExecContinue;
          }
          if (op === 40) {
            return this.finishStop(this.nextPcOf(pc), true);
          }
          if (op >= 41 && op <= 47) {
            const left = this.reg(instruction.A);
            const right = this.reg(instruction.B);
            let result: bigint;
            if (op === 41) {
              result = this.bitsFromFloat(this.floatFromBits(left) + this.floatFromBits(right));
            } else if (op === 42) {
              result = this.bitsFromFloat(this.floatFromBits(left) - this.floatFromBits(right));
            } else if (op === 43) {
              result = this.bitsFromFloat(this.floatFromBits(left) * this.floatFromBits(right));
            } else if (op === 44) {
              result = this.bitsFromFloat(this.floatFromBits(left) / this.floatFromBits(right));
            } else if (op === 45) {
              const a = this.floatFromBits(left);
              const b = this.floatFromBits(right);
              result = Number.isNaN(a) || Number.isNaN(b) ? 0n : (a < b ? 1n : 0n);
            } else if (op === 46) {
              result = this.bitsFromFloat(Number(BigInt.asIntN(64, left)));
            } else {
              const value = this.floatFromBits(left);
              if (!Number.isFinite(value)) {
                throw new Zcp3ExecError(Zcp3Status.Invalid, "ftoi requires a finite binary64 value");
              }
              const truncated = Math.trunc(value);
              if (truncated < -9223372036854775808 || truncated >= 9223372036854775808) {
                throw new Zcp3ExecError(Zcp3Status.Overflow, "ftoi value is outside signed 64-bit range");
              }
              result = BigInt.asUintN(64, BigInt(truncated));
            }
            this.writeResult(instruction, result);
            return this.finish(this.nextPcOf(pc));
          }
          if (op === 54) {
            const subop = instruction.I;
            if (subop > 12n) {
              throw new Zcp3ExecError(Zcp3Status.Invalid, `f32op sub-operation ${subop.toString()} is outside 0..12`);
            }
            const left = this.reg(instruction.A) & 0xffffffffn;
            const right = this.reg(instruction.B) & 0xffffffffn;
            let result: bigint;
            if (subop === 0n) result = FloatOps.f32Add(left, right);
            else if (subop === 1n) result = FloatOps.f32Sub(left, right);
            else if (subop === 2n) result = FloatOps.f32Mul(left, right);
            else if (subop === 3n) result = FloatOps.f32Div(left, right);
            else if (subop === 4n) result = FloatOps.f32Eq(left, right) ? 1n : 0n;
            else if (subop === 5n) result = FloatOps.f32Lt(left, right) ? 1n : 0n;
            else if (subop === 6n) result = FloatOps.f32Le(left, right) ? 1n : 0n;
            else if (subop === 7n) {
              result = FloatOps.f32FromSigned64(BigInt.asIntN(64, this.reg(instruction.A)));
            } else if (subop === 8n) {
              result = FloatOps.f32FromUnsigned64(BigInt.asUintN(64, this.reg(instruction.A)));
            } else if (subop === 9n) {
              const converted = FloatOps.f32ToSigned64(left);
              if (!converted.ok) {
                const status = converted.reason === "overflow" ? Zcp3Status.Overflow : Zcp3Status.Invalid;
                throw new Zcp3ExecError(status, `f32op ftoi32s failed: ${converted.reason ?? "invalid"}`);
              }
              result = BigInt.asUintN(64, converted.value);
            } else if (subop === 10n) {
              const converted = FloatOps.f32ToUnsigned64(left);
              if (!converted.ok) {
                const status = converted.reason === "overflow" ? Zcp3Status.Overflow : Zcp3Status.Invalid;
                throw new Zcp3ExecError(status, `f32op ftoi32u failed: ${converted.reason ?? "invalid"}`);
              }
              result = BigInt.asUintN(64, converted.value);
            } else if (subop === 11n) {
              result = FloatOps.f64ToF32(this.reg(instruction.A));
            } else {
              result = FloatOps.f32ToF64(left);
            }
            this.writeResult(instruction, BigInt.asUintN(64, result));
            return this.finish(this.nextPcOf(pc));
          }
          if (op === 55) {
            const subop = instruction.I;
            if (subop > 14n) {
              throw new Zcp3ExecError(Zcp3Status.Invalid, `f128op sub-operation ${subop.toString()} is outside 0..14`);
            }
            const regs = this.registersValue;
            const mask64 = 0xffffffffffffffffn;
            const readPair = (base: number, role: string): bigint => {
              if (!Number.isInteger(base) || base < 0 || base > 62) {
                throw new Zcp3ExecError(
                  Zcp3Status.Invalid,
                  `f128op ${role} register pair base r${base.toString()} is outside r0..r62`,
                );
              }
              const low = regs[base] ?? 0n;
              const high = regs[base + 1] ?? 0n;
              return (high << 64n) | low;
            };
            const writePair = (base: number, value: bigint): void => {
              if (!Number.isInteger(base) || base < 0 || base > 62) {
                throw new Zcp3ExecError(
                  Zcp3Status.Invalid,
                  `f128op D register pair base r${base.toString()} is outside r0..r62`,
                );
              }
              const bits = BigInt.asUintN(128, value);
              regs[base] = bits & mask64;
              regs[base + 1] = (bits >> 64n) & mask64;
            };
            let result = 0n;
            if (subop <= 3n || (subop >= 4n && subop <= 6n)) {
              const left = readPair(instruction.A, "A");
              let right = 0n;
              if (subop <= 3n) {
                right = readPair(instruction.B, "B");
                if (subop === 0n) result = FloatOps.f128Add(left, right);
                else if (subop === 1n) result = FloatOps.f128Sub(left, right);
                else if (subop === 2n) result = FloatOps.f128Mul(left, right);
                else result = FloatOps.f128Div(left, right);
              } else {
                right = readPair(instruction.B, "B");
                if (subop === 4n) result = FloatOps.f128Eq(left, right) ? 1n : 0n;
                else if (subop === 5n) result = FloatOps.f128Lt(left, right) ? 1n : 0n;
                else result = FloatOps.f128Le(left, right) ? 1n : 0n;
              }
            } else {
              const source = readPair(instruction.A, "A");
              if (subop === 7n) {
                result = FloatOps.f128FromSigned64(BigInt.asIntN(64, source & mask64));
              } else if (subop === 8n) {
                result = FloatOps.f128FromUnsigned64(source & mask64);
              } else if (subop === 9n) {
                const converted = FloatOps.f128ToSigned64(source);
                if (!converted.ok) {
                  const status = converted.reason === "overflow" ? Zcp3Status.Overflow : Zcp3Status.Invalid;
                  throw new Zcp3ExecError(status, `f128op ftoi128s failed: ${converted.reason ?? "invalid"}`);
                }
                result = BigInt.asUintN(64, converted.value);
              } else if (subop === 10n) {
                const converted = FloatOps.f128ToUnsigned64(source);
                if (!converted.ok) {
                  const status = converted.reason === "overflow" ? Zcp3Status.Overflow : Zcp3Status.Invalid;
                  throw new Zcp3ExecError(status, `f128op ftoi128u failed: ${converted.reason ?? "invalid"}`);
                }
                result = BigInt.asUintN(64, converted.value);
              } else if (subop === 11n) {
                result = FloatOps.f64ToF128(source & mask64);
              } else if (subop === 12n) {
                result = FloatOps.f128ToF64(source);
              } else if (subop === 13n) {
                result = FloatOps.f32ToF128(source & 0xffffffffn);
              } else {
                result = FloatOps.f128ToF32(source);
              }
            }
            writePair(instruction.D, result);
            return this.finish(this.nextPcOf(pc));
          }
          if (op === 48) {
            const dest = this.reg(instruction.A);
            const patternAddress = this.reg(instruction.B);
            const count = this.reg(instruction.C);
            const patternLength = instruction.I;
            if (count === 0n) {
              this.writeResult(instruction, 0n);
              return this.finish(this.nextPcOf(pc));
            }
            this.rangeEnd(patternAddress, patternLength, "spread pattern");
            this.rangeEnd(dest, count, "spread destination");
            this.memoryValue.validateRange(patternAddress, patternLength, { read: true, allowDevice: false });
            this.memoryValue.validateRange(dest, count, { write: true, allowDevice: false });
            const pattern = this.memoryValue.readRange(patternAddress, patternLength, { allowDevice: false });
            const countNum = this.safeNumber(count, "spread count");
            if (pattern.length === 0) {
              throw new Zcp3ExecError(Zcp3Status.Invalid, "spread pattern length must be positive", patternAddress);
            }
            const out = new Uint8Array(countNum);
            for (let index = 0; index < countNum; index += 1) {
              out[index] = pattern[index % pattern.length] ?? 0;
            }
            this.memoryValue.writeRange(dest, count, out, { allowDevice: false });
            this.writeResult(instruction, count);
            return this.finish(this.nextPcOf(pc));
          }
          if (op === 49) {
            const address = this.reg(instruction.A);
            const count = this.reg(instruction.B);
            const needle = Number(this.reg(instruction.C) & 0xffn);
            if (count === 0n) {
              this.writeResult(instruction, 0n);
              return this.finish(this.nextPcOf(pc));
            }
            this.rangeEnd(address, count, "span input");
            this.memoryValue.validateRange(address, count, { read: true, allowDevice: false });
            const input = this.memoryValue.readRange(address, count, { allowDevice: false });
            let matched = 0;
            while (matched < input.length && (input[matched] ?? 0) === needle) {
              matched += 1;
            }
            this.writeResult(instruction, BigInt(matched));
            return this.finish(this.nextPcOf(pc));
          }
          if (op === 50) {
            const inputAddress = this.reg(instruction.A);
            const count = this.reg(instruction.B);
            const stateAddress = this.reg(instruction.C);
            const nextPc = this.nextPcOf(pc);
            if (count === 0n) {
              this.writeResult(instruction, 0n);
              return this.finish(nextPc);
            }
            const inputEnd = this.rangeEnd(inputAddress, count, "scan input");
            const stateEnd = this.rangeEnd(stateAddress, 96n, "scan state");
            if (inputAddress < stateEnd && stateAddress < inputEnd) {
              throw new Zcp3ExecError(Zcp3Status.Invalid, "scan state overlaps input bytes", stateAddress);
            }
            this.memoryValue.validateRange(inputAddress, count, { read: true, allowDevice: false });
            this.memoryValue.validateRange(stateAddress, 96n, {
              read: true,
              write: true,
              allowDevice: false,
            });
            const input = this.memoryValue.readRange(inputAddress, count, { allowDevice: false });
            const stateBytes = this.memoryValue.readRange(stateAddress, 96n, { allowDevice: false });
            const words = this.parseStateWords(stateBytes);
            if (words === null || !this.validateScanState(words)) {
              throw new Zcp3ExecError(Zcp3Status.Invalid, "scan state is invalid", stateAddress);
            }
            const selector = instruction.I;
            if (selector === 0n) {
              let lines = words[0] ?? 0n;
              for (const octet of input) {
                if (octet === 10) {
                  lines += 1n;
                  if (lines > MaxSafeBigInt) throw new Zcp3ExecError(Zcp3Status.Overflow, "scan lines counter overflow");
                }
              }
              words[0] = lines;
            } else if (selector === 1n) {
              let wordsCount = words[1] ?? 0n;
              let inWord = words[6] ?? 0n;
              for (const octet of input) {
                if (!isWhitespace(octet)) {
                  if (inWord === 0n) {
                    wordsCount += 1n;
                    if (wordsCount > MaxSafeBigInt) throw new Zcp3ExecError(Zcp3Status.Overflow, "scan words counter overflow");
                    inWord = 1n;
                  }
                } else {
                  inWord = 0n;
                }
              }
              words[1] = wordsCount;
              words[6] = inWord;
            } else if (selector === 2n) {
              let longest = words[2] ?? 0n;
              let column = words[7] ?? 0n;
              for (const octet of input) {
                if (octet === 10) {
                  column = 0n;
                } else {
                  column += 1n;
                  if (column > MaxSafeBigInt) throw new Zcp3ExecError(Zcp3Status.Overflow, "scan column counter overflow");
                  if (column > longest) longest = column;
                }
              }
              words[2] = longest;
              words[7] = column;
            } else if (selector === 3n) {
              const probe: bigint[] = [
                0n, 0n, 0n, words[3] ?? 0n, 0n, 0n, 0n, 0n,
                words[8] ?? 0n, words[9] ?? 0n, words[10] ?? 0n, words[11] ?? 0n,
              ];
              const outcome = scanvBytes(input, probe);
              if (!outcome.ok) {
                if (outcome.status === ScanvStatusOverflow) {
                  throw new Zcp3ExecError(Zcp3Status.Overflow, "scan scalars counter overflow");
                }
                throw new Zcp3ExecError(Zcp3Status.Invalid, "scan scalars input is not valid UTF-8");
              }
              words[3] = outcome.state[3] ?? 0n;
              words[8] = outcome.state[8] ?? 0n;
              words[9] = outcome.state[9] ?? 0n;
              words[10] = outcome.state[10] ?? 0n;
            } else if (selector === 4n) {
              let other = words[4] ?? 0n;
              for (const octet of input) {
                if (octet < 32 || octet > 126) {
                  other += 1n;
                  if (other > MaxSafeBigInt) throw new Zcp3ExecError(Zcp3Status.Overflow, "scan other counter overflow");
                }
              }
              words[4] = other;
            } else if (selector === 5n) {
              const needle = Number(words[11] ?? 0n);
              let hits = words[5] ?? 0n;
              for (const octet of input) {
                if (octet === needle) {
                  hits += 1n;
                  if (hits > MaxSafeBigInt) throw new Zcp3ExecError(Zcp3Status.Overflow, "scan hits counter overflow");
                }
              }
              words[5] = hits;
            } else {
              throw new Zcp3ExecError(Zcp3Status.Invalid, `scan selector ${selector.toString()} is outside 0..5`);
            }
            if (!this.validateScanState(words)) {
              throw new Zcp3ExecError(Zcp3Status.Invalid, "scan state word is invalid", stateAddress);
            }
            const encoded = this.encodeFrameStateWords(words);
            this.memoryValue.writeRange(stateAddress, 96n, encoded, { allowDevice: false });
            this.writeResult(instruction, count);
            return this.finish(nextPc);
          }
          if (op === 51) {
            const descriptorA = this.reg(instruction.A);
            const descriptorB = this.reg(instruction.B);
            const descriptorC = this.reg(instruction.C);
            const selector = instruction.I;
            this.rangeEnd(descriptorA, 16n, "vector descriptor A");
            this.rangeEnd(descriptorB, 16n, "vector descriptor B");
            this.rangeEnd(descriptorC, 16n, "vector descriptor C");
            this.memoryValue.validateRange(descriptorA, 16n, { read: true, allowDevice: false });
            this.memoryValue.validateRange(descriptorB, 16n, { read: true, allowDevice: false });
            this.memoryValue.validateRange(descriptorC, 16n, { read: true, allowDevice: false });
            const bytesA = this.memoryValue.readRange(descriptorA, 16n, { allowDevice: false });
            const bytesB = this.memoryValue.readRange(descriptorB, 16n, { allowDevice: false });
            const bytesC = this.memoryValue.readRange(descriptorC, 16n, { allowDevice: false });
            const baseA = readU64Le(bytesA, 0);
            const countA = readU64Le(bytesA, 8);
            const baseB = readU64Le(bytesB, 0);
            const countB = readU64Le(bytesB, 8);
            const baseC = readU64Le(bytesC, 0);
            const countC = readU64Le(bytesC, 8);
            if (countA !== countB || countA !== countC) {
              throw new Zcp3ExecError(Zcp3Status.Invalid, "vector descriptor counts differ");
            }
            if (countA === 0n) {
              this.writeResult(instruction, 0n);
              return this.finish(this.nextPcOf(pc));
            }
            if (countA > Zcp3U64Max / 4n) {
              throw new Zcp3ExecError(Zcp3Status.Overflow, "vector array size overflows u64");
            }
            const arrayBytes = countA * 4n;
            if (arrayBytes > this.blockBytesLimit) {
              throw new Zcp3ExecError(
                Zcp3Status.Overflow,
                `vector array bytes ${arrayBytes.toString()} exceed blockBytes ${this.blockBytesLimit.toString()}`,
              );
            }
            const endA = this.rangeEnd(baseA, arrayBytes, "vector source A");
            const endB = this.rangeEnd(baseB, arrayBytes, "vector source B");
            const endC = this.rangeEnd(baseC, arrayBytes, "vector target C");
            const overlapA = baseC < endA && baseA < endC;
            const overlapB = baseC < endB && baseB < endC;
            if ((overlapA && baseC !== baseA) || (overlapB && baseC !== baseB)) {
              throw new Zcp3ExecError(
                Zcp3Status.Invalid,
                "vector target partially overlaps a source; must be same address or disjoint",
                baseC,
              );
            }
            this.memoryValue.validateRange(baseA, arrayBytes, { read: true, allowDevice: false });
            this.memoryValue.validateRange(baseB, arrayBytes, { read: true, allowDevice: false });
            this.memoryValue.validateRange(baseC, arrayBytes, { write: true, allowDevice: false });
            const inputA = this.memoryValue.readRange(baseA, arrayBytes, { allowDevice: false });
            const inputB = this.memoryValue.readRange(baseB, arrayBytes, { allowDevice: false });
            const elementCount = this.safeNumber(countA, "vector element count");
            const output = new Uint8Array(inputA.length);
            const viewA = new DataView(inputA.buffer, inputA.byteOffset, inputA.byteLength);
            const viewB = new DataView(inputB.buffer, inputB.byteOffset, inputB.byteLength);
            const viewOut = new DataView(output.buffer, output.byteOffset, output.byteLength);
            for (let index = 0; index < elementCount; index += 1) {
              const a = viewA.getUint32(index * 4, true);
              const b = viewB.getUint32(index * 4, true);
              let result: number;
              if (selector === 0n) result = (a + b) >>> 0;
              else if (selector === 1n) result = (a - b) >>> 0;
              else if (selector === 2n) result = Math.imul(a, b) >>> 0;
              else if (selector === 3n) result = (a ^ b) >>> 0;
              else {
                throw new Zcp3ExecError(Zcp3Status.Invalid, `vector selector ${selector.toString()} is outside 0..3`);
              }
              viewOut.setUint32(index * 4, result, true);
            }
            this.memoryValue.writeRange(baseC, arrayBytes, output, { allowDevice: false });
            this.writeResult(instruction, countA);
            return this.finish(this.nextPcOf(pc));
          }
          if (op === 52) {
            if (this.modeValue !== 1) {
              throw new Zcp3ExecError(Zcp3Status.Denied, "trapset is supervisor-only");
            }
            const entry = this.reg(instruction.A);
            const stackTop = this.reg(instruction.B);
            if (entry === 0n) {
              throw new Zcp3ExecError(Zcp3Status.Invalid, "trapset entry must be nonzero");
            }
            if ((entry & BigInt(Zcp3InstructionBytes - 1)) !== 0n) {
              throw new Zcp3ExecError(Zcp3Status.Fault, "trapset entry is not 16-byte aligned", entry);
            }
            if ((stackTop & BigInt(Zcp3InstructionBytes - 1)) !== 0n) {
              throw new Zcp3ExecError(Zcp3Status.Fault, "trapset stack top is not 16-byte aligned", stackTop);
            }
            if (stackTop < BigInt(Zcp3TrapFrameBytes)) {
              throw new Zcp3ExecError(Zcp3Status.Invalid, "trapset stack top is too small for a trap frame", stackTop);
            }
            this.validateBranchTarget(entry, "trapset");
            this.trapEntryValue = entry;
            this.trapStackTopValue = stackTop;
            return this.finish(this.nextPcOf(pc));
          }
          if (op === 53) {
            const address = this.reg(instruction.A);
            const count = this.reg(instruction.B);
            const seed = this.reg(instruction.C);
            if (count > Zcp3Sum16BlockLimit) {
              this.writeResult(instruction, BigInt.asUintN(64, -22n));
              return this.finish(this.nextPcOf(pc));
            }
            let folded = fold16(seed);
            if (count === 0n) {
              this.writeResult(instruction, BigInt(folded));
              return this.finish(this.nextPcOf(pc));
            }
            this.rangeEnd(address, count, "sum16 input");
            this.memoryValue.validateRange(address, count, { read: true, allowDevice: false });
            /* 1 MiB is even; only the final chunk can be odd so 16-bit words
               never straddle a chunk boundary. */
            let processed = 0n;
            let remaining = count;
            while (remaining > 0n) {
              const take = remaining < 1048576n ? remaining : 1048576n;
              const chunk = this.memoryValue.readRange(address + processed, take, { allowDevice: false });
              folded = sum16Octets(chunk, BigInt(folded));
              processed += take;
              remaining -= take;
            }
            this.writeResult(instruction, BigInt(folded));
            return this.finish(this.nextPcOf(pc));
          }
          throw new Zcp3ExecError(Zcp3Status.Unsupported, `unhandled opcode ${op.toString()}`);
        }

        get pendingPlatformCall(): Zcp3PlatformCall | null { return this.platformPending; }

        completePlatformCall(call: Zcp3PlatformCall, result: number | bigint | Zcp3ExecError): void {
          if (call !== this.platformPending || this.platformCompletion !== null || call.pc !== this.pcValue
            || this.platformSubmitting || !this.inSupervisorMode()) {
            throw new Zcp3ExecError(Zcp3Status.Stale, "stale platform completion");
          }
          this.platformCompletion = result;
        }

        private executePlatform(ins: Zcp3Instruction, pc: bigint): ExecResult {
          if (!this.inSupervisorMode()) throw new Zcp3ExecError(Zcp3Status.Denied, "platform requires supervisor mode");
          const next = this.nextPcOf(pc);
          let result: bigint | number | Zcp3ExecError | null;
          if (this.platformPending !== null) {
            if (this.platformPending.pc !== pc) throw new Zcp3ExecError(Zcp3Status.Stale, "platform instruction changed");
            result = this.platformCompletion;
            if (result === null) return ExecServiceWait;
            this.platformPending = null;
            this.platformCompletion = null;
            if (result instanceof Zcp3ExecError) throw result;
          } else {
            const address = this.reg(ins.A);
            const count = this.reg(ins.B);
            if (count > 128n || (count === 0n) !== (address === 0n) || (address & 7n) !== 0n) {
              throw new Zcp3ExecError(Zcp3Status.Invalid, "invalid platform argument table", address);
            }
            const group = ins.I >> 16n;
            const operation = ins.I & 0xffffn;
            const expected = platformArity[Number(group)]?.[Number(operation)];
            if (expected === undefined) throw new Zcp3ExecError(Zcp3Status.Unsupported, "unregistered platform selector", address);
            if (Number(count) !== expected) throw new Zcp3ExecError(Zcp3Status.Invalid, "platform argument count mismatch", address);
            const args: bigint[] = [];
            if (count !== 0n) {
              const size = count * 8n;
              if (address > Zcp3U64Limit - size) throw new Zcp3ExecError(Zcp3Status.Invalid, "platform table wraps u64", address);
              try {
                this.memoryValue.validateRange(address, size, { read: true, ramOnly: true });
                const bytes = this.memoryValue.readRange(address, size);
                for (let i = 0; i < bytes.length; i += 8) args.push(readU64Le(bytes, i));
              } catch (error: unknown) {
                if (!(error instanceof Zcp3MemoryAccessError)) throw error;
                throw new Zcp3ExecError(Zcp3Status.Fault, "platform table requires readable RAM", error.address);
              }
            }
            const hook = this.platformValue?.platformCall;
            if (hook === undefined) throw new Zcp3ExecError(Zcp3Status.Unsupported, "platform handler unavailable", address);
            this.platformSubmitting = true;
            try {
              result = hook(group, operation, Object.freeze(args), this, address);
            } finally {
              this.platformSubmitting = false;
            }
            if (result === null) {
              this.platformPending = Object.freeze({ group, operation, args, address, pc });
              return ExecServiceWait;
            }
          }
          if (typeof result !== "bigint" && !Number.isSafeInteger(result)) {
            throw new Zcp3ExecError(Zcp3Status.Invalid, "platform result must be an integer");
          }
          this.writeResult(ins, BigInt.asUintN(64, BigInt(result)));
          return this.finish(next);
        }

        private decodeInstructionAt(pc: bigint): Zcp3Instruction {
          const bytes = this.memoryValue.fetchInstruction(pc);
          // Privilege takes priority even over malformed operand fields. Never
          // cache an instruction on this path; trapret may change the mode.
          if (bytes[0] === 56 && bytes[1] === 0 && !this.inSupervisorMode()) {
            throw this.runtimeFault(Zcp3Status.Denied, "platform requires supervisor mode", pc, null, pc, "opcode");
          }
          const location: Zcp3DecodeLocation = {
            pc,
            instructionIndex: this.instructionIndexAt(pc),
            source: this.sourceAt(pc),
          };
          return decodeZcp3(bytes, location);
        }

        /**
         * Executable mappings are read-only by the ZCP3 W^X invariant, so a
         * decoded instruction can be reused for the lifetime of this core.
         * Main-code PCs use a direct array index; library/other PCs use a
         * bounded map.
         */
        private makeMainEntry(pc: bigint, pcNumber: number, decoded: Zcp3Instruction): Zcp3MainEntry {
          const nextPc = this.nextPcOf(pc);
          const signedI = BigInt.asIntN(64, decoded.I);
          let branchValid = false;
          let branchTarget = 0n;
          let branchTargetNumber = -1;
          if (decoded.opcode === 23 || decoded.opcode === 24) {
            const target = nextPc + signedI;
            if (target >= 0n && target <= Zcp3U64Max && (target & Zcp3InstructionMaskBig) === 0n) {
              branchValid = true;
              branchTarget = target;
              const targetNumber = Number(target);
              branchTargetNumber = Number.isSafeInteger(targetNumber) ? targetNumber : -1;
            }
          }
          return {
            instruction: decoded,
            op: decoded.opcode,
            a: decoded.A,
            b: decoded.B,
            c: decoded.C,
            d: decoded.D,
            w: decoded.W,
            imm: decoded.I,
            signedI,
            displacement: Number.isSafeInteger(Number(signedI)) ? Number(signedI) : NaN,
            nextPc,
            nextPcNumber: pcNumber + 16,
            branchValid,
            branchTarget,
            branchTargetNumber,
            checkedBase: null,
            checkedTarget: 0n,
            checkedNumber: -1,
            nextEntry: undefined,
            takenEntry: undefined,
          };
        }

        private instructionAt(pc: bigint): Zcp3Instruction {
          const base = this.codeBaseNumber;
          if (base >= 0) {
            const pcNumber = Number(pc);
            if (Number.isSafeInteger(pcNumber)) {
              const offset = pcNumber - base;
              if (offset >= 0 && offset <= 67108864 && (offset & 15) === 0) {
                const index = offset >>> 4;
                if (index < 4194304) {
                  const cached = this.decodedMain[index];
                  if (cached !== undefined) {
                    return cached.instruction;
                  }
                  const decoded = this.decodeInstructionAt(pc);
                  this.decodedMain[index] = this.makeMainEntry(pc, pcNumber, decoded);
                  return decoded;
                }
              }
            }
          }
          const cached = this.decodedOther.get(pc);
          if (cached !== undefined) {
            return cached;
          }
          const decoded = this.decodeInstructionAt(pc);
          if (this.decodedOther.size < 65536) {
            this.decodedOther.set(pc, decoded);
          }
          return decoded;
        }

        step(): Zcp3StepOutcome {
          if (this.platformSubmitting) throw new Zcp3ExecError(Zcp3Status.Invalid, "recursive platform execution");
          this.refreshDecoded();
          if (this.haltedValue) {
            return {
              kind: "halt",
              pc: this.pcValue,
              nextPc: this.pcValue,
              instruction: null,
              fault: null,
              trapKind: null,
            };
          }
          if (this.faultedValue) {
            return {
              kind: "fault",
              pc: this.pcValue,
              nextPc: this.pcValue,
              instruction: null,
              fault: this.lastFaultValue,
              trapKind: null,
            };
          }
          const pc = this.pcValue;
          if ((pc & BigInt(Zcp3InstructionBytes - 1)) !== 0n) {
            const fault = this.runtimeFault(
              Zcp3Status.Fault,
              `instruction pc 0x${pc.toString(16)} is not 16-byte aligned`,
              pc,
              null,
              pc,
            );
            return this.handleFault(fault, null, pc, pc);
          }
          let instruction: Zcp3Instruction;
          try {
            instruction = this.instructionAt(pc);
          } catch (error: unknown) {
            if (error instanceof Zcp3MemoryAccessError) {
              const fault = this.runtimeFault(error.status, error.detail, pc, null, error.address);
              return this.handleFault(fault, null, pc, pc);
            }
            if (error instanceof Zcp3Fault) {
              return this.handleFault(error, null, pc, pc);
            }
            throw error;
          }
          try {
            const outcome = this.executeInstruction(instruction, pc);
            if (outcome.kind === "service-wait") {
              throw new Zcp3ServiceWait(this.platformPending?.address ?? this.serviceWaitAddressValue ?? 0n);
            }
            if (outcome.kind === "trap") {
              return {
                kind: "trap",
                pc,
                nextPc: this.pcValue,
                instruction,
                fault: null,
                trapKind: outcome.trapKind,
              };
            }
            return {
              kind: outcome.kind,
              pc,
              nextPc: this.pcValue,
              instruction,
              fault: null,
              trapKind: null,
            };
          } catch (error: unknown) {
            if (error instanceof Zcp3ServiceWait) {
              throw error;
            }
            if (error instanceof Zcp3ExecError) {
              const fault = this.runtimeFault(
                error.status,
                error.detail,
                pc,
                instruction,
                error.address,
                error.field,
              );
              return this.handleFault(fault, instruction, pc, pc);
            }
            if (error instanceof Zcp3MemoryAccessError) {
              const fault = this.runtimeFault(
                error.status,
                error.detail,
                pc,
                instruction,
                error.address,
              );
              return this.handleFault(fault, instruction, pc, pc);
            }
            if (error instanceof Zcp3Fault) {
              return this.handleFault(error, instruction, pc, pc);
            }
            const detail = error instanceof Error ? error.message : String(error);
            const fault = this.runtimeFault(
              Zcp3Status.Unsupported,
              `platform hook failed: ${detail}`,
              pc,
              instruction,
            );
            return this.handleFault(fault, instruction, pc, pc);
          }
        }

        /** Compact step for runSlice when no per-step outcome observer is attached. */
        private stepCompact(): number {
          if (this.haltedValue) {
            return 1;
          }
          if (this.faultedValue) {
            this.lastCompactFault = this.lastFaultValue;
            return 3;
          }
          const pc = this.pcValue;
          const pcNumber = this.pcNumberValue;
          const aligned = pcNumber >= 0 ? (pcNumber & 15) === 0 : (pc & Zcp3InstructionMaskBig) === 0n;
          if (!aligned) {
            const fault = this.runtimeFault(
              Zcp3Status.Fault,
              `instruction pc 0x${pc.toString(16)} is not 16-byte aligned`,
              pc,
              null,
              pc,
            );
            const outcome = this.handleFault(fault, null, pc, pc);
            if (outcome.kind === "fault") {
              this.lastCompactFault = outcome.fault;
              return 3;
            }
            return 4;
          }
          let instruction: Zcp3Instruction | null = null;
          let mainEntry: Zcp3MainEntry | null = null;
          const base = this.codeBaseNumber;
          if (pcNumber >= 0 && base >= 0) {
            const offset = pcNumber - base;
            if (offset >= 0 && offset <= 67108864 && (offset & 15) === 0) {
              const index = offset >>> 4;
              if (index < 4194304) {
                let cached = this.decodedMain[index];
                if (cached === undefined) {
                  try {
                    const decoded = this.decodeInstructionAt(pc);
                    cached = this.makeMainEntry(pc, pcNumber, decoded);
                    this.decodedMain[index] = cached;
                  } catch (error: unknown) {
                    if (error instanceof Zcp3MemoryAccessError) {
                      const fault = this.runtimeFault(error.status, error.detail, pc, null, error.address);
                      const outcome = this.handleFault(fault, null, pc, pc);
                      if (outcome.kind === "fault") {
                        this.lastCompactFault = outcome.fault;
                        return 3;
                      }
                      return 4;
                    }
                    if (error instanceof Zcp3Fault) {
                      const outcome = this.handleFault(error, null, pc, pc);
                      if (outcome.kind === "fault") {
                        this.lastCompactFault = outcome.fault;
                        return 3;
                      }
                      return 4;
                    }
                    throw error;
                  }
                }
                mainEntry = cached;
                instruction = cached.instruction;
              }
            }
          }
          if (instruction === null) {
            try {
              instruction = this.instructionAt(pc);
            } catch (error: unknown) {
              if (error instanceof Zcp3MemoryAccessError) {
                const fault = this.runtimeFault(error.status, error.detail, pc, null, error.address);
                const outcome = this.handleFault(fault, null, pc, pc);
                if (outcome.kind === "fault") {
                  this.lastCompactFault = outcome.fault;
                  return 3;
                }
                return 4;
              }
              if (error instanceof Zcp3Fault) {
                const outcome = this.handleFault(error, null, pc, pc);
                if (outcome.kind === "fault") {
                  this.lastCompactFault = outcome.fault;
                  return 3;
                }
                return 4;
              }
              throw error;
            }
          }
          try {
            if (mainEntry !== null) {
              const ins = mainEntry.instruction;
              const op = ins.opcode;
              const regs = this.registersValue;
              if (op <= 19) {
                let handled = true;
                if (op === 0) {
                  // nop
                } else if (op === 1) {
                  regs[ins.D] = ins.I;
                } else if (op === 2) {
                  regs[ins.D] = regs[ins.A] ?? 0n;
                } else if (op >= 3 && op <= 17) {
                  const left = regs[ins.A] ?? 0n;
                  const right = regs[ins.B] ?? 0n;
                  let result: bigint;
                  if (op === 3) {
                    result = BigInt.asUintN(64, left + right);
                  } else if (op === 4) {
                    result = BigInt.asUintN(64, left - right);
                  } else if (op === 5) {
                    result = BigInt.asUintN(64, left * right);
                  } else if (op === 6) {
                    if (right === 0n) { handled = false; result = 0n; } else { result = left / right; }
                  } else if (op === 7) {
                    if (right === 0n) { handled = false; result = 0n; } else { result = BigInt.asUintN(64, BigInt.asIntN(64, left) / BigInt.asIntN(64, right)); }
                  } else if (op === 8) {
                    if (right === 0n) { handled = false; result = 0n; } else { result = left % right; }
                  } else if (op === 9) {
                    result = left & right;
                  } else if (op === 10) {
                    result = left | right;
                  } else if (op === 11) {
                    result = left ^ right;
                  } else if (op === 12) {
                    result = BigInt.asUintN(64, left << (right & 63n));
                  } else if (op === 13) {
                    result = left >> (right & 63n);
                  } else if (op === 14) {
                    result = BigInt.asUintN(64, BigInt.asIntN(64, left) >> (right & 63n));
                  } else if (op === 15) {
                    result = left === right ? 1n : 0n;
                  } else if (op === 16) {
                    result = BigInt.asIntN(64, left) < BigInt.asIntN(64, right) ? 1n : 0n;
                  } else {
                    result = left < right ? 1n : 0n;
                  }
                  if (handled) {
                    regs[ins.D] = result;
                  }
                } else if (op === 18) {
                  const address = (regs[ins.A] ?? 0n) + mainEntry.signedI;
                  if (address < 0n || address > Zcp3U64Max) {
                    handled = false;
                  } else {
                    regs[ins.D] = this.memoryValue.loadWord(address, ins.W);
                  }
                } else {
                  const address = (regs[ins.A] ?? 0n) + mainEntry.signedI;
                  if (address < 0n || address > Zcp3U64Max) {
                    handled = false;
                  } else {
                    this.memoryValue.storeWord(address, ins.W, regs[ins.B] ?? 0n);
                  }
                }
                if (handled) {
                  this.pcValue = mainEntry.nextPc;
                  this.pcNumberValue = mainEntry.nextPcNumber;
                  this.retiredValue += 1;
                  return 0;
                }
              } else if (op === 23 || op === 24) {
                const condition = regs[ins.A] ?? 0n;
                const taken = op === 23 ? condition === 0n : condition !== 0n;
                if (!taken) {
                  this.pcValue = mainEntry.nextPc;
                  this.pcNumberValue = mainEntry.nextPcNumber;
                  this.retiredValue += 1;
                  return 0;
                }
                const target = mainEntry.nextPc + mainEntry.signedI;
                if (target >= 0n && target <= Zcp3U64Max && (target & BigInt(Zcp3InstructionBytes - 1)) === 0n) {
                  this.validateBranchTarget(target, op === 23 ? "jz" : "jnz");
                  this.pcValue = target;
                  const targetNumber = Number(target);
                  this.pcNumberValue = Number.isSafeInteger(targetNumber) ? targetNumber : -1;
                  this.retiredValue += 1;
                  return 0;
                }
              } else if (op === 25) {
                const target = (regs[ins.A] ?? 0n) + mainEntry.signedI;
                if (target >= 0n && target <= Zcp3U64Max && (target & BigInt(Zcp3InstructionBytes - 1)) === 0n) {
                  this.validateBranchTarget(target, "jump");
                  this.pcValue = target;
                  const targetNumber = Number(target);
                  this.pcNumberValue = Number.isSafeInteger(targetNumber) ? targetNumber : -1;
                  this.retiredValue += 1;
                  return 0;
                }
              } else if (op === 26) {
                const target = (regs[ins.A] ?? 0n) + mainEntry.signedI;
                if (target >= 0n && target <= Zcp3U64Max && (target & BigInt(Zcp3InstructionBytes - 1)) === 0n) {
                  this.validateBranchTarget(target, "call");
                  regs[ins.D] = mainEntry.nextPc;
                  this.pcValue = target;
                  const targetNumber = Number(target);
                  this.pcNumberValue = Number.isSafeInteger(targetNumber) ? targetNumber : -1;
                  this.retiredValue += 1;
                  return 0;
                }
              }
            }
            const outcome = this.executeInstruction(instruction, pc);
            if (outcome.kind === "continue") return 0;
            if (outcome.kind === "halt") return 1;
            if (outcome.kind === "yield") return 2;
            if (outcome.kind === "service-wait") return 5;
            return 4;
          } catch (error: unknown) {
            if (error instanceof Zcp3ServiceWait) {
              throw error;
            }
            if (error instanceof Zcp3ExecError) {
              const fault = this.runtimeFault(
                error.status,
                error.detail,
                pc,
                instruction,
                error.address,
                error.field,
              );
              const outcome = this.handleFault(fault, instruction, pc, pc);
              if (outcome.kind === "fault") {
                this.lastCompactFault = outcome.fault;
                return 3;
              }
              return 4;
            }
            if (error instanceof Zcp3MemoryAccessError) {
              const fault = this.runtimeFault(
                error.status,
                error.detail,
                pc,
                instruction,
                error.address,
              );
              const outcome = this.handleFault(fault, instruction, pc, pc);
              if (outcome.kind === "fault") {
                this.lastCompactFault = outcome.fault;
                return 3;
              }
              return 4;
            }
            if (error instanceof Zcp3Fault) {
              const outcome = this.handleFault(error, instruction, pc, pc);
              if (outcome.kind === "fault") {
                this.lastCompactFault = outcome.fault;
                return 3;
              }
              return 4;
            }
            const detail = error instanceof Error ? error.message : String(error);
            const fault = this.runtimeFault(
              Zcp3Status.Unsupported,
              `platform hook failed: ${detail}`,
              pc,
              instruction,
            );
            const outcome = this.handleFault(fault, instruction, pc, pc);
            if (outcome.kind === "fault") {
              this.lastCompactFault = outcome.fault;
              return 3;
            }
            return 4;
          }
        }

        private runCompactSlice(maxSteps: number, stride: number, hooks: Zcp3RunHooks): Zcp3RunResult {
          const regs = this.registersValue;
          const memory = this.memoryValue;
          const base = this.codeBaseNumber;
          const decoded = this.decodedMain;
          const shouldPreempt = hooks.shouldPreempt;
          let pc = this.pcValue;
          let pcNumber = this.pcNumberValue;
          let retired = this.retiredValue;
          let steps = 0;
          let nextHook = 0;
          let lastIns: Zcp3Instruction | null = null;
          let lastPc = pc;
          let inHook = false;
          const AlignMask = 15n;
          const MaxDecodedOffset = 67108864;
          // Only link entries already fetched and decoded in this generation.
          // Each edge still returns to the step and preemption checks above dispatch.
          let linked: Zcp3MainEntry | undefined;
          for (;;) {
            try {
              while (steps < maxSteps) {
                if (steps === nextHook) {
                  nextHook = steps + stride;
                  if (shouldPreempt !== undefined) {
                    inHook = true;
                    const preempt = shouldPreempt();
                    inHook = false;
                    if (preempt) {
                      this.pcValue = pc;
                      this.pcNumberValue = pcNumber;
                      this.retiredValue = retired;
                      return { kind: "preempted", steps, fault: null, state: this.state() };
                    }
                  }
                }
                // A link already denotes an aligned, decoded PC in this core.
                // Resolve the numeric index only on entry or a cold edge.
                let entry: Zcp3MainEntry | undefined = linked;
                linked = undefined;
                if (entry === undefined && base >= 0) {
                  const offset = pcNumber - base;
                  if (offset >= 0 && offset < MaxDecodedOffset && (offset & 15) === 0) {
                    entry = decoded[offset >>> 4];
                  }
                }
                if (entry !== undefined) {
                  const op = entry.op;
                  let handled = true;
                  if (op <= 19) {
                    switch (op) {
                      case 0:
                        break;
                      case 1:
                        regs[entry.d] = entry.imm;
                        break;
                      case 2:
                        regs[entry.d] = regs[entry.a] ?? 0n;
                        break;
                      case 3:
                        regs[entry.d] = BigInt.asUintN(64, (regs[entry.a] ?? 0n) + (regs[entry.b] ?? 0n));
                        break;
                      case 4:
                        regs[entry.d] = BigInt.asUintN(64, (regs[entry.a] ?? 0n) - (regs[entry.b] ?? 0n));
                        break;
                      case 5:
                        regs[entry.d] = BigInt.asUintN(64, (regs[entry.a] ?? 0n) * (regs[entry.b] ?? 0n));
                        break;
                      case 6: {
                        const right = regs[entry.b] ?? 0n;
                        if (right === 0n) handled = false;
                        else regs[entry.d] = (regs[entry.a] ?? 0n) / right;
                        break;
                      }
                      case 7: {
                        const right = regs[entry.b] ?? 0n;
                        if (right === 0n) handled = false;
                        else regs[entry.d] = BigInt.asUintN(64, BigInt.asIntN(64, regs[entry.a] ?? 0n) / BigInt.asIntN(64, right));
                        break;
                      }
                      case 8: {
                        const right = regs[entry.b] ?? 0n;
                        if (right === 0n) handled = false;
                        else regs[entry.d] = (regs[entry.a] ?? 0n) % right;
                        break;
                      }
                      case 9:
                        regs[entry.d] = (regs[entry.a] ?? 0n) & (regs[entry.b] ?? 0n);
                        break;
                      case 10:
                        regs[entry.d] = (regs[entry.a] ?? 0n) | (regs[entry.b] ?? 0n);
                        break;
                      case 11:
                        regs[entry.d] = (regs[entry.a] ?? 0n) ^ (regs[entry.b] ?? 0n);
                        break;
                      case 12:
                        regs[entry.d] = BigInt.asUintN(64, (regs[entry.a] ?? 0n) << ((regs[entry.b] ?? 0n) & 63n));
                        break;
                      case 13:
                        regs[entry.d] = (regs[entry.a] ?? 0n) >> ((regs[entry.b] ?? 0n) & 63n);
                        break;
                      case 14:
                        regs[entry.d] = BigInt.asUintN(64, BigInt.asIntN(64, regs[entry.a] ?? 0n) >> ((regs[entry.b] ?? 0n) & 63n));
                        break;
                      case 15:
                        regs[entry.d] = (regs[entry.a] ?? 0n) === (regs[entry.b] ?? 0n) ? 1n : 0n;
                        break;
                      case 16:
                        regs[entry.d] = BigInt.asIntN(64, regs[entry.a] ?? 0n) < BigInt.asIntN(64, regs[entry.b] ?? 0n) ? 1n : 0n;
                        break;
                      case 17:
                        regs[entry.d] = (regs[entry.a] ?? 0n) < (regs[entry.b] ?? 0n) ? 1n : 0n;
                        break;
                      case 18: {
                        lastIns = entry.instruction;
                        lastPc = pc;
                        const origin = regs[entry.a] ?? 0n;
                        if (entry.w === 8) {
                          const value = memory.load64Cached(origin, entry.displacement);
                          if (value !== null) {
                            regs[entry.d] = value;
                            break;
                          }
                        }
                        const address = origin + entry.signedI;
                        if (address < 0n || address > Zcp3U64Max) {
                          handled = false;
                        } else {
                          regs[entry.d] = memory.loadWord(address, entry.w);
                        }
                        break;
                      }
                      default: {
                        lastIns = entry.instruction;
                        lastPc = pc;
                        const origin = regs[entry.a] ?? 0n;
                        if (entry.w === 8 && memory.store64Cached(origin, entry.displacement, regs[entry.b] ?? 0n)) break;
                        const address = origin + entry.signedI;
                        if (address < 0n || address > Zcp3U64Max) {
                          handled = false;
                        } else {
                          memory.storeWord(address, entry.w, regs[entry.b] ?? 0n);
                        }
                        break;
                      }
                    }
                    if (handled) {
                      linked = entry.nextEntry ??= decoded[((pcNumber - base) >>> 4) + 1];
                      pc = entry.nextPc;
                      pcNumber = entry.nextPcNumber;
                      retired += 1;
                      steps += 1;
                      continue;
                    }
                  } else if (op === 23 || op === 24) {
                    const condition = regs[entry.a] ?? 0n;
                    const taken = op === 23 ? condition === 0n : condition !== 0n;
                    if (!taken) {
                      linked = entry.nextEntry ??= decoded[((pcNumber - base) >>> 4) + 1];
                      pc = entry.nextPc;
                      pcNumber = entry.nextPcNumber;
                      retired += 1;
                      steps += 1;
                      continue;
                    }
                    if (entry.branchValid) {
                      lastIns = entry.instruction;
                      lastPc = pc;
                      if (entry.checkedBase === null) {
                        this.validateBranchTarget(entry.branchTarget, op === 23 ? "jz" : "jnz");
                        entry.checkedBase = 0n;
                      }
                      pc = entry.branchTarget;
                      pcNumber = entry.branchTargetNumber;
                      linked = entry.takenEntry;
                      if (linked === undefined && pcNumber >= base && pcNumber - base < MaxDecodedOffset) {
                        linked = entry.takenEntry = decoded[(pcNumber - base) >>> 4];
                      }
                      retired += 1;
                      steps += 1;
                      continue;
                    }
                  } else if (op === 25 || op === 26) {
                    const source = regs[entry.a] ?? 0n;
                    if (entry.checkedBase === source) {
                      if (op === 26) regs[entry.d] = entry.nextPc;
                      pc = entry.checkedTarget;
                      pcNumber = entry.checkedNumber;
                      linked = entry.takenEntry;
                      if (linked === undefined && pcNumber >= base && pcNumber - base < MaxDecodedOffset) {
                        linked = entry.takenEntry = decoded[(pcNumber - base) >>> 4];
                      }
                      retired += 1;
                      steps += 1;
                      continue;
                    }
                    const target = source + entry.signedI;
                    if (target >= 0n && target <= Zcp3U64Max && (target & AlignMask) === 0n) {
                      lastIns = entry.instruction;
                      lastPc = pc;
                      this.validateBranchTarget(target, op === 25 ? "jump" : "call");
                      if (op === 26) regs[entry.d] = entry.nextPc;
                      pc = target;
                      const targetNumber = Number(target);
                      pcNumber = Number.isSafeInteger(targetNumber) ? targetNumber : -1;
                      entry.checkedBase = source;
                      entry.checkedTarget = target;
                      entry.checkedNumber = pcNumber;
                      entry.takenEntry = undefined;
                      retired += 1;
                      steps += 1;
                      continue;
                    }
                  }
                }
                lastIns = null;
                lastPc = pc;
                this.pcValue = pc;
                this.pcNumberValue = pcNumber;
                this.retiredValue = retired;
                const code = this.stepCompact();
                steps += 1;
                pc = this.pcValue;
                pcNumber = this.pcNumberValue;
                retired = this.retiredValue;
                if (code === 1) return { kind: "halt", steps, fault: null, state: this.state() };
                if (code === 2) return { kind: "yield", steps, fault: null, state: this.state() };
                if (code === 3) return { kind: "fault", steps, fault: this.lastCompactFault, state: this.state() };
                if (code === 5) return { kind: "service-wait", steps, fault: null, state: this.state() };
              }
              this.pcValue = pc;
              this.pcNumberValue = pcNumber;
              this.retiredValue = retired;
              return { kind: "limit", steps, fault: null, state: this.state() };
            } catch (error: unknown) {
              if (inHook) throw error;
              if (error instanceof Zcp3ServiceWait) throw error;
              if (lastIns === null) throw error;
              this.pcValue = pc;
              this.pcNumberValue = pcNumber;
              this.retiredValue = retired;
              let fault: Zcp3Fault;
              if (error instanceof Zcp3ExecError) {
                fault = this.runtimeFault(error.status, error.detail, lastPc, lastIns, error.address, error.field);
              } else if (error instanceof Zcp3MemoryAccessError) {
                fault = this.runtimeFault(error.status, error.detail, lastPc, lastIns, error.address);
              } else if (error instanceof Zcp3Fault) {
                fault = error;
              } else {
                const detail = error instanceof Error ? error.message : String(error);
                fault = this.runtimeFault(Zcp3Status.Unsupported, `platform hook failed: ${detail}`, lastPc, lastIns);
              }
              const outcome = this.handleFault(fault, lastIns, lastPc, lastPc);
              steps += 1;
              if (outcome.kind === "fault") {
                this.lastCompactFault = outcome.fault;
                return { kind: "fault", steps, fault: outcome.fault, state: this.state() };
              }
              pc = this.pcValue;
              pcNumber = this.pcNumberValue;
              retired = this.retiredValue;
            }
          }
        }

        runSlice(maxSteps: number, hooks: Zcp3RunHooks = {}): Zcp3RunResult {
          if (this.platformSubmitting) throw new Zcp3ExecError(Zcp3Status.Invalid, "recursive platform execution");
          this.refreshDecoded();
          if (!Number.isInteger(maxSteps) || maxSteps < 0) {
            throw new RangeError("maxSteps must be a non-negative integer");
          }
          if (this.haltedValue) {
            return { kind: "halt", steps: 0, fault: null, state: this.state() };
          }
          if (this.faultedValue) {
            return { kind: "fault", steps: 0, fault: this.lastFaultValue, state: this.state() };
          }
          let steps = 0;
          if (hooks.onStep !== undefined) {
            while (steps < maxSteps) {
              if (hooks.shouldPreempt?.() === true) {
                return { kind: "preempted", steps, fault: null, state: this.state() };
              }
              let outcome: Zcp3StepOutcome;
              try {
                outcome = this.step();
              } catch (error: unknown) {
                if (!(error instanceof Zcp3ServiceWait)) throw error;
                return { kind: "service-wait", steps: steps + 1, fault: null, state: this.state() };
              }
              steps += 1;
              hooks.onStep(outcome, this);
              if (outcome.kind === "halt") {
                return { kind: "halt", steps, fault: null, state: this.state() };
              }
              if (outcome.kind === "yield") {
                return { kind: "yield", steps, fault: null, state: this.state() };
              }
              if (outcome.kind === "fault") {
                return { kind: "fault", steps, fault: outcome.fault, state: this.state() };
              }
            }
            return { kind: "limit", steps, fault: null, state: this.state() };
          }
          const stride = hooks.preemptStride !== undefined && Number.isInteger(hooks.preemptStride) && hooks.preemptStride > 1
            ? hooks.preemptStride
            : 1;
          return this.runCompactSlice(maxSteps, stride, hooks);
        }
      }
    }
  }
}
