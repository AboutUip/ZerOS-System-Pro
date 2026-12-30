"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { Worker } = require("node:worker_threads");
const { once } = require("node:events");
const { Source } = require("../src/scan");
const { analyze } = require("../src/model");
const { Project, Catalog } = require("../src/project");
const { request } = require("../src/query");
const { parseDiagnostic, CompilerQueue } = require("../src/compiler");

const root = path.resolve(__dirname, "workspace");
const file = path.join(root, "app", "entry.obr");
function fixture(text, headers = {}) {
  const disk = new Map(Object.entries(headers).map(([name, value]) => [path.join(root, name), value]));
  const reads = [];
  const project = new Project(async name => {
    reads.push(name);
    assert.ok(disk.has(name), name);
    return disk.get(name);
  });
  project.configure(root, [...disk.keys()]);
  project.set(file, text, 1);
  return { project, reads, ask: (action, line, col, end) => request(project, { action, file, root, line, col, end }) };
}
const names = items => items.map(t => t.name);
const point = (line, character) => ({ line, character });
const edit = (line, start, end, text) => ({ start: point(line, start), end: point(line, end), text });

test("跨行注释、转义、字符串、#LINK 和内嵌 ZAP 不参与括号检查", () => {
  const text = `#VERSION 2\r\n#LINK /foo.obr, /bar.obr
/* } ] // " */
deRfun demo(): void {
  string s = "你好 // { \\" ] /*
  }";
  char c = '}';
  __zap__ {
    place r0, 1 ; [
  }
}`;
  const source = new Source(file, text);
  assert.deepEqual(analyze(source).issues, []);
  source.edit([edit(3, 7, 11, "name")], 2);
  assert.deepEqual(names(analyze(source).declarations), ["name"]);
  assert.equal(source.lastScanCount, 1);
  source.edit([edit(2, 0, 0, "/*\n"), edit(3, 7, 11, "next")], 3);
  assert.deepEqual(analyze(source).issues, []);
  assert.equal(analyze(source).declarations[0].at.line, 4);
});
test("只报告可确定的词法错误，修复后清除", () => {
  const source = new Source(file, "deRfun f(): void {\n  /* ]\n}");
  assert.match(analyze(source).issues[0].message, /块注释/);
  source.edit([edit(1, 6, 6, " */")], 2);
  assert.deepEqual(analyze(source).issues, []);
  source.edit([edit(2, 0, 1, "]")], 3);
  assert.equal(analyze(source).issues.length, 1);
  assert.equal(analyze(source).issues[0].line, 2);
});
test("跨行进入 ZAP，退出后恢复 Obr；增量结果与重建一致", async () => {
  const text = "deRfun f(): void {\n  __zap__\n  {\n    move r1, r2 ; ]\n  }\n  int value;\n}";
  const { ask } = fixture(text);
  assert.deepEqual(await ask("diagnostics"), []);
  assert.match((await ask("hover", 3, 5))[0].detail, /目标位址/);
  const source = new Source(file, text);
  analyze(source);
  for (const [i, change] of [
    edit(0, 0, 0, "/*\n"),
    edit(2, 0, 0, "*/\n"),
    edit(3, 2, 9, "int x;"),
    edit(0, 0, 2, "//"),
    edit(3, 2, 8, "__zap__")
  ].entries()) {
    source.edit([change], i + 2);
    const fresh = new Source(file, source.lines.join("\n"));
    assert.deepEqual(analyze(source).issues, analyze(fresh).issues);
    assert.deepEqual(analyze(source).ts, analyze(fresh).ts);
  }
});
test("函数指针、嵌套容器、注解、结构、作用域和重载", async () => {
  const text = `@Packed struct Pair { long left; long right; }
class Box[T] { T value; private long secret; deRfun get(): T { return value; } }
@Fails deRfun run(ref Pair p, fn(map[int, string], int): long callback): int {
  Box[Pair] box;
  list[Pair] rows;
  { int inner = 1; }
  box.
  box.value.
  rows[0].
  p.
  // p.
}`;
  const { ask } = fixture(text);
  assert.deepEqual(names(await ask("complete", 6, 6)), ["value", "get"]);
  assert.deepEqual(names(await ask("complete", 7, 12)), ["left", "right"]);
  assert.deepEqual(names(await ask("complete", 8, 10)), ["left", "right"]);
  assert.deepEqual(names(await ask("complete", 9, 4)), ["left", "right"]);
  assert.deepEqual(await ask("complete", 10, 7), []);
  const locals = names(await ask("complete", 6, 2));
  assert.ok(locals.includes("callback") && locals.includes("p") && !locals.includes("inner"));
  const run = (await ask("hover", 2, 15))[0];
  assert.equal(run.params.length, 2);
  assert.equal(run.params[1].type, "fn(map[int, string], int): long");
});
test("链式调用、继承、参数提示嵌套实参、局部遮蔽", async () => {
  const { ask } = fixture(`class Base { int n; }
class Child : Base { long child; }
deRfun make(): Child { return new Child(); }
deRfun foo(int a, long b): void {}
deRfun work(int arg): void {
  { string arg; arg.sub(1, 2); }
  make().
  foo(make().n, 1L);
  int x = arg;
}`);
  assert.deepEqual(names(await ask("complete", 6, 9)), ["child", "n"]);
  assert.equal((await ask("signature", 7, 16)).parameter, 1);
  assert.equal((await ask("hover", 5, 17))[0].type, "string");
  assert.equal((await ask("hover", 8, 11))[0].type, "int");
});
test("导入闭包去环、只读依赖、未保存头文件优先与关闭后回退", async () => {
  const headers = {
    "app/a.mr": "import b;\nnamespace demo { /* 计算总数 */ deRfun total(long a): long;\ndeRfun total(int a): int; }",
    "app/b.mr": "import a;\nstruct Pair { int x; }",
    "other/a.mr": "struct Wrong {}",
    "other/unrelated.mr": "struct Noise {}"
  };
  const { ask, reads, project } = fixture("import a;\ndeRfun f(): void { demo::total(1); }", headers);
  const found = await ask("hover", 1, 27);
  assert.equal(found.length, 2);
  assert.equal(found[0].params[0].type, "int");
  assert.equal(found.find(s => s.params[0].type === "long").doc, "计算总数");
  assert.equal((await ask("definition", 1, 26))[0].file, path.join(root, "app/a.mr"));
  assert.equal((await ask("signature", 1, 31)).all.length, 2);
  assert.equal(reads.length, 2);
  project.edit(file, [edit(1, 31, 32, "2")], 2);
  await ask("complete", 1, 25);
  assert.equal(reads.length, 2);
  const header = path.join(root, "app/a.mr");
  project.set(header, "namespace demo { deRfun changed(): void; }", 3);
  assert.deepEqual(names(await ask("complete", 1, 25)), ["changed"]);
  project.close(header);
  assert.deepEqual(names(await ask("complete", 1, 25)), ["total", "total"]);
});
test("标准库点路径与星号只选直接子模块，提供显式自动导入", async () => {
  const files = {
    "Compiler/ObrCompiler/lib/obr/sys/math.mr": "namespace obr { namespace math { deRfun max(int a, int b): int; } }",
    "Compiler/ObrCompiler/lib/obr/sys/inner/more.mr": "struct More {}"
  };
  const { ask, project } = fixture("deRfun f(): void { obr::math::", files);
  assert.equal((await ask("complete", 0, 30))[0].autoImport, "obr.sys.math");
  project.set(file, "import obr.sys.*;\ndeRfun f(): void { obr::math::", 2);
  assert.equal((await ask("complete", 1, 30))[0].autoImport, undefined);
  assert.equal((await ask("compiler")).dependencies.length, 2);
  project.set(file, "import obr.sys.", 3);
  assert.ok(names(await ask("complete", 0, 15)).includes("math"));
});
test("同级歧义不乱选，-I 可消除歧义", () => {
  const files = ["a", "b"].map(dir => path.join(root, dir, "data.mr"));
  assert.equal(new Catalog(root, files).resolve(file, "data"), undefined);
  assert.equal(new Catalog(root, files, [path.join(root, "b")]).resolve(file, "data").file, files[1]);
});
test("编译器消息必须明确指向当前文件与合法行号", () => {
  const input = `${file}:2: f: 错误\n无行号\nother.obr:2: bad\n${file}:47: bad`;
  assert.deepEqual(parseDiagnostic(input, file, ["", "  here"]), [{ line: 1, start: 2, end: 6, message: "f: 错误" }]);
});
test("连续保存取消旧检查，串行保留最新版本", async () => {
  const q = new CompilerQueue();
  const seen = [];
  q.enqueue(file, signal => new Promise(resolve => signal.addEventListener("abort", () => { seen.push("aborted"); resolve(); })), assert.fail);
  q.enqueue(file, async () => { seen.push("obsolete"); }, assert.fail);
  await new Promise(resolve => q.enqueue(file, async () => { seen.push("new"); resolve(); }, assert.fail));
  assert.deepEqual(seen, ["aborted", "new"]);
});
test("真实 worker 收到版本增量后拒绝旧版本位置", async t => {
  const worker = new Worker(path.resolve(__dirname, "../src/worker.js"));
  t.after(() => worker.terminate());
  const send = async version => {
    worker.postMessage({ id: version, action: "outline", root, file, version });
    return (await once(worker, "message"))[0];
  };
  worker.postMessage({ action: "open", file, version: 1, text: "struct Old {}" });
  worker.postMessage({ action: "edit", file, version: 2, changes: [edit(0, 7, 10, "New")] });
  assert.equal((await send(1)).data, undefined);
  assert.deepEqual(names((await send(2)).data), ["New"]);
});
test("镜像反汇编支持 ZPB1 版本 3、导入模块名与新增操作码", () => {
  const { decodeImage, formatImageText } = require("../codecs/imageView");
  const u16 = value => [value & 0xff, (value >> 8) & 0xff];
  const u32 = value => [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, (value >> 24) & 0xff];
  const code = [
    54, 0, 0, 1, 2, 3, 4, 5,       // gpu.accel
    103, 0, 0, 1, 2, 3, 4,         // scanv
    104, 0, 0, 1, 2, 3,            // compare
    105, 0, 0, 1, 2, 3,            // sum16
    93, 0, 0, 1, 2                 // aidx signal
  ];
  const link = [
    ...u16(1), ...u16(0), ...u32(1), ...u32(1), ...u32(0),
    4, ...Buffer.from("main", "ascii"), ...u32(0),
    3, ...Buffer.from("foo", "ascii"),
    1, ...Buffer.from("m", "ascii"), ...u32(2)
  ];
  const bytes = Uint8Array.from([
    0x5a, 0x50, 0x42, 0x31, ...u16(3), ...u16(1), ...u32(5), ...u32(code.length),
    ...code, ...link
  ]);
  const image = decodeImage(bytes);
  assert.equal(image.ok, true, image.error);
  assert.equal(image.version, 3);
  assert.equal(image.span, code.length);
  assert.equal(image.steps.length, 5);
  assert.equal(image.steps[0].text, "gpu.accel r0, r1, r2, r3, r4, r5");
  assert.equal(image.steps[1].text, "scanv r0, r1, r2, r3, r4");
  assert.equal(image.steps[2].text, "compare r0, r1, r2, r3");
  assert.equal(image.steps[3].text, "sum16 r0, r1, r2, r3");
  assert.equal(image.steps[4].text, "aidx r0, r1, r2, 1");
  assert.deepEqual(image.imports, [{ name: "foo", module: "m", index: 2 }]);
  const text = formatImageText(bytes, "");
  assert.match(text, /版本 3/);
  assert.match(text, /foo <- m @ 2/);
});
test("原生镜像反汇编支持新增 escape 编码", () => {
  const { decodeNative } = require("../codecs/nativeView");
  const regs = [0, 7, 6, 2, 1, 8];
  const code = [
    0x0f, 0x3f, 0x46, ...regs.slice(0, 5), // scanv r0..r4
    0x0f, 0x3f, 0x3e, ...regs.slice(0, 4), // move r0..r3
    0x0f, 0x3f, 0x43, ...regs.slice(0, 6), // spread r0..r5
    0x0f, 0x3f, 0x48, ...regs.slice(0, 4)  // sum16 r0..r3
  ];
  const header = [0x5a, 0x4e, 0x42, 0x31, 1, 0, 0, 0,
    code.length & 0xff, (code.length >> 8) & 0xff, (code.length >> 16) & 0xff, (code.length >> 24) & 0xff];
  const image = decodeNative(Uint8Array.from([...header, ...code]));
  assert.equal(image.ok, true, image.error);
  assert.deepEqual(image.steps.map(step => step.text), [
    "scanv r0, r1, r2, r3, r4",
    "move r0, r1, r2, r3",
    "spread r0, r1, r2, r3, r4, r5",
    "sum16 r0, r1, r2, r3"
  ]);
});

