/**
 * D1 ZBIN strict loader-plan regression:
 * - strict parse/validation of all five kinds (64 B header, 48 B directory,
 *   seven sections, rights, STR/SYM/REL, archive members, shared exports/deps)
 * - exact 128 B minimal executable vector and rejections from Conformance §2.5
 * - transactional mapping plan with immutable failure when existing mapping or
 *   lease space conflicts, dependencies are bad, or limits/relocations fail
 * - u64 fields above Number.MAX_SAFE_INTEGER keep exact BigInt semantics
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const { outputFiles } = await build({
  entryPoints: [path.resolve(repo, "ZerOS-PRO/Hardware/Cpu/Native/ZbinImage.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { parseZbin, planZbinLoad, ZbinError, ZbinDefaultPageBytes } = module.ZerOS.Hardware.Cpu;

const U64_LIMIT = 1n << 64n;
const U64_MAX = U64_LIMIT - 1n;
const I64_MIN = -(1n << 63n);

/* -------------------------------------------------------------------------- */
/* Test byte builders                                                         */
/* -------------------------------------------------------------------------- */

function concat(...parts) {
  const arrays = parts.map((part) => (part instanceof Uint8Array ? part : Uint8Array.from(part)));
  let total = 0;
  for (const array of arrays) total += array.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const array of arrays) {
    out.set(array, at);
    at += array.length;
  }
  return out;
}

function utf8(text) {
  return Uint8Array.from(Buffer.from(text, "utf8"));
}

function u16(value) {
  const out = new Uint8Array(2);
  out[0] = value & 0xff;
  out[1] = (value >>> 8) & 0xff;
  return out;
}

function u64(value) {
  let current = typeof value === "bigint" ? value : BigInt(value);
  current = BigInt.asUintN(64, current);
  const out = new Uint8Array(8);
  for (let index = 0; index < 8; index += 1) {
    out[index] = Number((current >> BigInt(index * 8)) & 0xffn);
  }
  return out;
}

function setU16(bytes, at, value) {
  bytes[at] = value & 0xff;
  bytes[at + 1] = (value >>> 8) & 0xff;
}

function setU64(bytes, at, value) {
  bytes.set(u64(value), at);
}

function alignUp(value, alignment) {
  const remainder = value % alignment;
  return remainder === 0n ? value : value + (alignment - remainder);
}

function cloneBytes(bytes) {
  return Uint8Array.from(bytes);
}

function mutate(bytes, fn) {
  const copy = cloneBytes(bytes);
  fn(copy);
  return copy;
}

function codeBytes(length = 16, prefix = [0x28, 0x00]) {
  const out = new Uint8Array(length);
  for (let index = 0; index < prefix.length && index < out.length; index += 1) {
    out[index] = prefix[index];
  }
  return out;
}

function buildZbin({ kind, sections, entry = 0n, stackBytes = 0n, flags = 0n, reserved = 0n }) {
  const placed = [];
  let cursor = 64n + BigInt(sections.length) * 48n;
  for (const section of sections) {
    const type = section.type;
    const data = section.bytes instanceof Uint8Array ? section.bytes : Uint8Array.from(section.bytes);
    const alignment = section.alignment ?? (type === 1 ? 16n : 1n);
    const offset = alignUp(cursor, alignment);
    const fileSize = BigInt(data.length);
    const memorySize = section.memorySize ?? fileSize;
    const rights = section.rights ?? (type === 1 ? 5n : type === 3 ? 3n : 1n);
    placed.push({ type, data, alignment, offset, fileSize, memorySize, rights });
    cursor = offset + fileSize;
  }
  const fileBytes = cursor;
  const header = concat(
    Uint8Array.from(Buffer.from("ZBIN", "latin1")),
    u16(1),
    u16(kind),
    u64(fileBytes),
    u64(entry),
    u64(64n),
    u64(BigInt(placed.length)),
    u64(stackBytes),
    u64(flags),
    u64(reserved),
  );
  assert.equal(header.length, 64);
  const directory = new Uint8Array(placed.length * 48);
  placed.forEach((section, index) => {
    const at = index * 48;
    setU64(directory, at, BigInt(section.type));
    setU64(directory, at + 8, section.offset);
    setU64(directory, at + 16, section.fileSize);
    setU64(directory, at + 24, section.memorySize);
    setU64(directory, at + 32, section.alignment);
    setU64(directory, at + 40, section.rights);
  });
  const parts = [header, directory];
  let position = 64n + BigInt(placed.length) * 48n;
  for (const section of placed) {
    const gap = Number(section.offset - position);
    if (gap > 0) parts.push(new Uint8Array(gap));
    parts.push(section.data);
    position = section.offset + section.fileSize;
  }
  assert.equal(position, fileBytes);
  return concat(...parts);
}

function makeStrTable(names) {
  const parts = [];
  const offsets = new Map();
  let offset = 0n;
  for (const name of names) {
    const nameBytes = utf8(name);
    const entry = concat(u64(BigInt(nameBytes.length)), nameBytes);
    if (!offsets.has(name)) offsets.set(name, offset);
    parts.push(entry);
    offset += BigInt(entry.length);
  }
  return { bytes: concat(...parts), offsets };
}

function makeSymEntry({ nameOffset = 0n, section = 0n, offset = 0n, size = 0n, binding = 0n, module = 0n }) {
  return concat(
    u64(nameOffset),
    u64(section),
    u64(offset),
    u64(size),
    u64(binding),
    u64(module),
  );
}

function makeRelEntry({ section = 0n, offset = 0n, symbol = 0n, kind = 1n, addend = 0n }) {
  return concat(
    u64(section),
    u64(offset),
    u64(symbol),
    u64(kind),
    u64(addend),
  );
}

function buildObjectWith({
  kind = 4,
  code = codeBytes(16),
  ro = null,
  data = null,
  dataMemorySize = null,
  strNames = [],
  stringBytes = null,
  symbols = [],
  relocations = [],
  entry = 0n,
  stackBytes = 0n,
}) {
  const includeStr = stringBytes !== null || strNames.length > 0;
  const includeSym = symbols.length > 0;
  const includeRel = relocations.length > 0;
  const types = [1];
  if (ro !== null) types.push(2);
  if (data !== null) types.push(3);
  if (includeStr) types.push(4);
  if (includeSym) types.push(5);
  if (includeRel) types.push(6);
  const indexOf = (type) => types.indexOf(type);
  const table = includeStr ? makeStrTable(strNames) : { bytes: new Uint8Array(0), offsets: new Map() };
  const strBytes = stringBytes !== null ? stringBytes : table.bytes;
  const symParts = [];
  for (const symbol of symbols) {
    const nameOffset = symbol.nameOffset ?? table.offsets.get(symbol.name);
    if (nameOffset === undefined) throw new Error(`test symbol name missing: ${String(symbol.name)}`);
    let module = symbol.module ?? 0n;
    if (symbol.moduleName !== undefined) {
      const moduleOffset = table.offsets.get(symbol.moduleName);
      if (moduleOffset === undefined) throw new Error(`test module name missing: ${symbol.moduleName}`);
      module = moduleOffset + 1n;
    }
    const binding = symbol.binding ?? 0;
    const defaultSize = binding === 2 ? 0n : 16n;
    const section = symbol.section ?? BigInt(indexOf(1));
    symParts.push(makeSymEntry({
      nameOffset,
      section: BigInt(section),
      offset: symbol.offset ?? 0n,
      size: symbol.size ?? defaultSize,
      binding: BigInt(binding),
      module,
    }));
  }
  const relParts = [];
  for (const rel of relocations) {
    relParts.push(makeRelEntry({
      section: rel.section ?? 0n,
      offset: rel.offset ?? 0n,
      symbol: rel.symbol ?? 0n,
      kind: rel.kind ?? 1n,
      addend: rel.addend ?? 0n,
    }));
  }
  const sections = [{ type: 1, bytes: code }];
  if (ro !== null) sections.push({ type: 2, bytes: ro });
  if (data !== null) {
    sections.push({ type: 3, bytes: data, memorySize: dataMemorySize ?? BigInt(data.length) });
  }
  if (includeStr) sections.push({ type: 4, bytes: strBytes });
  if (includeSym) sections.push({ type: 5, bytes: concat(...symParts) });
  if (includeRel) sections.push({ type: 6, bytes: concat(...relParts) });
  return buildZbin({ kind, sections, entry, stackBytes });
}

function buildShared({
  exports = ["fn"],
  imports = [],
  includeSym = true,
  includeStr = true,
  includeCode = true,
  codeSize = null,
}) {
  const names = [];
  const addName = (name) => {
    if (!names.includes(name)) names.push(name);
  };
  for (const exported of exports) addName(exported);
  for (const imported of imports) {
    addName(imported.name);
    if (typeof imported.moduleName === "string") addName(imported.moduleName);
  }
  const table = makeStrTable(names);
  const length = codeSize ?? Math.max(16, exports.length * 16);
  const code = codeBytes(length);
  const sections = [];
  if (includeCode) sections.push({ type: 1, bytes: code });
  if (includeStr && names.length > 0) sections.push({ type: 4, bytes: table.bytes });
  if (includeSym) {
    const entries = [];
    exports.forEach((name, index) => {
      entries.push(makeSymEntry({
        nameOffset: table.offsets.get(name),
        section: 0n,
        offset: BigInt(index * 16),
        size: 16n,
        binding: 1n,
        module: 0n,
      }));
    });
    for (const imported of imports) {
      let module = imported.module ?? 0n;
      if (typeof imported.moduleName === "string") {
        module = table.offsets.get(imported.moduleName) + 1n;
      }
      entries.push(makeSymEntry({
        nameOffset: table.offsets.get(imported.name),
        section: 0n,
        offset: 0n,
        size: 0n,
        binding: 2n,
        module,
      }));
    }
    if (entries.length > 0) sections.push({ type: 5, bytes: concat(...entries) });
  }
  return buildZbin({ kind: 2, sections });
}

