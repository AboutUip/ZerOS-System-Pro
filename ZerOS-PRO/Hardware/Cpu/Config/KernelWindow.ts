/**
 * @module ZerOS.Hardware.Cpu.KernelWindow
 * @description 编译器布局里留给内核的地址窗口
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只把 MachineSpec 派生出的内核窗口投影成对外契约，不再手写地址。
 * 这些数不是 ZCP3 / ZMP2 的协议字段，也不属于客程序。
 * 客程序在 Kernel/ 的 .obr 里。官方这几颗核心共用一条位元线，
 * 编译器却把栈和堆写在固定位地址上，所以核心 2 的数据必须整段错开。
 * 通电前由主板上电入口调用核对。这里不描述主板协议。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 入口与核心
 *   2. 编译器在核心 0 上的地址
 *   3. 错开后的窗口与暂存
 */

import { ZerOS as MachineLayoutRoot } from "../../Machine/MachineLayout.generated";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      /** 对外的窗口。字段写成 number / string，通电前的核对才能在改动后真的比较。 */
      export interface KernelWindowContract {
        readonly EntryGuestPath: string;
        readonly EntrySourceFile: string;
        readonly ResidentCore: number;
        readonly SlotBits: number;
        readonly DataFloor: number;
        readonly CompilerSp: number;
        readonly CompilerStack: number;
        readonly CompilerStackBits: number;
        readonly CompilerUi: number;
        readonly CompilerFrame: number;
        readonly CompilerHeapPtr: number;
        readonly CompilerStatic: number;
        readonly CompilerStaticBits: number;
        readonly CompilerHeap: number;
        readonly CompilerHeapBits: number;
        readonly CompilerImageLimit: number;
        readonly AddressSlot: number;
        readonly WindowOrigin: number;
        readonly WindowLimit: number;
        readonly ImageStageOrigin: number;
        readonly ImageStageOctets: number;
        readonly ImageBudgetOctets: number;
        readonly ImageStageBits: number;
      }

      const Machine = MachineLayoutRoot.Hardware.Machine;
      const ResidentCore = Machine.ResidentCore;
      const SlotBits = Machine.SlotBits;
      const DataFloor = Machine.DataFloorBits;
      const CompilerHeap = Machine.CompilerHeapAtBits;
      const CompilerHeapBits = Machine.CompilerHeapStrideBits;
      const ImageStageOctets = Machine.ImageStageOctets;
      const ImageBudgetOctets = Machine.ImageBudgetOctets;
      const AddressSlot = Machine.ResidentCore * Machine.SlotBits;
      const CompilerImageLimit = Machine.CompilerImageLimitBits;

      export const KernelWindow: KernelWindowContract = {
        /** 客路径。NAS 上的文件没有扩展名，内容是程序映像。 */
        EntryGuestPath: "/kernel/start",
        /** 源文件名。与客路径的最后一段对应，编译产物不带 .obr。 */
        EntrySourceFile: "start.obr",
        ResidentCore,
        SlotBits,
        DataFloor,
        /** 栈指针字。紧挨在 CompilerStack 之前，与 Layout.hpp 的 kSp 相同。 */
        CompilerSp: Machine.CompilerSpAtBits,
        /** 栈底。跨度与 Layout.hpp 的 kStackStride 一致。 */
        CompilerStack: Machine.CompilerStackAtBits,
        CompilerStackBits: Machine.CompilerStackStrideBits,
        /** 界面库暂存。内核这一阶段不绘制，地址仍算进窗口，避免以后叠到固件。 */
        CompilerUi: Machine.CompilerUiAtBits,
        CompilerFrame: Machine.CompilerFrameAtBits,
        CompilerHeapPtr: Machine.CompilerHeapPtrAtBits,
        CompilerStatic: Machine.CompilerStaticAtBits,
        CompilerStaticBits: Machine.CompilerStaticStrideBits,
        CompilerHeap,
        CompilerHeapBits,
        CompilerImageLimit,
        AddressSlot,
        /** 核心 2 的数据起点，含。等于 DataFloor + AddressSlot。 */
        WindowOrigin: Machine.WindowOriginBits,
        /** 核心 2 的数据终点，不含。等于编译器映像终点 + AddressSlot。 */
        WindowLimit: Machine.WindowLimitBits,
        /** 入口映像的暂存起点。生成器已按 8 位对齐。 */
        ImageStageOrigin: Machine.ImageStageOriginBits,
        ImageStageOctets,
        ImageBudgetOctets,
        /** 暂存占的位数。八位组数乘 8。 */
        ImageStageBits: Machine.ImageStageBits,
      };
    }
  }
}
