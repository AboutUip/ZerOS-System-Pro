/**
 * Kernel dynamic-library recursive dependency + atomic preflight regression.
 *
 * Compiles real legacy ZPB1 v3 shared libraries and executables with obrc:
 *   - main -> top -> {mid -> leaf, leaf} deep/diamond chain;
 *   - single zero-import library;
 *   - missing transitive dependency, missing exported symbol, dependency cycle,
 *     malformed library and partial multi-module failure;
 * and runs them in the real guest kernel/shell when the preserved headless
 * runtime is available. Every failing launch is followed by another command to
 * prove the loader rejected it before polluting the target core/shell state.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import WebSocket from "ws";
import { firmwareTargets, kernelTarget, kernelZbinArgs } from "./Build/Plan.mjs";

class LargeFrameWebSocket extends WebSocket {
  constructor(url) {
    super(url, { maxPayload: 536870912 + 1024, perMessageDeflate: false });
  }
}

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const suffix = process.platform === "win32" ? ".exe" : "";
const obrc = path.join(repo, "Compiler/ObrCompiler", `obrc${suffix}`);
const lib = path.join(repo, "Compiler/ObrCompiler/lib");
const memory = path.join(repo, "ZerOS-PRO/Hardware/Memory");
const motherboard = path.join(repo, "ZerOS-PRO/Hardware/Motherboard");
const productRoot = path.join(repo, "ZerOS-PRO/Hardware/Nas/Root");
const preservedWork = path.join(
  repo,
  "dev/Debug/ZAP-Rewrite/20261226-w60-final-closeout/scaling/nonblocking/work",
);
const srcBuild = process.env.ZEROS_DYNBIND_HEADLESS
  ? path.resolve(repo, process.env.ZEROS_DYNBIND_HEADLESS)
  : path.join(preservedWork, "headless");
const nasPort = 20000 + ((process.pid * 53) % 15000);
const keepWork = process.env.ZEROS_DYNBIND_KEEP === "1";
fs.mkdirSync(path.join(repo, "dev", "tmp"), { recursive: true });
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "dynbind-deps-"));
const rootDir = path.join(work, "Root");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, label, timeout = 120000, interval = 300) {
  const started = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error(`timeout waiting ${label}`);
    await sleep(interval);
  }
}
function runTool(tool, args, cwd = work, timeout = 300000) {
  const result = spawnSync(tool, args, { cwd, encoding: "utf8", windowsHide: true, timeout });
  assert.equal(
    result.status,
    0,
    `${path.basename(tool)} ${args.join(" ")} failed:\n${result.stdout}\n${result.stderr}`,
  );
  return result;
}

function parseZpb1(bytes) {
  assert.equal(bytes.subarray(0, 4).toString("ascii"), "ZPB1");
  assert.equal(bytes.readUInt16LE(4), 3, "ZPB1 v3");
  const span = bytes.readUInt32LE(12);
  let cursor = 16 + span;
  const kind = bytes.readUInt16LE(cursor);
  cursor += 4;
  const exportCount = bytes.readUInt32LE(cursor);
  const importCount = bytes.readUInt32LE(cursor + 4);
  cursor += 12;
  const readName = () => {
    const len = bytes[cursor];
    assert.ok(len >= 1 && len <= 64, "valid ZPB1 name length");
    const name = bytes.subarray(cursor + 1, cursor + 1 + len).toString("ascii");
    cursor += 1 + len;
    return name;
  };
  const exports = [];
  for (let index = 0; index < exportCount; index += 1) {
    exports.push(readName());
    cursor += 4;
  }
  const imports = [];
  for (let index = 0; index < importCount; index += 1) {
    const symbol = readName();
    const module = readName();
    cursor += 4;
    imports.push({ module, symbol });
  }
  return { kind, exports, imports };
}

/* Static loader topology/layout invariants (kept alongside real guest execution). */
const dynbindSource = fs.readFileSync(path.join(repo, "ZerOS-PRO/Kernel/Exec/dynbind.obr"), "utf8");
for (const needle of [
  "const long DynNamesAt = 128L;",
  "const long DynPathAt = 31744L;",
  "const long DynBookAt = 32448L;",
  "const long DynMainAt = 32512L;",
  "const long DynCycleError = -40L;",
  "deRfun dynKeepStage(", "deRfun dynDiscover(",
  "deRfun dynSort(",
  "deRfun dynAddEdge(",
  "deRfun dynFindName(",
  "deRfun dynPzb1ScanDeps(",
  "deRfun dynZbinScanDeps(",
  "deRfun dynVerifyMainPzb1(",
  "deRfun dynVerifyLibraries(", "mainBase = dynKeepStage(mainBase, mainBytes)", "mBase = dynKeepStage(mBase, mBytes)",
]) {
  assert.ok(dynbindSource.includes(needle), `dynbind missing ${needle}`);
}
assert.ok(32448 + 128 <= 32768 && 32512 + 128 <= 32768, "book/main scratch words stay inside 4 KiB scratch");

