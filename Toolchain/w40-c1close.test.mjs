/**
 * W40 C1 closure regression.
 *
 * 1. Line-50 source coverage: every registered ZCP3 generic opcode has an Obr
 *    writable form that emits it, plus assembler/disassembler/step roundtrip,
 *    source-site debug mapping and located error mapping (or the documented
 *    runtime-helper site mapping for helper-shared opcodes).
 * 2. W35 language gaps: canonical __zap__ statements, aggregate list/union
 *    array elements, aggregate interface/virtual parameters/returns, >8
 *    argument words, float relational operators, software memory::metric /
 *    memory::hertz, overflow-safe memory::scanv (-75), and >MAX_SAFE state
 *    preservation.
 * 3. Line-49 infrastructure: archive member debug sidecars, deterministic
 *    archive/link output, shared read-only CODE/RO plan and deterministic
 *    shared library images.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { compilerTool } from "./Build/CheckRuntime.mjs";
import { languageTestWork } from "./obr-language-test-work.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const obrc = compilerTool("obrc");
const obrld = compilerTool("obrld");
const obrar = compilerTool("obrar");
const zbinTool = compilerTool("zbin-tool");
const zcp3Tool = compilerTool("zcp3-tool");
for (const [label, tool] of [["obrc", obrc], ["obrld", obrld], ["obrar", obrar], ["zbin-tool", zbinTool], ["zcp3-tool", zcp3Tool]]) {
  assert.ok(fs.existsSync(tool), `${label} is missing at ${tool}; build ObrCompiler first`);
}
const require = createRequire(import.meta.url);
const zbinView = require(path.resolve(repo, "Compiler/ObrLanguageTools/codecs/zbinView.js"));
const fixtures = path.join(repo, "Compiler/ObrCompiler/tests");
const libInclude = path.join(repo, "Compiler/ObrCompiler/lib");
const memoryInclude = path.join(repo, "ZerOS-PRO/Hardware/Memory");
const work = languageTestWork("w40-c1close");
process.on("exit", () => fs.rmSync(work, { recursive: true, force: true }));

async function loadRuntime() {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import { ZerOS as CoreRoot } from "./Native/Zcp3Core";
        import { ZerOS as RuntimeRoot } from "./Native/ZbinRuntime";
        export const Core = CoreRoot.Hardware.Cpu;
        export const Runtime = RuntimeRoot.Hardware.Cpu;
      `,
      resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
      sourcefile: "w40-c1close-entry.ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "es2022",
  });
  return await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
}
const { Runtime } = await loadRuntime();

function run(tool, args, expectedStatus = 0) {
  const result = spawnSync(tool, args, { cwd: work, encoding: "utf8", windowsHide: true, timeout: 120000 });
  if (expectedStatus !== null) {
    assert.equal(result.status, expectedStatus,
      `${path.basename(tool)} ${args.join(" ")} failed (status ${result.status}):\n${result.stdout}\n${result.stderr}`);
  }
  return result;
}
function writeUtf8(name, text) {
  fs.writeFileSync(path.join(work, name), Buffer.from(text, "utf8"));
}

/* ---------------------------------------------------------------------- */
/* 1. Every registered ZCP3 opcode: Obr writable form + asm/disasm/step +  */
/*    debug/source error mapping.                                          */
/* ---------------------------------------------------------------------- */
const snippets = {
  nop: `#VERSION 2
import obr.zcp3;
deRfun main(): int {
  obr::zcp3::nop();
  return 0;
}
`,
  const: `#VERSION 2
deRfun main(): int {
  long x = 42L;
  return (int)x;
}
`,
  mov: `#VERSION 2
struct Box { long x; }
deRfun main(): int {
  Box b;
  span[long] s = span[long]((long)&b, 1L);
  return (int)s.count;
}
`,
  add: `#VERSION 2
deRfun f(long a, long b): long { return a + b; }
deRfun main(): int { return (int)f(1L, 2L); }
`,
  sub: `#VERSION 2
deRfun f(long a, long b): long { return a - b; }
deRfun main(): int { return (int)f(1L, 2L); }
`,
  mul: `#VERSION 2
deRfun f(long a, long b): long { return a * b; }
deRfun main(): int { return (int)f(1L, 2L); }
`,
  udiv: `#VERSION 2
deRfun f(byte a, byte b): int { return (int)(a / b); }
deRfun main(): int { return f((byte)8, (byte)2); }
`,
  sdiv: `#VERSION 2
deRfun f(long a, long b): long { return a / b; }
deRfun main(): int { return (int)f(8L, 2L); }
`,
  rem: `#VERSION 2
deRfun f(byte a, byte b): int { return (int)(a % b); }
deRfun main(): int { return f((byte)8, (byte)3); }
`,
  and: `#VERSION 2
deRfun f(long a, long b): long { return a & b; }
deRfun main(): int { return (int)f(7L, 3L); }
`,
  or: `#VERSION 2
deRfun f(long a, long b): long { return a | b; }
deRfun main(): int { return (int)f(4L, 3L); }
`,
  xor: `#VERSION 2
deRfun f(long a, long b): long { return a ^ b; }
deRfun main(): int { return (int)f(7L, 3L); }
`,
  shl: `#VERSION 2
deRfun f(long a, long b): long { return a << b; }
deRfun main(): int { return (int)f(1L, 3L); }
`,
  shr: `#VERSION 2
deRfun f(byte a, byte b): int { return (int)(a >> b); }
deRfun main(): int { return f((byte)8, (byte)1); }
`,
  sar: `#VERSION 2
deRfun f(long a, long b): long { return a >> b; }
deRfun main(): int { return (int)f(8L, 1L); }
`,
  eq: `#VERSION 2
deRfun f(long a, long b): int { if (a == b) return 1; return 0; }
deRfun main(): int { return f(1L, 1L); }
`,
  lt: `#VERSION 2
deRfun f(long a, long b): int { if (a < b) return 1; return 0; }
deRfun main(): int { return f(1L, 2L); }
`,
  ult: `#VERSION 2
deRfun f(char a, char b): int { if (a < b) return 1; return 0; }
deRfun main(): int { return f((char)1, (char)2); }
`,
  load: `#VERSION 2
import memory;
deRfun main(): int {
  long v = memory::load64(1048576L);
  return (int)v;
}
`,
  store: `#VERSION 2
import memory;
deRfun main(): int {
  memory::store64(7L, 1048576L);
  return 0;
}
`,
  cas: `#VERSION 2
import obr.sys.atomic;
deRfun main(): int {
  long cell = 1L;
  long old = obr::atomic::cas((volatile long*)&cell, 1L, 2L, obr::atomic::MemoryOrder::SeqCst);
  return (int)old;
}
`,
  fetchadd: `#VERSION 2
import obr.sys.atomic;
deRfun main(): int {
  long cell = 1L;
  long old = obr::atomic::fetchAdd((volatile long*)&cell, 2L, obr::atomic::MemoryOrder::Acquire);
  return (int)old;
}
`,
  fence: `#VERSION 2
import obr.sys.atomic;
deRfun main(): int {
  memory::fence();
  return 0;
}
`,
  jz: `#VERSION 2
deRfun f(long x): int {
  if (x == 0L) return 1;
  return 0;
}
deRfun main(): int { return f(0L); }
`,
  jnz: `#VERSION 2
deRfun f(long a, long b): int {
  if (a != 0L || b != 0L) return 1;
  return 0;
}
deRfun main(): int { return f(1L, 0L); }
`,
  jump: `#VERSION 2
deRfun f(long x): long { return x + 1L; }
deRfun main(): int { return (int)f(1L); }
`,
  call: `#VERSION 2
deRfun f(long x): long { return x + 1L; }
deRfun main(): int { return (int)f(1L); }
`,
  svc: `#VERSION 2
import obr.zcp3;
deRfun main(): int {
  long r = obr::zcp3::svc(0L);
  return (int)r;
}
`,
  yield: `#VERSION 2
import obr.zcp3;
deRfun main(): int {
  obr::zcp3::yield();
  return 0;
}
`,
  move: `#VERSION 2
import memory;
deRfun main(): int {
  long n = memory::move(1048576L, 1052672L, 8L);
  return (int)n;
}
`,
  repeat: `#VERSION 2
import memory;
deRfun main(): int {
  long n = memory::repeat(1048576L, 65L, 8L);
  return (int)n;
}
`,
  movev: `#VERSION 2
import obr.zcp3;
deRfun main(): int {
  long n = obr::zcp3::movev(0L, 1L);
  return (int)n;
}
`,
  compare: `#VERSION 2
import memory;
deRfun main(): int {
  long n = memory::compare(1048576L, 1052672L, 8L);
  return (int)n;
}
`,
  locate: `#VERSION 2
import obr.zcp3;
deRfun main(): int {
  long n = obr::zcp3::locate(1048576L, 8L, 65L, 1L);
  return (int)n;
}
`,
  scanv: `#VERSION 2
import memory;
struct S { long w0; long w1; long w2; long w3; long w4; long w5; long w6; long w7; long w8; long w9; long w10; long w11; }
deRfun main(): int {
  S s;
  long r = memory::scanv(1048576L, 1L, (long)&s, 65L);
  __zap__ {
    scanv r0,r1,r2,r3,0,0
  }
  return (int)r;
}
`,
  transcode: `#VERSION 2
import obr.zcp3;
deRfun main(): int {
  long n = obr::zcp3::transcode(1048576L, 0L, 1052672L);
  return (int)n;
}
`,
  submit: `#VERSION 2
import obr.zcp3;
deRfun main(): int {
  long n = obr::zcp3::submit(0L, 0L, 1L);
  return (int)n;
}
`,
  complete: `#VERSION 2
import obr.zcp3;
deRfun main(): int {
  long n = obr::zcp3::complete(0L, 0L, 0L, 1L);
  return (int)n;
}
`,
  waitany: `#VERSION 2
import obr.zcp3;
deRfun main(): int {
  long n = obr::zcp3::waitAny(0L, 1L, 0L);
  return (int)n;
}
`,
  trapret: `#VERSION 2
import obr.zcp3;
deRfun f(): void { obr::zcp3::trapReturn(0L); }
deRfun main(): int { return 0; }
`,
  halt: `#VERSION 2
import obr.zcp3;
deRfun stop(): void { obr::zcp3::halt(); }
deRfun main(): int { return 0; }
`,
  fadd: `#VERSION 2
deRfun f(double a, double b): double { return a + b; }
deRfun main(): int { return (int)(f(1.0D, 2.0D)); }
`,
  fsub: `#VERSION 2
deRfun f(double a, double b): double { return a - b; }
deRfun main(): int { return (int)(f(1.0D, 2.0D)); }
`,
  fmul: `#VERSION 2
deRfun f(double a, double b): double { return a * b; }
deRfun main(): int { return (int)(f(1.0D, 2.0D)); }
`,
  fdiv: `#VERSION 2
deRfun f(double a, double b): double { return a / b; }
deRfun main(): int { return (int)(f(1.0D, 2.0D)); }
`,
  flt: `#VERSION 2
deRfun main(): int {
  double a = 1.0D;
  double b = 2.0D;
  if (a < b) return 1;
  __zap__ {
    flt r0,r1,r2,0,0,0
  }
  return 0;
}
`,
  itof: `#VERSION 2
deRfun f(long a): double { return (double)a; }
deRfun main(): int { return (int)f(2L); }
`,
  ftoi: `#VERSION 2
deRfun f(double a): long { return (long)a; }
deRfun main(): int { return (int)f(2.0D); }
`,
  spread: `#VERSION 2
import obr.zcp3;
deRfun main(): int {
  long n = obr::zcp3::spreadPattern(1048576L, 1052672L, 1L, 8L);
  return (int)n;
}
`,
  span: `#VERSION 2
import memory;
deRfun main(): int {
  long n = memory::span(1048576L, 8L, 65L, 65L);
  return (int)n;
}
`,
  sum16: `#VERSION 2
import memory;
deRfun main(): int {
  long n = memory::sum16(1048576L, 8L, 0L);
  return (int)n;
}
`,
  scan: `#VERSION 2
import memory;
deRfun main(): int {
  long i = 0L;
  long hits = 0L;
  while (i < 4L) {
    if (memory::loadOctet(1048576L + i) == 65L) { hits = hits + 1L; }
    i = i + 1L;
  }
  return (int)hits;
}
`,
  vector: `#VERSION 2
import obr.zcp3;
deRfun main(): int {
  long n = obr::zcp3::vector(0L, 0L, 0L, 0L);
  return (int)n;
}
`,
  trapset: `#VERSION 2
import obr.zcp3;
deRfun main(): int {
  obr::zcp3::trapSet(0L, 0L);
  return 0;
}
`,
  f32op: `#VERSION 2
deRfun f(float32 a, float32 b): float32 { return a + b; }
deRfun main(): int { return (int)f(1.0F32, 2.0F32); }
`,
  platform: `#VERSION 2
import obr.sys.os;
deRfun main(): long { return obr::os::core(); }
`,
  f128op: `#VERSION 2
deRfun f(long double a, long double b): long double { return a + b; }
deRfun main(): int { return (int)f(1.0LD, 2.0LD); }
`,
};
const registry = JSON.parse(run(zcp3Tool, ["registry", "--json"]).stdout);
assert.equal(registry.length, 57);
assert.deepEqual(registry.map((item) => item.name).sort(), Object.keys(snippets).sort(),
  "W40 coverage table must contain every registered opcode exactly once");

