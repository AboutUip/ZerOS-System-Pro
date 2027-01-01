#include "Zcp3Generator.hpp"

#include "../Diagnostic.hpp"
#include "../type/Type.hpp"

#include <algorithm>
#include <cstdint>
#include <functional>
#include <string>
#include <vector>

namespace obr {
namespace zcp3 {
namespace {

// Conservative end of the ordinary low RAM region in bytes. Unproven
// ranges keep the scalar loop, including device space and high mappings.
constexpr uint64_t kRamEndBytes = 8ull * 1024ull * 1024ull * 1024ull;
constexpr uint64_t kVectorByteLimit = 64ull * 1024ull * 1024ull;

struct BaseRef {
  bool literal = false;
  uint64_t address = 0;
  bool local = false;
  bool span = false;
  int slot = -1;
  int offset = 0;
  int capacity = 0;
  int dataReg = -1;
  int countReg = -1;
};

bool isLitInt(const Expr& expr, long long& value) {
  if (expr.kind != Expr::Kind::LitInt) return false;
  value = expr.integer;
  return true;
}

bool sameSlot(const Expr& expr, int slot) {
  return expr.kind == Expr::Kind::Name && expr.type == TypeKind::Long &&
         static_cast<int>(expr.integer) == slot;
}

}  // namespace

bool Generator::tryCompileBlockLoop(const Stmt& stmt) {
  if (blockLowerDisabled_ || currentFn_ == nullptr) return false;
  if (tryCompileTranscodeLoop(stmt)) return true;
  if (tryCompileSpreadLoop(stmt)) return true;

  std::function<bool(const Expr&)> hasVolatile = [&](const Expr& expr) -> bool {
    if (expr.volatilePointee) return true;
    for (const Expr& kid : expr.kids) {
      if (hasVolatile(kid)) return true;
    }
    return false;
  };
  std::function<bool(const std::vector<Stmt>&)> bodyVolatile;
  std::function<bool(const Stmt&)> stmtVolatile = [&](const Stmt& item) -> bool {
    if (hasVolatile(item.expr)) return true;
    if (bodyVolatile(item.body)) return true;
    return bodyVolatile(item.other);
  };
  bodyVolatile = [&](const std::vector<Stmt>& body) -> bool {
    for (const Stmt& item : body) {
      if (stmtVolatile(item)) return true;
    }
    return false;
  };
  if (stmtVolatile(stmt)) return false;

  auto memoryCallName = [&](const Expr& expr) -> std::string {
    if (expr.kind != Expr::Kind::Call || expr.integer < 0 ||
        static_cast<std::size_t>(expr.integer) >= unit_.functions.size()) {
      return std::string();
    }
    return unit_.functions[static_cast<std::size_t>(expr.integer)].name;
  };

  std::function<void(const std::vector<Stmt>&, std::vector<const Stmt*>&)> flatten;
  flatten = [&](const std::vector<Stmt>& body, std::vector<const Stmt*>& out) {
    for (const Stmt& item : body) {
      if (item.kind == Stmt::Kind::Block) flatten(item.body, out);
      else out.push_back(&item);
    }
  };

  auto matchInc = [&](const Stmt& item, int slot) -> bool {
    if (item.kind != Stmt::Kind::Expr) return false;
    const Expr& expr = item.expr;
    if (expr.kind == Expr::Kind::Update) {
      if (expr.op != Tok::PlusPlus || expr.kids.size() != 1) return false;
      const Expr& target = expr.kids[0];
      return sameSlot(target, slot) && !hasVolatile(target);
    }
    if (expr.kind != Expr::Kind::Assign || expr.kids.size() != 2) return false;
    const Expr& target = expr.kids[0];
    if (!sameSlot(target, slot) || hasVolatile(target)) return false;
    const Expr& rhs = expr.kids[1];
    if (expr.op == Tok::PlusEq) {
      long long one = 0;
      return isLitInt(rhs, one) && one == 1;
    }
    if (expr.op != Tok::Assign) return false;
    if (rhs.kind != Expr::Kind::Binary || rhs.op != Tok::Plus || rhs.kids.size() != 2) return false;
    long long one = 0;
    const auto isOne = [&](const Expr& e) { return isLitInt(e, one) && one == 1; };
    const auto isSlot = [&](const Expr& e) { return sameSlot(e, slot) && !hasVolatile(e); };
    return (isSlot(rhs.kids[0]) && isOne(rhs.kids[1])) || (isOne(rhs.kids[0]) && isSlot(rhs.kids[1]));
  };

  auto matchAccInc = [&](const Stmt& item, int& accSlot) -> bool {
    if (item.kind != Stmt::Kind::Expr) return false;
    const Expr& expr = item.expr;
    if (expr.kind == Expr::Kind::Update && expr.op == Tok::PlusPlus && expr.kids.size() == 1) {
      const Expr& target = expr.kids[0];
      if (target.kind != Expr::Kind::Name || target.type != TypeKind::Long || target.integer < 0) return false;
      accSlot = static_cast<int>(target.integer);
      if (isOutRefSlot(accSlot) || hasVolatile(target)) return false;
      if (currentFn_ == nullptr || accSlot >= currentFn_->words) return false;
      return true;
    }
    if (expr.kind != Expr::Kind::Assign || expr.kids.size() != 2) return false;
    const Expr& target = expr.kids[0];
    if (target.kind != Expr::Kind::Name || target.type != TypeKind::Long || target.integer < 0) return false;
    const int slot = static_cast<int>(target.integer);
    if (isOutRefSlot(slot) || hasVolatile(target)) return false;
    if (currentFn_ == nullptr || slot >= currentFn_->words) return false;
    if (expr.op == Tok::PlusEq) {
      long long one = 0;
      if (!isLitInt(expr.kids[1], one) || one != 1) return false;
      accSlot = slot;
      return true;
    }
    if (expr.op != Tok::Assign) return false;
    const Expr& rhs = expr.kids[1];
    if (rhs.kind != Expr::Kind::Binary || rhs.op != Tok::Plus || rhs.kids.size() != 2) return false;
    long long one = 0;
    const auto isOne = [&](const Expr& e) { return isLitInt(e, one) && one == 1; };
    const auto isSlot = [&](const Expr& e) { return sameSlot(e, slot) && !hasVolatile(e); };
    if (!((isSlot(rhs.kids[0]) && isOne(rhs.kids[1])) || (isOne(rhs.kids[0]) && isSlot(rhs.kids[1])))) {
      return false;
    }
    accSlot = slot;
    return true;
  };

  std::function<bool(const Expr&, BaseRef&)> parseBase;
  parseBase = [&](const Expr& expr, BaseRef& out) -> bool {
    if (hasVolatile(expr)) return false;
    if (expr.kind == Expr::Kind::LitInt) {
      if (expr.integer < 0) return false;
      const uint64_t address = static_cast<uint64_t>(expr.integer);
      if (address >= kRamEndBytes) return false;
      out = BaseRef{};
      out.literal = true;
      out.address = address;
      return true;
    }
    if (expr.kind == Expr::Kind::Cast && expr.type == TypeKind::Long && expr.kids.size() == 1) {
      return parseBase(expr.kids[0], out);
    }
    if (expr.kind == Expr::Kind::Unary && expr.op == Tok::BitAnd && expr.kids.size() == 1) {
      const Expr& name = expr.kids[0];
      if (name.kind != Expr::Kind::Name) return false;
      if (name.type != TypeKind::Struct && name.type != TypeKind::Union) return false;
      const int slot = static_cast<int>(name.integer);
      if (slot < 0 || isOutRefSlot(slot) || currentFn_ == nullptr || slot >= currentFn_->words) return false;
      int words = 0;
      if (name.type == TypeKind::Struct) words = structWords(name.typeName);
      else words = unionWords(name.typeName);
      if (words <= 0 || slot + words > currentFn_->words) return false;
      int bytes = 0;
      if (name.type == TypeKind::Struct) {
        const int bits = packedBits(name.typeName);
        bytes = bits > 0 ? (bits + 7) / 8 : words * 8;
      } else {
        const int bits = unionBits(name.typeName);
        bytes = bits > 0 ? (bits + 7) / 8 : words * 8;
      }
      if (bytes <= 0) return false;
      out = BaseRef{};
      out.local = true;
      out.slot = slot;
      out.offset = 0;
      out.capacity = bytes;
      return true;
    }
    if (expr.kind == Expr::Kind::Member && expr.type == TypeKind::Long && expr.integer == 0 &&
        expr.text == "data" && expr.kids.size() == 1) {
      const Expr& name = expr.kids[0];
      if (name.kind != Expr::Kind::Name || name.type != TypeKind::Span || name.typeName != "byte") {
        return false;
      }
      const int slot = static_cast<int>(name.integer);
      if (slot < 0 || isOutRefSlot(slot) || currentFn_ == nullptr || slot + 1 >= currentFn_->words) {
        return false;
      }
      out = BaseRef{};
      out.span = true;
      out.slot = slot;
      return true;
    }
    if (expr.kind == Expr::Kind::Binary && expr.op == Tok::Plus && expr.kids.size() == 2) {
      long long lit = 0;
      const Expr* other = nullptr;
      if (isLitInt(expr.kids[0], lit) && lit >= 0) other = &expr.kids[1];
      else if (isLitInt(expr.kids[1], lit) && lit >= 0) other = &expr.kids[0];
      if (other == nullptr) return false;
      BaseRef inner;
      if (!parseBase(*other, inner)) return false;
      if (lit > 0x7fffffffLL || inner.offset > 0x7fffffffLL - lit) return false;
      if (inner.literal) {
        if (inner.address > UINT64_MAX - static_cast<uint64_t>(lit)) return false;
        inner.address += static_cast<uint64_t>(lit);
        if (inner.address >= kRamEndBytes) return false;
      } else {
        inner.offset += static_cast<int>(lit);
        if (inner.local) {
          if (lit >= inner.capacity) return false;
          inner.capacity -= static_cast<int>(lit);
          if (inner.capacity <= 0) return false;
        }
      }
      out = inner;
      return true;
    }
    return false;
  };

  auto matchIndexedAddr = [&](const Expr& expr, int iSlot, int stride, BaseRef& out) -> bool {
    if (expr.kind != Expr::Kind::Binary || expr.op != Tok::Plus || expr.kids.size() != 2) return false;
    for (int order = 0; order < 2; order += 1) {
      const Expr& indexExpr = expr.kids[static_cast<std::size_t>(order)];
      const Expr& baseExpr = expr.kids[static_cast<std::size_t>(1 - order)];
      bool indexOk = false;
      if (stride == 1) {
        indexOk = sameSlot(indexExpr, iSlot) && !hasVolatile(indexExpr);
      } else if (indexExpr.kind == Expr::Kind::Binary && indexExpr.op == Tok::Star &&
                 indexExpr.kids.size() == 2) {
        long long value = 0;
        if (sameSlot(indexExpr.kids[0], iSlot) && isLitInt(indexExpr.kids[1], value) &&
            value == stride && !hasVolatile(indexExpr.kids[0])) {
          indexOk = true;
        }
        if (sameSlot(indexExpr.kids[1], iSlot) && isLitInt(indexExpr.kids[0], value) &&
            value == stride && !hasVolatile(indexExpr.kids[1])) {
          indexOk = true;
        }
      }
      if (indexOk) {
        BaseRef base;
        if (parseBase(baseExpr, base)) {
          out = base;
          return true;
        }
      }
    }
    return false;
  };

  auto matchLoadOctet = [&](const Expr& expr, int iSlot, BaseRef& base) -> bool {
    if (memoryCallName(expr) != "memory::loadOctet" || expr.kids.size() != 1) return false;
    return matchIndexedAddr(expr.kids[0], iSlot, 1, base);
  };
  auto matchLoad32 = [&](const Expr& expr, int iSlot, BaseRef& base) -> bool {
    if (memoryCallName(expr) != "memory::load32" || expr.kids.size() != 1) return false;
    return matchIndexedAddr(expr.kids[0], iSlot, 4, base);
  };
  auto matchStoreAddr = [&](const Expr& call, int iSlot, BaseRef& base) -> bool {
    if (memoryCallName(call) != "memory::storeOctet" || call.kids.size() != 2) return false;
    return matchIndexedAddr(call.kids[1], iSlot, 1, base);
  };

  // Loop condition: i < n, optionally combined with an extra test via &&.
  int iSlot = -1;
  int nCountSpanSlot = -1;
  const Expr* nExpr = nullptr;
  const Expr* extraTest = nullptr;
  bool compoundAnd = false;
  auto matchCond = [&](const Expr& expr) -> bool {
    if (expr.kind != Expr::Kind::Binary || expr.op != Tok::Lt || expr.kids.size() != 2) return false;
    const Expr& left = expr.kids[0];
    const Expr& right = expr.kids[1];
    if (left.kind != Expr::Kind::Name || left.type != TypeKind::Long || hasVolatile(left)) return false;
    const int slot = static_cast<int>(left.integer);
    if (slot < 0 || isOutRefSlot(slot) || currentFn_ == nullptr || slot >= currentFn_->words) return false;
    long long lit = 0;
    if (isLitInt(right, lit)) {
      if (lit < 0) return false;
    } else if (right.kind == Expr::Kind::Name) {
      if (right.type != TypeKind::Long || hasVolatile(right)) return false;
      const int nSlot = static_cast<int>(right.integer);
      if (nSlot < 0 || nSlot == slot || isOutRefSlot(nSlot) || currentFn_ == nullptr ||
          nSlot >= currentFn_->words) return false;
    } else if (right.kind == Expr::Kind::Member && right.type == TypeKind::Long &&
               right.integer == 64 && right.text == "count" && right.kids.size() == 1 &&
               right.kids[0].kind == Expr::Kind::Name && right.kids[0].type == TypeKind::Span &&
               right.kids[0].typeName == "byte" && !hasVolatile(right)) {
      const int nSlot = static_cast<int>(right.kids[0].integer);
      if (nSlot < 0 || nSlot == slot || isOutRefSlot(nSlot) || currentFn_ == nullptr ||
          nSlot + 1 >= currentFn_->words) return false;
      nCountSpanSlot = nSlot;
    } else {
      return false;
    }
    iSlot = slot;
    nExpr = &right;
    return true;
  };
  if (matchCond(stmt.expr)) {
    // simple loop condition
  } else if (stmt.expr.kind == Expr::Kind::Binary && stmt.expr.op == Tok::And && stmt.expr.kids.size() == 2) {
    if (matchCond(stmt.expr.kids[0])) extraTest = &stmt.expr.kids[1];
    else if (matchCond(stmt.expr.kids[1])) extraTest = &stmt.expr.kids[0];
    else return false;
    compoundAnd = true;
  } else {
    return false;
  }

  auto needleOk = [&](const Expr* needle, long long& value) -> bool {
    if (needle == nullptr) return false;
    if (isLitInt(*needle, value)) return value >= 0 && value <= 127;
    if (needle->kind != Expr::Kind::Name || needle->type != TypeKind::Long) return false;
    const int slot = static_cast<int>(needle->integer);
    return slot >= 0 && !isOutRefSlot(slot) && currentFn_ != nullptr && slot < currentFn_->words &&
           !hasVolatile(*needle);
  };

  std::vector<const Stmt*> body;
  flatten(stmt.body, body);

  enum class Kind { None, Fill, Copy, Prefix, Search, Compare, ByteCount, Vector };
  enum class StatMetric { Hits, Lines, Other };
  Kind kind = Kind::None;
  BaseRef bufA;
  BaseRef bufB;
  BaseRef bufC;
  const Expr* valueExpr = nullptr;
  const Expr* needleExpr = nullptr;
  StatMetric statMetric = StatMetric::Hits;
  int accSlot = -1;
  int vectorOp = -1;

  // Fill / copy: one statement then increment.
  if (body.size() == 2 && body[0]->kind == Stmt::Kind::Expr && body[0]->expr.kind == Expr::Kind::Call &&
      body[1]->kind == Stmt::Kind::Expr && matchInc(*body[1], iSlot)) {
    const Expr& call = body[0]->expr;
    if (memoryCallName(call) == "memory::storeOctet" && call.kids.size() == 2) {
      const Expr& value = call.kids[0];
      if (value.kind == Expr::Kind::LitInt) {
        valueExpr = &value;
        if (matchStoreAddr(call, iSlot, bufA)) kind = Kind::Fill;
      } else if (value.kind == Expr::Kind::Name && value.type == TypeKind::Long && value.integer >= 0 &&
                 !isOutRefSlot(static_cast<int>(value.integer)) && currentFn_ != nullptr &&
                 value.integer < currentFn_->words && !hasVolatile(value)) {
        valueExpr = &value;
        if (matchStoreAddr(call, iSlot, bufA)) kind = Kind::Fill;
      } else if (memoryCallName(value) == "memory::loadOctet" && value.kids.size() == 1 &&
                 matchLoadOctet(value, iSlot, bufB) && matchStoreAddr(call, iSlot, bufA)) {
        kind = Kind::Copy;
      }
    }
  }

  // Compound condition forms: while (i < n && test) i++;
  if (kind == Kind::None && compoundAnd && body.size() == 1 && matchInc(*body[0], iSlot) &&
      extraTest != nullptr && extraTest->kind == Expr::Kind::Binary && extraTest->kids.size() == 2) {
    const Expr& lhs = extraTest->kids[0];
    const Expr& rhs = extraTest->kids[1];
    long long needle = 0;
    BaseRef ba;
    BaseRef bb;
    if (extraTest->op == Tok::Eq) {
      if (matchLoadOctet(lhs, iSlot, ba) && needleOk(&rhs, needle)) {
        kind = Kind::Prefix; bufA = ba; needleExpr = &rhs;
      } else if (matchLoadOctet(rhs, iSlot, ba) && needleOk(&lhs, needle)) {
        kind = Kind::Prefix; bufA = ba; needleExpr = &lhs;
      } else if (matchLoadOctet(lhs, iSlot, ba) && matchLoadOctet(rhs, iSlot, bb)) {
        kind = Kind::Compare; bufA = ba; bufB = bb;
      }
    } else if (extraTest->op == Tok::Ne) {
      if (matchLoadOctet(lhs, iSlot, ba) && needleOk(&rhs, needle)) {
        kind = Kind::Search; bufA = ba; needleExpr = &rhs;
      } else if (matchLoadOctet(rhs, iSlot, ba) && needleOk(&lhs, needle)) {
        kind = Kind::Search; bufA = ba; needleExpr = &lhs;
      }
    }
  }

  // Break forms: while (i < n) { if (test) break; i++; }
  if (kind == Kind::None && !compoundAnd && body.size() == 2 &&
      body[0]->kind == Stmt::Kind::If && body[0]->other.empty() &&
      body[1]->kind == Stmt::Kind::Expr && matchInc(*body[1], iSlot)) {
    std::vector<const Stmt*> ifBody;
    flatten(body[0]->body, ifBody);
    if (ifBody.size() == 1 && ifBody[0]->kind == Stmt::Kind::Break) {
      const Expr& cond = body[0]->expr;
      if (cond.kind == Expr::Kind::Binary && cond.kids.size() == 2) {
        BaseRef ba;
        BaseRef bb;
        long long needle = 0;
        if (cond.op == Tok::Ne && matchLoadOctet(cond.kids[0], iSlot, ba) && needleOk(&cond.kids[1], needle)) {
          kind = Kind::Prefix; bufA = ba; needleExpr = &cond.kids[1];
        } else if (cond.op == Tok::Ne && matchLoadOctet(cond.kids[1], iSlot, ba) &&
                   needleOk(&cond.kids[0], needle)) {
          kind = Kind::Prefix; bufA = ba; needleExpr = &cond.kids[0];
        } else if (cond.op == Tok::Eq && matchLoadOctet(cond.kids[0], iSlot, ba) &&
                   needleOk(&cond.kids[1], needle)) {
          kind = Kind::Search; bufA = ba; needleExpr = &cond.kids[1];
        } else if (cond.op == Tok::Eq && matchLoadOctet(cond.kids[1], iSlot, ba) &&
                   needleOk(&cond.kids[0], needle)) {
          kind = Kind::Search; bufA = ba; needleExpr = &cond.kids[0];
        } else if (cond.op == Tok::Ne && matchLoadOctet(cond.kids[0], iSlot, ba) &&
                   matchLoadOctet(cond.kids[1], iSlot, bb)) {
          kind = Kind::Compare; bufA = ba; bufB = bb;
        } else if (cond.op == Tok::Ne && matchLoadOctet(cond.kids[1], iSlot, ba) &&
                   matchLoadOctet(cond.kids[0], iSlot, bb)) {
          kind = Kind::Compare; bufA = bb; bufB = ba;
        }
      }
    }
  }

  // Byte statistics loops: if (predicate) acc++; i++;
  if (kind == Kind::None && body.size() == 2 && body[0]->kind == Stmt::Kind::If &&
      body[0]->other.empty() && body[1]->kind == Stmt::Kind::Expr && matchInc(*body[1], iSlot)) {
    std::vector<const Stmt*> ifBody;
    flatten(body[0]->body, ifBody);
    if (ifBody.size() == 1 && matchAccInc(*ifBody[0], accSlot) && accSlot != iSlot) {
      const Expr& cond = body[0]->expr;
      if (cond.kind == Expr::Kind::Binary && cond.kids.size() == 2 && cond.op == Tok::Eq) {
        BaseRef ba;
        long long needle = 0;
        if (matchLoadOctet(cond.kids[0], iSlot, ba) && needleOk(&cond.kids[1], needle)) {
          kind = Kind::ByteCount; bufA = ba; needleExpr = &cond.kids[1];
          long long lit = 0;
          statMetric = isLitInt(cond.kids[1], lit) && lit == 10 ? StatMetric::Lines : StatMetric::Hits;
        } else if (matchLoadOctet(cond.kids[1], iSlot, ba) && needleOk(&cond.kids[0], needle)) {
          kind = Kind::ByteCount; bufA = ba; needleExpr = &cond.kids[0];
          long long lit = 0;
          statMetric = isLitInt(cond.kids[0], lit) && lit == 10 ? StatMetric::Lines : StatMetric::Hits;
        }
      } else if (cond.kind == Expr::Kind::Binary && cond.op == Tok::Or && cond.kids.size() == 2) {
        // (loadOctet(base+i) < 32 || loadOctet(base+i) > 126) and <=31/>=127 forms.
        auto parseBound = [&](const Expr& side, BaseRef& b, int& lowKind) -> bool {
          if (side.kind != Expr::Kind::Binary || side.kids.size() != 2) return false;
          const Expr& left = side.kids[0];
          const Expr& right = side.kids[1];
          long long literal = 0;
          bool flipped = false;
          const Expr* loadExpr = nullptr;
          if (matchLoadOctet(left, iSlot, b) && isLitInt(right, literal)) {
            loadExpr = &left;
          } else if (matchLoadOctet(right, iSlot, b) && isLitInt(left, literal)) {
            loadExpr = &right;
            flipped = true;
          }
          if (loadExpr == nullptr) return false;
          Tok op = side.op;
          if (flipped) {
            if (op == Tok::Lt) op = Tok::Gt;
            else if (op == Tok::Le) op = Tok::Ge;
            else if (op == Tok::Gt) op = Tok::Lt;
            else if (op == Tok::Ge) op = Tok::Le;
          }
          if ((op == Tok::Lt && literal == 32) || (op == Tok::Le && literal == 31)) {
            lowKind = 0;
            return true;
          }
          if ((op == Tok::Gt && literal == 126) || (op == Tok::Ge && literal == 127)) {
            lowKind = 1;
            return true;
          }
          return false;
        };
        BaseRef b0;
        BaseRef b1;
        int k0 = -1;
        int k1 = -1;
        if (parseBound(cond.kids[0], b0, k0) && parseBound(cond.kids[1], b1, k1) &&
            k0 != k1 && b0.local == b1.local && b0.literal == b1.literal && b0.span == b1.span &&
            b0.address == b1.address && b0.slot == b1.slot && b0.offset == b1.offset &&
            b0.capacity == b1.capacity) {
          kind = Kind::ByteCount;
          bufA = b0;
          needleExpr = nullptr;
          statMetric = StatMetric::Other;
        }
      }
    }
  }

  // Vector loop: memory::store32(load32(A+i*4) op load32(B+i*4), C+i*4); i++;
  if (kind == Kind::None && body.size() == 2 && body[0]->kind == Stmt::Kind::Expr &&
      body[0]->expr.kind == Expr::Kind::Call && body[1]->kind == Stmt::Kind::Expr &&
      matchInc(*body[1], iSlot)) {
    const Expr& call = body[0]->expr;
    if (memoryCallName(call) == "memory::store32" && call.kids.size() == 2 &&
        matchIndexedAddr(call.kids[1], iSlot, 4, bufC)) {
      const Expr& value = call.kids[0];
      if (value.kind == Expr::Kind::Binary && value.kids.size() == 2) {
        BaseRef la;
        BaseRef lb;
        if (matchLoad32(value.kids[0], iSlot, la) && matchLoad32(value.kids[1], iSlot, lb)) {
          if (value.op == Tok::Plus) vectorOp = 0;
          else if (value.op == Tok::Minus) vectorOp = 1;
          else if (value.op == Tok::Star) vectorOp = 2;
          else if (value.op == Tok::BitXor) vectorOp = 3;
          if (vectorOp >= 0) {
            if (la.span || lb.span || bufC.span) return false;
            kind = Kind::Vector; bufA = la; bufB = lb;
          }
        }
      }
    }
  }

  if (kind == Kind::None) return false;

  auto overlap = [](const BaseRef& left, const BaseRef& right) -> bool {
    if (!left.local || !right.local) return false;
    const long long l0 = static_cast<long long>(left.slot) * 8 + left.offset;
    const long long l1 = l0 + left.capacity;
    const long long r0 = static_cast<long long>(right.slot) * 8 + right.offset;
    const long long r1 = r0 + right.capacity;
    return l0 < r1 && r0 < l1;
  };
  auto sameBase = [](const BaseRef& left, const BaseRef& right) -> bool {
    if (left.literal && right.literal) return left.address == right.address;
    if (left.local && right.local) return left.slot == right.slot && left.offset == right.offset;
    return false;
  };
  auto slotInBase = [](int slot, const BaseRef& base) -> bool {
    if (!base.local) return false;
    const long long s0 = static_cast<long long>(slot) * 8;
    const long long s1 = s0 + 8;
    const long long b0 = static_cast<long long>(base.slot) * 8 + base.offset;
    const long long b1 = b0 + base.capacity;
    return s0 < b1 && b0 < s1;
  };
  std::vector<BaseRef> bases;
  if (kind == Kind::Fill || kind == Kind::Prefix || kind == Kind::Search || kind == Kind::ByteCount) {
    bases.push_back(bufA);
  } else if (kind == Kind::Copy || kind == Kind::Compare) {
    bases.push_back(bufA);
    bases.push_back(bufB);
  } else if (kind == Kind::Vector) {
    bases.push_back(bufA);
    bases.push_back(bufB);
    bases.push_back(bufC);
  }
  auto anySlotInBases = [&](int slot) -> bool {
    for (const BaseRef& base : bases) {
      if (slotInBase(slot, base)) return true;
      if (base.span && (slot == base.slot || slot == base.slot + 1)) return true;
    }
    return false;
  };
  if (anySlotInBases(iSlot)) return false;
  if (nExpr->kind == Expr::Kind::Name && anySlotInBases(static_cast<int>(nExpr->integer))) return false;
  if (valueExpr != nullptr && valueExpr->kind == Expr::Kind::Name &&
      (static_cast<int>(valueExpr->integer) == iSlot ||
       anySlotInBases(static_cast<int>(valueExpr->integer)))) {
    return false;
  }
  if (kind == Kind::ByteCount) {
    if (anySlotInBases(accSlot)) return false;
    if (needleExpr != nullptr && needleExpr->kind == Expr::Kind::Name) {
      const int slot = static_cast<int>(needleExpr->integer);
      if (slot == accSlot || slot == iSlot || anySlotInBases(slot)) return false;
    }
  }
  if (kind == Kind::Prefix || kind == Kind::Search) {
    if (needleExpr != nullptr && needleExpr->kind == Expr::Kind::Name) {
      const int slot = static_cast<int>(needleExpr->integer);
      if (slot == iSlot || anySlotInBases(slot)) return false;
    }
  }
  if (kind == Kind::Fill && valueExpr != nullptr && valueExpr->kind == Expr::Kind::Name) {
    if (static_cast<int>(valueExpr->integer) == iSlot) return false;
  }
  if (kind == Kind::Copy) {
    if (overlap(bufA, bufB)) {
      if (!sameBase(bufA, bufB)) {
        const long long dst = static_cast<long long>(bufA.slot) * 8 + bufA.offset;
        const long long src = static_cast<long long>(bufB.slot) * 8 + bufB.offset;
        if (dst > src) return false;
      }
    }
  }
  if (kind == Kind::Vector) {
    auto vectorLocalOverlapOk = [&](const BaseRef& src) -> bool {
      if (!overlap(bufC, src)) return true;
      return sameBase(bufC, src);
    };
    if (!vectorLocalOverlapOk(bufA) || !vectorLocalOverlapOk(bufB)) return false;
  }

  const uint64_t kBlockLimit = Generator::kBlockLimit;
  uint64_t maxFast = kBlockLimit;
  if (kind == Kind::Vector) {
    uint64_t maxBytes = kVectorByteLimit;
    for (const BaseRef& base : bases) {
      if (base.local) maxBytes = std::min<uint64_t>(maxBytes, static_cast<uint64_t>(base.capacity));
    }
    maxFast = std::min<uint64_t>(kBlockLimit, maxBytes / 4);
  } else {
    for (const BaseRef& base : bases) {
      if (base.local) maxFast = std::min<uint64_t>(maxFast, static_cast<uint64_t>(base.capacity));
    }
  }
  // Bound the whole literal range, not just its starting address. Dynamic
  // spans are guarded below after applying the byte offset and end index.
  for (const BaseRef& base : bases) {
    if (base.literal) {
      const uint64_t stride = kind == Kind::Vector ? 4 : 1;
      maxFast = std::min(maxFast, (kRamEndBytes - base.address) / stride);
    }
  }
  if (maxFast == 0) return false;

  long long nLiteral = 0;
  const bool nIsLiteral = isLitInt(*nExpr, nLiteral);
  const bool nIsSpanCount = nCountSpanSlot >= 0;
  if (nIsLiteral && (nLiteral < 0 || static_cast<uint64_t>(nLiteral) > maxFast)) return false;
  int nSlot = -1;
  if (!nIsLiteral && !nIsSpanCount) nSlot = static_cast<int>(nExpr->integer);

  int literalNeedle = -1;
  int needleSlot = -1;
  if (needleExpr != nullptr) {
    long long value = 0;
    if (isLitInt(*needleExpr, value)) literalNeedle = static_cast<int>(value);
    else needleSlot = static_cast<int>(needleExpr->integer);
  }

  const std::size_t savedBase = nextTemp_;
  const int fallback = newLabel();
  const int done = newLabel();

  // A span is a pair of ordinary frame words.  Snapshot both words before
  // entering the loop so an aliased destination cannot change the fast path's
  // address or capacity part-way through the operation.
  int nextSpanReg = 23;
  for (BaseRef& base : bases) {
    if (!base.span) continue;
    if (nextSpanReg > 25) return false;
    base.dataReg = nextSpanReg++;
    base.countReg = nextSpanReg++;
    emitMov(28, 63);
    emitConst(16, frameOffset(base.slot));
    emitRegOp(op::kAdd, 28, 28, 16);
    emitLoad(static_cast<uint8_t>(base.dataReg), 28, 8, 0);
    emitLoad(static_cast<uint8_t>(base.countReg), 28, 8, 8);
  }
  for (BaseRef* target : {&bufA, &bufB, &bufC}) {
    if (!target->span) continue;
    for (const BaseRef& base : bases) {
      if (base.span && base.slot == target->slot && base.offset == target->offset) {
        target->dataReg = base.dataReg;
        target->countReg = base.countReg;
        break;
      }
    }
  }

  if (nIsSpanCount) {
    int countReg = -1;
    for (const BaseRef& base : bases) {
      if (base.span && base.slot == nCountSpanSlot) {
        countReg = base.countReg;
        break;
      }
    }
    if (countReg >= 0) {
      emitMov(11, static_cast<uint8_t>(countReg));
    } else {
      emitMov(28, 63);
      emitConst(16, frameOffset(nCountSpanSlot));
      emitRegOp(op::kAdd, 28, 28, 16);
      emitLoad(11, 28, 8, 8);
    }
  }

  loadSlot(10, iSlot);
  if (nIsLiteral) emitConst(11, static_cast<uint64_t>(nLiteral));
  else if (!nIsSpanCount) loadSlot(11, nSlot);

  // Runtime guards: negative index -> scalar; empty loop -> done; oversized n -> scalar.
  emitConst(16, 0);
  emitRegOp(op::kLt, 17, 10, 16);
  emitBranchIfNonZero(17, fallback);
  emitRegOp(op::kLt, 17, 10, 11);
  emitBranchIfZero(17, done);
  emitConst(16, maxFast);
  emitRegOp(op::kUlt, 17, 16, 11);
  emitBranchIfNonZero(17, fallback);

  // Dynamic span capacity is checked against the same absolute end index as
  // the scalar loop.  A constant offset before the index reduces capacity.
  for (const BaseRef& base : bases) {
    if (!base.span) continue;
    emitConst(16, 0);
    emitRegOp(op::kLt, 17, static_cast<uint8_t>(base.countReg), 16);
    emitBranchIfNonZero(17, fallback);
    if (base.offset > 0) {
      emitConst(16, static_cast<uint64_t>(base.offset));
      emitRegOp(op::kUlt, 17, static_cast<uint8_t>(base.countReg), 16);
      emitBranchIfNonZero(17, fallback);
    }
    emitMov(27, static_cast<uint8_t>(base.countReg));
    if (base.offset > 0) {
      emitConst(16, static_cast<uint64_t>(base.offset));
      emitRegOp(op::kSub, 27, 27, 16);
    }
    emitRegOp(op::kUlt, 17, 27, 11);
    emitBranchIfNonZero(17, fallback);
  }

  // Literal base ranges must not alias the current frame (including temps/state
  // and loop variables): otherwise scalar byte-by-byte ordering could observe
  // mutations that the block instruction loads once or snapshots.
  auto emitLiteralFrameGuard = [&](const BaseRef& base, uint64_t scale, int failLabel) {
    if (!base.literal) return;
    emitConst(16, base.address);
    emitMov(17, 10);
    if (scale == 1) {
      emitRegOp(op::kAdd, 17, 17, 16);
      emitMov(18, 11);
      emitRegOp(op::kAdd, 18, 18, 16);
    } else {
      emitConst(15, scale);
      emitRegOp(op::kMul, 17, 17, 15);
      emitRegOp(op::kAdd, 17, 17, 16);
      emitMov(18, 11);
      emitRegOp(op::kMul, 18, 18, 15);
      emitRegOp(op::kAdd, 18, 18, 16);
    }
    const std::size_t frameConst = emitConst(19, 0);
    blockFrameGuardConsts_.push_back(frameConst);
    emitMov(15, 63);
    emitRegOp(op::kAdd, 15, 15, 19);  // frame end
    const int skip = newLabel();
    emitRegOp(op::kUlt, 13, 17, 15);
    emitBranchIfZero(13, skip);
    emitRegOp(op::kUlt, 13, 63, 18);
    emitBranchIfNonZero(13, failLabel);
    bindLabel(skip);
  };
  const uint64_t baseScale = kind == Kind::Vector ? 4 : 1;
  for (const BaseRef& base : bases) emitLiteralFrameGuard(base, baseScale, fallback);

  // count in r12: bytes for byte ops, elements for vector ops.
  emitRegOp(op::kSub, 12, 11, 10);

  // Dynamic spans still carry only an address and a byte count.  Keep the
  // existing non-MMIO contract, and reject any range that touches the current
  // frame: scalar loop bookkeeping and span headers would otherwise be read
  // with different timing by a block instruction.
  for (const BaseRef& base : bases) {
    if (!base.span) continue;
    emitConst(16, kRamEndBytes);
    emitRegOp(op::kUlt, 17, static_cast<uint8_t>(base.dataReg), 16);
    emitBranchIfZero(17, fallback);
    emitMov(17, static_cast<uint8_t>(base.dataReg));
    emitMov(18, 17);
    if (base.offset > 0) {
      emitConst(16, static_cast<uint64_t>(base.offset));
      emitRegOp(op::kAdd, 17, 17, 16);
      emitRegOp(op::kAdd, 18, 18, 16);
    }
    emitRegOp(op::kAdd, 17, 17, 10);
    emitRegOp(op::kAdd, 18, 18, 11);
    emitConst(16, kRamEndBytes);
    emitRegOp(op::kUlt, 13, 16, 18);
    emitBranchIfNonZero(13, fallback);
    const std::size_t frameConst = emitConst(19, 0);
    blockFrameGuardConsts_.push_back(frameConst);
    emitMov(15, 63);
    emitRegOp(op::kAdd, 15, 15, 19);
    const int skip = newLabel();
    emitRegOp(op::kUlt, 13, 17, 15);
    emitBranchIfZero(13, skip);
    emitRegOp(op::kUlt, 13, 63, 18);
    emitBranchIfNonZero(13, fallback);
    bindLabel(skip);
  }

  if (kind == Kind::Copy && bufA.literal && bufB.literal && bufA.address > bufB.address) {
    const uint64_t diff = bufA.address - bufB.address;
    emitConst(16, diff);
    emitRegOp(op::kUlt, 17, 16, 12);
    emitBranchIfNonZero(17, fallback);
  }
  if (kind == Kind::Vector) {
    auto emitVectorLiteralOverlapGuard = [&](const BaseRef& src) {
      if (!(bufC.literal && src.literal) || bufC.address == src.address) return;
      const uint64_t diff = bufC.address > src.address ? bufC.address - src.address
                                                       : src.address - bufC.address;
      if (diff > 0x7fffffffULL) return;
      emitConst(16, diff);
      emitConst(15, 4);
      emitRegOp(op::kMul, 17, 12, 15);  // count bytes
      emitRegOp(op::kUlt, 17, 16, 17);
      emitBranchIfNonZero(17, fallback);
    };
    emitVectorLiteralOverlapGuard(bufA);
    emitVectorLiteralOverlapGuard(bufB);
  }

  if (needleSlot >= 0) {
    loadSlot(14, needleSlot);
    emitConst(16, 0);
    emitRegOp(op::kLt, 17, 14, 16);
    emitBranchIfNonZero(17, fallback);
    emitConst(16, 127);
    emitRegOp(op::kUlt, 17, 16, 14);
    emitBranchIfNonZero(17, fallback);
  } else if (literalNeedle >= 0) {
    emitConst(14, static_cast<uint64_t>(literalNeedle));
  }

  auto emitBaseAddr = [&](uint8_t reg, const BaseRef& base, uint64_t scale) {
    if (base.local) {
      emitMov(reg, 63);
      emitConst(16, frameOffset(base.slot) + static_cast<uint64_t>(base.offset));
      emitRegOp(op::kAdd, reg, reg, 16);
    } else if (base.span) {
      emitMov(reg, static_cast<uint8_t>(base.dataReg));
      if (base.offset > 0) {
        emitConst(16, static_cast<uint64_t>(base.offset));
        emitRegOp(op::kAdd, reg, reg, 16);
      }
    } else {
      emitConst(reg, base.address);
    }
    if (scale == 1) {
      emitRegOp(op::kAdd, reg, reg, 10);
    } else {
      emitConst(16, scale);
      emitRegOp(op::kMul, 15, 10, 16);
      emitRegOp(op::kAdd, reg, reg, 15);
    }
  };

  if (kind == Kind::Fill) {
    emitBaseAddr(20, bufA, 1);
    if (valueExpr->kind == Expr::Kind::Name) loadSlot(21, static_cast<int>(valueExpr->integer));
    else emitConst(21, static_cast<uint64_t>(valueExpr->integer));
    emitBlockOp(op::kRepeat, 0, 20, 21, 12);
    storeSlot(iSlot, 11);
    emitJump(done);
  } else if (kind == Kind::Copy) {
    emitBaseAddr(20, bufA, 1);
    emitBaseAddr(21, bufB, 1);
    if (bufA.span || bufB.span) {
      const int safe = newLabel();
      emitRegOp(op::kUlt, 17, 21, 20);  // src < dst
      emitBranchIfZero(17, safe);       // dst <= src is forward-copy safe
      emitMov(22, 21);
      emitRegOp(op::kAdd, 22, 22, 12);
      emitRegOp(op::kUlt, 17, 20, 22);  // dst < src + count
      emitBranchIfNonZero(17, fallback);
      bindLabel(safe);
    }
    emitBlockOp(op::kMove, 0, 20, 21, 12);
    storeSlot(iSlot, 11);
    emitJump(done);
  } else if (kind == Kind::Prefix) {
    emitBaseAddr(20, bufA, 1);
    emitBlockOp(op::kSpan, 0, 20, 12, 14);
    emitRegOp(op::kAdd, 10, 10, 0);
    storeSlot(iSlot, 10);
    emitJump(done);
  } else if (kind == Kind::Search) {
    emitBaseAddr(20, bufA, 1);
    Zcp3Instruction locate{};
    locate.opcode = op::kLocate;
    locate.D = 0;
    locate.A = 20;
    locate.B = 12;
    locate.C = 14;
    locate.I = 1;
    addInst(locate);
    const int notFound = newLabel();
    const int stored = newLabel();
    emitConst(16, ~static_cast<uint64_t>(0));
    emitRegOp(op::kEq, 17, 0, 16);
    emitBranchIfNonZero(17, notFound);
    emitRegOp(op::kAdd, 10, 10, 0);
    emitJump(stored);
    bindLabel(notFound);
    emitMov(10, 11);
    bindLabel(stored);
    storeSlot(iSlot, 10);
    emitJump(done);
  } else if (kind == Kind::Compare) {
    emitBaseAddr(20, bufA, 1);
    emitBaseAddr(21, bufB, 1);
    emitBlockOp(op::kCompare, 0, 20, 21, 12);
    emitConst(16, 0);
    emitRegOp(op::kEq, 17, 0, 16);
    emitBranchIfZero(17, fallback);
    storeSlot(iSlot, 11);
    emitJump(done);
  } else if (kind == Kind::ByteCount) {
    const std::size_t stateBlock = reserveTempBlock(12);
    emitMov(20, 63);
    emitConst(16, tempOffset(stateBlock));
    emitRegOp(op::kAdd, 20, 20, 16);
    emitConst(16, 0);
    emitConst(17, 96);
    emitBlockOp(op::kRepeat, 0, 20, 16, 17);
    uint64_t selector = 5;
    int stateWord = 5;
    if (statMetric == StatMetric::Lines) {
      selector = 0;
      stateWord = 0;
    } else if (statMetric == StatMetric::Other) {
      selector = 4;
      stateWord = 4;
    } else if (needleSlot >= 0 || literalNeedle >= 0) {
      emitStore(20, 14, 8, 88);
    }
    emitBaseAddr(21, bufA, 1);
    Zcp3Instruction scan{};
    scan.opcode = op::kScan;
    scan.D = 0;
    scan.A = 21;
    scan.B = 12;
    scan.C = 20;
    scan.I = selector;
    addInst(scan);
    emitRegOp(op::kEq, 17, 0, 12);
    emitBranchIfZero(17, fallback);
    emitLoad(13, 20, 8, stateWord * 8);
    loadSlot(15, accSlot);
    emitRegOp(op::kAdd, 15, 15, 13);
    storeSlot(accSlot, 15);
    storeSlot(iSlot, 11);
    emitJump(done);
  } else if (kind == Kind::Vector) {
    const std::size_t descA = reserveTempBlock(2);
    const std::size_t descB = reserveTempBlock(2);
    const std::size_t descC = reserveTempBlock(2);
    auto storeDescriptor = [&](std::size_t desc, const BaseRef& base) {
      emitBaseAddr(20, base, 4);
      emitStore(63, 20, 8, static_cast<int64_t>(tempOffset(desc)));
      emitStore(63, 12, 8, static_cast<int64_t>(tempOffset(desc + 1)));
    };
    storeDescriptor(descA, bufA);
    storeDescriptor(descB, bufB);
    storeDescriptor(descC, bufC);
    emitMov(20, 63);
    emitConst(16, tempOffset(descA));
    emitRegOp(op::kAdd, 20, 20, 16);
    emitMov(21, 63);
    emitConst(16, tempOffset(descB));
    emitRegOp(op::kAdd, 21, 21, 16);
    emitMov(22, 63);
    emitConst(16, tempOffset(descC));
    emitRegOp(op::kAdd, 22, 22, 16);
    Zcp3Instruction vector{};
    vector.opcode = op::kVector;
    vector.D = 0;
    vector.A = 20;
    vector.B = 21;
    vector.C = 22;
    vector.I = static_cast<uint64_t>(vectorOp);
    addInst(vector);
    storeSlot(iSlot, 11);
    emitJump(done);
  }

  bindLabel(fallback);
  nextTemp_ = savedBase;
  const bool previousDisabled = blockLowerDisabled_;
  blockLowerDisabled_ = true;
  compileWhile(stmt);
  blockLowerDisabled_ = previousDisabled;
  bindLabel(done);
  nextTemp_ = savedBase;
  return true;
}

}  // namespace zcp3
}  // namespace obr