function writeSource(name, text) {
  fs.writeFileSync(path.join(work, name), text, "utf8");
}
function compileLegacy(source, output, shared) {
  runTool(obrc, [
    path.join(work, source),
    ...(shared ? [] : [path.join(lib, "obr", "proc", "exit.obr")]),
    "-I", work, "-I", lib, "-I", memory, "-I", motherboard,
    "--legacy",
    ...(shared ? ["-shared", "-slot", "0"] : ["-pie", "-slot", "0"]),
    "-o", path.join(work, output),
  ]);
  return fs.readFileSync(path.join(work, output));
}

const fixtures = {
  "leaf.mr": "deRfun leafValue(): long;\n",
  "leaf.obr": "#VERSION 2\nexport deRfun leafValue(): long { return 40L; }\n",
  "mid.mr": "deRfun midValue(): long;\n",
  "mid.obr": "#VERSION 2\n#DYN\nimport leaf;\nexport deRfun midValue(): long { return leafValue() + 2L; }\n",
  "top.mr": "deRfun topValue(): long;\n",
  "top.obr": "#VERSION 2\n#DYN\nimport mid;\nimport leaf;\nexport deRfun topValue(): long { return midValue() + leafValue(); }\n",
  "chain.obr": "#VERSION 2\n#DYN\nimport top;\nimport obr.proc.exit;\ndeRfun main(): int { long value = topValue(); obr::exit::once(value); return (int)value; }\n",
  "single.obr": "#VERSION 2\n#DYN\nimport leaf;\nimport obr.proc.exit;\ndeRfun main(): int { long value = leafValue(); obr::exit::once(value); return (int)value; }\n",
  "missingleaf.mr": "deRfun missingleafValue(): long;\n",
  "badmid.mr": "deRfun badmidValue(): long;\n",
  "badmid.obr": "#VERSION 2\n#DYN\nimport missingleaf;\nexport deRfun badmidValue(): long { return missingleafValue(); }\n",
  "badchain.obr": "#VERSION 2\n#DYN\nimport badmid;\nimport obr.proc.exit;\ndeRfun main(): int { long value = badmidValue(); obr::exit::once(value); return 0; }\n",
  "badx.mr": "deRfun wanted(): long;\n",
  "badx.obr": "#VERSION 2\nexport deRfun otherName(): long { return 1L; }\n",
  "badimport.mr": "deRfun importedValue(): long;\n",
  "badimport.obr": "#VERSION 2\n#DYN\nimport badx;\nexport deRfun importedValue(): long { return wanted() + 1L; }\n",
  "badimportmain.obr": "#VERSION 2\n#DYN\nimport badimport;\nimport obr.proc.exit;\ndeRfun main(): int { long value = importedValue(); obr::exit::once(value); return 0; }\n",
  "cyca.mr": "deRfun cycA(): long;\n",
  "cycb.mr": "deRfun cycB(): long;\n",
  "cyca.obr": "#VERSION 2\n#DYN\nimport cycb;\nexport deRfun cycA(): long { return cycB(); }\n",
  "cycb.obr": "#VERSION 2\n#DYN\nimport cyca;\nexport deRfun cycB(): long { return cycA(); }\n",
  "cyclemain.obr": "#VERSION 2\n#DYN\nimport cyca;\nimport obr.proc.exit;\ndeRfun main(): int { long value = cycA(); obr::exit::once(value); return 0; }\n",
  "missingdirect.mr": "deRfun missingDirect(): long;\n",
  "partialmain.obr": "#VERSION 2\n#DYN\nimport leaf;\nimport missingdirect;\nimport obr.proc.exit;\ndeRfun main(): int { long value = leafValue() + missingDirect(); obr::exit::once(value); return 0; }\n",
  "badfmt.mr": "deRfun badfmtValue(): long;\n",
  "badfmtmain.obr": "#VERSION 2\n#DYN\nimport badfmt;\nimport obr.proc.exit;\ndeRfun main(): int { long value = badfmtValue(); obr::exit::once(value); return 0; }\n",
  "zleaf.mr": "#VERSION 2\ndeRfun zleafValue(): long;\n",
  "zleaf.obr": "#VERSION 2\nexport deRfun zleafValue(): long { return 20L; }\n",
  "zmid.mr": "#VERSION 2\ndeRfun zmidValue(): long;\n",
  "zmid.obr": "#VERSION 2\n#DYN\nimport zleaf;\nexport deRfun zmidValue(): long { return zleafValue() + 2L; }\n",
  "zchain.obr": `#VERSION 2
#DYN
import memory;
import obr.sys.os;
import zmid;
struct Envelope { long endpoint; long generation; long queue; long tag; long op; long object; long inPtr; long inCount; long outPtr; long outCount; long deadline; long reply; }
export deRfun main(): int {
  long value = zmidValue();
  Envelope e;
  e.endpoint = 1L; e.generation = 1L; e.queue = 1L; e.tag = 1L;
  e.op = 4L; e.object = value;
  e.inPtr = 0L; e.inCount = 0L; e.outPtr = 0L; e.outCount = 0L;
  e.deadline = 0L; e.reply = 0L;
  obr::os::svc((long)&e);
  return 0;
}
`,
};
for (const [name, text] of Object.entries(fixtures)) writeSource(name, text);