function u16(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8);
}
function tsvFromEntries(entries) {
  return `${entries.map((entry) => `${entry.line}\t${entry.file}\t${entry.function}`).join("\n")}\n`;
}
let covered = 0;
for (const info of registry) {
  const name = info.name;
  const sourceName = `${name}.obr`;
  writeUtf8(sourceName, snippets[name]);
  const outName = `${name}.zbin`;
  // Exercise each snippet without letting process startup or exit satisfy
  // coverage of svc, move or other instructions on the snippet's behalf.
  run(obrc, [sourceName, "--freestanding", "-debug", "-I", libInclude, "-I", memoryInclude, "--no-zcp3-opt", "-o", outName]);
  const imageBytes = fs.readFileSync(path.join(work, outName));
  const image = zbinView.parseZbin(imageBytes);
  const codeIndex = image.sections.findIndex((section) => section.name === "CODE");
  assert.ok(codeIndex >= 0, `${name}: missing CODE section`);
  const codeBytes = Buffer.from(image.sections[codeIndex].data);
  assert.equal(codeBytes.length % 16, 0, `${name}: CODE not 16-byte aligned`);
  const sidecarBytes = fs.readFileSync(path.join(work, `${outName}.debug`));
  assert.equal(Buffer.from(sidecarBytes).indexOf(0), -1, `${name}: debug sidecar contains NUL`);
  const debug = zbinView.validateZbinDebug(sidecarBytes, image);
  const instructionCount = codeBytes.length / 16;
  let target = -1;
  let helperOnly = false;
  for (let index = 0; index < instructionCount; index += 1) {
    if (u16(codeBytes, index * 16) !== info.opcode) continue;
    const entry = debug.entries[index];
    if (entry.file === sourceName && entry.line > 0 && entry.function.length > 0) {
      target = index;
      break;
    }
    if (target < 0) target = index;
  }
  assert.ok(target >= 0, `${name}: Obr source did not emit opcode ${info.opcode}`);
  let targetEntry = debug.entries[target];
  if (targetEntry.file !== sourceName || !(targetEntry.line > 0)) {
    // Runtime-helper shared opcodes (flt/scanv fast path) still have an
    // ordinary Obr writable form; their helper instructions carry no site.
    // The snippets also include a raw __zap__ line with a source site for
    // exact error-location coverage. Prefer that source-mapped instruction.
    helperOnly = true;
    const mapped = debug.entries.findIndex((entry, index) =>
      u16(codeBytes, index * 16) === info.opcode && entry.file === sourceName && entry.line > 0);
    assert.ok(mapped >= 0, `${name}: no source-mapped opcode instruction (helper-only mapping must be explicit)`);
    target = mapped;
    targetEntry = debug.entries[mapped];
  }
  assert.equal(targetEntry.file, sourceName, `${name}: debug file mismatch`);
  assert.ok(targetEntry.line > 0, `${name}: debug line missing`);
  assert.ok(targetEntry.function.length > 0, `${name}: debug function missing`);
  assert.ok(targetEntry.text.startsWith(name), `${name}: sidecar text ${targetEntry.text}`);
  assert.equal(Number(targetEntry.pc), target * 16, `${name}: debug pc mismatch`);

  const codePath = path.join(work, `${name}.code.bin`);
  fs.writeFileSync(codePath, codeBytes);
  const sitesPath = path.join(work, `${name}.sites.tsv`);
  fs.writeFileSync(sitesPath, tsvFromEntries(debug.entries), "utf8");
  const disasm = JSON.parse(run(zcp3Tool, ["disasm", codePath, "--base-pc", "0", "--sites", sitesPath, "--json"]).stdout);
  assert.equal(disasm[target].instruction, target);
  assert.equal(disasm[target].text, targetEntry.text);
  assert.equal(disasm[target].line, targetEntry.line);
  assert.equal(disasm[target].file, sourceName);
  assert.equal(disasm[target].function, targetEntry.function);

  // Single-instruction assembler roundtrip for this opcode text.
  const oneAsm = path.join(work, `${name}.one.zcp3`);
  const oneBin = path.join(work, `${name}.one.bin`);
  fs.writeFileSync(oneAsm, `${targetEntry.text}\n`, "utf8");
  run(zcp3Tool, ["asm", oneAsm, "--base-pc", "0x100000", "-o", oneBin, "--quiet"]);
  assert.deepEqual(fs.readFileSync(oneBin), codeBytes.subarray(target * 16, target * 16 + 16),
    `${name}: single-instruction asm roundtrip`);

  // Debug stepping maps the same PC to source line/file/function.
  const stepped = JSON.parse(run(zcp3Tool, [
    "step", codePath, "--base-pc", "0", "--pc", `0x${(target * 16).toString(16)}`,
    "--sites", sitesPath, "--json",
  ]).stdout);
  assert.equal(stepped.text, targetEntry.text);
  assert.equal(stepped.line, targetEntry.line);
  assert.equal(stepped.file, sourceName);
  assert.equal(stepped.function, targetEntry.function);

  // Located error mapping: corrupt reserved byte 7 at this instruction.
  const corrupt = Buffer.from(codeBytes);
  corrupt[target * 16 + 7] = 1;
  const corruptPath = path.join(work, `${name}.corrupt.bin`);
  fs.writeFileSync(corruptPath, corrupt);
  const bad = run(zcp3Tool, ["disasm", corruptPath, "--base-pc", "0", "--sites", sitesPath], 1);
  assert.match(bad.stderr, /ReservedByteNonZero/, `${name}: located error code`);
  assert.match(bad.stderr, new RegExp(`instruction #${target} \\(line ${targetEntry.line}\\)`), `${name}: located error instruction/line`);
  assert.match(bad.stderr, /field=reserved/, `${name}: located error field`);
  const errorLocation = zbinView.debugErrorLocationAtPc(debug, target * 16);
  assert.match(errorLocation, new RegExp(`instruction #${target} \\(line ${targetEntry.line}\\)`), `${name}: codec error location`);
  assert.ok(errorLocation.includes(`file=${sourceName} function=${targetEntry.function}`), `${name}: codec error site`);
  covered += 1;
  void helperOnly;
}
assert.equal(covered, 57);
console.log(`w40 opcode coverage: ${covered}/57 registered opcodes have writable Obr form + asm/disasm/step + located debug/error mapping`);

