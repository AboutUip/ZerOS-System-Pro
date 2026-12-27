/**
 * C1 block-lowering randomized corpus and safety regression.
 *
 * Compiles the same Obr sources twice: optimized (repeat/move/span lowering)
 * and scalar (-no-block-lower), executes both native images on the host
 * NativeRun executor and compares exit code and byte-exact memory results.
 * Also locks the positive/negative safety cases: volatile, MMIO, dynamic
 * pointer/unknown alias, unaligned literal, wrong-direction overlap and
 * out-of-limit counts must not lower and must keep scalar semantics.
 *
 * Stats reported: machine-code instruction/line counts, block-op counts and
 * peak frame (temporary storage) bytes derived from each function prologue.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const compiler = path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
const lib = path.join(repo, "Compiler/ObrCompiler/lib");
const memoryDir = path.join(repo, "ZEROS-PRO/Hardware/Memory");
const work = path.join(repo, "dev", "tmp", `block-lowering-corpus-${String(process.pid)}`);
fs.mkdirSync(work, { recursive: true });

const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as Run } from "./Native/NativeRun";
      import { ZerOS as State } from "./Structure/NativeState";
      export const runNative = Run.Hardware.Cpu.runNative;
      export const fresh = State.Hardware.Cpu.freshNativeState;`,
    resolveDir: path.join(repo, "ZEROS-PRO/Hardware/Cpu"),
    sourcefile: "block-corpus-native.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const runtime = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { runNative, fresh } = runtime;

const DATA_START = 65536;
const MODEL_SIZE = 700000;
const RUN_MEMORY_BYTES = 12 * 1024 * 1024;

function compile(name, source, scalar) {
  const input = path.join(work, `${name}.obr`);
  const output = path.join(work, name);
  fs.writeFileSync(input, source);
  const args = [input, "--legacy", "-zap", "-slot", "0", "-I", lib, "-I", memoryDir];
  if (scalar) args.push("-no-block-lower");
  args.push("-o", output);
  const result = spawnSync(compiler, args, { encoding: "utf8", timeout: 60000 });
  assert.equal(result.status, 0, `${name}: ${result.stderr || result.stdout}`);
  return {
    image: fs.readFileSync(output),
    zap: fs.readFileSync(`${output}.zap`, "utf8"),
  };
}

function metrics(zap) {
  const lines = zap.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
  const instructions = lines.filter((line) => !line.endsWith(":") && !line.startsWith("//") && !line.startsWith(";"));
  const count = (head) => instructions.filter((line) => line.startsWith(`${head} `)).length;
  let frameBits = 0;
  for (let index = 0; index + 1 < lines.length; index += 1) {
    const match = /^place r5,\s*(\d+)$/.exec(lines[index]);
    if (match === null || lines[index + 1] !== "sub r4, r4, r5") continue;
    frameBits = Math.max(frameBits, Number(match[1]));
  }
  return {
    instructionCount: instructions.length,
    blockOps: count("move") + count("repeat") + count("span") + count("compare") + count("scan") + count("scanv"),
    move: count("move"),
    repeat: count("repeat"),
    span: count("span"),
    frameBytes: Math.ceil(frameBits / 8),
  };
}

const runMemory = new Uint8Array(RUN_MEMORY_BYTES);
function execute(image, seed) {
  assert.equal(Buffer.from(image.subarray(0, 4)).toString("ascii"), "ZNB1", "corpus program uses native image");
  assert.ok(image.length < DATA_START, "code image stays below corpus data window");
  runMemory.fill(0);
  runMemory.set(image, 0);
  runMemory.set(seed.subarray(DATA_START), DATA_START);
  const result = runNative(fresh(96n), {
    limitBit: BigInt(runMemory.length) * 8n,
    load: (bit) => runMemory[Number(bit / 8n)],
    store: (bit, value) => { runMemory[Number(bit / 8n)] = value & 0xff; },
  }, 10000000);
  assert.equal(result.kind, "halt", "corpus program halts");
  return result.state.reg[0];
}

function compareMemory(expected, label) {
  for (let offset = DATA_START; offset < MODEL_SIZE; offset += 1) {
    if (runMemory[offset] !== expected[offset]) {
      assert.fail(`${label}: memory mismatch at byte ${String(offset)} got=${String(runMemory[offset])} want=${String(expected[offset])}`);
    }
  }
}

function lit(value) {
  return `${String(value)}L`;
}

function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
}

const boundaryLengths = [0, 1, 2, 3, 7, 8, 16, 31, 32, 64, 127, 128, 129, 255, 256, 513];
const random = makeRng(0x51a7c0de);
const cases = [];

for (const length of boundaryLengths) {
  const boundarySrc = 160000 + (random() % 2048);
  cases.push({
    label: `boundary-len-${String(length)}`,
    fillByte: 140000 + (random() % 2048),
    copySrcByte: boundarySrc,
    copyDstByte: boundarySrc + length + 64,
    copyMode: "after-far",
    prefixByte: 180000 + (random() % 2048),
    start: 0,
    end: length,
    value: [0, 1, 65, 127, 128, 255, 256, -1][cases.length % 8],
    target: [65, 32, 0, 127, 1, 10][cases.length % 6],
    prefixForm: cases.length % 2,
    utf8: false,
  });
}

for (let round = 0; round < 14; round += 1) {
  const end = Math.floor(random() % 301);
  const modes = ["before", "after-far", "same", "wrong-overlap"];
  let mode = modes[round % modes.length];
  if (mode === "wrong-overlap" && end < 2) mode = "before";
  const starts = [0, 0, 0, 1, 2, 3, 7];
  let start = starts[random() % starts.length];
  if (start > end) start = 0;
  const srcByte = 160000 + (random() % 4096);
  let shift = 1 + (random() % 31);
  if (mode === "before") shift = Math.min(shift, Math.max(1, end + 2));
  const copySrcByte = mode === "before" ? srcByte + shift : srcByte;
  let copyDstByte = copySrcByte;
  if (mode === "before") copyDstByte = copySrcByte - shift;
  else if (mode === "after-far") copyDstByte = copySrcByte + end + 32 + (random() % 32);
  else if (mode === "same") copyDstByte = copySrcByte;
  else {
    shift = 1 + (random() % Math.max(1, Math.min(end - 1, 17)));
    copyDstByte = copySrcByte + shift;
  }
  cases.push({
    label: `random-${String(round)}-${mode}-len-${String(end)}`,
    fillByte: 140000 + (random() % 4096),
    copySrcByte,
    copyDstByte,
    copyMode: mode,
    prefixByte: 180000 + (random() % 4096),
    start,
    end,
    value: random() % 1024,
    target: random() % 128,
    prefixForm: random() & 1,
    utf8: round % 5 === 0,
  });
}

/* Error/edge inputs: negative start (runtime guard falls back), start past end, negative end, UTF-8 bytes. */
cases.push({
  label: "negative-start", fillByte: 140000, copySrcByte: 160000, copyDstByte: 160000 + 64,
  copyMode: "after-far", prefixByte: 180000, start: -2, end: 5, value: 0x5a, target: 0x5a,
  prefixForm: 0, utf8: false,
});
cases.push({
  label: "start-past-end", fillByte: 141000, copySrcByte: 161000, copyDstByte: 162000,
  copyMode: "after-far", prefixByte: 181000, start: 9, end: 4, value: 0x91, target: 0x41,
  prefixForm: 1, utf8: false,
});
cases.push({
  label: "negative-end", fillByte: 142000, copySrcByte: 162000, copyDstByte: 163000,
  copyMode: "after-far", prefixByte: 182000, start: 0, end: -1, value: 0x33, target: 0x41,
  prefixForm: 0, utf8: false,
});
cases.push({
  label: "utf8-payload", fillByte: 143000, copySrcByte: 163000, copyDstByte: 164000,
  copyMode: "after-far", prefixByte: 183000, start: 0, end: 48, value: 0x80, target: 0x41,
  prefixForm: 0, utf8: true,
});

