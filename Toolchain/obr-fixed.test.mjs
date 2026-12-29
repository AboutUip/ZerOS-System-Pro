/**
 * Batch 3B direction B: signed 64-bit fixed-point value type fixed[F].
 *
 * Covers F in 0..31 Q(63-F).F two's-complement raw storage, ex[plicit]
 * constructors/casts/fromRaw/raw, nearest-even float conversion, integer/
 * char/boolean conversions, add/sub/mul/div (exact 64x64->128 product and
 * 128/64 division with scaling + nearest-even rounding), unary minus,
 * compound assignment, ++/--, signed comparisons, wrap-on-overflow contract,
 * divide-by-zero runtime failure, 64-bit layout/packed/union/span/pointer,
 * struct/array/list/map/generic/alias/namespace/fn/closure/interface/static,
 * object/archive/link, determinism/debug sidecar and located negatives/legacy rejects.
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
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "obr-fixed-"));

const { outputFiles } = await build({
  stdin: {
    contents: `
      import { ZerOS as Zbin } from "./Native/ZbinRuntime";
      export const ZbinRuntime = Zbin.Hardware.Cpu.ZbinRuntime;
    `,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "obr-fixed-runtime.ts",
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
  try {
    for (let slice = 0; slice < 128; slice += 1) {
      result = installed.core.runSlice(2_000_000);
      if (result.kind !== "yield") break;
    }
  } catch (error) {
    return { thrown: String(error) };
  }
  return { core: installed.core, result };
}
function runZcp3(file, label) {
  const run = runZcp3Raw(file, label);
  assert.equal(run.thrown, undefined, `${label}: unexpected throw ${run.thrown}`);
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
using Money = fixed[16];
@Packed struct PF { fixed[16] a; fixed[16] b; }
union UF { fixed[16] f; long l; }
struct SF { fixed[16] x; fixed[16] y; }
namespace ns {
  using NM = fixed[8];
  deRfun half(NM x): NM { return x / fixed[8](2); }
}
deRfun idf[K](fixed[16] x): fixed[16] { return x; }
deRfun idim(fixed[16] x): long { return 1L; }
deRfun idim(fixed[8] x): long { return 2L; }
deRfun pick(Money x): Money { return x; }
deRfun callfn(fn(Money):Money f, Money v): Money { return f(v); }
deRfun bump(ref fixed[16] x): void { x += fixed[16](0.5D); }
deRfun setout(out fixed[16] x): void { x = fixed[16](42.25D); }
deRfun wrap(Money v): tuple[Money, long] { return (v, 4L); }
interface MoneyMaker { deRfun get(): fixed[16]; }
class MM implements MoneyMaker {
  fixed[16] stored;
  deRfun MM(): void { stored = fixed[16](2.5D); }
  deRfun get(): fixed[16] { return stored; }
}
@Fails deRfun at(array[Money, 3] a, long i): Money { return a[i]; }
deRfun main(): int {
  Money a = fixed[16](1.5D);
  Money b = fixed[16](3.5D);
  if (a + b != fixed[16](5.0D)) return 1;
  if (a - b != fixed[16](-2.0D)) return 2;
  if (a * b != fixed[16](5.25D)) return 3;
  if (fixed[16](7) / fixed[16](2) != fixed[16](3.5D)) return 4;
  if (-a != fixed[16](-1.5D)) return 5;
  if (!(a < b) || a >= b || a == b || !(b > a) || !(b >= a) || !(a <= b) || !(a != b)) return 6;
  Money c = a;
  c += b;
  if (c != fixed[16](5.0D)) return 7;
  c -= a;
  if (c != b) return 8;
  c *= fixed[16](2);
  if (c != fixed[16](7.0D)) return 9;
  c /= fixed[16](2);
  if (c != b) return 10;
  a++;
  if (a != fixed[16](2.5D)) return 11;
  a--;
  if (a != fixed[16](1.5D)) return 12;
  if (sizeof(fixed[16]) != 64L || alignof(fixed[16]) != 64L) return 13;
  if (sizeof(fixed[0]) != 64L || sizeof(fixed[31]) != 64L) return 14;
  if (fixed[16](3).raw() != 196608L) return 15;
  if (fixed[16]::fromRaw(12345L).raw() != 12345L) return 16;
  if ((long)fixed[16](3.5D) != 3L) return 17;
  if ((long)fixed[16](-1.5D) != -1L) return 18;
  if ((long)fixed[16]::fromRaw(65535L) != 0L) return 19;
  if ((long)fixed[16]::fromRaw(-65535L) != 0L) return 20;
  if ((long)fixed[16](-65535) != -65535L) return 21;
  if ((int)fixed[16](3.5D) != 3) return 22;
  /* nearest-even from float */
  if (fixed[4](0.03125D).raw() != 0L) return 23;
  if (fixed[4](0.09375D).raw() != 2L) return 24;
  if (fixed[4](0.15625D).raw() != 2L) return 25;
  if (fixed[4](-0.03125D).raw() != 0L) return 26;
  if (fixed[4](-0.09375D).raw() != -2L) return 27;
  if (fixed[4](-0.15625D).raw() != -2L) return 28;
  if (fixed[16](0.1LD).raw() != 6554L) return 29;
  if (fixed[16](0.1F32).raw() != 6554L) return 30;
  /* multiplication rounding and 128-bit intermediate */
  if ((fixed[4]::fromRaw(1) * fixed[4]::fromRaw(8)).raw() != 0L) return 31;
  if ((fixed[4]::fromRaw(1) * fixed[4]::fromRaw(24)).raw() != 2L) return 32;
  if ((fixed[4]::fromRaw(3) * fixed[4]::fromRaw(8)).raw() != 2L) return 33;
  if ((fixed[4]::fromRaw(-3) * fixed[4]::fromRaw(8)).raw() != -2L) return 34;
  if ((fixed[16]::fromRaw(1099511627776L) * fixed[16]::fromRaw(1048576L)).raw() != 17592186044416L) return 35;
  /* division rounding and 128-bit numerator */
  if ((fixed[4]::fromRaw(1) / fixed[4](2)).raw() != 0L) return 36;
  if ((fixed[4]::fromRaw(3) / fixed[4](2)).raw() != 2L) return 37;
  if ((fixed[4]::fromRaw(-3) / fixed[4](2)).raw() != -2L) return 38;
  if ((fixed[16]::fromRaw(4611686018427387904L) / fixed[16]::fromRaw(1125899906842624L)).raw() != 268435456L) return 39;
  if ((fixed[16]::fromRaw(-98304L) / fixed[16](3)).raw() != -32768L) return 40;
  /* F=0 and F=31 */
  if (fixed[0](5) / fixed[0](2) != fixed[0](2)) return 41;
  if (fixed[0](3) / fixed[0](2) != fixed[0](2)) return 42;
  if (fixed[31]::fromRaw(1073741824L) * fixed[31]::fromRaw(1073741824L) != fixed[31]::fromRaw(536870912L)) return 43;
  /* conversions from/to scalar types */
  if (fixed[16](true).raw() != 65536L || fixed[16](false).raw() != 0L) return 44;
  if (fixed[16]((byte)2).raw() != 131072L) return 45;
  if (fixed[16]((short)-2).raw() != -131072L) return 46;
  if (fixed[16]((uint)4000000000U).raw() != 262144000000000L) return 47;
  if (fixed[16](1.5F32) != fixed[16](1.5D)) return 48;
  if ((float32)fixed[16](1.5D) != 1.5F32) return 49;
  if ((double)fixed[16](-2.25D) != -2.25D) return 50;
  if (fixed[16](1.5LD) != fixed[16](1.5D)) return 51;
  if ((long double)fixed[16](1.5D) != 1.5LD) return 52;
  if (!(boolean)fixed[16]::fromRaw(1L)) return 53;
  if ((boolean)fixed[16](0)) return 54;
  /* rescale explicit casts */
  if (((fixed[8])fixed[4](1.5D)).raw() != 384L) return 55;
  if (((fixed[4])fixed[8]::fromRaw(392)).raw() != 24L) return 56;
  if (((fixed[4])fixed[8]::fromRaw(408)).raw() != 26L) return 57;
  if (((fixed[4])fixed[8]::fromRaw(-392)).raw() != -24L) return 58;
  if (((fixed[4])fixed[8]::fromRaw(-408)).raw() != -26L) return 59;
  /* wrap on overflow */
  Money wrapMax = fixed[16]::fromRaw(9223372036854775807L);
  wrapMax += fixed[16]::fromRaw(1L);
  if (wrapMax.raw() != (-9223372036854775807L - 1L)) return 60;
  if ((fixed[16](140737488355328L)).raw() != (-9223372036854775807L - 1L)) return 61;
  if ((fixed[16]::fromRaw(-9223372036854775807L - 1L) * fixed[16](2)).raw() != 0L) return 62;
  /* structs / packed / union / span / pointer */
  if (sizeof(PF) != 128L || sizeof(UF) != 64L) return 63;
  PF pf;
  pf.a = fixed[16](1);
  pf.b = fixed[16](2);
  if (pf.a + pf.b != fixed[16](3)) return 64;
  UF uf;
  uf.f = fixed[16](1.5D);
  if (uf.l != 98304L) return 65;
  SF sf;
  sf.x = fixed[16](1);
  sf.y = fixed[16](2);
  span[fixed[16]] sp = span[fixed[16]](&sf.x, 2L);
  if (sp[0] + sp[1] != fixed[16](3) || sp.count != 2L) return 66;
  array[fixed[16], 3] farr;
  farr[0] = fixed[16](1.25D);
  farr[1] = fixed[16](2.5D);
  farr[2] = farr[0] + farr[1];
  if (farr[2] != fixed[16](3.75D)) return 67;
  if (at(farr, 2L) != fixed[16](3.75D)) return 68;
  int caught = 0;
  try { at(farr, 3L); } catch (fail e) { if (e.code != 1L) return 69; caught++; }
  if (caught != 1) return 70;
  fixed[16]* p = &farr[0];
  if (p[0] != fixed[16](1.25D) || p[1] != fixed[16](2.5D)) return 71;
  if (*(p + 2) != fixed[16](3.75D)) return 72;
  fixed[16] cur = fixed[16](1.5D);
  bump(cur);
  if (cur != fixed[16](2.0D)) return 73;
  setout(farr[0]);
  if (farr[0] != fixed[16](42.25D)) return 74;
  /* collections / aggregate integration */
  list[Money] ls = new list[Money]();
  ls.push(fixed[16](1));
  ls.push(fixed[16](2));
  if (ls[1] != fixed[16](2)) return 75;
  Money popv = ls.pop();
  if (popv != fixed[16](2)) return 76;
  map[string, Money] mp = new map[string, Money]();
  mp.put("k", fixed[16](2.25D));
  if (mp.get("k") != fixed[16](2.25D) || mp["k"] != fixed[16](2.25D)) return 77;
  map[Money, long] mk = new map[Money, long]();
  mk.put(fixed[16](2.5D), 7L);
  if (mk.get(fixed[16](2.5D)) != 7L) return 78;
  tuple[Money, long] tup = wrap(fixed[16](3.5D));
  if (tup[0] != fixed[16](3.5D) || tup[1] != 4L) return 79;
  Option[Money] op = Option[Money]::Some(fixed[16](1.25D));
  if (!op.isSome() || op.unwrap() != fixed[16](1.25D) || op.unwrapOr(fixed[16](0)) != fixed[16](1.25D)) return 80;
  Money gen = idf[int](fixed[16](1.5D));
  if (gen != fixed[16](1.5D)) return 81;
  if (ns::half(fixed[8](2.0D)) != fixed[8](1.0D)) return 82;
  fn(Money):Money fp = &pick;
  if (callfn(fp, fixed[16](5.5D)) != fixed[16](5.5D)) return 83;
  fixed[16] cap = fixed[16](2.0D);
  closure(fixed[16]):fixed[16] cl = lambda(fixed[16] x): fixed[16] { return x * cap; };
  if (cl(fixed[16](3.0D)) != fixed[16](6.0D)) return 84;
  MoneyMaker mkobj = new MM();
  if (mkobj.get() != fixed[16](2.5D)) return 85;
  static fixed[16] acc = fixed[16](1.0D);
  acc += fixed[16](1.0D);
  if (acc != fixed[16](2.0D)) return 86;
  fixed[16] tern = true ? fixed[16](3.0D) : fixed[16](4.0D);
  if (tern != fixed[16](3.0D)) return 87;
  if (offsetof(SF, y) != 64L) return 88;
  if (idim(fixed[16](1)) != 1L || idim(fixed[8](1)) != 2L) return 89;
  if ((fixed[4](3) / fixed[4](-2)) != fixed[4](-1.5D)) return 90;
  if ((fixed[4]::fromRaw(-3) * fixed[4](-2)).raw() != 6L) return 91;
  return 0;
}
`;

const divideZeroSource = `#VERSION 2
deRfun main(): int {
  fixed[16] a = fixed[16](1);
  fixed[16] z = fixed[16](0);
  fixed[16] q = a / z;
  return (int)q;
}
`;

const linkHeader = `deRfun scaleMoney(fixed[16] x): fixed[16];
`;
const linkLib = `#VERSION 2
import fx_link;
export deRfun scaleMoney(fixed[16] x): fixed[16] { return x * fixed[16](2); }
`;
const linkMain = `#VERSION 2
import fx_link;
deRfun main(): int {
  if (scaleMoney(fixed[16](1.25D)) != fixed[16](2.5D)) return 1;
  return 0;
}
`;

const negatives = [
  ["frac-high", "#VERSION 2\ndeRfun main(): int { fixed[32] a; return 0; }\n", /fixed 小数位数 F 必须在 0\.\.31 之间/],
  ["frac-negative", "#VERSION 2\ndeRfun main(): int { fixed[-1] a; return 0; }\n", /fixed 小数位数必须是非负整数常量/],
  ["frac-ident", "#VERSION 2\ndeRfun main(): int { int n = 4; fixed[n] a; return 0; }\n", /fixed 小数位数必须是非负整数常量/],
  ["frac-suffix", "#VERSION 2\ndeRfun main(): int { fixed[4L] a; return 0; }\n", /fixed 小数位数必须是不带后缀的整数常量/],
  ["ctor-arity", "#VERSION 2\ndeRfun main(): int { fixed[16] a = fixed[16](1.0D, 2.0D); return 0; }\n", /fixed\[F\]\(值\) 构造需要一个标量参数/],
  ["ctor-source-string", "#VERSION 2\ndeRfun main(): int { fixed[16] a = fixed[16](\"x\"); return 0; }\n", /转成 fixed\[F\] 的来源必须是整数、浮点、char 或 boolean/],
  ["fromraw-float", "#VERSION 2\ndeRfun main(): int { fixed[16] a = fixed[16]::fromRaw(1.5D); return 0; }\n", /fixed\[F\]::fromRaw 的原始值必须是整数/],
  ["fromraw-arity", "#VERSION 2\ndeRfun main(): int { fixed[16] a = fixed[16]::fromRaw(1L, 2L); return 0; }\n", /fixed\[F\]::fromRaw 需要一个整数原始值/],
  ["mix-int-add", "#VERSION 2\ndeRfun main(): int { fixed[16] a = fixed[16](1); fixed[16] b = a + 1; return 0; }\n", /fixed 不能和实数或其他类型隐式混算/],
  ["mix-int-assign", "#VERSION 2\ndeRfun main(): int { fixed[16] a = 1; return 0; }\n", /不能把/],
  ["mix-int-assign2", "#VERSION 2\ndeRfun main(): int { fixed[16] a = fixed[16](1); a = 2; return 0; }\n", /fixed 只能赋值同 F 的 fixed 值/],
  ["mix-frac", "#VERSION 2\ndeRfun main(): int { fixed[8] a = fixed[8](1); fixed[16] b = fixed[16](2); if (a == b) return 0; return 1; }\n", /不同小数位数 F 的 fixed 不能隐式混算/],
  ["mix-frac2", "#VERSION 2\ndeRfun main(): int { fixed[8] a = fixed[8](1); fixed[16] b = fixed[16](2); a = b; return 0; }\n", /不同小数位数 F 的 fixed 不能隐式混算/],
  ["mix-frac3", "#VERSION 2\ndeRfun main(): int { fixed[8] a = fixed[8](1); fixed[16] b = fixed[16](2); a += b; return 0; }\n", /不同小数位数 F 的 fixed 不能隐式混算/],
  ["mod", "#VERSION 2\ndeRfun main(): int { fixed[16] a = fixed[16](5); fixed[16] b = a % fixed[16](2); return 0; }\n", /fixed 不支持 % 运算/],
  ["bitwise", "#VERSION 2\ndeRfun main(): int { fixed[16] a = fixed[16](5); fixed[16] b = a & fixed[16](2); return 0; }\n", /fixed 不支持位运算/],
  ["bitnot", "#VERSION 2\ndeRfun main(): int { fixed[16] a = fixed[16](5); fixed[16] b = ~a; return 0; }\n", /fixed 只支持一元 \+ 和 -/],
  ["cast-from-fixed-to-string", "#VERSION 2\ndeRfun main(): int { fixed[16] a = fixed[16](1); long p = (long)\"x\"; return 0; }\n", /转成整数或 char 的来源/],
  ["cast-ptr", "#VERSION 2\ndeRfun main(): int { fixed[16] a = fixed[16](1); long* p = (long*)a; return 0; }\n", /指针转换的来源必须是整数或指针/],
  ["member", "#VERSION 2\ndeRfun main(): int { fixed[16] a = fixed[16](1); long x = a.other; return 0; }\n", /fixed 没有成员/],
  ["method", "#VERSION 2\ndeRfun main(): int { fixed[16] a = fixed[16](1); a.foo(); return 0; }\n", /fixed 只有 raw\(\) 方法/],
  ["index", "#VERSION 2\ndeRfun main(): int { fixed[16] a = fixed[16](1); long x = (long)a[0]; return 0; }\n", /fixed 是标量值类型，不能用下标/],
  ["const-local", "#VERSION 2\ndeRfun main(): int { const fixed[16] a = fixed[16](1); return 0; }\n", /fixed 不支持 const 变量/],
  ["new-fixed", "#VERSION 2\ndeRfun main(): int { fixed[16] a = new fixed[16](1); return 0; }\n", /缺少类型|缺少类名/],
  ["legacy-decl", "#VERSION 2\ndeRfun main(): int { fixed[16] a = fixed[16](1); return 0; }\n", /定点 fixed\[F\] 只在 ZCP3\/ZBIN 后端支持/, ["--legacy"]],
  ["legacy-param", "#VERSION 2\ndeRfun f(fixed[16] a): fixed[16] { return a; }\ndeRfun main(): int { return 0; }\n", /定点 fixed\[F\] 只在 ZCP3\/ZBIN 后端支持/, ["--legacy"]],
  ["legacy-struct", "#VERSION 2\nstruct S { fixed[16] a; }\ndeRfun main(): int { return 0; }\n", /定点 fixed\[F\] 只在 ZCP3\/ZBIN 后端支持/, ["--legacy"]],
  ["legacy-sizeof", "#VERSION 2\ndeRfun main(): int { long n = sizeof(fixed[16]); return 0; }\n", /定点 fixed\[F\] 只在 ZCP3\/ZBIN 后端支持/, ["--legacy"]],
];

try {
  const first = compileSource(source, ["-zbin", "-debug"], "fixed-a");
  const second = compileSource(source, ["-zbin", "-debug"], "fixed-b");
  assert.deepEqual(fs.readFileSync(first.output), fs.readFileSync(second.output), "fixed binary deterministic");
  const debugText = fs.readFileSync(`${first.output}.debug`, "utf8");
  assert.ok(debugText.startsWith("obr-zbin-debug 1\n"), "fixed debug sidecar header");
  assert.ok(debugText.includes("main"), "fixed debug sidecar records main");
  assert.equal(runZcp3(first.output, "fixed fixture"), 0n, "fixed fixture returns zero");

  const pieSource = `#VERSION 2
