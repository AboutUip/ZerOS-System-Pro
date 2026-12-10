#include "Generator.hpp"

#include <string>

namespace obr {

/* 字符串按 Unicode 标量走。空引用停机，和 null 集合的下标例程一样，不造失败值。
   调用时 r0 是这份引用，成功时 r0 仍是它。 */

void Generator::emitStringNullHalt() {
  const std::string ok = fresh("e");
  emit("place r1, 0");
  emit("eq r2, r0, r1");
  emit("jz r2, " + ok);
  emit("halt");
  emit(ok + ":");
}

/* 下标或 sub 越界。检查已经把失败跳到 mkfail，成功落到这里。
   版本 2 且有 try 或 @Fails 时，失败值 code 1 走原来的归宿链。
   没人接就停机，rax 为 -1。版本 1 同样停机。 */

void Generator::emitStringOob(const std::string& mkfail, const std::string& checked) {
  const bool caught = failChecks_ && (!failTargets_.empty() || currentFails_);
  if (!caught) {
    emit("place r6, 1");
    emit("jnz r6, " + checked);
    emit(mkfail + ":");
    emit("place r0, -1");
    emit("halt");
    emit(checked + ":");
    return;
  }
  emitSpanBoundsEnd(mkfail, checked);
}

/* 字符串[下标]：0 ≤ 下标 < 长度，读出的 char 是这个标量。 */

void Generator::emitStringCharAt(const Expr& object, const Expr& index) {
  gen(object);
  const int base = words_ + temp_;
  hold();
  storeSlot(base, TypeKind::Long);
  loadSlot(base, TypeKind::Long);
  emitStringNullHalt();
  loadSlot(base, TypeKind::Long);
  emit("ldi.64 r0, r0");
  const int len = words_ + temp_;
  hold();
  storeSlot(len, TypeKind::Long);
  gen(index);
  const int at = words_ + temp_;
  hold();
  storeSlot(at, TypeKind::Long);
  const std::string mkfail = fresh("k");
  const std::string checked = fresh("e");
  loadSlot(at, TypeKind::Long);
  emit("place r1, 0");
  emit("lt r2, r0, r1");
  emit("jnz r2, " + mkfail);
  loadSlot(at, TypeKind::Long);
  copy(2, 0);
  loadSlot(len, TypeKind::Long);
  copy(1, 0);
  emit("le r0, r1, r2");
  emit("jnz r0, " + mkfail);
  emitStringOob(mkfail, checked);
  loadSlot(at, TypeKind::Long);
  emit("place r1, 32");
  emit("mul r0, r0, r1");
  emit("place r1, 64");
  emit("add r0, r0, r1");
  copy(1, 0);
  loadSlot(base, TypeKind::Long);
  emit("add r5, r0, r1");
  emit("ldi.32 r0, r5");
  release();
  release();
  release();
  frameHeld_ = false;
}

/* 堆上新开一份字符串：字 0 是标量个数，载荷还没写。出来时 r0 是这份对象。
   个数先留在 r6，位长留在 r2，中间不再落槽，避免把还指着堆的 r4 换成帧。 */

void Generator::emitStringFresh(int countSlot) {
  loadSlot(countSlot, TypeKind::Long);
  copy(6, 0);
  emit("place r1, 32");
  emit("mul r0, r0, r1");
  emit("place r1, 64");
  emit("add r0, r0, r1");
  copy(2, 0);
  const std::string ready = fresh("e");
  emit("load.64 r4, " + std::to_string(kHeapPtr));
  emit("place r5, 0");
  emit("eq r0, r4, r5");
  emit("jz r0, " + ready);
  emit("place r4, " + std::to_string(kHeap));
  emit(ready + ":");
  copy(0, 4);
  copy(1, 6);
  emit("sti.64 r1, r0");
  emit("add r4, r4, r2");
  emit("store.64 r4, " + std::to_string(kHeapPtr));
}

/* 字符串.sub(起始, 个数)。个数为 0 仍是一份空串对象。
   越界规则与下标相同。载荷用已有的 move 一次搬走，不拆成让出的小块。 */

void Generator::emitStringSub(const Expr& expr) {
  gen(expr.kids[0]);
  const int base = words_ + temp_;
  hold();
  storeSlot(base, TypeKind::Long);
  loadSlot(base, TypeKind::Long);
  emitStringNullHalt();
  loadSlot(base, TypeKind::Long);
  emit("ldi.64 r0, r0");
  const int len = words_ + temp_;
  hold();
  storeSlot(len, TypeKind::Long);
  gen(expr.kids[1]);
  const int start = words_ + temp_;
  hold();
  storeSlot(start, TypeKind::Long);
  gen(expr.kids[2]);
  const int count = words_ + temp_;
  hold();
  storeSlot(count, TypeKind::Long);
  const std::string mkfail = fresh("k");
  const std::string checked = fresh("e");
  loadSlot(start, TypeKind::Long);
  emit("place r1, 0");
  emit("lt r2, r0, r1");
  emit("jnz r2, " + mkfail);
  loadSlot(count, TypeKind::Long);
  emit("place r1, 0");
  emit("lt r2, r0, r1");
  emit("jnz r2, " + mkfail);
  loadSlot(start, TypeKind::Long);
  copy(2, 0);
  loadSlot(count, TypeKind::Long);
  copy(1, 0);
  emit("add r0, r1, r2");
  const int sum = words_ + temp_;
  hold();
  storeSlot(sum, TypeKind::Long);
  loadSlot(sum, TypeKind::Long);
  copy(2, 0);
  loadSlot(start, TypeKind::Long);
  copy(1, 0);
  emit("lt r0, r2, r1");
  emit("jnz r0, " + mkfail);
  loadSlot(sum, TypeKind::Long);
  copy(2, 0);
  loadSlot(len, TypeKind::Long);
  copy(1, 0);
  emit("lt r0, r1, r2");
  emit("jnz r0, " + mkfail);
  emitStringOob(mkfail, checked);
  emitStringFresh(count);
  const int dest = words_ + temp_;
  hold();
  storeSlot(dest, TypeKind::Long);
  const std::string skip = fresh("e");
  loadSlot(count, TypeKind::Long);
  emit("place r1, 0");
  emit("eq r2, r0, r1");
  emit("jnz r2, " + skip);
  loadSlot(start, TypeKind::Long);
  emit("place r1, 32");
  emit("mul r0, r0, r1");
  emit("place r1, 64");
  emit("add r0, r0, r1");
  copy(1, 0);
  loadSlot(base, TypeKind::Long);
  emit("add r0, r0, r1");
  const int from = words_ + temp_;
  hold();
  storeSlot(from, TypeKind::Long);
  loadSlot(dest, TypeKind::Long);
  emit("place r1, 64");
  emit("add r0, r0, r1");
  const int to = words_ + temp_;
  hold();
  storeSlot(to, TypeKind::Long);
  loadSlot(count, TypeKind::Long);
  emit("place r1, 4");
  emit("mul r0, r0, r1");
  copy(2, 0);
  loadSlot(from, TypeKind::Long);
  copy(1, 0);
  loadSlot(to, TypeKind::Long);
  emit("move r3, r0, r1, r2");
  release();
  release();
  emit(skip + ":");
  loadSlot(dest, TypeKind::Long);
  release();
  release();
  release();
  release();
  release();
  release();
  frameHeld_ = false;
}

/* for (char 名字 in 字符串)。进入时记下长度，从 0 走到 length-1。
   break / continue 与 array 的 for-in 共用同一对标号。 */

void Generator::emitStringForIn(const Stmt& stmt, TypeKind ret) {
  dtorFrames_.push_back(DtorFrame{{}, true, false});
  gen(stmt.expr);
  const int object = words_ + temp_;
  hold();
  storeSlot(object, TypeKind::Long);
  loadSlot(object, TypeKind::Long);
  emitStringNullHalt();
  loadSlot(object, TypeKind::Long);
  emit("ldi.64 r0, r0");
  const int length = words_ + temp_;
  hold();
  storeSlot(length, TypeKind::Long);
  const int index = words_ + temp_;
  hold();
  emit("place r0, 0");
  storeSlot(index, TypeKind::Long);
  const std::string head = fresh("w");
  const std::string step = fresh("w");
  const std::string end = fresh("d");
  loops_.push_back({end, step});
  breakTargets_.push_back(end);
  emit(head + ":");
  loadSlot(index, TypeKind::Long);
  copy(1, 0);
  loadSlot(length, TypeKind::Long);
  copy(2, 0);
  emit("lt r0, r1, r2");
  emit("jz r0, " + end);
  loadSlot(index, TypeKind::Long);
  emit("place r1, 32");
  emit("mul r0, r0, r1");
  emit("place r1, 64");
  emit("add r0, r0, r1");
  copy(1, 0);
  loadSlot(object, TypeKind::Long);
  emit("add r5, r0, r1");
  emit("ldi.32 r0, r5");
  storeSlot(stmt.slot, TypeKind::Char);
  dtorFrames_.push_back(DtorFrame{});
  for (const Stmt& inner : stmt.body) emitStmt(inner, ret);
  emitFrameEndDtors(dtorFrames_.back());
  dtorFrames_.pop_back();
  emit(step + ":");
  loadSlot(index, TypeKind::Long);
  emit("place r1, 1");
  emit("add r0, r0, r1");
  storeSlot(index, TypeKind::Long);
  emit("place r1, 1");
  emit("jnz r1, " + head);
  emit(end + ":");
  emitFrameEndDtors(dtorFrames_.back());
  dtorFrames_.pop_back();
  breakTargets_.pop_back();
  loops_.pop_back();
  release();
  release();
  release();
}

}  // namespace obr
