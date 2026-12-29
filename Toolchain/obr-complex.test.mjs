/**
 * Batch 3B direction A: complex value types.
 *
 * Covers complex[T] for float32/float/double/long double (true binary32/f64/f128
 * component semantics on ZCP3), explicit/inferred construction, re/im fields,
 * conj/real/imag methods, abs located limitation, arithmetic + - * / compound
 * assignment and unary minus, component-wise ==/!= (NaN/signed-zero rules),
 * robust scaled Smith division (NaN/Inf/zero/overflow), layout/ABI, struct
 * fields, arrays/lists/maps/tuples/Option/pointers/spans, generics, aliases,
 * namespace/using, fn/closure/interface signatures, object/archive/link,
 * determinism/debug sidecar and located negative/legacy diagnostics.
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
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "obr-complex-"));

const { outputFiles } = await build({
  stdin: {
    contents: `
      import { ZerOS as Zbin } from "./Native/ZbinRuntime";
      export const ZbinRuntime = Zbin.Hardware.Cpu.ZbinRuntime;
    `,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "obr-complex-runtime.ts",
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
  assert.equal(result.kind, "halt", `${label}: did not halt: ${JSON.stringify(result.fault, (k, v) => typeof v === "bigint" ? v.toString() : v)}`);
  return installed.core.getRegister(0);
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
using CF = complex[float32];
using CD = complex[double];
using CL = complex[long double];
namespace ns {
  using NZ = complex[double];
  deRfun addOne(NZ z): NZ { return z + complex[double](1.0D, 0.0D); }
}
struct Holder { CD z; long tag; }
deRfun idc[K](K x): K { return x; }
deRfun ov(CD z): double { return z.re + z.im; }
deRfun ov(CF z): float32 { return z.re + z.im; }
deRfun pick(CD z): CD { return z; }
deRfun callfn(fn(CD):CD f, CD z): CD { return f(z); }
deRfun mutate(ref CD z): void { z.re = z.re + 10.0D; z.im = z.im - 1.0D; }
deRfun wrap(CD z): tuple[CD, long] { return (z, 9L); }
interface Geter { deRfun get(): CD; }
class Impl implements Geter {
  deRfun Impl(): void { }
  deRfun get(): CD { return complex[double](4.0D, 5.0D); }
}
@Fails deRfun at(array[CD, 2] a, long i): CD { return a[i]; }
deRfun main(): int {
  CD a = complex[double](1.0D, 2.0D);
  if (a.re != 1.0D || a.im != 2.0D) return 1;
  CD b = complex(3.0D, -4.0D);
  if (b.re != 3.0D || b.im != -4.0D) return 2;
  CD single = complex[double](5.0D);
  if (single.re != 5.0D || single.im != 0.0D) return 3;
  CD fromCast = (CD)3.0D;
  if (fromCast.re != 3.0D || fromCast.im != 0.0D) return 4;
  double realPart = (double)b;
  if (realPart != 3.0D) return 5;
  long intPart = (long)complex[double](7.75D, 2.0D);
  if (intPart != 7L) return 6;
  CD sum = a + b;
  if (sum.re != 4.0D || sum.im != -2.0D) return 7;
  CD diff = a - b;
  if (diff.re != -2.0D || diff.im != 6.0D) return 8;
  CD prod = a * b;
  if (prod.re != 11.0D || prod.im != 2.0D) return 9;
  CD quot = a / b;
  if (quot.re < -0.21D || quot.re > -0.19D) return 10;
  if (quot.im < 0.39D || quot.im > 0.41D) return 11;
  CD neg = -a;
  if (neg.re != -1.0D || neg.im != -2.0D) return 12;
  CD plus = +a;
  if (plus.re != 1.0D) return 13;
  CD con = a.conj();
  if (con.re != 1.0D || con.im != -2.0D) return 14;
  if (a.real() != 1.0D || a.imag() != 2.0D) return 15;
  CD copy = a;
  copy += b;
  if (copy != sum) return 16;
  copy -= b;
  if (copy != a) return 17;
  copy *= b;
  if (copy != prod) return 18;
  copy /= b;
  if (copy.re < 0.99D || copy.re > 1.01D) return 19;
  if (copy.im < 1.99D || copy.im > 2.01D) return 20;
  a.re = 7.0D;
  if (a.real() != 7.0D) return 21;
  a.re = 1.0D;
  if (!(a == a) || (a == b) || !(a != b)) return 22;
  CD flipped = (CD)b.conj();
  if (flipped.re != 3.0D || flipped.im != 4.0D) return 23;
  if (sizeof(CF) != 128L || alignof(CF) != 32L) return 24;
  if (sizeof(CD) != 128L || alignof(CD) != 64L || sizeof(CL) != 256L) return 25;
  /* float32 true precision */
  CF fa = complex[float32](16777216.0F32, 0.0F32);
  CF fb = complex[float32](1.0F32, 0.0F32);
  CF fsum = fa + fb;
  if (fsum.re != 16777216.0F32) return 26;
  CF fm = complex[float32](1.5F32, -2.25F32) * complex[float32](2.0F32, 4.0F32);
  if (fm.re != 12.0F32 || fm.im != 1.5F32) return 27;
  CF fd = complex[float32](1.0F32, 2.0F32) / complex[float32](3.0F32, -4.0F32);
  if (fd.re > -0.19F32 || fd.re < -0.21F32) return 28;
  if (fd.im > 0.41F32 || fd.im < 0.39F32) return 29;
  if (ov(complex[float32](1.0F32, 2.0F32)) != 3.0F32) return 30;
  /* long double true precision */
  CL la = complex[long double](1.0LD, 0.0LD);
  CL lb = complex[long double](1e-30LD, 0.0LD);
  CL lsum = la + lb;
  if (lsum.re == 1.0LD) return 31;
  CL lm = complex[long double](1.0LD, 2.0LD) * complex[long double](3.0LD, -4.0LD);
  if (lm.re != 11.0LD || lm.im != 2.0LD) return 32;
  CL ld = complex[long double](1.0LD, 2.0LD) / complex[long double](3.0LD, -4.0LD);
  if (ld.re > -0.19LD || ld.re < -0.21LD) return 33;
  if (ld.im > 0.41LD || ld.im < 0.39LD) return 34;
  CL lcast = (CL)la;
  if (lcast.re != 1.0LD) return 35;
  CD dfromc = (CD)complex[float32](2.5F32, -1.5F32);
  if (dfromc.re != 2.5D || dfromc.im != -1.5D) return 36;
  /* float alias */
  complex[float] ff = complex[float](1.5, -0.5);
  complex[float] ff2 = ff * complex[float](2.0, 4.0);
  if (ff2.re != 5.0 || ff2.im != 5.0) return 37;
  /* NaN / Inf / signed zero / overflow-safe division */
  double zero = 0.0D;
  double inf = 1.0D / zero;
  CD nan = complex[double](zero / zero, 0.0D);
  if (nan == nan) return 38;
  if (!(nan != nan)) return 39;
  CD qzero = complex[double](1.0D, 2.0D) / complex[double](0.0D, 0.0D);
  if (qzero.re == qzero.re || qzero.im == qzero.im) return 40;
  CD big = complex[double](1e308D, 1e308D);
  CD qbig = big / big;
  if (qbig.re < 0.99D || qbig.re > 1.01D) return 41;
  if (qbig.im < -0.01D || qbig.im > 0.01D) return 42;
  CD qinf = complex[double](1.0D, 2.0D) / complex[double](inf, inf);
  if (qinf.re != 0.0D || qinf.im != 0.0D) return 43;
  CD qinf2 = complex[double](1.0D, 2.0D) / complex[double](inf, 0.0D);
  if (qinf2.re != 0.0D || qinf2.im != 0.0D) return 44;
  CD nanmul = nan * complex[double](1.0D, 1.0D);
  if (nanmul.re == nanmul.re) return 45;
  CD nz = complex[double](-0.0D, 0.0D);
  if (!(complex[double](0.0D, 0.0D) == nz)) return 46;
  CD lost = complex[double](1.0D, 2.0D) * complex[double](1.0D / zero, 0.0D);
  if (lost.re != inf) return 47;
  /* structure / container / aggregate integration */
  Holder h;
  h.z = a;
  h.tag = 7L;
  if (h.z.im != 2.0D || h.tag != 7L) return 48;
  Holder hcopy = h;
  hcopy.z.re = 99.0D;
  if (h.z.re != 1.0D) return 49;
  array[CD, 2] za;
  za[0] = a;
  za[1] = b;
  if (za[1].im != -4.0D || sizeof(array[CD, 2]) != 256L) return 50;
  int caught = 0;
  try { at(za, 2L); } catch (fail e) { if (e.code != 1L) return 51; caught++; }
  if (caught != 1) return 52;
  list[CD] ls = new list[CD]();
  ls.push(a);
  ls.push(b);
  if (ls[1].re != 3.0D) return 53;
  CD popped = ls.pop();
  if (popped.im != -4.0D) return 54;
  map[string, CD] mp = new map[string, CD]();
  mp.put("a", a);
  if (mp.get("a").im != 2.0D || mp["a"].re != 1.0D) return 55;
  tuple[CD, long] tup = wrap(a);
  if (tup[0].im != 2.0D || tup[1] != 9L) return 56;
  Option[CD] op = Option[CD]::Some(a);
  if (!op.isSome() || op.unwrap().re != 1.0D || op.unwrapOr(b).im != 2.0D) return 57;
  span[CD] sp = span[CD](&za[0], 2L);
  if (sp[1].re != 3.0D) return 58;
  CD* ptr = &za[0];
  if (ptr[0].re != 1.0D || ptr[1].im != -4.0D) return 59;
  CD gen = idc[CD](a);
  if (gen.im != 2.0D) return 60;
  CD nsres = ns::addOne(a);
  if (nsres.re != 2.0D) return 61;
  if (ov(a) != 3.0D) return 62;
  mutate(a);
  if (a.re != 11.0D || a.im != 1.0D) return 63;
  fn(CD):CD fp = &pick;
  if (callfn(fp, a).re != 11.0D) return 64;
  CD captured = complex[double](1.0D, 1.0D);
  closure(CD):CD cl = lambda(CD v): CD { return v + captured; };
  if (cl(a).im != 2.0D) return 65;
  Geter g = new Impl();
  if (g.get().re != 4.0D || g.get().im != 5.0D) return 66;
  CD ints = complex[double](1, 2);
  if (ints.re != 1.0D || ints.im != 2.0D) return 67;
  CD fieldEdit = complex[double](1.0D, 2.0D);
  fieldEdit.re += 1.0D;
  if (fieldEdit.re != 2.0D) return 68;
  CD inferOne = complex(5.0D);
  if (inferOne.re != 5.0D || inferOne.im != 0.0D) return 69;
  return 0;
}
`;

const linkHeader = `deRfun sumComplex(complex[double] z): double;
`;
const linkLib = `#VERSION 2
import cx_link;
export deRfun sumComplex(complex[double] z): double { return z.re + z.im; }
`;
const linkMain = `#VERSION 2
import cx_link;
deRfun main(): int {
  complex[double] z = complex[double](2.0D, 3.0D);
  if (sumComplex(z) != 5.0D) return 1;
  return 0;
}
`;

const negatives = [
  ["bad-elem-int", "#VERSION 2\ndeRfun main(): int { complex[int] z; return 0; }\n", /complex 只支持浮点分量类型/],
  ["bad-elem-string", "#VERSION 2\ndeRfun main(): int { complex[string] z; return 0; }\n", /complex 只支持浮点分量类型/],
  ["bad-arity-type", "#VERSION 2\ndeRfun main(): int { complex[double, double] z; return 0; }\n", /complex 需要且只接受一个类型参数/],
  ["bad-arity-ctor", "#VERSION 2\ndeRfun main(): int { complex[double] z = complex[double](1.0D, 2.0D, 3.0D); return 0; }\n", /complex\[T\]\(re, im\) 构造需要 1 或 2 个分量/],
  ["bad-infer-int", "#VERSION 2\ndeRfun main(): int { complex[double] z = complex(1, 2); return 0; }\n", /complex 类型推断需要浮点分量/],
  ["bad-infer-mixed", "#VERSION 2\ndeRfun main(): int { complex[double] z = complex(1.0D, 2.0F32); return 0; }\n", /complex 类型推断要求所有分量同类型/],
  ["bad-mix-real", "#VERSION 2\ndeRfun main(): int { complex[double] z = complex[double](1.0D, 2.0D); z = z + 1.0D; return 0; }\n", /complex 运算两侧必须是相同 T 的 complex\[T\]/],
  ["bad-mix-type", "#VERSION 2\ndeRfun main(): int { complex[double] a = complex[double](1.0D, 2.0D); complex[float32] b = complex[float32](1.0F32, 2.0F32); if (a == b) return 0; return 1; }\n", /complex 运算两侧必须是相同 T 的 complex\[T\]/],
  ["bad-op-mod", "#VERSION 2\ndeRfun main(): int { complex[double] a = complex[double](1.0D, 2.0D); complex[double] b = a % a; return 0; }\n", /complex 不支持这个二元运算/],
  ["bad-op-rel", "#VERSION 2\ndeRfun main(): int { complex[double] a = complex[double](1.0D, 2.0D); if (a < a) return 0; return 1; }\n", /complex 不支持这个二元运算/],
  ["bad-inc", "#VERSION 2\ndeRfun main(): int { complex[double] a = complex[double](1.0D, 2.0D); a++; return 0; }\n", /complex 不支持 \+\+ 和 --/],
  ["bad-abs-limit", "#VERSION 2\ndeRfun main(): int { complex[double] a = complex[double](1.0D, 2.0D); double x = a.abs(); return 0; }\n", /complex::abs 暂不支持/],
  ["bad-member", "#VERSION 2\ndeRfun main(): int { complex[double] a = complex[double](1.0D, 2.0D); double x = a.other; return 0; }\n", /complex 只有 re、im 分量字段/],
  ["bad-method", "#VERSION 2\ndeRfun main(): int { complex[double] a = complex[double](1.0D, 2.0D); a.foo(); return 0; }\n", /complex 只有 re、im 字段和 conj\(\)/],
  ["bad-field-compare", "#VERSION 2\ndeRfun main(): int { complex[double] a = complex[double](1.0D, 2.0D); complex[double] b = a; b = b; if (a == 1.0D) return 0; return 1; }\n", /complex 运算两侧必须是相同 T 的 complex\[T\]/],
  ["bad-packed-field", "#VERSION 2\n@Packed struct S { complex[double] z; }\ndeRfun main(): int { return 0; }\n", /packed 结构体的字段只能是标量/],
  ["bad-union-member", "#VERSION 2\nunion U { complex[double] z; }\ndeRfun main(): int { return 0; }\n", /union 成员只能是无析构的值类型/],
  ["bad-class-field", "#VERSION 2\nclass C { complex[double] z; }\ndeRfun main(): int { return 0; }\n", /类字段不能内嵌结构体/],
  ["bad-static", "#VERSION 2\ndeRfun main(): int { static complex[double] z; return 0; }\n", /结构体不能是 static/],
  ["bad-ctor-arg", "#VERSION 2\ndeRfun main(): int { complex[double] z = complex[double](\"x\", 1.0D); return 0; }\n", /complex 的分量必须是数值、char 或 boolean/],
  ["bad-index", "#VERSION 2\ndeRfun main(): int { complex[double] z = complex[double](1.0D, 2.0D); double x = z[0]; return 0; }\n", /下标只能用于/],
  ["bad-condition", "#VERSION 2\ndeRfun main(): int { complex[double] z = complex[double](1.0D, 2.0D); if (z) return 1; return 0; }\n", /条件不能是 complex 值/],
  ["legacy-decl", "#VERSION 2\ndeRfun main(): int { complex[double] z = complex[double](1.0D, 2.0D); return 0; }\n", /complex 复数值类型只在 ZCP3\/ZBIN 后端支持/, ["--legacy"]],
  ["legacy-float32", "#VERSION 2\ndeRfun main(): int { complex[float32] z = complex[float32](1.0F32, 2.0F32); return 0; }\n", /float32 只在 ZCP3\/ZBIN 后端支持|complex 复数值类型只在 ZCP3\/ZBIN 后端支持/, ["--legacy"]],
  ["legacy-longdouble", "#VERSION 2\ndeRfun main(): int { complex[long double] z = complex[long double](1.0LD, 2.0LD); return 0; }\n", /long double 只在 ZCP3\/ZBIN 后端支持|complex 复数值类型只在 ZCP3\/ZBIN 后端支持/, ["--legacy"]],
];

try {
  const first = compileSource(source, ["-zbin", "-debug"], "complex-a");
  const second = compileSource(source, ["-zbin", "-debug"], "complex-b");
  assert.deepEqual(fs.readFileSync(first.output), fs.readFileSync(second.output), "complex binary deterministic");
  const debugText = fs.readFileSync(`${first.output}.debug`, "utf8");
  assert.ok(debugText.startsWith("obr-zbin-debug 1\n"), "complex debug sidecar header");
  assert.ok(debugText.includes("main"), "complex debug sidecar records main");
  assert.equal(runZcp3(first.output, "complex fixture"), 0n, "complex fixture returns zero");

  const pieSource = `#VERSION 2
