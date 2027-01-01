#include "../support/Path.hpp"
#include "Zbin.hpp"

#include "../Diagnostic.hpp"
#include "../Utf8.hpp"

#include <algorithm>
#include <bit>
#include <fstream>
#include <limits>
#include <map>
#include <set>
#include <string>
#include <vector>

namespace obr {
namespace {

constexpr uint8_t kMagic[4] = {'Z', 'B', 'I', 'N'};

uint64_t alignUpChecked(uint64_t value, uint64_t alignment, const std::string& label) {
  if (alignment == 0 || (alignment & (alignment - 1)) != 0) {
    fail("ZBIN " + label + " alignment 必须为正二次幂");
  }
  const uint64_t mask = alignment - 1;
  if (value > std::numeric_limits<uint64_t>::max() - mask) {
    fail("ZBIN " + label + " 对齐回绕");
  }
  return (value + mask) & ~mask;
}

void append64(std::vector<uint8_t>& out, uint64_t value) {
  for (int shift = 0; shift < 64; shift += 8) {
    out.push_back(static_cast<uint8_t>(value >> shift));
  }
}

void patch16(std::vector<uint8_t>& out, std::size_t at, uint16_t value) {
  out[at] = static_cast<uint8_t>(value);
  out[at + 1] = static_cast<uint8_t>(value >> 8);
}

void patch64(std::vector<uint8_t>& out, std::size_t at, uint64_t value) {
  for (int shift = 0; shift < 64; shift += 8) {
    out[at + static_cast<std::size_t>(shift / 8)] = static_cast<uint8_t>(value >> shift);
  }
}

[[noreturn]] void zfail(const std::string& message, const std::string& label) {
  if (label.empty()) fail("ZBIN " + message);
  fail("ZBIN " + message + " (" + label + ")");
}

uint8_t at8(const std::vector<uint8_t>& data, std::size_t at, const std::string& label) {
  if (at >= data.size()) zfail("数据截断", label);
  return data[at];
}

uint16_t at16(const std::vector<uint8_t>& data, std::size_t at, const std::string& label) {
  return static_cast<uint16_t>(at8(data, at, label)) |
         static_cast<uint16_t>(static_cast<uint16_t>(at8(data, at + 1, label)) << 8);
}

uint64_t at64(const std::vector<uint8_t>& data, std::size_t at, const std::string& label) {
  uint64_t value = 0;
  for (int shift = 0; shift < 64; shift += 8) {
    value |= static_cast<uint64_t>(at8(data, at + static_cast<std::size_t>(shift / 8), label)) << shift;
  }
  return value;
}

bool isPowerOfTwo(uint64_t value) {
  return value != 0 && (value & (value - 1)) == 0;
}

bool isAsciiAlpha(char ch) {
  return (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z');
}

bool isAsciiDigit(char ch) {
  return ch >= '0' && ch <= '9';
}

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

void validateUtf8Name(const std::string& text, const char* what, const std::string& label) {
  if (text.empty()) zfail(std::string(what) + " 为空", label);
  for (const char ch : text) {
    if (static_cast<unsigned char>(ch) == 0) {
      zfail(std::string(what) + " 含 NUL", label);
    }
  }
  std::vector<uint32_t> scalars;
  if (!utf8Scalars(text, scalars)) {
    zfail(std::string(what) + " 不是严格 UTF-8", label);
  }
}

struct ParsedStrings {
  std::map<uint64_t, std::string> byOffset;
};

ParsedStrings parseStringTable(const std::vector<uint8_t>& data, const std::string& label) {
  ParsedStrings parsed;
  std::size_t pos = 0;
  while (pos < data.size()) {
    if (data.size() - pos < 8) zfail("STR 字符串长度字截断", label);
    const uint64_t length = at64(data, pos, label);
    pos += 8;
    if (length == 0) zfail("STR 字符串为空", label);
    if (length > static_cast<uint64_t>(data.size() - pos)) {
      zfail("STR 字符串越界/截断", label);
    }
    const std::size_t size = static_cast<std::size_t>(length);
    std::string name(reinterpret_cast<const char*>(data.data() + pos), size);
    if (name.find('\0') != std::string::npos) zfail("STR 名字含 NUL", label);
    std::vector<uint32_t> scalars;
    if (!utf8Scalars(name, scalars)) zfail("STR 名字不是严格 UTF-8", label);
    const uint64_t offset = static_cast<uint64_t>(pos - 8);
    if (!parsed.byOffset.emplace(offset, std::move(name)).second) {
      zfail("STR 字符串偏移重复", label);
    }
    pos += size;
  }
  if (parsed.byOffset.empty()) zfail("STR 字符串表为空", label);
  return parsed;
}

struct ParsedSymbols {
  std::vector<ZbinSymbol> symbols;
  bool hasExport = false;
};

ParsedSymbols parseSymbolTable(const std::vector<uint8_t>& data, const std::vector<ZbinSection>& sections,
                               const ParsedStrings& strings, bool allowStaticUnresolved,
                               const std::string& label) {
  if (data.size() % kZbinSymbolEntryBytes != 0) {
    zfail("SYM 表长度不是 48 B 倍数（截断）", label);
  }
  if (data.size() == 0) zfail("SYM 表为空", label);
  ParsedSymbols parsed;
  std::set<std::string> exportedNames;
  const std::size_t count = data.size() / static_cast<std::size_t>(kZbinSymbolEntryBytes);
  parsed.symbols.reserve(count);
  for (std::size_t index = 0; index < count; index += 1) {
    const std::size_t base = index * static_cast<std::size_t>(kZbinSymbolEntryBytes);
    ZbinSymbol symbol;
    symbol.nameOffset = at64(data, base, label);
    symbol.section = at64(data, base + 8, label);
    symbol.offset = at64(data, base + 16, label);
    symbol.size = at64(data, base + 24, label);
    symbol.binding = at64(data, base + 32, label);
    symbol.module = at64(data, base + 40, label);

    const auto nameIt = strings.byOffset.find(symbol.nameOffset);
    if (nameIt == strings.byOffset.end()) {
      zfail("SYM name 偏移未指向 STR 长度字", label);
    }
    symbol.name = nameIt->second;

    if (symbol.binding > static_cast<uint64_t>(ZbinSymbolBinding::Import)) {
      zfail("SYM binding 非法: " + std::to_string(symbol.binding), label);
    }
    if (symbol.binding == static_cast<uint64_t>(ZbinSymbolBinding::Import)) {
      if (symbol.section != 0 || symbol.offset != 0 || symbol.size != 0) {
        zfail("导入符号 section/offset/size 必须为 0: " + symbol.name, label);
      }
      if (symbol.module == 0) {
        if (!allowStaticUnresolved) {
          zfail("未解析强符号: " + symbol.name, label);
        }
      } else {
        const uint64_t moduleOffset = symbol.module - 1;
        const auto moduleIt = strings.byOffset.find(moduleOffset);
        if (moduleIt == strings.byOffset.end()) {
          zfail("导入符号 module 未指向 STR 长度字: " + symbol.name, label);
        }
        symbol.moduleName = moduleIt->second;
        if (!isModuleName(symbol.moduleName)) {
          zfail("导入模块名不是点分 ASCII 标识符: " + symbol.moduleName, label);
        }
      }
    } else {
      if (symbol.module != 0) {
        zfail("定义符号 module 必须为 0: " + symbol.name, label);
      }
      if (symbol.section >= sections.size()) {
        zfail("SYM section 索引越界: " + symbol.name, label);
      }
      const ZbinSection& target = sections[static_cast<std::size_t>(symbol.section)];
      if (target.type != static_cast<uint64_t>(ZbinSectionType::Code) &&
          target.type != static_cast<uint64_t>(ZbinSectionType::Ro) &&
          target.type != static_cast<uint64_t>(ZbinSectionType::Data)) {
        zfail("定义符号 section 必须为 CODE/RO/DATA: " + symbol.name, label);
      }
      if (symbol.size == 0) {
        zfail("定义符号 size 必须为正: " + symbol.name, label);
      }
      if (symbol.offset > target.memorySize || symbol.size > target.memorySize - symbol.offset) {
        zfail("定义符号范围越界: " + symbol.name, label);
      }
      if (target.type == static_cast<uint64_t>(ZbinSectionType::Code)) {
        if (symbol.offset % kZbinCodeAlignment != 0 || symbol.size % kZbinCodeAlignment != 0) {
          zfail("CODE 符号起点与长度必须为 16 B 倍数: " + symbol.name, label);
        }
      }
      if (symbol.binding == static_cast<uint64_t>(ZbinSymbolBinding::Export)) {
        if (!exportedNames.insert(symbol.name).second) {
          zfail("重复导出符号: " + symbol.name, label);
        }
        parsed.hasExport = true;
      }
    }
    parsed.symbols.push_back(std::move(symbol));
  }
  return parsed;
}

std::vector<ZbinRelocation> parseRelocationTable(const std::vector<uint8_t>& data,
                                                const std::vector<ZbinSection>& sections,
                                                const std::vector<ZbinSymbol>& symbols,
                                                const std::string& label) {
  if (data.size() % kZbinRelocationEntryBytes != 0) {
    zfail("REL 表长度不是 40 B 倍数（截断）", label);
  }
  if (data.size() == 0) zfail("REL 表为空", label);
  const std::size_t count = data.size() / static_cast<std::size_t>(kZbinRelocationEntryBytes);
  std::vector<ZbinRelocation> parsed;
  parsed.reserve(count);
  bool hasPrevious = false;
  uint64_t previousSection = 0;
  uint64_t previousOffset = 0;
  for (std::size_t index = 0; index < count; index += 1) {
    const std::size_t base = index * static_cast<std::size_t>(kZbinRelocationEntryBytes);
    ZbinRelocation relocation;
    relocation.section = at64(data, base, label);
    relocation.offset = at64(data, base + 8, label);
    relocation.symbol = at64(data, base + 16, label);
    relocation.kind = at64(data, base + 24, label);
    relocation.addend = std::bit_cast<int64_t>(at64(data, base + 32, label));

    if (relocation.section >= sections.size()) {
      zfail("REL section 索引越界", label);
    }
    const ZbinSection& target = sections[static_cast<std::size_t>(relocation.section)];
    if (target.type != static_cast<uint64_t>(ZbinSectionType::Code) &&
        target.type != static_cast<uint64_t>(ZbinSectionType::Ro) &&
        target.type != static_cast<uint64_t>(ZbinSectionType::Data)) {
      zfail("REL 目标 section 必须为 CODE/RO/DATA", label);
    }
    if (relocation.offset % kZbinPatchBytes != 0) {
      zfail("REL 补丁偏移未 8 B 对齐", label);
    }
    if (relocation.offset > target.memorySize ||
        kZbinPatchBytes > target.memorySize - relocation.offset) {
      zfail("REL 补丁越界", label);
    }
    if (relocation.symbol >= symbols.size()) {
      zfail("REL symbol 索引越界", label);
    }
    if (relocation.kind != static_cast<uint64_t>(ZbinRelocationKind::Address) &&
        relocation.kind != static_cast<uint64_t>(ZbinRelocationKind::Relative)) {
      zfail("REL kind 未知: " + std::to_string(relocation.kind), label);
    }
    if (hasPrevious) {
      if (relocation.section < previousSection ||
          (relocation.section == previousSection && relocation.offset <= previousOffset)) {
        zfail("REL 未按 section+offset 严格升序", label);
      }
      if (relocation.section == previousSection) {
        if (previousOffset > std::numeric_limits<uint64_t>::max() - kZbinPatchBytes ||
            relocation.offset < previousOffset + kZbinPatchBytes) {
          zfail("REL 补丁不可重叠", label);
        }
      }
    }
    parsed.push_back(relocation);
    hasPrevious = true;
    previousSection = relocation.section;
    previousOffset = relocation.offset;
  }
  return parsed;
}

void parseArchiveMembersData(const std::vector<uint8_t>& data, std::vector<ZbinArchiveMember>& out,
                             const std::string& label) {
  if (data.empty()) zfail("MEMBERS 段为空（至少一项）", label);
  std::set<std::string> names;
  std::size_t pos = 0;
  while (pos < data.size()) {
    if (data.size() - pos < 8) zfail("MEMBERS 成员名长度截断", label);
    const uint64_t nameLength = at64(data, pos, label);
    pos += 8;
    if (nameLength == 0) zfail("MEMBERS 成员名为空", label);
    if (nameLength > static_cast<uint64_t>(data.size() - pos)) {
      zfail("MEMBERS 成员名越界/截断", label);
    }
    std::string name(reinterpret_cast<const char*>(data.data() + pos), static_cast<std::size_t>(nameLength));
    pos += static_cast<std::size_t>(nameLength);
    if (name.find('\0') != std::string::npos) zfail("MEMBERS 成员名含 NUL", label);
    if (name.find('/') != std::string::npos) zfail("MEMBERS 成员名含斜线", label);
    std::vector<uint32_t> scalars;
    if (!utf8Scalars(name, scalars)) zfail("MEMBERS 成员名不是严格 UTF-8", label);
    if (!names.insert(name).second) zfail("MEMBERS 成员名重复: " + name, label);

    if (data.size() - pos < 8) zfail("MEMBERS 对象长度截断", label);
    const uint64_t objectLength = at64(data, pos, label);
    pos += 8;
    if (objectLength == 0) zfail("MEMBERS 对象为空", label);
    if (objectLength > static_cast<uint64_t>(data.size() - pos)) {
      zfail("MEMBERS 对象越界/截断", label);
    }
    const std::size_t objectSize = static_cast<std::size_t>(objectLength);
    std::vector<uint8_t> object(data.begin() + static_cast<std::ptrdiff_t>(pos),
                                data.begin() + static_cast<std::ptrdiff_t>(pos + objectSize));
    pos += objectSize;

    if (object.size() < kZbinHeaderBytes) {
      zfail("MEMBERS 对象不是完整 ZBIN kind=4: " + name, label);
    }
    if (at16(object, 6, label) != static_cast<uint16_t>(ZbinKind::Object)) {
      zfail("MEMBERS 对象必须为 kind=4，禁止归档嵌套: " + name, label);
    }
    (void)parseZbinBytes(object, label.empty() ? name : label + "/" + name);
    ZbinArchiveMember member;
    member.name = name;
    member.object = std::move(object);
    out.push_back(std::move(member));
  }
  if (out.empty()) zfail("MEMBERS 至少一项", label);
}

}  // namespace

std::string zbinKindName(uint16_t kind) {
  switch (kind) {
    case static_cast<uint16_t>(ZbinKind::Executable): return "executable";
    case static_cast<uint16_t>(ZbinKind::Shared): return "shared";
    case static_cast<uint16_t>(ZbinKind::Driver): return "driver";
    case static_cast<uint16_t>(ZbinKind::Object): return "object";
    case static_cast<uint16_t>(ZbinKind::Archive): return "archive";
    default: return "unknown";
  }
}

bool zbinIsKnownKind(uint16_t kind) {
  return kind >= static_cast<uint16_t>(ZbinKind::Executable) &&
         kind <= static_cast<uint16_t>(ZbinKind::Archive);
}

bool zbinIsKnownSectionType(uint64_t type) {
  return type >= static_cast<uint64_t>(ZbinSectionType::Code) &&
         type <= static_cast<uint64_t>(ZbinSectionType::Members);
}

uint64_t zbinSectionRights(uint64_t type) {
  switch (type) {
    case static_cast<uint64_t>(ZbinSectionType::Code): return kZbinRightsRead | kZbinRightsExecute;
    case static_cast<uint64_t>(ZbinSectionType::Ro): return kZbinRightsRead;
    case static_cast<uint64_t>(ZbinSectionType::Data): return kZbinRightsRead | kZbinRightsWrite;
    case static_cast<uint64_t>(ZbinSectionType::Str): return kZbinRightsRead;
    case static_cast<uint64_t>(ZbinSectionType::Sym): return kZbinRightsRead;
    case static_cast<uint64_t>(ZbinSectionType::Rel): return kZbinRightsRead;
    case static_cast<uint64_t>(ZbinSectionType::Members): return kZbinRightsRead;
    default: return 0;
  }
}

ZbinImage parseZbinBytes(const std::vector<uint8_t>& data, const std::string& label) {
  if (data.size() < kZbinHeaderBytes) zfail("头部截断（不足 64 B）", label);
  if (data[0] != kMagic[0] || data[1] != kMagic[1] || data[2] != kMagic[2] || data[3] != kMagic[3]) {
    zfail("魔数不是 ASCII ZBIN", label);
  }
  ZbinHeader header;
  header.formatVersion = at16(data, 4, label);
  header.kind = at16(data, 6, label);
  header.fileBytes = at64(data, 8, label);
  header.entry = at64(data, 16, label);
  header.directory = at64(data, 24, label);
  header.count = at64(data, 32, label);
  header.stackBytes = at64(data, 40, label);
  header.flags = at64(data, 48, label);
  header.reserved = at64(data, 56, label);

  if (header.formatVersion != kZbinFormatVersion) {
    zfail("不支持的 formatVersion " + std::to_string(header.formatVersion), label);
  }
  if (!zbinIsKnownKind(header.kind)) {
    zfail("未知 kind " + std::to_string(header.kind), label);
  }
  if (header.fileBytes != static_cast<uint64_t>(data.size())) {
    zfail("fileBytes 不等于实际长度", label);
  }
  if (header.directory != kZbinDirectoryOffset) zfail("directory 必须为 64", label);
  if (header.count == 0) zfail("count 必须为正", label);
  if (header.flags != kZbinHeaderFlagsZero) zfail("flags 必须为 0", label);
  if (header.reserved != kZbinHeaderReservedZero) zfail("reserved 必须为 0", label);
  if (header.count > (std::numeric_limits<uint64_t>::max() - kZbinDirectoryOffset) /
                         kZbinDirectoryEntryBytes) {
    zfail("目录计算回绕溢出", label);
  }
  const uint64_t directoryEnd = kZbinDirectoryOffset + header.count * kZbinDirectoryEntryBytes;
  if (directoryEnd > header.fileBytes) zfail("目录越界/截断", label);

  ZbinImage image;
  image.header = header;
  image.sections.reserve(static_cast<std::size_t>(header.count));
  uint64_t previousType = 0;
  uint64_t previousEnd = 0;
  bool hasPrevious = false;
  for (uint64_t index = 0; index < header.count; index += 1) {
    const std::size_t base = static_cast<std::size_t>(kZbinDirectoryOffset + index * kZbinDirectoryEntryBytes);
    ZbinSection section;
    section.type = at64(data, base, label);
    section.offset = at64(data, base + 8, label);
    section.fileSize = at64(data, base + 16, label);
    section.memorySize = at64(data, base + 24, label);
    section.alignment = at64(data, base + 32, label);
    section.rights = at64(data, base + 40, label);

    if (!zbinIsKnownSectionType(section.type)) {
      zfail("未知 section type " + std::to_string(section.type), label);
    }
    if (hasPrevious && section.type <= previousType) {
      zfail("section 未按 type 严格升序或重复", label);
    }
    if (!isPowerOfTwo(section.alignment)) {
      zfail("section alignment 必须为正二次幂", label);
    }
    if (section.fileSize == 0) zfail("section 必须非空", label);
    if (section.offset % section.alignment != 0) {
      zfail("section offset 不是 alignment 的倍数", label);
    }
    if (section.memorySize < section.fileSize) {
      zfail("section memorySize 小于 fileSize", label);
    }
    if (section.type != static_cast<uint64_t>(ZbinSectionType::Data) &&
        section.memorySize != section.fileSize) {
      zfail("非 DATA 段不允许零填扩展", label);
    }
    const uint64_t expectedRights = zbinSectionRights(section.type);
    if (section.rights != expectedRights || section.rights == 0 ||
        ((section.rights & kZbinRightsWrite) != 0 && (section.rights & kZbinRightsExecute) != 0)) {
      zfail("section rights 非法或同时可写可执行", label);
    }
    if (section.type == static_cast<uint64_t>(ZbinSectionType::Code)) {
      if (section.alignment < kZbinCodeAlignment) {
        zfail("CODE alignment 至少 16", label);
      }
      if (section.fileSize % kZbinCodeAlignment != 0) {
        zfail("CODE fileSize 必须为 16 B 倍数", label);
      }
    }
    if (hasPrevious) {
      if (section.offset < previousEnd) zfail("section 重叠或乱序", label);
    } else if (section.offset < directoryEnd) {
      zfail("首段 offset 小于目录尾", label);
    }
    if (section.offset > header.fileBytes) zfail("section offset 越界", label);
    if (section.fileSize > header.fileBytes - section.offset) {
      zfail("section fileSize 越界或回绕", label);
    }
    if (section.offset > std::numeric_limits<uint64_t>::max() - section.fileSize) {
      zfail("section 末端回绕", label);
    }
    const uint64_t gapStart = hasPrevious ? previousEnd : directoryEnd;
    for (uint64_t at = gapStart; at < section.offset; at += 1) {
      if (data[static_cast<std::size_t>(at)] != 0) zfail("section 间隙非零", label);
    }
    section.data.assign(data.begin() + static_cast<std::ptrdiff_t>(section.offset),
                        data.begin() + static_cast<std::ptrdiff_t>(section.offset + section.fileSize));
    previousType = section.type;
    previousEnd = section.offset + section.fileSize;
    hasPrevious = true;
    image.sections.push_back(std::move(section));
  }
  if (!hasPrevious || previousEnd != header.fileBytes) {
    zfail("末段未恰为 fileBytes（截断或尾部多字节）", label);
  }

  int codeIndex = -1;
  int strIndex = -1;
  int symIndex = -1;
  int relIndex = -1;
  int membersIndex = -1;
  for (std::size_t index = 0; index < image.sections.size(); index += 1) {
    const uint64_t type = image.sections[index].type;
    if (type == static_cast<uint64_t>(ZbinSectionType::Code)) codeIndex = static_cast<int>(index);
    else if (type == static_cast<uint64_t>(ZbinSectionType::Str)) strIndex = static_cast<int>(index);
    else if (type == static_cast<uint64_t>(ZbinSectionType::Sym)) symIndex = static_cast<int>(index);
    else if (type == static_cast<uint64_t>(ZbinSectionType::Rel)) relIndex = static_cast<int>(index);
    else if (type == static_cast<uint64_t>(ZbinSectionType::Members)) membersIndex = static_cast<int>(index);
  }

  if (header.kind == static_cast<uint16_t>(ZbinKind::Executable) ||
      header.kind == static_cast<uint16_t>(ZbinKind::Driver)) {
    if (header.stackBytes == 0 || header.stackBytes % kZbinStackAlignment != 0) {
      zfail("可执行/驱动 stackBytes 必须为正 16 B 倍数", label);
    }
    if (header.entry % kZbinCodeAlignment != 0) {
      zfail("可执行/驱动入口必须 16 B 对齐", label);
    }
  } else if (header.entry != 0 || header.stackBytes != 0) {
    zfail("非可执行/驱动 entry 与 stackBytes 必须为 0", label);
  }

  if (header.kind == static_cast<uint16_t>(ZbinKind::Archive)) {
    if (image.sections.size() != 1 ||
        image.sections[0].type != static_cast<uint64_t>(ZbinSectionType::Members)) {
      zfail("归档只能包含单个 MEMBERS 段", label);
    }
    parseArchiveMembersData(image.sections[0].data, image.members, label);
    return image;
  }

  if (membersIndex >= 0) zfail("仅归档可有 MEMBERS 段", label);
  if (codeIndex < 0) zfail("非归档类型必须有 CODE 段", label);
  if (header.kind == static_cast<uint16_t>(ZbinKind::Executable) ||
      header.kind == static_cast<uint16_t>(ZbinKind::Driver)) {
    const ZbinSection& code = image.sections[static_cast<std::size_t>(codeIndex)];
    if (header.entry >= code.fileSize || code.fileSize - header.entry < kZbinCodeAlignment) {
      zfail("入口不在 CODE 内", label);
    }
  }

  const bool hasStrSection = strIndex >= 0;
  const bool hasSymSection = symIndex >= 0;
  const bool hasRelSection = relIndex >= 0;
  if (hasSymSection && !hasStrSection) zfail("SYM 必须伴随 STR", label);
  if (hasRelSection && !hasSymSection) zfail("REL 必须伴随 SYM", label);
  if (hasStrSection && !hasSymSection) zfail("STR 必须与 SYM 配对", label);

  ParsedStrings strings;
  if (hasStrSection) {
    strings = parseStringTable(image.sections[static_cast<std::size_t>(strIndex)].data, label);
  }
  ParsedSymbols symbols;
  if (hasSymSection) {
    const bool allowStaticUnresolved = header.kind == static_cast<uint16_t>(ZbinKind::Object);
    symbols = parseSymbolTable(image.sections[static_cast<std::size_t>(symIndex)].data, image.sections,
                               strings, allowStaticUnresolved, label);
    image.symbols = std::move(symbols.symbols);
  }
  if (hasRelSection) {
    image.relocations = parseRelocationTable(image.sections[static_cast<std::size_t>(relIndex)].data,
                                             image.sections, image.symbols, label);
  }
  if (header.kind == static_cast<uint16_t>(ZbinKind::Shared)) {
    if (!hasSymSection || !hasStrSection || !symbols.hasExport) {
      zfail("共享库必须有导出符号表", label);
    }
  }
  return image;
}

ZbinImage readZbin(const std::string& path) {
  std::ifstream input(obr::host::nativePath(path), std::ios::binary);
  if (!input) fail("打不开 " + path);
  std::vector<uint8_t> data((std::istreambuf_iterator<char>(input)), std::istreambuf_iterator<char>());
  return parseZbinBytes(data, path);
}

std::vector<uint8_t> encodeZbin(const ZbinImage& image) {
  const std::string label = "encode";
  if (image.header.formatVersion != kZbinFormatVersion) {
    zfail("编码 formatVersion 必须为 1", label);
  }
  if (!zbinIsKnownKind(image.header.kind)) {
    zfail("编码 kind 未知: " + std::to_string(image.header.kind), label);
  }
  if (image.header.directory != kZbinDirectoryOffset) zfail("编码 directory 必须为 64", label);
  if (image.header.flags != kZbinHeaderFlagsZero) zfail("编码 flags 必须为 0", label);
  if (image.header.reserved != kZbinHeaderReservedZero) zfail("编码 reserved 必须为 0", label);
  if (image.sections.empty()) zfail("编码 count 必须为正", label);
  if (image.header.count != 0 && image.header.count != image.sections.size()) {
    zfail("编码 header.count 与段数不一致", label);
  }
  if (image.sections.size() > (std::numeric_limits<uint64_t>::max() - kZbinDirectoryOffset) /
                                   kZbinDirectoryEntryBytes) {
    zfail("编码目录回绕", label);
  }

  uint64_t previousType = 0;
  for (std::size_t index = 0; index < image.sections.size(); index += 1) {
    const ZbinSection& section = image.sections[index];
    if (!zbinIsKnownSectionType(section.type)) {
      zfail("编码 section type 未知: " + std::to_string(section.type), label);
    }
    if (index > 0 && section.type <= previousType) {
      zfail("编码 section 必须按 type 严格升序且不重复", label);
    }
    previousType = section.type;
    if (section.data.empty()) zfail("编码 section 不能为空", label);
    if (section.fileSize != 0 && section.fileSize != section.data.size()) {
      zfail("编码 section.fileSize 与 data 不一致", label);
    }
    if (!isPowerOfTwo(section.alignment)) zfail("编码 section alignment 必须为正二次幂", label);
    if (section.memorySize < section.data.size()) {
      zfail("编码 section memorySize 小于 fileSize", label);
    }
    if (section.type != static_cast<uint64_t>(ZbinSectionType::Data) &&
        section.memorySize != section.data.size()) {
      zfail("编码非 DATA 段不能零填扩展", label);
    }
    if (section.rights != zbinSectionRights(section.type) || section.rights == 0 ||
        ((section.rights & kZbinRightsWrite) != 0 && (section.rights & kZbinRightsExecute) != 0)) {
      zfail("编码 section rights 非法或同时可写可执行", label);
    }
    if (section.type == static_cast<uint64_t>(ZbinSectionType::Code)) {
      if (section.alignment < kZbinCodeAlignment) zfail("编码 CODE alignment 至少 16", label);
      if (section.data.size() % kZbinCodeAlignment != 0) {
        zfail("编码 CODE 大小必须为 16 B 倍数", label);
      }
    }
  }

  const uint64_t count = static_cast<uint64_t>(image.sections.size());
  const uint64_t directoryEnd = kZbinDirectoryOffset + count * kZbinDirectoryEntryBytes;
  std::vector<uint64_t> offsets;
  offsets.reserve(image.sections.size());
  uint64_t cursor = directoryEnd;
  for (const ZbinSection& section : image.sections) {
    cursor = alignUpChecked(cursor, section.alignment, label);
    offsets.push_back(cursor);
    const uint64_t size = static_cast<uint64_t>(section.data.size());
    if (cursor > std::numeric_limits<uint64_t>::max() - size) {
      zfail("编码布局回绕", label);
    }
    cursor += size;
  }
  const uint64_t fileBytes = cursor;
  if (image.header.fileBytes != 0 && image.header.fileBytes != fileBytes) {
    zfail("编码 header.fileBytes 与布局不一致", label);
  }
  if (fileBytes > static_cast<uint64_t>(std::numeric_limits<std::size_t>::max())) {
    zfail("编码文件超出宿主可表示范围", label);
  }
  for (std::size_t index = 0; index < image.sections.size(); index += 1) {
    const ZbinSection& section = image.sections[index];
    if (section.offset != 0 && section.offset != offsets[index]) {
      zfail("编码 section.offset 与确定性布局不一致", label);
    }
  }

  std::vector<uint8_t> out(static_cast<std::size_t>(fileBytes), 0);
  for (int index = 0; index < 4; index += 1) out[static_cast<std::size_t>(index)] = kMagic[index];
  patch16(out, 4, kZbinFormatVersion);
  patch16(out, 6, image.header.kind);
  patch64(out, 8, fileBytes);
  patch64(out, 16, image.header.entry);
  patch64(out, 24, kZbinDirectoryOffset);
  patch64(out, 32, count);
  patch64(out, 40, image.header.stackBytes);
  patch64(out, 48, kZbinHeaderFlagsZero);
  patch64(out, 56, kZbinHeaderReservedZero);
  for (std::size_t index = 0; index < image.sections.size(); index += 1) {
    const ZbinSection& section = image.sections[index];
    const std::size_t base = static_cast<std::size_t>(kZbinDirectoryOffset +
                                                      static_cast<uint64_t>(index) * kZbinDirectoryEntryBytes);
    patch64(out, base, section.type);
    patch64(out, base + 8, offsets[index]);
    patch64(out, base + 16, section.data.size());
    patch64(out, base + 24, section.memorySize);
    patch64(out, base + 32, section.alignment);
    patch64(out, base + 40, section.rights);
    if (!section.data.empty()) {
      std::copy(section.data.begin(), section.data.end(),
                out.begin() + static_cast<std::ptrdiff_t>(offsets[index]));
    }
  }
  (void)parseZbinBytes(out, label);
  return out;
}

void writeZbin(const std::string& path, const ZbinImage& image) {
  const std::vector<uint8_t> bytes = encodeZbin(image);
  std::ofstream output(obr::host::nativePath(path), std::ios::binary);
  if (!output) fail("写不出 " + path);
  output.write(reinterpret_cast<const char*>(bytes.data()), static_cast<std::streamsize>(bytes.size()));
  if (!output) fail("写不出 " + path);
}

ZbinSection makeZbinSection(uint64_t type, std::vector<uint8_t> data, uint64_t memorySize, uint64_t alignment) {
  if (!zbinIsKnownSectionType(type)) {
    fail("ZBIN 未知 section 类型 " + std::to_string(type));
  }
  ZbinSection section;
  section.type = type;
  section.data = std::move(data);
  section.fileSize = static_cast<uint64_t>(section.data.size());
  section.memorySize = memorySize == 0 ? section.fileSize : memorySize;
  section.alignment = alignment == 0
                          ? (type == static_cast<uint64_t>(ZbinSectionType::Code) ? kZbinCodeAlignment : 1)
                          : alignment;
  section.rights = zbinSectionRights(type);
  section.offset = 0;
  return section;
}

ZbinStringTable buildZbinStringTable(const std::vector<std::string>& names) {
  ZbinStringTable table;
  std::map<std::string, uint64_t> seen;
  for (const std::string& name : names) {
    validateUtf8Name(name, "STR 名字", "string table");
    const auto found = seen.find(name);
    if (found != seen.end()) {
      table.offsets.push_back(found->second);
      continue;
    }
    const uint64_t offset = static_cast<uint64_t>(table.bytes.size());
    append64(table.bytes, static_cast<uint64_t>(name.size()));
    table.bytes.insert(table.bytes.end(), name.begin(), name.end());
    seen.emplace(name, offset);
    table.offsets.push_back(offset);
  }
  return table;
}

std::vector<uint8_t> encodeZbinSymbolTable(const std::vector<ZbinSymbol>& symbols) {
  std::vector<uint8_t> out;
  out.reserve(symbols.size() * static_cast<std::size_t>(kZbinSymbolEntryBytes));
  for (const ZbinSymbol& symbol : symbols) {
    append64(out, symbol.nameOffset);
    append64(out, symbol.section);
    append64(out, symbol.offset);
    append64(out, symbol.size);
    append64(out, symbol.binding);
    append64(out, symbol.module);
  }
  return out;
}

std::vector<uint8_t> encodeZbinRelocationTable(const std::vector<ZbinRelocation>& relocations) {
  std::vector<uint8_t> out;
  out.reserve(relocations.size() * static_cast<std::size_t>(kZbinRelocationEntryBytes));
  for (const ZbinRelocation& relocation : relocations) {
    append64(out, relocation.section);
    append64(out, relocation.offset);
    append64(out, relocation.symbol);
    append64(out, relocation.kind);
    append64(out, std::bit_cast<uint64_t>(relocation.addend));
  }
  return out;
}

std::vector<uint8_t> encodeZbinArchiveMembers(const std::vector<ZbinArchiveMember>& members) {
  if (members.empty()) fail("ZBIN MEMBERS 至少一项");
  std::vector<uint8_t> out;
  std::set<std::string> names;
  for (const ZbinArchiveMember& member : members) {
    validateUtf8Name(member.name, "MEMBERS 成员名", "archive");
    if (member.name.find('/') != std::string::npos) {
      fail("ZBIN MEMBERS 成员名含斜线: " + member.name);
    }
    if (!names.insert(member.name).second) {
      fail("ZBIN MEMBERS 成员名重复: " + member.name);
    }
    if (member.object.size() < kZbinHeaderBytes) {
      fail("ZBIN MEMBERS 对象不是完整 ZBIN kind=4: " + member.name);
    }
    if (at16(member.object, 6, "archive") != static_cast<uint16_t>(ZbinKind::Object)) {
      fail("ZBIN MEMBERS 对象必须为 kind=4，禁止归档嵌套: " + member.name);
    }
    (void)parseZbinBytes(member.object, "archive/" + member.name);
    append64(out, static_cast<uint64_t>(member.name.size()));
    out.insert(out.end(), member.name.begin(), member.name.end());
    append64(out, static_cast<uint64_t>(member.object.size()));
    out.insert(out.end(), member.object.begin(), member.object.end());
  }
  return out;
}

uint64_t zbinApplyRelocation(uint64_t kind, uint64_t symbolAddress, int64_t addend, uint64_t patchEndAddress) {
  const uint64_t maxU64 = std::numeric_limits<uint64_t>::max();
  const uint64_t maxI64 = static_cast<uint64_t>(std::numeric_limits<int64_t>::max());
  const uint64_t minI64Magnitude = maxI64 + 1;

  if (kind == static_cast<uint64_t>(ZbinRelocationKind::Address)) {
    if (addend >= 0) {
      const uint64_t delta = static_cast<uint64_t>(addend);
      if (symbolAddress > maxU64 - delta) fail("ZBIN kind=1 重定位 u64 上溢");
      return symbolAddress + delta;
    }
    const uint64_t magnitude = static_cast<uint64_t>(-(addend + 1)) + 1;
    if (symbolAddress < magnitude) fail("ZBIN kind=1 重定位 u64 下溢");
    return symbolAddress - magnitude;
  }

  if (kind == static_cast<uint64_t>(ZbinRelocationKind::Relative)) {
    bool differenceNegative = false;
    uint64_t differenceMagnitude = 0;
    if (symbolAddress >= patchEndAddress) {
      differenceMagnitude = symbolAddress - patchEndAddress;
    } else {
      differenceNegative = true;
      differenceMagnitude = patchEndAddress - symbolAddress;
    }
    const bool addendNegative = addend < 0;
    const uint64_t addendMagnitude =
        addend >= 0 ? static_cast<uint64_t>(addend) : static_cast<uint64_t>(-(addend + 1)) + 1;
    bool resultNegative = false;
    uint64_t resultMagnitude = 0;
    if (differenceNegative == addendNegative) {
      if (differenceMagnitude > maxU64 - addendMagnitude) {
        fail("ZBIN kind=2 重定位 i64 溢出");
      }
      resultNegative = differenceNegative;
      resultMagnitude = differenceMagnitude + addendMagnitude;
    } else if (differenceMagnitude >= addendMagnitude) {
      resultNegative = differenceNegative;
      resultMagnitude = differenceMagnitude - addendMagnitude;
    } else {
      resultNegative = addendNegative;
      resultMagnitude = addendMagnitude - differenceMagnitude;
    }
    if (resultMagnitude == 0) resultNegative = false;
    if (!resultNegative) {
      if (resultMagnitude > maxI64) fail("ZBIN kind=2 重定位 i64 上溢");
      return static_cast<uint64_t>(static_cast<int64_t>(resultMagnitude));
    }
    if (resultMagnitude > minI64Magnitude) fail("ZBIN kind=2 重定位 i64 下溢");
    if (resultMagnitude == minI64Magnitude) {
      return static_cast<uint64_t>(std::numeric_limits<int64_t>::min());
    }
    return static_cast<uint64_t>(-static_cast<int64_t>(resultMagnitude));
  }

  fail("ZBIN 未知重定位 kind: " + std::to_string(kind));
}

}  // namespace obr