test("新语法：namespace/using、类型别名、元组解构、注解与多级指针不产生结构误报", async () => {
  const text = `#VERSION 2
#DYN
using Handle = long;
using PP = long**;
using CVP = const volatile long*;
using Maybe = Option[long];
using Res = Result[long, string];
using T = tuple[int, long];
using CD = complex[double];
using Money = fixed[16];
using VI = vector[int, 4];
namespace app {
  using Local = Handle;
  enum Kind : ulong { One = 1, Two = 2 }
  @Packed struct Wire { byte tag; int** pp; long tail; }
  @Friend(Peer) class Box[T] {
    private T value;
    const long* cp;
    array[int, 4] inlineArr;
    deRfun Box(T v): void { value = v; }
    deRfun get(): T { return value; }
    @Overwrite deRfun area(): long { return 1L; }
    @Destruct deRfun cleanup(): void {}
    @Callfun(app.obr) deRfun guarded(): void {}
    @Fails deRfun risky(): long { return 0L; }
  }
  class Peer { deRfun peek(Box[long] b): long { return 0L; } }
  interface Shape { @Fails deRfun area(): long; }
  class Rect implements Shape { deRfun Rect(): void {} @Fails deRfun area(): long { return 2L; } }
  namespace math { deRfun add(long a, long b): long { return a + b; } }
  const long Base = 10L;
}
using app::math::add;
using namespace app::math;
deRfun make(): closure(long): long { return lambda(long x): long { return x + 1L; }; }
async deRfun step(long v): long { return v; }
async deRfun chain(long v): long { long a = await step(v); return a; }
@Fails deRfun work(ref long total, out long got, fn(long): long cb): long {
  defer total = 0L;
  assert total >= 0L, "nonneg";
  try {
    long** pp = null;
    const volatile long* cv = null;
    array[long, 3] arr;
    long v = arr[0];
    var (a, b) = (1, 2L);
    long x = cb(a + b);
    return x;
  } catch (fail e) {
    throw fail.of(e.code, "bad");
  }
  return 0L;
}`;
  const { ask } = fixture(text);
  assert.deepEqual(await ask("diagnostics"), []);
  const symbols = await ask("outline");
  const namesKinds = symbols.map(s => `${s.kind}:${s.full}`);
  assert.ok(namesKinds.includes("typeAlias:Maybe"));
  assert.ok(namesKinds.includes("namespace:app"));
  assert.ok(namesKinds.includes("method:app::Box::area"));
  assert.ok(namesKinds.includes("field:app::Box::cp"));
  assert.ok(namesKinds.includes("enumMember:app::Kind::One"));
  const hovered = await ask("hover", 5, 8); // using Maybe = Option[long];
  assert.equal(hovered[0].kind, "typeAlias");
  assert.equal(hovered[0].type, "Option[long]");
});

