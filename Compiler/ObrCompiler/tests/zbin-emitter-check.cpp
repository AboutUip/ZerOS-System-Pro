#include "../src/Diagnostic.hpp"
#include "../src/image/ZbinEmitter.hpp"

#include <algorithm>
#include <array>
#include <bit>
#include <cstdint>
#include <cstdio>
#include <fstream>
#include <iostream>
#include <limits>
#include <map>
#include <set>
#include <sstream>
#include <string>
#include <vector>

namespace {

int gChecks = 0;
int gFailures = 0;
std::size_t gRoundtrips = 0;
std::size_t gDeterminismChecks = 0;
std::size_t gNegativeCases = 0;
std::size_t gRelocationCases = 0;
std::size_t gDebugChecks = 0;
std::size_t gLinkChecks = 0;
std::size_t gFixedVectors = 0;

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
void expectFail(const std::string& name, Fn&& fn, const std::vector<std::string>& needles = {}) {
  ++gChecks;
  ++gNegativeCases;
  try {
    fn();
    reportFailure(name, "expected rejection but accepted");
  } catch (const obr::Error& error) {
    const std::string message = error.what() == nullptr ? std::string() : std::string(error.what());
    if (message.empty()) reportFailure(name, "rejected with empty diagnostic");
    for (const std::string& needle : needles) {
      if (message.find(needle) == std::string::npos) {
        reportFailure(name, "message missing '" + needle + "': " + message);
      }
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

uint64_t bitPattern(int64_t value) { return std::bit_cast<uint64_t>(value); }

uint64_t readU64(const std::vector<uint8_t>& bytes, std::size_t at) {
  uint64_t value = 0;
  for (int shift = 0; shift < 64; shift += 8) {
    value |= static_cast<uint64_t>(bytes[at + static_cast<std::size_t>(shift / 8)]) << shift;
  }
  return value;
}

uint16_t readU16(const std::vector<uint8_t>& bytes, std::size_t at) {
  return static_cast<uint16_t>(bytes[at]) |
         static_cast<uint16_t>(static_cast<uint16_t>(bytes[at + 1]) << 8);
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

obr::Zcp3Instruction inst(const std::string& text) { return obr::parseZcp3AsmLine(text); }

obr::ZbinModuleSpec makeMinimalHaltModule() {
  obr::ZbinModuleSpec module;
  module.code.push_back(inst("halt"));
  return module;
}

obr::ZbinModuleSpec makeExecutableModule() {
  obr::ZbinModuleSpec module;
  module.code = {inst("const r1,0,0,0,0,42"), inst("const r2,0,0,0,0,7"), inst("halt")};
  module.codeSites = {
      {"main.obr", 10, "main"},
      {"main.obr", 11, "main"},
      {"main.obr", 0, "main"},
  };
  module.ro.assign(16, 0x33);
  module.data.assign(8, 0x44);
  module.dataMemorySize = 64;
  module.roAlignment = 8;
  module.dataAlignment = 16;
  obr::ZbinSymbolSpec mainSym;
  mainSym.name = "main";
  mainSym.binding = obr::ZbinSymbolBinding::Export;
  mainSym.section = obr::ZbinSectionType::Code;
  mainSym.size = 48;
  obr::ZbinSymbolSpec roSym;
  roSym.name = "ro_consts";
  roSym.binding = obr::ZbinSymbolBinding::Export;
  roSym.section = obr::ZbinSectionType::Ro;
  roSym.size = 16;
  obr::ZbinSymbolSpec dataSym;
  dataSym.name = "data_sym";
  dataSym.binding = obr::ZbinSymbolBinding::Local;
  dataSym.section = obr::ZbinSectionType::Data;
  dataSym.size = 8;
  obr::ZbinSymbolSpec putsSym;
  putsSym.name = "puts";
  putsSym.binding = obr::ZbinSymbolBinding::Import;
  putsSym.module = "lib.io";
  module.symbols = {mainSym, roSym, dataSym, putsSym};
  auto rel = [](obr::ZbinSectionType section, uint64_t offset, uint64_t symbol,
                obr::ZbinRelocationKind kind, int64_t addend) {
    obr::ZbinRelocationSpec out;
    out.section = section;
    out.offset = offset;
    out.symbol = symbol;
    out.kind = kind;
    out.addend = addend;
    return out;
  };
  module.relocations = {
      rel(obr::ZbinSectionType::Code, 8, 3, obr::ZbinRelocationKind::Address, 0),
      rel(obr::ZbinSectionType::Code, 24, 1, obr::ZbinRelocationKind::Relative, -8),
      rel(obr::ZbinSectionType::Ro, 0, 0, obr::ZbinRelocationKind::Address, 0),
      rel(obr::ZbinSectionType::Data, 0, 2, obr::ZbinRelocationKind::Address, 16),
  };
  return module;
}

obr::ZbinModuleSpec makeSharedModule() {
  obr::ZbinModuleSpec module;
  module.code = {inst("const r1,0,0,0,0,7"), inst("halt")};
  module.ro.assign(16, 0x22);
  module.data.assign(8, 0x55);
  module.dataMemorySize = 16;
  obr::ZbinSymbolSpec initSym;
  initSym.name = "init";
  initSym.binding = obr::ZbinSymbolBinding::Export;
  initSym.section = obr::ZbinSectionType::Code;
  initSym.size = 16;
  obr::ZbinSymbolSpec constSym;
  constSym.name = "consts";
  constSym.binding = obr::ZbinSymbolBinding::Export;
  constSym.section = obr::ZbinSectionType::Ro;
  constSym.size = 16;
  obr::ZbinSymbolSpec localSym;
  localSym.name = "local_d";
  localSym.binding = obr::ZbinSymbolBinding::Local;
  localSym.section = obr::ZbinSectionType::Data;
  localSym.size = 8;
  obr::ZbinSymbolSpec putsSym;
  putsSym.name = "puts";
  putsSym.binding = obr::ZbinSymbolBinding::Import;
  putsSym.module = "lib.io";
  module.symbols = {initSym, constSym, localSym, putsSym};
  auto rel = [](obr::ZbinSectionType section, uint64_t offset, uint64_t symbol,
                obr::ZbinRelocationKind kind, int64_t addend) {
    obr::ZbinRelocationSpec out;
    out.section = section;
    out.offset = offset;
    out.symbol = symbol;
    out.kind = kind;
    out.addend = addend;
    return out;
  };
  module.relocations = {
      rel(obr::ZbinSectionType::Code, 8, 3, obr::ZbinRelocationKind::Address, 0),
      rel(obr::ZbinSectionType::Ro, 0, 1, obr::ZbinRelocationKind::Address, 16),
      rel(obr::ZbinSectionType::Data, 0, 2, obr::ZbinRelocationKind::Relative, -8),
  };
  return module;
}

obr::ZbinModuleSpec makeDriverModule() {
  obr::ZbinModuleSpec module;
  module.code = {inst("nop"), inst("halt")};
  module.ro.assign(8, 0x66);
  module.data.assign(4, 0x11);
  module.dataMemorySize = 16;
  module.roAlignment = 8;
  module.dataAlignment = 4;
  return module;
}

obr::ZbinModuleSpec makeObjectModule() {
  obr::ZbinModuleSpec module;
  module.code = {inst("const r1,0,0,0,0,42"), inst("halt")};
  module.ro.assign(16, 0x33);
  module.data.assign(8, 0x44);
  module.dataMemorySize = 16;
  module.roAlignment = 8;
  module.dataAlignment = 8;
  obr::ZbinSymbolSpec localFn;
  localFn.name = "local_fn";
  localFn.binding = obr::ZbinSymbolBinding::Local;
  localFn.section = obr::ZbinSectionType::Code;
  localFn.size = 16;
  obr::ZbinSymbolSpec entry;
  entry.name = "entry";
  entry.binding = obr::ZbinSymbolBinding::Export;
  entry.section = obr::ZbinSectionType::Code;
  entry.offset = 16;
  entry.size = 16;
  obr::ZbinSymbolSpec consts;
  consts.name = "consts";
  consts.binding = obr::ZbinSymbolBinding::Export;
  consts.section = obr::ZbinSectionType::Ro;
  consts.size = 16;
  obr::ZbinSymbolSpec dataSym;
  dataSym.name = "data_sym";
  dataSym.binding = obr::ZbinSymbolBinding::Export;
  dataSym.section = obr::ZbinSectionType::Data;
  dataSym.size = 8;
  obr::ZbinSymbolSpec puts;
  puts.name = "puts";
  puts.binding = obr::ZbinSymbolBinding::Import;
  puts.module = "lib.io";
  obr::ZbinSymbolSpec staticSym;
  staticSym.name = "static_sym";
  staticSym.binding = obr::ZbinSymbolBinding::Import;
  module.symbols = {localFn, entry, consts, dataSym, puts, staticSym};
  auto rel = [](obr::ZbinSectionType section, uint64_t offset, uint64_t symbol,
                obr::ZbinRelocationKind kind, int64_t addend) {
    obr::ZbinRelocationSpec out;
    out.section = section;
    out.offset = offset;
    out.symbol = symbol;
    out.kind = kind;
    out.addend = addend;
    return out;
  };
  module.relocations = {
      rel(obr::ZbinSectionType::Code, 8, 4, obr::ZbinRelocationKind::Address, 0),
      rel(obr::ZbinSectionType::Ro, 0, 2, obr::ZbinRelocationKind::Address, 16),
      rel(obr::ZbinSectionType::Data, 0, 3, obr::ZbinRelocationKind::Relative, -8),
  };
  return module;
}

obr::ZbinModuleSpec makeSimpleObjectModule() {
  obr::ZbinModuleSpec module;
  module.code = {inst("halt")};
  return module;
}

obr::ZbinModuleSpec makeMinimalRelocObject() {
  obr::ZbinModuleSpec module;
  module.code = {inst("const r1,0,0,0,0,42")};
  obr::ZbinSymbolSpec entry;
  entry.name = "entry";
  entry.binding = obr::ZbinSymbolBinding::Export;
  entry.section = obr::ZbinSectionType::Code;
  entry.size = 16;
  module.symbols = {entry};
  obr::ZbinRelocationSpec rel;
  rel.section = obr::ZbinSectionType::Code;
  rel.offset = 8;
  rel.symbol = 0;
  rel.kind = obr::ZbinRelocationKind::Address;
  rel.addend = 0;
  module.relocations = {rel};
  return module;
}

void testFixedVectorAndFiveKinds() {
  const std::string expectedMinimalHex =
      "5a42494e01000100800000000000000000000000000000004000000000000000010000000000000000000100000000000000000000000000000000000000000001000000000000007000000000000000100000000000000010000000000000001000000000000000050000000000000028000000000000000000000000000000";
  const std::vector<uint8_t> expectedMinimal = fromHex(expectedMinimalHex);
  expectTrue(expectedMinimal.size() == 128, "fixed minimal vector is 128 B");

  expectOk("fixed minimal executable vector", [&] {
    const std::vector<uint8_t> bytes =
        obr::emitZbinExecutable(makeMinimalHaltModule(), 0, 65536);
    expectTrue(bytes == expectedMinimal, "minimal executable exact fixed vector");
    const obr::ZbinImage image = obr::parseZbinBytes(bytes, "minimal-fixed");
    expectTrue(image.header.kind == 1 && image.header.entry == 0 &&
                   image.header.stackBytes == 65536 && image.header.count == 1,
               "minimal executable header");
    expectTrue(image.sections[0].type == 1 && image.sections[0].rights == 5 &&
                   image.sections[0].alignment == 16 && image.sections[0].offset == 112,
               "minimal executable CODE section");
    expectTrue(bytes == expectedMinimal, "minimal fixed bytes remain identical");
    ++gFixedVectors;
  });

  expectOk("rich executable emit/parse roundtrip", [&] {
    const obr::ZbinModuleSpec module = makeExecutableModule();
    const std::vector<uint8_t> bytes = obr::emitZbinExecutable(module, 16, 65536);
    const std::vector<uint8_t> again = obr::emitZbinExecutable(module, 16, 65536);
    expectTrue(bytes == again, "executable deterministic two emissions");
    const obr::ZbinImage image = obr::parseZbinBytes(bytes, "emitted-executable");
    expectTrue(image.header.kind == 1 && image.header.entry == 16 &&
                   image.header.stackBytes == 65536,
               "executable header rules");
    expectTrue(image.sections.size() == 6, "executable section count CODE/RO/DATA/STR/SYM/REL");
    for (std::size_t index = 0; index < image.sections.size(); index += 1) {
      expectTrue(image.sections[index].type == index + 1, "executable section type order");
      expectTrue(image.sections[index].rights == obr::zbinSectionRights(index + 1),
                 "executable section rights exact");
    }
    expectTrue(image.sections[2].fileSize == 8 && image.sections[2].memorySize == 64,
               "executable DATA zero-fill extension");
    expectTrue(image.symbols.size() == 4 && image.symbols[0].name == "main" &&
                   image.symbols[0].binding == 1 && image.symbols[3].name == "puts" &&
                   image.symbols[3].binding == 2 && image.symbols[3].moduleName == "lib.io",
               "executable symbols decode");
    expectTrue(image.relocations.size() == 4 && image.relocations[0].offset == 8 &&
                   image.relocations[1].kind == 2 && image.relocations[1].addend == -8,
               "executable relocations decode");
    expectTrue(obr::encodeZbin(image) == bytes, "executable parse/encode roundtrip exact");
    expectTrue(obr::emitZbinProgram(obr::ZbinProgramSpec{
                   obr::ZbinKind::Executable, module, 16, 65536}) == bytes,
               "executable program spec equivalence");
    ++gRoundtrips;
    ++gDeterminismChecks;
  });

  expectOk("shared emit/parse roundtrip", [&] {
    const obr::ZbinModuleSpec module = makeSharedModule();
    const std::vector<uint8_t> bytes = obr::emitZbinShared(module);
    expectTrue(bytes == obr::emitZbinShared(module), "shared deterministic");
    const obr::ZbinImage image = obr::parseZbinBytes(bytes, "emitted-shared");
    expectTrue(image.header.kind == 2 && image.header.entry == 0 && image.header.stackBytes == 0,
               "shared header rules");
    expectTrue(image.symbols.size() == 4 && image.symbols[0].binding == 1 &&
                   image.symbols[3].binding == 2 && image.symbols[3].moduleName == "lib.io",
               "shared symbols and import module");
    expectTrue(image.relocations.size() == 3 && image.relocations[2].addend == -8,
               "shared relocations");
    expectTrue(image.sections[2].memorySize == 16 && image.sections[2].fileSize == 8,
               "shared DATA extension");
    expectTrue(obr::encodeZbin(image) == bytes, "shared parse/encode roundtrip exact");
    ++gRoundtrips;
    ++gDeterminismChecks;
  });

  expectOk("driver emit/parse roundtrip", [&] {
    const std::vector<uint8_t> bytes = obr::emitZbinDriver(makeDriverModule(), 16, 4096);
    expectTrue(bytes == obr::emitZbinDriver(makeDriverModule(), 16, 4096), "driver deterministic");
    const obr::ZbinImage image = obr::parseZbinBytes(bytes, "emitted-driver");
    expectTrue(image.header.kind == 3 && image.header.entry == 16 &&
                   image.header.stackBytes == 4096,
               "driver header rules");
    expectTrue(image.sections.size() == 3 && image.sections[0].type == 1 &&
                   image.sections[1].type == 2 && image.sections[2].type == 3,
               "driver section order");
    expectTrue(image.sections[2].fileSize == 4 && image.sections[2].memorySize == 16,
               "driver DATA extension");
    expectTrue(obr::encodeZbin(image) == bytes, "driver parse/encode roundtrip exact");
    ++gRoundtrips;
    ++gDeterminismChecks;
  });

  expectOk("object emit/parse roundtrip", [&] {
    const obr::ZbinModuleSpec module = makeObjectModule();
    const std::vector<uint8_t> bytes = obr::emitZbinObject(module);
    expectTrue(bytes == obr::emitZbinObject(module), "object deterministic");
    const obr::ZbinImage image = obr::parseZbinBytes(bytes, "emitted-object");
    expectTrue(image.header.kind == 4 && image.header.entry == 0 && image.header.stackBytes == 0,
               "object header rules");
    expectTrue(image.sections.size() == 6, "object sections");
    expectTrue(image.symbols.size() == 6 && image.symbols[0].name == "local_fn" &&
                   image.symbols[0].binding == 0 && image.symbols[1].name == "entry" &&
                   image.symbols[1].binding == 1 && image.symbols[3].name == "data_sym" &&
                   image.symbols[4].moduleName == "lib.io" && image.symbols[5].module == 0 &&
                   image.symbols[5].moduleName.empty(),
               "object symbol bindings and modules");
    expectTrue(image.relocations.size() == 3 && image.relocations[0].section == 0 &&
                   image.relocations[1].section == 1 && image.relocations[2].section == 2,
               "object relocations sorted");
    expectTrue(obr::encodeZbin(image) == bytes, "object parse/encode roundtrip exact");
    expectTrue(obr::emitZbinProgram(obr::ZbinProgramSpec{obr::ZbinKind::Object, module, 0, 0}) ==
                   bytes,
               "object program spec equivalence");
    ++gRoundtrips;
    ++gDeterminismChecks;
  });

  expectOk("archive emit/parse roundtrip and reproducibility", [&] {
    const std::vector<uint8_t> rich = obr::emitZbinObject(makeObjectModule());
    const std::vector<uint8_t> simple = obr::emitZbinObject(makeSimpleObjectModule());
    obr::ZbinArchiveMember first;
    first.name = "zeta.zlo";
    first.object = rich;
    obr::ZbinArchiveMember second;
    second.name = "alpha.zlo";
    second.object = simple;
    obr::ZbinArchiveMember greek;
    greek.name = "\xCE\xB2" "eta.zlo";
    greek.object = simple;
    const obr::ZbinArchiveSpec inputOrder{{first, second, greek}, obr::ZbinArchiveOrder::InputOrder};
    const std::vector<uint8_t> bytes = obr::emitZbinArchive(inputOrder);
    expectTrue(bytes == obr::emitZbinArchive(inputOrder), "archive deterministic");
    const obr::ZbinImage image = obr::parseZbinBytes(bytes, "emitted-archive");
    expectTrue(image.header.kind == 5 && image.header.entry == 0 && image.header.stackBytes == 0,
               "archive header");
    expectTrue(image.sections.size() == 1 && image.sections[0].type == 7 &&
                   image.sections[0].rights == 1,
               "archive MEMBERS only");
    expectTrue(image.members.size() == 3 && image.members[0].name == "zeta.zlo" &&
                   image.members[1].name == "alpha.zlo" && image.members[2].name == "\xCE\xB2" "eta.zlo",
               "archive input order preserved");
    expectTrue(image.members[0].object == rich && image.members[2].object == simple,
               "archive member bytes preserved");
    expectTrue(obr::encodeZbin(image) == bytes, "archive parse/encode roundtrip exact");

    const obr::ZbinArchiveSpec sortedA{{first, second, greek}, obr::ZbinArchiveOrder::NameAscending};
    const obr::ZbinArchiveSpec sortedB{{greek, first, second}, obr::ZbinArchiveOrder::NameAscending};
    const std::vector<uint8_t> sortedBytes = obr::emitZbinArchive(sortedA);
    expectTrue(sortedBytes == obr::emitZbinArchive(sortedB),
               "archive sorted order independent of input order");
    const obr::ZbinImage sortedImage = obr::parseZbinBytes(sortedBytes, "sorted-archive");
    expectTrue(sortedImage.members.size() == 3 && sortedImage.members[0].name == "alpha.zlo" &&
                   sortedImage.members[1].name == "zeta.zlo" &&
                   sortedImage.members[2].name == "\xCE\xB2" "eta.zlo",
               "archive bytewise UTF-8 sorted order");
    std::vector<obr::ZbinArchiveMember> sortedManual =
        obr::sortZbinArchiveMembers({first, second, greek}, obr::ZbinArchiveOrder::NameAscending);
    expectTrue(sortedManual.size() == 3 && sortedManual[0].name == "alpha.zlo",
               "sortZbinArchiveMembers public helper");
    ++gRoundtrips;
    ++gDeterminismChecks;
    ++gFixedVectors;
  });

  expectOk("write/read helpers produce identical bytes", [&] {
    const std::string path = "zbin-emitter-check-tmp.zbin";
    std::remove(path.c_str());
    const std::vector<uint8_t> expected = obr::emitZbinExecutable(makeExecutableModule(), 16, 65536);
    obr::writeZbinProgram(path, obr::ZbinProgramSpec{obr::ZbinKind::Executable,
                                                    makeExecutableModule(), 16, 65536});
    const obr::ZbinImage read = obr::readZbin(path);
    std::remove(path.c_str());
    expectTrue(obr::encodeZbin(read) == expected, "writeZbinProgram/readZbin exact bytes");

    const std::string archivePath = "zbin-emitter-check-tmp.zla";
    std::remove(archivePath.c_str());
    obr::ZbinArchiveMember member;
    member.name = "alpha.zlo";
    member.object = obr::emitZbinObject(makeSimpleObjectModule());
    obr::writeZbinArchive(archivePath, obr::ZbinArchiveSpec{{member}, obr::ZbinArchiveOrder::InputOrder});
    const obr::ZbinImage archiveRead = obr::readZbin(archivePath);
    std::remove(archivePath.c_str());
    expectTrue(archiveRead.header.kind == 5 && archiveRead.members.size() == 1 &&
                   archiveRead.members[0].name == "alpha.zlo",
               "writeZbinArchive/readZbin");
  });
}

void testCodeBuilderAndZcp3() {
  expectOk("code builder keeps ZCP3 bytes and sites aligned", [&] {
    obr::ZbinCodeBuilder builder;
    const std::size_t i0 = builder.addAsm("const r1,0,0,0,0,42", {"main.obr", 10, "main"});
    const std::size_t i1 = builder.addAsm("mov r2,r1,0,0,0,0", {"main.obr", 11, "main"});
    const std::size_t i2 = builder.addAsm("halt", {"main.obr", 12, "main"});
    expectTrue(i0 == 0 && i1 == 1 && i2 == 2, "builder add returns sequential indices");
    expectTrue(builder.instructionCount() == 3 && builder.byteSize() == 48,
               "builder count and byte size");
    expectTrue(builder.offsetForInstruction(0) == 0 && builder.offsetForInstruction(1) == 16 &&
                   builder.offsetForInstruction(2) == 32,
               "builder offsets");
    expectTrue(builder.pcForInstruction(2, 0x4000) == 0x4020, "builder pc mapping");
    const std::string asmText = "const r1,0,0,0,0,42\nmov r2,r1,0,0,0,0\nhalt\n";
    expectTrue(builder.bytes() == obr::assembleZcp3Bytes(asmText, 0),
               "builder bytes equal assembleZcp3Bytes");
    expectTrue(builder.instructions() == obr::assembleZcp3(asmText, 0),
               "builder instructions equal assembleZcp3");
    expectTrue(builder.sites().size() == 3 && builder.sites()[1].line == 11 &&
                   builder.sites()[2].function == "main",
               "builder sites aligned");

    obr::ZbinCodeBuilder nops;
    const std::size_t nop = nops.addNop({"gen.obr", 0, "gen"});
    expectTrue(nop == 0 && nops.instructions().size() == 1 &&
                   nops.instructions()[0].opcode == 0,
               "builder addNop");

    const std::vector<uint8_t> codeBytes = builder.bytes();
    const std::vector<obr::Zcp3Instruction> decoded = obr::decodeZcp3Code(codeBytes);
    expectTrue(decoded == builder.instructions(), "encodeZcp3Code/decodeZcp3Code roundtrip");
    const std::array<uint8_t, 16> first = obr::encodeZcp3(builder.instructions()[0]);
    expectTrue(std::equal(first.begin(), first.end(), codeBytes.begin()),
               "CODE first 16 B equal encodeZcp3");
    expectTrue(obr::fetchZcp3(codeBytes, 0x5000, 0x5020) == builder.instructions()[2],
               "ZCP3 fetched instruction at PC 0x5020");
    expectTrue(obr::decodeZcp3(std::span<const uint8_t>(codeBytes.data() + 16, 16)) ==
                   builder.instructions()[1],
               "second instruction decodes from actual stream bytes");
    ++gRoundtrips;
  });

  expectOk("code/PC mapping across emitted executable CODE", [&] {
    const obr::ZbinModuleSpec module = makeExecutableModule();
    const std::vector<uint8_t> bytes = obr::emitZbinExecutable(module, 16, 65536);
    const obr::ZbinImage image = obr::parseZbinBytes(bytes, "pc-map");
    const std::vector<uint8_t>& code = image.sections[0].data;
    expectTrue(code.size() == module.code.size() * 16, "CODE size equals instruction count*16");
    for (std::size_t index = 0; index < module.code.size(); index += 1) {
      const std::array<uint8_t, 16> expected = obr::encodeZcp3(module.code[index]);
      expectTrue(std::equal(expected.begin(), expected.end(),
                            code.begin() + static_cast<std::ptrdiff_t>(index * 16)),
                 "instruction bytes match emitter input");
      expectTrue(obr::decodeZcp3(std::span<const uint8_t>(code.data() + index * 16, 16)) ==
                     module.code[index],
                 "instruction decodes from CODE stream");
      const uint64_t pc = 0x8000 + index * 16;
      expectTrue(obr::fetchZcp3(code, 0x8000, pc) == module.code[index],
                 "fetchZcp3 at mapped PC");
      expectTrue(obr::zcp3PcForInstruction(0x8000, index) == pc, "zcp3PcForInstruction aligns");
    }
    ++gRoundtrips;
    ++gDebugChecks;
  });

  expectFail("decodeZcp3Code rejects 15-byte image",
             [&] { (void)obr::decodeZcp3Code(std::vector<uint8_t>(15, 0)); },
             {"CodeSizeInvalid"});
  {
    const std::array<uint8_t, 16> haltBytes = obr::encodeZcp3(inst("halt"));
    std::vector<uint8_t> bad(haltBytes.begin(), haltBytes.end());
    bad[0] = 56;
    expectFail("decodeZcp3Code rejects unknown opcode",
               [&] { (void)obr::decodeZcp3Code(bad); }, {"UnknownOpcode"});
  }
  expectFail("builder rejects invalid ZCP3 instruction",
             [&] {
               obr::ZbinCodeBuilder builder;
               obr::Zcp3Instruction bad;
               bad.opcode = 56;
               (void)builder.add(bad);
             },
             {"ZBIN emitter InvalidInstruction", "UnknownOpcode", "instruction #0"});
  expectFail("builder addAsm rejects bad syntax with location",
             [&] {
               obr::ZbinCodeBuilder builder;
               (void)builder.addAsm("add r1,r2,r3,0,0", {"a.obr", 4, "f"});
             },
             {"ZBIN emitter InvalidInstruction", "InvalidAsmSyntax", "line 4", "file=a.obr",
              "function=f"});
  expectFail("builder rejects negative source line",
             [&] {
               obr::ZbinCodeBuilder builder;
               (void)builder.addAsm("nop", {"a.obr", -1, "f"});
             },
             {"ZBIN emitter InvalidArgument", "line -1"});
  expectFail("builder rejects out of range instruction offset query",
             [&] {
               obr::ZbinCodeBuilder builder;
               builder.addNop();
               (void)builder.offsetForInstruction(1);
             },
             {"ZBIN emitter InvalidArgument"});
}

void testDebugBridge() {
  const obr::ZbinModuleSpec module = makeExecutableModule();
  const std::vector<uint8_t> bytes = obr::emitZbinExecutable(module, 16, 65536);
  const obr::ZbinImage image = obr::parseZbinBytes(bytes, "debug-image");

  expectOk("debug map from emitted CODE and sites", [&] {
    const obr::ZbinDebugMap map = obr::buildZbinDebugMap(image, module.codeSites, 0x1000);
    expectTrue(map.basePc == 0x1000 && map.codeBytes == 48 && map.entries.size() == 3,
               "debug map header");
    for (std::size_t index = 0; index < 3; index += 1) {
      const obr::ZbinDebugEntry& entry = map.entries[index];
      expectTrue(entry.instruction == index && entry.codeOffset == index * 16 &&
                     entry.pc == 0x1000 + index * 16,
                 "debug entry PC/code offset");
      expectTrue(entry.line == module.codeSites[index].line &&
                     entry.file == module.codeSites[index].file &&
                     entry.function == module.codeSites[index].function,
                 "debug entry source mapping");
      expectTrue(entry.instructionText == obr::disassembleZcp3(module.code[index]),
                 "debug entry disassembly text");
    }
    for (std::size_t index = 0; index < 3; index += 1) {
      const uint64_t pc = 0x1000 + index * 16;
      const obr::ZbinDebugEntry* found = obr::findZbinDebugEntryAtPc(map, pc);
      expectTrue(found != nullptr && found->instruction == index,
                 "find debug entry at PC");
      const obr::ZbinDebugEntry& at = obr::zbinDebugEntryAtPc(map, pc);
      expectTrue(&at == found, "zbinDebugEntryAtPc returns same entry");
      expectTrue(obr::zbinDebugLineAtPc(map, pc) == module.codeSites[index].line,
                 "zbinDebugLineAtPc maps PC to line");
    }
    expectTrue(obr::findZbinDebugEntryAtPc(map, 0x1004) == nullptr &&
                   obr::findZbinDebugEntryAtPc(map, 0x0ff0) == nullptr &&
                   obr::findZbinDebugEntryAtPc(map, 0x1030) == nullptr,
               "find debug entry rejects misaligned/before/after PC");
    const std::optional<uint64_t> pc10 = obr::zbinDebugPcForLine(map, 10);
    expectTrue(pc10.has_value() && *pc10 == 0x1000, "zbinDebugPcForLine finds line 10");
    expectTrue(!obr::zbinDebugPcForLine(map, 12).has_value(),
               "zbinDebugPcForLine missing line returns nullopt");
    expectTrue(!obr::zbinDebugPcForLine(map, 999).has_value(), "zbinDebugPcForLine line 999 absent");

    const std::string text = obr::formatZbinDebugText(map);
    expectTrue(text == obr::formatZbinDebugText(map), "debug text deterministic");
    expectTrue(text.find("basePc=0x0000000000001000") != std::string::npos &&
                   text.find("codeBytes=48 entries=3") != std::string::npos &&
                   text.find("#1 codeOffset=0x0000000000000010 pc=0x0000000000001010 line=11 "
                             "file=main.obr function=main") != std::string::npos,
               "debug text content: " + text);

    const std::string json = obr::formatZbinDebugJson(map);
    expectTrue(json == obr::formatZbinDebugJson(map), "debug json deterministic");
    expectTrue(json.find("\"basePc\": 4096") != std::string::npos &&
                   json.find("\"codeBytes\": 48") != std::string::npos &&
                   json.find("\"instruction\": 0") != std::string::npos &&
                   json.find("\"line\": 10") != std::string::npos &&
                   json.find("\"file\": \"main.obr\"") != std::string::npos &&
                   json.find("\"function\": \"main\"") != std::string::npos &&
                   json.find("\"text\": \"const r1,0,0,0,0,42\"") != std::string::npos,
               "debug json content: " + json);

    const obr::ZbinDebugMap fromSpec = obr::buildZbinDebugMap(
        obr::ZbinProgramSpec{obr::ZbinKind::Executable, module, 16, 65536}, 0x1000);
    expectTrue(fromSpec.entries.size() == 3 && fromSpec.entries[0].instructionText ==
                                                  map.entries[0].instructionText,
               "debug map from program spec matches");

    const std::vector<uint8_t> bytesAfter = obr::emitZbinExecutable(module, 16, 65536);
    expectTrue(bytesAfter == bytes, "debug bridge does not alter emitted binary");
    ++gDebugChecks;
  });

  expectOk("debug map generated line zero and empty sites", [&] {
    const std::vector<uint8_t> codeBytes = obr::encodeZcp3Code(std::vector<obr::Zcp3Instruction>{inst("halt")});
    const std::vector<obr::DebugSite> sites = {{"main.obr", 0, "main"}};
    const obr::ZbinDebugMap map = obr::buildZbinDebugMap(codeBytes, sites, 0);
    expectTrue(map.entries.size() == 1 && map.entries[0].line == 0 &&
                   map.entries[0].file == "main.obr",
               "generated line 0 retained");
    const obr::ZbinDebugMap noSites = obr::buildZbinDebugMap(codeBytes);
    expectTrue(noSites.entries.size() == 1 && noSites.entries[0].line == 0 &&
                   noSites.entries[0].file.empty() && noSites.entries[0].function.empty() &&
                   noSites.entries[0].instructionText == "halt",
               "empty sites map to zero line");
    ++gDebugChecks;
  });

  expectOk("debug JSON escaping", [&] {
    std::string weirdFile = "a\"b\\c\nd.obr";
    std::string weirdFunction = "f";
    weirdFunction.push_back(static_cast<char>(1));
    const std::vector<uint8_t> codeBytes = obr::encodeZcp3Code(std::vector<obr::Zcp3Instruction>{inst("halt")});
    const std::vector<obr::DebugSite> sites = {{weirdFile, 5, weirdFunction}};
    const obr::ZbinDebugMap map = obr::buildZbinDebugMap(codeBytes, sites, 0);
    const std::string json = obr::formatZbinDebugJson(map);
    expectTrue(json.find("\"file\": \"a\\\"b\\\\c\\nd.obr\"") != std::string::npos,
               "debug json escapes quote/backslash/newline: " + json);
    expectTrue(json.find("\"function\": \"f\\u0001\"") != std::string::npos,
               "debug json escapes control byte: " + json);
    ++gDebugChecks;
  });

  expectOk("debug error locations and error formatting", [&] {
    const obr::ZbinDebugMap map = obr::buildZbinDebugMap(image, module.codeSites, 0x1000);
    bool threw = false;
    try {
      (void)obr::zbinDebugEntryAtPc(map, 0x1004);
    } catch (const obr::Error& error) {
      threw = true;
      const std::string message = error.what();
      expectTrue(message.find("ZBIN emitter DebugLocation") != std::string::npos &&
                     message.find("pc=0x0000000000001004") != std::string::npos &&
                     message.find("instruction #0") != std::string::npos,
                 "misaligned debug PC error format: " + message);
    }
    expectTrue(threw, "misaligned debug PC throws");
    threw = false;
    try {
      (void)obr::zbinDebugLineAtPc(map, 0x0ff0);
    } catch (const obr::Error& error) {
      threw = true;
      const std::string message = error.what();
      expectTrue(message.find("DebugLocation") != std::string::npos &&
                     message.find("pc=0x0000000000000ff0") != std::string::npos,
                 "out of range debug PC error format: " + message);
    }
    expectTrue(threw, "out of range debug PC throws");

    const obr::ZbinErrorLocation location{0x1010, 3, 12, "main.obr", "helper"};
    const std::string formatted = obr::formatZbinErrorLocation(location);
    expectTrue(formatted ==
                   "pc=0x0000000000001010 instruction #3 (line 12) file=main.obr function=helper",
               "formatZbinErrorLocation exact: " + formatted);
    const std::string noLine = obr::formatZbinErrorLocation(obr::ZbinErrorLocation{0, 0, 0, "", ""});
    expectTrue(noLine == "pc=0x0000000000000000 instruction #0",
               "formatZbinErrorLocation omits line 0: " + noLine);
    const std::string diagnostic =
        obr::formatZbinEmitError(obr::ZbinEmitErrorCode::InvalidInstruction, "bad opcode", location);
    expectTrue(diagnostic ==
                   "ZBIN emitter InvalidInstruction at pc=0x0000000000001010 instruction #3 "
                   "(line 12) file=main.obr function=helper: bad opcode",
               "formatZbinEmitError exact: " + diagnostic);
    expectTrue(std::string(obr::zbinEmitErrorCodeName(obr::ZbinEmitErrorCode::DebugLocation)) ==
                   "DebugLocation",
               "zbinEmitErrorCodeName");
    ++gDebugChecks;
  });

  expectFail("debug map rejects mismatched sites count",
             [&] {
               const std::vector<uint8_t> codeBytes = obr::encodeZcp3Code(std::vector<obr::Zcp3Instruction>{inst("halt")});
               const std::vector<obr::DebugSite> sites = {{"a", 1, "f"}, {"a", 2, "f"}};
               (void)obr::buildZbinDebugMap(codeBytes, sites, 0);
             },
             {"ZBIN emitter InvalidArgument"});
  expectFail("debug map rejects misaligned base PC",
             [&] {
               const std::vector<uint8_t> codeBytes = obr::encodeZcp3Code(std::vector<obr::Zcp3Instruction>{inst("halt")});
               (void)obr::buildZbinDebugMap(codeBytes, {}, 8);
             },
             {"PcMisaligned"});
  expectFail("debug map rejects partial instruction bytes",
             [&] {
               const std::vector<uint8_t> codeBytes(15, 0);
               (void)obr::buildZbinDebugMap(codeBytes, {}, 0);
             },
             {"CodeSizeInvalid"});
  expectFail("debug map rejects negative source line",
             [&] {
               const std::vector<uint8_t> codeBytes = obr::encodeZcp3Code(std::vector<obr::Zcp3Instruction>{inst("halt")});
               const std::vector<obr::DebugSite> sites = {{"a", -1, "f"}};
               (void)obr::buildZbinDebugMap(codeBytes, sites, 0);
             },
             {"InvalidArgument", "line -1"});
  expectFail("debug PC to line rejects line zero",
             [&] {
               const obr::ZbinDebugMap map = obr::buildZbinDebugMap(
                   obr::encodeZcp3Code(std::vector<obr::Zcp3Instruction>{inst("halt")}), {}, 0);
               (void)obr::zbinDebugPcForLine(map, 0);
             },
             {"InvalidArgument", ">= 1"});
}

void testRelocationsAndOverflow() {
  const std::vector<uint8_t> objectBytes = obr::emitZbinObject(makeMinimalRelocObject());
  const obr::ZbinImage parsed = obr::parseZbinBytes(objectBytes, "reloc-object");

  auto expectPatch = [&](const std::string& name, uint64_t kind, int64_t addend,
                         uint64_t sectionAddress, uint64_t symbolAddress, uint64_t expected) {
    expectOk(name, [&] {
      obr::ZbinImage image = parsed;
      obr::ZbinRelocation relocation = image.relocations[0];
      relocation.kind = kind;
      relocation.addend = addend;
      const obr::ZbinAppliedRelocation applied =
          obr::applyZbinRelocationPatch(image, relocation, sectionAddress, symbolAddress);
      const uint64_t patchEnd = sectionAddress + relocation.offset + 8;
      expectTrue(applied.section == 0 && applied.offset == 8 &&
                     applied.symbolAddress == symbolAddress &&
                     applied.patchEndAddress == patchEnd && applied.value == expected,
                 name, "applied record mismatch");
      expectTrue(readU64(image.sections[0].data, 8) == expected,
                 name, "patched little-endian bytes mismatch");
      ++gRelocationCases;
    });
  };
  auto expectPatchFail = [&](const std::string& name, uint64_t kind, int64_t addend,
                             uint64_t sectionAddress, uint64_t symbolAddress,
                             const std::vector<std::string>& needles) {
    expectFail(
        name,
        [&] {
          obr::ZbinImage image = parsed;
          obr::ZbinRelocation relocation = image.relocations[0];
          relocation.kind = kind;
          relocation.addend = addend;
          (void)obr::applyZbinRelocationPatch(image, relocation, sectionAddress, symbolAddress);
        },
        needles);
    ++gRelocationCases;
  };

  const uint64_t maxU64 = std::numeric_limits<uint64_t>::max();
  const uint64_t maxI64 = static_cast<uint64_t>(std::numeric_limits<int64_t>::max());
  const uint64_t minI64Bits = static_cast<uint64_t>(std::numeric_limits<int64_t>::min());
  const int64_t minI64 = std::numeric_limits<int64_t>::min();
  const int64_t maxI64Signed = std::numeric_limits<int64_t>::max();

  expectPatch("kind1 addend zero", 1, 0, 0, 100, 100);
  expectPatch("kind1 addend positive", 1, 50, 0, 100, 150);
  expectPatch("kind1 addend negative", 1, -50, 0, 100, 50);
  expectPatch("kind1 addend reaches zero", 1, -100, 0, 100, 0);
  expectPatch("kind1 int64 min with high symbol", 1, minI64, 0, 0x8000000000000000ull, 0);
  expectPatch("kind1 max u64 boundary", 1, 10, 0, maxU64 - 10, maxU64);
  expectPatch("kind1 int64 max addend boundary", 1, maxI64Signed, 0, 1000,
              static_cast<uint64_t>(1000) + maxI64);

  expectPatch("kind2 relative zero", 2, 0, 0x1000, 0x1010, 0);
  expectPatch("kind2 relative negative", 2, 0, 0x1000, 0x1000, bitPattern(-16));
  expectPatch("kind2 relative positive with addend", 2, -16, 0x1000, 0x2000, 0xfe0);
  expectPatch("kind2 relative int64 min", 2, minI64, 0, 16, minI64Bits);
  expectPatch("kind2 relative int64 max", 2, 0, 0, maxI64 + 16, maxI64);
  expectPatch("kind2 relative addend positive", 2, 10, 0x1000, 0x1000, bitPattern(-6));

  expectPatchFail("kind1 u64 overflow", 1, 1, 0, maxU64, {"ZBIN emitter InvalidRelocation"});
  expectPatchFail("kind1 u64 underflow", 1, -1, 0, 0, {"ZBIN emitter InvalidRelocation"});
  expectPatchFail("kind1 int64 min underflow", 1, minI64, 0, 0, {"ZBIN emitter InvalidRelocation"});
  expectPatchFail("kind2 i64 low overflow", 2, minI64, 0, 0, {"ZBIN emitter InvalidRelocation"});
  expectPatchFail("kind2 i64 high overflow", 2, maxI64Signed, 0, 100, {"ZBIN emitter InvalidRelocation"});
  expectPatchFail("kind2 huge unsigned difference overflow", 2, 0, 0, maxU64,
                  {"ZBIN emitter InvalidRelocation"});
  expectPatchFail("kind unknown zero", 0, 0, 0, 100, {"ZBIN emitter InvalidRelocation", "kind"});
  expectPatchFail("kind unknown three", 3, 0, 0, 100, {"ZBIN emitter InvalidRelocation", "kind"});

  expectFail("relocation patch rejects unaligned offset",
             [&] {
               obr::ZbinImage image = parsed;
               obr::ZbinRelocation relocation = image.relocations[0];
               relocation.offset = 4;
               (void)obr::applyZbinRelocationPatch(image, relocation, 0, 100);
             },
             {"ZBIN emitter InvalidRelocation", "8 B"});
  expectFail("relocation patch rejects section out of range",
             [&] {
               obr::ZbinImage image = parsed;
               obr::ZbinRelocation relocation = image.relocations[0];
               relocation.section = 9;
               (void)obr::applyZbinRelocationPatch(image, relocation, 0, 100);
             },
             {"ZBIN emitter InvalidRelocation"});
  expectFail("relocation patch rejects patch past file bytes",
             [&] {
               obr::ZbinImage image = parsed;
               obr::ZbinRelocation relocation = image.relocations[0];
               relocation.offset = 16;
               (void)obr::applyZbinRelocationPatch(image, relocation, 0, 100);
             },
             {"ZBIN emitter InvalidRelocation", "超出文件字节"});

  expectOk("addend boundary values encode/decode intact", [&] {
    obr::ZbinModuleSpec module;
    module.code = {inst("const r1,0,0,0,0,1"), inst("const r2,0,0,0,0,2")};
    obr::ZbinSymbolSpec entry;
    entry.name = "entry";
    entry.binding = obr::ZbinSymbolBinding::Export;
    entry.section = obr::ZbinSectionType::Code;
    entry.size = 32;
    module.symbols = {entry};
    obr::ZbinRelocationSpec first;
    first.section = obr::ZbinSectionType::Code;
    first.offset = 8;
    first.symbol = 0;
    first.kind = obr::ZbinRelocationKind::Address;
    first.addend = maxI64Signed;
    obr::ZbinRelocationSpec second;
    second.section = obr::ZbinSectionType::Code;
    second.offset = 24;
    second.symbol = 0;
    second.kind = obr::ZbinRelocationKind::Relative;
    second.addend = minI64;
    module.relocations = {first, second};
    const std::vector<uint8_t> bytes = obr::emitZbinObject(module);
    expectTrue(bytes == obr::emitZbinObject(module), "addend boundary object deterministic");
    const obr::ZbinImage image = obr::parseZbinBytes(bytes, "addend-boundary");
    expectTrue(image.relocations.size() == 2 &&
                   image.relocations[0].addend == maxI64Signed &&
                   image.relocations[1].addend == minI64,
               "addend i64 extremes roundtrip");
    expectTrue(obr::encodeZbin(image) == bytes, "addend boundary reencode exact");
    ++gRoundtrips;
    ++gRelocationCases;
  });

  expectOk("batch relocation apply resolves defined/imported symbols", [&] {
    const std::vector<uint8_t> execBytes = obr::emitZbinExecutable(makeExecutableModule(), 16, 65536);
    obr::ZbinImage image = obr::parseZbinBytes(execBytes, "batch-apply");
    const std::vector<uint64_t> bases = {0x1000, 0x2000, 0x3000, 0x4000, 0x5000, 0x6000};
    const std::vector<uint64_t> external = {0, 0, 0, 0x9abc};
    const std::vector<obr::ZbinAppliedRelocation> applied =
        obr::applyZbinRelocations(image, bases, external);
    expectTrue(applied.size() == 4, "batch apply count");
    expectTrue(applied[0].offset == 8 && applied[0].value == 0x9abc &&
                   applied[1].offset == 24 && applied[1].value == 0xfd8 &&
                   applied[2].section == 1 && applied[2].value == 0x1000 &&
                   applied[3].section == 2 && applied[3].value == 0x3010,
               "batch apply values");
    expectTrue(readU64(image.sections[0].data, 8) == 0x9abc &&
                   readU64(image.sections[0].data, 24) == 0xfd8 &&
                   readU64(image.sections[1].data, 0) == 0x1000 &&
                   readU64(image.sections[2].data, 0) == 0x3010,
               "batch apply patched section bytes");
    const obr::Zcp3Instruction patched =
        obr::decodeZcp3(std::span<const uint8_t>(image.sections[0].data.data(), 16));
    expectTrue(patched.opcode == 1 && patched.I == 0x9abc,
               "patched const instruction remains valid ZCP3");
    ++gRelocationCases;
  });

  expectFail("batch apply rejects missing import address",
             [&] {
               obr::ZbinImage image = obr::parseZbinBytes(
                   obr::emitZbinExecutable(makeExecutableModule(), 16, 65536), "batch-missing");
               const std::vector<uint64_t> bases = {0x1000, 0x2000, 0x3000, 0x4000, 0x5000, 0x6000};
               (void)obr::applyZbinRelocations(image, bases);
             },
             {"ZBIN emitter InvalidRelocation", "导入符号缺少外部地址"});
  expectFail("batch apply rejects bases size mismatch",
             [&] {
               obr::ZbinImage image = obr::parseZbinBytes(
                   obr::emitZbinExecutable(makeExecutableModule(), 16, 65536), "batch-bases");
               (void)obr::applyZbinRelocations(image, {0x1000});
             },
             {"ZBIN emitter InvalidArgument"});
  expectFail("batch apply rejects external address size mismatch",
             [&] {
               obr::ZbinImage image = obr::parseZbinBytes(
                   obr::emitZbinExecutable(makeExecutableModule(), 16, 65536), "batch-ext");
               const std::vector<uint64_t> bases = {0x1000, 0x2000, 0x3000, 0x4000, 0x5000, 0x6000};
               (void)obr::applyZbinRelocations(image, bases, {1, 2});
             },
             {"ZBIN emitter InvalidArgument"});
  expectFail("batch apply rejects symbol address overflow",
             [&] {
               obr::ZbinModuleSpec module;
               module.code = {inst("const r1,0,0,0,0,42"), inst("halt")};
               obr::ZbinSymbolSpec entry;
               entry.name = "entry";
               entry.binding = obr::ZbinSymbolBinding::Export;
               entry.section = obr::ZbinSectionType::Code;
               entry.offset = 16;
               entry.size = 16;
               module.symbols = {entry};
               obr::ZbinRelocationSpec rel;
               rel.section = obr::ZbinSectionType::Code;
               rel.offset = 8;
               rel.symbol = 0;
               rel.kind = obr::ZbinRelocationKind::Address;
               module.relocations = {rel};
               obr::ZbinImage image =
                   obr::parseZbinBytes(obr::emitZbinObject(module), "batch-overflow");
               (void)obr::applyZbinRelocations(image, {maxU64, 0, 0, 0});
             },
             {"ZBIN emitter InvalidRelocation", "符号地址"});
}

void testEmitterNegatives() {
  auto programOf = [](obr::ZbinKind kind, const obr::ZbinModuleSpec& module,
                      uint64_t entry, uint64_t stack) {
    return obr::ZbinProgramSpec{kind, module, entry, stack};
  };

  expectFail("reject unknown ZBIN kind",
             [&] {
               obr::ZbinProgramSpec spec = programOf(static_cast<obr::ZbinKind>(9),
                                                     makeMinimalHaltModule(), 0, 65536);
               (void)obr::emitZbinProgram(spec);
             },
             {"ZBIN emitter InvalidKind"});
  expectFail("reject archive through program emitter",
             [&] {
               (void)obr::emitZbinProgram(
                   programOf(obr::ZbinKind::Archive, makeMinimalHaltModule(), 0, 0));
             },
             {"ZBIN emitter InvalidKind"});
  expectFail("reject empty CODE",
             [&] {
               obr::ZbinModuleSpec module = makeMinimalHaltModule();
               module.code.clear();
               (void)obr::emitZbinExecutable(module, 0, 65536);
             },
             {"ZBIN emitter EmptyCode"});
  expectFail("reject invalid ZCP3 instruction with source site location",
             [&] {
               obr::ZbinModuleSpec module = makeMinimalHaltModule();
               obr::Zcp3Instruction bad;
               bad.opcode = 99;
               module.code[0] = bad;
               module.codeSites = {{"bad.obr", 77, "badFn"}};
               (void)obr::emitZbinExecutable(module, 0, 65536);
             },
             {"ZBIN emitter InvalidInstruction", "UnknownOpcode", "pc=0x0000000000000000",
              "instruction #0", "line 77", "file=bad.obr", "function=badFn"});
  expectFail("reject codeSites size mismatch",
             [&] {
               obr::ZbinModuleSpec module = makeMinimalHaltModule();
               module.codeSites = {{"a", 1, "f"}, {"a", 2, "f"}};
               (void)obr::emitZbinExecutable(module, 0, 65536);
             },
             {"ZBIN emitter InvalidArgument", "codeSites"});
  expectFail("reject negative code site line",
             [&] {
               obr::ZbinModuleSpec module = makeMinimalHaltModule();
               module.codeSites = {{"a", -2, "f"}};
               (void)obr::emitZbinExecutable(module, 0, 65536);
             },
             {"ZBIN emitter InvalidArgument", "line -2"});

  for (const uint64_t alignment : {static_cast<uint64_t>(0), static_cast<uint64_t>(3),
                                   static_cast<uint64_t>(8)}) {
    expectFail("reject CODE alignment " + std::to_string(alignment),
               [&] {
                 obr::ZbinModuleSpec module = makeMinimalHaltModule();
                 module.codeAlignment = alignment;
                 (void)obr::emitZbinExecutable(module, 0, 65536);
               },
               {"ZBIN emitter InvalidAlignment"});
  }
  expectFail("reject RO alignment 0",
             [&] {
               obr::ZbinModuleSpec module = makeExecutableModule();
               module.roAlignment = 0;
               (void)obr::emitZbinExecutable(module, 16, 65536);
             },
             {"ZBIN emitter InvalidAlignment"});
  expectFail("reject RO alignment 3",
             [&] {
               obr::ZbinModuleSpec module = makeExecutableModule();
               module.roAlignment = 3;
               (void)obr::emitZbinExecutable(module, 16, 65536);
             },
             {"ZBIN emitter InvalidAlignment"});
  expectFail("reject DATA alignment 3",
             [&] {
               obr::ZbinModuleSpec module = makeExecutableModule();
               module.dataAlignment = 3;
               (void)obr::emitZbinExecutable(module, 16, 65536);
             },
             {"ZBIN emitter InvalidAlignment"});
  expectFail("reject STR alignment 0",
             [&] {
               obr::ZbinModuleSpec module = makeExecutableModule();
               module.stringAlignment = 0;
               (void)obr::emitZbinExecutable(module, 16, 65536);
             },
             {"ZBIN emitter InvalidAlignment"});
  expectFail("reject SYM alignment 3",
             [&] {
               obr::ZbinModuleSpec module = makeExecutableModule();
               module.symbolAlignment = 3;
               (void)obr::emitZbinExecutable(module, 16, 65536);
             },
             {"ZBIN emitter InvalidAlignment"});
  expectFail("reject REL alignment 0",
             [&] {
               obr::ZbinModuleSpec module = makeExecutableModule();
               module.relocationAlignment = 0;
               (void)obr::emitZbinExecutable(module, 16, 65536);
             },
             {"ZBIN emitter InvalidAlignment"});

  expectFail("reject DATA memorySize smaller than fileSize",
             [&] {
               obr::ZbinModuleSpec module = makeExecutableModule();
               module.dataMemorySize = 4;
               (void)obr::emitZbinExecutable(module, 16, 65536);
             },
             {"ZBIN emitter SectionInvalid", "memorySize"});
  expectFail("reject dataMemorySize without DATA",
             [&] {
               obr::ZbinModuleSpec module = makeExecutableModule();
               module.data.clear();
               module.dataMemorySize = 64;
               (void)obr::emitZbinExecutable(module, 16, 65536);
             },
             {"ZBIN emitter SectionInvalid", "dataMemorySize"});

  expectFail("reject executable entry misaligned",
             [&] { (void)obr::emitZbinExecutable(makeExecutableModule(), 8, 65536); },
             {"ZBIN emitter EntryInvalid", "16 B"});
  expectFail("reject executable entry at code end",
             [&] { (void)obr::emitZbinExecutable(makeExecutableModule(), 48, 65536); },
             {"ZBIN emitter EntryInvalid"});
  expectFail("reject executable entry beyond code",
             [&] { (void)obr::emitZbinExecutable(makeExecutableModule(), 64, 65536); },
             {"ZBIN emitter EntryInvalid"});
  expectFail("reject executable entry leaving partial instruction",
             [&] { (void)obr::emitZbinExecutable(makeExecutableModule(), 40, 65536); },
             {"ZBIN emitter EntryInvalid"});
  expectFail("reject executable entry unaligned near end",
             [&] { (void)obr::emitZbinExecutable(makeExecutableModule(), 44, 65536); },
             {"ZBIN emitter EntryInvalid"});
  for (const uint64_t stack : {static_cast<uint64_t>(0), static_cast<uint64_t>(1),
                               static_cast<uint64_t>(8), static_cast<uint64_t>(17),
                               static_cast<uint64_t>(24)}) {
    expectFail("reject executable stack " + std::to_string(stack),
               [&] { (void)obr::emitZbinExecutable(makeExecutableModule(), 16, stack); },
               {"ZBIN emitter StackInvalid"});
  }
  expectFail("reject driver stack zero",
             [&] { (void)obr::emitZbinDriver(makeDriverModule(), 16, 0); },
             {"ZBIN emitter StackInvalid"});
  expectFail("reject shared nonzero entry",
             [&] {
               (void)obr::emitZbinProgram(
                   programOf(obr::ZbinKind::Shared, makeSharedModule(), 16, 0));
             },
             {"ZBIN emitter EntryInvalid"});
  expectFail("reject shared nonzero stack",
             [&] {
               (void)obr::emitZbinProgram(
                   programOf(obr::ZbinKind::Shared, makeSharedModule(), 0, 16));
             },
             {"ZBIN emitter EntryInvalid"});
  expectFail("reject object nonzero entry",
             [&] {
               (void)obr::emitZbinProgram(
                   programOf(obr::ZbinKind::Object, makeObjectModule(), 16, 0));
             },
             {"ZBIN emitter EntryInvalid"});
  expectFail("reject object nonzero stack",
             [&] {
               (void)obr::emitZbinProgram(
                   programOf(obr::ZbinKind::Object, makeObjectModule(), 0, 16));
             },
             {"ZBIN emitter EntryInvalid"});

  expectFail("reject shared without symbols",
             [&] {
               obr::ZbinModuleSpec module = makeSharedModule();
               module.symbols.clear();
               module.relocations.clear();
               (void)obr::emitZbinShared(module);
             },
             {"ZBIN emitter InvalidSymbol", "共享库"});
  expectFail("reject shared without export",
             [&] {
               obr::ZbinModuleSpec module = makeSharedModule();
               for (obr::ZbinSymbolSpec& symbol : module.symbols) {
                 if (symbol.binding == obr::ZbinSymbolBinding::Export) {
                   symbol.binding = obr::ZbinSymbolBinding::Local;
                 }
               }
               (void)obr::emitZbinShared(module);
             },
             {"ZBIN emitter InvalidSymbol", "共享库"});
  expectFail("reject executable unresolved strong import",
             [&] {
               obr::ZbinModuleSpec module = makeMinimalHaltModule();
               obr::ZbinSymbolSpec sym;
               sym.name = "missing";
               sym.binding = obr::ZbinSymbolBinding::Import;
               module.symbols = {sym};
               (void)obr::emitZbinExecutable(module, 0, 65536);
             },
             {"ZBIN emitter UnresolvedStrongSymbol", "missing"});
  expectFail("reject driver unresolved strong import",
             [&] {
               obr::ZbinModuleSpec module = makeDriverModule();
               obr::ZbinSymbolSpec sym;
               sym.name = "missing";
               sym.binding = obr::ZbinSymbolBinding::Import;
               module.symbols = {sym};
               (void)obr::emitZbinDriver(module, 16, 4096);
             },
             {"ZBIN emitter UnresolvedStrongSymbol", "missing"});
  expectFail("reject shared unresolved strong import",
             [&] {
               obr::ZbinModuleSpec module = makeSharedModule();
               obr::ZbinSymbolSpec sym;
               sym.name = "missing_static";
               sym.binding = obr::ZbinSymbolBinding::Import;
               module.symbols.push_back(sym);
               (void)obr::emitZbinShared(module);
             },
             {"ZBIN emitter UnresolvedStrongSymbol", "missing_static"});

  auto expectSymbolFail = [&](const std::string& name, const obr::ZbinModuleSpec& base,
                              const std::vector<obr::ZbinSymbolSpec>& symbols,
                              const std::vector<std::string>& needles) {
    expectFail(
        name,
        [&] {
          obr::ZbinModuleSpec module = base;
          module.symbols = symbols;
          module.relocations.clear();
          (void)obr::emitZbinObject(module);
        },
        needles);
  };
  {
    obr::ZbinSymbolSpec emptyName;
    emptyName.name = "ok";
    emptyName.binding = obr::ZbinSymbolBinding::Local;
    emptyName.section = obr::ZbinSectionType::Code;
    emptyName.size = 16;
    obr::ZbinSymbolSpec bad = emptyName;
    bad.name.clear();
    expectSymbolFail("reject empty symbol name", makeObjectModule(), {bad},
                     {"ZBIN emitter InvalidName", "为空"});
    bad.name = std::string("a\0b", 3);
    expectSymbolFail("reject NUL symbol name", makeObjectModule(), {bad},
                     {"ZBIN emitter InvalidName", "NUL"});
    bad.name = "\xC0\x80";
    expectSymbolFail("reject invalid UTF-8 symbol name", makeObjectModule(), {bad},
                     {"ZBIN emitter InvalidName", "UTF-8"});
    obr::ZbinSymbolSpec badModule = emptyName;
    badModule.binding = obr::ZbinSymbolBinding::Import;
    badModule.size = 0;
    badModule.module = "bad-name";
    expectSymbolFail("reject bad import module name", makeObjectModule(), {badModule},
                     {"ZBIN emitter InvalidName", "bad-name"});
    badModule.module = "a..b";
    expectSymbolFail("reject double-dot import module", makeObjectModule(), {badModule},
                     {"ZBIN emitter InvalidName"});
    badModule.module = ".x";
    expectSymbolFail("reject leading-dot import module", makeObjectModule(), {badModule},
                     {"ZBIN emitter InvalidName"});
    badModule.module = "1abc";
    expectSymbolFail("reject digit-leading import module", makeObjectModule(), {badModule},
                     {"ZBIN emitter InvalidName"});

    obr::ZbinSymbolSpec badBinding = emptyName;
    badBinding.binding = static_cast<obr::ZbinSymbolBinding>(7);
    expectSymbolFail("reject invalid binding", makeObjectModule(), {badBinding},
                     {"ZBIN emitter InvalidSymbol", "binding"});
    obr::ZbinSymbolSpec definedWithModule = emptyName;
    definedWithModule.module = "lib.io";
    expectSymbolFail("reject defined symbol with module", makeObjectModule(), {definedWithModule},
                     {"ZBIN emitter InvalidSymbol", "module"});
    obr::ZbinSymbolSpec badSection = emptyName;
    badSection.section = obr::ZbinSectionType::Str;
    expectSymbolFail("reject symbol in STR section", makeObjectModule(), {badSection},
                     {"ZBIN emitter SectionInvalid", "STR"});
    obr::ZbinSymbolSpec missingSection = emptyName;
    missingSection.section = obr::ZbinSectionType::Ro;
    obr::ZbinModuleSpec noRo = makeObjectModule();
    noRo.ro.clear();
    expectSymbolFail("reject symbol in absent RO section", noRo, {missingSection},
                     {"ZBIN emitter SectionInvalid", "RO"});
    obr::ZbinSymbolSpec zeroSize = emptyName;
    zeroSize.size = 0;
    expectSymbolFail("reject zero-size symbol", makeObjectModule(), {zeroSize},
                     {"ZBIN emitter InvalidSymbol", "size"});
    obr::ZbinSymbolSpec outOfRange = emptyName;
    outOfRange.size = 48;
    expectSymbolFail("reject symbol beyond CODE", makeObjectModule(), {outOfRange},
                     {"ZBIN emitter InvalidSymbol", "范围越界"});
    obr::ZbinSymbolSpec codeUnaligned = emptyName;
    codeUnaligned.offset = 8;
    codeUnaligned.size = 8;
    expectSymbolFail("reject CODE symbol offset/size not 16 B multiple", makeObjectModule(),
                     {codeUnaligned}, {"ZBIN emitter InvalidSymbol", "16 B"});
    obr::ZbinSymbolSpec dataOut = emptyName;
    dataOut.section = obr::ZbinSectionType::Data;
    dataOut.offset = 12;
    dataOut.size = 8;
    expectSymbolFail("reject DATA symbol beyond memorySize", makeObjectModule(), {dataOut},
                     {"ZBIN emitter InvalidSymbol", "范围越界"});
    obr::ZbinSymbolSpec importOffset = emptyName;
    importOffset.binding = obr::ZbinSymbolBinding::Import;
    importOffset.offset = 4;
    expectSymbolFail("reject import with offset", makeObjectModule(), {importOffset},
                     {"ZBIN emitter InvalidSymbol", "导入符号"});
    importOffset.offset = 0;
    importOffset.size = 4;
    expectSymbolFail("reject import with size", makeObjectModule(), {importOffset},
                     {"ZBIN emitter InvalidSymbol", "导入符号"});

    obr::ZbinSymbolSpec dupA = emptyName;
    dupA.name = "dup";
    dupA.binding = obr::ZbinSymbolBinding::Export;
    dupA.size = 16;
    obr::ZbinSymbolSpec dupB = dupA;
    dupB.offset = 16;
    expectSymbolFail("reject duplicate export", makeObjectModule(), {dupA, dupB},
                     {"ZBIN emitter DuplicateExport", "dup"});
  }

  auto expectRelocFail = [&](const std::string& name, const obr::ZbinModuleSpec& module,
                             const std::vector<std::string>& needles) {
    expectFail(name, [&] { (void)obr::emitZbinObject(module); }, needles);
  };
  auto makeRelocModule = [](obr::ZbinSectionType section, uint64_t offset, uint64_t symbol,
                            obr::ZbinRelocationKind kind) {
    obr::ZbinModuleSpec module = makeObjectModule();
    obr::ZbinRelocationSpec rel;
    rel.section = section;
    rel.offset = offset;
    rel.symbol = symbol;
    rel.kind = kind;
    rel.addend = 0;
    module.relocations = {rel};
    return module;
  };
  {
    obr::ZbinModuleSpec relocNoSym = makeRelocModule(obr::ZbinSectionType::Code, 8, 0,
                                                     obr::ZbinRelocationKind::Address);
    relocNoSym.symbols.clear();
    expectRelocFail("reject REL without SYM", relocNoSym, {"ZBIN emitter InvalidRelocation", "SYM"});
  }
  expectRelocFail("reject REL unknown kind 0",
                  makeRelocModule(obr::ZbinSectionType::Code, 8, 0,
                                  static_cast<obr::ZbinRelocationKind>(0)),
                  {"ZBIN emitter InvalidRelocation", "kind"});
  expectRelocFail("reject REL unknown kind 3",
                  makeRelocModule(obr::ZbinSectionType::Code, 8, 0,
                                  static_cast<obr::ZbinRelocationKind>(3)),
                  {"ZBIN emitter InvalidRelocation", "kind"});
  expectRelocFail("reject REL symbol out of range",
                  makeRelocModule(obr::ZbinSectionType::Code, 8, 99, obr::ZbinRelocationKind::Address),
                  {"ZBIN emitter InvalidRelocation", "symbol"});
  expectRelocFail("reject REL target STR",
                  makeRelocModule(obr::ZbinSectionType::Str, 0, 0, obr::ZbinRelocationKind::Address),
                  {"ZBIN emitter InvalidRelocation", "CODE/RO/DATA"});
  {
    obr::ZbinModuleSpec missingRo = makeMinimalRelocObject();
    missingRo.relocations[0].section = obr::ZbinSectionType::Ro;
    missingRo.relocations[0].offset = 0;
    expectRelocFail("reject REL target absent RO", missingRo,
                    {"ZBIN emitter InvalidRelocation", "RO"});
  }
  expectRelocFail("reject REL unaligned offset",
                  makeRelocModule(obr::ZbinSectionType::Code, 4, 0, obr::ZbinRelocationKind::Address),
                  {"ZBIN emitter InvalidRelocation", "8 B"});
  expectRelocFail("reject REL at CODE end",
                  makeRelocModule(obr::ZbinSectionType::Code, 32, 0, obr::ZbinRelocationKind::Address),
                  {"ZBIN emitter InvalidRelocation", "越界"});
  {
    obr::ZbinModuleSpec straddle =
        makeRelocModule(obr::ZbinSectionType::Data, 8, 3, obr::ZbinRelocationKind::Address);
    straddle.dataMemorySize = 12;
    expectRelocFail("reject REL straddling DATA memory end", straddle,
                    {"ZBIN emitter InvalidRelocation", "越界"});
  }
  {
    obr::ZbinModuleSpec unsorted =
        makeRelocModule(obr::ZbinSectionType::Code, 24, 0, obr::ZbinRelocationKind::Address);
    obr::ZbinRelocationSpec second;
    second.section = obr::ZbinSectionType::Code;
    second.offset = 8;
    second.symbol = 0;
    second.kind = obr::ZbinRelocationKind::Address;
    unsorted.relocations.push_back(second);
    expectRelocFail("reject REL unsorted offsets", unsorted,
                    {"ZBIN emitter RelocationOrder", "升序"});
  }
  {
    obr::ZbinModuleSpec duplicate =
        makeRelocModule(obr::ZbinSectionType::Code, 8, 0, obr::ZbinRelocationKind::Address);
    duplicate.relocations.push_back(duplicate.relocations[0]);
    expectRelocFail("reject REL equal/overlapping offset", duplicate,
                    {"ZBIN emitter RelocationOrder"});
  }
  {
    obr::ZbinModuleSpec sectionOrder =
        makeRelocModule(obr::ZbinSectionType::Data, 0, 3, obr::ZbinRelocationKind::Address);
    obr::ZbinRelocationSpec second;
    second.section = obr::ZbinSectionType::Code;
    second.offset = 8;
    second.symbol = 0;
    second.kind = obr::ZbinRelocationKind::Address;
    sectionOrder.relocations.push_back(second);
    expectRelocFail("reject REL unsorted sections", sectionOrder,
                    {"ZBIN emitter RelocationOrder", "升序"});
  }

  expectFail("emitZbinImage rejects bad CODE rights",
             [&] {
               obr::ZbinImage image = obr::buildZbinProgramImage(
                   programOf(obr::ZbinKind::Executable, makeExecutableModule(), 16, 65536));
               image.sections[0].rights = 7;
               (void)obr::emitZbinImage(image);
             },
             {"ZBIN", "rights"});
  expectFail("emitZbinImage rejects zero rights",
             [&] {
               obr::ZbinImage image = obr::buildZbinProgramImage(
                   programOf(obr::ZbinKind::Executable, makeExecutableModule(), 16, 65536));
               image.sections[0].rights = 0;
               (void)obr::emitZbinImage(image);
             },
             {"ZBIN", "rights"});
  expectFail("emitZbinImage rejects writable RO rights",
             [&] {
               obr::ZbinImage image = obr::buildZbinProgramImage(
                   programOf(obr::ZbinKind::Executable, makeExecutableModule(), 16, 65536));
               image.sections[1].rights = 3;
               (void)obr::emitZbinImage(image);
             },
             {"ZBIN", "rights"});
  expectFail("emitZbinImage rejects executable DATA rights",
             [&] {
               obr::ZbinImage image = obr::buildZbinProgramImage(
                   programOf(obr::ZbinKind::Executable, makeExecutableModule(), 16, 65536));
               image.sections[2].rights = 5;
               (void)obr::emitZbinImage(image);
             },
             {"ZBIN", "rights"});
  expectFail("emitZbinImage rejects CODE alignment 8",
             [&] {
               obr::ZbinImage image = obr::buildZbinProgramImage(
                   programOf(obr::ZbinKind::Executable, makeExecutableModule(), 16, 65536));
               image.sections[0].alignment = 8;
               (void)obr::emitZbinImage(image);
             },
             {"ZBIN", "alignment"});
  expectFail("emitZbinImage rejects non-DATA extension",
             [&] {
               obr::ZbinImage image = obr::buildZbinProgramImage(
                   programOf(obr::ZbinKind::Executable, makeExecutableModule(), 16, 65536));
               image.sections[1].memorySize = image.sections[1].fileSize + 8;
               (void)obr::emitZbinImage(image);
             },
             {"ZBIN"});
  expectFail("emitZbinImage rejects DATA memorySize below fileSize",
             [&] {
               obr::ZbinImage image = obr::buildZbinProgramImage(
                   programOf(obr::ZbinKind::Executable, makeExecutableModule(), 16, 65536));
               image.sections[2].memorySize = 4;
               (void)obr::emitZbinImage(image);
             },
             {"ZBIN"});
  expectFail("emitZbinImage rejects unsorted sections",
             [&] {
               obr::ZbinImage image = obr::buildZbinProgramImage(
                   programOf(obr::ZbinKind::Executable, makeExecutableModule(), 16, 65536));
               std::swap(image.sections[0], image.sections[1]);
               (void)obr::emitZbinImage(image);
             },
             {"ZBIN"});
  expectFail("emitZbinImage rejects bad header flags",
             [&] {
               obr::ZbinImage image = obr::buildZbinProgramImage(
                   programOf(obr::ZbinKind::Executable, makeExecutableModule(), 16, 65536));
               image.header.flags = 1;
               (void)obr::emitZbinImage(image);
             },
             {"ZBIN", "flags"});
  expectFail("emitZbinImage rejects wrong format version",
             [&] {
               obr::ZbinImage image = obr::buildZbinProgramImage(
                   programOf(obr::ZbinKind::Executable, makeExecutableModule(), 16, 65536));
               image.header.formatVersion = 2;
               (void)obr::emitZbinImage(image);
             },
             {"ZBIN", "formatVersion"});
}

void testArchiveNegatives() {
  const std::vector<uint8_t> objectBytes = obr::emitZbinObject(makeSimpleObjectModule());
  const std::vector<uint8_t> richObjectBytes = obr::emitZbinObject(makeObjectModule());
  const std::vector<uint8_t> execBytes = obr::emitZbinExecutable(makeMinimalHaltModule(), 0, 65536);
  const std::vector<uint8_t> sharedBytes = obr::emitZbinShared(makeSharedModule());
  obr::ZbinArchiveMember good;
  good.name = "ok.zlo";
  good.object = objectBytes;
  obr::ZbinArchiveMember nestedMember;
  nestedMember.name = "nested.zla";
  nestedMember.object = obr::emitZbinArchive(obr::ZbinArchiveSpec{{good}, obr::ZbinArchiveOrder::InputOrder});

  auto expectArchiveFail = [&](const std::string& name,
                               const std::vector<obr::ZbinArchiveMember>& members,
                               const std::vector<std::string>& needles) {
    expectFail(
        name,
        [&] {
          (void)obr::emitZbinArchive(
              obr::ZbinArchiveSpec{members, obr::ZbinArchiveOrder::InputOrder});
        },
        needles);
  };

  expectFail("reject empty archive",
             [&] {
               (void)obr::emitZbinArchive(obr::ZbinArchiveSpec{{}, obr::ZbinArchiveOrder::InputOrder});
             },
             {"ZBIN emitter ArchiveInvalid"});
  {
    obr::ZbinArchiveMember bad = good;
    bad.name.clear();
    expectArchiveFail("reject empty member name", {bad},
                      {"ZBIN emitter ArchiveMemberInvalid", "为空"});
    bad.name = std::string("a\0b", 3);
    expectArchiveFail("reject NUL member name", {bad},
                      {"ZBIN emitter ArchiveMemberInvalid", "NUL"});
    bad.name = "dir/member.zlo";
    expectArchiveFail("reject slash member name", {bad},
                      {"ZBIN emitter ArchiveMemberInvalid", "斜线"});
    bad.name = "\xC0\x80";
    expectArchiveFail("reject invalid UTF-8 member name", {bad},
                      {"ZBIN emitter ArchiveMemberInvalid", "UTF-8"});
    obr::ZbinArchiveMember dup = good;
    expectArchiveFail("reject duplicate member names", {good, dup},
                      {"ZBIN emitter ArchiveMemberInvalid", "重复"});
    obr::ZbinArchiveMember shortObject = good;
    shortObject.name = "short.zlo";
    shortObject.object.assign(32, 0);
    expectArchiveFail("reject truncated member object", {shortObject},
                      {"ZBIN emitter ArchiveMemberInvalid", "完整"});
    obr::ZbinArchiveMember zeroObject = good;
    zeroObject.name = "zero.zlo";
    zeroObject.object.assign(64, 0);
    expectArchiveFail("reject non-ZBIN member object", {zeroObject},
                      {"ZBIN emitter ArchiveMemberInvalid", "无效"});
    obr::ZbinArchiveMember execMember = good;
    execMember.name = "exec";
    execMember.object = execBytes;
    expectArchiveFail("reject executable archive member", {execMember},
                      {"ZBIN emitter ArchiveMemberInvalid", "kind=4"});
    obr::ZbinArchiveMember sharedMember = good;
    sharedMember.name = "lib.zdll";
    sharedMember.object = sharedBytes;
    expectArchiveFail("reject shared archive member", {sharedMember},
                      {"ZBIN emitter ArchiveMemberInvalid", "kind=4"});
    expectArchiveFail("reject nested archive member", {nestedMember},
                      {"ZBIN emitter NestedArchive", "嵌套"});
    obr::ZbinArchiveMember trailing = good;
    trailing.name = "trailing.zlo";
    trailing.object.push_back(0);
    expectArchiveFail("reject member object with trailing byte", {trailing},
                      {"ZBIN emitter ArchiveMemberInvalid"});
    obr::ZbinArchiveMember richMember = good;
    richMember.name = "rich.zlo";
    richMember.object = richObjectBytes;
    expectOk("archive accepts rich object member baseline", [&] {
      const std::vector<uint8_t> bytes = obr::emitZbinArchive(
          obr::ZbinArchiveSpec{{richMember}, obr::ZbinArchiveOrder::InputOrder});
      const obr::ZbinImage parsed = obr::parseZbinBytes(bytes, "rich-archive");
      expectTrue(parsed.members.size() == 1 && parsed.members[0].name == "rich.zlo" &&
                     parsed.members[0].object == richObjectBytes,
                 "rich archive member roundtrip");
    });
  }
  expectFail("sortZbinArchiveMembers rejects unknown order",
             [&] {
               (void)obr::sortZbinArchiveMembers({good}, static_cast<obr::ZbinArchiveOrder>(9));
             },
             {"ZBIN emitter InvalidArgument"});
  expectFail("emitter rejects unknown archive order",
             [&] {
               (void)obr::emitZbinArchive(
                   obr::ZbinArchiveSpec{{good}, static_cast<obr::ZbinArchiveOrder>(9)});
             },
             {"ZBIN emitter InvalidArgument"});
}

void testLinkBridge() {
  auto makeLinkObject = [](const std::string& exportName, const std::string& importName,
                           uint64_t importOffset, bool withData) {
    obr::ZbinModuleSpec module;
    module.code = {inst("const r1,0,0,0,0,1"), inst("const r2,0,0,0,0,2"), inst("halt")};
    if (withData) {
      module.data.assign(8, 0x77);
      module.dataMemorySize = 32;
    }
    obr::ZbinSymbolSpec exp;
    exp.name = exportName;
    exp.binding = obr::ZbinSymbolBinding::Export;
    exp.section = obr::ZbinSectionType::Code;
    exp.size = 48;
    module.symbols.push_back(exp);
    if (withData) {
      obr::ZbinSymbolSpec dataSym;
      dataSym.name = exportName + "_data";
      dataSym.binding = obr::ZbinSymbolBinding::Local;
      dataSym.section = obr::ZbinSectionType::Data;
      dataSym.size = 8;
      module.symbols.push_back(dataSym);
    }
    if (!importName.empty()) {
      obr::ZbinSymbolSpec imp;
      imp.name = importName;
      imp.binding = obr::ZbinSymbolBinding::Import;
      module.symbols.push_back(imp);
      obr::ZbinRelocationSpec rel;
      rel.section = obr::ZbinSectionType::Code;
      rel.offset = importOffset;
      rel.symbol = static_cast<uint64_t>(module.symbols.size() - 1);
      rel.kind = obr::ZbinRelocationKind::Address;
      rel.addend = 0;
      module.relocations.push_back(rel);
    }
    return module;
  };

  expectOk("link two objects merges/resolves and emits executable", [&] {
    const std::vector<uint8_t> rootBytes =
        obr::emitZbinObject(makeLinkObject("main", "helper", 8, false));
    const std::vector<uint8_t> libBytes =
        obr::emitZbinObject(makeLinkObject("helper", "", 0, true));
    obr::ZbinLinkInput input;
    input.objects = {rootBytes, libBytes};
    obr::ZbinLinkOptions options;
    options.kind = obr::ZbinKind::Executable;
    options.entrySymbol = "main";
    options.stackBytes = 65536;
    const obr::ZbinLinkPlan plan = obr::planZbinLink(input, options);
    expectTrue(plan.kind == obr::ZbinKind::Executable && plan.code.size() == 6 &&
                   plan.entryOffset == 0 && plan.stackBytes == 65536,
               "link plan header/entry/stack");
    expectTrue(plan.code[0].opcode == 1 && plan.code[1].opcode == 1 && plan.code[2].opcode == 40 &&
                   plan.code[3].opcode == 1 && plan.code[5].opcode == 40,
               "link plan concatenated code order");
    expectTrue(plan.data.size() == 8 && plan.dataMemorySize == 32,
               "link plan DATA zero-fill memorySize preserved");
    expectTrue(plan.symbols.size() == 3 && plan.symbols[0].name == "main" &&
                   plan.symbols[0].binding == obr::ZbinSymbolBinding::Export &&
                   plan.symbols[1].name == "helper" &&
                   plan.symbols[1].binding == obr::ZbinSymbolBinding::Export &&
                   plan.symbols[1].offset == 48 && plan.symbols[2].name == "helper_data" &&
                   plan.symbols[2].section == obr::ZbinSectionType::Data,
               "link plan merged symbols");
    expectTrue(plan.relocations.size() == 1 &&
                   plan.relocations[0].symbol == 1 && plan.relocations[0].offset == 8,
               "link plan reloc resolves strong import to export");
    const std::vector<uint8_t> bytes = obr::emitZbinLink(input, options);
    expectTrue(bytes == obr::emitZbinLink(input, options), "linked executable deterministic");
    const obr::ZbinImage image = obr::parseZbinBytes(bytes, "linked-executable");
    expectTrue(image.header.kind == 1 && image.header.entry == 0 &&
                   image.header.stackBytes == 65536 && image.symbols.size() == 3 &&
                   image.relocations.size() == 1,
               "linked executable parsed");
    expectTrue(image.symbols[1].name == "helper" && image.symbols[1].offset == 48 &&
                   image.relocations[0].symbol == 1 && image.relocations[0].offset == 8,
               "linked executable symbol/reloc translated");
    expectTrue(obr::encodeZbin(image) == bytes, "linked executable reencode exact");
    ++gLinkChecks;
    ++gLinkChecks;
    ++gRoundtrips;
    ++gDeterminismChecks;
  });

  expectOk("link archive selection pulls only needed members in order", [&] {
    const std::vector<uint8_t> rootBytes =
        obr::emitZbinObject(makeLinkObject("main", "dep", 8, false));
    const std::vector<uint8_t> unusedBytes =
        obr::emitZbinObject(makeLinkObject("unused", "", 0, false));
    const std::vector<uint8_t> depBytes =
        obr::emitZbinObject(makeLinkObject("dep", "leaf", 8, false));
    const std::vector<uint8_t> leafBytes =
        obr::emitZbinObject(makeLinkObject("leaf", "", 0, false));
    obr::ZbinArchiveMember aUnused{"a_unused.zlo", unusedBytes};
    obr::ZbinArchiveMember bDep{"b_dep.zlo", depBytes};
    obr::ZbinArchiveMember cLeaf{"c_leaf.zlo", leafBytes};
    const std::vector<uint8_t> archive1 =
        obr::emitZbinArchive(obr::ZbinArchiveSpec{{aUnused, bDep}, obr::ZbinArchiveOrder::InputOrder});
    const std::vector<uint8_t> archive2 =
        obr::emitZbinArchive(obr::ZbinArchiveSpec{{cLeaf}, obr::ZbinArchiveOrder::InputOrder});
    obr::ZbinLinkInput input;
    input.objects = {rootBytes};
    input.archives = {archive1, archive2};
    obr::ZbinLinkOptions options;
    options.kind = obr::ZbinKind::Executable;
    options.entrySymbol = "main";
    options.stackBytes = 4096;
    const obr::ZbinLinkPlan plan = obr::planZbinLink(input, options);
    expectTrue(plan.selectedArchiveMembers.size() == 2 &&
                   plan.selectedArchiveMembers[0] == "archive#0/b_dep.zlo" &&
                   plan.selectedArchiveMembers[1] == "archive#1/c_leaf.zlo",
               "archive member selection order/repeat");
    expectTrue(plan.code.size() == 9, "archive selection merged code 3 objects");
    expectTrue(plan.symbols.size() == 3 && plan.symbols[0].name == "main" &&
                   plan.symbols[1].name == "dep" && plan.symbols[2].name == "leaf",
               "archive linker omits unused member exports");
    bool hasUnused = false;
    for (const obr::ZbinSymbolSpec& symbol : plan.symbols) {
      if (symbol.name == "unused") hasUnused = true;
    }
    expectTrue(!hasUnused, "unused archive member not linked");
    const std::vector<uint8_t> bytes = obr::emitZbinLink(input, options);
    const obr::ZbinImage image = obr::parseZbinBytes(bytes, "linked-archive");
    expectTrue(image.header.kind == 1 && image.symbols.size() == 3 &&
                   image.relocations.size() == 2,
               "linked archive executable symbols/relocs");
    expectTrue(obr::emitZbinLink(input, options) == bytes, "linked archive deterministic");
    ++gLinkChecks;
    ++gLinkChecks;
    ++gRoundtrips;
    ++gDeterminismChecks;
  });

  expectOk("link shared preserves dynamic import and checks exports", [&] {
    obr::ZbinModuleSpec module;
    module.code = {inst("const r1,0,0,0,0,1"), inst("halt")};
    module.symbols.push_back(obr::ZbinSymbolSpec{"init", obr::ZbinSymbolBinding::Export,
                                                  obr::ZbinSectionType::Code, 0, 32, ""});
    module.symbols.push_back(obr::ZbinSymbolSpec{"puts", obr::ZbinSymbolBinding::Import,
                                                  obr::ZbinSectionType::Code, 0, 0, "lib.io"});
    obr::ZbinRelocationSpec rel;
    rel.section = obr::ZbinSectionType::Code;
    rel.offset = 8;
    rel.symbol = 1;
    rel.kind = obr::ZbinRelocationKind::Address;
    module.relocations.push_back(rel);
    obr::ZbinLinkInput input;
    input.objects = {obr::emitZbinObject(module)};
    obr::ZbinLinkOptions options;
    options.kind = obr::ZbinKind::Shared;
    const obr::ZbinLinkPlan plan = obr::planZbinLink(input, options);
    expectTrue(plan.symbols.size() == 2 && plan.symbols[1].binding == obr::ZbinSymbolBinding::Import &&
                   plan.symbols[1].module == "lib.io",
               "linked shared keeps dynamic import");
    const std::vector<uint8_t> bytes = obr::emitZbinLink(input, options);
    const obr::ZbinImage image = obr::parseZbinBytes(bytes, "linked-shared");
    expectTrue(image.header.kind == 2 && image.header.entry == 0 && image.header.stackBytes == 0 &&
                   image.symbols[1].moduleName == "lib.io" && image.relocations.size() == 1,
               "linked shared parsed");
    expectTrue(obr::emitZbinLink(input, options) == bytes, "linked shared deterministic");
    ++gLinkChecks;
    ++gRoundtrips;
    ++gDeterminismChecks;
  });

  expectOk("link driver resolves entry symbol", [&] {
    obr::ZbinModuleSpec module;
    module.code = {inst("nop"), inst("halt")};
    module.symbols.push_back(obr::ZbinSymbolSpec{"start", obr::ZbinSymbolBinding::Export,
                                                  obr::ZbinSectionType::Code, 0, 32, ""});
    obr::ZbinLinkInput input;
    input.objects = {obr::emitZbinObject(module)};
    obr::ZbinLinkOptions options;
    options.kind = obr::ZbinKind::Driver;
    options.entrySymbol = "start";
    options.entryOffset = 1;  /* both specified -> rejected in negative test, overridden below */
    expectFail("link entrySymbol and entryOffset conflict",
               [&] { (void)obr::planZbinLink(input, options); },
               {"ZBIN emitter EntryInvalid"});
    options.entryOffset = 0;
    options.stackBytes = 8192;
    const std::vector<uint8_t> bytes = obr::emitZbinLink(input, options);
    const obr::ZbinImage image = obr::parseZbinBytes(bytes, "linked-driver");
    expectTrue(image.header.kind == 3 && image.header.entry == 0 &&
                   image.header.stackBytes == 8192,
               "linked driver header");
    ++gLinkChecks;
  });

  expectOk("link merges DATA extensions preserving memory layout", [&] {
    obr::ZbinModuleSpec a;
    a.code = {inst("halt")};
    a.data.assign(8, 0xAA);
    a.dataMemorySize = 32;
    a.symbols.push_back(obr::ZbinSymbolSpec{"a", obr::ZbinSymbolBinding::Export,
                                            obr::ZbinSectionType::Code, 0, 16, ""});
    a.symbols.push_back(obr::ZbinSymbolSpec{"b", obr::ZbinSymbolBinding::Local,
                                            obr::ZbinSectionType::Data, 0, 8, ""});
    obr::ZbinModuleSpec b;
    b.code = {inst("halt")};
    b.data.assign(4, 0xBB);
    b.symbols.push_back(obr::ZbinSymbolSpec{"c", obr::ZbinSymbolBinding::Export,
                                            obr::ZbinSectionType::Code, 0, 16, ""});
    b.symbols.push_back(obr::ZbinSymbolSpec{"c_data", obr::ZbinSymbolBinding::Local,
                                            obr::ZbinSectionType::Data, 0, 4, ""});
    obr::ZbinLinkInput input;
    input.objects = {obr::emitZbinObject(a), obr::emitZbinObject(b)};
    obr::ZbinLinkOptions options;
    options.kind = obr::ZbinKind::Executable;
    options.entrySymbol = "a";
    options.stackBytes = 16;
    const obr::ZbinLinkPlan plan = obr::planZbinLink(input, options);
    expectTrue(plan.data.size() == 36 && plan.dataMemorySize == 36 &&
                   plan.data[0] == 0xAA && plan.data[7] == 0xAA,
               "link DATA extension header bytes");
    bool interiorZero = true;
    for (std::size_t index = 8; index < 32; index += 1) {
      if (plan.data[index] != 0) interiorZero = false;
    }
    expectTrue(interiorZero, "link DATA extension interior zero-filled");
    expectTrue(plan.data[32] == 0xBB && plan.data[35] == 0xBB,
               "second object DATA lands after aligned memory extension");
    bool foundB = false;
    bool foundCData = false;
    for (const obr::ZbinSymbolSpec& symbol : plan.symbols) {
      if (symbol.name == "b") {
        foundB = true;
        expectTrue(symbol.offset == 0, "first object DATA symbol offset preserved");
      }
      if (symbol.name == "c_data") {
        foundCData = true;
        expectTrue(symbol.offset == 32, "second object DATA symbol offset shifted to 32");
      }
    }
    expectTrue(foundB && foundCData, "DATA symbols carried into link plan");
    ++gLinkChecks;
  });

  expectOk("linked executable relocation batch application", [&] {
    const std::vector<uint8_t> rootBytes =
        obr::emitZbinObject(makeLinkObject("main", "helper", 8, false));
    const std::vector<uint8_t> libBytes =
        obr::emitZbinObject(makeLinkObject("helper", "", 0, false));
    obr::ZbinLinkInput input;
    input.objects = {rootBytes, libBytes};
    obr::ZbinLinkOptions options;
    options.kind = obr::ZbinKind::Executable;
    options.entrySymbol = "main";
    options.stackBytes = 65536;
    obr::ZbinImage image = obr::parseZbinBytes(obr::emitZbinLink(input, options), "linked-apply");
    std::vector<uint64_t> bases(image.sections.size(), 0);
    bases[0] = 0x4000;
    bases[2] = 0x100000;
    const std::vector<obr::ZbinAppliedRelocation> applied =
        obr::applyZbinRelocations(image, bases);
    expectTrue(applied.size() == 1 && applied[0].value == 0x4030,
               "linked reloc resolves helper at merged CODE offset 48");
    const obr::Zcp3Instruction patched =
        obr::decodeZcp3(std::span<const uint8_t>(image.sections[0].data.data(), 16));
    expectTrue(patched.opcode == 1 && patched.I == 0x4030,
               "linked relocated const instruction remains valid");
    ++gLinkChecks;
    ++gRelocationCases;
  });

  expectFail("link rejects empty root objects",
             [&] {
               obr::ZbinLinkInput input;
               obr::ZbinLinkOptions options;
               options.stackBytes = 65536;
               (void)obr::planZbinLink(input, options);
             },
             {"ZBIN emitter LinkError", "根对象"});
  expectFail("link rejects non-object root bytes",
             [&] {
               obr::ZbinLinkInput input;
               input.objects = {obr::emitZbinExecutable(makeMinimalHaltModule(), 0, 65536)};
               obr::ZbinLinkOptions options;
               options.stackBytes = 65536;
               (void)obr::planZbinLink(input, options);
             },
             {"ZBIN emitter InvalidKind", "kind=4"});
  expectFail("link rejects non-archive archive bytes",
             [&] {
               obr::ZbinLinkInput input;
               input.objects = {obr::emitZbinObject(makeSimpleObjectModule())};
               input.archives = {obr::emitZbinObject(makeSimpleObjectModule())};
               obr::ZbinLinkOptions options;
               options.stackBytes = 65536;
               (void)obr::planZbinLink(input, options);
             },
             {"ZBIN emitter InvalidKind", "kind=5"});
  expectFail("link rejects duplicate strong definitions",
             [&] {
               obr::ZbinLinkInput input;
               input.objects = {obr::emitZbinObject(makeLinkObject("dup", "", 0, false)),
                                obr::emitZbinObject(makeLinkObject("dup", "", 0, false))};
               obr::ZbinLinkOptions options;
               options.kind = obr::ZbinKind::Executable;
               options.entryOffset = 0;
               options.stackBytes = 65536;
               (void)obr::planZbinLink(input, options);
             },
             {"ZBIN emitter LinkError", "重复强定义", "dup"});
  expectFail("link rejects unresolved strong symbol",
             [&] {
               obr::ZbinLinkInput input;
               input.objects = {obr::emitZbinObject(makeLinkObject("main", "missing", 8, false))};
               obr::ZbinLinkOptions options;
               options.kind = obr::ZbinKind::Executable;
               options.entrySymbol = "main";
               options.stackBytes = 65536;
               (void)obr::planZbinLink(input, options);
             },
             {"ZBIN emitter UnresolvedStrongSymbol", "missing"});
  expectFail("link rejects archive unresolved when no member matches",
             [&] {
               const std::vector<uint8_t> rootBytes =
                   obr::emitZbinObject(makeLinkObject("main", "missing", 8, false));
               obr::ZbinArchiveMember unused{"unused.zlo",
                                             obr::emitZbinObject(makeLinkObject("other", "", 0, false))};
               const std::vector<uint8_t> archive =
                   obr::emitZbinArchive(obr::ZbinArchiveSpec{{unused}, obr::ZbinArchiveOrder::InputOrder});
               obr::ZbinLinkInput input;
               input.objects = {rootBytes};
               input.archives = {archive};
               obr::ZbinLinkOptions options;
               options.entrySymbol = "main";
               options.stackBytes = 65536;
               const obr::ZbinLinkPlan plan = obr::planZbinLink(input, options);
               expectTrue(plan.selectedArchiveMembers.empty(), "no archive member selected");
               (void)plan;
             },
             {"ZBIN emitter UnresolvedStrongSymbol", "missing"});
  expectFail("link entry symbol missing",
             [&] {
               obr::ZbinLinkInput input;
               input.objects = {obr::emitZbinObject(makeLinkObject("main", "", 0, false))};
               obr::ZbinLinkOptions options;
               options.kind = obr::ZbinKind::Executable;
               options.entrySymbol = "nope";
               options.stackBytes = 65536;
               (void)obr::planZbinLink(input, options);
             },
             {"ZBIN emitter EntryInvalid", "nope"});
  expectFail("link entry symbol in RO rejected",
             [&] {
               obr::ZbinModuleSpec module;
               module.code = {inst("halt")};
               module.ro.assign(8, 0x11);
               module.symbols.push_back(obr::ZbinSymbolSpec{"bad", obr::ZbinSymbolBinding::Export,
                                                             obr::ZbinSectionType::Ro, 0, 8, ""});
               obr::ZbinLinkInput input;
               input.objects = {obr::emitZbinObject(module)};
               obr::ZbinLinkOptions options;
               options.kind = obr::ZbinKind::Executable;
               options.entrySymbol = "bad";
               options.stackBytes = 65536;
               (void)obr::planZbinLink(input, options);
             },
             {"ZBIN emitter EntryInvalid", "CODE"});
  expectFail("link entry offset misaligned",
             [&] {
               obr::ZbinLinkInput input;
               input.objects = {obr::emitZbinObject(makeSimpleObjectModule())};
               obr::ZbinLinkOptions options;
               options.kind = obr::ZbinKind::Executable;
               options.entryOffset = 8;
               options.stackBytes = 65536;
               (void)obr::planZbinLink(input, options);
             },
             {"ZBIN emitter EntryInvalid", "16 B"});
  expectFail("link entry offset beyond code",
             [&] {
               obr::ZbinLinkInput input;
               input.objects = {obr::emitZbinObject(makeSimpleObjectModule())};
               obr::ZbinLinkOptions options;
               options.kind = obr::ZbinKind::Driver;
               options.entryOffset = 16;
               options.stackBytes = 4096;
               (void)obr::planZbinLink(input, options);
             },
             {"ZBIN emitter EntryInvalid"});
  expectFail("link stack zero rejected",
             [&] {
               obr::ZbinLinkInput input;
               input.objects = {obr::emitZbinObject(makeSimpleObjectModule())};
               obr::ZbinLinkOptions options;
               options.kind = obr::ZbinKind::Executable;
               options.stackBytes = 0;
               (void)obr::planZbinLink(input, options);
             },
             {"ZBIN emitter StackInvalid"});
  expectFail("link stack non-multiple rejected",
             [&] {
               obr::ZbinLinkInput input;
               input.objects = {obr::emitZbinObject(makeSimpleObjectModule())};
               obr::ZbinLinkOptions options;
               options.kind = obr::ZbinKind::Executable;
               options.stackBytes = 24;
               (void)obr::planZbinLink(input, options);
             },
             {"ZBIN emitter StackInvalid"});
  expectFail("link shared rejects entry symbol",
             [&] {
               obr::ZbinLinkInput input;
               input.objects = {obr::emitZbinObject(makeSharedModule())};
               obr::ZbinLinkOptions options;
               options.kind = obr::ZbinKind::Shared;
               options.entrySymbol = "init";
               (void)obr::planZbinLink(input, options);
             },
             {"ZBIN emitter EntryInvalid", "共享库"});
  expectFail("link shared rejects stack",
             [&] {
               obr::ZbinLinkInput input;
               input.objects = {obr::emitZbinObject(makeSharedModule())};
               obr::ZbinLinkOptions options;
               options.kind = obr::ZbinKind::Shared;
               options.stackBytes = 16;
               (void)obr::planZbinLink(input, options);
             },
             {"ZBIN emitter StackInvalid", "共享库"});
  expectFail("link shared without exports rejected",
             [&] {
               obr::ZbinModuleSpec module = makeSimpleObjectModule();
               obr::ZbinLinkInput input;
               input.objects = {obr::emitZbinObject(module)};
               obr::ZbinLinkOptions options;
               options.kind = obr::ZbinKind::Shared;
               (void)obr::planZbinLink(input, options);
             },
             {"ZBIN emitter LinkError", "导出"});
  expectFail("link target object rejected",
             [&] {
               obr::ZbinLinkInput input;
               input.objects = {obr::emitZbinObject(makeSimpleObjectModule())};
               obr::ZbinLinkOptions options;
               options.kind = obr::ZbinKind::Object;
               (void)obr::planZbinLink(input, options);
             },
             {"ZBIN emitter InvalidKind"});
  expectFail("link rejects non-ZCP3 CODE bytes in object",
             [&] {
               obr::ZbinImage raw;
               raw.header.kind = static_cast<uint16_t>(obr::ZbinKind::Object);
               std::vector<uint8_t> code(16, 0);
               code[0] = 56;
               raw.sections.push_back(obr::makeZbinSection(1, std::move(code)));
               const std::vector<uint8_t> rawBytes = obr::encodeZbin(raw);
               obr::ZbinLinkInput input;
               input.objects = {rawBytes};
               obr::ZbinLinkOptions options;
               options.stackBytes = 65536;
               (void)obr::planZbinLink(input, options);
             },
             {"UnknownOpcode"});
}

}  // namespace

int main() {
  testFixedVectorAndFiveKinds();
  testCodeBuilderAndZcp3();
  testDebugBridge();
  testRelocationsAndOverflow();
  testEmitterNegatives();
  testArchiveNegatives();
  testLinkBridge();

  std::cout << "zbin-emitter-check: 5 kinds; " << gRoundtrips
            << " emit/parse roundtrips; " << gDeterminismChecks << " determinism checks; "
            << gFixedVectors << " fixed vectors; " << gRelocationCases << " relocation cases; "
            << gDebugChecks << " debug checks; " << gLinkChecks << " link checks; "
            << gNegativeCases << " negative cases rejected; " << gChecks << " total checks\n";
  if (gFailures != 0) {
    std::cerr << "zbin-emitter-check failed: " << gFailures << " failure(s)\n";
    return 1;
  }
  return 0;
}
