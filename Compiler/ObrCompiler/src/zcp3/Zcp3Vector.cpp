#include "Zcp3Generator.hpp"

#include "../Diagnostic.hpp"
#include "../type/Type.hpp"

#include <cstdint>
#include <string>

namespace obr {
namespace zcp3 {

namespace {

TypeKind vectorElementKind(const std::string& elem) {
  if (elem == "byte") return TypeKind::Byte;
  if (elem == "boolean") return TypeKind::Boolean;
  if (elem == "short") return TypeKind::Short;
  if (elem == "ushort") return TypeKind::UShort;
  if (elem == "int") return TypeKind::Int;
  if (elem == "uint") return TypeKind::UInt;
  if (elem == "long" || elem == "isize") return TypeKind::Long;
  if (elem == "ulong" || elem == "usize") return TypeKind::ULong;
  if (elem == "char") return TypeKind::Char;
  if (elem == "float32") return TypeKind::Float32;
  if (elem == "float") return TypeKind::Float;
  if (elem == "double") return TypeKind::Double;
  return TypeKind::None;
}

int vectorElementStride(const std::string& elem) {
  if (elem == "byte" || elem == "boolean") return 1;
  if (elem == "short" || elem == "ushort") return 2;
  if (elem == "int" || elem == "char" || elem == "uint" || elem == "float32") return 4;
  if (elem == "long" || elem == "ulong" || elem == "float" || elem == "double"
    || elem == "isize" || elem == "usize") return 8;
  return 0;
}

Tok vectorCompoundOperator(Tok op) {
  if (op == Tok::PlusEq) return Tok::Plus;
  if (op == Tok::MinusEq) return Tok::Minus;
  if (op == Tok::StarEq) return Tok::Star;
  if (op == Tok::SlashEq) return Tok::Slash;
  return Tok::End;
}

}  // namespace

TypeKind Generator::vectorElemKindOf(const std::string& typeName) const {
  std::string elem;
  long long count = 0;
  if (!splitVectorTypeText(typeName, elem, count)) failAt("vector type is malformed: " + typeName);
  const TypeKind kind = vectorElementKind(elem);
  if (kind == TypeKind::None) failAt("vector element type is not supported: " + elem);
  return kind;
}

int Generator::vectorStrideOf(const std::string& typeName) const {
  std::string elem;
  long long count = 0;
  if (!splitVectorTypeText(typeName, elem, count)) failAt("vector type is malformed: " + typeName);
  const int stride = vectorElementStride(elem);
  if (stride <= 0) failAt("vector element type has no stable stride: " + elem);
  return stride;
}

long long Generator::vectorLengthOf(const std::string& typeName) const {
  std::string elem;
  long long count = 0;
  if (!splitVectorTypeText(typeName, elem, count)) failAt("vector type is malformed: " + typeName);
  return count;
}

int Generator::vectorWordsOf(const std::string& typeName) const {
  const long long count = vectorLengthOf(typeName);
  const int stride = vectorStrideOf(typeName);
  if (count > 0 && stride > 0 && count > 9223372036854775807LL / stride) {
    failAt("vector byte size overflows");
  }
  const long long total = count * stride;
  const long long words = (total + 7) / 8;
  if (words < 1 || words > 2147483647LL) failAt("vector size exceeds compiler limit");
  return static_cast<int>(words);
}

void Generator::compileVectorCtor(const Expr& expr) {
  const std::string desc = expr.typeName;
  const TypeKind elem = vectorElemKindOf(desc);
  const long long count = vectorLengthOf(desc);
  const int stride = vectorStrideOf(desc);
  const int bytes = vectorWordsOf(desc) * 8;
  if (expr.kids.empty()) failAt("vector constructor needs operands");
  const bool broadcast = expr.kids.size() == 1;
  if (!broadcast && static_cast<long long>(expr.kids.size()) != count) {
    failAt("vector constructor argument count does not match vector length");
  }
  const std::size_t base = nextTemp_;
  const std::size_t words = static_cast<std::size_t>((bytes + 7) / 8);
  const std::size_t block = reserveTempBlock(words);
  const std::size_t dstTemp = reserveTemp();
  emitMov(0, 63);
  const uint64_t blockOffset = tempOffset(block);
  if (blockOffset != 0) {
    emitConst(9, blockOffset);
    emitRegOp(op::kAdd, 0, 0, 9);
  }
  storeTemp(dstTemp, 0);
  loadTemp(10, dstTemp);
  emitZeroBytes(10, static_cast<uint64_t>(bytes));
  if (broadcast) {
    const std::size_t valueTemp = reserveTemp();
    compileExpr(expr.kids[0]);
    emitConvertValue(expr.kids[0].type, elem);
    storeTemp(valueTemp, 0);
    for (long long lane = 0; lane < count; lane += 1) {
      loadTemp(10, dstTemp);
      loadTemp(0, valueTemp);
      emitStore(10, 0, typeWidth(elem), lane * stride);
    }
  } else {
    for (long long lane = 0; lane < count; lane += 1) {
      const Expr& arg = expr.kids[static_cast<std::size_t>(lane)];
      compileExpr(arg);
      emitConvertValue(arg.type, elem);
      loadTemp(10, dstTemp);
      emitStore(10, 0, typeWidth(elem), lane * stride);
    }
  }
  loadTemp(0, dstTemp);
  nextTemp_ = base;
}

void Generator::compileVectorElementAddress(const Expr& expr) {
  if (expr.kids.size() < 2) failAt("vector subscript has missing operands");
  const Expr& arrayExpr = expr.kids[0];
  const long long count = vectorLengthOf(arrayExpr.typeName);
  const int stride = vectorStrideOf(arrayExpr.typeName);
  const std::size_t base = nextTemp_;
  const std::size_t addrTemp = reserveTemp();
  const std::size_t idxTemp = reserveTemp();
  if ((arrayExpr.kind == Expr::Kind::Binary && arrayExpr.op != Tok::LBracket)
    || (arrayExpr.kind == Expr::Kind::Unary && arrayExpr.op != Tok::Star)) {
    compileExpr(arrayExpr);
  } else {
    compileAddress(arrayExpr);
  }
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

void Generator::compileVectorCompare(const Expr& expr) {
  const TypeKind elem = vectorElemKindOf(expr.kids[0].typeName);
  const long long count = vectorLengthOf(expr.kids[0].typeName);
  const int stride = vectorStrideOf(expr.kids[0].typeName);
  const int bytes = vectorWordsOf(expr.kids[0].typeName) * 8;
  const std::size_t words = static_cast<std::size_t>((bytes + 7) / 8);
  const std::size_t base = nextTemp_;
  const std::size_t leftTemp = reserveTemp();
  const std::size_t rightTemp = reserveTemp();
  const std::size_t leftBlock = reserveTempBlock(words);
  const std::size_t rightBlock = reserveTempBlock(words);
  emitMov(0, 63);
  const uint64_t leftOff = tempOffset(leftBlock);
  if (leftOff != 0) {
    emitConst(9, leftOff);
    emitRegOp(op::kAdd, 0, 0, 9);
  }
  storeTemp(leftTemp, 0);
  compileAggregateSource(expr.kids[0], bytes);
  emitMov(11, 0);
  loadTemp(10, leftTemp);
  emitCopyBytes(10, 11, static_cast<uint64_t>(bytes));
  emitMov(0, 63);
  const uint64_t rightOff = tempOffset(rightBlock);
  if (rightOff != 0) {
    emitConst(9, rightOff);
    emitRegOp(op::kAdd, 0, 0, 9);
  }
  storeTemp(rightTemp, 0);
  compileAggregateSource(expr.kids[1], bytes);
  emitMov(11, 0);
  loadTemp(10, rightTemp);
  emitCopyBytes(10, 11, static_cast<uint64_t>(bytes));
  const int falseLabel = newLabel();
  const int doneLabel = newLabel();
  for (long long lane = 0; lane < count; lane += 1) {
    const int64_t off = lane * stride;
    loadTemp(10, rightTemp);
    emitLoad(0, 10, typeWidth(elem), off);
    normalizeType(elem);
    emitMov(11, 0);
    loadTemp(10, leftTemp);
    emitLoad(0, 10, typeWidth(elem), off);
    normalizeType(elem);
    emitMov(9, 0);
    emitMov(0, 11);
    emitBinaryOp(Tok::Eq, elem, elem, TypeKind::Boolean, 9, 0);
    emitBranchIfZero(0, falseLabel);
  }
  emitConst(0, 1);
  emitJump(doneLabel);
  bindLabel(falseLabel);
  emitConst(0, 0);
  bindLabel(doneLabel);
  if (expr.op == Tok::Ne) emitInvertTruth();
  nextTemp_ = base;
}

void Generator::compileVectorBinary(const Expr& expr) {
  if (expr.op == Tok::Eq || expr.op == Tok::Ne) {
    compileVectorCompare(expr);
    return;
  }
  const std::string desc = expr.kids[0].typeName;
  const TypeKind elem = vectorElemKindOf(desc);
  const long long count = vectorLengthOf(desc);
  const int stride = vectorStrideOf(desc);
  const int bytes = vectorWordsOf(desc) * 8;
  const std::size_t words = static_cast<std::size_t>((bytes + 7) / 8);
  const std::size_t base = nextTemp_;
  const std::size_t leftTemp = reserveTemp();
  const std::size_t rightTemp = reserveTemp();
  const std::size_t leftBlock = reserveTempBlock(words);
  const std::size_t rightBlock = reserveTempBlock(words);
  const std::size_t block = reserveTempBlock(words);
  const std::size_t dstTemp = reserveTemp();
  emitMov(0, 63);
  const uint64_t leftOff = tempOffset(leftBlock);
  if (leftOff != 0) {
    emitConst(9, leftOff);
    emitRegOp(op::kAdd, 0, 0, 9);
  }
  storeTemp(leftTemp, 0);
  compileAggregateSource(expr.kids[0], bytes);
  emitMov(11, 0);
  loadTemp(10, leftTemp);
  emitCopyBytes(10, 11, static_cast<uint64_t>(bytes));
  emitMov(0, 63);
  const uint64_t rightOff = tempOffset(rightBlock);
  if (rightOff != 0) {
    emitConst(9, rightOff);
    emitRegOp(op::kAdd, 0, 0, 9);
  }
  storeTemp(rightTemp, 0);
  compileAggregateSource(expr.kids[1], bytes);
  emitMov(11, 0);
  loadTemp(10, rightTemp);
  emitCopyBytes(10, 11, static_cast<uint64_t>(bytes));
  emitMov(0, 63);
  const uint64_t blockOffset = tempOffset(block);
  if (blockOffset != 0) {
    emitConst(9, blockOffset);
    emitRegOp(op::kAdd, 0, 0, 9);
  }
  storeTemp(dstTemp, 0);
  loadTemp(10, dstTemp);
  emitZeroBytes(10, static_cast<uint64_t>(bytes));
  int vectorSelector = -1;
  if (elem == TypeKind::Int || elem == TypeKind::UInt) {
    if (expr.op == Tok::Plus) vectorSelector = 0;
    else if (expr.op == Tok::Minus) vectorSelector = 1;
    else if (expr.op == Tok::Star) vectorSelector = 2;
    else if (expr.op == Tok::BitXor) vectorSelector = 3;
  }
  if (vectorSelector >= 0) {
    const std::size_t descA = reserveTempBlock(2);
    const std::size_t descB = reserveTempBlock(2);
    const std::size_t descC = reserveTempBlock(2);
    auto storeDescriptor = [&](std::size_t desc, std::size_t ptrTemp) {
      loadTemp(9, ptrTemp);
      emitStore(63, 9, 8, static_cast<int64_t>(tempOffset(desc)));
      emitConst(9, static_cast<uint64_t>(count));
      emitStore(63, 9, 8, static_cast<int64_t>(tempOffset(desc + 1)));
    };
    storeDescriptor(descA, leftTemp);
    storeDescriptor(descB, rightTemp);
    storeDescriptor(descC, dstTemp);
    emitMov(20, 63);
    emitConst(16, tempOffset(descA));
    emitRegOp(op::kAdd, 20, 20, 16);
    emitMov(21, 63);
    emitConst(16, tempOffset(descB));
    emitRegOp(op::kAdd, 21, 21, 16);
    emitMov(22, 63);
    emitConst(16, tempOffset(descC));
    emitRegOp(op::kAdd, 22, 22, 16);
    Zcp3Instruction inst{};
    inst.opcode = op::kVector;
    inst.D = 0;
    inst.A = 20;
    inst.B = 21;
    inst.C = 22;
    inst.I = static_cast<uint64_t>(vectorSelector);
    addInst(inst);
    loadTemp(0, dstTemp);
    nextTemp_ = base;
    return;
  }
  for (long long lane = 0; lane < count; lane += 1) {
    const int64_t off = lane * stride;
    loadTemp(10, rightTemp);
    emitLoad(0, 10, typeWidth(elem), off);
    normalizeType(elem);
    emitMov(11, 0);
    loadTemp(10, leftTemp);
    emitLoad(0, 10, typeWidth(elem), off);
    normalizeType(elem);
    emitMov(9, 0);
    emitMov(0, 11);
    emitBinaryOp(expr.op, elem, elem, elem, 9, 0);
    loadTemp(10, dstTemp);
    emitStore(10, 0, typeWidth(elem), off);
  }
  loadTemp(0, dstTemp);
  nextTemp_ = base;
}

void Generator::compileVectorUnary(const Expr& expr) {
  if (expr.kids.empty()) failAt("unary expression has no operand");
  const std::string desc = expr.kids[0].typeName;
  const TypeKind elem = vectorElemKindOf(desc);
  const long long count = vectorLengthOf(desc);
  const int stride = vectorStrideOf(desc);
  const int bytes = vectorWordsOf(desc) * 8;
  const std::size_t base = nextTemp_;
  const std::size_t srcTemp = reserveTemp();
  const std::size_t block = reserveTempBlock(static_cast<std::size_t>((bytes + 7) / 8));
  const std::size_t dstTemp = reserveTemp();
  compileAggregateSource(expr.kids[0], bytes);
  storeTemp(srcTemp, 0);
  emitMov(0, 63);
  const uint64_t blockOffset = tempOffset(block);
  if (blockOffset != 0) {
    emitConst(9, blockOffset);
    emitRegOp(op::kAdd, 0, 0, 9);
  }
  storeTemp(dstTemp, 0);
  loadTemp(10, dstTemp);
  emitZeroBytes(10, static_cast<uint64_t>(bytes));
  for (long long lane = 0; lane < count; lane += 1) {
    const int64_t off = lane * stride;
    loadTemp(10, srcTemp);
    emitLoad(0, 10, typeWidth(elem), off);
    normalizeType(elem);
    if (expr.op == Tok::Minus) {
      if (elem == TypeKind::Float32) {
        emitConst(9, 0x80000000ULL);
        emitRegOp(op::kXor, 0, 0, 9);
        normalizeType(TypeKind::Float32);
      } else if (floatingType(elem)) {
        emitRegOp(op::kFsub, 0, kZeroReg, 0);
      } else {
        emitRegOp(op::kSub, 0, kZeroReg, 0);
        narrowArithmetic(elem);
      }
    } else if (expr.op == Tok::BitNot) {
      emitConst(9, 0xffffffffffffffffULL);
      emitRegOp(op::kXor, 0, 0, 9);
      if (isUnsigned(elem)) narrowArithmetic(elem);
    }
    loadTemp(10, dstTemp);
    emitStore(10, 0, typeWidth(elem), off);
  }
  loadTemp(0, dstTemp);
  nextTemp_ = base;
}

void Generator::compileVectorCompoundAssign(const Expr& expr) {
  const Expr& lhs = expr.kids[0];
  const Expr& rhs = expr.kids[1];
  const Tok op = vectorCompoundOperator(expr.op);
  if (op == Tok::End) failAt("unsupported vector compound assignment operator");
  const std::string desc = lhs.typeName;
  const TypeKind elem = vectorElemKindOf(desc);
  const long long count = vectorLengthOf(desc);
  const int stride = vectorStrideOf(desc);
  const int bytes = vectorWordsOf(desc) * 8;
  const std::size_t base = nextTemp_;
  const auto location = captureCompoundLocation(lhs);
  const std::size_t oldBlock = reserveTempBlock(static_cast<std::size_t>(bytes / 8));
  emitMov(11, 0);
  emitConst(10, tempOffset(oldBlock));
  emitRegOp(op::kAdd, 10, 63, 10);
  emitCopyBytes(10, 11, static_cast<uint64_t>(bytes));
  const std::size_t rhsAddr = reserveTemp();
  const std::size_t block = reserveTempBlock(static_cast<std::size_t>((bytes + 7) / 8));
  const std::size_t dstTemp = reserveTemp();
  compileAggregateSource(rhs, bytes);
  storeTemp(rhsAddr, 0);
  emitMov(0, 63);
  const uint64_t blockOffset = tempOffset(block);
  if (blockOffset != 0) {
    emitConst(9, blockOffset);
    emitRegOp(op::kAdd, 0, 0, 9);
  }
  storeTemp(dstTemp, 0);
  loadTemp(10, dstTemp);
  emitZeroBytes(10, static_cast<uint64_t>(bytes));
  for (long long lane = 0; lane < count; lane += 1) {
    const int64_t off = lane * stride;
    loadTemp(10, rhsAddr);
    emitLoad(0, 10, typeWidth(elem), off);
    normalizeType(elem);
    emitMov(11, 0);
    emitLoad(0, 63, typeWidth(elem), static_cast<int64_t>(tempOffset(oldBlock)) + off);
    normalizeType(elem);
    emitMov(9, 0);
    emitMov(0, 11);
    emitBinaryOp(op, elem, elem, elem, 9, 0);
    loadTemp(10, dstTemp);
    emitStore(10, 0, typeWidth(elem), off);
  }
  loadCompoundAddress(location);
  emitMov(10, 0);
  loadTemp(11, dstTemp);
  emitCopyBytes(10, 11, static_cast<uint64_t>(bytes));
  emitMov(0, 10);
  nextTemp_ = base;
}

}  // namespace zcp3
}  // namespace obr
