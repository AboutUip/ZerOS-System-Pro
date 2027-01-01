/**
 * C1 ZCP3 block-lowering randomized corpus and safety guards.
 *
 * Compiles the same Obr sources twice with `-zbin` and `-zbin -no-block-lower`,
 * executes both ZBIN images on ZbinRuntime/Zcp3Core, compares return code and
 * byte-exact data memory, and records machine instruction counts, block-op
 * counts and peak frame (temporary storage) bytes from the disassembly.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const suffix = process.platform === "win32" ? ".exe" : "";
const obrc = process.env.OBRC
  ? path.resolve(process.env.OBRC)
  : path.join(repo, "Compiler/ObrCompiler", `obrc${suffix}`);
const zbinTool = path.resolve(process.env.ZBIN_TOOL || path.join(path.dirname(obrc), `zbin-tool${suffix}`));
const lib = path.join(repo, "Compiler/ObrCompiler/lib");
const memoryDir = path.join(repo, "ZerOS-PRO/Hardware/Memory");
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'zcp3-block-lowering-'));

async function loadRuntime() {
  const { outputFiles } = await build({
    stdin: {
      contents: `import { ZerOS as CoreRoot } from "./Native/Zcp3Core";
        import { ZerOS as RuntimeRoot } from "./Native/ZbinRuntime";
        export const Runtime = RuntimeRoot.Hardware.Cpu;`,
      resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
      sourcefile: "zcp3-block-lowering-entry.ts",
    },
    bundle: true, write: false, format: "esm", platform: "node", target: "es2022",
  });
  return await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
}
const { Runtime } = await loadRuntime();

const LOCAL_START = 24;
const BUFFER_BYTES = 512;
const BUFFER_COUNT = 15;
const PACKED_COUNT = 3;
const LOCAL_WINDOW_BYTES = (BUFFER_COUNT + PACKED_COUNT) * BUFFER_BYTES;
const OVERLAP_BASE = 600000;
const BUF_FIELDS = Array.from({ length: 64 }, (_, index) => `long w${String(index)};`).join(" ");
const BUF_DECL = `struct Buf64 { ${BUF_FIELDS} }
@Packed struct PackedBuf64 { ${BUF_FIELDS} }
union UnionBuf64 { PackedBuf64 raw; }`;

function compile(name, source, scalar, hosted = false) {
  const input = path.join(work, `${name}.obr`);
  const output = path.join(work, `${name}${hosted ? '-hosted' : ''}${scalar ? "-scalar" : "-opt"}.zbin`);
  fs.writeFileSync(input, source, "utf8");
  const args = [input, "-zbin", "-I", lib, "-I", memoryDir];
  // The process CRT copies the three-word binding before exit using move.
  // Measure loop lowering on standalone entry points so even negative cases
  // can require zero moves without subtracting an assumed runtime count.
  if (!hosted) args.push('--freestanding');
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
  const counts = { move: 0, movev: 0, repeat: 0, span: 0, compare: 0, locate: 0, scan: 0, scanv: 0, vector: 0, spread: 0 };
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
  const blockOps = Object.values(counts).reduce((a, b) => a + b, 0);
  return { instructionCount: instructions, blockOps, peakFrameBytes, ...counts };
}

function execute(bytes, label, frameBytes) {
  const runtime = new Runtime.ZbinRuntime();
  const installed = runtime.loadExecutable(bytes, { sourceFile: label });
  let result;
  let steps = 0;
  for (let slice = 0; slice < 4; slice += 1) {
    result = installed.core.runSlice(5000000);
    steps += result.steps;
    if (result.kind !== "yield") break;
  }
  assert.equal(result.kind, "halt", `${label}: ${result.fault?.message ?? result.kind}`);
  const stackTop = installed.core.getRegister(63);
  const frameBase = frameBytes === undefined ? null : stackTop - BigInt(frameBytes);
  return {
    r0: installed.core.getRegister(0),
    readLocal: (offset, length) => {
      assert.notEqual(frameBase, null, `${label}: frame size was not supplied`);
      return installed.readMemory(frameBase + BigInt(offset), length);
    },
    readAbsolute: (address, length) => installed.readMemory(BigInt(address), length),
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

function lit(value) { return `${String(value)}L`; }

function sourceOf(spec) {
  const n = spec.len;
  const prefixTarget = 60;
  const searchTarget = 66;
  const compareMismatch = spec.compareMismatch;
  const lineBreak = spec.breakForm;
  const buf = (name) => `(long)&${name}`;
  const prefixLoop = lineBreak
    ? `  i = 0L;
  while (i < ${lit(n)}) {
    if (memory::loadOctet(${buf("prefixBuf")} + i) != ${lit(prefixTarget)}) break;
    i = i + 1L;
  }`
    : `  i = 0L;
  while (i < ${lit(n)} && memory::loadOctet(${buf("prefixBuf")} + i) == ${lit(prefixTarget)}) {
    i = i + 1L;
  }`;
  const searchLoop = lineBreak
    ? `  i = 0L;
  while (i < ${lit(n)}) {
    if (memory::loadOctet(${buf("searchBuf")} + i) == ${lit(searchTarget)}) break;
    i = i + 1L;
  }`
    : `  i = 0L;
  while (i < ${lit(n)} && memory::loadOctet(${buf("searchBuf")} + i) != ${lit(searchTarget)}) {
    i = i + 1L;
  }`;
  const compareLoop = lineBreak
    ? `  i = 0L;
  while (i < ${lit(n)}) {
    if (memory::loadOctet(${buf("cmpABuf")} + i) != memory::loadOctet(${buf("cmpBBuf")} + i)) break;
    i = i + 1L;
  }`
    : `  i = 0L;
  while (i < ${lit(n)} && memory::loadOctet(${buf("cmpABuf")} + i) == memory::loadOctet(${buf("cmpBBuf")} + i)) {
    i = i + 1L;
  }`;
  const vectorBodies = [
    `memory::store32(memory::load32(${buf("vecABuf")} + i * 4L) + memory::load32(${buf("vecBBuf")} + i * 4L), ${buf("vecAddBuf")} + i * 4L);`,
    `memory::store32(memory::load32(${buf("vecABuf")} + i * 4L) - memory::load32(${buf("vecBBuf")} + i * 4L), ${buf("vecSubBuf")} + i * 4L);`,
    `memory::store32(memory::load32(${buf("vecABuf")} + i * 4L) * memory::load32(${buf("vecBBuf")} + i * 4L), ${buf("vecMulBuf")} + i * 4L);`,
    `memory::store32(memory::load32(${buf("vecABuf")} + i * 4L) ^ memory::load32(${buf("vecBBuf")} + i * 4L), ${buf("vecXorBuf")} + i * 4L);`,
  ];
  const vectorLoops = vectorBodies.map((body, index) => `  i = 0L;
  while (i < ${lit(n)}) {
    ${body}
    i = i + 1L;
  }
  memory::store64(i, ${buf("resultBuf")} + ${lit(64 + index * 8)});`).join("\n");
  return `#VERSION 2
import memory;
${BUF_DECL}
deRfun main(): int {
  Buf64 copySrcBuf;
  Buf64 copyDstBuf;
  Buf64 prefixBuf;
  Buf64 searchBuf;
  Buf64 cmpABuf;
  Buf64 cmpBBuf;
  Buf64 statBuf;
  Buf64 vecABuf;
  Buf64 vecBBuf;
  Buf64 vecAddBuf;
  Buf64 vecSubBuf;
  Buf64 vecMulBuf;
  Buf64 vecXorBuf;
  Buf64 fillBuf;
  Buf64 resultBuf;
  PackedBuf64 packedSrc;
  PackedBuf64 packedDst;
  UnionBuf64 unionBuf;
  long i = 0L;
  while (i < ${lit(n)}) {
    memory::storeOctet(65L + (i * 37L + ${lit(spec.index)} * 11L) % 200L, ${buf("copySrcBuf")} + i);
    i = i + 1L;
  }
  i = 0L;
  while (i < ${lit(n)}) {
    memory::storeOctet(65L + (i * 17L + ${lit(spec.index)} * 7L) % 200L, ${buf("copyDstBuf")} + i);
    i = i + 1L;
  }
  i = 0L;
  while (i < ${lit(n)}) {
    long v = ${lit(prefixTarget)};
    if (i >= ${lit(spec.prefixHit)}) v = ${lit(prefixTarget + 1)};
    memory::storeOctet(v, ${buf("prefixBuf")} + i);
    i = i + 1L;
  }
  i = 0L;
  while (i < ${lit(n)}) {
    long v = ${lit(searchTarget + 1)};
    if (i == ${lit(spec.searchPos)}) v = ${lit(searchTarget)};
    memory::storeOctet(v, ${buf("searchBuf")} + i);
    i = i + 1L;
  }
  i = 0L;
  while (i < ${lit(n)}) {
    long v = 90L + (i * 29L + ${lit(spec.index)} * 5L) % 80L;
    if (i == ${lit(compareMismatch)}) v = v + 1L;
    memory::storeOctet(v, ${buf("cmpABuf")} + i);
    memory::storeOctet(v, ${buf("cmpBBuf")} + i);
    i = i + 1L;
  }
  if (${lit(compareMismatch)} < ${lit(n)}) {
    memory::storeOctet(7L, ${buf("cmpBBuf")} + ${lit(compareMismatch)});
  }
  i = 0L;
  while (i < ${lit(n)}) {
    memory::storeOctet((i * 29L + ${lit(spec.index)} * 13L + 3L) % 256L, ${buf("statBuf")} + i);
    i = i + 1L;
  }
  i = 0L;
  while (i < ${lit(n)}) {
    memory::store32(100000L + i * 3L + ${lit(spec.index)}, ${buf("vecABuf")} + i * 4L);
    memory::store32(200000L + i * 5L + ${lit(spec.index)}, ${buf("vecBBuf")} + i * 4L);
    i = i + 1L;
  }
  i = 0L;
  while (i < ${lit(n)}) {
    memory::storeOctet(77L, ${buf("fillBuf")} + i);
    i = i + 1L;
  }
  memory::store64(i, ${buf("resultBuf")} + 0L);
  i = 0L;
  while (i < ${lit(n)}) {
    memory::storeOctet(90L + i % 100L, ${buf("packedSrc")} + i);
    memory::storeOctet(7L, ${buf("unionBuf")} + i);
    i = i + 1L;
  }
  i = 0L;
  while (i < ${lit(n)}) {
    memory::storeOctet(memory::loadOctet(${buf("copySrcBuf")} + i), ${buf("copyDstBuf")} + i);
    i = i + 1L;
  }
  memory::store64(i, ${buf("resultBuf")} + 8L);
  /* struct/packed/union contiguous fill, copy, compare, search and byte count loops */
  i = 0L;
  while (i < ${lit(n)}) {
    memory::storeOctet(55L, ${buf("packedDst")} + i);
    i = i + 1L;
  }
  i = 0L;
  while (i < ${lit(n)}) {
    memory::storeOctet(memory::loadOctet(${buf("packedSrc")} + i), ${buf("packedDst")} + i);
    i = i + 1L;
  }
  i = 0L;
  while (i < ${lit(n)} && memory::loadOctet(${buf("packedSrc")} + i) == memory::loadOctet(${buf("packedDst")} + i)) {
    i = i + 1L;
  }
  memory::store64(i, ${buf("resultBuf")} + 120L);
  i = 0L;
  while (i < ${lit(n)}) {
    if (memory::loadOctet(${buf("packedSrc")} + i) == 90L) break;
    i = i + 1L;
  }
  memory::store64(i, ${buf("resultBuf")} + 128L);
  long packedHits = 0L;
  i = 0L;
  while (i < ${lit(n)}) {
    if (memory::loadOctet(${buf("packedSrc")} + i) == 95L) { packedHits = packedHits + 1L; }
    i = i + 1L;
  }
  memory::store64(packedHits, ${buf("resultBuf")} + 136L);
  i = 0L;
  while (i < ${lit(n)}) {
    memory::storeOctet(memory::loadOctet(${buf("packedSrc")} + i), ${buf("unionBuf")} + i);
    i = i + 1L;
  }
  i = 0L;
  while (i < ${lit(n)} && memory::loadOctet(${buf("unionBuf")} + i) == memory::loadOctet(${buf("packedDst")} + i)) {
    i = i + 1L;
  }
  memory::store64(i, ${buf("resultBuf")} + 144L);
