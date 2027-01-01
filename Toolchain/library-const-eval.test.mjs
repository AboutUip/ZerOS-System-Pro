/**
 * Regression: cross-module constant initializers evaluate independently of
 * header load order (qualified names, nested imports and the public obr.fs.binary
 * header) while same-module forward references and private/source leakage stay
 * rejected. The compiler can be overridden with OBRC for isolated builds.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { languageTestWork } from "./obr-language-test-work.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const compiler = process.env.OBRC
  ? path.resolve(process.env.OBRC)
  : path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
const lib = path.join(repo, "Compiler/ObrCompiler/lib");
const require = createRequire(import.meta.url);
const zbinView = require("../Compiler/ObrLanguageTools/codecs/zbinView.js");
const work = languageTestWork("library-const-eval");

const { outputFiles } = await build({
  stdin: {
    contents: 'export { ZerOS } from "./Native/ZbinRuntime";',
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const { ZerOS } = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));

const compilerEnv = { ...process.env };
const pathKey = Object.keys(compilerEnv).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
compilerEnv[pathKey] = [
  path.dirname(compiler),
  path.join(repo, "Compiler/ObrCompiler"),
  compilerEnv[pathKey] ?? "",
].filter(Boolean).join(path.delimiter);

const write = (relative, text) => {
  const file = path.join(work, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
  return file;
};
const run = (args) => spawnSync(compiler, args, {
  cwd: work,
  encoding: "utf8",
  timeout: 120000,
  windowsHide: true,
  env: compilerEnv,
});
const expectOk = (label, args) => {
  const result = run(args);
  assert.equal(result.status, 0, `${label}: ${result.stderr || result.stdout || result.error?.message}`);
  return result;
};
const expectFail = (label, args, needle) => {
  const result = run(args);
  assert.equal(result.status, 1, `${label}: should fail\n${result.stdout}\n${result.stderr}`);
  const output = `${result.stderr ?? ""}\n${result.stdout ?? ""}`;
  assert.ok(output.includes(needle), `${label}: missing "${needle}" in\n${output}`);
  assert.equal(fs.existsSync(args[args.indexOf("-o") + 1]), false, `${label}: no output on failure`);
};

try {
  /* Header constants referencing another module's qualified constant through a
     nested import chain. Source import order deliberately puts dependents first. */
  write("obr/base.mr", [
    "namespace obr {",
    "namespace base {",
    "const long Base = 262144L;",
    "}",
    "}",
  ].join("\n"));
  write("obr/mid.mr", [
    "import obr.base;",
    "namespace obr {",
    "namespace mid {",
    "const long Mid = obr::base::Base + 1L;",
    "}",
    "}",
  ].join("\n"));
  write("obr/leaf.mr", [
    "import obr.mid;",
    "namespace obr {",
    "namespace leaf {",
    "const long Leaf = obr::mid::Mid + 2L;",
    "}",
    "}",
  ].join("\n"));
  const repro = write("repro.obr", [
    "#VERSION 2",
    "import obr.leaf;",
    "import obr.base;",
    "import obr.mid;",
    "deRfun main(): long {",
    "  return obr::leaf::Leaf;",
    "}",
  ].join("\n"));
  const reproOut = path.join(work, "repro.zbin");
  expectOk("cross-module qualified const", [
    repro, "-I", work, "-o", reproOut,
  ]);
  const bytes = fs.readFileSync(reproOut);
  const foldedLiteral = (262147).toString(16).padStart(16, "0");
  assert.match(zbinView.formatZbinText(bytes), new RegExp(`:\\s*const D=\\d+ A=0 B=0 C=0 W=0 I=0x${foldedLiteral}\\b`),
    "nested constants fold into one literal");
  const installed = new ZerOS.Hardware.Cpu.ZbinRuntime().loadExecutable(bytes, { sourceFile: "repro.zbin" });
  const result = installed.core.runSlice(100000);
  assert.equal(result.kind, "halt", result.fault?.message);
  assert.equal(installed.core.getRegister(0), 262147n, "nested constants evaluate to the correct result");

  /* Real public headers: obr.fs.binary::MaxBytes forwards to obr::stream::MaxBytes. */
  const publicUse = write("public-use.obr", [
    "#VERSION 2",
    "import obr.fs.binary;",
    "import obr.fs.stream;",
    "deRfun main(): long {",
    "  return obr::binary::MaxBytes + obr::stream::MaxBytes;",
    "}",
  ].join("\n"));
  const publicOut = path.join(work, "public-use.zlo");
  expectOk("public binary/stream constants", [
    "-c", publicUse, "-I", lib, "-o", publicOut,
  ]);
  assert.equal(zbinView.parseZbin(fs.readFileSync(publicOut)).kindName, "object");

  /* Same-module forward references remain ordered by declaration. */
  const badForward = write("bad-forward.obr", [
    "const long First = Second + 1L;",
    "const long Second = 2L;",
    "deRfun main(): long { return First; }",
  ].join("\n"));
  expectFail("same-module forward const", [
    "-c", badForward, "-o", path.join(work, "bad-forward.zlo"),
  ], "常量只能使用字面量");

  /* Header constants still cannot reach back into source-file constants. */
  write("sdep.mr", [
    "namespace obr {",
    "namespace sdep {",
    "const long FromSource = LeakedSource;",
    "}",
    "}",
  ].join("\n"));
  const badSource = write("bad-source.obr", [
    "import sdep;",
    "const long LeakedSource = 9L;",
    "deRfun main(): long { return obr::sdep::FromSource; }",
  ].join("\n"));
  expectFail("header cannot read source const", [
    "-c", badSource, "-I", work, "-o", path.join(work, "bad-source.zlo"),
  ], "常量只能使用字面量");

  /* On-demand resolution still honors private constant visibility. */
  write("priv.mr", [
    "namespace obr {",
    "namespace priv {",
    "private const long Hidden = 7L;",
    "}",
    "}",
  ].join("\n"));
  write("usepriv.mr", [
    "import priv;",
    "namespace obr {",
    "namespace leaked {",
    "const long Leak = obr::priv::Hidden;",
    "}",
    "}",
  ].join("\n"));
  const usePriv = write("use-priv.obr", [
    "import usepriv;",
    "import priv;",
    "deRfun main(): long { return obr::leaked::Leak; }",
  ].join("\n"));
  expectFail("private const across modules", [
    "-c", usePriv, "-I", work, "-o", path.join(work, "use-priv.zlo"),
  ], "访问私有常量");

  /* Mutually dependent header constants are diagnosed instead of looping. */
  write("cyclea.mr", [
    "import cycleb;",
    "namespace obr {",
    "namespace ca {",
    "const long A = obr::cb::B;",
    "}",
    "}",
  ].join("\n"));
  write("cycleb.mr", [
    "import cyclea;",
    "namespace obr {",
    "namespace cb {",
    "const long B = obr::ca::A;",
    "}",
    "}",
  ].join("\n"));
  const cycle = write("cycle.obr", [
    "import cyclea;",
    "import cycleb;",
    "deRfun main(): long { return obr::ca::A; }",
  ].join("\n"));
  expectFail("constant cycle", [
    "-c", cycle, "-I", work, "-o", path.join(work, "cycle.zlo"),
  ], "常量循环引用");

  console.log("library-const-eval: cross-module qualified constants, nested imports and guards ok");
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
