/**
 * @module ZerOS.Hardware.Irq.Zirq1Types
 * @description ZIRQ1 公开常量、寄存器偏移与类型
 *
 * ---------------------------------------------------------------------------
 * 合同来源
 * ---------------------------------------------------------------------------
 * - Hardware-Contract.md §2（ZIRQ1 寄存器、level/edge 顺序、EOI）
 * - ADR-013-Device-Bus-BAR.md §2.3（32 线、向量 0x20..0x3F、EOI 单路径）
 * - ADR-002-ZCP2-ISA.md D4（CPU 拥有 mask/active/nest；ZIRQ1 拥有
 *   line/priority/affinity/trigger）
 *
 * ---------------------------------------------------------------------------
 * 合同决定（与任务口头描述不同处必须显式记录）
 * ---------------------------------------------------------------------------
 * 1. PRIO[n] 是 4-bit，**0 最高**（Hardware-Contract §2.1 / ADR-013 §2.3）。
 *    因此仲裁取数值最小者；同值取线号较小者。任务简报里“higher numeric
 *    priority wins”不是本合同语义，未采用。
 * 2. ZIRQ1 寄存器表没有 TRIGGER 寄存器。trigger 是线接线/平台配置属性，本模型
 *    通过 setTrigger/registerLine 暴露，不伪造 MMIO 偏移。
 * 3. M2 MMIO 层实现 MSI 门铃；CAPS 报告 level/MSI/priority/affinity。宿主只读寄存器视图仍把 MSI 地址/数据初始为 0。
 * 4. CPU 拥有 CPU mask/active/nest。pickPending 接受 CPU 侧允许线掩码与在线 CPU
 *    掩码，控制器不持久化 CPU 私有状态。
 * 5. EOI 只有本模型的 eoiLine 一条权威清除路径；没有第二条寄存器写路径。
 * 6. SPURIOUS/MISSED 是 32-bit W1C 计数，饱和在 0xFFFF_FFFF，不回绕。storm 是
 *    宿主诊断计数（按“ack/eoi 前连续 raise 次数”判定），不是 ZIRQ1 MMIO 寄存器。
 */

/* -------------------------------------------------------------------------- */
/* 1. 常量与寄存器偏移                                                        */
/* -------------------------------------------------------------------------- */

export const ZIRQ1_LINE_COUNT = 32;
export const ZIRQ1_LAST_LINE = ZIRQ1_LINE_COUNT - 1;
export const ZIRQ1_VECTOR_BASE = 0x20;
export const ZIRQ1_VECTOR_LAST = ZIRQ1_VECTOR_BASE + ZIRQ1_LAST_LINE;
export const ZIRQ1_CPU_COUNT_MAX = 64;
export const ZIRQ1_ALL_CPUS: bigint = (1n << 64n) - 1n;
export const ZIRQ1_ALL_LINES = 0xffff_ffff;
export const ZIRQ1_MAGIC = "ZIRQ";
/** "ZIRQ" 的小端 u32 读值：0x5A 0x49 0x52 0x51。 */
export const ZIRQ1_MAGIC_U32 = 0x5152_495a;
/** major[31:16] = 1，minor[15:0] = 0。 */
export const ZIRQ1_ABI = 0x0001_0000;
export const ZIRQ1_CAP_LEVEL = 1 << 0;
export const ZIRQ1_CAP_MSI = 1 << 1;
export const ZIRQ1_CAP_PRIORITY = 1 << 2;
export const ZIRQ1_CAP_AFFINITY = 1 << 3;
/** M2 MMIO 层实现 MSI 门铃；CAPS.bit1 为 1。 */
export const ZIRQ1_CAPS = ZIRQ1_CAP_LEVEL | ZIRQ1_CAP_MSI | ZIRQ1_CAP_PRIORITY | ZIRQ1_CAP_AFFINITY;
export const ZIRQ1_DEFAULT_STORM_THRESHOLD = 32;

