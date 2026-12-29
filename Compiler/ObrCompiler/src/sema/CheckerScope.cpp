#include "Checker.hpp"

#include "../Diagnostic.hpp"
#include "../type/Type.hpp"

#include <algorithm>
#include <map>
#include <set>
#include <string>
#include <utility>
#include <vector>

namespace obr {
namespace sema {

  namespace {

  std::pair<std::string, std::string> splitScopedName(const std::string& full) {
    const std::size_t sep = full.rfind("::");
    if (sep == std::string::npos) return {std::string(), full};
    return {full.substr(0, sep), full.substr(sep + 2)};
  }

  void addNamespacePath(std::set<std::string>& names, const std::string& path) {
    names.insert("");
    if (path.empty()) return;
    std::size_t start = 0;
    for (;;) {
      const std::size_t sep = path.find("::", start);
      if (sep == std::string::npos) {
        names.insert(path);
        break;
      }
      names.insert(path.substr(0, sep));
      start = sep + 2;
    }
  }

  std::string locatedAt(const UsingDecl& decl, const std::string& message) {
    if (!decl.file.empty()) {
      return decl.file + ":" + std::to_string(decl.line) + ": " + message;
    }
    return "line " + std::to_string(decl.line) + ": " + message;
  }

  }  // namespace

  void Checker::setScopeContext(const std::string& scope, const std::string& file,
                                const std::string& module, int line) {
    currentScope_ = scope;
    currentFile_ = file;
    currentLine_ = line;
    if (!module.empty()) currentModule_ = module;
  }

  bool Checker::builtinTypeWord(const std::string& name) {
    return name == "byte" || name == "short" || name == "int" || name == "long"
      || name == "ushort" || name == "uint" || name == "ulong" || name == "usize" || name == "isize"
      || name == "float" || name == "double" || name == "float32" || name == "long double"
      || name == "boolean" || name == "char" || name == "string" || name == "void"
      || name == "fixed" || name == "vector" || name == "complex";
  }

  [[noreturn]] void Checker::scopeFail(const std::string& message) const {
    if (prepass_ && !currentFile_.empty()) {
      fail(currentFile_ + ":" + std::to_string(currentLine_) + ": " + message);
    }
    fail(message);
  }

  std::vector<std::string> Checker::scopeChain(const std::string& scope) const {
    std::vector<std::string> chain;
    if (scope.empty()) {
      chain.push_back("");
      return chain;
    }
    std::size_t end = scope.size();
    for (;;) {
      chain.push_back(scope.substr(0, end));
      if (end == 0) break;
      const std::size_t sep = scope.rfind("::", end - 1);
      if (sep == std::string::npos) {
        chain.push_back("");
        break;
      }
      end = sep;
    }
    return chain;
  }

  bool Checker::namespaceExists(const std::string& name) const {
    return namespaceNames_.count(name) != 0;
  }

  void Checker::prepareNameScopes(Unit& unit) {
    buildScopeIndex(unit);
    buildUsingBindings(unit);
    normalizeAllScopes(unit);
    currentScope_.clear();
    currentFile_.clear();
    currentLine_ = 0;
    currentModule_.clear();
    prepass_ = false;
  }

