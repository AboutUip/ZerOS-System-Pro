/**
 * Batch 3B direction C: SIMD/vector value type vector[T, N].
 *
 * Covers scalar element kinds byte/boolean/short/ushort/int/uint/long/ulong/
 * usize/isize/char/float32/float/double and N=2..16, contiguous lane layout
 * with stride/sizeof/alignof, element-list and broadcast construction,
 * read/write/compound/++/--/out/ref/address/span interop, runtime bounds
 * failure code=1, element-wise + - * / bitwise & | ^ ~ unary minus, boolean
 * ==/!= semantics, value copies/params/returns/struct fields/fixed arrays/
 * heap arrays/lists/maps/tuples/Option/generics/aliases/namespace/fn/closure/
 * interface, ZCP3 32-bit-lane vector block instruction path for int/uint
 * add/sub/mul/xor (N=2..16), object/archive/link/determinism/debug sidecar,
 * unhandled bounds halt, located negatives and legacy rejections.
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
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "obr-vector-"));

const { outputFiles } = await build({
  stdin: {
    contents: `
      import { ZerOS as Zbin } from "./Native/ZbinRuntime";
      export const ZbinRuntime = Zbin.Hardware.Cpu.ZbinRuntime;
    `,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "obr-vector-runtime.ts",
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

function write(relative, text) {
  const file = path.join(work, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
  return file;
}
function compileSource(source, extra, name, expectedStatus = 0, outputName = `${name}.out`) {
  const sourcePath = write(`${name}.obr`, source);
  const output = path.join(work, outputName);
  const args = [sourcePath, ...extra, "-I", work, "-I", libInclude, "-I", memoryInclude, "-o", output];
  const result = spawnSync(compiler, args, {
    cwd: work,
    encoding: "utf8",
    windowsHide: true,
    timeout: 120000,
  });
  assert.equal(result.status, expectedStatus, `${name}: status ${result.status}\n${result.stdout}\n${result.stderr}`);
  if (expectedStatus !== 0) assert.equal(fs.existsSync(output), false, `${name}: failed compile writes no output`);
  return { output, result };
}
function runZcp3Raw(file, label) {
  const bytes = fs.readFileSync(file);
  assert.equal(bytes.subarray(0, 4).toString("ascii"), "ZBIN", `${label}: ZBIN magic`);
  const runtime = new ZbinRuntime();
  const installed = runtime.loadExecutable(bytes, { sourceFile: path.basename(file) });
  let result;
  for (let slice = 0; slice < 128; slice += 1) {
    result = installed.core.runSlice(2_000_000);
    if (result.kind !== "yield") break;
  }
  return { core: installed.core, result };
}
function runZcp3(file, label) {
  const run = runZcp3Raw(file, label);
  assert.equal(run.result.kind, "halt", `${label}: did not halt: ${JSON.stringify(run.result.fault, (k, v) => typeof v === "bigint" ? v.toString() : v)}`);
  return run.core.getRegister(0);
}
function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function compileNegative(name, source, pattern, flags = ["-zbin"]) {
  const compiled = compileSource(source, flags, name, 1, `${name}.bad`);
  const text = `${compiled.result.stdout}\n${compiled.result.stderr}`;
  assert.match(text, pattern, `${name}: expected diagnostic ${pattern}\n${text}`);
  assert.match(
    text,
    new RegExp(`${escapeRegex(name)}\\.obr(?::\\s*line\\s*|:)\\d+:`),
    `${name}: diagnostic must carry file:line\n${text}`,
  );
  return text;
}

const source = `#VERSION 2
using VI = vector[int, 4];
using V2 = vector[int, 2];
namespace ns {
  using NV = vector[int, 2];
  deRfun pair(int a, int b): NV { return vector[int, 2](a, b); }
}
struct Holder { VI v; long tag; }
deRfun idv[V](V x): V { return x; }
deRfun idvn(VI x): long { return 1L; }
deRfun idvn(V2 x): long { return 2L; }
deRfun sumv(VI v): long {
  long s = 0L;
  for (int i = 0; i < 4; i++) s += (long)v[i];
  return s;
}
deRfun makev(int base): VI {
  return vector[int, 4](base, base + 1, base + 2, base + 3);
}
deRfun mutatev(VI v): VI {
  v[0] = 99;
  return v;
}
deRfun bump(ref int x): void { x += 5; }
deRfun setout(out int x): void { x = 42; }
deRfun pick(VI v): VI { return v; }
deRfun callfn(fn(VI):VI f, VI v): VI { return f(v); }
deRfun wrap(VI v): tuple[VI, long] { return (v, 7L); }
interface Maker { deRfun get(): VI; }
class Impl implements Maker {
  deRfun Impl(): void { }
  deRfun get(): VI { return vector[int, 4](1, 2, 3, 4); }
}
@Fails deRfun at(array[VI, 2] a, long i): VI { return a[i]; }
@Fails deRfun elemAt(VI v, long i): int { return v[i]; }
deRfun main(): int {
  VI a = vector[int, 4](1, 2, 3, 4);
  if (length(a) != 4) return 1;
  const int LEN = length(a);
  if (LEN != 4) return 2;
  if (a[0] != 1 || a[1] != 2 || a[2] != 3 || a[3] != 4) return 3;
  VI b = makev(10);
  if (b[0] != 10 || b[3] != 13) return 4;
  if (sumv(a) != 10L) return 5;
  if (sumv(makev(1)) != 10L) return 6;
  vector[int, 7] bc = vector[int, 7](5);
  if (length(bc) != 7 || bc[0] != 5 || bc[6] != 5) return 7;
  /* ZCP3 32-bit lane vector block instruction path: int add/sub/mul/xor */
  VI c = a + b;
  if (c[0] != 11 || c[1] != 13 || c[2] != 15 || c[3] != 17) return 8;
  VI d = b - a;
  if (d[0] != 9 || d[3] != 9) return 9;
  VI e = a * b;
  if (e[0] != 10 || e[1] != 22 || e[2] != 36 || e[3] != 52) return 10;
  VI bx = vector[int, 4](7, 7, 7, 7) ^ vector[int, 4](1, 2, 3, 4);
  if (bx[0] != 6 || bx[1] != 5 || bx[2] != 4 || bx[3] != 3) return 11;
  VI bo = vector[int, 4](1, 2, 4, 8) | vector[int, 4](8, 4, 2, 1);
  if (bo[0] != 9 || bo[1] != 6 || bo[2] != 6 || bo[3] != 9) return 12;
  VI ba = vector[int, 4](7, 6, 5, 4) & vector[int, 4](3, 3, 3, 3);
  if (ba[0] != 3 || ba[1] != 2 || ba[2] != 1 || ba[3] != 0) return 13;
  VI bn = ~vector[int, 4](0, 0, 0, 0);
  if (bn[0] != -1) return 14;
  VI g = vector[int, 4](-1, -2, -3, -4);
  VI u = -g;
  if (u[0] != 1 || u[3] != 4) return 15;
  VI f = b / a;
  if (f[0] != 10 || f[1] != 5 || f[2] != 4 || f[3] != 3) return 16;
  VI alias = a;
  alias = alias + alias;
  if (alias[0] != 2 || alias[3] != 8) return 17;
  /* value semantics */
  VI cp = b;
  cp[2] = 99;
  if (b[2] != 12) return 18;
  cp += a;
  if (cp[0] != 11 || cp[2] != 102) return 19;
  cp -= a;
  if (cp[0] != 10 || cp[1] != 11 || cp[2] != 99 || cp[3] != 13) return 20;
  cp *= vector[int, 4](2, 2, 2, 2);
  if (cp[1] != 22 || cp[2] != 198) return 21;
  cp /= vector[int, 4](1, 2, 2, 1);
  if (cp[0] != 20 || cp[1] != 11 || cp[2] != 99 || cp[3] != 26) return 22;
  VI mut = mutatev(a);
  if (mut[0] != 99 || a[0] != 1) return 23;
  int elem = a[0];
  a[0] += 9;
  if (a[0] != 10) return 24;
  a[0]++;
  if (a[0] != 11) return 25;
  a[0]--;
  if (a[0] != 10) return 26;
  a[0] = elem;
  bump(a[1]);
  if (a[1] != 7) return 27;
  setout(a[2]);
  if (a[2] != 42) return 28;
  int* ptr = &a[0];
  if (ptr[0] != 1 || ptr[3] != 4) return 29;
  span[int] sp = span[int](&a[0], 4L);
  if (sp[2] != 42 || sp.count != 4L) return 30;
  /* comparison returns boolean; NaN false; != inverted */
  if (!(a == vector[int, 4](1, 7, 42, 4))) return 31;
  if (a != vector[int, 4](1, 7, 42, 4)) return 32;
  if (a == b) return 33;
  if (!(a != b)) return 34;
  /* uint vector hardware path */
  vector[uint, 3] ua = vector[uint, 3](4294967295U, 1U, 2U);
  vector[uint, 3] ub = vector[uint, 3](1U, 2U, 3U);
  vector[uint, 3] uc = ua + ub;
  if (uc[0] != 0U || uc[1] != 3U || uc[2] != 5U) return 35;
  uc = ua - ub;
  if (uc[0] != 4294967294U || uc[1] != 4294967295U) return 36;
  uc = ua * ub;
  if (uc[0] != 4294967295U || uc[2] != 6U) return 37;
  uc = ua ^ ub;
  if (uc[0] != 4294967294U || uc[2] != 1U) return 38;
  vector[int, 3] wrapv = vector[int, 3](2147483647, 1, 2);
  vector[int, 3] wrapv2 = wrapv + vector[int, 3](1, 1, 1);
  if (wrapv2[0] != (-2147483647 - 1) || wrapv2[1] != 2) return 39;
  vector[int, 2] two = vector[int, 2](1, 2);
  vector[int, 16] big = vector[int, 16](3);
  if (two[1] != 2 || big[15] != 3 || length(big) != 16) return 40;
  /* other element types */
  if (sizeof(VI) != 128L || alignof(VI) != 32L) return 41;
  if (sizeof(vector[byte, 5]) != 64L || sizeof(vector[long, 3]) != 192L) return 42;
  if (sizeof(vector[float32, 3]) != 128L || sizeof(vector[double, 2]) != 128L) return 43;
  vector[byte, 2] bv = vector[byte, 2]((byte)200, (byte)1);
  if (bv[0] != (byte)200 || bv[1] != (byte)1) return 44;
  vector[boolean, 2] boolv = vector[boolean, 2](true, false);
  if (!boolv[0] || boolv[1] || !(boolv == boolv)) return 45;
  vector[short, 3] sv = vector[short, 3](1, -2, 3);
  if (sv[1] != (short)-2) return 46;
  vector[ushort, 2] usv = vector[ushort, 2]((ushort)40000, (ushort)1);
  if (usv[0] != (ushort)40000) return 47;
  vector[long, 2] lv = vector[long, 2](10000000000L, 3L);
  if (lv[0] != 10000000000L) return 48;
  vector[ulong, 2] ulv = vector[ulong, 2](18000000000000000000UL, 1UL);
  if (ulv[0] != 18000000000000000000UL) return 49;
  vector[isize, 2] isv = vector[isize, 2](7L, -8L);
  if (isv[1] != -8L) return 50;
  vector[usize, 2] uszv = vector[usize, 2](9UL, 10UL);
  if (uszv[1] != 10UL) return 51;
  vector[char, 2] cv = vector[char, 2]('a', 'b');
  if (cv[0] != 'a' || cv[1] != 'b' || !(cv == cv)) return 52;
  vector[float32, 2] fv = vector[float32, 2](1.5F32, -2.5F32);
  if (fv[0] + fv[1] != -1.0F32) return 53;
  vector[float, 2] flv = vector[float, 2](1.5, 2.5);
  if ((flv * vector[float, 2](2.0, 2.0))[1] != 5.0) return 54;
  vector[double, 2] dv = vector[double, 2](1.5D, 2.5D);
  if ((dv / vector[double, 2](1.0D, 2.0D))[1] != 1.25D) return 55;
  vector[double, 2] dvn = vector[double, 2](0.0D / 0.0D, 1.0D);
  if (dvn == dvn || !(dvn != dvn)) return 56;
  /* struct field, fixed array, collections, tuple, Option, generics, aliases */
  Holder h;
  h.v = a;
  h.tag = 9L;
  if (h.v[1] != 7 || h.tag != 9L) return 57;
  Holder hc = h;
  hc.v[1] = 88;
  if (h.v[1] != 7) return 58;
  setout(h.v[0]);
  if (h.v[0] != 42) return 59;
  array[VI, 2] fa;
  fa[0] = a;
  fa[1] = b;
  if (fa[1][3] != 13 || sizeof(array[VI, 2]) != 256L) return 60;
  int caught = 0;
  try { at(fa, 2L); } catch (fail e) { if (e.code != 1L) return 61; caught++; }
  try { at(fa, -1L); } catch (fail e) { if (e.code != 1L) return 62; caught++; }
  try { elemAt(a, 4L); } catch (fail e) { if (e.code != 1L) return 63; caught++; }
  try { int bad = a[4]; } catch (fail e) { if (e.code != 1L) return 64; caught++; }
  try { int bad = a[-1]; } catch (fail e) { if (e.code != 1L) return 65; caught++; }
  if (caught != 5) return 66;
  if (elemAt(a, 0L) != 1 || elemAt(a, 3L) != 4) return 67;
  array[VI] arr = new array[VI](2);
  arr[0] = a;
  arr[1] = vector[int, 4](5, 6, 7, 8);
  if (arr[1][3] != 8) return 68;
  list[VI] ls = new list[VI]();
  ls.push(a);
  ls.push(arr[1]);
  if (ls[1][2] != 7) return 69;
  VI popped = ls.pop();
  if (popped[3] != 8) return 70;
  map[string, VI] mp = new map[string, VI]();
  mp.put("k", a);
  if (mp.get("k")[1] != 7 || mp["k"][3] != 4) return 71;
  tuple[VI, long] tup = wrap(a);
  if (tup[0][2] != 42 || tup[1] != 7L || sizeof(tuple[VI, long]) != 192L) return 72;
  Option[VI] op = Option[VI]::Some(a);
  if (!op.isSome() || op.unwrap()[1] != 7 || op.unwrapOr(b)[3] != 4) return 73;
  VI gen = idv[VI](a);
  if (gen[1] != 7) return 74;
  ns::NV nv = ns::pair(9, 10);
  if (nv[1] != 10) return 75;
  fn(VI):VI fp = &pick;
  if (callfn(fp, a)[2] != 42) return 76;
  VI captured = vector[int, 4](1, 1, 1, 1);
  closure(VI):VI cl = lambda(VI v): VI { return v + captured; };
  if (cl(a)[0] != 2 || cl(a)[3] != 5) return 77;
  Maker mk = new Impl();
  if (mk.get()[2] != 3) return 78;
  if (idvn(a) != 1L || idvn(two) != 2L) return 79;
  h.v += vector[int, 4](1, 1, 1, 1);
  if (h.v[0] != 43 || h.v[3] != 5) return 80;
  return 0;
}
`;

const unhandledSource = `#VERSION 2
deRfun main(): int {
  vector[int, 2] v = vector[int, 2](1, 2);
  return v[2];
}
`;

const linkHeader = `deRfun sumVec(vector[int, 4] v): long;
`;
const linkLib = `#VERSION 2
import vec_link;
export deRfun sumVec(vector[int, 4] v): long {
  return (long)v[0] + (long)v[1] + (long)v[2] + (long)v[3];
}
`;
const linkMain = `#VERSION 2
import vec_link;
deRfun main(): int {
  if (sumVec(vector[int, 4](4, 5, 6, 7)) != 22L) return 1;
  return 0;
}
`;

const negatives = [
  ["n-one", "#VERSION 2\ndeRfun main(): int { vector[int, 1] v; return 0; }\n", /vector 长度 N 必须在 2\.\.16 之间/],
  ["n-seventeen", "#VERSION 2\ndeRfun main(): int { vector[int, 17] v; return 0; }\n", /vector 长度 N 必须在 2\.\.16 之间/],
  ["n-zero", "#VERSION 2\ndeRfun main(): int { vector[int, 0] v; return 0; }\n", /vector 长度必须是正整数常量/],
  ["n-negative", "#VERSION 2\ndeRfun main(): int { vector[int, -2] v; return 0; }\n", /vector 长度必须是正整数常量/],
  ["n-ident", "#VERSION 2\ndeRfun main(): int { int n = 2; vector[int, n] v; return 0; }\n", /vector 长度必须是正整数常量/],
  ["n-three-args", "#VERSION 2\ndeRfun main(): int { vector[int, 2, 3] v; return 0; }\n", /vector 只接受 vector\[T, N\] 两个类型实参|vector 缺少/],
  ["elem-string", "#VERSION 2\ndeRfun main(): int { vector[string, 2] v; return 0; }\n", /vector 元素类型只接受固定宽度标量/],
  ["elem-longdouble", "#VERSION 2\ndeRfun main(): int { vector[long double, 2] v; return 0; }\n", /vector 元素类型只接受固定宽度标量/],
  ["elem-struct", "#VERSION 2\nstruct P { int x; }\ndeRfun main(): int { vector[P, 2] v; return 0; }\n", /vector 元素类型只接受固定宽度标量/],
  ["elem-fixed", "#VERSION 2\ndeRfun main(): int { vector[fixed[16], 2] v; return 0; }\n", /vector 元素类型只接受固定宽度标量/],
  ["elem-complex", "#VERSION 2\ndeRfun main(): int { vector[complex[double], 2] v; return 0; }\n", /vector 元素类型只接受固定宽度标量/],
  ["elem-vector", "#VERSION 2\ndeRfun main(): int { vector[vector[int, 2], 2] v; return 0; }\n", /vector 元素类型只接受固定宽度标量/],
  ["elem-pointer", "#VERSION 2\ndeRfun main(): int { vector[int*, 2] v; return 0; }\n", /vector 元素类型只接受固定宽度标量/],
  ["ctor-empty", "#VERSION 2\ndeRfun main(): int { vector[int, 2] v = vector[int, 2](); return 0; }\n", /vector\[T, N\] 构造至少需要一个实参/],
  ["ctor-count", "#VERSION 2\ndeRfun main(): int { vector[int, 2] v = vector[int, 2](1, 2, 3); return 0; }\n", /vector\[T, N\] 构造需要 N=2 个元素实参/],
  ["ctor-arg-struct", "#VERSION 2\nstruct P { int x; }\ndeRfun main(): int { P p; vector[P, 2] v; return 0; }\n", /vector 元素类型只接受固定宽度标量/],
  ["mix-scalar-add", "#VERSION 2\ndeRfun main(): int { vector[int, 2] v = vector[int, 2](1, 2); vector[int, 2] w = v + 1; return 0; }\n", /向量不能和标量隐式混算/],
  ["mix-n", "#VERSION 2\ndeRfun main(): int { vector[int, 2] a = vector[int, 2](1, 2); vector[int, 3] b = vector[int, 3](1, 2, 3); vector[int, 3] c = a + b; return 0; }\n", /向量运算两侧的 T,N 必须完全相同/],
  ["mix-t", "#VERSION 2\ndeRfun main(): int { vector[int, 2] a = vector[int, 2](1, 2); vector[uint, 2] b = vector[uint, 2](1U, 2U); if (a == b) return 0; return 1; }\n", /向量运算两侧的 T,N 必须完全相同/],
  ["relational", "#VERSION 2\ndeRfun main(): int { vector[int, 2] a = vector[int, 2](1, 2); if (a < a) return 0; return 1; }\n", /向量不支持关系比较/],
  ["percent", "#VERSION 2\ndeRfun main(): int { vector[int, 2] a = vector[int, 2](1, 2); vector[int, 2] b = a % a; return 0; }\n", /向量不支持 % 运算/],
  ["shift", "#VERSION 2\ndeRfun main(): int { vector[int, 2] a = vector[int, 2](1, 2); vector[int, 2] b = a << a; return 0; }\n", /向量不支持移位运算/],
  ["char-arithmetic", "#VERSION 2\ndeRfun main(): int { vector[char, 2] a = vector[char, 2]('a', 'b'); vector[char, 2] b = a + a; return 0; }\n", /向量算术运算需要数值元素类型/],
  ["char-bitwise", "#VERSION 2\ndeRfun main(): int { vector[char, 2] a = vector[char, 2]('a', 'b'); vector[char, 2] b = ~a; return 0; }\n", /向量 ~ 只支持整数元素类型/],
  ["bool-arithmetic", "#VERSION 2\ndeRfun main(): int { vector[boolean, 2] a = vector[boolean, 2](true, false); vector[boolean, 2] b = a + a; return 0; }\n", /向量算术运算需要数值元素类型/],
  ["float-bitwise", "#VERSION 2\ndeRfun main(): int { vector[double, 2] a = vector[double, 2](1.0D, 2.0D); vector[double, 2] b = a & a; return 0; }\n", /向量位运算只支持整数元素类型/],
  ["assign-mismatch", "#VERSION 2\ndeRfun main(): int { vector[int, 2] a = vector[int, 2](1, 2); vector[int, 3] b = vector[int, 3](1, 2, 3); a = b; return 0; }\n", /向量赋值必须是相同的 vector\[T, N\] 类型/],
  ["compound-mismatch", "#VERSION 2\ndeRfun main(): int { vector[int, 2] a = vector[int, 2](1, 2); vector[int, 3] b = vector[int, 3](1, 2, 3); a += b; return 0; }\n", /向量赋值必须是相同的 vector\[T, N\] 类型/],
  ["unary-plus-bad", "#VERSION 2\ndeRfun main(): int { vector[char, 2] a = vector[char, 2]('a', 'b'); vector[char, 2] b = -a; return 0; }\n", /向量一元 \+\/- 需要数值元素类型/],
  ["index-float", "#VERSION 2\ndeRfun main(): int { vector[int, 2] a = vector[int, 2](1, 2); int x = a[1.5D]; return 0; }\n", /下标/],
  ["inc", "#VERSION 2\ndeRfun main(): int { vector[int, 2] a = vector[int, 2](1, 2); a++; return 0; }\n", /向量不支持 \+\+ 和 --/],
  ["member", "#VERSION 2\ndeRfun main(): int { vector[int, 2] a = vector[int, 2](1, 2); int x = a.length; return 0; }\n", /向量没有成员/],
  ["method", "#VERSION 2\ndeRfun main(): int { vector[int, 2] a = vector[int, 2](1, 2); a.foo(); return 0; }\n", /向量没有成员方法/],
  ["whole-address", "#VERSION 2\ndeRfun main(): int { vector[int, 2] a = vector[int, 2](1, 2); long* p = (long*)&a; return 0; }\n", /向量不能整体取址/],
  ["cast", "#VERSION 2\ndeRfun main(): int { vector[int, 2] a = vector[int, 2](1, 2); vector[int, 2] b = (vector[int, 2])a; return 0; }\n", /向量不能显式转换/],
  ["new", "#VERSION 2\ndeRfun main(): int { vector[int, 2] a = new vector[int, 2](2); return 0; }\n", /缺少类型|向量是内联值类型，不能 new/],
  ["pointer-type", "#VERSION 2\ndeRfun main(): int { vector[int, 2]* p = null; return 0; }\n", /向量是内联值类型，不能写 \*/],
  ["span-element", "#VERSION 2\ndeRfun main(): int { span[vector[int, 2]] s = span[vector[int, 2]](0L, 1L); return 0; }\n", /span 的元素类型只接受|向量/],
  ["set-element", "#VERSION 2\ndeRfun main(): int { set[vector[int, 2]] s = new set[vector[int, 2]](); return 0; }\n", /set 的元素不能是向量/],
  ["map-key", "#VERSION 2\ndeRfun main(): int { map[vector[int, 2], long] m = new map[vector[int, 2], long](); return 0; }\n", /map 的键不能是向量/],
  ["class-field", "#VERSION 2\nclass C { vector[int, 2] v; }\ndeRfun main(): int { return 0; }\n", /类字段不能内嵌向量/],
  ["union-member", "#VERSION 2\nunion U { vector[int, 2] v; }\ndeRfun main(): int { return 0; }\n", /union 成员不能是向量/],
  ["packed-field", "#VERSION 2\n@Packed struct S { vector[byte, 2] v; }\ndeRfun main(): int { return 0; }\n", /packed 结构体不能内嵌向量/],
  ["static-local", "#VERSION 2\ndeRfun main(): int { static vector[int, 2] v; return 0; }\n", /向量不能是 static/],
  ["const-local", "#VERSION 2\ndeRfun main(): int { const vector[int, 2] v = vector[int, 2](1, 2); return 0; }\n", /向量不支持 const 变量/],
  ["condition", "#VERSION 2\ndeRfun main(): int { vector[int, 2] v = vector[int, 2](1, 2); if (v) return 1; return 0; }\n", /条件不能是向量值/],
  ["ternary", "#VERSION 2\ndeRfun main(): int { vector[int, 2] a = vector[int, 2](1, 2); vector[int, 2] b = true ? a : a; return 0; }\n", /三元表达式不能选向量值/],
  ["legacy-decl", "#VERSION 2\ndeRfun main(): int { vector[int, 2] v = vector[int, 2](1, 2); return 0; }\n", /向量 vector\[T, N\] 只在 ZCP3\/ZBIN 后端支持/, ["--legacy"]],
  ["legacy-param", "#VERSION 2\ndeRfun f(vector[int, 2] v): int { return v[0]; }\ndeRfun main(): int { return 0; }\n", /向量 vector\[T, N\] 只在 ZCP3\/ZBIN 后端支持/, ["--legacy"]],
  ["legacy-struct", "#VERSION 2\nstruct S { vector[int, 2] v; }\ndeRfun main(): int { return 0; }\n", /向量 vector\[T, N\] 只在 ZCP3\/ZBIN 后端支持/, ["--legacy"]],
  ["legacy-sizeof", "#VERSION 2\ndeRfun main(): int { long n = sizeof(vector[int, 2]); return 0; }\n", /向量 vector\[T, N\] 只在 ZCP3\/ZBIN 后端支持/, ["--legacy"]],
];

try {
  const first = compileSource(source, ["-zbin", "-debug"], "vector-a");
  const second = compileSource(source, ["-zbin", "-debug"], "vector-b");
  assert.deepEqual(fs.readFileSync(first.output), fs.readFileSync(second.output), "vector binary deterministic");
  const debugText = fs.readFileSync(`${first.output}.debug`, "utf8");
  assert.ok(debugText.startsWith("obr-zbin-debug 1\n"), "vector debug sidecar header");
  assert.ok(debugText.includes("main"), "vector debug sidecar records main");
  assert.equal(runZcp3(first.output, "vector fixture"), 0n, "vector fixture returns zero");

  const unhandled = compileSource(unhandledSource, ["-zbin"], "vector-unhandled");
  const unhandledRun = runZcp3Raw(unhandled.output, "vector unhandled bounds");
  assert.equal(unhandledRun.result.kind, "halt", "unhandled vector bounds halts");
  assert.equal(BigInt.asIntN(64, unhandledRun.core.getRegister(0)), -1n, "unhandled vector bounds r0=-1");

  const pieSource = `#VERSION 2