test("Option/Result/complex/fixed/vector/tuple 的悬浮、成员补全与静态构造", async () => {
  const text = `#VERSION 2
using Maybe = Option[long];
using Res = Result[long, string];
using Money = fixed[16];
using CD = complex[double];
using VI = vector[int, 4];
using T = tuple[int, long];
deRfun make(): Maybe { return some(42L); }
deRfun work(): long {
  Maybe a = make();
  Res r = Result[long, string]::Ok(5L);
  CD z = complex[double](1.0D, 2.0D);
  CD c = z.conj();
  Money m = Money::fromRaw(7L);
  long raw = m.raw();
  VI v = vector[int, 4](1, 2, 3, 4);
  T t = (11, 22L);
  var (d0, d1) = t;
  long total = a.unwrapOr(0L) + z.re + raw + v[0] + d0 + d1;
  a.
  r.
  z.
  m.
  Option[long]::
  Money::
  return total;
}`;
  const { ask } = fixture(text);
  assert.deepEqual(await ask("diagnostics"), []);
  const lines = text.split("\n");
  assert.deepEqual(names(await ask("complete", 19, lines[19].length)), ["isSome", "isNone", "unwrap", "unwrapOr"]);
  assert.deepEqual(names(await ask("complete", 20, lines[20].length)), ["isOk", "isErr", "unwrap", "unwrapOr", "unwrapErr", "unwrapErrOr"]);
  assert.deepEqual(names(await ask("complete", 21, lines[21].length)), ["re", "im", "conj", "real", "imag"]);
  assert.deepEqual(names(await ask("complete", 22, lines[22].length)), ["raw"]);
  assert.deepEqual(names(await ask("complete", 23, lines[23].length)), ["Some", "None"]);
  assert.deepEqual(names(await ask("complete", 24, lines[24].length)), ["fromRaw"]);
  const someHover = await ask("hover", 1, lines[1].indexOf("Maybe"));
  assert.equal(someHover[0].kind, "typeAlias");
  const okHover = await ask("hover", 10, lines[10].indexOf("Ok"));
  assert.equal(okHover[0].kind, "enumMember");
  assert.match(okHover[0].detail, /Result\[long,string\]::Ok/);
  const conjHover = await ask("hover", 12, lines[12].indexOf("conj"));
  assert.equal(conjHover[0].name, "conj");
  assert.match(conjHover[0].doc, /共轭/);
  const fromRawHover = await ask("hover", 13, lines[13].indexOf("fromRaw"));
  assert.equal(fromRawHover[0].type, "fixed[16]");
  const rawHover = await ask("hover", 14, lines[14].indexOf("raw"));
  assert.equal(rawHover[0].type, "long");
  const reHover = await ask("hover", 18, lines[18].indexOf(".re") + 1);
  assert.equal(reHover[0].type, "double");
  const unwrapHover = await ask("hover", 18, lines[18].indexOf("unwrapOr"));
  assert.equal(unwrapHover[0].owner, "Option[long]");
  assert.match(unwrapHover[0].doc, /default/);
  const d0Hover = await ask("hover", 17, lines[17].indexOf("d0,"));
  assert.equal(d0Hover[0].type, "int");
  const d1Hover = await ask("hover", 17, lines[17].indexOf("d1"));
  assert.equal(d1Hover[0].type, "long");
});

