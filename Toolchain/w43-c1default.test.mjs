/**
 * W43 C1 default-cutover compiler blockers (ZCP3/ZBIN).
 *
 * Covers the W40 audit blockers implemented in `obrc -zbin`:
 * - custom intrinsic-service envelope over the registered `svc` instruction
 *   for OS/query/GPU/port/font/UI lowering, including gpu doubles, UI clear/
 *   clip/unclip/present, font faces, port/board operations and UI query/rect;
 * - `obr::text::from` runtime helper and invalid scalar halt;
 * - `main(array[string])` entry prologue with mapped kernel argument block and
 *   strict UTF-8 decoding;
 * - const struct/class lowering and `for-in` over Iterable/string/array/list
 *   (including list length mutation rules) executed on ZbinRuntime/Zcp3Core;
 * - unique local symbol naming across same-signature modules;
 * - `-zbin -pie/-flat/-slot` layout-compatible flags, `#DYN` module
 *   imports and `obrld -zbin --dynamic/--dynamic-module` preflight with no
 *   output on failure, while strong module-0 imports still fail.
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
const obrld = path.join(repo, "Compiler/ObrCompiler", `obrld${suffix}`);
for (const [label, tool] of [["obrc", obrc], ["obrld", obrld]]) {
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
      sourcefile: "w43-c1default-entry.ts",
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
const libInclude = process.env.OBRC ? path.join(path.dirname(obrc), "lib") : path.join(repo, "Compiler/ObrCompiler/lib");
const memoryInclude = path.join(repo, "ZerOS-PRO/Hardware/Memory");
const boardInclude = path.join(repo, "ZerOS-PRO/Hardware/Motherboard");
const nicInclude = path.join(repo, "Driver/Nic");
fs.mkdirSync(path.join(repo, "dev", "tmp"), { recursive: true });
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "w43-c1default-"));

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
function doubleBits(value) {
  const buffer = new ArrayBuffer(8);
  new DataView(buffer).setFloat64(0, value, true);
  return new DataView(buffer).getBigUint64(0, true);
}
function executeZbin(bytes, { platform, extraMappings } = {}) {
  const runtime = new Runtime.ZbinRuntime({
    ...(platform ? { platform } : {}),
    ...(extraMappings ? { extraMappings } : {}),
  });
  const installed = runtime.loadExecutable(bytes, { sourceFile: "w43.zbin" });
  const result = installed.core.runSlice(3000000);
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
  for (const name of ["zcp3-w43-platform.obr", "zcp3-w43-main-args.obr", "zcp3-w43-lang.obr", "zcp3main.obr", "zcp3lib.mr"]) {
    fs.copyFileSync(path.join(fixtures, name), path.join(work, name));
  }

  /* ---------------------------------------------------------------------- */
  /* 1. Platform intrinsic lowering, envelope ABI and runtime results.      */
  /* ---------------------------------------------------------------------- */
  run(obrc, ["zcp3-w43-platform.obr", "-zbin", "-debug", "-I", libInclude, "-I", memoryInclude, "-I", boardInclude, "-o", "platform.zbin"]);
  run(obrc, ["zcp3-w43-platform.obr", "-zbin", "-debug", "-I", libInclude, "-I", memoryInclude, "-I", boardInclude, "-o", "platform2.zbin"]);
  assert.deepEqual(readBytes("platform2.zbin"), readBytes("platform.zbin"), "W43 platform image is deterministic");
  assert.deepEqual(readBytes("platform2.zbin.debug"), readBytes("platform.zbin.debug"), "W43 platform sidecar is deterministic");
  const platformBytes = readBytes("platform.zbin");
  const platformImage = zbinView.parseZbin(platformBytes);
  assert.equal(platformImage.kindName, "executable");
  const disasmPlatform = zbinView.formatZbinText(platformBytes, readBytes("platform.zbin.debug"));
  assert.match(disasmPlatform, /:\s*svc r0/, "platform intrinsics lower to registered svc");
  const platformCalls = [];
  const platformHook = {
    svc(envelope, address, core) {
      const parsed = parseEnvelope(envelope, address, core);
      platformCalls.push(parsed);
      if (parsed.group === 2n && parsed.operation === 1n) {
        return parsed.args[0] === 3n ? 640n : 7n;
      }
      if (parsed.group === 3n && parsed.operation === 1n) return 42n;
      if (parsed.group === 5n && parsed.operation === 1n) return 55n;
      if (parsed.group === 4n && parsed.operation === 1n) return 77n;
      if (parsed.group === 4n && parsed.operation === 2n) return 88n;
      if (parsed.group === 4n && parsed.operation === 3n) return 123n;
      if (parsed.group === 4n && parsed.operation === 4n) return 21n;
      if (parsed.group === 4n && parsed.operation === 5n) return 23n;
      if (parsed.group === 4n && parsed.operation === 6n) return 22n;
      return 0n;
    },
  };
  const platformRun = executeZbin(platformBytes, { platform: platformHook });
  assertHaltZero(platformRun, "platform fixture");
  assert.deepEqual(
    platformCalls.map((call) => [call.group, call.operation, call.args]),
    [
      [2n, 1n, [1n, 8n, 0n]],
      [3n, 1n, [46n, doubleBits(1.5), doubleBits(2.5), doubleBits(3.5), doubleBits(4.5)]],
      [6n, 1n, [0x112233n, 0x80n]],
      [6n, 2n, [1n, 2n, 3n, 4n]],
      [6n, 3n, []],
      [6n, 4n, []],
      [5n, 1n, [11n, 22n, 33n]],
      [5n, 2n, [1n, 2n, 3n]],
      [5n, 3n, [4n, 5n]],
      [4n, 1n, [2n]],
      [4n, 2n, [2n, 3n]],
      [4n, 3n, [1n, 0n, 99n]],
      [4n, 4n, [2n, 1000n, 20n]],
      [4n, 6n, [2n, 1n, 2n, 1000n, 20n]],
      [4n, 5n, [2n, 1000n, 20n, 2000n, 30n]],
      [1n, 8n, []],
      [1n, 33n, [16n]],
      [2n, 1n, [3n, 0n, 0n]],
      [3n, 1n, [6n, doubleBits(17 / 255), doubleBits(0x22 / 255), doubleBits(0x33 / 255), doubleBits(255 / 255)]],
      [3n, 1n, [33n, doubleBits(1), doubleBits(2), doubleBits(3), doubleBits(4)]],
    ],
    "platform service call sequence/arguments",
  );

  writeUtf8(
    "bad-text-from.obr",
    "#VERSION 2\nimport obr.text.text;\ndeRfun main(): int {\n  array[long] a = new array[long](1);\n  a[0] = 1114112L;\n  string s = obr::text::from(a, 1L);\n  return 0;\n}\n",
  );
  run(obrc, ["bad-text-from.obr", "-zbin", "-I", libInclude, "-I", memoryInclude, "-I", boardInclude, "-o", "bad-text-from.zbin"]);
  const badTextFrom = executeZbin(readBytes("bad-text-from.zbin"));
  assert.equal(badTextFrom.result.kind, "halt");
  assert.equal(badTextFrom.installed.core.getRegister(0), (1n << 64n) - 1n, "invalid text::from scalar halts r0=-1");

  /* ---------------------------------------------------------------------- */
  /* 2. main(array[string]) prologue with mapped kernel args and UTF-8.     */
  /* ---------------------------------------------------------------------- */
  run(obrc, ["zcp3-w43-main-args.obr", "-zbin", "-debug", "-o", "main-args.zbin"]);
  run(obrc, ["zcp3-w43-main-args.obr", "-zbin", "-pie", "-debug", "-o", "main-args-pie.zbin"]);
  const mainArgsBytes = readBytes("main-args.zbin");
  const mainArgsImage = zbinView.parseZbin(mainArgsBytes);
  assert.equal(mainArgsImage.kindName, "executable");
  const mainArgsDisasm = zbinView.formatZbinText(mainArgsBytes, readBytes("main-args.zbin.debug"));
  assert.match(mainArgsDisasm, /:\s*svc r0/, "main-args prologue uses svc query/core services");

  const home = 0x1000000n;
  const blockStart = home + 524288n;
  function makeArgBlock(argv) {
    const block = new Uint8Array(16384);
    const view = new DataView(block.buffer);
    view.setBigUint64(0, BigInt(argv.length), true);
    let textOffset = 0;
    for (let index = 0; index < argv.length; index += 1) {
      const bytes = Buffer.from(argv[index], "utf8");
      if (index < 128) view.setBigUint64(32 + index * 8, BigInt(bytes.length), true);
      if (textOffset + bytes.length <= 8192) block.set(bytes, 2080 + textOffset);
      textOffset += bytes.length;
    }
    return block;
  }
  const mainArgsCalls = [];
  const mainArgsPlatform = {
    svc(envelope, address, core) {
      const parsed = parseEnvelope(envelope, address, core);
      mainArgsCalls.push(parsed);
      if (parsed.group === 1n && parsed.operation === 36n) return 0n;
      if (parsed.group === 2n && parsed.operation === 1n) return home;
      return 0n;
    },
  };
  const argBlock = makeArgBlock(["prog", "\u4e2d"]);
  const mainRun = executeZbin(mainArgsBytes, {
    platform: mainArgsPlatform,
    extraMappings: [{ kind: "ram", start: blockStart, memory: argBlock, readable: true, writable: true, executable: false, label: "w43:args" }],
  });
  assertHaltZero(mainRun, "main(array[string]) fixture");
  assert.deepEqual(
    mainArgsCalls.map((call) => [call.group, call.operation, call.args]),
    [
      [1n, 36n, []],
      [2n, 1n, [1n, 8n, 0n]],
    ],
    "main prologue core() + query(1,8,core)",
  );
  const pieRun = executeZbin(readBytes("main-args-pie.zbin"), {
    platform: mainArgsPlatform,
    extraMappings: [{ kind: "ram", start: blockStart, memory: argBlock, readable: true, writable: true, executable: false, label: "w43:args" }],
  });
  assertHaltZero(pieRun, "main(array[string]) -pie fixture");
  const tooMany = makeArgBlock(Array.from({ length: 129 }, (_, index) => `a${index}`));
  const badArgRun = executeZbin(mainArgsBytes, {
    platform: mainArgsPlatform,
    extraMappings: [{ kind: "ram", start: blockStart, memory: tooMany, readable: true, writable: true, executable: false, label: "w43:args" }],
  });
  assert.equal(badArgRun.result.kind, "halt");
  assert.equal(badArgRun.installed.core.getRegister(0), (1n << 64n) - 1n, "argc > 128 must halt r0=-1");

  /* ---------------------------------------------------------------------- */
  /* 3. const struct/class, Iterable/list/array for-in, language examples.  */
  /* ---------------------------------------------------------------------- */
  run(obrc, ["zcp3-w43-lang.obr", "-zbin", "-debug", "-o", "lang.zbin"]);
  run(obrc, ["zcp3-w43-lang.obr", "-zbin", "-debug", "-o", "lang2.zbin"]);
  assert.deepEqual(readBytes("lang2.zbin"), readBytes("lang.zbin"), "W43 language fixture is deterministic");
  assertHaltZero(executeZbin(readBytes("lang.zbin")), "W43 language fixture");
  for (const example of [
    "const-struct.obr",
    "const-class.obr",
    "const-class-interface.obr",
    "for-in-mutation.obr",
    "iterable.obr",
  ]) {
    const out = `example-${example.replace(/\.obr$/, ".zbin")}`;
    run(obrc, [path.join(examples, example), "-I", libInclude, "-I", memoryInclude, "-I", boardInclude, "-zbin", "-o", out]);
    assertHaltZero(executeZbin(readBytes(out)), example);
  }

  /* ---------------------------------------------------------------------- */
  /* 4. Unique local symbols for same-signature modules + array/string for-in */
  /* ---------------------------------------------------------------------- */
  writeUtf8("dup-a.obr", "deRfun helper(long x): long { return x + 1L; }\ndeRfun main(): int { return helper(1L) == 2L ? 0 : 1; }\n");
  writeUtf8("dup-b.obr", "deRfun helper(long x): long { return x + 2L; }\n");
  run(obrc, ["dup-a.obr", "dup-b.obr", "-zbin", "--no-zcp3-opt", "-o", "dup.zbin"]);
  const dupImage = zbinView.parseZbin(readBytes("dup.zbin"));
  const helperSymbols = dupImage.symbols.filter((symbol) => symbol.name.startsWith("helper")).map((symbol) => symbol.name);
  assert.ok(helperSymbols.length >= 2 && new Set(helperSymbols).size === helperSymbols.length, `same-signature helpers need unique symbols: ${helperSymbols.join(",")}`);
  assertHaltZero(executeZbin(readBytes("dup.zbin")), "duplicate local helper naming");

  /* ---------------------------------------------------------------------- */
  /* 5. -pie/-flat/-slot are layout-compatible flags; #DYN imports and link preflight. */
  /* ---------------------------------------------------------------------- */
  run(obrc, ["zcp3-w43-lang.obr", "-zbin", "-pie", "-o", "lang-pie.zbin"]);
  assert.equal(zbinView.parseZbin(readBytes("lang-pie.zbin")).kindName, "executable");
  run(obrc, ["zcp3-w43-lang.obr", "-zbin", "-flat", "-o", "lang-flat.zbin"]);
  assert.equal(zbinView.parseZbin(readBytes("lang-flat.zbin")).kindName, "executable");
  assert.deepEqual(readBytes("lang-flat.zbin"), readBytes("lang.zbin"), "ZBIN -flat compatibility leaves layout unchanged");
  run(obrc, ["zcp3-w43-lang.obr", "-zbin", "-slot", "1", "-o", "lang-slot1.zbin"]);
  assert.equal(zbinView.parseZbin(readBytes("lang-slot1.zbin")).kindName, "executable");
  assert.deepEqual(readBytes("lang-slot1.zbin"), readBytes("lang.zbin"), "ZBIN nonzero -slot compatibility leaves layout unchanged");
  const slotFail = run(obrc, ["zcp3-w43-lang.obr", "-zbin", "-slot", "16", "-o", "slot-fail.zbin"], 1);
  assert.match(slotFail.stderr, /-slot/);
  assert.equal(fs.existsSync(path.join(work, "slot-fail.zbin")), false);

  const nicSource = path.join(repo, "ZerOS-PRO/Resource/App/nic/nic.obr");
  const nicIncludes = ["-I", libInclude, "-I", memoryInclude, "-I", boardInclude, "-I", nicInclude, "-I", path.join(repo, "ZerOS-PRO/Resource/User")];
  run(obrc, [nicSource, ...nicIncludes, "-zbin", "-o", "nic-direct.zbin"]);
  const nicImage = zbinView.parseZbin(readBytes("nic-direct.zbin"));
  assert.ok(
    nicImage.symbols.some((symbol) => symbol.bindingName === "import" && symbol.moduleName === "nic"),
    "direct #DYN executable emits module-scoped nic import",
  );
  run(obrc, [nicSource, ...nicIncludes, "-c", "-zbin", "-o", "nic.zlo"]);
  run(obrld, ["nic.zlo", "-zbin", "--entry", "main", "--stack", "65536", "--dynamic", "-o", "nic-dynamic.zbin"]);
  const nicDynamicImage = zbinView.parseZbin(readBytes("nic-dynamic.zbin"));
  assert.ok(
    nicDynamicImage.symbols.some((symbol) => symbol.bindingName === "import" && symbol.moduleName === "nic"),
    "--dynamic link keeps module-scoped import",
  );
  run(obrld, [
    "nic.zlo", "-zbin", "--entry", "main", "--stack", "65536",
    "--dynamic-module", "nic", "--dynamic-module", "obr.sys.print", "--dynamic-module", "obr.proc.proc",
    "-o", "nic-dynamic-mod.zbin",
  ]);
  const badLink = run(obrld, ["nic.zlo", "-zbin", "--entry", "main", "--stack", "65536", "--dynamic-module", "other", "-o", "nic-bad.zbin"], 1);
  assert.match(badLink.stderr, /unresolved dynamic import/);
  assert.match(badLink.stderr, /obr\.sys\.print|nic/);
  assert.equal(fs.existsSync(path.join(work, "nic-bad.zbin")), false, "failed dynamic preflight writes no output");

  run(obrc, ["zcp3main.obr", "-c", "-zbin", "-I", ".", "-o", "strong-main.zlo"]);
  const strongFail = run(obrld, ["strong-main.zlo", "-zbin", "--entry", "main", "--stack", "65536", "--dynamic", "-o", "strong-fail.zbin"], 1);
  assert.match(strongFail.stderr, /triple/);
  assert.equal(fs.existsSync(path.join(work, "strong-fail.zbin")), false, "unresolved strong module-0 import still fails");

  console.log(
    "w43-c1default: intrinsic svc envelope (OS/query/GPU/port/font/UI), main(array[string]), " +
    "const struct/class, Iterable/list/for-in, unique symbols, -pie/#DYN flags + link preflight ok",
  );
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
