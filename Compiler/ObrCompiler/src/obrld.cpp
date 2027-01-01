#include "Diagnostic.hpp"
#include "zcp3/Zcp3Backend.hpp"
#include "module/Resolve.hpp"
#include "protocol/ProtocolConstants.generated.hpp"

#include <iostream>
#include <iterator>
#include <limits>
#include <string>
#include <vector>

static_assert(obr::protocol::kProtocolCount == std::size(obr::protocol::kProtocolIds));
static_assert(obr::protocol::kFormatCount == std::size(obr::protocol::kFormats));
static_assert(obr::protocol::kWireCqBytes == 64);
static_assert(obr::protocol::kImageDirectoryEntryBytes == 48);

namespace {

void usage() {
  std::cerr << "用法: obrld 根对象.zlo [其他对象.zlo 或归档.zla ...] [-debug] -o 输出\n";
  std::cerr << "      输入为 ZBIN kind=4 对象和 kind=5 归档，至少一个根对象。\n";
  std::cerr << "      默认生成可执行映像；-shared 生成动态库，-driver 生成驱动。\n";
  std::cerr << "      --entry 符号 --stack 字节数（正的 16 字节倍数），-debug 合并调试侧车。\n";
  std::cerr << "      --dynamic-module 名字 限制动态导入模块，可重复；静态导入必须解析。\n";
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

struct Options {
  std::vector<std::string> inputs;
  std::string output;
  std::vector<std::string> dynamicModules;
  bool shared = false;
  bool debug = false;
  bool driver = false;
  bool dynamicAll = false;
  bool help = false;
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
    if (arg == "-debug") {
      options.debug = true;
      continue;
    }
    if (arg == "-zbin" || arg == "--zbin" || arg == "-zcp3" || arg == "--zcp3") {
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

int toolMain(int argc, char** argv) {
  try {
    Options options = parseOptions(argc, argv);
    std::vector<std::string>& inputs = options.inputs;
    std::string& output = options.output;
    std::vector<std::string>& dynamicModules = options.dynamicModules;
    const bool shared = options.shared;
    const bool driver = options.driver;
    const bool debug = options.debug;
    const bool dynamicAll = options.dynamicAll;
    if (options.help) {
      usage();
      return 0;
    }
    if (inputs.empty() || output.empty()) {
      usage();
      return 2;
    }
    if (shared && options.stackSet) obr::fail("-shared 不能指定 --stack");
    const int result = obr::linkZbinCli(inputs, output, shared, driver, debug,
                                        dynamicAll, dynamicModules, options.entrySet,
                                        options.entrySymbol, options.stackBytes);
    if (shared) {
      const std::string moduleName = options.moduleName.empty() ? moduleNameFromOutput(output) : options.moduleName;
      obr::writeModuleMetadataSidecar(output, moduleName, options.moduleVersion, options.moduleAbi);
    }
    return result;
  } catch (const obr::Error& error) {
    std::cerr << "obrld: " << error.what() << "\n";
    return 1;
  }
}
