#include "Zcp3Optimizer.hpp"

#include "Zcp3Generator.hpp"
#include "../type/Type.hpp"

#include <algorithm>
#include <array>
#include <bit>
#include <cstdint>
#include <functional>
#include <limits>
#include <map>
#include <optional>
#include <set>
#include <string>
#include <vector>

namespace obr::zcp3 {
namespace {

/* ------------------------------------------------------------------------- */
/* Reachability analysis                                                     */
/* ------------------------------------------------------------------------- */

const InterfaceDecl* findInterfaceDecl(const Unit& unit, const std::string& name) {
  for (const InterfaceDecl& decl : unit.interfaces) {
    if (decl.name == name) return &decl;
  }
  return nullptr;
}

const ClassDecl* findClassDecl(const Unit& unit, const std::string& name) {
  for (const ClassDecl& decl : unit.classes) {
    if (decl.name == name) return &decl;
  }
  return nullptr;
}

bool classImplementsName(const Unit& unit, const std::string& className, const std::string& interfaceName) {
  const ClassDecl* decl = findClassDecl(unit, className);
  while (decl != nullptr) {
    for (const std::string& item : decl->interfaces) {
      if (item == interfaceName) return true;
    }
    if (decl->base.empty()) return false;
    decl = findClassDecl(unit, decl->base);
  }
  return false;
}

bool classDerivesName(const Unit& unit, const std::string& child, const std::string& parent) {
  if (child.empty() || parent.empty() || child == parent) return false;
  const ClassDecl* decl = findClassDecl(unit, child);
  while (decl != nullptr) {
    if (decl->base == parent) return true;
    if (decl->base.empty()) return false;
    decl = findClassDecl(unit, decl->base);
  }
  return false;
}

int findMethodIndexIn(const Unit& unit, const std::string& className, const Function& method) {
  const std::string wanted = shortFunctionName(method.name);
  const ClassDecl* decl = findClassDecl(unit, className);
  while (decl != nullptr) {
    for (std::size_t index = 0; index < unit.functions.size(); index += 1) {
      const Function& fn = unit.functions[index];
      if (fn.owner != decl->name) continue;
      if (shortFunctionName(fn.name) != wanted) continue;
      if (fn.params.size() != method.params.size() + 1) continue;
      if (fn.ret != method.ret || fn.retName != method.retName || fn.retPointee != method.retPointee ||
          effectivePtrDepth(fn.ret, fn.retPtrDepth) != effectivePtrDepth(method.ret, method.retPtrDepth) ||
          fn.retConstPointee != method.retConstPointee || fn.retVolatilePointee != method.retVolatilePointee) {
        continue;
      }
      bool same = true;
      for (std::size_t param = 0; param < method.params.size(); param += 1) {
        const Param& left = fn.params[param + 1];
        const Param& right = method.params[param];
        if (left.type != right.type || left.typeName != right.typeName ||
            left.pointee != right.pointee || left.mode != right.mode ||
            effectivePtrDepth(left.type, left.ptrDepth) != effectivePtrDepth(right.type, right.ptrDepth) ||
            left.constPointee != right.constPointee || left.volatilePointee != right.volatilePointee) {
          same = false;
          break;
        }
      }
      if (same) return static_cast<int>(index);
    }
    if (decl->base.empty()) return -1;
    decl = findClassDecl(unit, decl->base);
  }
  return -1;
}

int findDtorIndex(const Unit& unit, const std::string& className) {
  std::string cursor = className;
  while (!cursor.empty()) {
    for (std::size_t index = 0; index < unit.functions.size(); index += 1) {
      const Function& fn = unit.functions[index];
      if (fn.destruct && fn.owner == cursor) return static_cast<int>(index);
    }
    const ClassDecl* decl = findClassDecl(unit, cursor);
    cursor = decl == nullptr ? std::string() : decl->base;
  }
  return -1;
}

bool isConstructorFn(const Function& fn) {
  return !fn.owner.empty() && shortFunctionName(fn.name) == fn.owner;
}

class Reachability {
 public:
  Reachability(const Unit& unit, ZbinKind kind) : unit_(unit), kind_(kind), live_(unit.functions.size(), 0) {
    buildLabelIndex();
  }

  std::vector<char> run() {
    /* `-c` objects preserve separate compilation: every eligible
       function stays in the object so archive/link consumers observe the full
       local + export symbol surface.  Instruction optimization still runs. */
    if (kind_ == ZbinKind::Object) {
      std::fill(live_.begin(), live_.end(), 1);
      return std::move(live_);
    }
    for (std::size_t index = 0; index < unit_.functions.size(); index += 1) {
      const Function& fn = unit_.functions[index];
      if (!eligible(index)) continue;
      const bool exported = fn.exported || (fn.separateExport && !fn.isPrivate);
      const bool entry = fn.name == "main";
      if (exported || entry || fn.addressed || fn.isClosure) add(static_cast<int>(index));
    }
    for (std::size_t cursor = 0; cursor < work_.size(); cursor += 1) {
      walkFunction(work_[cursor]);
    }
    return std::move(live_);
  }

 private:
  const Unit& unit_;
  ZbinKind kind_;
  std::vector<char> live_;
  std::vector<int> work_;
  std::map<std::string, std::vector<int>> labelIndex_;

  bool eligible(int index) const {
    if (index < 0 || static_cast<std::size_t>(index) >= unit_.functions.size()) return false;
    const Function& fn = unit_.functions[static_cast<std::size_t>(index)];
    if (fn.imported || fn.intrinsic) return false;
    if (isPlatformSkippedFunction(fn)) return false;
    return true;
  }

  void buildLabelIndex() {
    auto addKey = [&](const std::string& key, int index) {
      if (key.empty()) return;
      std::vector<int>& list = labelIndex_[key];
      if (std::find(list.begin(), list.end(), index) == list.end()) list.push_back(index);
    };
    for (std::size_t index = 0; index < unit_.functions.size(); index += 1) {
      if (!eligible(static_cast<int>(index))) continue;
      const Function& fn = unit_.functions[index];
      addKey(fn.name, static_cast<int>(index));
      std::string linked;
      for (std::size_t at = 0; at < fn.name.size(); at += 1) {
        if (fn.name[at] == ':' && at + 1 < fn.name.size() && fn.name[at + 1] == ':') {
          linked.push_back('_');
          at += 1;
        } else {
          linked.push_back(fn.name[at]);
        }
      }
      addKey(linked, static_cast<int>(index));
    }
  }

  void add(int index) {
    if (!eligible(index)) return;
    if (live_[static_cast<std::size_t>(index)] != 0) return;
    live_[static_cast<std::size_t>(index)] = 1;
    work_.push_back(index);
  }

  void addDispatch(const std::string& ifaceName, int methodIndex) {
    const InterfaceDecl* iface = findInterfaceDecl(unit_, ifaceName);
    if (iface == nullptr || methodIndex < 0 ||
        static_cast<std::size_t>(methodIndex) >= iface->methods.size()) {
      return;
    }
    const Function& method = iface->methods[static_cast<std::size_t>(methodIndex)];
    for (const ClassDecl& decl : unit_.classes) {
      if (decl.id <= 0) continue;
      if (!classImplementsName(unit_, decl.name, ifaceName)) continue;
      const int found = findMethodIndexIn(unit_, decl.name, method);
      if (found >= 0) add(found);
    }
  }

  void addVirtual(const Expr& expr) {
    if (expr.integer < 0) return;
    const int index = static_cast<int>(expr.integer);
    if (!eligible(index)) return;
    add(index);
    Function sig = unit_.functions[static_cast<std::size_t>(index)];
    if (!sig.params.empty()) sig.params.erase(sig.params.begin());
    const std::string receiverClass = expr.kids.empty() ? std::string() : expr.kids[0].typeName;
    for (const ClassDecl& decl : unit_.classes) {
      if (decl.id <= 0) continue;
      if (decl.name != receiverClass && !classDerivesName(unit_, decl.name, receiverClass)) continue;
      const int found = findMethodIndexIn(unit_, decl.name, sig);
      if (found >= 0) add(found);
    }
  }

