/**
 * @module ZerOS.Hardware.Cpu.Config
 * @description ZCP1 固定边界与官方核心数标定
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * CoreCountMin / CoreCountMax 是协议固定常量。
 * OfficialCoreCount 只是这一份官方实现的声明，不是协议常量。
 * 单核社区实现把 CoreCount 标成 1 仍然符合 ZCP1。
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
        /** 领域协议标识。必须与 ZCP1 逐字一致。 */
        export const ActiveProtocol = "ZCP1";

        /** ZCP1 核心数下限。 */
        export const CoreCountMin = 1;

        /** ZCP1 核心数上限。超过这个数的声明不符合协议。 */
        export const CoreCountMax = 256;

        /** ZCP1 每个核心的寄存器个数。编号是 0 至 7。 */
        export const RegisterCount = 8;

        /** ZCP1 上下文槽个数下限。实现至少要声明 1 个槽。 */
        export const SlotCountMin = 1;

        /** ZCP1 上下文槽个数上限。超过这个数的声明不符合协议。 */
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
         * 3 至 7 给服务、驱动和用户程序。这不是协议要求的个数。
         */
        export const OfficialCoreCount = MachineLayoutRoot.Hardware.Machine.CoreCount;

        /**
         * 官方实现的上下文槽个数。
         * 协议只规定 1 至 256。由 MachineSpec 的 officialSlotCount 派生。
         * 任务表是 512 份，多出来的由内核在这 256 个槽里自动领。
         */
        export const OfficialSlotCount = MachineLayoutRoot.Hardware.Machine.OfficialSlotCount;

        /**
         * 一槽的位宽。由 MachineSpec 的 slotBits 派生。
         * 编译器 -slot、内核 kSlot 和窗口布局都必须从这里取，不再各写一份。
         */
        export const RelocateSlotBits = MachineLayoutRoot.Hardware.Machine.SlotBits;

        /** 小于这个地址的立即数属于固件格子，-slot 不加。由 MachineSpec 派生。 */
        export const RelocateDataFloor = MachineLayoutRoot.Hardware.Machine.DataFloorBits;

        /**
         * 映射区的终点。由 MachineSpec 的 RAM 末端减兼容尾区派生。
         * mmap 和字体文件停在这里，不进入后面的 16 MiB。
         */
        export const MapEndBits = MachineLayoutRoot.Hardware.Machine.MapEndBits;

        /** 兼容尾区的位数。由 CompatSpaceBytes × 8 派生，不再单独手写。 */
        export const CompatTailBits = MachineLayoutRoot.Hardware.Machine.CompatTailBits;

        /** 兼容任务的用户空间，单位是八位组。包含页 0。由 MachineSpec 派生。 */
        export const CompatSpaceBytes = MachineLayoutRoot.Hardware.Machine.CompatSpaceBytes;

        /** 任务自己能用的最低用户八位组地址。更低的一页是陷入帧。 */
        export const CompatUserFloor = MachineLayoutRoot.Hardware.Machine.CompatUserFloorBytes;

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