  void Checker::buildScopeIndex(Unit& unit) {
    namespaceNames_.clear();
    namespaceNames_.insert("");
    if (declaredNamespaces_ != nullptr) {
      for (const std::string& space : *declaredNamespaces_) addNamespacePath(namespaceNames_, space);
    }
    auto addType = [&](const std::string& name, bool isPrivate, const std::string& module,
                       const std::string& file, bool fromHeader, const std::string& scope) {
      if (name.empty()) return;
      const auto parts = splitScopedName(name);
      addNamespacePath(namespaceNames_, parts.first);
      addNamespacePath(namespaceNames_, scope);
      scopeMembers_[parts.first][parts.second].types.insert(name);
      typePrivacy_[name] = {isPrivate, module};
      typeFiles_[name] = file;
      if (fromHeader) headerTypes_.insert(name);
    };
    auto addConst = [&](const std::string& name, bool isPrivate, const std::string& module,
                        const std::string& file, bool fromHeader, const std::string& scope) {
      if (name.empty()) return;
      const auto parts = splitScopedName(name);
      addNamespacePath(namespaceNames_, parts.first);
      addNamespacePath(namespaceNames_, scope);
      scopeMembers_[parts.first][parts.second].consts.insert(name);
      constPrivacy_[name] = {isPrivate, module};
      constFiles_[name] = file;
      if (fromHeader) headerConsts_.insert(name);
    };
    auto addFunction = [&](const Function& fn) {
      if (!fn.owner.empty()) return;
      if (fn.name.empty()) return;
      const auto parts = splitScopedName(fn.name);
      addNamespacePath(namespaceNames_, parts.first);
      addNamespacePath(namespaceNames_, fn.scope);
      scopeMembers_[parts.first][parts.second].functions.insert(fn.name);
      functionPrivacy_[fn.name].push_back({fn.isPrivate, fn.module});
      functionFiles_[fn.name] = fn.file;
      if (fn.fromHeader) headerFunctions_.insert(fn.name);
    };
    for (const ClassDecl& decl : unit.classes) addType(decl.name, decl.isPrivate, decl.module, decl.file, decl.fromHeader, decl.scope);
    for (const ClassDecl& decl : unit.classTemplates) addType(decl.name, decl.isPrivate, decl.module, decl.file, decl.fromHeader, decl.scope);
    for (const StructDecl& decl : unit.structs) addType(decl.name, decl.isPrivate, decl.module, decl.file, decl.fromHeader, decl.scope);
    for (const UnionDecl& decl : unit.unions) addType(decl.name, decl.isPrivate, decl.module, decl.file, decl.fromHeader, decl.scope);
    for (const EnumDecl& decl : unit.enums) addType(decl.name, decl.isPrivate, decl.module, decl.file, decl.fromHeader, decl.scope);
    for (const InterfaceDecl& decl : unit.interfaces) addType(decl.name, decl.isPrivate, decl.module, decl.file, decl.fromHeader, decl.scope);
    for (const InterfaceDecl& decl : unit.interfaceTemplates) addType(decl.name, decl.isPrivate, decl.module, decl.file, decl.fromHeader, decl.scope);
    for (const ConstDecl& decl : unit.consts) addConst(decl.name, decl.isPrivate, decl.module, decl.file, decl.fromHeader, decl.scope);
    for (const Function& fn : unit.functions) addFunction(fn);
    for (const Function& fn : unit.functionTemplates) addFunction(fn);
    if (usingDecls_ != nullptr) {
      for (const UsingDecl& decl : *usingDecls_) addNamespacePath(namespaceNames_, decl.scope);
    }
  }

