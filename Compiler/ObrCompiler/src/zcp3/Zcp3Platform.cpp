#include "Zcp3Generator.hpp"

#include "../Diagnostic.hpp"
#include "../type/Type.hpp"

#include <bit>
#include <cstdint>
#include <string>
#include <vector>

namespace obr {
namespace zcp3 {

namespace {

enum ServiceGroup : uint64_t {
  kGroupOs = 1,
  kGroupQuery = 2,
  kGroupGpu = 3,
  kGroupPort = 4,
  kGroupFont = 5,
  kGroupUi = 6,
};

enum OsOperation : uint64_t {
  kOsSchedule = 1,
  kOsSlice = 2,
  kOsPass = 3,
  kOsTake = 6,
  kOsBound = 7,
  kOsGate = 8,
  kOsRelease = 9,
  kOsApBootDirect = 14,
  kOsTvbrRead = 15,
  kOsTvbrWrite = 16,
  kOsIrqMask = 17,
  kOsIrqUnmask = 18,
  kOsIrqEoi = 19,
  kOsIrqNesting = 20,
  kOsIrqWaitGeneration = 21,
  kOsIrqWaitActive = 22,
  kOsIrqWaitArm = 23,
  kOsIrqWaitCancel = 24,
  kOsIrqWaitComplete = 25,
  kOsIrqWaitTake = 26,
  kOsOnlineMask = 31,
  kOsDwell = 33,
  kOsMmap = 34,
  kOsMunmap = 35,
  kOsCore = 36,
  kOsInstall = 37,
  kOsHertz = 39,
  kOsCapture = 40,
  kOsRestore = 41,
  kOsAttach = 42,
  kOsSmpLoad = 43,
  kOsSmpStore = 44,
  kOsSmpCas = 45,
  kOsSmpFetchAdd = 46,
  kOsEntry = 47,
  kOsRequest = 48,
  kOsMapRange = 49,
  kOsGpuQueue = 50,
  kOsTaskTransfer = 51,
  kOsTaskBranch = 52,
  kOsDropContext = 53,
  kOsModuleCommit = 54,
  kOsModuleSymbol = 55,
};

constexpr uint64_t kGpuOpAccel = 1;
constexpr uint64_t kGpuOpPresent = 2;

constexpr uint64_t kPortOpState = 1;
constexpr uint64_t kPortOpChar = 2;
constexpr uint64_t kPortOpXchg = 3;
constexpr uint64_t kPortOpBulk = 4;
constexpr uint64_t kPortOpOffer = 5;
constexpr uint64_t kPortOpCarry = 6;

constexpr uint64_t kFontOpFace = 1;
constexpr uint64_t kFontOpSelect = 2;
constexpr uint64_t kFontOpDraw = 3;

constexpr uint64_t kUiOpClear = 1;
constexpr uint64_t kUiOpClip = 2;
constexpr uint64_t kUiOpUnclip = 3;
constexpr uint64_t kUiOpPresent = 4;

uint64_t doubleBits(double value) {
  return std::bit_cast<uint64_t>(value);
}

}  // namespace

bool isPlatformSkippedFunction(const Function& function) {
  // obr.draw.ui::clip has an intrinsic block followed by a normal call, so
  // Sema does not classify it as a single-Zap library helper. The backend
  // lowers its call sites through the UI service and omits the wrapper body.
  if (function.imported || function.intrinsic) return false;
  if (function.name != "obr::ui::clip") return false;
  return !function.body.empty() && function.body[0].kind == Stmt::Kind::Zap;
}

std::size_t Generator::compileLongArgTemp(const Expr& expr) {
  compileExpr(expr);
  if (expr.type != TypeKind::Long) emitConvertValue(expr.type, TypeKind::Long);
  const std::size_t slot = reserveTemp();
  storeTemp(slot, 0);
  return slot;
}

std::size_t Generator::toDoubleTemp(std::size_t longTemp) {
  loadTemp(0, longTemp);
  emitRegOp(op::kItof, 0, 0, 0);
  const std::size_t slot = reserveTemp();
  storeTemp(slot, 0);
  return slot;
}

void Generator::emitGpuAccelService(uint64_t gpuOp, const std::vector<std::size_t>& doubleTemps,
                                    bool hasResult) {
  const std::size_t base = nextTemp_;
  const std::size_t opTemp = reserveTemp();
  emitConst(0, gpuOp);
  storeTemp(opTemp, 0);
  std::vector<std::size_t> args;
  args.reserve(1 + doubleTemps.size());
  args.push_back(opTemp);
  args.insert(args.end(), doubleTemps.begin(), doubleTemps.end());
  emitPlatformCall(kGroupGpu, kGpuOpAccel, args, hasResult);
  nextTemp_ = base;
}

void Generator::emitGpuColorService(uint64_t gpuOp, std::size_t colorTemp, std::size_t alphaTemp) {
  const std::size_t base = nextTemp_;
  auto channel = [&](uint64_t shiftOrDiv, bool isRemainder, std::size_t sourceTemp) {
    if (isRemainder) {
      loadTemp(9, sourceTemp);
      emitConst(10, shiftOrDiv);
      emitRegOp(op::kRem, 0, 9, 10);
    } else if (shiftOrDiv == 0) {
      loadTemp(0, sourceTemp);
    } else {
      loadTemp(9, sourceTemp);
      emitConst(10, shiftOrDiv);
      emitRegOp(op::kUdiv, 0, 9, 10);
    }
    emitRegOp(op::kItof, 0, 0, 0);
    emitConst(9, doubleBits(255.0));
    emitRegOp(op::kFdiv, 0, 0, 9);
    const std::size_t slot = reserveTemp();
    storeTemp(slot, 0);
    return slot;
  };
  // R = (color / 65536) / 255, G = ((color / 256) % 256) / 255,
  // B = (color % 256) / 255, A = alpha / 255 (matching uiInk).
  loadTemp(9, colorTemp);
  emitConst(10, 65536);
  emitRegOp(op::kUdiv, 0, 9, 10);
  emitRegOp(op::kItof, 0, 0, 0);
  emitConst(9, doubleBits(255.0));
  emitRegOp(op::kFdiv, 0, 0, 9);
  const std::size_t redTemp = reserveTemp();
  storeTemp(redTemp, 0);

  loadTemp(9, colorTemp);
  emitConst(10, 256);
  emitRegOp(op::kUdiv, 0, 9, 10);
  emitConst(10, 256);
  emitRegOp(op::kRem, 0, 0, 10);
  emitRegOp(op::kItof, 0, 0, 0);
  emitConst(9, doubleBits(255.0));
  emitRegOp(op::kFdiv, 0, 0, 9);
  const std::size_t greenTemp = reserveTemp();
  storeTemp(greenTemp, 0);

  const std::size_t blueTemp = channel(256, true, colorTemp);
  const std::size_t alphaDouble = channel(0, false, alphaTemp);
  emitGpuAccelService(gpuOp, {redTemp, greenTemp, blueTemp, alphaDouble}, false);
  nextTemp_ = base;
}

void Generator::emitUiQueryService(std::size_t fieldTemp, std::size_t slotTemp) {
  const std::size_t base = nextTemp_;
  const std::size_t seatTemp = reserveTemp();
  emitConst(0, 3);
  storeTemp(seatTemp, 0);
  const std::size_t indexTemp = reserveTemp();
  emitConst(0, 0);
  storeTemp(indexTemp, 0);
  emitPlatformCall(kGroupQuery, 1, {seatTemp, fieldTemp, indexTemp}, true);
  loadTemp(9, slotTemp);
  emitStore(9, 0, 8, 0);
  emitConst(0, 0);
  nextTemp_ = base;
}

void Generator::emitPortStoredService(uint64_t operation, const std::vector<std::size_t>& args,
                                      std::size_t slotTemp) {
  emitPlatformCall(kGroupPort, operation, args, true);
  loadTemp(9, slotTemp);
  emitStore(9, 0, 8, 0);
  emitConst(0, 0);
}

void Generator::emitPlatformCall(uint64_t group, uint64_t operation,
                                const std::vector<std::size_t>& args, bool hasResult) {
  if (group > 0xffff || operation > 0xffff || args.size() > 128) {
    failAt("invalid platform selector or argument count");
  }
  const uint64_t bytes = (args.size() * 8u + 15u) & ~uint64_t{15};
  if (bytes != 0) {
    emitConst(9, bytes);
    emitRegOp(op::kSub, 63, 63, 9);
    for (std::size_t index = 0; index < args.size(); ++index) {
      // Temps are relative to the original stack pointer.
      emitLoad(10, 63, 8, static_cast<int64_t>(bytes + tempOffset(args[index])));
      emitStore(63, 10, 8, static_cast<int64_t>(index * 8u));
    }
  }
  emitConst(9, args.size());
  Zcp3Instruction call{};
  call.opcode = op::kPlatform;
  call.D = 0;
  call.A = args.empty() ? 9 : 63;
  call.B = 9;
  call.I = (group << 16) | operation;
  addInst(call);
  if (bytes != 0) {
    emitConst(9, bytes);
    emitRegOp(op::kAdd, 63, 63, 9);
  }
  if (!hasResult) emitConst(0, 0);
}

bool Generator::compileGpuOrPortIntrinsic(const Expr& expr, const Function& target) {
  const std::string& name = target.name;
  auto requireArgs = [&](std::size_t count) {
    if (expr.kids.size() != count) {
      failAt(name + " requires " + std::to_string(count) + " arguments");
    }
  };
  if (name == "gpu::accel") {
    requireArgs(5);
    const std::size_t base = nextTemp_;
    std::vector<std::size_t> args;
    args.reserve(5);
    args.push_back(compileLongArgTemp(expr.kids[0]));
    for (std::size_t index = 1; index < 5; index += 1) {
      compileExpr(expr.kids[index]);
      emitConvertValue(expr.kids[index].type, TypeKind::Double);
      const std::size_t slot = reserveTemp();
      storeTemp(slot, 0);
      args.push_back(slot);
    }
    emitPlatformCall(kGroupGpu, kGpuOpAccel, args, target.ret != TypeKind::Void);
    if (target.ret != TypeKind::Void) normalizeType(target.ret);
    nextTemp_ = base;
    return true;
  }
  if (name == "gpu::present") {
    requireArgs(0);
    emitPlatformCall(kGroupGpu, kGpuOpPresent, {}, target.ret != TypeKind::Void);
    return true;
  }
  if (name == "port::state") {
    requireArgs(1);
    const std::size_t base = nextTemp_;
    const std::size_t portTemp = compileLongArgTemp(expr.kids[0]);
    emitPlatformCall(kGroupPort, kPortOpState, {portTemp}, true);
    normalizeType(TypeKind::Long);
    nextTemp_ = base;
    return true;
  }
  if (name == "port::char") {
    requireArgs(2);
    const std::size_t base = nextTemp_;
    const std::size_t portTemp = compileLongArgTemp(expr.kids[0]);
    const std::size_t indexTemp = compileLongArgTemp(expr.kids[1]);
    emitPlatformCall(kGroupPort, kPortOpChar, {portTemp, indexTemp}, true);
    normalizeType(TypeKind::Long);
    nextTemp_ = base;
    return true;
  }
  if (name == "xchg") {
    requireArgs(3);
    const std::size_t base = nextTemp_;
    const std::size_t portTemp = compileLongArgTemp(expr.kids[0]);
    const std::size_t dirTemp = compileLongArgTemp(expr.kids[1]);
    const std::size_t dataTemp = compileLongArgTemp(expr.kids[2]);
    emitPlatformCall(kGroupPort, kPortOpXchg, {portTemp, dirTemp, dataTemp}, true);
    normalizeType(TypeKind::Long);
    nextTemp_ = base;
    return true;
  }
  if (name == "bulk" || name == "offer" || name == "carry") {
    uint64_t operation = 0;
    std::size_t count = 0;
    if (name == "bulk") {
      operation = kPortOpBulk;
      count = 3;
    } else if (name == "offer") {
      operation = kPortOpOffer;
      count = 5;
    } else {
      operation = kPortOpCarry;
      count = 5;
    }
    requireArgs(count);
    const std::size_t base = nextTemp_;
    std::vector<std::size_t> args;
    args.reserve(count);
    for (std::size_t index = 0; index < count; index += 1) {
      args.push_back(compileLongArgTemp(expr.kids[index]));
    }
    emitPlatformCall(kGroupPort, operation, args, true);
    normalizeType(TypeKind::Long);
    nextTemp_ = base;
    return true;
  }
  if (name.rfind("obr::font::", 0) == 0) {
    uint64_t operation = 0;
    std::size_t count = 0;
    bool hasResult = false;
    if (name == "obr::font::face") {
      operation = kFontOpFace;
      count = 3;
      hasResult = true;
    } else if (name == "obr::font::select") {
      operation = kFontOpSelect;
      count = 3;
    } else if (name == "obr::font::draw") {
      operation = kFontOpDraw;
      count = 2;
    } else {
      failAt("font function '" + name + "' is not supported by the backend subset");
    }
    requireArgs(count);
    const std::size_t base = nextTemp_;
    std::vector<std::size_t> args;
    args.reserve(count);
    for (std::size_t index = 0; index < count; index += 1) {
      args.push_back(compileLongArgTemp(expr.kids[index]));
    }
    emitPlatformCall(kGroupFont, operation, args, hasResult);
    if (hasResult) normalizeType(target.ret);
    nextTemp_ = base;
    return true;
  }
  return false;
}

bool Generator::compileOsIntrinsic(const Expr& expr, const Function& target) {
  const std::string& name = target.name;
  uint64_t operation = 0;
  if (name.rfind("obr::os::", 0) == 0) {
    const std::string shortName = name.substr(std::string("obr::os::").size());
    if (shortName == "schedule") operation = kOsSchedule;
    else if (shortName == "slice") operation = kOsSlice;
    else if (shortName == "pass") operation = kOsPass;
    else if (shortName == "take") operation = kOsTake;
    else if (shortName == "bound") operation = kOsBound;
    else if (shortName == "gate") operation = kOsGate;
    else if (shortName == "release") operation = kOsRelease;
    else if (shortName == "apBootDirect") operation = kOsApBootDirect;
    else if (shortName == "tvbrRead") operation = kOsTvbrRead;
    else if (shortName == "tvbrWrite") operation = kOsTvbrWrite;
    else if (shortName == "irqMask") operation = kOsIrqMask;
    else if (shortName == "irqUnmask") operation = kOsIrqUnmask;
    else if (shortName == "irqEoi") operation = kOsIrqEoi;
    else if (shortName == "irqNesting") operation = kOsIrqNesting;
    else if (shortName == "irqWaitGeneration") operation = kOsIrqWaitGeneration;
    else if (shortName == "irqWaitActive") operation = kOsIrqWaitActive;
    else if (shortName == "irqWaitArm") operation = kOsIrqWaitArm;
    else if (shortName == "irqWaitCancel") operation = kOsIrqWaitCancel;
    else if (shortName == "irqWaitComplete") operation = kOsIrqWaitComplete;
    else if (shortName == "irqWaitTake") operation = kOsIrqWaitTake;
    else if (shortName == "onlineMask") operation = kOsOnlineMask;
    else if (shortName == "dwell") operation = kOsDwell;
    else if (shortName == "mmap") operation = kOsMmap;
    else if (shortName == "munmap") operation = kOsMunmap;
    else if (shortName == "core") operation = kOsCore;
    else if (shortName == "install") operation = kOsInstall;
    else if (shortName == "hertz") operation = kOsHertz;
    else if (shortName == "capture") operation = kOsCapture;
    else if (shortName == "restore") operation = kOsRestore;
    else if (shortName == "attach") operation = kOsAttach;
    else if (shortName == "entry") operation = kOsEntry;
    else if (shortName == "request") operation = kOsRequest;
    else if (shortName == "mapRange") operation = kOsMapRange;
    else if (shortName == "gpuQueue") operation = kOsGpuQueue;
    else if (shortName == "taskTransfer") operation = kOsTaskTransfer;
    else if (shortName == "taskBranch") operation = kOsTaskBranch;
    else if (shortName == "dropContext") operation = kOsDropContext;
    else if (shortName == "moduleCommit") operation = kOsModuleCommit;
    else if (shortName == "moduleSymbol") operation = kOsModuleSymbol;
    else return false;
    if (expr.kids.size() != target.params.size()) {
      failAt(name + " argument count mismatch");
    }
    const std::size_t base = nextTemp_;
    std::vector<std::size_t> args;
    args.reserve(expr.kids.size());
    for (const Expr& arg : expr.kids) args.push_back(compileLongArgTemp(arg));
    const bool hasResult = target.ret != TypeKind::Void;
    emitPlatformCall(kGroupOs, operation, args, hasResult);
    if (hasResult) normalizeType(target.ret);
    nextTemp_ = base;
    return true;
  }
  if (name.rfind("obr::smp::", 0) == 0) {
    const std::string shortName = name.substr(std::string("obr::smp::").size());
    if (shortName == "ldAcquire") operation = kOsSmpLoad;
    else if (shortName == "stRelease") operation = kOsSmpStore;
    else if (shortName == "cas") operation = kOsSmpCas;
    else if (shortName == "fetchAdd") operation = kOsSmpFetchAdd;
    else return false;
    if (expr.kids.size() != target.params.size()) {
      failAt(name + " argument count mismatch");
    }
    const std::size_t base = nextTemp_;
    std::vector<std::size_t> args;
    args.reserve(expr.kids.size());
    for (const Expr& arg : expr.kids) args.push_back(compileLongArgTemp(arg));
    const bool hasResult = target.ret != TypeKind::Void;
    emitPlatformCall(kGroupOs, operation, args, hasResult);
    if (hasResult) normalizeType(target.ret);
    nextTemp_ = base;
    return true;
  }
  return false;
}

bool Generator::compileUiIntrinsic(const Expr& expr, const Function& target) {
  const std::string& name = target.name;
  auto requireArgs = [&](std::size_t count) {
    if (expr.kids.size() != count) {
      failAt(name + " requires " + std::to_string(count) + " arguments");
    }
  };
  auto evalLongs = [&](std::size_t count) {
    std::vector<std::size_t> slots;
    slots.reserve(count);
    for (std::size_t index = 0; index < count; index += 1) {
      slots.push_back(compileLongArgTemp(expr.kids[index]));
    }
    return slots;
  };
  if (name == "obr::ui::clear") {
    requireArgs(2);
    const std::size_t base = nextTemp_;
    const auto args = evalLongs(2);
    emitPlatformCall(kGroupUi, kUiOpClear, args, false);
    nextTemp_ = base;
    return true;
  }
  if (name == "obr::ui::clip") {
    requireArgs(4);
    const std::size_t base = nextTemp_;
    const auto args = evalLongs(4);
    emitPlatformCall(kGroupUi, kUiOpClip, args, false);
    nextTemp_ = base;
    return true;
  }
  if (name == "obr::ui::unclip") {
    requireArgs(0);
    emitPlatformCall(kGroupUi, kUiOpUnclip, {}, false);
    return true;
  }
  if (name == "obr::ui::present") {
    requireArgs(0);
    emitPlatformCall(kGroupUi, kUiOpPresent, {}, false);
    return true;
  }
  if (name == "uiInk") {
    requireArgs(2);
    const std::size_t base = nextTemp_;
    const auto args = evalLongs(2);
    emitGpuColorService(6, args[0], args[1]);
    nextTemp_ = base;
    return true;
  }
  auto shape6 = [&](uint64_t gpuOp) -> bool {
    requireArgs(6);
    const std::size_t base = nextTemp_;
    const auto args = evalLongs(6);
    const std::size_t a = toDoubleTemp(args[0]);
    const std::size_t b = toDoubleTemp(args[1]);
    const std::size_t c = toDoubleTemp(args[2]);
    const std::size_t d = toDoubleTemp(args[5]);
    emitGpuAccelService(gpuOp, {a, b, c, d}, false);
    nextTemp_ = base;
    return true;
  };
  if (name == "uiFill") return shape6(33);
  if (name == "uiEllipse") return shape6(37);
  if (name == "uiRoundRect") return shape6(36);
  if (name == "uiScissor") return shape6(2);
  if (name == "uiGlyphDraw") return shape6(34);
  if (name == "uiBand") return shape6(43);
  if (name == "uiCorner") {
    requireArgs(1);
    const std::size_t base = nextTemp_;
    const std::size_t radius = compileLongArgTemp(expr.kids[0]);
    const std::size_t r = toDoubleTemp(radius);
    const std::size_t zero = reserveTemp();
    emitConst(0, 0);
    storeTemp(zero, 0);
    emitGpuAccelService(35, {r, zero, zero, zero}, false);
    nextTemp_ = base;
    return true;
  }
  if (name == "uiQuery") {
    requireArgs(2);
    const std::size_t base = nextTemp_;
    const std::size_t fieldTemp = compileLongArgTemp(expr.kids[0]);
    const std::size_t slotTemp = compileLongArgTemp(expr.kids[1]);
    emitUiQueryService(fieldTemp, slotTemp);
    nextTemp_ = base;
    return true;
  }
  if (name == "uiWriteState" || name == "uiWriteChar" || name == "uiWriteWord") {
    const std::size_t expected = name == "uiWriteState" ? 2u : (name == "uiWriteChar" ? 3u : 3u);
    requireArgs(expected);
    const std::size_t base = nextTemp_;
    if (name == "uiWriteState") {
      const std::size_t port = compileLongArgTemp(expr.kids[0]);
      const std::size_t slot = compileLongArgTemp(expr.kids[1]);
      emitPortStoredService(kPortOpState, {port}, slot);
    } else if (name == "uiWriteChar") {
      const std::size_t port = compileLongArgTemp(expr.kids[0]);
      const std::size_t index = compileLongArgTemp(expr.kids[1]);
      const std::size_t slot = compileLongArgTemp(expr.kids[2]);
      emitPortStoredService(kPortOpChar, {port, index}, slot);
    } else {
      const std::size_t port = compileLongArgTemp(expr.kids[0]);
      const std::size_t wordTemp = compileLongArgTemp(expr.kids[1]);
      const std::size_t slot = compileLongArgTemp(expr.kids[2]);
      const std::size_t one = reserveTemp();
      emitConst(0, 1);
      storeTemp(one, 0);
      emitPortStoredService(kPortOpXchg, {port, one, wordTemp}, slot);
    }
    nextTemp_ = base;
    return true;
  }
  return false;
}

bool Generator::tryCompilePlatformIntrinsic(const Expr& expr, const Function& target) {
  const std::string& name = target.name;
  auto requireArgs = [&](std::size_t count) {
    if (expr.kids.size() != count) {
      failAt(name + " requires " + std::to_string(count) + " arguments");
    }
  };
  if (name == "query") {
    requireArgs(3);
    const std::size_t base = nextTemp_;
    const std::size_t seatTemp = compileLongArgTemp(expr.kids[0]);
    const std::size_t fieldTemp = compileLongArgTemp(expr.kids[1]);
    const std::size_t indexTemp = compileLongArgTemp(expr.kids[2]);
    emitPlatformCall(kGroupQuery, 1, {seatTemp, fieldTemp, indexTemp}, true);
    normalizeType(TypeKind::Long);
    nextTemp_ = base;
    return true;
  }
  if (name == "obr::text::from") {
    requireArgs(2);
    const std::size_t base = nextTemp_;
    const std::size_t arrayTemp = compileLongArgTemp(expr.kids[0]);
    const std::size_t countTemp = compileLongArgTemp(expr.kids[1]);
    loadTemp(1, arrayTemp);
    loadTemp(2, countTemp);
    helperCallSymbol("__zcp3_text_from");
    nextTemp_ = base;
    return true;
  }
  if (compileGpuOrPortIntrinsic(expr, target)) return true;
  if (compileOsIntrinsic(expr, target)) return true;
  if (compileUiIntrinsic(expr, target)) return true;
  return false;
}

void Generator::emitMainArgsPrologue() {
  if (currentFn_ == nullptr || currentFn_->params.empty()) {
    failAt("main argument prologue requires a parameter slot");
  }
  helperCallSymbol("__zcp3_main_args");
  storeSlot(currentFn_->params[0].slot, 0);
}

void Generator::emitInterfaceCallOnTemp(const std::string& ifaceName, int methodIndex,
                                        std::size_t objTemp, std::size_t resultTemp) {
  const InterfaceDecl* iface = interfaceDecl(ifaceName);
  if (iface == nullptr) failAt("unknown interface '" + ifaceName + "'");
  if (methodIndex < 0 || static_cast<std::size_t>(methodIndex) >= iface->methods.size()) {
    failAt("interface method index is out of range");
  }
  const Function& method = iface->methods[static_cast<std::size_t>(methodIndex)];
  if (!method.params.empty()) {
    failAt("interface dispatch helper only supports zero-argument methods");
  }
  const bool aggregateResult = aggregateType(method.ret);
  const std::size_t destTemp = aggregateResult ? reserveTemp() : 0;
  if (aggregateResult) {
    // resultTemp is the first word of the caller-reserved aggregate block.
    // Pass its address before the receiver, matching Function::retSlot ABI.
    emitMov(0, 63);
    const uint64_t offset = tempOffset(resultTemp);
    if (offset != 0) {
      emitConst(9, offset);
      emitRegOp(op::kAdd, 0, 0, 9);
    }
    storeTemp(destTemp, 0);
  }
  std::vector<std::pair<int, int>> candidates;
  for (const ClassDecl& decl : unit_.classes) {
    if (decl.id <= 0) continue;
    if (!classImplements(decl.name, ifaceName)) continue;
    const int index = findMethodIndex(decl.name, method);
    if (index < 0) continue;
    candidates.push_back({decl.id, index});
  }
  if (candidates.empty()) {
    failAt("interface '" + ifaceName + "' has no implementing class for dispatch");
  }
  const int done = newLabel();
  for (const auto& candidate : candidates) {
    const int next = newLabel();
    loadTemp(9, objTemp);
    emitBranchIfZero(9, done);
    loadTemp(9, objTemp);
    emitLoad(10, 9, 8, 0);
    emitConst(11, static_cast<uint64_t>(candidate.first));
    emitRegOp(op::kEq, 12, 10, 11);
    emitBranchIfZero(12, next);
    const Function& fn = unit_.functions[static_cast<std::size_t>(candidate.second)];
    if (aggregateResult) {
      emitInvokeWithWords(functionSymbol(candidate.second), {destTemp, objTemp});
    } else {
      loadTemp(1, objTemp);
      emitSymbolCall(62, functionSymbol(candidate.second), 12);
    }
    if (fn.fails) emitFailCheckFromR1(true);
    if (method.ret != TypeKind::Void && !aggregateResult) {
      normalizeType(method.ret);
      if (resultTemp != 0) storeTemp(resultTemp, 0);
    } else if (method.ret == TypeKind::Void) {
      emitConst(0, 0);
    }
    emitJump(done);
    bindLabel(next);
  }
  emitHaltMinusOne();
  bindLabel(done);
}

void Generator::emitHelperTextFrom() {
  // r1 = array[long] pointer, r2 = count -> r0 = heap string pointer.
  // Halts with r0 = -1 when count is negative/out of range or a scalar is not
  // a valid Unicode scalar value.
  emitMov(38, 62);
  emitMov(40, 1);
  emitMov(41, 2);
  const int bad = newLabel();
  const int empty = newLabel();
  const int validate = newLabel();
  const int alloc = newLabel();

  emitConst(9, 0);
  emitRegOp(op::kLt, 10, 41, 9);
  emitBranchIfNonZero(10, bad);
  emitConst(9, 0);
  emitRegOp(op::kEq, 10, 41, 9);
  emitBranchIfNonZero(10, empty);
  emitConst(9, 0);
  emitRegOp(op::kEq, 10, 40, 9);
  emitBranchIfNonZero(10, bad);
  emitLoad(42, 40, 8, 0);
  emitRegOp(op::kLt, 10, 42, 41);
  emitBranchIfNonZero(10, bad);
  emitJump(validate);
  bindLabel(empty);
  bindLabel(validate);
  emitConst(43, 0);
  const int checkLoop = newLabel();
  const int checkNext = newLabel();
  bindLabel(checkLoop);
  emitRegOp(op::kLt, 9, 43, 41);
  emitBranchIfZero(9, alloc);
  // scalar = array[long][i] at array + 8 + i*8
  emitConst(9, 8);
  emitRegOp(op::kMul, 10, 43, 9);
  emitConst(9, 8);
  emitRegOp(op::kAdd, 10, 10, 9);
  emitRegOp(op::kAdd, 10, 40, 10);
  emitLoad(44, 10, 8, 0);
  emitConst(9, 0);
  emitRegOp(op::kLt, 10, 44, 9);
  emitBranchIfNonZero(10, bad);
  emitConst(9, 1114111);
  emitRegOp(op::kLt, 10, 9, 44);
  emitBranchIfNonZero(10, bad);
  emitConst(9, 55296);
  emitRegOp(op::kLt, 10, 44, 9);
  emitBranchIfNonZero(10, checkNext);
  emitConst(9, 57343);
  emitRegOp(op::kLt, 10, 9, 44);
  emitBranchIfNonZero(10, checkNext);
  emitJump(bad);
  bindLabel(checkNext);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 43, 43, 9);
  emitJump(checkLoop);

