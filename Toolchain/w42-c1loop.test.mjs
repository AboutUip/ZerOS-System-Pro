/**
 * W42 C1 line-50 closure: AST loop lowering for cross-block UTF-8 <-> UTF-32
 * character conversion, UTF-8 scalar-count/encoding-state checks, and
 * multi-byte pattern fills onto registered ZCP3 transcode/scan/spread
 * instructions.
 *
 * Real Obr sources are compiled freestanding with and without `-no-block-lower`,
 * decoded/disassembled through `zbin-tool debug --text`, and executed on
 * ZbinRuntime/Zcp3Core. Scalar and optimized images are compared for return
 * code and byte-exact local memory over valid/invalid UTF-8, truncated
 * sequences, cross-block chunk boundaries, capacities, overlap, volatile,
 * MMIO and dynamic alias cases. Metrics report machine instruction counts,
 * block-instruction counts and peak frame (temporary) bytes.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { compilerTool } from "./Build/CheckRuntime.mjs";
import { languageTestWork } from "./obr-language-test-work.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const obrc = compilerTool("obrc");
const zbinTool = compilerTool("zbin-tool");
const lib = path.join(repo, "Compiler/ObrCompiler/lib");
const memoryDir = path.join(repo, "ZerOS-PRO/Hardware/Memory");
const work = languageTestWork("w42-c1loop");

async function loadRuntime() {
  const { outputFiles } = await build({
    stdin: {
      contents: `import { ZerOS as CoreRoot } from "./Native/Zcp3Core";
        import { ZerOS as RuntimeRoot } from "./Native/ZbinRuntime";
        export const repeatOpcode = CoreRoot.Hardware.Cpu.Zcp3Opcodes.find(op => op.name === "repeat").opcode;
        export const Runtime = RuntimeRoot.Hardware.Cpu;`,
      resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
      sourcefile: "w42-c1loop-entry.ts",
    },
    bundle: true, write: false, format: "esm", platform: "node", target: "es2022",
  });
  return await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
}
const { Runtime, repeatOpcode } = await loadRuntime();

const BUF64_FIELDS = Array.from({ length: 64 }, (_, index) => `long w${String(index)};`).join(" ");
const DECLS = `struct Buf64 { ${BUF64_FIELDS} }
@Packed struct PackedBuf64 { ${BUF64_FIELDS} }
union UnionBuf64 { PackedBuf64 raw; }
@Packed struct Small24 { long a; long b; long c; }
@Packed struct Small16 { long a; long b; }`;

const TYPES = {
  Buf64: { words: 64, cap: 512 },
  PackedBuf64: { words: 64, cap: 512 },
  UnionBuf64: { words: 64, cap: 512 },
  Small24: { words: 3, cap: 24 },
  Small16: { words: 2, cap: 16 },
};

function compile(name, source, scalar) {
  const input = path.join(work, `${name}.obr`);
  const output = path.join(work, `${name}${scalar ? "-scalar" : "-opt"}.zbin`);
  fs.writeFileSync(input, source, "utf8");
  // Keep CRT binding copies out of the loop instruction counts.
  const args = [input, "--freestanding", "-I", lib, "-I", memoryDir];
  if (scalar) args.push("-no-block-lower");
  args.push("-o", output);
  const result = spawnSync(obrc, args, { encoding: "utf8", timeout: 120000, windowsHide: true });
  assert.equal(result.status, 0, `${name}: ${result.stderr || result.stdout}\n${source}`);
  return fs.readFileSync(output);
}

function metrics(zbinPath) {
  const result = spawnSync(zbinTool, ["debug", zbinPath, "--text"], {
    encoding: "utf8", timeout: 120000, windowsHide: true,
  });
  assert.equal(result.status, 0, `zbin-tool debug failed: ${result.stderr}`);
  const lines = result.stdout.split(/\r?\n/);
  let instructions = 0;
  const counts = {
    move: 0, movev: 0, repeat: 0, span: 0, compare: 0, locate: 0, scan: 0, scanv: 0,
    vector: 0, spread: 0, transcode: 0,
  };
  let peakFrameBytes = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!/^#\d+ /.test(line)) continue;
    instructions += 1;
    const mnemonicMatch = /:\s*([a-z][a-z0-9]*)\b/.exec(line);
    if (mnemonicMatch && Object.prototype.hasOwnProperty.call(counts, mnemonicMatch[1])) {
      counts[mnemonicMatch[1]] += 1;
    }
    const frame = /const r30,0,0,0,0,(\d+)/.exec(line);
    if (frame && index + 1 < lines.length && /sub r63,r63,r30/.test(lines[index + 1])) {
      peakFrameBytes = Math.max(peakFrameBytes, Number(frame[1]));
    }
  }
  const blockOps = Object.values(counts).reduce((sum, value) => sum + value, 0);
  return { instructionCount: instructions, blockOps, peakFrameBytes, ...counts };
}

function execute(bytes, label, frameBytes) {
  const runtime = new Runtime.ZbinRuntime();
  const installed = runtime.loadExecutable(bytes, { sourceFile: label });
  let result;
  let steps = 0;
  for (let slice = 0; slice < 8; slice += 1) {
    result = installed.core.runSlice(5000000);
    steps += result.steps;
    if (result.kind !== "yield") break;
  }
  assert.equal(result.kind, "halt", `${label}: ${result.fault?.message ?? result.kind}`);
  const stackTop = installed.core.getRegister(63);
  const frameBase = stackTop - BigInt(frameBytes);
  return {
    r0: installed.core.getRegister(0),
    readLocal: (offset, length) => installed.readMemory(frameBase + BigInt(offset), length),
    steps,
  };
}

function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
}

function encodeUtf8Scalar(cp, out) {
  if (cp < 0x80) out.push(cp);
  else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 63));
  else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
  else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
}

function encodeUtf8(scalars) {
  const out = [];
  for (const cp of scalars) encodeUtf8Scalar(cp, out);
  return Uint8Array.from(out);
}

function u32Bytes(scalars) {
  const out = new Uint8Array(scalars.length * 4);
  const view = new DataView(out.buffer);
  scalars.forEach((cp, index) => view.setUint32(index * 4, cp >>> 0, true));
  return out;
}

function decodeStrictUtf8(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const scalars = [];
  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i];
    let cp;
    let len;
    if (b < 0x80) { cp = b; len = 1; }
    else if (b >= 0xc2 && b <= 0xdf) {
      if (i + 1 >= bytes.length) return null;
      cp = ((b & 31) << 6) | (bytes[i + 1] & 63); len = 2;
    } else if (b >= 0xe0 && b <= 0xef) {
      if (i + 2 >= bytes.length) return null;
      cp = ((b & 15) << 12) | ((bytes[i + 1] & 63) << 6) | (bytes[i + 2] & 63); len = 3;
    } else if (b >= 0xf0 && b <= 0xf4) {
      if (i + 3 >= bytes.length) return null;
      cp = ((b & 7) << 18) | ((bytes[i + 1] & 63) << 12) | ((bytes[i + 2] & 63) << 6) | (bytes[i + 3] & 63); len = 4;
    } else {
      return null;
    }
    scalars.push(cp >>> 0);
    i += len;
  }
  void view;
  return scalars;
}

/* ---------------------------------------------------------------- */
/* Canonical Obr loop bodies recognized by Zcp3Transcode.cpp.        */
/* ---------------------------------------------------------------- */
function decodeLoop(src, dst, i, o, endExpr) {
  return `  while (${i} < ${endExpr}) {
    long u = memory::loadOctet((long)&${src} + ${i}) & 255L;
    long cp = u;
    long step = 1L;
    if (u >= 194L && u < 224L) {
      cp = ((u & 31L) << 6L) | (memory::loadOctet((long)&${src} + ${i} + 1L) & 63L);
      step = 2L;
    } else if (u >= 224L && u < 240L) {
      cp = ((u & 15L) << 12L) | ((memory::loadOctet((long)&${src} + ${i} + 1L) & 63L) << 6L) | (memory::loadOctet((long)&${src} + ${i} + 2L) & 63L);
      step = 3L;
    } else if (u >= 240L && u < 245L) {
      cp = ((u & 7L) << 18L) | ((memory::loadOctet((long)&${src} + ${i} + 1L) & 63L) << 12L) | ((memory::loadOctet((long)&${src} + ${i} + 2L) & 63L) << 6L) | (memory::loadOctet((long)&${src} + ${i} + 3L) & 63L);
      step = 4L;
    }
    memory::store32(cp, (long)&${dst} + ${o} * 4L);
    ${i} = ${i} + step;
    ${o} = ${o} + 1L;
  }`;
}