function buildExecutableWithRelocations({
  kind = 1,
  code = codeBytes(32),
  symbols = [],
  relocations = [],
  exports = [],
  imports = [],
  strNames = [],
}) {
  // Sections sorted: CODE(1), STR(4), SYM(5), REL(6); CODE is index 0.
  const allNames = [...strNames];
  for (const symbol of symbols) {
    if (symbol.name !== undefined && !allNames.includes(symbol.name)) allNames.push(symbol.name);
    if (typeof symbol.moduleName === "string" && !allNames.includes(symbol.moduleName)) allNames.push(symbol.moduleName);
  }
  for (const name of exports) if (!allNames.includes(name)) allNames.push(name);
  for (const imported of imports) {
    if (!allNames.includes(imported.name)) allNames.push(imported.name);
    if (typeof imported.moduleName === "string" && !allNames.includes(imported.moduleName)) allNames.push(imported.moduleName);
  }
  const table = makeStrTable(allNames);
  const symEntries = [];
  for (const symbol of symbols) {
    let module = symbol.module ?? 0n;
    if (symbol.moduleName !== undefined) {
      module = table.offsets.get(symbol.moduleName) + 1n;
    }
    symEntries.push(makeSymEntry({
      nameOffset: symbol.nameOffset ?? table.offsets.get(symbol.name),
      section: symbol.section ?? 0n,
      offset: symbol.offset ?? 0n,
      size: symbol.size ?? 16n,
      binding: symbol.binding ?? 0n,
      module,
    }));
  }
  for (const exported of exports) {
    symEntries.push(makeSymEntry({
      nameOffset: table.offsets.get(exported),
      section: 0n,
      offset: 0n,
      size: 16n,
      binding: 1n,
      module: 0n,
    }));
  }
  for (const imported of imports) {
    const module = typeof imported.moduleName === "string" ? table.offsets.get(imported.moduleName) + 1n : 0n;
    symEntries.push(makeSymEntry({
      nameOffset: table.offsets.get(imported.name),
      section: 0n,
      offset: 0n,
      size: 0n,
      binding: 2n,
      module,
    }));
  }
  const relEntries = [];
  for (const rel of relocations) {
    relEntries.push(makeRelEntry({
      section: rel.section ?? 0n,
      offset: rel.offset ?? 0n,
      symbol: rel.symbol ?? 0n,
      kind: rel.kind ?? 1n,
      addend: rel.addend ?? 0n,
    }));
  }
  const sections = [{ type: 1, bytes: code }];
  if (table.bytes.length > 0) sections.push({ type: 4, bytes: table.bytes });
  if (symEntries.length > 0) sections.push({ type: 5, bytes: concat(...symEntries) });
  if (relEntries.length > 0) sections.push({ type: 6, bytes: concat(...relEntries) });
  return buildZbin({ kind, sections, entry: 0n, stackBytes: 65536n });
}

function buildArchiveEntries(entries) {
  const parts = [];
  for (const entry of entries) {
    const nameBytes = entry.nameBytes ?? utf8(entry.name);
    parts.push(u64(BigInt(nameBytes.length)), nameBytes);
    if (entry.omitObjectLength === true) continue;
    const object = entry.object ?? new Uint8Array(0);
    if (entry.rawObjectLength !== undefined) {
      parts.push(u64(entry.rawObjectLength));
      if (entry.objectBytes !== undefined) parts.push(entry.objectBytes);
    } else {
      parts.push(u64(BigInt(object.length)), object);
    }
  }
  return concat(...parts);
}

function buildArchiveMembers(membersBytes) {
  return buildZbin({ kind: 5, sections: [{ type: 7, bytes: membersBytes }] });
}

function buildArchive(members) {
  return buildArchiveMembers(buildArchiveEntries(members));
}

function rejects(fn, code, label) {
  let error = null;
  try {
    fn();
  } catch (caught) {
    error = caught;
  }
  assert.ok(error !== null, `${label}: expected rejection`);
  assert.ok(error instanceof ZbinError, `${label}: expected ZbinError, got ${error?.constructor?.name}: ${error?.message}`);
  if (typeof code === "string") {
    assert.equal(error.code, code, `${label}: ${error.message}`);
  } else if (typeof code === "function") {
    assert.ok(code(error), `${label}: ${error.message}`);
  }
  return error;
}

function headerField(bytes, fieldOffset, value) {
  return mutate(bytes, (copy) => setU64(copy, fieldOffset, value));
}

function sectionField(bytes, sectionIndex, fieldOffset, value) {
  return mutate(bytes, (copy) => setU64(copy, 64 + sectionIndex * 48 + fieldOffset, value));
}

function snapshotSpace(state) {
  return {
    mappings: (state.mappings ?? []).map((range) => ({ ...range })),
    leases: (state.leases ?? []).map((range) => ({ ...range })),
  };
}

