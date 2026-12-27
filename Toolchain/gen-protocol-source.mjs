/**
 * Generate shared protocol constants and positive/negative vectors from the
 * single machine-readable protocol sources:
 *   - Documents/Protocol/protocols.json
 *   - every schema referenced by protocols.json
 *   - Documents/Protocol/Software/formats.json
 *   - Documents/Protocol/PhysicalHardware/Expansion/Wire.md
 *   - Documents/Protocol/Software/ExecutableImage.md and SectionRegistry.md
 *   - every side document under Documents/Protocol (artifact identity)
 *
 * Outputs (all deterministic, sorted keys, no timestamp):
 *   - ZerOS-PRO/Hardware/Machine/ProtocolConstants.generated.ts
 *   - Compiler/ObrCompiler/src/protocol/ProtocolConstants.generated.hpp
 *   - ZerOS-PRO/Hardware/Nic/Server/src/protocol_constants_generated.rs
 *   - Compiler/ObrCompiler/lib/obr/protocol.generated.mr
 *   - Compiler/ObrLanguageTools/src/protocolConstants.generated.js
 *   - Compiler/Debugger/Tools/protocol-constants.generated.mjs
 *
 * Usage:
 *   node Toolchain/gen-protocol-source.mjs --write
 *   node Toolchain/gen-protocol-source.mjs --check
 *   node Toolchain/gen-protocol-source.mjs [--root=<repo>] --print-identity
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const defaultRoot = path.resolve(here, "..");
let root = defaultRoot;

const protocolRootRel = "Documents/Protocol";
const sha256 = (buffer) => crypto.createHash("sha256").update(buffer).digest("hex");
const readBytes = (rel) => fs.readFileSync(path.join(root, rel));
const readText = (rel) => readBytes(rel).toString("utf8");
const fail = (message) => {
  throw new Error(`[protocol-source] ${message}`);
};
const jsonClone = (value) => JSON.parse(JSON.stringify(value));

function parseTableRows(text) {
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|") || !trimmed.endsWith("|")) continue;
    const cells = trimmed.slice(1, -1).split("|").map((cell) => cell.trim());
    rows.push(cells);
  }
  return rows;
}

function parseOffsetCell(cell) {
  if (/^\d+$/.test(cell)) return [Number(cell)];
  if (/^\d+(?:,\d+)+$/.test(cell)) return cell.split(",").map(Number);
  const range = /^(\d+)\.\.(\d+)$/.exec(cell);
  if (range !== null) {
    const low = Number(range[1]);
    const high = Number(range[2]);
    const out = [];
    for (let n = low; n <= high; n += 1) out.push(n);
    return out;
  }
  fail(`非法字偏移单元: ${cell}`);
}

function validateRightsValue(rights, mask) {
  return Number.isInteger(rights) && rights > 0 && (rights & ~mask) === 0 && !((rights & 2) !== 0 && (rights & 4) !== 0);
}

function parseWireTables(wireText) {
  const lines = wireText.split(/\r?\n/);
  const parseTable = (title) => {
    const start = lines.findIndex((line) => line.trim().startsWith(`|${title}|`));
    if (start < 0) fail(`Wire.md 缺少 ${title} 表`);
    if (!lines[start + 1]?.trim().startsWith("|---")) fail(`Wire.md ${title} 表缺少分隔行`);
    const fields = [];
    for (let index = start + 2; index < lines.length; index += 1) {
      const line = lines[index].trim();
      if (!line.startsWith("|")) break;
      const cells = line.slice(1, -1).split("|").map((cell) => cell.trim());
      if (cells.length !== 3) fail(`Wire.md ${title} 行列数错误`);
      const offsets = parseOffsetCell(cells[0]);
      const names = cells[1].split(",").map((name) => name.trim());
      if (offsets.length !== names.length) fail(`Wire.md ${title} ${cells[0]} 字段数不匹配`);
      fields.push({ offsetWords: offsets[0], count: offsets.length, names, rule: cells[2] });
    }
    const covered = [];
    for (const field of fields) {
      for (let n = 0; n < field.count; n += 1) covered.push(field.offsetWords + n);
    }
    const words = Math.max(...covered) + 1;
    const sorted = [...covered].sort((a, b) => a - b);
    if (sorted.length !== words || sorted.some((value, index) => value !== index)) {
      fail(`Wire.md ${title} 字偏移未连续覆盖 0..${String(words - 1)}`);
    }
    return { words, fields };
  };
  const sq = parseTable("SQ 字偏移");
  const cq = parseTable("CQ 字偏移");
  const sqLayout = /大小 (\d+) B、起址 (\d+) B 对齐/.exec(wireText);
  const cqLayout = /CQ 项为 (\d+) 字、(\d+) B/.exec(wireText);
  const vectorLayout = /向量项 `\(address,length\)` 两字，表 (\d+) B 对齐/.exec(wireText);
  if (sqLayout === null || cqLayout === null || vectorLayout === null) fail("Wire.md 缺少队列/向量布局常量");
  if (!wireText.includes("默认小端 u64") || !wireText.includes("布尔仅 0/1")) fail("Wire.md 缺少端序/布尔共同标量");
  const rightsMatch = /有效权限 rights 为非空子集，位 0 读、1 写、2 执行、3 管理、4 转授/.exec(wireText);
  if (rightsMatch === null) fail("Wire.md 缺少 rights 位定义");
  if (sq.words !== 12 || Number(sqLayout[1]) !== 96 || Number(sqLayout[2]) !== 8) fail("Wire.md SQ 布局与规范不符");
  if (cq.words !== 8 || Number(cqLayout[1]) !== 8 || Number(cqLayout[2]) !== 64) fail("Wire.md CQ 布局与规范不符");
  const vectorWords = 2;
  if (sq.words * 8 !== Number(sqLayout[1]) || cq.words * 8 !== Number(cqLayout[2]) || vectorWords * 8 !== 16) fail("Wire.md 字宽与布局字节数不一致");
  return {
    endianness: "little",
    wordBytes: 8,
    scalar: {
      u64: { min: "0", max: "18446744073709551615" },
      i64: { min: "-9223372036854775808", max: "9223372036854775807" },
      bool: { values: ["0", "1"] },
    },
    text: { encoding: "UTF-8", lengthPrefix: "u64", lengthUnit: "B" },
    rights: {
      bits: [
        { bit: 0, name: "read" },
        { bit: 1, name: "write" },
        { bit: 2, name: "exec" },
        { bit: 3, name: "manage" },
        { bit: 4, name: "grant" },
      ],
      mask: 31,
      requireNonEmpty: true,
      rejectUnknownBits: true,
      rejectWriteExec: true,
    },
    sq: { words: sq.words, bytes: Number(sqLayout[1]), alignmentBytes: Number(sqLayout[2]), fields: sq.fields },
    cq: { words: cq.words, bytes: Number(cqLayout[2]), fields: cq.fields },
    vector: { words: vectorWords, bytes: 16, alignmentBytes: Number(vectorLayout[1]), names: ["address", "length"] },
  };
}

function decimalSubOne(value) {
  return (BigInt(value) - 1n).toString();
}

function decimalAddOne(value) {
  return (BigInt(value) + 1n).toString();
}

function parseImageLayout(executableText, sectionText) {
  const header = /头部 (\d+) B：偏移 0 为 ASCII (\w+)，(\d+) 为 u16 formatVersion=(\d+)，(\d+) 为 u16 kind，(\d+) 起七个 u64 依次为 ([^。]+)。/.exec(executableText);
  if (header === null) fail("ExecutableImage.md 缺少头布局");
  const headerBytes = Number(header[1]);
  const names = header[7].split("、").map((name) => name.trim());
  if (names.length !== 7) fail("ExecutableImage.md 头字段数量不是 7");
  const u64Start = Number(header[6]);
  const headerFields = [
    { name: "magic", offsetBytes: 0, bytes: 4, type: "ascii", value: header[2] },
    { name: "formatVersion", offsetBytes: Number(header[3]), bytes: 2, type: "u16", value: Number(header[4]) },
    { name: "kind", offsetBytes: Number(header[3]) + 2, bytes: 2, type: "u16" },
    ...names.map((name, index) => ({ name, offsetBytes: u64Start + index * 8, bytes: 8, type: "u64" })),
  ];
  if (u64Start + 7 * 8 !== headerBytes) fail("ExecutableImage.md 头大小与偏移不一致");
  const dir = /目录项 (\d+) B，六字 \(([^)]+)\)/.exec(executableText);
  if (dir === null) fail("ExecutableImage.md 缺少目录项布局");
  const directoryEntryFields = dir[2].split(",").map((name) => name.trim());
  if (directoryEntryFields.length !== 6) fail("ExecutableImage.md 目录项不是六字");
  if (new Set(directoryEntryFields).size !== directoryEntryFields.length) fail("ExecutableImage.md 目录项字段重名");
  if (Number(dir[1]) !== 6 * 8) fail("ExecutableImage.md 目录项大小与六字不一致");
  const sections = [];
  for (const line of sectionText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|<a id=")) continue;
    const cells = trimmed.slice(1, -1).split("|").map((cell) => cell.trim());
    const id = /<a id="n(\d+)"><\/a>(\d+)/.exec(cells[0] ?? "");
    if (id === null) continue;
    const name = (cells[1] ?? "").replace(/`/g, "");
    const semantics = cells[2] ?? "";
    const rights = /rights=(\d+)/.exec(semantics);
    if (rights === null) fail(`SectionRegistry.md ${name} 缺少 rights`);
    const alignment = /alignment 至少 (\d+)/.exec(semantics);
    const multiple = /大小 (\d+) 的倍数/.exec(semantics);
    sections.push({
      code: Number(id[2]),
      name,
      rights: Number(rights[1]),
      alignmentMin: alignment === null ? 1 : Number(alignment[1]),
      sizeMultiple: multiple === null ? 1 : Number(multiple[1]),
    });
  }
  sections.sort((left, right) => left.code - right.code);
  if (sections.length !== 7) fail(`SectionRegistry.md 应有 7 段，实际 ${String(sections.length)}`);
  if (new Set(sections.map((section) => section.code)).size !== sections.length) fail("SectionRegistry.md 段编号重复");
  if (new Set(sections.map((section) => section.name)).size !== sections.length) fail("SectionRegistry.md 段名称重复");
  for (const section of sections) {
    if (!Number.isInteger(section.code) || section.code <= 0) fail(`SectionRegistry.md ${section.name} 段号非法`);
    if (section.name.length === 0) fail("SectionRegistry.md 段名称为空");
    if (!Number.isInteger(section.alignmentMin) || section.alignmentMin <= 0 || (section.alignmentMin & (section.alignmentMin - 1)) !== 0) {
      fail(`SectionRegistry.md ${section.name} alignment 非正二次幂`);
    }
    if (!Number.isInteger(section.sizeMultiple) || section.sizeMultiple <= 0) fail(`SectionRegistry.md ${section.name} sizeMultiple 非法`);
  }
  const code = sections.find((section) => section.name === "CODE");
  if (code === undefined || code.alignmentMin !== 16 || code.sizeMultiple !== 16) fail("SectionRegistry.md CODE 对齐/粒度不是 16");
  return {
    headerBytes,
    headerFields,
    directoryEntryBytes: Number(dir[1]),
    directoryEntryWords: 6,
    directoryEntryFields,
    directoryEntryLayout: directoryEntryFields.map((name, index) => ({ name, offsetBytes: index * 8, bytes: 8, type: "u64" })),
    sections,
  };
}

function validateFormatFixture(format, hex, imageLayout) {
  if (typeof hex !== "string" || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) fail(`format ${format.id} fixtureHex 不是偶数位十六进制`);
  const bytes = Buffer.from(hex, "hex");
  const headerBytes = imageLayout.headerBytes;
  if (bytes.length < headerBytes) fail(`format ${format.id} fixtureHex 小于头长度`);
  if (bytes.subarray(0, 4).toString("latin1") !== format.magic) fail(`format ${format.id} fixture magic 不符`);
  if (bytes.readUInt16LE(4) !== format.versions[0]) fail(`format ${format.id} fixture version 不符`);
  if (bytes.readUInt16LE(6) !== format.kindCode) fail(`format ${format.id} fixture kind 不符`);
  const fileBytes = bytes.readBigUInt64LE(8);
  const entry = bytes.readBigUInt64LE(16);
  const directory = bytes.readBigUInt64LE(24);
  const count = bytes.readBigUInt64LE(32);
  const stack = bytes.readBigUInt64LE(40);
  const flags = bytes.readBigUInt64LE(48);
  const reserved = bytes.readBigUInt64LE(56);
  if (directory !== BigInt(headerBytes) || count === 0n || flags !== 0n || reserved !== 0n) fail(`format ${format.id} fixture 目录/保留字段不符`);
  const directoryEnd = BigInt(headerBytes) + count * BigInt(imageLayout.directoryEntryBytes);
  if (directoryEnd >= fileBytes) fail(`format ${format.id} fixture fileBytes 无法容纳目录`);
  if (format.kind === "executable" || format.kind === "driver") {
    if (stack === 0n || stack % 16n !== 0n || entry % 16n !== 0n || entry + 16n > fileBytes - directoryEnd) {
      fail(`format ${format.id} fixture 入口/栈布局不符`);
    }
  } else if (entry !== 0n || stack !== 0n) {
    fail(`format ${format.id} fixture 非执行类型入口/栈非零`);
  }
}

function buildModel() {
  const registryRel = `${protocolRootRel}/protocols.json`;
  const registryBytes = readBytes(registryRel);
  const registry = JSON.parse(registryBytes.toString("utf8"));
  if (registry.schema !== "zeros.protocol.registry/2") fail("protocols.json schema 不是 zeros.protocol.registry/2");
  if (!Number.isInteger(registry.registryVersion) || typeof registry.updated !== "string") fail("protocols.json registryVersion/updated 缺失");
  const formatsRel = `${protocolRootRel}/Software/formats.json`;
  const formatsBytes = readBytes(formatsRel);
  const formatsDoc = JSON.parse(formatsBytes.toString("utf8"));
  if (formatsDoc.schema !== "zeros.protocol.formats/1") fail("formats.json schema 不是 zeros.protocol.formats/1");
  const wireRel = `${protocolRootRel}/PhysicalHardware/Expansion/Wire.md`;
  const wireBytes = readBytes(wireRel);
  const wire = parseWireTables(wireBytes.toString("utf8"));
  const executableText = readText(`${protocolRootRel}/Software/ExecutableImage.md`);
  const sectionText = readText(`${protocolRootRel}/Software/SectionRegistry.md`);
  const imageLayout = parseImageLayout(executableText, sectionText);
  for (const section of imageLayout.sections) {
    if (!validateRightsValue(section.rights, wire.rights.mask)) fail(`SectionRegistry.md ${section.name} rights 组合非法`);
  }
  if (new Set(imageLayout.headerFields.map((field) => field.name)).size !== imageLayout.headerFields.length) fail("ExecutableImage.md 头字段重名");

  const protocols = [];
  for (const entry of registry.protocols) {
    if (!/^Z[A-Z]{1,6}[1-9][0-9]*$/.test(entry.id)) fail(`协议 ID 非法: ${entry.id}`);
    if (entry.schema === null || typeof entry.schema !== "object") fail(`${entry.id} 缺少 schema`);
    const schemaRel = entry.schema.path;
    if (!schemaRel.startsWith(`${protocolRootRel}/`)) fail(`${entry.id} schema 路径不在协议根`);
    const schemaBytes = readBytes(schemaRel);
    const schemaHash = sha256(schemaBytes);
    if (schemaHash !== entry.schema.sha256) fail(`${entry.id} schema 散列与 registry 不一致`);
    const schema = JSON.parse(schemaBytes.toString("utf8"));
    if (schema.schema !== "zeros.protocol.schema/1" || schema.id !== entry.id || schema.version !== entry.schema.version) {
      fail(`${entry.id} schema 身份不一致`);
    }
    if (sha256(JSON.stringify(schema.tables)) !== schema.fieldTableSha256) fail(`${entry.id} fieldTableSha256 不一致`);
    if (!Array.isArray(schema.tables) || schema.tables.length < 2 || schema.tables[0].name !== "Config") fail(`${entry.id} schema 表缺失`);
    const documentRel = `${protocolRootRel}/${entry.document}`;
    const documentHash = sha256(readBytes(documentRel));
    if (documentHash !== entry.documentSha256 || schema.documentSha256 !== entry.documentSha256) fail(`${entry.id} 正文散列不一致`);
    const config = schema.tables[0].rows.map((row, index) => {
      if (typeof row.name !== "string" || row.name.length === 0 || typeof row.unit !== "string" || row.unit.length === 0) fail(`${entry.id} Config 字段名/单位缺失`);
      if (row.type !== "u64") fail(`${entry.id}.${row.name} Config 类型不是 u64`);
      if (!/^\d+$/.test(row.min) || !/^\d+$/.test(row.max)) fail(`${entry.id}.${row.name} 范围不是十进制`);
      if (BigInt(row.min) > BigInt(row.max) || BigInt(row.max) > 18446744073709551615n) fail(`${entry.id}.${row.name} 范围越界或倒置`);
      return { index, name: row.name, unit: row.unit, type: row.type, min: row.min, max: row.max };
    });
    if (new Set(config.map((field) => field.name)).size !== config.length) fail(`${entry.id} Config 字段重名`);
    const tables = schema.tables.map((table) => {
      if (table.name === "Config") return { name: "Config", rows: config.map(({ name, unit, type, min, max }) => ({ name, unit, type, min, max })) };
      const rows = table.rows.map((row, index) => {
        if (!Number.isInteger(row.code) || row.code < 0) fail(`${entry.id}.${table.name} 操作码非法`);
        if (typeof row.name !== "string" || row.name.length === 0 || typeof row.contract !== "string") fail(`${entry.id}.${table.name} 行字段缺失`);
        return { index, code: row.code, name: row.name, contract: row.contract };
      });
      if (new Set(rows.map((row) => row.code)).size !== rows.length) fail(`${entry.id}.${table.name} 重号`);
      if (new Set(rows.map((row) => row.name)).size !== rows.length) fail(`${entry.id}.${table.name} 重名`);
      return { name: table.name, rows };
    });
    if (new Set(tables.map((table) => table.name)).size !== tables.length) fail(`${entry.id} 表名重复`);
    protocols.push({
      id: entry.id,
      shortName: entry.shortName,
      fullName: entry.fullName,
      displayName: entry.displayName,
      category: entry.category,
      status: entry.status,
      scope: entry.scope,
      document: `Documents/Protocol/${entry.document}`,
      schemaPath: schemaRel,
      schemaVersion: entry.schema.version,
      schemaSha256: entry.schema.sha256,
      documentSha256: entry.documentSha256,
      cacheKey: `${entry.id}@${String(entry.schema.version)}:${entry.schema.sha256.slice(0, 16)}:${entry.documentSha256.slice(0, 16)}`,
      consumers: (entry.consumers ?? []).map((consumer) => ({ path: consumer.path, symbol: consumer.symbol })),
      consumerPhase: entry.consumerPhase ?? "",
      config,
      tables,
    });
  }
  const activeIds = new Set(protocols.map((protocol) => protocol.id));
  if (activeIds.size !== protocols.length) fail("protocols.json 活动协议 ID 重复");
  for (const protocol of protocols) {
    for (const consumer of protocol.consumers) {
      if (typeof consumer.path !== "string" || consumer.path.length === 0 || typeof consumer.symbol !== "string" || consumer.symbol.length === 0) {
        fail(`${protocol.id} consumer 登记缺失`);
      }
    }
  }
  const tombstones = registry.tombstones.map((item) => ({ id: item.id, replacedBy: item.replacedBy, withdrawnIn: item.withdrawnIn, reason: item.reason }));
  if (new Set(tombstones.map((tomb) => tomb.id)).size !== tombstones.length) fail("protocols.json tombstone ID 重复");
  for (const tomb of tombstones) {
    if (activeIds.has(tomb.id)) fail(`tombstone ${tomb.id} 与活动协议重名`);
    if (typeof tomb.id !== "string" || typeof tomb.replacedBy !== "string" || typeof tomb.withdrawnIn !== "string" || typeof tomb.reason !== "string") {
      fail(`tombstone ${String(tomb.id)} 字段缺失`);
    }
  }
  const formats = formatsDoc.formats.map((format) => {
    if (format.status !== "current" || format.magicOffset !== 0 || format.versions.length !== 1 || format.versions[0] !== 1) {
      fail(`format ${format.id} 不在支持的当前格式集合`);
    }
    if (typeof format.magic !== "string" || format.magic.length !== 4 || !/^[\x20-\x7e]{4}$/.test(format.magic)) fail(`format ${format.id} magic 非四字节 ASCII`);
    if (!Number.isInteger(format.kindCode) || format.kindCode <= 0) fail(`format ${format.id} kindCode 非法`);
    validateFormatFixture(format, format.fixtureHex, imageLayout);
    const specRel = `${protocolRootRel}/Software/${format.spec}`;
    const specBytes = readBytes(specRel);
    return {
      id: format.id,
      fullName: format.fullName,
      magic: format.magic,
      magicOffset: format.magicOffset,
      versions: [...format.versions],
      kind: format.kind,
      kindCode: format.kindCode,
      status: format.status,
      extensions: [...format.extensions],
      fileLabel: format.fileLabel,
      mime: format.mime,
      spec: specRel,
      specSha256: sha256(specBytes),
      fixtureHex: format.fixtureHex,
      fixtureLabel: format.fixtureLabel,
    };
  });
  if (formats.length !== 5 || new Set(formats.map((format) => format.kindCode)).size !== formats.length || new Set(formats.map((format) => format.id)).size !== formats.length) {
    fail("formats 必须为 5 个唯一 kind/id");
  }

  const directoryFiles = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const rel = path.relative(root, full).split(path.sep).join("/");
        directoryFiles.push({ path: rel, bytes: fs.statSync(full).size, sha256: sha256(fs.readFileSync(full)) });
      }
    }
  };
  walk(path.join(root, protocolRootRel));
  directoryFiles.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  const protocolTreeSha256 = sha256(directoryFiles.map((file) => `${file.path}\0${file.sha256}\n`).join(""));
  const schemasSha256 = sha256(protocols.map((protocol) => `${protocol.schemaPath}\0${protocol.schemaSha256}\n`).join(""));
  const documentsSha256 = sha256(protocols.map((protocol) => `${protocol.document}\0${protocol.documentSha256}\n`).join(""));
  const layoutModel = {
    schema: "zeros.protocol.layout/1",
    registryVersion: registry.registryVersion,
    updated: registry.updated,
    protocols,
    tombstones,
    formats,
    wire,
    imageLayout,
    directoryLayout: directoryFiles.map((file) => ({ path: file.path, bytes: file.bytes, sha256: file.sha256 })),
  };
  const layoutSha256 = sha256(JSON.stringify(layoutModel));
  const protocolRegistrySha = protocolRegistrySha256(registryBytes);
  const sourceIdentitySha256 = sha256([
    "zeros.protocol.source/1",
    protocolRegistrySha,
    schemasSha256,
    documentsSha256,
    sha256(formatsBytes),
    sha256(wireBytes),
    layoutSha256,
    protocolTreeSha256,
  ].join("\n"));
  const identity = {
    schema: "zeros.protocol.source/1",
    registryVersion: registry.registryVersion,
    updated: registry.updated,
    protocolCount: protocols.length,
    tombstoneCount: tombstones.length,
    formatCount: formats.length,
    protocolRegistrySha256: protocolRegistrySha,
    schemasSha256,
    documentsSha256,
    formatsSha256: sha256(formatsBytes),
    wireSha256: sha256(wireBytes),
    protocolTreeSha256,
    layoutSha256,
    sourceIdentitySha256,
  };

  const vectorsBase = {
    schema: "zeros.protocol.vectors/1",
    identity,
    config: protocols.map((protocol) => ({
      protocol: protocol.id,
      expectedCacheKey: protocol.cacheKey,
      fields: protocol.config.map((field) => ({
        name: field.name,
        unit: field.unit,
        type: field.type,
        min: field.min,
        max: field.max,
        vectors: [
          { value: field.min, expect: "OK" },
          { value: field.max, expect: "OK" },
          { value: decimalSubOne(field.min), expect: "RANGE_MIN" },
          { value: decimalAddOne(field.max), expect: "RANGE_MAX" },
        ],
      })),
      negative: [
        { values: protocol.config.slice(0, -1).map((field) => field.min), expect: "MISSING_FIELD" },
        { values: [...protocol.config.map((field) => field.min), "1"], expect: "EXTRA_FIELD" },
      ],
    })),
    tables: protocols.flatMap((protocol) => protocol.tables.filter((table) => table.name !== "Config").map((table) => {
      const codes = table.rows.map((row) => row.code);
      const min = Math.min(...codes);
      const max = Math.max(...codes);
      return {
        protocol: protocol.id,
        table: table.name,
        codes,
        vectors: [
          { code: min, expect: "OK" },
          { code: max, expect: "OK" },
          { code: min - 1, expect: "UNKNOWN_CODE" },
          { code: max + 1, expect: "UNKNOWN_CODE" },
        ],
      };
    })),
    formats: formats.map((format) => {
      const bytes = Buffer.from(format.fixtureHex, "hex");
      const mutations = [];
      const makeMutation = (name, offset, value) => {
        const copy = Buffer.from(bytes);
        if (typeof value === "number") copy.writeUInt16LE(value, offset);
        else if (typeof value === "string") copy.write(value, offset, "ascii");
        else copy[offset] = value;
        mutations.push({ name, hex: copy.toString("hex"), expect: "INVALID" });
      };
      makeMutation("magic", 0, "XXXX");
      makeMutation("version", 4, 2);
      makeMutation("kind", 6, 9);
      makeMutation("directory", 24, 63);
      makeMutation("flags", 48, 1);
      makeMutation("reserved", 56, 1);
      mutations.push({ name: "truncated", hex: bytes.subarray(0, 63).toString("hex"), expect: "TRUNCATED" });
      return { id: format.id, fixtureHex: format.fixtureHex, expect: "OK", mutations };
    }),
    wire: {
      rights: [
        { value: 1, expect: "OK" },
        { value: 2, expect: "OK" },
        { value: 4, expect: "OK" },
        { value: 3, expect: "OK" },
        { value: 5, expect: "OK" },
        { value: 0, expect: "INVALID_RIGHTS" },
        { value: 31, expect: "INVALID_RIGHTS" },
        { value: 32, expect: "INVALID_RIGHTS" },
        { value: 6, expect: "INVALID_RIGHTS" },
      ],
    },
    unknown: {
      protocol: "NOPE9",
      table: "NoSuchTable",
      code: 9999,
      expectProtocol: "UNKNOWN_PROTOCOL",
      expectTable: "UNKNOWN_TABLE",
      expectCode: "UNKNOWN_CODE",
    },
  };
  const vectors = { ...vectorsBase, vectorsSha256: sha256(JSON.stringify(vectorsBase)) };
  return {
    identity,
    vectorsSha256: vectors.vectorsSha256,
    vectors,
    protocols,
    tombstones,
    formats,
    wire,
    imageLayout,
    directoryLayout: layoutModel.directoryLayout,
  };
}

function protocolRegistrySha256(bytes) {
  return sha256(bytes);
}

function jsonText(value) {
  return JSON.stringify(value, null, 2);
}

function renderTs(model) {
  const lines = [];
  lines.push("/* @generated by Toolchain/gen-protocol-source.mjs; do not edit. */");
  lines.push("/* Sources: Documents/Protocol/protocols.json, adjacent schemas, Software/formats.json, Wire.md, ExecutableImage.md, SectionRegistry.md and side docs. */");
  const codeAlign = model.imageLayout.sections.find((section) => section.name === "CODE")?.alignmentMin ?? 16;
  lines.push(`export const PROTOCOL_SOURCE_IDENTITY = ${JSON.stringify(model.identity)} as const;`);
  lines.push(`const PROTOCOL_IMAGE_HEADER_BYTES_BIGINT = ${String(model.imageLayout.headerBytes)}n;`);
  lines.push(`const PROTOCOL_IMAGE_DIRECTORY_ENTRY_BYTES_BIGINT = ${String(model.imageLayout.directoryEntryBytes)}n;`);
  lines.push(`const PROTOCOL_CODE_ALIGN_BYTES_BIGINT = ${String(codeAlign)}n;`);
  lines.push(`export const ProtocolIds = ${JSON.stringify(Object.fromEntries(model.protocols.map((p) => [p.id, p.id])))} as const;`);
  lines.push(`export const ProtocolList = ${jsonText(model.protocols)} as const;`);
  lines.push(`export const SoftwareFormats = ${jsonText(model.formats)} as const;`);
  lines.push(`export const WireLayout = ${jsonText(model.wire)} as const;`);
  lines.push(`export const ImageDirectoryLayout = ${jsonText(model.imageLayout)} as const;`);
  lines.push(`export const ProtocolDirectoryLayout = ${jsonText(model.directoryLayout)} as const;`);
  lines.push(`export const ProtocolVectors = ${jsonText(model.vectors)} as const;`);
  lines.push("");
  lines.push(`type ProtocolId = keyof typeof ProtocolIds;
type ProtocolRecord = (typeof ProtocolList)[number];
export type ProtocolTable = ProtocolRecord["tables"][number];
export type ProtocolConfigValidation =
  | { readonly ok: true; readonly code: "OK"; readonly cacheKey: string }
  | { readonly ok: false; readonly code: "UNKNOWN_PROTOCOL" | "MISSING_FIELD" | "EXTRA_FIELD" | "RANGE_MIN" | "RANGE_MAX"; readonly field?: string };
export function protocolById(id: string): ProtocolRecord | null {
  for (const item of ProtocolList) if (item.id === id) return item;
  return null;
}
export function protocolCacheKey(id: string): string | null {
  const item = protocolById(id);
  return item === null ? null : item.cacheKey;
}
export function validateConfig(id: string, values: readonly bigint[]): ProtocolConfigValidation {
  const item = protocolById(id);
  if (item === null) return { ok: false, code: "UNKNOWN_PROTOCOL" };
  if (values.length < item.config.length) return { ok: false, code: "MISSING_FIELD" };
  if (values.length > item.config.length) return { ok: false, code: "EXTRA_FIELD" };
  for (const field of item.config) {
    const value = values[field.index];
    if (value === undefined) return { ok: false, code: "MISSING_FIELD", field: field.name };
    if (value < BigInt(field.min)) return { ok: false, code: "RANGE_MIN", field: field.name };
    if (value > BigInt(field.max)) return { ok: false, code: "RANGE_MAX", field: field.name };
  }
  return { ok: true, code: "OK", cacheKey: item.cacheKey };
}
export function validateOperation(id: string, table: string, code: number): "OK" | "UNKNOWN_PROTOCOL" | "UNKNOWN_TABLE" | "UNKNOWN_CODE" {
  const item = protocolById(id);
  if (item === null) return "UNKNOWN_PROTOCOL";
  const found = item.tables.find((entry) => entry.name === table);
  if (found === undefined) return "UNKNOWN_TABLE";
  return found.rows.some((row) => "code" in row && row.code === code) ? "OK" : "UNKNOWN_CODE";
}
export function validateRights(rights: number): "OK" | "INVALID_RIGHTS" {
  if (!Number.isInteger(rights) || rights <= 0 || (rights & ~WireLayout.rights.mask) !== 0) return "INVALID_RIGHTS";
  const write = (rights & 2) !== 0;
  const exec = (rights & 4) !== 0;
  return write && exec ? "INVALID_RIGHTS" : "OK";
}
function readU16(bytes: Uint8Array, at: number): number {
  const low = bytes[at] ?? 0;
  const high = bytes[at + 1] ?? 0;
  return low | (high << 8);
}
function readU64(bytes: Uint8Array, at: number): bigint {
  let value = 0n;
  for (let index = 7; index >= 0; index -= 1) value = (value << 8n) | BigInt(bytes[at + index] ?? 0);
  return value;
}
export function validateFormatHeader(bytes: Uint8Array): { readonly ok: boolean; readonly code: string; readonly formatId?: string } {
  if (bytes.length < ImageDirectoryLayout.headerBytes) return { ok: false, code: "TRUNCATED" };
  const magic = String.fromCharCode(bytes[0] ?? 0, bytes[1] ?? 0, bytes[2] ?? 0, bytes[3] ?? 0);
  const format = SoftwareFormats.find((item) => item.magic === magic && item.versions[0] === readU16(bytes, 4) && item.kindCode === readU16(bytes, 6));
  if (format === undefined) return { ok: false, code: "INVALID" };
  const fileBytes = readU64(bytes, 8);
  const entry = readU64(bytes, 16);
  const directory = readU64(bytes, 24);
  const count = readU64(bytes, 32);
  const stack = readU64(bytes, 40);
  const flags = readU64(bytes, 48);
  const reserved = readU64(bytes, 56);
  if (directory !== PROTOCOL_IMAGE_HEADER_BYTES_BIGINT || count === 0n || PROTOCOL_IMAGE_HEADER_BYTES_BIGINT + count * PROTOCOL_IMAGE_DIRECTORY_ENTRY_BYTES_BIGINT >= fileBytes || flags !== 0n || reserved !== 0n) {
    return { ok: false, code: "INVALID" };
  }
  if (format.kind === "executable" || format.kind === "driver") {
    if (stack === 0n || stack % PROTOCOL_CODE_ALIGN_BYTES_BIGINT !== 0n || entry % PROTOCOL_CODE_ALIGN_BYTES_BIGINT !== 0n || entry + PROTOCOL_CODE_ALIGN_BYTES_BIGINT > fileBytes - PROTOCOL_IMAGE_HEADER_BYTES_BIGINT - count * PROTOCOL_IMAGE_DIRECTORY_ENTRY_BYTES_BIGINT) {
      return { ok: false, code: "INVALID" };
    }
  } else if (entry !== 0n || stack !== 0n) {
    return { ok: false, code: "INVALID" };
  }
  return { ok: true, code: "OK", formatId: format.id };
}
export type { ProtocolId };
`);
  return `${lines.join("\n")}\n`;
}

