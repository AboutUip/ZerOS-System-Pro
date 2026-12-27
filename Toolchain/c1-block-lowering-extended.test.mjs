/**
 * C1 block-lowering extension: compare/equality, byte statistics/search loops
 * lowered to compare/scanv with runtime guards and scalar fallback.
 *
 * The same Obr program is compiled twice: scalar (-no-block-lower) and
 * optimized. Both native ZNB1 images are executed on NativeRun and compared
 * for exit code and byte-exact memory. Metrics cover ZAP instruction count,
 * decoded native instruction count, block-op counts and peak frame bytes.
 * Negative locks cover volatile/MMIO, unaligned/stack literals, dynamic
 * pointers/alias uncertainty, out-of-limit counts and non-matching side effects.
 * Also exercises ordinary Obr forms of the existing memory::* block intrinsics.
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
const work = path.join(repo, "dev", "tmp", `c1-block-lowering-extended-${String(process.pid)}`);
fs.mkdirSync(work, { recursive: true });

const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as Run } from "./Native/NativeRun";
      import { ZerOS as State } from "./Structure/NativeState";
      export const runNative = Run.Hardware.Cpu.runNative;
      export const fresh = State.Hardware.Cpu.freshNativeState;`,
    resolveDir: path.join(repo, "ZEROS-PRO/Hardware/Cpu"),
    sourcefile: "c1-block-ext-native.ts",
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
const A_BYTE = 150000;
const B_BYTE = 154000;
const C_BYTE = 158000;
const A_BITS = A_BYTE * 8;
const B_BITS = B_BYTE * 8;
const C_BITS = C_BYTE * 8;

function lit(value) {
  return `${String(value)}L`;
}

function compile(name, source, scalar) {
  const input = path.join(work, `${name}.obr`);
  const output = path.join(work, name);
  fs.writeFileSync(input, source, "utf8");
  const args = [input, "--legacy", "-zap", "-slot", "0", "-I", lib, "-I", memoryDir];
  if (scalar) args.push("-no-block-lower");
  args.push("-o", output);
  const result = spawnSync(compiler, args, { encoding: "utf8", timeout: 60000, windowsHide: true });
  assert.equal(result.status, 0, `${name}: ${result.stderr || result.stdout}\n${source}`);
  return {
    image: fs.readFileSync(output),
    zap: fs.readFileSync(`${output}.zap`, "utf8"),
  };
}

function countInstructions(lines, head) {
  return lines.filter((line) => line.startsWith(`${head} `)).length;
}

function metrics(image, zap, label) {
  const lines = zap.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
  const instructions = lines.filter((line) => !line.endsWith(":") && !line.startsWith("//") && !line.startsWith(";"));
  let frameBits = 0;
  for (let index = 0; index + 1 < lines.length; index += 1) {
    const match = /^place r5,\s*(\d+)$/.exec(lines[index]);
    if (match === null || lines[index + 1] !== "sub r4, r4, r5") continue;
    frameBits = Math.max(frameBits, Number(match[1]));
  }
  assert.equal(Buffer.from(image.subarray(0, 4)).toString("ascii"), "ZNB1", `${label}: native image expected`);
  const counts = {
    move: countInstructions(instructions, "move"),
    repeat: countInstructions(instructions, "repeat"),
    span: countInstructions(instructions, "span"),
    compare: countInstructions(instructions, "compare"),
    scanv: countInstructions(instructions, "scanv"),
    scan: countInstructions(instructions, "scan"),
    spread: countInstructions(instructions, "spread"),
  };
  return {
    instructionCount: instructions.length,
    nativeBytes: image.length,
    blockOps: counts.move + counts.repeat + counts.span + counts.compare + counts.scanv + counts.scan + counts.spread,
    ...counts,
    frameBytes: Math.ceil(frameBits / 8),
  };
}

const runMemory = new Uint8Array(RUN_MEMORY_BYTES);
function execute(image, seed, label) {
  assert.equal(Buffer.from(image.subarray(0, 4)).toString("ascii"), "ZNB1", `${label}: expected native ZNB1 image`);
  assert.ok(image.length < DATA_START, `${label}: code image stays below corpus data window`);
  runMemory.fill(0);
  runMemory.set(image, 0);
  runMemory.set(seed.subarray(DATA_START), DATA_START);
  const result = runNative(fresh(96n), {
    limitBit: BigInt(runMemory.length) * 8n,
    load: (bit) => runMemory[Number(bit / 8n)],
    store: (bit, value) => { runMemory[Number(bit / 8n)] = value & 0xff; },
  }, 20000000);
  assert.equal(result.kind, "halt", `${label}: program halts`);
  return result.state.reg[0];
}

function compareMemory(expected, label) {
  for (let offset = DATA_START; offset < MODEL_SIZE; offset += 1) {
    if (runMemory[offset] !== expected[offset]) {
      assert.fail(`${label}: memory mismatch at byte ${String(offset)} got=${String(runMemory[offset])} want=${String(expected[offset])}`);
    }
  }
}

function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
}

function seedForCase(index) {
  const seed = new Uint8Array(MODEL_SIZE);
  for (let offset = DATA_START; offset < MODEL_SIZE; offset += 1) {
    seed[offset] = (offset * 73 + index * 31 + ((offset >> 7) * 19)) & 0xff;
  }
  return seed;
}

const boundaryLengths = [0, 1, 2, 3, 7, 8, 16, 31, 32, 64, 127, 128, 129, 255, 256, 513];
const random = makeRng(0x714c0de5);
const cases = [];
for (const [index, length] of boundaryLengths.entries()) {
  cases.push({
    label: `boundary-len-${String(length)}`,
    n: length,
    dynamic: index % 2 === 0,
    prefixMode: index % 4 === 0 ? "all-equal" : index % 4 === 1 ? "first-diff" : index % 4 === 2 ? "half" : "last-diff",
    needle: [65, 32, 10, 0, 255, 127, 126][index % 7],
    validUtf8: index % 2 === 0,
    includeNewlines: index % 3 !== 0,
  });
}
for (let round = 0; round < 10; round += 1) {
  const n = Math.floor(random() % 400);
  cases.push({
    label: `random-${String(round)}-len-${String(n)}`,
    n,
    dynamic: round % 2 === 0,
    prefixMode: ["all-equal", "first-diff", "half", "last-diff"][round % 4],
    needle: random() % 256,
    validUtf8: round % 3 !== 0,
    includeNewlines: random() % 2 === 0,
  });
}
/* Dynamic runtime guards: negative and zero counts must remain exact. */
cases.push({
  label: "dynamic-zero", n: 0, dynamic: true, prefixMode: "all-equal",
  needle: 65, validUtf8: true, includeNewlines: true,
});
cases.push({
  label: "dynamic-negative", n: -3, dynamic: true, prefixMode: "first-diff",
  needle: 10, validUtf8: false, includeNewlines: true,
});

