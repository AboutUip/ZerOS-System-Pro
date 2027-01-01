#include "../support/Path.hpp"
#include "ZbinEmitter.hpp"

#include "../Diagnostic.hpp"
#include "../Utf8.hpp"

#include <algorithm>
#include <array>
#include <bit>
#include <fstream>
#include <iomanip>
#include <limits>
#include <map>
#include <set>
#include <sstream>
#include <utility>

namespace obr {
namespace {

constexpr uint64_t kMaxU64 = std::numeric_limits<uint64_t>::max();
constexpr uint64_t kMaxI64 = static_cast<uint64_t>(std::numeric_limits<int64_t>::max());
constexpr uint64_t kMinI64Magnitude = kMaxI64 + 1;

[[noreturn]] void emitFail(ZbinEmitErrorCode code, const std::string& detail,
                           const ZbinErrorLocation& location = {}) {
  fail(formatZbinEmitError(code, detail, location));
}

bool isPowerOfTwo(uint64_t value) {
  return value != 0 && (value & (value - 1)) == 0;
}

uint64_t alignUpChecked(uint64_t value, uint64_t alignment, ZbinEmitErrorCode code,
                        const std::string& label) {
  if (!isPowerOfTwo(alignment)) {
    emitFail(code, label + " alignment 必须为正二次幂: " + std::to_string(alignment));
  }
  const uint64_t mask = alignment - 1;
  if (value > kMaxU64 - mask) {
    emitFail(code, label + " 对齐回绕");
  }
  return (value + mask) & ~mask;
}

uint64_t checkedAdd(uint64_t left, uint64_t right, ZbinEmitErrorCode code,
                    const std::string& label) {
  if (left > kMaxU64 - right) emitFail(code, label + " 加法回绕");
  return left + right;
}

const char* sectionTypeName(ZbinSectionType type) {
  switch (type) {
    case ZbinSectionType::Code: return "CODE";
    case ZbinSectionType::Ro: return "RO";
    case ZbinSectionType::Data: return "DATA";
    case ZbinSectionType::Str: return "STR";
    case ZbinSectionType::Sym: return "SYM";
    case ZbinSectionType::Rel: return "REL";
    case ZbinSectionType::Members: return "MEMBERS";
  }
  return "UNKNOWN";
}

bool isDefinitionSection(ZbinSectionType type) {
  return type == ZbinSectionType::Code || type == ZbinSectionType::Ro ||
         type == ZbinSectionType::Data;
}

bool isAsciiAlpha(char ch) {
  return (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z');
}

bool isAsciiDigit(char ch) { return ch >= '0' && ch <= '9'; }

bool isModuleName(const std::string& text) {
  if (text.empty()) return false;
  std::size_t start = 0;
  while (start < text.size()) {
    const std::size_t dot = text.find('.', start);
    const std::size_t end = dot == std::string::npos ? text.size() : dot;
    if (end == start) return false;
    const char first = text[start];
    if (!isAsciiAlpha(first) && first != '_') return false;
    for (std::size_t index = start + 1; index < end; index += 1) {
      const char ch = text[index];
      if (!isAsciiAlpha(ch) && !isAsciiDigit(ch) && ch != '_') return false;
    }
    if (dot == std::string::npos) break;
    start = dot + 1;
    if (start == text.size()) return false;
  }
  return true;
}

void validateUtf8Name(const std::string& text, const char* what, ZbinEmitErrorCode code,
                      const std::string& context) {
  if (text.empty()) {
    emitFail(code, std::string(what) + " 为空" + (context.empty() ? "" : " (" + context + ")"));
  }
  if (text.find('\0') != std::string::npos) {
    emitFail(code, std::string(what) + " 含 NUL" + (context.empty() ? "" : " (" + context + ")"));
  }
  std::vector<uint32_t> scalars;
  if (!utf8Scalars(text, scalars)) {
    emitFail(code, std::string(what) + " 不是严格 UTF-8" + (context.empty() ? "" : " (" + context + ")"));
  }
}

bool archiveNameLess(const std::string& left, const std::string& right) {
  const std::size_t count = std::min(left.size(), right.size());
  for (std::size_t index = 0; index < count; index += 1) {
    const unsigned char a = static_cast<unsigned char>(left[index]);
    const unsigned char b = static_cast<unsigned char>(right[index]);
    if (a != b) return a < b;
  }
  return left.size() < right.size();
}

void validateInstruction(const Zcp3Instruction& instruction, std::size_t index,
                         const DebugSite* site, uint64_t basePc = 0) {
  uint64_t pc = 0;
  try {
    pc = zcp3PcForInstruction(basePc, index);
  } catch (const Error& error) {
    emitFail(ZbinEmitErrorCode::InvalidInstruction, error.what(),
             ZbinErrorLocation{basePc, index, site == nullptr ? 0 : site->line,
                               site == nullptr ? "" : site->file,
                               site == nullptr ? "" : site->function});
  }
  Zcp3Location loc;
  loc.pc = pc;
  loc.instruction = index;
  if (site != nullptr) {
    if (site->line < 0) {
      emitFail(ZbinEmitErrorCode::InvalidArgument, "源行号不能为负: " + std::to_string(site->line),
               ZbinErrorLocation{pc, index, site->line, site->file, site->function});
    }
    loc.line = static_cast<std::size_t>(site->line);
  }
  Zcp3ErrorInfo error;
  std::array<uint8_t, kZcp3InstructionBytes> encoded{};
  if (!tryEncodeZcp3(instruction, encoded, error, loc)) {
    emitFail(ZbinEmitErrorCode::InvalidInstruction, formatZcp3Error(error),
             ZbinErrorLocation{pc, index, site == nullptr ? 0 : site->line,
                               site == nullptr ? "" : site->file,
                               site == nullptr ? "" : site->function});
  }
}

std::vector<uint8_t> encodeInstructionsChecked(std::span<const Zcp3Instruction> instructions,
                                               std::span<const DebugSite> sites, uint64_t basePc) {
  if (!sites.empty() && sites.size() != instructions.size()) {
    emitFail(ZbinEmitErrorCode::InvalidArgument,
             "codeSites 数量必须为 0 或等于指令数: " + std::to_string(sites.size()) + " vs " +
                 std::to_string(instructions.size()));
  }
  if (instructions.size() > kMaxU64 / kZcp3InstructionBytes) {
    emitFail(ZbinEmitErrorCode::CodeSizeInvalid, "指令流长度超出 u64 字节范围");
  }
  std::vector<uint8_t> out;
  out.reserve(instructions.size() * kZcp3InstructionBytes);
  for (std::size_t index = 0; index < instructions.size(); index += 1) {
    const DebugSite* site = sites.empty() ? nullptr : &sites[index];
    validateInstruction(instructions[index], index, site, basePc);
    Zcp3Location loc;
    loc.pc = zcp3PcForInstruction(basePc, index);
    loc.instruction = index;
    loc.line = site == nullptr || site->line <= 0 ? 0 : static_cast<std::size_t>(site->line);
    const std::array<uint8_t, kZcp3InstructionBytes> encoded = encodeZcp3(instructions[index], loc);
    out.insert(out.end(), encoded.begin(), encoded.end());
  }
  return out;
}

void validateAlignment(uint64_t alignment, uint64_t minimum, const std::string& label) {
  if (!isPowerOfTwo(alignment)) {
    emitFail(ZbinEmitErrorCode::InvalidAlignment,
             label + " alignment 必须为正二次幂: " + std::to_string(alignment));
  }
  if (alignment < minimum) {
    emitFail(ZbinEmitErrorCode::InvalidAlignment,
             label + " alignment 至少为 " + std::to_string(minimum) + ": " +
                 std::to_string(alignment));
  }
}

void writeBytesFile(const std::string& path, const std::vector<uint8_t>& bytes) {
  std::ofstream output(obr::host::nativePath(path), std::ios::binary);
  if (!output) emitFail(ZbinEmitErrorCode::IoError, "写不出 " + path);
  output.write(reinterpret_cast<const char*>(bytes.data()), static_cast<std::streamsize>(bytes.size()));
  if (!output) emitFail(ZbinEmitErrorCode::IoError, "写不出 " + path);
}

std::string jsonQuote(const std::string& text) {
  std::string out;
  out.push_back('"');
  for (const char raw : text) {
    const unsigned char byte = static_cast<unsigned char>(raw);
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
          static constexpr char kHex[] = "0123456789abcdef";
          out += "\\u00";
          out.push_back(kHex[(byte >> 4) & 0x0f]);
          out.push_back(kHex[byte & 0x0f]);
        } else {
          out.push_back(raw);
        }
        break;
    }
  }
  out.push_back('"');
  return out;
}

void writeLe64(std::vector<uint8_t>& bytes, uint64_t offset, uint64_t value) {
  for (int index = 0; index < 8; index += 1) {
    bytes[static_cast<std::size_t>(offset) + static_cast<std::size_t>(index)] =
        static_cast<uint8_t>((value >> (index * 8)) & 0xffu);
  }
}

int sectionIndexForType(const ZbinImage& image, ZbinSectionType type) {
  for (std::size_t index = 0; index < image.sections.size(); index += 1) {
    if (image.sections[index].type == static_cast<uint64_t>(type)) return static_cast<int>(index);
  }
  return -1;
}

}  // namespace