  void Checker::buildUsingBindings(Unit& unit) {
    usingBindings_.clear();
    std::vector<UsingDecl> ordered;
    if (usingDecls_ != nullptr) ordered = *usingDecls_;
    std::sort(ordered.begin(), ordered.end(), [](const UsingDecl& left, const UsingDecl& right) {
      if (left.file != right.file) return left.file < right.file;
      if (left.scope != right.scope) return left.scope < right.scope;
      if (left.line != right.line) return left.line < right.line;
      if (left.namespaceImport != right.namespaceImport) return left.namespaceImport < right.namespaceImport;
      return left.target < right.target;
    });
    auto alreadyBound = [&](const UsingBinding& binding) -> bool {
      for (const UsingBinding& existing : usingBindings_) {
        if (existing.namespaceImport || binding.namespaceImport) {
          if (existing.namespaceImport == binding.namespaceImport
            && existing.file == binding.file && existing.scope == binding.scope
            && existing.target == binding.target) return true;
          continue;
        }
        if (existing.file != binding.file || existing.scope != binding.scope) continue;
        if (existing.shortName != binding.shortName) continue;
        if (existing.kind == binding.kind && existing.target == binding.target
          && existing.enumType == binding.enumType) return true;
        std::vector<std::string> candidates{existing.target, binding.target};
        std::sort(candidates.begin(), candidates.end());
        candidates.erase(std::unique(candidates.begin(), candidates.end()), candidates.end());
        std::string list;
        for (const std::string& item : candidates) {
          if (!list.empty()) list += "、";
          list += item;
        }
        UsingDecl location;
        location.file = binding.file;
        location.line = binding.line;
        fail(locatedAt(location, "using 冲突：当前作用域已用 using 引入 " + binding.shortName +
                                 "（候选 " + list + "），同一作用域同一名字只能指向一个目标"));
      }
      return false;
    };
    auto rejectPrivate = [&](const UsingDecl& decl, const std::string& target,
                             bool isPrivate, const std::string& targetModule) {
      if (isPrivate && targetModule != decl.module) {
        fail(locatedAt(decl, "using 不能引入私有声明 " + target));
      }
    };
    for (const UsingDecl& decl : ordered) {
      UsingBinding binding;
      binding.namespaceImport = decl.namespaceImport;
      binding.scope = decl.scope;
      binding.file = decl.file;
      binding.module = decl.module;
      binding.line = decl.line;
      binding.target = decl.target;
      if (decl.namespaceImport) {
        binding.kind = UsingKind::Namespace;
        if (!namespaceExists(decl.target)) {
          const bool isDeclaration = typePrivacy_.count(decl.target) != 0
            || constPrivacy_.count(decl.target) != 0
            || functionPrivacy_.count(decl.target) != 0;
          if (isDeclaration) {
            fail(locatedAt(decl, "using namespace 的目标不是命名空间 " + decl.target));
          }
          fail(locatedAt(decl, "using namespace 未知命名空间 " + decl.target));
        }
        if (alreadyBound(binding)) continue;
        usingBindings_.push_back(std::move(binding));
        continue;
      }
      const auto parts = splitScopedName(decl.target);
      const std::string& prefix = parts.first;
      const std::string& shortName = parts.second;
      binding.shortName = shortName;
      bool found = false;
      const auto spaceIt = scopeMembers_.find(prefix);
      if (spaceIt != scopeMembers_.end()) {
        const auto memberIt = spaceIt->second.find(shortName);
        if (memberIt != spaceIt->second.end()) {
          const NamespaceMember& member = memberIt->second;
          if (member.types.count(decl.target) != 0) {
            binding.kind = UsingKind::Type;
            const auto info = typePrivacy_.find(decl.target);
            if (info != typePrivacy_.end()) rejectPrivate(decl, decl.target, info->second.first, info->second.second);
            found = true;
          } else if (member.consts.count(decl.target) != 0) {
            binding.kind = UsingKind::Const;
            const auto info = constPrivacy_.find(decl.target);
            if (info != constPrivacy_.end()) rejectPrivate(decl, decl.target, info->second.first, info->second.second);
            found = true;
          } else if (member.functions.count(decl.target) != 0) {
            binding.kind = UsingKind::Function;
            const auto info = functionPrivacy_.find(decl.target);
            if (info != functionPrivacy_.end()) {
              for (const auto& entry : info->second) rejectPrivate(decl, decl.target, entry.first, entry.second);
            }
            found = true;
          }
        }
      }
      if (!found) {
        for (const EnumDecl& enumDecl : unit.enums) {
          if (enumDecl.name != prefix) continue;
          for (const EnumValue& value : enumDecl.values) {
            if (value.name != shortName) continue;
            binding.kind = UsingKind::EnumValue;
            binding.enumType = prefix;
            const auto info = typePrivacy_.find(prefix);
            if (info != typePrivacy_.end()) rejectPrivate(decl, decl.target, info->second.first, info->second.second);
            found = true;
            break;
          }
          if (found) break;
        }
      }
      if (!found) {
        if (namespaceExists(decl.target)) {
          fail(locatedAt(decl, "using 目标 " + decl.target + " 是命名空间，请写 using namespace " + decl.target + ";"));
        }
        if (namespaceExists(prefix)) {
          fail(locatedAt(decl, "using 引入失败：命名空间 " + prefix + " 中没有成员 " + shortName + "（" + decl.target + "）"));
        }
        if (typePrivacy_.count(prefix) != 0) {
          fail(locatedAt(decl, "using 只能引入命名空间成员，不能引入类型/类成员 " + decl.target));
        }
        fail(locatedAt(decl, "using 找不到声明 " + decl.target + "（命名空间 " + prefix + " 不存在）"));
      }
      if (alreadyBound(binding)) continue;
      usingBindings_.push_back(std::move(binding));
    }
  }

