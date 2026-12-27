#include "../src/Diagnostic.hpp"
#include "../src/image/Zbin.hpp"

#include <algorithm>
#include <array>
#include <bit>
#include <cstdint>
#include <iostream>
#include <limits>
#include <map>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

namespace {

int gChecks = 0;
int gFailures = 0;

void reportFailure(const std::string& name, const std::string& detail) {
  ++gFailures;
  std::cerr << "FAIL " << name << ": " << detail << "\n";
}

template <typename Fn>
void expectOk(const std::string& name, Fn&& fn) {
  ++gChecks;
  try {
    fn();
  } catch (const std::exception& error) {
    reportFailure(name, std::string("unexpected error: ") + error.what());
  } catch (...) {
    reportFailure(name, "unexpected non-std exception");
  }
}

template <typename Fn>
void expectFail(const std::string& name, Fn&& fn) {
  ++gChecks;
  try {
    fn();
    reportFailure(name, "expected rejection but accepted");
  } catch (const obr::Error& error) {
    if (error.what() == nullptr || *error.what() == '\0') {
      reportFailure(name, "rejected with empty diagnostic");
    }
  } catch (const std::exception& error) {
    reportFailure(name, std::string("wrong exception type: ") + error.what());
  } catch (...) {
    reportFailure(name, "wrong non-std exception type");
  }
}

void expectTrue(bool condition, const std::string& name, const std::string& detail = {}) {
  ++gChecks;
  if (!condition) reportFailure(name, detail.empty() ? "condition is false" : detail);
}

uint64_t bitPattern(int64_t value) {
  return std::bit_cast<uint64_t>(value);
}

uint16_t readU16(const std::vector<uint8_t>& bytes, std::size_t at) {
  return static_cast<uint16_t>(bytes[at]) |
         static_cast<uint16_t>(static_cast<uint16_t>(bytes[at + 1]) << 8);
}

uint64_t readU64(const std::vector<uint8_t>& bytes, std::size_t at) {
  uint64_t value = 0;
  for (int shift = 0; shift < 64; shift += 8) {
    value |= static_cast<uint64_t>(bytes[at + static_cast<std::size_t>(shift / 8)]) << shift;
  }
  return value;
}

void writeU16(std::vector<uint8_t>& bytes, std::size_t at, uint16_t value) {
  bytes[at] = static_cast<uint8_t>(value);
  bytes[at + 1] = static_cast<uint8_t>(value >> 8);
}

void writeU64(std::vector<uint8_t>& bytes, std::size_t at, uint64_t value) {
  for (int shift = 0; shift < 64; shift += 8) {
    bytes[at + static_cast<std::size_t>(shift / 8)] = static_cast<uint8_t>(value >> shift);
  }
}

void appendU64(std::vector<uint8_t>& bytes, uint64_t value) {
  for (int shift = 0; shift < 64; shift += 8) {
    bytes.push_back(static_cast<uint8_t>(value >> shift));
  }
}

std::vector<uint8_t> fromHex(const std::string& hex) {
  if (hex.size() % 2 != 0) throw std::runtime_error("odd hex length");
  std::vector<uint8_t> out;
  out.reserve(hex.size() / 2);
  auto nibble = [](char ch) -> int {
    if (ch >= '0' && ch <= '9') return ch - '0';
    if (ch >= 'a' && ch <= 'f') return ch - 'a' + 10;
    if (ch >= 'A' && ch <= 'F') return ch - 'A' + 10;
    throw std::runtime_error("bad hex digit");
  };
  for (std::size_t index = 0; index < hex.size(); index += 2) {
    out.push_back(static_cast<uint8_t>((nibble(hex[index]) << 4) | nibble(hex[index + 1])));
  }
  return out;
}

std::vector<uint8_t> lenPrefixed(const std::vector<uint8_t>& payload) {
  std::vector<uint8_t> out;
  appendU64(out, static_cast<uint64_t>(payload.size()));
  out.insert(out.end(), payload.begin(), payload.end());
  return out;
}

std::size_t directoryBase(std::size_t index) {
  return 64 + index * 48;
}

uint64_t sectionOffsetOf(const std::vector<uint8_t>& bytes, std::size_t index) {
  return readU64(bytes, directoryBase(index) + 8);
}

uint64_t sectionSizeOf(const std::vector<uint8_t>& bytes, std::size_t index) {
  return readU64(bytes, directoryBase(index) + 16);
}

/* 独立于库编码器的测试容器构造器，只做布局，不做语义校验。 */
struct RawSection {
  uint64_t type = 0;
  std::vector<uint8_t> data;
  uint64_t memorySize = 0;
  uint64_t alignment = 0;
  uint64_t rights = 0;
};

RawSection rawSec(uint64_t type, std::vector<uint8_t> data, uint64_t memorySize = 0,
                  uint64_t alignment = 0) {
  RawSection section;
  section.type = type;
  section.data = std::move(data);
  section.memorySize = memorySize == 0 ? section.data.size() : memorySize;
  section.alignment = alignment == 0 ? (type == 1 ? 16 : 1) : alignment;
  section.rights = obr::zbinSectionRights(type);
  return section;
}

std::vector<uint8_t> makeRawZbin(uint16_t kind, const std::vector<RawSection>& sections,
                                 uint64_t entry = 0, uint64_t stackBytes = 0) {
  const uint64_t count = sections.size();
  const uint64_t directoryEnd = 64 + count * 48;
  std::vector<uint64_t> offsets;
  offsets.reserve(sections.size());
  uint64_t cursor = directoryEnd;
  for (const RawSection& section : sections) {
    const uint64_t align = section.alignment;
    cursor = (cursor + align - 1) & ~(align - 1);
    offsets.push_back(cursor);
    cursor += section.data.size();
  }
  const uint64_t fileBytes = cursor;
  std::vector<uint8_t> out(static_cast<std::size_t>(fileBytes), 0);
  out[0] = 'Z';
  out[1] = 'B';
  out[2] = 'I';
  out[3] = 'N';
  writeU16(out, 4, 1);
  writeU16(out, 6, kind);
  writeU64(out, 8, fileBytes);
  writeU64(out, 16, entry);
  writeU64(out, 24, 64);
  writeU64(out, 32, count);
  writeU64(out, 40, stackBytes);
  writeU64(out, 48, 0);
  writeU64(out, 56, 0);
  for (std::size_t index = 0; index < sections.size(); index += 1) {
    const RawSection& section = sections[index];
    const std::size_t base = directoryBase(index);
    writeU64(out, base, section.type);
    writeU64(out, base + 8, offsets[index]);
    writeU64(out, base + 16, section.data.size());
    writeU64(out, base + 24, section.memorySize);
    writeU64(out, base + 32, section.alignment);
    writeU64(out, base + 40, section.rights);
    if (!section.data.empty()) {
      std::copy(section.data.begin(), section.data.end(),
                out.begin() + static_cast<std::ptrdiff_t>(offsets[index]));
    }
  }
  return out;
}

struct RawStrings {
  std::vector<uint8_t> bytes;
  std::vector<uint64_t> offsets;
};

RawStrings makeRawStrings(const std::vector<std::string>& names) {
  RawStrings out;
  for (const std::string& name : names) {
    out.offsets.push_back(static_cast<uint64_t>(out.bytes.size()));
    appendU64(out.bytes, static_cast<uint64_t>(name.size()));
    out.bytes.insert(out.bytes.end(), name.begin(), name.end());
  }
  return out;
}

using SymRow = std::array<uint64_t, 6>;
using RelRow = std::array<uint64_t, 5>;

std::vector<uint8_t> makeSymBytes(const std::vector<SymRow>& rows) {
  std::vector<uint8_t> out;
  for (const SymRow& row : rows) {
    for (uint64_t word : row) appendU64(out, word);
  }
  return out;
}

std::vector<uint8_t> makeRelBytes(const std::vector<RelRow>& rows) {
  std::vector<uint8_t> out;
  for (const RelRow& row : rows) {
    for (uint64_t word : row) appendU64(out, word);
  }
  return out;
}

std::vector<uint8_t> memberEntry(const std::string& name, const std::vector<uint8_t>& object) {
  std::vector<uint8_t> out;
  appendU64(out, static_cast<uint64_t>(name.size()));
  out.insert(out.end(), name.begin(), name.end());
  appendU64(out, static_cast<uint64_t>(object.size()));
  out.insert(out.end(), object.begin(), object.end());
  return out;
}

obr::ZbinImage makeMinimalExecutable() {
  obr::ZbinImage image;
  image.header.kind = static_cast<uint16_t>(obr::ZbinKind::Executable);
  image.header.stackBytes = 65536;
  std::vector<uint8_t> code(16, 0);
  code[0] = 0x28;
  code[1] = 0x00;
  image.sections.push_back(obr::makeZbinSection(1, std::move(code)));
  return image;
}

obr::ZbinImage makeRichExecutable() {
  obr::ZbinImage image;
  image.header.kind = static_cast<uint16_t>(obr::ZbinKind::Executable);
  image.header.entry = 16;
  image.header.stackBytes = 65536;
  std::vector<uint8_t> code(32, 0);
  code[0] = 0x28;
  code[16] = 0x28;
  image.sections.push_back(obr::makeZbinSection(1, std::move(code)));
  image.sections.push_back(obr::makeZbinSection(2, std::vector<uint8_t>(16, 0x5a), 0, 8));
  image.sections.push_back(obr::makeZbinSection(3, std::vector<uint8_t>(8, 0), 64));
  return image;
}

obr::ZbinImage makeDriver() {
  obr::ZbinImage image;
  image.header.kind = static_cast<uint16_t>(obr::ZbinKind::Driver);
  image.header.entry = 16;
  image.header.stackBytes = 8192;
  std::vector<uint8_t> code(32, 0);
  code[0] = 0x28;
  image.sections.push_back(obr::makeZbinSection(1, std::move(code)));
  return image;
}

obr::ZbinRelocation makeReloc(uint64_t section, uint64_t offset, uint64_t symbol, uint64_t kind,
                              int64_t addend) {
  obr::ZbinRelocation reloc;
  reloc.section = section;
  reloc.offset = offset;
  reloc.symbol = symbol;
  reloc.kind = kind;
  reloc.addend = addend;
  return reloc;
}

obr::ZbinSymbol makeSymbol(uint64_t nameOffset, uint64_t section, uint64_t offset, uint64_t size,
                           uint64_t binding, uint64_t module) {
  obr::ZbinSymbol symbol;
  symbol.nameOffset = nameOffset;
  symbol.section = section;
  symbol.offset = offset;
  symbol.size = size;
  symbol.binding = binding;
  symbol.module = module;
  return symbol;
}

obr::ZbinImage makeSharedLibrary() {
  const std::vector<std::string> names = {"init", "consts", "local_sym", "puts", "lib.io"};
  const obr::ZbinStringTable strings = obr::buildZbinStringTable(names);
  auto offsetOf = [&](const std::string& name) -> uint64_t {
    for (std::size_t index = 0; index < names.size(); index += 1) {
      if (names[index] == name) return strings.offsets[index];
    }
    throw std::runtime_error("missing string " + name);
  };
  std::vector<obr::ZbinSymbol> symbols;
  symbols.push_back(makeSymbol(offsetOf("init"), 0, 0, 16, 1, 0));
  symbols.push_back(makeSymbol(offsetOf("consts"), 1, 0, 8, 1, 0));
  symbols.push_back(makeSymbol(offsetOf("local_sym"), 1, 8, 8, 0, 0));
  symbols.push_back(makeSymbol(offsetOf("puts"), 0, 0, 0, 2, offsetOf("lib.io") + 1));
  std::vector<obr::ZbinRelocation> relocations;
  relocations.push_back(makeReloc(0, 0, 0, 1, 0));
  relocations.push_back(makeReloc(0, 8, 0, 2, -8));
  relocations.push_back(makeReloc(1, 0, 1, 1, 16));
  relocations.push_back(makeReloc(2, 0, 1, 2, 0));

  obr::ZbinImage image;
  image.header.kind = static_cast<uint16_t>(obr::ZbinKind::Shared);
  std::vector<uint8_t> code(32, 0);
  code[0] = 0x28;
  image.sections.push_back(obr::makeZbinSection(1, std::move(code)));
  image.sections.push_back(obr::makeZbinSection(2, std::vector<uint8_t>(16, 0x33), 0, 8));
  image.sections.push_back(obr::makeZbinSection(3, std::vector<uint8_t>(8, 0), 16));
  image.sections.push_back(obr::makeZbinSection(4, strings.bytes));
  image.sections.push_back(obr::makeZbinSection(5, obr::encodeZbinSymbolTable(symbols)));
  image.sections.push_back(obr::makeZbinSection(6, obr::encodeZbinRelocationTable(relocations)));
  return image;
}

obr::ZbinImage makeObject() {
  const std::vector<std::string> names = {"local_fn", "entry", "consts", "data_sym",
                                          "puts",     "lib.io", "static_sym"};
  const obr::ZbinStringTable strings = obr::buildZbinStringTable(names);
  auto offsetOf = [&](const std::string& name) -> uint64_t {
    for (std::size_t index = 0; index < names.size(); index += 1) {
      if (names[index] == name) return strings.offsets[index];
    }
    throw std::runtime_error("missing string " + name);
  };
  std::vector<obr::ZbinSymbol> symbols;
  symbols.push_back(makeSymbol(offsetOf("local_fn"), 0, 0, 16, 0, 0));
  symbols.push_back(makeSymbol(offsetOf("entry"), 0, 16, 16, 1, 0));
  symbols.push_back(makeSymbol(offsetOf("consts"), 1, 0, 8, 1, 0));
  symbols.push_back(makeSymbol(offsetOf("data_sym"), 2, 8, 8, 1, 0));
  symbols.push_back(makeSymbol(offsetOf("puts"), 0, 0, 0, 2, offsetOf("lib.io") + 1));
  symbols.push_back(makeSymbol(offsetOf("static_sym"), 0, 0, 0, 2, 0));
  std::vector<obr::ZbinRelocation> relocations;
  relocations.push_back(makeReloc(0, 0, 4, 1, 0));
  relocations.push_back(makeReloc(0, 8, 1, 2, -8));
  relocations.push_back(makeReloc(0, 16, 0, 1, 0));
  relocations.push_back(makeReloc(1, 0, 2, 1, 16));
  relocations.push_back(makeReloc(2, 0, 3, 2, -8));

  obr::ZbinImage image;
  image.header.kind = static_cast<uint16_t>(obr::ZbinKind::Object);
  std::vector<uint8_t> code(32, 0);
  code[0] = 0x28;
  image.sections.push_back(obr::makeZbinSection(1, std::move(code)));
  image.sections.push_back(obr::makeZbinSection(2, std::vector<uint8_t>(16, 0x44)));
  image.sections.push_back(obr::makeZbinSection(3, std::vector<uint8_t>(8, 0), 16));
  image.sections.push_back(obr::makeZbinSection(4, strings.bytes));
  image.sections.push_back(obr::makeZbinSection(5, obr::encodeZbinSymbolTable(symbols)));
  image.sections.push_back(obr::makeZbinSection(6, obr::encodeZbinRelocationTable(relocations)));
  return image;
}

obr::ZbinImage makeSimpleObject() {
  obr::ZbinImage image;
  image.header.kind = static_cast<uint16_t>(obr::ZbinKind::Object);
  std::vector<uint8_t> code(16, 0);
  code[0] = 0x28;
  image.sections.push_back(obr::makeZbinSection(1, std::move(code)));
  return image;
}

obr::ZbinImage makeArchive() {
  obr::ZbinArchiveMember first;
  first.name = "alpha.zlo";
  first.object = obr::encodeZbin(makeObject());
  obr::ZbinArchiveMember second;
  second.name = "\xCE\xB2" "eta.zlo";
  second.object = obr::encodeZbin(makeSimpleObject());
  const std::vector<uint8_t> members = obr::encodeZbinArchiveMembers({first, second});
  obr::ZbinImage image;
  image.header.kind = static_cast<uint16_t>(obr::ZbinKind::Archive);
  image.sections.push_back(obr::makeZbinSection(7, members));
  return image;
}

void testPositiveMinimalExecutable() {
  const std::string expectedHex =
      "5a42494e01000100800000000000000000000000000000004000000000000000010000000000000000000100000000000000000000000000000000000000000001000000000000007000000000000000100000000000000010000000000000001000000000000000050000000000000028000000000000000000000000000000";
  const std::vector<uint8_t> expected = fromHex(expectedHex);
  expectTrue(expected.size() == 128, "minimal vector is 128 B");

  const std::vector<uint8_t> encoded = obr::encodeZbin(makeMinimalExecutable());
  expectTrue(encoded == expected, "minimal executable encodes exact 128 B vector");
  expectTrue(encoded.size() == 128, "minimal executable byte length 128");
  expectTrue(obr::encodeZbin(makeMinimalExecutable()) == encoded, "minimal executable deterministic");

  expectOk("minimal executable parse exact vector", [&] {
    const obr::ZbinImage image = obr::parseZbinBytes(expected, "minimal");
    expectTrue(image.header.formatVersion == 1, "minimal formatVersion");
    expectTrue(image.header.kind == 1, "minimal kind=1");
    expectTrue(image.header.fileBytes == 128, "minimal fileBytes=128");
    expectTrue(image.header.entry == 0, "minimal entry=0");
    expectTrue(image.header.directory == 64, "minimal directory=64");
    expectTrue(image.header.count == 1, "minimal count=1");
    expectTrue(image.header.stackBytes == 65536, "minimal stackBytes=65536");
    expectTrue(image.header.flags == 0 && image.header.reserved == 0, "minimal flags/reserved zero");
    expectTrue(image.sections.size() == 1, "minimal one section");
    const obr::ZbinSection& code = image.sections[0];
    expectTrue(code.type == 1 && code.offset == 112 && code.fileSize == 16 && code.memorySize == 16 &&
                   code.alignment == 16 && code.rights == 5,
               "minimal CODE directory entry");
    expectTrue(code.data.size() == 16 && code.data[0] == 0x28 && code.data[1] == 0x00,
               "minimal CODE bytes halt+zeros");
    for (std::size_t index = 2; index < code.data.size(); index += 1) {
      expectTrue(code.data[index] == 0, "minimal CODE tail zero");
    }
    const std::vector<uint8_t> reencoded = obr::encodeZbin(image);
    expectTrue(reencoded == expected, "minimal parse/encode roundtrip");
  });
}

void testPositiveFiveKinds() {
  expectOk("rich executable roundtrip", [&] {
    const obr::ZbinImage source = makeRichExecutable();
    const std::vector<uint8_t> bytes = obr::encodeZbin(source);
    expectTrue(obr::encodeZbin(source) == bytes, "executable deterministic encode");
    const obr::ZbinImage image = obr::parseZbinBytes(bytes, "rich-executable");
    expectTrue(image.header.kind == 1, "executable kind");
    expectTrue(image.header.entry == 16 && image.header.stackBytes == 65536, "executable entry/stack");
    expectTrue(image.sections.size() == 3, "executable sections count");
    expectTrue(image.sections[0].type == 1 && image.sections[1].type == 2 && image.sections[2].type == 3,
               "executable section order");
    expectTrue(image.sections[2].fileSize == 8 && image.sections[2].memorySize == 64,
               "DATA zero-fill extension allowed");
    expectTrue(obr::encodeZbin(image) == bytes, "executable parse/encode roundtrip");
  });

  expectOk("driver roundtrip", [&] {
    const obr::ZbinImage source = makeDriver();
    const std::vector<uint8_t> bytes = obr::encodeZbin(source);
    expectTrue(obr::encodeZbin(source) == bytes, "driver deterministic encode");
    const obr::ZbinImage image = obr::parseZbinBytes(bytes, "driver");
    expectTrue(image.header.kind == 3, "driver kind");
    expectTrue(image.header.entry == 16 && image.header.stackBytes == 8192, "driver entry/stack");
    expectTrue(obr::encodeZbin(image) == bytes, "driver parse/encode roundtrip");
  });

  expectOk("shared library roundtrip", [&] {
    const obr::ZbinImage source = makeSharedLibrary();
    const std::vector<uint8_t> bytes = obr::encodeZbin(source);
    expectTrue(obr::encodeZbin(source) == bytes, "shared deterministic encode");
    const obr::ZbinImage image = obr::parseZbinBytes(bytes, "shared");
    expectTrue(image.header.kind == 2, "shared kind");
    expectTrue(image.header.entry == 0 && image.header.stackBytes == 0, "shared entry/stack zero");
    expectTrue(image.symbols.size() == 4, "shared symbols decoded");
    expectTrue(image.symbols[0].binding == 1 && image.symbols[1].binding == 1,
               "shared exports present");
    expectTrue(image.symbols[3].binding == 2 && image.symbols[3].moduleName == "lib.io",
               "shared import module decoded");
    expectTrue(image.relocations.size() == 4, "shared relocations decoded");
    expectTrue(image.relocations[1].kind == 2 && image.relocations[1].addend == -8,
               "shared relocation addend decoded");
    expectTrue(obr::encodeZbin(image) == bytes, "shared parse/encode roundtrip");
  });

  expectOk("object roundtrip", [&] {
    const obr::ZbinImage source = makeObject();
    const std::vector<uint8_t> bytes = obr::encodeZbin(source);
    expectTrue(obr::encodeZbin(source) == bytes, "object deterministic encode");
    const obr::ZbinImage image = obr::parseZbinBytes(bytes, "object");
    expectTrue(image.header.kind == 4, "object kind");
    expectTrue(image.header.entry == 0 && image.header.stackBytes == 0, "object entry/stack zero");
    expectTrue(image.symbols.size() == 6, "object symbols decoded");
    expectTrue(image.symbols[0].name == "local_fn" && image.symbols[0].binding == 0,
               "object local symbol name");
    expectTrue(image.symbols[1].name == "entry" && image.symbols[1].binding == 1,
               "object export symbol name");
    expectTrue(image.symbols[3].section == 2 && image.symbols[3].offset == 8 &&
                   image.symbols[3].size == 8,
               "object DATA zero-fill symbol accepted");
    expectTrue(image.symbols[4].moduleName == "lib.io", "object import module name decoded");
    expectTrue(image.symbols[5].module == 0 && image.symbols[5].moduleName.empty(),
               "object static unresolved import allowed");
    expectTrue(image.relocations.size() == 5, "object relocations decoded");
    expectTrue(image.relocations[0].kind == 1 && image.relocations[0].addend == 0,
               "object reloc kind=1 decoded");
    expectTrue(image.relocations[1].kind == 2 && image.relocations[1].addend == -8,
               "object reloc kind=2 negative addend decoded");
    expectTrue(obr::encodeZbin(image) == bytes, "object parse/encode roundtrip");
  });

  expectOk("archive roundtrip and reproducibility", [&] {
    const obr::ZbinImage source = makeArchive();
    const std::vector<uint8_t> bytes = obr::encodeZbin(source);
    expectTrue(obr::encodeZbin(source) == bytes, "archive deterministic encode");
    const obr::ZbinImage image = obr::parseZbinBytes(bytes, "archive");
    expectTrue(image.header.kind == 5, "archive kind");
    expectTrue(image.header.entry == 0 && image.header.stackBytes == 0, "archive entry/stack zero");
    expectTrue(image.sections.size() == 1 && image.sections[0].type == 7, "archive MEMBERS only");
    expectTrue(image.members.size() == 2, "archive members decoded");
    expectTrue(image.members[0].name == "alpha.zlo", "archive member 1 name");
    expectTrue(image.members[1].name == "\xCE\xB2" "eta.zlo", "archive member 2 UTF-8 name");
    expectTrue(image.members[0].object == obr::encodeZbin(makeObject()), "archive member 1 bytes");
    expectTrue(image.members[1].object == obr::encodeZbin(makeSimpleObject()), "archive member 2 bytes");
    expectTrue(obr::encodeZbin(image) == bytes, "archive parse/encode roundtrip");
    const obr::ZbinImage rebuilt = makeArchive();
    expectTrue(obr::encodeZbin(rebuilt) == bytes, "archive rebuild identical bytes");
  });

  expectOk("zero gaps accepted", [&] {
    auto bytes = makeRawZbin(1, {rawSec(1, std::vector<uint8_t>(16, 0), 0, 32)}, 0, 65536);
    const obr::ZbinImage image = obr::parseZbinBytes(bytes, "dir-gap");
    expectTrue(image.sections[0].offset == 128, "directory-to-section zero gap accepted");
    auto bytes2 = makeRawZbin(
        1, {rawSec(1, std::vector<uint8_t>(16, 0)), rawSec(2, std::vector<uint8_t>(16, 0), 0, 32)}, 0,
        65536);
    const obr::ZbinImage image2 = obr::parseZbinBytes(bytes2, "section-gap");
    expectTrue(image2.sections[0].offset == 160 && image2.sections[1].offset == 192,
               "section-to-section zero gap accepted");
  });
}

void testHeaderAndLayoutNegatives() {
  const std::vector<uint8_t> base = obr::encodeZbin(makeMinimalExecutable());
  const std::vector<uint8_t> rich = obr::encodeZbin(makeRichExecutable());
  const std::vector<uint8_t> driver = obr::encodeZbin(makeDriver());
  const std::vector<uint8_t> shared = obr::encodeZbin(makeSharedLibrary());
  const std::vector<uint8_t> object = obr::encodeZbin(makeObject());
  const std::vector<uint8_t> archive = obr::encodeZbin(makeArchive());

  auto expectBad = [&](const std::string& name, std::vector<uint8_t> bytes) {
    expectFail(name, [&] { (void)obr::parseZbinBytes(bytes, name); });
  };

  expectBad("header trunc 0", {});
  expectBad("header trunc 4", std::vector<uint8_t>(4, 0));
  expectBad("header trunc 63", std::vector<uint8_t>(base.begin(), base.begin() + 63));
  expectBad("header only 64 fixture", std::vector<uint8_t>(base.begin(), base.begin() + 64));

  {
    auto bytes = base;
    bytes[0] = 'X';
    expectBad("header magic", bytes);
  }
  {
    auto bytes = base;
    writeU16(bytes, 4, 0);
    expectBad("header version 0", bytes);
  }
  {
    auto bytes = base;
    writeU16(bytes, 4, 2);
    expectBad("header version 2", bytes);
  }
  {
    auto bytes = base;
    writeU16(bytes, 4, 65535);
    expectBad("header version 65535", bytes);
  }
  for (const uint16_t kind : {static_cast<uint16_t>(0), static_cast<uint16_t>(6),
                              static_cast<uint16_t>(9), static_cast<uint16_t>(65535)}) {
    auto bytes = base;
    writeU16(bytes, 6, kind);
    expectBad("header kind " + std::to_string(kind), bytes);
  }
  for (const uint64_t value :
       {static_cast<uint64_t>(0), static_cast<uint64_t>(127), static_cast<uint64_t>(129),
        std::numeric_limits<uint64_t>::max()}) {
    auto bytes = base;
    writeU64(bytes, 8, value);
    expectBad("header fileBytes " + std::to_string(value), bytes);
  }
  for (const uint64_t value :
       {static_cast<uint64_t>(0), static_cast<uint64_t>(63), static_cast<uint64_t>(65),
        static_cast<uint64_t>(128)}) {
    auto bytes = base;
    writeU64(bytes, 24, value);
    expectBad("header directory " + std::to_string(value), bytes);
  }
  for (const uint64_t value : {static_cast<uint64_t>(0), static_cast<uint64_t>(2),
                               std::numeric_limits<uint64_t>::max()}) {
    auto bytes = base;
    writeU64(bytes, 32, value);
    expectBad("header count " + std::to_string(value), bytes);
  }
  for (const uint64_t value : {static_cast<uint64_t>(1), std::numeric_limits<uint64_t>::max()}) {
    auto bytes = base;
    writeU64(bytes, 48, value);
    expectBad("header flags " + std::to_string(value), bytes);
  }
  {
    auto bytes = base;
    writeU64(bytes, 56, 1);
    expectBad("header reserved", bytes);
  }
  {
    auto bytes = base;
    bytes.push_back(0);
    expectBad("trailing byte fileBytes unchanged", bytes);
    writeU64(bytes, 8, static_cast<uint64_t>(bytes.size()));
    expectBad("trailing byte fileBytes updated", bytes);
  }
  {
    auto bytes = base;
    bytes.pop_back();
    expectBad("truncated last byte fileBytes unchanged", bytes);
    writeU64(bytes, 8, static_cast<uint64_t>(bytes.size()));
    expectBad("truncated last byte fileBytes updated", bytes);
  }
  {
    auto bytes = base;
    bytes.resize(100);
    writeU64(bytes, 8, 100);
    expectBad("truncated directory", bytes);
  }

  for (const uint64_t type : {static_cast<uint64_t>(0), static_cast<uint64_t>(8),
                              std::numeric_limits<uint64_t>::max()}) {
    auto bytes = base;
    writeU64(bytes, directoryBase(0), type);
    expectBad("directory unknown type " + std::to_string(type), bytes);
  }
  {
    auto bytes = base;
    writeU64(bytes, directoryBase(0), 7);
    writeU64(bytes, directoryBase(0) + 40, 1);
    expectBad("non-archive MEMBERS type", bytes);
  }
  for (const uint64_t value :
       {static_cast<uint64_t>(96), static_cast<uint64_t>(113), static_cast<uint64_t>(128),
        std::numeric_limits<uint64_t>::max()}) {
    auto bytes = base;
    writeU64(bytes, directoryBase(0) + 8, value);
    expectBad("section offset " + std::to_string(value), bytes);
  }
  for (const uint64_t value :
       {static_cast<uint64_t>(0), static_cast<uint64_t>(8), static_cast<uint64_t>(24),
        std::numeric_limits<uint64_t>::max()}) {
    auto bytes = base;
    writeU64(bytes, directoryBase(0) + 16, value);
    expectBad("CODE fileSize " + std::to_string(value), bytes);
  }
  for (const uint64_t value :
       {static_cast<uint64_t>(0), static_cast<uint64_t>(15), static_cast<uint64_t>(32),
        std::numeric_limits<uint64_t>::max()}) {
    auto bytes = base;
    writeU64(bytes, directoryBase(0) + 24, value);
    expectBad("CODE memorySize " + std::to_string(value), bytes);
  }
  for (const uint64_t value : {static_cast<uint64_t>(0), static_cast<uint64_t>(3),
                               static_cast<uint64_t>(8), static_cast<uint64_t>(24),
                               static_cast<uint64_t>(32), std::numeric_limits<uint64_t>::max()}) {
    auto bytes = base;
    writeU64(bytes, directoryBase(0) + 32, value);
    expectBad("CODE alignment " + std::to_string(value), bytes);
  }
  for (const uint64_t rights : {static_cast<uint64_t>(0), static_cast<uint64_t>(1),
                                static_cast<uint64_t>(4), static_cast<uint64_t>(6),
                                static_cast<uint64_t>(7), static_cast<uint64_t>(31),
                                static_cast<uint64_t>(37)}) {
    auto bytes = base;
    writeU64(bytes, directoryBase(0) + 40, rights);
    expectBad("CODE rights " + std::to_string(rights), bytes);
  }
  {
    auto bytes = rich;
    writeU64(bytes, directoryBase(1) + 40, 3);
    expectBad("RO writable rights", bytes);
    writeU64(bytes, directoryBase(1) + 40, 0);
    expectBad("RO zero rights", bytes);
    writeU64(bytes, directoryBase(1) + 24, 32);
    expectBad("RO zero-fill extension", bytes);
  }
  {
    auto bytes = rich;
    writeU64(bytes, directoryBase(2) + 40, 5);
    expectBad("DATA executable rights", bytes);
    writeU64(bytes, directoryBase(2) + 40, 7);
    expectBad("DATA writable executable rights", bytes);
    writeU64(bytes, directoryBase(2) + 24, 4);
    expectBad("DATA memorySize smaller than fileSize", bytes);
  }

  for (const uint64_t entry : {static_cast<uint64_t>(8), static_cast<uint64_t>(16),
                               static_cast<uint64_t>(112), std::numeric_limits<uint64_t>::max()}) {
    auto bytes = base;
    writeU64(bytes, 16, entry);
    expectBad("executable entry " + std::to_string(entry), bytes);
  }
  for (const uint64_t stack : {static_cast<uint64_t>(0), static_cast<uint64_t>(1),
                               static_cast<uint64_t>(8), static_cast<uint64_t>(17),
                               static_cast<uint64_t>(65535)}) {
    auto bytes = base;
    writeU64(bytes, 40, stack);
    expectBad("executable stack " + std::to_string(stack), bytes);
  }
  {
    auto bytes = base;
    writeU16(bytes, 6, 5);
    expectBad("minimal kind changed to archive", bytes);
  }
  for (const uint64_t entry : {static_cast<uint64_t>(4), static_cast<uint64_t>(32),
                               std::numeric_limits<uint64_t>::max()}) {
    auto bytes = driver;
    writeU64(bytes, 16, entry);
    expectBad("driver entry " + std::to_string(entry), bytes);
  }
  for (const uint64_t stack : {static_cast<uint64_t>(0), static_cast<uint64_t>(8),
                               static_cast<uint64_t>(17)}) {
    auto bytes = driver;
    writeU64(bytes, 40, stack);
    expectBad("driver stack " + std::to_string(stack), bytes);
  }
  auto expectNonExecEntryStackZero = [&](const std::string& label, const std::vector<uint8_t>& bytes) {
    {
      auto mutatedBytes = bytes;
      writeU64(mutatedBytes, 16, 16);
      expectBad(label + " nonzero entry", mutatedBytes);
    }
    {
      auto mutatedBytes = bytes;
      writeU64(mutatedBytes, 40, 16);
      expectBad(label + " nonzero stack", mutatedBytes);
    }
  };
  expectNonExecEntryStackZero("shared", shared);
  expectNonExecEntryStackZero("object", object);
  expectNonExecEntryStackZero("archive", archive);

  {
    auto bytes = base;
    writeU64(bytes, 16, 8);
    writeU64(bytes, 40, 65536);
    expectBad("minimal tampered entry unaligned", bytes);
  }

  {
    auto zeroGap = makeRawZbin(1, {rawSec(1, std::vector<uint8_t>(16, 0), 0, 32)}, 0, 65536);
    expectOk("raw dir gap baseline", [&] { (void)obr::parseZbinBytes(zeroGap, "dir-gap-baseline"); });
    auto bytes = zeroGap;
    bytes[112] = 1;
    expectBad("nonzero directory-to-section gap", bytes);
  }
  {
    auto zeroGap = makeRawZbin(
        1, {rawSec(1, std::vector<uint8_t>(16, 0)), rawSec(2, std::vector<uint8_t>(16, 0), 0, 32)}, 0,
        65536);
    expectOk("raw section gap baseline", [&] { (void)obr::parseZbinBytes(zeroGap, "gap-baseline"); });
    auto bytes = zeroGap;
    bytes[176] = 1;
    expectBad("nonzero section gap", bytes);
  }
  {
    auto bytes = makeRawZbin(1,
                             {rawSec(2, std::vector<uint8_t>(16, 0)),
                              rawSec(1, std::vector<uint8_t>(16, 0))},
                             0, 65536);
    expectBad("sections unsorted", bytes);
  }
  {
    auto bytes = makeRawZbin(1,
                             {rawSec(1, std::vector<uint8_t>(16, 0)),
                              rawSec(1, std::vector<uint8_t>(16, 0))},
                             0, 65536);
    expectBad("sections duplicate type", bytes);
  }
  {
    auto bytes = makeRawZbin(1,
                             {rawSec(1, std::vector<uint8_t>(16, 0)),
                              rawSec(2, std::vector<uint8_t>(8, 0))},
                             0, 65536);
    writeU64(bytes, directoryBase(1) + 8, sectionOffsetOf(bytes, 0));
    expectBad("sections overlap", bytes);
  }
  {
    auto bytes = makeRawZbin(1,
                             {rawSec(1, std::vector<uint8_t>(16, 0)),
                              rawSec(2, std::vector<uint8_t>(8, 0), 0, 8)},
                             0, 65536);
    const uint64_t roOffset = sectionOffsetOf(bytes, 1);
    writeU64(bytes, directoryBase(1) + 8, roOffset + 1);
    expectBad("section offset unaligned", bytes);
  }
  {
    auto bytes = makeRawZbin(1, {rawSec(1, std::vector<uint8_t>(16, 0))}, 0, 65536);
    writeU64(bytes, directoryBase(0) + 8, 96);
    expectBad("first section before directory end", bytes);
  }
  {
    auto bytes = makeRawZbin(1,
                             {rawSec(1, std::vector<uint8_t>(16, 0)),
                              rawSec(2, std::vector<uint8_t>(8, 0))},
                             0, 65536);
    writeU64(bytes, directoryBase(1) + 8, std::numeric_limits<uint64_t>::max() - 7);
    expectBad("section offset wrap", bytes);
  }
  {
    auto bytes = rich;
    writeU64(bytes, directoryBase(0) + 8, std::numeric_limits<uint64_t>::max() - 15);
    expectBad("CODE offset near u64 max", bytes);
  }
  {
    auto bytes = makeRawZbin(1,
                             {rawSec(1, std::vector<uint8_t>(16, 0)),
                              rawSec(2, std::vector<uint8_t>(8, 0))},
                             0, 65536);
    writeU64(bytes, directoryBase(1) + 16, std::numeric_limits<uint64_t>::max());
    expectBad("section fileSize wrap", bytes);
  }
  {
    auto bytes = makeRawZbin(1,
                             {rawSec(1, std::vector<uint8_t>(16, 0)),
                              rawSec(2, std::vector<uint8_t>(0, 0))},
                             0, 65536);
    expectBad("empty section", bytes);
  }
  {
    auto bytes = makeRawZbin(1, {rawSec(8, std::vector<uint8_t>(1, 0))}, 0, 65536);
    writeU64(bytes, directoryBase(0) + 40, 1);
    expectBad("unknown section type raw", bytes);
  }

  expectFail("encode rejects unsorted sections", [&] {
    obr::ZbinImage image = makeRichExecutable();
    std::swap(image.sections[0], image.sections[1]);
    (void)obr::encodeZbin(image);
  });
  expectFail("encode rejects bad rights", [&] {
    obr::ZbinImage image = makeMinimalExecutable();
    image.sections[0].rights = 7;
    (void)obr::encodeZbin(image);
  });
  expectFail("encode rejects CODE alignment 8", [&] {
    obr::ZbinImage image = makeMinimalExecutable();
    image.sections[0] = obr::makeZbinSection(1, std::vector<uint8_t>(16, 0), 0, 8);
    (void)obr::encodeZbin(image);
  });
  expectFail("encode rejects non-DATA extension", [&] {
    obr::ZbinImage image = makeRichExecutable();
    image.sections[1].memorySize = 32;
    (void)obr::encodeZbin(image);
  });
  expectFail("encode rejects shared missing exports", [&] {
    obr::ZbinImage image;
    image.header.kind = static_cast<uint16_t>(obr::ZbinKind::Shared);
    image.sections.push_back(obr::makeZbinSection(1, std::vector<uint8_t>(16, 0)));
    (void)obr::encodeZbin(image);
  });
}

void testObjectNegatives() {
  const std::vector<std::string> names = {"local_fn", "entry", "consts", "data_sym",
                                          "puts",     "lib.io", "static_sym"};
  const RawStrings strings = makeRawStrings(names);
  const std::vector<SymRow> symRows = {
      {strings.offsets[0], 0, 0, 16, 0, 0},
      {strings.offsets[1], 0, 16, 16, 1, 0},
      {strings.offsets[2], 1, 0, 8, 1, 0},
      {strings.offsets[3], 2, 8, 8, 1, 0},
      {strings.offsets[4], 0, 0, 0, 2, strings.offsets[5] + 1},
      {strings.offsets[6], 0, 0, 0, 2, 0},
  };
  const std::vector<RelRow> relRows = {
      {0, 0, 4, 1, 0},
      {0, 8, 1, 2, bitPattern(-8)},
      {0, 16, 0, 1, 0},
      {1, 0, 2, 1, 16},
      {2, 0, 3, 2, bitPattern(-8)},
  };
  const std::vector<uint8_t> baseObj = makeRawZbin(
      4, {rawSec(1, std::vector<uint8_t>(32, 0)), rawSec(2, std::vector<uint8_t>(16, 0)),
          rawSec(3, std::vector<uint8_t>(8, 0), 16), rawSec(4, strings.bytes),
          rawSec(5, makeSymBytes(symRows)), rawSec(6, makeRelBytes(relRows))});
  expectOk("raw object baseline parses", [&] {
    const obr::ZbinImage image = obr::parseZbinBytes(baseObj, "raw-object");
    expectTrue(image.symbols.size() == 6, "raw object symbols");
    expectTrue(image.relocations.size() == 5, "raw object relocations");
    expectTrue(image.relocations[1].addend == -8 && image.relocations[4].addend == -8,
               "raw object negative addends");
  });
  const std::size_t symOff = static_cast<std::size_t>(sectionOffsetOf(baseObj, 4));
  const std::size_t relOff = static_cast<std::size_t>(sectionOffsetOf(baseObj, 5));

  const std::vector<uint8_t> code16(16, 0);
  const std::vector<uint8_t> strA = makeRawStrings({"a"}).bytes;
  const std::vector<uint8_t> oneLocalSym = makeSymBytes({{0, 0, 0, 16, 0, 0}});
  const std::vector<uint8_t> oneRel = makeRelBytes({{0, 0, 0, 1, 0}});

  expectOk("object STR+SYM baseline parses", [&] {
    const auto bytes = makeRawZbin(
        4, {rawSec(1, code16), rawSec(4, strA), rawSec(5, oneLocalSym)});
    (void)obr::parseZbinBytes(bytes, "str-sym-baseline");
  });
  expectFail("object STR without SYM", [&] {
    const auto bytes = makeRawZbin(4, {rawSec(1, code16), rawSec(4, strA)});
    (void)obr::parseZbinBytes(bytes, "str-without-sym");
  });
  expectFail("object SYM without STR", [&] {
    const auto bytes = makeRawZbin(4, {rawSec(1, code16), rawSec(5, oneLocalSym)});
    (void)obr::parseZbinBytes(bytes, "sym-without-str");
  });
  expectFail("object REL without SYM", [&] {
    const auto bytes = makeRawZbin(4, {rawSec(1, code16), rawSec(6, oneRel)});
    (void)obr::parseZbinBytes(bytes, "rel-without-sym");
  });
  expectFail("object REL with STR but without SYM", [&] {
    const auto bytes = makeRawZbin(4, {rawSec(1, code16), rawSec(4, strA), rawSec(6, oneRel)});
    (void)obr::parseZbinBytes(bytes, "rel-with-str-no-sym");
  });

  auto expectBadStr = [&](const std::string& name, std::vector<uint8_t> strBytes) {
    expectFail(name, [&] {
      std::vector<RawSection> sections;
      sections.push_back(rawSec(1, code16));
      sections.push_back(rawSec(4, strBytes));
      sections.push_back(rawSec(5, oneLocalSym));
      const auto bytes = makeRawZbin(4, sections);
      (void)obr::parseZbinBytes(bytes, name);
    });
  };
  expectBadStr("STR empty section", {});
  expectBadStr("STR truncated length word", std::vector<uint8_t>{0, 1, 2});
  {
    std::vector<uint8_t> data;
    appendU64(data, 0);
    expectBadStr("STR zero-length name", data);
  }
  {
    std::vector<uint8_t> data;
    appendU64(data, 5);
    data.push_back('a');
    data.push_back('b');
    expectBadStr("STR truncated payload", data);
  }
  {
    std::vector<uint8_t> data;
    appendU64(data, 3);
    data.push_back('a');
    data.push_back(0);
    data.push_back('b');
    expectBadStr("STR NUL name", data);
  }
  {
    std::vector<uint8_t> data;
    appendU64(data, 2);
    data.push_back(0xC0);
    data.push_back(0x80);
    expectBadStr("STR overlong UTF-8", data);
  }
  {
    std::vector<uint8_t> data;
    appendU64(data, 2);
    data.push_back(0xE4);
    data.push_back(0xB8);
    expectBadStr("STR truncated UTF-8", data);
  }
  {
    std::vector<uint8_t> data;
    appendU64(data, 3);
    data.push_back(0xED);
    data.push_back(0xA0);
    data.push_back(0x80);
    expectBadStr("STR surrogate UTF-8", data);
  }
  {
    std::vector<uint8_t> data;
    appendU64(data, 4);
    data.push_back(0xF4);
    data.push_back(0x90);
    data.push_back(0x80);
    data.push_back(0x80);
    expectBadStr("STR out-of-range UTF-8", data);
  }
  {
    std::vector<uint8_t> data = strA;
    data.insert(data.end(), {0, 0, 0, 0});
    expectBadStr("STR trailing short bytes", data);
  }
  {
    std::vector<uint8_t> data = strA;
    appendU64(data, 0);
    expectBadStr("STR trailing zero-length string", data);
  }

  expectFail("SYM 47-byte truncated table", [&] {
    const auto bytes = makeRawZbin(
        4, {rawSec(1, code16), rawSec(4, strA), rawSec(5, std::vector<uint8_t>(47, 0))});
    (void)obr::parseZbinBytes(bytes, "sym-truncated");
  });
  expectFail("SYM 49-byte table", [&] {
    const auto bytes = makeRawZbin(
        4, {rawSec(1, code16), rawSec(4, strA), rawSec(5, std::vector<uint8_t>(49, 0))});
    (void)obr::parseZbinBytes(bytes, "sym-49");
  });
  expectFail("SYM empty section", [&] {
    const auto bytes = makeRawZbin(
        4, {rawSec(1, code16), rawSec(4, strA), rawSec(5, std::vector<uint8_t>())});
    (void)obr::parseZbinBytes(bytes, "sym-empty");
  });

  auto symMutation = [&](const std::string& name, std::size_t row, std::size_t field,
                         uint64_t value) {
    expectFail(name, [&] {
      auto bytes = baseObj;
      writeU64(bytes, symOff + row * 48 + field * 8, value);
      (void)obr::parseZbinBytes(bytes, name);
    });
  };
  symMutation("SYM name offset middle", 0, 0, 1);
  symMutation("SYM name offset out of range", 0, 0, std::numeric_limits<uint64_t>::max());
  symMutation("SYM section index out of range", 0, 1, 6);
  symMutation("SYM definition in STR", 0, 1, 3);
  symMutation("SYM definition in SYM", 0, 1, 4);
  symMutation("SYM definition in REL", 0, 1, 5);
  symMutation("SYM binding invalid", 0, 4, 3);
  symMutation("SYM binding huge", 0, 4, std::numeric_limits<uint64_t>::max());
  symMutation("SYM definition size zero", 0, 3, 0);
  symMutation("SYM definition range beyond CODE", 0, 3, 48);
  symMutation("SYM definition offset at CODE end", 0, 2, 32);
  symMutation("SYM definition offset near max", 0, 2, std::numeric_limits<uint64_t>::max() - 15);
  symMutation("SYM definition module nonzero", 0, 5, 1);
  symMutation("SYM CODE offset unaligned", 0, 2, 4);
  symMutation("SYM CODE size not multiple", 0, 3, 8);
  symMutation("SYM import section nonzero", 4, 1, 1);
  symMutation("SYM import offset nonzero", 4, 2, 1);
  symMutation("SYM import size nonzero", 4, 3, 1);
  symMutation("SYM import module not string start", 4, 5, 2);
  symMutation("SYM import module offset out of range", 4, 5, std::numeric_limits<uint64_t>::max());

  expectFail("SYM duplicate exports", [&] {
    const RawStrings dupStr = makeRawStrings({"dup"});
    const std::vector<SymRow> rows = {
        {dupStr.offsets[0], 0, 0, 16, 1, 0},
        {dupStr.offsets[0], 0, 16, 16, 1, 0},
    };
    const auto bytes = makeRawZbin(
        4, {rawSec(1, std::vector<uint8_t>(32, 0)), rawSec(4, dupStr.bytes),
            rawSec(5, makeSymBytes(rows))});
    (void)obr::parseZbinBytes(bytes, "dup-export");
  });
  expectFail("SYM import module name grammar", [&] {
    const RawStrings modStr = makeRawStrings({"exp", "puts", "bad-name"});
    const std::vector<SymRow> rows = {
        {modStr.offsets[0], 0, 0, 16, 1, 0},
        {modStr.offsets[1], 0, 0, 0, 2, modStr.offsets[2] + 1},
    };
    const auto bytes = makeRawZbin(
        4, {rawSec(1, code16), rawSec(4, modStr.bytes), rawSec(5, makeSymBytes(rows))});
    (void)obr::parseZbinBytes(bytes, "bad-module-name");
  });

  {
    const RawStrings expStr = makeRawStrings({"exp"});
    const std::vector<SymRow> exportRow = {{expStr.offsets[0], 0, 0, 16, 1, 0}};
    expectOk("raw shared export baseline", [&] {
      const auto bytes = makeRawZbin(2, {rawSec(1, code16), rawSec(4, expStr.bytes),
                                         rawSec(5, makeSymBytes(exportRow))});
      (void)obr::parseZbinBytes(bytes, "shared-raw");
    });
    expectFail("shared missing symbol table", [&] {
      const auto bytes = makeRawZbin(2, {rawSec(1, code16)});
      (void)obr::parseZbinBytes(bytes, "shared-no-sym");
    });
    expectFail("shared local only no export", [&] {
      const std::vector<SymRow> rows = {{expStr.offsets[0], 0, 0, 16, 0, 0}};
      const auto bytes = makeRawZbin(2, {rawSec(1, code16), rawSec(4, expStr.bytes),
                                         rawSec(5, makeSymBytes(rows))});
      (void)obr::parseZbinBytes(bytes, "shared-local-only");
    });
    expectFail("shared import only no export", [&] {
      const RawStrings impStr = makeRawStrings({"puts", "lib.io"});
      const std::vector<SymRow> rows = {
          {impStr.offsets[0], 0, 0, 0, 2, impStr.offsets[1] + 1}};
      const auto bytes = makeRawZbin(2, {rawSec(1, code16), rawSec(4, impStr.bytes),
                                         rawSec(5, makeSymBytes(rows))});
      (void)obr::parseZbinBytes(bytes, "shared-import-only");
    });
    expectFail("shared unresolved strong import module=0", [&] {
      const RawStrings impStr = makeRawStrings({"exp", "puts"});
      const std::vector<SymRow> rows = {
          {impStr.offsets[0], 0, 0, 16, 1, 0},
          {impStr.offsets[1], 0, 0, 0, 2, 0},
      };
      const auto bytes = makeRawZbin(2, {rawSec(1, code16), rawSec(4, impStr.bytes),
                                         rawSec(5, makeSymBytes(rows))});
      (void)obr::parseZbinBytes(bytes, "shared-unresolved");
    });
    expectFail("executable unresolved strong import module=0", [&] {
      const RawStrings impStr = makeRawStrings({"puts"});
      const std::vector<SymRow> rows = {{impStr.offsets[0], 0, 0, 0, 2, 0}};
      const auto bytes = makeRawZbin(
          1, {rawSec(1, code16), rawSec(4, impStr.bytes), rawSec(5, makeSymBytes(rows))}, 0, 65536);
      (void)obr::parseZbinBytes(bytes, "exec-unresolved");
    });
    expectFail("driver unresolved strong import module=0", [&] {
      const RawStrings impStr = makeRawStrings({"puts"});
      const std::vector<SymRow> rows = {{impStr.offsets[0], 0, 0, 0, 2, 0}};
      const auto bytes = makeRawZbin(
          3, {rawSec(1, code16), rawSec(4, impStr.bytes), rawSec(5, makeSymBytes(rows))}, 0, 4096);
      (void)obr::parseZbinBytes(bytes, "driver-unresolved");
    });
  }

  auto relMutation = [&](const std::string& name, std::size_t row, std::size_t field,
                         uint64_t value) {
    expectFail(name, [&] {
      auto bytes = baseObj;
      writeU64(bytes, relOff + row * 40 + field * 8, value);
      (void)obr::parseZbinBytes(bytes, name);
    });
  };
  relMutation("REL kind 0", 0, 3, 0);
  relMutation("REL kind 3", 0, 3, 3);
  relMutation("REL kind huge", 0, 3, std::numeric_limits<uint64_t>::max());
  relMutation("REL section index out of range", 0, 0, 6);
  relMutation("REL target STR", 0, 0, 3);
  relMutation("REL target SYM", 0, 0, 4);
  relMutation("REL target REL", 0, 0, 5);
  relMutation("REL offset unaligned 1", 0, 1, 1);
  relMutation("REL offset unaligned 4", 0, 1, 4);
  relMutation("REL offset at CODE end", 0, 1, 32);
  relMutation("REL offset near max", 0, 1, std::numeric_limits<uint64_t>::max() - 7);
  relMutation("REL symbol index out of range", 0, 2, 6);
  relMutation("REL symbol index huge", 0, 2, std::numeric_limits<uint64_t>::max());
  relMutation("REL offset not ascending", 0, 1, 24);
  relMutation("REL section not ascending", 0, 0, 1);
  relMutation("REL duplicate offset overlap", 1, 1, 0);

  expectFail("REL 39-byte truncated table", [&] {
    const auto bytes = makeRawZbin(
        4, {rawSec(1, code16), rawSec(4, strA), rawSec(5, oneLocalSym),
            rawSec(6, std::vector<uint8_t>(39, 0))});
    (void)obr::parseZbinBytes(bytes, "rel-39");
  });
  expectFail("REL 1-byte truncated table", [&] {
    const auto bytes = makeRawZbin(
        4, {rawSec(1, code16), rawSec(4, strA), rawSec(5, oneLocalSym),
            rawSec(6, std::vector<uint8_t>(1, 0))});
    (void)obr::parseZbinBytes(bytes, "rel-1");
  });
  expectFail("REL empty section", [&] {
    const auto bytes = makeRawZbin(
        4, {rawSec(1, code16), rawSec(4, strA), rawSec(5, oneLocalSym),
            rawSec(6, std::vector<uint8_t>())});
    (void)obr::parseZbinBytes(bytes, "rel-empty");
  });
}

void testRelocationApply() {
  auto expectValue = [&](const std::string& name, uint64_t kind, uint64_t symbolAddress,
                         int64_t addend, uint64_t patchEnd, uint64_t expected) {
    expectOk(name, [&] {
      const uint64_t actual = obr::zbinApplyRelocation(kind, symbolAddress, addend, patchEnd);
      expectTrue(actual == expected, name,
                 "expected " + std::to_string(expected) + " got " + std::to_string(actual));
    });
  };
  auto expectOverflow = [&](const std::string& name, uint64_t kind, uint64_t symbolAddress,
                            int64_t addend, uint64_t patchEnd) {
    expectFail(name, [&] { (void)obr::zbinApplyRelocation(kind, symbolAddress, addend, patchEnd); });
  };
  const uint64_t maxU64 = std::numeric_limits<uint64_t>::max();
  const uint64_t maxI64 = static_cast<uint64_t>(std::numeric_limits<int64_t>::max());
  const uint64_t minI64Bits = static_cast<uint64_t>(std::numeric_limits<int64_t>::min());

  expectValue("reloc kind1 add", 1, 100, 50, 0, 150);
  expectValue("reloc kind1 sub", 1, 100, -50, 0, 50);
  expectValue("reloc kind1 to zero", 1, 100, -100, 0, 0);
  expectValue("reloc kind1 max", 1, maxU64 - 10, 10, 0, maxU64);
  expectValue("reloc kind1 int64 min", 1, 1ULL << 63, std::numeric_limits<int64_t>::min(), 0, 0);
  expectValue("reloc kind2 negative", 2, 100, 0, 108, bitPattern(-8));
  expectValue("reloc kind2 zero", 2, 108, 0, 108, 0);
  expectValue("reloc kind2 addend", 2, 100, -10, 108, bitPattern(-18));
  expectValue("reloc kind2 int64 max", 2, maxI64, 0, 0, maxI64);
  expectValue("reloc kind2 int64 min", 2, 0, std::numeric_limits<int64_t>::min(), 0, minI64Bits);
  expectValue("reloc kind2 around zero", 2, 100, 8, 108, 0);
  expectValue("reloc kind2 positive", 2, 200, -10, 108, 82);

  expectOverflow("reloc kind1 underflow", 1, 100, -101, 0);
  expectOverflow("reloc kind1 int64 min underflow", 1, 0, std::numeric_limits<int64_t>::min(), 0);
  expectOverflow("reloc kind1 overflow", 1, maxU64, 1, 0);
  expectOverflow("reloc kind2 low overflow", 2, 0, std::numeric_limits<int64_t>::min(), 1);
  expectOverflow("reloc kind2 high overflow", 2, maxU64, std::numeric_limits<int64_t>::max(), 0);
  expectOverflow("reloc kind2 huge negative", 2, 0, 0, maxU64);
  expectOverflow("reloc unknown kind 0", 0, 100, 0, 0);
  expectOverflow("reloc unknown kind 3", 3, 100, 0, 0);
}

void testArchiveNegatives() {
  const std::vector<uint8_t> objectBytes = obr::encodeZbin(makeObject());
  const std::vector<uint8_t> simpleObjectBytes = obr::encodeZbin(makeSimpleObject());
  const std::vector<uint8_t> execBytes = obr::encodeZbin(makeMinimalExecutable());
  const std::vector<uint8_t> sharedBytes = obr::encodeZbin(makeSharedLibrary());
  const std::vector<uint8_t> archiveBytes = obr::encodeZbin(makeArchive());
  const std::vector<uint8_t> goodEntry = memberEntry("ok.zlo", objectBytes);

  auto rawArchive = [&](const std::vector<uint8_t>& membersData) {
    return makeRawZbin(5, {rawSec(7, membersData)});
  };
  auto expectBadArchive = [&](const std::string& name, const std::vector<uint8_t>& membersData) {
    expectFail(name, [&] {
      const auto bytes = rawArchive(membersData);
      (void)obr::parseZbinBytes(bytes, name);
    });
  };

  expectOk("raw archive baseline", [&] {
    const auto bytes = rawArchive(goodEntry);
    const obr::ZbinImage image = obr::parseZbinBytes(bytes, "raw-archive");
    expectTrue(image.members.size() == 1 && image.members[0].name == "ok.zlo",
               "raw archive member parsed");
  });

  expectFail("archive empty MEMBERS section", [&] {
    const auto bytes = makeRawZbin(5, {rawSec(7, std::vector<uint8_t>())});
    (void)obr::parseZbinBytes(bytes, "archive-empty-members");
  });
  expectBadArchive("archive truncated name length", {0, 1, 2, 3, 4});
  {
    std::vector<uint8_t> data;
    appendU64(data, 0);
    expectBadArchive("archive empty member name", data);
  }
  {
    std::vector<uint8_t> data;
    appendU64(data, 100);
    data.push_back('a');
    expectBadArchive("archive member name overrun", data);
  }
  {
    std::vector<uint8_t> data;
    appendU64(data, 3);
    data.insert(data.end(), {'a', 0, 'b'});
    appendU64(data, objectBytes.size());
    data.insert(data.end(), objectBytes.begin(), objectBytes.end());
    expectBadArchive("archive member name NUL", data);
  }
  expectBadArchive("archive member name slash", memberEntry("dir/name.zlo", objectBytes));
  expectBadArchive("archive member name UTF-8 invalid",
                   memberEntry(std::string("\xC0\x80", 2), objectBytes));
  expectBadArchive("archive duplicate member name", [&] {
    std::vector<uint8_t> data = memberEntry("same.zlo", objectBytes);
    const auto second = memberEntry("same.zlo", simpleObjectBytes);
    data.insert(data.end(), second.begin(), second.end());
    return data;
  }());
  {
    std::vector<uint8_t> data;
    appendU64(data, 1);
    data.push_back('a');
    data.insert(data.end(), {0, 0, 0, 0});
    expectBadArchive("archive truncated object length", data);
  }
  {
    std::vector<uint8_t> data;
    appendU64(data, 1);
    data.push_back('a');
    appendU64(data, 0);
    expectBadArchive("archive zero object length", data);
  }
  {
    std::vector<uint8_t> data;
    appendU64(data, 1);
    data.push_back('a');
    appendU64(data, objectBytes.size() + 8);
    data.insert(data.end(), objectBytes.begin(), objectBytes.end());
    expectBadArchive("archive object length overrun", data);
  }
  expectBadArchive("archive member not ZBIN", memberEntry("zeros.zlo", std::vector<uint8_t>(64, 0)));
  {
    std::vector<uint8_t> badMagic = objectBytes;
    badMagic[0] = 'X';
    expectBadArchive("archive member bad object magic", memberEntry("magic.zlo", badMagic));
  }
  expectBadArchive("archive nested archive", memberEntry("nested.zla", archiveBytes));
  expectBadArchive("archive executable member", memberEntry("prog", execBytes));
  expectBadArchive("archive shared member", memberEntry("lib.zdll", sharedBytes));
  {
    auto extra = objectBytes;
    extra.push_back(0);
    expectBadArchive("archive member object trailing byte", memberEntry("extra.zlo", extra));
  }
  {
    std::vector<uint8_t> data = goodEntry;
    data.push_back(0);
    expectBadArchive("archive trailing 1 byte", data);
  }
  {
    std::vector<uint8_t> data = goodEntry;
    appendU64(data, 0);
    expectBadArchive("archive trailing zero u64", data);
  }
  {
    std::vector<uint8_t> data = goodEntry;
    data.insert(data.end(), 8, 0);
    const auto second = memberEntry("b.zlo", simpleObjectBytes);
    data.insert(data.end(), second.begin(), second.end());
    expectBadArchive("archive padding between members", data);
  }
  expectFail("archive with CODE section", [&] {
    const auto bytes = makeRawZbin(5, {rawSec(1, std::vector<uint8_t>(16, 0))});
    (void)obr::parseZbinBytes(bytes, "archive-code");
  });
  expectFail("archive with CODE and MEMBERS", [&] {
    const auto bytes = makeRawZbin(
        5, {rawSec(1, std::vector<uint8_t>(16, 0)), rawSec(7, goodEntry)});
    (void)obr::parseZbinBytes(bytes, "archive-code-members");
  });
  expectFail("non-archive with MEMBERS", [&] {
    const auto bytes = makeRawZbin(
        4, {rawSec(1, std::vector<uint8_t>(16, 0)), rawSec(7, goodEntry)});
    (void)obr::parseZbinBytes(bytes, "object-members");
  });
  expectFail("archive MEMBERS writable rights", [&] {
    auto bytes = rawArchive(goodEntry);
    writeU64(bytes, directoryBase(0) + 40, 3);
    (void)obr::parseZbinBytes(bytes, "archive-rights");
  });
}

}  // namespace

int main() {
  testPositiveMinimalExecutable();
  testPositiveFiveKinds();
  testHeaderAndLayoutNegatives();
  testObjectNegatives();
  testRelocationApply();
  testArchiveNegatives();

  std::cout << "zbin-container-check: " << gChecks << " checks, " << gFailures << " failures\n";
  if (gFailures != 0) {
    std::cerr << "zbin-container-check failed: " << gFailures << " failure(s)\n";
    return 1;
  }
  return 0;
}