${prefixLoop}
  memory::store64(i, ${buf("resultBuf")} + 16L);
${searchLoop}
  memory::store64(i, ${buf("resultBuf")} + 24L);
${compareLoop}
  memory::store64(i, ${buf("resultBuf")} + 32L);
  long hits = 0L;
  i = 0L;
  while (i < ${lit(n)}) {
    if (memory::loadOctet(${buf("statBuf")} + i) == 65L) { hits = hits + 1L; }
    i = i + 1L;
  }
  memory::store64(hits, ${buf("resultBuf")} + 40L);
  long lines = 0L;
  i = 0L;
  while (i < ${lit(n)}) {
    if (memory::loadOctet(${buf("statBuf")} + i) == 10L) { lines = lines + 1L; }
    i = i + 1L;
  }
  memory::store64(lines, ${buf("resultBuf")} + 48L);
  long other = 0L;
  i = 0L;
  while (i < ${lit(n)}) {
    if (memory::loadOctet(${buf("statBuf")} + i) < 32L || memory::loadOctet(${buf("statBuf")} + i) > 126L) {
      other = other + 1L;
    }
    i = i + 1L;
  }
  memory::store64(other, ${buf("resultBuf")} + 56L);
${vectorLoops}
  memory::store64(i, ${buf("resultBuf")} + 96L);
  return 0;
}
`;
}

const boundaryLengths = [0, 1, 2, 3, 7, 8, 15, 16, 31, 32, 64, 127, 128];
const random = makeRng(0x35b10c4e);
const cases = boundaryLengths.map((len, index) => ({
  label: `boundary-${String(len)}`,
  len,
  index,
  prefixHit: len === 0 ? 0 : Math.min(len, (index * 5) % (len + 1)),
  searchPos: len <= 1 ? len : (index * 7) % (len + 1),
  compareMismatch: len === 0 ? 0 : (index * 11) % (len + 1),
  breakForm: index % 2 === 0,
}));
for (let round = 0; round < 8; round += 1) {
  const len = 1 + Math.floor(random() % 128);
  cases.push({
    label: `random-${String(round)}-len-${String(len)}`,
    len,
    index: 100 + round,
    prefixHit: Math.floor(random() % (len + 1)),
    searchPos: Math.floor(random() % (len + 1)),
    compareMismatch: Math.floor(random() % (len + 1)),
    breakForm: (round & 1) === 1,
  });
}

const stats = {
  cases: 0,
  dynamicCases: 0,
  scalarInstructions: 0,
  optimizedInstructions: 0,
  scalarBlockOps: 0,
  optimizedBlockOps: 0,
  repeat: 0, move: 0, span: 0, locate: 0, compare: 0, scan: 0, vector: 0,
  scalarPeakFrameBytes: 0,
  optimizedPeakFrameBytes: 0,
};

try {
  for (const spec of cases) {
    const source = sourceOf(spec);
    const scalarBytes = compile(spec.label, source, true);
    const optimizedBytes = compile(spec.label, source, false);
    const scalarMetrics = metrics(path.join(work, `${spec.label}-scalar.zbin`));
    const optimizedMetrics = metrics(path.join(work, `${spec.label}-opt.zbin`));
    /* Aggregate locals are zeroed by the prologue with `repeat`; no loop body may lower. */
    assert.equal(scalarMetrics.move, 0, `${spec.label}: scalar copy is not lowered`);
    assert.equal(scalarMetrics.compare, 0, `${spec.label}: scalar compare is not lowered`);
    assert.equal(scalarMetrics.span, 0, `${spec.label}: scalar span is not lowered`);
    assert.equal(scalarMetrics.locate, 0, `${spec.label}: scalar locate is not lowered`);
    assert.equal(scalarMetrics.scan, 0, `${spec.label}: scalar scan is not lowered`);
    assert.equal(scalarMetrics.vector, 0, `${spec.label}: scalar vector is not lowered`);
    assert.ok(optimizedMetrics.repeat >= scalarMetrics.repeat + 2, `${spec.label}: fill lowers to repeat beyond local initialization`);
    assert.ok(optimizedMetrics.move >= 3, `${spec.label}: struct/packed/union copy lowers to move`);
    assert.ok(optimizedMetrics.span >= 1, `${spec.label}: prefix lowers to span`);
    assert.ok(optimizedMetrics.locate >= 2, `${spec.label}: struct/packed search lowers to locate`);
    assert.ok(optimizedMetrics.compare >= 3, `${spec.label}: struct/packed/union compare lowers to compare`);
    assert.ok(optimizedMetrics.scan >= 4, `${spec.label}: byte stats lower to scan`);
    assert.ok(optimizedMetrics.vector >= 4, `${spec.label}: vector loops lower to vector`);
    assert.ok(optimizedMetrics.blockOps > scalarMetrics.blockOps, `${spec.label}: block ops present`);

    const scalarRun = execute(scalarBytes, `${spec.label}-scalar`, scalarMetrics.peakFrameBytes);
    const optimizedRun = execute(optimizedBytes, `${spec.label}-opt`, optimizedMetrics.peakFrameBytes);
    assert.equal(scalarRun.r0, 0n, `${spec.label}: scalar returns 0`);
    assert.equal(optimizedRun.r0, 0n, `${spec.label}: optimized returns 0`);
    const scalarMem = scalarRun.readLocal(LOCAL_START, LOCAL_WINDOW_BYTES);
    const optimizedMem = optimizedRun.readLocal(LOCAL_START, LOCAL_WINDOW_BYTES);
    if (spec.len === 0) {
      // Check the program with CRT too: r1=0 skips the service path, while
      // the code and all observable loop results must still be valid.
      for (const scalar of [true, false]) {
        const hosted = compile(spec.label, source, scalar, true);
        const info = metrics(path.join(work, `${spec.label}-hosted-${scalar ? 'scalar' : 'opt'}.zbin`));
        const run = execute(hosted, `${spec.label}-hosted`, info.peakFrameBytes);
        assert.equal(run.r0, 0n);
        assert.deepEqual(run.readLocal(LOCAL_START, LOCAL_WINDOW_BYTES), scalarMem);
      }
    }
    for (let offset = 0; offset < scalarMem.length; offset += 1) {
      if (scalarMem[offset] !== optimizedMem[offset]) {
        assert.fail(`${spec.label}: local memory mismatch at buffer offset ${offset} scalar=${scalarMem[offset]} optimized=${optimizedMem[offset]}`);
      }
    }
    stats.cases += 1;
    stats.scalarInstructions += scalarMetrics.instructionCount;
    stats.optimizedInstructions += optimizedMetrics.instructionCount;
    stats.scalarBlockOps += scalarMetrics.blockOps;
    stats.optimizedBlockOps += optimizedMetrics.blockOps;
    stats.repeat += optimizedMetrics.repeat;
    stats.move += optimizedMetrics.move;
    stats.span += optimizedMetrics.span;
    stats.locate += optimizedMetrics.locate;
    stats.compare += optimizedMetrics.compare;
    stats.scan += optimizedMetrics.scan;
    stats.vector += optimizedMetrics.vector;
    stats.scalarPeakFrameBytes = Math.max(stats.scalarPeakFrameBytes, scalarMetrics.peakFrameBytes);
    stats.optimizedPeakFrameBytes = Math.max(stats.optimizedPeakFrameBytes, optimizedMetrics.peakFrameBytes);
  }

  /* Guard negatives: dynamic base, MMIO literal, over-limit count, high-bit needle, side effects and wrong-direction local overlap must stay scalar. */
  const guardCases = [
    {
      name: "dynamic-base",
      source: `#VERSION 2
