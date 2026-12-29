#include "Alias.hpp"

#include "../Diagnostic.hpp"
#include "Type.hpp"

#include <algorithm>
#include <cctype>
#include <map>
#include <set>
#include <string>
#include <utility>
#include <vector>

namespace obr {
namespace {

struct TypeDesc {
  TypeKind kind = TypeKind::None;
  TypeKind pointee = TypeKind::None;
  int ptrDepth = 0;
  TypeKind alt = TypeKind::None;
  std::string typeName;
  std::string altName;
  bool volatilePointee = false;
  bool constPointee = false;
};

struct AliasInfo {
  TypeAliasDecl decl;
  std::string file;
  int line = 0;
  std::string module;
  bool fromHeader = false;
  bool resolving = false;
  bool resolved = false;
  std::string resolvedDesc;
};

struct Context {
  std::string scope;
  std::string file;
  std::string module;
  int line = 0;
  std::set<std::string> params;
};

bool builtinName(const std::string& name) {
  return name == "byte" || name == "short" || name == "int" || name == "long"
    || name == "ushort" || name == "uint" || name == "ulong" || name == "usize" || name == "isize"
    || name == "float" || name == "double" || name == "float32" || name == "long double"
    || name == "boolean" || name == "char" || name == "string" || name == "void";
}

TypeKind builtinKind(const std::string& name) {
  if (name == "byte") return TypeKind::Byte;
  if (name == "short") return TypeKind::Short;
  if (name == "int") return TypeKind::Int;
  if (name == "long" || name == "isize") return TypeKind::Long;
  if (name == "ushort") return TypeKind::UShort;
  if (name == "uint") return TypeKind::UInt;
  if (name == "ulong" || name == "usize") return TypeKind::ULong;
  if (name == "float") return TypeKind::Float;
  if (name == "double") return TypeKind::Double;
  if (name == "float32") return TypeKind::Float32;
  if (name == "long double") return TypeKind::LongDouble;
  if (name == "boolean") return TypeKind::Boolean;
  if (name == "char") return TypeKind::Char;
  if (name == "string") return TypeKind::String;
  if (name == "void") return TypeKind::Void;
  return TypeKind::None;
}

std::string typeDescText(const TypeDesc& type) {
  if (type.kind == TypeKind::Array) return "array[" + type.typeName + "]";
  if (type.kind == TypeKind::FixedArray || type.kind == TypeKind::Fixed || type.kind == TypeKind::Vector) return type.typeName;
  if (type.kind == TypeKind::List) return "list[" + type.typeName + "]";
  if (type.kind == TypeKind::Set) return "set[" + type.typeName + "]";
  if (type.kind == TypeKind::Map) return "map[" + type.typeName + "," + type.altName + "]";
  if (type.kind == TypeKind::Span) return "span[" + type.typeName + "]";
  if (type.kind == TypeKind::Fn || type.kind == TypeKind::Closure) return type.typeName;
  if (type.kind == TypeKind::Ptr) {
    const int depth = type.ptrDepth > 1 ? type.ptrDepth : 1;
    const std::string stars(static_cast<std::size_t>(depth), '*');
    std::string text;
    if (!type.typeName.empty() && (type.pointee == TypeKind::Void || type.pointee == TypeKind::None)) {
      text = type.typeName + stars;
    } else {
      text = std::string(nameOf(type.pointee)) + stars;
    }
    if (type.constPointee && type.volatilePointee) return "const volatile " + text;
    if (type.constPointee) return "const " + text;
    return type.volatilePointee ? "volatile " + text : text;
  }
  if (type.kind == TypeKind::None) return type.typeName;
  if (type.kind == TypeKind::Struct || type.kind == TypeKind::Union || type.kind == TypeKind::Interface) {
    return type.typeName.empty() ? std::string(nameOf(type.kind)) : type.typeName;
  }
  return nameOf(type.kind);
}

TypeDesc fieldsToDesc(TypeKind kind, TypeKind pointee, int ptrDepth, TypeKind alt,
                      const std::string& typeName, const std::string& altName,
                      bool volatilePointee, bool constPointee) {
  TypeDesc out;
  out.kind = kind;
  out.pointee = pointee;
  out.ptrDepth = ptrDepth;
  out.alt = alt;
  out.typeName = typeName;
  out.altName = altName;
  out.volatilePointee = volatilePointee;
  out.constPointee = constPointee;
  return out;
}

TypeDesc aliasTypeDesc(const TypeAliasDecl& decl) {
  return fieldsToDesc(decl.kind, decl.pointee, decl.ptrDepth, decl.alt, decl.typeName, decl.altName,
                      decl.volatilePointee, decl.constPointee);
}

void splitTopComma(const std::string& text, std::vector<std::string>& out) {
  int depth = 0;
  std::string current;
  for (char ch : text) {
    if (ch == '(' || ch == '[' || ch == '<') depth += 1;
    else if (ch == ')' || ch == ']' || ch == '>') depth -= 1;
    if (ch == ',' && depth == 0) {
      out.push_back(current);
      current.clear();
      continue;
    }
    current += ch;
  }
  out.push_back(current);
}

bool splitGeneric(const std::string& text, std::string& base, std::vector<std::string>& args) {
  if (text.empty() || text.back() != '>') return false;
  const std::size_t open = text.find('<');
  if (open == std::string::npos || open == 0) return false;
  base = text.substr(0, open);
  splitTopComma(text.substr(open + 1, text.size() - open - 2), args);
  return true;
}

bool parseTypeDesc(const std::string& raw, TypeDesc& out, int line);

std::string trimDescSpace(const std::string& text) {
  std::size_t begin = 0;
  std::size_t end = text.size();
  while (begin < end && std::isspace(static_cast<unsigned char>(text[begin]))) begin += 1;
  while (end > begin && std::isspace(static_cast<unsigned char>(text[end - 1]))) end -= 1;
  return text.substr(begin, end - begin);
}

bool parseCollectionDesc(const std::string& text, TypeDesc& out, int line, const std::string& word, TypeKind kind) {
  if (text.rfind(word, 0) != 0 || text.back() != ']') return false;
  const std::string inner = text.substr(word.size(), text.size() - word.size() - 1);
  out = TypeDesc{};
  if (kind == TypeKind::Array) {
    std::vector<std::string> parts;
    splitTopComma(inner, parts);
    if (parts.size() == 2) {
      const std::string elemText = trimDescSpace(parts[0]);
      const std::string countText = trimDescSpace(parts[1]);
      long long count = 0;
      if (!positiveIntText(countText, count)) fail("array 长度必须是正整数常量");
      TypeDesc elem;
      if (!parseTypeDesc(elemText, elem, line)) return false;
      out.kind = TypeKind::FixedArray;
      out.typeName = fixedArrayText(elemText, count);
      out.pointee = elem.kind;
      return true;
    }
    if (parts.size() > 2) fail("array 只接受 array[T] 或 array[T, N]；多维请写成嵌套 array[array[T, M], N]");
  }
  out.kind = kind;
  if (kind == TypeKind::Map) {
    std::vector<std::string> parts;
    splitTopComma(inner, parts);
    if (parts.size() != 2) fail("map 要写成 map[键, 值]");
    TypeDesc key;
    TypeDesc value;
    if (!parseTypeDesc(parts[0], key, line) || !parseTypeDesc(parts[1], value, line)) return false;
    out.typeName = parts[0];
    out.altName = parts[1];
    out.pointee = key.kind;
    out.alt = value.kind;
    return true;
  }
  TypeDesc elem;
  if (!parseTypeDesc(inner, elem, line)) return false;
  out.typeName = inner;
  out.pointee = elem.kind;
  return true;
}

bool parsePointerDesc(const std::string& text, TypeDesc& out, int line, bool isConst, bool isVolatile) {
  int stars = 0;
  std::size_t cut = text.size();
  while (cut > 0 && text[cut - 1] == '*') { stars += 1; cut -= 1; }
  if (stars < 1) return false;
  const std::string baseText = text.substr(0, cut);
  TypeDesc base;
  if (!parseTypeDesc(baseText, base, line)) return false;
  if (base.kind == TypeKind::Ptr) {
    TypeDesc merged = base;
    merged.ptrDepth = (base.ptrDepth > 1 ? base.ptrDepth : 1) + stars;
    merged.constPointee = base.constPointee || isConst;
    merged.volatilePointee = base.volatilePointee || isVolatile;
    out = merged;
    return true;
  }
  if (base.kind == TypeKind::Void) fail("不能指向 void");
  if (base.kind == TypeKind::FixedArray) fail("定长数组是内联值类型，不能写 *（要取首元素地址请写 &a[0]）");
  if (base.kind == TypeKind::Vector) fail("向量是内联值类型，不能写 *（要取首元素地址请写 &v[0]）");
  if (collection(base.kind) || base.kind == TypeKind::Fn || base.kind == TypeKind::Closure) {
    fail("集合/函数已经是引用，不能再写 *");
  }
  if (stars >= 2 && base.kind == TypeKind::String) {
    fail("多级指针不能指向 string（string 已经是一字引用，仅支持一层 string*）");
  }
  if (stars >= 2 && base.kind == TypeKind::Interface) {
    fail("多级指针不能指向接口（接口本身就是引用）");
  }
  out = TypeDesc{};
  out.kind = TypeKind::Ptr;
  out.ptrDepth = stars;
  out.constPointee = isConst;
  out.volatilePointee = isVolatile;
  if (base.kind == TypeKind::None) {
    out.pointee = TypeKind::Void;
    out.typeName = base.typeName;
  } else {
    out.pointee = base.kind;
    out.typeName = base.typeName;
  }
  if (isVolatile) {
    const TypeKind point = out.pointee;
    const bool word = point == TypeKind::Byte || point == TypeKind::Short
      || point == TypeKind::Int || point == TypeKind::Long
      || point == TypeKind::UShort || point == TypeKind::UInt || point == TypeKind::ULong
      || point == TypeKind::Float || point == TypeKind::Double
      || point == TypeKind::Float32
      || point == TypeKind::Boolean || point == TypeKind::Char;
    if (!word) fail("volatile 指针的点类型只能是单字标量");
  }
  (void)line;
  return true;
}

bool parseTypeDesc(const std::string& raw, TypeDesc& out, int line) {
  std::string text = raw;
  bool isConst = false;
  bool isVolatile = false;
  for (;;) {
    if (text.rfind("const ", 0) == 0) { isConst = true; text = text.substr(6); continue; }
    if (text.rfind("volatile ", 0) == 0) { isVolatile = true; text = text.substr(9); continue; }
    break;
  }
  if (text.empty()) return false;
  if (parseCollectionDesc(text, out, line, "array[", TypeKind::Array)) return true;
  if (parseCollectionDesc(text, out, line, "list[", TypeKind::List)) return true;
  if (parseCollectionDesc(text, out, line, "set[", TypeKind::Set)) return true;
  if (parseCollectionDesc(text, out, line, "map[", TypeKind::Map)) return true;
  if (parseCollectionDesc(text, out, line, "span[", TypeKind::Span)) return true;
  if (fnTypeText(text) || closureTypeText(text)) {
    if (isConst || isVolatile) fail("const/volatile 只能修饰指针类型，要写 const T*");
    out = TypeDesc{};
    out.kind = fnTypeText(text) ? TypeKind::Fn : TypeKind::Closure;
    out.typeName = text;
    return true;
  }
  if (!text.empty() && text.back() == '*') return parsePointerDesc(text, out, line, isConst, isVolatile);
  if (isConst || isVolatile) fail("const/volatile 只能修饰指针类型，要写 const T*");
  {
    int frac = 0;
    if (splitFixedTypeText(text, frac)) {
      if (frac < 0 || frac > 31) fail("fixed 小数位数 F 必须在 0..31 之间");
      out = TypeDesc{};
      out.kind = TypeKind::Fixed;
      out.typeName = fixedTypeText(frac);
      return true;
    }
    std::string elem;
    long long count = 0;
    if (splitVectorTypeText(text, elem, count)) {
      if (count < 2 || count > 16) fail("vector 长度 N 必须在 2..16 之间");
      TypeDesc elemDesc;
      if (!parseTypeDesc(elem, elemDesc, line) || !isVectorElementKind(elemDesc.kind)) {
        fail("vector 元素类型只接受固定宽度标量（byte/boolean/short/ushort/int/uint/long/ulong/char/float32/float/double）");
      }
      out = TypeDesc{};
      out.kind = TypeKind::Vector;
      out.typeName = vectorTypeText(elem, count);
      out.pointee = elemDesc.kind;
      return true;
    }
    std::string sbase;
    std::vector<std::string> sargs;
    if (splitSyntheticTypeText(text, sbase, sargs) && sbase == "complex") {
      if (sargs.size() != 1) fail("complex 需要且只接受一个类型参数（T）");
      out = TypeDesc{};
      out.kind = TypeKind::Struct;
      out.typeName = text;
      return true;
    }
  }
  const TypeKind kind = builtinKind(text);
  if (kind != TypeKind::None) {
    out = TypeDesc{};
    out.kind = kind;
    return true;
  }
  out = TypeDesc{};
  out.kind = TypeKind::None;
  out.typeName = text;
  return true;
}

class AliasResolver {
 public:
  explicit AliasResolver(bool allowNewFloatTypes) : allowNewFloatTypes_(allowNewFloatTypes) {}

