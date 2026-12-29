/**
 * Obr namespace (.obr/.mr) and using declarations regression.
 *
 * Covers:
 * - namespace blocks in .obr/.mr: nested/reopened, functions/types/const/enum/
 *   generic/interface/class/closure/@Fails/async, unqualified scope lookup and
 *   shadowing (locals/params/fields/inner vs outer namespaces);
 * - using single-name and using namespace (types/expressions/new/cast/enum
 *   value/overloads/const, duplicates, priority, ambiguity/conflict/missing);
 * - .mr namespace + .obr implementation signature matching, versioned import,
 *   public/private access, header using staying file-local (not re-exported);
 * - handwritten qualified `ns::name` compatibility and ABI/debug conventions;
 * - both default ZCP3/ZBIN and legacy backends for front-end features; closure
 *   remains ZCP3-only with explicit legacy rejection;
 * - determinism, located file:line diagnostics, object/archive/link/shared/driver.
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
const boardInclude = path.join(repo, "ZerOS-PRO/Hardware/Motherboard");
for (const [label, tool] of [["obrc", compiler], ["obrld", linker], ["obrar", archiver]]) {
  assert.ok(fs.existsSync(tool), `${label} is missing at ${tool}; build ObrCompiler first`);
}
fs.mkdirSync(path.join(repo, "dev", "tmp"), { recursive: true });
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "obr-namespace-using-"));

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
    sourcefile: "obr-namespace-using-runtime.ts",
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
  return relative;
}

function runTool(tool, args, expectedStatus = 0, label = "") {
  const result = spawnSync(tool, args, {
    cwd: work,
    encoding: "utf8",
    windowsHide: true,
    timeout: 120000,
  });
  assert.equal(
    result.status,
    expectedStatus,
    `${label || path.basename(tool)} ${args.join(" ")}: status ${result.status}\n${result.stdout}\n${result.stderr}`,
  );
  return result;
}

const baseIncludes = [work, libInclude, memoryInclude, boardInclude];
function compile(source, flags, name, expectedStatus = 0, outputName = `${name}.zbin`, extraIncludes = []) {
  const output = outputName;
  const args = [source, ...flags];
  for (const include of [...baseIncludes, ...extraIncludes]) args.push("-I", include);
  args.push("-o", output);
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
  if (expectedStatus !== 0) {
    assert.equal(fs.existsSync(path.join(work, output)), false, `${name}: failed compile writes no output`);
  }
  return { result, output: path.join(work, output) };
}

function executeZcp3(file) {
  const bytes = fs.readFileSync(file);
  assert.equal(bytes.subarray(0, 4).toString("ascii"), "ZBIN", `${path.basename(file)} is ZBIN`);
  const runtime = new ZbinRuntime();
  const installed = runtime.loadExecutable(bytes, { sourceFile: path.basename(file) });
  let result;
  for (let slice = 0; slice < 128; slice += 1) {
    result = installed.core.runSlice(2_000_000);
    if (result.kind !== "yield") break;
  }
  assert.ok(result, `${path.basename(file)} produced a run result`);
  assert.equal(result.kind, "halt", `${path.basename(file)} did not halt: ${JSON.stringify(result.fault)}`);
  return installed.core.getRegister(0);
}

function executeLegacy(file) {
  const image = fs.readFileSync(file);
  assert.equal(image.subarray(0, 4).toString("ascii"), "ZNB1", `${path.basename(file)} is ZNB1`);
  const memory = new Uint8Array(32 * 1024 * 1024);
  memory.set(image);
  const result = runNative(
    freshNativeState(96n),
    {
      limitBit: BigInt(memory.length) * 8n,
      load: (bit) => memory[Number(bit / 8n)],
      store: (bit, value) => {
        memory[Number(bit / 8n)] = value & 0xff;
      },
    },
    20_000_000,
  );
  assert.equal(result.kind, "halt", `${path.basename(file)} legacy did not halt`);
  return result.state.reg[0];
}

function compileBothAndRun(name, source) {
  const file = write(`${name}.obr`, source);
  const z = compile(file, ["-zbin"], `${name}-z`, 0, `${name}-z.zbin`);
  assert.equal(executeZcp3(z.output), 0n, `${name}: ZCP3 r0 must be 0`);
  const l = compile(file, ["--legacy"], `${name}-l`, 0, `${name}-l.bin`);
  assert.equal(executeLegacy(l.output), 0n, `${name}: legacy r0 must be 0`);
  return { file, z, l };
}

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compileNegative(name, source, pattern, flags = ["-zbin"], extraIncludes = []) {
  const file = write(`${name}.obr`, source);
  const compiled = compile(file, flags, name, 1, `${name}.out`, extraIncludes);
  const text = `${compiled.result.stdout}\n${compiled.result.stderr}`;
  assert.match(text, pattern, `${name}: expected diagnostic ${pattern}`);
  assert.match(
    text,
    new RegExp(`${escapeRegex(name)}\\.obr:(?: line )?\\d+:`),
    `${name}: diagnostic must carry file:line`,
  );
  return text;
}

const coreSource = `#VERSION 2
namespace app {
  const long Base = 10L;
  enum Mode { Off = 0, On = 1 }
  struct Pair { long a; long b; }
  union Bits { long whole; int part; }
  deRfun helper(): long { return 1L; }
  namespace math {
    const long K = 7L;
    deRfun add(long a, long b): long { return a + b; }
  }
  namespace inner {
    namespace deep {
      deRfun value(): long { return 3L; }
    }
  }
  class Box {
    long n;
    deRfun Box(long v): void { this.n = v; }
    deRfun get(): long { return n; }
    deRfun shadow(long helper): long { return helper + n; }
  }
  interface Shape { deRfun area(): long; }
  class Rect implements Shape {
    long w; long h;
    deRfun Rect(long w, long h): void { this.w = w; this.h = h; }
    deRfun area(): long { return w * h; }
  }
  class Derived : Rect {
    deRfun Derived(long w, long h): void { Rect(w, h); }
    @Overwrite deRfun area(): long { return w * h + 1L; }
  }
  deRfun use(Box b): long { return helper() + b.n + Base; }
  namespace outer {
    const long V = 1L;
    deRfun getV(): long { return V; }
    namespace inside {
      const long V = 2L;
      deRfun getV(): long { return V; }
    }
  }
  namespace shadowScope {
    const long X = 99L;
    deRfun param(long X): long { return X; }
    class Holder {
      long X;
      deRfun Holder(long v): void { this.X = v; }
      deRfun field(): long { return X; }
    }
    deRfun outer(): long { return X; }
  }
}
namespace app {
  namespace math {
    deRfun mul(long a, long b): long { return a * b; }
  }
  deRfun reopened(): long { return helper() + app::math::add(2L, 3L) + app::math::mul(2L, 4L); }
}
deRfun main(): int {
  app::Box b = new app::Box(5L);
  if (app::use(b) != 16L) return 1;
  if (b.get() != 5L) return 2;
  if (b.shadow(100L) != 105L) return 3;
  if (app::reopened() != 1L + 5L + 8L) return 4;
  if (app::inner::deep::value() != 3L) return 5;
  if (app::outer::getV() != 1L || app::outer::inside::getV() != 2L) return 6;
  if (app::shadowScope::outer() != 99L) return 7;
  if (app::shadowScope::param(4L) != 4L) return 8;
  app::shadowScope::Holder h = new app::shadowScope::Holder(6L);
  if (h.field() != 6L) return 9;
  app::Mode m = app::Mode::On;
  if ((long)m != 1L) return 10;
  app::Pair p; p.a = 2L; p.b = 3L;
  if (p.a + p.b != 5L) return 11;
  app::Bits bits; bits.whole = 7L; if (bits.whole != 7L) return 12;
  app::Shape s = new app::Rect(3L, 4L);
  if (s.area() != 12L) return 13;
  app::Derived d = new app::Derived(3L, 4L);
  if (d.area() != 13L) return 14;
  if (app::Base != 10L) return 15;
  return 0;
}
`;

const usingSource = `#VERSION 2
namespace app {
  namespace math {
    deRfun add(long a, long b): long { return a + b; }
    deRfun add(long a): long { return a + 100L; }
    const long K = 7L;
    enum Color { Red = 1, Blue = 2 }
    struct Pair { long a; long b; }
    class Box {
      long n;
      deRfun Box(long v): void { this.n = v; }
      deRfun get(): long { return n; }
    }
  }
}
using app::math::add;
using app::math::add;
using app::math::Pair;
using app::math::Color;
using app::math::Color::Red;
using app::math::Color::Blue;
using app::math::K;
using app::math::Box;
deRfun sumPair(Pair p): long { return p.a + p.b; }
namespace client {
  using namespace app::math;
  using app::math::K;
  deRfun local(): long { return add(1L, 2L) + K; }
}
using namespace app::math;
deRfun main(): int {
  Pair p;
  p.a = 2L; p.b = 3L;
  if (sumPair(p) != 5L) return 1;
  if (add(4L) != 104L) return 2;
  if (add(1L, 2L) != 3L) return 3;
  if (K != 7L) return 4;
  if ((long)Red != 1L || (long)Blue != 2L) return 5;
  Color c = (Color)1;
  if (c != Red) return 6;
  Box b = new Box(9L);
  if (b.get() != 9L) return 7;
  if (client::local() != 10L) return 8;
  if (sizeof(Pair) != 128L) return 9;
  return 0;
}
`;

const genericSource = `#VERSION 2
namespace app {
  struct Pair { long a; long b; }
  class Box[T] {
    T value;
    deRfun Box(T v): void { this.value = v; }
    deRfun get(): T { return value; }
  }
  deRfun id[T](T x): T { return x; }
  interface Mapper[T] { deRfun map(T x): T; }
  class Inc implements Mapper[long] {
    deRfun Inc(): void { }
    deRfun map(long x): long { return x + 1L; }
  }
  const Pair ORIGIN = Pair { a = 4L, b = 5L };
}
using app::Pair;
using app::Box;
using app::id;
using app::ORIGIN;
using namespace app;
deRfun main(): int {
  Box[long] b = new Box[long](7L);
  if (b.get() != 7L) return 1;
  if (id[long](9L) != 9L) return 2;
  Pair p;
  p.a = ORIGIN.a; p.b = ORIGIN.b;
  if (p.a != 4L || p.b != 5L) return 3;
  app::Mapper[long] m = new app::Inc();
  if (m.map(10L) != 11L) return 4;
  return 0;
}
`;

const prioritySource = `#VERSION 2
namespace lib { const long X = 5L; deRfun pick(): long { return 1L; } }
namespace app {
  using namespace lib;
  const long X = 3L;
  deRfun pick(): long { return 2L; }
  deRfun use(): long { return X * 10L + pick(); }
  namespace inner {
    using lib::pick;
    deRfun use(): long { return pick(); }
  }
}
namespace explicitTree {
  const long V = 1L;
  deRfun get(): long { return V; }
  namespace child {
    const long V = 2L;
    deRfun get(): long { return V; }
  }
}
using namespace lib;
const long X = 7L;
deRfun main(): int {
  if (app::use() != 32L) return 1;
  if (app::inner::use() != 2L) return 2;
  if (explicitTree::child::get() != 2L) return 3;
  if (X != 7L) return 4;
  if (pick() != 1L) return 5;
  return 0;
}
`;

const handwrittenSource = `#VERSION 2
deRfun legacy::style::value(): long { return 3L; }
deRfun legacy::style::other(): long { return legacy::style::value() + 2L; }
deRfun main(): int { return legacy::style::other() == 5L ? 0 : 1; }
`;

const closureSource = `#VERSION 2
namespace app {
  const long Base = 10L;
  deRfun plus(long a, long b): long { return a + b; }
  deRfun make(long start): closure(long): long {
    return lambda(long x): long { return plus(Base, x) + start; };
  }
  @Fails deRfun risky(long x): long {
    if (x < 0L) throw fail.of(2L, "neg");
    return x + Base;
  }
  async deRfun asyncStep(long v): long { return v + Base; }
  async deRfun asyncChain(long v): long { long a = await asyncStep(v); return a; }
  class Counter {
    long n;
    deRfun Counter(long v): void { this.n = v; }
    deRfun bump(): long { this.n = this.n + 1L; return this.n; }
  }
}
using app::make;
using app::risky;
using app::Counter;
deRfun main(): int {
  closure(long): long f = make(5L);
  if (f(3L) != 18L) return 1;
  Counter c = new Counter(4L);
  closure(): long b = &c.bump;
  if (b() != 5L) return 2;
  try {
    if (risky(2L) != 12L) return 3;
    long bad = risky(-1L);
    if (bad != 0L) return 4;
  } catch (fail e) {
    return e.code == 2L ? 0 : 5;
  }
  return 6;
}
`;

try {
  /* 1. .obr namespace full feature + handwritten qualified compatibility (both backends). */
  compileBothAndRun("ns_core", coreSource);
  compileBothAndRun("using_positive", usingSource);
  compileBothAndRun("namespace_generic", genericSource);
  const priority = compileBothAndRun("namespace_priority", prioritySource);
  assert.match(priority.z.result.stdout + priority.z.result.stderr, /^$/, "priority positive has no diagnostic");
  compileBothAndRun("handwritten_qualified", handwrittenSource);

  /* Determinism + debug sidecar keeps canonical namespaced function names / file paths. */
  const debugA = compile("ns_core.obr", ["-zbin", "-debug"], "ns_core_debug_a", 0, "ns_core_debug_a.zbin");
  const debugB = compile("ns_core.obr", ["-zbin", "-debug"], "ns_core_debug_b", 0, "ns_core_debug_b.zbin");
  assert.deepEqual(fs.readFileSync(debugA.output), fs.readFileSync(debugB.output), "namespace binary deterministic");
  const debugAJson = fs.readFileSync(`${debugA.output}.debug`, "utf8");
  const debugBJson = fs.readFileSync(`${debugB.output}.debug`, "utf8");
  assert.equal(debugAJson, debugBJson, "namespace debug sidecar deterministic");
  assert.match(debugAJson, /"function": "app::use"/, "debug sidecar keeps :: qualified function names");

  /* ABI/symbol convention stays :: -> _ and using does not rename the target. */
  const abiSource = write(
    "abi_using.obr",
    `#VERSION 2
namespace abi { export deRfun f(long x): long { return x + 1L; } }
using abi::f;
deRfun main(): int { return f(3L) == 4L ? 0 : 1; }
`,
  );
  const abiCompiled = compile(abiSource, ["-zbin", "-debug"], "abi_using", 0, "abi_using.zbin");
  assert.equal(executeZcp3(abiCompiled.output), 0n, "using call executes");
  const abiDebug = fs.readFileSync(`${abiCompiled.output}.debug`, "utf8");
  assert.match(abiDebug, /"function": "abi::f"/, "using does not change namespaced function symbol name");
  const legacyAbi = compile(abiSource, ["--legacy"], "abi_using_legacy", 0, "abi_using_legacy.bin");
  assert.equal(executeLegacy(legacyAbi.output), 0n, "using call executes on legacy");

  /* 2. Closure / lambda / bound method / @Fails / async inside namespace: ZCP3 only. */
  const closureFile = write("ns_closure.obr", closureSource);
  const closureZ = compile(closureFile, ["-zbin"], "ns_closure", 0, "ns_closure.zbin");
  assert.equal(executeZcp3(closureZ.output), 0n, "namespace closure fixture returns zero");
  const closureLegacy = compile(closureFile, ["--legacy"], "ns_closure_legacy", 1, "ns_closure_legacy.out");
  assert.match(
    `${closureLegacy.result.stdout}\n${closureLegacy.result.stderr}`,
    /只在 ZCP3\/ZBIN 后端支持/,
    "legacy rejects namespace closure explicitly",
  );

  /* 3. .mr namespace declarations + .obr namespace implementation (versioned import, using, private). */
  for (const [dir, version, base, secret, sumExpected, selfCheck] of [
    ["v10", "1.0.0", 10, 80, 15, 91],
    ["v15", "1.5.0", 15, 90, 20, 106],
  ]) {
    write(
      `${dir}/ver/calc.mr`,
      `namespace ver {
  namespace calc {
    struct Pair { long a; long b; }
    const long Base = ${base}L;
    const long Twice = Base + Base;
    deRfun sum(Pair p): long;
    deRfun selfCheck(): long;
    deRfun extra(): long;
    private const long Secret = ${secret}L;
    private deRfun hidden(): long;
  }
}
namespace ver {
  namespace calc {
    deRfun reopenedHeader(): long;
  }
}
`,
    );
    write(
      `${dir}/ver/calc.manifest`,
      `module ver.calc\nversion ${version}\nabi 1\nimpl calc.obr\n`,
    );
    write(
      `${dir}/ver/calc.obr`,
      `#VERSION 2
import ver.calc;
namespace ver {
  namespace calc {
    deRfun sum(Pair p): long { return p.a + p.b + Base; }
    private deRfun hidden(): long { return Secret + 1L; }
    deRfun selfCheck(): long { return hidden() + Base; }
    deRfun extra(): long { return Base; }
  }
}
namespace ver {
  namespace calc {
    deRfun reopenedHeader(): long { return Base + 1L; }
  }
}
`,
    );
    assert.ok(sumExpected > 0 && selfCheck > 0);
  }
  const verMain = write(
    "ver_main.obr",
    `#VERSION 2
import ver.calc @ ">=1.0.0";
using ver::calc::Pair;
using ver::calc::sum;
using ver::calc::selfCheck;
using namespace ver::calc;
deRfun main(): int {
  Pair p; p.a = 2L; p.b = 3L;
  if (sum(p) != 20L) return 1;
  if (Base != 15L) return 2;
  if (Twice != 30L) return 3;
  if (selfCheck() != 106L) return 4;
  if (extra() != 15L) return 5;
  if (reopenedHeader() != 16L) return 6;
  return 0;
}
`,
  );
  const verIncludes = [path.join(work, "v10"), path.join(work, "v15")];
  const verZ1 = compile(verMain, ["-zbin"], "ver-order1", 0, "ver-order1.zbin", verIncludes);
  assert.equal(executeZcp3(verZ1.output), 0n, "versioned header namespace + using runs on ZCP3");
  const verZ2 = compile(verMain, ["-zbin"], "ver-order2", 0, "ver-order2.zbin", [...verIncludes].reverse());
  assert.equal(executeZcp3(verZ2.output), 0n, "versioned header namespace + using is -I order independent");
  assert.deepEqual(fs.readFileSync(verZ1.output), fs.readFileSync(verZ2.output), "versioned output deterministic");
  const verLegacy = compile(verMain, ["--legacy"], "ver-legacy", 0, "ver-legacy.bin", verIncludes);
  assert.equal(executeLegacy(verLegacy.output), 0n, "versioned header namespace + using runs on legacy");
  const verQualified = write(
    "ver_qualified.obr",
    `#VERSION 2
import ver.calc @ ">=1.0.0";
deRfun main(): int {
  ver::calc::Pair p; p.a = 1L; p.b = 2L;
  if (ver::calc::sum(p) != 18L) return 1;
  if (ver::calc::Twice != 30L) return 2;
  return 0;
}
`,
  );
  const verQ = compile(verQualified, ["-zbin"], "ver-qualified", 0, "ver-qualified.zbin", verIncludes);
  assert.equal(executeZcp3(verQ.output), 0n, "qualified use of imported .mr namespace works");
  compileNegative(
    "priv_hidden_using",
    `#VERSION 2
import ver.calc @ ">=1.0.0";
using ver::calc::hidden;
deRfun main(): int { return 0; }
`,
    /using 不能引入私有声明 ver::calc::hidden/,
    ["-zbin"],
    verIncludes,
  );
  compileNegative(
    "priv_secret_using",
    `#VERSION 2
import ver.calc @ ">=1.0.0";
using ver::calc::Secret;
deRfun main(): int { return 0; }
`,
    /using 不能引入私有声明 ver::calc::Secret/,
    ["-zbin"],
    verIncludes,
  );

  /* Header using applies inside header signatures but does not leak to importers. */
  write(
    "leak.mr",
    `namespace a { struct Box { long x; } }
namespace b {
  using a::Box;
  deRfun take(Box b): long;
}
`,
  );
  write(
    "leak.obr",
    `#VERSION 2
import leak;
namespace b { deRfun take(a::Box b): long { return b.x; } }
`,
  );
  const leakOk = write(
    "leak_ok.obr",
    `#VERSION 2
import leak;
using a::Box;
using b::take;
deRfun main(): int { Box v; v.x = 3L; return take(v) == 3L ? 0 : 1; }
`,
  );
  const leakZ = compile(leakOk, ["-zbin", "leak.obr"], "leak-ok-z", 0, "leak-ok-z.zbin");
  assert.equal(executeZcp3(leakZ.output), 0n, "header using resolves header signature; importer own using works");
  const leakL = compile(leakOk, ["--legacy", "leak.obr"], "leak-ok-l", 0, "leak-ok-l.bin");
  assert.equal(executeLegacy(leakL.output), 0n, "header using fixture runs on legacy");
  const leakBad = write(
    "leak_bad.obr",
    `#VERSION 2
import leak;
deRfun main(): int { Box v; v.x = 3L; return 0; }
`,
  );
  const leakBadCompiled = compile(leakBad, ["-zbin", "leak.obr"], "leak-bad", 1, "leak-bad.out");
  assert.match(
    `${leakBadCompiled.result.stdout}\n${leakBadCompiled.result.stderr}`,
    /leak_bad\.obr:\d+: main: 没有类型 Box/,
    ".mr using does not leak to importing source",
  );

  /* Handwritten top-level qualified implementation matching .mr namespace declaration. */
  write("manual.mr", "namespace man { deRfun f(): long; }\n");
  write("manual.obr", "#VERSION 2\nimport manual;\ndeRfun man::f(): long { return 6L; }\n");
  const manualMain = write(
    "manual_main.obr",
    `#VERSION 2
import manual;
using man::f;
deRfun main(): int { return f() == 6L ? 0 : 1; }
`,
  );
  const manualZ = compile(manualMain, ["-zbin", "manual.obr"], "manual-link", 0, "manual-link.zbin");
  assert.equal(executeZcp3(manualZ.output), 0n, "handwritten qualified ns::name implementation matches .mr");
  const manualL = compile(manualMain, ["--legacy", "manual.obr"], "manual-link-l", 0, "manual-link-l.bin");
  assert.equal(executeLegacy(manualL.output), 0n, "handwritten qualified implementation runs on legacy");

  /* using is file-local: a using namespace in another .obr does not leak. */
  const helperFile = write(
    "helper_using.obr",
    `#VERSION 2
namespace app { struct Pair { long a; long b; } }
using namespace app;
deRfun helper_unused(): long { return 1L; }
`,
  );
  const leakMain = write(
    "using_file_leak.obr",
    `#VERSION 2
deRfun main(): int { Pair p; p.a = 1L; return 0; }
`,
  );
  const fileLeak = compile(leakMain, ["-zbin", helperFile], "using-file-leak", 1, "using-file-leak.out");
  assert.match(
    `${fileLeak.result.stdout}\n${fileLeak.result.stderr}`,
    /using_file_leak\.obr:\d+: main: 没有类型 Pair/,
    "using namespace is file-scoped and does not leak across .obr files",
  );

  /* 4. Negative using/namespace syntax and semantic diagnostics. */
  compileNegative("u_missing_name", "#VERSION 2\nusing ;\n", /using 缺少名字/);
  compileNegative("u_ns_missing_name", "#VERSION 2\nusing namespace ;\n", /using namespace 缺少命名空间名/);
  compileNegative(
    "u_missing_semi",
    "#VERSION 2\nnamespace app { const long X = 1L; }\nusing app::X\ndeRfun main(): int { return 0; }\n",
    /using 缺少 ;/,
  );
  compileNegative("u_no_namespace", "#VERSION 2\nconst long X = 1L;\nusing X;\n", /using 引入的名字必须带命名空间限定/);
  compileNegative("u_unknown_ns", "#VERSION 2\nusing namespace nowhere;\n", /using namespace 未知命名空间 nowhere/);
  compileNegative(
    "u_ns_target_decl",
    "#VERSION 2\nnamespace app { deRfun f(): long { return 1L; } }\nusing namespace app::f;\n",
    /using namespace 的目标不是命名空间 app::f/,
  );
  compileNegative(
    "u_unknown_member",
    "#VERSION 2\nnamespace app { const long X = 1L; }\nusing app::Y;\n",
    /命名空间 app 中没有成员 Y/,
  );
  compileNegative(
    "u_target_namespace",
    "#VERSION 2\nnamespace app { namespace math { const long X = 1L; } }\nusing app::math;\n",
    /是命名空间，请写 using namespace app::math/,
  );
  compileNegative(
    "u_class_member",
    "#VERSION 2\nnamespace app { class C { long x; deRfun C(): void { } } }\nusing app::C::x;\n",
    /using 只能引入命名空间成员/,
  );
  compileNegative(
    "u_conflict",
    `#VERSION 2
namespace a { const long X = 1L; }
namespace b { const long X = 2L; }
using a::X;
using b::X;
deRfun main(): int { return 0; }
`,
    /using 冲突.*a::X.*b::X/,
  );
  compileNegative(
    "u_in_function",
    "#VERSION 2\nnamespace app { const long X = 1L; }\ndeRfun main(): int { using app::X; return 0; }\n",
    /using 只能写在文件顶层或 namespace 顶层/,
  );
  compileNegative(
    "u_in_block",
    "#VERSION 2\nnamespace app { const long X = 1L; }\ndeRfun main(): int { { using namespace app; } return 0; }\n",
    /using 只能写在文件顶层或 namespace 顶层/,
  );
  compileNegative(
    "ns_in_function",
    "#VERSION 2\ndeRfun main(): int { namespace app { } return 0; }\n",
    /namespace 只能写在文件顶层或 namespace 顶层/,
  );
  compileNegative(
    "import_in_namespace",
    "#VERSION 2\nnamespace app { import foo; }\ndeRfun main(): int { return 0; }\n",
    /import 只能写在文件顶层/,
  );
  compileNegative(
    "visibility_namespace",
    "#VERSION 2\npublic namespace app { deRfun f(): long { return 1L; } }\n",
    /namespace 前不能写可见性/,
  );
  compileNegative(
    "visibility_using",
    "#VERSION 2\nnamespace app { const long X = 1L; }\nprivate using app::X;\n",
    /using 前不能写可见性/,
  );
  compileNegative(
    "u_amb_const",
    `#VERSION 2
namespace b { const long X = 2L; }
namespace a { const long X = 1L; }
using namespace b;
using namespace a;
deRfun main(): int { return (int)X; }
`,
    /名字 X 有歧义：候选 a::X、b::X/,
  );
  compileNegative(
    "u_amb_type",
    `#VERSION 2
namespace b { struct S { long y; } }
namespace a { struct S { long x; } }
using namespace b;
using namespace a;
deRfun main(): int { S s; return 0; }
`,
    /类型名 S 有歧义：候选 a::S、b::S/,
  );
  compileNegative(
    "u_amb_function",
    `#VERSION 2
namespace b { deRfun f(): long { return 2L; } }
namespace a { deRfun f(): long { return 1L; } }
using namespace b;
using namespace a;
deRfun main(): int { return (int)f(); }
`,
    /调用 f 有歧义：候选 a::f、b::f/,
  );
  compileNegative(
    "u_client_scope_not_leaked",
    `#VERSION 2
namespace app { const long X = 1L; }
namespace client { using app::X; }
deRfun main(): int { return (int)X; }
`,
    /没有变量 X/,
  );

  /* 5. Object/archive/link (ZBIN + legacy), shared library and driver compatibility. */
  write("objh.mr", "namespace objs { const long Base = 4L; deRfun val(long x): long; }\n");
  write(
    "objlib.obr",
    `#VERSION 2
import objh;
namespace objs { deRfun val(long x): long { return x + Base; } }
`,
  );
  write(
    "objmain.obr",
    `#VERSION 2
import objh;
using objs::val;
using namespace objs;
deRfun main(): int { return val(3L) == 7L && Base == 4L ? 0 : 1; }
`,
  );
  compile("objlib.obr", ["-c", "-zbin"], "objlib", 0, "objlib.zlo");
  compile("objmain.obr", ["-c", "-zbin"], "objmain", 0, "objmain.zlo");
  runTool(archiver, ["r", "objlib.zla", "objlib.zlo", "--zbin", "--sort", "name"], 0, "obrar zbin ns archive");
  runTool(
    linker,
    ["objmain.zlo", "objlib.zla", "-zbin", "--entry", "main", "--stack", "65536", "-o", "obj-linked.zbin"],
    0,
    "obrld zbin ns link",
  );
  assert.equal(executeZcp3(path.join(work, "obj-linked.zbin")), 0n, "ZBIN archive/linked namespaced object runs");

  compile("objlib.obr", ["-c", "--legacy"], "objlib_l", 0, "objlib_l.zlo");
  compile("objmain.obr", ["-c", "--legacy"], "objmain_l", 0, "objmain_l.zlo");
  runTool(archiver, ["r", "objlib_l.zla", "objlib_l.zlo", "--legacy"], 0, "obrar legacy ns archive");
  runTool(
    linker,
    ["objmain_l.zlo", "objlib_l.zla", "--legacy", "-o", "obj-linked-legacy.bin"],
    0,
    "obrld legacy ns link",
  );
  assert.equal(
    executeLegacy(path.join(work, "obj-linked-legacy.bin")),
    0n,
    "legacy archive/linked namespaced object runs",
  );

  const sharedSrc = write(
    "ns_shared.obr",
    `#VERSION 2
namespace pkg { export deRfun scaled(long x): long { return x * 2L; } }
`,
  );
  const shared = compile(sharedSrc, ["-zbin", "-shared"], "ns_shared", 0, "ns_shared.zdll");
  const sharedBytes = fs.readFileSync(shared.output);
  assert.equal(sharedBytes.subarray(0, 4).toString("ascii"), "ZBIN", "shared namespace library is ZBIN");
  assert.equal(sharedBytes.readUInt16LE(6), 2, "shared namespace library kind=2");

  const driverSrc = write(
    "ns_driver.obr",
    `#VERSION 2
namespace drv { deRfun value(): long { return 0L; } }
using drv::value;
deRfun main(): int { return value() == 0L ? 0 : 1; }
`,
  );
  const driver = compile(driverSrc, ["-zbin", "-driver"], "ns_driver", 0, "ns_driver.zbin");
  const driverBytes = fs.readFileSync(driver.output);
  assert.equal(driverBytes.subarray(0, 4).toString("ascii"), "ZBIN", "driver namespace image is ZBIN");
  assert.equal(driverBytes.readUInt16LE(6), 3, "driver namespace image kind=3");

  console.log(
    "obr-namespace-using: namespace/using ZCP3+legacy execution, .mr matching/versioning/private/leak, " +
      "generic/closure/async, ambiguity/diagnostics, object/archive/shared/driver ok",
  );
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
