#include "Zcp3Generator.hpp"

#include "../Diagnostic.hpp"
#include "../type/Type.hpp"

#include <algorithm>
#include <bit>
#include <cstdint>
#include <functional>
#include <string>
#include <vector>

namespace obr {
namespace zcp3 {
namespace {

const char* exprKindName(Expr::Kind kind) {
  switch (kind) {
    case Expr::Kind::LitInt: return "integer literal";
    case Expr::Kind::LitFloat: return "floating literal";
    case Expr::Kind::LitBool: return "boolean literal";
    case Expr::Kind::LitChar: return "char literal";
    case Expr::Kind::LitString: return "string literal";
    case Expr::Kind::LitStringStatic: return "static string literal";
    case Expr::Kind::LitNull: return "null literal";
    case Expr::Kind::LitUndefined: return "undefined literal";
    case Expr::Kind::Name: return "name";
    case Expr::Kind::Unary: return "unary expression";
    case Expr::Kind::Binary: return "binary expression";
    case Expr::Kind::Assign: return "assignment";
    case Expr::Kind::Update: return "update";
    case Expr::Kind::Ternary: return "ternary expression";
    case Expr::Kind::Call: return "call";
    case Expr::Kind::Cast: return "cast";
    case Expr::Kind::New: return "new expression";
    case Expr::Kind::Member: return "member access";
    case Expr::Kind::Dispatch: return "interface dispatch";
    case Expr::Kind::StructLiteral: return "struct literal";
    case Expr::Kind::StructConst: return "struct constant";
    case Expr::Kind::ClassConst: return "class constant";
    case Expr::Kind::Await: return "await expression";
    case Expr::Kind::VirtualCall: return "virtual call";
    case Expr::Kind::FnAddr: return "function address";
    case Expr::Kind::Lambda: return "lambda expression";
  }
  return "expression";
}

Tok compoundOperator(Tok op) {
  switch (op) {
    case Tok::PlusEq: return Tok::Plus;
    case Tok::MinusEq: return Tok::Minus;
    case Tok::StarEq: return Tok::Star;
    case Tok::SlashEq: return Tok::Slash;
    case Tok::PercentEq: return Tok::Percent;
    default: return Tok::End;
  }
}

uint8_t widthForField(const Expr& expr) {
  if (!expr.packedAccess) return 8;
  int bits = expr.fieldWidth > 0 ? expr.fieldWidth : 64;
  if (bits != 8 && bits != 16 && bits != 32 && bits != 64) return 0;
  return static_cast<uint8_t>(bits / 8);
}

bool isZeroLeaf(const Expr& expr) {
  switch (expr.kind) {
    case Expr::Kind::LitInt:
    case Expr::Kind::LitBool:
    case Expr::Kind::LitChar:
      return expr.integer == 0;
    case Expr::Kind::LitNull:
    case Expr::Kind::LitUndefined:
      return true;
    default:
      return false;
  }
}

}  // namespace

void Generator::emitBinaryComparison(Tok op, TypeKind left, uint8_t leftReg, uint8_t rightReg) {
  const uint16_t ltOpcode = signedType(left) ? op::kLt : op::kUlt;
  switch (op) {
    case Tok::Eq:
      emitRegOp(op::kEq, 0, leftReg, rightReg);
      return;
    case Tok::Ne:
      emitRegOp(op::kEq, 0, leftReg, rightReg);
      emitInvertTruth();
      return;
    case Tok::Lt:
      emitRegOp(ltOpcode, 0, leftReg, rightReg);
      return;
    case Tok::Gt:
      emitRegOp(ltOpcode, 0, rightReg, leftReg);
      return;
    case Tok::Le:
      emitRegOp(ltOpcode, 0, rightReg, leftReg);
      emitInvertTruth();
      return;
    case Tok::Ge:
      emitRegOp(ltOpcode, 0, leftReg, rightReg);
      emitInvertTruth();
      return;
    default:
      failAt("comparison operator is not supported");
  }
}

bool Generator::isLeafExpr(const Expr& expr) const {
  switch (expr.kind) {
    case Expr::Kind::LitInt:
    case Expr::Kind::LitBool:
    case Expr::Kind::LitChar:
    case Expr::Kind::LitNull:
    case Expr::Kind::LitUndefined:
      return true;
    case Expr::Kind::Name:
      return !aggregateType(expr.type);
    default:
      return false;
  }
}

bool Generator::compileLeafToReg(const Expr& expr, uint8_t reg) {
  switch (expr.kind) {
    case Expr::Kind::LitInt:
    case Expr::Kind::LitBool:
    case Expr::Kind::LitChar:
      emitConst(reg, static_cast<uint64_t>(expr.integer));
      return true;
    case Expr::Kind::LitNull:
    case Expr::Kind::LitUndefined:
      emitConst(reg, 0);
      return true;
    case Expr::Kind::Name: {
      if (aggregateType(expr.type)) return false;
      const int slot = static_cast<int>(expr.integer);
      if (slot < 0) {
        const std::size_t symbol = ensureStaticSlot(slot);
        emitSymbolAddress(reg, symbol, 0);
        emitLoad(reg, reg, 8, 0);
        normalizeType(expr.type);
        return true;
      }
      if (isOutRefSlot(slot)) {
        loadSlot(reg, slot);
        emitLoad(reg, reg, 8, 0);
        return true;
      }
      loadSlot(reg, slot);
      return true;
    }
    default:
      return false;
  }
}

void Generator::emitBinaryOp(Tok op, TypeKind left, TypeKind right, TypeKind result, uint8_t leftReg, uint8_t rightReg, int fixedFrac) {
  if (left == TypeKind::Fixed || right == TypeKind::Fixed) {
    if (op == Tok::Star || op == Tok::Slash) {
      emitMov(1, leftReg);
      emitMov(2, rightReg);
      emitConst(3, static_cast<uint64_t>(fixedFrac));
      helperCallSymbol(op == Tok::Star ? "__zcp3_fixed_mul" : "__zcp3_fixed_div");
      return;
    }
  }
  const bool leftFloat = floatingType(left);
  const bool rightFloat = floatingType(right);
  const bool resultFloat = floatingType(result);
  const bool floating = leftFloat || rightFloat || resultFloat;
  if (floating) {
    const bool compare = op == Tok::Eq || op == Tok::Ne || op == Tok::Lt || op == Tok::Le ||
        op == Tok::Gt || op == Tok::Ge;
    if (compare && left == TypeKind::Float32 && right == TypeKind::Float32) {
      if (op == Tok::Eq) emitF32Op(op::kFloatEq, 0, leftReg, rightReg);
      else if (op == Tok::Ne) {
        emitF32Op(op::kFloatEq, 0, leftReg, rightReg);
        emitInvertTruth();
      } else if (op == Tok::Lt) emitF32Op(op::kFloatLt, 0, leftReg, rightReg);
      else if (op == Tok::Le) emitF32Op(op::kFloatLe, 0, leftReg, rightReg);
      else if (op == Tok::Gt) emitF32Op(op::kFloatLt, 0, rightReg, leftReg);
      else emitF32Op(op::kFloatLe, 0, rightReg, leftReg);
      return;
    }
    if (!compare && result == TypeKind::Float32) {
      auto toF32 = [&](TypeKind kind, uint8_t reg) {
        if (kind == TypeKind::Float32) return;
        if (kind == TypeKind::Float || kind == TypeKind::Double) {
          emitF32Op(op::kFloatFromF64, reg, reg, 0);
        } else if (kind == TypeKind::ULong || isUnsigned(kind)) {
          emitF32Op(op::kFloatFromU64, reg, reg, 0);
        } else {
          emitF32Op(op::kFloatFromI64, reg, reg, 0);
        }
      };
      toF32(left, leftReg);
      toF32(right, rightReg);
      switch (op) {
        case Tok::Plus: emitF32Op(op::kFloatAdd, 0, leftReg, rightReg); break;
        case Tok::Minus: emitF32Op(op::kFloatSub, 0, leftReg, rightReg); break;
        case Tok::Star: emitF32Op(op::kFloatMul, 0, leftReg, rightReg); break;
        case Tok::Slash: emitF32Op(op::kFloatDiv, 0, leftReg, rightReg); break;
        case Tok::Percent: failAt("float32 不支持 % 运算（ZCP3 后端未实现 fmod）");
        case Tok::Pow: failAt("float32 不支持 ** 幂运算（ZCP3 后端未实现 fpow）");
        default: failAt("float32 binary operator is not supported");
      }
      normalizeType(TypeKind::Float32);
      return;
    }
    if (compare) {
      if (!leftFloat) emitRegOp(op::kItof, 9, 9, 0);
      if (!rightFloat) emitRegOp(op::kItof, 0, 0, 0);
      emitMov(1, 9);
      emitMov(2, 0);
      uint64_t mode = 0;
      if (op == Tok::Eq) mode = 0;
      else if (op == Tok::Ne) mode = 1;
      else if (op == Tok::Lt) mode = 2;
      else if (op == Tok::Le) mode = 3;
      else if (op == Tok::Gt) mode = 4;
      else mode = 5;
      emitConst(3, mode);
      helperCallSymbol("__zcp3_fcmp");
      return;
    }
    if (left == TypeKind::Float32) emitF32Op(op::kFloatToF64, leftReg, leftReg, 0);
    else if (!leftFloat) emitRegOp(op::kItof, 9, 9, 0);
    if (right == TypeKind::Float32) emitF32Op(op::kFloatToF64, rightReg, rightReg, 0);
    else if (!rightFloat) emitRegOp(op::kItof, 0, 0, 0);
    switch (op) {
      case Tok::Plus:
        emitRegOp(op::kFadd, 0, 9, 0);
        break;
      case Tok::Minus:
        emitRegOp(op::kFsub, 0, 9, 0);
        break;
      case Tok::Star:
        emitRegOp(op::kFmul, 0, 9, 0);
        break;
      case Tok::Slash:
        emitRegOp(op::kFdiv, 0, 9, 0);
        break;
      case Tok::Percent:
        emitMov(1, 9);
        emitMov(2, 0);
        helperCallSymbol("__zcp3_fmod");
        break;
      case Tok::Pow:
        failAt("exponent operator ** is not supported");
      case Tok::BitAnd:
      case Tok::BitOr:
      case Tok::BitXor:
      case Tok::Shl:
      case Tok::Shr:
      case Tok::UShr:
        failAt("bitwise operators on float/double are not supported by the ZCP3 subset");
      default:
        failAt("floating-point binary operator is not supported");
    }
    if (!resultFloat) {
      emitRegOp(op::kFtoi, 0, 0, 0);
      normalizeType(result);
    }
    return;
  }
  switch (op) {
    case Tok::Eq:
    case Tok::Ne:
    case Tok::Lt:
    case Tok::Le:
    case Tok::Gt:
    case Tok::Ge:
      emitBinaryComparison(op, left, leftReg, rightReg);
      return;
    case Tok::Plus:
      emitRegOp(op::kAdd, 0, leftReg, rightReg);
      break;
    case Tok::Minus:
      emitRegOp(op::kSub, 0, leftReg, rightReg);
      break;
    case Tok::Star:
      emitRegOp(op::kMul, 0, leftReg, rightReg);
      break;
    case Tok::Slash:
      emitRegOp(signedType(left) || signedType(right) ? op::kSdiv : op::kUdiv, 0, leftReg, rightReg);
      break;
    case Tok::Percent:
      if (signedType(left) || signedType(right)) {
        emitMov(10, rightReg);
        emitRegOp(op::kSdiv, 11, leftReg, 10);
        emitRegOp(op::kMul, 11, 11, 10);
        emitRegOp(op::kSub, 0, leftReg, 11);
      } else {
        emitRegOp(op::kRem, 0, leftReg, rightReg);
      }
      break;
    case Tok::BitAnd:
      emitRegOp(op::kAnd, 0, leftReg, rightReg);
      break;
    case Tok::BitOr:
      emitRegOp(op::kOr, 0, leftReg, rightReg);
      break;
    case Tok::BitXor:
      emitRegOp(op::kXor, 0, leftReg, rightReg);
      break;
    case Tok::Shl:
      if (isUnsigned(left)) {
        emitConst(11, left == TypeKind::ULong ? 63 : 31);
        emitRegOp(op::kAnd, 10, rightReg, 11);
        emitRegOp(op::kShl, 0, leftReg, 10);
      } else {
        emitRegOp(op::kShl, 0, leftReg, rightReg);
      }
      break;
    case Tok::Shr:
      if (isUnsigned(left)) {
        emitConst(11, left == TypeKind::ULong ? 63 : 31);
        emitRegOp(op::kAnd, 10, rightReg, 11);
        emitRegOp(op::kShr, 0, leftReg, 10);
      } else {
        emitRegOp(signedType(left) ? op::kSar : op::kShr, 0, leftReg, rightReg);
      }
      break;
    case Tok::UShr:
      if (isUnsigned(left)) {
        emitConst(11, left == TypeKind::ULong ? 63 : 31);
        emitRegOp(op::kAnd, 10, rightReg, 11);
        emitRegOp(op::kShr, 0, leftReg, 10);
      } else {
        emitRegOp(op::kShr, 0, leftReg, rightReg);
      }
      break;
    case Tok::Pow:
      failAt("exponent operator ** is not supported");
    default:
      failAt("binary operator is not supported");
  }
  narrowArithmetic(result);
}

bool Generator::isAggregateExpr(const Expr& expr) const {
  return aggregateType(expr.type);
}

bool Generator::isLvalue(const Expr& expr) const {
  if (expr.kind == Expr::Kind::Name) return true;
  if (expr.kind == Expr::Kind::Member) return true;
  if (expr.kind == Expr::Kind::Unary && expr.op == Tok::Star) return true;
  if (expr.kind == Expr::Kind::Binary && expr.op == Tok::LBracket && !expr.kids.empty() &&
      (expr.kids[0].type == TypeKind::Array || expr.kids[0].type == TypeKind::FixedArray ||
       expr.kids[0].type == TypeKind::Vector ||
       expr.kids[0].type == TypeKind::List ||
       expr.kids[0].type == TypeKind::Span || expr.kids[0].type == TypeKind::Map ||
       expr.kids[0].type == TypeKind::Ptr)) {
    return true;
  }
  return false;
}

void Generator::compileStringLiteral(const std::string& text) {
  const std::size_t symbol = ensureRoString(text);
  emitSymbolAddress(0, symbol);
}

void Generator::compileExpr(const Expr& expr) {
  switch (expr.kind) {
    case Expr::Kind::LitInt:
    case Expr::Kind::LitBool:
    case Expr::Kind::LitChar:
      emitConst(0, static_cast<uint64_t>(expr.integer));
      return;
    case Expr::Kind::LitFloat:
      if (expr.type == TypeKind::Float32) {
        emitConst(0, static_cast<uint64_t>(expr.float32Bits));
        return;
      }
      if (expr.type == TypeKind::LongDouble) {
        const std::size_t symbol = ensureLongDoubleConstant(expr.float128Lo, expr.float128Hi);
        emitSymbolAddress(0, symbol);
        return;
      }
      emitConst(0, std::bit_cast<uint64_t>(expr.number));
      return;
    case Expr::Kind::LitString:
      compileStringLiteral(expr.text);
      return;
    case Expr::Kind::LitStringStatic:
      emitSymbolAddress(0, ensureUnitString(static_cast<int>(expr.integer)));
      return;
    case Expr::Kind::LitNull:
    case Expr::Kind::LitUndefined:
      emitConst(0, 0);
      return;
    case Expr::Kind::StructConst:
    case Expr::Kind::ClassConst: {
      const std::size_t symbol = expr.kind == Expr::Kind::StructConst
                                     ? ensureConstStruct(static_cast<int>(expr.integer))
                                     : ensureConstClass(static_cast<int>(expr.integer));
      emitSymbolAddress(0, symbol);
      return;
    }
    case Expr::Kind::Name:
      compileName(expr);
      return;
    case Expr::Kind::Unary:
      compileUnary(expr);
      return;
    case Expr::Kind::Update:
      compileUpdate(expr);
      return;
    case Expr::Kind::Assign:
      compileAssign(expr);
      return;
    case Expr::Kind::Binary:
      if (expr.op == Tok::And || expr.op == Tok::Or) compileLogical(expr);
      else compileBinary(expr);
      return;
    case Expr::Kind::Ternary:
      compileTernary(expr);
      return;
    case Expr::Kind::Cast:
      compileCast(expr);
      return;
    case Expr::Kind::Call:
      compileCall(expr);
      return;
    case Expr::Kind::New:
      compileNew(expr);
      return;
    case Expr::Kind::Dispatch:
    case Expr::Kind::VirtualCall:
      emitDispatch(expr);
      return;
    case Expr::Kind::Await: {
      if (expr.kids.empty()) failAt("await expression has no operand");
      compileExpr(expr.kids[0]);
      Zcp3Instruction yield{};
      yield.opcode = op::kYield;
      addInst(yield);
      return;
    }
    case Expr::Kind::Member:
      compileMember(expr);
      return;
    case Expr::Kind::FnAddr: {
      const int index = static_cast<int>(expr.integer);
      if (index < 0 || static_cast<std::size_t>(index) >= unit_.functions.size()) {
        failAt("function address is out of range");
      }
      const Function& target = unit_.functions[static_cast<std::size_t>(index)];
      if (target.imported || target.intrinsic) {
        failAt("function address must refer to a local Obr function");
      }
      emitSymbolAddress(0, functionSymbol(index));
      return;
    }
    case Expr::Kind::Lambda:
      compileLambda(expr);
      return;
    case Expr::Kind::AggregateInit:
      compileAggregateInit(expr);
      return;
    default:
      failAt(std::string(exprKindName(expr.kind)) + " expressions are not supported by the ZCP3 subset");
  }
}

void Generator::compileAddress(const Expr& expr) {
  if (expr.kind == Expr::Kind::AggregateInit) {
    compileAggregateInit(expr);
    return;
  }
  if (expr.kind == Expr::Kind::StructConst || expr.kind == Expr::Kind::ClassConst) {
    const std::size_t symbol = expr.kind == Expr::Kind::StructConst
                                   ? ensureConstStruct(static_cast<int>(expr.integer))
                                   : ensureConstClass(static_cast<int>(expr.integer));
    emitSymbolAddress(0, symbol);
    return;
  }
  if (expr.kind == Expr::Kind::Name) {
    const int slot = static_cast<int>(expr.integer);
    if (slot < 0) {
      const std::size_t symbol = ensureStaticSlot(slot);
      emitSymbolAddress(0, symbol, 0);
      return;
    }
    if (isOutRefSlot(slot)) {
      loadSlot(0, slot);
      return;
    }
    emitMov(0, 63);
    const uint64_t offset = frameOffset(slot);
    if (offset != 0) {
      emitConst(9, offset);
      emitRegOp(op::kAdd, 0, 0, 9);
    }
    return;
  }
  if (expr.kind == Expr::Kind::Unary && expr.op == Tok::Star) {
    compileExpr(expr.kids[0]);
    return;
  }
  if (expr.kind == Expr::Kind::Member) {
    if (expr.kids.empty()) failAt("member access has no base expression");
    const Expr& base = expr.kids[0];
    if (expr.prefix && aggregateType(base.type)) compileAddress(base);
    else compileExpr(base);
    if (expr.integer % 8 != 0) failAt("member offset is not byte aligned");
    const int64_t offset = expr.integer / 8;
    if (offset != 0) {
      emitConst(9, static_cast<uint64_t>(offset));
      emitRegOp(op::kAdd, 0, 0, 9);
    }
    return;
  }
  if (expr.kind == Expr::Kind::Binary && expr.op == Tok::LBracket) {
    if (!expr.kids.empty() && expr.kids[0].type == TypeKind::Ptr) {
      compilePointerAddress(expr);
      return;
    }
    if (!expr.kids.empty() && expr.kids[0].type == TypeKind::Span) {
      compileSpanElementAddress(expr);
      return;
    }
    if (!expr.kids.empty() && expr.kids[0].type == TypeKind::FixedArray) {
      compileFixedArrayElementAddress(expr);
      return;
    }
    if (!expr.kids.empty() && expr.kids[0].type == TypeKind::Vector) {
      compileVectorElementAddress(expr);
      return;
    }
    if (!expr.kids.empty() && expr.kids[0].type == TypeKind::Map) {
      if (aggregateType(expr.type)) {
        /* 集合里的聚合值是装箱引用；读出后 r0 就是堆副本的值地址，可供字段/元组下标读取。 */
        compileExpr(expr);
        return;
      }
      failAt("map subscript has no address; use assignment, get or put");
    }
    compileArrayElementAddress(expr);
    return;
  }
  if ((expr.kind == Expr::Kind::Call || expr.kind == Expr::Kind::Dispatch
       || expr.kind == Expr::Kind::VirtualCall) && aggregateType(expr.type)) {
    /* Aggregate direct/indirect/interface calls both leave their destination block
       address in r0.  Member access can use that address directly, including
       a nested field chain such as makeHolder().pair.first. */
    compileExpr(expr);
    return;
  }
  failAt("address-of only supports variables, members, array/list/span elements and *pointer in the ZCP3 subset");
}

void Generator::compileName(const Expr& expr) {
  if (aggregateType(expr.type)) {
    compileAddress(expr);
    return;
  }
  const int slot = static_cast<int>(expr.integer);
  if (slot < 0) {
    const std::size_t symbol = ensureStaticSlot(slot);
    emitSymbolAddress(10, symbol, 0);
    emitLoad(0, 10, 8, 0);
    normalizeType(expr.type);
    return;
  }
  if (isOutRefSlot(slot)) {
    loadSlot(0, slot);
    emitLoadValue(expr.type);
    return;
  }
  loadSlot(0, slot);
}

void Generator::compileUnary(const Expr& expr) {
  if (expr.kids.empty()) failAt("unary expression has no operand");
  if (expr.op == Tok::BitAnd) {
    compileAddress(expr.kids[0]);
    return;
  }
  if (expr.op == Tok::Star) {
    if (aggregateType(expr.type)) {
      compileExpr(expr.kids[0]);
      return;
    }
    if (!supportedValueType(expr.type)) failAt("dereference of this type is not supported");
    compileExpr(expr.kids[0]);
    emitLoadValue(expr.type);
    return;
  }
  if (longDoubleType(expr.type) && (expr.op == Tok::Plus || expr.op == Tok::Minus)) {
    if (expr.op == Tok::Plus) {
      compileLongDoubleSource(expr.kids[0]);
      return;
    }
    const std::size_t base = nextTemp_;
    const std::size_t addrTemp = reserveTemp();
    compileLongDoubleSource(expr.kids[0]);
    storeTemp(addrTemp, 0);
    loadTemp(9, addrTemp);
    emitLoadF128(20, 9, 0);
    emitConst(9, 0x8000000000000000ULL);
    emitRegOp(op::kXor, 21, 21, 9);
    const std::size_t resultTemp = reserveTempBlock(2);
    const uint64_t offset = tempOffset(resultTemp);
    emitStore(63, 20, 8, static_cast<int64_t>(offset));
    emitStore(63, 21, 8, static_cast<int64_t>(offset + 8));
    emitMov(0, 63);
    if (offset != 0) {
      emitConst(9, offset);
      emitRegOp(op::kAdd, 0, 0, 9);
    }
    nextTemp_ = base;
    return;
  }
  if (!expr.kids.empty() && expr.kids[0].type == TypeKind::Vector) {
    compileVectorUnary(expr);
    return;
  }
  compileExpr(expr.kids[0]);
  if (expr.op == Tok::Not) {
    if (floatingType(expr.kids[0].type) || longDoubleType(expr.kids[0].type)) {
      emitConditionValue(expr.kids[0].type);
    }
    emitRegOp(op::kEq, 0, 0, kZeroReg);
    return;
  }
  if (expr.op == Tok::Plus) return;
  if (expr.op == Tok::Minus) {
    if (expr.type == TypeKind::Float32) {
      emitConst(9, 0x80000000ULL);
      emitRegOp(op::kXor, 0, 0, 9);
      normalizeType(TypeKind::Float32);
    } else if (floatingType(expr.type)) emitRegOp(op::kFsub, 0, kZeroReg, 0);
    else emitRegOp(op::kSub, 0, kZeroReg, 0);
    narrowArithmetic(expr.type);
    return;
  }
  if (expr.op == Tok::BitNot) {
    emitConst(9, 0xffffffffffffffffULL);
    emitRegOp(op::kXor, 0, 0, 9);
    if (isUnsigned(expr.type)) narrowArithmetic(expr.type);
    return;
  }
  failAt("unary operator is not supported by the ZCP3 subset");
}

void Generator::compileUpdate(const Expr& expr) {
  if (expr.kids.empty()) failAt("update expression has no operand");
  const Expr& target = expr.kids[0];
  if (target.kind == Expr::Kind::Binary && target.op == Tok::LBracket && !target.kids.empty() &&
      target.kids[0].type == TypeKind::Map) {
    failAt("update of map subscript is not supported; read, modify, then assign");
  }
  const TypeKind type = target.type;
  if (!supportedValueType(type)) failAt("update target type is not supported");
  if (!isLvalue(target)) failAt("++/-- target is not supported");
  const std::size_t base = nextTemp_;
  if (longDoubleType(type)) {
    const std::size_t addrTemp = reserveTemp();
    compileAddress(target);
    storeTemp(addrTemp, 0);
    loadTemp(9, addrTemp);
    emitLoadF128(20, 9, 0);
    emitConstF128(22, 0, 0x3fff000000000000ULL);
    emitF128Op(expr.op == Tok::PlusPlus ? op::kFloatAdd : op::kFloatSub, 24, 20, 22);
    loadTemp(9, addrTemp);
    emitStoreF128(9, 24, 0);
    const std::size_t resultTemp = reserveTempBlock(2);
    const uint64_t offset = tempOffset(resultTemp);
    if (expr.prefix) {
      emitStore(63, 24, 8, static_cast<int64_t>(offset));
      emitStore(63, 25, 8, static_cast<int64_t>(offset + 8));
    } else {
      emitStore(63, 20, 8, static_cast<int64_t>(offset));
      emitStore(63, 21, 8, static_cast<int64_t>(offset + 8));
    }
    emitMov(0, 63);
    if (offset != 0) {
      emitConst(9, offset);
      emitRegOp(op::kAdd, 0, 0, 9);
    }
    nextTemp_ = base;
    return;
  }
  if (target.kind == Expr::Kind::Name && target.integer >= 0 &&
      !isOutRefSlot(static_cast<int>(target.integer))) {
    const int slot = static_cast<int>(target.integer);
    loadSlot(0, slot);
    if (type == TypeKind::Float32) normalizeType(TypeKind::Float32);
    std::size_t oldTemp = 0;
    if (!expr.prefix) {
      oldTemp = reserveTemp();
      storeTemp(oldTemp, 0);
    }
    if (type == TypeKind::Float32) {
      emitConst(9, 0x3f800000ULL);
      emitF32Op(expr.op == Tok::PlusPlus ? op::kFloatAdd : op::kFloatSub, 0, 0, 9);
      normalizeType(TypeKind::Float32);
    } else if (floatingType(type)) {
      emitConst(9, 0x3ff0000000000000ULL);
      emitRegOp(expr.op == Tok::PlusPlus ? op::kFadd : op::kFsub, 0, 0, 9);
    } else if (type == TypeKind::Ptr) {
      emitConst(9, static_cast<uint64_t>(pointerElementBytes(target)));
      emitRegOp(expr.op == Tok::PlusPlus ? op::kAdd : op::kSub, 0, 0, 9);
    } else if (type == TypeKind::Fixed) {
      int frac = 0;
      if (!splitFixedTypeText(target.typeName, frac)) failAt("fixed type is malformed: " + target.typeName);
      emitConst(9, 1ULL << frac);
      emitRegOp(expr.op == Tok::PlusPlus ? op::kAdd : op::kSub, 0, 0, 9);
    } else {
      emitConst(9, 1);
      emitRegOp(expr.op == Tok::PlusPlus ? op::kAdd : op::kSub, 0, 0, 9);
      narrowArithmetic(type);
    }
    storeSlot(slot, 0);
    if (!expr.prefix) loadTemp(0, oldTemp);
    nextTemp_ = base;
    return;
  }
  uint8_t width = 8;
  if (target.kind == Expr::Kind::Member) {
    width = widthForField(target);
    if (width == 0) failAt("packed field width is not supported");
  } else if (target.kind == Expr::Kind::Unary ||
             (target.kind == Expr::Kind::Name && target.integer >= 0) ||
             (target.kind == Expr::Kind::Binary && target.op == Tok::LBracket && !target.kids.empty() &&
              (target.kids[0].type == TypeKind::Span || target.kids[0].type == TypeKind::FixedArray
                || target.kids[0].type == TypeKind::Vector
                || target.kids[0].type == TypeKind::Ptr))) {
    /* ref 形参、span/定长数组/指针下标元素和 *指针按点类型宽度；普通/static/集合槽仍是 64 位。 */
    width = typeWidth(type);
  }
  const std::size_t addrTemp = reserveTemp();
  compileAddress(target);
  storeTemp(addrTemp, 0);
  loadTemp(9, addrTemp);
  emitLoad(0, 9, width, 0);
  normalizeType(type);
  std::size_t oldTemp = 0;
  if (!expr.prefix) {
    oldTemp = reserveTemp();
    storeTemp(oldTemp, 0);
  }
  if (type == TypeKind::Float32) {
    emitConst(9, 0x3f800000ULL);
    emitF32Op(expr.op == Tok::PlusPlus ? op::kFloatAdd : op::kFloatSub, 0, 0, 9);
    normalizeType(TypeKind::Float32);
  } else if (floatingType(type)) {
    emitConst(9, 0x3ff0000000000000ULL);
    emitRegOp(expr.op == Tok::PlusPlus ? op::kFadd : op::kFsub, 0, 0, 9);
  } else if (type == TypeKind::Ptr) {
    emitConst(9, static_cast<uint64_t>(pointerElementBytes(target)));
    emitRegOp(expr.op == Tok::PlusPlus ? op::kAdd : op::kSub, 0, 0, 9);
  } else if (type == TypeKind::Fixed) {
    int frac = 0;
    if (!splitFixedTypeText(target.typeName, frac)) failAt("fixed type is malformed: " + target.typeName);
    emitConst(9, 1ULL << frac);
    emitRegOp(expr.op == Tok::PlusPlus ? op::kAdd : op::kSub, 0, 0, 9);
  } else {
    emitConst(9, 1);
    emitRegOp(expr.op == Tok::PlusPlus ? op::kAdd : op::kSub, 0, 0, 9);
    normalizeType(type);
  }
  const std::size_t resultTemp = reserveTemp();
  storeTemp(resultTemp, 0);
  loadTemp(0, addrTemp);
  loadTemp(9, resultTemp);
  emitStore(0, 9, width, 0);
  if (expr.prefix) loadTemp(0, resultTemp);
  else loadTemp(0, oldTemp);
  nextTemp_ = base;
}

void Generator::compileAssign(const Expr& expr) {
  if (expr.kids.size() < 2) failAt("assignment has missing operands");
  const Expr& lhs = expr.kids[0];
  if (lhs.kind == Expr::Kind::Binary && lhs.op == Tok::LBracket && !lhs.kids.empty() &&
      lhs.kids[0].type == TypeKind::Map) {
    if (expr.op != Tok::Assign) failAt("map subscript assignment only supports =");
    if (lhs.kids.size() < 2) failAt("map subscript has missing key");
    const Expr& map = lhs.kids[0];
    emitMapPutValue(expr.kids[1], lhs.kids[1], map, map.alt, map.altName);
    return;
  }
  if (!isLvalue(lhs)) failAt("assignment target is not supported by the ZCP3 subset");
  const TypeKind lhsType = expr.type != TypeKind::None ? expr.type : lhs.type;
  if (longDoubleType(lhsType) && expr.op != Tok::Assign) {
    if (compoundOperator(expr.op) == Tok::End) failAt("compound assignment operator is not supported");
    compileAssignCompound(expr, lhsType);
    return;
  }
  if (lhsType == TypeKind::Vector && expr.op != Tok::Assign) {
    compileVectorCompoundAssign(expr);
    return;
  }
  if (aggregateType(lhsType)) {
    if (expr.op != Tok::Assign) failAt("compound assignment to aggregates is not supported");
    if (!aggregateType(expr.kids[1].type) && !(lhsType == TypeKind::Closure && expr.kids[1].kind == Expr::Kind::LitNull)
      && !longDoubleType(lhsType)) {
      failAt("aggregate assignment requires an aggregate value");
    }
    const std::size_t base = nextTemp_;
    const std::size_t srcTemp = reserveTemp();
    const int bytes = aggregateTypeBytes(lhsType, lhs.typeName);
    std::size_t ldBlock = 0;
    if (longDoubleType(lhsType)) {
      ldBlock = reserveTempBlock(2);
      compileLongDoubleSource(expr.kids[1]);
      storeLongDoubleTempFromR0(ldBlock);
    } else {
      const std::size_t bufBlock = reserveTempBlock(static_cast<std::size_t>((bytes + 7) / 8));
      compileAggregateSource(expr.kids[1], bytes);
      emitMov(11, 0);
      emitMov(0, 63);
      const uint64_t bufOff = tempOffset(bufBlock);
      if (bufOff != 0) {
        emitConst(9, bufOff);
        emitRegOp(op::kAdd, 0, 0, 9);
      }
      storeTemp(srcTemp, 0);
      emitMov(10, 0);
      emitCopyBytes(10, 11, static_cast<uint64_t>(bytes));
    }
    compileAddress(lhs);
    emitMov(10, 0);
    if (longDoubleType(lhsType)) {
      emitMov(11, 63);
      const uint64_t offset = tempOffset(ldBlock);
      if (offset != 0) {
        emitConst(9, offset);
        emitRegOp(op::kAdd, 11, 11, 9);
      }
    } else {
      loadTemp(11, srcTemp);
    }
    emitCopyBytes(10, 11, static_cast<uint64_t>(bytes));
    emitMov(0, 10);
    nextTemp_ = base;
    return;
  }
  if (!supportedValueType(lhsType)) failAt("assignment target type is not supported");
  if (expr.op == Tok::Assign) {
    compileAssignSimple(expr, lhsType);
    return;
  }
  if (compoundOperator(expr.op) == Tok::End) failAt("compound assignment operator is not supported");
  compileAssignCompound(expr, lhsType);
}

void Generator::compileAssignSimple(const Expr& expr, TypeKind lhsType) {
  const Expr& lhs = expr.kids[0];
  if (lhs.kind == Expr::Kind::Name && lhs.integer >= 0 &&
      !isOutRefSlot(static_cast<int>(lhs.integer))) {
    compileExpr(expr.kids[1]);
    emitConvertValue(expr.kids[1].type, lhsType);
    storeSlot(static_cast<int>(lhs.integer), 0);
    return;
  }
  if (lhs.kind == Expr::Kind::Member && !aggregateType(lhs.type) && !lhs.kids.empty()) {
    const Expr& base = lhs.kids[0];
    const int baseSlot = static_cast<int>(base.integer);
    if (!(lhs.prefix && aggregateType(base.type)) && base.kind == Expr::Kind::Name &&
        !aggregateType(base.type) && baseSlot >= 0 && !isOutRefSlot(baseSlot)) {
      const uint8_t width = widthForField(lhs);
      if (width == 0) failAt("packed field width is not supported");
      if (lhs.integer % 8 != 0) failAt("member offset is not byte aligned");
      compileExpr(expr.kids[1]);
      emitConvertValue(expr.kids[1].type, lhsType);
      loadSlot(10, baseSlot);
      emitStore(10, 0, width, lhs.integer / 8);
      return;
    }
  }
  const std::size_t base = nextTemp_;
  const std::size_t valueTemp = reserveTemp();
  compileExpr(expr.kids[1]);
  emitConvertValue(expr.kids[1].type, lhsType);
  storeTemp(valueTemp, 0);
  compileAddress(lhs);
  loadTemp(9, valueTemp);
  if (lhs.kind == Expr::Kind::Binary && lhs.op == Tok::LBracket &&
      !lhs.kids.empty() && (lhs.kids[0].type == TypeKind::List || lhs.kids[0].type == TypeKind::Array)) {
    emitStore(0, 9, 8, 0);
  } else {
    emitStoreValue(lhsType);
  }
  loadTemp(0, valueTemp);
  nextTemp_ = base;
}

void Generator::compileStoreToLValue(const Expr& lhs, TypeKind type) {
  const std::size_t base = nextTemp_;
  const std::size_t valueTemp = reserveTemp();
  storeTemp(valueTemp, 0);
  compileAddress(lhs);
  loadTemp(9, valueTemp);
  if (lhs.kind == Expr::Kind::Binary && lhs.op == Tok::LBracket &&
      !lhs.kids.empty() && (lhs.kids[0].type == TypeKind::List || lhs.kids[0].type == TypeKind::Array)) {
    emitStore(0, 9, 8, 0);
  } else {
    emitStoreValue(type);
  }
  loadTemp(0, valueTemp);
  nextTemp_ = base;
}

// Capturing a list element means retaining its object and index. A push
// during RHS evaluation may replace the payload without changing the object.
// Inline fields move with that payload; pointers and class references do not.
Generator::CompoundLocation Generator::captureCompoundLocation(const Expr& lhs) {
  CompoundLocation location{reserveTemp()};
  const Expr* root = &lhs;
  std::vector<const Expr*> indices;
  while (!root->kids.empty()) {
    const auto baseType = root->kids[0].type;
    if (root->kind == Expr::Kind::Member && root->prefix && aggregateType(baseType)) {
      if (root->integer % 8 != 0) failAt("member offset is not byte aligned");
      location.memberOffset += root->integer / 8;
    } else if (root->kind == Expr::Kind::Binary && root->op == Tok::LBracket &&
               (baseType == TypeKind::FixedArray || baseType == TypeKind::Vector)) {
      indices.push_back(root);
    } else {
      break;
    }
    root = &root->kids[0];
  }
  if (root->kind == Expr::Kind::Binary && root->op == Tok::LBracket &&
      root->kids.size() == 2 && root->kids[0].type == TypeKind::List) {
    location.list = true;
    location.index = reserveTemp();
    compileExpr(root->kids[0]);
    storeTemp(location.target, 0);
    compileExpr(root->kids[1]);
    normalizeType(TypeKind::Long);
    storeTemp(location.index, 0);
    loadCompoundAddress(location);
    // Nested inline array/vector subscripts also move with the element.
    // Evaluate them in source order after the outer bounds check. A selector
    // can itself call push, so resolve the payload again before the first read.
    if (!indices.empty()) {
      location.indexedOffset = reserveTemp();
      storeTemp(location.indexedOffset, kZeroReg);
      for (auto it = indices.rbegin(); it != indices.rend(); ++it) {
        const Expr& subscript = **it;
        const Expr& array = subscript.kids[0];
        long long count = 0;
        int stride;
        if (array.type == TypeKind::Vector) {
          count = vectorLengthOf(array.typeName);
          stride = vectorStrideOf(array.typeName);
        } else {
          std::string elem;
          if (!splitFixedArrayText(array.typeName, elem, count)) failAt("invalid fixed array subscript");
          stride = layoutValueBytes(subscript.type, subscript.typeName);
        }
        compileExpr(subscript.kids[1]);
        normalizeType(subscript.kids[1].type);
        emitConst(11, count);
        emitBoundsRoute(0, 11);
        emitConst(10, stride);
        emitRegOp(op::kMul, 10, 0, 10);
        loadTemp(9, location.indexedOffset);
        emitRegOp(op::kAdd, 9, 9, 10);
        storeTemp(location.indexedOffset, 9);
      }
      loadCompoundAddress(location);
    }
  } else {
    compileAddress(lhs);
    storeTemp(location.target, 0);
  }
  return location;
}

void Generator::loadCompoundAddress(const CompoundLocation& location) {
  if (!location.list) {
    loadTemp(0, location.target);
    return;
  }
  // Revalidate length as well: pop may have removed the selected element.
  emitIndexedAddress(location.target, location.index, true, 0);
  if (location.indexedOffset != 0) {
    loadTemp(9, location.indexedOffset);
    emitRegOp(op::kAdd, 0, 0, 9);
  }
  if (location.memberOffset != 0) {
    emitConst(9, static_cast<uint64_t>(location.memberOffset));
    emitRegOp(op::kAdd, 0, 0, 9);
  }
}

void Generator::compileAssignCompound(const Expr& expr, TypeKind lhsType) {
  const Expr& lhs = expr.kids[0];
  const Expr& rhs = expr.kids[1];
  if (lhs.kind == Expr::Kind::Binary && lhs.op == Tok::LBracket && !lhs.kids.empty() &&
      lhs.kids[0].type == TypeKind::Map) {
    failAt("compound assignment to map subscript is not supported; read, modify, then assign");
  }
  const std::size_t base = nextTemp_;
  if (longDoubleType(lhsType)) {
    if (expr.op == Tok::PercentEq) failAt("long double 不支持 % 运算（ZCP3 后端未实现 fmod）");
    uint64_t subop = op::kFloatAdd;
    if (expr.op == Tok::PlusEq) subop = op::kFloatAdd;
    else if (expr.op == Tok::MinusEq) subop = op::kFloatSub;
    else if (expr.op == Tok::StarEq) subop = op::kFloatMul;
    else if (expr.op == Tok::SlashEq) subop = op::kFloatDiv;
    else failAt("long double compound assignment operator is not supported");
    const auto location = captureCompoundLocation(lhs);
    const std::size_t oldBlock = reserveTempBlock(2);
    storeLongDoubleTempFromR0(oldBlock);
    compileLongDoubleSource(rhs);
    emitLoadF128(20, 63, static_cast<int64_t>(tempOffset(oldBlock)));
    emitLoadF128(22, 0, 0);
    emitF128Op(subop, 24, 20, 22);
    loadCompoundAddress(location);
    emitStoreF128(0, 24, 0);
    const std::size_t resultTemp = reserveTempBlock(2);
    const uint64_t offset = tempOffset(resultTemp);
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
  const auto location = captureCompoundLocation(lhs);
  emitLoadValue(lhsType);
  const std::size_t oldTemp = reserveTemp();
  storeTemp(oldTemp, 0);
  compileExpr(rhs);
  if (!supportedValueType(rhs.type)) failAt("compound assignment right side type is not supported");
  if (lhsType == TypeKind::Ptr) {
    if (expr.op != Tok::PlusEq && expr.op != Tok::MinusEq) {
      failAt("pointer compound assignment only supports += and -=");
    }
    normalizeType(rhs.type);
    const int step = pointerElementBytes(lhs);
    if (step != 1) {
      emitConst(9, static_cast<uint64_t>(step));
      emitRegOp(op::kMul, 0, 0, 9);
    }
    loadTemp(9, oldTemp);
    emitRegOp(expr.op == Tok::PlusEq ? op::kAdd : op::kSub, 0, 9, 0);
  } else {
    loadTemp(9, oldTemp);
    int fixedFrac = 0;
    if (lhsType == TypeKind::Fixed) {
      if (!splitFixedTypeText(lhs.typeName, fixedFrac)) failAt("fixed type is malformed: " + lhs.typeName);
    }
    emitBinaryOp(compoundOperator(expr.op), lhsType, rhs.type, lhsType, 9, 0, fixedFrac);
    normalizeType(lhsType);
  }
  const std::size_t resultTemp = reserveTemp();
  storeTemp(resultTemp, 0);
  loadCompoundAddress(location);
  loadTemp(9, resultTemp);
  if (lhs.kind == Expr::Kind::Binary && lhs.op == Tok::LBracket &&
      !lhs.kids.empty() && (lhs.kids[0].type == TypeKind::List || lhs.kids[0].type == TypeKind::Array)) {
    emitStore(0, 9, 8, 0);
  } else {
    emitStoreValue(lhsType);
  }
  loadTemp(0, resultTemp);
  nextTemp_ = base;
}

void Generator::compileArrayElementAddress(const Expr& expr) {
  if (expr.kids.size() < 2) failAt("subscript has missing operands");
  const bool isList = expr.kids[0].type == TypeKind::List;
  if (expr.kids[0].type != TypeKind::Array && !isList) {
    failAt("subscript is only supported for array and list in the ZCP3 subset");
  }
  if (!aggregateType(expr.type) && !supportedValueType(expr.type)) {
    failAt("array element type is not supported");
  }
  int stride = 8;
  if (!isList && aggregateType(expr.type)) {
    stride = elementBytes(expr.type, expr.typeName);
    if (stride <= 0) failAt("array aggregate element has no bytes");
  }
  const std::size_t base = nextTemp_;
  const std::size_t ptrTemp = reserveTemp();
  const std::size_t idxTemp = reserveTemp();
  compileExpr(expr.kids[0]);
  storeTemp(ptrTemp, 0);
  compileExpr(expr.kids[1]);
  normalizeType(TypeKind::Long);
  storeTemp(idxTemp, 0);
  emitIndexedAddress(ptrTemp, idxTemp, isList, stride);
  nextTemp_ = base;
}

void Generator::emitIndexedAddress(std::size_t ptrTemp, std::size_t idxTemp, bool isList, int stride) {
  loadTemp(9, ptrTemp);
  emitCheckNotNull(9);
  loadTemp(10, ptrTemp);
  emitLoad(11, 10, 8, 0);
  loadTemp(12, idxTemp);
  emitBoundsRoute(12, 11);
  loadTemp(11, idxTemp);
  if (isList) {
    loadTemp(9, ptrTemp);
    emitLoad(10, 9, 8, 16);
    emitLoad(13, 9, 8, 24);
    emitRegOp(op::kMul, 12, 11, 13);
    emitRegOp(op::kAdd, 9, 10, 12);
  } else {
    loadTemp(9, ptrTemp);
    emitConst(10, 8);
    emitRegOp(op::kAdd, 9, 9, 10);
    emitConst(10, static_cast<uint64_t>(stride));
    emitRegOp(op::kMul, 10, 11, 10);
    emitRegOp(op::kAdd, 9, 9, 10);
  }
  emitMov(0, 9);
}

void Generator::compileLongDoubleSource(const Expr& expr) {
  if (expr.type == TypeKind::LongDouble) {
    compileExpr(expr);
    return;
  }
  if (aggregateType(expr.type)) failAt("aggregate value cannot convert to long double");
  compileExpr(expr);
  emitScalarToLongDoubleTemp(expr.type);
}

void Generator::emitLongDoubleBinary(Tok op, const Expr& left, const Expr& right) {
  uint64_t subop = op::kFloatAdd;
  if (op == Tok::Plus) subop = op::kFloatAdd;
  else if (op == Tok::Minus) subop = op::kFloatSub;
  else if (op == Tok::Star) subop = op::kFloatMul;
  else if (op == Tok::Slash) subop = op::kFloatDiv;
  else if (op == Tok::Percent) failAt("long double 不支持 % 运算（ZCP3 后端未实现 fmod）");
  else if (op == Tok::Pow) failAt("long double 不支持 ** 幂运算（ZCP3 后端未实现 fpow）");
  else failAt("long double binary operator is not supported");
  const std::size_t base = nextTemp_;
  const std::size_t leftBlock = reserveTempBlock(2);
  const std::size_t rightBlock = reserveTempBlock(2);
  const std::size_t resultTemp = reserveTempBlock(2);
  compileLongDoubleSource(left);
  storeLongDoubleTempFromR0(leftBlock);
  compileLongDoubleSource(right);
  storeLongDoubleTempFromR0(rightBlock);
  emitLoadF128(20, 63, static_cast<int64_t>(tempOffset(leftBlock)));
  emitLoadF128(22, 63, static_cast<int64_t>(tempOffset(rightBlock)));
  emitF128Op(subop, 24, 20, 22);
  const uint64_t offset = tempOffset(resultTemp);
  emitStore(63, 24, 8, static_cast<int64_t>(offset));
  emitStore(63, 25, 8, static_cast<int64_t>(offset + 8));
  emitMov(0, 63);
  if (offset != 0) {
    emitConst(9, offset);
    emitRegOp(op::kAdd, 0, 0, 9);
  }
  nextTemp_ = base;
}

void Generator::emitLongDoubleCompare(Tok op, const Expr& left, const Expr& right) {
  const std::size_t base = nextTemp_;
  const std::size_t leftBlock = reserveTempBlock(2);
  const std::size_t rightBlock = reserveTempBlock(2);
  compileLongDoubleSource(left);
  storeLongDoubleTempFromR0(leftBlock);
  compileLongDoubleSource(right);
  storeLongDoubleTempFromR0(rightBlock);
  emitLoadF128(20, 63, static_cast<int64_t>(tempOffset(leftBlock)));
  emitLoadF128(22, 63, static_cast<int64_t>(tempOffset(rightBlock)));
  switch (op) {
    case Tok::Eq:
      emitF128Op(op::kFloatEq, 24, 20, 22);
      emitMov(0, 24);
      break;
    case Tok::Ne:
      emitF128Op(op::kFloatEq, 24, 20, 22);
      emitMov(0, 24);
      emitInvertTruth();
      break;
    case Tok::Lt:
      emitF128Op(op::kFloatLt, 24, 20, 22);
      emitMov(0, 24);
      break;
    case Tok::Le:
      emitF128Op(op::kFloatLe, 24, 20, 22);
      emitMov(0, 24);
      break;
    case Tok::Gt:
      emitF128Op(op::kFloatLt, 24, 22, 20);
      emitMov(0, 24);
      break;
    case Tok::Ge:
      emitF128Op(op::kFloatLe, 24, 22, 20);
      emitMov(0, 24);
      break;
    default:
      failAt("long double comparison operator is not supported");
  }
  normalizeType(TypeKind::Boolean);
  nextTemp_ = base;
}

void Generator::compileBinary(const Expr& expr) {
  if (expr.kids.size() < 2) failAt("binary expression has missing operands");
  if (expr.op == Tok::LBracket) {
    if (expr.kids[0].type == TypeKind::Vector) {
      compileVectorElementAddress(expr);
      if (aggregateType(expr.type)) return;
      emitMov(9, 0);
      emitLoad(0, 9, typeWidth(expr.type), 0);
      normalizeType(expr.type);
      return;
    }
    if (expr.kids[0].type == TypeKind::Ptr) {
      compilePointerAddress(expr);
      if (aggregateType(expr.type)) return;
      emitMov(9, 0);
      emitLoad(0, 9, typeWidth(expr.type), 0);
      normalizeType(expr.type);
      return;
    }
    if (expr.kids[0].type == TypeKind::String) {
      const std::size_t base = nextTemp_;
      const std::size_t objTemp = reserveTemp();
      const std::size_t idxTemp = reserveTemp();
      compileExpr(expr.kids[0]);
      storeTemp(objTemp, 0);
      compileExpr(expr.kids[1]);
      normalizeType(TypeKind::Long);
      storeTemp(idxTemp, 0);
      loadTemp(1, objTemp);
      loadTemp(2, idxTemp);
      helperCallSymbol("__zcp3_str_at");
      normalizeType(TypeKind::Char);
      nextTemp_ = base;
      return;
    }
    if (expr.kids[0].type == TypeKind::Map) {
      emitMapGetValue(expr.kids[0], expr.kids[1]);
      if (aggregateType(expr.type)) return;
      normalizeType(expr.type);
      return;
    }
    if (expr.kids[0].type == TypeKind::Span) {
      compileSpanElementAddress(expr);
      if (aggregateType(expr.type)) return;
      emitMov(9, 0);
      emitLoad(0, 9, typeWidth(expr.type), 0);
      normalizeType(expr.type);
      return;
    }
    if (expr.kids[0].type == TypeKind::FixedArray) {
      compileFixedArrayElementAddress(expr);
      if (aggregateType(expr.type)) return;
      emitMov(9, 0);
      emitLoad(0, 9, typeWidth(expr.type), 0);
      normalizeType(expr.type);
      return;
    }
    if (expr.kids[0].type == TypeKind::Vector) {
      compileVectorElementAddress(expr);
      if (aggregateType(expr.type)) return;
      emitMov(9, 0);
      emitLoad(0, 9, typeWidth(expr.type), 0);
      normalizeType(expr.type);
      return;
    }
    if (expr.kids[0].type == TypeKind::Array || expr.kids[0].type == TypeKind::List) {
      compileArrayElementAddress(expr);
      if (aggregateType(expr.type)) return;
      emitMov(9, 0);
      emitLoad(0, 9, 8, 0);
      normalizeType(expr.type);
      return;
    }
    failAt("subscript/index expressions are only supported for string, array, list, map and span in the ZCP3 subset");
  }
  const TypeKind left = expr.kids[0].type;
  const TypeKind right = expr.kids[1].type;
  if (left == TypeKind::Vector || right == TypeKind::Vector) {
    compileVectorBinary(expr);
    return;
  }
  if (left == TypeKind::Fixed || right == TypeKind::Fixed) {
    int frac = 0;
    const std::string& fdesc = left == TypeKind::Fixed ? expr.kids[0].typeName : expr.kids[1].typeName;
    if (!splitFixedTypeText(fdesc, frac)) failAt("fixed type is malformed: " + fdesc);
    const std::size_t base = nextTemp_;
    const std::size_t temp = reserveTemp();
    compileExpr(expr.kids[0]);
    storeTemp(temp, 0);
    compileExpr(expr.kids[1]);
    loadTemp(9, temp);
    emitBinaryOp(expr.op, left, right, expr.type, 9, 0, frac);
    nextTemp_ = base;
    return;
  }
  if ((left == TypeKind::Ptr || right == TypeKind::Ptr) &&
      (expr.op == Tok::Plus || expr.op == Tok::Minus)) {
    compilePointerArithmetic(expr);
    return;
  }
  if (longDoubleType(left) || longDoubleType(right) || longDoubleType(expr.type)) {
    if (expr.op == Tok::Eq || expr.op == Tok::Ne || expr.op == Tok::Lt ||
        expr.op == Tok::Le || expr.op == Tok::Gt || expr.op == Tok::Ge) {
      emitLongDoubleCompare(expr.op, expr.kids[0], expr.kids[1]);
      return;
    }
    if (expr.op == Tok::Plus || expr.op == Tok::Minus || expr.op == Tok::Star || expr.op == Tok::Slash) {
      emitLongDoubleBinary(expr.op, expr.kids[0], expr.kids[1]);
      return;
    }
    if (expr.op == Tok::Percent) failAt("long double 不支持 % 运算（ZCP3 后端未实现 fmod）");
    if (expr.op == Tok::Pow) failAt("long double 不支持 ** 幂运算（ZCP3 后端未实现 fpow）");
    failAt("long double binary operator is not supported");
  }
  if ((expr.op == Tok::Eq || expr.op == Tok::Ne) &&
      (left == TypeKind::Closure || right == TypeKind::Closure)) {
    if (left == TypeKind::Closure && right == TypeKind::Closure) {
      failAt("closure values only compare with null");
    }
    const Expr& closureExpr = left == TypeKind::Closure ? expr.kids[0] : expr.kids[1];
    compileExpr(closureExpr);
    emitLoad(0, 0, 8, 0);
    emitRegOp(op::kEq, 0, 0, kZeroReg);
    if (expr.op == Tok::Ne) emitInvertTruth();
    return;
  }
  if ((expr.op == Tok::Eq || expr.op == Tok::Ne) &&
      (left == TypeKind::String || right == TypeKind::String)) {
    const std::size_t base = nextTemp_;
    const std::size_t leftTemp = reserveTemp();
    const std::size_t rightTemp = reserveTemp();
    compileExpr(expr.kids[0]);
    storeTemp(leftTemp, 0);
    compileExpr(expr.kids[1]);
    storeTemp(rightTemp, 0);
    loadTemp(1, leftTemp);
    loadTemp(2, rightTemp);
    helperCallSymbol("__zcp3_str_eq");
    if (expr.op == Tok::Ne) emitInvertTruth();
    nextTemp_ = base;
    return;
  }
  if (expr.op == Tok::Plus && expr.type == TypeKind::String) {
    const std::size_t base = nextTemp_;
    auto emitSide = [&](const Expr& operand) -> std::size_t {
      if (operand.type == TypeKind::Char) {
        compileExpr(operand);
        emitMov(1, 0);
        helperCallSymbol("__zcp3_char_box");
      } else if (operand.type == TypeKind::String) {
        compileExpr(operand);
      } else {
        failAt("string concatenation only supports string and char operands");
      }
      const std::size_t temp = reserveTemp();
      storeTemp(temp, 0);
      return temp;
    };
    const std::size_t leftTemp = emitSide(expr.kids[0]);
    const std::size_t rightTemp = emitSide(expr.kids[1]);
    loadTemp(1, leftTemp);
    loadTemp(2, rightTemp);
    helperCallSymbol("__zcp3_str_concat");
    nextTemp_ = base;
    return;
  }
  if (!supportedValueType(left) || !supportedValueType(right) || !supportedValueType(expr.type)) {
    failAt("binary operator only supports scalar/pointer/string/array types in the ZCP3 subset");
  }
  const bool leafAllowed = !floatingType(left) && !floatingType(right) && !floatingType(expr.type) &&
      !(expr.op == Tok::Percent && (signedType(left) || signedType(right)));
  if (leafAllowed && isLeafExpr(expr.kids[1])) {
    compileExpr(expr.kids[0]);
    uint8_t rightReg = 9;
    if (isZeroLeaf(expr.kids[1])) {
      rightReg = kZeroReg;
    } else {
      compileLeafToReg(expr.kids[1], 9);
    }
    emitBinaryOp(expr.op, left, right, expr.type, 0, rightReg);
    return;
  }
  if (leafAllowed && isLeafExpr(expr.kids[0])) {
    compileExpr(expr.kids[1]);
    uint8_t leftReg = 9;
    if (isZeroLeaf(expr.kids[0])) {
      leftReg = kZeroReg;
    } else {
      compileLeafToReg(expr.kids[0], 9);
    }
    emitBinaryOp(expr.op, left, right, expr.type, leftReg, 0);
    return;
  }
  const std::size_t base = nextTemp_;
  const std::size_t temp = reserveTemp();
  compileExpr(expr.kids[0]);
  storeTemp(temp, 0);
  compileExpr(expr.kids[1]);
  loadTemp(9, temp);
  emitBinaryOp(expr.op, left, right, expr.type);
  nextTemp_ = base;
}

void Generator::emitBranchCondition(const Expr& expr, int label, bool jumpIfFalse) {
  if (floatingType(expr.type) || longDoubleType(expr.type)) {
    compileExpr(expr);
    emitConditionValue(expr.type);
    if (jumpIfFalse) emitBranchIfZero(0, label);
    else emitBranchIfNonZero(0, label);
    return;
  }
  if (expr.kind == Expr::Kind::Unary && expr.op == Tok::Not) {
    if (expr.kids.empty()) failAt("unary expression has no operand");
    emitBranchCondition(expr.kids[0], label, !jumpIfFalse);
    return;
  }
  if (expr.kind == Expr::Kind::Binary && (expr.op == Tok::And || expr.op == Tok::Or)) {
    if (expr.kids.size() < 2) failAt("logical expression has missing operands");
    if (expr.op == Tok::And) {
      if (jumpIfFalse) {
        emitBranchCondition(expr.kids[0], label, true);
        emitBranchCondition(expr.kids[1], label, true);
      } else {
        const int skip = newLabel();
        emitBranchCondition(expr.kids[0], skip, true);
        emitBranchCondition(expr.kids[1], label, false);
        bindLabel(skip);
      }
      return;
    }
    if (!jumpIfFalse) {
      emitBranchCondition(expr.kids[0], label, false);
      emitBranchCondition(expr.kids[1], label, false);
    } else {
      const int skip = newLabel();
      emitBranchCondition(expr.kids[0], skip, false);
      emitBranchCondition(expr.kids[1], label, true);
      bindLabel(skip);
    }
    return;
  }
  if (expr.kind == Expr::Kind::Binary && expr.kids.size() >= 2 &&
      (expr.op == Tok::Eq || expr.op == Tok::Ne || expr.op == Tok::Lt ||
       expr.op == Tok::Le || expr.op == Tok::Gt || expr.op == Tok::Ge) &&
      !floatingType(expr.kids[0].type) && !floatingType(expr.kids[1].type) &&
      !longDoubleType(expr.kids[0].type) && !longDoubleType(expr.kids[1].type) &&
      expr.kids[0].type != TypeKind::String && expr.kids[1].type != TypeKind::String &&
      expr.kids[0].type != TypeKind::Closure && expr.kids[1].type != TypeKind::Closure &&
      expr.kids[0].type != TypeKind::Vector && expr.kids[1].type != TypeKind::Vector) {
    const Expr& leftExpr = expr.kids[0];
    const Expr& rightExpr = expr.kids[1];
    const TypeKind left = leftExpr.type;
    uint8_t leftReg = 9;
    uint8_t rightReg = 0;
    const std::size_t base = nextTemp_;
    if (isLeafExpr(rightExpr)) {
      compileExpr(leftExpr);
      if (isZeroLeaf(rightExpr)) {
        leftReg = 0;
        rightReg = kZeroReg;
      } else {
        compileLeafToReg(rightExpr, 9);
        leftReg = 0;
        rightReg = 9;
      }
    } else if (isLeafExpr(leftExpr)) {
      compileExpr(rightExpr);
      if (isZeroLeaf(leftExpr)) {
        leftReg = kZeroReg;
        rightReg = 0;
      } else {
        compileLeafToReg(leftExpr, 9);
        leftReg = 9;
        rightReg = 0;
      }
    } else {
      const std::size_t temp = reserveTemp();
      compileExpr(leftExpr);
      storeTemp(temp, 0);
      compileExpr(rightExpr);
      loadTemp(9, temp);
    }
    const uint16_t ltOpcode = signedType(left) ? op::kLt : op::kUlt;
    bool testIsCondition = true;
    if (expr.op == Tok::Eq) {
      emitRegOp(op::kEq, 0, leftReg, rightReg);
    } else if (expr.op == Tok::Ne) {
      emitRegOp(op::kEq, 0, leftReg, rightReg);
      testIsCondition = false;
    } else if (expr.op == Tok::Lt) {
      emitRegOp(ltOpcode, 0, leftReg, rightReg);
    } else if (expr.op == Tok::Gt) {
      emitRegOp(ltOpcode, 0, rightReg, leftReg);
    } else if (expr.op == Tok::Le) {
      emitRegOp(ltOpcode, 0, rightReg, leftReg);
      testIsCondition = false;
    } else {
      emitRegOp(ltOpcode, 0, leftReg, rightReg);
      testIsCondition = false;
    }
    const bool branchIfNonZero = testIsCondition ? !jumpIfFalse : jumpIfFalse;
    if (branchIfNonZero) emitBranchIfNonZero(0, label);
    else emitBranchIfZero(0, label);
    nextTemp_ = base;
    return;
  }
  compileExpr(expr);
  emitConditionValue(expr.type);
  if (jumpIfFalse) emitBranchIfZero(0, label);
  else emitBranchIfNonZero(0, label);
}

void Generator::compileLogical(const Expr& expr) {
  if (expr.kids.size() < 2) failAt("logical expression has missing operands");
  const TypeKind left = expr.kids[0].type;
  const TypeKind right = expr.kids[1].type;
  if (!supportedValueType(left) || !supportedValueType(right)) {
    failAt("logical operators only support scalar/pointer/string/array values in the ZCP3 subset");
  }
  if (expr.op == Tok::And) {
    const int falseLabel = newLabel();
    const int endLabel = newLabel();
    compileExpr(expr.kids[0]);
    if (floatingType(left) || longDoubleType(left)) emitConditionValue(left);
    emitBranchIfZero(0, falseLabel);
    compileExpr(expr.kids[1]);
    if (floatingType(right) || longDoubleType(right)) emitConditionValue(right);
    else emitTruth();
    emitJump(endLabel);
    bindLabel(falseLabel);
    emitConst(0, 0);
    bindLabel(endLabel);
    return;
  }
  const int trueLabel = newLabel();
  const int endLabel = newLabel();
  compileExpr(expr.kids[0]);
  if (floatingType(left) || longDoubleType(left)) emitConditionValue(left);
  emitBranchIfNonZero(0, trueLabel);
  compileExpr(expr.kids[1]);
  if (floatingType(right) || longDoubleType(right)) emitConditionValue(right);
  else emitTruth();
  emitJump(endLabel);
  bindLabel(trueLabel);
  emitConst(0, 1);
  bindLabel(endLabel);
}

void Generator::compileTernary(const Expr& expr) {
  if (expr.kids.size() < 3) failAt("ternary expression has missing operands");
  if (!supportedValueType(expr.type)) failAt("ternary result type is not supported");
  const int elseLabel = newLabel();
  const int endLabel = newLabel();
  emitBranchCondition(expr.kids[0], elseLabel, true);
  compileExpr(expr.kids[1]);
  emitJump(endLabel);
  bindLabel(elseLabel);
  compileExpr(expr.kids[2]);
  bindLabel(endLabel);
  narrowArithmetic(expr.type);
}

void Generator::compileCast(const Expr& expr) {
  if (expr.kids.size() != 1) failAt("cast has missing operand");
  if (expr.integer == -5) {
    const std::size_t base = nextTemp_;
    const std::size_t refTemp = reserveTemp();
    compileExpr(expr.kids[0]);
    storeTemp(refTemp, 0);
    const int done = newLabel();
    const int ok = newLabel();
    loadTemp(9, refTemp);
    emitBranchIfZero(9, done);
    loadTemp(9, refTemp);
    emitLoad(10, 9, 8, 0);
    for (const ClassDecl& decl : unit_.classes) {
      if (decl.id <= 0) continue;
      if (decl.name != expr.typeName && !classDerivesFrom(decl.name, expr.typeName)) continue;
      emitConst(11, static_cast<uint64_t>(decl.id));
      emitRegOp(op::kEq, 12, 10, 11);
      emitBranchIfNonZero(12, ok);
    }
    emitHaltMinusOne();
    bindLabel(ok);
    bindLabel(done);
    loadTemp(0, refTemp);
    nextTemp_ = base;
    return;
  }
  const TypeKind target = expr.type;
  if (target == TypeKind::Fixed || expr.kids[0].type == TypeKind::Fixed) {
    compileFixedCast(expr);
    return;
  }
  if (target == TypeKind::Vector) failAt("vector cast is not supported");
  if (longDoubleType(target)) {
    compileLongDoubleSource(expr.kids[0]);
    return;
  }
  if (aggregateType(target)) failAt("cast target aggregate type is not supported");
  if (target == TypeKind::Ptr) {
    compileExpr(expr.kids[0]);
    return;
  }
  if (!supportedValueType(target)) failAt("cast target type is not supported by the ZCP3 subset");
  const TypeKind source = expr.kids[0].type;
  compileExpr(expr.kids[0]);
  emitConvertValue(source, target);
}

void Generator::compileMember(const Expr& expr) {
  if (aggregateType(expr.type)) {
    compileAddress(expr);
    return;
  }
  if (!supportedValueType(expr.type)) failAt("member type is not supported by the ZCP3 subset");
  const uint8_t width = widthForField(expr);
  if (width == 0) failAt("packed field width is not supported");
  if (expr.kids.empty()) failAt("member access has no base expression");
  const Expr& base = expr.kids[0];
  if (expr.prefix && aggregateType(base.type)) compileAddress(base);
  else compileExpr(base);
  if (expr.integer % 8 != 0) failAt("member offset is not byte aligned");
  const int64_t offset = expr.integer / 8;
  emitLoad(0, 0, width, offset);
  normalizeType(expr.type);
}

void Generator::compileNew(const Expr& expr) {
  if (expr.integer != -6) {
    if (expr.type == TypeKind::Ptr && classDecl(expr.text) != nullptr) {
      emitClassNew(expr);
      return;
    }
    failAt("class/new expressions are not supported by the ZCP3 subset");
  }
  if (expr.type == TypeKind::Set || expr.type == TypeKind::Map) {
    if (!expr.kids.empty()) failAt("set/map new accepts no arguments");
    if (expr.type == TypeKind::Set && expr.pointee == TypeKind::Struct) {
      failAt("set key cannot be a struct");
    }
    const std::size_t base = nextTemp_;
    const std::size_t ptrTemp = reserveTemp();
    emitConst(1, 32);
    helperCallSymbol("__zcp3_alloc");
    storeTemp(ptrTemp, 0);
    loadTemp(10, ptrTemp);
    emitZeroBytes(10, 32);
    loadTemp(0, ptrTemp);
    nextTemp_ = base;
    return;
  }
  if (expr.type == TypeKind::List) {
    if (!expr.kids.empty()) failAt("list new accepts no arguments");
    int elemStride = 8;
    if (expr.type == TypeKind::List && !expr.typeName.empty()) {
      {
        std::string elem;
        long long count = 0;
        if (splitFixedArrayText(expr.typeName, elem, count)) elemStride = fixedArrayWords(expr.typeName) * 8;
      }
      for (const StructDecl& decl : unit_.structs) {
        if (expr.typeName == decl.name) {
          elemStride = decl.packed && decl.bits > 0 ? (decl.bits + 7) / 8 : decl.words * 8;
          if (elemStride <= 0) elemStride = 8;
        }
      }
      for (const UnionDecl& decl : unit_.unions) {
        if (expr.typeName == decl.name) {
          elemStride = decl.bits > 0 ? (decl.bits + 7) / 8 : decl.words * 8;
          if (elemStride <= 0) elemStride = 8;
        }
      }
      if (closureTypeText(expr.typeName) || expr.typeName == "long double") elemStride = 16;
      {
        std::string velem;
        long long vcount = 0;
        if (splitVectorTypeText(expr.typeName, velem, vcount)) {
          elemStride = vectorWordsOf(expr.typeName) * 8;
        }
      }
    }
    const std::size_t base = nextTemp_;
    const std::size_t ptrTemp = reserveTemp();
    emitConst(1, 32);
    helperCallSymbol("__zcp3_alloc");
    storeTemp(ptrTemp, 0);
    loadTemp(10, ptrTemp);
    emitZeroBytes(10, 32);
    loadTemp(10, ptrTemp);
    emitConst(11, static_cast<uint64_t>(elemStride));
    emitStore(10, 11, 8, 24);
    loadTemp(0, ptrTemp);
    nextTemp_ = base;
    return;
  }
  if (expr.type != TypeKind::Array) {
    failAt("collection new only supports array and list in the ZCP3 subset");
  }
  if (expr.kids.size() != 1) failAt("array new requires one length expression");
  bool aggregateElement = false;
  const int stride = arrayStride(expr.typeName, aggregateElement);
  (void)aggregateElement;
  if (stride <= 0 || static_cast<uint64_t>(stride) > heapBytes_ - 8u) {
    failAt("array element size exceeds the ZCP3 heap");
  }
  const uint64_t maxCount = (heapBytes_ - 8u) / static_cast<uint64_t>(stride);
  const std::size_t base = nextTemp_;
  const std::size_t lenTemp = reserveTemp();
  const std::size_t ptrTemp = reserveTemp();
  compileExpr(expr.kids[0]);
  normalizeType(TypeKind::Long);
  storeTemp(lenTemp, 0);
  const int bad = newLabel();
  const int proceed = newLabel();
  emitConst(9, 0);
  emitRegOp(op::kLt, 10, 0, 9);
  emitBranchIfNonZero(10, bad);
  emitConst(9, maxCount);
  emitRegOp(op::kUlt, 10, 9, 0);
  emitBranchIfZero(10, proceed);
  bindLabel(bad);
  emitHaltMinusOne();
  bindLabel(proceed);
  loadTemp(1, lenTemp);
  emitConst(9, static_cast<uint64_t>(stride));
  emitRegOp(op::kMul, 1, 1, 9);
  emitConst(9, 8);
  emitRegOp(op::kAdd, 1, 1, 9);
  helperCallSymbol("__zcp3_alloc");
  storeTemp(ptrTemp, 0);
  loadTemp(10, lenTemp);
  emitStore(0, 10, 8, 0);
  emitConst(9, 8);
  emitRegOp(op::kAdd, 10, 0, 9);
  loadTemp(11, lenTemp);
  emitConst(9, static_cast<uint64_t>(stride));
  emitRegOp(op::kMul, 12, 11, 9);
  emitConst(13, 0);
  emitBlockOp(op::kRepeat, 0, 10, 13, 12);
  loadTemp(0, ptrTemp);
  nextTemp_ = base;
}

void Generator::compileCall(const Expr& expr) {
  if (expr.integer == -40) {
    if (expr.kids.size() != 1) failAt("raw reinterpret call needs one operand");
    compileExpr(expr.kids[0]);
    normalizeType(expr.type);
    return;
  }
  if (expr.integer == -50) {
    compileVectorCtor(expr);
    return;
  }
  if (expr.integer < 0) {
    if (expr.integer == -2 && expr.kids.size() == 1 && expr.kids[0].type == TypeKind::FixedArray) {
      compileExpr(expr.kids[0]);
      emitConst(0, static_cast<uint64_t>(fixedArrayLength(expr.kids[0].typeName)));
      normalizeType(expr.type);
      return;
    }
    if (expr.integer == -2 && expr.kids.size() == 1 &&
        (expr.kids[0].type == TypeKind::String || expr.kids[0].type == TypeKind::Array ||
         expr.kids[0].type == TypeKind::List || expr.kids[0].type == TypeKind::Set ||
         expr.kids[0].type == TypeKind::Map)) {
      compileExpr(expr.kids[0]);
      emitCheckNotNull(0);
      emitLoad(0, 0, 8, 0);
      normalizeType(expr.type);
      return;
    }
    if (expr.integer == -20 && expr.kids.size() == 2 && expr.kids[0].type == TypeKind::List) {
      const std::size_t base = nextTemp_;
      const std::size_t valTemp = reserveTemp();
      const std::size_t objTemp = reserveTemp();
      const TypeKind elem = expr.kids[0].pointee;
      const std::string elemName = expr.kids[0].typeName;
      if (longDoubleType(elem)) {
        const std::size_t valBlock = reserveTempBlock(2);
        compileLongDoubleSource(expr.kids[1]);
        storeLongDoubleTempFromR0(valBlock);
        emitMov(0, 63);
        const uint64_t offset = tempOffset(valBlock);
        if (offset != 0) {
          emitConst(9, offset);
          emitRegOp(op::kAdd, 0, 0, 9);
        }
        storeTemp(valTemp, 0);
      } else if (aggregateType(elem)) {
        compileAggregateSource(expr.kids[1], aggregateTypeBytes(elem, elemName));
        storeTemp(valTemp, 0);
      } else {
        compileExpr(expr.kids[1]);
        if (supportedValueType(elem)) emitConvertValue(expr.kids[1].type, elem);
        else normalizeType(expr.kids[1].type);
        storeTemp(valTemp, 0);
      }
      compileExpr(expr.kids[0]);
      storeTemp(objTemp, 0);
      loadTemp(9, objTemp);
      emitCheckNotNull(9);
      loadTemp(1, objTemp);
      if (aggregateType(elem)) {
        loadTemp(2, valTemp);
      } else {
        emitMov(0, 63);
        const uint64_t voff = tempOffset(valTemp);
        if (voff != 0) {
          emitConst(9, voff);
          emitRegOp(op::kAdd, 0, 0, 9);
        }
        emitMov(2, 0);
      }
      helperCallSymbol("__zcp3_list_push");
      emitConst(0, 0);
      nextTemp_ = base;
      (void)elemName;
      return;
    }
    if (expr.integer == -21 && expr.kids.size() == 1 && expr.kids[0].type == TypeKind::List) {
      const bool agg = aggregateType(expr.kids[0].pointee);
      const int unusedAgg = 0;
      (void)unusedAgg;
      const std::size_t base = nextTemp_;
      const std::size_t objTemp = reserveTemp();
      compileExpr(expr.kids[0]);
      storeTemp(objTemp, 0);
      loadTemp(9, objTemp);
      emitCheckNotNull(9);
      loadTemp(10, objTemp);
      emitLoad(11, 10, 8, 0);
      const int nonEmpty = newLabel();
      emitConst(12, 0);
      emitRegOp(op::kEq, 13, 11, 12);
      emitBranchIfZero(13, nonEmpty);
      emitConst(1, 2);
      emitConst(2, 0);
      helperCallSymbol("__zcp3_fail_make");
      emitFailureRoute(true);
      bindLabel(nonEmpty);
      loadTemp(10, objTemp);
      emitLoad(11, 10, 8, 0);
      emitConst(12, 1);
      emitRegOp(op::kSub, 11, 11, 12);
      emitStore(10, 11, 8, 0);
      emitLoad(12, 10, 8, 16);
      if (agg) emitLoad(14, 10, 8, 24);
      else emitConst(14, 8);
      emitRegOp(op::kMul, 13, 11, 14);
      emitRegOp(op::kAdd, 12, 12, 13);
      if (agg) emitMov(0, 12);
      else {
        emitLoad(0, 12, 8, 0);
        normalizeType(expr.type);
      }
      nextTemp_ = base;
      return;
    }
    if (expr.integer >= -26 && expr.integer <= -22 && expr.kids.size() >= 2) {
      compileCollectionCall(expr, static_cast<int>(expr.integer));
      return;
    }
    if (expr.integer == -10 && expr.kids.size() == 2) {
      compileSpanCtor(expr);
      return;
    }
    if (expr.integer == -11 && expr.kids.size() == 3) {
      compileSpanSub(expr);
      return;
    }
    if (expr.integer == -7) {
      compileFailOf(expr);
      return;
    }
    if (expr.integer == -30) {
      compileIndirectCall(expr);
      return;
    }
    if (expr.integer == -12 && expr.kids.size() == 3) {
      const std::size_t base = nextTemp_;
      const std::size_t objTemp = reserveTemp();
      const std::size_t startTemp = reserveTemp();
      const std::size_t countTemp = reserveTemp();
      compileExpr(expr.kids[0]);
      storeTemp(objTemp, 0);
      compileExpr(expr.kids[1]);
      normalizeType(TypeKind::Long);
      storeTemp(startTemp, 0);
      compileExpr(expr.kids[2]);
      normalizeType(TypeKind::Long);
      storeTemp(countTemp, 0);
      loadTemp(1, objTemp);
      loadTemp(2, startTemp);
      loadTemp(3, countTemp);
      helperCallSymbol("__zcp3_str_sub");
      nextTemp_ = base;
      return;
    }
    failAt("built-in/collection call kind " + std::to_string(expr.integer) +
           " is not supported by the ZCP3 subset");
  }
  if (static_cast<std::size_t>(expr.integer) >= unit_.functions.size()) {
    failAt("built-in or indirect calls are not supported by the ZCP3 subset");
  }
  const int targetIndex = static_cast<int>(expr.integer);
  const Function& target = unit_.functions[static_cast<std::size_t>(targetIndex)];
  /* A user-defined function may legally be named halt (many POSIX commands
     define halt(long): int as their exit helper).  Only the zero-argument
     intrinsic declaration/opcode is the builtin halt; a local body must go
     through the ordinary function call path. */
  const bool localHalt = target.name == "halt" && !target.imported && !target.body.empty();
  if (!localHalt && (target.name == "memory::fence" || target.name == "obr::os::svc" ||
      target.name == "obr::os::yield" || target.name == "halt" ||
      target.name.rfind("memory::", 0) == 0 ||
      target.name.rfind("obr::atomic::", 0) == 0 ||
      target.name.rfind("obr::zcp3::", 0) == 0 ||
      target.name == "obr::os::trapReturn" || target.name == "obr::os::trapSet" ||
      target.name == "obr::os::submit" || target.name == "obr::os::complete" ||
      target.name == "obr::os::waitAny" ||
      target.name == "obr::ui::clip" ||
      target.intrinsic)) {
    compileBuiltinCall(expr, target);
    return;
  }
  if (!supportedType(target.ret, target.retName)) {
    failAt("call to '" + target.name + "' has an unsupported return type");
  }
  if (aggregateType(target.ret) && target.retSlot < 0) {
    failAt("call to '" + target.name + "' has an aggregate return without destination slot");
  }
  std::size_t argWords = aggregateType(target.ret) ? 1u : 0u;
  for (std::size_t index = 0; index < target.params.size(); index += 1) {
    const Param& param = target.params[index];
    if (!supportedType(param.type, param.typeName)) {
      failAt("call to '" + target.name + "' has an unsupported parameter type");
    }
    const std::size_t words = param.mode != ParamMode::None
                                  ? 1u
                                  : static_cast<std::size_t>(valueWords(param.type, param.typeName));
    argWords += words;
  }
  if (expr.kids.size() != target.params.size()) {
    failAt("call argument count mismatch for '" + target.name + "'");
  }
  if (!target.imported && tryInlineCall(expr, target, targetIndex)) {
    return;
  }
  std::size_t symbolIndex = 0;
  if (target.imported) {
    const bool dynamicOk = target.dynamicImport && !target.module.empty();
    if ((kind_ == ZbinKind::Executable || kind_ == ZbinKind::Driver) && !dynamicOk) {
      failAt("unresolved external function '" + target.name +
             "' (compile with -c -zbin and link with obrld -zbin)");
    }
    if (kind_ == ZbinKind::Shared && target.module.empty()) {
      failAt("imported function '" + target.name + "' has no module name");
    }
    symbolIndex = ensureImportSymbol(target);
  } else {
    symbolIndex = functionSymbol(targetIndex);
  }
  const std::size_t base = nextTemp_;
  /* Leaf arguments with unchanged scalar types can be loaded straight into
     the argument registers, skipping the temp-slot store/reload pair. */
  if (!aggregateType(target.ret) && expr.kids.size() <= 8 && !target.fails) {
    bool direct = true;
    for (std::size_t index = 0; index < target.params.size(); index += 1) {
      const Param& param = target.params[index];
      const Expr& argument = expr.kids[index];
      if (param.mode != ParamMode::None || aggregateType(param.type) ||
          floatingType(param.type) || argument.type != param.type ||
          !isLeafExpr(argument)) {
        direct = false;
        break;
      }
    }
    if (direct) {
      for (std::size_t index = 0; index < expr.kids.size(); index += 1) {
        if (isZeroLeaf(expr.kids[index])) {
          emitMov(static_cast<uint8_t>(1 + index), kZeroReg);
        } else {
          compileLeafToReg(expr.kids[index], static_cast<uint8_t>(1 + index));
        }
      }
      emitSymbolCall(62, symbolIndex, 12);
      nextTemp_ = base;
      if (target.ret == TypeKind::Void) {
        emitConst(0, 0);
      } else {
        normalizeType(target.ret);
      }
      return;
    }
  }
  std::size_t firstRetTemp = 0;
  const int retWords = aggregateType(target.ret) ? valueWords(target.ret, target.retName) : 0;
  if (retWords > 0) firstRetTemp = reserveTempBlock(static_cast<std::size_t>(retWords));
  std::vector<std::size_t> wordSlots;
  wordSlots.reserve(argWords);
  for (std::size_t index = 0; index < target.params.size(); index += 1) {
    const Param& param = target.params[index];
    const Expr& argument = expr.kids[index];
    if (param.mode != ParamMode::None) {
      compileAddress(argument);
      const std::size_t slot = reserveTemp();
      storeTemp(slot, 0);
      wordSlots.push_back(slot);
      continue;
    }
    if (aggregateType(param.type)) {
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
  if (aggregateType(target.ret)) {
    const std::size_t destTemp = reserveTemp();
    emitMov(0, 63);
    const uint64_t offset = tempOffset(firstRetTemp);
    if (offset != 0) {
      emitConst(9, offset);
      emitRegOp(op::kAdd, 0, 0, 9);
    }
    storeTemp(destTemp, 0);
    callWords.push_back(destTemp);
  }
  callWords.insert(callWords.end(), wordSlots.begin(), wordSlots.end());
  emitInvokeWithWords(symbolIndex, callWords);
  if (target.fails) emitFailCheckFromR1(true, expr.ctorChain);
  nextTemp_ = base;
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
    normalizeType(target.ret);
  }
}

bool Generator::inlineEligibility(int index) {
  // Keep the system-image inline policy separate from address units.
  if (!freestanding_ || !optimize_) return false;
  if (index < 0 || static_cast<std::size_t>(index) >= unit_.functions.size()) return false;
  if (inlineEligible_.size() < unit_.functions.size()) {
    inlineEligible_.assign(unit_.functions.size(), static_cast<char>(-1));
    inlineCallSites_.assign(unit_.functions.size(), 0);
    std::function<void(const Expr&)> countExpr;
    std::function<void(const Stmt&)> countStmt;
    countExpr = [&](const Expr& expr) {
      if (expr.kind == Expr::Kind::Call && expr.integer >= 0 &&
          static_cast<std::size_t>(expr.integer) < unit_.functions.size()) {
        inlineCallSites_[static_cast<std::size_t>(expr.integer)] += 1;
      }
      for (const Expr& kid : expr.kids) countExpr(kid);
    };
    countStmt = [&](const Stmt& stmt) {
      countExpr(stmt.expr);
      for (const Stmt& inner : stmt.body) countStmt(inner);
      for (const Stmt& inner : stmt.other) countStmt(inner);
    };
    for (const Function& function : unit_.functions) {
      if (function.imported || function.intrinsic) continue;
      for (const Stmt& stmt : function.body) countStmt(stmt);
    }
  }
  const char cached = inlineEligible_[static_cast<std::size_t>(index)];
  if (cached != static_cast<char>(-1)) return cached == 1;
  const Function& fn = unit_.functions[static_cast<std::size_t>(index)];
  bool ok = true;
  if (fn.imported || fn.intrinsic || fn.body.empty() || fn.asyncFun || fn.fails ||
      fn.destruct || fn.deferFrame || fn.dtorFrame || !fn.owner.empty() || fn.isClosure ||
      fn.name == "main" || aggregateType(fn.ret) || !supportedType(fn.ret, fn.retName) ||
      fn.words > 24 || functionMayUseVolatile(fn)) {
    ok = false;
  }
  if (ok) {
    for (const Param& param : fn.params) {
      if (param.mode != ParamMode::None || aggregateType(param.type) ||
          !supportedType(param.type, param.typeName) || param.slot < 0) {
        ok = false;
        break;
      }
    }
  }
  int nodes = 0;
  std::function<void(const Expr&)> walkExpr;
  std::function<void(const Stmt&)> walkStmt;
  walkExpr = [&](const Expr& expr) {
    if (!ok) return;
    nodes += 1;
    if (nodes > 90) {
      ok = false;
      return;
    }
    if (expr.kind == Expr::Kind::FnAddr || expr.kind == Expr::Kind::VirtualCall ||
        expr.kind == Expr::Kind::Dispatch) {
      ok = false;
      return;
    }
    if (expr.kind == Expr::Kind::Call && expr.integer >= 0 &&
        static_cast<std::size_t>(expr.integer) < unit_.functions.size()) {
      const Function& callee = unit_.functions[static_cast<std::size_t>(expr.integer)];
      if (callee.fails || callee.name == "halt" || callee.name.rfind("obr::os::svc", 0) == 0) {
        ok = false;
        return;
      }
    }
    for (const Expr& kid : expr.kids) walkExpr(kid);
  };
  walkStmt = [&](const Stmt& stmt) {
    if (!ok) return;
    nodes += 1;
    if (nodes > 90) {
      ok = false;
      return;
    }
    switch (stmt.kind) {
      case Stmt::Kind::Block:
      case Stmt::Kind::Nop:
      case Stmt::Kind::Const:
      case Stmt::Kind::Expr:
      case Stmt::Kind::If:
      case Stmt::Kind::Decl:
      case Stmt::Kind::Return:
        break;
      default:
        ok = false;
        return;
    }
    if (stmt.kind == Stmt::Kind::Decl && stmt.recordSlot >= 0) {
      ok = false;
      return;
    }
    walkExpr(stmt.expr);
    for (const Stmt& inner : stmt.body) walkStmt(inner);
    for (const Stmt& inner : stmt.other) walkStmt(inner);
  };
  if (ok) {
    for (const Stmt& stmt : fn.body) walkStmt(stmt);
  }
  if (ok) {
    const int sites = inlineCallSites_[static_cast<std::size_t>(index)];
    const int limit = sites <= 3 ? 90 : (sites <= 8 ? 36 : 12);
    if (nodes > limit) ok = false;
  }
  inlineEligible_[static_cast<std::size_t>(index)] = ok ? 1 : 0;
  return ok;
}

bool Generator::tryInlineCall(const Expr& expr, const Function& target, int targetIndex) {
  if (!inlineEligibility(targetIndex)) return false;
  if (inlineFrames_.size() >= 4) return false;
  if (targetIndex == emittingFunctionIndex_) return false;
  if (std::find(activeInline_.begin(), activeInline_.end(), targetIndex) != activeInline_.end()) {
    return false;
  }
  if (expr.kids.size() != target.params.size()) return false;
  const std::size_t baseTemps = nextTemp_;
  const std::size_t slotCount = target.words > 0 ? static_cast<std::size_t>(target.words) : 1u;
  const std::size_t slotBase = reserveTempBlock(slotCount);
  for (std::size_t index = 0; index < target.params.size(); index += 1) {
    const Param& param = target.params[index];
    compileExpr(expr.kids[index]);
    emitConvertValue(expr.kids[index].type, param.type);
    if (param.slot < 0) failAt("inlined parameter has no frame slot");
    const uint64_t offset = tempOffset(slotBase + static_cast<std::size_t>(param.slot));
    emitStore(63, 0, 8, static_cast<int64_t>(offset));
  }
  const int returnLabel = newLabel();
  const Function* savedFn = currentFn_;
  const std::string savedFunction = currentFunction_;
  const std::string savedFile = currentFile_;
  const DebugSite savedSite = site_;
  const std::map<int, ParamMode> savedSlotModes = slotModes_;
  const bool savedFails = currentFails_;
  const bool savedAddressed = currentAddressed_;
  const bool savedBlockLower = blockLowerDisabled_;
  const int savedFnIndex = emittingFunctionIndex_;
  const std::string savedCtorBase = currentCtorBase_;
  inlineFrames_.push_back(InlineFrame{&target, slotBase, returnLabel});
  activeInline_.push_back(targetIndex);
  emittingFunctionIndex_ = targetIndex;
  currentFn_ = &target;
  currentFunction_ = target.name;
  currentFile_ = target.origin;
  site_.file = currentFile_;
  site_.function = target.name;
  site_.line = target.line > 0 ? target.line : 1;
  slotModes_.clear();
  currentFails_ = false;
  currentAddressed_ = false;
  blockLowerDisabled_ = true;
  currentCtorBase_.clear();
  nextTemp_ = slotBase + slotCount;
  try {
    compileStmtList(target.body);
  } catch (...) {
    inlineFrames_.pop_back();
    activeInline_.pop_back();
    currentFn_ = savedFn;
    currentFunction_ = savedFunction;
    currentFile_ = savedFile;
    site_ = savedSite;
    slotModes_ = savedSlotModes;
    currentFails_ = savedFails;
    currentAddressed_ = savedAddressed;
    blockLowerDisabled_ = savedBlockLower;
    emittingFunctionIndex_ = savedFnIndex;
    currentCtorBase_ = savedCtorBase;
    nextTemp_ = baseTemps;
    throw;
  }
  if (target.ret != TypeKind::Void) emitConst(0, 0);
  bindLabel(returnLabel);
  inlineFrames_.pop_back();
  activeInline_.pop_back();
  currentFn_ = savedFn;
  currentFunction_ = savedFunction;
  currentFile_ = savedFile;
  site_ = savedSite;
  slotModes_ = savedSlotModes;
  currentFails_ = savedFails;
  currentAddressed_ = savedAddressed;
  blockLowerDisabled_ = savedBlockLower;
  emittingFunctionIndex_ = savedFnIndex;
  currentCtorBase_ = savedCtorBase;
  nextTemp_ = baseTemps;
  if (target.ret == TypeKind::Void) emitConst(0, 0);
  return true;
}

void Generator::compileFailOf(const Expr& expr) {
  if (expr.kids.empty() || expr.kids.size() > 2) {
    failAt("fail.of requires a status and an optional note");
  }
  const std::size_t base = nextTemp_;
  const std::size_t codeTemp = reserveTemp();
  compileExpr(expr.kids[0]);
  emitConvertValue(expr.kids[0].type, TypeKind::Long);
  storeTemp(codeTemp, 0);
  std::size_t noteTemp = 0;
  const bool hasNote = expr.kids.size() > 1;
  if (hasNote) {
    noteTemp = reserveTemp();
    compileExpr(expr.kids[1]);
    storeTemp(noteTemp, 0);
  }
  loadTemp(1, codeTemp);
  if (hasNote) loadTemp(2, noteTemp);
  else emitConst(2, 0);
  helperCallSymbol("__zcp3_fail_make");
  nextTemp_ = base;
}

void Generator::resolveFnDesc(const std::string& desc, TypeKind& type, std::string& typeName) const {
  std::string text = desc;
  for (;;) {
    if (text.rfind("const ", 0) == 0) { text = text.substr(6); continue; }
    if (text.rfind("volatile ", 0) == 0) { text = text.substr(9); continue; }
    break;
  }
  typeName.clear();
  int fnFixedFrac = 0;
  std::string fnVecElem;
  long long fnVecCount = 0;
  const bool fnFixedDesc = splitFixedTypeText(text, fnFixedFrac);
  const bool fnVectorDesc = !fnFixedDesc && splitVectorTypeText(text, fnVecElem, fnVecCount);
  if (text == "void") type = TypeKind::Void;
  else if (text == "byte") type = TypeKind::Byte;
  else if (text == "short") type = TypeKind::Short;
  else if (text == "int") type = TypeKind::Int;
  else if (text == "long") type = TypeKind::Long;
  else if (text == "float") type = TypeKind::Float;
  else if (text == "double") type = TypeKind::Double;
  else if (text == "float32") type = TypeKind::Float32;
  else if (text == "long double") type = TypeKind::LongDouble;
  else if (text == "boolean") type = TypeKind::Boolean;
  else if (text == "char") type = TypeKind::Char;
  else if (text == "string") type = TypeKind::String;
  else if (text == "undefined") type = TypeKind::Undefined;
  else if (fnTypeText(text)) {
    type = TypeKind::Fn;
    typeName = text;
  } else if (closureTypeText(text)) {
    type = TypeKind::Closure;
    typeName = text;
  } else if (text.rfind("span[", 0) == 0 && text.back() == ']') {
    type = TypeKind::Span;
    typeName = text.substr(5, text.size() - 6);
  } else if (text.rfind("array[", 0) == 0) {
    std::string elem;
    long long count = 0;
    if (splitFixedArrayText(text, elem, count)) {
      type = TypeKind::FixedArray;
      typeName = text;
    } else {
      type = TypeKind::Array;
    }
  }
  else if (text.rfind("list[", 0) == 0) type = TypeKind::List;
  else if (text.rfind("set[", 0) == 0) type = TypeKind::Set;
  else if (text.rfind("map[", 0) == 0) type = TypeKind::Map;
  else if (fnFixedDesc) {
    type = TypeKind::Fixed;
    typeName = text;
  } else if (fnVectorDesc) {
    type = TypeKind::Vector;
    typeName = text;
  } else if (text.size() > 1 && text.back() == '*') {
    type = TypeKind::Ptr;
    std::size_t cut = text.size();
    while (cut > 0 && text[cut - 1] == '*') cut -= 1;
    typeName = text.substr(0, cut);
  } else {
    for (const EnumDecl& decl : unit_.enums) {
      if (decl.name == text) {
        type = decl.underlying;
        typeName = text;
        return;
      }
    }
    for (const StructDecl& decl : unit_.structs) {
      if (decl.name == text) {
        type = TypeKind::Struct;
        typeName = text;
        return;
      }
    }
    for (const UnionDecl& decl : unit_.unions) {
      if (decl.name == text) {
        type = TypeKind::Union;
        typeName = text;
        return;
      }
    }
    for (const ClassDecl& decl : unit_.classes) {
      if (decl.name == text) {
        type = TypeKind::Ptr;
        typeName = text;
        return;
      }
    }
    for (const InterfaceDecl& decl : unit_.interfaces) {
      if (decl.name == text) {
        type = TypeKind::Interface;
        typeName = text;
        return;
      }
    }
    failAt("unknown function pointer type descriptor '" + desc + "'");
  }
}

void Generator::compileIndirectCall(const Expr& expr) {
  if (expr.kids.empty()) failAt("indirect call is missing its callee");
  const Expr& callee = expr.kids[0];
  if (callee.type == TypeKind::Closure) {
    compileClosureCall(expr);
    return;
  }
  if (callee.type != TypeKind::Fn) failAt("indirect call target is not a function pointer");
  std::vector<std::string> params;
  std::string retDesc;
  if (!fnTypeParts(callee.typeName, params, retDesc)) {
    failAt("function pointer signature is malformed: " + callee.typeName);
  }
  if (params.size() + 1 != expr.kids.size()) {
    failAt("function pointer call argument count mismatch");
  }
  TypeKind retType = TypeKind::None;
  std::string retTypeName;
  resolveFnDesc(retDesc, retType, retTypeName);
  if (!supportedType(retType, retTypeName)) {
    failAt("function pointer call has an unsupported return type");
  }
  if (retType != expr.type || (aggregateType(retType) && retTypeName != expr.typeName)) {
    failAt("function pointer return type does not match the checked call");
  }
  const bool returnsAggregate = aggregateType(retType);
  const int retWords = returnsAggregate ? valueWords(retType, retTypeName) : 0;
  const bool callFails = fnTypeFails(callee.typeName);
  const std::size_t base = nextTemp_;
  std::size_t firstRetTemp = 0;
  if (retWords > 0) firstRetTemp = reserveTempBlock(static_cast<std::size_t>(retWords));
  const std::size_t targetTemp = reserveTemp();
  compileExpr(callee);
  storeTemp(targetTemp, 0);
  loadTemp(9, targetTemp);
  const int nonNull = newLabel();
  emitBranchIfNonZero(9, nonNull);
  emitConst(1, 4);
  emitConst(2, 0);
  helperCallSymbol("__zcp3_fail_make");
  emitFailureRoute(true);
  bindLabel(nonNull);
  std::vector<std::size_t> argSlots;
  for (std::size_t index = 0; index < params.size(); index += 1) {
    const Expr& argument = expr.kids[index + 1];
    std::string desc;
    const ParamMode mode = fnParamMode(params[index], desc);
    TypeKind want = TypeKind::None;
    std::string wantName;
    resolveFnDesc(desc, want, wantName);
    if (!supportedType(want, wantName)) {
      failAt("function pointer call has an unsupported parameter type");
    }
    if (mode != ParamMode::None) {
      compileAddress(argument);
      const std::size_t slot = reserveTemp();
      storeTemp(slot, 0);
      argSlots.push_back(slot);
      continue;
    }
    if (aggregateType(want)) {
      const int words = valueWords(want, wantName);
      const std::size_t srcTemp = reserveTemp();
      if (longDoubleType(want)) compileLongDoubleSource(argument);
      else compileAggregateSource(argument, words * 8);
      storeTemp(srcTemp, 0);
      for (int word = 0; word < words; word += 1) {
        const std::size_t slot = reserveTemp();
        loadTemp(9, srcTemp);
        emitLoad(10, 9, 8, static_cast<int64_t>(word) * 8);
        storeTemp(slot, 10);
        argSlots.push_back(slot);
      }
      continue;
    }
    compileExpr(argument);
    emitConvertValue(argument.type, want);
    const std::size_t slot = reserveTemp();
    storeTemp(slot, 0);
    argSlots.push_back(slot);
  }
  std::vector<std::size_t> callWords;
  callWords.reserve(argSlots.size() + 1);
  if (returnsAggregate) {
    const std::size_t destTemp = reserveTemp();
    emitMov(0, 63);
    const uint64_t offset = tempOffset(firstRetTemp);
    if (offset != 0) {
      emitConst(9, offset);
      emitRegOp(op::kAdd, 0, 0, 9);
    }
    storeTemp(destTemp, 0);
    callWords.push_back(destTemp);
  }
  callWords.insert(callWords.end(), argSlots.begin(), argSlots.end());
  loadTemp(12, targetTemp);
  emitInvokeWithWords(callWords, 12);
  if (callFails) emitFailCheckFromR1(true);
  nextTemp_ = base;
  if (retType == TypeKind::Void) {
    emitConst(0, 0);
  } else if (returnsAggregate) {
    emitMov(0, 63);
    const uint64_t offset = tempOffset(firstRetTemp);
    if (offset != 0) {
      emitConst(9, offset);
      emitRegOp(op::kAdd, 0, 0, 9);
    }
  } else {
    normalizeType(retType);
  }
}

void Generator::compileAggregateInit(const Expr& expr) {
  const StructDecl* decl = nullptr;
  for (const StructDecl& item : unit_.structs) {
    if (item.name == expr.typeName) decl = &item;
  }
  if (decl == nullptr) failAt("unknown aggregate type '" + expr.typeName + "'");
  const int bytes = aggregateBytes(expr);
  if (bytes <= 0) failAt("aggregate init has no bytes");
  const int words = (bytes + 7) / 8;
  const std::size_t block = reserveTempBlock(static_cast<std::size_t>(words));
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
  for (std::size_t index = 0; index < expr.kids.size(); index += 1) {
    if (index >= expr.labels.size()) failAt("aggregate init field labels are incomplete");
    const Field* field = nullptr;
    for (const Field& item : decl->fields) {
      if (item.name == expr.labels[index]) field = &item;
    }
    if (field == nullptr) failAt("aggregate init has unknown field '" + expr.labels[index] + "'");
    if (field->offset % 8 != 0) failAt("aggregate field offset is not byte aligned");
    const int64_t offset = field->offset / 8;
    const Expr& kid = expr.kids[index];
    if (longDoubleType(field->type)) {
      compileLongDoubleSource(kid);
      emitMov(11, 0);
      loadTemp(10, dstTemp);
      if (offset != 0) {
        emitConst(9, static_cast<uint64_t>(offset));
        emitRegOp(op::kAdd, 10, 10, 9);
      }
      emitCopyBytes(10, 11, 16);
    } else if (aggregateType(field->type)) {
      const int fieldBytes = aggregateTypeBytes(field->type, field->typeName);
      if (fieldBytes <= 0) failAt("aggregate field has no bytes");
      compileAggregateSource(kid, fieldBytes);
      emitMov(11, 0);
      loadTemp(10, dstTemp);
      if (offset != 0) {
        emitConst(9, static_cast<uint64_t>(offset));
        emitRegOp(op::kAdd, 10, 10, 9);
      }
      emitCopyBytes(10, 11, static_cast<uint64_t>(fieldBytes));
    } else {
      if (!supportedValueType(field->type) && field->type != TypeKind::Long) {
        failAt("aggregate scalar field type is not supported");
      }
      compileExpr(kid);
      emitConvertValue(kid.type, field->type);
      loadTemp(10, dstTemp);
      emitStore(10, 0, 8, offset);
    }
  }
  loadTemp(0, dstTemp);
}

std::size_t Generator::compileAggregateSource(const Expr& expr, int bytes) {
  if (expr.kind == Expr::Kind::AggregateInit) {
    compileAggregateInit(expr);
    return 0;
  }
  if (expr.kind == Expr::Kind::LitNull && bytes > 0) {
    const int words = (bytes + 7) / 8;
    const std::size_t block = reserveTempBlock(static_cast<std::size_t>(words));
    emitMov(10, 63);
    const uint64_t offset = tempOffset(block);
    if (offset != 0) {
      emitConst(9, offset);
      emitRegOp(op::kAdd, 10, 10, 9);
    }
    emitZeroBytes(10, static_cast<uint64_t>(bytes));
    emitMov(0, 10);
    return block;
  }
  compileExpr(expr);
  return 0;
}

void Generator::compileLambda(const Expr& expr) {
  if (expr.lambda == nullptr) failAt("lambda expression has no definition");
  const LambdaDef& def = *expr.lambda;
  if (def.functionIndex < 0 || static_cast<std::size_t>(def.functionIndex) >= unit_.functions.size()) {
    failAt("lambda function index is out of range");
  }
  int totalWords = 0;
  for (const ClosureCapture& capture : def.captures) {
    const int words = capture.words > 0 ? capture.words : valueWords(capture.type, capture.typeName);
    totalWords += words;
  }
  const std::size_t envTemp = reserveTemp();
  emitConst(0, 0);
  storeTemp(envTemp, 0);
  if (totalWords > 0) {
    emitConst(1, static_cast<uint64_t>(totalWords) * 8u);
    helperCallSymbol("__zcp3_alloc");
    storeTemp(envTemp, 0);
    int offset = 0;
    for (std::size_t index = 0; index < def.captures.size(); index += 1) {
      const ClosureCapture& capture = def.captures[index];
      if (index >= def.captureExprs.size()) failAt("lambda capture expression is missing");
      const Expr& valueExpr = def.captureExprs[index];
      const int words = capture.words > 0 ? capture.words : valueWords(capture.type, capture.typeName);
      if (words > 1 || aggregateType(capture.type)) {
        const std::size_t srcTemp = reserveTemp();
        compileAggregateSource(valueExpr, words * 8);
        storeTemp(srcTemp, 0);
        loadTemp(9, envTemp);
        if (offset != 0) {
          emitConst(10, static_cast<uint64_t>(offset));
          emitRegOp(op::kAdd, 9, 9, 10);
        }
        loadTemp(11, srcTemp);
        emitCopyBytes(9, 11, static_cast<uint64_t>(words) * 8u);
      } else {
        compileExpr(valueExpr);
        const std::size_t valueTemp = reserveTemp();
        storeTemp(valueTemp, 0);
        loadTemp(9, envTemp);
        loadTemp(10, valueTemp);
        emitStore(9, 10, 8, offset);
      }
      offset += words * 8;
    }
  }
  const std::size_t resultBlock = reserveTempBlock(2);
  emitSymbolAddress(10, functionSymbol(def.functionIndex));
  storeTemp(resultBlock, 10);
  loadTemp(11, envTemp);
  storeTemp(resultBlock + 1, 11);
  emitMov(0, 63);
  const uint64_t resultOffset = tempOffset(resultBlock);
  if (resultOffset != 0) {
    emitConst(9, resultOffset);
    emitRegOp(op::kAdd, 0, 0, 9);
  }
}

void Generator::compileClosureCall(const Expr& expr) {
  if (expr.kids.empty()) failAt("closure call is missing its callee");
  const Expr& callee = expr.kids[0];
  if (callee.type != TypeKind::Closure) failAt("closure call target is not a closure");
  std::vector<std::string> params;
  std::string retDesc;
  if (!fnTypeParts(callee.typeName, params, retDesc)) {
    failAt("closure signature is malformed: " + callee.typeName);
  }
  if (params.size() + 1 != expr.kids.size()) {
    failAt("closure call argument count mismatch");
  }
  TypeKind retType = TypeKind::None;
  std::string retTypeName;
  resolveFnDesc(retDesc, retType, retTypeName);
  if (!supportedType(retType, retTypeName)) {
    failAt("closure call has an unsupported return type");
  }
  if (retType != expr.type || (aggregateType(retType) && retTypeName != expr.typeName)) {
    failAt("closure return type does not match the checked call");
  }
  const bool returnsAggregate = aggregateType(retType);
  const int retWords = returnsAggregate ? valueWords(retType, retTypeName) : 0;
  const bool callFails = fnTypeFails(callee.typeName);
  const std::size_t base = nextTemp_;
  std::size_t firstRetTemp = 0;
  if (retWords > 0) firstRetTemp = reserveTempBlock(static_cast<std::size_t>(retWords));
  const std::size_t targetTemp = reserveTemp();
  const std::size_t envTemp = reserveTemp();
  compileExpr(callee);
  emitLoad(10, 0, 8, 0);
  emitLoad(11, 0, 8, 8);
  storeTemp(targetTemp, 10);
  storeTemp(envTemp, 11);
  loadTemp(9, targetTemp);
  const int nonNull = newLabel();
  emitBranchIfNonZero(9, nonNull);
  emitConst(1, 4);
  emitConst(2, 0);
  helperCallSymbol("__zcp3_fail_make");
  emitFailureRoute(true);
  bindLabel(nonNull);
  std::vector<std::size_t> argSlots;
  for (std::size_t index = 0; index < params.size(); index += 1) {
    const Expr& argument = expr.kids[index + 1];
    std::string desc;
    const ParamMode mode = fnParamMode(params[index], desc);
    TypeKind want = TypeKind::None;
    std::string wantName;
    resolveFnDesc(desc, want, wantName);
    if (!supportedType(want, wantName)) {
      failAt("closure call has an unsupported parameter type");
    }
    if (mode != ParamMode::None) {
      compileAddress(argument);
      const std::size_t slot = reserveTemp();
      storeTemp(slot, 0);
      argSlots.push_back(slot);
      continue;
    }
    if (aggregateType(want)) {
      const int words = valueWords(want, wantName);
      const std::size_t srcTemp = reserveTemp();
      if (longDoubleType(want)) compileLongDoubleSource(argument);
      else compileAggregateSource(argument, words * 8);
      storeTemp(srcTemp, 0);
      for (int word = 0; word < words; word += 1) {
        const std::size_t slot = reserveTemp();
        loadTemp(9, srcTemp);
        emitLoad(10, 9, 8, static_cast<int64_t>(word) * 8);
        storeTemp(slot, 10);
        argSlots.push_back(slot);
      }
      continue;
    }
    compileExpr(argument);
    emitConvertValue(argument.type, want);
    const std::size_t slot = reserveTemp();
    storeTemp(slot, 0);
    argSlots.push_back(slot);
  }
  std::vector<std::size_t> callWords;
  callWords.reserve(argSlots.size() + 2);
  if (returnsAggregate) {
    const std::size_t destTemp = reserveTemp();
    emitMov(0, 63);
    const uint64_t offset = tempOffset(firstRetTemp);
    if (offset != 0) {
      emitConst(9, offset);
      emitRegOp(op::kAdd, 0, 0, 9);
    }
    storeTemp(destTemp, 0);
    callWords.push_back(destTemp);
  }
  callWords.push_back(envTemp);
  callWords.insert(callWords.end(), argSlots.begin(), argSlots.end());
  loadTemp(12, targetTemp);
  emitInvokeWithWords(callWords, 12);
  if (callFails) emitFailCheckFromR1(true);
  nextTemp_ = base;
  if (retType == TypeKind::Void) {
    emitConst(0, 0);
  } else if (returnsAggregate) {
    emitMov(0, 63);
    const uint64_t offset = tempOffset(firstRetTemp);
    if (offset != 0) {
      emitConst(9, offset);
      emitRegOp(op::kAdd, 0, 0, 9);
    }
  } else {
    normalizeType(retType);
  }
}

void Generator::compileBuiltinCall(const Expr& expr, const Function& target) {
  if (target.name == "obr::zcp3::threadBase" && expr.kids.empty()) {
    emitMov(0, 61);
    return;
  }
  if (target.name == "memory::fence" && expr.kids.empty()) {
    Zcp3Instruction inst{};
    inst.opcode = op::kFence;
    addInst(inst);
    emitConst(0, 0);
    return;
  }
  if (target.name == "halt" && expr.kids.empty()) {
    Zcp3Instruction inst{};
    inst.opcode = op::kHalt;
    addInst(inst);
    emitConst(0, 0);
    return;
  }
  if ((target.name == "obr::os::yield" ||
       target.name == "obr::zcp3::yield") && expr.kids.empty()) {
    Zcp3Instruction inst{};
    inst.opcode = op::kYield;
    addInst(inst);
    emitConst(0, 0);
    return;
  }
  if (target.name == "obr::os::svc") {
    if (expr.kids.size() != 1) failAt("obr::os::svc requires one envelope pointer argument");
    compileExpr(expr.kids[0]);
    emitMov(9, 0);
    Zcp3Instruction inst{};
    inst.opcode = op::kSvc;
    inst.D = 0;
    inst.A = 9;
    addInst(inst);
    return;
  }
  auto requireArgs = [&](std::size_t count) {
    if (expr.kids.size() != count) {
      failAt(target.name + " requires " + std::to_string(count) + " arguments");
    }
  };
  auto evalToTemp = [&](std::size_t index, std::size_t temp) {
    compileExpr(expr.kids[index]);
    if (expr.kids[index].type != TypeKind::Float && expr.kids[index].type != TypeKind::Double) {
      normalizeType(TypeKind::Long);
    }
    storeTemp(temp, 0);
  };
  if (target.name == "obr::atomic::load" || target.name == "obr::atomic::store" ||
      target.name == "obr::atomic::cas" || target.name == "obr::atomic::fetchAdd") {
    if (target.name == "obr::atomic::load") {
      requireArgs(2);
      compileExpr(expr.kids[0]);
      emitMov(9, 0);
      emitLoad(0, 9, 8, 0);
      return;
    }
    if (target.name == "obr::atomic::store") {
      requireArgs(3);
      const std::size_t base = nextTemp_;
      const std::size_t valueTemp = reserveTemp();
      compileExpr(expr.kids[1]);
      normalizeType(TypeKind::Long);
      storeTemp(valueTemp, 0);
      compileExpr(expr.kids[0]);
      emitMov(9, 0);
      loadTemp(10, valueTemp);
      emitStore(9, 10, 8, 0);
      emitConst(0, 0);
      nextTemp_ = base;
      return;
    }
    if (target.name == "obr::atomic::cas") {
      requireArgs(4);
      const std::size_t base = nextTemp_;
      const std::size_t pTemp = reserveTemp();
      const std::size_t eTemp = reserveTemp();
      const std::size_t vTemp = reserveTemp();
      evalToTemp(0, pTemp);
      evalToTemp(1, eTemp);
      evalToTemp(2, vTemp);
      loadTemp(10, pTemp);
      loadTemp(11, eTemp);
      loadTemp(12, vTemp);
      Zcp3Instruction inst{};
      inst.opcode = op::kCas;
      inst.D = 0;
      inst.A = 10;
      inst.B = 11;
      inst.C = 12;
      addInst(inst);
      nextTemp_ = base;
      return;
    }
    requireArgs(3);
    const std::size_t base = nextTemp_;
    const std::size_t pTemp = reserveTemp();
    const std::size_t dTemp = reserveTemp();
    evalToTemp(0, pTemp);
    evalToTemp(1, dTemp);
    loadTemp(10, pTemp);
    loadTemp(11, dTemp);
    Zcp3Instruction inst{};
    inst.opcode = op::kFetchadd;
    inst.D = 0;
    inst.A = 10;
    inst.B = 11;
    addInst(inst);
    nextTemp_ = base;
    return;
  }
  if (target.name == "obr::os::trapReturn" || target.name == "obr::zcp3::trapReturn") {
    requireArgs(1);
    compileExpr(expr.kids[0]);
    emitMov(10, 0);
    Zcp3Instruction inst{};
    inst.opcode = op::kTrapret;
    inst.A = 10;
    addInst(inst);
    emitConst(0, 0);
    return;
  }
  if (target.name == "obr::os::trapSet" || target.name == "obr::zcp3::trapSet") {
    requireArgs(2);
    const std::size_t base = nextTemp_;
    const std::size_t aTemp = reserveTemp();
    const std::size_t bTemp = reserveTemp();
    evalToTemp(0, aTemp);
    evalToTemp(1, bTemp);
    loadTemp(10, aTemp);
    loadTemp(11, bTemp);
    Zcp3Instruction inst{};
    inst.opcode = op::kTrapset;
    inst.A = 10;
    inst.B = 11;
    addInst(inst);
    emitConst(0, 0);
    nextTemp_ = base;
    return;
  }
  if (target.name == "obr::os::submit" || target.name == "obr::zcp3::submit") {
    requireArgs(3);
    const std::size_t base = nextTemp_;
    const std::size_t aTemp = reserveTemp();
    const std::size_t bTemp = reserveTemp();
    const std::size_t cTemp = reserveTemp();
    evalToTemp(0, aTemp);
    evalToTemp(1, bTemp);
    evalToTemp(2, cTemp);
    loadTemp(10, aTemp);
    loadTemp(11, bTemp);
    loadTemp(12, cTemp);
    Zcp3Instruction inst{};
    inst.opcode = op::kSubmit;
    inst.D = 0;
    inst.A = 10;
    inst.B = 11;
    inst.C = 12;
    addInst(inst);
    nextTemp_ = base;
    return;
  }
  if (target.name == "obr::os::complete" || target.name == "obr::zcp3::complete") {
    requireArgs(4);
    const Expr& capExpr = expr.kids[3];
    if (capExpr.kind != Expr::Kind::LitInt || capExpr.integer <= 0) {
      failAt("complete capacity must be a positive integer literal");
    }
    const std::size_t base = nextTemp_;
    const std::size_t aTemp = reserveTemp();
    const std::size_t bTemp = reserveTemp();
    const std::size_t cTemp = reserveTemp();
    evalToTemp(0, aTemp);
    evalToTemp(1, bTemp);
    evalToTemp(2, cTemp);
    loadTemp(10, aTemp);
    loadTemp(11, bTemp);
    loadTemp(12, cTemp);
    Zcp3Instruction inst{};
    inst.opcode = op::kComplete;
    inst.D = 0;
    inst.A = 10;
    inst.B = 11;
    inst.C = 12;
    inst.I = static_cast<uint64_t>(capExpr.integer);
    addInst(inst);
    nextTemp_ = base;
    return;
  }
  if (target.name == "obr::os::waitAny" || target.name == "obr::zcp3::waitAny") {
    requireArgs(3);
    const std::size_t base = nextTemp_;
    const std::size_t aTemp = reserveTemp();
    const std::size_t bTemp = reserveTemp();
    const std::size_t cTemp = reserveTemp();
    evalToTemp(0, aTemp);
    evalToTemp(1, bTemp);
    evalToTemp(2, cTemp);
    loadTemp(10, aTemp);
    loadTemp(11, bTemp);
    loadTemp(12, cTemp);
    Zcp3Instruction inst{};
    inst.opcode = op::kWaitany;
    inst.D = 0;
    inst.A = 10;
    inst.B = 11;
    inst.C = 12;
    addInst(inst);
    nextTemp_ = base;
    return;
  }
  if (tryCompilePlatformIntrinsic(expr, target)) return;
  if (target.name.rfind("obr::zcp3::", 0) == 0) {
    const std::string shortName = target.name.substr(std::string("obr::zcp3::").size());
    if (shortName == "movev") {
      requireArgs(2);
      const std::size_t base = nextTemp_;
      const std::size_t aTemp = reserveTemp();
      const std::size_t bTemp = reserveTemp();
      evalToTemp(0, aTemp);
      evalToTemp(1, bTemp);
      loadTemp(10, aTemp);
      loadTemp(11, bTemp);
      Zcp3Instruction inst{};
      inst.opcode = op::kMovev;
      inst.D = 0;
      inst.A = 10;
      inst.B = 11;
      addInst(inst);
      nextTemp_ = base;
      return;
    }
    if (shortName == "locate") {
      requireArgs(4);
      const Expr& nthExpr = expr.kids[3];
      if (nthExpr.kind != Expr::Kind::LitInt || nthExpr.integer < 1) {
        failAt("locate nth occurrence must be an integer literal >= 1");
      }
      const std::size_t base = nextTemp_;
      const std::size_t aTemp = reserveTemp();
      const std::size_t bTemp = reserveTemp();
      const std::size_t cTemp = reserveTemp();
      evalToTemp(0, aTemp);
      evalToTemp(1, bTemp);
      evalToTemp(2, cTemp);
      loadTemp(10, aTemp);
      loadTemp(11, bTemp);
      loadTemp(12, cTemp);
      Zcp3Instruction inst{};
      inst.opcode = op::kLocate;
      inst.D = 0;
      inst.A = 10;
      inst.B = 11;
      inst.C = 12;
      inst.I = static_cast<uint64_t>(nthExpr.integer);
      addInst(inst);
      nextTemp_ = base;
      return;
    }
    if (shortName == "transcode") {
      requireArgs(3);
      const std::size_t base = nextTemp_;
      const std::size_t aTemp = reserveTemp();
      const std::size_t bTemp = reserveTemp();
      const std::size_t cTemp = reserveTemp();
      evalToTemp(0, aTemp);
      evalToTemp(1, bTemp);
      evalToTemp(2, cTemp);
      loadTemp(10, aTemp);
      loadTemp(11, bTemp);
      loadTemp(12, cTemp);
      Zcp3Instruction inst{};
      inst.opcode = op::kTranscode;
      inst.D = 0;
      inst.A = 10;
      inst.B = 11;
      inst.C = 12;
      addInst(inst);
      nextTemp_ = base;
      return;
    }
    if (shortName == "spreadPattern") {
      requireArgs(4);
      const Expr& lenExpr = expr.kids[2];
      if (lenExpr.kind != Expr::Kind::LitInt || lenExpr.integer < 1) {
        failAt("spreadPattern pattern length must be an integer literal >= 1");
      }
      const std::size_t base = nextTemp_;
      const std::size_t aTemp = reserveTemp();
      const std::size_t bTemp = reserveTemp();
      const std::size_t cTemp = reserveTemp();
      evalToTemp(0, aTemp);
      evalToTemp(1, bTemp);
      evalToTemp(3, cTemp);
      loadTemp(10, aTemp);
      loadTemp(11, bTemp);
      loadTemp(12, cTemp);
      Zcp3Instruction inst{};
      inst.opcode = op::kSpread;
      inst.D = 0;
      inst.A = 10;
      inst.B = 11;
      inst.C = 12;
      inst.I = static_cast<uint64_t>(lenExpr.integer);
      addInst(inst);
      nextTemp_ = base;
      return;
    }
    if (shortName == "vector") {
      requireArgs(4);
      const Expr& opExpr = expr.kids[3];
      if (opExpr.kind != Expr::Kind::LitInt || opExpr.integer < 0 || opExpr.integer > 3) {
        failAt("vector operator must be an integer literal 0..3");
      }
      const std::size_t base = nextTemp_;
      const std::size_t aTemp = reserveTemp();
      const std::size_t bTemp = reserveTemp();
      const std::size_t cTemp = reserveTemp();
      evalToTemp(0, aTemp);
      evalToTemp(1, bTemp);
      evalToTemp(2, cTemp);
      loadTemp(10, aTemp);
      loadTemp(11, bTemp);
      loadTemp(12, cTemp);
      Zcp3Instruction inst{};
      inst.opcode = op::kVector;
      inst.D = 0;
      inst.A = 10;
      inst.B = 11;
      inst.C = 12;
      inst.I = static_cast<uint64_t>(opExpr.integer);
      addInst(inst);
      nextTemp_ = base;
      return;
    }
    if (shortName == "nop") {
      requireArgs(0);
      Zcp3Instruction inst{};
      inst.opcode = op::kNop;
      addInst(inst);
      emitConst(0, 0);
      return;
    }
    if (shortName == "halt") {
      requireArgs(0);
      Zcp3Instruction inst{};
      inst.opcode = op::kHalt;
      addInst(inst);
      emitConst(0, 0);
      return;
    }
    if (shortName == "svc") {
      requireArgs(1);
      compileExpr(expr.kids[0]);
      emitMov(9, 0);
      Zcp3Instruction inst{};
      inst.opcode = op::kSvc;
      inst.D = 0;
      inst.A = 9;
      addInst(inst);
      return;
    }
    failAt("obr::zcp3 function '" + target.name + "' is not supported by the ZCP3 subset");
  }
  if (target.name.rfind("memory::", 0) == 0) {
    compileMemoryBuiltin(expr, target);
    return;
  }
  failAt("opcode/library function '" + target.name + "' is not supported by the ZCP3 subset");
}

void Generator::compileMemoryBuiltin(const Expr& expr, const Function& target) {
  const std::string& name = target.name;
  auto requireArgs = [&](std::size_t count) {
    if (expr.kids.size() != count) failAt(name + " requires " + std::to_string(count) + " arguments");
  };
  if (name == "memory::alloc") {
    compileMemoryAlloc(expr);
    return;
  }
  if (name == "memory::free") {
    compileMemoryFree(expr);
    return;
  }
  if (name == "memory::heapAvailable") {
    requireArgs(0);
    ensureHeap();
    emitSymbolAddress(9, heapPtrSymbol_);
    emitLoad(10, 9, 8, 0);
    emitSymbolAddress(9, heapBaseSymbol_, static_cast<int64_t>(heapBytes_));
    emitRegOp(op::kSub, 0, 9, 10);
    return;
  }
  if (name == "memory::heapMark") {
    requireArgs(0);
    helperCallSymbol("__zcp3_heap_mark");
    return;
  }
  if (name == "memory::heapRewind") {
    requireArgs(1);
    compileExpr(expr.kids[0]);
    emitMov(1, 0);
    helperCallSymbol("__zcp3_heap_rewind");
    return;
  }
  if (name == "memory::fence") {
    requireArgs(0);
    Zcp3Instruction inst{};
    inst.opcode = op::kFence;
    addInst(inst);
    emitConst(0, 0);
    return;
  }
  if (name == "memory::loadOctet" || name == "memory::load16" || name == "memory::load32" ||
      name == "memory::load64" || name == "memory::loadFloat32" || name == "memory::loadFloat64") {
    requireArgs(1);
    compileExpr(expr.kids[0]);
    normalizeType(TypeKind::Long);
    uint8_t width = 8;
    if (name == "memory::loadOctet") width = 1;
    else if (name == "memory::load16") width = 2;
    else if (name == "memory::load32" || name == "memory::loadFloat32") width = 4;
    emitLoad(0, 0, width, 0);
    if (width == 1) {
      emitConst(9, 56);
      emitRegOp(op::kShl, 0, 0, 9);
      emitRegOp(op::kSar, 0, 0, 9);
    }
    return;
  }
  if (name == "memory::storeOctet" || name == "memory::store16" || name == "memory::store32" ||
      name == "memory::store64" || name == "memory::storeFloat32" || name == "memory::storeFloat64") {
    requireArgs(2);
    const std::size_t base = nextTemp_;
    const std::size_t valueTemp = reserveTemp();
    const std::size_t addressTemp = reserveTemp();
    compileExpr(expr.kids[0]);
    if (name == "memory::storeFloat64") emitConvertValue(expr.kids[0].type, TypeKind::Double);
    else normalizeType(TypeKind::Long);
    storeTemp(valueTemp, 0);
    compileExpr(expr.kids[1]);
    normalizeType(TypeKind::Long);
    storeTemp(addressTemp, 0);
    loadTemp(9, addressTemp);
    loadTemp(10, valueTemp);
    uint8_t width = 8;
    if (name == "memory::storeOctet") width = 1;
    else if (name == "memory::store16") width = 2;
    else if (name == "memory::store32" || name == "memory::storeFloat32") width = 4;
    emitStore(9, 10, width, 0);
    emitConst(0, 0);
    nextTemp_ = base;
    return;
  }
  if (name == "memory::hertz") {
    requireArgs(1);
    const std::size_t base = nextTemp_;
    const std::size_t valueTemp = reserveTemp();
    compileExpr(expr.kids[0]);
    normalizeType(TypeKind::Long);
    storeTemp(valueTemp, 0);
    ensureMemClockSymbols();
    const int skip = newLabel();
    loadTemp(9, valueTemp);
    emitConst(10, 1);
    emitRegOp(op::kLt, 11, 9, 10);
    emitBranchIfNonZero(11, skip);
    emitConst(10, 1000000000ULL);
    emitRegOp(op::kUlt, 11, 10, 9);
    emitBranchIfNonZero(11, skip);
    emitSymbolAddress(10, memClockHertzSymbol_, 0);
    emitStore(10, 9, 8, 0);
    emitSymbolAddress(10, memClockExecutedSymbol_, 0);
    emitLoad(11, 10, 8, 0);
    emitConst(9, 1);
    emitRegOp(op::kAdd, 11, 11, 9);
    emitStore(10, 11, 8, 0);
    bindLabel(skip);
    emitConst(0, 0);
    nextTemp_ = base;
    return;
  }
  if (name == "memory::metric") {
    requireArgs(1);
    const std::size_t base = nextTemp_;
    const std::size_t kindTemp = reserveTemp();
    compileExpr(expr.kids[0]);
    normalizeType(TypeKind::Long);
    storeTemp(kindTemp, 0);
    ensureMemClockSymbols();
    const int kindOne = newLabel();
    const int invalid = newLabel();
    const int done = newLabel();
    loadTemp(9, kindTemp);
    emitConst(10, 0);
    emitRegOp(op::kEq, 11, 9, 10);
    const int kindZero = newLabel();
    emitBranchIfNonZero(11, kindZero);
    emitConst(10, 1);
    emitRegOp(op::kEq, 11, 9, 10);
    emitBranchIfNonZero(11, kindOne);
    emitJump(invalid);
    bindLabel(kindZero);
    emitSymbolAddress(10, memClockExecutedSymbol_, 0);
    emitLoad(11, 10, 8, 0);
    emitConst(9, 1);
    emitRegOp(op::kAdd, 11, 11, 9);
    emitStore(10, 11, 8, 0);
    emitSymbolAddress(10, memClockHertzSymbol_, 0);
    emitLoad(0, 10, 8, 0);
    emitJump(done);
    bindLabel(kindOne);
    emitSymbolAddress(10, memClockExecutedSymbol_, 0);
    emitLoad(11, 10, 8, 0);
    emitConst(9, 1);
    emitRegOp(op::kAdd, 11, 11, 9);
    emitStore(10, 11, 8, 0);
    emitMov(0, 11);
    emitJump(done);
    bindLabel(invalid);
    emitConst(0, static_cast<uint64_t>(-1));
    bindLabel(done);
    nextTemp_ = base;
    return;
  }
  if (name == "memory::move" || name == "memory::moveBytes") {
    requireArgs(3);
    const std::size_t base = nextTemp_;
    const std::size_t toTemp = reserveTemp();
    const std::size_t fromTemp = reserveTemp();
    const std::size_t countTemp = reserveTemp();
    compileExpr(expr.kids[0]);
    normalizeType(TypeKind::Long);
    storeTemp(toTemp, 0);
    compileExpr(expr.kids[1]);
    normalizeType(TypeKind::Long);
    storeTemp(fromTemp, 0);
    compileExpr(expr.kids[2]);
    normalizeType(TypeKind::Long);
    storeTemp(countTemp, 0);
    loadTemp(10, toTemp);
    loadTemp(11, fromTemp);
    loadTemp(12, countTemp);
    const int bad = newLabel();
    const int zero = newLabel();
    const int done = newLabel();
    emitConst(9, 0);
    emitRegOp(op::kLt, 13, 12, 9);
    emitBranchIfNonZero(13, bad);
    emitConst(9, kBlockLimit);
    emitRegOp(op::kUlt, 13, 9, 12);
    emitBranchIfNonZero(13, bad);
    emitConst(9, 0);
    emitRegOp(op::kEq, 13, 12, 9);
    emitBranchIfNonZero(13, zero);
    emitBlockOp(op::kMove, 0, 10, 11, 12);
    emitJump(done);
    bindLabel(bad);
    emitConst(0, static_cast<uint64_t>(-22));
    emitJump(done);
    bindLabel(zero);
    emitConst(0, 0);
    bindLabel(done);
    nextTemp_ = base;
    return;
  }
  if (name == "memory::repeat") {
    requireArgs(3);
    const std::size_t base = nextTemp_;
    const std::size_t toTemp = reserveTemp();
    const std::size_t valueTemp = reserveTemp();
    const std::size_t countTemp = reserveTemp();
    compileExpr(expr.kids[0]);
    normalizeType(TypeKind::Long);
    storeTemp(toTemp, 0);
    compileExpr(expr.kids[1]);
    normalizeType(TypeKind::Long);
    storeTemp(valueTemp, 0);
    compileExpr(expr.kids[2]);
    normalizeType(TypeKind::Long);
    storeTemp(countTemp, 0);
    loadTemp(10, toTemp);
    loadTemp(11, valueTemp);
    loadTemp(12, countTemp);
    const int bad = newLabel();
    const int zero = newLabel();
    const int done = newLabel();
    emitConst(9, 0);
    emitRegOp(op::kLt, 13, 12, 9);
    emitBranchIfNonZero(13, bad);
    emitConst(9, kBlockLimit);
    emitRegOp(op::kUlt, 13, 9, 12);
    emitBranchIfNonZero(13, bad);
    emitConst(9, 0);
    emitRegOp(op::kEq, 13, 12, 9);
    emitBranchIfNonZero(13, zero);
    emitBlockOp(op::kRepeat, 0, 10, 11, 12);
    emitJump(done);
    bindLabel(bad);
    emitConst(0, static_cast<uint64_t>(-22));
    emitJump(done);
    bindLabel(zero);
    emitConst(0, 0);
    bindLabel(done);
    nextTemp_ = base;
    return;
  }
  if (name == "memory::compare") {
    requireArgs(3);
    const std::size_t base = nextTemp_;
    const std::size_t leftTemp = reserveTemp();
    const std::size_t rightTemp = reserveTemp();
    const std::size_t countTemp = reserveTemp();
    compileExpr(expr.kids[0]);
    normalizeType(TypeKind::Long);
    storeTemp(leftTemp, 0);
    compileExpr(expr.kids[1]);
    normalizeType(TypeKind::Long);
    storeTemp(rightTemp, 0);
    compileExpr(expr.kids[2]);
    normalizeType(TypeKind::Long);
    storeTemp(countTemp, 0);
    loadTemp(10, leftTemp);
    loadTemp(11, rightTemp);
    loadTemp(12, countTemp);
    const int bad = newLabel();
    const int zero = newLabel();
    const int done = newLabel();
    emitConst(9, 0);
    emitRegOp(op::kLt, 13, 12, 9);
    emitBranchIfNonZero(13, bad);
    emitConst(9, kBlockLimit);
    emitRegOp(op::kUlt, 13, 9, 12);
    emitBranchIfNonZero(13, bad);
    emitConst(9, 0);
    emitRegOp(op::kEq, 13, 12, 9);
    emitBranchIfNonZero(13, zero);
    emitBlockOp(op::kCompare, 0, 10, 11, 12);
    emitJump(done);
    bindLabel(bad);
    emitConst(0, static_cast<uint64_t>(-22));
    emitJump(done);
    bindLabel(zero);
    emitConst(0, 0);
    bindLabel(done);
    nextTemp_ = base;
    return;
  }
  if (name == "memory::sum16") {
    requireArgs(3);
    const std::size_t base = nextTemp_;
    const std::size_t addrTemp = reserveTemp();
    const std::size_t countTemp = reserveTemp();
    const std::size_t seedTemp = reserveTemp();
    compileExpr(expr.kids[0]);
    normalizeType(TypeKind::Long);
    storeTemp(addrTemp, 0);
    compileExpr(expr.kids[1]);
    normalizeType(TypeKind::Long);
    storeTemp(countTemp, 0);
    compileExpr(expr.kids[2]);
    normalizeType(TypeKind::Long);
    storeTemp(seedTemp, 0);
    loadTemp(10, addrTemp);
    loadTemp(11, countTemp);
    loadTemp(12, seedTemp);
    const int bad = newLabel();
    const int done = newLabel();
    emitConst(9, 0);
    emitRegOp(op::kLt, 13, 11, 9);
    emitBranchIfNonZero(13, bad);
    emitConst(9, kBlockLimit);
    emitRegOp(op::kUlt, 13, 9, 11);
    emitBranchIfNonZero(13, bad);
    emitBlockOp(op::kSum16, 0, 10, 11, 12);
    emitJump(done);
    bindLabel(bad);
    emitConst(0, static_cast<uint64_t>(-22));
    bindLabel(done);
    nextTemp_ = base;
    return;
  }
  if (name == "memory::span") {
    requireArgs(4);
    const std::size_t base = nextTemp_;
    const std::size_t addrTemp = reserveTemp();
    const std::size_t countTemp = reserveTemp();
    const std::size_t lowTemp = reserveTemp();
    const std::size_t highTemp = reserveTemp();
    compileExpr(expr.kids[0]);
    normalizeType(TypeKind::Long);
    storeTemp(addrTemp, 0);
    compileExpr(expr.kids[1]);
    normalizeType(TypeKind::Long);
    storeTemp(countTemp, 0);
    compileExpr(expr.kids[2]);
    normalizeType(TypeKind::Long);
    storeTemp(lowTemp, 0);
    compileExpr(expr.kids[3]);
    normalizeType(TypeKind::Long);
    storeTemp(highTemp, 0);
    loadTemp(10, addrTemp);
    loadTemp(11, countTemp);
    loadTemp(20, lowTemp);
    loadTemp(21, highTemp);
    const int bad = newLabel();
    const int zero = newLabel();
    const int normal = newLabel();
    const int done = newLabel();
    emitConst(9, 0);
    emitRegOp(op::kLt, 12, 11, 9);
    emitBranchIfNonZero(12, bad);
    emitConst(9, kBlockLimit);
    emitRegOp(op::kUlt, 12, 9, 11);
    emitBranchIfNonZero(12, bad);
    for (const uint8_t reg : {static_cast<uint8_t>(20), static_cast<uint8_t>(21)}) {
      emitConst(9, 0);
      emitRegOp(op::kLt, 12, reg, 9);
      emitBranchIfNonZero(12, bad);
      emitConst(9, 255);
      emitRegOp(op::kUlt, 12, 9, reg);
      emitBranchIfNonZero(12, bad);
    }
    emitRegOp(op::kUlt, 12, 21, 20);
    emitBranchIfNonZero(12, zero);
    emitConst(9, 0);
    emitRegOp(op::kEq, 12, 11, 9);
    emitBranchIfNonZero(12, zero);
    emitJump(normal);
    bindLabel(bad);
    emitConst(0, static_cast<uint64_t>(-22));
    emitJump(done);
    bindLabel(zero);
    emitConst(0, 0);
    emitJump(done);
    bindLabel(normal);
    emitRegOp(op::kEq, 12, 20, 21);
    const int general = newLabel();
    emitBranchIfZero(12, general);
    emitBlockOp(op::kSpan, 0, 10, 11, 20);
    emitJump(done);
    bindLabel(general);
    // Scalar fallback for an arbitrary inclusive range. count is validated > 0
    // here, so iterate address-to-end and derive the index once at exit.
    emitMov(24, 20);                          // low
    // widthPlusOne = high - low + 1 (both bytes validated, high >= low)
    emitRegOp(op::kSub, 25, 21, 20);
    emitConst(9, 1);
    emitRegOp(op::kAdd, 25, 25, 9);
    constexpr uint64_t step = 1;
    emitConst(9, step);
    emitRegOp(op::kMul, 23, 11, 9);           // count * step
    emitRegOp(op::kAdd, 23, 10, 23);          // end address
    emitMov(28, 10);                          // current address
    const int head = newLabel();
    const int loopDone = newLabel();
    bindLabel(head);
    emitLoad(29, 28, 1, 0);
    emitRegOp(op::kSub, 27, 29, 24);
    emitRegOp(op::kUlt, 27, 27, 25);
    emitBranchIfZero(27, loopDone);
    emitRegOp(op::kAdd, 28, 28, 9);
    emitRegOp(op::kUlt, 27, 28, 23);
    emitBranchIfNonZero(27, head);
    bindLabel(loopDone);
    emitRegOp(op::kSub, 26, 28, 10);
    emitMov(0, 26);
    bindLabel(done);
    nextTemp_ = base;
    return;
  }
  if (name == "memory::scanv") {
    requireArgs(4);
    const std::size_t base = nextTemp_;
    const std::size_t addrTemp = reserveTemp();
    const std::size_t countTemp = reserveTemp();
    const std::size_t stateTemp = reserveTemp();
    const std::size_t needleTemp = reserveTemp();
    compileExpr(expr.kids[0]);
    normalizeType(TypeKind::Long);
    storeTemp(addrTemp, 0);
    compileExpr(expr.kids[1]);
    normalizeType(TypeKind::Long);
    storeTemp(countTemp, 0);
    compileExpr(expr.kids[2]);
    normalizeType(TypeKind::Long);
    storeTemp(stateTemp, 0);
    compileExpr(expr.kids[3]);
    normalizeType(TypeKind::Long);
    storeTemp(needleTemp, 0);
    loadTemp(10, addrTemp);
    loadTemp(11, countTemp);
    loadTemp(12, stateTemp);
    loadTemp(13, needleTemp);
    const int bad = newLabel();
    const int zero = newLabel();
    const int done = newLabel();
    emitConst(9, 0);
    emitRegOp(op::kLt, 14, 11, 9);
    emitBranchIfNonZero(14, bad);
    emitConst(9, kBlockLimit);
    emitRegOp(op::kUlt, 14, 9, 11);
    emitBranchIfNonZero(14, bad);
    emitConst(9, 0);
    emitRegOp(op::kEq, 14, 11, 9);
    emitBranchIfNonZero(14, zero);
    loadTemp(1, addrTemp);
    loadTemp(2, countTemp);
    loadTemp(3, stateTemp);
    helperCallSymbol("__zcp3_scanv_check");
    emitBranchIfNonZero(0, bad);
    loadTemp(1, addrTemp);
    loadTemp(2, countTemp);
    loadTemp(3, stateTemp);
    loadTemp(4, needleTemp);
    helperCallSymbol("__zcp3_scanv_safe");
    emitJump(done);
    bindLabel(bad);
    emitConst(0, static_cast<uint64_t>(-22));
    emitJump(done);
    bindLabel(zero);
    emitConst(0, 0);
    bindLabel(done);
    nextTemp_ = base;
    return;
  }
  if (name == "memory::spread") {
    requireArgs(5);
    const std::size_t base = nextTemp_;
    const std::size_t cellsTemp = reserveTemp();
    const std::size_t attrsTemp = reserveTemp();
    const std::size_t srcTemp = reserveTemp();
    const std::size_t attrTemp = reserveTemp();
    const std::size_t countTemp = reserveTemp();
    auto evalLong = [&](std::size_t index, std::size_t temp) {
      compileExpr(expr.kids[index]);
      normalizeType(TypeKind::Long);
      storeTemp(temp, 0);
    };
    evalLong(0, cellsTemp);
    evalLong(1, attrsTemp);
    evalLong(2, srcTemp);
    evalLong(3, attrTemp);
    evalLong(4, countTemp);
    loadTemp(1, cellsTemp);
    loadTemp(2, attrsTemp);
    loadTemp(3, srcTemp);
    loadTemp(4, attrTemp);
    loadTemp(5, countTemp);
    helperCallSymbol("__zcp3_spread_expand");
    nextTemp_ = base;
    return;
  }
  if (name == "memory::scan") {
    requireArgs(4);
    const std::size_t base = nextTemp_;
    const std::size_t addrTemp = reserveTemp();
    const std::size_t countTemp = reserveTemp();
    const std::size_t modeTemp = reserveTemp();
    const std::size_t stateTemp = reserveTemp();
    auto evalLong = [&](std::size_t index, std::size_t temp) {
      compileExpr(expr.kids[index]);
      normalizeType(TypeKind::Long);
      storeTemp(temp, 0);
    };
    evalLong(0, addrTemp);
    evalLong(1, countTemp);
    evalLong(2, modeTemp);
    evalLong(3, stateTemp);
    loadTemp(1, addrTemp);
    loadTemp(2, countTemp);
    loadTemp(3, modeTemp);
    loadTemp(4, stateTemp);
    helperCallSymbol(kScanHelper);
    nextTemp_ = base;
    return;
  }
  failAt("memory function '" + name + "' is not supported by the ZCP3 subset");
}

}  // namespace zcp3
}  // namespace obr
