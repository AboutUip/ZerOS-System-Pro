#include "Intrinsic.hpp"

#include "../Diagnostic.hpp"

#include <initializer_list>
#include <string>

namespace obr {

const OpcodeSpec* opcodeSpec(const std::string& name) {
  static const OpcodeSpec table[] = {
      {"gpu::box", "gpu.box", TypeKind::Long, 6, 0, true, false},
      {"gpu::text", "gpu.text", TypeKind::Long, 5, 0, true, false},
      {"gpu::align", "gpu.align", TypeKind::Void, 3, 0, false, false},
      {"gpu::paint", "gpu.paint", TypeKind::Void, 3, 0, false, false},
      {"gpu::glyph", "gpu.glyph", TypeKind::Void, 2, 0, false, false},
      {"gpu::character", "gpu.character", TypeKind::Void, 5, 0, false, false},
      {"gpu::drop", "gpu.drop", TypeKind::Void, 1, 0, false, false},
      {"gpu::compose", "gpu.compose", TypeKind::Void, 0, 0, false, false},
      {"gpu::present", "gpu.present", TypeKind::Void, 0, 0, false, false},
      {"gpu::accel", "gpu.accel", TypeKind::Long, 5, 0, true, false},
      {"port::state", "port.state", TypeKind::Long, 1, 1, false, false},
      {"port::char", "port.char", TypeKind::Long, 2, 1, false, false},
      {"query", "query", TypeKind::Long, 3, 1, false, false},
      {"inbox", "inbox", TypeKind::Long, 1, 0, false, false},
      {"xchg", "xchg", TypeKind::Long, 3, 1, false, true},
      {"bulk", "fill", TypeKind::Long, 3, 1, false, false},
      {"carry", "carry", TypeKind::Long, 5, 1, false, false},
      {"offer", "offer", TypeKind::Long, 5, 1, false, false},
      {"halt", "halt", TypeKind::Void, 0, 0, false, false},
      {"memory::loadOctet", "ldi.octet", TypeKind::Long, 1, 1, false, false},
      {"memory::load16", "ldi.16", TypeKind::Long, 1, 1, false, false},
      {"memory::load32", "ldi.32", TypeKind::Long, 1, 1, false, false},
      {"memory::load64", "ldi.64", TypeKind::Long, 1, 1, false, false},
      {"memory::loadFloat32", "ldi.f32", TypeKind::Long, 1, 1, false, false},
      {"memory::loadFloat64", "ldi.f64", TypeKind::Double, 1, 1, false, false},
      {"memory::storeOctet", "sti.octet", TypeKind::Void, 2, 0, false, false},
      {"memory::store16", "sti.16", TypeKind::Void, 2, 0, false, false},
      {"memory::store32", "sti.32", TypeKind::Void, 2, 0, false, false},
      {"memory::store64", "sti.64", TypeKind::Void, 2, 0, false, false},
      {"memory::storeFloat32", "sti.f32", TypeKind::Void, 2, 0, false, false},
      {"memory::storeFloat64", "sti.f64", TypeKind::Void, 2, 0, false, false},
      {"memory::hertz", "mem.hertz", TypeKind::Void, 1, 0, false, false},
      {"memory::metric", "mem.metric", TypeKind::Long, 1, 1, false, false},
      {"obr::os::schedule", "schedule", TypeKind::Void, 1, 0, false, false},
      {"obr::os::slice", "slice", TypeKind::Void, 1, 0, false, false},
      {"obr::os::pass", "pass", TypeKind::Void, 2, 0, false, false},
      {"obr::os::setTag", "tag", TypeKind::Void, 2, 0, false, false},
      {"obr::os::passTask", "pass.task", TypeKind::Void, 3, 0, false, false},
      {"obr::os::take", "take", TypeKind::Long, 1, 0, false, false},
      {"obr::os::svc", "svc", TypeKind::Long, 1, 1, false, false},
      {"obr::os::bound", "bound", TypeKind::Void, 3, 0, false, false},
      {"obr::os::gate", "gate", TypeKind::Void, 0, 0, false, false},
      {"obr::os::release", "release", TypeKind::Void, 1, 0, false, false},
      {"obr::os::yield", "yield", TypeKind::Void, 0, 0, false, false},
      {"obr::os::trapReturn", "trap.return", TypeKind::Void, 1, 0, false, false},
      {"obr::os::trapArm", "trap.arm", TypeKind::Long, 1, 1, false, false},
      {"obr::os::trapDisarm", "trap.disarm", TypeKind::Void, 0, 0, false, false},
      {"obr::os::apBoot", "ap.boot", TypeKind::Long, 1, 1, false, false},
      {"obr::os::apBootCore", "ap.boot.core", TypeKind::Long, 2, 1, false, false},
      {"obr::os::apBootDirect", "ap.boot.direct", TypeKind::Long, 1, 1, false, false},
      {"obr::os::tvbrRead", "tvbr.get", TypeKind::Long, 0, 1, false, false},
      {"obr::os::tvbrWrite", "tvbr.set", TypeKind::Long, 1, 1, false, false},
      {"obr::os::irqMask", "irq.mask", TypeKind::Long, 1, 1, false, false},
      {"obr::os::irqUnmask", "irq.unmask", TypeKind::Long, 1, 1, false, false},
      {"obr::os::irqEoi", "irq.eoi", TypeKind::Long, 1, 1, false, false},
      {"obr::os::irqNesting", "irq.nesting", TypeKind::Long, 0, 1, false, false},
      {"obr::os::irqWaitGeneration", "irq.wait.gen", TypeKind::Long, 2, 1, false, false},
      {"obr::os::irqWaitActive", "irq.wait.active", TypeKind::Long, 2, 1, false, false},
      {"obr::os::irqWaitArm", "irq.wait.arm", TypeKind::Long, 5, 1, false, false},
      {"obr::os::irqWaitCancel", "irq.wait.cancel", TypeKind::Long, 1, 1, false, false},
      {"obr::os::irqWaitComplete", "irq.wait.complete", TypeKind::Long, 2, 1, false, false},
      {"obr::os::irqWaitTake", "irq.wait.take", TypeKind::Long, 2, 1, false, false},
      {"obr::os::zapTrapLoad", "zap.trap.load", TypeKind::Long, 4, 1, false, false},
      {"obr::os::zapTrapArm", "zap.trap.arm", TypeKind::Long, 2, 1, false, false},
      {"obr::os::zapTrapDisarm", "zap.trap.disarm", TypeKind::Long, 1, 1, false, false},
      {"obr::os::ipiSend", "ipi.send", TypeKind::Long, 3, 1, false, false},
      {"obr::os::onlineMask", "online.mask", TypeKind::Long, 0, 1, false, false},
      {"obr::os::zapTrapStats", "zap.trap.stats", TypeKind::Long, 1, 1, false, false},
      {"obr::os::dwell", "dwell", TypeKind::Void, 1, 0, false, false},
      {"obr::os::mmap", "mmap", TypeKind::Long, 3, 1, false, false},
      {"obr::os::munmap", "munmap", TypeKind::Void, 2, 0, false, false},
      {"obr::os::core", "core", TypeKind::Long, 0, 1, false, false},
      {"obr::os::install", "install", TypeKind::Void, 3, 0, false, false},
      {"obr::os::admit", "admit", TypeKind::Void, 3, 0, false, false},
      {"obr::os::hertz", "hertz", TypeKind::Void, 2, 0, false, false},
      {"obr::os::capture", "capture", TypeKind::Void, 2, 0, false, false},
      {"obr::os::restore", "restore", TypeKind::Void, 2, 0, false, false},
      {"obr::os::attach", "attach", TypeKind::Long, 3, 1, false, false},
      {"obr::smp::ldAcquire", "smp.load", TypeKind::Long, 1, 1, false, false},
      {"obr::smp::stRelease", "smp.store", TypeKind::Void, 2, 0, false, false},
      {"obr::smp::cas", "smp.cas", TypeKind::Long, 3, 1, false, false},
      {"obr::smp::fetchAdd", "smp.add", TypeKind::Long, 2, 1, false, false},
  };
  for (const OpcodeSpec& spec : table) {
    if (name == spec.name) return &spec;
  }
  return nullptr;
}

bool sameShape(const Function& function, std::initializer_list<TypeKind> kinds, TypeKind ret) {
  if (function.ret != ret || function.params.size() != kinds.size()) return false;
  std::size_t index = 0;
  for (const TypeKind kind : kinds) {
    if (function.params[index].type != kind) return false;
    index += 1;
  }
  return true;
}

/* M-E：obr::atomic 的签名面——地址参数必须是 `volatile long*`，其余参数是 long
   （内存序是编译期标注参数，Checker::checkAtomicCall 校验它必须是 MemoryOrder 常量）。
   cas/fetchAdd 返回旧值；信箱服务与 fence svc 的发射见 LowerAtomic.cpp。 */
bool volatileLongPtr(const Param& param) {
  return param.type == TypeKind::Ptr && param.pointee == TypeKind::Long && param.volatilePointee
    && param.mode == ParamMode::None;
}

bool atomicShape(const Function& function, std::size_t extra, TypeKind ret) {
  if (function.ret != ret || function.params.size() != extra + 1) return false;
  if (!volatileLongPtr(function.params[0])) return false;
  for (std::size_t index = 1; index < function.params.size(); index += 1) {
    if (function.params[index].type != TypeKind::Long || function.params[index].mode != ParamMode::None) return false;
  }
  return true;
}

bool libraryFunction(const Function& function) {
  if (function.name == "obr::ui::pad") return sameShape(function, {TypeKind::Long, TypeKind::Long}, TypeKind::Long);
  if (function.name == "obr::ui::span" || function.name == "obr::ui::alignStart" || function.name == "obr::ui::alignCenter" || function.name == "obr::ui::alignEnd" || function.name == "obr::ui::rgb") {
    return sameShape(function, {TypeKind::Long, TypeKind::Long, TypeKind::Long}, TypeKind::Long);
  }
  if (function.name == "obr::ui::lerp") return sameShape(function, {TypeKind::Long, TypeKind::Long, TypeKind::Long, TypeKind::Long}, TypeKind::Long);
  if (function.name == "obr::ui::advance") return sameShape(function, {TypeKind::Long}, TypeKind::Long);
  if (function.name == "obr::ui::textWidth") {
    return sameShape(function, {TypeKind::Long, TypeKind::String}, TypeKind::Long) || sameShape(function, {TypeKind::Long, TypeKind::Long, TypeKind::String}, TypeKind::Long);
  }
  if (function.name == "obr::ui::align" || function.name == "obr::ui::ease") {
    return sameShape(function, {TypeKind::Long, TypeKind::Long, TypeKind::Long, TypeKind::Long}, TypeKind::Long);
  }
  if (function.name == "obr::ui::meter") return sameShape(function, {TypeKind::Long, TypeKind::Long, TypeKind::Long}, TypeKind::Long);
  if (function.name == "obr::ui::title") return sameShape(function, {TypeKind::Long}, TypeKind::Long);
  if (function.name == "obr::ui::below") return sameShape(function, {TypeKind::Long, TypeKind::Long}, TypeKind::Long);
  if (function.name == "obr::ui::hit") {
    return sameShape(function, {TypeKind::Long, TypeKind::Long, TypeKind::Long, TypeKind::Long, TypeKind::Long, TypeKind::Long}, TypeKind::Long);
  }
  if (function.name == "obr::ui::clear") return sameShape(function, {TypeKind::Long, TypeKind::Long}, TypeKind::Void);
  if (function.name == "obr::ui::rect" || function.name == "obr::ui::glyph") {
    return sameShape(function, {TypeKind::Long, TypeKind::Long, TypeKind::Long, TypeKind::Long, TypeKind::Long, TypeKind::Long}, TypeKind::Void);
  }
  if (function.name == "obr::ui::text") {
    return sameShape(function, {TypeKind::Long, TypeKind::Long, TypeKind::Long, TypeKind::String, TypeKind::Long, TypeKind::Long}, TypeKind::Void)
        || sameShape(function, {TypeKind::Long, TypeKind::Long, TypeKind::Long, TypeKind::Long, TypeKind::String, TypeKind::Long, TypeKind::Long}, TypeKind::Void);
  }
  if (function.name == "obr::ui::clip" || function.name == "obr::ui::shift") {
    return sameShape(function, {TypeKind::Long, TypeKind::Long, TypeKind::Long, TypeKind::Long}, TypeKind::Void);
  }
  if (function.name == "obr::ui::round") {
    return sameShape(function, {TypeKind::Long, TypeKind::Long, TypeKind::Long, TypeKind::Long, TypeKind::Long, TypeKind::Long, TypeKind::Long}, TypeKind::Void);
  }
  if (function.name == "obr::ui::ellipse") {
    return sameShape(function, {TypeKind::Long, TypeKind::Long, TypeKind::Long, TypeKind::Long, TypeKind::Long, TypeKind::Long}, TypeKind::Void);
  }
  if (function.name == "obr::ui::bar") {
    return sameShape(function, {TypeKind::Long, TypeKind::Long, TypeKind::Long, TypeKind::Long, TypeKind::Long, TypeKind::Long, TypeKind::Long, TypeKind::Long, TypeKind::Long, TypeKind::Long}, TypeKind::Void);
  }
  if (function.name == "obr::ui::translate") return sameShape(function, {TypeKind::Long, TypeKind::Long}, TypeKind::Void);
  if (function.name == "obr::ui::shadow") {
    return sameShape(function, {TypeKind::Long, TypeKind::Long, TypeKind::Long, TypeKind::Long, TypeKind::Long}, TypeKind::Void);
  }
  if (function.name == "obr::ui::save" || function.name == "obr::ui::restore" || function.name == "obr::ui::unclip" || function.name == "obr::ui::present" || function.name == "obr::ui::noshadow") {
    return sameShape(function, {}, TypeKind::Void);
  }
  if (function.name == "obr::ui::frame" || function.name == "obr::ui::key" || function.name == "obr::ui::enter" || function.name == "obr::ui::width" || function.name == "obr::ui::height") {
    return sameShape(function, {}, TypeKind::Long);
  }
  if (function.name == "obr::font::face") return sameShape(function, {TypeKind::Long, TypeKind::Long, TypeKind::Long}, TypeKind::Long);
  if (function.name == "obr::font::select") return sameShape(function, {TypeKind::Long, TypeKind::Long, TypeKind::Long}, TypeKind::Void);
  if (function.name == "obr::font::draw") return sameShape(function, {TypeKind::Long, TypeKind::Long}, TypeKind::Void);
  if (function.name == "obr::text::from") {
    return function.ret == TypeKind::String && function.params.size() == 2
      && function.params[0].type == TypeKind::Array && function.params[0].typeName == "long"
      && function.params[1].type == TypeKind::Long;
  }
  /* M-E：memory::fence 内建签名（fence 语义 = release+acquire 全屏障，一档）。
     guest 走 svc 86，裸映像走逃逸边界 flush，见 LowerAtomic.cpp。 */
  if (function.name == "memory::fence") return sameShape(function, {}, TypeKind::Void);
  /* M-E：obr::atomic 四函数签名面（load/store/cas/fetchAdd）。 */
  if (function.name == "obr::atomic::load") return atomicShape(function, 1, TypeKind::Long);
  if (function.name == "obr::atomic::store") return atomicShape(function, 2, TypeKind::Void);
  if (function.name == "obr::atomic::cas") return atomicShape(function, 3, TypeKind::Long);
  if (function.name == "obr::atomic::fetchAdd") return atomicShape(function, 2, TypeKind::Long);
  std::size_t count = 0;
  if (function.name == "obr::math::abs") count = 1;
  else if (function.name == "obr::math::min" || function.name == "obr::math::max") count = 2;
  else if (function.name == "obr::math::clamp") count = 3;
  else return false;
  if (function.params.size() != count) return false;
  if (function.ret != TypeKind::Int && function.ret != TypeKind::Long) return false;
  for (const Param& param : function.params) {
    if (param.type != function.ret) return false;
  }
  return true;
}

void bindOpcode(Function& function) {
  const OpcodeSpec* spec = opcodeSpec(function.name);
  if (spec == nullptr) return;
  if (std::string(spec->opcode) == "inbox" || std::string(spec->opcode) == "take") {
    if (function.ret != TypeKind::Long || function.params.size() != 1 || function.params[0].type != TypeKind::Ptr || function.params[0].pointee != TypeKind::Long) {
      fail("指令声明与通用指令不一致 " + function.name);
    }
    if (!function.body.empty()) fail("指令不能再写函数体 " + function.name);
    function.opcode = spec->opcode;
    function.opcodeArg0 = spec->arg0;
    function.opcodeResultR6 = spec->resultR6;
    function.opcodeCopyLast = spec->copyLast;
    return;
  }
  if (function.ret != spec->ret || static_cast<int>(function.params.size()) != spec->count) {
    fail("指令声明与通用指令不一致 " + function.name);
  }
  for (std::size_t index = 0; index < function.params.size(); index += 1) {
    const TypeKind type = function.params[index].type;
    if (std::string(spec->opcode) == "sti.f64" && index == 0) {
      if (type != TypeKind::Double) fail("指令参数必须是 double " + function.name);
      continue;
    }
    if (std::string(spec->opcode) == "gpu.accel" && index >= 1) {
      if (type != TypeKind::Double) fail("指令参数必须是 double " + function.name);
      continue;
    }
    if (type != TypeKind::Long) fail("指令参数必须是 long " + function.name);
  }
  if (!function.body.empty()) fail("指令不能再写函数体 " + function.name);
  function.opcode = spec->opcode;
  function.opcodeArg0 = spec->arg0;
  function.opcodeResultR6 = spec->resultR6;
  function.opcodeCopyLast = spec->copyLast;
}

}  // namespace obr