test("lambda/closure、绑定方法、泛型参数、using 跳转与闭包签名提示", async () => {
  const text = `#VERSION 2
namespace app {
  const long Base = 10L;
  deRfun add(long a, long b): long { return a + b; }
  class Counter {
    long n;
    deRfun Counter(long v): void { n = v; }
    deRfun bump(): long { n = n + 1L; return n; }
  }
  deRfun id[T](T x): T { return x; }
}
using app::add;
using app::Counter;
using app::id;
deRfun apply(tuple[int, long] t, Option[long] o, closure(long): long cb): long { return 0L; }
deRfun work(long start): long {
  Counter counter = new Counter(start);
  closure(long): long f = &counter.bump;
  closure(long, long): long g = lambda(long x, long y): long { return x + y + start; };
  return f() + g(1L, 2L) + add(1L, 2L) + id[long](start);
}`;
  const { ask } = fixture(text);
  assert.deepEqual(await ask("diagnostics"), []);
  const lines = text.split("\n");
  const usingHover = await ask("hover", 11, lines[11].indexOf("add"));
  assert.equal(usingHover[0].full, "app::add");
  assert.equal(usingHover[0].kind, "function");
  const def = await ask("definition", 19, lines[19].indexOf("add("));
  assert.equal(def[0].name, "add");
  assert.equal(def[0].at.line, 3);
  const lambdaHover = await ask("hover", 18, lines[18].indexOf("lambda"));
  assert.equal(lambdaHover[0].kind, "keyword");
  assert.match(lambdaHover[0].doc, /闭包/);
  const paramHover = await ask("hover", 18, lines[18].indexOf("long x") + 5);
  assert.equal(paramHover[0].kind, "parameter");
  assert.equal(paramHover[0].type, "long");
  const capturedHover = await ask("hover", 18, lines[18].indexOf("start"));
  assert.equal(capturedHover[0].name, "start");
  assert.equal(capturedHover[0].type, "long");
  const boundHover = await ask("hover", 17, lines[17].indexOf("bump"));
  assert.equal(boundHover[0].kind, "method");
  assert.equal(boundHover[0].owner, "app::Counter");
  const genericHover = await ask("hover", 9, lines[9].indexOf("T"));
  assert.equal(genericHover[0].kind, "typeParameter");
  const sig = await ask("signature", 19, lines[19].indexOf("g(1L,") + 7);
  assert.equal(sig.parameter, 1);
  assert.deepEqual(sig.all[0].params.map(p => p.type), ["long", "long"]);
  const applyHover = await ask("hover", 14, lines[14].indexOf("apply"));
  assert.equal(applyHover[0].params[0].type, "tuple[int, long]");
  assert.equal(applyHover[0].params[1].type, "Option[long]");
  assert.equal(applyHover[0].params[2].type, "closure(long): long");
  const lambdaComplete = await ask("complete", 18, lines[18].indexOf("x + y"));
  assert.ok(names(lambdaComplete).includes("x") && names(lambdaComplete).includes("y") && names(lambdaComplete).includes("start"));
});

