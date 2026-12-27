/**
 * W44 C1 raw-wrapper migration and remaining compiler gaps (ZCP3/ZBIN).
 *
 * Covers:
 * - migrated query/xchg/port::state/port::char wrappers compiled to ZBIN,
 *   decoded/disassembled, and executed on ZbinRuntime with platform.svc hooks;
 * - floating % lowering through only registered ZCP3 float instructions;
 * - fn(...) local declaration parsing (fn-cast example) and more.obr compile;
 * - legacy raw multi-field __zap__ blocks still rejected with located ZCP3
 *   errors (no legacy native-specific opcode table in ZCP3).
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
const obrc = path.join(repo, "Compiler/ObrCompiler", `obrc${suffix}`);
const zbinTool = path.join(repo, "Compiler/ObrCompiler", `zbin-tool${suffix}`);
for (const [label, tool] of [["obrc", obrc], ["zbin-tool", zbinTool]]) {
  assert.ok(fs.existsSync(tool), `${label} is missing at ${tool}; build ObrCompiler first`);
}
const require = createRequire(import.meta.url);
const zbinView = require(path.resolve(repo, "Compiler/ObrLanguageTools/codecs/zbinView.js"));

async function loadRuntime() {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import { ZerOS as RuntimeRoot } from "./Native/ZbinRuntime";
        export const Runtime = RuntimeRoot.Hardware.Cpu;
      `,
      resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
      sourcefile: "w44-c1raw-entry.ts",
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
const fixtures = path.join(repo, "Compiler/ObrCompiler/tests");
const examples = path.join(repo, "Compiler/ObrCompiler/examples");
const libInclude = path.join(repo, "Compiler/ObrCompiler/lib");
const memoryInclude = path.join(repo, "ZerOS-PRO/Hardware/Memory");
const boardInclude = path.join(repo, "ZerOS-PRO/Hardware/Motherboard");
fs.mkdirSync(path.join(repo, "dev", "tmp"), { recursive: true });
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "w44-c1raw-"));

function run(tool, args, expectedStatus = 0) {
  const result = spawnSync(tool, args, {
    cwd: work,
    encoding: "utf8",
    windowsHide: true,
    timeout: 120000,
  });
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
function writeUtf8(name, text) {
  fs.writeFileSync(path.join(work, name), Buffer.from(text, "utf8"));
}
function readU64(bytes, offset) {
  let value = 0n;
  for (let index = 7; index >= 0; index -= 1) value = (value << 8n) | BigInt(bytes[offset + index] ?? 0);
  return value;
}
function executeZbin(bytes, { platform, sourceFile = "w44.zbin" } = {}) {
  const runtime = new Runtime.ZbinRuntime({ ...(platform ? { platform } : {}) });
  const installed = runtime.loadExecutable(bytes, { sourceFile });
  const result = installed.core.runSlice(5000000);
  return { runtime, installed, result };
}
function assertHaltZero(runResult, label) {
  const kind = runResult.result.kind;
  const r0 = runResult.installed.core.getRegister(0).toString();
  const detail = runResult.result.fault?.message ?? "";
  assert.equal(kind, "halt", `${label}: kind=${kind} r0=${r0} fault=${detail}`);
  assert.equal(r0, "0", `${label}: r0 must be 0 (kind=${kind} fault=${detail})`);
}
function parseEnvelope(envelope, address, core) {
  const words = Array.from({ length: 12 }, (_, index) => readU64(envelope, index * 8));
  assert.equal(address % 8n, 0n, "svc envelope must be 8-byte aligned");
  assert.equal(words[0], 0x4f4252n, "intrinsic envelope magic OBR");
  assert.equal(words[1], 1n, "intrinsic envelope version");
  assert.equal(words[2], 0n, "intrinsic envelope reserved word 2");
  assert.equal(words[5], 0n, "intrinsic envelope reserved word 5");
  for (let index = 8; index < 12; index += 1) {
    assert.equal(words[index], 0n, `intrinsic envelope reserved word ${index}`);
  }
  const argc = Number(words[7]);
  const argBytes = argc === 0 ? new Uint8Array() : core.memory.snapshotRam(words[6], argc * 8);
  const args = Array.from({ length: argc }, (_, index) => readU64(argBytes, index * 8));
  return { words, group: words[3], operation: words[4], argPtr: words[6], argc, args };
}

try {
  for (const name of ["zcp3-w44-platform.obr", "zcp3-w44-fmod.obr"]) {
    fs.copyFileSync(path.join(fixtures, name), path.join(work, name));
  }

  /* ---------------------------------------------------------------------- */
  /* 1. Migrated query/xchg/port wrappers: compile, decode, disasm, execute. */
  /* ---------------------------------------------------------------------- */
  const platformArgs = ["zcp3-w44-platform.obr", "-zbin", "-debug", "-I", libInclude, "-I", memoryInclude, "-I", boardInclude];
  run(obrc, [...platformArgs, "-o", "platform.zbin"]);
  run(obrc, [...platformArgs, "-o", "platform2.zbin"]);
  assert.deepEqual(readBytes("platform2.zbin"), readBytes("platform.zbin"), "W44 platform image is deterministic");
  assert.deepEqual(readBytes("platform2.zbin.debug"), readBytes("platform.zbin.debug"), "W44 platform sidecar is deterministic");
  const platformBytes = readBytes("platform.zbin");
  const platformImage = zbinView.parseZbin(platformBytes);
  assert.equal(platformImage.kindName, "executable");
  const platformSymbols = new Set(platformImage.symbols.map((symbol) => symbol.name));
  for (const name of ["panelQuery", "beatInto", "hzInto", "entropyInto", "keyPut", "portStateInto", "portCharInto"]) {
    assert.ok(platformSymbols.has(name), `platform fixture symbol ${name} present`);
  }
  const disasmPlatform = zbinView.formatZbinText(platformBytes, readBytes("platform.zbin.debug"));
  assert.match(disasmPlatform, /:\s*svc r0/, "migrated wrappers lower to registered svc");
  const cliDisasm = run(zbinTool, ["debug", "platform.zbin", "--text"]);
  assert.match(cliDisasm.stdout, /\bsvc\b/, "zbin-tool disassembles svc envelope call");
  assert.equal(cliDisasm.stdout.includes("fmod"), false, "ZCP3 disasm has no unregistered fmod opcode");

  const platformCalls = [];
  const platformHook = {
    svc(envelope, address, core) {
      const parsed = parseEnvelope(envelope, address, core);
      platformCalls.push(parsed);
      if (parsed.group === 2n && parsed.operation === 1n) {
        return parsed.args[0] * 1000n + parsed.args[1] * 10n + parsed.args[2];
      }
      if (parsed.group === 4n && parsed.operation === 3n) return parsed.args[2] + 7n;
      if (parsed.group === 4n && parsed.operation === 1n) return parsed.args[0] * 3n + 1n;
      if (parsed.group === 4n && parsed.operation === 2n) return parsed.args[0] * 100n + parsed.args[1];
      return 0n;
    },
  };
  const platformRun = executeZbin(platformBytes, { platform: platformHook });
  assertHaltZero(platformRun, "migrated platform wrappers");
  assert.deepEqual(
    platformCalls.map((call) => [call.group, call.operation, call.args]),
    [
      [2n, 1n, [4n, 0n, 0n]],
      [2n, 1n, [4n, 1n, 0n]],
      [2n, 1n, [4n, 3n, 0n]],
      [2n, 1n, [4n, 2n, 0n]],
      [2n, 1n, [1n, 20n, 0n]],
      [4n, 3n, [0n, 1n, 9n]],
      [4n, 3n, [0n, 1n, 0n]],
      [4n, 1n, [2n]],
      [4n, 2n, [2n, 3n]],
    ],
    "migrated query/xchg/port wrapper service call sequence",
  );

  /* ---------------------------------------------------------------------- */
  /* 2. Floating % lowering uses only registered ZCP3 float instructions.    */
  /* ---------------------------------------------------------------------- */
  run(obrc, ["zcp3-w44-fmod.obr", "-zbin", "-debug", "-o", "fmod.zbin"]);
  run(obrc, ["zcp3-w44-fmod.obr", "-zbin", "-debug", "-o", "fmod2.zbin"]);
  assert.deepEqual(readBytes("fmod2.zbin"), readBytes("fmod.zbin"), "W44 fmod image is deterministic");
  assert.deepEqual(readBytes("fmod2.zbin.debug"), readBytes("fmod.zbin.debug"), "W44 fmod sidecar is deterministic");
  const fmodBytes = readBytes("fmod.zbin");
  assert.equal(zbinView.parseZbin(fmodBytes).kindName, "executable");
  const disasmFmod = zbinView.formatZbinText(fmodBytes, readBytes("fmod.zbin.debug"));
  assert.equal(/:\s*fmod\b/.test(disasmFmod), false, "fmod lowering does not emit unregistered fmod instruction");
  assert.match(disasmFmod, /\bfmul\b/, "fmod helper uses registered fmul");
  const fmodCliDisasm = run(zbinTool, ["debug", "fmod.zbin", "--text"]);
  assert.match(fmodCliDisasm.stdout, /\bfsub\b/, "zbin-tool disassembles fmod helper sub");
  assertHaltZero(executeZbin(fmodBytes, { sourceFile: "fmod.zbin" }), "floating % fixture");

  /* ---------------------------------------------------------------------- */
  /* 3. Parser gap (fn-cast) and more.obr compile; legacy still compiles.    */
  /* ---------------------------------------------------------------------- */
  const fnCast = path.join(examples, "fn-cast.obr");
  run(obrc, [fnCast, "-zbin", "-debug", "-o", "fn-cast.zbin"]);
  assert.equal(zbinView.parseZbin(readBytes("fn-cast.zbin")).kindName, "executable");
  assertHaltZero(executeZbin(readBytes("fn-cast.zbin"), { sourceFile: "fn-cast.zbin" }), "fn-cast fixture");
  run(obrc, [fnCast, "--legacy", "-o", "fn-cast.legacy"]);
  const more = path.join(examples, "more.obr");
  run(obrc, [more, "-zbin", "-o", "more.zbin"]);
  assert.equal(zbinView.parseZbin(readBytes("more.zbin")).kindName, "executable");
  const moreRuntime = executeZbin(readBytes("more.zbin"), { sourceFile: "more.zbin" });
  assert.equal(moreRuntime.result.kind, "halt", "more.obr runs on ZbinRuntime");
  assert.equal(moreRuntime.installed.core.getRegister(0), 7n, "more.obr returns pack(3,1,1,2) == 7");

  /* ---------------------------------------------------------------------- */
  /* 4. Legacy raw multi-field __zap__ still gets a located ZCP3 error.      */
  /* ---------------------------------------------------------------------- */
  writeUtf8(
    "neg-raw-zap.obr",
    "#VERSION 2\nimport board;\ndeRfun legacyWrapper(long field, long* slot): void {\n  __zap__ {\n    or r6, r2, r2\n    or r2, r1, r1\n    place r1, 4\n    place r3, 0\n    query r0, r1, r2, r3\n    sti.64 r0, r6\n  }\n}\ndeRfun main(): int {\n  long slot = 0L;\n  legacyWrapper(0L, &slot);\n  return 0;\n}\n",
  );
  const badRawZap = run(obrc, ["neg-raw-zap.obr", "-zbin", "-I", libInclude, "-I", memoryInclude, "-I", boardInclude, "-o", "neg-raw-zap.zbin"], 1);
  assert.match(badRawZap.stderr, /neg-raw-zap\.obr:\d+: legacyWrapper: ZCP3 backend: __zap__: ZCP3 (InvalidAsmSyntax|UnknownOpcode)/);
  assert.equal(fs.existsSync(path.join(work, "neg-raw-zap.zbin")), false, "failed raw __zap__ child writes no output");
  writeUtf8(
    "pos-canonical-zap.obr",
    "#VERSION 2\ndeRfun main(): int {\n  __zap__ {\n    nop\n  }\n  return 0;\n}\n",
  );
  run(obrc, ["pos-canonical-zap.obr", "-zbin", "-o", "pos-canonical-zap.zbin"]);
  assertHaltZero(executeZbin(readBytes("pos-canonical-zap.zbin"), { sourceFile: "pos-canonical-zap.zbin" }), "canonical ZCP3 __zap__ still accepted");

  console.log(
    "w44-c1raw: migrated query/xchg/port wrappers via svc envelope, floating % registered-op lowering, " +
      "fn-cast parser fix, located legacy raw __zap__ rejection ok",
  );
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