function deepFreeze(value) {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

function expectSpaceUnchanged(state, before, label) {
  assert.deepEqual(state, before, `${label}: existing space state must stay unchanged`);
  assert.deepEqual(snapshotSpace(state), before, `${label}: snapshot must stay unchanged`);
}

/* -------------------------------------------------------------------------- */
/* 1. Minimal executable 128 B vector + header/container rejections           */
/* -------------------------------------------------------------------------- */

assert.equal(ZbinDefaultPageBytes, 4096n);
const haltCode = codeBytes(16);
const minimalExec = buildZbin({
  kind: 1,
  entry: 0n,
  stackBytes: 65536n,
  sections: [{ type: 1, bytes: haltCode }],
});
assert.equal(minimalExec.length, 128, "minimal executable must be exactly 128 B");
assert.equal(Buffer.from(minimalExec.subarray(0, 64)).toString("hex"),
  "5a42494e010001008000000000000000000000000000000040000000000000000100000000000000000001000000000000000000000000000000000000000000");
assert.equal(Buffer.from(minimalExec.subarray(64, 112)).toString("hex"),
  "010000000000000070000000000000001000000000000000100000000000000010000000000000000500000000000000");
assert.deepEqual([...minimalExec.subarray(112)], [0x28, 0x00, ...new Array(14).fill(0)]);

const parsedMinimal = parseZbin(minimalExec);
assert.equal(parsedMinimal.kind, 1);
assert.equal(parsedMinimal.kindName, "executable");
assert.equal(parsedMinimal.header.fileBytes, 128n);
assert.equal(parsedMinimal.header.entry, 0n);
assert.equal(parsedMinimal.header.directory, 64n);
assert.equal(parsedMinimal.header.count, 1n);
assert.equal(parsedMinimal.header.stackBytes, 65536n);
assert.equal(parsedMinimal.sections.length, 1);
const parsedCode = parsedMinimal.sections[0];
assert.equal(parsedCode.type, 1);
assert.equal(parsedCode.name, "CODE");
assert.equal(parsedCode.offset, 112n);
assert.equal(parsedCode.fileSize, 16n);
assert.equal(parsedCode.memorySize, 16n);
assert.equal(parsedCode.alignment, 16n);
assert.equal(parsedCode.rights, 5n);
assert.equal(parsedCode.protection, "r-x");
assert.equal(parsedCode.readable, true);
assert.equal(parsedCode.writable, false);
assert.equal(parsedCode.executable, true);
assert.deepEqual([...parsedCode.bytes], [0x28, 0x00, ...new Array(14).fill(0)]);
assert.equal(parsedMinimal.entry, 0n);
assert.equal(parsedMinimal.entrySectionIndex, 0);
assert.equal(parsedMinimal.stackBytes, 65536n);
assert.equal(parsedMinimal.sectionFileBytes, 16n);
assert.equal(parsedMinimal.sectionMemoryBytes, 16n);
assert.equal(parsedMinimal.metadataBytes, 112n);
assert.equal(parsedMinimal.imageBytes, 16n + 65536n + 112n);
assert.equal(parsedMinimal.effectiveImageBytes, parsedMinimal.imageBytes);
assert.equal(parsedMinimal.object, null);
assert.equal(parsedMinimal.library, null);
assert.deepEqual(parsedMinimal.members, []);

/* Header field rejections. */
rejects(() => parseZbin(minimalExec.slice(0, 63)), "ZBIN_TRUNCATED_HEADER", "truncated header");
rejects(() => parseZbin(minimalExec.slice(0, 4)), "ZBIN_TRUNCATED_HEADER", "short 4 byte header");
rejects(() => parseZbin(mutate(minimalExec, (b) => { b[0] = 0x58; })), "ZBIN_MAGIC", "bad magic");
rejects(() => parseZbin(mutate(minimalExec, (b) => setU16(b, 4, 2))), "ZBIN_VERSION", "version 2");
rejects(() => parseZbin(mutate(minimalExec, (b) => setU16(b, 4, 0))), "ZBIN_VERSION", "version 0");
for (const badKind of [0, 6, 9, 0xffff]) {
  rejects(() => parseZbin(mutate(minimalExec, (b) => setU16(b, 6, badKind))), "ZBIN_KIND", `unknown kind ${badKind}`);
}
const truncatedByFileBytes = rejects(
  () => parseZbin(headerField(minimalExec, 8, 129n)),
  "ZBIN_TRUNCATED",
  "fileBytes larger than actual",
);
assert.equal(truncatedByFileBytes.offset, 8n);
assert.equal(truncatedByFileBytes.value, 129n);
const trailingByFileBytes = rejects(
  () => parseZbin(headerField(minimalExec, 8, 127n)),
  "ZBIN_TRAILING_BYTES",
  "fileBytes smaller than actual",
);
assert.equal(trailingByFileBytes.value, 127n);
const truncatedCode = rejects(() => parseZbin(minimalExec.slice(0, 127)), "ZBIN_TRUNCATED", "truncated code");
assert.equal(truncatedCode.value, 128n);
const appendedTail = rejects(() => parseZbin(concat(minimalExec, [0])), "ZBIN_TRAILING_BYTES", "appended tail byte");
assert.equal(appendedTail.value, 128n);
const appendedTailAdjusted = rejects(
  () => parseZbin(headerField(concat(minimalExec, [0]), 8, 129n)),
  "ZBIN_TRAILING_BYTES",
  "appended tail with adjusted fileBytes",
);
assert.equal(appendedTailAdjusted.offset, 128n);
assert.equal(appendedTailAdjusted.value, 128n);
rejects(() => parseZbin(headerField(minimalExec, 24, 63n)), "ZBIN_DIRECTORY", "directory != 64");
rejects(() => parseZbin(headerField(minimalExec, 32, 0n)), "ZBIN_COUNT", "count 0");
rejects(() => parseZbin(headerField(minimalExec, 48, 1n)), "ZBIN_FLAGS", "flags nonzero");
rejects(() => parseZbin(headerField(minimalExec, 56, 1n)), "ZBIN_RESERVED", "reserved nonzero");

/* Conformance §2.5 mutations: kind changed to archive, entry, rights, reserved, truncation, tail. */
rejects(() => parseZbin(mutate(minimalExec, (b) => setU16(b, 6, 5))), "ZBIN_SECTION_REQUIRED", "minimal exec kind changed to archive");
rejects(() => parseZbin(headerField(minimalExec, 16, 8n)), "ZBIN_ENTRY", "entry not 16 aligned");
rejects(() => parseZbin(headerField(minimalExec, 16, 16n)), "ZBIN_ENTRY", "entry outside CODE");
rejects(() => parseZbin(headerField(minimalExec, 16, 0x20000000000001n)), "ZBIN_ENTRY", "entry huge bigint");
rejects(() => parseZbin(sectionField(minimalExec, 0, 40, 7n)), "ZBIN_SECTION_RIGHTS", "CODE rights W+X");
rejects(() => parseZbin(sectionField(minimalExec, 0, 40, 1n)), "ZBIN_SECTION_RIGHTS", "CODE rights read-only");
rejects(() => parseZbin(headerField(minimalExec, 56, 1n)), "ZBIN_RESERVED", "reserved again");
rejects(() => parseZbin(sectionField(minimalExec, 0, 16, 0n)), "ZBIN_SECTION_SIZE", "CODE empty");
rejects(() => parseZbin(sectionField(minimalExec, 0, 16, 15n)), "ZBIN_SECTION_SIZE", "CODE size not multiple 16");
rejects(() => parseZbin(sectionField(minimalExec, 0, 32, 8n)), "ZBIN_SECTION_ALIGNMENT", "CODE alignment 8");
rejects(() => parseZbin(sectionField(minimalExec, 0, 32, 0n)), "ZBIN_SECTION_ALIGNMENT", "alignment zero");
rejects(() => parseZbin(sectionField(minimalExec, 0, 32, 3n)), "ZBIN_SECTION_ALIGNMENT", "alignment not power of two");
rejects(() => parseZbin(sectionField(minimalExec, 0, 24, 8n)), "ZBIN_SECTION_MEMORY", "memorySize < fileSize");

/* -------------------------------------------------------------------------- */
/* 2. Five kinds positive cases                                               */
/* -------------------------------------------------------------------------- */

/* Driver kind 3 shares executable entry/stack/relocation rules. */
const minimalDriver = buildZbin({
  kind: 3,
  entry: 0n,
  stackBytes: 65536n,
  sections: [{ type: 1, bytes: haltCode }],
});
const parsedDriver = parseZbin(minimalDriver);
assert.equal(parsedDriver.kind, 3);
assert.equal(parsedDriver.kindName, "driver");
assert.equal(parsedDriver.entrySectionIndex, 0);
assert.equal(parsedDriver.imageBytes, parsedMinimal.imageBytes);

/* Shared library kind 2: export table + import/dependency info. */
const libA = buildShared({
  exports: ["aFn"],
  imports: [{ name: "bFn", moduleName: "mod.b" }],
});
const parsedA = parseZbin(libA);
assert.equal(parsedA.kind, 2);
assert.equal(parsedA.kindName, "shared");
assert.equal(parsedA.library !== null, true);
assert.deepEqual(parsedA.library.exports.map((symbol) => symbol.name), ["aFn"]);
assert.deepEqual(parsedA.library.imports.map((symbol) => symbol.name), ["bFn"]);
assert.deepEqual(parsedA.library.dependencies, ["mod.b"]);
assert.deepEqual(parsedA.dependencies, ["mod.b"]);
assert.equal(parsedA.entry, 0n);
assert.equal(parsedA.stackBytes, 0n);
assert.ok(parsedA.sections.every((section) => section.protection !== "rw-"));
const codeA = parsedA.sections.find((section) => section.type === 1);
assert.equal(codeA.protection, "r-x");
assert.equal(codeA.writable, false);
assert.equal(codeA.executable, true);

/* Object kind 4: STR/SYM/REL, DATA zero-fill, static unresolved item. */
const objectData = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);
const objectRelocations = [
  { section: 0n, offset: 8n, symbol: 1n, kind: 1n, addend: 0n },
  { section: 0n, offset: 24n, symbol: 1n, kind: 2n, addend: -16n },
  { section: 1n, offset: 0n, symbol: 0n, kind: 1n, addend: 0n },
];
const objectPositive = buildObjectWith({
  code: codeBytes(32),
  data: objectData,
  dataMemorySize: 16n,
  strNames: ["local.code", "export.code", "data.sym", "ext.fn", "mod.dep", "static.fn"],
  symbols: [
    { name: "local.code", section: 0n, offset: 0n, size: 16n, binding: 0 },
    { name: "export.code", section: 0n, offset: 16n, size: 16n, binding: 1 },
    { name: "data.sym", section: 1n, offset: 0n, size: 8n, binding: 0 },
    { name: "ext.fn", section: 0n, offset: 0n, size: 0n, binding: 2, moduleName: "mod.dep" },
    { name: "static.fn", section: 0n, offset: 0n, size: 0n, binding: 2, module: 0n },
  ],
  relocations: objectRelocations,
});
const parsedObject = parseZbin(objectPositive);
assert.equal(parsedObject.kind, 4);
assert.equal(parsedObject.kindName, "object");
assert.equal(parsedObject.object !== null, true);
assert.deepEqual(parsedObject.strings.map((entry) => entry.text), [
  "local.code", "export.code", "data.sym", "ext.fn", "mod.dep", "static.fn",
]);
assert.equal(parsedObject.symbols.length, 5);
assert.equal(parsedObject.symbols[0].binding, 0);
assert.equal(parsedObject.symbols[1].binding, 1);
assert.equal(parsedObject.symbols[1].sectionIndex, 0);
assert.equal(parsedObject.symbols[1].sectionType, 1);
assert.equal(parsedObject.symbols[3].binding, 2);
assert.equal(parsedObject.symbols[3].moduleName, "mod.dep");
assert.equal(parsedObject.symbols[3].unresolved, false);
assert.equal(parsedObject.symbols[4].moduleName, null);
assert.equal(parsedObject.symbols[4].unresolved, true);
assert.deepEqual(parsedObject.exports.map((symbol) => symbol.name), ["export.code"]);
assert.deepEqual(parsedObject.imports.map((symbol) => symbol.name), ["ext.fn", "static.fn"]);
assert.deepEqual(parsedObject.object.unresolved.map((symbol) => symbol.name), ["static.fn"]);
assert.deepEqual(parsedObject.dependencies, ["mod.dep"]);
assert.equal(parsedObject.relocations.length, 3);
assert.equal(parsedObject.relocations[0].kind, 1);
assert.equal(parsedObject.relocations[1].kind, 2);
assert.equal(parsedObject.relocations[1].addend, -16n);
assert.equal(parsedObject.relocations[2].sectionIndex, 1);
assert.equal(parsedObject.relocations[2].sectionType, 3);
const parsedData = parsedObject.sections.find((section) => section.type === 3);
assert.equal(parsedData.fileSize, 8n);
assert.equal(parsedData.memorySize, 16n);
assert.equal(parsedData.rights, 3n);
assert.equal(parsedData.protection, "rw-");
assert.equal(parsedData.readable, true);
assert.equal(parsedData.writable, true);
assert.equal(parsedData.executable, false);
const parsedStr = parsedObject.sections.find((section) => section.type === 4);
assert.equal(parsedStr.rights, 1n);
assert.equal(parsedStr.protection, "r--");
assert.equal(parsedStr.writable, false);
assert.equal(parsedStr.executable, false);

/* Archive kind 5: members are complete kind 4 objects, no nesting/tail. */
const minimalObject = buildObjectWith({ code: codeBytes(16) });
assert.equal(parseZbin(minimalObject).kind, 4);
const archiveWithSlash = buildArchive([
  { name: "first.zlo", object: minimalObject },
  { name: "bad/member.zlo", object: minimalObject },
]);
const archiveValid = buildArchive([
  { name: "first.zlo", object: minimalObject },
  { name: "second-对象.zlo", object: objectPositive },
]);
const parsedArchive = parseZbin(archiveValid);
assert.equal(parsedArchive.kind, 5);
assert.equal(parsedArchive.kindName, "archive");
assert.equal(parsedArchive.members.length, 2);
assert.equal(parsedArchive.members[0].name, "first.zlo");
assert.equal(parsedArchive.members[1].name, "second-对象.zlo");
assert.equal(parsedArchive.members[0].object.kind, 4);
assert.equal(parsedArchive.members[1].object.kind, 4);
assert.equal(parsedArchive.objects.length, 2);
assert.equal(parsedArchive.objects[1].kind, 4);
assert.equal(parsedArchive.sections.length, 1);
assert.equal(parsedArchive.sections[0].type, 7);
assert.equal(parsedArchive.sections[0].rights, 1n);
assert.equal(parsedArchive.sections[0].protection, "r--");
rejects(() => parseZbin(archiveWithSlash), "ZBIN_ARCHIVE_NAME", "archive member slash rejected");