function encodeLoop(src, dst, i, o, endExpr) {
  return `  while (${i} < ${endExpr}) {
    long cp = memory::load32((long)&${src} + ${i} * 4L);
    if (cp < 128L) {
      memory::storeOctet(cp, (long)&${dst} + ${o});
      ${o} = ${o} + 1L;
    } else if (cp < 2048L) {
      memory::storeOctet(192L | (cp >> 6L), (long)&${dst} + ${o});
      memory::storeOctet(128L | (cp & 63L), (long)&${dst} + ${o} + 1L);
      ${o} = ${o} + 2L;
    } else if (cp < 65536L) {
      memory::storeOctet(224L | (cp >> 12L), (long)&${dst} + ${o});
      memory::storeOctet(128L | ((cp >> 6L) & 63L), (long)&${dst} + ${o} + 1L);
      memory::storeOctet(128L | (cp & 63L), (long)&${dst} + ${o} + 2L);
      ${o} = ${o} + 3L;
    } else {
      memory::storeOctet(240L | (cp >> 18L), (long)&${dst} + ${o});
      memory::storeOctet(128L | ((cp >> 12L) & 63L), (long)&${dst} + ${o} + 1L);
      memory::storeOctet(128L | ((cp >> 6L) & 63L), (long)&${dst} + ${o} + 2L);
      memory::storeOctet(128L | (cp & 63L), (long)&${dst} + ${o} + 3L);
      ${o} = ${o} + 4L;
    }
    ${i} = ${i} + 1L;
  }`;
}

function countLoop(src, i, acc, endExpr) {
  return `  while (${i} < ${endExpr}) {
    long b = memory::loadOctet((long)&${src} + ${i}) & 255L;
    if (b < 128L || b >= 192L) { ${acc} = ${acc} + 1L; }
    ${i} = ${i} + 1L;
  }`;
}

function spreadLoop(pattern, dst, i, endExpr, patternLen) {
  return `  while (${i} < ${endExpr}) {
    memory::storeOctet(memory::loadOctet((long)&${pattern} + (${i} % ${String(patternLen)}L)), (long)&${dst} + ${i});
    ${i} = ${i} + 1L;
  }`;
}

function buildMain(spec) {
  const lines = ["#VERSION 2", "import memory;", DECLS, "deRfun main(): int {"];
  const buffers = [];
  let offset = 24;
  for (const item of spec.buffers) {
    const info = TYPES[item.type];
    assert.ok(info !== undefined, `unknown type ${item.type}`);
    lines.push(`  ${item.type} ${item.name};`);
    buffers.push({ ...item, offset, cap: info.cap, words: info.words });
    offset += info.words * 8;
  }
  for (const item of buffers) {
    const bytes = spec.init?.[item.name];
    if (bytes === undefined) continue;
    for (let index = 0; index < bytes.length; index += 1) {
      lines.push(`  memory::storeOctet(${String(bytes[index])}L, (long)&${item.name} + ${String(index)}L);`);
    }
  }
  for (const decl of spec.longs ?? []) lines.push(`  long ${decl.name} = ${decl.init};`);
  for (const loop of spec.loops ?? []) {
    if (loop.kind === "decode") lines.push(decodeLoop(loop.src, loop.dst, loop.i, loop.o, loop.end));
    else if (loop.kind === "encode") lines.push(encodeLoop(loop.src, loop.dst, loop.i, loop.o, loop.end));
    else if (loop.kind === "count") lines.push(countLoop(loop.src, loop.i, loop.acc, loop.end));
    else if (loop.kind === "spread") lines.push(spreadLoop(loop.pattern, loop.dst, loop.i, loop.end, loop.patternLen));
    else assert.fail(`unknown loop kind ${loop.kind}`);
  }
  for (const store of spec.stores ?? []) {
    lines.push(`  memory::store64(${store.expr}, (long)&${store.buf} + ${String(store.offset)}L);`);
  }
  lines.push("  return 0;", "}");
  return { source: lines.join("\n") + "\n", buffers, windowBytes: offset - 24 };
}

const stats = {
  cases: 0,
  scalarInstructions: 0,
  optimizedInstructions: 0,
  scalarBlockOps: 0,
  optimizedBlockOps: 0,
  transcode: 0, spread: 0, scan: 0, repeat: 0, move: 0, vector: 0, compare: 0, locate: 0, span: 0,
  scalarPeakFrameBytes: 0,
  optimizedPeakFrameBytes: 0,
  decode: 0, encode: 0, count: 0, spreadCases: 0, guardNegative: 0,
};

function buffersBySpec(buffers) {
  return Object.fromEntries(buffers.map((item) => [item.name, item]));
}

function assertWindowEqual(scalarRun, optimizedRun, label, start = 24, length) {
  const scalarMem = Buffer.from(scalarRun.readLocal(start, length));
  const optimizedMem = Buffer.from(optimizedRun.readLocal(start, length));
  if (!scalarMem.equals(optimizedMem)) {
    for (let index = 0; index < scalarMem.length; index += 1) {
      if (scalarMem[index] !== optimizedMem[index]) {
        assert.fail(`${label}: local window mismatch at frame offset ${String(start + index)} scalar=${scalarMem[index]} optimized=${optimizedMem[index]}`);
      }
    }
  }
}

function assertBufferPrefix(scalarRun, optimizedRun, offset, expected, label) {
  for (const [who, run] of [["scalar", scalarRun], ["optimized", optimizedRun]]) {
    const actual = Buffer.from(run.readLocal(offset, expected.length));
    for (let index = 0; index < expected.length; index += 1) {
      if (actual[index] !== expected[index]) {
        assert.fail(`${label} ${who}: byte mismatch at offset ${String(index)} got=${actual[index]} want=${expected[index]}`);
      }
    }
  }
}