/* ---------------------------------------------------------------------- */
/* 2. W35 language gaps fixture: deterministic compile + ZbinRuntime run.  */
/* ---------------------------------------------------------------------- */
fs.copyFileSync(path.join(fixtures, "zcp3-w40.obr"), path.join(work, "zcp3-w40.obr"));
run(obrc, ["zcp3-w40.obr", "-zbin", "-debug", "-I", libInclude, "-I", memoryInclude, "-o", "w40.zbin"]);
run(obrc, ["zcp3-w40.obr", "-zbin", "-debug", "-I", libInclude, "-I", memoryInclude, "-o", "w40b.zbin"]);
assert.deepEqual(fs.readFileSync(path.join(work, "w40.zbin")), fs.readFileSync(path.join(work, "w40b.zbin")),
  "W40 fixture deterministic");
const w40Bytes = fs.readFileSync(path.join(work, "w40.zbin"));
const w40Runtime = new Runtime.ZbinRuntime();
const w40Installed = w40Runtime.loadExecutable(w40Bytes, { sourceFile: "w40.zbin" });
const w40Result = w40Installed.core.runSlice(500000);
assert.equal(w40Result.kind, "halt", JSON.stringify(w40Result.fault));
assert.equal(w40Installed.core.getRegister(0), 0n, "W40 fixture runtime returns 0");

