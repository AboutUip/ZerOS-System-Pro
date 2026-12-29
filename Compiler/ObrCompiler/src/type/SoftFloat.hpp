#pragma once

#include <cstdint>
#include <string>
#include <vector>

namespace obr {

/** IEEE-754 binary128 bit pattern (little-endian word order: lo then hi). */
struct Float128Bits {
  std::uint64_t lo = 0;
  std::uint64_t hi = 0;
  bool operator==(const Float128Bits& other) const = default;
};

struct FloatToIntResult {
  bool ok = false;
  enum class Reason { Ok, Nan, Inf, Overflow } reason = Reason::Ok;
  std::uint64_t bits = 0;  // two's-complement u64 bit pattern on success
};

/** Deterministic software IEEE-754 binary32 / binary128 operations. */
namespace softfloat {

inline constexpr std::uint32_t kF32CanonicalNaN = 0x7fc00000u;
inline constexpr Float128Bits kF128CanonicalNaN{0, 0x7fff800000000000ULL};
inline constexpr Float128Bits kF128One{0, 0x3fff000000000000ULL};
inline constexpr Float128Bits kF128NegZero{0, 0x8000000000000000ULL};

std::uint32_t f32Add(std::uint32_t a, std::uint32_t b);
std::uint32_t f32Sub(std::uint32_t a, std::uint32_t b);
std::uint32_t f32Mul(std::uint32_t a, std::uint32_t b);
std::uint32_t f32Div(std::uint32_t a, std::uint32_t b);
bool f32Eq(std::uint32_t a, std::uint32_t b);
bool f32Lt(std::uint32_t a, std::uint32_t b);
bool f32Le(std::uint32_t a, std::uint32_t b);
std::uint32_t f32FromSigned64(std::uint64_t valueBits);
std::uint32_t f32FromUnsigned64(std::uint64_t value);
FloatToIntResult f32ToSigned64(std::uint32_t bits);
FloatToIntResult f32ToUnsigned64(std::uint32_t bits);
std::uint32_t f64ToF32(std::uint64_t bits);
std::uint64_t f32ToF64(std::uint32_t bits);
std::uint32_t parseF32Decimal(const std::string& text);

Float128Bits f128Add(Float128Bits a, Float128Bits b);
Float128Bits f128Sub(Float128Bits a, Float128Bits b);
Float128Bits f128Mul(Float128Bits a, Float128Bits b);
Float128Bits f128Div(Float128Bits a, Float128Bits b);
bool f128Eq(Float128Bits a, Float128Bits b);
bool f128Lt(Float128Bits a, Float128Bits b);
bool f128Le(Float128Bits a, Float128Bits b);
Float128Bits f128FromSigned64(std::uint64_t valueBits);
Float128Bits f128FromUnsigned64(std::uint64_t value);
FloatToIntResult f128ToSigned64(Float128Bits bits);
FloatToIntResult f128ToUnsigned64(Float128Bits bits);
Float128Bits f64ToF128(std::uint64_t bits);
std::uint64_t f128ToF64(Float128Bits bits);
Float128Bits f32ToF128(std::uint32_t bits);
std::uint32_t f128ToF32(Float128Bits bits);
Float128Bits parseF128Decimal(const std::string& text);

bool f32IsNaN(std::uint32_t bits);
bool f128IsNaN(Float128Bits bits);

}  // namespace softfloat
}  // namespace obr