function simulateCase(spec, seed) {
  if (spec.utf8) {
    const utf8 = [0x41, 0x00, 0xc3, 0xa9, 0xe2, 0x82, 0xac, 0xf0, 0x9f, 0x98, 0x80, 0x7f];
    for (const base of [spec.fillByte, spec.copySrcByte, spec.prefixByte]) {
      for (let index = 0; index < 128; index += 1) {
        seed[base + index] = utf8[index % utf8.length];
      }
    }
  }
  const expected = seed.slice();
  const fillStart = spec.start;
  for (let index = fillStart; index < spec.end; index += 1) {
    expected[spec.fillByte + index] = spec.value & 0xff;
  }
  const fillReturn = spec.start >= spec.end ? spec.start : spec.end;
  for (let index = spec.start; index < spec.end; index += 1) {
    expected[spec.copyDstByte + index] = expected[spec.copySrcByte + index];
  }
  const copyReturn = spec.start >= spec.end ? spec.start : spec.end;
  let prefixIndex = spec.start;
  while (prefixIndex < spec.end) {
    const octet = expected[spec.prefixByte + prefixIndex] & 0xff;
    if (octet !== spec.target) break;
    prefixIndex += 1;
  }
  return { expected, fillReturn, copyReturn, prefixReturn: prefixIndex };
}