test("memory::* 内建兜底文档与补全、语义高亮覆盖类型别名/方法/解构变量", async () => {
  const text = `using Maybe = Option[long];
deRfun f(Maybe o): long {
  var (a, b) = (1, 2L);
  byte* block = memory::alloc(64L);
  memory::free(block);
  return o.unwrapOr(a) + b;
}`;
  const { ask } = fixture(text);
  assert.deepEqual(await ask("diagnostics"), []);
  const lines = text.split("\n");
  const allocHover = await ask("hover", 3, lines[3].indexOf("alloc"));
  assert.equal(allocHover[0].owner, "memory");
  assert.equal(allocHover[0].type, "byte*");
  assert.match(allocHover[0].doc, /16 字节对齐/);
  const freeHover = await ask("hover", 4, lines[4].indexOf("free"));
  assert.equal(freeHover[0].type, "long");
  assert.match(freeHover[0].doc, /-22/);
  const memCompletion = names(await ask("complete", 3, lines[3].indexOf("memory::") + 8));
  assert.ok(memCompletion.includes("alloc") && memCompletion.includes("free") && memCompletion.includes("move"));
  const tokens = await ask("tokens", 0, 0, lines.length - 1);
  const sourceLine = line => lines[line];
  const has = (line, word, kind) => tokens.some(t => t[0] === line && t[3] === kind &&
    sourceLine(line).slice(t[1], t[1] + t[2]) === word);
  assert.ok(has(0, "Maybe", "typeAlias"));
  assert.ok(has(2, "a", "variable"));
  assert.ok(has(5, "unwrapOr", "method"));
  assert.ok(has(3, "alloc", "function"));
});

