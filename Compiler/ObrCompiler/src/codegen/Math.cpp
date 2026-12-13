#include "Generator.hpp"

#include <vector>

namespace obr {

void Generator::emitLibrary(const Expr& expr, const Function& target) {
  /* os/smp/font，以及 ui 里整段只有 __zap__ 的函数：调用处先按寄存器约定放参数，再原样贴上。
     普通 call 的序言会改掉 r0、r4、r5，非 void 的收尾还会把 r0 写成 0。 */
  if (target.body.size() == 1 && target.body[0].kind == Stmt::Kind::Zap) {
    const int count = static_cast<int>(expr.kids.size());
    const int base = target.opcodeArg0;
    if (base < 0 || count > 6 || base + count > 7) fail("库函数参数放不下 " + target.name);
    std::vector<int> slots(static_cast<std::size_t>(count), -1);
    for (int index = 0; index < count; index += 1) {
      gen(expr.kids[static_cast<std::size_t>(index)]);
      const int slot = words_ + temp_;
      hold();
      storeSlot(slot, TypeKind::Long);
      slots[static_cast<std::size_t>(index)] = slot;
    }
    std::vector<int> early;
    std::vector<int> late;
    std::vector<int> zero;
    int sixth = -1;
    for (int index = 0; index < count; index += 1) {
      const int reg = base + index;
      /* loadSlot 的结果停在 r0。目标也是 r0 时要等 r1 到 r3、r6 放完，否则下一个参数会把偏移盖成值。 */
      if (reg == 0) zero.push_back(index);
      else if (reg == 4 || reg == 5) late.push_back(index);
      else if (reg == 6) sixth = index;
      else early.push_back(index);
    }
    const auto place = [&](int index, int reg) {
      loadSlot(slots[static_cast<std::size_t>(index)], TypeKind::Long);
      copy(reg, 0);
    };
    for (const int index : early) place(index, base + index);
    /* 第六个参数在 r6。r4、r5 要最后放，暂存不能盖住 r6，所以改停在 r7。 */
    if (sixth >= 0) place(sixth, 6);
    /* r0 放在其余参数之后、r4/r5 之前。再晚一步，装 r4 的 loadSlot 会把 r0 盖掉。 */
    for (const int index : zero) place(index, base + index);
    const int park = sixth >= 0 ? 7 : 6;
    if (late.size() == 1) {
      place(late[0], base + late[0]);
    } else if (late.size() == 2) {
      place(late[0], park);
      place(late[1], base + late[1]);
      copy(base + late[0], park);
    } else if (!late.empty()) {
      fail("库函数参数放不下 " + target.name);
    }
    for (int index = 0; index < count; index += 1) release();
    const Stmt& zap = target.body[0];
    emitZap(zap.name, zap.line);
    frameHeld_ = false;
    return;
  }
  if (target.name.rfind("obr::atomic::", 0) == 0 || target.name == "memory::fence") {
    /* M-E：obr::atomic / memory::fence 的编译期面（运行时动作见 LowerAtomic.cpp）。 */
    emitAtomic(expr, target);
    return;
  }
  /* 没有 __zap__ 函数体时仍走原来的字体发射。完整链接会带上 obr.draw.font.obr，走上面的贴 ZAP。
     obr.draw.ui 的普通函数体直接编译，不再经过 emitUi。 */
  if (target.name.rfind("obr::font::", 0) == 0) {
    emitFont(expr, target);
    return;
  }
  if (target.name == "obr::text::from") {
    emitFrom(expr);
    return;
  }
  fail("没有这种库函数 " + target.name);
}

}  // namespace obr
