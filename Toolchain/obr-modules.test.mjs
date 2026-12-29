/**
 * Direction B: versioned modules / local package resolution / ABI metadata.
 *
 * - manifests keep module/impl/zdll compatibility and add version/abi/depends/requires;
 * - multiple version candidates in -I directories are selected deterministically
 *   by highest satisfying version;
 * - conflicts, ambiguity, missing dependencies and dependency cycles are located diagnostics;
 * - .zdll metadata sidecar (<lib>.obrmeta) carries version/ABI and compiler/linker
 *   side preflight rejects mismatches (runtime loader stays unchanged).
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
assert.ok(fs.existsSync(compiler), `obrc is missing at ${compiler}; build ObrCompiler first`);
assert.ok(fs.existsSync(linker), `obrld is missing at ${linker}; build ObrCompiler first`);
fs.mkdirSync(path.join(repo, "dev", "tmp"), { recursive: true });
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "obr-modules-"));

const { outputFiles } = await build({
  stdin: {
    contents: `
      import { ZerOS as Zbin } from "./Native/ZbinRuntime";
      export const ZbinRuntime = Zbin.Hardware.Cpu.ZbinRuntime;
    `,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "obr-modules-runtime.ts",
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

function runTool(tool, args, expectedStatus = 0) {
  const result = spawnSync(tool, args, {
    cwd: work,
    encoding: "utf8",
    windowsHide: true,
    timeout: 120000,
  });
  assert.equal(
    result.status,
    expectedStatus,
    `${path.basename(tool)} ${args.join(" ")}: status ${result.status}\n${result.stdout}\n${result.stderr}`,
  );
  return result;
}

function run(args, expectedStatus = 0) {
  return runTool(compiler, args, expectedStatus);
}

function compile(source, includes, output, extra = [], expectedStatus = 0) {
  const args = [source, "-zbin", ...extra];
  for (const include of includes) args.push("-I", include);
  args.push("-o", output);
  return run(args, expectedStatus);
}

function expectDiagnostic(result, pattern, label) {
  assert.match(`${result.stdout}\n${result.stderr}`, pattern, label);
}

function executeZcp3(file) {
  const bytes = fs.readFileSync(path.join(work, file));
  assert.equal(bytes.subarray(0, 4).toString("ascii"), "ZBIN");
  const runtime = new ZbinRuntime();
  const installed = runtime.loadExecutable(bytes, { sourceFile: path.basename(file) });
  let result;
  for (let slice = 0; slice < 64; slice += 1) {
    result = installed.core.runSlice(2_000_000);
    if (result.kind !== "yield") break;
  }
  assert.equal(result?.kind, "halt", `${file} did not halt`);
  return installed.core.getRegister(0);
}

try {
  /* Multiple version candidates across -I directories. */
  const versions = [
    ["v1", "1.0.0", "1L"],
    ["v15", "1.5.0", "3L"],
    ["v2", "2.0.0", "2L"],
  ];
  for (const [dir, version, marker] of versions) {
    write(`${dir}/pkg/mod.mr`, `const long Marker = ${marker};\n`);
    write(`${dir}/pkg/mod.manifest`, `module pkg.mod\nversion ${version}\nabi 1\n`);
  }
  const includes = ["v1", "v15", "v2"].map((item) => path.join(work, item));
  const runMain = (expected) =>
    `#VERSION 2\nimport pkg.mod;\ndeRfun main(): int { return Marker == ${expected} ? 0 : 1; }\n`;

  write("pick-v1.obr", `#VERSION 2\nimport pkg.mod @ "1.0.0";\ndeRfun main(): int { return Marker == 1L ? 0 : 1; }\n`);
  compile("pick-v1.obr", includes, "pick-v1.zbin");
  assert.equal(executeZcp3("pick-v1.zbin"), 0n, "exact version selects 1.0.0");

  write("pick-range.obr", `#VERSION 2\nimport pkg.mod @ ">=1.0.0,<2.0.0";\ndeRfun main(): int { return Marker == 3L ? 0 : 1; }\n`);
  compile("pick-range.obr", includes, "pick-range.zbin");
  assert.equal(executeZcp3("pick-range.zbin"), 0n, "range selects highest 1.5.0");

  write("pick-caret.obr", `#VERSION 2\nimport pkg.mod @ "^1.0.0";\ndeRfun main(): int { return Marker == 3L ? 0 : 1; }\n`);
  compile("pick-caret.obr", includes, "pick-caret.zbin");
  assert.equal(executeZcp3("pick-caret.zbin"), 0n, "caret selects highest 1.x");

  write("pick-tilde.obr", `#VERSION 2\nimport pkg.mod @ "~1.0.0";\ndeRfun main(): int { return Marker == 1L ? 0 : 1; }\n`);
  compile("pick-tilde.obr", includes, "pick-tilde.zbin");
  assert.equal(executeZcp3("pick-tilde.zbin"), 0n, "tilde selects highest 1.0.x");

  write("pick-high.obr", runMain("2L"));
  compile("pick-high.obr", includes, "pick-high.zbin");
  assert.equal(executeZcp3("pick-high.zbin"), 0n, "unconstrained import picks highest 2.0.0");
  compile("pick-high.obr", [...includes].reverse(), "pick-high-rev.zbin");
  assert.deepEqual(
    fs.readFileSync(path.join(work, "pick-high.zbin")),
    fs.readFileSync(path.join(work, "pick-high-rev.zbin")),
    "resolution is independent of -I candidate order",
  );

  /* Manifest version/abi + depends/requires transitive discovery and ABI constraint. */
  write("dep-a/dep/a.mr", "const long A = 1L;\n");
  write("dep-a/dep/a.manifest", "module dep.a\nversion 1.0.0\nabi 1\ndepends dep.b >=2.0.0 abi 1\n");
  write("dep-b1/dep/b.mr", "const long B = 1L;\n");
  write("dep-b1/dep/b.manifest", "module dep.b\nversion 1.0.0\nabi 1\n");
  write("dep-b2/dep/b.mr", "const long B = 2L;\n");
  write("dep-b2/dep/b.manifest", "module dep.b\nversion 2.0.0\nabi 1\n");
  write("use-dep.obr", "#VERSION 2\nimport dep.a;\ndeRfun main(): int { return A == 1L ? 0 : 1; }\n");
  compile("use-dep.obr", [path.join(work, "dep-a"), path.join(work, "dep-b1"), path.join(work, "dep-b2")], "use-dep.zbin");
  assert.equal(executeZcp3("use-dep.zbin"), 0n, "manifest depends resolves transitively");

  write("req-a/req/a.mr", "const long RA = 1L;\n");
  write("req-a/req/a.manifest", "module req.a\nversion 1.0.0\nrequires dep.b *\n");
  write("use-req.obr", "#VERSION 2\nimport req.a;\ndeRfun main(): int { return RA == 1L ? 0 : 1; }\n");
  compile("use-req.obr", [path.join(work, "req-a"), path.join(work, "dep-b2")], "use-req.zbin");
  assert.equal(executeZcp3("use-req.zbin"), 0n, "requires is accepted as dependency alias");

  write("dep-abi-a/abi/a.mr", "const long ABA = 1L;\n");
  write("dep-abi-a/abi/a.manifest", "module abi.a\nversion 1.0.0\nabi 1\ndepends dep.b * abi 2\n");
  write("use-abi.obr", "#VERSION 2\nimport abi.a;\ndeRfun main(): int { return 0; }\n");
  let result = compile(
    "use-abi.obr",
    [path.join(work, "dep-abi-a"), path.join(work, "dep-b2")],
    "use-abi.zbin",
    [],
    1,
  );
  expectDiagnostic(result, /模块依赖的 ABI 不兼容/, "dependency ABI mismatch");

  /* Negatives: conflicts, missing, ambiguity, cycle, malformed fields, source constraint syntax. */
  write("conflict.obr", "#VERSION 2\nimport pkg.mod @ \">=3.0.0\";\ndeRfun main(): int { return 0; }\n");
  result = compile("conflict.obr", includes, "conflict.zbin", [], 1);
  expectDiagnostic(result, /版本冲突/, "version conflict");
  assert.equal(fs.existsSync(path.join(work, "conflict.zbin")), false);

  write("bad-source-constraint.obr", "#VERSION 2\nimport pkg.mod @ \">=bad\";\ndeRfun main(): int { return 0; }\n");
  result = compile("bad-source-constraint.obr", includes, "bad-src.zbin", [], 1);
  expectDiagnostic(result, /import 版本约束不合法/, "bad source constraint");

  write("star-constraint.obr", "#VERSION 2\nimport pkg.* @ \"1.0.0\";\ndeRfun main(): int { return 0; }\n");
  result = compile("star-constraint.obr", includes, "star-constraint.zbin", [], 1);
  expectDiagnostic(result, /星号导入不能带版本约束/, "star import cannot carry constraint");

  write("missing-a/missing/a.mr", "const long MA = 1L;\n");
  write("missing-a/missing/a.manifest", "module missing.a\nversion 1.0.0\ndepends absent.mod *\n");
  write("use-missing.obr", "#VERSION 2\nimport missing.a;\ndeRfun main(): int { return 0; }\n");
  result = compile("use-missing.obr", [path.join(work, "missing-a")], "use-missing.zbin", [], 1);
  expectDiagnostic(result, /找不到 absent\.mod\.mr/, "missing dependency");

  write("amb1/amb/mod.mr", "const long X = 1L;\n");
  write("amb1/amb/mod.manifest", "module amb.mod\nversion 1.0.0\n");
  write("amb2/amb/mod.mr", "const long X = 2L;\n");
  write("amb2/amb/mod.manifest", "module amb.mod\nversion 1.0.0\n");
  write("use-amb.obr", "#VERSION 2\nimport amb.mod;\ndeRfun main(): int { return 0; }\n");
  result = compile("use-amb.obr", [path.join(work, "amb1"), path.join(work, "amb2")], "use-amb.zbin", [], 1);
  expectDiagnostic(result, /模块版本歧义 amb\.mod 1\.0\.0/, "same version ambiguity");

  write("unv1/unv/mod.mr", "const long U = 1L;\n");
  write("unv2/unv/mod.mr", "const long U = 2L;\n");
  write("use-unv.obr", "#VERSION 2\nimport unv.mod;\ndeRfun main(): int { return 0; }\n");
  result = compile("use-unv.obr", [path.join(work, "unv1"), path.join(work, "unv2")], "use-unv.zbin", [], 1);
  expectDiagnostic(result, /模块名对应了两个头文件/, "legacy unversioned ambiguity is preserved");

  write("cyc-a/cyc/a.mr", "const long CA = 1L;\n");
  write("cyc-a/cyc/a.manifest", "module cyc.a\nversion 1.0.0\ndepends cyc.b *\n");
  write("cyc-b/cyc/b.mr", "const long CB = 1L;\n");
  write("cyc-b/cyc/b.manifest", "module cyc.b\nversion 1.0.0\ndepends cyc.a *\n");
  write("use-cyc.obr", "#VERSION 2\nimport cyc.a;\ndeRfun main(): int { return 0; }\n");
  result = compile("use-cyc.obr", [path.join(work, "cyc-a"), path.join(work, "cyc-b")], "use-cyc.zbin", [], 1);
  expectDiagnostic(result, /模块依赖成环/, "dependency cycle");

  const malformed = [
    ["bad-version", "bad.version", "bad/version", "module bad.version\nversion banana\n", /version 不合法/],
    ["bad-abi", "bad.abi", "bad/abi", "module bad.abi\nabi x\n", /abi 不合法/],
    ["bad-version-support", "bad.abi2", "bad/abi2", "module bad.abi2\nabi 9\n", /ABI 版本 9 不受支持/],
    ["bad-dep-shape", "bad.dep", "bad/dep", "module bad.dep\nversion 1.0.0\ndepends dep.b\n", /依赖要写成/],
    ["bad-dep-constraint", "bad.depc", "bad/depc", "module bad.depc\nversion 1.0.0\ndepends dep.b >=bad\n", /版本约束不合法/],
  ];
  for (const [name, moduleName, relative, manifestText, pattern] of malformed) {
    write(`mal-${name}/${relative}.mr`, "const long M = 1L;\n");
    write(`mal-${name}/${relative}.manifest`, manifestText);
    write(`use-${name}.obr`, `#VERSION 2\nimport ${moduleName};\ndeRfun main(): int { return 0; }\n`);
    result = compile(`use-${name}.obr`, [path.join(work, `mal-${name}`)], `use-${name}.zbin`, [], 1);
    expectDiagnostic(result, pattern, name);
  }

  /* Legacy manifest/import compatibility: no version/abi fields, old zdll line. */
  write("old-old/old.mr", "const long OLD = 7L;\n");
  write("old-old/old.manifest", "module old\nimpl legacy.obr\nzdll a.zdll\n");
  write("old-old/legacy.obr", "const long UNUSED = 1L;\n");
  write("use-old.obr", "#VERSION 2\nimport old;\ndeRfun main(): int { return OLD == 7L ? 0 : 1; }\n");
  result = compile("use-old.obr", [path.join(work, "old-old")], "use-old.zbin");
  assert.match(result.stdout, /^zdll old a\.zdll$/m, "legacy manifest zdll output remains unchanged");
  assert.equal(executeZcp3("use-old.zbin"), 0n, "legacy manifest compiles unchanged");

  /* Versioned .zdll metadata sidecar and ABI/version preflight. */
  write("libsrc.obr", "#VERSION 2\nexport deRfun libValue(): long { return 8L; }\n");
  fs.mkdirSync(path.join(work, "zlib"), { recursive: true });
  run([
    "libsrc.obr", "-zbin", "-shared",
    "-module-name", "zlib", "-module-version", "1.2.0", "-module-abi", "1",
    "-o", path.join(work, "zlib", "libx.zdll"),
  ]);
  const metaPath = path.join(work, "zlib", "libx.zdll.obrmeta");
  assert.ok(fs.existsSync(metaPath), ".zdll metadata sidecar is written");
  const metaText = fs.readFileSync(metaPath, "utf8");
  assert.equal(metaText, "obr-module-meta 1\nmodule zlib\nversion 1.2.0\nabi 1\n");
  write("zlib/zlib.mr", "const long Z = 1L;\n");
  write("zlib/zlib.manifest", "module zlib\nversion 1.2.0\nabi 1\nzdll libx.zdll\n");
  write("use-zlib.obr", "#VERSION 2\nimport zlib;\ndeRfun main(): int { return Z == 1L ? 0 : 1; }\n");
  result = compile("use-zlib.obr", [path.join(work, "zlib")], "use-zlib.zbin");
  assert.match(result.stdout, /^zdll zlib libx\.zdll$/m, "zdll metadata match keeps legacy stdout line");
  assert.equal(executeZcp3("use-zlib.zbin"), 0n);

  fs.writeFileSync(metaPath, "obr-module-meta 1\nmodule zlib\nversion 1.2.0\nabi 0\n");
  result = compile("use-zlib.obr", [path.join(work, "zlib")], "use-zlib.zbin", [], 1);
  expectDiagnostic(result, /动态库 ABI 不兼容/, "zdll sidecar ABI mismatch");
  fs.writeFileSync(metaPath, "obr-module-meta 1\nmodule zlib\nversion 9.9.9\nabi 1\n");
  result = compile("use-zlib.obr", [path.join(work, "zlib")], "use-zlib.zbin", [], 1);
  expectDiagnostic(result, /动态库版本不兼容/, "zdll sidecar version mismatch");
  fs.writeFileSync(metaPath, "obr-module-meta 1\nmodule other\nversion 1.2.0\nabi 1\n");
  result = compile("use-zlib.obr", [path.join(work, "zlib")], "use-zlib.zbin", [], 1);
  expectDiagnostic(result, /动态库元数据的模块名不一致/, "zdll sidecar module mismatch");
  fs.writeFileSync(metaPath, "obr-module-meta 1\nmodule zlib\nversion 1.2.0\nabi 1\n");

  /* Linker-side legacy rebuild also reads the manifest metadata and checks the sidecar. */
  write("link-app.obr", "#VERSION 2\nimport zlib;\ndeRfun main(): int { return Z == 1L ? 0 : 1; }\n");
  run(["link-app.obr", "--legacy", "-c", "-I", path.join(work, "zlib"), "-o", "link-app.zlo"]);
  fs.writeFileSync(metaPath, "obr-module-meta 1\nmodule zlib\nversion 1.2.0\nabi 0\n");
  result = runTool(
    linker,
    ["--legacy", "link-app.zlo", "-I", path.join(work, "zlib"), "-o", "link-app.bin"],
    1,
  );
  expectDiagnostic(result, /动态库 ABI 不兼容/, "linker-side .zdll sidecar ABI mismatch");
  fs.writeFileSync(metaPath, "obr-module-meta 1\nmodule zlib\nversion 1.2.0\nabi 1\n");

  result = run([
    "libsrc.obr", "-zbin", "-shared", "-module-abi", "2", "-o", path.join(work, "badabi.zdll"),
  ], 1);
  expectDiagnostic(result, /-module-abi/, "output module ABI is range-checked");

  write("legacy-lib.obr", "#VERSION 2\nexport deRfun legacyValue(): long { return 1L; }\n");
  run([
    "legacy-lib.obr", "--legacy", "-shared", "-slot", "0",
    "-module-name", "leglib", "-module-version", "0.9.0", "-module-abi", "1",
    "-o", path.join(work, "leglib.zdll"),
  ]);
  assert.equal(
    fs.readFileSync(path.join(work, "leglib.zdll.obrmeta"), "utf8"),
    "obr-module-meta 1\nmodule leglib\nversion 0.9.0\nabi 1\n",
    "legacy .zdll also writes metadata sidecar",
  );

  /* Separate compile (-c) resolves versioned import without expanding manifests. */
  write("sep.obr", "#VERSION 2\nimport pkg.mod @ \"1.0.0\";\ndeRfun main(): int { return Marker == 1L ? 0 : 1; }\n");
  run(["sep.obr", "-c", "-zbin", ...includes.flatMap((item) => ["-I", item]), "-o", "sep.zlo"]);

  console.log("obr-modules: manifest metadata/depends, version selection, conflict/ambiguity/cycle/missing, ABI sidecar and legacy compatibility ok");
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
