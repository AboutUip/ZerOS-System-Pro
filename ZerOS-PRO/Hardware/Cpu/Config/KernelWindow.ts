/** Physical supervisor data, staging and slot boundaries from MachineSpec. */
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
      const ImageStageOctets = Machine.ImageStageOctets;
      const ImageBudgetOctets = Machine.ImageBudgetOctets;
      const AddressSlot = Machine.ResidentCore * Machine.SlotBits;

      export const KernelWindow: KernelWindowContract = {
        /** 客路径。NAS 上的文件没有扩展名，内容是程序映像。 */
        EntryGuestPath: "/kernel/start",
        /** 源文件名。与客路径的最后一段对应，编译产物不带 .obr。 */
        EntrySourceFile: "start.obr",
        ResidentCore,
        SlotBits,
        DataFloor,
        AddressSlot,
        WindowOrigin: Machine.WindowOriginBits,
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