  std::vector<std::string> Checker::lookupNameCandidates(NameCategory category, const std::string& name) const {
    std::vector<std::string> result;
    if (name.empty()) return result;
    if (name.find("::") != std::string::npos) {
      result.push_back(name);
      return result;
    }
    const std::vector<std::string> chain = scopeChain(currentScope_);
    auto categorySet = [&](const NamespaceMember& member) -> const std::set<std::string>* {
      if (category == NameCategory::Type) return &member.types;
      if (category == NameCategory::Const) return &member.consts;
      return &member.functions;
    };
    auto headerSetPtr = [&]() -> const std::set<std::string>* {
      if (category == NameCategory::Type) return &headerTypes_;
      if (category == NameCategory::Const) return &headerConsts_;
      return &headerFunctions_;
    };
    auto fileMapPtr = [&]() -> const std::map<std::string, std::string>* {
      if (category == NameCategory::Type) return &typeFiles_;
      if (category == NameCategory::Const) return &constFiles_;
      return &functionFiles_;
    };
    /* 优先级 1：当前及外层 namespace 的显式声明（内到外）。
       文件根把本文件声明视为显式，其它头文件/导入声明留到优先级 4。 */
    for (const std::string& path : chain) {
      const auto spaceIt = scopeMembers_.find(path);
      if (spaceIt == scopeMembers_.end()) continue;
      const auto memberIt = spaceIt->second.find(name);
      if (memberIt == spaceIt->second.end()) continue;
      const std::set<std::string>& all = *categorySet(memberIt->second);
      std::vector<std::string> found;
      for (const std::string& item : all) {
        if (path.empty()) {
          const bool fromHeader = headerSetPtr()->count(item) != 0;
          if (fromHeader) {
            const auto fileIt = fileMapPtr()->find(item);
            const bool ownFile = fileIt != fileMapPtr()->end() && !fileIt->second.empty()
              && fileIt->second == currentFile_;
            if (!ownFile) continue;
          }
        }
        found.push_back(item);
      }
      std::sort(found.begin(), found.end());
      found.erase(std::unique(found.begin(), found.end()), found.end());
      if (!found.empty()) return found;
    }
    /* 优先级 2：本文件显式 using 单名引入（词法内层作用域优先）。 */
    for (const std::string& path : chain) {
      std::vector<std::string> found;
      for (const UsingBinding& binding : usingBindings_) {
        if (binding.namespaceImport || binding.file != currentFile_
          || binding.scope != path || binding.shortName != name) continue;
        bool match = false;
        if (category == NameCategory::Type) match = binding.kind == UsingKind::Type;
        else if (category == NameCategory::Const) match = binding.kind == UsingKind::Const || binding.kind == UsingKind::EnumValue;
        else match = binding.kind == UsingKind::Function;
        if (!match) continue;
        if (binding.kind == UsingKind::EnumValue) found.push_back(binding.enumType + "::" + binding.shortName);
        else found.push_back(binding.target);
      }
      std::sort(found.begin(), found.end());
      found.erase(std::unique(found.begin(), found.end()), found.end());
      if (!found.empty()) return found;
    }
    /* 优先级 3：本文件 using namespace 候选（词法链上的全部指令合并，多个不同目标交给调用方报歧义/重载决议）。 */
    {
      std::set<std::string> found;
      for (const UsingBinding& binding : usingBindings_) {
        if (!binding.namespaceImport || binding.file != currentFile_) continue;
        if (std::find(chain.begin(), chain.end(), binding.scope) == chain.end()) continue;
        const auto spaceIt = scopeMembers_.find(binding.target);
        if (spaceIt == scopeMembers_.end()) continue;
        const auto memberIt = spaceIt->second.find(name);
        if (memberIt == spaceIt->second.end()) continue;
        for (const std::string& item : *categorySet(memberIt->second)) found.insert(item);
      }
      if (!found.empty()) return std::vector<std::string>(found.begin(), found.end());
    }
    /* 优先级 4：全局/导入声明（文件根的头文件声明）。 */
    {
      const auto spaceIt = scopeMembers_.find("");
      if (spaceIt != scopeMembers_.end()) {
        const auto memberIt = spaceIt->second.find(name);
        if (memberIt != spaceIt->second.end()) {
          std::vector<std::string> found;
          const std::set<std::string>& all = *categorySet(memberIt->second);
          const std::set<std::string>& headers = *headerSetPtr();
          for (const std::string& item : all) {
            if (headers.count(item) == 0) continue;
            const auto fileIt = fileMapPtr()->find(item);
            if (fileIt != fileMapPtr()->end() && !fileIt->second.empty() && fileIt->second == currentFile_) continue;
            found.push_back(item);
          }
          std::sort(found.begin(), found.end());
          found.erase(std::unique(found.begin(), found.end()), found.end());
          if (!found.empty()) return found;
        }
      }
    }
    return result;
  }