/** Hardware-Contract §2.1 的寄存器偏移，供后续 MMIO 层直接复用。 */
export const Zirq1RegisterOffset = Object.freeze({
  MAGIC: 0x000,
  ABI: 0x004,
  LINE_COUNT: 0x008,
  CAPS: 0x00c,
  RAW_STATUS: 0x010,
  PENDING: 0x014,
  ACTIVE: 0x018,
  MASK: 0x01c,
  EOI: 0x020,
  SPURIOUS: 0x024,
  MISSED: 0x028,
  RESERVED: 0x02c,
  PRIO_BASE: 0x100,
  PRIO_STRIDE: 4,
  AFFINITY_BASE: 0x180,
  AFFINITY_STRIDE: 8,
  MSI_ADDR_LO: 0x280,
  MSI_ADDR_HI: 0x284,
  MSI_DATA_BASE: 0x288,
  MSI_DATA_STRIDE: 4,
});

/* -------------------------------------------------------------------------- */
/* 2. 类型                                                                    */
/* -------------------------------------------------------------------------- */

export type ZirqTrigger = "level" | "edge";

/**
 * 64-bit CPU 亲和掩码。宿主测试可以用 number 写小掩码；进入模型后统一为 bigint。
 * number 只接受安全整数，避免 >2^53 时静默丢位。
 */
export type ZirqCpuMask = bigint | number;

export type ZirqErrorCode =
  | "INVALID_LINE"
  | "INVALID_PRIORITY"
  | "INVALID_AFFINITY"
  | "INVALID_TRIGGER"
  | "INVALID_CPU"
  | "INVALID_CPU_MASK"
  | "INVALID_STORM_THRESHOLD"
  | "NOT_REGISTERED"
  | "ALREADY_REGISTERED"
  | "NOT_PENDING"
  | "ALREADY_ACTIVE"
  | "SPURIOUS_EOI"
  | "DOUBLE_EOI"
  | "NO_PENDING"
  | "NO_ELIGIBLE_LINE"
  | "CPU_OFFLINE";

export type ZirqResult =
  | { readonly ok: true; readonly code: "OK"; readonly line: number }
  | { readonly ok: false; readonly code: ZirqErrorCode; readonly line: number };

export type ZirqClaimResult =
  | {
      readonly ok: true;
      readonly code: "OK";
      readonly line: number;
      readonly vector: number;
      readonly priority: number;
    }
  | {
      readonly ok: false;
      readonly code: ZirqErrorCode;
      readonly line: number;
      readonly vector: number;
      readonly priority: number;
    };

export type ZirqEoiResult =
  | { readonly ok: true; readonly code: "OK"; readonly line: number; readonly repended: boolean }
  | { readonly ok: false; readonly code: ZirqErrorCode; readonly line: number; readonly repended: false };

export type ZirqPickResult =
  | {
      readonly ok: true;
      readonly code: "OK";
      readonly line: number;
      readonly vector: number;
      readonly priority: number;
      readonly cpu: number;
    }
  | {
      readonly ok: false;
      readonly code: "INVALID_CPU" | "INVALID_CPU_MASK" | "CPU_OFFLINE" | "NO_PENDING" | "NO_ELIGIBLE_LINE";
      readonly line: -1;
      readonly cpu: number;
      /** PENDING 位图，与 snapshot.pending 同一口径。 */
      readonly pending: number;
      /** 位图里置位的 pending 线数量。 */
      readonly pendingCount: number;
      readonly maskedPending: number;
      readonly affinityBlocked: number;
      readonly cpuMaskBlocked: number;
      readonly activePending: number;
    };

export interface ZirqLineConfig {
  readonly trigger?: ZirqTrigger;
  /** 4-bit，0 最高。 */
  readonly priority?: number;
  /** 64-bit CPU mask；0 是合法的空集，但该线不会投递。 */
  readonly affinity?: ZirqCpuMask;
  /** false 等价于 mask；默认 true。 */
  readonly enabled?: boolean;
}

export interface Zirq1Options {
  /** 测试便利项：构造后把 32 线全部按默认值注册。默认 false。 */
  readonly autoRegisterLines?: boolean;
  readonly defaultTrigger?: ZirqTrigger;
  readonly defaultPriority?: number;
  readonly defaultAffinity?: ZirqCpuMask;
  /** ack/eoi 前连续 raise 多少次算 storm；0 关闭。默认 32。 */
  readonly stormThreshold?: number;
}

