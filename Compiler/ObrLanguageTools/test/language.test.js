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