  void run(std::vector<SourceFile>& sources, std::vector<HeaderFile>& headers) {
    collect(sources, headers);
    checkConflicts();
    resolveAll();
    expandAll(sources, headers);
    filterAliasUsings(sources, headers);
  }

 private:
  bool allowNewFloatTypes_ = true;
  std::vector<AliasInfo> aliases_;
  std::map<std::string, std::vector<int>> aliasesByFull_;
  std::map<std::string, std::vector<std::string>> typeFiles_;
  std::map<std::string, bool> typeFromHeader_;
  std::map<std::string, bool> namespaceNames_;
  std::map<std::string, std::vector<UsingDecl>> usingFiles_;
  std::map<std::string, std::vector<std::string>> typeFull_;
  std::set<std::string> constNames_;
  std::set<std::string> functionNames_;
  std::map<std::string, std::set<std::string>> templateParams_;

  [[noreturn]] void failAt(const std::string& file, int line, const std::string& message) const {
    if (!file.empty()) fail(file + ":" + std::to_string(line > 0 ? line : 1) + ": " + message);
    fail(message);
  }

  void addNamespacePath(const std::string& path) {
    namespaceNames_[""] = true;
    if (path.empty()) return;
    std::size_t start = 0;
    for (;;) {
      const std::size_t sep = path.find("::", start);
      if (sep == std::string::npos) {
        namespaceNames_[path] = true;
        break;
      }
      namespaceNames_[path.substr(0, sep)] = true;
      start = sep + 2;
    }
  }