  bindLabel(alloc);
  emitConst(9, 4);
  emitRegOp(op::kMul, 1, 41, 9);
  emitConst(9, 8);
  emitRegOp(op::kAdd, 1, 1, 9);
  const std::size_t allocSymbol = requestHelper("__zcp3_alloc");
  emitSymbolCall(62, allocSymbol, 12);
  emitMov(39, 0);
  emitStore(39, 41, 8, 0);
  emitConst(43, 0);
  const int writeLoop = newLabel();
  const int writeDone = newLabel();
  bindLabel(writeLoop);
  emitRegOp(op::kLt, 9, 43, 41);
  emitBranchIfZero(9, writeDone);
  emitConst(9, 8);
  emitRegOp(op::kMul, 10, 43, 9);
  emitConst(9, 8);
  emitRegOp(op::kAdd, 10, 10, 9);
  emitRegOp(op::kAdd, 10, 40, 10);
  emitLoad(44, 10, 8, 0);
  emitConst(9, 4);
  emitRegOp(op::kMul, 10, 43, 9);
  emitConst(9, 8);
  emitRegOp(op::kAdd, 10, 10, 9);
  emitRegOp(op::kAdd, 10, 39, 10);
  emitStore(10, 44, 4, 0);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 43, 43, 9);
  emitJump(writeLoop);
  bindLabel(writeDone);
  emitMov(0, 39);
  emitRetReg(38);
  bindLabel(bad);
  emitHaltMinusOne();
}

