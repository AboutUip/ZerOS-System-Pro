#include "Generator.hpp"
#include "../type/Type.hpp"

#include <cstdint>
#include <cstring>
#include <string>

namespace obr {

namespace {

/* 影子析构记录链与 defer 清扫桩的运行时单元（索引同 kUi 单元块，见 Layout.hpp）。 */
std::string dtorCell(int index) { return std::to_string(kUi + index * 64); }

}  // namespace

/* ===== M-H：defer 的登记点 =====
   `defer 表达式;` 执行到时：armed 标志置 1（出口测试并清零——continue / switch 分支
   没走到这一句时不能补跑），并压一条影子记录 {外层帧基址, 清扫桩标签, 前一条}。
   记录和 @Destruct 所有权对象共用同一条链（kDtorRootCell），放弃清扫（reap）时
   例程沿链 LIFO 调用桩函数；正常出口的 inline 执行走 emitDeferCall。 */

void Generator::emitDeferRegister(const Stmt& stmt) {
  emit("place r0, 1");
  storeSlot(stmt.slot, TypeKind::Long);
  /* 桩函数：放弃清扫时用外层帧基址重放 deferred 表达式（见 emitDeferThunk）。 */
  DeferThunk thunk;
  thunk.label = fresh("df");
  thunk.expr = &stmt.expr;
  thunk.host = currentFn_;
  thunk.words = words_;
  thunk.userWords = userWords_;
  thunk.retSlot = retSlot_;
  thunk.site = site_;
  deferThunks_.push_back(thunk);
  /* 压记录：r0 = 外层帧基址（清扫桩的入参），r1 = 记录地址。 */
  frameBase();
  emit("or r0, r4, r4");
  address(stmt.recordSlot);
  emit("or r1, r5, r5");
  emit("sti.64 r0, r1");
  emit("place r0, " + thunk.label);
  emit("place r5, 64");
  emit("add r5, r1, r5");
  emit("sti.64 r0, r5");
  emit("load.64 r0, " + dtorCell(kDtorRootCell));
  emit("place r5, 128");
  emit("add r5, r1, r5");
  emit("sti.64 r0, r5");
  emit("store.64 r1, " + dtorCell(kDtorRootCell));
  frameHeld_ = false;
  DtorEntry entry;
  entry.slot = stmt.slot;
  entry.recordSlot = stmt.recordSlot;
  entry.deferExpr = &stmt.expr;
  entry.deferFlagSlot = stmt.slot;
  entry.deferThunk = thunk.label;
  dtorFrames_.back().entries.push_back(entry);
}

/* ===== M-H：defer 的出口执行（作用域退出 / return / 失败传播 / break·continue） =====
   armed 为 0 说明这一轮没执行到 defer（或已经跑过），跳过；否则清零、弹记录、执行表达式。
   defer 与对象析构按注册顺序逆序发射——同一条栈、同一 LIFO 序，不另设优先级。 */

void Generator::emitDeferCall(const DtorEntry& entry) {
  const std::string skip = fresh("e");
  loadSlot(entry.deferFlagSlot, TypeKind::Long);
  emit("place r1, 0");
  emit("eq r0, r0, r1");
  emit("jnz r0, " + skip);
  emit("place r0, 0");
  storeSlot(entry.deferFlagSlot, TypeKind::Long);
  if (entry.recordSlot >= 0) emitRecordUnlink(entry.recordSlot);
  gen(*entry.deferExpr);
  emit(skip + ":");
  frameHeld_ = false;
}

/* 函数入口清零本函数全部 defer 的 armed 标志：帧槽可能留着上一次调用的残值，
   而 continue / switch 分支可能跳过 defer 语句本身。 */

void Generator::armDeferFlags(const std::vector<Stmt>& body) {
  for (const Stmt& stmt : body) {
    if (stmt.kind == Stmt::Kind::Defer) {
      emit("place r0, 0");
      storeSlot(stmt.slot, TypeKind::Long);
    }
    armDeferFlags(stmt.body);
    armDeferFlags(stmt.other);
  }
}

/* ===== M-H：放弃清扫桩 =====
   记录里的标签是桩函数，第一字是外层帧基址。桩不建自己的帧：把 kFrame/kSp 切到
   外层帧（表达式的变量槽按登记时的布局落回去），保存链接寄存器（表达式里的调用会
   覆盖 r7），执行完按保存的 r7 返回清扫例程。桩在例程尾部发射，先于依赖例程的
   字符串/集合例行，所以表达式里新点到的运行时也能补出来。 */

void Generator::emitDeferThunks() {
  /* 表达式里若内联展开又带出新的桩（理论上 defer 函数禁内联），按同一队列继续发。 */
  for (std::size_t index = 0; index < deferThunks_.size(); index += 1) {
    emitDeferThunk(deferThunks_[index]);
  }
}

void Generator::emitDeferThunk(const DeferThunk& thunk) {
  const SiteGuard guard(*this, thunk.site);
  emit(thunk.label + ":");
  emit("store.64 r7, " + dtorCell(kDeferLinkCell));
  emit("store.64 r1, " + std::to_string(kFrame));
  emit("place r5, " + std::to_string((thunk.words + kTemps) * 64));
  emit("add r5, r1, r5");
  emit("store.64 r5, " + std::to_string(kSp));
  frameHeld_ = false;
  const int savedWords = words_;
  const int savedUser = userWords_;
  const int savedBias = bias_;
  const int savedTemp = temp_;
  const int savedRet = retSlot_;
  const bool savedFails = currentFails_;
  const bool savedAddressed = currentAddressed_;
  const std::string savedCtorBase = ctorDtorBase_;
  const int savedCtorThis = ctorThisSlot_;
  const Function* savedFn = currentFn_;
  const std::string savedFallthrough = fallthrough_;
  words_ = thunk.words;
  userWords_ = thunk.userWords;
  bias_ = 0;
  temp_ = 0;
  retSlot_ = thunk.retSlot;
  currentFails_ = false;
  currentAddressed_ = false;
  ctorDtorBase_.clear();
  ctorThisSlot_ = -1;
  currentFn_ = thunk.host;
  fallthrough_.clear();
  failTargets_.clear();
  knownAddr_.clear();
  gen(*thunk.expr);
  words_ = savedWords;
  userWords_ = savedUser;
  bias_ = savedBias;
  temp_ = savedTemp;
  retSlot_ = savedRet;
  currentFails_ = savedFails;
  currentAddressed_ = savedAddressed;
  ctorDtorBase_ = savedCtorBase;
  ctorThisSlot_ = savedCtorThis;
  currentFn_ = savedFn;
  fallthrough_ = savedFallthrough;
  emit("load.64 r7, " + dtorCell(kDeferLinkCell));
  emit("ret");
}

/* ===== M-H：assert / panic =====
   assert 条件为假 → panic；panic = 消息 + file:line 写 fd 2 后 halt，rax = -1。
   消息是 Sema 拼好的单元静态串（长度字 + 32 位标量区），不依赖 .debug 运行时读表。 */

void Generator::emitAssert(const Stmt& stmt) {
  gen(stmt.expr);
  truth(stmt.expr.type);
  const std::string ok = fresh("e");
  emit("jnz r0, " + ok);
  emitPanicSite(stmt.slot);
  emit(ok + ":");
  frameHeld_ = false;
}

void Generator::emitPanicSite(int messageIndex) {
  if (messageIndex < 0 || messageIndex >= static_cast<int>(stringAddresses_.size())) {
    fail("panic 消息串索引越界");
  }
  needPanic_ = true;
  emit("place r1, " + std::to_string(stringAddresses_[static_cast<std::size_t>(messageIndex)]));
  emit("call __panic");
  /* __panic 恒 halt；这一条只是不让落穿后的代码把停机变成继续执行。 */
  emit("halt");
}

/* __panic：不可恢复停机的唯一收尾（assert 失败与 panic 语句都到这里）。
   **guest 口径**（`-pie` 映像——build-guest 给每个用户程序（含 /bin）的标记）：服务 65
   取窗口起点，消息字节搬进 +131072 的字节区，填 +128 描述符 2 / +192 偏移 0 / +256 个数，
   服务 8 写一次；再填 +128 = 255，服务 28 交出退出码（= -1 的八位组口径；核上的普通 halt
   会被调度固定成 exit 0，表达不了非 0 退出）。**裸映像**（没有内核、纯 CPU 仿真；内核自身
   也归这一类，它自己就是服务分发，不能发 svc）：直接 halt，rax = -1。
   没有窗口（home = 0）时退回裸映像口径；服务 28 若未被收走也落回同一条 halt。 */

void Generator::emitPanicRoutine() {
  emit("__panic:");
  if (panicHost_) {
    emit("or r4, r1, r1");
    emit("place r1, 65");
    emit("svc r0, r1");
    emit("or r3, r0, r0");
    emit("place r5, 0");
    emit("eq r5, r3, r5");
    emit("jnz r5, __panic_halt");
    emit("ldi.64 r2, r4");
    emit("place r5, 128");
    emit("add r5, r3, r5");
    emit("place r0, 2");
    emit("sti.64 r0, r5");
    emit("place r5, 192");
    emit("add r5, r3, r5");
    emit("place r0, 0");
    emit("sti.64 r0, r5");
    emit("place r5, 256");
    emit("add r5, r3, r5");
    emit("sti.64 r2, r5");
    emit("place r6, 0");
    emit("__panic_copy:");
    emit("eq r5, r6, r2");
    emit("jnz r5, __panic_send");
    emit("place r5, 5");
    emit("shl r5, r6, r5");
    emit("add r5, r5, r4");
    emit("place r0, 64");
    emit("add r5, r5, r0");
    emit("ldi.32 r5, r5");
    emit("place r0, 255");
    emit("and r5, r5, r0");
    emit("place r0, 3");
    emit("shl r7, r6, r0");
    emit("add r7, r7, r3");
    emit("place r0, 131072");
    emit("add r7, r7, r0");
    emit("sti.octet r5, r7");
    emit("place r0, 1");
    emit("add r6, r6, r0");
    emit("place r0, 1");
    emit("jnz r0, __panic_copy");
    emit("__panic_send:");
    emit("place r1, 8");
    emit("svc r0, r1");
    /* 服务 28：窗口 +128 = 255（exitBits 把 -1 收成 255，八位组口径一致）。 */
    emit("place r5, 128");
    emit("add r5, r3, r5");
    emit("place r0, 255");
    emit("sti.64 r0, r5");
    emit("place r1, 28");
    emit("svc r0, r1");
  }
  emit("__panic_halt:");
  /* rax = -1：不用负立即数（PIE 的数据重定位面只认无符号）——0 - 1。 */
  emit("place r1, 0");
  emit("place r0, 1");
  emit("sub r0, r1, r0");
  emit("halt");
}

}  // namespace obr
