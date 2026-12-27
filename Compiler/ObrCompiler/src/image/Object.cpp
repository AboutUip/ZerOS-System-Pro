#include "Object.hpp"

#include "../Codegen.hpp"
#include "../Diagnostic.hpp"
#include "../codegen/Layout.hpp"

#include <algorithm>
#include <cstdint>
#include <fstream>
#include <map>
#include <sstream>
#include <string>
#include <vector>

namespace obr {
namespace {

constexpr uint8_t kMagic[4] = {'Z', 'L', 'O', '1'};
constexpr uint32_t kFormatVersion = 1;
constexpr uint32_t kAbiVersion = 1;
constexpr const char* kBuildId = "obrc-zlo-1";

enum SectionType : uint32_t {
  kCode = 1,
  kData = 2,
  kBss = 3,
  kRodata = 4,
  kSymbols = 5,
  kRelocs = 6,
  kDebug = 7,
  kExtra = 8,
  kMeta = 9,
  kStrings = 10,
};

struct Section {
  uint32_t type = 0;
  uint32_t flags = 0;
  uint64_t offset = 0;
  uint64_t size = 0;
  uint64_t align = 8;
  uint32_t link = 0;
  uint32_t info = 0;
  uint64_t reserved = 0;
};

uint64_t alignTo(uint64_t value, uint64_t align) {
  return (value + align - 1) & ~(align - 1);
}

/* 对象里只存相对路径；绝对路径退化为文件名。这里不做 filesystem 转码，
   Windows 的非 ASCII 用户目录不会让编译器异常退出。 */
std::string relativeHostPath(const std::string& path) {
  if (path.empty()) return "";
  std::string text = path;
  std::replace(text.begin(), text.end(), '\\', '/');
  /* Windows 下的绝对路径可能带非 ASCII 用户目录；不用 filesystem 转码，
     只从仓库顶层目录截断，保证对象里是可复现的相对路径。 */
  for (const char* root : {"ZerOS-PRO/", "Compiler/", "Driver/", "Toolchain/", "Documents/"}) {
    const std::string marker = std::string("/") + root;
    const std::size_t at = text.find(marker);
    if (at != std::string::npos) return text.substr(at + 1);
    if (text.rfind(root, 0) == 0) return text;
  }
  const std::size_t slash = text.find_last_of('/');
  const bool drive = text.size() >= 2 && text[1] == ':';
  const bool absolute = drive || (!text.empty() && text.front() == '/');
  if (absolute) return slash == std::string::npos ? text : text.substr(slash + 1);
  while (text.rfind("./", 0) == 0) text = text.substr(2);
  if (text.rfind("..", 0) == 0) return slash == std::string::npos ? text : text.substr(slash + 1);
  return text;
}

void append8(std::vector<uint8_t>& out, uint8_t value) { out.push_back(value); }

void append16(std::vector<uint8_t>& out, uint16_t value) {
  append8(out, static_cast<uint8_t>(value));
  append8(out, static_cast<uint8_t>(value >> 8));
}

void append32(std::vector<uint8_t>& out, uint32_t value) {
  for (int shift = 0; shift < 32; shift += 8) append8(out, static_cast<uint8_t>(value >> shift));
}

void append64(std::vector<uint8_t>& out, uint64_t value) {
  for (int shift = 0; shift < 64; shift += 8) append8(out, static_cast<uint8_t>(value >> shift));
}

void appendString(std::vector<uint8_t>& out, const std::string& text) {
  append32(out, static_cast<uint32_t>(text.size()));
  out.insert(out.end(), text.begin(), text.end());
}

void patch32(std::vector<uint8_t>& out, std::size_t at, uint32_t value) {
  for (int shift = 0; shift < 32; shift += 8) out[at + static_cast<std::size_t>(shift / 8)] = static_cast<uint8_t>(value >> shift);
}

void patch64(std::vector<uint8_t>& out, std::size_t at, uint64_t value) {
  for (int shift = 0; shift < 64; shift += 8) out[at + static_cast<std::size_t>(shift / 8)] = static_cast<uint8_t>(value >> shift);
}

uint8_t at8(const std::vector<uint8_t>& data, std::size_t at) {
  if (at >= data.size()) fail("ZLO1 对象截断");
  return data[at];
}

uint16_t at16(const std::vector<uint8_t>& data, std::size_t at) {
  return static_cast<uint16_t>(at8(data, at)) | (static_cast<uint16_t>(at8(data, at + 1)) << 8);
}

uint32_t at32(const std::vector<uint8_t>& data, std::size_t at) {
  uint32_t value = 0;
  for (int shift = 0; shift < 32; shift += 8) value |= static_cast<uint32_t>(at8(data, at + static_cast<std::size_t>(shift / 8))) << shift;
  return value;
}

uint64_t at64(const std::vector<uint8_t>& data, std::size_t at) {
  uint64_t value = 0;
  for (int shift = 0; shift < 64; shift += 8) value |= static_cast<uint64_t>(at8(data, at + static_cast<std::size_t>(shift / 8))) << shift;
  return value;
}

std::string bytesString(const std::vector<uint8_t>& data, std::size_t at, std::size_t size) {
  if (at + size > data.size()) fail("ZLO1 对象截断");
  return std::string(reinterpret_cast<const char*>(data.data() + at), size);
}

std::string readString(const std::vector<uint8_t>& data, std::size_t& at, std::size_t limit) {
  const uint32_t size = at32(data, at);
  at += 4;
  if (at + size > limit) fail("ZLO1 字符串越界");
  std::string text = bytesString(data, at, size);
  at += size;
  return text;
}

std::string cStringAt(const std::vector<uint8_t>& data, uint32_t offset) {
  if (offset >= data.size()) return "";
  std::size_t end = offset;
  while (end < data.size() && data[end] != 0) end += 1;
  return std::string(reinterpret_cast<const char*>(data.data() + offset), end - offset);
}

std::vector<std::string> wordsOf(const std::string& line) {
  std::vector<std::string> out;
  std::string current;
  for (char ch : line) {
    if (ch == ' ' || ch == '\t' || ch == ',') {
      if (!current.empty()) {
        out.push_back(current);
        current.clear();
      }
    } else {
      current.push_back(ch);
    }
  }
  if (!current.empty()) out.push_back(current);
  return out;
}

}  // namespace

namespace {

std::vector<ObjectReloc> collectRelocs(const Unit& unit, const Generated& generated, uint32_t importBase) {
  std::vector<ObjectReloc> relocs;
  std::map<std::string, uint32_t> importIndex;
  for (std::size_t index = 0; index < unit.imports.size(); index += 1) {
    importIndex[unit.imports[index].label] = importBase + static_cast<uint32_t>(index);
  }
  std::vector<std::size_t> starts;
  std::size_t at = 0;
  while (at <= generated.text.size()) {
    starts.push_back(at);
    const std::size_t next = generated.text.find('\n', at);
    if (next == std::string::npos) break;
    at = next + 1;
  }
  std::istringstream input(generated.text);
  std::string line;
  std::size_t lineNo = 0;
  while (std::getline(input, line)) {
    if (!line.empty() && line.back() == '\r') line.pop_back();
    if (!line.empty() && line.back() != ':') {
      const std::vector<std::string> parts = wordsOf(line);
      for (std::size_t token = 1; !parts.empty() && token < parts.size(); token += 1) {
        const auto found = importIndex.find(parts[token]);
        if (found == importIndex.end()) continue;
        const std::size_t inLine = line.find(parts[token]);
        ObjectReloc reloc;
        reloc.type = (parts[0] == "call" || parts[0] == "jz" || parts[0] == "jnz" || parts[0] == "link") ? 2 : 3;
        reloc.width = 64;
        reloc.offset = (lineNo < starts.size() ? starts[lineNo] : 0) + (inLine == std::string::npos ? 0 : inLine);
        reloc.symbol = found->second;
        relocs.push_back(reloc);
      }
    }
    lineNo += 1;
  }
  return relocs;
}

}  // namespace

uint64_t objectHash(const std::string& text) {
  uint64_t hash = 1469598103934665603ULL;
  for (unsigned char ch : text) {
    hash ^= static_cast<uint64_t>(ch);
    hash *= 1099511628211ULL;
  }
  return hash;
}

/* 本地函数符号（binding 0）：名字按链接符号规则收好（含重载参数后缀），value 是
   CODE 里标签的字节偏移。源码级链接不使用它；对象级链接靠它把跨对象导入解析到
   真正定义，并用 main 找到入口。 */
static std::vector<ObjectSymbol> localFunctionSymbols(const Unit& unit, const Generated& generated) {
  std::vector<ObjectSymbol> symbols;
  std::map<std::string, int> sharedNames;
  for (const Function& function : unit.functions) {
    const bool exported = function.exported;
    if (!function.imported && !(exported && function.opcode.empty())) sharedNames[linkSymbol(function.name)] += 1;
  }
  for (const Function& function : unit.functions) {
    if (function.imported || function.label.empty()) continue;
    const std::size_t offset = generated.text.find(function.label + ":");
    if (offset == std::string::npos) continue;
    std::string name = linkSymbol(function.name);
    if (sharedNames[name] > 1) {
      name += "__";
      name += paramSymbol(function);
    }
    ObjectSymbol symbol;
    symbol.name = name;
    symbol.binding = 0;
    symbol.visibility = 0;
    symbol.section = 1;
    symbol.value = offset;
    symbols.push_back(std::move(symbol));
  }
  return symbols;
}

void writeObject(const std::string& path, const std::string& sourceText, const std::string& sourcePath,
                 int languageVersion, const std::vector<HeaderFile>& headers, const Generated& generated,
                 const Unit& unit, bool writeDebugSidecar) {
  std::vector<uint8_t> strings;
  std::map<std::string, uint32_t> stringOffsets;
  auto intern = [&](const std::string& text) {
    const auto found = stringOffsets.find(text);
    if (found != stringOffsets.end()) return found->second;
    const uint32_t offset = static_cast<uint32_t>(strings.size());
    strings.insert(strings.end(), text.begin(), text.end());
    strings.push_back(0);
    stringOffsets[text] = offset;
    return offset;
  };

  std::vector<ObjectSymbol> symbols;
  for (const LinkName& item : unit.exports) {
    ObjectSymbol symbol;
    symbol.name = item.name;
    symbol.binding = 1;
    symbol.visibility = 0;
    symbols.push_back(std::move(symbol));
    intern(item.name);
  }
  const uint32_t importBase = static_cast<uint32_t>(symbols.size());
  for (const LinkName& item : unit.imports) {
    ObjectSymbol symbol;
    symbol.name = item.name;
    symbol.module = item.module;
    symbol.binding = 2;
    symbol.visibility = 0;
    symbols.push_back(std::move(symbol));
    intern(item.name);
    intern(item.module);
  }
  for (ObjectSymbol& symbol : localFunctionSymbols(unit, generated)) {
    intern(symbol.name);
    symbols.push_back(std::move(symbol));
  }

  std::vector<ObjectReloc> relocs = collectRelocs(unit, generated, importBase);

  std::vector<uint8_t> symbolBytes;
  append32(symbolBytes, static_cast<uint32_t>(symbols.size()));
  for (const ObjectSymbol& symbol : symbols) {
    append8(symbolBytes, symbol.binding);
    append8(symbolBytes, symbol.visibility);
    append16(symbolBytes, 0);
    append32(symbolBytes, intern(symbol.name));
    append32(symbolBytes, intern(symbol.module));
    append32(symbolBytes, symbol.section);
    append32(symbolBytes, 0);
    append64(symbolBytes, symbol.value);
    append64(symbolBytes, symbol.size);
  }

  std::vector<uint8_t> relocBytes;
  append32(relocBytes, static_cast<uint32_t>(relocs.size()));
  for (const ObjectReloc& reloc : relocs) {
    append32(relocBytes, reloc.type);
    append8(relocBytes, reloc.width);
    append8(relocBytes, 0);
    append16(relocBytes, 0);
    append64(relocBytes, reloc.offset);
    append32(relocBytes, reloc.symbol);
    append32(relocBytes, 0);
    append64(relocBytes, static_cast<uint64_t>(reloc.addend));
  }

  std::vector<uint8_t> headerBytes;
  append32(headerBytes, static_cast<uint32_t>(headers.size()));
  for (const HeaderFile& header : headers) {
    appendString(headerBytes, header.name);
    appendString(headerBytes, relativeHostPath(header.path));
    appendString(headerBytes, header.text);
  }

  std::string debugText;
  for (const DebugSite& site : generated.sites) {
    debugText += site.file;
    debugText.push_back('\t');
    debugText += std::to_string(site.line);
    debugText.push_back('\t');
    debugText += site.function;
    debugText.push_back('\n');
  }
  std::vector<uint8_t> debugBytes(debugText.begin(), debugText.end());

  const std::string buildId = kBuildId;
  const std::string relativeSource = relativeHostPath(sourcePath);
  const uint32_t buildIdLength = static_cast<uint32_t>(buildId.size());
  const uint32_t sourcePathLength = static_cast<uint32_t>(relativeSource.size());
  const uint64_t sourceSize = static_cast<uint64_t>(sourceText.size());
  const uint64_t sourceHash = objectHash(sourceText);

  std::vector<Section> sections;
  auto addSection = [&](uint32_t type, const std::vector<uint8_t>& data, uint32_t info = 0) {
    Section section;
    section.type = type;
    section.size = data.size();
    section.info = info;
    sections.push_back(section);
  };
  const std::vector<uint8_t> codeBytes(generated.text.begin(), generated.text.end());
  const std::vector<uint8_t> sourceBytes(sourceText.begin(), sourceText.end());
  const std::string metaText = "format=" + std::to_string(kFormatVersion) + "\nabi=" + std::to_string(kAbiVersion) +
                               "\nlanguage=" + std::to_string(languageVersion) + "\ncompiler=" + buildId +
                               "\nsource=" + relativeSource + "\nhash=" + std::to_string(sourceHash) + "\n" +
                               "layout.sp=" + std::to_string(kSp) + "\nlayout.stack=" + std::to_string(kStack) +
                               "\nlayout.frame=" + std::to_string(kFrame) + "\nlayout.static=" + std::to_string(kStatic) +
                               "\nlayout.heapPtr=" + std::to_string(kHeapPtr) + "\nlayout.heap=" + std::to_string(kHeap) +
                               "\nlayout.ui=" + std::to_string(kUi) +
                               "\nlayout.constStart=" + std::to_string(generated.constStart) +
                               "\nlayout.constEnd=" + std::to_string(generated.constEnd) +
                               "\nlayout.staticCount=" + std::to_string(unit.staticCount) + "\n";
  const std::vector<uint8_t> metaBytes(metaText.begin(), metaText.end());

  addSection(kData, {});
  addSection(kCode, codeBytes);
  addSection(kBss, {});
  addSection(kRodata, {});
  addSection(kSymbols, symbolBytes);
  addSection(kRelocs, relocBytes);
  addSection(kDebug, debugBytes);
  addSection(kExtra, sourceBytes, 1);
  addSection(kExtra, headerBytes, 2);
  addSection(kMeta, metaBytes);
  addSection(kStrings, strings);

  const uint64_t fixedHeader = 128;
  const uint64_t sectionTableAt = alignTo(fixedHeader + buildIdLength + sourcePathLength, 8);
  const uint64_t sectionTableBytes = static_cast<uint64_t>(sections.size()) * 48;
  uint64_t cursor = alignTo(sectionTableAt + sectionTableBytes, 8);
  for (Section& section : sections) {
    cursor = alignTo(cursor, 8);
    section.offset = cursor;
    cursor += section.size;
  }

  std::vector<uint8_t> file;
  file.reserve(static_cast<std::size_t>(cursor));
  file.resize(128, 0);
  for (int index = 0; index < 4; index += 1) file[static_cast<std::size_t>(index)] = kMagic[index];
  patch32(file, 4, kFormatVersion);
  patch32(file, 8, static_cast<uint32_t>(sectionTableAt));
  patch32(file, 12, writeDebugSidecar ? 1u : 0u);
  patch64(file, 16, sections.size());
  patch64(file, 24, symbols.size());
  patch64(file, 32, relocs.size());
  patch64(file, 40, strings.size());
  patch32(file, 48, static_cast<uint32_t>(languageVersion));
  patch32(file, 52, kAbiVersion);
  patch32(file, 56, buildIdLength);
  patch32(file, 60, sourcePathLength);
  patch64(file, 64, sourceHash);
  patch64(file, 72, sourceSize);
  patch32(file, 80, static_cast<uint32_t>(generated.sites.size()));
  file.insert(file.end(), buildId.begin(), buildId.end());
  file.insert(file.end(), relativeSource.begin(), relativeSource.end());
  file.resize(static_cast<std::size_t>(sectionTableAt), 0);
  for (const Section& section : sections) {
    append32(file, section.type);
    append32(file, section.flags);
    append64(file, section.offset);
    append64(file, section.size);
    append64(file, section.align);
    append32(file, section.link);
    append32(file, section.info);
    append64(file, section.reserved);
  }
  file.resize(static_cast<std::size_t>(cursor), 0);

  auto place = [&](const Section& section, const std::vector<uint8_t>& data) {
    if (!data.empty()) std::copy(data.begin(), data.end(), file.begin() + static_cast<std::ptrdiff_t>(section.offset));
  };
  place(sections[1], codeBytes);
  place(sections[4], symbolBytes);
  place(sections[5], relocBytes);
  place(sections[6], debugBytes);
  place(sections[7], sourceBytes);
  place(sections[8], headerBytes);
  place(sections[9], metaBytes);
  place(sections[10], strings);

  std::ofstream output(path, std::ios::binary);
  if (!output) fail("写不出 " + path);
  output.write(reinterpret_cast<const char*>(file.data()), static_cast<std::streamsize>(file.size()));
  if (!output) fail("写不出 " + path);

  if (writeDebugSidecar) {
    std::ofstream debug(path + ".debug", std::ios::binary);
    if (debug) {
      debug << "obr-debug 1\n";
      for (std::size_t index = 0; index < generated.sites.size(); index += 1) {
        const DebugSite& site = generated.sites[index];
        debug << index << '\t' << site.file << '\t' << site.line << '\t' << site.function << '\n';
      }
    }
  }
}

ObjectData readObjectBytes(const std::vector<uint8_t>& data, const std::string& path) {
  if (data.size() < 128) fail("ZLO1 对象太短 " + path);
  for (int index = 0; index < 4; index += 1) {
    if (data[static_cast<std::size_t>(index)] != kMagic[index]) fail("不是 ZLO1 对象 " + path);
  }
  ObjectData object;
  object.formatVersion = at32(data, 4);
  const uint32_t headerSize = at32(data, 8);
  const uint32_t flags = at32(data, 12);
  const uint64_t sectionCount = at64(data, 16);
  object.languageVersion = at32(data, 48);
  object.abiVersion = at32(data, 52);
  const uint32_t buildIdLength = at32(data, 56);
  const uint32_t sourcePathLength = at32(data, 60);
  object.sourceHash = at64(data, 64);
  object.sourceSize = at64(data, 72);
  const uint32_t debugCount = at32(data, 80);
  if (object.formatVersion != kFormatVersion) fail("ZLO1 格式版本不支持 " + std::to_string(object.formatVersion));
  if (object.abiVersion != kAbiVersion) fail("ZLO1 ABI 版本不支持 " + std::to_string(object.abiVersion));
  if (headerSize < 128 || headerSize > data.size()) fail("ZLO1 头部大小非法");
  if (128 + buildIdLength + sourcePathLength > data.size()) fail("ZLO1 头部截断");
  object.compilerBuildId = bytesString(data, 128, buildIdLength);
  object.sourcePath = bytesString(data, 128 + buildIdLength, sourcePathLength);

  std::vector<Section> sections;
  std::size_t table = headerSize;
  for (uint64_t index = 0; index < sectionCount; index += 1) {
    Section section;
    section.type = at32(data, table);
    section.flags = at32(data, table + 4);
    section.offset = at64(data, table + 8);
    section.size = at64(data, table + 16);
    section.align = at64(data, table + 24);
    section.link = at32(data, table + 32);
    section.info = at32(data, table + 36);
    section.reserved = at64(data, table + 40);
    table += 48;
    if (section.offset + section.size > data.size()) fail("ZLO1 section 越界");
    sections.push_back(section);
  }

  std::vector<uint8_t> strings;
  std::vector<uint8_t> symbols;
  std::vector<uint8_t> relocs;
  std::vector<uint8_t> debug;
  std::vector<uint8_t> headers;
  std::vector<uint8_t> meta;
  for (const Section& section : sections) {
    auto copy = [&](std::vector<uint8_t>& out) {
      out.assign(data.begin() + static_cast<std::ptrdiff_t>(section.offset),
                 data.begin() + static_cast<std::ptrdiff_t>(section.offset + section.size));
    };
    if (section.type == kCode) object.code.assign(data.begin() + static_cast<std::ptrdiff_t>(section.offset),
                                                  data.begin() + static_cast<std::ptrdiff_t>(section.offset + section.size));
    else if (section.type == kSymbols) copy(symbols);
    else if (section.type == kRelocs) copy(relocs);
    else if (section.type == kDebug) copy(debug);
    else if (section.type == kStrings) copy(strings);
    else if (section.type == kExtra && section.info == 1) object.source.assign(data.begin() + static_cast<std::ptrdiff_t>(section.offset),
                                                                                data.begin() + static_cast<std::ptrdiff_t>(section.offset + section.size));
    else if (section.type == kExtra && section.info == 2) copy(headers);
    else if (section.type == kMeta) copy(meta);
  }
  (void)flags;
  (void)debugCount;

  if (!symbols.empty()) {
    const uint32_t symbolCount = at32(symbols, 0);
    std::size_t at = 4;
    for (uint32_t index = 0; index < symbolCount && at + 36 <= symbols.size(); index += 1) {
      ObjectSymbol symbol;
      symbol.binding = at8(symbols, at);
      symbol.visibility = at8(symbols, at + 1);
      const uint32_t nameOffset = at32(symbols, at + 4);
      const uint32_t moduleOffset = at32(symbols, at + 8);
      symbol.section = at32(symbols, at + 12);
      symbol.value = at64(symbols, at + 20);
      symbol.size = at64(symbols, at + 28);
      symbol.name = cStringAt(strings, nameOffset);
      symbol.module = cStringAt(strings, moduleOffset);
      object.symbols.push_back(std::move(symbol));
      at += 36;
    }
  }

  if (!relocs.empty()) {
    const uint32_t count = at32(relocs, 0);
    std::size_t at = 4;
    for (uint32_t index = 0; index < count && at + 32 <= relocs.size(); index += 1) {
      ObjectReloc reloc;
      reloc.type = at32(relocs, at);
      reloc.width = at8(relocs, at + 4);
      reloc.offset = at64(relocs, at + 8);
      reloc.symbol = at32(relocs, at + 16);
      reloc.addend = static_cast<int64_t>(at64(relocs, at + 24));
      object.relocs.push_back(reloc);
      at += 32;
    }
  }

  if (!headers.empty()) {
    std::size_t at = 0;
    const uint32_t count = at32(headers, 0);
    at = 4;
    for (uint32_t index = 0; index < count; index += 1) {
      StoredHeader header;
      header.name = readString(headers, at, headers.size());
      header.path = readString(headers, at, headers.size());
      header.text = readString(headers, at, headers.size());
      object.headers.push_back(std::move(header));
    }
  }

  if (!meta.empty()) {
    std::map<std::string, int64_t> values;
    std::istringstream input(std::string(meta.begin(), meta.end()));
    std::string line;
    while (std::getline(input, line)) {
      if (!line.empty() && line.back() == '\r') line.pop_back();
      const std::size_t at = line.find('=');
      if (at == std::string::npos) continue;
      const std::string key = line.substr(0, at);
      if (key.rfind("layout.", 0) != 0) continue;
      try {
        values[key] = std::stoll(line.substr(at + 1));
      } catch (...) {
        values.erase(key);
      }
    }
    auto number = [&](const char* key, int64_t& out) {
      const auto found = values.find(key);
      if (found == values.end()) return false;
      out = found->second;
      return true;
    };
    ObjectLayout& layout = object.layout;
    const bool complete = number("layout.sp", layout.sp) && number("layout.stack", layout.stack) &&
                          number("layout.frame", layout.frame) && number("layout.static", layout.staticBase) &&
                          number("layout.heapPtr", layout.heapPtr) && number("layout.heap", layout.heap) &&
                          number("layout.ui", layout.ui) && number("layout.constStart", layout.constStart) &&
                          number("layout.constEnd", layout.constEnd) && number("layout.staticCount", layout.staticCount);
    object.hasLayout = complete;
  }

  if (!debug.empty()) {
    std::istringstream input(std::string(debug.begin(), debug.end()));
    std::string line;
    while (std::getline(input, line)) {
      if (!line.empty() && line.back() == '\r') line.pop_back();
      const std::size_t first = line.find('\t');
      const std::size_t second = first == std::string::npos ? std::string::npos : line.find('\t', first + 1);
      if (first == std::string::npos || second == std::string::npos) continue;
      DebugSite site;
      site.file = line.substr(0, first);
      site.line = std::stoi(line.substr(first + 1, second - first - 1));
      site.function = line.substr(second + 1);
      object.debug.push_back(std::move(site));
    }
  }
  return object;
}

ObjectData readObject(const std::string& path) {
  std::ifstream input(path, std::ios::binary);
  if (!input) fail("打不开 " + path);
  std::vector<uint8_t> data((std::istreambuf_iterator<char>(input)), std::istreambuf_iterator<char>());
  return readObjectBytes(data, path);
}

}  // namespace obr