const char* zbinEmitErrorCodeName(ZbinEmitErrorCode code) noexcept {
  switch (code) {
    case ZbinEmitErrorCode::InvalidArgument: return "InvalidArgument";
    case ZbinEmitErrorCode::InvalidKind: return "InvalidKind";
    case ZbinEmitErrorCode::InvalidAlignment: return "InvalidAlignment";
    case ZbinEmitErrorCode::EmptyCode: return "EmptyCode";
    case ZbinEmitErrorCode::CodeSizeInvalid: return "CodeSizeInvalid";
    case ZbinEmitErrorCode::InvalidInstruction: return "InvalidInstruction";
    case ZbinEmitErrorCode::EntryInvalid: return "EntryInvalid";
    case ZbinEmitErrorCode::StackInvalid: return "StackInvalid";
    case ZbinEmitErrorCode::SectionInvalid: return "SectionInvalid";
    case ZbinEmitErrorCode::RightsInvalid: return "RightsInvalid";
    case ZbinEmitErrorCode::InvalidName: return "InvalidName";
    case ZbinEmitErrorCode::InvalidSymbol: return "InvalidSymbol";
    case ZbinEmitErrorCode::DuplicateExport: return "DuplicateExport";
    case ZbinEmitErrorCode::UnresolvedStrongSymbol: return "UnresolvedStrongSymbol";
    case ZbinEmitErrorCode::InvalidRelocation: return "InvalidRelocation";
    case ZbinEmitErrorCode::RelocationOrder: return "RelocationOrder";
    case ZbinEmitErrorCode::ArchiveInvalid: return "ArchiveInvalid";
    case ZbinEmitErrorCode::ArchiveMemberInvalid: return "ArchiveMemberInvalid";
    case ZbinEmitErrorCode::NestedArchive: return "NestedArchive";
    case ZbinEmitErrorCode::LinkError: return "LinkError";
    case ZbinEmitErrorCode::DebugLocation: return "DebugLocation";
    case ZbinEmitErrorCode::IoError: return "IoError";
  }
  return "Unknown";
}

std::string formatZbinErrorLocation(const ZbinErrorLocation& location) {
  std::ostringstream out;
  out << "pc=0x" << std::hex << std::setw(16) << std::setfill('0') << location.pc << std::dec;
  out << " instruction #" << location.instruction;
  if (location.line != 0) out << " (line " << location.line << ")";
  if (!location.file.empty()) out << " file=" << location.file;
  if (!location.function.empty()) out << " function=" << location.function;
  return out.str();
}

std::string formatZbinEmitError(ZbinEmitErrorCode code, const std::string& detail,
                                const ZbinErrorLocation& location) {
  return std::string("ZBIN emitter ") + zbinEmitErrorCodeName(code) + " at " +
         formatZbinErrorLocation(location) + ": " + detail;
}

std::vector<uint8_t> encodeZcp3Code(std::span<const Zcp3Instruction> instructions) {
  return encodeInstructionsChecked(instructions, {}, 0);
}

std::vector<Zcp3Instruction> decodeZcp3Code(std::span<const uint8_t> bytes) {
  if (bytes.size() % kZcp3InstructionBytes != 0) {
    emitFail(ZbinEmitErrorCode::CodeSizeInvalid,
             "ZCP3 指令流长度不是 16 B 倍数: " + std::to_string(bytes.size()));
  }
  std::vector<Zcp3Instruction> out;
  out.reserve(bytes.size() / kZcp3InstructionBytes);
  for (std::size_t index = 0; index < bytes.size() / kZcp3InstructionBytes; index += 1) {
    Zcp3Location loc;
    loc.pc = zcp3PcForInstruction(0, index);
    loc.instruction = index;
    out.push_back(decodeZcp3(bytes.subspan(index * kZcp3InstructionBytes, kZcp3InstructionBytes), loc));
  }
  return out;
}

std::size_t ZbinCodeBuilder::add(const Zcp3Instruction& instruction, DebugSite site) {
  validateInstruction(instruction, instructions_.size(), &site);
  instructions_.push_back(instruction);
  sites_.push_back(std::move(site));
  return instructions_.size() - 1;
}

std::size_t ZbinCodeBuilder::addAsm(std::string_view text, DebugSite site) {
  if (site.line < 0) {
    emitFail(ZbinEmitErrorCode::InvalidArgument, "源行号不能为负: " + std::to_string(site.line),
             ZbinErrorLocation{byteSize(), instructions_.size(), site.line, site.file, site.function});
  }
  const std::size_t index = instructions_.size();
  Zcp3Location loc;
  loc.pc = byteSize();
  loc.instruction = index;
  loc.line = site.line <= 0 ? 0 : static_cast<std::size_t>(site.line);
  Zcp3ErrorInfo error;
  Zcp3Instruction instruction;
  if (!tryParseZcp3AsmLine(text, instruction, error, loc)) {
    emitFail(ZbinEmitErrorCode::InvalidInstruction, formatZcp3Error(error),
             ZbinErrorLocation{loc.pc, index, site.line, site.file, site.function});
  }
  validateInstruction(instruction, index, &site);
  instructions_.push_back(instruction);
  sites_.push_back(std::move(site));
  return index;
}

std::size_t ZbinCodeBuilder::addNop(DebugSite site) {
  Zcp3Instruction instruction;
  instruction.opcode = 0;
  return add(instruction, std::move(site));
}

uint64_t ZbinCodeBuilder::byteSize() const noexcept {
  return static_cast<uint64_t>(instructions_.size()) * kZcp3InstructionBytes;
}

uint64_t ZbinCodeBuilder::offsetForInstruction(std::size_t index) const {
  if (index >= instructions_.size()) {
    emitFail(ZbinEmitErrorCode::InvalidArgument,
             "指令序号越界: " + std::to_string(index) + " / " + std::to_string(instructions_.size()));
  }
  return static_cast<uint64_t>(index) * kZcp3InstructionBytes;
}

uint64_t ZbinCodeBuilder::pcForInstruction(std::size_t index, uint64_t basePc) const {
  if (index >= instructions_.size()) {
    emitFail(ZbinEmitErrorCode::InvalidArgument,
             "指令序号越界: " + std::to_string(index) + " / " + std::to_string(instructions_.size()));
  }
  return zcp3PcForInstruction(basePc, index);
}

std::vector<uint8_t> ZbinCodeBuilder::bytes() const {
  return encodeZcp3Code(instructions_);
}

