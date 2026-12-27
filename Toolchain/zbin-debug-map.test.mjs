/**
 * C1 ZBIN/ZCP3 debug sidecar and codec regression.
 *
 * Exercises zbin-tool debug map output, obr-zbin-debug 1 sidecar parsing,
 * cross-checking against ZBIN images (codeHash/kind/formatVersion/codeBytes),
 * PC/line/error-map views in ObrLanguageTools codecs and the Debugger tool,
 * truncated/mismatched/NUL/invalid-UTF-8 rejection, and located ZCP3 errors.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const tool = path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "zbin-tool.exe" : "zbin-tool");
const debuggerTool = path.join(repo, "Compiler/Debugger/Tools/ztrace-zbin-map.mjs");
assert.ok(fs.existsSync(tool), `zbin-tool is missing at ${tool}; build ObrCompiler first`);
assert.ok(fs.existsSync(debuggerTool), `ztrace-zbin-map.mjs is missing at ${debuggerTool}`);

const require = createRequire(import.meta.url);
const zbinView = require(path.resolve(repo, "Compiler/ObrLanguageTools/codecs/zbinView.js"));
const objectView = require(path.resolve(repo, "Compiler/ObrLanguageTools/codecs/objectView.js"));
const debugSidecar = require(path.resolve(repo, "Compiler/ObrLanguageTools/codecs/debugSidecar.js"));

const work = fs.mkdtempSync(path.join(os.tmpdir(), "zbin-debug-map-test-"));

function runTool(args, expectedStatus = 0) {
  const result = spawnSync(tool, args, { cwd: work, encoding: "utf8", windowsHide: true, timeout: 60000 });
  if (expectedStatus !== null) {
    assert.equal(
      result.status,
      expectedStatus,
      `zbin-tool ${args.join(" ")} failed (status ${result.status}):\n${result.stdout}\n${result.stderr}`,
    );
  }
  return result;
}

function runDebugger(args, expectedStatus = 0) {
  const result = spawnSync(process.execPath, [debuggerTool, ...args], {
    cwd: work,
    encoding: "utf8",
    windowsHide: true,
    timeout: 60000,
  });
  if (expectedStatus !== null) {
    assert.equal(
      result.status,
      expectedStatus,
      `ztrace-zbin-map ${args.join(" ")} failed (status ${result.status}):\n${result.stdout}\n${result.stderr}`,
    );
  }
  return result;
}

function assertUtf8NoNul(bytes, label) {
  assert.equal(Buffer.from(bytes).indexOf(0), -1, `${label}: text must not contain NUL`);
  const decoded = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(bytes));
  assert.ok(decoded.length > 0, `${label}: text must not be empty`);
  return decoded;
}

function sidecarWithBody(sidecarText, mutate) {
  const newline = sidecarText.indexOf("\n");
  const header = sidecarText.slice(0, newline);
  const body = JSON.parse(sidecarText.slice(newline + 1));
  mutate(body);
  return `${header}\n${JSON.stringify(body, null, 2)}\n`;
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
  /* ---------------------------------------------------------------------- */
  /* 1. zbin-tool build emits ZBIN + obr-zbin-debug 1 sidecar.               */
  /* ---------------------------------------------------------------------- */
  fs.writeFileSync(path.join(work, "sample.zasm"), [
    ".kind object",
    ".ro 1122334455667788",
    ".data 99aabbccddeeff00",
    ".datamem 16",
    ".align ro 8",
    ".export main code 0 48",
    ".export consts ro 0 8",
    ".local data_sym data 0 8",
    ".import puts lib.io",
    ".reloc code 8 3 address 0",
    ".reloc ro 0 0 address 0",
    ".reloc data 0 2 address 0",
    "const r1,0,0,0,0,42",
    "mov r2,r1,0,0,0,0",
    "halt",
    "",
  ].join("\n"), "utf8");
  fs.writeFileSync(path.join(work, "sample.sites.tsv"), "10\tsample.obr\tmain\n11\tsample.obr\tmain\n12\tsample.obr\tmain\n", "utf8");
  runTool(["build", "sample.zasm", "--kind", "object", "-o", "sample.zlo",
    "--debug", "sample.zlo.debug", "--sites", "sample.sites.tsv", "--base-pc", "0x1000", "--quiet"]);

  const sampleBytes = fs.readFileSync(path.join(work, "sample.zlo"));
  const sidecarBytes = fs.readFileSync(path.join(work, "sample.zlo.debug"));
  const sidecarText = assertUtf8NoNul(sidecarBytes, "sidecar");
  assert.ok(sidecarText.startsWith("obr-zbin-debug 1\n"), "sidecar carries version header");
  assert.match(sidecarText, /"schema": "zeros\.zbin\.debug\/1"/);
  assert.match(sidecarText, /"codeHash": "fnv1a64:[0-9a-f]{16}"/);

  const debug = debugSidecar.parseDebug(sidecarBytes);
  assert.equal(debug.format, "zbin");
  assert.equal(debug.version, 1);
  assert.equal(debug.formatVersion, 1);
  assert.equal(debug.kind, 4);
  assert.equal(debug.basePc, 0x1000);
  assert.equal(debug.codeBytes, 48);
  assert.equal(debug.entries.length, 3);
  assert.equal(debug.entries[0].instruction, 0);
  assert.equal(debug.entries[0].codeOffset, 0);
  assert.equal(debug.entries[0].line, 10);
  assert.equal(debug.entries[0].file, "sample.obr");
  assert.equal(debug.entries[0].function, "main");
  assert.equal(debug.entries[0].text, "const r1,0,0,0,0,42");
  assert.equal(debug.entries[1].pc, 0x1010);
  assert.equal(debug.entries[2].pc, 0x1020);
  assert.equal(debug.codeHash, zbinView.zbinCodeHash(zbinView.parseZbin(sampleBytes).code.data));

  /* Legacy debug sidecar compatibility is preserved. */
  const legacy = debugSidecar.parseDebug("obr-debug 2\n0\tmain.obr\t1\tmain\n");
  assert.equal(legacy.version, 2);
  assert.equal(legacy.sites.length, 1);
  assert.equal(debugSidecar.formatSite(debug.entries[0]), "sample.obr:10  main");
  assert.equal(debugSidecar.parseDebug(""), null);

  /* ZBIN structure + preview codecs. */
  const image = zbinView.parseZbin(sampleBytes);
  assert.equal(image.kindName, "object");
  assert.equal(image.sections.length, 6);
  assert.deepEqual(image.sections.map((section) => section.name), ["CODE", "RO", "DATA", "STR", "SYM", "REL"]);
  assert.equal(image.code.data.length, 48);
  assert.equal(image.sections.find((section) => section.name === "DATA").memorySize, 16n);
  assert.deepEqual(image.symbols.map((symbol) => symbol.name), ["main", "consts", "data_sym", "puts"]);
  assert.equal(image.symbols[3].bindingName, "import");
  assert.equal(image.symbols[3].moduleName, "lib.io");
  assert.equal(image.relocations.length, 3);
  assert.equal(image.relocations[0].kindName, "address");

  const validated = zbinView.validateZbinDebug(sidecarBytes, image);
  assert.equal(validated.codeBytes, 48);
  const previewText = zbinView.formatZbinText(sampleBytes, sidecarBytes);
  assert.match(previewText, /; ZBIN format=1 kind=4\(object\)/);
  assert.match(previewText, /SECTION CODE offset=\d+ size=48/);
  assert.match(previewText, /SECTION RO /);
  assert.match(previewText, /SECTION DATA /);
  assert.match(previewText, /SYMBOL 0 main binding=export section=CODE offset=0 size=48/);
  assert.match(previewText, /SYMBOL 3 puts binding=import section=CODE offset=0 size=0 module=lib\.io/);
  assert.match(previewText, /RELOC 0 section=CODE offset=8 symbol=3 kind=address addend=0/);
  assert.match(previewText, /; debug format=obr-zbin-debug\/1 kind=4 basePc=0x0000000000001000 codeBytes=48/);
  assert.match(previewText, /; debug #1 pc=0x0000000000001010 line=11 file=sample\.obr function=main: mov r2,r1,0,0,0,0/);
  assert.equal(objectView.isZbin(sampleBytes), true);
  assert.equal(objectView.isLinkProduct(sampleBytes), true);
  assert.equal(objectView.formatObjectText(sampleBytes, sidecarBytes), previewText);

  /* PC / line / error-map views. */
  const entry11 = zbinView.debugEntryAtPc(debug, 0x1010);
  assert.equal(entry11.line, 11);
  assert.equal(entry11.instruction, 1);
  assert.equal(zbinView.findDebugEntryAtPc(debug, 0x1014), null);
  assert.equal(zbinView.findDebugEntryAtPc(debug, 0x0ff0), null);
  assert.equal(zbinView.debugErrorLocationAtPc(debug, 0x1010),
    "pc=0x0000000000001010 instruction #1 (line 11) file=sample.obr function=main");
  assert.equal(zbinView.debugEntryForLine(debug, 12).pc, 0x1020);
  assert.equal(zbinView.debugEntryForLine(debug, 10).instruction, 0);
  assert.match(zbinView.formatZbinDebugText(debug), /#1 codeOffset=0x0000000000000010 pc=0x0000000000001010 line=11/);
  const errorMap = zbinView.formatZbinErrorMap(debug);
  assert.match(errorMap, /pc=0x0000000000001000 instruction #0 \(line 10\) file=sample\.obr function=main: const r1,0,0,0,0,42/);
  assert.match(errorMap, /pc=0x0000000000001020 instruction #2 \(line 12\) file=sample\.obr function=main: halt/);
  assert.throws(() => zbinView.debugEntryAtPc(debug, 0x1004), /DebugLocation.*pc=0x0000000000001004.*aligned/);
  assert.throws(() => zbinView.debugErrorLocationAtPc(debug, 0x2000), /DebugLocation.*pc=0x0000000000002000.*outside/);
  assert.throws(() => zbinView.debugEntryForLine(debug, 999), /no instruction for source line 999/);
  assert.throws(() => zbinView.debugEntryForLine(debug, 0), /source line must be >= 1/);

  /* C++ debug command views and regenerated sidecar determinism. */
  const pcOutput = JSON.parse(runTool(["debug", "sample.zlo", "--sites", "sample.sites.tsv",
    "--base-pc", "0x1000", "--pc", "0x1010", "--json"]).stdout);
  assert.equal(pcOutput.pc, 0x1010);
  assert.equal(pcOutput.line, 11);
  assert.equal(pcOutput.file, "sample.obr");
  assert.equal(pcOutput.function, "main");
  const lineOutput = runTool(["debug", "sample.zlo", "--sites", "sample.sites.tsv",
    "--base-pc", "0x1000", "--line", "12"]).stdout;
  assert.match(lineOutput, /pc=0x0000000000001020/);
  const errorMapOutput = runTool(["debug", "sample.zlo", "--sites", "sample.sites.tsv",
    "--base-pc", "0x1000", "--error-map"]).stdout;
  assert.match(errorMapOutput, /pc=0x0000000000001010 instruction #1 \(line 11\) file=sample\.obr function=main: mov r2,r1,0,0,0,0/);
  const textOutput = runTool(["debug", "sample.zlo", "--sites", "sample.sites.tsv",
    "--base-pc", "0x1000", "--text"]).stdout;
  assert.match(textOutput, /basePc=0x0000000000001000 codeBytes=48 entries=3/);
  assert.match(textOutput, /#1 codeOffset=0x0000000000000010 pc=0x0000000000001010 line=11 file=sample\.obr function=main: mov r2,r1,0,0,0,0/);
  const debugJson = JSON.parse(runTool(["debug", "sample.zlo", "--sites", "sample.sites.tsv",
    "--base-pc", "0x1000", "--json"]).stdout);
  assert.equal(debugJson.schema, "zeros.zbin.debug/1");
  assert.equal(debugJson.basePc, 0x1000);
  assert.equal(debugJson.instructionCount, 3);
  assert.equal(debugJson.entries[2].file, "sample.obr");
  const errorAt = runTool(["debug", "sample.zlo", "--sites", "sample.sites.tsv",
    "--base-pc", "0x1000", "--error-at", "0x1004"], 1);
  assert.match(errorAt.stderr, /ZBIN emitter DebugLocation/);
  assert.match(errorAt.stderr, /pc=0x0000000000001004/);
  const missingLine = runTool(["debug", "sample.zlo", "--sites", "sample.sites.tsv",
    "--base-pc", "0x1000", "--line", "999"], 1);
  assert.match(missingLine.stderr, /no instruction for source line 999/);
  runTool(["debug", "sample.zlo", "--sites", "sample.sites.tsv", "--base-pc", "0x1000",
    "--sidecar", "sample.regenerated.debug"]);
  assert.deepEqual(fs.readFileSync(path.join(work, "sample.regenerated.debug")), sidecarBytes,
    "debug --sidecar reproduces the emitted sidecar byte-for-byte");

  /* Debugger tool views share the codecs. */
  const debugView = runDebugger(["view", "sample.zlo", "--debug", "sample.zlo.debug"]).stdout;
  assert.match(debugView, /SECTION CODE/);
  assert.match(debugView, /; debug #1 pc=0x0000000000001010 line=11/);
  const debugMap = JSON.parse(runDebugger(["map", "--debug", "sample.zlo.debug",
    "--image", "sample.zlo", "--pc", "0x1010", "--json"]).stdout);
  assert.equal(debugMap.pc, 0x1010);
  assert.equal(debugMap.line, 11);
  assert.equal(debugMap.file, "sample.obr");
  assert.equal(debugMap.function, "main");
  assert.match(debugMap.location, /pc=0x0000000000001010 instruction #1 \(line 11\) file=sample\.obr function=main/);
  const debugLine = JSON.parse(runDebugger(["line", "--debug", "sample.zlo.debug",
    "--image", "sample.zlo", "--line", "12", "--json"]).stdout);
  assert.equal(debugLine.pc, 0x1020);
  const debugErrors = JSON.parse(runDebugger(["errors", "--debug", "sample.zlo.debug",
    "--image", "sample.zlo", "--json"]).stdout);
  assert.equal(debugErrors.length, 3);
  assert.match(debugErrors[1].location, /instruction #1 \(line 11\)/);

  /* ObrLanguageTools preview worker consumes ZBIN + sibling .debug. */
  fs.writeFileSync(path.join(work, "preview.zlo"), sampleBytes);
  fs.writeFileSync(path.join(work, "preview.zlo.debug"), sidecarBytes);
  const previewResult = await preview(path.join(work, "preview.zlo"));
  assert.equal(previewResult.error, undefined, previewResult.error);
  assert.match(previewResult.text, /; ZBIN format=1 kind=4\(object\)/);
  assert.match(previewResult.text, /; debug #1 pc=0x0000000000001010 line=11 file=sample\.obr function=main/);
  fs.writeFileSync(path.join(work, "badpreview.zlo"), sampleBytes);
  fs.writeFileSync(path.join(work, "badpreview.zlo.debug"),
    sidecarWithBody(sidecarText, (body) => { body.codeHash = "fnv1a64:0000000000000000"; }));
  const badPreview = await preview(path.join(work, "badpreview.zlo"));
  assert.match(badPreview.error, /codeHash mismatch/);

  /* ---------------------------------------------------------------------- */
  /* 2. Sidecar truncation / mismatch / NUL / invalid UTF-8 rejection.       */
  /* ---------------------------------------------------------------------- */
  assert.throws(() => debugSidecar.parseZbinDebug(sidecarText.slice(0, sidecarText.length - 24)),
    /truncated|invalid JSON/);
  assert.throws(() => debugSidecar.parseZbinDebug("obr-zbin-debug 1"),
    /truncated.*header/);
  assert.throws(() => debugSidecar.parseZbinDebug(`obr-zbin-debug 1\n${Buffer.from([0x00]).toString("latin1")}`),
    /NUL/);
  const nulBuffer = Buffer.concat([sidecarBytes.subarray(0, 30), Buffer.from([0x00]), sidecarBytes.subarray(30)]);
  assert.throws(() => debugSidecar.parseZbinDebug(nulBuffer), /NUL/);
  const badUtf8 = Buffer.from(sidecarBytes);
  const fileAt = badUtf8.indexOf(Buffer.from("sample.obr", "utf8"));
  assert.ok(fileAt > 0);
  badUtf8[fileAt] = 0xff;
  assert.throws(() => debugSidecar.parseZbinDebug(badUtf8), /invalid UTF-8/);

  assert.throws(() => zbinView.validateZbinDebug(sidecarWithBody(sidecarText, (body) => {
    body.codeBytes = 32;
    body.instructionCount = 2;
    body.entries = body.entries.slice(0, 2);
  }), image), /codeBytes mismatch/);
  assert.throws(() => zbinView.validateZbinDebug(sidecarWithBody(sidecarText, (body) => {
    body.kind = 1;
  }), image), /kind mismatch/);
  assert.throws(() => zbinView.validateZbinDebug(sidecarWithBody(sidecarText, (body) => {
    body.codeHash = "fnv1a64:0000000000000000";
  }), image), /codeHash mismatch/);
  assert.throws(() => debugSidecar.parseZbinDebug(sidecarWithBody(sidecarText, (body) => {
    body.basePc = 0x1004;
  })), /invalid basePc/);
  assert.throws(() => debugSidecar.parseZbinDebug(sidecarWithBody(sidecarText, (body) => {
    body.entries[1].pc += 16;
  })), /pc mismatch/);
  assert.throws(() => debugSidecar.parseZbinDebug(sidecarWithBody(sidecarText, (body) => {
    body.entries[1].instruction = 2;
  })), /instruction mismatch/);
  assert.throws(() => debugSidecar.parseZbinDebug(sidecarWithBody(sidecarText, (body) => {
    body.instructions = 3;
    delete body.instructionCount;
  })), /instructionCount mismatch/);
  const mismatchSidecar = sidecarWithBody(sidecarText, (body) => {
    body.codeHash = "fnv1a64:0000000000000000";
  });
  fs.writeFileSync(path.join(work, "mismatch.debug"), mismatchSidecar, "utf8");
  const mismatchedDebugger = runDebugger(["map", "--debug", "mismatch.debug", "--image", "sample.zlo",
    "--pc", "0x1000", "--json"], 1);
  assert.match(mismatchedDebugger.stderr, /codeHash mismatch/);

  /* ZBIN container truncation/mutation rejection in the codec. */
  const assertZbinRejects = (bytes, pattern, label) => {
    assert.throws(() => zbinView.parseZbin(bytes), pattern, label);
  };
  assertZbinRejects(sampleBytes.subarray(0, sampleBytes.length - 1), /fileBytes|truncated|out of bounds/, "truncated tail");
  assertZbinRejects(Buffer.concat([sampleBytes, Buffer.from([0])]), /fileBytes|trailing|out of bounds/, "appended tail");
  const badMagic = Buffer.from(sampleBytes); badMagic[0] = 0x58;
  assertZbinRejects(badMagic, /magic/, "bad magic");
  const badVersion = Buffer.from(sampleBytes); badVersion[4] = 2;
  assertZbinRejects(badVersion, /formatVersion/, "bad version");
  const badKind = Buffer.from(sampleBytes); badKind[6] = 9;
  assertZbinRejects(badKind, /kind/, "bad kind");
  const badRights = Buffer.from(sampleBytes); badRights[64 + 40] = 7;
  assertZbinRejects(badRights, /rights/, "bad CODE rights");
  const truncatedHeader = sampleBytes.subarray(0, 63);
  assertZbinRejects(truncatedHeader, /header truncated/, "truncated header");

  /* ---------------------------------------------------------------------- */
  /* 3. Located errors: source line + instruction + PC + field + site.       */
  /* ---------------------------------------------------------------------- */
  fs.writeFileSync(path.join(work, "bad.zasm"), ".kind object\nnop\nload r1,r2,0,0,3,0\n", "utf8");
  fs.writeFileSync(path.join(work, "bad.sites.tsv"), "1\tbad.obr\tbadFn\n2\tbad.obr\tbadFn\n", "utf8");
  const badBuild = runTool(["build", "bad.zasm", "-o", "bad.zlo", "--sites", "bad.sites.tsv"], 1);
  assert.match(badBuild.stderr, /bad\.zasm:3/);
  assert.match(badBuild.stderr, /ZBIN emitter InvalidInstruction/);
  assert.match(badBuild.stderr, /ZCP3 InvalidWidth/);
  assert.match(badBuild.stderr, /pc=0x0000000000000010/);
  assert.match(badBuild.stderr, /instruction #1 \(line 2\) file=bad\.obr function=badFn/);
  assert.match(badBuild.stderr, /field=W/);

  const wrongSiteCount = runTool(["build", "sample.zasm", "-o", "wrong.zlo",
    "--sites", "bad.sites.tsv"], 1);
  assert.match(wrongSiteCount.stderr, /sites count 2 does not match instruction count 3/);
  const nulSites = Buffer.concat([Buffer.from("10\tsample.obr\tmain\n"), Buffer.from([0]), Buffer.from("\n")]);
  fs.writeFileSync(path.join(work, "nul.sites.tsv"), nulSites);
  const badSitesNul = runTool(["build", "sample.zasm", "-o", "nul.zlo", "--sites", "nul.sites.tsv"], 1);
  assert.match(badSitesNul.stderr, /NUL byte is not allowed/);
  fs.writeFileSync(path.join(work, "utf8.sites.tsv"), Buffer.from([0x31, 0x30, 0x09, 0xff, 0x0a, 0x09, 0x66, 0x0a]));
  const badSitesUtf8 = runTool(["build", "sample.zasm", "-o", "utf8.zlo", "--sites", "utf8.sites.tsv"], 1);
  assert.match(badSitesUtf8.stderr, /invalid UTF-8/);
  assert.throws(() => debugSidecar.parseZbinDebug(
    sidecarWithBody(sidecarText, (body) => { body.entries[0].file = "bad\u0000name"; }),
  ), /NUL/);

  /* ---------------------------------------------------------------------- */
  /* 4. All five ZBIN kinds through tool + codec (object/archive/exec/shared/driver) */
  /* ---------------------------------------------------------------------- */
  fs.writeFileSync(path.join(work, "helper.zasm"), ".kind object\n.export helper code 0 16\nhalt\n", "utf8");
  fs.writeFileSync(path.join(work, "entry.zasm"), [
    ".kind object",
    ".export entry code 0 32",
    ".import helper -",
    ".reloc code 8 1 address 0",
    "const r1,0,0,0,0,5",
    "halt",
    "",
  ].join("\n"), "utf8");
  fs.writeFileSync(path.join(work, "shared.zasm"), ".kind shared\n.export libinit code 0 16\nhalt\n", "utf8");
  fs.writeFileSync(path.join(work, "driver.zasm"), ".kind driver\n.stack 4096\n.entry 0\nnop\nhalt\n", "utf8");
  runTool(["build", "helper.zasm", "-o", "helper.zlo", "--quiet"]);
  runTool(["build", "entry.zasm", "-o", "entry.zlo", "--quiet"]);
  runTool(["archive", "--member", "helper.zlo=helper.zlo", "-o", "lib.zla", "--sort", "name", "--quiet"]);
  fs.writeFileSync(path.join(work, "link.sites.tsv"),
    "20\tentry.obr\tentry\n21\tentry.obr\tentry\n10\thelper.obr\thelper\n", "utf8");
  runTool(["link", "entry.zlo", "lib.zla", "--kind", "executable", "--entry", "entry",
    "--stack", "65536", "-o", "app.zbin", "--debug", "app.zbin.debug",
    "--sites", "link.sites.tsv", "--base-pc", "0x2000", "--quiet"]);
  runTool(["build", "shared.zasm", "-o", "libshared.zbin", "--quiet"]);
  runTool(["build", "driver.zasm", "-o", "drv.zbin", "--quiet"]);

  const archive = zbinView.parseZbin(fs.readFileSync(path.join(work, "lib.zla")));
  assert.equal(archive.kindName, "archive");
  assert.equal(archive.members.length, 1);
  assert.equal(archive.members[0].name, "helper.zlo");
  assert.match(zbinView.formatZbinText(fs.readFileSync(path.join(work, "lib.zla"))),
    /; ZBIN format=1 kind=5\(archive\).*MEMBER 0 name=helper\.zlo/s);
  const linkedBytes = fs.readFileSync(path.join(work, "app.zbin"));
  const linked = zbinView.parseZbin(linkedBytes);
  assert.equal(linked.kindName, "executable");
  assert.equal(linked.symbols.find((symbol) => symbol.name === "helper")?.bindingName, "export");
  const linkedDebug = zbinView.parseZbinWithDebug(linkedBytes, fs.readFileSync(path.join(work, "app.zbin.debug")));
  assert.equal(linkedDebug.debug.entries.length, 3);
  assert.equal(linkedDebug.debug.entries[2].file, "helper.obr");
  assert.match(zbinView.formatZbinText(linkedBytes, fs.readFileSync(path.join(work, "app.zbin.debug"))),
    /; debug #2 pc=0x0000000000002020 line=10 file=helper\.obr function=helper: halt/);
  const shared = zbinView.parseZbin(fs.readFileSync(path.join(work, "libshared.zbin")));
  assert.equal(shared.kindName, "shared");
  assert.deepEqual(shared.symbols.map((symbol) => [symbol.name, symbol.bindingName]), [["libinit", "export"]]);
  const driverImage = zbinView.parseZbin(fs.readFileSync(path.join(work, "drv.zbin")));
  assert.equal(driverImage.kindName, "driver");
  assert.equal(driverImage.stackBytes, 4096n);
  assert.equal(driverImage.sections.length, 1);

  console.log(
    "zbin-debug-map: sidecar roundtrip/cross-check, 5 ZBIN kinds, PC/line/error-map codecs, " +
      "truncation/mismatch/NUL/UTF-8 rejection and located errors ok",
  );
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
