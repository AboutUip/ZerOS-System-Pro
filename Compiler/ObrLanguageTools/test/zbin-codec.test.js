"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const zbinView = require("../codecs/zbinView");
const debugSidecar = require("../codecs/debugSidecar");
const objectView = require("../codecs/objectView");

/* 128 B minimal ZBIN executable: 64 B header + 48 B directory + 16 B halt. */
const MINIMAL_HEX =
  "5a42494e010001008000000000000000000000000000000040000000000000000100000000000000" +
  "00000100000000000000000000000000000000000000000001000000000000007000000000000000" +
  "10000000000000001000000000000000100000000000000005000000000000002800000000000000" +
  "0000000000000000";

function minimalImage() {
  return Buffer.from(MINIMAL_HEX, "hex");
}

function sidecarFor(input, basePc = 0x1000) {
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
      text: index === 0 ? "halt" : "nop",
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
  assert.equal(objectView.isZbin(bytes), true);
  assert.equal(objectView.formatObjectText(bytes, sidecar), text);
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
});