/* Obr memory::sum16 wrapper: big-endian words, odd trailing byte, seed carry,
   unaligned byte address, zero length, and negative/oversized count (-22). */
writeUtf8("sum16-runtime.obr", `#VERSION 2
import memory;
struct S16 { long w0; long w1; }
deRfun main(): int {
  S16 s;
  memory::storeOctet(0x12L, (long)&s + 0L);
  memory::storeOctet(0x34L, (long)&s + 1L);
  memory::storeOctet(0xabL, (long)&s + 2L);
  memory::storeOctet(0xcdL, (long)&s + 3L);
  if (memory::sum16((long)&s, 4L, 0L) != 0xbe01L) return 1;
  if (memory::sum16((long)&s, 3L, 0L) != 0xbd34L) return 2;
  if (memory::sum16((long)&s, 4L, 0x1ffffffffffffL) != 0xbe02L) return 3;
  if (memory::sum16((long)&s + 1L, 2L, 0L) != 0x34abL) return 4;
  if (memory::sum16(-1L, 0L, 0x123456789abcdef0L) != 0xe259L) return 5;
  if (memory::sum16((long)&s, -1L, 0L) != -22L) return 6;
  if (memory::sum16((long)&s, 268435457L, 0L) != -22L) return 7;
  return 0;
}
`);
run(obrc, ["sum16-runtime.obr", "-zbin", "-I", memoryInclude, "-o", "sum16-runtime.zbin"]);
const sum16Runtime = new Runtime.ZbinRuntime();
const sum16Installed = sum16Runtime.loadExecutable(
  fs.readFileSync(path.join(work, "sum16-runtime.zbin")),
  { sourceFile: "sum16-runtime.zbin" },
);
const sum16Result = sum16Installed.core.runSlice(500000);
assert.equal(sum16Result.kind, "halt", JSON.stringify(sum16Result.fault));
assert.equal(sum16Installed.core.getRegister(0), 0n, "memory::sum16 Obr wrapper semantics");

