#include "Native.hpp"

namespace obr {
namespace {

void appendRex(std::vector<std::uint8_t>& out, bool w, bool r, bool x, bool b) {
  std::uint8_t byte = 0x40;
  if (w) byte = static_cast<std::uint8_t>(byte | 0x08);
  if (r) byte = static_cast<std::uint8_t>(byte | 0x04);
  if (x) byte = static_cast<std::uint8_t>(byte | 0x02);
  if (b) byte = static_cast<std::uint8_t>(byte | 0x01);
  out.push_back(byte);
}

void append32(std::vector<std::uint8_t>& out, std::uint32_t value) {
  for (int shift = 0; shift < 32; shift += 8) {
    out.push_back(static_cast<std::uint8_t>((value >> shift) & 0xFFu));
  }
}

bool same(const std::vector<std::uint8_t>& got, const std::vector<std::uint8_t>& want) {
  return got == want;
}

}

std::vector<std::uint8_t> nativeMovImm(int reg, std::uint64_t imm) {
  std::vector<std::uint8_t> out;
  appendRex(out, true, false, false, reg >= 8);
  out.push_back(static_cast<std::uint8_t>(0xB8 + (reg & 7)));
  for (int index = 0; index < 8; ++index) {
    out.push_back(static_cast<std::uint8_t>((imm >> (index * 8)) & 0xFFu));
  }
  return out;
}

std::vector<std::uint8_t> nativeAddReg(int dest, int src) {
  std::vector<std::uint8_t> out;
  appendRex(out, true, src >= 8, false, dest >= 8);
  out.push_back(0x01);
  out.push_back(static_cast<std::uint8_t>(0xC0 | ((src & 7) << 3) | (dest & 7)));
  return out;
}

std::vector<std::uint8_t> nativeMovStore(int base, int src) {
  std::vector<std::uint8_t> out;
  appendRex(out, true, src >= 8, false, base >= 8);
  out.push_back(0x89);
  out.push_back(static_cast<std::uint8_t>(((src & 7) << 3) | (base & 7)));
  return out;
}

std::vector<std::uint8_t> nativeMovLoad(int dest, int base) {
  std::vector<std::uint8_t> out;
  appendRex(out, true, dest >= 8, false, base >= 8);
  out.push_back(0x8B);
  out.push_back(static_cast<std::uint8_t>(((dest & 7) << 3) | (base & 7)));
  return out;
}

std::vector<std::uint8_t> nativeScaled(int opcode, int reg, int base, int index, int scale, int disp) {
  int scaleCode = -1;
  if (scale == 1) scaleCode = 0;
  if (scale == 2) scaleCode = 1;
  if (scale == 4) scaleCode = 2;
  if (scale == 8) scaleCode = 3;
  if (scaleCode < 0 || index == 4 || reg > 15 || base > 15 || index > 15) {
    return {};
  }
  if (opcode != 0x8D && opcode != 0x8B && opcode != 0x89) return {};
  /* disp 放得进 8 位就用 mod=01（5 字节），否则 mod=10 的 32 位位移（8 字节）。
     登记表 §1 的 mod=2 位移按符号扩成 64 位，原生执行器已支持。 */
  const bool disp8 = disp >= -128 && disp <= 127;
  std::vector<std::uint8_t> out;
  appendRex(out, true, reg >= 8, index >= 8, base >= 8);
  out.push_back(static_cast<std::uint8_t>(opcode));
  out.push_back(static_cast<std::uint8_t>((disp8 ? 0x40 : 0x80) | ((reg & 7) << 3) | 0x04));
  out.push_back(static_cast<std::uint8_t>((scaleCode << 6) | ((index & 7) << 3) | (base & 7)));
  if (disp8) {
    out.push_back(static_cast<std::uint8_t>(disp & 0xFF));
  } else {
    append32(out, static_cast<std::uint32_t>(disp));
  }
  return out;
}

std::vector<std::uint8_t> nativeLea(int dest, int base, int index, int scale, int disp) {
  return nativeScaled(0x8D, dest, base, index, scale, disp);
}

std::vector<std::uint8_t> nativeLeaBase(int dest, int base, int disp) {
  if (dest > 15 || base > 15 || (base & 7) == 4) return {};
  /* mod=00 且 rm=5 是相对指令指针，不是 [rbp]/[r13]。位移 0 改走 8 位位移。 */
  int mod = 0;
  if (disp != 0 || (base & 7) == 5) {
    mod = (disp >= -128 && disp <= 127) ? 1 : 2;
  }
  std::vector<std::uint8_t> out;
  appendRex(out, true, dest >= 8, false, base >= 8);
  out.push_back(0x8D);
  out.push_back(static_cast<std::uint8_t>((mod << 6) | ((dest & 7) << 3) | (base & 7)));
  if (mod == 1) out.push_back(static_cast<std::uint8_t>(disp & 0xFF));
  if (mod == 2) append32(out, static_cast<std::uint32_t>(disp));
  return out;
}

std::vector<std::uint8_t> nativeCore(int reg) {
  return nativeEscape(0x01, {reg});
}

std::vector<std::uint8_t> nativeEscape(int opcode, std::initializer_list<int> regs) {
  std::vector<std::uint8_t> out;
  out.push_back(0x0F);
  out.push_back(0x3F);
  out.push_back(static_cast<std::uint8_t>(opcode & 0xFF));
  for (int reg : regs) {
    out.push_back(static_cast<std::uint8_t>(reg & 0xFF));
  }
  return out;
}

bool nativeEncodeSelfCheck() {
  if (!same(nativeAddReg(0, 1), {0x48, 0x01, 0xC8})) return false;
  if (!same(nativeMovStore(1, 0), {0x48, 0x89, 0x01})) return false;
  if (!same(nativeMovLoad(0, 1), {0x48, 0x8B, 0x01})) return false;
  if (!same(nativeLea(0, 1, 2, 4, 16), {0x48, 0x8D, 0x44, 0x91, 0x10})) return false;
  if (!same(nativeLeaBase(8, 1, 64), {0x4C, 0x8D, 0x41, 0x40})) return false;
  if (!same(nativeLeaBase(0, 1, 0), {0x48, 0x8D, 0x01})) return false;
  if (!same(nativeLeaBase(0, 0, 4096), {0x48, 0x8D, 0x80, 0x00, 0x10, 0x00, 0x00})) return false;
  if (!nativeLeaBase(0, 4, 0).empty()) return false;
  if (!same(nativeScaled(0x89, 0, 1, 2, 8, 0), {0x48, 0x89, 0x44, 0xD1, 0x00})) return false;
  if (!same(nativeScaled(0x8B, 0, 1, 2, 4, 256), {0x48, 0x8B, 0x84, 0x91, 0x00, 0x01, 0x00, 0x00})) return false;
  if (!same(nativeScaled(0x8B, 0, 1, 2, 4, -129), {0x48, 0x8B, 0x84, 0x91, 0x7F, 0xFF, 0xFF, 0xFF})) return false;
  if (!nativeScaled(0x89, 0, 1, 4, 8, 0).empty()) return false;
  if (!same(nativeMovImm(8, 1), {0x49, 0xB8, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00})) return false;
  if (!same(nativeCore(0), {0x0F, 0x3F, 0x01, 0x00})) return false;
  if (!same(nativeEscape(2, {}), {0x0F, 0x3F, 0x02})) return false;
  if (!same(nativeEscape(3, {0, 1}), {0x0F, 0x3F, 0x03, 0x00, 0x01})) return false;
  if (!same(nativeEscape(4, {1, 0}), {0x0F, 0x3F, 0x04, 0x01, 0x00})) return false;
  if (!same(nativeEscape(5, {1, 0}), {0x0F, 0x3F, 0x05, 0x01, 0x00})) return false;
  if (!same(nativeEscape(6, {0}), {0x0F, 0x3F, 0x06, 0x00})) return false;
  if (!same(nativeEscape(10, {}), {0x0F, 0x3F, 0x0A})) return false;
  if (!same(nativeEscape(12, {0, 1, 2}), {0x0F, 0x3F, 0x0C, 0x00, 0x01, 0x02})) return false;
  if (!same(nativeEscape(13, {0, 1}), {0x0F, 0x3F, 0x0D, 0x00, 0x01})) return false;
  if (!same(nativeEscape(15, {0, 1}), {0x0F, 0x3F, 0x0F, 0x00, 0x01})) return false;
  if (!same(nativeEscape(16, {3, 0, 1, 2}), {0x0F, 0x3F, 0x10, 0x03, 0x00, 0x01, 0x02})) return false;
  if (!same(nativeEscape(17, {}), {0x0F, 0x3F, 0x11})) return false;
  if (!same(nativeEscape(18, {0, 1, 2, 3, 4}), {0x0F, 0x3F, 0x12, 0x00, 0x01, 0x02, 0x03, 0x04})) return false;
  if (!same(nativeEscape(19, {8, 0, 1, 2, 3, 6}), {0x0F, 0x3F, 0x13, 0x08, 0x00, 0x01, 0x02, 0x03, 0x06})) return false;
  if (!same(nativeEscape(58, {0, 1}), {0x0F, 0x3F, 0x3A, 0x00, 0x01})) return false;
  if (!same(nativeEscape(59, {0, 1}), {0x0F, 0x3F, 0x3B, 0x00, 0x01})) return false;
  if (!same(nativeEscape(60, {0, 1, 2, 3}), {0x0F, 0x3F, 0x3C, 0x00, 0x01, 0x02, 0x03})) return false;
  if (!same(nativeEscape(61, {0, 1, 2}), {0x0F, 0x3F, 0x3D, 0x00, 0x01, 0x02})) return false;
  if (!same(nativeEscape(0x3E, {0, 1, 2, 3}), {0x0F, 0x3F, 0x3E, 0x00, 0x01, 0x02, 0x03})) return false;
  if (!same(nativeEscape(0x3F, {0, 7, 6}), {0x0F, 0x3F, 0x3F, 0x00, 0x07, 0x06})) return false;
  return true;
}

}
