/**
 * ZBIN（五类容器：executable/shared/driver/object/archive）严格只读解析与预览。
 * 同时消费 obr-zbin-debug 1 侧车（经 debugSidecar 严格解析）并交叉校验
 * kind/formatVersion/codeBytes/codeHash，暴露 PC/行/错误映射视图。
 */
"use strict";

const {
  parseZbinDebug,
  parseZbinArchiveDebug,
  hex16,
  zbinCodeHash,
  formatZbinErrorLocation,
  validateString,
} = require("./debugSidecar");
const protocolConstants = require("../src/protocolConstants.generated.js");
const { SOFTWARE_FORMATS, protocolById } = protocolConstants;

const MAGIC = [0x5a, 0x42, 0x49, 0x4e]; // ZBIN
const HEADER_BYTES = 64;
const DIRECTORY_ENTRY_BYTES = 48;
const SYMBOL_BYTES = 48;
const RELOCATION_BYTES = 40;
const PATCH_BYTES = 8;
const CODE_ALIGNMENT = 16;
const STACK_ALIGNMENT = 16;

const FORMATS = new Map(SOFTWARE_FORMATS.filter(format => format.magic === "ZBIN")
  .map(format => [format.kindCode, format]));
const OPCODES = new Map(protocolById("ZCP3").tables.find(table => table.name === "Instruction").rows
  .map(row => [row.code, row.name]));

function decodeZcp3Instruction(code, offset) {
  const opcode = code.readUInt16LE(offset);
  const name = OPCODES.get(opcode);
  if (name === undefined) fail(`ZCP3 unknown opcode ${opcode} at CODE+${offset}`);
  if (code[offset + 7] !== 0) fail(`ZCP3 nonzero reserved byte at CODE+${offset}`);
  const [d, a, b, c, w] = code.subarray(offset + 2, offset + 7);
  const immediate = code.readBigUInt64LE(offset + 8);
  if (name === "platform") {
    if (c !== 0 || w !== 0) fail(`ZCP3 platform C and W must be zero at CODE+${offset}`);
    if (d > 63 || a > 63 || b > 63) fail(`ZCP3 platform D, A and B must be registers r0..r63 at CODE+${offset}`);
    if (immediate > 0xffffffffn) fail(`ZCP3 platform selector must fit u32 at CODE+${offset}`);
  }
  return { name, d, a, b, c, w, immediate };
}

const SECTION_NAME = {
  1: "CODE",
  2: "RO",
  3: "DATA",
  4: "STR",
  5: "SYM",
  6: "REL",
  7: "MEMBERS",
};

const SECTION_RIGHTS = {
  1: 5n, // read | execute
  2: 1n, // read
  3: 3n, // read | write
  4: 1n,
  5: 1n,
  6: 1n,
  7: 1n,
};

const BINDING_NAME = {
  0: "local",
  1: "export",
  2: "import",
};

function fail(message) {
  throw new Error(`ZBIN ${message}`);
}

function u16(bytes, at, what) {
  if (at + 2 > bytes.length) fail(`${what}: truncated u16 at ${at}`);
  return bytes[at] | (bytes[at + 1] << 8);
}

function u64(bytes, at, what) {
  if (at + 8 > bytes.length) fail(`${what}: truncated u64 at ${at}`);
  let value = 0n;
  for (let index = 0; index < 8; index += 1) {
    value |= BigInt(bytes[at + index]) << BigInt(index * 8);
  }
  return value;
}

function u64At(bytes, at) {
  let value = 0n;
  for (let index = 0; index < 8; index += 1) {
    value |= BigInt(bytes[at + index]) << BigInt(index * 8);
  }
  return value;
}

function numberFromU64(value, what) {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) fail(`${what}: value ${value.toString()} exceeds safe JS integer range`);
  return Number(value);
}

function isPowerOfTwo(value) {
  return value > 0n && (value & (value - 1n)) === 0n;
}

function decodeUtf8(bytes, what, { allowEmpty = false } = {}) {
  if (bytes.includes(0)) fail(`${what}: contains NUL`);
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    fail(`${what}: invalid UTF-8`);
  }
  if (!allowEmpty && text.length === 0) fail(`${what}: empty`);
  return text;
}