ZbinImage buildZbinProgramImage(const ZbinProgramSpec& spec) {
  if (!zbinIsKnownKind(static_cast<uint16_t>(spec.kind))) {
    emitFail(ZbinEmitErrorCode::InvalidKind,
             "未知 ZBIN kind: " + std::to_string(static_cast<uint16_t>(spec.kind)));
  }
  if (spec.kind == ZbinKind::Archive) {
    emitFail(ZbinEmitErrorCode::InvalidKind, "archive 必须经 emitZbinArchive 构造，不能带程序段");
  }

  const ZbinModuleSpec& module = spec.module;
  if (module.code.empty()) {
    emitFail(ZbinEmitErrorCode::EmptyCode, "CODE 为空（至少一条 ZCP3 指令）");
  }
  validateAlignment(module.codeAlignment, kZbinCodeAlignment, "CODE");
  validateAlignment(module.roAlignment, 1, "RO");
  validateAlignment(module.dataAlignment, 1, "DATA");
  validateAlignment(module.stringAlignment, 1, "STR");
  validateAlignment(module.symbolAlignment, 1, "SYM");
  validateAlignment(module.relocationAlignment, 1, "REL");

  if (module.data.empty()) {
    if (module.dataMemorySize != 0) {
      emitFail(ZbinEmitErrorCode::SectionInvalid, "dataMemorySize 非零但没有 DATA 字节");
    }
  } else if (module.dataMemorySize != 0 && module.dataMemorySize < module.data.size()) {
    emitFail(ZbinEmitErrorCode::SectionInvalid,
             "DATA memorySize 小于 fileSize: " + std::to_string(module.dataMemorySize) + " < " +
                 std::to_string(module.data.size()));
  }

  const std::vector<uint8_t> codeBytes =
      encodeInstructionsChecked(module.code, module.codeSites, 0);
  if (codeBytes.size() % kZbinCodeAlignment != 0) {
    emitFail(ZbinEmitErrorCode::CodeSizeInvalid, "CODE 大小不是 16 B 倍数");
  }

  const uint64_t codeSize = static_cast<uint64_t>(codeBytes.size());
  const uint64_t roSize = static_cast<uint64_t>(module.ro.size());
  const uint64_t dataFileSize = static_cast<uint64_t>(module.data.size());
  const uint64_t dataMemorySize =
      module.data.empty() ? 0 : (module.dataMemorySize == 0 ? dataFileSize : module.dataMemorySize);
  const bool hasRo = roSize != 0;
  const bool hasData = dataFileSize != 0;

  auto mapSection = [&](ZbinSectionType type, ZbinEmitErrorCode code,
                        const std::string& context) -> uint64_t {
    if (!isDefinitionSection(type)) {
      emitFail(code, context + " 只能引用 CODE/RO/DATA: " + sectionTypeName(type));
    }
    if (type == ZbinSectionType::Code) return 0;
    if (type == ZbinSectionType::Ro) {
      if (!hasRo) emitFail(code, context + " 引用不存在的 RO 段");
      return 1;
    }
    if (!hasData) emitFail(code, context + " 引用不存在的 DATA 段");
    return hasRo ? 2 : 1;
  };

  auto sectionMemorySizeFor = [&](ZbinSectionType type) -> uint64_t {
    switch (type) {
      case ZbinSectionType::Code: return codeSize;
      case ZbinSectionType::Ro: return roSize;
      case ZbinSectionType::Data: return dataMemorySize;
      default: return 0;
    }
  };

  // 严格校验符号模型并准备 STR 名字序列。
  if (!module.symbols.empty()) {
    std::set<std::string> exported;
    for (std::size_t index = 0; index < module.symbols.size(); index += 1) {
      const ZbinSymbolSpec& symbol = module.symbols[index];
      const uint64_t bindingValue = static_cast<uint64_t>(symbol.binding);
      if (bindingValue > static_cast<uint64_t>(ZbinSymbolBinding::Import)) {
        emitFail(ZbinEmitErrorCode::InvalidSymbol,
                 "symbol #" + std::to_string(index) + " binding 非法: " + std::to_string(bindingValue));
      }
      validateUtf8Name(symbol.name, "SYM name", ZbinEmitErrorCode::InvalidName,
                       "symbol #" + std::to_string(index));
      if (symbol.binding == ZbinSymbolBinding::Import) {
        if (symbol.offset != 0 || symbol.size != 0) {
          emitFail(ZbinEmitErrorCode::InvalidSymbol,
                   "导入符号 section/offset/size 必须为零: " + symbol.name);
        }
        if (!symbol.module.empty()) {
          if (!isModuleName(symbol.module)) {
            emitFail(ZbinEmitErrorCode::InvalidName,
                     "导入模块名不是点分 ASCII 标识符: " + symbol.module + " (" + symbol.name + ")");
          }
        } else if (spec.kind != ZbinKind::Object) {
          emitFail(ZbinEmitErrorCode::UnresolvedStrongSymbol,
                   "未解析强符号: " + symbol.name + " (kind=" + zbinKindName(static_cast<uint16_t>(spec.kind)) +
                       ")");
        }
      } else {
        if (!symbol.module.empty()) {
          emitFail(ZbinEmitErrorCode::InvalidSymbol,
                   "定义符号 module 必须为空: " + symbol.name);
        }
        if (!isDefinitionSection(symbol.section)) {
          emitFail(ZbinEmitErrorCode::SectionInvalid,
                   "定义符号 section 必须为 CODE/RO/DATA: " + symbol.name + " -> " +
                       sectionTypeName(symbol.section));
        }
        (void)mapSection(symbol.section, ZbinEmitErrorCode::SectionInvalid,
                         "定义符号 " + symbol.name);
        if (symbol.size == 0) {
          emitFail(ZbinEmitErrorCode::InvalidSymbol, "定义符号 size 必须为正: " + symbol.name);
        }
        const uint64_t memorySize = sectionMemorySizeFor(symbol.section);
        if (symbol.offset > memorySize || symbol.size > memorySize - symbol.offset) {
          emitFail(ZbinEmitErrorCode::InvalidSymbol,
                   "定义符号范围越界: " + symbol.name + " offset=" + std::to_string(symbol.offset) +
                       " size=" + std::to_string(symbol.size));
        }
        if (symbol.section == ZbinSectionType::Code &&
            (symbol.offset % kZbinCodeAlignment != 0 || symbol.size % kZbinCodeAlignment != 0)) {
          emitFail(ZbinEmitErrorCode::InvalidSymbol,
                   "CODE 符号起点与长度必须为 16 B 倍数: " + symbol.name);
        }
        if (symbol.binding == ZbinSymbolBinding::Export) {
          if (!exported.insert(symbol.name).second) {
            emitFail(ZbinEmitErrorCode::DuplicateExport, "重复导出符号: " + symbol.name);
          }
        }
      }
    }
    if (spec.kind == ZbinKind::Shared) {
      bool hasExport = false;
      for (const ZbinSymbolSpec& symbol : module.symbols) {
        if (symbol.binding == ZbinSymbolBinding::Export) {
          hasExport = true;
          break;
        }
      }
      if (!hasExport) {
        emitFail(ZbinEmitErrorCode::InvalidSymbol, "共享库必须有至少一个导出符号");
      }
    }
  } else if (spec.kind == ZbinKind::Shared) {
    emitFail(ZbinEmitErrorCode::InvalidSymbol, "共享库必须有导出符号表");
  }

  // 名称表：先全部符号名，再按导入顺序追加去重后的模块名。
  std::vector<std::string> names;
  names.reserve(module.symbols.size() * 2);
  for (const ZbinSymbolSpec& symbol : module.symbols) names.push_back(symbol.name);
  const std::size_t moduleNameStart = names.size();
  for (const ZbinSymbolSpec& symbol : module.symbols) {
    if (symbol.binding == ZbinSymbolBinding::Import && !symbol.module.empty()) {
      names.push_back(symbol.module);
    }
  }

  ZbinStringTable strings;
  if (!names.empty()) strings = buildZbinStringTable(names);

  std::vector<ZbinSymbol> wireSymbols;
  wireSymbols.reserve(module.symbols.size());
  std::map<std::string, uint64_t> moduleOffsets;
  if (!module.symbols.empty()) {
    for (std::size_t index = 0; index < names.size(); index += 1) {
      if (index >= moduleNameStart) moduleOffsets.emplace(names[index], strings.offsets[index]);
    }
    for (std::size_t index = 0; index < module.symbols.size(); index += 1) {
      const ZbinSymbolSpec& symbol = module.symbols[index];
      ZbinSymbol wire;
      wire.nameOffset = strings.offsets[index];
      wire.name = symbol.name;
      if (symbol.binding == ZbinSymbolBinding::Import) {
        wire.section = 0;
        wire.offset = 0;
        wire.size = 0;
        wire.binding = static_cast<uint64_t>(ZbinSymbolBinding::Import);
        if (symbol.module.empty()) {
          wire.module = 0;
        } else {
          const auto found = moduleOffsets.find(symbol.module);
          if (found == moduleOffsets.end()) {
            emitFail(ZbinEmitErrorCode::InvalidSymbol, "模块名字符串缺失: " + symbol.module);
          }
          wire.module = found->second + 1;
          wire.moduleName = symbol.module;
        }
      } else {
        wire.section = mapSection(symbol.section, ZbinEmitErrorCode::SectionInvalid,
                                  "符号 " + symbol.name);
        wire.offset = symbol.offset;
        wire.size = symbol.size;
        wire.binding = static_cast<uint64_t>(symbol.binding);
        wire.module = 0;
      }
      wireSymbols.push_back(std::move(wire));
    }
  }

  // 重定位：严格 8 B 对齐、范围内、按目标目录索引与偏移严格升序且不重叠。
  std::vector<ZbinRelocation> wireRelocations;
  if (!module.relocations.empty()) {
    if (wireSymbols.empty()) {
      emitFail(ZbinEmitErrorCode::InvalidRelocation, "REL 表必须伴随 SYM");
    }
    bool hasPrevious = false;
    uint64_t previousSection = 0;
    uint64_t previousOffset = 0;
    wireRelocations.reserve(module.relocations.size());
    for (std::size_t index = 0; index < module.relocations.size(); index += 1) {
      const ZbinRelocationSpec& relocation = module.relocations[index];
      const uint64_t kindValue = static_cast<uint64_t>(relocation.kind);
      if (kindValue != static_cast<uint64_t>(ZbinRelocationKind::Address) &&
          kindValue != static_cast<uint64_t>(ZbinRelocationKind::Relative)) {
        emitFail(ZbinEmitErrorCode::InvalidRelocation,
                 "REL kind 未知: " + std::to_string(kindValue) + " (#" + std::to_string(index) + ")");
      }
      const uint64_t sectionIndex =
          mapSection(relocation.section, ZbinEmitErrorCode::InvalidRelocation,
                     "重定位 #" + std::to_string(index));
      if (relocation.symbol >= wireSymbols.size()) {
        emitFail(ZbinEmitErrorCode::InvalidRelocation,
                 "REL symbol 索引越界: " + std::to_string(relocation.symbol) + " / " +
                     std::to_string(wireSymbols.size()));
      }
      if (relocation.offset % kZbinPatchBytes != 0) {
        emitFail(ZbinEmitErrorCode::InvalidRelocation,
                 "REL 补丁偏移未 8 B 对齐: " + std::to_string(relocation.offset));
      }
      const uint64_t memorySize = sectionMemorySizeFor(relocation.section);
      if (relocation.offset > memorySize || kZbinPatchBytes > memorySize - relocation.offset) {
        emitFail(ZbinEmitErrorCode::InvalidRelocation,
                 "REL 补丁越界: " + std::string(sectionTypeName(relocation.section)) + " offset=" +
                     std::to_string(relocation.offset));
      }
      if (hasPrevious) {
        if (sectionIndex < previousSection ||
            (sectionIndex == previousSection && relocation.offset <= previousOffset)) {
          emitFail(ZbinEmitErrorCode::RelocationOrder, "REL 未按 section+offset 严格升序");
        }
        if (sectionIndex == previousSection) {
          if (previousOffset > kMaxU64 - kZbinPatchBytes ||
              relocation.offset < previousOffset + kZbinPatchBytes) {
            emitFail(ZbinEmitErrorCode::InvalidRelocation, "REL 补丁相互重叠");
          }
        }
      }
      ZbinRelocation wire;
      wire.section = sectionIndex;
      wire.offset = relocation.offset;
      wire.symbol = relocation.symbol;
      wire.kind = kindValue;
      wire.addend = relocation.addend;
      wireRelocations.push_back(wire);
      hasPrevious = true;
      previousSection = sectionIndex;
      previousOffset = relocation.offset;
    }
  }

  std::vector<ZbinSection> sections;
  sections.push_back(makeZbinSection(static_cast<uint64_t>(ZbinSectionType::Code), codeBytes, 0,
                                     module.codeAlignment));
  if (hasRo) {
    sections.push_back(makeZbinSection(static_cast<uint64_t>(ZbinSectionType::Ro), module.ro, 0,
                                       module.roAlignment));
  }
  if (hasData) {
    sections.push_back(makeZbinSection(static_cast<uint64_t>(ZbinSectionType::Data), module.data,
                                       dataMemorySize, module.dataAlignment));
  }
  if (!wireSymbols.empty()) {
    sections.push_back(makeZbinSection(static_cast<uint64_t>(ZbinSectionType::Str), strings.bytes, 0,
                                       module.stringAlignment));
    sections.push_back(makeZbinSection(static_cast<uint64_t>(ZbinSectionType::Sym),
                                       encodeZbinSymbolTable(wireSymbols), 0, module.symbolAlignment));
  }
  if (!wireRelocations.empty()) {
    sections.push_back(makeZbinSection(static_cast<uint64_t>(ZbinSectionType::Rel),
                                       encodeZbinRelocationTable(wireRelocations), 0,
                                       module.relocationAlignment));
  }

  // 入口/栈规则。
  if (spec.kind == ZbinKind::Executable || spec.kind == ZbinKind::Driver) {
    if (spec.stackBytes == 0 || spec.stackBytes % kZbinStackAlignment != 0) {
      emitFail(ZbinEmitErrorCode::StackInvalid,
               "可执行/驱动 stackBytes 必须为正 16 B 倍数: " + std::to_string(spec.stackBytes));
    }
    if (spec.entryOffset % kZbinCodeAlignment != 0) {
      emitFail(ZbinEmitErrorCode::EntryInvalid,
               "可执行/驱动入口必须 16 B 对齐: " + std::to_string(spec.entryOffset));
    }
    if (spec.entryOffset >= codeSize || codeSize - spec.entryOffset < kZbinCodeAlignment) {
      emitFail(ZbinEmitErrorCode::EntryInvalid,
               "入口不在 CODE 内或不足一条指令: " + std::to_string(spec.entryOffset) + " / " +
                   std::to_string(codeSize));
    }
  } else {
    if (spec.entryOffset != 0 || spec.stackBytes != 0) {
      emitFail(ZbinEmitErrorCode::EntryInvalid,
               "非可执行/驱动 entry 与 stackBytes 必须为 0");
    }
  }

  ZbinImage image;
  image.header.formatVersion = kZbinFormatVersion;
  image.header.kind = static_cast<uint16_t>(spec.kind);
  image.header.directory = kZbinDirectoryOffset;
  image.header.count = static_cast<uint64_t>(sections.size());
  image.header.entry = spec.entryOffset;
  image.header.stackBytes = spec.stackBytes;
  image.header.flags = kZbinHeaderFlagsZero;
  image.header.reserved = kZbinHeaderReservedZero;

  // 确定性布局：目录后的每段按自身 alignment 对齐，间隙留待 encode 填零。
  if (sections.size() > (kMaxU64 - kZbinDirectoryOffset) / kZbinDirectoryEntryBytes) {
    emitFail(ZbinEmitErrorCode::InvalidArgument, "目录大小回绕");
  }
  uint64_t cursor = kZbinDirectoryOffset + static_cast<uint64_t>(sections.size()) * kZbinDirectoryEntryBytes;
  for (ZbinSection& section : sections) {
    cursor = alignUpChecked(cursor, section.alignment, ZbinEmitErrorCode::InvalidAlignment, "布局");
    section.offset = cursor;
    const uint64_t fileSize = static_cast<uint64_t>(section.data.size());
    cursor = checkedAdd(cursor, fileSize, ZbinEmitErrorCode::InvalidArgument, "布局");
  }
  image.header.fileBytes = cursor;
  image.sections = std::move(sections);
  return image;
}

