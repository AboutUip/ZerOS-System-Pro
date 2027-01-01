#include "../src/Diagnostic.hpp"
#include "../src/support/Path.hpp"
#include "../src/image/Zcp3.hpp"

#include <array>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <iostream>
#include <optional>
#include <set>
#include <sstream>
#include <string>
#include <string_view>
#include <vector>

#ifndef ZCP3_INSTRUCTION_REGISTRY_MD
#define ZCP3_INSTRUCTION_REGISTRY_MD "Documents/Protocol/PhysicalHardware/Cpu/InstructionRegistry.md"
#endif

using namespace obr;

namespace {

std::size_t checks = 0;
std::size_t negativeCases = 0;
std::size_t positiveRoundtrips = 0;
std::size_t widthCases = 0;
std::size_t stepChecks = 0;
std::size_t sourceMapChecks = 0;
std::size_t registryRows = 0;

[[noreturn]] void testFail(const std::string& message) {
  std::cerr << "zcp3-codec-check FAIL: " << message << "\n";
  std::exit(1);
}

void require(bool condition, const std::string& message) {
  ++checks;
  if (!condition) testFail(message);
}

void checkError(bool ok, const Zcp3ErrorInfo& error, Zcp3ErrorCode code, Zcp3Field field,
                const std::string& label) {
  ++checks;
  ++negativeCases;
  if (ok) testFail(label + ": expected error " + zcp3ErrorCodeName(code) + " but succeeded");
  if (error.code != code) {
    testFail(label + ": expected code " + zcp3ErrorCodeName(code) + ", got " +
             zcp3ErrorCodeName(error.code) + " (" + error.detail + ")");
  }
  if (field != Zcp3Field::None && error.field != field) {
    testFail(label + ": expected field " + zcp3FieldName(field) + ", got " +
             zcp3FieldName(error.field));
  }
}

template <typename Fn>
void expectThrowsContains(Fn fn, const std::vector<std::string>& needles, const std::string& label) {
  ++checks;
  ++negativeCases;
  try {
    fn();
  } catch (const Error& error) {
    const std::string message = error.what();
    for (const std::string& needle : needles) {
      if (message.find(needle) == std::string::npos) {
        testFail(label + ": message missing '" + needle + "': " + message);
      }
    }
    return;
  } catch (...) {
    testFail(label + ": unexpected exception type");
  }
  testFail(label + ": expected throw");
}

bool parseOkay(std::string_view text, Zcp3Instruction& out, Zcp3ErrorInfo& error) {
  return tryParseZcp3AsmLine(text, out, error, Zcp3Location{});
}

Zcp3Instruction makeSample(std::uint16_t opcode) {
  const Zcp3OpcodeInfo& info = kZcp3Opcodes[opcode];
  Zcp3Instruction instruction;
  instruction.opcode = opcode;
  if (zcp3UsesField(info, Zcp3Field::D)) instruction.D = 1;
  if (zcp3UsesField(info, Zcp3Field::A)) instruction.A = 2;
  if (zcp3UsesField(info, Zcp3Field::B)) instruction.B = 3;
  if (zcp3UsesField(info, Zcp3Field::C)) instruction.C = 4;
  if (zcp3UsesField(info, Zcp3Field::W)) instruction.W = 8;
  if (zcp3UsesField(info, Zcp3Field::I)) {
    if (info.signedI) {
      instruction.I = static_cast<std::uint64_t>(static_cast<std::int64_t>(-17));
    } else if (opcode == 1) {
      instruction.I = 0xfedcba9876543210ull;
    } else if (info.maxI < 0xffffffffffffffffull) {
      instruction.I = info.maxI;
    } else {
      instruction.I = 0x1122334455667788ull;
    }
  }
  return instruction;
}

std::string replaceAsmField(const std::string& text, std::size_t fieldIndex, std::string_view value) {
  std::size_t start = text.find(' ');
  if (start == std::string::npos) testFail("replaceAsmField: no fields in " + text);
  std::size_t pos = start + 1;
  for (std::size_t index = 0; index < fieldIndex; ++index) {
    pos = text.find(',', pos);
    if (pos == std::string::npos) testFail("replaceAsmField: missing field " + std::to_string(fieldIndex));
    ++pos;
  }
  const std::size_t end = text.find(',', pos);
  return text.substr(0, pos) + std::string(value) +
         (end == std::string::npos ? std::string() : text.substr(end));
}

void roundtripInstruction(const Zcp3Instruction& instruction, const std::string& label) {
  const Zcp3Location loc{0x1000, 3, 4};
  const std::array<std::uint8_t, kZcp3InstructionBytes> bytes = encodeZcp3(instruction, loc);
  const Zcp3OpcodeInfo& info = kZcp3Opcodes[instruction.opcode];
  require(bytes[7] == 0, label + ": reserved byte must be zero");
  require(bytes[0] == static_cast<std::uint8_t>(instruction.opcode & 0xffu) &&
              bytes[1] == static_cast<std::uint8_t>(instruction.opcode >> 8),
          label + ": opcode little-endian bytes");
  require(bytes[2] == instruction.D && bytes[3] == instruction.A && bytes[4] == instruction.B &&
              bytes[5] == instruction.C && bytes[6] == instruction.W,
          label + ": D/A/B/C/W byte positions");
  for (int index = 0; index < 8; ++index) {
    require(bytes[8 + static_cast<std::size_t>(index)] ==
                static_cast<std::uint8_t>((instruction.I >> (index * 8)) & 0xffu),
            label + ": I little-endian bytes");
  }
  const Zcp3Instruction decoded = decodeZcp3(bytes, loc);
  require(decoded == instruction, label + ": decode(encode) mismatch");
  const std::string text = disassembleZcp3(instruction, loc);
  require(text.rfind(info.name, 0) == 0, label + ": disasm mnemonic mismatch: " + text);
  Zcp3ErrorInfo error;
  Zcp3Instruction parsed;
  require(parseOkay(text, parsed, error), label + ": disasm text did not parse: " + text + " " + error.detail);
  require(parsed == instruction, label + ": asm(disasm) mismatch for " + text);
  require(encodeZcp3(parsed, loc) == bytes, label + ": asm(disasm) bytes mismatch");
  ++positiveRoundtrips;
}

struct RegistryRow {
  int code = -1;
  std::string name;
  std::string contract;
};

std::vector<RegistryRow> readRegistryRows(const std::string& path) {
  std::ifstream input(obr::host::nativePath(path), std::ios::binary);
  if (!input) testFail("cannot open InstructionRegistry.md at " + path);
  std::vector<RegistryRow> rows;
  std::string line;
  while (std::getline(input, line)) {
    if (!line.empty() && line.back() == '\r') line.pop_back();
    if (line.rfind("|<a id=\"n", 0) != 0) continue;
    const std::size_t close = line.find("</a>");
    if (close == std::string::npos) testFail("registry row missing </a>: " + line);
    const std::size_t codeStart = close + 4;
    const std::size_t codeEnd = line.find('|', codeStart);
    if (codeEnd == std::string::npos) testFail("registry row missing code pipe: " + line);
    RegistryRow row;
    row.code = std::stoi(line.substr(codeStart, codeEnd - codeStart));
    const std::size_t tick1 = line.find('`', codeEnd + 1);
    const std::size_t tick2 = tick1 == std::string::npos ? std::string::npos : line.find('`', tick1 + 1);
    if (tick1 == std::string::npos || tick2 == std::string::npos) {
      testFail("registry row missing backticks: " + line);
    }
    row.name = line.substr(tick1 + 1, tick2 - tick1 - 1);
    const std::size_t contractStart = tick2 + 2; /* closing backtick + pipe between name and contract */
    if (contractStart > line.size() || line[tick2 + 1] != '|') {
      testFail("registry row malformed after name: " + line);
    }
    const std::size_t contractEnd = line.find('|', contractStart);
    row.contract = line.substr(contractStart, contractEnd == std::string::npos ? std::string::npos
                                                                               : contractEnd - contractStart);
    rows.push_back(row);
  }
  return rows;
}

std::vector<std::uint8_t> makeImage(const std::vector<Zcp3Instruction>& instructions) {
  std::vector<std::uint8_t> image;
  for (const Zcp3Instruction& instruction : instructions) {
    const auto bytes = encodeZcp3(instruction);
    image.insert(image.end(), bytes.begin(), bytes.end());
  }
  return image;
}

}  // namespace