  void addDtors(const std::string& typeName, bool isInterface) {
    if (typeName.empty()) return;
    for (const ClassDecl& decl : unit_.classes) {
      if (decl.id <= 0) continue;
      const bool match = isInterface ? classImplementsName(unit_, decl.name, typeName)
                                     : (decl.name == typeName || classDerivesName(unit_, decl.name, typeName));
      if (!match) continue;
      const int dtor = findDtorIndex(unit_, decl.name);
      if (dtor >= 0) add(dtor);
    }
  }

  void scanZap(const std::string& text) {
    std::string token;
    auto flush = [&]() {
      if (!token.empty()) {
        const auto found = labelIndex_.find(token);
        if (found != labelIndex_.end()) {
          for (const int index : found->second) add(index);
        }
        token.clear();
      }
    };
    for (const unsigned char byte : text) {
      if ((byte >= '0' && byte <= '9') || (byte >= 'A' && byte <= 'Z') ||
          (byte >= 'a' && byte <= 'z') || byte == '_') {
        token.push_back(static_cast<char>(byte));
      } else {
        flush();
      }
    }
    flush();
  }

  void walkExpr(const Expr& expr) {
    if (expr.kind == Expr::Kind::Call || expr.kind == Expr::Kind::New) {
      if (expr.integer >= 0) add(static_cast<int>(expr.integer));
    } else if (expr.kind == Expr::Kind::FnAddr) {
      if (expr.integer >= 0) add(static_cast<int>(expr.integer));
    } else if (expr.kind == Expr::Kind::VirtualCall) {
      addVirtual(expr);
    } else if (expr.kind == Expr::Kind::Dispatch) {
      addDispatch(expr.text, static_cast<int>(expr.integer));
    } else if (expr.kind == Expr::Kind::Lambda && expr.lambda != nullptr) {
      if (expr.lambda->functionIndex >= 0) add(expr.lambda->functionIndex);
      for (const Expr& capture : expr.lambda->captureExprs) walkExpr(capture);
    }
    for (const Expr& kid : expr.kids) walkExpr(kid);
  }

  void walkStmt(const Stmt& stmt) {
    if (stmt.kind == Stmt::Kind::Zap) scanZap(stmt.name);
    if (stmt.kind == Stmt::Kind::Decl && stmt.recordSlot >= 0) {
      if (!stmt.expr.text.empty()) {
        const int dtor = findDtorIndex(unit_, stmt.expr.text);
        if (dtor >= 0) add(dtor);
      }
      addDtors(stmt.typeName, stmt.type == TypeKind::Interface);
    }
    if (stmt.kind == Stmt::Kind::ForIn) {
      const TypeKind type = stmt.expr.type;
      const bool direct = type == TypeKind::Array || type == TypeKind::List || type == TypeKind::Set ||
                          type == TypeKind::Map || type == TypeKind::String || type == TypeKind::Span ||
                          type == TypeKind::FixedArray;
      if (!direct) {
        const InterfaceDecl* iterable = findInterfaceDecl(unit_, "Iterable");
        if (iterable != nullptr) {
          for (std::size_t method = 0; method < iterable->methods.size(); method += 1) {
            const std::string name = shortFunctionName(iterable->methods[method].name);
            if (name == "hasNext" || name == "next") {
              addDispatch("Iterable", static_cast<int>(method));
            }
          }
        }
      }
    }
    walkExpr(stmt.expr);
    for (const Stmt& inner : stmt.body) walkStmt(inner);
    for (const Stmt& inner : stmt.other) walkStmt(inner);
  }