  std::string Checker::normalizeTypeDesc(const std::string& desc, const std::set<std::string>& params) {
    if (desc.empty()) return desc;
    if (desc.rfind("out ", 0) == 0) return "out " + normalizeTypeDesc(desc.substr(4), params);
    if (desc.rfind("ref ", 0) == 0) return "ref " + normalizeTypeDesc(desc.substr(4), params);
    {
      std::string rest = desc;
      bool isConst = false;
      bool isVolatile = false;
      for (;;) {
        if (rest.rfind("const ", 0) == 0) { isConst = true; rest = rest.substr(6); continue; }
        if (rest.rfind("volatile ", 0) == 0) { isVolatile = true; rest = rest.substr(9); continue; }
        break;
      }
      if (isConst || isVolatile) {
        const std::string prefix = isConst && isVolatile ? "const volatile "
          : (isConst ? "const " : "volatile ");
        return prefix + normalizeTypeDesc(rest, params);
      }
    }
    if (fnTypeText(desc) || closureTypeText(desc)) {
      std::vector<std::string> fnParams;
      std::string ret;
      if (!fnTypeParts(desc, fnParams, ret)) return desc;
      const bool fails = fnTypeFails(desc);
      const bool closure = closureTypeText(desc);
      std::string out = fails ? "@Fails " : "";
      out += closure ? "closure(" : "fn(";
      for (std::size_t index = 0; index < fnParams.size(); index += 1) {
        if (index > 0) out += ",";
        std::string rest;
        const ParamMode mode = fnParamMode(fnParams[index], rest);
        if (mode == ParamMode::Out) out += "out ";
        else if (mode == ParamMode::Ref) out += "ref ";
        out += normalizeTypeDesc(rest, params);
      }
      out += "):";
      out += normalizeTypeDesc(ret, params);
      return out;
    }
    for (const std::string& word : {std::string("array["), std::string("list["), std::string("set["), std::string("span[")}) {
      if (desc.rfind(word, 0) == 0 && desc.back() == ']') {
        const std::string inner = desc.substr(word.size(), desc.size() - word.size() - 1);
        if (word == "array[") {
          std::vector<std::string> parts;
          splitTop(inner, parts);
          if (parts.size() == 2) {
            long long count = 0;
            if (positiveIntText(parts[1], count)) {
              return fixedArrayText(normalizeTypeDesc(parts[0], params), count);
            }
          }
        }
        return word + normalizeTypeDesc(inner, params) + "]";
      }
    }
    if (desc.rfind("map[", 0) == 0 && desc.back() == ']') {
      std::vector<std::string> parts;
      splitTop(desc.substr(4, desc.size() - 5), parts);
      if (parts.size() == 2) {
        return "map[" + normalizeTypeDesc(parts[0], params) + "," + normalizeTypeDesc(parts[1], params) + "]";
      }
    }
    if (desc.size() > 1 && desc.back() == '*') {
      return normalizeTypeDesc(desc.substr(0, desc.size() - 1), params) + "*";
    }
    {
      int frac = 0;
      if (splitFixedTypeText(desc, frac)) return fixedTypeText(frac);
      std::string velem;
      long long vcount = 0;
      if (splitVectorTypeText(desc, velem, vcount)) {
        return vectorTypeText(normalizeTypeDesc(velem, params), vcount);
      }
      std::string sbase;
      std::vector<std::string> sargs;
      if (splitSyntheticTypeText(desc, sbase, sargs) && sbase == "complex") {
        std::string out = "complex<";
        for (std::size_t index = 0; index < sargs.size(); index += 1) {
          if (index > 0) out += ",";
          out += normalizeTypeDesc(sargs[index], params);
        }
        return out + ">";
      }
    }
    return normalizeNamedTypeText(desc, params);
  }