export interface ZirqLineSnapshot {
  readonly line: number;
  readonly vector: number;
  readonly registered: boolean;
  readonly enabled: boolean;
  readonly masked: boolean;
  readonly trigger: ZirqTrigger;
  readonly priority: number;
  readonly affinity: bigint;
  readonly asserted: boolean;
  readonly pending: boolean;
  readonly active: boolean;
  readonly raiseCount: number;
  readonly ackCount: number;
  readonly eoiCount: number;
  readonly missed: number;
  readonly spuriousEoi: number;
  readonly doubleEoi: number;
  readonly doubleAck: number;
  readonly stormEvents: number;
  readonly storming: boolean;
  readonly raiseStreak: number;
}

export interface Zirq1Snapshot {
  readonly magic: "ZIRQ";
  readonly abi: number;
  readonly lineCount: number;
  readonly caps: number;
  readonly rawStatus: number;
  readonly pending: number;
  readonly active: number;
  /** 1 = masked，与 ZIRQ1 MASK 寄存器一致。 */
  readonly mask: number;
  readonly spurious: number;
  readonly missed: number;
  readonly stormEvents: number;
  readonly doubleEoi: number;
  readonly doubleAck: number;
  readonly stormThreshold: number;
  readonly lines: readonly ZirqLineSnapshot[];
}

/** 只读寄存器视图；EOI 是写目标，因此不在读视图里。 */
export interface Zirq1Registers {
  readonly magic: number;
  readonly abi: number;
  readonly lineCount: number;
  readonly caps: number;
  readonly rawStatus: number;
  readonly pending: number;
  readonly active: number;
  readonly mask: number;
  readonly spurious: number;
  readonly missed: number;
  readonly reserved: 0;
  readonly priority: readonly number[];
  readonly affinity: readonly bigint[];
  /** M1 未实现 MSI，以下字段保留为 0。 */
  readonly msiAddrLo: 0;
  readonly msiAddrHi: 0;
  readonly msiData: readonly number[];
}

export interface Zirq1Controller {
  readonly lineCount: number;

  /** 注册一条线。重复注册返回 ALREADY_REGISTERED，不覆盖现有状态。 */
  registerLine(line: number, config?: ZirqLineConfig): ZirqResult;

  /** 设备/平台拉高线。level 锁存 pending；edge 每次调用是一个事件。 */
  raiseLine(line: number): ZirqResult;

  /** 设备/平台拉低线。不清 active；level 的 pending 锁存也不因 lower 清除。 */
  lowerLine(line: number): ZirqResult;

  /**
   * 按优先级/CPU mask/亲和性选出下一条可投递线。bit n=1 表示 CPU 侧允许线 n
   * （即 CPU IMR 未屏蔽）。只选 pending && !active 的线，不自动 ack。
   */
  pickPending(cpu: number, onlineCpuMask?: ZirqCpuMask, cpuAllowedMask?: number): ZirqPickResult;

  /** pending -> active，恰好一次。 */
  ackLine(line: number): ZirqClaimResult;

  /** ackLine 的别名，供“claim”术语的调用点使用。 */
  claimLine(line: number): ZirqClaimResult;

  /** 唯一 EOI 路径：清除 active；level 仍 asserted 时重新 pending。 */
  eoiLine(line: number): ZirqEoiResult;

  maskLine(line: number): ZirqResult;
  unmaskLine(line: number): ZirqResult;
  setPriority(line: number, priority: number): ZirqResult;
  setAffinity(line: number, affinity: ZirqCpuMask): ZirqResult;
  setTrigger(line: number, trigger: ZirqTrigger): ZirqResult;
  setStormThreshold(threshold: number): ZirqResult;
  clearSpurious(): void;
  clearMissed(): void;

  /** 全部状态清空，线回到未注册；storm 阈值回到构造时默认值。 */
  reset(): void;

  snapshot(): Zirq1Snapshot;
  /** snapshot 的别名，便于测试/诊断统一叫法。 */
  readState(): Zirq1Snapshot;
  readRegisters(): Zirq1Registers;
  lineState(line: number): ZirqLineSnapshot | null;
}