function renderCpp(model) {
  const identity = model.identity;
  const lines = [];
  lines.push("// @generated by Toolchain/gen-protocol-source.mjs; do not edit.");
  lines.push("#pragma once");
  lines.push("#include <cstdint>");
  lines.push("#include <string_view>");
  lines.push("");
  lines.push("namespace obr::protocol {");
  lines.push(`inline constexpr std::string_view kSourceIdentitySha256 = "${identity.sourceIdentitySha256}";`);
  lines.push(`inline constexpr std::string_view kLayoutSha256 = "${identity.layoutSha256}";`);
  lines.push(`inline constexpr std::string_view kProtocolTreeSha256 = "${identity.protocolTreeSha256}";`);
  lines.push(`inline constexpr std::string_view kVectorsSha256 = "${model.vectorsSha256}";`);
  lines.push(`inline constexpr int kRegistryVersion = ${String(identity.registryVersion)};`);
  lines.push(`inline constexpr int kProtocolCount = ${String(identity.protocolCount)};`);
  lines.push(`inline constexpr int kTombstoneCount = ${String(identity.tombstoneCount)};`);
  lines.push(`inline constexpr int kFormatCount = ${String(identity.formatCount)};`);
  lines.push(`inline constexpr int kWireWordBytes = ${String(model.wire.wordBytes)};`);
  lines.push(`inline constexpr int kWireSqWords = ${String(model.wire.sq.words)};`);
  lines.push(`inline constexpr int kWireSqBytes = ${String(model.wire.sq.bytes)};`);
  lines.push(`inline constexpr int kWireSqAlignBytes = ${String(model.wire.sq.alignmentBytes)};`);
  lines.push(`inline constexpr int kWireCqWords = ${String(model.wire.cq.words)};`);
  lines.push(`inline constexpr int kWireCqBytes = ${String(model.wire.cq.bytes)};`);
  lines.push(`inline constexpr int kWireVectorWords = ${String(model.wire.vector.words)};`);
  lines.push(`inline constexpr int kWireVectorBytes = ${String(model.wire.vector.bytes)};`);
  lines.push(`inline constexpr int kWireVectorAlignBytes = ${String(model.wire.vector.alignmentBytes)};`);
  lines.push(`inline constexpr int kImageHeaderBytes = ${String(model.imageLayout.headerBytes)};`);
  lines.push(`inline constexpr int kImageDirectoryEntryBytes = ${String(model.imageLayout.directoryEntryBytes)};`);
  lines.push(`inline constexpr int kImageDirectoryEntryWords = ${String(model.imageLayout.directoryEntryWords)};`);
  lines.push(`inline constexpr std::uint32_t kRightsMask = ${String(model.wire.rights.mask)}U;`);
  lines.push("");
  lines.push(`inline constexpr std::string_view kProtocolIds[${String(model.protocols.length)}] = {`);
  for (const protocol of model.protocols) lines.push(`  "${protocol.id}",`);
  lines.push("};");
  lines.push(`inline constexpr std::string_view kProtocolCacheKeys[${String(model.protocols.length)}] = {`);
  for (const protocol of model.protocols) lines.push(`  "${protocol.cacheKey}",`);
  lines.push("};");
  lines.push(`struct ConfigField { std::string_view protocol; std::string_view name; std::string_view unit; std::uint64_t min; std::uint64_t max; };`);
  const configFields = model.protocols.flatMap((protocol) => protocol.config.map((field) => ({ protocol: protocol.id, ...field })));
  lines.push(`inline constexpr ConfigField kConfigFields[${String(configFields.length)}] = {`);
  for (const field of configFields) {
    lines.push(`  {"${field.protocol}", "${field.name}", "${field.unit}", ${field.min}ULL, ${field.max}ULL},`);
  }
  lines.push("};");
  lines.push(`struct FormatSpec { std::string_view id; std::string_view magic; std::uint16_t version; std::uint16_t kindCode; };`);
  lines.push(`inline constexpr FormatSpec kFormats[${String(model.formats.length)}] = {`);
  for (const format of model.formats) {
    lines.push(`  {"${format.id}", "${format.magic}", ${String(format.versions[0])}U, ${String(format.kindCode)}U},`);
  }
  lines.push("};");
  lines.push(`struct SectionSpec { std::uint32_t code; std::string_view name; std::uint32_t rights; std::uint32_t alignmentMin; std::uint32_t sizeMultiple; };`);
  lines.push(`inline constexpr SectionSpec kSections[${String(model.imageLayout.sections.length)}] = {`);
  for (const section of model.imageLayout.sections) {
    lines.push(`  {${String(section.code)}U, "${section.name}", ${String(section.rights)}U, ${String(section.alignmentMin)}U, ${String(section.sizeMultiple)}U},`);
  }
  lines.push("};");
  lines.push(`inline constexpr std::string_view kVectorsJson = R"ZPV(${JSON.stringify(model.vectors)})ZPV";`);
  lines.push("} // namespace obr::protocol");
  return `${lines.join("\n")}\n`;
}