import memory;
export deRfun fillDyn(long addr, long n): long {
  long i = 0L;
  while (i < n) { memory::storeOctet(65L, addr + i); i = i + 1L; }
  return i;
}
deRfun main(): int { return 0; }
`,
      check: (m) => assert.equal(m.blockOps, 0, "dynamic base must not lower"),
    },
    {
      name: "mmio-literal",
      source: `#VERSION 2
import memory;
export deRfun fillMmio(long n): long {
  long i = 0L;
  while (i < n) { memory::storeOctet(65L, 68719476736L + i); i = i + 1L; }
  return i;
}
deRfun main(): int { return 0; }
`,
      check: (m) => assert.equal(m.blockOps, 0, "MMIO literal must not lower"),
    },
    {
      name: "over-limit-count",
      source: `#VERSION 2
import memory;
export deRfun fillHuge(): long {
  long i = 0L;
  while (i < 268435457L) { memory::storeOctet(65L, 1048576L + i); i = i + 1L; }
  return i;
}
deRfun main(): int { return 0; }
`,
      check: (m) => assert.equal(m.blockOps, 0, "out-of-limit count must not lower"),
    },
    {
      name: "high-bit-needle",
      source: `#VERSION 2
import memory;
export deRfun countHigh(): long {
  long i = 0L;
  long hits = 0L;
  while (i < 4L) {
    if (memory::loadOctet(1048576L + i) == 200L) { hits = hits + 1L; }
    i = i + 1L;
  }
  return hits;
}
deRfun main(): int { return 0; }
`,
      check: (m) => {
        assert.equal(m.scan, 0);
        assert.equal(m.repeat, 0);
      },
    },
    {
      name: "side-effect-compare",
      source: `#VERSION 2
