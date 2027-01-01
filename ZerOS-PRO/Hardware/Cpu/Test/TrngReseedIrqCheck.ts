/**
 * @module ZerOS.Hardware.Cpu.TrngReseedIrqCheck
 * @description 向量 52 进入随机数驱动，并调用已有的重播种
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 把同一份入口映像装到 1 号核。zirqTrapEntry 在分发文件里，不在等待用的 main 里。
 * 线 20 为高时，取指边界进入这个入口一次。入口调用 rng.obr 里已经写好的重播种。
 * 重播种按原规则读 10 个 DATA 字，所以返回时水位是 54，不是被抽干的 0。
 * 自检核对这 10 个字就是端口上弹出的 DATA，不是页缓存里的 0。
 * 不改 ChaCha，不删 query(1, 20)，也不把整份驱动记成已经做完。
 * 失败句子是英文 ASCII。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 报告
 *   3. 核心端口上的内存
 *   4. runTrngReseedIrqCheck
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as ConfigRoot } from "../../Entropy/Config/EntropyConfig";
import { ZerOS as TrngRegRoot } from "../../Entropy/Enum/TrngRegister";
import { ZerOS as BitRoot } from "../../Entropy/Enum/TrngBit";
import { ZerOS as SeatRoot } from "../../Motherboard/Seat/EntropySeat";
import { ZerOS as LineRoot } from "../../Motherboard/Seat/EntropyLine";
import { ZerOS as IrqRoot } from "../Bootstrap/CpuIrq";
import { ZerOS as RuntimeRoot } from "../Bootstrap/CpuRuntime";
import { ZerOS as HeaderRoot } from "../Native/ImageContract";
import { ZerOS as ApBootRoot } from "../../Machine/ApBoot.cores.generated";

import { irqBus } from "./IrqBus";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      const BarBaseBytes = ConfigRoot.Hardware.Entropy.BarBaseBytes;
      const BarSizeBytes = ConfigRoot.Hardware.Entropy.BarSizeBytes;
      const RegBlockOffset = ConfigRoot.Hardware.Entropy.RegBlockOffset;
      const FifoWords = ConfigRoot.Hardware.Entropy.FifoWords;
      const MmioBits = ConfigRoot.Hardware.Entropy.MmioBits;
      const IrqLine = ConfigRoot.Hardware.Entropy.IrqLine;
      const TrngRegister = TrngRegRoot.Hardware.Entropy.TrngRegister;
      const ControlBit = BitRoot.Hardware.Entropy.ControlBit;
      const StatusBit = BitRoot.Hardware.Entropy.StatusBit;
      const IrqBit = BitRoot.Hardware.Entropy.IrqBit;
      const seatEntropy = SeatRoot.Hardware.Motherboard.seatEntropy;
      const entropySeatInfo = SeatRoot.Hardware.Motherboard.entropySeatInfo;
      const routeEntropyAccess = SeatRoot.Hardware.Motherboard.routeEntropyAccess;
      const watchEntropyLine = LineRoot.Hardware.Motherboard.watchEntropyLine;
      const noteDeviceLevel = IrqRoot.Hardware.Cpu.noteDeviceLevel;
      const cpuIrqLineState = IrqRoot.Hardware.Cpu.cpuIrqLineState;
      const cpuIrqSnapshot = IrqRoot.Hardware.Cpu.cpuIrqSnapshot;
      const declareCoreCount = RuntimeRoot.Hardware.Cpu.declareCoreCount;
      const acceptMountedCore = RuntimeRoot.Hardware.Cpu.acceptMountedCore;
      const dropCore = RuntimeRoot.Hardware.Cpu.dropCore;
      const nativeInstallTestZbinImage = RuntimeRoot.Hardware.Cpu.nativeInstallTestZbinImage;
      const nativeZirqEntry = RuntimeRoot.Hardware.Cpu.nativeZirqEntry;
      const nativeTvbrSet = RuntimeRoot.Hardware.Cpu.nativeTvbrSet;
      const nativeTestSetTvbrEntry = RuntimeRoot.Hardware.Cpu.nativeTestSetTvbrEntry;
      const schedule = RuntimeRoot.Hardware.Cpu.schedule;
      const startedRun = RuntimeRoot.Hardware.Cpu.startedRun;
      const zcp3CoreReport = RuntimeRoot.Hardware.Cpu.zcp3CoreReport;
      const CoreApBoot = ApBootRoot.Hardware.Machine.CoreApBoot;
      const checkPrefix = "[ZerOS.Hardware.Cpu.TrngReseedIrqCheck]";
      const GuestCore = 1;
      const CallerCore = 0;
      /** 与 rng.mr 的 RngWitness::Base 是同一个字节地址。 */
      const WitnessBase = 78753750n;
      const SeedWords = 10;
      const FifoAfterReseed = FifoWords - SeedWords;
      const Vector = 0x20 + IrqLine;
      const barBit = BigInt(BarBaseBytes) * 8n;
      const barEndBit = barBit + BigInt(BarSizeBytes) * 8n;

      /* ------------------------------------------------------------------ */
      /* 2. 报告                                                             */
      /* ------------------------------------------------------------------ */

      /**
       * 这一刀的摘要。
       * `reseedRan` 只表示向量 52 调用了已有的重播种，并且种子来自 DATA。
       * `driverFinished` 保持假：设备节点和其余驱动路径都还没有收口。
       */
      export interface TrngReseedIrqReport {
        readonly baseBytes: number;
        readonly barBytes: number;
        readonly irqLine: number;
        readonly vector: number;
        readonly entered: 1;
        readonly completed: 1;
        readonly eoi: 0;
        readonly fifoBefore: 64;
        readonly fifoAfter: 54;
        readonly seedWords: 10;
        readonly reseedCount: 1;
        readonly reseedRan: true;
        readonly seedFromData: true;
        readonly driverFinished: false;
        readonly seed: readonly number[];
      }

      function fail(message: string): never {
        throw new Error(`${checkPrefix} ${message}`);
      }

      function bitOf(byteOffset: number): bigint {
        return BigInt(BarBaseBytes + byteOffset) * 8n;
      }

      function readWord(byteOffset: number): number {
        const routed = routeEntropyAccess(bitOf(byteOffset), MmioBits, false, 0n);
        if (!routed.hit || !routed.ok) {
          fail(`read missed at ${String(byteOffset)}`);
        }
        return Number(routed.value) >>> 0;
      }

      function writeWord(byteOffset: number, value: number): void {
        const routed = routeEntropyAccess(bitOf(byteOffset), MmioBits, true, BigInt(value));
        if (!routed.hit || !routed.ok) {
          fail(`write missed at ${String(byteOffset)}`);
        }
      }

      /**
       * 座位上的电平仍交给已经通过的 noteDeviceLevel。
       * 这里不另写一条登记或拉高的路径。
       */
      function followSeat(): void {
        watchEntropyLine((line, high): void => {
          const noted = noteDeviceLevel(line, high);
          if (!noted.ok) {
            fail(`ZIRQ did not take line ${String(line)} (${noted.code})`);
          }
        });
      }

      function readStoredWord(ram: ReadonlyMap<number, number>, address: bigint): bigint {
        const start = Number(address);
        let value = 0n;
        for (let index = 0; index < 8; index += 1) {
          value |= BigInt(ram.get(start + index) ?? 0) << BigInt(index * 8);
        }
        return value;
      }

      function witnessWord(ram: ReadonlyMap<number, number>, index: number): bigint {
        return readStoredWord(ram, WitnessBase + BigInt(index) * 8n);
      }

      /** 端口在回调里追加。直接读 length 会被收成常量 0，这里重新数一次。 */
      function wordCount(words: readonly number[]): number {
        return words.length;
      }

      /* ------------------------------------------------------------------ */
      /* 3. 核心端口上的内存                                                 */
      /* ------------------------------------------------------------------ */

      /**
       * 原生取指在这条线程上跑，访存仍走核心端口。
       * 应答只提供字节。trng0 的 32 位访问交给已经坐上的设备，其它宽度直接拒绝，
       * 避免页填充把 DATA 读成 0。DATA 的每一次 32 位读都记下来，用来核对种子。
       */
      function mountRam(ordinal: number, dataWords: number[]): Map<number, number> {
        const channel = new MessageChannel();
        const ram = new Map<number, number>();
        channel.port2.onmessage = (event: MessageEvent): void => {
          const data: unknown = event.data as unknown;
          answerCore(channel.port2, ram, dataWords, data);
        };
        channel.port2.start();
        acceptMountedCore(ordinal, channel.port1);
        return ram;
      }

      function postCore(port: MessagePort, message: Record<string, unknown>): void {
        queueMicrotask((): void => {
          port.postMessage(message);
        });
      }

      function asRecord(value: unknown): Record<string, unknown> | null {
        if (typeof value !== "object" || value === null || Array.isArray(value)) {
          return null;
        }
        return value as Record<string, unknown>;
      }

      function asUnknownList(value: unknown): readonly unknown[] | null {
        if (!Array.isArray(value)) {
          return null;
        }
        const items: unknown[] = [];
        for (const item of value) {
          items.push(item as unknown);
        }
        return items;
      }

      function wordBytes(value: number): Uint8Array {
        const word = value >>> 0;
        return new Uint8Array([
          word & 0xff,
          (word >>> 8) & 0xff,
          (word >>> 16) & 0xff,
          (word >>> 24) & 0xff,
        ]);
      }

      function readRam(ram: ReadonlyMap<number, number>, bit: bigint, length: number): Uint8Array {
        const start = Number(bit / 8n);
        const bytes = new Uint8Array(length);
        for (let index = 0; index < length; index += 1) {
          bytes[index] = ram.get(start + index) ?? 0;
        }
        return bytes;
      }

      function writeRam(ram: Map<number, number>, bit: bigint, bytes: Uint8Array): void {
        const start = Number(bit / 8n);
        for (let index = 0; index < bytes.length; index += 1) {
          ram.set(start + index, bytes[index] ?? 0);
        }
      }

      function overlapsBar(bit: bigint, length: number): boolean {
        if (bit < 0n || length < 1) {
          return false;
        }
        const end = bit + BigInt(length) * 8n;
        return bit < barEndBit && end > barBit;
      }

      function oneDeviceWord(bit: bigint, length: number): boolean {
        return length === 4 && bit % 32n === 0n && bit >= barBit && bit + 32n <= barEndBit;
      }

      function readVisible(
        ram: ReadonlyMap<number, number>,
        dataWords: number[],
        bit: bigint,
        length: number,
      ): Uint8Array | string {
        if (!overlapsBar(bit, length)) {
          return readRam(ram, bit, length);
        }
        if (!oneDeviceWord(bit, length)) {
          return "mmio span is not one 32-bit word";
        }
        const routed = routeEntropyAccess(bit, MmioBits, false, 0n);
        if (!routed.hit || !routed.ok) {
          return "mmio read missed";
        }
        const word = Number(routed.value) >>> 0;
        if (bit === bitOf(RegBlockOffset + TrngRegister.Data)) {
          dataWords.push(word);
        }
        return wordBytes(word);
      }

      function writeVisible(ram: Map<number, number>, bit: bigint, bytes: Uint8Array): string | null {
        if (!overlapsBar(bit, bytes.length)) {
          writeRam(ram, bit, bytes);
          return null;
        }
        if (!oneDeviceWord(bit, bytes.length)) {
          return "mmio span is not one 32-bit word";
        }
        const value = (bytes[0] ?? 0)
          + ((bytes[1] ?? 0) * 256)
          + ((bytes[2] ?? 0) * 65536)
          + ((bytes[3] ?? 0) * 16777216);
        const routed = routeEntropyAccess(bit, MmioBits, true, BigInt(value >>> 0));
        if (!routed.hit || !routed.ok) {
          return "mmio write missed";
        }
        return null;
      }

      function answerCore(port: MessagePort, ram: Map<number, number>, dataWords: number[], data: unknown): void {
        const record = asRecord(data);
        const kind = record?.["kind"];
        if (kind === "wipe") {
          postCore(port, { kind: "wiped" });
          return;
        }
        if (kind === "cache") {
          postCore(port, {
            kind: "cached",
            addresses: [],
            bytes: [],
            scratch: [],
            frameHeld: false,
            frame: 0n,
          });
          return;
        }
        if (kind === "cache-clear" || kind === "cache-plant") {
          postCore(port, { kind: "cache-planted", ok: true });
          return;
        }
        if (kind === "cache-seed") {
          postCore(port, { kind: "cache-seeded", ok: true });
          return;
        }
        if (kind === "plant") {
          postCore(port, { kind: "planted", ok: true });
          return;
        }
        if (kind === "span") {
          const address = record?.["address"];
          const length = record?.["length"];
          if (typeof address !== "bigint" || typeof length !== "number" || !Number.isInteger(length) || length < 1 || length > 262144) {
            postCore(port, { kind: "span", ok: false, message: "span length is out of range" });
            return;
          }
          const visible = readVisible(ram, dataWords, address, length);
          if (typeof visible === "string") {
            postCore(port, { kind: "span", ok: false, message: visible });
            return;
          }
          postCore(port, { kind: "span", ok: true, bytes: visible });
          return;
        }
        if (kind === "store-span") {
          const address = record?.["address"];
          const bytes = record?.["bytes"];
          if (typeof address !== "bigint" || !(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > 262144) {
            postCore(port, { kind: "stored", ok: false, message: "store span is out of range" });
            return;
          }
          const problem = writeVisible(ram, address, bytes);
          postCore(port, problem === null
            ? { kind: "stored", ok: true }
            : { kind: "stored", ok: false, message: problem });
          return;
        }
        if (kind === "store-spans") {
          const addresses = asUnknownList(record?.["addresses"]);
          const parts = asUnknownList(record?.["parts"]);
          if (addresses === null || parts === null) {
            postCore(port, { kind: "stored", ok: false, message: "store spans are incomplete" });
            return;
          }
          if (addresses.length !== parts.length || addresses.length < 1) {
            postCore(port, { kind: "stored", ok: false, message: "store spans are incomplete" });
            return;
          }
          for (let index = 0; index < addresses.length; index += 1) {
            const address = addresses[index];
            const bytes = parts[index];
            if (typeof address !== "bigint" || !(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > 262144) {
              postCore(port, { kind: "stored", ok: false, message: "store span is out of range" });
              return;
            }
            const problem = writeVisible(ram, address, bytes);
            if (problem !== null) {
              postCore(port, { kind: "stored", ok: false, message: problem });
              return;
            }
          }
          postCore(port, { kind: "stored", ok: true });
          return;
        }
      }

      function waitLimit(ms: number): Promise<never> {
        return new Promise((_resolve, reject): void => {
          setTimeout((): void => {
            reject(new Error(`${checkPrefix} driver interrupt entry timed out`));
          }, ms);
        });
      }

      /* ------------------------------------------------------------------ */
      /* 4. runTrngReseedIrqCheck                                            */
      /* ------------------------------------------------------------------ */

      /**
       * 线先拉高，再让驱动入口在第一条指令边界跑已有的重播种。
       * 返回后水位应是 54。这 10 个字是驱动自己读的，不是把 FIFO 抽干。
       */
      export async function runTrngReseedIrqCheck(image: Uint8Array): Promise<TrngReseedIrqReport> {
        if (Vector !== 52 || FifoAfterReseed !== 54) {
          fail("vector 52 or the 10-word reseed no longer matches the driver");
        }
        const symbols = HeaderRoot.Hardware.Cpu.inspectImage(image, { role: "exec" }).zbin.symbols;
        const entry = symbols.find((item) => item.name === "zirqTrapEntry") ?? null;
        if (entry === null) {
          fail("driver image has no zirqTrapEntry");
        }
        const dataWords: number[] = [];
        const mounted: number[] = [];
        let guestRam: Map<number, number> | null = null;
        try {
          declareCoreCount(8);
          mountRam(CallerCore, dataWords);
          mounted.push(CallerCore);
          guestRam = mountRam(GuestCore, dataWords);
          mounted.push(GuestCore);
          followSeat();
          seatEntropy();
          const info = entropySeatInfo();
          if (!info.seated || info.baseBytes !== BarBaseBytes || info.barBytes !== BarSizeBytes || info.irqLine !== IrqLine) {
            fail("trng0 seat does not match the published BAR");
          }
          const busRam = guestRam;
          await nativeInstallTestZbinImage(CallerCore, BigInt(GuestCore), image, irqBus(
            (bit, length) => readVisible(busRam, dataWords, bit, length),
            (bit, bytes) => writeVisible(busRam, bit, bytes),
          ));
          const entryPc = nativeZirqEntry(GuestCore);
          if (entryPc === 0n || entryPc % 8n !== 0n) {
            fail("zirqTrapEntry was not published from the driver image");
          }
          const tvbr = RuntimeRoot.Hardware.Cpu.busByteAddress(CoreApBoot.TvbrBaseBits(GuestCore));
          if (nativeTvbrSet(GuestCore, tvbr) !== 0) {
            fail("TVBR base was rejected");
          }
          for (let vector = 0x20; vector <= 0x3f; vector += 1) {
            const wrote = await nativeTestSetTvbrEntry(GuestCore, vector, entryPc, 3n);
            if (wrote !== 0) {
              fail(`TVBR entry ${String(vector)} was rejected`);
            }
          }
          const block = RegBlockOffset;
          writeWord(block + TrngRegister.IrqMask, IrqBit.Data);
          writeWord(block + TrngRegister.Control, ControlBit.Enable | ControlBit.IrqEnable);
          const status = readWord(block + TrngRegister.Status);
          if ((status & StatusBit.Ready) === 0 || (status & StatusBit.HealthFail) !== 0 || (status & StatusBit.Error) !== 0) {
            fail("device was not ready after ENABLE");
          }
          const fifoBefore = readWord(block + TrngRegister.FifoLevel);
          if (fifoBefore !== FifoWords) {
            fail("DATA was not ready after ENABLE");
          }
          const seated = cpuIrqLineState(IrqLine);
          if (seated === null || !seated.registered || seated.trigger !== "level" || !seated.asserted || seated.vector !== Vector) {
            fail("line 20 was not high on vector 52");
          }
          if (wordCount(dataWords) !== 0) {
            fail("DATA was popped before the driver entry");
          }
          schedule(GuestCore);
          try {
            await Promise.race([startedRun(GuestCore), waitLimit(8000)]);
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : "driver entry failed";
            if (message.includes("timed out")) {
              const frame = zcp3CoreReport(GuestCore);
              fail(`driver interrupt entry timed out at pc ${frame?.pc ?? "unknown"}`);
            }
            throw error;
          }
          const mark = witnessWord(guestRam, 0);
          if (mark === 2n) {
            fail("driver interrupt entry did not run");
          }
          if (mark === 0n) {
            fail("reseed witness was not written");
          }
          const result = witnessWord(guestRam, 1);
          const reseedCount = witnessWord(guestRam, 2);
          const ready = witnessWord(guestRam, 3);
          const health = witnessWord(guestRam, 4);
          if (mark !== 1n || result !== 0n || reseedCount !== 1n || ready !== 1n || health !== 1n) {
            fail(`reseed did not succeed (mark=${mark.toString()} result=${result.toString()} count=${reseedCount.toString()} ready=${ready.toString()} health=${health.toString()})`);
          }
          if (wordCount(dataWords) !== SeedWords) {
            fail(`DATA pops were ${String(wordCount(dataWords))}, not the 10 seed words`);
          }
          const seed: number[] = [];
          let allZero = true;
          for (let index = 0; index < SeedWords; index += 1) {
            const stored = witnessWord(guestRam, 5 + index);
            const popped = dataWords[index] ?? 0;
            if (stored !== BigInt(popped)) {
              fail(`seed word ${String(index)} was ${stored.toString()} but DATA popped ${String(popped)}`);
            }
            if (popped !== 0) {
              allZero = false;
            }
            seed.push(popped);
          }
          if (allZero) {
            fail("seed words were zeros from the page cache");
          }
          const fifoAfter = readWord(block + TrngRegister.FifoLevel);
          if (fifoAfter !== FifoAfterReseed) {
            fail(`FIFO level after reseed was ${String(fifoAfter)}, not 54`);
          }
          const snap = cpuIrqSnapshot();
          const cpu = snap.cpus.find((item) => item.cpu === GuestCore);
          const enteredOnce = cpu?.delivered === 1
            && cpu.completed === 1
            && cpu.eoi === 0
            && cpu.nest === 0
            && cpu.lastVector === Vector
            && cpu.maxNest === 1;
          if (!enteredOnce) {
            fail(`vector 52 did not complete once (delivered=${String(cpu?.delivered ?? -1)} completed=${String(cpu?.completed ?? -1)} eoi=${String(cpu?.eoi ?? -1)} vector=${String(cpu?.lastVector ?? -1)} nest=${String(cpu?.nest ?? -1)} maxNest=${String(cpu?.maxNest ?? -1)})`);
          }
          return {
            baseBytes: BarBaseBytes,
            barBytes: BarSizeBytes,
            irqLine: IrqLine,
            vector: Vector,
            entered: 1,
            completed: 1,
            eoi: 0,
            fifoBefore: 64,
            fifoAfter: 54,
            seedWords: 10,
            reseedCount: 1,
            reseedRan: true,
            seedFromData: true,
            driverFinished: false,
            seed,
          };
        } finally {
          for (const ordinal of mounted) {
            dropCore(ordinal);
          }
        }
      }
    }
  }
}