/* -------------------------------------------------------------------------- */
/* 3. Section directory and layout rejections                                 */
/* -------------------------------------------------------------------------- */

const twoSectionExec = buildZbin({
  kind: 1,
  entry: 0n,
  stackBytes: 65536n,
  sections: [
    { type: 1, bytes: haltCode },
    { type: 2, bytes: Uint8Array.from([0, 0, 0, 0, 0, 0, 0, 0]) },
  ],
});
assert.equal(parseZbin(twoSectionExec).sections.length, 2);

rejects(() => parseZbin(sectionField(twoSectionExec, 0, 0, 8n)), "ZBIN_SECTION_TYPE", "unknown section type 8");
rejects(() => parseZbin(sectionField(twoSectionExec, 0, 0, 0n)), "ZBIN_SECTION_TYPE", "unknown section type 0");
rejects(() => parseZbin(sectionField(twoSectionExec, 1, 0, 1n)), "ZBIN_SECTION_ORDER", "duplicate section type");
rejects(() => parseZbin(mutate(twoSectionExec, (b) => {
  setU64(b, 64, 2n);
  setU64(b, 64 + 40, 1n);
  setU64(b, 64 + 48, 1n);
})), "ZBIN_SECTION_ORDER", "section types out of order");
rejects(() => parseZbin(sectionField(twoSectionExec, 0, 8, 64n)), "ZBIN_SECTION_OFFSET", "first section before directory end");
rejects(() => parseZbin(sectionField(twoSectionExec, 1, 8, 120n)), "ZBIN_SECTION_OFFSET", "overlapping sections");
rejects(() => parseZbin(sectionField(twoSectionExec, 0, 8, 168n)), "ZBIN_SECTION_ALIGNMENT", "offset not aligned");
rejects(() => parseZbin(sectionField(twoSectionExec, 0, 16, 0n)), "ZBIN_SECTION_SIZE", "empty section");
rejects(() => parseZbin(sectionField(twoSectionExec, 0, 24, 8n)), "ZBIN_SECTION_MEMORY", "memorySize below fileSize");
rejects(() => parseZbin(sectionField(twoSectionExec, 0, 24, 32n)), "ZBIN_SECTION_MEMORY", "non-DATA CODE zero-fill extension");
rejects(() => parseZbin(sectionField(twoSectionExec, 1, 24, 9n)), "ZBIN_SECTION_MEMORY", "RO zero-fill extension");
rejects(() => parseZbin(sectionField(twoSectionExec, 1, 40, 5n)), "ZBIN_SECTION_RIGHTS", "RO rights executable");
rejects(() => parseZbin(sectionField(twoSectionExec, 1, 40, 3n)), "ZBIN_SECTION_RIGHTS", "RO rights writable");
rejects(() => parseZbin(sectionField(twoSectionExec, 1, 32, 3n)), "ZBIN_SECTION_ALIGNMENT", "alignment non power two");
rejects(() => parseZbin(sectionField(twoSectionExec, 1, 32, 0n)), "ZBIN_SECTION_ALIGNMENT", "alignment zero");
rejects(() => parseZbin(sectionField(twoSectionExec, 1, 0, 7n)), "ZBIN_SECTION_REQUIRED", "MEMBERS on executable");

const gappedExec = buildZbin({
  kind: 1,
  entry: 0n,
  stackBytes: 65536n,
  sections: [
    { type: 1, bytes: haltCode },
    { type: 2, bytes: Uint8Array.from([0, 0, 0, 0, 0, 0, 0, 0]), alignment: 32n },
  ],
});
const parsedGap = parseZbin(gappedExec);
assert.equal(parsedGap.sections[1].offset % 32n, 0n);
const gapByteOffset = Number(parsedGap.sections[0].offset + parsedGap.sections[0].fileSize);
assert.equal(gappedExec[gapByteOffset], 0);
rejects(
  () => parseZbin(mutate(gappedExec, (b) => { b[gapByteOffset] = 1; })),
  "ZBIN_SECTION_GAP",
  "non-zero gap byte",
);
rejects(
  () => parseZbin(headerField(concat(gappedExec, [0]), 8, BigInt(gappedExec.length + 1))),
  "ZBIN_TRAILING_BYTES",
  "last section does not end at fileBytes",
);
rejects(
  () => parseZbin(headerField(twoSectionExec, 8, 0x20000000000001n)),
  "ZBIN_TRUNCATED",
  "fileBytes huge bigint",
);
rejects(() => parseZbin(headerField(twoSectionExec, 8, U64_MAX)), "ZBIN_TRUNCATED", "fileBytes U64_MAX");
rejects(
  () => parseZbin(sectionField(twoSectionExec, 0, 8, U64_MAX - 15n)),
  "ZBIN_SECTION_OFFSET",
  "section offset near u64 max wraps",
);
const bigOffsetError = rejects(
  () => parseZbin(sectionField(twoSectionExec, 0, 8, 0x2000000000000010n)),
  "ZBIN_SECTION_OFFSET",
  "offset above safe integer",
);
assert.equal(bigOffsetError.value, 0x2000000000000010n);
const wrapOffsetError = rejects(
  () => parseZbin(sectionField(twoSectionExec, 1, 8, U64_MAX - 7n)),
  "ZBIN_SECTION_OFFSET",
  "section end overflows past u64 without wrap",
);
assert.equal(wrapOffsetError.value, U64_MAX - 7n);
rejects(() => parseZbin(buildZbin({ kind: 1, entry: 0n, stackBytes: 65536n, sections: [{ type: 2, bytes: Uint8Array.from([0]) }] })), "ZBIN_SECTION_REQUIRED", "missing CODE");

/* -------------------------------------------------------------------------- */
/* 4. Entry/stack, STR, SYM and REL rules                                     */
/* -------------------------------------------------------------------------- */

rejects(() => parseZbin(headerField(minimalExec, 40, 0n)), "ZBIN_STACK", "executable stack zero");
rejects(() => parseZbin(headerField(minimalExec, 40, 15n)), "ZBIN_STACK", "executable stack not multiple 16");
rejects(() => parseZbin(headerField(minimalExec, 40, 17n)), "ZBIN_STACK", "executable stack 17");
rejects(() => parseZbin(headerField(minimalDriver, 40, 0n)), "ZBIN_STACK", "driver stack zero");
rejects(() => parseZbin(headerField(minimalDriver, 40, 24n)), "ZBIN_STACK", "driver stack misaligned");
const sharedEntry = rejects(() => parseZbin(headerField(libA, 16, 16n)), "ZBIN_ENTRY", "shared entry nonzero");
assert.equal(sharedEntry.value, 16n);
rejects(() => parseZbin(headerField(libA, 40, 16n)), "ZBIN_STACK", "shared stack nonzero");
rejects(() => parseZbin(headerField(objectPositive, 16, 16n)), "ZBIN_ENTRY", "object entry nonzero");
rejects(() => parseZbin(headerField(objectPositive, 40, 16n)), "ZBIN_STACK", "object stack nonzero");
rejects(() => parseZbin(headerField(archiveValid, 16, 16n)), "ZBIN_ENTRY", "archive entry nonzero");
rejects(() => parseZbin(headerField(archiveValid, 40, 16n)), "ZBIN_STACK", "archive stack nonzero");

/* STR strict UTF-8/no NUL/length rules (STR alone is legal for non-archive). */
function codePlusStr(stringBytes) {
  return buildZbin({
    kind: 4,
    sections: [
      { type: 1, bytes: codeBytes(16) },
      { type: 4, bytes: stringBytes },
    ],
  });
}
rejects(() => parseZbin(codePlusStr(u64(0n))), "ZBIN_STR_EMPTY", "STR empty name");
rejects(() => parseZbin(codePlusStr(Uint8Array.from([0, 0, 0, 0]))), "ZBIN_STR_TRUNCATED", "STR truncated length");
rejects(() => parseZbin(codePlusStr(concat(u64(5n), utf8("ab")))), "ZBIN_STR_TRUNCATED", "STR length beyond section");
rejects(() => parseZbin(codePlusStr(concat(u64(1n), Uint8Array.from([0x00])))), "ZBIN_UTF8", "STR NUL byte");
rejects(() => parseZbin(codePlusStr(concat(u64(2n), Uint8Array.from([0xc0, 0xaf])))), "ZBIN_UTF8", "STR overlong UTF-8");
rejects(() => parseZbin(codePlusStr(concat(u64(3n), Uint8Array.from([0xed, 0xa0, 0x80])))), "ZBIN_UTF8", "STR surrogate UTF-8");
rejects(() => parseZbin(codePlusStr(concat(u64(4n), Uint8Array.from([0xf4, 0x90, 0x80, 0x80])))), "ZBIN_UTF8", "STR >U+10FFFF");
rejects(() => parseZbin(codePlusStr(concat(u64(1n), Uint8Array.from([0x80])))), "ZBIN_UTF8", "STR lone continuation");
rejects(() => parseZbin(codePlusStr(concat(u64(1n), Uint8Array.from([0xc2])))), "ZBIN_UTF8", "STR truncated UTF-8");
const validUtf8Str = parseZbin(codePlusStr(concat(u64(4n), utf8("😀"), u64(3n), utf8("测"))));
assert.deepEqual(validUtf8Str.strings.map((entry) => entry.text), ["😀", "测"]);
assert.deepEqual(validUtf8Str.strings.map((entry) => entry.offset), [0n, 12n]);

