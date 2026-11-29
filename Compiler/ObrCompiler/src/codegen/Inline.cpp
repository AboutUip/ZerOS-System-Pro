#include "Generator.hpp"

#include <cstdint>
#include <cstring>

namespace obr {

namespace {

struct InlineShape {
  int count = 0;
  bool open = true;
};

void walkShape(const Stmt& stmt, InlineShape& shape) {
  shape.count += 1;
  if (stmt.isStatic) shape.open = false;
  if (stmt.kind == Stmt::Kind::While || stmt.kind == Stmt::Kind::For || stmt.kind == Stmt::Kind::ForIn || stmt.kind == Stmt::Kind::Goto || stmt.kind == Stmt::Kind::Label || stmt.kind == Stmt::Kind::Zap) {
    shape.open = false;
  }
  for (const Stmt& inner : stmt.body) walkShape(inner, shape);
  for (const Stmt& inner : stmt.other) walkShape(inner, shape);
}

struct ExpandEnv {
  const std::vector<std::vector<int>>* calls = nullptr;
  const std::vector<InlineShape>* shapes = nullptr;
  const std::vector<int>* sites = nullptr;
  const std::vector<int>* zap = nullptr;
  const std::vector<int>* cyclic = nullptr;
  std::vector<int>* expanded = nullptr;
};

int expandAt(ExpandEnv& env, int index) {
  int& slot = (*env.expanded)[static_cast<std::size_t>(index)];
  if (slot != -1) return slot;
  slot = 1000000;
  const InlineShape& shape = (*env.shapes)[static_cast<std::size_t>(index)];
  if (!shape.open || (*env.zap)[static_cast<std::size_t>(index)] != 0 || (*env.cyclic)[static_cast<std::size_t>(index)] != 0) return slot;
  int total = shape.count;
  const int limit = static_cast<int>(env.expanded->size());
  for (const int callee : (*env.calls)[static_cast<std::size_t>(index)]) {
    if (callee < 0 || callee >= limit) continue;
    const bool calleeZap = (*env.zap)[static_cast<std::size_t>(callee)] != 0;
    const bool calleeCyclic = (*env.cyclic)[static_cast<std::size_t>(callee)] != 0;
    const int calleeSites = (*env.sites)[static_cast<std::size_t>(callee)];
    const InlineShape& inner = (*env.shapes)[static_cast<std::size_t>(callee)];
    const bool once = calleeSites == 1 && !calleeZap && !calleeCyclic;
    if (!inner.open || calleeZap || calleeCyclic) {
      if (once) {
        total = 1000000;
        break;
      }
      continue;
    }
    if (calleeSites > 96) continue;
    const int sub = expandAt(env, callee);
    if (sub > 8) {
      if (once) {
        total = 1000000;
        break;
      }
      continue;
    }
    total += sub;
    if (total > 8) {
      total = 1000000;
      break;
    }
  }
  slot = total;
  return slot;
}

}  // namespace

bool Generator::calm(const Expr& expr) const {
    if (expr.kind == Expr::Kind::LitInt || expr.kind == Expr::Kind::LitBool || expr.kind == Expr::Kind::LitChar || expr.kind == Expr::Kind::LitNull || expr.kind == Expr::Kind::LitUndefined || expr.kind == Expr::Kind::Name || expr.kind == Expr::Kind::FnAddr) return true;
    /* 显式 cast 会借用 r1/r2/r3 做截断和浮点拆位，不能走“两个操作数都很安静”的免落盘快路�?*/
    if (expr.kind == Expr::Kind::Cast) return false;
    if (expr.kind == Expr::Kind::Unary && expr.op == Tok::Plus) return calm(expr.kids[0]);
    if (expr.kind == Expr::Kind::Unary && expr.op == Tok::Star) return calm(expr.kids[0]);
    if (expr.kind == Expr::Kind::Unary && expr.op == Tok::BitAnd) return expr.kids[0].kind == Expr::Kind::Name;
    return false;
  }

void Generator::collectExpr(const Expr& expr, std::vector<int>& calls, bool& zap) const {
    if ((expr.kind == Expr::Kind::Call || expr.kind == Expr::Kind::VirtualCall) && expr.integer >= 0) calls.push_back(static_cast<int>(expr.integer));
    for (const Expr& kid : expr.kids) collectExpr(kid, calls, zap);
  }

void Generator::collectStmt(const Stmt& stmt, std::vector<int>& calls, bool& zap) const {
    if (stmt.kind == Stmt::Kind::Zap) zap = true;
    collectExpr(stmt.expr, calls, zap);
    for (const Stmt& inner : stmt.body) collectStmt(inner, calls, zap);
    for (const Stmt& inner : stmt.other) collectStmt(inner, calls, zap);
  }

void Generator::collectStmtList(const std::vector<Stmt>& body, std::vector<int>& calls, bool& zap) const {
    for (const Stmt& stmt : body) collectStmt(stmt, calls, zap);
  }

int Generator::functionIndex(const Function& function) const {
    for (int index = 0; index < static_cast<int>(functions_->size()); index += 1) {
      if (&(*functions_)[static_cast<std::size_t>(index)] == &function) return index;
    }
    return -1;
  }

void Generator::markCycle(int index, std::vector<int>& color, std::vector<int>& stack, const std::vector<std::vector<int>>& calls, std::vector<int>& cyclic) {
    color[static_cast<std::size_t>(index)] = 1;
    stack.push_back(index);
    for (const int callee : calls[static_cast<std::size_t>(index)]) {
      if (color[static_cast<std::size_t>(callee)] == 1) {
        for (int cursor = static_cast<int>(stack.size()) - 1; cursor >= 0; cursor -= 1) {
          cyclic[static_cast<std::size_t>(stack[static_cast<std::size_t>(cursor)])] = 1;
          if (stack[static_cast<std::size_t>(cursor)] == callee) break;
        }
      } else if (color[static_cast<std::size_t>(callee)] == 0) {
        markCycle(callee, color, stack, calls, cyclic);
      }
    }
    stack.pop_back();
    color[static_cast<std::size_t>(index)] = 2;
  }

void Generator::prepareInline() {
    if (!inlineOk_.empty()) return;
    const int count = static_cast<int>(functions_->size());
    inlineOk_.assign(static_cast<std::size_t>(count), 0);
    extraMemo_.assign(static_cast<std::size_t>(count), -2);
    std::vector<std::vector<int>> calls(static_cast<std::size_t>(count));
    std::vector<int> zap(static_cast<std::size_t>(count), 0);
    bool overwriteAny = false;
    for (const Function& function : *functions_) {
      if (function.overwrite) overwriteAny = true;
    }
    for (int index = 0; index < count; index += 1) {
      bool seenZap = false;
      collectStmtList((*functions_)[static_cast<std::size_t>(index)].body, calls[static_cast<std::size_t>(index)], seenZap);
      const Function& current = (*functions_)[static_cast<std::size_t>(index)];
      if (seenZap || current.imported || !current.opcode.empty()) zap[static_cast<std::size_t>(index)] = 1;
      /* 接口派发�?@Overwrite 覆盖链派发只认函数标签，方法不能因为只有一次静态调用就被内联掉�?*/
      if ((overwriteAny || (interfaces_ != nullptr && !interfaces_->empty())) && !current.owner.empty()) zap[static_cast<std::size_t>(index)] = 1;
      /* 构造被 new 按函数标签调用（Lower �?New 总走 emitIntegerCall，不在调用图里）�?         不能因为别处只有一次调用就被内联掉。析构同理（作用域尽头按标签调用）�?*/
      if (!current.owner.empty() && shortFunctionName(current.name) == current.owner) zap[static_cast<std::size_t>(index)] = 1;
      if (current.destruct || current.dtorFrame) zap[static_cast<std::size_t>(index)] = 1;
      /* M-H：defer 的合成记录按外层帧布局重放（清扫桩�?kFrame），不能内联�?*/
      if (current.deferFrame) zap[static_cast<std::size_t>(index)] = 1;
      /* M-F：取过地址的函数必须留一份带标签的函数体（fnaddr 指它）�?*/
      if (current.addressed) zap[static_cast<std::size_t>(index)] = 1;
      /* @Fails 的返回值通道（r1）是调用约定的一部分，必须按标签整段调用�?         结构体参�?返回值的展平 ABI 同理（内联器不认识隐藏目的槽）�?*/
      if (current.fails) zap[static_cast<std::size_t>(index)] = 1;
      if (current.ret == TypeKind::Struct || current.ret == TypeKind::Union || current.ret == TypeKind::Span) zap[static_cast<std::size_t>(index)] = 1;
      for (const Param& param : current.params) {
        /* M-C：out/ref 形参函数禁止内联（地址�?ABI 是调用约定的一部分，同结构体展平护栏）�?*/
        if (param.mode != ParamMode::None) zap[static_cast<std::size_t>(index)] = 1;
        if (param.type == TypeKind::Struct || param.type == TypeKind::Union || param.type == TypeKind::Span) zap[static_cast<std::size_t>(index)] = 1;
      }
    }
    std::vector<int> color(static_cast<std::size_t>(count), 0);
    std::vector<int> stack;
    std::vector<int> cyclic(static_cast<std::size_t>(count), 0);
    std::vector<int> sites(static_cast<std::size_t>(count), 0);
    for (int index = 0; index < count; index += 1) {
      if (color[static_cast<std::size_t>(index)] == 0) markCycle(index, color, stack, calls, cyclic);
      for (const int callee : calls[static_cast<std::size_t>(index)]) {
        if (callee >= 0 && callee < count) sites[static_cast<std::size_t>(callee)] += 1;
      }
    }
    std::vector<InlineShape> shapes(static_cast<std::size_t>(count));
    for (int index = 0; index < count; index += 1) {
      if ((*functions_)[static_cast<std::size_t>(index)].asyncFun) shapes[static_cast<std::size_t>(index)].open = false;
      for (const Stmt& stmt : (*functions_)[static_cast<std::size_t>(index)].body) walkShape(stmt, shapes[static_cast<std::size_t>(index)]);
    }
    std::vector<int> expanded(static_cast<std::size_t>(count), -1);
    ExpandEnv env;
    env.calls = &calls;
    env.shapes = &shapes;
    env.sites = &sites;
    env.zap = &zap;
    env.cyclic = &cyclic;
    env.expanded = &expanded;
    for (int index = 0; index < count; index += 1) {
      const bool quiet = zap[static_cast<std::size_t>(index)] == 0 && cyclic[static_cast<std::size_t>(index)] == 0;
      const int called = sites[static_cast<std::size_t>(index)];
      /* 只被调用一次的，整段嵌进那一处。短小、没有循环和 static 的，调用再多也展开，只要不超过 96 处、展开后不超过 8 条语句�?*/
      if (quiet && called == 1) {
        inlineOk_[static_cast<std::size_t>(index)] = 1;
      } else if (quiet && shapes[static_cast<std::size_t>(index)].open && called >= 2 && called <= 96 && expandAt(env, index) <= 8) {
        inlineOk_[static_cast<std::size_t>(index)] = 1;
      }
    }
  }

bool Generator::standalone(const Function& function) {
    if (!function.opcode.empty() || function.imported) return false;
    prepareInline();
    if (function.name == "main" || function.exported || function.separateExport || function.addressed) return true;
    const int index = functionIndex(function);
    if (index < 0) return true;
    return !inlineable(index);
  }

bool Generator::inlineable(int index) {
    prepareInline();
    return inlineOk_[static_cast<std::size_t>(index)] == 1;
  }

int Generator::extraWords(int index) {
    prepareInline();
    if (extraMemo_[static_cast<std::size_t>(index)] != -2) return extraMemo_[static_cast<std::size_t>(index)] < 0 ? 0 : extraMemo_[static_cast<std::size_t>(index)];
    extraMemo_[static_cast<std::size_t>(index)] = -1;
    int best = 0;
    std::vector<int> calls;
    bool zap = false;
    collectStmtList((*functions_)[static_cast<std::size_t>(index)].body, calls, zap);
    for (const int callee : calls) {
      if (inlineOk_[static_cast<std::size_t>(callee)] != 1) continue;
      const int need = (*functions_)[static_cast<std::size_t>(callee)].words + extraWords(callee);
      if (need > best) best = need;
    }
    extraMemo_[static_cast<std::size_t>(index)] = best;
    return best;
  }

void Generator::emitInline(const Expr& expr, const Function& target) {
    std::vector<int> held;
    std::vector<TypeKind> kinds;
    std::vector<int> knownFlag(expr.kids.size(), 0);
    std::vector<long long> knownVal(expr.kids.size(), 0);
    for (std::size_t index = 0; index < expr.kids.size(); index += 1) {
      const Expr& argument = expr.kids[index];
      gen(argument);
      const TypeKind want = target.params[index].type;
      if ((want == TypeKind::Float || want == TypeKind::Double) && argument.type != TypeKind::Float && argument.type != TypeKind::Double) {
        emit("itof r0, r0");
      }
      const int saved = words_ + temp_;
      const TypeKind kept = want == TypeKind::Float || want == TypeKind::Double ? want : TypeKind::Long;
      hold();
      storeSlot(saved, kept);
      held.push_back(saved);
      kinds.push_back(kept);
      long long addr = 0;
      if (constantPtr(argument, addr)) {
        knownFlag[index] = 1;
        knownVal[index] = addr;
      }
    }
    const int savedBias = bias_;
    const int savedUser = userWords_;
    const std::string savedReturn = inlineReturn_;
    bias_ = savedBias + savedUser;
    userWords_ = target.words;
    for (int slot = 0; slot < target.words; slot += 1) knownAddr_.erase(locate(slot));
    for (std::size_t index = 0; index < held.size(); index += 1) {
      loadSlot(held[index], kinds[index]);
      release();
      storeSlot(target.params[index].slot, target.params[index].type);
      const int located = locate(target.params[index].slot);
      if (knownFlag[index] == 1) knownAddr_[located] = knownVal[index];
      else knownAddr_.erase(located);
    }
    const std::string end = fresh("e");
    inlineReturn_ = end;
    DebugSite next = site_;
    next.file = target.origin;
    next.function = target.name;
    next.line = target.line;
    /* 被调方自己的析构�?+ 内联边界：被调方�?return 只清自己的帧�?       不许越过边界去清调用方的记录（否则析构会在调用中途被重复跑）�?*/
    dtorFrames_.emplace_back();
    const std::size_t savedBarrier = dtorBarrier_;
    dtorBarrier_ = dtorFrames_.size() - 1;
    /* M-C：展开体里的名字是被调方的槽（含偏移重映射），out/ref 判定按被调方查—�?       out/ref 函数禁内联，被调方没�?out/ref 形参，调用方的出参槽不会被误认�?*/
    const Function* savedFn = currentFn_;
    currentFn_ = &target;
    {
      const SiteGuard guard(*this, next);
      for (const Stmt& stmt : target.body) emitStmt(stmt, target.ret);
      /* 落穿到内联尾的清理（return 都各自清完跳走了）；函数尾是 return 时没有落穿�?*/
      if (!endsWithReturn(target.body)) emitFrameEndDtors(dtorFrames_.back());
      emit(end + ":");
    }
    currentFn_ = savedFn;
    dtorFrames_.pop_back();
    dtorBarrier_ = savedBarrier;
    inlineReturn_ = savedReturn;
    bias_ = savedBias;
    userWords_ = savedUser;
  }

}  // namespace obr
