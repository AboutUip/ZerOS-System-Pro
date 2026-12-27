/**
 * @module ZerOS.Hardware.Cpu.KernelWindowCheck
 * @description 通电前核对内核窗口没有压到固件、沙盒和位元线尽头
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 通电前调用。只做整数比较，不访问内存，也不访问 NAS。
 * 窗口被改到和沙盒槽距或编译器地址冲突时，这里失败，主板不通电。
 * 任务表、文件区、内存文件和用户堆池也在这里对一下。
 * 堆池在编译器映像之后、下一颗核心之前。映射区要放得下一份最大的字体文件。
 * 客程序本身在 Kernel/ 的 .obr 里，本文件不编译进映像。这些数要和 task.obr、vfs.obr 一起改。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. runKernelWindowCheck
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as CpuConfigRoot } from "../Config/CpuConfig";
import { ZerOS as FontLimitRoot } from "../../Gpu/Config/FontLimit";
import { ZerOS as MachineLayoutRoot } from "../../Machine/MachineLayout.generated";
import { ZerOS as MemoryConfigRoot } from "../../Memory/Config/MemoryConfig";
import { ZerOS as SandboxConfigRoot } from "../../Sandbox/Config/SandboxConfig";
import { ZerOS as WindowRoot } from "../Config/KernelWindow";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      const KernelWindow = WindowRoot.Hardware.Cpu.KernelWindow;
      const Machine = MachineLayoutRoot.Hardware.Machine;
      const OfficialCoreCount = CpuConfigRoot.Hardware.Cpu.Config.OfficialCoreCount;
      const RelocateSlotBits = CpuConfigRoot.Hardware.Cpu.Config.RelocateSlotBits;
      const RelocateDataFloor = CpuConfigRoot.Hardware.Cpu.Config.RelocateDataFloor;
      const SandboxConfig = SandboxConfigRoot.Hardware.Sandbox.SandboxConfig;
      const LineBits = CpuConfigRoot.Hardware.Cpu.Config.LineBits;
      const MapEndBits = CpuConfigRoot.Hardware.Cpu.Config.MapEndBits;
      const CompatTailBits = CpuConfigRoot.Hardware.Cpu.Config.CompatTailBits;
      const CompatSpaceBytes = CpuConfigRoot.Hardware.Cpu.Config.CompatSpaceBytes;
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
       * 核心 0 使用编译器原地址。核心 1 使用沙盒的同一槽距。核心 2 使用窗口里的位移。
       */
      export function runKernelWindowCheck(): void {
        if (text(KernelWindow.EntryGuestPath) !== "/kernel/start" || text(KernelWindow.EntrySourceFile) !== "start.obr") {
          fail("入口不是 /kernel/start 与 start.obr");
        }
        const resident = widen(KernelWindow.ResidentCore);
        const guest = widen(SandboxConfig.GuestCore);
        const slotBits = widen(KernelWindow.SlotBits);
        const dataFloor = widen(KernelWindow.DataFloor);
        const addressSlot = widen(KernelWindow.AddressSlot);
        const imageLimit = widen(KernelWindow.CompilerHeap) + widen(KernelWindow.CompilerHeapBits);
        const windowOrigin = widen(KernelWindow.WindowOrigin);
        const windowLimit = widen(KernelWindow.WindowLimit);
        const stageOrigin = widen(KernelWindow.ImageStageOrigin);
        if (resident !== 2 || resident === guest) {
          fail("常驻核心不是 2，或与沙盒核心相同");
        }
        if (resident + 1 >= widen(OfficialCoreCount)) {
          fail("官方挂载的核心不够放下固件、沙盒、入口和核心 3");
        }
        if (slotBits !== widen(SandboxConfig.CoreSlotBits) || dataFloor !== widen(SandboxConfig.DataFloor)) {
          fail("槽距或数据下限和沙盒标定不一致");
        }
        if (slotBits !== widen(RelocateSlotBits) || dataFloor !== widen(RelocateDataFloor)) {
          fail("槽距或数据下限和核心装入位移不一致");
        }
        if (widen(KernelWindow.CompilerSp) + 64 !== widen(KernelWindow.CompilerStack)) {
          fail("栈指针字不在栈数据前一个字");
        }
        if (widen(KernelWindow.CompilerSp) === dataFloor) {
          fail("栈指针字盖住了窗口起点的调用参数");
        }
        if (addressSlot !== resident * slotBits) {
          fail("地址位移不是核心号乘槽距");
        }
        if (imageLimit !== widen(KernelWindow.CompilerImageLimit)) {
          fail("编译器映像终点不是堆的终点");
        }
        if (windowOrigin !== dataFloor + addressSlot) {
          fail("窗口起点不是数据下限加位移");
        }
        if (windowLimit !== imageLimit + addressSlot) {
          fail("窗口终点不是编译器映像终点加位移");
        }
        const sandboxLimit = imageLimit + widen(SandboxConfig.CoreSlotBits);
        if (windowOrigin < sandboxLimit) {
          fail("内核窗口压到沙盒核心的数据");
        }
        if (imageLimit > dataFloor + slotBits) {
          fail("核心 0 的编译器映像越过了核心 1 的槽");
        }
        const regions: readonly (readonly [number, number])[] = [
          [widen(KernelWindow.CompilerSp), 64],
          [widen(KernelWindow.CompilerStack), widen(KernelWindow.CompilerStackBits)],
          [widen(KernelWindow.CompilerUi), 64],
          [widen(KernelWindow.CompilerFrame), 64],
          [widen(KernelWindow.CompilerHeapPtr), 64],
          [widen(KernelWindow.CompilerStatic), widen(KernelWindow.CompilerStaticBits)],
          [widen(KernelWindow.CompilerHeap), widen(KernelWindow.CompilerHeapBits)],
        ];
        let previousEnd = dataFloor;
        for (const [origin, bits] of regions) {
          if (origin < previousEnd || origin + bits > imageLimit) {
            fail("编译器地址重叠，或越出核心 0 的映像");
          }
          const shifted = origin + addressSlot;
          if (shifted < windowOrigin || shifted + bits > windowLimit) {
            fail("错开后的编译器地址不在内核窗口内");
          }
          previousEnd = origin + bits;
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
        if (widen(CompatSpaceBytes) * widen(BitsPerByte) !== widen(CompatTailBits)) {
          fail("兼容尾区的位数和 CompatSpaceBytes × 8 不一致");
        }
        if (stageOrigin + widen(KernelWindow.ImageStageBits) > widen(LineBits)) {
          fail("映像暂存越出地址线");
        }
        /*
         * 映射区从最后一颗核心的窗口终点开始，到 MapEndBits 为止。
         * 后面 CompatTailBits 是兼容尾区，字体和 mmap 都不进那里。
         * 入口划给客核心的跨度必须小于一槽，最后一颗客核心才碰不到映射区。
         */
        const taskPoolOrigin = widen(Machine.TaskPoolOriginBits);
        const taskPoolLimit = widen(Machine.TaskPoolLimitBits);
        const taskPoolUsableOrigin = widen(Machine.TaskPoolUsableOriginBits);
        const stageScratch = widen(Machine.ImageStageScratchBits);
        const mapEnd = widen(MapEndBits);
        const mapArenaEnd = widen(Machine.MapArenaEndBits);
        const fontBits = widen(FontFileOctets) * widen(BitsPerByte);
        const granted = windowLimit - windowOrigin;
        if (ramBits !== mapEnd + widen(CompatTailBits) || mapEnd <= arenaOrigin) {
          fail("兼容尾区没有接在映射区后面");
        }
        if (mapArenaEnd < arenaOrigin || mapArenaEnd > mapEnd) {
          fail("映射区终点不在核心窗口和兼容尾区之间");
        }
        if (arenaOrigin <= windowLimit) {
          fail("映射区压到内核窗口");
        }
        if (granted >= slotBits) {
          fail("入口划定的跨度盖过了下一颗核心");
        }
        const lastGuest = dataFloor + (widen(OfficialCoreCount) - 1) * slotBits + granted;
        if (lastGuest > arenaOrigin || mapArenaEnd < arenaOrigin + fontBits) {
          fail("映射区放不下一份最大的字体文件，或最后一颗核心写了进去");
        }
        if (taskPoolOrigin !== mapArenaEnd || taskPoolLimit !== mapEnd) {
          fail("任务池没有接在映射区之后、兼容尾区之前");
        }
        if (widen(Machine.TaskPoolBits) < widen(Machine.LargeRegionBits)) {
          fail("任务池放不下一个 large region");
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
        if (taskPoolUsableOrigin > taskPoolLimit) {
          fail("映像暂存与装入缓存越过任务池终点");
        }
        if (taskPoolLimit > mapEnd) {
          fail("任务池越过兼容尾区起点");
        }
        /*
         * 任务表、VFS、终端格子都由 MachineSpec 派生。
         * 这里只核对生成值彼此接得上，并且停在编译器栈之前。
         */
        const stackOffset = widen(KernelWindow.CompilerStack) - dataFloor;
        const stack2 = widen(KernelWindow.CompilerStack) + resident * slotBits;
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
        if (consoleArenaEnd > stack2 || consoleArenaEnd > windowLimit) {
          fail("控制台动态区写进了编译器栈");
        }
        if (stackOffset <= 0) {
          fail("编译器栈不在数据下限之上");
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
        /* 请求路径在调用者窗口 +16384，8192 个八位组，停在编译器栈之前，也躲开 +12288 的调用帧。 */
        const pathAt = widen(16384);
        const pathEnd = pathAt + widen(64 + 8192 * 8);
        if (pathAt <= widen(12288) || pathEnd >= stackOffset) {
          fail("请求路径压到调用帧或编译器栈");
        }
        /* 读写字节在路径之后。一次 262144 个八位组，停在编译器栈之前。 */
        const byteAt = widen(131072);
        const byteEnd = byteAt + widen(262144 * 8);
        if (byteAt <= pathEnd || byteEnd >= stackOffset) {
          fail("读写字节压到路径或编译器栈");
        }
        let userCore = resident + 1;
        const coreCount = widen(OfficialCoreCount);
        while (userCore < coreCount) {
          const origin = dataFloor + userCore * slotBits;
          const poolEnd = origin + slotBits;
          const stack = widen(KernelWindow.CompilerStack) + userCore * slotBits;
          const next = userCore + 1 === coreCount ? arenaOrigin : dataFloor + (userCore + 1) * slotBits;
          const imageEnd = origin + span;
          if (imageEnd <= stack || poolEnd !== next) {
            fail("用户核的堆池没有停在下一颗核心之前");
          }
          userCore += 1;
        }
      }
    }
  }
}
