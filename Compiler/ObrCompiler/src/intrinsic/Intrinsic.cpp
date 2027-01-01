#include "Intrinsic.hpp"

#include "../Diagnostic.hpp"
#include "../type/Type.hpp"

#include <initializer_list>
#include <string>

namespace obr {

const OpcodeSpec* opcodeSpec(const std::string& name) {
  static const OpcodeSpec table[] = {
      {"gpu::box", TypeKind::Long, 6},
      {"gpu::text", TypeKind::Long, 5},
      {"gpu::align", TypeKind::Void, 3},
      {"gpu::paint", TypeKind::Void, 3},
      {"gpu::glyph", TypeKind::Void, 2},
      {"gpu::character", TypeKind::Void, 5},
      {"gpu::drop", TypeKind::Void, 1},
      {"gpu::compose", TypeKind::Void, 0},
      {"gpu::present", TypeKind::Void, 0},
      {"gpu::accel", TypeKind::Long, 5},
      {"port::state", TypeKind::Long, 1},
      {"port::char", TypeKind::Long, 2},
      {"query", TypeKind::Long, 3},
      {"inbox", TypeKind::Long, 1},
      {"xchg", TypeKind::Long, 3},
      {"bulk", TypeKind::Long, 3},
      {"carry", TypeKind::Long, 5},
      {"offer", TypeKind::Long, 5},
      {"halt", TypeKind::Void, 0},
      {"memory::loadOctet", TypeKind::Long, 1},
      {"memory::load16", TypeKind::Long, 1},
      {"memory::load32", TypeKind::Long, 1},
      {"memory::load64", TypeKind::Long, 1},
      {"memory::loadFloat32", TypeKind::Long, 1},
      {"memory::loadFloat64", TypeKind::Double, 1},
      {"memory::storeOctet", TypeKind::Void, 2},
      {"memory::store16", TypeKind::Void, 2},
      {"memory::store32", TypeKind::Void, 2},
      {"memory::store64", TypeKind::Void, 2},
      {"memory::storeFloat32", TypeKind::Void, 2},
      {"memory::storeFloat64", TypeKind::Void, 2},
      {"memory::hertz", TypeKind::Void, 1},
      {"memory::metric", TypeKind::Long, 1},
      {"memory::move", TypeKind::Long, 3},
      // Both copy operations take byte counts.
      {"memory::moveBytes", TypeKind::Long, 3},
      {"memory::spread", TypeKind::Long, 5},
      {"memory::repeat", TypeKind::Long, 3},
      {"memory::span", TypeKind::Long, 4},
      {"memory::scan", TypeKind::Long, 4},
      {"memory::scanv", TypeKind::Long, 4},
      {"memory::compare", TypeKind::Long, 3},
      {"memory::sum16", TypeKind::Long, 3},
      {"obr::os::schedule", TypeKind::Void, 1},
      {"obr::os::slice", TypeKind::Void, 1},
      {"obr::os::pass", TypeKind::Void, 2},
      {"obr::os::take", TypeKind::Long, 1},
      {"obr::os::svc", TypeKind::Long, 1},
      {"obr::os::bound", TypeKind::Void, 3},
      {"obr::os::gate", TypeKind::Void, 0},
      {"obr::os::release", TypeKind::Void, 1},
      {"obr::os::yield", TypeKind::Void, 0},
      {"obr::os::trapReturn", TypeKind::Void, 1},
      {"obr::os::apBootDirect", TypeKind::Long, 1},
      {"obr::os::tvbrRead", TypeKind::Long, 0},
      {"obr::os::tvbrWrite", TypeKind::Long, 1},
      {"obr::os::irqMask", TypeKind::Long, 1},
      {"obr::os::irqUnmask", TypeKind::Long, 1},
      {"obr::os::irqEoi", TypeKind::Long, 1},
      {"obr::os::irqNesting", TypeKind::Long, 0},
      {"obr::os::irqWaitGeneration", TypeKind::Long, 2},
      {"obr::os::irqWaitActive", TypeKind::Long, 2},
      {"obr::os::irqWaitArm", TypeKind::Long, 5},
      {"obr::os::irqWaitCancel", TypeKind::Long, 1},
      {"obr::os::irqWaitComplete", TypeKind::Long, 2},
      {"obr::os::irqWaitTake", TypeKind::Long, 2},
      {"obr::os::onlineMask", TypeKind::Long, 0},
      {"obr::os::dwell", TypeKind::Void, 1},
      {"obr::os::mmap", TypeKind::Long, 3},
      {"obr::os::munmap", TypeKind::Void, 2},
      {"obr::os::core", TypeKind::Long, 0},
      {"obr::os::install", TypeKind::Long, 3},
      {"obr::os::hertz", TypeKind::Void, 2},
      {"obr::os::capture", TypeKind::Void, 2},
      {"obr::os::restore", TypeKind::Void, 2},
      {"obr::os::attach", TypeKind::Long, 5},
      {"obr::os::entry", TypeKind::Long, 3},
      {"obr::os::request", TypeKind::Long, 1},
      {"obr::os::mapRange", TypeKind::Long, 5},
      {"obr::os::gpuQueue", TypeKind::Long, 4},
      {"obr::os::taskTransfer", TypeKind::Long, 5},
      {"obr::os::taskBranch", TypeKind::Long, 5},
      {"obr::os::dropContext", TypeKind::Long, 1},
      {"obr::os::moduleCommit", TypeKind::Long, 5},
      {"obr::os::moduleSymbol", TypeKind::Long, 4},
      {"obr::smp::ldAcquire", TypeKind::Long, 1},
      {"obr::smp::stRelease", TypeKind::Void, 2},
      {"obr::smp::cas", TypeKind::Long, 3},
      {"obr::smp::fetchAdd", TypeKind::Long, 2},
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
  if (function.name == "memory::fence") return sameShape(function, {}, TypeKind::Void);
  if (function.name == "memory::heapMark" || function.name == "memory::heapAvailable") {
    return sameShape(function, {}, TypeKind::Long);
  }
  if (function.name == "memory::heapRewind") return sameShape(function, {TypeKind::Long}, TypeKind::Long);
  // Explicit heap operations are unavailable in shared libraries.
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
  if (function.name == "obr::atomic::cas") return atomicShape(function, 3, TypeKind::Long);
  if (function.name == "obr::atomic::fetchAdd") return atomicShape(function, 2, TypeKind::Long);
  /* Low-level declarations are lowered to registered ZCP3 instructions. */
  if (function.name == "obr::zcp3::threadBase") return sameShape(function, {}, TypeKind::Long);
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

bool obrInstructionBody(const Function& function) {
  if (function.body.size() != 1 || function.body[0].kind != Stmt::Kind::Zap) return false;
  return function.name.rfind("obr::os::", 0) == 0 || function.name.rfind("obr::smp::", 0) == 0;
}

/* 只有返回类型和参数个数都对上，才是指令表里的那一条。
   inbox/take 还要求唯一参数是 long*。同名但形状不同的是普通函数。 */
bool opcodeShape(const Function& function, const OpcodeSpec& spec) {
  if (function.name == "inbox" || function.name == "obr::os::take") {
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
    function.intrinsic = true;
    return;
  }
  const OpcodeSpec* spec = opcodeSpec(function.name);
  if (spec == nullptr || !opcodeShape(function, *spec)) return;
  if (function.name == "inbox" || function.name == "obr::os::take") {
    if (!function.body.empty()) {
      if (!obrInstructionBody(function)) fail("指令不能再写函数体 " + function.name);
      function.intrinsic = true;
      return;
    }
    function.intrinsic = true;
    return;
  }
  for (std::size_t index = 0; index < function.params.size(); index += 1) {
    const TypeKind type = function.params[index].type;
    if (function.name == "memory::storeFloat64" && index == 0) {
      if (type != TypeKind::Double) fail("指令参数必须是 double " + function.name);
      continue;
    }
    if (function.name == "gpu::accel" && index >= 1) {
      if (type != TypeKind::Double) fail("指令参数必须是 double " + function.name);
      continue;
    }
    if (type != TypeKind::Long) fail("指令参数必须是 long " + function.name);
  }
  if (!function.body.empty()) {
    if (!obrInstructionBody(function)) fail("指令不能再写函数体 " + function.name);
    function.intrinsic = true;
    return;
  }
  function.intrinsic = true;
}

}  // namespace obr
