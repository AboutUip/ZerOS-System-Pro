/**
 * Direction A: closure / lambda / bound method regression.
 *
 * - ZCP3/ZBIN is the supported backend; the fixture exercises capture by value,
 *   nested closures, struct fields, array/list elements, bound class/interface
 *   methods, generic functions, @Fails/try/null diagnostics and capture isolation.
 * - Legacy fn(...) remains the old single-word bare code pointer ABI; closure
 *   syntax is rejected on --legacy with a located diagnostic.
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
assert.ok(fs.existsSync(compiler), `obrc is missing at ${compiler}; build ObrCompiler first`);
assert.ok(fs.existsSync(linker), `obrld is missing at ${linker}; build ObrCompiler first`);
assert.ok(fs.existsSync(archiver), `obrar is missing at ${archiver}; build ObrCompiler first`);
const fixture = path.join(repo, "Compiler/ObrCompiler/tests/closures.obr");
fs.mkdirSync(path.join(repo, "dev", "tmp"), { recursive: true });
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "obr-closure-"));

const { outputFiles } = await build({
  stdin: {
    contents: `
      import { ZerOS as Zbin } from "./Native/ZbinRuntime";
      export const ZbinRuntime = Zbin.Hardware.Cpu.ZbinRuntime;
    `,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "obr-closure-runtime.ts",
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

function compile(source, extra, name, expectedStatus = 0, outputName = `${name}.zbin`) {
  const output = path.join(work, outputName);
  const result = spawnSync(compiler, [source, ...extra, "-o", output], {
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
  return { result, output };
}

function executeZcp3(file) {
  const bytes = fs.readFileSync(file);
  assert.equal(bytes.subarray(0, 4).toString("ascii"), "ZBIN");
  const runtime = new ZbinRuntime();
  const installed = runtime.loadExecutable(bytes, { sourceFile: path.basename(file) });
  let result;
  for (let slice = 0; slice < 128; slice += 1) {
    result = installed.core.runSlice(2_000_000);
    if (result.kind !== "yield") break;
  }
  assert.ok(result, "ZCP3 program produced a run result");
  assert.equal(result.kind, "halt", `ZCP3 program did not halt: ${JSON.stringify(result.fault)}`);
  return installed.core.getRegister(0);
}

function main(body, prefix = "") {
  return `#VERSION 2\n${prefix}\ndeRfun main(): int {\n${body}\nreturn 0;\n}\n`;
}

const negatives = [
  {
    name: "v1-closure",
    source: "#VERSION 1\ndeRfun main(): int { var[closure():long] f = lambda(): long { return 1L; }; return 0; }\n",
    diagnostic: /closure 闭包需要 #VERSION 2/,
  },
  {
    name: "await-in-lambda",
    source: main(
      "  var[closure():long] f = lambda(): long { await g(); return 1L; };",
      "deRfun g(): long { return 1L; }\nasync deRfun h(): long { return await g(); }",
    ),
    diagnostic: /await 只能写在 async 函数里/,
  },
  {
    name: "class-field",
    source: "#VERSION 2\nclass C { closure():long cb; }\ndeRfun main(): int { return 0; }\n",
    diagnostic: /类字段不能内嵌闭包/,
  },
  {
    name: "map-key",
    source: main("  map[closure():long, long] m = new map[closure():long, long]();"),
    diagnostic: /集合的键不能是闭包/,
  },
  {
    name: "ternary",
    source: main(
      "  var[closure():long] f = true ? lambda(): long { return 1L; } : lambda(): long { return 2L; };",
    ),
    diagnostic: /三元表达式不能选闭包值/,
  },
  {
    name: "closure-compare",
    source: main(
      "  var[closure():long] a = lambda(): long { return 1L; };\n  var[closure():long] b = lambda(): long { return 1L; };\n  return a == b ? 1 : 0;",
    ),
    diagnostic: /闭包之间不能比较/,
  },
  {
    name: "fails-narrowing",
    source: main(
      "  @Fails closure(long):long r = @Fails lambda(long x): long { if (x < 0L) throw fail.of(1L); return x; };\n  closure(long):long n = r;",
    ),
    diagnostic: /可失败 fn 不能赋给不可失败 fn/,
  },
  {
    name: "export-closure",
    source: "#VERSION 2\nexport deRfun invoke(closure(long):long f, long x): long { return f(x); }\ndeRfun main(): int { return 0; }\n",
    diagnostic: /闭包不能跨映像传递/,
  },
  {
    name: "static-closure",
    source: main("  static closure():long f;"),
    diagnostic: /闭包不能是 static/,
  },
  {
    name: "missing-bound-method",
    source: "#VERSION 2\nclass C { long n; deRfun C(): void { n = 0L; } }\ndeRfun main(): int { C c = new C(); var[closure():long] f = &c.absent; return 0; }\n",
    diagnostic: /没有方法 absent/,
  },
  {
    name: "bound-method-legacy",
    source: "#VERSION 2\nclass C { long n; deRfun C(): void { n = 0L; } deRfun inc(): long { n = n + 1L; return n; } }\ndeRfun main(): int { C c = new C(); var[closure():long] f = &c.inc; return 0; }\n",
    diagnostic: /只在 ZCP3\/ZBIN 后端支持/,
    backend: "legacy",
  },
  {
    name: "lambda-legacy",
    source: main("  var[closure():long] f = lambda(): long { return 1L; };"),
    diagnostic: /只在 ZCP3\/ZBIN 后端支持/,
    backend: "legacy",
  },
  {
    name: "shared-closure",
    source: "#VERSION 2\nexport deRfun libCall(closure(long):long f, long x): long { return f(x); }\n",
    diagnostic: /闭包不能跨映像传递：动态库\/PIE 不使用 closure/,
    backend: "zcp3-shared",
  },
];

try {
  const first = compile(fixture, ["-zbin", "-debug"], "closures-a");
  const second = compile(fixture, ["-zbin", "-debug"], "closures-b");
  assert.deepEqual(fs.readFileSync(first.output), fs.readFileSync(second.output), "closure binary is deterministic");
  assert.equal(executeZcp3(first.output), 0n, "closure fixture returns zero");
  const debugText = fs.readFileSync(`${first.output}.debug`, "utf8");
  assert.match(debugText, /__obr_closure_1/, "debug sidecar records synthetic closure function names");

  /* Object, archive and link path keep synthetic closure functions and execute. */
  const objectPath = path.join(work, "closures.zlo");
  compile(fixture, ["-c", "-zbin"], "closures", 0, "closures.zlo");
  assert.ok(fs.existsSync(objectPath), "closure object written");
  const archiveResult = spawnSync(archiver, ["r", "closures.zla", "closures.zlo", "--zbin", "--sort", "name"], {
    cwd: work, encoding: "utf8", windowsHide: true, timeout: 120000,
  });
  assert.equal(archiveResult.status, 0, `obrar closure archive: ${archiveResult.stderr}`);
  assert.equal(fs.readFileSync(path.join(work, "closures.zla")).subarray(0, 4).toString("ascii"), "ZBIN");
  const linkResult = spawnSync(
    linker,
    ["closures.zlo", "-zbin", "--entry", "main", "--stack", "65536", "-o", "closures-linked.zbin"],
    { cwd: work, encoding: "utf8", windowsHide: true, timeout: 120000 },
  );
  assert.equal(linkResult.status, 0, `obrld closure object: ${linkResult.stderr}`);
  assert.equal(executeZcp3(path.join(work, "closures-linked.zbin")), 0n, "linked closure object returns zero");

  const legacy = compile(fixture, ["--legacy"], "closures-legacy", 1);
  assert.match(
    `${legacy.result.stdout}\n${legacy.result.stderr}`,
    /只在 ZCP3\/ZBIN 后端支持/,
    "legacy rejects closure fixture with located diagnostic",
  );

  for (const item of negatives) {
    const source = path.join(work, `${item.name}.obr`);
    fs.writeFileSync(source, item.source, "utf8");
    const backend = item.backend ?? "zcp3";
    const flags = backend === "legacy" ? ["--legacy"] : backend === "zcp3-shared" ? ["-zbin", "-shared"] : ["-zbin"];
    const result = compile(source, flags, item.name, 1);
    assert.match(
      `${result.result.stdout}\n${result.result.stderr}`,
      item.diagnostic,
      `${item.name} diagnostic`,
    );
  }

  /* async/await interaction: a closure may be awaited inside an async function
     (the lambda body itself is never async). Compile-only check keeps this
     independent from the runtime scheduler. */
  const asyncSource = path.join(work, "async-closure.obr");
  fs.writeFileSync(
    asyncSource,
    [
      "#VERSION 2",
      "deRfun make(long base): closure(long):long { return lambda(long x): long { return base + x; }; }",
      "async deRfun asyncApply(closure(long):long f, long x): long { return await f(x); }",
      "deRfun main(): int { return 0; }",
      "",
    ].join("\n"),
    "utf8",
  );
  compile(asyncSource, ["-zbin"], "async-closure", 0);

  console.log(`obr-closure: ZCP3 execution, deterministic debug sidecar, ${negatives.length} negatives, legacy rejection, async compile ok`);
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
