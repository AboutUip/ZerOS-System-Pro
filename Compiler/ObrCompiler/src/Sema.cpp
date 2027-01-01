#include "Sema.hpp"

#include "Diagnostic.hpp"
#include "intrinsic/Intrinsic.hpp"
#include "sema/Checker.hpp"
#include "type/Alias.hpp"
#include "type/Type.hpp"

#include <algorithm>
#include <map>
#include <set>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace obr {
void check(Unit& unit) {
  sema::Checker{}.run(unit);
}

std::string paramSignature(const Function& function) {
  std::string text = function.name + "(";
  for (std::size_t index = 0; index < function.params.size(); index += 1) {
    if (index > 0) text += ",";
    const Param& param = function.params[index];
    /* M-C：out/ref 修饰词与 pointee 都进签名（`f(out long)` 与 `f(long)` 是两个函数）。 */
    text += typeText(param.type, param.typeName, param.alt, param.altName, param.pointee, param.volatilePointee, param.mode, param.constPointee, param.ptrDepth);
  }
  text += ")";
  return text;
}

std::string signatureOf(const Function& function) {
  return paramSignature(function) + ":" + typeText(function.ret, function.retName, function.retAlt, function.retAltName, function.retPointee, function.retVolatilePointee, ParamMode::None, function.retConstPointee, function.retPtrDepth);
}

bool sameSignature(const Function& left, const Function& right) {
  return left.name == right.name && signatureOf(left) == signatureOf(right);
}

bool linkAllows(const std::vector<std::string>& links, const std::string& caller) {
  if (links.empty()) return true;
  std::string name = caller;
  const std::size_t slash = name.find_last_of("/\\");
  if (slash != std::string::npos) name = name.substr(slash + 1);
  const std::string logical = "/" + name;
  for (const std::string& item : links) {
    if (item == "/") return true;
    if (item == logical) return true;
  }
  return false;
}

bool findClassName(const Unit& unit, const std::string& name) {
  for (const ClassDecl& decl : unit.classes) {
    if (decl.name == name) return true;
  }
  return false;
}

bool findStructName(const Unit& unit, const std::string& name) {
  for (const StructDecl& decl : unit.structs) {
    if (decl.name == name) return true;
  }
  return false;
}

bool findUnionName(const Unit& unit, const std::string& name) {
  for (const UnionDecl& decl : unit.unions) {
    if (decl.name == name) return true;
  }
  return false;
}

bool findEnumName(const Unit& unit, const std::string& name) {
  for (const EnumDecl& decl : unit.enums) {
    if (decl.name == name) return true;
  }
  return false;
}

bool findInterfaceName(const Unit& unit, const std::string& name) {
  for (const InterfaceDecl& decl : unit.interfaces) {
    if (decl.name == name) return true;
  }
  return false;
}

bool typeTaken(const Unit& unit, const std::string& name) {
  return findClassName(unit, name) || findStructName(unit, name) || findUnionName(unit, name)
    || findEnumName(unit, name) || findInterfaceName(unit, name);
}

/* 分离编译/链接时的全局符号判定。独立函数，避免把 combine 撑成巨型方法。 */
void markSeparateExports(Unit& unit, const std::vector<SourceFile>& sources,
                         const std::vector<HeaderFile>& headers) {
  if (std::none_of(sources.begin(), sources.end(),
                               [](const SourceFile& source) { return source.separate; })) return;
  auto importedHeaders = [&](const SourceFile& source) {
    std::set<std::string> modules;
    std::vector<std::string> queue = source.imports;
    for (std::size_t index = 0; index < queue.size(); index += 1) {
      const std::string name = queue[index];
      if (!modules.insert(name).second) continue;
      for (const HeaderFile& header : headers) {
        if (header.name != name) continue;
        for (const std::string& inner : header.imports) queue.push_back(inner);
      }
    }
    return modules;
  };
  auto declares = [&](const std::set<std::string>& modules, const Function& function) {
    for (const std::string& module : modules) {
      for (const HeaderFile& header : headers) {
        if (header.name != module) continue;
        for (const Function& decl : header.decls) {
          if (sameSignature(decl, function)) return true;
        }
      }
    }
    return false;
  };
  std::map<std::string, std::set<std::string>> importsBySource;
  for (const SourceFile& source : sources) importsBySource[source.path] = importedHeaders(source);
  for (Function& function : unit.functions) {
    if (function.imported || function.intrinsic) continue;
    const SourceFile* source = nullptr;
    for (const SourceFile& item : sources) {
      if (item.path == function.origin) source = &item;
    }
    if (source == nullptr || !source->separate) continue;
    if (declares(importsBySource[source->path], function)) function.separateExport = true;
  }
}