/* SYM structure, name pointers, ranges, alignments, exports and imports. */
rejects(() => parseZbin(buildZbin({
  kind: 4,
  sections: [
    { type: 1, bytes: codeBytes(16) },
    { type: 5, bytes: new Uint8Array(48) },
  ],
})), "ZBIN_SYM_WITHOUT_STR", "SYM without STR");
// Build SYM size not multiple 48 directly.
rejects(() => parseZbin(buildZbin({
  kind: 4,
  sections: [
    { type: 1, bytes: codeBytes(16) },
    { type: 4, bytes: makeStrTable(["x"]).bytes },
    { type: 5, bytes: new Uint8Array(47) },
  ],
})), "ZBIN_SYM_SIZE", "SYM size not multiple 48");
rejects(() => parseZbin(buildObjectWith({
  strNames: ["x"],
  symbols: [{ nameOffset: 1n, section: 0n, offset: 0n, size: 16n, binding: 0, module: 0n }],
})), "ZBIN_SYM_NAME", "symbol name offset not STR entry start");
rejects(() => parseZbin(buildObjectWith({
  strNames: ["x"],
  symbols: [{ nameOffset: 99n, section: 0n, offset: 0n, size: 16n, binding: 0, module: 0n }],
})), "ZBIN_SYM_NAME", "symbol name offset out of range");
rejects(() => parseZbin(buildObjectWith({
  strNames: ["x"],
  symbols: [{ name: "x", section: 0n, offset: 0n, size: 16n, binding: 3, module: 0n }],
})), "ZBIN_SYM_BINDING", "symbol binding 3");
rejects(() => parseZbin(buildObjectWith({
  strNames: ["x"],
  symbols: [{ name: "x", section: 0n, offset: 0n, size: 16n, binding: 1, module: 1n }],
})), "ZBIN_SYM_MODULE", "definition module nonzero");
rejects(() => parseZbin(buildObjectWith({
  strNames: ["x"],
  symbols: [{ name: "x", section: 9n, offset: 0n, size: 16n, binding: 0 }],
})), "ZBIN_SYM_SECTION", "definition section index out of range");
rejects(() => parseZbin(buildObjectWith({
  strNames: ["x"],
  symbols: [{ name: "x", section: 2n, offset: 0n, size: 1n, binding: 0 }],
})), "ZBIN_SYM_SECTION", "definition in STR section");
rejects(() => parseZbin(buildObjectWith({
  strNames: ["x"],
  symbols: [{ name: "x", section: 0n, offset: 0n, size: 0n, binding: 0 }],
})), "ZBIN_SYM_RANGE", "definition size zero");
rejects(() => parseZbin(buildObjectWith({
  strNames: ["x"],
  symbols: [{ name: "x", section: 0n, offset: 16n, size: 16n, binding: 0 }],
})), "ZBIN_SYM_RANGE", "definition range exceeds CODE");
rejects(() => parseZbin(buildObjectWith({
  code: codeBytes(32),
  strNames: ["x"],
  symbols: [{ name: "x", section: 0n, offset: 8n, size: 16n, binding: 0 }],
})), "ZBIN_SYM_ALIGN", "CODE symbol offset not 16 aligned");
rejects(() => parseZbin(buildObjectWith({
  strNames: ["x"],
  symbols: [{ name: "x", section: 0n, offset: 0n, size: 8n, binding: 0 }],
})), "ZBIN_SYM_ALIGN", "CODE symbol size not multiple 16");
rejects(() => parseZbin(buildObjectWith({
  strNames: ["dup"],
  symbols: [
    { name: "dup", section: 0n, offset: 0n, size: 16n, binding: 1 },
    { name: "dup", section: 0n, offset: 0n, size: 16n, binding: 1 },
  ],
})), "ZBIN_SYM_DUPLICATE_EXPORT", "duplicate export");
// Import fields must be zero.
for (const badImport of [
  { section: 1n, offset: 0n, size: 0n },
  { section: 0n, offset: 1n, size: 0n },
  { section: 0n, offset: 0n, size: 1n },
]) {
  rejects(() => parseZbin(buildObjectWith({
    strNames: ["fn", "mod.dep"],
    symbols: [{ name: "fn", binding: 2, moduleName: "mod.dep", ...badImport }],
  })), "ZBIN_SYM_IMPORT", `import nonsensical fields ${badImport.section.toString()}/${badImport.offset.toString()}/${badImport.size.toString()}`);
}
rejects(() => parseZbin(buildObjectWith({
  strNames: ["fn", "bad-module"],
  symbols: [{ name: "fn", binding: 2, moduleName: "bad-module" }],
})), "ZBIN_MODULE_NAME", "module name bad hyphen");
rejects(() => parseZbin(buildObjectWith({
  strNames: ["fn", ".x"],
  symbols: [{ name: "fn", binding: 2, moduleName: ".x" }],
})), "ZBIN_MODULE_NAME", "module name leading dot");
rejects(() => parseZbin(buildObjectWith({
  strNames: ["fn", "a..b"],
  symbols: [{ name: "fn", binding: 2, moduleName: "a..b" }],
})), "ZBIN_MODULE_NAME", "module name empty segment");
rejects(() => parseZbin(buildObjectWith({
  strNames: ["fn", "mod.dep"],
  symbols: [{ name: "fn", binding: 2, module: 2n }],
})), "ZBIN_SYM_MODULE", "module value not STR entry start");
rejects(() => parseZbin(buildObjectWith({
  kind: 1,
  strNames: ["fn"],
  symbols: [{ name: "fn", binding: 2, module: 0n }],
  relocations: [],
  stackBytes: 65536n,
})), "ZBIN_SYM_UNRESOLVED", "executable unresolved strong symbol");
rejects(() => parseZbin(buildShared({
  exports: ["fn"],
  imports: [{ name: "dep", module: 0n }],
})), "ZBIN_SYM_UNRESOLVED", "shared unresolved strong symbol");

/* REL structure, target kinds, I-field alignment, ordering/overlap and ranges. */
rejects(() => parseZbin(buildZbin({
  kind: 4,
  sections: [
    { type: 1, bytes: codeBytes(16) },
    { type: 6, bytes: new Uint8Array(40) },
  ],
})), "ZBIN_REL_WITHOUT_SYM", "REL without SYM");
// REL size not multiple 40.
rejects(() => parseZbin(buildZbin({
  kind: 4,
  sections: [
    { type: 1, bytes: codeBytes(16) },
    { type: 4, bytes: makeStrTable(["s"]).bytes },
    { type: 5, bytes: makeSymEntry({ nameOffset: 0n, section: 0n, offset: 0n, size: 16n, binding: 1n }) },
    { type: 6, bytes: new Uint8Array(39) },
  ],
})), "ZBIN_REL_SIZE", "REL size not multiple 40");

const parsedObjectStrOffset = Number(parsedObject.sections.find((section) => section.type === 4).offset);
const parsedObjectSymOffset = Number(parsedObject.sections.find((section) => section.type === 5).offset);
const parsedObjectRelOffset = Number(parsedObject.sections.find((section) => section.type === 6).offset);
rejects(() => parseZbin(mutate(objectPositive, (b) => setU64(b, parsedObjectRelOffset + 24, 0n))), "ZBIN_REL_KIND", "REL kind 0");
rejects(() => parseZbin(mutate(objectPositive, (b) => setU64(b, parsedObjectRelOffset + 24, 3n))), "ZBIN_REL_KIND", "REL kind 3");
rejects(() => parseZbin(mutate(objectPositive, (b) => setU64(b, parsedObjectRelOffset, 2n))), "ZBIN_REL_SECTION", "REL target STR");
rejects(() => parseZbin(mutate(objectPositive, (b) => setU64(b, parsedObjectRelOffset, 3n))), "ZBIN_REL_SECTION", "REL target SYM");
rejects(() => parseZbin(mutate(objectPositive, (b) => setU64(b, parsedObjectRelOffset, 4n))), "ZBIN_REL_SECTION", "REL target REL");
rejects(() => parseZbin(mutate(objectPositive, (b) => setU64(b, parsedObjectRelOffset + 16, 99n))), "ZBIN_REL_SYMBOL", "REL symbol index out of range");
rejects(() => parseZbin(mutate(objectPositive, (b) => setU64(b, parsedObjectRelOffset + 8, 0n))), "ZBIN_REL_ALIGN", "CODE relocation not I field");
rejects(() => parseZbin(mutate(objectPositive, (b) => setU64(b, parsedObjectRelOffset + 8, 16n))), "ZBIN_REL_ALIGN", "CODE relocation offset 16 not I field");
rejects(() => parseZbin(mutate(objectPositive, (b) => setU64(b, parsedObjectRelOffset + 80 + 8, 1n))), "ZBIN_REL_ALIGN", "DATA relocation unaligned");
rejects(() => parseZbin(mutate(objectPositive, (b) => setU64(b, parsedObjectRelOffset + 80 + 8, 16n))), "ZBIN_REL_RANGE", "DATA zero-fill patch out of extent");
rejects(() => parseZbin(mutate(objectPositive, (b) => setU64(b, parsedObjectRelOffset + 8, 40n))), "ZBIN_REL_RANGE", "CODE relocation out of range");
const relOrderObject = buildObjectWith({
  strNames: ["s"],
  symbols: [{ name: "s", section: 1n, offset: 0n, size: 8n, binding: 0 }],
  data: objectData,
  dataMemorySize: 16n,
  relocations: [
    { section: 1n, offset: 8n, symbol: 0n, kind: 1n, addend: 0n },
    { section: 1n, offset: 0n, symbol: 0n, kind: 1n, addend: 0n },
  ],
});
rejects(() => parseZbin(relOrderObject), "ZBIN_REL_ORDER", "REL out of order within DATA");
const relOverlapObject = buildObjectWith({
  strNames: ["s"],
  symbols: [{ name: "s", section: 1n, offset: 0n, size: 8n, binding: 0 }],
  data: objectData,
  dataMemorySize: 16n,
  relocations: [
    { section: 1n, offset: 0n, symbol: 0n, kind: 1n, addend: 0n },
    { section: 1n, offset: 0n, symbol: 0n, kind: 1n, addend: -8n },
  ],
});
rejects(() => parseZbin(relOverlapObject), "ZBIN_REL_OVERLAP", "REL overlapping patches");
const dataZeroFillRel = buildObjectWith({
  strNames: ["s"],
  symbols: [{ name: "s", section: 1n, offset: 0n, size: 8n, binding: 0 }],
  data: objectData,
  dataMemorySize: 16n,
  relocations: [
    { section: 1n, offset: 0n, symbol: 0n, kind: 1n, addend: 0n },
    { section: 1n, offset: 8n, symbol: 0n, kind: 2n, addend: -16n },
  ],
});
assert.equal(parseZbin(dataZeroFillRel).relocations.length, 2);
const zeroOffsetCodeRel = buildObjectWith({
  strNames: ["s"],
  symbols: [{ name: "s", section: 0n, offset: 0n, size: 16n, binding: 1 }],
  relocations: [{ section: 0n, offset: 8n, symbol: 0n, kind: 1n, addend: I64_MIN }],
});
const parsedMinAddend = parseZbin(zeroOffsetCodeRel);
assert.equal(parsedMinAddend.relocations[0].addend, I64_MIN);

