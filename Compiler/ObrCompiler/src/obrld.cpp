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
#include "module/Resolve.hpp"

#include <fstream>
#include <iostream>
#include <map>
#include <set>
#include <string>
#include <vector>

namespace {

void usage() {
  std::cerr << "用法: obrld 文件.zlo|文件.zla [更多 ...] [-slot 核心号] [-shared] [-pie] [-flat] [-debug] [-zap] -o 程序\n";
  std::cerr << "      -c 编译出的 .zlo 在这里链接；-slot/-shared/-pie/-flat 只属于链接阶段。\n";
  std::cerr << "      -debug 在输出旁写 .debug；-zap 在输出旁写 ZAP 文本。\n";
  std::cerr << "      --dynamic 允许所有未解析导入；--dynamic-module 名字 只允许指定模块。\n";
  std::cerr << "      --object 对象级链接：直接拼 CODE/SYMBOLS，不重新解析源码（实验；静态导入需全部解析）。\n";
}

struct ImportRef {
  std::string name;
  std::string module;
  std::string object;
};

obr::HeaderFile toHeader(const obr::StoredHeader& stored) {
  obr::SourceFile parsed = obr::parseSource(stored.text, true);
  obr::HeaderFile header;
  header.name = stored.name;
  header.path = stored.path;
  header.text = stored.text;
  header.imports = parsed.imports;
  header.decls = std::move(parsed.functions);
  header.structs = std::move(parsed.structs);
  header.unions = std::move(parsed.unions);
  header.enums = std::move(parsed.enums);
  header.consts = std::move(parsed.consts);
  return header;
}

struct Options {
  std::vector<std::string> inputs;
  std::string output;
  std::vector<std::string> dynamicModules;
  int slot = 0;
  bool shared = false;
  bool pie = false;
  bool flat = false;
  bool debug = false;
  bool writeZap = false;
  bool objectMode = false;
  bool dynamicAll = false;
  bool help = false;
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
    if (arg == "--dynamic") {
      options.dynamicAll = true;
      continue;
    }
    if (arg == "--dynamic-module" && index + 1 < argc) {
      options.dynamicModules.push_back(argv[++index]);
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
        if (options.slot > 255) obr::fail("-slot 超出 255");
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
    if (shared && slot != 0) obr::fail("动态库必须 -slot 0");
    if (pie && shared) obr::fail("动态库不要再写 -pie");
    if (pie && slot != 0) obr::fail("可重定位程序必须 -slot 0");
    if (objectMode) {
      return obr::linkObjectInputs(inputs, output, slot, shared, pie, flat, writeZap, debug,
                                   dynamicAll, dynamicModules);
    }

    std::vector<obr::SourceFile> sources;
    std::vector<obr::HeaderFile> headers;
    std::map<std::string, obr::StoredHeader> storedHeaders;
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
      for (const obr::StoredHeader& stored : object.headers) {
        const auto found = storedHeaders.find(stored.name);
        if (found != storedHeaders.end()) {
          if (found->second.text != stored.text) obr::fail("同名头文件内容不一致 " + stored.name);
          continue;
        }
        storedHeaders[stored.name] = stored;
      }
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
    std::map<std::string, obr::HeaderFile> parsedHeaders;
    const auto importsOf = [&](const std::string& name) {
      const auto found = storedHeaders.find(name);
      if (found == storedHeaders.end()) obr::fail("对象缺少头文件 " + name);
      obr::HeaderFile header = toHeader(found->second);
      const std::vector<std::string> imports = header.imports;
      parsedHeaders.emplace(name, std::move(header));
      return imports;
    };
    std::vector<std::string> order;
    obr::collectModuleOrder(sources, importsOf, order);
    for (const std::string& name : order) headers.push_back(std::move(parsedHeaders.find(name)->second));

    if (flat) {
      obr::applyFlat();
    } else if (pie || shared) {
      obr::applyUser();
    } else {
      obr::applySlot(slot);
    }
    obr::Unit unit = obr::combine(std::move(sources), headers);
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
      zap << generated.text;
    }
    obr::writeProgramBinary(binaryPath, generated.text, unit, debug ? &generated.sites : nullptr);
    return 0;
  } catch (const obr::Error& error) {
    std::cerr << "obrld: " << error.what() << "\n";
    return 1;
  }
}
