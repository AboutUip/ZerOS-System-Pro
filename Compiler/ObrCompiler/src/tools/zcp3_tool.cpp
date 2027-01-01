#include "../support/Path.hpp"
#include "../Diagnostic.hpp"
#include "../Utf8.hpp"
#include "../image/Zcp3.hpp"

#include <array>
#include <cstdint>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <limits>
#include <sstream>
#include <string>
#include <string_view>
#include <vector>

namespace {

using namespace obr;

std::string readTextFile(const std::string& path) {
  std::ifstream input(obr::host::nativePath(path), std::ios::binary);
  if (!input) fail("cannot open " + path);
  std::ostringstream buffer;
  buffer << input.rdbuf();
  return buffer.str();
}

std::vector<std::uint8_t> readBinaryFile(const std::string& path) {
  std::ifstream input(obr::host::nativePath(path), std::ios::binary);
  if (!input) fail("cannot open " + path);
  std::vector<std::uint8_t> bytes((std::istreambuf_iterator<char>(input)),
                                  std::istreambuf_iterator<char>());
  return bytes;
}

void writeBinaryFile(const std::string& path, const std::vector<std::uint8_t>& bytes) {
  std::ofstream output(obr::host::nativePath(path), std::ios::binary);
  if (!output) fail("cannot write " + path);
  output.write(reinterpret_cast<const char*>(bytes.data()), static_cast<std::streamsize>(bytes.size()));
  if (!output) fail("cannot write " + path);
}

std::string trim(std::string_view text) {
  std::size_t begin = 0;
  while (begin < text.size()
    && (text[begin] == ' ' || text[begin] == '\t' || text[begin] == '\r' || text[begin] == '\n')) {
    ++begin;
  }
  std::size_t end = text.size();
  while (end > begin
    && (text[end - 1] == ' ' || text[end - 1] == '\t' || text[end - 1] == '\r' || text[end - 1] == '\n')) {
    --end;
  }
  return std::string(text.substr(begin, end - begin));
}

bool parseU64(const std::string& token, std::uint64_t& out, bool allowNegative) {
  if (token.empty()) return false;
  std::size_t index = 0;
  bool negative = false;
  if (token[0] == '-') {
    if (!allowNegative) return false;
    negative = true;
    index = 1;
  }
  if (index >= token.size()) return false;
  int base = 10;
  if (token.size() >= index + 2 && token[index] == '0' && (token[index + 1] == 'x' || token[index + 1] == 'X')) {
    base = 16;
    index += 2;
  }
  if (index >= token.size()) return false;
  std::uint64_t value = 0;
  for (; index < token.size(); ++index) {
    const char item = token[index];
    int digit = -1;
    if (item >= '0' && item <= '9') digit = item - '0';
    else if (base == 16 && item >= 'a' && item <= 'f') digit = item - 'a' + 10;
    else if (base == 16 && item >= 'A' && item <= 'F') digit = item - 'A' + 10;
    if (digit < 0 || digit >= base) return false;
    if (value > (std::numeric_limits<std::uint64_t>::max() - static_cast<std::uint64_t>(digit))
        / static_cast<std::uint64_t>(base)) {
      return false;
    }
    value = value * static_cast<std::uint64_t>(base) + static_cast<std::uint64_t>(digit);
  }
  out = negative ? static_cast<std::uint64_t>(0) - value : value;
  return true;
}

std::string hex64(std::uint64_t value) {
  std::ostringstream out;
  out << "0x" << std::hex << std::setw(16) << std::setfill('0') << value;
  return out.str();
}

std::string jsonEscape(const std::string& text) {
  static constexpr char kHex[] = "0123456789abcdef";
  const auto unicodeEscape = [&](std::uint32_t scalar) {
    std::string out;
    out += "\\u";
    for (int shift = 12; shift >= 0; shift -= 4) out.push_back(kHex[(scalar >> shift) & 0x0f]);
    return out;
  };
  std::string out;
  out.push_back('"');
  std::size_t index = 0;
  while (index < text.size()) {
    const unsigned char byte = static_cast<unsigned char>(text[index]);
    if (byte < 0x80) {
      const char raw = text[index];
      ++index;
      switch (raw) {
        case '"': out += "\\\""; break;
        case '\\': out += "\\\\"; break;
        case '\b': out += "\\b"; break;
        case '\f': out += "\\f"; break;
        case '\n': out += "\\n"; break;
        case '\r': out += "\\r"; break;
        case '\t': out += "\\t"; break;
        default:
          if (byte < 0x20) {
            out += "\\u00";
            out.push_back(kHex[(byte >> 4) & 0x0f]);
            out.push_back(kHex[byte & 0x0f]);
          } else {
            out.push_back(raw);
          }
          break;
      }
      continue;
    }
    const Utf8Step step = takeUtf8(text, index);
    if (!step.ok) {
      out += "\\ufffd";
      ++index;
      continue;
    }
    std::uint32_t scalar = step.scalar;
    if (scalar <= 0xffff) {
      out += unicodeEscape(scalar);
    } else {
      scalar -= 0x10000;
      out += unicodeEscape(0xd800 + (scalar >> 10));
      out += unicodeEscape(0xdc00 + (scalar & 0x3ff));
    }
    index = step.next;
  }
  out.push_back('"');
  return out;
}

bool blankOrComment(std::string_view line) {
  const std::size_t comment = line.find_first_of(";#");
  if (comment != std::string_view::npos) line = line.substr(0, comment);
  return trim(line).empty();
}

/* Sites sidecar: one entry per instruction, `line<TAB>file<TAB>function`. */
std::vector<DebugSite> loadSites(const std::string& path) {
  const std::string text = readTextFile(path);
  std::vector<DebugSite> sites;
  std::size_t lineNumber = 0;
  std::size_t start = 0;
  while (start <= text.size()) {
    const std::size_t newline = text.find('\n', start);
    const std::string raw = newline == std::string::npos ? text.substr(start) : text.substr(start, newline - start);
    ++lineNumber;
    std::string line = raw;
    if (!line.empty() && line.back() == '\r') line.pop_back();
    const std::string stripped = trim(line);
    if (!stripped.empty() && stripped[0] != '#') {
      std::vector<std::string> fields;
      std::size_t fieldStart = 0;
      while (true) {
        const std::size_t tab = line.find('\t', fieldStart);
        fields.push_back(line.substr(fieldStart, tab == std::string::npos ? std::string::npos : tab - fieldStart));
        if (tab == std::string::npos) break;
        fieldStart = tab + 1;
      }
      if (fields.size() < 3) fail("sites line " + std::to_string(lineNumber) + ": expected line<TAB>file<TAB>function");
      DebugSite site;
      std::uint64_t number = 0;
      const bool firstNumeric = parseU64(trim(fields[0]), number, false);
      if (firstNumeric) {
        site.line = static_cast<int>(number);
        site.file = trim(fields[1]);
        site.function = trim(fields[2]);
      } else {
        bool secondNumeric = parseU64(trim(fields[1]), number, false);
        if (!secondNumeric) {
          fail("sites line " + std::to_string(lineNumber) + ": missing numeric source line");
        }
        site.file = trim(fields[0]);
        site.line = static_cast<int>(number);
        site.function = trim(fields[2]);
      }
      if (number > static_cast<std::uint64_t>(std::numeric_limits<int>::max())) {
        fail("sites line " + std::to_string(lineNumber) + ": source line out of range");
      }
      sites.push_back(std::move(site));
    }
    if (newline == std::string::npos) break;
    start = newline + 1;
  }
  return sites;
}

void printUsage() {
  std::cerr
    << "usage:\n"
    << "  zcp3-tool asm <source> [-o <binary>] [--base-pc <addr>] [--quiet]\n"
    << "  zcp3-tool disasm <binary> [--base-pc <addr>] [--sites <tsv>] [--json]\n"
    << "  zcp3-tool step <binary> --pc <addr> [--base-pc <addr>] [--sites <tsv>]\n"
    << "                         [--reg rN=<value>]... [--json]\n"
    << "  zcp3-tool map --sites <tsv> (--pc <addr> | --line <n>) [--base-pc <addr>] [--json]\n"
    << "  zcp3-tool registry [--json]\n";
}

int commandAsm(const std::vector<std::string>& args) {
  if (args.size() < 2) {
    printUsage();
    return 2;
  }
  const std::string source = args[1];
  std::string output;
  std::uint64_t basePc = 0;
  bool quiet = false;
  for (std::size_t index = 2; index < args.size(); ++index) {
    if (args[index] == "-o" && index + 1 < args.size()) {
      output = args[++index];
    } else if (args[index] == "--base-pc" && index + 1 < args.size()) {
      if (!parseU64(args[++index], basePc, false)) fail("--base-pc must be an unsigned address");
    } else if (args[index] == "--quiet") {
      quiet = true;
    } else {
      fail("unknown asm argument: " + args[index]);
    }
  }
  if (!zcp3PcAligned(basePc)) {
    Zcp3Location loc;
    loc.pc = basePc;
    throwZcp3(Zcp3ErrorInfo{Zcp3ErrorCode::PcMisaligned, basePc, 0, 0, Zcp3Field::Pc,
                           "base pc is not 16-byte aligned"});
  }
  const std::string text = readTextFile(source);
  std::vector<Zcp3Instruction> instructions;
  std::vector<std::uint8_t> bytes;
  std::size_t lineNumber = 0;
  std::size_t start = 0;
  while (start <= text.size()) {
    const std::size_t newline = text.find('\n', start);
    const std::string raw = newline == std::string::npos ? text.substr(start) : text.substr(start, newline - start);
    ++lineNumber;
    if (!blankOrComment(raw)) {
      Zcp3Location loc;
      loc.instruction = instructions.size();
      loc.line = lineNumber;
      loc.pc = zcp3PcForInstruction(basePc, loc.instruction, loc);
      Zcp3Instruction instruction;
      Zcp3ErrorInfo error;
      if (!tryParseZcp3AsmLine(raw, instruction, error, loc)) {
        std::cerr << source << ":" << lineNumber << ": error: " << formatZcp3Error(error) << "\n";
        return 1;
      }
      const std::array<std::uint8_t, kZcp3InstructionBytes> encoded = encodeZcp3(instruction, loc);
      bytes.insert(bytes.end(), encoded.begin(), encoded.end());
      instructions.push_back(instruction);
      if (!quiet) {
        std::cout << hex64(loc.pc) << "  #" << loc.instruction << "  " << disassembleZcp3(instruction, loc) << "\n";
      }
    }
    if (newline == std::string::npos) break;
    start = newline + 1;
  }
  if (!output.empty()) writeBinaryFile(output, bytes);
  return 0;
}

int commandDisasm(const std::vector<std::string>& args) {
  if (args.size() < 2) {
    printUsage();
    return 2;
  }
  const std::string binary = args[1];
  std::string sitesPath;
  std::uint64_t basePc = 0;
  bool json = false;
  for (std::size_t index = 2; index < args.size(); ++index) {
    if (args[index] == "--base-pc" && index + 1 < args.size()) {
      if (!parseU64(args[++index], basePc, false)) fail("--base-pc must be an unsigned address");
    } else if (args[index] == "--sites" && index + 1 < args.size()) {
      sitesPath = args[++index];
    } else if (args[index] == "--json") {
      json = true;
    } else {
      fail("unknown disasm argument: " + args[index]);
    }
  }
  if (!zcp3PcAligned(basePc)) {
    throwZcp3(Zcp3ErrorInfo{Zcp3ErrorCode::PcMisaligned, basePc, 0, 0, Zcp3Field::Pc,
                           "base pc is not 16-byte aligned"});
  }
  const std::vector<std::uint8_t> bytes = readBinaryFile(binary);
  if (bytes.size() % kZcp3InstructionBytes != 0) {
    const std::size_t complete = bytes.size() / kZcp3InstructionBytes;
    Zcp3Location loc;
    loc.pc = zcp3PcForInstruction(basePc, complete, loc);
    loc.instruction = complete;
    throwZcp3(Zcp3ErrorInfo{Zcp3ErrorCode::InvalidInstructionSize, loc.pc, loc.instruction, 0,
                           Zcp3Field::None,
                           "instruction image size " + std::to_string(bytes.size()) + " is not a multiple of 16"});
  }
  const std::vector<DebugSite> sites = sitesPath.empty() ? std::vector<DebugSite>{} : loadSites(sitesPath);
  const std::size_t count = bytes.size() / kZcp3InstructionBytes;
  if (!sites.empty() && sites.size() != count) {
    fail("sites count " + std::to_string(sites.size()) + " does not match instruction count " +
         std::to_string(count));
  }
  if (json) std::cout << "[\n";
  for (std::size_t index = 0; index < count; ++index) {
    Zcp3Location loc;
    loc.instruction = index;
    loc.line = sites.empty() ? 0 : static_cast<std::size_t>(sites[index].line);
    loc.pc = zcp3PcForInstruction(basePc, index, loc);
    Zcp3Instruction instruction = decodeZcp3(
        std::span<const std::uint8_t>(bytes.data() + index * kZcp3InstructionBytes, kZcp3InstructionBytes), loc);
    const std::string text = disassembleZcp3(instruction, loc);
    const DebugSite* site = sites.empty() ? nullptr : &sites[index];
    if (json) {
      std::cout << "  {\"instruction\":" << index << ",\"pc\":" << loc.pc
                << ",\"text\":" << jsonEscape(text) << ",\"line\":" << (site == nullptr ? 0 : site->line)
                << ",\"file\":" << jsonEscape(site == nullptr ? std::string() : site->file)
                << ",\"function\":" << jsonEscape(site == nullptr ? std::string() : site->function) << "}";
      if (index + 1 != count) std::cout << ",";
      std::cout << "\n";
    } else {
      std::cout << hex64(loc.pc) << "  #" << index << "  " << text;
      if (site != nullptr && (site->line != 0 || !site->file.empty() || !site->function.empty())) {
        std::cout << "  ; line=" << site->line << " file=" << site->file << " function=" << site->function;
      }
      std::cout << "\n";
    }
  }
  if (json) std::cout << "]\n";
  return 0;
}

int commandStep(const std::vector<std::string>& args) {
  if (args.size() < 2) {
    printUsage();
    return 2;
  }
  const std::string binary = args[1];
  std::string sitesPath;
  std::uint64_t basePc = 0;
  std::uint64_t pc = 0;
  bool havePc = false;
  bool json = false;
  std::array<std::uint64_t, kZcp3RegisterCount> registers{};
  for (std::size_t index = 2; index < args.size(); ++index) {
    if (args[index] == "--pc" && index + 1 < args.size()) {
      if (!parseU64(args[++index], pc, false)) fail("--pc must be an unsigned address");
      havePc = true;
    } else if (args[index] == "--base-pc" && index + 1 < args.size()) {
      if (!parseU64(args[++index], basePc, false)) fail("--base-pc must be an unsigned address");
    } else if (args[index] == "--sites" && index + 1 < args.size()) {
      sitesPath = args[++index];
    } else if (args[index] == "--reg" && index + 1 < args.size()) {
      const std::string item = args[++index];
      const std::size_t eq = item.find('=');
      if (eq == std::string::npos || eq < 2 || item[0] != 'r') fail("--reg must be rN=<value>");
      std::uint64_t number = 0;
      if (!parseU64(item.substr(1, eq - 1), number, false) || number >= kZcp3RegisterCount) {
        fail("register must be r0..r63: " + item);
      }
      std::uint64_t value = 0;
      if (!parseU64(item.substr(eq + 1), value, true)) fail("bad register value: " + item);
      registers[static_cast<std::size_t>(number)] = value;
    } else if (args[index] == "--json") {
      json = true;
    } else {
      fail("unknown step argument: " + args[index]);
    }
  }
  if (!havePc) fail("step requires --pc");
  const std::vector<std::uint8_t> bytes = readBinaryFile(binary);
  const std::vector<DebugSite> sites = sitesPath.empty() ? std::vector<DebugSite>{} : loadSites(sitesPath);
  const std::size_t count = bytes.size() / kZcp3InstructionBytes;
  if (bytes.size() % kZcp3InstructionBytes != 0) {
    throwZcp3(Zcp3ErrorInfo{Zcp3ErrorCode::InvalidInstructionSize, basePc, count, 0, Zcp3Field::None,
                           "instruction image size " + std::to_string(bytes.size()) + " is not a multiple of 16"});
  }
  if (!sites.empty() && sites.size() != count) {
    fail("sites count " + std::to_string(sites.size()) + " does not match instruction count " +
         std::to_string(count));
  }
  Zcp3Location loc;
  if (!sites.empty()) {
    const std::size_t index = zcp3InstructionForPc(basePc, count, pc);
    loc.instruction = index;
    loc.line = static_cast<std::size_t>(sites[index].line);
  } else {
    loc.pc = pc;
    if (zcp3PcAligned(basePc) && zcp3PcAligned(pc) && pc >= basePc) {
      loc.instruction = static_cast<std::size_t>((pc - basePc) / kZcp3InstructionBytes);
    }
  }
  const Zcp3StepResult result = stepZcp3(
      std::span<const std::uint8_t>(bytes.data(), bytes.size()), basePc, pc, registers, loc);
  const DebugSite* site = nullptr;
  if (!sites.empty()) {
    const std::size_t index = zcp3InstructionForPc(basePc, count, pc);
    site = &sites[index];
  }
  const std::string text = disassembleZcp3(result.instruction, loc);
  if (json) {
    std::cout << "{\"pc\":" << result.pc << ",\"nextPc\":" << result.nextPc
              << ",\"instruction\":" << loc.instruction
              << ",\"text\":" << jsonEscape(text)
              << ",\"branchTaken\":" << (result.branchTaken ? "true" : "false")
              << ",\"writesLink\":" << (result.writesLink ? "true" : "false")
              << ",\"linkRegister\":" << static_cast<unsigned>(result.linkRegister)
              << ",\"linkValue\":" << result.linkValue
              << ",\"line\":" << (site == nullptr ? 0 : site->line)
              << ",\"file\":" << jsonEscape(site == nullptr ? std::string() : site->file)
              << ",\"function\":" << jsonEscape(site == nullptr ? std::string() : site->function)
              << "}\n";
  } else {
    std::cout << "pc=" << hex64(result.pc) << " nextPc=" << hex64(result.nextPc)
              << " instruction=#" << loc.instruction << "\n";
    if (site != nullptr) {
      std::cout << "source=" << site->file << ":" << site->line << " function=" << site->function << "\n";
    }
    std::cout << "text=" << text << "\n";
    std::cout << "branchTaken=" << (result.branchTaken ? "true" : "false")
              << " writesLink=" << (result.writesLink ? "true" : "false")
              << " linkRegister=r" << static_cast<unsigned>(result.linkRegister)
              << " linkValue=" << hex64(result.linkValue) << "\n";
  }
  return 0;
}

int commandMap(const std::vector<std::string>& args) {
  std::string sitesPath;
  std::uint64_t basePc = 0;
  std::uint64_t pc = 0;
  int line = 0;
  bool havePc = false;
  bool haveLine = false;
  bool json = false;
  for (std::size_t index = 1; index < args.size(); ++index) {
    if (args[index] == "--sites" && index + 1 < args.size()) {
      sitesPath = args[++index];
    } else if (args[index] == "--pc" && index + 1 < args.size()) {
      if (!parseU64(args[++index], pc, false)) fail("--pc must be an unsigned address");
      havePc = true;
    } else if (args[index] == "--line" && index + 1 < args.size()) {
      std::uint64_t value = 0;
      if (!parseU64(args[++index], value, false) || value > 2147483647ULL) fail("--line must be a positive source line");
      line = static_cast<int>(value);
      haveLine = true;
    } else if (args[index] == "--base-pc" && index + 1 < args.size()) {
      if (!parseU64(args[++index], basePc, false)) fail("--base-pc must be an unsigned address");
    } else if (args[index] == "--json") {
      json = true;
    } else {
      fail("unknown map argument: " + args[index]);
    }
  }
  if (sitesPath.empty()) fail("map requires --sites");
  if (havePc == haveLine) fail("map requires exactly one of --pc or --line");
  const std::vector<DebugSite> sites = loadSites(sitesPath);
  if (havePc) {
    const std::size_t index = zcp3InstructionForPc(basePc, sites.size(), pc);
    const DebugSite& site = sites[index];
    if (json) {
      std::cout << "{\"pc\":" << pc << ",\"instruction\":" << index
                << ",\"line\":" << site.line << ",\"file\":" << jsonEscape(site.file)
                << ",\"function\":" << jsonEscape(site.function) << "}\n";
    } else {
      std::cout << "pc=" << hex64(pc) << " instruction=#" << index << " line=" << site.line
                << " file=" << site.file << " function=" << site.function << "\n";
    }
    return 0;
  }
  const std::optional<std::uint64_t> found = zcp3PcForLine(sites, basePc, line);
  if (!found.has_value()) {
    std::cerr << "zcp3-tool: no instruction for source line " << line << "\n";
    return 1;
  }
  const std::size_t index = zcp3InstructionForPc(basePc, sites.size(), *found);
  if (json) {
    std::cout << "{\"line\":" << line << ",\"pc\":" << *found << ",\"instruction\":" << index
              << ",\"file\":" << jsonEscape(sites[index].file)
              << ",\"function\":" << jsonEscape(sites[index].function) << "}\n";
  } else {
    std::cout << "line=" << line << " pc=" << hex64(*found) << " instruction=#" << index
              << " file=" << sites[index].file << " function=" << sites[index].function << "\n";
  }
  return 0;
}

int commandRegistry(const std::vector<std::string>& args) {
  bool json = false;
  for (std::size_t index = 1; index < args.size(); ++index) {
    if (args[index] == "--json") json = true;
    else fail("unknown registry argument: " + args[index]);
  }
  if (json) std::cout << "[\n";
  for (std::size_t index = 0; index < kZcp3Opcodes.size(); ++index) {
    const Zcp3OpcodeInfo& info = kZcp3Opcodes[index];
    if (json) {
      std::cout << "  {\"opcode\":" << info.opcode << ",\"name\":" << jsonEscape(info.name)
                << ",\"uses\":" << static_cast<unsigned>(info.uses)
                << ",\"signedI\":" << (info.signedI ? "true" : "false")
                << ",\"minI\":" << info.minI << ",\"maxI\":" << info.maxI
                << ",\"minB\":" << static_cast<unsigned>(info.minB)
                << ",\"minC\":" << static_cast<unsigned>(info.minC)
                << ",\"contract\":" << jsonEscape(info.contract) << "}";
      if (index + 1 != kZcp3Opcodes.size()) std::cout << ",";
      std::cout << "\n";
    } else {
      std::cout << info.opcode << "\t" << info.name << "\t" << static_cast<unsigned>(info.uses) << "\t"
                << info.minI << "\t" << info.maxI << "\t" << static_cast<unsigned>(info.minB) << "\t"
                << static_cast<unsigned>(info.minC) << "\t" << info.contract << "\n";
    }
  }
  if (json) std::cout << "]\n";
  return 0;
}

}  // namespace

int toolMain(int argc, char** argv) {
  try {
    if (argc < 2) {
      printUsage();
      return 2;
    }
    const std::string command = argv[1];
    std::vector<std::string> args;
    for (int index = 1; index < argc; ++index) args.emplace_back(argv[index]);
    if (command == "asm") return commandAsm(args);
    if (command == "disasm") return commandDisasm(args);
    if (command == "step") return commandStep(args);
    if (command == "map") return commandMap(args);
    if (command == "registry") return commandRegistry(args);
    if (command == "-h" || command == "--help" || command == "help") {
      printUsage();
      return 0;
    }
    std::cerr << "zcp3-tool: unknown command " << command << "\n";
    printUsage();
    return 2;
  } catch (const Error& error) {
    std::cerr << "zcp3-tool: " << error.what() << "\n";
    return 1;
  } catch (const std::exception& error) {
    std::cerr << "zcp3-tool: " << error.what() << "\n";
    return 1;
  }
}