function sliceChecked(bytes, offset, size, what) {
  const start = numberFromU64(offset, `${what} offset`);
  const length = numberFromU64(size, `${what} size`);
  if (start > bytes.length || length > bytes.length - start) fail(`${what}: range out of bounds`);
  return bytes.subarray(start, start + length);
}

function protection(rights) {
  return `${(rights & 1n) !== 0n ? "r" : "-"}${(rights & 2n) !== 0n ? "w" : "-"}${(rights & 4n) !== 0n ? "x" : "-"}`;
}

function isModuleName(text) {
  return /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(text);
}

function parseStringTable(data, label) {
  const byOffset = new Map();
  let pos = 0;
  while (pos < data.length) {
    if (data.length - pos < 8) fail(`${label} STR string length truncated`);
    const length = u64At(data, pos);
    const offset = BigInt(pos);
    pos += 8;
    if (length === 0n) fail(`${label} STR string is empty`);
    if (length > BigInt(data.length - pos)) fail(`${label} STR string out of range/truncated`);
    const size = Number(length);
    const name = decodeUtf8(data.subarray(pos, pos + size), `${label} STR name`);
    byOffset.set(offset, name);
    pos += size;
  }
  if (byOffset.size === 0) fail(`${label} STR string table is empty`);
  return { byOffset };
}

function parseSymbolTable(data, sections, strings, allowStaticUnresolved, label) {
  if (data.length % SYMBOL_BYTES !== 0) fail(`${label} SYM size is not a multiple of 48 B (truncated)`);
  if (data.length === 0) fail(`${label} SYM table is empty`);
  const symbols = [];
  const exported = new Set();
  let hasExport = false;
  const count = data.length / SYMBOL_BYTES;
  for (let index = 0; index < count; index += 1) {
    const base = index * SYMBOL_BYTES;
    const nameOffset = u64At(data, base);
    const section = u64At(data, base + 8);
    const offset = u64At(data, base + 16);
    const size = u64At(data, base + 24);
    const binding = u64At(data, base + 32);
    const module = u64At(data, base + 40);
    const name = strings.byOffset.get(nameOffset);
    if (name === undefined) fail(`${label} SYM name offset does not point at STR length word`);
    if (binding > 2n) fail(`${label} SYM binding invalid: ${binding.toString()}`);
    let moduleName = null;
    if (binding === 2n) {
      if (section !== 0n || offset !== 0n || size !== 0n) {
        fail(`${label} SYM import section/offset/size must be zero: ${name}`);
      }
      if (module === 0n) {
        if (!allowStaticUnresolved) fail(`${label} unresolved strong symbol: ${name}`);
      } else {
        const moduleOffset = module - 1n;
        const resolved = strings.byOffset.get(moduleOffset);
        if (resolved === undefined) fail(`${label} SYM import module does not point at STR length word: ${name}`);
        moduleName = resolved;
        if (!isModuleName(moduleName)) fail(`${label} SYM import module is not dotted ASCII identifier: ${moduleName}`);
      }
    } else {
      if (module !== 0n) fail(`${label} SYM definition module must be zero: ${name}`);
      if (section >= BigInt(sections.length)) fail(`${label} SYM section index out of range: ${name}`);
      const target = sections[Number(section)];
      if (target.type !== 1 && target.type !== 2 && target.type !== 3) {
        fail(`${label} SYM definition section must be CODE/RO/DATA: ${name}`);
      }
      if (size === 0n) fail(`${label} SYM definition size must be positive: ${name}`);
      if (offset > target.memorySize || size > target.memorySize - offset) {
        fail(`${label} SYM definition range out of bounds: ${name}`);
      }
      if (target.type === 1 && (offset % 16n !== 0n || size % 16n !== 0n)) {
        fail(`${label} CODE symbol offset and size must be multiples of 16 B: ${name}`);
      }
      if (binding === 1n) {
        if (exported.has(name)) fail(`${label} duplicate export symbol: ${name}`);
        exported.add(name);
        hasExport = true;
      }
    }
    symbols.push({
      index,
      name,
      binding: Number(binding),
      bindingName: BINDING_NAME[Number(binding)],
      section: Number(section),
      sectionName: SECTION_NAME[sections[Number(section)]?.type] || null,
      offset,
      size,
      moduleName,
    });
  }
  return { symbols, hasExport };
}

