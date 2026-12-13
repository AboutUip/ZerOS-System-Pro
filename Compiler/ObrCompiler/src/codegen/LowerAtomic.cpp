#include "Generator.hpp"

#include "../Diagnostic.hpp"

#include <string>

namespace obr {

/* M-E：cas / fetchAdd / memory::fence 的发射面（编译期签名与校验见 Checker::checkAtomicCall）。
   load / store 的正文在 lib/obr/sys/atomic.obr（`return *p`、`*p = value`），客程序能写出同一份。
   调用处在这里展开成同一条 vld.64 / vst.64，不求值内存序，序不进指令。
   一份函数体发不出两种目标，所以下面三份仍按有没有 -pie 在编译期选择：
   - atomic.cas / atomic.fetchAdd 走监督核信箱：先经服务 65 取调用者窗口起点（flat 任务
     的 callerHome 与 query 的 bound 起点可能不同，必须用内核承认的那一个），把地址/期望/
     新值写 +128/+192/+256，再发服务 84/85；内核单线程分发天然串行，旧值回写 +320，
     回复 0 成功、13 地址非法（负数或非 64 位对齐；不访问内存，+320 写 0）；
   - memory::fence()：guest 映像（-pie）发轻量 svc 86（ping，回复 0；svc 边界由宿主执行
     publishDirty + forget-reads，即 release+acquire 全屏障）。裸映像/内核自身（无 -pie）
     没有监督核可发 svc，走宿主已有的逃逸边界 flush 路径：`dwell 0` 不等待、只把本拍
     交出去，宿主在逃逸边界发布脏字节并丢掉共享缓存——不加 CPU 指令、不改 ZCP1。
     syscall.obr 编进裸映像，这条必须留在 dwell 0，不能改成 svc。 */
void Generator::emitAtomic(const Expr& expr, const Function& target) {
  const std::string& name = target.name;
  /* 与 obr.sys.atomic.obr 的函数体相同：volatile 解引用。不求值内存序，序不进指令。 */
  if (name == "obr::atomic::load") {
    gen(expr.kids[0]);
    copy(5, 0);
    emitLoad(TypeKind::Long, true);
    return;
  }
  if (name == "obr::atomic::store") {
    gen(expr.kids[1]);
    const int saved = words_ + temp_;
    hold();
    storeSlot(saved, TypeKind::Long);
    gen(expr.kids[0]);
    copy(1, 0);
    loadSlot(saved, TypeKind::Long);
    release();
    copy(5, 1);
    emitStore(TypeKind::Long, true);
    return;
  }
  if (name == "memory::fence") {
    if (panicHost_) {
      emit("place r1, 86");
      emit("svc r0, r1");
      return;
    }
    /* 裸映像/内核：已有逃逸边界就是 flush 点（NativeCore 在每个逃逸前发布脏字节，
       CoreDispatch 在遇到非本地步骤时结束突发并发布键盘环）。0 毫秒不等待。 */
    emit("place r0, 0");
    emit("dwell r0");
    return;
  }
  if (name != "obr::atomic::cas" && name != "obr::atomic::fetchAdd") {
    fail("没有这种原子函数 " + name);
  }
  /* 裸映像/内核自身没有监督核信箱：cas/fetchAdd 仍是不可恢复停机（同 imported 的
     「调用先跳 halt」约定）。内核单线程不需要它们；guest 才走下面的信箱。 */
  if (!panicHost_) {
    for (const Expr& argument : expr.kids) {
      if (argument.kind == Expr::Kind::LitInt) continue;
      gen(argument);
    }
    emit("halt");
    return;
  }
  /* cas: kids = p, 期望, 新值, 序；fetchAdd: kids = p, 增量, 序。序是编译期标注，不求值。 */
  const int count = name == "obr::atomic::cas" ? 3 : 2;
  int saved[3] = {-1, -1, -1};
  for (int index = 0; index < count; index += 1) {
    gen(expr.kids[static_cast<std::size_t>(index)]);
    const int slot = words_ + temp_;
    hold();
    storeSlot(slot, TypeKind::Long);
    saved[index] = slot;
  }
  /* home = 服务 65（myHome）：flat 任务的窗口是 task.mm.origin，不是 query 的 bound 起点；
     内核分发用的 callerHome 与 65 同源，参数才会落在内核要读的槽上。 */
  emit("place r1, 65");
  emit("svc r0, r1");
  /* r6 暂存 home（r7 是返回链接，不能碰；r5 给 emitStore 的地址）。 */
  copy(6, 0);
  const int offsets[3] = {128, 192, 256};
  for (int index = 0; index < count; index += 1) {
    loadSlot(saved[index], TypeKind::Long);
    emit("place r1, " + std::to_string(offsets[index]));
    emit("add r5, r6, r1");
    emitStore(TypeKind::Long, true);
  }
  emit("place r1, " + std::string(name == "obr::atomic::cas" ? "84" : "85"));
  emit("svc r0, r1");
  /* 旧值在 +320：回复 0 成功、13 地址非法；两种都读同一槽，失败时内核写 0。
     svc 在 Peephole 是未知助记符（全清事实），这条读不会和 svc 前的读合并。 */
  copy(5, 6);
  emit("place r1, 320");
  emit("add r5, r5, r1");
  emitLoad(TypeKind::Long, false);
  for (int index = 0; index < count; index += 1) release();
}

}  // namespace obr