deRfun main(): int {
  complex[double] z = complex[double](1.0D, 2.0D);
  if (z.re + z.im != 3.0D) return 1;
  return 0;
}
`;
  const pie = compileSource(pieSource, ["-zbin", "-pie"], "complex-pie");
  assert.equal(runZcp3(pie.output, "complex -pie"), 0n, "complex fixture works with -pie");

  fs.writeFileSync(path.join(work, "cx_link.mr"), linkHeader, "utf8");
  compileSource(linkLib, ["-zbin", "-c"], "cx_link", 0, "cx_link.zlo");
  compileSource(linkMain, ["-zbin", "-c"], "cx_main", 0, "cx_main.zlo");
  const archiveResult = spawnSync(archiver, ["r", "cx_link.zla", "cx_link.zlo", "--zbin", "--sort", "name"], {
    cwd: work, encoding: "utf8", windowsHide: true, timeout: 120000,
  });
  assert.equal(archiveResult.status, 0, `obrar complex archive: ${archiveResult.stderr}`);
  const linkResult = spawnSync(linker, [
    "cx_main.zlo", "cx_link.zla", "-zbin", "--entry", "main", "--stack", "65536", "-o", "complex-linked.zbin",
  ], { cwd: work, encoding: "utf8", windowsHide: true, timeout: 120000 });
  assert.equal(linkResult.status, 0, `obrld complex archive failed: ${linkResult.stdout}\n${linkResult.stderr}`);
  assert.equal(runZcp3(path.join(work, "complex-linked.zbin"), "linked complex"), 0n);

  for (const [name, text, pattern, extra = ["-zbin"]] of negatives) {
    compileNegative(`complex-neg-${name}`, text, pattern, extra);
  }
  console.log(
    `obr-complex: float32/float/double/long double components, arithmetic/division NaN/Inf/zero, methods, ` +
      `layout/ABI, aggregates/collections/generics/aliases/namespace/fn/closure/interface, ` +
      `object/archive/link/determinism, ${negatives.length} diagnostics ok`,
  );
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
