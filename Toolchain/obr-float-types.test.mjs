/**
 * Obr batch 1B float32 / long double regression.
 *
 * Covers true IEEE binary32 and binary128 language support on the default
 * ZCP3/ZBIN backend: literals with decimal/exponent parsing, constants and
 * layout, promotion/conversion/arithmetic/compare/compound/update/ternary,
 * structs/@Packed/union, arrays/lists/span/pointers, overload/generic/namespace/
 * alias/interface/fn/closure, map/set values, static/const pointers, debug
 * sidecar determinism, object/archive/link, runtime IEEE edge cases, explicit
 * rejection matrix and --legacy rejection.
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
const obrc = process.env.OBRC ?? path.join(repo, "Compiler/ObrCompiler", `obrc${suffix}`);
const obrld = path.join(path.dirname(obrc), `obrld${suffix}`);
const obrar = path.join(path.dirname(obrc), `obrar${suffix}`);
const libInclude = process.env.OBRC
  ? path.join(path.dirname(obrc), "lib")
  : path.join(repo, "Compiler/ObrCompiler/lib");
const memoryInclude = path.join(repo, "ZerOS-PRO/Hardware/Memory");
const boardInclude = path.join(repo, "ZerOS-PRO/Hardware/Motherboard");
for (const [label, tool] of [["obrc", obrc], ["obrld", obrld], ["obrar", obrar]]) {
  assert.ok(fs.existsSync(tool), `${label} is missing at ${tool}; build ObrCompiler first`);
}
fs.mkdirSync(path.join(repo, "dev", "tmp"), { recursive: true });
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "obr-float-types-"));

const { outputFiles } = await build({
  stdin: {
    contents: `
      import { ZerOS as Zbin } from "./Native/ZbinRuntime";
      export const ZbinRuntime = Zbin.Hardware.Cpu.ZbinRuntime;
    `,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "obr-float-types-runtime.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const { ZbinRuntime } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);

const includeArgs = ["-I", libInclude, "-I", memoryInclude, "-I", boardInclude];
function writeUtf8(name, text) {
  const file = path.join(work, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
  return name;
}
function runTool(tool, args, expectedStatus = 0, label = "") {
  const result = spawnSync(tool, args, {
    cwd: work,
    encoding: "utf8",
    windowsHide: true,
    timeout: 120000,
  });
  assert.equal(
    result.status,
    expectedStatus,
    `${label || path.basename(tool)} ${args.join(" ")}: status ${result.status}\n${result.stdout}\n${result.stderr}`,
  );
  return result;
}
function compile(name, source, extra = [], expectedStatus = 0, output = `${name}.zbin`) {
  const file = writeUtf8(`${name}.obr`, source);
  const args = [file, ...extra, ...includeArgs, "-o", output];
  const result = spawnSync(obrc, args, {
    cwd: work,
    encoding: "utf8",
    windowsHide: true,
    timeout: 120000,
  });
  assert.equal(
    result.status,
    expectedStatus,
    `${name} ${extra.join(" ")}: status ${result.status}\n${result.stdout}\n${result.stderr}`,
  );
  if (expectedStatus !== 0) {
    assert.equal(fs.existsSync(path.join(work, output)), false, `${name}: failed compile writes no output`);
  }
  return result;
}
function loadAndRun(file) {
  const runtime = new ZbinRuntime();
  const installed = runtime.loadExecutable(fs.readFileSync(path.join(work, file)), {
    sourceFile: path.basename(file),
  });
  let result;
  for (let slice = 0; slice < 128; slice += 1) {
    result = installed.core.runSlice(2_000_000);
    if (result.kind !== "yield") break;
  }
  assert.ok(result, `${file}: produced a result`);
  return { result, core: installed.core, reg0: installed.core.getRegister(0) };
}
function assertHaltZero(file, label) {
  const run = loadAndRun(file);
  assert.equal(run.result.kind, "halt", `${label}: did not halt (${JSON.stringify(run.result.fault)})`);
  assert.equal(run.reg0, 0n, `${label}: r0 must be 0`);
  return run;
}

const runtimeSource = `#VERSION 2
using F = float32;
using LD = long double;
using FPtr = float32*;
using FConstPtr = const float32*;

const F CF = 0.1F32;
const F CF_EXPR = 1.0F32 / 3.0F32;
const F CF_INF = 1.0F32 / 0.0F32;
const F CF_NAN = 0.0F32 / 0.0F32;
const F CF_ROUND = 16777216.0F32 + 1.0F32;
const F CF_ROUND2 = 16777216.0F32 + 1.0F32 + 1.0F32;
const LD CLD = 0.1LD;
const LD CLD_SUM = 0.1LD + 0.2LD;
const LD CLD_ADD = 1.0LD + 1e-30LD;
const LD CLD_BIG = (long double)9007199254740993L;
const F F32MAX = 3.4028234663852886e38F32;
const F F32INF = F32MAX + F32MAX;

struct S {
  F f;
  LD d;
}
struct S1 {
  LD d;
}
const S CFG = S { f = 0.1F32, d = 0.1LD };
@Packed struct P {
  F f;
  LD d;
  F g;
}
union U {
  F f;
  LD d;
}

deRfun makeS(F f, LD d): S {
  S s;
  s.f = f;
  s.d = d;
  return s;
}
deRfun sumS(S s): LD {
  return s.d + (long double)s.f;
}
deRfun bump(ref F f, out LD d): void {
  f = f + 1.0F32;
  d = 2.5LD;
}
deRfun overload(F x): F { return x + 1.0F32; }
deRfun overload(LD x): LD { return x + 1.0LD; }
namespace math {
  deRfun add(F a, F b): F { return a + b; }
  deRfun add(LD a, LD b): LD { return a + b; }
}
deRfun generic[T](T x): T { return x; }
deRfun applyF(fn(F):F cb, F x): F { return cb(x); }
deRfun applyLD(fn(LD):LD cb, LD x): LD { return cb(x); }
deRfun incF(F x): F { return x + 1.0F32; }
deRfun incLD(LD x): LD { return x + 1.0LD; }
deRfun tailLD(long a1, long a2, long a3, long a4, long a5, long a6, long a7, long a8, LD d): LD {
  return d + (long double)(a1 + a2 + a3 + a4 + a5 + a6 + a7 + a8);
}
deRfun readConstPtr(const F* p): F { return *p; }
deRfun divF(F a, F b): F { return a / b; }
deRfun divLD(LD a, LD b): LD { return a / b; }
deRfun negZeroF(): F { return -0.0F32; }
deRfun negZeroLD(): LD { return -0.0LD; }
deRfun nanF(F x): boolean { return (x != x) && !(x == x); }
deRfun nanLD(LD x): boolean { return (x != x) && !(x == x); }
deRfun toSignedF(F x): long { return (long)x; }
deRfun toUnsignedLD(LD x): ulong { return (ulong)x; }
deRfun toUnsignedF(F x): ulong { return (ulong)x; }

interface HasF { deRfun twice(F x): F; }
class BoxF implements HasF {
  F bias;
  deRfun BoxF(F b): void { bias = b; }
  deRfun twice(F x): F { return (x + bias) * 2.0F32; }
}
interface HasLD { deRfun make(LD x): LD; }
class BoxLD implements HasLD {
  F tag;
  deRfun BoxLD(F t): void { tag = t; }
  deRfun make(LD x): LD { return x + 1.5LD; }
}

deRfun main(): int {
  if (CF != 0.1F32 || CLD != 0.1LD) return 1;
  if (CF_EXPR != 0.33333334F32) return 2;
  if (CF_INF != 1.0F32 / 0.0F32) return 3;
  if (CF_NAN == CF_NAN || !(CF_NAN != CF_NAN)) return 4;
  if (CF_ROUND != 16777216.0F32 || CF_ROUND2 != 16777216.0F32) return 5;
  if (CLD_ADD == 1.0LD || CLD_BIG != 9007199254740993.0LD) return 6;
  if (CLD + 0.2LD == 0.3LD || CLD_SUM != CLD + 0.2LD) return 7;
  if (F32INF != 1.0F32 / 0.0F32) return 8;
  if (CFG.f != 0.1F32 || CFG.d != 0.1LD) return 9;
  if (sizeof(F) != 32L || alignof(F) != 32L) return 10;
  if (sizeof(LD) != 128L || alignof(LD) != 64L) return 11;
  if (sizeof(S) != 192L || alignof(S) != 64L) return 12;
  if (offsetof(S, f) != 0L || offsetof(S, d) != 64L) return 13;
  if (sizeof(P) != 192L || alignof(P) != 8L) return 14;
  if (offsetof(P, f) != 0L || offsetof(P, d) != 32L || offsetof(P, g) != 160L) return 15;
  if (sizeof(U) != 128L || alignof(U) != 64L) return 16;

  F a = 1.5F32;
  F b = 2.25F32;
  F c = a + b * 2.0F32;
  if (c != 6.0F32) return 17;
  c += 0.5F32;
  if (c++ != 6.5F32 || c != 7.5F32) return 18;
  if (++c != 8.5F32) return 19;
  c--;
  if (c != 7.5F32 || -c != -7.5F32) return 20;
  if (!(c > 7.0F32) || !(c >= 7.5F32) || !(7.0F32 < c) || !(7.5F32 <= c)) return 21;
  if ((c == 7.5F32) && (c != 8.0F32) ? false : true) return 22;
  if (!c) return 23;

  LD x = 1.5LD;
  LD y = 2.25LD;
  LD z = x + y * 2.0LD;
  if (z != 6.0LD) return 24;
  z += 0.5LD;
  if (z++ != 6.5LD || z != 7.5LD) return 25;
  if (++z != 8.5LD) return 26;
  z--;
  if (z != 7.5LD || -z != -7.5LD) return 27;
  if (!(z > 7.0LD) || !(z >= 7.5LD) || !(7.0LD < z) || !(7.5LD <= z)) return 28;
  if ((z == 7.5LD) && (z != 8.0LD) ? false : true) return 29;
  if (!z) return 30;

  double d64 = (double)a;
  F back = (F)d64;
  if (back != a) return 31;
  LD lda = (LD)a;
  if (lda != 1.5LD || (F)lda != a) return 32;
  if (toSignedF(-3.9F32) != -3L || toUnsignedLD(3.9LD) != 3UL) return 33;
  long negL = -5L;
  F fromInt = (F)negL;
  if (fromInt != -5.0F32) return 34;
  LD fromU = (LD)18446744073709551615UL;
  if (fromU <= 18446744073709551614.0LD) return 35;
  if ((LD)1 != 1.0LD || (F)1 != 1.0F32) return 36;
  if ((int)3.9F32 != 3 || (uint)3.9F32 != 3U || (ushort)3.9F32 != 3) return 37;
  if (1.5F32 + 1L != 2.5F32 || 1L + 1.5F32 != 2.5F32) return 38;
  if (1.5LD + 1 != 2.5LD || 1 + 1.5LD != 2.5LD) return 39;
  if (1.5D + 1.5F32 != 3.0D || 1.5F32 + 1.5D != 3.0D) return 40;
  F implicitF = 2;
  double implicitD = a;
  LD implicitLD = a;
  if (implicitF != 2.0F32 || implicitD != 1.5D || implicitLD != 1.5LD) return 41;

  S s;
  s.f = a;
  s.d = x;
  if (s.f != 1.5F32 || s.d != 1.5LD) return 42;
  S s2 = s;
  s2.d = (x + y) + (z + 1.0LD);
  if (s2.f != a || s2.d != (x + y) + (z + 1.0LD)) return 43;
  S s3 = makeS(3.5F32, 4.5LD);
  if (sumS(s3) != 8.0LD) return 44;
  if (tailLD(1L, 2L, 3L, 4L, 5L, 6L, 7L, 8L, 0.5LD) != 36.5LD) return 45;

  LD dp = 1.0LD;
  LD* pld = &dp;
  *pld = 9.25LD;
  if (dp != 9.25LD || (long)(pld + 1) - (long)pld != 16L) return 46;
  F fp = 1.0F32;
  F* pf = &fp;
  *pf = 2.5F32;
  if (fp != 2.5F32 || (long)(pf + 1) - (long)pf != 4L) return 47;
  var[FConstPtr] cpf = &fp;
  var[const float32*] cpf2 = &fp;
  if (readConstPtr(cpf) != 2.5F32 || *cpf2 != 2.5F32) return 48;
  var[volatile float32*] vfp = (volatile float32*)&fp;
  *vfp = 3.5F32;
  if (fp != 3.5F32) return 49;
  FPtr fptr = &fp;
  if (*fptr != 3.5F32) return 50;

  P pk;
  pk.f = 4.5F32;
  pk.d = 3.25LD;
  pk.g = 5.5F32;
  if (pk.f != 4.5F32 || pk.d != 3.25LD || pk.g != 5.5F32) return 51;
  P pk2 = pk;
  if (pk2.f != 4.5F32 || pk2.d != 3.25LD || pk2.g != 5.5F32) return 52;
  U u;
  u.f = 1.5F32;
  if (u.f != 1.5F32) return 53;
  u.d = 2.5LD;
  if (u.d != 2.5LD) return 54;

  array[F] af = new array[F](2);
  af[0] = 1.5F32;
  af[1] = 2.5F32;
  if (af[0] + af[1] != 4.0F32) return 55;
  array[LD] ald = new array[LD](2);
  ald[0] = 1.5LD;
  ald[1] = 2.5LD;
  LD asum = 0.0LD;
  for (LD item in ald) asum += item;
  if (asum != 4.0LD) return 56;
  list[F] l32 = new list[F]();
  l32.push(1.5F32);
  l32.push(2.5F32);
  if (l32[0] + l32[1] != 4.0F32 || l32.pop() != 2.5F32) return 57;
  list[LD] lld = new list[LD]();
  lld.push(1.5LD);
  lld.push(2.5LD);
  lld[0] = 3.0LD;
  if (lld[0] != 3.0LD || lld[1] != 2.5LD || lld.pop() != 2.5LD) return 58;

  long backing = 0L;
  span[F] sp32 = span[F]((long)&backing, 2L);
  sp32[0] = 1.5F32;
  sp32[1] = 2.5F32;
  F ssum = 0.0F32;
  for (F item in sp32) ssum += item;
  if (ssum != 4.0F32 || sp32.count != 2L) return 59;
  LD backing2 = 0.0LD;
  span[LD] spld = span[LD]((long)&backing2, 1L);
  spld[0] = 3.25LD;
  LD lsum = 0.0LD;
  for (LD item in spld) lsum += item;
  if (lsum != 3.25LD || spld.count != 1L) return 60;

  if (overload(1.5F32) != 2.5F32 || overload(1.5LD) != 2.5LD) return 61;
  if (math::add(1.0F32, 2.0F32) != 3.0F32 || math::add(1.0LD, 2.0LD) != 3.0LD) return 62;
  if (generic[F](4.5F32) != 4.5F32 || generic[LD](4.5LD) != 4.5LD) return 63;
  HasF hf = new BoxF(1.0F32);
  if (hf.twice(2.0F32) != 6.0F32) return 64;
  HasLD hl = new BoxLD(1.0F32);
  if (hl.make(2.0LD) != 3.5LD) return 65;
  var[fn(F):F] cfp = &incF;
  if (applyF(cfp, 2.5F32) != 3.5F32) return 66;
  var[fn(LD):LD] cldp = &incLD;
  if (applyLD(cldp, 2.5LD) != 3.5LD) return 67;
  F addendF = 1.5F32;
  closure(F):F capF = lambda(F q): F { return q + addendF; };
  if (capF(1.5F32) != 3.0F32) return 68;
  LD addendLD = 1.5LD;
  closure(LD):LD capLD = lambda(LD q): LD { return q + addendLD; };
  if (capLD(1.0LD) != 2.5LD) return 69;

  F rf = 1.0F32;
  LD rld = 0.0LD;
  bump(rf, rld);
  if (rf != 2.0F32 || rld != 2.5LD) return 70;
  static F stf = 1.5F32;
  stf += 1.0F32;
  if (stf != 2.5F32) return 71;
  set[F] sf = new set[F]();
  sf.add(1.5F32);
  if (!sf.has(1.5F32) || sf.has(2.5F32)) return 72;
  map[F, LD] ml = new map[F, LD]();
  ml.put(1.5F32, 2.5LD);
  if (ml.get(1.5F32) != 2.5LD) return 73;
  ml[1.5F32] = 3.5LD;
  if (ml[1.5F32] != 3.5LD || !ml.has(1.5F32) || ml.has(2.5F32)) return 74;
  if (1.5LD + 1.5L != 3.0LD) return 75;
  return 0;
}
`;

const edgeSourceClean = `#VERSION 2
deRfun divF(float32 a, float32 b): float32 { return a / b; }
deRfun divLD(long double a, long double b): long double { return a / b; }
struct S { long double d; }
deRfun negZeroLD(): long double { return -0.0LD; }
deRfun negZeroF(): float32 { return -0.0F32; }
deRfun main(): int {
  long double lz = negZeroLD();
  float32 fz = negZeroF();
  if (!(lz == 0.0LD) || !(fz == 0.0F32)) return 1;
  if (!((1.0LD / lz) < 0.0LD)) return 2;
  if (!((1.0LD / lz) < -1e30LD)) return 3;
  if (!((1.0F32 / fz) < 0.0F32)) return 4;
  float32 nanF = divF(0.0F32, 0.0F32);
  float32 infF = divF(1.0F32, 0.0F32);
  long double nanLD = divLD(0.0LD, 0.0LD);
  long double infLD = divLD(1.0LD, 0.0LD);
  if (nanF == nanF || nanF < 1.0F32 || nanF <= 1.0F32) return 5;
  if (!(nanF != nanF)) return 6;
  if (nanLD == nanLD || nanLD < 1.0LD || nanLD <= 1.0LD) return 7;
  if (!(nanLD != nanLD)) return 8;
  if (infF < 0.0F32 || !(infF > 1e30F32)) return 9;
  if (infLD < 0.0LD || !(infLD > 1e30LD)) return 10;
  float32 sub = 1.401298464324817e-45F32;
  if (!(sub > 0.0F32) || !(sub + sub > sub)) return 12;
  long double lsub = 3.5e-4932LD;
  if (!(lsub > 0.0LD) || !(lsub + lsub > lsub)) return 13;
  long double eps = 0.000000000000000000000000000001LD;
  long double near = 1.0LD + eps;
  if (near == 1.0LD) return 14;
  if ((double)near != 1.0D) return 15;
  if ((long double)(double)near == near) return 16;
  float32 oneThird = 1.0F32 / 3.0F32;
  if (oneThird != (float32)(1.0D / 3.0D)) return 17;
  if ((double)oneThird == 1.0D / 3.0D) return 18;
  float32 big = 16777216.0F32;
  if (big + 1.0F32 != big) return 19;
  long double a = 1.5LD;
  long double b = 2.5LD;
  long double c = 3.5LD;
  long double d = 4.5LD;
  if ((a + b) + (c + d) != 12.0LD) return 20;
  if ((a * b) / (c + d) != 0.46875LD) return 21;
  if (((a + b) < (c * d) ? a + b : c + d) != 4.0LD) return 22;
  S s;
  s.d = (a + b) + (c + d);
  if (s.d != 12.0LD) return 23;
  if (!(a && true) || (a && false)) return 24;
  if (!(a || false) || (false || false)) return 25;
  return 0;
}
`;

const overflowSource = `#VERSION 2
deRfun toU(float32 x): ulong { return (ulong)x; }
deRfun main(): int { return (int)toU(-1.0F32); }
`;
const invalidSource = `#VERSION 2
deRfun toL(long double x): long { return (long)x; }
deRfun divLD(long double a, long double b): long double { return a / b; }
deRfun main(): int { return (int)toL(divLD(0.0LD, 0.0LD)); }
`;

try {
  const first = compile("float_runtime", runtimeSource, ["-zbin", "-debug"]);
  compile("float_runtime", runtimeSource, ["-zbin", "-debug"], 0, "float_runtime_b.zbin");
  assert.deepEqual(
    fs.readFileSync(path.join(work, "float_runtime.zbin")),
    fs.readFileSync(path.join(work, "float_runtime_b.zbin")),
    "float32/long double ZBIN deterministic",
  );
  assert.equal(fs.readFileSync(path.join(work, "float_runtime.zbin")).subarray(0, 4).toString("ascii"), "ZBIN");
  const debugText = fs.readFileSync(path.join(work, "float_runtime.zbin.debug"), "utf8");
  assert.ok(debugText.startsWith("obr-zbin-debug 1\n"), "ZBIN debug sidecar");
  assert.ok(debugText.includes("float_runtime.obr"), "debug sidecar retains float source mapping");
  void first;
  const runtimeRun = assertHaltZero("float_runtime.zbin", "float runtime fixture");
  assert.equal(runtimeRun.core.getRegister(0), 0n);

  compile("float_edge", edgeSourceClean, ["-zbin"]);
  assertHaltZero("float_edge.zbin", "float edge fixture");

  compile("float_overflow", overflowSource, ["-zbin"]);
  const overflow = loadAndRun("float_overflow.zbin");
  assert.equal(overflow.result.kind, "fault", "negative float32 -> ulong must fault");
  assert.equal(overflow.result.fault.statusName, "OVERFLOW");

  compile("float_invalid", invalidSource, ["-zbin"]);
  const invalid = loadAndRun("float_invalid.zbin");
  assert.equal(invalid.result.kind, "fault", "NaN long double -> long must fault");
  assert.equal(invalid.result.fault.statusName, "INVALID");

  /* Object, archive and link preserve float32/long double constants and ABI. */
  compile("float_object", runtimeSource, ["-c", "-zbin", "-debug"], 0, "float_object.zlo");
  assert.equal(fs.readFileSync(path.join(work, "float_object.zlo")).subarray(0, 4).toString("ascii"), "ZBIN");
  runTool(obrar, ["r", "float_lib.zla", "float_object.zlo", "--zbin", "--debug", "--sort", "name"]);
  assert.equal(fs.readFileSync(path.join(work, "float_lib.zla")).subarray(0, 4).toString("ascii"), "ZBIN");
  runTool(obrld, ["float_object.zlo", "-zbin", "--entry", "main", "--stack", "65536", "-debug", "-o", "float_linked.zbin"]);
  assertHaltZero("float_linked.zbin", "linked float object");

  /* Explicit rejection matrix with located diagnostics. */
  const negatives = [
    ["pct_f32", "#VERSION 2\ndeRfun main(): int { float32 f = 1.0F32 % 2.0F32; return 0; }\n",
      ["-zbin"], /float32\/long double 不支持 % 运算/],
    ["pct_ld", "#VERSION 2\ndeRfun main(): int { long double f = 1.0LD % 2.0LD; return 0; }\n",
      ["-zbin"], /float32\/long double 不支持 % 运算/],
    ["pow_f32", "#VERSION 2\ndeRfun main(): int { float32 f = 1.0F32 ** 2.0F32; return 0; }\n",
      ["-zbin"], /float32\/long double 不支持 \*\* 幂运算/],
    ["pow_ld", "#VERSION 2\ndeRfun main(): int { long double f = 1.0LD ** 2.0LD; return 0; }\n",
      ["-zbin"], /float32\/long double 不支持 \*\* 幂运算/],
    ["pcteq", "#VERSION 2\ndeRfun main(): int { float32 f = 1.0F32; f %= 2.0F32; return 0; }\n",
      ["-zbin"], /float32\/long double 不支持 % 运算/],
    ["class_ld", "#VERSION 2\nclass C { long double x; }\ndeRfun main(): int { return 0; }\n",
      ["-zbin"], /类字段不能内嵌 long double/],
    ["set_ld", "#VERSION 2\ndeRfun main(): int { set[long double] s = new set[long double](); return 0; }\n",
      ["-zbin"], /set 的元素不能是 long double/],
    ["map_key_ld", "#VERSION 2\ndeRfun main(): int { map[long double,long] m = new map[long double,long](); return 0; }\n",
      ["-zbin"], /map 的键不能是 long double/],
    ["static_ld", "#VERSION 2\ndeRfun main(): int { static long double x = 1.0LD; return 0; }\n",
      ["-zbin"], /static long double 不支持/],
    ["volatile_ld", "#VERSION 2\ndeRfun main(): int { volatile long double* p = null; return 0; }\n",
      ["-zbin"], /volatile long double\* 不支持/],
    ["const_neg_ulong", "#VERSION 2\nconst ulong U = (ulong)(-1.0F32);\ndeRfun main(): int { return 0; }\n",
      ["-zbin"], /浮点常量超出目标无符号整数范围/],
    ["const_nan_long", "#VERSION 2\nconst long L = (long)(0.0LD / 0.0LD);\ndeRfun main(): int { return 0; }\n",
      ["-zbin"], /浮点常量不是有限数/],
    ["legacy_f32", "#VERSION 2\ndeRfun main(): int { float32 f = 1.0F32; return 0; }\n",
      ["--legacy"], /float32 只在 ZCP3\/ZBIN 后端支持（-legacy 不支持）/],
    ["legacy_ld", "#VERSION 2\ndeRfun main(): int { long double f = 1.0LD; return 0; }\n",
      ["--legacy"], /long double 只在 ZCP3\/ZBIN 后端支持（-legacy 不支持）/],
    ["legacy_const", "#VERSION 2\nconst float32 C = 1.0F32;\ndeRfun main(): int { return 0; }\n",
      ["--legacy"], /float32 只在 ZCP3\/ZBIN 后端支持（-legacy 不支持）/],
    ["legacy_alias", "#VERSION 2\nusing F = float32;\ndeRfun main(): int { return 0; }\n",
      ["--legacy"], /float32 只在 ZCP3\/ZBIN 后端支持（-legacy 不支持）/],
    ["legacy_fn", "#VERSION 2\ndeRfun f(long double x): long double { return x; }\ndeRfun main(): int { return 0; }\n",
      ["--legacy"], /long double 只在 ZCP3\/ZBIN 后端支持（-legacy 不支持）/],
  ];
  for (const [name, source, flags, pattern] of negatives) {
    const result = compile(name, source, flags, 1);
    const text = `${result.stdout}\n${result.stderr}`;
    assert.match(text, pattern, `${name}: expected rejection ${pattern}`);
    if (!["class_ld", "legacy_fn", "legacy_const", "legacy_alias", "const_neg_ulong", "const_nan_long"].includes(name)) {
      assert.match(text, /\.obr(?::\s*line\s*|:)\d+:/, `${name}: diagnostic carries file:line`);
    }
  }

  console.log(
    `obr-float-types: true binary32/binary128 runtime, IEEE edge cases, layout/ABI, object/archive/link, ` +
      `${negatives.length} negatives and legacy rejection ok`,
  );
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