  void walkFunction(int index) {
    const Function& fn = unit_.functions[static_cast<std::size_t>(index)];
    for (const Stmt& stmt : fn.body) walkStmt(stmt);
    if (fn.fails && isConstructorFn(fn)) {
      std::string base;
      const ClassDecl* decl = findClassDecl(unit_, fn.owner);
      if (decl != nullptr) base = decl->base;
      const int dtor = findDtorIndex(unit_, base);
      if (dtor >= 0) add(dtor);
    }
  }
};

/* ------------------------------------------------------------------------- */
/* Volatile detection                                                        */
/* ------------------------------------------------------------------------- */

bool exprUsesVolatile(const Expr& expr);

bool stmtUsesVolatile(const Stmt& stmt) {
  if (stmt.volatilePointee) return true;
  if (exprUsesVolatile(stmt.expr)) return true;
  for (const Stmt& inner : stmt.body) {
    if (stmtUsesVolatile(inner)) return true;
  }
  for (const Stmt& inner : stmt.other) {
    if (stmtUsesVolatile(inner)) return true;
  }
  return false;
}

bool exprUsesVolatile(const Expr& expr) {
  if (expr.volatilePointee) return true;
  if (expr.kind == Expr::Kind::Lambda && expr.lambda != nullptr) {
    for (const Expr& capture : expr.lambda->captureExprs) {
      if (exprUsesVolatile(capture)) return true;
    }
  }
  for (const Expr& kid : expr.kids) {
    if (exprUsesVolatile(kid)) return true;
  }
  return false;
}

/* ------------------------------------------------------------------------- */
/* Instruction optimizer                                                     */
/* ------------------------------------------------------------------------- */

constexpr uint64_t kAllRegs = ~0ULL;
constexpr uint64_t kExitLive = (1ULL << 0) | (1ULL << 1);

inline uint64_t regBit(uint8_t reg) {
  return reg < 64 ? (1ULL << reg) : 0ULL;
}

uint64_t writesOf(const Zcp3Instruction& inst);

void accessOf(const Zcp3Instruction& inst, uint64_t& reads, uint64_t& writes) {
  reads = 0;
  writes = 0;
  const uint16_t op = inst.opcode;
  if (op == op::kNop) return;
  if (op == op::kConst) {
    writes = regBit(inst.D);
    return;
  }
  if (op == op::kMov) {
    reads = regBit(inst.A);
    writes = regBit(inst.D);
    return;
  }
  if (op >= op::kAdd && op <= op::kUlt) {
    reads = regBit(inst.A) | regBit(inst.B);
    writes = regBit(inst.D);
    return;
  }
  if (op == op::kLoad) {
    reads = regBit(inst.A);
    writes = regBit(inst.D);
    return;
  }
  if (op == op::kStore) {
    reads = regBit(inst.A) | regBit(inst.B);
    return;
  }
  if (op == op::kCas) {
    reads = regBit(inst.A) | regBit(inst.B) | regBit(inst.C);
    writes = regBit(inst.D);
    return;
  }
  if (op == op::kFetchadd) {
    reads = regBit(inst.A) | regBit(inst.B);
    writes = regBit(inst.D);
    return;
  }
  if (op == op::kFence) return;
  if (op == op::kJz || op == op::kJnz) {
    reads = regBit(inst.A);
    return;
  }
  if (op == op::kJump) {
    reads = regBit(inst.A);
    return;
  }
  if (op == op::kCall) {
    /* Generated helpers preserve some registers selectively (for example a
       helper may keep its return link in r28 across a call to __zcp3_alloc),
       so model a call as reading every GPR and clobbering all non-reserved
       GPRs conservatively.  r32 (zero) and r63 (stack pointer) are preserved. */
    reads = kAllRegs;
    writes = kAllRegs & ~(regBit(kZeroReg) | regBit(63));
    return;
  }
  if (op == op::kSvc) {
    reads = regBit(inst.A);
    writes = regBit(inst.D);
    return;
  }
  if (op == op::kYield) return;
  if (op == op::kMove || op == op::kRepeat || op == op::kCompare || op == op::kLocate ||
      op == op::kScanv || op == op::kTranscode || op == op::kSubmit || op == op::kComplete ||
      op == op::kWaitany || op == op::kSpread || op == op::kSpan || op == op::kScan ||
      op == op::kVector || op == op::kSum16) {
    reads = regBit(inst.A) | regBit(inst.B) | regBit(inst.C);
    writes = regBit(inst.D);
    return;
  }
  if (op == op::kMovev || op == op::kPlatform) {
    reads = regBit(inst.A) | regBit(inst.B);
    writes = regBit(inst.D);
    return;
  }
  if (op == op::kTrapset) {
    reads = regBit(inst.A) | regBit(inst.B);
    return;
  }
  if (op == op::kHalt) {
    reads = kExitLive;
    return;
  }
  if (op == op::kTrapret) {
    reads = kExitLive | regBit(inst.A);
    return;
  }
  if (op == op::kFadd || op == op::kFsub || op == op::kFmul || op == op::kFdiv || op == op::kFlt) {
    reads = regBit(inst.A) | regBit(inst.B);
    writes = regBit(inst.D);
    return;
  }
  if (op == op::kItof || op == op::kFtoi) {
    reads = regBit(inst.A);
    writes = regBit(inst.D);
    return;
  }
  if (op == op::kF32Op) {
    reads = regBit(inst.A) | regBit(inst.B);
    writes = regBit(inst.D);
    return;
  }
  if (op == op::kF128Op) {
    const uint8_t a1 = inst.A < 63 ? static_cast<uint8_t>(inst.A + 1) : inst.A;
    const uint8_t b1 = inst.B < 63 ? static_cast<uint8_t>(inst.B + 1) : inst.B;
    const uint8_t d1 = inst.D < 63 ? static_cast<uint8_t>(inst.D + 1) : inst.D;
    reads = regBit(inst.A) | regBit(a1) | regBit(inst.B) | regBit(b1);
    writes = regBit(inst.D) | regBit(d1);
    return;
  }
  reads = kAllRegs;
  writes = kAllRegs;
}

uint64_t writesOf(const Zcp3Instruction& inst) {
  uint64_t reads = 0;
  uint64_t writes = 0;
  accessOf(inst, reads, writes);
  return writes;
}

bool constAsSigned(uint64_t bits, int64_t& out);

bool addFrameOffset(int64_t base, uint64_t deltaBits, bool subtract, int64_t& out) {
  int64_t delta = 0;
  if (!constAsSigned(deltaBits, delta)) return false;
  __int128 value = static_cast<__int128>(base);
  value += subtract ? -static_cast<__int128>(delta) : static_cast<__int128>(delta);
  if (value < std::numeric_limits<int64_t>::min() || value > std::numeric_limits<int64_t>::max()) {
    return false;
  }
  out = static_cast<int64_t>(value);
  return true;
}

bool constAsSigned(uint64_t bits, int64_t& out) {
  if (bits <= static_cast<uint64_t>(std::numeric_limits<int64_t>::max())) {
    out = static_cast<int64_t>(bits);
    return true;
  }
  const uint64_t magnitude = (~bits) + 1u;
  if (magnitude == 0x8000000000000000ULL) {
    out = std::numeric_limits<int64_t>::min();
    return true;
  }
  out = -static_cast<int64_t>(magnitude);
  return true;
}

bool foldBinary(uint16_t op, uint64_t a, uint64_t b, uint64_t& out) {
  switch (op) {
    case op::kAdd: out = a + b; return true;
    case op::kSub: out = a - b; return true;
    case op::kMul: out = a * b; return true;
    case op::kUdiv:
      if (b == 0) return false;
      out = a / b;
      return true;
    case op::kSdiv: {
      if (b == 0) return false;
      const int64_t sa = std::bit_cast<int64_t>(a);
      const int64_t sb = std::bit_cast<int64_t>(b);
      if (sa == std::numeric_limits<int64_t>::min() && sb == -1) {
        out = 0x8000000000000000ULL;
        return true;
      }
      const __int128 result = static_cast<__int128>(sa) / static_cast<__int128>(sb);
      out = static_cast<uint64_t>(result);
      return true;
    }
    case op::kRem:
      if (b == 0) return false;
      out = a % b;
      return true;
    case op::kAnd: out = a & b; return true;
    case op::kOr: out = a | b; return true;
    case op::kXor: out = a ^ b; return true;
    case op::kShl: out = a << (b & 63u); return true;
    case op::kShr: out = a >> (b & 63u); return true;
    case op::kSar: {
      const uint64_t shift = b & 63u;
      if (shift == 0) {
        out = a;
        return true;
      }
      uint64_t value = a >> shift;
      if ((a & 0x8000000000000000ULL) != 0) value |= (~0ULL) << (64u - shift);
      out = value;
      return true;
    }
    case op::kEq: out = a == b ? 1u : 0u; return true;
    case op::kLt: out = std::bit_cast<int64_t>(a) < std::bit_cast<int64_t>(b) ? 1u : 0u; return true;
    case op::kUlt: out = a < b ? 1u : 0u; return true;
    default: return false;
  }
}

struct Value {
  enum class Kind : uint8_t { Unknown, Const, FrameAddr };
  Kind kind = Kind::Unknown;
  uint64_t constant = 0;
  int64_t offset = 0;
  uint32_t id = 0;
  bool boolean = false;
};

bool sameValue(const Value& left, const Value& right) {
  if (left.kind != right.kind) return false;
  if (left.kind == Value::Kind::Const) return left.constant == right.constant;
  if (left.kind == Value::Kind::FrameAddr) return left.offset == right.offset;
  return left.id == right.id && left.id != 0;
}

bool isConst(const Value& value) { return value.kind == Value::Kind::Const; }
bool isFrameAddr(const Value& value) { return value.kind == Value::Kind::FrameAddr; }

struct SlotValue {
  Value value;
};

struct LivenessResult {
  std::vector<uint64_t> liveIn;
  std::vector<uint64_t> liveOut;
};

class Peephole {
 public:
  Peephole(std::vector<Zcp3Instruction>& code, std::vector<DebugSite>& sites,
           std::vector<BranchFixup>& branches, std::vector<LabelInfo>& labels,
           std::vector<PendingReloc>& relocs, std::vector<ZbinSymbolSpec>& symbols,
           const std::vector<std::pair<std::size_t, std::size_t>>& noMemoryRanges)
      : code_(code),
        sites_(sites),
        branches_(branches),
        labels_(labels),
        relocs_(relocs),
        symbols_(symbols),
        noMemoryRanges_(noMemoryRanges) {}

  bool run() {
    if (!validate()) return false;
    for (int round = 0; round < 24; round += 1) {
      bool roundChanged = false;
      if (eliminateUnreachable()) roundChanged = true;
      recomputeNextAlive();
      if (eliminateBranchesToNext()) roundChanged = true;
      if (foldSymbolCalls()) roundChanged = true;
      if (forwardPass()) roundChanged = true;
      recomputeNextAlive();
      if (reduceIdempotentShifts()) roundChanged = true;
      recomputeNextAlive();
      if (coalesceMoves()) roundChanged = true;
      recomputeNextAlive();
      if (deadCodePass()) roundChanged = true;
      if (!roundChanged) break;
      changed_ = true; dirty_ = true;
    }
    if (!changed_) return false;
    compact();
    return true;
  }

 private:
  std::vector<Zcp3Instruction>& code_;
  std::vector<DebugSite>& sites_;
  std::vector<BranchFixup>& branches_;
  std::vector<LabelInfo>& labels_;
  std::vector<PendingReloc>& relocs_;
  std::vector<ZbinSymbolSpec>& symbols_;
  const std::vector<std::pair<std::size_t, std::size_t>>& noMemoryRanges_;
  std::size_t n_ = 0;
  bool changed_ = false;
  std::vector<char> alive_;
  std::vector<char> hasReloc_;
  std::vector<std::size_t> nextAlive_;
  std::map<std::size_t, int> branchOf_;
  std::vector<char> entryNode_;
  std::vector<char> functionEntry_;
  bool zeroRegSafe_ = false;
  bool dirty_ = false;
  uint32_t nextId_ = 1;
  std::array<Value, 64> regs_{};
  std::map<int64_t, SlotValue> memory_;