function parseRelocationTable(data, sections, symbols, label) {
  if (data.length % RELOCATION_BYTES !== 0) fail(`${label} REL size is not a multiple of 40 B (truncated)`);
  if (data.length === 0) fail(`${label} REL table is empty`);
  const relocations = [];
  let hasPrevious = false;
  let previousSection = 0n;
  let previousOffset = 0n;
  const count = data.length / RELOCATION_BYTES;
  for (let index = 0; index < count; index += 1) {
    const base = index * RELOCATION_BYTES;
    const section = u64At(data, base);
    const offset = u64At(data, base + 8);
    const symbol = u64At(data, base + 16);
    const kind = u64At(data, base + 24);
    const addend = BigInt.asIntN(64, u64At(data, base + 32));
    if (section >= BigInt(sections.length)) fail(`${label} REL section index out of range`);
    const target = sections[Number(section)];
    if (target.type !== 1 && target.type !== 2 && target.type !== 3) {
      fail(`${label} REL target section must be CODE/RO/DATA`);
    }
    if (offset % BigInt(PATCH_BYTES) !== 0n) fail(`${label} REL patch offset is not 8 B aligned`);
    if (offset > target.memorySize || BigInt(PATCH_BYTES) > target.memorySize - offset) {
      fail(`${label} REL patch out of bounds`);
    }
    if (symbol >= BigInt(symbols.length)) fail(`${label} REL symbol index out of range`);
    if (kind !== 1n && kind !== 2n) fail(`${label} REL kind unknown: ${kind.toString()}`);
    if (hasPrevious) {
      if (section < previousSection || (section === previousSection && offset <= previousOffset)) {
        fail(`${label} REL is not strictly ascending by section+offset`);
      }
      if (section === previousSection) {
        if (previousOffset > 0xffffffffffffffffn - BigInt(PATCH_BYTES) ||
            offset < previousOffset + BigInt(PATCH_BYTES)) {
          fail(`${label} REL patches overlap`);
        }
      }
    }
    relocations.push({
      index,
      section: Number(section),
      sectionName: SECTION_NAME[target.type],
      offset,
      symbol: Number(symbol),
      kind: Number(kind),
      kindName: kind === 1n ? "address" : "relative",
      addend,
    });
    hasPrevious = true;
    previousSection = section;
    previousOffset = offset;
  }
  return relocations;
}

function parseArchiveMembers(data, label) {
  if (data.length === 0) fail(`${label} MEMBERS section is empty`);
  const names = new Set();
  const members = [];
  let pos = 0;
  while (pos < data.length) {
    if (data.length - pos < 8) fail(`${label} MEMBERS member name length truncated`);
    const nameLength = u64At(data, pos);
    pos += 8;
    if (nameLength === 0n) fail(`${label} MEMBERS member name is empty`);
    if (nameLength > BigInt(data.length - pos)) fail(`${label} MEMBERS member name out of range/truncated`);
    const nameSize = Number(nameLength);
    const nameBytes = data.subarray(pos, pos + nameSize);
    pos += nameSize;
    const name = decodeUtf8(nameBytes, `${label} MEMBERS member name`);
    if (name.includes("/")) fail(`${label} MEMBERS member name contains slash`);
    if (names.has(name)) fail(`${label} MEMBERS duplicate member name: ${name}`);
    names.add(name);
    if (data.length - pos < 8) fail(`${label} MEMBERS object length truncated`);
    const objectLength = u64At(data, pos);
    pos += 8;
    if (objectLength === 0n) fail(`${label} MEMBERS object is empty`);
    if (objectLength > BigInt(data.length - pos)) fail(`${label} MEMBERS object out of range/truncated`);
    const objectSize = Number(objectLength);
    const object = data.subarray(pos, pos + objectSize);
    pos += objectSize;
    if (object.length < HEADER_BYTES) fail(`${label} MEMBERS object is not a complete ZBIN kind=4: ${name}`);
    if (object[4] !== 1 || object[5] !== 0 || object[6] !== 4 || object[7] !== 0) {
      fail(`${label} MEMBERS object must be kind=4 (nested archives rejected): ${name}`);
    }
    members.push({ name, object, image: parseZbin(object), bytes: objectSize });
  }
  if (members.length === 0) fail(`${label} MEMBERS requires at least one member`);
  return members;
}

function isZbin(bytes) {
  if (!bytes || bytes.length < 4) return false;
  return MAGIC.every((value, index) => bytes[index] === value);
}

