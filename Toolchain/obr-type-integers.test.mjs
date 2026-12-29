/**
 * Obr unsigned integer family (ushort/uint/ulong + usize/isize aliases).
 *
 * Covers:
 * - lexer literal suffixes U/UL/LU/ULL and full-range ulong constants (> 2^63-1);
 * - wrapping arithmetic, unsigned comparisons/division/remainder/right shift,
 *   bitwise ops, casts (truncate/zero-extend), explicit signed/unsigned boundary;
 * - const folding, enum underlying unsigned types, switch cases, struct/packed/
 *   union fields, arrays/lists/sets/maps/for-in, span strides, sizeof/alignof/
 *   offsetof, sizeof layout bits;
 * - ZCP3 pointer arithmetic strides and memory::alloc long casts;
 * - legacy positive coverage for ushort/uint/ulong arithmetic and comparisons,
 *   plus explicit located legacy rejection for 64-bit unsigned / and % and
 *   right shifts (old ZAP has signed-only compare/shift and udiv requires < 2^63);
 * - located diagnostics for mixed signed/unsigned, implicit narrowing, literal
 *   and const/enum boundary errors, and preserved byte isolation;
 * - determinism and debug sidecar.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const suffix = process.platform === "win32" ? ".exe" : "";
const compiler = process.env.OBRC ?? path.join(repo, "Compiler/ObrCompiler", `obrc${suffix}`);
const linker = path.join(path.dirname(compiler), `obrld${suffix}`);
const archiver = path.join(path.dirname(compiler), `obrar${suffix}`);
const libInclude = process.env.OBRC
  ? path.join(path.dirname(compiler), "lib")
  : path.join(repo, "Compiler/ObrCompiler/lib");
const memoryInclude = path.join(repo, "ZerOS-PRO/Hardware/Memory");
const boardInclude = path.join(repo, "ZerOS-PRO/Hardware/Motherboard");
for (const [label, tool] of [["obrc", compiler], ["obrld", linker], ["obrar", archiver]]) {
  assert.ok(fs.existsSync(tool), `${label} is missing at ${tool}; build ObrCompiler first`);
}
fs.mkdirSync(path.join(repo, "dev", "tmp"), { recursive: true });
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "obr-type-integers-"));

const { outputFiles } = await build({
  stdin: {
    contents: `
      import { ZerOS as Run } from "./Native/NativeRun";
      import { ZerOS as State } from "./Structure/NativeState";
      import { ZerOS as Zbin } from "./Native/ZbinRuntime";
      export const runNative = Run.Hardware.Cpu.runNative;
      export const freshNativeState = State.Hardware.Cpu.freshNativeState;
      export const ZbinRuntime = Zbin.Hardware.Cpu.ZbinRuntime;
    `,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "obr-type-integers-runtime.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const { runNative, freshNativeState, ZbinRuntime } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);

function write(relative, text) {
  const file = path.join(work, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
  return relative;
}

function compile(source, extra, name, expectedStatus = 0, outputName = `${name}.out`) {
  const sourcePath = path.join(work, source);
  const output = path.join(work, outputName);
  const args = [sourcePath, ...extra, "-I", libInclude, "-I", memoryInclude, "-I", boardInclude, "-o", output];
  const result = spawnSync(compiler, args, {
    cwd: work,
    encoding: "utf8",
    windowsHide: true,
    timeout: 120000,
  });
  assert.equal(
    result.status,
    expectedStatus,
    `${name}: status ${result.status}\n${result.stdout}\n${result.stderr}`,
  );
  if (expectedStatus !== 0) assert.equal(fs.existsSync(output), false, `${name}: failed compile writes no output`);
  return { output, result, args };
}

function executeZcp3(file) {
  const bytes = fs.readFileSync(file);
  assert.equal(bytes.subarray(0, 4).toString("ascii"), "ZBIN", `${path.basename(file)} is ZBIN`);
  const runtime = new ZbinRuntime();
  const installed = runtime.loadExecutable(bytes, { sourceFile: path.basename(file) });
  let result;
  for (let slice = 0; slice < 128; slice += 1) {
    result = installed.core.runSlice(2_000_000);
    if (result.kind !== "yield") break;
  }
  assert.ok(result, `${path.basename(file)} produced a run result`);
  assert.equal(result.kind, "halt", `${path.basename(file)} did not halt: ${JSON.stringify(result.fault)}`);
  return installed.core.getRegister(0);
}

function executeLegacy(file) {
  const image = fs.readFileSync(file);
  assert.equal(image.subarray(0, 4).toString("ascii"), "ZNB1", `${path.basename(file)} is ZNB1`);
  const memory = new Uint8Array(32 * 1024 * 1024);
  memory.set(image);
  const result = runNative(
    freshNativeState(96n),
    {
      limitBit: BigInt(memory.length) * 8n,
      load: (bit) => memory[Number(bit / 8n)],
      store: (bit, value) => {
        memory[Number(bit / 8n)] = value & 0xff;
      },
    },
    20_000_000,
  );
  assert.equal(result.kind, "halt", `${path.basename(file)} legacy did not halt`);
  return result.state.reg[0];
}

function compileBothAndRun(name, source) {
  write(`${name}.obr`, source);
  const z = compile(`${name}.obr`, ["-zbin"], `${name}-z`, 0, `${name}.zbin`);
  assert.equal(executeZcp3(z.output), 0n, `${name}: ZCP3 r0 must be 0`);
  const l = compile(`${name}.obr`, ["--legacy"], `${name}-l`, 0, `${name}.bin`);
  assert.equal(executeLegacy(l.output), 0n, `${name}: legacy r0 must be 0`);
  return { z, l };
}

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compileNegative(name, source, pattern, flags = ["-zbin"]) {
  write(`${name}.obr`, source);
  const compiled = compile(`${name}.obr`, flags, name, 1, `${name}.bad`);
  const text = `${compiled.result.stdout}\n${compiled.result.stderr}`;
  assert.match(text, pattern, `${name}: expected diagnostic ${pattern}`);
  assert.match(
    text,
    new RegExp(`${escapeRegex(name)}\\.obr:(?: line )?\\d+:`),
    `${name}: diagnostic must carry file:line`,
  );
  return text;
}

const commonSource = `#VERSION 2
using U16 = ushort;
using U32 = uint;
using U64 = ulong;
using Size = usize;
using Diff = isize;
const uint FOLD_WRAP = 4294967295U + 2U;
const ulong FOLD_DIV = 18446744073709551615UL / 3UL;
const boolean FOLD_CMP = 18446744073709551615UL > 1UL;
const ushort FOLD_CAST = (ushort)70000;
enum Small : ushort { A = 1, B = 65535 }
enum Big : ulong { Zero = 0UL, Max = 18446744073709551615UL }
struct Cfg { uint a; ulong b; ushort c; }
const Cfg CFG = Cfg { a = 4000000000U, b = 18446744073709551615UL, c = 65535 };
@Packed struct Pk { ushort a; uint b; ulong c; byte d; }
union U { uint w; ushort h; byte b; }
class Box[T] { T v; deRfun Box(T x): void { v = x; } deRfun get(): T { return v; } }
interface Getter { deRfun get(): uint; }
class UBox implements Getter { uint v; deRfun UBox(uint x): void { v = x; } deRfun get(): uint { return v; } }
deRfun addu(uint a, uint b): uint { return a + b; }
deRfun useAlias(U32 x): U32 { return x; }
deRfun widen(ushort x): ulong { return x; }
deRfun main(): int {
  U16 s = 65535;
  U32 a = 0xFFFFFFFFU;
  U64 u = 18446744073709551615UL;
  Size pz = 123UL;
  Diff dz = -5L;
  if (pz != 123UL || dz != -5L) return 1;
  if (a + 1U != 0U) return 2;
  if (addu(4294967295U, 2U) != 1U) return 3;
  if (u + 1UL != 0UL) return 4;
  if (u - 1UL != 18446744073709551614UL) return 5;
  if (s + 1 != 0) return 6;
  if (s - 1 != 65534) return 7;
  if (widen(s) != 65535UL) return 8;
  U32 w32 = s;
  U64 w64 = a;
  if (w32 != 65535U || w64 != 4294967295UL) return 9;
  if (s != 65535U || !(s <= 65535U)) return 10;
  if (!(0U < 1U) || !(u > 1UL) || !(u >= u) || !(1U <= a)) return 11;
  if (a == 4294967295U ? false : true) return 12;
  if (u != 18446744073709551615UL) return 13;
  if ((a / 3U) != 1431655765U || (a % 7U) != 3U) return 16;
  if ((a >> 1U) != 2147483647U) return 18;
  if ((s >> 1) != 32767) return 19;
  if ((1UL << 63UL) != 9223372036854775808UL) return 20;
  if ((1U << 31U) != 2147483648U) return 21;
  if ((~0UL) != u) return 22;
  if ((~0U) != a) return 23;
  if (-a != 1U) return 24;
  if ((0xF0U & 0x3CU) != 0x30U || (0xF0U | 0x0CU) != 0xFCU || (0xFFU ^ 0x0FU) != 0xF0U) return 25;
  if ((ulong)(-1L) != u) return 26;
  if ((uint)-1L != 4294967295U) return 27;
  if ((ushort)-1L != 65535) return 28;
  if ((int)4294967295U != -1) return 29;
  if ((long)u != -1L) return 30;
  if ((uint)u != 4294967295U || (ushort)u != 65535) return 31;
  if ((ulong)0xFFFFFFFFU != 4294967295UL) return 32;
  if ((ushort)70000 != FOLD_CAST || FOLD_CAST != 4464) return 33;
  s++;
  if (s != 0) return 34;
  a -= 2U;
  if (a != 4294967293U) return 35;
  uint dd = 7U;
  dd /= 2U;
  dd %= 2U;
  if (dd != 1U) return 36;
  ulong ul = 1UL;
  ul *= 0UL;
  if (ul != 0UL) return 37;
  if (FOLD_WRAP != 1U || FOLD_DIV * 3UL != u || !FOLD_CMP) return 38;
  if (CFG.a != 4000000000U || CFG.b != u || CFG.c != 65535) return 39;
  U32 litU = 123U;
  U64 litLU = 123LU;
  U64 litULL = 123ULL;
  if (litU != 123U || litLU != 123UL || litULL != 123UL) return 40;
  ulong autoBig = 18446744073709551615;
  ulong autoHigh = 9223372036854775808;
  if (autoBig != u || autoHigh != 9223372036854775808UL) return 41;
  const uint localConstU = 4000000000U;
  const long localConstL = 6L;
  if (localConstU != CFG.a || localConstL != 6L) return 42;
  if (sizeof(ushort) != 64L || sizeof(uint) != 64L || sizeof(ulong) != 64L || sizeof(usize) != 64L) return 43;
  if (alignof(ushort) != 16L || alignof(uint) != 32L || alignof(ulong) != 64L
    || alignof(usize) != 64L || alignof(isize) != 64L) return 44;
  if (sizeof(Pk) != 120L || alignof(Pk) != 8L) return 45;
  if (offsetof(Pk, b) != 16L || offsetof(Pk, c) != 48L || offsetof(Pk, d) != 112L) return 46;
  Pk pk;
  pk.a = 65535; pk.b = 4000000000U; pk.c = u; pk.d = (byte)255;
  if (pk.a != 65535 || pk.b != 4000000000U || pk.c != u || (long)pk.d != 255L) return 47;
  U un;
  un.w = 0xFFFFFFFFU;
  if (un.h != 65535 || (long)un.b != 255L) return 48;
  un.h = 1;
  if (un.w != 4294901761U) return 49;
  Big bg = Big::Max;
  Small sm = Small::B;
  if (bg != u || (uint)sm != 65535U) return 50;
  switch (bg) { case Big::Max: break; default: return 51; }
  switch (a) { case 4294967293U: break; default: return 52; }
  array[uint] arr = new array[uint](3);
  arr[0] = 1U; arr[1] = 4294967295U; arr[2] = 3U;
  uint sum = 0U;
  for (uint q in arr) sum += q;
  if (sum != 3U) return 53;
  list[ulong] li = new list[ulong]();
  li.push(u);
  if (li.pop() != u) return 54;
  map[uint, ulong] mp = new map[uint, ulong]();
  mp.put(4294967295U, u);
  if (mp.get(4294967295U) != u) return 55;
  set[ushort] st = new set[ushort]();
  st.add(65535);
  if (!st.has(65535)) return 56;
  ulong acc = 0UL;
  for (ulong i = 0UL; i < 4UL; i++) acc += i;
  if (acc != 6UL) return 57;
  long storage = 0L;
  span[ushort] s16 = span[ushort]((long)&storage, 2L);
  s16[0] = 65535; s16[1] = 1234;
  if (s16[0] != 65535 || s16[1] != 1234) return 58;
  span[uint] s32 = span[uint]((long)&storage, 1L);
  s32[0] = 4294967295U;
  if (s32[0] != 4294967295U) return 59;
  span[ulong] s64 = span[ulong]((long)&storage, 1L);
  s64[0] = u;
  if (s64[0] != u) return 60;
  Box[uint] bx = new Box[uint](4294967295U);
  if (bx.get() != 4294967295U) return 61;
  Getter g = new UBox(123U);
  if (g.get() != 123U) return 62;
  if (useAlias(55U) != 55U) return 63;
  return 0;
}
`;

const zcp3OnlySource = `#VERSION 2
import memory;
deRfun main(): int {
  ulong u = 18446744073709551615UL;
  ulong half = u >> 1UL;
  if (half != 9223372036854775807UL) return 1;
  if ((u >> 31UL) != 8589934591UL) return 2;
  if ((u >> 63UL) != 1UL) return 18;
  if ((u / 7UL) != 2635249153387078802UL) return 3;
  if ((u % 7UL) != 1UL) return 4;
  if (!(u > 9223372036854775808UL) || !(9223372036854775808UL < u)) return 5;
  switch (u) { case 18446744073709551615UL: break; default: return 6; }
  uint n = 64U;
  byte* mem = memory::alloc((long)n);
  if (mem == null) return 7;
  uint* up = (uint*)mem;
  if ((long)(up + 1U) - (long)up != 4L) return 8;
  ushort* sp = (ushort*)mem;
  if ((long)(sp + 1U) - (long)sp != 2L) return 9;
  ulong* lp = (ulong*)mem;
  if ((long)(lp + 1UL) - (long)lp != 8L) return 10;
  up[1] = 9U;
  if (*(up + 1U) != 9U) return 11;
  if ((long)((up + 2U) - up) != 2L) return 12;
  up += 1U;
  if (*up != 9U) return 13;
  up -= 1UL;
  if (up[1] != 9U) return 14;
  double d = (double)u;
  if (!(d > 1.0D)) return 15;
  double u32d = (double)4294967295U;
  if ((long)u32d != 4294967295L) return 16;
  if (memory::free(mem) != 0L) return 17;
  return 0;
}
`;

const legacyRejections = [
  {
    name: "legacy_ulong_div",
    source: "#VERSION 2\ndeRfun main(): int { ulong x = 8UL; ulong y = 2UL; return (int)(x / y); }\n",
    pattern: /\.obr:\d+: main: 无符号 64 位除法\/取余只在 ZCP3\/ZBIN 后端支持/,
  },
  {
    name: "legacy_ulong_rem",
    source: "#VERSION 2\ndeRfun main(): int { ulong x = 8UL; ulong y = 2UL; return (int)(x % y); }\n",
    pattern: /\.obr:\d+: main: 无符号 64 位除法\/取余只在 ZCP3\/ZBIN 后端支持/,
  },
  {
    name: "legacy_ulong_compound_div",
    source: "#VERSION 2\ndeRfun main(): int { ulong x = 8UL; x /= 2UL; return (int)x; }\n",
    pattern: /\.obr:\d+: main: 无符号 64 位除法\/取余只在 ZCP3\/ZBIN 后端支持/,
  },
  {
    name: "legacy_ulong_compound_rem",
    source: "#VERSION 2\ndeRfun main(): int { ulong x = 8UL; x %= 2UL; return (int)x; }\n",
    pattern: /\.obr:\d+: main: 无符号 64 位除法\/取余只在 ZCP3\/ZBIN 后端支持/,
  },
  {
    name: "legacy_ulong_shr",
    source: "#VERSION 2\ndeRfun main(): int { ulong x = 8UL; ulong y = x >> 1UL; return (int)y; }\n",
    pattern: /\.obr:\d+: main: 无符号 64 位右移只在 ZCP3\/ZBIN 后端支持/,
  },
  {
    name: "legacy_ulong_ushr",
    source: "#VERSION 2\ndeRfun main(): int { ulong x = 8UL; ulong y = x >>> 1UL; return (int)y; }\n",
    pattern: /\.obr:\d+: main: 无符号 64 位右移只在 ZCP3\/ZBIN 后端支持/,
  },
];

const negatives = [
  {
    name: "mixed_add",
    source: "#VERSION 2\ndeRfun main(): int { uint a = 1U; int b = 2; uint c = a + b; return (int)c; }\n",
    pattern: /有符号和无符号整数不能隐式混用/,
  },
  {
    name: "mixed_cmp",
    source: "#VERSION 2\ndeRfun main(): int { uint a = 1U; int b = 2; return a < b ? 0 : 1; }\n",
    pattern: /关系运算只能比较相同的整数类型/,
  },
  {
    name: "signed_to_unsigned",
    source: "#VERSION 2\ndeRfun main(): int { uint x = -1; return (int)x; }\n",
    pattern: /不能把 int 赋给 uint/,
  },
  {
    name: "narrow_implicit",
    source: "#VERSION 2\ndeRfun main(): int { uint x = 70000U; ushort y = x; return (int)y; }\n",
    pattern: /不能把 uint 赋给 ushort/,
  },
  {
    name: "ulong_to_uint_implicit",
    source: "#VERSION 2\ndeRfun main(): int { ulong x = 1UL; uint y = x; return (int)y; }\n",
    pattern: /不能把 ulong 赋给 uint/,
  },
  {
    name: "ushort_literal_overflow",
    source: "#VERSION 2\ndeRfun main(): int { ushort x = 70000U; return (int)x; }\n",
    pattern: /不能把 uint 赋给 ushort/,
  },
  {
    name: "uint_suffix_overflow",
    source: "#VERSION 2\ndeRfun main(): int { uint x = 4294967296U; return 0; }\n",
    pattern: /U 字面量超出 uint 范围/,
  },
  {
    name: "ulong_literal_overflow",
    source: "#VERSION 2\ndeRfun main(): int { ulong x = 18446744073709551616UL; return 0; }\n",
    pattern: /整数字面量超出 64 位范围/,
  },
  {
    name: "long_literal_overflow",
    source: "#VERSION 2\ndeRfun main(): int { long x = 9223372036854775808L; return 0; }\n",
    pattern: /L 字面量超出 long 范围/,
  },
  {
    name: "const_ushort_overflow",
    source: "#VERSION 2\nconst ushort X = 70000;\ndeRfun main(): int { return 0; }\n",
    pattern: /常量超出 ushort 范围/,
  },
  {
    name: "const_uint_negative",
    source: "#VERSION 2\nconst uint X = -1;\ndeRfun main(): int { return 0; }\n",
    pattern: /常量超出 uint 范围|有符号和无符号/,
  },
  {
    name: "enum_ushort_overflow",
    source: "#VERSION 2\nenum E : ushort { A = 70000 }\ndeRfun main(): int { return 0; }\n",
    pattern: /枚举值超出 ushort/,
  },
  {
    name: "enum_uint_negative",
    source: "#VERSION 2\nenum E : uint { A = -1 }\ndeRfun main(): int { return 0; }\n",
    pattern: /枚举值超出 uint|有符号和无符号/,
  },
  {
    name: "int_enum_unsigned_literal",
    source: "#VERSION 2\nenum E : int { A = 1U }\ndeRfun main(): int { return 0; }\n",
    pattern: /int 枚举不能写无符号常量/,
  },
  {
    name: "byte_isolation",
    source: "#VERSION 2\ndeRfun main(): int { byte b = (byte)1; uint x = 1U; uint y = x + b; return (int)y; }\n",
    pattern: /byte 不能和别的数值混用/,
  },
  {
    name: "usize_collides_ulong",
    source: "#VERSION 2\ndeRfun f(usize x): int { return (int)x; }\ndeRfun f(ulong x): int { return (int)x; }\ndeRfun main(): int { return 0; }\n",
    pattern: /函数重复 f/,
  },
  {
    name: "isize_collides_long",
    source: "#VERSION 2\ndeRfun f(isize x): int { return (int)x; }\ndeRfun f(long x): int { return (int)x; }\ndeRfun main(): int { return 0; }\n",
    pattern: /函数重复 f/,
  },
];

try {
  /* Both backends: unsigned semantics, literals, const/enum, packed/union,
     collections, for-in, span strides, layout, generic/interface. */
  compileBothAndRun("unsigned_common", commonSource);

  /* ZCP3-only runtime paths: ulong high-bit division/shift/compare and pointer
     arithmetic strides for unsigned pointees + memory::alloc(long) cast. */
  write("unsigned_zcp3.obr", zcp3OnlySource);
  const z = compile("unsigned_zcp3.obr", ["-zbin"], "unsigned-zcp3", 0, "unsigned-zcp3.zbin");
  assert.equal(executeZcp3(z.output), 0n, "ZCP3 unsigned high-bit and pointer strides");
  const z2 = compile("unsigned_zcp3.obr", ["-zbin", "-debug"], "unsigned-zcp3-debug", 0, "unsigned-zcp3-debug.zbin");
  assert.deepEqual(fs.readFileSync(z.output), fs.readFileSync(z2.output), "unsigned ZBIN deterministic");
  assert.ok(fs.existsSync(`${z2.output}.debug`), "-debug writes sidecar");
  assert.match(fs.readFileSync(`${z2.output}.debug`, "utf8"), /^obr-zbin-debug 1/);

  /* Legacy must reject the 64-bit unsigned operations it cannot encode
     without silently computing signed results. */
  for (const item of legacyRejections) {
    compileNegative(item.name, item.source, item.pattern, ["--legacy"]);
  }

  /* Located negative diagnostics. */
  for (const item of negatives) {
    compileNegative(item.name, item.source, item.pattern);
  }

  console.log(
    `obr-type-integers: both-backend fixture, ZCP3 high-bit/pointer fixture, ${legacyRejections.length} legacy -rejections and ${negatives.length} diagnostics ok`,
  );
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