const images = {
  leaf: compileLegacy("leaf.obr", "leaf.zdll", true),
  mid: compileLegacy("mid.obr", "mid.zdll", true),
  top: compileLegacy("top.obr", "top.zdll", true),
  badmid: compileLegacy("badmid.obr", "badmid.zdll", true),
  badx: compileLegacy("badx.obr", "badx.zdll", true),
  badimport: compileLegacy("badimport.obr", "badimport.zdll", true),
  cyca: compileLegacy("cyca.obr", "cyca.zdll", true),
  cycb: compileLegacy("cycb.obr", "cycb.zdll", true),
  chain: compileLegacy("chain.obr", "chain", false),
  single: compileLegacy("single.obr", "single", false),
  badchain: compileLegacy("badchain.obr", "badchain", false),
  badimportmain: compileLegacy("badimportmain.obr", "badimportmain", false),
  cyclemain: compileLegacy("cyclemain.obr", "cyclemain", false),
  partialmain: compileLegacy("partialmain.obr", "partialmain", false),
  badfmtmain: compileLegacy("badfmtmain.obr", "badfmtmain", false),
};

function parseZbinSymbols(bytes) {
  const count = Number(bytes.readBigUInt64LE(32));
  let str = null;
  let sym = null;
  for (let index = 0; index < count; index += 1) {
    const at = 64 + index * 48;
    const type = Number(bytes.readBigUInt64LE(at));
    const offset = Number(bytes.readBigUInt64LE(at + 8));
    const fileSize = Number(bytes.readBigUInt64LE(at + 16));
    if (type === 4) str = { offset, fileSize };
    if (type === 5) sym = { offset, fileSize };
  }
  assert.ok(str !== null && sym !== null, "ZBIN fixture has STR/SYM sections");
  const strings = new Map();
  let cursor = str.offset;
  const end = str.offset + str.fileSize;
  while (cursor < end) {
    const length = Number(bytes.readBigUInt64LE(cursor));
    const text = bytes.subarray(cursor + 8, cursor + 8 + length).toString("utf8");
    strings.set(cursor - str.offset, text);
    cursor += 8 + length;
  }
  const symbols = [];
  const symbolCount = Math.floor(sym.fileSize / 48);
  for (let index = 0; index < symbolCount; index += 1) {
    const at = sym.offset + index * 48;
    const nameOff = Number(bytes.readBigUInt64LE(at));
    const moduleRaw = Number(bytes.readBigUInt64LE(at + 40));
    symbols.push({
      name: strings.get(nameOff) ?? "",
      offset: Number(bytes.readBigUInt64LE(at + 16)),
      binding: Number(bytes.readBigUInt64LE(at + 32)),
      module: moduleRaw > 0 ? strings.get(moduleRaw - 1) ?? "" : "",
    });
  }
  return {
    symbols,
    imports: symbols.filter((item) => item.binding === 2),
    exports: symbols.filter((item) => item.binding === 1),
  };
}
function retagSharedToExecutable(rawBytes, entrySymbol = "main") {
  const bytes = Buffer.from(rawBytes);
  const parsed = parseZbinSymbols(bytes);
  const entry = parsed.symbols.find((item) => item.name === entrySymbol && item.binding === 1);
  assert.ok(entry !== undefined, `missing exported entry ${entrySymbol}`);
  bytes.writeUInt16LE(1, 6);
  bytes.writeBigUInt64LE(BigInt(entry.offset), 16);
  bytes.writeBigUInt64LE(65536n, 40);
  return { bytes, parsed, entryOffset: entry.offset };
}
function compileZbinShared(source, output) {
  runTool(obrc, [
    path.join(work, source),
    "-I", work, "-I", lib, "-I", memory, "-I", motherboard,
    "-zbin", "-shared", "-slot", "0",
    "-o", path.join(work, output),
  ]);
  return fs.readFileSync(path.join(work, output));
}

