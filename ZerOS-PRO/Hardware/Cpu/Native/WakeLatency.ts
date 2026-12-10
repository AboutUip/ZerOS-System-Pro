/**
 * @module ZerOS.Hardware.Cpu.WakeLatency
 * @description 记录产品等待队列从进入 WAITING 到被唤醒的墙钟
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只收锁页上等待槽状态字的成功 CAS：CLAIMED→WAITING 记下时刻，
 * WAITING→WAKING 用 performance.now 的差值记一次唤醒。
 * 没有对应的睡眠时刻就不记。次数从 0 开始，不预置。
 *
 * 调度自检的样本带 schedSelfCheck。产品等待的样本不放这个字段。
 * 旧的毫秒列没有这个字段，只能靠记下的次序分辨；喂入时按这次序把记号写上。
 * 不改让出上界，不启动内核，也不改已经落盘的测量文件。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 记录
 *   2. 读取
 *   3. 不启动内核的喂入检查
 */

/* -------------------------------------------------------------------------- */
/* 1. 记录                                                                     */
/* -------------------------------------------------------------------------- */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      /** swaitq.obr：槽状态字从 3004 起，每槽 5 个字，共 64 槽。 */
      const StateBase = 3004;
      const StateStride = 5;
      const StateSlots = 64;
      const Claimed = 1n;
      const Waiting = 2n;
      const Waking = 3n;

      /**
       * schedInit 的等待队列自检会先做完，并且只留下两次成功的 WAITING→WAKING：
       * 一次是正常唤醒，一次是定时器唤醒。中途那次丢唤醒没有换成 WAKING，不形成样本。
       * 产品等待排在这两次之后。旧记录没有别的记号，只能靠这个次序认出来。
       */
      const SchedulerSelfCheckCount = 2;

      /**
       * 一次唤醒的墙钟。
       * schedSelfCheck 只出现在调度自检上，值固定是 true。
       * 产品等待不带这个字段；不要写成 false，缺字段才表示产品等待。
       */
      export interface WakeMillisecond {
        readonly ms: number;
        readonly schedSelfCheck?: true;
      }

      const asleepAt = new Map<number, number>();
      const samples: WakeMillisecond[] = [];
      let sleeps = 0;
      let wakes = 0;

      function waitStateWord(index: number): boolean {
        if (index < StateBase || index >= StateBase + StateSlots * StateStride) {
          return false;
        }
        return (index - StateBase) % StateStride === 0;
      }

      /**
       * 按下标盖章。0 和 1 是调度自检，其余是产品等待。
       * 非法耗时不进入样本，因此不占用这两个自检名额。
       */
      function takeSample(elapsed: number, index: number): WakeMillisecond | null {
        if (!Number.isFinite(elapsed) || elapsed < 0) {
          return null;
        }
        if (index < SchedulerSelfCheckCount) {
          return { ms: elapsed, schedSelfCheck: true };
        }
        return { ms: elapsed };
      }

      /** 样本上有没有调度自检这个字段，并且值是 true。 */
      function isSchedSelfCheck(sample: WakeMillisecond | undefined): boolean {
        return sample !== undefined
          && Object.hasOwn(sample, "schedSelfCheck")
          && sample.schedSelfCheck === true;
      }

      /**
       * 一次成功的 smp.cas。expected/desired 是交换前后的槽状态。
       * 只有真正换到 WAITING、再被换成 WAKING 的槽才形成一对样本。
       */
      export function noteWaitCas(index: number, expected: bigint, desired: bigint): void {
        if (!waitStateWord(index)) {
          return;
        }
        if (expected === Claimed && desired === Waiting) {
          sleeps += 1;
          asleepAt.set(index, performance.now());
          return;
        }
        if (expected === Waiting && desired === Waking) {
          wakes += 1;
          const started = asleepAt.get(index);
          asleepAt.delete(index);
          if (started === undefined) {
            return;
          }
          /* 即将写入的下标。自检的两次先被记下，所以前两格带标记。 */
          const sample = takeSample(performance.now() - started, samples.length);
          if (sample !== null) {
            samples.push(sample);
          }
        }
      }

      /** 已经记过入睡、还没有被换成 WAKING。唤醒扫描还没做完。 */
      export function waitPending(): boolean {
        return asleepAt.size > 0;
      }

      /* -------------------------------------------------------------------- */
      /* 2. 读取                                                               */
      /* -------------------------------------------------------------------- */

      /**
       * 全量或其中一组的最短、p99、最长。
       * p99 的下标是 ceil(0.99 * n) - 1，和原来的全量算法相同。空列没有数。
       */
      function summarize(values: readonly number[]): {
        readonly minMs: number | null;
        readonly p99Ms: number | null;
        readonly maxMs: number | null;
      } {
        const count = values.length;
        if (count === 0) {
          return { minMs: null, p99Ms: null, maxMs: null };
        }
        const sorted = values.slice().sort((left, right) => left - right);
        const at = Math.min(count - 1, Math.max(0, Math.ceil(0.99 * count) - 1));
        return {
          minMs: sorted[0] ?? null,
          p99Ms: sorted[at] ?? null,
          maxMs: sorted[count - 1] ?? null,
        };
      }

      /**
       * 全部样本按记下的顺序交出去，不排序、不删。
       * samplesMs 仍是毫秒数列。samples 是同一顺序的样本，自检那两格带 schedSelfCheck。
       * 这里的 p99 仍按全量计算，不把自检从这一个数里拿掉。
       */
      export function wakeLatency(): {
        readonly n: number;
        readonly sleeps: number;
        readonly wakes: number;
        readonly minMs: number | null;
        readonly p99Ms: number | null;
        readonly maxMs: number | null;
        readonly samplesMs: readonly number[];
        readonly samples: readonly WakeMillisecond[];
      } {
        const n = samples.length;
        const samplesMs = samples.map((sample) => sample.ms);
        const marked = samples.slice();
        const summary = summarize(samplesMs);
        return {
          n,
          sleeps,
          wakes,
          minMs: summary.minMs,
          p99Ms: summary.p99Ms,
          maxMs: summary.maxMs,
          samplesMs,
          samples: marked,
        };
      }

      /* -------------------------------------------------------------------- */
      /* 3. 不启动内核的喂入检查                                                 */
      /* -------------------------------------------------------------------- */

      /**
       * 不启动内核，不读锁页，也不改模块里已经记下的实样。
       * 调用方把一条旧的毫秒列按原来的顺序喂进来。
       * 前两次标成调度自检；从第三次起不带 schedSelfCheck。
       * productP99Ms 只统计没有这个字段的样本。
       */
      export function checkFedWakeMilliseconds(milliseconds: readonly number[]): {
        readonly n: number;
        readonly selfCheckN: number;
        readonly productN: number;
        readonly productP99Ms: number | null;
        readonly firstTwoAreSelfCheck: boolean;
        readonly productSamplesUnmarked: boolean;
        readonly samples: readonly WakeMillisecond[];
      } {
        const fed: WakeMillisecond[] = [];
        for (const elapsed of milliseconds) {
          const sample = takeSample(elapsed, fed.length);
          if (sample !== null) {
            fed.push(sample);
          }
        }
        const productMs: number[] = [];
        let selfCheckN = 0;
        let productSamplesUnmarked = true;
        for (let index = 0; index < fed.length; index += 1) {
          const sample = fed[index];
          if (sample === undefined) {
            continue;
          }
          if (isSchedSelfCheck(sample)) {
            selfCheckN += 1;
          } else {
            productMs.push(sample.ms);
          }
          /* 第三次起必须没有这个字段。前两格是否盖章另看 firstTwoAreSelfCheck。 */
          if (index >= SchedulerSelfCheckCount && Object.hasOwn(sample, "schedSelfCheck")) {
            productSamplesUnmarked = false;
          }
        }
        const firstTwoAreSelfCheck = fed.length >= SchedulerSelfCheckCount
          && isSchedSelfCheck(fed[0])
          && isSchedSelfCheck(fed[1])
          && selfCheckN === SchedulerSelfCheckCount;
        return {
          n: fed.length,
          selfCheckN,
          productN: productMs.length,
          productP99Ms: summarize(productMs).p99Ms,
          firstTwoAreSelfCheck,
          productSamplesUnmarked,
          samples: fed,
        };
      }
    }
  }
}