  Value freshUnknown() {
    Value value;
    value.kind = Value::Kind::Unknown;
    value.id = nextId_++;
    if (nextId_ == 0) nextId_ = 1;
    return value;
  }

  Value constValue(uint64_t constant) const {
    Value value;
    value.kind = Value::Kind::Const;
    value.constant = constant;
    value.boolean = constant <= 1;
    return value;
  }

  Value frameValue(int64_t offset) const {
    Value value;
    value.kind = Value::Kind::FrameAddr;
    value.offset = offset;
    return value;
  }

  bool inNoMemoryRange(std::size_t index) const {
    for (const auto& range : noMemoryRanges_) {
      if (index >= range.first && index < range.second) return true;
    }
    return false;
  }

  bool validate() {
    n_ = code_.size();
    if (n_ == 0 || sites_.size() != n_) return false;
    for (std::size_t index = 0; index < labels_.size(); index += 1) {
      const LabelInfo& label = labels_[index];
      if (label.bound && label.instruction > n_) return false;
    }
    for (std::size_t index = 0; index < branches_.size(); index += 1) {
      const BranchFixup& fixup = branches_[index];
      if (fixup.instruction >= n_) return false;
      if (fixup.label < 0 || static_cast<std::size_t>(fixup.label) >= labels_.size()) return false;
      if (!labels_[static_cast<std::size_t>(fixup.label)].bound) return false;
      if (branchOf_.count(fixup.instruction) != 0) return false;
      branchOf_[fixup.instruction] = static_cast<int>(index);
      const Zcp3Instruction& branch = code_[fixup.instruction];
      if (branch.opcode != op::kJz && branch.opcode != op::kJnz) return false;
    }
    for (std::size_t index = 0; index < n_; index += 1) {
      const Zcp3Instruction& inst = code_[index];
      const bool tracked = branchOf_.count(index) != 0;
      if (!tracked && (inst.opcode == op::kJz || inst.opcode == op::kJnz ||
                       inst.opcode == op::kJump || inst.opcode == op::kCall) &&
          inst.I != 0) {
        return false;
      }
    }
    for (const PendingReloc& reloc : relocs_) {
      if (reloc.section != ZbinSectionType::Code) continue;
      if ((reloc.offset % 16u) != 8u) return false;
      const std::size_t instruction = static_cast<std::size_t>(reloc.offset / 16u);
      if (instruction >= n_) return false;
    }
    for (const ZbinSymbolSpec& symbol : symbols_) {
      if (symbol.section != ZbinSectionType::Code) continue;
      if (symbol.binding == ZbinSymbolBinding::Import) continue;
      if ((symbol.offset % 16u) != 0 || (symbol.size % 16u) != 0) return false;
      if (symbol.offset / 16u > n_ || (symbol.offset + symbol.size) / 16u > n_) return false;
    }
    hasReloc_.assign(n_, 0);
    for (const PendingReloc& reloc : relocs_) {
      if (reloc.section == ZbinSectionType::Code) {
        hasReloc_[static_cast<std::size_t>(reloc.offset / 16u)] = 1;
      }
    }
    alive_.assign(n_, 1);
    zeroRegSafe_ = true;
    for (std::size_t index = 0; index < n_; index += 1) {
      const Zcp3Instruction& inst = code_[index];
      if ((writesOf(inst) & regBit(kZeroReg)) == 0) continue;
      const bool canonical = inst.opcode == op::kConst && inst.D == kZeroReg &&
                             inst.I == 0 && !hasReloc_[index];
      if (!canonical) zeroRegSafe_ = false;
    }
    entryNode_.assign(n_, 0);
    return true;
  }

  void recomputeNextAlive() {
    nextAlive_.assign(n_ + 1, n_);
    for (std::size_t cursor = n_; cursor > 0; cursor -= 1) {
      const std::size_t index = cursor - 1;
      nextAlive_[index] = alive_[index] ? index : nextAlive_[index + 1];
    }
  }

  void rebuildEntryNodes() {
    entryNode_.assign(n_, 0);
    if (n_ == 0) return;
    auto mark = [&](std::size_t oldIndex) {
      if (oldIndex > n_) return;
      const std::size_t target = nextAlive_[oldIndex];
      if (target < n_) entryNode_[target] = 1;
    };
    mark(0);
    functionEntry_.assign(n_, 0);
    for (const ZbinSymbolSpec& symbol : symbols_) {
      if (symbol.section != ZbinSectionType::Code) continue;
      if (symbol.binding == ZbinSymbolBinding::Import) continue;
      const std::size_t oldIndex = static_cast<std::size_t>(symbol.offset / 16u);
      mark(oldIndex);
      if (oldIndex <= n_) {
        const std::size_t target = nextAlive_[oldIndex];
        if (target < n_) functionEntry_[target] = 1;
      }
    }
    for (const LabelInfo& label : labels_) {
      if (label.bound) mark(label.instruction);
    }
    for (std::size_t index = 0; index < n_; index += 1) {
      if (!alive_[index]) continue;
      const uint16_t op = code_[index].opcode;
      if (op == op::kJz || op == op::kJnz || op == op::kJump || op == op::kCall ||
          op == op::kHalt || op == op::kTrapret || op == op::kYield) {
        if (index + 1 <= n_) {
          const std::size_t target = nextAlive_[index + 1];
          if (target < n_) entryNode_[target] = 1;
        }
      }
    }
  }

  bool eliminateUnreachable() {
    recomputeNextAlive();
    rebuildEntryNodes();
    std::vector<char> reachable(n_, 0);
    std::vector<std::size_t> queue;
    auto root = [&](std::size_t position) {
      if (position >= n_ || !alive_[position] || reachable[position]) return;
      reachable[position] = 1;
      queue.push_back(position);
    };
    root(nextAlive_[0]);
    for (const ZbinSymbolSpec& symbol : symbols_) {
      if (symbol.section != ZbinSectionType::Code) continue;
      if (symbol.binding == ZbinSymbolBinding::Import) continue;
      const std::size_t start = static_cast<std::size_t>(symbol.offset / 16u);
      if (start <= n_) root(nextAlive_[start]);
    }
    while (!queue.empty()) {
      const std::size_t index = queue.back();
      queue.pop_back();
      const Zcp3Instruction& inst = code_[index];
      const uint16_t op = inst.opcode;
      const std::size_t fallthrough = nextAlive_[index + 1];
      auto addSucc = [&](std::size_t target) {
        if (target < n_ && alive_[target] && !reachable[target]) {
          reachable[target] = 1;
          queue.push_back(target);
        }
      };
      if (op == op::kJz || op == op::kJnz) {
        auto fixup = branchOf_.find(index);
        if (fixup != branchOf_.end()) {
          const int labelId = branches_[static_cast<std::size_t>(fixup->second)].label;
          const std::size_t labelPos = labels_[static_cast<std::size_t>(labelId)].instruction;
          if (labelPos <= n_) addSucc(nextAlive_[labelPos]);
        }
        addSucc(fallthrough);
        continue;
      }
      if (op == op::kJump || op == op::kHalt || op == op::kTrapret) {
        continue;
      }
      if (op == op::kCall) {
        if (fallthrough < n_) addSucc(fallthrough);
        continue;
      }
      if (fallthrough < n_) addSucc(fallthrough);
    }
    bool removed = false;
    for (std::size_t index = 0; index < n_; index += 1) {
      if (alive_[index] && !reachable[index]) {
        alive_[index] = 0;
        removed = true;
      }
    }
    if (removed) recomputeNextAlive();
    return removed;
  }