void Generator::emitHelperUtf8String() {
  // r1 = byte address, r2 = byte length -> r0 = heap string pointer.
  // Validates strict UTF-8 (no overlong forms, surrogates, or > U+10FFFF) and
  // halts with r0 = -1 on malformed input.
  emitMov(38, 62);
  emitMov(40, 1);
  emitMov(41, 2);
  emitConst(42, 0);  // byte index
  emitConst(43, 0);  // scalar count
  const int bad = newLabel();
  const int loop = newLabel();
  const int ascii = newLabel();
  const int lead1 = newLabel();
  const int lead2 = newLabel();
  const int lead3 = newLabel();
  const int leadCheck = newLabel();
  const int contLoop = newLabel();
  const int contDone = newLabel();
  const int countAdd = newLabel();
  const int allocLabel = newLabel();

  bindLabel(loop);
  emitRegOp(op::kUlt, 9, 42, 41);
  emitBranchIfZero(9, allocLabel);
  emitRegOp(op::kAdd, 9, 40, 42);
  emitLoad(48, 9, 1, 0);
  emitConst(9, 128);
  emitRegOp(op::kUlt, 10, 48, 9);
  emitBranchIfNonZero(10, ascii);
  emitConst(9, 194);
  emitRegOp(op::kUlt, 10, 48, 9);
  emitBranchIfNonZero(10, bad);
  emitConst(9, 224);
  emitRegOp(op::kUlt, 10, 48, 9);
  emitBranchIfNonZero(10, lead1);
  emitConst(9, 240);
  emitRegOp(op::kUlt, 10, 48, 9);
  emitBranchIfNonZero(10, lead2);
  emitConst(9, 245);
  emitRegOp(op::kUlt, 10, 48, 9);
  emitBranchIfNonZero(10, lead3);
  emitJump(bad);

  bindLabel(ascii);
  emitConst(45, 0);
  emitJump(countAdd);

  bindLabel(lead1);
  emitConst(45, 1);
  emitConst(47, 0x80);
  emitConst(9, 0x1f);
  emitRegOp(op::kAnd, 44, 48, 9);
  emitJump(leadCheck);
  bindLabel(lead2);
  emitConst(45, 2);
  emitConst(47, 0x800);
  emitConst(9, 0x0f);
  emitRegOp(op::kAnd, 44, 48, 9);
  emitJump(leadCheck);
  bindLabel(lead3);
  emitConst(45, 3);
  emitConst(47, 0x10000);
  emitConst(9, 0x07);
  emitRegOp(op::kAnd, 44, 48, 9);

  bindLabel(leadCheck);
  // i + need < len is required for all continuation bytes.
  emitRegOp(op::kAdd, 49, 42, 45);
  emitRegOp(op::kUlt, 10, 49, 41);
  emitBranchIfZero(10, bad);
  emitConst(46, 0);
  bindLabel(contLoop);
  emitRegOp(op::kEq, 10, 46, 45);
  emitBranchIfNonZero(10, contDone);
  emitRegOp(op::kAdd, 9, 42, 46);
  emitConst(10, 1);
  emitRegOp(op::kAdd, 9, 9, 10);
  emitRegOp(op::kAdd, 9, 40, 9);
  emitLoad(48, 9, 1, 0);
  emitConst(9, 0xC0);
  emitRegOp(op::kAnd, 10, 48, 9);
  emitConst(9, 0x80);
  emitRegOp(op::kEq, 10, 10, 9);
  emitBranchIfZero(10, bad);
  emitConst(9, 6);
  emitRegOp(op::kShl, 44, 44, 9);
  emitConst(9, 0x3f);
  emitRegOp(op::kAnd, 10, 48, 9);
  emitRegOp(op::kOr, 44, 44, 10);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 46, 46, 9);
  emitJump(contLoop);
  bindLabel(contDone);
  emitRegOp(op::kUlt, 10, 44, 47);
  emitBranchIfNonZero(10, bad);
  emitConst(9, 0x10ffff);
  emitRegOp(op::kUlt, 10, 9, 44);
  emitBranchIfNonZero(10, bad);
  emitConst(9, 0xd800);
  emitRegOp(op::kUlt, 10, 44, 9);
  emitBranchIfNonZero(10, countAdd);
  emitConst(9, 0xdfff);
  emitRegOp(op::kUlt, 10, 9, 44);
  emitBranchIfNonZero(10, countAdd);
  emitJump(bad);

  bindLabel(countAdd);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 42, 42, 45);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 42, 42, 9);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 43, 43, 9);
  emitJump(loop);

  bindLabel(allocLabel);
  emitConst(9, 4);
  emitRegOp(op::kMul, 1, 43, 9);
  emitConst(9, 8);
  emitRegOp(op::kAdd, 1, 1, 9);
  const std::size_t allocSymbol = requestHelper("__zcp3_alloc");
  emitSymbolCall(62, allocSymbol, 12);
  emitMov(50, 0);
  emitStore(50, 43, 8, 0);

  // Second pass: decode scalars and write them into the string payload.
  emitConst(42, 0);
  emitConst(51, 0);
  const int loop2 = newLabel();
  const int ascii2 = newLabel();
  const int l1b = newLabel();
  const int l2b = newLabel();
  const int l3b = newLabel();
  const int parseDone = newLabel();
  const int cont2 = newLabel();
  const int cont2Done = newLabel();
  const int writeScalar = newLabel();
  bindLabel(loop2);
  emitRegOp(op::kUlt, 9, 42, 41);
  emitBranchIfZero(9, parseDone);
  emitRegOp(op::kAdd, 9, 40, 42);
  emitLoad(48, 9, 1, 0);
  emitConst(9, 128);
  emitRegOp(op::kUlt, 10, 48, 9);
  emitBranchIfNonZero(10, ascii2);
  emitConst(9, 224);
  emitRegOp(op::kUlt, 10, 48, 9);
  emitBranchIfNonZero(10, l1b);
  emitConst(9, 240);
  emitRegOp(op::kUlt, 10, 48, 9);
  emitBranchIfNonZero(10, l2b);
  emitJump(l3b);
  bindLabel(ascii2);
  emitMov(44, 48);
  emitConst(45, 0);
  emitJump(writeScalar);
  bindLabel(l1b);
  emitConst(45, 1);
  emitConst(9, 0x1f);
  emitRegOp(op::kAnd, 44, 48, 9);
  emitJump(cont2);
  bindLabel(l2b);
  emitConst(45, 2);
  emitConst(9, 0x0f);
  emitRegOp(op::kAnd, 44, 48, 9);
  emitJump(cont2);
  bindLabel(l3b);
  emitConst(45, 3);
  emitConst(9, 0x07);
  emitRegOp(op::kAnd, 44, 48, 9);
  bindLabel(cont2);
  emitConst(46, 0);
  const int cont2Loop = newLabel();
  bindLabel(cont2Loop);
  emitRegOp(op::kEq, 10, 46, 45);
  emitBranchIfNonZero(10, cont2Done);
  emitRegOp(op::kAdd, 9, 42, 46);
  emitConst(10, 1);
  emitRegOp(op::kAdd, 9, 9, 10);
  emitRegOp(op::kAdd, 9, 40, 9);
  emitLoad(48, 9, 1, 0);
  emitConst(9, 6);
  emitRegOp(op::kShl, 44, 44, 9);
  emitConst(9, 0x3f);
  emitRegOp(op::kAnd, 10, 48, 9);
  emitRegOp(op::kOr, 44, 44, 10);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 46, 46, 9);
  emitJump(cont2Loop);
  bindLabel(cont2Done);
  bindLabel(writeScalar);
  emitConst(9, 4);
  emitRegOp(op::kMul, 10, 51, 9);
  emitConst(9, 8);
  emitRegOp(op::kAdd, 10, 10, 9);
  emitRegOp(op::kAdd, 10, 50, 10);
  emitStore(10, 44, 4, 0);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 42, 42, 45);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 42, 42, 9);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 51, 51, 9);
  emitJump(loop2);
  bindLabel(parseDone);
  emitMov(0, 50);
  emitRetReg(38);
  bindLabel(bad);
  emitHaltMinusOne();
}