deRfun main(): int {
  vector[int, 4] a = vector[int, 4](1, 2, 3, 4);
  vector[int, 4] b = a + a;
  if (b[3] != 8) return 1;
  return 0;
}
`;
  const pie = compileSource(pieSource, ["-zbin", "-pie"], "vector-pie");
  assert.equal(runZcp3(pie.output, "vector -pie"), 0n, "vector fixture works with -pie");

  fs.writeFileSync(path.join(work, "vec_link.mr"), linkHeader, "utf8");
  compileSource(linkLib, ["-zbin", "-c"], "vec_link", 0, "vec_link.zlo");
  compileSource(linkMain, ["-zbin", "-c"], "vec_main", 0, "vec_main.zlo");
  const archiveResult = spawnSync(archiver, ["r", "vec_link.zla", "vec_link.zlo", "--zbin", "--sort", "name"], {
    cwd: work, encoding: "utf8", windowsHide: true, timeout: 120000,
  });
  assert.equal(archiveResult.status, 0, `obrar vector archive: ${archiveResult.stderr}`);
  const linkResult = spawnSync(linker, [
    "vec_main.zlo", "vec_link.zla", "-zbin", "--entry", "main", "--stack", "65536", "-o", "vector-linked.zbin",
  ], { cwd: work, encoding: "utf8", windowsHide: true, timeout: 120000 });
  assert.equal(linkResult.status, 0, `obrld vector archive failed: ${linkResult.stdout}\n${linkResult.stderr}`);
  assert.equal(runZcp3(path.join(work, "vector-linked.zbin"), "linked vector"), 0n);

  for (const [name, text, pattern, extra = ["-zbin"]] of negatives) {
    compileNegative(`vector-neg-${name}`, text, pattern, extra);
  }
  console.log(
    `obr-vector: multi-T/N layout/stride, construction/access/bounds, vector block instruction int/uint add/sub/mul/xor, ` +
      `element-wise arithmetic/bitwise/equality, value copies/aggregates/collections/generics/aliases/namespace/fn/closure/interface, ` +
      `object/archive/link/determinism, ${negatives.length} diagnostics ok`,
  );
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
