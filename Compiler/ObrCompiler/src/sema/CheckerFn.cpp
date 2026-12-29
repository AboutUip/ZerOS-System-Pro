#include "Checker.hpp"

#include "../Diagnostic.hpp"
#include "../type/Type.hpp"

#include <string>
#include <vector>

namespace obr {
namespace sema {

/* M-F：签名文本渲染与 Parser::describe 同形——类/结构体/枚举/接口保留原名，
   指针按点类型写 `long*` / `Pair*`，volatile 带前缀，集合/span 与类型描述同形。
   解析器在类型位只认识名字，Sema 解析后 TypeKind 丢失「写的是枚举名」，
   所以名字类（typeName 非空且能查到）优先按名字写，保证两处文本一致。 */
std::string Checker::fnDescText(TypeKind kind, TypeKind pointee, const std::string& typeName,
                                const std::string& altName, bool volatilePointee, bool constPointee, int ptrDepth) const {
  if (kind == TypeKind::Fn || kind == TypeKind::Closure) return typeName;
  if (kind == TypeKind::Span) return "span[" + typeName + "]";
  if (kind == TypeKind::Array) return "array[" + typeName + "]";
  if (kind == TypeKind::FixedArray || kind == TypeKind::Fixed || kind == TypeKind::Vector) return typeName;
  if (kind == TypeKind::List) return "list[" + typeName + "]";
  if (kind == TypeKind::Set) return "set[" + typeName + "]";
  if (kind == TypeKind::Map) return "map[" + typeName + "," + altName + "]";
  if (kind == TypeKind::Ptr) {
    const int depth = effectivePtrDepth(kind, ptrDepth);
    std::string text;
    if (pointee == TypeKind::None || pointee == TypeKind::Void) {
      text = typeName.empty() ? std::string(nameOf(kind)) : typeName;
    } else {
      const std::string base = (pointee == TypeKind::Struct || pointee == TypeKind::Union)
        ? typeName
        : (typeName.empty() ? std::string(nameOf(pointee)) : typeName);
      text = base + std::string(static_cast<std::size_t>(depth), '*');
    }
    if (constPointee && volatilePointee) return "const volatile " + text;
    if (constPointee) return "const " + text;
    return volatilePointee ? "volatile " + text : text;
  }
  if (!typeName.empty()
    && (findEnum(typeName) != nullptr || findStruct(typeName) != nullptr || findUnion(typeName) != nullptr
      || findClass(typeName) != nullptr || findInterface(typeName) != nullptr
      || isSyntheticTypeDesc(typeName))) {
    return typeName;
  }
  return nameOf(kind);
}

std::string Checker::fnSignatureOf(const Function& function, bool closure) const {
  std::string text = function.fails ? (closure ? "@Fails closure(" : "@Fails fn(")
                                    : (closure ? "closure(" : "fn(");
  for (std::size_t index = 0; index < function.params.size(); index += 1) {
    if (index > 0) text += ",";
    const Param& param = function.params[index];
    if (param.mode == ParamMode::Out) text += "out ";
    else if (param.mode == ParamMode::Ref) text += "ref ";
    text += fnDescText(param.type, param.pointee, param.typeName, param.altName, param.volatilePointee, param.constPointee, param.ptrDepth);
  }
  text += "):";
  text += fnDescText(function.ret, function.retPointee, function.retName, function.retAltName,
                     function.retVolatilePointee, function.retConstPointee, function.retPtrDepth);
  return text;
}

/* ZCP3 的间接调用与直接调用共享聚合 ABI：按值 struct/union/span 逐字展平，
   聚合返回使用隐藏目的槽。legacy 没有这条编组路径，仍明确拒绝聚合 fn 签名。 */
void Checker::validateFnTypeText(const std::string& text) const {
  std::vector<std::string> params;
  std::string ret;
  if (!fnTypeParts(text, params, ret)) {
    if (closureTypeText(text)) fail("闭包签名不完整 " + text);
    fail("函数指针签名不完整 " + text);
  }
  const bool mentionsClosure = text.find("closure(") != std::string::npos;
  if (mentionsClosure) {
    if (version_ < 2) fail("闭包需要 #VERSION 2");
    if (!zcp3_) fail("closure 闭包只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
    if (shared_ || pie_) fail("闭包不能跨映像传递：动态库/PIE 不使用 closure");
  }
  if (zcp3_) return;
  if (text.find("float32") != std::string::npos || text.find("long double") != std::string::npos) {
    fail("float32/long double 只在 ZCP3/ZBIN 后端支持（-legacy 不支持）");
  }
  auto rejectAggregate = [&](const std::string& desc) {
    std::string rest;
    fnParamMode(desc, rest);
    {
      std::string base;
      int stars = 0;
      if (pointerDescriptorStars(rest, base, stars)) validatePointerDescShape(rest);
    }
    {
      std::string elem;
      long long count = 0;
      if (splitFixedArrayText(rest, elem, count)) {
        fail("定长数组只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
      }
      {
        int frac = 0;
        std::string velem;
        long long vcount = 0;
        if (splitFixedTypeText(rest, frac)) {
          fail("定点 fixed[F] 只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
        }
        if (splitVectorTypeText(rest, velem, vcount)) {
          fail("向量 vector[T, N] 只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
        }
      }
    }
    if (rest.rfind("span[", 0) == 0) {
      fail("fn 的签名只接受单字类型，span 要写成 span 变量再多加一层地址或用指针 " + desc);
    }
    if (findStruct(rest) != nullptr) fail("fn 的签名只接受单字类型，结构体要传指针 " + desc);
    if (findUnion(rest) != nullptr) fail("fn 的签名只接受单字类型，union 要传指针 " + desc);
  };
  for (const std::string& param : params) rejectAggregate(param);
  if (ret != "void") rejectAggregate(ret);
}

/* `&函数名`：值 = 函数标签的代码地址。导入函数没有本映像的地址，
   指令函数不是真函数体，两者都拒绝（跨映像限制的编译期一半）。 */
void Checker::checkExprFnAddress(Expr& expr) {
  if (expr.kids.size() != 1 || expr.kids[0].kind != Expr::Kind::Name) {
    fail("& 只能取变量或函数的地址（不支持闭包/绑定方法）");
  }
  const std::string& name = expr.kids[0].text;
  const Function& self = (*functions_)[static_cast<std::size_t>(self_)];
  std::vector<std::string> candidates;
  if (name.find("::") == std::string::npos) {
    candidates = lookupNameCandidates(NameCategory::Function, name);
    if (candidates.empty()) candidates.assign(1, name);
  } else {
    candidates.assign(1, name);
  }
  const std::set<std::string> wanted(candidates.begin(), candidates.end());
  std::vector<int> matches;
  for (const int index : self.visible) {
    const Function& function = (*functions_)[static_cast<std::size_t>(index)];
    if (wanted.count(function.name) == 0) continue;
    matches.push_back(index);
  }
  if (matches.size() > 1) {
    std::set<std::string> targetNames;
    for (const int index : matches) {
      targetNames.insert((*functions_)[static_cast<std::size_t>(index)].name);
    }
    if (targetNames.size() > 1) {
      std::string list;
      for (const std::string& item : targetNames) {
        if (!list.empty()) list += "、";
        list += item;
      }
      fail("取函数地址 " + name + " 有歧义：候选 " + list);
    }
    /* 同名重载取地址要消歧，这一版不做函数指针强转——直接拒绝。 */
    fail("取函数地址时不能有多个同名重载 " + name);
  }
  const int found = matches.empty() ? -1 : matches[0];
  if (found < 0) fail("& 只能取变量或函数的地址（不支持闭包/绑定方法）");
  Function& target = (*functions_)[static_cast<std::size_t>(found)];
  if (target.imported) fail("不能取导入函数的地址：函数指针不能跨映像传递 " + name);
  if (!target.opcode.empty()) fail("指令函数没有地址 " + name);
  /* 取地址等于拿到调用能力：@Callfun 与 private 的边界同直接调用一致。 */
  if (target.callfunNone) fail("取地址被 @Callfun 禁止 " + name);
  if (!target.callfun.empty()) {
    std::string file = self.origin;
    const std::size_t slash = file.find_last_of("/\\");
    if (slash != std::string::npos) file = file.substr(slash + 1);
    bool allowed = false;
    for (const std::string& item : target.callfun) {
      if (item == file) allowed = true;
    }
    if (!allowed) fail("调用链不允许 " + file + " 取 " + name + " 的地址");
  }
  checkMethodAccess(target);
  const std::string text = fnSignatureOf(target);
  validateFnTypeText(text);
  target.addressed = true;
  expr.kind = Expr::Kind::FnAddr;
  expr.integer = found;
  expr.text = target.name;
  expr.kids.clear();
  expr.type = TypeKind::Fn;
  expr.pointee = TypeKind::None;
  expr.ptrDepth = 0;
  expr.volatilePointee = false;
  expr.constPointee = false;
  expr.readonly = false;
  expr.typeName = text;
  expr.alt = TypeKind::None;
  expr.altName.clear();
}

void Checker::checkExprFnCall(Expr& expr, bool prepared) {
  if (expr.kids.empty()) fail("函数指针调用缺少被调值");
  if (!prepared) {
    checkExpr(expr.kids[0]);
    for (std::size_t index = 1; index < expr.kids.size(); index += 1) checkExpr(expr.kids[index]);
  }
  const Expr& callee = expr.kids[0];
  if (callee.type == TypeKind::Closure) {
    checkExprClosureCall(expr, true);
    return;
  }
  if (callee.type != TypeKind::Fn) fail("间接调用只能用于 fn 或 closure 值");
  std::vector<std::string> params;
  std::string ret;
  if (!fnTypeParts(callee.typeName, params, ret)) fail("函数指针签名不完整 " + callee.typeName);
  validateFnTypeText(callee.typeName);
  if (params.size() + 1 != expr.kids.size()) fail("函数指针调用的实参个数不对");
  for (std::size_t index = 0; index < params.size(); index += 1) {
    Expr& argument = expr.kids[index + 1];
    std::string desc;
    const ParamMode mode = fnParamMode(params[index], desc);
    Expr want;
    fillDesc(want, desc);
    if (mode != ParamMode::None) {
      if (mapSubscript(argument)) fail("map 下标不能当 out/ref 实参");
      if (!assignableLValue(argument)) fail("out/ref 形参的实参必须是可赋值左值");
      if (readonlyLValue(argument)) fail("只读指针指向的值不能作为 out/ref 实参");
      if (argument.type != want.type || argument.typeName != want.typeName
        || (want.type == TypeKind::Ptr && (argument.pointee != want.pointee
          || argument.volatilePointee != want.volatilePointee
          || argument.constPointee != want.constPointee
          || effectivePtrDepth(argument.type, argument.ptrDepth) != effectivePtrDepth(want.type, want.ptrDepth)))) {
        fail("out/ref 形参的实参类型要一致：" + typeText(argument.type, argument.typeName, argument.alt, argument.altName)
          + " 对 " + desc);
      }
      continue;
    }
    if (!fits(argument, want.type, want.typeName, want.alt, want.altName, ParamMode::None, want.pointee, want.volatilePointee, want.constPointee, want.ptrDepth)) {
      rejectForeignEnum(want.typeName, want.type, argument.typeName, argument.type);
      fail("函数指针调用的实参类型不一致：" + typeText(argument.type, argument.typeName, argument.alt, argument.altName)
        + " 对 " + desc);
    }
  }
  if (ret == "void") {
    expr.type = TypeKind::Void;
    expr.pointee = TypeKind::None;
    expr.typeName.clear();
    expr.alt = TypeKind::None;
    expr.altName.clear();
  } else {
    fillDesc(expr, ret);
  }
  expr.kind = Expr::Kind::Call;
  expr.integer = -30;
  expr.text.clear();
}

bool Checker::tryFnValueCall(Expr& expr, const std::string& memberName) {
  if (expr.integer == -4) {
    if (expr.kids.empty()) return false;
    const Field* field = findMemberField(expr.kids[0], memberName);
    if (field == nullptr || (field->type != TypeKind::Fn && field->type != TypeKind::Closure)) return false;
    checkFieldAccess(*field);
    Expr callee;
    callee.kind = Expr::Kind::Member;
    callee.text = memberName;
    callee.kids.push_back(expr.kids[0]);
    callee.prefix = expr.kids[0].type == TypeKind::Struct;
    callee.integer = field->offset;
    callee.type = field->type;
    callee.pointee = field->pointee;
    callee.ptrDepth = field->ptrDepth;
    callee.volatilePointee = field->volatilePointee;
    callee.constPointee = field->constPointee;
    callee.typeName = field->typeName;
    callee.alt = field->alt;
    callee.altName = field->altName;
    Expr call;
    call.kind = Expr::Kind::Call;
    call.integer = -30;
    call.kids.push_back(std::move(callee));
    for (std::size_t index = 1; index < expr.kids.size(); index += 1) {
      call.kids.push_back(std::move(expr.kids[index]));
    }
    expr = std::move(call);
    checkExprFnCall(expr, true);
    return true;
  }
  if (expr.integer != 0) return false;
  Slot* slot = find(expr.text);
  if (slot == nullptr || (slot->type != TypeKind::Fn && slot->type != TypeKind::Closure)) return false;
  Expr callee;
  callee.kind = Expr::Kind::Name;
  callee.text = expr.text;
  checkExprName(callee);
  Expr call;
  call.kind = Expr::Kind::Call;
  call.integer = -30;
  call.kids.push_back(std::move(callee));
  for (Expr& argument : expr.kids) call.kids.push_back(std::move(argument));
  expr = std::move(call);
  checkExprFnCall(expr, true);
  return true;
}

bool Checker::fnFailsNarrowing(const Expr& expr, TypeKind kind, const std::string& typeName) const {
  if (kind != TypeKind::Fn && kind != TypeKind::Closure) return false;
  if (expr.type != kind) return false;
  return fnSameSignature(typeName, expr.typeName) && !fnTypeFails(typeName) && fnTypeFails(expr.typeName);
}

void Checker::rejectFnArgShapes(const std::string& name, const std::vector<Expr>& args) const {
  for (const Function& function : *functions_) {
    if (function.name != name || function.params.size() != args.size()) continue;
    for (std::size_t index = 0; index < args.size(); index += 1) {
      const Param& param = function.params[index];
      if (fnFailsNarrowing(args[index], param.type, param.typeName)) {
        fail("可失败 fn 不能赋给不可失败 fn（失败性不能收窄）");
      }
    }
  }
}

const Field* Checker::findMemberField(const Expr& object, const std::string& name) const {
  if (object.type == TypeKind::Struct || (object.type == TypeKind::Ptr && object.pointee == TypeKind::Struct)) {
    const StructDecl* decl = findStruct(object.typeName);
    if (decl == nullptr) return nullptr;
    for (const Field& field : decl->fields) {
      if (field.name == name) return &field;
    }
    return nullptr;
  }
  const ClassDecl* decl = findClass(object.typeName);
  if (decl == nullptr) return nullptr;
  for (const Field& field : decl->fields) {
    if (field.name == name) return &field;
  }
  return nullptr;
}

/* 跨映像：函数指针值在一个映像内部一致（链接映像=指令编号、原生=位地址）。
   导入/导出函数、动态库与 PIE 的签名面都拒绝，避免把一边的地址带到另一边。 */
void Checker::validateFnTypes() {
  const auto descClosure = [](const std::string& text) {
    return text.find("closure(") != std::string::npos;
  };
  const auto usesClosure = [&](const auto& self, TypeKind type, TypeKind pointee,
                               const std::string& typeName, const std::string& altName) -> bool {
    (void)pointee;
    if (type == TypeKind::Closure) return true;
    if (type == TypeKind::Fn) return descClosure(typeName);
    if (typeName.find("closure(") != std::string::npos || descClosure(altName)) return true;
    if (type == TypeKind::Struct) {
      const StructDecl* decl = findStruct(typeName);
      if (decl == nullptr) return false;
      for (const Field& field : decl->fields) {
        if (self(self, field.type, field.pointee, field.typeName, field.altName)) return true;
      }
    }
    if (type == TypeKind::Union) {
      const UnionDecl* decl = findUnion(typeName);
      if (decl == nullptr) return false;
      for (const Field& field : decl->fields) {
        if (self(self, field.type, field.pointee, field.typeName, field.altName)) return true;
      }
    }
    return false;
  };
  for (const Function& function : *functions_) {
    bool fnUses = function.ret == TypeKind::Fn;
    bool usesFn = fnUses;
    bool usesClosureType = usesClosure(usesClosure, function.ret, function.retPointee, function.retName,
                                       function.retAltName);
    for (const Param& param : function.params) {
      if (param.type == TypeKind::Fn) usesFn = true;
      if (usesClosure(usesClosure, param.type, param.pointee, param.typeName, param.altName)) {
        usesClosureType = true;
      }
    }
    if (!usesFn && !usesClosureType) continue;
    const bool usesClosure = usesClosureType;
    if (usesClosure) {
      if (function.imported) fail("闭包不能跨映像传递 " + function.name);
      if (function.exported) fail("闭包不能跨映像传递：导出函数不能用 closure 参数或返回 " + function.name);
      if (!function.opcode.empty()) fail("指令函数不能用闭包 " + function.name);
      if (shared_ || pie_) fail("闭包不能跨映像传递：动态库/PIE 不使用 closure " + function.name);
      continue;
    }
    if (function.imported) fail("函数指针不能跨映像传递 " + function.name);
    if (function.exported) fail("函数指针不能跨映像传递：导出函数不能用 fn 参数或返回 " + function.name);
    if (!function.opcode.empty()) fail("指令函数不能用函数指针 " + function.name);
    if (shared_ || pie_) fail("函数指针不能跨映像传递：动态库/PIE 不使用 fn " + function.name);
  }
}

}  // namespace sema
}  // namespace obr
