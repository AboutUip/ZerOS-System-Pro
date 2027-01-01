/** Per-core worker for CPU provider registers, memory and device transactions. */
import { ZerOS as ConfigRoot } from "../Config/CpuConfig";
import { ZerOS as MachineLayoutRoot } from "../../Machine/MachineLayout.generated";
import { ZerOS as GpuConfigRoot } from "../../Gpu/Config/GpuConfig";
import { ZerOS as MailboxRoot } from "../../Motherboard/Host/Mailbox";
import { ZerOS as MetricPageRoot } from "../../Motherboard/Host/MetricPage";
import { ZerOS as TracePageRoot } from "../../Diagnostics/Host/TracePage";
import { ZerOS as PerfProbeRoot } from "../../Diagnostics/Host/PerfProbePage";
import { ZerOS as PerfProbeEntryRoot } from "../../Diagnostics/Structure/PerfProbeEntry";
import { ZerOS as TraceOpRoot } from "../../Diagnostics/Enum/TraceOp";
import { ZerOS as RamPagePoolRoot } from "../../Memory/Space/RamPagePool";
import { ZerOS as FloatRoot } from "../Native/FloatOps";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      const RegisterCount = ConfigRoot.Hardware.Cpu.Config.RegisterCount;
      const Machine = MachineLayoutRoot.Hardware.Machine;
      const corePrefix = "[ZerOS.Hardware.Cpu.Core]";
      const SpanCeilBytes = MailboxRoot.Hardware.Motherboard.SpanCeilBytes;
      const FrameEdgeMax = GpuConfigRoot.Hardware.Gpu.Config.FrameEdgeMax;
      const FramePixelMaxCount = GpuConfigRoot.Hardware.Gpu.Config.FramePixelMaxCount;
      const attachMetricPage = MetricPageRoot.Hardware.Motherboard.attachMetricPage;
      const attachTracePage = TracePageRoot.Hardware.Diagnostics.attachTracePage;
      const attachPerfProbePage = PerfProbeRoot.Hardware.Diagnostics.attachPerfProbePage;
      const detachPerfProbePage = PerfProbeRoot.Hardware.Diagnostics.detachPerfProbePage;
      const perfCounter = PerfProbeRoot.Hardware.Diagnostics.perfCounter;
      const PerfProbeKind = PerfProbeEntryRoot.Hardware.Diagnostics.PerfProbeKind;
      const FloatOps = FloatRoot.Hardware.Cpu;
      const traceSpanBegin = TracePageRoot.Hardware.Diagnostics.traceSpanBegin;
      const traceSpanEnd = TracePageRoot.Hardware.Diagnostics.traceSpanEnd;
      const traceInstant = TracePageRoot.Hardware.Diagnostics.traceInstant;
      const TraceOp = TraceOpRoot.Hardware.Diagnostics.TraceOp;
      const TraceLayer = TraceOpRoot.Hardware.Diagnostics.TraceLayer;

      let running = false;
      let board: MessagePort | null = null;
      let cpu: MessagePort | null = null;
      let waiting = false;
      /** 正在等主板回复的端口 span；一条核心同期只有一条出核命令�?*/
      let portTrace = 0;
      /** 端口 span 的种类，写在 A0 的高 8 位�?*/
      const PortXchg = 1;
      const PortFill = 2;
      const PortCarry = 3;
      const PortOffer = 4;
      /** 读访存回来之后要写入的寄存器。写访存不使用�?*/
      let pendingRegister: number | null = null;
      /** inbox 还要把“是否取到”写入另一个寄存器�?*/
      let pendingFound: number | null = null;
      const registers = new Array<bigint>(RegisterCount).fill(0n);

      function asRecord(data: unknown): Record<string, unknown> | null {
        if (typeof data !== "object" || data === null || Array.isArray(data)) {
          return null;
        }
        return data as Record<string, unknown>;
      }

      /** 浮点位型来回转换共用这一小块，避免本地突发里每条都分配缓冲�?*/
      const floatRaw = new ArrayBuffer(8);
      const floatView = new DataView(floatRaw);
      /* carry 把字节写在主板上。这一核心若还留着同一段的旧八位组，下一次装入会读到旧的�?*/
      let carriedSpan: { readonly start: bigint; readonly count: number } | null = null;
      const Store64 = 10;
      /**
       * 这一核心已经写过、别的核心读不到的八位组。键是位地址除以 8�?       * 设置画面每次重画都要再读同一批字符串、行表和栈上的局部变量。写过之后就在这里读，不再每个字节都问一次内存�?       * 没写过的地址仍走内存，所以别的设备事先放好的数据还在�?       * capture 把这张表、临时字和帧字一起抄走，restore 整份换上。install �?release 成功时清掉，下一份程序才不会读到上一份留下的栈�?       */
      const keptOctets = new Map<bigint, number>();
      /**
       * 窗口外、还没交上主板的写入。键�?keptOctets 相同�?       * 系统调用前只扫这张表，不必把栈上的局部变量再扫一遍�?       * 交上主板之后从这里拿掉，下一次调用只交新写的字节�?       */
      const dirtyOctets = new Set<bigint>();
      /**
       * 这一次执行里从内存读回来的八位组�?       * 程序正文和字符串只在装入时写过，本核心没�?store，原先每个字节都要再问一次内存�?       * 核心停下来时整表丢掉：系统调用返回前，监督核可能已经改过这些地址�?       */
      const readCache = new Map<bigint, number>();
      /**
       * 一次读入只留一�?Uint8Array。满 4KB 的块用下标指回这份，不再�?4KB 新开一块�?       * 每页十几�?4KB 数组会把年轻代撑满，回收一次就停一百多毫秒，命令中间出现整秒空档�?       * 跨过块边界的头尾仍逐字节放�?readCache，避免把没读到的位置当成 0�?       */
      const readBlockShift = 12n;
      const readBlockSize = 4096;
      const readSpans: { base: bigint; baseNumber: number; bytes: Uint8Array; view: DataView }[] = [];
      const readBlockIndex = new Map<number, number>();
      /** 这些块被 keptOctets/readCache 的逐字节值覆盖过，不能直接用块视图整字读取。 */
      const overlayBlocks = new Set<number>();
      /** 顺序整字读缓存：一段读入内连续比较只算一次偏移，不再逐字进 wordHot / 块表。 */

      /** 这一字节落在哪一块�?*/
      function readBlockKey(octet: bigint): number {
        return Number(octet >> readBlockShift);
      }

      /**
       * 把一次读入装进缓存。整段复制成一份，对齐且满 4KB 的部分只登记下标�?       */
      function installRead(base: bigint, chunk: Uint8Array): void {
        const owned = chunk;
        const spanIndex = readSpans.length;
        readSpans.push({
          base,
          baseNumber: Number(base),
          bytes: owned,
          view: new DataView(owned.buffer, owned.byteOffset, owned.byteLength),
        });
        let offset = 0;
        while (offset < owned.length) {
          const octet = base + BigInt(offset);
          const within = Number(octet & 4095n);
          const room = readBlockSize - within;
          const take = room < owned.length - offset ? room : owned.length - offset;
          if (within === 0 && take === readBlockSize) {
            readBlockIndex.set(readBlockKey(octet), spanIndex);
          } else {
            overlayBlocks.add(readBlockKey(octet));
            for (let step = 0; step < take; step += 1) {
              readCache.set(octet + BigInt(step), owned[offset + step] ?? 0);
            }
          }
          offset += take;
        }
      }

      /** 丢掉指向已作废读入的块下标。数组本身留在表里，没有下标就再不会被读到�?*/
      function forgetSpanBlocks(spanIndex: number): void {
        for (const [key, index] of readBlockIndex) {
          if (index === spanIndex) {
            readBlockIndex.delete(key);
          }
        }
      }

      /** 一段已经交给主板。逐字节条目和盖住这段的整块都丢掉，下次按主板的新值再读�?*/
      function forgetReadRange(start: bigint, end: bigint): void {
        if (readCache.size === 0 && readBlockIndex.size === 0) {
          return;
        }
        if (end <= start) {
          for (const key of readCache.keys()) {
            if (key >= start && key < end) {
              readCache.delete(key);
            }
          }
          return;
        }
        const range = end - start;
        if (range <= 65536n) {
          let key = start;
          const count = Number(range);
          for (let index = 0; index < count; index += 1, key += 1n) {
            readCache.delete(key);
          }
        } else {
          for (const key of readCache.keys()) {
            if (key >= start && key < end) {
              readCache.delete(key);
            }
          }
        }
        const first = readBlockKey(start);
        const last = readBlockKey(end - 1n);
        const dead = new Set<number>();
        for (const [block, spanIndex] of readBlockIndex) {
          if (block >= first && block <= last) {
            dead.add(spanIndex);
          }
        }
        for (const spanIndex of dead) {
          forgetSpanBlocks(spanIndex);
        }
      }
      /**
       * 启动结束标志。核�?0 读，核心 2 �?3 写�?       * 落在固件格子里，但这一字必须进共享内存，不能只留在写它的那颗核心上�?       */
      const SharedBootFlag = 5952n;
      /**
       * 固件模式。核�?0 在清屏之后写�?1，核�?2 读到 1 才往帧上画字�?       * 和结束标志一样落在固件格子里。若只留�?0 号核心的缓存�? 号核心永远读�?0，清屏之后面板就一直是黑的�?       */
      const SharedModeWord = 4096n;
      /**
       * 准备完成标记。核�?2 �?1 号进入等待后写成 1�?       * 和结束标志一样落在固件格子里，必须进共享内存。固件不读它，加载画面不离开�?       */
      const SharedInstallWord = 6208n;
      /** 监督核请固件停笔。核�?2 写，核心 0 读。必须进共享内存�?*/
      const SharedStopWord = 6272n;
      /** 固件已经停笔。核�?0 写，核心 2 读。必须进共享内存�?*/
      const SharedStopAck = 6336n;
      /**
       * 键盘环。固件在停笔之后把按下写�?6528 起，五个槽到 7296 为止�?       * 监督核用普通读看见这些字。若只留�?0 号核心的缓存里，终端永远等不到键�?       */
      const SharedKeyRing = 6528n;
      const SharedKeyRingEnd = 7360n;
      /**
       * 固件调试开关。核�?0 写成 0 �?1�?       * 落在固件格子里。若只留�?0 号核心的缓存，主板看不见这次写入，页面也就挂不上入口�?       */
      const SharedDebugWord = 8128n;
      /**
       * 任务诊断字。固件格子表记在 4416，不在键盘环 6528 �?7360 里面�?       * 核心 2 �?store.64 必须出核心，主板才认得到这一字�?       */
      const SharedTaskDiag = 4416n;

      /** 这次访存是否盖住结束标志、模式字、准备完成标记、停笔握手、键盘环、任务诊断字或调试开关。bitWidth 是这次访问的位数�?*/
      function touchesSharedFirmware(address: bigint, bitWidth: bigint): boolean {
        const end = address + bitWidth;
        if (address < SharedBootFlag + 64n && end > SharedBootFlag) {
          return true;
        }
        if (address < SharedModeWord + 64n && end > SharedModeWord) {
          return true;
        }
        if (address < SharedInstallWord + 64n && end > SharedInstallWord) {
          return true;
        }
        if (address < SharedStopWord + 64n && end > SharedStopWord) {
          return true;
        }
        if (address < SharedStopAck + 64n && end > SharedStopAck) {
          return true;
        }
        if (address < SharedKeyRingEnd && end > SharedKeyRing) {
          return true;
        }
        if (address < SharedDebugWord + 64n && end > SharedDebugWord) {
          return true;
        }
        if (address < SharedTaskDiag + 64n && end > SharedTaskDiag) {
          return true;
        }
        return false;
      }

      /** 装入正在按八位组把一段映像读走。这不是下一条取指。字体面读文件时也用这一段�?*/
      let spanActive = false;
      /** 原生写入正在等主板落下这一段。和上面的读取不能叠在一起�?*/
      let depositActive = false;
      let depositBytes: Uint8Array | null = null;
      let depositBit = 0n;
      let depositParts: Uint8Array[] | null = null;
      let depositAddresses: bigint[] | null = null;
      let spanBytes: Uint8Array | null = null;
      let fontChunks: Uint8Array[] | null = null;
      let spanExpected = 0;
      /** 这段读完要附在加速命令上，而不是交回装入�?*/
      let fontHold: { readonly payload: Record<string, unknown>; readonly register: number } | null = null;
      /** 客机 ZGP2 通用计算：把输入缓冲按客机内存读出，随 gpu.accel 交显卡执行。 */
      interface ComputeBufferRead {
        readonly bit: bigint;
        readonly bytes: Uint8Array;
        offset: number;
      }
      let computeHold: {
        readonly payload: Record<string, unknown>;
        readonly register: number;
        readonly dstBit: bigint;
        readonly outputBytes: number;
        readonly buffers: ComputeBufferRead[];
        bufferIndex: number;
      } | null = null;
      let computeLoad: { readonly bufferIndex: number; readonly offset: number; readonly expected: number } | null = null;
      let computeResult: { readonly startKey: bigint; readonly length: number } | null = null;
      const fontBits = new DataView(new ArrayBuffer(8));
      let spanAt = 0;
      let spanBit = 0n;
      /** 装入/附件传输跨段上限：与 loader/dynbind/CPU 共用 MachineSpec 生成的有效映像预算。 */
      const InstallOctetLimit = Machine.ImageBudgetOctets;
      /** 流式读取每次向主板要的分块大小；不是字体长度上限，总长按实际字节动态收集。 */
      const StreamChunkBytes = 1048576;


      function reply(ok: boolean, isStore: boolean, value: bigint, message: string): void {
        const port = cpu;
        if (port === null) {
          return;
        }
        const out: Record<string, unknown> = { kind: "result", ok, isStore, value, message };
        port.postMessage(out);
      }

      /**
       * 标识字符串和不变的个数。Hz、执行条数、口状态每次仍去问�?       * 同一页会把同一个字符问很多遍。问过的留在核心里，这段不是协议里的缓存�?       */
      const queryCache = new Map<string, bigint>();

      function queryKey(seat: number, field: number, index: number): string {
        return `${String(seat)}:${String(field)}:${String(index)}`;
      }

      /** 把一组查询结果写进记录。列表里有非整数就一个都不留，并返回 false�?*/
      function rememberSpan(seat: number, field: number, index: number, list: unknown, single: bigint | null): boolean {
        if (!Array.isArray(list)) {
          if (single !== null) {
            queryCache.set(queryKey(seat, field, index), single);
          }
          return single !== null;
        }
        const stored: bigint[] = [];
        for (const item of list) {
          if (typeof item !== "bigint") {
            return false;
          }
          stored.push(item);
        }
        for (let step = 0; step < stored.length; step += 1) {
          const item = stored[step];
          if (item === undefined) {
            return false;
          }
          queryCache.set(queryKey(seat, field, index + step), item);
        }
        return true;
      }

      function charQuery(seat: number, field: number): boolean {
        if (seat === 0) {
          return field === 2;
        }
        if (seat === 1 || seat === 2 || seat === 3) {
          return field === 2 || field === 3 || field === 4;
        }
        if (seat === 5) {
          return field === 1 || field === 2 || field === 3;
        }
        return false;
      }

      function liveQuery(seat: number, field: number): boolean {
        if (seat === 0) {
          return field >= 3 && field <= 6;
        }
        if (seat === 1) {
          /* 5 至 12 都在变。窗口字段 8 至 12 也随 install/bound/slice 变，
             不能把批里带回来的值留在核心缓存里。 */
          return field >= 5 && field <= 12;
        }
        if (seat === 2) {
          return field === 5 || field === 6;
        }
        if (seat === 3) {
          return field === 6 || field === 7;
        }
        if (seat === 5) {
          return field === 0;
        }
        return false;
      }

      let pendingQuery: { readonly seat: number; readonly field: number; readonly index: number; readonly live: boolean } | null = null;

      /** 这颗核心自己的编号。客核心只能读自己的字段 5 �?12�?*/
      let selfOrdinal = 0;

      /** 开一条端�?span。父编号�?CPU 线程随命令带进来，父�?0 时是孤儿�?*/
      function beginPortTrace(record: Record<string, unknown>, kind: number, port: number, size: number): void {
        const parent = record["trace"];
        const parentSpan = typeof parent === "number" ? parent : 0;
        portTrace = traceSpanBegin(TraceOp.Port, TraceLayer.Protocol, selfOrdinal, parentSpan, port + kind * 256, size);
      }

      function endPortTrace(): void {
        if (portTrace === 0) {
          return;
        }
        traceSpanEnd(TraceOp.PortEnd, TraceLayer.Protocol, selfOrdinal, portTrace, 0, 0);
        portTrace = 0;
      }

      function fail(message: string): void {
        waiting = false;
        pendingRegister = null;
        pendingFound = null;
        computeHold = null;
        computeLoad = null;
        computeResult = null;
        reply(false, false, 0n, `${corePrefix} ${message}`);
      }

      function registerIndex(value: unknown): number | null {
        if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value >= RegisterCount) {
          return null;
        }
        return value;
      }

      function readRegister(index: number): bigint {
        const value = registers[index];
        if (value === undefined) {
          return 0n;
        }
        return value;
      }

      /** 加速参数里的有限整数。小数和越界都不当成地址或长度�?*/
      function finiteInteger(bits: bigint): number | null {
        fontBits.setBigInt64(0, BigInt.asIntN(64, bits), true);
        const value = fontBits.getFloat64(0, true);
        if (!Number.isSafeInteger(value)) {
          return null;
        }
        return value;
      }

      /**
       * FontFace �?FontDraw 要先把线性位元读进这条命令�?       * 参数不合法时不读，原样送去显卡，由显卡拒绝并且不分配编号�?       * 返回 true 表示已经开始读，调用方不要再送这一条�?       */
      function beginFontRead(payload: Record<string, unknown>): boolean {
        const op = payload["operation"];
        const a = payload["a"];
        const b = payload["b"];
        const c = payload["c"];
        if (op !== 40 && op !== 42) {
          return false;
        }
        if (typeof a !== "bigint" || typeof b !== "bigint" || typeof c !== "bigint") {
          return false;
        }
        const address = finiteInteger(a);
        const second = finiteInteger(b);
        if (address === null || second === null || address < 0) {
          return false;
        }
        let length = 0;
        if (op === 40) {
          const ppem = finiteInteger(c);
          if (ppem === null || ppem < 1 || ppem > 256 || second < 1) {
            return false;
          }
          length = second;
        } else if (second < 0 || second > Math.floor(Number.MAX_SAFE_INTEGER / 4)) {
          return false;
        } else {
          length = second * 4;
        }
        if (length === 0) {
          payload["bytes"] = new Uint8Array(0);
          return false;
        }
        /* 边界来自这台机器的实际地址线，而不是某个隐藏的字体/标量常数。 */
        if (address > Machine.LineBytes - length) {
          return false;
        }
        if (spanActive || fontHold !== null) {
          fail("font memory access is still in flight");
          return true;
        }
        const register = pendingRegister;
        if (register === null) {
          fail("font command register is outside 0 to 7");
          return true;
        }
        fontHold = { payload, register };
        fontChunks = [];
        spanExpected = length;
        spanAt = 0;
        spanBit = BigInt(address) * 8n;
        spanActive = true;
        stepFontSpan();
        return true;
      }

      function abortComputeRead(message: string): void {
        computeHold = null;
        computeLoad = null;
        pendingRegister = null;
        waiting = false;
        reply(false, false, 0n, message.length > 0 ? message : `${corePrefix} compute memory access failed`);
      }

      /** 把通用计算的输入缓冲从客机内存读出，优先读本核心尚未落盘的写入。 */
      function pumpComputeRead(): void {
        const hold = computeHold;
        if (hold === null) {
          return;
        }
        const boardPort = board;
        if (boardPort === null) {
          abortComputeRead(`${corePrefix} compute memory access has no board`);
          return;
        }
        while (hold.bufferIndex < hold.buffers.length) {
          const buf = hold.buffers[hold.bufferIndex];
          if (buf === undefined) {
            break;
          }
          const baseKey = buf.bit / 8n;
          while (buf.offset < buf.bytes.length) {
            const stored = keptOctets.get(baseKey + BigInt(buf.offset));
            if (stored === undefined) {
              break;
            }
            buf.bytes[buf.offset] = stored;
            buf.offset += 1;
          }
          if (buf.offset >= buf.bytes.length) {
            hold.bufferIndex += 1;
            continue;
          }
          const key = baseKey + BigInt(buf.offset);
          let run = buf.bytes.length - buf.offset;
          if (run > SpanCeilBytes) {
            run = SpanCeilBytes;
          }
          if (keptOctets.size > 0) {
            const endKey = key + BigInt(run);
            for (const keptKey of keptOctets.keys()) {
              if (keptKey > key && keptKey < endKey) {
                const distance = Number(keptKey - key);
                if (distance > 0 && distance < run) {
                  run = distance;
                }
              }
            }
          }
          if (run < 1) {
            abortComputeRead(`${corePrefix} compute memory access failed`);
            return;
          }
          computeLoad = { bufferIndex: hold.bufferIndex, offset: buf.offset, expected: run };
          boardPort.postMessage({ kind: "load-span", address: buf.bit + BigInt(buf.offset) * 8n, length: run });
          return;
        }
        let total = 0;
        for (const one of hold.buffers) {
          total += one.bytes.length;
        }
        const combined = new Uint8Array(total);
        let at = 0;
        for (const one of hold.buffers) {
          combined.set(one.bytes, at);
          at += one.bytes.length;
        }
        hold.payload["bytes"] = combined;
        if (hold.outputBytes > 0) {
          hold.payload["computeDst"] = Number(hold.dstBit);
          hold.payload["computeBytes"] = hold.outputBytes;
          computeResult = { startKey: hold.dstBit / 8n, length: hold.outputBytes };
        } else {
          computeResult = null;
        }
        computeHold = null;
        computeLoad = null;
        pendingRegister = hold.register;
        waiting = true;
        boardPort.postMessage(hold.payload);
      }

      /**
       * 客机 ZGP2 内存读写入口先把输入缓冲读出：
       * 44/45 是 dispatch/reduce；46 是纹理上传（源像素）；47 是索引三角形（顶点表 + 索引表）。
       * 参数不合法时不读内存，原样交给显卡拒绝；返回 true 表示这条命令已被接管。
       */
      function beginComputeRead(payload: Record<string, unknown>): boolean {
        const op = payload["operation"];
        if (op !== 44 && op !== 45 && op !== 46 && op !== 47 && op !== 49) {
          return false;
        }
        const a = payload["a"];
        const b = payload["b"];
        const c = payload["c"];
        const d = payload["d"];
        if (typeof a !== "bigint" || typeof b !== "bigint" || typeof c !== "bigint" || typeof d !== "bigint") {
          return false;
        }
        let dstBit = 0;
        let outputBytes = 0;
        let buffers: ComputeBufferRead[] = [];
        if (op === 44 || op === 45) {
          const dst = finiteInteger(a);
          if (dst === null || dst < 0) {
            return false;
          }
          const firstAddress = finiteInteger(b);
          if (firstAddress === null || firstAddress < 0) {
            return false;
          }
          let secondAddress: number | null = null;
          let packed: number | null;
          if (op === 44) {
            secondAddress = finiteInteger(c);
            packed = finiteInteger(d);
            if (secondAddress === null || secondAddress < 0) {
              return false;
            }
          } else {
            packed = finiteInteger(c);
          }
          if (packed === null || packed < 4) {
            return false;
          }
          const count = Math.floor(packed / 4);
          const opArg = packed - count * 4;
          if (!Number.isSafeInteger(count) || count < 1 || count > 4194304 || opArg < 0 || opArg > 3) {
            return false;
          }
          const byteLength = count * 4;
          outputBytes = op === 44 ? byteLength : 4;
          if (dst > Machine.LineBytes - outputBytes || firstAddress > Machine.LineBytes - byteLength
            || (secondAddress !== null && secondAddress > Machine.LineBytes - byteLength)) return false;
          dstBit = dst * 8;
          const encode = (bit: number): bigint => {
            fontBits.setFloat64(0, bit, true);
            return fontBits.getBigInt64(0, true);
          };
          payload["a"] = encode(dstBit);
          payload["b"] = encode(firstAddress * 8);
          if (secondAddress !== null) payload["c"] = encode(secondAddress * 8);
          buffers = [{ bit: BigInt(firstAddress) * 8n, bytes: new Uint8Array(byteLength), offset: 0 }];
          if (op === 44 && secondAddress !== null) {
            buffers.push({ bit: BigInt(secondAddress) * 8n, bytes: new Uint8Array(byteLength), offset: 0 });
          }
        } else if (op === 46) {
          const address = finiteInteger(a);
          const width = finiteInteger(b);
          const height = finiteInteger(c);
          const textureId = finiteInteger(d);
          if (
            address === null || width === null || height === null || textureId === null
            || address < 0
            || width < 1 || height < 1 || width > FrameEdgeMax || height > FrameEdgeMax
            || textureId < 0 || textureId > 1048576
          ) {
            return false;
          }
          const pixels = width * height;
          if (!Number.isSafeInteger(pixels) || pixels > FramePixelMaxCount) {
            return false;
          }
          const byteLength = pixels * 4;
          if (!Number.isSafeInteger(byteLength) || address > Machine.LineBytes - byteLength) {
            return false;
          }
          buffers = [{ bit: BigInt(address) * 8n, bytes: new Uint8Array(byteLength), offset: 0 }];
        } else {
          const verticesAddress = finiteInteger(a);
          const indicesAddress = finiteInteger(b);
          const packed = finiteInteger(c);
          const packed2 = finiteInteger(d);
          if (
            verticesAddress === null || indicesAddress === null || packed === null || packed2 === null
            || verticesAddress < 0 || indicesAddress < 0
            || packed < 1 || packed2 < 0
          ) {
            return false;
          }
          const vertexCount = packed % 1048576;
          const indexCount = Math.floor(packed / 1048576);
          if (
            vertexCount < 1 || vertexCount > 1048576
            || indexCount < 3 || indexCount > 1048576 || indexCount % 3 !== 0
          ) {
            return false;
          }
          const vertexBytes = vertexCount * 24;
          const indexBytes = indexCount * 4;
          if (verticesAddress > Machine.LineBytes - vertexBytes || indicesAddress > Machine.LineBytes - indexBytes) return false;
          if (op === 47) {
            if (packed2 < 0 || packed2 > 1048576) {
              return false;
            }
            buffers = [
              { bit: BigInt(verticesAddress) * 8n, bytes: new Uint8Array(vertexBytes), offset: 0 },
              { bit: BigInt(indicesAddress) * 8n, bytes: new Uint8Array(indexBytes), offset: 0 },
            ];
          } else {
            const instanceCount = Math.floor(packed2 / 1048576);
            const textureId = packed2 % 1048576;
            if (instanceCount < 1 || instanceCount > 1048576 || textureId < 0 || textureId >= 1048576) {
              return false;
            }
            const instanceBytes = instanceCount * 24;
            if (indicesAddress > Machine.LineBytes - indexBytes - instanceBytes) return false;
            buffers = [
              { bit: BigInt(verticesAddress) * 8n, bytes: new Uint8Array(vertexBytes), offset: 0 },
              { bit: BigInt(indicesAddress) * 8n, bytes: new Uint8Array(indexBytes), offset: 0 },
              {
                bit: BigInt(indicesAddress + indexBytes) * 8n,
                bytes: new Uint8Array(instanceBytes),
                offset: 0,
              },
            ];
          }
        }
        if (spanActive || fontHold !== null || computeHold !== null || computeLoad !== null) {
          fail("compute memory access is still in flight");
          return true;
        }
        const register = pendingRegister;
        if (register === null) {
          fail("GPU command register is outside 0 to 7");
          return true;
        }
        computeHold = {
          payload,
          register,
          dstBit: BigInt(dstBit),
          outputBytes,
          buffers,
          bufferIndex: 0,
        };
        pumpComputeRead();
        return true;
      }

      function finishSpan(ok: boolean, message: string): void {
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, selfOrdinal, 99, 0);
        spanActive = false;
        const hold = fontHold;
        fontHold = null;
        let payload: Uint8Array | null = null;
        let finalOk = ok;
        let finalMessage = message;
        if (hold !== null) {
          const chunks = fontChunks;
          fontChunks = null;
          spanBytes = null;
          const expected = spanExpected;
          spanExpected = 0;
          if (finalOk && chunks !== null) {
            try {
              if (chunks.length === 1) {
                payload = chunks[0] ?? new Uint8Array(0);
              } else {
                const joined = new Uint8Array(expected);
                let at = 0;
                for (const chunk of chunks) {
                  joined.set(chunk, at);
                  at += chunk.length;
                }
                payload = joined;
              }
            } catch {
              payload = null;
              finalOk = false;
              finalMessage = `${corePrefix} font memory access failed`;
            }
          }
          if (payload !== null && payload.length !== expected) {
            payload = null;
            finalOk = false;
            finalMessage = `${corePrefix} font memory access failed`;
          }
        } else {
          payload = spanBytes;
          spanBytes = null;
          fontChunks = null;
          spanExpected = 0;
        }
        /* 这一次为 aidx 读回的字符串头留在本核心。后面的字符就不再往返。 */
        if (hold === null && ok && payload !== null && payload.length > 0) {
          installRead(spanBit / 8n, payload);
        }
        if (hold !== null) {
          if (!finalOk || payload === null) {
            pendingRegister = null;
            waiting = false;
            reply(false, false, 0n, finalMessage.length > 0 ? finalMessage : `${corePrefix} font memory access failed`);
            return;
          }
          hold.payload["bytes"] = payload;
          /* 监督核把这一行留到呈现。标量交�?CPU 入队，这一拍不进显卡�?*/
          if (hold.payload["deferDraw"] === true) {
            pendingRegister = null;
            waiting = false;
            const cpuPort = cpu;
            if (cpuPort === null) {
              reply(false, false, 0n, `${corePrefix} font memory access has no cpu`);
              return;
            }
            cpuPort.postMessage({
              kind: "result",
              ok: true,
              isStore: false,
              value: 0n,
              message: "",
              bytes: payload,
            });
            return;
          }
          const boardPort = board;
          if (boardPort === null) {
            pendingRegister = null;
            reply(false, false, 0n, `${corePrefix} font memory access has no board`);
            return;
          }
          pendingRegister = hold.register;
          waiting = true;
          boardPort.postMessage(hold.payload);
          return;
        }
        const port = cpu;
        if (port === null) {
          return;
        }
        port.postMessage({ kind: "span", ok, bytes: payload, message });
      }

      /**
       * 字体读取按块推进：本核心写过的字节先收下，其余按 StreamChunkBytes
       * 分块向主板要；总长只受本机地址线与实际可读内存约束。
       */
      function stepFontSpan(): void {
        if (fontHold === null || fontChunks === null) {
          return;
        }
        while (spanAt < spanExpected) {
          const bit = spanBit + BigInt(spanAt) * 8n;
          const key = bit / 8n;
          const inKeyRing = bit >= SharedKeyRing && bit < SharedKeyRingEnd;
          const inSharedWord = touchesSharedFirmware(bit, 8n);
          if (!inKeyRing && !inSharedWord && keptOctets.has(key)) {
            const runStart = spanAt;
            while (spanAt < spanExpected) {
              if (spanAt - runStart >= StreamChunkBytes) {
                break;
              }
              const currentBit = spanBit + BigInt(spanAt) * 8n;
              if (currentBit >= SharedKeyRing && currentBit < SharedKeyRingEnd) {
                break;
              }
              if (touchesSharedFirmware(currentBit, 8n)) {
                break;
              }
              if (!keptOctets.has(currentBit / 8n)) {
                break;
              }
              spanAt += 1;
            }
            const count = spanAt - runStart;
            let chunk: Uint8Array;
            try {
              chunk = new Uint8Array(count);
            } catch {
              finishSpan(false, `${corePrefix} font memory access failed`);
              return;
            }
            for (let index = 0; index < count; index += 1) {
              chunk[index] = keptOctets.get(key + BigInt(index)) ?? 0;
            }
            fontChunks.push(chunk);
            continue;
          }
          const boardPort = board;
          if (boardPort === null) {
            finishSpan(false, `${corePrefix} font memory access has no board`);
            return;
          }
          const room = spanExpected - spanAt;
          const cap = room < StreamChunkBytes ? room : StreamChunkBytes;
          const startKey = bit / 8n;
          const endKey = startKey + BigInt(cap);
          let run = cap;
          if (keptOctets.size > 0) {
            for (const key of keptOctets.keys()) {
              if (key > startKey && key < endKey) {
                const distance = Number(key - startKey);
                if (distance < run) {
                  run = distance;
                }
              }
            }
          }
          if (run < 1) {
            finishSpan(false, `${corePrefix} font memory access failed`);
            return;
          }
          boardPort.postMessage({ kind: "load-span", address: bit, length: run });
          return;
        }
        finishSpan(true, "");
      }

      /**
       * 先用这一核心已经写过的八位组。没写过的一段一次问主板�?       * 装入必须看见�?load 一样的字节，包括还留在核心里的那些�?       */
      function stepSpan(): void {
        const bytes = spanBytes;
        if (bytes === null) {
          return;
        }
        while (spanAt < bytes.length) {
          const bit = spanBit + BigInt(spanAt) * 8n;
          const key = bit / 8n;
          /* 键盘环由固件写、监督核经这一次按段读走�?             本核心里若留着上一拍的次数，会盖住主板上已经发布的新次数，键就一直停在环里�?*/
          const inKeyRing = bit >= SharedKeyRing && bit < SharedKeyRingEnd;
          /* 模式字和结束标志必须读主板。本核心若留着固件早先写下的 0，会盖住后来发布的 1。 */
          const inSharedWord = touchesSharedFirmware(bit, 8n);
          if (!inKeyRing && !inSharedWord && keptOctets.has(key)) {
            bytes[spanAt] = keptOctets.get(key) ?? 0;
            spanAt += 1;
            continue;
          }
          const boardPort = board;
          if (boardPort === null) {
            finishSpan(false, `${corePrefix} install memory access has no board`);
            return;
          }
          const room = bytes.length - spanAt;
          const cap = room < SpanCeilBytes ? room : SpanCeilBytes;
          const startKey = bit / 8n;
          const endKey = startKey + BigInt(cap);
          let run = cap;
          if (keptOctets.size > 0) {
            for (const key of keptOctets.keys()) {
              if (key > startKey && key < endKey) {
                const distance = Number(key - startKey);
                if (distance < run) {
                  run = distance;
                }
              }
            }
          }
          if (run < 1) {
            finishSpan(false, `${corePrefix} install memory access failed`);
            return;
          }
          boardPort.postMessage({ kind: "load-span", address: bit, length: run });
          return;
        }
        finishSpan(true, "");
      }
      /* 空的方向 2 在本核心返回 -1。先让出一次，监督核才能在两次 poll 之间跑�?*/
      let emptyPollResume: (() => void) | null = null;
      const emptyPollChannel = new MessageChannel();
      emptyPollChannel.port1.onmessage = (): void => {
        const resume = emptyPollResume;
        emptyPollResume = null;
        if (resume !== null) {
          resume();
        }
      };
      /* 空键盘轮询不再每个宏任务就回来一次：等 attention 字被按键通知，
         最多 16 毫秒再收尾。按键路径 Atomics.notify 立刻叫醒，空闲时不再
         以每 0.3 毫秒一次的往返占住 CPU 线程。 */
      const scheduleEmptyPoll = (): void => {
        const mark = MetricPageRoot.Hardware.Motherboard.keyAttentionWords();
        if (mark !== null && typeof Atomics.waitAsync === "function") {
          const waited = Atomics.waitAsync(mark, 0, 0, 16);
          if (waited.async) {
            perfCounter(PerfProbeKind.PassiveBlock, 1);
            void waited.value.then((): void => {
              emptyPollChannel.port2.postMessage(null);
            });
            return;
          }
        }
        emptyPollChannel.port2.postMessage(null);
      };

      function forgetKeptRange(start: bigint, length: number): void {
        if (length <= 0 || (keptOctets.size === 0 && dirtyOctets.size === 0)) {
          return;
        }
        if (length <= 65536 || length * 4 <= keptOctets.size) {
          let key = start;
          for (let index = 0; index < length; index += 1, key += 1n) {
            keptOctets.delete(key);
            dirtyOctets.delete(key);
          }
          return;
        }
        const end = start + BigInt(length);
        for (const key of keptOctets.keys()) {
          if (key >= start && key < end) {
            keptOctets.delete(key);
            dirtyOctets.delete(key);
          }
        }
      }

      function finishDeposit(ok: boolean, message: string): void {
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, selfOrdinal, 96, 0);
        const cpuPort = cpu;
        if (cpuPort !== null) {
          cpuPort.postMessage({ kind: "stored", ok, message });
        }
      }

      function onBoard(data: unknown): void {
        const record = asRecord(data);
        const kind = record?.["kind"];
        if (kind === "gpu-batch-result") {
          if (paintBatch) {
            paintBatch = false;
            const cpuPort = cpu;
            if (cpuPort === null) {
              return;
            }
            const batchOk = record?.["ok"] !== false;
            const batchMessage = record?.["message"];
            cpuPort.postMessage({
              kind: "exec",
              ok: batchOk,
              isStore: true,
              value: 0n,
              message: typeof batchMessage === "string" ? batchMessage : "",
            });
            return;
          }
          return;
        }
        if (kind === "store-span-result" && depositActive) {
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, selfOrdinal, 95, 1);
          depositActive = false;
          const payload = depositBytes;
          const bit = depositBit;
          depositBytes = null;
          const storedOk = record?.["ok"] !== false;
          if (!storedOk || payload === null) {
            const storedMessage = record?.["message"];
            finishDeposit(false, typeof storedMessage === "string" ? storedMessage : `${corePrefix} native store failed`);
            return;
          }
          const start = bit / 8n;
          forgetKeptRange(start, payload.length);
          forgetReadRange(start, start + BigInt(payload.length));
          finishDeposit(true, "");
          return;
        }
        if (kind === "store-spans-result" && depositActive) {
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, selfOrdinal, 95, 2);
          depositActive = false;
          const parts = depositParts;
          const addresses = depositAddresses;
          depositParts = null;
          depositAddresses = null;
          const storedOk = record?.["ok"] !== false;
          if (!storedOk || parts === null || addresses === null) {
            const storedMessage = record?.["message"];
            finishDeposit(false, typeof storedMessage === "string" ? storedMessage : `${corePrefix} native store failed`);
            return;
          }
          if (parts.length !== addresses.length) {
            const storedMessage = record?.["message"];
            finishDeposit(false, typeof storedMessage === "string" ? storedMessage : `${corePrefix} native store failed`);
            return;
          }
          if (keptOctets.size > 0) {
            for (let index = 0; index < parts.length; index += 1) {
              const payload = parts[index];
              const bit = addresses[index];
              if (payload === undefined || bit === undefined) {
                continue;
              }
              const start = bit / 8n;
              forgetKeptRange(start, payload.length);
              forgetReadRange(start, start + BigInt(payload.length));
            }
          }
          finishDeposit(true, "");
          return;
        }
        if (kind === "load-span-result" && computeHold !== null && computeLoad !== null) {
          const load = computeLoad;
          computeLoad = null;
          const spanOk = record?.["ok"] !== false;
          const chunk = record?.["bytes"];
          const spanMessage = record?.["message"];
          if (!spanOk || !(chunk instanceof Uint8Array) || chunk.length < load.expected) {
            abortComputeRead(typeof spanMessage === "string" ? spanMessage : `${corePrefix} compute memory access failed`);
            return;
          }
          const buf = computeHold.buffers[load.bufferIndex];
          if (buf === undefined) {
            abortComputeRead(`${corePrefix} compute memory access failed`);
            return;
          }
          buf.bytes.set(chunk.subarray(0, load.expected), load.offset);
          buf.offset = load.offset + load.expected;
          pumpComputeRead();
          return;
        }
        if (kind === "load-span-result" && spanActive) {
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, selfOrdinal, 98, 0);
          const spanOk = record?.["ok"] !== false;
          const chunk = record?.["bytes"];
          const spanMessage = record?.["message"];
          if (fontHold !== null) {
            if (
              !spanOk
              || !(chunk instanceof Uint8Array)
              || chunk.length < 1
              || fontChunks === null
              || spanAt + chunk.length > spanExpected
            ) {
              finishSpan(false, typeof spanMessage === "string" ? spanMessage : `${corePrefix} font memory access failed`);
              return;
            }
            fontChunks.push(chunk);
            spanAt += chunk.length;
            stepFontSpan();
            return;
          }
          if (!spanOk || !(chunk instanceof Uint8Array) || chunk.length < 1 || spanBytes === null || spanAt + chunk.length > spanBytes.length) {
            finishSpan(false, typeof spanMessage === "string" ? spanMessage : `${corePrefix} install memory access failed`);
            return;
          }
          spanBytes.set(chunk, spanAt);
          spanAt += chunk.length;
          stepSpan();
          return;
        }
        if (kind !== "exec-result" && kind !== "inbox-result" && kind !== "port-result") {
          return;
        }
        if (kind === "port-result") {
          endPortTrace();
        }
        if (kind === "port-result" && carriedSpan !== null) {
          const span = carriedSpan;
          carriedSpan = null;
          if (record?.["ok"] !== false) {
            const end = span.start + BigInt(span.count);
            forgetKeptRange(span.start, span.count);
            forgetReadRange(span.start, end);
            const shot = record?.["bytes"];
            if (shot instanceof Uint8Array && shot.length > 0) {
              installRead(span.start, shot.subarray(0, span.count));
            }
          }
        }
        waiting = false;
        const ok = record?.["ok"] !== false;
        const isStore = record?.["isStore"] === true;
        const value = record?.["value"];
        const message = record?.["message"];
        const loaded = typeof value === "bigint" ? value : 0n;
        const target = pendingRegister;
        const foundRegister = pendingFound;
        pendingRegister = null;
        pendingFound = null;
        if (computeResult !== null) {
          const done = computeResult;
          computeResult = null;
          if (ok) {
            forgetKeptRange(done.startKey, done.length);
            forgetReadRange(done.startKey, done.startKey + BigInt(done.length));
          }
        }
        if (kind === "inbox-result") {
          const found = record?.["found"];
          if (typeof found === "bigint" && foundRegister !== null && target !== null) {
            registers[foundRegister] = found;
            registers[target] = loaded;
          }
          reply(true, true, loaded, "");
          return;
        }
        if (kind === "port-result") {
          if (ok && target !== null) {
            registers[target] = loaded;
          }
          const asked = pendingQuery;
          pendingQuery = null;
          if (ok && asked !== null && !asked.live) {
            rememberSpan(asked.seat, asked.field, asked.index, record?.["values"], loaded);
          }
          reply(ok, false, loaded, typeof message === "string" ? message : "");
          return;
        }
        if (ok && !isStore && target !== null) {
          registers[target] = loaded;
        }
        reply(ok, isStore, loaded, typeof message === "string" ? message : "");
      }

      function onPlace(record: Record<string, unknown>): void {
        const register = registerIndex(record["register"]);
        const data = record["data"];
        if (register === null || typeof data !== "bigint") {
          fail("place register or immediate is illegal");
          return;
        }
        registers[register] = data;
        reply(true, false, data, "");
      }

      /** 两个寄存器一次写完。监督核每圈 take 的找到位和值都走这里，省一次往返�?*/
      function onPlace2(record: Record<string, unknown>): void {
        const first = registerIndex(record["register1"]);
        const second = registerIndex(record["register2"]);
        const one = record["data1"];
        const two = record["data2"];
        if (first === null || second === null || typeof one !== "bigint" || typeof two !== "bigint") {
          fail("place2 register or immediate is illegal");
          return;
        }
        registers[first] = one;
        registers[second] = two;
        reply(true, false, 0n, "");
      }

      /** 一次写完多个寄存器。NAS �?carry/offer 每个请求要写 5 个入口寄存器�?*/
      function onPlaces(record: Record<string, unknown>): void {
        const list = record["registers"];
        const values = record["values"];
        if (!Array.isArray(list) || !Array.isArray(values) || list.length !== values.length) {
          fail("places register list is incomplete");
          return;
        }
        const pairs: [number, bigint][] = [];
        for (let index = 0; index < list.length; index += 1) {
          const register = registerIndex(list[index]);
          const value: unknown = values[index];
          if (register === null || typeof value !== "bigint") {
            fail("places register or immediate is illegal");
            return;
          }
          pairs.push([register, value]);
        }
        for (const [register, value] of pairs) {
          registers[register] = value;
        }
        reply(true, false, 0n, "");
      }
      function onAdd(record: Record<string, unknown>): void {
        const destination = registerIndex(record["destination"]);
        const left = registerIndex(record["left"]);
        const right = registerIndex(record["right"]);
        if (destination === null || left === null || right === null) {
          fail("add register is outside 0 to 7");
          return;
        }
        const sum = readRegister(left) + readRegister(right);
        registers[destination] = sum;
        reply(true, false, sum, "");
      }

      function onEq(record: Record<string, unknown>): void {
        const destination = registerIndex(record["destination"]);
        const left = registerIndex(record["left"]);
        const right = registerIndex(record["right"]);
        if (destination === null || left === null || right === null) {
          fail("eq register is outside 0 to 7");
          return;
        }
        const same = readRegister(left) === readRegister(right) ? 1n : 0n;
        registers[destination] = same;
        reply(true, false, same, "");
      }

      function onArith(record: Record<string, unknown>, op: "sub" | "udiv" | "umod" | "mul" | "div" | "mod" | "and" | "or" | "xor" | "shl" | "shr"): void {
        const destination = registerIndex(record["destination"]);
        const left = registerIndex(record["left"]);
        const right = registerIndex(record["right"]);
        if (destination === null || left === null || right === null) {
          fail("arithmetic register is outside 0 to 7");
          return;
        }
        const lhs = readRegister(left);
        const rhs = readRegister(right);
        let result = 0n;
        if (op === "sub") {
          result = lhs - rhs;
        } else if (op === "mul") {
          result = lhs * rhs;
        } else if (op === "div" || op === "mod") {
          if (rhs === 0n) {
            fail("divisor is 0");
            return;
          }
          const quotient = lhs / rhs;
          result = op === "div" ? quotient : lhs - quotient * rhs;
        } else if (op === "and") {
          result = lhs & rhs;
        } else if (op === "or") {
          result = lhs | rhs;
        } else if (op === "xor") {
          result = lhs ^ rhs;
        } else if (op === "shl" || op === "shr") {
          if (rhs < 0n || rhs > 63n) {
            fail("shift count is outside 0 to 63");
            return;
          }
          result = op === "shl" ? lhs << rhs : lhs >> rhs;
        } else if (rhs <= 0n || lhs < 0n) {
          fail("unsigned division operand is illegal");
          return;
        } else if (op === "udiv") {
          result = lhs / rhs;
        } else {
          result = lhs % rhs;
        }
        registers[destination] = result;
        reply(true, false, result, "");
      }

      function onNot(record: Record<string, unknown>): void {
        const destination = registerIndex(record["destination"]);
        const source = registerIndex(record["source"]);
        if (destination === null || source === null) {
          fail("not register is outside 0 to 7");
          return;
        }
        const result = ~readRegister(source);
        registers[destination] = result;
        reply(true, false, result, "");
      }

      function onIntegerToFloat(record: Record<string, unknown>): void {
        const destination = registerIndex(record["destination"]);
        const source = registerIndex(record["source"]);
        if (destination === null || source === null) {
          fail("int-to-float register is outside 0 to 7");
          return;
        }
        let number = 0;
        try {
          number = Number(readRegister(source));
        } catch {
          fail("integer does not fit in finite binary64");
          return;
        }
        const bits = bitsFromFloat(number);
        if (bits === null) {
          fail("integer does not fit in finite binary64");
          return;
        }
        registers[destination] = bits;
        reply(true, false, bits, "");
      }

      function onOrder(record: Record<string, unknown>, op: "lt" | "le" | "gt" | "ge"): void {
        const destination = registerIndex(record["destination"]);
        const left = registerIndex(record["left"]);
        const right = registerIndex(record["right"]);
        if (destination === null || left === null || right === null) {
          fail("compare register is outside 0 to 7");
          return;
        }
        const lhs = readRegister(left);
        const rhs = readRegister(right);
        let result = false;
        if (op === "lt") {
          result = lhs < rhs;
        } else if (op === "le") {
          result = lhs <= rhs;
        } else if (op === "gt") {
          result = lhs > rhs;
        } else {
          result = lhs >= rhs;
        }
        const bit = result ? 1n : 0n;
        registers[destination] = bit;
        reply(true, false, bit, "");
      }

      function floatBits(value: bigint): number | null {
        if (value < -9223372036854775808n || value > 9223372036854775807n) {
          return null;
        }
        floatView.setBigInt64(0, value, true);
        const number = floatView.getFloat64(0, true);
        if (!Number.isFinite(number)) {
          return null;
        }
        return number;
      }

      function bitsFromFloat(value: number): bigint | null {
        if (!Number.isFinite(value)) {
          return null;
        }
        floatView.setFloat64(0, value, true);
        if (!Number.isFinite(floatView.getFloat64(0, true))) {
          return null;
        }
        return floatView.getBigInt64(0, true);
      }

      function rawFloat(value: bigint): number | null {
        if (value < -9223372036854775808n || value > 9223372036854775807n) {
          return null;
        }
        floatView.setBigInt64(0, value, true);
        return floatView.getFloat64(0, true);
      }

      function onFloatEqual(record: Record<string, unknown>): void {
        const destination = registerIndex(record["destination"]);
        const left = registerIndex(record["left"]);
        const right = registerIndex(record["right"]);
        if (destination === null || left === null || right === null) {
          fail("float compare register is outside 0 to 7");
          return;
        }
        const lhs = rawFloat(readRegister(left));
        const rhs = rawFloat(readRegister(right));
        if (lhs === null || rhs === null) {
          fail("float bits do not fit in binary64");
          return;
        }
        const bit = lhs === rhs ? 1n : 0n;
        registers[destination] = bit;
        reply(true, false, bit, "");
      }

      function onFloat(record: Record<string, unknown>, op: "fadd" | "fsub" | "fmul" | "fdiv" | "fpow" | "fmod"): void {
        const destination = registerIndex(record["destination"]);
        const left = registerIndex(record["left"]);
        const right = registerIndex(record["right"]);
        if (destination === null || left === null || right === null) {
          fail("float instruction register is outside 0 to 7");
          return;
        }
        const lhs = floatBits(readRegister(left));
        const rhs = floatBits(readRegister(right));
        if (lhs === null || rhs === null) {
          fail("float operand is not a finite binary64");
          return;
        }
        let number = 0;
        if (op === "fadd") {
          number = lhs + rhs;
        } else if (op === "fsub") {
          number = lhs - rhs;
        } else if (op === "fmul") {
          number = lhs * rhs;
        } else if (op === "fpow") {
          number = lhs ** rhs;
        } else if (op === "fmod") {
          if (rhs === 0) {
            fail("float divisor is 0");
            return;
          }
          number = lhs % rhs;
        } else if (rhs === 0) {
          fail("float divisor is 0");
          return;
        } else {
          number = lhs / rhs;
        }
        const bits = bitsFromFloat(number);
        if (bits === null) {
          fail("float result is not a finite binary64");
          return;
        }
        registers[destination] = bits;
        reply(true, false, bits, "");
      }

      function onF32Op(record: Record<string, unknown>): void {
        const destination = registerIndex(record["destination"]);
        const left = registerIndex(record["left"]);
        const right = registerIndex(record["right"]);
        const subop = record["subop"];
        if (destination === null || left === null || right === null) {
          fail("f32op register is outside 0 to 7");
          return;
        }
        if (typeof subop !== "number" || !Number.isInteger(subop) || subop < 0 || subop > 12) {
          fail("f32op sub-operation is outside 0..12");
          return;
        }
        const source = BigInt.asUintN(64, readRegister(left));
        const low = source & 0xffffffffn;
        const other = BigInt.asUintN(64, readRegister(right)) & 0xffffffffn;
        let result = 0n;
        if (subop === 0) result = FloatOps.f32Add(low, other);
        else if (subop === 1) result = FloatOps.f32Sub(low, other);
        else if (subop === 2) result = FloatOps.f32Mul(low, other);
        else if (subop === 3) result = FloatOps.f32Div(low, other);
        else if (subop === 4) result = FloatOps.f32Eq(low, other) ? 1n : 0n;
        else if (subop === 5) result = FloatOps.f32Lt(low, other) ? 1n : 0n;
        else if (subop === 6) result = FloatOps.f32Le(low, other) ? 1n : 0n;
        else if (subop === 7) result = FloatOps.f32FromSigned64(BigInt.asIntN(64, source));
        else if (subop === 8) result = FloatOps.f32FromUnsigned64(source);
        else if (subop === 9 || subop === 10) {
          const converted = subop === 9 ? FloatOps.f32ToSigned64(low) : FloatOps.f32ToUnsigned64(low);
          if (!converted.ok) {
            fail(`f32op conversion failed: ${converted.reason ?? "invalid"}`);
            return;
          }
          result = BigInt.asUintN(64, converted.value);
        } else if (subop === 11) result = FloatOps.f64ToF32(source);
        else result = FloatOps.f32ToF64(low);
        const bits = BigInt.asUintN(64, result);
        registers[destination] = bits;
        reply(true, false, bits, "");
      }

      function onF128Op(record: Record<string, unknown>): void {
        const destination = registerIndex(record["destination"]);
        const left = registerIndex(record["left"]);
        const right = registerIndex(record["right"]);
        const subop = record["subop"];
        if (destination === null || left === null || right === null) {
          fail("f128op register is outside 0 to 7");
          return;
        }
        if (destination > RegisterCount - 2 || left > RegisterCount - 2 || right > RegisterCount - 2) {
          fail("f128op register pair base is outside the hardware register file");
          return;
        }
        if (typeof subop !== "number" || !Number.isInteger(subop) || subop < 0 || subop > 14) {
          fail("f128op sub-operation is outside 0..14");
          return;
        }
        const readPair = (base: number): bigint => {
          const low = BigInt.asUintN(64, readRegister(base));
          const high = BigInt.asUintN(64, readRegister(base + 1));
          return (high << 64n) | low;
        };
        const writePair = (base: number, value: bigint): void => {
          const bits = BigInt.asUintN(128, value);
          registers[base] = bits & 0xffffffffffffffffn;
          registers[base + 1] = (bits >> 64n) & 0xffffffffffffffffn;
        };
        let result = 0n;
        if (subop <= 3) {
          const lhs = readPair(left);
          const rhs = readPair(right);
          if (subop === 0) result = FloatOps.f128Add(lhs, rhs);
          else if (subop === 1) result = FloatOps.f128Sub(lhs, rhs);
          else if (subop === 2) result = FloatOps.f128Mul(lhs, rhs);
          else result = FloatOps.f128Div(lhs, rhs);
        } else if (subop <= 6) {
          const lhs = readPair(left);
          const rhs = readPair(right);
          if (subop === 4) result = FloatOps.f128Eq(lhs, rhs) ? 1n : 0n;
          else if (subop === 5) result = FloatOps.f128Lt(lhs, rhs) ? 1n : 0n;
          else result = FloatOps.f128Le(lhs, rhs) ? 1n : 0n;
        } else {
          const lowSource = BigInt.asUintN(64, readRegister(left));
          if (subop === 7) result = FloatOps.f128FromSigned64(BigInt.asIntN(64, lowSource));
          else if (subop === 8) result = FloatOps.f128FromUnsigned64(lowSource);
          else if (subop === 9 || subop === 10) {
            const source = readPair(left);
            const converted = subop === 9 ? FloatOps.f128ToSigned64(source) : FloatOps.f128ToUnsigned64(source);
            if (!converted.ok) {
              fail(`f128op conversion failed: ${converted.reason ?? "invalid"}`);
              return;
            }
            result = BigInt.asUintN(64, converted.value);
          } else if (subop === 11) result = FloatOps.f64ToF128(lowSource);
          else if (subop === 12) result = FloatOps.f128ToF64(readPair(left));
          else if (subop === 13) result = FloatOps.f32ToF128(lowSource & 0xffffffffn);
          else result = FloatOps.f128ToF32(readPair(left));
        }
        writePair(destination, result);
        const low = BigInt.asUintN(64, result);
        reply(true, false, low, "");
      }

      function readU64(register: number): bigint | null {
        const value = readRegister(register);
        if (value < 0n || value > 0xffffffffffffffffn) {
          return null;
        }
        return value;
      }

      function onInbox(record: Record<string, unknown>): void {
        const port = board;
        const found = registerIndex(record["found"]);
        const value = registerIndex(record["value"]);
        if (port === null || found === null || value === null) {
          fail("inbox command is incomplete");
          return;
        }
        pendingFound = found;
        pendingRegister = value;
        waiting = true;
        port.postMessage({ kind: "inbox" });
      }

      function onMemoryHertz(record: Record<string, unknown>): void {
        const port = board;
        const register = registerIndex(record["hertz"]);
        if (port === null || register === null) {
          fail("memory hertz command is incomplete");
          return;
        }
        const hertz = readNumber(register);
        if (hertz === null) {
          fail("memory hertz integer is out of range");
          return;
        }
        waiting = true;
        port.postMessage({ kind: "mem-hertz", hertz });
      }

      function onMemoryMetric(record: Record<string, unknown>): void {
        const port = board;
        const register = registerIndex(record["register"]);
        const kindRegister = registerIndex(record["metric"]);
        if (port === null || register === null || kindRegister === null) {
          fail("memory metric command is incomplete");
          return;
        }
        const kind = readNumber(kindRegister);
        if (kind === null) {
          fail("memory metric integer is out of range");
          return;
        }
        pendingRegister = register;
        waiting = true;
        port.postMessage({ kind: "mem-metric", metric: kind });
      }

      function hostNumber(value: unknown): number | null {
        if (typeof value === "bigint") {
          if (value < -16777216n || value > 0xffffffffn) {
            return null;
          }
          return Number(value);
        }
        if (typeof value === "number" && Number.isInteger(value) && value >= -16777216 && value <= 0xffffffff) {
          return value;
        }
        return null;
      }

      function hostOffset(value: unknown): number | null {
        if (typeof value === "bigint") {
          if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
            return null;
          }
          return Number(value);
        }
        if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
          return value;
        }
        return null;
      }

      function onResolvedHost(record: Record<string, unknown>): void {
        const port = board;
        if (port === null) {
          fail("host command has no board");
          return;
        }
        const op = record["op"];
        if (op === "offer") {
          const portNumber = hostNumber(record["port"]);
          const request = record["request"];
          const length = hostNumber(record["length"]);
          const reply = record["reply"];
          const limit = hostNumber(record["limit"]);
          if (portNumber === null || typeof request !== "bigint" || length === null
            || typeof reply !== "bigint" || limit === null) {
            fail("offer command is incomplete");
            return;
          }
          if (request < 0n || reply < 0n || request % 8n !== 0n || reply % 8n !== 0n
            || length < 0 || limit < 0 || length > 268435456 || limit > 268435456) {
            fail("offer command integer is out of range");
            return;
          }
          beginPortTrace(record, PortOffer, portNumber, length);
          pendingRegister = null;
          waiting = true;
          carriedSpan = { start: reply / 8n, count: limit };
          port.postMessage({ kind: "offer", port: portNumber, request, length, reply, limit });
          return;
        }
        if (op === "carry") {
          const portNumber = hostNumber(record["port"]);
          const handle = hostNumber(record["handle"]);
          const offset = hostOffset(record["offset"]);
          const address = record["address"];
          const count = hostNumber(record["count"]);
          if (portNumber === null || handle === null || offset === null
            || typeof address !== "bigint" || count === null) {
            fail("fill command is incomplete");
            return;
          }
          if (address < 0n || address % 8n !== 0n || count < 0 || count > 268435456) {
            fail("fill command integer is out of range");
            return;
          }
          beginPortTrace(record, PortCarry, portNumber, count);
          pendingRegister = null;
          waiting = true;
          carriedSpan = { start: address / 8n, count };
          port.postMessage({ kind: "carry", port: portNumber, handle, offset, address, count });
          return;
        }
        if (op === "fill") {
          const portNumber = hostNumber(record["port"]);
          const address = record["address"];
          const count = hostNumber(record["count"]);
          if (portNumber === null || typeof address !== "bigint" || count === null) {
            fail("carry command is incomplete");
            return;
          }
          if (address < 0n || address % 8n !== 0n || count < 0 || count > 268435456) {
            fail("carry command integer is out of range");
            return;
          }
          beginPortTrace(record, PortFill, portNumber, count);
          pendingRegister = null;
          waiting = true;
          port.postMessage({ kind: "fill", port: portNumber, address, count });
          return;
        }
        if (op === "port-state") {
          const portNumber = hostNumber(record["port"]);
          if (portNumber === null) {
            fail("port state command is incomplete");
            return;
          }
          pendingRegister = null;
          waiting = true;
          port.postMessage({ kind: "port-state", port: portNumber });
          return;
        }
        if (op === "port-char") {
          const portNumber = hostNumber(record["port"]);
          const offsetNumber = hostNumber(record["offset"]);
          if (portNumber === null || offsetNumber === null) {
            fail("device id command is incomplete");
            return;
          }
          pendingRegister = null;
          waiting = true;
          port.postMessage({ kind: "port-char", port: portNumber, offset: offsetNumber });
          return;
        }
        if (op === "port-byte") {
          const portNumber = hostNumber(record["port"]);
          const fieldNumber = hostNumber(record["field"]);
          const offsetNumber = hostNumber(record["offset"]);
          if (portNumber === null || fieldNumber === null || offsetNumber === null) {
            fail("device field command is incomplete");
            return;
          }
          pendingRegister = null;
          waiting = true;
          port.postMessage({ kind: "port-byte", port: portNumber, field: fieldNumber, offset: offsetNumber });
          return;
        }
        if (op === "query") {
          const seatNumber = hostNumber(record["seat"]);
          const fieldNumber = hostNumber(record["field"]);
          const indexNumber = hostNumber(record["index"]);
          if (seatNumber === null || fieldNumber === null || indexNumber === null) {
            fail("query command is incomplete");
            return;
          }
          pendingRegister = null;
          waiting = true;
          pendingQuery = { seat: seatNumber, field: fieldNumber, index: indexNumber, live: liveQuery(seatNumber, fieldNumber) };
          if (charQuery(seatNumber, fieldNumber)) {
            let count = 32;
            if (seatNumber === 5) {
              const room = 64 - (indexNumber % 64);
              if (room < count) {
                count = room;
              }
            }
            port.postMessage({ kind: "query-span", seat: seatNumber, field: fieldNumber, index: indexNumber, count });
            return;
          }
          port.postMessage({ kind: "query", seat: seatNumber, field: fieldNumber, index: indexNumber });
          return;
        }
        if (op === "xchg") {
          const portNumber = hostNumber(record["port"]);
          const directionNumber = hostNumber(record["direction"]);
          const word = record["data"];
          if (portNumber === null || directionNumber === null || typeof word !== "bigint") {
            fail("exchange command is incomplete");
            return;
          }
          if (word < 0n || word > 0xffffffffffffffffn) {
            fail("exchange command integer is out of range");
            return;
          }
          if (
            directionNumber === 2
            && MetricPageRoot.Hardware.Motherboard.keyAttentionAttached()
            && !MetricPageRoot.Hardware.Motherboard.keyAttention()
          ) {
            emptyPollResume = (): void => {
              if (MetricPageRoot.Hardware.Motherboard.keyAttention()) {
                beginPortTrace(record, PortXchg, portNumber, directionNumber);
                pendingRegister = null;
                waiting = true;
                if (word % 8n === 0n) {
                  carriedSpan = { start: word / 8n, count: 40 };
                }
                board?.postMessage({ kind: "xchg", port: portNumber, direction: directionNumber, data: word });
                return;
              }
              reply(true, false, -1n, "");
            };
            scheduleEmptyPoll();
            return;
          }
          beginPortTrace(record, PortXchg, portNumber, directionNumber);
          pendingRegister = null;
          waiting = true;
          if (directionNumber === 2 && word % 8n === 0n) {
            carriedSpan = { start: word / 8n, count: 40 };
          }
          port.postMessage({ kind: "xchg", port: portNumber, direction: directionNumber, data: word });
          return;
        }
        fail("host command was not recognized");
      }

      function onExchange(record: Record<string, unknown>): void {
        const port = board;
        const index = registerIndex(record["port"]);
        const direction = registerIndex(record["direction"]);
        const data = registerIndex(record["data"]);
        if (port === null || index === null || direction === null || data === null) {
          fail("exchange command is incomplete");
          return;
        }
        const portNumber = readNumber(index);
        const directionNumber = readNumber(direction);
        const word = readU64(data);
        if (portNumber === null || directionNumber === null || word === null) {
          fail("exchange command integer is out of range");
          return;
        }
        /* 队列空时不进主板。回复延后一次，这段时间宿主线程可以跑监督核�?*/
        if (
          directionNumber === 2
          && MetricPageRoot.Hardware.Motherboard.keyAttentionAttached()
          && !MetricPageRoot.Hardware.Motherboard.keyAttention()
        ) {
          const register = data;
          emptyPollResume = (): void => {
            /* 推迟的这一拍里键已经进队。不能再�?-1，否则这次按键留在队列里没人取�?*/
            if (MetricPageRoot.Hardware.Motherboard.keyAttention()) {
              beginPortTrace(record, PortXchg, portNumber, directionNumber);
              pendingRegister = data;
              waiting = true;
              if (word % 8n === 0n) {
                carriedSpan = { start: word / 8n, count: 40 };
              }
              port.postMessage({ kind: "xchg", port: portNumber, direction: directionNumber, data: word });
              return;
            }
            registers[register] = -1n;
            reply(true, false, -1n, "");
          };
          scheduleEmptyPoll();
          return;
        }
        beginPortTrace(record, PortXchg, portNumber, directionNumber);
        pendingRegister = data;
        waiting = true;
        if (directionNumber === 2 && word % 8n === 0n) {
          carriedSpan = { start: word / 8n, count: 40 };
        }
        port.postMessage({ kind: "xchg", port: portNumber, direction: directionNumber, data: word });
      }

      function onMmap(record: Record<string, unknown>): void {
        const port = board;
        const destination = registerIndex(record["destination"]);
        const index = registerIndex(record["port"]);
        const handleRegister = registerIndex(record["handle"]);
        const lengthRegister = registerIndex(record["length"]);
        if (port === null || destination === null || index === null || handleRegister === null || lengthRegister === null) {
          fail("map request was rejected");
          return;
        }
        const portNumber = readNumber(index);
        const handle = readNumber(handleRegister);
        const length = readNumber(lengthRegister);
        if (portNumber === null || handle === null || length === null) {
          fail("map request was rejected");
          return;
        }
        pendingRegister = destination;
        waiting = true;
        port.postMessage({ kind: "mmap", port: portNumber, handle, length });
      }

      function onMunmap(record: Record<string, unknown>): void {
        const port = board;
        const addressRegister = registerIndex(record["address"]);
        const lengthRegister = registerIndex(record["length"]);
        if (port === null || addressRegister === null || lengthRegister === null) {
          fail("map request was rejected");
          return;
        }
        const length = readNumber(lengthRegister);
        if (length === null) {
          fail("map request was rejected");
          return;
        }
        pendingRegister = null;
        waiting = true;
        port.postMessage({ kind: "munmap", address: readRegister(addressRegister), length });
      }

      function onFill(record: Record<string, unknown>): void {
        const port = board;
        const destination = registerIndex(record["destination"]);
        const index = registerIndex(record["port"]);
        const addressRegister = registerIndex(record["address"]);
        const countRegister = registerIndex(record["count"]);
        if (port === null || destination === null || index === null || addressRegister === null || countRegister === null) {
          fail("carry command is incomplete");
          return;
        }
        const portNumber = readNumber(index);
        const address = readRegister(addressRegister);
        const count = readNumber(countRegister);
        if (portNumber === null || count === null || address < 0n || address % 8n !== 0n || count < 0 || count > 268435456) {
          fail("carry command integer is out of range");
          return;
        }
        beginPortTrace(record, PortFill, portNumber, count);
        pendingRegister = destination;
        waiting = true;
        port.postMessage({ kind: "fill", port: portNumber, address, count });
      }

      function onCarry(record: Record<string, unknown>): void {
        const port = board;
        const destination = registerIndex(record["destination"]);
        const index = registerIndex(record["port"]);
        const handleRegister = registerIndex(record["handle"]);
        const offsetRegister = registerIndex(record["offset"]);
        const addressRegister = registerIndex(record["address"]);
        const countRegister = registerIndex(record["count"]);
        if (port === null || destination === null || index === null || handleRegister === null || offsetRegister === null || addressRegister === null || countRegister === null) {
          fail("fill command is incomplete");
          return;
        }
        const portNumber = readNumber(index);
        const handle = readNumber(handleRegister);
        const offset = readOffset(offsetRegister);
        const address = readRegister(addressRegister);
        const count = readNumber(countRegister);
        if (portNumber === null || handle === null || offset === null || count === null || address < 0n || address % 8n !== 0n || count < 0 || count > 268435456) {
          fail("fill command integer is out of range");
          return;
        }
        beginPortTrace(record, PortCarry, portNumber, count);
        pendingRegister = destination;
        waiting = true;
        carriedSpan = { start: address / 8n, count };
        port.postMessage({ kind: "carry", port: portNumber, handle, offset, address, count });
      }

      function onOffer(record: Record<string, unknown>): void {
        const port = board;
        const destination = registerIndex(record["destination"]);
        const index = registerIndex(record["port"]);
        const requestRegister = registerIndex(record["request"]);
        const lengthRegister = registerIndex(record["length"]);
        const replyRegister = registerIndex(record["reply"]);
        const limitRegister = registerIndex(record["limit"]);
        if (port === null || destination === null || index === null || requestRegister === null || lengthRegister === null || replyRegister === null || limitRegister === null) {
          fail("offer command is incomplete");
          return;
        }
        const portNumber = readNumber(index);
        const request = readRegister(requestRegister);
        const length = readNumber(lengthRegister);
        const reply = readRegister(replyRegister);
        const limit = readNumber(limitRegister);
        if (portNumber === null || length === null || limit === null || request < 0n || reply < 0n || request % 8n !== 0n || reply % 8n !== 0n || length < 0 || limit < 0 || length > 268435456 || limit > 268435456) {
          fail("offer command integer is out of range");
          return;
        }
        beginPortTrace(record, PortOffer, portNumber, length);
        pendingRegister = destination;
        waiting = true;
        carriedSpan = { start: reply / 8n, count: limit };
        port.postMessage({ kind: "offer", port: portNumber, request, length, reply, limit });
      }

      function onPortState(record: Record<string, unknown>): void {
        const port = board;
        const destination = registerIndex(record["destination"]);
        const index = registerIndex(record["port"]);
        if (port === null || destination === null || index === null) {
          fail("port state command is incomplete");
          return;
        }
        const portNumber = readNumber(index);
        if (portNumber === null) {
          fail("port ordinal is out of range");
          return;
        }
        pendingRegister = destination;
        waiting = true;
        port.postMessage({ kind: "port-state", port: portNumber });
      }

      function onPortChar(record: Record<string, unknown>): void {
        const port = board;
        const destination = registerIndex(record["destination"]);
        const index = registerIndex(record["port"]);
        const offset = registerIndex(record["offset"]);
        if (port === null || destination === null || index === null || offset === null) {
          fail("device id command is incomplete");
          return;
        }
        const portNumber = readNumber(index);
        const offsetNumber = readNumber(offset);
        if (portNumber === null || offsetNumber === null) {
          fail("device id integer is out of range");
          return;
        }
        pendingRegister = destination;
        waiting = true;
        port.postMessage({ kind: "port-char", port: portNumber, offset: offsetNumber });
      }

      function onPortByte(record: Record<string, unknown>): void {
        const port = board;
        const destination = registerIndex(record["destination"]);
        const index = registerIndex(record["port"]);
        const field = registerIndex(record["field"]);
        const offset = registerIndex(record["offset"]);
        if (port === null || destination === null || index === null || field === null || offset === null) {
          fail("device field command is incomplete");
          return;
        }
        const portNumber = readNumber(index);
        const fieldNumber = readNumber(field);
        const offsetNumber = readNumber(offset);
        if (portNumber === null || fieldNumber === null || offsetNumber === null) {
          fail("device field integer is out of range");
          return;
        }
        pendingRegister = destination;
        waiting = true;
        port.postMessage({ kind: "port-byte", port: portNumber, field: fieldNumber, offset: offsetNumber });
      }

      function onQuery(record: Record<string, unknown>): void {
        const port = board;
        const destination = registerIndex(record["register"]);
        const seat = registerIndex(record["seat"]);
        const field = registerIndex(record["field"]);
        const index = registerIndex(record["index"]);
        if (port === null || destination === null || seat === null || field === null || index === null) {
          fail("query command is incomplete");
          return;
        }
        const seatNumber = readNumber(seat);
        const fieldNumber = readNumber(field);
        const indexNumber = readNumber(index);
        if (seatNumber === null || fieldNumber === null || indexNumber === null) {
          fail("query command integer is out of range");
          return;
        }
        pendingRegister = destination;
        waiting = true;
        pendingQuery = { seat: seatNumber, field: fieldNumber, index: indexNumber, live: liveQuery(seatNumber, fieldNumber) };
        if (charQuery(seatNumber, fieldNumber)) {
          let count = 32;
          if (seatNumber === 5) {
            const room = 64 - (indexNumber % 64);
            if (room < count) {
              count = room;
            }
          }
          port.postMessage({ kind: "query-span", seat: seatNumber, field: fieldNumber, index: indexNumber, count });
          return;
        }
        port.postMessage({ kind: "query", seat: seatNumber, field: fieldNumber, index: indexNumber });
      }

      function readNumber(register: number): number | null {
        const value = readRegister(register);
        if (value < -16777216n || value > 0xffffffffn) {
          return null;
        }
        return Number(value);
      }

      function readOffset(register: number): number | null {
        const value = readRegister(register);
        if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
          return null;
        }
        return Number(value);
      }

      function onLoad(record: Record<string, unknown>): void {
        const port = board;
        const register = registerIndex(record["register"]);
        const opcode = record["opcode"];
        const address = record["address"];
        if (port === null || register === null || typeof opcode !== "number" || typeof address !== "bigint") {
          fail("load command is incomplete");
          return;
        }
        pendingRegister = register;
        waiting = true;
        port.postMessage({ kind: "exec", opcode, address, data: 0n });
      }

      function onStore(record: Record<string, unknown>): void {
        const port = board;
        const register = registerIndex(record["register"]);
        const opcode = record["opcode"];
        const address = record["address"];
        if (port === null || register === null || typeof opcode !== "number" || typeof address !== "bigint") {
          fail("store command is incomplete");
          return;
        }
        const data = readRegister(register);
        /* 共享固件字当时就进主板。缓存里若还留着旧的 0，按段读会把新值盖掉。 */
        if (opcode === Store64 && touchesSharedFirmware(address, 64n)) {
          const base = address / 8n;
          for (let index = 0; index < 8; index += 1) {
            const key = base + BigInt(index);
            keptOctets.delete(key);
            dirtyOctets.delete(key);
            readCache.delete(key);
          }
        }
        waiting = true;
        port.postMessage({ kind: "exec", opcode, address, data });
      }

      function copyRegisters(
        record: Record<string, unknown>,
        names: readonly string[],
        payload: Record<string, unknown>,
      ): boolean {
        for (const name of names) {
          const register = registerIndex(record[name]);
          if (register === null) {
            fail("GPU command register is outside 0 to 7");
            return false;
          }
          const value = readNumber(register);
          if (value === null) {
            fail("GPU command integer is out of range");
            return false;
          }
          payload[name] = value;
        }
        return true;
      }

      /** Validate resolved device commands before posting them to the board. */
      function onResolvedGpu(record: Record<string, unknown>, payload: Record<string, unknown>, port: MessagePort): boolean {
        const gpuOp = payload["gpuOp"];
        if (gpuOp === "character") {
          const names = ["x", "y", "code", "foreground", "background"];
          for (const name of names) {
            const value = record[name];
            if (typeof value !== "number" || !Number.isInteger(value) || value < -16777216 || value > 0xffffffff) {
              fail("GPU command integer is out of range");
              return true;
            }
            payload[name] = value;
          }
        } else if (gpuOp === "accel") {
          const register = registerIndex(record["register"]);
          const operation = record["operation"];
          const a = record["a"];
          const b = record["b"];
          const c = record["c"];
          const d = record["d"];
          if (
            register === null
            || typeof operation !== "bigint"
            || typeof a !== "bigint"
            || typeof b !== "bigint"
            || typeof c !== "bigint"
            || typeof d !== "bigint"
          ) {
            fail("GPU command register is outside 0 to 7");
            return true;
          }
          pendingRegister = register;
          payload["operation"] = Number(operation);
          payload["a"] = a;
          payload["b"] = b;
          payload["c"] = c;
          payload["d"] = d;
          if (record["deferDraw"] === true && payload["operation"] === 42) {
            payload["deferDraw"] = true;
          }
          const suppliedBytes = record["bytes"] instanceof Uint8Array ? record["bytes"] : null;
          const fontOperation = payload["operation"] === 40 || payload["operation"] === 42;
          if (suppliedBytes !== null && fontOperation) {
            payload["bytes"] = suppliedBytes;
          } else if (beginFontRead(payload)) {
            return true;
          }
          if (
            typeof payload["operation"] === "number"
            && payload["operation"] >= 44 && payload["operation"] <= 49
            && suppliedBytes !== null
          ) {
            payload["bytes"] = suppliedBytes;
          }
          if (typeof record["computeDst"] === "number") {
            payload["computeDst"] = record["computeDst"];
          }
          if (typeof record["computeBytes"] === "number") {
            payload["computeBytes"] = record["computeBytes"];
          }
        } else if (gpuOp !== "present" && gpuOp !== "compose") {
          fail("GPU command was not recognized");
          return true;
        }
        if (gpuOp === "present" && Array.isArray(record["commands"]) && record["commands"].length > 0) {
          payload["commands"] = record["commands"];
        }
        waiting = true;
        port.postMessage(payload);
        return true;
      }

      let paintBatch = false;

      function onGpu(record: Record<string, unknown>): void {
        const port = board;
        const gpuOp = record["gpuOp"];
        if (port === null || typeof gpuOp !== "string") {
          fail("GPU command is incomplete");
          return;
        }
        if (gpuOp === "batch") {
          const commands = record["commands"];
          if (!Array.isArray(commands) || commands.length < 1) {
            fail("GPU command is incomplete");
            return;
          }
          paintBatch = true;
          port.postMessage({ kind: "gpu-batch", commands });
          return;
        }
        const payload: Record<string, unknown> = { kind: "gpu", gpuOp };
        if (record["resolved"] === true) {
          onResolvedGpu(record, payload, port);
          return;
        }
        const writesResult = gpuOp === "box" || gpuOp === "text";
        if (writesResult) {
          const register = registerIndex(record["register"]);
          if (register === null) {
            fail("GPU command register is outside 0 to 7");
            return;
          }
          pendingRegister = register;
        }
        if (gpuOp === "clear") {
          const register = registerIndex(record["register"]);
          if (register === null) {
            fail("GPU command register is outside 0 to 7");
            return;
          }
          const pixel = readNumber(register);
          if (pixel === null) {
            fail("GPU command integer is out of range");
            return;
          }
          payload["pixel"] = pixel;
        } else if (gpuOp === "plot" || gpuOp === "character") {
          const names = gpuOp === "plot" ? ["x", "y", "pixel"] : ["x", "y", "code", "foreground", "background"];
          for (const name of names) {
            const register = registerIndex(record[name]);
            if (register === null) {
              fail("GPU command register is outside 0 to 7");
              return;
            }
            const value = readNumber(register);
            if (value === null) {
              fail("GPU command integer is out of range");
              return;
            }
            payload[name] = value;
          }
        } else if (gpuOp === "box" || gpuOp === "text") {
          const names = gpuOp === "box"
            ? ["parent", "x", "y", "width", "height", "fill"]
            : ["parent", "x", "y", "width", "height"];
          if (!copyRegisters(record, names, payload)) {
            pendingRegister = null;
            return;
          }
        } else if (gpuOp === "align") {
          if (!copyRegisters(record, ["node", "alignX", "alignY"], payload)) {
            return;
          }
        } else if (gpuOp === "paint") {
          if (!copyRegisters(record, ["node", "foreground", "background"], payload)) {
            return;
          }
        } else if (gpuOp === "glyph") {
          if (!copyRegisters(record, ["node", "code"], payload)) {
            return;
          }
        } else if (gpuOp === "scale") {
          if (!copyRegisters(record, ["node", "scale"], payload)) {
            return;
          }
        } else if (gpuOp === "drop") {
          if (!copyRegisters(record, ["node"], payload)) {
            return;
          }
        } else if (gpuOp === "hertz") {
          if (!copyRegisters(record, ["hertz"], payload)) {
            return;
          }
        } else if (gpuOp === "metric") {
          const register = registerIndex(record["register"]);
          if (register === null) {
            fail("GPU command register is outside 0 to 7");
            return;
          }
          pendingRegister = register;
          if (!copyRegisters(record, ["metric"], payload)) {
            pendingRegister = null;
            return;
          }
        } else if (gpuOp === "load") {
          const register = registerIndex(record["register"]);
          if (register === null) {
            fail("GPU command register is outside 0 to 7");
            return;
          }
          pendingRegister = register;
          if (!copyRegisters(record, ["address"], payload)) {
            pendingRegister = null;
            return;
          }
        } else if (gpuOp === "store") {
          if (!copyRegisters(record, ["address", "value"], payload)) {
            return;
          }
        } else if (gpuOp === "accel") {
          const register = registerIndex(record["register"]);
          const operation = registerIndex(record["operation"]);
          const a = registerIndex(record["a"]);
          const b = registerIndex(record["b"]);
          const c = registerIndex(record["c"]);
          const d = registerIndex(record["d"]);
          if (register === null || operation === null || a === null || b === null || c === null || d === null) {
            fail("GPU command register is outside 0 to 7");
            return;
          }
          pendingRegister = register;
          payload["operation"] = Number(readRegister(operation));
          payload["a"] = readRegister(a);
          payload["b"] = readRegister(b);
          payload["c"] = readRegister(c);
          payload["d"] = readRegister(d);
          if (beginFontRead(payload)) {
            return;
          }
          if (beginComputeRead(payload)) {
            return;
          }
        } else if (gpuOp !== "present" && gpuOp !== "compose") {
          fail("GPU command was not recognized");
          return;
        }
        if (gpuOp === "present" && Array.isArray(record["commands"]) && record["commands"].length > 0) {
          payload["commands"] = record["commands"];
        }
        waiting = true;
        port.postMessage(payload);
      }

      function onCpu(data: unknown): void {
        const record = asRecord(data);
        if (record === null) {
          return;
        }
        const kind = record["kind"];
        if (kind === "state") {
          const next = record["running"] === true;
          /* 停机期间监督核会改客内存。读缓存只在这一次连续执行里有效�?*/
          if (!next) {
            readCache.clear();
            readBlockIndex.clear();
            overlayBlocks.clear();
            readSpans.length = 0;
          }
          running = next;
          waiting = false;
          pendingRegister = null;
          pendingFound = null;
          return;
        }
        if (kind === "image") {
          const port = cpu;
          if (port === null) {
            return;
          }
          port.postMessage({ kind: "image", registers: registers.slice() });
          return;
        }
        if (kind === "wipe") {
          for (let index = 0; index < RegisterCount; index += 1) {
            registers[index] = 0n;
          }
          const wipePort = cpu;
          if (wipePort !== null) {
            wipePort.postMessage({ kind: "wiped" });
          }
          return;
        }
        if (kind === "forget-shared") {
          const sharedAddress = record["address"];
          if (typeof sharedAddress === "bigint" && sharedAddress >= 0n && sharedAddress % 8n === 0n) {
            forgetReadRange(sharedAddress, sharedAddress + 64n);
            const base = sharedAddress / 8n;
            for (let index = 0; index < 8; index += 1) {
              const key = base + BigInt(index);
              keptOctets.delete(key);
              dirtyOctets.delete(key);
              readCache.delete(key);
            }
          }
          return;
        }
        if (kind === "cache-clear") {
          clearPrivate();
          const clearPort = cpu;
          if (clearPort !== null) {
            clearPort.postMessage({ kind: "cache-planted", ok: true });
          }
          return;
        }
        if (kind === "publish-dirty") {
          const publishPort = cpu;
          if (publishPort === null) {
            return;
          }
          // ZCP3 owns its mappings; only outstanding hardware I/O can delay a fence.
          publishPort.postMessage({ kind: "dirty-published", ok: !depositActive && !spanActive });
          return;
        }
        if (kind === "store-span") {
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, selfOrdinal, 94, 1);
          const address = record["address"];
          const bytes = record["bytes"];
          const storePort = cpu;
          if (storePort === null) {
            return;
          }
          if (depositActive || spanActive || typeof address !== "bigint" || !(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > SpanCeilBytes || address < 0n || address % 8n !== 0n) {
            storePort.postMessage({ kind: "stored", ok: false, message: `${corePrefix} native store failed` });
            return;
          }
          const boardPort = board;
          if (boardPort === null) {
            storePort.postMessage({ kind: "stored", ok: false, message: `${corePrefix} native store failed` });
            return;
          }
          depositBytes = bytes;
          depositBit = address;
          depositActive = true;
          forgetKeptRange(address / 8n, bytes.length);
          forgetReadRange(address / 8n, address / 8n + BigInt(bytes.length));
          boardPort.postMessage({ kind: "store-span", address, bytes });
          return;
        }
        if (kind === "span") {
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, selfOrdinal, 97, 0);
          const address = record["address"];
          const length = record["length"];
          const spanPort = cpu;
          if (spanPort === null) {
            return;
          }
          if (spanActive || typeof address !== "bigint" || typeof length !== "number" || !Number.isInteger(length) || length < 0 || length > InstallOctetLimit || address < 0n || address % 8n !== 0n) {
            spanPort.postMessage({ kind: "span", ok: false, bytes: null, message: `${corePrefix} install memory access failed` });
            return;
          }
          spanBytes = new Uint8Array(length);
          spanAt = 0;
          spanBit = address;
          spanActive = true;
          stepSpan();
          return;
        }
        if (kind === "peek") {
          const register = registerIndex(record["register"]);
          if (register === null) {
            reply(false, true, 0n, `${corePrefix} register is outside 0 to 7`);
            return;
          }
          const port = cpu;
          if (port === null) {
            return;
          }
          port.postMessage({ kind: "peek", ok: true, value: readRegister(register) });
          return;
        }
        if (kind === "query-fill") {
          const seat = record["seat"];
          const field = record["field"];
          const index = record["index"];
          const values = record["values"];
          const fillPort = cpu;
          if (fillPort === null) {
            return;
          }
          if (typeof seat !== "number" || typeof field !== "number" || typeof index !== "number" || !Array.isArray(values)) {
            fillPort.postMessage({ kind: "filled", ok: false, message: `${corePrefix} query record is incomplete` });
            return;
          }
          if (!rememberSpan(seat, field, index, values, null)) {
            fillPort.postMessage({ kind: "filled", ok: false, message: `${corePrefix} query record is incomplete` });
            return;
          }
          fillPort.postMessage({ kind: "filled", ok: true });
          return;
        }
        /* 作废读缓存（M2-(d) reap）：系统调用返回前监督核可能已经改过窗口�?           缓存留着就是陈旧值。svc/换人边界各发一次�?*/
        if (kind === "forget-reads") {
          readCache.clear();
          readBlockIndex.clear();
          overlayBlocks.clear();
          readSpans.length = 0;
          return;
        }
        if (kind === "pass" || kind === "take") {
          return;
        }
        if (kind !== "place" && kind !== "place2" && kind !== "places" && kind !== "add" && kind !== "eq" && kind !== "sub" && kind !== "udiv" && kind !== "umod" && kind !== "mul" && kind !== "div" && kind !== "mod" && kind !== "and" && kind !== "or" && kind !== "xor" && kind !== "shl" && kind !== "shr" && kind !== "lt" && kind !== "le" && kind !== "gt" && kind !== "ge" && kind !== "not" && kind !== "itof" && kind !== "fadd" && kind !== "fsub" && kind !== "fmul" && kind !== "fdiv" && kind !== "fpow" && kind !== "fmod" && kind !== "feq" && kind !== "f32op" && kind !== "f128op" && kind !== "load" && kind !== "store" && kind !== "gpu" && kind !== "inbox" && kind !== "xchg" && kind !== "fill" && kind !== "carry" && kind !== "offer" && kind !== "mmap" && kind !== "munmap" && kind !== "port-state" && kind !== "port-char" && kind !== "port-byte" && kind !== "query" && kind !== "host" && kind !== "mem-hertz" && kind !== "mem-metric") {
          return;
        }
        if (!running) {
          fail("core is not running");
          return;
        }
        if (waiting) {
          fail("the previous command is still in flight");
          return;
        }
        if (kind === "place") {
          onPlace(record);
          return;
        }
        if (kind === "place2") {
          onPlace2(record);
          return;
        }
        if (kind === "places") {
          onPlaces(record);
          return;
        }
        if (kind === "add") {
          onAdd(record);
          return;
        }
        if (kind === "eq") {
          onEq(record);
          return;
        }
        if (kind === "sub" || kind === "udiv" || kind === "umod" || kind === "mul" || kind === "div" || kind === "mod" || kind === "and" || kind === "or" || kind === "xor" || kind === "shl" || kind === "shr") {
          onArith(record, kind);
          return;
        }
        if (kind === "lt" || kind === "le" || kind === "gt" || kind === "ge") {
          onOrder(record, kind);
          return;
        }
        if (kind === "not") {
          onNot(record);
          return;
        }
        if (kind === "itof") {
          onIntegerToFloat(record);
          return;
        }
        if (kind === "fadd" || kind === "fsub" || kind === "fmul" || kind === "fdiv" || kind === "fpow" || kind === "fmod") {
          onFloat(record, kind);
          return;
        }
        if (kind === "f32op") {
          onF32Op(record);
          return;
        }
        if (kind === "f128op") {
          onF128Op(record);
          return;
        }
        if (kind === "feq") {
          onFloatEqual(record);
          return;
        }
        if (kind === "host") {
          onResolvedHost(record);
          return;
        }
        if (kind === "query") {
          onQuery(record);
          return;
        }
        if (kind === "port-byte") {
          onPortByte(record);
          return;
        }
        if (kind === "inbox") {
          onInbox(record);
          return;
        }
        if (kind === "xchg") {
          onExchange(record);
          return;
        }
        if (kind === "fill") {
          onFill(record);
          return;
        }
        if (kind === "carry") {
          onCarry(record);
          return;
        }
        if (kind === "offer") {
          onOffer(record);
          return;
        }
        if (kind === "mmap") {
          onMmap(record);
          return;
        }
        if (kind === "munmap") {
          onMunmap(record);
          return;
        }
        if (kind === "mem-hertz") {
          onMemoryHertz(record);
          return;
        }
        if (kind === "mem-metric") {
          onMemoryMetric(record);
          return;
        }
        if (kind === "port-state") {
          onPortState(record);
          return;
        }
        if (kind === "port-char") {
          onPortChar(record);
          return;
        }
        if (kind === "load") {
          onLoad(record);
          return;
        }
        if (kind === "gpu") {
          onGpu(record);
          return;
        }
        onStore(record);
      }

      function clearPrivate(): void {
        keptOctets.clear();
        dirtyOctets.clear();
        readCache.clear();
        readBlockIndex.clear();
        overlayBlocks.clear();
        readSpans.length = 0;
      }

      export function acceptCoreMessage(data: unknown): void {
        const record = asRecord(data);
        if (record?.["kind"] === "perf-probe") {
          const buffer = record["buffer"];
          if (buffer instanceof SharedArrayBuffer) {
            attachPerfProbePage(buffer);
          } else {
            detachPerfProbePage();
          }
          return;
        }
        if (record?.["kind"] !== "core") {
          return;
        }
        const ordinal = record["ordinal"];
        if (typeof ordinal === "number" && Number.isInteger(ordinal) && ordinal >= 0 && ordinal <= 255) {
          selfOrdinal = ordinal;
        }
        const metrics = record["metrics"];
        if (metrics instanceof SharedArrayBuffer) {
          attachMetricPage(metrics);
        }
        const trace = record["trace"];
        if (trace instanceof SharedArrayBuffer) {
          attachTracePage(trace);
        }
        const perf = record["perf"];
        if (perf instanceof SharedArrayBuffer) {
          attachPerfProbePage(perf);
        }
        const ramPool = record["ramPool"];
        const ramDirectory = record["ramDirectory"];
        if (ramPool instanceof SharedArrayBuffer && ramDirectory instanceof SharedArrayBuffer) {
          RamPagePoolRoot.Hardware.Memory.bindRamPageView(ramPool, ramDirectory);
        }
        const boardPort = record["boardPort"];
        const cpuPort = record["cpuPort"];
        if (!(boardPort instanceof MessagePort) || !(cpuPort instanceof MessagePort)) {
          return;
        }
        board = boardPort;
        cpu = cpuPort;
        boardPort.onmessage = (event: MessageEvent): void => {
          onBoard(event.data as unknown);
        };
        cpuPort.onmessage = (event: MessageEvent): void => {
          onCpu(event.data as unknown);
        };
        boardPort.start();
        cpuPort.start();
      }
    }
  }
}
