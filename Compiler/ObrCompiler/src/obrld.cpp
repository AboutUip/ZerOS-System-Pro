#include "Ast.hpp"
#include "Codegen.hpp"
#include "Diagnostic.hpp"
#include "Parser.hpp"
#include "Sema.hpp"
#include "codegen/Layout.hpp"
#include "image/Archive.hpp"
#include "image/Object.hpp"
#include "image/ObjectLink.hpp"
#include "image/Write.hpp"
#include "image/ZbinEmitter.hpp"
#include "zcp3/Zcp3Backend.hpp"
#include "module/Resolve.hpp"
#include "protocol/ProtocolConstants.generated.hpp"

#include <fstream>
#include <iostream>
#include <iterator>
#include <limits>
#include <map>
#include <set>
#include <sstream>
#include <string>
#include <vector>

static_assert(obr::protocol::kProtocolCount == 20);
static_assert(obr::protocol::kFormatCount == 5);
static_assert(obr::protocol::kWireCqBytes == 64);
static_assert(obr::protocol::kImageDirectoryEntryBytes == 48);

namespace {

void usage() {
  std::cerr << "用法: obrld 文件.zlo|文件.zla [更多 ...] [-slot 核心号] [-shared] [-pie] [-flat] [-debug] -o 程序\n";
  std::cerr << "      默认链 ZBIN kind=4 对象/kind=5 归档；--legacy 选择旧 ZLO1/ZLA1 链接器（可配 -zap/-slot 布局规则）。\n";
  std::cerr << "      -c 编译出的 .zlo 在这里链接；-slot/-shared/-pie/-flat 只属于链接阶段。\n";
  std::cerr << "      -debug 在输出旁写 .debug；-zap 在输出旁写 ZAP 文本。\n";
  std::cerr << "      --dynamic 允许所有未解析导入；--dynamic-module 名字 只允许指定模块。\n";
  std::cerr << "      --object 对象级链接：直接拼 CODE/SYMBOLS，不重新解析源码（实验；静态导入需全部解析）。\n";
  std::cerr << "      -zbin / -zcp3：显式选择 ZBIN/ZCP3 链接（现为默认）；-driver 产 kind=3，-shared 产 kind=2；--entry 名字/--stack 字节只用于 ZBIN。\n";
  std::cerr << "      -legacy / --legacy：切换回旧 ZLO1/ZLA1 组合链接器；旧 --object/-zap/-slot 规则只在旧后端。\n";
}

bool parseUnsigned(const std::string& text, uint64_t& value) {
  if (text.empty()) return false;
  std::size_t index = 0;
  int base = 10;
  if (text.size() >= 2 && text[0] == '0' && (text[1] == 'x' || text[1] == 'X')) {
    base = 16;
    index = 2;
  }
  if (index >= text.size()) return false;
  uint64_t result = 0;
  for (; index < text.size(); index += 1) {
    const char item = text[index];
    int digit = -1;
    if (item >= '0' && item <= '9') digit = item - '0';
    else if (base == 16 && item >= 'a' && item <= 'f') digit = item - 'a' + 10;
    else if (base == 16 && item >= 'A' && item <= 'F') digit = item - 'A' + 10;
    if (digit < 0 || digit >= base) return false;
    if (result > (std::numeric_limits<uint64_t>::max() - static_cast<uint64_t>(digit)) / static_cast<uint64_t>(base)) {
      return false;
    }
    result = result * static_cast<uint64_t>(base) + static_cast<uint64_t>(digit);
  }
  value = result;
  return true;
}

struct ImportRef {
  std::string name;
  std::string module;
  std::string object;
};

struct Options {
  std::vector<std::string> inputs;
  std::string output;
  std::vector<std::string> dynamicModules;
  std::vector<std::string> includes;
  int slot = 0;
  bool shared = false;
  bool pie = false;
  bool flat = false;
  bool debug = false;
  bool writeZap = false;
  bool objectMode = false;
  bool driver = false;
  bool dynamicAll = false;
  bool help = false;
  bool zbin = false;
  bool zbinRequested = false;
  bool legacy = false;
  bool entrySet = false;
  bool stackSet = false;
  std::string entrySymbol = "main";
  uint64_t stackBytes = 65536;
  std::string moduleName;
  obr::ModuleVersion moduleVersion;
  int moduleAbi = obr::kCurrentModuleAbi;
};

std::string moduleNameFromOutput(const std::string& output) {
  std::string name = output;
  const std::size_t slash = name.find_last_of("/\\");
  if (slash != std::string::npos) name = name.substr(slash + 1);
  const std::size_t dot = name.find_last_of('.');
  if (dot != std::string::npos && dot > 0) name.resize(dot);
  std::string clean;
  for (const char ch : name) {
    const unsigned char byte = static_cast<unsigned char>(ch);
    if ((byte >= '0' && byte <= '9') || (byte >= 'A' && byte <= 'Z') ||
        (byte >= 'a' && byte <= 'z') || byte == '_' || byte == '.') {
      clean.push_back(ch);
    } else {
      clean.push_back('_');
    }
  }
  while (!clean.empty() && (clean.front() == '.' || (clean.front() >= '0' && clean.front() <= '9'))) {
    clean.insert(clean.begin(), '_');
  }
  if (clean.empty()) clean = "module";
  return clean;
}

Options parseOptions(int argc, char** argv) {
  Options options;
  for (int index = 1; index < argc; index += 1) {
    const std::string arg = argv[index];
    if (arg == "-shared") {
      options.shared = true;
      continue;
    }
    if (arg == "-driver" || arg == "--driver") {
      options.driver = true;
      continue;
    }
    if (arg == "-pie") {
      options.pie = true;
      continue;
    }
    if (arg == "-flat") {
      options.flat = true;
      continue;
    }
    if (arg == "-debug") {
      options.debug = true;
      continue;
    }
    if (arg == "-zap") {
      options.writeZap = true;
      continue;
    }
    if (arg == "--object" || arg == "--object-link") {
      options.objectMode = true;
      continue;
    }
    if (arg == "-zbin" || arg == "-zcp3") {
      options.zbinRequested = true;
      continue;
    }
    if (arg == "-legacy" || arg == "--legacy") {
      options.legacy = true;
      continue;
    }
    if (arg == "--entry" && index + 1 < argc) {
      options.entrySymbol = argv[++index];
      options.entrySet = true;
      continue;
    }
    if (arg == "--stack" && index + 1 < argc) {
      if (!parseUnsigned(argv[++index], options.stackBytes)) obr::fail("--stack 必须是非负整数");
      options.stackSet = true;
      continue;
    }
    if (arg == "--dynamic") {
      options.dynamicAll = true;
      continue;
    }
    if (arg == "--dynamic-module" && index + 1 < argc) {
      options.dynamicModules.push_back(argv[++index]);
      continue;
    }
    if (arg == "-I" && index + 1 < argc) {
      options.includes.push_back(argv[++index]);
      continue;
    }
    if (arg == "-module-name" && index + 1 < argc) {
      options.moduleName = argv[++index];
      continue;
    }
    if (arg == "-module-version" && index + 1 < argc) {
      const std::string text = argv[++index];
      if (!obr::parseModuleVersion(text, options.moduleVersion)) obr::fail("-module-version 不合法 " + text);
      continue;
    }
    if (arg == "-module-abi" && index + 1 < argc) {
      const std::string text = argv[++index];
      if (text.empty()) obr::fail("-module-abi 缺少数值");
      long long value = 0;
      for (const char ch : text) {
        if (ch < '0' || ch > '9') obr::fail("-module-abi 不是非负十进制整数");
        value = value * 10 + (ch - '0');
        if (value > obr::kCurrentModuleAbi) {
          obr::fail("-module-abi 超出当前支持的模块 ABI 0.." + std::to_string(obr::kCurrentModuleAbi));
        }
      }
      options.moduleAbi = static_cast<int>(value);
      continue;
    }
    if (arg == "-o" && index + 1 < argc) {
      options.output = argv[++index];
      continue;
    }
    if (arg == "-slot" && index + 1 < argc) {
      const std::string text = argv[++index];
      options.slot = 0;
      if (text.empty()) obr::fail("-slot 缺少核心号");
      for (char item : text) {
        if (item < '0' || item > '9') obr::fail("-slot 不是十进制核心号");
        options.slot = options.slot * 10 + (item - '0');
        if (options.slot > obr::layout::kMaxCompilerSlot) {
          obr::fail("-slot 超出编译器核心槽上限 " + std::to_string(obr::layout::kMaxCompilerSlot));
        }
      }
      continue;
    }
    if (arg == "--help" || arg == "-h") {
      options.help = true;
      continue;
    }
    if (!arg.empty() && arg.front() == '-') obr::fail("未知选项 " + arg);
    options.inputs.push_back(arg);
  }
  return options;
}

}  // namespace

