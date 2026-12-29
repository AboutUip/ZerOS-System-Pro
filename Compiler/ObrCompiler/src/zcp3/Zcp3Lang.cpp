#include "Zcp3Generator.hpp"

#include "../Diagnostic.hpp"
#include "../type/Type.hpp"

#include <algorithm>
#include <cstdint>
#include <string>
#include <vector>

namespace obr {
namespace zcp3 {

const ClassDecl* Generator::classDecl(const std::string& name) const {
  for (const ClassDecl& decl : unit_.classes) {
    if (decl.name == name) return &decl;
  }
  return nullptr;
}

const InterfaceDecl* Generator::interfaceDecl(const std::string& name) const {
  for (const InterfaceDecl& decl : unit_.interfaces) {
    if (decl.name == name) return &decl;
  }
  return nullptr;
}

bool Generator::classImplements(const std::string& className, const std::string& interfaceName) const {
  const ClassDecl* decl = classDecl(className);
  while (decl != nullptr) {
    for (const std::string& item : decl->interfaces) {
      if (item == interfaceName) return true;
    }
    if (decl->base.empty()) return false;
    decl = classDecl(decl->base);
  }
  return false;
}

bool Generator::classDerivesFrom(const std::string& child, const std::string& parent) const {
  if (child.empty() || parent.empty() || child == parent) return false;
  const ClassDecl* decl = classDecl(child);
  while (decl != nullptr) {
    if (decl->base == parent) return true;
    if (decl->base.empty()) return false;
    decl = classDecl(decl->base);
  }
  return false;
}

int Generator::findMethodIndex(const std::string& className, const Function& method) const {
  const std::string wanted = shortFunctionName(method.name);
  const ClassDecl* decl = classDecl(className);
  while (decl != nullptr) {
    for (std::size_t index = 0; index < unit_.functions.size(); index += 1) {
      const Function& fn = unit_.functions[index];
      if (fn.owner != decl->name) continue;
      if (shortFunctionName(fn.name) != wanted) continue;
      if (fn.params.size() != method.params.size() + 1) continue;
      if (fn.ret != method.ret || fn.retName != method.retName || fn.retPointee != method.retPointee
        || effectivePtrDepth(fn.ret, fn.retPtrDepth) != effectivePtrDepth(method.ret, method.retPtrDepth)
        || fn.retConstPointee != method.retConstPointee || fn.retVolatilePointee != method.retVolatilePointee) continue;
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
    decl = classDecl(decl->base);
  }
  return -1;
}

const Function* Generator::findDtor(const std::string& className) const {
  std::string cursor = className;
  while (!cursor.empty()) {
    for (const Function& fn : unit_.functions) {
      if (fn.destruct && fn.owner == cursor) return &fn;
    }
    const ClassDecl* decl = classDecl(cursor);
    cursor = decl == nullptr ? std::string() : decl->base;
  }
  return nullptr;
}

int Generator::classId(const std::string& name) const {
  const ClassDecl* decl = classDecl(name);
  return decl == nullptr ? 0 : decl->id;
}

bool Generator::isConstructor(const Function& fn) const {
  return !fn.owner.empty() && shortFunctionName(fn.name) == fn.owner;
}

void Generator::emitDtorDispatch(int objectTemp, const std::string& typeName, bool isInterface) {
  std::vector<std::pair<int, int>> targets;
  for (const ClassDecl& decl : unit_.classes) {
    if (decl.id <= 0) continue;
    bool match = false;
    if (isInterface) {
      match = classImplements(decl.name, typeName);
    } else {
      match = decl.name == typeName || classDerivesFrom(decl.name, typeName);
    }
    if (!match) continue;
    const Function* chosen = findDtor(decl.name);
    if (chosen == nullptr) continue;
    int fnIndex = -1;
    for (std::size_t index = 0; index < unit_.functions.size(); index += 1) {
      if (&unit_.functions[index] == chosen) {
        fnIndex = static_cast<int>(index);
        break;
      }
    }
    if (fnIndex < 0) continue;
    targets.push_back({decl.id, fnIndex});
  }
  if (targets.empty()) return;
  const int done = newLabel();
  loadTemp(10, objectTemp);
  emitBranchIfZero(10, done);
  loadTemp(10, objectTemp);
  emitLoad(11, 10, 8, 0);
  for (const auto& target : targets) {
    const int next = newLabel();
    emitConst(12, static_cast<uint64_t>(target.first));
    emitRegOp(op::kEq, 13, 11, 12);
    emitBranchIfZero(13, next);
    loadTemp(1, objectTemp);
    emitSymbolCall(62, functionSymbol(target.second), 12);
    emitJump(done);
    bindLabel(next);
  }
  bindLabel(done);
}

void Generator::emitDtorCleanup(const CleanupEntry& entry) {
  if (entry.slot < 0) return;
  const std::size_t base = nextTemp_;
  const std::size_t objTemp = reserveTemp();
  loadSlot(10, entry.slot);
  storeTemp(objTemp, 10);
  emitDtorDispatch(static_cast<int>(objTemp), entry.typeName, entry.isInterface);
  nextTemp_ = base;
}

void Generator::emitClassNew(const Expr& expr) {
  const ClassDecl* decl = classDecl(expr.text);
  if (decl == nullptr) failAt("class new references unknown class '" + expr.text + "'");
  const Function* ctor = nullptr;
  if (expr.integer >= 0) {
    if (static_cast<std::size_t>(expr.integer) >= unit_.functions.size()) {
      failAt("class constructor index is out of range");
    }
    ctor = &unit_.functions[static_cast<std::size_t>(expr.integer)];
  }
  const int words = decl->headerWords + static_cast<int>(decl->fields.size());
  const int allocated = words < 1 ? 1 : words;
  const int bytes = allocated * 8;
  const std::size_t base = nextTemp_;
  const std::size_t objTemp = reserveTemp();
  emitConst(1, static_cast<uint64_t>(bytes));
  helperCallSymbol("__zcp3_alloc");
  storeTemp(objTemp, 0);
  loadTemp(10, objTemp);
  emitZeroBytes(10, static_cast<uint64_t>(bytes));
  if (decl->headerWords > 0 && decl->id > 0) {
    loadTemp(9, objTemp);
    emitConst(10, static_cast<uint64_t>(decl->id));
    emitStore(9, 10, 8, 0);
  }
  if (ctor != nullptr) {
    if (ctor->imported) failAt("class constructor '" + ctor->name + "' cannot be imported");
    if (expr.kids.size() + 1 != ctor->params.size()) {
      failAt("constructor argument count mismatch for '" + ctor->name + "'");
    }
    for (std::size_t index = 1; index < ctor->params.size(); index += 1) {
      const Param& param = ctor->params[index];
      if (!supportedType(param.type, param.typeName)) {
        failAt("constructor parameter '" + param.name + "' has an unsupported type");
      }
    }
    std::vector<std::size_t> wordSlots;
    for (std::size_t index = 0; index < expr.kids.size(); index += 1) {
      const Param& param = ctor->params[index + 1];
      const Expr& argument = expr.kids[index];
      if (param.mode != ParamMode::None) {
        compileAddress(argument);
        const std::size_t slot = reserveTemp();
        storeTemp(slot, 0);
        wordSlots.push_back(slot);
        continue;
      }
      if (aggregateType(param.type)) {
        const int paramWords = valueWords(param.type, param.typeName);
        const std::size_t srcTemp = reserveTemp();
        if (longDoubleType(param.type)) compileLongDoubleSource(argument);
        else compileAggregateSource(argument, paramWords * 8);
        storeTemp(srcTemp, 0);
        for (int word = 0; word < paramWords; word += 1) {
          const std::size_t slot = reserveTemp();
          loadTemp(9, srcTemp);
          emitLoad(10, 9, 8, static_cast<int64_t>(word) * 8);
          storeTemp(slot, 10);
          wordSlots.push_back(slot);
        }
        continue;
      }
      compileExpr(argument);
      emitConvertValue(argument.type, param.type);
      const std::size_t slot = reserveTemp();
      storeTemp(slot, 0);
      wordSlots.push_back(slot);
    }
    std::vector<std::size_t> callWords;
    callWords.reserve(wordSlots.size() + 1);
    callWords.push_back(objTemp);
    callWords.insert(callWords.end(), wordSlots.begin(), wordSlots.end());
    const std::size_t ctorIndex = static_cast<std::size_t>(expr.integer);
    emitInvokeWithWords(functionSymbol(static_cast<int>(ctorIndex)), callWords);
    if (ctor->fails) emitFailCheckFromR1(true);
  }
  loadTemp(0, objTemp);
  nextTemp_ = base;
}

void Generator::emitDispatch(const Expr& expr) {
  if (expr.kids.empty()) failAt("dispatch expression is missing its receiver");
  if (expr.kind == Expr::Kind::VirtualCall) {
    emitVirtualCall(expr);
  } else {
    emitDispatchCall(expr, expr.text, static_cast<int>(expr.integer));
  }
}

void Generator::emitVirtualCall(const Expr& expr) {
  if (expr.integer < 0 || static_cast<std::size_t>(expr.integer) >= unit_.functions.size()) {
    failAt("virtual call target is out of range");
  }
  const Function& target = unit_.functions[static_cast<std::size_t>(expr.integer)];
  if (target.params.empty()) failAt("virtual method has no receiver parameter");
  const std::string receiverClass = expr.kids[0].typeName;
  if (classDecl(receiverClass) == nullptr) failAt("virtual call receiver has no class type");
  Function sig = target;
  sig.params.erase(sig.params.begin());
  if (sig.params.size() + 1 != expr.kids.size()) {
    failAt("virtual call argument count mismatch");
  }
  std::vector<std::pair<int, int>> candidates;
  for (std::size_t index = 0; index < unit_.classes.size(); index += 1) {
    const ClassDecl& decl = unit_.classes[index];
    if (decl.name != receiverClass && !classDerivesFrom(decl.name, receiverClass)) continue;
    if (decl.id <= 0) continue;
    const int method = findMethodIndex(decl.name, sig);
    if (method < 0) continue;
    candidates.push_back({decl.id, method});
  }
  if (candidates.empty()) {
    failAt("virtual method has no dispatchable implementation for class '" + receiverClass + "'");
  }
  std::size_t wordCount = 1 + (aggregateType(target.ret) ? 1u : 0u);
  for (const Param& param : sig.params) {
    if (!supportedType(param.type, param.typeName)) {
      failAt("virtual call parameter type is not supported by the zcp3 subset");
    }
    wordCount += param.mode != ParamMode::None ? 1u
                                               : static_cast<std::size_t>(valueWords(param.type, param.typeName));
  }
  const std::size_t base = nextTemp_;
  const std::size_t objTemp = reserveTemp();
  std::vector<std::size_t> paramWords;
  compileExpr(expr.kids[0]);
  storeTemp(objTemp, 0);
  for (std::size_t index = 1; index < expr.kids.size(); index += 1) {
    const Param& param = sig.params[index - 1];
    const Expr& argument = expr.kids[index];
    if (param.mode != ParamMode::None) {
      compileAddress(argument);
      const std::size_t temp = reserveTemp();
      storeTemp(temp, 0);
      paramWords.push_back(temp);
    } else if (aggregateType(param.type)) {
      const int words = valueWords(param.type, param.typeName);
      const std::size_t srcTemp = reserveTemp();
      if (longDoubleType(param.type)) compileLongDoubleSource(argument);
      else compileAggregateSource(argument, words * 8);
      storeTemp(srcTemp, 0);
      for (int word = 0; word < words; word += 1) {
        const std::size_t slot = reserveTemp();
        loadTemp(9, srcTemp);
        emitLoad(10, 9, 8, static_cast<int64_t>(word) * 8);
        storeTemp(slot, 10);
        paramWords.push_back(slot);
      }
    } else {
      compileExpr(argument);
      emitConvertValue(argument.type, param.type);
      const std::size_t temp = reserveTemp();
      storeTemp(temp, 0);
      paramWords.push_back(temp);
    }
  }
  std::size_t destTemp = 0;
  const std::size_t retWords = aggregateType(target.ret) ? static_cast<std::size_t>(valueWords(target.ret, target.retName)) : 0;
  const std::size_t firstRetTemp = retWords > 0 ? reserveTempBlock(retWords) : 0;
  if (aggregateType(target.ret)) {
    destTemp = reserveTemp();
    emitMov(0, 63);
    const uint64_t offset = tempOffset(firstRetTemp);
    if (offset != 0) {
      emitConst(9, offset);
      emitRegOp(op::kAdd, 0, 0, 9);
    }
    storeTemp(destTemp, 0);
  }
  const std::size_t resultTemp = target.ret != TypeKind::Void && !aggregateType(target.ret) ? reserveTemp() : 0;
  std::vector<std::size_t> callWords;
  if (aggregateType(target.ret)) callWords.push_back(destTemp);
  callWords.push_back(objTemp);
  callWords.insert(callWords.end(), paramWords.begin(), paramWords.end());
  const int done = newLabel();
  for (const auto& candidate : candidates) {
    const int next = newLabel();
    loadTemp(9, objTemp);
    emitBranchIfZero(9, done);
    loadTemp(9, objTemp);
    emitLoad(10, 9, 8, 0);
    emitConst(11, static_cast<uint64_t>(candidate.first));
    emitRegOp(op::kEq, 12, 10, 11);
    emitBranchIfZero(12, next);
    const Function& fn = unit_.functions[static_cast<std::size_t>(candidate.second)];
    emitInvokeWithWords(functionSymbol(candidate.second), callWords);
    if (fn.fails) emitFailCheckFromR1(true);
    if (resultTemp != 0) storeTemp(resultTemp, 0);
    emitJump(done);
    bindLabel(next);
  }
  emitHaltMinusOne();
  bindLabel(done);
  if (target.ret == TypeKind::Void) {
    emitConst(0, 0);
  } else if (aggregateType(target.ret)) {
    emitMov(0, 63);
    const uint64_t offset = tempOffset(firstRetTemp);
    if (offset != 0) {
      emitConst(9, offset);
      emitRegOp(op::kAdd, 0, 0, 9);
    }
  } else {
    loadTemp(0, resultTemp);
  }
  nextTemp_ = base;
}

void Generator::emitDispatchCall(const Expr& expr, const std::string& ifaceName, int methodIndex) {
  const InterfaceDecl* iface = interfaceDecl(ifaceName);
  if (iface == nullptr) failAt("unknown interface '" + ifaceName + "'");
  if (methodIndex < 0 || static_cast<std::size_t>(methodIndex) >= iface->methods.size()) {
    failAt("interface method index is out of range");
  }
  const Function& method = iface->methods[static_cast<std::size_t>(methodIndex)];
  if (method.params.size() + 1 != expr.kids.size()) {
    failAt("interface call argument count mismatch");
  }
  std::vector<std::pair<int, int>> candidates;
  for (const ClassDecl& decl : unit_.classes) {
    if (decl.id <= 0) continue;
    if (!classImplements(decl.name, ifaceName)) continue;
    const int index = findMethodIndex(decl.name, method);
    if (index < 0) continue;
    candidates.push_back({decl.id, index});
  }
  if (candidates.empty()) {
    failAt("interface '" + ifaceName + "' has no implementing class for dispatch");
  }
  std::size_t wordCount = 1 + (aggregateType(method.ret) ? 1u : 0u);
  for (const Param& param : method.params) {
    if (!supportedType(param.type, param.typeName)) {
      failAt("interface call parameter type is not supported by the zcp3 subset");
    }
    wordCount += param.mode != ParamMode::None ? 1u
                                               : static_cast<std::size_t>(valueWords(param.type, param.typeName));
  }
  const std::size_t base = nextTemp_;
  const std::size_t objTemp = reserveTemp();
  std::vector<std::size_t> paramWords;
  compileExpr(expr.kids[0]);
  storeTemp(objTemp, 0);
  for (std::size_t index = 1; index < expr.kids.size(); index += 1) {
    const Param& param = method.params[index - 1];
    const Expr& argument = expr.kids[index];
    if (param.mode != ParamMode::None) {
      compileAddress(argument);
      const std::size_t temp = reserveTemp();
      storeTemp(temp, 0);
      paramWords.push_back(temp);
    } else if (aggregateType(param.type)) {
      const int words = valueWords(param.type, param.typeName);
      const std::size_t srcTemp = reserveTemp();
      if (longDoubleType(param.type)) compileLongDoubleSource(argument);
      else compileAggregateSource(argument, words * 8);
      storeTemp(srcTemp, 0);
      for (int word = 0; word < words; word += 1) {
        const std::size_t slot = reserveTemp();
        loadTemp(9, srcTemp);
        emitLoad(10, 9, 8, static_cast<int64_t>(word) * 8);
        storeTemp(slot, 10);
        paramWords.push_back(slot);
      }
    } else {
      compileExpr(argument);
      emitConvertValue(argument.type, param.type);
      const std::size_t temp = reserveTemp();
      storeTemp(temp, 0);
      paramWords.push_back(temp);
    }
  }
  std::size_t destTemp = 0;
  const std::size_t retWords = aggregateType(method.ret) ? static_cast<std::size_t>(valueWords(method.ret, method.retName)) : 0;
  const std::size_t firstRetTemp = retWords > 0 ? reserveTempBlock(retWords) : 0;
  if (aggregateType(method.ret)) {
    destTemp = reserveTemp();
    emitMov(0, 63);
    const uint64_t offset = tempOffset(firstRetTemp);
    if (offset != 0) {
      emitConst(9, offset);
      emitRegOp(op::kAdd, 0, 0, 9);
    }
    storeTemp(destTemp, 0);
  }
  const std::size_t resultTemp = method.ret != TypeKind::Void && !aggregateType(method.ret) ? reserveTemp() : 0;
  std::vector<std::size_t> callWords;
  if (aggregateType(method.ret)) callWords.push_back(destTemp);
  callWords.push_back(objTemp);
  callWords.insert(callWords.end(), paramWords.begin(), paramWords.end());
  const int done = newLabel();
  for (const auto& candidate : candidates) {
    const int next = newLabel();
    loadTemp(9, objTemp);
    emitBranchIfZero(9, done);
    loadTemp(9, objTemp);
    emitLoad(10, 9, 8, 0);
    emitConst(11, static_cast<uint64_t>(candidate.first));
    emitRegOp(op::kEq, 12, 10, 11);
    emitBranchIfZero(12, next);
    const Function& fn = unit_.functions[static_cast<std::size_t>(candidate.second)];
    emitInvokeWithWords(functionSymbol(candidate.second), callWords);
    if (fn.fails) emitFailCheckFromR1(true);
    if (resultTemp != 0) storeTemp(resultTemp, 0);
    emitJump(done);
    bindLabel(next);
  }
  emitHaltMinusOne();
  bindLabel(done);
  if (method.ret == TypeKind::Void) {
    emitConst(0, 0);
  } else if (aggregateType(method.ret)) {
    emitMov(0, 63);
    const uint64_t offset = tempOffset(firstRetTemp);
    if (offset != 0) {
      emitConst(9, offset);
      emitRegOp(op::kAdd, 0, 0, 9);
    }
  } else {
    loadTemp(0, resultTemp);
  }
  nextTemp_ = base;
}

void Generator::compileSpanCtor(const Expr& expr) {
  const std::size_t base = nextTemp_;
  const std::size_t block = reserveTempBlock(2);
  compileExpr(expr.kids[0]);
  normalizeType(TypeKind::Long);
  storeTemp(block, 0);
  compileExpr(expr.kids[1]);
  normalizeType(TypeKind::Long);
  storeTemp(block + 1, 0);
  emitMov(0, 63);
  const uint64_t offset = tempOffset(block);
  if (offset != 0) {
    emitConst(9, offset);
    emitRegOp(op::kAdd, 0, 0, 9);
  }
  nextTemp_ = base;
}

void Generator::compileSpanSub(const Expr& expr) {
  if (expr.kids.size() != 3) failAt("span sub requires object, start and count");
  const TypeKind elem = expr.pointee;
  const int stride = spanStrideBytes(elem, expr.typeName);
  const std::size_t base = nextTemp_;
  const std::size_t objTemp = reserveTemp();
  const std::size_t startTemp = reserveTemp();
  const std::size_t countTemp = reserveTemp();
  const std::size_t resultBlock = reserveTempBlock(2);
  compileExpr(expr.kids[0]);
  storeTemp(objTemp, 0);
  compileExpr(expr.kids[1]);
  normalizeType(TypeKind::Long);
  storeTemp(startTemp, 0);
  compileExpr(expr.kids[2]);
  normalizeType(TypeKind::Long);
  storeTemp(countTemp, 0);
  loadTemp(9, objTemp);
  emitCheckNotNull(9);
  loadTemp(9, objTemp);
  emitLoad(10, 9, 8, 0);  // data
  emitLoad(11, 9, 8, 8);  // len
  loadTemp(12, startTemp);
  loadTemp(13, countTemp);
  const int bad = newLabel();
  const int ok = newLabel();
  emitConst(14, 0);
  emitRegOp(op::kLt, 15, 12, 14);
  emitBranchIfNonZero(15, bad);
  emitRegOp(op::kLt, 15, 13, 14);
  emitBranchIfNonZero(15, bad);
  emitRegOp(op::kLt, 15, 11, 12);  // len < start
  emitBranchIfNonZero(15, bad);
  const int remOk = newLabel();
  emitRegOp(op::kSub, 14, 11, 12); // remaining
  emitRegOp(op::kUlt, 15, 14, 13); // remaining < count
  emitBranchIfZero(15, remOk);
  bindLabel(bad);
  emitConst(1, 1);
  emitConst(2, 0);
  helperCallSymbol("__zcp3_fail_make");
  emitFailureRoute(true);
  bindLabel(remOk);
  bindLabel(ok);
  loadTemp(12, startTemp);
  emitConst(14, static_cast<uint64_t>(stride));
  emitRegOp(op::kMul, 13, 12, 14);
  emitRegOp(op::kAdd, 10, 10, 13);
  storeTemp(resultBlock, 10);
  loadTemp(13, countTemp);
  storeTemp(resultBlock + 1, 13);
  emitMov(0, 63);
  const uint64_t offset = tempOffset(resultBlock);
  if (offset != 0) {
    emitConst(9, offset);
    emitRegOp(op::kAdd, 0, 0, 9);
  }
  nextTemp_ = base;
}

void Generator::compileSpanElementAddress(const Expr& expr) {
  if (expr.kids.size() < 2) failAt("span subscript has missing operands");
  const TypeKind elem = expr.type != TypeKind::None ? expr.type : expr.kids[0].pointee;
  const std::string elemName = expr.type != TypeKind::None ? expr.typeName : expr.kids[0].typeName;
  const int stride = spanStrideBytes(elem, elemName);
  const std::size_t base = nextTemp_;
  const std::size_t objTemp = reserveTemp();
  const std::size_t idxTemp = reserveTemp();
  compileExpr(expr.kids[0]);
  storeTemp(objTemp, 0);
  compileExpr(expr.kids[1]);
  normalizeType(TypeKind::Long);
  storeTemp(idxTemp, 0);
  loadTemp(9, objTemp);
  emitCheckNotNull(9);
  loadTemp(9, objTemp);
  emitLoad(10, 9, 8, 0);
  emitLoad(11, 9, 8, 8);
  loadTemp(12, idxTemp);
  const int bad = newLabel();
  const int ok = newLabel();
  emitConst(13, 0);
  emitRegOp(op::kLt, 14, 12, 13);
  emitBranchIfNonZero(14, bad);
  /* 有符号比较同时挡住负 count（空/非法切片所有下标都越界）。 */
  emitRegOp(op::kLt, 14, 12, 11);
  emitBranchIfNonZero(14, ok);
  bindLabel(bad);
  emitConst(1, 1);
  emitConst(2, 0);
  helperCallSymbol("__zcp3_fail_make");
  emitFailureRoute(true);
  bindLabel(ok);
  loadTemp(9, objTemp);
  emitLoad(10, 9, 8, 0);
  loadTemp(11, idxTemp);
  emitConst(12, static_cast<uint64_t>(stride));
  emitRegOp(op::kMul, 13, 11, 12);
  emitRegOp(op::kAdd, 0, 10, 13);
  nextTemp_ = base;
}

/* 方向 A：a[i] 元素地址（带越界检查 code=1），步长 = 元素真实布局字节宽度。 */
void Generator::compileFixedArrayElementAddress(const Expr& expr) {
  if (expr.kids.size() < 2) failAt("fixed array subscript has missing operands");
  const Expr& arrayExpr = expr.kids[0];
  long long count = 0;
  {
    std::string elem;
    if (!splitFixedArrayText(arrayExpr.typeName, elem, count)) {
      failAt("fixed array subscript requires array[T, N]");
    }
  }
  const int stride = layoutValueBytes(expr.type, expr.typeName);
  const std::size_t base = nextTemp_;
  const std::size_t addrTemp = reserveTemp();
  const std::size_t idxTemp = reserveTemp();
  compileAddress(arrayExpr);
  storeTemp(addrTemp, 0);
  compileExpr(expr.kids[1]);
  normalizeType(expr.kids[1].type);
  storeTemp(idxTemp, 0);
  loadTemp(12, idxTemp);
  emitConst(11, static_cast<uint64_t>(count));
  emitBoundsRoute(12, 11);
  loadTemp(9, addrTemp);
  loadTemp(10, idxTemp);
  if (stride != 1) {
    emitConst(11, static_cast<uint64_t>(stride));
    emitRegOp(op::kMul, 10, 10, 11);
  }
  emitRegOp(op::kAdd, 0, 9, 10);
  nextTemp_ = base;
}

static int collectionKeyMode(TypeKind key) {
  if (key == TypeKind::String) return 1;
  if (key == TypeKind::Float || key == TypeKind::Double) return 2;
  if (key == TypeKind::Float32) return 3;
  return 0;
}

void Generator::emitMapGetValue(const Expr& mapExpr, const Expr& keyExpr) {
  const int mode = collectionKeyMode(mapExpr.pointee);
  const std::size_t base = nextTemp_;
  const std::size_t keyTemp = reserveTemp();
  const std::size_t objTemp = reserveTemp();
  compileExpr(keyExpr);
  if (mapExpr.pointee == TypeKind::String) {
    // pointer value
  } else if (floatingType(mapExpr.pointee)) {
    emitConvertValue(keyExpr.type, mapExpr.pointee);
  } else {
    emitConvertValue(keyExpr.type, mapExpr.pointee);
  }
  storeTemp(keyTemp, 0);
  compileExpr(mapExpr);
  storeTemp(objTemp, 0);
  loadTemp(9, objTemp);
  emitCheckNotNull(9);
  loadTemp(1, objTemp);
  loadTemp(2, keyTemp);
  emitConst(4, static_cast<uint64_t>(mode));
  helperCallSymbol("__zcp3_map_get");
  const int found = newLabel();
  const int ok = newLabel();
  emitBranchIfNonZero(1, ok);
  emitConst(1, 3);
  emitConst(2, 0);
  helperCallSymbol("__zcp3_fail_make");
  emitFailureRoute(true);
  bindLabel(found);
  bindLabel(ok);
  (void)found;
  nextTemp_ = base;
}

void Generator::emitMapPutValue(const Expr& valueExpr, const Expr& keyExpr, const Expr& mapExpr,
                                TypeKind valueType, const std::string& valueTypeName) {
  const TypeKind keyType = mapExpr.pointee;
  const int mode = collectionKeyMode(keyType);
  const std::size_t base = nextTemp_;
  const std::size_t valueTemp = reserveTemp();
  const std::size_t keyTemp = reserveTemp();
  const std::size_t objTemp = reserveTemp();
  if (aggregateType(valueType)) {
    const int bytes = aggregateTypeBytes(valueType, valueTypeName);
    if (bytes <= 0) failAt("map aggregate value has no size");
    const std::size_t srcTemp = reserveTemp();
    if (longDoubleType(valueType)) compileLongDoubleSource(valueExpr);
    else compileAggregateSource(valueExpr, bytes);
    storeTemp(srcTemp, 0);
    emitConst(1, static_cast<uint64_t>(bytes));
    helperCallSymbol("__zcp3_alloc");
    storeTemp(valueTemp, 0);
    loadTemp(10, valueTemp);
    loadTemp(11, srcTemp);
    emitCopyBytes(10, 11, static_cast<uint64_t>(bytes));
  } else {
    compileExpr(valueExpr);
    emitConvertValue(valueExpr.type, valueType);
    storeTemp(valueTemp, 0);
  }
  compileExpr(keyExpr);
  if (keyType == TypeKind::String) {
    // pointer value
  } else {
    emitConvertValue(keyExpr.type, keyType);
  }
  storeTemp(keyTemp, 0);
  compileExpr(mapExpr);
  storeTemp(objTemp, 0);
  loadTemp(9, objTemp);
  emitCheckNotNull(9);
  loadTemp(1, objTemp);
  loadTemp(2, keyTemp);
  loadTemp(3, valueTemp);
  emitConst(4, static_cast<uint64_t>(mode));
  helperCallSymbol("__zcp3_map_put");
  loadTemp(0, valueTemp);
  nextTemp_ = base;
}

void Generator::compileMapSubscript(const Expr& expr, const Expr* value) {
  if (value == nullptr) {
    emitMapGetValue(expr.kids[0], expr.kids[1]);
    return;
  }
  const Expr& map = expr.kids[0];
  emitMapPutValue(*value, expr.kids[1], map, map.alt, map.altName);
}

void Generator::compileCollectionCall(const Expr& expr, int code) {
  const Expr& object = expr.kids[0];
  const bool isMap = object.type == TypeKind::Map;
  if (!isMap && object.type != TypeKind::Set) {
    failAt("collection operation requires set or map");
  }
  if (aggregateType(object.pointee)) {
    failAt("collection key cannot be an aggregate");
  }
  const int mode = collectionKeyMode(object.pointee);
  auto evalKey = [&](const Expr& keyExpr, std::size_t temp) {
    compileExpr(keyExpr);
    if (object.pointee == TypeKind::String) {
      // pointer value
    } else {
      emitConvertValue(keyExpr.type, object.pointee);
    }
    storeTemp(temp, 0);
  };
  if (code == -24) {
    if (expr.kids.size() != 3) failAt("map put requires map, key and value");
    emitMapPutValue(expr.kids[2], expr.kids[1], object, object.alt, object.altName);
    emitConst(0, 0);
    return;
  }
  if (code == -26) {
    if (!isMap) failAt("get is only available on map");
    if (expr.kids.size() != 2) failAt("map get requires map and key");
    emitMapGetValue(object, expr.kids[1]);
    if (!aggregateType(expr.type)) normalizeType(expr.type);
    return;
  }
  if (code == -22 || code == -23 || code == -25) {
    if (expr.kids.size() != 2) failAt("collection operation requires object and key");
    if (code == -23 && isMap) failAt("add is only available on set");
    const std::size_t base = nextTemp_;
    const std::size_t keyTemp = reserveTemp();
    const std::size_t objTemp = reserveTemp();
    evalKey(expr.kids[1], keyTemp);
    compileExpr(object);
    storeTemp(objTemp, 0);
    loadTemp(9, objTemp);
    emitCheckNotNull(9);
    loadTemp(1, objTemp);
    loadTemp(2, keyTemp);
    emitConst(4, static_cast<uint64_t>(mode));
    if (code == -22) {
      if (isMap) {
        helperCallSymbol("__zcp3_map_get");
        emitMov(0, 1);
      } else {
        helperCallSymbol("__zcp3_set_has");
      }
      normalizeType(TypeKind::Boolean);
    } else if (code == -23) {
      helperCallSymbol("__zcp3_set_add");
      emitConst(0, 0);
    } else {
      helperCallSymbol(isMap ? "__zcp3_map_remove" : "__zcp3_set_remove");
      emitConst(0, 0);
    }
    nextTemp_ = base;
    return;
  }
  failAt("unsupported collection operation");
}

}  // namespace zcp3
}  // namespace obr