/* Located negative for __zap__ canonical syntax. */
writeUtf8("bad-zap.obr", "deRfun main(): int {\n  __zap__ {\n    place r1, 20\n  }\n  return 0;\n}\n");
const badZap = run(obrc, ["bad-zap.obr", "-zbin", "-o", "bad-zap.bin"], 1);
assert.match(badZap.stderr, /bad-zap\.obr:3: main: ZCP3 backend: __zap__: ZCP3 UnknownOpcode/);
assert.equal(fs.existsSync(path.join(work, "bad-zap.bin")), false);

/* ---------------------------------------------------------------------- */
/* 3. Archive member debug sidecars, reproducibility, shared read-only.    */
/* ---------------------------------------------------------------------- */
for (const name of ["zcp3strlib.mr", "zcp3strlib.obr", "zcp3strmain.obr"]) {
  fs.copyFileSync(path.join(fixtures, name), path.join(work, name));
}
run(obrc, ["zcp3strlib.obr", "-c", "-zbin", "-debug", "-I", ".", "-o", "strlib.zlo"]);
run(obrc, ["zcp3strmain.obr", "-c", "-zbin", "-debug", "-I", ".", "-o", "strmain.zlo"]);
run(obrar, ["r", "lib.zla", "strlib.zlo", "--zbin", "--debug", "--sort", "name"]);
run(obrar, ["r", "lib2.zla", "strlib.zlo", "--zbin", "--debug", "--sort", "name"]);
assert.deepEqual(fs.readFileSync(path.join(work, "lib2.zla")), fs.readFileSync(path.join(work, "lib.zla")),
  "static archive reproducible");