const zleafImage = compileZbinShared("zleaf.obr", "zleaf.zdll");
const zmidImage = compileZbinShared("zmid.obr", "zmid.zdll");
const zmidParsed = parseZbinSymbols(zmidImage);
assert.deepEqual([...new Set(zmidParsed.imports.map((item) => item.module))], ["zleaf"], "ZBIN mid imports zleaf");
const zchainRaw = compileZbinShared("zchain.obr", "zchain.raw.zbin");
const zchainRetag = retagSharedToExecutable(zchainRaw, "main");
assert.deepEqual([...new Set(zchainRetag.parsed.imports.map((item) => item.module))], ["zmid"], "ZBIN main imports only zmid");
fs.writeFileSync(path.join(work, "zchain"), zchainRetag.bytes);

/* Current runtime source must accept a library whose own import is provided by
   another library in the same executable load (dependency closure is planned
   together with the executable, not by validating each library in isolation). */
{
  const toolchainRequire = createRequire(path.join(repo, "Toolchain/package.json"));
  const { build } = toolchainRequire("esbuild");
  const bundled = await build({
    stdin: {
      contents: [
        'export { ZerOS as ZI } from "./ZerOS-PRO/Hardware/Cpu/Native/ZbinImage.ts";',
        'export { ZerOS as ZR } from "./ZerOS-PRO/Hardware/Cpu/Native/ZbinRuntime.ts";',
      ].join("\n"),
      resolveDir: repo,
      sourcefile: "dynbind-deps-runtime.ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "node22",
    logLevel: "warning",
  });
  const module = await import("data:text/javascript;base64," + Buffer.from(bundled.outputFiles[0].contents).toString("base64"));
  const Runtime = module.ZR.Hardware.Cpu.ZbinRuntime;
  const runtime = new Runtime({ maxEffectiveImageBytes: 64n * 1024n * 1024n });
  const installation = runtime.loadExecutable(zchainRetag.bytes, {
    role: "exec",
    libraries: [
      { name: "zmid", bytes: zmidImage },
      { name: "zleaf", bytes: zleafImage },
    ],
  });
  assert.deepEqual([...installation.moduleOrder], ["zleaf", "zmid"], "current ZbinRuntime plans recursive ZBIN libraries dependency-first");
}

const leaf = parseZpb1(images.leaf);
assert.equal(leaf.kind, 2);
assert.ok(leaf.exports.includes("leafValue"));
assert.equal(leaf.imports.length, 0, "leaf is a zero-import legacy library");
const mid = parseZpb1(images.mid);
assert.deepEqual([...new Set(mid.imports.map((item) => item.module))], ["leaf"]);
const top = parseZpb1(images.top);
assert.deepEqual([...new Set(top.imports.map((item) => item.module))].sort(), ["leaf", "mid"]);
const chainImage = parseZpb1(images.chain);
assert.equal(chainImage.kind, 1);
const chainModules = [...new Set(chainImage.imports.map((item) => item.module))].filter((name) => name !== "obr.proc.exit");
assert.deepEqual(chainModules, ["top"], "chain main only imports top (plus static exit helper)");
const cycleA = parseZpb1(images.cyca);
assert.deepEqual([...new Set(cycleA.imports.map((item) => item.module))], ["cycb"]);

const runtimeAvailable = fs.existsSync(obrc)
  && fs.existsSync(path.join(srcBuild, "Machine.mjs"))
  && fs.existsSync(path.join(productRoot, "os/sh"))
  && fs.existsSync(path.join(productRoot, "kernel/start"));

if (!runtimeAvailable) {
  console.log("dynbind-deps: compiled real fixtures + static loader invariants ok (preserved headless runtime absent; guest execution skipped)");
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
  process.exit(0);
}

function latestKernelSourceMtime() {
  let latest = 0;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else latest = Math.max(latest, fs.statSync(full).mtimeMs);
    }
  };
  walk(path.join(repo, "ZerOS-PRO/Kernel"));
  return latest;
}
function patchHostNasBridge(text) {
  if (text.includes("NasVerbStatx")) return { text, patched: false };
  const withPath = /const withPath = verb === NasVerbStat \|\| verb === NasVerbStat64 \|\| verb === NasVerbOpen \|\| verb === NasVerbMkdir \|\| verb === NasVerbRemove \|\| verb === NasVerbRename \|\| verb === NasVerbReaddir \|\| verb === NasVerbUtime \|\| verb === NasVerbMeta;/u;
  if (!withPath.test(text)) return null;
  let out = text.replace(withPath,
    "const withPath = verb === NasVerbStat || verb === NasVerbStat64 || verb === NasVerbOpen || verb === NasVerbMkdir || verb === NasVerbRemove || verb === NasVerbRename || verb === NasVerbReaddir || verb === NasVerbUtime || verb === NasVerbMeta || verb === 17 || verb === 18 || verb === 19 || verb === 20 || verb === 21;");
  const renameBranch = /(\n([ \t]*))\} else if \(verb === NasVerbRename\) \{/u;
  if (!renameBranch.test(out)) return null;
  out = out.replace(renameBranch, (match, lead, indent) => [
    `${lead}} else if (verb === 18 || verb === 19 || verb === 21) {`,
    `${indent}  const second = takePath(request, first.next);`,
    `${indent}  if (second === null) {`,
    `${indent}    return { status: NasStatusBadName, bytes: empty };`,
    `${indent}  }`,
    `${indent}  if (verb !== 19 && second.next !== request.length) {`,
    `${indent}    return { status: NasStatusBadArgument, bytes: empty };`,
    `${indent}  }`,
    `${indent}  if (verb === 19 && request.length - second.next > TransferCeil) {`,
    `${indent}    return { status: NasStatusTooLong, bytes: empty };`,
    `${indent}  }`,
    `${lead}} else if (verb === NasVerbRename) {`,
  ].join("\n"));
  return { text: out, patched: true };
}
function patchHostZbinLibraryValidation(text) {
  /* Preserved headless host bundle predates deferring library dependency closure
     to the full executable plan; a library that imports another library was
     rejected in validateLibrary before loadExecutable could pass the set. */
  const legacy = `          const options = {
            role: "library",
            moduleName: name,
            cache: this.cacheValue
          };`;
  if (!text.includes(legacy)) return text;
  return text.replace(legacy, `          const options = {
            role: "any",
            cache: this.cacheValue
          };`);
}
function patchHostCpuAttention(text) {
  if (text.includes("field === 21")) return { text, patched: false };
  const failSite = '        fail("unknown CPU field");';
  if (!text.includes(failSite)) return null;
  let out = text.replace(failSite, '        if (field === 21) {\n          return 0n;\n        }\n        fail("unknown CPU field");');
  const guestSite = `        if (field === 20 && index === 0) {\n          return true;\n        }`;
  if (!out.includes(guestSite)) return null;
  out = out.replace(guestSite, `${guestSite}\n        if (field === 21 && index === 0) {\n          return true;\n        }`);
  const nativeSite = `        if (seatNumber === 1 && fieldNumber === 20 && indexNumber === 0) {\n          const value = queryCpu(20, 0);\n          requireOrdinal(ordinal).Executed += 1;\n          return value;\n        }`;
  if (!out.includes(nativeSite)) return null;
  out = out.replace(nativeSite, `${nativeSite}\n        if (seatNumber === 1 && fieldNumber === 21 && indexNumber === 0) {\n          const value = queryCpu(21, 0);\n          requireOrdinal(ordinal).Executed += 1;\n          return value;\n        }`);
  const zcp3Site = `            if (seatNumber === 1 && fieldNumber === 20 && indexNumber === 0) {\n              const value = queryCpu(20, 0);\n              mounted.Executed += 1;\n              return value;\n            }`;
  if (!out.includes(zcp3Site)) return null;
  out = out.replace(zcp3Site, `${zcp3Site}\n            if (seatNumber === 1 && fieldNumber === 21 && indexNumber === 0) {\n              const value = queryCpu(21, 0);\n              mounted.Executed += 1;\n              return value;\n            }`);
  return { text: out, patched: true };
}

