#include "Generator.hpp"
#include "../type/Type.hpp"

#include <cstdint>
#include <cstring>

namespace obr {

void Generator::emitStructCopyFrom(int count, int dstAddrSlot) {
  if (count <= 0) return;
  const int src = words_ + temp_;
  hold();
  storeSlot(src, TypeKind::Long);
  /* Whole-struct copy is one memory::move; addresses stay bit-addressed while
     the count is bytes (8 octets per scalar word). */
  loadSlot(src, TypeKind::Long);
  copy(1, 0);
  loadSlot(dstAddrSlot, TypeKind::Long);
  emit("place r2, " + std::to_string(count * 8));
  emit("move r3, r0, r1, r2");
  release();
  frameHeld_ = false;
}

/* M-G：packed 结构体 / union 的字节精确拷贝。值块按 64 位槽分配，但跨块拷贝只搬
   ceil(bits/8) 个八位组——写进 wire 缓冲时不能把块尾填充盖到相邻字段上。 */

void Generator::emitPackedCopyFrom(int bits, int dstAddrSlot) {
  const int octets = (bits + 7) / 8;
  if (octets <= 0) return;
  const int src = words_ + temp_;
  hold();
  storeSlot(src, TypeKind::Long);
  loadSlot(src, TypeKind::Long);
  copy(1, 0);
  loadSlot(dstAddrSlot, TypeKind::Long);
  emit("place r2, " + std::to_string(octets));
  emit("move r3, r0, r1, r2");
  release();
  frameHeld_ = false;
}

/* M-G：packed 成员 / union 成员的字节密度读写。地址在 r5；宽度来自成员原始位宽
   （8/16/32/64），byte/boolean 读出压回 0..255（ldi.octet 是补码，与 obr::oct 同口径）。 */

void Generator::emitPackedLoad(TypeKind type, int bits) {
  if (bits == 8) {
    emit("ldi.octet r0, r5");
    emit("place r1, 255");
    emit("and r0, r0, r1");
    if (type == TypeKind::Boolean) narrow(TypeKind::Boolean);
    return;
  }
  if (bits == 16) {
    emit("ldi.16 r0, r5");
    if (type == TypeKind::UShort) narrow(type);
    return;
  }
  if (bits == 32) {
    emit("ldi.32 r0, r5");
    if (type == TypeKind::UInt) narrow(type);
    return;
  }
  if (type == TypeKind::Float || type == TypeKind::Double) {
    emit("ldi.f64 r0, r5");
    return;
  }
  emit("ldi.64 r0, r5");
  if (type == TypeKind::ULong) narrow(type);
}

void Generator::emitPackedStore(TypeKind type, int bits) {
  (void)type;
  if (bits == 8) {
    emit("sti.octet r0, r5");
    return;
  }
  if (bits == 16) {
    emit("sti.16 r0, r5");
    return;
  }
  if (bits == 32) {
    emit("sti.32 r0, r5");
    return;
  }
  if (type == TypeKind::Float || type == TypeKind::Double) {
    emit("sti.f64 r0, r5");
    return;
  }
  emit("sti.64 r0, r5");
}

/* 结构体装箱：r0 = 源地址 → r0 = 堆上副本地址（集合槽存这个引用）。 */

void Generator::emitStructBox(int count) {
  const int src = words_ + temp_;
  hold();
  storeSlot(src, TypeKind::Long);
  const std::string ready = fresh("e");
  emit("load.64 r4, " + std::to_string(kHeapPtr));
  emit("place r5, 0");
  emit("eq r0, r4, r5");
  emit("jz r0, " + ready);
  emitAddressValue(4, kHeap);
  emit(ready + ":");
  copy(0, 4);
  emit("place r1, " + std::to_string(count * 64));
  emit("add r4, r4, r1");
  emit("store.64 r4, " + std::to_string(kHeapPtr));
  const int base = words_ + temp_;
  hold();
  storeSlot(base, TypeKind::Long);
  loadSlot(src, TypeKind::Long);
  copy(1, 0);
  loadSlot(base, TypeKind::Long);
  emit("place r2, " + std::to_string(count * 8));
  emit("move r3, r0, r1, r2");
  loadSlot(base, TypeKind::Long);
  release();
  release();
  frameHeld_ = false;
}

/* 结构体装箱（任意值形态）：先落临时字块，再拷上堆；r0 = 堆副本地址。 */

void Generator::emitStructBoxValue(const Expr& arg) {
  const int count = structWords(arg.typeName);
  const int block = words_ + temp_;
  for (int j = 0; j < count; j += 1) hold();
  const int addrSlot = words_ + temp_;
  hold();
  address(block);
  copy(0, 5);
  storeSlot(addrSlot, TypeKind::Long);
  emitStructValueTo(arg, addrSlot);
  release();
  address(block);
  copy(0, 5);
  emitStructBox(count);
  for (int j = 0; j < count; j += 1) release();
}

/* 结构体值落到目的地址：真正返回结构体的函数调用直写目的（省一次拷贝）；
   其余（变量/字段/下标/集合 pop、get/装箱引用）取值地址再拷。
   M-G：packed 结构体 / union 按字节精确拷贝（bits/8 个八位组），不盖块尾填充。 */

void Generator::emitStructValueTo(const Expr& expr, int dstAddrSlot) {
  /* M-B：span 构造/子切片是两字值生产点，直写目的块（同结构体调用直写省一次拷贝）。 */
  if (expr.kind == Expr::Kind::Call && (expr.integer == -10 || expr.integer == -11)) {
    if (expr.integer == -10) emitSpanCtorTo(expr, dstAddrSlot);
    else emitSpanSubTo(expr, dstAddrSlot);
    return;
  }
  const int count = valueWordsOf(expr);
  int byteBits = 0;
  if (expr.type == TypeKind::Struct) {
    if (!packedStructBits(expr.typeName, byteBits)) byteBits = 0;
  } else if (expr.type == TypeKind::Union) {
    byteBits = unionBitsOf(expr.typeName);
  }
  const bool direct = (expr.kind == Expr::Kind::Call || expr.kind == Expr::Kind::VirtualCall)
    && expr.integer >= 0
    && ((*functions_)[static_cast<std::size_t>(expr.integer)].ret == TypeKind::Struct
      || (*functions_)[static_cast<std::size_t>(expr.integer)].ret == TypeKind::Union
      || (*functions_)[static_cast<std::size_t>(expr.integer)].ret == TypeKind::Span);
  if (direct) {
    structDestSlot_ = dstAddrSlot;
    structDestWords_ = count;
    gen(expr);
    structDestSlot_ = -1;
    return;
  }
  emitAddress(expr);
  if (byteBits > 0) emitPackedCopyFrom(byteBits, dstAddrSlot);
  else emitStructCopyFrom(count, dstAddrSlot);
}

/* 结构体实参展平成 count 个字槽（值传递 ABI：参数按字走 r1..r6/软件栈）。
   M-B：span 实参同样展平（两字：元素位地址 + 元素个数）。 */

void Generator::pushStructArgWords(const Expr& arg, std::vector<int>& slots, std::vector<TypeKind>& kinds) {
  const int count = valueWordsOf(arg);
  /* 目的块 = N 个字槽，直接当实参字（值传递 ABI）；调用结果直写块，其余取地址拷入。 */
  const int block = words_ + temp_;
  for (int j = 0; j < count; j += 1) hold();
  const int addrSlot = words_ + temp_;
  hold();
  address(block);
  copy(0, 5);
  storeSlot(addrSlot, TypeKind::Long);
  emitStructValueTo(arg, addrSlot);
  release();
  for (int j = 0; j < count; j += 1) {
    slots.push_back(block + j);
    kinds.push_back(TypeKind::Long);
  }
}

}  // namespace obr