/* -------------------------------------------------------------------------- */
/* 5. Archive negative cases                                                  */
/* -------------------------------------------------------------------------- */

rejects(() => parseZbin(buildArchiveMembers(buildArchiveEntries([
  { name: "a/b", object: minimalObject },
]))), "ZBIN_ARCHIVE_NAME", "archive member slash");
rejects(() => parseZbin(buildArchiveMembers(buildArchiveEntries([
  { nameBytes: Uint8Array.from([0x61, 0x00]), object: minimalObject },
]))), "ZBIN_UTF8", "archive member NUL name");
rejects(() => parseZbin(buildArchiveMembers(concat(u64(0n)))), "ZBIN_ARCHIVE_NAME", "archive empty member name");
rejects(() => parseZbin(buildArchiveMembers(buildArchiveEntries([
  { nameBytes: Uint8Array.from([0xc0, 0xaf]), object: minimalObject },
]))), "ZBIN_UTF8", "archive member invalid UTF-8 name");
rejects(() => parseZbin(buildArchiveMembers(Uint8Array.from([0, 0, 0, 0]))), "ZBIN_ARCHIVE_TRUNCATED", "archive truncated name length");
rejects(() => parseZbin(buildArchiveMembers(concat(u64(5n), utf8("ab")))), "ZBIN_ARCHIVE_TRUNCATED", "archive truncated name bytes");
rejects(() => parseZbin(buildArchiveMembers(concat(u64(1n), utf8("a")))), "ZBIN_ARCHIVE_TRUNCATED", "archive missing object length");
rejects(() => parseZbin(buildArchiveMembers(buildArchiveEntries([
  { nameBytes: utf8("a"), omitObjectLength: true },
]))), "ZBIN_ARCHIVE_TRUNCATED", "archive missing object length entry");
rejects(() => parseZbin(buildArchiveMembers(buildArchiveEntries([
  { nameBytes: utf8("a"), rawObjectLength: 0n },
]))), "ZBIN_ARCHIVE_MEMBER", "archive zero object length");
rejects(() => parseZbin(buildArchiveMembers(concat(u64(1n), utf8("a"), u64(20n), new Uint8Array(10)))), "ZBIN_ARCHIVE_TRUNCATED", "archive truncated object");
rejects(() => parseZbin(buildArchive([
  { name: "a.zlo", object: minimalObject },
  { name: "a.zlo", object: minimalObject },
])), "ZBIN_ARCHIVE_DUPLICATE", "archive duplicate name");
rejects(() => parseZbin(buildArchive([
  { name: "exec.zlo", object: minimalExec },
])), "ZBIN_ARCHIVE_MEMBER", "archive member not kind 4");
const nestedArchive = buildArchive([{ name: "inner.zlo", object: minimalObject }]);
rejects(() => parseZbin(buildArchive([
  { name: "nested.zla", object: nestedArchive },
])), "ZBIN_ARCHIVE_MEMBER", "archive nested archive");
rejects(() => parseZbin(buildArchive([
  { name: "tail.zlo", object: concat(minimalObject, [0]) },
])), "ZBIN_TRAILING_BYTES", "archive member trailing garbage");
rejects(() => parseZbin(buildArchiveMembers(concat(
  buildArchiveEntries([{ name: "ok.zlo", object: minimalObject }]),
  [0],
))), "ZBIN_ARCHIVE_TRUNCATED", "archive outer trailing garbage");
rejects(() => parseZbin(buildZbin({
  kind: 5,
  sections: [{ type: 1, bytes: codeBytes(16) }],
})), "ZBIN_SECTION_REQUIRED", "archive with CODE only");
rejects(() => parseZbin(buildZbin({
  kind: 5,
  sections: [
    { type: 1, bytes: codeBytes(16) },
    { type: 7, bytes: buildArchiveEntries([{ name: "ok.zlo", object: minimalObject }]) },
  ],
})), "ZBIN_SECTION_REQUIRED", "archive with extra CODE section");
rejects(() => parseZbin(sectionField(archiveValid, 0, 40, 3n)), "ZBIN_SECTION_RIGHTS", "MEMBERS rights writable");

/* -------------------------------------------------------------------------- */
/* 6. Dynamic library / dependency graph negatives and plan positives         */
/* -------------------------------------------------------------------------- */

rejects(() => parseZbin(buildShared({ exports: [], includeSym: false, includeStr: false })), "ZBIN_SHARED_EXPORTS", "shared missing export table");
rejects(() => parseZbin(buildShared({ exports: [], imports: [] })), "ZBIN_SHARED_EXPORTS", "shared empty symbol table");
rejects(() => parseZbin(buildObjectWith({
  kind: 2,
  strNames: ["local"],
  symbols: [{ name: "local", section: 0n, offset: 0n, size: 16n, binding: 0 }],
})), "ZBIN_SHARED_EXPORTS", "shared only local symbol");
rejects(() => parseZbin(buildShared({ exports: ["fn"], imports: [{ name: "dep", moduleName: "bad-module" }] })), "ZBIN_MODULE_NAME", "shared bad module name");
rejects(() => parseZbin(buildShared({ exports: ["fn"], imports: [{ name: "dep", moduleName: "a..b" }] })), "ZBIN_MODULE_NAME", "shared bad dotted module name");
rejects(() => parseZbin(buildShared({ exports: ["fn"], imports: [{ name: "dep", module: 0n }] })), "ZBIN_SYM_UNRESOLVED", "shared unresolved import module 0");

const libB = buildShared({ exports: ["bFn"] });
const libWrongExport = buildShared({ exports: ["otherFn"] });
const libProviderWithMissingDep = buildShared({
  exports: ["bFn"],
  imports: [{ name: "missingFn", moduleName: "mod.c" }],
});
const execImport = buildExecutableWithRelocations({
  code: codeBytes(32),
  imports: [{ name: "bFn", moduleName: "mod.b" }],
  relocations: [
    { section: 0n, offset: 8n, symbol: 0n, kind: 1n, addend: 0n },
    { section: 0n, offset: 24n, symbol: 0n, kind: 2n, addend: 0n },
  ],
});
const parsedExecImport = parseZbin(execImport);
assert.deepEqual(parsedExecImport.dependencies, ["mod.b"]);
assert.equal(parsedExecImport.relocations.length, 2);
const parsedLibB = parseZbin(libB);
assert.deepEqual(parsedLibB.library.exports.map((symbol) => symbol.name), ["bFn"]);

const planMinimal = planZbinLoad(parsedMinimal);
assert.equal(planMinimal.role, "exec");
assert.equal(planMinimal.kind, 1);
assert.equal(planMinimal.kindName, "executable");
assert.equal(planMinimal.readonlyImage, true, "plan publishes read-only image mappings");
assert.ok(planMinimal.mappings.every((mapping) => !(mapping.writable && mapping.executable)), "no writable+executable mapping");
assert.equal(planMinimal.pageBytes, 4096n);
assert.equal(planMinimal.mappings.length, 1);
assert.equal(planMinimal.main.mappings.length, 1);
const planCode = planMinimal.mappings[0];
assert.equal(planCode.address, 0n);
assert.equal(planCode.mappedBytes, 4096n);
assert.equal(planCode.rights, 5n);
assert.equal(planCode.protection, "r-x");
assert.equal(planCode.readable, true);
assert.equal(planCode.writable, false);
assert.equal(planCode.executable, true);
assert.equal(planMinimal.entry.address, 0n);
assert.equal(planMinimal.entry.offset, 0n);
assert.equal(planMinimal.stack.address, 8192n);
assert.equal(planMinimal.stack.sizeBytes, 65536n);
assert.equal(planMinimal.stack.mappedBytes, 65536n);
assert.equal(planMinimal.stack.topAddress, 8192n + 65536n);
assert.equal(planMinimal.stack.rights, 3n);
assert.equal(planMinimal.stack.protection, "rw-");
assert.equal(planMinimal.stack.guard.address, 4096n);
assert.equal(planMinimal.stack.guard.bytes, 4096n);
assert.equal(planMinimal.totalMappedBytes, 4096n + 65536n);
assert.equal(planMinimal.totalReservedBytes, 4096n + 65536n + 4096n);
assert.equal(planMinimal.totalImageBytes, parsedMinimal.imageBytes);
assert.deepEqual(planMinimal.libraries, []);
assert.deepEqual(planMinimal.moduleOrder, []);
assert.equal(planMinimal.relocations.length, 0);
const planRawMinimal = planZbinLoad(minimalExec);
assert.deepEqual(planRawMinimal.mappings.map((mapping) => mapping.address), planMinimal.mappings.map((mapping) => mapping.address));
assert.equal(planRawMinimal.entry.address, planMinimal.entry.address);