std::vector<uint8_t> emitZbinProgram(const ZbinProgramSpec& spec) {
  const ZbinImage image = buildZbinProgramImage(spec);
  const std::vector<uint8_t> bytes = encodeZbin(image);
  const ZbinImage checked = parseZbinBytes(bytes, "ZbinEmitter");
  if (checked.header.kind != static_cast<uint16_t>(spec.kind)) {
    emitFail(ZbinEmitErrorCode::InvalidKind, "回读 kind 与请求不一致");
  }
  return bytes;
}

void writeZbinProgram(const std::string& path, const ZbinProgramSpec& spec) {
  writeBytesFile(path, emitZbinProgram(spec));
}

std::vector<uint8_t> emitZbinExecutable(const ZbinModuleSpec& module, uint64_t entryOffset,
                                        uint64_t stackBytes) {
  ZbinProgramSpec spec;
  spec.kind = ZbinKind::Executable;
  spec.module = module;
  spec.entryOffset = entryOffset;
  spec.stackBytes = stackBytes;
  return emitZbinProgram(spec);
}

std::vector<uint8_t> emitZbinShared(const ZbinModuleSpec& module) {
  ZbinProgramSpec spec;
  spec.kind = ZbinKind::Shared;
  spec.module = module;
  return emitZbinProgram(spec);
}

std::vector<uint8_t> emitZbinDriver(const ZbinModuleSpec& module, uint64_t entryOffset,
                                    uint64_t stackBytes) {
  ZbinProgramSpec spec;
  spec.kind = ZbinKind::Driver;
  spec.module = module;
  spec.entryOffset = entryOffset;
  spec.stackBytes = stackBytes;
  return emitZbinProgram(spec);
}

ZbinImage buildZbinObjectImage(const ZbinModuleSpec& spec) {
  ZbinProgramSpec program;
  program.kind = ZbinKind::Object;
  program.module = spec;
  return buildZbinProgramImage(program);
}

std::vector<uint8_t> emitZbinObject(const ZbinModuleSpec& spec) {
  ZbinProgramSpec program;
  program.kind = ZbinKind::Object;
  program.module = spec;
  return emitZbinProgram(program);
}

void writeZbinObject(const std::string& path, const ZbinModuleSpec& spec) {
  writeBytesFile(path, emitZbinObject(spec));
}

std::vector<uint8_t> emitZbinImage(const ZbinImage& image) {
  // encodeZbin 严格校验权限、对齐、边界及布局，并在返回前执行 parseZbinBytes。
  return encodeZbin(image);
}

std::vector<ZbinArchiveMember> sortZbinArchiveMembers(std::vector<ZbinArchiveMember> members,
                                                      ZbinArchiveOrder order) {
  if (order == ZbinArchiveOrder::InputOrder) return members;
  if (order != ZbinArchiveOrder::NameAscending) {
    emitFail(ZbinEmitErrorCode::InvalidArgument, "未知归档顺序枚举");
  }
  std::sort(members.begin(), members.end(), [](const ZbinArchiveMember& left, const ZbinArchiveMember& right) {
    return archiveNameLess(left.name, right.name);
  });
  return members;
}

std::vector<uint8_t> emitZbinArchive(const ZbinArchiveSpec& spec) {
  if (spec.members.empty()) {
    emitFail(ZbinEmitErrorCode::ArchiveInvalid, "MEMBERS 至少一项");
  }
  if (spec.order != ZbinArchiveOrder::InputOrder && spec.order != ZbinArchiveOrder::NameAscending) {
    emitFail(ZbinEmitErrorCode::InvalidArgument, "未知归档顺序枚举");
  }
  std::set<std::string> names;
  for (const ZbinArchiveMember& member : spec.members) {
    validateUtf8Name(member.name, "MEMBERS 成员名", ZbinEmitErrorCode::ArchiveMemberInvalid, "archive");
    if (member.name.find('/') != std::string::npos) {
      emitFail(ZbinEmitErrorCode::ArchiveMemberInvalid, "MEMBERS 成员名含斜线: " + member.name);
    }
    if (!names.insert(member.name).second) {
      emitFail(ZbinEmitErrorCode::ArchiveMemberInvalid, "MEMBERS 成员名重复: " + member.name);
    }
    if (member.object.size() < kZbinHeaderBytes) {
      emitFail(ZbinEmitErrorCode::ArchiveMemberInvalid,
               "MEMBERS 对象不是完整 ZBIN kind=4: " + member.name);
    }
    ZbinImage parsed;
    try {
      parsed = parseZbinBytes(member.object, "archive/" + member.name);
    } catch (const Error& error) {
      emitFail(ZbinEmitErrorCode::ArchiveMemberInvalid,
               std::string("MEMBERS 对象无效: ") + error.what(), {});
    }
    if (parsed.header.kind == static_cast<uint16_t>(ZbinKind::Archive)) {
      emitFail(ZbinEmitErrorCode::NestedArchive,
               "MEMBERS 对象必须为 kind=4，禁止归档嵌套: " + member.name);
    }
    if (parsed.header.kind != static_cast<uint16_t>(ZbinKind::Object)) {
      emitFail(ZbinEmitErrorCode::ArchiveMemberInvalid,
               "MEMBERS 对象必须为 kind=4，实际 kind=" + std::to_string(parsed.header.kind) + ": " +
                   member.name);
    }
  }
  std::vector<ZbinArchiveMember> ordered = sortZbinArchiveMembers(spec.members, spec.order);
  const std::vector<uint8_t> membersData = encodeZbinArchiveMembers(ordered);
  ZbinImage image;
  image.header.formatVersion = kZbinFormatVersion;
  image.header.kind = static_cast<uint16_t>(ZbinKind::Archive);
  image.header.directory = kZbinDirectoryOffset;
  image.header.entry = 0;
  image.header.stackBytes = 0;
  image.header.flags = kZbinHeaderFlagsZero;
  image.header.reserved = kZbinHeaderReservedZero;
  image.sections.push_back(
      makeZbinSection(static_cast<uint64_t>(ZbinSectionType::Members), membersData, 0, 1));
  image.header.count = 1;
  const uint64_t sectionOffset =
      kZbinDirectoryOffset + kZbinDirectoryEntryBytes;
  image.sections[0].offset = sectionOffset;
  image.header.fileBytes = sectionOffset + static_cast<uint64_t>(membersData.size());
  const std::vector<uint8_t> bytes = encodeZbin(image);
  const ZbinImage checked = parseZbinBytes(bytes, "ZbinEmitterArchive");
  if (checked.header.kind != static_cast<uint16_t>(ZbinKind::Archive)) {
    emitFail(ZbinEmitErrorCode::InvalidKind, "归档回读 kind 不一致");
  }
  return bytes;
}