function renderRust(model) {
  const identity = model.identity;
  const codeAlign = model.imageLayout.sections.find((section) => section.name === "CODE")?.alignmentMin ?? 16;
  const lines = [];
  lines.push("// @generated by Toolchain/gen-protocol-source.mjs; do not edit.");
  lines.push(`pub const SOURCE_IDENTITY_SCHEMA: &str = "${identity.schema}";`);
  lines.push(`pub const SOURCE_IDENTITY_SHA256: &str = "${identity.sourceIdentitySha256}";`);
  lines.push(`pub const LAYOUT_SHA256: &str = "${identity.layoutSha256}";`);
  lines.push(`pub const PROTOCOL_TREE_SHA256: &str = "${identity.protocolTreeSha256}";`);
  lines.push(`pub const VECTORS_SHA256: &str = "${model.vectorsSha256}";`);
  lines.push(`pub const REGISTRY_VERSION: u32 = ${String(identity.registryVersion)};`);
  lines.push(`pub const PROTOCOL_COUNT: usize = ${String(identity.protocolCount)};`);
  lines.push(`pub const TOMBSTONE_COUNT: usize = ${String(identity.tombstoneCount)};`);
  lines.push(`pub const FORMAT_COUNT: usize = ${String(identity.formatCount)};`);
  lines.push(`pub const WIRE_WORD_BYTES: usize = ${String(model.wire.wordBytes)};`);
  lines.push(`pub const WIRE_SQ_WORDS: usize = ${String(model.wire.sq.words)};`);
  lines.push(`pub const WIRE_SQ_BYTES: usize = ${String(model.wire.sq.bytes)};`);
  lines.push(`pub const WIRE_SQ_ALIGN_BYTES: usize = ${String(model.wire.sq.alignmentBytes)};`);
  lines.push(`pub const WIRE_CQ_WORDS: usize = ${String(model.wire.cq.words)};`);
  lines.push(`pub const WIRE_CQ_BYTES: usize = ${String(model.wire.cq.bytes)};`);
  lines.push(`pub const WIRE_VECTOR_WORDS: usize = ${String(model.wire.vector.words)};`);
  lines.push(`pub const WIRE_VECTOR_BYTES: usize = ${String(model.wire.vector.bytes)};`);
  lines.push(`pub const WIRE_VECTOR_ALIGN_BYTES: usize = ${String(model.wire.vector.alignmentBytes)};`);
  lines.push(`pub const RIGHTS_MASK: u8 = ${String(model.wire.rights.mask)};`);
  lines.push(`pub const IMAGE_HEADER_BYTES: usize = ${String(model.imageLayout.headerBytes)};`);
  lines.push(`pub const IMAGE_DIRECTORY_ENTRY_BYTES: usize = ${String(model.imageLayout.directoryEntryBytes)};`);
  lines.push(`pub const CODE_ALIGN_BYTES: u64 = ${String(codeAlign)};`);
  lines.push(`#[derive(Clone, Copy, Debug)] pub struct ConfigField { pub protocol: &'static str, pub name: &'static str, pub min: u128, pub max: u128 }`);
  const configFields = model.protocols.flatMap((protocol) => protocol.config.map((field) => ({ protocol: protocol.id, ...field })));
  lines.push(`pub const CONFIG_FIELDS: [ConfigField; ${String(configFields.length)}] = [`);
  for (const field of configFields) {
    lines.push(`    ConfigField { protocol: "${field.protocol}", name: "${field.name}", min: ${field.min}u128, max: ${field.max}u128 },`);
  }
  lines.push("];");
  lines.push(`#[derive(Clone, Copy, Debug)] pub struct FormatSpec { pub id: &'static str, pub magic: &'static str, pub version: u16, pub kind_code: u16, pub executable: bool }`);
  lines.push(`pub const FORMAT_SPECS: [FormatSpec; ${String(model.formats.length)}] = [`);
  for (const format of model.formats) {
    lines.push(`    FormatSpec { id: "${format.id}", magic: "${format.magic}", version: ${String(format.versions[0])}u16, kind_code: ${String(format.kindCode)}u16, executable: ${format.kind === "executable" || format.kind === "driver" ? "true" : "false"} },`);
  }
  lines.push("];");
  lines.push(`pub const FORMAT_FIXTURES: [(&str, &str); ${String(model.formats.length)}] = [`);
  for (const format of model.formats) {
    lines.push(`    ("${format.id}", "${format.fixtureHex}"),`);
  }
  lines.push("];");
  lines.push(`pub const PROTOCOL_IDS: [&str; ${String(model.protocols.length)}] = [${model.protocols.map((p) => `"${p.id}"`).join(", ")}];`);
  lines.push(`pub const PROTOCOL_CACHE_KEYS: [&str; ${String(model.protocols.length)}] = [${model.protocols.map((p) => `"${p.cacheKey}"`).join(", ")}];`);
  lines.push(`pub const FORMAT_IDS: [&str; ${String(model.formats.length)}] = [${model.formats.map((f) => `"${f.id}"`).join(", ")}];`);
  lines.push(`pub const FORMAT_MAGICS: [&str; ${String(model.formats.length)}] = [${model.formats.map((f) => `"${f.magic}"`).join(", ")}];`);
  lines.push(`pub const VECTORS_JSON: &str = r###"${JSON.stringify(model.vectors)}"###;`);
  lines.push("pub fn protocol_index(id: &str) -> Option<usize> { PROTOCOL_IDS.iter().position(|item| *item == id) }");
  lines.push("pub fn config_field_count(index: usize) -> usize { CONFIG_FIELDS.iter().filter(|field| field.protocol == PROTOCOL_IDS[index]).count() }");
  lines.push("pub fn validate_config(id: &str, values: &[u128]) -> &'static str {");
  lines.push("    let Some(index) = protocol_index(id) else { return \"UNKNOWN_PROTOCOL\"; };");
  lines.push("    let fields: Vec<&ConfigField> = CONFIG_FIELDS.iter().filter(|field| field.protocol == PROTOCOL_IDS[index]).collect();");
  lines.push("    if values.len() < fields.len() { return \"MISSING_FIELD\"; }");
  lines.push("    if values.len() > fields.len() { return \"EXTRA_FIELD\"; }");
  lines.push("    for (slot, field) in fields.iter().enumerate() {");
  lines.push("        let value = values[slot];");
  lines.push("        if value < field.min { return \"RANGE_MIN\"; }");
  lines.push("        if value > field.max { return \"RANGE_MAX\"; }");
  lines.push("    }");
  lines.push("    \"OK\"");
  lines.push("}");
  lines.push("pub fn validate_rights(rights: u8) -> bool { rights != 0 && (rights & !RIGHTS_MASK) == 0 && !((rights & 2) != 0 && (rights & 4) != 0) }");
  lines.push("pub fn validate_format_header(bytes: &[u8]) -> &'static str {");
  lines.push("    if bytes.len() < IMAGE_HEADER_BYTES { return \"TRUNCATED\"; }");
  lines.push("    let magic = std::str::from_utf8(&bytes[0..4]).unwrap_or(\"\");");
  lines.push("    let version = u16::from_le_bytes([bytes[4], bytes[5]]);");
  lines.push("    let kind = u16::from_le_bytes([bytes[6], bytes[7]]);");
  lines.push("    let Some(spec) = FORMAT_SPECS.iter().find(|item| item.magic == magic && item.version == version && item.kind_code == kind) else { return \"INVALID\"; };");
  lines.push("    if bytes.read_u64_le(24) != IMAGE_HEADER_BYTES as u64 || bytes.read_u64_le(32) == 0 || bytes.read_u64_le(48) != 0 || bytes.read_u64_le(56) != 0 { return \"INVALID\"; }");
  lines.push("    let size = bytes.read_u64_le(8);");
  lines.push("    let count = bytes.read_u64_le(32);");
  lines.push("    let entry = bytes.read_u64_le(16);");
  lines.push("    let stack = bytes.read_u64_le(40);");
  lines.push("    let header = IMAGE_HEADER_BYTES as u64;");
  lines.push("    let dir_entry = IMAGE_DIRECTORY_ENTRY_BYTES as u64;");
  lines.push("    if count > (u64::MAX - header) / dir_entry || header + count * dir_entry >= size { return \"INVALID\"; }");
  lines.push("    let directory_end = header + count * dir_entry;");
  lines.push("    if spec.executable {");
  lines.push("        if stack == 0 || stack % CODE_ALIGN_BYTES != 0 || entry % CODE_ALIGN_BYTES != 0 || entry + CODE_ALIGN_BYTES > size - directory_end { return \"INVALID\"; }");
  lines.push("    } else if entry != 0 || stack != 0 { return \"INVALID\"; }");
  lines.push("    \"OK\"");
  lines.push("}");
  lines.push("trait ReadLe64 { fn read_u64_le(&self, at: usize) -> u64; }");
  lines.push("impl ReadLe64 for [u8] { fn read_u64_le(&self, at: usize) -> u64 { u64::from_le_bytes([self[at], self[at + 1], self[at + 2], self[at + 3], self[at + 4], self[at + 5], self[at + 6], self[at + 7]]) } }");
  lines.push("#[cfg(test)]");
  lines.push("mod tests {");
  lines.push("    use super::*;");
  lines.push("    fn decode_hex(hex: &str) -> Vec<u8> {");
  lines.push("        let unit = |b: u8| match b { b'0'..=b'9' => b - b'0', b'a'..=b'f' => b - b'a' + 10, _ => panic!(\"invalid hex\") };");
  lines.push("        let bytes = hex.as_bytes();");
  lines.push("        (0..bytes.len() / 2).map(|index| (unit(bytes[index * 2]) << 4) | unit(bytes[index * 2 + 1])).collect()");
  lines.push("    }");
  lines.push("    #[test] fn identity_and_vectors_are_generated() {");
  lines.push("        assert_eq!(SOURCE_IDENTITY_SHA256.len(), 64);");
  lines.push("        assert_eq!(LAYOUT_SHA256.len(), 64);");
  lines.push("        assert_eq!(PROTOCOL_TREE_SHA256.len(), 64);");
  lines.push(`        assert_eq!(PROTOCOL_COUNT, ${String(identity.protocolCount)});`);
  lines.push("        assert_eq!(PROTOCOL_IDS.len(), PROTOCOL_COUNT);");
  lines.push("        assert_eq!(PROTOCOL_CACHE_KEYS.len(), PROTOCOL_COUNT);");
  lines.push(`        assert_eq!(FORMAT_COUNT, ${String(identity.formatCount)});`);
  lines.push("        assert_eq!(FORMAT_SPECS.len(), FORMAT_COUNT);");
  lines.push("        assert_eq!(FORMAT_FIXTURES.len(), FORMAT_COUNT);");
  lines.push("        assert_eq!(PROTOCOL_IDS[0], \"ZMP2\");");
  lines.push("        assert_eq!(PROTOCOL_IDS[PROTOCOL_COUNT - 1], \"ZCLK2\");");
  lines.push("        assert_eq!(PROTOCOL_CACHE_KEYS[0], \"ZMP2@2:e801809aed9b694d:ae19e8a2eb4a75bf\");");
  lines.push("        assert!(VECTORS_JSON.contains(\"zeros.protocol.vectors/1\"));");
  lines.push("        assert!(VECTORS_JSON.contains(VECTORS_SHA256));");
  lines.push("        assert!(VECTORS_JSON.contains(SOURCE_IDENTITY_SHA256));");
  lines.push("        assert!(VECTORS_JSON.contains(LAYOUT_SHA256));");
  lines.push("    }");
  lines.push("    #[test] fn config_boundaries_cover_every_field() {");
  lines.push("        for id in PROTOCOL_IDS {");
  lines.push("            let index = protocol_index(id).unwrap();");
  lines.push("            let count = config_field_count(index);");
  lines.push("            assert!(count > 0);");
  lines.push("            let fields: Vec<&ConfigField> = CONFIG_FIELDS.iter().filter(|field| field.protocol == id).collect();");
  lines.push("            assert_eq!(fields.len(), count);");
  lines.push("            let mut mins = vec![0u128; count];");
  lines.push("            for (slot, field) in fields.iter().enumerate() {");
  lines.push("                assert!(field.min <= field.max);");
  lines.push("                assert!(field.max <= u64::MAX as u128);");
  lines.push("                assert!(!field.name.is_empty());");
  lines.push("                mins[slot] = field.min;");
  lines.push("            }");
  lines.push("            assert_eq!(validate_config(id, &mins), \"OK\");");
  lines.push("            let maxs: Vec<u128> = fields.iter().map(|field| field.max).collect();");
  lines.push("            assert_eq!(validate_config(id, &maxs), \"OK\");");
  lines.push("            let mut missing = mins.clone();");
  lines.push("            missing.pop();");
  lines.push("            assert_eq!(validate_config(id, &missing), \"MISSING_FIELD\");");
  lines.push("            let mut extra = mins.clone();");
  lines.push("            extra.push(0);");
  lines.push("            assert_eq!(validate_config(id, &extra), \"EXTRA_FIELD\");");
  lines.push("            for (slot, field) in fields.iter().enumerate() {");
  lines.push("                if field.min > 0 {");
  lines.push("                    let mut values = mins.clone();");
  lines.push("                    values[slot] = field.min - 1;");
  lines.push("                    assert_eq!(validate_config(id, &values), \"RANGE_MIN\");");
  lines.push("                }");
  lines.push("                let mut values = mins.clone();");
  lines.push("                values[slot] = field.max + 1;");
  lines.push("                assert_eq!(validate_config(id, &values), \"RANGE_MAX\");");
  lines.push("            }");
  lines.push("        }");
  lines.push("        assert_eq!(validate_config(\"NOPE9\", &[]), \"UNKNOWN_PROTOCOL\");");
  lines.push("    }");
  lines.push("    #[test] fn formats_and_rights_vectors() {");
  lines.push("        for (id, hex) in FORMAT_FIXTURES {");
  lines.push("            let bytes = decode_hex(hex);");
  lines.push("            assert_eq!(validate_format_header(&bytes), \"OK\", \"{}\", id);");
  lines.push("            let mut magic = bytes.clone();");
  lines.push("            magic[0] = b'X'; magic[1] = b'X'; magic[2] = b'X'; magic[3] = b'X';");
  lines.push("            assert_eq!(validate_format_header(&magic), \"INVALID\");");
  lines.push("            let mut version = bytes.clone();");
  lines.push("            version[4] = 2;");
  lines.push("            assert_eq!(validate_format_header(&version), \"INVALID\");");
  lines.push("            let mut kind = bytes.clone();");
  lines.push("            kind[6] = 9;");
  lines.push("            assert_eq!(validate_format_header(&kind), \"INVALID\");");
  lines.push("            let mut directory = bytes.clone();");
  lines.push("            directory[24] = 63;");
  lines.push("            assert_eq!(validate_format_header(&directory), \"INVALID\");");
  lines.push("            let mut flags = bytes.clone();");
  lines.push("            flags[48] = 1;");
  lines.push("            assert_eq!(validate_format_header(&flags), \"INVALID\");");
  lines.push("            let mut reserved = bytes.clone();");
  lines.push("            reserved[56] = 1;");
  lines.push("            assert_eq!(validate_format_header(&reserved), \"INVALID\");");
  lines.push("            assert_eq!(validate_format_header(&bytes[0..IMAGE_HEADER_BYTES - 1]), \"TRUNCATED\");");
  lines.push("        }");
  lines.push("        for (rights, expect) in [(1u8, true), (2, true), (4, true), (3, true), (5, true), (0, false), (6, false), (31, false), (32, false)] {");
  lines.push("            assert_eq!(validate_rights(rights), expect);");
  lines.push("        }");
  lines.push("    }");
  lines.push("}");
  return `${lines.join("\n")}\n`;
}

