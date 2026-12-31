/**
 * A1 single-source protocol constants/vectors gate.
 *
 * Verifies the generated TS/C++/Rust/Obr/editor/debugger artifacts, every
 * protocol schema Config/table, format header, Wire layout, rights, cache key,
 * artifact identity (including side documents), positive and negative vectors,
 * and mutation sensitivity for each source class.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { buildModel, outputPaths, renderOutputs } from "./gen-protocol-source.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");
const readBytes = (rel) => fs.readFileSync(path.join(repo, rel));
const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

const model = buildModel();
const rendered = renderOutputs(model);
assert.deepEqual([...rendered.keys()].sort(), [...outputPaths].sort(), "generator output list matches exported paths");
for (const rel of outputPaths) {
  assert.ok(fs.existsSync(path.join(repo, rel)), `generated artifact exists: ${rel}`);
  assert.equal(read(rel), rendered.get(rel), `generated artifact matches source: ${rel}`);
  assert.equal(readBytes(rel).includes(0), false, `generated artifact has no NUL: ${rel}`);
}
const check = spawnSync(process.execPath, ["Toolchain/gen-protocol-source.mjs", "--check"], { cwd: repo, encoding: "utf8", windowsHide: true });
assert.equal(check.status, 0, check.stderr || check.stdout);
assert.match(check.stdout, /generated artifacts ok/);

const identity = model.identity;
assert.equal(identity.protocolCount, 21);
assert.equal(identity.tombstoneCount, 21);
assert.equal(identity.formatCount, 5);
assert.equal(identity.protocolRegistrySha256, sha256(readBytes("Documents/Protocol/protocols.json")));
assert.equal(identity.schemasSha256, sha256(model.protocols.map((protocol) => `${protocol.schemaPath}\0${protocol.schemaSha256}\n`).join("")));
assert.equal(identity.documentsSha256, sha256(model.protocols.map((protocol) => `${protocol.document}\0${protocol.documentSha256}\n`).join("")));
assert.equal(identity.formatsSha256, sha256(readBytes("Documents/Protocol/Software/formats.json")));
assert.equal(identity.wireSha256, sha256(readBytes("Documents/Protocol/PhysicalHardware/Expansion/Wire.md")));
assert.equal(identity.sourceIdentitySha256.length, 64);
assert.equal(identity.layoutSha256.length, 64);
assert.equal(identity.protocolTreeSha256.length, 64);
assert.equal(model.vectorsSha256.length, 64);
assert.equal(sha256(JSON.stringify({ ...model.vectors, vectorsSha256: undefined }, (key, value) => key === "vectorsSha256" ? undefined : value)), model.vectorsSha256);
assert.equal(model.directoryLayout.length > 60, true);
const printed = spawnSync(process.execPath, ["Toolchain/gen-protocol-source.mjs", "--print-identity"], { cwd: repo, encoding: "utf8", windowsHide: true });
assert.equal(printed.status, 0, printed.stderr || printed.stdout);
assert.deepEqual(JSON.parse(printed.stdout), { ...identity, vectorsSha256: model.vectorsSha256 });

/* Every generated language/BOM carries the same identity and vector digest. */
const tsPath = path.join(repo, "ZerOS-PRO/Hardware/Machine/ProtocolConstants.generated.ts");
const { outputFiles } = await build({
  entryPoints: [tsPath],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const tsModule = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const ts = tsModule;
assert.deepEqual(ts.PROTOCOL_SOURCE_IDENTITY, identity);
assert.equal(ts.ProtocolIds.ZMP2, "ZMP2");
assert.equal(ts.ProtocolList.length, 21);
assert.equal(ts.SoftwareFormats.length, 5);
assert.equal(ts.ProtocolDirectoryLayout.length, model.directoryLayout.length);
assert.equal(ts.ProtocolVectors.vectorsSha256, model.vectorsSha256);

const require = createRequire(import.meta.url);
const js = require("../Compiler/ObrLanguageTools/src/protocolConstants.generated.js");
assert.deepEqual(js.PROTOCOL_SOURCE_IDENTITY, identity);
assert.equal(js.PROTOCOL_VECTORS.vectorsSha256, model.vectorsSha256);
const preview = require("../Compiler/ObrLanguageTools/src/preview.js");
assert.deepEqual(preview.protocolConstants.PROTOCOL_SOURCE_IDENTITY, identity);
assert.deepEqual(preview.protocolSourceIdentity, identity);
const codecs = [
  require("../Compiler/ObrLanguageTools/codecs/imageView.js"),
  require("../Compiler/ObrLanguageTools/codecs/nativeView.js"),
  require("../Compiler/ObrLanguageTools/codecs/objectView.js"),
];
for (const codec of codecs) assert.deepEqual(codec.protocolSourceIdentity, identity);
const debugImage = await import(pathToFileURL(path.join(repo, "Compiler/Debugger/Tools/ztrace-perf-image.mjs")).href);
assert.deepEqual(debugImage.protocolSourceIdentity, identity);

/* Registry consumers are verified as live contact points, not as proof of implementation. */
const rawRegistry = JSON.parse(read("Documents/Protocol/protocols.json"));
for (const protocol of rawRegistry.protocols) {
  assert.ok(Array.isArray(protocol.consumers) && protocol.consumers.length > 0, `${protocol.id} consumers registered`);
  for (const consumer of protocol.consumers) {
    assert.ok(fs.existsSync(path.join(repo, consumer.path)), `${protocol.id} consumer path exists: ${consumer.path}`);
    const text = read(consumer.path);
    for (const symbol of consumer.symbol.split(",").map((item) => item.trim()).filter((item) => item.length > 0)) {
      assert.ok(text.includes(symbol), `${protocol.id} consumer symbol present: ${consumer.path}#${symbol}`);
    }
  }
}

const cpp = read("Compiler/ObrCompiler/src/protocol/ProtocolConstants.generated.hpp");
assert.ok(cpp.includes(`kSourceIdentitySha256 = "${identity.sourceIdentitySha256}"`));
assert.ok(cpp.includes(`kLayoutSha256 = "${identity.layoutSha256}"`));
assert.ok(cpp.includes(`kVectorsSha256 = "${model.vectorsSha256}"`));
assert.ok(cpp.includes("kProtocolCount = 21"));
assert.ok(cpp.includes("kFormatCount = 5"));
assert.ok(cpp.includes(`kConfigFields[${String(model.protocols.reduce((count, protocol) => count + protocol.config.length, 0))}]`));
assert.ok(cpp.includes("kWireSqBytes = 96"));
assert.ok(cpp.includes("kWireCqBytes = 64"));
assert.ok(cpp.includes(`kVectorsJson = R"ZPV(`));

const rust = read("ZerOS-PRO/Hardware/Nic/Server/src/protocol_constants_generated.rs");
assert.ok(rust.includes(`SOURCE_IDENTITY_SHA256: &str = "${identity.sourceIdentitySha256}"`));
assert.ok(rust.includes(`LAYOUT_SHA256: &str = "${identity.layoutSha256}"`));
assert.ok(rust.includes(`PROTOCOL_TREE_SHA256: &str = "${identity.protocolTreeSha256}"`));
assert.ok(rust.includes(`VECTORS_SHA256: &str = "${model.vectorsSha256}"`));
assert.ok(rust.includes("PROTOCOL_COUNT: usize = 21"));
assert.ok(rust.includes("FORMAT_COUNT: usize = 5"));
assert.ok(rust.includes("WIRE_SQ_BYTES: usize = 96"));
assert.ok(rust.includes("WIRE_CQ_BYTES: usize = 64"));
assert.ok(rust.includes("pub const VECTORS_JSON: &str"));
assert.ok(rust.includes("#[cfg(test)]"));
for (const protocol of model.protocols) {
  assert.ok(rust.includes(`"${protocol.cacheKey}"`), `Rust cache key ${protocol.id}`);
}
assert.ok(read("ZerOS-PRO/Hardware/Nic/Server/src/main.rs").includes("mod protocol_constants_generated;"));

const obr = read("Compiler/ObrCompiler/lib/obr/protocol/generated.mr");
assert.ok(obr.includes(`const string ProtocolSourceIdentity = "${identity.sourceIdentitySha256}";`));
assert.ok(obr.includes(`const string ProtocolLayoutSha = "${identity.layoutSha256}";`));
assert.ok(obr.includes(`const string ProtocolTreeSha = "${identity.protocolTreeSha256}";`));
assert.ok(obr.includes(`const string ProtocolVectorsSha = "${model.vectorsSha256}";`));
assert.ok(obr.includes("const string ProtocolVectorsJson = \""));
assert.ok(obr.includes("const long ProtocolCount = 21L;"));
assert.ok(obr.includes("const long ProtocolTombstoneCount = 21L;"));
assert.ok(obr.includes("const long ProtocolFormatCount = 5L;"));
assert.ok(obr.includes("const long ProtocolWireSqBytes = 96L;"));
assert.ok(obr.includes("const long ProtocolRightsMask = 31L;"));
assert.ok(obr.includes("const long ProtocolSectionCODE = 1L;"));
assert.ok(obr.includes("const long ProtocolSectionMEMBERS = 7L;"));
for (const src of ["Compiler/ObrCompiler/src/obrc.cpp", "Compiler/ObrCompiler/src/obrld.cpp", "Compiler/ObrCompiler/src/obrar.cpp"]) {
  assert.ok(read(src).includes('#include "protocol/ProtocolConstants.generated.hpp"'), `${src} consumes generated C++ constants`);
}
assert.ok(read("ZerOS-PRO/Hardware/Motherboard/Config/BoardSupport.ts").includes("ProtocolIds.ZMP2"));
assert.ok(read("Compiler/ObrLanguageTools/src/preview.js").includes("protocolConstants.generated.js"));
assert.ok(read("Compiler/Debugger/Tools/ztrace-perf-image.mjs").includes("protocol-constants.generated.mjs"));
for (const codec of ["imageView.js", "nativeView.js", "objectView.js"]) {
  assert.ok(read(`Compiler/ObrLanguageTools/codecs/${codec}`).includes("../src/protocolConstants.generated.js"), `${codec} consumes generated JS constants`);
}

/* TS/JS validators execute every generated positive/negative vector. */
for (const engine of [ts, js]) {
  const validateConfig = engine.validateConfig;
  const validateOperation = engine.validateOperation;
  const validateRights = engine.validateRights;
  const validateFormatHeader = engine.validateFormatHeader;
  const cacheKey = engine.protocolCacheKey;
  for (const protocol of model.vectors.config) {
    const record = engine === ts ? ts.protocolById(protocol.protocol) : js.protocolById(protocol.protocol);
    assert.equal(record.cacheKey, protocol.expectedCacheKey);
    assert.equal(cacheKey(protocol.protocol), protocol.expectedCacheKey);
    for (const field of protocol.fields) {
      assert.equal(field.unit.length > 0, true);
      assert.equal(field.type, "u64");
      assert.equal(BigInt(field.min) <= BigInt(field.max), true);
      const base = record.config.map((item) => BigInt(item.min));
      for (const vector of field.vectors) {
        const values = [...base];
        values[record.config.find((item) => item.name === field.name).index] = BigInt(vector.value);
        const result = validateConfig(protocol.protocol, values);
        if (vector.expect === "OK") {
          assert.equal(result.ok, true, `${protocol.protocol}.${field.name}=${vector.value}`);
          assert.equal(result.code, "OK");
          assert.equal(result.cacheKey, protocol.expectedCacheKey);
        } else {
          assert.equal(result.ok, false, `${protocol.protocol}.${field.name}=${vector.value} must fail`);
          assert.equal(result.code, vector.expect);
        }
      }
    }
    for (const negative of protocol.negative) {
      const result = validateConfig(protocol.protocol, negative.values.map((value) => BigInt(value)));
      assert.equal(result.ok, false);
      assert.equal(result.code, negative.expect);
    }
    assert.equal(validateConfig(model.vectors.unknown.protocol, []).code, model.vectors.unknown.expectProtocol);
  }
  for (const table of model.vectors.tables) {
    for (const vector of table.vectors) {
      assert.equal(validateOperation(table.protocol, table.table, vector.code), vector.expect);
    }
    assert.equal(validateOperation(table.protocol, model.vectors.unknown.table, 1), model.vectors.unknown.expectTable);
    assert.equal(validateOperation(table.protocol, table.table, model.vectors.unknown.code), model.vectors.unknown.expectCode);
  }
  assert.equal(validateOperation(model.vectors.unknown.protocol, "X", 1), model.vectors.unknown.expectProtocol);
  for (const format of model.vectors.formats) {
    const ok = validateFormatHeader(Buffer.from(format.fixtureHex, "hex"));
    assert.equal(ok.ok, true, `${format.id} positive fixture`);
    assert.equal(ok.code, "OK");
    assert.equal(ok.formatId, format.id);
    for (const mutation of format.mutations) {
      const result = validateFormatHeader(Buffer.from(mutation.hex, "hex"));
      assert.equal(result.ok, false, `${format.id} ${mutation.name} must fail`);
      assert.equal(result.code, mutation.expect, `${format.id} ${mutation.name}`);
    }
  }
  for (const vector of model.vectors.wire.rights) {
    assert.equal(validateRights(vector.value), vector.expect);
  }
}

/* Layout/unit/endianness/alignment/offset/rights/cache key checks. */
assert.equal(ts.WireLayout.endianness, "little");
assert.equal(ts.WireLayout.wordBytes, 8);
assert.equal(ts.WireLayout.scalar.u64.min, "0");
assert.equal(ts.WireLayout.scalar.u64.max, "18446744073709551615");
assert.equal(ts.WireLayout.scalar.i64.min, "-9223372036854775808");
assert.equal(ts.WireLayout.scalar.i64.max, "9223372036854775807");
assert.deepEqual(ts.WireLayout.scalar.bool.values, ["0", "1"]);
assert.equal(ts.WireLayout.text.encoding, "UTF-8");
assert.equal(ts.WireLayout.text.lengthPrefix, "u64");
assert.equal(ts.WireLayout.text.lengthUnit, "B");
assert.equal(ts.WireLayout.rights.mask, 31);
assert.equal(ts.WireLayout.rights.requireNonEmpty, true);
assert.equal(ts.WireLayout.rights.rejectUnknownBits, true);
assert.equal(ts.WireLayout.rights.rejectWriteExec, true);
assert.deepEqual(ts.WireLayout.rights.bits.map((bit) => `${String(bit.bit)}:${bit.name}`), ["0:read", "1:write", "2:exec", "3:manage", "4:grant"]);
assert.equal(ts.WireLayout.sq.words, 12);
assert.equal(ts.WireLayout.sq.bytes, 96);
assert.equal(ts.WireLayout.sq.alignmentBytes, 8);
assert.deepEqual(ts.WireLayout.sq.fields.map((field) => field.offsetWords), [0, 2, 4, 6, 8, 10, 11]);
assert.deepEqual(ts.WireLayout.sq.fields.map((field) => field.count), [2, 2, 2, 2, 2, 1, 1]);
assert.deepEqual(ts.WireLayout.sq.fields.map((field) => field.names.join(",")), [
  "endpoint,generation",
  "queue,tag",
  "op,object",
  "inPtr,inCount",
  "outPtr,outCount",
  "deadline",
  "reply",
]);
assert.equal(ts.WireLayout.cq.words, 8);
assert.equal(ts.WireLayout.cq.bytes, 64);
assert.deepEqual(ts.WireLayout.cq.fields.map((field) => field.offsetWords), [0, 4, 5, 6, 7]);
assert.deepEqual(ts.WireLayout.cq.fields.map((field) => field.names.join(",")), [
  "endpoint,generation,queue,tag",
  "status",
  "used",
  "detail",
  "timestamp",
]);
assert.equal(ts.WireLayout.vector.words, 2);
assert.equal(ts.WireLayout.vector.bytes, 16);
assert.equal(ts.WireLayout.vector.alignmentBytes, 8);
assert.deepEqual(ts.WireLayout.vector.names, ["address", "length"]);
assert.deepEqual(ts.ImageDirectoryLayout.headerFields.map((field) => `${field.name}@${String(field.offsetBytes)}/${String(field.bytes)}/${field.type}`), [
  "magic@0/4/ascii",
  "formatVersion@4/2/u16",
  "kind@6/2/u16",
  "fileBytes@8/8/u64",
  "entry@16/8/u64",
  "directory@24/8/u64",
  "count@32/8/u64",
  "stackBytes@40/8/u64",
  "flags@48/8/u64",
  "reserved@56/8/u64",
]);
assert.equal(ts.ImageDirectoryLayout.directoryEntryBytes, 48);
assert.equal(ts.ImageDirectoryLayout.directoryEntryWords, 6);
assert.deepEqual(ts.ImageDirectoryLayout.directoryEntryFields, ["type", "offset", "fileSize", "memorySize", "alignment", "rights"]);
assert.deepEqual(ts.ImageDirectoryLayout.directoryEntryLayout.map((field) => `${field.name}@${String(field.offsetBytes)}/${String(field.bytes)}/${field.type}`), [
  "type@0/8/u64",
  "offset@8/8/u64",
  "fileSize@16/8/u64",
  "memorySize@24/8/u64",
  "alignment@32/8/u64",
  "rights@40/8/u64",
]);
assert.deepEqual(ts.ImageDirectoryLayout.sections.map((section) => `${String(section.code)}:${section.name}:${String(section.rights)}:${String(section.alignmentMin)}:${String(section.sizeMultiple)}`), [
  "1:CODE:5:16:16",
  "2:RO:1:1:1",
  "3:DATA:3:1:1",
  "4:STR:1:1:1",
  "5:SYM:1:1:1",
  "6:REL:1:1:1",
  "7:MEMBERS:1:1:1",
]);
for (const section of ts.ImageDirectoryLayout.sections) {
  assert.equal(ts.validateRights(section.rights), "OK", `section ${section.name} rights`);
}
assert.equal(ts.validateRights(6), "INVALID_RIGHTS", "write+exec rejected");
assert.equal(ts.validateRights(31), "INVALID_RIGHTS", "write+exec mask rejected");
const units = new Set();
const cacheKeys = new Set();
for (const protocol of ts.ProtocolList) {
  assert.equal(protocol.documentSha256, sha256(readBytes(protocol.document)), `${protocol.id} document hash`);
  assert.equal(protocol.schemaSha256, sha256(readBytes(protocol.schemaPath)), `${protocol.id} schema hash`);
  assert.equal(protocol.cacheKey, `${protocol.id}@${String(protocol.schemaVersion)}:${protocol.schemaSha256.slice(0, 16)}:${protocol.documentSha256.slice(0, 16)}`);
  assert.equal(cacheKeys.has(protocol.cacheKey), false, `unique cache key ${protocol.id}`);
  cacheKeys.add(protocol.cacheKey);
  assert.ok(protocol.config.every((field) => field.unit.length > 0 && field.type === "u64"));
  for (const field of protocol.config) units.add(field.unit);
  const schema = JSON.parse(read(protocol.schemaPath));
  assert.equal(schema.fieldTableSha256, sha256(JSON.stringify(schema.tables)), `${protocol.id} fieldTableSha256`);
  assert.equal(schema.documentSha256, protocol.documentSha256);
  assert.equal(schema.tables.length, protocol.tables.length);
  assert.deepEqual(protocol.config.map((field) => ({ name: field.name, unit: field.unit, type: field.type, min: field.min, max: field.max })), schema.tables[0].rows.map((row) => ({ name: row.name, unit: row.unit, type: row.type, min: row.min, max: row.max })), `${protocol.id} raw Config fields`);
  for (let tableIndex = 1; tableIndex < schema.tables.length; tableIndex += 1) {
    const rawTable = schema.tables[tableIndex];
    const table = protocol.tables[tableIndex];
    assert.equal(table.name, rawTable.name);
    assert.deepEqual(table.rows.map((row) => ({ code: row.code, name: row.name, contract: row.contract })), rawTable.rows.map((row) => ({ code: row.code, name: row.name, contract: row.contract })), `${protocol.id}.${rawTable.name} raw rows`);
    assert.equal(table.rows.some((row) => "unit" in row), false);
  }
}
assert.equal(cacheKeys.size, 21);
assert.equal(units.size >= 30, true, `unit set covered: ${String(units.size)}`);
assert.equal(model.tombstones.length, 21);
assert.equal(new Set(model.tombstones.map((tomb) => tomb.id)).size, 21);
for (const tomb of model.tombstones) {
  assert.equal(ts.ProtocolList.some((protocol) => protocol.id === tomb.id), false, `tombstone ${tomb.id} not active`);
}
const rawFormats = JSON.parse(read("Documents/Protocol/Software/formats.json"));
assert.equal(rawFormats.formats.length, 5);
for (let index = 0; index < rawFormats.formats.length; index += 1) {
  const raw = rawFormats.formats[index];
  const format = ts.SoftwareFormats[index];
  assert.equal(format.id, raw.id);
  assert.equal(format.magic, raw.magic);
  assert.equal(format.kindCode, raw.kindCode);
  assert.equal(format.spec, `Documents/Protocol/Software/${raw.spec}`);
  assert.equal(format.specSha256, sha256(readBytes(format.spec)));
  assert.equal(format.fixtureHex, raw.fixtureHex);
  assert.equal(model.vectors.formats[index].fixtureHex, raw.fixtureHex);
}
for (const file of ts.ProtocolDirectoryLayout) {
  assert.equal(file.sha256, sha256(readBytes(file.path)), `side file hash ${file.path}`);
}
const treeHash = sha256(ts.ProtocolDirectoryLayout.map((file) => `${file.path}\0${file.sha256}\n`).join(""));
assert.equal(treeHash, identity.protocolTreeSha256);

/* Obr compiler accepts the generated constants header. */
const obrc = path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
if (fs.existsSync(obrc)) {
  const work = fs.mkdtempSync(path.join(repo, "Compiler/ObrCompiler/build/proto-source-"));
  try {
    const source = path.join(work, "probe.obr");
    fs.writeFileSync(source, [
      "import obr.protocol.generated;",
      "deRfun main(): int {",
      "  if (ProtocolWireSqBytes != 96L || ProtocolRightsMask != 31L) { return 1; }",
      "  if (ProtocolFormatCount != 5L || ProtocolCount != 21L) { return 2; }",
      "  return 0;",
      "}",
      "",
    ].join("\n"), "utf8");
    const compiled = spawnSync(obrc, [source, "-I", path.join(repo, "Compiler/ObrCompiler/lib"), "-o", path.join(work, "probe.bin")], {
      cwd: repo,
      encoding: "utf8",
      windowsHide: true,
      timeout: 30000,
    });
    assert.equal(compiled.status, 0, compiled.stderr || compiled.stdout);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/* Source/artifact mutation sensitivity for every generated artifact and source class. */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-protocol-source-"));
try {
  const protocolCopy = path.join(tmp, "Documents/Protocol");
  fs.cpSync(path.join(repo, "Documents/Protocol"), protocolCopy, { recursive: true });
  for (const rel of outputPaths) {
    const target = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, rendered.get(rel), "utf8");
  }
  const run = (extra = ["--print-identity"]) => spawnSync(process.execPath, [path.join(repo, "Toolchain/gen-protocol-source.mjs"), `--root=${tmp}`, ...extra], { encoding: "utf8", windowsHide: true });
  const sourcePath = (rel) => path.join(protocolCopy, rel);
  const restoreSource = (rel) => fs.copyFileSync(path.join(repo, "Documents/Protocol", rel), sourcePath(rel));
  const baselineCheck = run(["--check"]);
  assert.equal(baselineCheck.status, 0, baselineCheck.stderr || baselineCheck.stdout);
  const base = run();
  assert.equal(base.status, 0, base.stderr || base.stdout);
  assert.deepEqual(JSON.parse(base.stdout), { ...identity, vectorsSha256: model.vectorsSha256 });

  /* Every generated artifact tamper is rejected as stale; --write restores all exactly. */
  for (const rel of outputPaths) {
    const target = path.join(tmp, rel);
    fs.appendFileSync(target, "\n");
    const tampered = run(["--check"]);
    assert.notEqual(tampered.status, 0, `tampered generated artifact must fail: ${rel}`);
    assert.match(tampered.stderr, /stale:/, `stale diagnostic for ${rel}`);
    fs.writeFileSync(target, rendered.get(rel), "utf8");
  }
  const missingTarget = path.join(tmp, outputPaths[0]);
  fs.rmSync(missingTarget);
  const missing = run(["--check"]);
  assert.notEqual(missing.status, 0, "missing generated artifact must fail");
  assert.match(missing.stderr, /missing:/);
  const writeAll = run(["--write"]);
  assert.equal(writeAll.status, 0, writeAll.stderr || writeAll.stdout);
  assert.equal(run(["--check"]).status, 0, "write regenerates exact artifacts in alternate root");
  for (const rel of outputPaths) assert.equal(fs.readFileSync(path.join(tmp, rel), "utf8"), rendered.get(rel), `regenerated artifact ${rel}`);

  fs.appendFileSync(sourcePath("Software/README.md"), "\nside-doc-identity-check\n");
  const sideResult = run();
  assert.equal(sideResult.status, 0, sideResult.stderr || sideResult.stdout);
  const sideIdentity = JSON.parse(sideResult.stdout);
  assert.notEqual(sideIdentity.sourceIdentitySha256, identity.sourceIdentitySha256);
  assert.notEqual(sideIdentity.layoutSha256, identity.layoutSha256);
  assert.notEqual(sideIdentity.protocolTreeSha256, identity.protocolTreeSha256);
  restoreSource("Software/README.md");

  fs.appendFileSync(sourcePath("PhysicalHardware/Expansion/Wire.md"), "\nwire-identity-check\n");
  const wireResult = run();
  assert.equal(wireResult.status, 0, wireResult.stderr || wireResult.stdout);
  const wireIdentity = JSON.parse(wireResult.stdout);
  assert.notEqual(wireIdentity.wireSha256, identity.wireSha256);
  assert.notEqual(wireIdentity.sourceIdentitySha256, identity.sourceIdentitySha256);
  restoreSource("PhysicalHardware/Expansion/Wire.md");
  const wireDoc = read("Documents/Protocol/PhysicalHardware/Expansion/Wire.md");
  fs.writeFileSync(sourcePath("PhysicalHardware/Expansion/Wire.md"), wireDoc.replace("大小 96 B", "大小 95 B"), "utf8");
  const wireTamper = run();
  assert.notEqual(wireTamper.status, 0, "Wire layout mutation must be rejected");
  restoreSource("PhysicalHardware/Expansion/Wire.md");

  fs.appendFileSync(sourcePath("protocols.json"), "\n");
  const registryResult = run();
  assert.equal(registryResult.status, 0, registryResult.stderr || registryResult.stdout);
  const registryIdentity = JSON.parse(registryResult.stdout);
  assert.notEqual(registryIdentity.protocolRegistrySha256, identity.protocolRegistrySha256);
  assert.notEqual(registryIdentity.sourceIdentitySha256, identity.sourceIdentitySha256);
  restoreSource("protocols.json");

  fs.appendFileSync(sourcePath("Software/formats.json"), "\n");
  const formatsResult = run();
  assert.equal(formatsResult.status, 0, formatsResult.stderr || formatsResult.stdout);
  assert.notEqual(JSON.parse(formatsResult.stdout).formatsSha256, identity.formatsSha256);
  restoreSource("Software/formats.json");
  const rawFormatDoc = JSON.parse(read("Documents/Protocol/Software/formats.json"));
  rawFormatDoc.formats[0].fixtureHex = rawFormatDoc.formats[0].fixtureHex.replace("5a42494e01000100", "5a42494e01000900");
  fs.writeFileSync(sourcePath("Software/formats.json"), JSON.stringify(rawFormatDoc, null, 2), "utf8");
  const formatTamper = run();
  assert.notEqual(formatTamper.status, 0, "format fixture kind mutation must be rejected");
  restoreSource("Software/formats.json");

  const registryRaw = JSON.parse(read("Documents/Protocol/protocols.json"));
  const schemaRel = registryRaw.protocols[0].schema.path.replace("Documents/Protocol/", "");
  const documentRel = registryRaw.protocols[0].document.replace("Documents/Protocol/", "");
  fs.appendFileSync(sourcePath(documentRel), "\ndoc-tamper\n");
  const docResult = run();
  assert.notEqual(docResult.status, 0, "protocol document mutation must fail identity check");
  assert.match(docResult.stderr, /正文散列不一致/);
  restoreSource(documentRel);

  fs.appendFileSync(sourcePath(schemaRel), "\n");
  const schemaResult = run();
  assert.notEqual(schemaResult.status, 0, "schema mutation must fail schema hash check");
  assert.match(schemaResult.stderr, /schema 散列/);
  restoreSource(schemaRel);

  const sectionDoc = read("Documents/Protocol/Software/SectionRegistry.md");
  fs.writeFileSync(sourcePath("Software/SectionRegistry.md"), sectionDoc.replace("rights=5", "rights=6"), "utf8");
  const sectionRightsTamper = run();
  assert.notEqual(sectionRightsTamper.status, 0, "section rights mutation must be rejected");
  assert.match(sectionRightsTamper.stderr, /rights 组合非法/);
  fs.writeFileSync(sourcePath("Software/SectionRegistry.md"), sectionDoc.replace("alignment 至少 16", "alignment 至少 15"), "utf8");
  const sectionAlignTamper = run();
  assert.notEqual(sectionAlignTamper.status, 0, "section alignment mutation must be rejected");
  restoreSource("Software/SectionRegistry.md");

  const executableDoc = read("Documents/Protocol/Software/ExecutableImage.md");
  fs.writeFileSync(sourcePath("Software/ExecutableImage.md"), executableDoc.replace("头部 64 B", "头部 63 B"), "utf8");
  const imageLayoutTamper = run();
  assert.notEqual(imageLayoutTamper.status, 0, "ExecutableImage header layout mutation must be rejected");
  restoreSource("Software/ExecutableImage.md");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`protocol-source: ${identity.protocolCount} protocols / 21 tombstones / 5 formats / ${String(model.vectors.config.length)} config roots / ${String(model.vectors.tables.length)} tables / ${String(model.vectors.formats.length)} format fixtures; ${String(outputPaths.length)} generated artifacts tamper-checked; TS/C++/Rust/Obr/assembler/disassembler/editor/debugger constants + vectors verified; identity ${identity.sourceIdentitySha256.slice(0, 16)} layout ${identity.layoutSha256.slice(0, 16)}`);