import memory;
export deRfun sideEffect(): long {
  long i = 0L;
  while (i < 8L && memory::loadOctet(1048576L + i) == memory::loadOctet(1052672L + i)) {
    memory::storeOctet(1L, 1056768L + i);
    i = i + 1L;
  }
  return i;
}
deRfun main(): int { return 0; }
`,
      check: (m) => {
        assert.equal(m.compare, 0);
        assert.equal(m.scan, 0);
      },
    },
    {
      name: "wrong-overlap-local",
      source: `#VERSION 2
import memory;
struct Buf { long w0; long w1; long w2; long w3; long w4; long w5; long w6; long w7; }
deRfun main(): int {
  Buf b;
  long i = 0L;
  while (i < 8L) {
    memory::storeOctet(memory::loadOctet((long)&b + i), (long)&b + 4L + i);
    i = i + 1L;
  }
  return 0;
}
`,
      check: (m) => assert.equal(m.move, 0, "wrong-direction overlap must not lower to move"),
    },
  ];
  for (const guard of guardCases) {
    const bytes = compile(guard.name, guard.source, false);
    const file = path.join(work, `${guard.name}-opt.zbin`);
    guard.check(metrics(file));
    assert.ok(bytes.length > 0);
  }

  /* Partial literal overlap in a vector loop must fall back to scalar and match scalar output. */
  const overlapSource = `#VERSION 2
