#include "Intrinsic.hpp"

#include "../Diagnostic.hpp"
#include "../type/Type.hpp"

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
      {"memory::move", "move", TypeKind::Long, 3, 1, false, false},
      /* 字节 u64 地址搬移：编译期做地址范围检查与 ×8，再发出同一条 move 指令。
         旧 memory::move 的位地址约定不变；不新增 CPU 指令。 */
      {"memory::moveBytes", "moveBytes", TypeKind::Long, 3, 1, false, false},
      {"memory::spread", "spread", TypeKind::Long, 5, 1, false, false},
      {"memory::repeat", "repeat", TypeKind::Long, 3, 1, false, false},
      {"memory::span", "span", TypeKind::Long, 4, 1, false, false},
      {"memory::scan", "scan", TypeKind::Long, 4, 1, false, false},
      {"memory::scanv", "scanv", TypeKind::Long, 4, 1, false, false},
      {"memory::compare", "compare", TypeKind::Long, 3, 1, false, false},
      {"memory::sum16", "sum16", TypeKind::Long, 3, 1, false, false},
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
   load/store 由旁边的 obr.sys.atomic.obr 用 volatile 解引用提供，不再是内建。
   cas/fetchAdd 返回旧值；信箱服务与 fence 的发射见 LowerAtomic.cpp。 */
bool volatileLongPtr(const Param& param) {
  return param.type == TypeKind::Ptr && effectivePtrDepth(param.type, param.ptrDepth) == 1
    && param.pointee == TypeKind::Long && param.volatilePointee
    && !param.constPointee && param.mode == ParamMode::None;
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
  /* obr.draw.ui 改由旁边的 .obr 提供函数体。 */
  if (function.name == "obr::font::face") return sameShape(function, {TypeKind::Long, TypeKind::Long, TypeKind::Long}, TypeKind::Long);
  if (function.name == "obr::font::select") return sameShape(function, {TypeKind::Long, TypeKind::Long, TypeKind::Long}, TypeKind::Void);
  if (function.name == "obr::font::draw") return sameShape(function, {TypeKind::Long, TypeKind::Long}, TypeKind::Void);
  if (function.name == "obr::text::from") {
    return function.ret == TypeKind::String && function.params.size() == 2
      && function.params[0].type == TypeKind::Array && function.params[0].typeName == "long"
      && function.params[1].type == TypeKind::Long;
  }
  /* M-E：memory::fence 内建签名（fence 语义 = release+acquire 全屏障，一档）。
     -pie 走 svc 86，裸映像走 dwell 0，见 LowerAtomic.cpp。一份函数体发不出两种，
     所以 fence 不能挪进 obr.sys.atomic.obr。 */
  if (function.name == "memory::fence") return sameShape(function, {}, TypeKind::Void);
  /* 方向 2：显式运行时堆分配/释放（ZCP3/ZBIN 可执行/驱动本地堆；legacy/shared 在 Sema 拒绝）。 */
  if (function.name == "memory::alloc") {
    return function.ret == TypeKind::Ptr && effectivePtrDepth(function.ret, function.retPtrDepth) == 1
      && function.retPointee == TypeKind::Byte
      && function.retName.empty() && function.retVolatilePointee == false && function.retConstPointee == false
      && function.params.size() == 1 && function.params[0].type == TypeKind::Long
      && function.params[0].mode == ParamMode::None;
  }
  if (function.name == "memory::free") {
    return function.ret == TypeKind::Long && function.params.size() == 1
      && function.params[0].type == TypeKind::Ptr
      && effectivePtrDepth(function.params[0].type, function.params[0].ptrDepth) == 1
      && function.params[0].pointee == TypeKind::Byte
      && function.params[0].typeName.empty() && function.params[0].volatilePointee == false
      && function.params[0].constPointee == false
      && function.params[0].mode == ParamMode::None;
  }
  /* load/store 改由 obr.sys.atomic.obr 的 volatile 解引用提供，客程序能写出同一份。
     cas/fetchAdd 仍是内建：-pie 走信箱 84/85，裸映像停机。 */
  if (function.name == "obr::atomic::cas") return atomicShape(function, 3, TypeKind::Long);
  if (function.name == "obr::atomic::fetchAdd") return atomicShape(function, 2, TypeKind::Long);
  /* zcp3 low-level generic instruction declarations: only the opt-in -zbin
     backend lowers them to registered zcp3 instructions. */
  if (function.name == "obr::zcp3::movev") return sameShape(function, {TypeKind::Long, TypeKind::Long}, TypeKind::Long);
  if (function.name == "obr::zcp3::locate") return sameShape(function, {TypeKind::Long, TypeKind::Long, TypeKind::Long, TypeKind::Long}, TypeKind::Long);
  if (function.name == "obr::zcp3::transcode") return sameShape(function, {TypeKind::Long, TypeKind::Long, TypeKind::Long}, TypeKind::Long);
  if (function.name == "obr::zcp3::spreadPattern") return sameShape(function, {TypeKind::Long, TypeKind::Long, TypeKind::Long, TypeKind::Long}, TypeKind::Long);
  if (function.name == "obr::zcp3::vector") return sameShape(function, {TypeKind::Long, TypeKind::Long, TypeKind::Long, TypeKind::Long}, TypeKind::Long);
  if (function.name == "obr::zcp3::submit") return sameShape(function, {TypeKind::Long, TypeKind::Long, TypeKind::Long}, TypeKind::Long);
  if (function.name == "obr::zcp3::complete") return sameShape(function, {TypeKind::Long, TypeKind::Long, TypeKind::Long, TypeKind::Long}, TypeKind::Long);
  if (function.name == "obr::zcp3::waitAny") return sameShape(function, {TypeKind::Long, TypeKind::Long, TypeKind::Long}, TypeKind::Long);
  if (function.name == "obr::zcp3::trapReturn") return sameShape(function, {TypeKind::Long}, TypeKind::Void);
  if (function.name == "obr::zcp3::trapSet") return sameShape(function, {TypeKind::Long, TypeKind::Long}, TypeKind::Void);
  if (function.name == "obr::zcp3::nop") return sameShape(function, {}, TypeKind::Void);
  if (function.name == "obr::zcp3::halt") return sameShape(function, {}, TypeKind::Void);
  if (function.name == "obr::zcp3::svc") return sameShape(function, {TypeKind::Long}, TypeKind::Long);
  if (function.name == "obr::zcp3::yield") return sameShape(function, {}, TypeKind::Void);
  /* obr.sys.math 的八个函数改由旁边的 .obr 提供函数体，不再是内建库。 */
  return false;
}