void writeZbinArchive(const std::string& path, const ZbinArchiveSpec& spec) {
  writeBytesFile(path, emitZbinArchive(spec));
}

/* ---- 链接桥 ---- */

namespace {

struct ObjectInfo {
  std::string label;
  ZbinImage image;
  int sectionIndex[3] = {-1, -1, -1};
  uint64_t placement[3] = {0, 0, 0};

  int indexOf(ZbinSectionType type) const {
    if (type == ZbinSectionType::Code) return sectionIndex[0];
    if (type == ZbinSectionType::Ro) return sectionIndex[1];
    if (type == ZbinSectionType::Data) return sectionIndex[2];
    return -1;
  }
};

int logicalTypeIndex(uint64_t sectionType) {
  if (sectionType == static_cast<uint64_t>(ZbinSectionType::Code)) return 0;
  if (sectionType == static_cast<uint64_t>(ZbinSectionType::Ro)) return 1;
  if (sectionType == static_cast<uint64_t>(ZbinSectionType::Data)) return 2;
  return -1;
}

ZbinSectionType logicalTypeOf(int index) {
  if (index == 0) return ZbinSectionType::Code;
  if (index == 1) return ZbinSectionType::Ro;
  return ZbinSectionType::Data;
}

ObjectInfo makeObjectInfo(const ZbinImage& image, const std::string& label) {
  if (image.header.kind != static_cast<uint16_t>(ZbinKind::Object)) {
    emitFail(ZbinEmitErrorCode::InvalidKind,
             "链接输入必须是 ZBIN kind=4 对象: " + label + " kind=" + std::to_string(image.header.kind));
  }
  ObjectInfo info;
  info.label = label;
  info.image = image;
  info.sectionIndex[0] = -1;
  info.sectionIndex[1] = -1;
  info.sectionIndex[2] = -1;
  for (std::size_t index = 0; index < info.image.sections.size(); index += 1) {
    const int logical = logicalTypeIndex(info.image.sections[index].type);
    if (logical >= 0) info.sectionIndex[logical] = static_cast<int>(index);
  }
  if (info.sectionIndex[0] < 0) {
    emitFail(ZbinEmitErrorCode::SectionInvalid, "对象缺少 CODE 段: " + label);
  }
  return info;
}

ZbinImage parseObjectBytes(const std::vector<uint8_t>& bytes, const std::string& label) {
  ZbinImage image;
  try {
    image = parseZbinBytes(bytes, label);
  } catch (const Error& error) {
    emitFail(ZbinEmitErrorCode::LinkError, std::string("对象解析失败: ") + error.what());
  }
  return image;
}

std::vector<std::string> exportNamesOf(const ZbinImage& image) {
  std::vector<std::string> names;
  for (const ZbinSymbol& symbol : image.symbols) {
    if (symbol.binding == static_cast<uint64_t>(ZbinSymbolBinding::Export)) names.push_back(symbol.name);
  }
  return names;
}

}  // namespace