function renderObr(model) {
  const identity = model.identity;
  const lines = [];
  lines.push("/* @generated by Toolchain/gen-protocol-source.mjs; do not edit. */");
  lines.push(`const long ProtocolSourceSchema = 1L;`);
  lines.push(`const long ProtocolRegistryVersion = ${String(identity.registryVersion)}L;`);
  lines.push(`const long ProtocolCount = ${String(identity.protocolCount)}L;`);
  lines.push(`const long ProtocolTombstoneCount = ${String(identity.tombstoneCount)}L;`);
  lines.push(`const long ProtocolFormatCount = ${String(identity.formatCount)}L;`);
  lines.push(`const long ProtocolVectorCount = ${String(model.vectors.config.length + model.vectors.tables.length + model.vectors.formats.length)}L;`);
  lines.push(`const long ProtocolWireWordBytes = ${String(model.wire.wordBytes)}L;`);
  lines.push(`const long ProtocolWireSqWords = ${String(model.wire.sq.words)}L;`);
  lines.push(`const long ProtocolWireSqBytes = ${String(model.wire.sq.bytes)}L;`);
  lines.push(`const long ProtocolWireSqAlignBytes = ${String(model.wire.sq.alignmentBytes)}L;`);
  lines.push(`const long ProtocolWireCqWords = ${String(model.wire.cq.words)}L;`);
  lines.push(`const long ProtocolWireCqBytes = ${String(model.wire.cq.bytes)}L;`);
  lines.push(`const long ProtocolWireVectorWords = ${String(model.wire.vector.words)}L;`);
  lines.push(`const long ProtocolWireVectorBytes = ${String(model.wire.vector.bytes)}L;`);
  lines.push(`const long ProtocolWireVectorAlignBytes = ${String(model.wire.vector.alignmentBytes)}L;`);
  lines.push(`const long ProtocolRightsRead = 1L;`);
  lines.push(`const long ProtocolRightsWrite = 2L;`);
  lines.push(`const long ProtocolRightsExec = 4L;`);
  lines.push(`const long ProtocolRightsManage = 8L;`);
  lines.push(`const long ProtocolRightsGrant = 16L;`);
  lines.push(`const long ProtocolRightsMask = ${String(model.wire.rights.mask)}L;`);
  lines.push(`const long ProtocolImageHeaderBytes = ${String(model.imageLayout.headerBytes)}L;`);
  lines.push(`const long ProtocolImageDirectoryEntryBytes = ${String(model.imageLayout.directoryEntryBytes)}L;`);
  lines.push(`const long ProtocolImageDirectoryEntryWords = ${String(model.imageLayout.directoryEntryWords)}L;`);
  for (const format of model.formats) {
    const name = format.id.replace(/[^A-Za-z0-9]/g, "_");
    lines.push(`const long ProtocolFormatKind_${name} = ${String(format.kindCode)}L;`);
  }
  for (const section of model.imageLayout.sections) {
    lines.push(`const long ProtocolSection${section.name} = ${String(section.code)}L;`);
    lines.push(`const long ProtocolSection${section.name}Rights = ${String(section.rights)}L;`);
  }
  lines.push(`const string ProtocolSourceIdentity = "${identity.sourceIdentitySha256}";`);
  lines.push(`const string ProtocolLayoutSha = "${identity.layoutSha256}";`);
  lines.push(`const string ProtocolTreeSha = "${identity.protocolTreeSha256}";`);
  lines.push(`const string ProtocolVectorsSha = "${model.vectorsSha256}";`);
  const vectorsJson = JSON.stringify(model.vectors).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  lines.push(`const string ProtocolVectorsJson = "${vectorsJson}";`);
  return `${lines.join("\n")}\n`;
}

