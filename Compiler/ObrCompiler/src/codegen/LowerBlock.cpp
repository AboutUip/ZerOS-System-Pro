#include "Generator.hpp"

#include <algorithm>
#include <cstdint>
#include <string>
#include <vector>

namespace obr {
namespace {

bool gBlockLowerEnabled = true;

/* 只把能静态证明安全、可等价替换的字节归约循环降到块指令。所有操作数限定为
   本帧 long 槽或编译期字面量：动态指针/volatile/MMIO/未知别名继续走原标量循环。 */

bool isLiteralInt(const Expr& expr) { return expr.kind == Expr::Kind::LitInt; }

bool isLongAtom(const Expr& expr) {
  if (expr.volatilePointee) return false;
  if (isLiteralInt(expr)) return true;
  return expr.kind == Expr::Kind::Name && expr.type == TypeKind::Long;
}

bool usesSlot(const Expr& expr, int slot) {
  if (expr.kind == Expr::Kind::Name && static_cast<int>(expr.integer) == slot) return true;
  for (const Expr& kid : expr.kids) {
    if (usesSlot(kid, slot)) return true;
  }
  return false;
}

bool hasVolatile(const Expr& expr) {
  if (expr.volatilePointee) return true;
  for (const Expr& kid : expr.kids) {
    if (hasVolatile(kid)) return true;
  }
  return false;
}

const Function* callTarget(const Expr& expr, const std::vector<Function>* functions) {
  if (functions == nullptr || expr.kind != Expr::Kind::Call || expr.integer < 0
    || expr.integer >= static_cast<long long>(functions->size())) return nullptr;
  return &(*functions)[static_cast<std::size_t>(expr.integer)];
}

bool isMemoryOp(const Expr& expr, const std::vector<Function>* functions,
                const char* name, const char* opcode) {
  const Function* target = callTarget(expr, functions);
  if (target == nullptr || target->name != name) return false;
  return target->opcode.empty() || target->opcode == opcode;
}

bool matchIncrement(const Stmt& stmt, int iSlot) {
  if (stmt.kind != Stmt::Kind::Expr) return false;
  const Expr& expr = stmt.expr;
  if (expr.kind == Expr::Kind::Update) {
    if (expr.op != Tok::PlusPlus || expr.kids.size() != 1) return false;
    const Expr& target = expr.kids[0];
    return target.kind == Expr::Kind::Name && target.type == TypeKind::Long
      && static_cast<int>(target.integer) == iSlot && !hasVolatile(target);
  }
  if (expr.kind != Expr::Kind::Assign || expr.kids.size() != 2) return false;
  const Expr& target = expr.kids[0];
  if (target.kind != Expr::Kind::Name || target.type != TypeKind::Long
    || static_cast<int>(target.integer) != iSlot) return false;
  const Expr& rhs = expr.kids[1];
  if (expr.op == Tok::PlusEq) {
    return isLiteralInt(rhs) && rhs.integer == 1;
  }
  if (expr.op != Tok::Assign) return false;
  if (rhs.kind != Expr::Kind::Binary || rhs.op != Tok::Plus || rhs.kids.size() != 2) return false;
  const auto one = [](const Expr& item) { return isLiteralInt(item) && item.integer == 1; };
  const auto increment = [&](const Expr& item) {
    return item.kind == Expr::Kind::Name && item.type == TypeKind::Long
      && static_cast<int>(item.integer) == iSlot && !hasVolatile(item);
  };
  return (increment(rhs.kids[0]) && one(rhs.kids[1]))
    || (one(rhs.kids[0]) && increment(rhs.kids[1]));
}

bool matchLoopCondition(const Expr& expr, int& iSlot, const Expr*& countExpr) {
  if (expr.kind != Expr::Kind::Binary || expr.op != Tok::Lt || expr.kids.size() != 2) return false;
  const Expr& left = expr.kids[0];
  const Expr& right = expr.kids[1];
  if (left.kind != Expr::Kind::Name || left.type != TypeKind::Long || hasVolatile(left)) return false;
  if (!isLongAtom(right) || hasVolatile(right)) return false;
  iSlot = static_cast<int>(left.integer);
  if (iSlot < 0 || usesSlot(right, iSlot)) return false;
  countExpr = &right;
  return true;
}

/* base + i * 8（或 8 * i + base），base 必须是字面量地址，便于静态证明对齐/范围/非别名。 */
bool matchStridedAddress(const Expr& expr, int iSlot, const Expr*& base) {
  if (expr.kind != Expr::Kind::Binary || expr.op != Tok::Plus || expr.kids.size() != 2) return false;
  for (int order = 0; order < 2; order += 1) {
    const Expr& scaled = expr.kids[static_cast<std::size_t>(order)];
    const Expr& other = expr.kids[static_cast<std::size_t>(1 - order)];
    if (scaled.kind != Expr::Kind::Binary || scaled.op != Tok::Star || scaled.kids.size() != 2) continue;
    const Expr& first = scaled.kids[0];
    const Expr& second = scaled.kids[1];
    const auto isIndex = [&](const Expr& item) {
      return item.kind == Expr::Kind::Name && item.type == TypeKind::Long
        && static_cast<int>(item.integer) == iSlot && !hasVolatile(item);
    };
    const auto isStride = [](const Expr& item) { return isLiteralInt(item) && item.integer == 8; };
    if (!((isIndex(first) && isStride(second)) || (isStride(first) && isIndex(second)))) continue;
    if (!isLiteralInt(other) || hasVolatile(other)) return false;
    base = &other;
    return true;
  }
  return false;
}

bool matchLoadOctet(const Expr& expr, const std::vector<Function>* functions,
                    int iSlot, const Expr*& base) {
  if (!isMemoryOp(expr, functions, "memory::loadOctet", "ldi.octet")) return false;
  if (expr.kids.size() != 1) return false;
  return matchStridedAddress(expr.kids[0], iSlot, base);
}

bool matchStoreOctet(const Expr& expr, const std::vector<Function>* functions,
                     int iSlot, const Expr*& value, const Expr*& base) {
  if (!isMemoryOp(expr, functions, "memory::storeOctet", "sti.octet")) return false;
  if (expr.kids.size() != 2) return false;
  if (!isLongAtom(expr.kids[0]) || usesSlot(expr.kids[0], iSlot) || hasVolatile(expr.kids[0])) return false;
  if (!matchStridedAddress(expr.kids[1], iSlot, base)) return false;
  value = &expr.kids[0];
  return true;
}

bool flattenBody(const std::vector<Stmt>& body, std::vector<const Stmt*>& out) {
  for (const Stmt& stmt : body) {
    if (stmt.kind == Stmt::Kind::Block) {
      if (!flattenBody(stmt.body, out)) return false;
    } else {
      out.push_back(&stmt);
    }
  }
  return true;
}

bool matchLitRange(const Expr& expr, long long low, long long high, long long& value) {
  if (!isLiteralInt(expr) || hasVolatile(expr)) return false;
  if (expr.integer < low || expr.integer > high) return false;
  value = expr.integer;
  return true;
}

bool analyzeBlockBase(long long baseBits, long long& maxEndIndex) {
  const long long ramBits = static_cast<long long>(layout::kRamBytes) * 8LL;
  if (baseBits < 0 || (baseBits % 8) != 0 || baseBits >= ramBits) return false;
  long long limit = (ramBits - baseBits) / 8;
  const long long stackLow = kStack;
  const long long stackHigh = kStack + kStackStride;
  if (baseBits >= stackLow && baseBits < stackHigh) return false;
  if (baseBits < stackLow) limit = std::min(limit, (stackLow - baseBits) / 8);
  if (limit <= 0) return false;
  maxEndIndex = limit;
  return true;
}

bool matchLoadOctetPairCompare(const Expr& expr, const std::vector<Function>* functions,
                               int iSlot, bool& equal, const Expr*& leftBase, const Expr*& rightBase) {
  if (expr.kind != Expr::Kind::Binary || expr.kids.size() != 2) return false;
  if (expr.op != Tok::Eq && expr.op != Tok::Ne) return false;
  const Expr* left = nullptr;
  const Expr* right = nullptr;
  if (!matchLoadOctet(expr.kids[0], functions, iSlot, left)) return false;
  if (!matchLoadOctet(expr.kids[1], functions, iSlot, right)) return false;
  if (!isLiteralInt(*left) || hasVolatile(*left) || !isLiteralInt(*right) || hasVolatile(*right)) return false;
  equal = expr.op == Tok::Eq;
  leftBase = left;
  rightBase = right;
  return true;
}

bool normalizeOctetLiteralCompare(const Expr& expr, const std::vector<Function>* functions,
                                  int iSlot, Tok& op, long long& value, const Expr*& base) {
  if (expr.kind != Expr::Kind::Binary || expr.kids.size() != 2) return false;
  const Tok original = expr.op;
  if (original != Tok::Eq && original != Tok::Ne && original != Tok::Lt && original != Tok::Le
    && original != Tok::Gt && original != Tok::Ge) return false;
  const Expr* loadExpr = nullptr;
  const Expr* literalExpr = nullptr;
  bool flipped = false;
  if (expr.kids[0].kind == Expr::Kind::Call) {
    loadExpr = &expr.kids[0];
    literalExpr = &expr.kids[1];
  } else if (expr.kids[1].kind == Expr::Kind::Call) {
    loadExpr = &expr.kids[1];
    literalExpr = &expr.kids[0];
    flipped = true;
  } else {
    return false;
  }
  if (!isLiteralInt(*literalExpr) || hasVolatile(*literalExpr)) return false;
  const Expr* loadBase = nullptr;
  if (!matchLoadOctet(*loadExpr, functions, iSlot, loadBase)) return false;
  if (!isLiteralInt(*loadBase) || hasVolatile(*loadBase)) return false;
  op = original;
  if (flipped) {
    if (op == Tok::Lt) op = Tok::Gt;
    else if (op == Tok::Le) op = Tok::Ge;
    else if (op == Tok::Gt) op = Tok::Lt;
    else if (op == Tok::Ge) op = Tok::Le;
  }
  value = literalExpr->integer;
  base = loadBase;
  return true;
}

enum class ScanvMetric { None, Lines, Other, Hits };

bool matchScanvPredicate(const Expr& expr, const std::vector<Function>* functions, int iSlot,
                         ScanvMetric& metric, long long& needleValue, const Expr*& needleExpr,
                         const Expr*& base) {
  if (expr.kind == Expr::Kind::Binary && expr.op == Tok::Eq && expr.kids.size() == 2) {
    const Expr* loadExpr = nullptr;
    const Expr* other = nullptr;
    if (expr.kids[0].kind == Expr::Kind::Call) {
      loadExpr = &expr.kids[0];
      other = &expr.kids[1];
    } else if (expr.kids[1].kind == Expr::Kind::Call) {
      loadExpr = &expr.kids[1];
      other = &expr.kids[0];
    }
    const Expr* loadBase = nullptr;
    if (loadExpr != nullptr && matchLoadOctet(*loadExpr, functions, iSlot, loadBase)
      && isLiteralInt(*loadBase) && !hasVolatile(*loadBase) && !hasVolatile(*other)
      && (isLiteralInt(*other) || (other->kind == Expr::Kind::Name && other->type == TypeKind::Long))) {
      if (isLiteralInt(*other)) {
        /* memory::loadOctet is sign-extended (ldi.octet); only 0..127 equals a
           byte positive value. Compile 128..255 is unreachable and not lowered. */
        if (other->integer < 0 || other->integer > 127) return false;
        needleValue = other->integer;
        metric = needleValue == 10 ? ScanvMetric::Lines : ScanvMetric::Hits;
      } else {
        needleValue = 0;
        metric = ScanvMetric::Hits;
      }
      needleExpr = other;
      base = loadBase;
      return true;
    }
    return false;
  }
  if (expr.kind != Expr::Kind::Binary || expr.op != Tok::Or || expr.kids.size() != 2) return false;
  Tok leftOp = Tok::End;
  Tok rightOp = Tok::End;
  long long leftValue = 0;
  long long rightValue = 0;
  const Expr* leftBase = nullptr;
  const Expr* rightBase = nullptr;
  if (!normalizeOctetLiteralCompare(expr.kids[0], functions, iSlot, leftOp, leftValue, leftBase)) return false;
  if (!normalizeOctetLiteralCompare(expr.kids[1], functions, iSlot, rightOp, rightValue, rightBase)) return false;
  if (leftBase->integer != rightBase->integer) return false;
  const auto lowTest = [](Tok item, long long bound) {
    return (item == Tok::Lt && bound == 32) || (item == Tok::Le && bound == 31);
  };
  const auto highTest = [](Tok item, long long bound) {
    return (item == Tok::Gt && bound == 126) || (item == Tok::Ge && bound == 127);
  };
  if (!((lowTest(leftOp, leftValue) && highTest(rightOp, rightValue))
      || (lowTest(rightOp, rightValue) && highTest(leftOp, leftValue)))) return false;
  metric = ScanvMetric::Other;
  needleValue = 0;
  needleExpr = nullptr;
  base = leftBase;
  return true;
}

int incrementTargetSlot(const Stmt& stmt) {
  if (stmt.kind != Stmt::Kind::Expr) return -1;
  const Expr& expr = stmt.expr;
  if (expr.kind == Expr::Kind::Update && expr.op == Tok::PlusPlus && expr.kids.size() == 1) {
    const Expr& target = expr.kids[0];
    if (target.kind == Expr::Kind::Name && target.type == TypeKind::Long && !hasVolatile(target)) {
      return static_cast<int>(target.integer);
    }
    return -1;
  }
  if (expr.kind != Expr::Kind::Assign || expr.kids.size() != 2) return -1;
  const Expr& target = expr.kids[0];
  if (target.kind != Expr::Kind::Name || target.type != TypeKind::Long || hasVolatile(target)) return -1;
  const int slot = static_cast<int>(target.integer);
  if (expr.op == Tok::PlusEq) {
    return isLiteralInt(expr.kids[1]) && expr.kids[1].integer == 1 ? slot : -1;
  }
  if (expr.op != Tok::Assign) return -1;
  const Expr& rhs = expr.kids[1];
  if (rhs.kind != Expr::Kind::Binary || rhs.op != Tok::Plus || rhs.kids.size() != 2) return -1;
  const auto one = [](const Expr& item) { return isLiteralInt(item) && item.integer == 1; };
  const auto sameSlot = [&](const Expr& item) {
    return item.kind == Expr::Kind::Name && item.type == TypeKind::Long
      && static_cast<int>(item.integer) == slot && !hasVolatile(item);
  };
  return (sameSlot(rhs.kids[0]) && one(rhs.kids[1])) || (one(rhs.kids[0]) && sameSlot(rhs.kids[1])) ? slot : -1;
}

}  // namespace

void setBlockLowerEnabled(bool enabled) { gBlockLowerEnabled = enabled; }
bool blockLowerEnabled() { return gBlockLowerEnabled; }

bool Generator::tryEmitBlockLoop(const Stmt& stmt, TypeKind ret) {
  (void)ret;
  if (!blockLowerEnabled() || irqFrame_) return false;
  if (tryEmitBlockCompareLoop(stmt, ret)) return true;
  if (tryEmitBlockScanvLoop(stmt, ret)) return true;

  enum class Kind { None, Fill, Copy, Prefix };
  struct Plan {
    Kind kind = Kind::None;
    int iSlot = -1;
    const Expr* nExpr = nullptr;
    const Expr* base = nullptr;
    const Expr* srcBase = nullptr;
    const Expr* value = nullptr;
    long long target = 0;
  };

  Plan plan;
  int iSlot = -1;
  const Expr* nExpr = nullptr;
  bool compoundAnd = false;
  if (!matchLoopCondition(stmt.expr, iSlot, nExpr)) {
    if (stmt.expr.kind != Expr::Kind::Binary || stmt.expr.op != Tok::And
      || stmt.expr.kids.size() != 2
      || !matchLoopCondition(stmt.expr.kids[0], iSlot, nExpr)) return false;
    compoundAnd = true;
  }

  std::vector<const Stmt*> body;
  if (!flattenBody(stmt.body, body)) return false;

  if (!compoundAnd && body.size() == 2) {
    /* Fill / copy：store 后自增。 */
    if (body[0]->kind == Stmt::Kind::Expr && body[0]->expr.kind == Expr::Kind::Call
      && body[1]->kind == Stmt::Kind::Expr && matchIncrement(*body[1], iSlot)) {
      const Expr& call = body[0]->expr;
      const Expr* value = nullptr;
      const Expr* base = nullptr;
      if (matchStoreOctet(call, functions_, iSlot, value, base)) {
        plan.kind = Kind::Fill;
        plan.iSlot = iSlot;
        plan.nExpr = nExpr;
        plan.value = value;
        plan.base = base;
      } else {
        const Function* target = callTarget(call, functions_);
        if (target != nullptr && target->name == "memory::storeOctet"
          && (target->opcode.empty() || target->opcode == "sti.octet")
          && call.kids.size() == 2 && call.kids[0].kind == Expr::Kind::Call) {
          const Expr* srcBase = nullptr;
          const Expr* dstBase = nullptr;
          if (matchLoadOctet(call.kids[0], functions_, iSlot, srcBase)
            && matchStridedAddress(call.kids[1], iSlot, dstBase)) {
            plan.kind = Kind::Copy;
            plan.iSlot = iSlot;
            plan.nExpr = nExpr;
            plan.base = dstBase;
            plan.srcBase = srcBase;
          }
        }
      }
    }
  }

  if (plan.kind == Kind::None && !compoundAnd && body.size() == 2 && body[0]->kind == Stmt::Kind::If
    && body[1]->kind == Stmt::Kind::Expr && body[0]->other.empty()
    && matchIncrement(*body[1], iSlot)) {
    /* Prefix：while (i < n) { if (memory::loadOctet(base + i*8) != c) break; i++; } */
    const Stmt& ifStmt = *body[0];
    std::vector<const Stmt*> ifBody;
    if (flattenBody(ifStmt.body, ifBody) && ifBody.size() == 1 && ifBody[0]->kind == Stmt::Kind::Break
      && ifStmt.expr.kind == Expr::Kind::Binary && ifStmt.expr.op == Tok::Ne
      && ifStmt.expr.kids.size() == 2) {
      const Expr* base = nullptr;
      long long target = 0;
      bool matched = false;
      for (int order = 0; order < 2 && !matched; order += 1) {
        const Expr& loaded = ifStmt.expr.kids[static_cast<std::size_t>(order)];
        const Expr& literal = ifStmt.expr.kids[static_cast<std::size_t>(1 - order)];
        if (loaded.kind != Expr::Kind::Call) continue;
        if (matchLoadOctet(loaded, functions_, iSlot, base)
          && matchLitRange(literal, 0, 127, target)) matched = true;
      }
      if (matched) {
        plan.kind = Kind::Prefix;
        plan.iSlot = iSlot;
        plan.nExpr = nExpr;
        plan.base = base;
        plan.target = target;
      }
    }
  }

  if (plan.kind == Kind::None && compoundAnd && body.size() == 1
    && body[0]->kind == Stmt::Kind::Expr && matchIncrement(*body[0], iSlot)
    && stmt.expr.kind == Expr::Kind::Binary && stmt.expr.op == Tok::And
    && stmt.expr.kids.size() == 2) {
    /* Prefix：while (i < n && memory::loadOctet(base + i*8) == c) i++; */
    int condI = -1;
    const Expr* condN = nullptr;
    if (matchLoopCondition(stmt.expr.kids[0], condI, condN) && condI == iSlot) {
      const Expr& test = stmt.expr.kids[1];
      if (test.kind == Expr::Kind::Binary && test.op == Tok::Eq && test.kids.size() == 2) {
        const Expr* base = nullptr;
        long long target = 0;
        bool matched = false;
        for (int order = 0; order < 2 && !matched; order += 1) {
          const Expr& loaded = test.kids[static_cast<std::size_t>(order)];
          const Expr& literal = test.kids[static_cast<std::size_t>(1 - order)];
          if (loaded.kind != Expr::Kind::Call) continue;
          if (matchLoadOctet(loaded, functions_, iSlot, base)
            && matchLitRange(literal, 0, 127, target)) matched = true;
        }
        if (matched) {
          plan.kind = Kind::Prefix;
          plan.iSlot = iSlot;
          plan.nExpr = condN;
          plan.base = base;
          plan.target = target;
        }
      }
    }
  }

  if (plan.kind == Kind::None) return false;

  /* 正反例边界：volatile、动态指针/未知别名、非字面量基址、静态槽、out/ref 一律不降级。 */
  if (plan.iSlot < 0 || outModeOf(plan.iSlot) != ParamMode::None || locate(plan.iSlot) < 0) return false;
  if (!isLiteralInt(*plan.base) || hasVolatile(*plan.base)) return false;
  if (plan.srcBase != nullptr && (!isLiteralInt(*plan.srcBase) || hasVolatile(*plan.srcBase))) return false;
  if (plan.nExpr == nullptr || hasVolatile(*plan.nExpr)) return false;
  if (!isLiteralInt(*plan.nExpr)) {
    if (plan.nExpr->kind != Expr::Kind::Name || plan.nExpr->type != TypeKind::Long) return false;
    const int nSlot = static_cast<int>(plan.nExpr->integer);
    if (nSlot < 0 || outModeOf(nSlot) != ParamMode::None || locate(nSlot) < 0) return false;
  }
  if (plan.value != nullptr) {
    if (plan.value->kind == Expr::Kind::Name) {
      const int valueSlot = static_cast<int>(plan.value->integer);
      if (valueSlot < 0 || outModeOf(valueSlot) != ParamMode::None || locate(valueSlot) < 0) return false;
    }
  }

  const long long kMaxBlockCount = 268435456LL;
  const long long ramBits = static_cast<long long>(layout::kRamBytes) * 8LL;
  const auto analyzeBase = [&](long long baseBits, long long& maxEndIndex) -> bool {
    if (baseBits < 0 || (baseBits % 8) != 0 || baseBits >= ramBits) return false;
    long long limit = (ramBits - baseBits) / 8;
    const long long stackLow = kStack;
    const long long stackHigh = kStack + kStackStride;
    if (baseBits >= stackLow && baseBits < stackHigh) return false;
    if (baseBits < stackLow) {
      limit = std::min(limit, (stackLow - baseBits) / 8);
    }
    if (limit <= 0) return false;
    maxEndIndex = limit;
    return true;
  };

  long long maxEnd = 0;
  if (!analyzeBase(plan.base->integer, maxEnd)) return false;
  if (plan.srcBase != nullptr) {
    long long srcEnd = 0;
    if (!analyzeBase(plan.srcBase->integer, srcEnd)) return false;
    maxEnd = std::min(maxEnd, srcEnd);
  }

  const bool nLiteral = isLiteralInt(*plan.nExpr);
  long long nFixed = 0;
  long long maxFastCount = 0;
  if (nLiteral) {
    nFixed = plan.nExpr->integer;
    if (nFixed < 0 || nFixed > kMaxBlockCount || nFixed > maxEnd) return false;
    maxFastCount = std::min(nFixed, kMaxBlockCount);
  } else {
    maxFastCount = std::min(kMaxBlockCount, maxEnd);
    if (maxFastCount <= 0) return false;
  }

  if (plan.kind == Kind::Copy) {
    const long long dstBits = plan.base->integer;
    const long long srcBits = plan.srcBase->integer;
    if (dstBits > srcBits) {
      const __int128 reach = static_cast<__int128>(srcBits)
        + static_cast<__int128>(maxFastCount) * 8;
      if (static_cast<__int128>(dstBits) < reach) return false;
    }
  }

  const long long baseBits = plan.base->integer;
  const int nSlot = nLiteral ? -1 : static_cast<int>(plan.nExpr->integer);
  const int valueSlot = plan.value != nullptr && plan.value->kind == Expr::Kind::Name
    ? static_cast<int>(plan.value->integer) : -1;
  const long long valueLit = plan.value != nullptr && isLiteralInt(*plan.value) ? plan.value->integer : 0;

  if (!frameHeld_) {
    frameBase();
    frameHeld_ = true;
  }

  const auto offsetOf = [&](int slot) { return static_cast<long long>(locate(slot)) * 64; };
  const auto loadSlotDirect = [&](int reg, int slot) {
    emit("lea r5, r4, " + std::to_string(offsetOf(slot)));
    emit("ldi.64 r" + std::to_string(reg) + ", r5");
  };
  const auto storeSlotDirect = [&](int reg, int slot) {
    emit("lea r5, r4, " + std::to_string(offsetOf(slot)));
    emit("sti.64 r" + std::to_string(reg) + ", r5");
  };

  const std::string fallback = fresh("b");
  const std::string done = fresh("d");

  loadSlotDirect(1, plan.iSlot);
  if (nLiteral) emit("place r6, " + std::to_string(nFixed));
  else loadSlotDirect(6, nSlot);
  emit("sub r0, r6, r1");
  emit("place r2, 0");
  emit("le r2, r0, r2");
  emit("jnz r2, " + done);
  emit("lt r2, r1, r2");
  emit("jnz r2, " + fallback);
  if (!nLiteral) {
    emit("place r2, " + std::to_string(maxEnd));
    emit("gt r2, r6, r2");
    emit("jnz r2, " + fallback);
    emit("place r2, " + std::to_string(kMaxBlockCount));
    emit("gt r2, r0, r2");
    emit("jnz r2, " + fallback);
  }

  if (plan.kind == Kind::Fill) {
    emit("place r2, 8");
    emit("mul r3, r1, r2");
    emit("place r1, " + std::to_string(baseBits));
    emit("add r1, r1, r3");
    if (valueSlot >= 0) loadSlotDirect(2, valueSlot);
    else emit("place r2, " + std::to_string(valueLit));
    emit("or r3, r0, r0");
    emit("repeat r0, r1, r2, r3");
    storeSlotDirect(6, plan.iSlot);
  } else if (plan.kind == Kind::Copy) {
    const long long srcBits = plan.srcBase->integer;
    emit("place r2, 8");
    emit("mul r3, r1, r2");
    emit("place r1, " + std::to_string(baseBits));
    emit("add r1, r1, r3");
    emit("place r2, " + std::to_string(srcBits));
    emit("add r2, r2, r3");
    emit("or r3, r0, r0");
    emit("move r0, r1, r2, r3");
    storeSlotDirect(6, plan.iSlot);
  } else {
    emit("place r2, 8");
    emit("mul r1, r1, r2");
    emit("place r3, " + std::to_string(baseBits));
    emit("add r1, r3, r1");
    emit("or r2, r0, r0");
    emit("place r3, " + std::to_string(plan.target));
    emit("place r4, " + std::to_string(plan.target));
    emit("span r0, r1, r2, r3, r4");
    frameHeld_ = false;
    frameBase();
    frameHeld_ = true;
    loadSlotDirect(1, plan.iSlot);
    emit("add r0, r0, r1");
    storeSlotDirect(0, plan.iSlot);
  }
  emit("place r2, 1");
  emit("jnz r2, " + done);

  emit(fallback + ":");
  const std::string fbEnd = fresh("e");
  if (plan.kind == Kind::Fill) {
    loadSlotDirect(1, plan.iSlot);
    if (nLiteral) emit("place r2, " + std::to_string(nFixed));
    else loadSlotDirect(2, nSlot);
    emit("lt r0, r1, r2");
    emit("jz r0, " + fbEnd);
    if (valueSlot >= 0) loadSlotDirect(0, valueSlot);
    else emit("place r0, " + std::to_string(valueLit));
    emit("place r2, 8");
    emit("mul r1, r1, r2");
    emit("place r3, " + std::to_string(baseBits));
    emit("add r1, r3, r1");
    emit("sti.octet r0, r1");
    loadSlotDirect(1, plan.iSlot);
    emit("place r2, 1");
    emit("add r1, r1, r2");
    storeSlotDirect(1, plan.iSlot);
  } else if (plan.kind == Kind::Copy) {
    const long long srcBits = plan.srcBase->integer;
    loadSlotDirect(6, plan.iSlot);
    if (nLiteral) emit("place r2, " + std::to_string(nFixed));
    else loadSlotDirect(2, nSlot);
    emit("lt r0, r6, r2");
    emit("jz r0, " + fbEnd);
    emit("place r2, 8");
    emit("mul r3, r6, r2");
    emit("place r1, " + std::to_string(srcBits));
    emit("add r1, r1, r3");
    emit("ldi.octet r0, r1");
    emit("place r2, " + std::to_string(baseBits));
    emit("add r1, r2, r3");
    emit("sti.octet r0, r1");
    loadSlotDirect(1, plan.iSlot);
    emit("place r2, 1");
    emit("add r1, r1, r2");
    storeSlotDirect(1, plan.iSlot);
  } else {
    loadSlotDirect(1, plan.iSlot);
    if (nLiteral) emit("place r2, " + std::to_string(nFixed));
    else loadSlotDirect(2, nSlot);
    emit("lt r0, r1, r2");
    emit("jz r0, " + fbEnd);
    emit("place r2, 8");
    emit("mul r3, r1, r2");
    emit("place r1, " + std::to_string(baseBits));
    emit("add r1, r1, r3");
    emit("ldi.octet r0, r1");
    emit("place r2, " + std::to_string(plan.target));
    emit("eq r0, r2, r0");
    emit("jz r0, " + fbEnd);
    loadSlotDirect(1, plan.iSlot);
    emit("place r2, 1");
    emit("add r1, r1, r2");
    storeSlotDirect(1, plan.iSlot);
  }
  emit("place r2, 1");
  emit("jnz r2, " + fallback);
  emit(fbEnd + ":");
  emit(done + ":");
  frameHeld_ = true;
  knownAddr_.erase(locate(plan.iSlot));
  return true;
}

bool Generator::tryEmitBlockCompareLoop(const Stmt& stmt, TypeKind ret) {
  if (!blockLowerEnabled() || irqFrame_) return false;
  int iSlot = -1;
  const Expr* nExpr = nullptr;
  const Expr* pairTest = nullptr;
  bool compound = false;
  if (matchLoopCondition(stmt.expr, iSlot, nExpr)) {
    compound = false;
  } else if (stmt.expr.kind == Expr::Kind::Binary && stmt.expr.op == Tok::And
    && stmt.expr.kids.size() == 2) {
    if (matchLoopCondition(stmt.expr.kids[0], iSlot, nExpr)) {
      pairTest = &stmt.expr.kids[1];
    } else if (matchLoopCondition(stmt.expr.kids[1], iSlot, nExpr)) {
      pairTest = &stmt.expr.kids[0];
    } else {
      return false;
    }
    compound = true;
  } else {
    return false;
  }

  std::vector<const Stmt*> body;
  if (!flattenBody(stmt.body, body)) return false;
  const Expr* leftBase = nullptr;
  const Expr* rightBase = nullptr;
  if (compound) {
    if (body.size() != 1 || !matchIncrement(*body[0], iSlot)) return false;
    bool equal = false;
    if (!matchLoadOctetPairCompare(*pairTest, functions_, iSlot, equal, leftBase, rightBase)) return false;
    if (!equal) return false;
  } else {
    if (body.size() != 2 || body[0]->kind != Stmt::Kind::If || !body[0]->other.empty()
      || !matchIncrement(*body[1], iSlot)) return false;
    std::vector<const Stmt*> ifBody;
    if (!flattenBody(body[0]->body, ifBody) || ifBody.size() != 1
      || ifBody[0]->kind != Stmt::Kind::Break) return false;
    bool equal = false;
    if (!matchLoadOctetPairCompare(body[0]->expr, functions_, iSlot, equal, leftBase, rightBase)) return false;
    if (equal) return false;
  }
  if (leftBase == nullptr || rightBase == nullptr) return false;
  if (!isLiteralInt(*leftBase) || hasVolatile(*leftBase)
    || !isLiteralInt(*rightBase) || hasVolatile(*rightBase)) return false;
  if (iSlot < 0 || outModeOf(iSlot) != ParamMode::None || locate(iSlot) < 0) return false;
  if (nExpr == nullptr || hasVolatile(*nExpr)) return false;
  const bool nLiteral = isLiteralInt(*nExpr);
  int nSlot = -1;
  if (!nLiteral) {
    if (nExpr->kind != Expr::Kind::Name || nExpr->type != TypeKind::Long) return false;
    nSlot = static_cast<int>(nExpr->integer);
    if (nSlot < 0 || outModeOf(nSlot) != ParamMode::None || locate(nSlot) < 0) return false;
    if (nSlot == iSlot || usesSlot(*nExpr, iSlot)) return false;
  } else if (nExpr->integer <= 0) {
    return false;
  }

  const long long kMaxBlockCount = 268435456LL;
  long long maxEndLeft = 0;
  long long maxEndRight = 0;
  if (!analyzeBlockBase(leftBase->integer, maxEndLeft)) return false;
  if (!analyzeBlockBase(rightBase->integer, maxEndRight)) return false;
  const long long maxEnd = std::min(maxEndLeft, maxEndRight);
  if (nLiteral) {
    if (nExpr->integer > kMaxBlockCount || nExpr->integer > maxEnd) return false;
  } else if (std::min(kMaxBlockCount, maxEnd) <= 0) {
    return false;
  }

  const long long leftBits = leftBase->integer;
  const long long rightBits = rightBase->integer;
  if (!frameHeld_) {
    frameBase();
    frameHeld_ = true;
  }
  const auto offsetOf = [&](int slot) { return static_cast<long long>(locate(slot)) * 64; };
  const auto loadSlotDirect = [&](int reg, int slot) {
    emit("lea r5, r4, " + std::to_string(offsetOf(slot)));
    emit("ldi.64 r" + std::to_string(reg) + ", r5");
  };
  const auto storeSlotDirect = [&](int reg, int slot) {
    emit("lea r5, r4, " + std::to_string(offsetOf(slot)));
    emit("sti.64 r" + std::to_string(reg) + ", r5");
  };
  const std::string fallback = fresh("b");
  const std::string done = fresh("d");

  loadSlotDirect(1, iSlot);
  if (nLiteral) emit("place r6, " + std::to_string(nExpr->integer));
  else loadSlotDirect(6, nSlot);
  emit("sub r0, r6, r1");
  emit("place r2, 0");
  emit("le r2, r0, r2");
  emit("jnz r2, " + done);
  emit("lt r2, r1, r2");
  emit("jnz r2, " + fallback);
  if (!nLiteral) {
    emit("place r2, " + std::to_string(maxEnd));
    emit("gt r2, r6, r2");
    emit("jnz r2, " + fallback);
    emit("place r2, " + std::to_string(kMaxBlockCount));
    emit("gt r2, r0, r2");
    emit("jnz r2, " + fallback);
  }
  emit("place r2, 8");
  emit("mul r3, r1, r2");
  emit("place r1, " + std::to_string(leftBits));
  emit("add r1, r1, r3");
  emit("place r2, " + std::to_string(rightBits));
  emit("add r2, r2, r3");
  emit("or r3, r0, r0");
  emit("compare r0, r1, r2, r3");
  emit("place r2, 0");
  emit("eq r0, r0, r2");
  emit("jz r0, " + fallback);
  if (nLiteral) emit("place r0, " + std::to_string(nExpr->integer));
  else loadSlotDirect(0, nSlot);
  storeSlotDirect(0, iSlot);
  emit("place r2, 1");
  emit("jnz r2, " + done);

  emit(fallback + ":");
  frameHeld_ = false;
  emitStmtWhileScalar(stmt, ret);
  emit(done + ":");
  frameHeld_ = false;
  knownAddr_.erase(locate(iSlot));
  return true;
}

bool Generator::tryEmitBlockScanvLoop(const Stmt& stmt, TypeKind ret) {
  if (!blockLowerEnabled() || irqFrame_) return false;
  int iSlot = -1;
  const Expr* nExpr = nullptr;
  if (!matchLoopCondition(stmt.expr, iSlot, nExpr)) return false;
  std::vector<const Stmt*> body;
  if (!flattenBody(stmt.body, body)) return false;
  if (body.size() != 2 || body[0]->kind != Stmt::Kind::If || !body[0]->other.empty()) return false;
  if (!matchIncrement(*body[1], iSlot)) return false;
  std::vector<const Stmt*> ifBody;
  if (!flattenBody(body[0]->body, ifBody) || ifBody.size() != 1) return false;
  const int accSlot = incrementTargetSlot(*ifBody[0]);
  if (accSlot < 0 || !matchIncrement(*ifBody[0], accSlot)) return false;
  ScanvMetric metric = ScanvMetric::None;
  long long needle = 0;
  const Expr* needleExpr = nullptr;
  const Expr* base = nullptr;
  if (!matchScanvPredicate(body[0]->expr, functions_, iSlot, metric, needle, needleExpr, base)) return false;
  if (metric == ScanvMetric::None || base == nullptr) return false;
  int needleSlot = -1;
  if (needleExpr != nullptr && !isLiteralInt(*needleExpr)) {
    if (needleExpr->kind != Expr::Kind::Name || needleExpr->type != TypeKind::Long) return false;
    needleSlot = static_cast<int>(needleExpr->integer);
    if (needleSlot < 0 || outModeOf(needleSlot) != ParamMode::None || locate(needleSlot) < 0) return false;
    if (needleSlot == iSlot || needleSlot == accSlot) return false;
  }
  if (!isLiteralInt(*base) || hasVolatile(*base)) return false;
  if (iSlot < 0 || outModeOf(iSlot) != ParamMode::None || locate(iSlot) < 0) return false;
  if (accSlot < 0 || outModeOf(accSlot) != ParamMode::None || locate(accSlot) < 0) return false;
  if (accSlot == iSlot || locate(accSlot) == locate(iSlot)) return false;
  if (needleSlot >= 0 && (locate(needleSlot) == locate(iSlot) || locate(needleSlot) == locate(accSlot))) return false;
  if (nExpr == nullptr || hasVolatile(*nExpr)) return false;
  const bool nLiteral = isLiteralInt(*nExpr);
  int nSlot = -1;
  if (!nLiteral) {
    if (nExpr->kind != Expr::Kind::Name || nExpr->type != TypeKind::Long) return false;
    nSlot = static_cast<int>(nExpr->integer);
    if (nSlot < 0 || outModeOf(nSlot) != ParamMode::None || locate(nSlot) < 0) return false;
    if (nSlot == iSlot || nSlot == accSlot || locate(nSlot) == locate(accSlot)) return false;
    if (usesSlot(*nExpr, iSlot) || usesSlot(*nExpr, accSlot)) return false;
  } else if (nExpr->integer <= 0) {
    return false;
  }
  const long long kMaxBlockCount = 268435456LL;
  long long maxEnd = 0;
  if (!analyzeBlockBase(base->integer, maxEnd)) return false;
  if (nLiteral) {
    if (nExpr->integer > kMaxBlockCount || nExpr->integer > maxEnd) return false;
  } else if (std::min(kMaxBlockCount, maxEnd) <= 0) {
    return false;
  }

  const long long baseBits = base->integer;
  if (temp_ + 12 > kTemps) return false;
  if (!frameHeld_) {
    frameBase();
    frameHeld_ = true;
  }
  const int stateBase = words_ + temp_;
  for (int index = 0; index < 12; index += 1) hold();
  const auto offsetOf = [&](int slot) { return static_cast<long long>(locate(slot)) * 64; };
  const long long stateOffset = offsetOf(stateBase);
  const auto loadSlotDirect = [&](int reg, int slot) {
    emit("lea r5, r4, " + std::to_string(offsetOf(slot)));
    emit("ldi.64 r" + std::to_string(reg) + ", r5");
  };
  const auto storeSlotDirect = [&](int reg, int slot) {
    emit("lea r5, r4, " + std::to_string(offsetOf(slot)));
    emit("sti.64 r" + std::to_string(reg) + ", r5");
  };
  const std::string fallback = fresh("b");
  const std::string done = fresh("d");
  int stateWord = 5;
  if (metric == ScanvMetric::Lines) stateWord = 0;
  else if (metric == ScanvMetric::Other) stateWord = 4;

  loadSlotDirect(1, iSlot);
  if (nLiteral) emit("place r6, " + std::to_string(nExpr->integer));
  else loadSlotDirect(6, nSlot);
  emit("sub r0, r6, r1");
  emit("place r2, 0");
  emit("le r2, r0, r2");
  emit("jnz r2, " + done);
  emit("lt r2, r1, r2");
  emit("jnz r2, " + fallback);
  if (!nLiteral) {
    emit("place r2, " + std::to_string(maxEnd));
    emit("gt r2, r6, r2");
    emit("jnz r2, " + fallback);
    emit("place r2, " + std::to_string(kMaxBlockCount));
    emit("gt r2, r0, r2");
    emit("jnz r2, " + fallback);
  }
  if (metric == ScanvMetric::Hits && needleSlot >= 0) {
    loadSlotDirect(1, needleSlot);
    emit("place r2, 0");
    emit("lt r2, r1, r2");
    emit("jnz r2, " + fallback);
    emit("place r2, 127");
    emit("gt r2, r1, r2");
    emit("jnz r2, " + fallback);
  }
  emit("lea r1, r4, " + std::to_string(stateOffset));
  emit("place r2, 0");
  emit("place r3, 96");
  emit("repeat r0, r1, r2, r3");
  loadSlotDirect(1, iSlot);
  if (nLiteral) emit("place r6, " + std::to_string(nExpr->integer));
  else loadSlotDirect(6, nSlot);
  emit("sub r0, r6, r1");
  emit("place r2, 8");
  emit("mul r3, r1, r2");
  emit("place r1, " + std::to_string(baseBits));
  emit("add r1, r1, r3");
  emit("or r2, r0, r0");
  emit("lea r3, r4, " + std::to_string(stateOffset));
  if (needleSlot >= 0) loadSlotDirect(4, needleSlot);
  else emit("place r4, " + std::to_string(needle));
  emit("scanv r0, r1, r2, r3, r4");
  emit("place r2, 0");
  emit("eq r0, r0, r2");
  emit("jz r0, " + fallback);
  frameBase();
  frameHeld_ = true;
  emit("lea r5, r4, " + std::to_string(stateOffset + static_cast<long long>(stateWord) * 64));
  emit("ldi.64 r0, r5");
  emit("or r2, r0, r0");
  loadSlotDirect(1, accSlot);
  emit("add r0, r1, r2");
  storeSlotDirect(0, accSlot);
  if (nLiteral) emit("place r0, " + std::to_string(nExpr->integer));
  else loadSlotDirect(0, nSlot);
  storeSlotDirect(0, iSlot);
  emit("place r2, 1");
  emit("jnz r2, " + done);

  emit(fallback + ":");
  frameHeld_ = false;
  emitStmtWhileScalar(stmt, ret);
  emit(done + ":");
  frameHeld_ = false;
  knownAddr_.erase(locate(iSlot));
  for (int index = 0; index < 12; index += 1) release();
  return true;
}

}  // namespace obr