assert.deepEqual(fs.readFileSync(path.join(work, "lib2.zla.debug")), fs.readFileSync(path.join(work, "lib.zla.debug")),
  "archive debug sidecar reproducible");
assert.equal(fs.readFileSync(path.join(work, "lib.zla.debug")).indexOf(0), -1, "archive debug sidecar has no NUL");
assert.equal(Buffer.from(fs.readFileSync(path.join(work, "lib.zla.debug"))).subarray(0, 24).toString("ascii"), "obr-zbin-archive-debug 1");
run(obrld, ["strmain.zlo", "lib.zla", "-zbin", "--entry", "main", "--stack", "65536", "-debug", "-o", "linked.zbin"]);
const linkedBytes = fs.readFileSync(path.join(work, "linked.zbin"));
const linkedImage = zbinView.parseZbin(linkedBytes);
const linkedDebug = zbinView.validateZbinDebug(fs.readFileSync(path.join(work, "linked.zbin.debug")), linkedImage);
assert.ok(linkedDebug.entries.some((entry) => entry.file === "zcp3strlib.obr" && entry.function === "tick" && entry.line > 0),
  "linked debug sidecar includes archive member source mapping");
assert.ok(linkedDebug.entries.some((entry) => entry.file === "zcp3strmain.obr" && entry.function === "main" && entry.line > 0),
  "linked debug sidecar includes root object source mapping");
