#include "Zcp3Generator.hpp"

#include "../support/Lowering.hpp"
#include "../Diagnostic.hpp"
#include "../Utf8.hpp"
#include "../image/Zcp3.hpp"

#include <algorithm>
#include <cstdint>
#include <map>
#include <string>
#include <vector>

namespace obr {
namespace zcp3 {
namespace {

std::string debugPath(const std::string& path) {
  if (path.empty()) return "";
  std::string text = path;
  std::replace(text.begin(), text.end(), '\\', '/');
  for (const char* root : {"ZerOS-PRO/", "Compiler/", "Driver/", "Toolchain/", "Documents/"}) {
    const std::string marker = std::string("/") + root;
    const std::size_t at = text.find(marker);
    if (at != std::string::npos) return text.substr(at + 1);
    if (text.rfind(root, 0) == 0) return text;
  }
  const std::size_t slash = text.find_last_of('/');
  const bool drive = text.size() >= 2 && text[1] == ':';
  const bool absolute = drive || (!text.empty() && text.front() == '/');
  if (absolute) return slash == std::string::npos ? text : text.substr(slash + 1);
  while (text.rfind("./", 0) == 0) text = text.substr(2);
  if (text.rfind("..", 0) == 0) return slash == std::string::npos ? text : text.substr(slash + 1);
  return text;
}

bool hasInitializer(const Stmt& stmt) {
  const Expr& expr = stmt.expr;
  return !(expr.kind == Expr::Kind::LitInt && expr.type == TypeKind::None && expr.kids.empty() &&
           expr.integer == 0 && expr.text.empty());
}

const char* stmtKindName(Stmt::Kind kind) {
  switch (kind) {
    case Stmt::Kind::Block: return "block";
    case Stmt::Kind::Decl: return "declaration";
    case Stmt::Kind::TupleDecl: return "tuple declaration";
    case Stmt::Kind::Const: return "const";
    case Stmt::Kind::If: return "if";
    case Stmt::Kind::Switch: return "switch";
    case Stmt::Kind::Case: return "case";
    case Stmt::Kind::Default: return "default";
    case Stmt::Kind::Fallthrough: return "fallthrough";
    case Stmt::Kind::While: return "while";
    case Stmt::Kind::For: return "for";
    case Stmt::Kind::ForIn: return "for-in";
    case Stmt::Kind::Break: return "break";
    case Stmt::Kind::Continue: return "continue";
    case Stmt::Kind::Return: return "return";
    case Stmt::Kind::Goto: return "goto";
    case Stmt::Kind::Label: return "label";
    case Stmt::Kind::Expr: return "expression statement";
    case Stmt::Kind::Zap: return "__zap__";
    case Stmt::Kind::Nop: return "nop";
    case Stmt::Kind::Try: return "try";
    case Stmt::Kind::Throw: return "throw";
    case Stmt::Kind::Defer: return "defer";
    case Stmt::Kind::Assert: return "assert";
    case Stmt::Kind::Panic: return "panic";
  }
  return "statement";
}

}  // namespace

std::string Generator::symbolNameFor(const Function& function) const {
  const std::string base = linkSymbol(function.name);
  std::vector<std::size_t> sameBase;
  for (std::size_t index = 0; index < unit_.functions.size(); index += 1) {
    const Function& item = unit_.functions[index];
    if (item.intrinsic) continue;
    if (linkSymbol(item.name) == base) sameBase.push_back(index);
  }
  if (sameBase.size() <= 1) return base;
  const std::string params = paramSymbol(function);
  const std::string overload = base + "__" + params;
  int sameSignature = 0;
  for (const std::size_t index : sameBase) {
    const Function& item = unit_.functions[index];
    if (paramSymbol(item) == params) sameSignature += 1;
  }
  if (sameSignature <= 1) return overload;
  const bool linked = function.imported || function.exported || function.name == "main" ||
                      function.separateExport;
  if (linked) return overload;
  std::string module = function.module;
  for (char& ch : module) {
    const unsigned char byte = static_cast<unsigned char>(ch);
    if (!(byte >= '0' && byte <= '9') && !(byte >= 'A' && byte <= 'Z') &&
        !(byte >= 'a' && byte <= 'z') && byte != '_') {
      ch = '_';
    }
  }
  if (module.empty()) module = "local";
  const std::size_t self = static_cast<std::size_t>(&function - unit_.functions.data());
  return overload + "__" + module + "_" + std::to_string(self);
}

std::size_t Generator::functionSymbol(int index) const {
  const auto found = functionSymbols_.find(index);
  if (found == functionSymbols_.end()) fail("ZCP3 backend: function has no symbol");
  return found->second;
}

std::size_t Generator::ensureImportSymbol(const Function& target) {
  const std::string name = symbolNameFor(target);
  const std::string module =
      (kind_ == ZbinKind::Shared || target.dynamicImport) ? target.module : std::string();
  if (kind_ == ZbinKind::Shared && module.empty()) {
    fail("ZCP3 backend: imported function '" + target.name + "' has no module name");
  }
  const std::string key = name + "\n" + module;
  const auto found = importSymbols_.find(key);
  if (found != importSymbols_.end()) return found->second;
  const std::size_t index = addSymbol(name, ZbinSymbolBinding::Import, ZbinSectionType::Code, 0, 0,
                                      module);
  importSymbols_.emplace(key, index);
  return index;
}

void Generator::buildSymbols() {
  std::map<std::string, int> seen;
  for (std::size_t index = 0; index < unit_.functions.size(); index += 1) {
    const Function& fn = unit_.functions[index];
    if (fn.imported || fn.intrinsic || isPlatformSkippedFunction(fn)) continue;
    const std::string name = symbolNameFor(fn);
    if (name.empty()) fail("ZCP3 backend: empty symbol name for " + fn.name);
    const auto inserted = seen.emplace(name, static_cast<int>(index));
    if (!inserted.second) {
      fail(fn.origin + ":" + std::to_string(fn.line) + ": " + fn.name +
           ": ZCP3 backend: duplicate symbol name " + name);
    }
    if (!functionLive(static_cast<int>(index))) continue;
    bool exported = false;
    if (kind_ == ZbinKind::Object) {
      exported = fn.exported || fn.name == "main" || (fn.separateExport && !fn.isPrivate);
    } else if (kind_ == ZbinKind::Executable || kind_ == ZbinKind::Driver) {
      exported = fn.exported || fn.name == "main";
    } else if (kind_ == ZbinKind::Shared) {
      exported = fn.exported || (fn.separateExport && !fn.isPrivate);
    }
    functionSymbols_[static_cast<int>(index)] = symbols_.size();
    addSymbol(name, exported ? ZbinSymbolBinding::Export : ZbinSymbolBinding::Local,
              ZbinSectionType::Code, 0, 16);
  }
}

void Generator::collectGotoLabels(const std::vector<Stmt>& body) {
  for (const Stmt& stmt : body) {
    if (stmt.kind == Stmt::Kind::Label && !stmt.name.empty()) {
      if (!gotoLabels_.count(stmt.name)) gotoLabels_.emplace(stmt.name, newLabel());
    }
    collectGotoLabels(stmt.body);
    collectGotoLabels(stmt.other);
  }
}

void Generator::collectDeferSlots(const std::vector<Stmt>& body, std::vector<int>& out) const {
  for (const Stmt& stmt : body) {
    if (stmt.kind == Stmt::Kind::Defer && stmt.slot >= 0) out.push_back(stmt.slot);
    collectDeferSlots(stmt.body, out);
    collectDeferSlots(stmt.other, out);
  }
}

void Generator::emitFunction(Function& function, std::size_t symbolIndex) {
  currentFn_ = &function;
  emittingFunctionIndex_ = static_cast<int>(&function - unit_.functions.data());
  currentFunction_ = function.name;
  currentFile_ = debugPath(function.origin);
  site_ = DebugSite{};
  site_.file = currentFile_;
  site_.function = function.name;
  site_.line = function.line > 0 ? function.line : 1;
  if (!supportedType(function.ret, function.retName)) {
    failAt("return type is not supported by the ZCP3 subset");
  }
  if (aggregateType(function.ret) && function.retSlot < 0) {
    failAt("aggregate return requires a hidden return destination slot");
  }
  for (const Param& param : function.params) {
    if (!supportedType(param.type, param.typeName)) {
      failAt("parameter '" + param.name + "' has an unsupported type");
    }
  }
  nextTemp_ = 0;
  maxTemp_ = 0;
  frameWords_ = function.words > 0 ? static_cast<std::size_t>(function.words) : 1u;
  failValueTemp_ = reserveTemp();
  frameConsts_.clear();
  loops_.clear();
  scopes_.clear();
  fallthroughLabels_.clear();
  gotoLabels_.clear();
  failTargets_.clear();
  currentFails_ = function.fails;
  currentAddressed_ = function.addressed && !function.fails;
  slotModes_.clear();
  for (const Param& param : function.params) {
    if (param.slot >= 0) slotModes_[param.slot] = param.mode;
  }
  collectGotoLabels(function.body);
  currentCtorBase_.clear();
  if (isConstructor(function)) {
    const ClassDecl* decl = classDecl(function.owner);
    if (decl != nullptr) currentCtorBase_ = decl->base;
  }
  std::vector<int> deferSlots;
  collectDeferSlots(function.body, deferSlots);

  const std::size_t start = code_.size();
  emitConst(kZeroReg, 0);
  const std::size_t frameConst = emitConst(30, 0);
  frameConsts_.push_back(frameConst);
  emitRegOp(op::kSub, 63, 63, 30);
  if (function.name == "main" && !freestanding_) {
    mainReturnLabel_ = newLabel();
    // main never returns through r62. Its aligned frame prefix belongs to TLS;
    // locals and temporaries start at +16, including in inlined functions.
    emitMov(61, 63);
    emitStore(61, 1, 8, 0);
    emitStore(61, kZeroReg, 8, 8);
  } else {
    emitStore(63, 62, 8, 0);
  }
  const bool mainArgs = function.name == "main" && function.params.size() == 1;
  if (mainArgs) {
    if (freestanding_) failAt("--freestanding main cannot receive process arguments");
    emitMainArgsPrologue();
    nextTemp_ = 0;
  }
  std::size_t argWord = 0;
  auto receiveWord = [&](int slot, bool scalar, TypeKind type) {
    const std::size_t wordIndex = argWord++;
    if (slot < 0) failAt("parameter '" + function.name + "' has no stack slot");
    if (wordIndex < 8) {
      const uint8_t reg = static_cast<uint8_t>(1 + wordIndex);
      if (scalar) {
        emitMov(0, reg);
        normalizeType(type);
        storeSlot(slot, 0);
      } else {
        storeSlot(slot, reg);
      }
      return;
    }
    const std::size_t frameConst = emitConst(9, 0);
    frameConsts_.push_back(frameConst);
    emitRegOp(op::kAdd, 9, 63, 9);
    emitLoad(0, 9, 8, static_cast<int64_t>(wordIndex - 8) * 8);
    if (scalar) normalizeType(type);
    storeSlot(slot, 0);
  };
  if (function.retSlot >= 0) {
    receiveWord(function.retSlot, false, TypeKind::None);
  }
  for (std::size_t paramIndex = 0; paramIndex < function.params.size(); paramIndex += 1) {
    const Param& param = function.params[paramIndex];
    if (mainArgs && paramIndex == 0) continue;
    if (param.mode != ParamMode::None) {
      receiveWord(param.slot, false, TypeKind::None);
    } else if (aggregateType(param.type)) {
      const int words = valueWords(param.type, param.typeName);
      if (param.slot < 0) failAt("aggregate parameter '" + param.name + "' has no slot");
      for (int word = 0; word < words; word += 1) {
        receiveWord(param.slot + word, false, TypeKind::None);
      }
    } else {
      receiveWord(param.slot, true, param.type);
    }
  }
  if (function.isClosure && !function.captures.empty()) {
    const int envSlot = function.params.empty() ? -1 : function.params[0].slot;
    if (envSlot < 0) failAt("closure environment parameter has no slot");
    loadSlot(10, envSlot);
    int offset = 0;
    for (const ClosureCapture& capture : function.captures) {
      if (capture.slot < 0) failAt("closure capture has no slot");
      const int words = capture.words > 0 ? capture.words : valueWords(capture.type, capture.typeName);
      for (int word = 0; word < words; word += 1) {
        emitLoad(11, 10, 8, offset + word * 8);
        emitStore(63, 11, 8, static_cast<int64_t>(frameOffset(capture.slot + word)));
      }
      offset += words * 8;
    }
  }
  for (const int slot : deferSlots) {
    emitConst(0, 0);
    storeSlot(slot, 0);
  }
  scopes_.push_back(ScopeFrame{});
  compileStmtList(function.body);
  popScope(true);
  emitConst(0, 0);
  if (currentFails_ || currentAddressed_) emitConst(1, 0);
  if (mainReturnLabel_ >= 0) {
    bindLabel(mainReturnLabel_);
    mainReturnLabel_ = -1;
  }
  emitEpilogue();
  const std::size_t frameBytes =
      ((16u + frameWords_ * 8u + maxTemp_ * 8u + 15u) / 16u) * 16u;
  for (const std::size_t constIndex : frameConsts_) {
    code_[constIndex].I = frameBytes;
  }
  for (const std::size_t constIndex : blockFrameGuardConsts_) {
    code_[constIndex].I = frameBytes;
  }
  blockFrameGuardConsts_.clear();
  const std::size_t end = code_.size();
  if (end <= start) failAt("function emitted no instructions");
  if (functionMayUseVolatile(function)) noMemoryOptRanges_.emplace_back(start, end);
  symbols_[symbolIndex].offset = static_cast<uint64_t>(start) * kZcp3InstructionBytes;
  symbols_[symbolIndex].size = static_cast<uint64_t>(end - start) * kZcp3InstructionBytes;
  currentFn_ = nullptr;
  currentFunction_.clear();
  currentCtorBase_.clear();
}

void Generator::compileStmtList(const std::vector<Stmt>& body) {
  for (const Stmt& stmt : body) compileStmt(stmt);
}

void Generator::pushScope() { scopes_.push_back(ScopeFrame{}); }

void Generator::popScope(bool emitDefers) {
  if (scopes_.empty()) failAt("internal scope underflow");
  ScopeFrame frame = std::move(scopes_.back());
  scopes_.pop_back();
  if (emitDefers) emitFrameCleanups(frame);
}

void Generator::emitFrameCleanups(const ScopeFrame& frame) {
  /* Emitting a deferred/destructor expression may inline a callee, whose
     nested blocks push/pop scopes_ and can reallocate the scope vector.
     Iterate over a private copy so references into scopes_ stay valid. */
  const std::vector<CleanupEntry> cleanups = frame.cleanups;
  for (auto it = cleanups.rbegin(); it != cleanups.rend(); ++it) {
    if (it->kind == CleanupEntry::Kind::Defer) {
      DeferEntry entry{it->expr, it->flagSlot, it->line};
      emitDeferCall(entry);
    } else {
      emitDtorCleanup(*it);
    }
  }
}

void Generator::emitCleanupsAbove(std::size_t scopeDepth) {
  for (std::size_t index = scopes_.size(); index > scopeDepth; index -= 1) {
    emitFrameCleanups(scopes_[index - 1]);
  }
}

void Generator::emitAllCleanups() { emitCleanupsAbove(0); }

void Generator::emitDeferCall(const DeferEntry& entry) {
  if (entry.flagSlot < 0) failAt("defer has no armed flag slot");
  const int skip = newLabel();
  const int savedLine = site_.line;
  if (entry.line > 0) site_.line = entry.line;
  loadSlot(0, entry.flagSlot);
  emitConst(9, 0);
  emitRegOp(op::kEq, 0, 0, 9);
  emitBranchIfNonZero(0, skip);
  emitConst(0, 0);
  storeSlot(entry.flagSlot, 0);
  compileExpr(*entry.expr);
  bindLabel(skip);
  site_.line = savedLine;
}

void Generator::compileStmt(const Stmt& stmt) {
  setSiteLine(stmt.line);
  switch (stmt.kind) {
    case Stmt::Kind::Nop:
    case Stmt::Kind::Const:
      return;
    case Stmt::Kind::Block:
      if (stmt.transparent) {
        compileStmtList(stmt.body);
        return;
      }
      pushScope();
      compileStmtList(stmt.body);
      popScope(true);
      return;
    case Stmt::Kind::Decl:
      compileDecl(stmt);
      return;
    case Stmt::Kind::Expr:
      compileExpr(stmt.expr);
      return;
    case Stmt::Kind::If:
      compileIf(stmt);
      return;
    case Stmt::Kind::While:
      compileWhile(stmt);
      return;
    case Stmt::Kind::For:
      compileFor(stmt);
      return;
    case Stmt::Kind::ForIn:
      compileForIn(stmt);
      return;
    case Stmt::Kind::Switch:
      compileSwitch(stmt);
      return;
    case Stmt::Kind::Return:
      compileReturn(stmt);
      return;
    case Stmt::Kind::Break:
      compileBreak();
      return;
    case Stmt::Kind::Continue:
      compileContinue();
      return;
    case Stmt::Kind::Goto:
      compileGoto(stmt);
      return;
    case Stmt::Kind::Label:
      compileLabel(stmt);
      return;
    case Stmt::Kind::Defer:
      compileDefer(stmt);
      return;
    case Stmt::Kind::Assert:
      compileAssert(stmt);
      return;
    case Stmt::Kind::Panic:
      compilePanic(stmt);
      return;
    case Stmt::Kind::Zap:
      compileZap(stmt);
      return;
    case Stmt::Kind::Try:
      compileTry(stmt);
      return;
    case Stmt::Kind::Throw:
      compileThrow(stmt);
      return;
    case Stmt::Kind::Fallthrough:
      if (fallthroughLabels_.empty()) failAt("fallthrough is not inside a switch arm");
      emitJump(fallthroughLabels_.back());
      return;
    default:
      failAt(std::string(stmtKindName(stmt.kind)) + " statements are not supported by the ZCP3 subset");
  }
}

void Generator::compileDecl(const Stmt& stmt) {
  if (stmt.isStatic) {
    if (!supportedValueType(stmt.type)) failAt("static declaration type is not supported");
    if (stmt.slot >= 0) failAt("static declaration has no static slot");
    const std::size_t symbol = ensureStaticSlot(stmt.slot);
    emitSymbolAddress(9, symbol, 8);
    emitLoad(10, 9, 8, 0);
    const int skip = newLabel();
    emitBranchIfNonZero(10, skip);
    if (hasInitializer(stmt)) {
      compileExpr(stmt.expr);
      emitConvertValue(stmt.expr.type, stmt.type);
    } else {
      emitConst(0, 0);
    }
    emitSymbolAddress(10, symbol, 0);
    emitStore(10, 0, 8, 0);
    emitSymbolAddress(10, symbol, 8);
    emitConst(11, 1);
    emitStore(10, 11, 8, 0);
    bindLabel(skip);
    return;
  }
  auto registerOwned = [&]() {
    if (stmt.recordSlot < 0 || scopes_.empty()) return;
    CleanupEntry entry;
    entry.kind = CleanupEntry::Kind::Dtor;
    entry.slot = stmt.slot;
    entry.typeName = stmt.typeName;
    entry.isInterface = stmt.type == TypeKind::Interface;
    scopes_.back().cleanups.push_back(entry);
  };
  if (aggregateType(stmt.type)) {
    if (stmt.slot < 0) failAt("aggregate declaration has no stack slot");
    const int bytes = aggregateBytes(stmt);
    if (bytes <= 0) failAt("aggregate declaration has no bytes");
    if (hasInitializer(stmt)) {
      const std::size_t base = nextTemp_;
      const std::size_t srcTemp = reserveTemp();
      if (longDoubleType(stmt.type)) compileLongDoubleSource(stmt.expr);
      else compileAggregateSource(stmt.expr, bytes);
      storeTemp(srcTemp, 0);
      emitMov(0, 63);
      const uint64_t offset = frameOffset(stmt.slot);
      if (offset != 0) {
        emitConst(9, offset);
        emitRegOp(op::kAdd, 0, 0, 9);
      }
      emitMov(10, 0);
      loadTemp(11, srcTemp);
      emitCopyBytes(10, 11, static_cast<uint64_t>(bytes));
      nextTemp_ = base;
    } else {
      emitMov(10, 63);
      const uint64_t offset = frameOffset(stmt.slot);
      if (offset != 0) {
        emitConst(9, offset);
        emitRegOp(op::kAdd, 10, 10, 9);
      }
      emitZeroBytes(10, static_cast<uint64_t>(bytes));
    }
    registerOwned();
    return;
  }
  if (!supportedValueType(stmt.type)) failAt("local declaration type is not supported");
  if (stmt.words != 1) failAt("multi-word local declarations are not supported");
  if (stmt.slot < 0) failAt("local declaration has no stack slot");
  if (hasInitializer(stmt)) {
    compileExpr(stmt.expr);
    emitConvertValue(stmt.expr.type, stmt.type);
  } else {
    emitConst(0, 0);
  }
  storeSlot(stmt.slot, 0);
  registerOwned();
}

void Generator::compileIf(const Stmt& stmt) {
  const int elseLabel = newLabel();
  const int endLabel = newLabel();
  emitBranchCondition(stmt.expr, elseLabel, true);
  pushScope();
  compileStmtList(stmt.body);
  popScope(true);
  if (!stmt.other.empty()) {
    emitJump(endLabel);
    bindLabel(elseLabel);
    pushScope();
    compileStmtList(stmt.other);
    popScope(true);
    bindLabel(endLabel);
  } else {
    bindLabel(elseLabel);
  }
}

void Generator::compileWhile(const Stmt& stmt) {
  if (!blockLowerDisabled_ && blockLowerEnabled() && tryCompileBlockLoop(stmt)) return;
  const int headLabel = newLabel();
  const int endLabel = newLabel();
  bindLabel(headLabel);
  emitBranchCondition(stmt.expr, endLabel, true);
  loops_.push_back(LoopTarget{endLabel, headLabel, true, scopes_.size()});
  pushScope();
  compileStmtList(stmt.body);
  popScope(true);
  loops_.pop_back();
  emitJump(headLabel);
  bindLabel(endLabel);
}

void Generator::compileFor(const Stmt& stmt) {
  const int headLabel = newLabel();
  const int stepLabel = newLabel();
  const int endLabel = newLabel();
  if (!stmt.other.empty()) compileStmt(stmt.other[0]);
  bindLabel(headLabel);
  emitBranchCondition(stmt.expr, endLabel, true);
  loops_.push_back(LoopTarget{endLabel, stepLabel, true, scopes_.size()});
  pushScope();
  compileStmtList(stmt.body);
  popScope(true);
  loops_.pop_back();
  bindLabel(stepLabel);
  if (stmt.other.size() > 1) compileStmt(stmt.other[1]);
  emitJump(headLabel);
  bindLabel(endLabel);
}

void Generator::compileForIn(const Stmt& stmt) {
  if (stmt.expr.type == TypeKind::Span) {
    compileSpanForIn(stmt);
    return;
  }
  if (stmt.expr.type == TypeKind::FixedArray) {
    compileFixedArrayForIn(stmt);
    return;
  }
  if (stmt.expr.type == TypeKind::Set || stmt.expr.type == TypeKind::Map) {
    /* ZCP3 sets/maps are dense arrays (remove swaps in the last slot). Map
       slots are key/value pairs, but for-in reads only the key at offset 0.
       Keep the initial count as an upper bound, but reload count, capacity
       and data on every iteration so add/put/remove cannot leave a stale
       address or read beyond the current allocation. */
    const char* collectionName = stmt.expr.type == TypeKind::Set ? "set" : "map";
    const int slotStride = stmt.expr.type == TypeKind::Set ? 8 : 16;
    if (stmt.slot < 0) failAt(std::string(collectionName) + " for-in variable has no stack slot");
    if (aggregateType(stmt.type) || !supportedValueType(stmt.type)) {
      failAt(std::string(collectionName) + " for-in variable must be a scalar or reference value");
    }
    const std::size_t base = nextTemp_;
    const std::size_t objTemp = reserveTemp();
    const std::size_t lenTemp = reserveTemp();
    const std::size_t idxTemp = reserveTemp();
    compileExpr(stmt.expr);
    storeTemp(objTemp, 0);
    loadTemp(9, objTemp);
    emitCheckNotNull(9);
    loadTemp(9, objTemp);
    emitLoad(10, 9, 8, 0);
    storeTemp(lenTemp, 10);
    emitConst(0, 0);
    storeTemp(idxTemp, 0);
    const int headLabel = newLabel();
    const int stepLabel = newLabel();
    const int endLabel = newLabel();
    bindLabel(headLabel);
    loadTemp(9, idxTemp);
    loadTemp(10, lenTemp);
    emitRegOp(op::kUlt, 0, 9, 10);
    emitBranchIfZero(0, endLabel);
    loadTemp(9, objTemp);
    emitLoad(10, 9, 8, 0);
    loadTemp(9, idxTemp);
    emitRegOp(op::kUlt, 0, 9, 10);
    emitBranchIfZero(0, endLabel);
    loadTemp(9, objTemp);
    emitLoad(10, 9, 8, 8);
    loadTemp(9, idxTemp);
    emitRegOp(op::kUlt, 0, 9, 10);
    emitBranchIfZero(0, endLabel);
    loadTemp(9, objTemp);
    emitLoad(9, 9, 8, 16);
    loadTemp(10, idxTemp);
    emitConst(11, static_cast<uint64_t>(slotStride));
    emitRegOp(op::kMul, 10, 10, 11);
    emitRegOp(op::kAdd, 9, 9, 10);
    emitLoad(0, 9, typeWidth(stmt.type), 0);
    normalizeType(stmt.type);
    storeSlot(stmt.slot, 0);
    loops_.push_back(LoopTarget{endLabel, stepLabel, true, scopes_.size()});
    pushScope();
    compileStmtList(stmt.body);
    popScope(true);
    loops_.pop_back();
    bindLabel(stepLabel);
    loadTemp(9, idxTemp);
    emitConst(10, 1);
    emitRegOp(op::kAdd, 9, 9, 10);
    storeTemp(idxTemp, 9);
    emitJump(headLabel);
    bindLabel(endLabel);
    nextTemp_ = base;
    return;
  }
  const bool isString = stmt.expr.type == TypeKind::String;
  const bool isArray = stmt.expr.type == TypeKind::Array;
  const bool isList = stmt.expr.type == TypeKind::List;
  if (!isString && !isArray && !isList) {
    if (interfaceDecl("Iterable") == nullptr) {
      failAt("for-in requires string, array, list, set, map or an Iterable interface in the ZCP3 subset");
    }
    bool iterable = false;
    if (stmt.expr.type == TypeKind::Ptr) {
      iterable = classImplements(stmt.expr.typeName, "Iterable");
    } else if (stmt.expr.type == TypeKind::Interface && stmt.expr.typeName == "Iterable") {
      iterable = true;
    }
    if (!iterable) failAt("for-in only supports string, array, list, set, map and Iterable values in the ZCP3 subset");
    compileIterableForIn(stmt);
    return;
  }
  const bool isAggregate = aggregateType(stmt.type);
  if (isString && isAggregate) failAt("string for-in variable type is not supported");
  if (!isAggregate && !supportedValueType(stmt.type)) failAt("for-in variable type is not supported");
  if (stmt.slot < 0) failAt("for-in variable has no stack slot");
  int stride = 8;
  if (isAggregate) {
    stride = elementBytes(stmt.type, stmt.typeName);
    if (stride <= 0) failAt("for-in aggregate element has no bytes");
  }
  const std::size_t base = nextTemp_;
  const std::size_t listStrideTemp = isList ? reserveTemp() : 0;
  const std::size_t objTemp = reserveTemp();
  const std::size_t lenTemp = reserveTemp();
  const std::size_t idxTemp = reserveTemp();
  compileExpr(stmt.expr);
  storeTemp(objTemp, 0);
  loadTemp(9, objTemp);
  emitCheckNotNull(9);
  loadTemp(9, objTemp);
  emitLoad(10, 9, 8, 0);
  storeTemp(lenTemp, 10);
  if (isList) {
    loadTemp(9, objTemp);
    if (isAggregate) {
      emitLoad(10, 9, 8, 24);
      storeTemp(listStrideTemp, 10);
    } else {
      emitConst(10, 8);
      storeTemp(listStrideTemp, 10);
    }
  }
  emitConst(0, 0);
  storeTemp(idxTemp, 0);
  const int headLabel = newLabel();
  const int stepLabel = newLabel();
  const int endLabel = newLabel();
  bindLabel(headLabel);
  loadTemp(9, idxTemp);
  loadTemp(10, lenTemp);
  emitRegOp(op::kUlt, 0, 9, 10);
  emitBranchIfZero(0, endLabel);
  if (isList) {
    // Lists keep the initial length snapshot and also stop at the current
    // length (so shrinking stops early and growing does not extend the loop).
    loadTemp(9, objTemp);
    emitLoad(10, 9, 8, 0);
    loadTemp(9, idxTemp);
    emitRegOp(op::kUlt, 0, 9, 10);
    emitBranchIfZero(0, endLabel);
  }
  if (isString) {
    loadTemp(1, objTemp);
    loadTemp(2, idxTemp);
    helperCallSymbol("__zcp3_str_at");
    normalizeType(TypeKind::Char);
    storeSlot(stmt.slot, 0);
  } else {
    loadTemp(9, objTemp);
    if (isList) {
      emitLoad(10, 9, 8, 16);
      loadTemp(11, idxTemp);
      if (isAggregate) loadTemp(12, listStrideTemp);
      else emitConst(12, 8);
      emitRegOp(op::kMul, 12, 11, 12);
      emitRegOp(op::kAdd, 9, 10, 12);
    } else {
      emitConst(10, 8);
      emitRegOp(op::kAdd, 9, 9, 10);
      loadTemp(11, idxTemp);
      emitConst(10, static_cast<uint64_t>(stride));
      emitRegOp(op::kMul, 10, 11, 10);
      emitRegOp(op::kAdd, 9, 9, 10);
    }
    if (isAggregate) {
      emitMov(10, 63);
      const uint64_t offset = frameOffset(stmt.slot);
      if (offset != 0) {
        emitConst(11, offset);
        emitRegOp(op::kAdd, 10, 10, 11);
      }
      if (isList) {
        loadTemp(12, listStrideTemp);
        emitBlockOp(op::kMove, 0, 10, 9, 12);
      } else {
        emitCopyBytes(10, 9, static_cast<uint64_t>(stride));
      }
    } else {
      emitLoad(0, 9, 8, 0);
      normalizeType(stmt.type);
      storeSlot(stmt.slot, 0);
    }
  }
  loops_.push_back(LoopTarget{endLabel, stepLabel, true, scopes_.size()});
  pushScope();
  compileStmtList(stmt.body);
  popScope(true);
  loops_.pop_back();
  bindLabel(stepLabel);
  loadTemp(9, idxTemp);
  emitConst(10, 1);
  emitRegOp(op::kAdd, 9, 9, 10);
  storeTemp(idxTemp, 9);
  emitJump(headLabel);
  bindLabel(endLabel);
  nextTemp_ = base;
}

void Generator::compileSpanForIn(const Stmt& stmt) {
  if (stmt.slot < 0) failAt("span for-in variable has no stack slot");
  if (!aggregateType(stmt.type) && !supportedValueType(stmt.type)) {
    failAt("span for-in variable must be a scalar, pointer, long double, struct or union value");
  }
  const bool isAggregate = aggregateType(stmt.type);
  const int stride = spanStrideBytes(stmt.expr.pointee, stmt.expr.typeName);
  const std::size_t base = nextTemp_;
  const std::size_t spanTemp = reserveTemp();
  const std::size_t dataTemp = reserveTemp();
  const std::size_t lenTemp = reserveTemp();
  const std::size_t idxTemp = reserveTemp();

  // Evaluate the source once and snapshot both header words. The loop address
  // uses only this data/count pair, while each load still reads live elements.
  compileExpr(stmt.expr);
  storeTemp(spanTemp, 0);
  loadTemp(9, spanTemp);
  emitCheckNotNull(9);
  loadTemp(9, spanTemp);
  emitLoad(10, 9, 8, 0);
  storeTemp(dataTemp, 10);
  emitLoad(10, 9, 8, 8);
  storeTemp(lenTemp, 10);
  emitConst(0, 0);
  storeTemp(idxTemp, 0);

  const int headLabel = newLabel();
  const int stepLabel = newLabel();
  const int endLabel = newLabel();
  bindLabel(headLabel);
  loadTemp(9, idxTemp);
  loadTemp(10, lenTemp);
  // Signed comparison keeps empty and negative counts out of the loop.
  emitRegOp(op::kLt, 0, 9, 10);
  emitBranchIfZero(0, endLabel);
  loadTemp(9, dataTemp);
  loadTemp(10, idxTemp);
  emitConst(11, static_cast<uint64_t>(stride));
  emitRegOp(op::kMul, 10, 10, 11);
  emitRegOp(op::kAdd, 9, 9, 10);
  if (isAggregate) {
    emitMov(10, 63);
    const uint64_t offset = frameOffset(stmt.slot);
    if (offset != 0) {
      emitConst(11, offset);
      emitRegOp(op::kAdd, 10, 10, 11);
    }
    emitZeroBytes(10, static_cast<uint64_t>(valueWords(stmt.type, stmt.typeName)) * 8u);
    const int bytes = aggregateTypeBytes(stmt.type, stmt.typeName);
    emitCopyBytes(10, 9, static_cast<uint64_t>(bytes));
  } else {
    emitLoad(0, 9, typeWidth(stmt.type), 0);
    normalizeType(stmt.type);
    storeSlot(stmt.slot, 0);
  }

  loops_.push_back(LoopTarget{endLabel, stepLabel, true, scopes_.size()});
  pushScope();
  compileStmtList(stmt.body);
  popScope(true);
  loops_.pop_back();
  bindLabel(stepLabel);
  loadTemp(9, idxTemp);
  emitConst(10, 1);
  emitRegOp(op::kAdd, 9, 9, 10);
  storeTemp(idxTemp, 9);
  emitJump(headLabel);
  bindLabel(endLabel);
  nextTemp_ = base;
}

/* 方向 A：定长数组 for-in。数组值只求值一次取基址；下标固定 0..N-1，每轮按元素
   真实步长复制到循环变量槽（值拷贝，改写循环变量不回写数组）。 */
void Generator::compileFixedArrayForIn(const Stmt& stmt) {
  if (stmt.slot < 0) failAt("fixed array for-in variable has no stack slot");
  if (!aggregateType(stmt.type) && !supportedValueType(stmt.type)) {
    failAt("fixed array for-in variable type is not supported");
  }
  if (!supportedType(stmt.type, stmt.typeName)) failAt("fixed array for-in variable type is not supported");
  const long long count = fixedArrayLength(stmt.expr.typeName);
  const int stride = layoutValueBytes(stmt.type, stmt.typeName);
  const std::size_t base = nextTemp_;
  const std::size_t addrTemp = reserveTemp();
  const std::size_t idxTemp = reserveTemp();
  compileExpr(stmt.expr);
  storeTemp(addrTemp, 0);
  emitConst(0, 0);
  storeTemp(idxTemp, 0);
  const int headLabel = newLabel();
  const int stepLabel = newLabel();
  const int endLabel = newLabel();
  bindLabel(headLabel);
  loadTemp(9, idxTemp);
  emitConst(10, static_cast<uint64_t>(count));
  emitRegOp(op::kLt, 0, 9, 10);
  emitBranchIfZero(0, endLabel);
  loadTemp(9, addrTemp);
  loadTemp(10, idxTemp);
  if (stride != 1) {
    emitConst(11, static_cast<uint64_t>(stride));
    emitRegOp(op::kMul, 10, 10, 11);
  }
  emitRegOp(op::kAdd, 9, 9, 10);
  if (aggregateType(stmt.type)) {
    emitMov(10, 63);
    const uint64_t offset = frameOffset(stmt.slot);
    if (offset != 0) {
      emitConst(11, offset);
      emitRegOp(op::kAdd, 10, 10, 11);
    }
    emitZeroBytes(10, static_cast<uint64_t>(valueWords(stmt.type, stmt.typeName)) * 8u);
    const int bytes = aggregateTypeBytes(stmt.type, stmt.typeName);
    emitCopyBytes(10, 9, static_cast<uint64_t>(bytes));
  } else {
    emitLoad(0, 9, typeWidth(stmt.type), 0);
    normalizeType(stmt.type);
    storeSlot(stmt.slot, 0);
  }
  loops_.push_back(LoopTarget{endLabel, stepLabel, true, scopes_.size()});
  pushScope();
  compileStmtList(stmt.body);
  popScope(true);
  loops_.pop_back();
  bindLabel(stepLabel);
  loadTemp(9, idxTemp);
  emitConst(10, 1);
  emitRegOp(op::kAdd, 9, 9, 10);
  storeTemp(idxTemp, 9);
  emitJump(headLabel);
  bindLabel(endLabel);
  nextTemp_ = base;
}

void Generator::compileIterableForIn(const Stmt& stmt) {
  if (stmt.slot < 0) failAt("for-in variable has no stack slot");
  const bool isAggregate = aggregateType(stmt.type);
  if (!isAggregate && !supportedValueType(stmt.type)) failAt("for-in variable type is not supported");
  if (!supportedType(stmt.type, stmt.typeName)) failAt("for-in variable type is not supported");
  const InterfaceDecl* iface = interfaceDecl("Iterable");
  if (iface == nullptr) failAt("Iterable interface is not declared");
  int hasNext = -1;
  int next = -1;
  for (std::size_t index = 0; index < iface->methods.size(); index += 1) {
    const std::string methodName = shortFunctionName(iface->methods[index].name);
    if (methodName == "hasNext") hasNext = static_cast<int>(index);
    if (methodName == "next") next = static_cast<int>(index);
  }
  if (hasNext < 0 || next < 0) failAt("Iterable interface requires hasNext() and next()");
  int aggregateBytes = 0;
  if (isAggregate) {
    aggregateBytes = aggregateTypeBytes(stmt.type, stmt.typeName);
    if (aggregateBytes <= 0) failAt("for-in aggregate element has no bytes");
  }
  const std::size_t base = nextTemp_;
  const std::size_t objTemp = reserveTemp();
  const std::size_t resultTemp = isAggregate
      ? reserveTempBlock(static_cast<std::size_t>(valueWords(stmt.type, stmt.typeName)))
      : reserveTemp();
  compileExpr(stmt.expr);
  storeTemp(objTemp, 0);
  loadTemp(9, objTemp);
  emitCheckNotNull(9);
  const int headLabel = newLabel();
  const int stepLabel = newLabel();
  const int endLabel = newLabel();
  bindLabel(headLabel);
  emitInterfaceCallOnTemp("Iterable", hasNext, objTemp, resultTemp);
  loadTemp(9, resultTemp);
  emitBranchIfZero(9, endLabel);
  emitInterfaceCallOnTemp("Iterable", next, objTemp, resultTemp);
  if (isAggregate) {
    // next() wrote the hidden return destination. Copy that value into the
    // loop variable so mutations in the body cannot write back to the result.
    emitMov(9, 63);
    const uint64_t srcOffset = tempOffset(resultTemp);
    if (srcOffset != 0) {
      emitConst(11, srcOffset);
      emitRegOp(op::kAdd, 9, 9, 11);
    }
    emitMov(10, 63);
    const uint64_t dstOffset = frameOffset(stmt.slot);
    if (dstOffset != 0) {
      emitConst(11, dstOffset);
      emitRegOp(op::kAdd, 10, 10, 11);
    }
    emitCopyBytes(10, 9, static_cast<uint64_t>(aggregateBytes));
  } else {
    loadTemp(0, resultTemp);
    normalizeType(stmt.type);
    storeSlot(stmt.slot, 0);
  }
  loops_.push_back(LoopTarget{endLabel, stepLabel, true, scopes_.size()});
  pushScope();
  compileStmtList(stmt.body);
  popScope(true);
  loops_.pop_back();
  bindLabel(stepLabel);
  emitJump(headLabel);
  bindLabel(endLabel);
  nextTemp_ = base;
}

void Generator::compileSwitch(const Stmt& stmt) {
  const std::size_t base = nextTemp_;
  const std::size_t selector = reserveTemp();
  compileExpr(stmt.expr);
  normalizeType(stmt.expr.type);
  storeTemp(selector, 0);
  const std::size_t count = stmt.body.size();
  std::vector<int> armLabels;
  armLabels.reserve(count);
  for (std::size_t index = 0; index < count; index += 1) armLabels.push_back(newLabel());
  const int endLabel = newLabel();
  int defaultLabel = endLabel;
  for (std::size_t index = 0; index < count; index += 1) {
    const Stmt& arm = stmt.body[index];
    if (arm.kind == Stmt::Kind::Default) {
      defaultLabel = armLabels[index];
      continue;
    }
    if (arm.kind != Stmt::Kind::Case) failAt("switch body contains an invalid arm");
    if (stmt.expr.type == TypeKind::String) {
      loadTemp(1, selector);
      std::size_t symbol = 0;
      if (arm.expr.kind == Expr::Kind::LitStringStatic) {
        symbol = ensureUnitString(static_cast<int>(arm.expr.integer));
      } else if (arm.expr.kind == Expr::Kind::LitString) {
        symbol = ensureRoString(arm.expr.text);
      } else {
        failAt("string switch case is not a static string");
      }
      emitSymbolAddress(2, symbol);
      helperCallSymbol("__zcp3_str_eq");
      emitBranchIfNonZero(0, armLabels[index]);
    } else {
      loadTemp(9, selector);
      emitConst(10, static_cast<uint64_t>(arm.expr.integer));
      emitRegOp(op::kEq, 0, 9, 10);
      emitBranchIfNonZero(0, armLabels[index]);
    }
  }
  emitJump(defaultLabel);
  loops_.push_back(LoopTarget{endLabel, 0, false, scopes_.size()});
  for (std::size_t index = 0; index < count; index += 1) {
    const Stmt& arm = stmt.body[index];
    bindLabel(armLabels[index]);
    if (arm.body.empty()) continue;
    const int nextLabel = index + 1 < count ? armLabels[index + 1] : endLabel;
    fallthroughLabels_.push_back(nextLabel);
    pushScope();
    compileStmtList(arm.body);
    popScope(true);
    fallthroughLabels_.pop_back();
    emitJump(endLabel);
  }
  loops_.pop_back();
  bindLabel(endLabel);
  nextTemp_ = base;
}

void Generator::compileReturn(const Stmt& stmt) {
  if (currentFn_ == nullptr) failAt("return outside function");
  const bool hasValue = !(stmt.expr.kind == Expr::Kind::LitInt && stmt.expr.type == TypeKind::None && stmt.expr.kids.empty());
  if (!inlineFrames_.empty()) {
    if (aggregateType(currentFn_->ret)) {
      failAt("aggregate return is not supported in an inlined function");
    }
    if (currentFn_->ret != TypeKind::Void) {
      if (!hasValue) failAt("non-void function must return a value");
      compileExpr(stmt.expr);
      emitConvertValue(stmt.expr.type, currentFn_->ret);
    }
    emitJump(inlineFrames_.back().returnLabel);
    return;
  }
  bool anyDefers = false;
  for (const ScopeFrame& frame : scopes_) {
    if (!frame.cleanups.empty()) anyDefers = true;
  }
  if (aggregateType(currentFn_->ret)) {
    if (!hasValue) failAt("aggregate function must return a value");
    const std::size_t base = nextTemp_;
    const std::size_t srcTemp = reserveTemp();
    const int bytes = aggregateTypeBytes(currentFn_->ret, currentFn_->retName);
    if (longDoubleType(currentFn_->ret)) compileLongDoubleSource(stmt.expr);
    else compileAggregateSource(stmt.expr, bytes);
    storeTemp(srcTemp, 0);
    if (currentFn_->retSlot < 0) failAt("aggregate return has no destination slot");
    loadSlot(9, currentFn_->retSlot);
    loadTemp(10, srcTemp);
    emitCopyBytes(9, 10, static_cast<uint64_t>(bytes));
    if (anyDefers) emitAllCleanups();
    if (currentFails_ || currentAddressed_) emitConst(1, 0);
    emitEpilogue();
    nextTemp_ = base;
    return;
  }
  if (currentFn_->ret != TypeKind::Void) {
    if (!hasValue) failAt("non-void function must return a value");
    compileExpr(stmt.expr);
    emitConvertValue(stmt.expr.type, currentFn_->ret);
    if (anyDefers) {
      const std::size_t base = nextTemp_;
      const std::size_t saved = reserveTemp();
      storeTemp(saved, 0);
      emitAllCleanups();
      loadTemp(0, saved);
      nextTemp_ = base;
    }
  } else if (anyDefers) {
    emitAllCleanups();
  }
  if (currentFn_->name == "main" && currentFn_->ret == TypeKind::Void) emitConst(0, 0);
  if (currentFails_ || currentAddressed_) emitConst(1, 0);
  emitEpilogue();
}

void Generator::compileDefer(const Stmt& stmt) {
  if (scopes_.empty()) failAt("defer outside function scope");
  if (stmt.slot < 0) failAt("defer has no armed flag slot");
  emitConst(0, 1);
  storeSlot(stmt.slot, 0);
  CleanupEntry entry;
  entry.kind = CleanupEntry::Kind::Defer;
  entry.expr = &stmt.expr;
  entry.flagSlot = stmt.slot;
  entry.line = stmt.line;
  scopes_.back().cleanups.push_back(entry);
}

void Generator::compileAssert(const Stmt& stmt) {
  compileExpr(stmt.expr);
  if (floatingType(stmt.expr.type) || longDoubleType(stmt.expr.type)) emitConditionValue(stmt.expr.type);
  else emitTruth();
  const int ok = newLabel();
  emitBranchIfNonZero(0, ok);
  const std::size_t symbol = ensureUnitString(stmt.slot);
  emitSymbolAddress(1, symbol);
  const std::size_t raw = ensureRawPanicBytes(stmt.slot);
  emitSymbolAddress(2, raw);
  emitConst(3, symbols_[raw].size);
  helperCallSymbol("__zcp3_panic");
  bindLabel(ok);
}

void Generator::compilePanic(const Stmt& stmt) {
  const std::size_t symbol = ensureUnitString(stmt.slot);
  emitSymbolAddress(1, symbol);
  const std::size_t raw = ensureRawPanicBytes(stmt.slot);
  emitSymbolAddress(2, raw);
  emitConst(3, symbols_[raw].size);
  helperCallSymbol("__zcp3_panic");
}

void Generator::compileZap(const Stmt& stmt) {
  // ZCP3 __zap__ accepts canonical registered ZCP3 instruction lines
  // (mnemonic D,A,B,C,W,I) and emits them in place with per-line source sites.
  // Only registered ZCP3 instructions are accepted.
  const int savedLine = site_.line;
  std::size_t start = 0;
  int lineOffset = 0;
  while (start <= stmt.name.size()) {
    const std::size_t end = stmt.name.find('\n', start);
    std::string line = end == std::string::npos ? stmt.name.substr(start)
                                                : stmt.name.substr(start, end - start);
    const int sourceLine = stmt.line + lineOffset;
    lineOffset += 1;
    std::size_t first = 0;
    while (first < line.size() && (line[first] == ' ' || line[first] == '\t' || line[first] == '\r')) first += 1;
    if (first == line.size()) {
      if (end == std::string::npos) break;
      start = end + 1;
      continue;
    }
    Zcp3Instruction instruction{};
    Zcp3ErrorInfo error{};
    Zcp3Location loc;
    loc.pc = static_cast<uint64_t>(code_.size()) * kZcp3InstructionBytes;
    loc.instruction = code_.size();
    loc.line = sourceLine > 0 ? static_cast<std::size_t>(sourceLine) : 0;
    if (!tryParseZcp3AsmLine(line, instruction, error, loc)) {
      site_.line = sourceLine;
      failAt("__zap__: " + formatZcp3Error(error));
    }
    if (sourceLine > 0) site_.line = sourceLine;
    addInst(instruction);
    if (end == std::string::npos) break;
    start = end + 1;
  }
  site_.line = savedLine;
}

void Generator::compileTry(const Stmt& stmt) {
  const int catchLabel = newLabel();
  const int endLabel = newLabel();
  const std::size_t depth = scopes_.size();
  pushScope();
  failTargets_.push_back(FailTarget{catchLabel, depth});
  compileStmtList(stmt.body);
  failTargets_.pop_back();
  popScope(true);
  emitJump(endLabel);
  bindLabel(catchLabel);
  if (stmt.slot < 0) failAt("catch variable has no stack slot");
  loadTemp(0, failValueTemp_);
  storeSlot(stmt.slot, 0);
  pushScope();
  compileStmtList(stmt.other);
  popScope(true);
  bindLabel(endLabel);
}

void Generator::compileThrow(const Stmt& stmt) {
  compileExpr(stmt.expr);
  emitFailureRoute(false);
}

void Generator::emitFailureRoute(bool wrap, bool noObjectChain) {
  storeTemp(failValueTemp_, 0);
  if (!failTargets_.empty()) {
    const FailTarget target = failTargets_.back();
    emitCleanupsAbove(target.scopeDepth);
    loadTemp(0, failValueTemp_);
    emitJump(target.label);
    return;
  }
  if (currentFails_) {
    if (wrap) {
      loadTemp(1, failValueTemp_);
      helperCallSymbol("__zcp3_fail_wrap");
      storeTemp(failValueTemp_, 0);
    }
    emitAllCleanups();
    if (!noObjectChain && !currentCtorBase_.empty() && currentFn_ != nullptr && !currentFn_->params.empty()) {
      const Function* baseDtor = findDtor(currentCtorBase_);
      if (baseDtor != nullptr) {
        const int thisSlot = currentFn_->params[0].slot;
        if (thisSlot >= 0) {
          loadSlot(1, thisSlot);
          const int idx = static_cast<int>(&*baseDtor - unit_.functions.data());
          if (idx >= 0) emitSymbolCall(62, functionSymbol(idx), 12);
        }
      }
    }
    emitConst(0, 0);
    loadTemp(1, failValueTemp_);
    emitEpilogue();
    return;
  }
  loadTemp(0, failValueTemp_);
  emitLoad(9, 0, 8, 8);
  emitConst(10, 0);
  emitRegOp(op::kSub, 0, 10, 9);
  Zcp3Instruction halt{};
  halt.opcode = op::kHalt;
  addInst(halt);
}

void Generator::emitFailCheckFromR1(bool wrap, bool noObjectChain) {
  const int ok = newLabel();
  emitConst(9, 0);
  emitRegOp(op::kEq, 9, 1, 9);
  emitBranchIfNonZero(9, ok);
  emitMov(0, 1);
  emitFailureRoute(wrap, noObjectChain);
  bindLabel(ok);
}

void Generator::compileBreak() {
  if (loops_.empty()) failAt("break is not inside a supported loop or switch");
  const LoopTarget& target = loops_.back();
  emitCleanupsAbove(target.scopeDepth);
  emitJump(target.breakLabel);
}

void Generator::compileContinue() {
  const LoopTarget* target = nullptr;
  for (auto it = loops_.rbegin(); it != loops_.rend(); ++it) {
    if (it->isLoop) {
      target = &*it;
      break;
    }
  }
  if (target == nullptr) failAt("continue is not inside a supported loop");
  emitCleanupsAbove(target->scopeDepth);
  emitJump(target->continueLabel);
}

void Generator::compileGoto(const Stmt& stmt) {
  const auto found = gotoLabels_.find(stmt.name);
  if (found == gotoLabels_.end()) failAt("goto target '" + stmt.name + "' is not defined");
  emitJump(found->second);
}

void Generator::compileLabel(const Stmt& stmt) {
  auto found = gotoLabels_.find(stmt.name);
  if (found == gotoLabels_.end()) {
    const int label = newLabel();
    gotoLabels_.emplace(stmt.name, label);
    bindLabel(label);
    return;
  }
  bindLabel(found->second);
}

}  // namespace zcp3
}  // namespace obr