test("补全与签名覆盖 using 名称、泛型别名基名、推断构造与 @Fails 局部闭包", async () => {
  const text = `#VERSION 2
using BoxGen = Box;
class Box[T] { T value; deRfun Box(T v): void { value = v; } deRfun get(): T { return value; } }
namespace lib { deRfun helper(long x): long { return x; } }
using namespace lib;
deRfun work(): long {
  BoxGen[long] b = new BoxGen[long](1L);
  @Fails closure(long): long safe = lambda(long x): long { return x; };
  b.
  some(42L).
  complex[double](1.0D, 2.0D).
  return helper(1L) + b.get() + safe(1L);
}`;
  const { ask } = fixture(text);
  assert.deepEqual(await ask("diagnostics"), []);
  const lines = text.split("\n");
  const boxMembers = names(await ask("complete", 8, lines[8].length));
  assert.ok(boxMembers.includes("value") && boxMembers.includes("get"));
  const optionMembers = names(await ask("complete", 9, lines[9].length));
  assert.ok(optionMembers.includes("isSome") && optionMembers.includes("unwrapOr"));
  const complexMembers = names(await ask("complete", 10, lines[10].length));
  assert.ok(complexMembers.includes("re") && complexMembers.includes("conj"));
  const usingComplete = names(await ask("complete", 11, lines[11].indexOf("helper") + 2));
  assert.ok(usingComplete.includes("helper"));
  const safeHover = await ask("hover", 7, lines[7].indexOf("safe"));
  assert.match(safeHover[0].type, /@Fails closure\(long\): long/);
  const complexSig = await ask("signature", 10, lines[10].indexOf("2.0D"));
  assert.equal(complexSig.parameter, 1);
  assert.equal(complexSig.all[0].name, "complex[double]");
});

