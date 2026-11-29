#include "Generator.hpp"
#include "../type/Type.hpp"

#include <string>
#include <vector>

namespace obr {

/* M-F：函数指针的代码生成（LowerFn.cpp）。
   值 = 裸 64 位代码地址：ZAP/链接映像里是函数标签的指令编号，原生映像里是位地址。
   失败性加宽的运行时契约：取过地址的不可失败函数在每条返回前把 r1 归零，所以
   “可失败 fn 指向不可失败函数”在任何拷贝路径上都成立（值里没有失败性位）。
   间接调用复用 itable.call 的间接调用尾部（原生 `call rN`、链接 `place r7` + `jmp rN`），
   空判定在调用点发射：空 → 合成失败值 code 4，走既有 try/@Fails/未接住 halt 链。 */

void Generator::genFnAddress(const Expr& expr) {
  const int index = static_cast<int>(expr.integer);
  if (index < 0 || index >= static_cast<int>(functions_->size())) fail("函数地址越界");
  const Function& target = (*functions_)[static_cast<std::size_t>(index)];
  /* 裸代码地址 = 函数标签本身。不可失败函数在返回前把 r1 归零（addressed 的契约），
     所以可失败 fn 指向它时失败通道仍是 0；没有适配层、没有额外调用。 */
  emit("fnaddr r0, " + target.label);
}

void Generator::emitCallTarget(int slot) {
  /* 参数种完后 r4/r5（第 4、5 个参数）都已占住，目标地址只能借 r7 当暂存：
     r7 是链接寄存器，调用前的值本就要被 place r7 覆盖，借它安全。 */
  const int at = locate(slot);
  if (at < 0) {
    emit("place r7, " + std::to_string(kStatic + (-at - 1) * 128 + 64));
  } else {
    emit("load.64 r7, " + std::to_string(kFrame));
    emit("place r0, " + std::to_string(at * 64));
    emit("add r7, r7, r0");
  }
  emit("ldi.64 r0, r7");
  frameHeld_ = false;
}

void Generator::genCallFn(const Expr& expr) {
  if (expr.kids.empty()) fail("间接调用缺少被调值");
  std::vector<std::string> params;
  std::string ret;
  if (!fnTypeParts(expr.kids[0].typeName, params, ret)) fail("函数指针签名不完整 " + expr.kids[0].typeName);
  if (params.size() + 1 != expr.kids.size()) fail("函数指针调用的实参个数不对");
  gen(expr.kids[0]);
  const int targetSlot = words_ + temp_;
  hold();
  storeSlot(targetSlot, TypeKind::Long);
  const std::string callPath = fresh("e");
  const std::string afterCall = fresh("e");
  const std::string afterAll = fresh("e");
  /* 调用点判空：空 = 失败值（code 4），不另设停机、不沿用 itable 的 -1 halt 表项。 */
  loadSlot(targetSlot, TypeKind::Long);
  emit("place r1, 0");
  emit("eq r0, r0, r1");
  emit("jz r0, " + callPath);
  emit("place r0, 4");
  emitFailAlloc();
  emit("or r1, r0, r0");
  emit("place r0, 0");
  emit("place r6, 1");
  emit("jnz r6, " + afterAll);
  emit(callPath + ":");
  std::vector<int> slots;
  std::vector<TypeKind> kinds;
  int held = 0;
  for (std::size_t index = 0; index < params.size(); index += 1) {
    const Expr& argument = expr.kids[index + 1];
    std::string desc;
    const ParamMode mode = fnParamMode(params[index], desc);
    /* out/ref 形参在 fn 签名里也是修饰词，实参传地址字。 */
    if (mode != ParamMode::None) {
      emitArgAddress(argument);
      const int saved = words_ + temp_;
      hold();
      storeSlot(saved, TypeKind::Long);
      slots.push_back(saved);
      kinds.push_back(TypeKind::Long);
      held += 1;
      continue;
    }
    const TypeKind want = desc == "double" ? TypeKind::Double : (desc == "float" ? TypeKind::Float : TypeKind::Long);
    gen(argument);
    if ((want == TypeKind::Float || want == TypeKind::Double)
      && argument.type != TypeKind::Float && argument.type != TypeKind::Double) {
      emit("itof r0, r0");
    }
    const int saved = words_ + temp_;
    hold();
    storeSlot(saved, want);
    slots.push_back(saved);
    kinds.push_back(want);
    held += 1;
  }
  const int extra = emitIntegerArgs(slots, kinds);
  emitCallTarget(targetSlot);
  emit("fncall r0, " + afterCall);
  emit(afterCall + ":");
  emitIntegerArgsDone(extra);
  temp_ -= held;
  release();
  emit(afterAll + ":");
  frameHeld_ = false;
  /* 空调用与 @Fails 目标都走同一条检查（取过地址的不可失败函数保证 r1 = 0）。 */
  emitFailCheck();
}

}  // namespace obr