  void addTypeName(const std::string& name, const std::string& file, const std::string& scope, bool fromHeader) {
    if (name.empty()) return;
    typeFiles_[name].push_back(file);
    typeFull_[name].push_back(name);
    if (fromHeader) typeFromHeader_[name] = true;
    addNamespacePath(scope);
    const std::size_t sep = name.rfind("::");
    if (sep != std::string::npos) addNamespacePath(name.substr(0, sep));
  }

  void addAlias(const std::string& file, const std::string& module, bool fromHeader, TypeAliasDecl decl) {
    AliasInfo info;
    info.decl = std::move(decl);
    info.file = file;
    info.module = module;
    info.fromHeader = fromHeader;
    info.line = info.decl.line;
    if (info.decl.file.empty()) info.decl.file = file;
    const int index = static_cast<int>(aliases_.size());
    aliasesByFull_[info.decl.name].push_back(index);
    addNamespacePath(info.decl.scope);
    aliases_.push_back(std::move(info));
  }

  void collectUsing(const std::vector<UsingDecl>& list, const std::string& file) {
    std::vector<UsingDecl>& target = usingFiles_[file];
    for (const UsingDecl& decl : list) {
      UsingDecl copy = decl;
      if (copy.file.empty()) copy.file = file;
      target.push_back(std::move(copy));
    }
  }

  void collect(std::vector<SourceFile>& sources, std::vector<HeaderFile>& headers) {
    addNamespacePath("");
    for (HeaderFile& header : headers) {
      for (const std::string& space : header.namespaces) addNamespacePath(space);
      collectUsing(header.usings, header.path);
      for (const StructDecl& decl : header.structs) addTypeName(decl.name, header.path, decl.scope, true);
      for (const UnionDecl& decl : header.unions) addTypeName(decl.name, header.path, decl.scope, true);
      for (const EnumDecl& decl : header.enums) addTypeName(decl.name, header.path, decl.scope, true);
      for (const ConstDecl& decl : header.consts) constNames_.insert(decl.name);
      for (const Function& decl : header.decls) functionNames_.insert(decl.name);
    }
    for (SourceFile& source : sources) {
      for (const std::string& space : source.namespaces) addNamespacePath(space);
      for (UsingDecl& decl : source.usings) {
        if (decl.file.empty()) decl.file = source.path;
        if (decl.module.empty()) decl.module = source.moduleName;
      }
      collectUsing(source.usings, source.path);
      auto addClass = [&](const ClassDecl& decl) {
        addTypeName(decl.name, source.path, decl.scope, false);
        if (!decl.typeParams.empty()) {
          templateParams_[decl.name] = std::set<std::string>(decl.typeParams.begin(), decl.typeParams.end());
        }
      };
      auto addInterface = [&](const InterfaceDecl& decl) {
        addTypeName(decl.name, source.path, decl.scope, false);
        if (!decl.typeParams.empty()) {
          templateParams_[decl.name] = std::set<std::string>(decl.typeParams.begin(), decl.typeParams.end());
        }
      };
      for (const ClassDecl& decl : source.classes) addClass(decl);
      for (const ClassDecl& decl : source.classTemplates) addClass(decl);
      for (const InterfaceDecl& decl : source.interfaces) addInterface(decl);
      for (const InterfaceDecl& decl : source.interfaceTemplates) addInterface(decl);
      for (const StructDecl& decl : source.structs) addTypeName(decl.name, source.path, decl.scope, false);
      for (const UnionDecl& decl : source.unions) addTypeName(decl.name, source.path, decl.scope, false);
      for (const EnumDecl& decl : source.enums) addTypeName(decl.name, source.path, decl.scope, false);
      for (const ConstDecl& decl : source.consts) constNames_.insert(decl.name);
      for (const Function& decl : source.functions) functionNames_.insert(decl.name);
      for (const Function& decl : source.functionTemplates) functionNames_.insert(decl.name);
    }
    for (HeaderFile& header : headers) {
      for (TypeAliasDecl decl : header.aliases) {
        decl.file = header.path;
        decl.module = header.name;
        decl.fromHeader = true;
        addAlias(header.path, header.name, true, std::move(decl));
      }
    }
    for (SourceFile& source : sources) {
      for (TypeAliasDecl decl : source.aliases) {
        decl.file = source.path;
        decl.module = source.moduleName;
        addAlias(source.path, source.moduleName, false, std::move(decl));
      }
    }
  }

