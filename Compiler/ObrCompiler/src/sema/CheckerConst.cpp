#include "Checker.hpp"

#include "../Diagnostic.hpp"
#include "../Utf8.hpp"
#include "../intrinsic/Intrinsic.hpp"
#include "../type/SoftFloat.hpp"
#include "../type/Type.hpp"

#include <algorithm>
#include <bit>
#include <cmath>
#include <cstdint>
#include <limits>
#include <map>
#include <set>
#include <string>
#include <vector>

namespace obr {
namespace sema {

  bool Checker::constScalar(TypeKind type) const {
    return type == TypeKind::Byte || type == TypeKind::Short || type == TypeKind::Int || type == TypeKind::Long
      || type == TypeKind::UShort || type == TypeKind::UInt || type == TypeKind::ULong
      || type == TypeKind::Float || type == TypeKind::Double
      || type == TypeKind::Float32 || type == TypeKind::LongDouble
      || type == TypeKind::Boolean || type == TypeKind::Char
      || type == TypeKind::String || type == TypeKind::Struct || type == TypeKind::Ptr;
  }

  Expr Checker::makeIntConstant(long long value, TypeKind type) {
    Expr expr;
    expr.kind = Expr::Kind::LitInt;
    expr.integer = value;
    expr.type = type;
    return expr;
  }

  Expr Checker::makeFloatConstant(double value, TypeKind type) {
    Expr expr;
    expr.kind = Expr::Kind::LitFloat;
    expr.number = value;
    expr.type = type;
    return expr;
  }

  Expr Checker::makeFloat32Constant(std::uint32_t bits) {
    Expr expr;
    expr.kind = Expr::Kind::LitFloat;
    expr.type = TypeKind::Float32;
    expr.float32Bits = bits;
    return expr;
  }

  Expr Checker::makeLongDoubleConstant(Float128Bits bits) {
    Expr expr;
    expr.kind = Expr::Kind::LitFloat;
    expr.type = TypeKind::LongDouble;
    expr.float128Lo = bits.lo;
    expr.float128Hi = bits.hi;
    return expr;
  }

  Expr Checker::makeBoolConstant(bool value) {
    Expr expr;
    expr.kind = Expr::Kind::LitBool;
    expr.integer = value ? 1 : 0;
    expr.type = TypeKind::Boolean;
    return expr;
  }

  bool Checker::constantTrue(const Expr& expr) {
    if (expr.kind == Expr::Kind::LitBool) return expr.integer != 0;
    if (expr.kind == Expr::Kind::LitInt || expr.kind == Expr::Kind::LitChar) return expr.integer != 0;
    if (expr.kind == Expr::Kind::LitFloat) {
      if (expr.type == TypeKind::Float32) return (expr.float32Bits & 0x7fffffffu) != 0;
      if (expr.type == TypeKind::LongDouble) {
        return (expr.float128Lo | (expr.float128Hi & 0x7fffffffffffffffULL)) != 0;
      }
      return expr.number != 0.0;
    }
    fail("常量条件必须是标量");
  }

  long long Checker::constantInteger(const Expr& expr) {
    if (expr.kind == Expr::Kind::LitInt || expr.kind == Expr::Kind::LitChar) return expr.integer;
    fail("常量这里需要整数");
  }

  double Checker::constantDouble(const Expr& expr) {
    if (expr.kind == Expr::Kind::LitFloat) {
      if (expr.type == TypeKind::Float32) {
        const std::uint64_t converted = softfloat::f32ToF64(expr.float32Bits);
        return std::bit_cast<double>(converted);
      }
      if (expr.type == TypeKind::LongDouble) {
        const std::uint64_t converted =
            softfloat::f128ToF64(Float128Bits{expr.float128Lo, expr.float128Hi});
        return std::bit_cast<double>(converted);
      }
      return expr.number;
    }
    if (expr.kind == Expr::Kind::LitInt || expr.kind == Expr::Kind::LitChar
      || expr.kind == Expr::Kind::LitBool) {
      if (isUnsigned(expr.type)) return static_cast<double>(static_cast<unsigned long long>(expr.integer));
      return static_cast<double>(expr.integer);
    }
    fail("常量这里需要数值");
  }

  std::uint32_t Checker::constantToF32Bits(const Expr& expr) {
    if (expr.type == TypeKind::Float32 && expr.kind == Expr::Kind::LitFloat) return expr.float32Bits;
    if (expr.kind == Expr::Kind::LitFloat && (expr.type == TypeKind::Float || expr.type == TypeKind::Double)) {
      return softfloat::f64ToF32(std::bit_cast<std::uint64_t>(expr.number));
    }
    if (expr.kind == Expr::Kind::LitFloat && expr.type == TypeKind::LongDouble) {
      return softfloat::f128ToF32(Float128Bits{expr.float128Lo, expr.float128Hi});
    }
    if (expr.kind == Expr::Kind::LitInt || expr.kind == Expr::Kind::LitChar
      || expr.kind == Expr::Kind::LitBool) {
      if (isUnsigned(expr.type)) {
        return softfloat::f32FromUnsigned64(static_cast<std::uint64_t>(expr.integer));
      }
      return softfloat::f32FromSigned64(static_cast<std::uint64_t>(expr.integer));
    }
    fail("常量不能转成 float32");
  }

  Float128Bits Checker::constantToF128Bits(const Expr& expr) {
    if (expr.type == TypeKind::LongDouble && expr.kind == Expr::Kind::LitFloat) {
      return Float128Bits{expr.float128Lo, expr.float128Hi};
    }
    if (expr.kind == Expr::Kind::LitFloat && expr.type == TypeKind::Float32) {
      return softfloat::f32ToF128(expr.float32Bits);
    }
    if (expr.kind == Expr::Kind::LitFloat && (expr.type == TypeKind::Float || expr.type == TypeKind::Double)) {
      return softfloat::f64ToF128(std::bit_cast<std::uint64_t>(expr.number));
    }
    if (expr.kind == Expr::Kind::LitInt || expr.kind == Expr::Kind::LitChar
      || expr.kind == Expr::Kind::LitBool) {
      if (isUnsigned(expr.type)) {
        return softfloat::f128FromUnsigned64(static_cast<std::uint64_t>(expr.integer));
      }
      return softfloat::f128FromSigned64(static_cast<std::uint64_t>(expr.integer));
    }
    fail("常量不能转成 long double");
  }

  double Checker::constantToBinary64(const Expr& expr) {
    return constantDouble(expr);
  }

  bool Checker::stringConstantText(const Expr& expr, std::string& text) const {
    if (expr.kind == Expr::Kind::LitString) {
      text = expr.text;
      return true;
    }
    if (expr.kind == Expr::Kind::LitStringStatic) {
      if (unitStrings_ == nullptr || expr.integer < 0 || expr.integer >= static_cast<long long>(unitStrings_->size())) {
        fail("字符串常量编号越界");
      }
      text = (*unitStrings_)[static_cast<std::size_t>(expr.integer)];
      return true;
    }
    return false;
  }

