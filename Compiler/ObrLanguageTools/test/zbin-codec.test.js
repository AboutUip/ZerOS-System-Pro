"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Worker } = require("node:worker_threads");
const zbinView = require("../codecs/zbinView");
const debugSidecar = require("../codecs/debugSidecar");
const { executable } = require("../src/compiler");

/* 128 B minimal ZBIN executable: 64 B header + 48 B directory + 16 B halt. */
const MINIMAL_HEX =
  "5a42494e010001008000000000000000000000000000000040000000000000000100000000000000" +
  "00000100000000000000000000000000000000000000000001000000000000007000000000000000" +
  "10000000000000001000000000000000100000000000000005000000000000002800000000000000" +
  "0000000000000000";

function minimalImage() {
  return Buffer.from(MINIMAL_HEX, "hex");
}

function sidecarFor(input, basePc = 0x1000, firstInstruction = "halt") {
  const image = Buffer.isBuffer(input) || input instanceof Uint8Array ? zbinView.parseZbin(input) : input;
  const code = image.code.data;
  const entries = [];
  for (let index = 0; index < code.length / 16; index += 1) {
    entries.push({
      instruction: index,
      codeOffset: index * 16,
      pc: basePc + index * 16,
      line: 10 + index,
      file: "main.obr",
      function: "main",
      text: index === 0 ? firstInstruction : "nop",
    });
  }
  return `obr-zbin-debug 1\n${JSON.stringify({
    schema: "zeros.zbin.debug/1",
    format: "ZBIN",
    formatVersion: 1,
    kind: 1,
    kindName: "executable",
    basePc,
    codeBytes: code.length,
    codeHash: debugSidecar.zbinCodeHash(code),
    instructionCount: entries.length,
    entries,
  }, null, 2)}\n`;
}

test("platform decoding, sidecar and ZTrace use the same encoding rules", async t => {
  const { parseImageBuffer, protocolSourceIdentity, mapSample } = await import("../../Debugger/Tools/ztrace-perf-image.mjs");
  assert.deepEqual(protocolSourceIdentity, zbinView.protocolSourceIdentity);
  const bytes = minimalImage();
  const offset = 112;
  bytes.writeUInt16LE(56, offset);
  bytes.set([63, 2, 3], offset + 2);
  const instruction = "platform r63, r2, r3, 0, 0, 0x80010002";
  bytes.writeBigUInt64LE(0x80010002n, offset + 8);
  const sidecar = sidecarFor(bytes, 0x1000, instruction);
  const { debug } = zbinView.parseZbinWithDebug(bytes, sidecar);
  assert.match(zbinView.formatZbinText(bytes, sidecar), /platform D=63 A=2 B=3 C=0 W=0 I=0x0000000080010002/);
  assert.equal(parseImageBuffer(bytes).opcodes.platform, 1);
  assert.equal(mapSample(debug, 0x2000n, 0x2000n).text, instruction);
  assert.equal(mapSample(debug, 0x2001n, 0x2000n), null);

  // Reserved selectors still decode as u32; support for a selector is an execution decision.
  const max = Buffer.from(bytes);
  max.writeBigUInt64LE(0xffffffffn, offset + 8);
  assert.equal(parseImageBuffer(max).opcodes.platform, 1);
  assert.throws(() => zbinView.parseZbinWithDebug(max, sidecar), /codeHash mismatch/);

  const invalidCases = [
    [code => code.writeUInt16LE(57, offset), /unknown opcode 57/],
    [code => { code[offset + 2] = 64; }, /registers r0\.\.r63/],
    [code => { code[offset + 5] = 1; }, /C and W must be zero/],
    [code => { code[offset + 6] = 1; }, /C and W must be zero/],
    [code => { code[offset + 7] = 1; }, /reserved byte/],
    [code => code.writeBigUInt64LE(0x100000000n, offset + 8), /selector must fit u32/],
  ];
  for (const [mutate, error] of invalidCases) {
    const invalid = Buffer.from(bytes);
    mutate(invalid);
    assert.throws(() => zbinView.formatZbinText(invalid), error);
    assert.throws(() => parseImageBuffer(invalid), error);
    assert.throws(() => zbinView.parseZbinWithDebug(invalid, sidecarFor(invalid)), error);
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ztrace-platform-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "platform.zbin");
  fs.writeFileSync(file, bytes);
  fs.writeFileSync(`${file}.debug`, sidecar);
  assert.match((await preview(file)).text, /platform D=63 A=2 B=3.*I=0x0000000080010002/);
  const tool = path.resolve(__dirname, "../../Debugger/Tools/ztrace-zbin-map.mjs");
  const output = execFileSync(process.execPath, [tool, "map", "--image", file, "--debug", `${file}.debug`,
    "--code-base", "0x2000", "--pc", "0x2000", "--json"], { encoding: "utf8" });
  assert.equal(JSON.parse(output).text, instruction);
});