deRfun main(): int {
  fixed[16] a = fixed[16](1.5D);
  if (a * fixed[16](2) != fixed[16](3)) return 1;
  return 0;
}
`;
  const pie = compileSource(pieSource, ["-zbin", "-pie"], "fixed-pie");
  assert.equal(runZcp3(pie.output, "fixed -pie"), 0n, "fixed fixture works with -pie");

  /* Divide by zero follows the existing ZCP3 integer-divide failure path. */
  const dz = compileSource(divideZeroSource, ["-zbin"], "fixed-divzero");
  const dzRun = runZcp3Raw(dz.output, "fixed divide by zero");
  assert.ok(dzRun.thrown !== undefined || (dzRun.result && dzRun.result.kind !== "halt"),
    "fixed divide by zero must fault/halt instead of returning a value");

  fs.writeFileSync(path.join(work, "fx_link.mr"), linkHeader, "utf8");
  compileSource(linkLib, ["-zbin", "-c"], "fx_link", 0, "fx_link.zlo");
  compileSource(linkMain, ["-zbin", "-c"], "fx_main", 0, "fx_main.zlo");
  const archiveResult = spawnSync(archiver, ["r", "fx_link.zla", "fx_link.zlo", "--zbin", "--sort", "name"], {
    cwd: work, encoding: "utf8", windowsHide: true, timeout: 120000,
  });
  assert.equal(archiveResult.status, 0, `obrar fixed archive: ${archiveResult.stderr}`);
  const linkResult = spawnSync(linker, [
    "fx_main.zlo", "fx_link.zla", "-zbin", "--entry", "main", "--stack", "65536", "-o", "fixed-linked.zbin",
  ], { cwd: work, encoding: "utf8", windowsHide: true, timeout: 120000 });
  assert.equal(linkResult.status, 0, `obrld fixed archive failed: ${linkResult.stdout}\n${linkResult.stderr}`);
  assert.equal(runZcp3(path.join(work, "fixed-linked.zbin"), "linked fixed"), 0n);

  for (const [name, text, pattern, extra = ["-zbin"]] of negatives) {
    compileNegative(`fixed-neg-${name}`, text, pattern, extra);
  }
  console.log(
    `obr-fixed: F=0..31 Q(63-F).F, nearest-even conversions/mul128/div128, wrap overflow, divide-zero failure, ` +
      `layout/packed/union/span/pointer, collections/generics/aliases/namespace/fn/closure/interface/static, ` +
      `object/archive/link/determinism, ${negatives.length} diagnostics ok`,
  );
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}