  void checkAliasCollision(const AliasInfo& info, std::size_t index) const {
    const std::string& name = info.decl.name;
    const std::size_t sep = name.rfind("::");
    const std::string shortName = sep == std::string::npos ? name : name.substr(sep + 2);
    if (builtinName(shortName)) failAt(info.file, info.line, "类型别名不能使用内置类型名 " + shortName);
    if (shortName == "span" || shortName == "fail" || shortName == "sizeof"
      || shortName == "offsetof" || shortName == "alignof") {
      failAt(info.file, info.line, "类型别名不能使用保留类型名 " + shortName);
    }
    if (namespaceNames_.count(name) != 0) failAt(info.file, info.line, "类型别名与命名空间同名 " + name);
    if (typeFiles_.count(name) != 0) failAt(info.file, info.line, "类型别名与已有类型同名 " + name);
    if (constNames_.count(name) != 0) failAt(info.file, info.line, "类型别名与常量同名 " + name);
    if (functionNames_.count(name) != 0) failAt(info.file, info.line, "类型别名与函数同名 " + name);
    const auto same = aliasesByFull_.find(name);
    if (same != aliasesByFull_.end()) {
      for (int other : same->second) {
        if (other == static_cast<int>(index)) continue;
        const AliasInfo& previous = aliases_[static_cast<std::size_t>(other)];
        if (!previous.fromHeader && !info.fromHeader && previous.file != info.file) continue;
        const bool infoLater = previous.line < info.line || (previous.line == info.line && other > static_cast<int>(index));
        const AliasInfo& newer = infoLater ? info : previous;
        const AliasInfo& older = infoLater ? previous : info;
        failAt(newer.file, newer.line, "类型别名重复定义 " + name
          + (older.file.empty() ? std::string() : "（先定义于 " + older.file + ":" + std::to_string(older.line) + "）"));
      }
    }
    const auto usingIt = usingFiles_.find(info.file);
    if (usingIt != usingFiles_.end()) {
      for (const UsingDecl& usingDecl : usingIt->second) {
        if (usingDecl.namespaceImport || usingDecl.scope != info.decl.scope) continue;
        const std::size_t pos = usingDecl.target.rfind("::");
        const std::string used = pos == std::string::npos ? usingDecl.target : usingDecl.target.substr(pos + 2);
        if (used == shortName) failAt(info.file, info.line, "类型别名 " + shortName + " 与 using 引入同名（using 冲突）");
      }
    }
  }

  void checkConflicts() {
    for (std::size_t index = 0; index < aliases_.size(); index += 1) {
      checkAliasCollision(aliases_[index], index);
    }
    for (const auto& item : usingFiles_) {
      for (const UsingDecl& decl : item.second) {
        if (!decl.namespaceImport) continue;
        const auto found = aliasesByFull_.find(decl.target);
        if (found == aliasesByFull_.end()) continue;
        for (int index : found->second) {
          const AliasInfo& info = aliases_[static_cast<std::size_t>(index)];
          if (!info.fromHeader && info.file != item.first) continue;
          failAt(decl.file.empty() ? item.first : decl.file, decl.line,
                 "using namespace 的目标不是命名空间 " + decl.target + "（是类型别名）");
        }
      }
    }
  }

  std::vector<std::string> scopeChain(const std::string& scope) const {
    std::vector<std::string> chain;
    if (scope.empty()) {
      chain.push_back("");
      return chain;
    }
    std::string cursor = scope;
    for (;;) {
      chain.push_back(cursor);
      const std::size_t sep = cursor.rfind("::");
      if (sep == std::string::npos) {
        chain.push_back("");
        break;
      }
      cursor = cursor.substr(0, sep);
    }
    return chain;
  }

  bool aliasVisible(const AliasInfo& info, const Context& ctx) const {
    return info.fromHeader || info.file == ctx.file;
  }

  int aliasAtFull(const std::string& fullName, const Context& ctx, int line, bool report) const {
    const auto found = aliasesByFull_.find(fullName);
    if (found == aliasesByFull_.end()) return -1;
    std::vector<int> visible;
    for (int index : found->second) {
      if (aliasVisible(aliases_[static_cast<std::size_t>(index)], ctx)) visible.push_back(index);
    }
    if (visible.empty()) return -1;
    std::set<std::string> distinct;
    for (int index : visible) {
      const AliasInfo& info = aliases_[static_cast<std::size_t>(index)];
      distinct.insert(info.fromHeader ? "H:" + fullName : "F:" + info.file + ":" + fullName);
    }
    if (distinct.size() > 1) {
      if (report) failAt(ctx.file, line, "类型别名 " + fullName + " 有歧义");
      return -2;
    }
    for (int index : visible) {
      if (aliases_[static_cast<std::size_t>(index)].fromHeader) return index;
    }
    return visible.front();
  }

  int lookupAlias(const std::string& name, const Context& ctx, int line, bool report) const {
    if (name.empty()) return -1;
    if (name.find("::") != std::string::npos) return aliasAtFull(name, ctx, line, report);
    const std::vector<std::string> chain = scopeChain(ctx.scope);
    for (const std::string& path : chain) {
      const std::string full = path.empty() ? name : path + "::" + name;
      const auto found = aliasesByFull_.find(full);
      if (found == aliasesByFull_.end()) continue;
      if (path.empty()) {
        int local = -1;
        for (int index : found->second) {
          const AliasInfo& info = aliases_[static_cast<std::size_t>(index)];
          if (!info.fromHeader && info.file == ctx.file) {
            if (local >= 0) failAt(ctx.file, line, "类型别名 " + name + " 重复定义");
            local = index;
          }
        }
        if (local >= 0) return local;
        continue;
      }
      std::vector<int> visible;
      for (int index : found->second) {
        if (aliasVisible(aliases_[static_cast<std::size_t>(index)], ctx)) visible.push_back(index);
      }
      if (visible.empty()) continue;
      int local = -1;
      for (int index : visible) {
        const AliasInfo& info = aliases_[static_cast<std::size_t>(index)];
        if (!info.fromHeader && info.file == ctx.file) {
          if (local >= 0) failAt(ctx.file, line, "类型别名 " + full + " 重复定义");
          local = index;
        }
      }
      if (local >= 0) return local;
      if (visible.size() > 1 && report) failAt(ctx.file, line, "类型别名 " + full + " 有歧义");
      return visible.front();
    }
    const auto usingIt = usingFiles_.find(ctx.file);
    if (usingIt == usingFiles_.end()) return -1;
    const std::vector<UsingDecl>& fileUsings = usingIt->second;
    for (const std::string& path : chain) {
      std::set<int> candidates;
      for (const UsingDecl& decl : fileUsings) {
        if (decl.namespaceImport || decl.scope != path) continue;
        const std::size_t sep = decl.target.rfind("::");
        const std::string shortName = sep == std::string::npos ? decl.target : decl.target.substr(sep + 2);
        if (shortName != name) continue;
        const int index = aliasAtFull(decl.target, ctx, line, report);
        if (index >= 0) candidates.insert(index);
      }
      if (candidates.size() == 1) return *candidates.begin();
      if (candidates.size() > 1) {
        if (report) failAt(ctx.file, line, "类型别名 " + name + " 有歧义");
        return -2;
      }
    }
    {
      std::set<int> candidates;
      for (const std::string& path : chain) {
        for (const UsingDecl& decl : fileUsings) {
          if (!decl.namespaceImport || decl.scope != path) continue;
          const int index = aliasAtFull(decl.target + "::" + name, ctx, line, report);
          if (index >= 0) candidates.insert(index);
        }
      }
      if (candidates.size() == 1) return *candidates.begin();
      if (candidates.size() > 1) {
        if (report) failAt(ctx.file, line, "类型别名 " + name + " 有歧义");
        return -2;
      }
    }
    const auto header = aliasesByFull_.find(name);
    if (header != aliasesByFull_.end()) {
      std::set<int> candidates;
      for (int index : header->second) {
        if (aliases_[static_cast<std::size_t>(index)].fromHeader) candidates.insert(index);
      }
      if (candidates.size() == 1) return *candidates.begin();
      if (candidates.size() > 1) {
        if (report) failAt(ctx.file, line, "类型别名 " + name + " 有歧义");
        return -2;
      }
    }
    return -1;
  }