  long long Checker::wrapBits(long long value, int bits, bool signedType) {
    if (bits >= 64) return value;
    const unsigned long long mask = (1ULL << bits) - 1;
    const unsigned long long raw = static_cast<unsigned long long>(value) & mask;
    if (signedType && (raw & (1ULL << (bits - 1))) != 0) {
      return static_cast<long long>(raw | ~mask);
    }
    return static_cast<long long>(raw);
  }

  long long Checker::constantAsInteger(const Expr& expr) {
    if (expr.kind == Expr::Kind::LitFloat) {
      if (expr.type == TypeKind::Float32) {
        const FloatToIntResult result = softfloat::f32ToSigned64(expr.float32Bits);
        if (!result.ok) {
          if (result.reason == FloatToIntResult::Reason::Nan || result.reason == FloatToIntResult::Reason::Inf) {
            fail("浮点常量不是有限数");
          }
          fail("浮点常量超出 64 位整数范围");
        }
        return static_cast<long long>(result.bits);
      }
      if (expr.type == TypeKind::LongDouble) {
        const FloatToIntResult result =
            softfloat::f128ToSigned64(Float128Bits{expr.float128Lo, expr.float128Hi});
        if (!result.ok) {
          if (result.reason == FloatToIntResult::Reason::Nan || result.reason == FloatToIntResult::Reason::Inf) {
            fail("浮点常量不是有限数");
          }
          fail("浮点常量超出 64 位整数范围");
        }
        return static_cast<long long>(result.bits);
      }
      if (!std::isfinite(expr.number)) fail("浮点常量不是有限数");
      const double truncated = std::trunc(expr.number);
      if (truncated < -9223372036854775808.0 || truncated >= 9223372036854775808.0) {
        fail("浮点常量超出 64 位整数范围");
      }
      return static_cast<long long>(truncated);
    }
    return constantInteger(expr);
  }

  Expr Checker::castConstant(Expr value, TypeKind target) {
    if (target == TypeKind::Boolean) return makeBoolConstant(constantTrue(value));
    if (target == TypeKind::Float32) return makeFloat32Constant(constantToF32Bits(value));
    if (target == TypeKind::LongDouble) return makeLongDoubleConstant(constantToF128Bits(value));
    if (target == TypeKind::Float || target == TypeKind::Double) {
      return makeFloatConstant(constantDouble(value), target);
    }
    if (isUnsigned(target) && value.kind == Expr::Kind::LitFloat
      && (value.type == TypeKind::Float32 || value.type == TypeKind::LongDouble)) {
      const FloatToIntResult result = value.type == TypeKind::Float32
        ? softfloat::f32ToUnsigned64(value.float32Bits)
        : softfloat::f128ToUnsigned64(Float128Bits{value.float128Lo, value.float128Hi});
      if (!result.ok) {
        if (result.reason == FloatToIntResult::Reason::Nan || result.reason == FloatToIntResult::Reason::Inf) {
          fail("浮点常量不是有限值");
        }
        fail("浮点常量超出目标无符号整数范围");
      }
      return makeIntConstant(wrapBits(static_cast<long long>(result.bits), intBits(target), false), target);
    }
    if (target == TypeKind::Long) return makeIntConstant(constantAsInteger(value), target);
    if (target == TypeKind::ULong) return makeIntConstant(wrapBits(constantAsInteger(value), 64, false), target);
    if (target == TypeKind::UInt) return makeIntConstant(wrapBits(constantAsInteger(value), 32, false), target);
    if (target == TypeKind::UShort) return makeIntConstant(wrapBits(constantAsInteger(value), 16, false), target);
    if (target == TypeKind::Int) return makeIntConstant(wrapBits(constantAsInteger(value), 32, true), target);
    if (target == TypeKind::Short) return makeIntConstant(wrapBits(constantAsInteger(value), 16, true), target);
    if (target == TypeKind::Byte) return makeIntConstant(wrapBits(constantAsInteger(value), 8, false), target);
    if (target == TypeKind::Char) {
      const long long number = wrapBits(constantAsInteger(value), 21, false);
      if (number > 0x10FFFF) fail("char 常量超出 Unicode 范围");
      return makeIntConstant(number, target);
    }
    fail("常量不支持这个转换目标");
  }