let session = null;
let closeServer = null;
try {
  const productKernel = path.join(productRoot, "kernel/start");
  const productRootFresh = fs.existsSync(path.join(productRoot, "os/sh"))
    && fs.existsSync(productKernel)
    && fs.statSync(productKernel).mtimeMs >= latestKernelSourceMtime();
  fs.cpSync(productRoot, rootDir, { recursive: true });
  if (!productRootFresh) {
    const kernel = kernelTarget(repo);
    runTool(obrc, [
      ...kernel.sources,
      ...kernel.includes.flatMap((dir) => ["-I", dir]),
      ...kernelZbinArgs,
      ...kernel.linkFlags,
      "-o", path.join(rootDir, "kernel", "start"),
    ], work, 900000);
  }

  const rootBin = path.join(rootDir, "bin");
  const rootLib = path.join(rootDir, "lib");
  fs.mkdirSync(rootBin, { recursive: true });
  fs.mkdirSync(rootLib, { recursive: true });
  for (const name of ["chain", "single", "badchain", "badimportmain", "cyclemain", "partialmain", "badfmtmain", "zchain"]) {
    fs.copyFileSync(path.join(work, name), path.join(rootBin, name));
  }
  for (const name of ["leaf", "mid", "top", "badmid", "badx", "badimport", "cyca", "cycb", "zleaf", "zmid"]) {
    fs.copyFileSync(path.join(work, `${name}.zdll`), path.join(rootLib, `${name}.zdll`));
  }
  fs.writeFileSync(path.join(rootLib, "badfmt.zdll"), "not a ZPB1 dynamic library\n", "utf8");
  fs.writeFileSync(path.join(rootDir, "etc", "init.conf"), [
    "# dynbind deps probe",
    "[console-shell]",
    "exec=/os/sh",
    "user=0",
    "group=0",
    "console=1",
    "restart=never",
    "enabled=yes",
    "",
  ].join("\n"), "utf8");
  fs.rmSync(path.join(rootDir, "tmp", "boot.log"), { force: true });

  const outBuild = path.join(work, "headless");
  fs.mkdirSync(outBuild, { recursive: true });
  for (const name of fs.readdirSync(srcBuild)) {
    const from = path.join(srcBuild, name);
    if (!fs.statSync(from).isFile()) continue;
    const to = path.join(outBuild, name);
    if (!name.endsWith(".mjs")) {
      fs.copyFileSync(from, to);
      continue;
    }
    let text = fs.readFileSync(from, "utf8").split("ws://127.0.0.1:8765/fs").join(`ws://127.0.0.1:${nasPort}/fs`);
    if (name === "BoardDispatch.mjs" || name === "Machine.mjs") {
      const patched = patchHostNasBridge(text);
      assert.ok(patched !== null, `cannot locate NAS host bridge in ${name}`);
      text = patched.text;
    }
    if (name === "CpuDispatch.mjs") {
      text = patchHostZbinLibraryValidation(text);
      const patched = patchHostCpuAttention(text);
      assert.ok(patched !== null, "cannot locate CPU query field handler in CpuDispatch.mjs");
      text = patched.text;
    }
    fs.writeFileSync(to, text);
  }

  const firmwareDir = path.join(work, "firmware");
  fs.mkdirSync(firmwareDir, { recursive: true });
  const programs = new Map();
  for (const target of firmwareTargets(repo)) {
    const output = path.join(firmwareDir, target.id);
    runTool(obrc, [
      ...target.sources,
      "--legacy",
      ...target.flags.filter((flag) => flag !== "-debug"),
      "-o", output,
    ]);
    programs.set(target.exportName, output);
  }
  const machinePath = path.join(outBuild, "Machine.mjs");
  const machineText = fs.readFileSync(machinePath, "utf8");
  const start = machineText.indexOf("    logoProgram = [");
  const endMarker = "    loadProgramSites = [];";
  const end = machineText.indexOf(endMarker, start);
  assert.ok(start >= 0 && end >= 0, "cannot locate inlined firmware in Machine.mjs");
  const assignments = ["logoProgram", "biosProgram", "loadProgram"].map((name) => {
    const bytes = JSON.stringify(Array.from(fs.readFileSync(programs.get(name))));
    return `    ${name} = ${bytes};\n    ${name}Sites = [];`;
  }).join("\n");
  fs.writeFileSync(machinePath, machineText.slice(0, start) + assignments + machineText.slice(end + endMarker.length));

  const workerEntry = path.join(outBuild, "worker-entry.mjs");
  fs.writeFileSync(workerEntry, `
import { parentPort, workerData } from "node:worker_threads";
import { pathToFileURL } from "node:url";
import WebSocket from ${JSON.stringify(import.meta.resolve("ws"))};
class LargeFrameWebSocket extends WebSocket {
  constructor(url) { super(url, { maxPayload: 536870912 + 1024, perMessageDeflate: false }); }
}
globalThis.WebSocket = LargeFrameWebSocket;
globalThis.self = globalThis;
globalThis.crossOriginIsolated = true;
globalThis.__zerosHeadless = workerData.host;
if (typeof globalThis.ImageBitmap !== "function") globalThis.ImageBitmap = class ImageBitmap {};
globalThis.postMessage = (message) => parentPort.postMessage(message);
const pending = [];
let accept = null;
parentPort.on("message", (data) => { if (accept === null) pending.push(data); else accept(data); });
const mod = await import(pathToFileURL(workerData.bundle).href);
let value = mod;
for (const part of workerData.acceptPath.split(".")) value = value?.[part];
if (typeof value !== "function") throw new Error("missing accept " + workerData.acceptPath);
accept = value;
for (const data of pending.splice(0)) accept(data);
parentPort.postMessage({ kind: "ready" });
`, "utf8");
  const manifestPath = path.join(outBuild, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  manifest.workerEntry = workerEntry;
  manifest.outputDir = outBuild;
  manifest.machine = path.join(outBuild, "Machine.mjs");
  for (const key of Object.keys(manifest.bundles)) {
    manifest.bundles[key] = path.join(outBuild, path.basename(manifest.bundles[key]));
  }
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  globalThis.__zerosHeadless = {
    workerEntry,
    readyKind: manifest.readyKind,
    faultKind: manifest.faultKind,
    bundles: manifest.bundles,
  };

  const serve = await import(pathToFileURL(path.join(repo, "ZerOS-PRO/Hardware/Nas/Server/serve.mjs")).href);
  const provision = await import(pathToFileURL(path.join(repo, "ZerOS-PRO/Hardware/Nas/Server/provision.mjs")).href);
  provision.seedDisplay();
  provision.seedDebug();
  const started = await serve.startServer(rootDir, nasPort);
  closeServer = started.close;
  globalThis.WebSocket = LargeFrameWebSocket;
  const machine = await import(pathToFileURL(path.join(outBuild, "Machine.mjs")).href);
  session = await machine.start({ width: 640, height: 480, hertz: 60, quietFrames: true });
  await waitFor(() => session.bootMarks().some((mark) => mark.Name === "prompt"), "shell prompt", 150000, 1000);
  const grid = async () => (await session.readGridText()).text;
  const feed = async (text) => {
    await session.feed(`${text}\n`, 20);
  };
  const waitLine = async (predicate, label, timeout = 20000) => {
    let hit = null;
    await waitFor(async () => {
      const lines = (await grid()).split(/\r?\n/u).map((line) => line.trim());
      hit = lines.find(predicate) ?? null;
      return hit !== null;
    }, label, timeout, 250);
    await sleep(250);
    return hit;
  };
  const waitEcho = async (marker) => {
    await feed(`echo ${marker}`);
    await waitLine((line) => line === marker, `echo ${marker}`, 15000);
    await sleep(150);
  };
  let statusSeq = 0;
  const status = async () => {
    statusSeq += 1;
    const sentinel = `DYNBIND_STATUS_${String(statusSeq)}`;
    await feed("echo $?");
    await feed(`echo ${sentinel}`);
    let value = null;
    await waitFor(async () => {
      const lines = (await grid()).split(/\r?\n/u).map((line) => line.trim());
      const at = lines.lastIndexOf(sentinel);
      if (at < 0) return false;
      let commandIndex = -1;
      for (let index = 0; index < at; index += 1) {
        if (lines[index].endsWith("# echo $?") || lines[index] === "echo $?") {
          commandIndex = index;
        }
      }
      if (commandIndex < 0) return false;
      for (let index = commandIndex + 1; index < at; index += 1) {
        if (lines[index].length === 0) continue;
        if (/^\d+$/u.test(lines[index])) value = lines[index];
        return value !== null;
      }
      return false;
    }, `status ${sentinel}`, 15000, 200);
    await sleep(150);
    return value;
  };
  const expectRejected = async (command) => {
    await feed(command);
    const line = await waitLine((item) => item.startsWith(`sh: ${command}: `), `${command} rejection`, 20000);
    assert.ok(line !== null, `${command} rejection error line`);
    await waitEcho(`${command}-continued`);
  };

  await waitEcho("dynbind-boot-ok");
  await feed("true");
  assert.equal(await status(), "0", "baseline shell command succeeds with the loader active");

  /* Single zero-import library and three-level diamond chain. */
  await feed("single");
  assert.equal(await status(), "40", "single zero-import library result");
  await waitEcho("dynbind-single-follow");
  await feed("chain");
  assert.equal(await status(), "82", "three-level/diamond recursive dependency result (40 + 2 + 40)");
  await waitEcho("dynbind-chain-follow");
  await feed("zchain");
  assert.equal(await status(), "22", "recursive ZBIN library dependency result (20 + 2)");
  await waitEcho("dynbind-zbin-follow");

  /* Missing transitive dependency, missing export, cycle, malformed and partial failures. */
  await expectRejected("badchain");
  await expectRejected("badimportmain");
  await expectRejected("cyclemain");
  await expectRejected("partialmain");
  await expectRejected("badfmtmain");

  /* The loader must still launch the valid chain after all failures. */
  await feed("chain");
  assert.equal(await status(), "82", "valid chain still launches after failed preflights");
  await waitEcho("dynbind-chain-recovery");
  await waitEcho("dynbind-done");

  const faults = session.faults();
  assert.deepEqual(faults, [], `unexpected guest faults:\n${JSON.stringify(faults, null, 2)}`);
  console.log(
    "dynbind-deps: real guest recursive 3-level/diamond legacy ZPB1 dependency load (single module once, dependency-first), " +
      "recursive ZBIN dependency load, and atomic failure on missing transitive dep/export/cycle/malformed/partial multi-module with prompt recovery ok",
  );
} catch (error) {
  try {
    console.error("GRID:\n" + (await session.readGridText()).text.slice(-3000));
  } catch { /* ignore debug */ }
  try {
    console.error("FAULTS:\n" + JSON.stringify(session.faults(), null, 2));
  } catch { /* ignore debug */ }
  throw error;
} finally {
  try { session?.stop?.(); } catch { /* closed */ }
  try { if (closeServer) await Promise.race([closeServer(), sleep(3000)]); } catch { /* closed */ }
  if (keepWork) {
    process.stdout.write(`dynbind-deps kept work: ${work}\n`);
  } else {
    try { fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* ignore */ }
  }
  await sleep(200);
}
setTimeout(() => process.exit(process.exitCode ?? 0), 200);
