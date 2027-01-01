/** Check physical reservations before mounting the CPU. */
import { ZerOS as TrapRoot } from "../../Machine/TrapCtl.generated";
import { ZerOS as ApRoot } from "../../Machine/ApBoot.generated";

import { ZerOS as CpuConfigRoot } from "../Config/CpuConfig";
import { ZerOS as FontLimitRoot } from "../../Gpu/Config/FontLimit";
import { ZerOS as MachineLayoutRoot } from "../../Machine/MachineLayout.generated";
import { ZerOS as MemoryConfigRoot } from "../../Memory/Config/MemoryConfig";
import { ZerOS as WindowRoot } from "../Config/KernelWindow";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      const KernelWindow = WindowRoot.Hardware.Cpu.KernelWindow;
      const Machine = MachineLayoutRoot.Hardware.Machine;
      const OfficialCoreCount = CpuConfigRoot.Hardware.Cpu.Config.OfficialCoreCount;
      const RelocateSlotBits = CpuConfigRoot.Hardware.Cpu.Config.RelocateSlotBits;
      const RelocateDataFloor = CpuConfigRoot.Hardware.Cpu.Config.RelocateDataFloor;
      const LineBits = CpuConfigRoot.Hardware.Cpu.Config.LineBits;
      const UnitCount = MemoryConfigRoot.Hardware.Memory.Config.UnitCount;
      const UnitSizeBytes = MemoryConfigRoot.Hardware.Memory.Config.UnitSizeBytes;
      const BitsPerByte = MemoryConfigRoot.Hardware.Memory.Config.BitsPerByte;
      const FontFileOctets = FontLimitRoot.Hardware.Gpu.Config.FontFileOctets;
      const checkPrefix = "[ZerOS.Hardware.Cpu.KernelWindowCheck]";

      function fail(message: string): never {
        throw new Error(`${checkPrefix} ${message}`);
      }

      /** 把字面量收成普通 number，避免核对被当成永远成立的比较。 */
      function widen(value: number): number {
        return value;
      }

      function text(value: string): string {
        return value;
      }

      /**
       * 通电前核对窗口。
       */
      export function runKernelWindowCheck(): void {
        if (text(KernelWindow.EntryGuestPath) !== "/kernel/start" || text(KernelWindow.EntrySourceFile) !== "start.obr") {
          fail("入口不是 /kernel/start 与 start.obr");
        }
        const resident = widen(KernelWindow.ResidentCore);
        const slotBits = widen(KernelWindow.SlotBits);
        const dataFloor = widen(KernelWindow.DataFloor);
        const addressSlot = widen(KernelWindow.AddressSlot);
        const windowOrigin = widen(KernelWindow.WindowOrigin);
        const windowLimit = widen(KernelWindow.WindowLimit);
        const stageOrigin = widen(KernelWindow.ImageStageOrigin);
        if (resident !== widen(Machine.ResidentCore) || resident === widen(Machine.LoaderCore)) {
          fail("invalid supervisor or loader core");
        }
        if (resident + 1 >= widen(OfficialCoreCount)) {
          fail("官方挂载的核心不够放下固件、沙盒、入口和核心 3");
        }
        if (slotBits !== widen(RelocateSlotBits) || dataFloor !== widen(RelocateDataFloor)) {
          fail("槽距或数据下限和核心装入位移不一致");
        }
        if (addressSlot !== resident * slotBits) {
          fail("地址位移不是核心号乘槽距");
        }
        if (windowOrigin !== dataFloor + addressSlot) {
          fail("窗口起点不是数据下限加位移");
        }
        if (windowLimit !== widen(Machine.ConsoleArenaEndBits) || windowLimit <= windowOrigin) {
          fail("supervisor data window must end at the arena limit");
        }
        const entryOffset = widen(Machine.TaskEntryOffsetBytes);
        const entryLimit = widen(Machine.TaskEntryLimitBytes);
        const imageOffset = widen(Machine.TaskImageOffsetBytes);
        const quantum = widen(Machine.TaskWindowQuantumBytes);
        const page = widen(Machine.VmPageBytes);
        if (page < 256 || (BigInt(page) & (BigInt(page) - 1n)) !== 0n || entryOffset <= 0 || entryOffset % 8 !== 0
          || entryLimit % 8 !== 0 || entryOffset > entryLimit - 64 || entryLimit >= imageOffset
          || imageOffset % page !== 0 || imageOffset >= quantum || quantum % page !== 0) {
          fail("invalid task window: entry, Wire or image reservation");
        }
        const core3Origin = dataFloor + (resident + 1) * slotBits;
        if (core3Origin < windowLimit) {
          fail("核心 3 的数据槽压到内核窗口");
        }
        const arenaOrigin = dataFloor + widen(OfficialCoreCount) * slotBits;
        if (stageOrigin % 8 !== 0) {
          fail("映像暂存没有按 8 位对齐");
        }
        if (widen(KernelWindow.ImageStageBits) !== widen(KernelWindow.ImageStageOctets) * 8) {
          fail("暂存位数不是八位组数乘 8");
        }
        if (widen(KernelWindow.ImageStageOctets) < widen(KernelWindow.ImageBudgetOctets)) {
          fail("映像暂存小于有效 imageBytes 预算");
        }
        if (widen(KernelWindow.ImageBudgetOctets) < 67108864) {
          fail("有效 imageBytes 预算小于 64 MiB 矩阵上限");
        }
        if (widen(Machine.ImageStageOctets) !== widen(KernelWindow.ImageStageOctets)) {
          fail("映像暂存八位组数和 Machine 常量不一致");
        }
        if (stageOrigin !== widen(Machine.TaskPoolOriginBits)) {
          fail("映像暂存不再独占任务池起点");
        }
        if (stageOrigin < arenaOrigin) {
          fail("映像暂存落进核心槽或映射区");
        }
        const ramBits = widen(UnitCount) * widen(UnitSizeBytes) * widen(BitsPerByte);
        if (ramBits !== widen(Machine.RamBits)) {
          fail("MemoryConfig 的颗粒总容量和 MachineSpec 派生值不一致");
        }
        if (ramBits > widen(LineBits)) {
          fail("已装内存越过 CPU 地址线");
        }
        if (stageOrigin + widen(KernelWindow.ImageStageBits) > widen(LineBits)) {
          fail("映像暂存越出地址线");
        }
        const taskPoolOrigin = widen(Machine.TaskPoolOriginBits);
        const taskPoolLimit = widen(Machine.TaskPoolLimitBits);
        const taskPoolUsableOrigin = widen(Machine.TaskPoolUsableOriginBits);
        const stageScratch = widen(Machine.ImageStageScratchBits);
        const mapArenaEnd = widen(Machine.MapArenaEndBits);
        const fontBits = widen(FontFileOctets) * widen(BitsPerByte);
        if (taskPoolLimit !== ramBits || arenaOrigin !== widen(Machine.CoreWindowEndBits)
          || arenaOrigin !== widen(Machine.MapArenaOriginBits) || arenaOrigin <= windowLimit
          || mapArenaEnd < arenaOrigin + fontBits || taskPoolOrigin !== mapArenaEnd
          || taskPoolLimit - taskPoolOrigin !== widen(Machine.TaskPoolBits)
          || taskPoolLimit - taskPoolOrigin < widen(Machine.LargeRegionBits)) {
          fail("invalid core slots, font mapping arena or task pool extent");
        }
        const loaderCacheOrigin = widen(Machine.LoaderCacheOriginBits);
        const loaderCacheBits = widen(Machine.LoaderCacheBits);
        if (loaderCacheOrigin !== stageOrigin + widen(KernelWindow.ImageStageBits) + stageScratch) {
          fail("装入缓存起点没有接在映像暂存与名字暂存之后");
        }
        if (loaderCacheBits !== widen(Machine.LoaderCacheHeaderBits) + widen(Machine.LoaderCacheSlots) * widen(Machine.LoaderCacheImageBits)) {
          fail("装入缓存总位数和槽数/槽头/槽数据不一致");
        }
        if (taskPoolUsableOrigin !== loaderCacheOrigin + loaderCacheBits) {
          fail("任务池可用起点没有接在装入缓存之后");
        }
        if (taskPoolUsableOrigin % 64 !== 0 || taskPoolLimit - taskPoolUsableOrigin < quantum * widen(BitsPerByte)
          || Math.floor((taskPoolLimit - taskPoolUsableOrigin) / widen(BitsPerByte) / quantum) !== widen(Machine.TaskWindowCapacity)) {
          fail("task pool cannot fit an aligned task window after the loader cache");
        }
        if (widen(Machine.TaskTableOriginBits) < windowOrigin || widen(Machine.TaskTableEndBits) > windowLimit) {
          fail("任务表越出内核窗口");
        }
        if (widen(Machine.VfsBaseBits) !== widen(Machine.TaskTableEndBits)) {
          fail("VFS 起点不是任务表终点");
        }
        if (widen(Machine.VfsEndBits) < widen(Machine.VfsBaseBits)) {
          fail("VFS 终点在起点之前");
        }
        const consoleArenaOrigin = widen(Machine.ConsoleArenaOriginBits);
        const consoleArenaBits = widen(Machine.ConsoleArenaBits);
        const consoleArenaEnd = widen(Machine.ConsoleArenaEndBits);
        if (consoleArenaOrigin % 64 !== 0 || consoleArenaEnd % 64 !== 0 || consoleArenaBits <= 0) {
          fail("控制台动态区未按 64 位对齐或为空");
        }
        if (consoleArenaOrigin < widen(Machine.VfsEndBits)) {
          fail("控制台动态区压到 VFS 终点之前");
        }
        if (consoleArenaEnd !== consoleArenaOrigin + consoleArenaBits) {
          fail("控制台动态区终点和长度不一致");
        }
        const span = windowLimit - windowOrigin;
        const tailBits = slotBits - span;
        if (span !== widen(Machine.SupervisorSpanBits) || tailBits !== widen(Machine.SupervisorTailBits)) {
          fail("监督核槽尾长度和派生值不一致");
        }
        const slotEnd = windowOrigin + slotBits;
        const nextCore = dataFloor + (resident + 1) * slotBits;
        if (windowOrigin + span !== windowLimit || slotEnd !== nextCore) {
          fail("监督核槽尾边界没有接上下一颗核心");
        }
        const stageEnd = stageOrigin + widen(KernelWindow.ImageStageBits);
        const nasStart = widen(Machine.NasHoldBits);
        const nasEnd = nasStart + widen(Machine.NasHoldOctets) * 8;
        if (stageOrigin < slotEnd) {
          fail("用户映像暂存仍挤在监督核槽尾");
        }
        if (stageEnd > nasStart && stageOrigin < nasEnd) {
          fail("用户映像暂存压到 NAS 目录窗");
        }
        if (stageEnd > taskPoolLimit) {
          fail("用户映像暂存越过任务池终点");
        }
        if (loaderCacheOrigin >= nasStart && loaderCacheOrigin < nasEnd) {
          fail("装入缓存仍挤在 NAS 目录窗");
        }
        if (loaderCacheOrigin < slotEnd && loaderCacheOrigin + loaderCacheBits > windowOrigin) {
          fail("装入缓存仍借用监督核槽尾");
        }
        if (loaderCacheOrigin + loaderCacheBits > taskPoolLimit) {
          fail("装入缓存越过任务池终点");
        }
        const trap = TrapRoot.Hardware.Machine.BringupLayout;
        const ap = ApRoot.Hardware.Machine.ApBootLayout;
        const trapEnd = trap.TrapCtlBaseBits + trap.TrapCtlTotalBytes * 8n;
        if (BigInt(windowLimit) > trap.TrapCtlBaseBits || trapEnd > ap.RecordBaseBits
          || ap.RecordBaseBits + ap.RecordBytes * 8n > ap.KcpuBaseBits
          || ap.KcpuBaseBits + ap.KcpuTotalBytes * 8n > BigInt(nasStart) || nasEnd !== slotEnd) {
          fail("supervisor data, TrapCtl, AP record, KCPU or NAS overlap");
        }
        for (const cpu of Machine.UserCores) {
          const origin = dataFloor + cpu * slotBits;
          if (cpu < 0 || cpu >= widen(OfficialCoreCount) || origin + slotBits > arenaOrigin) {
            fail("user core outside physical core slots");
          }
        }
      }
    }
  }
}