function sourceOf(spec, fillReturn, copyReturn, prefixReturn) {
  const fillBase = spec.fillByte * 8;
  const copySrcBase = spec.copySrcByte * 8;
  const copyDstBase = spec.copyDstByte * 8;
  const prefixBase = spec.prefixByte * 8;
  const prefixLoop = spec.prefixForm === 0
    ? `  while (i < ${lit(spec.end)}) {\n    if (memory::loadOctet(${lit(prefixBase)} + i * 8L) != ${lit(spec.target)}) break;\n    i = i + 1L;\n  }`
    : `  while (i < ${lit(spec.end)} && memory::loadOctet(${lit(prefixBase)} + i * 8L) == ${lit(spec.target)}) {\n    i = i + 1L;\n  }`;
  return `#VERSION 2
import memory;

export deRfun fill(long value): long {
  long i = ${lit(spec.start)};
  while (i < ${lit(spec.end)}) {
    memory::storeOctet(value, ${lit(fillBase)} + i * 8L);
    i = i + 1L;
  }
  return i;
}

export deRfun copy(): long {
  long i = ${lit(spec.start)};
  while (i < ${lit(spec.end)}) {
    memory::storeOctet(memory::loadOctet(${lit(copySrcBase)} + i * 8L), ${lit(copyDstBase)} + i * 8L);
    i = i + 1L;
  }
  return i;
}

export deRfun prefix(): long {
  long i = ${lit(spec.start)};
${prefixLoop}
  return i;
}

deRfun main(): int {
  long a = fill(${lit(spec.value)});
  if (a != ${lit(fillReturn)}) return 1;
  long b = copy();
  if (b != ${lit(copyReturn)}) return 2;
  long c = prefix();
  if (c != ${lit(prefixReturn)}) return 3;
  return 0;
}
`;
}

const stats = {
  cases: 0,
  scalarInstructions: 0,
  optimizedInstructions: 0,
  scalarBlockOps: 0,
  optimizedBlockOps: 0,
  repeat: 0,
  move: 0,
  span: 0,
  scalarPeakFrameBytes: 0,
  optimizedPeakFrameBytes: 0,
  scalarTotalFrameBytes: 0,
  optimizedTotalFrameBytes: 0,
};

function seedForCase(index) {
  const seed = new Uint8Array(MODEL_SIZE);
  for (let offset = DATA_START; offset < MODEL_SIZE; offset += 1) {
    seed[offset] = (offset * 73 + index * 31 + ((offset >> 7) * 19)) & 0xff;
  }
  return seed;
}