function runCase(name, spec, expectations) {
  const built = buildMain(spec);
  const scalarBytes = compile(name, built.source, true);
  const optimizedBytes = compile(name, built.source, false);
  const scalarMetrics = metrics(path.join(work, `${name}-scalar.zbin`));
  const optimizedMetrics = metrics(path.join(work, `${name}-opt.zbin`));
  const scalarRun = execute(scalarBytes, `${name}-scalar`, scalarMetrics.peakFrameBytes);
  const optimizedRun = execute(optimizedBytes, `${name}-opt`, optimizedMetrics.peakFrameBytes);
  assert.equal(scalarRun.r0, 0n, `${name}: scalar returns 0`);
  assert.equal(optimizedRun.r0, 0n, `${name}: optimized returns 0`);
  assertWindowEqual(scalarRun, optimizedRun, name, 24, built.windowBytes);
  if (expectations?.check) expectations.check({
    built, scalarRun, optimizedRun, scalarMetrics, optimizedMetrics, scalarBytes, optimizedBytes, source: built.source,
  });
  if (expectations?.assertNew) {
    expectations.assertNew(scalarMetrics, optimizedMetrics, name);
  }
  stats.cases += 1;
  stats.scalarInstructions += scalarMetrics.instructionCount;
  stats.optimizedInstructions += optimizedMetrics.instructionCount;
  stats.scalarBlockOps += scalarMetrics.blockOps;
  stats.optimizedBlockOps += optimizedMetrics.blockOps;
  stats.transcode += optimizedMetrics.transcode;
  stats.spread += optimizedMetrics.spread;
  stats.scan += optimizedMetrics.scan;
  stats.repeat += optimizedMetrics.repeat;
  stats.move += optimizedMetrics.move;
  stats.vector += optimizedMetrics.vector;
  stats.compare += optimizedMetrics.compare;
  stats.locate += optimizedMetrics.locate;
  stats.span += optimizedMetrics.span;
  stats.scalarPeakFrameBytes = Math.max(stats.scalarPeakFrameBytes, scalarMetrics.peakFrameBytes);
  stats.optimizedPeakFrameBytes = Math.max(stats.optimizedPeakFrameBytes, optimizedMetrics.peakFrameBytes);
  return { built, scalarBytes, optimizedBytes, scalarMetrics, optimizedMetrics, scalarRun, optimizedRun };
}

function assertNoNewOps(scalarMetrics, optimizedMetrics, label, ops = ["transcode", "spread"]) {
  assert.equal(scalarMetrics.transcode, 0, `${label}: scalar emits no transcode`);
  assert.equal(scalarMetrics.spread, 0, `${label}: scalar emits no spread`);
  for (const op of ops) {
    assert.equal(optimizedMetrics[op], 0, `${label}: optimized must stay scalar (${op}=0)`);
  }
}