  std::string lookupTypeCanonical(const std::string& base, const Context& ctx, int line) const {
    if (builtinName(base)) return base;
    if (base.find("::") != std::string::npos) {
      if (typeFiles_.count(base) != 0) return base;
      if (namespaceNames_.count(base) != 0) failAt(ctx.file, line, "类型别名目标不是类型（命名空间 " + base + "）");
      if (constNames_.count(base) != 0 || functionNames_.count(base) != 0) {
        failAt(ctx.file, line, "类型别名目标不是类型 " + base);
      }
      failAt(ctx.file, line, "未知类型 " + base);
    }
    const std::vector<std::string> chain = scopeChain(ctx.scope);
    for (const std::string& path : chain) {
      const std::string full = path.empty() ? base : path + "::" + base;
      const auto found = typeFiles_.find(full);
      if (found == typeFiles_.end()) continue;
      if (path.empty()) {
        bool own = false;
        for (const std::string& file : found->second) if (file == ctx.file) own = true;
        if (!own) continue;
      }
      return full;
    }
    const auto usingIt = usingFiles_.find(ctx.file);
    if (usingIt != usingFiles_.end()) {
      const std::vector<UsingDecl>& fileUsings = usingIt->second;
      for (const std::string& path : chain) {
        for (const UsingDecl& decl : fileUsings) {
          if (decl.namespaceImport || decl.scope != path) continue;
          const std::size_t sep = decl.target.rfind("::");
          const std::string shortName = sep == std::string::npos ? decl.target : decl.target.substr(sep + 2);
          if (shortName == base && typeFiles_.count(decl.target) != 0) return decl.target;
        }
      }
      std::set<std::string> candidates;
      for (const std::string& path : chain) {
        for (const UsingDecl& decl : fileUsings) {
          if (!decl.namespaceImport || decl.scope != path) continue;
          const std::string full = decl.target + "::" + base;
          if (typeFiles_.count(full) != 0) candidates.insert(full);
        }
      }
      if (candidates.size() == 1) return *candidates.begin();
      if (candidates.size() > 1) failAt(ctx.file, line, "类型名 " + base + " 有歧义");
    }
    if (typeFromHeader_.count(base) != 0) return base;
    if (constNames_.count(base) != 0 || functionNames_.count(base) != 0) {
      failAt(ctx.file, line, "类型别名目标不是类型 " + base);
    }
    if (namespaceNames_.count(base) != 0) {
      failAt(ctx.file, line, "类型别名目标不是类型（命名空间 " + base + "）");
    }
    failAt(ctx.file, line, "未知类型 " + base);
  }