function parseZbin(input) {
  if (!input || typeof input.length !== "number") fail("expected byte array");
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (bytes.length < 4) fail(`header truncated (${bytes.length} < 64 B)`);
  if (!isZbin(bytes)) fail("magic is not ASCII ZBIN");
  if (bytes.length < HEADER_BYTES) fail(`header truncated (${bytes.length} < 64 B)`);
  const formatVersion = u16(bytes, 4, "ZBIN header");
  const kind = u16(bytes, 6, "ZBIN header");
  const fileBytes = u64(bytes, 8, "ZBIN header");
  const entry = u64(bytes, 16, "ZBIN header");
  const directory = u64(bytes, 24, "ZBIN header");
  const count = u64(bytes, 32, "ZBIN header");
  const stackBytes = u64(bytes, 40, "ZBIN header");
  const flags = u64(bytes, 48, "ZBIN header");
  const reserved = u64(bytes, 56, "ZBIN header");
  const format = FORMATS.get(kind);
  if (!format) fail(`unknown kind ${kind}`);
  if (!format.versions.includes(formatVersion)) fail(`unsupported formatVersion ${formatVersion}`);
  if (fileBytes !== BigInt(bytes.length)) {
    fail(`fileBytes does not equal actual length (${fileBytes.toString()} vs ${bytes.length}): truncated or trailing bytes`);
  }
  if (directory !== 64n) fail("directory must be 64");
  if (count === 0n) fail("count must be positive");
  if (flags !== 0n) fail("flags must be zero");
  if (reserved !== 0n) fail("reserved must be zero");
  if (count > BigInt(Math.floor((bytes.length - HEADER_BYTES) / DIRECTORY_ENTRY_BYTES))) {
    fail("directory out of bounds/truncated");
  }
  const directoryEnd = BigInt(HEADER_BYTES) + count * BigInt(DIRECTORY_ENTRY_BYTES);
  if (directoryEnd > fileBytes) fail("directory out of bounds/truncated");
  const sectionCount = Number(count);
  const sections = [];
  let previousType = 0;
  let previousEnd = 0n;
  let hasPrevious = false;
  for (let index = 0; index < sectionCount; index += 1) {
    const base = HEADER_BYTES + index * DIRECTORY_ENTRY_BYTES;
    const type = numberFromU64(u64At(bytes, base), "section type");
    const offset = u64At(bytes, base + 8);
    const fileSize = u64At(bytes, base + 16);
    const memorySize = u64At(bytes, base + 24);
    const alignment = u64At(bytes, base + 32);
    const rights = u64At(bytes, base + 40);
    const label = `section #${index}`;
    if (!SECTION_NAME[type]) fail(`unknown section type ${type}`);
    if (hasPrevious && type <= previousType) fail("sections not strictly ascending by type or duplicate");
    if (!isPowerOfTwo(alignment)) fail(`${label} alignment must be positive power of two`);
    if (fileSize === 0n) fail(`${label} must be non-empty`);
    if (offset % alignment !== 0n) fail(`${label} offset is not aligned`);
    if (memorySize < fileSize) fail(`${label} memorySize smaller than fileSize`);
    if (type !== 3 && memorySize !== fileSize) fail(`${label} non-DATA section cannot zero-fill extend`);
    const expectedRights = SECTION_RIGHTS[type];
    if (rights !== expectedRights || ((rights & 2n) !== 0n && (rights & 4n) !== 0n)) {
      fail(`${label} rights invalid or writable+executable`);
    }
    if (type === 1) {
      if (alignment < BigInt(CODE_ALIGNMENT)) fail("CODE alignment must be at least 16");
      if (fileSize % BigInt(CODE_ALIGNMENT) !== 0n) fail("CODE fileSize must be a multiple of 16 B");
    }
    if (hasPrevious) {
      if (offset < previousEnd) fail(`${label} overlaps or is out of order`);
    } else if (offset < directoryEnd) {
      fail(`${label} offset is before directory end`);
    }
    if (offset > fileBytes) fail(`${label} offset out of bounds`);
    if (fileSize > fileBytes - offset) fail(`${label} fileSize out of bounds`);
    if (offset > 0xffffffffffffffffn - fileSize) fail(`${label} end overflows`);
    const gapStart = hasPrevious ? previousEnd : directoryEnd;
    for (let at = gapStart; at < offset; at += 1n) {
      if (bytes[Number(at)] !== 0) fail("section gap contains non-zero byte");
    }
    const data = sliceChecked(bytes, offset, fileSize, `${label} ${SECTION_NAME[type]}`);
    sections.push({
      index,
      type,
      name: SECTION_NAME[type],
      offset,
      fileSize,
      memorySize,
      alignment,
      rights,
      protection: protection(rights),
      data,
    });
    previousType = type;
    previousEnd = offset + fileSize;
    hasPrevious = true;
  }
  if (!hasPrevious || previousEnd !== fileBytes) {
    fail("last section does not end exactly at fileBytes (truncated or trailing bytes)");
  }
  let codeIndex = -1;
  let strIndex = -1;
  let symIndex = -1;
  let relIndex = -1;
  let membersIndex = -1;
  sections.forEach((section, index) => {
    if (section.type === 1) codeIndex = index;
    else if (section.type === 4) strIndex = index;
    else if (section.type === 5) symIndex = index;
    else if (section.type === 6) relIndex = index;
    else if (section.type === 7) membersIndex = index;
  });
  const isExecutableLike = kind === 1 || kind === 3;
  if (isExecutableLike) {
    if (stackBytes === 0n || stackBytes % BigInt(STACK_ALIGNMENT) !== 0n) {
      fail("executable/driver stackBytes must be positive multiple of 16 B");
    }
    if (entry % BigInt(CODE_ALIGNMENT) !== 0n) fail("executable/driver entry must be 16 B aligned");
  } else if (entry !== 0n || stackBytes !== 0n) {
    fail("non-executable/driver entry and stackBytes must be zero");
  }
  const base = {
    formatVersion,
    kind,
    kindName: format.kind,
    fileBytes,
    entry,
    directory,
    count,
    stackBytes,
    flags,
    reserved,
    sections,
    symbols: [],
    relocations: [],
    members: [],
    code: null,
  };
  if (kind === 5) {
    if (sections.length !== 1 || sections[0].type !== 7) fail("archive must contain only a single MEMBERS section");
    base.members = parseArchiveMembers(sections[0].data, "archive");
    return base;
  }
  if (membersIndex >= 0) fail("only archive may have MEMBERS section");
  if (codeIndex < 0) fail("non-archive kind must have CODE section");
  const codeSection = sections[codeIndex];
  if (isExecutableLike) {
    if (entry >= codeSection.fileSize || codeSection.fileSize - entry < BigInt(CODE_ALIGNMENT)) {
      fail("entry is outside CODE");
    }
  }
  base.code = codeSection;
  const hasStr = strIndex >= 0;
  const hasSym = symIndex >= 0;
  const hasRel = relIndex >= 0;
  if (hasSym && !hasStr) fail("SYM requires STR");
  if (hasRel && !hasSym) fail("REL requires SYM");
  if (hasStr && !hasSym) fail("STR must be paired with SYM");
  let strings = { byOffset: new Map() };
  if (hasStr) strings = parseStringTable(sections[strIndex].data, "ZBIN");
  let symbols = { symbols: [], hasExport: false };
  if (hasSym) {
    symbols = parseSymbolTable(
      sections[symIndex].data,
      sections,
      strings,
      kind === 4,
      "ZBIN",
    );
    base.symbols = symbols.symbols;
  }
  if (hasRel) {
    base.relocations = parseRelocationTable(sections[relIndex].data, sections, base.symbols, "ZBIN");
  }
  if (kind === 2 && (!hasSym || !hasStr || !symbols.hasExport)) {
    fail("shared library must have exported symbols");
  }
  return base;
}

