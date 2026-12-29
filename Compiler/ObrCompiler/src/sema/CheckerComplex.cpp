#include "Checker.hpp"

#include "../Diagnostic.hpp"
#include "../type/Type.hpp"

#include <string>
#include <utility>
#include <vector>

namespace obr {
namespace sema {

namespace {

Expr complexName(const std::string& name) {
  Expr expr;
  expr.kind = Expr::Kind::Name;
  expr.text = name;
  return expr;
}

Expr complexMember(Expr base, const std::string& field) {
  Expr expr;
  expr.kind = Expr::Kind::Member;
  expr.text = field;
  expr.kids.push_back(std::move(base));
  return expr;
}

Expr complexLong(long long value) {
  Expr expr;
  expr.kind = Expr::Kind::LitInt;
  expr.integer = value;
  expr.type = TypeKind::Long;
  return expr;
}

Expr complexBinary(Tok op, Expr left, Expr right) {
  Expr expr;
  expr.kind = Expr::Kind::Binary;
  expr.op = op;
  expr.kids.push_back(std::move(left));
  expr.kids.push_back(std::move(right));
  return expr;
}

Expr complexUnary(Tok op, Expr kid) {
  Expr expr;
  expr.kind = Expr::Kind::Unary;
  expr.op = op;
  expr.kids.push_back(std::move(kid));
  return expr;
}

Expr complexAgg(const std::string& desc, Expr re, Expr im) {
  Expr expr;
  expr.kind = Expr::Kind::AggregateInit;
  expr.text = desc;
  expr.labels = {"re", "im"};
  expr.kids.push_back(std::move(re));
  expr.kids.push_back(std::move(im));
  return expr;
}

Stmt complexDecl(TypeKind type, const std::string& name, Expr init) {
  Stmt stmt;
  stmt.kind = Stmt::Kind::Decl;
  stmt.type = type;
  stmt.name = name;
  stmt.expr = std::move(init);
  return stmt;
}

Stmt complexAssign(const std::string& name, Expr value) {
  Stmt stmt;
  stmt.kind = Stmt::Kind::Expr;
  Expr assign;
  assign.kind = Expr::Kind::Assign;
  assign.op = Tok::Assign;
  assign.kids.push_back(complexName(name));
  assign.kids.push_back(std::move(value));
  stmt.expr = std::move(assign);
  return stmt;
}

Stmt complexIf(Expr cond, std::vector<Stmt> body, std::vector<Stmt> other = {}) {
  Stmt stmt;
  stmt.kind = Stmt::Kind::If;
  stmt.expr = std::move(cond);
  stmt.body = std::move(body);
  stmt.other = std::move(other);
  return stmt;
}

Stmt complexReturn(Expr value) {
  Stmt stmt;
  stmt.kind = Stmt::Kind::Return;
  stmt.expr = std::move(value);
  return stmt;
}

Expr complexAnd(Expr left, Expr right) {
  return complexBinary(Tok::And, std::move(left), std::move(right));
}

Expr complexOr(Expr left, Expr right) {
  return complexBinary(Tok::Or, std::move(left), std::move(right));
}

}  // namespace

Expr Checker::makeZeroScalarDesc(const std::string& elemDesc) {
  if (elemDesc == "float32") return makeFloat32Constant(0);
  if (elemDesc == "long double") return makeLongDoubleConstant(Float128Bits{0, 0});
  Expr expr;
  expr.kind = Expr::Kind::LitFloat;
  expr.number = 0.0;
  expr.type = elemDesc == "double" ? TypeKind::Double : TypeKind::Float;
  return expr;
}

Expr Checker::makeComplexMember(const std::string& baseName, const std::string& field) const {
  return complexMember(complexName(baseName), field);
}

Expr Checker::makeHelperCall(int fakeId, const Function& helper, std::vector<Expr> args) const {
  Expr call;
  call.kind = Expr::Kind::Call;
  call.integer = fakeId;
  call.text = helper.name;
  call.type = helper.ret;
  call.pointee = helper.retPointee;
  call.ptrDepth = helper.retPtrDepth;
  call.volatilePointee = helper.retVolatilePointee;
  call.constPointee = helper.retConstPointee;
  call.typeName = helper.retName;
  call.alt = helper.retAlt;
  call.altName = helper.retAltName;
  call.kids = std::move(args);
  return call;
}

void Checker::checkVectorCtor(Expr& expr) {
  std::string elemDesc;
  long long count = 0;
  if (!splitVectorTypeText(expr.text, elemDesc, count)) fail("向量构造缺少类型参数");
  if (!zcp3_) fail("向量 vector[T, N] 只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
  validateVectorDesc(expr.text);
  const TypeKind elemKind = kindOfName(elemDesc);
  if (expr.kids.empty()) fail("vector[T, N] 构造至少需要一个实参（N 个元素或一个广播标量）");
  if (static_cast<long long>(expr.kids.size()) != count && expr.kids.size() != 1) {
    fail("vector[T, N] 构造需要 N=" + std::to_string(count) + " 个元素实参，或一个广播标量");
  }
  for (Expr& kid : expr.kids) {
    checkExpr(kid);
    if (!numeric(kid.type) && kid.type != TypeKind::Char && kid.type != TypeKind::Boolean) {
      fail("vector[T, N] 的构造实参必须是标量数值、char 或 boolean");
    }
  }
  expr.integer = -50;
  expr.type = TypeKind::Vector;
  expr.typeName = expr.text;
  expr.pointee = elemKind;
  expr.ptrDepth = 0;
  expr.volatilePointee = false;
  expr.constPointee = false;
  expr.readonly = false;
  expr.alt = TypeKind::None;
  expr.altName.clear();
}

bool Checker::tryBuiltinTypeConstructor(Expr& expr) {
  if (expr.integer != 0 || expr.text.empty()) return false;
  const bool propagates = expr.propagates;
  {
    const std::size_t scope = expr.text.find("::");
    if (scope != std::string::npos) {
      const std::string head = expr.text.substr(0, scope);
      const std::string method = expr.text.substr(scope + 2);
      int frac = 0;
      if (splitFixedTypeText(head, frac)) {
        if (!zcp3_) fail("定点 fixed[F] 只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
        if (frac < 0 || frac > 31) fail("fixed 小数位数 F 必须在 0..31 之间");
        if (method != "fromRaw") fail("fixed 只有 fromRaw 静态构造（fixed[F]::fromRaw(整数)）");
        if (expr.kids.size() != 1) fail("fixed[F]::fromRaw 需要一个整数原始值");
        checkExpr(expr.kids[0]);
        if (!integral(expr.kids[0].type) && expr.kids[0].type != TypeKind::Char
          && expr.kids[0].type != TypeKind::Boolean) {
          fail("fixed[F]::fromRaw 的原始值必须是整数");
        }
        expr.kind = Expr::Kind::Call;
        expr.integer = -40;
        expr.text = fixedTypeText(frac);
        expr.type = TypeKind::Fixed;
        expr.typeName = fixedTypeText(frac);
        expr.pointee = TypeKind::None;
        expr.ptrDepth = 0;
        expr.propagates = propagates;
        return true;
      }
      std::string cbase;
      std::vector<std::string> cargs;
      if (splitSyntheticTypeText(head, cbase, cargs) && cbase == "complex") {
        fail("complex 没有静态方法 " + method + "（构造写 complex[T](re, im)）");
      }
    }
  }
  int fixedFrac = 0;
  if (splitFixedTypeText(expr.text, fixedFrac)) {
    if (!zcp3_) fail("定点 fixed[F] 只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
    if (fixedFrac < 0 || fixedFrac > 31) fail("fixed 小数位数 F 必须在 0..31 之间");
    if (expr.kids.size() != 1) fail("fixed[F](值) 构造需要一个标量参数");
    Expr cast;
    cast.kind = Expr::Kind::Cast;
    cast.type = TypeKind::Fixed;
    cast.typeName = fixedTypeText(fixedFrac);
    cast.kids.push_back(std::move(expr.kids[0]));
    cast.propagates = propagates;
    expr = std::move(cast);
    checkExprCast(expr);
    return true;
  }
  std::string vectorElem;
  long long vectorCount = 0;
  if (splitVectorTypeText(expr.text, vectorElem, vectorCount)) {
    checkVectorCtor(expr);
    return true;
  }
  const bool bareComplex = expr.text == "complex";
  std::string complexDesc;
  if (bareComplex) {
    if (hasUserValueName("complex")) return false;
    if (expr.kids.size() < 1 || expr.kids.size() > 2) {
      fail("complex 构造要写成 complex(re, im) 或 complex[T](re, im)");
    }
    for (Expr& kid : expr.kids) checkExpr(kid);
    TypeKind elemKind = expr.kids[0].type;
    if (!floating(elemKind)) {
      fail("complex 类型推断需要浮点分量；请写显式 complex[T](re, im)");
    }
    for (const Expr& kid : expr.kids) {
      if (kid.type != elemKind) fail("complex 类型推断要求所有分量同类型；请写显式 complex[T](re, im)");
    }
    complexDesc = syntheticTypeText("complex", {fnDescText(elemKind, TypeKind::None, "", "", false, false, 0)});
  } else {
    std::string cbase;
    std::vector<std::string> cargs;
    if (!splitSyntheticTypeText(expr.text, cbase, cargs) || cbase != "complex") return false;
    complexDesc = expr.text;
  }
  if (!zcp3_) fail("complex 复数值类型只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
  validateComplexDesc(complexDesc);
  std::string elemDesc;
  isComplexDesc(complexDesc, elemDesc);
  ensureSyntheticType(complexDesc);
  if (expr.kids.size() < 1 || expr.kids.size() > 2) {
    fail("complex[T](re, im) 构造需要 1 或 2 个分量");
  }
  for (Expr& kid : expr.kids) {
    checkExpr(kid);
    if (!numeric(kid.type) && kid.type != TypeKind::Char && kid.type != TypeKind::Boolean) {
      fail("complex 的分量必须是数值、char 或 boolean");
    }
  }
  Expr im = expr.kids.size() == 2 ? std::move(expr.kids[1]) : makeZeroScalarDesc(elemDesc);
  Expr re = std::move(expr.kids[0]);
  Expr out = complexAgg(complexDesc, std::move(re), std::move(im));
  out.type = TypeKind::Struct;
  out.typeName = complexDesc;
  out.pointee = TypeKind::None;
  out.ptrDepth = 0;
  out.alt = TypeKind::None;
  out.altName.clear();
  out.volatilePointee = false;
  out.constPointee = false;
  out.readonly = false;
  out.propagates = propagates;
  expr = std::move(out);
  return true;
}

void Checker::checkExprComplexMethod(Expr& expr) {
  Expr& receiver = expr.kids[0];
  std::string elem;
  if (receiver.type != TypeKind::Struct || !isComplexDesc(receiver.typeName, elem)) {
    fail("成员调用对象不是 complex 值");
  }
  const std::string desc = receiver.typeName;
  ensureSyntheticType(desc);
  const std::string method = expr.text;
  const std::size_t argc = expr.kids.size() - 1;
  if (method == "real" || method == "imag") {
    if (argc != 0) fail("complex::" + method + " 不接受参数");
    const Field* field = findSyntheticField(desc, method == "real" ? "re" : "im");
    if (field == nullptr) fail("complex 合成值类型布局不完整 " + desc);
    const bool propagates = expr.propagates;
    Expr member = makeCheckedMemberExpr(std::move(receiver), *field);
    member.propagates = propagates;
    expr = std::move(member);
    return;
  }
  if (method == "conj") {
    if (argc != 0) fail("complex::conj 不接受参数");
    const int fakeId = requestComplexHelper(desc, "conj");
    const std::size_t index = static_cast<std::size_t>(-1000 - fakeId);
    if (index >= pendingValueHelpers_.size()) fail("内部 complex 助手编号越界");
    const Function& helper = pendingValueHelpers_[index].function;
    Expr call = makeHelperCall(fakeId, helper, {std::move(receiver)});
    call.propagates = expr.propagates;
    expr = std::move(call);
    return;
  }
  if (method == "abs") {
    fail("complex::abs 暂不支持（当前语言没有平方根内建；请读取 .re/.im 自行计算）");
  }
  fail("complex 只有 re、im 字段和 conj()、real()、imag() 方法");
}

bool Checker::rewriteComplexCompound(Expr& expr) {
  if (expr.kids.size() < 2) return false;
  Expr& target = expr.kids[0];
  if (target.type != TypeKind::Struct) return false;
  std::string elem;
  if (!isComplexDesc(target.typeName, elem)) return false;
  const std::string desc = target.typeName;
  ensureSyntheticType(desc);
  if (expr.kids[1].type != TypeKind::Struct || expr.kids[1].typeName != desc) {
    fail("complex 复合赋值两侧类型必须相同（complex 不支持与实数隐式混算）");
  }
  std::string op;
  if (expr.op == Tok::PlusEq) op = "add";
  else if (expr.op == Tok::MinusEq) op = "sub";
  else if (expr.op == Tok::StarEq) op = "mul";
  else if (expr.op == Tok::SlashEq) op = "div";
  else fail("complex 复合赋值只支持 += -= *= /=");
  const int fakeId = requestComplexHelper(desc, op);
  const std::size_t index = static_cast<std::size_t>(-1000 - fakeId);
  if (index >= pendingValueHelpers_.size()) fail("内部 complex 助手编号越界");
  const Function& helper = pendingValueHelpers_[index].function;
  Expr lhsCopy = expr.kids[0];
  Expr rhs = std::move(expr.kids[1]);
  Expr call = makeHelperCall(fakeId, helper, {std::move(lhsCopy), std::move(rhs)});
  Expr assign;
  assign.kind = Expr::Kind::Assign;
  assign.op = Tok::Assign;
  assign.kids.push_back(std::move(expr.kids[0]));
  assign.kids.push_back(std::move(call));
  assign.type = TypeKind::Struct;
  assign.typeName = desc;
  assign.pointee = TypeKind::None;
  assign.ptrDepth = 0;
  assign.alt = TypeKind::None;
  assign.altName.clear();
  expr = std::move(assign);
  return true;
}

int Checker::requestComplexHelper(const std::string& desc, const std::string& op) {
  const std::string key = desc + "::" + op;
  const auto found = valueHelperIds_.find(key);
  if (found != valueHelperIds_.end()) return found->second;
  ensureSyntheticType(desc);
  std::string fromDesc = desc;
  if (op.rfind("cast:", 0) == 0) fromDesc = op.substr(5);
  const Function& outer = (*functions_)[static_cast<std::size_t>(self_ >= 0 ? self_ : 0)];
  Function fn;
  fn.fails = false;
  fn.line = currentLine_ > 0 ? currentLine_ : outer.line;
  fn.origin = outer.origin;
  fn.module = outer.module;
  fn.scope = outer.scope;
  fn.file = outer.file;
  fn.fromHeader = outer.fromHeader;
  fn.ret = TypeKind::None;
  fn.retPointee = TypeKind::None;
  fn.retPtrDepth = 0;
  fn.retAlt = TypeKind::None;
  bool dummyVolatile = false;
  bool dummyConst = false;
  if (op == "eq" || op == "ne") {
    fn.ret = TypeKind::Boolean;
    fn.retPointee = TypeKind::None;
    fn.retPtrDepth = 0;
    fn.retAlt = TypeKind::None;
    fn.retName.clear();
    fn.retAltName.clear();
  } else {
    fillValueMetadata(fn.ret, fn.retPointee, fn.retPtrDepth, fn.retAlt, fn.retName, fn.retAltName,
                      dummyVolatile, dummyConst, desc);
  }
  fn.retVolatilePointee = false;
  fn.retConstPointee = false;
  Param first;
  first.name = "a";
  bool vol = false;
  bool cst = false;
  if (op.rfind("cast:", 0) == 0) {
    fillValueMetadata(first.type, first.pointee, first.ptrDepth, first.alt,
                      first.typeName, first.altName, vol, cst, fromDesc);
  } else {
    first.type = TypeKind::Struct;
    first.typeName = desc;
  }
  first.volatilePointee = false;
  first.constPointee = false;
  fn.params.push_back(std::move(first));
  if (op == "add" || op == "sub" || op == "mul" || op == "div" || op == "eq" || op == "ne") {
    Param second;
    second.name = "b";
    second.type = TypeKind::Struct;
    second.typeName = desc;
    fn.params.push_back(std::move(second));
  }
  appendComplexHelperBody(fn, desc, op, fromDesc);
  for (;;) {
    ++nextValueHelperId_;
    fn.name = "__obr_value_method_" + std::to_string(nextValueHelperId_);
    bool collision = hasFunction(fn.name);
    for (const PendingValueHelper& item : pendingValueHelpers_) {
      if (item.function.name == fn.name) collision = true;
    }
    if (!collision) break;
  }
  const int fakeId = -1000 - static_cast<int>(pendingValueHelpers_.size());
  pendingValueHelperFails_[fakeId] = false;
  pendingValueHelpers_.push_back(PendingValueHelper{fakeId, std::move(fn)});
  valueHelperIds_[key] = fakeId;
  return fakeId;
}

void Checker::appendComplexHelperBody(Function& fn, const std::string& desc, const std::string& op,
                                      const std::string& fromDesc) {
  std::string elemDesc;
  isComplexDesc(desc, elemDesc);
  TypeKind elemKind = TypeKind::None;
  {
    if (elemDesc == "float32") elemKind = TypeKind::Float32;
    else if (elemDesc == "float") elemKind = TypeKind::Float;
    else if (elemDesc == "double") elemKind = TypeKind::Double;
    else if (elemDesc == "long double") elemKind = TypeKind::LongDouble;
  }
  auto zero = [&]() { return makeZeroScalarDesc(elemDesc); };
  auto aRe = [&]() { return makeComplexMember("a", "re"); };
  auto aIm = [&]() { return makeComplexMember("a", "im"); };
  auto bRe = [&]() { return makeComplexMember("b", "re"); };
  auto bIm = [&]() { return makeComplexMember("b", "im"); };
  if (op == "add") {
    fn.body.push_back(complexReturn(complexAgg(desc,
      complexBinary(Tok::Plus, aRe(), bRe()), complexBinary(Tok::Plus, aIm(), bIm()))));
    return;
  }
  if (op == "sub") {
    fn.body.push_back(complexReturn(complexAgg(desc,
      complexBinary(Tok::Minus, aRe(), bRe()), complexBinary(Tok::Minus, aIm(), bIm()))));
    return;
  }
  if (op == "mul") {
    Expr re = complexBinary(Tok::Minus,
      complexBinary(Tok::Star, aRe(), bRe()),
      complexBinary(Tok::Star, aIm(), bIm()));
    Expr im = complexBinary(Tok::Plus,
      complexBinary(Tok::Star, aRe(), bIm()),
      complexBinary(Tok::Star, aIm(), bRe()));
    fn.body.push_back(complexReturn(complexAgg(desc, std::move(re), std::move(im))));
    return;
  }
  if (op == "conj") {
    fn.body.push_back(complexReturn(complexAgg(desc, aRe(), complexUnary(Tok::Minus, aIm()))));
    return;
  }
  if (op == "neg") {
    fn.body.push_back(complexReturn(complexAgg(desc,
      complexUnary(Tok::Minus, aRe()), complexUnary(Tok::Minus, aIm()))));
    return;
  }
  if (op == "eq" || op == "ne") {
    Expr eq = complexAnd(complexBinary(Tok::Eq, aRe(), bRe()),
                         complexBinary(Tok::Eq, aIm(), bIm()));
    if (op == "ne") eq = complexUnary(Tok::Not, std::move(eq));
    fn.body.push_back(complexReturn(std::move(eq)));
    return;
  }
  if (op.rfind("cast:", 0) == 0) {
    std::string toElem;
    isComplexDesc(desc, toElem);
    TypeKind targetKind = TypeKind::None;
    if (toElem == "float32") targetKind = TypeKind::Float32;
    else if (toElem == "float") targetKind = TypeKind::Float;
    else if (toElem == "double") targetKind = TypeKind::Double;
    else if (toElem == "long double") targetKind = TypeKind::LongDouble;
    auto castReal = [&]() {
      Expr cast;
      cast.kind = Expr::Kind::Cast;
      cast.type = targetKind;
      cast.kids.push_back(aRe());
      return cast;
    };
    auto castImag = [&]() {
      Expr cast;
      cast.kind = Expr::Kind::Cast;
      cast.type = targetKind;
      cast.kids.push_back(aIm());
      return cast;
    };
    fn.body.push_back(complexReturn(complexAgg(desc, castReal(), castImag())));
    return;
  }
  if (op != "div") fail("未知的 complex 助手操作 " + op);
  (void)elemDesc;
  /* 缩放 Smith 算法：NaN 传播；无穷除数对有限被除数给 0；0 除数给 NaN；
     其余按 max(|c|,|d|) 缩放后分支，避免 c^2+d^2 溢出。 */
  fn.body.push_back(complexDecl(elemKind, "__nan", complexBinary(Tok::Slash,
    complexBinary(Tok::Minus, aRe(), aRe()), complexBinary(Tok::Minus, aRe(), aRe()))));
  fn.body.push_back(complexDecl(elemKind, "__cabs", bRe()));
  fn.body.push_back(complexDecl(elemKind, "__dabs", bIm()));
  for (const std::string& name : {std::string("__cabs"), std::string("__dabs")}) {
    fn.body.push_back(complexIf(complexBinary(Tok::Lt, complexName(name), zero()),
      {complexAssign(name, complexUnary(Tok::Minus, complexName(name)))}));
    fn.body.push_back(complexIf(complexBinary(Tok::Eq, complexName(name), zero()),
      {complexAssign(name, zero())}));
  }
  auto isNaN = [&](Expr value) { return complexBinary(Tok::Ne, std::move(value), aRe()); };
  (void)isNaN;
  Expr nanCond = complexOr(
    complexOr(complexBinary(Tok::Ne, aRe(), aRe()), complexBinary(Tok::Ne, aIm(), aIm())),
    complexOr(complexBinary(Tok::Ne, bRe(), bRe()), complexBinary(Tok::Ne, bIm(), bIm())));
  fn.body.push_back(complexIf(std::move(nanCond),
    {complexReturn(complexAgg(desc, complexName("__nan"), complexName("__nan")))}));
  Expr aFinite = complexAnd(
    complexBinary(Tok::Eq, complexBinary(Tok::Minus, aRe(), aRe()), zero()),
    complexBinary(Tok::Eq, complexBinary(Tok::Minus, aIm(), aIm()), zero()));
  Stmt infIf = complexIf(std::move(aFinite),
    {complexReturn(complexAgg(desc, zero(), zero()))},
    {complexReturn(complexAgg(desc, complexName("__nan"), complexName("__nan")))});
  fn.body.push_back(complexIf(complexOr(
    complexBinary(Tok::Ne, complexBinary(Tok::Minus, complexName("__cabs"), complexName("__cabs")), zero()),
    complexBinary(Tok::Ne, complexBinary(Tok::Minus, complexName("__dabs"), complexName("__dabs")), zero())),
    {std::move(infIf)}));
  Expr zeroDiv = complexAnd(
    complexBinary(Tok::Eq, complexName("__cabs"), zero()),
    complexBinary(Tok::Eq, complexName("__dabs"), zero()));
  fn.body.push_back(complexIf(std::move(zeroDiv),
    {complexReturn(complexAgg(desc, complexName("__nan"), complexName("__nan")))}));
  fn.body.push_back(complexDecl(elemKind, "__s", complexName("__cabs")));
  fn.body.push_back(complexIf(complexBinary(Tok::Gt, complexName("__dabs"), complexName("__cabs")),
    {complexAssign("__s", complexName("__dabs"))}));
  fn.body.push_back(complexDecl(elemKind, "__c", complexBinary(Tok::Slash, bRe(), complexName("__s"))));
  fn.body.push_back(complexDecl(elemKind, "__d", complexBinary(Tok::Slash, bIm(), complexName("__s"))));
  fn.body.push_back(complexDecl(elemKind, "__ar", complexBinary(Tok::Slash, aRe(), complexName("__s"))));
  fn.body.push_back(complexDecl(elemKind, "__ai", complexBinary(Tok::Slash, aIm(), complexName("__s"))));
  fn.body.push_back(complexDecl(elemKind, "__ca", complexName("__c")));
  fn.body.push_back(complexDecl(elemKind, "__da", complexName("__d")));
  for (const std::string& name : {std::string("__ca"), std::string("__da")}) {
    fn.body.push_back(complexIf(complexBinary(Tok::Lt, complexName(name), zero()),
      {complexAssign(name, complexUnary(Tok::Minus, complexName(name)))}));
  }
  for (const std::string& name : {std::string("__r"), std::string("__den"),
                                  std::string("__nr"), std::string("__ni")}) {
    fn.body.push_back(complexDecl(elemKind, name, zero()));
  }
  std::vector<Stmt> wide;
  wide.push_back(complexAssign("__r", complexBinary(Tok::Slash, complexName("__d"), complexName("__c"))));
  wide.push_back(complexAssign("__den", complexBinary(Tok::Plus, complexName("__c"),
    complexBinary(Tok::Star, complexName("__d"), complexName("__r")))));
  wide.push_back(complexAssign("__nr", complexBinary(Tok::Slash,
    complexBinary(Tok::Plus, complexName("__ar"),
      complexBinary(Tok::Star, complexName("__ai"), complexName("__r"))),
    complexName("__den"))));
  wide.push_back(complexAssign("__ni", complexBinary(Tok::Slash,
    complexBinary(Tok::Minus, complexName("__ai"),
      complexBinary(Tok::Star, complexName("__ar"), complexName("__r"))),
    complexName("__den"))));
  std::vector<Stmt> narrow;
  narrow.push_back(complexAssign("__r", complexBinary(Tok::Slash, complexName("__c"), complexName("__d"))));
  narrow.push_back(complexAssign("__den", complexBinary(Tok::Plus, complexName("__d"),
    complexBinary(Tok::Star, complexName("__c"), complexName("__r")))));
  narrow.push_back(complexAssign("__nr", complexBinary(Tok::Slash,
    complexBinary(Tok::Plus, complexBinary(Tok::Star, complexName("__ar"), complexName("__r")),
      complexName("__ai")),
    complexName("__den"))));
  narrow.push_back(complexAssign("__ni", complexBinary(Tok::Slash,
    complexBinary(Tok::Minus, complexBinary(Tok::Star, complexName("__ai"), complexName("__r")),
      complexName("__ar")),
    complexName("__den"))));
  fn.body.push_back(complexIf(complexBinary(Tok::Ge, complexName("__ca"), complexName("__da")),
    std::move(wide), std::move(narrow)));
  fn.body.push_back(complexReturn(complexAgg(desc, complexName("__nr"), complexName("__ni"))));
}

void Checker::checkFixedVectorAssign(Expr& expr) {
  Expr& lhs = expr.kids[0];
  Expr& rhs = expr.kids[1];
  if (lhs.type == TypeKind::Fixed || rhs.type == TypeKind::Fixed) {
    if (lhs.type != TypeKind::Fixed) fail("fixed 不能赋给其他类型，要显式转换");
    if (rhs.type != TypeKind::Fixed) fail("fixed 只能赋值同 F 的 fixed 值（不支持与实数隐式混算）");
    if (lhs.typeName != rhs.typeName) {
      fail("不同小数位数 F 的 fixed 不能隐式混算，要显式转换");
    }
    if (expr.op != Tok::Assign) {
      if (expr.op == Tok::PercentEq) fail("fixed 不支持 % 运算");
      if (expr.op != Tok::PlusEq && expr.op != Tok::MinusEq
        && expr.op != Tok::StarEq && expr.op != Tok::SlashEq) {
        fail("fixed 复合赋值只支持 += -= *= /=");
      }
    }
    expr.type = TypeKind::Fixed;
    expr.typeName = lhs.typeName;
    expr.pointee = TypeKind::None;
    expr.ptrDepth = 0;
    expr.volatilePointee = false;
    expr.constPointee = false;
    expr.readonly = false;
    expr.alt = TypeKind::None;
    expr.altName.clear();
    return;
  }
  if (lhs.type != TypeKind::Vector) fail("向量不能赋给其他类型");
  if (rhs.type != TypeKind::Vector || lhs.typeName != rhs.typeName) {
    fail("向量赋值必须是相同的 vector[T, N] 类型");
  }
  std::string elem;
  long long count = 0;
  if (!splitVectorTypeText(lhs.typeName, elem, count)) fail("向量类型不完整");
  const TypeKind elemKind = kindOfName(elem);
  if (expr.op != Tok::Assign) {
    if (expr.op == Tok::PercentEq) fail("向量不支持 % 运算");
    if (expr.op != Tok::PlusEq && expr.op != Tok::MinusEq
      && expr.op != Tok::StarEq && expr.op != Tok::SlashEq) {
      fail("向量复合赋值只支持 += -= *= /=");
    }
    if (!numeric(elemKind)) fail("向量复合算术运算需要数值元素类型");
  }
  expr.type = TypeKind::Vector;
  expr.typeName = lhs.typeName;
  expr.pointee = elemKind;
  expr.ptrDepth = 0;
  expr.volatilePointee = false;
  expr.constPointee = false;
  expr.readonly = false;
  expr.alt = TypeKind::None;
  expr.altName.clear();
}

}  // namespace sema
}  // namespace obr