  bool eliminateBranchesToNext() {
    recomputeNextAlive();
    bool removed = false;
    for (std::size_t index = 0; index < n_; index += 1) {
      if (!alive_[index] || index == 0) continue;
      const Zcp3Instruction& inst = code_[index];
      if (inst.opcode != op::kJz && inst.opcode != op::kJnz) continue;
      const std::size_t fallthrough = nextAlive_[index + 1];
      auto fixup = branchOf_.find(index);
      if (fixup == branchOf_.end()) {
        /* Untracked raw relative branches with nonzero I were rejected earlier;
           an untracked I==0 branch always continues to the next instruction. */
        alive_[index] = 0;
        removed = true;
        continue;
      }
      const int labelId = branches_[static_cast<std::size_t>(fixup->second)].label;
      const std::size_t labelPos = labels_[static_cast<std::size_t>(labelId)].instruction;
      if (labelPos <= n_) {
        const std::size_t target = nextAlive_[labelPos];
        if (target == fallthrough) {
          alive_[index] = 0;
          removed = true;
        }
      }
    }
    return removed;
  }

  bool foldSymbolCalls() {
    if (!zeroRegSafe_) return false;
    recomputeNextAlive();
    rebuildEntryNodes();
    const LivenessResult live = liveness();
    bool changed = false;
    for (std::size_t index = 0; index < n_; index += 1) {
      if (!alive_[index] || index == 0) continue;
      const Zcp3Instruction& producer = code_[index];
      if (producer.opcode != op::kConst || !hasReloc_[index] || producer.I != 0) continue;
      const std::size_t callIndex = nextAlive_[index + 1];
      if (callIndex >= n_ || !alive_[callIndex]) continue;
      if (entryNode_[callIndex]) continue;
      const Zcp3Instruction& call = code_[callIndex];
      if (call.opcode != op::kCall || hasReloc_[callIndex]) continue;
      if (call.A != producer.D) continue;
      if (call.D == producer.D) continue;
      if (producer.D == 63 || producer.D == kZeroReg) continue;
      if ((live.liveOut[callIndex] & regBit(producer.D)) != 0) continue;
      std::vector<std::size_t> attached;
      for (std::size_t relocIndex = 0; relocIndex < relocs_.size(); relocIndex += 1) {
        const PendingReloc& reloc = relocs_[relocIndex];
        if (reloc.section != ZbinSectionType::Code) continue;
        if (reloc.offset / 16u == index && (reloc.offset % 16u) == 8u) {
          attached.push_back(relocIndex);
        }
      }
      if (attached.size() != 1) continue;
      PendingReloc& reloc = relocs_[attached[0]];
      reloc.offset = static_cast<uint64_t>(callIndex) * 16u + 8u;
      hasReloc_[callIndex] = 1;
      hasReloc_[index] = 0;
      Zcp3Instruction folded = call;
      folded.A = kZeroReg;
      folded.I = 0;
      code_[callIndex] = folded;
      alive_[index] = 0;
      changed = true;
    }
    if (changed) { changed_ = true; dirty_ = true; }
    return changed;
  }

  void resetBlockState() {
    regs_.fill(Value{});
    for (uint8_t reg = 0; reg < 64; reg += 1) {
      if (reg == 63) {
        regs_[reg] = frameValue(0);
      } else if (reg == kZeroReg && zeroRegSafe_) {
        regs_[reg] = constValue(0);
      } else {
        regs_[reg] = freshUnknown();
      }
    }
    memory_.clear();
  }

  void writeStackPointer() {
    for (uint8_t reg = 0; reg < 63; reg += 1) {
      if (regs_[reg].kind == Value::Kind::FrameAddr) regs_[reg] = freshUnknown();
    }
    memory_.clear();
    regs_[63] = frameValue(0);
  }

  void clearMemory() { memory_.clear(); }

  std::optional<int64_t> frameAddressOf(const Zcp3Instruction& inst) const {
    const Value& base = regs_[inst.A];
    if (base.kind != Value::Kind::FrameAddr) return std::nullopt;
    int64_t offset = 0;
    if (!addFrameOffset(base.offset, inst.I, false, offset)) return std::nullopt;
    return offset;
  }

  static bool overlaps(int64_t left, int64_t leftWidth, int64_t right, int64_t rightWidth) {
    const __int128 leftEnd = static_cast<__int128>(left) + leftWidth;
    const __int128 rightEnd = static_cast<__int128>(right) + rightWidth;
    return static_cast<__int128>(left) < rightEnd && static_cast<__int128>(right) < leftEnd;
  }

  void invalidateMemory(int64_t offset, int64_t width) {
    for (auto it = memory_.begin(); it != memory_.end();) {
      if (overlaps(it->first, 8, offset, width)) {
        it = memory_.erase(it);
      } else {
        ++it;
      }
    }
  }

  int findRegisterWithValue(const Value& value, int exclude) const {
    for (int reg = 0; reg < 64; reg += 1) {
      if (reg == exclude) continue;
      if (sameValue(regs_[static_cast<std::size_t>(reg)], value)) return reg;
    }
    return -1;
  }

  void rewriteToConst(std::size_t index, uint8_t dst, uint64_t value) {
    Zcp3Instruction next{};
    next.opcode = op::kConst;
    next.D = dst;
    next.I = value;
    code_[index] = next;
    changed_ = true; dirty_ = true;
  }

  void rewriteToMov(std::size_t index, uint8_t dst, uint8_t src) {
    Zcp3Instruction next{};
    next.opcode = op::kMov;
    next.D = dst;
    next.A = src;
    code_[index] = next;
    changed_ = true; dirty_ = true;
  }

  void processConst(std::size_t index, const Zcp3Instruction& inst) {
    if (inst.D == kZeroReg) {
      regs_[inst.D] = (!hasReloc_[index] && zeroRegSafe_) ? constValue(inst.I) : freshUnknown();
      return;
    }
    if (inst.D == 63 || hasReloc_[index]) {
      if (inst.D == 63) writeStackPointer();
      else regs_[inst.D] = freshUnknown();
      return;
    }
    const Value value = constValue(inst.I);
    if (sameValue(regs_[inst.D], value)) {
      alive_[index] = 0;
      changed_ = true; dirty_ = true;
      return;
    }
    regs_[inst.D] = value;
  }

  void processMov(std::size_t index, const Zcp3Instruction& inst) {
    if (inst.D == 63) {
      writeStackPointer();
      return;
    }
    if (inst.D == kZeroReg) {
      regs_[inst.D] = freshUnknown();
      return;
    }
    if (hasReloc_[index]) {
      regs_[inst.D] = freshUnknown();
      return;
    }
    const Value source = regs_[inst.A];
    if (inst.D == inst.A || sameValue(regs_[inst.D], source)) {
      alive_[index] = 0;
      changed_ = true; dirty_ = true;
      return;
    }
    regs_[inst.D] = source;
  }

