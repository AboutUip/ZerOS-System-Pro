/**
 * @module ZerOS.Hardware.Cpu.CoreDispatch
 * @description 一�?CPU 核心线程
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 每个核心一�?Worker�? 个寄存器只存在于这条线程，整数不取模�? * 指令进核心后收成紧凑数组。同一种、下标已经落�?0 �?7 的整数运算连成一段，用直循环做完�? * 直循环覆�?add、sub、mul、除法、求余、位运算和比较。跳转、调用、place、浮点，以及下标不合法的那一条，仍逐条执行�? * 除零、无符号操作数不合法、移位越界停在失败的那一条，不写目的寄存器，后面的指令也不做�? * 不再为每条本地运算分配字段对象�? * 碰到不能吸收的访存、查询或端口，能同批的收成一条消息交给主板。停机和让出仍是单条边界�? * 不写回寄存器的显卡命令也在这里按出现顺序排成一队，一次送给主板�? * 要回节点编号的命令，以及 Present，仍单独等待，好让后面的指令看见结果�? * 已经发布的数值查询在核心里读完，不把绘制队列切开�? * 这一核心写过的对齐字节留在核心里，没写过�?Load / Store 才去主板�? * 不导入内存实现，也不自己决定挂载�? *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 核心状态（同一种运算的直循环紧�?runBurst�? *   3. 消息
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as CompactRoot } from "./CompactProgram";
import { ZerOS as BinaryRoot } from "../Structure/ProgramBinary";
import { ZerOS as ConfigRoot } from "../Config/CpuConfig";
import { ZerOS as MachineLayoutRoot } from "../../Machine/MachineLayout.generated";
import { ZerOS as GpuConfigRoot } from "../../Gpu/Config/GpuConfig";
import { ZerOS as MailboxRoot } from "../../Motherboard/Host/Mailbox";
import { ZerOS as MemoryConfigRoot } from "../../Memory/Config/MemoryConfig";
import { ZerOS as MetricPageRoot } from "../../Motherboard/Host/MetricPage";
import { ZerOS as TracePageRoot } from "../../Diagnostics/Host/TracePage";
import { ZerOS as PerfProbeRoot } from "../../Diagnostics/Host/PerfProbePage";
import { ZerOS as PerfProbeEntryRoot } from "../../Diagnostics/Structure/PerfProbeEntry";
import { ZerOS as TraceOpRoot } from "../../Diagnostics/Enum/TraceOp";
import { ZerOS as RamPagePoolRoot } from "../../Memory/Space/RamPagePool";
import { ZerOS as ScanvRoot } from "../Structure/Scanv";
import { ZerOS as FloatRoot } from "../Native/FloatOps";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      const RegisterCount = ConfigRoot.Hardware.Cpu.Config.RegisterCount;
      const RelocateSlotBits = ConfigRoot.Hardware.Cpu.Config.RelocateSlotBits;
      const Machine = MachineLayoutRoot.Hardware.Machine;
      const corePrefix = "[ZerOS.Hardware.Cpu.Core]";
      const SpanCeilBytes = MailboxRoot.Hardware.Motherboard.SpanCeilBytes;
      const UnitSizeBytes = MemoryConfigRoot.Hardware.Memory.Config.UnitSizeBytes;
      const FrameEdgeMax = GpuConfigRoot.Hardware.Gpu.Config.FrameEdgeMax;
      const FramePixelMaxCount = GpuConfigRoot.Hardware.Gpu.Config.FramePixelMaxCount;
      const readMetric = MetricPageRoot.Hardware.Motherboard.readMetric;
      const attachMetricPage = MetricPageRoot.Hardware.Motherboard.attachMetricPage;
      const attachTracePage = TracePageRoot.Hardware.Diagnostics.attachTracePage;
      const attachPerfProbePage = PerfProbeRoot.Hardware.Diagnostics.attachPerfProbePage;
      const detachPerfProbePage = PerfProbeRoot.Hardware.Diagnostics.detachPerfProbePage;
      const perfCounter = PerfProbeRoot.Hardware.Diagnostics.perfCounter;
      const PerfProbeKind = PerfProbeEntryRoot.Hardware.Diagnostics.PerfProbeKind;
      const FloatOps = FloatRoot.Hardware.Cpu;
      const scanvBytes = ScanvRoot.Hardware.Cpu.scanvBytes;
      const scanCountLines = ScanvRoot.Hardware.Cpu.scanCountLines;
      const scanCountOther = ScanvRoot.Hardware.Cpu.scanCountOther;
      const scanCountByte = ScanvRoot.Hardware.Cpu.scanCountByte;
      const scanDelimiter = ScanvRoot.Hardware.Cpu.scanDelimiter;
      const traceSpanBegin = TracePageRoot.Hardware.Diagnostics.traceSpanBegin;
      const traceSpanEnd = TracePageRoot.Hardware.Diagnostics.traceSpanEnd;
      const traceSpanEvent = TracePageRoot.Hardware.Diagnostics.traceSpanEvent;
      const traceInstant = TracePageRoot.Hardware.Diagnostics.traceInstant;
      const traceMem = TracePageRoot.Hardware.Diagnostics.traceMem;
      const TraceOp = TraceOpRoot.Hardware.Diagnostics.TraceOp;
      const TraceLayer = TraceOpRoot.Hardware.Diagnostics.TraceLayer;
      const packProgram = CompactRoot.Hardware.Cpu.packProgram;
      const RegisterStride = CompactRoot.Hardware.Cpu.RegisterStride;
      const RegisterMissing = CompactRoot.Hardware.Cpu.RegisterMissing;
      const LocalNone = CompactRoot.Hardware.Cpu.LocalNone;
      const LocalPlace = CompactRoot.Hardware.Cpu.LocalPlace;
      const LocalAdd = CompactRoot.Hardware.Cpu.LocalAdd;
      const LocalEq = CompactRoot.Hardware.Cpu.LocalEq;
      const LocalSub = CompactRoot.Hardware.Cpu.LocalSub;
      const LocalUdiv = CompactRoot.Hardware.Cpu.LocalUdiv;
      const LocalUmod = CompactRoot.Hardware.Cpu.LocalUmod;
      const LocalMul = CompactRoot.Hardware.Cpu.LocalMul;
      const LocalDiv = CompactRoot.Hardware.Cpu.LocalDiv;
      const LocalMod = CompactRoot.Hardware.Cpu.LocalMod;
      const LocalAnd = CompactRoot.Hardware.Cpu.LocalAnd;
      const LocalOr = CompactRoot.Hardware.Cpu.LocalOr;
      const LocalXor = CompactRoot.Hardware.Cpu.LocalXor;
      const LocalShl = CompactRoot.Hardware.Cpu.LocalShl;
      const LocalShr = CompactRoot.Hardware.Cpu.LocalShr;
      const LocalLt = CompactRoot.Hardware.Cpu.LocalLt;
      const LocalLe = CompactRoot.Hardware.Cpu.LocalLe;
      const LocalGt = CompactRoot.Hardware.Cpu.LocalGt;
      const LocalGe = CompactRoot.Hardware.Cpu.LocalGe;
      const LocalNot = CompactRoot.Hardware.Cpu.LocalNot;
      const LocalItof = CompactRoot.Hardware.Cpu.LocalItof;
      const LocalFadd = CompactRoot.Hardware.Cpu.LocalFadd;
      const LocalFsub = CompactRoot.Hardware.Cpu.LocalFsub;
      const LocalFmul = CompactRoot.Hardware.Cpu.LocalFmul;
      const LocalFdiv = CompactRoot.Hardware.Cpu.LocalFdiv;
      const LocalFpow = CompactRoot.Hardware.Cpu.LocalFpow;
      const LocalFmod = CompactRoot.Hardware.Cpu.LocalFmod;
      const LocalFeq = CompactRoot.Hardware.Cpu.LocalFeq;
      const LocalJz = CompactRoot.Hardware.Cpu.LocalJz;
      const LocalJnz = CompactRoot.Hardware.Cpu.LocalJnz;
      const LocalJmp = CompactRoot.Hardware.Cpu.LocalJmp;
      const LocalRet = CompactRoot.Hardware.Cpu.LocalRet;
      const LocalLink = CompactRoot.Hardware.Cpu.LocalLink;
      const LocalCall = CompactRoot.Hardware.Cpu.LocalCall;
      /** 出核心批的内部种类。主板按同样的数字解释，客程序看不见�?*/
      const AccessExec = 1;
      const AccessQuery = 2;
      const AccessInbox = 3;
      const AccessExchange = 4;
      const AccessFill = 5;
      const AccessCarry = 6;
      const AccessOffer = 10;
      const AccessPortState = 7;
      const AccessPortChar = 8;
      const AccessPortByte = 9;

      let running = false;
      let board: MessagePort | null = null;
      let cpu: MessagePort | null = null;
      let waiting = false;
      /** 正在等主板回复的端口 span；一条核心同期只有一条出核命令�?*/
      let portTrace = 0;
      /** 当前局部执行拍的父 span�?*/
      let burstTrace = 0;
      /** 一段出核访问的汇总�?*/
      let accessBatchStart = 0;
      let accessCount = 0;
      let accessTotal = 0;
      let accessMax = 0;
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

      // Both prefetch and first burst use the same wire format. Decoding already
      // constructs a private, validated array of instruction records.
      function receivedProgram(message: Record<string, unknown>): readonly Record<string, unknown>[] | null {
        const binary = message["binarySteps"];
        if (binary instanceof Uint8Array) {
          try {
            return BinaryRoot.Hardware.Cpu.decodeProgramBinary(binary);
          } catch {
            return null;
          }
        }
        const steps = message["steps"];
        if (!isUnknownList(steps)) return null;
        const stored: Record<string, unknown>[] = [];
        for (const step of steps) {
          const item = asRecord(step);
          if (item === null) return null;
          stored.push(item);
        }
        return stored;
      }

      /** Array.isArray 的元素是 any。收�?unknown 之后再按字段辨认，避免把 any 传进后面的判断�?*/
      function isUnknownList(value: unknown): value is readonly unknown[] {
        return Array.isArray(value);
      }

      let quiet = false;
      let quietFault = "";
      let program: readonly Record<string, unknown>[] | null = null;
      /**
       * 每核一个字，和 CPU 线程共享。
       * 0 是没有抢占。1 表示这一拍已经在本线程里跑，宿主要求在下一次 128 条边界停下。
       * 宿主对象上的布尔到不了这条线程，不能拿它代替这里的 Atomics.load。
       */
      let preemptWords: Int32Array | null = null;
      /**
       * �?program 对齐的紧凑指令�?       * 本地热路径只读这四条数组。对象步骤留给吸收和出核心，因为那些字段多、又不是每条都走�?       */
      let packedOp: Uint8Array = new Uint8Array(0);
      let packedReg: Uint8Array = new Uint8Array(0);
      let packedImm: readonly (bigint | null)[] = [];
      let packedTarget: readonly (number | null)[] = [];
      /**
       * 与 program 对齐的热路径访存。
       * 种类、数据寄存器、间接地址寄存器在程序进来时收一次。
       * 立即数地址的字下标要等窗口定下来再填，因为界和帧指针会随 bound 变。
       */
      let memKind = new Uint8Array(0);
      let memReg = new Uint8Array(0);
      let memPtr = new Uint8Array(0);
      let memAddr = new Float64Array(0);
      let memKey = new Int32Array(0);
      let memWidth = new Uint8Array(0);
      let memOffset = new Uint8Array(0);
      interface CachedProgram {
        readonly program: readonly Record<string, unknown>[];
        readonly packedOp: Uint8Array;
        readonly packedReg: Uint8Array;
        readonly packedImm: readonly (bigint | null)[];
        readonly packedTarget: readonly (number | null)[];
        readonly memKind: Uint8Array<ArrayBuffer>;
        readonly memReg: Uint8Array<ArrayBuffer>;
        readonly memPtr: Uint8Array<ArrayBuffer>;
        readonly memAddr: Float64Array<ArrayBuffer>;
        readonly memWidth: Uint8Array<ArrayBuffer>;
        readonly memOffset: Uint8Array<ArrayBuffer>;
      }
      const programCache = new Map<string, CachedProgram>();
      const ProgramCacheLimit = 16;
      let activeProgramKey: string | null = null;
      /**
       * 客窗口里按 64 位对齐的字。键是八位组地址（位地址 / 8），值是寄存器里的有符号字。
       * 突发里只碰这张表。交回宿主、或一条访存走不了热路径时，再按原规则写回 keptOctets。
       */
      const wordHot = new Map<number, bigint>();
      const wordDirty = new Set<number>();
      let hotReady = false;
      let hotOrigin = 0;
      let hotEnd = 0;
      let hotExcludeEnd = 0;
      let hotFrame = -1;
      let hotScratch = 0;
      let hotScratchEnd = 0;
      const ordinalWord = [0n, 1n, 2n, 3n, 4n, 5n, 6n, 7n];
      let selfWord = 0n;
      /** 浮点位型来回转换共用这一小块，避免本地突发里每条都分配缓冲�?*/
      const floatRaw = new ArrayBuffer(8);
      const floatView = new DataView(floatRaw);
      /** 浮点和整数转浮点仍走原来的检查。这一份对象反复改写，不在热路径上新分配�?*/
      const operandScratch: Record<string, unknown> = {
        destination: 0,
        left: 0,
        right: 0,
        register: 0,
        data: 0n,
        source: 0,
      };
      /** 一队显卡命令已经送出，还要等主板做完才回答这次本地执行�?*/
      let pendingBurst: { readonly cursor: number; readonly executed: number; readonly fault: string } | null = null;
      /* carry 把字节写在主板上。这一核心若还留着同一段的旧八位组，下一次装入会读到旧的�?*/
      let carriedSpan: { readonly start: bigint; readonly count: number } | null = null;
      /**
       * 帧指针所在的那个字�? 号核心是 70729728�?       * 其它核心在挂载时加上 核心�?× 槽距，与 obrc -slot 一致�?       * 每次调用都对这个字做 store.64，返回时�?load.64�?       * 字只给这一颗核心用。读和写都留�?frameWord 里，否则设置画面一帧要为这一个字进出内存六百多次�?       */
      let FrameAddress = BigInt(Machine.CompilerFrameAtBits);
      /** 挂载时按槽定下的编译器帧。bound 之前程序用的就是这个地址，rebase 不能把它挪走。 */
      let mountedFrame = BigInt(Machine.CompilerFrameAtBits);

      /**
       * 这一字是不是本核心的帧指针。
       * 客窗口已经划定后，只认 rebase 之后的地址。
       * 还没有 bound 时，程序用的是挂载地址。rebase 会把 FrameAddress 改到用户布局，
       * 0 号固件的 70729728 就对不上 frameWord，只能去主板读。
       * 装入程序占着内存信箱时这次读回不来。这个字只给本核心，留在 frameWord 里。
       */
      function isFrameWord(address: bigint): boolean {
        if (address === FrameAddress) {
          return true;
        }
        return boundLength < 0n && address === mountedFrame;
      }
      const Load64 = 9;
      const Store64 = 10;
      const tinyMask1 = 0xffn;
      const tinyMask2 = 0xffffn;
      const tinyMask4 = 0xffffffffn;
      /** 紧凑访存种类。0 表示这条不是热路径上的 64 位字或 core。 */
      const MemLoadImm = 1;
      const MemStoreImm = 2;
      const MemLoadReg = 3;
      const MemStoreReg = 4;
      const MemCore = 5;
      /** 预解码合并：place 临时寄存器 + add 基址 + ldi/sti.64。原指令保留，跳进中段仍按原样执行。 */
      const FusedLoad64 = 240;
      const FusedStore64 = 241;
      const FastSkip = 0;
      const FastHit = 1;
      const FastMiss = 2;
      /** 有符号 64 位的上下界。超出时仍走原来的逐字节路径，失败句子不变。 */
      const hotMin = -9223372036854775808n;
      const hotMax = 9223372036854775807n;
      const hotSign = 9223372036854775808n;
      const hotMod = 18446744073709551616n;
      const maxSafeBig = 9007199254740991n;
      const flatWindowBits = BigInt(Machine.WindowBits);
      /**
       * 界面库的临时槽。编译器把它们放在帧指针下面，只有这一颗核心自己读写�?       * 每个字形都要来回读十几次。若每次都去内存，一页设置画面要等很久，按键就被堵住�?       * 这些 64 位字留在核心里。范围之外的访存仍走内存�?       */
      let ScratchBase = BigInt(Machine.CompilerUiAtBits);
      let ScratchLimit = BigInt(Machine.CompilerFrameAtBits);
      const scratchWords = new Array<bigint>(Number((ScratchLimit - ScratchBase) / 64n)).fill(0n);
      /**
       * 这一核心已经写过、别的核心读不到的八位组。键是位地址除以 8�?       * 设置画面每次重画都要再读同一批字符串、行表和栈上的局部变量。写过之后就在这里读，不再每个字节都问一次内存�?       * 没写过的地址仍走内存，所以别的设备事先放好的数据还在�?       * capture 把这张表、临时字和帧字一起抄走，restore 整份换上。install �?release 成功时清掉，下一份程序才不会读到上一份留下的栈�?       */
      const keptOctets = new Map<bigint, number>();
      /**
       * 窗口外、还没交上主板的写入。键�?keptOctets 相同�?       * 系统调用前只扫这张表，不必把栈上的局部变量再扫一遍�?       * 交上主板之后从这里拿掉，下一次调用只交新写的字节�?       */
      const dirtyOctets = new Set<bigint>();
      /** 键盘环的写入先留在本核心，一次突发结束时合成一段交出去�?*/
      const keyRingDirty = new Set<bigint>();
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
      let spanFastBase = -1;
      let spanFastEnd = -1;
      let spanFastView: DataView | null = null;
      let spanFastIndex = -1;
      function clearSpanFast(): void {
        spanFastBase = -1;
        spanFastEnd = -1;
        spanFastView = null;
        spanFastIndex = -1;
      }

      /** 这一字节落在哪一块�?*/
      function readBlockKey(octet: bigint): number {
        return Number(octet >> readBlockShift);
      }

      /** 先看逐字节缓存，再按块下标回到那一次读入�?*/
      /** Read a byte directly from the shared RAM page for this guest's bound window. */
      function directRamOctet(octet: bigint): number | undefined {
        if (!directGuestBoundActive || !guestCore || boundLength <= 0n || boundOrigin < 0n) {
          return undefined;
        }
        const bit = octet * 8n;
        if (bit < 0n || bit > maxSafeBig || touchesSharedFirmware(bit, 8n)) {
          return undefined;
        }
        const access = directGuestAccess(bit, 1);
        if (access === null) {
          return undefined;
        }
        return access.page.page[access.offset];
      }

      function recallRead(octet: bigint): number | undefined {
        const direct = directRamOctet(octet);
        if (direct !== undefined) {
          return direct;
        }
        const small = readCache.get(octet);
        if (small !== undefined) {
          return small;
        }
        const spanIndex = readBlockIndex.get(readBlockKey(octet));
        if (spanIndex !== undefined) {
          const span = readSpans[spanIndex];
          if (span !== undefined) {
            const offset = Number(octet - span.base);
            if (offset >= 0 && offset < span.bytes.length) {
              return span.bytes[offset];
            }
          }
        }
        return undefined;
      }

      /** 这一字节是否已经在本核心的读缓存里�?*/
      function hasRead(octet: bigint): boolean {
        if (readCache.has(octet)) {
          return true;
        }
        const spanIndex = readBlockIndex.get(readBlockKey(octet));
        if (spanIndex !== undefined) {
          const span = readSpans[spanIndex];
          if (span !== undefined) {
            const offset = Number(octet - span.base);
            if (offset >= 0 && offset < span.bytes.length) {
              return true;
            }
          }
        }
        return directRamOctet(octet) !== undefined;
      }

      /**
       * 把一次读入装进缓存。整段复制成一份，对齐且满 4KB 的部分只登记下标�?       */
      function installRead(base: bigint, chunk: Uint8Array): void {
        clearSpanFast();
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
        clearSpanFast();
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

      /** 固件单元格。栈指针那一个字不在这段里，它仍交给内存�?*/
      const KeptLow = 4096n;
      const KeptLowEnd = 1048576n;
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

      /**
       * 0 号核心的调用栈。编译器�?68173824 往上长，一帧远小于这段�?       * 挂载后按核心号挪�?-slot 的窗口，局部变量才不必每个字都去问内存�?       */
      let KeptStack = BigInt(Machine.CompilerStackAtBits);
      let KeptStackEnd = BigInt(Machine.CompilerStackAtBits + Machine.CompilerStackStrideBits);
      /** 栈指针那个字。在栈数据前一个字，不占用窗口起点的调用参数�?*/
      let KeptSp = BigInt(Machine.CompilerSpAtBits);
      let KeptSpEnd = BigInt(Machine.CompilerStackAtBits);
      /* 最近一次已知的 kSp 字节；clear/plant 后用它保�?kept 里永远有 kSp�?*/
      let lastSpBytes: Uint8Array | null = null;
      /** 堆指针那个字。造字符串时每次都要读它�?*/
      let KeptHeapPtr = BigInt(Machine.CompilerHeapPtrAtBits);
      let KeptHeapPtrEnd = BigInt(Machine.CompilerHeapPtrAtBits + 64);
      /** 编译器静态区。一槽由 MachineSpec �?staticStrideBits 给出�?*/
      let KeptStatic = BigInt(Machine.CompilerStaticAtBits);
      let KeptStaticEnd = BigInt(Machine.CompilerStaticAtBits + Machine.CompilerStaticStrideBits);
      /** 字符串堆。起点按八位组对齐，盖住整段编译器堆�?*/
      let KeptHeap = BigInt(Machine.CompilerHeapAtBits);
      let KeptHeapEnd = BigInt(Machine.CompilerImageLimitBits);
      /**
       * 监督核的任务表。只�?2 号核心上启用�?       * 每圈都要�?512 份任务扫一遍，表又在堆缓存外面，逐字问内存时按一个键要等好几秒�?       * 表只由监督核读写。起点是 kArena(2)+65536，长度是 512×19 个字，接�?vfs 为止�?       */
      let KeptTable = 0n;
      let KeptTableEnd = 0n;
      /**
       * 监督核的索引节点、目录项和名字。紧挨任务表，只�?2 号核心上启用�?       * 客程序碰不到。列目录和查找都在这里逐字比较，留在核心里才不会每个字都问一次主板�?       * 起点是任务表末尾。长度是 128×704 + 256×256 + 256×4096。内存文件正文和管道不在这里�?       */
      let KeptMeta = 0n;
      let KeptMetaEnd = 0n;
      /**
       * 目录窗的头、路径和应答。请求缓冲不在这里，下一�?offer 会把它整段换掉�?       * 起点�?nasHold：kFloor + 2×kSlot + kSpan + 让出映像尾的那一截�?       */
      let KeptNas = 0n;
      let KeptNasEnd = 0n;
      /**
       * 监督核的终端格子。只�?2 号核心上启用，而且只在内核把起点写到布局字之后�?       * 长度固定 253952 位。写来的起点越出本核心、或盖住任务表、目录表、目录窗时，整段不缓存�?       * 客程序碰不到这块。字体绘制只读本核心刚写下的格子�?       */
      let KeptGrid = 0n;
      let KeptGridEnd = 0n;
      /** 这颗核心的槽号。只�?2 号公布的格子起点才启用上面的格子缓存�?*/
      let slotOrdinal = 0;
      let frameWord: bigint | null = null;
      /** 装入正在按八位组把一段映像读走。这不是下一条取指。字体面读文件时也用这一段�?*/
      let spanActive = false;
      /** 客程序读缓存还没这几个字节。先向主板要一段，再留在这一次访问里�?*/
      let linearPrime: { readonly bit: bigint; readonly length: number } | null = null;
      /**
       * 一条还没做完的 move。
       * 源八位组已经在核心里时，突发里直接搬完，不回到宿主。
       * 缺的一段向主板要一次，装进读缓存后再写目的，仍然不把整段交回宿主再写回来。
       */

      /** 这一条预读失败过。改走原来的单条访存，避免同一条上反复预读�?*/
      let primeBlock = -1;
      /** 最近几次预读的尾址。顺序读撞上上次尾址时按倍增大窗口，随机读仍只拉基础段。 */
      const primeHints: { readonly end: bigint; readonly length: number }[] = [];
      /** 原生写入正在等主板落下这一段。和上面的读取不能叠在一起�?*/
      let depositActive = false;
      /** 键盘环已经写在本核心，突发结束前要一次送到主板�?*/
      let ringPublish = false;
      /* 次数已经写上，不必等这一段突发结束再送环。等突发结束的话，键会在环里多停几十毫秒�?*/
      let ringEager = false;
      /** 这一批访问里，方�?2 已经带回一次事件。随 access 结果交给 CPU 线程�?*/
      let accessSawKey = false;
      let ringFinish: { readonly ok: boolean; readonly message: string; readonly hostFault: string } | null = null;
      /**
       * 下一次落盘不要丢掉私有字节�?       * 系统调用前要把栈指针那个字交上主板，客程序返回后还要用核心里的同一份�?       */
      let keepOnStore = false;
      let depositBytes: Uint8Array | null = null;
      let depositBit = 0n;
      let depositParts: Uint8Array[] | null = null;
      let depositAddresses: bigint[] | null = null;
      /**
       * 系统调用前还没交上主板的客程序写入�?       * 一段最多到消息绝对上限，一次最�?128 段。短于上限的段按实际长度送，不会补齐�?       * 交完一段就从这里拿掉，全部交完才回复宿主�?       */
      let dirtyLeft: { address: bigint; bytes: Uint8Array }[] | null = null;
      let svcPrepActive = false;
      /**
       * 停在 svc 上时，先把窗口外的脏字节交给主板，再把这一拍交回 CPU 线程。
       * 这样宿主不必再发一次 svc-prep 请求和一次寄存器读取。
       */
      let burstFlush: {
        readonly port: MessagePort;
        readonly reply: Record<string, unknown>;
        readonly spans: { address: bigint; bytes: Uint8Array }[];
        batch: { address: bigint; bytes: Uint8Array }[];
        active: boolean;
      } | null = null;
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
      let pendingFrame = false;
      /** 还没到必须看见画面的指令。访存可以穿插在中间，队列继续往后排�?*/
      let heldQueue: Record<string, unknown>[] = [];


      function reply(ok: boolean, isStore: boolean, value: bigint, message: string): void {
        if (quiet) {
          if (!ok) {
            quietFault = message;
          }
          return;
        }
        const port = cpu;
        if (port === null) {
          return;
        }
        const out: Record<string, unknown> = { kind: "result", ok, isStore, value, message };
        port.postMessage(out);
      }

      function isLocalOp(op: string): boolean {
        return op === "place" || op === "add" || op === "eq" || op === "sub" || op === "udiv" || op === "umod" || op === "mul" || op === "div" || op === "mod" || op === "and" || op === "or" || op === "xor" || op === "shl" || op === "shr" || op === "lt" || op === "le" || op === "gt" || op === "ge" || op === "not" || op === "itof" || op === "fadd" || op === "fsub" || op === "fmul" || op === "fdiv" || op === "fpow" || op === "fmod" || op === "feq" || op === "jz" || op === "jnz" || op === "jmp" || op === "ret" || op === "link" || op === "call";
      }

      /**
       * 这些显卡命令不把编号写回寄存器�?       * 可以先记下寄存器里的数，和后面的寄存器运算穿插前进，到必须看见结果时再一次送出�?       */
      function isQueuedGpu(op: string): boolean {
        return op === "gpu.align" || op === "gpu.paint" || op === "gpu.glyph" || op === "gpu.drop" || op === "gpu.compose" || op === "gpu.clear" || op === "gpu.plot" || op === "gpu.character" || op === "gpu.hertz" || op === "gpu.store";
      }

      /**
       * 下一条指令会不会�?r6�?       * 加速绘制把结果放进 r6，但字形和矩形接着就不管它了�?       * 这种可以先攒进队列。紧跟着�?r6 的查询必须当场做完，不能攒�?       */
      /** 下一条只是把没人用的绘制结果从 r6 抄走。可以当成 0，不必为这一笔单独等显卡。 */
      function copiesAccelAside(step: Record<string, unknown> | undefined): boolean {
        return step?.["Op"] === "or" && step["Left"] === 6 && step["Right"] === 6;
      }

      function readsSix(step: Record<string, unknown> | undefined): boolean {
        if (step === undefined) {
          return false;
        }
        const op = step["Op"];
        if (typeof op !== "string") {
          return true;
        }
        const sources = ["Left", "Right", "Condition", "Source", "A", "B", "C", "D", "Operation", "X", "Y", "Pixel", "Code", "Foreground", "Background", "Node", "AlignX", "AlignY", "Hertz", "Kind", "Parent", "Width", "Height", "Fill", "Value"];
        for (const key of sources) {
          if (step[key] === 6) {
            return true;
          }
        }
        if ((op === "store" || op === "sti") && (step["Register"] === 6 || step["Address"] === 6)) {
          return true;
        }
        if (op === "ldi" && step["Address"] === 6) {
          return true;
        }
        if ((op === "install" || op === "admit") && (step["Core"] === 6 || step["Address"] === 6 || step["Length"] === 6)) {
          return true;
        }
        if ((op === "capture" || op === "restore") && (step["Core"] === 6 || step["Slot"] === 6)) {
          return true;
        }
        if (op.startsWith("gpu.") && op !== "gpu.accel" && op !== "gpu.present" && op !== "gpu.compose" && step["Register"] === 6) {
          return true;
        }
        return false;
      }

      /** 把一条不读回 r6 的加速命令抄成整数。参数仍是寄存器里的二进�?64 位�?*/
      function captureAccel(step: Record<string, unknown>): Record<string, unknown> | null {
        const operation = registerIndex(step["Operation"]);
        const a = registerIndex(step["A"]);
        const b = registerIndex(step["B"]);
        const c = registerIndex(step["C"]);
        const d = registerIndex(step["D"]);
        if (operation === null || a === null || b === null || c === null || d === null) {
          quietFault = `${corePrefix} accel command register is outside 0 to 7`;
          return null;
        }
        /* 通用计算、纹理上传、三角形和实例合成读写客机内存，必须停在这一条走 onGpu；不能进批量绘制队列。 */
        const opCode = readRegister(operation);
        if (opCode >= 44n && opCode <= 49n) {
          return null;
        }
        /* 字体面要回编号，并且要先把内存里的字节读走。不能和矩形一起丢掉结果�?*/
        if (opCode === 40n || opCode === 41n || opCode === 42n) {
          return null;
        }
        /* 39 是换帧/进入 auto：批次不把 followArm 送回页面，而且调用方要看到真实返回值。 */
        if (opCode === 39n) {
          return null;
        }
        return {
          gpuOp: "accel",
          operation: Number(opCode),
          a: readRegister(a),
          b: readRegister(b),
          c: readRegister(c),
          d: readRegister(d),
        };
      }

      /**
       * 界面临时槽的 load.64 / store.64 在核心里完成�?       * 不是这个范围，或不是 64 位整字，就返�?false，仍交给内存�?       */
      type ScratchPlan =
        | { readonly kind: "leave" }
        | { readonly kind: "fault" }
        | { readonly kind: "load"; readonly register: number; readonly index: number }
        | { readonly kind: "store"; readonly register: number; readonly index: number };

      /** 界面临时槽能不能就地做完。只读，供出核心批在往前看时使用�?*/
      function scratchPlan(step: Record<string, unknown>): ScratchPlan {
        const op = step["Op"];
        if (op !== "load" && op !== "store") {
          return { kind: "leave" };
        }
        const opcode = step["Opcode"];
        if (op === "load" && opcode !== Load64) {
          return { kind: "leave" };
        }
        if (op === "store" && opcode !== Store64) {
          return { kind: "leave" };
        }
        const address = step["Address"];
        if (typeof address !== "bigint" || address < ScratchBase || address >= ScratchLimit) {
          return { kind: "leave" };
        }
        if (outsideBound(address, 64n)) {
          return { kind: "leave" };
        }
        if ((address - ScratchBase) % 64n !== 0n) {
          return { kind: "leave" };
        }
        const index = Number((address - ScratchBase) / 64n);
        const register = registerIndex(step["Register"]);
        if (!Number.isInteger(index) || index < 0 || index >= scratchWords.length || register === null) {
          return { kind: "fault" };
        }
        if (op === "load") {
          return { kind: "load", register, index };
        }
        return { kind: "store", register, index };
      }

      function absorbScratch(step: Record<string, unknown>): boolean {
        const plan = scratchPlan(step);
        if (plan.kind === "leave") {
          return false;
        }
        if (plan.kind === "fault") {
          quietFault = `${corePrefix} frame scratch is incomplete`;
          return true;
        }
        if (plan.kind === "load") {
          registers[plan.register] = scratchWords[plan.index] ?? 0n;
          return true;
        }
        scratchWords[plan.index] = readRegister(plan.register);
        return true;
      }

      /** 操作码对应的八位组个数。位访问和认不出的操作码返回 0，仍交给内存�?*/
      function linearWidth(opcode: number): number {
        if (opcode === 3 || opcode === 4) {
          return 1;
        }
        if (opcode === 5 || opcode === 6) {
          return 2;
        }
        if (opcode === 7 || opcode === 8 || opcode === 11 || opcode === 12) {
          return 4;
        }
        if (opcode === 9 || opcode === 10 || opcode === 13 || opcode === 14) {
          return 8;
        }
        return 0;
      }

      function linearStore(opcode: number): boolean {
        return opcode === 4 || opcode === 6 || opcode === 8 || opcode === 10 || opcode === 12 || opcode === 14;
      }

      /**
       * 线性缓存能不能就地做完。只读，不改缓存�?       * drop 是写入放不进位宽：真正执行时会先丢掉这几个字节，再改走内存�?       */
      type LinearPlan =
        | { readonly kind: "leave" }
        | { readonly kind: "fault"; readonly message: string }
        | { readonly kind: "drop"; readonly base: bigint; readonly width: number }
        | { readonly kind: "store"; readonly register: number; readonly base: bigint; readonly width: number; readonly value: bigint }
        | { readonly kind: "load"; readonly register: number; readonly base: bigint; readonly width: number };

      function classifyLinear(step: Record<string, unknown>): LinearPlan {
        const op = step["Op"];
        if (op !== "load" && op !== "store" && op !== "ldi" && op !== "sti") {
          return { kind: "leave" };
        }
        const opcode = step["Opcode"];
        if (typeof opcode !== "number") {
          return { kind: "leave" };
        }
        const width = linearWidth(opcode);
        if (width === 0) {
          return { kind: "leave" };
        }
        let address: bigint;
        if (op === "load" || op === "store") {
          const direct = step["Address"];
          if (typeof direct !== "bigint") {
            return { kind: "leave" };
          }
          address = direct;
        } else {
          const pointer = registerIndex(step["Address"]);
          if (pointer === null) {
            return { kind: "fault", message: `${corePrefix} indirect address register is outside 0 to 7` };
          }
          address = readRegister(pointer);
        }
        if (address < 0n || address % 8n !== 0n || isFrameWord(address)) {
          return { kind: "leave" };
        }
        const bitWidth = BigInt(width * 8);
        /* 键盘环由这一核心写、监督核读。突发里先留在本核心，结束时一次送出�?           其它共享标志仍当时就走内存，模式字和停笔不能等�?*/
        const ringOnly = address >= SharedKeyRing && address + bitWidth <= SharedKeyRingEnd;
        if (!ringOnly && touchesSharedFirmware(address, bitWidth)) {
          return { kind: "leave" };
        }
        if (outsideBound(address, BigInt(width * 8))) {
          return { kind: "leave" };
        }
        /* 全局池任务的调用窗口直接走主板：监督核不在同一核心�?           窗口里的 fd、计数、路径不能留在子任务私有缓存里等 svc 再交�?*/
        const inLow = address >= KeptLow && address < KeptLowEnd;
        const inStack = address >= KeptStack && address < KeptStackEnd;
        const inHeap = address >= KeptHeap && address < KeptHeapEnd;
        const inSp = address >= KeptSp && address < KeptSpEnd;
        const inHeapPtr = address >= KeptHeapPtr && address < KeptHeapPtrEnd;
        const inStatic = address >= KeptStatic && address < KeptStaticEnd;
        const inTable = address >= KeptTable && address < KeptTableEnd;
        const inMeta = address >= KeptMeta && address < KeptMetaEnd;
        const inNas = address >= KeptNas && address < KeptNasEnd;
        const inGrid = KeptGrid !== 0n && address >= KeptGrid && address < KeptGridEnd;
        const last = address + BigInt((width - 1) * 8);
        /* 直连共享页生效时，界内普通字节已由 directGuest 路径直接读写。走到这里又说
           明页还没落池、或访问跨页/跨字：这些必须交给主板路径，不能再塞进本核心缓存，
           否则页面稍后落池后直连读会绕过缓存里的旧值。只有 kSp 和 flat 单元仍留在
           本核心（directGuest 明确排除这两段）。 */
        if (guestCore && directGuestBoundActive) {
          const inSpCell = inSp && last < KeptSpEnd;
          const flatCellStart = boundLength === flatWindowBits ? boundOrigin + 4096n : null;
          const inFlatCell = flatCellStart !== null
            && address >= flatCellStart && last < flatCellStart + 64n;
          if (!inSpCell && !inFlatCell && !ringOnly) {
            return { kind: "leave" };
          }
        }
        if (inLow && last >= KeptLowEnd) {
          return { kind: "leave" };
        }
        if (inStack && last >= KeptStackEnd) {
          return { kind: "leave" };
        }
        if (inHeap && last >= KeptHeapEnd) {
          return { kind: "leave" };
        }
        if (inSp && last >= KeptSpEnd) {
          return { kind: "leave" };
        }
        if (inHeapPtr && last >= KeptHeapPtrEnd) {
          return { kind: "leave" };
        }
        if (inStatic && last >= KeptStaticEnd) {
          return { kind: "leave" };
        }
        if (inTable && last >= KeptTableEnd) {
          return { kind: "leave" };
        }
        if (inMeta && last >= KeptMetaEnd) {
          return { kind: "leave" };
        }
        if (inNas && last >= KeptNasEnd) {
          return { kind: "leave" };
        }
        if (inGrid && last >= KeptGridEnd) {
          return { kind: "leave" };
        }
        if (!inLow && !inStack && !inHeap && !inSp && !inHeapPtr && !inStatic && !inTable && !inMeta && !inNas && !inGrid) {
          /* 客程序的栈和读写区不都落在编译器那几段里。界内的读写先留在这一次执行的缓存�?             调用窗口里的个数和要写出去的字节也留在这里。系统调用前 publishDirty 一次交上主板�?             监督核取出时读到的是已经交出去的字节，个数不会停�?0�?*/
          const lastBit = last + 8n;
          const guestSpan = guestCore
            && boundLength >= 0n
            && address >= boundOrigin
            && lastBit <= boundOrigin + boundLength;
          if (!guestSpan) {
            return { kind: "leave" };
          }
          /* 调用窗口里的写入先留在本核心。系统调用前 publishDirty 一次交上主板�?             逐字节送出会让一条写名字的命令做几百次往返。监督核取走调用时，字节已经在主板上�?*/
        }
        if (address < ScratchLimit && last >= ScratchBase) {
          return { kind: "leave" };
        }
        const register = registerIndex(step["Register"]);
        if (register === null) {
          return { kind: "fault", message: `${corePrefix} memory data register is outside 0 to 7` };
        }
        const base = address / 8n;
        const bits = BigInt(width * 8);
        const modulus = 1n << bits;
        if (linearStore(opcode)) {
          const value = readRegister(register);
          const min = width === 1 ? 0n : -(modulus >> 1n);
          const max = width === 1 ? modulus - 1n : (modulus >> 1n) - 1n;
          if (value < min || value > max) {
            return { kind: "drop", base, width };
          }
          return { kind: "store", register, base, width, value };
        }
        /* 窗口任务�?kSp 单元（窗口起�?+ 0x1000）必须由解释器吸收：
           批量读只看主板内存，而入�?stub 的写入可能还在私有窗口里�?           恢复点又可能正好落在入口函数�?load 上�?*/
        const flatCell = boundLength === BigInt(Machine.WindowBits) ? boundOrigin + 4096n : null;
        const spLoad = flatCell !== null && address === flatCell && width === 8;
        for (let index = 0; index < width; index += 1) {
          const key = base + BigInt(index);
          if (!keptOctets.has(key) && !hasRead(key) && !spLoad) {
            return { kind: "leave" };
          }
        }
        return { kind: "load", register, base, width };
      }

      /**
       * 读这一核心写过的对齐字节。八个位里只要有一个没写过，就返回 false，整次改走内存�?       * 帧指针和界面临时槽另有记录，这里不碰�?       */
      function absorbLinear(step: Record<string, unknown>): boolean {
        clearSpanFast();
        /* 慢路径要看见这一拍已经写进字表的字节，并且不能再命中旧字。 */
        if (wordHot.size > 0) {
          flushHot();
          dropHot();
        }
        const plan = classifyLinear(step);
        if (plan.kind === "leave") {
          return false;
        }
        if (plan.kind === "fault") {
          quietFault = plan.message;
          return true;
        }
        if (plan.kind === "drop") {
          for (let index = 0; index < plan.width; index += 1) {
            const key = plan.base + BigInt(index);
            keptOctets.delete(key);
            dirtyOctets.delete(key);
            readCache.delete(key);
            readBlockIndex.delete(readBlockKey(key));
          }
          return false;
        }
        const bits = BigInt(plan.width * 8);
        const modulus = 1n << bits;
        if (plan.kind === "store") {
          let rest = plan.value < 0n ? plan.value + modulus : plan.value;
          const outside = regionEnd(plan.base * 8n) === null;
          const ringBit = plan.base * 8n;
          const ringStore = ringBit >= SharedKeyRing && ringBit + BigInt(plan.width * 8) <= SharedKeyRingEnd;
          /* 旧布局�?kSp 单元同时写进脏表：私有缓存被清掉后，内存里仍有有效栈顶�?*/
          const spStore = ringBit >= KeptSp && ringBit + BigInt(plan.width * 8) <= KeptSpEnd;
          for (let index = 0; index < plan.width; index += 1) {
            const key = plan.base + BigInt(index);
            keptOctets.set(key, Number(rest & 0xffn));
            overlayBlocks.add(readBlockKey(key));
            if (ringStore) {
              keyRingDirty.add(key);
            } else if (outside || spStore) {
              dirtyOctets.add(key);
            } else {
              dirtyOctets.delete(key);
            }
            readCache.delete(key);
            rest >>= 8n;
          }
          /* 6528 的次数是发布点。槽里的两个字已经先写进脏表，这里一次送出�?*/
          const countKey = SharedKeyRing / 8n;
          if (spStore) {
            const spBase = KeptSp / 8n;
            let spWord = 0n;
            let spPresent = true;
            for (let index = 0; index < 8; index += 1) {
              const key = spBase + BigInt(index);
              if (!keptOctets.has(key)) {
                spPresent = false;
                break;
              }
              spWord |= BigInt(keptOctets.get(key) ?? 0) << BigInt(index * 8);
            }
            if (!spPresent || spWord === 0n) {
              traceInstant(TraceOp.HostEvent, TraceLayer.Host, selfOrdinal, 225, spWord === 0n ? 1 : 2);
            }
            const savedSp = readKeptSp();
            if (savedSp !== null) {
              lastSpBytes = savedSp.slice();
            }
          }
          if (ringStore && plan.base >= countKey && plan.base < countKey + 8n) {
            publishKeyRingEager();
          }
          return true;
        }
        let loaded = 0n;
        for (let index = plan.width - 1; index >= 0; index -= 1) {
          const key = plan.base + BigInt(index);
          const direct = directRamOctet(key);
          const octet = direct ?? (keptOctets.has(key) ? keptOctets.get(key) : recallRead(key));
          loaded = (loaded << 8n) | BigInt(octet ?? 0);
        }
        /* 窗口任务�?kSp 读到 0：用窗口里的 kStack 顶（起点 + 0x2000）补回�?           入口 stub �?store 可能在上下文恢复时被清掉，内存仍�?0�?*/
        const flatCell = boundLength === BigInt(Machine.WindowBits) ? boundOrigin + 4096n : null;
        if (flatCell !== null && plan.width === 8
          && plan.base === flatCell / 8n && loaded === 0n) {
          const top = flatCell + 4096n;
          let rest = top;
          for (let index = 0; index < 8; index += 1) {
            const key = plan.base + BigInt(index);
            keptOctets.set(key, Number(rest & 0xffn));
            overlayBlocks.add(readBlockKey(key));
            readCache.delete(key);
            readBlockIndex.delete(readBlockKey(key));
            rest >>= 8n;
          }
          loaded = top;
        }
        if (plan.width > 1) {
          const sign = modulus >> 1n;
          if (loaded >= sign) {
            loaded -= modulus;
          }
        }
        registers[plan.register] = loaded;
        return true;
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

      /**
       * 这条查询的结果已经在核心里时，直接写入寄存器并继续往下执行�?       * 没有记录就返�?false，仍停下来去问主板�?       */
      type QueryPlan =
        | { readonly kind: "leave" }
        | { readonly kind: "fault"; readonly message: string }
        | { readonly kind: "hit"; readonly register: number; readonly value: bigint };

      /**
       * 客程序可以读的查询。
       * 座位 1 仍按本核限制。其余座位只放行已经写在指标页上的字段。
       */
      function guestQueryAllowed(seat: number, field: number, index: number): boolean {
        if (seat === 0) {
          return (field === 0 || field === 1 || field === 2) && index >= 0 && index < 64;
        }
        if (seat === 2) {
          return field >= 0 && field <= 6 && index >= 0 && index < 64;
        }
        if (seat === 3) {
          return field >= 0 && field <= 7 && index >= 0 && index < 64;
        }
        if (seat === 4) {
          return field >= 0 && field <= 3 && index === 0;
        }
        if (seat === 5) {
          if (field === 0) {
            return index >= 0 && index < 4;
          }
          return field >= 1 && field <= 3 && index >= 0 && index < 256;
        }
        if (seat !== 1) {
          return false;
        }
        if (field === 20 && index === 0) {
          return true;
        }
        if (field < 0 || field > 12) {
          return false;
        }
        return field < 5 || index === selfOrdinal;
      }

      /** 查询缓存命中或命令本身不完整。未命中返回 leave，出核心批可以把它送去主板。 */
      function queryPlan(step: Record<string, unknown>): QueryPlan {
        if (step["Op"] !== "query") {
          return { kind: "leave" };
        }
        const destination = registerIndex(step["Register"]);
        const seatRegister = registerIndex(step["Seat"]);
        const fieldRegister = registerIndex(step["Field"]);
        const indexRegister = registerIndex(step["Index"]);
        if (destination === null || seatRegister === null || fieldRegister === null || indexRegister === null) {
          return { kind: "fault", message: `${corePrefix} query command is incomplete` };
        }
        const seat = readNumber(seatRegister);
        const field = readNumber(fieldRegister);
        const index = readNumber(indexRegister);
        if (seat === null || field === null || index === null) {
          return { kind: "fault", message: `${corePrefix} query command integer is out of range` };
        }
        if (guestCore && !guestQueryAllowed(seat, field, index)) {
          return { kind: "fault", message: "[ZerOS.Hardware.Cpu.CpuRuntime] privileged instruction" };
        }
        /* 本核的窗口字段直接读实时 bound。指标页是异步发布的：刚 install/bound
           完就读页，可能拿到上一个任务的窗口（甚�?0），驱动�?home 记成 0�?           导出/scratch 就会写到低地址�?*/
        if (seat === 1 && field >= 8 && field <= 12) {
          if (index === selfOrdinal && (field === 8 || field === 9)) {
            const live = field === 8
              ? boundOrigin
              : (boundLength < 0n ? BigInt(ConfigRoot.Hardware.Cpu.Config.LineBits) : boundLength);
            /* bound 0 表示核已释放或还没定界，不能当成 home；交给 CPU 线程回答。 */
            if (live !== 0n) {
              return { kind: "hit", register: destination, value: live };
            }
          }
          /* 别的核的实时记录不在这条线程上；交回 CPU 线程由 queryCpu 回答。
             指标页是异步发布的，刚 install/bound 完就读页会拿到旧窗口甚至 0。 */
          return { kind: "leave" };
        }
        const published = readMetric(seat, field, index);
        if (published.kind === "missing") {
          if (published.reason === "port") {
            return { kind: "fault", message: "[ZerOS.Hardware.Motherboard.ExpansionPort] expansion port is outside 0 to 3" };
          }
          if (published.reason === "core-unmounted") {
            return { kind: "fault", message: "[ZerOS.Hardware.Cpu.CpuRuntime] core is not mounted" };
          }
          return { kind: "fault", message: "[ZerOS.Hardware.Cpu.CpuRuntime] core ordinal is outside the declared range" };
        }
        if (published.kind === "value") {
          return { kind: "hit", register: destination, value: published.value };
        }
        /* 客核问别的座位时，页上没有的格子记 0。送到主板会等这颗核自己回答。 */
        if (guestCore && seat !== 1) {
          return { kind: "hit", register: destination, value: 0n };
        }
        const hit = queryCache.get(queryKey(seat, field, index));
        if (hit === undefined) {
          return { kind: "leave" };
        }
        return { kind: "hit", register: destination, value: hit };
      }

      function absorbQuery(step: Record<string, unknown>): boolean {
        const plan = queryPlan(step);
        if (plan.kind === "leave") {
          return false;
        }
        if (plan.kind === "fault") {
          quietFault = plan.message;
          return true;
        }
        registers[plan.register] = plan.value;
        return true;
      }

      function readStepNumber(step: Record<string, unknown>, key: string): number | null {
        const register = registerIndex(step[key]);
        if (register === null) {
          quietFault = `${corePrefix} GPU command register is outside 0 to 7`;
          return null;
        }
        const value = readNumber(register);
        if (value === null) {
          quietFault = `${corePrefix} GPU command integer is out of range`;
          return null;
        }
        return value;
      }

      /** 按这条指令当时的寄存器，抄出一条已经填好整数的显卡命令。失败时留下 quietFault�?*/
      function captureQueuedGpu(step: Record<string, unknown>, op: string): Record<string, unknown> | null {
        const gpuOp = op.slice(4);
        const payload: Record<string, unknown> = { gpuOp };
        const fields: Record<string, readonly string[]> = {
          align: ["Node", "AlignX", "AlignY"],
          paint: ["Node", "Foreground", "Background"],
          glyph: ["Node", "Code"],
          drop: ["Node"],
          clear: ["Register"],
          plot: ["X", "Y", "Pixel"],
          character: ["X", "Y", "Code", "Foreground", "Background"],
          hertz: ["Hertz"],
          store: ["Address", "Value"],
        };
        const names = fields[gpuOp];
        if (names === undefined) {
          return payload;
        }
        const wire: Record<string, string> = {
          Node: "node",
          AlignX: "alignX",
          AlignY: "alignY",
          Foreground: "foreground",
          Background: "background",
          Code: "code",
          Register: "pixel",
          X: "x",
          Y: "y",
          Pixel: "pixel",
          Hertz: "hertz",
          Address: "address",
          Value: "value",
        };
        for (const name of names) {
          const value = readStepNumber(step, name);
          if (value === null) {
            return null;
          }
          const wireName = wire[name];
          if (wireName === undefined) {
            quietFault = `${corePrefix} GPU command was not recognized`;
            return null;
          }
          payload[wireName] = value;
        }
        return payload;
      }

      function isMemoryOp(op: string): boolean {
        return op === "load" || op === "store" || op === "ldi" || op === "sti";
      }

      /**
       * 帧指针这一字的 load.64 / store.64�?       * 读要�?frameWord 里已经有值。写只要数据�?64 位无符号，就直接记下，不再送内存�?       * 负数或超�?2^64�? 的写仍交给内存，失败句子和原来的单条 Store 一样�?       * 划在界外的也不碰，让原来的越界检查生效�?       */
      type FramePlan =
        | { readonly kind: "leave" }
        | { readonly kind: "fault" }
        | { readonly kind: "load"; readonly register: number }
        | { readonly kind: "store"; readonly value: bigint };

      function framePlan(step: Record<string, unknown>): FramePlan {
        const op = step["Op"];
        const writing = op === "store";
        if (op !== "load" && !writing) {
          return { kind: "leave" };
        }
        const at = step["Address"];
        if (typeof at !== "bigint" || !isFrameWord(at)) {
          return { kind: "leave" };
        }
        const opcode = step["Opcode"];
        if (writing) {
          if (opcode !== Store64) {
            return { kind: "leave" };
          }
        } else if (opcode !== Load64 || frameWord === null) {
          return { kind: "leave" };
        }
        if (outsideBound(at, 64n)) {
          return { kind: "leave" };
        }
        const register = registerIndex(step["Register"]);
        if (register === null) {
          return { kind: "fault" };
        }
        if (!writing) {
          return { kind: "load", register };
        }
        const value = readRegister(register);
        if (value < 0n || value > 0xffffffffffffffffn) {
          return { kind: "leave" };
        }
        return { kind: "store", value };
      }

      function absorbFrameLoad(step: Record<string, unknown>): boolean {
        const plan = framePlan(step);
        if (plan.kind === "leave") {
          return false;
        }
        if (plan.kind === "fault") {
          const writing = step["Op"] === "store";
          quietFault = `${corePrefix} ${writing ? "store" : "load"} command is incomplete`;
          return true;
        }
        if (plan.kind === "store") {
          frameWord = plan.value;
          return true;
        }
        const word = frameWord;
        if (word === null) {
          return false;
        }
        registers[plan.register] = word;
        return true;
      }

      /**
       * 后面这条会不会被核心吸收�?       * take 要先做完才能碰下一条。drop 会改缓存，也不能提前送进同一条主板消息�?       * leave 才是可以和前面的出核心访问排在一起的�?       * 监督核不�?bound 限制。帧字已经在手里时，即使划界把它划在外面，单条路径仍用帧字�?       */
      function predictAbsorb(step: Record<string, unknown>, checkBound: boolean): "take" | "drop" | "leave" {
        const predicted = step["Address"];
        if (!checkBound && step["Op"] === "load" && step["Opcode"] === Load64 && typeof predicted === "bigint" && isFrameWord(predicted) && frameWord !== null) {
          return "take";
        }
        if (framePlan(step).kind !== "leave" || scratchPlan(step).kind !== "leave") {
          return "take";
        }
        const linear = classifyLinear(step);
        if (linear.kind === "drop") {
          return "drop";
        }
        if (linear.kind !== "leave") {
          return "take";
        }
        if (queryPlan(step).kind !== "leave") {
          return "take";
        }
        return "leave";
      }

      /** 监督核的帧读取。bound 划在外面时吸收路径会放过，单�?Load 仍用帧字�?*/
      function takeSupervisorFrame(step: Record<string, unknown>): boolean {
        const supervisorAt = step["Address"];
        if (step["Op"] !== "load" || step["Opcode"] !== Load64 || typeof supervisorAt !== "bigint" || !isFrameWord(supervisorAt) || frameWord === null) {
          return false;
        }
        const register = registerIndex(step["Register"]);
        if (register === null) {
          quietFault = `${corePrefix} load command is incomplete`;
          return true;
        }
        registers[register] = frameWord;
        return true;
      }

      let boundOrigin = 0n;
      let boundLength = -1n;
      let burstLimit = 100000;
      /** Direct shared-page access state for the guest bound window. */
      interface DirectGuestPage {
        readonly page: Uint8Array;
        readonly view: DataView;
      }
      let directGuestPageTable: (DirectGuestPage | null)[] | null = null;
      const directGuestPages = new Map<number, DirectGuestPage>();
      let directGuestBoundActive = false;
      let directGuestBitStart = 0;
      let directGuestBitEnd = 0;
      let directGuestStartPage = 0;
      let directGuestStartPageOffset = 0;
      let directGuestLastPageRel = -1;
      let directGuestLastPage: DirectGuestPage | null = null;
      let directGuestFrameBit = -1;
      let directGuestScratchStart = 0;
      let directGuestScratchEnd = 0;
      let directGuestSpStart = 0;
      let directGuestSpEnd = 0;
      let directGuestFlatCell = -1;

      function directGuestPageAt(relPage: number): DirectGuestPage | null {
        const table = directGuestPageTable;
        if (table !== null && relPage >= 0 && relPage < table.length) {
          const known = table[relPage];
          if (known !== undefined && known !== null) {
            return known;
          }
          const other = directGuestPages.get(relPage);
          if (other !== undefined) {
            table[relPage] = other;
            return other;
          }
          const page = RamPagePoolRoot.Hardware.Memory.ramPageViewNumber((directGuestStartPage + relPage) * 4096);
          if (page === null) {
            return null;
          }
          const entry: DirectGuestPage = {
            page,
            view: new DataView(page.buffer, page.byteOffset, page.byteLength),
          };
          table[relPage] = entry;
          return entry;
        }
        const cached = directGuestPages.get(relPage);
        if (cached !== undefined) {
          return cached;
        }
        const page = RamPagePoolRoot.Hardware.Memory.ramPageViewNumber((directGuestStartPage + relPage) * 4096);
        if (page === null) {
          return null;
        }
        const entry: DirectGuestPage = {
          page,
          view: new DataView(page.buffer, page.byteOffset, page.byteLength),
        };
        if (directGuestPages.size < 2048) {
          directGuestPages.set(relPage, entry);
        }
        return entry;
      }

      function clearDirectGuestPages(): void {
        directGuestPageTable = null;
        directGuestPages.clear();
        directGuestLastPageRel = -1;
        directGuestLastPage = null;
        directGuestBoundActive = false;
      }

      function refreshDirectGuestBound(): void {
        directGuestBoundActive = false;
        directGuestLastPageRel = -1;
        directGuestLastPage = null;
        if (!guestCore || boundOrigin <= 1048576n || boundLength <= 0n) {
          return;
        }
        if ((boundOrigin & 7n) !== 0n || (boundLength & 7n) !== 0n) {
          return;
        }
        const start = Number(boundOrigin);
        const length = Number(boundLength);
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length)) {
          return;
        }
        const end = start + length;
        if (!Number.isSafeInteger(end)) {
          return;
        }
        directGuestBitStart = start;
        directGuestBitEnd = end;
        const byteBase = start / 8;
        const byteLength = length / 8;
        const startPage = Math.floor(byteBase / 4096);
        const startOffset = byteBase - startPage * 4096;
        const pageCount = Math.ceil((startOffset + byteLength) / 4096);
        if (pageCount > 65536) {
          return;
        }
        directGuestStartPage = startPage;
        directGuestStartPageOffset = startOffset;
        directGuestPages.clear();
        directGuestPageTable = new Array<DirectGuestPage | null>(pageCount).fill(null);
        directGuestFrameBit = FrameAddress >= 0n && FrameAddress <= maxSafeBig ? Number(FrameAddress) : -1;
        if (ScratchBase >= 0n && ScratchLimit >= ScratchBase && ScratchLimit <= maxSafeBig) {
          directGuestScratchStart = Number(ScratchBase);
          directGuestScratchEnd = Number(ScratchLimit);
        } else {
          directGuestScratchStart = 0;
          directGuestScratchEnd = 0;
        }
        if (KeptSp >= 0n && KeptSpEnd >= KeptSp && KeptSpEnd <= maxSafeBig) {
          directGuestSpStart = Number(KeptSp);
          directGuestSpEnd = Number(KeptSpEnd);
        } else {
          directGuestSpStart = 0;
          directGuestSpEnd = 0;
        }
        directGuestFlatCell = boundLength === flatWindowBits ? start + 4096 : -1;
        directGuestBoundActive = true;
      }

      function directGuestAccessNum(bitAddress: number, width: number): { readonly page: DirectGuestPage; readonly offset: number } | null {
        if (!directGuestBoundActive) {
          return null;
        }
        if (bitAddress < directGuestBitStart || bitAddress >= directGuestBitEnd) {
          return null;
        }
        const delta = bitAddress - directGuestBitStart;
        if (delta % 8 !== 0) {
          return null;
        }
        const bits = width * 8;
        if (bitAddress + bits > directGuestBitEnd) {
          return null;
        }
        if (directGuestFrameBit >= 0 && bitAddress < directGuestFrameBit + 64 && bitAddress + bits > directGuestFrameBit) {
          return null;
        }
        if (directGuestScratchEnd > directGuestScratchStart
          && bitAddress < directGuestScratchEnd && bitAddress + bits > directGuestScratchStart) {
          return null;
        }
        if (directGuestSpEnd > directGuestSpStart
          && bitAddress < directGuestSpEnd && bitAddress + bits > directGuestSpStart) {
          return null;
        }
        if (directGuestFlatCell >= 0 && bitAddress < directGuestFlatCell + 64 && bitAddress + bits > directGuestFlatCell) {
          return null;
        }
        const inPage = directGuestStartPageOffset + delta / 8;
        const relPage = Math.floor(inPage / 4096);
        const offset = inPage - relPage * 4096;
        if (offset + width > 4096) {
          return null;
        }
        let page = directGuestLastPage;
        if (relPage !== directGuestLastPageRel || page === null) {
          page = directGuestPageAt(relPage);
          if (page === null) {
            return null;
          }
          directGuestLastPageRel = relPage;
          directGuestLastPage = page;
        }
        return { page, offset };
      }

      function directGuestAccess(address: bigint, width: number): { readonly page: DirectGuestPage; readonly offset: number } | null {
        if (!directGuestBoundActive) {
          return null;
        }
        return directGuestAccessNum(Number(address), width);
      }

      function directGuestSpanBoundsOk(bitStart: number, bytes: number): boolean {
        if (!directGuestBoundActive) return false;
        if (!Number.isSafeInteger(bitStart) || !Number.isSafeInteger(bytes) || bytes < 1) return false;
        if ((bitStart - directGuestBitStart) % 8 !== 0) return false;
        const bits = bytes * 8;
        if (bitStart < directGuestBitStart || bitStart + bits > directGuestBitEnd) return false;
        if (directGuestFrameBit >= 0 && bitStart < directGuestFrameBit + 64 && bitStart + bits > directGuestFrameBit) return false;
        if (directGuestScratchEnd > directGuestScratchStart
          && bitStart < directGuestScratchEnd && bitStart + bits > directGuestScratchStart) return false;
        if (directGuestSpEnd > directGuestSpStart
          && bitStart < directGuestSpEnd && bitStart + bits > directGuestSpStart) return false;
        if (directGuestFlatCell >= 0 && bitStart < directGuestFlatCell + 64 && bitStart + bits > directGuestFlatCell) return false;
        return true;
      }

      function directGuestSpanReady(bitStart: number, bytes: number): boolean {
        if (!directGuestSpanBoundsOk(bitStart, bytes)) return false;
        const inPage = directGuestStartPageOffset + ((bitStart - directGuestBitStart) >> 3);
        const firstRel = Math.floor(inPage / 4096);
        const lastRel = Math.floor((inPage + bytes - 1) / 4096);
        for (let rel = firstRel; rel <= lastRel; rel += 1) {
          if (directGuestPageAt(rel) === null) return false;
        }
        return true;
      }

      function directGuestPageLoc(bitStart: number): number {
        return directGuestStartPageOffset + ((bitStart - directGuestBitStart) >> 3);
      }

      function directGuestReadAt(access: { readonly page: DirectGuestPage; readonly offset: number }, width: number): bigint {
        const view = access.page.view;
        const offset = access.offset;
        if (width === 1) return BigInt(view.getUint8(offset));
        if (width === 2) return BigInt(view.getInt16(offset, true));
        if (width === 4) return BigInt(view.getInt32(offset, true));
        if (width === 8) return view.getBigInt64(offset, true);
        let raw = 0n;
        for (let index = width - 1; index >= 0; index -= 1) {
          raw = (raw << 8n) | BigInt(view.getUint8(offset + index));
        }
        return BigInt.asIntN(width * 8, raw);
      }

      function directGuestWriteAt(access: { readonly page: DirectGuestPage; readonly offset: number }, width: number, value: bigint): boolean {
        const view = access.page.view;
        const offset = access.offset;
        if (width === 1) {
          if (value < 0n || value > 255n) return false;
          view.setUint8(offset, Number(value));
          return true;
        }
        if (width === 2) {
          if (value < -32768n || value > 32767n) return false;
          view.setInt16(offset, Number(value), true);
          return true;
        }
        if (width === 4) {
          if (value < -2147483648n || value > 2147483647n) return false;
          view.setInt32(offset, Number(value), true);
          return true;
        }
        if (width === 8) {
          if (value < hotMin || value > hotMax) return false;
          view.setBigInt64(offset, value, true);
          return true;
        }
        return false;
      }

      function directGuestLoad(address: bigint, width: number): bigint | null {
        const access = directGuestAccess(address, width);
        if (access === null) return null;
        return directGuestReadAt(access, width);
      }

      function directGuestStore(address: bigint, width: number, value: bigint): boolean {
        const access = directGuestAccess(address, width);
        if (access === null) return false;
        return directGuestWriteAt(access, width, value);
      }


      function directGuestReadSpan(bitStart: number, bytes: number): Uint8Array | null {
        if (!directGuestSpanReady(bitStart, bytes)) return null;
        const byteAddress = directGuestStartPage * 4096 + directGuestStartPageOffset + (bitStart - directGuestBitStart) / 8;
        const span = RamPagePoolRoot.Hardware.Memory.ramSpanBytes(BigInt(byteAddress), bytes);
        if (span !== null) {
          return span;
        }
        const out = new Uint8Array(bytes);
        let loc = directGuestPageLoc(bitStart);
        let done = 0;
        while (done < bytes) {
          const rel = Math.floor(loc / 4096);
          const page = directGuestPageAt(rel);
          if (page === null) return null;
          const off = loc - rel * 4096;
          let take = 4096 - off;
          if (take > bytes - done) take = bytes - done;
          out.set(page.page.subarray(off, off + take), done);
          done += take;
          loc += take;
        }
        return out;
      }

      function directGuestWriteSpan(bitStart: number, bytes: Uint8Array): boolean {
        if (bytes.length < 1 || !directGuestSpanReady(bitStart, bytes.length)) return false;
        let loc = directGuestPageLoc(bitStart);
        let done = 0;
        while (done < bytes.length) {
          const rel = Math.floor(loc / 4096);
          const page = directGuestPageAt(rel);
          if (page === null) return false;
          const off = loc - rel * 4096;
          let take = 4096 - off;
          if (take > bytes.length - done) take = bytes.length - done;
          page.page.set(bytes.subarray(done, done + take), off);
          done += take;
          loc += take;
        }
        return true;
      }

      function guestSigned64(raw: bigint): bigint {
        const bits = raw & 0xffffffffffffffffn;
        return bits >= 0x8000000000000000n ? bits - 0x10000000000000000n : bits;
      }

      function absorbDirectGuestMemory(step: Record<string, unknown>): boolean {
        if (!directGuestBoundActive) return false;
        const op = step["Op"];
        if (op !== "load" && op !== "store" && op !== "ldi" && op !== "sti") return false;
        const opcode = step["Opcode"];
        if (typeof opcode !== "number") return false;
        const width = linearWidth(opcode);
        if (width === 0) return false;
        const reg = registerIndex(step["Register"]);
        if (reg === null) return false;
        let address: bigint;
        if (op === "load" || op === "store") {
          const direct = step["Address"];
          if (typeof direct !== "bigint") return false;
          address = direct;
        } else {
          const pointer = registerIndex(step["Address"]);
          if (pointer === null) return false;
          address = readRegister(pointer);
        }
        if (linearStore(opcode)) {
          const value = readRegister(reg);
          if (!directGuestStore(address, width, value)) return false;
          return true;
        }
        const loaded = directGuestLoad(address, width);
        if (loaded === null) return false;
        registers[reg] = loaded;
        return true;
      }
      /** 这颗核心已被监督核划成客核心。显卡队列不得在交回宿主之前送出�?*/
      let guestCore = false;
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

      /** 一个访存批次完成时只累加，不逐批打点�?*/
      function finishAccessBatchTrace(): void {
        if (accessBatchStart === 0) {
          return;
        }
        const duration = Math.max(0, Math.floor((performance.now() - accessBatchStart) * 1000));
        accessCount += 1;
        accessTotal += duration;
        if (duration > accessMax) {
          accessMax = duration;
        }
        accessBatchStart = 0;
      }

      /** 一段出核访问结束时累加到全局计数，不写记录环�?*/
      function emitAccessTrace(): void {
        if (accessCount === 0) {
          return;
        }
        traceMem(selfOrdinal, accessCount, accessTotal, accessMax);
        accessCount = 0;
        accessTotal = 0;
        accessMax = 0;
        accessBatchStart = 0;
      }

      function outsideBound(address: bigint, bits: bigint): boolean {
        if (boundLength < 0n) {
          return false;
        }
        if (address < boundOrigin) {
          return true;
        }
        return address + bits > boundOrigin + boundLength;
      }

      /*
       * 同一种本地整数运算的直循环�?       *
       * applyPacked 每条都要调用一次，并顺着 place、add、eq……判断下去�?       * 一段里操作码不变时，这些判断的答案从头到尾一样。这里先把连续的同一种�?       * 下标都在 0 �?7 的指令划成一段，再进只含这一种运算的循环�?       * 循环体内不调用函数。若改成每条调用一个运算回调，又会回到逐条调用那条慢路上�?       *
       * 下标不合法的那一条留在段外，仍由 applyPacked 报原来的失败句子�?       * 除零、无符号操作数不合法、移位超�?0 �?63，停在当前编号：不写目的寄存器，
       * 编号更大的指令也不会被这个循环做掉�?       * place、浮点、跳转和调用不进这里。跳转越界仍�?applyPacked 的失败�?       * 寄存器保�?bigint。ZCP3 不设位宽，这里不改成定宽数组，也不按 2^n 取模�?       */

      /**
       * 直循环最少条数�?       * 只有一条时仍走 applyPacked，失败句子才能和单条路径逐字相同�?       * 这不�?burst 消息字段，也不改变本拍上限�?       */
      const straightMinCount = 2;

      /**
       * 这种操作码能不能进直循环，以及要核对几个下标�?       * 2 是取反：目的和来源�? 是双操作数�? 表示留给 applyPacked�?       * place、浮点、跳转、调用都�?0。名单以外的新操作码也是 0，避免被误收进错误的循环�?       */
      function straightWidth(code: number): number {
        if (code === LocalNot) {
          return 2;
        }
        if (
          code === LocalAdd || code === LocalSub || code === LocalMul
          || code === LocalDiv || code === LocalMod || code === LocalUdiv || code === LocalUmod
          || code === LocalAnd || code === LocalOr || code === LocalXor || code === LocalShl || code === LocalShr
          || code === LocalEq || code === LocalLt || code === LocalLe || code === LocalGt || code === LocalGe
        ) {
          return 3;
        }
        return 0;
      }

      /**
       * �?from 起，把同一种且下标都合法的指令划到开区间右端�?       * 不改寄存器，也不在这里失败。下标不合法就停在它前面，让 applyPacked 用原来的句子报错�?       * 空槽必须当成 RegisterMissing。写�?0 会把空槽误认�?0 号寄存器，合法段就被放宽了�?       */
      function findSameEnd(code: number, from: number, endLimit: number, width: number): number {
        const ops = packedOp;
        const slots = packedReg;
        const stride = RegisterStride;
        const count = RegisterCount;
        let end = from;
        while (end < endLimit) {
          /* 中间夹了别的操作码，后面留给下一轮。下一轮可能是另一种直循环，也可能是跳转�?*/
          if ((ops[end] ?? LocalNone) !== code) {
            break;
          }
          const base = end * stride;
          const destination = slots[base] ?? RegisterMissing;
          const left = slots[base + 1] ?? RegisterMissing;
          if (destination >= count || left >= count) {
            break;
          }
          /* 取反只有目的和来源。右槽收指令时是空的，拿来核对会把合法的取反整段排掉�?*/
          if (width === 3) {
            const right = slots[base + 2] ?? RegisterMissing;
            if (right >= count) {
              break;
            }
          }
          end += 1;
        }
        return end;
      }

      /**
       * 连续 add。调用方保证 [from, to) 全是 add，且三个下标都小于寄存器个数�?       * 本地绑定数组，避免循环里反复去读外层 let。运算直接写在循环里，不经回调�?       */
      function runAdd(from: number, to: number): void {
        const regs = registers;
        const slots = packedReg;
        const stride = RegisterStride;
        for (let at = from; at < to; at += 1) {
          const base = at * stride;
          /* (1) 下标已在划段时核对�? 只是类型上空槽的退路，正常段走不到�?*/
          const destination = slots[base] ?? 0;
          const left = slots[base + 1] ?? 0;
          const right = slots[base + 2] ?? 0;
          /* (2) 先读后写。目的和来源是同一个寄存器时，用的是本条之前的值�?*/
          const lhs = regs[left] ?? 0n;
          const rhs = regs[right] ?? 0n;
          /* (3) 和直接写�?bigint 寄存器，不按位宽截断�?*/
          regs[destination] = lhs + rhs;
        }
      }

      /** 连续减法。装载和先读后写�?runAdd 相同，只把运算换成减�?*/
      function runSub(from: number, to: number): void {
        const regs = registers;
        const slots = packedReg;
        const stride = RegisterStride;
        for (let at = from; at < to; at += 1) {
          const base = at * stride;
          const destination = slots[base] ?? 0;
          const left = slots[base + 1] ?? 0;
          const right = slots[base + 2] ?? 0;
          /* 先读后写。目的和来源重叠时用本条之前的值，写回不取模�?*/
          const lhs = regs[left] ?? 0n;
          const rhs = regs[right] ?? 0n;
          regs[destination] = lhs - rhs;
        }
      }

      /** 连续乘法。不取模，乘积有多宽就写多宽�?*/
      function runMul(from: number, to: number): void {
        const regs = registers;
        const slots = packedReg;
        const stride = RegisterStride;
        for (let at = from; at < to; at += 1) {
          const base = at * stride;
          const destination = slots[base] ?? 0;
          const left = slots[base + 1] ?? 0;
          const right = slots[base + 2] ?? 0;
          /* 先读后写。目的和来源重叠时用本条之前的值，写回不取模�?*/
          const lhs = regs[left] ?? 0n;
          const rhs = regs[right] ?? 0n;
          regs[destination] = lhs * rhs;
        }
      }

      /** 连续按位与�?*/
      function runAnd(from: number, to: number): void {
        const regs = registers;
        const slots = packedReg;
        const stride = RegisterStride;
        for (let at = from; at < to; at += 1) {
          const base = at * stride;
          const destination = slots[base] ?? 0;
          const left = slots[base + 1] ?? 0;
          const right = slots[base + 2] ?? 0;
          /* 先读后写。目的和来源重叠时用本条之前的值，写回不取模�?*/
          const lhs = regs[left] ?? 0n;
          const rhs = regs[right] ?? 0n;
          regs[destination] = lhs & rhs;
        }
      }

      /** 连续按位或�?*/
      function runOr(from: number, to: number): void {
        const regs = registers;
        const slots = packedReg;
        const stride = RegisterStride;
        for (let at = from; at < to; at += 1) {
          const base = at * stride;
          const destination = slots[base] ?? 0;
          const left = slots[base + 1] ?? 0;
          const right = slots[base + 2] ?? 0;
          /* 先读后写。目的和来源重叠时用本条之前的值，写回不取模�?*/
          const lhs = regs[left] ?? 0n;
          const rhs = regs[right] ?? 0n;
          regs[destination] = lhs | rhs;
        }
      }

      /** 连续按位异或�?*/
      function runXor(from: number, to: number): void {
        const regs = registers;
        const slots = packedReg;
        const stride = RegisterStride;
        for (let at = from; at < to; at += 1) {
          const base = at * stride;
          const destination = slots[base] ?? 0;
          const left = slots[base + 1] ?? 0;
          const right = slots[base + 2] ?? 0;
          /* 先读后写。目的和来源重叠时用本条之前的值，写回不取模�?*/
          const lhs = regs[left] ?? 0n;
          const rhs = regs[right] ?? 0n;
          regs[destination] = lhs ^ rhs;
        }
      }

      /**
       * 连续取反。右槽在收指令时是空的，这里不读�?       * 先读来源再写目的，来源和目的是同一个寄存器时用的是旧值�?       */
      function runNot(from: number, to: number): void {
        const regs = registers;
        const slots = packedReg;
        const stride = RegisterStride;
        for (let at = from; at < to; at += 1) {
          const base = at * stride;
          const destination = slots[base] ?? 0;
          const sourceIndex = slots[base + 1] ?? 0;
          /* 右槽是空位，不参与取反。先读来源再写目的�?*/
          const source = regs[sourceIndex] ?? 0n;
          regs[destination] = ~source;
        }
      }

      /** 连续相等比较。结果写�?0 �?1，与单条 eq 相同，不把布尔值留在寄存器里�?*/
      function runEq(from: number, to: number): void {
        const regs = registers;
        const slots = packedReg;
        const stride = RegisterStride;
        for (let at = from; at < to; at += 1) {
          const base = at * stride;
          const destination = slots[base] ?? 0;
          const left = slots[base + 1] ?? 0;
          const right = slots[base + 2] ?? 0;
          /* 先读后写。目的和来源重叠时用本条之前的值，写回不取模�?*/
          const lhs = regs[left] ?? 0n;
          const rhs = regs[right] ?? 0n;
          regs[destination] = lhs === rhs ? 1n : 0n;
        }
      }

      /** 连续小于。结果写�?0 �?1，与 applyOrder 相同�?*/
      function runLt(from: number, to: number): void {
        const regs = registers;
        const slots = packedReg;
        const stride = RegisterStride;
        for (let at = from; at < to; at += 1) {
          const base = at * stride;
          const destination = slots[base] ?? 0;
          const left = slots[base + 1] ?? 0;
          const right = slots[base + 2] ?? 0;
          /* 先读后写。目的和来源重叠时用本条之前的值，写回不取模�?*/
          const lhs = regs[left] ?? 0n;
          const rhs = regs[right] ?? 0n;
          regs[destination] = lhs < rhs ? 1n : 0n;
        }
      }

      /** 连续小于等于。结果写�?0 �?1�?*/
      function runLe(from: number, to: number): void {
        const regs = registers;
        const slots = packedReg;
        const stride = RegisterStride;
        for (let at = from; at < to; at += 1) {
          const base = at * stride;
          const destination = slots[base] ?? 0;
          const left = slots[base + 1] ?? 0;
          const right = slots[base + 2] ?? 0;
          /* 先读后写。目的和来源重叠时用本条之前的值，写回不取模�?*/
          const lhs = regs[left] ?? 0n;
          const rhs = regs[right] ?? 0n;
          regs[destination] = lhs <= rhs ? 1n : 0n;
        }
      }

      /** 连续大于。结果写�?0 �?1�?*/
      function runGt(from: number, to: number): void {
        const regs = registers;
        const slots = packedReg;
        const stride = RegisterStride;
        for (let at = from; at < to; at += 1) {
          const base = at * stride;
          const destination = slots[base] ?? 0;
          const left = slots[base + 1] ?? 0;
          const right = slots[base + 2] ?? 0;
          /* 先读后写。目的和来源重叠时用本条之前的值，写回不取模�?*/
          const lhs = regs[left] ?? 0n;
          const rhs = regs[right] ?? 0n;
          regs[destination] = lhs > rhs ? 1n : 0n;
        }
      }

      /** 连续大于等于。结果写�?0 �?1�?*/
      function runGe(from: number, to: number): void {
        const regs = registers;
        const slots = packedReg;
        const stride = RegisterStride;
        for (let at = from; at < to; at += 1) {
          const base = at * stride;
          const destination = slots[base] ?? 0;
          const left = slots[base + 1] ?? 0;
          const right = slots[base + 2] ?? 0;
          /* 先读后写。目的和来源重叠时用本条之前的值，写回不取模�?*/
          const lhs = regs[left] ?? 0n;
          const rhs = regs[right] ?? 0n;
          regs[destination] = lhs >= rhs ? 1n : 0n;
        }
      }

      /**
       * 连续有符号除法�?       * 除数�?0 时用�?applyArith 相同的句子失败，返回这一条的编号，目的寄存器不写�?       * 整段都成功时返回 to。调用方用这个返回值停住，不会把失败后面的指令做掉�?       */
      function runDiv(from: number, to: number): number {
        const regs = registers;
        const slots = packedReg;
        const stride = RegisterStride;
        for (let at = from; at < to; at += 1) {
          const base = at * stride;
          const destination = slots[base] ?? 0;
          const left = slots[base + 1] ?? 0;
          const right = slots[base + 2] ?? 0;
          const lhs = regs[left] ?? 0n;
          const rhs = regs[right] ?? 0n;
          /* 除数�?0 先返回。写在检查之后，这一条不会改目的寄存器�?*/
          if (rhs === 0n) {
            fail("divisor is 0");
            return at;
          }
          regs[destination] = lhs / rhs;
        }
        return to;
      }

      /**
       * 连续有符号求余。除数是 0 时与除法同一句失败�?       * 余数�?applyArith 相同：商向零截断，再用被除数减去商乘除数�?       */
      function runMod(from: number, to: number): number {
        const regs = registers;
        const slots = packedReg;
        const stride = RegisterStride;
        for (let at = from; at < to; at += 1) {
          const base = at * stride;
          const destination = slots[base] ?? 0;
          const left = slots[base + 1] ?? 0;
          const right = slots[base + 2] ?? 0;
          const lhs = regs[left] ?? 0n;
          const rhs = regs[right] ?? 0n;
          /* 除数�?0 先返回。写在检查之后，这一条不会改目的寄存器�?*/
          if (rhs === 0n) {
            fail("divisor is 0");
            return at;
          }
          const quotient = lhs / rhs;
          regs[destination] = lhs - quotient * rhs;
        }
        return to;
      }

      /**
       * 连续无符号除法�?       * 除数小于等于 0，或被除数小�?0，用�?applyArith 相同的句子失败，不写目的寄存器�?       */
      function runUdiv(from: number, to: number): number {
        const regs = registers;
        const slots = packedReg;
        const stride = RegisterStride;
        for (let at = from; at < to; at += 1) {
          const base = at * stride;
          const destination = slots[base] ?? 0;
          const left = slots[base + 1] ?? 0;
          const right = slots[base + 2] ?? 0;
          const lhs = regs[left] ?? 0n;
          const rhs = regs[right] ?? 0n;
          /* 无符号操作数不合法先返回，目的寄存器保持进入这一条之前的值�?*/
          if (rhs <= 0n || lhs < 0n) {
            fail("unsigned division operand is illegal");
            return at;
          }
          regs[destination] = lhs / rhs;
        }
        return to;
      }

      /**
       * 连续无符号求余。失败条件与无符号除法相同�?       * 成功时用 %，与 applyArith 的无符号余数一致，不用有符号那条还原式�?       */
      function runUmod(from: number, to: number): number {
        const regs = registers;
        const slots = packedReg;
        const stride = RegisterStride;
        for (let at = from; at < to; at += 1) {
          const base = at * stride;
          const destination = slots[base] ?? 0;
          const left = slots[base + 1] ?? 0;
          const right = slots[base + 2] ?? 0;
          const lhs = regs[left] ?? 0n;
          const rhs = regs[right] ?? 0n;
          /* 无符号操作数不合法先返回，目的寄存器保持进入这一条之前的值�?*/
          if (rhs <= 0n || lhs < 0n) {
            fail("unsigned division operand is illegal");
            return at;
          }
          regs[destination] = lhs % rhs;
        }
        return to;
      }

      /**
       * 连续左移。次数不�?0 �?63 时停在这一条，不写目的寄存器�?       * 检查放在移位前面，避免运行时抛错，也避免失败的这条被写上�?       */
      function runShl(from: number, to: number): number {
        const regs = registers;
        const slots = packedReg;
        const stride = RegisterStride;
        for (let at = from; at < to; at += 1) {
          const base = at * stride;
          const destination = slots[base] ?? 0;
          const left = slots[base + 1] ?? 0;
          const right = slots[base + 2] ?? 0;
          const lhs = regs[left] ?? 0n;
          const rhs = regs[right] ?? 0n;
          /* 次数越界先返回。不能先移位，否则运行时抛错，目的寄存器也会被写上�?*/
          if (rhs < 0n || rhs > 63n) {
            fail("shift count is outside 0 to 63");
            return at;
          }
          regs[destination] = lhs << rhs;
        }
        return to;
      }

      /** 连续算术右移。次数范围和失败句子与左移相同，方向�?applyArith �?shr 相同�?*/
      function runShr(from: number, to: number): number {
        const regs = registers;
        const slots = packedReg;
        const stride = RegisterStride;
        for (let at = from; at < to; at += 1) {
          const base = at * stride;
          const destination = slots[base] ?? 0;
          const left = slots[base + 1] ?? 0;
          const right = slots[base + 2] ?? 0;
          const lhs = regs[left] ?? 0n;
          const rhs = regs[right] ?? 0n;
          /* 次数越界先返回。不能先移位，否则运行时抛错，目的寄存器也会被写上�?*/
          if (rhs < 0n || rhs > 63n) {
            fail("shift count is outside 0 to 63");
            return at;
          }
          regs[destination] = lhs >> rhs;
        }
        return to;
      }

      /**
       * 按操作码进入对应的直循环。这�?switch 一段只走一次，不在每条指令上走�?       * 不会失败的运算做完整�?[from, to)，返�?to�?       * 会失败的运算返回停住的编号。这个编号不能改�?to，否则失败那一条和它后面的会被当成已经做完�?       * 名单�?straightWidth 不一致时什么都不做，返�?from，调用方再逐条执行�?       */
      function runSame(code: number, from: number, to: number): number {
        switch (code) {
          case LocalAdd:
            runAdd(from, to);
            return to;
          case LocalSub:
            runSub(from, to);
            return to;
          case LocalMul:
            runMul(from, to);
            return to;
          case LocalAnd:
            runAnd(from, to);
            return to;
          case LocalOr:
            runOr(from, to);
            return to;
          case LocalXor:
            runXor(from, to);
            return to;
          case LocalNot:
            runNot(from, to);
            return to;
          case LocalEq:
            runEq(from, to);
            return to;
          case LocalLt:
            runLt(from, to);
            return to;
          case LocalLe:
            runLe(from, to);
            return to;
          case LocalGt:
            runGt(from, to);
            return to;
          case LocalGe:
            runGe(from, to);
            return to;
          case LocalDiv:
            return runDiv(from, to);
          case LocalMod:
            return runMod(from, to);
          case LocalUdiv:
            return runUdiv(from, to);
          case LocalUmod:
            return runUmod(from, to);
          case LocalShl:
            return runShl(from, to);
          case LocalShr:
            return runShr(from, to);
          default:
            return from;
        }
      }

      /**
       * 这条 64 位访问能不能留在字表里。
       * 只要窗口、对齐、调用窗排除、帧字或临时槽有一项对不上，就返回 -1，调用方改走原来的吸收。
       * 低地址的固件字一律不收，键盘环和停笔标志必须当时进共享内存。
       */
      function hotKeyNum(addr: number): number {
        if (!hotReady || !Number.isSafeInteger(addr)) {
          return -1;
        }
        if (addr < hotOrigin || addr + 64 > hotEnd) {
          return -1;
        }
        if ((addr & 63) !== 0) {
          return -1;
        }
        if (hotExcludeEnd !== 0 && addr < hotExcludeEnd) {
          return -1;
        }
        if (addr === hotFrame) {
          return -1;
        }
        if (addr < hotScratchEnd && addr + 64 > hotScratch) {
          return -1;
        }
        /* 结束标志、模式字、键盘环这些字必须每次问主板。
           设置页自己的字符串和行表也在 16384 以下，不能和那些共享字一起每次都出核心。
           共享固件字全部在低位窗口内；高位地址只做一次数值比较，不构造 BigInt。 */
        if (addr < 8192) {
          const end = addr + 64;
          if (
            (addr < 5952 + 64 && end > 5952)
            || (addr < 4096 + 64 && end > 4096)
            || (addr < 6208 + 64 && end > 6208)
            || (addr < 6272 + 64 && end > 6272)
            || (addr < 6336 + 64 && end > 6336)
            || (addr < 7360 && end > 6528)
            || (addr < 8128 + 64 && end > 8128)
            || (addr < 4416 + 64 && end > 4416)
          ) {
            return -1;
          }
        }
        /* 高半段用户窗口的位址可能大于 2^31，算术右移会把合法键变成负数。 */
        return addr / 8;
      }

      /** 按当前窗口重填立即数地址的字下标。窗口没开时全部记成 -1。 */
      function armMemKeys(): void {
        const count = memKind.length;
        if (memKey.length !== count) {
          memKey = new Int32Array(count);
        }
        if (!hotReady) {
          memKey.fill(-1);
          return;
        }
        for (let index = 0; index < count; index += 1) {
          const kind = memKind[index] ?? 0;
          if (kind === MemLoadImm || kind === MemStoreImm) {
            memKey[index] = hotKeyNum(memAddr[index] ?? 0);
          } else {
            memKey[index] = -1;
          }
        }
      }

      /**
       * 窗口没变就什么都不做，热字表留着。
       * 界、帧或临时槽变了，先把脏字交回 keptOctets，再按新窗口重算立即数下标。
       * 512KiB 的 flat 窗口仍走原来的栈顶补写，这里不打开热路径。
       */
      function refreshHotWindow(): void {
        let ready = false;
        let origin = 0;
        let end = 0;
        let exclude = 0;
        let frame = -1;
        let scratch = 0;
        let scratchEnd = 0;
        if (guestCore && boundLength > 0n && boundOrigin >= 0n && boundLength !== flatWindowBits
          && !directGuestBoundActive
          && boundOrigin <= maxSafeBig && FrameAddress >= 0n && FrameAddress <= maxSafeBig
          && ScratchBase >= 0n && ScratchLimit >= ScratchBase && ScratchLimit <= maxSafeBig) {
          const endBit = boundOrigin + boundLength;
          if (endBit <= maxSafeBig) {
            ready = true;
            origin = Number(boundOrigin);
            end = Number(endBit);
            exclude = 0;
            frame = Number(FrameAddress);
            scratch = Number(ScratchBase);
            scratchEnd = Number(ScratchLimit);
          }
        }
        if (ready === hotReady && origin === hotOrigin && end === hotEnd && exclude === hotExcludeEnd
          && frame === hotFrame && scratch === hotScratch && scratchEnd === hotScratchEnd) {
          return;
        }
        flushHot();
        dropHot();
        hotReady = ready;
        hotOrigin = origin;
        hotEnd = end;
        hotExcludeEnd = exclude;
        hotFrame = frame;
        hotScratch = scratch;
        hotScratchEnd = scratchEnd;
        armMemKeys();
      }

      /** 从 keptOctets 或读缓存拼出一个有符号字。八个八位组缺任何一个就返回 null，不把半个字放进表。 */
      function fillHot(key: number): bigint | null {
        if (key >= 0 && key <= Number.MAX_SAFE_INTEGER - 8) {
          if (key >= spanFastBase && key + 8 <= spanFastEnd && spanFastView !== null && spanFastIndex >= 0) {
            /* 一个读入可能跨几个 4 KiB 块，块被写过或换了新读入后不能再用旧视图。 */
            const block = Math.floor(key / readBlockSize);
            if (!overlayBlocks.has(block) && readBlockIndex.get(block) === spanFastIndex) {
              return spanFastView.getBigInt64(key - spanFastBase, true);
            }
          }
          const block = Math.floor(key / readBlockSize);
          const spanIndex = overlayBlocks.has(block) ? undefined : readBlockIndex.get(block);
          if (spanIndex !== undefined) {
            const span = readSpans[spanIndex];
            if (span !== undefined) {
              const offset = key - span.baseNumber;
              if (offset >= 0 && offset + 8 <= span.bytes.length) {
                spanFastBase = span.baseNumber;
                spanFastEnd = span.baseNumber + span.bytes.length;
                spanFastView = span.view;
                spanFastIndex = spanIndex;
                return span.view.getBigInt64(offset, true);
              }
            }
          }
        }
        const base = BigInt(key);
        let loaded = 0n;
        for (let index = 7; index >= 0; index -= 1) {
          const octetKey = base + BigInt(index);
          const stored = keptOctets.get(octetKey);
          const octet = stored ?? recallRead(octetKey);
          if (octet === undefined) {
            return null;
          }
          loaded = (loaded << 8n) | BigInt(octet);
        }
        if (loaded >= hotSign) {
          loaded -= hotMod;
        }
        wordHot.set(key, loaded);
        return loaded;
      }

      /**
       * 把这一拍写过的字交回逐字节表。
       * 脏位规则与 absorbLinear 相同：落在编译器段外或栈指针那个字上的，要等系统调用前交上主板。
       */
      function flushHot(): void {
        clearSpanFast();
        if (wordDirty.size === 0) {
          return;
        }
        for (const key of wordDirty) {
          const value = wordHot.get(key);
          if (value === undefined) {
            continue;
          }
          const bit = BigInt(key) << 3n;
          const outside = regionEnd(bit) === null;
          const spStore = bit >= KeptSp && bit + 64n <= KeptSpEnd;
          let rest = value < 0n ? value + hotMod : value;
          const base = BigInt(key);
          for (let index = 0; index < 8; index += 1) {
            const octetKey = base + BigInt(index);
            keptOctets.set(octetKey, Number(rest & 0xffn));
            overlayBlocks.add(readBlockKey(octetKey));
            if (outside || spStore) {
              dirtyOctets.add(octetKey);
            } else {
              dirtyOctets.delete(octetKey);
            }
            readCache.delete(octetKey);
            rest >>= 8n;
          }
          if (spStore && bit === KeptSp) {
            const saved = readKeptSp();
            if (saved !== null) {
              lastSpBytes = saved.slice();
            }
          }
        }
        wordDirty.clear();
      }

      /** 丢掉字表。下一次读从 keptOctets 或主板重新拼。 */
      function dropHot(): void {
        clearSpanFast();
        wordHot.clear();
        wordDirty.clear();
      }

      /**
       * 任意对齐地址上的一个有符号字。
       * 热窗口没有覆盖堆上的字符串头。那些字节已经在本核心的写入或读缓存里，
       * 不能为了每个字符都把 aidx 交回宿主再读一次内存。
       */
      function peekWord(bit: bigint): bigint | null {
        if (bit < 0n || bit % 8n !== 0n || bit > maxSafeBig) {
          return null;
        }
        if (directGuestBoundActive) {
          const direct = directGuestLoad(bit, 8);
          if (direct !== null) {
            return direct;
          }
        }
        const hot = peekHot(bit);
        if (hot !== null) {
          return hot;
        }
        const base = bit / 8n;
        let loaded = 0n;
        for (let index = 7; index >= 0; index -= 1) {
          const octetKey = base + BigInt(index);
          const stored = keptOctets.get(octetKey);
          const octet = stored ?? recallRead(octetKey);
          if (octet === undefined) {
            return null;
          }
          loaded = (loaded << 8n) | BigInt(octet);
        }
        if (loaded >= hotSign) {
          loaded -= hotMod;
        }
        return loaded;
      }

      /** 读窗口起点上的那个字。热路径命中就不再逐字节查表。 */
      function peekHot(bit: bigint): bigint | null {
        if (!hotReady || bit < 0n || bit > maxSafeBig) {
          return null;
        }
        const key = hotKeyNum(Number(bit));
        if (key < 0) {
          return null;
        }
        const cached = wordHot.get(key);
        if (cached !== undefined) {
          return cached;
        }
        return fillHot(key);
      }

      /**
       * 做一条已经收进字表的 64 位访问。
       * 命中返回 FastHit。地址不该走热路径返回 FastSkip。字还不在核心里返回 FastMiss，调用方再按原路径读。
       */
      function applyFastMem(kind: number, cursor: number): number {
        const width = memWidth[cursor] ?? 8;
        if (directGuestBoundActive) {
          let bitAddress = NaN;
          if (kind === MemLoadImm || kind === MemStoreImm) {
            bitAddress = (memAddr[cursor] ?? 0) + (memOffset[cursor] ?? 0) * 8;
          } else if (kind === MemLoadReg || kind === MemStoreReg) {
            const addressBits = registers[memPtr[cursor] ?? 0] ?? 0n;
            if (addressBits >= 0n && addressBits <= maxSafeBig) {
              bitAddress = Number(addressBits);
            }
          }
          if (Number.isSafeInteger(bitAddress)) {
            const access = directGuestAccessNum(bitAddress, width);
            if (access !== null) {
              const reg = memReg[cursor] ?? 0;
              const view = access.page.view;
              const pageOffset = access.offset;
              if (kind === MemLoadImm || kind === MemLoadReg) {
                if (width === 8) {
                  registers[reg] = view.getBigInt64(pageOffset, true);
                } else if (width === 4) {
                  registers[reg] = BigInt(view.getInt32(pageOffset, true));
                } else if (width === 2) {
                  registers[reg] = BigInt(view.getInt16(pageOffset, true));
                } else if (width === 1) {
                  registers[reg] = BigInt(view.getUint8(pageOffset));
                } else {
                  registers[reg] = directGuestReadAt(access, width);
                }
                return FastHit;
              }
              const value = registers[reg] ?? 0n;
              if (width === 8) {
                if (value < hotMin || value > hotMax) return FastSkip;
                view.setBigInt64(pageOffset, value, true);
                return FastHit;
              }
              if (width === 4) {
                if (value < -2147483648n || value > 2147483647n) return FastSkip;
                view.setInt32(pageOffset, Number(value), true);
                return FastHit;
              }
              if (width === 2) {
                if (value < -32768n || value > 32767n) return FastSkip;
                view.setInt16(pageOffset, Number(value), true);
                return FastHit;
              }
              if (width === 1) {
                if (value < 0n || value > 255n) return FastSkip;
                view.setUint8(pageOffset, Number(value));
                return FastHit;
              }
              if (directGuestWriteAt(access, width, value)) return FastHit;
              return FastSkip;
            }
          }
        }
        let key = -1;
        let offset = 0;
        if (kind === MemLoadImm || kind === MemStoreImm) {
          key = memKey[cursor] ?? -1;
          if (key < 0) {
            return FastSkip;
          }
          offset = memOffset[cursor] ?? 0;
        } else if (!hotReady) {
          return FastSkip;
        } else {
          const bits = registers[memPtr[cursor] ?? 0] ?? 0n;
          if (bits < 0n || bits > maxSafeBig) {
            return FastSkip;
          }
          if (width === 8) {
            key = hotKeyNum(Number(bits));
          } else {
            if ((bits & 7n) !== 0n) {
              return FastSkip;
            }
            const rem = bits & 63n;
            if (rem + BigInt(width * 8) > 64n) {
              return FastSkip;
            }
            offset = Number(rem >> 3n);
            key = hotKeyNum(Number(bits - rem));
          }
          if (key < 0) {
            return FastSkip;
          }
        }
        const reg = memReg[cursor] ?? 0;
        if (kind === MemStoreImm || kind === MemStoreReg) {
          const value = registers[reg] ?? 0n;
          if (width === 8) {
            if (value < hotMin || value > hotMax) {
              return FastSkip;
            }
            wordHot.set(key, value);
            wordDirty.add(key);
            return FastHit;
          }
          const mask = width === 1 ? tinyMask1 : width === 2 ? tinyMask2 : tinyMask4;
          const bound = width === 1 ? 0n : (mask + 1n) >> 1n;
          const min = width === 1 ? 0n : -bound;
          const max = width === 1 ? mask : bound - 1n;
          if (value < min || value > max) {
            return FastSkip;
          }
          const cachedWord = wordHot.get(key);
          let word = cachedWord;
          if (word === undefined) {
            word = fillHot(key) ?? undefined;
            if (word === undefined) {
              return FastSkip;
            }
          }
          const shift = BigInt(offset * 8);
          let bits = word < 0n ? word + hotMod : word;
          bits = (bits & ~(mask << shift)) | ((value & mask) << shift);
          wordHot.set(key, bits >= hotSign ? bits - hotMod : bits);
          wordDirty.add(key);
          return FastHit;
        }
        const cached = wordHot.get(key);
        if (cached !== undefined) {
          if (width === 8) {
            registers[reg] = cached;
            return FastHit;
          }
          const mask = width === 1 ? tinyMask1 : width === 2 ? tinyMask2 : tinyMask4;
          let value = (cached >> BigInt(offset * 8)) & mask;
          if (width === 2 && value >= 32768n) value -= 65536n;
          else if (width === 4 && value >= 2147483648n) value -= 4294967296n;
          registers[reg] = value;
          return FastHit;
        }
        const filled = fillHot(key);
        if (filled === null) {
          return FastMiss;
        }
        if (width === 8) {
          registers[reg] = filled;
          return FastHit;
        }
        const mask = width === 1 ? tinyMask1 : width === 2 ? tinyMask2 : tinyMask4;
        let value = (filled >> BigInt(offset * 8)) & mask;
        if (width === 2 && value >= 32768n) value -= 65536n;
        else if (width === 4 && value >= 2147483648n) value -= 4294967296n;
        registers[reg] = value;
        return FastHit;
      }

      /**
       * 把 load.64 / store.64 / ldi.64 / sti.64 / core 收成并行数组。
       * 执行时不再读指令对象。帧字和认不出的操作码留空，仍走原来的吸收。
       */
      function indexFastMem(steps: readonly Record<string, unknown>[]): void {
        const count = steps.length;
        memKind = new Uint8Array(count);
        memReg = new Uint8Array(count);
        memPtr = new Uint8Array(count);
        memAddr = new Float64Array(count);
        memKey = new Int32Array(count);
        memKey.fill(-1);
        memWidth = new Uint8Array(count);
        memOffset = new Uint8Array(count);
        memWidth.fill(8);
        for (let index = 0; index < count; index += 1) {
          const step = steps[index];
          if (step === undefined) {
            continue;
          }
          const op = step["Op"];
          const reg = step["Register"];
          if (typeof reg !== "number" || !Number.isInteger(reg) || reg < 0 || reg > 7) {
            continue;
          }
          if (op === "core") {
            memKind[index] = MemCore;
            memReg[index] = reg;
            continue;
          }
          const opcode = step["Opcode"];
          const address = step["Address"];
          if (typeof opcode !== "number") {
            continue;
          }
          const width = opcode >= 3 && opcode <= 14 ? linearWidth(opcode) : 0;
          if (width === 0) {
            continue;
          }
          if (width < 8) {
            const isStore = linearStore(opcode);
            if (op === "load" || op === "store") {
              if (isStore !== (op === "store")) {
                continue;
              }
              if (typeof address !== "bigint" || address < 0n || address > maxSafeBig || (address & 7n) !== 0n) {
                continue;
              }
              const rem = address & 63n;
              if (rem + BigInt(width * 8) > 64n) {
                continue;
              }
              const wordBase = address - rem;
              memKind[index] = isStore ? MemStoreImm : MemLoadImm;
              memReg[index] = reg;
              memAddr[index] = Number(wordBase);
              memWidth[index] = width;
              memOffset[index] = Number(rem >> 3n);
              continue;
            }
            if (op === "ldi" || op === "sti") {
              if (isStore !== (op === "sti")) {
                continue;
              }
              if (typeof address !== "number" || !Number.isInteger(address) || address < 0 || address > 7) {
                continue;
              }
              memKind[index] = isStore ? MemStoreReg : MemLoadReg;
              memReg[index] = reg;
              memPtr[index] = address;
              memWidth[index] = width;
              continue;
            }
            continue;
          }
          if (op === "load" && opcode === Load64 && typeof address === "bigint" && address >= 0n && address <= maxSafeBig) {
            if ((address & 63n) !== 0n) {
              continue;
            }
            memKind[index] = MemLoadImm;
            memReg[index] = reg;
            memAddr[index] = Number(address);
            continue;
          }
          if (op === "store" && opcode === Store64 && typeof address === "bigint" && address >= 0n && address <= maxSafeBig) {
            if ((address & 63n) !== 0n) {
              continue;
            }
            memKind[index] = MemStoreImm;
            memReg[index] = reg;
            memAddr[index] = Number(address);
            continue;
          }
          if (op === "ldi" && opcode === Load64 && typeof address === "number" && address >= 0 && address <= 7) {
            memKind[index] = MemLoadReg;
            memReg[index] = reg;
            memPtr[index] = address;
            continue;
          }
          if (op === "sti" && opcode === Store64 && typeof address === "number" && address >= 0 && address <= 7) {
            memKind[index] = MemStoreReg;
            memReg[index] = reg;
            memPtr[index] = address;
          }
        }
        armMemKeys();
        /* 合并常见的帧地址生成：place rT, imm; add rA, rBase, rT; ldi/sti.64 rX, [rA]。
           只改起始操作码；中段原指令仍在，直接跳进中段时语义不变。 */
        for (let index = 0; index + 2 < count; index += 1) {
          if (packedOp[index] !== LocalPlace || packedOp[index + 1] !== LocalAdd) {
            continue;
          }
          const kind = memKind[index + 2] ?? 0;
          if ((kind !== MemLoadReg && kind !== MemStoreReg) || (memWidth[index + 2] ?? 8) !== 8) {
            continue;
          }
          const data = packedImm[index];
          const temp = packedReg[index * RegisterStride] ?? RegisterMissing;
          const addBase = (index + 1) * RegisterStride;
          const destination = packedReg[addBase] ?? RegisterMissing;
          const left = packedReg[addBase + 1] ?? RegisterMissing;
          const right = packedReg[addBase + 2] ?? RegisterMissing;
          if (typeof data !== "bigint" || temp >= RegisterCount || destination >= RegisterCount
            || left >= RegisterCount || right >= RegisterCount) {
            continue;
          }
          if (right !== temp && left !== temp) {
            continue;
          }
          packedOp[index] = kind === MemLoadReg ? FusedLoad64 : FusedStore64;
        }
      }

      function absorbGuestMove(step: Record<string, unknown>): boolean {
        if (!guestCore || boundLength <= 0n || boundOrigin < 0n) {
          return false;
        }
        const resultReg = registerIndex(step["Result"]);
        const toReg = registerIndex(step["To"]);
        const fromReg = registerIndex(step["From"]);
        const countReg = registerIndex(step["Count"]);
        if (resultReg === null || toReg === null || fromReg === null || countReg === null) {
          return false;
        }
        const countRaw = registers[countReg] ?? 0n;
        const width = 1n << 64n;
        const sign = 1n << 63n;
        const rawBits = countRaw & (width - 1n);
        const count = rawBits >= sign ? rawBits - width : rawBits;
        if (count < 0n || count > 268435456n) {
          registers[resultReg] = -22n;
          return true;
        }
        if (count === 0n) {
          registers[resultReg] = 0n;
          return true;
        }
        const to = registers[toReg] ?? 0n;
        const from = registers[fromReg] ?? 0n;
        if (to < 0n || from < 0n || to % 8n !== 0n || from % 8n !== 0n) {
          return false;
        }
        const countNum = Number(count);
        if (!Number.isSafeInteger(countNum) || countNum < 1 || countNum > 16777216) {
          return false;
        }
        if (directGuestBoundActive && to <= maxSafeBig && from <= maxSafeBig) {
          const toNum = Number(to);
          const fromNum = Number(from);
          const toAllowed = directGuestSpanBoundsOk(toNum, countNum);
          const fromAllowed = toAllowed && toNum !== fromNum ? directGuestSpanBoundsOk(fromNum, countNum) : toAllowed;
          if (toAllowed && fromAllowed) {
            if (toNum === fromNum) {
              registers[resultReg] = count;
              return true;
            }
            const spanSource = RamPagePoolRoot.Hardware.Memory.ramSpanBytes(from / 8n, countNum);
            const spanDest = RamPagePoolRoot.Hardware.Memory.ramSpanBytes(to / 8n, countNum);
            if (spanSource !== null && spanDest !== null) {
              const sourceOffset = spanSource.byteOffset;
              const destOffset = spanDest.byteOffset;
              if ((sourceOffset & 7) === 0 && (destOffset & 7) === 0 && (countNum & 7) === 0) {
                const words = countNum >>> 3;
                const src64 = new Float64Array(spanSource.buffer, sourceOffset, words);
                const dst64 = new Float64Array(spanDest.buffer, destOffset, words);
                const sameBuffer = spanSource.buffer === spanDest.buffer;
                if (sameBuffer && destOffset > sourceOffset && destOffset - sourceOffset < countNum) {
                  for (let index = words - 1; index >= 0; index -= 1) {
                    dst64[index] = src64[index] ?? 0;
                  }
                } else if (sameBuffer && sourceOffset > destOffset && sourceOffset - destOffset < countNum) {
                  for (let index = 0; index < words; index += 1) {
                    dst64[index] = src64[index] ?? 0;
                  }
                } else {
                  dst64.set(src64);
                }
              } else {
                spanDest.set(spanSource);
              }
            } else if (directGuestSpanReady(toNum, countNum) && directGuestSpanReady(fromNum, countNum)) {
              const toByte = to / 8n;
              const fromByte = from / 8n;
              const byteLength = BigInt(countNum);
              const nonOverlapping = toByte + byteLength <= fromByte || fromByte + byteLength <= toByte;
              if (nonOverlapping
                && RamPagePoolRoot.Hardware.Memory.ramCopySpan(toByte, fromByte, countNum)) {
                forgetKeptRange(toByte, countNum);
                forgetReadRange(toByte, toByte + byteLength);
                registers[resultReg] = count;
                return true;
              }
              const toLoc = directGuestPageLoc(toNum);
              const fromLoc = directGuestPageLoc(fromNum);
              const forward = toLoc <= fromLoc || toLoc >= fromLoc + countNum;
              if (forward) {
                let done = 0;
                while (done < countNum) {
                  const srcLoc = fromLoc + done;
                  const dstLoc = toLoc + done;
                  const srcRel = Math.floor(srcLoc / 4096);
                  const dstRel = Math.floor(dstLoc / 4096);
                  const srcPage = directGuestPageAt(srcRel);
                  const dstPage = directGuestPageAt(dstRel);
                  if (srcPage === null || dstPage === null) return false;
                  const srcOff = srcLoc - srcRel * 4096;
                  const dstOff = dstLoc - dstRel * 4096;
                  let take = 4096 - srcOff;
                  const roomD = 4096 - dstOff;
                  if (roomD < take) take = roomD;
                  if (take > countNum - done) take = countNum - done;
                  const srcBytes = srcPage.page;
                  const dstBytes = dstPage.page;
                  if (srcOff === 0 && dstOff === 0 && take === 4096) {
                    dstBytes.set(srcBytes);
                  } else {
                    dstBytes.set(srcBytes.subarray(srcOff, srcOff + take), dstOff);
                  }
                  done += take;
                }
              } else {
                let remaining = countNum;
                while (remaining > 0) {
                  const srcLoc = fromLoc + remaining - 1;
                  const dstLoc = toLoc + remaining - 1;
                  const srcRel = Math.floor(srcLoc / 4096);
                  const dstRel = Math.floor(dstLoc / 4096);
                  const srcPage = directGuestPageAt(srcRel);
                  const dstPage = directGuestPageAt(dstRel);
                  if (srcPage === null || dstPage === null) return false;
                  const srcOff = srcLoc - srcRel * 4096;
                  const dstOff = dstLoc - dstRel * 4096;
                  let take = srcOff + 1;
                  const roomD = dstOff + 1;
                  if (roomD < take) take = roomD;
                  if (take > remaining) take = remaining;
                  const srcBytes = srcPage.page;
                  const dstBytes = dstPage.page;
                  dstBytes.set(srcBytes.subarray(srcOff - take + 1, srcOff + 1), dstOff - take + 1);
                  remaining -= take;
                }
              }
            } else {
              return false;
            }
            const toByte = to / 8n;
            forgetKeptRange(toByte, countNum);
            forgetReadRange(toByte, toByte + BigInt(countNum));
            registers[resultReg] = count;
            return true;
          }
        }
        return false;
      }

      /** 客核窗口内的 64 位字运算：按字读取、一次算完后写回，不回到 CPU 线程逐条转发。 */
      function limbCount(resultReg: number, countReg: number, limit: bigint): number | null | undefined {
        const raw = registers[countReg] ?? 0n;
        const count = guestSigned64(raw);
        if (count < 0n || count > limit) {
          registers[resultReg] = -22n;
          return null;
        }
        if (count === 0n) {
          registers[resultReg] = 0n;
          return null;
        }
        const countNum = Number(count);
        if (!Number.isSafeInteger(countNum) || countNum < 1) {
          return undefined;
        }
        return countNum;
      }

      function limbAddress(value: bigint): number | null {
        if (value < 0n || value % 8n !== 0n || value > maxSafeBig) {
          return null;
        }
        return Number(value);
      }

      function limbWords(bytes: Uint8Array): bigint[] {
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const words: bigint[] = [];
        for (let offset = 0; offset < bytes.length; offset += 8) {
          words.push(view.getBigUint64(offset, true));
        }
        return words;
      }

      function limbBytes(words: readonly bigint[]): Uint8Array {
        const bytes = new Uint8Array(words.length * 8);
        const view = new DataView(bytes.buffer);
        for (let index = 0; index < words.length; index += 1) {
          view.setBigUint64(index * 8, BigInt.asUintN(64, words[index] ?? 0n), true);
        }
        return bytes;
      }

      function forgetLimbWrite(bitStart: bigint, bytes: number): void {
        const start = bitStart / 8n;
        forgetKeptRange(start, bytes);
        forgetReadRange(start, start + BigInt(bytes));
      }

      function absorbGuestWxor(step: Record<string, unknown>): boolean {
        if (!guestCore || !directGuestBoundActive) return false;
        const resultReg = registerIndex(step["Result"]);
        const destReg = registerIndex(step["Dest"]);
        const srcReg = registerIndex(step["Src"]);
        const countReg = registerIndex(step["Count"]);
        if (resultReg === null || destReg === null || srcReg === null || countReg === null) return false;
        const countNum = limbCount(resultReg, countReg, 4096n);
        if (countNum === null) return true;
        if (countNum === undefined) return false;
        const dest = registers[destReg] ?? 0n;
        const src = registers[srcReg] ?? 0n;
        const destNum = limbAddress(dest);
        const srcNum = limbAddress(src);
        if (destNum === null || srcNum === null) return false;
        const bytes = countNum * 8;
        const oldBytes = directGuestReadSpan(destNum, bytes);
        const fromBytes = directGuestReadSpan(srcNum, bytes);
        if (oldBytes === null || fromBytes === null) return false;
        const out = new Uint8Array(bytes);
        for (let index = 0; index < bytes; index += 1) {
          out[index] = (oldBytes[index] ?? 0) ^ (fromBytes[index] ?? 0);
        }
        if (!directGuestWriteSpan(destNum, out)) return false;
        forgetLimbWrite(dest, bytes);
        registers[resultReg] = BigInt(countNum);
        return true;
      }

      function absorbGuestProd(step: Record<string, unknown>): boolean {
        if (!guestCore || !directGuestBoundActive) return false;
        const resultReg = registerIndex(step["Result"]);
        const destReg = registerIndex(step["Dest"]);
        const leftReg = registerIndex(step["Left"]);
        const rightReg = registerIndex(step["Right"]);
        const countReg = registerIndex(step["Count"]);
        if (resultReg === null || destReg === null || leftReg === null || rightReg === null || countReg === null) return false;
        const countNum = limbCount(resultReg, countReg, 32n);
        if (countNum === null) return true;
        if (countNum === undefined) return false;
        const dest = registers[destReg] ?? 0n;
        const left = registers[leftReg] ?? 0n;
        const right = registers[rightReg] ?? 0n;
        const destNum = limbAddress(dest);
        const leftNum = limbAddress(left);
        const rightNum = limbAddress(right);
        if (destNum === null || leftNum === null || rightNum === null) return false;
        const inputBytes = countNum * 8;
        const destBytes = countNum * 16;
        const leftBytes = directGuestReadSpan(leftNum, inputBytes);
        const rightBytes = directGuestReadSpan(rightNum, inputBytes);
        if (leftBytes === null || rightBytes === null || !directGuestSpanReady(destNum, destBytes)) return false;
        const leftWords = limbWords(leftBytes);
        const rightWords = limbWords(rightBytes);
        const mask = (1n << 64n) - 1n;
        const out = new Array<bigint>(countNum * 2).fill(0n);
        for (let i = 0; i < countNum; i += 1) {
          const a = leftWords[i] ?? 0n;
          for (let j = 0; j < countNum; j += 1) {
            out[i + j] = ((out[i + j] ?? 0n) + a * (rightWords[j] ?? 0n)) & mask;
          }
        }
        if (!directGuestWriteSpan(destNum, limbBytes(out))) return false;
        forgetLimbWrite(dest, destBytes);
        registers[resultReg] = BigInt(countNum);
        return true;
      }

      function absorbGuestMac(step: Record<string, unknown>): boolean {
        if (!guestCore || !directGuestBoundActive) return false;
        const resultReg = registerIndex(step["Result"]);
        const destReg = registerIndex(step["Dest"]);
        const scalarReg = registerIndex(step["Scalar"]);
        const srcReg = registerIndex(step["Src"]);
        const countReg = registerIndex(step["Count"]);
        if (resultReg === null || destReg === null || scalarReg === null || srcReg === null || countReg === null) return false;
        const countNum = limbCount(resultReg, countReg, 4096n);
        if (countNum === null) return true;
        if (countNum === undefined) return false;
        const dest = registers[destReg] ?? 0n;
        const src = registers[srcReg] ?? 0n;
        const scalar = registers[scalarReg] ?? 0n;
        const destNum = limbAddress(dest);
        const srcNum = limbAddress(src);
        if (destNum === null || srcNum === null) return false;
        const bytes = countNum * 8;
        const oldBytes = directGuestReadSpan(destNum, bytes);
        const srcBytes = directGuestReadSpan(srcNum, bytes);
        if (oldBytes === null || srcBytes === null) return false;
        const oldWords = limbWords(oldBytes);
        const srcWords = limbWords(srcBytes);
        const mask = (1n << 64n) - 1n;
        const out = new Array<bigint>(countNum);
        for (let index = 0; index < countNum; index += 1) {
          out[index] = ((oldWords[index] ?? 0n) + scalar * (srcWords[index] ?? 0n)) & mask;
        }
        if (!directGuestWriteSpan(destNum, limbBytes(out))) return false;
        forgetLimbWrite(dest, bytes);
        registers[resultReg] = BigInt(countNum);
        return true;
      }

      function absorbGuestRepeat(step: Record<string, unknown>): boolean {
        if (!guestCore || boundLength <= 0n || boundOrigin < 0n) {
          return false;
        }
        const resultReg = registerIndex(step["Result"]);
        const toReg = registerIndex(step["To"]);
        const valueReg = registerIndex(step["Value"]);
        const countReg = registerIndex(step["Count"]);
        if (resultReg === null || toReg === null || valueReg === null || countReg === null) {
          return false;
        }
        const countRaw = registers[countReg] ?? 0n;
        const width = 1n << 64n;
        const sign = 1n << 63n;
        const rawBits = countRaw & (width - 1n);
        const count = rawBits >= sign ? rawBits - width : rawBits;
        if (count < 0n || count > 268435456n) {
          registers[resultReg] = -22n;
          return true;
        }
        if (count === 0n) {
          registers[resultReg] = 0n;
          return true;
        }
        const to = registers[toReg] ?? 0n;
        if (to < 0n || to % 8n !== 0n) {
          return false;
        }
        const countNum = Number(count);
        if (!Number.isSafeInteger(countNum) || countNum < 1 || countNum > 16777216) {
          return false;
        }
        if (directGuestBoundActive && to <= maxSafeBig) {
          const toNum = Number(to);
          if (directGuestSpanReady(toNum, countNum)) {
            const unit = Number((registers[valueReg] ?? 0n) & 255n);
            const loc0 = directGuestPageLoc(toNum);
            let done = 0;
            while (done < countNum) {
              const loc = loc0 + done;
              const rel = Math.floor(loc / 4096);
              const page = directGuestPageAt(rel);
              if (page === null) return false;
              const off = loc - rel * 4096;
              let take = 4096 - off;
              if (take > countNum - done) take = countNum - done;
              page.page.fill(unit, off, off + take);
              done += take;
            }
            const toByte = to / 8n;
            forgetKeptRange(toByte, countNum);
            forgetReadRange(toByte, toByte + BigInt(countNum));
            registers[resultReg] = count;
            return true;
          }
        }
        return false;
      }

      function absorbGuestCompare(step: Record<string, unknown>): boolean {
        if (!guestCore || boundLength <= 0n || boundOrigin < 0n) {
          return false;
        }
        const resultReg = registerIndex(step["Result"]);
        const leftReg = registerIndex(step["Left"]);
        const rightReg = registerIndex(step["Right"]);
        const countReg = registerIndex(step["Count"]);
        if (resultReg === null || leftReg === null || rightReg === null || countReg === null) {
          return false;
        }
        const countRaw = registers[countReg] ?? 0n;
        const width = 1n << 64n;
        const sign = 1n << 63n;
        const rawBits = countRaw & (width - 1n);
        const count = rawBits >= sign ? rawBits - width : rawBits;
        if (count < 0n || count > 268435456n) {
          registers[resultReg] = -22n;
          return true;
        }
        if (count === 0n) {
          registers[resultReg] = 0n;
          return true;
        }
        const left = registers[leftReg] ?? 0n;
        const right = registers[rightReg] ?? 0n;
        if (left < 0n || right < 0n || left % 8n !== 0n || right % 8n !== 0n) {
          return false;
        }
        const countNum = Number(count);
        if (!Number.isSafeInteger(countNum) || countNum < 1 || countNum > 16777216) {
          return false;
        }
        if (directGuestBoundActive && left <= maxSafeBig && right <= maxSafeBig) {
          const leftNum = Number(left);
          const rightNum = Number(right);
          if (directGuestSpanReady(leftNum, countNum) && directGuestSpanReady(rightNum, countNum)) {
            const leftLoc = directGuestPageLoc(leftNum);
            const rightLoc = directGuestPageLoc(rightNum);
            let done = 0;
            let answer = 0n;
            while (done < countNum) {
              const locL = leftLoc + done;
              const locR = rightLoc + done;
              const relL = Math.floor(locL / 4096);
              const relR = Math.floor(locR / 4096);
              const pageL = directGuestPageAt(relL);
              const pageR = directGuestPageAt(relR);
              if (pageL === null || pageR === null) return false;
              const offL = locL - relL * 4096;
              const offR = locR - relR * 4096;
              let take = 4096 - offL;
              const roomR = 4096 - offR;
              if (roomR < take) take = roomR;
              if (take > countNum - done) take = countNum - done;
              const bytesL = pageL.page;
              const bytesR = pageR.page;
              for (let index = 0; index < take; index += 1) {
                const a = bytesL[offL + index] ?? 0;
                const b = bytesR[offR + index] ?? 0;
                if (a !== b) {
                  answer = a < b ? -1n : 1n;
                  done = countNum;
                  break;
                }
              }
              done += take;
            }
            registers[resultReg] = answer;
            return true;
          }
        }
        return false;
      }

      function absorbGuestSpan(step: Record<string, unknown>): boolean {
        if (!guestCore || !directGuestBoundActive) return false;
        const resultReg = registerIndex(step["Result"]);
        const addressReg = registerIndex(step["Address"]);
        const countReg = registerIndex(step["Count"]);
        const lowReg = registerIndex(step["Low"]);
        const highReg = registerIndex(step["High"]);
        if (resultReg === null || addressReg === null || countReg === null || lowReg === null || highReg === null) return false;
        const count = guestSigned64(registers[countReg] ?? 0n);
        const low = guestSigned64(registers[lowReg] ?? 0n);
        const high = guestSigned64(registers[highReg] ?? 0n);
        if (count < 0n || count > 268435456n || low < 0n || low > 255n || high < 0n || high > 255n) {
          registers[resultReg] = -22n;
          return true;
        }
        if (count === 0n || low > high) {
          registers[resultReg] = 0n;
          return true;
        }
        const address = registers[addressReg] ?? 0n;
        if (address < 0n || address % 8n !== 0n || address > maxSafeBig) return false;
        const countNum = Number(count);
        if (!Number.isSafeInteger(countNum) || countNum < 1) return false;
        const part = directGuestReadSpan(Number(address), countNum);
        if (part === null) return false;
        const lowNum = Number(low);
        const highNum = Number(high);
        let matched = 0;
        while (matched < countNum) {
          const octet = part[matched] ?? 0;
          if (octet < lowNum || octet > highNum) break;
          matched += 1;
        }
        registers[resultReg] = BigInt(matched);
        return true;
      }

      function absorbGuestScan(step: Record<string, unknown>): boolean {
        if (!guestCore || !directGuestBoundActive) return false;
        const resultReg = registerIndex(step["Result"]);
        const addressReg = registerIndex(step["Address"]);
        const countReg = registerIndex(step["Count"]);
        const modeReg = registerIndex(step["Mode"]);
        const stateReg = registerIndex(step["State"]);
        if (resultReg === null || addressReg === null || countReg === null || modeReg === null || stateReg === null) return false;
        const count = guestSigned64(registers[countReg] ?? 0n);
        const mode = guestSigned64(registers[modeReg] ?? 0n);
        const state = guestSigned64(registers[stateReg] ?? 0n);
        if (count < 0n || count > 268435456n || mode < 0n || mode > 7n) {
          registers[resultReg] = -22n;
          return true;
        }
        if (count === 0n) {
          registers[resultReg] = 0n;
          return true;
        }
        const address = registers[addressReg] ?? 0n;
        if (address < 0n || address % 8n !== 0n || address > maxSafeBig) return false;
        const countNum = Number(count);
        if (!Number.isSafeInteger(countNum) || countNum < 1) return false;
        const modeNum = Number(mode);
        if (modeNum !== 0 && modeNum !== 4 && modeNum !== 5 && modeNum !== 6) return false;
        const part = directGuestReadSpan(Number(address), countNum);
        if (part === null) return false;
        let answer = 0n;
        if (modeNum === 0) {
          answer = BigInt(scanCountLines(part));
        } else if (modeNum === 4) {
          answer = BigInt(scanCountOther(part));
        } else if (modeNum === 5) {
          answer = BigInt(scanCountByte(part, Number(state & 0xffn)));
        } else {
          if (state < 0n) return false;
          const findDelim = Number(state & 0xffn);
          const targetBig = state >> 8n;
          if (targetBig < 0n || targetBig > maxSafeBig) return false;
          answer = scanDelimiter(part, findDelim, Number(targetBig));
        }
        registers[resultReg] = answer;
        return true;
      }

      function absorbGuestScanv(step: Record<string, unknown>): boolean {
        if (!guestCore || !directGuestBoundActive) return false;
        const resultReg = registerIndex(step["Result"]);
        const addressReg = registerIndex(step["Address"]);
        const countReg = registerIndex(step["Count"]);
        const stateReg = registerIndex(step["State"]);
        const needleReg = registerIndex(step["Needle"]);
        if (resultReg === null || addressReg === null || countReg === null || stateReg === null || needleReg === null) return false;
        const countRaw = registers[countReg] ?? 0n;
        const count = guestSigned64(countRaw);
        const needle = guestSigned64(registers[needleReg] ?? 0n);
        if (count < 0n || count > 268435456n || needle < 0n || needle > 255n) {
          registers[resultReg] = -22n;
          return true;
        }
        if (count === 0n) {
          registers[resultReg] = 0n;
          return true;
        }
        const address = registers[addressReg] ?? 0n;
        const state = registers[stateReg] ?? 0n;
        if (address < 0n || address % 8n !== 0n || state < 0n || state % 64n !== 0n) return false;
        if (address > maxSafeBig || state > maxSafeBig) return false;
        const countNum = Number(count);
        if (!Number.isSafeInteger(countNum) || countNum < 1) return false;
        const dataEnd = address + count * 8n;
        const stateEnd = state + BigInt(ScanvRoot.Hardware.Cpu.ScanvWords) * 64n;
        if (state < dataEnd && address < stateEnd) {
          registers[resultReg] = -22n;
          return true;
        }
        const stateNum = Number(state);
        const stateBytes = directGuestReadSpan(stateNum, ScanvRoot.Hardware.Cpu.ScanvWords * 8);
        if (stateBytes === null) return false;
        const part = directGuestReadSpan(Number(address), countNum);
        if (part === null) return false;
        const view = new DataView(stateBytes.buffer, stateBytes.byteOffset, stateBytes.byteLength);
        const words: bigint[] = [];
        for (let index = 0; index < ScanvRoot.Hardware.Cpu.ScanvWords; index += 1) {
          words.push(view.getBigUint64(index * 8, true));
        }
        words[11] = needle;
        const outcome = scanvBytes(part, words);
        if (!outcome.ok) {
          registers[resultReg] = BigInt(outcome.status);
          return true;
        }
        const out = new Uint8Array(ScanvRoot.Hardware.Cpu.ScanvWords * 8);
        const outView = new DataView(out.buffer);
        for (let index = 0; index < ScanvRoot.Hardware.Cpu.ScanvWords; index += 1) {
          outView.setBigUint64(index * 8, BigInt.asUintN(64, outcome.state[index] ?? 0n), true);
        }
        if (!directGuestWriteSpan(stateNum, out)) return false;
        const stateByte = state / 8n;
        forgetKeptRange(stateByte, out.length);
        forgetReadRange(stateByte, stateByte + BigInt(out.length));
        registers[resultReg] = 0n;
        return true;
      }

      function absorbArrayIndex(step: Record<string, unknown>): boolean {
        const array = registerIndex(step["Array"]);
        const index = registerIndex(step["Index"]);
        const dest = registerIndex(step["Destination"]);
        const signal = step["Signal"] === true;
        if (array === null || index === null || dest === null || (signal && dest === 1)) {
          return false;
        }
        const base = readRegister(array);
        const length = peekWord(base);
        if (length === null || base <= 0n) {
          return false;
        }
        const subscript = BigInt.asIntN(64, readRegister(index));
        if (subscript < 0n || subscript >= length) {
          if (!signal) {
            return false;
          }
          registers[1] = 1n;
          return true;
        }
        registers[dest] = BigInt.asIntN(64, base + (subscript + 1n) * 64n);
        if (signal) {
          registers[1] = 0n;
        }
        return true;
      }

      /** 监督核允许客核搬运的共享页。和宿主 withinBound 的例外是同一段。 */
      function runBurst(start: number): { readonly cursor: number; readonly executed: number; readonly flush: boolean; readonly stop: string } {
        const steps = program;
        if (steps === null || !Number.isInteger(start) || start < 0) {
          quietFault = `${corePrefix} local execution start is illegal`;
          return { cursor: start, executed: 0, flush: heldQueue.length > 0, stop: "" };
        }
        quiet = true;
        quietFault = "";
        refreshHotWindow();
        clearSpanFast();
        /* 频率不低于 1000 的客核，core() 只是把自己的编号写入寄存器。
           低于 1000 的空转仍把这条交回宿主，好让原来的停车逻辑生效。 */
        let absorbCore = false;
        if (guestCore) {
          const pace = readMetric(1, 6, selfOrdinal);
          absorbCore = pace.kind === "value" && pace.value >= 1000n;
        }
        let cursor = start;
        let executed = 0;
        /*
         * 所有解释突发共用墙钟切片与抢占检查，不再按引导/终端/计时器状态套
         * 条件条数预算。每 128 条（或直循环分段边界）读一次共享抢占字，并检查
         * 1 毫秒切片；到点只返回游标与已执行条数，下一条调度从同一指令边界续跑。
         * 显式 slice 配额仍由 burstLimit 精确限制。
         */
        const insnCap = burstLimit;
        const burstStarted = performance.now();
        const checkStride = 128;
        const hostSliceMs = 1;
        let nextCheckAt = 0;
        /* 这一拍是因为时间或抢占到了才停。已经排上的绘制先留着，呈现时再一次送出。 */
        let yieldSlice = false;
        while (cursor < steps.length && executed < insnCap) {
          if (executed >= nextCheckAt) {
            nextCheckAt = executed + checkStride;
            const words = preemptWords;
            if (
              words !== null
              && selfOrdinal >= 0
              && selfOrdinal < words.length
              && Atomics.load(words, selfOrdinal) !== 0
            ) {
              /* 这一拍已经看见。清掉，避免下一拍在没有新请求时立刻再停。 */
              Atomics.store(words, selfOrdinal, 0);
              yieldSlice = true;
              break;
            }
            if (performance.now() - burstStarted >= hostSliceMs) {
              yieldSlice = true;
              break;
            }
          }
          /*
           * 本地运算不读对象。操作码是小整数�?           * 连续两条以上、下标都合法、又是同一种不改控制流的整数运算时，整段走直循环�?           * 否则仍逐条 applyPacked，失败句子不变�?           */
          const code = cursor < packedOp.length ? (packedOp[cursor] ?? LocalNone) : LocalNone;
          if (code === FusedLoad64 || code === FusedStore64) {
            const data = packedImm[cursor];
            const temp = packedReg[cursor * RegisterStride] ?? RegisterMissing;
            const addBase = (cursor + 1) * RegisterStride;
            const destination = packedReg[addBase] ?? RegisterMissing;
            const left = packedReg[addBase + 1] ?? RegisterMissing;
            const right = packedReg[addBase + 2] ?? RegisterMissing;
            const baseReg = right === temp ? left : right;
            if (typeof data === "bigint" && temp < RegisterCount && destination < RegisterCount && baseReg < RegisterCount) {
              registers[temp] = data;
              registers[destination] = (registers[baseReg] ?? 0n) + data;
              if (applyFastMem(memKind[cursor + 2] ?? 0, cursor + 2) === FastHit) {
                cursor += 3;
                executed += 3;
                continue;
              }
              cursor += 2;
              executed += 2;
              continue;
            }
          }
          if (code !== LocalNone) {
            const width = straightWidth(code);
            if (width !== 0) {
              /* 上界取本拍剩余条数、程序长度、紧凑指令数的最小值。packedOp.length 是指令数，不是槽数组的长度�?*/
              const roomBudget = Math.min(insnCap, executed + checkStride);
              const roomEnd = cursor + (roomBudget - executed);
              const endLimit = Math.min(roomEnd, steps.length, packedOp.length);
              /* 下一条已经不是同一种，最多只有一条，不值得划段�?*/
              if (cursor + 1 < endLimit && (packedOp[cursor + 1] ?? LocalNone) === code) {
                const end = findSameEnd(code, cursor, endLimit, width);
                if (end - cursor >= straightMinCount) {
                  const stopped = runSame(code, cursor, end);
                  /*
                   * stopped 指向还没成功完成的那一条：整段成功时是段尾，失败时是失败编号�?                   * 相减得到的是已经写入的条数，失败那一条本身不计入�?                   * 直循环没收下�?stopped 仍是 cursor 且没有失败，退回逐条�?                   */
                  if (stopped !== cursor || quietFault !== "") {
                    executed += stopped - cursor;
                    cursor = stopped;
                    /* break 跳出的是本拍�?while。失败后不再执行后面的指令�?*/
                    if (quietFault !== "") {
                      break;
                    }
                    continue;
                  }
                }
              }
            }
            /* 单条本地指令不经过 applyPacked 的大分支链，特别是块比较和地址循环里交替出现的 add/xor/or/jnz。 */
            const fastBase = cursor * RegisterStride;
            const fastDest = packedReg[fastBase] ?? RegisterMissing;
            const fastLeft = packedReg[fastBase + 1] ?? RegisterMissing;
            const fastRight = packedReg[fastBase + 2] ?? RegisterMissing;
            if (code === LocalPlace) {
              const data = packedImm[cursor];
              if (fastDest >= RegisterCount || data === undefined || data === null) {
                fail("place register or immediate is illegal");
                break;
              }
              registers[fastDest] = data;
              cursor += 1;
              executed += 1;
              continue;
            }
            if (code === LocalAdd) {
              if (fastDest >= RegisterCount || fastLeft >= RegisterCount || fastRight >= RegisterCount) {
                fail("add register is outside 0 to 7");
                break;
              }
              registers[fastDest] = (registers[fastLeft] ?? 0n) + (registers[fastRight] ?? 0n);
              cursor += 1;
              executed += 1;
              continue;
            }
            if (code === LocalXor || code === LocalOr || code === LocalAnd || code === LocalSub || code === LocalMul) {
              if (fastDest >= RegisterCount || fastLeft >= RegisterCount || fastRight >= RegisterCount) {
                fail("arithmetic register is outside 0 to 7");
                break;
              }
              const lhs = registers[fastLeft] ?? 0n;
              const rhs = registers[fastRight] ?? 0n;
              registers[fastDest] = code === LocalXor ? (lhs ^ rhs)
                : code === LocalOr ? (lhs | rhs)
                  : code === LocalAnd ? (lhs & rhs)
                    : code === LocalSub ? (lhs - rhs)
                      : (lhs * rhs);
              cursor += 1;
              executed += 1;
              continue;
            }
            if (code === LocalEq) {
              if (fastDest >= RegisterCount || fastLeft >= RegisterCount || fastRight >= RegisterCount) {
                fail("eq register is outside 0 to 7");
                break;
              }
              registers[fastDest] = (registers[fastLeft] ?? 0n) === (registers[fastRight] ?? 0n) ? 1n : 0n;
              cursor += 1;
              executed += 1;
              continue;
            }
            if (code === LocalLt || code === LocalLe || code === LocalGt || code === LocalGe) {
              if (fastDest >= RegisterCount || fastLeft >= RegisterCount || fastRight >= RegisterCount) {
                fail("compare register is outside 0 to 7");
                break;
              }
              const lhs = registers[fastLeft] ?? 0n;
              const rhs = registers[fastRight] ?? 0n;
              registers[fastDest] = (code === LocalLt ? lhs < rhs
                : code === LocalLe ? lhs <= rhs
                  : code === LocalGt ? lhs > rhs
                    : lhs >= rhs) ? 1n : 0n;
              cursor += 1;
              executed += 1;
              continue;
            }
            if (code === LocalNot) {
              if (fastDest >= RegisterCount || fastLeft >= RegisterCount) {
                fail("not register is outside 0 to 7");
                break;
              }
              registers[fastDest] = ~(registers[fastLeft] ?? 0n);
              cursor += 1;
              executed += 1;
              continue;
            }
            if (code === LocalShl || code === LocalShr) {
              if (fastDest >= RegisterCount || fastLeft >= RegisterCount || fastRight >= RegisterCount) {
                fail("arithmetic register is outside 0 to 7");
                break;
              }
              const count = registers[fastRight] ?? 0n;
              if (count < 0n || count > 63n) {
                fail("shift count is outside 0 to 63");
                break;
              }
              const value = registers[fastLeft] ?? 0n;
              registers[fastDest] = code === LocalShl ? value << count : value >> count;
              cursor += 1;
              executed += 1;
              continue;
            }
            if (code === LocalLink || code === LocalCall) {
              const at = packedTarget[cursor];
              if (fastDest >= RegisterCount || at === undefined || at === null
                || !Number.isInteger(at) || at < 0 || at >= steps.length) {
                quietFault = `${corePrefix} jump target is outside this program`;
                break;
              }
              registers[fastDest] = BigInt(cursor + 1);
              cursor = at;
              executed += 1;
              continue;
            }
            if (code === LocalJmp || code === LocalRet) {
              if (fastDest >= RegisterCount) {
                quietFault = `${corePrefix} jump is incomplete`;
                break;
              }
              const at = registers[fastDest] ?? 0n;
              if (at < 0n || at >= BigInt(steps.length)) {
                quietFault = `${corePrefix} jump target is outside this program`;
                break;
              }
              cursor = Number(at);
              executed += 1;
              continue;
            }
            if (code === LocalJz || code === LocalJnz) {
              const at = packedTarget[cursor];
              if (fastDest >= RegisterCount || at === undefined || at === null) {
                quietFault = `${corePrefix} jump is incomplete`;
                break;
              }
              const condition = registers[fastDest] ?? 0n;
              const taken = code === LocalJz ? condition === 0n : condition !== 0n;
              if (!taken) {
                cursor += 1;
                executed += 1;
                continue;
              }
              if (!Number.isInteger(at) || at < 0 || at >= steps.length) {
                quietFault = `${corePrefix} jump target is outside this program`;
                break;
              }
              cursor = at;
              executed += 1;
              continue;
            }
            const next = applyPacked(cursor, steps.length);
            if (quietFault !== "") {
              break;
            }
            cursor = next;
            executed += 1;
            continue;
          }
          const mem = cursor < memKind.length ? (memKind[cursor] ?? 0) : 0;
          if (mem !== 0) {
            if (mem === MemCore) {
              if (absorbCore) {
                registers[memReg[cursor] ?? 0] = selfWord;
                cursor += 1;
                executed += 1;
                continue;
              }
            } else if (applyFastMem(mem, cursor) === FastHit) {
              cursor += 1;
              executed += 1;
              continue;
            }
          }
          const step = steps[cursor];
          if (step === undefined) {
            break;
          }
          const op = step["Op"];
          if (typeof op !== "string") {
            break;
          }
          /* 客核心的绘制要留在这一拍里排成一队。场景树和点阵字形仍然当场拒绝。 */
          if (guestCore && op.startsWith("gpu.") && op !== "gpu.accel" && op !== "gpu.present") {
            quietFault = `${corePrefix} privileged instruction`;
            break;
          }
          /* 收紧凑时漏掉的本地操作不能悄悄跳过，否则游标不前进，宿主会反复再发�?*/
          if (op === "aidx" && absorbArrayIndex(step)) {
            cursor += 1;
            executed += 1;
            continue;
          }
          if (isLocalOp(op)) {
            quietFault = `${corePrefix} local instruction is incomplete`;
            break;
          }
          if (absorbFrameLoad(step)) {
            if (quietFault !== "") {
              break;
            }
            cursor += 1;
            executed += 1;
            continue;
          }
          if (absorbScratch(step)) {
            if (quietFault !== "") {
              break;
            }
            cursor += 1;
            executed += 1;
            continue;
          }
          if (absorbDirectGuestMemory(step)) {
            cursor += 1;
            executed += 1;
            continue;
          }
          if (absorbLinear(step)) {
            if (quietFault !== "") {
              break;
            }
            cursor += 1;
            executed += 1;
            continue;
          }
          if (step["Op"] === "move" && absorbGuestMove(step)) {
            cursor += 1;
            executed += 1;
            continue;
          }
          if (step["Op"] === "wxor" && absorbGuestWxor(step)) {
            cursor += 1;
            executed += 1;
            continue;
          }
          if (step["Op"] === "prod" && absorbGuestProd(step)) {
            cursor += 1;
            executed += 1;
            continue;
          }
          if (step["Op"] === "mac" && absorbGuestMac(step)) {
            cursor += 1;
            executed += 1;
            continue;
          }
          if (step["Op"] === "repeat" && absorbGuestRepeat(step)) {
            cursor += 1;
            executed += 1;
            continue;
          }
          if (step["Op"] === "compare" && absorbGuestCompare(step)) {
            cursor += 1;
            executed += 1;
            continue;
          }
          if (step["Op"] === "span" && absorbGuestSpan(step)) {
            cursor += 1;
            executed += 1;
            continue;
          }
          if (step["Op"] === "scan" && absorbGuestScan(step)) {
            cursor += 1;
            executed += 1;
            continue;
          }
          if (step["Op"] === "scanv" && absorbGuestScanv(step)) {
            cursor += 1;
            executed += 1;
            continue;
          }
          if (absorbQuery(step)) {
            if (quietFault !== "") {
              break;
            }
            cursor += 1;
            executed += 1;
            continue;
          }
          if (op === "gpu.accel" && (!readsSix(steps[cursor + 1]) || copiesAccelAside(steps[cursor + 1]))) {
            const capturedAccel = captureAccel(step);
            if (capturedAccel === null) {
              break;
            }
            heldQueue.push(capturedAccel);
            /* 绘制结果没有人读。抄走的那条 or 看到 0，这一帧才能攒成一次提交。 */
            registers[6] = 0n;
            cursor += 1;
            executed += 1;
            continue;
          }
          if (!isQueuedGpu(op)) {
            break;
          }
          const captured = captureQueuedGpu(step, op);
          if (captured === null) {
            break;
          }
          heldQueue.push(captured);
          cursor += 1;
          executed += 1;
        }
        quiet = false;
        if (burstTrace !== 0 && executed > 0) {
          /* B1：一拍一条范围样本，A0 是起始指令号，A1 是执行条数�?*/
          traceSpanEvent(TraceOp.Insn, TraceLayer.Core, selfOrdinal, burstTrace, 0, start, executed);
        }
        const stopped = cursor < steps.length ? steps[cursor]?.["Op"] : undefined;
        const hold = quietFault === "" && typeof stopped === "string" && isMemoryOp(stopped);
        const stop = typeof stopped === "string" ? stopped : "";
        /* 查询和端口不读显卡上的像素。先把队列送出会把设置页切成十几次提交，一帧就要数秒。
           呈现时再一次送出。 */
        const deferGpu = stop === "query" || stop === "xchg" || stop === "inbox"
          || stop === "port.state" || stop === "port.char" || stop === "port.byte"
          || stop === "dwell" || stop === "hertz" || stop === "metric" || stop === "core"
          || stop === "aidx" || stop === "offer" || stop === "carry" || stop === "fill";
        /* 停在绘制指令上仍要先送出，否则这一条会插到已经排好的队列前面。 */
        const keepDrawing = yieldSlice && !stop.startsWith("gpu.");
        clearSpanFast();
        if (quietFault === "" && yieldSlice && stop.length === 0 && !hold) {
          return { cursor, executed, flush: false, stop };
        }
        flushHot();
        dropHot();
        return { cursor, executed, flush: !hold && !deferGpu && !keepDrawing, stop };
      }

      /**
       * 三个下标都在 0 �?7 才继续�?       * 失败语句按原来的单条命令，宿主记录仍能对上同一种错�?       */
      function rejectTriple(destination: number, left: number, right: number, message: string): boolean {
        if (destination >= RegisterCount || left >= RegisterCount || right >= RegisterCount) {
          fail(message);
          return true;
        }
        return false;
      }

      /**
       * 减法、乘除和位运算。先读后写，除零和移位越界不改目的寄存器�?       * 分支顺序与原来的 onArith 相同，无符号除法仍落在最后一支�?       */
      function applyArith(code: number, destination: number, left: number, right: number): void {
        const lhs = readRegister(left);
        const rhs = readRegister(right);
        let result = 0n;
        if (code === LocalSub) {
          result = lhs - rhs;
        } else if (code === LocalMul) {
          result = lhs * rhs;
        } else if (code === LocalDiv || code === LocalMod) {
          if (rhs === 0n) {
            fail("divisor is 0");
            return;
          }
          const quotient = lhs / rhs;
          result = code === LocalDiv ? quotient : lhs - quotient * rhs;
        } else if (code === LocalAnd) {
          result = lhs & rhs;
        } else if (code === LocalOr) {
          result = lhs | rhs;
        } else if (code === LocalXor) {
          result = lhs ^ rhs;
        } else if (code === LocalShl || code === LocalShr) {
          if (rhs < 0n || rhs > 63n) {
            fail("shift count is outside 0 to 63");
            return;
          }
          result = code === LocalShl ? lhs << rhs : lhs >> rhs;
        } else if (rhs <= 0n || lhs < 0n) {
          fail("unsigned division operand is illegal");
          return;
        } else if (code === LocalUdiv) {
          result = lhs / rhs;
        } else {
          result = lhs % rhs;
        }
        registers[destination] = result;
      }

      /** 有序比较写成 0 �?1。目的寄存器在两个操作数都读完之后才写�?*/
      function applyOrder(code: number, destination: number, left: number, right: number): void {
        const lhs = readRegister(left);
        const rhs = readRegister(right);
        let result = false;
        if (code === LocalLt) {
          result = lhs < rhs;
        } else if (code === LocalLe) {
          result = lhs <= rhs;
        } else if (code === LocalGt) {
          result = lhs > rhs;
        } else {
          result = lhs >= rhs;
        }
        registers[destination] = result ? 1n : 0n;
      }

      /**
       * 执行一条已经收紧的本地指令�?       * 成功时返回下一条的编号，跳转则返回目标编号。失败时编号不变，并留下原来的失败语句�?       */
      function applyPacked(cursor: number, length: number): number {
        const code = packedOp[cursor] ?? LocalNone;
        const base = cursor * RegisterStride;
        const destination = packedReg[base] ?? RegisterMissing;
        const left = packedReg[base + 1] ?? RegisterMissing;
        const right = packedReg[base + 2] ?? RegisterMissing;
        if (code === LocalPlace) {
          const data = packedImm[cursor];
          if (destination >= RegisterCount || data === undefined || data === null) {
            fail("place register or immediate is illegal");
            return cursor;
          }
          registers[destination] = data;
          return cursor + 1;
        }
        if (code === LocalAdd) {
          if (rejectTriple(destination, left, right, "add register is outside 0 to 7")) {
            return cursor;
          }
          registers[destination] = readRegister(left) + readRegister(right);
          return cursor + 1;
        }
        if (code === LocalEq) {
          if (rejectTriple(destination, left, right, "eq register is outside 0 to 7")) {
            return cursor;
          }
          registers[destination] = readRegister(left) === readRegister(right) ? 1n : 0n;
          return cursor + 1;
        }
        if (code === LocalNot) {
          if (destination >= RegisterCount || left >= RegisterCount) {
            fail("not register is outside 0 to 7");
            return cursor;
          }
          registers[destination] = ~readRegister(left);
          return cursor + 1;
        }
        if (code === LocalItof || code === LocalFeq || code === LocalFadd || code === LocalFsub || code === LocalFmul || code === LocalFdiv || code === LocalFpow || code === LocalFmod) {
          operandScratch["destination"] = destination;
          operandScratch["left"] = left;
          operandScratch["right"] = right;
          operandScratch["source"] = left;
          if (code === LocalItof) {
            onIntegerToFloat(operandScratch);
          } else if (code === LocalFeq) {
            onFloatEqual(operandScratch);
          } else if (code === LocalFadd) {
            onFloat(operandScratch, "fadd");
          } else if (code === LocalFsub) {
            onFloat(operandScratch, "fsub");
          } else if (code === LocalFmul) {
            onFloat(operandScratch, "fmul");
          } else if (code === LocalFdiv) {
            onFloat(operandScratch, "fdiv");
          } else if (code === LocalFpow) {
            onFloat(operandScratch, "fpow");
          } else {
            onFloat(operandScratch, "fmod");
          }
          if (quietFault !== "") {
            return cursor;
          }
          return cursor + 1;
        }
        if (
          code === LocalSub || code === LocalUdiv || code === LocalUmod || code === LocalMul
          || code === LocalDiv || code === LocalMod || code === LocalAnd || code === LocalOr
          || code === LocalXor || code === LocalShl || code === LocalShr
        ) {
          if (rejectTriple(destination, left, right, "arithmetic register is outside 0 to 7")) {
            return cursor;
          }
          applyArith(code, destination, left, right);
          if (quietFault !== "") {
            return cursor;
          }
          return cursor + 1;
        }
        if (code === LocalLt || code === LocalLe || code === LocalGt || code === LocalGe) {
          if (rejectTriple(destination, left, right, "compare register is outside 0 to 7")) {
            return cursor;
          }
          applyOrder(code, destination, left, right);
          return cursor + 1;
        }
        if (code === LocalJz || code === LocalJnz) {
          const at = packedTarget[cursor];
          if (destination >= RegisterCount || at === undefined || at === null) {
            quietFault = `${corePrefix} jump is incomplete`;
            return cursor;
          }
          const taken = code === LocalJz ? readRegister(destination) === 0n : readRegister(destination) !== 0n;
          if (!taken) {
            return cursor + 1;
          }
          if (!Number.isInteger(at) || at < 0 || at >= length) {
            quietFault = `${corePrefix} jump target is outside this program`;
            return cursor;
          }
          return at;
        }
        if (code === LocalLink || code === LocalCall) {
          const at = packedTarget[cursor];
          if (destination >= RegisterCount || at === undefined || at === null || !Number.isInteger(at) || at < 0 || at >= length) {
            quietFault = `${corePrefix} jump target is outside this program`;
            return cursor;
          }
          registers[destination] = BigInt(cursor + 1);
          return at;
        }
        if (code === LocalJmp || code === LocalRet) {
          if (destination >= RegisterCount) {
            quietFault = `${corePrefix} jump is incomplete`;
            return cursor;
          }
          const at = readRegister(destination);
          if (at < 0n || at >= BigInt(length)) {
            quietFault = `${corePrefix} jump target is outside this program`;
            return cursor;
          }
          return Number(at);
        }
        quietFault = `${corePrefix} local instruction is incomplete`;
        return cursor;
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
        if (address === null || second === null || address < 0 || address % 8 !== 0) {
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
        if (BigInt(address) + BigInt(length) * 8n > BigInt(Machine.LineBits)) {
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
        spanBit = BigInt(address);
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
          if (dst === null || dst < 0 || dst % 8 !== 0) {
            return false;
          }
          const firstBit = finiteInteger(b);
          if (firstBit === null || firstBit < 0 || firstBit % 8 !== 0) {
            return false;
          }
          let secondBit: number | null = null;
          let packed: number | null;
          if (op === 44) {
            secondBit = finiteInteger(c);
            packed = finiteInteger(d);
            if (secondBit === null || secondBit < 0 || secondBit % 8 !== 0) {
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
          dstBit = dst;
          outputBytes = op === 44 ? byteLength : 4;
          buffers = [{ bit: BigInt(firstBit), bytes: new Uint8Array(byteLength), offset: 0 }];
          if (op === 44 && secondBit !== null) {
            buffers.push({ bit: BigInt(secondBit), bytes: new Uint8Array(byteLength), offset: 0 });
          }
        } else if (op === 46) {
          const address = finiteInteger(a);
          const width = finiteInteger(b);
          const height = finiteInteger(c);
          const textureId = finiteInteger(d);
          if (
            address === null || width === null || height === null || textureId === null
            || address < 0 || address % 8 !== 0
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
          if (!Number.isSafeInteger(byteLength) || BigInt(address) + BigInt(byteLength) * 8n > BigInt(Machine.LineBits)) {
            return false;
          }
          buffers = [{ bit: BigInt(address), bytes: new Uint8Array(byteLength), offset: 0 }];
        } else {
          const verticesBit = finiteInteger(a);
          const indicesBit = finiteInteger(b);
          const packed = finiteInteger(c);
          const packed2 = finiteInteger(d);
          if (
            verticesBit === null || indicesBit === null || packed === null || packed2 === null
            || verticesBit < 0 || indicesBit < 0 || verticesBit % 8 !== 0 || indicesBit % 8 !== 0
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
          if (op === 47) {
            if (packed2 < 0 || packed2 > 1048576) {
              return false;
            }
            buffers = [
              { bit: BigInt(verticesBit), bytes: new Uint8Array(vertexBytes), offset: 0 },
              { bit: BigInt(indicesBit), bytes: new Uint8Array(indexBytes), offset: 0 },
            ];
          } else {
            const instanceCount = Math.floor(packed2 / 1048576);
            const textureId = packed2 % 1048576;
            if (instanceCount < 1 || instanceCount > 1048576 || textureId < 0 || textureId >= 1048576) {
              return false;
            }
            const instanceBytes = instanceCount * 24;
            buffers = [
              { bit: BigInt(verticesBit), bytes: new Uint8Array(vertexBytes), offset: 0 },
              { bit: BigInt(indicesBit), bytes: new Uint8Array(indexBytes), offset: 0 },
              {
                bit: BigInt(indicesBit) + BigInt(indexBytes) * 8n,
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
          if (!inKeyRing && !inSharedWord) {
            const directByte = directRamOctet(key);
            if (directByte !== undefined) {
              const runStart = spanAt;
              const directRun: number[] = [directByte];
              spanAt += 1;
              while (spanAt < spanExpected && spanAt - runStart < StreamChunkBytes) {
                const currentBit = spanBit + BigInt(spanAt) * 8n;
                if (currentBit >= SharedKeyRing && currentBit < SharedKeyRingEnd) {
                  break;
                }
                if (touchesSharedFirmware(currentBit, 8n)) {
                  break;
                }
                const next = directRamOctet(currentBit / 8n);
                if (next === undefined) {
                  break;
                }
                directRun.push(next);
                spanAt += 1;
              }
              let chunk: Uint8Array;
              try {
                chunk = new Uint8Array(directRun.length);
              } catch {
                finishSpan(false, `${corePrefix} font memory access failed`);
                return;
              }
              for (let index = 0; index < directRun.length; index += 1) {
                chunk[index] = directRun[index] ?? 0;
              }
              fontChunks.push(chunk);
              continue;
            }
          }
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
          if (!inKeyRing && !inSharedWord) {
            const directByte = directRamOctet(key);
            if (directByte !== undefined) {
              bytes[spanAt] = directByte;
              spanAt += 1;
              continue;
            }
          }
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

      /** 一条已经填好整数、准备离开核心的访问。主板按 tag 解释，不看客指令名�?*/
      interface AccessWire {
        readonly tag: number;
        readonly opcode: number;
        readonly address: bigint;
        readonly data: bigint;
        readonly a: number;
        readonly b: number;
        readonly c: number;
        readonly d: number;
      }

      /** 主板把结果送回来之后，核心按这份记录写寄存器和缓存�?*/
      interface AccessMeta {
        readonly apply: "load" | "store" | "port" | "inbox" | "query";
        readonly register: number;
        readonly found: number;
        readonly frameStore: bigint | null;
        readonly frameLoad: boolean;
        readonly querySeat: number;
        readonly queryField: number;
        readonly queryIndex: number;
        readonly queryLive: boolean;
        readonly dropStart: bigint | null;
        readonly dropCount: number;
        readonly loadBit: bigint | null;
        readonly loadBits: number;
      }

      interface AccessBuilt {
        readonly wire: AccessWire;
        readonly meta: AccessMeta;
      }

      type AccessBuild =
        | { readonly kind: "item"; readonly built: AccessBuilt }
        | { readonly kind: "stop" }
        | { readonly kind: "fault"; readonly message: string; readonly hostFault: string };

      /**
       * 一次出核心访问还没回答 CPU�?       * 中间可以先吸收一段，再送一批主板命令。失败时游标停在那一条�?       */
      interface AccessJob {
        readonly origin: number;
        readonly end: number;
        cursor: number;
        readonly checkBound: boolean;
        metas: AccessMeta[];
        runStart: number;
        nextCursor: number;
        faultAfter: string;
        hostAfter: string;
      }

      let accessJob: AccessJob | null = null;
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

      function accessBits(opcode: number): number {
        if (opcode === 1 || opcode === 2) {
          return 1;
        }
        if (opcode === 3 || opcode === 4) {
          return 8;
        }
        if (opcode === 5 || opcode === 6) {
          return 16;
        }
        if (opcode === 7 || opcode === 8 || opcode === 11 || opcode === 12) {
          return 32;
        }
        if (opcode === 9 || opcode === 10 || opcode === 13 || opcode === 14) {
          return 64;
        }
        return 0;
      }

      /** 监督核不检查。位数为 0 的操作码也算越界，与 CPU 线程�?withinBound 一致�?*/
      function hitsBound(address: bigint, bits: number, checkBound: boolean): boolean {
        if (!checkBound) {
          return false;
        }
        if (bits < 1) {
          return true;
        }
        return outsideBound(address, BigInt(bits));
      }

      function blankMeta(apply: AccessMeta["apply"], register: number): AccessMeta {
        return {
          apply,
          register,
          found: -1,
          frameStore: null,
          frameLoad: false,
          querySeat: 0,
          queryField: 0,
          queryIndex: 0,
          queryLive: false,
          dropStart: null,
          dropCount: 0,
          loadBit: null,
          loadBits: 0,
        };
      }

      function wireOf(tag: number, opcode: number, address: bigint, data: bigint, a: number, b: number, c: number, d: number): AccessWire {
        return { tag, opcode, address, data, a, b, c, d };
      }

      function buildMemory(step: Record<string, unknown>, checkBound: boolean): AccessBuild {
        const op = step["Op"];
        const writing = op === "store" || op === "sti";
        const incomplete = `${corePrefix} ${writing ? "Store" : "Load"} command is incomplete`;
        const opcode = step["Opcode"];
        if (typeof opcode !== "number") {
          return { kind: "fault", message: incomplete, hostFault: "" };
        }
        let address: bigint;
        if (op === "load" || op === "store") {
          const direct = step["Address"];
          if (typeof direct !== "bigint") {
            return { kind: "fault", message: incomplete, hostFault: "" };
          }
          address = direct;
        } else {
          const pointer = registerIndex(step["Address"]);
          if (pointer === null) {
            return { kind: "fault", message: `${corePrefix} indirect address register is outside 0 to 7`, hostFault: "" };
          }
          address = readRegister(pointer);
        }
        const register = registerIndex(step["Register"]);
        if (register === null) {
          return { kind: "fault", message: incomplete, hostFault: "" };
        }
        const bits = accessBits(opcode);
        if (hitsBound(address, bits, checkBound)) {
          return { kind: "fault", message: `${address.toString()}+${String(bits)} len=${program === null ? "-1" : String(program.length)}`, hostFault: "bound" };
        }
        const data = writing ? readRegister(register) : 0n;
        if (writing) {
          clearSpanFast();
          const widthBytes = Math.max(1, Math.ceil(accessBits(opcode) / 8));
          const base = address / 8n;
          forgetKeptRange(base, widthBytes);
          forgetReadRange(base, base + BigInt(widthBytes));
        }
        const frame = isFrameWord(address) && opcode === (writing ? Store64 : Load64);
        const meta = blankMeta(writing ? "store" : "load", register);
        return {
          kind: "item",
          built: {
            wire: wireOf(AccessExec, opcode, address, data, 0, 0, 0, 0),
            meta: {
              ...meta,
              frameStore: writing && frame ? data : null,
              frameLoad: !writing && frame,
              loadBit: writing ? null : address,
              loadBits: writing ? 0 : bits,
            },
          },
        };
      }

      function buildQuery(step: Record<string, unknown>): AccessBuild {
        const destination = registerIndex(step["Register"]);
        const seatRegister = registerIndex(step["Seat"]);
        const fieldRegister = registerIndex(step["Field"]);
        const indexRegister = registerIndex(step["Index"]);
        if (destination === null || seatRegister === null || fieldRegister === null || indexRegister === null) {
          return { kind: "fault", message: `${corePrefix} query command is incomplete`, hostFault: "" };
        }
        const seat = readNumber(seatRegister);
        const field = readNumber(fieldRegister);
        const index = readNumber(indexRegister);
        if (seat === null || field === null || index === null) {
          return { kind: "fault", message: `${corePrefix} query command integer is out of range`, hostFault: "" };
        }
        /* 座位 1 的标识在 CPU 线程。停在这里，让原来的单条路径去答�?*/
        if (seat === 1) {
          return { kind: "stop" };
        }
        if (guestCore) {
          return { kind: "fault", message: "", hostFault: "guest" };
        }
        let count = 1;
        if (charQuery(seat, field)) {
          count = 32;
          if (seat === 5) {
            const room = 64 - (index % 64);
            if (room < count) {
              count = room;
            }
          }
        }
        const meta = blankMeta("query", destination);
        return {
          kind: "item",
          built: {
            wire: wireOf(AccessQuery, 0, 0n, 0n, seat, field, index, count),
            meta: {
              ...meta,
              querySeat: seat,
              queryField: field,
              queryIndex: index,
              queryLive: liveQuery(seat, field),
            },
          },
        };
      }

      function buildFill(step: Record<string, unknown>, checkBound: boolean): AccessBuild {
        if (guestCore) {
          return { kind: "fault", message: "", hostFault: "guest" };
        }
        const destination = registerIndex(step["Destination"]);
        const index = registerIndex(step["Port"]);
        const addressRegister = registerIndex(step["Address"]);
        const countRegister = registerIndex(step["Count"]);
        if (destination === null || index === null || addressRegister === null || countRegister === null) {
          return { kind: "fault", message: `${corePrefix} carry command is incomplete`, hostFault: "" };
        }
        const address = readRegister(addressRegister);
        const countWord = readRegister(countRegister);
        if (address < 0n || address % 8n !== 0n) {
          return { kind: "fault", message: "", hostFault: "fill-align" };
        }
        if (countWord < 0n || countWord > 268435456n) {
          return { kind: "fault", message: "", hostFault: "fill-length" };
        }
        const count = Number(countWord);
        if (count > 0 && hitsBound(address, count * 8, checkBound)) {
          return { kind: "fault", message: `${address.toString()}+${String(count * 8)}`, hostFault: "bound" };
        }
        const portNumber = readNumber(index);
        if (portNumber === null) {
          return { kind: "fault", message: `${corePrefix} carry command integer is out of range`, hostFault: "" };
        }
        return {
          kind: "item",
          built: {
            wire: wireOf(AccessFill, 0, address, 0n, portNumber, 0, count, 0),
            meta: blankMeta("port", destination),
          },
        };
      }

      function buildCarry(step: Record<string, unknown>, checkBound: boolean): AccessBuild {
        if (guestCore) {
          return { kind: "fault", message: "", hostFault: "guest" };
        }
        const destination = registerIndex(step["Destination"]);
        const index = registerIndex(step["Port"]);
        const handleRegister = registerIndex(step["Handle"]);
        const offsetRegister = registerIndex(step["Offset"]);
        const addressRegister = registerIndex(step["Address"]);
        const countRegister = registerIndex(step["Count"]);
        if (destination === null || index === null || handleRegister === null || offsetRegister === null || addressRegister === null || countRegister === null) {
          return { kind: "fault", message: `${corePrefix} fill command is incomplete`, hostFault: "" };
        }
        const address = readRegister(addressRegister);
        const countWord = readRegister(countRegister);
        if (address < 0n || address % 8n !== 0n) {
          return { kind: "fault", message: "", hostFault: "carry-align" };
        }
        if (countWord < 0n || countWord > 268435456n) {
          return { kind: "fault", message: "", hostFault: "carry-length" };
        }
        const count = Number(countWord);
        if (count > 0 && hitsBound(address, count * 8, checkBound)) {
          return { kind: "fault", message: `${address.toString()}+${String(count * 8)}`, hostFault: "bound" };
        }
        const portNumber = readNumber(index);
        const handle = readNumber(handleRegister);
        const offset = readOffset(offsetRegister);
        if (portNumber === null || handle === null || offset === null) {
          return { kind: "fault", message: `${corePrefix} fill command integer is out of range`, hostFault: "" };
        }
        return {
          kind: "item",
          built: {
            wire: wireOf(AccessCarry, 0, address, 0n, portNumber, handle, offset, count),
            meta: blankMeta("port", destination),
          },
        };
      }

      function buildOffer(step: Record<string, unknown>, checkBound: boolean): AccessBuild {
        if (guestCore) {
          return { kind: "fault", message: "", hostFault: "guest" };
        }
        const destination = registerIndex(step["Destination"]);
        const index = registerIndex(step["Port"]);
        const requestRegister = registerIndex(step["Request"]);
        const lengthRegister = registerIndex(step["Length"]);
        const replyRegister = registerIndex(step["Reply"]);
        const limitRegister = registerIndex(step["Limit"]);
        if (destination === null || index === null || requestRegister === null || lengthRegister === null || replyRegister === null || limitRegister === null) {
          return { kind: "fault", message: `${corePrefix} offer command is incomplete`, hostFault: "" };
        }
        const request = readRegister(requestRegister);
        const reply = readRegister(replyRegister);
        const lengthWord = readRegister(lengthRegister);
        const limitWord = readRegister(limitRegister);
        if (request < 0n || request % 8n !== 0n || reply < 0n || reply % 8n !== 0n) {
          return { kind: "fault", message: "", hostFault: "offer-align" };
        }
        if (lengthWord < 0n || lengthWord > 268435456n || limitWord < 0n || limitWord > 268435456n) {
          return { kind: "fault", message: "", hostFault: "offer-length" };
        }
        const length = Number(lengthWord);
        const limit = Number(limitWord);
        if (length > 0 && hitsBound(request, length * 8, checkBound)) {
          return { kind: "fault", message: `${request.toString()}+${String(length * 8)}`, hostFault: "bound" };
        }
        if (limit > 0 && hitsBound(reply, limit * 8, checkBound)) {
          return { kind: "fault", message: `${reply.toString()}+${String(limit * 8)}`, hostFault: "bound" };
        }
        const portNumber = readNumber(index);
        if (portNumber === null) {
          return { kind: "fault", message: `${corePrefix} offer command integer is out of range`, hostFault: "" };
        }
        return {
          kind: "item",
          built: {
            wire: wireOf(AccessOffer, 0, request, reply, portNumber, length, limit, 0),
            meta: blankMeta("port", destination),
          },
        };
      }

      function buildExchange(step: Record<string, unknown>): AccessBuild {
        if (selfOrdinal === 0) {
          const seen = (globalThis as { __xBuild?: number }).__xBuild ?? 0;
          if (seen < 4 && cpu !== null) {
            (globalThis as { __xBuild?: number }).__xBuild = seen + 1;
            cpu.postMessage({ kind: "boot-mark", name: "x-build-" + String(seen) });
          }
        }
        if (guestCore) {
          return { kind: "fault", message: "", hostFault: "guest" };
        }
        const index = registerIndex(step["Port"]);
        const direction = registerIndex(step["Direction"]);
        const data = registerIndex(step["Data"]);
        if (index === null || direction === null || data === null) {
          return { kind: "fault", message: `${corePrefix} exchange command is incomplete`, hostFault: "" };
        }
        const portNumber = readNumber(index);
        const directionNumber = readNumber(direction);
        const word = readU64(data);
        if (portNumber === null || directionNumber === null || word === null) {
          return { kind: "fault", message: `${corePrefix} exchange command integer is out of range`, hostFault: "" };
        }
        const meta = blankMeta("port", data);
        if (directionNumber === 2 && word % 8n === 0n) {
          return {
            kind: "item",
            built: {
              wire: wireOf(AccessExchange, 0, 0n, word, portNumber, directionNumber, 0, 0),
              meta: { ...meta, dropStart: word / 8n, dropCount: 40 },
            },
          };
        }
        return {
          kind: "item",
          built: {
            wire: wireOf(AccessExchange, 0, 0n, word, portNumber, directionNumber, 0, 0),
            meta,
          },
        };
      }

      function buildInbox(step: Record<string, unknown>): AccessBuild {
        if (guestCore) {
          return { kind: "fault", message: "", hostFault: "guest" };
        }
        const found = registerIndex(step["Found"]);
        const value = registerIndex(step["Value"]);
        if (found === null || value === null) {
          return { kind: "fault", message: `${corePrefix} inbox command is incomplete`, hostFault: "" };
        }
        const meta = blankMeta("inbox", value);
        return {
          kind: "item",
          built: {
            wire: wireOf(AccessInbox, 0, 0n, 0n, 0, 0, 0, 0),
            meta: { ...meta, found },
          },
        };
      }

      function buildPortRead(step: Record<string, unknown>, tag: number, incomplete: string, range: string): AccessBuild {
        if (guestCore) {
          return { kind: "fault", message: "", hostFault: "guest" };
        }
        const destination = registerIndex(step["Destination"]);
        const index = registerIndex(step["Port"]);
        const offset = tag === AccessPortState ? null : registerIndex(step["Offset"]);
        const field = tag === AccessPortByte ? registerIndex(step["Field"]) : null;
        if (destination === null || index === null || (tag !== AccessPortState && offset === null) || (tag === AccessPortByte && field === null)) {
          return { kind: "fault", message: `${corePrefix} ${incomplete}`, hostFault: "" };
        }
        const portNumber = readNumber(index);
        const offsetNumber = offset === null ? 0 : readNumber(offset);
        const fieldNumber = field === null ? 0 : readNumber(field);
        if (portNumber === null || offsetNumber === null || fieldNumber === null) {
          return { kind: "fault", message: `${corePrefix} ${range}`, hostFault: "" };
        }
        return {
          kind: "item",
          built: {
            wire: wireOf(tag, 0, 0n, 0n, portNumber, fieldNumber, offsetNumber, 0),
            meta: blankMeta("port", destination),
          },
        };
      }

      /** 把一条没被吸收的指令收成主板批的一项。座�?1 的查询和停机类指令返�?stop�?*/
      function buildAccessItem(step: Record<string, unknown>, checkBound: boolean): AccessBuild {
        const op = step["Op"];
        if (op === "load" || op === "store" || op === "ldi" || op === "sti") {
          return buildMemory(step, checkBound);
        }
        if (op === "query") {
          return buildQuery(step);
        }
        if (op === "inbox") {
          return buildInbox(step);
        }
        if (op === "xchg") {
          return buildExchange(step);
        }
        if (op === "fill") {
          return buildFill(step, checkBound);
        }
        if (op === "carry") {
          return buildCarry(step, checkBound);
        }
        if (op === "offer") {
          return buildOffer(step, checkBound);
        }
        if (op === "port.state") {
          return buildPortRead(step, AccessPortState, "port state command is incomplete", "port ordinal is out of range");
        }
        if (op === "port.char") {
          return buildPortRead(step, AccessPortChar, "device id command is incomplete", "device id integer is out of range");
        }
        if (op === "port.byte") {
          return buildPortRead(step, AccessPortByte, "device field command is incomplete", "device field integer is out of range");
        }
        return { kind: "stop" };
      }

      /** 键盘环里这一拍改过的字节。相邻的空洞用本核心已经有的值补上，一次送给主板�?*/
      function collectKeyRingSpans(): { address: bigint; bytes: Uint8Array }[] {
        const keys: bigint[] = [];
        for (const key of keyRingDirty) {
          if (keptOctets.has(key)) {
            keys.push(key);
          }
        }
        if (keys.length === 0) {
          keyRingDirty.clear();
          return [];
        }
        keys.sort((left, right): number => (left < right ? -1 : left > right ? 1 : 0));
        const spans: { address: bigint; bytes: Uint8Array }[] = [];
        let index = 0;
        while (index < keys.length) {
          const origin = keys[index];
          if (origin === undefined) {
            break;
          }
          let end = origin;
          let scan = index;
          while (scan < keys.length) {
            const key = keys[scan];
            if (key === undefined || key - end > 64n || end - origin >= 4096n) {
              break;
            }
            let filled = true;
            for (let step = end; step < key; step += 1n) {
              if (!keptOctets.has(step)) {
                filled = false;
                break;
              }
            }
            if (!filled && key !== end) {
              break;
            }
            end = key + 1n;
            while (scan < keys.length && keys[scan] !== undefined && (keys[scan] ?? 0n) < end) {
              scan += 1;
            }
          }
          const count = Number(end - origin);
          if (!Number.isSafeInteger(count) || count < 1) {
            break;
          }
          const bytes = new Uint8Array(count);
          for (let step = 0; step < count; step += 1) {
            bytes[step] = keptOctets.get(origin + BigInt(step)) ?? 0;
          }
          spans.push({ address: origin * 8n, bytes });
          index = scan;
        }
        return spans;
      }

      /** 次数已经可见。立刻把环送给主板，不等这一段突发结束。结果回来时突发还在跑，不要把它当成突发的收尾�?*/
      function publishKeyRingEager(): void {
        if (ringPublish || ringEager || depositActive || keyRingDirty.size === 0) {
          return;
        }
        const boardPort = board;
        if (boardPort === null) {
          return;
        }
        const spans = collectKeyRingSpans();
        if (spans.length === 0) {
          return;
        }
        keyRingDirty.clear();
        ringEager = true;
        if (spans.length === 1) {
          const one = spans[0];
          if (one !== undefined) {
            boardPort.postMessage({ kind: "store-span", address: one.address, bytes: one.bytes });
          }
          return;
        }
        const addresses: bigint[] = [];
        const parts: Uint8Array[] = [];
        for (const item of spans) {
          addresses.push(item.address);
          parts.push(item.bytes);
        }
        boardPort.postMessage({ kind: "store-spans", addresses, parts });
      }

      function finishAccess(ok: boolean, message: string, hostFault: string): void {
        if (selfOrdinal !== 0) traceInstant(TraceOp.HostEvent, TraceLayer.Host, selfOrdinal, 62, 0);
        if (ok && keyRingDirty.size > 0 && !ringPublish && !depositActive) {
          const boardPort = board;
          const spans = collectKeyRingSpans();
          if (boardPort !== null && spans.length > 0) {
            traceInstant(TraceOp.HostEvent, TraceLayer.Host, selfOrdinal, 63, 0);
            ringFinish = { ok, message, hostFault };
            ringPublish = true;
            if (spans.length === 1) {
              const one = spans[0];
              if (one !== undefined) {
                boardPort.postMessage({ kind: "store-span", address: one.address, bytes: one.bytes });
              }
            } else {
              const addresses: bigint[] = [];
              const parts: Uint8Array[] = [];
              for (const item of spans) {
                addresses.push(item.address);
                parts.push(item.bytes);
              }
              boardPort.postMessage({ kind: "store-spans", addresses, parts });
            }
            return;
          }
        }
        const job = accessJob;
        if (job !== null) {
          emitAccessTrace();
        }
        accessJob = null;
        const port = cpu;
        if (job === null || port === null) {
          return;
        }
        const sawKey = accessSawKey;
        accessSawKey = false;
        port.postMessage({
          kind: "access",
          ok,
          cursor: job.cursor,
          executed: job.cursor - job.origin,
          message,
          hostFault,
          key: sawKey,
        });
      }

      function postAccessBatch(port: MessagePort, wires: readonly AccessWire[]): void {
        const tag = new Uint8Array(wires.length);
        const opcode = new Uint8Array(wires.length);
        const address: bigint[] = [];
        const data: bigint[] = [];
        const a: number[] = [];
        const b: number[] = [];
        const c: number[] = [];
        const d: number[] = [];
        let index = 0;
        for (const wire of wires) {
          tag[index] = wire.tag;
          opcode[index] = wire.opcode;
          address.push(wire.address);
          data.push(wire.data);
          a.push(wire.a);
          b.push(wire.b);
          c.push(wire.c);
          d.push(wire.d);
          index += 1;
        }
        accessBatchStart = performance.now();
        port.postMessage({ kind: "access-batch", tag, opcode, address, data, a, b, c, d });
      }

      /**
       * 先做还能留在核心里的前缀，再把连续的出核心访问收成一条主板消息�?       * 吸收会改缓存的指令把这一条主板消息截断，成功之后再继续，失败时后面的不做�?       */
      /** 地址落在哪一段可缓存窗口里。窗口末址是开区间，不在任何窗口时�?null�?*/
      function regionEnd(address: bigint): bigint | null {
        if (address >= KeptLow && address < KeptLowEnd) {
          return KeptLowEnd;
        }
        if (address >= KeptStack && address < KeptStackEnd) {
          return KeptStackEnd;
        }
        if (address >= KeptHeap && address < KeptHeapEnd) {
          return KeptHeapEnd;
        }
        if (address >= KeptSp && address < KeptSpEnd) {
          return KeptSpEnd;
        }
        if (address >= KeptHeapPtr && address < KeptHeapPtrEnd) {
          return KeptHeapPtrEnd;
        }
        if (address >= KeptStatic && address < KeptStaticEnd) {
          return KeptStaticEnd;
        }
        if (address >= KeptTable && address < KeptTableEnd) {
          return KeptTableEnd;
        }
        if (address >= KeptMeta && address < KeptMetaEnd) {
          return KeptMetaEnd;
        }
        if (address >= KeptNas && address < KeptNasEnd) {
          return KeptNasEnd;
        }
        if (KeptGrid !== 0n && address >= KeptGrid && address < KeptGridEnd) {
          return KeptGridEnd;
        }
        return null;
      }

      /**
       * 这条读的字节还不在本核心。缺页只把当前这�?2MB 颗粒里剩下的字节要来�?       * 颗粒是一�?Tick 通道，一份落在同一颗里的数据一次就能到。不把后面的颗粒，也不把消息上限，一起拉进来�?       * 调用方已经给出长度的搬运仍按那个长度送，上限只负责截断和加倍�?       * 不盖共享标志，也不越过窗口和这颗核心的界。取不到时返�?null，调用方仍按一条访存送出�?       */
      function wantPrime(step: Record<string, unknown>, checkBound: boolean): { readonly bit: bigint; readonly length: number } | null {
        const op = step["Op"];
        if (op !== "load" && op !== "ldi") {
          return null;
        }
        const opcode = step["Opcode"];
        if (typeof opcode !== "number") {
          return null;
        }
        const width = linearWidth(opcode);
        if (width === 0) {
          return null;
        }
        let address: bigint;
        if (op === "load") {
          const direct = step["Address"];
          if (typeof direct !== "bigint") {
            return null;
          }
          address = direct;
        } else {
          const pointer = registerIndex(step["Address"]);
          if (pointer === null) {
            return null;
          }
          address = readRegister(pointer);
        }
        if (address < 0n || address % 8n !== 0n || isFrameWord(address)) {
          return null;
        }
        const spanBits = BigInt(width * 8);
        if (touchesSharedFirmware(address, spanBits)) {
          return null;
        }
        if (checkBound && outsideBound(address, spanBits)) {
          return null;
        }
        const limitInRegion = regionEnd(address);
        let limit = limitInRegion;
        if (limit === null) {
          if (!guestCore || boundLength < 0n || address < boundOrigin) {
            return null;
          }
          const boundEnd = boundOrigin + boundLength;
          if (address >= boundEnd) {
            return null;
          }
          limit = boundEnd;
        }
        const last = address + BigInt((width - 1) * 8);
        if (last >= limit) {
          return null;
        }
        if (address < ScratchLimit && last >= ScratchBase) {
          return null;
        }
        const base = address / 8n;
        let missing = false;
        for (let index = 0; index < width; index += 1) {
          const key = base + BigInt(index);
          if (!keptOctets.has(key) && !hasRead(key)) {
            missing = true;
          }
        }
        if (!missing) {
          return null;
        }
        let room = Number((limit - address) / 8n);
        if (!Number.isSafeInteger(room) || room < width) {
          return null;
        }
        if (checkBound && boundLength >= 0n) {
          const fit = Number((boundOrigin + boundLength - address) / 8n);
          if (!Number.isSafeInteger(fit) || fit < width) {
            return null;
          }
          if (fit < room) {
            room = fit;
          }
        }
        const granule = BigInt(UnitSizeBytes);
        const octet = address / 8n;
        const granuleEnd = (octet / granule + 1n) * granule;
        let ahead = Number(granuleEnd - octet);
        if (!Number.isSafeInteger(ahead) || ahead < width) {
          ahead = room;
        }
        if (ahead > room) {
          ahead = room;
        }
        const PrimeBaseBytes = 65536;
        const PrimeMaxBytes = 1048576;
        let cap = PrimeBaseBytes;
        for (let index = primeHints.length - 1; index >= 0; index -= 1) {
          const hint = primeHints[index];
          if (hint?.end === address) {
            const grown = hint.length * 2;
            cap = grown > PrimeMaxBytes ? PrimeMaxBytes : grown;
            primeHints.splice(index, 1);
            break;
          }
        }
        const length = ahead < cap ? ahead : cap;
        if (length < width) {
          return null;
        }
        while (primeHints.length >= 8) {
          primeHints.shift();
        }
        primeHints.push({ end: address + BigInt(length) * 8n, length });
        return { bit: address, length };
      }

      function pumpAccess(): void {
        const job = accessJob;
        const steps = program;
        if (job === null || steps === null) {
          finishAccess(false, `${corePrefix} local instruction is incomplete`, "");
          return;
        }
        quietFault = "";
        while (job.cursor < job.end) {
          const step = steps[job.cursor];
          if (step === undefined) {
            finishAccess(true, "", "");
            return;
          }
          if (!job.checkBound && takeSupervisorFrame(step)) {
            if (quietFault !== "") {
              finishAccess(false, quietFault, "");
              return;
            }
            job.cursor += 1;
            continue;
          }
          if (absorbFrameLoad(step) || absorbScratch(step) || absorbLinear(step) || absorbQuery(step)) {
            if (quietFault !== "") {
              finishAccess(false, quietFault, "");
              return;
            }
            if (primeBlock === job.cursor) {
              primeBlock = -1;
            }
            job.cursor += 1;
            continue;
          }
          if (job.cursor !== primeBlock) {
            const prime = wantPrime(step, job.checkBound);
            if (prime !== null && !spanActive && !depositActive && linearPrime === null) {
              const boardPort = board;
              if (boardPort !== null) {
                linearPrime = prime;
                boardPort.postMessage({ kind: "load-span", address: prime.bit, length: prime.length });
                return;
              }
            }
          }
          const first = buildAccessItem(step, job.checkBound);
          if (first.kind === "stop") {
            finishAccess(true, "", "");
            return;
          }
          if (first.kind === "fault") {
            finishAccess(false, first.message, first.hostFault);
            return;
          }
          const wires: AccessWire[] = [first.built.wire];
          const metas: AccessMeta[] = [first.built.meta];
          let scan = job.cursor + 1;
          let faultAfter = "";
          let hostAfter = "";
          while (scan < job.end) {
            const ahead = steps[scan];
            if (ahead === undefined) {
              break;
            }
            if (predictAbsorb(ahead, job.checkBound) !== "leave") {
              break;
            }
            const built = buildAccessItem(ahead, job.checkBound);
            if (built.kind === "stop") {
              break;
            }
            if (built.kind === "fault") {
              faultAfter = built.message;
              hostAfter = built.hostFault;
              break;
            }
            wires.push(built.built.wire);
            metas.push(built.built.meta);
            scan += 1;
          }
          const boardPort = board;
          if (boardPort === null) {
            const missing = wires[0]?.tag === AccessQuery ? `${corePrefix} query command is incomplete` : `${corePrefix} load command is incomplete`;
            finishAccess(false, missing, "");
            return;
          }
          job.metas = metas;
          job.runStart = job.cursor;
          job.nextCursor = scan;
          job.faultAfter = faultAfter;
          job.hostAfter = hostAfter;
          /* 队列空时方向 2 不进主板。让出一次，固件的空 poll 才不会占住宿主线程�?*/
          const only = wires[0];
          const onlyMeta = metas[0];
          if (
            wires.length === 1
            && only !== undefined
            && onlyMeta !== undefined
            && only.tag === AccessExchange
            && only.b === 2
            && MetricPageRoot.Hardware.Motherboard.keyAttentionAttached()
            && !MetricPageRoot.Hardware.Motherboard.keyAttention()
          ) {
            if (job.faultAfter !== "" || job.hostAfter !== "") {
              applyAccessMeta(onlyMeta, -1n, 0, null);
              job.cursor = job.nextCursor;
              finishAccess(false, job.faultAfter, job.hostAfter);
              return;
            }
            /* 推迟的这一拍里键可能已经进队。先写上 -1 再让出，这次按键就会留在队列里没人取�?*/
            emptyPollResume = (): void => {
              if (MetricPageRoot.Hardware.Motherboard.keyAttention()) {
                postAccessBatch(boardPort, wires);
                return;
              }
              applyAccessMeta(onlyMeta, -1n, 0, null);
              job.cursor = job.nextCursor;
              pumpAccess();
            };
            if (selfOrdinal === 0 && cpu !== null) {
              const seen = (globalThis as { __xEmpty?: number }).__xEmpty ?? 0;
              if (seen < 4) {
                (globalThis as { __xEmpty?: number }).__xEmpty = seen + 1;
                cpu.postMessage({ kind: "boot-mark", name: "x-empty-" + String(seen) });
              }
            }
            scheduleEmptyPoll();
            return;
          }
          postAccessBatch(boardPort, wires);
          return;
        }
        finishAccess(true, "", "");
      }

      function spanAtItem(record: Record<string, unknown>, itemIndex: number): readonly bigint[] | null {
        const at = record["spanAt"];
        const list = record["spanList"];
        if (!Array.isArray(at) || !Array.isArray(list)) {
          return null;
        }
        for (let index = 0; index < at.length; index += 1) {
          if (at[index] !== itemIndex) {
            continue;
          }
          const span: unknown = list[index];
          if (!Array.isArray(span)) {
            return null;
          }
          const values: bigint[] = [];
          for (const item of span) {
            if (typeof item !== "bigint") {
              return null;
            }
            values.push(item);
          }
          return values;
        }
        return null;
      }

      function applyAccessMeta(meta: AccessMeta, value: bigint, found: number, span: readonly bigint[] | null): void {
        if (meta.frameStore !== null) {
          frameWord = meta.frameStore;
        }
        if (meta.apply === "store") {
          return;
        }
        if (meta.apply === "load") {
          registers[meta.register] = value;
          if (meta.frameLoad) {
            frameWord = value;
          }
          /* 非共享的整字留下。设置页下一帧读同一行表就不必再问主板。 */
          if (meta.loadBits === 64 && meta.loadBit !== null && !touchesSharedFirmware(meta.loadBit, 64n)) {
            clearSpanFast();
            let rest = value < 0n ? value + hotMod : value;
            const base = meta.loadBit / 8n;
            for (let octet = 0; octet < 8; octet += 1) {
              const key = base + BigInt(octet);
              readCache.set(key, Number(rest & 0xffn));
              overlayBlocks.add(readBlockKey(key));
              readBlockIndex.delete(readBlockKey(key));
              rest >>= 8n;
            }
          }
          return;
        }
        if (meta.apply === "inbox") {
          registers[meta.found] = BigInt(found);
          registers[meta.register] = value;
          return;
        }
        if (meta.apply === "query") {
          registers[meta.register] = value;
          if (!meta.queryLive) {
            rememberSpan(meta.querySeat, meta.queryField, meta.queryIndex, span, value);
          }
          return;
        }
        registers[meta.register] = value;
        if (meta.dropCount > 0 && value >= 0n && meta.dropStart !== null) {
          forgetReadRange(meta.dropStart, meta.dropStart + BigInt(meta.dropCount));
          /* 方向 2 带回事件�?dropCount �?40。空队列�?-1 不会进这里�?             结果里的快照直接装进读缓存，紧跟着的那几次加载不必再问主板�?*/
          if (span !== null && span.length > 0) {
            const bytes = new Uint8Array(span.length * 8);
            for (let step = 0; step < span.length; step += 1) {
              let rest = span[step] ?? 0n;
              if (rest < 0n) {
                rest += 1n << 64n;
              }
              for (let octet = 0; octet < 8; octet += 1) {
                bytes[step * 8 + octet] = Number(rest & 0xffn);
                rest >>= 8n;
              }
            }
            const count = bytes.length < meta.dropCount ? bytes.length : meta.dropCount;
            installRead(meta.dropStart, count === bytes.length ? bytes : bytes.subarray(0, count));
          }
          accessSawKey = true;
        }
      }

      /** 主板按顺序做完一批。成功的写回寄存器，失败的那一条不写结果，后面的丢掉�?*/
      function settleAccessBatch(record: Record<string, unknown>): void {
        finishAccessBatchTrace();
        const job = accessJob;
        if (job === null) {
          return;
        }
        const done = record["done"];
        const values = record["value"];
        const founds = record["found"];
        const ok = record["ok"] === true;
        const attempted = record["attempted"] === true;
        const message = record["message"];
        const fault = typeof message === "string" ? message : `${corePrefix} memory access failed`;
        if (typeof done !== "number" || !Number.isInteger(done) || done < 0 || done > job.metas.length || !Array.isArray(values) || !(founds instanceof Uint8Array)) {
          finishAccess(false, `${corePrefix} memory access failed`, "");
          return;
        }
        for (let index = 0; index < done; index += 1) {
          const meta = job.metas[index];
          const value: unknown = values[index];
          const found = founds[index];
          if (meta === undefined || typeof value !== "bigint" || found === undefined) {
            job.cursor = job.runStart + index;
            finishAccess(false, `${corePrefix} memory access failed`, "");
            return;
          }
          applyAccessMeta(meta, value, found, spanAtItem(record, index));
        }
        if (!ok) {
          if (attempted) {
            const failed = job.metas[done];
            if (failed !== undefined && failed.frameStore !== null) {
              frameWord = failed.frameStore;
            }
          }
          job.cursor = job.runStart + done;
          finishAccess(false, fault, "");
          return;
        }
        job.cursor = job.nextCursor;
        if (job.faultAfter !== "" || job.hostAfter !== "") {
          finishAccess(false, job.faultAfter, job.hostAfter);
          return;
        }
        /* 这一批已经把键带回来。先在核心里把随后的本地指令跑掉，环的次数才能在�?CPU 之前写上�?           下一条出核心的交换留在游标上，由 CPU 下一拍再发�?*/
        if (accessSawKey && job.cursor >= job.end) {
          const steps = program;
          if (steps !== null) {
            quietFault = "";
            let guard = 0;
            while (guard < 128 && job.cursor < steps.length) {
              const step = steps[job.cursor];
              if (step === undefined) {
                break;
              }
              if (!(absorbFrameLoad(step) || absorbScratch(step) || absorbLinear(step))) {
                break;
              }
              if (quietFault !== "") {
                finishAccess(false, quietFault, "");
                return;
              }
              job.cursor += 1;
              guard += 1;
            }
          }
        }
        pumpAccess();
      }

      /**
       * 把窗口外、界内、已经写�?keptOctets 的字节收成连续段�?       * 窗口里的栈和堆仍留给客程序自己，不在这里交出去�?       * 共享固件字也不交，那些写当时就已经走了内存�?       */
      function collectDirtySpans(): { address: bigint; bytes: Uint8Array }[] {
        if (!guestCore || boundLength < 0n) {
          return [];
        }
        const boundEnd = boundOrigin + boundLength;
        const keys: bigint[] = [];
        for (const key of dirtyOctets) {
          if (!keptOctets.has(key)) {
            continue;
          }
          const bit = key * 8n;
          if (regionEnd(bit) !== null) {
            continue;
          }
          if (bit < boundOrigin || bit >= boundEnd) {
            continue;
          }
          if (touchesSharedFirmware(bit, 8n)) {
            continue;
          }
          keys.push(key);
        }
        if (keys.length === 0) {
          return [];
        }
        keys.sort((left, right): number => (left < right ? -1 : left > right ? 1 : 0));
        const spans: { address: bigint; bytes: Uint8Array }[] = [];
        const spanCap = SpanCeilBytes;
        /* 条目的几个字中间常常�?8 个字节。本核心已经有这些字节时并成一段，
           一次系统调用交出去的是整条记录，不是十几个二十字节的碎片�?           没留下的空洞不能�?0，否则会盖掉内存里原来的值�?*/
        const holeLimit = 64;
        let start = 0;
        while (start < keys.length) {
          const first = keys[start];
          if (first === undefined) {
            break;
          }
          let end = first;
          let scan = start;
          while (scan < keys.length && Number(end - first) < spanCap) {
            const key = keys[scan];
            if (key === undefined) {
              break;
            }
            if (key > end) {
              const gap = Number(key - end);
              if (!Number.isSafeInteger(gap) || gap > holeLimit || Number(key - first) >= spanCap) {
                break;
              }
              let cached = true;
              for (let step = 0; step < gap; step += 1) {
                if (!keptOctets.has(end + BigInt(step))) {
                  cached = false;
                  break;
                }
              }
              if (!cached) {
                break;
              }
              end = key;
            }
            while (scan < keys.length && keys[scan] === end && Number(end - first) < spanCap) {
              end += 1n;
              scan += 1;
            }
          }
          const count = Number(end - first);
          if (!Number.isSafeInteger(count) || count < 1) {
            break;
          }
          const bytes = new Uint8Array(count);
          for (let index = 0; index < count; index += 1) {
            bytes[index] = keptOctets.get(first + BigInt(index)) ?? 0;
          }
          spans.push({ address: first * 8n, bytes });
          start = scan;
        }
        return spans;
      }

      /** 落盘应答。客程序的窗口外写入�?dirty-published，原生写入仍�?stored�?*/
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

      function finishSvcPrep(ok: boolean, message: string): void {
        svcPrepActive = false;
        const port = cpu;
        if (port !== null) {
          port.postMessage({ kind: "svc-prepped", ok, message });
        }
      }

      function sendNextBurstFlush(): void {
        const pending = burstFlush;
        if (pending === null) {
          return;
        }
        if (pending.spans.length === 0) {
          pending.reply["prepped"] = true;
          burstFlush = null;
          pending.port.postMessage(pending.reply);
          return;
        }
        const boardPort = board;
        if (boardPort === null) {
          burstFlush = null;
          pending.port.postMessage({
            kind: "burst",
            ok: false,
            message: `${corePrefix} guest store has no board`,
            cursor: pending.reply["cursor"],
            executed: pending.reply["executed"],
          });
          return;
        }
        const batch = pending.spans.splice(0, 128);
        pending.batch = batch;
        pending.active = true;
        if (batch.length === 1) {
          const one = batch[0];
          if (one === undefined) {
            pending.active = false;
            pending.batch = [];
            sendNextBurstFlush();
            return;
          }
          boardPort.postMessage({ kind: "store-span", address: one.address, bytes: one.bytes });
          return;
        }
        const addresses: bigint[] = [];
        const parts: Uint8Array[] = [];
        for (const item of batch) {
          addresses.push(item.address);
          parts.push(item.bytes);
        }
        boardPort.postMessage({ kind: "store-spans", addresses, parts });
      }

      function handleBurstFlushResult(record: Record<string, unknown> | null): void {
        const pending = burstFlush;
        if (pending === null) {
          return;
        }
        pending.active = false;
        const batch = pending.batch;
        pending.batch = [];
        if (record === null || record["ok"] === false) {
          const message = record?.["message"];
          burstFlush = null;
          pending.port.postMessage({
            kind: "burst",
            ok: false,
            message: typeof message === "string" ? message : `${corePrefix} guest store failed`,
            cursor: pending.reply["cursor"],
            executed: pending.reply["executed"],
          });
          return;
        }
        for (const item of batch) {
          const start = item.address / 8n;
          forgetKeptRange(start, item.bytes.length);
          forgetReadRange(start, start + BigInt(item.bytes.length));
        }
        sendNextBurstFlush();
      }

      function startSvcDirtyPublish(): void {
        const spans = collectDirtySpans();
        if (spans.length === 0) {
          finishSvcPrep(true, "");
          return;
        }
        dirtyLeft = spans;
        keepOnStore = false;
        postDirtyBatch();
      }

      function finishDeposit(ok: boolean, message: string): void {
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, selfOrdinal, 96, 0);
        const cpuPort = cpu;
        if (svcPrepActive) {
          if (dirtyLeft !== null) {
            if (!ok) {
              dirtyLeft = null;
              finishSvcPrep(false, message);
              return;
            }
            postDirtyBatch();
            return;
          }
          if (!ok) {
            finishSvcPrep(false, message);
            return;
          }
          startSvcDirtyPublish();
          return;
        }
        if (dirtyLeft !== null) {
          if (!ok) {
            dirtyLeft = null;
            if (cpuPort !== null) {
              cpuPort.postMessage({ kind: "dirty-published", ok: false, message });
            }
            return;
          }
          postDirtyBatch();
          return;
        }
        if (cpuPort !== null) {
          cpuPort.postMessage({ kind: "stored", ok, message });
        }
      }

      /**
       * 把下一批窗口外写入交给主板�?       * 一段用 store-span，两段到 128 段用 store-spans。主板不接受只有一段的 store-spans�?       */
      function postDirtyBatch(): void {
        const left = dirtyLeft;
        const cpuPort = cpu;
        if (left === null || cpuPort === null) {
          dirtyLeft = null;
          if (svcPrepActive) {
            finishSvcPrep(false, `${corePrefix} native store failed`);
          }
          return;
        }
        if (left.length === 0) {
          dirtyLeft = null;
          if (svcPrepActive) {
            finishSvcPrep(true, "");
          } else {
            cpuPort.postMessage({ kind: "dirty-published", ok: true, message: "" });
          }
          return;
        }
        const boardPort = board;
        if (boardPort === null || depositActive || spanActive) {
          dirtyLeft = null;
          if (svcPrepActive) {
            finishSvcPrep(false, `${corePrefix} native store failed`);
          } else {
            cpuPort.postMessage({ kind: "dirty-published", ok: false, message: `${corePrefix} native store failed` });
          }
          return;
        }
        const count = left.length > 128 ? 128 : left.length;
        const batch: { address: bigint; bytes: Uint8Array }[] = [];
        for (let index = 0; index < count; index += 1) {
          const item = left[index];
          if (item !== undefined) {
            batch.push(item);
          }
        }
        left.splice(0, count);
        const one = batch[0];
        if (one === undefined) {
          dirtyLeft = null;
          if (svcPrepActive) {
            finishSvcPrep(false, `${corePrefix} native store failed`);
          } else {
            cpuPort.postMessage({ kind: "dirty-published", ok: false, message: `${corePrefix} native store failed` });
          }
          return;
        }
        if (batch.length === 1) {
          depositBytes = one.bytes;
          depositBit = one.address;
          depositParts = null;
          depositAddresses = null;
          depositActive = true;
          keepOnStore = false;
          boardPort.postMessage({ kind: "store-span", address: one.address, bytes: one.bytes });
          return;
        }
        const parts: Uint8Array[] = [];
        const addresses: bigint[] = [];
        for (const item of batch) {
          parts.push(item.bytes);
          addresses.push(item.address);
        }
        depositBytes = null;
        depositParts = parts;
        depositAddresses = addresses;
        depositActive = true;
        keepOnStore = false;
        boardPort.postMessage({ kind: "store-spans", addresses, parts });
      }

      function onBoard(data: unknown): void {
        const record = asRecord(data);
        const kind = record?.["kind"];
        if (kind === "access-batch-result" && record !== null) {
          settleAccessBatch(record);
          return;
        }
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
          const pending = pendingBurst;
          pendingBurst = null;
          const cpuPort = cpu;
          if (pending === null || cpuPort === null) {
            return;
          }
          const batchOk = record?.["ok"] !== false;
          const batchMessage = record?.["message"];
          if (!batchOk) {
            cpuPort.postMessage({
              kind: "burst",
              ok: false,
              message: typeof batchMessage === "string" ? batchMessage : `${corePrefix} GPU queue failed`,
              cursor: pending.cursor,
              executed: pending.executed,
            });
            return;
          }
          if (pending.fault !== "") {
            cpuPort.postMessage({
              kind: "burst",
              ok: false,
              message: pending.fault,
              cursor: pending.cursor,
              executed: pending.executed,
            });
            return;
          }
          cpuPort.postMessage({ kind: "burst", ok: true, cursor: pending.cursor, executed: pending.executed });
          return;
        }
        if (ringEager && (kind === "store-span-result" || kind === "store-spans-result")) {
          ringEager = false;
          return;
        }
        if (ringPublish && (kind === "store-span-result" || kind === "store-spans-result")) {
          ringPublish = false;
          keyRingDirty.clear();
          const storedOk = record?.["ok"] !== false;
          const storedMessage = record?.["message"];
          const burst = pendingBurst;
          if (burst !== null) {
            pendingBurst = null;
            const cpuPort = cpu;
            if (cpuPort === null) {
              return;
            }
            if (!storedOk) {
              cpuPort.postMessage({
                kind: "burst",
                ok: false,
                message: typeof storedMessage === "string" ? storedMessage : `${corePrefix} native store failed`,
                cursor: burst.cursor,
                executed: burst.executed,
              });
              return;
            }
            cpuPort.postMessage({ kind: "burst", ok: true, cursor: burst.cursor, executed: burst.executed });
            return;
          }
          const finish = ringFinish;
          ringFinish = null;
          if (finish === null || !storedOk) {
            finishAccess(false, typeof storedMessage === "string" ? storedMessage : `${corePrefix} native store failed`, "");
            return;
          }
          finishAccess(finish.ok, finish.message, finish.hostFault);
          return;
        }
        if (burstFlush !== null && (kind === "store-span-result" || kind === "store-spans-result")) {
          handleBurstFlushResult(record);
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
            keepOnStore = false;
            const storedMessage = record?.["message"];
            finishDeposit(false, typeof storedMessage === "string" ? storedMessage : `${corePrefix} native store failed`);
            return;
          }
          /* 栈指针那个字刚交给监督核。核心里还留着，返回后的栈恢复仍读这一份�?*/
          if (keepOnStore) {
            keepOnStore = false;
          } else {
            const start = bit / 8n;
            forgetKeptRange(start, payload.length);
            forgetReadRange(start, start + BigInt(payload.length));
          }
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
            keepOnStore = false;
            const storedMessage = record?.["message"];
            finishDeposit(false, typeof storedMessage === "string" ? storedMessage : `${corePrefix} native store failed`);
            return;
          }
          if (parts.length !== addresses.length) {
            keepOnStore = false;
            const storedMessage = record?.["message"];
            finishDeposit(false, typeof storedMessage === "string" ? storedMessage : `${corePrefix} native store failed`);
            return;
          }
          if (!keepOnStore && keptOctets.size > 0) {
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
          keepOnStore = false;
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
        if (kind === "load-span-result" && linearPrime !== null) {
          const prime = linearPrime;
          linearPrime = null;
          const spanOk = record?.["ok"] !== false;
          const chunk = record?.["bytes"];
          if (spanOk && chunk instanceof Uint8Array && chunk.length > 0) {
            const base = prime.bit / 8n;
            const count = chunk.length < prime.length ? chunk.length : prime.length;
            installRead(base, count === chunk.length ? chunk : chunk.subarray(0, count));
          } else if (accessJob !== null) {
            primeBlock = accessJob.cursor;
          }
          pumpAccess();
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
          if (pendingFrame) {
            frameWord = loaded;
          }
        }
        pendingFrame = false;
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
          fail("f128op register pair base is outside the legacy register file");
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
        if (opcode === Load64 && isFrameWord(address)) {
          let value = frameWord;
          if (value === null) {
            const base = address / 8n;
            let word = 0n;
            let present = true;
            for (let index = 0; index < 8; index += 1) {
              const octet = keptOctets.get(base + BigInt(index));
              if (octet === undefined) {
                present = false;
                break;
              }
              word |= BigInt(octet) << BigInt(index * 8);
            }
            value = present ? BigInt.asIntN(64, word) : null;
          }
          if (value !== null) {
            registers[register] = value;
            reply(true, false, value, "");
            return;
          }
        }
        pendingFrame = opcode === Load64 && isFrameWord(address);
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
        if (opcode === Store64 && isFrameWord(address)) {
          frameWord = data;
        }
        /* 共享固件字当时就进主板。缓存里若还留着旧的 0，按段读会把新值盖掉。 */
        if (opcode === Store64 && touchesSharedFirmware(address, 64n)) {
          clearSpanFast();
          const base = address / 8n;
          for (let index = 0; index < 8; index += 1) {
            const key = base + BigInt(index);
            keptOctets.delete(key);
            dirtyOctets.delete(key);
            readCache.delete(key);
          }
        }
        /* 格子起点只在监督核上公布。对不上的值整段不缓存�?*/
        if (opcode === Store64 && address === 537932864n) {
          adoptGrid(data);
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

      /**
       * 原生指令的寄存器不在�?8 �?ZAP 寄存器里�?       * 宿主已经取出整数或二进制 64 位型。这里只核对，再送出�?ZAP 相同的显卡消息�?       */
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

      /** 突发收尾：键盘环和显卡队列在真正结束时一次送出。 */
      function completeBurst(
        port: MessagePort,
        outcome: { readonly cursor: number; readonly executed: number; readonly flush: boolean; readonly stop: string },
        fault: string,
      ): void {
        const executed = outcome.executed;
        if (fault === "" && keyRingDirty.size > 0 && !ringPublish && !depositActive) {
          const boardPort = board;
          const spans = collectKeyRingSpans();
          if (boardPort !== null && spans.length > 0) {
            pendingBurst = { cursor: outcome.cursor, executed, fault: "" };
            ringPublish = true;
            if (spans.length === 1) {
              const one = spans[0];
              if (one !== undefined) {
                boardPort.postMessage({ kind: "store-span", address: one.address, bytes: one.bytes });
              }
            } else {
              const addresses: bigint[] = [];
              const parts: Uint8Array[] = [];
              for (const item of spans) {
                addresses.push(item.address);
                parts.push(item.bytes);
              }
              boardPort.postMessage({ kind: "store-spans", addresses, parts });
            }
            return;
          }
        }
        if (outcome.flush && heldQueue.length > 0) {
          const boardPort = board;
          if (boardPort === null) {
            heldQueue = [];
            port.postMessage({
              kind: "burst",
              ok: false,
              message: `${corePrefix} GPU queue has no board`,
              cursor: outcome.cursor,
              executed,
            });
            return;
          }
          const commands = heldQueue;
          heldQueue = [];
          pendingBurst = { cursor: outcome.cursor, executed, fault };
          boardPort.postMessage({ kind: "gpu-batch", commands });
          return;
        }
        if (fault !== "") {
          port.postMessage({
            kind: "burst",
            ok: false,
            message: fault,
            cursor: outcome.cursor,
            executed,
            registers: registers.slice(),
          });
          return;
        }
        const reply: Record<string, unknown> = {
          kind: "burst",
          ok: true,
          cursor: outcome.cursor,
          executed,
          stop: outcome.stop,
        };
        if (outcome.stop.length > 0) {
          reply["registers"] = registers.slice();
        }
        if (guestCore && outcome.stop === "svc") {
          /* 系统调用要读的窗口外字节和读缓存，在这里一次收好。
             宿主收到已准备好的拍子后不再为每条服务再跑 svc-prep 和 peek。 */
          clearSpanFast();
          readCache.clear();
          readBlockIndex.clear();
          overlayBlocks.clear();
          readSpans.length = 0;
          linearPrime = null;
          primeBlock = -1;
          if (dirtyOctets.size === 0) {
            reply["prepped"] = true;
          } else if (board !== null && !depositActive && !spanActive && !svcPrepActive && burstFlush === null && pendingBurst === null) {
            const spans = collectDirtySpans();
            if (spans.length === 0) {
              reply["prepped"] = true;
            } else {
              burstFlush = { port, reply, spans, batch: [], active: false };
              sendNextBurstFlush();
              return;
            }
          }
        }
        port.postMessage(reply);
      }

      function onCpu(data: unknown): void {
        const record = asRecord(data);
        if (record === null) {
          return;
        }
        const kind = record["kind"];
        if (kind === "worker-init") {
          const preempt = record["preempt"];
          if (preempt instanceof SharedArrayBuffer && preempt.byteLength >= 4) {
            preemptWords = new Int32Array(preempt);
          }
          return;
        }
        if (kind === "prefetch") {
          const programKeyValue = record["programKey"];
          const programKey = typeof programKeyValue === "string" && programKeyValue.length > 0 ? programKeyValue : null;
          if (record["binarySteps"] === undefined && !Array.isArray(record["steps"])) {
            if (programKey !== null) {
              restoreProgram(programKey);
            }
            return;
          }
          const stored = receivedProgram(record);
          if (stored === null) return;
          installProgram(stored, programKey);
          if (stored.length > 0) {
            try {
              runBurst(stored.length);
            } catch {
              /* ignore warm-up */
            }
          }
          return;
        }
        if (kind === "burst") {
          const port = cpu;
          if (port === null) {
            return;
          }
          if (pendingBurst !== null) {
            port.postMessage({ kind: "burst", ok: false, message: `${corePrefix} a GPU queue is still in flight`, cursor: 0, executed: 0 });
            return;
          }
          if (accessJob !== null) {
            port.postMessage({ kind: "burst", ok: false, message: `${corePrefix} an off-core access is still in flight`, cursor: 0, executed: 0 });
            return;
          }
          const refuse = (message: string): void => {
            port.postMessage({ kind: "burst", ok: false, message: `${corePrefix} ${message}`, cursor: 0, executed: 0 });
          };
          const programKeyValue = record["programKey"];
          const programKey = typeof programKeyValue === "string" && programKeyValue.length > 0 ? programKeyValue : null;
          if (record["binarySteps"] !== undefined || Array.isArray(record["steps"])) {
            const stored = receivedProgram(record);
            if (stored === null) {
              refuse("local instruction is incomplete");
              return;
            }
            installProgram(stored, programKey);
          } else if (programKey !== null && programKey !== activeProgramKey) {
            if (!restoreProgram(programKey)) {
              refuse("cached program is missing");
              return;
            }
          }
          if (!running) {
            refuse("core is not running");
            return;
          }
          const start = record["cursor"];
          if (typeof start !== "number") {
            refuse("local execution start is illegal");
            return;
          }
          const limit = record["limit"];
          burstLimit = typeof limit === "number" && limit > 0 ? limit : 100000;
          const origin = record["boundOrigin"];
          const length = record["boundLength"];
          boundOrigin = typeof origin === "bigint" ? origin : 0n;
          boundLength = typeof length === "bigint" ? length : -1n;
          rebaseCompilerBound(boundOrigin, boundLength);
          guestCore = record["guest"] === true;
          refreshDirectGuestBound();
          burstTrace = typeof record["trace"] === "number" ? record["trace"] : 0;
          if (guestCore) {
            queryCache.clear();
          }
          const inject = record["inject"];
          if (inject !== null && typeof inject === "object") {
            const item = inject as Record<string, unknown>;
            const target = registerIndex(item["register"]);
            const value = item["value"];
            if (target !== null && typeof value === "bigint") {
              registers[target] = value;
            }
          }
          let outcome: { readonly cursor: number; readonly executed: number; readonly flush: boolean; readonly stop: string };
          try {
            outcome = runBurst(start);
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : `${corePrefix} local execution failed`;
            port.postMessage({ kind: "burst", ok: false, message, cursor: start, executed: 0, registers: registers.slice() });
            return;
          }
          const fault = quietFault;
          quietFault = "";
          completeBurst(port, outcome, fault);
          return;
        }
        if (kind === "access") {
          if (selfOrdinal !== 0) traceInstant(TraceOp.HostEvent, TraceLayer.Host, selfOrdinal, 61, 0);
          const port = cpu;
          if (port === null) {
            return;
          }
          if (accessJob !== null || pendingBurst !== null) {
            port.postMessage({
              kind: "access",
              ok: false,
              message: `${corePrefix} an off-core access is still in flight`,
              cursor: 0,
              executed: 0,
              hostFault: "",
            });
            return;
          }
          if (!running) {
            port.postMessage({
              kind: "access",
              ok: false,
              message: `${corePrefix} core is not running`,
              cursor: 0,
              executed: 0,
              hostFault: "",
            });
            return;
          }
          const start = record["cursor"];
          const count = record["count"];
          const steps = program;
          if (typeof start !== "number" || typeof count !== "number" || !Number.isInteger(start) || !Number.isInteger(count) || count < 1 || steps === null || start < 0 || start >= steps.length) {
            port.postMessage({
              kind: "access",
              ok: false,
              message: `${corePrefix} local instruction is incomplete`,
              cursor: typeof start === "number" ? start : 0,
              executed: 0,
              hostFault: "",
            });
            return;
          }
          accessCount = 0;
          accessTotal = 0;
          accessMax = 0;
          accessBatchStart = 0;
          const end = start + count;
          accessJob = {
            origin: start,
            end: end > steps.length ? steps.length : end,
            cursor: start,
            checkBound: record["checkBound"] === true,
            metas: [],
            runStart: start,
            nextCursor: start,
            faultAfter: "",
            hostAfter: "",
          };
          pumpAccess();
          return;
        }
        if (kind === "state") {
          const next = record["running"] === true;
          /* 停机期间监督核会改客内存。读缓存只在这一次连续执行里有效�?*/
          if (!next) {
            clearSpanFast();
            readCache.clear();
            readBlockIndex.clear();
            overlayBlocks.clear();
            readSpans.length = 0;
            linearPrime = null;
            primeBlock = -1;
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
          frameWord = null;
          const wipePort = cpu;
          if (wipePort !== null) {
            wipePort.postMessage({ kind: "wiped" });
          }
          return;
        }
        if (kind === "reset") {
          for (let index = 0; index < RegisterCount; index += 1) {
            registers[index] = 0n;
          }
          frameWord = null;
          clearPrivate();
          const resetPort = cpu;
          if (resetPort !== null) {
            resetPort.postMessage({ kind: "wiped" });
          }
          return;
        }
        if (kind === "plant") {
          const words = record["words"];
          const plantPort = cpu;
          if (plantPort === null) {
            return;
          }
          if (!Array.isArray(words) || words.length !== RegisterCount) {
            plantPort.postMessage({ kind: "planted", ok: false });
            return;
          }
          const next: bigint[] = [];
          for (const item of words) {
            if (typeof item !== "bigint") {
              plantPort.postMessage({ kind: "planted", ok: false });
              return;
            }
            next.push(item);
          }
          for (let index = 0; index < RegisterCount; index += 1) {
            registers[index] = next[index] ?? 0n;
          }
          frameWord = null;
          plantPort.postMessage({ kind: "planted", ok: true });
          return;
        }
        if (kind === "cache") {
          const cachePort = cpu;
          if (cachePort === null) {
            return;
          }
          const snap = copyPrivate();
          cachePort.postMessage({
            kind: "cached",
            ok: true,
            addresses: snap.addresses,
            bytes: snap.bytes,
            scratch: snap.scratch,
            frameHeld: snap.frameHeld,
            frame: snap.frame,
          });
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
          const spBase = KeptSp / 8n;
          let spWord = 0n;
          let spPresent = true;
          for (let index = 0; index < 8; index += 1) {
            const key = spBase + BigInt(index);
            if (!keptOctets.has(key)) {
              spPresent = false;
              break;
            }
            spWord |= BigInt(keptOctets.get(key) ?? 0) << BigInt(index * 8);
          }
          if (!spPresent || spWord === 0n) {
            traceInstant(TraceOp.HostEvent, TraceLayer.Host, selfOrdinal, 227, spPresent ? 1 : 2);
          }
          clearPrivate();
          const clearPort = cpu;
          if (clearPort !== null) {
            clearPort.postMessage({ kind: "cache-planted", ok: true });
          }
          return;
        }
        if (kind === "cache-plant") {
          const plantedOk = replacePrivate(record);
          const plantCachePort = cpu;
          if (plantCachePort !== null) {
            plantCachePort.postMessage({ kind: "cache-planted", ok: plantedOk });
          }
          return;
        }
        if (kind === "cache-seed") {
          const seedAddress = record["address"];
          const seedBytes = record["bytes"];
          const seedPort = cpu;
          if (typeof seedAddress === "bigint" && seedAddress >= 0n
            && seedAddress % 8n === 0n && seedBytes instanceof Uint8Array
            && seedBytes.length > 0 && seedBytes.length <= 8) {
            clearSpanFast();
            const seedBase = seedAddress / 8n;
            for (let index = 0; index < seedBytes.length; index += 1) {
              const key = seedBase + BigInt(index);
              keptOctets.set(key, seedBytes[index] ?? 0);
              overlayBlocks.add(readBlockKey(key));
              dirtyOctets.delete(key);
              readCache.delete(key);
              readBlockIndex.delete(readBlockKey(key));
            }
            if (seedAddress === KeptSp && seedBytes.length === 8) {
              lastSpBytes = seedBytes.slice();
            }
            if (seedPort !== null) {
              seedPort.postMessage({ kind: "cache-seeded", ok: true });
            }
          } else if (seedPort !== null) {
            seedPort.postMessage({ kind: "cache-seeded", ok: false });
          }
          return;
        }
        if (kind === "svc-prep") {
          const prepPort = cpu;
          if (prepPort === null) {
            return;
          }
          if (depositActive || spanActive || dirtyLeft !== null || svcPrepActive) {
            prepPort.postMessage({ kind: "svc-prepped", ok: false, message: `${corePrefix} native store failed` });
            return;
          }
          clearSpanFast();
          readCache.clear();
          readBlockIndex.clear();
          overlayBlocks.clear();
          readSpans.length = 0;
          svcPrepActive = true;
          /* kSp 属于编译器段，监督核通过窗口读取用的不是它；只把窗口外的脏字节交回主板。 */
          startSvcDirtyPublish();
          return;
        }
        if (kind === "publish-sp") {
          const publishPort = cpu;
          if (publishPort === null) {
            return;
          }
          const bytes = new Uint8Array(8);
          const base = KeptSp / 8n;
          let present = true;
          for (let index = 0; index < 8; index += 1) {
            const stored = keptOctets.get(base + BigInt(index));
            if (stored === undefined) {
              present = false;
              break;
            }
            bytes[index] = stored;
          }
          /* 先把字节交回宿主，再由宿主走原来的落盘。这里不�?depositActive，避免和正在进行的写入缠在一起�?*/
          if (present) {
            keepOnStore = true;
          }
          publishPort.postMessage({
            kind: "published",
            ok: true,
            present,
            address: KeptSp,
            bytes: present ? bytes : new Uint8Array(0),
          });
          return;
        }
        if (kind === "publish-dirty") {
          const publishPort = cpu;
          if (publishPort === null) {
            return;
          }
          /* 栈指针那一次落盘已经结束。这里必须删掉交出去的字节，不能沿用 keepOnStore�?*/
          if (depositActive || spanActive || dirtyLeft !== null) {
            publishPort.postMessage({ kind: "dirty-published", ok: false, message: `${corePrefix} native store failed` });
            return;
          }
          const spans = collectDirtySpans();
          if (spans.length === 0) {
            publishPort.postMessage({ kind: "dirty-published", ok: true, message: "" });
            return;
          }
          dirtyLeft = spans;
          keepOnStore = false;
          postDirtyBatch();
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
            keepOnStore = false;
            storePort.postMessage({ kind: "stored", ok: false, message: `${corePrefix} native store failed` });
            return;
          }
          const boardPort = board;
          if (boardPort === null) {
            keepOnStore = false;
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
        if (kind === "store-spans") {
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, selfOrdinal, 94, 2);
          const addresses = record["addresses"];
          const parts = record["parts"];
          const storePort = cpu;
          if (storePort === null) {
            return;
          }
          const accepted = acceptStoreSpans(addresses, parts);
          if (depositActive || spanActive || accepted === null) {
            keepOnStore = false;
            storePort.postMessage({ kind: "stored", ok: false, message: `${corePrefix} native store failed` });
            return;
          }
          const boardPort = board;
          if (boardPort === null) {
            keepOnStore = false;
            storePort.postMessage({ kind: "stored", ok: false, message: `${corePrefix} native store failed` });
            return;
          }
          depositParts = accepted.parts;
          depositAddresses = accepted.addresses;
          depositActive = true;
          for (let index = 0; index < accepted.addresses.length; index += 1) {
            const partAddress = accepted.addresses[index];
            const partBytes = accepted.parts[index];
            if (partAddress !== undefined && partBytes !== undefined) {
              forgetKeptRange(partAddress / 8n, partBytes.length);
              forgetReadRange(partAddress / 8n, partAddress / 8n + BigInt(partBytes.length));
            }
          }
          boardPort.postMessage({
            kind: "store-spans",
            addresses: accepted.addresses,
            parts: accepted.parts,
          });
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
          clearSpanFast();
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

      /**
       * 接收主板交来的第一条消息，接上两条端口�?       * 寄存器从�?0 开始。主板端口只用于访存结果�?       */
      /**
       * 把编译器窗口挪到这颗核心的槽上�?       * obrc -slot 加的�?核心�?× 槽距�? 号保持原地址�?       * 固件格子不加�?952 结束标志�?4096 模式字仍然进共享内存�?       */
      function adoptSlot(ordinal: number): void {
        if (!Number.isInteger(ordinal) || ordinal <= 0 || ordinal > 255) {
          return;
        }
        slotOrdinal = ordinal;
        const delta = BigInt(ordinal) * BigInt(RelocateSlotBits);
        FrameAddress += delta;
        mountedFrame = FrameAddress;
        ScratchBase += delta;
        ScratchLimit += delta;
        KeptStack += delta;
        KeptStackEnd += delta;
        KeptHeap += delta;
        KeptHeapEnd += delta;
        KeptSp += delta;
        KeptSpEnd += delta;
        KeptHeapPtr += delta;
        KeptHeapPtrEnd += delta;
        KeptStatic += delta;
        KeptStaticEnd += delta;
        if (ordinal === 2) {
          KeptTable = BigInt(Machine.TaskTableOriginBits);
          KeptTableEnd = BigInt(Machine.TaskTableEndBits);
          KeptMeta = BigInt(Machine.VfsBaseBits);
          KeptMetaEnd = BigInt(Machine.FileBaseBits);
          KeptNas = BigInt(Machine.NasHoldBits);
          /* 整块 NAS 保留区都留在核内缓存：请求、应答、目录窗和偏移表在同一扇窗里。 */
          KeptNasEnd = BigInt(Machine.NasHoldBits + Machine.NasHoldOctets * 8);
          KeptGrid = 0n;
          KeptGridEnd = 0n;
        }
      }

      /**
       * 任务的主段不再固定在 kArena(core)+kSlot 时，编译器缓存要跟着 bound 起点走�?       * 编译器数据地址 = 0 号核地址 + (boundOrigin - DataFloor)�?       * flat 窗口仍由 512KiB �?flatCell 特判，不走这条�?       */
      function rebaseCompilerBound(origin: bigint, length: bigint): void {
        /* flat 窗口仍由 512KiB 的 flatCell 特判；无窗口的固件/装入核心继续用编译器槽位布局。 */
        if (length < 0n || length === BigInt(Machine.WindowBits)) {
          return;
        }
        const base = origin - BigInt(Machine.DataFloorBits);
        FrameAddress = BigInt(Machine.UserFrameAtBits) + base;
        ScratchBase = BigInt(Machine.UserUiAtBits) + base;
        ScratchLimit = BigInt(Machine.UserFrameAtBits) + base;
        KeptStack = BigInt(Machine.UserStackAtBits) + base;
        KeptStackEnd = BigInt(Machine.UserStackAtBits + Machine.UserStackStrideBits) + base;
        KeptSp = BigInt(Machine.UserSpAtBits) + base;
        KeptSpEnd = BigInt(Machine.UserStackAtBits) + base;
        KeptHeapPtr = BigInt(Machine.UserHeapPtrAtBits) + base;
        KeptHeapPtrEnd = BigInt(Machine.UserHeapPtrAtBits + 64) + base;
        KeptStatic = BigInt(Machine.UserStaticAtBits) + base;
        KeptStaticEnd = BigInt(Machine.UserStaticAtBits + Machine.UserStaticStrideBits) + base;
        KeptHeap = BigInt(Machine.UserHeapAtBits) + base;
        KeptHeapEnd = BigInt(Machine.UserImageLimitBits) + base;
      }

      /**
       * 内核把控制台动态区起点写到 kArena(2)+13376；整段长度取自 ConsoleArenaBits。
       * 起点不是动态区起点、越出监督核 slot，或盖住任务表、目录表、目录窗时，整段留在主板上。
       */
      function adoptGrid(base: bigint): void {
        const empty = (): void => {
          KeptGrid = 0n;
          KeptGridEnd = 0n;
        };
        const arenaOrigin = BigInt(Machine.ConsoleArenaOriginBits);
        if (slotOrdinal !== 2 || base !== arenaOrigin || base % 8n !== 0n) {
          empty();
          return;
        }
        const span = BigInt(Machine.ConsoleArenaBits);
        const end = base + span;
        const origin = BigInt(Machine.SupervisorOriginBits);
        const limit = BigInt(Machine.SupervisorSlotEndBits);
        if (base < origin || end > limit) {
          empty();
          return;
        }
        const hits = (from: bigint, to: bigint): boolean => {
          return to > from && base < to && end > from;
        };
        if (hits(KeptTable, KeptTableEnd) || hits(KeptMeta, KeptMetaEnd) || hits(KeptNas, KeptNasEnd)) {
          empty();
          return;
        }
        KeptGrid = base;
        KeptGridEnd = end;
      }

      /**
       * 抄出这颗核心上别人读不到的写入�?       * 地址保持原来的位地址，放回时不换算到另一颗核心。临时字和帧字一并带走�?       */
      function copyPrivate(): { addresses: bigint[]; bytes: number[]; scratch: bigint[]; frameHeld: boolean; frame: bigint } {
        const addresses: bigint[] = [];
        const bytes: number[] = [];
        for (const [key, value] of keptOctets) {
          addresses.push(key);
          bytes.push(value);
        }
        return {
          addresses,
          bytes,
          scratch: scratchWords.slice(),
          frameHeld: frameWord !== null,
          frame: frameWord ?? 0n,
        };
      }

      function readKeptSp(): Uint8Array | null {
        const base = KeptSp / 8n;
        const bytes = new Uint8Array(8);
        for (let index = 0; index < 8; index += 1) {
          const key = base + BigInt(index);
          if (!keptOctets.has(key)) {
            return null;
          }
          bytes[index] = keptOctets.get(key) ?? 0;
        }
        return bytes;
      }

      function writeKeptSp(bytes: Uint8Array): void {
        clearSpanFast();
        const base = KeptSp / 8n;
        for (let index = 0; index < 8; index += 1) {
          const key = base + BigInt(index);
          keptOctets.set(key, bytes[index] ?? 0);
          overlayBlocks.add(readBlockKey(key));
          dirtyOctets.delete(key);
          readCache.delete(key);
          readBlockIndex.delete(readBlockKey(key));
        }
      }

      /** 新映像或卸下之后，上一份程序的栈、静态区和帧字都不再留下�?*/
      function installProgram(stored: readonly Record<string, unknown>[], key: string | null): void {
        program = stored;
        const packed = packProgram(stored);
        packedOp = packed.op;
        packedReg = packed.reg;
        packedImm = packed.imm;
        packedTarget = packed.target;
        indexFastMem(stored);
        heldQueue = [];
        activeProgramKey = key;
        if (key !== null) {
          const entry: CachedProgram = {
            program: stored,
            packedOp,
            packedReg,
            packedImm,
            packedTarget,
            memKind,
            memReg,
            memPtr,
            memAddr,
            memWidth,
            memOffset,
          };
          programCache.delete(key);
          programCache.set(key, entry);
          while (programCache.size > ProgramCacheLimit) {
            const oldest = programCache.keys().next().value;
            if (oldest === undefined) {
              break;
            }
            programCache.delete(oldest);
          }
        }
      }

      function restoreProgram(key: string): boolean {
        const entry = programCache.get(key);
        if (entry === undefined) {
          return false;
        }
        programCache.delete(key);
        programCache.set(key, entry);
        program = entry.program;
        packedOp = entry.packedOp;
        packedReg = entry.packedReg;
        packedImm = entry.packedImm;
        packedTarget = entry.packedTarget;
        memKind = entry.memKind;
        memReg = entry.memReg;
        memPtr = entry.memPtr;
        memAddr = entry.memAddr;
        memWidth = entry.memWidth;
        memOffset = entry.memOffset;
        memKey = new Int32Array(entry.memKind.length);
        armMemKeys();
        heldQueue = [];
        activeProgramKey = key;
        return true;
      }

      function clearPrivate(): void {
        clearSpanFast();
        const saved = readKeptSp() ?? lastSpBytes;
        keptOctets.clear();
        dirtyOctets.clear();
        readCache.clear();
        readBlockIndex.clear();
        overlayBlocks.clear();
        readSpans.length = 0;
        scratchWords.fill(0n);
        frameWord = null;
        if (saved !== null) {
          lastSpBytes = saved.slice();
          writeKeptSp(saved);
        }
      }

      /**
       * 用槽里的一份替换当前私有写入�?       * 先核对长度和每个八位组，核对失败时原表不动�?       */
      function replacePrivate(record: Record<string, unknown>): boolean {
        const addresses = record["addresses"];
        const bytes = record["bytes"];
        const scratch = record["scratch"];
        const frameHeld = record["frameHeld"] === true;
        const frame = record["frame"];
        if (!Array.isArray(addresses) || !Array.isArray(bytes) || addresses.length !== bytes.length) {
          return false;
        }
        if (!Array.isArray(scratch) || scratch.length !== scratchWords.length) {
          return false;
        }
        if (typeof frame !== "bigint") {
          return false;
        }
        const next = new Map<bigint, number>();
        const keys: bigint[] = [];
        for (const item of addresses) {
          if (typeof item !== "bigint") {
            return false;
          }
          keys.push(item);
        }
        const octets: number[] = [];
        for (const item of bytes) {
          if (typeof item !== "number" || !Number.isInteger(item) || item < 0 || item > 255) {
            return false;
          }
          octets.push(item);
        }
        for (let index = 0; index < keys.length; index += 1) {
          const key = keys[index];
          const value = octets[index];
          if (key === undefined || value === undefined) {
            return false;
          }
          next.set(key, value);
        }
        const words: bigint[] = [];
        for (const item of scratch) {
          if (typeof item !== "bigint") {
            return false;
          }
          words.push(item);
        }
        if (words.length !== scratchWords.length) {
          return false;
        }
        clearSpanFast();
        keptOctets.clear();
        dirtyOctets.clear();
        readCache.clear();
        readBlockIndex.clear();
        overlayBlocks.clear();
        readSpans.length = 0;
        for (const [key, value] of next) {
          keptOctets.set(key, value);
          if (regionEnd(key * 8n) === null) {
            dirtyOctets.add(key);
          }
        }
        for (let index = 0; index < scratchWords.length; index += 1) {
          scratchWords[index] = words[index] ?? 0n;
        }
        frameWord = frameHeld ? frame : null;
        const plantedSp = readKeptSp();
        if (plantedSp?.some((value) => value !== 0) === true) {
          lastSpBytes = plantedSp.slice();
        } else if (lastSpBytes !== null) {
          writeKeptSp(lastSpBytes);
        }
        return true;
      }

      /** 多段写入的地址和字节必须成对，并且每一段都能按八位组落下�?*/
      function acceptStoreSpans(
        addresses: unknown,
        parts: unknown,
      ): { readonly addresses: bigint[]; readonly parts: Uint8Array[] } | null {
        if (!isUnknownList(addresses) || !isUnknownList(parts) || addresses.length !== parts.length) {
          return null;
        }
        if (addresses.length < 2 || addresses.length > 128) {
          return null;
        }
        const acceptedAddresses: bigint[] = [];
        const acceptedParts: Uint8Array[] = [];
        for (let index = 0; index < addresses.length; index += 1) {
          const address = addresses[index];
          const bytes = parts[index];
          if (typeof address !== "bigint" || !(bytes instanceof Uint8Array)) {
            return null;
          }
          if (bytes.length < 1 || bytes.length > SpanCeilBytes || address < 0n || address % 8n !== 0n) {
            return null;
          }
          acceptedAddresses.push(address);
          acceptedParts.push(bytes);
        }
        return { addresses: acceptedAddresses, parts: acceptedParts };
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
          selfWord = ordinalWord[ordinal] ?? BigInt(ordinal);
          adoptSlot(ordinal);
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
          clearDirectGuestPages();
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