try {
  let caseIndex = 0;
  for (const spec of cases) {
    const seed = seedForCase(caseIndex);
    const { expected, fillReturn, copyReturn, prefixReturn } = simulateCase(spec, seed);
    const source = sourceOf(spec, fillReturn, copyReturn, prefixReturn);
    const scalarCompiled = compile(`case-${String(caseIndex)}-scalar`, source, true);
    const optimizedCompiled = compile(`case-${String(caseIndex)}-opt`, source, false);
    const scalarMetrics = metrics(scalarCompiled.zap);
    const optimizedMetrics = metrics(optimizedCompiled.zap);
    assert.equal(scalarMetrics.blockOps, 0, `${spec.label}: scalar build has no C1 block ops`);
    assert.equal(optimizedMetrics.frameBytes, scalarMetrics.frameBytes, `${spec.label}: no extra frame/temp storage`);

    const negEnd = spec.end < 0;
    if (negEnd) {
      assert.equal(optimizedCompiled.zap, scalarCompiled.zap, `${spec.label}: negative count not lowered`);
      assert.equal(optimizedMetrics.blockOps, 0, `${spec.label}: negative count emits no block op`);
    } else {
      assert.ok(optimizedMetrics.repeat >= 1, `${spec.label}: fill lowers to repeat`);
      assert.ok(optimizedMetrics.span >= 1, `${spec.label}: prefix scan lowers to span`);
      const badOverlap = spec.copyDstByte > spec.copySrcByte
        && spec.copyDstByte < spec.copySrcByte + spec.end;
      if (badOverlap) {
        assert.equal(optimizedMetrics.move, 0, `${spec.label}: wrong-direction overlap is not lowered`);
      } else {
        assert.ok(optimizedMetrics.move >= 1, `${spec.label}: safe copy lowers to move`);
      }
      assert.ok(optimizedMetrics.blockOps > scalarMetrics.blockOps, `${spec.label}: block ops present`);
    }

    const scalarRax = execute(scalarCompiled.image, seed);
    assert.equal(scalarRax, 0n, `${spec.label}: scalar exit code`);
    compareMemory(expected, `${spec.label} scalar`);
    const optimizedRax = execute(optimizedCompiled.image, seed);
    assert.equal(optimizedRax, 0n, `${spec.label}: optimized exit code`);
    compareMemory(expected, `${spec.label} optimized`);

    stats.cases += 1;
    stats.scalarInstructions += scalarMetrics.instructionCount;
    stats.optimizedInstructions += optimizedMetrics.instructionCount;
    stats.scalarBlockOps += scalarMetrics.blockOps;
    stats.optimizedBlockOps += optimizedMetrics.blockOps;
    stats.repeat += optimizedMetrics.repeat;
    stats.move += optimizedMetrics.move;
    stats.span += optimizedMetrics.span;
    stats.scalarPeakFrameBytes = Math.max(stats.scalarPeakFrameBytes, scalarMetrics.frameBytes);
    stats.optimizedPeakFrameBytes = Math.max(stats.optimizedPeakFrameBytes, optimizedMetrics.frameBytes);
    stats.scalarTotalFrameBytes += scalarMetrics.frameBytes;
    stats.optimizedTotalFrameBytes += optimizedMetrics.frameBytes;
    caseIndex += 1;
  }
  assert.ok(stats.optimizedInstructions <= stats.scalarInstructions,
    `aggregate optimized lines ${String(stats.optimizedInstructions)} <= scalar ${String(stats.scalarInstructions)}`);
  assert.equal(stats.optimizedTotalFrameBytes, stats.scalarTotalFrameBytes, "no extra frame/temp storage across corpus");

  /* Dedicated positive overlap directions: dst < src (safe forward overlap) and dst > src non-overlap. */
  function compileCopyCase(name, srcByte, dstByte, length) {
    const source = `#VERSION 2
import memory;
export deRfun copy(): long {
  long i = 0L;
  while (i < ${lit(length)}) {
    memory::storeOctet(memory::loadOctet(${lit(srcByte * 8)} + i * 8L), ${lit(dstByte * 8)} + i * 8L);
    i = i + 1L;
  }
  return i;
}
deRfun main(): int { return (int)copy() == ${String(length)} ? 0 : 1; }
`;
    const scalar = compile(`${name}-scalar`, source, true);
    const optimized = compile(`${name}-opt`, source, false);
    const expected = new Uint8Array(MODEL_SIZE);
    for (let offset = DATA_START; offset < MODEL_SIZE; offset += 1) expected[offset] = (offset * 29 + 7) & 0xff;
    for (let index = 0; index < length; index += 1) {
      expected[dstByte + index] = expected[srcByte + index];
    }
    assert.equal(metrics(scalar.zap).move, 0, `${name}: scalar has no move`);
    assert.ok(metrics(optimized.zap).move >= 1, `${name}: safe copy lowers to move`);
    const input = new Uint8Array(MODEL_SIZE);
    for (let offset = DATA_START; offset < MODEL_SIZE; offset += 1) input[offset] = (offset * 29 + 7) & 0xff;
    assert.equal(execute(scalar.image, input), 0n);
    compareMemory(expected, `${name} scalar`);
    assert.equal(execute(optimized.image, input), 0n);
    compareMemory(expected, `${name} optimized`);
    return { scalar, optimized };
  }
  compileCopyCase("overlap-before", 210000, 210000 - 16, 24);
  compileCopyCase("overlap-after-far", 210000, 210000 + 24 + 64, 24);

  /* Negative safety locks: volatile/MMIO/dynamic alias/uncontrolled overlap/limit keep scalar shape. */
  function assertNotLowered(name, source, forbidden) {
    const scalar = compile(`${name}-scalar`, source, true);
    const optimized = compile(`${name}-opt`, source, false);
    const scalarMetrics = metrics(scalar.zap);
    const optimizedMetrics = metrics(optimized.zap);
    assert.equal(optimized.zap, scalar.zap, `${name}: optimized output equals scalar (no lowering)`);
    assert.equal(optimizedMetrics.blockOps, 0, `${name}: no block ops`);
    for (const head of forbidden) {
      assert.equal(optimizedMetrics[head], 0, `${name}: ${head} absent`);
    }
    return { scalar, optimized, scalarMetrics, optimizedMetrics };
  }

  const dynamicSource = `#VERSION 2
import memory;
export deRfun dynfill(long addr, long value, long n): long {
  long i = 0L;
  while (i < n) {
    memory::storeOctet(value, addr + i * 8L);
    i = i + 1L;
  }
  return i;
}
deRfun main(): int { return (int)dynfill(2097152L, 65L, 8L) == 8 ? 0 : 1; }
`;
  {
    const { scalar, optimized } = assertNotLowered("dynamic-alias", dynamicSource, ["repeat", "move", "span"]);
    assert.equal(execute(scalar.image, seedForCase(900)), 0n);
    assert.equal(execute(optimized.image, seedForCase(900)), 0n);
  }

  const volatileSource = `#VERSION 2
export deRfun vfill(long n): long {
  volatile long* p = (volatile long*)2097152L;
  long i = 0L;
  while (i < n) {
    *p = i;
    i = i + 1L;
  }
  return i;
}
deRfun main(): int { return (int)vfill(4L); }
`;
  {
    const { scalar, optimized } = assertNotLowered("volatile", volatileSource, ["repeat", "move", "span"]);
    assert.ok(optimized.zap.includes("vst.64"), "volatile store remains vst.64");
    const seed = seedForCase(901);
    const expected = seed.slice();
    const volatileByte = 2097152 / 8;
    for (let index = 0; index < 8; index += 1) expected[volatileByte + index] = index === 0 ? 3 : 0;
    assert.equal(execute(scalar.image, seed), 4n);
    compareMemory(expected, "volatile scalar");
    assert.equal(execute(optimized.image, seed), 4n);
    compareMemory(expected, "volatile optimized");
  }

  const mmioSource = `#VERSION 2
import memory;
export deRfun mmiofill(long value, long n): long {
  long i = 0L;
  while (i < n) {
    memory::storeOctet(value, 68719476736L + i * 8L);
    i = i + 1L;
  }
  return i;
}
deRfun main(): int { return 0; }
`;
  assertNotLowered("mmio-literal", mmioSource, ["repeat", "move", "span"]);

  const unalignedSource = `#VERSION 2
import memory;
export deRfun unaligned(long value, long n): long {
  long i = 0L;
  while (i < n) {
    memory::storeOctet(value, 1048577L + i * 8L);
    i = i + 1L;
  }
  return i;
}
deRfun main(): int { return 0; }
`;
  assertNotLowered("unaligned-literal", unalignedSource, ["repeat", "move", "span"]);

  const wrongOverlapSource = `#VERSION 2
import memory;
export deRfun wrongcopy(): long {
  long i = 0L;
  while (i < 16L) {
    memory::storeOctet(memory::loadOctet(2097152L + i * 8L), 2097152L + 64L + i * 8L);
    i = i + 1L;
  }
  return i;
}
deRfun main(): int { return (int)wrongcopy() == 16 ? 0 : 1; }
`;
  {
    const { scalar, optimized } = assertNotLowered("wrong-overlap", wrongOverlapSource, ["repeat", "move", "span"]);
    const seed = seedForCase(902);
    const expected = seed.slice();
    const srcByte = 2097152 / 8;
    const dstByte = (2097152 + 64) / 8;
    for (let index = 0; index < 16; index += 1) expected[dstByte + index] = expected[srcByte + index];
    assert.equal(execute(scalar.image, seed), 0n);
    compareMemory(expected, "wrong-overlap scalar");
    assert.equal(execute(optimized.image, seed), 0n);
    compareMemory(expected, "wrong-overlap optimized");
  }

  const hugeCountSource = `#VERSION 2
import memory;
export deRfun huge(long value): long {
  long i = 0L;
  while (i < 268435457L) {
    memory::storeOctet(value, 1572864L + i * 8L);
    i = i + 1L;
  }
  return i;
}
deRfun main(): int { return 0; }
`;
  assertNotLowered("over-limit-count", hugeCountSource, ["repeat", "move", "span"]);

  console.log(`block-lowering-corpus: cases=${String(stats.cases)} scalarLines=${String(stats.scalarInstructions)} optimizedLines=${String(stats.optimizedInstructions)} ` +
    `scalarBlockOps=${String(stats.scalarBlockOps)} optimizedBlockOps=${String(stats.optimizedBlockOps)} ` +
    `(repeat=${String(stats.repeat)} move=${String(stats.move)} span=${String(stats.span)}) ` +
    `scalarPeakFrameBytes=${String(stats.scalarPeakFrameBytes)} optimizedPeakFrameBytes=${String(stats.optimizedPeakFrameBytes)}`);
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