  std::optional<Value> binaryResult(uint16_t opcode, const Zcp3Instruction& inst, int& movSource) const {
    movSource = -1;
    const Value left = regs_[inst.A];
    const Value right = regs_[inst.B];
    const bool leftConst = isConst(left);
    const bool rightConst = isConst(right);
    if (leftConst && rightConst) {
      uint64_t folded = 0;
      if (foldBinary(opcode, left.constant, right.constant, folded)) return constValue(folded);
      return std::nullopt;
    }
    if (sameValue(left, right)) {
      switch (opcode) {
        case op::kSub:
        case op::kXor:
        case op::kLt:
        case op::kUlt:
          return constValue(0);
        case op::kEq:
          return constValue(1);
        case op::kAnd:
        case op::kOr:
          movSource = inst.A;
          return left;
        default:
          break;
      }
    }
    auto copyLeft = [&]() -> Value {
      movSource = inst.A;
      return left;
    };
    auto copyRight = [&]() -> Value {
      movSource = inst.B;
      return right;
    };
    switch (opcode) {
      case op::kAdd:
        if (rightConst && right.constant == 0) return copyLeft();
        if (leftConst && left.constant == 0) return copyRight();
        if (isFrameAddr(left) && rightConst) {
          int64_t offset = 0;
          if (addFrameOffset(left.offset, right.constant, false, offset)) return frameValue(offset);
        }
        if (isFrameAddr(right) && leftConst) {
          int64_t offset = 0;
          if (addFrameOffset(right.offset, left.constant, false, offset)) return frameValue(offset);
        }
        return std::nullopt;
      case op::kSub:
        if (rightConst && right.constant == 0) return copyLeft();
        if (isFrameAddr(left) && rightConst) {
          int64_t offset = 0;
          if (addFrameOffset(left.offset, right.constant, true, offset)) return frameValue(offset);
        }
        return std::nullopt;
      case op::kMul:
        if ((rightConst && right.constant == 0) || (leftConst && left.constant == 0)) {
          return constValue(0);
        }
        if (rightConst && right.constant == 1) return copyLeft();
        if (leftConst && left.constant == 1) return copyRight();
        return std::nullopt;
      case op::kAnd:
        if ((rightConst && right.constant == 0) || (leftConst && left.constant == 0)) {
          return constValue(0);
        }
        if (rightConst && right.constant == ~0ULL) return copyLeft();
        if (leftConst && left.constant == ~0ULL) return copyRight();
        return std::nullopt;
      case op::kOr:
        if (rightConst && right.constant == 0) return copyLeft();
        if (leftConst && left.constant == 0) return copyRight();
        return std::nullopt;
      case op::kXor:
        if (rightConst && right.constant == 0) return copyLeft();
        if (leftConst && left.constant == 0) return copyRight();
        return std::nullopt;
      case op::kShl:
      case op::kShr:
      case op::kSar:
        if (rightConst && (right.constant & 63u) == 0) return copyLeft();
        if (leftConst && left.constant == 0) return constValue(0);
        if (left.boolean && rightConst && (right.constant & 63u) != 0 &&
            (opcode == op::kShr || opcode == op::kSar)) {
          return constValue(0);
        }
        return std::nullopt;
      case op::kUdiv:
      case op::kSdiv:
        if (rightConst && right.constant == 1) return copyLeft();
        return std::nullopt;
      case op::kRem:
        if (rightConst && right.constant == 0) return std::nullopt;
        if (rightConst && right.constant == 1) return constValue(0);
        return std::nullopt;
      default:
        break;
    }
    if (opcode == op::kEq || opcode == op::kLt || opcode == op::kUlt) {
      if (rightConst && right.constant == 0 && left.boolean) {
        if (opcode == op::kUlt) return constValue(0);
        if (opcode == op::kLt) return constValue(0);
      }
      if (leftConst && left.constant == 0 && right.boolean) {
        if (opcode == op::kUlt || opcode == op::kLt) return copyRight();
      }
      return std::nullopt;
    }
    return std::nullopt;
  }

  void processBinary(std::size_t index, const Zcp3Instruction& inst) {
    if (inst.D == 63) {
      writeStackPointer();
      return;
    }
    if (inst.D == kZeroReg) {
      regs_[inst.D] = freshUnknown();
      return;
    }
    int movSource = -1;
    const std::optional<Value> result = binaryResult(inst.opcode, inst, movSource);
    if (!result.has_value()) {
      /* Division/remainder can trap; keep the instruction and do not invent a value. */
      Value value = freshUnknown();
      if (inst.opcode == op::kEq || inst.opcode == op::kLt || inst.opcode == op::kUlt) {
        value.boolean = true;
      } else if ((inst.opcode == op::kAnd || inst.opcode == op::kOr || inst.opcode == op::kXor) &&
                 regs_[inst.A].boolean && regs_[inst.B].boolean) {
        value.boolean = true;
      }
      regs_[inst.D] = value;
      return;
    }
    const Value value = *result;
    if (sameValue(regs_[inst.D], value)) {
      alive_[index] = 0;
      changed_ = true; dirty_ = true;
      return;
    }
    if (movSource >= 0) {
      if (movSource == inst.D) {
        alive_[index] = 0;
        changed_ = true; dirty_ = true;
        return;
      }
      rewriteToMov(index, inst.D, static_cast<uint8_t>(movSource));
      regs_[inst.D] = value;
      return;
    }
    if (value.kind == Value::Kind::Const) {
      rewriteToConst(index, inst.D, value.constant);
      regs_[inst.D] = value;
      return;
    }
    /* Frame-address arithmetic still needs its instruction; only the abstract
       value is known for later memory forwarding. */
    regs_[inst.D] = value;
  }

  void processLoad(std::size_t index, const Zcp3Instruction& inst) {
    if (inst.D == 63) {
      writeStackPointer();
      return;
    }
    if (inst.D == kZeroReg) {
      regs_[inst.D] = freshUnknown();
      return;
    }
    if (inNoMemoryRange(index) || hasReloc_[index]) {
      memory_.clear();
      regs_[inst.D] = freshUnknown();
      return;
    }
    const std::optional<int64_t> address = frameAddressOf(inst);
    if (!address.has_value()) {
      regs_[inst.D] = freshUnknown();
      return;
    }
    const int64_t offset = *address;
    if (inst.A != 63) {
      Zcp3Instruction replaced = inst;
      replaced.A = 63;
      replaced.I = std::bit_cast<uint64_t>(offset);
      code_[index] = replaced;
      changed_ = true; dirty_ = true;
    }
    if (inst.W != 8) {
      regs_[inst.D] = freshUnknown();
      return;
    }
    auto found = memory_.find(offset);
    if (found == memory_.end()) {
      regs_[inst.D] = freshUnknown();
      memory_[offset] = SlotValue{regs_[inst.D]};
      return;
    }
    const Value value = found->second.value;
    if (sameValue(regs_[inst.D], value)) {
      alive_[index] = 0;
      changed_ = true; dirty_ = true;
      return;
    }
    if (value.kind == Value::Kind::Const) {
      rewriteToConst(index, inst.D, value.constant);
      regs_[inst.D] = value;
      return;
    }
    const int source = findRegisterWithValue(value, inst.D);
    if (source >= 0) {
      rewriteToMov(index, inst.D, static_cast<uint8_t>(source));
      regs_[inst.D] = value;
      return;
    }
    /* The value is known abstractly (for example a pointer, or a value loaded
       earlier into a register that has since been overwritten), but no single
       live register currently holds it; keep the load and propagate the fact. */
    regs_[inst.D] = value;
  }

  void processStore(std::size_t index, const Zcp3Instruction& inst) {
    // In particular, service descriptors have many zero fields. Forward the
    // canonical zero register so deadCodePass can drop literal producers.
    if (zeroRegSafe_ && inst.B != kZeroReg && isConst(regs_[inst.B]) &&
        regs_[inst.B].constant == 0 && !hasReloc_[index]) {
      code_[index].B = kZeroReg;
      changed_ = true;
      dirty_ = true;
    }
    if (inNoMemoryRange(index) || hasReloc_[index]) {
      memory_.clear();
      return;
    }
    const std::optional<int64_t> address = frameAddressOf(inst);
    if (!address.has_value()) {
      memory_.clear();
      return;
    }
    const int64_t offset = *address;
    if (inst.A != 63) {
      code_[index].A = 63;
      code_[index].I = std::bit_cast<uint64_t>(offset);
      changed_ = true; dirty_ = true;
    }
    const int64_t width = inst.W == 0 ? 1 : static_cast<int64_t>(inst.W);
    if (inst.W == 8) {
      invalidateMemory(offset, 8);
      memory_[offset] = SlotValue{regs_[inst.B]};
      return;
    }
    invalidateMemory(offset, width);
  }