import memory;
deRfun main(): int {
  array[long] keep = new array[long](1);
  keep[0] = 1L;
  long i = 0L;
  while (i < 8L) {
    memory::store32(100L + i, 600000L + i * 4L);
    memory::store32(7L + i, 601000L + i * 4L);
    i = i + 1L;
  }
  i = 0L;
  while (i < 8L) {
    memory::store32(memory::load32(600000L + i * 4L) + memory::load32(601000L + i * 4L), 600004L + i * 4L);
    i = i + 1L;
  }
  return 0;
}
`;
  const overlapScalar = execute(compile("vec-overlap", overlapSource, true), "vec-overlap-scalar");
  const overlapOptimized = execute(compile("vec-overlap", overlapSource, false), "vec-overlap-opt");
  assert.equal(overlapScalar.r0, 0n);
  assert.equal(overlapOptimized.r0, 0n);
  assert.deepEqual(
    Buffer.from(overlapOptimized.readAbsolute(OVERLAP_BASE, 128)),
    Buffer.from(overlapScalar.readAbsolute(OVERLAP_BASE, 128)),
    "partial literal vector overlap preserves scalar semantics",
  );

  /* Dynamic span[byte] bases: only .data/.count snapshots are eligible.  All
     cases execute both images and compare return values plus the complete
     absolute byte window, including bytes before and after each span. */
  const DYNAMIC_BASE = 600000;
  const DYNAMIC_WINDOW_START = DYNAMIC_BASE - 32;
  const DYNAMIC_WINDOW_BYTES = 2112;
  const dynamicAddr = (offset) => `${String(DYNAMIC_BASE + offset)}L`;
  const dynamicSource = (body) => `#VERSION 2
