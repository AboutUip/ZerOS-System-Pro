/**
 * @module ZerOS.Hardware.Cpu.IrqStackWitness
 * @description 记录真实 IRQ 换栈，不预置次数
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只收 NativeCore 在进入、返回、拒绝时交来的栈指针。
 * 不决定何时注入中断，也不改线程栈。
 * 次数从 0 开始，只有对应路径真的走到才加一。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 记录
 *   2. 读取
 */

/* -------------------------------------------------------------------------- */
/* 1. 记录                                                                     */
/* -------------------------------------------------------------------------- */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      export interface IrqStackSample {
        readonly cpu: number;
        /** 进入前的线程栈指针，字节地址。 */
        readonly threadSp: string;
        /** 切到 IRQ 帧之后的栈指针，字节地址。 */
        readonly irqSp: string;
        /** 该核 irqStackTop，字节地址。 */
        readonly irqTop: string;
        /** 返回后恢复的线程栈指针。还没返回时为空。 */
        readonly threadSpAfter: string;
        /** 宿主写回之后，编译器栈指针字和进入前相同。 */
        readonly canarySame: boolean;
      }

      const enters = new Array<number>(8).fill(0);
      const returns = new Array<number>(8).fill(0);
      const canaryMiss = new Array<number>(8).fill(0);
      const rejectFrameOpen = new Array<number>(8).fill(0);
      const rejectSyscall = new Array<number>(8).fill(0);
      const rejectPartial = new Array<number>(8).fill(0);
      /** 第一次 syscall 拒绝时的线程 RSP。还没拒绝过是空。 */
      const syscallRejectRsp = new Array<bigint | null>(8).fill(null);
      /** 这次拒绝发生时，该核已经进入过几次。还没拒绝过是空。 */
      const syscallRejectEnters = new Array<number | null>(8).fill(null);
      /** 这次拒绝发生时，该核已经返回过几次。 */
      const syscallRejectReturns = new Array<number | null>(8).fill(null);
      /** 这次拒绝发生时的 canaryMiss。拒绝本身不加这一格。 */
      const syscallRejectCanary = new Array<number | null>(8).fill(null);
      const openThread = new Array<bigint | null>(8).fill(null);
      const openIrq = new Array<bigint | null>(8).fill(null);
      const openTop = new Array<bigint | null>(8).fill(null);
      const samples: IrqStackSample[] = [];

      function hex(value: bigint): string {
        return `0x${value.toString(16)}`;
      }

      /** 已经把 GPR 收进影子、并且 RSP 改到 IRQ 帧上。 */
      export function noteIrqEnter(cpu: number, threadSp: bigint, irqSp: bigint, irqTop: bigint): void {
        if (cpu < 0 || cpu >= 8) {
          return;
        }
        enters[cpu] = (enters[cpu] ?? 0) + 1;
        if (partialRejectRsp[cpu] !== null && partialEnterRsp[cpu] === null) {
          partialEnterRsp[cpu] = threadSp;
        }
        openThread[cpu] = threadSp;
        openIrq[cpu] = irqSp;
        openTop[cpu] = irqTop;
      }

      /**
       * 返回路径把 RSP 装回进入前的值。
       * canarySame 由返回路径在宿主写回编译器栈指针字之后算好。
       * 为假表示写回后这一字仍和进入前不同。
       */
      export function noteIrqReturn(cpu: number, threadSp: bigint, canarySame: boolean): void {
        if (cpu < 0 || cpu >= 8) {
          return;
        }
        returns[cpu] = (returns[cpu] ?? 0) + 1;
        if (!canarySame) {
          canaryMiss[cpu] = (canaryMiss[cpu] ?? 0) + 1;
        }
        const before = openThread[cpu] ?? null;
        const irqSp = openIrq[cpu] ?? null;
        const top = openTop[cpu] ?? null;
        if (before === null || irqSp === null || top === null || before !== threadSp) {
          canaryMiss[cpu] = (canaryMiss[cpu] ?? 0) + 1;
        }
        if (samples.length < 8 && before !== null && irqSp !== null && top !== null) {
          samples.push({
            cpu,
            threadSp: hex(before),
            irqSp: hex(irqSp),
            irqTop: hex(top),
            threadSpAfter: hex(threadSp),
            canarySame: canarySame && before === threadSp,
          });
        }
        openThread[cpu] = null;
        openIrq[cpu] = null;
        openTop[cpu] = null;
      }

      /** 影子没抄完就被拒绝时的线程 RSP。还没拒绝过是空。 */
      const partialRejectRsp = new Array<bigint | null>(8).fill(null);
      /** 这次拒绝之后，下一次真正进入前的线程 RSP。 */
      const partialEnterRsp = new Array<bigint | null>(8).fill(null);

      /**
       * 这一次本该注入，但帧还开着、系统调用未返回，或影子还没写完。不改 RSP。
       * partial 可以带上当时的线程 RSP，用来和下一次进入前的 RSP 对照。
       */
      export function noteIrqReject(
        cpu: number,
        reason: "frame-open" | "syscall" | "partial",
        threadSp?: bigint,
      ): void {
        if (cpu < 0 || cpu >= 8) {
          return;
        }
        if (reason === "frame-open") {
          rejectFrameOpen[cpu] = (rejectFrameOpen[cpu] ?? 0) + 1;
          return;
        }
        if (reason === "syscall") {
          rejectSyscall[cpu] = (rejectSyscall[cpu] ?? 0) + 1;
          /* 只留第一次。RSP 是拒绝当时的线程栈，这条路径还没有改它。 */
          if (syscallRejectRsp[cpu] === null) {
            if (threadSp !== undefined) {
              syscallRejectRsp[cpu] = threadSp;
            }
            syscallRejectEnters[cpu] = enters[cpu] ?? 0;
            syscallRejectReturns[cpu] = returns[cpu] ?? 0;
            syscallRejectCanary[cpu] = canaryMiss[cpu] ?? 0;
          }
          return;
        }
        rejectPartial[cpu] = (rejectPartial[cpu] ?? 0) + 1;
        if (threadSp !== undefined && partialRejectRsp[cpu] === null) {
          partialRejectRsp[cpu] = threadSp;
        }
      }

      /* -------------------------------------------------------------------- */
      /* 2. 读取                                                               */
      /* -------------------------------------------------------------------- */

      export function irqStackWitness(): {
        readonly enters: readonly number[];
        readonly returns: readonly number[];
        readonly canaryMiss: readonly number[];
        readonly rejectFrameOpen: readonly number[];
        readonly rejectSyscall: readonly number[];
        readonly rejectPartial: readonly number[];
        /** 系统调用回复未写回时拒绝的那次线程 RSP。没有拒绝过是空串。 */
        readonly syscallRejectRsp: readonly string[];
        /** 上述拒绝发生时已经记下的进入次数。没有拒绝过是 -1。 */
        readonly syscallRejectEnters: readonly number[];
        /** 上述拒绝发生时已经记下的返回次数。没有拒绝过是 -1。 */
        readonly syscallRejectReturns: readonly number[];
        /** 上述拒绝发生时的 canaryMiss。没有拒绝过是 -1。 */
        readonly syscallRejectCanary: readonly number[];
        /** 影子没抄完时拒绝的那次线程 RSP。没有拒绝过是空串。 */
        readonly partialRejectRsp: readonly string[];
        /** 拒绝之后下一次进入前的线程 RSP。还没进入是空串。 */
        readonly partialEnterRsp: readonly string[];
        /** 上面两格都有值，并且相等。 */
        readonly partialRspSame: readonly boolean[];
        readonly samples: readonly IrqStackSample[];
      } {
        const rejectRsp = partialRejectRsp.map((value) => (value === null ? "" : hex(value)));
        const enterRsp = partialEnterRsp.map((value) => (value === null ? "" : hex(value)));
        const same = partialRejectRsp.map((rejected, index) => {
          const entered = partialEnterRsp[index] ?? null;
          return rejected !== null && entered !== null && rejected === entered;
        });
        return {
          enters: enters.slice(),
          returns: returns.slice(),
          canaryMiss: canaryMiss.slice(),
          rejectFrameOpen: rejectFrameOpen.slice(),
          rejectSyscall: rejectSyscall.slice(),
          rejectPartial: rejectPartial.slice(),
          syscallRejectRsp: syscallRejectRsp.map((value) => (value === null ? "" : hex(value))),
          syscallRejectEnters: syscallRejectEnters.map((value) => value ?? -1),
          syscallRejectReturns: syscallRejectReturns.map((value) => value ?? -1),
          syscallRejectCanary: syscallRejectCanary.map((value) => value ?? -1),
          partialRejectRsp: rejectRsp,
          partialEnterRsp: enterRsp,
          partialRspSame: same,
          samples: samples.slice(),
        };
      }
    }
  }
}