  Expr Checker::foldBinary(Tok op, const Expr& left, const Expr& right) {
    if (op == Tok::And || op == Tok::Or) {
      const bool l = constantTrue(left);
      const bool r = constantTrue(right);
      return makeBoolConstant(op == Tok::And ? (l && r) : (l || r));
    }
    const auto coerceConstLiteral = [](const Expr& value, TypeKind target) {
      if (isUnsigned(target) && !isUnsigned(value.type) && value.kind == Expr::Kind::LitInt) {
        const long long number = value.integer;
        const int bits = intBits(target);
        if (number >= 0 && (bits >= 64 || static_cast<unsigned long long>(number) <= ((1ULL << bits) - 1))) {
          return true;
        }
      }
      return false;
    };
    Expr l = left;
    Expr r = right;
    if (isUnsigned(l.type) && !isUnsigned(r.type) && coerceConstLiteral(r, l.type)) r.type = l.type;
    if (isUnsigned(r.type) && !isUnsigned(l.type) && coerceConstLiteral(l, r.type)) l.type = r.type;
    if (op == Tok::Eq || op == Tok::Ne || op == Tok::Lt || op == Tok::Le || op == Tok::Gt || op == Tok::Ge) {
      if (l.type != r.type) fail("常量比较两侧类型必须相同");
      bool result = false;
      if (l.type == TypeKind::String) {
        if (op != Tok::Eq && op != Tok::Ne) fail("常量字符串只支持 == 和 !=");
        std::string leftText;
        std::string rightText;
        if (!stringConstantText(l, leftText) || !stringConstantText(r, rightText)) {
          fail("常量字符串比较只支持字面量或 const string");
        }
        result = op == Tok::Eq ? leftText == rightText : leftText != rightText;
        return makeBoolConstant(result);
      }
      if (l.type == TypeKind::Float32) {
        const std::uint32_t lv = constantToF32Bits(l);
        const std::uint32_t rv = constantToF32Bits(r);
        if (op == Tok::Eq) result = softfloat::f32Eq(lv, rv);
        else if (op == Tok::Ne) result = !softfloat::f32Eq(lv, rv);
        else if (op == Tok::Lt) result = softfloat::f32Lt(lv, rv);
        else if (op == Tok::Le) result = softfloat::f32Le(lv, rv);
        else if (op == Tok::Gt) result = softfloat::f32Lt(rv, lv);
        else result = softfloat::f32Le(rv, lv);
      } else if (l.type == TypeKind::LongDouble) {
        const Float128Bits lv = constantToF128Bits(l);
        const Float128Bits rv = constantToF128Bits(r);
        if (op == Tok::Eq) result = softfloat::f128Eq(lv, rv);
        else if (op == Tok::Ne) result = !softfloat::f128Eq(lv, rv);
        else if (op == Tok::Lt) result = softfloat::f128Lt(lv, rv);
        else if (op == Tok::Le) result = softfloat::f128Le(lv, rv);
        else if (op == Tok::Gt) result = softfloat::f128Lt(rv, lv);
        else result = softfloat::f128Le(rv, lv);
      } else if (l.type == TypeKind::Float || l.type == TypeKind::Double) {
        const double lv = constantDouble(l);
        const double rv = constantDouble(r);
        if (op == Tok::Eq) result = lv == rv;
        else if (op == Tok::Ne) result = lv != rv;
        else if (op == Tok::Lt) result = lv < rv;
        else if (op == Tok::Le) result = lv <= rv;
        else if (op == Tok::Gt) result = lv > rv;
        else result = lv >= rv;
      } else if (isUnsigned(l.type)) {
        const unsigned long long lv = static_cast<unsigned long long>(constantInteger(l));
        const unsigned long long rv = static_cast<unsigned long long>(constantInteger(r));
        if (op == Tok::Eq) result = lv == rv;
        else if (op == Tok::Ne) result = lv != rv;
        else if (op == Tok::Lt) result = lv < rv;
        else if (op == Tok::Le) result = lv <= rv;
        else if (op == Tok::Gt) result = lv > rv;
        else result = lv >= rv;
      } else if (integral(l.type) || l.type == TypeKind::Char || l.type == TypeKind::Boolean) {
        const long long lv = constantInteger(l);
        const long long rv = constantInteger(r);
        if (op == Tok::Eq) result = lv == rv;
        else if (op == Tok::Ne) result = lv != rv;
        else if (op == Tok::Lt) result = lv < rv;
        else if (op == Tok::Le) result = lv <= rv;
        else if (op == Tok::Gt) result = lv > rv;
        else result = lv >= rv;
      } else {
        fail("常量比较只支持数值、char 和 boolean");
      }
      return makeBoolConstant(result);
    }
    if (op == Tok::Plus && (left.type == TypeKind::String || right.type == TypeKind::String
      || left.type == TypeKind::Char || right.type == TypeKind::Char)) {
      auto textOf = [&](const Expr& value) -> std::string {
        if (value.kind == Expr::Kind::LitString) return value.text;
        if (value.kind == Expr::Kind::LitStringStatic) {
          if (value.integer < 0 || value.integer >= static_cast<long long>(unitStrings_->size())) fail("字符串常量编号越界");
          return (*unitStrings_)[static_cast<std::size_t>(value.integer)];
        }
        if (value.kind == Expr::Kind::LitChar) {
          std::string text;
          appendUtf8(text, static_cast<std::uint32_t>(value.integer));
          return text;
        }
        fail("常量字符串拼接只支持 string 和 char");
      };
      Expr out;
      out.kind = Expr::Kind::LitString;
      out.type = TypeKind::String;
      out.text = textOf(left) + textOf(right);
      return out;
    }
    const auto unsignedMask = [](TypeKind type) -> unsigned long long {
      const int bits = intBits(type);
      return bits >= 64 ? ~0ULL : ((1ULL << bits) - 1);
    };
    if (op == Tok::BitAnd || op == Tok::BitOr || op == Tok::BitXor
      || op == Tok::Shl || op == Tok::Shr || op == Tok::UShr) {
      if (!integral(l.type) || !integral(r.type)) fail("常量位运算只能用于整数");
      if (op == Tok::Shl || op == Tok::Shr || op == Tok::UShr) {
        long long count = constantInteger(r);
        if (count < 0) fail("常量移位计数不能是负数");
        count %= (isUnsigned(l.type) && l.type == TypeKind::ULong) ? 64 : 32;
        if (isUnsigned(l.type)) {
          const int bits = intBits(l.type);
          const unsigned long long mask = unsignedMask(l.type);
          unsigned long long value = static_cast<unsigned long long>(constantInteger(l)) & mask;
          unsigned long long out = 0;
          if (op == Tok::Shl) out = value << count;
          else out = value >> count;
          out &= mask;
          return makeIntConstant(static_cast<long long>(out), l.type);
        }
        const long long lv = constantInteger(l);
        __int128 out = 0;
        if (op == Tok::Shl) out = static_cast<__int128>(lv) << count;
        else if (op == Tok::Shr) out = static_cast<__int128>(lv) >> count;
        else out = static_cast<__int128>(static_cast<unsigned long long>(lv) & 4294967295ULL) >> count;
        if (out < std::numeric_limits<long long>::min() || out > std::numeric_limits<long long>::max()) {
          fail("常量位运算超出 64 位");
        }
        return makeIntConstant(static_cast<long long>(out), TypeKind::Int);
      }
      if (isUnsigned(l.type) || isUnsigned(r.type)) {
        if (l.type != r.type) fail("常量比较两侧类型必须相同");
        const unsigned long long mask = unsignedMask(l.type);
        const unsigned long long lv = static_cast<unsigned long long>(constantInteger(l)) & mask;
        const unsigned long long rv = static_cast<unsigned long long>(constantInteger(r)) & mask;
        unsigned long long out = 0;
        if (op == Tok::BitAnd) out = lv & rv;
        else if (op == Tok::BitOr) out = lv | rv;
        else out = lv ^ rv;
        out &= mask;
        return makeIntConstant(static_cast<long long>(out), l.type);
      }
      const long long lv = constantInteger(l);
      const long long rv = constantInteger(r);
      __int128 out = 0;
      if (op == Tok::BitAnd) out = lv & rv;
      else if (op == Tok::BitOr) out = lv | rv;
      else out = lv ^ rv;
      if (out < std::numeric_limits<long long>::min() || out > std::numeric_limits<long long>::max()) {
        fail("常量位运算超出 64 位");
      }
      return makeIntConstant(static_cast<long long>(out), TypeKind::Int);
    }
    if (!numeric(l.type) || !numeric(r.type)) fail("常量算术只能用于数值");
    const TypeKind result = promote(l.type, r.type);
    if (result == TypeKind::Float32) {
      if (op == Tok::Percent) fail("float32 不支持 % 运算（ZCP3 后端未实现 fmod）");
      if (op == Tok::Pow) fail("float32 不支持 ** 幂运算（ZCP3 后端未实现 fpow）");
      const std::uint32_t lv = constantToF32Bits(l);
      const std::uint32_t rv = constantToF32Bits(r);
      std::uint32_t out = 0;
      if (op == Tok::Plus) out = softfloat::f32Add(lv, rv);
      else if (op == Tok::Minus) out = softfloat::f32Sub(lv, rv);
      else if (op == Tok::Star) out = softfloat::f32Mul(lv, rv);
      else if (op == Tok::Slash) {
        out = softfloat::f32Div(lv, rv);
      } else {
        fail("常量还不支持这个运算符");
      }
      return makeFloat32Constant(out);
    }
    if (result == TypeKind::LongDouble) {
      if (op == Tok::Percent) fail("long double 不支持 % 运算（ZCP3 后端未实现 fmod）");
      if (op == Tok::Pow) fail("long double 不支持 ** 幂运算（ZCP3 后端未实现 fpow）");
      const Float128Bits lv = constantToF128Bits(l);
      const Float128Bits rv = constantToF128Bits(r);
      Float128Bits out{};
      if (op == Tok::Plus) out = softfloat::f128Add(lv, rv);
      else if (op == Tok::Minus) out = softfloat::f128Sub(lv, rv);
      else if (op == Tok::Star) out = softfloat::f128Mul(lv, rv);
      else if (op == Tok::Slash) {
        out = softfloat::f128Div(lv, rv);
      } else {
        fail("常量还不支持这个运算符");
      }
      return makeLongDoubleConstant(out);
    }
    if (op == Tok::Pow || result == TypeKind::Float || result == TypeKind::Double) {
      const double lv = constantDouble(l);
      const double rv = constantDouble(r);
      double out = 0;
      if (op == Tok::Plus) out = lv + rv;
      else if (op == Tok::Minus) out = lv - rv;
      else if (op == Tok::Star) out = lv * rv;
      else if (op == Tok::Slash) {
        if (rv == 0.0) fail("常量除以 0");
        out = lv / rv;
      } else if (op == Tok::Percent) {
        if (rv == 0.0) fail("常量除以 0");
        out = std::fmod(lv, rv);
      } else if (op == Tok::Pow) {
        out = std::pow(lv, rv);
      } else {
        fail("常量还不支持这个运算符");
      }
      if (!std::isfinite(out)) fail("常量浮点结果不是有限数");
      const TypeKind type = result == TypeKind::Float ? TypeKind::Float : TypeKind::Double;
      return makeFloatConstant(out, type);
    }
    if (isUnsigned(result)) {
      const unsigned long long mask = unsignedMask(result);
      const unsigned long long lv = static_cast<unsigned long long>(constantInteger(l)) & mask;
      const unsigned long long rv = static_cast<unsigned long long>(constantInteger(r)) & mask;
      unsigned long long out = 0;
      if (op == Tok::Plus) out = lv + rv;
      else if (op == Tok::Minus) out = lv - rv;
      else if (op == Tok::Star) out = lv * rv;
      else if (op == Tok::Slash) {
        if (rv == 0) fail("常量除以 0");
        out = lv / rv;
      } else if (op == Tok::Percent) {
        if (rv == 0) fail("常量除以 0");
        out = lv % rv;
      } else {
        fail("常量还不支持这个运算符");
      }
      out &= mask;
      return makeIntConstant(static_cast<long long>(out), result);
    }
    const __int128 lv = constantInteger(l);
    const __int128 rv = constantInteger(r);
    __int128 out = 0;
    if (op == Tok::Plus) out = lv + rv;
    else if (op == Tok::Minus) out = lv - rv;
    else if (op == Tok::Star) out = lv * rv;
    else if (op == Tok::Slash) {
      if (rv == 0) fail("常量除以 0");
      out = lv / rv;
    } else if (op == Tok::Percent) {
      if (rv == 0) fail("常量除以 0");
      out = lv % rv;
    } else {
      fail("常量还不支持这个运算符");
    }
    if (out < std::numeric_limits<long long>::min() || out > std::numeric_limits<long long>::max()) {
      fail("常量整数运算超出 64 位");
    }
    long long value = static_cast<long long>(out);
    if (result == TypeKind::Byte) value = wrapBits(value, 8, false);
    return makeIntConstant(value, result);
  }