ZbinLinkPlan planZbinLink(const ZbinLinkInput& input, const ZbinLinkOptions& options) {
  if (options.kind != ZbinKind::Executable && options.kind != ZbinKind::Shared &&
      options.kind != ZbinKind::Driver) {
    emitFail(ZbinEmitErrorCode::InvalidKind, "链接目标 kind 必须为 executable/shared/driver");
  }
  if (input.objects.empty()) {
    emitFail(ZbinEmitErrorCode::LinkError, "链接至少需要一个根对象");
  }

  std::vector<ObjectInfo> objects;
  objects.reserve(input.objects.size());
  for (std::size_t index = 0; index < input.objects.size(); index += 1) {
    const std::string label = "object#" + std::to_string(index);
    const ZbinImage image = parseObjectBytes(input.objects[index], label);
    objects.push_back(makeObjectInfo(image, label));
  }

  struct ArchiveInfo {
    std::string label;
    std::vector<std::string> memberNames;
    std::vector<ZbinImage> memberImages;
    std::vector<bool> selected;
  };
  std::vector<ArchiveInfo> archives;
  archives.reserve(input.archives.size());
  for (std::size_t archiveIndex = 0; archiveIndex < input.archives.size(); archiveIndex += 1) {
    const std::string label = "archive#" + std::to_string(archiveIndex);
    ZbinImage archiveImage;
    try {
      archiveImage = parseZbinBytes(input.archives[archiveIndex], label);
    } catch (const Error& error) {
      emitFail(ZbinEmitErrorCode::LinkError, std::string("归档解析失败: ") + error.what());
    }
    if (archiveImage.header.kind != static_cast<uint16_t>(ZbinKind::Archive)) {
      emitFail(ZbinEmitErrorCode::InvalidKind,
               "归档输入必须为 ZBIN kind=5: " + label + " kind=" +
                   std::to_string(archiveImage.header.kind));
    }
    ArchiveInfo info;
    info.label = label;
    for (const ZbinArchiveMember& member : archiveImage.members) {
      const std::string memberLabel = label + "/" + member.name;
      ZbinImage memberImage;
      try {
        memberImage = parseZbinBytes(member.object, memberLabel);
      } catch (const Error& error) {
        emitFail(ZbinEmitErrorCode::LinkError, std::string("归档成员解析失败: ") + error.what());
      }
      if (memberImage.header.kind != static_cast<uint16_t>(ZbinKind::Object)) {
        emitFail(ZbinEmitErrorCode::InvalidKind, "归档成员必须为 kind=4: " + memberLabel);
      }
      info.memberNames.push_back(member.name);
      info.memberImages.push_back(std::move(memberImage));
      info.selected.push_back(false);
    }
    archives.push_back(std::move(info));
  }

  auto computeSets = [&]() {
    std::set<std::string> defined;
    for (const ObjectInfo& object : objects) {
      for (const ZbinSymbol& symbol : object.image.symbols) {
        if (symbol.binding == static_cast<uint64_t>(ZbinSymbolBinding::Export)) {
          defined.insert(symbol.name);
        }
      }
    }
    std::set<std::string> unresolved;
    for (const ObjectInfo& object : objects) {
      for (const ZbinSymbol& symbol : object.image.symbols) {
        if (symbol.binding == static_cast<uint64_t>(ZbinSymbolBinding::Import) && symbol.module == 0 &&
            defined.find(symbol.name) == defined.end()) {
          unresolved.insert(symbol.name);
        }
      }
    }
    return std::make_pair(defined, unresolved);
  };

  std::vector<std::string> selectedArchiveMembers;
  bool changed = true;
  while (changed) {
    changed = false;
    for (ArchiveInfo& archive : archives) {
      for (std::size_t memberIndex = 0; memberIndex < archive.memberImages.size(); memberIndex += 1) {
        if (archive.selected[memberIndex]) continue;
        const auto [defined, unresolved] = computeSets();
        (void)defined;
        bool helps = false;
        for (const std::string& name : exportNamesOf(archive.memberImages[memberIndex])) {
          if (unresolved.find(name) != unresolved.end()) {
            helps = true;
            break;
          }
        }
        if (!helps) continue;
        archive.selected[memberIndex] = true;
        const std::string memberLabel = archive.label + "/" + archive.memberNames[memberIndex];
        selectedArchiveMembers.push_back(memberLabel);
        objects.push_back(makeObjectInfo(archive.memberImages[memberIndex], memberLabel));
        changed = true;
      }
    }
  }

  // 同类段按输入顺序、各自对齐合并；DATA 保留各对象 memorySize 零填扩展。
  std::vector<uint8_t> mergedBytes[3];
  uint64_t memoryCursor[3] = {0, 0, 0};
  uint64_t maxAlignment[3] = {kZbinCodeAlignment, 1, 1};
  for (ObjectInfo& object : objects) {
    for (int typeIndex = 0; typeIndex < 3; typeIndex += 1) {
      const int sectionIndex = object.sectionIndex[typeIndex];
      if (sectionIndex < 0) continue;
      const ZbinSection& section = object.image.sections[static_cast<std::size_t>(sectionIndex)];
      if (section.data.size() != section.fileSize) {
        emitFail(ZbinEmitErrorCode::LinkError, "对象段 data/fileSize 不一致: " + object.label);
      }
      const uint64_t placement = alignUpChecked(memoryCursor[typeIndex], section.alignment,
                                                ZbinEmitErrorCode::InvalidAlignment,
                                                "链接合并 " + object.label);
      const uint64_t fileSize = section.fileSize;
      if (placement > std::numeric_limits<std::size_t>::max() ||
          fileSize > std::numeric_limits<std::size_t>::max() - placement) {
        emitFail(ZbinEmitErrorCode::LinkError, "合并段超出宿主可表示范围: " + object.label);
      }
      const std::size_t end = static_cast<std::size_t>(placement + fileSize);
      if (mergedBytes[typeIndex].size() < end) mergedBytes[typeIndex].resize(end, 0);
      std::copy(section.data.begin(), section.data.end(),
                mergedBytes[typeIndex].begin() + static_cast<std::ptrdiff_t>(placement));
      memoryCursor[typeIndex] =
          checkedAdd(placement, section.memorySize, ZbinEmitErrorCode::LinkError, "合并段末端");
      object.placement[typeIndex] = placement;
      if (section.alignment > maxAlignment[typeIndex]) maxAlignment[typeIndex] = section.alignment;
    }
  }

  std::vector<ZbinLinkObjectSpan> objectSpans;
  objectSpans.reserve(objects.size());
  for (const ObjectInfo& object : objects) {
    ZbinLinkObjectSpan span;
    span.label = object.label;
    span.codeOffset = object.placement[0];
    const int codeIndex = object.sectionIndex[0];
    if (codeIndex >= 0) {
      const ZbinSection& codeSection = object.image.sections[static_cast<std::size_t>(codeIndex)];
      span.codeBytes = codeSection.fileSize;
      span.instructionCount = static_cast<std::size_t>(codeSection.fileSize / kZcp3InstructionBytes);
    }
    objectSpans.push_back(std::move(span));
  }

  // 符号合并：先处理全部定义（局部+导出），再解析强导入与去重动态导入。
  std::vector<ZbinSymbolSpec> symbols;
  std::map<std::string, uint64_t> exportMap;
  std::vector<std::vector<uint64_t>> symbolMaps(objects.size());
  for (std::size_t objectIndex = 0; objectIndex < objects.size(); objectIndex += 1) {
    ObjectInfo& object = objects[objectIndex];
    symbolMaps[objectIndex].assign(object.image.symbols.size(), 0);
    for (std::size_t symbolIndex = 0; symbolIndex < object.image.symbols.size(); symbolIndex += 1) {
      const ZbinSymbol& symbol = object.image.symbols[symbolIndex];
      const uint64_t binding = symbol.binding;
      if (binding == static_cast<uint64_t>(ZbinSymbolBinding::Import)) continue;
      if (symbol.section >= object.image.sections.size()) {
        emitFail(ZbinEmitErrorCode::LinkError, "对象符号 section 越界: " + symbol.name);
      }
      const int logical = logicalTypeIndex(object.image.sections[static_cast<std::size_t>(symbol.section)].type);
      if (logical < 0 || object.sectionIndex[logical] < 0) {
        emitFail(ZbinEmitErrorCode::LinkError, "对象符号目标段非法: " + symbol.name);
      }
      const uint64_t offset =
          checkedAdd(object.placement[logical], symbol.offset, ZbinEmitErrorCode::LinkError,
                     "符号偏移合并");
      ZbinSymbolSpec out;
      out.name = symbol.name;
      out.binding = symbol.binding == static_cast<uint64_t>(ZbinSymbolBinding::Export)
                        ? ZbinSymbolBinding::Export
                        : ZbinSymbolBinding::Local;
      out.section = logicalTypeOf(logical);
      out.offset = offset;
      out.size = symbol.size;
      const uint64_t outIndex = static_cast<uint64_t>(symbols.size());
      if (out.binding == ZbinSymbolBinding::Export) {
        if (!exportMap.emplace(out.name, outIndex).second) {
          emitFail(ZbinEmitErrorCode::LinkError, "重复强定义: " + out.name);
        }
      }
      symbols.push_back(std::move(out));
      symbolMaps[objectIndex][symbolIndex] = outIndex;
    }
  }
  std::map<std::pair<std::string, std::string>, uint64_t> importMap;
  for (std::size_t objectIndex = 0; objectIndex < objects.size(); objectIndex += 1) {
    ObjectInfo& object = objects[objectIndex];
    for (std::size_t symbolIndex = 0; symbolIndex < object.image.symbols.size(); symbolIndex += 1) {
      const ZbinSymbol& symbol = object.image.symbols[symbolIndex];
      if (symbol.binding != static_cast<uint64_t>(ZbinSymbolBinding::Import)) continue;
      if (symbol.module == 0) {
        const auto found = exportMap.find(symbol.name);
        if (found == exportMap.end()) {
          emitFail(ZbinEmitErrorCode::UnresolvedStrongSymbol, "未解析强符号: " + symbol.name);
        }
        symbolMaps[objectIndex][symbolIndex] = found->second;
      } else {
        const std::pair<std::string, std::string> key{symbol.name, symbol.moduleName};
        const auto found = importMap.find(key);
        if (found != importMap.end()) {
          symbolMaps[objectIndex][symbolIndex] = found->second;
        } else {
          ZbinSymbolSpec out;
          out.name = symbol.name;
          out.binding = ZbinSymbolBinding::Import;
          out.module = symbol.moduleName;
          const uint64_t outIndex = static_cast<uint64_t>(symbols.size());
          symbols.push_back(std::move(out));
          importMap.emplace(key, outIndex);
          symbolMaps[objectIndex][symbolIndex] = outIndex;
        }
      }
    }
  }

  // 重定位平移、重映射符号索引并按段号+偏移排序。
  std::vector<ZbinRelocationSpec> relocations;
  for (std::size_t objectIndex = 0; objectIndex < objects.size(); objectIndex += 1) {
    const ObjectInfo& object = objects[objectIndex];
    for (const ZbinRelocation& relocation : object.image.relocations) {
      if (relocation.section >= object.image.sections.size()) {
        emitFail(ZbinEmitErrorCode::LinkError, "对象重定位 section 越界: " + object.label);
      }
      const int logical =
          logicalTypeIndex(object.image.sections[static_cast<std::size_t>(relocation.section)].type);
      if (logical < 0 || object.sectionIndex[logical] < 0) {
        emitFail(ZbinEmitErrorCode::LinkError, "对象重定位目标段非法: " + object.label);
      }
      if (relocation.symbol >= symbolMaps[objectIndex].size()) {
        emitFail(ZbinEmitErrorCode::LinkError, "对象重定位 symbol 越界: " + object.label);
      }
      ZbinRelocationSpec out;
      out.section = logicalTypeOf(logical);
      out.offset = checkedAdd(object.placement[logical], relocation.offset,
                              ZbinEmitErrorCode::LinkError, "重定位偏移合并");
      out.symbol = symbolMaps[objectIndex][relocation.symbol];
      out.kind = static_cast<ZbinRelocationKind>(relocation.kind);
      out.addend = relocation.addend;
      relocations.push_back(out);
    }
  }
  std::sort(relocations.begin(), relocations.end(),
            [](const ZbinRelocationSpec& left, const ZbinRelocationSpec& right) {
              if (left.section != right.section) {
                return static_cast<uint64_t>(left.section) < static_cast<uint64_t>(right.section);
              }
              return left.offset < right.offset;
            });
  for (std::size_t index = 1; index < relocations.size(); index += 1) {
    if (relocations[index].section == relocations[index - 1].section) {
      const uint64_t previous = relocations[index - 1].offset;
      if (previous > kMaxU64 - kZbinPatchBytes ||
          relocations[index].offset < previous + kZbinPatchBytes) {
        emitFail(ZbinEmitErrorCode::RelocationOrder, "合并后重定位补丁重叠");
      }
    }
  }

  uint64_t entryOffset = 0;
  if (options.kind == ZbinKind::Shared) {
    if (!options.entrySymbol.empty() || options.entryOffset != 0) {
      emitFail(ZbinEmitErrorCode::EntryInvalid, "共享库 entry 必须为 0");
    }
    if (options.stackBytes != 0) {
      emitFail(ZbinEmitErrorCode::StackInvalid, "共享库 stackBytes 必须为 0");
    }
    if (exportMap.empty()) {
      emitFail(ZbinEmitErrorCode::LinkError, "共享库必须有至少一个导出符号");
    }
  } else {
    if (!options.entrySymbol.empty()) {
      if (options.entryOffset != 0) {
        emitFail(ZbinEmitErrorCode::EntryInvalid, "entrySymbol 与 entryOffset 不可同时指定");
      }
      const auto found = exportMap.find(options.entrySymbol);
      if (found == exportMap.end()) {
        emitFail(ZbinEmitErrorCode::EntryInvalid, "入口符号未导出或不存在: " + options.entrySymbol);
      }
      const ZbinSymbolSpec& symbol = symbols[static_cast<std::size_t>(found->second)];
      if (symbol.section != ZbinSectionType::Code) {
        emitFail(ZbinEmitErrorCode::EntryInvalid, "入口符号不在 CODE 段: " + options.entrySymbol);
      }
      entryOffset = symbol.offset;
    } else {
      entryOffset = options.entryOffset;
    }
    const uint64_t codeSize = static_cast<uint64_t>(mergedBytes[0].size());
    if (entryOffset % kZbinCodeAlignment != 0) {
      emitFail(ZbinEmitErrorCode::EntryInvalid, "入口必须 16 B 对齐: " + std::to_string(entryOffset));
    }
    if (entryOffset >= codeSize || codeSize - entryOffset < kZbinCodeAlignment) {
      emitFail(ZbinEmitErrorCode::EntryInvalid,
               "入口超出合并 CODE 范围: " + std::to_string(entryOffset) + " / " +
                   std::to_string(codeSize));
    }
    if (options.stackBytes == 0 || options.stackBytes % kZbinStackAlignment != 0) {
      emitFail(ZbinEmitErrorCode::StackInvalid,
               "可执行/驱动 stackBytes 必须为正 16 B 倍数: " + std::to_string(options.stackBytes));
    }
  }

  if (mergedBytes[0].empty()) {
    emitFail(ZbinEmitErrorCode::EmptyCode, "合并后 CODE 为空");
  }
  ZbinLinkPlan plan;
  plan.kind = options.kind;
  plan.code = decodeZcp3Code(mergedBytes[0]);
  plan.ro = mergedBytes[1];
  plan.data = mergedBytes[2];
  plan.dataMemorySize = mergedBytes[2].empty() ? 0 : memoryCursor[2];
  plan.codeAlignment = maxAlignment[0];
  plan.roAlignment = maxAlignment[1];
  plan.dataAlignment = maxAlignment[2];
  plan.entryOffset = entryOffset;
  plan.stackBytes = options.kind == ZbinKind::Shared ? 0 : options.stackBytes;
  plan.symbols = std::move(symbols);
  plan.relocations = std::move(relocations);
  plan.selectedArchiveMembers = std::move(selectedArchiveMembers);
  plan.objectSpans = std::move(objectSpans);
  return plan;
}