function renderJsModule(model, esm) {
  const lines = [];
  const codeAlign = model.imageLayout.sections.find((section) => section.name === "CODE")?.alignmentMin ?? 16;
  lines.push("/* @generated by Toolchain/gen-protocol-source.mjs; do not edit. */");
  lines.push(`const PROTOCOL_SOURCE_IDENTITY = ${jsonText(model.identity)};`);
  lines.push(`const PROTOCOL_IMAGE_HEADER_BYTES_BIGINT = ${String(model.imageLayout.headerBytes)}n;`);
  lines.push(`const PROTOCOL_IMAGE_DIRECTORY_ENTRY_BYTES_BIGINT = ${String(model.imageLayout.directoryEntryBytes)}n;`);
  lines.push(`const PROTOCOL_CODE_ALIGN_BYTES_BIGINT = ${String(codeAlign)}n;`);
  lines.push(`const PROTOCOL_LIST = ${jsonText(model.protocols)};`);
  lines.push(`const PROTOCOL_SCHEMAS = Object.fromEntries(PROTOCOL_LIST.map((item) => [item.id, { id: item.id, version: item.schemaVersion, config: item.config, tables: item.tables }]));`);
  lines.push(`const SOFTWARE_FORMATS = ${jsonText(model.formats)};`);
  lines.push(`const WIRE_LAYOUT = ${jsonText(model.wire)};`);
  lines.push(`const IMAGE_DIRECTORY_LAYOUT = ${jsonText(model.imageLayout)};`);
  lines.push(`const PROTOCOL_VECTORS = ${jsonText(model.vectors)};`);
  lines.push(`
function protocolById(id) {
  return PROTOCOL_LIST.find((item) => item.id === id) || null;
}
function protocolCacheKey(id) {
  const item = protocolById(id);
  return item === null ? null : item.cacheKey;
}
function validateConfig(id, values) {
  const item = protocolById(id);
  if (item === null) return { ok: false, code: "UNKNOWN_PROTOCOL" };
  if (values.length < item.config.length) return { ok: false, code: "MISSING_FIELD" };
  if (values.length > item.config.length) return { ok: false, code: "EXTRA_FIELD" };
  for (const field of item.config) {
    const value = values[field.index];
    if (value === undefined) return { ok: false, code: "MISSING_FIELD", field: field.name };
    if (value < BigInt(field.min)) return { ok: false, code: "RANGE_MIN", field: field.name };
    if (value > BigInt(field.max)) return { ok: false, code: "RANGE_MAX", field: field.name };
  }
  return { ok: true, code: "OK", cacheKey: item.cacheKey };
}
function validateOperation(id, table, code) {
  const item = protocolById(id);
  if (item === null) return "UNKNOWN_PROTOCOL";
  const found = item.tables.find((entry) => entry.name === table);
  if (found === undefined) return "UNKNOWN_TABLE";
  return found.rows.some((row) => Object.prototype.hasOwnProperty.call(row, "code") && row.code === code) ? "OK" : "UNKNOWN_CODE";
}
function validateRights(rights) {
  if (!Number.isInteger(rights) || rights <= 0 || (rights & ~WIRE_LAYOUT.rights.mask) !== 0) return "INVALID_RIGHTS";
  const write = (rights & 2) !== 0;
  const exec = (rights & 4) !== 0;
  return write && exec ? "INVALID_RIGHTS" : "OK";
}
function readU16(bytes, at) { return bytes[at] | (bytes[at + 1] << 8); }
function readU64(bytes, at) {
  let value = 0n;
  for (let index = 7; index >= 0; index -= 1) value = (value << 8n) | BigInt(bytes[at + index] || 0);
  return value;
}
function validateFormatHeader(bytes) {
  if (bytes.length < IMAGE_DIRECTORY_LAYOUT.headerBytes) return { ok: false, code: "TRUNCATED" };
  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  const format = SOFTWARE_FORMATS.find((item) => item.magic === magic && item.versions[0] === readU16(bytes, 4) && item.kindCode === readU16(bytes, 6));
  if (format === undefined) return { ok: false, code: "INVALID" };
  const fileBytes = readU64(bytes, 8);
  const entry = readU64(bytes, 16);
  const directory = readU64(bytes, 24);
  const count = readU64(bytes, 32);
  const stack = readU64(bytes, 40);
  const flags = readU64(bytes, 48);
  const reserved = readU64(bytes, 56);
  if (directory !== PROTOCOL_IMAGE_HEADER_BYTES_BIGINT || count === 0n || PROTOCOL_IMAGE_HEADER_BYTES_BIGINT + count * PROTOCOL_IMAGE_DIRECTORY_ENTRY_BYTES_BIGINT >= fileBytes || flags !== 0n || reserved !== 0n) return { ok: false, code: "INVALID" };
  if (format.kind === "executable" || format.kind === "driver") {
    if (stack === 0n || stack % PROTOCOL_CODE_ALIGN_BYTES_BIGINT !== 0n || entry % PROTOCOL_CODE_ALIGN_BYTES_BIGINT !== 0n || entry + PROTOCOL_CODE_ALIGN_BYTES_BIGINT > fileBytes - PROTOCOL_IMAGE_HEADER_BYTES_BIGINT - count * PROTOCOL_IMAGE_DIRECTORY_ENTRY_BYTES_BIGINT) return { ok: false, code: "INVALID" };
  } else if (entry !== 0n || stack !== 0n) return { ok: false, code: "INVALID" };
  return { ok: true, code: "OK", formatId: format.id };
}
`);
  const names = [
    "PROTOCOL_SOURCE_IDENTITY",
    "PROTOCOL_LIST",
    "PROTOCOL_SCHEMAS",
    "SOFTWARE_FORMATS",
    "WIRE_LAYOUT",
    "IMAGE_DIRECTORY_LAYOUT",
    "PROTOCOL_VECTORS",
    "protocolById",
    "protocolCacheKey",
    "validateConfig",
    "validateOperation",
    "validateRights",
    "validateFormatHeader",
  ];
  if (esm) {
    lines.push(`export { ${names.join(", ")} };`);
  } else {
    lines.push(`module.exports = { ${names.join(", ")} };`);
  }
  return `${lines.join("\n")}\n`;
}