  Expr Checker::foldLayoutBuiltin(const Expr& expr) {
    if (!zcp3_ && (expr.type == TypeKind::Float32 || expr.type == TypeKind::LongDouble)) {
      fail(std::string(nameOf(expr.type)) + " 只在 ZCP3/ZBIN 后端支持（-legacy 不支持）");
    }
    if (!zcp3_ && expr.type == TypeKind::FixedArray) {
      fail("定长数组 array[T, N] 只在 ZCP3/ZBIN 后端支持（-legacy 不支持）");
    }
    if (!zcp3_ && expr.type == TypeKind::Fixed) {
      fail("定点 fixed[F] 只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
    }
    if (!zcp3_ && expr.type == TypeKind::Vector) {
      fail("向量 vector[T, N] 只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
    }
    TypeKind kind = expr.type;
    TypeKind pointee = expr.pointee;
    int ptrDepth = expr.ptrDepth;
    TypeKind alt = expr.alt;
    std::string typeName = expr.typeName;
    std::string altName = expr.altName;
    resolveType(kind, pointee, ptrDepth, typeName);
    repair(kind, pointee, ptrDepth, alt, typeName, altName);
    /* M-A：sizeof/offsetof/alignof 的唯一求值点：普通表达式与常量上下文都从这里走，
       同一结果（Sema 期折成 LitInt(long)，零运行时、零新指令）。单位是位。 */
    if (expr.text == "offsetof") {
      if (expr.labels.size() != 1) fail("offsetof 要写成 offsetof(类型, 字段名)");
      return makeIntConstant(layoutFieldOffset(kind, pointee, typeName, expr.labels[0]), TypeKind::Long);
    }
    const long long value = expr.text == "alignof"
      ? layoutAlign(kind, pointee, typeName)
      : layoutSpan(kind, pointee, typeName);
    return makeIntConstant(value, TypeKind::Long);
  }

  long long Checker::layoutSpan(TypeKind kind, TypeKind pointee, const std::string& typeName) {
    /* 存储跨度（槽粒度）：标量/指针/引用一槽 64；struct = 字段数×64（嵌套就地展开）；
       class =（对象头 + 字段数）×64，即 new 的分配跨度（v2 含 1 字头、v1 无头）。
       M-G：packed 结构体 = 字段宽度和上取整到 8 位（位）；union = 成员 sizeof 最大值。 */
    if (kind == TypeKind::Void) fail("void 没有大小");
    if (kind == TypeKind::Struct) {
      const StructDecl* decl = findStruct(typeName);
      if (decl != nullptr && decl->packed) return decl->bits;
      return static_cast<long long>(structWords(typeName)) * 64;
    }
    if (kind == TypeKind::Union) return unionBits(typeName);
    /* 方向 A：定长数组 sizeof 是 64 位字补齐后的存储跨度 */
    if (kind == TypeKind::FixedArray) return static_cast<long long>(fixedArrayWords(typeName)) * 64;
    if (kind == TypeKind::Fixed) return 64;
    if (kind == TypeKind::Vector) return static_cast<long long>(vectorWords(typeName)) * 64;
    /* M-B：span 是两字值（元素位地址 + 元素个数），槽跨度 2×64。
       方向 A：closure 是两字值（代码入口 + 环境指针），同 128。 */
    if (kind == TypeKind::Span || kind == TypeKind::Closure) return 128;
    if (kind == TypeKind::Float32) return 32;
    if (kind == TypeKind::LongDouble) return 128;
    if (kind == TypeKind::Ptr && !typeName.empty() && pointee != TypeKind::Void) {
      const ClassDecl* decl = findClass(typeName);
      if (decl != nullptr) return static_cast<long long>(decl->headerWords + decl->fields.size()) * 64;
      return 64;
    }
    if (kind == TypeKind::Ptr && pointee == TypeKind::Void && !typeName.empty()) {
      /* `类型*` 是指针一槽；类名/接口名本身是引用，再写 * 是非法形态。 */
      if (findClass(typeName) != nullptr) fail("类名本身就是指针 " + typeName);
      if (findInterface(typeName) != nullptr) fail("接口本身就是引用，不能再写 *");
      if (findStruct(typeName) == nullptr && findEnum(typeName) == nullptr) fail("没有类型 " + typeName);
      return 64;
    }
    if (kind == TypeKind::None && !typeName.empty()) {
      if (const StructDecl* decl = findStruct(typeName)) {
        if (decl->packed) return decl->bits;
        return static_cast<long long>(structWords(typeName)) * 64;
      }
      if (findUnion(typeName) != nullptr) return unionBits(typeName);
      const ClassDecl* decl = findClass(typeName);
      if (decl != nullptr) return static_cast<long long>(decl->headerWords + decl->fields.size()) * 64;
      if (findEnum(typeName) != nullptr || findInterface(typeName) != nullptr) return 64;
      fail("没有类型 " + typeName);
    }
    if (kind == TypeKind::None) fail("sizeof 缺少类型");
    return 64;
  }

  long long Checker::alignOfDesc(TypeKind kind, TypeKind pointee, const std::string& typeName, bool object) {
    if (kind == TypeKind::Void) fail("void 没有大小");
    /* 解析期具名类型 kind=None（typeName 持名）；泛型替换后是 Struct/Ptr(类名) 等具象形态。 */
    const bool named = kind == TypeKind::None && !typeName.empty();
    const bool classRef = kind == TypeKind::Ptr && pointee != TypeKind::Void && !typeName.empty();
    if (object && (named || classRef)) {
      const ClassDecl* classDecl = findClass(typeName);
      if (classDecl != nullptr) {
        long long align = 0;
        for (const Field& field : classDecl->fields) {
          const long long width = alignOfDesc(field.type, field.pointee, field.typeName, false);
          if (width > align) align = width;
        }
        return align < 1 ? 64 : align;
      }
    }
    if (kind == TypeKind::FixedArray) {
      std::string elem;
      long long count = 0;
      if (!splitFixedArrayText(typeName, elem, count)) fail("定长数组类型不完整 " + typeName);
      std::string inner;
      long long innerCount = 0;
      if (splitFixedArrayText(elem, inner, innerCount)) {
        return alignOfDesc(TypeKind::FixedArray, TypeKind::None, elem, false);
      }
      {
        int frac = 0;
        if (splitFixedTypeText(elem, frac)) return 64;
        std::string velem;
        long long vcount = 0;
        if (splitVectorTypeText(elem, velem, vcount)) {
          return alignOfDesc(TypeKind::Vector, TypeKind::None, elem, false);
        }
      }
      const TypeKind elemKind = kindOfName(elem);
      return alignOfDesc(elemKind, TypeKind::None, elem, false);
    }
    if (kind == TypeKind::Fixed) return 64;
    if (kind == TypeKind::Vector) {
      std::string elem;
      long long count = 0;
      if (!splitVectorTypeText(typeName, elem, count)) fail("向量类型不完整 " + typeName);
      if (elem == "byte" || elem == "boolean") return 8;
      if (elem == "short" || elem == "ushort") return 16;
      if (elem == "int" || elem == "char" || elem == "uint" || elem == "float32") return 32;
      if (elem == "long" || elem == "ulong" || elem == "float" || elem == "double"
        || elem == "usize" || elem == "isize") return 64;
      fail("vector 元素类型没有自然对齐 " + elem);
    }
    if (kind == TypeKind::Struct || named) {
      const StructDecl* decl = findStruct(typeName);
      if (decl != nullptr) {
        /* M-G：packed 结构体没有填充，自然对齐是八位组（8 位）。 */
        if (decl->packed) return 8;
        long long align = 0;
        for (const Field& field : decl->fields) {
          const long long width = alignOfDesc(field.type, field.pointee, field.typeName, false);
          if (width > align) align = width;
        }
        return align < 1 ? 64 : align;
      }
    }
    if (kind == TypeKind::Union || (named && findUnion(typeName) != nullptr)) {
      const UnionDecl* decl = findUnion(typeName);
      if (decl != nullptr) {
        long long align = 0;
        for (const Field& field : decl->fields) {
          const long long width = alignOfDesc(field.type, field.pointee, field.typeName, false);
          if (width > align) align = width;
        }
        return align < 1 ? 64 : align;
      }
    }
    if (named) {
      const EnumDecl* enumDecl = findEnum(typeName);
      if (enumDecl != nullptr) return enumDecl->underlying == TypeKind::Long ? 64 : 32;
      if (findInterface(typeName) != nullptr) return 64;
      fail("没有类型 " + typeName);
    }
    if (kind == TypeKind::Byte || kind == TypeKind::Boolean) return 8;
    if (kind == TypeKind::Short || kind == TypeKind::UShort) return 16;
    if (kind == TypeKind::Int || kind == TypeKind::Char || kind == TypeKind::UInt) return 32;
    if (kind == TypeKind::Long || kind == TypeKind::ULong || kind == TypeKind::Float || kind == TypeKind::Double) return 64;
    if (kind == TypeKind::Float32) return 32;
    if (kind == TypeKind::LongDouble) return 64;
    /* M-B：span 两字各 64 位，值宽度 64。 */
    if (kind == TypeKind::Span || kind == TypeKind::Closure) return 64;
    if (kind == TypeKind::None) fail("alignof 缺少类型");
    return 64;
  }

  long long Checker::layoutAlign(TypeKind kind, TypeKind pointee, const std::string& typeName) {
    return alignOfDesc(kind, pointee, typeName, true);
  }

  long long Checker::layoutFieldOffset(TypeKind kind, TypeKind pointee, const std::string& typeName, const std::string& field) {
    (void)kind;
    (void)pointee;
    /* 字段位偏移；class 含对象头（与 layoutStructs/layoutClasses 的 field.offset 同一尺）。
       仅直接字段名：嵌套用两级相加 offsetof(外层, 内嵌) + offsetof(内嵌, 字段)。 */
    const StructDecl* structDecl = findStruct(typeName);
    const ClassDecl* classDecl = structDecl == nullptr ? findClass(typeName) : nullptr;
    const UnionDecl* unionDecl = (structDecl == nullptr && classDecl == nullptr) ? findUnion(typeName) : nullptr;
    if (structDecl == nullptr && classDecl == nullptr && unionDecl == nullptr) fail("offsetof 只接受结构体、union 或类");
    const std::vector<Field>& fields = structDecl != nullptr ? structDecl->fields
      : (classDecl != nullptr ? classDecl->fields : unionDecl->fields);
    for (const Field& item : fields) {
      if (item.name == field) return item.offset;
    }
    fail("没有字段 " + field);
  }

  void Checker::prescanEnumRefs(const Expr& expr, std::vector<EnumDecl>& enums, std::map<std::string, int>& state) {
    /* 值表达式里的 `名字::值` 先让目标枚举折值（DFS）：跨枚举引用不看声明序。 */
    if (expr.kind == Expr::Kind::Name) {
      std::string text = expr.text;
      if (text.find("::") == std::string::npos) {
        const std::vector<std::string> values = lookupNameCandidates(NameCategory::Const, text);
        if (values.size() == 1 && values[0].find("::") != std::string::npos) {
          const auto parts = [&]() {
            const std::size_t sep = values[0].rfind("::");
            return std::make_pair(values[0].substr(0, sep), values[0].substr(sep + 2));
          }();
          if (!parts.first.empty() && findEnumMut(enums, parts.first) != nullptr) text = values[0];
        }
      }
      const std::size_t scope = text.rfind("::");
      if (scope != std::string::npos) {
        std::string typeName = text.substr(0, scope);
        if (typeName.find("::") == std::string::npos) {
          const std::vector<std::string> candidates = lookupNameCandidates(NameCategory::Type, typeName);
          if (candidates.size() > 1) return;
          if (candidates.size() == 1) typeName = candidates[0];
        }
        EnumDecl* target = findEnumMut(enums, typeName);
        if (target != nullptr) foldEnumDecl(*target, enums, state);
      }
      return;
    }
    for (const Expr& kid : expr.kids) prescanEnumRefs(kid, enums, state);
  }

  void Checker::foldEnumDecl(EnumDecl& decl, std::vector<EnumDecl>& enums, std::map<std::string, int>& state) {
    const std::string enumWhere = decl.file.empty() ? std::string()
      : decl.file + ":" + std::to_string(decl.line > 0 ? decl.line : 1) + ": ";
    int& mark = state[decl.name];
    if (mark == 2) return;
    /* 正在折（自引用/互相成环）：交给值的 folded 标记判合法，这里不重复进入。 */
    if (mark == 1) return;
    const std::string savedModule = currentModule_;
    const std::string savedScope = currentScope_;
    const std::string savedFile = currentFile_;
    const int savedLine = currentLine_;
    const bool savedFromHeader = currentConstFromHeader_;
    currentModule_ = decl.module;
    currentScope_ = decl.scope;
    currentFile_ = decl.file;
    currentLine_ = decl.line;
    currentConstFromHeader_ = decl.fromHeader;
    mark = 1;
    for (EnumValue& item : decl.values) {
      if (item.hasInit) prescanEnumRefs(item.init, enums, state);
    }
    /* 同一枚举里更早的值可以用裸名引用（常量槽一进一出，不外泄作用域）。 */
    push();
    long long next = 0;
    bool nextOverflow = false;
    for (EnumValue& item : decl.values) {
      if (item.hasInit) {
        const Expr value = constantValue(item.init);
        if (value.kind != Expr::Kind::LitInt && value.kind != Expr::Kind::LitChar) fail("枚举值必须是整数常量 " + item.name);
        item.value = value.integer;
        if (decl.underlying == TypeKind::Int && (item.value < -2147483648LL || item.value > 2147483647LL)) fail(enumWhere + "枚举值超出 int");
        if (decl.underlying == TypeKind::UShort
          && ((!isUnsigned(value.type) && item.value < 0) || static_cast<unsigned long long>(item.value) > 65535ULL)) {
          fail(enumWhere + "枚举值超出 ushort");
        }
        if (decl.underlying == TypeKind::UInt
          && ((!isUnsigned(value.type) && item.value < 0) || static_cast<unsigned long long>(item.value) > 4294967295ULL)) {
          fail(enumWhere + "枚举值超出 uint");
        }
        if (decl.underlying == TypeKind::ULong && !isUnsigned(value.type) && item.value < 0) {
          fail(enumWhere + "枚举值超出 ulong");
        }
      } else {
        if (nextOverflow) fail(enumWhere + "枚举值溢出");
        item.value = next;
        if (decl.underlying == TypeKind::UShort && static_cast<unsigned long long>(item.value) > 65535ULL) fail(enumWhere + "枚举值超出 ushort");
        if (decl.underlying == TypeKind::UInt && static_cast<unsigned long long>(item.value) > 4294967295ULL) fail(enumWhere + "枚举值超出 uint");
        if (decl.underlying == TypeKind::Int && (item.value < -2147483648LL || item.value > 2147483647LL)) fail(enumWhere + "枚举值超出 int");
      }
      if (decl.underlying == TypeKind::ULong) {
        nextOverflow = static_cast<unsigned long long>(item.value) == 0xffffffffffffffffULL;
        next = static_cast<long long>(static_cast<unsigned long long>(item.value) + 1ULL);
      } else if (decl.underlying == TypeKind::UShort || decl.underlying == TypeKind::UInt) {
        const unsigned long long maximum = decl.underlying == TypeKind::UShort ? 65535ULL : 4294967295ULL;
        nextOverflow = static_cast<unsigned long long>(item.value) == maximum;
        next = item.value + 1;
      } else {
        if (item.value == 9223372036854775807LL) fail(enumWhere + "枚举值溢出");
        next = item.value + 1;
      }
      item.folded = true;
      allocConst(item.name, decl.underlying, TypeKind::None, TypeKind::None, decl.name, std::string(), makeIntConstant(item.value, decl.underlying));
    }
    pop();
    mark = 2;
    currentModule_ = savedModule;
    currentScope_ = savedScope;
    currentFile_ = savedFile;
    currentLine_ = savedLine;
    currentConstFromHeader_ = savedFromHeader;
  }

  Expr Checker::constantValue(const Expr& source) {
    Expr expr = source;
    /* M-A：布局内建在常量上下文与普通表达式折出同一结果。 */
    if (layoutBuiltinCall(expr)) return foldLayoutBuiltin(expr);
    if (expr.kind == Expr::Kind::Call && expr.text == "length" && expr.kids.size() == 1) {
      const Expr& operand = expr.kids[0];
      long long count = -1;
      if (operand.kind == Expr::Kind::Name) {
        Slot* slot = find(operand.text);
        if (slot != nullptr && slot->type == TypeKind::Struct && isSyntheticTypeDesc(slot->typeName)) {
          std::string base;
          std::vector<std::string> args;
          if (splitSyntheticTypeText(slot->typeName, base, args) && base == "tuple") {
            count = static_cast<long long>(args.size());
          }
        } else if (slot != nullptr && slot->type == TypeKind::Vector) {
          std::string elem;
          long long length = 0;
          if (splitVectorTypeText(slot->typeName, elem, length)) count = length;
        }
      } else if (operand.kind == Expr::Kind::AggregateInit && operand.text.empty() && operand.kids.size() >= 2) {
        count = static_cast<long long>(operand.kids.size());
      }
      if (count >= 0) return makeIntConstant(count, TypeKind::Int);
    }
    if (expr.kind == Expr::Kind::LitFloat
      && (expr.type == TypeKind::Float32 || expr.type == TypeKind::LongDouble) && !zcp3_) {
      fail(std::string(nameOf(expr.type)) + " 只在 ZCP3/ZBIN 后端支持（-legacy 不支持）");
    }
    if (expr.kind == Expr::Kind::LitInt || expr.kind == Expr::Kind::LitFloat
      || expr.kind == Expr::Kind::LitBool || expr.kind == Expr::Kind::LitChar
      || expr.kind == Expr::Kind::LitString || expr.kind == Expr::Kind::LitStringStatic
      || expr.kind == Expr::Kind::LitNull || expr.kind == Expr::Kind::StructConst
      || expr.kind == Expr::Kind::ClassConst) {
      return expr;
    }
    if (expr.kind == Expr::Kind::Name) {
      Slot* slot = find(expr.text);
      if (slot != nullptr && slot->isConst) {
        return slot->constant;
      }
      std::string resolvedName = expr.text;
      if (expr.text.find("::") == std::string::npos) {
        const std::vector<std::string> candidates = lookupNameCandidates(NameCategory::Const, expr.text);
        if (candidates.size() > 1) {
          std::string list;
          for (const std::string& item : candidates) {
            if (!list.empty()) list += "、";
            list += item;
          }
          fail("常量名 " + expr.text + " 有歧义：候选 " + list);
        }
        if (candidates.size() == 1) resolvedName = candidates[0];
      }
      auto found = moduleConsts_.find(resolvedName);
      if (found == moduleConsts_.end()) {
        /* 跨模块引用：目标常量可能随头文件装载顺序排在本常量之后，按需先折它。
           同一模块内的后向引用仍按声明序拒绝。 */
        const auto pending = moduleConstDecls_.find(resolvedName);
        if (currentConstFromHeader_ && pending != moduleConstDecls_.end()
            && pending->second.fromHeader && pending->second.module != currentModule_) {
          checkConstAccess(resolvedName);
          evaluateModuleConst(resolvedName);
          found = moduleConsts_.find(resolvedName);
        }
      }
      if (found != moduleConsts_.end()) {
        checkConstAccess(resolvedName);
        return found->second;
      }
      if (resolvedName.find("::") != std::string::npos) {
        Expr qualified;
        qualified.kind = Expr::Kind::Name;
        qualified.text = resolvedName;
        if (takeEnum(qualified)) return qualified;
      }
      if (takeEnum(expr)) return expr;
      fail("常量只能使用字面量、枚举或已定义常量 " + expr.text);
    }
    if (expr.kind == Expr::Kind::AggregateInit) {
      fail("元组/Option/Result 构造不能用于 const 常量");
    }
    if (expr.kind == Expr::Kind::StructLiteral) {
      const StructDecl* structDecl = findStruct(expr.text);
      const ClassDecl* classDecl = structDecl == nullptr ? findClass(expr.text) : nullptr;
      if (structDecl == nullptr && classDecl == nullptr) fail("没有结构体或类 " + expr.text);
      if (structDecl != nullptr && structDecl->packed) {
        fail("packed 结构体不能用常量聚合字面量（按字节布局，请用字段赋值）");
      }
      const std::vector<Field>& fields = structDecl != nullptr ? structDecl->fields : classDecl->fields;
      const std::string kindName = structDecl != nullptr ? "结构体" : "类";
      if (expr.labels.size() != fields.size()) fail(kindName + "字面量字段不完整 " + expr.text);
      std::vector<Expr> values(fields.size());
      std::vector<bool> seen(fields.size(), false);
      for (std::size_t item = 0; item < expr.labels.size(); item += 1) {
        std::size_t target = fields.size();
        for (std::size_t field = 0; field < fields.size(); field += 1) {
          if (fields[field].name == expr.labels[item]) {
            target = field;
            break;
          }
        }
        if (target == fields.size()) fail(kindName + "字面量没有字段 " + expr.labels[item]);
        if (seen[target]) fail(kindName + "字面量字段重复 " + expr.labels[item]);
        seen[target] = true;
        const Field& field = fields[target];
        if (structDecl != nullptr && field.type == TypeKind::Struct) fail("常量结构体暂不支持嵌套结构体字段 " + field.name);
        if (classDecl != nullptr && field.type == TypeKind::Struct) fail("类字段不能内嵌结构体");
        Expr value = constantValue(expr.kids[item]);
        if (!fits(value, field.type, field.typeName, field.alt, field.altName, ParamMode::None, field.pointee, field.volatilePointee, field.constPointee, field.ptrDepth)) {
          rejectForeignEnum(field.typeName, field.type, value.typeName, value.type);
          fail(kindName + "字面量字段类型不匹配 " + field.name);
        }
        values[target] = adaptConstant(std::move(value), field.type, field.typeName);
      }
      for (std::size_t field = 0; field < seen.size(); field += 1) {
        if (!seen[field]) fail(kindName + "字面量缺少字段 " + fields[field].name);
      }
      if (structDecl != nullptr) {
        if (unitStructs_ == nullptr) fail("结构体常量表还没有准备");
        ConstStruct item;
        item.typeName = structDecl->name;
        item.values = std::move(values);
        unitStructs_->push_back(std::move(item));
        Expr out;
        out.kind = Expr::Kind::StructConst;
        out.type = TypeKind::Struct;
        out.typeName = structDecl->name;
        out.integer = static_cast<long long>(unitStructs_->size()) - 1;
        return out;
      }
      if (unitClasses_ == nullptr) fail("类常量表还没有准备");
      ConstClass item;
      item.typeName = classDecl->name;
      item.values = std::move(values);
      unitClasses_->push_back(std::move(item));
      Expr out;
      out.kind = Expr::Kind::ClassConst;
      out.type = TypeKind::Ptr;
      out.typeName = classDecl->name;
      out.integer = static_cast<long long>(unitClasses_->size()) - 1;
      return out;
    }
    if (expr.kind == Expr::Kind::Unary && expr.kids.size() == 1) {
      Expr child = constantValue(expr.kids[0]);
      if (expr.op == Tok::Plus) {
        if (!numeric(child.type)) fail("常量一元 + 只能用于数值");
        return child;
      }
      if (expr.op == Tok::Minus) {
        if (!numeric(child.type)) fail("常量一元 - 只能用于数值");
        if (child.kind == Expr::Kind::LitFloat) {
          if (child.type == TypeKind::Float32) child.float32Bits ^= 0x80000000u;
          else if (child.type == TypeKind::LongDouble) child.float128Hi ^= 0x8000000000000000ULL;
          else child.number = -child.number;
        }
        else if (isUnsigned(child.type)) {
          const int bits = intBits(child.type);
          const unsigned long long mask = bits >= 64 ? ~0ULL : ((1ULL << bits) - 1);
          child.integer = static_cast<long long>((0ULL - static_cast<unsigned long long>(child.integer)) & mask);
          child.type = expr.kids[0].type;
        } else {
          if (child.integer == std::numeric_limits<long long>::min()) fail("常量取负超出 64 位");
          child.integer = -child.integer;
        }
        return child;
      }
      if (expr.op == Tok::BitNot) {
        if (!integral(child.type)) fail("常量 ~ 只能用于整数");
        if (isUnsigned(child.type)) {
          const int bits = intBits(child.type);
          const unsigned long long mask = bits >= 64 ? ~0ULL : ((1ULL << bits) - 1);
          const unsigned long long out = (~static_cast<unsigned long long>(child.integer)) & mask;
          return makeIntConstant(static_cast<long long>(out), child.type);
        }
        return makeIntConstant(~constantInteger(child), TypeKind::Int);
      }
      if (expr.op == Tok::Not) {
        return makeBoolConstant(!constantTrue(child));
      }
      fail("常量一元运算还不支持");
    }
    if (expr.kind == Expr::Kind::Binary && expr.kids.size() == 2) {
      return foldBinary(expr.op, constantValue(expr.kids[0]), constantValue(expr.kids[1]));
    }
    if (expr.kind == Expr::Kind::Ternary && expr.kids.size() == 3) {
      const Expr condition = constantValue(expr.kids[0]);
      return constantTrue(condition) ? constantValue(expr.kids[1]) : constantValue(expr.kids[2]);
    }
    if (expr.kind == Expr::Kind::Cast && expr.kids.size() == 1) {
      TypeKind target = expr.type;
      std::string enumName;
      /* `(枚举名)常量` 在常量折叠时 kind 可能还是 None。收成底层整数，并留下枚举名。 */
      if (target != TypeKind::Ptr) {
        if (const EnumDecl* decl = findEnum(expr.typeName)) {
          target = decl->underlying;
          enumName = decl->name;
        }
      }
      Expr folded = castConstant(constantValue(expr.kids[0]), target);
      if (!enumName.empty()) folded.typeName = enumName;
      return folded;
    }
    fail("常量初始化式只接受字面量、枚举、已定义常量、转换和常量运算");
  }

  Expr Checker::adaptConstant(Expr value, TypeKind type, const std::string& typeName) {
    if (type == TypeKind::Ptr) {
      if (shared_) fail("const 类在动态库里还没接");
      if (value.kind == Expr::Kind::LitNull) {
        value.type = TypeKind::Ptr;
        value.typeName = typeName;
        return value;
      }
      if (value.kind != Expr::Kind::ClassConst || value.typeName != typeName) {
        fail("类常量只能用聚合字面量、已定义类常量或 null");
      }
      value.type = TypeKind::Ptr;
      value.typeName = typeName;
      return value;
    }
    if (type == TypeKind::Struct) {
      if (shared_) fail("const 结构体在动态库里还没接");
      if (value.kind != Expr::Kind::StructConst || value.typeName != typeName) {
        fail("结构体常量只能用聚合字面量或已定义结构体常量");
      }
      value.type = TypeKind::Struct;
      value.typeName = typeName;
      return value;
    }
    if (type == TypeKind::String) {
      if (shared_) fail("const string 在动态库里还没接");
      if (value.kind == Expr::Kind::LitStringStatic) {
        value.type = TypeKind::String;
        value.typeName.clear();
        return value;
      }
      if (value.kind != Expr::Kind::LitString) fail("字符串常量初值必须是字符串字面量或已定义字符串常量");
      if (unitStrings_ == nullptr) fail("字符串常量表还没有准备");
      unitStrings_->push_back(value.text);
      value.kind = Expr::Kind::LitStringStatic;
      value.integer = static_cast<long long>(unitStrings_->size()) - 1;
      value.type = TypeKind::String;
      value.typeName.clear();
      return value;
    }
    if (type == TypeKind::Float32) {
      if (!numeric(value.type) && value.type != TypeKind::Char && value.type != TypeKind::Boolean) {
        fail("常量不能转成 float32");
      }
      value = makeFloat32Constant(constantToF32Bits(value));
    } else if (type == TypeKind::LongDouble) {
      if (!numeric(value.type) && value.type != TypeKind::Char && value.type != TypeKind::Boolean) {
        fail("常量不能转成 long double");
      }
      value = makeLongDoubleConstant(constantToF128Bits(value));
    } else if (type == TypeKind::Float || type == TypeKind::Double) {
      if (!numeric(value.type) && value.type != TypeKind::Char && value.type != TypeKind::Boolean) {
        fail("常量不能转成浮点");
      }
      const double number = constantDouble(value);
      if (!std::isfinite(number)) fail("浮点常量不是有限数");
      value = makeFloatConstant(number, type);
    } else if (type == TypeKind::Long) {
      value = makeIntConstant(constantInteger(value), type);
    } else if (type == TypeKind::ULong) {
      if (!isUnsigned(value.type) && constantInteger(value) < 0) {
        fail("常量超出 ulong 范围；需要截断请显式转换");
      }
      value = makeIntConstant(constantInteger(value), type);
    } else if (type == TypeKind::UInt) {
      const unsigned long long raw = isUnsigned(value.type)
        ? static_cast<unsigned long long>(constantInteger(value))
        : static_cast<unsigned long long>(constantInteger(value));
      const bool negative = !isUnsigned(value.type) && constantInteger(value) < 0;
      if (negative || raw > 4294967295ULL) fail("常量超出 uint 范围；需要截断请显式转换");
      value = makeIntConstant(static_cast<long long>(raw), type);
    } else if (type == TypeKind::UShort) {
      const unsigned long long raw = static_cast<unsigned long long>(constantInteger(value));
      const bool negative = !isUnsigned(value.type) && constantInteger(value) < 0;
      if (negative || raw > 65535ULL) fail("常量超出 ushort 范围；需要截断请显式转换");
      value = makeIntConstant(static_cast<long long>(raw), type);
    } else if (type == TypeKind::Int) {
      const long long number = constantInteger(value);
      if (number < std::numeric_limits<int>::min() || number > std::numeric_limits<int>::max()) {
        fail("常量超出 int 范围；需要截断请显式转换");
      }
      value = makeIntConstant(number, type);
    } else if (type == TypeKind::Short) {
      const long long number = constantInteger(value);
      if (number < std::numeric_limits<short>::min() || number > std::numeric_limits<short>::max()) {
        fail("常量超出 short 范围；需要截断请显式转换");
      }
      value = makeIntConstant(number, type);
    } else if (type == TypeKind::Byte) {
      const long long number = constantInteger(value);
      if (number < 0 || number > 255) fail("常量超出 byte 范围；需要截断请显式转换");
      value = makeIntConstant(number, type);
    } else if (type == TypeKind::Char) {
      const long long number = constantInteger(value);
      if (number < 0 || number > 0x10FFFF) fail("常量超出 Unicode 范围；需要截断请显式转换");
      value = makeIntConstant(number, type);
    } else if (type == TypeKind::Boolean) {
      value = makeBoolConstant(constantTrue(value));
    } else {
      fail("常量类型不支持");
    }
    if (!typeName.empty()) value.typeName = typeName;
    return value;
  }

}  // namespace sema
}  // namespace obr
