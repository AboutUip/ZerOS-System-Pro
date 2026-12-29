#include "Sema.hpp"

#include "Diagnostic.hpp"
#include "intrinsic/Intrinsic.hpp"
#include "sema/Checker.hpp"
#include "type/Alias.hpp"
#include "type/Type.hpp"

#include <map>
#include <set>
#include <string>
#include <vector>

namespace obr {
namespace {

void markExprUsed(const Expr& expr, std::vector<Function>& functions) {
  if ((expr.kind == Expr::Kind::Call || expr.kind == Expr::Kind::VirtualCall || expr.kind == Expr::Kind::FnAddr) &&
      expr.integer >= 0 && expr.integer < static_cast<long long>(functions.size())) {
    functions[static_cast<std::size_t>(expr.integer)].used = true;
  }
  for (const Expr& child : expr.kids) markExprUsed(child, functions);
}

void markStmtUsed(const Stmt& stmt, std::vector<Function>& functions) {
  markExprUsed(stmt.expr, functions);
  for (const Stmt& child : stmt.body) markStmtUsed(child, functions);
  for (const Stmt& child : stmt.other) markStmtUsed(child, functions);
}

}  // namespace

void check(Unit& unit) {
  sema::Checker{}.run(unit);
  markUsed(unit);
}

void markUsed(Unit& unit) {
  for (Function& function : unit.functions) function.used = false;
  for (const Function& function : unit.functions) {
    for (const Stmt& stmt : function.body) markStmtUsed(stmt, unit.functions);
  }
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

bool sameSignature(const Function& left, const Function& right) { return signatureOf(left) == signatureOf(right); }

bool alreadyVisible(const Function& function, int index) {
  for (const int item : function.visible) {
    if (item == index) return true;
  }
  return false;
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
                         const std::vector<HeaderFile>& headers, bool linkMode) {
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
    if (function.imported || !function.opcode.empty()) continue;
    const SourceFile* source = nullptr;
    for (const SourceFile& item : sources) {
      if (item.path == function.origin) source = &item;
    }
    if (source == nullptr || !source->separate) continue;
    if (declares(importsBySource[source->path], function)) function.separateExport = true;
  }
  if (!linkMode) return;
  for (const HeaderFile& header : headers) {
    bool imported = false;
    for (const auto& entry : importsBySource) {
      if (entry.second.contains(header.name)) imported = true;
    }
    if (!imported) continue;
    for (const Function& decl : header.decls) {
      if (decl.isPrivate) continue;
      std::vector<Function*> candidates;
      for (Function& function : unit.functions) {
        if (function.imported || !function.opcode.empty() || function.origin.empty()) continue;
        if (!sameSignature(decl, function)) continue;
        for (const SourceFile& source : sources) {
          if (source.path == function.origin && source.separate) candidates.push_back(&function);
        }
      }
      bool marked = false;
      for (Function* candidate : candidates) {
        if (importsBySource[candidate->origin].contains(header.name)) {
          candidate->separateExport = true;
          marked = true;
        }
      }
      if (!marked && candidates.size() == 1) candidates[0]->separateExport = true;
    }
  }
}

Unit combine(std::vector<SourceFile> sources, std::vector<HeaderFile> headers, bool linkMode,
             bool allowNewFloatTypes) {
  resolveTypeAliases(sources, headers, allowNewFloatTypes);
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
  for (SourceFile& source : sources) {
    std::map<std::string, int> seen;
    for (Function& function : source.functions) {
      function.origin = source.path;
      function.module = source.moduleName;
      function.file = source.path;
      function.fromHeader = false;
      function.links = source.links;
      bindOpcode(function);
      /* 界面库里整段只有 __zap__ 的，调用处按 r1 起摆参数再贴上，不建帧。 */
      if (function.opcode.empty() && function.module == "obr.draw.ui" && function.body.size() == 1
          && function.body[0].kind == Stmt::Kind::Zap) {
        function.opcode = "library";
        function.opcodeArg0 = 1;
      }
      /* 返回类型不参与重载。参数类型或个数不同才是另一份函数。 */
      const std::string key = paramSignature(function);
      if (!seen.insert({key, 1}).second) {
        fail(source.path + ":" + std::to_string(function.line > 0 ? function.line : 1) + ": 函数重复 " + function.name);
      }
      if (!source.imports.empty()) {
        int matches = 0;
        for (const std::string& imported : source.imports) {
          const HeaderFile* header = nullptr;
          for (const HeaderFile& item : headers) {
            if (item.name == imported) header = &item;
          }
          if (header == nullptr) fail("没有头文件 " + imported);
          for (const Function& decl : header->decls) {
            if (sameSignature(decl, function)) {
              matches += 1;
              /* 头文件声明为 private 时，同签名实现也是 private（不能 export）。 */
              if (decl.isPrivate) function.isPrivate = true;
            }
          }
        }
        if (matches > 1) fail("函数头重复 " + function.name);
      }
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
      bool wanted = false;
      if (!opcode && !library) {
        for (const SourceFile& source : sources) {
          if (!source.dyn && !source.separate) continue;
          for (const std::string& imported : source.imports) {
            if (imported == header.name) wanted = true;
          }
        }
        if (!wanted) continue;
      }
      bool defined = false;
      for (const Function& function : unit.functions) {
        if (sameSignature(function, decl)) defined = true;
      }
      if (defined) {
        /* 同目录 .obr 已经有同签名函数体：不再收成内建库或指令桩。
           math 和 ui 的普通函数体直接参与编译。os/smp 在 bindOpcode 里改成贴 __zap__。
           font 以及 ui 里整段 __zap__ 的，参数从 r1 起再贴上。
           atomic 以及其余内建库仍不能再写函数体。 */
        const bool replaced = decl.name.rfind("obr::math::", 0) == 0 || decl.name.rfind("obr::os::", 0) == 0
          || decl.name.rfind("obr::smp::", 0) == 0 || decl.name.rfind("obr::font::", 0) == 0
          || decl.name.rfind("obr::ui::", 0) == 0;
        if ((opcode || library) && !replaced) {
          fail(library ? "库函数不能再写函数体 " + decl.name : "指令不能再写函数体 " + decl.name);
        }
        if (replaced && decl.name.rfind("obr::font::", 0) == 0) {
          for (Function& function : unit.functions) {
            if (!sameSignature(function, decl)) continue;
            if (function.body.size() != 1 || function.body[0].kind != Stmt::Kind::Zap) continue;
            function.opcode = "library";
            function.opcodeArg0 = 1;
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
      if (library) function.opcode = "library";
      else if (opcode) bindOpcode(function);
      else {
        function.imported = true;
        function.dynamicImport = dynamicHeaders.find(header.name) != dynamicHeaders.end();
      }
      unit.functions.push_back(std::move(function));
    }
  }
  markSeparateExports(unit, sources, headers, linkMode);
  for (std::size_t index = 0; index < unit.functions.size(); index += 1) {
    Function& function = unit.functions[index];
    for (std::size_t other = 0; other < unit.functions.size(); other += 1) {
      const Function& candidate = unit.functions[other];
      if (candidate.origin == function.origin) {
        function.visible.push_back(static_cast<int>(other));
        continue;
      }
      const SourceFile* source = nullptr;
      for (const SourceFile& item : sources) {
        if (item.path == function.origin) source = &item;
      }
      if (source == nullptr) continue;
      for (const std::string& imported : source->imports) {
        for (const HeaderFile& header : headers) {
          if (header.name != imported) continue;
          for (const Function& decl : header.decls) {
            /* M-J：private 头函数只对实现模块（source.moduleName == 模块名）可见。 */
            if (decl.isPrivate && source->moduleName != header.name) continue;
            if (sameSignature(decl, candidate) && !alreadyVisible(function, static_cast<int>(other)) && linkAllows(candidate.links, function.origin)) {
              function.visible.push_back(static_cast<int>(other));
            }
          }
        }
      }
    }
  }
  return unit;
}

}  // namespace obr