try {
  const rng = makeRng(0x42c10c0de);
  const mixedScalars = [0x00, 0x41, 0x7f, 0x80, 0x7ff, 0x800, 0x4e2d, 0xd7ff, 0xe000, 0xffff, 0x10000, 0x1f600, 0x10ffff];

  /* ------------------------- Decode corpus ------------------------- */
  stats.decode += 1;
  runCase("decode-empty", {
    buffers: [{ name: "src", type: "Buf64" }, { name: "dst", type: "Buf64" }, { name: "result", type: "Buf64" }],
    init: { src: Uint8Array.from([0x41, 0x42]) },
    longs: [{ name: "i", init: "0L" }, { name: "o", init: "0L" }],
    loops: [{ kind: "decode", src: "src", dst: "dst", i: "i", o: "o", end: "0L" }],
    stores: [{ buf: "result", offset: 0, expr: "i" }, { buf: "result", offset: 8, expr: "o" }],
  }, {
    assertNew: (s, o, label) => {
      assert.equal(s.transcode, 0, `${label}: scalar no transcode`);
      assert.ok(o.transcode >= 1, `${label}: decode lowers to transcode`);
      assert.equal(o.repeat, s.repeat, `${label}: prologue only repeat delta`);
    },
    check: ({ built, scalarRun, optimizedRun }) => {
      const b = buffersBySpec(built.buffers);
      assertBufferPrefix(scalarRun, optimizedRun, b.dst.offset, new Uint8Array(16), "decode-empty dst");
    },
  });

  const decodeSamples = [
    { name: "decode-ascii", input: Uint8Array.from(Buffer.from("Hello, world!", "ascii")) },
    { name: "decode-boundaries", input: encodeUtf8(mixedScalars) },
  ];
  for (let round = 0; round < 3; round += 1) {
    const count = 8 + Math.floor(rng() % 18);
    const scalars = [];
    for (let index = 0; index < count; index += 1) {
      const pick = rng() % 5;
      if (pick === 0) scalars.push(rng() % 0x80);
      else if (pick === 1) scalars.push(0x80 + (rng() % (0x800 - 0x80)));
      else if (pick === 2) {
        let cp = 0x800 + (rng() % (0x10000 - 0x800));
        if (cp >= 0xd800 && cp <= 0xdfff) cp = 0xe000;
        scalars.push(cp);
      } else if (pick === 3) scalars.push(0x10000 + (rng() % (0x110000 - 0x10000)));
      else scalars.push([0, 0x41, 0x7f, 0x4e2d, 0x1f600][rng() % 5]);
    }
    decodeSamples.push({ name: `decode-random-${String(round)}`, input: encodeUtf8(scalars), scalars });
  }
  for (const sample of decodeSamples) {
    const scalars = sample.scalars ?? decodeStrictUtf8(sample.input);
    assert.ok(scalars !== null, `${sample.name}: valid fixture`);
    const bytes = sample.input;
    const expectedDst = u32Bytes(scalars);
    stats.decode += 1;
    runCase(sample.name, {
      buffers: [{ name: "src", type: "Buf64" }, { name: "dst", type: "Buf64" }, { name: "result", type: "Buf64" }],
      init: { src: bytes },
      longs: [{ name: "i", init: "0L" }, { name: "o", init: "0L" }],
      loops: [{ kind: "decode", src: "src", dst: "dst", i: "i", o: "o", end: `${String(bytes.length)}L` }],
      stores: [{ buf: "result", offset: 0, expr: "i" }, { buf: "result", offset: 8, expr: "o" }],
    }, {
      assertNew: (s, o, label) => {
        assert.equal(s.transcode, 0, `${label}: scalar no transcode`);
        assert.ok(o.transcode >= 1, `${label}: decode lowers to transcode`);
      },
      check: ({ built, scalarRun, optimizedRun }) => {
        const b = buffersBySpec(built.buffers);
        assertBufferPrefix(scalarRun, optimizedRun, b.dst.offset, expectedDst, `${sample.name} dst`);
        const result = Buffer.from(optimizedRun.readLocal(b.result.offset, 16));
        assert.equal(result.readBigUInt64LE(0), BigInt(bytes.length), `${sample.name} final i`);
        assert.equal(result.readBigUInt64LE(8), BigInt(scalars.length), `${sample.name} final o`);
      },
    });
  }

  /* Decode cross-block: split at a character boundary vs mid-sequence. */
  {
    const scalars = [0x41, 0xe9, 0x4e2d, 0x1f600, 0x42];
    const bytes = encodeUtf8(scalars);
    const boundary = 1 + 2;
    for (const split of [boundary, boundary + 1]) {
      const label = split === boundary ? "decode-cross-block-boundary" : "decode-cross-block-truncated";
      stats.decode += 1;
      const expected = split === boundary ? u32Bytes(scalars) : undefined;
      runCase(label, {
        buffers: [{ name: "src", type: "Buf64" }, { name: "dst", type: "Buf64" }, { name: "pad", type: "Buf64" }, { name: "result", type: "Buf64" }],
        init: { src: bytes },
        longs: [{ name: "i", init: "0L" }, { name: "o", init: "0L" }],
        loops: [
          { kind: "decode", src: "src", dst: "dst", i: "i", o: "o", end: `${String(split)}L` },
          { kind: "decode", src: "src", dst: "dst", i: "i", o: "o", end: `${String(bytes.length)}L` },
        ],
        stores: [{ buf: "result", offset: 0, expr: "i" }, { buf: "result", offset: 8, expr: "o" }],
      }, {
        assertNew: (s, o, lbl) => {
          assert.equal(s.transcode, 0, `${lbl}: scalar no transcode`);
          assert.ok(o.transcode >= 2, `${lbl}: both chunk loops lower to transcode`);
        },
        check: ({ built, scalarRun, optimizedRun }) => {
          const b = buffersBySpec(built.buffers);
          if (expected !== undefined) assertBufferPrefix(scalarRun, optimizedRun, b.dst.offset, expected, `${label} dst`);
          const result = Buffer.from(optimizedRun.readLocal(b.result.offset, 16));
          if (expected !== undefined) assert.equal(result.readBigUInt64LE(8), BigInt(scalars.length), `${label} final o`);
        },
      });
    }
  }

  /* Decode start offset / negative start / zero iterations. */
  {
    const scalars = [0x41, 0xe9, 0x4e2d];
    const bytes = encodeUtf8(scalars);
    const prefix = Uint8Array.from([0x78, 0x79, 0x7a]);
    const input = Uint8Array.from([...prefix, ...bytes]);
    stats.decode += 1;
    runCase("decode-start-offset", {
      buffers: [{ name: "src", type: "Buf64" }, { name: "dst", type: "Buf64" }, { name: "result", type: "Buf64" }],
      init: { src: input },
      longs: [{ name: "i", init: "3L" }, { name: "o", init: "2L" }],
      loops: [{ kind: "decode", src: "src", dst: "dst", i: "i", o: "o", end: `${String(input.length)}L` }],
      stores: [{ buf: "result", offset: 0, expr: "i" }, { buf: "result", offset: 8, expr: "o" }],
    }, {
      assertNew: (s, o, label) => assert.ok(o.transcode >= 1, `${label}: lowers`),
      check: ({ built, scalarRun, optimizedRun }) => {
        const b = buffersBySpec(built.buffers);
        const expected = new Uint8Array(8 + u32Bytes(scalars).length);
        expected.set(u32Bytes(scalars), 8);
        assertBufferPrefix(scalarRun, optimizedRun, b.dst.offset, expected, "decode-start-offset dst");
      },
    });
  }
  {
    stats.decode += 1;
    runCase("decode-runtime-negative-start", {
      buffers: [{ name: "src", type: "Buf64" }, { name: "dst", type: "Buf64" }, { name: "result", type: "Buf64" }],
      init: { src: Uint8Array.from([0x41, 0x42, 0x43, 0x44]) },
      longs: [{ name: "i", init: "-1L" }, { name: "o", init: "1L" }],
      loops: [{ kind: "decode", src: "src", dst: "dst", i: "i", o: "o", end: "2L" }],
      stores: [{ buf: "result", offset: 0, expr: "i" }, { buf: "result", offset: 8, expr: "o" }],
    }, {
      assertNew: (s, o, label) => assert.ok(o.transcode >= 1, `${label}: guard fallback loop still lowered`),
    });
  }
  {
    stats.decode += 1;
    runCase("decode-zero-iterations", {
      buffers: [{ name: "src", type: "Buf64" }, { name: "dst", type: "Buf64" }, { name: "result", type: "Buf64" }],
      init: { src: Uint8Array.from([0x41, 0x42]) },
      longs: [{ name: "i", init: "5L" }, { name: "o", init: "0L" }],
      loops: [{ kind: "decode", src: "src", dst: "dst", i: "i", o: "o", end: "3L" }],
      stores: [{ buf: "result", offset: 0, expr: "i" }, { buf: "result", offset: 8, expr: "o" }],
    }, {
      assertNew: (s, o, label) => assert.ok(o.transcode >= 1, `${label}: zero-trip guard still emitted`),
    });
  }

  /* Decode invalid/truncated: transcode would trap, so guard must fallback. */
  const invalidDecode = [
    ["decode-invalid-overlong", [0xc0, 0x80, 0x41, 0xe0, 0x80, 0x80]],
    ["decode-invalid-surrogate", [0x41, 0xed, 0xa0, 0x80]],
    ["decode-invalid-too-high", [0x41, 0xf4, 0x90, 0x80, 0x80]],
    ["decode-invalid-continuation", [0x80, 0xbf, 0x41]],
    ["decode-truncated-tail", [0x41, 0xe4, 0xb8]],
  ];
  for (const [name, bytes] of invalidDecode) {
    stats.decode += 1;
    runCase(name, {
      buffers: [{ name: "src", type: "Buf64" }, { name: "dst", type: "Buf64" }, { name: "result", type: "Buf64" }],
      init: { src: Uint8Array.from([...bytes, 0x80, 0x80, 0x80]) },
      longs: [{ name: "i", init: "0L" }, { name: "o", init: "0L" }],
      loops: [{ kind: "decode", src: "src", dst: "dst", i: "i", o: "o", end: `${String(bytes.length)}L` }],
      stores: [{ buf: "result", offset: 0, expr: "i" }, { buf: "result", offset: 8, expr: "o" }],
    }, {
      assertNew: (s, o, label) => assert.ok(o.transcode >= 1, `${label}: still lowered with runtime guard`),
    });
  }
  {
    const pool = [0x00, 0x41, 0x7f, 0x80, 0xbf, 0xc0, 0xc1, 0xe0, 0xed, 0xf0, 0xf4, 0xf5, 0xff];
    for (let round = 0; round < 3; round += 1) {
      const length = 5 + Math.floor(rng() % 12);
      const bytes = new Uint8Array(length);
      for (let index = 0; index < length; index += 1) bytes[index] = pool[rng() % pool.length];
      bytes[0] = 0xff;
      stats.decode += 1;
      const name = `decode-invalid-random-${String(round)}`;
      runCase(name, {
        buffers: [{ name: "src", type: "Buf64" }, { name: "dst", type: "Buf64" }, { name: "result", type: "Buf64" }],
        init: { src: bytes },
        longs: [{ name: "i", init: "0L" }, { name: "o", init: "0L" }],
        loops: [{ kind: "decode", src: "src", dst: "dst", i: "i", o: "o", end: `${String(length)}L` }],
        stores: [{ buf: "result", offset: 0, expr: "i" }, { buf: "result", offset: 8, expr: "o" }],
      }, {
        assertNew: (s, o, label) => assert.ok(o.transcode >= 1, `${label}: random invalid guard fallback`),
      });
    }
  }

  /* Decode capacity guard: Small24 output overflows when scalar runs. */
  {
    const scalars = [0x41, 0x42, 0x43, 0x44, 0x45, 0x46, 0x20ac, 0x1f600];
    const bytes = encodeUtf8(scalars);
    stats.decode += 1;
    runCase("decode-capacity-small", {
      buffers: [
        { name: "src", type: "Buf64" }, { name: "dst", type: "Small24" },
        { name: "pad", type: "Buf64" }, { name: "result", type: "Buf64" },
      ],
      init: { src: bytes, pad: new Uint8Array(32).fill(0xaa) },
      longs: [{ name: "i", init: "0L" }, { name: "o", init: "0L" }],
      loops: [{ kind: "decode", src: "src", dst: "dst", i: "i", o: "o", end: `${String(bytes.length)}L` }],
      stores: [{ buf: "result", offset: 0, expr: "i" }, { buf: "result", offset: 8, expr: "o" }],
    }, {
      assertNew: (s, o, label) => assert.ok(o.transcode >= 1, `${label}: capacity guard emitted`),
    });
  }

  /* Decode over packed/union aggregate buffers. */
  {
    const scalars = [0x41, 0xe9, 0x4e2d, 0x1f600];
    const bytes = encodeUtf8(scalars);
    stats.decode += 1;
    runCase("decode-packed-union", {
      buffers: [{ name: "src", type: "PackedBuf64" }, { name: "dst", type: "UnionBuf64" }, { name: "result", type: "Buf64" }],
      init: { src: bytes },
      longs: [{ name: "i", init: "0L" }, { name: "o", init: "0L" }],
      loops: [{ kind: "decode", src: "src", dst: "dst", i: "i", o: "o", end: `${String(bytes.length)}L` }],
      stores: [{ buf: "result", offset: 0, expr: "i" }, { buf: "result", offset: 8, expr: "o" }],
    }, {
      assertNew: (s, o, label) => assert.ok(o.transcode >= 1, `${label}: packed/union lowers`),
      check: ({ built, scalarRun, optimizedRun }) => {
        const b = buffersBySpec(built.buffers);
        assertBufferPrefix(scalarRun, optimizedRun, b.dst.offset, u32Bytes(scalars), "decode-packed-union dst");
      },
    });
  }

  /* ------------------------- Encode corpus ------------------------- */
  const encodeSamples = [
    { name: "encode-boundaries", scalars: mixedScalars },
    { name: "encode-random-0", scalars: Array.from({ length: 12 }, () => 0x20 + (rng() % 0x7e)) },
    { name: "encode-random-1", scalars: Array.from({ length: 8 }, () => {
      const pick = rng() % 4;
      if (pick === 0) return rng() % 0x80;
      if (pick === 1) return 0x80 + (rng() % (0x800 - 0x80));
      if (pick === 2) { let cp = 0x800 + (rng() % (0x10000 - 0x800)); if (cp >= 0xd800 && cp <= 0xdfff) cp = 0xe000; return cp; }
      return 0x10000 + (rng() % (0x110000 - 0x10000));
    }) },
  ];
  for (const sample of encodeSamples) {
    const bytes = encodeUtf8(sample.scalars);
    const input = u32Bytes(sample.scalars);
    stats.encode += 1;
    runCase(sample.name, {
      buffers: [{ name: "src", type: "Buf64" }, { name: "dst", type: "Buf64" }, { name: "result", type: "Buf64" }],
      init: { src: input },
      longs: [{ name: "i", init: "0L" }, { name: "o", init: "0L" }],
      loops: [{ kind: "encode", src: "src", dst: "dst", i: "i", o: "o", end: `${String(sample.scalars.length)}L` }],
      stores: [{ buf: "result", offset: 0, expr: "i" }, { buf: "result", offset: 8, expr: "o" }],
    }, {
      assertNew: (s, o, label) => {
        assert.equal(s.transcode, 0, `${label}: scalar no transcode`);
        assert.ok(o.transcode >= 1, `${label}: encode lowers to transcode`);
      },
      check: ({ built, scalarRun, optimizedRun }) => {
        const b = buffersBySpec(built.buffers);
        assertBufferPrefix(scalarRun, optimizedRun, b.dst.offset, bytes, `${sample.name} dst`);
        const result = Buffer.from(optimizedRun.readLocal(b.result.offset, 16));
        assert.equal(result.readBigUInt64LE(0), BigInt(sample.scalars.length), `${sample.name} final i`);
        assert.equal(result.readBigUInt64LE(8), BigInt(bytes.length), `${sample.name} final o`);
      },
    });
  }
  {
    const scalars = [0x41, 0x20ac, 0x1f600];
    const input = u32Bytes(scalars);
    const bytes = encodeUtf8(scalars);
    stats.encode += 1;
    runCase("encode-cross-block-scalars", {
      buffers: [{ name: "src", type: "Buf64" }, { name: "dst", type: "Buf64" }, { name: "result", type: "Buf64" }],
      init: { src: input },
      longs: [{ name: "i", init: "0L" }, { name: "o", init: "0L" }],
      loops: [
        { kind: "encode", src: "src", dst: "dst", i: "i", o: "o", end: "1L" },
        { kind: "encode", src: "src", dst: "dst", i: "i", o: "o", end: "3L" },
      ],
      stores: [{ buf: "result", offset: 0, expr: "i" }, { buf: "result", offset: 8, expr: "o" }],
    }, {
      assertNew: (s, o, label) => assert.ok(o.transcode >= 2, `${label}: both chunks lower`),
      check: ({ built, scalarRun, optimizedRun }) => {
        const b = buffersBySpec(built.buffers);
        assertBufferPrefix(scalarRun, optimizedRun, b.dst.offset, bytes, "encode-cross-block dst");
      },
    });
  }
  const invalidEncode = [
    ["encode-invalid-surrogate", [0x41, 0xd800, 0x42]],
    ["encode-invalid-too-high", [0x41, 0x110000, 0x42]],
    ["encode-invalid-random-0", [0x41, 0xdfff, 0x7f, 0x10ffff]],
    ["encode-invalid-random-1", [0x4e2d, 0xde00, 0x110001]],
  ];
  for (const [name, scalars] of invalidEncode) {
    stats.encode += 1;
    runCase(name, {
      buffers: [{ name: "src", type: "Buf64" }, { name: "dst", type: "Buf64" }, { name: "result", type: "Buf64" }],
      init: { src: u32Bytes(scalars) },
      longs: [{ name: "i", init: "0L" }, { name: "o", init: "0L" }],
      loops: [{ kind: "encode", src: "src", dst: "dst", i: "i", o: "o", end: `${String(scalars.length)}L` }],
      stores: [{ buf: "result", offset: 0, expr: "i" }, { buf: "result", offset: 8, expr: "o" }],
    }, {
      assertNew: (s, o, label) => assert.ok(o.transcode >= 1, `${label}: lowered with guard fallback`),
    });
  }
  {
    const scalars = [0x41, 0x42, 0x43, 0x44, 0x45, 0x46, 0x4e2d, 0x1f600];
    stats.encode += 1;
    runCase("encode-capacity-small", {
      buffers: [
        { name: "src", type: "Buf64" }, { name: "dst", type: "Small24" },
        { name: "pad", type: "Buf64" }, { name: "result", type: "Buf64" },
      ],
      init: { src: u32Bytes(scalars), pad: new Uint8Array(32).fill(0xaa) },
      longs: [{ name: "i", init: "0L" }, { name: "o", init: "0L" }],
      loops: [{ kind: "encode", src: "src", dst: "dst", i: "i", o: "o", end: `${String(scalars.length)}L` }],
      stores: [{ buf: "result", offset: 0, expr: "i" }, { buf: "result", offset: 8, expr: "o" }],
    }, {
      assertNew: (s, o, label) => assert.ok(o.transcode >= 1, `${label}: capacity guard emitted`),
    });
  }
  {
    const scalars = [0x41, 0x4e2d, 0x1f600];
    const input = u32Bytes(scalars);
    const bytes = encodeUtf8(scalars);
    stats.encode += 1;
    runCase("encode-outstart-union-packed", {
      buffers: [{ name: "src", type: "UnionBuf64" }, { name: "dst", type: "PackedBuf64" }, { name: "result", type: "Buf64" }],
      init: { src: input },
      longs: [{ name: "i", init: "0L" }, { name: "o", init: "4L" }],
      loops: [{ kind: "encode", src: "src", dst: "dst", i: "i", o: "o", end: `${String(scalars.length)}L` }],
      stores: [{ buf: "result", offset: 0, expr: "i" }, { buf: "result", offset: 8, expr: "o" }],
    }, {
      assertNew: (s, o, label) => assert.ok(o.transcode >= 1, `${label}: union/packed lowers`),
      check: ({ built, scalarRun, optimizedRun }) => {
        const b = buffersBySpec(built.buffers);
        const expected = new Uint8Array(4 + bytes.length);
        expected.set(bytes, 4);
        assertBufferPrefix(scalarRun, optimizedRun, b.dst.offset, expected, "encode-outstart dst");
      },
    });
  }

  /* --------------------- UTF-8 count/state corpus --------------------- */
  {
    const bytes = encodeUtf8(mixedScalars);
    stats.count += 1;
    runCase("count-valid-mixed", {
      buffers: [{ name: "src", type: "Buf64" }, { name: "result", type: "Buf64" }],
      init: { src: bytes },
      longs: [{ name: "i", init: "0L" }, { name: "acc", init: "0L" }],
      loops: [{ kind: "count", src: "src", i: "i", acc: "acc", end: `${String(bytes.length)}L` }],
      stores: [{ buf: "result", offset: 0, expr: "i" }, { buf: "result", offset: 8, expr: "acc" }],
    }, {
      assertNew: (s, o, label) => {
        assert.equal(s.scan, 0, `${label}: scalar no scan`);
        assert.ok(o.scan >= 1, `${label}: count loop lowers to scan selector 3`);
        assert.ok(o.repeat > s.repeat, `${label}: scan state zeroing uses repeat`);
      },
      check: ({ built, scalarRun, optimizedRun }) => {
        const b = buffersBySpec(built.buffers);
        const result = Buffer.from(optimizedRun.readLocal(b.result.offset, 16));
        assert.equal(result.readBigUInt64LE(0), BigInt(bytes.length));
        assert.equal(result.readBigUInt64LE(8), BigInt(mixedScalars.length));
      },
    });
  }
  {
    const bytes = Uint8Array.from([0x41, 0xff, 0xfe, 0x80, 0xc3, 0xa9, 0x80]);
    stats.count += 1;
    runCase("count-invalid-fallback", {
      buffers: [{ name: "src", type: "Buf64" }, { name: "result", type: "Buf64" }],
      init: { src: bytes },
      longs: [{ name: "i", init: "0L" }, { name: "acc", init: "0L" }],
      loops: [{ kind: "count", src: "src", i: "i", acc: "acc", end: `${String(bytes.length)}L` }],
      stores: [{ buf: "result", offset: 0, expr: "i" }, { buf: "result", offset: 8, expr: "acc" }],
    }, {
      assertNew: (s, o, label) => assert.ok(o.scan >= 1, `${label}: count lowers, invalid runtime falls back`),
    });
  }
  {
    const scalars = [0x41, 0xe9, 0x4e2d, 0x1f600];
    const bytes = encodeUtf8(scalars);
    const split = 1 + 2;
    stats.count += 1;
    runCase("count-cross-block-valid", {
      buffers: [{ name: "src", type: "Buf64" }, { name: "result", type: "Buf64" }],
      init: { src: bytes },
      longs: [{ name: "i", init: "0L" }, { name: "acc", init: "0L" }],
      loops: [
        { kind: "count", src: "src", i: "i", acc: "acc", end: `${String(split)}L` },
        { kind: "count", src: "src", i: "i", acc: "acc", end: `${String(bytes.length)}L` },
      ],
      stores: [{ buf: "result", offset: 0, expr: "i" }, { buf: "result", offset: 8, expr: "acc" }],
    }, {
      assertNew: (s, o, label) => assert.ok(o.scan >= 2, `${label}: both chunks lower to scan`),
      check: ({ built, optimizedRun }) => {
        const b = buffersBySpec(built.buffers);
        const result = Buffer.from(optimizedRun.readLocal(b.result.offset, 16));
        assert.equal(result.readBigUInt64LE(8), BigInt(scalars.length));
      },
    });
  }
  {
    const bytes = encodeUtf8([0x41, 0x4e2d, 0x1f600]);
    const split = 2; /* inside 3-byte scalar */
    stats.count += 1;
    runCase("count-cross-block-truncated", {
      buffers: [{ name: "src", type: "Buf64" }, { name: "result", type: "Buf64" }],
      init: { src: bytes },
      longs: [{ name: "i", init: "0L" }, { name: "acc", init: "0L" }],
      loops: [
        { kind: "count", src: "src", i: "i", acc: "acc", end: `${String(split)}L` },
        { kind: "count", src: "src", i: "i", acc: "acc", end: `${String(bytes.length)}L` },
      ],
      stores: [{ buf: "result", offset: 0, expr: "i" }, { buf: "result", offset: 8, expr: "acc" }],
    }, {
      assertNew: (s, o, label) => assert.ok(o.scan >= 2, `${label}: guard fallback preserves scalar semantics`),
    });
  }

  /* ------------------------ Spread pattern corpus ------------------------ */
  {
    const pattern = Uint8Array.from([0x41, 0x00, 0xc3]);
    const length = 19;
    const expected = new Uint8Array(length);
    for (let i = 0; i < length; i += 1) expected[i] = pattern[i % pattern.length];
    stats.spreadCases += 1;
    runCase("spread-pattern-3", {
      buffers: [{ name: "pat", type: "Buf64" }, { name: "dst", type: "Buf64" }, { name: "result", type: "Buf64" }],
      init: { pat: pattern },
      longs: [{ name: "i", init: "0L" }],
      loops: [{ kind: "spread", pattern: "pat", dst: "dst", i: "i", end: `${String(length)}L`, patternLen: 3 }],
      stores: [{ buf: "result", offset: 0, expr: "i" }],
    }, {
      assertNew: (s, o, label) => {
        assert.equal(s.spread, 0, `${label}: scalar no spread`);
        assert.ok(o.spread >= 1, `${label}: pattern loop lowers to spread`);
      },
      check: ({ built, scalarRun, optimizedRun }) => {
        const b = buffersBySpec(built.buffers);
        assertBufferPrefix(scalarRun, optimizedRun, b.dst.offset, expected, "spread-pattern-3 dst");
      },
    });
  }
  {
    const pattern = Uint8Array.from([0xde, 0xad, 0xbe, 0xef]);
    const start = 4;
    const end = 15;
    const expected = new Uint8Array(end);
    for (let i = start; i < end; i += 1) expected[i] = pattern[i % pattern.length];
    stats.spreadCases += 1;
    runCase("spread-pattern-4-phase-ok", {
      buffers: [{ name: "pat", type: "PackedBuf64" }, { name: "dst", type: "UnionBuf64" }, { name: "result", type: "Buf64" }],
      init: { pat: pattern },
      longs: [{ name: "i", init: `${String(start)}L` }],
      loops: [{ kind: "spread", pattern: "pat", dst: "dst", i: "i", end: `${String(end)}L`, patternLen: 4 }],
      stores: [{ buf: "result", offset: 0, expr: "i" }],
    }, {
      assertNew: (s, o, label) => assert.ok(o.spread >= 1, `${label}: phase-aligned spread`),
      check: ({ built, scalarRun, optimizedRun }) => {
        const b = buffersBySpec(built.buffers);
        assertBufferPrefix(scalarRun, optimizedRun, b.dst.offset, expected, "spread-pattern-4 dst");
      },
    });
  }
  {
    const pattern = Uint8Array.from([0x11, 0x22, 0x33]);
    stats.spreadCases += 1;
    runCase("spread-pattern-phase-fallback", {
      buffers: [{ name: "pat", type: "Buf64" }, { name: "dst", type: "Buf64" }, { name: "result", type: "Buf64" }],
      init: { pat: pattern },
      longs: [{ name: "i", init: "1L" }],
      loops: [{ kind: "spread", pattern: "pat", dst: "dst", i: "i", end: "10L", patternLen: 3 }],
      stores: [{ buf: "result", offset: 0, expr: "i" }],
    }, {
      assertNew: (s, o, label) => assert.ok(o.spread >= 1, `${label}: runtime phase guard falls back`),
    });
  }
  {
    const pattern = Uint8Array.from([0x11, 0x22, 0x33]);
    stats.spreadCases += 1;
    runCase("spread-capacity-small", {
      buffers: [
        { name: "pat", type: "Buf64" }, { name: "dst", type: "Small24" },
        { name: "pad", type: "Buf64" }, { name: "result", type: "Buf64" },
      ],
      init: { pat: pattern, pad: new Uint8Array(32).fill(0xaa) },
      longs: [{ name: "i", init: "0L" }, { name: "end", init: "32L" }],
      loops: [{ kind: "spread", pattern: "pat", dst: "dst", i: "i", end: "end", patternLen: 3 }],
      stores: [{ buf: "result", offset: 0, expr: "i" }],
    }, {
      assertNew: (s, o, label) => assert.ok(o.spread >= 1, `${label}: runtime capacity guard falls back`),
    });
  }

  /* ------------------- Negative guard / fallback cases ------------------- */
  function runGuardCase(name, source, extraForbidden = []) {
    const scalarBytes = compile(name, source, true);
    const optimizedBytes = compile(name, source, false);
    const scalarMetrics = metrics(path.join(work, `${name}-scalar.zbin`));
    const optimizedMetrics = metrics(path.join(work, `${name}-opt.zbin`));
    assertNoNewOps(scalarMetrics, optimizedMetrics, name, ["transcode", "spread", ...extraForbidden]);
    if (extraForbidden.includes("scan")) assert.equal(optimizedMetrics.scan, 0, `${name}: no scan`);
    assert.deepEqual(optimizedBytes, scalarBytes, `${name}: guard case must stay scalar byte-identical`);
    const scalarRun = execute(scalarBytes, `${name}-scalar`, scalarMetrics.peakFrameBytes);
    const optimizedRun = execute(optimizedBytes, `${name}-opt`, optimizedMetrics.peakFrameBytes);
    assert.equal(scalarRun.r0, 0n, `${name}: scalar returns 0`);
    assert.equal(optimizedRun.r0, 0n, `${name}: optimized returns 0`);
    stats.guardNegative += 1;
  }

  const guardWrapper = (bodyDecls, loopDecls) => `#VERSION 2
import memory;
${DECLS}
export deRfun probe(long n): long {
  Buf64 src;
  Buf64 dst;
${bodyDecls}
  long i = 0L;
  long o = 0L;
  long acc = 0L;
  long end = n;
${loopDecls}
  return i + o + acc;
}
deRfun main(): int { return (int)(probe(0L) & 0L); }
`;

  runGuardCase("guard-decode-dynamic-base", `#VERSION 2
import memory;
${DECLS}
export deRfun probe(long srcAddr, long dstAddr, long n): long {
  long i = 0L;
  long o = 0L;
  while (i < n) {
    long u = memory::loadOctet(srcAddr + i) & 255L;
    long cp = u;
    long step = 1L;
    if (u >= 194L && u < 224L) {
      cp = ((u & 31L) << 6L) | (memory::loadOctet(srcAddr + i + 1L) & 63L);
      step = 2L;
    } else if (u >= 224L && u < 240L) {
      cp = ((u & 15L) << 12L) | ((memory::loadOctet(srcAddr + i + 1L) & 63L) << 6L) | (memory::loadOctet(srcAddr + i + 2L) & 63L);
      step = 3L;
    } else if (u >= 240L && u < 245L) {
      cp = ((u & 7L) << 18L) | ((memory::loadOctet(srcAddr + i + 1L) & 63L) << 12L) | ((memory::loadOctet(srcAddr + i + 2L) & 63L) << 6L) | (memory::loadOctet(srcAddr + i + 3L) & 63L);
      step = 4L;
    }
    memory::store32(cp, dstAddr + o * 4L);
    i = i + step;
    o = o + 1L;
  }
  return i + o;
}
deRfun main(): int { return 0; }
`, ["scan"]);

  runGuardCase("guard-decode-dynamic-pointer", `#VERSION 2
import memory;
${DECLS}
export deRfun probe(long srcAddr, long n): long {
  Buf64 dst;
  long i = 0L;
  long o = 0L;
  while (i < n) {
    long u = memory::loadOctet(srcAddr + i) & 255L;
    long cp = u;
    long step = 1L;
    if (u >= 194L && u < 224L) {
      cp = ((u & 31L) << 6L) | (memory::loadOctet(srcAddr + i + 1L) & 63L);
      step = 2L;
    } else if (u >= 224L && u < 240L) {
      cp = ((u & 15L) << 12L) | ((memory::loadOctet(srcAddr + i + 1L) & 63L) << 6L) | (memory::loadOctet(srcAddr + i + 2L) & 63L);
      step = 3L;
    } else if (u >= 240L && u < 245L) {
      cp = ((u & 7L) << 18L) | ((memory::loadOctet(srcAddr + i + 1L) & 63L) << 12L) | ((memory::loadOctet(srcAddr + i + 2L) & 63L) << 6L) | (memory::loadOctet(srcAddr + i + 3L) & 63L);
      step = 4L;
    }
    memory::store32(cp, (long)&dst + o * 4L);
    i = i + step;
    o = o + 1L;
  }
  return i + o;
}
deRfun main(): int { return 0; }
`, ["scan"]);

  runGuardCase("guard-decode-mmio-literal", guardWrapper("", decodeLoop("src", "dst", "i", "o", "end"))
    .replaceAll("(long)&src", "(long)8589934592L"), ["scan"]);
  runGuardCase("guard-decode-overlap-same-buffer", `#VERSION 2
import memory;
${DECLS}
export deRfun probe(): long {
  Buf64 buf;
  long i = 0L;
  long o = 0L;
  long end = 4L;
${decodeLoop("buf", "buf", "i", "o", "end")}
  return i + o;
}
deRfun main(): int { return 0; }
`, ["scan"]);
  runGuardCase("guard-decode-partial-offset", `#VERSION 2
import memory;
${DECLS}
export deRfun probe(): long {
  Buf64 src;
  Buf64 dst;
  long i = 0L;
  long o = 0L;
  long end = 4L;
${decodeLoop("src", "dst", "i", "o", "end").replaceAll("(long)&src + i", "(long)&src + 4L + i")}
  return i + o;
}
deRfun main(): int { return 0; }
`, ["scan"]);
  runGuardCase("guard-decode-volatile", `#VERSION 2
import memory;
${DECLS}
export deRfun probe(): long {
  Buf64 src;
  Buf64 dst;
  long cell = 0L;
  volatile long* vp = (volatile long*)&cell;
  long i = 0L;
  long o = 0L;
  long end = 4L;
  while (i < end) {
    long u = memory::loadOctet((long)&src + i) & 255L;
    long cp = u;
    long step = 1L;
    if (*vp == 999999L) { step = 2L; }
    if (u >= 194L && u < 224L) {
      cp = ((u & 31L) << 6L) | (memory::loadOctet((long)&src + i + 1L) & 63L);
      step = 2L;
    } else if (u >= 224L && u < 240L) {
      cp = ((u & 15L) << 12L) | ((memory::loadOctet((long)&src + i + 1L) & 63L) << 6L) | (memory::loadOctet((long)&src + i + 2L) & 63L);
      step = 3L;
    } else if (u >= 240L && u < 245L) {
      cp = ((u & 7L) << 18L) | ((memory::loadOctet((long)&src + i + 1L) & 63L) << 12L) | ((memory::loadOctet((long)&src + i + 2L) & 63L) << 6L) | (memory::loadOctet((long)&src + i + 3L) & 63L);
      step = 4L;
    }
    memory::store32(cp, (long)&dst + o * 4L);
    i = i + step;
    o = o + 1L;
  }
  return i + o;
}
deRfun main(): int { return 0; }
`, ["scan"]);

  runGuardCase("guard-encode-dynamic", `#VERSION 2
import memory;
${DECLS}
export deRfun probe(long srcAddr, long n): long {
  Buf64 dst;
  long i = 0L;
  long o = 0L;
  while (i < n) {
    long cp = memory::load32(srcAddr + i * 4L);
    if (cp < 128L) {
      memory::storeOctet(cp, (long)&dst + o);
      o = o + 1L;
    } else if (cp < 2048L) {
      memory::storeOctet(192L | (cp >> 6L), (long)&dst + o);
      memory::storeOctet(128L | (cp & 63L), (long)&dst + o + 1L);
      o = o + 2L;
    } else if (cp < 65536L) {
      memory::storeOctet(224L | (cp >> 12L), (long)&dst + o);
      memory::storeOctet(128L | ((cp >> 6L) & 63L), (long)&dst + o + 1L);
      memory::storeOctet(128L | (cp & 63L), (long)&dst + o + 2L);
      o = o + 3L;
    } else {
      memory::storeOctet(240L | (cp >> 18L), (long)&dst + o);
      memory::storeOctet(128L | ((cp >> 12L) & 63L), (long)&dst + o + 1L);
      memory::storeOctet(128L | ((cp >> 6L) & 63L), (long)&dst + o + 2L);
      memory::storeOctet(128L | (cp & 63L), (long)&dst + o + 3L);
      o = o + 4L;
    }
    i = i + 1L;
  }
  return i + o;
}
deRfun main(): int { return 0; }
`, ["scan"]);
  runGuardCase("guard-encode-mmio", `#VERSION 2
import memory;
${DECLS}
export deRfun probe(long n): long {
  Buf64 dst;
  long i = 0L;
  long o = 0L;
  while (i < n) {
    long cp = memory::load32(8589934592L + i * 4L);
    if (cp < 128L) {
      memory::storeOctet(cp, (long)&dst + o);
      o = o + 1L;
    } else {
      memory::storeOctet(240L | (cp >> 18L), (long)&dst + o);
      o = o + 4L;
    }
    i = i + 1L;
  }
  return i + o;
}
deRfun main(): int { return 0; }
`, ["scan"]);
  runGuardCase("guard-encode-overlap", `#VERSION 2
import memory;
${DECLS}
export deRfun probe(): long {
  Buf64 buf;
  long i = 0L;
  long o = 0L;
  long end = 4L;
${encodeLoop("buf", "buf", "i", "o", "end")}
  return i + o;
}
deRfun main(): int { return 0; }
`, ["scan"]);
  runGuardCase("guard-count-dynamic", `#VERSION 2
import memory;
${DECLS}
export deRfun probe(long p, long n): long {
  long i = 0L;
  long acc = 0L;
  while (i < n) {
    long b = memory::loadOctet(p + i) & 255L;
    if (b < 128L || b >= 192L) { acc = acc + 1L; }
    i = i + 1L;
  }
  return i + acc;
}
deRfun main(): int { return 0; }
`, ["scan"]);
  runGuardCase("guard-count-mmio", `#VERSION 2
import memory;
${DECLS}
export deRfun probe(long n): long {
  long i = 0L;
  long acc = 0L;
  while (i < n) {
    long b = memory::loadOctet(8589934592L + i) & 255L;
    if (b < 128L || b >= 192L) { acc = acc + 1L; }
    i = i + 1L;
  }
  return i + acc;
}
deRfun main(): int { return 0; }
`, ["scan"]);
  runGuardCase("guard-spread-dynamic", `#VERSION 2
import memory;
${DECLS}
export deRfun probe(long pat, long n): long {
  Buf64 dst;
  long i = 0L;
  while (i < n) {
    memory::storeOctet(memory::loadOctet(pat + (i % 3L)), (long)&dst + i);
    i = i + 1L;
  }
  return i;
}
deRfun main(): int { return 0; }
`, ["scan"]);
  runGuardCase("guard-spread-mmio", `#VERSION 2
import memory;
${DECLS}
export deRfun probe(long n): long {
  Buf64 pat;
  Buf64 dst;
  long i = 0L;
  while (i < n) {
    memory::storeOctet(memory::loadOctet(8589934592L + (i % 3L)), (long)&dst + i);
    i = i + 1L;
  }
  return i;
}
deRfun main(): int { return 0; }
`, ["scan"]);
  runGuardCase("guard-spread-overlap", `#VERSION 2
import memory;
${DECLS}
export deRfun probe(): long {
  Buf64 buf;
  long i = 0L;
  long end = 8L;
${spreadLoop("buf", "buf", "i", "end", 3)}
  return i;
}
deRfun main(): int { return 0; }
`, ["scan"]);

  // Observe individual writes across the RAM boundary. A block write would
  // bypass device callbacks or fault before committing the RAM prefix.
  const ramEnd = 8n << 30n;
  for (const [name, base, address, repeats] of [
    ["ram-tail", ramEnd - 4n, `${ramEnd - 4n}L`, 1],
    ["literal-cross", ramEnd - 2n, `${ramEnd - 2n}L`, 0],
    ["span-cross", ramEnd - 2n, "dst.data + 1L", 1],
    ["device-only", 9663709184n, "dst.data + 1L", 1],
  ]) {
    const source = `import memory;
deRfun main(): long {
  span[byte] dst = span[byte](${base - 1n}L, 5L);
  long i = 0L;
  while (i < 4L) { memory::storeOctet(65L, ${address} + i); i = i + 1L; }
  return i;
}`;
    for (const scalar of [true, false]) {
      const bytes = compile(name, source, scalar);
      const image = path.join(work, `${name}-${scalar ? "scalar" : "opt"}.zbin`);
      assert.equal(metrics(image).repeat, scalar ? 0 : repeats, name);
      const writes = [];
      const device = base > ramEnd ? base : ramEnd;
      const runtime = new Runtime.ZbinRuntime({ extraMappings: [
        { start: ramEnd - 4n, memory: new Uint8Array(4), readable: true, writable: true, executable: false },
        { kind: "device", start: device, length: 4n, readable: false, writable: true,
          write: (offset, value, width) => writes.push([offset, value, width]) },
      ] });
      const installed = runtime.loadExecutable(bytes);
      let executed = 0;
      const result = installed.runSlice(100000, { onStep({ instruction }) {
        if (instruction?.opcode === repeatOpcode) executed++;
      } });
      assert.equal(result.kind, "halt", `${name}: ${result.fault?.message ?? result.kind}`);
      assert.equal(installed.core.getRegister(0), 4n);
      const prefix = Number(device - base);
      assert.equal(executed, !scalar && prefix === 4 ? 1 : 0, `${name}: executed repeat`);
      if (prefix) assert.deepEqual([...installed.readMemory(base, prefix)], Array(prefix).fill(65));
      assert.deepEqual(writes, Array.from({ length: 4 - prefix }, (_, i) => [BigInt(i), 65n, 1]), name);
    }
  }

  assert.ok(stats.cases >= 35, `expected broad corpus, got ${stats.cases}`);
  assert.ok(stats.guardNegative >= 12, `expected guard negatives, got ${stats.guardNegative}`);
  assert.ok(stats.transcode >= 15, `expected transcode lowering coverage, got ${stats.transcode}`);
  assert.ok(stats.spread >= 4, `expected spread lowering coverage, got ${stats.spread}`);
  assert.ok(stats.scan >= 5, `expected scan lowering coverage, got ${stats.scan}`);

  console.log(
    `w42-c1loop: cases=${String(stats.cases)} guardNegatives=${String(stats.guardNegative)} ramDeviceCases=4 ` +
    `decode=${String(stats.decode)} encode=${String(stats.encode)} count=${String(stats.count)} ` +
    `spreadCases=${String(stats.spreadCases)} ` +
    `scalarInsns=${String(stats.scalarInstructions)} optimizedInsns=${String(stats.optimizedInstructions)} ` +
    `scalarBlockOps=${String(stats.scalarBlockOps)} optimizedBlockOps=${String(stats.optimizedBlockOps)} ` +
    `(transcode=${String(stats.transcode)} spread=${String(stats.spread)} scan=${String(stats.scan)} ` +
    `repeat=${String(stats.repeat)} move=${String(stats.move)} vector=${String(stats.vector)} ` +
    `compare=${String(stats.compare)} locate=${String(stats.locate)} span=${String(stats.span)}) ` +
    `scalarPeakFrameBytes=${String(stats.scalarPeakFrameBytes)} ` +
    `optimizedPeakFrameBytes=${String(stats.optimizedPeakFrameBytes)}`,
  );
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
