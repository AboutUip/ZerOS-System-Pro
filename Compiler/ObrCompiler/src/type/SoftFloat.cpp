#include "SoftFloat.hpp"

#include <algorithm>
#include <bit>
#include <limits>
#include <stdexcept>
#include <utility>

namespace obr {
namespace softfloat {
namespace {

using Big = std::vector<std::uint32_t>;  // little-endian limbs

class BigUInt {
 public:
  BigUInt() = default;
  explicit BigUInt(std::uint64_t value) {
    if (value != 0) {
      limbs_.push_back(static_cast<std::uint32_t>(value & 0xffffffffULL));
      const std::uint32_t high = static_cast<std::uint32_t>(value >> 32);
      if (high != 0) limbs_.push_back(high);
    }
  }

  static BigUInt fromDecimal(const std::string& digits) {
    BigUInt out;
    for (const char ch : digits) {
      if (ch < '0' || ch > '9') throw std::runtime_error("invalid decimal digit");
      out.mulSmall(10);
      out.addSmall(static_cast<std::uint32_t>(ch - '0'));
    }
    return out;
  }

  static BigUInt pow10(std::size_t exponent) {
    BigUInt out(1);
    for (std::size_t i = 0; i < exponent; i += 1) out.mulSmall(10);
    return out;
  }

  bool isZero() const { return limbs_.empty(); }

  std::size_t bitLength() const {
    if (limbs_.empty()) return 0;
    const std::uint32_t top = limbs_.back();
    std::size_t bits = (limbs_.size() - 1) * 32;
    std::uint32_t value = top;
    while (value != 0) {
      value >>= 1;
      bits += 1;
    }
    return bits;
  }

  bool bit(std::size_t index) const {
    const std::size_t limb = index / 32;
    if (limb >= limbs_.size()) return false;
    return ((limbs_[limb] >> (index % 32)) & 1U) != 0;
  }

  void setBit(std::size_t index) {
    const std::size_t limb = index / 32;
    if (limbs_.size() <= limb) limbs_.resize(limb + 1, 0);
    limbs_[limb] |= (1U << (index % 32));
  }

  void trim() {
    while (!limbs_.empty() && limbs_.back() == 0) limbs_.pop_back();
  }

  std::uint64_t toU64() const {
    std::uint64_t value = 0;
    if (!limbs_.empty()) value |= static_cast<std::uint64_t>(limbs_[0]);
    if (limbs_.size() > 1) value |= static_cast<std::uint64_t>(limbs_[1]) << 32;
    return value;
  }

  std::uint64_t limb(std::size_t index) const {
    return index < limbs_.size() ? limbs_[index] : 0;
  }

  std::size_t limbCount() const { return limbs_.size(); }

  void mulSmall(std::uint32_t factor) {
    std::uint64_t carry = 0;
    for (std::uint32_t& item : limbs_) {
      const std::uint64_t product = static_cast<std::uint64_t>(item) * factor + carry;
      item = static_cast<std::uint32_t>(product & 0xffffffffULL);
      carry = product >> 32;
    }
    if (carry != 0) limbs_.push_back(static_cast<std::uint32_t>(carry));
  }

  void addSmall(std::uint32_t value) {
    std::uint64_t carry = value;
    for (std::size_t i = 0; i < limbs_.size() && carry != 0; i += 1) {
      const std::uint64_t sum = static_cast<std::uint64_t>(limbs_[i]) + carry;
      limbs_[i] = static_cast<std::uint32_t>(sum & 0xffffffffULL);
      carry = sum >> 32;
    }
    if (carry != 0) limbs_.push_back(static_cast<std::uint32_t>(carry));
  }

  void shlBits(std::size_t shift) {
    if (shift == 0 || isZero()) return;
    const std::size_t limbs = shift / 32;
    const unsigned bits = static_cast<unsigned>(shift % 32);
    std::vector<std::uint32_t> out(limbs_ .size() + limbs + 1, 0);
    for (std::size_t i = 0; i < limbs_.size(); i += 1) {
      const std::uint64_t value = static_cast<std::uint64_t>(limbs_[i]) << bits;
      out[i + limbs] |= static_cast<std::uint32_t>(value & 0xffffffffULL);
      out[i + limbs + 1] |= static_cast<std::uint32_t>(value >> 32);
    }
    limbs_ = std::move(out);
    trim();
  }

  void shrBits(std::size_t shift) {
    if (shift == 0 || isZero()) return;
    const std::size_t limbShift = shift / 32;
    const unsigned bits = static_cast<unsigned>(shift % 32);
    if (limbShift >= limbs_.size()) {
      limbs_.clear();
      return;
    }
    std::vector<std::uint32_t> out(limbs_.size() - limbShift, 0);
    for (std::size_t i = limbShift; i < limbs_.size(); i += 1) {
      std::uint64_t value = static_cast<std::uint64_t>(limbs_[i]) >> bits;
      if (bits != 0 && i + 1 < limbs_.size()) {
        value |= static_cast<std::uint64_t>(limbs_[i + 1]) << (32 - bits);
      }
      out[i - limbShift] = static_cast<std::uint32_t>(value & 0xffffffffULL);
    }
    limbs_ = std::move(out);
    trim();
  }

