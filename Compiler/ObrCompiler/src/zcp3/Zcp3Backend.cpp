#include "../support/Path.hpp"
#include "Zcp3Backend.hpp"

#include "../Diagnostic.hpp"
#include "../Utf8.hpp"

#include <algorithm>
#include <cctype>
#include <cstdint>
#include <fstream>
#include <limits>
#include <sstream>
#include <string>
#include <vector>

namespace obr {
namespace zcp3 {

Generator::Generator(Unit& unit, ZbinKind kind, uint64_t stackBytes, bool freestanding, uint64_t heapBytes,
                     bool optimize)
    : unit_(unit), kind_(kind), stackBytes_(stackBytes), heapBytes_(heapBytes),
      freestanding_(freestanding), optimize_(optimize) {}

bool Generator::functionLive(int index) const {
  if (index < 0 || static_cast<std::size_t>(index) >= liveFunctions_.size()) return true;
  return liveFunctions_[static_cast<std::size_t>(index)] != 0;
}

Zcp3UnitResult Generator::run() {
  if (optimize_) {
    liveFunctions_ = computeReachableFunctions(unit_, kind_);
  } else {
    liveFunctions_.assign(unit_.functions.size(), 1);
  }
  buildSymbols();
  int mainIndex = -1;
  for (std::size_t index = 0; index < unit_.functions.size(); index += 1) {
    const Function& fn = unit_.functions[index];
    if (fn.imported || fn.intrinsic) continue;
    if (fn.name == "main") mainIndex = static_cast<int>(index);
  }
  if (kind_ == ZbinKind::Shared) {
    bool hasExport = false;
    for (const ZbinSymbolSpec& symbol : symbols_) {
      if (symbol.binding == ZbinSymbolBinding::Export) hasExport = true;
    }
    if (!hasExport) fail("ZCP3 backend: shared image requires at least one export");
  }
  if (kind_ == ZbinKind::Executable || kind_ == ZbinKind::Driver) {
    if (mainIndex < 0) fail("ZCP3 backend: executable requires deRfun main");
    const Function& entry = unit_.functions[static_cast<std::size_t>(mainIndex)];
    if (!entry.params.empty()) {
      const Param& param = entry.params[0];
      const bool args = entry.params.size() == 1 && param.mode == ParamMode::None &&
                        param.type == TypeKind::Array && param.pointee == TypeKind::String &&
                        param.typeName == "string";
      if (!args) {
        fail(entry.origin + ":" + std::to_string(entry.line) + ": " + entry.name +
             ": ZCP3 backend: main with parameters is not supported");
      }
    }
    if (entry.ret != TypeKind::Void && !supportedValueType(entry.ret)) {
      fail(entry.origin + ":" + std::to_string(entry.line) + ": " + entry.name +
           ": ZCP3 backend: main return type is not supported");
    }
  }
  // Keep code address 0 as the null function pointer sentinel. The first real
  // function must never live at offset 0 because the standalone loader maps
  // CODE at address 0 and a real function pointer must be distinguishable from
  // null during indirect-call checks.
  {
    Zcp3Instruction padding{};
    padding.opcode = op::kNop;
    code_.push_back(padding);
    sites_.push_back(DebugSite{});
  }
  for (std::size_t index = 0; index < unit_.functions.size(); index += 1) {
    Function& fn = unit_.functions[index];
    if (fn.imported || fn.intrinsic || isPlatformSkippedFunction(fn)) continue;
    if (!functionLive(static_cast<int>(index))) continue;
    emitFunction(fn, functionSymbol(static_cast<int>(index)));
  }
  emitHelpers();
  finalizeData();
  if (optimize_) {
    optimizeZcp3Code(code_, sites_, branches_, labels_, pendingRelocs_, symbols_, noMemoryOptRanges_);
  }
  resolveBranches();
  ZbinProgramSpec spec;
  spec.kind = kind_;
  spec.module.code = code_;
  spec.module.codeSites = sites_;
  spec.module.symbols = symbols_;
  spec.module.ro = ro_;
  spec.module.data = data_;
  spec.module.dataMemorySize = dataMemorySize_;
  spec.module.roAlignment = 1;
  spec.module.dataAlignment = data_.empty() ? 1u : 8u;
  std::vector<PendingReloc> ordered = pendingRelocs_;
  std::sort(ordered.begin(), ordered.end(), [](const PendingReloc& left, const PendingReloc& right) {
    if (left.section != right.section) {
      return static_cast<uint64_t>(left.section) < static_cast<uint64_t>(right.section);
    }
    if (left.offset != right.offset) return left.offset < right.offset;
    return left.symbol < right.symbol;
  });
  for (const PendingReloc& pending : ordered) {
    if (pending.offset % 8u != 0) fail("ZCP3 backend: relocation patch is not 8-byte aligned");
    ZbinRelocationSpec relocation;
    relocation.section = pending.section;
    relocation.offset = pending.offset;
    relocation.symbol = pending.symbol;
    relocation.kind = ZbinRelocationKind::Address;
    relocation.addend = pending.addend;
    spec.module.relocations.push_back(relocation);
  }
  for (std::size_t index = 1; index < spec.module.relocations.size(); index += 1) {
    const ZbinRelocationSpec& previous = spec.module.relocations[index - 1];
    const ZbinRelocationSpec& current = spec.module.relocations[index];
    if (current.section == previous.section &&
        current.offset < previous.offset + kZbinPatchBytes) {
      fail("ZCP3 backend: relocation order is not strictly ascending");
    }
  }
  if (kind_ == ZbinKind::Executable || kind_ == ZbinKind::Driver) {
    if (stackBytes_ == 0 || stackBytes_ % kZbinStackAlignment != 0) {
      fail("ZCP3 backend: stackBytes must be a positive multiple of 16");
    }
    spec.entryOffset = symbols_[functionSymbol(mainIndex)].offset;
    spec.stackBytes = stackBytes_;
  } else {
    spec.entryOffset = 0;
    spec.stackBytes = 0;
  }
  const std::vector<uint8_t> bytes = kind_ == ZbinKind::Object ? emitZbinObject(spec.module)
                                                                 : emitZbinProgram(spec);
  const ZbinImage image = parseZbinBytes(bytes, "Zcp3Backend");
  Zcp3UnitResult result;
  result.spec = std::move(spec);
  result.bytes = bytes;
  result.image = image;
  result.entryOffset = result.spec.entryOffset;
  if (mainIndex >= 0 && (kind_ == ZbinKind::Executable || kind_ == ZbinKind::Driver)) {
    result.entrySymbol = symbols_[functionSymbol(mainIndex)].name;
  }
  return result;
}

}  // namespace zcp3

Zcp3UnitResult compileZcp3Unit(Unit& unit, ZbinKind kind, uint64_t stackBytes, bool freestanding,
                               uint64_t heapBytes, bool optimize) {
  if (heapBytes < zcp3::Generator::kDefaultHeapBytes || heapBytes > zcp3::Generator::kMaxHeapBytes
      || heapBytes % 4096u != 0u) {
    fail("heap-bytes must be a 4096-byte multiple in 1048576..536870912");
  }
  zcp3::Generator generator(unit, kind, stackBytes, freestanding, heapBytes, optimize);
  return generator.run();
}

namespace {

std::string readSidecarFile(const std::string& path) {
  std::ifstream input(obr::host::nativePath(path), std::ios::binary);
  if (!input) fail("cannot open " + path);
  std::ostringstream buffer;
  buffer << input.rdbuf();
  std::string text = buffer.str();
  if (text.find('\0') != std::string::npos) fail(path + ": NUL byte is not allowed");
  std::vector<uint32_t> scalars;
  if (!utf8Scalars(text, scalars)) fail(path + ": invalid UTF-8");
  if (text.size() >= 3 && static_cast<unsigned char>(text[0]) == 0xef &&
      static_cast<unsigned char>(text[1]) == 0xbb && static_cast<unsigned char>(text[2]) == 0xbf) {
    text.erase(0, 3);
  }
  return text;
}

bool keyPosition(const std::string& line, const std::string& key, std::size_t& position) {
  const std::string needle = "\"" + key + "\":";
  const std::size_t found = line.find(needle);
  if (found == std::string::npos) return false;
  position = found + needle.size();
  while (position < line.size() && (line[position] == ' ' || line[position] == '\t')) position += 1;
  return true;
}

bool parseJsonInt(const std::string& line, std::size_t& position, int& value, int& raw) {
  while (position < line.size() && (line[position] == ' ' || line[position] == '\t')) position += 1;
  bool negative = false;
  if (position < line.size() && line[position] == '-') {
    negative = true;
    position += 1;
  }
  const std::size_t start = position;
  long long result = 0;
  while (position < line.size() && std::isdigit(static_cast<unsigned char>(line[position]))) {
    result = result * 10 + (line[position] - '0');
    if (result > static_cast<long long>(std::numeric_limits<int>::max())) return false;
    position += 1;
  }
  if (position == start) return false;
  value = static_cast<int>(negative ? -result : result);
  raw = value;
  return true;
}

void appendUtf8(std::string& out, uint32_t scalar) {
  if (scalar == 0) fail("ZBIN debug sidecar: NUL scalar is not allowed");
  if (scalar <= 0x7f) {
    out.push_back(static_cast<char>(scalar));
  } else if (scalar <= 0x7ff) {
    out.push_back(static_cast<char>(0xc0 | (scalar >> 6)));
    out.push_back(static_cast<char>(0x80 | (scalar & 0x3f)));
  } else if (scalar <= 0xffff) {
    if (scalar >= 0xd800 && scalar <= 0xdfff) fail("ZBIN debug sidecar: surrogate scalar is not valid UTF-8");
    out.push_back(static_cast<char>(0xe0 | (scalar >> 12)));
    out.push_back(static_cast<char>(0x80 | ((scalar >> 6) & 0x3f)));
    out.push_back(static_cast<char>(0x80 | (scalar & 0x3f)));
  } else if (scalar <= 0x10ffff) {
    out.push_back(static_cast<char>(0xf0 | (scalar >> 18)));
    out.push_back(static_cast<char>(0x80 | ((scalar >> 12) & 0x3f)));
    out.push_back(static_cast<char>(0x80 | ((scalar >> 6) & 0x3f)));
    out.push_back(static_cast<char>(0x80 | (scalar & 0x3f)));
  } else {
    fail("ZBIN debug sidecar: scalar is out of Unicode range");
  }
}

bool parseJsonString(const std::string& line, std::size_t& position, std::string& out) {
  while (position < line.size() && (line[position] == ' ' || line[position] == '\t')) position += 1;
  if (position >= line.size() || line[position] != '"') return false;
  position += 1;
  out.clear();
  while (position < line.size()) {
    const char ch = line[position];
    if (ch == '"') {
      position += 1;
      return true;
    }
    if (ch == '\\') {
      position += 1;
      if (position >= line.size()) return false;
      const char escaped = line[position++];
      switch (escaped) {
        case '"': out.push_back('"'); break;
        case '\\': out.push_back('\\'); break;
        case '/': out.push_back('/'); break;
        case 'b': out.push_back('\b'); break;
        case 'f': out.push_back('\f'); break;
        case 'n': out.push_back('\n'); break;
        case 'r': out.push_back('\r'); break;
        case 't': out.push_back('\t'); break;
        case 'u': {
          if (position + 4 > line.size()) return false;
          uint32_t scalar = 0;
          for (int i = 0; i < 4; i += 1) {
            const char digit = line[position + static_cast<std::size_t>(i)];
            int value = -1;
            if (digit >= '0' && digit <= '9') value = digit - '0';
            else if (digit >= 'a' && digit <= 'f') value = digit - 'a' + 10;
            else if (digit >= 'A' && digit <= 'F') value = digit - 'A' + 10;
            if (value < 0) return false;
            scalar = (scalar << 4) | static_cast<uint32_t>(value);
          }
          position += 4;
          if (scalar == 0) return false;
          appendUtf8(out, scalar);
          break;
        }
        default:
          return false;
      }
      continue;
    }
    if (static_cast<unsigned char>(ch) < 0x20) return false;
    out.push_back(ch);
    position += 1;
  }
  return false;
}

bool parseSidecarEntry(const std::string& line, Zcp3DebugSiteRecord& record) {
  std::size_t pos = 0;
  int value = 0;
  int raw = 0;
  if (!keyPosition(line, "instruction", pos) || !parseJsonInt(line, pos, value, raw) || value < 0) return false;
  record.instruction = static_cast<std::size_t>(value);
  if (!keyPosition(line, "line", pos) || !parseJsonInt(line, pos, value, raw) || value < 0) return false;
  record.line = value;
  if (!keyPosition(line, "file", pos) || !parseJsonString(line, pos, record.file)) return false;
  if (!keyPosition(line, "function", pos) || !parseJsonString(line, pos, record.function)) return false;
  if (record.file.find('\0') != std::string::npos || record.function.find('\0') != std::string::npos) return false;
  std::vector<uint32_t> scalars;
  if (!utf8Scalars(record.file, scalars) || !utf8Scalars(record.function, scalars)) return false;
  return true;
}

}  // namespace

namespace {

std::string hexEncode(const std::string& bytes) {
  static constexpr char kHex[] = "0123456789abcdef";
  std::string out;
  out.reserve(bytes.size() * 2);
  for (unsigned char byte : bytes) {
    out.push_back(kHex[(byte >> 4) & 0x0f]);
    out.push_back(kHex[byte & 0x0f]);
  }
  return out;
}

bool hexDecode(const std::string& text, std::string& out) {
  if (text.size() % 2 != 0) return false;
  out.clear();
  out.reserve(text.size() / 2);
  for (std::size_t index = 0; index < text.size(); index += 2) {
    int value = 0;
    for (int part = 0; part < 2; part += 1) {
      const char ch = text[index + static_cast<std::size_t>(part)];
      int digit = -1;
      if (ch >= '0' && ch <= '9') digit = ch - '0';
      else if (ch >= 'a' && ch <= 'f') digit = ch - 'a' + 10;
      else if (ch >= 'A' && ch <= 'F') digit = ch - 'A' + 10;
      if (digit < 0) return false;
      value = (value << 4) | digit;
    }
    out.push_back(static_cast<char>(value));
  }
  return true;
}

bool parseDecimal(const std::string& text, std::size_t& value) {
  if (text.empty()) return false;
  std::size_t result = 0;
  for (char ch : text) {
    if (ch < '0' || ch > '9') return false;
    const std::size_t digit = static_cast<std::size_t>(ch - '0');
    if (result > (std::numeric_limits<std::size_t>::max() - digit) / 10) return false;
    result = result * 10 + digit;
  }
  value = result;
  return true;
}

void requireUtf8Sidecar(const std::string& text, const std::string& label) {
  if (text.find('\0') != std::string::npos) fail(label + ": NUL byte is not allowed");
  std::vector<uint32_t> scalars;
  if (!utf8Scalars(text, scalars)) fail(label + ": invalid UTF-8");
}

}  // namespace

std::string formatZcp3ArchiveDebugSidecar(const std::vector<Zcp3ArchiveDebugMember>& members) {
  std::ostringstream out;
  out << "obr-zbin-archive-debug 1\n";
  for (const Zcp3ArchiveDebugMember& member : members) {
    requireUtf8Sidecar(member.name, "archive debug member name");
    if (member.name.empty() || member.name.find('/') != std::string::npos) {
      fail("archive debug member name is invalid");
    }
    out << "member " << hexEncode(member.name) << " " << member.records.size() << " "
        << member.records.size() << "\n";
    for (std::size_t index = 0; index < member.records.size(); index += 1) {
      const Zcp3DebugSiteRecord& record = member.records[index];
      if (record.instruction != index) {
        fail("archive debug member sidecar instruction index mismatch");
      }
      requireUtf8Sidecar(record.file, "archive debug member file");
      requireUtf8Sidecar(record.function, "archive debug member function");
      out << record.instruction << "\t" << record.line << "\t" << hexEncode(record.file) << "\t"
          << hexEncode(record.function) << "\n";
    }
  }
  return out.str();
}

void writeZcp3ArchiveDebugSidecar(const std::string& path, const std::vector<Zcp3ArchiveDebugMember>& members) {
  const std::string text = formatZcp3ArchiveDebugSidecar(members);
  std::ofstream output(obr::host::nativePath(path), std::ios::binary);
  if (!output) fail("写不出 " + path);
  output.write(text.data(), static_cast<std::streamsize>(text.size()));
  if (!output) fail("写不出 " + path);
}

std::vector<Zcp3ArchiveDebugMember> parseZcp3ArchiveDebugSidecar(const std::string& path) {
  const std::string text = readSidecarFile(path);
  std::vector<std::string> lines;
  std::size_t start = 0;
  while (start <= text.size()) {
    const std::size_t end = text.find('\n', start);
    std::string line = end == std::string::npos ? text.substr(start) : text.substr(start, end - start);
    if (!line.empty() && line.back() == '\r') line.pop_back();
    lines.push_back(std::move(line));
    if (end == std::string::npos) break;
    start = end + 1;
  }
  if (lines.empty() || lines[0] != "obr-zbin-archive-debug 1") {
    fail(path + ": ZBIN archive debug sidecar header mismatch: expected obr-zbin-archive-debug 1");
  }
  std::vector<Zcp3ArchiveDebugMember> members;
  std::size_t at = 1;
  while (at < lines.size()) {
    if (lines[at].empty()) {
      at += 1;
      continue;
    }
    if (lines[at].rfind("member ", 0) != 0) fail(path + ": invalid ZBIN archive debug sidecar member line");
    std::istringstream header(lines[at].substr(7));
    std::string hexName;
    std::string instructionCountText;
    std::string recordCountText;
    if (!(header >> hexName >> instructionCountText >> recordCountText)) {
      fail(path + ": malformed ZBIN archive debug sidecar member header");
    }
    std::string name;
    if (!hexDecode(hexName, name) || name.empty() || name.find('/') != std::string::npos) {
      fail(path + ": invalid ZBIN archive debug sidecar member name");
    }
    requireUtf8Sidecar(name, path + ": archive debug member name");
    std::size_t instructionCount = 0;
    std::size_t recordCount = 0;
    if (!parseDecimal(instructionCountText, instructionCount) ||
        !parseDecimal(recordCountText, recordCount)) {
      fail(path + ": invalid ZBIN archive debug sidecar member counts");
    }
    if (instructionCount != recordCount) {
      fail(path + ": archive debug member instruction/record count mismatch");
    }
    at += 1;
    Zcp3ArchiveDebugMember member;
    member.name = name;
    member.records.reserve(recordCount);
    for (std::size_t index = 0; index < recordCount; index += 1) {
      if (at >= lines.size()) fail(path + ": truncated ZBIN archive debug sidecar records");
      const std::string& line = lines[at];
      const std::size_t tab1 = line.find('\t');
      const std::size_t tab2 = tab1 == std::string::npos ? std::string::npos : line.find('\t', tab1 + 1);
      const std::size_t tab3 = tab2 == std::string::npos ? std::string::npos : line.find('\t', tab2 + 1);
      if (tab1 == std::string::npos || tab2 == std::string::npos || tab3 == std::string::npos) {
        fail(path + ": malformed ZBIN archive debug sidecar record");
      }
      Zcp3DebugSiteRecord record;
      std::size_t instruction = 0;
      std::size_t lineNumber = 0;
      if (!parseDecimal(line.substr(0, tab1), instruction) ||
          !parseDecimal(line.substr(tab1 + 1, tab2 - tab1 - 1), lineNumber)) {
        fail(path + ": invalid ZBIN archive debug sidecar record numbers");
      }
      if (instruction != index) fail(path + ": archive debug record instruction index mismatch");
      if (!hexDecode(line.substr(tab2 + 1, tab3 - tab2 - 1), record.file) ||
          !hexDecode(line.substr(tab3 + 1), record.function)) {
        fail(path + ": invalid ZBIN archive debug sidecar record hex");
      }
      requireUtf8Sidecar(record.file, path + ": archive debug record file");
      requireUtf8Sidecar(record.function, path + ": archive debug record function");
      record.instruction = instruction;
      record.line = lineNumber > static_cast<std::size_t>(std::numeric_limits<int>::max())
                        ? std::numeric_limits<int>::max()
                        : static_cast<int>(lineNumber);
      member.records.push_back(std::move(record));
      at += 1;
    }
    members.push_back(std::move(member));
  }
  return members;
}

std::vector<Zcp3DebugSiteRecord> parseZcp3DebugSidecar(const std::string& path) {
  const std::string text = readSidecarFile(path);
  const std::size_t newline = text.find('\n');
  if (newline == std::string::npos) fail(path + ": ZBIN debug sidecar truncated: missing newline after header");
  std::string header = text.substr(0, newline);
  if (!header.empty() && header.back() == '\r') header.pop_back();
  if (header != "obr-zbin-debug 1") {
    fail(path + ": ZBIN debug sidecar header mismatch: expected obr-zbin-debug 1");
  }
  std::vector<Zcp3DebugSiteRecord> records;
  std::size_t start = newline + 1;
  while (start <= text.size()) {
    const std::size_t end = text.find('\n', start);
    std::string line = end == std::string::npos ? text.substr(start) : text.substr(start, end - start);
    if (!line.empty() && line.back() == '\r') line.pop_back();
    if (line.find("\"instruction\":") != std::string::npos) {
      Zcp3DebugSiteRecord record;
      if (!parseSidecarEntry(line, record)) fail(path + ": invalid ZBIN debug sidecar entry");
      if (record.instruction != records.size()) {
        fail(path + ": ZBIN debug sidecar instruction index mismatch: expected " +
             std::to_string(records.size()) + " got " + std::to_string(record.instruction));
      }
      records.push_back(std::move(record));
    }
    if (end == std::string::npos) break;
    start = end + 1;
  }
  return records;
}

}  // namespace obr