test("结构 lint 负例：非法注解、元组解构、缺分号与非法位置", () => {
  const cases = [
    ["未知注解", "@Mystery deRfun f(): void {}", /未知注解 @Mystery/],
    ["@Packed 放错位置", "@Packed class C { }", /@Packed 只能写在 struct 声明前/],
    ["@Overwrite 放错位置", "@Overwrite deRfun f(): void {}", /类方法才能写 @Overwrite/],
    ["@Friend 缺少参数", "@Friend() class C { }", /@Friend 缺少名字/],
    ["@Callfun 写法不对", "@Callfun(!) deRfun f(): void {}", /@Callfun/],
    ["元组解构至少两个变量", "deRfun f(): void { var (a) = (1, 2); }", /元组解构至少需要两个变量/],
    ["元组解构重复变量", "deRfun f(): void { var (a, a) = (1, 2); }", /元组解构变量重复 a/],
    ["元组解构缺少等号", "deRfun f(): void { var (a, b); }", /元组解构缺少 =/],
    ["元组解构缺少右侧表达式", "deRfun f(): void { var (a, b) = ; }", /元组解构缺少右侧表达式/],
    ["元组解构缺少分号", "deRfun f(): void { var (a, b) = (1, 2) }", /元组解构缺少 ;/],
    ["字段缺少分号", "struct S { long a long b; }", /字段缺少 ;/],
    ["using 缺少分号", "using Alias = long\ndeRfun f(): void {}", /using 缺少 ;/],
    ["局部声明缺少分号", "deRfun f(): void {\n  int x = 1\n}", /声明缺少 ;/],
    ["using 在函数体内", "deRfun f(): void {\n  using X = long;\n}", /using 只能写在文件顶层或 namespace 顶层/],
    ["非法表达式注解", "deRfun f(): void {\n  @Other lambda(): void {}\n}", /@ 只接受 @Fails lambda/],
    ["namespace 后多写分号", "namespace n { deRfun f(): void {} };", /namespace 的 } 后面不能写 ;/]
  ];
  for (const [label, source, pattern] of cases) {
    const issues = analyze(new Source(file, source)).issues;
    assert.ok(issues.some(i => pattern.test(i.message)), `${label}: ${JSON.stringify(issues)}`);
  }
});