std::vector<uint8_t> emitZbinLink(const ZbinLinkInput& input, const ZbinLinkOptions& options) {
  const ZbinLinkPlan plan = planZbinLink(input, options);
  ZbinProgramSpec spec;
  spec.kind = plan.kind;
  spec.module.code = plan.code;
  spec.module.ro = plan.ro;
  spec.module.data = plan.data;
  spec.module.dataMemorySize = plan.dataMemorySize;
  spec.module.codeAlignment = plan.codeAlignment;
  spec.module.roAlignment = plan.roAlignment;
  spec.module.dataAlignment = plan.dataAlignment;
  spec.module.symbols = plan.symbols;
  spec.module.relocations = plan.relocations;
  spec.entryOffset = plan.entryOffset;
  spec.stackBytes = plan.stackBytes;
  return emitZbinProgram(spec);
}

/* ---- 重定位应用 ---- */

namespace {

void validateRelocationTarget(const ZbinImage& image, const ZbinRelocation& relocation) {
  if (relocation.section >= image.sections.size()) {
    emitFail(ZbinEmitErrorCode::InvalidRelocation, "REL section 索引越界");
  }
  const ZbinSection& target = image.sections[static_cast<std::size_t>(relocation.section)];
  if (target.type != static_cast<uint64_t>(ZbinSectionType::Code) &&
      target.type != static_cast<uint64_t>(ZbinSectionType::Ro) &&
      target.type != static_cast<uint64_t>(ZbinSectionType::Data)) {
    emitFail(ZbinEmitErrorCode::InvalidRelocation, "REL 目标 section 必须为 CODE/RO/DATA");
  }
  if (relocation.kind != static_cast<uint64_t>(ZbinRelocationKind::Address) &&
      relocation.kind != static_cast<uint64_t>(ZbinRelocationKind::Relative)) {
    emitFail(ZbinEmitErrorCode::InvalidRelocation,
             "REL kind 未知: " + std::to_string(relocation.kind));
  }
  if (relocation.offset % kZbinPatchBytes != 0) {
    emitFail(ZbinEmitErrorCode::InvalidRelocation, "REL 补丁偏移未 8 B 对齐");
  }
  if (relocation.offset > target.data.size() ||
      kZbinPatchBytes > target.data.size() - relocation.offset) {
    emitFail(ZbinEmitErrorCode::InvalidRelocation, "REL 补丁超出文件字节范围");
  }
}

}  // namespace

ZbinAppliedRelocation applyZbinRelocationPatch(ZbinImage& image, const ZbinRelocation& relocation,
                                               uint64_t sectionAddress, uint64_t symbolAddress) {
  validateRelocationTarget(image, relocation);
  const uint64_t patchAddress =
      checkedAdd(sectionAddress, relocation.offset, ZbinEmitErrorCode::InvalidRelocation, "补丁地址");
  const uint64_t patchEndAddress =
      checkedAdd(patchAddress, kZbinPatchBytes, ZbinEmitErrorCode::InvalidRelocation, "补丁末端");
  uint64_t value = 0;
  try {
    value = zbinApplyRelocation(relocation.kind, symbolAddress, relocation.addend, patchEndAddress);
  } catch (const Error& error) {
    emitFail(ZbinEmitErrorCode::InvalidRelocation, error.what());
  }
  ZbinSection& target = image.sections[static_cast<std::size_t>(relocation.section)];
  writeLe64(target.data, relocation.offset, value);
  ZbinAppliedRelocation applied;
  applied.section = relocation.section;
  applied.offset = relocation.offset;
  applied.symbolAddress = symbolAddress;
  applied.patchEndAddress = patchEndAddress;
  applied.value = value;
  return applied;
}

std::vector<ZbinAppliedRelocation> applyZbinRelocations(
    ZbinImage& image, const std::vector<uint64_t>& sectionBases,
    const std::vector<uint64_t>& externalSymbolAddresses) {
  if (sectionBases.size() != image.sections.size()) {
    emitFail(ZbinEmitErrorCode::InvalidArgument,
             "sectionBases 数量必须等于段数: " + std::to_string(sectionBases.size()) + " vs " +
                 std::to_string(image.sections.size()));
  }
  if (!externalSymbolAddresses.empty() && externalSymbolAddresses.size() != image.symbols.size()) {
    emitFail(ZbinEmitErrorCode::InvalidArgument,
             "externalSymbolAddresses 必须为空或与符号数一致");
  }
  std::vector<ZbinAppliedRelocation> applied;
  applied.reserve(image.relocations.size());
  for (const ZbinRelocation& relocation : image.relocations) {
    if (relocation.symbol >= image.symbols.size()) {
      emitFail(ZbinEmitErrorCode::InvalidRelocation, "REL symbol 索引越界");
    }
    const ZbinSymbol& symbol = image.symbols[static_cast<std::size_t>(relocation.symbol)];
    uint64_t symbolAddress = 0;
    if (symbol.binding == static_cast<uint64_t>(ZbinSymbolBinding::Import)) {
      if (externalSymbolAddresses.empty() || relocation.symbol >= externalSymbolAddresses.size()) {
        emitFail(ZbinEmitErrorCode::InvalidRelocation,
                 "导入符号缺少外部地址: " + symbol.name);
      }
      symbolAddress = externalSymbolAddresses[static_cast<std::size_t>(relocation.symbol)];
    } else {
      if (symbol.section >= sectionBases.size()) {
        emitFail(ZbinEmitErrorCode::InvalidRelocation, "符号 section 索引越界: " + symbol.name);
      }
      symbolAddress = checkedAdd(sectionBases[static_cast<std::size_t>(symbol.section)], symbol.offset,
                                 ZbinEmitErrorCode::InvalidRelocation, "符号地址");
    }
    if (relocation.section >= sectionBases.size()) {
      emitFail(ZbinEmitErrorCode::InvalidRelocation, "REL section 索引越界");
    }
    applied.push_back(applyZbinRelocationPatch(
        image, relocation, sectionBases[static_cast<std::size_t>(relocation.section)], symbolAddress));
  }
  return applied;
}

/* ---- 调试/反汇编桥 ---- */

