/**
 * ZTrace Perf — capture 归因核心。
 *
 * 纯函数：只读 capture.json 的数据，不访问页面、不写产品文件。
 * 所有推导字段都带 source/derived 标记；没有直接事件的地方不猜。
 */
import { INSTRUCTION_BYTES, mapSample, parseCodeBase } from "./ztrace-perf-image.mjs";
import { protocolById } from "./protocol-constants.generated.mjs";

const OP = {
  Svc: 1,
  SvcReply: 2,
  CoreStop: 5,
  Command: 7,
  CommandEnd: 8,
  Install: 9,
  InstallEnd: 10,
  Port: 11,
  PortEnd: 12,
  Dispatch: 13,
  Gpu: 14,
  GpuEnd: 15,
  Frame: 17,
  FrameEnd: 18,
  Exec: 19,
  Insn: 20,
  Wake: 21,
  TaskWait: 25,
  TaskExit: 26,
  TaskSleep: 27,
  TaskWake: 28,
  GpuPhase: 33,
  ProcessExit: 34,
};

export const PERF_SCHEMA = "zeros.ztrace.perf/1";
const serviceOperations = protocolById("ZKABI2").tables.find(({ name }) => name === "KABIOperation").rows;
export const SERVICE_NAMES = Object.fromEntries(serviceOperations.map(({ code, name }) => [code, name]));
const SPAWN_SERVICE = serviceOperations.find(({ name }) => name === "spawn").code;
export const PORT_KINDS = { 1: "xchg", 2: "fill", 3: "carry", 4: "offer" };
export const STOP_REASONS = { 0: "halt", 1: "yield", 2: "svc", 3: "fail" };

