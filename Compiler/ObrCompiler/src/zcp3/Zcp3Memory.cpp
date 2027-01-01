#include "Zcp3Generator.hpp"

#include "../Diagnostic.hpp"
#include "../type/Type.hpp"

#include <cstdint>

namespace obr {
namespace zcp3 {
namespace {

constexpr uint64_t kMemHeaderBytes = 32;
constexpr uint64_t kMemFooterBytes = 16;
constexpr uint64_t kMemOverhead = kMemHeaderBytes + kMemFooterBytes;
constexpr uint64_t kMemMinPayload = 16;
constexpr uint64_t kMemMinSplitTotal = kMemOverhead + kMemMinPayload;
/* 32 字节块内头 + 载荷 + 16 字节块尾；头/尾魔数 + requested/capacity 两字校验。 */
constexpr uint64_t kMemAllocMagic = 0x4F42524D414C4C31ULL;
constexpr uint64_t kMemFreeMagic = 0x4F42524D46524545ULL;
constexpr uint64_t kMemFooterMagic = 0x4F42524D454E4431ULL;
constexpr uint64_t kScopeBytes = 32;  // previous frame, free head, serial, owning thread

}  // namespace

void Generator::ensureMemoryHeap() {
  if (memHeapPrepared_) return;
  ensureHeap();
  memHeapPrepared_ = true;
  const uint64_t offset = (data_.size() + 7u) & ~static_cast<uint64_t>(7u);
  data_.resize(static_cast<std::size_t>(offset) + 8u, 0);
  memFreeHeadSymbol_ = addSymbol(".heap.mem.free", ZbinSymbolBinding::Local, ZbinSectionType::Data,
                                 offset, 8u);
}

void Generator::compileMemoryAlloc(const Expr& expr) {
  if (expr.kids.size() != 1) failAt("memory::alloc requires 1 argument");
  compileExpr(expr.kids[0]);
  normalizeType(expr.kids[0].type);
  emitMov(1, 0);
  helperCallSymbol("__zcp3_mem_alloc");
}

void Generator::compileMemoryFree(const Expr& expr) {
  if (expr.kids.size() != 1) failAt("memory::free requires 1 argument");
  compileExpr(expr.kids[0]);
  emitMov(1, 0);
  helperCallSymbol("__zcp3_mem_free");
}

// Checkpoints are local to the generated heap. Store bookkeeping in the
// reservation itself and return a monotonically increasing opaque token.
// The inner scope cannot reuse or mutate an older explicit free list.
void Generator::emitHelperHeapMark() {
  const int failLabel = newLabel(), enter = newLabel();
  emitSymbolAddress(9, heapPtrSymbol_);
  emitLoad(10, 9, 8, 0);
  emitSymbolAddress(11, heapBaseSymbol_, static_cast<int64_t>(heapBytes_ - kScopeBytes));
  emitRegOp(op::kUlt, 12, 11, 10);
  emitBranchIfNonZero(12, failLabel);
  emitSymbolAddress(13, heapScopesSymbol_);
  emitLoad(14, 13, 8, 0);
  emitBranchIfZero(14, enter);
  emitLoad(15, 14, 8, 24);
  emitRegOp(op::kEq, 15, 15, 61);
  emitBranchIfZero(15, failLabel);
  bindLabel(enter);
  emitLoad(0, 13, 8, 8);
  emitConst(11, 1);
  emitRegOp(op::kAdd, 0, 0, 11);
  emitConst(12, 0);
  emitRegOp(op::kLt, 11, 12, 0);
  emitBranchIfZero(11, failLabel);
  emitSymbolAddress(15, memFreeHeadSymbol_);
  emitLoad(16, 15, 8, 0);
  emitStore(10, 14, 8, 0);
  emitStore(10, 16, 8, 8);
  emitStore(10, 0, 8, 16);
  emitStore(10, 61, 8, 24);
  emitStore(15, 12, 8, 0);
  emitStore(13, 10, 8, 0);
  emitStore(13, 0, 8, 8);
  emitConst(11, kScopeBytes);
  emitRegOp(op::kAdd, 11, 10, 11);
  emitStore(9, 11, 8, 0);
  emitRetReg(62);
  bindLabel(failLabel);
  emitConst(0, 0);
  emitRetReg(62);
}

void Generator::emitHelperHeapRewind() {
  const int failLabel = newLabel(), clear = newLabel(), tail = newLabel();
  emitSymbolAddress(9, heapScopesSymbol_);
  emitLoad(10, 9, 8, 0);
  emitBranchIfZero(10, failLabel);
  emitLoad(11, 10, 8, 16);
  emitRegOp(op::kEq, 11, 11, 1);
  emitBranchIfZero(11, failLabel);
  emitLoad(11, 10, 8, 24);
  emitRegOp(op::kEq, 11, 11, 61);
  emitBranchIfZero(11, failLabel);
  emitLoad(12, 10, 8, 0);
  emitLoad(13, 10, 8, 8);
  emitSymbolAddress(14, heapPtrSymbol_);
  emitLoad(15, 14, 8, 0);
  emitRegOp(op::kSub, 15, 15, 10);
  emitMov(16, 10);
  emitConst(17, 0);
  // repeat accepts at most 256 MiB per instruction; a configured heap can
  // be larger. Clear before publishing reuse so new objects start zeroed.
  emitConst(18, 1u << 28);
  bindLabel(clear);
  emitRegOp(op::kUlt, 19, 18, 15);
  emitBranchIfZero(19, tail);
  emitBlockOp(op::kRepeat, 0, 16, 17, 18);
  emitRegOp(op::kAdd, 16, 16, 18);
  emitRegOp(op::kSub, 15, 15, 18);
  emitJump(clear);
  bindLabel(tail);
  emitBlockOp(op::kRepeat, 0, 16, 17, 15);
  emitStore(14, 10, 8, 0);
  emitStore(9, 12, 8, 0);
  emitSymbolAddress(11, memFreeHeadSymbol_);
  emitStore(11, 13, 8, 0);
  emitConst(0, 0);
  emitRetReg(62);
  bindLabel(failLabel);
  emitConst(0, static_cast<uint64_t>(-22));
  emitRetReg(62);
}

void Generator::emitHelperMemAlloc() {
  ensureMemoryHeap();
  emitMov(30, 62);  // save link register; helper makes no nested calls
  emitMov(20, 1);   // requested bytes
  const int failLabel = newLabel();
  const int searchLabel = newLabel();
  const int nextLabel = newLabel();
  const int foundLabel = newLabel();
  const int growLabel = newLabel();
  const int finishLabel = newLabel();
  const int noSplitLabel = newLabel();

  // bytes <= 0 -> null
  emitConst(9, 0);
  emitRegOp(op::kLt, 10, 20, 9);
  emitBranchIfNonZero(10, failLabel);
  emitBranchIfZero(20, failLabel);
  // giant request cannot fit over heap capacity (checked before rounding to avoid overflow)
  emitConst(9, heapBytes_ - kMemOverhead);
  emitRegOp(op::kUlt, 10, 9, 20);
  emitBranchIfNonZero(10, failLabel);
  // capacity = alignUp(bytes, 16)
  emitConst(9, 15);
  emitRegOp(op::kAdd, 21, 20, 9);
  emitConst(9, ~static_cast<uint64_t>(15));
  emitRegOp(op::kAnd, 21, 21, 9);
  emitConst(9, heapBytes_ - kMemOverhead);
  emitRegOp(op::kUlt, 10, 9, 21);
  emitBranchIfNonZero(10, failLabel);

  // deterministic first-fit over the explicit free list (LIFO insertion)
  emitSymbolAddress(9, memFreeHeadSymbol_);
  emitLoad(22, 9, 8, 0);  // cur block header
  emitConst(23, 0);       // prev block header
  bindLabel(searchLabel);
  emitBranchIfZero(22, growLabel);
  emitLoad(24, 22, 8, 16);  // cur capacity
  emitRegOp(op::kUlt, 10, 24, 21);
  emitBranchIfNonZero(10, nextLabel);
  emitJump(foundLabel);
  bindLabel(nextLabel);
  emitMov(23, 22);
  emitLoad(22, 22, 8, 24);
  emitJump(searchLabel);

  bindLabel(foundLabel);
  // unlink cur from free list
  emitLoad(25, 22, 8, 24);
  const int prevZeroLabel = newLabel();
  const int unlinkedLabel = newLabel();
  emitBranchIfZero(23, prevZeroLabel);
  emitStore(23, 25, 8, 24);
  emitJump(unlinkedLabel);
  bindLabel(prevZeroLabel);
  emitSymbolAddress(9, memFreeHeadSymbol_);
  emitStore(9, 25, 8, 0);
  bindLabel(unlinkedLabel);
  emitMov(27, 24);  // actual capacity starts at old capacity
  // split when oldCap - cap >= 64 (remainder header+footer+16-byte payload fits)
  emitRegOp(op::kSub, 26, 24, 21);
  emitConst(9, kMemMinSplitTotal);
  emitRegOp(op::kUlt, 10, 26, 9);
  emitBranchIfNonZero(10, noSplitLabel);
  emitConst(9, kMemOverhead);
  emitRegOp(op::kSub, 25, 26, 9);  // remainder capacity
  // remainder block starts at cur + 48 + cap
  emitRegOp(op::kAdd, 28, 22, 9);
  emitRegOp(op::kAdd, 28, 28, 21);
  emitSymbolAddress(9, memFreeHeadSymbol_);
  emitLoad(29, 9, 8, 0);  // current head
  emitConst(10, kMemFreeMagic);
  emitStore(28, 10, 8, 0);
  emitConst(10, 0);
  emitStore(28, 10, 8, 8);
  emitStore(28, 25, 8, 16);
  emitStore(28, 29, 8, 24);
  emitSymbolAddress(9, memFreeHeadSymbol_);
  emitStore(9, 28, 8, 0);
  // remainder footer at rem + 32 + remCap
  emitConst(9, kMemHeaderBytes);
  emitRegOp(op::kAdd, 10, 28, 9);
  emitRegOp(op::kAdd, 10, 10, 25);
  emitConst(11, kMemFooterMagic);
  emitStore(10, 11, 8, 0);
  emitStore(10, 25, 8, 8);
  // cur capacity becomes cap
  emitStore(22, 21, 8, 16);
  emitMov(27, 21);
  bindLabel(noSplitLabel);
  emitMov(26, 22);
  emitJump(finishLabel);

  bindLabel(growLabel);
  // align current bump pointer up to 16 and reserve [block + header + cap + footer]
  emitSymbolAddress(9, heapPtrSymbol_);
  emitLoad(22, 9, 8, 0);
  emitConst(10, 15);
  emitRegOp(op::kAdd, 23, 22, 10);
  emitConst(10, ~static_cast<uint64_t>(15));
  emitRegOp(op::kAnd, 23, 23, 10);
  emitConst(10, kMemOverhead);
  emitRegOp(op::kAdd, 24, 21, 10);
  emitRegOp(op::kAdd, 25, 23, 24);
  emitSymbolAddress(11, heapBaseSymbol_, static_cast<int64_t>(heapBytes_));
  emitRegOp(op::kUlt, 10, 11, 25);
  emitBranchIfNonZero(10, failLabel);
  emitSymbolAddress(9, heapPtrSymbol_);
  emitStore(9, 25, 8, 0);
  emitMov(26, 23);
  emitMov(27, 21);

  bindLabel(finishLabel);
  // r26 = block start, r27 = capacity, r20 = requested
  emitConst(9, kMemAllocMagic);
  emitStore(26, 9, 8, 0);
  emitStore(26, 20, 8, 8);
  emitStore(26, 27, 8, 16);
  emitConst(9, 0);
  emitStore(26, 9, 8, 24);
  // footer at block + 32 + capacity
  emitConst(9, kMemHeaderBytes);
  emitRegOp(op::kAdd, 10, 26, 9);
  emitRegOp(op::kAdd, 10, 10, 27);
  emitConst(11, kMemFooterMagic);
  emitStore(10, 11, 8, 0);
  emitStore(10, 27, 8, 8);
  // zero payload (block + 32, capacity bytes)
  emitRegOp(op::kAdd, 28, 26, 9);
  emitConst(29, 0);
  emitBlockOp(op::kRepeat, 0, 28, 29, 27);
  emitMov(0, 28);
  emitRetReg(30);

  bindLabel(failLabel);
  emitConst(0, 0);
  emitRetReg(30);
}

void Generator::emitHelperMemFree() {
  ensureMemoryHeap();
  emitMov(30, 62);
  emitMov(20, 1);
  const int failLabel = newLabel();
  const int okLabel = newLabel();
  // free(null) is a harmless no-op returning 0
  emitBranchIfZero(20, okLabel);
  // payload pointer must be 16-byte aligned
  emitConst(9, 15);
  emitRegOp(op::kAnd, 10, 20, 9);
  emitBranchIfNonZero(10, failLabel);
  // header = ptr - 32 must lie inside [heapBase, heapEnd)
  emitConst(9, kMemHeaderBytes);
  emitRegOp(op::kSub, 21, 20, 9);
  emitSymbolAddress(22, heapBaseSymbol_);
  emitRegOp(op::kUlt, 10, 21, 22);
  emitBranchIfNonZero(10, failLabel);
  if (heapScopesPrepared_) {
    // Rewinding must restore all outer allocations and their original list.
    emitSymbolAddress(9, heapScopesSymbol_);
    emitLoad(10, 9, 8, 0);
    emitRegOp(op::kUlt, 10, 21, 10);
    emitBranchIfNonZero(10, failLabel);
  }
  emitSymbolAddress(23, heapBaseSymbol_, static_cast<int64_t>(heapBytes_));
  emitRegOp(op::kUlt, 10, 23, 20);
  emitBranchIfNonZero(10, failLabel);
  // header magic must be the allocated magic (double free sees FREE magic -> -22)
  emitLoad(24, 21, 8, 0);
  emitConst(9, kMemAllocMagic);
  emitRegOp(op::kEq, 10, 24, 9);
  emitBranchIfZero(10, failLabel);
  // validate capacity: multiple of 16 and >= 16
  emitLoad(25, 21, 8, 16);
  emitConst(9, 15);
  emitRegOp(op::kAnd, 10, 25, 9);
  emitBranchIfNonZero(10, failLabel);
  emitConst(9, kMemMinPayload);
  emitRegOp(op::kUlt, 10, 25, 9);
  emitBranchIfNonZero(10, failLabel);
  // validate requested: > 0 and <= capacity
  emitLoad(26, 21, 8, 8);
  emitBranchIfZero(26, failLabel);
  emitConst(9, 0);
  emitRegOp(op::kLt, 10, 26, 9);
  emitBranchIfNonZero(10, failLabel);
  emitRegOp(op::kUlt, 10, 25, 26);
  emitBranchIfNonZero(10, failLabel);
  // footer at payload + capacity must fit and carry matching magic/capacity
  emitRegOp(op::kAdd, 27, 20, 25);
  emitRegOp(op::kUlt, 10, 27, 20);
  emitBranchIfNonZero(10, failLabel);
  emitConst(9, kMemFooterBytes);
  emitRegOp(op::kAdd, 28, 27, 9);
  emitRegOp(op::kUlt, 10, 28, 27);
  emitBranchIfNonZero(10, failLabel);
  emitRegOp(op::kUlt, 10, 23, 28);
  emitBranchIfNonZero(10, failLabel);
  emitLoad(29, 27, 8, 0);
  emitConst(9, kMemFooterMagic);
  emitRegOp(op::kEq, 10, 29, 9);
  emitBranchIfZero(10, failLabel);
  emitLoad(29, 27, 8, 8);
  emitRegOp(op::kEq, 10, 29, 25);
  emitBranchIfZero(10, failLabel);
  // mark free and push to free-list head
  emitConst(9, kMemFreeMagic);
  emitStore(21, 9, 8, 0);
  emitSymbolAddress(9, memFreeHeadSymbol_);
  emitLoad(10, 9, 8, 0);
  emitStore(21, 10, 8, 24);
  emitStore(9, 21, 8, 0);
  bindLabel(okLabel);
  emitConst(0, 0);
  emitRetReg(30);
  bindLabel(failLabel);
  emitConst(0, static_cast<uint64_t>(-22));
  emitRetReg(30);
}

}  // namespace zcp3
}  // namespace obr
