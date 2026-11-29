#include "Codegen.hpp"
#include "Diagnostic.hpp"
#include "codegen/Layout.hpp"
#include "Parser.hpp"
#include "Sema.hpp"
#include "image/Write.hpp"
#include "image/Native.hpp"
#include "image/Object.hpp"
#include "Utf8.hpp"

#include <filesystem>
#include <fstream>
#include <iostream>
#include <sstream>
#include <string>
#include <vector>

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

bool samePath(const std::string& left, const std::string& right) {
  std::error_code error;
  if (std::filesystem::equivalent(left, right, error)) return true;
  return left == right;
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

std::vector<obr::HeaderFile> loadHeaderFiles(const std::vector<std::string>& inputs,
                                             const std::vector<std::string>& includes,
                                             const char* argv0,
                                             const std::vector<obr::SourceFile>& sources) {
  std::vector<obr::HeaderFile> headers;
  for (const obr::SourceFile& source : sources) {
    for (const std::string& imported : source.imports) {
      bool loaded = false;
      for (const obr::HeaderFile& header : headers) {
        if (header.name == imported) loaded = true;
      }
      if (loaded) continue;
      std::string found;
      std::vector<std::string> directories;
      for (const std::string& input : inputs) directories.push_back(directoryOf(input));
      for (const std::string& include : includes) directories.push_back(include);
      for (const std::string& builtin : builtinLibraries(argv0)) directories.push_back(builtin);
      for (const std::string& directory : directories) {
        const std::string candidate = directory + "/" + imported + ".mr";
        if (!exists(candidate)) continue;
        if (!found.empty() && !samePath(found, candidate)) obr::fail("模块名对应了两个头文件 " + imported);
        found = candidate;
      }
      if (found.empty()) obr::fail("找不到 " + imported + ".mr");
      const std::string headerText = readFile(found);
      obr::SourceFile header = obr::parseSource(headerText, true);
      obr::HeaderFile file;
      file.name = imported;
      file.path = found;
      file.text = headerText;
      file.imports = header.imports;
      file.decls = std::move(header.functions);
      file.structs = std::move(header.structs);
      file.enums = std::move(header.enums);
      file.consts = std::move(header.consts);
      headers.push_back(std::move(file));
    }
  }
  return headers;
}

void usage() {
  std::cerr << "用法: obrc 文件.obr [更多.obr ...] [-I 头文件目录 ...] [-version 1|2] [-slot 核心号] [-shared] [-pie] [-zap] [-debug] -o 程序\n";
  std::cerr << "      obrc -c 文件.obr [-I ...] [-version 1|2] [-slot 核心号] [-pie|-shared|-flat] [-const-base N] [-static-base N] [-debug] [-o 文件.zlo]：只编译成一个可链接对象；布局参数只决定 CODE 里的绝对地址。\n";
  std::cerr << "      obrc -c -S 文件.obr ...：只写源/头/符号对象，跳过代码生成。\n";
  std::cerr << "      -version 缺省是 2，也是当前最高语言版本。它必须大于等于每个源文件写出的 #VERSION。\n";
  std::cerr << "      源文件没写 #VERSION 时，按这次的 -version 编译。同一个编译单元不能混用 1 和 2。\n";
  std::cerr << "      默认只写无扩展名二进制。-zap 才在旁边写文本，用来对照调试。\n";
  std::cerr << "      -debug 在二进制旁边再写 .debug 对照表。二进制与不加 -debug 时逐字节相同。\n";
  std::cerr << "      -shared 编动态库，必须 -slot 0，并且不能有 main。二进制后缀是 .zdll。\n";
  std::cerr << "      -pie 编可重定位的可执行程序，必须 -slot 0。装入时再按目标核心挪数据地址。\n";
  std::cerr << "      -flat 编任务窗口布局的程序：栈/静态/堆在窗口内，由 spawnFlat 分配窗口。\n";
  std::cerr << "      -o 以 .zap 结尾时，二进制写在去掉这个后缀的路径上。\n";
}

struct Options {
  std::vector<std::string> inputs;
  std::string output;
  std::vector<std::string> includes;
  std::vector<std::string> publicHeaders;
  int slot = 0;
  int languageVersion = 2;
  bool shared = false;
  bool pie = false;
  bool flat = false;
  bool writeZap = false;
  bool debug = false;
  bool compileOnly = false;
  bool sourceOnly = false;
  int constBase = 0;
  int staticBase = 0;
  bool constBaseSet = false;
};

Options parseOptions(int argc, char** argv) {
  Options options;
  for (int index = 1; index < argc; index += 1) {
    const std::string arg = argv[index];
    if (arg == "-shared") {
      options.shared = true;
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
        if (options.slot > 255) obr::fail("-slot 超出 255");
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
    const bool pie = options.pie;
    const bool flat = options.flat;
    const bool writeZap = options.writeZap;
    const bool debug = options.debug;
    const bool compileOnly = options.compileOnly;
    const bool sourceOnly = options.sourceOnly;
    const int constBase = options.constBase;
    const int staticBase = options.staticBase;
    const bool constBaseSet = options.constBaseSet;
    if (inputs.empty() || (output.empty() && !compileOnly)) {
      usage();
      return 2;
    }
    if (!compileOnly && staticBase != 0) {
      obr::fail("-static-base 只能和 -c 一起使用");
    }
    std::vector<obr::SourceFile> sources;
    std::vector<obr::HeaderFile> headers;
    for (const std::string& input : inputs) {
      if (fileName(input).size() < 5 || input.substr(input.size() - 4) != ".obr") {
        obr::fail("只接受 .obr 源文件 " + input);
      }
      const std::string sourceText = readFile(input);
      obr::SourceFile source = obr::parseSource(sourceText, false);
      source.path = input;
      source.text = sourceText;
      source.separate = compileOnly;
      if (!source.versionSet) {
        source.version = languageVersion;
      } else if (source.version > languageVersion) {
        obr::fail(input + " 的 #VERSION " + std::to_string(source.version) + " 高于 -version " + std::to_string(languageVersion));
      }
      sources.push_back(std::move(source));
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
        bool found = false;
        std::vector<std::string> directories;
        directories.push_back(directoryOf(source.path));
        for (const std::string& include : includes) directories.push_back(include);
        for (const std::string& builtin : builtinLibraries(argv[0])) directories.push_back(builtin);
        for (const std::string& directory : directories) {
          if (exists(directory + "/" + base + ".mr")) {
            found = true;
            break;
          }
        }
        if (found) source.imports.push_back(base);
      }
      for (const std::string& name : publicHeaders) {
        bool already = false;
        for (const std::string& imported : sources[0].imports) {
          if (imported == name) already = true;
        }
        if (!already) sources[0].imports.push_back(name);
      }
    }
    headers = loadHeaderFiles(inputs, includes, argv[0], sources);
    if (sourceOnly && !compileOnly) obr::fail("-S / --source-object 只能和 -c 一起使用");
    if (compileOnly) {
      if (inputs.size() != 1) obr::fail("-c 一次只接受一个主 .obr");
      if (writeZap) obr::fail("-zap 只在链接阶段使用");
      if (shared && slot != 0) obr::fail("动态库必须 -slot 0");
      if (pie && shared) obr::fail("动态库不要再写 -pie");
      if (pie && slot != 0) obr::fail("可重定位程序必须 -slot 0");
      if (output.empty()) {
        output = inputs[0].size() >= 4 ? inputs[0].substr(0, inputs[0].size() - 4) + ".zlo" : inputs[0] + ".zlo";
      }
    }
    if (shared && slot != 0) obr::fail("动态库必须 -slot 0");
    if (pie && shared) obr::fail("动态库不要再写 -pie");
    if (pie && slot != 0) obr::fail("可重定位程序必须 -slot 0");
    if (!compileOnly || !sourceOnly) {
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
    obr::Unit unit = obr::combine(std::move(sources), headers);
    unit.shared = shared;
    unit.pie = pie;
    unit.compileOnly = compileOnly;
    obr::check(unit);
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
    if (namedZap || writeZap) writeFile(zapPath, generated.text);
    obr::writeProgramBinary(binaryPath, generated.text, unit, debug ? &generated.sites : nullptr);
    return 0;
  } catch (const obr::Error& error) {
    std::cerr << error.what() << "\n";
    return 1;
  }
}
