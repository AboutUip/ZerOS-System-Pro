/**
 * @module ZerOS.Hardware.Cpu.NativeState
 * @description 原生取指用的寄存器帧和八位组口
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只放 §4.12 的帧和按位地址读写一个八位组的口。
 * 解码和执行在 Native/NativeRun.ts。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 帧
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as RegisterRoot } from "../Enum/NativeRegister";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      const NativeRegisterCount = RegisterRoot.Hardware.Cpu.NativeRegisterCount;

      /**
       * 16 个整数寄存器、线性位地址上的指令指针，以及五个条件码。
       * 寄存器里当作指针使用的值是八位组地址，不是位地址。
       * compat 为真时，寄存器里的地址是兼容任务的用户八位组地址。
       */
      export interface NativeState {
        reg: bigint[];
        rip: bigint;
        cf: boolean;
        zf: boolean;
        sf: boolean;
        of: boolean;
        pf: boolean;
        /** 这份帧属于兼容任务。原生程序保持假。 */
        compat: boolean;
        /** 兼容任务的 fs 基址。原生程序保持 0。 */
        fsbase: bigint;
      }

      /** 调用方按位地址提供存储。越界由执行循环判失败，不在这里抛错。 */
      export interface NativeOctetPort {
        readonly limitBit: bigint;
        load(bit: bigint): number;
        store(bit: bigint, value: number): void;
        /** 位地址已经落在安全整数里时走这里，取指不必为每个八位组再造一个大整数。 */
        loadNumber?(bit: number): number;
        /**
         * 指令流里的一个八位组。
         * 代码副本不在客程序的内存里，只给取指和指令里的立即数用。
         * 没有这一位、或位地址不在副本里时返回 undefined，调用方再按数据去读。
         */
        codeByte?(bit: number): number | undefined;
        /** ??????????????????????????????? */
        codeBuffer?: Uint8Array;
        codeBaseBit?: number;
        /** 代码内容代：同一缓冲被重装或改写时必须换值（缓存键的一部分）。 */
        codeGeneration?: number | string;
        /** 执行权限：false 时不进入预解码块缓存（缓存键的一部分）。 */
        codeExecutable?: boolean;
        storeNumber?(bit: number, value: number): void;
        /**
         * MMIO 宽访问钩子。返回 null 表示这不是设备地址，走普通存储；
         * hit=true 时由设备解码器决定成功或让这条指令失败（ok=false）。
         */
        loadWide?(bit: bigint, count: number): { readonly hit: boolean; readonly ok: boolean; readonly value: bigint } | null;
        storeWide?(bit: bigint, count: number, value: bigint): { readonly hit: boolean; readonly ok: boolean } | null;
        /**
         * 一次搬走 count 个八位组。位地址按 8 对齐，相邻八位组相隔 8 位。
         * 失败时不得留下写了一半的区间。源和目的重叠时按调用前的字节搬。
         * 没有这个方法时，执行循环改成逐个八位组搬。
         */
        moveOctets?(fromBit: number, toBit: number, count: number): boolean;
        /**
         * 把 count 个源八位组展开成 32 位格子和 64 位属性。
         * 缺页时抛出 nativeMiss，装好再整段重做，不逐字节建稀疏脏项。
         */
        spreadCells?(srcBit: number, cellBit: number, attrBit: number, paint: bigint, count: number): boolean;
        /** 把同一个八位组写入 count 个槽。缺页抛 nativeMiss，装好再整段重做。 */
        repeatOctets?(toBit: number, value: number, count: number): boolean;
        /** 数连续落在闭区间里的八位组。缺页抛 nativeMiss。返回命中的个数。 */
        spanOctets?(fromBit: number, count: number, low: number, high: number): number;
        /** 比较两段等长八位组，按无符号字典序返回 -1 / 0 / 1。缺页抛 nativeMiss。 */
        compareOctets?(leftBit: number, rightBit: number, count: number): number;
        /**
         * 单补码 16 位校验和累加器。返回折叠后的 0..65535；缺页抛 nativeMiss。
         * null 表示口不接这条快路，调用方退回逐八位组读取。
         */
        checksum16Octets?(fromBit: number, count: number, seed: bigint): number | null;
      }

      export type NativeStop =
        | { readonly kind: "halt"; readonly state: NativeState }
        | { readonly kind: "fault"; readonly state: NativeState }
        | { readonly kind: "wait"; readonly state: NativeState }
        | { readonly kind: "yield"; readonly state: NativeState };

      /**
       * 0F 3F 交给核心去完成。
       * next 是这条之后的位地址。指令指针还停在这条上，成功之后由调用方改过去。
       */
      export interface NativeEscape {
        readonly kind: "escape";
        readonly opcode: number;
        readonly regs: readonly number[];
        readonly next: bigint;
      }

      export type NativeStep = "cont" | "halt" | "fault" | "syscall" | NativeEscape;

      /** 寄存器和条件码清零。指令指针由调用方给定。 */
      export function freshNativeState(rip: bigint): NativeState {
        const reg: bigint[] = [];
        for (let index = 0; index < NativeRegisterCount; index += 1) {
          reg.push(0n);
        }
        return { reg, rip, cf: false, zf: false, sf: false, of: false, pf: false, compat: false, fsbase: 0n };
      }
    }
  }
}
