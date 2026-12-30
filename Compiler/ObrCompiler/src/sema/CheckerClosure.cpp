#include "Checker.hpp"

#include "../Diagnostic.hpp"
#include "../type/Type.hpp"

#include <algorithm>
#include <functional>
#include <map>
#include <set>
#include <string>
#include <utility>
#include <vector>

namespace obr {
namespace sema {
namespace {

void collectStmtRefs(const Stmt& stmt, std::set<std::string> locals, std::vector<std::string>& refs,
                     std::set<std::string>& seen);

void collectExprRefs(const Expr& expr, const std::set<std::string>& locals, std::vector<std::string>& refs,
                     std::set<std::string>& seen) {
  if (expr.kind == Expr::Kind::Name) {
    if (expr.text.empty() || locals.count(expr.text) != 0) return;
    if (expr.text.find("::") != std::string::npos) return;
    if (seen.insert(expr.text).second) refs.push_back(expr.text);
    return;
  }
  if (expr.kind == Expr::Kind::Lambda && expr.lambda != nullptr) {
    std::set<std::string> nested = locals;
    for (const Param& param : expr.lambda->params) nested.insert(param.name);
    for (const Stmt& inner : expr.lambda->body) {
      std::set<std::string> scope = nested;
      collectStmtRefs(inner, scope, refs, seen);
    }
    return;
  }
  if (expr.kind == Expr::Kind::Member && expr.kids.empty()) return;
  if (expr.kind == Expr::Kind::Call && expr.integer == -4) {
    for (std::size_t index = 0; index < expr.kids.size(); index += 1) {
      collectExprRefs(expr.kids[index], locals, refs, seen);
    }
    return;
  }
  for (const Expr& kid : expr.kids) collectExprRefs(kid, locals, refs, seen);
}

void collectStmtRefs(const Stmt& stmt, std::set<std::string> locals, std::vector<std::string>& refs,
                     std::set<std::string>& seen) {
  switch (stmt.kind) {
    case Stmt::Kind::Block: {
      std::set<std::string> scope = locals;
      for (const Stmt& inner : stmt.body) collectStmtRefs(inner, scope, refs, seen);
      return;
    }
    case Stmt::Kind::Decl:
    case Stmt::Kind::Const:
      collectExprRefs(stmt.expr, locals, refs, seen);
      locals.insert(stmt.name);
      return;
    case Stmt::Kind::TupleDecl:
      collectExprRefs(stmt.expr, locals, refs, seen);
      for (const std::string& name : stmt.names) locals.insert(name);
      return;
    case Stmt::Kind::If:
    case Stmt::Kind::While:
      collectExprRefs(stmt.expr, locals, refs, seen);
      for (const Stmt& inner : stmt.body) {
        std::set<std::string> scope = locals;
        collectStmtRefs(inner, scope, refs, seen);
      }
      for (const Stmt& inner : stmt.other) {
        std::set<std::string> scope = locals;
        collectStmtRefs(inner, scope, refs, seen);
      }
      return;
    case Stmt::Kind::For: {
      std::set<std::string> scope = locals;
      for (const Stmt& inner : stmt.other) {
        if (&inner == &stmt.other[0]) {
          collectStmtRefs(inner, scope, refs, seen);
        }
      }
      collectExprRefs(stmt.expr, scope, refs, seen);
      if (stmt.other.size() > 1) collectStmtRefs(stmt.other[1], scope, refs, seen);
      for (const Stmt& inner : stmt.body) {
        std::set<std::string> bodyScope = scope;
        collectStmtRefs(inner, bodyScope, refs, seen);
      }
      return;
    }
    case Stmt::Kind::ForIn:
      collectExprRefs(stmt.expr, locals, refs, seen);
      if (stmt.declares) locals.insert(stmt.name);
      for (const Stmt& inner : stmt.body) {
        std::set<std::string> scope = locals;
        collectStmtRefs(inner, scope, refs, seen);
      }
      return;
    case Stmt::Kind::Try: {
      for (const Stmt& inner : stmt.body) {
        std::set<std::string> scope = locals;
        collectStmtRefs(inner, scope, refs, seen);
      }
      std::set<std::string> catchScope = locals;
      if (!stmt.name.empty()) catchScope.insert(stmt.name);
      for (const Stmt& inner : stmt.other) {
        std::set<std::string> scope = catchScope;
        collectStmtRefs(inner, scope, refs, seen);
      }
      return;
    }
    case Stmt::Kind::Switch:
      collectExprRefs(stmt.expr, locals, refs, seen);
      for (const Stmt& arm : stmt.body) {
        collectExprRefs(arm.expr, locals, refs, seen);
        for (const Stmt& inner : arm.body) {
          std::set<std::string> scope = locals;
          collectStmtRefs(inner, scope, refs, seen);
        }
      }
      return;
    default:
      collectExprRefs(stmt.expr, locals, refs, seen);
      for (const Stmt& inner : stmt.body) {
        std::set<std::string> scope = locals;
        collectStmtRefs(inner, scope, refs, seen);
      }
      for (const Stmt& inner : stmt.other) {
        std::set<std::string> scope = locals;
        collectStmtRefs(inner, scope, refs, seen);
      }
      return;
  }
}

const Field* findClassField(const ClassDecl* decl, const std::string& name) {
  if (decl == nullptr) return nullptr;
  for (const Field& field : decl->fields) {
    if (field.name == name) return &field;
  }
  return nullptr;
}

}  // namespace

std::string Checker::closureHelperLabel(int id) const {
  return "__obr_closure_" + std::to_string(id);
}

void Checker::appendPendingClosures() {
  if (pendingClosures_.empty()) return;
  std::vector<PendingClosure> items;
  items.swap(pendingClosures_);
  for (PendingClosure& item : items) {
    const int index = static_cast<int>(functions_->size());
    if (item.def != nullptr) item.def->functionIndex = index;
    functions_->push_back(std::move(item.function));
  }
}

void Checker::finishClosureExpr(Expr& expr, std::shared_ptr<LambdaDef> def) {
  const Function& outer = (*functions_)[static_cast<std::size_t>(self_)];
  Function sig;
  sig.fails = def->fails;
  sig.params = def->params;
  sig.ret = def->ret;
  sig.retPointee = def->retPointee;
  sig.retPtrDepth = def->retPtrDepth;
  sig.retVolatilePointee = def->retVolatilePointee;
  sig.retConstPointee = def->retConstPointee;
  sig.retAlt = def->retAlt;
  sig.retName = def->retName;
  sig.retAltName = def->retAltName;
  def->signature = fnSignatureOf(sig, true);
  validateFnTypeText(def->signature);
  const int id = ++nextClosureId_;
  Function fn;
  fn.name = closureHelperLabel(id);
  fn.line = def->line > 0 ? def->line : outer.line;
  fn.origin = outer.origin;
  fn.module = outer.module;
  fn.scope = outer.scope;
  fn.file = outer.file;
  fn.fromHeader = outer.fromHeader;
  fn.owner = def->owner.empty() ? outer.owner : def->owner;
  fn.visible = outer.visible;
  fn.fails = def->fails;
  fn.isClosure = true;
  fn.addressed = true;
  fn.ret = def->ret;
  fn.retPointee = def->retPointee;
  fn.retPtrDepth = def->retPtrDepth;
  fn.retVolatilePointee = def->retVolatilePointee;
  fn.retConstPointee = def->retConstPointee;
  fn.retAlt = def->retAlt;
  fn.retName = def->retName;
  fn.retAltName = def->retAltName;
  Param env;
  env.type = TypeKind::Long;
  env.name = "__obr_closure_env";
  fn.params.push_back(env);
  for (const Param& param : def->params) fn.params.push_back(param);
  fn.captures = def->captures;
  fn.body = def->body;
  pendingClosures_.push_back(PendingClosure{def, std::move(fn)});
  expr.kind = Expr::Kind::Lambda;
  expr.integer = id;
  expr.type = TypeKind::Closure;
  expr.pointee = TypeKind::None;
  expr.ptrDepth = 0;
  expr.volatilePointee = false;
  expr.constPointee = false;
  expr.readonly = false;
  expr.alt = TypeKind::None;
  expr.typeName = def->signature;
  expr.altName.clear();
  expr.kids.clear();
  expr.lambda = std::move(def);
}

void Checker::checkExprLambda(Expr& expr) {
  if (!zcp3_) fail("闭包 lambda 只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
  if (version_ < 2) fail("闭包/lambda 需要 #VERSION 2");
  if (expr.lambda == nullptr) fail("lambda 表达式缺少定义");
  if (expr.type == TypeKind::Closure && expr.integer > 0 && !expr.lambda->signature.empty()) return;
  std::shared_ptr<LambdaDef> def = expr.lambda;
  for (Param& param : def->params) {
    resolveType(param.type, param.pointee, param.ptrDepth, param.typeName);
    if (param.type == TypeKind::None) fail("lambda 参数类型不完整 " + param.typeName);
    repair(param.type, param.pointee, param.ptrDepth, param.alt, param.typeName, param.altName);
    if (param.type == TypeKind::Void) fail("lambda 的参数不能是 void");
  }
  TypeKind ret = def->ret;
  resolveType(ret, def->retPointee, def->retPtrDepth, def->retName);
  if (ret == TypeKind::None) fail("没有类型 " + def->retName);
  repair(ret, def->retPointee, def->retPtrDepth, def->retAlt, def->retName, def->retAltName);
  def->ret = ret;
  std::vector<std::string> refs;
  std::set<std::string> seen;
  std::set<std::string> locals;
  for (const Param& param : def->params) locals.insert(param.name);
  for (const Stmt& stmt : def->body) {
    std::set<std::string> scope = locals;
    collectStmtRefs(stmt, scope, refs, seen);
  }
  const Function& outer = (*functions_)[static_cast<std::size_t>(self_)];
  std::set<std::string> captured;
  auto addCapture = [&](const std::string& name, Expr valueExpr) {
    if (captured.count(name) != 0) return;
    captured.insert(name);
    ClosureCapture cap;
    cap.name = name;
    cap.type = valueExpr.type;
    cap.pointee = valueExpr.pointee;
    cap.ptrDepth = valueExpr.ptrDepth;
    cap.volatilePointee = valueExpr.volatilePointee;
    cap.constPointee = valueExpr.constPointee;
    cap.alt = valueExpr.alt;
    cap.typeName = valueExpr.typeName;
    cap.altName = valueExpr.altName;
    cap.words = valueWords(cap.type, cap.typeName);
    def->captures.push_back(std::move(cap));
    def->captureExprs.push_back(std::move(valueExpr));
  };
  for (const std::string& ref : refs) {
    Slot* slot = find(ref);
    if (slot != nullptr) {
      for (const Param& param : outer.params) {
        if (param.name == ref && param.mode == ParamMode::Out) {
          fail("lambda 不能捕获 out 形参 " + ref);
        }
      }
      Expr valueExpr;
      valueExpr.kind = Expr::Kind::Name;
      valueExpr.text = ref;
      checkExpr(valueExpr);
      addCapture(ref, std::move(valueExpr));
      continue;
    }
    if (!outer.owner.empty()) {
      const ClassDecl* decl = findClass(outer.owner);
      if (findClassField(decl, ref) != nullptr) {
        if (captured.count("this") == 0) {
          Expr thisExpr;
          thisExpr.kind = Expr::Kind::Name;
          thisExpr.text = "this";
          checkExpr(thisExpr);
          addCapture("this", std::move(thisExpr));
        }
      }
    }
  }
  def->owner = outer.owner.empty() ? def->owner : outer.owner;
  for (const Param& param : def->params) {
    if (param.name.empty()) fail("lambda 参数缺少名字");
  }
  finishClosureExpr(expr, std::move(def));
}

bool Checker::tryBoundMethodClosure(Expr& expr) {
  if (expr.kids.size() != 1 || expr.kids[0].kind != Expr::Kind::Member || expr.kids[0].kids.empty()) return false;
  const Expr& member = expr.kids[0];
  const std::string methodName = member.text;
  Expr receiver = member.kids[0];
  checkExpr(receiver);
  const Function* method = nullptr;
  if (receiver.type == TypeKind::Ptr && !receiver.typeName.empty() && findClass(receiver.typeName) != nullptr) {
    std::string cursor = receiver.typeName;
    while (!cursor.empty() && method == nullptr) {
      std::vector<const Function*> matches;
      for (const Function& fn : *functions_) {
        if (fn.owner != cursor) continue;
        if (shortFunctionName(fn.name) != methodName) continue;
        matches.push_back(&fn);
      }
      if (matches.size() > 1) fail("绑定方法不能有多个同名重载 " + methodName);
      if (matches.size() == 1) {
        if (isConstructor(*matches[0])) fail("不能绑定构造函数 " + methodName);
        method = matches[0];
        break;
      }
      const ClassDecl* decl = findClass(cursor);
      cursor = decl == nullptr ? std::string() : decl->base;
    }
    if (method == nullptr) {
      for (const ClassDecl& cls : *classes_) {
        for (const Field& field : cls.fields) {
          if (field.name == methodName) return false;
        }
      }
      fail("类 " + receiver.typeName + " 没有方法 " + methodName);
    }
  } else if (receiver.type == TypeKind::Interface && !receiver.typeName.empty()) {
    const InterfaceDecl* iface = findInterface(receiver.typeName);
    if (iface == nullptr) fail("没有接口 " + receiver.typeName);
    std::vector<const Function*> matches;
    for (const Function& fn : iface->methods) {
      if (shortFunctionName(fn.name) == methodName) matches.push_back(&fn);
    }
    if (matches.empty()) fail("接口 " + receiver.typeName + " 没有方法 " + methodName);
    if (matches.size() > 1) fail("绑定方法不能有多个同名重载 " + methodName);
    method = matches[0];
  } else {
    /* 结构体/union 字段或普通表达式：交给普通成员/取址路径处理。 */
    return false;
  }
  if (!zcp3_) fail("绑定方法闭包只在 ZCP3/ZBIN 后端支持（-legacy 不支持）");
  if (version_ < 2) fail("绑定方法闭包需要 #VERSION 2");
    checkMethodAccess(*method);
  auto def = std::make_shared<LambdaDef>();
  def->boundMethod = true;
  def->fails = method->fails;
  def->line = (*functions_)[static_cast<std::size_t>(self_)].line;
  def->owner = receiver.type == TypeKind::Ptr ? receiver.typeName : std::string();
  const bool classReceiver = receiver.type == TypeKind::Ptr;
  const std::size_t firstParam = classReceiver ? 1 : 0;
  for (std::size_t index = firstParam; index < method->params.size(); index += 1) {
    def->params.push_back(method->params[index]);
  }
  def->ret = method->ret;
  def->retPointee = method->retPointee;
  def->retPtrDepth = method->retPtrDepth;
  def->retVolatilePointee = method->retVolatilePointee;
  def->retConstPointee = method->retConstPointee;
  def->retAlt = method->retAlt;
  def->retName = method->retName;
  def->retAltName = method->retAltName;
  ClosureCapture cap;
  cap.name = "this";
  cap.type = receiver.type;
  cap.pointee = receiver.pointee;
  cap.ptrDepth = receiver.ptrDepth;
  cap.volatilePointee = receiver.volatilePointee;
  cap.constPointee = receiver.constPointee;
  cap.alt = receiver.alt;
  cap.typeName = receiver.typeName;
  cap.altName = receiver.altName;
  cap.words = valueWords(cap.type, cap.typeName);
  def->captures.push_back(std::move(cap));
  def->captureExprs.push_back(std::move(receiver));
  Expr call;
  call.kind = Expr::Kind::Call;
  call.integer = -4;
  call.text = methodName;
  Expr self;
  self.kind = Expr::Kind::Name;
  self.text = "this";
  call.kids.push_back(std::move(self));
  for (const Param& param : def->params) {
    Expr arg;
    arg.kind = Expr::Kind::Name;
    arg.text = param.name;
    call.kids.push_back(std::move(arg));
  }
  Stmt stmt;
  stmt.line = def->line;
  if (method->ret == TypeKind::Void) {
    stmt.kind = Stmt::Kind::Expr;
  } else {
    stmt.kind = Stmt::Kind::Return;
  }
  stmt.expr = std::move(call);
  def->body.push_back(std::move(stmt));
  finishClosureExpr(expr, std::move(def));
  return true;
}

void Checker::checkExprClosureCall(Expr& expr, bool prepared) {
  if (expr.kids.empty()) fail("闭包调用缺少被调值");
  if (!prepared) {
    checkExpr(expr.kids[0]);
    for (std::size_t index = 1; index < expr.kids.size(); index += 1) checkExpr(expr.kids[index]);
  }
  const Expr& callee = expr.kids[0];
  if (callee.type != TypeKind::Closure) fail("间接调用只能用于 fn 或 closure 值");
  std::vector<std::string> params;
  std::string ret;
  if (!fnTypeParts(callee.typeName, params, ret)) fail("闭包签名不完整 " + callee.typeName);
  validateFnTypeText(callee.typeName);
  if (params.size() + 1 != expr.kids.size()) fail("闭包调用的实参个数不对");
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
        fail("闭包调用的 out/ref 实参类型要一致：" +
             typeText(argument.type, argument.typeName, argument.alt, argument.altName) + " 对 " + desc);
      }
      continue;
    }
    if (!fits(argument, want.type, want.typeName, want.alt, want.altName, ParamMode::None, want.pointee,
              want.volatilePointee, want.constPointee, want.ptrDepth)) {
      rejectForeignEnum(want.typeName, want.type, argument.typeName, argument.type);
      fail("闭包调用的实参类型不一致：" +
           typeText(argument.type, argument.typeName, argument.alt, argument.altName) + " 对 " + desc);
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

}  // namespace sema
}  // namespace obr