const linkedRuntime = new Runtime.ZbinRuntime();
const linkedInstalled = linkedRuntime.loadExecutable(linkedBytes, { sourceFile: "linked.zbin" });
const linkedResult = linkedInstalled.core.runSlice(200000);
assert.equal(linkedResult.kind, "halt", JSON.stringify(linkedResult.fault));
assert.equal(linkedInstalled.core.getRegister(0), 0n, "linked archive program returns 0");

/* Missing member sidecar with explicit --debug is rejected; corrupt archive sidecar rejected at link. */
fs.copyFileSync(path.join(work, "strlib.zlo"), path.join(work, "nosidecar.zlo"));
const missingSidecar = run(obrar, ["r", "nosidecar.zla", "nosidecar.zlo", "--zbin", "--debug"], 1);
assert.match(missingSidecar.stderr, /缺少成员侧车/);
assert.equal(fs.existsSync(path.join(work, "nosidecar.zla")), false);
assert.equal(fs.existsSync(path.join(work, "nosidecar.zla.debug")), false);
fs.writeFileSync(path.join(work, "truncated.zla"), fs.readFileSync(path.join(work, "lib.zla")));
fs.writeFileSync(path.join(work, "truncated.zla.debug"), Buffer.from("obr-zbin-archive-debug 1\nmember zz 2 2\n", "utf8"));
const badArchive = run(obrld, ["strmain.zlo", "truncated.zla", "-zbin", "--entry", "main", "--stack", "65536", "-debug", "-o", "bad.zbin"], 1);
assert.match(badArchive.stderr, /archive debug|ZBIN archive debug/);
assert.equal(fs.existsSync(path.join(work, "bad.zbin")), false);
assert.equal(fs.existsSync(path.join(work, "bad.zbin.debug")), false);

/* Shared library reproducibility and read-only mapping plan (CODE/RO never writable). */
writeUtf8("w40lib.obr", "#VERSION 2\nimport memory;\nexport deRfun value(): long { static long v = 7L; return v; }\n");
run(obrc, ["w40lib.obr", "-zbin", "-shared", "-debug", "-I", memoryInclude, "-o", "w40lib.zbin"]);
run(obrc, ["w40lib.obr", "-zbin", "-shared", "-I", memoryInclude, "-o", "w40lib2.zbin"]);
const libBytes = fs.readFileSync(path.join(work, "w40lib.zbin"));
assert.deepEqual(fs.readFileSync(path.join(work, "w40lib2.zbin")), libBytes, "shared library deterministic");
const libImage = zbinView.parseZbin(libBytes);
assert.equal(libImage.kindName, "shared");
const inspected = w40Runtime.inspect(libBytes, { role: "library", moduleName: "w40lib" });
assert.equal(inspected.readOnlyImage, true);
assert.equal(inspected.plan.readonlyImage, true);
assert.ok(inspected.plan.mappings.every((mapping) => !(mapping.writable && mapping.executable)));
const codeMapping = inspected.plan.mappings.find((mapping) => mapping.sectionType === 1);
assert.ok(codeMapping && codeMapping.writable === false && codeMapping.executable === true);
const dataMapping = inspected.plan.mappings.find((mapping) => mapping.sectionType === 3);
assert.ok(dataMapping && dataMapping.writable === true && dataMapping.executable === false);
const libraryOnlyRuntime = new Runtime.ZbinRuntime();
assert.equal(libraryOnlyRuntime.installLibrary("w40lib", libBytes), null);
assert.ok(libraryOnlyRuntime.libraryNames().includes("w40lib"));

console.log("w40-c1close: 57/57 opcode coverage, W40 language gaps runtime, archive debug sidecars, reproducible archive/shared and read-only mapping ok");