  std::string Checker::normalizeNamedTypeText(const std::string& text, const std::set<std::string>& params) {
    if (text.empty()) return text;
    std::string base;
    std::vector<std::string> args;
    if (splitGenericText(text, base, args)) {
      std::string resolvedBase = base;
      if (base.find("::") == std::string::npos && params.count(base) == 0 && !builtinTypeWord(base)) {
        const std::vector<std::string> candidates = lookupNameCandidates(NameCategory::Type, base);
        if (candidates.size() > 1) {
          std::string list;
          for (const std::string& item : candidates) {
            if (!list.empty()) list += "、";
            list += item;
          }
          scopeFail("类型名 " + base + " 有歧义：候选 " + list);
        }
        if (candidates.size() == 1) resolvedBase = candidates[0];
      }
      std::string out = resolvedBase + "<";
      for (std::size_t index = 0; index < args.size(); index += 1) {
        if (index > 0) out += ",";
        out += normalizeTypeDesc(args[index], params);
      }
      return out + ">";
    }
    if (text.find("::") != std::string::npos) return text;
    if (params.count(text) != 0 || builtinTypeWord(text)) return text;
    const std::vector<std::string> candidates = lookupNameCandidates(NameCategory::Type, text);
    if (candidates.size() > 1) {
      std::string list;
      for (const std::string& item : candidates) {
        if (!list.empty()) list += "、";
        list += item;
      }
      scopeFail("类型名 " + text + " 有歧义：候选 " + list);
    }
    if (candidates.size() == 1) return candidates[0];
    return text;
  }

  void Checker::normalizeTypeFields(TypeKind& kind, TypeKind& pointee, TypeKind& alt,
                                    std::string& typeName, std::string& altName,
                                    const std::set<std::string>& params) {
    (void)pointee;
    if (typeName.empty()) return;
    if (kind == TypeKind::Array || kind == TypeKind::FixedArray || kind == TypeKind::List
      || kind == TypeKind::Set || kind == TypeKind::Span || kind == TypeKind::Map
      || kind == TypeKind::Fixed || kind == TypeKind::Vector) {
      typeName = normalizeTypeDesc(typeName, params);
      if (kind == TypeKind::Map && !altName.empty()) altName = normalizeTypeDesc(altName, params);
      return;
    }
    if (kind == TypeKind::Fn || kind == TypeKind::Closure) {
      typeName = normalizeTypeDesc(typeName, params);
      return;
    }
    if (typeName.rfind("const ", 0) == 0 || typeName.rfind("volatile ", 0) == 0) {
      typeName = normalizeTypeDesc(typeName, params);
      return;
    }
    if (typeName.size() > 1 && typeName.back() == '*') {
      typeName = normalizeTypeDesc(typeName, params);
    } else {
      typeName = normalizeNamedTypeText(typeName, params);
    }
    if (!altName.empty()) {
      if (alt == TypeKind::Array || alt == TypeKind::FixedArray || alt == TypeKind::List || alt == TypeKind::Set
        || alt == TypeKind::Map || alt == TypeKind::Span) {
        altName = normalizeTypeDesc(altName, params);
      }
    }
  }

