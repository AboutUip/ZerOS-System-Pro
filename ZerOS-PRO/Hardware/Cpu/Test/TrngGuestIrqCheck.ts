/**
 * @module ZerOS.Hardware.Cpu.TrngGuestIrqCheck
 * @description 客程序的现有中断入口看见 trng0 的 IRQ 20 一次
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 把一份已经编译好的 ZBIN 装到 1 号核。映像导出 zirqTrapEntry，宿主按现有
 * TVBR 规则把它填进 0x20 到 0x3F。线 20 为高时，取指边界上的那条外部中断路径
 * 进入这个入口一次。入口只把「看见了」写成 1，不空等，也不读 DATA。
 * 返回之后才按已经通过的清源规则把 FIFO 降到水位以下并清状态，线可以因此变低。
 * 不改电平投递，不改 32 位 MMIO 弹出，不改驱动里的 ChaCha。
 * 这一次 complete 只表示入口看见了这一次。驱动阶段仍未做完。
 * 失败句子是英文 ASCII。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 报告
 *   3. 核心端口上的内存
 *   4. runTrngGuestIrqCheck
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
      const WatermarkWords = ConfigRoot.Hardware.Entropy.WatermarkWords;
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
      /* 装入原生映像时才会接上取指。这里持有导出名，避免打包把这一模块摇掉。 */
      const checkPrefix = "[ZerOS.Hardware.Cpu.TrngGuestIrqCheck]";
      const GuestCore = 1;
      const CallerCore = 0;
      /** 1 号核 KCPU 基址再加 512 字节。和客程序里的 SeenBytes 是同一个数。 */
      const SeenBytes = 67109376n;
      const barBit = BigInt(BarBaseBytes) * 8n;
      const barEndBit = barBit + BigInt(BarSizeBytes) * 8n;

      /* ------------------------------------------------------------------ */
      /* 2. 报告                                                             */
      /* ------------------------------------------------------------------ */

      /**
       * 这一刀的摘要。
       * `complete` 为真只表示入口看见了 IRQ 20 一次。
       * 驱动阶段没有因此做完。
       */
      export interface TrngGuestIrqReport {
        readonly baseBytes: number;
        readonly barBytes: number;
        readonly irqLine: number;
        readonly vector: number;
        readonly seen: 1;
        readonly entered: 1;
        readonly completed: 1;
        readonly eoi: 0;
        readonly fifoAfterEntry: number;
        readonly lineHigh: true;
        readonly lineLow: true;
        readonly handlerRan: true;
        readonly complete: true;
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

      function lineAsserted(): boolean {
        return cpuIrqLineState(IrqLine)?.asserted === true;
      }

      function rawBit(): boolean {
        const raw = cpuIrqSnapshot().controller.rawStatus;
        return ((raw >>> IrqLine) & 1) === 1;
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

      /* ------------------------------------------------------------------ */
      /* 3. 核心端口上的内存                                                 */
      /* ------------------------------------------------------------------ */

      /**
       * 原生取指在这条线程上跑，访存仍走核心端口。
       * 应答只提供字节。trng0 的 32 位访问交给已经坐上的设备，其它宽度直接拒绝，
       * 避免页填充把 DATA 读出去。
       */
      function mountRam(ordinal: number): Map<number, number> {
        const channel = new MessageChannel();
        const ram = new Map<number, number>();
        channel.port2.onmessage = (event: MessageEvent): void => {
          const data: unknown = event.data as unknown;
          answerCore(channel.port2, ram, data);
        };
        channel.port2.start();
        acceptMountedCore(ordinal, channel.port1);
        return ram;
      }

      function postCore(port: MessagePort, message: Record<string, unknown>): void {
        /* 端口若同步把应答送回，取指会在这次回调里再发下一条。排到微任务之后再送。 */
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

      /**
       * 只接受单独的 32 位设备访问。
       * 更宽的段若盖住 BAR，按失败回答，不把 DATA 当成普通内存读出来。
       */
      function readVisible(ram: ReadonlyMap<number, number>, bit: bigint, length: number): Uint8Array | string {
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
        return wordBytes(Number(routed.value));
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

      function answerCore(port: MessagePort, ram: Map<number, number>, data: unknown): void {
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
          const visible = readVisible(ram, address, length);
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
            reject(new Error(`${checkPrefix} guest interrupt entry timed out`));
          }, ms);
        });
      }

      /**
       * 入口返回之后才清源。
       * 水位还在时不能把 FIFO 读空，否则设备会按现有规则再装满。
       */
      function clearSource(): void {
        let guard = 0;
        while (readWord(RegBlockOffset + TrngRegister.FifoLevel) >= WatermarkWords) {
          guard += 1;
          if (guard > FifoWords) {
            fail("FIFO drain did not fall below the watermark");
          }
          readWord(RegBlockOffset + TrngRegister.Data);
        }
        if (readWord(RegBlockOffset + TrngRegister.FifoLevel) === 0) {
          fail("FIFO drain emptied the queue and refilled it");
        }
        writeWord(RegBlockOffset + TrngRegister.IrqStatus, IrqBit.Data);
      }

      /* ------------------------------------------------------------------ */
      /* 4. runTrngGuestIrqCheck                                             */
      /* ------------------------------------------------------------------ */

      /**
       * 线先拉高，再让客程序从第一条指令边界进入现有入口。
       * 入口返回后 FIFO 仍应是满的。清源放在这次返回之后。
       */
      export async function runTrngGuestIrqCheck(image: Uint8Array): Promise<TrngGuestIrqReport> {
        if (RuntimeRoot.Hardware.Cpu.busByteAddress(CoreApBoot.KcpuBaseBits(GuestCore)) + 512n !== SeenBytes) {
          fail("guest seen address does not match KCPU");
        }
        const symbols = HeaderRoot.Hardware.Cpu.inspectImage(image, { role: "exec" }).zbin.symbols;
        const entry = symbols.find((item) => item.name === "zirqTrapEntry") ?? null;
        if (entry === null) {
          fail("guest image has no zirqTrapEntry");
        }
        const mounted: number[] = [];
        let guestRam: Map<number, number> | null = null;
        try {
          declareCoreCount(8);
          mountRam(CallerCore);
          mounted.push(CallerCore);
          guestRam = mountRam(GuestCore);
          mounted.push(GuestCore);
          /* (1) 先听座位，再坐设备。初始低电平只登记，不另拉高。 */
          followSeat();
          seatEntropy();
          const info = entropySeatInfo();
          if (!info.seated || info.baseBytes !== BarBaseBytes || info.barBytes !== BarSizeBytes || info.irqLine !== IrqLine) {
            fail("trng0 seat does not match the published BAR");
          }
          const busRam = guestRam;
          await nativeInstallTestZbinImage(CallerCore, BigInt(GuestCore), image, irqBus(
            (bit, length) => readVisible(busRam, bit, length),
            (bit, bytes) => writeVisible(busRam, bit, bytes),
          ));
          const entryPc = nativeZirqEntry(GuestCore);
          if (entryPc === 0n || entryPc % 8n !== 0n) {
            fail("zirqTrapEntry was not published from the image");
          }
          const tvbr = RuntimeRoot.Hardware.Cpu.busByteAddress(CoreApBoot.TvbrBaseBits(GuestCore));
          if (nativeTvbrSet(GuestCore, tvbr) !== 0) {
            fail("TVBR base was rejected");
          }
          /* (2) 0x20..0x3F 仍共用这一个入口。标志沿用现有的 K-only 与每核 IRQ 栈。 */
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
          const full = readWord(block + TrngRegister.FifoLevel);
          if (full !== FifoWords) {
            fail("DATA was not ready after ENABLE");
          }
          const seated = cpuIrqLineState(IrqLine);
          if (seated === null || !seated.registered || seated.trigger !== "level" || !seated.asserted || seated.vector !== 0x20 + IrqLine) {
            fail("line 20 was not high on the existing controller");
          }
          /* (3) 线已经为高。下一次取指边界进入入口，不在这里挑选或 EOI。 */
          schedule(GuestCore);
          try {
            await Promise.race([startedRun(GuestCore), waitLimit(4000)]);
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : "guest failed";
            if (message.includes("timed out")) {
              const frame = zcp3CoreReport(GuestCore);
              fail(`guest interrupt entry timed out at pc ${frame?.pc ?? "unknown"}`);
            }
            throw error;
          }
          const seen = readStoredWord(guestRam, SeenBytes);
          if (seen === 2n) {
            fail("guest interrupt entry did not run");
          }
          if (seen !== 1n) {
            fail(`guest interrupt entry recorded ${seen.toString()}`);
          }
          const fifoAfterEntry = readWord(block + TrngRegister.FifoLevel);
          if (fifoAfterEntry !== FifoWords) {
            fail("handler drained the FIFO");
          }
          if (!lineAsserted() || !rawBit()) {
            fail("line 20 dropped before the handler returned");
          }
          const snap = cpuIrqSnapshot();
          const cpu = snap.cpus.find((item) => item.cpu === GuestCore);
          /* 返回之后栈已空，lastLine 按现有完成路径写成 -1。向量仍留在 lastVector。 */
          const enteredOnce = cpu?.delivered === 1
            && cpu.completed === 1
            && cpu.eoi === 0
            && cpu.nest === 0
            && cpu.lastVector === seated.vector
            && cpu.maxNest === 1;
          if (!enteredOnce) {
            fail(`guest interrupt entry did not complete once (delivered=${String(cpu?.delivered ?? -1)} completed=${String(cpu?.completed ?? -1)} eoi=${String(cpu?.eoi ?? -1)} vector=${String(cpu?.lastVector ?? -1)} nest=${String(cpu?.nest ?? -1)} maxNest=${String(cpu?.maxNest ?? -1)})`);
          }
          /* (4) 入口已经返回。清源沿用水位和写 1 清状态，不在入口里做。 */
          clearSource();
          const after = cpuIrqLineState(IrqLine);
          if (after === null || after.asserted || rawBit() || (readWord(block + TrngRegister.IrqStatus) & IrqBit.Data) !== 0) {
            fail("line 20 stayed high after the request was cleared");
          }
          return {
            baseBytes: BarBaseBytes,
            barBytes: BarSizeBytes,
            irqLine: IrqLine,
            vector: after.vector,
            seen: 1,
            entered: 1,
            completed: 1,
            eoi: 0,
            fifoAfterEntry,
            lineHigh: true,
            lineLow: true,
            handlerRan: true,
            complete: true,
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