  static int compare(const BigUInt& left, const BigUInt& right) {
    if (left.limbs_.size() != right.limbs_.size()) {
      return left.limbs_.size() < right.limbs_.size() ? -1 : 1;
    }
    for (std::size_t i = left.limbs_.size(); i > 0; i -= 1) {
      if (left.limbs_[i - 1] != right.limbs_[i - 1]) {
        return left.limbs_[i - 1] < right.limbs_[i - 1] ? -1 : 1;
      }
    }
    return 0;
  }

  static BigUInt add(const BigUInt& left, const BigUInt& right) {
    BigUInt out;
    const std::size_t count = std::max(left.limbs_.size(), right.limbs_.size());
    out.limbs_.resize(count, 0);
    std::uint64_t carry = 0;
    for (std::size_t i = 0; i < count; i += 1) {
      const std::uint64_t sum = static_cast<std::uint64_t>(left.limb(i)) + right.limb(i) + carry;
      out.limbs_[i] = static_cast<std::uint32_t>(sum & 0xffffffffULL);
      carry = sum >> 32;
    }
    if (carry != 0) out.limbs_.push_back(static_cast<std::uint32_t>(carry));
    out.trim();
    return out;
  }

  static BigUInt sub(const BigUInt& left, const BigUInt& right) {
    // Requires left >= right.
    BigUInt out;
    out.limbs_.resize(left.limbs_.size(), 0);
    std::uint64_t borrow = 0;
    for (std::size_t i = 0; i < left.limbs_.size(); i += 1) {
      const std::uint64_t lhs = left.limbs_[i];
      const std::uint64_t rhs = right.limb(i) + borrow;
      if (lhs >= rhs) {
        out.limbs_[i] = static_cast<std::uint32_t>(lhs - rhs);
        borrow = 0;
      } else {
        out.limbs_[i] = static_cast<std::uint32_t>((std::uint64_t(1) << 32) + lhs - rhs);
        borrow = 1;
      }
    }
    out.trim();
    return out;
  }

  static BigUInt mul(const BigUInt& left, const BigUInt& right) {
    if (left.isZero() || right.isZero()) return BigUInt();
    BigUInt out;
    out.limbs_.assign(left.limbs_.size() + right.limbs_.size(), 0);
    for (std::size_t i = 0; i < left.limbs_.size(); i += 1) {
      unsigned __int128 carry = 0;
      for (std::size_t j = 0; j < right.limbs_.size(); j += 1) {
        const unsigned __int128 product =
            static_cast<unsigned __int128>(left.limbs_[i]) * right.limbs_[j]
            + out.limbs_[i + j] + carry;
        out.limbs_[i + j] = static_cast<std::uint32_t>(product & 0xffffffffULL);
        carry = product >> 32;
      }
      std::size_t at = i + right.limbs_.size();
      while (carry != 0) {
        if (at >= out.limbs_.size()) out.limbs_.push_back(0);
        const unsigned __int128 sum = static_cast<unsigned __int128>(out.limbs_[at]) + carry;
        out.limbs_[at] = static_cast<std::uint32_t>(sum & 0xffffffffULL);
        carry = sum >> 32;
        at += 1;
      }
    }
    out.trim();
    return out;
  }

  static BigUInt shl(const BigUInt& value, std::size_t shift) {
    BigUInt out = value;
    out.shlBits(shift);
    return out;
  }

  static BigUInt shr(const BigUInt& value, std::size_t shift) {
    BigUInt out = value;
    out.shrBits(shift);
    return out;
  }

  static std::pair<BigUInt, BigUInt> divmod(const BigUInt& numerator, const BigUInt& denominator) {
    if (denominator.isZero()) throw std::runtime_error("division by zero");
    BigUInt quotient;
    BigUInt remainder;
    const std::size_t bits = numerator.bitLength();
    quotient.limbs_.assign(numerator.limbs_.size(), 0);
    for (std::size_t i = bits; i > 0; i -= 1) {
      remainder.shlBits(1);
      if (numerator.bit(i - 1)) remainder.addSmall(1);
      if (compare(remainder, denominator) >= 0) {
        remainder = sub(remainder, denominator);
        quotient.setBit(i - 1);
      }
    }
    quotient.trim();
    remainder.trim();
    return {quotient, remainder};
  }

  Big& limbs() { return limbs_; }
  const Big& limbs() const { return limbs_; }