/* Object/archive not loadable, role checks, driver/shared acceptance. */
rejects(() => planZbinLoad(parsedObject), "ZBIN_NOT_LOADABLE", "object not loadable");
rejects(() => planZbinLoad(parsedArchive), "ZBIN_NOT_LOADABLE", "archive not loadable");
rejects(() => planZbinLoad(parsedObject, { role: "library", moduleName: "mod.a" }), "ZBIN_NOT_LOADABLE", "object not loadable as library");
rejects(() => planZbinLoad(parsedDriver), "ZBIN_ROLE", "ordinary exec rejects driver");
rejects(() => planZbinLoad(parsedA), "ZBIN_ROLE", "shared cannot be startup entry");
rejects(() => planZbinLoad(libA, { role: "library" }), "ZBIN_MODULE_NAME", "library without moduleName");
const driverPlan = planZbinLoad(minimalDriver, { role: "driver" });
assert.equal(driverPlan.role, "driver");
assert.equal(driverPlan.kind, 3);
assert.equal(driverPlan.entry.address, 0n);
const libraryPlan = planZbinLoad(parsedLibB, { role: "library", moduleName: "mod.b" });
assert.equal(libraryPlan.role, "library");
assert.equal(libraryPlan.kind, 2);
assert.equal(libraryPlan.main.moduleName, "mod.b");
assert.equal(libraryPlan.entry, null);
assert.equal(libraryPlan.stack, null);
assert.deepEqual(libraryPlan.moduleOrder, ["mod.b"]);
assert.ok(libraryPlan.mappings.every((mapping) => mapping.writable === false || mapping.rights === 3n));
assert.equal(libraryPlan.mappings.find((mapping) => mapping.sectionType === 1).protection, "r-x");

rejects(() => planZbinLoad(minimalExec, { allowExecute: false }), "ZBIN_PERMISSION", "execute disabled");
rejects(() => planZbinLoad(minimalExec, { pageBytes: 0n }), "ZBIN_PAGE", "pageBytes zero");
rejects(() => planZbinLoad(minimalExec, { pageBytes: 3n }), "ZBIN_PAGE", "pageBytes non power of two");
rejects(() => planZbinLoad(minimalExec, { addressSpace: { start: 4096n, end: 4096n } }), "ZBIN_ADDRESS", "empty address space");
rejects(() => planZbinLoad(minimalExec, { addressSpace: { start: -1n, end: 4096n } }), "ZBIN_ADDRESS", "negative address space");
rejects(() => planZbinLoad(minimalExec, { addressSpace: { start: 0n, end: U64_LIMIT + 1n } }), "ZBIN_ADDRESS", "address space past u64");

/* Dependency closure resolution and relocation value computation. */
const planWithDep = planZbinLoad(parsedExecImport, {
  libraries: [{ name: "mod.b", image: parsedLibB }],
});
assert.equal(planWithDep.libraries.length, 1);
assert.equal(planWithDep.libraries[0].moduleName, "mod.b");
assert.equal(planWithDep.libraries[0].entry, null);
assert.equal(planWithDep.libraries[0].stack, null);
assert.deepEqual(planWithDep.moduleOrder, ["mod.b"]);
const libBPlan = planWithDep.libraries[0];
const libBCodeMapping = libBPlan.mappings.find((mapping) => mapping.sectionType === 1);
assert.ok(libBCodeMapping !== undefined);
assert.equal(planWithDep.relocations.length, 2);
const [relPatch1, relPatch2] = planWithDep.relocations;
assert.equal(relPatch1.kind, 1);
assert.equal(relPatch1.symbolName, "bFn");
assert.equal(relPatch1.symbolAddress, libBCodeMapping.address);
assert.equal(relPatch1.value, libBCodeMapping.address);
assert.equal(relPatch1.address, planCode.address + 8n);
const expectedRel2 = libBCodeMapping.address - (planCode.address + 24n + 8n);
assert.equal(relPatch2.kind, 2);
assert.equal(relPatch2.value, expectedRel2);
const patchBytes = new Uint8Array(8);
for (let index = 0; index < 8; index += 1) {
  patchBytes[index] = Number((BigInt.asUintN(64, relPatch1.value) >> BigInt(index * 8)) & 0xffn);
}
assert.deepEqual([...relPatch1.bytes], [...patchBytes]);
assert.equal(planWithDep.main.mappings.find((mapping) => mapping.sectionType === 1).writable, false);
assert.equal(planWithDep.totalMappedBytes, planWithDep.mappings.reduce((total, mapping) => total + mapping.mappedBytes, 0n)
  + (planWithDep.stack?.mappedBytes ?? 0n));
assert.equal(planWithDep.totalImageBytes, parsedExecImport.imageBytes + parsedLibB.imageBytes);
assert.equal(planWithDep.readonlyImage, true);
assert.ok(planWithDep.mappings.every((mapping) => !(mapping.writable && mapping.executable)), "dependency closure keeps RO/X mappings");

/* Dependency failures. */
rejects(() => planZbinLoad(parsedExecImport), "ZBIN_MISSING_DEPENDENCY", "missing library");
rejects(() => planZbinLoad(parsedExecImport, { libraries: [{ name: "mod.b", image: libWrongExport }] }), "ZBIN_UNRESOLVED_SYMBOL", "dependency lacks export");
rejects(() => planZbinLoad(parsedExecImport, { libraries: [{ name: "mod.b", image: minimalExec }] }), "ZBIN_NOT_SHARED_MODULE", "dependency wrong kind");
rejects(() => planZbinLoad(parsedExecImport, { libraries: [{ name: "bad-name", image: parsedLibB }] }), "ZBIN_MODULE_NAME", "library name syntax");
rejects(() => planZbinLoad(parsedExecImport, {
  libraries: [
    { name: "mod.b", image: parsedLibB },
    { name: "mod.b", image: parsedLibB },
  ],
}), "ZBIN_AMBIGUOUS_MODULE", "duplicate library mapping");
rejects(() => planZbinLoad(parsedLibB, {
  role: "library",
  moduleName: "mod.b",
  libraries: [{ name: "mod.b", image: parsedLibB }],
}), "ZBIN_AMBIGUOUS_MODULE", "library duplicates main module name");
const libProviderWithMissingDepParsed = parseZbin(libProviderWithMissingDep);
rejects(() => planZbinLoad(parsedExecImport, { libraries: [{ name: "mod.b", image: libProviderWithMissingDepParsed }] }), "ZBIN_MISSING_DEPENDENCY", "dependency's own import missing module");
const cycleA = parseZbin(buildShared({
  exports: ["aFn"],
  imports: [{ name: "bFn", moduleName: "mod.b" }],
}));
const cycleB = parseZbin(buildShared({
  exports: ["bFn"],
  imports: [{ name: "aFn", moduleName: "mod.a" }],
}));
rejects(() => planZbinLoad(cycleA, {
  role: "library",
  moduleName: "mod.a",
  libraries: [{ name: "mod.b", image: cycleB }],
}), "ZBIN_DEPENDENCY_CYCLE", "dependency cycle");
const selfCycle = parseZbin(buildShared({
  exports: ["aFn"],
  imports: [{ name: "aFn", moduleName: "mod.a" }],
}));
rejects(() => planZbinLoad(selfCycle, { role: "library", moduleName: "mod.a" }), "ZBIN_DEPENDENCY_CYCLE", "self dependency cycle");

/* -------------------------------------------------------------------------- */
/* 7. Transaction immutability, permission/target conflicts and limits        */
/* -------------------------------------------------------------------------- */

const frozenState = deepFreeze({
  mappings: [
    { start: 0x400000n, length: 4096n, rights: 1n, label: "existing-ro" },
  ],
  leases: [
    { start: 0x600000n, length: 4096n, label: "existing-lease" },
  ],
});
const frozenSnapshot = snapshotSpace(frozenState);
rejects(() => planZbinLoad(headerField(minimalExec, 8, 129n), { space: frozenState }), "ZBIN_TRUNCATED", "bad image with existing state");
expectSpaceUnchanged(frozenState, frozenSnapshot, "bad image parse");