test("ZBIN codec parses minimal executable and debug sidecar views", () => {
  const bytes = minimalImage();
  assert.equal(zbinView.isZbin(bytes), true);
  const image = zbinView.parseZbin(bytes);
  assert.equal(image.kindName, "executable");
  assert.equal(image.sections[0].name, "CODE");
  assert.equal(image.code.data.length, 16);
  const sidecar = sidecarFor(bytes);
  const debug = debugSidecar.parseZbinDebug(sidecar);
  assert.equal(debug.format, "zbin");
  assert.equal(debug.entries[0].pc, 0x1000);
  assert.equal(zbinView.debugEntryAtPc(debug, 0x1000).line, 10);
  assert.equal(zbinView.debugEntryForLine(debug, 10).pc, 0x1000);
  assert.equal(
    zbinView.debugErrorLocationAtPc(debug, 0x1000),
    "pc=0x0000000000001000 instruction #0 (line 10) file=main.obr function=main",
  );
  const text = zbinView.formatZbinText(bytes, sidecar);
  assert.match(text, /; ZBIN format=1 kind=1\(executable\)/);
  assert.match(text, /SECTION CODE /);
  assert.match(text, /; debug #0 pc=0x0000000000001000 line=10 file=main\.obr function=main/);
  assert.match(text, /0x0000000000000000: halt D=0 A=0 B=0 C=0 W=0 I=0x0000000000000000/);
});

test("ZBIN codec rejects truncated images, mismatched sidecars, NUL and invalid UTF-8", () => {
  const bytes = minimalImage();
  const sidecar = sidecarFor(bytes);
  assert.throws(() => zbinView.parseZbin(bytes.subarray(0, bytes.length - 1)), /fileBytes|out of bounds/);
  assert.throws(() => zbinView.parseZbin(Buffer.concat([bytes, Buffer.from([0])])), /fileBytes|out of bounds/);
  const badMagic = Buffer.from(bytes);
  badMagic[0] = 0x58;
  assert.throws(() => zbinView.parseZbin(badMagic), /magic/);
  assert.throws(() => zbinView.parseZbin(bytes.subarray(0, 16)), /header truncated/);
  const wrongHash = sidecar.replace(/"codeHash": "fnv1a64:[0-9a-f]{16}"/, '"codeHash": "fnv1a64:0000000000000000"');
  assert.throws(() => zbinView.validateZbinDebug(wrongHash, zbinView.parseZbin(bytes)), /codeHash mismatch/);
  const wrongKind = sidecar.replace('"kind": 1', '"kind": 2');
  assert.throws(() => zbinView.validateZbinDebug(wrongKind, zbinView.parseZbin(bytes)), /kind mismatch/);
  assert.throws(() => debugSidecar.parseZbinDebug(sidecar.slice(0, sidecar.length - 20)), /truncated|invalid JSON/);
  assert.throws(() => debugSidecar.parseZbinDebug("obr-zbin-debug 1\n\u0000"), /NUL/);
  const badUtf8 = Buffer.from(sidecar, "utf8");
  const at = badUtf8.indexOf(Buffer.from("main.obr", "utf8"));
  badUtf8[at] = 0xff;
  assert.throws(() => debugSidecar.parseZbinDebug(badUtf8), /invalid UTF-8/);
  const debug = debugSidecar.parseZbinDebug(sidecar);
  assert.throws(() => zbinView.debugEntryAtPc(debug, 0x1004), /DebugLocation.*aligned/);
  assert.throws(() => zbinView.debugEntryAtPc(debug, 0x2000), /DebugLocation.*outside/);
  assert.throws(() => zbinView.debugEntryForLine(debug, 999), /no instruction for source line 999/);
  const opcode = Buffer.from(bytes);
  opcode.writeUInt16LE(0xffff, 112);
  assert.throws(() => zbinView.formatZbinText(opcode), /unknown opcode.*CODE\+0/);
  const reserved = Buffer.from(bytes);
  reserved[112 + 7] = 1;
  assert.throws(() => zbinView.formatZbinText(reserved), /reserved byte.*CODE\+0/);
});

function preview(file) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(require.resolve("../src/preview"), { workerData: { file } });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", code => reject(new Error(`Preview worker exited with ${code} before replying`)));
  });
}

