#include "Codegen.hpp"
#include "Diagnostic.hpp"
#include "codegen/Layout.hpp"
#include "module/Resolve.hpp"
#include "Parser.hpp"
#include "Sema.hpp"
#include "image/Write.hpp"
#include "image/Native.hpp"
#include "image/Object.hpp"
#include "zcp3/Zcp3Backend.hpp"
#include "protocol/ProtocolConstants.generated.hpp"
#include "Utf8.hpp"

#include <filesystem>
#include <fstream>
#include <iostream>
#include <sstream>
#include <string>
#include <vector>

static_assert(obr::protocol::kProtocolCount == 20);
static_assert(obr::protocol::kFormatCount == 5);
static_assert(obr::protocol::kWireSqBytes == 96);
static_assert(obr::protocol::kImageHeaderBytes == 64);

namespace {

std::string readFile(const std::string& path) {
  std::ifstream input(path, std::ios::binary);
  if (!input) obr::fail("打不开 " + path);
  std::ostringstream buffer;
  buffer << input.rdbuf();
  return buffer.str();
}

void writeFile(const std::string& path, const std::string& text) {
  std::ofstream output(path, std::ios::binary);
  if (!output) obr::fail("写不出 " + path);
  output << text;
}

std::string directoryOf(const std::string& path) {
  const std::size_t slash = path.find_last_of("/\\");
  if (slash == std::string::npos) return ".";
  return path.substr(0, slash);
}

std::string fileName(const std::string& path) {
  const std::size_t slash = path.find_last_of("/\\");
  return slash == std::string::npos ? path : path.substr(slash + 1);
}

bool exists(const std::string& path) {
  std::ifstream input(path, std::ios::binary);
  return static_cast<bool>(input);
}

bool parseUnsigned(const std::string& text, uint64_t& value) {
  if (text.empty()) return false;
  uint64_t result = 0;
  for (char item : text) {
    if (item < '0' || item > '9') return false;
    const uint64_t digit = static_cast<uint64_t>(item - '0');
    if (result > (UINT64_MAX - digit) / 10u) return false;
    result = result * 10u + digit;
  }
  value = result;
  return true;
}

std::vector<std::string> builtinLibraries(const char* argv0) {
  std::vector<std::string> directories;
  std::error_code error;
  const std::filesystem::path executable = std::filesystem::absolute(argv0, error);
  if (error) return directories;
  const std::filesystem::path parent = executable.parent_path();
  directories.push_back((parent / "lib").string());
  directories.push_back((parent.parent_path() / "lib").string());
  return directories;
}

obr::SourceFile loadSource(const std::string& input, int languageVersion, bool separate) {
  if (fileName(input).size() < 5 || input.substr(input.size() - 4) != ".obr") {
    obr::fail("只接受 .obr 源文件 " + input);
  }
  const std::string sourceText = readFile(input);
  obr::SourceFile source;
  try {
    source = obr::parseSource(sourceText, false);
  } catch (const obr::Error& error) {
    obr::fail(input + ": " + error.what());
  }
  source.path = input;
  source.text = sourceText;
  source.separate = separate;
  if (!source.versionSet) {
    source.version = languageVersion;
  } else if (source.version > languageVersion) {
    obr::fail(input + " 的 #VERSION " + std::to_string(source.version) + " 高于 -version " + std::to_string(languageVersion));
  }
  return source;
}

void usage() {
  std::cerr << "用法: obrc 文件.obr [更多.obr ...] [-I 头文件目录 ...] [-version 1|2] [-slot 核心号] [-shared] [-pie] [-debug] -o 程序\n";
  std::cerr << "      默认走 ZBIN/ZCP3（64 寄存器、16 B 指令、字节指针+统一装载期重定位）；--legacy 选择旧 ZPB1/ZNB1/ZLO1 后端。\n";
  std::cerr << "      obrc -c 文件.obr [-I ...] [-version 1|2] [-slot 核心号] [-pie|-shared|-flat] [-const-base N] [-static-base N] [-debug] [-o 文件.zlo]：只编译成一个可链接对象；布局参数只决定 CODE 里的绝对地址。\n";
  std::cerr << "      obrc -c -S 文件.obr ...：只写源/头/符号对象，跳过代码生成。\n";
  std::cerr << "      -version 缺省是 2，也是当前最高语言版本。它必须大于等于每个源文件写出的 #VERSION。\n";
  std::cerr << "      源文件没写 #VERSION 时，按这次的 -version 编译。同一个编译单元不能混用 1 和 2。\n";
  std::cerr << "      默认只写无扩展名二进制；-debug 写 obr-zbin-debug 侧车。--legacy 下 -zap 才在旁边写文本对照调试。\n";
  std::cerr << "      -debug 在二进制旁边再写 .debug 对照表。二进制与不加 -debug 时逐字节相同。\n";
  std::cerr << "      -shared 编动态库（ZBIN kind=2；旧后端仍须 -slot 0 且不能有 main）。输出后缀是 .zdll。\n";
  std::cerr << "      -pie 编可重定位的可执行程序，必须 -slot 0。装入时再按目标核心挪数据地址。\n";
  std::cerr << "      -flat 编任务窗口布局的程序：栈/静态/堆在窗口内，由 spawnFlat 分配窗口。\n";
  std::cerr << "      -o 以 .zap 结尾时，二进制写在去掉这个后缀的路径上。\n";
  std::cerr << "      -zbin / -zcp3：显式选择 ZBIN/ZCP3 后端（现为默认），写 ZBIN 可执行/共享/驱动或 -c 对象；支持欧布子集见 README。\n";
  std::cerr << "      -driver / --driver：ZBIN kind=3 驱动映像，不能与 -c/-shared 同用（仅 ZBIN 后端）。\n";
  std::cerr << "      --heap-bytes N：ZBIN 堆大小（4096 倍数，1048576..536870912，默认 1048576）。\n";
  std::cerr << "      --bit-address-memory：ZBIN 系统映像按机器位地址内存语义编译（仅 ZBIN 后端）。\n";
  std::cerr << "      -legacy / --legacy：切换回旧 ZPB1/ZNB1/ZLO1 后端及其 -slot/-pie/-flat/-S/-zap 布局选项。\n";
  std::cerr << "      完整编译读取头文件旁边的同名 .manifest（只读），把 impl 列出的 .obr 并进这一次链接。zdll 至多一行相对路径，只检查路径，不装载。-c 不读这份清单。\n";
}

struct Options {
  std::vector<std::string> inputs;
  std::string output;
  std::vector<std::string> includes;
  std::vector<std::string> publicHeaders;
  int slot = 0;
  int languageVersion = 2;
  bool shared = false;
  bool driver = false;
  bool pie = false;
  bool flat = false;
  bool writeZap = false;
  bool blockLower = true;
  bool debug = false;
  bool compileOnly = false;
  bool sourceOnly = false;
  bool zbin = false;
  bool zbinRequested = false;
  bool legacy = false;
  bool guestPanic = false;
  int constBase = 0;
  int staticBase = 0;
  bool constBaseSet = false;
  uint64_t heapBytes = 1048576u;
  bool heapBytesSet = false;
  bool bitMemory = false;
  std::string moduleName;
  obr::ModuleVersion moduleVersion;
  int moduleAbi = obr::kCurrentModuleAbi;
};

std::string defaultModuleName(const std::string& output) {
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

int parseModuleAbiText(const std::string& text) {
  if (text.empty()) obr::fail("-module-abi 缺少数值");
  long long value = 0;
  for (const char ch : text) {
    if (ch < '0' || ch > '9') obr::fail("-module-abi 不是非负十进制整数");
    value = value * 10 + (ch - '0');
    if (value > obr::kCurrentModuleAbi) {
      obr::fail("-module-abi 超出当前支持的模块 ABI 0.." + std::to_string(obr::kCurrentModuleAbi));
    }
  }
  return static_cast<int>(value);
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
    if (arg == "-zap") {
      options.writeZap = true;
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
    if (arg == "-no-block-lower") {
      options.blockLower = false;
      continue;
    }
    if (arg == "--guest-panic" || arg == "-guest-panic") {
      options.guestPanic = true;
      continue;
    }
    if (arg == "--heap-bytes" && index + 1 < argc) {
      const std::string text = argv[++index];
      if (!parseUnsigned(text, options.heapBytes)) obr::fail("--heap-bytes 必须是非负十进制整数");
      options.heapBytesSet = true;
      continue;
    }
    if (arg == "--bit-address-memory") {
      options.bitMemory = true;
      continue;
    }
    if (arg == "-debug") {
      options.debug = true;
      continue;
    }
    if (arg == "-c") {
      options.compileOnly = true;
      continue;
    }
    if (arg == "-S" || arg == "--source-object") {
      options.sourceOnly = true;
      continue;
    }
    if (arg == "-o" && index + 1 < argc) {
      options.output = argv[++index];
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
      if (!obr::parseModuleVersion(text, options.moduleVersion)) {
        obr::fail("-module-version 不合法 " + text);
      }
      continue;
    }
    if (arg == "-module-abi" && index + 1 < argc) {
      options.moduleAbi = parseModuleAbiText(argv[++index]);
      continue;
    }
    if (arg == "-public-header" && index + 1 < argc) {
      options.publicHeaders.push_back(argv[++index]);
      continue;
    }
    if (arg == "-version" && index + 1 < argc) {
      const std::string text = argv[++index];
      if (text != "1" && text != "2") obr::fail("-version 只接受 1 或 2");
      options.languageVersion = text == "2" ? 2 : 1;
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
    if (arg == "-const-base" || arg == "-static-base") {
      if (index + 1 >= argc) obr::fail(arg + " 缺少数值");
      const std::string text = argv[++index];
      int value = 0;
      if (text.empty()) obr::fail(arg + " 缺少数值");
      for (char item : text) {
        if (item < '0' || item > '9') obr::fail(arg + " 只接受非负十进制");
        value = value * 10 + (item - '0');
        if (value > 1073741824) obr::fail(arg + " 超出范围");
      }
      if (arg == "-const-base") {
        options.constBase = value;
        options.constBaseSet = true;
      } else {
        options.staticBase = value;
      }
      continue;
    }
    options.inputs.push_back(arg);
  }
  return options;
}

}  // namespace

int main(int argc, char** argv) {
  if (!obr::nativeEncodeSelfCheck()) {
    std::cerr << "原生编码自检没有通过\n";
    return 1;
  }
  if (!obr::utf8LiteralSelfCheck()) {
    std::cerr << "UTF-8 字面量自检没有通过\n";
    return 1;
  }
  try {
    Options options = parseOptions(argc, argv);
    std::vector<std::string>& inputs = options.inputs;
    std::string output = options.output;
    std::vector<std::string>& includes = options.includes;
    std::vector<std::string>& publicHeaders = options.publicHeaders;
    const int slot = options.slot;
    const int languageVersion = options.languageVersion;
    const bool shared = options.shared;
    const bool driver = options.driver;
    const bool pie = options.pie;
    const bool flat = options.flat;
    const bool writeZap = options.writeZap;
    const bool blockLower = options.blockLower;
    obr::setBlockLowerEnabled(blockLower);
    const bool debug = options.debug;
    const bool compileOnly = options.compileOnly;
    const bool sourceOnly = options.sourceOnly;
    if (options.legacy && options.zbinRequested) {
      obr::fail("-legacy/--legacy 不能与 -zbin/-zcp3 同时使用");
    }
    const bool zbin = !options.legacy;
    const int constBase = options.constBase;
    const int staticBase = options.staticBase;
    const bool constBaseSet = options.constBaseSet;
    if (inputs.empty() || (output.empty() && !compileOnly)) {
      usage();
      return 2;
    }
    if (driver && !zbin) {
      obr::fail("-driver is supported only by the ZBIN/ZCP3 backend (remove --legacy)");
    }
    if (!compileOnly && staticBase != 0) {
      obr::fail("-static-base 只能和 -c 一起使用");
    }
    if ((options.heapBytesSet || options.bitMemory) && !zbin) {
      obr::fail("--heap-bytes/--bit-address-memory 只用于 ZBIN/ZCP3（去掉 --legacy）");
    }
    if (zbin) {
      if (driver && (compileOnly || shared)) obr::fail("-zbin -driver cannot be combined with -c or -shared");
      if (sourceOnly) obr::fail("-S / --source-object 只属于旧 ZLO1 对象；ZBIN 不支持（用 --legacy）");
      if (writeZap) obr::fail("-zap 是旧 ZAP 文本；ZBIN 用 -debug 写 obr-zbin-debug 侧车（用 --legacy）");
      /* `-pie`, `-flat` and `-slot 0..7` are accepted as build-command
         compatibility flags. ZBIN/ZCP3 images are loader-relocated with a
         unified frame/stack layout, so legacy slot/window address math is
         never applied and the emitted bytes stay independent of these flags. */
      if (compileOnly && shared) obr::fail("-zbin -c 只生成 kind=4 对象，不能同时写 -shared");
      if (constBaseSet || staticBase != 0) obr::fail("-const-base/-static-base 属于旧布局；ZBIN 不使用（用 --legacy）");
    }
    std::vector<obr::SourceFile> sources;
    std::vector<obr::HeaderFile> headers;
    for (const std::string& input : inputs) {
      sources.push_back(loadSource(input, languageVersion, compileOnly));
    }
    /* 分离编译时，`mm.obr` 的公开面通常就在同目录 `mm.mr`；源文件不一定自己
       `import mm`。自动把同名头加入 import 集合，否则对象不知道哪些定义要导出。 */
    if (compileOnly) {
      for (obr::SourceFile& source : sources) {
        std::string base = fileName(source.path);
        if (base.size() >= 4 && base.compare(base.size() - 4, 4, ".obr") == 0) base.resize(base.size() - 4);
        if (base.empty()) continue;
        bool already = false;
        for (const std::string& imported : source.imports) {
          if (imported == base) already = true;
        }
        if (already) continue;
        std::vector<std::string> directories;
        directories.push_back(directoryOf(source.path));
        for (const std::string& include : includes) directories.push_back(include);
        for (const std::string& builtin : builtinLibraries(argv[0])) directories.push_back(builtin);
        const std::string bare = directoryOf(source.path) + "/" + base + ".mr";
        bool covered = false;
        for (const std::string& imported : source.imports) {
          if (imported.find('.') == std::string::npos) continue;
          try {
            const std::string header = obr::resolveModuleHeader(imported, directories);
            std::error_code error;
            if (std::filesystem::equivalent(header, bare, error) && !error) covered = true;
          } catch (const std::filesystem::filesystem_error&) {
            /* 非 UTF-8 本机编码目录只影响启发式自动补头；不因此中止编译。 */
          } catch (const obr::Error&) {
            /* 多版本候选交给 loadHeaderFiles 按约束求解；这里只是自动补头启发式。 */
          }
        }
        if (covered) continue;
        bool found = false;
        const std::string wantedHeader = base + ".mr";
        for (const std::string& directory : directories) {
          /* Windows 下不比较区分大小写；读不出目录时退回其他目录/显式 import。 */
          try {
            std::error_code listError;
            for (const std::filesystem::directory_entry& entry : std::filesystem::directory_iterator(directory, listError)) {
              if (listError) break;
              if (entry.path().filename() == std::filesystem::path(wantedHeader)) {
                found = true;
                break;
              }
            }
          } catch (const std::filesystem::filesystem_error&) {
            /* 非 UTF-8 本机编码目录：跳过这个启发式目录。 */
          }
          if (found) break;
        }
        if (found) {
          source.imports.push_back(base);
          source.importConstraints.push_back(std::string());
        }
      }
      for (const std::string& name : publicHeaders) {
        bool already = false;
        for (const std::string& imported : sources[0].imports) {
          if (imported == name) already = true;
        }
        if (!already) {
          sources[0].imports.push_back(name);
          sources[0].importConstraints.push_back(std::string());
        }
      }
    }
    if (compileOnly) {
      /* -c 仍是一个主 .obr。清单里的实现留给不带 -c 的完整链接。 */
      headers = obr::loadHeaderFiles(obr::moduleSearchDirectories(inputs, includes, argv[0]), sources);
    } else {
      obr::expandManifestSources(sources, headers, includes, argv[0], [&](const std::string& path) {
        return loadSource(path, languageVersion, false);
      });
    }
    obr::assignModuleNames(sources, headers);
    if (sourceOnly && !compileOnly) obr::fail("-S / --source-object 只能和 -c 一起使用");
    if (compileOnly) {
      if (inputs.size() != 1) obr::fail("-c 一次只接受一个主 .obr");
      if (writeZap) obr::fail("-zap 只在链接阶段使用");
      if (!zbin) {
        if (shared && slot != 0) obr::fail("动态库必须 -slot 0");
        if (pie && shared) obr::fail("动态库不要再写 -pie");
        if (pie && slot != 0) obr::fail("可重定位程序必须 -slot 0");
      }
      if (output.empty()) {
        output = inputs[0].size() >= 4 ? inputs[0].substr(0, inputs[0].size() - 4) + ".zlo" : inputs[0] + ".zlo";
      }
    }
    if (!zbin) {
      if (shared && slot != 0) obr::fail("动态库必须 -slot 0");
      if (pie && shared) obr::fail("动态库不要再写 -pie");
      if (pie && slot != 0) obr::fail("可重定位程序必须 -slot 0");
    }
    if (!zbin && (!compileOnly || !sourceOnly)) {
      /* 完整编译与完整对象共用同一套布局：-flat 走任务窗口，-pie/-shared 走
         用户紧凑布局，内核仍走 -slot。源对象（-S）不生成代码，不需要布局。 */
      if (flat) {
        obr::applyFlat();
      } else if (pie || shared) {
        obr::applyUser();
      } else {
        obr::applySlot(slot);
      }
      if (compileOnly) {
        /* 对象级链接：每个对象的 static 槽和常量区先按统一基址生成；链接器
           按对象元信息把它们重排到互不重叠的切片。常量区留 64KiB 空档，
           让 kHeap 本身仍可被识别为堆基址。 */
        obr::kStatic += staticBase;
      }
      if (constBaseSet) {
        /* 全量链接也允许显式放大常量区：内核堆在常量串之前增长，
           默认 64KiB 空档会被启动期堆分配覆盖。 */
        obr::kConstBase = constBase;
        std::cerr << "[obrc] const-base=" << constBase << " kConstBase=" << obr::kConstBase
                  << " kHeap=" << obr::kHeap << "\n";
      } else if (compileOnly) {
        obr::kConstBase = 65536;
      }
    }
    const std::string objectSourceText = compileOnly ? sources[0].text : std::string();
    const std::string objectSourcePath = compileOnly ? sources[0].path : std::string();
    const int objectLanguageVersion = compileOnly ? sources[0].version : 0;
    obr::Unit unit = obr::combine(std::move(sources), headers, false, zbin);
    unit.shared = shared;
    unit.pie = pie;
    unit.compileOnly = compileOnly;
    unit.zcp3 = zbin;
    obr::check(unit);
    if (zbin) {
      if (options.guestPanic && compileOnly) obr::fail("--guest-panic 只能用于完整 ZBIN 可执行/动态库编译");
      const int result = obr::writeZcp3CompiledUnit(unit, output, compileOnly, shared, debug, options.guestPanic, driver,
                                                    options.heapBytes, options.bitMemory);
      if (shared) {
        const std::string moduleName = options.moduleName.empty() ? defaultModuleName(output) : options.moduleName;
        obr::writeModuleMetadataSidecar(output, moduleName, options.moduleVersion, options.moduleAbi);
      }
      return result;
    }
    if (options.guestPanic) obr::fail("--guest-panic 只配 ZBIN/ZCP3 使用");
    if (compileOnly) {
      if (sourceOnly) {
        /* 只供 obrld 的源码级全量重建：对象里保留源/头/符号，不跑代码生成。 */
        const obr::Generated empty;
        obr::writeObject(output, objectSourceText, objectSourcePath, objectLanguageVersion, headers, empty, unit, debug);
      } else {
        const obr::Generated generated = obr::generate(unit);
        obr::writeObject(output, objectSourceText, objectSourcePath, objectLanguageVersion, headers, generated, unit, debug);
      }
      return 0;
    }
    const obr::Generated generated = obr::generate(unit);
    const bool namedZap = output.size() >= 4 && output.compare(output.size() - 4, 4, ".zap") == 0;
    const std::string zapPath = namedZap ? output : output + ".zap";
    std::string binaryPath = namedZap ? output.substr(0, output.size() - 4) : output;
    if (shared && (binaryPath.size() < 5 || binaryPath.compare(binaryPath.size() - 5, 5, ".zdll") != 0)) {
      binaryPath += ".zdll";
    }
    if (namedZap || writeZap) writeFile(zapPath, obr::publicZap(generated.text));
    obr::writeProgramBinary(binaryPath, generated.text, unit, debug ? &generated.sites : nullptr);
    if (shared) {
      const std::string moduleName = options.moduleName.empty() ? defaultModuleName(binaryPath) : options.moduleName;
      obr::writeModuleMetadataSidecar(binaryPath, moduleName, options.moduleVersion, options.moduleAbi);
    }
    return 0;
  } catch (const obr::Error& error) {
    std::cerr << error.what() << "\n";
    return 1;
  }
}