  void Checker::normalizeExpr(Expr& expr, const std::set<std::string>& params) {
    normalizeTypeFields(expr.type, expr.pointee, expr.alt, expr.typeName, expr.altName, params);
    if (expr.kind == Expr::Kind::New && expr.integer != -6 && !expr.text.empty()) {
      expr.text = normalizeNamedTypeText(expr.text, params);
    } else if (expr.kind == Expr::Kind::StructLiteral && !expr.text.empty()) {
      expr.text = normalizeNamedTypeText(expr.text, params);
    } else if (expr.kind == Expr::Kind::Call && expr.text.find('<') != std::string::npos) {
      std::string base;
      std::vector<std::string> args;
      if (splitGenericText(expr.text, base, args)) {
        if (expr.integer == 0 && base.find("::") == std::string::npos
          && params.count(base) == 0 && !builtinTypeWord(base)) {
          const std::vector<std::string> candidates = lookupNameCandidates(NameCategory::Function, base);
          if (candidates.size() > 1) {
            std::string list;
            for (const std::string& item : candidates) {
              if (!list.empty()) list += "、";
              list += item;
            }
            scopeFail("泛型调用 " + base + " 有歧义：候选 " + list);
          }
          if (candidates.size() == 1) base = candidates[0];
        }
        std::string out = base + "<";
        for (std::size_t index = 0; index < args.size(); index += 1) {
          if (index > 0) out += ",";
          out += normalizeTypeDesc(args[index], params);
        }
        expr.text = out + ">";
      }
    }
    if (expr.kind == Expr::Kind::Lambda && expr.lambda != nullptr) {
      const int savedLine = currentLine_;
      if (expr.lambda->line > 0) currentLine_ = expr.lambda->line;
      for (Param& param : expr.lambda->params) {
        normalizeTypeFields(param.type, param.pointee, param.alt, param.typeName, param.altName, params);
      }
      normalizeTypeFields(expr.lambda->ret, expr.lambda->retPointee, expr.lambda->retAlt,
                          expr.lambda->retName, expr.lambda->retAltName, params);
      for (Stmt& stmt : expr.lambda->body) normalizeStmt(stmt, params);
      for (Expr& capture : expr.lambda->captureExprs) normalizeExpr(capture, params);
      currentLine_ = savedLine;
    }
    for (Expr& kid : expr.kids) normalizeExpr(kid, params);
  }

  void Checker::normalizeStmt(Stmt& stmt, const std::set<std::string>& params) {
    const int savedLine = currentLine_;
    if (stmt.line > 0) currentLine_ = stmt.line;
    normalizeTypeFields(stmt.type, stmt.pointee, stmt.alt, stmt.typeName, stmt.altName, params);
    normalizeExpr(stmt.expr, params);
    for (Stmt& inner : stmt.body) normalizeStmt(inner, params);
    for (Stmt& inner : stmt.other) normalizeStmt(inner, params);
    currentLine_ = savedLine;
  }

  void Checker::normalizeFunctionTypes(Function& fn, const std::set<std::string>& params) {
    std::set<std::string> all = params;
    for (const std::string& param : fn.typeParams) all.insert(param);
    const auto ownerParams = templateTypeParams_.find(fn.owner);
    if (ownerParams != templateTypeParams_.end()) {
      all.insert(ownerParams->second.begin(), ownerParams->second.end());
    }
    normalizeTypeFields(fn.ret, fn.retPointee, fn.retAlt, fn.retName, fn.retAltName, all);
    for (Param& param : fn.params) {
      normalizeTypeFields(param.type, param.pointee, param.alt, param.typeName, param.altName, all);
    }
    for (std::string& bound : fn.typeParamBounds) bound = normalizeNamedTypeText(bound, all);
    for (std::string& friendName : fn.friends) friendName = normalizeNamedTypeText(friendName, all);
    for (Stmt& stmt : fn.body) normalizeStmt(stmt, all);
  }