ZbinDebugMap buildZbinDebugMap(std::span<const uint8_t> codeBytes, std::span<const DebugSite> sites,
                               uint64_t basePc) {
  requireZcp3PcAligned(basePc, Zcp3Location{basePc, 0, 0});
  if (codeBytes.size() % kZcp3InstructionBytes != 0) {
    emitFail(ZbinEmitErrorCode::CodeSizeInvalid,
             "ZCP3 指令流长度不是 16 B 倍数: " + std::to_string(codeBytes.size()),
             ZbinErrorLocation{basePc, codeBytes.size() / kZcp3InstructionBytes, 0, "", ""});
  }
  const std::size_t count = codeBytes.size() / kZcp3InstructionBytes;
  if (!sites.empty() && sites.size() != count) {
    emitFail(ZbinEmitErrorCode::InvalidArgument,
             "调试 sites 数量必须为 0 或等于指令数: " + std::to_string(sites.size()) + " vs " +
                 std::to_string(count));
  }
  for (std::size_t index = 0; index < sites.size(); index += 1) {
    if (sites[index].line < 0) {
      emitFail(ZbinEmitErrorCode::InvalidArgument,
               "源行号不能为负: " + std::to_string(sites[index].line),
               ZbinErrorLocation{basePc + static_cast<uint64_t>(index) * kZcp3InstructionBytes, index,
                                 sites[index].line, sites[index].file, sites[index].function});
    }
  }
  ZbinDebugMap map;
  map.basePc = basePc;
  map.codeBytes = static_cast<uint64_t>(codeBytes.size());
  map.entries.reserve(count);
  for (std::size_t index = 0; index < count; index += 1) {
    const DebugSite* site = sites.empty() ? nullptr : &sites[index];
    const uint64_t pc = zcp3PcForInstruction(basePc, index);
    Zcp3Location loc;
    loc.pc = pc;
    loc.instruction = index;
    loc.line = site == nullptr || site->line <= 0 ? 0 : static_cast<std::size_t>(site->line);
    const Zcp3Instruction instruction =
        decodeZcp3(codeBytes.subspan(index * kZcp3InstructionBytes, kZcp3InstructionBytes), loc);
    ZbinDebugEntry entry;
    entry.instruction = index;
    entry.codeOffset = static_cast<uint64_t>(index) * kZcp3InstructionBytes;
    entry.pc = pc;
    entry.instructionText = disassembleZcp3(instruction, loc);
    entry.line = site == nullptr ? 0 : site->line;
    entry.file = site == nullptr ? std::string() : site->file;
    entry.function = site == nullptr ? std::string() : site->function;
    map.entries.push_back(std::move(entry));
  }
  return map;
}

ZbinDebugMap buildZbinDebugMap(const ZbinImage& image, std::span<const DebugSite> sites,
                               uint64_t basePc) {
  const int codeIndex = sectionIndexForType(image, ZbinSectionType::Code);
  if (codeIndex < 0) {
    emitFail(ZbinEmitErrorCode::SectionInvalid, "映像缺少 CODE 段，无法建立调试映射");
  }
  return buildZbinDebugMap(image.sections[static_cast<std::size_t>(codeIndex)].data, sites, basePc);
}

ZbinDebugMap buildZbinDebugMap(const ZbinProgramSpec& spec, uint64_t basePc) {
  const std::vector<uint8_t> codeBytes =
      encodeInstructionsChecked(spec.module.code, spec.module.codeSites, 0);
  return buildZbinDebugMap(codeBytes, spec.module.codeSites, basePc);
}

const ZbinDebugEntry* findZbinDebugEntryAtPc(const ZbinDebugMap& map, uint64_t pc) noexcept {
  if (!zcp3PcAligned(pc) || pc < map.basePc) return nullptr;
  const uint64_t offset = pc - map.basePc;
  if (offset % kZcp3InstructionBytes != 0) return nullptr;
  const uint64_t index = offset / kZcp3InstructionBytes;
  if (index >= map.entries.size()) return nullptr;
  return &map.entries[static_cast<std::size_t>(index)];
}

const ZbinDebugEntry& zbinDebugEntryAtPc(const ZbinDebugMap& map, uint64_t pc) {
  const ZbinDebugEntry* found = findZbinDebugEntryAtPc(map, pc);
  if (found == nullptr) {
    if (!zcp3PcAligned(pc)) {
      emitFail(ZbinEmitErrorCode::DebugLocation, "pc 未按 16 B 对齐",
               ZbinErrorLocation{pc, 0, 0, "", ""});
    }
    emitFail(ZbinEmitErrorCode::DebugLocation, "pc 超出调试映射范围",
             ZbinErrorLocation{pc, 0, 0, "", ""});
  }
  return *found;
}

int zbinDebugLineAtPc(const ZbinDebugMap& map, uint64_t pc) {
  return zbinDebugEntryAtPc(map, pc).line;
}

std::optional<uint64_t> zbinDebugPcForLine(const ZbinDebugMap& map, int line) {
  if (line < 1) {
    emitFail(ZbinEmitErrorCode::InvalidArgument, "源行号必须 >= 1: " + std::to_string(line));
  }
  for (const ZbinDebugEntry& entry : map.entries) {
    if (entry.line == line) return entry.pc;
  }
  return std::nullopt;
}

std::string formatZbinDebugText(const ZbinDebugMap& map) {
  std::ostringstream out;
  out << "basePc=0x" << std::hex << std::setw(16) << std::setfill('0') << map.basePc << std::dec
      << " codeBytes=" << map.codeBytes << " entries=" << map.entries.size() << "\n";
  for (const ZbinDebugEntry& entry : map.entries) {
    out << "#" << entry.instruction << " codeOffset=0x" << std::hex << std::setw(16)
        << std::setfill('0') << entry.codeOffset << " pc=0x" << std::setw(16) << entry.pc << std::dec
        << " line=" << entry.line;
    out << " file=" << (entry.file.empty() ? "-" : entry.file);
    out << " function=" << (entry.function.empty() ? "-" : entry.function);
    out << ": " << entry.instructionText << "\n";
  }
  return out.str();
}

std::string formatZbinDebugJson(const ZbinDebugMap& map) {
  std::ostringstream out;
  out << "{\n";
  out << "  \"basePc\": " << map.basePc << ",\n";
  out << "  \"codeBytes\": " << map.codeBytes << ",\n";
  if (map.entries.empty()) {
    out << "  \"entries\": []\n";
  } else {
    out << "  \"entries\": [\n";
    for (std::size_t index = 0; index < map.entries.size(); index += 1) {
      const ZbinDebugEntry& entry = map.entries[index];
      out << "    {\"instruction\": " << entry.instruction << ", \"codeOffset\": " << entry.codeOffset
          << ", \"pc\": " << entry.pc << ", \"line\": " << entry.line
          << ", \"file\": " << jsonQuote(entry.file) << ", \"function\": " << jsonQuote(entry.function)
          << ", \"text\": " << jsonQuote(entry.instructionText) << "}";
      if (index + 1 != map.entries.size()) out << ",";
      out << "\n";
    }
    out << "  ]\n";
  }
  out << "}\n";
  return out.str();
}

namespace {

std::string zbinCodeHashText(std::span<const uint8_t> codeBytes) {
  uint64_t hash = 14695981039346656037ull;
  for (const uint8_t byte : codeBytes) {
    hash ^= static_cast<uint64_t>(byte);
    hash *= 1099511628211ull;
  }
  std::ostringstream out;
  out << "fnv1a64:" << std::hex << std::setw(16) << std::setfill('0') << hash;
  return out.str();
}

void requireSidecarText(const std::string& text, const std::string& label) {
  if (text.find('\0') != std::string::npos) fail(label + ": NUL byte is not allowed");
  std::vector<uint32_t> scalars;
  if (!utf8Scalars(text, scalars)) fail(label + ": invalid UTF-8");
}

}  // namespace

std::string formatZbinDebugSidecar(const ZbinImage& image, const ZbinDebugMap& map) {
  const int codeIndex = sectionIndexForType(image, ZbinSectionType::Code);
  if (codeIndex < 0) fail("ZBIN debug sidecar: image has no CODE section");
  const std::vector<uint8_t>& code = image.sections[static_cast<std::size_t>(codeIndex)].data;
  if (map.codeBytes != static_cast<uint64_t>(code.size())) {
    fail("ZBIN debug sidecar: codeBytes mismatch with image CODE size");
  }
  const std::string hash = zbinCodeHashText(code);
  requireSidecarText(hash, "codeHash");
  std::ostringstream out;
  out << "obr-zbin-debug 1\n";
  out << "{\n";
  out << "  \"schema\": \"zeros.zbin.debug/1\",\n";
  out << "  \"format\": \"ZBIN\",\n";
  out << "  \"formatVersion\": " << image.header.formatVersion << ",\n";
  out << "  \"kind\": " << image.header.kind << ",\n";
  out << "  \"kindName\": " << jsonQuote(zbinKindName(image.header.kind)) << ",\n";
  out << "  \"basePc\": " << map.basePc << ",\n";
  out << "  \"codeBytes\": " << map.codeBytes << ",\n";
  out << "  \"codeHash\": " << jsonQuote(hash) << ",\n";
  out << "  \"instructionCount\": " << map.entries.size() << ",\n";
  if (map.entries.empty()) {
    out << "  \"entries\": []\n";
  } else {
    out << "  \"entries\": [\n";
    for (std::size_t index = 0; index < map.entries.size(); index += 1) {
      const ZbinDebugEntry& entry = map.entries[index];
      requireSidecarText(entry.file, "debug entry file");
      requireSidecarText(entry.function, "debug entry function");
      requireSidecarText(entry.instructionText, "debug entry text");
      out << "    {\"instruction\": " << entry.instruction
          << ", \"codeOffset\": " << entry.codeOffset
          << ", \"pc\": " << entry.pc
          << ", \"line\": " << entry.line
          << ", \"file\": " << jsonQuote(entry.file)
          << ", \"function\": " << jsonQuote(entry.function)
          << ", \"text\": " << jsonQuote(entry.instructionText) << "}";
      if (index + 1 != map.entries.size()) out << ",";
      out << "\n";
    }
    out << "  ]\n";
  }
  out << "}\n";
  return out.str();
}

void writeZbinDebugSidecar(const std::string& path, const ZbinImage& image, const ZbinDebugMap& map) {
  const std::string text = formatZbinDebugSidecar(image, map);
  std::ofstream output(obr::host::nativePath(path), std::ios::binary);
  if (!output) fail("cannot write " + path);
  output.write(text.data(), static_cast<std::streamsize>(text.size()));
  if (!output) fail("cannot write " + path);
}

}  // namespace obr