test("预览按文件内容拒绝已退役的映像、对象和归档签名", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "obr-preview-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "renamed.zbin");
  for (const magic of ["ZPB1", "ZNB1", "ZZAP", "ZLO1", "ZLA1"]) {
    const bytes = minimalImage();
    bytes.write(magic);
    fs.writeFileSync(file, bytes);
    assert.deepEqual(await preview(file), { error: "不是 ZBIN 容器" });
  }
});

const repo = path.resolve(__dirname, "../../..");
const compiler = executable(repo, process.env.OBRC);
const archiver = path.join(path.dirname(compiler), process.platform === "win32" ? "obrar.exe" : "obrar");
test("预览 worker 使用 obrc/obrar 默认输出查看 ZBIN 1..5", { skip: !fs.existsSync(compiler) || !fs.existsSync(archiver) }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "obr-real-preview-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "main.obr"), "#VERSION 2\ndeRfun main(): int { return 0; }\n");
  fs.writeFileSync(path.join(dir, "shared.obr"), "#VERSION 2\nexport deRfun answer(): int { return 42; }\n");
  const run = (tool, args) => execFileSync(tool, args, { cwd: dir, encoding: "utf8", windowsHide: true });
  run(compiler, ["main.obr", "-debug", "-o", "program"]);
  run(compiler, ["--mode=shared", "shared.obr", "-o", "shared.zdll"]);
  run(compiler, ["--mode=driver", "main.obr", "-o", "driver.zo"]);
  run(compiler, ["--mode=object", "main.obr", "-debug", "-o", "main.zlo"]);
  run(archiver, ["r", "archive.zla", "main.zlo", "--debug"]);
  for (const [output, kind, expected] of [
    ["program", "1\\(executable\\)", /debug #\d+ pc=.*main\.obr/],
    ["shared.zdll", "2\\(shared\\)", /SYMBOL \d+ answer binding=export/],
    ["driver.zo", "3\\(driver\\)", /SECTION CODE/],
    ["main.zlo", "4\\(object\\)", /SYMBOL \d+ .*main/],
    ["archive.zla", "5\\(archive\\)", /MEMBER 0 name="main\.zlo"/],
  ]) {
    const result = await preview(path.join(dir, output));
    assert.equal(result.error, undefined, `${output}: ${result.error}`);
    assert.match(result.text, new RegExp(`ZBIN format=1 kind=${kind}`));
    assert.match(result.text, /ZCP3 disassembly/);
    assert.match(result.text, expected);
    if (output === "archive.zla") assert.match(result.text, /; main\.obr:\d+ main/);
  }
  const archive = path.join(dir, "archive.zla");
  fs.writeFileSync(archive + ".debug", fs.readFileSync(archive + ".debug", "utf8").replace(/^member \S+/m, "member 616263"));
  assert.match((await preview(archive)).error, /unknown or duplicate member/);
});