import memory;
deRfun main(): int {
  array[long] keep = new array[long](1);
  keep[0] = 1L;
${body}
  return 0;
}
`;
  const initBytes = (offset, values) => values.map((value, index) =>
    `  memory::storeOctet(${String(value)}L, ${dynamicAddr(offset + index)});`).join("\n");
  const runDynamicCase = (name, body, expectedOps = {}) => {
    const source = dynamicSource(body);
    const scalarBytes = compile(name, source, true);
    const optimizedBytes = compile(name, source, false);
    const scalarMetrics = metrics(path.join(work, `${name}-scalar.zbin`));
    const optimizedMetrics = metrics(path.join(work, `${name}-opt.zbin`));
    for (const [op, count] of Object.entries(expectedOps)) {
      if (count === 0) assert.equal(optimizedMetrics[op], scalarMetrics[op], `${name}: optimized ${op} must stay scalar`);
      else assert.ok(optimizedMetrics[op] >= scalarMetrics[op] + count, `${name}: optimized ${op} must be present`);
    }
    const scalarRun = execute(scalarBytes, `${name}-scalar`);
    const optimizedRun = execute(optimizedBytes, `${name}-opt`);
    assert.equal(optimizedRun.r0, scalarRun.r0, `${name}: return value mismatch`);
    assert.deepEqual(
      Buffer.from(optimizedRun.readAbsolute(DYNAMIC_WINDOW_START, DYNAMIC_WINDOW_BYTES)),
      Buffer.from(scalarRun.readAbsolute(DYNAMIC_WINDOW_START, DYNAMIC_WINDOW_BYTES)),
      `${name}: complete dynamic byte window mismatch`,
    );
    stats.dynamicCases += 1;
    return { source, scalarBytes, optimizedBytes, scalarMetrics, optimizedMetrics, scalarRun, optimizedRun };
  };

  const dynamicPositive = [
    initBytes(64, Array.from({ length: 24 }, (_, index) => 65 + (index * 17) % 50)),
    initBytes(192, Array.from({ length: 24 }, (_, index) => index === 8 ? 61 : 60)),
    initBytes(256, Array.from({ length: 24 }, (_, index) => index === 9 ? 66 : 67)),
    initBytes(320, Array.from({ length: 24 }, (_, index) => 70 + (index * 7) % 40)),
    initBytes(384, Array.from({ length: 24 }, (_, index) => index === 10 ? 9 : 70 + (index * 7) % 40)),
    initBytes(448, Array.from({ length: 24 }, (_, index) => index % 4 === 0 ? 65 : 90 + index % 20)),
    `  span[byte] fill = span[byte](${dynamicAddr(0)}, 24L);
  long i = 1L;
  while (i < fill.count) { memory::storeOctet(77L, fill.data + i); i = i + 1L; }
  memory::store64(i, ${dynamicAddr(1024)});
  span[byte] copyDst = span[byte](${dynamicAddr(128)}, 24L);
  span[byte] copySrc = span[byte](${dynamicAddr(64)}, 24L);
  i = 2L;
  while (i < copyDst.count) {
    memory::storeOctet(memory::loadOctet(copySrc.data + i), copyDst.data + i);
    i = i + 1L;
  }
  memory::store64(i, ${dynamicAddr(1032)});
  span[byte] prefix = span[byte](${dynamicAddr(192)}, 24L);
  i = 1L;
  while (i < prefix.count && memory::loadOctet(prefix.data + i) == 60L) { i = i + 1L; }
  memory::store64(i, ${dynamicAddr(1040)});
  span[byte] search = span[byte](${dynamicAddr(256)}, 24L);
  i = 2L;
  while (i < search.count) {
    if (memory::loadOctet(search.data + i) == 66L) break;
    i = i + 1L;
  }
  memory::store64(i, ${dynamicAddr(1048)});
  span[byte] cmpA = span[byte](${dynamicAddr(320)}, 24L);
  span[byte] cmpB = span[byte](${dynamicAddr(384)}, 24L);
  i = 1L;
  while (i < cmpA.count && memory::loadOctet(cmpA.data + i) == memory::loadOctet(cmpB.data + i)) {
    i = i + 1L;
  }
  memory::store64(i, ${dynamicAddr(1056)});
  span[byte] stat = span[byte](${dynamicAddr(448)}, 24L);
  long hits = 0L;
  i = 1L;
  while (i < stat.count) {
    if (memory::loadOctet(stat.data + i) == 65L) { hits = hits + 1L; }
    i = i + 1L;
  }
  memory::store64(i, ${dynamicAddr(1064)});
  memory::store64(hits, ${dynamicAddr(1072)});`,
  ].join("\n");
  runDynamicCase("dynamic-span-all-byte-ops", dynamicPositive,
    { repeat: 1, move: 1, span: 1, locate: 1, compare: 1, scan: 1 });

  runDynamicCase("dynamic-span-capacity-fallback", [
    initBytes(0, new Array(24).fill(0x5a)),
    initBytes(64, Array.from({ length: 16 }, (_, index) => 65 + index)),
    `  span[byte] dst = span[byte](${dynamicAddr(0)}, 4L);
  long i = 0L;
  while (i < 8L) { memory::storeOctet(81L, dst.data + i); i = i + 1L; }
  memory::store64(i, ${dynamicAddr(1024)});`,
  ].join("\n"), { repeat: 1 });

  runDynamicCase("dynamic-span-offset-capacity-fallback", [
    initBytes(0, new Array(24).fill(0x5b)),
    `  span[byte] dst = span[byte](${dynamicAddr(0)}, 8L);
  long i = 0L;
  while (i < 8L) { memory::storeOctet(84L, dst.data + 4L + i); i = i + 1L; }
  memory::store64(i, ${dynamicAddr(1024)});`,
  ].join("\n"), { repeat: 1 });

  runDynamicCase("dynamic-span-negative-start", [
    initBytes(0, new Array(16).fill(0x33)),
    `  span[byte] dst = span[byte](${dynamicAddr(0)}, 8L);
  long i = 0L - 2L;
  while (i < 2L) { memory::storeOctet(82L, dst.data + i); i = i + 1L; }
  memory::store64(i, ${dynamicAddr(1024)});`,
  ].join("\n"), { repeat: 1 });

  runDynamicCase("dynamic-span-empty-loop", [
    initBytes(0, new Array(16).fill(0x44)),
    `  span[byte] dst = span[byte](${dynamicAddr(0)}, 0L);
  long i = 3L;
  while (i < 3L) { memory::storeOctet(83L, dst.data + i); i = i + 1L; }
  memory::store64(i, ${dynamicAddr(1024)});`,
  ].join("\n"), { repeat: 1 });

  const overlapInit = initBytes(0, Array.from({ length: 24 }, (_, index) => 40 + index));
  runDynamicCase("dynamic-span-copy-safe-overlap", [
    overlapInit,
    `  span[byte] dst = span[byte](${dynamicAddr(0)}, 16L);
  span[byte] src = span[byte](${dynamicAddr(4)}, 16L);
  long i = 0L;
  while (i < 12L) {
    memory::storeOctet(memory::loadOctet(src.data + i), dst.data + i);
    i = i + 1L;
  }
  memory::store64(i, ${dynamicAddr(1024)});`,
  ].join("\n"), { move: 1 });

  runDynamicCase("dynamic-span-copy-wrong-overlap", [
    overlapInit,
    `  span[byte] dst = span[byte](${dynamicAddr(4)}, 16L);
  span[byte] src = span[byte](${dynamicAddr(0)}, 16L);
  long i = 0L;
  while (i < 12L) {
    memory::storeOctet(memory::loadOctet(src.data + i), dst.data + i);
    i = i + 1L;
  }
  memory::store64(i, ${dynamicAddr(1024)});`,
  ].join("\n"), { move: 1 });

  runDynamicCase("dynamic-span-source-capacity-fallback", [
    initBytes(0, new Array(24).fill(0x66)),
    initBytes(64, Array.from({ length: 24 }, (_, index) => 70 + index)),
    `  span[byte] dst = span[byte](${dynamicAddr(0)}, 16L);
  span[byte] src = span[byte](${dynamicAddr(64)}, 4L);
  long i = 0L;
  while (i < dst.count) {
    memory::storeOctet(memory::loadOctet(src.data + i), dst.data + i);
    i = i + 1L;
  }
  memory::store64(i, ${dynamicAddr(1024)});`,
  ].join("\n"), { move: 1 });

  /* The span header immediately follows anchor in the frame.  Writing through
     the span therefore aliases its own snapshot; the frame guard must retain
     scalar ordering rather than treating the header as a two-byte buffer. */
  {
    const name = "dynamic-span-self-header";
    const body = `  long anchor = 0L;
  span[byte] self = span[byte]((long)&anchor + 8L, 2L);
  long i = 0L;
  while (i < 2L) { memory::storeOctet(0L, self.data + i); i = i + 1L; }
  memory::store64(self.data, ${dynamicAddr(1024)});
  memory::store64(i, ${dynamicAddr(1032)});`;
    const source = dynamicSource(body);
    const scalarBytes = compile(name, source, true);
    const optimizedBytes = compile(name, source, false);
    const scalarMetrics = metrics(path.join(work, `${name}-scalar.zbin`));
    const optimizedMetrics = metrics(path.join(work, `${name}-opt.zbin`));
    assert.ok(optimizedMetrics.repeat > scalarMetrics.repeat, `${name}: guarded repeat is emitted`);
    const scalarRun = execute(scalarBytes, `${name}-scalar`, scalarMetrics.peakFrameBytes);
    const optimizedRun = execute(optimizedBytes, `${name}-opt`, optimizedMetrics.peakFrameBytes);
    assert.equal(optimizedRun.r0, scalarRun.r0);
    const frameBytes = Math.min(scalarMetrics.peakFrameBytes, optimizedMetrics.peakFrameBytes);
    assert.deepEqual(Buffer.from(optimizedRun.readLocal(0, frameBytes)),
      Buffer.from(scalarRun.readLocal(0, frameBytes)), `${name}: frame bytes differ`);
    assert.deepEqual(
      Buffer.from(optimizedRun.readAbsolute(DYNAMIC_WINDOW_START, DYNAMIC_WINDOW_BYTES)),
      Buffer.from(scalarRun.readAbsolute(DYNAMIC_WINDOW_START, DYNAMIC_WINDOW_BYTES)),
      `${name}: result bytes differ`,
    );
    stats.dynamicCases += 1;
  }

  /* MMIO and volatile remain negative.  MMIO is compiled and inspected only;
     executing its scalar fallback would intentionally target the MMIO hole. */
  {
    const name = "dynamic-span-mmio";
    const source = dynamicSource(`  span[byte] dst = span[byte](68719476736L, 4L);
  long i = 0L;
  while (i < 4L) { memory::storeOctet(65L, dst.data + i); i = i + 1L; }`);
    const scalarBytes = compile(name, source, true);
    const optimizedBytes = compile(name, source, false);
    assert.ok(scalarBytes.length > 0 && optimizedBytes.length > 0);
    const scalarMetrics = metrics(path.join(work, `${name}-scalar.zbin`));
    const optimizedMetrics = metrics(path.join(work, `${name}-opt.zbin`));
    assert.ok(optimizedMetrics.repeat > scalarMetrics.repeat, `${name}: runtime MMIO guard must be emitted`);
    stats.dynamicCases += 1;
  }
  runDynamicCase("dynamic-span-volatile-negative", `  long cell = 65L;
  volatile long* value = (volatile long*)&cell;
  span[byte] dst = span[byte](${dynamicAddr(0)}, 4L);
  long i = 0L;
  while (i < 4L) { memory::storeOctet(*value, dst.data + i); i = i + 1L; }`,
    { repeat: 0 });

  console.log(
    `zcp3-block-lowering: cases=${String(stats.cases)} dynamicCases=${String(stats.dynamicCases)} scalarInsns=${String(stats.scalarInstructions)} ` +
    `optimizedInsns=${String(stats.optimizedInstructions)} scalarBlockOps=${String(stats.scalarBlockOps)} ` +
    `optimizedBlockOps=${String(stats.optimizedBlockOps)} (repeat=${String(stats.repeat)} move=${String(stats.move)} ` +
    `span=${String(stats.span)} locate=${String(stats.locate)} compare=${String(stats.compare)} scan=${String(stats.scan)} ` +
    `vector=${String(stats.vector)}) scalarPeakFrameBytes=${String(stats.scalarPeakFrameBytes)} ` +
    `optimizedPeakFrameBytes=${String(stats.optimizedPeakFrameBytes)}`,
  );
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
