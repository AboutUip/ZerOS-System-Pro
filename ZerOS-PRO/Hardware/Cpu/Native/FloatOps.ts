/**
 * @module ZerOS.Hardware.Cpu.FloatOps
 * @description Deterministic IEEE-754 binary32 / binary128 software arithmetic
 *
 * Shared by the ZCP3 core, the legacy program-binary path and host tools.
 * binary64 (float/double) keeps its existing path; this module adds the two
 * new Obr/ZCP3 formats:
 *   - binary32: 1+8+23, decode/round-to-nearest-even, subnormals, signed zero.
 *   - binary128: 1+15+112, software integer arithmetic with exact rounding.
 *
 * All finite operations are exact in BigInt and only rounded once at pack
 * time. NaNs are canonicalized (sign 0, quiet bit set, payload cleared):
 *   binary32: 0x7fc00000
 *   binary128: 0x7fff8000000000000000000000000000
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      export interface FloatFormat {
        readonly totalBits: number;
        readonly expBits: number;
        readonly fracBits: number;
        readonly bias: number;
        readonly maxExp: number;
        readonly minExp: number;
        readonly expMask: bigint;
        readonly fracMask: bigint;
        readonly signBit: bigint;
        readonly canonicalNaN: bigint;
      }

      function makeFormat(totalBits: number, expBits: number, fracBits: number, bias: number): FloatFormat {
        const expMask = (1n << BigInt(expBits)) - 1n;
        const fracMask = (1n << BigInt(fracBits)) - 1n;
        const signBit = 1n << BigInt(totalBits - 1);
        const maxExp = bias;
        const minExp = 1 - bias;
        const canonicalNaN = (expMask << BigInt(fracBits)) | (1n << BigInt(fracBits - 1));
        return {
          totalBits,
          expBits,
          fracBits,
          bias,
          maxExp,
          minExp,
          expMask,
          fracMask,
          signBit,
          canonicalNaN,
        };
      }

      export const F32: FloatFormat = makeFormat(32, 8, 23, 127);
      export const F64: FloatFormat = makeFormat(64, 11, 52, 1023);
      export const F128: FloatFormat = makeFormat(128, 15, 112, 16383);

      export const F32CanonicalNaN = F32.canonicalNaN;
      export const F128CanonicalNaN = F128.canonicalNaN;
      export const F64CanonicalNaN = F64.canonicalNaN;

      function maskWidth(value: bigint, format: FloatFormat): bigint {
        return BigInt.asUintN(format.totalBits, value);
      }

      function bitLength(value: bigint): number {
        if (value <= 0n) return 0;
        return value.toString(2).length;
      }

      function signBitValue(sign: boolean, format: FloatFormat): bigint {
        return sign ? format.signBit : 0n;
      }

      function packInfinity(sign: boolean, format: FloatFormat): bigint {
        return signBitValue(sign, format) | (format.expMask << BigInt(format.fracBits));
      }

      function packZero(sign: boolean, format: FloatFormat): bigint {
        return signBitValue(sign, format);
      }

      interface Decoded {
        readonly sign: boolean;
        readonly kind: "zero" | "subnormal" | "normal" | "inf" | "nan";
        /** Unbiased exponent for finite values; value = sig * 2^(exp - fracBits). */
        readonly exp: number;
        readonly sig: bigint;
      }

      function decode(bits: bigint, format: FloatFormat): Decoded {
        const value = maskWidth(bits, format);
        const sign = (value & format.signBit) !== 0n;
        const expField = Number((value >> BigInt(format.fracBits)) & format.expMask);
        const frac = value & format.fracMask;
        if (expField === 0) {
          if (frac === 0n) return { sign, kind: "zero", exp: 1 - format.bias, sig: 0n };
          return { sign, kind: "subnormal", exp: 1 - format.bias, sig: frac };
        }
        if (expField === Number(format.expMask)) {
          if (frac === 0n) return { sign, kind: "inf", exp: 0, sig: 0n };
          return { sign, kind: "nan", exp: 0, sig: 0n };
        }
        return {
          sign,
          kind: "normal",
          exp: expField - format.bias,
          sig: (1n << BigInt(format.fracBits)) | frac,
        };
      }

      /** Round |sig| / 2^shift to nearest, ties to even. */
      function roundRightEven(sig: bigint, shift: number): bigint {
        if (shift <= 0) return sig << BigInt(-shift);
        const bits = bitLength(sig);
        if (shift > bits) return 0n;
        const shiftBig = BigInt(shift);
        const quotient = sig >> shiftBig;
        const remainder = sig & ((1n << shiftBig) - 1n);
        const half = 1n << BigInt(shift - 1);
        if (remainder > half || (remainder === half && (quotient & 1n) === 1n)) {
          return quotient + 1n;
        }
        return quotient;
      }

      /**
       * Pack sign * sig * 2^exp2 into format using round-to-nearest-even.
       */
      function roundPack(format: FloatFormat, sign: boolean, sig: bigint, exp2: number): bigint {
        if (sig === 0n) return packZero(sign, format);
        const bits = bitLength(sig);
        let exp = bits - 1 + exp2;
        if (exp > format.maxExp) return packInfinity(sign, format);
        const precision = format.fracBits + 1;
        if (exp < format.minExp) {
          // Subnormal: unit is 2^(minExp - fracBits).
          const shift = exp2 - format.minExp + format.fracBits;
          let mantissa: bigint;
          if (shift >= 0) mantissa = sig << BigInt(shift);
          else mantissa = roundRightEven(sig, -shift);
          if (mantissa === 0n) return packZero(sign, format);
          const normalThreshold = 1n << BigInt(format.fracBits);
          if (mantissa >= normalThreshold) {
            // Nearest rounding of a subnormal can only carry to the minimum
            // normal value 2^minExp (exp field 1, fraction 0).
            return signBitValue(sign, format) | (1n << BigInt(format.fracBits));
          }
          return signBitValue(sign, format) | mantissa;
        }
        const shift = precision - bits;
        let mantissa: bigint;
        if (shift >= 0) mantissa = sig << BigInt(shift);
        else mantissa = roundRightEven(sig, -shift);
        if (mantissa >= (1n << BigInt(precision))) {
          mantissa >>= 1n;
          exp += 1;
          if (exp > format.maxExp) return packInfinity(sign, format);
        }
        const expField = BigInt(exp + format.bias);
        return signBitValue(sign, format)
          | (expField << BigInt(format.fracBits))
          | (mantissa & format.fracMask);
      }

      function zeroSign(signA: boolean, signB: boolean, subtraction: boolean): boolean {
        const signRight = signB !== subtraction;
        return signA && signRight;
      }

      function addSub(format: FloatFormat, leftBits: bigint, rightBits: bigint, subtraction: boolean): bigint {
        const left = decode(leftBits, format);
        const right = decode(rightBits, format);
        if (left.kind === "nan" || right.kind === "nan") return format.canonicalNaN;
        const rightSign = right.sign !== subtraction;
        if (left.kind === "inf" || right.kind === "inf") {
          if (left.kind === "inf" && right.kind === "inf") {
            if (left.sign !== rightSign) return format.canonicalNaN;
            return packInfinity(left.sign, format);
          }
          if (left.kind === "inf") return packInfinity(left.sign, format);
          return packInfinity(rightSign, format);
        }
        if (left.kind === "zero" && right.kind === "zero") {
          return packZero(zeroSign(left.sign, right.sign, subtraction), format);
        }
        if (left.kind === "zero") return roundPack(format, rightSign, right.sig, right.exp - format.fracBits);
        if (right.kind === "zero") return roundPack(format, left.sign, left.sig, left.exp - format.fracBits);
        const baseExp = Math.min(left.exp, right.exp);
        const sigLeft = left.sig << BigInt(left.exp - baseExp);
        const sigRight = right.sig << BigInt(right.exp - baseExp);
        const exp2 = baseExp - format.fracBits;
        if (left.sign === rightSign) {
          return roundPack(format, left.sign, sigLeft + sigRight, exp2);
        }
        if (sigLeft === sigRight) return packZero(false, format);
        if (sigLeft > sigRight) return roundPack(format, left.sign, sigLeft - sigRight, exp2);
        return roundPack(format, rightSign, sigRight - sigLeft, exp2);
      }

      function multiply(format: FloatFormat, leftBits: bigint, rightBits: bigint): bigint {
        const left = decode(leftBits, format);
        const right = decode(rightBits, format);
        if (left.kind === "nan" || right.kind === "nan") return format.canonicalNaN;
        const sign = left.sign !== right.sign;
        if (left.kind === "inf" || right.kind === "inf") {
          if (left.kind === "zero" || right.kind === "zero") return format.canonicalNaN;
          return packInfinity(sign, format);
        }
        if (left.kind === "zero" || right.kind === "zero") return packZero(sign, format);
        return roundPack(
          format,
          sign,
          left.sig * right.sig,
          (left.exp - format.fracBits) + (right.exp - format.fracBits),
        );
      }

      function divide(format: FloatFormat, leftBits: bigint, rightBits: bigint): bigint {
        const left = decode(leftBits, format);
        const right = decode(rightBits, format);
        if (left.kind === "nan" || right.kind === "nan") return format.canonicalNaN;
        const sign = left.sign !== right.sign;
        if (left.kind === "inf") {
          if (right.kind === "inf") return format.canonicalNaN;
          return packInfinity(sign, format);
        }
        if (right.kind === "inf") return packZero(sign, format);
        if (right.kind === "zero") {
          if (left.kind === "zero") return format.canonicalNaN;
          return packInfinity(sign, format);
        }
        if (left.kind === "zero") return packZero(sign, format);
        const sigA = left.sig;
        const sigB = right.sig;
        const d = left.exp - right.exp;
        let floorLog = bitLength(sigA) - bitLength(sigB);
        const compareRatio = (candidate: number): number => {
          if (candidate >= 0) {
            const rhs = sigB << BigInt(candidate);
            return sigA < rhs ? -1 : sigA > rhs ? 1 : 0;
          }
          const lhs = sigA << BigInt(-candidate);
          return lhs < sigB ? -1 : lhs > sigB ? 1 : 0;
        };
        while (compareRatio(floorLog) < 0) floorLog -= 1;
        while (compareRatio(floorLog + 1) >= 0) floorLog += 1;
        let exp = floorLog + d;
        if (exp > format.maxExp) return packInfinity(sign, format);
        if (exp < format.minExp) {
          const shift = d - format.minExp + format.fracBits;
          const mantissa = shift >= 0
            ? roundDiv(sigA << BigInt(shift), sigB)
            : roundDiv(sigA, sigB << BigInt(-shift));
          if (mantissa === 0n) return packZero(sign, format);
          const threshold = 1n << BigInt(format.fracBits);
          if (mantissa >= threshold) {
            return signBitValue(sign, format) | threshold;
          }
          return signBitValue(sign, format) | mantissa;
        }
        const precision = format.fracBits + 1;
        const shift = precision - 1 - floorLog;
        let mantissa = shift >= 0
          ? roundDiv(sigA << BigInt(shift), sigB)
          : roundDiv(sigA, sigB << BigInt(-shift));
        if (mantissa >= (1n << BigInt(precision))) {
          mantissa >>= 1n;
          exp += 1;
          if (exp > format.maxExp) return packInfinity(sign, format);
        }
        const expField = BigInt(exp + format.bias);
        return signBitValue(sign, format)
          | (expField << BigInt(format.fracBits))
          | (mantissa & format.fracMask);
      }

      function roundDiv(num: bigint, den: bigint): bigint {
        let quotient = num / den;
        const remainder = num % den;
        const twice = remainder * 2n;
        if (twice > den || (twice === den && (quotient & 1n) === 1n)) {
          quotient += 1n;
        }
        return quotient;
      }

      interface CompareResult {
        readonly eq: boolean;
        readonly lt: boolean;
        readonly le: boolean;
      }

      function compare(format: FloatFormat, leftBits: bigint, rightBits: bigint): CompareResult {
        const left = decode(leftBits, format);
        const right = decode(rightBits, format);
        if (left.kind === "nan" || right.kind === "nan") {
          return { eq: false, lt: false, le: false };
        }
        if (left.kind === "inf" || right.kind === "inf") {
          if (left.kind === "inf" && right.kind === "inf") {
            if (left.sign !== right.sign) {
              const lt = left.sign;
              return { eq: false, lt, le: lt };
            }
            return { eq: true, lt: false, le: true };
          }
          if (left.kind === "inf") {
            return { eq: false, lt: left.sign, le: left.sign };
          }
          return { eq: false, lt: !right.sign, le: !right.sign };
        }
        if (left.kind === "zero" && right.kind === "zero") {
          return { eq: true, lt: false, le: true };
        }
        if (left.kind === "zero") {
          return { eq: false, lt: !right.sign, le: !right.sign };
        }
        if (right.kind === "zero") {
          return { eq: false, lt: left.sign, le: left.sign };
        }
        let magnitudeOrder: number;
        if (left.exp !== right.exp) magnitudeOrder = left.exp < right.exp ? -1 : 1;
        else if (left.sig !== right.sig) magnitudeOrder = left.sig < right.sig ? -1 : 1;
        else magnitudeOrder = 0;
        if (magnitudeOrder === 0) {
          if (left.sign !== right.sign) return { eq: false, lt: left.sign, le: left.sign };
          return { eq: true, lt: false, le: true };
        }
        if (left.sign !== right.sign) {
          const lt = left.sign;
          return { eq: false, lt, le: lt };
        }
        const lt = left.sign ? magnitudeOrder > 0 : magnitudeOrder < 0;
        return { eq: false, lt, le: lt };
      }

      function convertFormat(sourceFormat: FloatFormat, bits: bigint, targetFormat: FloatFormat): bigint {
        const source = decode(bits, sourceFormat);
        if (source.kind === "nan") return targetFormat.canonicalNaN;
        if (source.kind === "inf") return packInfinity(source.sign, targetFormat);
        if (source.kind === "zero") return packZero(source.sign, targetFormat);
        return roundPack(
          targetFormat,
          source.sign,
          source.sig,
          source.exp - sourceFormat.fracBits,
        );
      }

      function fromSigned64(format: FloatFormat, value: bigint): bigint {
        const sign = value < 0n;
        const magnitude = sign ? -value : value;
        return roundPack(format, sign, magnitude, 0);
      }

      function fromUnsigned64(format: FloatFormat, value: bigint): bigint {
        return roundPack(format, false, BigInt.asUintN(64, value), 0);
      }

      export interface FloatToIntResult {
        readonly ok: boolean;
        readonly reason?: "nan" | "inf" | "overflow";
        readonly value: bigint;
      }

      function toInteger(format: FloatFormat, bits: bigint, signed: boolean): FloatToIntResult {
        const decoded = decode(bits, format);
        if (decoded.kind === "nan") return { ok: false, reason: "nan", value: 0n };
        if (decoded.kind === "inf") return { ok: false, reason: "inf", value: 0n };
        if (decoded.kind === "zero") return { ok: true, value: 0n };
        const shift = decoded.exp - format.fracBits;
        let magnitude: bigint;
        if (shift >= 0) magnitude = decoded.sig << BigInt(shift);
        else magnitude = decoded.sig >> BigInt(-shift);
        if (signed) {
          const limit = 1n << 63n;
          if (decoded.sign) {
            if (magnitude > limit) return { ok: false, reason: "overflow", value: 0n };
            return { ok: true, value: -magnitude };
          }
          if (magnitude >= limit) return { ok: false, reason: "overflow", value: 0n };
          return { ok: true, value: magnitude };
        }
        if (decoded.sign) return { ok: false, reason: "overflow", value: 0n };
        if (magnitude > 0xffffffffffffffffn) return { ok: false, reason: "overflow", value: 0n };
        return { ok: true, value: magnitude };
      }

      function rationalToFormat(format: FloatFormat, sign: boolean, num: bigint, den: bigint): bigint {
        if (num === 0n) return packZero(sign, format);
        if (den <= 0n) throw new RangeError("denominator must be positive");
        let exp = bitLength(num) - bitLength(den);
        const compareScaled = (candidate: number): number => {
          if (candidate >= 0) {
            const scaled = den << BigInt(candidate);
            return num < scaled ? -1 : num > scaled ? 1 : 0;
          }
          const scaledNum = num << BigInt(-candidate);
          return scaledNum < den ? -1 : scaledNum > den ? 1 : 0;
        };
        while (compareScaled(exp) < 0) exp -= 1;
        while (compareScaled(exp + 1) >= 0) exp += 1;
        if (exp > format.maxExp) return packInfinity(sign, format);
        if (exp < format.minExp) {
          const shift = format.fracBits - format.minExp;
          const mantissa = roundDiv(num << BigInt(shift), den);
          if (mantissa === 0n) return packZero(sign, format);
          const normalThreshold = 1n << BigInt(format.fracBits);
          if (mantissa >= normalThreshold) {
            return signBitValue(sign, format) | (1n << BigInt(format.fracBits));
          }
          return signBitValue(sign, format) | mantissa;
        }
        const precision = format.fracBits + 1;
        const scale = precision - 1 - exp;
        let mantissa: bigint;
        if (scale >= 0) mantissa = roundDiv(num << BigInt(scale), den);
        else mantissa = roundDiv(num, den << BigInt(-scale));
        if (mantissa >= (1n << BigInt(precision))) {
          mantissa >>= 1n;
          exp += 1;
          if (exp > format.maxExp) return packInfinity(sign, format);
        }
        const expField = BigInt(exp + format.bias);
        return signBitValue(sign, format)
          | (expField << BigInt(format.fracBits))
          | (mantissa & format.fracMask);
      }

      export function parseDecimal(format: FloatFormat, text: string): bigint {
        let sign = false;
        let body = text;
        if (body.startsWith("-")) {
          sign = true;
          body = body.slice(1);
        } else if (body.startsWith("+")) {
          body = body.slice(1);
        }
        let exponent = 0;
        const expAt = body.search(/[eE]/);
        if (expAt >= 0) {
          exponent = Number.parseInt(body.slice(expAt + 1), 10);
          if (!Number.isFinite(exponent)) throw new RangeError(`invalid decimal exponent ${text}`);
          body = body.slice(0, expAt);
        }
        const dot = body.indexOf(".");
        let digits = body;
        let fractional = 0;
        if (dot >= 0) {
          digits = body.slice(0, dot) + body.slice(dot + 1);
          fractional = body.length - dot - 1;
        }
        if (digits.length === 0 || !/^[0-9]+$/.test(digits)) {
          throw new RangeError(`invalid decimal literal ${text}`);
        }
        const num = BigInt(digits);
        if (num === 0n) return packZero(sign, format);
        const decimalExponent = fractional - exponent;
        let numerator = num;
        let denominator = 1n;
        if (decimalExponent >= 0) {
          denominator = 10n ** BigInt(decimalExponent);
        } else {
          numerator = num * 10n ** BigInt(-decimalExponent);
        }
        return rationalToFormat(format, sign, numerator, denominator);
      }

      /* ------------------------------------------------------------------ */
      /* binary32 public surface                                             */
      /* ------------------------------------------------------------------ */

      export function f32Add(a: bigint, b: bigint): bigint {
        return addSub(F32, a, b, false);
      }
      export function f32Sub(a: bigint, b: bigint): bigint {
        return addSub(F32, a, b, true);
      }
      export function f32Mul(a: bigint, b: bigint): bigint {
        return multiply(F32, a, b);
      }
      export function f32Div(a: bigint, b: bigint): bigint {
        return divide(F32, a, b);
      }
      export function f32Eq(a: bigint, b: bigint): boolean {
        return compare(F32, a, b).eq;
      }
      export function f32Lt(a: bigint, b: bigint): boolean {
        return compare(F32, a, b).lt;
      }
      export function f32Le(a: bigint, b: bigint): boolean {
        return compare(F32, a, b).le;
      }
      export function f32FromSigned64(value: bigint): bigint {
        return fromSigned64(F32, value);
      }
      export function f32FromUnsigned64(value: bigint): bigint {
        return fromUnsigned64(F32, value);
      }
      export function f32ToSigned64(bits: bigint): FloatToIntResult {
        return toInteger(F32, bits, true);
      }
      export function f32ToUnsigned64(bits: bigint): FloatToIntResult {
        return toInteger(F32, bits, false);
      }
      export function f64ToF32(bits: bigint): bigint {
        return convertFormat(F64, bits, F32);
      }
      export function f32ToF64(bits: bigint): bigint {
        return convertFormat(F32, bits, F64);
      }
      export function f32ToF128(bits: bigint): bigint {
        return convertFormat(F32, bits, F128);
      }
      export function f128ToF32(bits: bigint): bigint {
        return convertFormat(F128, bits, F32);
      }
      export function parseF32Decimal(text: string): bigint {
        return parseDecimal(F32, text);
      }

      /* ------------------------------------------------------------------ */
      /* binary64 <-> binary128                                              */
      /* ------------------------------------------------------------------ */

      export function f64ToF128(bits: bigint): bigint {
        return convertFormat(F64, bits, F128);
      }
      export function f128ToF64(bits: bigint): bigint {
        return convertFormat(F128, bits, F64);
      }

      /* ------------------------------------------------------------------ */
      /* binary128 public surface                                            */
      /* ------------------------------------------------------------------ */

      export function f128Add(a: bigint, b: bigint): bigint {
        return addSub(F128, a, b, false);
      }
      export function f128Sub(a: bigint, b: bigint): bigint {
        return addSub(F128, a, b, true);
      }
      export function f128Mul(a: bigint, b: bigint): bigint {
        return multiply(F128, a, b);
      }
      export function f128Div(a: bigint, b: bigint): bigint {
        return divide(F128, a, b);
      }
      export function f128Eq(a: bigint, b: bigint): boolean {
        return compare(F128, a, b).eq;
      }
      export function f128Lt(a: bigint, b: bigint): boolean {
        return compare(F128, a, b).lt;
      }
      export function f128Le(a: bigint, b: bigint): boolean {
        return compare(F128, a, b).le;
      }
      export function f128FromSigned64(value: bigint): bigint {
        return fromSigned64(F128, value);
      }
      export function f128FromUnsigned64(value: bigint): bigint {
        return fromUnsigned64(F128, value);
      }
      export function f128ToSigned64(bits: bigint): FloatToIntResult {
        return toInteger(F128, bits, true);
      }
      export function f128ToUnsigned64(bits: bigint): FloatToIntResult {
        return toInteger(F128, bits, false);
      }
      export function f128IsNaN(bits: bigint): boolean {
        return decode(bits, F128).kind === "nan";
      }
      export function f32IsNaN(bits: bigint): boolean {
        return decode(bits, F32).kind === "nan";
      }
      export function f128Split(bits: bigint): { readonly low: bigint; readonly high: bigint } {
        const value = BigInt.asUintN(128, bits);
        return {
          low: value & 0xffffffffffffffffn,
          high: (value >> 64n) & 0xffffffffffffffffn,
        };
      }
      export function f128Join(low: bigint, high: bigint): bigint {
        return (BigInt.asUintN(64, high) << 64n) | BigInt.asUintN(64, low);
      }
      export function parseF128Decimal(text: string): bigint {
        return parseDecimal(F128, text);
      }
    }
  }
}