int main() {
  /* 1. 元数据防漂移：54 条操作码顺序、名称、契约逐行核对 InstructionRegistry.md。 */
  {
    const std::vector<RegistryRow> rows = readRegistryRows(ZCP3_INSTRUCTION_REGISTRY_MD);
    registryRows = rows.size();
    require(rows.size() == kZcp3OpcodeCount, "registry row count must be 57");
    require(kZcp3Opcodes.size() == kZcp3OpcodeCount, "metadata count must be 57");
    std::set<std::string> names;
    for (std::uint16_t index = 0; index < kZcp3OpcodeCount; ++index) {
      const Zcp3OpcodeInfo& info = kZcp3Opcodes[index];
      require(info.opcode == index, "metadata opcode order at " + std::to_string(index));
      require(info.name != nullptr && info.name[0] != '\0', "name non-empty at " + std::to_string(index));
      require(info.contract != nullptr && info.contract[0] != '\0',
              "contract non-empty at " + std::to_string(index));
      require(names.insert(info.name).second, "unique opcode name " + std::string(info.name));
      require(rows[index].code == static_cast<int>(index),
              "registry code mismatch at " + std::to_string(index));
      require(rows[index].name == info.name,
              "registry name mismatch at " + std::to_string(index) + ": " + rows[index].name + " vs " +
                  info.name);
      require(rows[index].contract == info.contract,
              "registry contract mismatch for " + std::string(info.name) + ": " + rows[index].contract +
                  " vs " + info.contract);
      const Zcp3OpcodeInfo* byName = findZcp3OpcodeByName(info.name);
      require(byName != nullptr && byName->opcode == index, "findZcp3OpcodeByName " + std::string(info.name));
      require(findZcp3Opcode(index) == &kZcp3Opcodes[index], "findZcp3Opcode valid");
    }
    require(findZcp3Opcode(57) == nullptr, "opcode 57 unknown");
    require(findZcp3Opcode(65535) == nullptr, "opcode 65535 unknown");
    require(findZcp3OpcodeByName("bogus") == nullptr, "unknown mnemonic null");
    expectThrowsContains([]() { (void)zcp3OpcodeInfo(57); },
                         {"UnknownOpcode", "field=opcode", "instruction #0", "pc=0x0000000000000000"},
                         "zcp3OpcodeInfo(57) throws located error");
    for (std::uint16_t opcode = 0; opcode < kZcp3OpcodeCount; ++opcode) {
      const bool expectSigned = opcode == 18 || opcode == 19 || opcode == 23 || opcode == 24 ||
                                opcode == 25 || opcode == 26;
      require(zcp3ImmediateSigned(opcode) == expectSigned,
              "signed I classification opcode " + std::to_string(opcode));
    }
  }

  /* 2. 固定示例与精确字节布局。 */
  {
    require((kZcp3ExampleConstR1 == std::array<std::uint8_t, 16>{0x01, 0x00, 0x01, 0x00, 0x00, 0x00,
                                                                 0x00, 0x00, 0x2a, 0x00, 0x00, 0x00,
                                                                 0x00, 0x00, 0x00, 0x00}),
            "constant example bytes");
    Zcp3ErrorInfo error;
    Zcp3Instruction parsed;
    require(parseOkay("const r1,0,0,0,0,42", parsed, error), "parse const example: " + error.detail);
    require(parsed.opcode == 1 && parsed.D == 1 && parsed.A == 0 && parsed.B == 0 && parsed.C == 0 &&
                parsed.W == 0 && parsed.I == 42,
            "const example fields");
    require(encodeZcp3(parsed) == kZcp3ExampleConstR1, "encode const example bytes");
    const Zcp3Instruction decoded = decodeZcp3(kZcp3ExampleConstR1);
    require(decoded == parsed, "decode const example");
    require(disassembleZcp3(parsed) == "const r1,0,0,0,0,42", "disasm const example");
    require(encodeZcp3(decodeZcp3(kZcp3ExampleConstR1)) == kZcp3ExampleConstR1,
            "const example encode/decode roundtrip");
    ++positiveRoundtrips;
    ++checks;

    Zcp3Instruction load;
    require(parseOkay("load r1,r2,0,0,8,-2", load, error), "parse load explicit bytes: " + error.detail);
    const auto loadBytes = encodeZcp3(load);
    const std::array<std::uint8_t, 16> expectedLoad = {0x12, 0x00, 0x01, 0x02, 0x00, 0x00, 0x08, 0x00,
                                                       0xfe, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff};
    require(loadBytes == expectedLoad, "load exact byte layout");
    require(disassembleZcp3(load) == "load r1,r2,0,0,8,-2", "load signed disasm");
    require(zcp3SignedImmediate(load) == -2, "load signed immediate helper");

    Zcp3Instruction store;
    require(parseOkay("store 0,r2,r3,0,4,1", store, error), "parse store explicit bytes: " + error.detail);
    const std::array<std::uint8_t, 16> expectedStore = {0x13, 0x00, 0x00, 0x02, 0x03, 0x00, 0x04, 0x00,
                                                        0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00};
    require(encodeZcp3(store) == expectedStore, "store exact byte layout");

    Zcp3Instruction maxConst;
    require(parseOkay("const r63,0,0,0,0,18446744073709551615", maxConst, error),
            "parse const max: " + error.detail);
    require(disassembleZcp3(maxConst) == "const r63,0,0,0,0,18446744073709551615", "const max disasm");
    const auto maxConstBytes = encodeZcp3(maxConst);
    require(maxConstBytes[2] == 63, "r63 encoding");
    for (std::size_t index = 8; index < 16; ++index) {
      require(maxConstBytes[index] == 0xff, "const max I bytes");
    }
    ++positiveRoundtrips;
    ++checks;
  }

  /* 3. 全部 54 条正例 encode -> decode -> disasm -> asm 往返，并测试 r0/r63 边界。 */
  for (std::uint16_t opcode = 0; opcode < kZcp3OpcodeCount; ++opcode) {
    const Zcp3OpcodeInfo& info = kZcp3Opcodes[opcode];
    const Zcp3Instruction sample = makeSample(opcode);
    roundtripInstruction(sample, "opcode " + std::to_string(opcode) + " " + info.name);

    const bool hasRegisterField = (info.uses & (kZcp3UsesD | kZcp3UsesA | kZcp3UsesB | kZcp3UsesC)) != 0;
    if (hasRegisterField) {
      Zcp3Instruction low = sample;
      if (zcp3UsesField(info, Zcp3Field::D)) low.D = 0;
      if (zcp3UsesField(info, Zcp3Field::A)) low.A = 0;
      if (zcp3UsesField(info, Zcp3Field::B)) low.B = info.minB;
      if (zcp3UsesField(info, Zcp3Field::C)) low.C = info.minC;
      roundtripInstruction(low, "opcode " + std::to_string(opcode) + " " + info.name + " r0 boundary");
      Zcp3Instruction high = sample;
      const std::uint8_t highRegister = opcode == 55 ? 62 : 63;
      if (zcp3UsesField(info, Zcp3Field::D)) high.D = highRegister;
      if (zcp3UsesField(info, Zcp3Field::A)) high.A = highRegister;
      if (zcp3UsesField(info, Zcp3Field::B)) high.B = highRegister;
      if (zcp3UsesField(info, Zcp3Field::C)) high.C = 63;
      roundtripInstruction(high, "opcode " + std::to_string(opcode) + " " + info.name + " r63 boundary");
    }
  }

  /* 4. 简写与 nop 规则。 */
  {
    Zcp3ErrorInfo error;
    Zcp3Instruction instruction;
    for (const char* text : {"nop", "fence", "yield", "halt"}) {
      require(parseOkay(text, instruction, error), std::string("shorthand parse ") + text + ": " + error.detail);
      require(instruction.opcode == findZcp3OpcodeByName(text)->opcode && instruction.D == 0 &&
                  instruction.A == 0 && instruction.B == 0 && instruction.C == 0 && instruction.W == 0 &&
                  instruction.I == 0,
              std::string("shorthand zero fields ") + text);
      require(disassembleZcp3(instruction) == text, std::string("shorthand disasm ") + text);
      ++positiveRoundtrips;
      ++checks;
    }
    require(parseOkay("nop 0,0,0,0,0,0", instruction, error), "full nop syntax: " + error.detail);
    require(parseOkay("fence 0,0,0,0,0,0", instruction, error), "full fence syntax: " + error.detail);
    require(parseOkay("yield 0,0,0,0,0,0", instruction, error), "full yield syntax: " + error.detail);
    require(parseOkay("halt 0,0,0,0,0,0", instruction, error), "full halt syntax: " + error.detail);
    require(!parseOkay("add", instruction, error), "add bare must fail");
    checkError(false, error, Zcp3ErrorCode::InvalidAsmSyntax, Zcp3Field::None, "add missing fields");
    require(!parseOkay("const r1", instruction, error), "const missing fields must fail");
    checkError(false, error, Zcp3ErrorCode::InvalidAsmSyntax, Zcp3Field::None, "const missing fields");
  }

  /* 5. 有符号 I 边界（load/store/jz/jnz/jump/call）与溢出。 */
  {
    const std::array<std::uint16_t, 6> signedOps = {18, 19, 23, 24, 25, 26};
    const std::array<std::pair<std::int64_t, std::string>, 5> signedValues = {{
        {-9223372036854775807LL - 1LL, "-9223372036854775808"},
        {9223372036854775807LL, "9223372036854775807"},
        {0, "0"},
        {-1, "-1"},
        {-17, "-17"},
    }};
    for (std::uint16_t opcode : signedOps) {
      const Zcp3OpcodeInfo& info = kZcp3Opcodes[opcode];
      const Zcp3Instruction base = makeSample(opcode);
      const std::string baseText = disassembleZcp3(base);
      for (const auto& [value, literal] : signedValues) {
        const std::string text = replaceAsmField(baseText, 5, literal);
        Zcp3ErrorInfo error;
        Zcp3Instruction parsed;
        require(parseOkay(text, parsed, error),
                std::string(info.name) + " signed boundary " + literal + ": " + error.detail);
        require(zcp3SignedImmediate(parsed) == value,
                std::string(info.name) + " signed helper " + literal);
        const auto bytes = encodeZcp3(parsed);
        const Zcp3Instruction decoded = decodeZcp3(bytes);
        require(decoded == parsed, std::string(info.name) + " signed decode " + literal);
        require(disassembleZcp3(decoded) == text,
                std::string(info.name) + " signed disasm " + literal + " got " + disassembleZcp3(decoded));
        ++positiveRoundtrips;
        ++checks;
        ++checks;
      }
      for (const char* bad : {"9223372036854775808", "-9223372036854775809", "18446744073709551615"}) {
        const std::string text = replaceAsmField(baseText, 5, bad);
        Zcp3ErrorInfo error;
        Zcp3Instruction parsed;
        require(!parseOkay(text, parsed, error), std::string(info.name) + " signed overflow " + bad);
        checkError(false, error, Zcp3ErrorCode::ImmediateOverflow, Zcp3Field::I,
                   std::string(info.name) + " signed overflow " + bad);
      }
    }
  }

  /* 6. 无符号 I 边界、字段范围约束与溢出。 */
  {
    Zcp3ErrorInfo error;
    Zcp3Instruction parsed;
    const std::array<std::pair<const char*, std::uint64_t>, 6> constValues = {{
        {"const r1,0,0,0,0,0", 0},
        {"const r1,0,0,0,0,1", 1},
        {"const r1,0,0,0,0,18446744073709551615", 0xffffffffffffffffull},
        {"const r0,0,0,0,0,9223372036854775808", 0x8000000000000000ull},
        {"const r63,0,0,0,0,42", 42},
        {"const r1,0,0,0,0,0xffff", 0},
    }};
    for (const auto& [text, value] : constValues) {
      if (std::string(text).find("0x") != std::string::npos) {
        require(!parseOkay(text, parsed, error), "hex is rejected by strict decimal parser");
        checkError(false, error, Zcp3ErrorCode::InvalidFieldSyntax, Zcp3Field::I, "const hex syntax");
        continue;
      }
      require(parseOkay(text, parsed, error), std::string("const value ") + text + ": " + error.detail);
      require(parsed.I == value, std::string("const numeric value ") + text);
      require(disassembleZcp3(parsed) == text, std::string("const numeric disasm ") + text);
      require(decodeZcp3(encodeZcp3(parsed)) == parsed, std::string("const numeric roundtrip ") + text);
      ++positiveRoundtrips;
      ++checks;
    }
    for (const char* bad : {"18446744073709551616", "-1", "+1", "abc", ""}) {
      const std::string text = std::string("const r1,0,0,0,0,") + bad;
      require(!parseOkay(text, parsed, error), std::string("const bad value ") + bad);
      if (std::string(bad) == "18446744073709551616" || std::string(bad) == "-1") {
        checkError(false, error, Zcp3ErrorCode::ImmediateOverflow, Zcp3Field::I,
                   std::string("const overflow ") + bad);
      } else if (std::string(bad).empty()) {
        checkError(false, error, Zcp3ErrorCode::InvalidAsmSyntax, Zcp3Field::I,
                   std::string("const empty field ") + bad);
      } else {
        checkError(false, error, Zcp3ErrorCode::InvalidFieldSyntax, Zcp3Field::I,
                   std::string("const bad syntax ") + bad);
      }
    }

    const std::array<std::pair<std::uint16_t, std::pair<std::uint64_t, std::uint64_t>>, 6> unsignedOps = {{
        {1, {0, 0xffffffffffffffffull}},
        {33, {1, 0xffffffffffffffffull}},
        {37, {1, 0xffffffffffffffffull}},
        {48, {1, 0xffffffffffffffffull}},
        {50, {0, 5}},
        {51, {0, 3}},
    }};
    for (const auto& entry : unsignedOps) {
      const Zcp3OpcodeInfo& info = kZcp3Opcodes[entry.first];
      const Zcp3Instruction base = makeSample(entry.first);
      const std::string baseText = disassembleZcp3(base);
      for (std::uint64_t value : {entry.second.first, entry.second.second}) {
        const std::string text = replaceAsmField(baseText, 5, std::to_string(value));
        require(parseOkay(text, parsed, error),
                std::string(info.name) + " unsigned bound " + std::to_string(value) + ": " + error.detail);
        require(parsed.I == value, std::string(info.name) + " unsigned value");
        require(disassembleZcp3(parsed) == text, std::string(info.name) + " unsigned disasm");
        ++positiveRoundtrips;
        ++checks;
      }
      if (entry.second.first > 0) {
        const std::string low = replaceAsmField(baseText, 5, std::to_string(entry.second.first - 1));
        require(!parseOkay(low, parsed, error), std::string(info.name) + " below min I");
        checkError(false, error, Zcp3ErrorCode::FieldConstraint, Zcp3Field::I,
                   std::string(info.name) + " below min I");
      }
      if (entry.second.second < 0xffffffffffffffffull) {
        const std::string high = replaceAsmField(baseText, 5, std::to_string(entry.second.second + 1));
        require(!parseOkay(high, parsed, error), std::string(info.name) + " above max I");
        checkError(false, error, Zcp3ErrorCode::FieldConstraint, Zcp3Field::I,
                   std::string(info.name) + " above max I");
      } else {
        const std::string high = replaceAsmField(baseText, 5, "18446744073709551616");
        require(!parseOkay(high, parsed, error), std::string(info.name) + " I overflow");
        checkError(false, error, Zcp3ErrorCode::ImmediateOverflow, Zcp3Field::I,
                   std::string(info.name) + " I overflow");
        const std::string negative = replaceAsmField(baseText, 5, "-1");
        require(!parseOkay(negative, parsed, error), std::string(info.name) + " negative I");
        checkError(false, error, Zcp3ErrorCode::ImmediateOverflow, Zcp3Field::I,
                   std::string(info.name) + " negative I");
      }
    }

    const std::array<std::pair<std::uint16_t, std::pair<const char*, std::uint64_t>>, 5> minOps = {{
        {33, {"locate r1,r2,r3,r4,0,1", 1}},
        {37, {"complete r1,r2,r3,r4,0,1", 1}},
        {48, {"spread r1,r2,r3,r4,0,1", 1}},
        {50, {"scan r1,r2,r3,r4,0,5", 5}},
        {51, {"vector r1,r2,r3,r4,0,3", 3}},
    }};
    for (const auto& [opcode, pair] : minOps) {
      require(parseOkay(pair.first, parsed, error), std::string("min/max text ") + pair.first + ": " + error.detail);
      require(parsed.opcode == opcode && parsed.I == pair.second, std::string("min/max parsed ") + pair.first);
      ++positiveRoundtrips;
      ++checks;
    }
    const std::array<std::pair<const char*, std::pair<Zcp3ErrorCode, Zcp3Field>>, 7> constraintTexts = {{
        {"locate r1,r2,r3,r4,0,0", {Zcp3ErrorCode::FieldConstraint, Zcp3Field::I}},
        {"complete r1,r2,r3,r4,0,0", {Zcp3ErrorCode::FieldConstraint, Zcp3Field::I}},
        {"spread r1,r2,r3,r4,0,0", {Zcp3ErrorCode::FieldConstraint, Zcp3Field::I}},
        {"scan r1,r2,r3,r4,0,6", {Zcp3ErrorCode::FieldConstraint, Zcp3Field::I}},
        {"vector r1,r2,r3,r4,0,4", {Zcp3ErrorCode::FieldConstraint, Zcp3Field::I}},
        {"submit r1,r2,r3,r0,0,0", {Zcp3ErrorCode::FieldConstraint, Zcp3Field::C}},
        {"waitany r1,r2,r0,r4,0,0", {Zcp3ErrorCode::FieldConstraint, Zcp3Field::B}},
    }};
    for (const auto& [text, expected] : constraintTexts) {
      require(!parseOkay(text, parsed, error), std::string("constraint reject ") + text);
      checkError(false, error, expected.first, expected.second, std::string("constraint ") + text);
    }
    {
      Zcp3Instruction invalid = makeSample(33);
      invalid.I = 0;
      Zcp3ErrorInfo errorInfo;
      std::array<std::uint8_t, 16> bytes{};
      checkError(tryEncodeZcp3(invalid, bytes, errorInfo), errorInfo, Zcp3ErrorCode::FieldConstraint,
                 Zcp3Field::I, "encode locate I=0");
      invalid = makeSample(48);
      invalid.I = 0;
      checkError(tryEncodeZcp3(invalid, bytes, errorInfo), errorInfo, Zcp3ErrorCode::FieldConstraint,
                 Zcp3Field::I, "encode spread I=0");
      invalid = makeSample(50);
      invalid.I = 6;
      checkError(tryEncodeZcp3(invalid, bytes, errorInfo), errorInfo, Zcp3ErrorCode::FieldConstraint,
                 Zcp3Field::I, "encode scan I=6");
      invalid = makeSample(51);
      invalid.I = 4;
      checkError(tryEncodeZcp3(invalid, bytes, errorInfo), errorInfo, Zcp3ErrorCode::FieldConstraint,
                 Zcp3Field::I, "encode vector I=4");
      invalid = makeSample(37);
      invalid.I = 0;
      checkError(tryEncodeZcp3(invalid, bytes, errorInfo), errorInfo, Zcp3ErrorCode::FieldConstraint,
                 Zcp3Field::I, "encode complete I=0");
      invalid = makeSample(36);
      invalid.C = 0;
      checkError(tryEncodeZcp3(invalid, bytes, errorInfo), errorInfo, Zcp3ErrorCode::FieldConstraint,
                 Zcp3Field::C, "encode submit C=0");
      invalid = makeSample(38);
      invalid.B = 0;
      checkError(tryEncodeZcp3(invalid, bytes, errorInfo), errorInfo, Zcp3ErrorCode::FieldConstraint,
                 Zcp3Field::B, "encode waitany B=0");
      Zcp3Instruction valid = makeSample(36);
      valid.C = 1;
      require(tryEncodeZcp3(valid, bytes, errorInfo), "submit C=1 valid");
      valid = makeSample(38);
      valid.B = 1;
      require(tryEncodeZcp3(valid, bytes, errorInfo), "waitany B=1 valid");
      ++positiveRoundtrips;
      ++checks;
    }
  }

  /* 7. load/store 宽度及非 load/store W。 */
  for (std::uint16_t opcode : {18, 19}) {
    const Zcp3Instruction base = makeSample(opcode);
    const std::string baseText = disassembleZcp3(base);
    for (std::uint8_t width : {std::uint8_t(1), std::uint8_t(2), std::uint8_t(4), std::uint8_t(8)}) {
      Zcp3Instruction instruction = base;
      instruction.W = width;
      roundtripInstruction(instruction, kZcp3Opcodes[opcode].name + std::string(" width ") +
                                            std::to_string(width));
      const std::string text = replaceAsmField(baseText, 4, std::to_string(width));
      Zcp3ErrorInfo error;
      Zcp3Instruction parsed;
      require(parseOkay(text, parsed, error), std::string("width text ") + text + ": " + error.detail);
      require(parsed.W == width, "width parsed value");
      ++widthCases;
      ++checks;
    }
    for (std::uint8_t badWidth : {std::uint8_t(0), std::uint8_t(3), std::uint8_t(5), std::uint8_t(6),
                                  std::uint8_t(7), std::uint8_t(9), std::uint8_t(16), std::uint8_t(255)}) {
      Zcp3Instruction instruction = base;
      instruction.W = badWidth;
      Zcp3ErrorInfo error;
      std::array<std::uint8_t, 16> bytes{};
      checkError(tryEncodeZcp3(instruction, bytes, error), error, Zcp3ErrorCode::InvalidWidth, Zcp3Field::W,
                 std::string(kZcp3Opcodes[opcode].name) + " bad W " + std::to_string(badWidth));
      const std::string text = replaceAsmField(baseText, 4, std::to_string(static_cast<int>(badWidth)));
      Zcp3Instruction parsed;
      require(!parseOkay(text, parsed, error), "text bad W " + text);
      checkError(false, error, Zcp3ErrorCode::InvalidWidth, Zcp3Field::W,
                 std::string(kZcp3Opcodes[opcode].name) + " text bad W " + text);
    }
    {
      Zcp3ErrorInfo error;
      Zcp3Instruction parsed;
      const std::string text = replaceAsmField(baseText, 4, "256");
      require(!parseOkay(text, parsed, error), "text W overflow");
      checkError(false, error, Zcp3ErrorCode::InvalidWidth, Zcp3Field::W, "text W 256");
      const std::string syntax = replaceAsmField(baseText, 4, "abc");
      require(!parseOkay(syntax, parsed, error), "text W syntax");
      checkError(false, error, Zcp3ErrorCode::InvalidFieldSyntax, Zcp3Field::W, "text W syntax abc");
    }
  }
  for (std::uint16_t opcode = 0; opcode < kZcp3OpcodeCount; ++opcode) {
    const Zcp3OpcodeInfo& info = kZcp3Opcodes[opcode];
    if (zcp3UsesField(info, Zcp3Field::W)) continue;
    Zcp3Instruction instruction = makeSample(opcode);
    instruction.W = 4;
    Zcp3ErrorInfo error;
    std::array<std::uint8_t, 16> bytes{};
    if (opcode == 0) {
      checkError(tryEncodeZcp3(instruction, bytes, error), error, Zcp3ErrorCode::NopNonZero, Zcp3Field::W,
                 "nop W nonzero");
    } else {
      checkError(tryEncodeZcp3(instruction, bytes, error), error, Zcp3ErrorCode::WidthNotAllowed, Zcp3Field::W,
                 std::string(info.name) + " W not allowed");
    }
  }
  {
    Zcp3ErrorInfo error;
    Zcp3Instruction parsed;
    require(!parseOkay("add r1,r2,r3,0,1,0", parsed, error), "text W on add");
    checkError(false, error, Zcp3ErrorCode::WidthNotAllowed, Zcp3Field::W, "text W on add");
  }

  /* 8. 负例：未知 opcode、保留字节、NOP 全零、未用字段、寄存器 64+。 */
  {
    Zcp3ErrorInfo error;
    std::array<std::uint8_t, 16> bytes{};
    bytes[0] = 57;
    Zcp3Instruction decoded;
    checkError(tryDecodeZcp3(bytes, decoded, error), error, Zcp3ErrorCode::UnknownOpcode, Zcp3Field::Opcode,
               "decode unknown opcode 57");
    bytes = kZcp3ExampleConstR1;
    bytes[0] = 0xff;
    bytes[1] = 0xff;
    checkError(tryDecodeZcp3(bytes, decoded, error), error, Zcp3ErrorCode::UnknownOpcode, Zcp3Field::Opcode,
               "decode unknown opcode 65535");
    bytes = kZcp3ExampleConstR1;
    bytes[7] = 1;
    checkError(tryDecodeZcp3(bytes, decoded, error), error, Zcp3ErrorCode::ReservedByteNonZero,
               Zcp3Field::Reserved, "decode const reserved byte");
    bytes = {};
    bytes[7] = 1;
    checkError(tryDecodeZcp3(bytes, decoded, error), error, Zcp3ErrorCode::ReservedByteNonZero,
               Zcp3Field::Reserved, "decode nop reserved byte");
    Zcp3Instruction invalid;
    invalid.opcode = 57;
    std::array<std::uint8_t, 16> out{};
    checkError(tryEncodeZcp3(invalid, out, error), error, Zcp3ErrorCode::UnknownOpcode, Zcp3Field::Opcode,
               "encode unknown opcode 57");
    invalid.opcode = 65535;
    checkError(tryEncodeZcp3(invalid, out, error), error, Zcp3ErrorCode::UnknownOpcode, Zcp3Field::Opcode,
               "encode unknown opcode 65535");

    const std::array<Zcp3Field, 6> nopFields = {Zcp3Field::D, Zcp3Field::A, Zcp3Field::B, Zcp3Field::C,
                                                Zcp3Field::W, Zcp3Field::I};
    for (std::size_t index = 0; index < nopFields.size(); ++index) {
      Zcp3Instruction nop;
      switch (index) {
        case 0: nop.D = 1; break;
        case 1: nop.A = 1; break;
        case 2: nop.B = 1; break;
        case 3: nop.C = 1; break;
        case 4: nop.W = 1; break;
        default: nop.I = 1; break;
      }
      checkError(tryEncodeZcp3(nop, out, error), error, Zcp3ErrorCode::NopNonZero, nopFields[index],
                 "nop nonzero field " + std::to_string(index));
    }
    for (std::uint16_t opcode = 0; opcode < kZcp3OpcodeCount; ++opcode) {
      const Zcp3OpcodeInfo& info = kZcp3Opcodes[opcode];
      const Zcp3Instruction sample = makeSample(opcode);
      const std::array<Zcp3Field, 4> registerFields = {Zcp3Field::D, Zcp3Field::A, Zcp3Field::B, Zcp3Field::C};
      for (std::size_t index = 0; index < 4; ++index) {
        if (zcp3UsesField(info, registerFields[index])) continue;
        Zcp3Instruction instruction = sample;
        if (index == 0) instruction.D = 1;
        if (index == 1) instruction.A = 1;
        if (index == 2) instruction.B = 1;
        if (index == 3) instruction.C = 1;
        checkError(tryEncodeZcp3(instruction, out, error), error,
                   opcode == 0 ? Zcp3ErrorCode::NopNonZero : Zcp3ErrorCode::UnusedFieldNonZero,
                   registerFields[index], std::string(info.name) + " unused reg field");
      }
      if (!zcp3UsesField(info, Zcp3Field::I)) {
        Zcp3Instruction instruction = sample;
        instruction.I = 1;
        checkError(tryEncodeZcp3(instruction, out, error), error,
                   opcode == 0 ? Zcp3ErrorCode::NopNonZero : Zcp3ErrorCode::UnusedFieldNonZero, Zcp3Field::I,
                   std::string(info.name) + " unused I field");
      }
      for (std::size_t index = 0; index < 4; ++index) {
        if (!zcp3UsesField(info, registerFields[index])) continue;
        Zcp3Instruction instruction = sample;
        if (index == 0) instruction.D = 64;
        if (index == 1) instruction.A = 64;
        if (index == 2) instruction.B = 64;
        if (index == 3) instruction.C = 64;
        checkError(tryEncodeZcp3(instruction, out, error), error, Zcp3ErrorCode::RegisterOutOfRange,
                   registerFields[index], std::string(info.name) + " register 64");
        if (index == 0) instruction.D = 255;
        if (index == 1) instruction.A = 255;
        if (index == 2) instruction.B = 255;
        if (index == 3) instruction.C = 255;
        checkError(tryEncodeZcp3(instruction, out, error), error, Zcp3ErrorCode::RegisterOutOfRange,
                   registerFields[index], std::string(info.name) + " register 255");
      }
    }
  }

  /* 9. 文本解析负例与字段定位。 */
  {
    struct TextCase {
      const char* text;
      Zcp3ErrorCode code;
      Zcp3Field field;
    };
    const std::vector<TextCase> cases = {
        {"bogus r1,0,0,0,0,0", Zcp3ErrorCode::UnknownOpcode, Zcp3Field::Opcode},
        {"NOP", Zcp3ErrorCode::UnknownOpcode, Zcp3Field::Opcode},
        {"add r1,r2,r3,0,0", Zcp3ErrorCode::InvalidAsmSyntax, Zcp3Field::None},
        {"nop 0,0,0,0,0,0,0", Zcp3ErrorCode::InvalidAsmSyntax, Zcp3Field::None},
        {"add r1,,r3,0,0,0", Zcp3ErrorCode::InvalidAsmSyntax, Zcp3Field::A},
        {"   ; comment only", Zcp3ErrorCode::InvalidAsmSyntax, Zcp3Field::None},
        {"mov 1,r2,0,0,0,0", Zcp3ErrorCode::InvalidFieldSyntax, Zcp3Field::D},
        {"mov r1,2,0,0,0,0", Zcp3ErrorCode::InvalidFieldSyntax, Zcp3Field::A},
        {"mov rx,r2,0,0,0,0", Zcp3ErrorCode::InvalidFieldSyntax, Zcp3Field::D},
        {"mov r,0,0,0,0,0", Zcp3ErrorCode::InvalidFieldSyntax, Zcp3Field::D},
        {"mov R1,0,0,0,0,0", Zcp3ErrorCode::InvalidFieldSyntax, Zcp3Field::D},
        {"mov r1x,0,0,0,0,0", Zcp3ErrorCode::InvalidFieldSyntax, Zcp3Field::D},
        {"const r64,0,0,0,0,1", Zcp3ErrorCode::RegisterOutOfRange, Zcp3Field::D},
        {"mov r1,r64,0,0,0,0", Zcp3ErrorCode::RegisterOutOfRange, Zcp3Field::A},
        {"add r1,r2,r64,0,0,0", Zcp3ErrorCode::RegisterOutOfRange, Zcp3Field::B},
        {"cas r1,r2,r3,r64,0,0", Zcp3ErrorCode::RegisterOutOfRange, Zcp3Field::C},
        {"mov r999999999999999999999,0,0,0,0,0", Zcp3ErrorCode::RegisterOutOfRange, Zcp3Field::D},
        {"const r1,1,0,0,0,1", Zcp3ErrorCode::UnusedFieldNonZero, Zcp3Field::A},
        {"mov r1,r2,1,0,0,0", Zcp3ErrorCode::UnusedFieldNonZero, Zcp3Field::B},
        {"add r1,r2,r3,r0,0,0", Zcp3ErrorCode::InvalidFieldSyntax, Zcp3Field::C},
        {"mov r1,r2,0,0,0,1", Zcp3ErrorCode::UnusedFieldNonZero, Zcp3Field::I},
        {"const r1,0,0,0,0,0xffff", Zcp3ErrorCode::InvalidFieldSyntax, Zcp3Field::I},
        {"const r1,0,0,0,0,abc", Zcp3ErrorCode::InvalidFieldSyntax, Zcp3Field::I},
        {"const r1,0,0,0,0,+1", Zcp3ErrorCode::InvalidFieldSyntax, Zcp3Field::I},
        {"load r1,r2,0,0,3,0", Zcp3ErrorCode::InvalidWidth, Zcp3Field::W},
        {"load r1,r2,0,0,0,0", Zcp3ErrorCode::InvalidWidth, Zcp3Field::W},
        {"load r1,r2,0,0,abc,0", Zcp3ErrorCode::InvalidFieldSyntax, Zcp3Field::W},
        {"add r1,r2,r3,0,1,0", Zcp3ErrorCode::WidthNotAllowed, Zcp3Field::W},
        {"jump 0,r1,0,0,0,9223372036854775808", Zcp3ErrorCode::ImmediateOverflow, Zcp3Field::I},
        {"jump 0,r1,0,0,0,-9223372036854775809", Zcp3ErrorCode::ImmediateOverflow, Zcp3Field::I},
        {"const r1,0,0,0,0,-1", Zcp3ErrorCode::ImmediateOverflow, Zcp3Field::I},
        {"const r1,0,0,0,0,18446744073709551616", Zcp3ErrorCode::ImmediateOverflow, Zcp3Field::I},
        {"add r1,r2,r3,0,0,", Zcp3ErrorCode::InvalidAsmSyntax, Zcp3Field::I},
        {"const r1,0,0,0,0,abc", Zcp3ErrorCode::InvalidFieldSyntax, Zcp3Field::I},
    };
    for (const TextCase& item : cases) {
      Zcp3ErrorInfo error;
      Zcp3Instruction instruction;
      require(!parseOkay(item.text, instruction, error), std::string("text must fail: ") + item.text);
      checkError(false, error, item.code, item.field, std::string("text ") + item.text);
      require(!error.detail.empty(), std::string("text error has detail: ") + item.text);
    }
  }

  /* 10. 字节长度、对齐与错误定位信息结构。 */
  {
    Zcp3ErrorInfo error;
    Zcp3Instruction decoded;
    std::vector<std::uint8_t> bytes(kZcp3ExampleConstR1.begin(), kZcp3ExampleConstR1.end());
    checkError(tryDecodeZcp3(std::span<const std::uint8_t>(bytes.data(), 15), decoded, error), error,
               Zcp3ErrorCode::InvalidInstructionSize, Zcp3Field::None, "decode 15 bytes");
    std::vector<std::uint8_t> longer = bytes;
    longer.push_back(0);
    checkError(tryDecodeZcp3(longer, decoded, error), error, Zcp3ErrorCode::InvalidInstructionSize,
               Zcp3Field::None, "decode 17 bytes");
    checkError(tryDecodeZcp3(std::span<const std::uint8_t>(), decoded, error), error,
               Zcp3ErrorCode::InvalidInstructionSize, Zcp3Field::None, "decode empty");
    expectThrowsContains(
        [&]() { (void)decodeZcp3(std::span<const std::uint8_t>(bytes.data(), 15)); },
        {"InvalidInstructionSize", "instruction #0", "field=-"}, "decode 15 bytes throws");

    const Zcp3Location loc{0x1000, 7, 9};
    Zcp3Instruction bad = makeSample(18);
    bad.W = 3;
    std::array<std::uint8_t, 16> out{};
    error = Zcp3ErrorInfo{};
    checkError(tryEncodeZcp3(bad, out, error, loc), error, Zcp3ErrorCode::InvalidWidth, Zcp3Field::W,
               "encode error carries location");
    require(error.pc == 0x1000 && error.instruction == 7 && error.line == 9, "encode error location fields");
    const std::string formatted = formatZcp3Error(error);
    require(formatted.find("instruction #7") != std::string::npos &&
                formatted.find("(line 9)") != std::string::npos &&
                formatted.find("pc=0x0000000000001000") != std::string::npos &&
                formatted.find("field=W") != std::string::npos,
            "formatted encode error: " + formatted);
    expectThrowsContains([&]() { (void)encodeZcp3(bad, loc); },
                         {"InvalidWidth", "instruction #7", "line 9", "pc=0x0000000000001000", "field=W"},
                         "encode throw message location");

    std::array<std::uint8_t, 16> badBytes = encodeZcp3(makeSample(18));
    badBytes[6] = 3;
    decoded = {};
    error = Zcp3ErrorInfo{};
    checkError(tryDecodeZcp3(badBytes, decoded, error, loc), error, Zcp3ErrorCode::InvalidWidth, Zcp3Field::W,
               "decode error carries location");
    require(error.pc == 0x1000 && error.instruction == 7 && error.line == 9, "decode error location fields");
    require(formatZcp3Error(error).find("field=W") != std::string::npos, "decode formatted field");
    expectThrowsContains([&]() { (void)decodeZcp3(badBytes, loc); },
                         {"InvalidWidth", "instruction #7", "line 9", "pc=0x0000000000001000", "field=W"},
                         "decode throw message location");

    Zcp3Instruction parsed;
    error = Zcp3ErrorInfo{};
    checkError(tryParseZcp3AsmLine("load r1,r2,0,0,3,0", parsed, error, Zcp3Location{0x3000, 5, 6}), error,
               Zcp3ErrorCode::InvalidWidth, Zcp3Field::W, "asm parse error carries location");
    require(error.pc == 0x3000 && error.instruction == 5 && error.line == 6, "asm error location fields");
    require(formatZcp3Error(error).find("line 6") != std::string::npos &&
                formatZcp3Error(error).find("instruction #5") != std::string::npos,
            "asm formatted location");
    expectThrowsContains([&]() { (void)parseZcp3AsmLine("load r1,r2,0,0,3,0", Zcp3Location{0x3000, 5, 6}); },
                         {"InvalidWidth", "instruction #5", "line 6", "pc=0x0000000000003000", "field=W"},
                         "asm throw message location");

    expectThrowsContains(
        [&]() { (void)assembleZcp3("nop\n; comment\n\nload r1,r2,0,0,3,0\n", 0x4000); },
        {"InvalidWidth", "instruction #1", "line 4", "pc=0x0000000000004010", "field=W"},
        "assemble multi-line error location");
    expectThrowsContains(
        [&]() { (void)assembleZcp3Bytes("const r1,0,0,0,0,18446744073709551616\n", 0x5000); },
        {"ImmediateOverflow", "instruction #0", "line 1", "pc=0x0000000000005000", "field=I"},
        "assemble bytes error location");
  }

  /* 11. 多行汇编/反汇编往返。 */
  {
    std::string text;
    std::vector<Zcp3Instruction> instructions;
    for (std::uint16_t opcode = 0; opcode < kZcp3OpcodeCount; ++opcode) {
      const Zcp3Instruction sample = makeSample(opcode);
      instructions.push_back(sample);
      text += disassembleZcp3(sample);
      text += '\n';
    }
    text = "; header comment\n" + text + "\n# trailing comment\n";
    const std::vector<Zcp3Instruction> assembled = assembleZcp3(text, 0x8000);
    require(assembled == instructions, "multi-line assemble matches 57 instructions");
    const std::vector<std::uint8_t> bytes = assembleZcp3Bytes(text, 0x8000);
    require(bytes.size() == instructions.size() * kZcp3InstructionBytes, "assembled bytes size");
    const std::vector<Zcp3Instruction> disassembled = disassembleZcp3Bytes(bytes, 0x8000);
    require(disassembled == instructions, "disassemble bytes multi-line");
    const std::string canonical = disassembleZcp3Text(instructions, 0x8000);
    require(assembleZcp3(canonical, 0x8000) == instructions, "disassemble text assemble roundtrip");
    require(disassembleZcp3Text(instructions, 0x8000) == canonical, "disassemble text deterministic");
    expectThrowsContains(
        [&]() {
          std::vector<std::uint8_t> odd(bytes.begin(), bytes.begin() + 15);
          (void)disassembleZcp3Bytes(odd, 0x8000);
        },
        {"InvalidInstructionSize", "instruction #0"}, "disassemble partial trailing instruction");
  }

  /* 12. PC 对齐、取指、步进与分支/溢出检查。 */
  {
    require(zcp3PcAligned(0) && zcp3PcAligned(0x1000) && zcp3PcAligned(0xfffffffffffffff0ull) &&
                !zcp3PcAligned(1) && !zcp3PcAligned(0x1008) && !zcp3PcAligned(0xffffffffffffffffull),
            "pc alignment predicate");
    requireZcp3PcAligned(0x1000);
    expectThrowsContains([]() { requireZcp3PcAligned(0x1004, Zcp3Location{0x1004, 2, 3}); },
                         {"PcMisaligned", "instruction #2", "line 3", "field=pc", "0x1004"},
                         "requireZcp3PcAligned throws located");
    ++stepChecks;

    const Zcp3Instruction mov = parseZcp3AsmLine("mov r1,r2,0,0,0,0");
    const Zcp3Instruction add = parseZcp3AsmLine("add r1,r2,r3,0,0,0");
    const std::vector<std::uint8_t> image = makeImage({mov, add});
    const Zcp3Instruction fetched = fetchZcp3(image, 0x1000, 0x1010);
    require(fetched == add, "fetch second instruction");
    expectThrowsContains([&]() { (void)fetchZcp3(image, 0x1000, 0x1004); },
                         {"PcMisaligned", "pc=0x0000000000001004", "field=pc"}, "fetch misaligned pc");
    expectThrowsContains([&]() { (void)fetchZcp3(image, 0x1000, 0x1020); },
                         {"PcOutOfRange", "pc=0x0000000000001020", "field=pc"}, "fetch out of range pc");
    expectThrowsContains([&]() { (void)fetchZcp3(image, 0x1000, 0x0ff0); },
                         {"PcOutOfRange", "field=pc"}, "fetch before base");
    expectThrowsContains([&]() { (void)fetchZcp3(image, 0x1008, 0x1010); },
                         {"PcMisaligned", "base pc", "field=pc"}, "fetch misaligned base");
    {
      std::vector<std::uint8_t> badImage = image;
      badImage[kZcp3InstructionBytes + 7] = 1;
      expectThrowsContains([&]() { (void)fetchZcp3(badImage, 0x1000, 0x1010); },
                           {"ReservedByteNonZero", "instruction #1", "pc=0x0000000000001010", "field=reserved"},
                           "fetch decode error location");
      expectThrowsContains([&]() { (void)stepZcp3(badImage, 0x1000, 0x1010, {}); },
                           {"ReservedByteNonZero", "instruction #1", "pc=0x0000000000001010", "field=reserved"},
                           "step decode error location");
    }
    std::array<std::uint64_t, kZcp3RegisterCount> registers{};
    const Zcp3StepResult step = stepZcp3(image, 0x1000, 0x1000, registers);
    require(step.instruction == mov && step.pc == 0x1000 && step.nextPc == 0x1010 && !step.branchTaken &&
                !step.writesLink,
            "step non-branch mov");
    require(zcp3NextPc(mov, 0x1000, registers) == 0x1010, "zcp3NextPc nonbranch");
    ++stepChecks;

    expectThrowsContains(
        [&]() {
          const std::vector<std::uint8_t> top = makeImage({parseZcp3AsmLine("nop")});
          (void)stepZcp3(top, 0xfffffffffffffff0ull, 0xfffffffffffffff0ull, registers);
        },
        {"PcOverflow", "instruction #0", "field=pc"}, "step pc+16 overflow");
    ++stepChecks;

    {
      const Zcp3Instruction jz = parseZcp3AsmLine("jz 0,r1,0,0,0,-16");
      const auto jzImage = makeImage({jz});
      registers[1] = 1;
      Zcp3StepResult result = stepZcp3(jzImage, 0x1000, 0x1000, registers);
      require(result.nextPc == 0x1010 && !result.branchTaken, "jz not taken");
      registers[1] = 0;
      result = stepZcp3(jzImage, 0x1000, 0x1000, registers);
      require(result.nextPc == 0x1000 && result.branchTaken, "jz taken negative offset");
      const Zcp3Instruction jzPositive = parseZcp3AsmLine("jz 0,r1,0,0,0,32");
      const auto jzPositiveImage = makeImage({jzPositive});
      registers[1] = 0;
      result = stepZcp3(jzPositiveImage, 0x1000, 0x1000, registers);
      require(result.nextPc == 0x1030 && result.branchTaken, "jz taken positive offset");
      const Zcp3Instruction jnz = parseZcp3AsmLine("jnz 0,r1,0,0,0,-16");
      const auto jnzImage = makeImage({jnz});
      registers[1] = 0;
      result = stepZcp3(jnzImage, 0x1000, 0x1000, registers);
      require(result.nextPc == 0x1010 && !result.branchTaken, "jnz not taken");
      registers[1] = 5;
      result = stepZcp3(jnzImage, 0x1000, 0x1000, registers);
      require(result.nextPc == 0x1000 && result.branchTaken, "jnz taken");
      const Zcp3Instruction jzMisaligned = parseZcp3AsmLine("jz 0,r1,0,0,0,4");
      const auto jzMisalignedImage = makeImage({jzMisaligned});
      registers[1] = 0;
      expectThrowsContains([&]() { (void)stepZcp3(jzMisalignedImage, 0x1000, 0x1000, registers); },
                           {"BranchTargetMisaligned", "field=target"}, "jz misaligned target");
      const Zcp3Instruction jzOverflow = parseZcp3AsmLine("jz 0,r1,0,0,0,9223372036854775807");
      const auto jzOverflowImage = makeImage({jzOverflow});
      expectThrowsContains(
          [&]() {
            (void)stepZcp3(jzOverflowImage, 0x8000000000000000ull, 0x8000000000000000ull, registers);
          },
          {"BranchTargetOverflow", "field=target"}, "jz target overflow");
      ++stepChecks;
    }
    {
      const Zcp3Instruction jump = parseZcp3AsmLine("jump 0,r2,0,0,0,-16");
      const auto jumpImage = makeImage({jump});
      registers[2] = 0x2000;
      Zcp3StepResult result = stepZcp3(jumpImage, 0x1000, 0x1000, registers);
      require(result.nextPc == 0x1ff0 && result.branchTaken && !result.writesLink, "jump negative offset");
      const Zcp3Instruction jumpZero = parseZcp3AsmLine("jump 0,r2,0,0,0,0");
      const auto jumpZeroImage = makeImage({jumpZero});
      result = stepZcp3(jumpZeroImage, 0x1000, 0x1000, registers);
      require(result.nextPc == 0x2000 && result.branchTaken, "jump A+0");
      const Zcp3Instruction jumpMisaligned = parseZcp3AsmLine("jump 0,r2,0,0,0,0");
      const auto jumpMisalignedImage = makeImage({jumpMisaligned});
      registers[2] = 0x2008;
      expectThrowsContains([&]() { (void)stepZcp3(jumpMisalignedImage, 0x1000, 0x1000, registers); },
                           {"BranchTargetMisaligned", "field=target"}, "jump misaligned target");
      registers[2] = 0xfffffffffffffff0ull;
      const Zcp3Instruction jumpOverflow = parseZcp3AsmLine("jump 0,r2,0,0,0,16");
      const auto jumpOverflowImage = makeImage({jumpOverflow});
      expectThrowsContains([&]() { (void)stepZcp3(jumpOverflowImage, 0x1000, 0x1000, registers); },
                           {"BranchTargetOverflow", "field=target"}, "jump target overflow");
      registers[2] = 0x10;
      const Zcp3Instruction jumpUnderflow = parseZcp3AsmLine("jump 0,r2,0,0,0,-32");
      const auto jumpUnderflowImage = makeImage({jumpUnderflow});
      expectThrowsContains([&]() { (void)stepZcp3(jumpUnderflowImage, 0x1000, 0x1000, registers); },
                           {"BranchTargetOverflow", "field=target"}, "jump target underflow");
      const Zcp3Instruction jumpAtTop = parseZcp3AsmLine("jump 0,r2,0,0,0,0");
      const auto jumpAtTopImage = makeImage({jumpAtTop});
      registers[2] = 0x1000;
      result = stepZcp3(jumpAtTopImage, 0xfffffffffffffff0ull, 0xfffffffffffffff0ull, registers);
      require(result.nextPc == 0x1000 && result.branchTaken, "jump at top pc uses target only");
      ++stepChecks;
    }
    {
      const Zcp3Instruction call = parseZcp3AsmLine("call r62,r3,0,0,0,16");
      const auto callImage = makeImage({call});
      registers[3] = 0x2000;
      Zcp3StepResult result = stepZcp3(callImage, 0x1000, 0x1000, registers);
      require(result.nextPc == 0x2010 && result.branchTaken && result.writesLink &&
                  result.linkRegister == 62 && result.linkValue == 0x1010,
              "call target and link");
      const Zcp3Instruction callMisaligned = parseZcp3AsmLine("call r62,r3,0,0,0,8");
      const auto callMisalignedImage = makeImage({callMisaligned});
      expectThrowsContains([&]() { (void)stepZcp3(callMisalignedImage, 0x1000, 0x1000, registers); },
                           {"BranchTargetMisaligned", "field=target"}, "call misaligned target");
      registers[3] = 0xfffffffffffffff0ull;
      const Zcp3Instruction callOverflow = parseZcp3AsmLine("call r62,r3,0,0,0,16");
      const auto callOverflowImage = makeImage({callOverflow});
      expectThrowsContains([&]() { (void)stepZcp3(callOverflowImage, 0x1000, 0x1000, registers); },
                           {"BranchTargetOverflow", "field=target"}, "call target overflow");
      registers[3] = 0x2000;
      const Zcp3Instruction callAtTop = parseZcp3AsmLine("call r62,r3,0,0,0,0");
      const auto callAtTopImage = makeImage({callAtTop});
      expectThrowsContains(
          [&]() { (void)stepZcp3(callAtTopImage, 0xfffffffffffffff0ull, 0xfffffffffffffff0ull, registers); },
          {"PcOverflow", "field=pc"}, "call link pc overflow checked before target");
      ++stepChecks;
    }
    expectThrowsContains(
        [&]() { (void)stepZcp3(image, 0x1000, 0x1004, registers); },
        {"PcMisaligned", "field=pc"}, "step misaligned pc");
    expectThrowsContains(
        [&]() { (void)stepZcp3(image, 0x1000, 0x1020, registers); },
        {"PcOutOfRange", "field=pc"}, "step out of image");
    expectThrowsContains(
        [&]() { (void)stepZcp3(image, 0x1008, 0x1000, registers); },
        {"PcMisaligned", "base pc", "field=pc"}, "step misaligned base");
    ++stepChecks;
  }

  /* 13. 源映射/行号映射辅助。 */
  {
    const std::vector<DebugSite> sites = {
        {"main.obr", 10, "main"},
        {"main.obr", 0, "main"},
        {"main.obr", 12, "helper"},
    };
    ++sourceMapChecks;
    require(zcp3PcForInstruction(0x4000, 0) == 0x4000, "source map index 0 pc");
    require(zcp3PcForInstruction(0x4000, 1) == 0x4010, "source map index 1 pc");
    require(zcp3PcForInstruction(0x4000, 2) == 0x4020, "source map index 2 pc");
    require(zcp3InstructionForPc(0x4000, 3, 0x4010) == 1, "source map pc to index");
    const DebugSite* site = zcp3SiteForPc(sites, 0x4000, 0x4020);
    require(site != nullptr && site->line == 12 && site->function == "helper" && site->file == "main.obr",
            "source map site for pc");
    require(zcp3LineForPc(sites, 0x4000, 0x4010) == 0, "source map generated line 0");
    require(zcp3LineForPc(sites, 0x4000, 0x4020) == 12, "source map line for pc");
    const std::optional<std::uint64_t> line10 = zcp3PcForLine(sites, 0x4000, 10);
    require(line10.has_value() && *line10 == 0x4000, "source map pc for line 10");
    const std::optional<std::uint64_t> line12 = zcp3PcForLine(sites, 0x4000, 12);
    require(line12.has_value() && *line12 == 0x4020, "source map pc for line 12");
    require(!zcp3PcForLine(sites, 0x4000, 11).has_value(), "source map line 11 absent");
    expectThrowsContains([&]() { (void)zcp3PcForLine(sites, 0x4000, 0); },
                         {"SourceLineInvalid", "field=line"}, "source map invalid line 0");
    expectThrowsContains([&]() { (void)zcp3PcForLine(sites, 0x4000, -1); },
                         {"SourceLineInvalid", "field=line"}, "source map invalid line -1");
    expectThrowsContains([&]() { (void)zcp3InstructionForPc(0x4000, 3, 0x4008); },
                         {"PcMisaligned", "field=pc"}, "source map misaligned pc");
    expectThrowsContains([&]() { (void)zcp3InstructionForPc(0x4000, 3, 0x4030); },
                         {"PcOutOfRange", "field=pc"}, "source map out of range pc");
    expectThrowsContains([&]() { (void)zcp3InstructionForPc(0x4000, 3, 0x3ff0); },
                         {"PcOutOfRange", "field=pc"}, "source map pc before base");
    expectThrowsContains([&]() { (void)zcp3PcForInstruction(0x4008, 0); },
                         {"PcMisaligned", "field=pc"}, "source map misaligned base");
    expectThrowsContains([&]() { (void)zcp3PcForInstruction(0xfffffffffffffff0ull, 1); },
                         {"PcOverflow", "field=pc"}, "source map pc overflow");
    expectThrowsContains([&]() { (void)zcp3PcForLine(sites, 0x4008, 10); },
                         {"PcMisaligned", "field=pc"}, "source map pc-for-line misaligned base");
    ++sourceMapChecks;
  }

  std::cout << "zcp3-codec-check: " << kZcp3OpcodeCount << " opcodes / " << registryRows
            << " InstructionRegistry rows matched; " << positiveRoundtrips
            << " positive encode/decode/disasm/asm roundtrips; " << widthCases << " load/store width cases; "
            << negativeCases << " negative cases rejected; " << stepChecks << " fetch/step/branch groups; "
            << sourceMapChecks << " source-map groups; " << checks << " total checks passed\n";
  return 0;
}
