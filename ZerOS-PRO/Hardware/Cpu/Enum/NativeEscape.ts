/**
 * @module ZerOS.Hardware.Cpu.NativeEscape
 * @description 0F 3F 后面的 ZerOS 操作编号
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 编号与 NativeOpcodeRegistry 的 0F 3F 行一致。
 * 这些编号不是 ZPB1 文件里的指令编号。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 编号
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      /** 把本核心编号写入后面那个寄存器。客核心可以执行。 */
      export const NativeEscapeCore = 1;

      /** 取得监督权。没有寄存器字节。已经有监督核时失败。客核心不能执行。 */
      export const NativeEscapeGate = 2;

      /**
       * 把第二个寄存器里的整数放进第一个寄存器所指的核心。
       * 两个都是寄存器编号，不是要传递的整数。客核心不能执行。
       */
      export const NativeEscapePass = 3;

      /** 取出本核心保持位。先写有没有，再写值。客核心不能执行。 */
      export const NativeEscapeTake = 4;

      /**
       * 系统调用。第一个寄存器接收回复，第二个寄存器提供服务号。
       * 客核心可以执行。回复不写入 ZAP 寄存器。
       */
      export const NativeEscapeSvc = 5;

      /** 调度寄存器里的那颗核心。客核心不能执行。 */
      export const NativeEscapeSchedule = 6;

      /** 卸下寄存器里的那颗核心。客核心不能执行。 */
      export const NativeEscapeRelease = 7;

      /** 划定可访问范围。依次是核心、起点、长度。客核心不能执行。 */
      export const NativeEscapeBound = 8;

      /** 把本核心的时间片设为寄存器里的条数。客核心可以执行。 */
      export const NativeEscapeSlice = 9;

      /** 停在下一条。没有寄存器字节。客核心可以执行。 */
      export const NativeEscapeYield = 10;

      /**
       * 查询。依次是结果寄存器、座位、字段、下标。
       * 这一条只完成座位 1。客核心只能查协议允许的字段。
       */
      export const NativeEscapeQuery = 11;

      /** 装入程序。依次是核心、位地址、八位组长度。客核心不能执行。 */
      export const NativeEscapeInstall = 12;

      /** 把核心抄进槽。依次是核心、槽号。客核心不能执行。 */
      export const NativeEscapeCapture = 13;

      /** 把槽放回核心。依次是核心、槽号。客核心不能执行。 */
      export const NativeEscapeRestore = 14;

      /** 设置核心的 Hz。依次是核心、频率。客核心不能执行。 */
      export const NativeEscapeHertz = 15;

      /**
       * 把动态库接到已有序列末尾。
       * 依次是结果、核心、位地址、八位组长度。结果是入口编号，写入原生寄存器。
       */
      export const NativeEscapeAttach = 16;

      /** 把颜色目标交出去。没有寄存器字节。客核心不能执行。 */
      export const NativeEscapePresent = 17;

      /** 画一个封闭点阵字形。依次是横坐标、纵坐标、码位、前景、背景。客核心不能执行。 */
      export const NativeEscapeCharacter = 18;

      /**
       * 固定功能绘制。依次是结果、操作码、四个二进制 64 位型。
       * 结果写入原生寄存器。客核心不能执行。
       */
      export const NativeEscapeAccel = 19;

      /** 交换扩展口上的 8 个八位组。结果写回第三个寄存器。客核心不能执行。 */
      export const NativeEscapeExchange = 20;

      /** 按句柄把扩展口上的字节写入位地址。结果写入第一个寄存器。客核心不能执行。 */
      export const NativeEscapeCarry = 21;

      /** 读扩展口状态。结果写入第一个寄存器。客核心不能执行。 */
      export const NativeEscapePortState = 22;

      /** 读扩展口的一个标识字符。结果写入第一个寄存器。客核心不能执行。 */
      export const NativeEscapePortChar = 23;

      /** 读扩展口的一个字段八位组。结果写入第一个寄存器。客核心不能执行。 */
      export const NativeEscapePortByte = 24;

      /** 把扩展口句柄映射进线性位元。结果是起始位地址。客核心不能执行。 */
      export const NativeEscapeMap = 25;

      /** 卸下映射。没有结果寄存器。客核心不能执行。 */
      export const NativeEscapeUnmap = 26;

      /** 按毫秒等待。核心保持执行中。客核心可以执行。 */
      export const NativeEscapeDwell = 27;

      /** 取出入站整数。先写有没有，再写值。客核心不能执行。 */
      export const NativeEscapeInbox = 28;

      /** 把扩展口上已经准备好的应答写入位地址。结果写入第一个寄存器。客核心不能执行。 */
      export const NativeEscapeFill = 29;

      /**
       * 让一颗已停止的核心进入兼容任务。三个寄存器：核心、描述符位地址、描述符八位组数。
       * 描述符必须是 32 个八位组。客核心不能执行。全机同时只能有一份。
       */
      export const NativeEscapeAdmit = 30;

      /**
       * 把一段请求交给扩展口，应答写回另一段位地址。
       * 六个寄存器：结果、口、请求位地址、请求长度、应答位地址、应答上限。
       * 请求里的字节是该口领域协议的事。客核心不能执行。
       */
      export const NativeEscapeOffer = 31;

      /** 设置目标核当前调度任务的 tag。两个寄存器：核心、任务下标。 */
      export const NativeEscapeTag = 32;

      /** 带 tag 的延迟回复。三个寄存器：核心、tag、值。 */
      export const NativeEscapePassTask = 33;

      /** 从 IRQ 256 B 帧返回。一个寄存器：帧位地址。 */
      export const NativeEscapeTrapReturn = 34;

      /** 允许宿主在指令边界投递 timer。一个寄存器：stackTopBits；返回 0/-errno。 */
      export const NativeEscapeTrapArm = 35;

      /** 停止宿主 timer 投递。没有寄存器字节。 */
      export const NativeEscapeTrapDisarm = 36;

      /** 按 BSP record 启动 AP。一个寄存器：recordBits；返回 0/-errno。 */
      export const NativeEscapeApBoot = 37;

      /** register a straight-line ZAP trap body. result, core, vector, address, length. Gate only. */
      export const NativeEscapeZapTrapLoad = 38;

      /** arm a target ZAP core timer. result, core, intervalMs. Gate only. */
      export const NativeEscapeZapTrapArm = 39;

      /** disarm a target ZAP core timer. result, core. Gate only. */
      export const NativeEscapeZapTrapDisarm = 40;

      /** send one IPI to a target ZAP core. result, core, vector, payload. Gate only. */
      export const NativeEscapeIpiSend = 41;

      /** host online mask. result. Gate only. */
      export const NativeEscapeOnlineMask = 42;

      /** target ZAP core trap stats. result, core. Gate only. */
      export const NativeEscapeZapTrapStats = 43;

      /** start one AP by core + record. result, core, record. Gate only. */
      export const NativeEscapeApBootCore = 44;

      /** start one installed AP without a guest record. result, core. Gate only. */
      export const NativeEscapeApBootDirect = 45;

      /** read TVBR sysreg #0. result. K-only. */
      export const NativeEscapeTvbrGet = 46;

      /** write TVBR sysreg #0. result, baseBits. K-only. */
      export const NativeEscapeTvbrSet = 47;

      /** M2b: mask one CPU IMR line. result, line. K-only. */
      export const NativeEscapeIrqMask = 48;

      /** M2b: unmask one CPU IMR line. result, line. K-only. */
      export const NativeEscapeIrqUnmask = 49;

      /** M2b: EOI one active external line. result, line. K-only. */
      export const NativeEscapeIrqEoi = 50;

      /** M2b: read CPU-local IRQ_NEST. result. K-only. */
      export const NativeEscapeIrqNesting = 51;

      /** read the per-(cpu,line) wait generation. result, line. K-only. */
      export const NativeEscapeIrqWaitGeneration = 52;

      /** arm one waiter. result, line, task, token, generation. K-only. */
      export const NativeEscapeIrqWaitArm = 53;

      /** cancel one waiter. result, waiterId. K-only. */
      export const NativeEscapeIrqWaitCancel = 54;

      /** complete a line and return the first woken task. result, line. K-only. */
      export const NativeEscapeIrqWaitComplete = 55;

      /** count armed waiters on this (cpu,line). result, cpu, line. K-only. */
      export const NativeEscapeIrqWaitActive = 56;

      /** take one completed waiter. result, cpu, line. K-only. */
      export const NativeEscapeIrqWaitTake = 57;

      /** L2-0: load from the 32 KiB LockSharedPage SAB. dest, byteOffset. K-only. */
      export const NativeEscapeSmpLoad = 58;
      /** L2-0: store to the LockSharedPage SAB. byteOffset, value. K-only. */
      export const NativeEscapeSmpStore = 59;
      /** L2-0: CAS on the LockSharedPage SAB. status, byteOffset, expected, desired. */
      export const NativeEscapeSmpCas = 60;
      /** L2-0: fetchAdd on the LockSharedPage SAB. old, byteOffset, delta. */
      export const NativeEscapeSmpAdd = 61;

      /**
       * 成块搬运。四个寄存器：结果、目的位地址、源位地址、八位组个数。
       * 个数为 0 时结果是 0。个数为负或大于 268435456 时结果是 -22，不写存储。
       * 否则一条指令搬完这个个数。客核心可以执行。搬完停在下一条。
       */
      export const NativeEscapeMove = 62;

      /**
       * 两个 n 字序列的学校乘法。五个寄存器：结果、目的位地址、左位地址、右位地址、字数。
       * 每个字是 64 位，相邻字相隔 64 位。目的写 2n 个字，第 k 个字是所有 i+j=k 的低 64 位乘积之和。
       * 字数为 0 时结果是 0。字数为负或大于 32 时结果是 -22，不写存储。客程序可以写。
       */
      export const NativeEscapeProd = 64;

      /**
       * 标量乘上一段字再加进目的。五个寄存器：结果、目的位地址、标量、源位地址、字数。
       * 目的第 i 个字加上标量与源第 i 个字的低 64 位乘积。字数 0 到 4096。
       * 字数为负或更大时结果是 -22，不写存储。客程序可以写。
       */
      export const NativeEscapeMac = 65;

      /**
       * 按字异或。四个寄存器：结果、目的位地址、源位地址、字数。
       * 目的第 i 个字异或源第 i 个字。字数 0 到 4096。超出时结果是 -22。客程序可以写。
       */
      export const NativeEscapeWxor = 66;

      /**
       * 把一段八位组展开成 32 位格子和 64 位属性。
       * 六个寄存器：结果、格子位地址、属性位地址、源位地址、属性值、个数。
       * 个数为 0 时结果是 0。个数为负或大于 268435456 时结果是 -22，不写存储。
       * 客程序可以写。一条指令做完再回到调度。
       */
      export const NativeEscapeSpread = 67;

      /**
       * 把同一个八位组的低 8 位写 count 次。
       * 四个寄存器：结果、目的位地址、值、个数。
       * 个数为 0 时结果是 0。个数为负或大于 268435456 时结果是 -22，不写存储。
       * 客程序可以写。一条指令做完再回到调度。
       */
      export const NativeEscapeRepeat = 68;

      /**
       * 数连续落在闭区间里的八位组。
       * 五个寄存器：结果、源位地址、个数、下界、上界。
       * 下界或上界不在 0 到 255，或个数非法时结果是 -22，不改存储。
       * 下界大于上界时结果是 0。客程序可以写。
       */
      export const NativeEscapeSpan = 69;

      /**
       * ZCP3 scanv。五个寄存器：结果、源位地址、八位组个数、12 字状态位地址、needle。
       * 结果 0 表示成功；-22 INVALID、-75 OVERFLOW，状态不变。客程序可以写。
       */
      export const NativeEscapeScanv = 70;

      /**
       * ZCP3 memory::compare。四个寄存器：结果、左位地址、右位地址、八位组个数。
       * 按无符号八位组字典序返回 -1 / 0 / 1；非法个数返回 -22，地址未对齐停机。
       */
      export const NativeEscapeCompare = 71;

      /**
       * memory::sum16。四个寄存器：结果、源位地址、八位组个数、无符号 64 位 seed。
       * 返回折叠后的单补码 16 位校验和累加值（0..65535）。客程序可以写。
       */
      export const NativeEscapeSum16 = 0x48;

      /**
       * 数组元素位地址。三个寄存器字节：结果、数组、下标。
       * 结果字节的第 7 位为 0 时，越界把 rax 写成 -1 并停止；为 1 时不停止，把 rdi（ZAP 的 r1）写成 0 或 1。
       * 客核心可以执行。空指针停止且不改寄存器。成功才把元素位地址写入结果。
       */
      export const NativeEscapeAidx = 63;

      /**
       * 这条转义后面固定有几个寄存器编号。
       * 没有计数字节。未登记的编号返回空，调用方必须失败且不改指令指针。
       */
      export function nativeEscapeArity(opcode: number): number | null {
        if (opcode === NativeEscapeGate || opcode === NativeEscapeYield || opcode === NativeEscapePresent || opcode === NativeEscapeTrapDisarm) {
          return 0;
        }
        if (
          opcode === NativeEscapeCore
          || opcode === NativeEscapeSchedule
          || opcode === NativeEscapeRelease
          || opcode === NativeEscapeSlice
          || opcode === NativeEscapeDwell
          || opcode === NativeEscapeTrapReturn
          || opcode === NativeEscapeOnlineMask
          || opcode === NativeEscapeTvbrGet
          || opcode === NativeEscapeIrqNesting
        ) {
          return 1;
        }
        if (
          opcode === NativeEscapePass
          || opcode === NativeEscapeTake
          || opcode === NativeEscapeSvc
          || opcode === NativeEscapeCapture
          || opcode === NativeEscapeRestore
          || opcode === NativeEscapeHertz
          || opcode === NativeEscapePortState
          || opcode === NativeEscapeUnmap
          || opcode === NativeEscapeInbox
          || opcode === NativeEscapeTag
          || opcode === NativeEscapeTrapArm
          || opcode === NativeEscapeApBoot
          || opcode === NativeEscapeApBootDirect
          || opcode === NativeEscapeTvbrSet
          || opcode === NativeEscapeZapTrapDisarm
          || opcode === NativeEscapeZapTrapStats
          || opcode === NativeEscapeIrqMask
          || opcode === NativeEscapeIrqUnmask
          || opcode === NativeEscapeIrqEoi
          || opcode === NativeEscapeIrqWaitCancel
          || opcode === NativeEscapeSmpLoad
          || opcode === NativeEscapeSmpStore
        ) {
          return 2;
        }
        if (
          opcode === NativeEscapeBound
          || opcode === NativeEscapeInstall
          || opcode === NativeEscapeExchange
          || opcode === NativeEscapePortChar
          || opcode === NativeEscapeAdmit
          || opcode === NativeEscapePassTask
          || opcode === NativeEscapeZapTrapArm
          || opcode === NativeEscapeApBootCore
          || opcode === NativeEscapeIrqWaitGeneration
          || opcode === NativeEscapeIrqWaitComplete
          || opcode === NativeEscapeIrqWaitActive
          || opcode === NativeEscapeIrqWaitTake
          || opcode === NativeEscapeSmpAdd
        ) {
          return 3;
        }
        if (opcode === NativeEscapeZapTrapLoad) {
          return 5;
        }
        if (opcode === NativeEscapeOnlineMask) {
          return 1;
        }
        if (
          opcode === NativeEscapeQuery
          || opcode === NativeEscapeAttach
          || opcode === NativeEscapePortByte
          || opcode === NativeEscapeMap
          || opcode === NativeEscapeFill
          || opcode === NativeEscapeIpiSend
          || opcode === NativeEscapeSmpCas
          || opcode === NativeEscapeMove
          || opcode === NativeEscapeRepeat
          || opcode === NativeEscapeCompare
          || opcode === NativeEscapeSum16
          || opcode === NativeEscapeWxor
        ) {
          return 4;
        }
        if (
          opcode === NativeEscapeCharacter
          || opcode === NativeEscapeSpan
          || opcode === NativeEscapeScanv
          || opcode === NativeEscapeProd
          || opcode === NativeEscapeMac
        ) {
          return 5;
        }
        if (opcode === NativeEscapeAccel || opcode === NativeEscapeCarry || opcode === NativeEscapeOffer
          || opcode === NativeEscapeIrqWaitArm || opcode === NativeEscapeSpread) {
          return 6;
        }
        return null;
      }
    }
  }
}
