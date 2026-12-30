"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { check, executable, parseDiagnostic, parseJsonDiagnostics, parseLegacyDiagnostic } = require("../src/compiler");
const { Project } = require("../src/project");
const { request } = require("../src/query");
const root = path.resolve(__dirname, "../../..");
const compiler = executable(root, process.env.OBRC);
const file = path.join(root, "Compiler", "ObrLanguageTools", "test", "sample.obr");

test("真实 obrc -c -S：独立编译、未保存快照、失败传播、无源码目录残留", { skip: !fs.existsSync(compiler) }, async () => {
  const signal = new AbortController().signal;
  const opt = { compiler, file, dirs: [path.join(root, "Compiler/ObrCompiler/lib")], signal };
  const valid = await check({ ...opt, snapshot: "import obr.sys.math;\ndeRfun value(int x): int { return obr::math::abs(x); }" });
  assert.equal(valid.ok, true, valid.output);
  assert.ok(["lint-json", "legacy"].includes(valid.mode));
  assert.deepEqual(valid.diagnostics, []);
  const error = await check({ ...opt, snapshot: "deRfun value(): int {\n return missingName;\n}" });
  assert.equal(error.ok, false);
  assert.match(error.output, /missingName/);
  if (error.output.includes("sample.obr:")) {
    assert.equal(parseDiagnostic(error.output, file, ["", " return missingName;", "}"])[0].line, 1);
  }
  assert.ok(!fs.existsSync(file));
  assert.ok(!fs.existsSync(path.join(path.dirname(file), "sample.zlo")));
});

test("真实标准库：中文悬浮、命名空间以及 -I 解析", async () => {
  const proc = path.join(root, "Compiler/ObrCompiler/lib/obr/proc/proc.mr");
  const project = new Project();
  project.configure(root, [proc]);
  const code = "import obr.proc.proc;\ndeRfun value(): long { return obr::proc::home(); }";
  project.set(file, code, 1);
  const found = await request(project, { root, file, line: 1, col: code.split("\n")[1].indexOf("home"), action: "hover" });
  assert.equal(found[0].full, "obr::proc::home");
  assert.match(found[0].doc, /界限起点/);
  const impl = await request(project, { root, file, line: 1, col: code.split("\n")[1].indexOf("home"), action: "implementation" });
  assert.equal(impl[0].file, proc.replace(/\.mr$/, ".obr"));
  assert.deepEqual((await request(project, { root, file, action: "compiler" })).dirs, [path.join(root, "Compiler/ObrCompiler/lib")]);
});

test("JSON lint 诊断映射：保留 code/severity/help/stage，过滤其它文件与无效位置", () => {
  const lines = ["first", "  second line"];
  const input = JSON.stringify({
    diagnostics: [
      { code: "W1", severity: "warning", message: "warn msg", file, line: 2, column: 3, help: "read help", stage: "sema" },
      { code: "E-OTHER", severity: "error", message: "header error", file: path.join(root, "Compiler/ObrCompiler/lib/api.mr"), line: 1, column: 1 },
      { code: "E-LINE", severity: "error", message: "bad line", file, line: 99, column: 1 },
      { code: "E-COL", severity: "error", message: "bad column", file, line: 1, column: 99 },
      { message: "no code, no column", file: path.basename(file), line: 1 }
    ]
  });
  const parsed = parseJsonDiagnostics(input, file, lines);
  assert.deepEqual(parsed, [
    { line: 1, start: 2, end: 3, message: "warn msg", severity: "warning", code: "W1", help: "read help", stage: "sema" },
    { line: 0, start: 0, end: 5, message: "no code, no column", severity: "error" }
  ]);
  assert.deepEqual(parseDiagnostic(input, file, lines), parsed);
  assert.equal(parseJsonDiagnostics("not json", file, lines), null);
  assert.deepEqual(parseLegacyDiagnostic(`${path.basename(file)}:2:3: bad`, file, lines),
    [{ line: 1, start: 2, end: 3, message: "bad" }]);
});

