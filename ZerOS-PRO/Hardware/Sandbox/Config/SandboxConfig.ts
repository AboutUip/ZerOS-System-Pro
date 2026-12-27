/**
 * @module ZerOS.Hardware.Sandbox.SandboxConfig
 * @description ZSP2 固定常量与官方标定
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 协议写死的命令、查询和文本上界放在这里。
 * 官方扩展口和客程序核心是这一份实现的标定，协议不强制编号。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. SandboxConfig
 */

import { ZerOS as MachineLayoutRoot } from "../../Machine/MachineLayout.generated";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Sandbox {
      const Machine = MachineLayoutRoot.Hardware.Machine;
      export const SandboxConfig = {
        /** 协议标识。扩展插头的 DeviceProtocol 必须逐字是这个字符串。 */
        Protocol: "ZSP2",
        /** 交换协议。ActiveProtocol 必须是 ZXD2。 */
        ExchangeProtocol: "ZXD2",
        /** 一个字的八位组数。 */
        WordOctets: 8,
        /** 官方参考实现的默认文本预算；createSandboxRuntime 可按端口/配置覆盖，不再固定 4096。 */
        TextMax: Number.MAX_SAFE_INTEGER,
        /** 官方参考实现的默认故障说明预算；可覆盖，默认不截断到 256。 */
        FaultMax: Number.MAX_SAFE_INTEGER,
        /** 官方参考实现 Bind 的扩展口。键盘占用口 0。 */
        OfficialPort: 1,
        /**
         * 官方参考实现默认借用的客核心，按机器实际核心数派生而非写死 1。
         * 具体运行实例还可由 createSandboxRuntime({ guestCore }) 指定；地址按该核槽距重定位。
         * 这颗核不是沙盒专座：没在跑客程序时由内核调度空转，跑完再从空转的第一条继续。
         */
        GuestCore: Math.max(1, Machine.CoreCount - 1),
        /**
         * 非协议。客核心的数据映像相对编译器默认地址错开的位数。
         * 编译器把栈、帧和堆放在固定位地址上，那些地址正被核心 0 的固件使用。
         * 槽距由 MachineSpec 派生；改容量或槽距不再改这里。
         */
        CoreSlotBits: Machine.SlotBits,
        /** 非协议。小于这个立即数的数不当成数据地址，避免改掉循环次数这类小常数。 */
        DataFloor: Machine.DataFloorBits,
        /** 方向 0：清空文本、故障和寄存器，回到空闲。 */
        CommandReset: 0,
        /** 方向 0：追加一段 ASCII 文本。 */
        CommandAppend: 1,
        /** 方向 0：开始执行已经收下的文本。 */
        CommandRun: 2,
        /** 方向 1：当前状态。 */
        QueryStatus: 0,
        /** 方向 1：已收下的文本长度。 */
        QueryTextLength: 1,
        /** 方向 1：故障说明的长度。 */
        QueryFaultLength: 2,
        /** 方向 1：从给定起点读出最多 8 个故障字符。 */
        QueryFault: 3,
        /** 方向 1：寄存器查询的起点。加上寄存器编号 0 至 7。 */
        QueryRegister: 16,
      } as const;
    }
  }
}