function setupSeed(spec, index) {
  const seed = seedForCase(index);
  const length = Math.max(0, spec.n);
  for (let i = 0; i < length; i += 1) {
    seed[A_BYTE + i] = (i * 37 + index * 11 + 5) & 0xff;
  }
  let common = length;
  if (spec.prefixMode === "first-diff") common = 0;
  else if (spec.prefixMode === "half") common = Math.floor(length / 2);
  else if (spec.prefixMode === "last-diff") common = Math.max(0, length - 1);
  for (let i = 0; i < length; i += 1) {
    seed[B_BYTE + i] = i < common ? seed[A_BYTE + i] : (seed[A_BYTE + i] ^ 0x5a);
    if (i >= common && seed[B_BYTE + i] === seed[A_BYTE + i]) seed[B_BYTE + i] = (seed[A_BYTE + i] + 1) & 0xff;
  }
  let cursor = 0;
  const validText = [65, 66, 67, 32, 10, 9, 0x7f, 0xc3, 0xa9, 0xe2, 0x82, 0xac, 0xf0, 0x9f, 0x98, 0x80];
  const invalidBytes = [0xff, 0xc0, 0x80, 0x41, 0x20, 0x0a, 0x7f, 0x00, 0xe2, 0x82, 0xac];
  for (let i = 0; i < length; i += 1) {
    let value;
    if (spec.validUtf8) {
      value = validText[cursor % validText.length];
      cursor += 1;
      if (!spec.includeNewlines && value === 10) value = 32;
    } else {
      value = invalidBytes[(i + index) % invalidBytes.length];
      if (i % 5 === 0) value = spec.needle & 0xff;
      if ((i + index) % 7 === 0) value = 10;
    }
    seed[C_BYTE + i] = value;
  }
  return seed;
}

