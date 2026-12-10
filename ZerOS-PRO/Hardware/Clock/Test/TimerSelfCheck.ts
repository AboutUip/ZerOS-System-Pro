/**
 * @module ZerOS.Hardware.Clock.TimerSelfCheck
 * @description ZCLK1 定时器寄存器自检
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 核对每核计数、绝对比较器、tickless、显式固定 tick、停止/继续和取消。
 * 再核对 CLOCK_REALTIME：偏移为 0 时与单调计数相同，写下偏移后只有实时钟改变，
 * 比较器仍按单调纳秒到点。
 * 再核对 MachineSpec 的 Hz 和 seed 能从设备读回。换 seed 不把单调计数换到另一条时间轴。
 * 不坐上主板，不写驱动，不向 CPU 投递 0x11，不做记账，不占用预览端口。
 * 失败句子是英文 ASCII。
 * 虚拟读口只为了不真的等 1 毫秒；和 HostClock 是否同一只钟，另有一条用 nowNs 的核对。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 报告与访问
 *   3. runTimerSelfCheck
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
import { ZerOS as DeviceHost } from "../Host/TimerDevice";
import { ZerOS as SpecRoot } from "../Structure/ClockSpec";
import { ZerOS as HostClockRoot } from "../Bootstrap/HostClock";
import type { ZerOS as DeviceType } from "../Structure/TimerDevice";
import type { ZerOS as MmioType } from "../Structure/MmioResult";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Clock {
      const ActiveProtocol = ConfigRoot.Hardware.Clock.ActiveProtocol;
      const ZclkMagic = ConfigRoot.Hardware.Clock.ZclkMagic;
      const ZclkVersion = ConfigRoot.Hardware.Clock.ZclkVersion;
      const TimerVector = ConfigRoot.Hardware.Clock.TimerVector;
      const CoreCount = ConfigRoot.Hardware.Clock.CoreCount;
      const U32Max = ConfigRoot.Hardware.Clock.U32Max;
      const U64Max = ConfigRoot.Hardware.Clock.U64Max;
      const HalfBits = ConfigRoot.Hardware.Clock.HalfBits;
      const WordBytes = ConfigRoot.Hardware.Clock.WordBytes;
      const MmioBits = ConfigRoot.Hardware.Clock.MmioBits;
      const BlockOrigin = ConfigRoot.Hardware.Clock.BlockOrigin;
      const RegisterCount = ConfigRoot.Hardware.Clock.RegisterCount;
      const RegisterBytes = ConfigRoot.Hardware.Clock.RegisterBytes;
      const FixedTickHz = ConfigRoot.Hardware.Clock.FixedTickHz;
      const NanosPerSecond = ConfigRoot.Hardware.Clock.NanosPerSecond;
      const FixedTickPeriodNs = ConfigRoot.Hardware.Clock.FixedTickPeriodNs;
      const TimerRegister = RegisterRoot.Hardware.Clock.TimerRegister;
      const TimerMode = ModeRoot.Hardware.Clock.TimerMode;
      const TimerCommand = CommandRoot.Hardware.Clock.TimerCommand;
      const TimerStatus = StatusRoot.Hardware.Clock.TimerStatus;
      const MmioFault = FaultRoot.Hardware.Clock.MmioFault;
      const createTimerDevice = DeviceHost.Hardware.Clock.createTimerDevice;
      const readPublishedClockSpec = SpecRoot.Hardware.Clock.readPublishedClockSpec;
      const nowNs = HostClockRoot.Hardware.Clock.nowNs;
      const checkPrefix = "[ZerOS.Hardware.Clock.TimerSelfCheck]";

      type TimerDevice = DeviceType.Hardware.Clock.TimerDevice;
      type MmioResult = MmioType.Hardware.Clock.MmioResult;

      /**
       * 自检摘要。
       * `seated` 固定为 false：这一块寄存器还没有总线地址，也没有接进引导。
       */
      export interface TimerCheckReport {
        readonly cases: readonly string[];
        readonly protocol: string;
        readonly vector: number;
        readonly cores: number;
        readonly fixedTickHz: number;
        /** 与 HostClock.nowNs 对照过的计数，十进制。 */
        readonly hostSample: string;
        /** 设备从规格读回的时间源。 */
        readonly source: string;
        /** 设备从规格读回的 Hz。 */
        readonly hz: number;
        /** 设备从规格读回的确定性 seed。 */
        readonly seed: number;
        readonly seated: false;
      }

      interface VirtualClock {
        now(): bigint;
        set(next: bigint): void;
      }

      /* ------------------------------------------------------------------ */
      /* 2. 报告与访问                                                       */
      /* ------------------------------------------------------------------ */

      /** 一百毫秒仍远小于按 1 kHz 把大量节拍睡完。 */
      const CatchUpCeilingMs = 100;

      const passed: string[] = [];
      let hostSample = "";
      let specSource = "";
      let specHz = 0;
      let specSeed = 0;

      function isAscii(text: string): boolean {
        for (let index = 0; index < text.length; index += 1) {
          const code = text.charCodeAt(index);
          if (code < 0x20 || code > 0x7e) {
            return false;
          }
        }
        return true;
      }

      function fail(message: string): never {
        if (!isAscii(message)) {
          throw new Error(`${checkPrefix} failure text is not ASCII`);
        }
        throw new Error(`${checkPrefix} ${message}`);
      }

      function pass(name: string): void {
        passed.push(name);
      }

      function low32(value: bigint): number {
        return Number(value & BigInt(U32Max)) >>> 0;
      }

      function high32(value: bigint): number {
        return Number((value >> BigInt(HalfBits)) & BigInt(U32Max)) >>> 0;
      }

      function join(lo: number, hi: number): bigint {
        return (BigInt(hi) << BigInt(HalfBits)) | BigInt(lo);
      }

      function readAt(device: TimerDevice, offset: number): number {
        const result = device.read(offset, MmioBits);
        if (!result.ok) {
          fail(`read fault ${result.fault} at ${String(offset)}`);
        }
        return result.value;
      }

      function writeAt(device: TimerDevice, offset: number, value: number): void {
        const result = device.write(offset, MmioBits, value);
        if (!result.ok) {
          fail(`write fault ${result.fault} at ${String(offset)}`);
        }
      }

      function expectEqual(actual: number, expected: number, label: string): void {
        if (actual !== expected) {
          fail(`${label} got ${String(actual)} expected ${String(expected)}`);
        }
      }

      function expectText(actual: string, expected: string, label: string): void {
        if (actual !== expected) {
          fail(`${label} got ${actual} expected ${expected}`);
        }
      }

      function expectBig(actual: bigint, expected: bigint, label: string): void {
        if (actual !== expected) {
          fail(`${label} got ${String(actual)} expected ${String(expected)}`);
        }
      }

      function expectFault(result: MmioResult, fault: string, label: string): void {
        if (result.ok) {
          fail(`${label} did not fault`);
        }
        if (result.fault !== fault) {
          fail(`${label} fault ${result.fault}`);
        }
      }

      function expectThrow(body: () => void, label: string): void {
        try {
          body();
        } catch (error: unknown) {
          if (error instanceof Error && error.message.startsWith("[ZerOS.Hardware.Clock.") && isAscii(error.message)) {
            return;
          }
          fail(`${label} threw an unexpected error`);
        }
        fail(`${label} did not throw`);
      }

      /** 读 STATUS。tickless 只刷新到点；固定 tick 可能把期限推进到下一拍。 */
      function observe(device: TimerDevice): number {
        return readAt(device, TimerRegister.Status);
      }

      function expectFlags(
        status: number,
        armed: boolean,
        stopped: boolean,
        pending: boolean,
        label: string,
      ): void {
        const known = TimerStatus.Armed | TimerStatus.Stopped | TimerStatus.Pending;
        if ((status & (~known >>> 0)) !== 0) {
          fail(`${label} has extra status bits ${String(status)}`);
        }
        const has = (mask: number): boolean => (status & mask) !== 0;
        if (has(TimerStatus.Armed) !== armed) {
          fail(`${label} armed in ${String(status)}`);
        }
        if (has(TimerStatus.Stopped) !== stopped) {
          fail(`${label} stopped in ${String(status)}`);
        }
        if (has(TimerStatus.Pending) !== pending) {
          fail(`${label} pending in ${String(status)}`);
        }
      }

      function readCount(device: TimerDevice): bigint {
        const lo = readAt(device, TimerRegister.CountLo);
        const hi = readAt(device, TimerRegister.CountHi);
        return join(lo, hi);
      }

      function readDeadline(device: TimerDevice): bigint {
        const lo = readAt(device, TimerRegister.DeadlineLo);
        const hi = readAt(device, TimerRegister.DeadlineHi);
        return join(lo, hi);
      }

      function writeDeadline(device: TimerDevice, value: bigint): void {
        writeAt(device, TimerRegister.DeadlineLo, low32(value));
        writeAt(device, TimerRegister.DeadlineHi, high32(value));
      }

      /** 先读低半字，锁存整条实时钟，再读高半字。 */
      function readRealtime(device: TimerDevice): bigint {
        const lo = readAt(device, TimerRegister.RealtimeLo);
        const hi = readAt(device, TimerRegister.RealtimeHi);
        return join(lo, hi);
      }

      /** 偏移的补码位型。负数读回来是 2^64 加上该负数，不是另一条从 0 数起的钟。 */
      function readOffset(device: TimerDevice): bigint {
        const lo = readAt(device, TimerRegister.OffsetLo);
        const hi = readAt(device, TimerRegister.OffsetHi);
        return join(lo, hi);
      }

      /**
       * 按补码写下两个半字。
       * 设备应马上把它们收成有符号偏移，不要求再写命令。
       */
      function writeOffset(device: TimerDevice, value: bigint): void {
        const bits = value & U64Max;
        writeAt(device, TimerRegister.OffsetLo, low32(bits));
        writeAt(device, TimerRegister.OffsetHi, high32(bits));
      }

      function select(device: TimerDevice, index: number): void {
        writeAt(device, TimerRegister.CoreSelect, index);
      }

      function command(device: TimerDevice, code: number): void {
        writeAt(device, TimerRegister.Command, code);
      }

      function virtualClock(start: bigint): VirtualClock {
        let current = start;
        return {
          now(): bigint {
            return current;
          },
          set(next: bigint): void {
            current = next;
          },
        };
      }

      function openVirtual(clock: VirtualClock, cores: number): TimerDevice {
        return createTimerDevice({
          now: (): bigint => clock.now(),
          coreCount: cores,
        });
      }

      function arm(device: TimerDevice, deadline: bigint): void {
        writeDeadline(device, deadline);
        command(device, TimerCommand.Set);
      }

      /**
       * 下一次期限必须落在现在之后、最多一拍之内，并且相对最初编程的期限保持同一相位。
       * 停住再继续若被做成「现在加上剩余时间」，相位会对不齐。
       */
      function expectNextTick(actual: bigint, programmed: bigint, now: bigint, label: string): void {
        if (actual <= now || actual > now + FixedTickPeriodNs) {
          fail(`${label} deadline ${String(actual)} is not the next tick after ${String(now)}`);
        }
        const phase = actual - programmed;
        if (phase % FixedTickPeriodNs !== 0n) {
          fail(`${label} left the programmed phase`);
        }
      }

      function identity(): void {
        /* 字面量留在自检里，配置改了才会失败。设备路径只引用 Config / Enum。 */
        expectText(ActiveProtocol, "ZCLK1", "protocol id");
        expectEqual(TimerVector, 0x11, "timer vector");
        expectEqual(FixedTickHz, 1000, "fixed tick");
        if (FixedTickPeriodNs * BigInt(FixedTickHz) !== NanosPerSecond) {
          fail("fixed tick period does not match 1 kHz");
        }
        const order = [
          TimerRegister.Magic,
          TimerRegister.Version,
          TimerRegister.CoreCount,
          TimerRegister.Vector,
          TimerRegister.CoreSelect,
          TimerRegister.Mode,
          TimerRegister.Command,
          TimerRegister.Status,
          TimerRegister.CountLo,
          TimerRegister.CountHi,
          TimerRegister.DeadlineLo,
          TimerRegister.DeadlineHi,
          TimerRegister.RealtimeLo,
          TimerRegister.RealtimeHi,
          TimerRegister.OffsetLo,
          TimerRegister.OffsetHi,
        ];
        if (order.length !== RegisterCount) {
          fail(`register count got ${String(order.length)} expected ${String(RegisterCount)}`);
        }
        for (let index = 1; index < order.length; index += 1) {
          const previous = order[index - 1];
          const current = order[index];
          if (previous === undefined || current === undefined || current - previous !== WordBytes) {
            fail(`register gap at index ${String(index)}`);
          }
        }
        const first = order[0];
        const last = order[order.length - 1];
        if (first !== BlockOrigin || last === undefined || last + WordBytes !== RegisterBytes) {
          fail("register block size does not cover the map");
        }
        const deadlineWord = order[11];
        if (deadlineWord !== TimerRegister.DeadlineHi || TimerRegister.DeadlineHi !== WordBytes * 11) {
          fail("deadline high moved");
        }

        const device = createTimerDevice();
        expectEqual(readAt(device, TimerRegister.Magic), ZclkMagic, "magic");
        expectEqual(readAt(device, TimerRegister.Version), ZclkVersion, "version");
        expectEqual(readAt(device, TimerRegister.CoreCount), CoreCount, "core count");
        expectEqual(readAt(device, TimerRegister.Vector), TimerVector, "vector");
        expectEqual(readAt(device, TimerRegister.CoreSelect), BlockOrigin, "core select");
        expectEqual(readAt(device, TimerRegister.Mode), TimerMode.Tickless, "reset mode");
        expectEqual(readAt(device, TimerRegister.Command), 0, "command readback");
        expectFlags(observe(device), false, false, false, "reset status");
        expectBig(readDeadline(device), 0n, "reset deadline");
        pass("identity");
      }

      function hostSource(): void {
        const before = nowNs();
        const device = createTimerDevice();
        expectEqual(readAt(device, TimerRegister.Mode), TimerMode.Tickless, "host mode");
        expectFlags(observe(device), false, false, false, "host idle");
        const started = performance.now();
        const sample = readCount(device);
        const after = nowNs();
        const spent = performance.now() - started;
        if (spent >= CatchUpCeilingMs) {
          fail(`host read took ${String(spent)} ms`);
        }
        if (sample < before || sample > after) {
          fail(`host counter ${String(sample)} outside ${String(before)}..${String(after)}`);
        }
        const again = readCount(device);
        if (again < sample) {
          fail("host counter went backwards");
        }
        hostSample = String(again);
        pass("host-source");
      }

      function sharedCount(): void {
        const clock = virtualClock((1n << BigInt(HalfBits)) + 9n);
        const device = openVirtual(clock, 2);
        const first = readCount(device);
        select(device, 1);
        const second = readCount(device);
        expectBig(first, clock.now(), "core 0 count");
        expectBig(second, clock.now(), "core 1 count");
        pass("shared-count");
      }

      function countLatch(): void {
        const clock = virtualClock((1n << BigInt(HalfBits)) + 5n);
        const device = openVirtual(clock, 2);
        expectEqual(readAt(device, TimerRegister.CountLo), 5, "latched low");
        clock.set((2n << BigInt(HalfBits)) + 6n);
        expectEqual(readAt(device, TimerRegister.CountHi), 1, "latched high");
        expectEqual(readAt(device, TimerRegister.CountLo), 6, "resampled low");
        expectEqual(readAt(device, TimerRegister.CountHi), 2, "resampled high");

        select(device, 1);
        clock.set((3n << BigInt(HalfBits)) + 7n);
        expectEqual(readAt(device, TimerRegister.CountHi), 3, "other core samples high");
        clock.set((4n << BigInt(HalfBits)) + 8n);
        expectEqual(readAt(device, TimerRegister.CountHi), 3, "other core keeps its latch");
        expectEqual(readAt(device, TimerRegister.CountLo), 8, "other core low");
        pass("count-latch");
      }

      function stageSet(): void {
        const clock = virtualClock(0n);
        const device = openVirtual(clock, 1);
        const programmed = (1n << BigInt(HalfBits)) + 2n;
        writeDeadline(device, programmed);
        expectBig(readDeadline(device), 0n, "stage is not live");
        expectFlags(observe(device), false, false, false, "stage does not arm");
        command(device, TimerCommand.Set);
        expectEqual(readAt(device, TimerRegister.Command), 0, "set clears the command word");
        expectBig(readDeadline(device), programmed, "set commits");
        expectFlags(observe(device), true, false, false, "set arms a future deadline");
        writeAt(device, TimerRegister.DeadlineLo, 3);
        expectBig(readDeadline(device), programmed, "one half does not recommit");
        command(device, TimerCommand.Set);
        expectBig(readDeadline(device), (1n << BigInt(HalfBits)) + 3n, "set commits the new low half");
        pass("stage-set");
      }

      function ticklessFire(): void {
        const early = 1000n;
        const due = 5000n;
        const later = 9000n;
        const clock = virtualClock(early);
        const device = openVirtual(clock, 1);
        arm(device, due);
        expectFlags(observe(device), true, false, false, "before due");
        expectBig(readDeadline(device), due, "deadline before due");
        clock.set(due);
        expectFlags(observe(device), true, false, true, "at due");
        expectBig(readDeadline(device), due, "tickless keeps the deadline");
        clock.set(later);
        expectFlags(observe(device), true, false, true, "tickless is not periodic");
        expectBig(readDeadline(device), due, "later read still has the same deadline");
        writeDeadline(device, later + later);
        expectFlags(observe(device), true, false, true, "uncommitted stage keeps the old arrival");
        expectBig(readDeadline(device), due, "uncommitted stage keeps the old deadline");
        command(device, TimerCommand.Set);
        expectFlags(observe(device), true, false, false, "new set clears the arrival");
        expectBig(readDeadline(device), later + later, "new set replaces the deadline");
        pass("tickless-fire");
      }

      function cancel(): void {
        const early = 1000n;
        const due = 5000n;
        const later = 9000n;
        const clock = virtualClock(early);
        const device = openVirtual(clock, 1);
        arm(device, due);
        command(device, TimerCommand.Stop);
        command(device, TimerCommand.Cancel);
        command(device, TimerCommand.Continue);
        clock.set(later);
        expectFlags(observe(device), false, false, false, "cancel stays silent");
        expectBig(readDeadline(device), due, "cancel keeps the old deadline readable");

        const again = virtualClock(later);
        const fired = openVirtual(again, 1);
        arm(fired, due);
        expectFlags(observe(fired), true, false, true, "already due");
        command(fired, TimerCommand.Cancel);
        expectFlags(observe(fired), false, false, false, "cancel clears a latched arrival");
        again.set(later + later);
        expectFlags(observe(fired), false, false, false, "cancel does not report again");
        pass("cancel");
      }

      function stopContinue(): void {
        const early = 1000n;
        const due = 5000n;
        const middle = 2000n;
        const later = 9000n;
        const clock = virtualClock(early);
        const device = openVirtual(clock, 1);
        arm(device, due);
        command(device, TimerCommand.Stop);
        clock.set(middle);
        command(device, TimerCommand.Continue);
        expectBig(readDeadline(device), due, "continue before due keeps the deadline");
        expectFlags(observe(device), true, false, false, "continue before due does not fire");

        command(device, TimerCommand.Stop);
        clock.set(later);
        expectBig(readDeadline(device), due, "stopped deadline stays absolute");
        expectFlags(observe(device), true, true, false, "stopped time does not report");
        expectBig(readDeadline(device), due, "status while stopped does not move the deadline");
        command(device, TimerCommand.Continue);
        expectBig(readDeadline(device), due, "continue restores the same deadline");
        expectFlags(observe(device), true, false, true, "continue reports the original deadline");
        expectBig(readDeadline(device), due, "tickless continue does not move the deadline");
        pass("stop-continue");
      }

      function fixedTick(): void {
        const period = FixedTickPeriodNs;
        const clock = virtualClock(0n);
        const device = openVirtual(clock, 2);
        writeAt(device, TimerRegister.Mode, TimerMode.FixedTick);
        expectEqual(readAt(device, TimerRegister.Mode), TimerMode.FixedTick, "explicit fixed tick");
        expectFlags(observe(device), false, false, false, "mode alone does not arm");
        select(device, 1);
        expectEqual(readAt(device, TimerRegister.Mode), TimerMode.Tickless, "other core stays tickless");
        select(device, 0);

        arm(device, period);
        expectFlags(observe(device), true, false, false, "fixed tick waits for its deadline");
        expectBig(readDeadline(device), period, "arming fixed tick does not move the deadline");
        clock.set(period + 1n);
        const started = performance.now();
        expectFlags(observe(device), true, false, true, "one nanosecond late");
        const spent = performance.now() - started;
        if (spent >= CatchUpCeilingMs) {
          fail(`fixed tick observe took ${String(spent)} ms`);
        }
        expectBig(readDeadline(device), period + period, "one nanosecond late reloads one period");

        /* 另开一台，避免上一拍已经置上的 Pending 把「一次赶上」掩盖掉。 */
        const jumpClock = virtualClock(0n);
        const jumpDevice = openVirtual(jumpClock, 1);
        writeAt(jumpDevice, TimerRegister.Mode, TimerMode.FixedTick);
        arm(jumpDevice, period);
        const skipped = 200000000n;
        const jumpedNow = period * skipped;
        jumpClock.set(jumpedNow);
        const jumpStarted = performance.now();
        expectFlags(observe(jumpDevice), true, false, true, "large fixed tick jump");
        const jumpSpent = performance.now() - jumpStarted;
        if (jumpSpent >= CatchUpCeilingMs) {
          fail(`fixed tick catch-up took ${String(jumpSpent)} ms`);
        }
        const jumped = readDeadline(jumpDevice);
        expectNextTick(jumped, period, jumpedNow, "large jump");
        expectFlags(observe(jumpDevice), true, false, true, "second observe stays pending");
        expectBig(readDeadline(jumpDevice), jumped, "second observe does not walk another tick");
        pass("fixed-tick");
      }

      function fixedStop(): void {
        const period = FixedTickPeriodNs;
        const programmed = period;
        const paused = period * 5n + period / 2n;
        const clock = virtualClock(0n);
        const device = openVirtual(clock, 1);
        writeAt(device, TimerRegister.Mode, TimerMode.FixedTick);
        arm(device, programmed);
        command(device, TimerCommand.Stop);
        clock.set(paused);
        expectBig(readDeadline(device), programmed, "fixed tick stop keeps the deadline");
        expectFlags(observe(device), true, true, false, "fixed tick stop does not report");
        expectBig(readDeadline(device), programmed, "fixed tick status while stopped does not reload");
        command(device, TimerCommand.Continue);
        expectBig(readDeadline(device), programmed, "fixed tick continue keeps the deadline");
        expectFlags(observe(device), true, false, true, "fixed tick continue reports");
        const resumed = readDeadline(device);
        expectNextTick(resumed, programmed, paused, "resume");
        if (resumed === paused + period) {
          fail("stop extended the deadline by the pause");
        }
        pass("fixed-stop");
      }

      function coreSplit(): void {
        const soon = 100n;
        const later = 10000n;
        const now = 500n;
        const clock = virtualClock(now);
        const device = openVirtual(clock, 2);
        expectEqual(readAt(device, TimerRegister.CoreCount), 2, "shrunk core count");
        arm(device, soon);
        select(device, 1);
        arm(device, later);
        select(device, 0);
        expectFlags(observe(device), true, false, true, "core 0 due");
        expectBig(readDeadline(device), soon, "core 0 deadline");
        select(device, 1);
        expectFlags(observe(device), true, false, false, "core 1 still waiting");
        expectBig(readDeadline(device), later, "core 1 deadline");
        pass("core-split");
      }

      function counterLimit(): void {
        const near = U64Max - (FixedTickPeriodNs / 2n);
        const clock = virtualClock(U64Max);
        const device = openVirtual(clock, 1);
        expectBig(readCount(device), U64Max, "counter accepts the top of the range");
        writeAt(device, TimerRegister.Mode, TimerMode.FixedTick);
        arm(device, near);
        expectBig(readDeadline(device), near, "deadline near the top");
        expectFlags(observe(device), false, false, true, "fixed tick saturates instead of wrapping");
        expectBig(readDeadline(device), U64Max, "saturated deadline");
        expectFlags(observe(device), false, false, true, "saturated timer stays disarmed");
        expectBig(readDeadline(device), U64Max, "second status does not wrap");
        pass("counter-limit");
      }

      function reject(): void {
        const clock = virtualClock(0n);
        const device = openVirtual(clock, 2);
        const programmed = (1n << BigInt(HalfBits)) + 7n;
        arm(device, programmed);

        expectFault(device.read(TimerRegister.Magic + 1, MmioBits), MmioFault.Misaligned, "misaligned");
        expectFault(device.read(TimerRegister.Magic, WordBytes * 2), MmioFault.Width, "wide read");
        expectFault(device.write(RegisterBytes, MmioBits, 0), MmioFault.OutOfRange, "past the block");
        expectFault(device.write(TimerRegister.Magic - 1, MmioBits, 0), MmioFault.OutOfRange, "negative offset");
        expectFault(device.write(TimerRegister.Magic, MmioBits, 0), MmioFault.Invalid, "magic write");
        expectEqual(readAt(device, TimerRegister.Magic), ZclkMagic, "magic unchanged");
        expectFault(device.write(TimerRegister.CountLo, MmioBits, 1), MmioFault.Invalid, "count write");
        expectBig(readCount(device), 0n, "count unchanged");
        expectFault(device.write(TimerRegister.Status, MmioBits, TimerStatus.Pending), MmioFault.Invalid, "status write");
        expectFault(device.write(TimerRegister.Mode, MmioBits, TimerMode.FixedTick + 1), MmioFault.Invalid, "bad mode");
        expectEqual(readAt(device, TimerRegister.Mode), TimerMode.Tickless, "mode unchanged");
        expectFault(device.write(TimerRegister.Command, MmioBits, 0), MmioFault.Invalid, "empty command");
        expectFault(device.write(TimerRegister.CoreSelect, MmioBits, 2), MmioFault.Invalid, "core select");
        expectEqual(readAt(device, TimerRegister.CoreSelect), 0, "core select unchanged");
        expectBig(readDeadline(device), programmed, "faults keep the deadline");
        expectFlags(observe(device), true, false, false, "faults keep the arming");

        expectThrow(() => {
          device.write(TimerRegister.Magic, MmioBits, -1);
        }, "negative data");
        expectThrow(() => {
          device.write(TimerRegister.Magic, MmioBits, U32Max + 1);
        }, "wide data");
        expectThrow(() => {
          createTimerDevice({ coreCount: 0 });
        }, "zero cores");
        expectThrow(() => {
          createTimerDevice({ coreCount: CoreCount + 1 });
        }, "too many cores");
        expectThrow(() => {
          createTimerDevice({ coreCount: 1.5 });
        }, "fractional cores");

        const negative = createTimerDevice({
          now: (): bigint => -1n,
          coreCount: 1,
        });
        expectThrow(() => {
          readAt(negative, TimerRegister.CountLo);
        }, "negative time");
        const overflow = createTimerDevice({
          now: (): bigint => U64Max + 1n,
          coreCount: 1,
        });
        expectThrow(() => {
          readAt(overflow, TimerRegister.CountLo);
        }, "time past 64 bits");
        pass("reject");
      }

      /**
       * 偏移上电为 0 时，实时钟和单调计数是同一次时间源的两个读口。
       * 虚拟读口停住，所以两个读数必须逐位相同。宿主读口还会往前走，只要求实时钟落在同一次采样窗口里。
       */
      function realtimeZero(): void {
        const clock = virtualClock((1n << BigInt(HalfBits)) + 11n);
        const device = openVirtual(clock, 2);
        const monotonic = readCount(device);
        const realtime = readRealtime(device);
        expectBig(monotonic, clock.now(), "monotonic at offset 0");
        expectBig(realtime, monotonic, "realtime matches monotonic");
        expectBig(readOffset(device), 0n, "reset offset");

        expectEqual(readAt(device, TimerRegister.RealtimeLo), 11, "realtime latched low");
        clock.set((2n << BigInt(HalfBits)) + 12n);
        expectEqual(readAt(device, TimerRegister.RealtimeHi), 1, "realtime latched high");
        select(device, 1);
        expectEqual(readAt(device, TimerRegister.RealtimeHi), 1, "other core keeps the one realtime latch");
        expectEqual(readAt(device, TimerRegister.RealtimeLo), 12, "resampled realtime low");
        expectEqual(readAt(device, TimerRegister.RealtimeHi), 2, "resampled realtime high");

        clock.set((3n << BigInt(HalfBits)) + 4n);
        expectEqual(readAt(device, TimerRegister.CountLo), 4, "count low");
        clock.set((5n << BigInt(HalfBits)) + 6n);
        expectEqual(readAt(device, TimerRegister.RealtimeLo), 6, "realtime low does not replace the count latch");
        expectEqual(readAt(device, TimerRegister.CountHi), 3, "count high still latched");

        const fresh = openVirtual(virtualClock((9n << BigInt(HalfBits)) + 8n), 1);
        expectEqual(readAt(fresh, TimerRegister.RealtimeHi), 9, "realtime high samples when nothing is latched");

        const before = nowNs();
        const host = createTimerDevice();
        const started = performance.now();
        const hostCount = readCount(host);
        const hostRealtime = readRealtime(host);
        const spent = performance.now() - started;
        const after = nowNs();
        if (spent >= CatchUpCeilingMs) {
          fail(`host realtime read took ${String(spent)} ms`);
        }
        if (hostCount < before || hostCount > after) {
          fail(`host realtime window count ${String(hostCount)} outside ${String(before)}..${String(after)}`);
        }
        if (hostRealtime < hostCount || hostRealtime > after) {
          fail(`host realtime ${String(hostRealtime)} left the monotonic sample ${String(hostCount)}..${String(after)}`);
        }
        expectBig(readOffset(host), 0n, "host offset");
        pass("realtime-zero");
      }

      /**
       * 写下偏移只改实时钟。
       * 单调计数、已 Set 的绝对期限和到点状态都留在原处。另一核看到的是同一份偏移。
       */
      function realtimeOffset(): void {
        const start = 1000n;
        const due = 8000n;
        const clock = virtualClock(start);
        let samples = 0;
        const device = createTimerDevice({
          now: (): bigint => {
            samples += 1;
            return clock.now();
          },
          coreCount: 2,
        });
        arm(device, due);
        expectBig(readCount(device), start, "count before offset");
        expectFlags(observe(device), true, false, false, "armed before offset");
        const afterBaseline = samples;

        writeAt(device, TimerRegister.OffsetLo, 7);
        if (samples !== afterBaseline) {
          fail("offset write sampled the time source");
        }
        expectBig(readOffset(device), 7n, "low half readback");
        if (samples !== afterBaseline) {
          fail("offset read sampled the time source");
        }
        expectBig(readRealtime(device), start + 7n, "low half changes only realtime");
        if (samples !== afterBaseline + 1) {
          fail("realtime read did not sample once");
        }
        expectBig(readCount(device), start, "count after low half");
        expectBig(readDeadline(device), due, "deadline after low half");
        expectFlags(observe(device), true, false, false, "status after low half");

        const shift = 2500n;
        writeOffset(device, shift);
        expectBig(readOffset(device), shift, "positive offset readback");
        expectBig(readCount(device), start, "count after positive offset");
        expectBig(readRealtime(device), start + shift, "positive offset");
        expectBig(readDeadline(device), due, "deadline after positive offset");

        const back = -400n;
        writeOffset(device, back);
        expectBig(readCount(device), start, "count after negative offset");
        expectBig(readRealtime(device), start + back, "negative offset");
        expectBig(readOffset(device), (U64Max + 1n) + back, "negative offset readback");

        const below = -1500n;
        writeOffset(device, below);
        expectBig(readCount(device), start, "count after underflowing offset");
        expectBig(readRealtime(device), (U64Max + 1n) + (start + below), "two's complement realtime");
        expectBig(readDeadline(device), due, "deadline after underflowing offset");
        expectFlags(observe(device), true, false, false, "negative offset does not fire early");

        select(device, 1);
        expectBig(readCount(device), start, "other core count");
        expectBig(readRealtime(device), (U64Max + 1n) + (start + below), "other core realtime");
        expectBig(readOffset(device), (U64Max + 1n) + below, "other core offset");
        expectBig(readDeadline(device), 0n, "other core deadline stays unset");
        select(device, 0);
        expectBig(readDeadline(device), due, "original deadline restored with the core");

        expectFault(device.write(TimerRegister.RealtimeLo, MmioBits, 1), MmioFault.Invalid, "realtime low write");
        expectFault(device.write(TimerRegister.RealtimeHi, MmioBits, 1), MmioFault.Invalid, "realtime high write");
        expectBig(readRealtime(device), (U64Max + 1n) + (start + below), "failed write keeps realtime");
        expectBig(readCount(device), start, "failed write keeps the count");
        expectBig(readDeadline(device), due, "failed write keeps the deadline");

        const wide = virtualClock((1n << BigInt(HalfBits)) + 5n);
        const wideDevice = openVirtual(wide, 1);
        expectEqual(readAt(wideDevice, TimerRegister.RealtimeLo), 5, "wide realtime low");
        writeAt(wideDevice, TimerRegister.OffsetLo, 9);
        expectEqual(readAt(wideDevice, TimerRegister.RealtimeHi), 1, "offset write keeps the realtime latch");
        expectEqual(readAt(wideDevice, TimerRegister.RealtimeLo), 14, "next low read adds the offset");
        expectEqual(readAt(wideDevice, TimerRegister.CountLo), 5, "count low unchanged");
        expectEqual(readAt(wideDevice, TimerRegister.CountHi), 1, "count high unchanged");
        pass("realtime-offset");
      }

      /**
       * 比较器到点只看单调纳秒。
       * 实时钟已经超过期限时不得提前报告；单调时间走到原期限时仍按 tickless 到点，期限数字不变。
       */
      function realtimeDeadline(): void {
        const early = 1000n;
        const due = 5000n;
        const clock = virtualClock(early);
        const device = openVirtual(clock, 1);
        arm(device, due);
        writeOffset(device, 10000n);
        expectBig(readDeadline(device), due, "offset keeps the programmed deadline");
        expectBig(readCount(device), early, "offset keeps the monotonic count");
        expectBig(readRealtime(device), early + 10000n, "realtime is ahead of the deadline");
        expectFlags(observe(device), true, false, false, "realtime past the deadline does not fire");
        clock.set(due);
        expectFlags(observe(device), true, false, true, "monotonic arrival still fires");
        expectBig(readDeadline(device), due, "arrival keeps the same deadline");
        writeOffset(device, -100000n);
        expectFlags(observe(device), true, false, true, "negative offset does not clear arrival");
        expectBig(readDeadline(device), due, "negative offset keeps the deadline");
        expectBig(readCount(device), due, "negative offset keeps the count");
        expectBig(readRealtime(device), (U64Max + 1n) + (due - 100000n), "realtime follows the same offset");
        pass("realtime-deadline");
      }

      /**
       * 规格里的 Hz 和 seed 要从设备读回来。
       * 换一个仍合法的 seed，单调计数和上电偏移为 0 的实时钟都还停在原来的时间源上。
       * 缺字段、1 kHz、别的时间源名字、越界 seed 都失败，不改去用另一套钟。
       */
      function specReadback(): void {
        const published = readPublishedClockSpec();
        const device = createTimerDevice();
        expectText(device.source, published.source, "spec source");
        expectEqual(device.hz, published.hz, "spec hz");
        expectEqual(device.seed, published.seed, "spec seed");
        if (device.hz === FixedTickHz) {
          fail("spec hz collapsed onto the debug tick");
        }
        specSource = device.source;
        specHz = device.hz;
        specSeed = device.seed;

        const clock = virtualClock(40n);
        const section = {
          source: published.source,
          hz: published.hz,
          seed: published.seed,
        };
        const low = createTimerDevice({
          now: (): bigint => clock.now(),
          clock: {
            source: section.source,
            hz: section.hz,
            seed: 1,
          },
        });
        const high = createTimerDevice({
          now: (): bigint => clock.now(),
          clock: {
            source: section.source,
            hz: section.hz,
            seed: 50000000000,
          },
        });
        expectEqual(low.seed, 1, "low seed readback");
        expectEqual(high.seed, 50000000000, "high seed readback");
        expectEqual(low.hz, published.hz, "low hz readback");
        expectEqual(high.hz, published.hz, "high hz readback");
        expectText(low.source, published.source, "low source readback");
        expectText(high.source, published.source, "high source readback");
        expectBig(readCount(low), clock.now(), "low seed counter");
        expectBig(readCount(high), clock.now(), "high seed counter");
        expectBig(readRealtime(low), clock.now(), "low seed realtime");
        expectBig(readRealtime(high), clock.now(), "high seed realtime");
        clock.set(80n);
        expectBig(readCount(low), 80n, "low seed follows the same source");
        expectBig(readCount(high), 80n, "high seed follows the same source");

        const top = createTimerDevice({
          now: (): bigint => clock.now(),
          clock: {
            source: section.source,
            hz: section.hz,
            seed: Number.MAX_SAFE_INTEGER,
          },
        });
        expectEqual(top.seed, Number.MAX_SAFE_INTEGER, "top seed readback");
        expectBig(readCount(top), 80n, "top seed stays on the same counter");

        const before = nowNs();
        const started = performance.now();
        const shifted = createTimerDevice({
          clock: {
            source: section.source,
            hz: section.hz,
            seed: 50000000000,
          },
        });
        const shiftedCount = readCount(shifted);
        const spent = performance.now() - started;
        const after = nowNs();
        if (spent >= CatchUpCeilingMs) {
          fail(`seeded host read took ${String(spent)} ms`);
        }
        if (shiftedCount < before || shiftedCount > after) {
          fail(`seeded host counter ${String(shiftedCount)} outside ${String(before)}..${String(after)}`);
        }
        expectEqual(shifted.seed, 50000000000, "host seed readback");
        const gap = shiftedCount > before ? shiftedCount - before : before - shiftedCount;
        if (gap >= 50000000000n) {
          fail("seed moved the host counter onto another timeline");
        }

        expectThrow(() => {
          createTimerDevice({
            clock: {
              hz: section.hz,
              seed: section.seed,
            },
          });
        }, "missing source");
        expectThrow(() => {
          createTimerDevice({
            clock: {
              source: section.source,
              seed: section.seed,
            },
          });
        }, "missing hz");
        expectThrow(() => {
          createTimerDevice({
            clock: {
              source: section.source,
              hz: section.hz,
            },
          });
        }, "missing seed");
        expectThrow(() => {
          createTimerDevice({ clock: null });
        }, "missing section");
        expectThrow(() => {
          createTimerDevice({
            clock: {
              source: "virtual-tick",
              hz: section.hz,
              seed: section.seed,
            },
          });
        }, "other source");
        expectThrow(() => {
          createTimerDevice({
            clock: {
              source: section.source,
              hz: FixedTickHz,
              seed: section.seed,
            },
          });
        }, "debug hz");
        expectThrow(() => {
          createTimerDevice({
            clock: {
              source: section.source,
              hz: section.hz,
              seed: -1,
            },
          });
        }, "negative seed");
        expectThrow(() => {
          createTimerDevice({
            clock: {
              source: section.source,
              hz: section.hz,
              seed: 1.5,
            },
          });
        }, "fractional seed");
        expectThrow(() => {
          createTimerDevice({
            clock: {
              source: section.source,
              hz: section.hz,
              seed: Number.MAX_SAFE_INTEGER + 1,
            },
          });
        }, "seed past the safe integer");
        expectThrow(() => {
          createTimerDevice({
            clock: {
              source: section.source,
              hz: section.hz,
              seed: section.seed,
              tickHz: FixedTickHz,
            },
          });
        }, "second rate");
        pass("spec-readback");
      }

      /* ------------------------------------------------------------------ */
      /* 3. 自检                                                             */
      /* ------------------------------------------------------------------ */

      /** 跑完全部寄存器合同。任一失败直接抛出，不把设备说成已经接上主板。 */
      export function runTimerSelfCheck(): TimerCheckReport {
        passed.length = 0;
        hostSample = "";
        specSource = "";
        specHz = 0;
        specSeed = 0;
        identity();
        hostSource();
        sharedCount();
        countLatch();
        stageSet();
        ticklessFire();
        cancel();
        stopContinue();
        fixedTick();
        fixedStop();
        coreSplit();
        counterLimit();
        reject();
        realtimeZero();
        realtimeOffset();
        realtimeDeadline();
        specReadback();
        if (hostSample.length === 0) {
          fail("host sample was not recorded");
        }
        if (specSource.length === 0) {
          fail("clock spec was not read back");
        }
        return {
          cases: passed,
          protocol: ActiveProtocol,
          vector: TimerVector,
          cores: CoreCount,
          fixedTickHz: FixedTickHz,
          hostSample,
          source: specSource,
          hz: specHz,
          seed: specSeed,
          seated: false,
        };
      }
    }
  }
}
