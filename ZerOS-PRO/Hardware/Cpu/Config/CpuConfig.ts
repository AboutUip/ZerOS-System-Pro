/**
 * @module ZerOS.Hardware.Cpu.Config
 * @description ZCP3 固定边界与官方核心数标定
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * CoreCountMin / CoreCountMax 是协议固定常量。
 * OfficialCoreCount 只是这一份官方实现的声明，不是协议常量。
 * 单核社区实现把 CoreCount 标成 1 仍然符合 ZCP3。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 协议边界
 *   2. 官方标定
 */

import { ZerOS as MachineLayoutRoot } from "../../Machine/MachineLayout.generated";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      export namespace Config {
        /** 领域协议标识。必须与 ZCP3 逐字一致。 */
        export const ActiveProtocol = "ZCP3";

        /** ZCP3 核心数下限。 */
        export const CoreCountMin = 1;

        /** ZCP3 核心数上限。超过这个数的声明不符合协议。 */
        export const CoreCountMax = 256;

        /** ZCP3 通用寄存器为 r0 至 r63。查询、快照及执行器共用这一计数。 */
        export const RegisterCount = 64;

        /** ZCP3 上下文槽个数下限。实现至少要声明 1 个槽。 */
        export const SlotCountMin = 1;

        /** ZCP3 上下文槽个数上限。超过这个数的声明不符合协议。 */
        export const SlotCountMax = 256;

        /** 核心频率下限，含端点。单位是 Hz。 */
        export const HertzMin = 1;

        /** 核心频率上限，含端点。超过这个数的设定不符合协议。 */
        export const HertzMax = 1000000000;

        /**
         * 官方实现挂上核心时的 Hz。
         * 这是标定，不是协议要求的唯一频率。
         */
        export const OfficialHertz = 100000000;

        /**
         * 官方实现声明的核心数。
         * 由 MachineSpec 的 coreCount 派生。0 是固件画面，1 是沙盒，2 是内核，
         * 用户核集合由 MachineSpec 指定。这不是协议要求的个数。
         */
        export const OfficialCoreCount = MachineLayoutRoot.Hardware.Machine.CoreCount;

        /**
         * 官方实现的上下文槽个数。
         * 协议只规定 1 至 256。由 MachineSpec 的 officialSlotCount 派生。
         * 任务表是 512 份，多出来的由内核在这 256 个槽里自动领。
         */
        export const OfficialSlotCount = MachineLayoutRoot.Hardware.Machine.OfficialSlotCount;

        /**
         * 主板物理布局中一槽的位宽。用户任务的映射区间由监督核单独授权。
         */
        export const RelocateSlotBits = MachineLayoutRoot.Hardware.Machine.SlotBits;

        /** 主板物理数据区起点。 */
        export const RelocateDataFloor = MachineLayoutRoot.Hardware.Machine.DataFloorBits;

        /**
         * 位元线长度。由 MachineSpec 的 addressBits 派生，是 CPU 地址宽度，
         * 不再是“已装内存位数”。内存容量由 MemoryConfig / MachineLayout.RamBits 表示。
         * bound 未设置时查询返回这个长度。
         */
        export const LineBits = MachineLayoutRoot.Hardware.Machine.LineBits;
      }
    }
  }
}
