/**
 * @module ZerOS.Hardware.Clock.ClockSpec
 * @description 从 MachineSpec 读出 ZCLK1 的时间源、Hz 和确定性 seed
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只核对 `MachineSpec.v2.draft.json` 的 `clock` 段，或自检递进来的同一形状。
 * 缺字段、多字段、时间源对不上、Hz 不是这只计数器的纳秒速率、seed 不是安全整数，都直接失败。
 * 不采样 HostClock，不把 seed 加进计数，也不把 Hz 换成调试用的 1 kHz。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. ClockSpec
 *   3. 读取
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import draftSpec from "../../Machine/MachineSpec.v2.draft.json" with { type: "json" };
import { ZerOS as ConfigRoot } from "../Config/ClockConfig";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Clock {
      const HostMonotonicSource = ConfigRoot.Hardware.Clock.HostMonotonicSource;
      const NanosPerSecond = ConfigRoot.Hardware.Clock.NanosPerSecond;
      const specPrefix = "[ZerOS.Hardware.Clock.ClockSpec]";

      /* ------------------------------------------------------------------ */
      /* 2. 读出的三段                                                       */
      /* ------------------------------------------------------------------ */

      /**
       * 启动时留下的规格。
       * `source` 只标明默认读口是宿主单调纳秒。`hz` 是这只计数器每秒的个数，不是调试节拍。
       * `seed` 原样留下，不参与计数。
       */
      export interface ClockSpec {
        /** MachineSpec `clock.source`。这一只设备只接受宿主单调纳秒。 */
        readonly source: string;
        /** MachineSpec `clock.hz`。必须等于每秒的纳秒数。 */
        readonly hz: number;
        /** MachineSpec `clock.seed`。安全非负整数。不挪动单调计数。 */
        readonly seed: number;
      }

      /* ------------------------------------------------------------------ */
      /* 3. 读取                                                             */
      /* ------------------------------------------------------------------ */

      function isAsciiText(text: string): boolean {
        for (let index = 0; index < text.length; index += 1) {
          const code = text.charCodeAt(index);
          if (code < 0x20 || code > 0x7e) {
            return false;
          }
        }
        return true;
      }

      function fail(message: string): never {
        /* 失败句子必须是英文点阵能画的 ASCII。键名若夹了别的字符，就不把它拼进句子。 */
        const text = isAsciiText(message) ? message : "clock spec is invalid";
        throw new Error(`${specPrefix} ${text}`);
      }

      function isClockRecord(value: unknown): value is Record<string, unknown> {
        return typeof value === "object" && value !== null && !Array.isArray(value);
      }

      function requireField(record: Record<string, unknown>, key: "source" | "hz" | "seed"): unknown {
        if (!Object.hasOwn(record, key)) {
          fail(`clock.${key} is missing`);
        }
        return record[key];
      }

      /**
       * 多出来的键不忽略。
       * 旁边若再放一个 tickHz，静默丢掉就会变成第二套频率。
       */
      function rejectUnknown(record: Record<string, unknown>): void {
        const allowed: readonly string[] = ["source", "hz", "seed"];
        for (const key of Object.keys(record)) {
          if (allowed.includes(key)) {
            continue;
          }
          if (isAsciiText(key)) {
            fail(`clock.${key} is not a clock field`);
          }
          fail("clock has an unknown field");
        }
      }

      /**
       * 核对一段 clock。
       * 不补默认值：缺了或越界就失败，调用方不能改去用 1 kHz 或另一条时间轴。
       */
      export function readClockSpec(section: unknown): ClockSpec {
        if (!isClockRecord(section)) {
          fail("clock section is missing");
        }
        const source = requireField(section, "source");
        const hz = requireField(section, "hz");
        const seed = requireField(section, "seed");
        /* 只有宿主单调纳秒这一只读口。别的名字不是把计数器换到另一套实现。 */
        if (typeof source !== "string" || source !== HostMonotonicSource) {
          fail("clock.source is out of range");
        }
        /*
         * 计数每个数是 1 纳秒，所以 Hz 必须等于每秒的纳秒数。
         * 1000 是调试节拍，写进这里会把这只钟说成慢一千倍。不改读口，直接拒绝。
         */
        const counterHz = Number(NanosPerSecond);
        if (!Number.isSafeInteger(counterHz)) {
          fail("clock.hz is out of range");
        }
        /* 用规格里的数字本身。它必须等于计数器的纳秒速率，不相等就失败，不改成 counterHz。 */
        if (typeof hz !== "number" || hz !== counterHz) {
          fail("clock.hz is out of range");
        }
        /*
         * JSON 数字超过 2^53-1 会丢低位。与其收成另一个 seed，不如判越界。
         * 负数同样拒绝。合法的 seed 只被记住，不加到计数上。
         */
        if (typeof seed !== "number" || !Number.isSafeInteger(seed) || seed < 0) {
          fail("clock.seed is out of range");
        }
        rejectUnknown(section);
        return {
          source,
          hz,
          seed,
        };
      }

      /**
       * 设备不另带 clock 段时，读仓库里的草案。
       * 段本身不在，就按缺段失败，不退回写死的另一套数。
       */
      export function readPublishedClockSpec(): ClockSpec {
        if (!Object.hasOwn(draftSpec, "clock")) {
          fail("clock section is missing");
        }
        return readClockSpec(draftSpec.clock);
      }
    }
  }
}
