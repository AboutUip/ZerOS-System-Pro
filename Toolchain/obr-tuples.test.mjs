/**
 * Batch 3A direction A: tuple value types.
 *
 * Covers:
 * - tuple[T1, T2, ...] syntax, heterogeneous elements, nested tuples, layout
 *   sizeof/alignof, value copies with no heap/GC/header;
 * - tuple literals (e1, e2, ...) left-to-right single evaluation, variables,
 *   parameters, returns, struct fields, arrays/lists/maps values, generics,
 *   aliases, namespace/using, fn/closure/interface aggregate signatures;
 * - constant element indexing read/write/compound/++/--/out/ref/address,
 *   nested t[i][j], length(t) compile-time constant, bounds/type negatives;
 * - ZCP3 float32/long double/fixed array/span/closure/fn payloads; legacy
 *   supports ordinary aggregate tuples and rejects float32/long double
 *   payloads with located diagnostics;
 * - determinism, debug sidecar, object/archive/link, -pie and driver;
 * - 20+ located negative diagnostics (tuple counts, indexing, layout rejects).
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
for (const [label, tool] of [["obrc", compiler], ["obrld", linker], ["obrar", archiver]]) {
  assert.ok(fs.existsSync(tool), `${label} is missing at ${tool}; build ObrCompiler first`);
}

fs.mkdirSync(path.join(repo, "dev", "tmp"), { recursive: true });
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "obr-tuples-"));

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
    sourcefile: "obr-tuples-runtime.ts",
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
  return file;
}
function compile(inputs, extra, name, expectedStatus = 0, outputName = `${name}.out`) {
  const output = path.join(work, outputName);
  const args = [...inputs, ...extra, "-I", work, "-I", libInclude, "-I", memoryInclude, "-o", output];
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
  return { output, result };
}
function runZcp3(file, label) {
  const bytes = fs.readFileSync(file);
  assert.equal(bytes.subarray(0, 4).toString("ascii"), "ZBIN", `${label}: ZBIN magic`);
  const runtime = new ZbinRuntime();
  const installed = runtime.loadExecutable(bytes, { sourceFile: path.basename(file) });
  let result;
  for (let slice = 0; slice < 128; slice += 1) {
    result = installed.core.runSlice(2_000_000);
    if (result.kind !== "yield") break;
  }
  assert.equal(result.kind, "halt", `${label}: did not halt: ${JSON.stringify(result.fault)}`);
  return installed.core.getRegister(0);
}
function runLegacy(file, label) {
  const image = fs.readFileSync(file);
  assert.equal(image.subarray(0, 4).toString("ascii"), "ZNB1", `${label}: ZNB1 magic`);
  const memory = new Uint8Array(32 * 1024 * 1024);
  memory.set(image);
  const result = runNative(
    freshNativeState(96n),
    {
      limitBit: BigInt(memory.length) * 8n,
      load: (bit) => memory[Number(bit / 8n)],
      store: (bit, value) => { memory[Number(bit / 8n)] = value & 0xff; },
    },
    20_000_000,
  );
  assert.equal(result.kind, "halt", `${label}: legacy did not halt`);
  return result.state.reg[0];
}
function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function compileNegative(name, source, pattern, flags = ["-zbin"]) {
  const sourcePath = write(`${name}.obr`, source);
  const compiled = compile([sourcePath], flags, name, 1, `${name}.bad`);
  const text = `${compiled.result.stdout}\n${compiled.result.stderr}`;
  assert.match(text, pattern, `${name}: expected diagnostic ${pattern}\n${text}`);
  assert.match(
    text,
    new RegExp(`${escapeRegex(name)}\\.obr(?::\\s*line\\s*|:)\\d+:`),
    `${name}: diagnostic must carry file:line\n${text}`,
  );
  return text;
}
function runTool(tool, args, expectedStatus, label) {
  const result = spawnSync(tool, args, {
    cwd: work,
    encoding: "utf8",
    windowsHide: true,
    timeout: 120000,
  });
  assert.equal(result.status, expectedStatus, `${label}:\n${result.stdout}\n${result.stderr}`);
  return result;
}

const bothSource = `#VERSION 2
using T = tuple[int, long];
using TT = tuple[long, long];
struct Pair { long a; long b; }
@Packed struct Tiny { byte x; short y; int z; }
union U { long whole; byte first; }
enum Color { Red = 1, Green = 4 }
namespace ns {
  using NPair = tuple[int, long];
  deRfun mk(int a, long b): NPair { return (a, b); }
}
struct Holder { T t; Pair p; }
deRfun bumpInt(ref int v): void { v += 3; }
deRfun setOut(out int v): void { v = 42; }
deRfun makeT(long a, long b): TT { return (a, b); }
deRfun sumT(TT t): long { return t[0] + t[1]; }
deRfun mutateT(TT t): long { t[0] = 100L; return t[0] + t[1]; }
deRfun firstT[K](tuple[K, int] t): K { return t[0]; }
deRfun echoT[K](K x): K { return x; }
deRfun makeNested(): tuple[tuple[int, long], Pair] {
  Pair p;
  p.a = 5L;
  p.b = 6L;
  return ((7, 8L), p);
}
deRfun tick(long delta): long {
  static long evalCount = 0L;
  evalCount += delta;
  return evalCount;
}
deRfun main(): int {
  T t = (11, 22L);
  if (t[0] != 11 || t[1] != 22L) return 1;
  if (sizeof(T) != 128L || alignof(T) != 64L) return 2;
  if (length(t) != 2) return 3;
  const int LEN = length(t);
  if (LEN != 2) return 4;

  T copy = t;
  copy[0] = 99;
  copy[1] = 100L;
  if (t[0] != 11 || t[1] != 22L || copy[0] != 99 || copy[1] != 100L) return 5;
  if (mutateT(makeT(1L, 2L)) != 102L) return 6;
  TT tt = makeT(3L, 4L);
  if (sumT(tt) != 7L || sumT((5L, 6L)) != 11L) return 7;
  tt[0] += 10L;
  tt[1]++;
  ++tt[1];
  tt[1] -= 1L;
  if (tt[0] != 13L || tt[1] != 5L) return 8;

  T ints = (1, 2L);
  bumpInt(ints[0]);
  setOut(ints[0]);
  if (ints[0] != 42) return 9;
  int* pi = &ints[0];
  *pi = 7;
  if (ints[0] != 7) return 10;
  TT* pt = &tt;
  (*pt)[0] = 30L;
  if (tt[0] != 30L) return 11;

  tuple[byte, ushort, uint, ulong, boolean, char, string, long*] big;
  long addressTarget = 123L;
  big[0] = (byte)7;
  big[1] = (ushort)300;
  big[2] = 70000U;
  big[3] = 5UL;
  big[4] = true;
  big[5] = 'x';
  big[6] = "hi";
  big[7] = &addressTarget;
  if ((long)big[0] != 7L || (long)big[1] != 300L) return 12;
  if (big[2] != 70000U || big[3] != 5UL) return 13;
  if (!big[4] || big[5] != 'x' || big[6] != "hi") return 14;
  if (*big[7] != 123L) return 15;

  tuple[Color, Pair, Tiny, U] mixed;
  mixed[0] = Color::Green;
  mixed[1].a = 8L;
  mixed[1].b = 9L;
  mixed[2].x = (byte)1;
  mixed[2].y = (short)2;
  mixed[2].z = 3;
  mixed[3].whole = 0x1122334455667788L;
  if (mixed[0] != Color::Green || mixed[1].b != 9L) return 16;
  if ((long)mixed[2].z != 3L || (long)mixed[3].first != 0x88L) return 17;
  Pair p0;
  p0.a = 10L;
  p0.b = 11L;
  tuple[Pair, long] ptup = (p0, 12L);
  Pair p1 = ptup[0];
  p1.a = 999L;
  if (ptup[0].a != 10L || ptup[1] != 12L) return 18;

  tuple[tuple[int, long], Pair] nested = makeNested();
  if (nested[0][0] != 7 || nested[0][1] != 8L) return 19;
  if (nested[1].a != 5L || nested[1].b != 6L) return 20;
  nested[0][1] = 88L;
  if (nested[0][1] != 88L) return 21;

  Holder h;
  h.t = t;
  h.p = p0;
  h.t[1] = 77L;
  h.p.a = 66L;
  if (t[1] != 22L || h.t[1] != 77L || h.p.a != 66L) return 22;

  var[ns::NPair] np = ns::mk(4, 5L);
  if (np[0] != 4 || np[1] != 5L) return 23;

  if (firstT[int]((77, 1)) != 77) return 24;
  T echoed = echoT[T](t);
  echoed[0] = 500;
  if (t[0] != 11 || echoed[0] != 500) return 25;

  array[T] arr = new array[T](2);
  arr[0] = t;
  arr[1] = copy;
  T arrCopy = arr[0];
  arrCopy[0] = 1234;
  if (arr[0][0] != 11 || arrCopy[0] != 1234) return 26;
  list[T] lst = new list[T]();
  lst.push(t);
  T popped = lst.pop();
  if (popped[0] != 11 || popped[1] != 22L) return 27;
  map[long, T] mp = new map[long, T]();
  T entry = (31, 32L);
  mp[5L] = entry;
  T got = mp[5L];
  if (got[0] != 31 || got[1] != 32L) return 28;
  tuple[array[long], string] refs = (new array[long](2), "abc");
  refs[0][1L] = 44L;
  if (refs[0][1L] != 44L || refs[1] != "abc") return 29;

  tuple[long, long] order = (tick(1L), tick(2L));
  if (order[0] != 1L || order[1] != 3L) return 30;

  var (d0, d1) = makeT(60L, 4L);
  if (d0 != 60L || d1 != 4L) return 31;
  d0 += 2L;
  if (d0 != 62L || d1 != 4L) return 32;
  var (pairCopy, tail) = ptup;
  pairCopy.a = 777L;
  if (ptup[0].a != 10L || pairCopy.a != 777L || tail != 12L) return 33;
  long beforeCount = tick(0L);
  var (o0, o1) = (tick(1L), tick(2L));
  if (o0 != beforeCount + 1L || o1 != beforeCount + 3L) return 34;
  {
    var (d0, d1) = (5L, 6L);
    if (d0 + d1 != 11L) return 35;
  }
  if (d0 != 62L || d1 != 4L) return 36;
  tuple[int, int, int] triple = (1, 2, 3);
  var (a1, a2, a3) = triple;
  if (a1 + a2 + a3 != 6) return 37;
  return 0;
}
`;

const zcp3Source = `#VERSION 2
struct Pair { long a; long b; }
union U { long whole; byte first; }
interface Getter { deRfun get(): tuple[long, int]; }
class Box implements Getter {
  long value;
  deRfun Box(long v): void { value = v; }
  deRfun get(): tuple[long, int] { return (value, 9); }
}
deRfun firstPair(tuple[long, int] t): long { return t[0]; }
deRfun takeFn(fn(tuple[long, int]): long f, tuple[long, int] t): long { return f(t); }
deRfun makeLd(): tuple[long double, float32, int] { return (1.25LD, 2.5F32, 3); }
deRfun sumLd(tuple[long double, float32, int] t): long double {
  return t[0] + (long double)t[1] + (long double)t[2];
}
deRfun main(): int {
  if (sizeof(tuple[long double, int]) != 192L) return 1;
  if (alignof(tuple[long double, int]) != 64L) return 2;
  if (sizeof(tuple[float32, float32]) != 128L || alignof(tuple[float32, float32]) != 32L) return 3;
  if (sizeof(tuple[Pair, array[int, 4]]) != 256L) return 4;
  if (alignof(tuple[Pair, array[int, 4]]) != 64L) return 5;
  tuple[long double, float32, int] ld = makeLd();
  if (ld[0] != 1.25LD || ld[1] != 2.5F32 || ld[2] != 3) return 6;
  if (sumLd(ld) != 6.75LD) return 7;
  var (ldPart, fPart, iPart) = makeLd();
  if (ldPart != 1.25LD || fPart != 2.5F32 || iPart != 3) return 22;
  ld[0] += 0.5LD;
  if (ld[0] != 1.75LD) return 8;
  long double* pld = &ld[0];
  *pld = 4.5LD;
  if (ld[0] != 4.5LD) return 9;

  array[int, 3] farr;
  farr[0] = 1; farr[1] = 2; farr[2] = 3;
  tuple[array[int, 3], long double] fa = (farr, 5.5LD);
  if (fa[0][1] != 2 || fa[0][2] != 3 || fa[1] != 5.5LD) return 10;
  array[int, 3] fixed = fa[0];
  fixed[0] = 9;
  if (fa[0][0] != 1 || fixed[0] != 9) return 11;
  int backing = 0;
  tuple[span[int], int] sp = (span[int](&backing, 1L), 6);
  sp[0][0] = 33;
  if (backing != 33 || sp[1] != 6) return 12;

  int captured = 7;
  closure(tuple[int, int]): int cl = lambda(tuple[int, int] t): int { return t[0] + t[1] + captured; };
  if (cl((1, 2)) != 10) return 13;
  tuple[closure(tuple[int, int]): int, int] ctuple = (cl, 5);
  closure(tuple[int, int]): int cl2 = ctuple[0];
  if (cl2((2, 3)) != 12) return 14;
  var[fn(tuple[long, int]): long] fp = &firstPair;
  if (takeFn(fp, (45L, 1)) != 45L) return 15;
  tuple[fn(tuple[long, int]): long, long] ftuple = (fp, 3L);
  if (takeFn(ftuple[0], (46L, 2)) != 46L) return 16;

  Getter g = new Box(21L);
  if (g.get()[0] != 21L || g.get()[1] != 9) return 17;
  tuple[Getter, long] iface = (g, 1L);
  if (iface[0].get()[0] != 21L) return 18;

  tuple[U, long] ut;
  ut[0].whole = 0x1122334455667788L;
  if ((long)ut[0].first != 0x88L) return 19;

  tuple[int, int] t = (1, 2);
  tuple[int, int]* pt = &t;
  if (pt[0][1] != 2) return 20;
  if ((long)(pt + 1) - (long)pt != 16L) return 21;
  return 0;
}
`;

const pieSource = `#VERSION 2
deRfun main(): int {
  tuple[int, long] t = (4, 5L);
  Option[long] o = some(9L);
  if (t[0] != 4 || t[1] != 5L || !o.isSome() || o.unwrap() != 9L) return 1;
  return 0;
}
`;

const linkHeader = `using LinkT = tuple[long, int];
deRfun sumLinkT(LinkT t): long;
`;
const linkLibSource = `#VERSION 2
import tup_link;
export deRfun sumLinkT(tuple[long, int] t): long { return t[0] + (long)t[1]; }
`;
const linkMainSource = `#VERSION 2
import tup_link;
deRfun main(): int {
  LinkT t = (40L, 2);
  if (sumLinkT(t) != 42L) return 1;
  return 0;
}
`;

const negatives = [
  ["tuple_one", "#VERSION 2\ndeRfun main(): int { tuple[int] t; return 0; }\n", /tuple 至少需要两个元素类型/],
  ["tuple_empty", "#VERSION 2\ndeRfun main(): int { tuple[] t; return 0; }\n", /tuple 缺少类型参数/],
  ["option_arity", "#VERSION 2\ndeRfun main(): int { Option[int, long] o; return 0; }\n", /Option 需要且只接受一个类型参数/],
  ["result_arity", "#VERSION 2\ndeRfun main(): int { Result[int] r; return 0; }\n", /Result 需要且只接受两个类型参数/],
  ["tuple_trailing", "#VERSION 2\ndeRfun main(): int { var[tuple[int,int]] t = (1, 2,); return 0; }\n", /元组字面量缺少元素/],
  ["tuple_paren_not_tuple", "#VERSION 2\ndeRfun main(): int { tuple[int,int] t = (1); return 0; }\n", /值类型初值类型不匹配/],
  ["tuple_index_var", "#VERSION 2\ndeRfun main(): int { tuple[int,int] t = (1,2); int i = 0; return t[i]; }\n", /元组下标必须是编译期常量/],
  ["tuple_index_negative", "#VERSION 2\ndeRfun main(): int { tuple[int,int] t = (1,2); return t[-1]; }\n", /元组下标不能为负/],
  ["tuple_index_oob", "#VERSION 2\ndeRfun main(): int { tuple[int,int] t = (1,2); return t[2]; }\n", /元组下标越界/],
  ["tuple_index_string", "#VERSION 2\ndeRfun main(): int { tuple[int,int] t = (1,2); return t[\"x\"]; }\n", /元组下标必须是整数常量/],
  ["tuple_member_direct", "#VERSION 2\ndeRfun main(): int { tuple[int,int] t = (1,2); return t.a; }\n", /元组不能直接访问成员/],
  ["tuple_compare", "#VERSION 2\ndeRfun main(): int { tuple[int,int] a = (1,2); tuple[int,int] b = (1,2); return a == b; }\n", /元组不能直接比较/],
  ["tuple_type_mismatch", "#VERSION 2\ndeRfun main(): int { tuple[int,long] t = (1, 2); return 0; }\n", /值类型初值类型不匹配/],
  ["tuple_assign_mismatch", "#VERSION 2\ndeRfun main(): int { tuple[int,long] t = (1, 2L); tuple[int,int] u = (1,2); t = u; return 0; }\n", /值类型赋值类型不一致/],
  ["tuple_void_element", "#VERSION 2\ndeRfun main(): int { tuple[int, void] t; return 0; }\n", /类型实参不能是 void/],
  ["tuple_undefined_element", "#VERSION 2\ndeRfun main(): int { tuple[int, long] t = (1, undefined); return 0; }\n", /undefined 不能作为元组\/Option\/Result 元素/],
  ["tuple_null_element", "#VERSION 2\ndeRfun main(): int { tuple[int, long] t = (1, null); return 0; }\n", /null 需要显式类型/],
  ["tuple_class_field", "#VERSION 2\nclass C { tuple[int,int] t; }\ndeRfun main(): int { return 0; }\n", /类字段不能内嵌结构体/],
  ["tuple_packed_field", "#VERSION 2\n@Packed struct P { tuple[int,int] t; }\ndeRfun main(): int { return 0; }\n", /packed 结构体的字段只能是标量/],
  ["tuple_union_member", "#VERSION 2\nunion U { tuple[int,int] t; }\ndeRfun main(): int { return 0; }\n", /union 成员只能是无析构的值类型/],
  ["tuple_legacy_float32", "#VERSION 2\ndeRfun main(): int { tuple[float32, int] t; return 0; }\n", /float32 只在 ZCP3\/ZBIN 后端支持/, ["--legacy"]],
  ["tuple_legacy_long_double", "#VERSION 2\ndeRfun main(): int { tuple[long double, int] t; return 0; }\n", /long double 只在 ZCP3\/ZBIN 后端支持/, ["--legacy"]],
  ["tuple_legacy_interface_return", "#VERSION 2\ninterface I { deRfun get(): tuple[long, int]; }\nclass C implements I { deRfun get(): tuple[long, int] { return (1L, 2); } }\ndeRfun main(): int { return 0; }\n", /接口方法不能返回结构体/, ["--legacy"]],
  ["tuple_legacy_fn_signature", "#VERSION 2\ndeRfun f(tuple[long, int] t): long { return t[0]; }\ndeRfun main(): int { var[fn(tuple[long, int]): long] p = &f; return 0; }\n", /fn 的签名只接受单字类型/, ["--legacy"]],
  ["tuple_legacy_closure", "#VERSION 2\ndeRfun main(): int { closure(tuple[int,int]): int c = lambda(tuple[int,int] t): int { return t[0]; }; return 0; }\n", /闭包.*只在 ZCP3\/ZBIN 后端支持/, ["--legacy"]],
  ["destructure_non_tuple", "#VERSION 2\ndeRfun main(): int { var (a, b) = 7L; return 0; }\n", /元组解构右侧必须是 tuple 值/],
  ["destructure_arity", "#VERSION 2\ndeRfun main(): int { var (a, b) = (1, 2L, 3); return 0; }\n", /元组解构数量不匹配/],
  ["destructure_duplicate", "#VERSION 2\ndeRfun main(): int { var (a, a) = (1, 2); return 0; }\n", /元组解构变量重复/],
  ["destructure_single", "#VERSION 2\ndeRfun main(): int { var (a) = (1, 2); return 0; }\n", /元组解构至少需要两个变量/],
  ["destructure_static", "#VERSION 2\ndeRfun main(): int { static var (a, b) = (1, 2); return 0; }\n", /static 不支持元组解构/],
  ["destructure_missing_name", "#VERSION 2\ndeRfun main(): int { var (a,) = (1, 2); return 0; }\n", /元组解构缺少变量名/],
];

try {
  /* Both backends: aggregate tuple fixture + determinism + debug sidecar. */
  write("both.obr", bothSource);
  const za = compile(["both.obr"], ["-zbin", "-debug"], "tuple-z-a", 0, "tuple-z-a.zbin");
  const zb = compile(["both.obr"], ["-zbin", "-debug"], "tuple-z-b", 0, "tuple-z-b.zbin");
  assert.deepEqual(fs.readFileSync(za.output), fs.readFileSync(zb.output), "tuple ZBIN deterministic");
  const zdebug = fs.readFileSync(`${za.output}.debug`, "utf8");
  assert.ok(zdebug.startsWith("obr-zbin-debug 1\n"), "tuple ZCP3 debug header");
  assert.ok(zdebug.includes("main"), "tuple ZCP3 debug records main");
  assert.equal(runZcp3(za.output, "tuple both ZCP3"), 0n, "tuple both fixture returns 0 on ZCP3");

  const la = compile(["both.obr"], ["--legacy", "-debug"], "tuple-l-a", 0, "tuple-l-a.bin");
  const lb = compile(["both.obr"], ["--legacy", "-debug"], "tuple-l-b", 0, "tuple-l-b.bin");
  assert.deepEqual(fs.readFileSync(la.output), fs.readFileSync(lb.output), "tuple ZNB1 deterministic");
  assert.ok(fs.readFileSync(`${la.output}.debug`, "utf8").startsWith("obr-debug 2\n"), "tuple legacy debug header");
  assert.equal(runLegacy(la.output, "tuple both legacy"), 0n, "tuple both fixture returns 0 on legacy");

  /* ZCP3-only payload/ABI fixture + -pie + driver. */
  write("zcp3.obr", zcp3Source);
  const zcp3 = compile(["zcp3.obr"], ["-zbin"], "tuple-zcp3", 0, "tuple-zcp3.zbin");
  assert.equal(runZcp3(zcp3.output, "tuple zcp3"), 0n, "ZCP3 tuple payload fixture returns 0");
  write("pie.obr", pieSource);
  const pie = compile(["pie.obr"], ["-zbin", "-pie"], "tuple-pie", 0, "tuple-pie.zbin");
  assert.equal(runZcp3(pie.output, "tuple -pie"), 0n);
  const pieLegacy = compile(["pie.obr"], ["--legacy", "-debug"], "tuple-pie-l", 0, "tuple-pie-l.bin");
  assert.equal(runLegacy(pieLegacy.output, "tuple -pie legacy"), 0n);
  const driver = compile(["pie.obr"], ["-zbin", "-driver"], "tuple-driver", 0, "tuple-driver.zbin");
  const driverBytes = fs.readFileSync(driver.output);
  assert.equal(driverBytes.subarray(0, 4).toString("ascii"), "ZBIN");
  assert.equal(driverBytes.readUInt16LE(6), 3, "tuple driver kind=3");

  /* Object -> archive -> link on ZCP3 and legacy with .mr tuple alias. */
  write("tup_link.mr", linkHeader);
  write("tup_lib.obr", linkLibSource);
  write("tup_main.obr", linkMainSource);
  compile(["tup_lib.obr"], ["-zbin", "-c"], "tup_lib", 0, "tup_lib.zlo");
  compile(["tup_main.obr"], ["-zbin", "-c"], "tup_main", 0, "tup_main.zlo");
  runTool(archiver, ["r", "tup_link.zla", "tup_lib.zlo", "--zbin", "--sort", "name"], 0, "obrar tuple zbin");
  runTool(linker, ["tup_main.zlo", "tup_link.zla", "-zbin", "--entry", "main", "--stack", "65536", "-o", "tup-linked.zbin"], 0, "obrld tuple zbin");
  assert.equal(runZcp3(path.join(work, "tup-linked.zbin"), "tuple linked zcp3"), 0n);
  compile(["tup_lib.obr"], ["--legacy", "-c"], "tup_lib_l", 0, "tup_lib_l.zlo");
  compile(["tup_main.obr"], ["--legacy", "-c"], "tup_main_l", 0, "tup_main_l.zlo");
  runTool(archiver, ["r", "tup_link_l.zla", "tup_lib_l.zlo", "--legacy"], 0, "obrar tuple legacy");
  runTool(linker, ["tup_main_l.zlo", "tup_link_l.zla", "--legacy", "-o", "tup-linked-legacy.bin"], 0, "obrld tuple legacy");
  assert.equal(runLegacy(path.join(work, "tup-linked-legacy.bin"), "tuple linked legacy"), 0n);

  for (const [name, source, pattern, flags] of negatives) {
    compileNegative(`tuple-neg-${name}`, source, pattern, flags ?? ["-zbin"]);
  }

  console.log(
    `obr-tuples: heterogeneous/nested/layout/value copies, index/compound/out-ref/address, ` +
      `structs/collections/generics/aliases/namespace/fn/closure/interface, ` +
      `object/archive/link/pie/driver/debug/determinism, ${negatives.length} diagnostics ok`,
  );
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