/* os/smp 的 .obr 用 __zap__ 写出原来那条指令。调用处仍按指令的寄存器约定摆参数，
   再把这段 ZAP 贴上去；不能走普通 call，序言会改掉 r0、r4、r5。 */
bool obrInstructionBody(const Function& function) {
  if (function.body.size() != 1 || function.body[0].kind != Stmt::Kind::Zap) return false;
  return function.name.rfind("obr::os::", 0) == 0 || function.name.rfind("obr::smp::", 0) == 0;
}

void useObrInstructionBody(Function& function, const OpcodeSpec& spec) {
  function.opcode = "library";
  function.opcodeArg0 = spec.arg0;
  function.opcodeResultR6 = spec.resultR6;
  function.opcodeCopyLast = spec.copyLast;
}

/* 只有返回类型和参数个数都对上，才是指令表里的那一条。
   inbox/take 还要求唯一参数是 long*。同名但形状不同的是普通函数。 */
bool opcodeShape(const Function& function, const OpcodeSpec& spec) {
  if (std::string(spec.opcode) == "inbox" || std::string(spec.opcode) == "take") {
    return function.ret == TypeKind::Long && function.params.size() == 1
      && function.params[0].type == TypeKind::Ptr
      && effectivePtrDepth(function.params[0].type, function.params[0].ptrDepth) == 1
      && function.params[0].pointee == TypeKind::Long
      && !function.params[0].constPointee;
  }
  return function.ret == spec.ret && static_cast<int>(function.params.size()) == spec.count;
}

bool matchesOpcode(const Function& function) {
  const OpcodeSpec* spec = opcodeSpec(function.name);
  return spec != nullptr && opcodeShape(function, *spec);
}

void bindOpcode(Function& function) {
  /* load/store 的正文在 obr.sys.atomic.obr，Sema 不把它算作内建，所以函数体可以留下。
     调用处仍走库展开：只发 volatile 访存，不把内存序放进指令。
     展开必须和那份函数体一致（return *p、*p = value）。 */
  if ((function.name == "obr::atomic::load" || function.name == "obr::atomic::store") && !function.body.empty()) {
    function.opcode = "library";
    return;
  }
  const OpcodeSpec* spec = opcodeSpec(function.name);
  if (spec == nullptr || !opcodeShape(function, *spec)) return;
  if (std::string(spec->opcode) == "inbox" || std::string(spec->opcode) == "take") {
    if (!function.body.empty()) {
      if (!obrInstructionBody(function)) fail("指令不能再写函数体 " + function.name);
      useObrInstructionBody(function, *spec);
      return;
    }
    function.opcode = spec->opcode;
    function.opcodeArg0 = spec->arg0;
    function.opcodeResultR6 = spec->resultR6;
    function.opcodeCopyLast = spec->copyLast;
    return;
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
  if (!function.body.empty()) {
    if (!obrInstructionBody(function)) fail("指令不能再写函数体 " + function.name);
    useObrInstructionBody(function, *spec);
    return;
  }
  function.opcode = spec->opcode;
  function.opcodeArg0 = spec->arg0;
  function.opcodeResultR6 = spec->resultR6;
  function.opcodeCopyLast = spec->copyLast;
}

}  // namespace obr
