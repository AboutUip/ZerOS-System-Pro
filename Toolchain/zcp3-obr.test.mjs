/**
 * C1 ZCP3/ZBIN Obr compiler path regression.
 *
 * Exercises the default `obrc` / `obrld` / `obrar`
 * vertical slice with real Obr sources: 64-register / 16-byte ZCP3
 * instructions, byte pointers, direct calls, ZBIN executable/object/archive
 * emission through ZbinEmitter, deterministic archive/link, ZBIN debug
 * sidecars consumed by zbin-tool and the Obr Language Tools ZBIN codec, and
 * located negative diagnostics with no silent fallback.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";
import { buildGuestImages } from "./Build/ZbinSupport.mjs";
import { resolveObrc } from "./Build/Plan.mjs";
import { languageTestWork } from "./obr-language-test-work.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const suffix = process.platform === "win32" ? ".exe" : "";
const obrc = resolveObrc(repo);
const obrld = process.env.OBRLD ?? path.join(path.dirname(obrc), `obrld${suffix}`);
const obrar = process.env.OBRAR ?? path.join(path.dirname(obrc), `obrar${suffix}`);
const zbinTool = process.env.ZBIN_TOOL ?? path.join(path.dirname(obrc), `zbin-tool${suffix}`);
const zcp3Tool = process.env.ZCP3_TOOL ?? path.join(path.dirname(obrc), `zcp3-tool${suffix}`);
for (const [label, tool] of [["obrc", obrc], ["obrld", obrld], ["obrar", obrar], ["zbin-tool", zbinTool], ["zcp3-tool", zcp3Tool]]) {
  assert.ok(fs.existsSync(tool), `${label} is missing at ${tool}; build ObrCompiler first`);
}

const require = createRequire(import.meta.url);
const zbinView = require(path.resolve(repo, "Compiler/ObrLanguageTools/codecs/zbinView.js"));

const fixtures = path.join(repo, "Compiler/ObrCompiler/tests");
const work = languageTestWork("zcp3-obr");
const compilerOverride = process.env.ZEROS_ZBIN_OBRC;

function copyFixture(name) {
  fs.copyFileSync(path.join(fixtures, name), path.join(work, name));
}

function run(tool, args, expectedStatus = 0) {
  const result = spawnSync(tool, args, { cwd: work, encoding: "utf8", windowsHide: true, timeout: 120000 });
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

function sha256(bytes) {
  return require("node:crypto").createHash("sha256").update(bytes).digest("hex");
}

function assertUtf8NoNul(bytes, label) {
  assert.equal(Buffer.from(bytes).indexOf(0), -1, `${label}: text must not contain NUL`);
  const decoded = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(bytes));
  assert.ok(decoded.length > 0, `${label}: text must not be empty`);
  return decoded;
}

function magic(bytes) {
  return Buffer.from(bytes.subarray(0, 4)).toString("latin1");
}

function preview(file) {
  return new Promise((resolve) => {
    const worker = new Worker(path.join(repo, "Compiler/ObrLanguageTools/src/preview.js"), {
      workerData: { file },
    });
    worker.once("message", (message) => resolve(message));
    worker.once("error", (error) => resolve({ error: error.message }));
  });
}

try {
  for (const name of ["zcp3-subset.obr", "zcp3lib.mr", "zcp3lib.obr", "zcp3main.obr"]) copyFixture(name);

  // W35 exercises all eight scan modes. Check the emitted helper in the
  // symbol table as well as the independently decoded debug sidecar.
  copyFixture("zcp3-w35.obr");
  run(obrc, ["zcp3-w35.obr", "-I", path.join(repo, "Compiler/ObrCompiler/lib"),
    "-I", path.join(repo, "ZerOS-PRO/Hardware/Memory"), "-debug", "-o", "scan.zbin"]);
  const scanImage = zbinView.parseZbin(readBytes("scan.zbin"));
  assert.deepEqual(scanImage.symbols.filter(s => /^__zcp3_.*scan$/.test(s.name)).map(s => s.name), ["__zcp3_scan"]);
  const scanDebug = zbinView.validateZbinDebug(readBytes("scan.zbin.debug"), scanImage);
  const helper = scanImage.symbols.find(s => s.name === "__zcp3_scan");
  assert.equal(helper.bindingName, "local");
  assert.equal(helper.sectionName, "CODE");
  assert.ok(helper.size > 0n);
  // Generated helpers have no source function. Match their code range by offset.
  const sites = scanDebug.entries.filter(site => BigInt(site.codeOffset) >= helper.offset &&
    BigInt(site.codeOffset) < helper.offset + helper.size);
  assert.equal(BigInt(sites.length) * 16n, helper.size);
  assert.ok(sites.some(site => /^load .*?,1,0$/.test(site.text)));
  assert.deepEqual(sites.filter(site => /^store .*?,8,/.test(site.text))
    .map(site => Number(site.text.split(",").at(-1))), [0, 8, 16, 24, 32, 40, 48]);

  /* ---------------------------------------------------------------------- */
  /* 1. Full supported Obr subset -> ZCP3/ZBIN executable + debug map.       */
  /* ---------------------------------------------------------------------- */
  run(obrc, ["zcp3-subset.obr", "-debug", "-o", "app.zbin"]);
  const appBytes = readBytes("app.zbin");
  assert.equal(magic(appBytes), "ZBIN", "default obrc writes ZBIN magic");
  const appImage = zbinView.parseZbin(appBytes);
  assert.equal(appImage.kindName, "executable");
  assert.equal(appImage.formatVersion, 1);
  assert.equal(appImage.stackBytes, 65536n);
  assert.deepEqual(appImage.sections.map((section) => section.name), ["CODE", "STR", "SYM", "REL"]);
  assert.equal(appImage.code.data.length % 16, 0, "ZCP3 instructions are fixed 16 bytes");
  assert.ok(appImage.code.data.length >= 16 * 32);
  const mainSymbol = appImage.symbols.find((symbol) => symbol.name === "main");
  assert.ok(mainSymbol && mainSymbol.bindingName === "export");
  assert.equal(appImage.entry, mainSymbol.offset);
  assert.ok(appImage.symbols.some((symbol) => symbol.name === "add" && symbol.bindingName === "local"));
  assert.ok(appImage.symbols.some((symbol) => symbol.name === "fact" && symbol.bindingName === "local"));
  assert.equal(appImage.relocations.length, 3);
  for (const relocation of appImage.relocations) {
    assert.equal(appImage.symbols[relocation.symbol].bindingName, "local");
    assert.equal(relocation.kindName, "address");
    assert.equal(relocation.offset % 8n, 0n);
  }

  const sidecarBytes = readBytes("app.zbin.debug");
  const sidecarText = assertUtf8NoNul(sidecarBytes, "ZBIN debug sidecar");
  assert.ok(sidecarText.startsWith("obr-zbin-debug 1\n"));
  const debug = zbinView.parseZbinDebug(sidecarBytes);
  assert.equal(debug.format, "zbin");
  assert.equal(debug.version, 1);
  assert.equal(debug.kind, 1);
  assert.equal(debug.kindName, "executable");
  assert.equal(debug.basePc, 0);
  assert.equal(debug.codeBytes, appImage.code.data.length);
  assert.equal(debug.codeHash, zbinView.zbinCodeHash(appImage.code.data));
  assert.equal(debug.entries.length, appImage.code.data.length / 16);
  assert.equal(zbinView.validateZbinDebug(sidecarBytes, appImage).codeHash, debug.codeHash);

  /* Disassemble the exact CODE bytes with zcp3-tool and cross-check every debug entry. */
  const sitesTsv = debug.entries
    .map((entry) => `${entry.line}\t${entry.file}\t${entry.function}\n`)
    .join("");
  fs.writeFileSync(path.join(work, "app.code.bin"), appImage.code.data);
  fs.writeFileSync(path.join(work, "app.sites.tsv"), sitesTsv, "utf8");
  const disasm = JSON.parse(run(zcp3Tool, ["disasm", "app.code.bin", "--base-pc", "0", "--sites", "app.sites.tsv", "--json"]).stdout);
  assert.equal(disasm.length, debug.entries.length);
  const mnemonics = new Set();
  for (let index = 0; index < disasm.length; index += 1) {
    assert.equal(disasm[index].instruction, index);
    assert.equal(disasm[index].pc, index * 16);
    assert.equal(disasm[index].text, debug.entries[index].text, `sidecar/disasm text mismatch at #${index}`);
    assert.equal(disasm[index].line, debug.entries[index].line);
    assert.equal(disasm[index].file, debug.entries[index].file);
    assert.equal(disasm[index].function, debug.entries[index].function);
    mnemonics.add(disasm[index].text.split(/\s+/)[0]);
  }
  for (const needed of ["const", "add", "mul", "load", "store", "call", "jz", "jnz", "jump", "eq", "lt", "xor"]) {
    assert.ok(mnemonics.has(needed), `disassembly missing ${needed}`);
  }
  assert.ok(disasm.some((entry) => /\br63\b/.test(entry.text)), "frame/stack pointer r63 is used");
  assert.ok(disasm.some((entry) => /\br62\b/.test(entry.text)), "return PC r62 is used");
  assert.ok(disasm.some((entry) => /^call r62,r12/.test(entry.text)), "direct calls use r62 link + r12 target address");
  assert.ok(disasm.some((entry) => /\br30\b/.test(entry.text)), "code generation uses high registers");

  /* PC-line / error-location views and located negative debug queries. */
  const lineText = fs.readFileSync(path.join(work, "zcp3-subset.obr"), "utf8").split(/\r?\n/);
  const returnLine = lineText.findIndex((line) => line.trim() === "return 0;") + 1;
  assert.ok(returnLine > 0);
  const returnEntry = zbinView.debugEntryForLine(debug, returnLine);
  assert.equal(returnEntry.file, "zcp3-subset.obr");
  assert.equal(returnEntry.function, "main");
  const located = zbinView.debugErrorLocationAtPc(debug, returnEntry.pc);
  assert.match(located, new RegExp(`pc=0x[0-9a-f]{16} instruction #\\d+ \\(line ${returnLine}\\) file=zcp3-subset\\.obr function=main`));
  assert.throws(() => zbinView.debugEntryAtPc(debug, returnEntry.pc + 4), /DebugLocation.*aligned/);
  assert.throws(() => zbinView.debugErrorLocationAtPc(debug, returnEntry.pc + appImage.code.data.length), /DebugLocation.*outside/);
  assert.throws(() => zbinView.debugEntryForLine(debug, 99999), /no instruction for source line 99999/);
  assert.throws(() => zbinView.debugEntryForLine(debug, 0), /source line must be >= 1/);

  /* zbin-tool reproduces the exact sidecar bytes from image + sites. */
  run(zbinTool, ["debug", "app.zbin", "--sites", "app.sites.tsv", "--sidecar", "app.regen.debug"]);
  assert.deepEqual(readBytes("app.regen.debug"), sidecarBytes, "zbin-tool regenerates the backend sidecar byte-for-byte");
  const debugText = run(zbinTool, ["debug", "app.zbin", "--text"]).stdout;
  assert.ok(debugText.includes("const r30,0,0,0,0,"), "zbin-tool debug --text decodes the ZCP3 code");
  assert.ok(debugText.includes("call r62,r12,0,0,0,0"));
  const errorMap = zbinView.formatZbinErrorMap(debug);
  assert.match(errorMap, new RegExp(`file=zcp3-subset\\.obr function=main: `));

  /* The ZBIN codec and preview consume the ZBIN + sibling sidecar. */
  assert.equal(zbinView.isZbin(appBytes), true);
  const previewText = zbinView.formatZbinText(appBytes, sidecarBytes);
  assert.match(previewText, /; ZBIN format=1 kind=1\(executable\)/);
  assert.match(previewText, new RegExp(`; debug #${returnEntry.instruction} .* line=${returnLine} file=zcp3-subset\\.obr function=main`));
  fs.writeFileSync(path.join(work, "app.zbin.debug"), sidecarBytes);
  const previewResult = await preview(path.join(work, "app.zbin"));
  assert.equal(previewResult.error, undefined, previewResult.error);
  assert.match(previewResult.text, /; ZBIN format=1 kind=1\(executable\)/);
  assert.match(previewResult.text, /; debug #/);
  assert.throws(
    () => zbinView.validateZbinDebug(sidecarText.replace(/fnv1a64:[0-9a-f]{16}/, "fnv1a64:0000000000000000"), appImage),
    /codeHash mismatch/,
  );

  /* Determinism: bytes and sidecar are identical across runs. */
  run(obrc, ["zcp3-subset.obr", "-debug", "-o", "app2.zbin"]);
  assert.deepEqual(readBytes("app2.zbin"), appBytes, "ZBIN executable is deterministic");
  assert.deepEqual(readBytes("app2.zbin.debug"), sidecarBytes, "ZBIN sidecar is deterministic");

  /* ---------------------------------------------------------------------- */
  /* 2. Objects -> deterministic archive -> deterministic link + debug map.  */
  /* ---------------------------------------------------------------------- */
  run(obrc, ["zcp3lib.obr", "-c", "-debug", "-I", ".", "-o", "lib.zlo"]);
  run(obrc, ["zcp3main.obr", "-c", "-debug", "-I", ".", "-o", "main.zlo"]);
  const libObjectBytes = readBytes("lib.zlo");
  const mainObjectBytes = readBytes("main.zlo");
  assert.equal(magic(libObjectBytes), "ZBIN");
  assert.equal(magic(mainObjectBytes), "ZBIN");
  const libObject = zbinView.parseZbin(libObjectBytes);
  const mainObject = zbinView.parseZbin(mainObjectBytes);
  assert.equal(libObject.kindName, "object");
  assert.equal(mainObject.kindName, "object");
  const libTriple = libObject.symbols.find((symbol) => symbol.name === "triple");
  assert.ok(libTriple && libTriple.bindingName === "export");
  const mainImport = mainObject.symbols.find((symbol) => symbol.name === "triple");
  assert.ok(mainImport && mainImport.bindingName === "import" && mainImport.moduleName === null);
  assert.equal(mainObject.relocations.length, 1);
  assert.equal(mainObject.symbols[mainObject.relocations[0].symbol].name, "triple");
  assert.equal(zbinView.validateZbinDebug(readBytes("lib.zlo.debug"), libObject).kind, 4);
  assert.equal(zbinView.validateZbinDebug(readBytes("main.zlo.debug"), mainObject).kind, 4);

  run(obrar, ["r", "lib.zla", "lib.zlo", "--sort", "name"]);
  run(obrar, ["r", "lib2.zla", "lib.zlo", "--sort", "name"]);
  const archiveBytes = readBytes("lib.zla");
  assert.equal(magic(archiveBytes), "ZBIN");
  assert.deepEqual(readBytes("lib2.zla"), archiveBytes, "ZBIN archive is deterministic");
  const archive = zbinView.parseZbin(archiveBytes);
  assert.equal(archive.kindName, "archive");
  assert.equal(archive.members.length, 1);
  assert.equal(archive.members[0].name, "lib.zlo");
  assert.deepEqual(archive.members[0].object, libObjectBytes);
  const listed = run(obrar, ["t", "lib.zla"]).stdout;
  assert.match(listed, new RegExp(`^lib\\.zlo ${libObjectBytes.length}$`, "m"));

  /* Archive --sort name is input-order independent. */
  fs.copyFileSync(path.join(work, "lib.zlo"), path.join(work, "b.zlo"));
  fs.copyFileSync(path.join(work, "lib.zlo"), path.join(work, "a.zlo"));
  run(obrar, ["r", "pair1.zla", "b.zlo", "a.zlo", "--sort", "name"]);
  run(obrar, ["r", "pair2.zla", "a.zlo", "b.zlo", "--sort", "name"]);
  assert.deepEqual(readBytes("pair1.zla"), readBytes("pair2.zla"));
  assert.equal(
    run(obrar, ["t", "pair1.zla"]).stdout,
    run(obrar, ["t", "pair2.zla"]).stdout,
    "name-sorted archive order is deterministic",
  );
  assert.match(run(obrar, ["t", "pair1.zla"]).stdout.split(/\r?\n/)[0], /^a\.zlo /);

  run(obrld, ["main.zlo", "lib.zla", "--entry", "main", "--stack", "65536", "-debug", "-o", "linked.zbin"]);
  run(obrld, ["main.zlo", "lib.zla", "--entry", "main", "--stack", "65536", "-debug", "-o", "linked2.zbin"]);
  const linkedBytes = readBytes("linked.zbin");
  assert.equal(magic(linkedBytes), "ZBIN");
  assert.deepEqual(readBytes("linked2.zbin"), linkedBytes, "ZBIN link is deterministic");
  const linked = zbinView.parseZbin(linkedBytes);
  assert.equal(linked.kindName, "executable");
  const linkedMain = linked.symbols.find((symbol) => symbol.name === "main");
  const linkedTriple = linked.symbols.find((symbol) => symbol.name === "triple");
  assert.ok(linkedMain && linkedTriple);
  assert.equal(linkedTriple.bindingName, "export");
  assert.equal(linked.entry, linkedMain.offset);
  assert.equal(linked.relocations.length, 1);
  assert.equal(linked.symbols[linked.relocations[0].symbol].name, "triple");
  assert.ok(linked.symbols.every((symbol) => symbol.bindingName !== "import"));
  const linkedSidecarBytes = readBytes("linked.zbin.debug");
  const linkedSidecarText = assertUtf8NoNul(linkedSidecarBytes, "linked debug sidecar");
  assert.ok(linkedSidecarText.startsWith("obr-zbin-debug 1\n"));
  const linkedDebug = zbinView.validateZbinDebug(linkedSidecarBytes, linked);
  assert.equal(linkedDebug.entries.length, linked.code.data.length / 16);
  assert.equal(linkedDebug.entries[0].file, "");
  assert.equal(linkedDebug.entries[0].function, "");
  assert.equal(linkedDebug.entries[0].text, "nop");
  assert.equal(linkedDebug.entries[1].file, "zcp3main.obr");
  assert.equal(linkedDebug.entries[1].function, "main");
  const linkedLine = 4; /* if (triple(7L) != 21L) return 1; */
  const linkedEntry = zbinView.debugEntryForLine(linkedDebug, linkedLine);
  assert.equal(linkedEntry.file, "zcp3main.obr");
  assert.equal(linkedEntry.function, "main");
  assert.match(zbinView.debugErrorLocationAtPc(linkedDebug, linkedEntry.pc), /file=zcp3main\.obr function=main/);
  assert.ok(linkedDebug.entries.some((entry) => entry.file === "zcp3lib.obr" && entry.function === "triple" && entry.line === 4),
    "archive member source location is merged from archive debug sidecar");
  assert.ok(zbinView.validateZbinDebug(readBytes("linked.zbin.debug"), linked).kind === 1);

  /* Shared image path also produces a valid ZBIN kind=2 container. */
  fs.writeFileSync(path.join(work, "shared.obr"), "export deRfun twice(long x): long {\n  return x * 2L;\n}\n", "utf8");
  run(obrc, ["shared.obr", "-shared", "-o", "libshared.zbin"]);
  const shared = zbinView.parseZbin(readBytes("libshared.zbin"));
  assert.equal(shared.kindName, "shared");
  assert.ok(shared.symbols.some((symbol) => symbol.name === "twice" && symbol.bindingName === "export"));

  /* ---------------------------------------------------------------------- */
  /* 3. Negative cases: no silent fallback, located errors, no output file. */
  /* ---------------------------------------------------------------------- */
  const badUnion = "union U { long x; }\ndeRfun main(): int {\n  set[U] s = new set[U]();\n  return 0;\n}\n";
  fs.writeFileSync(path.join(work, "bad-union.obr"), badUnion, "utf8");
  const unionResult = run(obrc, ["bad-union.obr", "-o", "bad-union.bin"], 1);
  assert.match(unionResult.stderr, /bad-union\.obr:3: main:/);
  assert.equal(fs.existsSync(path.join(work, "bad-union.bin")), false);

  fs.writeFileSync(path.join(work, "bad-syntax.obr"), "deRfun main(): int {\n  return\n}\n", "utf8");
  const syntaxResult = run(obrc, ["bad-syntax.obr", "-o", "bad-syntax.bin"], 1);
  assert.match(syntaxResult.stderr, /bad-syntax\.obr: line \d+:/);
  assert.equal(fs.existsSync(path.join(work, "bad-syntax.bin")), false);

  const unresolved = run(obrld, ["main.zlo", "--entry", "main", "--stack", "65536", "-o", "unresolved.zbin"], 1);
  assert.match(unresolved.stderr, /triple/);
  assert.equal(fs.existsSync(path.join(work, "unresolved.zbin")), false);

  // Check both bare markers and otherwise valid containers with a foreign
  // marker. A mixed link/archive must not publish an image or debug sidecar.
  for (const marker of ["ZLO1", "ZLA1", "ZPB1", "ZNB1", "ZZAP"]) {
    const disguised = Buffer.from(libObjectBytes);
    disguised.write(marker, 0, "ascii");
    for (const data of [Buffer.from(marker, "ascii"), disguised]) {
      fs.writeFileSync(path.join(work, "old-format.zlo"), data);
      const oldLink = run(obrld, ["main.zlo", "old-format.zlo", "-debug", "-o", "old-link.zbin"], 1);
      assert.match(oldLink.stderr, /不是 ZBIN.*old-format\.zlo/u);
      const oldArchive = run(obrar, ["r", "old-archive.zla", "lib.zlo", "old-format.zlo", "--debug"], 1);
      assert.match(oldArchive.stderr, /不是 ZBIN.*old-format\.zlo/u);
      const listing = run(obrar, ["t", "old-format.zlo"], 1);
      assert.match(listing.stderr, /old-format\.zlo.*不是 ZBIN kind=5/u);
      assert.equal(listing.stdout, "");
      for (const file of ["old-link.zbin", "old-link.zbin.debug", "old-archive.zla", "old-archive.zla.debug"]) {
        assert.equal(fs.existsSync(path.join(work, file)), false, `${marker}: unexpected ${file}`);
      }
    }
  }

  const nestedArchive = run(obrar, ["r", "bad.zla", "lib.zla"], 1);
  assert.match(nestedArchive.stderr, /kind=4|不是 ZBIN/);
  assert.equal(fs.existsSync(path.join(work, "bad.zla")), false);

  /* Exercise the former sibling special case and the same cache used by build-guest. */
  // The compiler's bundled libraries contain obr.sys.math; use an isolated copy for this fixture.
  const isolatedCompiler = path.join(work, `obrc${suffix}`);
  fs.copyFileSync(obrc, isolatedCompiler);
  if (process.platform === "win32") {
    const compilerDir = path.dirname(obrc);
    for (const name of fs.readdirSync(compilerDir).filter((file) => file.endsWith(".dll"))) {
      fs.copyFileSync(path.join(compilerDir, name), path.join(work, name));
    }
  }
  process.env.ZEROS_ZBIN_OBRC = isolatedCompiler;
  const modules = path.join(work, "modules");
  fs.mkdirSync(modules);
  const write = (name, contents) => fs.writeFileSync(path.join(modules, name), contents);
  write("main.obr", "import obr.sys.math;\ndeRfun main(): int { return fixtureValue(); }\n");
  write("obr.sys.math.mr", "deRfun fixtureValue(): int;\n");
  write("obr.sys.math.obr", "deRfun fixtureValue(): int { return 99; }\n");
  const source = path.join(modules, "main.obr");
  const implicit = run(isolatedCompiler, [source, "-o", "implicit.zbin"], 1);
  assert.match(implicit.stderr, /fixtureValue/u);
  assert.equal(fs.existsSync(path.join(work, "implicit.zbin")), false);
  run(isolatedCompiler, [source, path.join(modules, "obr.sys.math.obr"), "-o", "explicit.zbin"]);
  write("obr.sys.math.manifest", "module obr.sys.math\nimpl math-impl.obr\n");
  write("math-impl.obr", "import fixtureleaf;\ndeRfun fixtureValue(): int { return fixtureLeaf(); }\n");
  write("fixtureleaf.mr", "deRfun fixtureLeaf(): int;\n");
  write("fixtureleaf.manifest", "module fixtureleaf\nimpl leaf-impl.obr\n");
  write("leaf-impl.obr", "deRfun fixtureLeaf(): int { return 7; }\n");
  const root = path.join(work, "guest");
  const output = path.join(root, "bin", "fixture");
  const build = () => buildGuestImages({
    repoRoot: work, root, targets: [{ id: "bin/fixture", kind: 1, output, sources: [source], includes: [modules], flags: [] }],
    incremental: true, cacheDir: path.join(work, "cache"), cacheMaxBytes: 0, jobs: 1,
    validate: (stage) => {
      const built = zbinView.parseZbin(fs.readFileSync(path.join(stage, "bin", "fixture")));
      assert.equal(built.kindName, "executable");
      assert.ok(built.symbols.every(({ bindingName }) => bindingName !== "import"));
    },
  });
  assert.equal((await build()).misses, 1);
  const original = fs.readFileSync(output);
  write("obr.sys.math.obr", "deRfun fixtureValue(): int { return 100; }\n");
  assert.equal((await build()).hits, 1, "undeclared sibling must not affect the cache");
  assert.deepEqual(fs.readFileSync(output), original);
  write("leaf-impl.obr", "deRfun fixtureLeaf(): int { return 8; }\n");
  assert.equal((await build()).misses, 1, "transitive declared implementation must invalidate the cache");
  const updated = fs.readFileSync(output);
  assert.notDeepEqual(updated, original);
  write("replacement.obr", "deRfun fixtureLeaf(): int { return 9; }\n");
  write("fixtureleaf.manifest", "module fixtureleaf\nimpl replacement.obr\n");
  assert.equal((await build()).misses, 1, "changing the transitive manifest must invalidate the cache");
  assert.notDeepEqual(fs.readFileSync(output), updated);
  assert.equal((await build()).hits, 1);

  console.log("zcp3-obr: full/object/archive/link ZBIN, 64-reg ZCP3 disasm, debug map, determinism, located negatives and manifest-only cache closure ok");
} finally {
  if (compilerOverride === undefined) delete process.env.ZEROS_ZBIN_OBRC;
  else process.env.ZEROS_ZBIN_OBRC = compilerOverride;
  fs.rmSync(work, { recursive: true, force: true });
}