function debugFrom(debugInput) {
  if (debugInput === null || debugInput === undefined) return null;
  if (typeof debugInput === "string" || Buffer.isBuffer(debugInput) || debugInput instanceof Uint8Array) {
    if (debugInput.length === 0) return null;
    return parseZbinDebug(debugInput);
  }
  if (typeof debugInput === "object" && debugInput.format === "zbin" && Array.isArray(debugInput.entries)) {
    return debugInput;
  }
  throw new Error("ZBIN debug sidecar: expected obr-zbin-debug text/bytes or parsed sidecar");
}

function validateZbinDebug(debugInput, image) {
  const debug = debugFrom(debugInput);
  if (debug === null) throw new Error("ZBIN debug sidecar missing");
  if (debug.formatVersion !== image.formatVersion) {
    throw new Error(
      `ZBIN debug sidecar formatVersion mismatch: sidecar=${debug.formatVersion} image=${image.formatVersion}`,
    );
  }
  if (debug.kind !== image.kind) {
    throw new Error(`ZBIN debug sidecar kind mismatch: sidecar=${debug.kind} image=${image.kind}`);
  }
  if (!image.code) throw new Error("ZBIN debug sidecar requires an image with CODE section");
  if (BigInt(debug.codeBytes) !== image.code.fileSize) {
    throw new Error(
      `ZBIN debug sidecar codeBytes mismatch: sidecar=${debug.codeBytes} image=${image.code.fileSize.toString()}`,
    );
  }
  const expectedHash = zbinCodeHash(image.code.data);
  if (debug.codeHash !== expectedHash) {
    throw new Error(`ZBIN debug sidecar codeHash mismatch: sidecar=${debug.codeHash} image=${expectedHash}`);
  }
  for (let offset = 0; offset < image.code.data.length; offset += CODE_ALIGNMENT) {
    decodeZcp3Instruction(image.code.data, offset);
  }
  return debug;
}

