#include "Zcp3Generator.hpp"

#include "../Diagnostic.hpp"
#include "../type/Type.hpp"

#include <cstdint>
#include <string>

namespace obr {
namespace zcp3 {

/* 方向 1：ZCP3 字节地址下的指针步长 = 被指向类型的真实值宽度/布局。
   byte/boolean 1、short 2、int/char 4、long/float/double/指针 8；
   普通结构体按 64 位槽字宽、@Packed 结构体按 bits/8、union 按成员最大宽度 bits/8。
   类/接口引用、string/集合、span/closure、void 等不支持指针算术（Sema 已拒绝）。 */
int Generator::pointerElementBytes(const Expr& pointer) const {
  if (effectivePtrDepth(pointer.type, pointer.ptrDepth) > 1) return 8;
  const TypeKind pointee = pointer.pointee;
  if (pointee == TypeKind::Struct) {
    const int bits = packedBits(pointer.typeName);
    if (bits > 0) return (bits + 7) / 8;
    return structWords(pointer.typeName) * 8;
  }
  if (pointee == TypeKind::Union) {
    const int bits = unionBits(pointer.typeName);
    if (bits > 0) return (bits + 7) / 8;
    return unionWords(pointer.typeName) * 8;
  }
  switch (pointee) {
    case TypeKind::Byte:
    case TypeKind::Boolean:
      return 1;
    case TypeKind::Short:
    case TypeKind::UShort:
      return 2;
    case TypeKind::Int:
    case TypeKind::Char:
    case TypeKind::UInt:
      return 4;
    case TypeKind::Long:
    case TypeKind::ULong:
    case TypeKind::Float:
    case TypeKind::Double:
    case TypeKind::Ptr:
      return 8;
    case TypeKind::Float32:
      return 4;
    case TypeKind::LongDouble:
      return 16;
    case TypeKind::Fixed:
      return 8;
    default:
      failAt("pointer arithmetic is not supported for this pointer type");
  }
}

/* p[i] 的元素地址：p + i * sizeof(*p)。不做隐藏边界/空指针检查，和 *p 同一口径。 */
void Generator::compilePointerAddress(const Expr& expr) {
  if (expr.kids.size() < 2) failAt("pointer subscript has missing operands");
  const Expr& baseExpr = expr.kids[0];
  const Expr& indexExpr = expr.kids[1];
  const int step = pointerElementBytes(baseExpr);
  const std::size_t base = nextTemp_;
  const std::size_t ptrTemp = reserveTemp();
  const std::size_t idxTemp = reserveTemp();
  compileExpr(baseExpr);
  storeTemp(ptrTemp, 0);
  compileExpr(indexExpr);
  normalizeType(indexExpr.type);
  storeTemp(idxTemp, 0);
  loadTemp(9, ptrTemp);
  loadTemp(10, idxTemp);
  if (step != 1) {
    emitConst(11, static_cast<uint64_t>(step));
    emitRegOp(op::kMul, 10, 10, 11);
  }
  emitRegOp(op::kAdd, 9, 9, 10);
  emitMov(0, 9);
  nextTemp_ = base;
}

/* p + n / n + p / p - n / p - q：按 p 的步长缩放；先左后右各求值一次。 */
void Generator::compilePointerArithmetic(const Expr& expr) {
  if (expr.kids.size() < 2) failAt("pointer arithmetic has missing operands");
  const bool leftPtr = expr.kids[0].type == TypeKind::Ptr;
  const bool rightPtr = expr.kids[1].type == TypeKind::Ptr;
  if (leftPtr && rightPtr) {
    const std::size_t base = nextTemp_;
    const std::size_t leftTemp = reserveTemp();
    const std::size_t rightTemp = reserveTemp();
    compileExpr(expr.kids[0]);
    storeTemp(leftTemp, 0);
    compileExpr(expr.kids[1]);
    storeTemp(rightTemp, 0);
    loadTemp(9, leftTemp);
    loadTemp(10, rightTemp);
    emitRegOp(op::kSub, 0, 9, 10);
    const int step = pointerElementBytes(expr.kids[0]);
    if (step != 1) {
      emitConst(9, static_cast<uint64_t>(step));
      emitRegOp(op::kSdiv, 0, 0, 9);
    }
    nextTemp_ = base;
    return;
  }
  const Expr& pointerExpr = leftPtr ? expr.kids[0] : expr.kids[1];
  const int step = pointerElementBytes(pointerExpr);
  const std::size_t base = nextTemp_;
  const std::size_t leftTemp = reserveTemp();
  const std::size_t rightTemp = reserveTemp();
  compileExpr(expr.kids[0]);
  if (expr.kids[0].type != TypeKind::Ptr) normalizeType(expr.kids[0].type);
  storeTemp(leftTemp, 0);
  compileExpr(expr.kids[1]);
  if (expr.kids[1].type != TypeKind::Ptr) normalizeType(expr.kids[1].type);
  storeTemp(rightTemp, 0);
  loadTemp(9, leftPtr ? leftTemp : rightTemp);
  loadTemp(10, leftPtr ? rightTemp : leftTemp);
  if (step != 1) {
    emitConst(11, static_cast<uint64_t>(step));
    emitRegOp(op::kMul, 10, 10, 11);
  }
  emitRegOp(expr.op == Tok::Minus ? op::kSub : op::kAdd, 0, 9, 10);
  nextTemp_ = base;
}

}  // namespace zcp3
}  // namespace obr