const conflictState = deepFreeze({
  mappings: [
    { start: 0n, length: 4096n, rights: 1n, label: "code-slot" },
    { start: 0x200000n, length: 4096n, rights: 3n, label: "other-slot" },
  ],
  leases: [
    { start: 0x400000n, length: 4096n, label: "lease-slot" },
  ],
});
const conflictSnapshot = snapshotSpace(conflictState);
rejects(() => planZbinLoad(minimalExec, { space: conflictState }), "ZBIN_PERMISSION_CONFLICT", "existing same range different rights");
expectSpaceUnchanged(conflictState, conflictSnapshot, "permission conflict");
const sameRightsState = deepFreeze({
  mappings: [{ start: 0n, length: 4096n, rights: 5n, label: "same-slot" }],
  leases: [],
});
const sameRightsSnapshot = snapshotSpace(sameRightsState);
rejects(() => planZbinLoad(minimalExec, { space: sameRightsState }), "ZBIN_TARGET_CONFLICT", "existing same range same rights");
expectSpaceUnchanged(sameRightsState, sameRightsSnapshot, "target conflict same range");
const leaseConflictState = deepFreeze({
  mappings: [],
  leases: [{ start: 8n, length: 8n, label: "tiny-lease" }],
});
const leaseSnapshot = snapshotSpace(leaseConflictState);
rejects(() => planZbinLoad(minimalExec, { space: leaseConflictState }), "ZBIN_TARGET_CONFLICT", "existing lease overlap");
expectSpaceUnchanged(leaseConflictState, leaseSnapshot, "lease conflict");
const stackConflictState = deepFreeze({
  mappings: [{ start: 8192n, length: 4096n, rights: 3n, label: "stack-slot" }],
  leases: [],
});
const stackSnapshot = snapshotSpace(stackConflictState);
rejects(() => planZbinLoad(minimalExec, { space: stackConflictState }), "ZBIN_TARGET_CONFLICT", "existing stack mapping overlap");
expectSpaceUnchanged(stackConflictState, stackSnapshot, "stack conflict");
for (const badState of [
  { mappings: [{ start: -1n, length: 4096n }], leases: [] },
  { mappings: [{ start: 0n, length: 0n }], leases: [] },
  { mappings: [{ start: U64_MAX, length: 2n }], leases: [] },
  { mappings: [{ start: 0n, length: 4096n, rights: 7n }], leases: [] },
  { mappings: [], leases: [{ start: 0n, length: 4096n, rights: 0n }] },
]) {
  const before = snapshotSpace(badState);
  rejects(() => planZbinLoad(minimalExec, { space: badState }), "ZBIN_EXISTING_STATE", "invalid existing state");
  expectSpaceUnchanged(badState, before, "invalid state untouched");
}
const badDependencyState = deepFreeze({
  mappings: [{ start: 0x800000n, length: 4096n, rights: 3n, label: "keep" }],
  leases: [{ start: 0xa00000n, length: 4096n, label: "keep-lease" }],
});
const badDependencySnapshot = snapshotSpace(badDependencyState);
rejects(() => planZbinLoad(parsedExecImport, { libraries: [], space: badDependencyState }), "ZBIN_MISSING_DEPENDENCY", "bad dependency keeps state");
expectSpaceUnchanged(badDependencyState, badDependencySnapshot, "bad dependency state");
rejects(() => planZbinLoad(parsedExecImport, {
  libraries: [{ name: "mod.b", image: libWrongExport }],
  space: badDependencyState,
}), "ZBIN_UNRESOLVED_SYMBOL", "unresolved dependency keeps state");
expectSpaceUnchanged(badDependencyState, badDependencySnapshot, "unresolved dependency state");
rejects(() => planZbinLoad(cycleA, {
  role: "library",
  moduleName: "mod.a",
  libraries: [{ name: "mod.b", image: cycleB }],
  space: badDependencyState,
}), "ZBIN_DEPENDENCY_CYCLE", "cycle keeps state");
expectSpaceUnchanged(badDependencyState, badDependencySnapshot, "cycle state");
rejects(() => planZbinLoad(minimalExec, { memoryLimitBytes: 4096n, space: badDependencyState }), "ZBIN_MEMORY_LIMIT", "memory limit keeps state");
expectSpaceUnchanged(badDependencyState, badDependencySnapshot, "memory limit state");
rejects(() => planZbinLoad(minimalExec, {
  addressSpace: { start: 0n, end: 4096n },
  space: badDependencyState,
}), "ZBIN_ADDRESS", "address exhaustion keeps state");
expectSpaceUnchanged(badDependencyState, badDependencySnapshot, "address exhaustion state");

/* Relocation overflow at plan time uses exact BigInt arithmetic. */
const overflowExecKind1 = buildExecutableWithRelocations({
  code: codeBytes(16),
  exports: ["fn"],
  relocations: [{ section: 0n, offset: 8n, symbol: 0n, kind: 1n, addend: (1n << 63n) - 1n }],
});
const overflowBase1 = (1n << 63n) + 4096n;
const overflowError1 = rejects(
  () => planZbinLoad(overflowExecKind1, { addressSpace: { start: overflowBase1, end: U64_LIMIT } }),
  "ZBIN_RELOCATION_OVERFLOW",
  "kind 1 relocation overflow",
);
assert.equal(overflowError1.value, overflowBase1 + ((1n << 63n) - 1n));
assert.ok(overflowError1.value > U64_MAX);
const overflowExecKind2 = buildExecutableWithRelocations({
  code: codeBytes(16),
  exports: ["fn"],
  relocations: [{ section: 0n, offset: 8n, symbol: 0n, kind: 2n, addend: I64_MIN }],
});
const overflowError2 = rejects(
  () => planZbinLoad(overflowExecKind2, { addressSpace: { start: 4096n, end: 0x100000n } }),
  "ZBIN_RELOCATION_OVERFLOW",
  "kind 2 relocation overflow",
);
assert.equal(overflowError2.value, 4096n + I64_MIN - 4112n);

/* -------------------------------------------------------------------------- */
/* 8. BigInt precision beyond Number.MAX_SAFE_INTEGER                         */
/* -------------------------------------------------------------------------- */

const bigSafe = 0x20000000000001n; // 2^53 + 1
const bigHeaderError = rejects(() => parseZbin(headerField(minimalExec, 8, bigSafe)), "ZBIN_TRUNCATED", "fileBytes big exact");
assert.equal(bigHeaderError.value, bigSafe);
assert.ok(bigHeaderError.message.includes(bigSafe.toString()));
const bigCountError = rejects(() => parseZbin(headerField(minimalExec, 32, bigSafe)), "ZBIN_COUNT", "count big exact");
assert.equal(bigCountError.value, bigSafe);
const bigOffsetErrorExact = rejects(
  () => parseZbin(sectionField(twoSectionExec, 1, 8, bigSafe)),
  "ZBIN_SECTION_OFFSET",
  "section offset big exact",
);
assert.equal(bigOffsetErrorExact.value, bigSafe);
assert.ok(bigOffsetErrorExact.message.includes(bigSafe.toString()));

const bigDataObject = buildObjectWith({
  code: codeBytes(16),
  data: Uint8Array.from([1]),
  dataMemorySize: bigSafe,
});
const parsedBigData = parseZbin(bigDataObject);
const bigDataSection = parsedBigData.sections.find((section) => section.type === 3);
assert.equal(bigDataSection.memorySize, bigSafe);
assert.equal(parsedBigData.metadataBytes, 64n + 2n * 48n);
assert.equal(parsedBigData.imageBytes, 16n + bigSafe + 160n);
assert.equal(parsedBigData.effectiveImageBytes, parsedBigData.imageBytes);

const bigBase = 0x2000000000001000n; // 2^53 + 4096, page aligned
const bigBasePlan = planZbinLoad(minimalExec, {
  addressSpace: { start: bigBase, end: bigBase + 0x40000n },
});
assert.equal(bigBasePlan.mappings[0].address, bigBase);
assert.equal(bigBasePlan.entry.address, bigBase);
assert.equal(bigBasePlan.stack.guard.address, bigBase + 4096n);
assert.equal(bigBasePlan.stack.address, bigBase + 8192n);
assert.equal(bigBasePlan.stack.topAddress, bigBase + 8192n + 65536n);
assert.equal(typeof bigBasePlan.totalMappedBytes, "bigint");

const bigDataExec = buildZbin({
  kind: 1,
  entry: 0n,
  stackBytes: 65536n,
  sections: [
    { type: 1, bytes: codeBytes(16) },
    { type: 3, bytes: Uint8Array.from([1]), memorySize: bigSafe },
  ],
});
const bigLimitError = rejects(
  () => planZbinLoad(bigDataExec, { memoryLimitBytes: bigSafe }),
  "ZBIN_MEMORY_LIMIT",
  "memory limit exact bigint",
);
const expectedBigMapped = 4096n + alignUp(bigSafe, 4096n) + 65536n;
assert.equal(bigLimitError.value, expectedBigMapped);
assert.ok(expectedBigMapped > bigSafe);

const overflowImage = buildObjectWith({
  code: codeBytes(16),
  data: Uint8Array.from([1]),
  dataMemorySize: U64_MAX,
});
const overflowImageError = rejects(() => parseZbin(overflowImage), "ZBIN_SIZE_OVERFLOW", "imageBytes sum overflow u64");
assert.equal(overflowImageError.value, 16n + U64_MAX);

/* Existing state and success plan do not mutate inputs. */
const successState = deepFreeze({
  mappings: [{ start: 0x1000000n, length: 4096n, rights: 1n, label: "unrelated" }],
  leases: [{ start: 0x2000000n, length: 4096n, label: "unrelated-lease" }],
});
const successSnapshot = snapshotSpace(successState);
const beforeExecBytes = cloneBytes(minimalExec);
const successPlan = planZbinLoad(minimalExec, { space: successState });
expectSpaceUnchanged(successState, successSnapshot, "successful plan state");
assert.deepEqual([...minimalExec], [...beforeExecBytes], "input octets unchanged after plan");
assert.equal(successPlan.mappings[0].address, 0n);
assert.equal(successPlan.entry.address, 0n);

console.log("zbin-image: strict 5-kind ZBIN parse/validation and transactional mapping plan passed");