function parseZbinWithDebug(bytes, debugInput) {
  const image = parseZbin(bytes);
  const debug = validateZbinDebug(debugInput, image);
  return { image, debug };
}

function requireDebug(debugInput) {
  const debug = debugFrom(debugInput);
  if (debug === null) throw new Error("ZBIN debug map missing");
  return debug;
}

function findDebugEntryAtPc(debugInput, pc) {
  const debug = requireDebug(debugInput);
  const value = typeof pc === "bigint" ? pc : BigInt(pc);
  const base = BigInt(debug.basePc);
  if (value < 0n || (value & 15n) !== 0n) return null;
  if (value < base) return null;
  const offset = value - base;
  if ((offset & 15n) !== 0n) return null;
  const index = offset / 16n;
  if (index >= BigInt(debug.entries.length)) return null;
  return debug.entries[Number(index)];
}

function debugEntryAtPc(debugInput, pc) {
  const debug = requireDebug(debugInput);
  const value = typeof pc === "bigint" ? pc : BigInt(pc);
  const located = value < 0n ? BigInt.asUintN(64, value) : value;
  if ((located & 15n) !== 0n) {
    throw new Error(`ZBIN debug map DebugLocation at pc=${hex16(located)}: pc is not 16-byte aligned`);
  }
  const found = findDebugEntryAtPc(debug, value);
  if (found === null) {
    throw new Error(`ZBIN debug map DebugLocation at pc=${hex16(located)}: pc outside debug map range`);
  }
  return found;
}

function findDebugEntryForLine(debugInput, line) {
  const debug = requireDebug(debugInput);
  if (!Number.isSafeInteger(line) || line < 1) {
    throw new Error(`ZBIN debug map InvalidArgument: source line must be >= 1: ${line}`);
  }
  for (const entry of debug.entries) {
    if (entry.line === line) return entry;
  }
  return null;
}

function debugEntryForLine(debugInput, line) {
  requireDebug(debugInput);
  const entry = findDebugEntryForLine(debugInput, line);
  if (entry === null) {
    throw new Error(`ZBIN debug map DebugLocation: no instruction for source line ${line}`);
  }
  return entry;
}

function debugErrorLocationAtPc(debugInput, pc) {
  const entry = debugEntryAtPc(debugInput, pc);
  return formatZbinErrorLocation(entry);
}

