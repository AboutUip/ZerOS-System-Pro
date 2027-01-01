/**
 * @module ZerOS.Hardware.Clock.TimerDevice
 * @description 客机可见的每核单调定时器
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 上电后提供一块寄存器：每核一条 64 位单调计数读口，加一个绝对比较器。
 * 同一块上的 CLOCK_REALTIME 是当前单调纳秒加上一个有符号偏移。
 * 偏移上电为 0，所以两只钟一开始读数相同。写偏移不改单调计数，也不改已经 Set 的绝对期限。
 * 计数和实时钟每次都读同一时间源，不在设备里累加，因此不会另长出一只会漂移的钟。
 * 默认 tickless。固定 tick 只有这一核的 MODE 被写成调试值才生效，
 * 并且用一次除法赶上期限，不按 1 kHz 睡眠或空转。
 * 启动时读 MachineSpec 的时间源、Hz 和确定性 seed。缺字段或越界就失败，不改用另一套钟。
 * seed 只被记住。单调计数仍读时间源，不因为换 seed 跳到另一条时间轴。
 * 不做 utime/stime，不发 IPI，也不坐上主板。
 * 到期且仍武装时，电平为高，交给创建时传入的通知。取消或未到期时为低。
 * 协议向量留在只读寄存器里。这里不创建中断控制器，也不把向量送进客程序。
 *
 * ---------------------------------------------------------------------------
 * 概念分层
 * ---------------------------------------------------------------------------
 * 时间源是 HostClock.nowNs 的那条单调纳秒。测试台可以换读口，单位仍是纳秒。
 * 规格里的 Hz 描述这只计数器，不把它改成调试节拍。seed 不进入采样。
 * 比较器保存绝对 deadline，只和单调纳秒比。实时钟的偏移不能让期限提前或推迟。
 * 停止只挡住报告，不把 deadline 改成剩余时间。
 * 到点是 STATUS.Pending。电平为高当且仅当某一核武装、未停止、并且 Pending。
 * 向量号在只读 VECTOR 里。电平交给座位，由已经存在的 ZIRQ2 登记。本文件不把它送进核心。
 * 偏移全设备一份，不随 CoreSelect 分成每核一只钟。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 宿主睡眠
 *   3. createTimerDevice
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as ConfigRoot } from "../Config/ClockConfig";
import { ZerOS as RegisterRoot } from "../Enum/TimerRegister";
import { ZerOS as ModeRoot } from "../Enum/TimerMode";
import { ZerOS as CommandRoot } from "../Enum/TimerCommand";
import { ZerOS as StatusRoot } from "../Enum/TimerStatus";
import { ZerOS as FaultRoot } from "../Enum/MmioFault";
import { ZerOS as ClockRoot } from "../Bootstrap/HostClock";
import { ZerOS as SpecRoot } from "../Structure/ClockSpec";
import type { ZerOS as CoreRoot } from "../Structure/CoreTimer";
import type { ZerOS as DeviceRoot } from "../Structure/TimerDevice";
import type { ZerOS as MmioRoot } from "../Structure/MmioResult";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Clock {
      const ZclkMagic = ConfigRoot.Hardware.Clock.ZclkMagic;
      const ZclkVersion = ConfigRoot.Hardware.Clock.ZclkVersion;
      const TimerVector = ConfigRoot.Hardware.Clock.TimerVector;
      const IrqLine = ConfigRoot.Hardware.Clock.IrqLine;
      /** 宿主定时器能一次睡下的最长毫秒。更远的期限醒来后再约，不在这里空转。 */
      const HostWakeCeilMs = 2147483647;
      /** 纳秒换成毫秒时的除数。和 HostClock 的毫秒刻度是同一个 1_000_000。 */
      const NanosPerMilli = 1000000n;
      const CoreCount = ConfigRoot.Hardware.Clock.CoreCount;
      const U32Max = ConfigRoot.Hardware.Clock.U32Max;
      const U64Max = ConfigRoot.Hardware.Clock.U64Max;
      const HalfBits = ConfigRoot.Hardware.Clock.HalfBits;
      const WordBytes = ConfigRoot.Hardware.Clock.WordBytes;
      const MmioBits = ConfigRoot.Hardware.Clock.MmioBits;
      const BlockOrigin = ConfigRoot.Hardware.Clock.BlockOrigin;
      const RegisterBytes = ConfigRoot.Hardware.Clock.RegisterBytes;
      const FixedTickPeriodNs = ConfigRoot.Hardware.Clock.FixedTickPeriodNs;
      const TimerRegister = RegisterRoot.Hardware.Clock.TimerRegister;
      const TimerMode = ModeRoot.Hardware.Clock.TimerMode;
      const TimerCommand = CommandRoot.Hardware.Clock.TimerCommand;
      const TimerStatus = StatusRoot.Hardware.Clock.TimerStatus;
      const MmioFault = FaultRoot.Hardware.Clock.MmioFault;
      const readHostNow = ClockRoot.Hardware.Clock.nowNs;
      const readClockSpec = SpecRoot.Hardware.Clock.readClockSpec;
      const readPublishedClockSpec = SpecRoot.Hardware.Clock.readPublishedClockSpec;
      const devicePrefix = "[ZerOS.Hardware.Clock.TimerDevice]";
      /** 有符号 64 位的模。补码高半字靠它从无符号半字收回负数，不是另一条时间轴。 */
      const OffsetSpan = U64Max + 1n;
      const OffsetSign = OffsetSpan >> 1n;

      type CoreTimer = CoreRoot.Hardware.Clock.CoreTimer;
      type MmioResult = MmioRoot.Hardware.Clock.MmioResult;
      type TimerOptions = DeviceRoot.Hardware.Clock.TimerOptions;

      /* ------------------------------------------------------------------ */
      /* 2. 宿主睡眠                                                         */
      /* ------------------------------------------------------------------ */

      /**
       * 节点上的定时器句柄带 unref，页面里的句柄是数字。
       * 自检设了还没到的期限就不能被这个句柄挂住进程。浏览器里没有 unref，句柄到点仍会回来。
       */
      function releaseHostWake(handle: ReturnType<typeof setTimeout>): void {
        const value: unknown = handle;
        if (typeof value !== "object" || value === null || !("unref" in value)) {
          return;
        }
        const unref: unknown = value.unref;
        if (typeof unref !== "function") {
          return;
        }
        unref.call(value);
      }

      /** 把还差的纳秒收成一次宿主睡眠。不足 1 毫秒也只约 1 毫秒，醒来再看，不空转。 */
      function wakeDelayMs(gap: bigint): number {
        if (gap <= 0n) {
          return 1;
        }
        const whole = gap / NanosPerMilli;
        const capped = whole > BigInt(HostWakeCeilMs) ? HostWakeCeilMs : Number(whole);
        let delay = capped;
        if (gap % NanosPerMilli !== 0n && delay < HostWakeCeilMs) {
          delay += 1;
        }
        if (delay < 1) {
          return 1;
        }
        return delay;
      }

      /* ------------------------------------------------------------------ */
      /* 3. 设备                                                             */
      /* ------------------------------------------------------------------ */

      function fail(message: string): never {
        throw new Error(`${devicePrefix} ${message}`);
      }

      function low32(value: bigint): number {
        return Number(value & BigInt(U32Max)) >>> 0;
      }

      function high32(value: bigint): number {
        return Number((value >> BigInt(HalfBits)) & BigInt(U32Max)) >>> 0;
      }

      /** 两个已对齐的半字拼回绝对纳秒。半字在写入时已经收成无符号 32 位。 */
      function join(lo: number, hi: number): bigint {
        return (BigInt(hi) << BigInt(HalfBits)) | BigInt(lo);
      }

      /**
       * 上电复位的一块定时器。
       * 每颗核都是 tickless、未武装、期限 0。计数不在复位时采样，免得无故读时间。
       * 默认读口是 HostClock.nowNs，和调度 deadline 用的是同一函数，不另记起点。
       * 规格在造核之前读完。失败时还没有采样，也不会退回到另一套 Hz 或 seed。
       */
      export function createTimerDevice(options?: TimerOptions): DeviceRoot.Hardware.Clock.TimerDevice {
        /* 最后一个字必须落在配置给出的块长里。两边都按字距算，这里防止表和块长各改各的。 */
        const blockEnd = TimerRegister.OffsetHi + WordBytes;
        if (blockEnd !== RegisterBytes) {
          fail("register block does not match the config size");
        }
        if (FixedTickPeriodNs <= 0n) {
          fail("fixed tick period is not positive");
        }
        /*
         * 不传 clock 就读草案里的那一段。传了就只核这一段，不用文件里的值填缺的字段。
         * 读出来的 Hz 和 seed 留在设备上。采样函数不看它们。
         */
        const spec = options?.clock === undefined ? readPublishedClockSpec() : readClockSpec(options.clock);

        const source = options?.now ?? readHostNow;
        /** 只有真正的 HostClock 才约宿主睡眠。虚拟读口停在测试台手里，不能按墙上的钟去等。 */
        const tracksHost = source === readHostNow;
        const onLevel = options?.onLevel;
        const onLatch = options?.onLatch;
        let powered = true;
        const requested = options?.coreCount ?? CoreCount;
        if (!Number.isInteger(requested) || requested < 1 || requested > CoreCount) {
          fail(`core count must be an integer from 1 to ${String(CoreCount)}`);
        }
        const count = requested;

        function blank(): CoreTimer {
          return {
            mode: TimerMode.Tickless,
            deadline: 0n,
            stageLo: 0,
            stageHi: 0,
            armed: false,
            stopped: false,
            pending: false,
            countLatch: 0n,
            countLatchReady: false,
          };
        }

        const cores: CoreTimer[] = [];
        for (let index = 0; index < count; index += 1) {
          cores.push(blank());
        }
        let selected = BlockOrigin;
        /**
         * 全设备一份有符号偏移。上电是 0。
         * 不放进核状态：换核不能把实时钟拆成两只。
         */
        let signedOffset = 0n;
        /**
         * REALTIME_LO 采样到的整条 64 位。紧接着的 REALTIME_HI 用它。
         * 锁存跟设备走，不跟核走。
         */
        let realtimeLatch = 0n;
        let realtimeLatchReady = false;
        /** 已经交给座位的电平。上电为低：还没有核武装。 */
        let lineHigh = false;
        /** 已经约好的那一次宿主睡眠。虚拟读口不会用它。 */
        let wake: ReturnType<typeof setTimeout> | null = null;
        /** 这次睡眠对着的绝对期限。没有睡眠时是空。 */
        let wakeDeadline: bigint | null = null;

        function coreAt(index: number): CoreTimer {
          const core = cores[index];
          if (core === undefined) {
            fail("core slot is missing");
          }
          return core;
        }

        /**
         * 直接返回时间源的纳秒。
         * 不把读数抬到上次见过的最大值，否则设备和 HostClock 会分成两只钟。
         * seed 不加在这里。换一个 seed 仍是同一条时间轴，只是设备上记住的数不同。
         * Hz 也不拿来缩放。规格里的速率已经核对过，就是这一纳秒计数，不是另一只更慢的钟。
         */
        function sampleNow(): bigint {
          const value = source();
          if (value < 0n || value > U64Max) {
            fail("time source is outside the 64-bit counter");
          }
          return value;
        }

        /**
         * 固定 tick 的下一次绝对期限。
         * late 是现在比旧期限晚了多少。一次除法得到要跨过的拍数，再加一拍，
         * 使新期限严格晚于现在：新值减现在等于「周期减余数」，余数为 0 时就是一整拍。
         * 因此同一次读不会停在过去，下一次读也不必再追这一段。这里不循环、不睡眠。
         * 结果放不进 64 位就停在最大值并解除武装，避免回绕成一个很早的期限。
         */
        function advanceFixed(core: CoreTimer, now: bigint): void {
          const period = FixedTickPeriodNs;
          if (period <= 0n) {
            fail("fixed tick period is not positive");
          }
          const late = now - core.deadline;
          const steps = late / period + 1n;
          const span = steps * period;
          const room = U64Max - core.deadline;
          if (span > room) {
            core.deadline = U64Max;
            core.armed = false;
            return;
          }
          core.deadline += span;
        }

        /**
         * 用当前时间核对这一核。
         * 停止或未武装时不采样：停止期间绝对期限必须原样留下。
         * tickless 到点后只把 Pending 粘住，不改 deadline，所以不会变成周期定时器。
         */
        function evaluate(core: CoreTimer): void {
          if (!core.armed || core.stopped) {
            return;
          }
          /* 比较器用单调纳秒。实时钟多出来的偏移不能让这一拍提前或推迟。 */
          const now = sampleNow();
          if (now < core.deadline) {
            return;
          }
          core.pending = true;
          if (core.mode === TimerMode.Tickless) {
            return;
          }
          advanceFixed(core, now);
        }

        /**
         * 电平跟着已经记下的 Pending，不再次采样。
         * 高的条件是到期且仍武装，并且没有停在停止里。停止期间到点不报告，线保持低。
         */
        function commitLine(): void {
          let high = false;
          for (let index = 0; index < count; index += 1) {
            const core = cores[index];
            if (core === undefined) {
              fail("core slot is missing");
            }
            if (core.armed && !core.stopped && core.pending) {
              high = true;
              break;
            }
          }
          lineHigh = high;
          if (onLevel !== undefined) {
            onLevel(high);
          }
        }

        /** 还没到、或者固定 tick 已经把期限推到下一次的那个绝对纳秒。tickless 的粘住到点不再约。 */
        function nextDeadlineNs(): bigint | null {
          let best: bigint | null = null;
          for (let index = 0; index < count; index += 1) {
            const core = cores[index];
            if (core === undefined) {
              fail("core slot is missing");
            }
            if (!core.armed || core.stopped) {
              continue;
            }
            if (core.pending && core.mode === TimerMode.Tickless) {
              continue;
            }
            if (best === null || core.deadline < best) {
              best = core.deadline;
            }
          }
          return best;
        }

        function clearWake(): void {
          if (wake !== null) {
            clearTimeout(wake);
            wake = null;
          }
        }

        /**
         * 把下一次绝对期限约到宿主上。
         * 已经在睡眠、而且期限没变，就不要清掉重约，否则客机反复读状态会把到点时刻一直往后推。
         * 期限已经落在现在或过去时，先按比较器核对一次，再决定还要不要睡。这里不循环空等。
         */
        function planWake(): void {
          if (!tracksHost) {
            return;
          }
          let next = nextDeadlineNs();
          if (next !== null && next <= sampleNow()) {
            for (let index = 0; index < count; index += 1) {
              const core = cores[index];
              if (core === undefined) {
                fail("core slot is missing");
              }
              evaluate(core);
            }
            commitLine();
            next = nextDeadlineNs();
          }
          if (next === wakeDeadline && (next === null || wake !== null)) {
            return;
          }
          clearWake();
          wakeDeadline = next;
          if (next === null) {
            return;
          }
          const now = sampleNow();
          if (next <= now) {
            return;
          }
          const handle = setTimeout((): void => {
            if (!powered) return;
            wake = null;
            for (let index = 0; index < count; index += 1) {
              const core = cores[index];
              if (core === undefined) {
                fail("core slot is missing");
              }
              evaluate(core);
            }
            publishLevel();
          }, wakeDelayMs(next - now));
          releaseHostWake(handle);
          wake = handle;
        }

        /** 先按 Pending 刷新电平，再为还没到的期限约一次睡眠。 */
        function publishLevel(): void {
          commitLine();
          planWake();
        }

        function readStatus(core: CoreTimer): number {
          /* 先核对，再组字。客机读 STATUS 就是这次有没有到点的观察。电平用同一份 Pending。 */
          evaluate(core);
          let value = 0;
          if (core.armed) {
            value |= TimerStatus.Armed;
          }
          if (core.stopped) {
            value |= TimerStatus.Stopped;
          }
          if (core.pending) {
            value |= TimerStatus.Pending;
          }
          publishLevel();
          return value;
        }

        /**
         * 低半字采样并锁存整值；高半字优先用这颗核自己的锁存。
         * 锁存按核分开，换核读高半字不会拿错另一核的低半字。
         */
        function readCount(core: CoreTimer, high: boolean): number {
          if (!high || !core.countLatchReady) {
            const sample = sampleNow();
            core.countLatch = sample;
            core.countLatchReady = true;
            onLatch?.(false, high32(sample));
          }
          return high ? high32(core.countLatch) : low32(core.countLatch);
        }

        /** 偏移的补码位型。读寄存器时不再解释符号，客机自己按最高位看正负。 */
        function offsetBits(): bigint {
          return signedOffset & U64Max;
        }

        /**
         * 替换偏移的一个半字，马上生效。
         * 不经过 Set：偏移不是期限。这里不读时间，也不碰任何一核的 deadline。
         * 两个半字按无符号拼回 64 位，最高位为 1 时收成负数，减偏移才不会变成很大的正数。
         */
        function writeOffsetHalf(high: boolean, word: number): void {
          const bits = offsetBits();
          const next = high
            ? (bits & BigInt(U32Max)) | (BigInt(word) << BigInt(HalfBits))
            : (bits & (BigInt(U32Max) << BigInt(HalfBits))) | BigInt(word);
          signedOffset = next >= OffsetSign ? next - OffsetSpan : next;
        }

        /**
         * 单调纳秒加上偏移，只留低 64 位。
         * 每次都重新向时间源采样，不把结果存成下次接着累加的钟。
         * 和为负时低 64 位是补码，不是从 0 重新数起的另一条时间轴。
         */
        function sampleRealtime(): bigint {
          const sum = sampleNow() + signedOffset;
          return sum & U64Max;
        }

        /**
         * 低半字采样并锁存整值；高半字优先用这一次锁存。
         * 锁存不按核分开：实时钟只有一只，换核读高半字仍是同一次采样。
         */
        function readRealtime(high: boolean): number {
          if (!high || !realtimeLatchReady) {
            const sample = sampleRealtime();
            realtimeLatch = sample;
            realtimeLatchReady = true;
            onLatch?.(true, high32(sample));
          }
          return high ? high32(realtimeLatch) : low32(realtimeLatch);
        }

        function applyCommand(core: CoreTimer, word: number): MmioResult {
          if (word === TimerCommand.Set) {
            /* Set 提交两个暂存半字，并重新开始等待。旧的到点和停止都不带到新期限上。 */
            core.deadline = join(core.stageLo, core.stageHi);
            core.armed = true;
            core.pending = false;
            core.stopped = false;
            /* 固定 tick 仍等到读 STATUS 才推进期限，避免 Set 本身把期限改掉。tickless 的期限不动，可以马上核对。 */
            if (core.mode === TimerMode.Tickless) {
              evaluate(core);
            }
            publishLevel();
            return { ok: true, value: 0 };
          }
          if (word === TimerCommand.Cancel) {
            /* 期限数字留下，供读取。武装和到点都清掉，继续也不会把这次等待复活。线跟着掉下去。 */
            core.armed = false;
            core.pending = false;
            core.stopped = false;
            publishLevel();
            return { ok: true, value: 0 };
          }
          if (word === TimerCommand.Stop) {
            core.stopped = true;
            publishLevel();
            return { ok: true, value: 0 };
          }
          if (word === TimerCommand.Continue) {
            /* 只打开报告。deadline 保持停止前的绝对纳秒，不补上停住的那段。固定 tick 的推进仍留给下一次 STATUS。 */
            core.stopped = false;
            if (core.mode === TimerMode.Tickless) {
              evaluate(core);
            }
            publishLevel();
            return { ok: true, value: 0 };
          }
          return { ok: false, fault: MmioFault.Invalid };
        }

        function readWord(offset: number): number {
          if (offset === TimerRegister.Magic) {
            return ZclkMagic;
          }
          if (offset === TimerRegister.Version) {
            return ZclkVersion;
          }
          if (offset === TimerRegister.CoreCount) {
            return count;
          }
          if (offset === TimerRegister.Vector) {
            return TimerVector;
          }
          if (offset === TimerRegister.CoreSelect) {
            return selected;
          }
          const core = coreAt(selected);
          if (offset === TimerRegister.Mode) {
            return core.mode;
          }
          if (offset === TimerRegister.Command) {
            return 0;
          }
          if (offset === TimerRegister.Status) {
            return readStatus(core);
          }
          if (offset === TimerRegister.CountLo) {
            return readCount(core, false);
          }
          if (offset === TimerRegister.CountHi) {
            return readCount(core, true);
          }
          if (offset === TimerRegister.DeadlineLo) {
            return low32(core.deadline);
          }
          if (offset === TimerRegister.DeadlineHi) {
            return high32(core.deadline);
          }
          if (offset === TimerRegister.RealtimeLo) {
            return readRealtime(false);
          }
          if (offset === TimerRegister.RealtimeHi) {
            return readRealtime(true);
          }
          if (offset === TimerRegister.OffsetLo) {
            return low32(offsetBits());
          }
          if (offset === TimerRegister.OffsetHi) {
            return high32(offsetBits());
          }
          fail("register offset was not decoded");
        }

        function writeWord(offset: number, word: number): MmioResult {
          if (offset === TimerRegister.CoreSelect) {
            if (word >= count) {
              return { ok: false, fault: MmioFault.Invalid };
            }
            selected = word;
            const next = coreAt(selected);
            onLatch?.(false, next.countLatchReady ? high32(next.countLatch) : null);
            return { ok: true, value: 0 };
          }
          const core = coreAt(selected);
          if (offset === TimerRegister.Mode) {
            if (word === TimerMode.Tickless) {
              core.mode = TimerMode.Tickless;
              return { ok: true, value: 0 };
            }
            if (word === TimerMode.FixedTick) {
              /* 只改这一核的模式，不武装，也不开始等 1 毫秒。期限留到下一次 STATUS 再核对。 */
              core.mode = TimerMode.FixedTick;
              return { ok: true, value: 0 };
            }
            return { ok: false, fault: MmioFault.Invalid };
          }
          if (offset === TimerRegister.Command) {
            return applyCommand(core, word);
          }
          if (offset === TimerRegister.DeadlineLo) {
            core.stageLo = word;
            return { ok: true, value: 0 };
          }
          if (offset === TimerRegister.DeadlineHi) {
            core.stageHi = word;
            return { ok: true, value: 0 };
          }
          if (offset === TimerRegister.OffsetLo) {
            writeOffsetHalf(false, word);
            return { ok: true, value: 0 };
          }
          if (offset === TimerRegister.OffsetHi) {
            writeOffsetHalf(true, word);
            return { ok: true, value: 0 };
          }
          /* 实时钟两个半字是算出来的。写它们不能改偏移，也不能改成另一只钟。 */
          return { ok: false, fault: MmioFault.Invalid };
        }

        function rejectAccess(offset: number, bits: number): MmioResult | null {
          if (!Number.isInteger(bits) || bits !== MmioBits) {
            return { ok: false, fault: MmioFault.Width };
          }
          if (!Number.isInteger(offset) || offset < BlockOrigin || offset > RegisterBytes - WordBytes) {
            return { ok: false, fault: MmioFault.OutOfRange };
          }
          if (offset % WordBytes !== 0) {
            return { ok: false, fault: MmioFault.Misaligned };
          }
          return null;
        }

        publishLevel();

        return {
          source: spec.source,
          hz: spec.hz,
          seed: spec.seed,
          lineAsserted(): boolean {
            return lineHigh;
          },
          irqLine(): number {
            return IrqLine;
          },
          powerOff(): void {
            if (!powered) return;
            powered = false;
            clearWake();
            wakeDeadline = null;
            lineHigh = false;
            onLevel?.(false);
          },
          read(offset: number, bits: number): MmioResult {
            if (!powered) return { ok: false, fault: MmioFault.Invalid };
            const rejected = rejectAccess(offset, bits);
            if (rejected !== null) {
              return rejected;
            }
            return { ok: true, value: readWord(offset) >>> 0 };
          },
          write(offset: number, bits: number, value: number): MmioResult {
            if (!powered) return { ok: false, fault: MmioFault.Invalid };
            if (!Number.isInteger(value) || value < 0 || value > U32Max) {
              fail("MMIO data is not a 32-bit word");
            }
            const rejected = rejectAccess(offset, bits);
            if (rejected !== null) {
              return rejected;
            }
            return writeWord(offset, value >>> 0);
          },
        };
      }
    }
  }
}
