#include "../support/Path.hpp"
#include "../Diagnostic.hpp"
#include "../Utf8.hpp"
#include "../image/Zbin.hpp"
#include "../image/ZbinEmitter.hpp"
#include "../image/Zcp3.hpp"

#include <algorithm>
#include <cstdint>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <limits>
#include <optional>
#include <sstream>
#include <string>
#include <string_view>
#include <vector>

namespace {

using namespace obr;

std::string trim(std::string_view text) {
  std::size_t begin = 0;
  while (begin < text.size() &&
         (text[begin] == ' ' || text[begin] == '\t' || text[begin] == '\r' || text[begin] == '\n')) {
    ++begin;
  }
  std::size_t end = text.size();
  while (end > begin &&
         (text[end - 1] == ' ' || text[end - 1] == '\t' || text[end - 1] == '\r' ||
          text[end - 1] == '\n')) {
    --end;
  }
  return std::string(text.substr(begin, end - begin));
}

std::vector<std::uint8_t> readBinaryFile(const std::string& path) {
  std::ifstream input(obr::host::nativePath(path), std::ios::binary);
  if (!input) fail("cannot open " + path);
  std::vector<std::uint8_t> bytes((std::istreambuf_iterator<char>(input)),
                                  std::istreambuf_iterator<char>());
  if (!input && !input.eof()) fail("cannot read " + path);
  return bytes;
}

void requireUtf8NoNul(const std::string& text, const std::string& label) {
  if (text.find('\0') != std::string::npos) fail(label + ": NUL byte is not allowed");
  std::vector<std::uint32_t> scalars;
  if (!utf8Scalars(text, scalars)) fail(label + ": invalid UTF-8");
}

std::string readTextFile(const std::string& path) {
  std::ifstream input(obr::host::nativePath(path), std::ios::binary);
  if (!input) fail("cannot open " + path);
  std::ostringstream buffer;
  buffer << input.rdbuf();
  std::string text = buffer.str();
  requireUtf8NoNul(text, path);
  return text;
}

void writeBinaryFile(const std::string& path, const std::vector<std::uint8_t>& bytes) {
  std::ofstream output(obr::host::nativePath(path), std::ios::binary);
  if (!output) fail("cannot write " + path);
  if (!bytes.empty()) {
    output.write(reinterpret_cast<const char*>(bytes.data()), static_cast<std::streamsize>(bytes.size()));
  }
  if (!output) fail("cannot write " + path);
}

void writeTextFile(const std::string& path, const std::string& text) {
  std::ofstream output(obr::host::nativePath(path), std::ios::binary);
  if (!output) fail("cannot write " + path);
  output.write(text.data(), static_cast<std::streamsize>(text.size()));
  if (!output) fail("cannot write " + path);
}

std::string baseName(const std::string& path) {
  const std::size_t slash = path.find_last_of("/\\");
  return slash == std::string::npos ? path : path.substr(slash + 1);
}

bool parseU64(const std::string& token, std::uint64_t& out) {
  if (token.empty()) return false;
  std::size_t index = 0;
  int base = 10;
  if (token.size() >= 2 && token[0] == '0' && (token[1] == 'x' || token[1] == 'X')) {
    base = 16;
    index = 2;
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
    if (value > (std::numeric_limits<std::uint64_t>::max() - static_cast<std::uint64_t>(digit)) /
                    static_cast<std::uint64_t>(base)) {
      return false;
    }
    value = value * static_cast<std::uint64_t>(base) + static_cast<std::uint64_t>(digit);
  }
  out = value;
  return true;
}

bool parseI64(const std::string& token, std::int64_t& out) {
  if (token.empty()) return false;
  bool negative = false;
  std::string body = token;
  if (body[0] == '-') {
    negative = true;
    body = body.substr(1);
  } else if (body[0] == '+') {
    body = body.substr(1);
  }
  std::uint64_t magnitude = 0;
  if (!parseU64(body, magnitude)) return false;
  const std::uint64_t maxPositive = static_cast<std::uint64_t>(std::numeric_limits<std::int64_t>::max());
  if (negative) {
    if (magnitude > maxPositive + 1) return false;
    out = magnitude == maxPositive + 1 ? std::numeric_limits<std::int64_t>::min()
                                      : -static_cast<std::int64_t>(magnitude);
  } else {
    if (magnitude > maxPositive) return false;
    out = static_cast<std::int64_t>(magnitude);
  }
  return true;
}

int hexDigit(char ch) {
  if (ch >= '0' && ch <= '9') return ch - '0';
  if (ch >= 'a' && ch <= 'f') return ch - 'a' + 10;
  if (ch >= 'A' && ch <= 'F') return ch - 'A' + 10;
  return -1;
}

std::vector<std::uint8_t> parseHexBytes(const std::string& text, const std::string& where) {
  std::vector<std::uint8_t> out;
  int high = -1;
  for (const char ch : text) {
    if (ch == ' ' || ch == '\t') continue;
    const int digit = hexDigit(ch);
    if (digit < 0) fail(where + ": invalid hex digit");
    if (high < 0) {
      high = digit;
    } else {
      out.push_back(static_cast<std::uint8_t>((high << 4) | digit));
      high = -1;
    }
  }
  if (high >= 0) fail(where + ": odd hex length");
  return out;
}

std::string hex16(std::uint64_t value) {
  std::ostringstream out;
  out << "0x" << std::hex << std::setw(16) << std::setfill('0') << value;
  return out.str();
}

std::uint64_t fnv1a64(std::span<const std::uint8_t> bytes) {
  std::uint64_t hash = 14695981039346656037ull;
  for (const std::uint8_t byte : bytes) {
    hash ^= static_cast<std::uint64_t>(byte);
    hash *= 1099511628211ull;
  }
  return hash;
}

std::string formatCodeHash(std::span<const std::uint8_t> codeBytes) {
  std::ostringstream out;
  out << "fnv1a64:" << std::hex << std::setw(16) << std::setfill('0') << fnv1a64(codeBytes);
  return out.str();
}

std::string jsonEscape(const std::string& text) {
  static constexpr char kHex[] = "0123456789abcdef";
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

const char* kindName(ZbinKind kind) {
  switch (kind) {
    case ZbinKind::Executable: return "executable";
    case ZbinKind::Shared: return "shared";
    case ZbinKind::Driver: return "driver";
    case ZbinKind::Object: return "object";
    case ZbinKind::Archive: return "archive";
  }
  return "unknown";
}

ZbinKind parseKind(const std::string& token, const std::string& where) {
  if (token == "object") return ZbinKind::Object;
  if (token == "executable") return ZbinKind::Executable;
  if (token == "shared") return ZbinKind::Shared;
  if (token == "driver") return ZbinKind::Driver;
  fail(where + ": unknown kind '" + token + "' (expected object/executable/shared/driver)");
}

ZbinSectionType parseSectionType(const std::string& token, const std::string& where) {
  if (token == "code") return ZbinSectionType::Code;
  if (token == "ro") return ZbinSectionType::Ro;
  if (token == "data") return ZbinSectionType::Data;
  fail(where + ": unknown section '" + token + "' (expected code/ro/data)");
}

/* Sites sidecar: one entry per instruction, `line<TAB>file<TAB>function`. */
std::vector<DebugSite> loadSites(const std::string& path) {
  const std::string text = readTextFile(path);
  std::vector<DebugSite> sites;
  std::size_t lineNumber = 0;
  std::size_t start = 0;
  while (start <= text.size()) {
    const std::size_t newline = text.find('\n', start);
    const std::string raw =
        newline == std::string::npos ? text.substr(start) : text.substr(start, newline - start);
    ++lineNumber;
    std::string line = raw;
    if (!line.empty() && line.back() == '\r') line.pop_back();
    const std::string stripped = trim(line);
    if (!stripped.empty() && stripped[0] != '#') {
      std::vector<std::string> fields;
      std::size_t fieldStart = 0;
      while (true) {
        const std::size_t tab = line.find('\t', fieldStart);
        fields.push_back(
            line.substr(fieldStart, tab == std::string::npos ? std::string::npos : tab - fieldStart));
        if (tab == std::string::npos) break;
        fieldStart = tab + 1;
      }
      const std::string where = path + ":" + std::to_string(lineNumber);
      if (fields.size() < 3) {
        fail(where + ": expected line<TAB>file<TAB>function");
      }
      DebugSite site;
      std::uint64_t number = 0;
      std::string fileField;
      std::string functionField;
      if (parseU64(trim(fields[0]), number)) {
        fileField = trim(fields[1]);
        functionField = trim(fields[2]);
      } else if (parseU64(trim(fields[1]), number)) {
        fileField = trim(fields[0]);
        functionField = trim(fields[2]);
      } else {
        fail(where + ": missing numeric source line");
      }
      if (number > static_cast<std::uint64_t>(std::numeric_limits<int>::max())) {
        fail(where + ": source line out of range");
      }
      requireUtf8NoNul(fileField, where + " file");
      requireUtf8NoNul(functionField, where + " function");
      site.file = fileField;
      site.line = static_cast<int>(number);
      site.function = functionField;
      sites.push_back(std::move(site));
    }
    if (newline == std::string::npos) break;
    start = newline + 1;
  }
  return sites;
}

struct ModuleSource {
  ZbinModuleSpec module;
  std::optional<ZbinKind> kind;
  std::optional<std::uint64_t> entryOffset;
  std::optional<std::uint64_t> stackBytes;
};

ModuleSource loadModuleSource(const std::string& path, const std::optional<std::string>& sitesPath) {
  const std::string text = readTextFile(path);
  ModuleSource source;
  struct InstructionLine {
    std::size_t line = 0;
    std::string text;
  };
  std::vector<InstructionLine> instructionLines;

  std::size_t lineNumber = 0;
  std::size_t start = 0;
  while (start <= text.size()) {
    const std::size_t newline = text.find('\n', start);
    std::string raw =
        newline == std::string::npos ? text.substr(start) : text.substr(start, newline - start);
    ++lineNumber;
    if (!raw.empty() && raw.back() == '\r') raw.pop_back();
    const std::string where = path + ":" + std::to_string(lineNumber);
    const std::size_t comment = raw.find_first_of(";#");
    std::string line = comment == std::string::npos ? raw : raw.substr(0, comment);
    const std::string stripped = trim(line);
    if (!stripped.empty()) {
      if (stripped[0] == '.') {
        std::istringstream stream(stripped);
        std::string directive;
        stream >> directive;
        if (directive == ".ro") {
          std::string hex;
          if (!(stream >> hex)) fail(where + ": .ro expects hex bytes");
          auto bytes = parseHexBytes(hex, where);
          source.module.ro.insert(source.module.ro.end(), bytes.begin(), bytes.end());
        } else if (directive == ".data") {
          std::string hex;
          if (!(stream >> hex)) fail(where + ": .data expects hex bytes");
          auto bytes = parseHexBytes(hex, where);
          source.module.data.insert(source.module.data.end(), bytes.begin(), bytes.end());
        } else if (directive == ".datamem") {
          std::string value;
          std::uint64_t parsed = 0;
          if (!(stream >> value) || !parseU64(value, parsed)) {
            fail(where + ": .datamem expects unsigned integer");
          }
          source.module.dataMemorySize = parsed;
        } else if (directive == ".align") {
          std::string section;
          std::string value;
          std::uint64_t alignment = 0;
          if (!(stream >> section >> value) || !parseU64(value, alignment)) {
            fail(where + ": .align expects <section> <alignment>");
          }
          if (alignment == 0) fail(where + ": alignment must be positive");
          if (section == "code") {
            source.module.codeAlignment = alignment;
          } else if (section == "ro") {
            source.module.roAlignment = alignment;
          } else if (section == "data") {
            source.module.dataAlignment = alignment;
          } else if (section == "string") {
            source.module.stringAlignment = alignment;
          } else if (section == "symbol") {
            source.module.symbolAlignment = alignment;
          } else if (section == "reloc") {
            source.module.relocationAlignment = alignment;
          } else {
            fail(where + ": unknown .align section '" + section + "'");
          }
        } else if (directive == ".export" || directive == ".local") {
          std::string name;
          std::string sectionToken;
          std::string offsetToken;
          std::string sizeToken;
          if (!(stream >> name >> sectionToken >> offsetToken >> sizeToken)) {
            fail(where + ": " + directive + " expects <name> <section> <offset> <size>");
          }
          requireUtf8NoNul(name, where + " symbol");
          if (name.find(' ') != std::string::npos) fail(where + ": symbol name contains space");
          ZbinSymbolSpec symbol;
          symbol.name = name;
          symbol.binding = directive == ".export" ? ZbinSymbolBinding::Export : ZbinSymbolBinding::Local;
          symbol.section = parseSectionType(sectionToken, where);
          if (!parseU64(offsetToken, symbol.offset) || !parseU64(sizeToken, symbol.size)) {
            fail(where + ": invalid symbol offset/size");
          }
          source.module.symbols.push_back(std::move(symbol));
        } else if (directive == ".import") {
          std::string name;
          std::string moduleToken;
          if (!(stream >> name >> moduleToken)) fail(where + ": .import expects <name> <module|->");
          requireUtf8NoNul(name, where + " symbol");
          ZbinSymbolSpec symbol;
          symbol.name = name;
          symbol.binding = ZbinSymbolBinding::Import;
          if (moduleToken != "-" && moduleToken != "static" && moduleToken != "0") {
            requireUtf8NoNul(moduleToken, where + " module");
            symbol.module = moduleToken;
          }
          source.module.symbols.push_back(std::move(symbol));
        } else if (directive == ".reloc") {
          std::string sectionToken;
          std::string offsetToken;
          std::string symbolToken;
          std::string kindToken;
          std::string addendToken;
          if (!(stream >> sectionToken >> offsetToken >> symbolToken >> kindToken >> addendToken)) {
            fail(where + ": .reloc expects <section> <offset> <symbol> <address|relative> <addend>");
          }
          ZbinRelocationSpec relocation;
          relocation.section = parseSectionType(sectionToken, where);
          if (!parseU64(offsetToken, relocation.offset)) fail(where + ": invalid relocation offset");
          if (!parseU64(symbolToken, relocation.symbol)) fail(where + ": invalid relocation symbol index");
          if (kindToken == "address") relocation.kind = ZbinRelocationKind::Address;
          else if (kindToken == "relative") relocation.kind = ZbinRelocationKind::Relative;
          else fail(where + ": relocation kind must be address or relative");
          if (!parseI64(addendToken, relocation.addend)) fail(where + ": invalid relocation addend");
          source.module.relocations.push_back(relocation);
        } else if (directive == ".kind") {
          std::string token;
          if (!(stream >> token)) fail(where + ": .kind expects object/executable/shared/driver");
          source.kind = parseKind(token, where);
          if (*source.kind == ZbinKind::Archive) fail(where + ": archive kind is not allowed here");
        } else if (directive == ".entry") {
          std::string token;
          std::uint64_t value = 0;
          if (!(stream >> token) || !parseU64(token, value)) fail(where + ": .entry expects offset");
          source.entryOffset = value;
        } else if (directive == ".stack") {
          std::string token;
          std::uint64_t value = 0;
          if (!(stream >> token) || !parseU64(token, value)) fail(where + ": .stack expects bytes");
          source.stackBytes = value;
        } else {
          fail(where + ": unknown directive '" + directive + "'");
        }
      } else {
        instructionLines.push_back({lineNumber, stripped});
      }
    }
    if (newline == std::string::npos) break;
    start = newline + 1;
  }

  std::vector<DebugSite> sites;
  if (sitesPath.has_value()) {
    sites = loadSites(*sitesPath);
    if (sites.size() != instructionLines.size()) {
      fail("sites count " + std::to_string(sites.size()) + " does not match instruction count " +
           std::to_string(instructionLines.size()));
    }
  }

  ZbinCodeBuilder builder;
  for (std::size_t index = 0; index < instructionLines.size(); ++index) {
    const InstructionLine& item = instructionLines[index];
    const DebugSite site = sites.empty() ? DebugSite{} : sites[index];
    try {
      builder.addAsm(item.text, site);
    } catch (const Error& error) {
      fail(path + ":" + std::to_string(item.line) + ": " + error.what());
    }
  }
  if (builder.instructionCount() == 0) fail(path + ": no ZCP3 instructions");
  source.module.code = builder.instructions();
  source.module.codeSites = builder.sites();
  return source;
}

const std::vector<std::uint8_t>& codeOf(const ZbinImage& image) {
  for (const ZbinSection& section : image.sections) {
    if (section.type == static_cast<std::uint64_t>(ZbinSectionType::Code)) return section.data;
  }
  fail("ZBIN image has no CODE section");
}

std::string sidecarJson(const ZbinImage& image, const ZbinDebugMap& map) {
  const std::vector<std::uint8_t>& code = codeOf(image);
  if (map.codeBytes != static_cast<std::uint64_t>(code.size())) {
    fail("debug map codeBytes mismatch with image CODE size");
  }
  const std::string hash = formatCodeHash(code);
  requireUtf8NoNul(hash, "codeHash");
  std::ostringstream out;
  out << "{\n";
  out << "  \"schema\": \"zeros.zbin.debug/1\",\n";
  out << "  \"format\": \"ZBIN\",\n";
  out << "  \"formatVersion\": " << image.header.formatVersion << ",\n";
  out << "  \"kind\": " << image.header.kind << ",\n";
  out << "  \"kindName\": " << jsonEscape(zbinKindName(image.header.kind)) << ",\n";
  out << "  \"basePc\": " << map.basePc << ",\n";
  out << "  \"codeBytes\": " << map.codeBytes << ",\n";
  out << "  \"codeHash\": " << jsonEscape(hash) << ",\n";
  out << "  \"instructionCount\": " << map.entries.size() << ",\n";
  if (map.entries.empty()) {
    out << "  \"entries\": []\n";
  } else {
    out << "  \"entries\": [\n";
    for (std::size_t index = 0; index < map.entries.size(); ++index) {
      const ZbinDebugEntry& entry = map.entries[index];
      requireUtf8NoNul(entry.file, "debug entry file");
      requireUtf8NoNul(entry.function, "debug entry function");
      requireUtf8NoNul(entry.instructionText, "debug entry text");
      out << "    {\"instruction\": " << entry.instruction
          << ", \"codeOffset\": " << entry.codeOffset
          << ", \"pc\": " << entry.pc
          << ", \"line\": " << entry.line
          << ", \"file\": " << jsonEscape(entry.file)
          << ", \"function\": " << jsonEscape(entry.function)
          << ", \"text\": " << jsonEscape(entry.instructionText) << "}";
      if (index + 1 != map.entries.size()) out << ",";
      out << "\n";
    }
    out << "  ]\n";
  }
  out << "}\n";
  return out.str();
}

void writeDebugSidecar(const std::string& path, const ZbinImage& image, const ZbinDebugMap& map) {
  writeTextFile(path, "obr-zbin-debug 1\n" + sidecarJson(image, map));
}

std::string compactEntryJson(const ZbinDebugEntry& entry) {
  requireUtf8NoNul(entry.file, "debug entry file");
  requireUtf8NoNul(entry.function, "debug entry function");
  requireUtf8NoNul(entry.instructionText, "debug entry text");
  std::ostringstream out;
  out << "{\"pc\":" << entry.pc << ",\"instruction\":" << entry.instruction
      << ",\"codeOffset\":" << entry.codeOffset << ",\"line\":" << entry.line
      << ",\"file\":" << jsonEscape(entry.file)
      << ",\"function\":" << jsonEscape(entry.function)
      << ",\"text\":" << jsonEscape(entry.instructionText) << "}";
  return out.str();
}

std::string describeEntry(const ZbinDebugEntry& entry) {
  std::ostringstream out;
  out << "pc=" << hex16(entry.pc) << " instruction=#" << entry.instruction
      << " codeOffset=" << hex16(entry.codeOffset) << " line=" << entry.line
      << " file=" << (entry.file.empty() ? "-" : entry.file)
      << " function=" << (entry.function.empty() ? "-" : entry.function)
      << " text=" << entry.instructionText;
  return out.str();
}

std::string errorMapLine(const ZbinDebugEntry& entry) {
  const ZbinErrorLocation location{entry.pc, entry.instruction, entry.line, entry.file, entry.function};
  return formatZbinErrorLocation(location) + ": " + entry.instructionText;
}

void printUsage() {
  std::cerr
      << "usage:\n"
      << "  zbin-tool build <source.zasm> -o <out.zbin> [--kind object|executable|shared|driver]\n"
      << "                  [--entry-offset <n>] [--stack <n>] [--sites <tsv>]\n"
      << "                  [--debug <sidecar>] [--base-pc <addr>] [--json] [--quiet]\n"
      << "  zbin-tool archive [--member <name>=<path>]... [<path>]... -o <out.zla>\n"
      << "                    [--sort input|name] [--json] [--quiet]\n"
      << "  zbin-tool link <object.zlo|archive.zla>... -o <out.zbin>\n"
      << "                 [--kind executable|shared|driver] [--entry <symbol>]\n"
      << "                 [--entry-offset <n>] [--stack <n>] [--sites <tsv>]\n"
      << "                 [--debug <sidecar>] [--base-pc <addr>] [--json] [--quiet]\n"
      << "  zbin-tool debug <image.zbin> [--sites <tsv>] [--base-pc <addr>]\n"
      << "                   [--json|--text|--error-map] [--sidecar <out>]\n"
      << "                   [--pc <addr>|--line <n>|--error-at <addr>]\n";
}

int commandBuild(const std::vector<std::string>& args) {
  if (args.size() < 2) {
    printUsage();
    return 2;
  }
  const std::string sourcePath = args[1];
  std::string output;
  std::string sitesPath;
  std::string debugPath;
  std::optional<ZbinKind> cliKind;
  std::optional<std::uint64_t> cliEntryOffset;
  std::optional<std::uint64_t> cliStack;
  std::uint64_t basePc = 0;
  bool json = false;
  bool quiet = false;
  for (std::size_t index = 2; index < args.size(); ++index) {
    const std::string& arg = args[index];
    if (arg == "-o" && index + 1 < args.size()) {
      output = args[++index];
    } else if (arg == "--kind" && index + 1 < args.size()) {
      const std::string token = args[++index];
      if (token == "archive") fail("--kind archive is not allowed for build");
      cliKind = parseKind(token, "build --kind");
    } else if (arg == "--entry-offset" && index + 1 < args.size()) {
      std::uint64_t value = 0;
      if (!parseU64(args[++index], value)) fail("--entry-offset must be an unsigned integer");
      cliEntryOffset = value;
    } else if (arg == "--stack" && index + 1 < args.size()) {
      std::uint64_t value = 0;
      if (!parseU64(args[++index], value)) fail("--stack must be an unsigned integer");
      cliStack = value;
    } else if (arg == "--sites" && index + 1 < args.size()) {
      sitesPath = args[++index];
    } else if (arg == "--debug" && index + 1 < args.size()) {
      debugPath = args[++index];
    } else if (arg == "--base-pc" && index + 1 < args.size()) {
      if (!parseU64(args[++index], basePc)) fail("--base-pc must be an unsigned address");
    } else if (arg == "--json") {
      json = true;
    } else if (arg == "--quiet") {
      quiet = true;
    } else {
      fail("unknown build argument: " + arg);
    }
  }
  if (output.empty()) fail("build requires -o <out>");
  ModuleSource source = loadModuleSource(
      sourcePath, sitesPath.empty() ? std::optional<std::string>{} : std::optional<std::string>{sitesPath});
  const ZbinKind kind = cliKind.value_or(source.kind.value_or(ZbinKind::Object));
  const std::uint64_t entryOffset = cliEntryOffset.value_or(source.entryOffset.value_or(0));
  const std::uint64_t stackBytes = cliStack.value_or(source.stackBytes.value_or(0));
  ZbinProgramSpec spec;
  spec.kind = kind;
  spec.module = source.module;
  spec.entryOffset = entryOffset;
  spec.stackBytes = stackBytes;
  const std::vector<std::uint8_t> bytes = emitZbinProgram(spec);
  writeBinaryFile(output, bytes);
  const ZbinImage image = parseZbinBytes(bytes, output);
  std::size_t debugEntries = 0;
  if (!debugPath.empty()) {
    const ZbinDebugMap map = buildZbinDebugMap(image, source.module.codeSites, basePc);
    writeDebugSidecar(debugPath, image, map);
    debugEntries = map.entries.size();
  }
  if (!quiet) {
    std::ostringstream out;
    out << "{\"tool\":\"zbin-tool\",\"command\":\"build\",\"kind\":" << jsonEscape(kindName(kind))
        << ",\"formatVersion\":" << image.header.formatVersion
        << ",\"bytes\":" << bytes.size()
        << ",\"instructions\":" << source.module.code.size()
        << ",\"sections\":" << image.sections.size()
        << ",\"symbols\":" << image.symbols.size()
        << ",\"relocations\":" << image.relocations.size()
        << ",\"debugEntries\":" << debugEntries << "}\n";
    std::cout << out.str();
  }
  (void)json;
  return 0;
}

int commandArchive(const std::vector<std::string>& args) {
  if (args.size() < 2) {
    printUsage();
    return 2;
  }
  struct MemberArg {
    std::string name;
    std::string path;
  };
  std::vector<MemberArg> memberArgs;
  std::string output;
  ZbinArchiveOrder order = ZbinArchiveOrder::InputOrder;
  bool json = false;
  bool quiet = false;
  for (std::size_t index = 1; index < args.size(); ++index) {
    const std::string& arg = args[index];
    if (arg == "-o" && index + 1 < args.size()) {
      output = args[++index];
    } else if (arg == "--sort" && index + 1 < args.size()) {
      const std::string token = args[++index];
      if (token == "input") order = ZbinArchiveOrder::InputOrder;
      else if (token == "name") order = ZbinArchiveOrder::NameAscending;
      else fail("--sort must be input or name");
    } else if (arg == "--member" && index + 1 < args.size()) {
      const std::string spec = args[++index];
      const std::size_t eq = spec.find('=');
      if (eq == std::string::npos || eq == 0 || eq + 1 >= spec.size()) {
        fail("--member expects <name>=<path>");
      }
      memberArgs.push_back({spec.substr(0, eq), spec.substr(eq + 1)});
    } else if (arg == "--json") {
      json = true;
    } else if (arg == "--quiet") {
      quiet = true;
    } else if (!arg.empty() && arg[0] == '-') {
      fail("unknown archive argument: " + arg);
    } else {
      memberArgs.push_back({baseName(arg), arg});
    }
  }
  if (output.empty()) fail("archive requires -o <out>");
  if (memberArgs.empty()) fail("archive requires at least one member");
  ZbinArchiveSpec spec;
  spec.order = order;
  for (const MemberArg& item : memberArgs) {
    requireUtf8NoNul(item.name, "archive member name");
    ZbinArchiveMember member;
    member.name = item.name;
    member.object = readBinaryFile(item.path);
    spec.members.push_back(std::move(member));
  }
  const std::vector<std::uint8_t> bytes = emitZbinArchive(spec);
  writeBinaryFile(output, bytes);
  const ZbinImage image = parseZbinBytes(bytes, output);
  if (!quiet) {
    std::ostringstream out;
    out << "{\"tool\":\"zbin-tool\",\"command\":\"archive\",\"kind\":\"archive\""
        << ",\"formatVersion\":" << image.header.formatVersion
        << ",\"bytes\":" << bytes.size()
        << ",\"order\":" << jsonEscape(order == ZbinArchiveOrder::NameAscending ? "name" : "input")
        << ",\"members\":[";
    for (std::size_t index = 0; index < image.members.size(); ++index) {
      out << "{\"name\":" << jsonEscape(image.members[index].name)
          << ",\"bytes\":" << image.members[index].object.size() << "}";
      if (index + 1 != image.members.size()) out << ",";
    }
    out << "]}\n";
    std::cout << out.str();
  }
  (void)json;
  return 0;
}

int commandLink(const std::vector<std::string>& args) {
  if (args.size() < 2) {
    printUsage();
    return 2;
  }
  std::vector<std::string> inputs;
  std::string output;
  std::string entrySymbol;
  std::uint64_t entryOffset = 0;
  std::uint64_t stackBytes = 0;
  ZbinKind kind = ZbinKind::Executable;
  bool haveEntryOffset = false;
  std::string sitesPath;
  std::string debugPath;
  std::uint64_t basePc = 0;
  bool json = false;
  bool quiet = false;
  for (std::size_t index = 1; index < args.size(); ++index) {
    const std::string& arg = args[index];
    if (arg == "-o" && index + 1 < args.size()) {
      output = args[++index];
    } else if (arg == "--kind" && index + 1 < args.size()) {
      kind = parseKind(args[++index], "link --kind");
      if (kind == ZbinKind::Object || kind == ZbinKind::Archive) {
        fail("link --kind must be executable/shared/driver");
      }
    } else if (arg == "--entry" && index + 1 < args.size()) {
      entrySymbol = args[++index];
    } else if (arg == "--entry-offset" && index + 1 < args.size()) {
      if (!parseU64(args[++index], entryOffset)) fail("--entry-offset must be an unsigned integer");
      haveEntryOffset = true;
    } else if (arg == "--stack" && index + 1 < args.size()) {
      if (!parseU64(args[++index], stackBytes)) fail("--stack must be an unsigned integer");
    } else if (arg == "--sites" && index + 1 < args.size()) {
      sitesPath = args[++index];
    } else if (arg == "--debug" && index + 1 < args.size()) {
      debugPath = args[++index];
    } else if (arg == "--base-pc" && index + 1 < args.size()) {
      if (!parseU64(args[++index], basePc)) fail("--base-pc must be an unsigned address");
    } else if (arg == "--json") {
      json = true;
    } else if (arg == "--quiet") {
      quiet = true;
    } else if (!arg.empty() && arg[0] == '-') {
      fail("unknown link argument: " + arg);
    } else {
      inputs.push_back(arg);
    }
  }
  (void)haveEntryOffset;
  if (output.empty()) fail("link requires -o <out>");
  if (inputs.empty()) fail("link requires at least one object or archive input");
  ZbinLinkInput input;
  for (const std::string& path : inputs) {
    std::vector<std::uint8_t> bytes = readBinaryFile(path);
    const ZbinImage image = parseZbinBytes(bytes, path);
    if (image.header.kind == static_cast<std::uint16_t>(ZbinKind::Object)) {
      input.objects.push_back(std::move(bytes));
    } else if (image.header.kind == static_cast<std::uint16_t>(ZbinKind::Archive)) {
      input.archives.push_back(std::move(bytes));
    } else {
      fail("link input must be ZBIN object(kind=4) or archive(kind=5): " + path +
           " kind=" + std::to_string(image.header.kind));
    }
  }
  ZbinLinkOptions options;
  options.kind = kind;
  options.entrySymbol = entrySymbol;
  options.entryOffset = entryOffset;
  options.stackBytes = stackBytes;
  const ZbinLinkPlan plan = planZbinLink(input, options);
  const std::vector<std::uint8_t> bytes = emitZbinLink(input, options);
  writeBinaryFile(output, bytes);
  const ZbinImage image = parseZbinBytes(bytes, output);
  std::size_t debugEntries = 0;
  if (!debugPath.empty()) {
    std::vector<DebugSite> sites;
    if (!sitesPath.empty()) {
      sites = loadSites(sitesPath);
      if (sites.size() != plan.code.size()) {
        fail("sites count " + std::to_string(sites.size()) + " does not match instruction count " +
             std::to_string(plan.code.size()));
      }
    }
    const ZbinDebugMap map = buildZbinDebugMap(image, sites, basePc);
    writeDebugSidecar(debugPath, image, map);
    debugEntries = map.entries.size();
  }
  if (!quiet) {
    std::ostringstream out;
    out << "{\"tool\":\"zbin-tool\",\"command\":\"link\",\"kind\":"
        << jsonEscape(kindName(kind))
        << ",\"formatVersion\":" << image.header.formatVersion
        << ",\"bytes\":" << bytes.size()
        << ",\"instructions\":" << plan.code.size()
        << ",\"symbols\":" << image.symbols.size()
        << ",\"relocations\":" << image.relocations.size()
        << ",\"entryOffset\":" << plan.entryOffset
        << ",\"stackBytes\":" << plan.stackBytes
        << ",\"selectedArchiveMembers\":[";
    for (std::size_t index = 0; index < plan.selectedArchiveMembers.size(); ++index) {
      out << jsonEscape(plan.selectedArchiveMembers[index]);
      if (index + 1 != plan.selectedArchiveMembers.size()) out << ",";
    }
    out << "],\"debugEntries\":" << debugEntries << "}\n";
    std::cout << out.str();
  }
  (void)json;
  return 0;
}

int commandDebug(const std::vector<std::string>& args) {
  if (args.size() < 2) {
    printUsage();
    return 2;
  }
  const std::string imagePath = args[1];
  std::string sitesPath;
  std::string sidecarPath;
  std::uint64_t basePc = 0;
  bool json = false;
  bool text = false;
  bool errorMap = false;
  bool havePc = false;
  bool haveLine = false;
  bool haveErrorAt = false;
  std::uint64_t pc = 0;
  int line = 0;
  std::uint64_t errorAt = 0;
  for (std::size_t index = 2; index < args.size(); ++index) {
    const std::string& arg = args[index];
    if (arg == "--sites" && index + 1 < args.size()) {
      sitesPath = args[++index];
    } else if (arg == "--base-pc" && index + 1 < args.size()) {
      if (!parseU64(args[++index], basePc)) fail("--base-pc must be an unsigned address");
    } else if (arg == "--sidecar" && index + 1 < args.size()) {
      sidecarPath = args[++index];
    } else if (arg == "--json") {
      json = true;
    } else if (arg == "--text") {
      text = true;
    } else if (arg == "--error-map") {
      errorMap = true;
    } else if (arg == "--pc" && index + 1 < args.size()) {
      if (!parseU64(args[++index], pc)) fail("--pc must be an unsigned address");
      havePc = true;
    } else if (arg == "--line" && index + 1 < args.size()) {
      std::uint64_t value = 0;
      if (!parseU64(args[++index], value) || value > 2147483647ULL) {
        fail("--line must be a positive source line");
      }
      line = static_cast<int>(value);
      haveLine = true;
    } else if (arg == "--error-at" && index + 1 < args.size()) {
      if (!parseU64(args[++index], errorAt)) fail("--error-at must be an unsigned address");
      haveErrorAt = true;
    } else {
      fail("unknown debug argument: " + arg);
    }
  }
  const std::vector<std::uint8_t> bytes = readBinaryFile(imagePath);
  const ZbinImage image = parseZbinBytes(bytes, imagePath);
  std::vector<DebugSite> sites;
  if (!sitesPath.empty()) sites = loadSites(sitesPath);
  const ZbinDebugMap map = buildZbinDebugMap(image, sites, basePc);
  if (!sidecarPath.empty()) writeDebugSidecar(sidecarPath, image, map);
  if (havePc) {
    const ZbinDebugEntry& entry = zbinDebugEntryAtPc(map, pc);
    if (json) std::cout << compactEntryJson(entry) << "\n";
    else std::cout << describeEntry(entry) << "\n";
    return 0;
  }
  if (haveLine) {
    const std::optional<std::uint64_t> found = zbinDebugPcForLine(map, line);
    if (!found.has_value()) fail("no instruction for source line " + std::to_string(line));
    const ZbinDebugEntry& entry = zbinDebugEntryAtPc(map, *found);
    if (json) std::cout << compactEntryJson(entry) << "\n";
    else std::cout << "line=" << line << " " << describeEntry(entry) << "\n";
    return 0;
  }
  if (haveErrorAt) {
    const ZbinDebugEntry& entry = zbinDebugEntryAtPc(map, errorAt);
    std::cout << errorMapLine(entry) << "\n";
    return 0;
  }
  if (errorMap) {
    for (const ZbinDebugEntry& entry : map.entries) std::cout << errorMapLine(entry) << "\n";
    return 0;
  }
  if (json) {
    std::cout << sidecarJson(image, map);
    return 0;
  }
  if (text) {
    std::cout << formatZbinDebugText(map);
    return 0;
  }
  std::cout << "basePc=" << hex16(map.basePc) << " codeBytes=" << map.codeBytes
            << " codeHash=" << formatCodeHash(codeOf(image))
            << " entries=" << map.entries.size() << "\n";
  for (const ZbinDebugEntry& entry : map.entries) std::cout << describeEntry(entry) << "\n";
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
    if (command == "build") return commandBuild(args);
    if (command == "archive") return commandArchive(args);
    if (command == "link") return commandLink(args);
    if (command == "debug") return commandDebug(args);
    if (command == "-h" || command == "--help" || command == "help") {
      printUsage();
      return 0;
    }
    std::cerr << "zbin-tool: unknown command " << command << "\n";
    printUsage();
    return 2;
  } catch (const Error& error) {
    std::cerr << "zbin-tool: " << error.what() << "\n";
    return 1;
  } catch (const std::exception& error) {
    std::cerr << "zbin-tool: " << error.what() << "\n";
    return 1;
  }
}