function mockCompiler(dir, name, behavior) {
  const script = path.join(dir, name);
  const source = `"use strict";
const args = process.argv.slice(2);
const behavior = ${JSON.stringify(behavior)};
if (!behavior.oldCompiler && args.includes("--lint") && args.some(a => a.startsWith("--diagnostic-format=json"))) {
  const input = args[2];
  const diagnostics = (behavior.diagnostics || []).map(item => ({
    ...item, file: item.file === "@CURRENT@" ? input : item.file
  }));
  process.stdout.write(JSON.stringify({ diagnostics }));
  const error = diagnostics.some(item => item.severity === "error");
  process.exit(behavior.code !== undefined ? behavior.code : (error ? 1 : 0));
}
if (args[0] === "--legacy" && args.includes("-c") && args.includes("-S")) {
  const input = args[3];
  if (behavior.legacyFail === true) {
    process.stderr.write(input + ":2:3: legacy missingName\\n");
    process.exit(1);
  }
  process.exit(0);
}
process.stderr.write("mock: unsupported arguments " + args.join(" ") + "\\n");
process.exit(2);
`;
  fs.writeFileSync(script, source, "utf8");
  return script;
}

test("编译器适配：优先新 --lint JSON（错误/警告），旧版拒绝参数时回退 --legacy -c -S", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "obr-tools-compiler-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const snapshot = "#VERSION 2\ndeRfun value(): int {\n  return 1;\n}";
  const signal = new AbortController().signal;
  const base = { file, dirs: [], snapshot, signal };

  const validMock = mockCompiler(dir, "new-valid.js", { diagnostics: [] });
  const valid = await check({ ...base, compiler: validMock });
  assert.equal(valid.ok, true, valid.output);
  assert.equal(valid.mode, "lint-json");
  assert.deepEqual(valid.diagnostics, []);

  const warnMock = mockCompiler(dir, "new-warning.js", {
    code: 0,
    diagnostics: [
      { code: "W100", severity: "warning", message: "warning message", file: "@CURRENT@", line: 1, column: 1, help: "warning help" },
      { code: "E-HEAD", severity: "error", message: "header issue", file: "api.mr", line: 1, column: 1 }
    ]
  });
  const warning = await check({ ...base, compiler: warnMock });
  assert.equal(warning.ok, true, warning.output);
  assert.equal(warning.mode, "lint-json");
  assert.equal(warning.output, "");
  assert.deepEqual(warning.diagnostics, [
    { line: 0, start: 0, end: 1, message: "warning message", severity: "warning", code: "W100", help: "warning help" }
  ]);

  const errorMock = mockCompiler(dir, "new-error.js", {
    diagnostics: [
      { code: "E200", severity: "error", message: "boom error", file: "@CURRENT@", line: 3, column: 3, help: "fix boom", stage: "sema" },
      { code: "E-HEAD", severity: "error", message: "header error", file: "api.mr", line: 2 },
      { code: "E-LINE", severity: "error", message: "out of range", file: "@CURRENT@", line: 99, column: 1 },
      { code: "E-COL", severity: "error", message: "out of column", file: "@CURRENT@", line: 3, column: 99 }
    ]
  });
  const failed = await check({ ...base, compiler: errorMock });
  assert.equal(failed.ok, false);
  assert.equal(failed.mode, "lint-json");
  assert.deepEqual(failed.diagnostics, [
    { line: 2, start: 2, end: 3, message: "boom error", severity: "error", code: "E200", help: "fix boom", stage: "sema" }
  ]);
  assert.match(failed.output, /boom error/);

  const legacyFail = mockCompiler(dir, "old-fail.js", { oldCompiler: true, legacyFail: true });
  const fallback = await check({ ...base, compiler: legacyFail });
  assert.equal(fallback.ok, false);
  assert.equal(fallback.mode, "legacy");
  assert.match(fallback.output, /legacy missingName/);
  assert.deepEqual(fallback.diagnostics, [
    { line: 1, start: 2, end: 3, message: "legacy missingName" }
  ]);

  const legacyValid = mockCompiler(dir, "old-valid.js", { oldCompiler: true, legacyFail: false });
  const fallbackOk = await check({ ...base, compiler: legacyValid });
  assert.equal(fallbackOk.ok, true, fallbackOk.output);
  assert.equal(fallbackOk.mode, "legacy");
  assert.deepEqual(fallbackOk.diagnostics, []);
});
