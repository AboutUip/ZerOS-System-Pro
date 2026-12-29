#include "Generator.hpp"

#include <cctype>
#include <cstdint>
#include <cstring>
#include <functional>
#include <unordered_map>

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

int capCost(long long value) {
  if (value < 0) return 0;
  if (value > 1000000) return 1000000;
  return static_cast<int>(value);
}

/* 调用序列和帧头尾按偏低的行数估算。再要求展开总量不到「一份函数体 + 调用」的一半，
   估算偏小也不会把会胀大映像的函数复制多份。 */
bool copiesGrow(int sites, int body) {
  constexpr int frameOnce = 12;
  constexpr int callOnce = 8;
  if (sites < 2) return true;
  const long long inl = static_cast<long long>(sites) * body * 2;
  const long long outlined = static_cast<long long>(frameOnce) + body + static_cast<long long>(sites) * callOnce;
  return inl >= outlined;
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
    for (int index = 0; index < count; index += 1) {
      if (color[static_cast<std::size_t>(index)] == 0) markCycle(index, color, stack, calls, cyclic);
    }
    /* 直接调用之外，构造、析构、接口/覆盖表、for-in 和 __zap__ 里的标号也要留下。
       表项钉住：派发按标签找函数体，不能因为静态调用少就被展开掉。 */
    std::vector<std::vector<int>> refs = calls;
    std::vector<char> pinned(static_cast<std::size_t>(count), 0);
    std::unordered_map<std::string, int> labelOf;
    std::unordered_map<const Function*, int> indexOf;
    labelOf.reserve(static_cast<std::size_t>(count) * 2);
    indexOf.reserve(static_cast<std::size_t>(count) * 2);
    for (int index = 0; index < count; index += 1) {
      const Function& function = (*functions_)[static_cast<std::size_t>(index)];
      indexOf.emplace(&function, index);
      if (!function.label.empty()) labelOf.emplace(function.label, index);
    }
    auto pushPinned = [&](std::vector<int>& into, int target) {
      if (target < 0 || target >= count) return;
      into.push_back(target);
      pinned[static_cast<std::size_t>(target)] = 1;
    };
    auto addDispatch = [&](const std::string& interfaceName, int methodIndex, std::vector<int>& into) {
      const InterfaceDecl* iface = findInterface(interfaceName);
      if (iface == nullptr || methodIndex < 0 || methodIndex >= static_cast<int>(iface->methods.size())) return;
      const Function& method = iface->methods[static_cast<std::size_t>(methodIndex)];
      if (classes_ == nullptr) return;
      for (const ClassDecl& decl : *classes_) {
        const int found = findMethodIndex(decl.name, method);
        if (found >= 0) pushPinned(into, found);
      }
    };
    auto addVirtual = [&](int functionIndex, const std::string& receiverClass, std::vector<int>& into) {
      if (functionIndex < 0 || functionIndex >= count || classes_ == nullptr) return;
      pushPinned(into, functionIndex);
      Function sig = (*functions_)[static_cast<std::size_t>(functionIndex)];
      if (!sig.params.empty()) sig.params.erase(sig.params.begin());
      for (const ClassDecl& decl : *classes_) {
        if (decl.id < 1) continue;
        if (decl.name != receiverClass && !classDerivesFrom(decl.name, receiverClass)) continue;
        const int found = findMethodIndex(decl.name, sig);
        if (found >= 0) pushPinned(into, found);
      }
    };
    auto addDtors = [&](const std::string& typeName, bool isInterface, std::vector<int>& into) {
      if (typeName.empty() || classes_ == nullptr) return;
      for (const ClassDecl& decl : *classes_) {
        if (decl.id < 1) continue;
        const bool match = isInterface ? classImplements(decl.name, typeName) : (decl.name == typeName || classDerivesFrom(decl.name, typeName));
        if (!match) continue;
        const Function* dtor = findDtor(decl.name);
        if (dtor == nullptr) continue;
        const auto found = indexOf.find(dtor);
        if (found != indexOf.end()) into.push_back(found->second);
      }
    };
    auto scanZap = [&](const std::string& text, std::vector<int>& into) {
      std::string token;
      auto flush = [&]() {
        if (token.empty()) return;
        const auto found = labelOf.find(token);
        if (found != labelOf.end()) pushPinned(into, found->second);
        token.clear();
      };
      for (const unsigned char byte : text) {
        if (std::isalnum(byte) || byte == '_') token.push_back(static_cast<char>(byte));
        else flush();
      }
      flush();
    };
    std::function<void(const Expr&, std::vector<int>&)> walkExpr;
    std::function<void(const Stmt&, std::vector<int>&)> walkStmt;
    walkExpr = [&](const Expr& expr, std::vector<int>& into) {
      if (expr.kind == Expr::Kind::VirtualCall && expr.integer >= 0) {
        const std::string receiver = expr.kids.empty() ? std::string() : expr.kids[0].typeName;
        addVirtual(static_cast<int>(expr.integer), receiver, into);
      }
      if (expr.kind == Expr::Kind::Dispatch) addDispatch(expr.text, static_cast<int>(expr.integer), into);
      if (expr.kind == Expr::Kind::New && expr.integer >= 0 && expr.integer < count) into.push_back(static_cast<int>(expr.integer));
      if (expr.kind == Expr::Kind::FnAddr && expr.integer >= 0) pushPinned(into, static_cast<int>(expr.integer));
      for (const Expr& kid : expr.kids) walkExpr(kid, into);
    };
    walkStmt = [&](const Stmt& stmt, std::vector<int>& into) {
      if (stmt.kind == Stmt::Kind::Zap) scanZap(stmt.name, into);
      if (stmt.kind == Stmt::Kind::Decl && stmt.recordSlot >= 0) {
        if (!stmt.expr.text.empty()) {
          const Function* dtor = findDtor(stmt.expr.text);
          if (dtor != nullptr) {
            const auto found = indexOf.find(dtor);
            if (found != indexOf.end()) into.push_back(found->second);
          }
        }
        addDtors(stmt.typeName, stmt.type == TypeKind::Interface, into);
      }
      if (stmt.kind == Stmt::Kind::ForIn && stmt.expr.type != TypeKind::Array && stmt.expr.type != TypeKind::List
          && stmt.expr.type != TypeKind::Set && stmt.expr.type != TypeKind::Map
          && stmt.expr.type != TypeKind::String && stmt.expr.type != TypeKind::Span) {
        const InterfaceDecl* iterable = findInterface("Iterable");
        if (iterable != nullptr) {
          for (int method = 0; method < static_cast<int>(iterable->methods.size()); method += 1) {
            const std::string name = shortFunctionName(iterable->methods[static_cast<std::size_t>(method)].name);
            if (name == "hasNext" || name == "next") addDispatch("Iterable", method, into);
          }
        }
      }
      walkExpr(stmt.expr, into);
      for (const Stmt& inner : stmt.body) walkStmt(inner, into);
      for (const Stmt& inner : stmt.other) walkStmt(inner, into);
    };
    for (int index = 0; index < count; index += 1) {
      const Function& current = (*functions_)[static_cast<std::size_t>(index)];
      for (const Stmt& stmt : current.body) walkStmt(stmt, refs[static_cast<std::size_t>(index)]);
      if (current.fails && !current.owner.empty() && shortFunctionName(current.name) == current.owner && classes_ != nullptr) {
        std::string base;
        for (const ClassDecl& decl : *classes_) {
          if (decl.name == current.owner) {
            base = decl.base;
            break;
          }
        }
        const Function* dtor = findDtor(base);
        if (dtor != nullptr) {
          const auto found = indexOf.find(dtor);
          if (found != indexOf.end()) refs[static_cast<std::size_t>(index)].push_back(found->second);
        }
      }
    }
    for (int index = 0; index < count; index += 1) {
      if (pinned[static_cast<std::size_t>(index)] != 0) zap[static_cast<std::size_t>(index)] = 1;
    }
    live_.assign(static_cast<std::size_t>(count), 0);
    if (keepAll_) {
      live_.assign(static_cast<std::size_t>(count), 1);
    } else {
      std::vector<int> work;
      auto root = [&](int index) {
        if (index < 0 || index >= count || live_[static_cast<std::size_t>(index)] != 0) return;
        live_[static_cast<std::size_t>(index)] = 1;
        work.push_back(index);
      };
      for (int index = 0; index < count; index += 1) {
        const Function& function = (*functions_)[static_cast<std::size_t>(index)];
        if (function.name == "main" || function.exported || function.addressed) root(index);
      }
      for (std::size_t cursor = 0; cursor < work.size(); cursor += 1) {
        for (const int callee : refs[static_cast<std::size_t>(work[cursor])]) root(callee);
      }
    }
    std::vector<int> sites(static_cast<std::size_t>(count), 0);
    for (int index = 0; index < count; index += 1) {
      if (live_[static_cast<std::size_t>(index)] == 0) continue;
      for (const int callee : calls[static_cast<std::size_t>(index)]) {
        if (callee >= 0 && callee < count) sites[static_cast<std::size_t>(callee)] += 1;
      }
    }
    std::vector<InlineShape> shapes(static_cast<std::size_t>(count));
    for (int index = 0; index < count; index += 1) {
      if ((*functions_)[static_cast<std::size_t>(index)].asyncFun) shapes[static_cast<std::size_t>(index)].open = false;
      for (const Stmt& stmt : (*functions_)[static_cast<std::size_t>(index)].body) walkShape(stmt, shapes[static_cast<std::size_t>(index)]);
    }
    for (int index = 0; index < count; index += 1) {
      const bool quiet = zap[static_cast<std::size_t>(index)] == 0 && cyclic[static_cast<std::size_t>(index)] == 0;
      const int called = sites[static_cast<std::size_t>(index)];
      /* 只被调用一次就整段嵌进那一处，不会多一份。多次调用改由下面的副本总量判断。 */
      if (quiet && called == 1) inlineOk_[static_cast<std::size_t>(index)] = 1;
    }
    auto multi = [&](int index) {
      return zap[static_cast<std::size_t>(index)] == 0 && cyclic[static_cast<std::size_t>(index)] == 0 && shapes[static_cast<std::size_t>(index)].open && sites[static_cast<std::size_t>(index)] >= 2;
    };
    auto forced = [&](int index) {
      const Function& function = (*functions_)[static_cast<std::size_t>(index)];
      return function.exported || function.name == "main" || function.separateExport || function.addressed;
    };
    std::vector<int> bodySize(static_cast<std::size_t>(count), -1);
    std::vector<int> memo(static_cast<std::size_t>(count), -1);
    std::vector<char> visiting(static_cast<std::size_t>(count), 0);
    std::vector<char> state(static_cast<std::size_t>(count), 0);
    std::function<int(const Expr&)> costExpr;
    std::function<int(const Stmt&)> costStmt;
    std::function<int(int)> costFn;
    std::function<void(int)> decide;
    costExpr = [&](const Expr& expr) -> int {
      if (expr.kind == Expr::Kind::Call && expr.integer >= 0 && expr.integer < count) {
        const int callee = static_cast<int>(expr.integer);
        int args = 0;
        for (const Expr& kid : expr.kids) args = capCost(static_cast<long long>(args) + costExpr(kid));
        if (multi(callee)) {
          decide(callee);
          if (inlineOk_[static_cast<std::size_t>(callee)] == 1 && bodySize[static_cast<std::size_t>(callee)] >= 0) {
            return capCost(static_cast<long long>(args) + 6 + bodySize[static_cast<std::size_t>(callee)]);
          }
          return capCost(static_cast<long long>(args) + 16);
        }
        if (inlineOk_[static_cast<std::size_t>(callee)] == 1) return capCost(static_cast<long long>(args) + 6 + costFn(callee));
        return capCost(static_cast<long long>(args) + 16);
      }
      int cost = 2;
      if (expr.kind == Expr::Kind::LitInt || expr.kind == Expr::Kind::LitBool || expr.kind == Expr::Kind::LitChar || expr.kind == Expr::Kind::LitNull || expr.kind == Expr::Kind::LitUndefined) cost = 1;
      else if (expr.kind == Expr::Kind::Name) cost = 5;
      else if (expr.kind == Expr::Kind::Binary && (expr.op == Tok::And || expr.op == Tok::Or)) cost = 8;
      else if (expr.kind == Expr::Kind::Binary && expr.op == Tok::LBracket) cost = 18;
      else if (expr.kind == Expr::Kind::Binary) cost = 4;
      else if (expr.kind == Expr::Kind::Assign || expr.kind == Expr::Kind::Update) cost = 10;
      else if (expr.kind == Expr::Kind::Member) cost = 10;
      else if (expr.kind == Expr::Kind::VirtualCall || expr.kind == Expr::Kind::Dispatch || expr.kind == Expr::Kind::New) cost = 24;
      else if (expr.kind == Expr::Kind::Cast) cost = 6;
      for (const Expr& kid : expr.kids) cost = capCost(static_cast<long long>(cost) + costExpr(kid));
      return cost;
    };
    costStmt = [&](const Stmt& stmt) -> int {
      int cost = capCost(static_cast<long long>(3) + costExpr(stmt.expr));
      if (stmt.kind == Stmt::Kind::If || stmt.kind == Stmt::Kind::While || stmt.kind == Stmt::Kind::For || stmt.kind == Stmt::Kind::ForIn || stmt.kind == Stmt::Kind::Switch) {
        cost = capCost(static_cast<long long>(cost) + 6);
      }
      for (const Stmt& inner : stmt.body) cost = capCost(static_cast<long long>(cost) + costStmt(inner));
      for (const Stmt& inner : stmt.other) cost = capCost(static_cast<long long>(cost) + costStmt(inner));
      return cost;
    };
    costFn = [&](int index) -> int {
      if (memo[static_cast<std::size_t>(index)] >= 0) return memo[static_cast<std::size_t>(index)];
      if (visiting[static_cast<std::size_t>(index)] != 0) return 1000000;
      visiting[static_cast<std::size_t>(index)] = 1;
      int total = 4;
      for (const Stmt& stmt : (*functions_)[static_cast<std::size_t>(index)].body) {
        total = capCost(static_cast<long long>(total) + costStmt(stmt));
      }
      visiting[static_cast<std::size_t>(index)] = 0;
      memo[static_cast<std::size_t>(index)] = total;
      return total;
    };
    decide = [&](int index) {
      if (!multi(index) || state[static_cast<std::size_t>(index)] != 0) return;
      state[static_cast<std::size_t>(index)] = 1;
      const int body = costFn(index);
      bodySize[static_cast<std::size_t>(index)] = body;
      /* 无循环的小函数（访问器、掩码、地址换算）每处展开都省掉一整套建帧/拆帧；
         即使调用点很多也按大小阈值展开，不用调用点数量回退到整帧调用。 */
      const bool tiny = body <= 64;
      const bool ok = forced(index) ? body * 2 < 8 : (tiny || !copiesGrow(sites[static_cast<std::size_t>(index)], body));
      if (ok) inlineOk_[static_cast<std::size_t>(index)] = 1;
      state[static_cast<std::size_t>(index)] = 2;
    };
    for (int index = 0; index < count; index += 1) decide(index);
  }

bool Generator::kept(int index) const {
    if (keepAll_) return true;
    if (index < 0 || index >= static_cast<int>(live_.size())) return true;
    return live_[static_cast<std::size_t>(index)] != 0;
  }

bool Generator::standalone(const Function& function) {
    if (!function.opcode.empty() || function.imported) return false;
    prepareInline();
    const int index = functionIndex(function);
    if (index >= 0 && !kept(index)) return false;
    if (function.name == "main" || function.exported || function.separateExport || function.addressed) return true;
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