int main(int argc, char** argv) {
  try {
    Options options = parseOptions(argc, argv);
    std::vector<std::string>& inputs = options.inputs;
    std::string& output = options.output;
    std::vector<std::string>& dynamicModules = options.dynamicModules;
    const int slot = options.slot;
    const bool shared = options.shared;
    const bool driver = options.driver;
    const bool pie = options.pie;
    const bool flat = options.flat;
    const bool debug = options.debug;
    const bool writeZap = options.writeZap;
    const bool objectMode = options.objectMode;
    const bool dynamicAll = options.dynamicAll;
    if (options.help) {
      usage();
      return 0;
    }
    if (inputs.empty() || output.empty()) {
      usage();
      return 2;
    }
    if (options.legacy && options.zbinRequested) {
      obr::fail("-legacy/--legacy 不能与 -zbin/-zcp3 同时使用");
    }
    const bool zbin = !options.legacy;
    if (driver && !zbin) {
      obr::fail("-driver is supported only by the ZBIN/ZCP3 backend (remove --legacy)");
    }
    if (zbin) {
      const int result = obr::linkZbinCli(inputs, output, shared, driver, debug, writeZap, pie, flat, slot,
                                          objectMode, dynamicAll, dynamicModules, options.entrySet,
                                          options.entrySymbol, options.stackBytes);
      if (shared) {
        const std::string moduleName = options.moduleName.empty() ? moduleNameFromOutput(output) : options.moduleName;
        obr::writeModuleMetadataSidecar(output, moduleName, options.moduleVersion, options.moduleAbi);
      }
      return result;
    }
    if (shared && slot != 0) obr::fail("动态库必须 -slot 0");
    if (pie && shared) obr::fail("动态库不要再写 -pie");
    if (pie && slot != 0) obr::fail("可重定位程序必须 -slot 0");
    if (options.entrySet || options.stackSet) {
      obr::fail("--entry/--stack 只用于 ZBIN 模式");
    }
    if (objectMode) {
      return obr::linkObjectInputs(inputs, output, slot, shared, pie, flat, writeZap, debug,
                                   dynamicAll, dynamicModules);
    }

    std::vector<obr::SourceFile> sources;
    std::vector<obr::HeaderFile> headers;
    std::map<std::string, std::string> exports;
    std::vector<ImportRef> undefined;
    std::set<std::string> definedNames;
    auto addObject = [&](const std::string& label, const obr::ObjectData& object) {
      if (object.source.empty()) obr::fail(label + " 没有源单元");
      obr::SourceFile source = obr::parseSource(object.source, false);
      source.path = object.sourcePath.empty() ? label : object.sourcePath;
      source.text = object.source;
      /* 链接器最终按完整程序重建，不按单对象规则导出/内联，产物才与旧全量一致。 */
      source.separate = false;
      if (!source.versionSet) {
        source.version = object.languageVersion == 0 ? 2 : static_cast<int>(object.languageVersion);
      }
      for (const obr::Function& function : source.functions) definedNames.insert(obr::linkSymbol(function.name));
      sources.push_back(std::move(source));
      for (const obr::ObjectSymbol& symbol : object.symbols) {
        if (symbol.binding == 2) {
          undefined.push_back(ImportRef{symbol.name, symbol.module, label});
          continue;
        }
        if (symbol.binding != 1) continue;
        const auto found = exports.find(symbol.name);
        if (found != exports.end()) obr::fail("重复强符号 " + symbol.name + "（" + found->second + " / " + label + "）");
        exports[symbol.name] = label;
      }
    };
    for (const std::string& input : inputs) {
      if (input.size() >= 5 && input.compare(input.size() - 4, 4, ".zla") == 0) {
        for (const obr::ArchiveMember& member : obr::readArchive(input)) {
          const std::string label = input + "(" + member.name + ")";
          addObject(label, obr::readObjectBytes(member.data, label));
        }
        continue;
      }
      if (input.size() < 5 || input.compare(input.size() - 4, 4, ".zlo") != 0) {
        obr::fail("只接受 .zlo 或 .zla 输入 " + input);
      }
      addObject(input, obr::readObject(input));
    }
    if (!dynamicAll && !shared) {
      for (const ImportRef& item : undefined) {
        std::string base = item.name;
        const std::size_t suffix = base.find("__");
        if (suffix != std::string::npos) base.resize(suffix);
        if (definedNames.contains(item.name) || definedNames.contains(base) || exports.contains(item.name)) continue;
        bool allowed = false;
        for (const std::string& module : dynamicModules) {
          if (module == item.module) allowed = true;
        }
        if (!allowed) {
          obr::fail("未解析符号 " + item.name + "（模块 " + item.module + "，来自 " + item.object + "）");
        }
      }
    }
    /* 与 obrc 同一套顺序：先按源文件 import 收录，缺的传递依赖再插到导入者前。
       对象里仅为导出提示附带、且没有被已装载头引用的 public-header 仍不参与链接。 */
    obr::expandManifestSources(sources, headers, options.includes, argv[0], [&](const std::string& path) {
      std::ifstream input(path, std::ios::binary);
      if (!input) obr::fail("cannot open " + path);
      std::ostringstream buffer;
      buffer << input.rdbuf();
      const std::string text = buffer.str();
      obr::SourceFile source = obr::parseSource(text, false);
      source.path = path;
      source.text = text;
      source.separate = false;
      if (!source.versionSet) source.version = 2;
      return source;
    });
    obr::assignModuleNames(sources, headers);

    if (flat) {
      obr::applyFlat();
    } else if (pie || shared) {
      obr::applyUser();
    } else {
      obr::applySlot(slot);
    }
    obr::Unit unit = obr::combine(std::move(sources), headers, false, zbin);
    unit.shared = shared;
    unit.pie = pie;
    obr::check(unit);
    const obr::Generated generated = obr::generate(unit);
    if (!dynamicAll && !shared) {
      for (const obr::LinkName& item : unit.imports) {
        bool allowed = false;
        for (const std::string& module : dynamicModules) {
          if (module == item.module) allowed = true;
        }
        if (!allowed) {
          obr::fail("未解析符号 " + item.name + "（模块 " + item.module + "）");
        }
      }
    }

    const bool namedZap = output.size() >= 4 && output.compare(output.size() - 4, 4, ".zap") == 0;
    std::string binaryPath = namedZap ? output.substr(0, output.size() - 4) : output;
    const std::string zapPath = namedZap ? output : output + ".zap";
    if (shared && (binaryPath.size() < 5 || binaryPath.compare(binaryPath.size() - 5, 5, ".zdll") != 0)) {
      binaryPath += ".zdll";
    }
    if (namedZap || writeZap) {
      std::ofstream zap(zapPath, std::ios::binary);
      if (!zap) obr::fail("写不出 " + zapPath);
      zap << obr::publicZap(generated.text);
    }
    obr::writeProgramBinary(binaryPath, generated.text, unit, debug ? &generated.sites : nullptr);
    if (shared) {
      const std::string moduleName = options.moduleName.empty() ? moduleNameFromOutput(binaryPath) : options.moduleName;
      obr::writeModuleMetadataSidecar(binaryPath, moduleName, options.moduleVersion, options.moduleAbi);
    }
    return 0;
  } catch (const obr::Error& error) {
    std::cerr << "obrld: " << error.what() << "\n";
    return 1;
  }
}
