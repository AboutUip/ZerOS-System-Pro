/**
 * ZCP3/ZBIN optimizer efficiency and safety regression.
 *
 * Covers:
 * - reachable-function pruning (dead functions removed from CODE/SYM/debug,
 *   while exports, &fn addresses, interface/virtual implementations, closures,
 *   bound methods, destructors and Iterable dispatch implementations stay);
 * - local peephole/folding/forwarding pass measured A/B against --no-zcp3-opt
 *   with identical ZbinRuntime execution results on arithmetic, loops, temps,
 *   branches, structs/pointers/memory, floats/long double, failure handling and
 *   volatile accesses;
 * - deterministic bytes/debug sidecars, source-line mapping, object/archive/
 *   link, shared and driver images;
 * - real repository examples/fixtures aggregate reduction threshold.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const suffix = process.platform === "win32" ? ".exe" : "";
const obrc = process.env.OBRC ?? path.join(repo, "Compiler/ObrCompiler", `obrc${suffix}`);
const obrld = process.env.OBRLD ?? path.join(path.dirname(obrc), `obrld${suffix}`);
const obrar = process.env.OBRAR ?? path.join(path.dirname(obrc), `obrar${suffix}`);
const zbinTool = path.join(repo, "Compiler/ObrCompiler", `zbin-tool${suffix}`);
const libInclude = path.join(repo, "Compiler/ObrCompiler/lib");
const memoryInclude = path.join(repo, "ZerOS-PRO/Hardware/Memory");
for (const [label, tool] of [["obrc", obrc], ["obrld", obrld], ["obrar", obrar], ["zbin-tool", zbinTool]]) {
  assert.ok(fs.existsSync(tool), `${label} is missing at ${tool}; build ObrCompiler first`);
}
const require = createRequire(import.meta.url);
const zbinView = require(path.join(repo, "Compiler/ObrLanguageTools/codecs/zbinView.js"));

const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as CoreRoot } from "./Native/Zcp3Core";
      import { ZerOS as RuntimeRoot } from "./Native/ZbinRuntime";
      export const Runtime = RuntimeRoot.Hardware.Cpu;`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "obr-zcp3-efficiency-runtime.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const { Runtime } = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));

fs.mkdirSync(path.join(repo, "dev", "tmp"), { recursive: true });
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "obr-zcp3-efficiency-"));

function writeSource(name, text) {
  const target = path.join(work, name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, Buffer.from(text, "utf8"));
  return target;
}

function run(tool, args, expectedStatus = 0, cwd = work) {
  const result = spawnSync(tool, args, { cwd, encoding: "utf8", windowsHide: true, timeout: 120000 });
  if (expectedStatus !== null) {
    assert.equal(
      result.status,
      expectedStatus,
      `${path.basename(tool)} ${args.join(" ")} failed (status ${result.status}):\n${result.stdout}\n${result.stderr}`,
    );
  }
  return result;
}

function readBytes(name) {
  return fs.readFileSync(path.join(work, name));
}

function compile(name, args) {
  run(obrc, args);
  const bytes = readBytes(name);
  const image = zbinView.parseZbin(bytes);
  return { bytes, image };
}

function metrics(fileName) {
  const disasm = run(zbinTool, ["debug", fileName, "--text"]).stdout;
  const match = /codeBytes=(\d+) entries=(\d+)/.exec(disasm);
  assert.ok(match, `cannot parse metrics for ${fileName}`);
  return { codeBytes: Number(match[1]), instructions: Number(match[2]), disasm };
}

function execute(fileName) {
  const runtime = new Runtime.ZbinRuntime();
  const installed = runtime.loadExecutable(readBytes(fileName), { sourceFile: path.basename(fileName) });
  let result = null;
  let steps = 0;
  for (let slice = 0; slice < 8; slice += 1) {
    result = installed.core.runSlice(5000000);
    steps += result.steps;
    if (result.kind !== "yield") break;
  }
  const fault = result.fault;
  return {
    kind: result.kind,
    r0: installed.core.getRegister(0),
    fault,
    steps,
    installed,
  };
}

function assertSuccessRun(runResult, label) {
  assert.equal(runResult.kind, "halt", `${label}: expected halt, got ${runResult.kind} ${runResult.fault ?? ""}`);
  assert.equal(runResult.r0, 0n, `${label}: expected return 0, got ${runResult.r0}`);
  assert.equal(runResult.fault, null, `${label}: unexpected fault`);
}

function compilePair(tag, source, extra = []) {
  const sourceName = `${tag}.obr`;
  writeSource(sourceName, source);
  const nooptName = `${tag}-noopt.zbin`;
  const optName = `${tag}-opt.zbin`;
  run(obrc, [sourceName, "-zbin", "-debug", ...extra, "--no-zcp3-opt", "-o", nooptName]);
  run(obrc, [sourceName, "-zbin", "-debug", ...extra, "-o", optName]);
  return {
    sourceName,
    noopt: { name: nooptName, bytes: readBytes(nooptName), metrics: metrics(nooptName) },
    opt: { name: optName, bytes: readBytes(optName), metrics: metrics(optName) },
  };
}

try {
  /* ---------------------------------------------------------------------- */
  /* 1. Dead function elimination + determinism/debug/switch.               */
  /* ---------------------------------------------------------------------- */
  writeSource("dead-unused.obr", `#VERSION 2
deRfun bigUnusedOne(long n): long {
  long s = 0L;
  for (long i = 0L; i < n; i += 1L) {
    s = s + (i * 3L) % 7L;
    if (s > 1000L) s = s - 9L;
  }
  return s;
}
deRfun bigUnusedTwo(long a, long b): long {
  long s = a;
  for (long i = 0L; i < 20L; i += 1L) {
    if (s > 1000000L) s = s - b;
    else s = s + b + i;
  }
  return s;
}
deRfun kept(long x): long { return x + 1L; }
deRfun main(): int { return kept(41L) == 42L ? 0 : 1; }
`);
  run(obrc, ["dead-unused.obr", "-zbin", "-debug", "-o", "dead-noopt.zbin", "--no-zcp3-opt"]);
  run(obrc, ["dead-unused.obr", "-zbin", "-debug", "-o", "dead-opt.zbin"]);
  run(obrc, ["dead-unused.obr", "-zbin", "-debug", "-o", "dead-opt2.zbin"]);
  const deadNoopt = metrics("dead-noopt.zbin");
  const deadOpt = metrics("dead-opt.zbin");
  assert.ok(
    deadOpt.instructions <= deadNoopt.instructions - 20,
    `dead functions must shrink CODE substantially: ${deadNoopt.instructions} -> ${deadOpt.instructions}`,
  );
  assert.ok(deadOpt.codeBytes < deadNoopt.codeBytes, "dead function pruning reduces codeBytes");
  const deadOptBytes = readBytes("dead-opt.zbin");
  const deadOpt2Bytes = readBytes("dead-opt2.zbin");
  assert.deepEqual(deadOpt2Bytes, deadOptBytes, "default ZCP3 optimization is deterministic");
  assert.deepEqual(readBytes("dead-opt2.zbin.debug"), readBytes("dead-opt.zbin.debug"), "debug sidecar deterministic");
  const deadImage = zbinView.parseZbin(deadOptBytes);
  const deadNooptImage = zbinView.parseZbin(readBytes("dead-noopt.zbin"));
  const deadNames = deadImage.symbols.map((symbol) => symbol.name);
  const nooptNames = deadNooptImage.symbols.map((symbol) => symbol.name);
  assert.ok(deadNames.includes("main") && deadNames.includes("kept"), "live entry and callee symbols kept");
  assert.ok(!deadNames.some((name) => name.includes("bigUnused")), `dead function symbols must be pruned: ${deadNames}`);
  assert.ok(nooptNames.some((name) => name.includes("bigUnusedOne")), "--no-zcp3-opt retains prior dead-function emission");
  const deadDebug = zbinView.validateZbinDebug(readBytes("dead-opt.zbin.debug"), deadImage);
  assert.ok(deadDebug.entries.length === deadOpt.instructions, "debug entries align with compacted instructions");
  assert.ok(deadDebug.entries.every((entry) => !entry.function.includes("bigUnused")), "dead function debug sites pruned");
  assertSuccessRun(execute("dead-opt.zbin"), "dead function pruning result");

  /* ---------------------------------------------------------------------- */
  /* 2. Conservative reachability roots.                                    */
  /* ---------------------------------------------------------------------- */
  const rootCases = [];
  writeSource("root-export.obr", `#VERSION 2
export deRfun exportedProbe(): int { return 7; }
deRfun main(): int { return 0; }
`);
  rootCases.push(["root-export", ["root-export.obr", "-zbin", "-debug", "-o", "root-export.zbin"],
    { symbols: ["exportedProbe"], check: (image) => image.symbols.some((s) => s.name === "exportedProbe" && s.bindingName === "export") }]);

  writeSource("root-fnaddr.obr", `#VERSION 2
deRfun targetFn(long x): long { return x * 2L; }
deRfun main(): int {
  fn(long):long p = &targetFn;
  if (p(21L) != 42L) return 1;
  return 0;
}
`);
  rootCases.push(["root-fnaddr", ["root-fnaddr.obr", "-zbin", "-debug", "-o", "root-fnaddr.zbin"],
    { symbols: ["targetFn"], check: (image) => image.symbols.some((s) => s.name === "targetFn") }]);

  writeSource("root-interface.obr", `#VERSION 2
interface IThing { deRfun value(): long; }
class Alpha implements IThing {
  long v;
  deRfun Alpha(long v): void { this.v = v; }
  deRfun value(): long { return v + 1L; }
}
class Beta implements IThing {
  deRfun Beta(): void { }
  deRfun value(): long { return 9L; }
}
deRfun main(): int {
  var[IThing] a = new Alpha(3L);
  var[IThing] b = new Beta();
  if (a.value() != 4L) return 1;
  if (b.value() != 9L) return 2;
  return 0;
}
`);
  rootCases.push(["root-interface", ["root-interface.obr", "-zbin", "-debug", "-o", "root-interface.zbin"],
    { symbols: ["Alpha_value", "Beta_value"], check: (image) => {
      const names = image.symbols.map((s) => s.name);
      return names.includes("Alpha_value") && names.includes("Beta_value");
    } }]);

  writeSource("root-virtual.obr", `#VERSION 2
class Base {
  deRfun v(): int { return 1; }
  deRfun twice(): int { return v() + v(); }
}
class Sub : Base {
  @Overwrite deRfun v(): int { return 2; }
}
class SubSub : Sub {
  @Overwrite deRfun v(): int { return 3; }
}
deRfun use(Base b): int { return b.v(); }
deRfun main(): int {
  SubSub x = new SubSub();
  if (use(x) != 3) return 1;
  Sub s = new SubSub();
  if (s.v() != 3) return 2;
  if (x.v() != 3) return 3;
  if (x.twice() != 6) return 4;
  Sub plain = new Sub();
  if (use(plain) != 2) return 5;
  return 0;
}
`);
  rootCases.push(["root-virtual", ["root-virtual.obr", "-zbin", "-debug", "-o", "root-virtual.zbin"],
    { symbols: ["Base_v", "Sub_v", "SubSub_v"], check: (image) => {
      const names = image.symbols.map((s) => s.name);
      return names.includes("Base_v") && names.includes("Sub_v") && names.includes("SubSub_v");
    } }]);

  writeSource("root-closure.obr", `#VERSION 2
class Counter {
  long n;
  deRfun Counter(long start): void { this.n = start; }
  deRfun add(long by): long { n = n + by; return n; }
}
deRfun main(): int {
  long base = 5L;
  closure(long):long adder = lambda(long x): long { return base + x; };
  if (adder(3L) != 8L) return 1;
  Counter c = new Counter(10L);
  closure(long):long bump = &c.add;
  if (bump(4L) != 14L) return 2;
  if (bump(1L) != 15L) return 3;
  return 0;
}
`);
  rootCases.push(["root-closure", ["root-closure.obr", "-zbin", "-debug", "-o", "root-closure.zbin"],
    { symbols: ["__obr_closure_"], check: (image) => {
      const names = image.symbols.map((s) => s.name);
      return names.some((name) => name.includes("__obr_closure_")) && names.includes("Counter_add");
    } }]);

  writeSource("root-dtor.obr", `#VERSION 2
class Witness {
  int sum;
  deRfun Witness(): void { sum = 0; }
}
class Base {
  Witness w;
  int tag;
  deRfun Base(Witness x, int t): void { w = x; tag = t; }
  @Destruct deRfun kill(): void { w.sum = w.sum * 10 + tag; }
}
class Sub : Base {
  deRfun Sub(Witness x, int t): void { Base(x, t); }
  @Destruct deRfun cleanup(): void { w.sum = w.sum * 10 + 7; }
}
deRfun main(): int {
  Witness w = new Witness();
  {
    Base b = new Sub(w, 1);
  }
  if (w.sum != 71) return 1;
  return 0;
}
`);
  rootCases.push(["root-dtor", ["root-dtor.obr", "-zbin", "-debug", "-o", "root-dtor.zbin"],
    { symbols: ["Base_kill", "Sub_cleanup"], check: (image) => {
      const names = image.symbols.map((s) => s.name);
      return names.includes("Base_kill") && names.includes("Sub_cleanup");
    } }]);

  writeSource("root-iterable.obr", `#VERSION 2
interface Iterable {
  deRfun hasNext(): boolean;
  deRfun next(): long;
}
class Range implements Iterable {
  long current;
  long limit;
  deRfun Range(long limit): void { current = 0L; this.limit = limit; }
  deRfun hasNext(): boolean { return current < limit; }
  deRfun next(): long {
    long value = current;
    current = current + 1L;
    return value;
  }
}
deRfun main(): int {
  Range range = new Range(4L);
  var[long] sum = 0L;
  for (var[long] value in range) sum = sum + value;
  if (sum != 6L) return 1;
  Iterable it = new Range(3L);
  var[long] total = 0L;
  for (var[long] value in it) total = total + value;
  if (total != 3L) return 2;
  return 0;
}
`);
  rootCases.push(["root-iterable", ["root-iterable.obr", "-zbin", "-debug", "-o", "root-iterable.zbin"],
    { symbols: ["Range_hasNext", "Range_next"], check: (image) => {
      const names = image.symbols.map((s) => s.name);
      return names.includes("Range_hasNext") && names.includes("Range_next");
    } }]);

  for (const [label, args, expectation] of rootCases) {
    const { image } = compile(args[4], args);
    const names = image.symbols.map((symbol) => symbol.name);
    for (const expected of expectation.symbols) {
      assert.ok(names.some((name) => name.includes(expected)), `${label}: missing kept symbol ${expected}: ${names}`);
    }
    assert.ok(expectation.check(image), `${label}: reachability root contract failed: ${names}`);
    const result = execute(args[4]);
    assertSuccessRun(result, label);
  }

  /* ---------------------------------------------------------------------- */
  /* 3. Peephole/local optimization A/B corpus.                             */
  /* ---------------------------------------------------------------------- */
  const peepholeCorpus = {
    arithmetic: `#VERSION 2
deRfun calc(long a, long b): long {
  long x = 10L + 20L;
  long y = 3L * 4L + (8L << 2L) - 1L;
  if (a > b) return (x * 3L) + a + y + (17L / 5L) + (17L % 5L);
  if (a == b) return -11L;
  return b - 1L;
}
deRfun main(): int {
  if (calc(9L, 4L) != 147L) return 1;
  if (calc(4L, 4L) != -11L) return 2;
  if (calc(2L, 7L) != 6L) return 3;
  long s = 0L;
  for (long i = 0L; i < 8L; i += 1L) s += i * 2L;
  if (s != 56L) return 4;
  return 0;
}
`,
    loopTemps: `#VERSION 2
deRfun sumTo(long n): long {
  long s = 0L;
  for (long i = 0L; i < n; i += 1L) {
    long t = i;
    s += t;
  }
  return s;
}
deRfun main(): int {
  long a = sumTo(10L);
  if (a != 45L) return 1;
  long b = sumTo(10L);
  if (b != 45L) return 2;
  return 0;
}
`,
    branchControl: `#VERSION 2
deRfun classify(long v): long {
  if (v < 0L) return 1L;
  switch (v) {
    case 0L: return 2L;
    case 1L:
    case 2L: return 3L;
    default: break;
  }
  long r = 0L;
  long i = 0L;
  while (i < v) {
    i += 1L;
    if (i == 3L) continue;
    if (i > 6L) break;
    r += i;
  }
  return r;
}
deRfun main(): int {
  if (classify(-1L) != 1L) return 1;
  if (classify(0L) != 2L) return 2;
  if (classify(2L) != 3L) return 3;
  if (classify(5L) != 12L) return 4;
  return 0;
}
`,
    structPointerMemory: `#VERSION 2
struct Pair { long a; long b; }
deRfun mix(Pair p, Pair* out): long {
  out.a = p.a + p.b;
  out.b = p.a - p.b;
  return out.a * 2L + out.b;
}
deRfun main(): int {
  Pair p;
  p.a = 9L;
  p.b = 4L;
  Pair q;
  long r = mix(p, &q);
  if (r != 31L) return 1;
  if (q.a != 13L || q.b != 5L) return 2;
  array[long] arr = new array[long](4);
  for (long i = 0L; i < 4L; i += 1L) arr[i] = i * 3L;
  long sum = 0L;
  for (long i = 0L; i < 4L; i += 1L) sum += arr[i];
  if (sum != 18L) return 3;
  return 0;
}
`,
    floats: `#VERSION 2
deRfun combine(double a, double b): double { return a * 2.0D + b; }
deRfun main(): int {
  double x = 1.5D;
  double y = combine(x, 2.25D);
  if (y != 5.25D) return 1;
  float f = 1.5;
  if (f * 2.0 != 3.0) return 2;
  long double ld = (long double)3 + (long double)4;
  if ((long)ld != 7L) return 3;
  return 0;
}
`,
    failureFlow: `#VERSION 2
@Fails deRfun checked(long v): long {
  if (v < 0L) throw fail.of(7L);
  return v * 2L;
}
deRfun main(): int {
  try {
    var[long] ok = checked(6L)?;
    if (ok != 12L) return 1;
    checked(-1L)?;
    return 2;
  } catch (fail e) {
    if (e.code != 7L) return 3;
  }
  return 0;
}
`,
    volatileMemory: `#VERSION 2
deRfun touch(volatile long* p): long {
  *p = 7L;
  long a = *p;
  *p = a + 1L;
  long b = *p;
  if (b != 8L) return 1;
  return 0L;
}
deRfun main(): int {
  long cell = 0L;
  if (touch((volatile long*)&cell) != 0L) return 1;
  if (cell != 8L) return 2;
  return 0;
}
`,
  };
  let peepholeInstrOff = 0;
  let peepholeInstrOn = 0;
  let peepholeBytesOff = 0;
  let peepholeBytesOn = 0;
  for (const [tag, source] of Object.entries(peepholeCorpus)) {
    const pair = compilePair(`peephole-${tag}`, source);
    assert.ok(
      pair.opt.metrics.instructions <= pair.noopt.metrics.instructions,
      `${tag}: optimizer must not grow instruction count`,
    );
    assert.ok(pair.opt.metrics.codeBytes <= pair.noopt.metrics.codeBytes, `${tag}: optimizer must not grow codeBytes`);
    peepholeInstrOff += pair.noopt.metrics.instructions;
    peepholeInstrOn += pair.opt.metrics.instructions;
    peepholeBytesOff += pair.noopt.metrics.codeBytes;
    peepholeBytesOn += pair.opt.metrics.codeBytes;
    const optRun = execute(pair.opt.name);
    const nooptRun = execute(pair.noopt.name);
    assertSuccessRun(optRun, `${tag} default`);
    assertSuccessRun(nooptRun, `${tag} no-opt`);
    assert.equal(optRun.kind, nooptRun.kind, `${tag}: A/B execution kind mismatch`);
    assert.equal(optRun.r0, nooptRun.r0, `${tag}: A/B execution result mismatch`);
    assert.equal(optRun.installed.core.getRegister(63), nooptRun.installed.core.getRegister(63), `${tag}: stack balance mismatch`);
    const image = zbinView.parseZbin(pair.opt.bytes);
    const debug = zbinView.validateZbinDebug(fs.readFileSync(path.join(work, `${pair.opt.name}.debug`)), image);
    assert.equal(debug.entries.length, pair.opt.metrics.instructions, `${tag}: debug map/instruction count mismatch`);
  }
  const peepholeInstrReduction = 100 * (peepholeInstrOff - peepholeInstrOn) / peepholeInstrOff;
  const peepholeByteReduction = 100 * (peepholeBytesOff - peepholeBytesOn) / peepholeBytesOff;
  assert.ok(
    peepholeInstrReduction >= 20 && peepholeByteReduction >= 20,
    `peephole corpus reduction too small: instr ${peepholeInstrReduction.toFixed(1)}% bytes ${peepholeByteReduction.toFixed(1)}%`,
  );

  /* --bit-address-memory enables simple-function inlining; volatile callees
     must stay out-of-line so the optimizer cannot fold away their accesses. */
  const volatileInlineSource = `#VERSION 2
deRfun touch(volatile long* p): long {
  long a = *p;
  *p = a + 1L;
  long b = *p;
  return b;
}
deRfun wrap(long* p): long {
  return touch((volatile long*)p);
}
deRfun main(): int {
  long x = 5L;
  long r = wrap(&x);
  if (r != 6L) return 1;
  if (x != 6L) return 2;
  return 0;
}
`;
  const volatileInlinePair = compilePair("volatile-inline", volatileInlineSource,
    ["--heap-bytes", "2097152", "--bit-address-memory"]);
  const volatileInlineNooptRun = execute(volatileInlinePair.noopt.name);
  const volatileInlineOptRun = execute(volatileInlinePair.opt.name);
  assertSuccessRun(volatileInlineNooptRun, "volatile inline no-opt");
  assertSuccessRun(volatileInlineOptRun, "volatile inline opt");
  assert.equal(volatileInlineOptRun.r0, volatileInlineNooptRun.r0, "volatile inline A/B result");
  const volatilePointerLoads = volatileInlinePair.opt.metrics.disasm.match(/:\s*load r\d+,r(?!63)\d+,0,0,8,0/g) ?? [];
  const volatilePointerStores = volatileInlinePair.opt.metrics.disasm.match(/:\s*store 0,r(?!63)\d+,r\d+,0,8,0/g) ?? [];
  assert.ok(volatilePointerLoads.length >= 2, "volatile pointer loads must not be optimized away");
  assert.ok(volatilePointerStores.length >= 1, "volatile pointer stores must not be optimized away");

  /* Explicit --zcp3-opt equals the default; debug source lines survive. */
  const loopPair = compilePair("line-map", peepholeCorpus.loopTemps);
  run(obrc, ["line-map.obr", "-zbin", "-debug", "--zcp3-opt", "-o", "line-map-explicit.zbin"]);
  assert.deepEqual(readBytes("line-map-explicit.zbin"), loopPair.opt.bytes, "explicit --zcp3-opt equals default");
  const lineMapImage = zbinView.parseZbin(loopPair.opt.bytes);
  const lineMapDebug = zbinView.validateZbinDebug(readBytes("line-map-opt.zbin.debug"), lineMapImage);
  const lineSource = fs.readFileSync(path.join(work, "line-map.obr"), "utf8").split(/\r?\n/);
  const keyLine = lineSource.findIndex((line) => line.includes("if (b != 45L)")) + 1;
  assert.ok(keyLine > 0, "key debug line present in source");
  const keySite = zbinView.debugEntryForLine(lineMapDebug, keyLine);
  assert.equal(keySite.file, "line-map.obr", "optimized debug site keeps source file");
  assert.equal(keySite.function, "main", "optimized debug site keeps source function");
  assert.ok(Number(keySite.pc) % 16 === 0, "debug PC is instruction aligned");

  /* Real repository examples/fixtures A/B (metrics + runtime equivalence). */
  const existingFixtures = [
    ["Compiler/ObrCompiler/examples/arith.obr", []],
    ["Compiler/ObrCompiler/examples/loop.obr", []],
    ["Compiler/ObrCompiler/examples/logic.obr", []],
    ["Compiler/ObrCompiler/examples/switch.obr", []],
    ["Compiler/ObrCompiler/examples/struct-value.obr", []],
    ["Compiler/ObrCompiler/examples/iterable.obr", []],
    ["Compiler/ObrCompiler/examples/class-dtor.obr", []],
    ["Compiler/ObrCompiler/examples/volatile-poll.obr", []],
  ];
  let existingInstrOff = 0;
  let existingInstrOn = 0;
  let existingBytesOff = 0;
  let existingBytesOn = 0;
  for (let index = 0; index < existingFixtures.length; index += 1) {
    const [relative, extra] = existingFixtures[index];
    const sourcePath = path.join(repo, relative);
    assert.ok(fs.existsSync(sourcePath), `missing fixture ${relative}`);
    const nooptName = `existing-${index}-noopt.zbin`;
    const optName = `existing-${index}-opt.zbin`;
    run(obrc, [sourcePath, "-zbin", ...extra, "--no-zcp3-opt", "-o", nooptName]);
    run(obrc, [sourcePath, "-zbin", ...extra, "-o", optName]);
    const nooptMetrics = metrics(nooptName);
    const optMetrics = metrics(optName);
    existingInstrOff += nooptMetrics.instructions;
    existingInstrOn += optMetrics.instructions;
    existingBytesOff += nooptMetrics.codeBytes;
    existingBytesOn += optMetrics.codeBytes;
    const nooptRun = execute(nooptName);
    const optRun = execute(optName);
    assert.equal(optRun.kind, nooptRun.kind, `${relative}: real fixture A/B halt kind differs`);
    assert.equal(optRun.r0, nooptRun.r0, `${relative}: real fixture A/B result differs`);
  }
  const existingInstrReduction = 100 * (existingInstrOff - existingInstrOn) / existingInstrOff;
  const existingByteReduction = 100 * (existingBytesOff - existingBytesOn) / existingBytesOff;
  assert.ok(
    existingInstrReduction >= 15 && existingByteReduction >= 15,
    `real example corpus reduction too small: instr ${existingInstrReduction.toFixed(1)}% bytes ${existingByteReduction.toFixed(1)}%`,
  );

  /* ---------------------------------------------------------------------- */
  /* 4. Object/archive/link/shared/driver + debug sidecar compatibility.     */
  /* ---------------------------------------------------------------------- */
  writeSource("mod.mr", "deRfun libDouble(long x): long;\n");
  writeSource("mod.obr", `#VERSION 2
import mod;
export deRfun libDouble(long x): long { return helperDouble(x); }
deRfun helperDouble(long x): long { return x * 2L; }
deRfun unusedLong(long x): long {
  long s = 0L;
  for (long i = 0L; i < x; i += 1L) s += i;
  return s;
}
`);
  writeSource("use-mod.obr", `#VERSION 2
import mod;
deRfun main(): int { return libDouble(21L) == 42L ? 0 : 1; }
`);
  run(obrc, ["mod.obr", "-c", "-zbin", "-debug", "-I", ".", "-o", "mod.zlo"]);
  const modImage = zbinView.parseZbin(readBytes("mod.zlo"));
  assert.equal(modImage.kindName, "object", "object output kind preserved");
  assert.ok(modImage.symbols.some((s) => s.name === "libDouble" && s.bindingName === "export"), "exported object symbol kept");
  assert.ok(modImage.symbols.some((s) => s.name === "helperDouble"), "called local helper kept in object");
  assert.ok(
    modImage.symbols.some((s) => s.name.includes("unusedLong")),
    "object keeps every eligible local function (legacy -c keepAll_ compatibility)",
  );
  const modDebug = zbinView.validateZbinDebug(readBytes("mod.zlo.debug"), modImage);
  assert.equal(modDebug.entries.length, modImage.code.data.length / 16, "object debug sidecar aligns");
  run(obrc, ["use-mod.obr", "-c", "-zbin", "-debug", "-I", ".", "-o", "use-mod.zlo"]);
  run(obrar, ["r", "mod.zla", "mod.zlo", "--zbin", "--sort", "name"]);
  run(obrar, ["r", "mod2.zla", "mod.zlo", "--zbin", "--sort", "name"]);
  assert.deepEqual(readBytes("mod2.zla"), readBytes("mod.zla"), "archive deterministic");
  run(obrld, ["use-mod.zlo", "mod.zla", "-zbin", "--entry", "main", "--stack", "65536", "-debug", "-o", "linked.zbin"]);
  run(obrld, ["use-mod.zlo", "mod.zla", "-zbin", "--entry", "main", "--stack", "65536", "-debug", "-o", "linked2.zbin"]);
  assert.deepEqual(readBytes("linked2.zbin"), readBytes("linked.zbin"), "linked image deterministic");
  assert.deepEqual(readBytes("linked2.zbin.debug"), readBytes("linked.zbin.debug"), "linked debug sidecar deterministic");
  const linkedImage = zbinView.parseZbin(readBytes("linked.zbin"));
  zbinView.validateZbinDebug(readBytes("linked.zbin.debug"), linkedImage);
  assertSuccessRun(execute("linked.zbin"), "linked object/archive result");

  writeSource("shared-mod.obr", `#VERSION 2
export deRfun sharedAdd(long a, long b): long { return helperAdd(a, b); }
deRfun helperAdd(long a, long b): long { return a + b; }
deRfun unusedShared(long x): long {
  long s = 0L;
  for (long i = 0L; i < x; i += 1L) s += i;
  return s;
}
`);
  const shared = compile("shared-mod.zbin", ["shared-mod.obr", "-shared", "-zbin", "-debug", "-o", "shared-mod.zbin"]);
  assert.equal(shared.image.kindName, "shared", "shared kind preserved");
  assert.ok(shared.image.symbols.some((s) => s.name === "sharedAdd" && s.bindingName === "export"), "shared export kept");
  assert.ok(shared.image.symbols.some((s) => s.name === "helperAdd"), "shared local helper kept");
  assert.ok(!shared.image.symbols.some((s) => s.name.includes("unusedShared")), "shared unused local pruned");
  zbinView.validateZbinDebug(readBytes("shared-mod.zbin.debug"), shared.image);

  writeSource("driver-main.obr", "#VERSION 2\ndeRfun main(): int { return 0; }\n");
  run(obrc, ["driver-main.obr", "-zbin", "-driver", "-debug", "-o", "driver.zbin"]);
  run(obrc, ["driver-main.obr", "-zbin", "-driver", "-debug", "-o", "driver2.zbin"]);
  assert.deepEqual(readBytes("driver2.zbin"), readBytes("driver.zbin"), "driver deterministic");
  assert.deepEqual(readBytes("driver2.zbin.debug"), readBytes("driver.zbin.debug"), "driver debug deterministic");
  const driver = zbinView.parseZbin(readBytes("driver.zbin"));
  assert.equal(driver.kindName, "driver", "driver kind=3 preserved");
  zbinView.validateZbinDebug(readBytes("driver.zbin.debug"), driver);
  assert.ok(driver.symbols.some((s) => s.name === "main" && s.bindingName === "export"), "driver entry symbol preserved");

  console.log(
    `obr-zcp3-efficiency: dead pruning ${deadNoopt.instructions}->${deadOpt.instructions} instr, ` +
    `peephole corpus ${peepholeInstrOff}->${peepholeInstrOn} instr ` +
    `(${peepholeInstrReduction.toFixed(1)}%) / ${peepholeBytesOff}->${peepholeBytesOn} B ` +
    `(${peepholeByteReduction.toFixed(1)}%), real examples ${existingInstrOff}->${existingInstrOn} instr ` +
    `(${existingInstrReduction.toFixed(1)}%) / ${existingBytesOff}->${existingBytesOn} B ` +
    `(${existingByteReduction.toFixed(1)}%), roots/object/archive/link/shared/driver/debug ok`,
  );
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