function renderOutputs(model) {
  return new Map([
    ["ZerOS-PRO/Hardware/Machine/ProtocolConstants.generated.ts", renderTs(model)],
    ["Compiler/ObrCompiler/src/protocol/ProtocolConstants.generated.hpp", renderCpp(model)],
    ["ZerOS-PRO/Hardware/Nic/Server/src/protocol_constants_generated.rs", renderRust(model)],
    ["Compiler/ObrCompiler/lib/obr/protocol/generated.mr", renderObr(model)],
    ["Compiler/ObrLanguageTools/src/protocolConstants.generated.js", renderJsModule(model, false)],
    ["Compiler/Debugger/Tools/protocol-constants.generated.mjs", renderJsModule(model, true)],
  ]);
}

function main() {
  const args = process.argv.slice(2);
  const rootArg = args.find((arg) => arg.startsWith("--root="));
  root = rootArg === undefined ? defaultRoot : path.resolve(rootArg.slice("--root=".length));
  const writeMode = args.includes("--write");
  const checkMode = args.includes("--check");
  const printIdentity = args.includes("--print-identity");
  if (!writeMode && !checkMode && !printIdentity) {
    process.stderr.write("用法: gen-protocol-source.mjs --write | --check | --print-identity [--root=<repo>]\n");
    process.exit(2);
  }
  const model = buildModel();
  if (printIdentity) {
    process.stdout.write(`${JSON.stringify({ ...model.identity, vectorsSha256: model.vectorsSha256 }, null, 2)}\n`);
    return;
  }
  const outputs = renderOutputs(model);
  if (writeMode) {
    for (const [rel, content] of outputs) {
      const target = path.join(root, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, "utf8");
      process.stdout.write(`wrote: ${rel}\n`);
    }
    process.stdout.write(`[protocol-source] identity ${model.identity.sourceIdentitySha256.slice(0, 16)} protocols=${String(model.protocols.length)} formats=${String(model.formats.length)} vectors=${String(model.vectors.config.length)}/${String(model.vectors.tables.length)}/${String(model.vectors.formats.length)}\n`);
    return;
  }
  if (checkMode) {
    let failed = false;
    for (const [rel, content] of outputs) {
      const target = path.join(root, rel);
      if (!fs.existsSync(target)) {
        process.stderr.write(`missing: ${rel}\n`);
        failed = true;
        continue;
      }
      if (fs.readFileSync(target, "utf8") !== content) {
        process.stderr.write(`stale: ${rel}\n`);
        failed = true;
      }
    }
    if (failed) process.exit(1);
    process.stdout.write(`[protocol-source] generated artifacts ok; identity ${model.identity.sourceIdentitySha256.slice(0, 16)}; layout ${model.identity.layoutSha256.slice(0, 16)}; vectors ${String(model.vectors.config.length)} config/${String(model.vectors.tables.length)} tables/${String(model.vectors.formats.length)} formats\n`);
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}

export { buildModel, renderOutputs };
export const outputPaths = [
  "ZerOS-PRO/Hardware/Machine/ProtocolConstants.generated.ts",
  "Compiler/ObrCompiler/src/protocol/ProtocolConstants.generated.hpp",
  "ZerOS-PRO/Hardware/Nic/Server/src/protocol_constants_generated.rs",
  "Compiler/ObrCompiler/lib/obr/protocol/generated.mr",
  "Compiler/ObrLanguageTools/src/protocolConstants.generated.js",
  "Compiler/Debugger/Tools/protocol-constants.generated.mjs",
];
