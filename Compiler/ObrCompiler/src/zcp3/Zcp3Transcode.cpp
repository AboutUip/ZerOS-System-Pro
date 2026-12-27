#include "Zcp3Generator.hpp"

#include "../Diagnostic.hpp"
#include "../type/Type.hpp"

#include <algorithm>
#include <cstdint>
#include <functional>
#include <map>
#include <string>
#include <utility>
#include <vector>

namespace obr {
namespace zcp3 {
namespace {

constexpr uint64_t kTranscodeMmioLimit = 64ull * 1024ull * 1024ull * 1024ull;

struct TBase {
  bool literal = false;
  uint64_t address = 0;
  bool local = false;
  int slot = -1;
  int offset = 0;
  int capacity = 0;
};

struct AddrRef {
  TBase base;
  bool hasBase = false;
  int indexSlot = -1;
  int coeff = 0;
  int modulo = 0;
  int64_t offset = 0;
};

bool sameBase(const TBase& left, const TBase& right) {
  if (left.local != right.local || left.literal != right.literal) return false;
  if (left.local) {
    return left.slot == right.slot && left.offset == right.offset && left.capacity == right.capacity;
  }
  return left.address == right.address;
}

bool baseOverlap(const TBase& left, const TBase& right) {
  if (!left.local || !right.local) return false;
  const int64_t l0 = static_cast<int64_t>(left.slot) * 8 + left.offset;
  const int64_t l1 = l0 + left.capacity;
  const int64_t r0 = static_cast<int64_t>(right.slot) * 8 + right.offset;
  const int64_t r1 = r0 + right.capacity;
  return l0 < r1 && r0 < l1;
}

bool hasVolatile(const Expr& expr) {
  if (expr.volatilePointee) return true;
  for (const Expr& kid : expr.kids) {
    if (hasVolatile(kid)) return true;
  }
  return false;
}

bool stmtVolatile(const Stmt& stmt);

bool bodyVolatile(const std::vector<Stmt>& body) {
  for (const Stmt& item : body) {
    if (stmtVolatile(item)) return true;
  }
  return false;
}

bool stmtVolatile(const Stmt& stmt) {
  if (hasVolatile(stmt.expr)) return true;
  if (bodyVolatile(stmt.body)) return true;
  return bodyVolatile(stmt.other);
}

bool isLit(const Expr& expr, long long value) {
  return expr.kind == Expr::Kind::LitInt && expr.integer == value;
}

bool isLongSlotName(const Expr& expr, int& slot) {
  if (expr.kind != Expr::Kind::Name || expr.type != TypeKind::Long) return false;
  slot = static_cast<int>(expr.integer);
  return slot >= 0;
}

void flattenBlock(const std::vector<Stmt>& body, std::vector<const Stmt*>& out) {
  for (const Stmt& item : body) {
    if (item.kind == Stmt::Kind::Block) flattenBlock(item.body, out);
    else out.push_back(&item);
  }
}

std::string tokTag(Tok op) {
  switch (op) {
    case Tok::Plus: return "+";
    case Tok::Minus: return "-";
    case Tok::Star: return "*";
    case Tok::Slash: return "/";
    case Tok::Percent: return "%";
    case Tok::BitAnd: return "&";
    case Tok::BitOr: return "|";
    case Tok::BitXor: return "^";
    case Tok::Shl: return "<<";
    case Tok::Shr: return ">>";
    case Tok::UShr: return ">>>";
    case Tok::Eq: return "==";
    case Tok::Ne: return "!=";
    case Tok::Lt: return "<";
    case Tok::Le: return "<=";
    case Tok::Gt: return ">";
    case Tok::Ge: return ">=";
    case Tok::And: return "&&";
    case Tok::Or: return "||";
    case Tok::Not: return "!";
    case Tok::BitNot: return "~";
    default: return "?";
  }
}

bool commutativeOp(Tok op) {
  return op == Tok::Plus || op == Tok::Star || op == Tok::BitAnd || op == Tok::BitOr ||
         op == Tok::BitXor || op == Tok::Eq || op == Tok::Ne || op == Tok::And || op == Tok::Or;
}

std::string sLit(long long value) { return "#" + std::to_string(value); }

std::string sBin(Tok op, std::string left, std::string right) {
  if (commutativeOp(op) && right < left) std::swap(left, right);
  return "(" + tokTag(op) + " " + left + " " + right + ")";
}

struct SigEnv {
  std::map<int, std::string> vars;
  std::function<bool(const Expr&, std::string&)> callToken;
};

bool exprSig(const Expr& expr, const SigEnv& env, std::string& out) {
  if (expr.kind == Expr::Kind::LitInt) {
    out = sLit(expr.integer);
    return true;
  }
  if (expr.kind == Expr::Kind::Name && expr.type == TypeKind::Long) {
    const auto found = env.vars.find(static_cast<int>(expr.integer));
    if (found == env.vars.end()) return false;
    out = found->second;
    return true;
  }
  if (expr.kind == Expr::Kind::Cast && expr.kids.size() == 1 && expr.type == TypeKind::Long) {
    return exprSig(expr.kids[0], env, out);
  }
  if (expr.kind == Expr::Kind::Call) {
    return env.callToken ? env.callToken(expr, out) : false;
  }
  if (expr.kind == Expr::Kind::Binary && expr.kids.size() == 2) {
    std::string left;
    std::string right;
    if (!exprSig(expr.kids[0], env, left)) return false;
    if (!exprSig(expr.kids[1], env, right)) return false;
    out = sBin(expr.op, left, right);
    return true;
  }
  if (expr.kind == Expr::Kind::Unary && expr.kids.size() == 1) {
    std::string inner;
    if (!exprSig(expr.kids[0], env, inner)) return false;
    out = "(" + tokTag(expr.op) + " " + inner + ")";
    return true;
  }
  return false;
}

bool matchParamSlot(int slot, const Function* fn) {
  return slot >= 0 && fn != nullptr && slot < fn->words;
}

}  // namespace

bool Generator::tryCompileTranscodeLoop(const Stmt& stmt) {
  if (blockLowerDisabled_ || currentFn_ == nullptr) return false;
  if (stmt.kind != Stmt::Kind::While) return false;
  if (stmtVolatile(stmt)) return false;

  auto memoryCallName = [&](const Expr& expr) -> std::string {
    if (expr.kind != Expr::Kind::Call || expr.integer < 0 ||
        static_cast<std::size_t>(expr.integer) >= unit_.functions.size()) {
      return std::string();
    }
    return unit_.functions[static_cast<std::size_t>(expr.integer)].name;
  };

  std::function<bool(const Expr&, TBase&)> parseBase;
  parseBase = [&](const Expr& expr, TBase& out) -> bool {
    if (hasVolatile(expr)) return false;
    if (expr.kind == Expr::Kind::Cast && expr.type == TypeKind::Long && expr.kids.size() == 1) {
      return parseBase(expr.kids[0], out);
    }
    if (expr.kind == Expr::Kind::LitInt) {
      if (expr.integer < 0) return false;
      const uint64_t address = static_cast<uint64_t>(expr.integer);
      if (address >= kTranscodeMmioLimit) return false;
      out = TBase{};
      out.literal = true;
      out.address = address;
      return true;
    }
    if (expr.kind == Expr::Kind::Unary && expr.op == Tok::BitAnd && expr.kids.size() == 1) {
      const Expr& name = expr.kids[0];
      if (name.kind != Expr::Kind::Name) return false;
      if (name.type != TypeKind::Struct && name.type != TypeKind::Union) return false;
      const int slot = static_cast<int>(name.integer);
      if (slot < 0 || isOutRefSlot(slot) || currentFn_ == nullptr || slot >= currentFn_->words) {
        return false;
      }
      const int words = name.type == TypeKind::Struct ? structWords(name.typeName)
                                                      : unionWords(name.typeName);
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
      out = TBase{};
      out.local = true;
      out.slot = slot;
      out.offset = 0;
      out.capacity = bytes;
      return true;
    }
    return false;
  };

  std::function<bool(const Expr&, bool, std::vector<std::pair<const Expr*, bool>>&)> collectTerms;
  collectTerms = [&](const Expr& expr, bool neg,
                     std::vector<std::pair<const Expr*, bool>>& terms) -> bool {
    if (expr.kind == Expr::Kind::Binary && expr.kids.size() == 2 &&
        (expr.op == Tok::Plus || expr.op == Tok::Minus)) {
      if (!collectTerms(expr.kids[0], neg, terms)) return false;
      return collectTerms(expr.kids[1], expr.op == Tok::Minus ? !neg : neg, terms);
    }
    terms.emplace_back(&expr, neg);
    return true;
  };

  auto analyzeAddr = [&](const Expr& expr, AddrRef& out) -> bool {
    if (hasVolatile(expr)) return false;
    std::vector<std::pair<const Expr*, bool>> terms;
    if (!collectTerms(expr, false, terms)) return false;
    AddrRef result;
    for (const auto& [termPtr, neg] : terms) {
      const Expr& term = *termPtr;
      if (term.kind == Expr::Kind::LitInt) {
        if (neg) result.offset -= term.integer;
        else result.offset += term.integer;
        if (result.offset < 0 || result.offset > 0x7fffffffLL) return false;
        continue;
      }
      if (neg) return false;
      if (term.kind == Expr::Kind::Name && term.type == TypeKind::Long && !hasVolatile(term)) {
        if (result.indexSlot >= 0) return false;
        result.indexSlot = static_cast<int>(term.integer);
        result.coeff = 1;
        continue;
      }
      if (term.kind == Expr::Kind::Binary && term.kids.size() == 2 && term.op == Tok::Star) {
        long long value = 0;
        int slot = -1;
        if (isLongSlotName(term.kids[0], slot) && term.kids[1].kind == Expr::Kind::LitInt) {
          value = term.kids[1].integer;
        } else if (isLongSlotName(term.kids[1], slot) && term.kids[0].kind == Expr::Kind::LitInt) {
          value = term.kids[0].integer;
        } else {
          return false;
        }
        if (value <= 0 || value > 64) return false;
        if (result.indexSlot >= 0) return false;
        result.indexSlot = slot;
        result.coeff = static_cast<int>(value);
        continue;
      }
      if (term.kind == Expr::Kind::Binary && term.kids.size() == 2 && term.op == Tok::Percent) {
        int slot = -1;
        if (!isLongSlotName(term.kids[0], slot) || term.kids[1].kind != Expr::Kind::LitInt) {
          return false;
        }
        const long long mod = term.kids[1].integer;
        if (mod <= 0 || mod > 64) return false;
        if (result.indexSlot >= 0) return false;
        result.indexSlot = slot;
        result.coeff = 1;
        result.modulo = static_cast<int>(mod);
        continue;
      }
      if (result.hasBase) return false;
      TBase base;
      if (!parseBase(term, base)) return false;
      result.base = base;
      result.hasBase = true;
    }
    if (!result.hasBase || result.indexSlot < 0 || result.coeff <= 0) return false;
    out = result;
    return true;
  };

  auto slotInBase = [](int slot, const TBase& base) -> bool {
    if (!base.local) return false;
    const int64_t s0 = static_cast<int64_t>(slot) * 8;
    const int64_t s1 = s0 + 8;
    const int64_t b0 = static_cast<int64_t>(base.slot) * 8 + base.offset;
    const int64_t b1 = b0 + base.capacity;
    return s0 < b1 && b0 < s1;
  };

  auto matchInc = [&](const Stmt& item, int slot) -> bool {
    if (item.kind != Stmt::Kind::Expr) return false;
    const Expr& expr = item.expr;
    if (expr.kind == Expr::Kind::Update && expr.op == Tok::PlusPlus && expr.kids.size() == 1) {
      int target = -1;
      return isLongSlotName(expr.kids[0], target) && target == slot && !hasVolatile(expr.kids[0]);
    }
    if (expr.kind != Expr::Kind::Assign || expr.kids.size() != 2 || expr.op != Tok::Assign) return false;
    int target = -1;
    if (!isLongSlotName(expr.kids[0], target) || target != slot || hasVolatile(expr.kids[0])) {
      return false;
    }
    const Expr& rhs = expr.kids[1];
    if (rhs.kind != Expr::Kind::Binary || rhs.op != Tok::Plus || rhs.kids.size() != 2) return false;
    int leftSlot = -1;
    int rightSlot = -1;
    if (isLongSlotName(rhs.kids[0], leftSlot) && leftSlot == slot &&
        isLongSlotName(rhs.kids[1], rightSlot) && rightSlot == slot) {
      return false;
    }
    return (isLongSlotName(rhs.kids[0], leftSlot) && leftSlot == slot && isLit(rhs.kids[1], 1)) ||
           (isLongSlotName(rhs.kids[1], rightSlot) && rightSlot == slot && isLit(rhs.kids[0], 1));
  };

  auto matchAssignAdd = [&](const Expr& expr, int targetSlot, int addSlot, long long addLit) -> bool {
    if (expr.kind != Expr::Kind::Assign || expr.kids.size() != 2) return false;
    int target = -1;
    if (!isLongSlotName(expr.kids[0], target) || target != targetSlot || hasVolatile(expr.kids[0])) {
      return false;
    }
    if (expr.op == Tok::PlusEq) {
      return addSlot < 0 && isLit(expr.kids[1], addLit);
    }
    if (expr.op != Tok::Assign) return false;
    const Expr& rhs = expr.kids[1];
    if (rhs.kind != Expr::Kind::Binary || rhs.op != Tok::Plus || rhs.kids.size() != 2) return false;
    for (int order = 0; order < 2; order += 1) {
      const Expr& left = rhs.kids[static_cast<std::size_t>(order)];
      const Expr& right = rhs.kids[static_cast<std::size_t>(1 - order)];
      int slot = -1;
      if (!isLongSlotName(left, slot) || slot != targetSlot || hasVolatile(left)) continue;
      if (addSlot >= 0) {
        int other = -1;
        if (isLongSlotName(right, other) && other == addSlot && !hasVolatile(right)) return true;
      } else if (right.kind == Expr::Kind::LitInt && right.integer == addLit) {
        return true;
      }
    }
    return false;
  };

  // Loop condition: i < end (signed long).
  int iSlot = -1;
  int endSlot = -1;
  bool endIsLit = false;
  long long endLit = 0;
  if (stmt.expr.kind != Expr::Kind::Binary || stmt.expr.op != Tok::Lt || stmt.expr.kids.size() != 2) {
    return false;
  }
  {
    const Expr& left = stmt.expr.kids[0];
    const Expr& right = stmt.expr.kids[1];
    if (!isLongSlotName(left, iSlot) || iSlot >= currentFn_->words || isOutRefSlot(iSlot) ||
        hasVolatile(left)) {
      return false;
    }
    if (right.kind == Expr::Kind::LitInt) {
      if (right.integer < 0) return false;
      endIsLit = true;
      endLit = right.integer;
    } else if (isLongSlotName(right, endSlot)) {
      if (endSlot == iSlot || endSlot >= currentFn_->words || isOutRefSlot(endSlot) ||
          hasVolatile(right)) {
        return false;
      }
    } else {
      return false;
    }
  }

  std::vector<const Stmt*> body;
  flattenBlock(stmt.body, body);

  struct Spec {
    enum class Kind { None, Decode, Encode, Utf8Count };
    Kind kind = Kind::None;
    TBase src;
    TBase dst;
    int iSlot = -1;
    int oSlot = -1;
    int accSlot = -1;
    int endSlot = -1;
    bool endIsLit = false;
    long long endLit = 0;
  } spec;
  spec.iSlot = iSlot;
  spec.endSlot = endSlot;
  spec.endIsLit = endIsLit;
  spec.endLit = endLit;

  auto declLong = [&](const Stmt& item, int& slot) -> bool {
    if (item.kind != Stmt::Kind::Decl || item.type != TypeKind::Long || item.isStatic) return false;
    slot = item.slot;
    return matchParamSlot(slot, currentFn_);
  };

  // Identify the shared UTF-8 byte-coalesce declaration: `long u =
  // memory::loadOctet(base + i) & 255L;`
  auto matchLoadOctet255 = [&](const Expr& expr, TBase& base, int& indexSlot) -> bool {
    if (expr.kind != Expr::Kind::Binary || expr.op != Tok::BitAnd || expr.kids.size() != 2) {
      return false;
    }
    const Expr* load = nullptr;
    for (int order = 0; order < 2; order += 1) {
      const Expr& side = expr.kids[static_cast<std::size_t>(order)];
      const Expr& other = expr.kids[static_cast<std::size_t>(1 - order)];
      if (memoryCallName(side) == "memory::loadOctet" && side.kids.size() == 1 &&
          other.kind == Expr::Kind::LitInt && other.integer == 255) {
        load = &side;
        break;
      }
    }
    if (load == nullptr) return false;
    AddrRef addr;
    if (!analyzeAddr(load->kids[0], addr)) return false;
    if (!addr.base.local || addr.coeff != 1 || addr.modulo != 0 || addr.offset != 0) return false;
    if (addr.indexSlot != iSlot) return false;
    base = addr.base;
    indexSlot = addr.indexSlot;
    return true;
  };

  // ---- Decode: UTF-8 bytes -> little-endian u32 scalars (transcode dir 0) ----
  if (body.size() == 7 && body[0]->kind == Stmt::Kind::Decl && body[1]->kind == Stmt::Kind::Decl &&
      body[2]->kind == Stmt::Kind::Decl && body[3]->kind == Stmt::Kind::If &&
      body[4]->kind == Stmt::Kind::Expr && body[5]->kind == Stmt::Kind::Expr &&
      body[6]->kind == Stmt::Kind::Expr) {
    int uSlot = -1;
    int cpSlot = -1;
    int stepSlot = -1;
    TBase srcBase;
    if (declLong(*body[0], uSlot) && matchLoadOctet255(body[0]->expr, srcBase, iSlot) &&
        body[0]->slot == uSlot && declLong(*body[1], cpSlot) && declLong(*body[2], stepSlot)) {
      int cpInit = -1;
      if (isLongSlotName(body[1]->expr, cpInit) && cpInit == uSlot && isLit(body[2]->expr, 1) &&
          uSlot != cpSlot && uSlot != stepSlot && cpSlot != stepSlot && cpSlot != iSlot &&
          stepSlot != iSlot && !isOutRefSlot(uSlot) && !isOutRefSlot(cpSlot) &&
          !isOutRefSlot(stepSlot) && !slotInBase(uSlot, srcBase) && !slotInBase(cpSlot, srcBase) &&
          !slotInBase(stepSlot, srcBase)) {
        SigEnv env;
        env.vars[uSlot] = "u";
        env.vars[cpSlot] = "cp";
        env.vars[stepSlot] = "step";
        env.vars[iSlot] = "i";
        env.callToken = [&](const Expr& call, std::string& token) -> bool {
          if (memoryCallName(call) != "memory::loadOctet" || call.kids.size() != 1) return false;
          AddrRef addr;
          if (!analyzeAddr(call.kids[0], addr)) return false;
          if (!sameBase(addr.base, srcBase) || addr.indexSlot != iSlot || addr.coeff != 1 ||
              addr.modulo != 0 || addr.offset < 0 || addr.offset > 3) {
            return false;
          }
          token = "L" + std::to_string(addr.offset);
          return true;
        };
        const std::string cp2 = sBin(Tok::BitOr, sBin(Tok::Shl, sBin(Tok::BitAnd, "u", sLit(31)), sLit(6)),
                                     sBin(Tok::BitAnd, "L1", sLit(63)));
        const std::string cp3 = sBin(
            Tok::BitOr,
            sBin(Tok::BitOr, sBin(Tok::Shl, sBin(Tok::BitAnd, "u", sLit(15)), sLit(12)),
                 sBin(Tok::Shl, sBin(Tok::BitAnd, "L1", sLit(63)), sLit(6))),
            sBin(Tok::BitAnd, "L2", sLit(63)));
        const std::string cp4 = sBin(
            Tok::BitOr,
            sBin(Tok::BitOr,
                 sBin(Tok::BitOr, sBin(Tok::Shl, sBin(Tok::BitAnd, "u", sLit(7)), sLit(18)),
                      sBin(Tok::Shl, sBin(Tok::BitAnd, "L1", sLit(63)), sLit(12))),
                 sBin(Tok::Shl, sBin(Tok::BitAnd, "L2", sLit(63)), sLit(6))),
            sBin(Tok::BitAnd, "L3", sLit(63)));
        auto matchArmBody = [&](const Stmt& ifStmt, const std::string& expectedCp,
                                long long expectedStep) -> bool {
          std::vector<const Stmt*> arm;
          flattenBlock(ifStmt.body, arm);
          if (arm.size() != 2) return false;
          bool cpOk = false;
          bool stepOk = false;
          for (const Stmt* item : arm) {
            if (item->kind != Stmt::Kind::Expr || item->expr.kind != Expr::Kind::Assign ||
                item->expr.kids.size() != 2 || item->expr.op != Tok::Assign) {
              return false;
            }
            int target = -1;
            if (!isLongSlotName(item->expr.kids[0], target)) return false;
            std::string sig;
            if (!exprSig(item->expr.kids[1], env, sig)) return false;
            if (target == cpSlot) {
              if (cpOk || sig != expectedCp) return false;
              cpOk = true;
            } else if (target == stepSlot) {
              if (stepOk || sig != sLit(expectedStep)) return false;
              stepOk = true;
            } else {
              return false;
            }
          }
          return cpOk && stepOk;
        };
        auto condSig = [&](const Expr& cond, std::string& out) {
          return exprSig(cond, env, out);
        };
        const Stmt* cur = body[3];
        std::string cond;
        if (cur->kind != Stmt::Kind::If || !condSig(cur->expr, cond) ||
            cond != sBin(Tok::And, sBin(Tok::Ge, "u", sLit(194)), sBin(Tok::Lt, "u", sLit(224))) ||
            !matchArmBody(*cur, cp2, 2)) {
          // Not decode shape.
        } else {
          std::vector<const Stmt*> tail;
          flattenBlock(cur->other, tail);
          if (tail.size() == 1 && tail[0]->kind == Stmt::Kind::If) {
            const Stmt* cur3 = tail[0];
            std::vector<const Stmt*> tail4;
            if (cur3->kind == Stmt::Kind::If && condSig(cur3->expr, cond) &&
                cond == sBin(Tok::And, sBin(Tok::Ge, "u", sLit(224)),
                             sBin(Tok::Lt, "u", sLit(240))) &&
                matchArmBody(*cur3, cp3, 3)) {
              flattenBlock(cur3->other, tail4);
              if (tail4.size() == 1 && tail4[0]->kind == Stmt::Kind::If) {
                const Stmt* cur4 = tail4[0];
                std::vector<const Stmt*> tailNone;
                flattenBlock(cur4->other, tailNone);
                if (condSig(cur4->expr, cond) &&
                    cond == sBin(Tok::And, sBin(Tok::Ge, "u", sLit(240)),
                                 sBin(Tok::Lt, "u", sLit(245))) &&
                    matchArmBody(*cur4, cp4, 4) && tailNone.empty()) {
                  // Store + index updates.
                  const Expr& storeExpr = body[4]->expr;
                  if (memoryCallName(storeExpr) == "memory::store32" && storeExpr.kids.size() == 2) {
                    std::string valueSig;
                    AddrRef dstAddr;
                    int oSlotProbe = -1;
                    if (exprSig(storeExpr.kids[0], env, valueSig) && valueSig == "cp" &&
                        analyzeAddr(storeExpr.kids[1], dstAddr) && dstAddr.base.local &&
                        dstAddr.coeff == 4 && dstAddr.modulo == 0 && dstAddr.offset == 0) {
                      oSlotProbe = dstAddr.indexSlot;
                      const int oSlot = oSlotProbe;
                      if (oSlot >= 0 && oSlot < currentFn_->words && oSlot != iSlot &&
                          oSlot != uSlot && oSlot != cpSlot && oSlot != stepSlot &&
                          !isOutRefSlot(oSlot) && !slotInBase(iSlot, srcBase) &&
                          !slotInBase(iSlot, dstAddr.base) &&
                          !slotInBase(oSlot, srcBase) && !slotInBase(oSlot, dstAddr.base) &&
                          !(spec.endSlot >= 0 &&
                            (slotInBase(spec.endSlot, srcBase) ||
                             slotInBase(spec.endSlot, dstAddr.base))) &&
                          !baseOverlap(srcBase, dstAddr.base) &&
                          matchAssignAdd(body[5]->expr, iSlot, stepSlot, 0) &&
                          matchAssignAdd(body[6]->expr, oSlot, -1, 1)) {
                        bool literalOk = true;
                        if (endIsLit) {
                          literalOk = endLit >= 0 &&
                                      static_cast<uint64_t>(endLit) <=
                                          static_cast<uint64_t>(srcBase.capacity) &&
                                      static_cast<uint64_t>(endLit) <= kBlockLimit;
                        }
                        if (literalOk) {
                          spec.kind = Spec::Kind::Decode;
                          spec.src = srcBase;
                          spec.dst = dstAddr.base;
                          spec.oSlot = oSlot;
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  // ---- Encode: little-endian u32 scalars -> UTF-8 bytes (transcode dir 1) ----
  if (spec.kind == Spec::Kind::None && body.size() == 3 && body[0]->kind == Stmt::Kind::Decl &&
      body[1]->kind == Stmt::Kind::If && body[2]->kind == Stmt::Kind::Expr) {
    int cpSlot = -1;
    TBase srcBase;
    if (declLong(*body[0], cpSlot) && !isOutRefSlot(cpSlot) && body[0]->expr.kind == Expr::Kind::Call &&
        memoryCallName(body[0]->expr) == "memory::load32" && body[0]->expr.kids.size() == 1) {
      AddrRef srcAddr;
      if (analyzeAddr(body[0]->expr.kids[0], srcAddr) && srcAddr.base.local && srcAddr.coeff == 4 &&
          srcAddr.modulo == 0 && srcAddr.offset == 0 && srcAddr.indexSlot == iSlot &&
          !slotInBase(iSlot, srcAddr.base) && !slotInBase(cpSlot, srcAddr.base)) {
        srcBase = srcAddr.base;
        SigEnv env;
        env.vars[cpSlot] = "cp";
        env.vars[iSlot] = "i";
        env.callToken = [](const Expr&, std::string&) { return false; };
        int oSlot = -1;
        TBase dstBase;
        bool dstKnown = false;
        auto matchStoreCall = [&](const Stmt& item, const std::string& valueSig,
                                  int64_t expectedOffset) -> bool {
          if (item.kind != Stmt::Kind::Expr) return false;
          const Expr& call = item.expr;
          if (memoryCallName(call) != "memory::storeOctet" || call.kids.size() != 2) return false;
          std::string sig;
          if (!exprSig(call.kids[0], env, sig) || sig != valueSig) return false;
          AddrRef addr;
          if (!analyzeAddr(call.kids[1], addr) || !addr.base.local || addr.coeff != 1 ||
              addr.modulo != 0 || addr.offset != expectedOffset) {
            return false;
          }
          if (!dstKnown) {
            oSlot = addr.indexSlot;
            dstBase = addr.base;
            dstKnown = true;
            if (oSlot < 0 || oSlot >= currentFn_->words || oSlot == iSlot || oSlot == cpSlot ||
                isOutRefSlot(oSlot) || slotInBase(oSlot, srcBase) || slotInBase(oSlot, dstBase) ||
                slotInBase(iSlot, dstBase) ||
                (endSlot >= 0 &&
                 (slotInBase(endSlot, srcBase) || slotInBase(endSlot, dstBase))) ||
                baseOverlap(srcBase, dstBase)) {
              return false;
            }
          } else if (addr.indexSlot != oSlot || !sameBase(addr.base, dstBase)) {
            return false;
          }
          return true;
        };
        auto matchEncodeArm = [&](const std::vector<Stmt>& armBody, const std::vector<std::string>& values,
                                  long long length) -> bool {
          std::vector<const Stmt*> arm;
          flattenBlock(armBody, arm);
          if (arm.size() != values.size() + 1) return false;
          for (std::size_t index = 0; index < values.size(); index += 1) {
            if (!matchStoreCall(*arm[index], values[index], static_cast<int64_t>(index))) return false;
          }
          if (!dstKnown) return false;
          return matchAssignAdd(arm.back()->expr, oSlot, -1, length);
        };
        const std::vector<std::string> vals1 = {"cp"};
        const std::vector<std::string> vals2 = {
            sBin(Tok::BitOr, sLit(192), sBin(Tok::Shr, "cp", sLit(6))),
            sBin(Tok::BitOr, sLit(128), sBin(Tok::BitAnd, "cp", sLit(63)))};
        const std::vector<std::string> vals3 = {
            sBin(Tok::BitOr, sLit(224), sBin(Tok::Shr, "cp", sLit(12))),
            sBin(Tok::BitOr, sLit(128),
                 sBin(Tok::BitAnd, sBin(Tok::Shr, "cp", sLit(6)), sLit(63))),
            sBin(Tok::BitOr, sLit(128), sBin(Tok::BitAnd, "cp", sLit(63)))};
        const std::vector<std::string> vals4 = {
            sBin(Tok::BitOr, sLit(240), sBin(Tok::Shr, "cp", sLit(18))),
            sBin(Tok::BitOr, sLit(128),
                 sBin(Tok::BitAnd, sBin(Tok::Shr, "cp", sLit(12)), sLit(63))),
            sBin(Tok::BitOr, sLit(128),
                 sBin(Tok::BitAnd, sBin(Tok::Shr, "cp", sLit(6)), sLit(63))),
            sBin(Tok::BitOr, sLit(128), sBin(Tok::BitAnd, "cp", sLit(63)))};
        auto condMatches = [&](const Expr& cond, const std::string& expected) -> bool {
          std::string sig;
          return exprSig(cond, env, sig) && sig == expected;
        };
        const Stmt* if1 = body[1];
        std::vector<const Stmt*> else1;
        flattenBlock(if1->other, else1);
        bool ok = condMatches(if1->expr, sBin(Tok::Lt, "cp", sLit(128))) &&
                  matchEncodeArm(if1->body, vals1, 1) && else1.size() == 1 &&
                  else1[0]->kind == Stmt::Kind::If;
        if (ok) {
          const Stmt* if2 = else1[0];
          std::vector<const Stmt*> else2;
          flattenBlock(if2->other, else2);
          ok = condMatches(if2->expr, sBin(Tok::Lt, "cp", sLit(2048))) &&
               matchEncodeArm(if2->body, vals2, 2) && else2.size() == 1 &&
               else2[0]->kind == Stmt::Kind::If;
          if (ok) {
            const Stmt* if3 = else2[0];
            std::vector<const Stmt*> else3;
            flattenBlock(if3->other, else3);
            ok = condMatches(if3->expr, sBin(Tok::Lt, "cp", sLit(65536))) &&
                 matchEncodeArm(if3->body, vals3, 3);
            if (ok) {
              bool elseOk = false;
              if (if3->other.size() == 1) {
                const Stmt& last = if3->other[0];
                if (last.kind == Stmt::Kind::Block) {
                  elseOk = matchEncodeArm(last.body, vals4, 4);
                } else {
                  elseOk = matchEncodeArm(if3->other, vals4, 4);
                }
              }
              ok = elseOk;
            }
          }
        }
        if (ok && dstKnown && matchAssignAdd(body[2]->expr, iSlot, -1, 1)) {
          bool literalOk = true;
          if (endIsLit) {
            literalOk = endLit >= 0 &&
                        static_cast<uint64_t>(endLit) <=
                            static_cast<uint64_t>(srcBase.capacity / 4) &&
                        static_cast<uint64_t>(endLit) <= kBlockLimit / 4;
          }
          if (literalOk) {
            spec.kind = Spec::Kind::Encode;
            spec.src = srcBase;
            spec.dst = dstBase;
            spec.oSlot = oSlot;
          }
        }
      }
    }
  }

  // ---- Byte-count / encoding state check: count UTF-8 scalars without
  // consuming partial sequences; lowered to repeat+scan selector 3 with a
  // UTF-8 completeness guard and scalar fallback. ----
  if (spec.kind == Spec::Kind::None && body.size() == 3 && body[0]->kind == Stmt::Kind::Decl &&
      body[1]->kind == Stmt::Kind::If && body[2]->kind == Stmt::Kind::Expr) {
    int bSlot = -1;
    TBase srcBase;
    if (declLong(*body[0], bSlot) && matchLoadOctet255(body[0]->expr, srcBase, iSlot) &&
        body[0]->slot == bSlot && !isOutRefSlot(bSlot) && bSlot != iSlot &&
        body[1]->other.empty() && !slotInBase(iSlot, srcBase)) {
      SigEnv env;
      env.vars[bSlot] = "b";
      env.vars[iSlot] = "i";
      env.callToken = [&](const Expr& call, std::string& token) -> bool {
        if (memoryCallName(call) != "memory::loadOctet" || call.kids.size() != 1) return false;
        AddrRef addr;
        if (!analyzeAddr(call.kids[0], addr)) return false;
        if (!sameBase(addr.base, srcBase) || addr.indexSlot != iSlot || addr.coeff != 1 ||
            addr.modulo != 0 || addr.offset != 0) {
          return false;
        }
        token = "L0";
        return true;
      };
      std::string cond;
      if (exprSig(body[1]->expr, env, cond) &&
          cond == sBin(Tok::Or, sBin(Tok::Lt, "b", sLit(128)),
                       sBin(Tok::Ge, "b", sLit(192)))) {
        std::vector<const Stmt*> ifBody;
        flattenBlock(body[1]->body, ifBody);
        int accSlot = -1;
        bool accOk = false;
        if (ifBody.size() == 1 && ifBody[0]->kind == Stmt::Kind::Expr) {
          const Expr& update = ifBody[0]->expr;
          if (update.kind == Expr::Kind::Update && update.op == Tok::PlusPlus &&
              update.kids.size() == 1) {
            if (isLongSlotName(update.kids[0], accSlot) && !hasVolatile(update.kids[0])) {
              accOk = true;
            }
          } else if (update.kind == Expr::Kind::Assign && update.kids.size() == 2) {
            int target = -1;
            if (isLongSlotName(update.kids[0], target)) {
              accSlot = target;
              accOk = matchAssignAdd(update, accSlot, -1, 1);
            }
          }
        }
        if (accOk && accSlot >= 0 && accSlot != iSlot && accSlot != bSlot &&
            accSlot < currentFn_->words && !isOutRefSlot(accSlot) &&
            !slotInBase(accSlot, srcBase) && matchInc(*body[2], iSlot)) {
          bool literalOk = true;
          if (endIsLit) {
            literalOk = endLit >= 0 &&
                        static_cast<uint64_t>(endLit) <= static_cast<uint64_t>(srcBase.capacity) &&
                        static_cast<uint64_t>(endLit) <= kBlockLimit;
          }
          if (literalOk) {
            spec.kind = Spec::Kind::Utf8Count;
            spec.src = srcBase;
            spec.accSlot = accSlot;
          }
        }
      }
    }
  }

  if (spec.kind == Spec::Kind::None) return false;

  const std::size_t savedBase = nextTemp_;
  const int fallback = newLabel();
  const int done = newLabel();
  const bool isDecode = spec.kind == Spec::Kind::Decode;
  const bool isEncode = spec.kind == Spec::Kind::Encode;
  const bool isCount = spec.kind == Spec::Kind::Utf8Count;

  auto emitLocalAddr = [&](uint8_t reg, const TBase& base) {
    emitMov(reg, 63);
    emitConst(16, frameOffset(base.slot) + static_cast<uint64_t>(base.offset));
    emitRegOp(op::kAdd, reg, reg, 16);
  };
  auto emitLoadEnd = [&](uint8_t reg) {
    if (spec.endIsLit) emitConst(reg, static_cast<uint64_t>(spec.endLit));
    else loadSlot(reg, spec.endSlot);
  };
  auto emitGuardFalse = [&](uint8_t reg) { emitBranchIfZero(reg, fallback); };

  const std::size_t descRecord = isCount ? 0 : reserveTempBlock(3);
  const std::size_t needTemp = reserveTemp();
  const std::size_t inputAddrTemp = reserveTemp();
  const std::size_t inputBytesTemp = reserveTemp();
  const std::size_t outAddrTemp = reserveTemp();
  const std::size_t capTemp = reserveTemp();
  const std::size_t stateBlock = isCount ? reserveTempBlock(12) : 0;

  // Load i/end and establish the loop's normal/fallback dispatch.
  loadSlot(10, spec.iSlot);
  emitLoadEnd(11);
  emitRegOp(op::kLt, 17, 10, 11);
  emitBranchIfZero(17, done);

  // Runtime guards: negative index, buffer bounds, count limit, capacity.
  emitConst(16, 0);
  emitRegOp(op::kLt, 17, 10, 16);
  emitBranchIfNonZero(17, fallback);
  if (isDecode || isCount) {
    emitConst(16, static_cast<uint64_t>(spec.src.capacity));
    emitRegOp(op::kUlt, 17, 16, 11);
    emitBranchIfNonZero(17, fallback);
  } else {
    emitConst(16, static_cast<uint64_t>(spec.src.capacity / 4));
    emitRegOp(op::kUlt, 17, 16, 11);
    emitBranchIfNonZero(17, fallback);
  }
  emitRegOp(op::kSub, 12, 11, 10);
  if (isEncode) {
    emitConst(15, 2);
    emitRegOp(op::kShl, 12, 12, 15);
  }
  emitConst(16, kBlockLimit);
  emitRegOp(op::kUlt, 17, 16, 12);
  emitBranchIfNonZero(17, fallback);

  // Input address.
  emitLocalAddr(20, spec.src);
  if (isDecode || isCount) {
    emitRegOp(op::kAdd, 20, 20, 10);
  } else {
    emitConst(15, 2);
    emitRegOp(op::kShl, 15, 10, 15);
    emitRegOp(op::kAdd, 20, 20, 15);
  }
  storeTemp(inputAddrTemp, 20);
  storeTemp(inputBytesTemp, 12);

  if (isDecode || isEncode) {
    loadSlot(13, spec.oSlot);
    emitConst(16, 0);
    emitRegOp(op::kLt, 17, 13, 16);
    emitBranchIfNonZero(17, fallback);
    emitConst(16, static_cast<uint64_t>(spec.dst.capacity));
    emitRegOp(op::kUlt, 17, 16, 13);
    emitBranchIfNonZero(17, fallback);
    if (isDecode) {
      emitConst(15, 2);
      emitRegOp(op::kShl, 14, 13, 15);
      emitConst(16, static_cast<uint64_t>(spec.dst.capacity));
      emitRegOp(op::kUlt, 17, 16, 14);
      emitBranchIfNonZero(17, fallback);
      emitRegOp(op::kSub, 22, 16, 14);
    } else {
      emitMov(14, 13);
      emitConst(16, static_cast<uint64_t>(spec.dst.capacity));
      emitRegOp(op::kSub, 22, 16, 14);
    }
    emitLocalAddr(21, spec.dst);
    emitRegOp(op::kAdd, 21, 21, 14);
    storeTemp(outAddrTemp, 21);
    storeTemp(capTemp, 22);
    emitMov(1, 20);
    emitMov(2, 12);
    emitMov(3, 22);
    helperCallSymbol(isDecode ? "__zcp3_transcode_guard_utf8" : "__zcp3_transcode_guard_u32");
  } else {
    emitConst(22, kBlockLimit * 4u);
    emitMov(1, 20);
    emitMov(2, 12);
    emitMov(3, 22);
    helperCallSymbol("__zcp3_transcode_guard_utf8");
  }
  emitConst(16, 0);
  emitRegOp(op::kLt, 17, 0, 16);
  emitBranchIfNonZero(17, fallback);
  storeTemp(needTemp, 0);

  if (isCount) {
    loadTemp(20, inputAddrTemp);
    loadTemp(12, inputBytesTemp);
    emitMov(21, 63);
    emitConst(16, tempOffset(stateBlock));
    emitRegOp(op::kAdd, 21, 21, 16);
    emitConst(16, 0);
    emitConst(17, 96);
    emitBlockOp(op::kRepeat, 0, 21, 16, 17);
    Zcp3Instruction scan{};
    scan.opcode = op::kScan;
    scan.D = 0;
    scan.A = 20;
    scan.B = 12;
    scan.C = 21;
    scan.I = 3;
    addInst(scan);
    emitLoad(13, 21, 8, 24);
    loadSlot(15, spec.accSlot);
    emitRegOp(op::kAdd, 13, 15, 13);
    storeSlot(spec.accSlot, 13);
    emitLoadEnd(10);
    storeSlot(spec.iSlot, 10);
    emitJump(done);
  } else {
    loadTemp(20, inputAddrTemp);
    loadTemp(12, inputBytesTemp);
    loadTemp(21, outAddrTemp);
    loadTemp(22, capTemp);
    loadTemp(23, needTemp);
    // Overlap/alias guard: transcode forbids any input/target intersection.
    emitRegOp(op::kAdd, 24, 20, 12);
    emitRegOp(op::kAdd, 25, 21, 23);
    const int noOverlap = newLabel();
    emitRegOp(op::kUlt, 26, 20, 25);
    emitRegOp(op::kUlt, 27, 21, 24);
    const int overlapTest = newLabel();
    emitBranchIfNonZero(26, overlapTest);
    emitJump(noOverlap);
    bindLabel(overlapTest);
    emitBranchIfNonZero(27, fallback);
    bindLabel(noOverlap);
    // Build {target, capacity, direction} record in frame scratch.
    emitMov(26, 63);
    emitConst(16, tempOffset(descRecord));
    emitRegOp(op::kAdd, 26, 26, 16);
    emitStore(26, 21, 8, 0);
    emitStore(26, 22, 8, 8);
    emitConst(16, isDecode ? 0u : 1u);
    emitStore(26, 16, 8, 16);
    Zcp3Instruction transcode{};
    transcode.opcode = op::kTranscode;
    transcode.D = 0;
    transcode.A = 20;
    transcode.B = 12;
    transcode.C = 26;
    addInst(transcode);
    if (isDecode) {
      emitConst(15, 2);
      emitRegOp(op::kShr, 16, 0, 15);
      loadSlot(10, spec.oSlot);
      emitRegOp(op::kAdd, 10, 10, 16);
      storeSlot(spec.oSlot, 10);
    } else {
      loadSlot(10, spec.oSlot);
      emitRegOp(op::kAdd, 10, 10, 0);
      storeSlot(spec.oSlot, 10);
    }
    emitLoadEnd(10);
    storeSlot(spec.iSlot, 10);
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

bool Generator::tryCompileSpreadLoop(const Stmt& stmt) {
  if (blockLowerDisabled_ || currentFn_ == nullptr) return false;
  if (stmt.kind != Stmt::Kind::While) return false;
  if (stmtVolatile(stmt)) return false;

  auto memoryCallName = [&](const Expr& expr) -> std::string {
    if (expr.kind != Expr::Kind::Call || expr.integer < 0 ||
        static_cast<std::size_t>(expr.integer) >= unit_.functions.size()) {
      return std::string();
    }
    return unit_.functions[static_cast<std::size_t>(expr.integer)].name;
  };

  // Reuse a compact address parser for local aggregate buffers plus one slot
  // index term (optionally modulo a literal pattern length).
  struct SBase {
    bool local = false;
    int slot = -1;
    int offset = 0;
    int capacity = 0;
  };
  std::function<bool(const Expr&, SBase&)> parseLocalBase;
  parseLocalBase = [&](const Expr& expr, SBase& out) -> bool {
    if (hasVolatile(expr)) return false;
    if (expr.kind == Expr::Kind::Cast && expr.type == TypeKind::Long && expr.kids.size() == 1) {
      return parseLocalBase(expr.kids[0], out);
    }
    if (expr.kind == Expr::Kind::Unary && expr.op == Tok::BitAnd && expr.kids.size() == 1) {
      const Expr& name = expr.kids[0];
      if (name.kind != Expr::Kind::Name) return false;
      if (name.type != TypeKind::Struct && name.type != TypeKind::Union) return false;
      const int slot = static_cast<int>(name.integer);
      if (slot < 0 || isOutRefSlot(slot) || currentFn_ == nullptr || slot >= currentFn_->words) {
        return false;
      }
      const int words = name.type == TypeKind::Struct ? structWords(name.typeName)
                                                      : unionWords(name.typeName);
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
      out = SBase{};
      out.local = true;
      out.slot = slot;
      out.capacity = bytes;
      return true;
    }
    return false;
  };
  struct SAddr {
    SBase base;
    bool hasBase = false;
    int indexSlot = -1;
    int modulo = 0;
    int64_t offset = 0;
  };
  auto analyze = [&](const Expr& expr, SAddr& out) -> bool {
    std::vector<std::pair<const Expr*, bool>> terms;
    std::function<bool(const Expr&, bool)> collect = [&](const Expr& e, bool neg) -> bool {
      if (e.kind == Expr::Kind::Binary && e.kids.size() == 2 &&
          (e.op == Tok::Plus || e.op == Tok::Minus)) {
        if (!collect(e.kids[0], neg)) return false;
        return collect(e.kids[1], e.op == Tok::Minus ? !neg : neg);
      }
      terms.emplace_back(&e, neg);
      return true;
    };
    if (!collect(expr, false)) return false;
    SAddr result;
    for (const auto& [termPtr, neg] : terms) {
      const Expr& term = *termPtr;
      if (term.kind == Expr::Kind::LitInt) {
        if (neg) result.offset -= term.integer;
        else result.offset += term.integer;
        if (result.offset < 0 || result.offset > 0x7fffffffLL) return false;
        continue;
      }
      if (neg) return false;
      int slot = -1;
      if (isLongSlotName(term, slot)) {
        if (result.indexSlot >= 0) return false;
        result.indexSlot = slot;
        continue;
      }
      if (term.kind == Expr::Kind::Binary && term.kids.size() == 2 && term.op == Tok::Percent) {
        if (!isLongSlotName(term.kids[0], slot) || term.kids[1].kind != Expr::Kind::LitInt) {
          return false;
        }
        const long long mod = term.kids[1].integer;
        if (mod <= 0 || mod > 64) return false;
        if (result.indexSlot >= 0) return false;
        result.indexSlot = slot;
        result.modulo = static_cast<int>(mod);
        continue;
      }
      if (result.hasBase) return false;
      SBase base;
      if (!parseLocalBase(term, base)) return false;
      result.base = base;
      result.hasBase = true;
    }
    if (!result.hasBase || result.indexSlot < 0) return false;
    out = result;
    return true;
  };

  int iSlot = -1;
  int endSlot = -1;
  bool endIsLit = false;
  long long endLit = 0;
  if (stmt.expr.kind != Expr::Kind::Binary || stmt.expr.op != Tok::Lt || stmt.expr.kids.size() != 2) {
    return false;
  }
  {
    const Expr& left = stmt.expr.kids[0];
    const Expr& right = stmt.expr.kids[1];
    if (!isLongSlotName(left, iSlot) || iSlot >= currentFn_->words || isOutRefSlot(iSlot) ||
        hasVolatile(left)) {
      return false;
    }
    if (right.kind == Expr::Kind::LitInt) {
      if (right.integer < 0) return false;
      endIsLit = true;
      endLit = right.integer;
    } else if (isLongSlotName(right, endSlot)) {
      if (endSlot == iSlot || endSlot >= currentFn_->words || isOutRefSlot(endSlot) ||
          hasVolatile(right)) {
        return false;
      }
    } else {
      return false;
    }
  }
  std::vector<const Stmt*> body;
  flattenBlock(stmt.body, body);
  if (body.size() != 2 || body[0]->kind != Stmt::Kind::Expr || body[1]->kind != Stmt::Kind::Expr) {
    return false;
  }
  const Expr& store = body[0]->expr;
  if (memoryCallName(store) != "memory::storeOctet" || store.kids.size() != 2) return false;
  const Expr& load = store.kids[0];
  if (memoryCallName(load) != "memory::loadOctet" || load.kids.size() != 1) return false;
  SAddr patternAddr;
  SAddr dstAddr;
  if (!analyze(load.kids[0], patternAddr) || !analyze(store.kids[1], dstAddr)) return false;
  if (!patternAddr.hasBase || !patternAddr.base.local || !dstAddr.hasBase || !dstAddr.base.local) {
    return false;
  }
  if (patternAddr.indexSlot != iSlot || dstAddr.indexSlot != iSlot) return false;
  if (dstAddr.modulo != 0 || dstAddr.offset != 0) return false;
  const int patternLen = patternAddr.modulo;
  if (patternLen <= 0 || patternAddr.offset != 0) return false;
  if (patternAddr.base.capacity < patternLen) return false;
  if (dstAddr.base.capacity <= 0) return false;
  // Reject any local overlap: scalar loads pattern bytes after earlier stores.
  auto overlapLocal = [](const SBase& left, const SBase& right) -> bool {
    const int64_t l0 = static_cast<int64_t>(left.slot) * 8 + left.offset;
    const int64_t l1 = l0 + left.capacity;
    const int64_t r0 = static_cast<int64_t>(right.slot) * 8 + right.offset;
    const int64_t r1 = r0 + right.capacity;
    return l0 < r1 && r0 < l1;
  };
  if (overlapLocal(patternAddr.base, dstAddr.base)) return false;
  auto slotInBase = [](int slot, const SBase& base) -> bool {
    const int64_t s0 = static_cast<int64_t>(slot) * 8;
    const int64_t s1 = s0 + 8;
    const int64_t b0 = static_cast<int64_t>(base.slot) * 8 + base.offset;
    const int64_t b1 = b0 + base.capacity;
    return s0 < b1 && b0 < s1;
  };
  if (slotInBase(iSlot, patternAddr.base) || slotInBase(iSlot, dstAddr.base)) return false;
  if (endSlot >= 0 && (slotInBase(endSlot, patternAddr.base) || slotInBase(endSlot, dstAddr.base))) {
    return false;
  }
  auto matchIncSpread = [&](const Stmt& item, int slot) -> bool {
    if (item.kind != Stmt::Kind::Expr) return false;
    const Expr& expr = item.expr;
    if (expr.kind == Expr::Kind::Update && expr.op == Tok::PlusPlus && expr.kids.size() == 1) {
      int target = -1;
      return isLongSlotName(expr.kids[0], target) && target == slot && !hasVolatile(expr.kids[0]);
    }
    if (expr.kind != Expr::Kind::Assign || expr.kids.size() != 2 || expr.op != Tok::Assign) return false;
    int target = -1;
    if (!isLongSlotName(expr.kids[0], target) || target != slot || hasVolatile(expr.kids[0])) {
      return false;
    }
    const Expr& rhs = expr.kids[1];
    if (rhs.kind != Expr::Kind::Binary || rhs.op != Tok::Plus || rhs.kids.size() != 2) return false;
    int leftSlot = -1;
    int rightSlot = -1;
    return (isLongSlotName(rhs.kids[0], leftSlot) && leftSlot == slot && isLit(rhs.kids[1], 1)) ||
           (isLongSlotName(rhs.kids[1], rightSlot) && rightSlot == slot && isLit(rhs.kids[0], 1));
  };
  if (!matchIncSpread(*body[1], iSlot)) return false;
  if (endIsLit) {
    if (endLit < 0) return false;
    if (static_cast<uint64_t>(endLit) > static_cast<uint64_t>(dstAddr.base.capacity)) return false;
    if (static_cast<uint64_t>(endLit) > kBlockLimit) return false;
  }

  const std::size_t savedBase = nextTemp_;
  const int fallback = newLabel();
  const int done = newLabel();
  loadSlot(10, iSlot);
  if (endIsLit) emitConst(11, static_cast<uint64_t>(endLit));
  else loadSlot(11, endSlot);
  emitRegOp(op::kLt, 17, 10, 11);
  emitBranchIfZero(17, done);
  emitConst(16, 0);
  emitRegOp(op::kLt, 17, 10, 16);
  emitBranchIfNonZero(17, fallback);
  emitConst(15, static_cast<uint64_t>(patternLen));
  emitRegOp(op::kRem, 16, 10, 15);
  emitBranchIfNonZero(16, fallback);
  emitConst(16, static_cast<uint64_t>(dstAddr.base.capacity));
  emitRegOp(op::kUlt, 17, 16, 11);
  emitBranchIfNonZero(17, fallback);
  emitRegOp(op::kSub, 12, 11, 10);
  emitConst(16, kBlockLimit);
  emitRegOp(op::kUlt, 17, 16, 12);
  emitBranchIfNonZero(17, fallback);
  auto emitLocalAddr = [&](uint8_t reg, const SBase& base) {
    emitMov(reg, 63);
    emitConst(16, frameOffset(base.slot) + static_cast<uint64_t>(base.offset));
    emitRegOp(op::kAdd, reg, reg, 16);
  };
  emitLocalAddr(20, dstAddr.base);
  emitRegOp(op::kAdd, 20, 20, 10);
  emitLocalAddr(21, patternAddr.base);
  Zcp3Instruction spread{};
  spread.opcode = op::kSpread;
  spread.D = 0;
  spread.A = 20;
  spread.B = 21;
  spread.C = 12;
  spread.I = static_cast<uint64_t>(patternLen);
  addInst(spread);
  if (endIsLit) emitConst(10, static_cast<uint64_t>(endLit));
  else loadSlot(10, endSlot);
  storeSlot(iSlot, 10);
  emitJump(done);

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

void Generator::emitHelperTranscodeGuardUtf8() {
  // r1 = input, r2 = bytes, r3 = capacity
  // r0 = required u32 bytes (4 * scalars) when input is complete strict UTF-8
  // and fits capacity; else -1. Read-only, no writes, no traps.
  emitMov(20, 1);
  emitMov(21, 2);
  emitMov(22, 3);
  const int empty = newLabel();
  const int invalid = newLabel();
  const int loop = newLabel();
  const int done = newLabel();
  const int advance = newLabel();
  const int oneByte = newLabel();
  const int lead2 = newLabel();
  const int lead3 = newLabel();
  const int lead4 = newLabel();
  const int lead3E0 = newLabel();
  const int lead3ED = newLabel();
  const int lead3Normal = newLabel();
  const int lead4F0 = newLabel();
  const int lead4F4 = newLabel();
  const int lead4Normal = newLabel();
  const int cont1 = newLabel();
  const int cont2 = newLabel();

  emitConst(9, 0);
  emitRegOp(op::kEq, 27, 21, 9);
  emitBranchIfNonZero(27, empty);
  emitRegOp(op::kAdd, 23, 20, 21);
  emitRegOp(op::kUlt, 27, 23, 20);
  emitBranchIfNonZero(27, invalid);
  emitConst(23, 0);  // p
  emitConst(24, 0);  // scalars
  bindLabel(loop);
  emitRegOp(op::kUlt, 25, 23, 21);
  emitBranchIfZero(25, done);
  emitRegOp(op::kAdd, 26, 20, 23);
  emitLoad(27, 26, 1, 0);  // b (zero-extended)

  emitConst(9, 0x80);
  emitRegOp(op::kUlt, 28, 27, 9);
  emitBranchIfNonZero(28, oneByte);
  emitConst(9, 0xc2);
  emitRegOp(op::kUlt, 28, 27, 9);
  emitBranchIfNonZero(28, invalid);
  emitConst(9, 0xe0);
  emitRegOp(op::kUlt, 28, 27, 9);
  emitBranchIfNonZero(28, lead2);
  emitConst(9, 0xf0);
  emitRegOp(op::kUlt, 28, 27, 9);
  emitBranchIfNonZero(28, lead3);
  emitConst(9, 0xf5);
  emitRegOp(op::kUlt, 28, 27, 9);
  emitBranchIfZero(28, invalid);
  emitJump(lead4);

  // Continuation byte helper blocks use current p in r23, bytes in r21.
  auto emitLoadCont = [&](uint8_t outReg, int offset, int low, int high, int badLabel) {
    emitConst(9, static_cast<uint64_t>(offset));
    emitRegOp(op::kAdd, 14, 23, 9);
    emitRegOp(op::kAdd, 14, 20, 14);
    emitLoad(outReg, 14, 1, 0);
    emitConst(9, static_cast<uint64_t>(low));
    emitRegOp(op::kUlt, 28, outReg, 9);
    emitBranchIfNonZero(28, badLabel);
    emitConst(9, static_cast<uint64_t>(high));
    if (high == 255) {
      // no upper bound needed
    } else {
      emitRegOp(op::kUlt, 28, 9, outReg);
      emitBranchIfNonZero(28, badLabel);
    }
  };
  auto emitNeedBytes = [&](int need, int badLabel) {
    emitConst(9, static_cast<uint64_t>(need));
    emitRegOp(op::kSub, 15, 21, 23);
    emitRegOp(op::kUlt, 28, 15, 9);
    emitBranchIfNonZero(28, badLabel);
  };

  bindLabel(oneByte);
  emitConst(25, 1);
  emitJump(advance);

  bindLabel(lead2);
  emitNeedBytes(2, invalid);
  emitLoadCont(26, 1, 0x80, 0xbf, invalid);
  emitConst(25, 2);
  emitJump(advance);

  bindLabel(lead3);
  emitNeedBytes(3, invalid);
  emitConst(9, 0xe0);
  emitRegOp(op::kEq, 28, 27, 9);
  emitBranchIfNonZero(28, lead3E0);
  emitConst(9, 0xed);
  emitRegOp(op::kEq, 28, 27, 9);
  emitBranchIfNonZero(28, lead3ED);
  emitJump(lead3Normal);
  bindLabel(lead3E0);
  emitLoadCont(26, 1, 0xa0, 0xbf, invalid);
  emitJump(cont2);
  bindLabel(lead3ED);
  emitLoadCont(26, 1, 0x80, 0x9f, invalid);
  emitJump(cont2);
  bindLabel(lead3Normal);
  emitLoadCont(26, 1, 0x80, 0xbf, invalid);
  bindLabel(cont2);
  emitLoadCont(26, 2, 0x80, 0xbf, invalid);
  emitConst(25, 3);
  emitJump(advance);

  bindLabel(lead4);
  emitNeedBytes(4, invalid);
  emitConst(9, 0xf0);
  emitRegOp(op::kEq, 28, 27, 9);
  emitBranchIfNonZero(28, lead4F0);
  emitConst(9, 0xf4);
  emitRegOp(op::kEq, 28, 27, 9);
  emitBranchIfNonZero(28, lead4F4);
  emitJump(lead4Normal);
  bindLabel(lead4F0);
  emitLoadCont(26, 1, 0x90, 0xbf, invalid);
  emitJump(cont1);
  bindLabel(lead4F4);
  emitLoadCont(26, 1, 0x80, 0x8f, invalid);
  emitJump(cont1);
  bindLabel(lead4Normal);
  emitLoadCont(26, 1, 0x80, 0xbf, invalid);
  bindLabel(cont1);
  emitLoadCont(26, 2, 0x80, 0xbf, invalid);
  emitLoadCont(26, 3, 0x80, 0xbf, invalid);
  emitConst(25, 4);

  bindLabel(advance);
  emitRegOp(op::kAdd, 23, 23, 25);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 24, 24, 9);
  emitJump(loop);

  bindLabel(done);
  emitConst(9, 2);
  emitRegOp(op::kShl, 25, 24, 9);
  emitRegOp(op::kUlt, 28, 22, 25);
  emitBranchIfNonZero(28, invalid);
  emitMov(0, 25);
  emitRetReg(62);

  bindLabel(empty);
  emitConst(0, 0);
  emitRetReg(62);
  bindLabel(invalid);
  emitConst(0, static_cast<uint64_t>(-1));
  emitRetReg(62);
}

void Generator::emitHelperTranscodeGuardU32() {
  // r1 = input, r2 = bytes, r3 = capacity
  // r0 = required UTF-8 bytes when input is a whole array of valid Unicode
  // scalars and fits capacity; else -1. Read-only, no writes, no traps.
  emitMov(20, 1);
  emitMov(21, 2);
  emitMov(22, 3);
  const int empty = newLabel();
  const int invalid = newLabel();
  const int loop = newLabel();
  const int done = newLabel();
  const int oneByte = newLabel();
  const int twoByte = newLabel();
  const int threeByte = newLabel();
  const int fourByte = newLabel();
  const int sumDone = newLabel();

  emitConst(9, 3);
  emitRegOp(op::kAnd, 27, 21, 9);
  emitBranchIfNonZero(27, invalid);
  emitConst(9, 0);
  emitRegOp(op::kEq, 27, 21, 9);
  emitBranchIfNonZero(27, empty);
  emitConst(23, 0);  // p
  emitConst(24, 0);  // sum
  bindLabel(loop);
  emitRegOp(op::kUlt, 25, 23, 21);
  emitBranchIfZero(25, done);
  emitRegOp(op::kAdd, 26, 20, 23);
  emitLoad(27, 26, 4, 0);  // cp
  emitConst(9, 0x110000);
  emitRegOp(op::kUlt, 28, 27, 9);
  emitBranchIfZero(28, invalid);
  emitConst(9, 0x80);
  emitRegOp(op::kUlt, 28, 27, 9);
  emitBranchIfNonZero(28, oneByte);
  emitConst(9, 0x800);
  emitRegOp(op::kUlt, 28, 27, 9);
  emitBranchIfNonZero(28, twoByte);
  emitConst(9, 0x10000);
  emitRegOp(op::kUlt, 28, 27, 9);
  emitBranchIfNonZero(28, threeByte);
  emitJump(fourByte);
  bindLabel(oneByte);
  emitConst(25, 1);
  emitJump(sumDone);
  bindLabel(twoByte);
  emitConst(25, 2);
  emitJump(sumDone);
  bindLabel(threeByte);
  emitConst(9, 0xd800);
  emitRegOp(op::kUlt, 28, 27, 9);
  emitBranchIfNonZero(28, sumDone);
  emitConst(9, 0xdfff);
  emitRegOp(op::kUlt, 28, 9, 27);
  emitBranchIfNonZero(28, sumDone);
  emitJump(invalid);
  bindLabel(fourByte);
  emitConst(25, 4);
  bindLabel(sumDone);
  emitRegOp(op::kAdd, 24, 24, 25);
  emitRegOp(op::kUlt, 28, 22, 24);
  emitBranchIfNonZero(28, invalid);
  emitConst(9, 4);
  emitRegOp(op::kAdd, 23, 23, 9);
  emitJump(loop);
  bindLabel(done);
  emitMov(0, 24);
  emitRetReg(62);
  bindLabel(empty);
  emitConst(0, 0);
  emitRetReg(62);
  bindLabel(invalid);
  emitConst(0, static_cast<uint64_t>(-1));
  emitRetReg(62);
}

}  // namespace zcp3
}  // namespace obr