  void handleCall() {
    memory_.clear();
    for (uint8_t reg = 0; reg < 63; reg += 1) regs_[reg] = freshUnknown();
    regs_[63] = frameValue(0);
    if (nextId_ == 0) nextId_ = 1;
  }

  void processBlockOp(std::size_t index, const Zcp3Instruction& inst) {
    (void)index;
    const uint16_t op = inst.opcode;
    bool writesMemory = false;
    switch (op) {
      case op::kMove:
      case op::kRepeat:
      case op::kMovev:
      case op::kScanv:
      case op::kTranscode:
      case op::kSubmit:
      case op::kComplete:
      case op::kWaitany:
      case op::kSpread:
      case op::kScan:
      case op::kVector:
        writesMemory = true;
        break;
      default:
        break;
    }
    if (writesMemory) memory_.clear();
    if (op == op::kTrapset) return;
    if (inst.D == 63) {
      writeStackPointer();
    } else {
      regs_[inst.D] = freshUnknown();
    }
  }

  void processFloat(std::size_t index, const Zcp3Instruction& inst) {
    (void)index;
    if (inst.opcode == op::kF128Op) {
      const uint8_t high = inst.D < 63 ? static_cast<uint8_t>(inst.D + 1) : inst.D;
      if (inst.D == 63) {
        writeStackPointer();
        return;
      }
      if (high == 63) {
        /* Pair 62 writes both r62 and r63: invalidate the low half before
           the stack-pointer reset clears frame-derived values and memory. */
        regs_[inst.D] = freshUnknown();
        writeStackPointer();
        return;
      }
      regs_[inst.D] = freshUnknown();
      regs_[high] = freshUnknown();
      return;
    }
    if (inst.D == 63) {
      writeStackPointer();
      return;
    }
    regs_[inst.D] = freshUnknown();
  }

  bool forwardPass() {
    recomputeNextAlive();
    rebuildEntryNodes();
    dirty_ = false;
    bool changed = false;
    for (std::size_t index = 0; index < n_; index += 1) {
      if (!alive_[index]) continue;
      if (entryNode_[index]) resetBlockState();
      if (index == 0) continue;
      Zcp3Instruction inst = code_[index];
      const uint16_t op = inst.opcode;
      const bool reloc = hasReloc_[index] != 0;
      if (op == op::kConst) {
        processConst(index, inst);
      } else if (op == op::kMov) {
        processMov(index, inst);
      } else if (op >= op::kAdd && op <= op::kUlt) {
        processBinary(index, inst);
      } else if (op == op::kLoad) {
        processLoad(index, inst);
      } else if (op == op::kStore) {
        processStore(index, inst);
      } else if (op == op::kCas || op == op::kFetchadd || op == op::kSvc || op == op::kPlatform) {
        memory_.clear();
        if (inst.D == 63) writeStackPointer();
        else regs_[inst.D] = freshUnknown();
      } else if (op == op::kFence) {
        // no register or memory value effect
      } else if (op == op::kJz || op == op::kJnz) {
        auto fixup = branchOf_.find(index);
        if (fixup != branchOf_.end() && regs_[inst.A].kind == Value::Kind::Const) {
          const bool isZero = regs_[inst.A].constant == 0;
          const bool taken = (op == op::kJz) ? isZero : !isZero;
          if (taken) {
            if (inst.opcode != op::kJz || inst.A != kZeroReg) {
              Zcp3Instruction next = inst;
              next.opcode = op::kJz;
              next.A = kZeroReg;
              next.D = 0;
              next.B = 0;
              next.C = 0;
              next.W = 0;
              next.I = 0;
              code_[index] = next;
              changed = true;
            }
          } else {
            alive_[index] = 0;
            changed = true;
          }
        } else if (fixup == branchOf_.end() && inst.I == 0) {
          alive_[index] = 0;
          changed = true;
        }
      } else if (op == op::kJump || op == op::kHalt || op == op::kTrapret) {
        // terminator; state resets at the next basic block
      } else if (op == op::kCall) {
        handleCall();
      } else if (op == op::kYield) {
        memory_.clear();
      } else if (op == op::kNop) {
        // handled by dead-code elimination
      } else if (op == op::kFadd || op == op::kFsub || op == op::kFmul || op == op::kFdiv ||
                 op == op::kFlt || op == op::kItof || op == op::kFtoi || op == op::kF32Op ||
                 op == op::kF128Op) {
        processFloat(index, inst);
      } else if (op >= op::kMove && op <= op::kSum16) {
        processBlockOp(index, inst);
      } else {
        resetBlockState();
      }
      (void)reloc;
    }
    if (changed) {
      changed_ = true;
      dirty_ = true;
    }
    return changed || dirty_;
  }

  bool reduceIdempotentShifts() {
    recomputeNextAlive();
    rebuildEntryNodes();
    bool changed = false;
    for (std::size_t i = 0; i < n_; i += 1) {
      if (!alive_[i]) continue;
      const std::size_t j1 = nextAlive_[i + 1];
      if (j1 >= n_) continue;
      const std::size_t j2 = nextAlive_[j1 + 1];
      if (j2 >= n_) continue;
      const std::size_t j3 = nextAlive_[j2 + 1];
      if (j3 >= n_) continue;
      const Zcp3Instruction& a = code_[i];
      const Zcp3Instruction& b = code_[j1];
      const Zcp3Instruction& c = code_[j2];
      const Zcp3Instruction& d = code_[j3];
      if (a.opcode != op::kShl || b.opcode != op::kSar ||
          c.opcode != op::kShl || d.opcode != op::kSar) {
        continue;
      }
      const uint8_t dst = a.D;
      if (dst == 63) continue;
      if (b.D != dst || b.A != dst || c.D != dst || c.A != dst || d.D != dst || d.A != dst) {
        continue;
      }
      if (a.B != b.B || a.B != c.B || a.B != d.B || a.B == dst) continue;
      if (hasReloc_[i] || hasReloc_[j1] || hasReloc_[j2] || hasReloc_[j3]) continue;
      if (entryNode_[j1] || entryNode_[j2] || entryNode_[j3]) continue;
      alive_[j2] = 0;
      alive_[j3] = 0;
      changed = true;
      i = j3;
    }
    if (changed) { changed_ = true; dirty_ = true; }
    return changed;
  }

  std::vector<std::vector<std::size_t>> successorsOf(std::size_t index) const {
    std::vector<std::vector<std::size_t>> result;
    result.resize(n_);
    for (std::size_t i = 0; i < n_; i += 1) {
      if (!alive_[i]) continue;
      const Zcp3Instruction& inst = code_[i];
      const uint16_t op = inst.opcode;
      const std::size_t fallthrough = nextAlive_[i + 1];
      auto addEdge = [&](std::size_t target) {
        result[i].push_back(target >= n_ ? n_ : target);
      };
      auto addFallthrough = [&]() {
        if (fallthrough < n_ && !functionEntry_[fallthrough]) addEdge(fallthrough);
      };
      if (op == op::kJz || op == op::kJnz) {
        auto fixup = branchOf_.find(i);
        if (fixup != branchOf_.end()) {
          const int labelId = branches_[static_cast<std::size_t>(fixup->second)].label;
          const std::size_t labelPos = labels_[static_cast<std::size_t>(labelId)].instruction;
          if (labelPos <= n_) addEdge(nextAlive_[labelPos]);
        }
        addFallthrough();
        continue;
      }
      if (op == op::kJump || op == op::kHalt || op == op::kTrapret) continue;
      if (op == op::kCall) {
        addFallthrough();
        continue;
      }
      if (op == op::kYield) {
        addFallthrough();
        continue;
      }
      addFallthrough();
    }
    return result;
  }