  std::string ensureResolved(int index) {
    AliasInfo& info = aliases_[static_cast<std::size_t>(index)];
    if (info.resolved) return info.resolvedDesc;
    if (info.resolving) failAt(info.file, info.line, "类型别名成环 " + info.decl.name);
    info.resolving = true;
    Context ctx;
    ctx.scope = info.decl.scope;
    ctx.file = info.file;
    ctx.module = info.module;
    ctx.line = info.line;
    const std::string raw = typeDescText(aliasTypeDesc(info.decl));
    const std::string expanded = expandDesc(raw, ctx, info.line, true);
    if (!allowNewFloatTypes_) {
      if (expanded.find("float32") != std::string::npos) {
        failAt(info.file, info.line, "float32 只在 ZCP3/ZBIN 后端支持（-legacy 不支持）");
      }
      if (expanded.find("long double") != std::string::npos) {
        failAt(info.file, info.line, "long double 只在 ZCP3/ZBIN 后端支持（-legacy 不支持）");
      }
      if (expanded.find("fixed<") != std::string::npos) {
        failAt(info.file, info.line, "定点 fixed[F] 只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
      }
      if (expanded.find("vector<") != std::string::npos) {
        failAt(info.file, info.line, "向量 vector[T, N] 只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
      }
      if (expanded.find("complex<") != std::string::npos) {
        failAt(info.file, info.line, "complex 复数值类型只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
      }
    }
    info.resolvedDesc = expanded;
    info.resolved = true;
    info.resolving = false;
    return info.resolvedDesc;
  }

  void resolveAll() {
    for (std::size_t index = 0; index < aliases_.size(); index += 1) ensureResolved(static_cast<int>(index));
  }

  std::string expandGeneric(const std::string& base, const std::vector<std::string>& args,
                            const Context& ctx, int line, bool validate) {
    if (args.empty()) return base;
    std::string result = base;
    const int alias = ctx.params.count(base) != 0 ? -1 : lookupAlias(base, ctx, line, true);
    if (alias == -2) {
      result = base;
    } else if (alias >= 0) {
      const std::string target = ensureResolved(alias);
      if (target.find('*') != std::string::npos || target.find('[') != std::string::npos
        || target.find('(') != std::string::npos || target.find('<') != std::string::npos) {
        failAt(ctx.file, line, "类型别名 " + base + " 不能带泛型实参");
      }
      result = target;
    } else if (validate && ctx.params.count(base) == 0) {
      result = lookupTypeCanonical(base, ctx, line);
    }
    result += "<";
    for (std::size_t index = 0; index < args.size(); index += 1) {
      if (index > 0) result += ",";
      result += expandDesc(args[index], ctx, line, validate);
    }
    result += ">";
    return result;
  }

  std::string expandDesc(const std::string& desc, const Context& ctx, int line, bool validate) {
    if (desc.empty()) return desc;
    if (desc.rfind("out ", 0) == 0) return "out " + expandDesc(desc.substr(4), ctx, line, validate);
    if (desc.rfind("ref ", 0) == 0) return "ref " + expandDesc(desc.substr(4), ctx, line, validate);
    std::string text = desc;
    bool isConst = false;
    bool isVolatile = false;
    for (;;) {
      if (text.rfind("const ", 0) == 0) { isConst = true; text = text.substr(6); continue; }
      if (text.rfind("volatile ", 0) == 0) { isVolatile = true; text = text.substr(9); continue; }
      break;
    }
    if (fnTypeText(text) || closureTypeText(text)) {
      std::vector<std::string> params;
      std::string ret;
      if (!fnTypeParts(text, params, ret)) return text;
      const bool fails = fnTypeFails(text);
      const bool isClosure = closureTypeText(text);
      std::string out = fails ? "@Fails " : "";
      out += isClosure ? "closure(" : "fn(";
      for (std::size_t index = 0; index < params.size(); index += 1) {
        if (index > 0) out += ",";
        std::string rest;
        const ParamMode mode = fnParamMode(params[index], rest);
        if (mode == ParamMode::Out) out += "out ";
        else if (mode == ParamMode::Ref) out += "ref ";
        out += expandDesc(rest, ctx, line, validate);
      }
      out += "):" + expandDesc(ret, ctx, line, validate);
      return out;
    }
    if (!text.empty() && text.back() == '*') {
      int stars = 0;
      std::size_t cut = text.size();
      while (cut > 0 && text[cut - 1] == '*') { stars += 1; cut -= 1; }
      std::string pointee = text.substr(0, cut);
      if (pointee.rfind("const ", 0) == 0 || pointee.rfind("volatile ", 0) == 0) {
        failAt(ctx.file, line, "限定词只能写在类型最前面（不支持 T* const）");
      }
      pointee = expandDesc(pointee, ctx, line, validate);
      {
        std::string velem;
        long long vcount = 0;
        if (splitVectorTypeText(pointee, velem, vcount)) {
          failAt(ctx.file, line, "向量是内联值类型，不能写 *（要取首元素地址请写 &v[0]）");
        }
      }
      if (!pointee.empty() && pointee.back() == '*') failAt(ctx.file, line, "这一版只接受一层指针");
      if (pointee == "void") failAt(ctx.file, line, "不能指向 void");
      if (pointee.rfind("array[", 0) == 0 || pointee.rfind("list[", 0) == 0 || pointee.rfind("set[", 0) == 0
        || pointee.rfind("map[", 0) == 0 || pointee.rfind("span[", 0) == 0
        || fnTypeText(pointee) || closureTypeText(pointee)) {
        failAt(ctx.file, line, "集合/函数已经是引用，不能再写 *");
      }
      if (stars >= 2 && pointee == "string") {
        failAt(ctx.file, line, "多级指针不能指向 string（string 已经是一字引用，仅支持一层 string*）");
      }
      std::string result = pointee + std::string(static_cast<std::size_t>(stars), '*');
      if (isConst && isVolatile) result = "const volatile " + result;
      else if (isConst) result = "const " + result;
      else if (isVolatile) result = "volatile " + result;
      if (isVolatile && pointee != "byte" && pointee != "short" && pointee != "int" && pointee != "long"
        && pointee != "ushort" && pointee != "uint" && pointee != "ulong"
        && pointee != "float" && pointee != "double" && pointee != "float32"
        && pointee != "boolean" && pointee != "char") {
        failAt(ctx.file, line, "volatile 指针的点类型只能是单字标量");
      }
      return result;
    }
    if (isConst || isVolatile) failAt(ctx.file, line, "const/volatile 只能修饰指针类型，要写 const T*");
    {
      int frac = 0;
      if (splitFixedTypeText(text, frac)) {
        if (frac < 0 || frac > 31) failAt(ctx.file, line, "fixed 小数位数 F 必须在 0..31 之间");
        return fixedTypeText(frac);
      }
      std::string elem;
      long long count = 0;
      if (splitVectorTypeText(text, elem, count)) {
        if (count < 2 || count > 16) failAt(ctx.file, line, "vector 长度 N 必须在 2..16 之间");
        const std::string expandedElem = expandDesc(elem, ctx, line, validate);
        if (ctx.params.count(expandedElem) == 0) {
          TypeDesc elemDesc;
          if (!parseTypeDesc(expandedElem, elemDesc, line) || !isVectorElementKind(elemDesc.kind)) {
            failAt(ctx.file, line, "vector 元素类型只接受固定宽度标量（byte/boolean/short/ushort/int/uint/long/ulong/char/float32/float/double）");
          }
        }
        return vectorTypeText(expandedElem, count);
      }
    }
    for (const std::string& word : {std::string("array["), std::string("list["),
                                    std::string("set["), std::string("span[")}) {
      if (text.rfind(word, 0) == 0 && text.back() == ']') {
        const std::string inner = text.substr(word.size(), text.size() - word.size() - 1);
        if (word == "array[") {
          std::vector<std::string> parts;
          splitTopComma(inner, parts);
          if (parts.size() == 2) {
            const std::string elemText = trimDescSpace(parts[0]);
            const std::string countText = trimDescSpace(parts[1]);
            long long count = 0;
            if (!positiveIntText(countText, count)) {
              failAt(ctx.file, line, "array 长度必须是正整数常量");
            }
            return fixedArrayText(expandDesc(elemText, ctx, line, validate), count);
          }
          if (parts.size() > 2) {
            failAt(ctx.file, line, "array 只接受 array[T] 或 array[T, N]；多维请写成嵌套 array[array[T, M], N]");
          }
        }
        return word + expandDesc(inner, ctx, line, validate) + "]";
      }
    }
    if (text.rfind("map[", 0) == 0 && text.back() == ']') {
      std::vector<std::string> parts;
      splitTopComma(text.substr(4, text.size() - 5), parts);
      if (parts.size() == 2) {
        return "map[" + expandDesc(parts[0], ctx, line, validate) + ","
          + expandDesc(parts[1], ctx, line, validate) + "]";
      }
    }
    {
      std::string sbase;
      std::vector<std::string> sargs;
      if (splitSyntheticTypeText(text, sbase, sargs)) {
        if (sbase == "tuple" && sargs.size() < 2) failAt(ctx.file, line, "tuple 至少需要两个元素类型");
        if (sbase == "Option" && sargs.size() != 1) failAt(ctx.file, line, "Option 需要且只接受一个类型参数");
        if (sbase == "Result" && sargs.size() != 2) failAt(ctx.file, line, "Result 需要且只接受两个类型参数（T, E）");
        if (sbase == "complex" && sargs.size() != 1) failAt(ctx.file, line, "complex 需要且只接受一个类型参数（T）");
        std::string out = sbase + "<";
        for (std::size_t index = 0; index < sargs.size(); index += 1) {
          if (index > 0) out += ",";
          out += expandDesc(sargs[index], ctx, line, validate);
        }
        out += ">";
        if (sbase == "complex" && validate) {
          std::string elem;
          std::vector<std::string> parts;
          std::string inner = out.substr(8, out.size() - 9);
          elem = inner;
          if (elem != "float32" && elem != "float" && elem != "double" && elem != "long double"
            && ctx.params.count(elem) == 0) {
            failAt(ctx.file, line, "complex 只支持浮点分量类型 float32、float、double、long double");
          }
        }
        return out;
      }
    }
    std::string base = text;
    std::vector<std::string> args;
    if (splitGeneric(text, base, args)) return expandGeneric(base, args, ctx, line, validate);
    if (ctx.params.count(text) != 0) return text;
    const TypeKind builtin = builtinKind(text);
    if (builtin != TypeKind::None) {
      return text == "usize" ? "ulong" : (text == "isize" ? "long" : text);
    }
    const int alias = lookupAlias(text, ctx, line, true);
    if (alias == -2) return text;
    if (alias >= 0) return ensureResolved(alias);
    if (validate) return lookupTypeCanonical(text, ctx, line);
    return text;
  }

  std::string expandNamed(const std::string& name, const Context& ctx, int line) {
    if (name.empty()) return name;
    if (ctx.params.count(name) != 0) return name;
    std::string base = name;
    std::vector<std::string> args;
    if (splitGeneric(name, base, args)) return expandGeneric(base, args, ctx, line, false);
    const int alias = lookupAlias(base, ctx, line, false);
    if (alias >= 0) return ensureResolved(alias);
    return name;
  }

  void expandTuple(TypeKind& kind, TypeKind& pointee, int& ptrDepth, TypeKind& alt,
                   std::string& typeName, std::string& altName,
                   bool& volatilePointee, bool& constPointee,
                   const Context& ctx, int line) {
    if (kind == TypeKind::None && typeName.empty()) return;
    if (kind == TypeKind::Void && typeName.empty()) return;
    const TypeDesc raw = fieldsToDesc(kind, pointee, ptrDepth, alt, typeName, altName, volatilePointee, constPointee);
    const std::string before = typeDescText(raw);
    if (before.empty()) return;
    const std::string after = expandDesc(before, ctx, line, false);
    if (after == before) return;
    TypeDesc parsed;
    if (!parseTypeDesc(after, parsed, line)) failAt(ctx.file, line, "类型别名展开结果不合法 " + after);
    kind = parsed.kind;
    pointee = parsed.pointee;
    ptrDepth = parsed.ptrDepth;
    alt = parsed.alt;
    typeName = parsed.typeName;
    altName = parsed.altName;
    volatilePointee = parsed.volatilePointee;
    constPointee = parsed.constPointee;
  }

  void expandExpr(Expr& expr, const Context& ctx);
  void expandStmt(Stmt& stmt, const Context& ctx);
  void expandFunction(Function& fn, const std::string& file, const std::string& module);
  void expandStructFields(std::vector<Field>& fields, const Context& ctx);
  void expandAll(std::vector<SourceFile>& sources, std::vector<HeaderFile>& headers);
  void expandSourceDecls(SourceFile& source, const Context& sctx);
  void filterAliasUsings(std::vector<SourceFile>& sources, std::vector<HeaderFile>& headers);
};

void AliasResolver::expandExpr(Expr& expr, const Context& ctx) {
  expandTuple(expr.type, expr.pointee, expr.ptrDepth, expr.alt, expr.typeName, expr.altName,
              expr.volatilePointee, expr.constPointee, ctx, ctx.line);
  /* 类型别名指向 Option/Result 时，Maybe::Some(v)/Maybe::None 也走变体构造。 */
  const bool variantCall = expr.kind == Expr::Kind::Call && expr.integer == 0 && !expr.kids.empty();
  const bool variantNone = expr.kind == Expr::Kind::Name && expr.kids.empty();
  if (variantCall || variantNone) {
    const std::size_t sep = expr.text.rfind("::");
    if (sep != std::string::npos && sep > 0) {
      const std::string variant = expr.text.substr(sep + 2);
      const bool hasParen = variantCall;
      const bool valid = (variant == "Some" && expr.kids.size() == 1)
        || (variant == "Ok" && expr.kids.size() == 1)
        || (variant == "Err" && expr.kids.size() == 1)
        || (variant == "None" && !hasParen);
      if (valid) {
        const std::string prefix = expr.text.substr(0, sep);
        const int alias = lookupAlias(prefix, ctx, ctx.line, false);
        if (alias >= 0) {
          const std::string target = ensureResolved(alias);
          std::string sbase;
          std::vector<std::string> sargs;
          if (splitSyntheticTypeText(target, sbase, sargs) && (sbase == "Option" || sbase == "Result")) {
            expr.kind = Expr::Kind::AggregateInit;
            expr.text = variant;
            expr.type = TypeKind::None;
            expr.pointee = TypeKind::None;
            expr.ptrDepth = 0;
            expr.alt = TypeKind::None;
            expr.typeName = target;
            expr.altName.clear();
            expr.volatilePointee = false;
            expr.constPointee = false;
            expr.integer = 0;
            expr.labels.clear();
          }
        }
      }
    }
  }
  if (expr.kind == Expr::Kind::New && expr.integer != -6 && !expr.text.empty()) {
    expr.text = expandNamed(expr.text, ctx, ctx.line);
  } else if (expr.kind == Expr::Kind::StructLiteral && !expr.text.empty()) {
    expr.text = expandNamed(expr.text, ctx, ctx.line);
  } else if (expr.kind == Expr::Kind::Call && expr.integer == 0 && !expr.text.empty()) {
    std::string base = expr.text;
    std::vector<std::string> args;
    if (splitGeneric(expr.text, base, args)) expr.text = expandGeneric(base, args, ctx, ctx.line, false);
  }
  if (expr.kind == Expr::Kind::Lambda && expr.lambda != nullptr) {
    const int line = expr.lambda->line > 0 ? expr.lambda->line : ctx.line;
    Context inner = ctx;
    inner.line = line;
    for (Param& param : expr.lambda->params) {
      expandTuple(param.type, param.pointee, param.ptrDepth, param.alt, param.typeName, param.altName,
                  param.volatilePointee, param.constPointee, inner, line);
    }
    expandTuple(expr.lambda->ret, expr.lambda->retPointee, expr.lambda->retPtrDepth, expr.lambda->retAlt,
                expr.lambda->retName, expr.lambda->retAltName,
                expr.lambda->retVolatilePointee, expr.lambda->retConstPointee, inner, line);
    for (Stmt& stmt : expr.lambda->body) expandStmt(stmt, inner);
    for (Expr& capture : expr.lambda->captureExprs) expandExpr(capture, inner);
  }
  for (Expr& kid : expr.kids) expandExpr(kid, ctx);
}

void AliasResolver::expandStmt(Stmt& stmt, const Context& ctx) {
  Context inner = ctx;
  if (stmt.line > 0) inner.line = stmt.line;
  expandTuple(stmt.type, stmt.pointee, stmt.ptrDepth, stmt.alt, stmt.typeName, stmt.altName,
              stmt.volatilePointee, stmt.constPointee, inner, inner.line);
  expandExpr(stmt.expr, inner);
  for (Stmt& child : stmt.body) expandStmt(child, inner);
  for (Stmt& child : stmt.other) expandStmt(child, inner);
}

void AliasResolver::expandFunction(Function& fn, const std::string& file, const std::string& module) {
  Context ctx;
  ctx.file = fn.file.empty() ? file : fn.file;
  ctx.scope = fn.scope;
  ctx.module = fn.module.empty() ? module : fn.module;
  ctx.line = fn.line > 0 ? fn.line : 1;
  for (const std::string& param : fn.typeParams) ctx.params.insert(param);
  const auto ownerParams = templateParams_.find(fn.owner);
  if (ownerParams != templateParams_.end()) ctx.params.insert(ownerParams->second.begin(), ownerParams->second.end());
  expandTuple(fn.ret, fn.retPointee, fn.retPtrDepth, fn.retAlt, fn.retName, fn.retAltName,
              fn.retVolatilePointee, fn.retConstPointee, ctx, ctx.line);
  for (Param& param : fn.params) {
    expandTuple(param.type, param.pointee, param.ptrDepth, param.alt, param.typeName, param.altName,
                param.volatilePointee, param.constPointee, ctx, ctx.line);
  }
  for (std::string& bound : fn.typeParamBounds) bound = expandNamed(bound, ctx, ctx.line);
  for (Stmt& stmt : fn.body) expandStmt(stmt, ctx);
}

void AliasResolver::expandStructFields(std::vector<Field>& fields, const Context& ctx) {
  for (Field& field : fields) {
    expandTuple(field.type, field.pointee, field.ptrDepth, field.alt, field.typeName, field.altName,
                field.volatilePointee, field.constPointee, ctx, ctx.line);
  }
}

void AliasResolver::expandSourceDecls(SourceFile& source, const Context& sctx) {
  auto expandClass = [&](ClassDecl& decl) {
    Context ctx = sctx;
    ctx.scope = decl.scope;
    ctx.line = decl.line > 0 ? decl.line : 1;
    for (const std::string& param : decl.typeParams) ctx.params.insert(param);
    decl.base = expandNamed(decl.base, ctx, ctx.line);
    for (std::string& iface : decl.interfaces) iface = expandNamed(iface, ctx, ctx.line);
    for (std::string& bound : decl.typeParamBounds) bound = expandNamed(bound, ctx, ctx.line);
    for (std::string& friendName : decl.friends) friendName = expandNamed(friendName, ctx, ctx.line);
    expandStructFields(decl.fields, ctx);
  };
  for (ClassDecl& decl : source.classes) expandClass(decl);
  for (ClassDecl& decl : source.classTemplates) expandClass(decl);
  for (InterfaceDecl& decl : source.interfaces) {
    for (Function& method : decl.methods) expandFunction(method, source.path, source.moduleName);
  }
  for (InterfaceDecl& decl : source.interfaceTemplates) {
    for (Function& method : decl.methods) expandFunction(method, source.path, source.moduleName);
  }
  for (StructDecl& decl : source.structs) {
    Context ctx = sctx;
    ctx.scope = decl.scope;
    ctx.line = decl.line > 0 ? decl.line : 1;
    expandStructFields(decl.fields, ctx);
  }
  for (UnionDecl& decl : source.unions) {
    Context ctx = sctx;
    ctx.scope = decl.scope;
    ctx.line = decl.line > 0 ? decl.line : 1;
    expandStructFields(decl.fields, ctx);
  }
  for (EnumDecl& decl : source.enums) {
    Context ctx = sctx;
    ctx.scope = decl.scope;
    ctx.line = decl.line > 0 ? decl.line : 1;
    for (EnumValue& value : decl.values) if (value.hasInit) expandExpr(value.init, ctx);
  }
  for (ConstDecl& decl : source.consts) {
    Context ctx = sctx;
    ctx.scope = decl.scope;
    ctx.line = decl.line > 0 ? decl.line : 1;
    expandTuple(decl.type, decl.pointee, decl.ptrDepth, decl.alt, decl.typeName, decl.altName,
                decl.volatilePointee, decl.constPointee, ctx, ctx.line);
    expandExpr(decl.expr, ctx);
  }
  for (Function& fn : source.functions) expandFunction(fn, source.path, source.moduleName);
  for (Function& fn : source.functionTemplates) expandFunction(fn, source.path, source.moduleName);
}

void AliasResolver::expandAll(std::vector<SourceFile>& sources, std::vector<HeaderFile>& headers) {
  for (HeaderFile& header : headers) {
    Context hctx;
    hctx.file = header.path;
    hctx.module = header.name;
    hctx.line = 1;
    for (Function& decl : header.decls) expandFunction(decl, header.path, header.name);
    for (StructDecl& decl : header.structs) {
      Context ctx = hctx;
      ctx.scope = decl.scope;
      ctx.line = decl.line > 0 ? decl.line : 1;
      expandStructFields(decl.fields, ctx);
    }
    for (UnionDecl& decl : header.unions) {
      Context ctx = hctx;
      ctx.scope = decl.scope;
      ctx.line = decl.line > 0 ? decl.line : 1;
      expandStructFields(decl.fields, ctx);
    }
    for (EnumDecl& decl : header.enums) {
      Context ctx = hctx;
      ctx.scope = decl.scope;
      ctx.line = decl.line > 0 ? decl.line : 1;
      for (EnumValue& value : decl.values) if (value.hasInit) expandExpr(value.init, ctx);
    }
    for (ConstDecl& decl : header.consts) {
      Context ctx = hctx;
      ctx.scope = decl.scope;
      ctx.line = decl.line > 0 ? decl.line : 1;
      expandTuple(decl.type, decl.pointee, decl.ptrDepth, decl.alt, decl.typeName, decl.altName,
                  decl.volatilePointee, decl.constPointee, ctx, ctx.line);
      expandExpr(decl.expr, ctx);
    }
  }
  for (SourceFile& source : sources) {
    Context sctx;
    sctx.file = source.path;
    sctx.module = source.moduleName;
    sctx.line = 1;
    expandSourceDecls(source, sctx);
  }
}

void AliasResolver::filterAliasUsings(std::vector<SourceFile>& sources, std::vector<HeaderFile>& headers) {
  auto isVisibleAliasTarget = [&](const std::string& target, const std::string& file) {
    const auto found = aliasesByFull_.find(target);
    if (found == aliasesByFull_.end()) return false;
    for (int index : found->second) {
      const AliasInfo& info = aliases_[static_cast<std::size_t>(index)];
      if (info.fromHeader || info.file == file) return true;
    }
    return false;
  };
  for (HeaderFile& header : headers) {
    std::vector<UsingDecl> kept;
    for (UsingDecl& decl : header.usings) {
      if (!decl.namespaceImport && isVisibleAliasTarget(decl.target, header.path)) continue;
      kept.push_back(std::move(decl));
    }
    header.usings = std::move(kept);
  }
  for (SourceFile& source : sources) {
    std::vector<UsingDecl> kept;
    for (UsingDecl& decl : source.usings) {
      if (!decl.namespaceImport && isVisibleAliasTarget(decl.target, source.path)) continue;
      kept.push_back(std::move(decl));
    }
    source.usings = std::move(kept);
  }
}

}  // namespace

void resolveTypeAliases(std::vector<SourceFile>& sources, std::vector<HeaderFile>& headers,
                        bool allowNewFloatTypes) {
  AliasResolver resolver(allowNewFloatTypes);
  resolver.run(sources, headers);
}

}  // namespace obr