function number(value, fallback = 0) {
  if (value === null || value === undefined || value === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function join64(low, high) {
  const lo = BigInt(Math.trunc(number(low, 0)) | 0) & 0xffffffffn;
  const hi = BigInt(Math.trunc(number(high, 0)) | 0);
  return BigInt.asIntN(64, (hi << 32n) | lo);
}

function field64(entry, base) {
  const value = join64(entry?.[base], entry?.[`${base}High`]);
  const asNumber = Number(value);
  return Number.isSafeInteger(asNumber) ? asNumber : value;
}

function requestText(entry) {
  if (entry === null || entry === undefined) return "-";
  if (typeof entry.Req === "number" || typeof entry.ReqHigh === "number") {
    const value = join64(entry.Req, entry.ReqHigh);
    if (value === 0n) return "-";
    return `0x${BigInt.asUintN(64, value).toString(16)}`;
  }
  const raw = entry.Request ?? entry.req ?? 0;
  if (typeof raw === "bigint") return raw === 0n ? "-" : `0x${BigInt.asUintN(64, raw).toString(16)}`;
  if (typeof raw === "string" && raw.trim().length > 0 && raw !== "0" && raw !== "-") {
    try {
      const parsed = BigInt(raw);
      return parsed === 0n ? "-" : `0x${BigInt.asUintN(64, parsed).toString(16)}`;
    } catch {
      return raw;
    }
  }
  const n = number(raw, 0);
  return n === 0 ? "-" : `0x${BigInt.asUintN(64, BigInt(Math.trunc(n))).toString(16)}`;
}

function serviceName(id) {
  return SERVICE_NAMES[id] ?? `svc ${id}`;
}

function durationMs(text) {
  const match = /^(-?\d+(?:\.\d+)?)\s*(us|ms|s)?$/.exec(String(text ?? "").trim());
  if (!match) return null;
  const value = Number(match[1]);
  const unit = match[2] ?? "ms";
  if (!Number.isFinite(value)) return null;
  if (unit === "s") return value * 1000;
  if (unit === "us") return value / 1000;
  return value;
}

function pairSpans(entries, startOp, endOp) {
  const starts = new Map();
  const paired = [];
  const unpaired = [];
  for (const entry of entries) {
    if (entry.Op === startOp && entry.Span > 0 && !starts.has(entry.Span)) {
      starts.set(entry.Span, entry);
    } else if (entry.Op === endOp && starts.has(entry.Span)) {
      const start = starts.get(entry.Span);
      starts.delete(entry.Span);
      paired.push({
        id: entry.Span,
        op: startOp,
        start: number(start.At),
        end: number(entry.At),
        duration: Math.max(0, number(entry.At) - number(start.At)),
        core: number(start.Core),
        parent: number(start.Parent),
        a0: field64(start, "A0"),
        a1: field64(start, "A1"),
        request: requestText(start),
      });
    }
  }
  for (const start of starts.values()) {
    unpaired.push({
      id: start.Span,
      op: startOp,
      start: number(start.At),
      end: null,
      duration: null,
      core: number(start.Core),
      parent: number(start.Parent),
      a0: field64(start, "A0"),
      a1: field64(start, "A1"),
      request: requestText(start),
    });
  }
  return { paired, unpaired };
}

function findExits(entries, start, end, programCore) {
  const processExits = entries
    .filter((entry) => entry.Op === OP.ProcessExit && number(entry.At) >= start && number(entry.At) <= end)
    .sort((left, right) => number(left.At) - number(right.At));
  const taskExits = entries
    .filter((entry) => entry.Op === OP.TaskExit && number(entry.At) >= start && number(entry.At) <= end)
    .sort((left, right) => number(left.At) - number(right.At));
  const target = processExits.find((entry) => number(entry.Core) === programCore) ?? processExits.at(-1) ?? null;
  if (target !== null) {
    return {
      at: number(target.At),
      code: number(target.A0),
      core: number(target.Core),
      source: "process-exit",
      known: true,
    };
  }
  if (taskExits.length > 0) {
    const last = taskExits.at(-1);
    const packed = number(last.A0);
    return {
      at: number(last.At),
      code: packed % 65536,
      core: number(last.Core),
      source: "task-exit",
      known: true,
      pid: Math.floor(packed / 65536),
    };
  }
  return null;
}

function parentChain(span, parentOf) {
  const result = [];
  let current = span.parent;
  const seen = new Set();
  while (current > 0 && !seen.has(current)) {
    seen.add(current);
    result.push(current);
    current = parentOf.get(current) ?? 0;
  }
  return result;
}

function scopeMatches(span, programStart, programEnd, programCore, parentOf, roots) {
  if (span.end === null || span.start < programStart || span.end > programEnd) return false;
  if (span.core === programCore) return true;
  return parentChain(span, parentOf).some((id) => roots.has(id));
}

function parseMemoryReport(report) {
  const text = String(report ?? "");
  const lines = text.split(/\r?\n/);
  const globalLine = lines.find((line) => line.startsWith("memory batches:"));
  const global = globalLine === undefined
    ? null
    : /^memory batches:\s*(\d+)\s+total=([0-9.]+(?:us|ms|s)?)\s+max=([0-9.]+(?:us|ms|s)?)/.exec(globalLine);
  if (global === null) return null;
  const core = [];
  const services = [];
  let inService = false;
  for (let index = lines.indexOf(globalLine) + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() === "") {
      if (inService) break;
      continue;
    }
    if (!/^\s+/.test(line)) {
      /* gpu stages / service totals 等下一段，不能混进 memory by service。 */
      break;
    }
    if (/^\s+by service:/.test(line)) {
      inService = true;
      continue;
    }
    const coreMatch = /^\s+core\s+(\d+)\s+count=(\d+)\s+total=([0-9.]+(?:us|ms|s)?)\s+max=([0-9.]+(?:us|ms|s)?)/.exec(line);
    if (coreMatch !== null) {
      core.push({
        core: Number(coreMatch[1]),
        count: Number(coreMatch[2]),
        totalMs: durationMs(coreMatch[3]),
        maxMs: durationMs(coreMatch[4]),
      });
      continue;
    }
    if (inService) {
      const serviceMatch = /^\s{2,}(.+?)\s+count=(\d+)\s+total=([0-9.]+(?:us|ms|s)?)(?:\s+max=([0-9.]+(?:us|ms|s)?))?/.exec(line);
      if (serviceMatch !== null) {
        const name = serviceMatch[1].trim();
        if (name.length > 0 && !name.startsWith("core ")) {
          services.push({
            name,
            count: Number(serviceMatch[2]),
            totalMs: durationMs(serviceMatch[3]),
            maxMs: serviceMatch[4] === undefined ? null : durationMs(serviceMatch[4]),
          });
        }
      }
    }
  }
  return {
    count: Number(global[1]),
    totalMs: durationMs(global[2]),
    maxMs: durationMs(global[3]),
    core,
    services,
    source: "report",
  };
}

function parseGpu(entries, commandStart, commandEnd) {
  const gpu = pairSpans(entries, OP.Gpu, OP.GpuEnd).paired;
  const frame = pairSpans(entries, OP.Frame, OP.FrameEnd).paired;
  const gpuInCommand = gpu.filter((span) => span.start >= commandStart && span.end <= commandEnd);
  const frameInCommand = frame.filter((span) => span.start >= commandStart && span.end <= commandEnd);
  const phases = new Map();
  for (const entry of entries) {
    if (entry.Op !== OP.GpuPhase) continue;
    if (number(entry.At) < commandStart || number(entry.At) > commandEnd) continue;
    const key = number(entry.A0);
    const current = phases.get(key) ?? { phase: key, count: 0, totalMs: 0, maxMs: 0 };
    const ms = number(entry.A1) / 1000;
    current.count += 1;
    current.totalMs += ms;
    current.maxMs = Math.max(current.maxMs, ms);
    phases.set(key, current);
  }
  return {
    gpuMs: gpuInCommand.reduce((sum, span) => sum + span.duration / 1000, 0),
    frameMs: frameInCommand.reduce((sum, span) => sum + span.duration / 1000, 0),
    gpuCount: gpuInCommand.length,
    frameCount: frameInCommand.length,
    phases: [...phases.values()].sort((a, b) => a.phase - b.phase),
    source: "entries",
  };
}

const PROBE_KIND = {
  PageKey: 1,
  HostKey: 2,
  RingKey: 3,
  GuestInput: 4,
  KeyConsumed: 5,
  FrameStart: 6,
  FramePresent: 7,
  HostFrame: 8,
  Raf: 9,
  Screenshot: 10,
  ConsoleDirty: 22,
  GpuPresent: 23,
  FirstOutput: 35,
  OperationComplete: 36,
  Flush: 37,
  Reap: 38,
  PromptPresent: 39,
};

function probeEntries(snapshot) {
  if (snapshot === null || snapshot === undefined || !Array.isArray(snapshot.Entries)) return [];
  return snapshot.Entries.filter((entry) => Number.isFinite(Number(entry.At)) && Number(entry.At) >= 0);
}

function firstAfter(list, at) {
  for (const entry of list) {
    if (Number(entry.At) >= at) return entry;
  }
  return null;
}

const PROBE_COUNTER_NAME = {
  1: "page-key",
  2: "host-key",
  3: "ring-key",
  6: "frame-start",
  7: "frame-present",
  8: "host-frame",
  9: "raf",
  22: "console-dirty",
  23: "gpu-present",
  27: "cache-lookup",
  28: "cache-hit",
  29: "cache-miss",
  30: "cache-evict",
  31: "cache-invalidate",
  32: "fault",
  33: "request",
  34: "trace-overwrite",
  35: "first-output",
  36: "operation-complete",
  37: "flush",
  38: "reap",
  39: "prompt-present",
  40: "fast-path",
  41: "fallback",
  42: "active-wait",
  43: "passive-block",
};

function summarizeProbe(snapshot, traceEntries = []) {
  if (snapshot === null || snapshot === undefined) return null;
  const entries = probeEntries(snapshot);
  const counters = {};
  for (const [key, value] of Object.entries(snapshot.Counters ?? {})) {
    counters[PROBE_COUNTER_NAME[key] ?? key] = value;
  }
  const traceConsumed = new Map();
  for (const entry of traceEntries) {
    if (entry.Op === 30) {
      const id = Number(entry.A0);
      if (!traceConsumed.has(id)) traceConsumed.set(id, []);
      traceConsumed.get(id).push(entry);
    }
  }
  const groups = new Map();
  for (const kind of Object.values(PROBE_KIND)) groups.set(kind, []);
  for (const entry of entries) {
    const list = groups.get(Number(entry.Kind));
    if (list !== undefined) list.push(entry);
  }
  for (const list of groups.values()) list.sort((left, right) => Number(left.At) - Number(right.At));
  const byId = (kind) => {
    const map = new Map();
    for (const entry of groups.get(kind) ?? []) {
      const id = Number(entry.Id);
      if (!map.has(id)) map.set(id, []);
      map.get(id).push(entry);
    }
    return map;
  };
  const pages = byId(PROBE_KIND.PageKey);
  const hosts = byId(PROBE_KIND.HostKey);
  const rings = byId(PROBE_KIND.RingKey);
  const frames = byId(PROBE_KIND.HostFrame);
  const rafs = byId(PROBE_KIND.Raf);
  const inputs = [];
  for (const [id, pageList] of pages) {
    for (const page of pageList) {
      const at = Number(page.At);
      const host = firstAfter(hosts.get(id) ?? [], at);
      const ring = host === null ? null : firstAfter(rings.get(id) ?? [], Number(host.At));
      const frame = firstAfter(frames.get(id) ?? [], ring === null ? at : Number(ring.At));
      const raf = frame === null ? null : firstAfter(rafs.get(id) ?? [], Number(frame.At));
      const consumed = ring === null ? null : firstAfter(traceConsumed.get(id) ?? [], Number(ring.At));
      inputs.push({
        id,
        key: Number(page.B),
        pageAt: at,
        hostMs: host === null ? null : (Number(host.At) - at) / 1000,
        ringMs: host === null || ring === null ? null : (Number(ring.At) - Number(host.At)) / 1000,
        guestMs: consumed === null ? null : (Number(consumed.At) - (ring === null ? at : Number(ring.At))) / 1000,
        frameMs: frame === null ? null : (Number(frame.At) - at) / 1000,
        ringToFrameMs: ring === null || frame === null ? null : (Number(frame.At) - Number(ring.At)) / 1000,
        rafMs: frame === null || raf === null ? null : (Number(raf.At) - Number(frame.At)) / 1000,
        totalMs: raf === null ? null : (Number(raf.At) - at) / 1000,
      });
    }
  }
  const numeric = (key) => inputs.map((item) => item[key]).filter((value) => Number.isFinite(value));
  const stats = (key) => {
    const values = numeric(key).sort((left, right) => left - right);
    if (values.length === 0) return { count: 0, min: null, median: null, max: null };
    const middle = Math.floor(values.length / 2);
    return {
      count: values.length,
      min: values[0],
      median: values.length % 2 === 0 ? (values[middle - 1] + values[middle]) / 2 : values[middle],
      max: values[values.length - 1],
    };
  };
  const pageCount = inputs.length;
  const hostCount = inputs.filter((item) => item.hostMs !== null).length;
  const ringCount = inputs.filter((item) => item.ringMs !== null).length;
  const guestCount = inputs.filter((item) => item.guestMs !== null).length;
  const frameCount = inputs.filter((item) => item.frameMs !== null).length;
  const rafCount = inputs.filter((item) => item.rafMs !== null).length;
  return {
    enabled: snapshot.Enabled === true,
    mode: snapshot.Mode ?? "event",
    records: Number(snapshot.Records ?? entries.length),
    dropped: Number(snapshot.Dropped ?? 0),
    overwritten: Number(snapshot.Overwritten ?? 0),
    rejected: Number(snapshot.Rejected ?? 0),
    written: Number(snapshot.Written ?? snapshot.Records ?? entries.length),
    capacity: Number(snapshot.Capacity ?? 0),
    pageBytes: Number(snapshot.PageBytes ?? 0),
    audit: snapshot.Audit === true,
    clock: Number(snapshot.Clock ?? 0),
    events: entries.length,
    requests: entries.filter((entry) => requestText(entry) !== "-").length,
    counters,
    counts: {
      pageKey: pageCount,
      hostKey: [...hosts.values()].reduce((sum, list) => sum + list.length, 0),
      ringKey: [...rings.values()].reduce((sum, list) => sum + list.length, 0),
      hostFrame: [...frames.values()].reduce((sum, list) => sum + list.length, 0),
      raf: [...rafs.values()].reduce((sum, list) => sum + list.length, 0),
      framePresent: (groups.get(PROBE_KIND.FramePresent) ?? []).length,
      consoleDirty: (groups.get(PROBE_KIND.ConsoleDirty) ?? []).length,
      gpuPresent: (groups.get(PROBE_KIND.GpuPresent) ?? []).length,
    },
    coverage: {
      host: pageCount === 0 ? null : hostCount / pageCount,
      ring: pageCount === 0 ? null : ringCount / pageCount,
      guest: pageCount === 0 ? null : guestCount / pageCount,
      frame: pageCount === 0 ? null : frameCount / pageCount,
      raf: pageCount === 0 ? null : rafCount / pageCount,
    },
    keysWithFrame: pageCount === 0 ? null : frameCount / pageCount,
    inputs: inputs.slice(-256),
    summary: {
      hostMs: stats("hostMs"),
      ringMs: stats("ringMs"),
      guestMs: stats("guestMs"),
      frameMs: stats("frameMs"),
      ringToFrameMs: stats("ringToFrameMs"),
      rafMs: stats("rafMs"),
      totalMs: stats("totalMs"),
    },
  };
}

function summarizeInsn(entries, programStart, programEnd, programCore, image, debugMap, loadBase) {
  const all = entries.filter(
    (entry) => entry.Op === OP.Insn && number(entry.Core) === programCore
      && number(entry.At) >= programStart && number(entry.At) <= programEnd,
  ).sort((left, right) => number(left.At) - number(right.At));
  const base = loadBase == null || !image ? null : parseCodeBase(loadBase);
  const codeBytes = BigInt(image?.codeBytes ?? 0);
  if (base !== null && base + codeBytes > (1n << 64n)) throw new Error("Loaded CODE range exceeds u64");
  const totals = { targetSamples: 0, targetUnits: 0, outsideSamples: 0, outsideUnits: 0,
    unclassifiedSamples: 0, unclassifiedUnits: 0 };
  const buckets = new Map();
  let previous = null;
  let hasMapped = false;
  for (const entry of all) {
    const pc = BigInt.asUintN(64, BigInt(field64(entry, "A0")));
    const units = Math.max(1, number(field64(entry, "A1"), 1));
    const offset = base === null ? null : pc - base;
    if (offset !== null && (offset < 0n || offset >= codeBytes || offset % INSTRUCTION_BYTES !== 0n)) {
      totals.outsideSamples += 1;
      totals.outsideUnits += units;
      previous = null;
      continue;
    }
    if (offset === null) {
      totals.unclassifiedSamples += 1;
      totals.unclassifiedUnits += units;
    } else {
      totals.targetSamples += 1;
      totals.targetUnits += units;
    }
    const mapped = offset === null ? null : mapSample(debugMap, pc, base);
    const pcLabel = `0x${pc.toString(16)}`;
    const hasSource = Boolean(mapped?.line && mapped.file);
    hasMapped ||= hasSource;
    const label = mapped?.function || (hasSource ? `${mapped.file}:${mapped.line}` : pcLabel);
    const key = `${label}\t${mapped?.file ?? ""}\t${mapped?.line ?? 0}`;
    const bucket = buckets.get(key) ?? {
      name: label,
      file: mapped?.file ?? "",
      line: mapped?.line ?? 0,
      pc: pcLabel,
      units: 0,
      samples: 0,
      sampleMs: 0,
    };
    bucket.units += units;
    bucket.samples += 1;
    buckets.set(key, bucket);
    if (previous !== null) {
      const delta = number(entry.At) - number(previous.entry.At);
      if (delta > 0 && delta <= 50_000) {
        previous.bucket.sampleMs += delta / 1000;
      }
    }
    previous = { entry, bucket };
  }
  return {
    ...totals,
    samples: all.length,
    units: totals.targetUnits + totals.outsideUnits + totals.unclassifiedUnits,
    codeBase: base === null ? null : `0x${base.toString(16)}`,
    mapped: hasMapped,
    top: [...buckets.values()].sort((a, b) => (b.sampleMs || b.units) - (a.sampleMs || a.units)).slice(0, 12),
    source: "entries",
  };
}

function addFinding(list, code, level, confidence, text, evidence = []) {
  list.push({ code, level, confidence, text, evidence });
}

function pct(value, total) {
  if (!Number.isFinite(value) || !Number.isFinite(total) || total <= 0) return 0;
  return Math.max(0, Math.min(100, (value / total) * 100));
}

/**
 * 分析一个 command 窗口。
 * options: { program, commandIndex, debugMap, codeBase, baselineMs }
 */
export function analyzeCommand(capture, options = {}) {
  const commandIndex = Number.isInteger(options.commandIndex) ? options.commandIndex : 0;
  const command = capture?.commands?.[commandIndex];
  if (!command) throw new Error(`capture 没有第 ${commandIndex} 条命令`);
  const entries = Array.isArray(command.entries) ? command.entries : [];
  const commandStart = command.windows?.commandStartAt ?? NaN;
  const commandEnd = command.windows?.commandEndAt ?? NaN;
  const windowSource = command.windows?.source ?? "trace-command-span";
  if (!Number.isFinite(commandStart) || !Number.isFinite(commandEnd)) {
    throw new Error(`命令 ${JSON.stringify(command.command)} 没有完整 Command/CommandEnd 窗口`);
  }
  const commandMs = (commandEnd - commandStart) / 1000;
  const promptAt = Number.isFinite(command.windows?.promptAt) ? command.windows.promptAt : null;
  const svc = pairSpans(entries, OP.Svc, OP.SvcReply);
  const installs = pairSpans(entries, OP.Install, OP.InstallEnd);
  const ports = pairSpans(entries, OP.Port, OP.PortEnd);
  const exchanges = pairSpans(entries, 3, 4);
  const waits = pairSpans(entries, OP.CoreStop, OP.Wake);
  const parentOf = new Map();
  for (const span of [...svc.paired, ...svc.unpaired, ...installs.paired, ...installs.unpaired, ...ports.paired, ...ports.unpaired]) {
    parentOf.set(span.id, span.parent);
  }
  const commandSpanId = number(entries.find((entry) => entry.Op === OP.Command)?.Span, 0);
  parentOf.set(commandSpanId, 0);

  /* spawn 的回复偶尔不在环里（spawn 返回前子任务已开始）；用未配对起点兜底，
     不把有 Install 的外部程序误判成内建。 */
  const spawn = [...svc.paired, ...svc.unpaired]
    .filter((span) => span.a0 === SPAWN_SERVICE && span.start >= commandStart && span.start <= commandEnd)
    .sort((left, right) => left.start - right.start)[0] ?? null;
  const install = installs.paired
    .filter((span) => span.start >= (spawn?.start ?? commandStart) && span.end <= commandEnd)
    .filter((span) => !options.program?.image || span.a1 === options.program.image.bytes)
    .sort((left, right) => left.start - right.start)[0] ?? null;
  const builtin = spawn === null && install === null && !options.program;
  const observedProgram = install !== null;
  const targetUnconfirmed = Boolean(options.program) && !observedProgram;

  const programCore = install?.a0 ?? spawn?.core ?? number(entries.find((entry) => entry.Op === OP.Command)?.Core, 6);
  const sampleStart = install?.end ?? spawn?.end ?? spawn?.start ?? commandStart;
  const programStart = targetUnconfirmed ? commandEnd : sampleStart;
  const exit = targetUnconfirmed ? null : findExits(entries, programStart, commandEnd, programCore);
  const programEnd = exit?.at ?? commandEnd;
  const programMs = Math.max(0, programEnd - programStart) / 1000;
  const shellMs = spawn ? Math.max(0, spawn.start - commandStart) / 1000 : 0;
  const spawnMs = spawn && install ? Math.max(0, install.start - spawn.start) / 1000 : (spawn?.end ? Math.max(0, spawn.end - spawn.start) / 1000 : 0);
  const installMs = install ? Math.max(0, install.end - install.start) / 1000 : 0;
  const startupMs = targetUnconfirmed ? 0 : Math.max(0, programStart - (install?.end ?? spawn?.end ?? spawn?.start ?? commandStart)) / 1000;
  const teardownMs = exit ? Math.max(0, commandEnd - exit.at) / 1000 : 0;
  const promptMs = promptAt !== null && windowSource !== "submit-to-visible-prompt"
    ? Math.max(0, promptAt - commandEnd) / 1000 : null;
  const phaseSum = shellMs + spawnMs + installMs + startupMs + programMs + teardownMs;
  const phaseSumErrorMs = Math.abs(commandMs - phaseSum);
  const unaccountedMs = Math.max(0, commandMs - phaseSum);
  const programCoreShared = observedProgram && programCore === number(entries.find((entry) => entry.Op === OP.Command)?.Core, -1);

  const roots = new Set([number(entries.find((entry) => entry.Op === OP.Command)?.Span, 0), spawn?.id ?? 0, install?.id ?? 0]);
  const inProgram = (span) => observedProgram && span.end !== null
    && span.start >= programStart && span.end <= programEnd
    && scopeMatches(span, programStart, programEnd, programCore, parentOf, roots);

  const dispatchBySpan = new Map();
  for (const entry of entries) {
    if (entry.Op === OP.Dispatch && entry.Span > 0) dispatchBySpan.set(entry.Span, number(entry.At));
  }

  const serviceRows = new Map();
  for (const span of svc.paired) {
    if (!inProgram(span)) continue;
    const service = span.a0;
    const current = serviceRows.get(service) ?? {
      service,
      name: serviceName(service),
      count: 0,
      totalMs: 0,
      maxMs: 0,
      queueMs: 0,
    };
    const duration = span.duration / 1000;
    current.count += 1;
    current.totalMs += duration;
    current.maxMs = Math.max(current.maxMs, duration);
    const dispatched = dispatchBySpan.get(span.id);
    if (dispatched !== undefined) current.queueMs += Math.max(0, (dispatched - span.start) / 1000);
    serviceRows.set(service, current);
  }
  const services = [...serviceRows.values()].sort((left, right) => right.totalMs - left.totalMs);
  const svcMs = services.reduce((sum, row) => sum + row.totalMs, 0);
  const svcCount = services.reduce((sum, row) => sum + row.count, 0);
  const queueMs = services.reduce((sum, row) => sum + row.queueMs, 0);

  const waitRows = [];
  for (const span of waits.paired) {
    if (!observedProgram || span.start < programStart || span.end > programEnd) continue;
    if (span.core !== programCore && !parentChain(span, parentOf).some((id) => roots.has(id))) continue;
    waitRows.push({
      core: span.core,
      reason: STOP_REASONS[span.a0] ?? `reason-${span.a0}`,
      ms: span.duration / 1000,
      at: span.start,
    });
  }
  const waitMs = waitRows.reduce((sum, row) => sum + row.ms, 0);

  const portRows = [];
  for (const span of ports.paired) {
    if (!inProgram(span)) continue;
    const kind = Math.floor(span.a0 / 256);
    const port = span.a0 % 256;
    portRows.push({
      port,
      kind,
      kindName: PORT_KINDS[kind] ?? `kind-${kind}`,
      bytes: number(span.a1),
      ms: span.duration / 1000,
    });
  }
  const portBytes = portRows.reduce((sum, row) => sum + row.bytes, 0);
  const portMs = portRows.reduce((sum, row) => sum + row.ms, 0);

  const execByCore = new Map();
  for (const entry of entries) {
    if (entry.Op !== OP.Exec) continue;
    if (number(entry.At) < commandStart || number(entry.At) > commandEnd) continue;
    const core = number(entry.Core);
    execByCore.set(core, (execByCore.get(core) ?? 0) + number(entry.A0));
  }
  const targetExec = observedProgram ? execByCore.get(programCore) ?? 0 : 0;
  const kernelExec = execByCore.get(2) ?? 0;
  const execTotal = [...execByCore.values()].reduce((sum, value) => sum + value, 0);

  const insn = summarizeInsn(entries, sampleStart, programEnd, programCore, options.program?.image,
    options.debugMap, observedProgram ? options.codeBase : null);
  const probe = summarizeProbe(options.probe ?? null, entries);
  const staticInstructions = Number.isFinite(options.program?.image?.instructions) ? options.program.image.instructions : null;
  const staticPerExecuted = staticInstructions !== null && targetExec > 0 ? staticInstructions / targetExec : null;
  const ips = programMs > 0 && targetExec > 0 ? targetExec / (programMs / 1000) : null;

  const memoryRaw = parseMemoryReport(command.report);
  const memory = memoryRaw === null ? null : {
    ...memoryRaw,
    target: observedProgram ? memoryRaw.core.find((row) => row.core === programCore) ?? null : null,
  };
  const gpu = parseGpu(entries, commandStart, commandEnd);
  const displayMs = Math.max(gpu.gpuMs, gpu.frameMs);
  const coreStops = new Map();
  for (const entry of entries) {
    if (entry.Op !== OP.CoreStop) continue;
    if (number(entry.At) < commandStart || number(entry.At) > commandEnd) continue;
    const key = number(entry.A0);
    coreStops.set(key, (coreStops.get(key) ?? 0) + 1);
  }
  const hostEvents = new Map();
  for (const entry of entries) {
    if (entry.Op !== 16) continue;
    const key = number(entry.A0);
    hostEvents.set(key, (hostEvents.get(key) ?? 0) + 1);
  }

  const prePostMs = Math.max(0, commandMs - programMs);
  const residualMs = Math.max(0, programMs - svcMs - displayMs);
  const programPartsErrorMs = Math.abs(programMs - (svcMs + displayMs + residualMs));
  const prePostShare = pct(prePostMs, commandMs);
  const programShare = pct(programMs, commandMs);
  const svcShare = pct(svcMs, programMs);
  const displayShare = pct(displayMs, programMs);
  const residualShare = pct(residualMs, programMs);
  const waitShare = pct(waitMs, programMs);
  const queueShare = pct(queueMs, programMs);
  const memoryCoreMs = memory?.target?.totalMs ?? 0;
  const memoryShare = pct(memoryCoreMs, programMs);
  const svcPer1kExec = targetExec > 0 ? (svcCount / targetExec) * 1000 : null;

  const findings = [];
  if (builtin) {
    addFinding(findings, "builtin", "observation", "E1", "没有外部程序 Install/spawn 事件，也没有指定外部程序。", []);
  }
  if (options.program && install === null) {
    addFinding(findings, "install-unobserved", "limitation", "E1", "没有目标 Install 事件；程序窗口及其执行核未独立确认。", []);
  }
  if (programCoreShared) {
    addFinding(
      findings,
      "shared-core",
      "limitation",
      "E1",
      `目标核 ${programCore} 与命令壳同核；Exec 计数包含同核壳/服务，不能把全部执行条数归给程序。`,
      [`programCore=${programCore}`],
    );
  }
  if (staticPerExecuted !== null && staticPerExecuted >= 5) {
    addFinding(
      findings,
      "static-image",
      "candidate",
      "E2",
      `静态指令 ${staticInstructions}，目标核执行 ${targetExec}，静态/动态 ${staticPerExecuted.toFixed(2)}x；先查装载、静态链接和未执行代码。`,
      [`image=${options.program?.guest ?? "?"}`, `instructions=${staticInstructions}`, `executed=${targetExec}`],
    );
  }
  if (observedProgram && prePostShare >= 50) {
    addFinding(
      findings,
      "pre-post",
      "candidate",
      "E2",
      `壳/启动/收尾占命令 ${prePostShare.toFixed(1)}%（${prePostMs.toFixed(1)}ms），大于程序窗口 ${programMs.toFixed(1)}ms；先查固定启动成本。`,
      [`shell=${shellMs.toFixed(1)}ms`, `spawn=${spawnMs.toFixed(1)}ms`, `install=${installMs.toFixed(1)}ms`, `teardown=${teardownMs.toFixed(1)}ms`],
    );
  }
  if (svcShare >= 25) {
    addFinding(
      findings,
      "service",
      "candidate",
      "E2",
      `程序窗口内服务 span 占 ${svcShare.toFixed(1)}%（${svcMs.toFixed(1)}ms，${svcCount} 次）；先看 top service 和 ABI 参数搬运。`,
      services.slice(0, 5).map((row) => `${row.name}: ${row.totalMs.toFixed(1)}ms x${row.count}`),
    );
  }
  const topService = services[0];
  if (topService !== undefined && programMs > 0 && topService.totalMs / programMs >= 0.4) {
    const share = (topService.totalMs / programMs) * 100;
    addFinding(
      findings,
      "service-dominates",
      "candidate",
      "E2",
      `${topService.name} 占程序窗口 ${share.toFixed(1)}%（${topService.totalMs.toFixed(1)}ms，${topService.count} 次）。`,
      [`service=${topService.name}`, `ms=${topService.totalMs.toFixed(1)}`, `count=${topService.count}`],
    );
  }
  if (queueShare >= 10) {
    addFinding(
      findings,
      "queue",
      "candidate",
      "E2",
      `服务排队占程序窗口 ${queueShare.toFixed(1)}%（${queueMs.toFixed(1)}ms）；先查监督核调度/取走。`,
      services.filter((row) => row.queueMs > 0).slice(0, 5).map((row) => `${row.name}: queue ${row.queueMs.toFixed(1)}ms`),
    );
  }
  if (waitShare >= 20) {
    addFinding(
      findings,
      "wait",
      "candidate",
      "E2",
      `明确 wait 占程序窗口 ${waitShare.toFixed(1)}%（${waitMs.toFixed(1)}ms）；先确认等待对象，不要把父等子算成调度。`,
      waitRows.slice(0, 5).map((row) => `${row.reason} core=${row.core} ${row.ms.toFixed(1)}ms`),
    );
  }
  if (observedProgram && displayShare >= 20) {
    addFinding(
      findings,
      "display",
      "candidate",
      "E2",
      `显示路径占程序窗口 ${displayShare.toFixed(1)}%（${displayMs.toFixed(1)}ms）；先查 GPU/frame。`,
      [`gpu=${gpu.gpuMs.toFixed(1)}ms`, `frame=${gpu.frameMs.toFixed(1)}ms`],
    );
  }
  if (memoryShare >= 20) {
    addFinding(
      findings,
      "memory",
      "candidate",
      "E2",
      `目标核访存批次占程序窗口 ${memoryShare.toFixed(1)}%（${memoryCoreMs.toFixed(1)}ms；全局 ${(memory?.totalMs ?? 0).toFixed(1)}ms/${memory?.count ?? 0} 批）；宿主侧批次可能与其他 span 重叠。`,
      [`memoryCore=${memory?.target?.count ?? 0}`, `memoryCoreMax=${(memory?.target?.maxMs ?? 0).toFixed(1)}ms`],
    );
  }
  if (residualShare >= 50 && targetExec > 0) {
    addFinding(
      findings,
      "residual",
      "candidate",
      "E2",
      `程序窗口扣除服务/显示后仍有 ${residualShare.toFixed(1)}%（${residualMs.toFixed(1)}ms）残差，主要是用户执行/未细分主机路径；结合 ${targetExec} 条执行和 ${insn.targetSamples} 条采样看热点。`,
      [`ips=${ips === null ? "?" : ips.toFixed(0)} instr/s`, `mode=${options.program?.image?.mode ?? "?"}`],
    );
  }
  if (insn.targetSamples > 0 && insn.targetSamples < 100) {
    addFinding(findings, "sample-low", "limitation", "E1", `目标核只有 ${insn.targetSamples} 条 Insn 采样；短程序热点置信度低，需要增加 repeat/采样。`, []);
  }
  const exitCode = command.exitCode ?? null;
  const exitCodeSource = command.exitCodeSource ?? "none";
  if (exitCode === null) {
    addFinding(findings, "exit-unknown", "limitation", "E1", "命令窗口内没有看到 ProcessExit/TaskExit；退出码未知，程序完成性只按提示符判断。", []);
  } else if (exitCode !== 0) {
    addFinding(findings, "exit-nonzero", "observation", "E1", `命令退出码为 ${exitCode}；核对该命令的预期退出码。`, [`exit=${exitCode}`, `source=${exitCodeSource}`]);
  }
  if (!insn.mapped) {
    addFinding(findings, "unmapped", "limitation", "E1", "没有可定位到源码的 ZCP3 样本；需有效侧车、装载基址及 Insn 事件。", []);
  }
  if (probe !== null && probe.dropped > 0) {
    addFinding(findings, "probe-dropped", "limitation", "E1", `PerfProbe 丢弃 ${probe.dropped} 条记录；输入/显示样本不完整。`, [`records=${probe.records}`]);
  }
  if (probe !== null && probe.counts.pageKey > 0 && probe.counts.hostFrame === 0) {
    addFinding(findings, "probe-input-frame", "limitation", "E1", "有输入记录但没有任何 host frame；输入到显示链路未覆盖。", []);
  }
  if (unaccountedMs > commandMs * 0.25) {
    addFinding(findings, "unattributed", "limitation", "E1", `阶段合计后仍有 ${unaccountedMs.toFixed(1)}ms（${pct(unaccountedMs, commandMs).toFixed(1)}%）未归属；不要下强结论。`, []);
  }
  if (phaseSumErrorMs > 1) {
    addFinding(findings, "phase-mismatch", "limitation", "E1", `阶段合计与 command 窗口差 ${phaseSumErrorMs.toFixed(2)}ms；时间轴事件可能不完整。`, []);
  }
  if (programPartsErrorMs > 1) {
    addFinding(findings, "parts-mismatch", "limitation", "E1", `program 内 services/display/residual 与 program 窗口差 ${programPartsErrorMs.toFixed(2)}ms。`, []);
  }

  return {
    command: command.command,
    commandIndex,
    commandStart,
    commandEnd,
    commandMs,
    windowSource,
    promptAt,
    builtin,
    spawn: spawn === null ? null : {
      span: spawn.id,
      start: spawn.start,
      end: spawn.end,
      core: spawn.core,
      ms: spawnMs,
      replyObserved: spawn.end !== null,
    },
    install: install === null ? null : {
      span: install.id,
      start: install.start,
      end: install.end,
      core: install.a0,
      bytes: install.a1,
      ms: installMs,
    },
    program: {
      core: targetUnconfirmed ? null : programCore,
      sharedCore: programCoreShared,
      start: targetUnconfirmed ? null : programStart,
      end: targetUnconfirmed ? null : programEnd,
      wallMs: targetUnconfirmed ? null : programMs,
      windowSource: observedProgram ? exit?.source ?? "command-end" : "unconfirmed",
      exit,
    },
    phases: {
      shellMs: targetUnconfirmed && !spawn ? null : shellMs,
      spawnMs: targetUnconfirmed && !spawn?.end ? null : spawnMs,
      installMs: targetUnconfirmed ? null : installMs,
      startupMs: targetUnconfirmed ? null : startupMs,
      programMs: targetUnconfirmed ? null : programMs,
      teardownMs: targetUnconfirmed ? null : teardownMs,
      promptMs,
      unaccountedMs,
    },
    exec: {
      total: execTotal,
      target: targetExec,
      kernel: kernelExec,
      byCore: Object.fromEntries([...execByCore.entries()].sort((a, b) => b[1] - a[1])),
      ips,
      staticPerExecuted,
    },
    insn,
    probe,
    services: {
      count: svcCount,
      totalMs: svcMs,
      queueMs,
      maxMs: services.reduce((max, row) => Math.max(max, row.maxMs), 0),
      per1kExec: svcPer1kExec,
      rows: services,
    },
    wait: { totalMs: waitMs, rows: waitRows },
    ports: {
      count: portRows.length,
      bytes: portBytes,
      ms: portMs,
      rows: portRows.sort((left, right) => right.bytes - left.bytes).slice(0, 20),
    },
    memory,
    gpu,
    coreStops: Object.fromEntries([...coreStops.entries()].sort((a, b) => b[1] - a[1]).map(([key, value]) => [STOP_REASONS[key] ?? `reason-${key}`, value])),
    hostEvents: Object.fromEntries([...hostEvents.entries()].sort((a, b) => b[1] - a[1])),
    attribution: {
      prePostMs: targetUnconfirmed ? null : prePostMs,
      prePostShare: targetUnconfirmed ? null : prePostShare,
      programMs: targetUnconfirmed ? null : programMs,
      programShare: targetUnconfirmed ? null : programShare,
      svcMs,
      svcShare,
      queueMs,
      queueShare,
      waitMs,
      waitShare,
      displayMs,
      displayShare,
      residualMs: targetUnconfirmed ? null : residualMs,
      residualShare: targetUnconfirmed ? null : residualShare,
      memoryMs: memoryCoreMs,
      memoryGlobalMs: memory?.totalMs ?? null,
      memoryShare,
      ips,
      staticPerExecuted,
    },
    findings,
    quality: {
      records: command.status?.Records ?? null,
      dropped: command.status?.Dropped ?? null,
      overwritten: command.status?.Overwritten ?? null,
      rejected: command.status?.Rejected ?? null,
      capacity: command.status?.Capacity ?? null,
      audit: command.status?.Audit ?? null,
      pending: command.status?.Pending ?? null,
      faults: Array.isArray(command.faults) ? command.faults.length : null,
      stops: Array.isArray(command.stops) ? command.stops.length : null,
      exitKnown: exitCode !== null,
      exitCode,
      exitCodeSource,
      sharedCore: programCoreShared,
      mapped: insn.mapped,
      targetSamples: insn.targetSamples,
      targetUnits: insn.targetUnits,
      outsideUnits: insn.outsideUnits,
      probeDropped: probe?.dropped ?? null,
      probeFrameCoverage: probe?.coverage?.frame ?? null,
      unaccountedMs,
      phaseSumErrorMs,
      programPartsErrorMs,
      commandEndedAtPrompt: promptMs !== null && Math.abs(promptAt - commandEnd) < 1000,
    },
  };
}

function stats(values) {
  const clean = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (clean.length === 0) return { count: 0, min: null, median: null, max: null };
  const middle = Math.floor(clean.length / 2);
  const median = clean.length % 2 === 1 ? clean[middle] : (clean[middle - 1] + clean[middle]) / 2;
  return { count: clean.length, min: clean[0], median, max: clean[clean.length - 1] };
}

function node(list, values) {
  return {
    count: values.length,
    min: values.length > 0 ? Math.min(...values) : null,
    median: values.length > 0 ? stats(values).median : null,
    max: values.length > 0 ? Math.max(...values) : null,
    values: values.map((value) => Number.isFinite(value) ? Math.round(value * 1000) / 1000 : null),
  };
}

/**
 * 聚合多次有效样本。只对 valid 样本做统计。
 */
export function aggregateSamples(samples, options = {}) {
  if (!Array.isArray(samples) || samples.length === 0) throw new Error("没有有效样本");
  const get = (sample, path) => path.split(".").reduce((value, key) => value?.[key], sample);
  const fields = [
    "commandMs",
    "phases.shellMs",
    "phases.spawnMs",
    "phases.installMs",
    "phases.startupMs",
    "phases.programMs",
    "phases.teardownMs",
    "phases.promptMs",
    "phases.unaccountedMs",
    "exec.total",
    "exec.target",
    "exec.kernel",
    "exec.ips",
    "exec.staticPerExecuted",
    "services.count",
    "services.totalMs",
    "services.queueMs",
    "services.maxMs",
    "services.per1kExec",
    "wait.totalMs",
    "ports.bytes",
    "ports.ms",
    "gpu.gpuMs",
    "gpu.frameMs",
    "memory.totalMs",
    "memory.count",
    "attribution.prePostMs",
    "attribution.prePostShare",
    "attribution.programMs",
    "attribution.programShare",
    "attribution.svcMs",
    "attribution.svcShare",
    "attribution.queueMs",
    "attribution.queueShare",
    "attribution.waitMs",
    "attribution.waitShare",
    "attribution.displayMs",
    "attribution.displayShare",
    "attribution.residualMs",
    "attribution.residualShare",
    "attribution.memoryMs",
    "attribution.memoryGlobalMs",
    "attribution.memoryShare",
    "attribution.ips",
    "attribution.staticPerExecuted",
  ];
  const summary = {};
  for (const field of fields) {
    const values = samples.map((sample) => get(sample, field)).filter(Number.isFinite);
    summary[field] = stats(values);
  }
  const representative = [...samples].sort((left, right) => left.commandMs - right.commandMs)[Math.floor(samples.length / 2)];
  const findings = [];
  const byCode = new Map();
  for (const sample of samples) {
    for (const finding of sample.findings) {
      const current = byCode.get(finding.code) ?? { ...finding, count: 0 };
      current.count += 1;
      byCode.set(finding.code, current);
    }
  }
  for (const finding of byCode.values()) {
    if (finding.count >= Math.ceil(samples.length / 2)) findings.push(finding);
  }
  const valid = samples.length;
  const confidence = valid >= 5 ? "E2" : (valid >= 3 ? "E2" : "E1");
  return {
    samples: valid,
    confidence,
    representative,
    summary,
    findings,
    quality: {
      validRuns: valid,
      sharedCoreRuns: samples.filter((sample) => sample.program.sharedCore).length,
      mappedRuns: samples.filter((sample) => sample.quality.mapped).length,
      exitKnownRuns: samples.filter((sample) => sample.quality.exitKnown).length,
      dropped: samples.reduce((sum, sample) => sum + (sample.quality.dropped ?? 0), 0),
      faults: samples.reduce((sum, sample) => sum + (sample.quality.faults ?? 0), 0),
      minTargetSamples: Math.min(...samples.map((sample) => sample.quality.targetSamples ?? 0)),
      maxPhaseSumErrorMs: Math.max(...samples.map((sample) => sample.quality.phaseSumErrorMs ?? 0)),
      maxProgramPartsErrorMs: Math.max(...samples.map((sample) => sample.quality.programPartsErrorMs ?? 0)),
    },
    baseline: options.baseline ?? null,
  };
}

/**
 * 比较两份 perf.json。只有差值超过两边范围的一半才标 changed；
 * 否则写 within-noise，不把抖动当优化。
 */
export function compareReports(base, head) {
  if (!base || !head || base.schema !== PERF_SCHEMA || head.schema !== PERF_SCHEMA) {
    throw new Error("--compare 需要两份 zeros.ztrace.perf/1");
  }
  const baseWindow = base.aggregate?.representative?.windowSource ?? "trace-command-span";
  const headWindow = head.aggregate?.representative?.windowSource ?? "trace-command-span";
  const fields = [
    ["wall", "commandMs"],
    ["shell", "phases.shellMs"],
    ["spawn", "phases.spawnMs"],
    ["install", "phases.installMs"],
    ["program", "phases.programMs"],
    ["teardown", "phases.teardownMs"],
    ["services", "attribution.svcMs"],
    ["queue", "attribution.queueMs"],
    ["residual", "attribution.residualMs"],
    ["memoryTarget", "attribution.memoryMs"],
  ];
  const rows = [];
  for (const [name, key] of baseWindow === headWindow ? fields : []) {
    const left = base.aggregate?.summary?.[key] ?? null;
    const right = head.aggregate?.summary?.[key] ?? null;
    if (left === null || right === null || !Number.isFinite(left.median) || !Number.isFinite(right.median)) continue;
    const delta = right.median - left.median;
    const noise = ((left.max ?? left.median) - (left.min ?? left.median) + (right.max ?? right.median) - (right.min ?? right.median)) / 2;
    rows.push({
      name,
      baseMs: left.median,
      headMs: right.median,
      deltaMs: delta,
      baseRangeMs: (left.max ?? left.median) - (left.min ?? left.median),
      headRangeMs: (right.max ?? right.median) - (right.min ?? right.median),
      noiseMs: noise,
      verdict: Math.abs(delta) > noise ? "changed" : "within-noise",
    });
  }
  return {
    base: {
      generatedAt: base.generatedAt ?? null,
      program: base.program?.guest ?? null,
      samples: base.aggregate?.samples ?? null,
      windowSource: baseWindow,
    },
    head: {
      generatedAt: head.generatedAt ?? null,
      program: head.program?.guest ?? null,
      samples: head.aggregate?.samples ?? null,
      windowSource: headWindow,
    },
    rows,
    verdict: rows.length === 0 ? "not-comparable" : rows.some((row) => row.verdict === "changed") ? "changed" : "within-noise",
  };
}

export function formatMs(value) {
  if (!Number.isFinite(value)) return "?";
  if (Math.abs(value) >= 1000) return `${(value / 1000).toFixed(2)}s`;
  return `${value.toFixed(1)}ms`;
}

export function formatPct(value) {
  return Number.isFinite(value) ? `${value.toFixed(1)}%` : "?";
}

export function renderText(report) {
  const aggregate = report.aggregate;
  const sample = aggregate.representative;
  const s = aggregate.summary;
  const med = (field) => s[field]?.median;
  const line = [];
  line.push(`ztrace-perf: ${sample.command}`);
  line.push(`schema: ${report.schema}`);
  line.push(`program: ${report.program.guest}`);
  line.push(`image: ${report.program.image.kind}/${report.program.image.mode}  ${report.program.image.bytes} B` + (report.program.image.instructions !== null ? `  ${report.program.image.instructions} instr  code=${report.program.image.codeBytes} B` : ""));
  line.push(`samples: ${aggregate.samples} valid, ${report.invalid.length} invalid, warmup=${report.warmup}`);
  line.push(`wall (${sample.windowSource ?? "trace-command-span"}): median ${formatMs(med("commandMs"))} (${formatMs(s.commandMs?.min)} .. ${formatMs(s.commandMs?.max)})`);
  const mainFinding = aggregate.findings.find((finding) => finding.level === "candidate") ?? aggregate.findings[0];
  if (mainFinding !== undefined) line.push(`结论: ${mainFinding.text}`);
  line.push("");
  line.push("时间去向（代表样本：wall 接近中位；分项可相加）:");
  line.push(`  shell_parse   ${formatMs(sample.phases.shellMs)}  ${formatPct(pct(sample.phases.shellMs, sample.commandMs))}`);
  line.push(`  spawn         ${formatMs(sample.phases.spawnMs)}  ${formatPct(pct(sample.phases.spawnMs, sample.commandMs))}`);
  line.push(`  install       ${formatMs(sample.phases.installMs)}  ${formatPct(pct(sample.phases.installMs, sample.commandMs))}`);
  line.push(`  startup       ${formatMs(sample.phases.startupMs)}  ${formatPct(pct(sample.phases.startupMs, sample.commandMs))}`);
  line.push(`  program       ${formatMs(sample.phases.programMs)}  ${formatPct(sample.attribution.programShare)}`);
  line.push(`    services    ${formatMs(sample.attribution.svcMs)}  ${formatPct(sample.attribution.svcShare)} (inclusive; wait 另列)`);
  line.push(`    wait        ${formatMs(sample.attribution.waitMs)}  ${formatPct(sample.attribution.waitShare)}`);
  line.push(`    display     ${formatMs(sample.attribution.displayMs)}  ${formatPct(sample.attribution.displayShare)}`);
  line.push(`    residual    ${formatMs(sample.attribution.residualMs)}  ${formatPct(sample.attribution.residualShare)} (用户执行/未细分)`);
  line.push(`  teardown      ${formatMs(sample.phases.teardownMs)}  ${formatPct(pct(sample.phases.teardownMs, sample.commandMs))}`);
  line.push(`  prompt        ${formatMs(sample.phases.promptMs)}`);
  line.push(`  未归属        ${formatMs(sample.phases.unaccountedMs)}`);
  line.push("");
  line.push("执行/镜像:");
  line.push(`  target core ${sample.program.core}${sample.program.sharedCore ? " (shared with shell)" : ""}`);
  line.push(`  exit ${sample.program.exit === null || sample.program.exit === undefined ? "unknown" : sample.program.exit.code}`);
  line.push(`  exec target ${sample.exec.target}  kernel core2 ${sample.exec.kernel}  total ${sample.exec.total}`);
  line.push(`  ips ${sample.exec.ips === null ? "?" : Math.round(sample.exec.ips)} instr/s  static/executed ${sample.exec.staticPerExecuted === null ? "?" : sample.exec.staticPerExecuted.toFixed(2)}x`);
  line.push(`  Insn target ${sample.insn.targetSamples} samples / ${sample.insn.targetUnits} units  outside ${sample.insn.outsideSamples}/${sample.insn.outsideUnits}  unclassified ${sample.insn.unclassifiedSamples}/${sample.insn.unclassifiedUnits}`);
  line.push(`  source map ${sample.quality.mapped ? "yes" : "no"}`);
  line.push("");
  line.push("热点服务（程序窗口）:");
  for (const row of sample.services.rows.slice(0, 8)) {
    line.push(`  ${row.name.padEnd(10)} ${formatMs(row.totalMs).padStart(9)}  x${row.count}  queue=${formatMs(row.queueMs)}`);
  }
  if (sample.insn.top.length > 0) {
    line.push("");
    line.push("指令采样热点:");
    for (const row of sample.insn.top.slice(0, 8)) {
      line.push(`  ${String(row.name).padEnd(34)} units=${row.units} samples=${row.samples} sampleMs=${row.sampleMs.toFixed(1)}`);
    }
  }
  if (sample.probe) {
    line.push("");
    line.push("PerfProbe 输入/显示:");
    line.push(`  mode=${sample.probe.mode} records=${sample.probe.records} dropped=${sample.probe.dropped} events=${sample.probe.events} counters=${JSON.stringify(sample.probe.counters)}`);
    line.push(`  counts page=${sample.probe.counts.pageKey} host=${sample.probe.counts.hostKey} ring=${sample.probe.counts.ringKey} gpuPresent=${sample.probe.counts.gpuPresent} framePresent=${sample.probe.counts.framePresent} consoleDirty=${sample.probe.counts.consoleDirty} hostFrame=${sample.probe.counts.hostFrame} raf=${sample.probe.counts.raf} keysWithFrame=${sample.probe.keysWithFrame === null ? "?" : (sample.probe.keysWithFrame * 100).toFixed(1) + "%"}`);
    line.push(`  page->host ${formatMs(sample.probe.summary.hostMs.median)}  host->ring ${formatMs(sample.probe.summary.ringMs.median)}  ring->guest ${formatMs(sample.probe.summary.guestMs.median)}`);
    line.push(`  ring->frame ${formatMs(sample.probe.summary.ringToFrameMs.median)}  frame->raf ${formatMs(sample.probe.summary.rafMs.median)}  input->frame ${formatMs(sample.probe.summary.frameMs.median)}  input->raf ${formatMs(sample.probe.summary.totalMs.median)}`);
  }
  line.push("");
  line.push("访存/显示:");
  line.push(`  memory batches ${sample.memory?.count ?? "?"} global=${formatMs(sample.memory?.totalMs)} (not additive) max=${formatMs(sample.memory?.maxMs)}; target core=${formatMs(sample.memory?.target?.totalMs)}`);
  line.push(`  gpu=${formatMs(sample.gpu.gpuMs)} frame=${formatMs(sample.gpu.frameMs)} phases=${sample.gpu.phases.map((phase) => `${phase.phase}:${phase.totalMs.toFixed(1)}ms`).join(",") || "-"}`);
  line.push("");
  line.push("结论候选:");
  for (const finding of aggregate.findings) {
    line.push(`  [${finding.confidence}/${finding.level}] ${finding.text}`);
    if (finding.evidence?.length) {
      for (const evidence of finding.evidence.slice(0, 3)) line.push(`      - ${evidence}`);
    }
  }
  line.push("");
  line.push("质量:");
  line.push(`  valid=${aggregate.quality.validRuns} sharedCore=${aggregate.quality.sharedCoreRuns} mapped=${aggregate.quality.mappedRuns} exitKnown=${aggregate.quality.exitKnownRuns}`);
  line.push(`  dropped=${aggregate.quality.dropped} faults=${aggregate.quality.faults} minTargetSamples=${aggregate.quality.minTargetSamples}`);
  line.push(`  phaseSumErrorMax=${aggregate.quality.maxPhaseSumErrorMs?.toFixed(3) ?? "?"}ms partsErrorMax=${aggregate.quality.maxProgramPartsErrorMs?.toFixed(3) ?? "?"}ms`);
  if (report.baseline) {
    line.push(`  baseline ${report.baseline.program}: ${formatMs(report.baseline.medianMs)} median -> target delta ${formatMs(med("commandMs") - report.baseline.medianMs)}`);
  }
  if (report.comparison) {
    line.push("");
    line.push(`对比: ${report.comparison.base.program} -> ${report.comparison.head.program}  verdict=${report.comparison.verdict}`);
    for (const row of report.comparison.rows) {
      line.push(`  ${row.name.padEnd(12)} ${formatMs(row.baseMs)} -> ${formatMs(row.headMs)}  delta=${formatMs(row.deltaMs)}  ${row.verdict}`);
    }
  }
  line.push("");
  line.push("限制:");
  for (const limitation of report.limitations) line.push(`  - ${limitation}`);
  line.push("");
  line.push(`capture: ${report.capturePath}`);
  line.push(`raw: ${report.outDir}`);
  return line.join("\n");
}