  LivenessResult liveness() const {
    const std::vector<std::vector<std::size_t>> succ = successorsOf(0);
    LivenessResult result;
    result.liveIn.assign(n_, 0);
    result.liveOut.assign(n_, 0);
    bool changed = true;
    int guard = 0;
    while (changed && guard < 100000) {
      changed = false;
      guard += 1;
      for (std::size_t cursor = n_; cursor > 0; cursor -= 1) {
        const std::size_t index = cursor - 1;
        if (!alive_[index]) continue;
        const Zcp3Instruction& inst = code_[index];
        uint64_t reads = 0;
        uint64_t writes = 0;
        accessOf(inst, reads, writes);
        uint64_t out = 0;
        bool exit = false;
        for (const std::size_t target : succ[index]) {
          if (target >= n_) {
            exit = true;
          } else {
            out |= result.liveIn[target];
          }
        }
        if (succ[index].empty() || exit) out |= kExitLive;
        const uint64_t in = (out & ~writes) | reads;
        if (result.liveIn[index] != in || result.liveOut[index] != out) {
          result.liveIn[index] = in;
          result.liveOut[index] = out;
          changed = true;
        }
      }
    }
    return result;
  }

  static bool isCoalescibleProducer(const Zcp3Instruction& inst, const std::vector<char>& hasReloc,
                                    std::size_t index) {
    if (hasReloc[index]) return false;
    const uint16_t op = inst.opcode;
    if (op == op::kConst || op == op::kMov || op == op::kLoad) return true;
    if (op >= op::kAdd && op <= op::kUlt) return true;
    return false;
  }

  bool coalesceMoves() {
    recomputeNextAlive();
    rebuildEntryNodes();
    const LivenessResult live = liveness();
    bool changed = false;
    for (std::size_t i = 0; i < n_;) {
      if (!alive_[i] || i == 0) {
        i += 1;
        continue;
      }
      const std::size_t j = nextAlive_[i + 1];
      if (j >= n_) {
        i += 1;
        continue;
      }
      const Zcp3Instruction& producer = code_[i];
      const Zcp3Instruction& move = code_[j];
      if (!isCoalescibleProducer(producer, hasReloc_, i) ||
          producer.D == 63 || producer.D == kZeroReg) {
        i += 1;
        continue;
      }
      if (move.opcode != op::kMov || hasReloc_[j]) {
        i += 1;
        continue;
      }
      const uint8_t dead = move.A;
      const uint8_t target = move.D;
      if (producer.D != dead || dead == target || target == 63 || target == kZeroReg) {
        i += 1;
        continue;
      }
      if (entryNode_[j]) {
        i += 1;
        continue;
      }
      if ((live.liveOut[j] & regBit(dead)) != 0) {
        i += 1;
        continue;
      }
      code_[i].D = target;
      alive_[j] = 0;
      changed = true;
      i = j + 1;
    }
    if (changed) { changed_ = true; dirty_ = true; }
    return changed;
  }

  static bool isPureDeletable(const Zcp3Instruction& inst) {
    const uint16_t op = inst.opcode;
    if (op == op::kNop) return true;
    if (op == op::kConst || op == op::kMov) return true;
    if (op >= op::kAdd && op <= op::kUlt) {
      if (op == op::kUdiv || op == op::kSdiv || op == op::kRem) return false;
      return true;
    }
    return false;
  }

  bool deadCodePass() {
    recomputeNextAlive();
    rebuildEntryNodes();
    const LivenessResult live = liveness();
    bool changed = false;
    for (std::size_t index = 0; index < n_; index += 1) {
      if (!alive_[index] || index == 0) continue;
      if (hasReloc_[index]) continue;
      const Zcp3Instruction& inst = code_[index];
      if (inst.opcode == op::kNop) continue;
      if (!isPureDeletable(inst)) continue;
      const uint64_t writes = writesOf(inst);
      if (writes == 0) continue;
      if ((writes & regBit(kZeroReg)) != 0) continue;
      if ((writes & regBit(63)) != 0) continue;
      if ((writes & live.liveOut[index]) == 0) {
        alive_[index] = 0;
        changed = true;
      }
    }
    if (changed) { changed_ = true; dirty_ = true; }
    return changed;
  }

  void compact() {
    std::vector<std::size_t> newPos(n_ + 1, 0);
    for (std::size_t index = 0; index < n_; index += 1) {
      newPos[index + 1] = newPos[index] + (alive_[index] ? 1u : 0u);
    }
    const std::size_t newSize = newPos[n_];
    std::vector<Zcp3Instruction> newCode;
    std::vector<DebugSite> newSites;
    newCode.reserve(newSize);
    newSites.reserve(newSize);
    for (std::size_t index = 0; index < n_; index += 1) {
      if (!alive_[index]) continue;
      newCode.push_back(code_[index]);
      newSites.push_back(sites_[index]);
    }
    std::vector<BranchFixup> newBranches;
    newBranches.reserve(branches_.size());
    for (const BranchFixup& fixup : branches_) {
      if (fixup.instruction >= n_ || !alive_[fixup.instruction]) continue;
      BranchFixup next = fixup;
      next.instruction = newPos[fixup.instruction];
      newBranches.push_back(next);
    }
    std::vector<LabelInfo> newLabels = labels_;
    for (LabelInfo& label : newLabels) {
      if (!label.bound) continue;
      if (label.instruction > n_) label.instruction = n_;
      label.instruction = newPos[label.instruction];
    }
    std::vector<PendingReloc> newRelocs;
    newRelocs.reserve(relocs_.size());
    for (const PendingReloc& reloc : relocs_) {
      if (reloc.section != ZbinSectionType::Code) {
        newRelocs.push_back(reloc);
        continue;
      }
      const std::size_t instruction = static_cast<std::size_t>(reloc.offset / 16u);
      if (instruction >= n_ || !alive_[instruction]) continue;
      PendingReloc next = reloc;
      next.offset = static_cast<uint64_t>(newPos[instruction]) * 16u + (reloc.offset % 16u);
      newRelocs.push_back(next);
    }
    std::vector<ZbinSymbolSpec> newSymbols = symbols_;
    for (ZbinSymbolSpec& symbol : newSymbols) {
      if (symbol.section != ZbinSectionType::Code) continue;
      if (symbol.binding == ZbinSymbolBinding::Import) continue;
      const std::size_t start = static_cast<std::size_t>(symbol.offset / 16u);
      const std::size_t end = static_cast<std::size_t>((symbol.offset + symbol.size) / 16u);
      const std::size_t newStart = newPos[std::min(start, n_)];
      const std::size_t newEnd = newPos[std::min(end, n_)];
      symbol.offset = static_cast<uint64_t>(newStart) * 16u;
      symbol.size = static_cast<uint64_t>(newEnd - newStart) * 16u;
    }
    code_.swap(newCode);
    sites_.swap(newSites);
    branches_.swap(newBranches);
    labels_.swap(newLabels);
    relocs_.swap(newRelocs);
    symbols_.swap(newSymbols);
  }
};

}  // namespace

bool functionMayUseVolatile(const Function& function) {
  if (function.retVolatilePointee) return true;
  for (const Param& param : function.params) {
    if (param.volatilePointee) return true;
  }
  for (const Stmt& stmt : function.body) {
    if (stmtUsesVolatile(stmt)) return true;
  }
  return false;
}

std::vector<char> computeReachableFunctions(const Unit& unit, ZbinKind kind) {
  Reachability reach(unit, kind);
  return reach.run();
}

bool optimizeZcp3Code(std::vector<Zcp3Instruction>& code, std::vector<DebugSite>& sites,
                      std::vector<BranchFixup>& branches, std::vector<LabelInfo>& labels,
                      std::vector<PendingReloc>& relocs, std::vector<ZbinSymbolSpec>& symbols,
                      const std::vector<std::pair<std::size_t, std::size_t>>& noMemoryOptRanges) {
  Peephole optimizer(code, sites, branches, labels, relocs, symbols, noMemoryOptRanges);
  return optimizer.run();
}

}  // namespace obr::zcp3