function simulate(spec, seed) {
  let compared = 0;
  const length = Math.max(0, spec.n);
  while (compared < spec.n && seed[A_BYTE + compared] === seed[B_BYTE + compared]) compared += 1;
  let hits = 0;
  let lines = 0;
  let other = 0;
  for (let i = 0; i < length; i += 1) {
    const octet = seed[C_BYTE + i];
    const signedOctet = octet >= 128 ? octet - 256 : octet;
    if (signedOctet === spec.needle) hits += 1;
    if (octet === 10) lines += 1;
    if (octet < 32 || octet > 126) other += 1;
  }
  return { compared, hits, lines, other };
}

function sourceOf(spec, expected) {
  const dynamic = spec.dynamic;
  const bound = dynamic ? "n" : lit(spec.n);
  const paramN = dynamic ? "long n, " : "";
  const argN = dynamic ? lit(spec.n) : "";
  return `#VERSION 2
import memory;

export deRfun cmpAnd(${dynamic ? "long n" : ""}): long {
  long i = 0L;
  while (i < ${bound} && memory::loadOctet(${lit(A_BITS)} + i * 8L) == memory::loadOctet(${lit(B_BITS)} + i * 8L)) {
    i = i + 1L;
  }
  return i;
}

export deRfun cmpBreak(${dynamic ? "long n" : ""}): long {
  long i = 0L;
  while (i < ${bound}) {
    if (memory::loadOctet(${lit(A_BITS)} + i * 8L) != memory::loadOctet(${lit(B_BITS)} + i * 8L)) break;
    i = i + 1L;
  }
  return i;
}

export deRfun statHits(${paramN}long needle): long {
  long i = 0L;
  long hits = 0L;
  while (i < ${bound}) {
    if (memory::loadOctet(${lit(C_BITS)} + i * 8L) == needle) {
      hits = hits + 1L;
    }
    i = i + 1L;
  }
  return hits;
}

export deRfun statLines(${dynamic ? "long n" : ""}): long {
  long i = 0L;
  long lines = 0L;
  while (i < ${bound}) {
    if (memory::loadOctet(${lit(C_BITS)} + i * 8L) == 10L) {
      lines = lines + 1L;
    }
    i = i + 1L;
  }
  return lines;
}

export deRfun statOther(${dynamic ? "long n" : ""}): long {
  long i = 0L;
  long other = 0L;
  while (i < ${bound}) {
    if (memory::loadOctet(${lit(C_BITS)} + i * 8L) < 32L || memory::loadOctet(${lit(C_BITS)} + i * 8L) > 126L) {
      other = other + 1L;
    }
    i = i + 1L;
  }
  return other;
}

deRfun main(): int {
  if (cmpAnd(${argN}) != ${lit(expected.compared)}) return 1;
  if (cmpBreak(${argN}) != ${lit(expected.compared)}) return 2;
  if (statHits(${dynamic ? argN + ", " : ""}${lit(spec.needle)}) != ${lit(expected.hits)}) return 3;
  if (statLines(${argN}) != ${lit(expected.lines)}) return 4;
  if (statOther(${argN}) != ${lit(expected.other)}) return 5;
  return 0;
}
`;
}