Unit combine(std::vector<SourceFile> sources, std::vector<HeaderFile> headers) {
  resolveTypeAliases(sources, headers);
  Unit unit;
  for (const HeaderFile& header : headers) {
    for (const UsingDecl& original : header.usings) {
      UsingDecl decl = original;
      if (decl.file.empty()) decl.file = header.path;
      if (decl.module.empty()) decl.module = header.name;
      unit.usings.push_back(std::move(decl));
    }
    for (const std::string& space : header.namespaces) unit.namespaces.push_back(space);
  }
  for (const SourceFile& source : sources) {
    for (const UsingDecl& original : source.usings) {
      UsingDecl decl = original;
      decl.file = source.path;
      decl.module = source.moduleName;
      unit.usings.push_back(std::move(decl));
    }
    for (const std::string& space : source.namespaces) unit.namespaces.push_back(space);
  }
  bool sawVersion1 = false;
  bool sawVersion2 = false;
  for (const SourceFile& source : sources) {
    if (source.version == 1) sawVersion1 = true;
    else if (source.version == 2) sawVersion2 = true;
    else fail("#VERSION 只接受语言版本 1 或 2");
  }
  if (sawVersion1 && sawVersion2) fail("同一个编译单元不能混用 #VERSION 1 和 #VERSION 2");
  unit.version = sawVersion2 ? 2 : 1;
  auto addConstant = [&](const ConstDecl& decl) {
    for (const ConstDecl& earlier : unit.consts) {
      if (earlier.name == decl.name) fail("常量重复 " + decl.name);
    }
    unit.consts.push_back(decl);
  };
  for (const HeaderFile& header : headers) {
    for (const ConstDecl& original : header.consts) {
      ConstDecl decl = original;
      decl.module = header.name;
      decl.fromHeader = true;
      if (decl.file.empty()) decl.file = header.path;
      addConstant(decl);
    }
  }
  for (const SourceFile& source : sources) {
    for (const InterfaceDecl& original : source.interfaces) {
      InterfaceDecl decl = original;
      decl.module = source.moduleName;
      decl.file = source.path;
      decl.fromHeader = false;
      for (Function& method : decl.methods) {
        method.module = decl.module;
        method.file = decl.file;
        method.fromHeader = false;
        if (method.scope.empty()) method.scope = decl.scope;
      }
      if (typeTaken(unit, decl.name)) fail("类型重复 " + decl.name);
      unit.interfaces.push_back(std::move(decl));
    }
    for (const InterfaceDecl& original : source.interfaceTemplates) {
      InterfaceDecl decl = original;
      decl.module = source.moduleName;
      decl.file = source.path;
      decl.fromHeader = false;
      for (Function& method : decl.methods) {
        method.module = decl.module;
        method.file = decl.file;
        method.fromHeader = false;
        if (method.scope.empty()) method.scope = decl.scope;
      }
      if (typeTaken(unit, decl.name)) fail("类型重复 " + decl.name);
      unit.interfaceTemplates.push_back(std::move(decl));
    }
    for (const ClassDecl& original : source.classes) {
      ClassDecl decl = original;
      decl.module = source.moduleName;
      decl.file = source.path;
      decl.fromHeader = false;
      if (typeTaken(unit, decl.name)) fail("类型重复 " + decl.name);
      unit.classes.push_back(std::move(decl));
    }
    for (const ClassDecl& original : source.classTemplates) {
      ClassDecl decl = original;
      decl.module = source.moduleName;
      decl.file = source.path;
      decl.fromHeader = false;
      if (typeTaken(unit, decl.name)) fail("类型重复 " + decl.name);
      unit.classTemplates.push_back(std::move(decl));
    }
    for (Function fn : source.functionTemplates) {
      fn.origin = source.path;
      fn.module = source.moduleName;
      fn.file = source.path;
      fn.fromHeader = false;
      fn.links = source.links;
      unit.functionTemplates.push_back(fn);
    }
    for (const StructDecl& original : source.structs) {
      StructDecl decl = original;
      decl.module = source.moduleName;
      decl.file = source.path;
      decl.fromHeader = false;
      if (typeTaken(unit, decl.name)) fail("类型重复 " + decl.name);
      unit.structs.push_back(std::move(decl));
    }
    for (const UnionDecl& original : source.unions) {
      UnionDecl decl = original;
      decl.module = source.moduleName;
      decl.file = source.path;
      decl.fromHeader = false;
      if (typeTaken(unit, decl.name)) fail("类型重复 " + decl.name);
      unit.unions.push_back(std::move(decl));
    }
    for (const EnumDecl& original : source.enums) {
      EnumDecl decl = original;
      decl.module = source.moduleName;
      decl.file = source.path;
      decl.fromHeader = false;
      if (typeTaken(unit, decl.name)) fail("类型重复 " + decl.name);
      unit.enums.push_back(std::move(decl));
    }
    for (const ConstDecl& original : source.consts) {
      ConstDecl decl = original;
      decl.module = source.moduleName;
      decl.file = source.path;
      decl.fromHeader = false;
      addConstant(decl);
    }
  }
  for (const HeaderFile& header : headers) {
    for (const StructDecl& original : header.structs) {
      StructDecl decl = original;
      decl.module = header.name;
      decl.fromHeader = true;
      if (decl.file.empty()) decl.file = header.path;
      if (typeTaken(unit, decl.name)) fail("类型重复 " + decl.name);
      unit.structs.push_back(std::move(decl));
    }
    for (const UnionDecl& original : header.unions) {
      UnionDecl decl = original;
      decl.module = header.name;
      decl.fromHeader = true;
      if (decl.file.empty()) decl.file = header.path;
      if (typeTaken(unit, decl.name)) fail("类型重复 " + decl.name);
      unit.unions.push_back(std::move(decl));
    }
    for (const EnumDecl& original : header.enums) {
      EnumDecl decl = original;
      decl.module = header.name;
      decl.fromHeader = true;
      if (decl.file.empty()) decl.file = header.path;
      if (typeTaken(unit, decl.name)) fail("类型重复 " + decl.name);
      unit.enums.push_back(std::move(decl));
    }
  }
  // Header matching and visibility use the same type spelling as overload
  // checks. Build the indices once, before creating any dynamic imports.
  using BySignature = std::unordered_map<std::string, std::vector<int>>;
  std::unordered_map<std::string, const HeaderFile*> headerByName;
  std::unordered_map<std::string, BySignature> declarations;
  std::unordered_set<std::string> wantedHeaders;
  for (const HeaderFile& header : headers) {
    headerByName[header.name] = &header;
    auto& index = declarations[header.name];
    for (std::size_t i = 0; i < header.decls.size(); ++i)
      index[signatureOf(header.decls[i])].push_back(static_cast<int>(i));
  }
  BySignature implementations;
  for (SourceFile& source : sources) {
    if (source.dyn || source.separate) wantedHeaders.insert(source.imports.begin(), source.imports.end());
    std::map<std::string, int> seen;
    for (Function& function : source.functions) {
      function.origin = source.path;
      function.module = source.moduleName;
      function.file = source.path;
      function.fromHeader = false;
      function.links = source.links;
      bindOpcode(function);
      /* 界面库的内联平台操作由 ZCP3 平台层按签名降级。 */
      if (!function.intrinsic && function.module == "obr.draw.ui" && function.body.size() == 1
          && function.body[0].kind == Stmt::Kind::Zap) {
        function.intrinsic = true;
      }
      /* 返回类型不参与重载。参数类型或个数不同才是另一份函数。 */
      const std::string key = paramSignature(function);
      if (!seen.insert({key, 1}).second) {
        fail(source.path + ":" + std::to_string(function.line > 0 ? function.line : 1) + ": 函数重复 " + function.name);
      }
      const auto signature = signatureOf(function);
      if (!source.imports.empty()) {
        int matches = 0;
        for (const std::string& imported : source.imports) {
          const auto header = headerByName.find(imported);
          if (header == headerByName.end()) fail("没有头文件 " + imported);
          const auto& index = declarations.at(imported);
          const auto matching = index.find(signature);
          if (matching == index.end()) continue;
          for (int i : matching->second) {
            ++matches;
            if (header->second->decls[i].isPrivate) function.isPrivate = true;
          }
        }
        if (matches > 1) fail("函数头重复 " + function.name);
      }
      implementations[signature].push_back(static_cast<int>(unit.functions.size()));
      unit.functions.push_back(std::move(function));
    }
  }
  std::set<std::string> dynamicHeaders;
  for (const SourceFile& source : sources) {
    if (!source.dyn) continue;
    std::vector<std::string> queue = source.imports;
    for (std::size_t index = 0; index < queue.size(); index += 1) {
      const std::string name = queue[index];
      if (!dynamicHeaders.insert(name).second) continue;
      for (const HeaderFile& header : headers) {
        if (header.name != name) continue;
        for (const std::string& inner : header.imports) queue.push_back(inner);
      }
    }
  }
  for (const HeaderFile& header : headers) {
    for (const Function& decl : header.decls) {
      const bool opcode = matchesOpcode(decl);
      const bool library = libraryFunction(decl);
      if (!opcode && !library && !wantedHeaders.contains(header.name)) continue;
      auto& matches = implementations[signatureOf(decl)];
      if (!matches.empty()) {
        /* 已有实现的声明只绑定一次，平台原语在调用点降级。 */
        const bool replaced = decl.name.rfind("obr::math::", 0) == 0 || decl.name.rfind("obr::os::", 0) == 0
          || decl.name.rfind("obr::smp::", 0) == 0 || decl.name.rfind("obr::font::", 0) == 0
          || decl.name.rfind("obr::ui::", 0) == 0;
        if ((opcode || library) && !replaced) {
          fail(library ? "库函数不能再写函数体 " + decl.name : "指令不能再写函数体 " + decl.name);
        }
        if (replaced && decl.name.rfind("obr::font::", 0) == 0) {
          for (int index : matches) {
            Function& function = unit.functions[index];
            if (function.body.size() != 1 || function.body[0].kind != Stmt::Kind::Zap) continue;
            function.intrinsic = true;
          }
        }
        continue;
      }
      /* M-J：private 头函数不导出（只在本模块实现里按函数头匹配使用）。
         没有函数体时也不生成导入桩——私有不跨 .zdll 边界。 */
      if (decl.isPrivate) continue;
      Function function = decl;
      function.origin = header.name;
      function.module = header.name;
      function.fromHeader = true;
      if (function.file.empty()) function.file = header.path;
      if (library) function.intrinsic = true;
      else if (opcode) bindOpcode(function);
      else {
        function.imported = true;
        function.dynamicImport = dynamicHeaders.find(header.name) != dynamicHeaders.end();
      }
      matches.push_back(static_cast<int>(unit.functions.size()));
      unit.functions.push_back(std::move(function));
    }
  }
  markSeparateExports(unit, sources, headers);
  // The caller's file, not its individual function, controls imports and
  // #LINK. Restore declaration order after gathering matching overloads.
  std::unordered_map<std::string, std::vector<int>> visibleByOrigin;
  for (std::size_t i = 0; i < unit.functions.size(); ++i)
    visibleByOrigin[unit.functions[i].origin].push_back(static_cast<int>(i));
  for (const auto& source : sources) {
    auto& visible = visibleByOrigin[source.path];
    for (const auto& imported : source.imports) {
      const auto header = headerByName.find(imported);
      if (header == headerByName.end()) continue;
      for (const auto& [signature, indices] : declarations.at(imported)) {
        if (source.moduleName != imported && std::all_of(indices.begin(), indices.end(), [&](int index) {
              return header->second->decls[index].isPrivate;
            })) continue;
        const auto matching = implementations.find(signature);
        if (matching == implementations.end()) continue;
        for (int index : matching->second) {
          const auto& candidate = unit.functions[index];
          if (candidate.origin != source.path && linkAllows(candidate.links, source.path)) visible.push_back(index);
        }
      }
    }
    std::sort(visible.begin(), visible.end());
    visible.erase(std::unique(visible.begin(), visible.end()), visible.end());
  }
  for (Function& function : unit.functions) function.visible = visibleByOrigin.at(function.origin);
  return unit;
}

}  // namespace obr