function formatZbinDebugText(debugInput) {
  const debug = requireDebug(debugInput);
  const lines = [
    `basePc=${hex16(debug.basePc)} codeBytes=${debug.codeBytes} codeHash=${debug.codeHash} entries=${debug.entries.length}`,
  ];
  for (const entry of debug.entries) {
    lines.push(
      `#${entry.instruction} codeOffset=${hex16(entry.codeOffset)} pc=${hex16(entry.pc)} line=${entry.line} ` +
        `file=${entry.file || "-"} function=${entry.function || "-"}: ${entry.text}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function formatZbinErrorMap(debugInput) {
  const debug = requireDebug(debugInput);
  return `${debug.entries.map((entry) => `${formatZbinErrorLocation(entry)}: ${entry.text}`).join("\n")}\n`;
}

function formatZbinText(bytes, debugInput = null) {
  const image = parseZbin(bytes);
  return formatZbinImage(parseZbin(bytes), debugInput);
}

function formatZbinImage(image, debugInput, memberEntries = null) {
  let debug = null;
  let memberMaps = null;
  if (debugInput !== null && debugInput !== undefined) {
    if (image.kind === 5) memberMaps = parseZbinArchiveDebug(debugInput, image.members);
    else debug = validateZbinDebug(debugInput, image);
  }
  const lines = [
    `; ZBIN format=${image.formatVersion} kind=${image.kind}(${image.kindName}) ` +
      `bytes=${image.fileBytes.toString()} entry=${image.entry.toString()} stack=${image.stackBytes.toString()}`,
    `; sections=${image.sections.length} symbols=${image.symbols.length} ` +
      `relocations=${image.relocations.length} members=${image.members.length}`,
  ];
  for (const section of image.sections) {
    lines.push(
      `SECTION ${section.name} offset=${section.offset.toString()} size=${section.fileSize.toString()} ` +
        `memory=${section.memorySize.toString()} align=${section.alignment.toString()} ` +
        `rights=${section.rights.toString()} protection=${section.protection}`,
    );
  }
  for (const symbol of image.symbols) {
    const module = symbol.moduleName === null ? "" : ` module=${symbol.moduleName}`;
    lines.push(
      `SYMBOL ${symbol.index} ${symbol.name} binding=${symbol.bindingName} ` +
        `section=${symbol.sectionName || "-"} offset=${symbol.offset.toString()} ` +
        `size=${symbol.size.toString()}${module}`,
    );
  }
  for (const relocation of image.relocations) {
    lines.push(
      `RELOC ${relocation.index} section=${relocation.sectionName} offset=${relocation.offset.toString()} ` +
        `symbol=${relocation.symbol} kind=${relocation.kindName} addend=${relocation.addend.toString()}`,
    );
  }
  for (let index = 0; index < image.members.length; index += 1) {
    const member = image.members[index];
    lines.push(`MEMBER ${index} name=${JSON.stringify(member.name)} bytes=${member.bytes}`);
    const text = formatZbinImage(member.image, null, memberMaps?.get(member.name) ?? null);
    for (const line of text.trimEnd().split("\n")) lines.push(`  ${line}`);
  }
  if (image.code !== null) {
    lines.push("; ZCP3 disassembly (CODE byte offsets)");
    const code = image.code.data;
    for (let offset = 0; offset < code.length; offset += CODE_ALIGNMENT) {
      const { name, d, a, b, c, w, immediate } = decodeZcp3Instruction(code, offset);
      const site = memberEntries?.[offset / CODE_ALIGNMENT];
      const source = site ? `  ; ${site.file || "-"}:${site.line} ${site.function || "-"}` : "";
      lines.push(`${hex16(offset)}: ${name} D=${d} A=${a} B=${b} C=${c} W=${w} I=${hex16(immediate)}${source}`);
    }
  }
  if (debug !== null) {
    lines.push(
      `; debug format=obr-zbin-debug/${debug.version} kind=${debug.kind} basePc=${hex16(debug.basePc)} ` +
        `codeBytes=${debug.codeBytes} codeHash=${debug.codeHash} entries=${debug.entries.length}`,
    );
    for (const entry of debug.entries) {
      lines.push(
        `; debug #${entry.instruction} pc=${hex16(entry.pc)} line=${entry.line} ` +
          `file=${entry.file || "-"} function=${entry.function || "-"}: ${entry.text}`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

module.exports = {
  protocolSourceIdentity: protocolConstants.PROTOCOL_SOURCE_IDENTITY,
  isZbin,
  parseZbin,
  decodeZcp3Instruction,
  parseZbinWithDebug,
  validateZbinDebug,
  formatZbinText,
  formatZbinImage,
  formatZbinDebugText,
  formatZbinErrorMap,
  findDebugEntryAtPc,
  debugEntryAtPc,
  findDebugEntryForLine,
  debugEntryForLine,
  debugErrorLocationAtPc,
  zbinCodeHash,
  parseZbinDebug,
  formatZbinErrorLocation,
  validateString,
};