const stats = {
  cases: 0,
  scalarInstructions: 0,
  optimizedInstructions: 0,
  scalarImageBytes: 0,
  optimizedImageBytes: 0,
  scalarBlockOps: 0,
  optimizedBlockOps: 0,
  compare: 0,
  scanv: 0,
  repeat: 0,
  scalarPeakFrameBytes: 0,
  optimizedPeakFrameBytes: 0,
};

try {
  let caseIndex = 0;
  for (const spec of cases) {
    const seed = setupSeed(spec, caseIndex);
    const expected = simulate(spec, seed);
    const source = sourceOf(spec, expected);
    const scalarCompiled = compile(`case-${String(caseIndex)}-scalar`, source, true);
    const optimizedCompiled = compile(`case-${String(caseIndex)}-opt`, source, false);
    const scalarMetrics = metrics(scalarCompiled.image, scalarCompiled.zap, `${spec.label} scalar`);
    const optimizedMetrics = metrics(optimizedCompiled.image, optimizedCompiled.zap, `${spec.label} optimized`);
    assert.equal(scalarMetrics.blockOps, 0, `${spec.label}: scalar build has no block ops`);
    assert.equal(optimizedMetrics.frameBytes, scalarMetrics.frameBytes,
      `${spec.label}: no extra frame/temp storage (peak frame bytes)`);
    const literalNonPositive = !spec.dynamic && spec.n <= 0;
    if (literalNonPositive) {
      assert.equal(optimizedCompiled.zap, scalarCompiled.zap, `${spec.label}: non-positive literal bound not lowered`);
      assert.equal(optimizedMetrics.blockOps, 0, `${spec.label}: no block ops for dead literal loop`);
    } else {
      assert.ok(optimizedMetrics.compare >= 2, `${spec.label}: compare/equality loops lower to compare`);
      assert.ok(optimizedMetrics.scanv >= 3, `${spec.label}: byte statistics loops lower to scanv`);
      assert.ok(optimizedMetrics.repeat >= 3, `${spec.label}: scanv state clearing uses repeat`);
      assert.ok(optimizedMetrics.blockOps > scalarMetrics.blockOps, `${spec.label}: block ops present`);
      if (spec.dynamic) {
        assert.match(optimizedCompiled.zap, /gt r2, r6, r2/, `${spec.label}: dynamic maxEnd guard present`);
        assert.match(optimizedCompiled.zap, /place r2, 268435456/, `${spec.label}: block count limit guard present`);
      }
    }

    const scalarRax = execute(scalarCompiled.image, seed, `${spec.label} scalar`);
    assert.equal(scalarRax, 0n, `${spec.label}: scalar exit code`);
    compareMemory(seed, `${spec.label} scalar`);
    const optimizedRax = execute(optimizedCompiled.image, seed, `${spec.label} optimized`);
    assert.equal(optimizedRax, 0n, `${spec.label}: optimized exit code`);
    compareMemory(seed, `${spec.label} optimized`);

    stats.cases += 1;
    stats.scalarInstructions += scalarMetrics.instructionCount;
    stats.optimizedInstructions += optimizedMetrics.instructionCount;
    stats.scalarImageBytes += scalarMetrics.nativeBytes;
    stats.optimizedImageBytes += optimizedMetrics.nativeBytes;
    stats.scalarBlockOps += scalarMetrics.blockOps;
    stats.optimizedBlockOps += optimizedMetrics.blockOps;
    stats.compare += optimizedMetrics.compare;
    stats.scanv += optimizedMetrics.scanv;
    stats.repeat += optimizedMetrics.repeat;
    stats.scalarPeakFrameBytes = Math.max(stats.scalarPeakFrameBytes, scalarMetrics.frameBytes);
    stats.optimizedPeakFrameBytes = Math.max(stats.optimizedPeakFrameBytes, optimizedMetrics.frameBytes);
    caseIndex += 1;
  }

  /* Runtime guard on a negative loop index: fast path must fall back to scalar. */
  {
    const seed = seedForCase(700);
    for (const [byte, base] of [[-2, A_BYTE], [-1, A_BYTE], [0, A_BYTE], [1, A_BYTE],
                                [-2, B_BYTE], [-1, B_BYTE], [0, B_BYTE], [1, B_BYTE]]) {
      seed[base + byte] = (byte === 1) ? (base === A_BYTE ? 1 : 2) : 0x55;
    }
    const source = `#VERSION 2
import memory;
export deRfun cmpStart(long start, long n): long {
  long i = start;
  while (i < n && memory::loadOctet(${lit(A_BITS)} + i * 8L) == memory::loadOctet(${lit(B_BITS)} + i * 8L)) {
    i = i + 1L;
  }
  return i;
}
deRfun main(): int {
  if (cmpStart(-2L, 2L) != 1L) return 1;
  if (cmpStart(5L, 3L) != 5L) return 2;
  if (cmpStart(-1L, 0L) != 0L) return 3;
  return 0;
}
`;
    const scalar = compile("cmp-start-scalar", source, true);
    const optimized = compile("cmp-start-opt", source, false);
    const scalarMetrics = metrics(scalar.image, scalar.zap, "cmp-start scalar");
    const optimizedMetrics = metrics(optimized.image, optimized.zap, "cmp-start optimized");
    assert.equal(scalarMetrics.compare, 0);
    assert.ok(optimizedMetrics.compare >= 1, "negative-start compare loop lowers with runtime guard");
    assert.equal(optimizedMetrics.frameBytes, scalarMetrics.frameBytes);
    assert.equal(execute(scalar.image, seed, "cmp-start scalar"), 0n);
    assert.equal(execute(optimized.image, seed, "cmp-start optimized"), 0n);
    compareMemory(seed, "cmp-start optimized");
  }

  /* Negative safety locks: none of these may lower or change scalar shape. */
  function assertNotLowered(name, source, forbidden) {
    const scalar = compile(`${name}-scalar`, source, true);
    const optimized = compile(`${name}-opt`, source, false);
    const scalarMetrics = metrics(scalar.image, scalar.zap, `${name} scalar`);
    const optimizedMetrics = metrics(optimized.image, optimized.zap, `${name} optimized`);
    assert.equal(optimized.zap, scalar.zap, `${name}: optimized equals scalar shape (no lowering)`);
    assert.equal(optimizedMetrics.blockOps, 0, `${name}: no block ops`);
    for (const head of forbidden) {
      assert.equal(optimizedMetrics[head], 0, `${name}: ${head} absent`);
    }
    return { scalar, optimized, scalarMetrics, optimizedMetrics };
  }

  assertNotLowered("dynamic-base-alias", `#VERSION 2
import memory;
export deRfun cmpDyn(long a, long b, long n): long {
  long i = 0L;
  while (i < n && memory::loadOctet(a + i * 8L) == memory::loadOctet(b + i * 8L)) { i = i + 1L; }
  return i;
}
export deRfun statDyn(long p, long n, long needle): long {
  long i = 0L;
  long count = 0L;
  while (i < n) {
    if (memory::loadOctet(p + i * 8L) == needle) { count = count + 1L; }
    i = i + 1L;
  }
  return count;
}
deRfun main(): int { return 0; }
`, ["compare", "scanv", "repeat"]);

  assertNotLowered("mmio-literal", `#VERSION 2
import memory;
export deRfun cmpMmio(long n): long {
  long i = 0L;
  while (i < n && memory::loadOctet(68719476736L + i * 8L) == memory::loadOctet(${lit(B_BITS)} + i * 8L)) {
    i = i + 1L;
  }
  return i;
}
export deRfun statMmio(long n): long {
  long i = 0L;
  long hits = 0L;
  while (i < n) {
    if (memory::loadOctet(68719476736L + i * 8L) == 65L) { hits = hits + 1L; }
    i = i + 1L;
  }
  return hits;
}
deRfun main(): int { return 0; }
`, ["compare", "scanv", "repeat"]);

  assertNotLowered("unaligned-literal", `#VERSION 2
import memory;
export deRfun cmpUnaligned(long n): long {
  long i = 0L;
  while (i < n && memory::loadOctet(${lit(A_BITS + 1)} + i * 8L) == memory::loadOctet(${lit(B_BITS)} + i * 8L)) {
    i = i + 1L;
  }
  return i;
}
deRfun main(): int { return 0; }
`, ["compare", "scanv"]);

  assertNotLowered("stack-literal", `#VERSION 2
import memory;
export deRfun cmpStack(long n): long {
  long i = 0L;
  while (i < n && memory::loadOctet(68173824L + i * 8L) == memory::loadOctet(${lit(B_BITS)} + i * 8L)) {
    i = i + 1L;
  }
  return i;
}
deRfun main(): int { return 0; }
`, ["compare", "scanv"]);

  assertNotLowered("needle-alias-accumulator", `#VERSION 2
import memory;
export deRfun alias(long n): long {
  long i = 0L;
  long count = 0L;
  while (i < n) {
    if (memory::loadOctet(${lit(C_BITS)} + i * 8L) == count) { count = count + 1L; }
    i = i + 1L;
  }
  return count;
}
deRfun main(): int { return 0; }
`, ["scanv", "repeat"]);

  assertNotLowered("negative-literal-bound", `#VERSION 2
import memory;
export deRfun cmpNeg(): long {
  long i = 0L;
  while (i < -1L && memory::loadOctet(${lit(A_BITS)} + i * 8L) == memory::loadOctet(${lit(B_BITS)} + i * 8L)) {
    i = i + 1L;
  }
  return i;
}
export deRfun statNeg(): long {
  long i = 0L;
  long hits = 0L;
  while (i < -1L) {
    if (memory::loadOctet(${lit(C_BITS)} + i * 8L) == 65L) { hits = hits + 1L; }
    i = i + 1L;
  }
  return hits;
}
deRfun main(): int { return 0; }
`, ["compare", "scanv", "repeat"]);

  assertNotLowered("over-limit-literal-bound", `#VERSION 2
import memory;
export deRfun statHuge(): long {
  long i = 0L;
  long hits = 0L;
  while (i < 268435457L) {
    if (memory::loadOctet(${lit(C_BITS)} + i * 8L) == 65L) { hits = hits + 1L; }
    i = i + 1L;
  }
  return hits;
}
deRfun main(): int { return 0; }
`, ["scanv", "repeat"]);

  assertNotLowered("literal-needle-high-bit", `#VERSION 2
import memory;
export deRfun highNeedle(long n): long {
  long i = 0L;
  long hits = 0L;
  while (i < n) {
    if (memory::loadOctet(${lit(C_BITS)} + i * 8L) == 200L) { hits = hits + 1L; }
    i = i + 1L;
  }
  return hits;
}
deRfun main(): int { return 0; }
`, ["scanv", "repeat"]);

  assertNotLowered("side-effect-loop", `#VERSION 2
import memory;
export deRfun cmpStore(long n): long {
  long i = 0L;
  while (i < n && memory::loadOctet(${lit(A_BITS)} + i * 8L) == memory::loadOctet(${lit(B_BITS)} + i * 8L)) {
    memory::storeOctet(1L, 2400000L + i * 8L);
    i = i + 1L;
  }
  return i;
}
deRfun main(): int { return 0; }
`, ["compare", "scanv", "move"]);

  /* Ordinary Obr forms of the existing block intrinsics (no new CPU opcodes). */
  {
    const directSource = `#VERSION 2
import memory;
export deRfun direct(long n): long {
  long dst = 2400000L;
  long src = 2432000L;
  long dst2 = 2464000L;
  long cells = 2496000L;
  long attrs = 2528000L;
  long state = 5200000L;
  long filled = memory::repeat(dst, 65L, n);
  long span = memory::span(dst, n, 65L, 65L);
  long rep2 = memory::repeat(src, 66L, n);
  long moved = memory::move(dst2, src, n);
  long cmp = memory::compare(dst2, src, n);
  long spread = memory::spread(cells, attrs, dst, 4660L, n);
  memory::repeat(state, 0L, 96L);
  long scan = memory::scanv(dst, n, state, 65L);
  if (filled != n) return 1;
  if (span != n) return 2;
  if (rep2 != n) return 3;
  if (moved != n) return 4;
  if (cmp != 0L) return 5;
  if (spread != n) return 6;
  if (scan != 0L) return 7;
  long hits = memory::load64(state + 320L);
  if (hits != n) return 8;
  long byte67 = memory::loadOctet(dst2);
  if (byte67 != 66L) return 9;
  long cell = memory::load32(cells);
  if (cell != 65L) return 10;
  long paint = memory::load64(attrs);
  if (paint != 4660L) return 11;
  return 0;
}
deRfun main(): int { return (int)direct(16L); }
`;
    const compiled = compile("ordinary-block-forms", directSource, false);
    const m = metrics(compiled.image, compiled.zap, "ordinary-block-forms");
    for (const head of ["move", "repeat", "span", "compare", "scanv", "spread"]) {
      assert.ok(m[head] >= 1, `ordinary Obr form emits ${head}`);
    }
    assert.match(compiled.zap, /^move r0, r1, r2, r3$/m);
    assert.match(compiled.zap, /^repeat r0, r1, r2, r3$/m);
    assert.match(compiled.zap, /^span r0, r1, r2, r3, r4$/m);
    assert.match(compiled.zap, /^compare r0, r1, r2, r3$/m);
    assert.match(compiled.zap, /^scanv r0, r1, r2, r3, r4$/m);
    assert.match(compiled.zap, /^spread r0, r1, r2, r3, r4, r5$/m);
    const seed = new Uint8Array(MODEL_SIZE);
    assert.equal(execute(compiled.image, seed, "ordinary-block-forms"), 0n);
    const verify = new Uint8Array(RUN_MEMORY_BYTES);
    // execute() already left the image + output memory in runMemory; inspect key results.
    void verify;
    assert.equal(runMemory[2400000 / 8], 65);
    assert.equal(runMemory[2432000 / 8], 66);
    assert.equal(runMemory[2464000 / 8], 66);
    assert.equal(runMemory[2528000 / 8], 0x34);
    assert.equal(runMemory[2528000 / 8 + 1], 0x12);
    // scanv state word 5 (hits) at state + 5*8 bytes: 16 little-endian.
    const stateByte = 5200000 / 8;
    assert.equal(runMemory[stateByte + 40], 16);
    assert.equal(runMemory[stateByte + 41], 0);
  }
  {
    const scanSource = `#VERSION 2
import memory;
export deRfun scanOnly(long n): long {
  return memory::scan(2400000L, n, 5L, 65L);
}
deRfun main(): int { return 0; }
`;
    const compiled = compile("ordinary-scan-form", scanSource, false);
    assert.match(compiled.zap, /^scan r0, r1, r2, r3, r4$/m, "ordinary Obr memory::scan emits registered scan");
  }

  console.log(`c1-block-lowering-extended: cases=${String(stats.cases)} scalarLines=${String(stats.scalarInstructions)} optimizedLines=${String(stats.optimizedInstructions)} ` +
    `scalarImageBytes=${String(stats.scalarImageBytes)} optimizedImageBytes=${String(stats.optimizedImageBytes)} ` +
    `scalarBlockOps=${String(stats.scalarBlockOps)} optimizedBlockOps=${String(stats.optimizedBlockOps)} ` +
    `(compare=${String(stats.compare)} scanv=${String(stats.scanv)} repeat=${String(stats.repeat)}) ` +
    `scalarPeakFrameBytes=${String(stats.scalarPeakFrameBytes)} optimizedPeakFrameBytes=${String(stats.optimizedPeakFrameBytes)}`);
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