  void Checker::normalizeAllScopes(Unit& unit) {
    templateTypeParams_.clear();
    for (const ClassDecl& decl : unit.classTemplates) {
      std::set<std::string> params(decl.typeParams.begin(), decl.typeParams.end());
      templateTypeParams_[decl.name] = params;
    }
    for (const InterfaceDecl& decl : unit.interfaceTemplates) {
      std::set<std::string> params(decl.typeParams.begin(), decl.typeParams.end());
      templateTypeParams_[decl.name] = params;
    }
    prepass_ = true;
    auto moduleOf = [](const std::string& module) { return module; };
    for (ClassDecl& decl : unit.classes) {
      setScopeContext(decl.scope, decl.file, moduleOf(decl.module), decl.line);
      std::set<std::string> params(decl.typeParams.begin(), decl.typeParams.end());
      if (!decl.base.empty()) decl.base = normalizeNamedTypeText(decl.base, params);
      for (std::string& iface : decl.interfaces) iface = normalizeNamedTypeText(iface, params);
      for (std::string& bound : decl.typeParamBounds) bound = normalizeNamedTypeText(bound, params);
      for (std::string& friendName : decl.friends) friendName = normalizeNamedTypeText(friendName, params);
      for (Field& field : decl.fields) {
        normalizeTypeFields(field.type, field.pointee, field.alt, field.typeName, field.altName, params);
        for (std::string& friendName : field.friends) friendName = normalizeNamedTypeText(friendName, params);
      }
    }
    for (ClassDecl& decl : unit.classTemplates) {
      setScopeContext(decl.scope, decl.file, moduleOf(decl.module), decl.line);
      std::set<std::string> params(decl.typeParams.begin(), decl.typeParams.end());
      if (!decl.base.empty()) decl.base = normalizeNamedTypeText(decl.base, params);
      for (std::string& iface : decl.interfaces) iface = normalizeNamedTypeText(iface, params);
      for (std::string& bound : decl.typeParamBounds) bound = normalizeNamedTypeText(bound, params);
      for (std::string& friendName : decl.friends) friendName = normalizeNamedTypeText(friendName, params);
      for (Field& field : decl.fields) {
        normalizeTypeFields(field.type, field.pointee, field.alt, field.typeName, field.altName, params);
        for (std::string& friendName : field.friends) friendName = normalizeNamedTypeText(friendName, params);
      }
    }
    for (StructDecl& decl : unit.structs) {
      setScopeContext(decl.scope, decl.file, moduleOf(decl.module), decl.line);
      for (Field& field : decl.fields) {
        normalizeTypeFields(field.type, field.pointee, field.alt, field.typeName, field.altName, {});
        for (std::string& friendName : field.friends) friendName = normalizeNamedTypeText(friendName, {});
      }
    }
    for (UnionDecl& decl : unit.unions) {
      setScopeContext(decl.scope, decl.file, moduleOf(decl.module), decl.line);
      for (Field& field : decl.fields) {
        normalizeTypeFields(field.type, field.pointee, field.alt, field.typeName, field.altName, {});
      }
    }
    for (EnumDecl& decl : unit.enums) {
      setScopeContext(decl.scope, decl.file, moduleOf(decl.module), decl.line);
      for (EnumValue& value : decl.values) {
        if (value.hasInit) normalizeExpr(value.init, {});
      }
    }
    for (ConstDecl& decl : unit.consts) {
      setScopeContext(decl.scope, decl.file, moduleOf(decl.module), decl.line);
      normalizeTypeFields(decl.type, decl.pointee, decl.alt, decl.typeName, decl.altName, {});
      normalizeExpr(decl.expr, {});
    }
    for (Function& fn : unit.functions) {
      setScopeContext(fn.scope, fn.file, moduleOf(fn.module), fn.line);
      normalizeFunctionTypes(fn, {});
    }
    for (Function& fn : unit.functionTemplates) {
      setScopeContext(fn.scope, fn.file, moduleOf(fn.module), fn.line);
      normalizeFunctionTypes(fn, {});
    }
    auto normalizeInterface = [&](InterfaceDecl& decl) {
      setScopeContext(decl.scope, decl.file, moduleOf(decl.module), decl.line);
      std::set<std::string> params(decl.typeParams.begin(), decl.typeParams.end());
      for (std::string& bound : decl.typeParamBounds) bound = normalizeNamedTypeText(bound, params);
      for (Function& method : decl.methods) {
        setScopeContext(method.scope.empty() ? decl.scope : method.scope,
                        method.file.empty() ? decl.file : method.file,
                        method.module.empty() ? decl.module : method.module,
                        method.line > 0 ? method.line : decl.line);
        normalizeFunctionTypes(method, params);
      }
    };
    for (InterfaceDecl& decl : unit.interfaces) normalizeInterface(decl);
    for (InterfaceDecl& decl : unit.interfaceTemplates) normalizeInterface(decl);
    prepass_ = false;
  }

}  // namespace sema
}  // namespace obr