 private:
  Big limbs_;
};

std::uint64_t and64(std::uint64_t value, std::uint64_t mask) { return value & mask; }

struct Format {
  int totalBits;
  int expBits;
  int fracBits;
  int bias;
  int maxExp() const { return bias; }
  int minExp() const { return 1 - bias; }
  std::uint64_t expMask() const { return (1ULL << expBits) - 1ULL; }
  std::uint64_t fracMask() const {
    return fracBits == 64 ? ~0ULL : ((1ULL << fracBits) - 1ULL);
  }
};

constexpr Format kF32{32, 8, 23, 127};
constexpr Format kF64{64, 11, 52, 1023};
constexpr Format kF128{128, 15, 112, 16383};

BigUInt canonicalNaN(const Format& format) {
  if (format.totalBits == 32) return BigUInt(kF32CanonicalNaN);
  if (format.totalBits == 64) return BigUInt(0x7ff8000000000000ULL);
  return BigUInt::shl(BigUInt(0x7fff800000000000ULL), 64);
}

BigUInt signBit(const Format& format) {
  BigUInt out(1);
  out.shlBits(static_cast<std::size_t>(format.totalBits - 1));
  return out;
}

BigUInt packInfinity(const Format& format, bool sign) {
  BigUInt out(0);
  out = BigUInt(format.expMask());
  out.shlBits(static_cast<std::size_t>(format.fracBits));
  if (sign) out = BigUInt::add(out, signBit(format));
  return out;
}

BigUInt packZero(const Format& format, bool sign) {
  return sign ? signBit(format) : BigUInt();
}

struct Decoded {
  bool sign = false;
  enum class Kind { Zero, Subnormal, Normal, Inf, Nan } kind = Kind::Zero;
  int exp = 0;
  BigUInt sig;
};

BigUInt maskTo(const BigUInt& value, int bits) {
  BigUInt out = value;
  out.shrBits(static_cast<std::size_t>(bits));
  // If there were high bits, caller should mask; use limbs direct.
  (void)out;
  const std::size_t limbCount = static_cast<std::size_t>((bits + 31) / 32);
  BigUInt result = value;
  if (result.limbCount() > limbCount) {
    result.limbs().resize(limbCount);
    result.trim();
  }
  const unsigned keep = static_cast<unsigned>(bits % 32);
  if (keep != 0 && !result.limbs().empty()) {
    result.limbs().back() &= (1U << keep) - 1U;
    result.trim();
  }
  return result;
}

Decoded decode(const BigUInt& bitsValue, const Format& format) {
  Decoded out;
  const BigUInt bits = maskTo(bitsValue, format.totalBits);
  out.sign = bits.bit(static_cast<std::size_t>(format.totalBits - 1));
  BigUInt expPart = bits;
  expPart.shrBits(static_cast<std::size_t>(format.fracBits));
  const std::uint64_t expField = expPart.toU64() & format.expMask();
  BigUInt frac = bits;
  frac.limbs().resize(std::min<std::size_t>(frac.limbCount(), 4));
  const std::uint64_t lowMask = format.fracBits >= 64 ? ~0ULL : ((1ULL << format.fracBits) - 1ULL);
  if (format.fracBits <= 32) {
    frac = BigUInt(bits.toU64() & lowMask);
  } else if (format.fracBits <= 64) {
    frac = BigUInt(bits.toU64() & lowMask);
  } else {
    // binary128 fraction is the low 112 bits.
    BigUInt lowPart = bits;
    lowPart.limbs().resize(std::min<std::size_t>(lowPart.limbCount(), 4));
    // clear top exponent bits (bits 112..127) using shift/mask.
    BigUInt mask = BigUInt(1);
    mask.shlBits(static_cast<std::size_t>(format.fracBits));
    mask = BigUInt::sub(mask, BigUInt(1));
    // bitwise AND over limbs.
    BigUInt result;
    result.limbs().resize(std::max(bits.limbCount(), mask.limbCount()), 0);
    for (std::size_t i = 0; i < result.limbCount(); i += 1) {
      result.limbs()[i] = static_cast<std::uint32_t>(bits.limb(i) & mask.limb(i));
    }
    result.trim();
    frac = result;
  }
  if (expField == 0) {
    if (frac.isZero()) {
      out.kind = Decoded::Kind::Zero;
      out.exp = format.minExp();
      out.sig = BigUInt();
    } else {
      out.kind = Decoded::Kind::Subnormal;
      out.exp = format.minExp();
      out.sig = frac;
    }
    return out;
  }
  if (expField == format.expMask()) {
    out.kind = frac.isZero() ? Decoded::Kind::Inf : Decoded::Kind::Nan;
    out.exp = 0;
    out.sig = BigUInt();
    return out;
  }
  out.kind = Decoded::Kind::Normal;
  out.exp = static_cast<int>(expField) - format.bias;
  BigUInt sig = BigUInt(1);
  sig.shlBits(static_cast<std::size_t>(format.fracBits));
  out.sig = BigUInt::add(sig, frac);
  return out;
}

BigUInt roundDiv(const BigUInt& numerator, const BigUInt& denominator);

BigUInt roundRightEven(const BigUInt& sig, int shift) {
  if (shift <= 0) return BigUInt::shl(sig, static_cast<std::size_t>(-shift));
  const std::size_t bits = sig.bitLength();
  if (static_cast<std::size_t>(shift) > bits) return BigUInt();
  const std::size_t shiftSize = static_cast<std::size_t>(shift);
  BigUInt quotient = BigUInt::shr(sig, shiftSize);
  BigUInt mask = BigUInt(1);
  mask.shlBits(shiftSize);
  mask = BigUInt::sub(mask, BigUInt(1));
  BigUInt remainder;
  remainder.limbs().resize(std::max(sig.limbCount(), mask.limbCount()), 0);
  for (std::size_t i = 0; i < remainder.limbCount(); i += 1) {
    remainder.limbs()[i] = static_cast<std::uint32_t>(sig.limb(i) & mask.limb(i));
  }
  remainder.trim();
  BigUInt half = BigUInt(1);
  half.shlBits(shiftSize - 1);
  const int cmp = BigUInt::compare(remainder, half);
  if (cmp > 0 || (cmp == 0 && !quotient.limbs().empty() && (quotient.limbs()[0] & 1U) != 0)) {
    quotient = BigUInt::add(quotient, BigUInt(1));
  }
  return quotient;
}

BigUInt roundPack(const Format& format, bool sign, BigUInt sig, int exp2) {
  if (sig.isZero()) return packZero(format, sign);
  const std::size_t bits = sig.bitLength();
  int exp = static_cast<int>(bits) - 1 + exp2;
  if (exp > format.maxExp()) return packInfinity(format, sign);
  const int precision = format.fracBits + 1;
  if (exp < format.minExp()) {
    const int shift = exp2 - format.minExp() + format.fracBits;
    BigUInt mantissa;
    if (shift >= 0) mantissa = BigUInt::shl(sig, static_cast<std::size_t>(shift));
    else mantissa = roundRightEven(sig, -shift);
    if (mantissa.isZero()) return packZero(format, sign);
    BigUInt normalThreshold = BigUInt(1);
    normalThreshold.shlBits(static_cast<std::size_t>(format.fracBits));
    if (BigUInt::compare(mantissa, normalThreshold) >= 0) {
      BigUInt out = BigUInt::shl(BigUInt(1), static_cast<std::size_t>(format.fracBits));
      if (sign) out = BigUInt::add(out, signBit(format));
      return out;
    }
    if (sign) mantissa = BigUInt::add(mantissa, signBit(format));
    return mantissa;
  }
  const int shift = precision - static_cast<int>(bits);
  BigUInt mantissa;
  if (shift >= 0) mantissa = BigUInt::shl(sig, static_cast<std::size_t>(shift));
  else mantissa = roundRightEven(sig, -shift);
  BigUInt limit = BigUInt(1);
  limit.shlBits(static_cast<std::size_t>(precision));
  if (BigUInt::compare(mantissa, limit) >= 0) {
    mantissa.shrBits(1);
    exp += 1;
    if (exp > format.maxExp()) return packInfinity(format, sign);
  }
  BigUInt fracMask = BigUInt(1);
  fracMask.shlBits(static_cast<std::size_t>(format.fracBits));
  fracMask = BigUInt::sub(fracMask, BigUInt(1));
  BigUInt frac;
  frac.limbs().resize(std::max(mantissa.limbCount(), fracMask.limbCount()), 0);
  for (std::size_t i = 0; i < frac.limbCount(); i += 1) {
    frac.limbs()[i] = static_cast<std::uint32_t>(mantissa.limb(i) & fracMask.limb(i));
  }
  frac.trim();
  BigUInt expField(static_cast<std::uint64_t>(exp + format.bias));
  expField.shlBits(static_cast<std::size_t>(format.fracBits));
  BigUInt out = BigUInt::add(expField, frac);
  if (sign) out = BigUInt::add(out, signBit(format));
  return out;
}

BigUInt addSub(const Format& format, const BigUInt& leftBits, const BigUInt& rightBits, bool subtraction) {
  const Decoded left = decode(leftBits, format);
  const Decoded right = decode(rightBits, format);
  if (left.kind == Decoded::Kind::Nan || right.kind == Decoded::Kind::Nan) {
    return canonicalNaN(format);
  }
  const bool rightSign = right.sign != subtraction;
  if (left.kind == Decoded::Kind::Inf || right.kind == Decoded::Kind::Inf) {
    if (left.kind == Decoded::Kind::Inf && right.kind == Decoded::Kind::Inf) {
      if (left.sign != rightSign) return canonicalNaN(format);
      return packInfinity(format, left.sign);
    }
    if (left.kind == Decoded::Kind::Inf) return packInfinity(format, left.sign);
    return packInfinity(format, rightSign);
  }
  if (left.kind == Decoded::Kind::Zero && right.kind == Decoded::Kind::Zero) {
    return packZero(format, left.sign && rightSign);
  }
  const auto exp2Of = [&](const Decoded& item) { return item.exp - format.fracBits; };
  if (left.kind == Decoded::Kind::Zero) return roundPack(format, rightSign, right.sig, exp2Of(right));
  if (right.kind == Decoded::Kind::Zero) return roundPack(format, left.sign, left.sig, exp2Of(left));
  const int baseExp = std::min(left.exp, right.exp);
  const BigUInt sigLeft = BigUInt::shl(left.sig, static_cast<std::size_t>(left.exp - baseExp));
  const BigUInt sigRight = BigUInt::shl(right.sig, static_cast<std::size_t>(right.exp - baseExp));
  const int exp2 = baseExp - format.fracBits;
  if (left.sign == rightSign) {
    return roundPack(format, left.sign, BigUInt::add(sigLeft, sigRight), exp2);
  }
  const int cmp = BigUInt::compare(sigLeft, sigRight);
  if (cmp == 0) return packZero(format, false);
  if (cmp > 0) return roundPack(format, left.sign, BigUInt::sub(sigLeft, sigRight), exp2);
  return roundPack(format, rightSign, BigUInt::sub(sigRight, sigLeft), exp2);
}

BigUInt multiply(const Format& format, const BigUInt& leftBits, const BigUInt& rightBits) {
  const Decoded left = decode(leftBits, format);
  const Decoded right = decode(rightBits, format);
  if (left.kind == Decoded::Kind::Nan || right.kind == Decoded::Kind::Nan) return canonicalNaN(format);
  const bool sign = left.sign != right.sign;
  if (left.kind == Decoded::Kind::Inf || right.kind == Decoded::Kind::Inf) {
    if (left.kind == Decoded::Kind::Zero || right.kind == Decoded::Kind::Zero) return canonicalNaN(format);
    return packInfinity(format, sign);
  }
  if (left.kind == Decoded::Kind::Zero || right.kind == Decoded::Kind::Zero) return packZero(format, sign);
  return roundPack(
      format,
      sign,
      BigUInt::mul(left.sig, right.sig),
      (left.exp - format.fracBits) + (right.exp - format.fracBits));
}

BigUInt divide(const Format& format, const BigUInt& leftBits, const BigUInt& rightBits) {
  const Decoded left = decode(leftBits, format);
  const Decoded right = decode(rightBits, format);
  if (left.kind == Decoded::Kind::Nan || right.kind == Decoded::Kind::Nan) return canonicalNaN(format);
  const bool sign = left.sign != right.sign;
  if (left.kind == Decoded::Kind::Inf) {
    if (right.kind == Decoded::Kind::Inf) return canonicalNaN(format);
    return packInfinity(format, sign);
  }
  if (right.kind == Decoded::Kind::Inf) return packZero(format, sign);
  if (right.kind == Decoded::Kind::Zero) {
    if (left.kind == Decoded::Kind::Zero) return canonicalNaN(format);
    return packInfinity(format, sign);
  }
  if (left.kind == Decoded::Kind::Zero) return packZero(format, sign);
  const BigUInt& sigA = left.sig;
  const BigUInt& sigB = right.sig;
  const int d = left.exp - right.exp;
  int floorLog = static_cast<int>(sigA.bitLength()) - static_cast<int>(sigB.bitLength());
  auto compareRatio = [&](int candidate) -> int {
    if (candidate >= 0) {
      const BigUInt rhs = BigUInt::shl(sigB, static_cast<std::size_t>(candidate));
      return BigUInt::compare(sigA, rhs);
    }
    const BigUInt lhs = BigUInt::shl(sigA, static_cast<std::size_t>(-candidate));
    return BigUInt::compare(lhs, sigB);
  };
  while (compareRatio(floorLog) < 0) floorLog -= 1;
  while (compareRatio(floorLog + 1) >= 0) floorLog += 1;
  int exp = floorLog + d;
  if (exp > format.maxExp()) return packInfinity(format, sign);
  if (exp < format.minExp()) {
    const int shift = d - format.minExp() + format.fracBits;
    BigUInt mantissa;
    if (shift >= 0) {
      mantissa = roundDiv(BigUInt::shl(sigA, static_cast<std::size_t>(shift)), sigB);
    } else {
      mantissa = roundDiv(sigA, BigUInt::shl(sigB, static_cast<std::size_t>(-shift)));
    }
    if (mantissa.isZero()) return packZero(format, sign);
    BigUInt threshold = BigUInt(1);
    threshold.shlBits(static_cast<std::size_t>(format.fracBits));
    if (BigUInt::compare(mantissa, threshold) >= 0) {
      BigUInt out = threshold;
      if (sign) out = BigUInt::add(out, signBit(format));
      return out;
    }
    if (sign) mantissa = BigUInt::add(mantissa, signBit(format));
    return mantissa;
  }
  const int precision = format.fracBits + 1;
  const int shift = precision - 1 - floorLog;
  BigUInt mantissa;
  if (shift >= 0) {
    mantissa = roundDiv(BigUInt::shl(sigA, static_cast<std::size_t>(shift)), sigB);
  } else {
    mantissa = roundDiv(sigA, BigUInt::shl(sigB, static_cast<std::size_t>(-shift)));
  }
  BigUInt limit = BigUInt(1);
  limit.shlBits(static_cast<std::size_t>(precision));
  if (BigUInt::compare(mantissa, limit) >= 0) {
    mantissa.shrBits(1);
    exp += 1;
    if (exp > format.maxExp()) return packInfinity(format, sign);
  }
  BigUInt fracMask = BigUInt(1);
  fracMask.shlBits(static_cast<std::size_t>(format.fracBits));
  fracMask = BigUInt::sub(fracMask, BigUInt(1));
  BigUInt frac;
  frac.limbs().resize(std::max(mantissa.limbCount(), fracMask.limbCount()), 0);
  for (std::size_t i = 0; i < frac.limbCount(); i += 1) {
    frac.limbs()[i] = static_cast<std::uint32_t>(mantissa.limb(i) & fracMask.limb(i));
  }
  frac.trim();
  BigUInt expField(static_cast<std::uint64_t>(exp + format.bias));
  expField.shlBits(static_cast<std::size_t>(format.fracBits));
  BigUInt out = BigUInt::add(expField, frac);
  if (sign) out = BigUInt::add(out, signBit(format));
  return out;
}

struct CompareResult {
  bool eq = false;
  bool lt = false;
  bool le = false;
};

CompareResult compare(const Format& format, const BigUInt& leftBits, const BigUInt& rightBits) {
  const Decoded left = decode(leftBits, format);
  const Decoded right = decode(rightBits, format);
  if (left.kind == Decoded::Kind::Nan || right.kind == Decoded::Kind::Nan) return {};
  if (left.kind == Decoded::Kind::Inf || right.kind == Decoded::Kind::Inf) {
    if (left.kind == Decoded::Kind::Inf && right.kind == Decoded::Kind::Inf) {
      if (left.sign != right.sign) {
        const bool lt = left.sign;
        return {false, lt, lt};
      }
      return {true, false, true};
    }
    if (left.kind == Decoded::Kind::Inf) {
      const bool lt = left.sign;
      return {false, lt, lt};
    }
    const bool lt = !right.sign;
    return {false, lt, lt};
  }
  if (left.kind == Decoded::Kind::Zero && right.kind == Decoded::Kind::Zero) return {true, false, true};
  if (left.kind == Decoded::Kind::Zero) {
    const bool lt = !right.sign;
    return {false, lt, lt};
  }
  if (right.kind == Decoded::Kind::Zero) {
    const bool lt = left.sign;
    return {false, lt, lt};
  }
  int magOrder = 0;
  if (left.exp != right.exp) magOrder = left.exp < right.exp ? -1 : 1;
  else {
    const int cmp = BigUInt::compare(left.sig, right.sig);
    magOrder = cmp;
  }
  if (magOrder == 0) {
    if (left.sign != right.sign) {
      const bool lt = left.sign;
      return {false, lt, lt};
    }
    return {true, false, true};
  }
  if (left.sign != right.sign) {
    const bool lt = left.sign;
    return {false, lt, lt};
  }
  const bool lt = left.sign ? magOrder > 0 : magOrder < 0;
  return {false, lt, lt};
}

BigUInt convertFormat(const Format& sourceFormat, const BigUInt& bits, const Format& targetFormat) {
  const Decoded source = decode(bits, sourceFormat);
  if (source.kind == Decoded::Kind::Nan) return canonicalNaN(targetFormat);
  if (source.kind == Decoded::Kind::Inf) return packInfinity(targetFormat, source.sign);
  if (source.kind == Decoded::Kind::Zero) return packZero(targetFormat, source.sign);
  return roundPack(targetFormat, source.sign, source.sig, source.exp - sourceFormat.fracBits);
}

BigUInt fromSigned64(const Format& format, std::uint64_t valueBits) {
  const std::int64_t value = std::bit_cast<std::int64_t>(valueBits);
  const bool sign = value < 0;
  const std::uint64_t magnitude = sign
      ? static_cast<std::uint64_t>(-(value + 1)) + 1ULL
      : static_cast<std::uint64_t>(value);
  return roundPack(format, sign, BigUInt(magnitude), 0);
}

BigUInt fromUnsigned64(const Format& format, std::uint64_t value) {
  return roundPack(format, false, BigUInt(value), 0);
}

FloatToIntResult toInteger(const Format& format, const BigUInt& bits, bool isSigned) {
  FloatToIntResult result;
  const Decoded decoded = decode(bits, format);
  if (decoded.kind == Decoded::Kind::Nan) {
    result.reason = FloatToIntResult::Reason::Nan;
    return result;
  }
  if (decoded.kind == Decoded::Kind::Inf) {
    result.reason = FloatToIntResult::Reason::Inf;
    return result;
  }
  if (decoded.kind == Decoded::Kind::Zero) {
    result.ok = true;
    result.reason = FloatToIntResult::Reason::Ok;
    result.bits = 0;
    return result;
  }
  const int shift = decoded.exp - format.fracBits;
  BigUInt magnitude;
  if (shift >= 0) magnitude = BigUInt::shl(decoded.sig, static_cast<std::size_t>(shift));
  else magnitude = BigUInt::shr(decoded.sig, static_cast<std::size_t>(-shift));
  const BigUInt limitSigned = BigUInt::shl(BigUInt(1), 63);
  const BigUInt maxUnsigned = BigUInt::sub(BigUInt::shl(BigUInt(1), 64), BigUInt(1));
  if (isSigned) {
    if (decoded.sign) {
      if (BigUInt::compare(magnitude, limitSigned) > 0) {
        result.reason = FloatToIntResult::Reason::Overflow;
        return result;
      }
      const std::uint64_t mag = magnitude.toU64();
      result.ok = true;
      result.bits = static_cast<std::uint64_t>(0) - mag;
      return result;
    }
    if (BigUInt::compare(magnitude, limitSigned) >= 0) {
      result.reason = FloatToIntResult::Reason::Overflow;
      return result;
    }
    result.ok = true;
    result.bits = magnitude.toU64();
    return result;
  }
  if (decoded.sign) {
    result.reason = FloatToIntResult::Reason::Overflow;
    return result;
  }
  if (BigUInt::compare(magnitude, maxUnsigned) > 0) {
    result.reason = FloatToIntResult::Reason::Overflow;
    return result;
  }
  result.ok = true;
  result.bits = magnitude.toU64();
  return result;
}

BigUInt roundDiv(const BigUInt& numerator, const BigUInt& denominator) {
  auto [quotient, remainder] = BigUInt::divmod(numerator, denominator);
  if (remainder.isZero()) return quotient;
  const BigUInt twice = BigUInt::shl(remainder, 1);
  const int cmp = BigUInt::compare(twice, denominator);
  if (cmp > 0 || (cmp == 0 && !quotient.limbs().empty() && (quotient.limbs()[0] & 1U) != 0)) {
    return BigUInt::add(quotient, BigUInt(1));
  }
  return quotient;
}

BigUInt rationalToFormat(const Format& format, bool sign, BigUInt numerator, const BigUInt& denominator) {
  if (numerator.isZero()) return packZero(format, sign);
  int exp = static_cast<int>(numerator.bitLength()) - static_cast<int>(denominator.bitLength());
  auto compareScaled = [&](int candidate) -> int {
    if (candidate >= 0) {
      BigUInt scaled = BigUInt::shl(denominator, static_cast<std::size_t>(candidate));
      return BigUInt::compare(numerator, scaled);
    }
    BigUInt scaled = BigUInt::shl(numerator, static_cast<std::size_t>(-candidate));
    return BigUInt::compare(scaled, denominator);
  };
  while (compareScaled(exp) < 0) exp -= 1;
  while (compareScaled(exp + 1) >= 0) exp += 1;
  if (exp > format.maxExp()) return packInfinity(format, sign);
  if (exp < format.minExp()) {
    const int shift = format.fracBits - format.minExp();
    BigUInt scaled = BigUInt::shl(numerator, static_cast<std::size_t>(shift));
    BigUInt mantissa = roundDiv(scaled, denominator);
    if (mantissa.isZero()) return packZero(format, sign);
    BigUInt threshold = BigUInt::shl(BigUInt(1), static_cast<std::size_t>(format.fracBits));
    if (BigUInt::compare(mantissa, threshold) >= 0) {
      BigUInt out = threshold;
      if (sign) out = BigUInt::add(out, signBit(format));
      return out;
    }
    if (sign) mantissa = BigUInt::add(mantissa, signBit(format));
    return mantissa;
  }
  const int precision = format.fracBits + 1;
  const int scale = precision - 1 - exp;
  BigUInt mantissa;
  if (scale >= 0) {
    BigUInt scaled = BigUInt::shl(numerator, static_cast<std::size_t>(scale));
    mantissa = roundDiv(scaled, denominator);
  } else {
    BigUInt scaledDen = BigUInt::shl(denominator, static_cast<std::size_t>(-scale));
    mantissa = roundDiv(numerator, scaledDen);
  }
  BigUInt limit = BigUInt::shl(BigUInt(1), static_cast<std::size_t>(precision));
  if (BigUInt::compare(mantissa, limit) >= 0) {
    mantissa.shrBits(1);
    exp += 1;
    if (exp > format.maxExp()) return packInfinity(format, sign);
  }
  BigUInt fracMask = BigUInt::shl(BigUInt(1), static_cast<std::size_t>(format.fracBits));
  fracMask = BigUInt::sub(fracMask, BigUInt(1));
  BigUInt frac;
  frac.limbs().resize(std::max(mantissa.limbCount(), fracMask.limbCount()), 0);
  for (std::size_t i = 0; i < frac.limbCount(); i += 1) {
    frac.limbs()[i] = static_cast<std::uint32_t>(mantissa.limb(i) & fracMask.limb(i));
  }
  frac.trim();
  BigUInt expField(static_cast<std::uint64_t>(exp + format.bias));
  expField.shlBits(static_cast<std::size_t>(format.fracBits));
  BigUInt out = BigUInt::add(expField, frac);
  if (sign) out = BigUInt::add(out, signBit(format));
  return out;
}

BigUInt parseDecimal(const Format& format, const std::string& input) {
  std::string text = input;
  bool sign = false;
  if (!text.empty() && (text[0] == '-' || text[0] == '+')) {
    sign = text[0] == '-';
    text.erase(0, 1);
  }
  long long exponent = 0;
  const std::size_t expAt = text.find_first_of("eE");
  if (expAt != std::string::npos) {
    exponent = std::stoll(text.substr(expAt + 1));
    text = text.substr(0, expAt);
  }
  const std::size_t dot = text.find('.');
  std::string digits = text;
  long long fractional = 0;
  if (dot != std::string::npos) {
    digits = text.substr(0, dot) + text.substr(dot + 1);
    fractional = static_cast<long long>(text.size() - dot - 1);
  }
  if (digits.empty()) throw std::runtime_error("invalid decimal literal");
  for (const char ch : digits) {
    if (ch < '0' || ch > '9') throw std::runtime_error("invalid decimal literal");
  }
  BigUInt numerator = BigUInt::fromDecimal(digits);
  if (numerator.isZero()) return packZero(format, sign);
  const long long decimalExponent = fractional - exponent;
  BigUInt denominator(1);
  if (decimalExponent >= 0) {
    denominator = BigUInt::pow10(static_cast<std::size_t>(decimalExponent));
  } else {
    numerator = BigUInt::mul(numerator, BigUInt::pow10(static_cast<std::size_t>(-decimalExponent)));
  }
  return rationalToFormat(format, sign, std::move(numerator), denominator);
}

std::uint32_t toU32(const BigUInt& value) { return static_cast<std::uint32_t>(value.toU64()); }

Float128Bits toF128Bits(const BigUInt& value) {
  BigUInt mask = BigUInt::shl(BigUInt(1), 64);
  mask = BigUInt::sub(mask, BigUInt(1));
  BigUInt low;
  low.limbs().resize(2, 0);
  low.limbs()[0] = static_cast<std::uint32_t>(value.limb(0));
  low.limbs()[1] = static_cast<std::uint32_t>(value.limb(1));
  low.trim();
  BigUInt high = BigUInt::shr(value, 64);
  return Float128Bits{low.toU64(), high.toU64()};
}

BigUInt fromF128Bits(Float128Bits bits) {
  BigUInt out(bits.hi);
  out.shlBits(64);
  out = BigUInt::add(out, BigUInt(bits.lo));
  return out;
}

BigUInt f32BitsToBig(std::uint32_t bits) { return BigUInt(bits); }

}  // namespace

std::uint32_t f32Add(std::uint32_t a, std::uint32_t b) {
  return toU32(addSub(kF32, f32BitsToBig(a), f32BitsToBig(b), false));
}
std::uint32_t f32Sub(std::uint32_t a, std::uint32_t b) {
  return toU32(addSub(kF32, f32BitsToBig(a), f32BitsToBig(b), true));
}
std::uint32_t f32Mul(std::uint32_t a, std::uint32_t b) {
  return toU32(multiply(kF32, f32BitsToBig(a), f32BitsToBig(b)));
}
std::uint32_t f32Div(std::uint32_t a, std::uint32_t b) {
  return toU32(divide(kF32, f32BitsToBig(a), f32BitsToBig(b)));
}
bool f32Eq(std::uint32_t a, std::uint32_t b) {
  return compare(kF32, f32BitsToBig(a), f32BitsToBig(b)).eq;
}
bool f32Lt(std::uint32_t a, std::uint32_t b) {
  return compare(kF32, f32BitsToBig(a), f32BitsToBig(b)).lt;
}
bool f32Le(std::uint32_t a, std::uint32_t b) {
  return compare(kF32, f32BitsToBig(a), f32BitsToBig(b)).le;
}
std::uint32_t f32FromSigned64(std::uint64_t valueBits) {
  return toU32(fromSigned64(kF32, valueBits));
}
std::uint32_t f32FromUnsigned64(std::uint64_t value) {
  return toU32(fromUnsigned64(kF32, value));
}
FloatToIntResult f32ToSigned64(std::uint32_t bits) {
  return toInteger(kF32, f32BitsToBig(bits), true);
}
FloatToIntResult f32ToUnsigned64(std::uint32_t bits) {
  return toInteger(kF32, f32BitsToBig(bits), false);
}
std::uint32_t f64ToF32(std::uint64_t bits) {
  return toU32(convertFormat(kF64, BigUInt(bits), kF32));
}
std::uint64_t f32ToF64(std::uint32_t bits) {
  return convertFormat(kF32, f32BitsToBig(bits), kF64).toU64();
}
std::uint32_t parseF32Decimal(const std::string& text) {
  return toU32(parseDecimal(kF32, text));
}

Float128Bits f128Add(Float128Bits a, Float128Bits b) {
  return toF128Bits(addSub(kF128, fromF128Bits(a), fromF128Bits(b), false));
}
Float128Bits f128Sub(Float128Bits a, Float128Bits b) {
  return toF128Bits(addSub(kF128, fromF128Bits(a), fromF128Bits(b), true));
}
Float128Bits f128Mul(Float128Bits a, Float128Bits b) {
  return toF128Bits(multiply(kF128, fromF128Bits(a), fromF128Bits(b)));
}
Float128Bits f128Div(Float128Bits a, Float128Bits b) {
  return toF128Bits(divide(kF128, fromF128Bits(a), fromF128Bits(b)));
}
bool f128Eq(Float128Bits a, Float128Bits b) {
  return compare(kF128, fromF128Bits(a), fromF128Bits(b)).eq;
}
bool f128Lt(Float128Bits a, Float128Bits b) {
  return compare(kF128, fromF128Bits(a), fromF128Bits(b)).lt;
}
bool f128Le(Float128Bits a, Float128Bits b) {
  return compare(kF128, fromF128Bits(a), fromF128Bits(b)).le;
}
Float128Bits f128FromSigned64(std::uint64_t valueBits) {
  return toF128Bits(fromSigned64(kF128, valueBits));
}
Float128Bits f128FromUnsigned64(std::uint64_t value) {
  return toF128Bits(fromUnsigned64(kF128, value));
}
FloatToIntResult f128ToSigned64(Float128Bits bits) {
  return toInteger(kF128, fromF128Bits(bits), true);
}
FloatToIntResult f128ToUnsigned64(Float128Bits bits) {
  return toInteger(kF128, fromF128Bits(bits), false);
}
Float128Bits f64ToF128(std::uint64_t bits) {
  return toF128Bits(convertFormat(kF64, BigUInt(bits), kF128));
}
std::uint64_t f128ToF64(Float128Bits bits) {
  return convertFormat(kF128, fromF128Bits(bits), kF64).toU64();
}
Float128Bits f32ToF128(std::uint32_t bits) {
  return toF128Bits(convertFormat(kF32, f32BitsToBig(bits), kF128));
}
std::uint32_t f128ToF32(Float128Bits bits) {
  return toU32(convertFormat(kF128, fromF128Bits(bits), kF32));
}
Float128Bits parseF128Decimal(const std::string& text) {
  return toF128Bits(parseDecimal(kF128, text));
}
bool f32IsNaN(std::uint32_t bits) {
  return decode(f32BitsToBig(bits), kF32).kind == Decoded::Kind::Nan;
}
bool f128IsNaN(Float128Bits bits) {
  return decode(fromF128Bits(bits), kF128).kind == Decoded::Kind::Nan;
}

}  // namespace softfloat
}  // namespace obr
