#include "Zcp3Generator.hpp"

#include "../type/Type.hpp"

namespace obr {
namespace zcp3 {

void Generator::compileFixedCast(const Expr& expr) {
  if (expr.kids.size() != 1) failAt("cast has missing operand");
  const TypeKind source = expr.kids[0].type;
  const TypeKind target = expr.type;
  if (target == TypeKind::Fixed) {
    int toFrac = 0;
    if (!splitFixedTypeText(expr.typeName, toFrac)) failAt("fixed type is malformed: " + expr.typeName);
    if (source == TypeKind::Fixed) {
      int fromFrac = 0;
      if (!splitFixedTypeText(expr.kids[0].typeName, fromFrac)) {
        failAt("fixed type is malformed: " + expr.kids[0].typeName);
      }
      compileExpr(expr.kids[0]);
      emitMov(1, 0);
      emitConst(2, static_cast<uint64_t>(fromFrac));
      emitConst(3, static_cast<uint64_t>(toFrac));
      helperCallSymbol("__zcp3_fixed_rescale");
      return;
    }
    if (source == TypeKind::Float32) {
      compileExpr(expr.kids[0]);
      emitF32Op(op::kFloatToF64, 0, 0, 0);
      emitMov(1, 0);
      emitConst(2, static_cast<uint64_t>(toFrac));
      helperCallSymbol("__zcp3_fixed_from_f64");
      return;
    }
    if (source == TypeKind::Float || source == TypeKind::Double) {
      compileExpr(expr.kids[0]);
      emitMov(1, 0);
      emitConst(2, static_cast<uint64_t>(toFrac));
      helperCallSymbol("__zcp3_fixed_from_f64");
      return;
    }
    if (source == TypeKind::LongDouble) {
      compileLongDoubleSource(expr.kids[0]);
      emitMov(1, 0);
      emitConst(2, static_cast<uint64_t>(toFrac));
      helperCallSymbol("__zcp3_fixed_from_f128");
      return;
    }
    compileExpr(expr.kids[0]);
    normalizeType(source);
    if (toFrac > 0) {
      emitConst(9, static_cast<uint64_t>(toFrac));
      emitRegOp(op::kShl, 0, 0, 9);
    }
    return;
  }
  int fromFrac = 0;
  if (!splitFixedTypeText(expr.kids[0].typeName, fromFrac)) {
    failAt("fixed type is malformed: " + expr.kids[0].typeName);
  }
  if (target == TypeKind::Boolean) {
    compileExpr(expr.kids[0]);
    emitTruth();
    return;
  }
  if (target == TypeKind::Float32) {
    compileExpr(expr.kids[0]);
    emitRegOp(op::kItof, 0, 0, 0);
    emitConst(9, static_cast<uint64_t>(1023 - fromFrac) << 52);
    emitRegOp(op::kFmul, 0, 0, 9);
    emitF32Op(op::kFloatFromF64, 0, 0, 0);
    normalizeType(TypeKind::Float32);
    return;
  }
  if (target == TypeKind::Float || target == TypeKind::Double) {
    compileExpr(expr.kids[0]);
    emitRegOp(op::kItof, 0, 0, 0);
    emitConst(9, static_cast<uint64_t>(1023 - fromFrac) << 52);
    emitRegOp(op::kFmul, 0, 0, 9);
    return;
  }
  if (target == TypeKind::LongDouble) {
    const std::size_t base = nextTemp_;
    const std::size_t block = reserveTempBlock(2);
    compileExpr(expr.kids[0]);
    emitF128Op(op::kFloatFromI64, 24, 0, 0);
    const uint64_t scaleHigh = static_cast<uint64_t>(16383 - fromFrac) << 48;
    emitConstF128(22, 0, scaleHigh);
    emitF128Op(op::kFloatMul, 24, 24, 22);
    const uint64_t offset = tempOffset(block);
    emitStore(63, 24, 8, static_cast<int64_t>(offset));
    emitStore(63, 25, 8, static_cast<int64_t>(offset + 8));
    emitMov(0, 63);
    if (offset != 0) {
      emitConst(9, offset);
      emitRegOp(op::kAdd, 0, 0, 9);
    }
    nextTemp_ = base;
    return;
  }
  compileExpr(expr.kids[0]);
  if (fromFrac > 0) {
    emitConst(9, 1ULL << fromFrac);
    emitRegOp(op::kSdiv, 0, 0, 9);
  }
  if (target == TypeKind::Long || target == TypeKind::ULong) return;
  emitConvertValue(TypeKind::Long, target);
}

void Generator::emitHelperFixedMul() {
  // r1 = raw a, r2 = raw b, r3 = F -> r0 = round_half_even(a*b / 2^F) mod 2^64.
  emitMov(18, 62);
  emitMov(20, 1);
  emitMov(21, 2);
  emitMov(22, 3);
  emitConst(9, 63);
  emitRegOp(op::kShr, 23, 20, 9);
  emitRegOp(op::kShr, 24, 21, 9);
  emitRegOp(op::kXor, 23, 23, 24);  // sign
  emitRegOp(op::kSar, 25, 20, 9);
  emitRegOp(op::kXor, 24, 20, 25);
  emitRegOp(op::kSub, 24, 24, 25);  // abs a in r24
  emitRegOp(op::kSar, 25, 21, 9);
  emitRegOp(op::kXor, 26, 21, 25);
  emitRegOp(op::kSub, 26, 26, 25);  // abs b in r26
  emitConst(10, 0xffffffffULL);
  emitConst(11, 32);
  emitRegOp(op::kAnd, 27, 24, 10);
  emitRegOp(op::kShr, 28, 24, 11);
  emitRegOp(op::kAnd, 29, 26, 10);
  emitRegOp(op::kShr, 30, 26, 11);
  emitRegOp(op::kMul, 31, 27, 29);  // p00 -> lo base r31
  emitRegOp(op::kMul, 33, 27, 30);  // p01
  emitRegOp(op::kMul, 34, 28, 29);  // p10
  emitRegOp(op::kMul, 35, 28, 30);  // p11
  emitRegOp(op::kAnd, 36, 33, 10);
  emitRegOp(op::kShl, 36, 36, 11);
  emitRegOp(op::kAdd, 37, 31, 36);
  emitRegOp(op::kUlt, 38, 37, 31);
  emitMov(31, 37);
  emitRegOp(op::kAnd, 36, 34, 10);
  emitRegOp(op::kShl, 36, 36, 11);
  emitRegOp(op::kAdd, 37, 31, 36);
  emitRegOp(op::kUlt, 39, 37, 31);
  emitMov(31, 37);
  emitRegOp(op::kShr, 40, 33, 11);
  emitRegOp(op::kShr, 41, 34, 11);
  emitRegOp(op::kAdd, 42, 35, 40);
  emitRegOp(op::kAdd, 42, 42, 41);
  emitRegOp(op::kAdd, 42, 42, 38);
  emitRegOp(op::kAdd, 42, 42, 39);
  const int zeroShift = newLabel();
  const int shiftDone = newLabel();
  emitConst(43, 0);
  emitRegOp(op::kEq, 44, 22, 43);
  emitBranchIfNonZero(44, zeroShift);
  emitConst(9, 64);
  emitRegOp(op::kSub, 45, 9, 22);
  emitRegOp(op::kShr, 46, 31, 22);
  emitRegOp(op::kShl, 47, 42, 45);
  emitRegOp(op::kOr, 46, 46, 47);
  emitConst(48, 1);
  emitRegOp(op::kShl, 49, 48, 22);
  emitRegOp(op::kSub, 49, 49, 48);
  emitRegOp(op::kAnd, 50, 31, 49);
  emitConst(51, 1);
  emitRegOp(op::kSub, 52, 22, 51);
  emitRegOp(op::kShl, 53, 48, 52);
  emitRegOp(op::kUlt, 54, 53, 50);
  emitRegOp(op::kEq, 55, 50, 53);
  emitRegOp(op::kAnd, 56, 46, 48);
  emitRegOp(op::kAnd, 57, 55, 56);
  emitRegOp(op::kOr, 54, 54, 57);
  emitRegOp(op::kAdd, 46, 46, 54);
  emitJump(shiftDone);
  bindLabel(zeroShift);
  emitMov(46, 31);
  bindLabel(shiftDone);
  emitRegOp(op::kSub, 58, kZeroReg, 23);
  emitRegOp(op::kXor, 59, 46, 58);
  emitRegOp(op::kSub, 0, 59, 58);
  emitRetReg(18);
}

void Generator::emitHelperFixedDiv() {
  // r1 = raw a, r2 = raw b, r3 = F -> r0 = round_half_even(a * 2^F / b) mod 2^64.
  emitMov(18, 62);
  emitMov(20, 1);
  emitMov(21, 2);
  emitMov(22, 3);
  const int divOk = newLabel();
  emitRegOp(op::kEq, 45, 21, kZeroReg);
  emitBranchIfZero(45, divOk);
  emitRegOp(op::kSdiv, 0, 20, kZeroReg);
  bindLabel(divOk);
  emitConst(9, 63);
  emitRegOp(op::kShr, 23, 20, 9);
  emitRegOp(op::kShr, 24, 21, 9);
  emitRegOp(op::kXor, 23, 23, 24);
  emitRegOp(op::kSar, 25, 20, 9);
  emitRegOp(op::kXor, 24, 20, 25);
  emitRegOp(op::kSub, 24, 24, 25);
  emitRegOp(op::kSar, 25, 21, 9);
  emitRegOp(op::kXor, 26, 21, 25);
  emitRegOp(op::kSub, 26, 26, 25);  // absB -> r25 below
  emitMov(25, 26);                  // divisor D = absB
  const int fZero = newLabel();
  const int fDone = newLabel();
  emitConst(43, 0);
  emitRegOp(op::kEq, 44, 22, 43);
  emitBranchIfNonZero(44, fZero);
  emitConst(9, 64);
  emitRegOp(op::kSub, 45, 9, 22);
  emitRegOp(op::kShl, 31, 24, 22);
  emitRegOp(op::kShr, 30, 24, 45);
  emitJump(fDone);
  bindLabel(fZero);
  emitMov(31, 24);
  emitConst(30, 0);
  bindLabel(fDone);
  emitRegOp(op::kUdiv, 33, 30, 25);
  emitRegOp(op::kRem, 34, 30, 25);
  emitConst(39, 1);
  emitConst(40, 63);
  emitConst(38, 64);
  emitMov(35, kZeroReg);
  emitMov(36, 34);
  emitMov(37, 31);
  const int loop = newLabel();
  const int noSub = newLabel();
  const int cont = newLabel();
  bindLabel(loop);
  emitRegOp(op::kShr, 41, 37, 40);
  emitRegOp(op::kAdd, 37, 37, 37);
  emitRegOp(op::kAdd, 36, 36, 36);
  emitRegOp(op::kAdd, 36, 36, 41);
  emitRegOp(op::kUlt, 43, 36, 25);
  emitBranchIfNonZero(43, noSub);
  emitRegOp(op::kSub, 36, 36, 25);
  emitRegOp(op::kAdd, 35, 35, 35);
  emitRegOp(op::kAdd, 35, 35, 39);
  emitJump(cont);
  bindLabel(noSub);
  emitRegOp(op::kAdd, 35, 35, 35);
  bindLabel(cont);
  emitRegOp(op::kSub, 38, 38, 39);
  emitBranchIfNonZero(38, loop);
  emitRegOp(op::kSub, 44, 25, 36);
  emitRegOp(op::kUlt, 45, 36, 44);
  emitRegOp(op::kUlt, 46, 44, 36);
  emitRegOp(op::kEq, 47, 36, 44);
  emitRegOp(op::kAnd, 48, 35, 39);
  emitRegOp(op::kAnd, 49, 47, 48);
  emitRegOp(op::kOr, 46, 46, 49);
  emitRegOp(op::kAdd, 35, 35, 46);
  emitRegOp(op::kSub, 58, kZeroReg, 23);
  emitRegOp(op::kXor, 59, 35, 58);
  emitRegOp(op::kSub, 0, 59, 58);
  emitRetReg(18);
}

void Generator::emitHelperFixedRescale() {
  // r1 = raw, r2 = fromF, r3 = toF -> r0 = round_half_even(raw * 2^(to-from)).
  emitMov(18, 62);
  emitMov(20, 1);
  emitMov(21, 2);
  emitMov(22, 3);
  const int same = newLabel();
  const int up = newLabel();
  const int done = newLabel();
  emitRegOp(op::kEq, 23, 21, 22);
  emitBranchIfNonZero(23, same);
  emitRegOp(op::kLt, 23, 21, 22);
  emitBranchIfNonZero(23, up);
  // Downscale: divide magnitude by 2^d with nearest-even.
  emitRegOp(op::kSub, 24, 21, 22);  // d
  emitConst(9, 63);
  emitRegOp(op::kShr, 25, 20, 9);   // sign
  emitRegOp(op::kSar, 26, 20, 9);
  emitRegOp(op::kXor, 27, 20, 26);
  emitRegOp(op::kSub, 27, 27, 26);  // abs
  emitRegOp(op::kShr, 28, 27, 24);
  emitConst(29, 1);
  emitRegOp(op::kShl, 30, 29, 24);
  emitRegOp(op::kSub, 30, 30, 29);  // mask
  emitRegOp(op::kAnd, 31, 27, 30);
  emitConst(33, 1);
  emitRegOp(op::kSub, 34, 24, 33);
  emitRegOp(op::kShl, 35, 29, 34);  // half
  emitRegOp(op::kUlt, 36, 35, 31);
  emitRegOp(op::kEq, 37, 31, 35);
  emitRegOp(op::kAnd, 38, 28, 29);
  emitRegOp(op::kAnd, 39, 37, 38);
  emitRegOp(op::kOr, 36, 36, 39);
  emitRegOp(op::kAdd, 28, 28, 36);
  emitRegOp(op::kSub, 40, kZeroReg, 25);
  emitRegOp(op::kXor, 41, 28, 40);
  emitRegOp(op::kSub, 0, 41, 40);
  emitJump(done);
  bindLabel(same);
  emitMov(0, 20);
  emitJump(done);
  bindLabel(up);
  emitRegOp(op::kSub, 24, 22, 21);
  emitRegOp(op::kShl, 0, 20, 24);
  bindLabel(done);
  emitRetReg(18);
}

void Generator::emitHelperFixedFromF64() {
  // r1 = binary64 bits, r2 = F -> r0 = raw with nearest-even rounding.
  emitMov(19, 62);
  emitMov(20, 1);
  emitMov(21, 2);
  emitConst(9, 1023);
  emitRegOp(op::kAdd, 9, 9, 21);
  emitConst(10, 52);
  emitRegOp(op::kShl, 9, 9, 10);
  emitRegOp(op::kFmul, 22, 20, 9);
  emitRegOp(op::kFtoi, 23, 22, 0);
  emitRegOp(op::kItof, 24, 23, 0);
  emitRegOp(op::kFsub, 25, 22, 24);
  emitConst(11, 0x7fffffffffffffffULL);
  emitRegOp(op::kAnd, 26, 25, 11);
  emitConst(12, 0x3fe0000000000000ULL);
  emitRegOp(op::kFlt, 27, 12, 26);
  emitRegOp(op::kEq, 28, 26, 12);
  const int adjust = newLabel();
  const int finish = newLabel();
  const int neg = newLabel();
  emitBranchIfNonZero(27, adjust);
  emitBranchIfZero(28, finish);
  emitConst(13, 1);
  emitRegOp(op::kAnd, 29, 23, 13);
  emitBranchIfZero(29, finish);
  bindLabel(adjust);
  emitConst(14, 63);
  emitRegOp(op::kShr, 30, 22, 14);
  emitConst(13, 1);
  emitBranchIfNonZero(30, neg);
  emitRegOp(op::kAdd, 23, 23, 13);
  emitJump(finish);
  bindLabel(neg);
  emitRegOp(op::kSub, 23, 23, 13);
  bindLabel(finish);
  emitMov(0, 23);
  emitRetReg(19);
}

void Generator::emitHelperFixedFromF128() {
  // r1 = binary128 block address, r2 = F -> r0 = raw with nearest-even rounding.
  emitMov(19, 62);
  emitMov(17, 1);
  emitMov(18, 2);
  emitLoadF128(20, 17, 0);
  emitConst(9, 16383);
  emitRegOp(op::kAdd, 9, 9, 18);
  emitConst(10, 48);
  emitRegOp(op::kShl, 9, 9, 10);
  emitConst(22, 0);
  emitMov(23, 9);
  emitF128Op(op::kFloatMul, 24, 20, 22);
  emitConst(14, 63);
  emitRegOp(op::kShr, 16, 25, 14);
  emitF128Op(op::kFloatToI64, 26, 24, 0);
  emitF128Op(op::kFloatFromI64, 28, 26, 0);
  emitF128Op(op::kFloatSub, 30, 24, 28);
  emitConst(11, 0x7fffffffffffffffULL);
  emitRegOp(op::kAnd, 31, 31, 11);
  emitConst(20, 0);
  emitConst(21, 0x3ffe000000000000ULL);
  emitF128Op(op::kFloatLt, 22, 20, 30);
  const int adjust = newLabel();
  const int finish = newLabel();
  const int neg = newLabel();
  emitBranchIfNonZero(22, adjust);
  emitRegOp(op::kEq, 23, 31, 21);
  emitConst(12, 0);
  emitRegOp(op::kEq, 24, 30, 12);
  emitRegOp(op::kAnd, 23, 23, 24);
  emitBranchIfZero(23, finish);
  emitConst(13, 1);
  emitRegOp(op::kAnd, 27, 26, 13);
  emitBranchIfZero(27, finish);
  bindLabel(adjust);
  emitConst(13, 1);
  emitBranchIfNonZero(16, neg);
  emitRegOp(op::kAdd, 26, 26, 13);
  emitJump(finish);
  bindLabel(neg);
  emitRegOp(op::kSub, 26, 26, 13);
  bindLabel(finish);
  emitMov(0, 26);
  emitRetReg(19);
}

}  // namespace zcp3
}  // namespace obr
