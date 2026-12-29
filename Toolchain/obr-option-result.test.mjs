/**
 * Batch 3A direction B: Option[T] and Result[T, E] standard value types.
 *
 * Covers:
 * - built-in generic value types Option[T]/Result[T, E] with inline value
 *   semantics (no heap object, no GC, no header), constructors some(v),
 *   none[T](), ok[T,E](v), err[T,E](e), Option[T]::Some/None and
 *   Result[T,E]::Ok/Err (including aliases and namespace/using);
 * - isSome/isNone/isOk/isErr, safe unwrapOr/unwrapErrOr, fallible
 *   unwrap/unwrapErr on the existing fail chain with fail codes 5/6/7 and
 *   try/@Fails/catch(fail) propagation plus unhandled rax=-code;
 * - multiword/heterogeneous payload copies: scalars/unsigned/float32/
 *   long double/pointers/struct/@Packed/union/tuple/string/collections/
 *   span/fixed array/fn/closure and nested Option/Result;
 * - variables/parameters/returns/struct fields/arrays/lists/maps values,
 *   generics, aliases, namespaces, classes/interfaces/fn/closure signatures;
 * - both backends (legacy ordinary aggregate subset; legacy rejects float32/
 *   long double and aggregate interface/fn/closure with located diagnostics);
 * - determinism/debug/object/archive/link/-pie/driver;
 * - 20+ located negative diagnostics and runtime unhandled failure codes.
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
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "obr-option-result-"));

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
    sourcefile: "obr-option-result-runtime.ts",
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
using Maybe = Option[long];
using Res = Result[long, string];
struct Pair { long a; long b; }
@Packed struct Tiny { byte x; short y; int z; }
union U { long whole; byte first; }
enum Color { Red = 1, Green = 4 }
namespace ns {
  using NMaybe = Option[Pair];
  deRfun wrapPair(Pair p): NMaybe { return NMaybe::Some(p); }
}
using ns::NMaybe;
struct Holder { Maybe o; Res r; tuple[Option[long], Result[int, string]] t; }
deRfun someLong(long v): Maybe { return some(v); }
deRfun someVariant(long v): Maybe { return Option[long]::Some(v); }
deRfun aliasSome(long v): Maybe { return Maybe::Some(v); }
deRfun noneVariant(): Maybe { return Option[long]::None; }
deRfun noneAlias(): Maybe { return Maybe::None; }
deRfun noneGeneric(): Maybe { return none[long](); }
deRfun okFn(long v): Res { return ok[long, string](v); }
deRfun okVariant(long v): Res { return Result[long, string]::Ok(v); }
deRfun errFn(string e): Res { return err[long, string](e); }
deRfun errVariant(string e): Res { return Result[long, string]::Err(e); }
deRfun wrap[T](T x): Option[T] { return Option[T]::Some(x); }
deRfun unwrapOrT[T](Option[T] o, T d): T { return o.unwrapOr(d); }
deRfun firstT[T](Option[T] o): T { return o.unwrap(); }
@Fails deRfun failUnwrapMaybe(Maybe o): long { return o.unwrap()?; }
@Fails deRfun failUnwrapRes(Res r): long { return r.unwrap()?; }
@Fails deRfun failUnwrapErr(Res r): string { return r.unwrapErr()?; }
deRfun mutateMaybe(Maybe o): long {
  Option[long] local = o;
  local = Option[long]::None;
  return local.isNone() ? 1L : 0L;
}
deRfun main(): int {
  Maybe a = someLong(42L);
  if (!a.isSome() || a.isNone()) return 1;
  if (a.unwrapOr(7L) != 42L || a.unwrap() != 42L) return 2;
  Maybe b = noneVariant();
  if (b.isSome() || !b.isNone()) return 3;
  if (b.unwrapOr(9L) != 9L) return 4;
  if (someVariant(5L).unwrap() != 5L || aliasSome(6L).unwrap() != 6L) return 5;
  if (!noneAlias().isNone() || !noneGeneric().isNone()) return 6;
  if (some(3L).unwrapOr(0L) != 3L || !some(3L).isSome()) return 7;
  if (unwrapOrT[long](a, 0L) != 42L || unwrapOrT[long](b, 11L) != 11L) return 8;
  if (wrap[long](77L).unwrap() != 77L) return 9;
  if (firstT[long](a) != 42L) return 10;

  Res okv = okFn(5L);
  if (!okv.isOk() || okv.isErr()) return 11;
  if (okv.unwrapOr(0L) != 5L || okv.unwrap() != 5L) return 12;
  if (okVariant(6L).unwrap() != 6L) return 13;
  Res errv = errFn("bad");
  if (errv.isOk() || !errv.isErr()) return 14;
  if (errv.unwrapOr(12L) != 12L || errv.unwrapErr() != "bad") return 15;
  if (errv.unwrapErrOr("x") != "bad") return 16;
  if (errVariant("why").unwrapErr() != "why") return 17;
  if (errVariant("why").unwrapErrOr("x") != "why") return 18;
  if (!Result[long, string]::Ok(8L).isOk()) return 19;
  if (!Result[long, string]::Err("z").isErr()) return 20;

  long caught = 0L;
  try { b.unwrap(); } catch (fail e) { caught = e.code; }
  if (caught != 5L) return 21;
  caught = 0L;
  try { errv.unwrap(); } catch (fail e) { caught = e.code; }
  if (caught != 6L) return 22;
  caught = 0L;
  try { okv.unwrapErr(); } catch (fail e) { caught = e.code; }
  if (caught != 7L) return 23;
  caught = 0L;
  try { long sm = failUnwrapMaybe(a); if (sm != 42L) return 24; } catch (fail e) { caught = 1L; }
  if (caught != 0L) return 25;
  caught = 0L;
  try { failUnwrapMaybe(b); } catch (fail e) { caught = e.code; }
  if (caught != 5L) return 26;
  caught = 0L;
  try { failUnwrapRes(errv); } catch (fail e) { caught = e.code; }
  if (caught != 6L) return 27;
  if (failUnwrapErr(errv) != "bad") return 28;
  caught = 0L;
  try { failUnwrapErr(okv); } catch (fail e) { caught = e.code; }
  if (caught != 7L) return 29;

  Option[long] defOpt;
  if (!defOpt.isNone() || defOpt.unwrapOr(21L) != 21L) return 30;
  Result[long, string] defRes;
  if (defRes.isOk() || defRes.isErr() || defRes.unwrapOr(22L) != 22L) return 31;

  Maybe copy = a;
  copy = Option[long]::None;
  if (!a.isSome() || a.unwrap() != 42L || mutateMaybe(a) != 1L) return 32;

  Pair p;
  p.a = 3L;
  p.b = 4L;
  NMaybe nop = ns::wrapPair(p);
  if (!nop.isSome()) return 33;
  Pair p2 = nop.unwrap();
  p2.a = 99L;
  if (nop.unwrap().a != 3L || nop.unwrap().b != 4L) return 34;
  Option[Pair] op2 = Option[Pair]::Some(p);
  if (op2.unwrap().a != 3L) return 35;

  Option[tuple[long, int]] ot = Option[tuple[long, int]]::Some((5L, 6));
  if (!ot.isSome() || ot.unwrap()[0] != 5L || ot.unwrap()[1] != 6) return 36;
  Result[long, tuple[int, long]] rt = Result[long, tuple[int, long]]::Err((7, 8L));
  if (!rt.isErr() || rt.unwrapErr()[0] != 7 || rt.unwrapErr()[1] != 8L) return 37;

  Option[Option[long]] nested = some(some(13L));
  if (!nested.isSome() || !nested.unwrap().isSome() || nested.unwrap().unwrap() != 13L) return 38;
  Result[Option[long], Result[int, string]] nr =
    Result[Option[long], Result[int, string]]::Ok(some(14L));
  if (!nr.isOk() || !nr.unwrap().isSome() || nr.unwrap().unwrap() != 14L) return 39;
  Result[long, Option[long]] re = Result[long, Option[long]]::Err(none[long]());
  if (!re.isErr() || !re.unwrapErr().isNone()) return 40;

  Option[Color] oc = some(Color::Green);
  if (oc.unwrap() != Color::Green) return 41;
  Option[Tiny] otiny = Option[Tiny]::None;
  if (!otiny.isNone()) return 42;
  Tiny tiny;
  tiny.x = (byte)1;
  tiny.y = (short)2;
  tiny.z = 3;
  Option[Tiny] otiny2 = some(tiny);
  if ((long)otiny2.unwrap().z != 3L) return 42;
  U u;
  u.whole = 0x1122334455667788L;
  Option[U] ou = Option[U]::Some(u);
  if ((long)ou.unwrap().first != 0x88L) return 43;
  Option[string] os = some("hello");
  if (os.unwrap() != "hello") return 44;
  array[long] backing = new array[long](2);
  backing[1] = 55L;
  Option[array[long]] oa = Option[array[long]]::Some(backing);
  if (oa.unwrap()[1L] != 55L) return 45;
  list[long] listv = new list[long]();
  listv.push(66L);
  Result[list[long], string] rl = Result[list[long], string]::Ok(listv);
  if (rl.unwrap().pop() != 66L) return 46;
  map[long, long] mapv = new map[long, long]();
  mapv[1L] = 77L;
  Option[map[long, long]] om = Option[map[long, long]]::Some(mapv);
  if (om.unwrap()[1L] != 77L) return 47;

  Holder h;
  h.o = a;
  h.r = okv;
  h.t = (some(15L), Result[int, string]::Ok(16));
  if (!h.o.isSome() || h.o.unwrap() != 42L) return 48;
  if (!h.r.isOk() || h.r.unwrap() != 5L) return 49;
  if (h.t[0].unwrap() != 15L || h.t[1].unwrap() != 16) return 50;

  array[Maybe] arr = new array[Maybe](2);
  arr[0] = a;
  arr[1] = b;
  if (!arr[0].isSome() || arr[1].isSome()) return 51;
  list[Maybe] lst = new list[Maybe]();
  lst.push(a);
  Maybe lp = lst.pop();
  if (!lp.isSome() || lp.unwrap() != 42L) return 52;
  map[long, Maybe] mp = new map[long, Maybe]();
  mp[5L] = a;
  Maybe mg = mp[5L];
  if (!mg.isSome() || mg.unwrap() != 42L || !mp[5L].isSome()) return 53;
  map[long, Res] mr = new map[long, Res]();
  mr[1L] = okv;
  if (!mr[1L].isOk() || mr[1L].unwrap() != 5L) return 54;
  return 0;
}
`;

const zcp3Source = `#VERSION 2
struct Pair { long a; long b; }
union U { long whole; byte first; }
interface MaybeMaker {
  deRfun maybe(long v): Option[long];
  deRfun res(long v): Result[long, string];
}
class Maker implements MaybeMaker {
  long base;
  deRfun Maker(long b): void { base = b; }
  deRfun maybe(long v): Option[long] { return some(base + v); }
  deRfun res(long v): Result[long, string] { return Result[long, string]::Ok(base + v); }
}
class Wrapper[T] {
  T value;
  deRfun Wrapper(T x): void { value = x; }
  deRfun maybe(): Option[T] { return Option[T]::Some(value); }
}
deRfun readOpt(Option[long] o): long { return o.unwrapOr(0L); }
deRfun takeOptFn(fn(Option[long]): long f, Option[long] o): long { return f(o); }
deRfun applyOptClosure(closure(Option[long]): long c, Option[long] o): long { return c(o); }
deRfun main(): int {
  Option[long double] old = Option[long double]::Some(1.25LD);
  if (!old.isSome() || old.unwrap() != 1.25LD) return 1;
  old = Option[long double]::None;
  if (!old.isNone() || old.unwrapOr(2.5LD) != 2.5LD) return 2;
  Option[long double] old2 = Option[long double]::Some(3.5LD);
  if (old2.unwrapOr(0.0LD) != 3.5LD) return 3;
  Result[float32, long double] rf = Result[float32, long double]::Ok(1.5F32);
  if (rf.unwrap() != 1.5F32) return 4;
  Result[float32, long double] rfe = Result[float32, long double]::Err(2.25LD);
  if (rfe.unwrapErr() != 2.25LD) return 5;
  if (rfe.unwrapErrOr(0.0LD) != 2.25LD) return 6;

  int backing = 0;
  Option[span[int]] osp = Option[span[int]]::Some(span[int](&backing, 1L));
  if (!osp.isSome()) return 7;
  var[span[int]] sp = osp.unwrap();
  sp[0] = 44;
  if (backing != 44 || sp.count != 1L) return 8;
  array[int, 3] fa;
  fa[0] = 1; fa[1] = 2; fa[2] = 3;
  Result[array[int, 3], string] rfa = Result[array[int, 3], string]::Ok(fa);
  array[int, 3] fa2 = rfa.unwrap();
  fa2[1] = 9;
  if (rfa.unwrap()[1] != 2 || fa2[1] != 9) return 9;

  int captured = 10;
  closure(Option[long]): long cl = lambda(Option[long] o): long { return o.unwrapOr(0L) + captured; };
  if (applyOptClosure(cl, some(5L)) != 15L) return 10;
  Option[closure(Option[long]): long] oc = Option[closure(Option[long]): long]::Some(cl);
  closure(Option[long]): long cl2 = oc.unwrap();
  if (applyOptClosure(cl2, some(2L)) != 12L) return 11;
  var[fn(Option[long]): long] fp = &readOpt;
  if (takeOptFn(fp, some(9L)) != 9L) return 12;
  Option[fn(Option[long]): long] ofn = Option[fn(Option[long]): long]::Some(fp);
  if (takeOptFn(ofn.unwrap(), some(4L)) != 4L) return 13;

  U u;
  u.whole = 0x1122334455667788L;
  Result[long, U] ru = Result[long, U]::Err(u);
  U u2 = ru.unwrapErr();
  if ((long)u2.first != 0x88L) return 14;
  Option[Pair] opair = Option[Pair]::Some(makePair());
  if (opair.unwrap().a != 5L || opair.unwrap().b != 6L) return 15;

  MaybeMaker maker = new Maker(20L);
  if (maker.maybe(2L).unwrap() != 22L) return 16;
  if (maker.res(3L).unwrap() != 23L) return 17;
  Wrapper[long] w = new Wrapper[long](30L);
  if (w.maybe().unwrap() != 30L) return 18;
  return 0;
}
deRfun makePair(): Pair {
  Pair p;
  p.a = 5L;
  p.b = 6L;
  return p;
}
`;

const pieSource = `#VERSION 2
deRfun main(): int {
  Option[long] o = some(9L);
  Result[long, string] r = Result[long, string]::Ok(4L);
  if (!o.isSome() || o.unwrap() != 9L) return 1;
  if (!r.isOk() || r.unwrap() != 4L) return 2;
  return 0;
}
`;

const unhandledSources = [
  ["unwrap5", "#VERSION 2\ndeRfun main(): int {\nOption[long] o = Option[long]::None;\nlong v = o.unwrap();\nreturn (int)v;\n}\n", -5n],
  ["unwrap6", "#VERSION 2\ndeRfun main(): int {\nResult[long, string] r = Result[long, string]::Err(\"x\");\nlong v = r.unwrap();\nreturn (int)v;\n}\n", -6n],
  ["unwrap7", "#VERSION 2\ndeRfun main(): int {\nResult[long, string] r = Result[long, string]::Ok(1L);\nstring e = r.unwrapErr();\nreturn length(e);\n}\n", -7n],
];

const linkHeader = `using LinkMaybe = Option[long];
using LinkRes = Result[long, string];
deRfun maybeAdd(LinkMaybe o, long d): LinkMaybe;
deRfun resOr(LinkRes r, long d): long;
`;
const linkLibSource = `#VERSION 2
import opt_link;
export deRfun maybeAdd(Option[long] o, long d): Option[long] {
  if (o.isSome()) return Option[long]::Some(o.unwrap() + d);
  return Option[long]::None;
}
export deRfun resOr(Result[long, string] r, long d): long { return r.unwrapOr(d); }
`;
const linkMainSource = `#VERSION 2
import opt_link;
deRfun main(): int {
  LinkMaybe a = maybeAdd(LinkMaybe::Some(40L), 2L);
  if (!a.isSome() || a.unwrap() != 42L) return 1;
  LinkMaybe b = maybeAdd(LinkMaybe::None, 2L);
  if (!b.isNone()) return 2;
  if (resOr(LinkRes::Ok(9L), 0L) != 9L) return 3;
  if (resOr(LinkRes::Err("e"), 7L) != 7L) return 4;
  return 0;
}
`;

const negatives = [
  ["some_zero_args", "#VERSION 2\ndeRfun main(): int { Option[long] o = some(); return 0; }\n", /some 需要一个参数/],
  ["some_null_infer", "#VERSION 2\ndeRfun main(): int { Option[long*] o = some(null); return 0; }\n", /null 需要显式类型/],
  ["none_no_generic", "#VERSION 2\ndeRfun main(): int { Option[long] o = none(); return 0; }\n", /none 需要显式类型参数/],
  ["none_with_arg", "#VERSION 2\ndeRfun main(): int { Option[long] o = none[long](1L); return 0; }\n", /none\[T\]\(\) 不接受参数/],
  ["ok_bare", "#VERSION 2\ndeRfun main(): int { Result[long, string] r = ok(1L); return 0; }\n", /ok 需要显式类型参数/],
  ["ok_one_type_arg", "#VERSION 2\ndeRfun main(): int { Result[long, string] r = ok[long](1L); return 0; }\n", /ok 需要显式类型参数/],
  ["err_bare", "#VERSION 2\ndeRfun main(): int { Result[long, string] r = err(\"x\"); return 0; }\n", /err 需要显式类型参数/],
  ["err_type_mismatch", "#VERSION 2\ndeRfun main(): int { Result[long, string] r = err[long, string](1L); return 0; }\n", /err 的值类型与 Result 类型参数不匹配/],
  ["some_type_mismatch", "#VERSION 2\ndeRfun main(): int { Option[long] o = Option[long]::Some(\"bad\"); return 0; }\n", /Option\[T\]::Some 类型不匹配/],
  ["none_args_reject", "#VERSION 2\ndeRfun main(): int { Option[long] o = Option[long]::None(1); return 0; }\n", /Option\[T\]::None 不接受参数/],
  ["unknown_option_variant", "#VERSION 2\ndeRfun main(): int { Option[long] o = Option[long]::Maybe(1); return 0; }\n", /Option 只有 Some 和 None 两个变体/],
  ["some_missing_value", "#VERSION 2\ndeRfun main(): int { Option[long] o = Option[long]::Some; return 0; }\n", /Option\[T\]::Some 需要一个参数值/],
  ["result_ok_mismatch", "#VERSION 2\ndeRfun main(): int { Result[long, string] r = Result[long, string]::Ok(\"bad\"); return 0; }\n", /Result\[T, E\]::Ok 类型不匹配/],
  ["result_err_mismatch", "#VERSION 2\ndeRfun main(): int { Result[long, string] r = Result[long, string]::Err(5L); return 0; }\n", /Result\[T, E\]::Err 类型不匹配/],
  ["option_void_arg", "#VERSION 2\ndeRfun main(): int { Option[void] o; return 0; }\n", /类型实参不能是 void/],
  ["option_undefined_arg", "#VERSION 2\ndeRfun main(): int { Option[undefined] o; return 0; }\n", /缺少类型/],
  ["option_isok", "#VERSION 2\ndeRfun main(): int { Option[long] o = none[long](); return o.isOk(); }\n", /Option 没有方法 isOk/],
  ["result_issome", "#VERSION 2\ndeRfun main(): int { Result[long,string] r; return r.isSome(); }\n", /Result 没有方法 isSome/],
  ["option_unwrap_args", "#VERSION 2\ndeRfun main(): int { Option[long] o = none[long](); return (int)o.unwrap(1L); }\n", /Option::unwrap 不接受参数/],
  ["option_unwrap_or_bad", "#VERSION 2\ndeRfun main(): int { Option[long] o = none[long](); return (int)o.unwrapOr(\"bad\"); }\n", /Option::unwrapOr 默认值类型不匹配/],
  ["result_unwrap_args", "#VERSION 2\ndeRfun main(): int { Result[long,string] r; return (int)r.unwrap(1L); }\n", /Result::unwrap 不接受参数/],
  ["result_unwrap_err_args", "#VERSION 2\ndeRfun main(): int { Result[long,string] r; return r.unwrapErr(1L); }\n", /Result::unwrapErr 不接受参数/],
  ["result_unwrap_err_or_bad", "#VERSION 2\ndeRfun main(): int { Result[long,string] r; return (int)r.unwrapErrOr(1L); }\n", /Result::unwrapErrOr 默认值类型不匹配/],
  ["option_internal_field", "#VERSION 2\ndeRfun main(): int { Option[long] o = none[long](); return (int)o.tag; }\n", /Option 内部字段不可访问/],
  ["result_internal_field", "#VERSION 2\ndeRfun main(): int { Result[long,string] r; return (int)r.value; }\n", /Result 内部字段不可访问/],
  ["option_index", "#VERSION 2\ndeRfun main(): int { Option[long] o = none[long](); return (int)o[0]; }\n", /Option 不支持下标访问/],
  ["result_index", "#VERSION 2\ndeRfun main(): int { Result[long,string] r; return (int)r[0]; }\n", /Result 不支持下标访问/],
  ["option_compare", "#VERSION 2\ndeRfun main(): int { Option[long] a = none[long](); Option[long] b = none[long](); return a == b; }\n", /Option 不能直接比较/],
  ["result_compare", "#VERSION 2\ndeRfun main(): int { Result[long,string] a; Result[long,string] b; return a == b; }\n", /Result 不能直接比较/],
  ["length_option", "#VERSION 2\ndeRfun main(): int { Option[long] o = none[long](); return length(o); }\n", /length 只接受元组/],
  ["option_init_mismatch", "#VERSION 2\ndeRfun main(): int { Option[long] o = some(1L); Option[int] p = o; return 0; }\n", /值类型初值类型不匹配/],
  ["option_assign_mismatch", "#VERSION 2\ndeRfun main(): int { Option[long] o = some(1L); Option[int] p = some(1); o = p; return 0; }\n", /值类型赋值类型不一致/],
  ["option_const_local", "#VERSION 2\ndeRfun main(): int { const Option[long] o = Option[long]::None; return 0; }\n", /构造不能用于 const 常量/],
  ["option_static", "#VERSION 2\ndeRfun main(): int { static Option[long] o; return 0; }\n", /结构体不能是 static/],
  ["option_class_field", "#VERSION 2\nclass C { Option[long] o; }\ndeRfun main(): int { return 0; }\n", /类字段不能内嵌结构体/],
  ["option_propagation_no_route", "#VERSION 2\ndeRfun main(): int { Option[long] o = none[long](); long v = o.unwrap()?; return 0; }\n", /失败没有归宿/],
  ["unwrap_version1", "#VERSION 1\ndeRfun main(): int { Option[long] o = none[long](); return (int)o.unwrap(); }\n", /失败取值需要 #VERSION 2/],
  ["legacy_float_payload", "#VERSION 2\ndeRfun main(): int { Option[float32] o; return 0; }\n", /float32 只在 ZCP3\/ZBIN 后端支持/, ["--legacy"]],
  ["legacy_ld_payload", "#VERSION 2\ndeRfun main(): int { Result[long, long double] r; return 0; }\n", /long double 只在 ZCP3\/ZBIN 后端支持/, ["--legacy"]],
  ["legacy_interface_option", "#VERSION 2\ninterface I { deRfun get(): Option[long]; }\nclass C implements I { deRfun get(): Option[long] { return some(1L); } }\ndeRfun main(): int { return 0; }\n", /接口方法不能返回结构体/, ["--legacy"]],
  ["legacy_fn_option", "#VERSION 2\ndeRfun f(Option[long] o): long { return o.unwrapOr(0L); }\ndeRfun main(): int { var[fn(Option[long]): long] p = &f; return 0; }\n", /fn 的签名只接受单字类型/, ["--legacy"]],
];

try {
  /* Both backends: aggregate Option/Result fixture + determinism/debug. */
  write("both.obr", bothSource);
  const za = compile(["both.obr"], ["-zbin", "-debug"], "opt-z-a", 0, "opt-z-a.zbin");
  const zb = compile(["both.obr"], ["-zbin", "-debug"], "opt-z-b", 0, "opt-z-b.zbin");
  assert.deepEqual(fs.readFileSync(za.output), fs.readFileSync(zb.output), "option/result ZBIN deterministic");
  const zdebug = fs.readFileSync(`${za.output}.debug`, "utf8");
  assert.ok(zdebug.startsWith("obr-zbin-debug 1\n"), "option/result ZCP3 debug header");
  assert.ok(zdebug.includes("main"), "option/result ZCP3 debug records main");
  assert.equal(runZcp3(za.output, "option both ZCP3"), 0n, "Option/Result both fixture returns 0 on ZCP3");

  const la = compile(["both.obr"], ["--legacy", "-debug"], "opt-l-a", 0, "opt-l-a.bin");
  const lb = compile(["both.obr"], ["--legacy", "-debug"], "opt-l-b", 0, "opt-l-b.bin");
  assert.deepEqual(fs.readFileSync(la.output), fs.readFileSync(lb.output), "option/result ZNB1 deterministic");
  assert.ok(fs.readFileSync(`${la.output}.debug`, "utf8").startsWith("obr-debug 2\n"), "option legacy debug header");
  assert.equal(runLegacy(la.output, "option both legacy"), 0n, "Option/Result both fixture returns 0 on legacy");

  /* ZCP3-only multiword/closure/fn/interface payloads + -pie + driver. */
  write("zcp3.obr", zcp3Source);
  const zcp3 = compile(["zcp3.obr"], ["-zbin"], "opt-zcp3", 0, "opt-zcp3.zbin");
  assert.equal(runZcp3(zcp3.output, "option zcp3"), 0n, "ZCP3 Option/Result payload fixture returns 0");
  write("pie.obr", pieSource);
  const pie = compile(["pie.obr"], ["-zbin", "-pie"], "opt-pie", 0, "opt-pie.zbin");
  assert.equal(runZcp3(pie.output, "option -pie"), 0n);
  const pieLegacy = compile(["pie.obr"], ["--legacy", "-debug"], "opt-pie-l", 0, "opt-pie-l.bin");
  assert.equal(runLegacy(pieLegacy.output, "option -pie legacy"), 0n);
  const driver = compile(["pie.obr"], ["-zbin", "-driver"], "opt-driver", 0, "opt-driver.zbin");
  const driverBytes = fs.readFileSync(driver.output);
  assert.equal(driverBytes.subarray(0, 4).toString("ascii"), "ZBIN");
  assert.equal(driverBytes.readUInt16LE(6), 3, "option driver kind=3");

  /* Unhandled unwrap/unwrapErr follow existing failure chain: halt rax=-5/-6/-7. */
  for (const [name, source, expected] of unhandledSources) {
    write(`${name}.obr`, source);
    const z = compile([`${name}.obr`], ["-zbin"], `${name}-z`, 0, `${name}.zbin`);
    assert.equal(BigInt.asIntN(64, runZcp3(z.output, `${name} ZCP3`)), expected, `${name}: ZCP3 rax`);
    const l = compile([`${name}.obr`], ["--legacy"], `${name}-l`, 0, `${name}.bin`);
    assert.equal(BigInt.asIntN(64, runLegacy(l.output, `${name} legacy`)), expected, `${name}: legacy rax`);
  }

  /* Object -> archive -> link on ZCP3 and legacy with .mr Option/Result aliases. */
  write("opt_link.mr", linkHeader);
  write("opt_lib.obr", linkLibSource);
  write("opt_main.obr", linkMainSource);
  compile(["opt_lib.obr"], ["-zbin", "-c"], "opt_lib", 0, "opt_lib.zlo");
  compile(["opt_main.obr"], ["-zbin", "-c"], "opt_main", 0, "opt_main.zlo");
  runTool(archiver, ["r", "opt_link.zla", "opt_lib.zlo", "--zbin", "--sort", "name"], 0, "obrar option zbin");
  runTool(linker, ["opt_main.zlo", "opt_link.zla", "-zbin", "--entry", "main", "--stack", "65536", "-o", "opt-linked.zbin"], 0, "obrld option zbin");
  assert.equal(runZcp3(path.join(work, "opt-linked.zbin"), "option linked zcp3"), 0n);
  compile(["opt_lib.obr"], ["--legacy", "-c"], "opt_lib_l", 0, "opt_lib_l.zlo");
  compile(["opt_main.obr"], ["--legacy", "-c"], "opt_main_l", 0, "opt_main_l.zlo");
  runTool(archiver, ["r", "opt_link_l.zla", "opt_lib_l.zlo", "--legacy"], 0, "obrar option legacy");
  runTool(linker, ["opt_main_l.zlo", "opt_link_l.zla", "--legacy", "-o", "opt-linked-legacy.bin"], 0, "obrld option legacy");
  assert.equal(runLegacy(path.join(work, "opt-linked-legacy.bin"), "option linked legacy"), 0n);

  for (const [name, source, pattern, flags] of negatives) {
    compileNegative(`opt-neg-${name}`, source, pattern, flags ?? ["-zbin"]);
  }

  console.log(
    `obr-option-result: Some/None/Ok/Err predicates/safe/fallible, try/@Fails codes 5/6/7, ` +
      `nested/multiword payloads, structs/collections/generics/aliases/namespace/class/interface/fn/closure, ` +
      `object/archive/link/pie/driver/debug/determinism, ${negatives.length} diagnostics + ` +
      `${unhandledSources.length} runtime failure codes ok`,
  );
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
