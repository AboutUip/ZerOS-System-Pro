"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const { check, executable, parseDiagnostic } = require("../src/compiler");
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