void Generator::emitHelperMainArgs() {
  // Private helpers: alloc uses r1,r9..13; utf8_string also uses r38..51.
  // Keep the array cursor and link in r20..28 throughout both calls.
  emitMov(28, 62);
  const int bad = newLabel();
  const int allocate = newLabel();
  const int loop = newLabel();
  const int done = newLabel();
  const int decode = newLabel();
  emitConst(21, 0);
  emitLoad(20, 61, 8, 0);
  emitBranchIfZero(20, allocate);
  emitLoad(21, 20, 8, 0);  // argc
  emitLoad(20, 20, 8, 8);  // argv: (byte address, byte count)[]
  emitBranchIfZero(21, allocate);
  emitBranchIfZero(20, bad);
  emitConst(9, (heapBytes_ - 8) / 8);
  emitRegOp(op::kUlt, 10, 9, 21);
  emitBranchIfNonZero(10, bad);
  emitConst(9, 16);
  emitRegOp(op::kMul, 10, 21, 9);
  emitRegOp(op::kAdd, 10, 20, 10);
  emitRegOp(op::kUlt, 10, 10, 20);
  emitBranchIfNonZero(10, bad);

  bindLabel(allocate);
  emitConst(9, 8);
  emitRegOp(op::kMul, 1, 21, 9);
  emitRegOp(op::kAdd, 1, 1, 9);
  helperCallSymbol("__zcp3_alloc");
  emitMov(22, 0);
  emitMov(23, 0);
  emitStore(22, 21, 8, 0);
  bindLabel(loop);
  emitBranchIfZero(21, done);
  emitLoad(1, 20, 8, 0);
  emitLoad(2, 20, 8, 8);
  emitBranchIfZero(2, decode);
  emitBranchIfZero(1, bad);
  // Each Unicode scalar needs at most four UTF-8 bytes and four heap bytes.
  emitConst(9, heapBytes_);
  emitRegOp(op::kUlt, 10, 9, 2);
  emitBranchIfNonZero(10, bad);
  emitRegOp(op::kAdd, 10, 1, 2);
  emitRegOp(op::kUlt, 10, 10, 1);
  emitBranchIfNonZero(10, bad);
  bindLabel(decode);
  helperCallSymbol("__zcp3_utf8_string");
  emitStore(23, 0, 8, 8);
  emitConst(9, 8);
  emitRegOp(op::kAdd, 23, 23, 9);
  emitConst(9, 16);
  emitRegOp(op::kAdd, 20, 20, 9);
  emitConst(9, 1);
  emitRegOp(op::kSub, 21, 21, 9);
  emitJump(loop);
  bindLabel(done);
  emitMov(0, 22);
  emitRetReg(28);
  bindLabel(bad);
  emitHaltMinusOne();
}

}  // namespace zcp3
}  // namespace obr
