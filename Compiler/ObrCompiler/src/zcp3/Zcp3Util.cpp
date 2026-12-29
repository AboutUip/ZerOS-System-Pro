#include "Zcp3Generator.hpp"

#include "../Diagnostic.hpp"
#include "../Utf8.hpp"
#include "../type/Type.hpp"

#include <algorithm>
#include <bit>
#include <limits>

namespace obr {
namespace zcp3 {
namespace {

void appendLe32(std::vector<uint8_t>& out, uint32_t value) {
  out.push_back(static_cast<uint8_t>(value & 0xffu));
  out.push_back(static_cast<uint8_t>((value >> 8) & 0xffu));
  out.push_back(static_cast<uint8_t>((value >> 16) & 0xffu));
  out.push_back(static_cast<uint8_t>((value >> 24) & 0xffu));
}

void appendLe64(std::vector<uint8_t>& out, uint64_t value) {
  for (int index = 0; index < 8; index += 1) {
    out.push_back(static_cast<uint8_t>((value >> (index * 8)) & 0xffu));
  }
}

uint64_t alignUp(uint64_t value, uint64_t alignment) {
  const uint64_t mask = alignment - 1u;
  return (value + mask) & ~mask;
}

uint64_t neg64(uint64_t value) { return static_cast<uint64_t>(-static_cast<int64_t>(value)); }

}  // namespace

[[noreturn]] void Generator::failAt(const std::string& message) const {
  const std::string file = site_.file.empty() ? currentFile_ : site_.file;
  std::string where = file;
  if (site_.line > 0) {
    where += ":" + std::to_string(site_.line);
  } else if (currentFn_ != nullptr && currentFn_->line > 0) {
    where += ":" + std::to_string(currentFn_->line);
  }
  const std::string fn = !currentFunction_.empty()
                             ? currentFunction_
                             : (currentFn_ != nullptr ? currentFn_->name : std::string());
  std::string text;
  if (!where.empty()) text += where + ": ";
  if (!fn.empty()) text += fn + ": ";
  fail(text + "ZCP3 backend: " + message);
}

void Generator::setSiteLine(int line) {
  if (line > 0) site_.line = line;
}

std::size_t Generator::addSymbol(const std::string& name, ZbinSymbolBinding binding,
                                 ZbinSectionType section, uint64_t offset, uint64_t size,
                                 const std::string& module) {
  if (name.empty()) fail("ZCP3 backend: empty symbol name");
  ZbinSymbolSpec symbol;
  symbol.name = name;
  symbol.binding = binding;
  symbol.section = section;
  symbol.offset = offset;
  symbol.size = size;
  symbol.module = module;
  const std::size_t index = symbols_.size();
  symbols_.push_back(std::move(symbol));
  return index;
}

std::size_t Generator::ensureRoString(const std::string& text) {
  const auto found = roLiteralSymbols_.find(text);
  if (found != roLiteralSymbols_.end()) return found->second;
  std::vector<uint32_t> scalars;
  if (!utf8Scalars(text, scalars)) failAt("string literal is not valid UTF-8");
  std::vector<uint8_t> bytes;
  bytes.reserve(8 + scalars.size() * 4);
  appendLe64(bytes, static_cast<uint64_t>(scalars.size()));
  for (const uint32_t scalar : scalars) appendLe32(bytes, scalar);
  const uint64_t offset = ro_.size();
  ro_.insert(ro_.end(), bytes.begin(), bytes.end());
  const std::string name = ".ro.str." + std::to_string(roStringCounter_++);
  const std::size_t symbol = addSymbol(name, ZbinSymbolBinding::Local, ZbinSectionType::Ro,
                                       offset, static_cast<uint64_t>(bytes.size()));
  roLiteralSymbols_.emplace(text, symbol);
  return symbol;
}

std::size_t Generator::ensureUnitString(int index) {
  if (index < 0 || static_cast<std::size_t>(index) >= unit_.strings.size()) {
    failAt("string table index is out of range");
  }
  if (unitStringSymbols_.size() <= static_cast<std::size_t>(index)) {
    unitStringSymbols_.resize(static_cast<std::size_t>(index) + 1,
                              static_cast<std::size_t>(-1));
  }
  std::size_t& cached = unitStringSymbols_[static_cast<std::size_t>(index)];
  if (cached == static_cast<std::size_t>(-1)) {
    cached = ensureRoString(unit_.strings[static_cast<std::size_t>(index)]);
  }
  return cached;
}

std::size_t Generator::ensureLongDoubleConstant(uint64_t lo, uint64_t hi) {
  const std::pair<uint64_t, uint64_t> key{lo, hi};
  const auto found = longDoubleConstants_.find(key);
  if (found != longDoubleConstants_.end()) return found->second;
  std::vector<uint8_t> bytes;
  bytes.reserve(16);
  appendLe64(bytes, lo);
  appendLe64(bytes, hi);
  const uint64_t offset = ro_.size();
  ro_.insert(ro_.end(), bytes.begin(), bytes.end());
  const std::string name = ".ro.ld." + std::to_string(longDoubleConstants_.size());
  const std::size_t symbol = addSymbol(name, ZbinSymbolBinding::Local, ZbinSectionType::Ro,
                                       offset, static_cast<uint64_t>(bytes.size()));
  longDoubleConstants_.emplace(key, symbol);
  return symbol;
}

std::size_t Generator::ensureStaticSlot(int slot) {
  if (slot >= 0) failAt("non-static slot requested as static data");
  const auto found = staticSlots_.find(slot);
  if (found != staticSlots_.end()) return found->second.symbol;
  const uint64_t offset = alignUp(data_.size(), 8);
  data_.resize(static_cast<std::size_t>(offset) + 16u, 0);
  const std::string name = ".static." + std::to_string(staticSymbolCounter_++);
  const std::size_t symbol = addSymbol(name, ZbinSymbolBinding::Local, ZbinSectionType::Data,
                                       offset, 16);
  staticSlots_.emplace(slot, StaticSlot{symbol});
  return symbol;
}

void Generator::ensureHeap() {
  if (heapPrepared_) return;
  heapPrepared_ = true;
  const uint64_t ptrOffset = alignUp(data_.size(), 8);
  data_.resize(static_cast<std::size_t>(ptrOffset) + 8u, 0);
  heapPtrOffset_ = ptrOffset;
  heapPtrSymbol_ = addSymbol(".heap.ptr", ZbinSymbolBinding::Local, ZbinSectionType::Data,
                             ptrOffset, 8);
  heapBaseSymbol_ = addSymbol(".heap", ZbinSymbolBinding::Local, ZbinSectionType::Data, 0,
                              heapBytes_);
}

void Generator::ensurePanicSymbols() {
  if (panicSymbolsReady_) return;
  panicSymbolsReady_ = true;
  const uint64_t ptrOffset = alignUp(data_.size(), 8);
  data_.resize(static_cast<std::size_t>(ptrOffset) + 8u, 0);
  panicPtrSymbol_ = addSymbol(".panic.ptr", ZbinSymbolBinding::Local, ZbinSectionType::Data,
                              ptrOffset, 8);
  const uint64_t lenOffset = alignUp(data_.size(), 8);
  data_.resize(static_cast<std::size_t>(lenOffset) + 8u, 0);
  panicLenSymbol_ = addSymbol(".panic.len", ZbinSymbolBinding::Local, ZbinSectionType::Data,
                              lenOffset, 8);
}

std::size_t Generator::ensureGuestPanicSymbols() {
  if (panicGuestReady_) return panicEnvSymbol_;
  panicGuestReady_ = true;
  auto addAligned = [&](const std::string& name, std::size_t bytes) {
    const uint64_t offset = alignUp(data_.size(), 8);
    data_.resize(static_cast<std::size_t>(offset) + bytes, 0);
    return addSymbol(name, ZbinSymbolBinding::Local, ZbinSectionType::Data, offset, bytes);
  };
  panicEnvSymbol_ = addAligned(".panic.env", 96);
  panicIovecSymbol_ = addAligned(".panic.iovec", 32);
  panicIovecExitSymbol_ = addAligned(".panic.iovec.exit", 16);
  panicCodeWriteSymbol_ = addAligned(".panic.code.write", 8);
  panicCodeExitSymbol_ = addAligned(".panic.code.exit", 8);
  return panicEnvSymbol_;
}

void Generator::ensureMemClockSymbols() {
  if (memClockReady_) return;
  memClockReady_ = true;
  const uint64_t hertzOffset = alignUp(data_.size(), 8);
  appendLe64(data_, 100000000ULL);  // documented official memory clock default
  memClockHertzSymbol_ = addSymbol(".mem.hertz", ZbinSymbolBinding::Local, ZbinSectionType::Data,
                                   hertzOffset, 8);
  const uint64_t executedOffset = alignUp(data_.size(), 8);
  appendLe64(data_, 0);
  memClockExecutedSymbol_ = addSymbol(".mem.executed", ZbinSymbolBinding::Local, ZbinSectionType::Data,
                                      executedOffset, 8);
}

std::size_t Generator::ensureScanvScratch() {
  if (scanvScratchReady_) return scanvScratchSymbol_;
  scanvScratchReady_ = true;
  const uint64_t offset = alignUp(data_.size(), 8);
  data_.resize(static_cast<std::size_t>(offset) + 96u, 0);
  scanvScratchSymbol_ = addSymbol(".scanv.scratch", ZbinSymbolBinding::Local, ZbinSectionType::Data,
                                  offset, 96);
  return scanvScratchSymbol_;
}

void Generator::writeConstAggregateWord(uint64_t offset, const Expr& value) {
  if (offset + 16u > data_.size()) data_.resize(static_cast<std::size_t>(offset + 16u), 0);
  auto storeLe64 = [&](uint64_t at, uint64_t number) {
    for (int index = 0; index < 8; index += 1) {
      data_[static_cast<std::size_t>(at) + static_cast<std::size_t>(index)] =
          static_cast<uint8_t>((number >> (index * 8)) & 0xffu);
    }
  };
  switch (value.kind) {
    case Expr::Kind::LitInt:
    case Expr::Kind::LitBool:
    case Expr::Kind::LitChar:
      storeLe64(offset, static_cast<uint64_t>(value.integer));
      return;
    case Expr::Kind::LitFloat:
      if (value.type == TypeKind::Float32) {
        storeLe64(offset, static_cast<uint64_t>(value.float32Bits));
      } else if (value.type == TypeKind::LongDouble) {
        storeLe64(offset, value.float128Lo);
        storeLe64(offset + 8u, value.float128Hi);
      } else {
        storeLe64(offset, std::bit_cast<uint64_t>(value.number));
      }
      return;
    case Expr::Kind::LitNull:
    case Expr::Kind::LitUndefined:
      storeLe64(offset, 0);
      return;
    case Expr::Kind::LitStringStatic:
    case Expr::Kind::LitString: {
      std::size_t symbol = 0;
      if (value.kind == Expr::Kind::LitStringStatic) {
        symbol = ensureUnitString(static_cast<int>(value.integer));
      } else {
        symbol = ensureRoString(value.text);
      }
      addDataReloc(offset, symbol, 0);
      return;
    }
    case Expr::Kind::StructConst: {
      const std::size_t symbol = ensureConstStruct(static_cast<int>(value.integer));
      addDataReloc(offset, symbol, 0);
      return;
    }
    case Expr::Kind::ClassConst: {
      const std::size_t symbol = ensureConstClass(static_cast<int>(value.integer));
      addDataReloc(offset, symbol, 0);
      return;
    }
    default:
      failAt("const aggregate field value is not supported by the ZCP3 subset");
  }
}

std::size_t Generator::ensureConstStruct(int index) {
  const auto cached = structConstSymbols_.find(index);
  if (cached != structConstSymbols_.end()) return cached->second;
  if (index < 0 || static_cast<std::size_t>(index) >= unit_.structConstants.size()) {
    failAt("struct constant index is out of range");
  }
  const ConstStruct& item = unit_.structConstants[static_cast<std::size_t>(index)];
  const StructDecl* decl = nullptr;
  for (const StructDecl& candidate : unit_.structs) {
    if (candidate.name == item.typeName) decl = &candidate;
  }
  if (decl == nullptr) failAt("const struct type '" + item.typeName + "' is not declared");
  if (item.values.size() != decl->fields.size()) {
    failAt("const struct '" + item.typeName + "' field count mismatch");
  }
  const int words = decl->words > 0 ? decl->words : (decl->fields.empty() ? 1 : static_cast<int>(decl->fields.size()));
  const uint64_t offset = alignUp(data_.size(), 8);
  data_.resize(static_cast<std::size_t>(offset) + static_cast<uint64_t>(words) * 8u, 0);
  const std::string name = ".const.struct." + std::to_string(index);
  const std::size_t symbol = addSymbol(name, ZbinSymbolBinding::Local, ZbinSectionType::Data,
                                       offset, static_cast<uint64_t>(words) * 8u);
  structConstSymbols_.emplace(index, symbol);
  for (std::size_t field = 0; field < decl->fields.size(); field += 1) {
    const uint64_t byteOffset = offset + static_cast<uint64_t>(decl->fields[field].offset / 8);
    writeConstAggregateWord(byteOffset, item.values[field]);
  }
  return symbol;
}

std::size_t Generator::ensureConstClass(int index) {
  const auto cached = classConstSymbols_.find(index);
  if (cached != classConstSymbols_.end()) return cached->second;
  if (index < 0 || static_cast<std::size_t>(index) >= unit_.classConstants.size()) {
    failAt("class constant index is out of range");
  }
  const ConstClass& item = unit_.classConstants[static_cast<std::size_t>(index)];
  const ClassDecl* decl = nullptr;
  for (const ClassDecl& candidate : unit_.classes) {
    if (candidate.name == item.typeName) decl = &candidate;
  }
  if (decl == nullptr) failAt("const class type '" + item.typeName + "' is not declared");
  if (item.values.size() != decl->fields.size()) {
    failAt("const class '" + item.typeName + "' field count mismatch");
  }
  const int words = decl->headerWords + static_cast<int>(decl->fields.size());
  const int allocated = words < 1 ? 1 : words;
  const uint64_t offset = alignUp(data_.size(), 8);
  data_.resize(static_cast<std::size_t>(offset) + static_cast<uint64_t>(allocated) * 8u, 0);
  const std::string name = ".const.class." + std::to_string(index);
  const std::size_t symbol = addSymbol(name, ZbinSymbolBinding::Local, ZbinSectionType::Data,
                                       offset, static_cast<uint64_t>(allocated) * 8u);
  classConstSymbols_.emplace(index, symbol);
  if (decl->headerWords > 0 && decl->id > 0) {
    for (int byte = 0; byte < 8; byte += 1) {
      data_[static_cast<std::size_t>(offset) + static_cast<std::size_t>(byte)] =
          static_cast<uint8_t>((static_cast<uint64_t>(decl->id) >> (byte * 8)) & 0xffu);
    }
  }
  for (std::size_t field = 0; field < decl->fields.size(); field += 1) {
    const uint64_t byteOffset = offset + static_cast<uint64_t>(decl->fields[field].offset / 8);
    writeConstAggregateWord(byteOffset, item.values[field]);
  }
  return symbol;
}

std::size_t Generator::ensureRawPanicBytes(int index) {
  const auto found = rawPanicByString_.find(index);
  if (found != rawPanicByString_.end()) return found->second;
  if (index < 0 || static_cast<std::size_t>(index) >= unit_.strings.size()) {
    failAt("panic string table index is out of range");
  }
  const std::string& text = unit_.strings[static_cast<std::size_t>(index)];
  std::vector<uint32_t> scalars;
  if (!utf8Scalars(text, scalars)) failAt("panic message is not valid UTF-8");
  std::vector<uint8_t> bytes(text.begin(), text.end());
  const uint64_t offset = ro_.size();
  ro_.insert(ro_.end(), bytes.begin(), bytes.end());
  const std::string name = ".ro.panic.bytes." + std::to_string(rawPanicBytesSymbols_.size());
  const std::size_t symbol = addSymbol(name, ZbinSymbolBinding::Local, ZbinSectionType::Ro,
                                       offset, static_cast<uint64_t>(bytes.size()));
  rawPanicBytesSymbols_.push_back(symbol);
  rawPanicByString_.emplace(index, symbol);
  return symbol;
}

void Generator::finalizeData() {
  if (heapPrepared_) {
    const uint64_t heapBase = alignUp(data_.size(), 16);
    data_.resize(static_cast<std::size_t>(heapBase), 0);
    if (symbols_[heapBaseSymbol_].offset != heapBase) symbols_[heapBaseSymbol_].offset = heapBase;
    symbols_[heapBaseSymbol_].size = heapBytes_;
    dataMemorySize_ = heapBase + heapBytes_;
    addDataReloc(heapPtrOffset_, heapBaseSymbol_, 0);
  }
}

std::size_t Generator::requestHelper(const std::string& name) {
  if (name == "__zcp3_alloc") ensureHeap();
  if (name == "__zcp3_mem_alloc" || name == "__zcp3_mem_free") ensureMemoryHeap();
  const auto found = helperSymbols_.find(name);
  if (found != helperSymbols_.end()) {
    helpersWanted_.insert(name);
    return found->second;
  }
  const std::size_t symbol = addSymbol(name, ZbinSymbolBinding::Local, ZbinSectionType::Code, 0, 16);
  helperSymbols_.emplace(name, symbol);
  helpersWanted_.insert(name);
  return symbol;
}

void Generator::addCodeReloc(std::size_t instruction, std::size_t symbol, int64_t addend) {
  PendingReloc pending;
  pending.section = ZbinSectionType::Code;
  pending.offset = static_cast<uint64_t>(instruction) * kZcp3InstructionBytes + 8u;
  pending.symbol = symbol;
  pending.addend = addend;
  pendingRelocs_.push_back(pending);
}

void Generator::addDataReloc(uint64_t offset, std::size_t symbol, int64_t addend) {
  PendingReloc pending;
  pending.section = ZbinSectionType::Data;
  pending.offset = offset;
  pending.symbol = symbol;
  pending.addend = addend;
  pendingRelocs_.push_back(pending);
}

std::size_t Generator::emitSymbolAddress(uint8_t reg, std::size_t symbol, int64_t addend) {
  const std::size_t index = emitConst(reg, 0);
  addCodeReloc(index, symbol, addend);
  return index;
}

void Generator::emitCallReg(uint8_t linkReg, uint8_t targetReg) {
  Zcp3Instruction call{};
  call.opcode = op::kCall;
  call.D = linkReg;
  call.A = targetReg;
  addInst(call);
}

void Generator::emitSymbolCall(uint8_t linkReg, std::size_t symbol, uint8_t targetReg) {
  emitSymbolAddress(targetReg, symbol);
  emitCallReg(linkReg, targetReg);
}

void Generator::emitInvokeWithWords(std::size_t symbol, const std::vector<std::size_t>& wordTemps) {
  emitSymbolAddress(12, symbol);
  emitInvokeWithWords(wordTemps, 12);
}

void Generator::emitInvokeWithWords(const std::vector<std::size_t>& wordTemps, uint8_t targetReg) {
  const std::size_t registerWords = wordTemps.size() < 8 ? wordTemps.size() : 8;
  for (std::size_t index = 0; index < registerWords; index += 1) {
    loadTemp(static_cast<uint8_t>(1 + index), wordTemps[index]);
  }
  const std::size_t extraCount = wordTemps.size() > 8 ? wordTemps.size() - 8 : 0;
  const uint64_t extraBytes = ((static_cast<uint64_t>(extraCount) * 8u + 15u) / 16u) * 16u;
  if (extraCount > 0) {
    emitConst(9, extraBytes);
    emitRegOp(op::kSub, 63, 63, 9);
    for (std::size_t index = 0; index < extraCount; index += 1) {
      const uint64_t offset = extraBytes + tempOffset(wordTemps[8 + index]);
      emitLoad(9, 63, 8, static_cast<int64_t>(offset));
      emitStore(63, 9, 8, static_cast<int64_t>(index) * 8);
    }
  }
  emitCallReg(62, targetReg);
  if (extraCount > 0) {
    emitConst(9, extraBytes);
    emitRegOp(op::kAdd, 63, 63, 9);
  }
}

std::size_t Generator::helperCallSymbol(const std::string& name, uint8_t linkReg) {
  const std::size_t symbol = requestHelper(name);
  emitSymbolCall(linkReg, symbol, 12);
  return symbol;
}

void Generator::emitRetReg(uint8_t reg) {
  Zcp3Instruction jump{};
  jump.opcode = op::kJump;
  jump.A = reg;
  addInst(jump);
}

uint64_t Generator::frameOffset(int slot) const {
  if (slot < 0) failAt("static slot has no frame offset");
  if (!inlineFrames_.empty()) {
    const InlineFrame& frame = inlineFrames_.back();
    if (frame.fn == nullptr || slot >= frame.fn->words) {
      failAt("variable slot " + std::to_string(slot) + " is outside inlined function frame");
    }
    return tempOffset(frame.tempBase + static_cast<std::size_t>(slot));
  }
  if (currentFn_ != nullptr && slot >= currentFn_->words) {
    failAt("variable slot " + std::to_string(slot) + " is outside function frame");
  }
  return 16u + static_cast<uint64_t>(slot) * 8u;
}

uint64_t Generator::tempOffset(std::size_t temp) const {
  return 16u + frameWords_ * 8u + static_cast<uint64_t>(temp) * 8u;
}

int Generator::newLabel() {
  labels_.push_back(LabelInfo{});
  return static_cast<int>(labels_.size()) - 1;
}

void Generator::bindLabel(int label) {
  if (label < 0 || static_cast<std::size_t>(label) >= labels_.size()) {
    failAt("invalid internal label");
  }
  labels_[static_cast<std::size_t>(label)].instruction = code_.size();
  labels_[static_cast<std::size_t>(label)].bound = true;
}

std::size_t Generator::addInst(const Zcp3Instruction& instruction) {
  const std::size_t index = code_.size();
  code_.push_back(instruction);
  sites_.push_back(site_);
  return index;
}

std::size_t Generator::emitConst(uint8_t reg, uint64_t value) {
  Zcp3Instruction inst{};
  inst.opcode = op::kConst;
  inst.D = reg;
  inst.I = value;
  return addInst(inst);
}

std::size_t Generator::emitRegOp(uint16_t opcode, uint8_t d, uint8_t a, uint8_t b) {
  Zcp3Instruction inst{};
  inst.opcode = opcode;
  inst.D = d;
  inst.A = a;
  inst.B = b;
  return addInst(inst);
}

void Generator::emitF32Op(uint64_t subop, uint8_t d, uint8_t a, uint8_t b) {
  Zcp3Instruction inst{};
  inst.opcode = op::kF32Op;
  inst.D = d;
  inst.A = a;
  inst.B = b;
  inst.I = subop;
  addInst(inst);
}

void Generator::emitF128Op(uint64_t subop, uint8_t dPair, uint8_t aPair, uint8_t bPair) {
  if (dPair > 62 || aPair > 62 || bPair > 62) failAt("f128 register pair base exceeds r62");
  Zcp3Instruction inst{};
  inst.opcode = op::kF128Op;
  inst.D = dPair;
  inst.A = aPair;
  inst.B = bPair;
  inst.I = subop;
  addInst(inst);
}

void Generator::emitLoadF128(uint8_t pair, uint8_t addrReg, int64_t offset) {
  if (pair > 62) failAt("f128 register pair base exceeds r62");
  emitLoad(pair, addrReg, 8, offset);
  emitLoad(static_cast<uint8_t>(pair + 1), addrReg, 8, offset + 8);
}

void Generator::emitStoreF128(uint8_t addrReg, uint8_t pair, int64_t offset) {
  if (pair > 62) failAt("f128 register pair base exceeds r62");
  emitStore(addrReg, pair, 8, offset);
  emitStore(addrReg, static_cast<uint8_t>(pair + 1), 8, offset + 8);
}

void Generator::emitConstF128(uint8_t pair, uint64_t lo, uint64_t hi) {
  if (pair > 62) failAt("f128 register pair base exceeds r62");
  emitConst(pair, lo);
  emitConst(static_cast<uint8_t>(pair + 1), hi);
}

void Generator::storeLongDoubleTempFromR0(std::size_t block) {
  const uint64_t offset = tempOffset(block);
  emitLoad(9, 0, 8, 0);
  emitStore(63, 9, 8, static_cast<int64_t>(offset));
  emitLoad(9, 0, 8, 8);
  emitStore(63, 9, 8, static_cast<int64_t>(offset + 8));
}

std::size_t Generator::emitBlockOp(uint16_t opcode, uint8_t d, uint8_t a, uint8_t b,
                                   uint8_t c) {
  Zcp3Instruction inst{};
  inst.opcode = opcode;
  inst.D = d;
  inst.A = a;
  inst.B = b;
  inst.C = c;
  return addInst(inst);
}

std::size_t Generator::emitMov(uint8_t d, uint8_t a) {
  Zcp3Instruction inst{};
  inst.opcode = op::kMov;
  inst.D = d;
  inst.A = a;
  return addInst(inst);
}

std::size_t Generator::emitLoad(uint8_t d, uint8_t base, uint8_t width, int64_t offset) {
  Zcp3Instruction inst{};
  inst.opcode = op::kLoad;
  inst.D = d;
  inst.A = base;
  inst.W = width;
  inst.I = std::bit_cast<uint64_t>(offset);
  return addInst(inst);
}

std::size_t Generator::emitStore(uint8_t base, uint8_t src, uint8_t width, int64_t offset) {
  Zcp3Instruction inst{};
  inst.opcode = op::kStore;
  inst.A = base;
  inst.B = src;
  inst.W = width;
  inst.I = std::bit_cast<uint64_t>(offset);
  return addInst(inst);
}

std::size_t Generator::emitBranch(uint16_t opcode, uint8_t reg, int label) {
  Zcp3Instruction inst{};
  inst.opcode = opcode;
  inst.A = reg;
  const std::size_t index = addInst(inst);
  branches_.push_back(BranchFixup{index, label});
  return index;
}

void Generator::emitJump(int label) {
  emitBranch(op::kJz, kZeroReg, label);
}

void Generator::emitBranchIfZero(uint8_t reg, int label) {
  emitBranch(op::kJz, reg, label);
}

void Generator::emitBranchIfNonZero(uint8_t reg, int label) {
  emitBranch(op::kJnz, reg, label);
}

void Generator::resolveBranches() {
  for (const BranchFixup& fixup : branches_) {
    if (fixup.label < 0 || static_cast<std::size_t>(fixup.label) >= labels_.size() ||
        !labels_[static_cast<std::size_t>(fixup.label)].bound) {
      fail("ZCP3 backend: unbound branch label");
    }
    const std::int64_t target = static_cast<std::int64_t>(labels_[static_cast<std::size_t>(fixup.label)].instruction);
    const std::int64_t from = static_cast<std::int64_t>(fixup.instruction) + 1;
    const std::int64_t delta = target - from;
    if (delta > std::numeric_limits<std::int64_t>::max() / 16 ||
        delta < std::numeric_limits<std::int64_t>::min() / 16) {
      fail("ZCP3 backend: branch offset overflow");
    }
    code_[fixup.instruction].I = std::bit_cast<uint64_t>(delta * 16);
  }
}

std::size_t Generator::reserveTemp() {
  const std::size_t index = nextTemp_;
  nextTemp_ += 1;
  if (nextTemp_ > maxTemp_) maxTemp_ = nextTemp_;
  return index;
}

std::size_t Generator::reserveTempBlock(std::size_t count) {
  const std::size_t first = nextTemp_;
  for (std::size_t index = 0; index < count; index += 1) reserveTemp();
  return first;
}

void Generator::storeTemp(std::size_t temp, uint8_t reg) {
  emitStore(63, reg, 8, static_cast<int64_t>(tempOffset(temp)));
}

void Generator::loadTemp(uint8_t reg, std::size_t temp) {
  emitLoad(reg, 63, 8, static_cast<int64_t>(tempOffset(temp)));
}

void Generator::storeSlot(int slot, uint8_t reg) {
  if (slot < 0) failAt("static variable requires an address store");
  emitStore(63, reg, 8, static_cast<int64_t>(frameOffset(slot)));
}

void Generator::loadSlot(uint8_t reg, int slot) {
  if (slot < 0) failAt("static variable requires an address load");
  emitLoad(reg, 63, 8, static_cast<int64_t>(frameOffset(slot)));
}

bool Generator::isOutRefSlot(int slot) const {
  const auto found = slotModes_.find(slot);
  return found != slotModes_.end() && found->second != ParamMode::None;
}

bool Generator::aggregateType(TypeKind type) const {
  return type == TypeKind::Struct || type == TypeKind::Union || type == TypeKind::Span ||
         type == TypeKind::Closure || type == TypeKind::LongDouble ||
         type == TypeKind::FixedArray || type == TypeKind::Vector;
}

bool Generator::supportedValueType(TypeKind type) const {
  switch (type) {
    case TypeKind::Byte:
    case TypeKind::Short:
    case TypeKind::Int:
    case TypeKind::Long:
    case TypeKind::UShort:
    case TypeKind::UInt:
    case TypeKind::ULong:
    case TypeKind::Float:
    case TypeKind::Double:
    case TypeKind::Float32:
    case TypeKind::LongDouble:
    case TypeKind::Boolean:
    case TypeKind::Char:
    case TypeKind::Ptr:
    case TypeKind::Interface:
    case TypeKind::Undefined:
    case TypeKind::None:
    case TypeKind::String:
    case TypeKind::Array:
    case TypeKind::List:
    case TypeKind::Set:
    case TypeKind::Map:
    case TypeKind::Fn:
    case TypeKind::Fixed:
      return true;
    default:
      return false;
  }
}

bool Generator::floatingType(TypeKind type) const {
  return type == TypeKind::Float || type == TypeKind::Double || type == TypeKind::Float32;
}

bool Generator::longDoubleType(TypeKind type) const {
  return type == TypeKind::LongDouble;
}

int Generator::layoutValueBytes(TypeKind type, const std::string& typeName) const {
  if (type == TypeKind::FixedArray) return fixedArrayWords(typeName) * 8;
  if (type == TypeKind::Vector) return vectorWordsOf(typeName) * 8;
  if (type == TypeKind::Fixed) return 8;
  if (type == TypeKind::Closure) return 16;
  if (type == TypeKind::LongDouble) return 16;
  if (type == TypeKind::Struct) {
    const int bits = packedBits(typeName);
    if (bits > 0) return (bits + 7) / 8;
    return structWords(typeName) * 8;
  }
  if (type == TypeKind::Union) {
    const int bits = unionBits(typeName);
    if (bits > 0) return (bits + 7) / 8;
    return unionWords(typeName) * 8;
  }
  switch (type) {
    case TypeKind::Byte:
    case TypeKind::Boolean:
      return 1;
    case TypeKind::Short:
    case TypeKind::UShort:
      return 2;
    case TypeKind::Int:
    case TypeKind::Char:
    case TypeKind::UInt:
    case TypeKind::Float32:
      return 4;
    case TypeKind::Long:
    case TypeKind::ULong:
    case TypeKind::Float:
    case TypeKind::Double:
    case TypeKind::Ptr:
    case TypeKind::Fn:
      return 8;
    default:
      failAt("type has no stable value byte width");
  }
}

namespace {
TypeKind fixedElementKind(const Unit& unit, const std::string& desc) {
  std::string elem;
  long long count = 0;
  if (splitFixedArrayText(desc, elem, count)) return TypeKind::FixedArray;
  {
    int frac = 0;
    if (splitFixedTypeText(desc, frac)) return TypeKind::Fixed;
    std::string velem;
    long long vcount = 0;
    if (splitVectorTypeText(desc, velem, vcount)) return TypeKind::Vector;
  }
  if (!desc.empty() && desc.back() == '*') return TypeKind::Ptr;
  if (desc == "byte") return TypeKind::Byte;
  if (desc == "short") return TypeKind::Short;
  if (desc == "int") return TypeKind::Int;
  if (desc == "long" || desc == "isize") return TypeKind::Long;
  if (desc == "ushort") return TypeKind::UShort;
  if (desc == "uint") return TypeKind::UInt;
  if (desc == "ulong" || desc == "usize") return TypeKind::ULong;
  if (desc == "float") return TypeKind::Float;
  if (desc == "double") return TypeKind::Double;
  if (desc == "float32") return TypeKind::Float32;
  if (desc == "long double") return TypeKind::LongDouble;
  if (desc == "boolean") return TypeKind::Boolean;
  if (desc == "char") return TypeKind::Char;
  for (const EnumDecl& decl : unit.enums) if (decl.name == desc) return decl.underlying;
  for (const StructDecl& decl : unit.structs) if (decl.name == desc) return TypeKind::Struct;
  for (const UnionDecl& decl : unit.unions) if (decl.name == desc) return TypeKind::Union;
  for (const ClassDecl& decl : unit.classes) if (decl.name == desc) return TypeKind::Ptr;
  return TypeKind::None;
}
}  // namespace

int Generator::fixedArrayWords(const std::string& typeName) const {
  std::string elem;
  long long count = 0;
  if (!splitFixedArrayText(typeName, elem, count)) failAt("fixed array type is malformed: " + typeName);
  const TypeKind elemKind = fixedElementKind(unit_, elem);
  if (elemKind == TypeKind::None) failAt("fixed array element type has no stable byte width: " + elem);
  const int stride = layoutValueBytes(elemKind, elem);
  if (stride <= 0) failAt("fixed array element has no stable byte width");
  if (count > 0 && static_cast<long long>(stride) > 9223372036854775807LL / count) {
    failAt("fixed array byte size overflows");
  }
  const long long total = count * stride;
  const long long words = (total + 7) / 8;
  if (words < 1 || words > 2147483647LL) failAt("fixed array size exceeds compiler limit");
  return static_cast<int>(words);
}

long long Generator::fixedArrayLength(const std::string& typeName) const {
  std::string elem;
  long long count = 0;
  if (!splitFixedArrayText(typeName, elem, count)) failAt("fixed array type is malformed: " + typeName);
  return count;
}

int Generator::elementBytes(TypeKind type, const std::string& typeName) const {
  return layoutValueBytes(type, typeName);
}

int Generator::arrayStride(const std::string& typeName, bool& aggregate) const {
  if (closureTypeText(typeName)) {
    aggregate = true;
    return 16;
  }
  if (typeName == "long double") {
    aggregate = true;
    return 16;
  }
  {
    std::string elem;
    long long count = 0;
    if (splitFixedArrayText(typeName, elem, count)) {
      aggregate = true;
      return fixedArrayWords(typeName) * 8;
    }
    std::string velem;
    long long vcount = 0;
    if (splitVectorTypeText(typeName, velem, vcount)) {
      aggregate = true;
      return vectorWordsOf(typeName) * 8;
    }
  }
  for (const StructDecl& decl : unit_.structs) {
    if (decl.name != typeName) continue;
    aggregate = true;
    const int bits = decl.packed ? decl.bits : 0;
    if (bits > 0) return (bits + 7) / 8;
    const int words = decl.words > 0 ? decl.words : (decl.fields.empty() ? 1 : static_cast<int>(decl.fields.size()));
    return words * 8;
  }
  for (const UnionDecl& decl : unit_.unions) {
    if (decl.name != typeName) continue;
    aggregate = true;
    if (decl.bits > 0) return (decl.bits + 7) / 8;
    return (decl.words > 0 ? decl.words : 1) * 8;
  }
  aggregate = false;
  return 8;
}

int Generator::structWords(const std::string& name) const {
  for (const StructDecl& decl : unit_.structs) {
    if (decl.name != name) continue;
    if (decl.words > 0) return decl.words;
    return static_cast<int>(decl.fields.size() < 1 ? 1 : decl.fields.size());
  }
  failAt("unknown struct type '" + name + "'");
}

int Generator::unionWords(const std::string& name) const {
  for (const UnionDecl& decl : unit_.unions) {
    if (decl.name == name) return decl.words > 0 ? decl.words : 1;
  }
  failAt("unknown union type '" + name + "'");
}

int Generator::packedBits(const std::string& name) const {
  for (const StructDecl& decl : unit_.structs) {
    if (decl.name == name) return decl.packed ? decl.bits : 0;
  }
  return 0;
}

int Generator::unionBits(const std::string& name) const {
  for (const UnionDecl& decl : unit_.unions) {
    if (decl.name == name) return decl.bits;
  }
  return 0;
}

int Generator::valueWords(TypeKind type, const std::string& typeName) const {
  if (type == TypeKind::Struct) return structWords(typeName);
  if (type == TypeKind::Union) return unionWords(typeName);
  if (type == TypeKind::FixedArray) return fixedArrayWords(typeName);
  if (type == TypeKind::Vector) return vectorWordsOf(typeName);
  if (type == TypeKind::Span || type == TypeKind::Closure || type == TypeKind::LongDouble) return 2;
  return 1;
}

int Generator::aggregateTypeBytes(TypeKind type, const std::string& typeName) const {
  if (type == TypeKind::Closure) return 16;
  if (type == TypeKind::LongDouble) return 16;
  if (type == TypeKind::FixedArray) return fixedArrayWords(typeName) * 8;
  if (type == TypeKind::Vector) return vectorWordsOf(typeName) * 8;
  if (type == TypeKind::Struct) {
    const int bits = packedBits(typeName);
    if (bits > 0) return (bits + 7) / 8;
    return structWords(typeName) * 8;
  }
  if (type == TypeKind::Union) {
    const int bits = unionBits(typeName);
    if (bits > 0) return (bits + 7) / 8;
    return unionWords(typeName) * 8;
  }
  if (type == TypeKind::Span) return 16;
  return 0;
}

bool Generator::supportedType(TypeKind type, const std::string& typeName) const {
  if (type == TypeKind::Void) return true;
  if (type == TypeKind::LongDouble) return true;
  if (aggregateType(type)) {
    if (type == TypeKind::Struct) return !typeName.empty() && structWords(typeName) > 0;
    if (type == TypeKind::Union) return !typeName.empty() && unionWords(typeName) > 0;
    return !typeName.empty();
  }
  return supportedValueType(type);
}

bool Generator::supportedType(TypeKind type) const {
  return type == TypeKind::Void || supportedValueType(type);
}

int Generator::aggregateBytes(const Expr& expr) const {
  if (expr.type == TypeKind::Closure) return 16;
  if (expr.type == TypeKind::LongDouble) return 16;
  if (expr.type == TypeKind::FixedArray) return fixedArrayWords(expr.typeName) * 8;
  if (expr.type == TypeKind::Vector) return vectorWordsOf(expr.typeName) * 8;
  if (expr.type == TypeKind::Struct) {
    const int bits = packedBits(expr.typeName);
    if (bits > 0) return (bits + 7) / 8;
    return structWords(expr.typeName) * 8;
  }
  if (expr.type == TypeKind::Union) {
    const int bits = unionBits(expr.typeName);
    if (bits > 0) return (bits + 7) / 8;
    return unionWords(expr.typeName) * 8;
  }
  if (expr.type == TypeKind::Span) return 16;
  return 0;
}

int Generator::aggregateBytes(const Stmt& stmt) const {
  if (stmt.type == TypeKind::Closure) return 16;
  if (stmt.type == TypeKind::LongDouble) return 16;
  if (stmt.type == TypeKind::FixedArray) {
    return (stmt.words > 0 ? stmt.words : fixedArrayWords(stmt.typeName)) * 8;
  }
  if (stmt.type == TypeKind::Vector) {
    return (stmt.words > 0 ? stmt.words : vectorWordsOf(stmt.typeName)) * 8;
  }
  if (stmt.type == TypeKind::Struct) {
    const int bits = packedBits(stmt.typeName);
    if (bits > 0) return (bits + 7) / 8;
    const int words = stmt.words > 0 ? stmt.words : structWords(stmt.typeName);
    return words * 8;
  }
  if (stmt.type == TypeKind::Union) {
    const int bits = unionBits(stmt.typeName);
    if (bits > 0) return (bits + 7) / 8;
    const int words = stmt.words > 0 ? stmt.words : unionWords(stmt.typeName);
    return words * 8;
  }
  if (stmt.type == TypeKind::Span) return 16;
  return 0;
}

int Generator::spanStrideBytes(TypeKind elem, const std::string& elemName) const {
  return layoutValueBytes(elem, elemName);
}

bool Generator::signedType(TypeKind type) const {
  return type == TypeKind::Long || type == TypeKind::Int || type == TypeKind::Short
    || type == TypeKind::Fixed;
}

uint8_t Generator::typeWidth(TypeKind type) const {
  switch (type) {
    case TypeKind::Byte:
    case TypeKind::Boolean:
      return 1;
    case TypeKind::Short:
    case TypeKind::UShort:
      return 2;
    case TypeKind::Int:
    case TypeKind::Char:
    case TypeKind::UInt:
      return 4;
    case TypeKind::Float32:
      return 4;
    case TypeKind::Long:
    case TypeKind::ULong:
    case TypeKind::Float:
    case TypeKind::Double:
    case TypeKind::Ptr:
    case TypeKind::Undefined:
    case TypeKind::None:
    case TypeKind::String:
    case TypeKind::Array:
    case TypeKind::List:
    case TypeKind::Set:
    case TypeKind::Map:
    case TypeKind::Interface:
    case TypeKind::Fn:
    case TypeKind::Closure:
    case TypeKind::Fixed:
      return 8;
    default:
      failAt("type has no scalar width");
  }
}

void Generator::emitTruth() {
  emitRegOp(op::kUlt, 0, kZeroReg, 0);
}

void Generator::emitFloatTruth() {
  emitConst(9, 0x7fffffffffffffffULL);
  emitRegOp(op::kAnd, 0, 0, 9);
  emitRegOp(op::kUlt, 0, kZeroReg, 0);
}

void Generator::emitFloat32Truth() {
  emitConst(9, 0x7fffffffu);
  emitRegOp(op::kAnd, 0, 0, 9);
  emitRegOp(op::kUlt, 0, kZeroReg, 0);
}

void Generator::emitLongDoubleTruthFromR0() {
  emitLoad(9, 0, 8, 0);
  emitLoad(10, 0, 8, 8);
  emitConst(11, 0x7fffffffffffffffULL);
  emitRegOp(op::kAnd, 10, 10, 11);
  emitRegOp(op::kOr, 0, 9, 10);
  emitRegOp(op::kUlt, 0, kZeroReg, 0);
}

void Generator::emitConditionValue(TypeKind type) {
  if (type == TypeKind::LongDouble) emitLongDoubleTruthFromR0();
  else if (type == TypeKind::Float32) emitFloat32Truth();
  else if (floatingType(type)) emitFloatTruth();
}

void Generator::emitInvertTruth() {
  emitRegOp(op::kEq, 0, 0, kZeroReg);
}

void Generator::normalizeType(TypeKind type) {
  switch (type) {
    case TypeKind::Byte:
      emitConst(9, 56);
      emitRegOp(op::kShl, 0, 0, 9);
      emitRegOp(op::kShr, 0, 0, 9);
      return;
    case TypeKind::Boolean:
      emitTruth();
      return;
    case TypeKind::Short:
      emitConst(9, 48);
      emitRegOp(op::kShl, 0, 0, 9);
      emitRegOp(op::kSar, 0, 0, 9);
      return;
    case TypeKind::Int:
      emitConst(9, 32);
      emitRegOp(op::kShl, 0, 0, 9);
      emitRegOp(op::kSar, 0, 0, 9);
      return;
    case TypeKind::UShort:
      emitConst(9, 48);
      emitRegOp(op::kShl, 0, 0, 9);
      emitRegOp(op::kShr, 0, 0, 9);
      return;
    case TypeKind::UInt:
      emitConst(9, 32);
      emitRegOp(op::kShl, 0, 0, 9);
      emitRegOp(op::kShr, 0, 0, 9);
      return;
    case TypeKind::Char:
      emitConst(9, 32);
      emitRegOp(op::kShl, 0, 0, 9);
      emitRegOp(op::kShr, 0, 0, 9);
      return;
    case TypeKind::Float32:
      emitConst(9, 0xffffffffULL);
      emitRegOp(op::kAnd, 0, 0, 9);
      return;
    default:
      return;
  }
}

void Generator::emitScalarToLongDoubleTemp(TypeKind from) {
  // Input scalar in r0. Convert to binary128 pair and leave a block address in r0.
  const std::size_t temp = reserveTempBlock(2);
  uint64_t subop = op::kFloatFromI64;
  if (from == TypeKind::Float32) subop = op::kFloatFromF32;
  else if (from == TypeKind::Float || from == TypeKind::Double) subop = op::kFloatFromF64;
  else if (from == TypeKind::ULong || isUnsigned(from)) subop = op::kFloatFromU64;
  else if (from == TypeKind::Byte || from == TypeKind::Short || from == TypeKind::Int
    || from == TypeKind::Long || from == TypeKind::Char || from == TypeKind::Boolean) {
    subop = op::kFloatFromI64;
  } else {
    failAt("cannot convert this scalar to long double");
  }
  emitF128Op(subop, 24, 0, 0);
  const uint64_t offset = tempOffset(temp);
  emitStore(63, 24, 8, static_cast<int64_t>(offset));
  emitStore(63, 25, 8, static_cast<int64_t>(offset + 8));
  emitMov(0, 63);
  if (offset != 0) {
    emitConst(9, offset);
    emitRegOp(op::kAdd, 0, 0, 9);
  }
}

void Generator::emitLongDoubleToScalar(TypeKind to) {
  // Input binary128 block address in r0. Leave scalar result in r0.
  if (to == TypeKind::LongDouble) return;
  if (to == TypeKind::Boolean) {
    emitLongDoubleTruthFromR0();
    return;
  }
  emitLoadF128(20, 0, 0);
  if (to == TypeKind::Float32) {
    emitF128Op(op::kFloatToF32, 24, 20, 0);
    emitMov(0, 24);
    normalizeType(TypeKind::Float32);
    return;
  }
  if (to == TypeKind::Float || to == TypeKind::Double) {
    emitF128Op(op::kFloatToF64, 24, 20, 0);
    emitMov(0, 24);
    return;
  }
  const uint64_t subop = isUnsigned(to) ? op::kFloatToU64 : op::kFloatToI64;
  emitF128Op(subop, 24, 20, 0);
  emitMov(0, 24);
  normalizeType(to);
}

void Generator::emitConvertValue(TypeKind from, TypeKind to) {
  if (to == TypeKind::Void) return;
  if (to == TypeKind::LongDouble) {
    if (from == TypeKind::LongDouble) return;
    emitScalarToLongDoubleTemp(from);
    return;
  }
  if (from == TypeKind::LongDouble) {
    emitLongDoubleToScalar(to);
    return;
  }
  if (from == TypeKind::Float32) {
    if (to == TypeKind::Float32) { normalizeType(to); return; }
    if (to == TypeKind::Float || to == TypeKind::Double) {
      emitF32Op(op::kFloatToF64, 0, 0, 0);
      return;
    }
    if (to == TypeKind::Boolean) { emitFloat32Truth(); return; }
    const uint64_t subop = isUnsigned(to) ? op::kFloatToU64 : op::kFloatToI64;
    emitF32Op(subop, 0, 0, 0);
    normalizeType(to);
    return;
  }
  if (from == TypeKind::Float || from == TypeKind::Double) {
    if (to == TypeKind::Float32) {
      emitF32Op(op::kFloatFromF64, 0, 0, 0);
      normalizeType(TypeKind::Float32);
      return;
    }
    if (to == TypeKind::Float || to == TypeKind::Double) { normalizeType(to); return; }
    if (to == TypeKind::Boolean) { emitFloatTruth(); return; }
    emitRegOp(op::kFtoi, 0, 0, 0);
    normalizeType(to);
    return;
  }
  if (to == TypeKind::Float32) {
    if (from == TypeKind::ULong || isUnsigned(from)) emitF32Op(op::kFloatFromU64, 0, 0, 0);
    else emitF32Op(op::kFloatFromI64, 0, 0, 0);
    normalizeType(TypeKind::Float32);
    return;
  }
  if (to == TypeKind::Float || to == TypeKind::Double) {
    if (from == TypeKind::ULong) {
      const int fast = newLabel();
      const int done = newLabel();
      emitConst(9, 0x8000000000000000ULL);
      emitRegOp(op::kUlt, 10, 0, 9);
      emitBranchIfNonZero(10, fast);
      emitConst(11, 1);
      emitRegOp(op::kAnd, 12, 0, 11);
      emitRegOp(op::kShr, 0, 0, 11);
      emitRegOp(op::kItof, 0, 0, 0);
      emitRegOp(op::kFadd, 0, 0, 0);
      emitRegOp(op::kItof, 12, 12, 0);
      emitRegOp(op::kFadd, 0, 0, 12);
      emitJump(done);
      bindLabel(fast);
      emitRegOp(op::kItof, 0, 0, 0);
      bindLabel(done);
      return;
    }
    emitRegOp(op::kItof, 0, 0, 0);
    return;
  }
  normalizeType(to);
}

void Generator::narrowArithmetic(TypeKind type) {
  if (type == TypeKind::Byte) normalizeType(TypeKind::Byte);
  else if (type == TypeKind::Boolean) normalizeType(TypeKind::Boolean);
  else if (type == TypeKind::UShort || type == TypeKind::UInt) normalizeType(type);
}

void Generator::emitLoadValue(TypeKind type) {
  emitLoad(0, 0, typeWidth(type), 0);
  normalizeType(type);
}

void Generator::emitStoreValue(TypeKind type) {
  emitStore(0, 9, typeWidth(type), 0);
}

void Generator::emitEpilogue() {
  if (!inlineFrames_.empty()) failAt("inlined return used function epilogue");
  emitLoad(62, 63, 8, 0);
  const std::size_t frameConst = emitConst(30, 0);
  frameConsts_.push_back(frameConst);
  emitRegOp(op::kAdd, 63, 63, 30);
  if (currentFn_ != nullptr && currentFn_->name == "main") {
    Zcp3Instruction halt{};
    halt.opcode = op::kHalt;
    addInst(halt);
    return;
  }
  emitRetReg(62);
}

void Generator::emitCopyBytes(uint8_t dstReg, uint8_t srcReg, uint64_t bytes) {
  if (bytes == 0) return;
  emitConst(13, bytes);
  emitBlockOp(op::kMove, 0, dstReg, srcReg, 13);
}

void Generator::emitZeroBytes(uint8_t dstReg, uint64_t bytes) {
  if (bytes == 0) return;
  emitConst(13, bytes);
  emitConst(14, 0);
  emitBlockOp(op::kRepeat, 0, dstReg, 14, 13);
}

void Generator::emitHaltMinusOne() {
  emitConst(0, static_cast<uint64_t>(-1));
  Zcp3Instruction halt{};
  halt.opcode = op::kHalt;
  addInst(halt);
}

void Generator::emitCheckNotNull(uint8_t reg) {
  const int ok = newLabel();
  const int bad = newLabel();
  emitBranchIfNonZero(reg, ok);
  emitJump(bad);
  bindLabel(bad);
  emitHaltMinusOne();
  bindLabel(ok);
}

void Generator::emitBoundsCheck(uint8_t indexReg, uint8_t lengthReg) {
  const int bad = newLabel();
  const int done = newLabel();
  emitConst(15, 0);
  emitRegOp(op::kLt, 16, indexReg, 15);
  emitBranchIfNonZero(16, bad);
  emitRegOp(op::kUlt, 16, indexReg, lengthReg);
  emitBranchIfZero(16, bad);
  emitJump(done);
  bindLabel(bad);
  emitHaltMinusOne();
  bindLabel(done);
}

void Generator::emitBoundsRoute(uint8_t indexReg, uint8_t lengthReg) {
  const int bad = newLabel();
  const int ok = newLabel();
  emitConst(13, 0);
  emitRegOp(op::kLt, 14, indexReg, 13);
  emitBranchIfNonZero(14, bad);
  emitRegOp(op::kUlt, 14, indexReg, lengthReg);
  emitBranchIfNonZero(14, ok);
  bindLabel(bad);
  emitConst(1, 1);
  emitConst(2, 0);
  helperCallSymbol("__zcp3_fail_make");
  emitFailureRoute(true);
  bindLabel(ok);
}

void Generator::emitHelper(const std::string& name) {
  if (!helperSymbols_.count(name)) fail("ZCP3 backend: unknown runtime helper " + name);
  const std::size_t start = code_.size();
  helperMode_ = true;
  currentFn_ = nullptr;
  currentFunction_ = name;
  currentFile_.clear();
  site_ = DebugSite{};
  if (name == "__zcp3_alloc") emitHelperAlloc();
  else if (name == "__zcp3_mem_alloc") emitHelperMemAlloc();
  else if (name == "__zcp3_mem_free") emitHelperMemFree();
  else if (name == "__zcp3_str_eq") emitHelperStrEq();
  else if (name == "__zcp3_str_at") emitHelperStrAt();
  else if (name == "__zcp3_char_box") emitHelperCharBox();
  else if (name == "__zcp3_str_concat") emitHelperStrConcat();
  else if (name == "__zcp3_str_sub") emitHelperStrSub();
  else if (name == "__zcp3_panic") emitHelperPanic();
  else if (name == "__zcp3_scanv_check") emitHelperScanvCheck();
  else if (name == "__zcp3_scanv_safe") emitHelperScanvSafe();
  else if (name == "__zcp3_transcode_guard_utf8") emitHelperTranscodeGuardUtf8();
  else if (name == "__zcp3_transcode_guard_u32") emitHelperTranscodeGuardU32();
  else if (name == "__zcp3_fail_make") emitHelperFailMake();
  else if (name == "__zcp3_fail_wrap") emitHelperFailWrap();
  else if (name == "__zcp3_fcmp") emitHelperFcmp();
  else if (name == "__zcp3_fmod") emitHelperFmod();
  else if (name == "__zcp3_fixed_mul") emitHelperFixedMul();
  else if (name == "__zcp3_fixed_div") emitHelperFixedDiv();
  else if (name == "__zcp3_fixed_rescale") emitHelperFixedRescale();
  else if (name == "__zcp3_fixed_from_f64") emitHelperFixedFromF64();
  else if (name == "__zcp3_fixed_from_f128") emitHelperFixedFromF128();
  else if (name == "__zcp3_list_push") emitHelperListPush();
  else if (name == "__zcp3_map_put") emitHelperMapPut();
  else if (name == "__zcp3_map_get") emitHelperMapGet();
  else if (name == "__zcp3_map_remove") emitHelperMapRemove();
  else if (name == "__zcp3_set_add") emitHelperSetAdd();
  else if (name == "__zcp3_set_has") emitHelperSetHas();
  else if (name == "__zcp3_set_remove") emitHelperSetRemove();
  else if (name == "__zcp3_legacy_scan") emitHelperLegacyScan();
  else if (name == "__zcp3_spread_expand") emitHelperSpreadExpand();
  else if (name == "__zcp3_key_eq") emitHelperKeyEq();
  else if (name == "__zcp3_text_from") emitHelperTextFrom();
  else if (name == "__zcp3_utf8_string") emitHelperUtf8String();
  else if (name == "__zcp3_main_args") emitHelperMainArgs();
  else fail("ZCP3 backend: unknown runtime helper " + name);
  const std::size_t end = code_.size();
  if (end <= start) fail("ZCP3 backend: empty runtime helper " + name);
  const std::size_t symbol = helperSymbols_[name];
  symbols_[symbol].offset = static_cast<uint64_t>(start) * kZcp3InstructionBytes;
  symbols_[symbol].size = static_cast<uint64_t>(end - start) * kZcp3InstructionBytes;
  helperMode_ = false;
  currentFunction_.clear();
}

void Generator::emitHelpers() {
  for (;;) {
    std::string next;
    for (const std::string& name : helpersWanted_) {
      if (!helpersEmitted_.count(name)) {
        next = name;
        break;
      }
    }
    if (next.empty()) break;
    emitHelper(next);
    helpersEmitted_.insert(next);
  }
}

void Generator::emitHelperAlloc() {
  // r1 = byte count -> r0 = pointer; halts with r0 = -1 when the 1 MiB heap is exhausted.
  emitConst(9, 7);
  emitRegOp(op::kAdd, 1, 1, 9);
  emitConst(9, static_cast<uint64_t>(-8));
  emitRegOp(op::kAnd, 1, 1, 9);
  emitSymbolAddress(9, heapPtrSymbol_);
  emitLoad(10, 9, 8, 0);
  emitRegOp(op::kAdd, 11, 10, 1);
  emitSymbolAddress(12, heapBaseSymbol_, static_cast<int64_t>(heapBytes_));
  emitRegOp(op::kUlt, 13, 12, 11);
  const int oom = newLabel();
  emitBranchIfNonZero(13, oom);
  emitStore(9, 11, 8, 0);
  emitMov(0, 10);
  emitRetReg(62);
  bindLabel(oom);
  emitHaltMinusOne();
}

void Generator::emitHelperStrEq() {
  // r1, r2 = string references -> r0 = 1 when equal by scalar content, else 0.
  emitMov(20, 1);
  emitMov(21, 2);
  const int sameRef = newLabel();
  const int retOne = newLabel();
  const int retZero = newLabel();
  const int slow = newLabel();
  const int loop = newLabel();
  const int loopDone = newLabel();
  emitRegOp(op::kEq, 0, 20, 21);
  emitBranchIfNonZero(0, retOne);
  emitConst(9, 0);
  emitRegOp(op::kEq, 10, 20, 9);
  emitBranchIfNonZero(10, retZero);
  emitRegOp(op::kEq, 10, 21, 9);
  emitBranchIfNonZero(10, retZero);
  emitLoad(22, 20, 8, 0);
  emitLoad(23, 21, 8, 0);
  emitRegOp(op::kEq, 10, 22, 23);
  emitBranchIfZero(10, retZero);
  emitRegOp(op::kEq, 10, 22, 9);
  emitBranchIfNonZero(10, retOne);
  emitConst(24, kCompareFastScalars);
  emitRegOp(op::kUlt, 25, 24, 22);
  emitBranchIfNonZero(25, slow);
  emitConst(9, 8);
  emitRegOp(op::kAdd, 25, 20, 9);
  emitRegOp(op::kAdd, 26, 21, 9);
  emitConst(9, 4);
  emitRegOp(op::kMul, 27, 22, 9);
  emitBlockOp(op::kCompare, 0, 25, 26, 27);
  emitConst(9, 0);
  emitRegOp(op::kEq, 0, 0, 9);
  emitRetReg(62);
  bindLabel(sameRef);
  bindLabel(retOne);
  emitConst(0, 1);
  emitRetReg(62);
  bindLabel(retZero);
  emitConst(0, 0);
  emitRetReg(62);
  bindLabel(slow);
  emitConst(9, 8);
  emitRegOp(op::kAdd, 25, 20, 9);
  emitRegOp(op::kAdd, 26, 21, 9);
  emitConst(24, 0);
  bindLabel(loop);
  emitRegOp(op::kUlt, 10, 24, 22);
  emitBranchIfZero(10, loopDone);
  emitLoad(11, 25, 4, 0);
  emitLoad(12, 26, 4, 0);
  emitRegOp(op::kEq, 10, 11, 12);
  emitBranchIfZero(10, retZero);
  emitConst(9, 4);
  emitRegOp(op::kAdd, 25, 25, 9);
  emitRegOp(op::kAdd, 26, 26, 9);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 24, 24, 9);
  emitJump(loop);
  bindLabel(loopDone);
  emitConst(0, 1);
  emitRetReg(62);
}

void Generator::emitHelperStrAt() {
  // r1 = string, r2 = scalar index -> r0 = char; halts with r0 = -1 on null/out of range.
  emitMov(20, 1);
  emitMov(21, 2);
  const int oob = newLabel();
  const int ok = newLabel();
  emitConst(9, 0);
  emitRegOp(op::kEq, 10, 20, 9);
  emitBranchIfNonZero(10, oob);
  emitLoad(22, 20, 8, 0);
  emitRegOp(op::kLt, 10, 21, 9);
  emitBranchIfNonZero(10, oob);
  emitRegOp(op::kUlt, 10, 21, 22);
  emitBranchIfZero(10, oob);
  emitConst(9, 8);
  emitRegOp(op::kAdd, 23, 20, 9);
  emitConst(9, 4);
  emitRegOp(op::kMul, 24, 21, 9);
  emitRegOp(op::kAdd, 23, 23, 24);
  emitLoad(0, 23, 4, 0);
  emitRetReg(62);
  bindLabel(oob);
  emitHaltMinusOne();
  (void)ok;
}

void Generator::emitHelperCharBox() {
  // r1 = scalar code -> r0 = one-scalar heap string.
  emitMov(28, 62);
  emitMov(20, 1);
  emitConst(1, 16);
  const std::size_t alloc = requestHelper("__zcp3_alloc");
  emitSymbolCall(62, alloc, 12);
  emitConst(9, 1);
  emitStore(0, 9, 8, 0);
  emitStore(0, 20, 4, 8);
  emitRetReg(28);
}

void Generator::emitHelperStrConcat() {
  emitMov(28, 62);
  emitMov(20, 1);
  emitMov(21, 2);
  const int bad = newLabel();
  const int proceed = newLabel();
  emitConst(9, 0);
  emitRegOp(op::kEq, 10, 20, 9);
  emitBranchIfNonZero(10, bad);
  emitRegOp(op::kEq, 10, 21, 9);
  emitBranchIfZero(10, proceed);
  bindLabel(bad);
  emitHaltMinusOne();
  bindLabel(proceed);
  emitLoad(22, 20, 8, 0);
  emitLoad(23, 21, 8, 0);
  emitRegOp(op::kAdd, 24, 22, 23);
  emitConst(9, 4);
  emitRegOp(op::kMul, 25, 24, 9);
  emitConst(9, 8);
  emitRegOp(op::kAdd, 25, 25, 9);
  emitMov(1, 25);
  const std::size_t alloc = requestHelper("__zcp3_alloc");
  emitSymbolCall(62, alloc, 12);
  emitMov(26, 0);
  emitStore(26, 24, 8, 0);
  emitConst(9, 8);
  emitRegOp(op::kAdd, 27, 20, 9);  // src A payload
  emitRegOp(op::kAdd, 10, 26, 9);  // dst payload
  emitConst(9, 4);
  emitRegOp(op::kMul, 11, 22, 9);
  emitBlockOp(op::kMove, 0, 10, 27, 11);
  emitConst(9, 8);
  emitRegOp(op::kAdd, 27, 21, 9);  // src B payload
  emitRegOp(op::kAdd, 10, 26, 9);  // dst base+8
  emitConst(9, 4);
  emitRegOp(op::kMul, 11, 22, 9);
  emitRegOp(op::kAdd, 10, 10, 11);
  emitRegOp(op::kMul, 11, 23, 9);
  emitBlockOp(op::kMove, 0, 10, 27, 11);
  emitMov(0, 26);
  emitRetReg(28);
}

void Generator::emitHelperStrSub() {
  emitMov(28, 62);
  emitMov(20, 1);
  emitMov(21, 2);
  emitMov(22, 3);
  const int bad = newLabel();
  const int proceed = newLabel();
  emitConst(9, 0);
  emitRegOp(op::kEq, 10, 20, 9);
  emitBranchIfNonZero(10, bad);
  emitLoad(23, 20, 8, 0);
  emitRegOp(op::kLt, 10, 21, 9);
  emitBranchIfNonZero(10, bad);
  emitRegOp(op::kLt, 10, 22, 9);
  emitBranchIfNonZero(10, bad);
  emitRegOp(op::kUlt, 10, 23, 21);
  emitBranchIfNonZero(10, bad);
  emitRegOp(op::kSub, 24, 23, 21);
  emitRegOp(op::kUlt, 10, 24, 22);
  emitBranchIfNonZero(10, bad);
  emitJump(proceed);
  bindLabel(bad);
  emitHaltMinusOne();
  bindLabel(proceed);
  emitConst(9, 4);
  emitRegOp(op::kMul, 25, 22, 9);
  emitConst(9, 8);
  emitRegOp(op::kAdd, 25, 25, 9);
  emitMov(1, 25);
  const std::size_t alloc = requestHelper("__zcp3_alloc");
  emitSymbolCall(62, alloc, 12);
  emitMov(26, 0);
  emitStore(26, 22, 8, 0);
  emitConst(9, 8);
  emitRegOp(op::kAdd, 27, 20, 9);
  emitConst(10, 4);
  emitRegOp(op::kMul, 10, 21, 10);
  emitRegOp(op::kAdd, 27, 27, 10);
  emitConst(9, 8);
  emitRegOp(op::kAdd, 10, 26, 9);
  emitConst(11, 4);
  emitRegOp(op::kMul, 12, 22, 11);
  emitBlockOp(op::kMove, 0, 10, 27, 12);
  emitMov(0, 26);
  emitRetReg(28);
}

void Generator::emitHelperPanic() {
  ensurePanicSymbols();
  // r1 = address of the static message string (or 0), r2 = raw UTF-8 bytes (or 0),
  // r3 = raw byte length. Store legacy pointer + scalar length; with --guest-panic
  // write the message to KABI fd 2 (op 8) and exit with code 255 (op 4) through
  // the 96-byte ZCP3 svc envelope before halting.
  emitSymbolAddress(9, panicPtrSymbol_);
  emitStore(9, 1, 8, 0);
  const int skip = newLabel();
  emitConst(10, 0);
  emitRegOp(op::kEq, 11, 1, 10);
  emitBranchIfNonZero(11, skip);
  emitLoad(10, 1, 8, 0);
  bindLabel(skip);
  emitSymbolAddress(9, panicLenSymbol_);
  emitStore(9, 10, 8, 0);
  if (guestPanic_) {
    const auto env = ensureGuestPanicSymbols();
    (void)env;
    // preserve r2 raw pointer and r3 raw byte count in scratch registers r20/r21
    emitMov(20, 2);
    emitMov(21, 3);
    emitSymbolAddress(9, panicCodeExitSymbol_);
    emitConst(10, 255);
    emitStore(9, 10, 8, 0);
    // iovec write: one (address,length) pair for the raw UTF-8 panic bytes.
    emitSymbolAddress(9, panicIovecSymbol_);
    emitStore(9, 20, 8, 0);
    emitStore(9, 21, 8, 8);
    // iovec exit: { &code255, 8 }
    emitSymbolAddress(9, panicIovecExitSymbol_);
    emitSymbolAddress(10, panicCodeExitSymbol_);
    emitStore(9, 10, 8, 0);
    emitConst(10, 8);
    emitStore(9, 10, 8, 8);
    // fill envelope: endpoint=1, generation=1, queue=0, tag=1, op=8(write),
    // object=2(fd2), inPtr=iovec, inCount=1, outPtr=0, outCount=0, deadline=0, reply=0
    emitSymbolAddress(9, panicEnvSymbol_);
    emitConst(10, 1);
    emitStore(9, 10, 8, 0);
    emitConst(10, 1);
    emitStore(9, 10, 8, 8);
    emitConst(10, 0);
    emitStore(9, 10, 8, 16);
    emitConst(10, 1);
    emitStore(9, 10, 8, 24);
    emitConst(10, 8);
    emitStore(9, 10, 8, 32);
    emitConst(10, 2);
    emitStore(9, 10, 8, 40);
    emitSymbolAddress(11, panicIovecSymbol_);
    emitStore(9, 11, 8, 48);
    emitConst(10, 1);
    emitStore(9, 10, 8, 56);
    emitConst(10, 0);
    for (int word = 8; word < 12; word += 1) emitStore(9, 10, 8, word * 8);
    emitSymbolAddress(10, panicEnvSymbol_);
    Zcp3Instruction svc{};
    svc.opcode = op::kSvc;
    svc.D = 0;
    svc.A = 10;
    addInst(svc);
    // rewrite envelope for exit op 4, tag 2, object 0, inPtr=iovecExit, inCount=1
    emitSymbolAddress(9, panicEnvSymbol_);
    emitConst(10, 2);
    emitStore(9, 10, 8, 24);
    emitConst(10, 4);
    emitStore(9, 10, 8, 32);
    emitConst(10, 0);
    emitStore(9, 10, 8, 40);
    emitSymbolAddress(11, panicIovecExitSymbol_);
    emitStore(9, 11, 8, 48);
    emitConst(10, 1);
    emitStore(9, 10, 8, 56);
    emitConst(10, 0);
    emitStore(9, 10, 8, 64);
    emitStore(9, 10, 8, 72);
    emitSymbolAddress(10, panicEnvSymbol_);
    Zcp3Instruction svcExit{};
    svcExit.opcode = op::kSvc;
    svcExit.D = 0;
    svcExit.A = 10;
    addInst(svcExit);
  }
  emitHaltMinusOne();
}

void Generator::emitHelperScanvCheck() {
  // r1 = input, r2 = count, r3 = state pointer -> r0 = 0 when state ranges and UTF-8 are valid, else -22.
  // This mirrors Scanv.ts validation without writing state so the opt-in path preserves memory::scanv's
  // -22 error result instead of letting the CPU trap on an invalid sequence.
  emitMov(20, 1);
  emitMov(21, 2);
  emitMov(22, 3);
  const int invalid = newLabel();
  const int valid = newLabel();
  const int loop = newLabel();
  const int next = newLabel();
  const int noOverlap = newLabel();
  emitConst(9, 96);
  emitRegOp(op::kAdd, 23, 20, 21);  // input end
  emitRegOp(op::kUlt, 27, 23, 20);
  emitBranchIfNonZero(27, invalid);
  emitRegOp(op::kAdd, 24, 22, 9);   // state end
  emitRegOp(op::kUlt, 27, 24, 22);
  emitBranchIfNonZero(27, invalid);
  emitRegOp(op::kUlt, 27, 20, 24);
  emitBranchIfZero(27, noOverlap);
  emitRegOp(op::kUlt, 28, 22, 23);
  emitBranchIfNonZero(28, invalid);
  bindLabel(noOverlap);
  emitConst(9, 9007199254740992u);  // Number.MAX_SAFE_INTEGER + 1
  for (int word = 0; word < 12; word += 1) {
    emitLoad(27, 22, 8, word * 8);
    emitRegOp(op::kUlt, 28, 27, 9);
    emitBranchIfZero(28, invalid);
  }
  emitLoad(27, 22, 8, 48);
  emitConst(9, 1);
  emitRegOp(op::kUlt, 28, 9, 27);
  emitBranchIfNonZero(28, invalid);
  emitLoad(27, 22, 8, 64);
  emitConst(9, 4);
  emitRegOp(op::kUlt, 28, 27, 9);
  emitBranchIfZero(28, invalid);
  emitLoad(27, 22, 8, 72);
  emitConst(9, 0x110000u);
  emitRegOp(op::kUlt, 28, 27, 9);
  emitBranchIfZero(28, invalid);
  emitLoad(27, 22, 8, 80);
  emitConst(9, 0x100u);
  emitRegOp(op::kUlt, 28, 27, 9);
  emitBranchIfZero(28, invalid);
  emitLoad(27, 22, 8, 88);
  emitConst(9, 0x100u);
  emitRegOp(op::kUlt, 28, 27, 9);
  emitBranchIfZero(28, invalid);
  emitLoad(24, 22, 8, 64);
  emitLoad(25, 22, 8, 72);
  emitLoad(26, 22, 8, 80);
  emitConst(23, 0);
  bindLabel(loop);
  emitRegOp(op::kUlt, 28, 23, 21);
  emitBranchIfZero(28, valid);
  emitRegOp(op::kAdd, 14, 20, 23);
  emitLoad(27, 14, 1, 0);
  const int lead = newLabel();
  emitConst(9, 0);
  emitRegOp(op::kEq, 28, 24, 9);
  emitBranchIfNonZero(28, lead);

  // Continuation byte.
  emitConst(10, 0x80);
  emitConst(11, 0xbf);
  const int skip1 = newLabel();
  emitConst(9, 2);
  emitRegOp(op::kEq, 28, 24, 9);
  emitBranchIfZero(28, skip1);
  emitConst(9, 0x0d);
  emitRegOp(op::kEq, 28, 25, 9);
  emitBranchIfZero(28, skip1);
  emitConst(11, 0x9f);
  bindLabel(skip1);
  const int skip2 = newLabel();
  emitConst(9, 3);
  emitRegOp(op::kEq, 28, 24, 9);
  emitBranchIfZero(28, skip2);
  emitConst(9, 0);
  emitRegOp(op::kEq, 28, 25, 9);
  emitBranchIfZero(28, skip2);
  emitConst(10, 0x90);
  bindLabel(skip2);
  const int skip3 = newLabel();
  emitConst(9, 3);
  emitRegOp(op::kEq, 28, 24, 9);
  emitBranchIfZero(28, skip3);
  emitConst(9, 4);
  emitRegOp(op::kEq, 28, 25, 9);
  emitBranchIfZero(28, skip3);
  emitConst(11, 0x8f);
  bindLabel(skip3);
  const int skip4 = newLabel();
  emitConst(9, 2);
  emitRegOp(op::kEq, 28, 24, 9);
  emitBranchIfZero(28, skip4);
  emitConst(9, 0);
  emitRegOp(op::kEq, 28, 25, 9);
  emitBranchIfZero(28, skip4);
  emitConst(10, 0xa0);
  bindLabel(skip4);
  emitRegOp(op::kUlt, 28, 27, 10);
  emitBranchIfNonZero(28, invalid);
  emitRegOp(op::kUlt, 28, 11, 27);
  emitBranchIfNonZero(28, invalid);
  emitConst(9, 6);
  emitRegOp(op::kShl, 25, 25, 9);
  emitConst(9, 0x3f);
  emitRegOp(op::kAnd, 10, 27, 9);
  emitRegOp(op::kOr, 25, 25, 10);
  emitConst(9, 1);
  emitRegOp(op::kSub, 24, 24, 9);
  const int contDone = newLabel();
  emitConst(9, 0);
  emitRegOp(op::kEq, 28, 24, 9);
  emitBranchIfZero(28, contDone);
  emitConst(25, 0);
  emitConst(26, 0x80);
  bindLabel(contDone);
  emitJump(next);

  bindLabel(lead);
  const int checkHighLeads = newLabel();
  emitConst(9, 0x80);
  emitRegOp(op::kUlt, 28, 27, 9);
  emitBranchIfNonZero(28, next);
  emitConst(9, 0xc2);
  emitRegOp(op::kUlt, 28, 27, 9);
  emitBranchIfNonZero(28, invalid);
  const int twoByte = newLabel();
  emitConst(9, 0xe0);
  emitRegOp(op::kUlt, 28, 27, 9);
  emitBranchIfNonZero(28, twoByte);
  const int e0 = newLabel();
  emitConst(9, 0xe0);
  emitRegOp(op::kEq, 28, 27, 9);
  emitBranchIfNonZero(28, e0);
  emitConst(9, 0xf0);
  emitRegOp(op::kUlt, 28, 27, 9);
  emitBranchIfZero(28, checkHighLeads);
  const int ed = newLabel();
  emitConst(9, 0xed);
  emitRegOp(op::kEq, 28, 27, 9);
  emitBranchIfNonZero(28, ed);
  emitConst(24, 2);
  emitConst(9, 0x0f);
  emitRegOp(op::kAnd, 25, 27, 9);
  emitConst(26, 0x80);
  emitJump(next);
  bindLabel(ed);
  emitConst(24, 2);
  emitConst(25, 0x0d);
  emitConst(26, 0x80);
  emitJump(next);
  bindLabel(e0);
  emitConst(24, 2);
  emitConst(25, 0);
  emitConst(26, 0xa0);
  emitJump(next);
  bindLabel(twoByte);
  emitConst(24, 1);
  emitConst(9, 0x1f);
  emitRegOp(op::kAnd, 25, 27, 9);
  emitConst(26, 0x80);
  emitJump(next);
  bindLabel(checkHighLeads);
  const int f0 = newLabel();
  const int f4 = newLabel();
  emitConst(9, 0xf0);
  emitRegOp(op::kEq, 28, 27, 9);
  emitBranchIfNonZero(28, f0);
  emitConst(9, 0xf4);
  emitRegOp(op::kEq, 28, 27, 9);
  emitBranchIfNonZero(28, f4);
  emitConst(9, 0xf4);
  emitRegOp(op::kUlt, 28, 27, 9);
  emitBranchIfZero(28, invalid);
  emitConst(24, 3);
  emitConst(9, 0x07);
  emitRegOp(op::kAnd, 25, 27, 9);
  emitConst(26, 0x80);
  emitJump(next);
  bindLabel(f0);
  emitConst(24, 3);
  emitConst(25, 0);
  emitConst(26, 0x90);
  emitJump(next);
  bindLabel(f4);
  emitConst(24, 3);
  emitConst(25, 0x04);
  emitConst(26, 0x80);
  bindLabel(next);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 23, 23, 9);
  emitJump(loop);
  bindLabel(valid);
  emitConst(0, 0);
  emitRetReg(62);
  bindLabel(invalid);
  emitConst(0, static_cast<uint64_t>(-22));
  emitRetReg(62);
}

void Generator::emitHelperScanvSafe() {
  // r1 = input address, r2 = count, r3 = state pointer, r4 = needle -> r0 = 0 or -75.
  // The caller has already validated count/state ranges/overlap/UTF-8 with
  // __zcp3_scanv_check. Run registered scanv on a sanitized scratch copy with
  // all counters zeroed, then recompute the exact final counters/column/longest
  // with Number.MAX_SAFE_INTEGER overflow checks. On overflow the caller's
  // state is left untouched and -75 is returned instead of letting scanv trap.
  emitMov(20, 1);
  emitMov(21, 2);
  emitMov(22, 3);
  emitMov(23, 4);
  emitMov(24, 62);
  const std::size_t scratch = ensureScanvScratch();
  emitSymbolAddress(25, scratch);
  for (int word = 0; word < 12; word += 1) {
    emitLoad(9, 22, 8, word * 8);
    emitStore(25, 9, 8, word * 8);
  }
  emitConst(10, 0);
  for (const int word : {0, 1, 2, 3, 4, 5, 7}) {
    emitStore(25, 10, 8, word * 8);
  }
  emitStore(25, 23, 8, 88);
  Zcp3Instruction scan{};
  scan.opcode = op::kScanv;
  scan.D = 0;
  scan.A = 20;
  scan.B = 21;
  scan.C = 25;
  addInst(scan);

  const int overflow = newLabel();
  const int success = newLabel();
  const int done = newLabel();

  emitLoad(27, 25, 8, 0);   // delta lines
  emitLoad(28, 25, 8, 56);  // delta column (count when no LF)
  emitLoad(29, 25, 8, 16);  // max line within this scan (initial column 0)

  // Simple additive counters: lines, words, scalars, other, hits.
  for (const int word : {0, 1, 3, 4, 5}) {
    emitLoad(9, 22, 8, word * 8);
    emitLoad(10, 25, 8, word * 8);
    emitRegOp(op::kAdd, 11, 9, 10);
    emitConst(12, 9007199254740991ULL);
    emitRegOp(op::kUlt, 13, 12, 11);
    emitBranchIfNonZero(13, overflow);
    emitStore(25, 11, 8, word * 8);
  }

  // Column: if at least one LF occurred, the last LF resets the column; else add count.
  const int hasLines = newLabel();
  const int columnDone = newLabel();
  emitConst(9, 0);
  emitRegOp(op::kUlt, 13, 9, 27);  // 0 < delta lines
  emitBranchIfNonZero(13, hasLines);
  emitLoad(9, 22, 8, 56);
  emitRegOp(op::kAdd, 11, 9, 28);
  emitConst(12, 9007199254740991ULL);
  emitRegOp(op::kUlt, 13, 12, 11);
  emitBranchIfNonZero(13, overflow);
  emitStore(25, 11, 8, 56);
  emitJump(columnDone);
  bindLabel(hasLines);
  emitStore(25, 28, 8, 56);
  bindLabel(columnDone);

  // Longest: max(original longest, scan max, original column + first-line prefix).
  // Use r26 (emitJump clobbers r30 as its branch scratch).
  emitLoad(26, 22, 8, 16);
  emitRegOp(op::kUlt, 13, 26, 29);
  const int keepLongest = newLabel();
  emitBranchIfZero(13, keepLongest);
  emitMov(26, 29);
  bindLabel(keepLongest);
  const int noLines = newLabel();
  emitConst(9, 0);
  emitRegOp(op::kUlt, 13, 9, 27);
  emitBranchIfZero(13, noLines);
  emitConst(10, 10);
  Zcp3Instruction locate{};
  locate.opcode = op::kLocate;
  locate.D = 0;
  locate.A = 20;
  locate.B = 21;
  locate.C = 10;
  locate.I = 1;
  addInst(locate);
  emitMov(31, 0);  // first LF offset or all-ones
  emitConst(9, 0);
  emitRegOp(op::kUlt, 13, 9, 31);  // 0 < offset
  const int longestDone = newLabel();
  emitBranchIfZero(13, longestDone);
  emitLoad(9, 22, 8, 56);
  emitRegOp(op::kAdd, 11, 9, 31);
  emitConst(12, 9007199254740991ULL);
  emitRegOp(op::kUlt, 13, 12, 11);
  emitBranchIfNonZero(13, overflow);
  emitRegOp(op::kUlt, 13, 26, 11);
  const int skipCandidate = newLabel();
  emitBranchIfZero(13, skipCandidate);
  emitMov(26, 11);
  bindLabel(skipCandidate);
  emitJump(longestDone);
  bindLabel(noLines);
  // No LF: column final is original column + count, already validated above.
  emitLoad(9, 22, 8, 56);
  emitRegOp(op::kAdd, 11, 9, 28);
  emitRegOp(op::kUlt, 13, 26, 11);
  const int skipNoLineCandidate = newLabel();
  emitBranchIfZero(13, skipNoLineCandidate);
  emitMov(26, 11);
  bindLabel(skipNoLineCandidate);
  bindLabel(longestDone);
  emitStore(25, 26, 8, 16);

  for (int word = 0; word < 12; word += 1) {
    emitLoad(9, 25, 8, word * 8);
    emitStore(22, 9, 8, word * 8);
  }
  emitConst(0, 0);
  emitJump(done);
  bindLabel(overflow);
  emitConst(0, static_cast<uint64_t>(-75));
  bindLabel(success);
  bindLabel(done);
  emitRetReg(24);
}

void Generator::emitHelperFailMake() {
  // r1 = code, r2 = note string (or 0) -> r0 = fail object pointer.
  emitMov(27, 62);
  emitMov(20, 1);
  emitMov(21, 2);
  emitConst(1, 32);
  const std::size_t alloc = requestHelper("__zcp3_alloc");
  emitSymbolCall(62, alloc, 12);
  emitMov(22, 0);
  uint64_t failId = 0;
  for (const ClassDecl& decl : unit_.classes) {
    if (decl.name == "fail") failId = static_cast<uint64_t>(decl.id);
  }
  emitConst(9, failId);
  emitStore(22, 9, 8, 0);
  emitStore(22, 20, 8, 8);
  emitConst(9, 0);
  emitStore(22, 9, 8, 16);
  emitStore(22, 21, 8, 24);
  emitMov(0, 22);
  emitRetReg(27);
}

void Generator::emitHelperFailWrap() {
  // r1 = child fail pointer -> r0 = wrapper with same code, cause = child, note = 0.
  emitMov(28, 62);
  emitMov(20, 1);
  emitConst(1, 32);
  const std::size_t alloc = requestHelper("__zcp3_alloc");
  emitSymbolCall(62, alloc, 12);
  emitMov(22, 0);
  emitLoad(21, 20, 8, 8);
  uint64_t failId = 0;
  for (const ClassDecl& decl : unit_.classes) {
    if (decl.name == "fail") failId = static_cast<uint64_t>(decl.id);
  }
  emitConst(9, failId);
  emitStore(22, 9, 8, 0);
  emitStore(22, 21, 8, 8);
  emitStore(22, 20, 8, 16);
  emitConst(9, 0);
  emitStore(22, 9, 8, 24);
  emitMov(0, 22);
  emitRetReg(28);
}

void Generator::emitHelperFcmp() {
  // r1, r2 = binary64 operands, r3 = mode (0 eq, 1 ne, 2 lt, 3 le, 4 gt, 5 ge) -> r0 = 0/1.
  emitMov(20, 1);
  emitMov(21, 2);
  emitMov(22, 3);
  emitRegOp(op::kFlt, 10, 20, 21);  // left < right
  emitRegOp(op::kFlt, 11, 21, 20);  // right < left
  emitConst(16, 0);
  for (const uint8_t reg : {static_cast<uint8_t>(20), static_cast<uint8_t>(21)}) {
    emitConst(12, 52);
    emitRegOp(op::kShr, 14, reg, 12);
    emitConst(12, 0x7ff);
    emitRegOp(op::kAnd, 14, 14, 12);
    emitConst(12, 0x7ff);
    emitRegOp(op::kEq, 14, 14, 12);  // exponent all ones
    emitConst(12, 0xfffffffffffffULL);
    emitRegOp(op::kAnd, 15, reg, 12);
    emitConst(12, 0);
    emitRegOp(op::kEq, 15, 15, 12);  // mantissa zero
    emitConst(12, 1);
    emitRegOp(op::kXor, 15, 15, 12);
    emitRegOp(op::kAnd, 14, 14, 15);
    emitRegOp(op::kOr, 16, 16, 14);
  }
  const int ltCase = newLabel();
  const int gtCase = newLabel();
  const int unordered = newLabel();
  const int eqCase = newLabel();
  const int leCase = newLabel();
  const int geCase = newLabel();
  const int end = newLabel();
  emitConst(12, 2);
  emitRegOp(op::kEq, 17, 22, 12);
  emitBranchIfNonZero(17, ltCase);
  emitConst(12, 4);
  emitRegOp(op::kEq, 17, 22, 12);
  emitBranchIfNonZero(17, gtCase);
  emitBranchIfNonZero(16, unordered);
  emitConst(12, 3);
  emitRegOp(op::kEq, 17, 22, 12);
  emitBranchIfNonZero(17, leCase);
  emitConst(12, 5);
  emitRegOp(op::kEq, 17, 22, 12);
  emitBranchIfNonZero(17, geCase);
  bindLabel(eqCase);
  emitConst(12, 0);
  emitRegOp(op::kEq, 13, 10, 12);
  emitRegOp(op::kEq, 14, 11, 12);
  emitRegOp(op::kAnd, 0, 13, 14);
  emitConst(12, 1);
  emitRegOp(op::kEq, 17, 22, 12);
  const int eqDone = newLabel();
  emitBranchIfZero(17, eqDone);
  emitRegOp(op::kXor, 0, 0, 12);
  bindLabel(eqDone);
  emitJump(end);
  bindLabel(leCase);
  emitConst(12, 0);
  emitRegOp(op::kEq, 0, 11, 12);
  emitJump(end);
  bindLabel(geCase);
  emitConst(12, 0);
  emitRegOp(op::kEq, 0, 10, 12);
  emitJump(end);
  bindLabel(ltCase);
  emitMov(0, 10);
  emitJump(end);
  bindLabel(gtCase);
  emitMov(0, 11);
  emitJump(end);
  bindLabel(unordered);
  emitConst(12, 1);
  emitRegOp(op::kEq, 0, 22, 12);
  bindLabel(end);
  emitRetReg(62);
}

void Generator::emitHelperFmod() {
  // r1, r2 = binary64 operands -> r0 = fmod(lhs, rhs) binary64.
  // Uses only registered float ops: binary64 long division by repeated
  // scaled subtraction (exact for finite operands because each subtract is
  // between values within a factor of two).
  emitMov(20, 1);  // lhs bits
  emitMov(21, 2);  // rhs bits
  constexpr uint64_t kSignMask = 0x8000000000000000ULL;
  constexpr uint64_t kAbsMask = 0x7fffffffffffffffULL;
  constexpr uint64_t kExpMask = 0x7ff0000000000000ULL;
  constexpr uint64_t kMantissaMask = 0x000fffffffffffffULL;
  constexpr uint64_t kCanonicalNaN = 0x7ff8000000000000ULL;
  emitConst(9, kAbsMask);
  emitRegOp(op::kAnd, 22, 20, 9);  // absA
  emitRegOp(op::kAnd, 23, 21, 9);  // absB

  const int finiteLabel = newLabel();
  const int nanLabel = newLabel();
  const int infDivisorLabel = newLabel();
  const int scaleUpLabel = newLabel();
  const int scaleDoneLabel = newLabel();
  const int subLoopLabel = newLabel();
  const int skipSubLabel = newLabel();
  const int finishLabel = newLabel();

  emitConst(9, 0);
  emitRegOp(op::kEq, 26, 23, 9);
  emitBranchIfNonZero(26, nanLabel);  // finite % 0 -> NaN

  emitConst(9, kExpMask);
  emitRegOp(op::kAnd, 26, 20, 9);
  emitConst(9, kExpMask);
  emitRegOp(op::kEq, 26, 26, 9);
  emitBranchIfNonZero(26, nanLabel);  // lhs inf/NaN -> NaN

  emitConst(9, kExpMask);
  emitRegOp(op::kAnd, 26, 21, 9);
  emitConst(9, kExpMask);
  emitRegOp(op::kEq, 26, 26, 9);
  emitBranchIfZero(26, finiteLabel);  // rhs finite
  emitConst(9, kMantissaMask);
  emitRegOp(op::kAnd, 26, 21, 9);
  emitConst(9, 0);
  emitRegOp(op::kEq, 26, 26, 9);
  emitBranchIfNonZero(26, infDivisorLabel);  // finite % inf -> lhs
  emitJump(nanLabel);  // rhs NaN -> NaN

  bindLabel(finiteLabel);
  emitMov(25, 22);  // rem = absA
  emitRegOp(op::kFlt, 26, 22, 23);  // absA < absB
  emitBranchIfNonZero(26, finishLabel);
  emitMov(24, 23);  // d = absB
  bindLabel(scaleUpLabel);
  emitConst(9, 0x4000000000000000ULL);  // 2.0
  emitRegOp(op::kFmul, 27, 24, 9);  // d2 = d * 2
  emitRegOp(op::kFlt, 26, 22, 27);  // absA < d2
  emitBranchIfNonZero(26, scaleDoneLabel);
  emitMov(24, 27);
  emitJump(scaleUpLabel);
  bindLabel(scaleDoneLabel);
  bindLabel(subLoopLabel);
  emitRegOp(op::kFlt, 26, 25, 24);  // rem < d
  emitBranchIfNonZero(26, skipSubLabel);
  emitRegOp(op::kFsub, 25, 25, 24);  // rem -= d
  bindLabel(skipSubLabel);
  emitRegOp(op::kEq, 26, 24, 23);  // d == absB
  emitBranchIfNonZero(26, finishLabel);
  emitConst(9, 0x3fe0000000000000ULL);  // 0.5
  emitRegOp(op::kFmul, 24, 24, 9);
  emitJump(subLoopLabel);

  bindLabel(infDivisorLabel);
  emitMov(0, 20);
  emitRetReg(62);
  bindLabel(nanLabel);
  emitConst(0, kCanonicalNaN);
  emitRetReg(62);
  bindLabel(finishLabel);
  emitConst(9, kSignMask);
  emitRegOp(op::kAnd, 26, 20, 9);
  emitRegOp(op::kOr, 0, 25, 26);
  emitRetReg(62);
}

void Generator::emitHelperListPush() {
  // r1 = list object, r2 = pointer to normalized element bytes -> r0 = 0.
  // Header: +0 length, +8 capacity, +16 data, +24 element byte stride.
  emitMov(28, 62);
  emitMov(20, 1);   // object
  emitMov(21, 2);   // value pointer
  emitLoad(22, 20, 8, 0);   // length
  emitLoad(23, 20, 8, 8);   // capacity
  emitLoad(25, 20, 8, 24);  // stride
  const int strideReady = newLabel();
  emitConst(9, 0);
  emitRegOp(op::kUlt, 10, 9, 25);
  emitBranchIfNonZero(10, strideReady);
  emitConst(25, 8);
  bindLabel(strideReady);
  const int haveRoom = newLabel();
  emitRegOp(op::kUlt, 9, 22, 23);
  emitBranchIfNonZero(9, haveRoom);
  const int capReady = newLabel();
  emitConst(9, 4);
  emitConst(10, 0);
  emitRegOp(op::kEq, 11, 23, 10);
  emitBranchIfNonZero(11, capReady);
  emitConst(10, 2);
  emitRegOp(op::kMul, 9, 23, 10);
  bindLabel(capReady);
  emitMov(23, 9);           // new capacity
  emitRegOp(op::kMul, 1, 23, 25);
  const std::size_t alloc = requestHelper("__zcp3_alloc");
  emitSymbolCall(62, alloc, 12);
  emitMov(24, 0);           // new data pointer
  emitLoad(26, 20, 8, 16);  // old data pointer
  const int noOld = newLabel();
  emitConst(9, 0);
  emitRegOp(op::kEq, 10, 26, 9);
  emitBranchIfNonZero(10, noOld);
  emitConst(9, 0);
  emitRegOp(op::kEq, 10, 22, 9);
  emitBranchIfNonZero(10, noOld);
  emitRegOp(op::kMul, 11, 22, 25);
  emitBlockOp(op::kMove, 0, 24, 26, 11);
  bindLabel(noOld);
  emitStore(20, 24, 8, 16);
  emitStore(20, 23, 8, 8);
  bindLabel(haveRoom);
  emitLoad(24, 20, 8, 16);
  emitRegOp(op::kMul, 10, 22, 25);
  emitRegOp(op::kAdd, 24, 24, 10);
  emitBlockOp(op::kMove, 0, 24, 21, 25);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 22, 22, 9);
  emitStore(20, 22, 8, 0);
  emitConst(0, 0);
  emitRetReg(28);
}

void Generator::emitHelperKeyEq() {
  // r1 = key A, r2 = key B, r4 = mode (0 scalar, 1 string, 2 float) -> r0 = 0/1.
  emitMov(39, 62);
  emitMov(53, 1);
  emitMov(54, 2);
  emitMov(55, 4);
  const int strMode = newLabel();
  const int floatMode = newLabel();
  const int f32Mode = newLabel();
  emitConst(9, 1);
  emitRegOp(op::kEq, 0, 55, 9);
  emitBranchIfNonZero(0, strMode);
  emitConst(9, 2);
  emitRegOp(op::kEq, 0, 55, 9);
  emitBranchIfNonZero(0, floatMode);
  emitConst(9, 3);
  emitRegOp(op::kEq, 0, 55, 9);
  emitBranchIfNonZero(0, f32Mode);
  emitRegOp(op::kEq, 0, 53, 54);
  emitRetReg(39);
  bindLabel(strMode);
  emitMov(1, 53);
  emitMov(2, 54);
  const std::size_t strEq = requestHelper("__zcp3_str_eq");
  emitSymbolCall(62, strEq, 12);
  emitRetReg(39);
  bindLabel(floatMode);
  emitMov(1, 53);
  emitMov(2, 54);
  emitConst(3, 0);
  const std::size_t fcmp = requestHelper("__zcp3_fcmp");
  emitSymbolCall(62, fcmp, 12);
  emitRetReg(39);
  bindLabel(f32Mode);
  emitF32Op(op::kFloatEq, 0, 53, 54);
  emitRetReg(39);
}

void Generator::emitHelperMapPut() {
  // r1=obj, r2=key, r3=value, r4=mode -> r0=0.
  emitMov(38, 62);
  emitMov(40, 1);
  emitMov(41, 2);
  emitMov(42, 3);
  emitMov(43, 4);
  emitLoad(44, 40, 8, 0);   // count
  emitLoad(45, 40, 8, 8);   // capacity
  const int room = newLabel();
  emitRegOp(op::kUlt, 9, 44, 45);
  emitBranchIfNonZero(9, room);
  const int capSet = newLabel();
  emitConst(46, 8);
  emitConst(9, 0);
  emitRegOp(op::kEq, 10, 45, 9);
  emitBranchIfNonZero(10, capSet);
  emitConst(9, 2);
  emitRegOp(op::kMul, 46, 45, 9);
  bindLabel(capSet);
  emitConst(9, 16);
  emitRegOp(op::kMul, 1, 46, 9);
  const std::size_t alloc = requestHelper("__zcp3_alloc");
  emitSymbolCall(62, alloc, 12);
  emitMov(47, 0);           // new data
  emitLoad(48, 40, 8, 16);  // old data
  const int noOld = newLabel();
  emitConst(9, 0);
  emitRegOp(op::kEq, 10, 48, 9);
  emitBranchIfNonZero(10, noOld);
  emitConst(9, 0);
  emitRegOp(op::kEq, 10, 44, 9);
  emitBranchIfNonZero(10, noOld);
  emitConst(9, 16);
  emitRegOp(op::kMul, 11, 44, 9);
  emitBlockOp(op::kMove, 0, 47, 48, 11);
  bindLabel(noOld);
  emitStore(40, 47, 8, 16);
  emitStore(40, 46, 8, 8);
  bindLabel(room);
  emitConst(51, 0);  // index
  const int scan = newLabel();
  const int append = newLabel();
  const int found = newLabel();
  bindLabel(scan);
  emitRegOp(op::kUlt, 9, 51, 44);
  emitBranchIfZero(9, append);
  emitLoad(52, 40, 8, 16);
  emitConst(9, 16);
  emitRegOp(op::kMul, 10, 51, 9);
  emitRegOp(op::kAdd, 52, 52, 10);
  emitLoad(1, 52, 8, 0);
  emitMov(2, 41);
  emitMov(4, 43);
  const std::size_t keyEq = requestHelper("__zcp3_key_eq");
  emitSymbolCall(62, keyEq, 12);
  emitBranchIfNonZero(0, found);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 51, 51, 9);
  emitJump(scan);
  bindLabel(found);
  emitStore(52, 42, 8, 8);
  emitConst(0, 0);
  emitRetReg(38);
  bindLabel(append);
  emitLoad(52, 40, 8, 16);
  emitConst(9, 16);
  emitRegOp(op::kMul, 10, 44, 9);
  emitRegOp(op::kAdd, 52, 52, 10);
  emitStore(52, 41, 8, 0);
  emitStore(52, 42, 8, 8);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 44, 44, 9);
  emitStore(40, 44, 8, 0);
  emitConst(0, 0);
  emitRetReg(38);
}

void Generator::emitHelperMapGet() {
  // r1=obj, r2=key, r4=mode -> r0=value, r1=found.
  emitMov(38, 62);
  emitMov(40, 1);
  emitMov(41, 2);
  emitMov(43, 4);
  emitLoad(44, 40, 8, 0);
  emitConst(51, 0);
  const int scan = newLabel();
  const int miss = newLabel();
  bindLabel(scan);
  emitRegOp(op::kUlt, 9, 51, 44);
  emitBranchIfZero(9, miss);
  emitLoad(52, 40, 8, 16);
  emitConst(9, 16);
  emitRegOp(op::kMul, 10, 51, 9);
  emitRegOp(op::kAdd, 52, 52, 10);
  emitLoad(1, 52, 8, 0);
  emitMov(2, 41);
  emitMov(4, 43);
  const std::size_t keyEq = requestHelper("__zcp3_key_eq");
  emitSymbolCall(62, keyEq, 12);
  const int hit = newLabel();
  emitBranchIfNonZero(0, hit);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 51, 51, 9);
  emitJump(scan);
  bindLabel(hit);
  emitLoad(0, 52, 8, 8);
  emitConst(1, 1);
  emitRetReg(38);
  bindLabel(miss);
  emitConst(0, 0);
  emitConst(1, 0);
  emitRetReg(38);
}

void Generator::emitHelperMapRemove() {
  // r1=obj, r2=key, r4=mode -> r0=0.
  emitMov(38, 62);
  emitMov(40, 1);
  emitMov(41, 2);
  emitMov(43, 4);
  emitLoad(44, 40, 8, 0);
  emitConst(51, 0);
  const int scan = newLabel();
  const int done = newLabel();
  bindLabel(scan);
  emitRegOp(op::kUlt, 9, 51, 44);
  emitBranchIfZero(9, done);
  emitLoad(52, 40, 8, 16);
  emitConst(9, 16);
  emitRegOp(op::kMul, 10, 51, 9);
  emitRegOp(op::kAdd, 52, 52, 10);
  emitLoad(1, 52, 8, 0);
  emitMov(2, 41);
  emitMov(4, 43);
  const std::size_t keyEq = requestHelper("__zcp3_key_eq");
  emitSymbolCall(62, keyEq, 12);
  const int hit = newLabel();
  emitBranchIfNonZero(0, hit);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 51, 51, 9);
  emitJump(scan);
  bindLabel(hit);
  emitConst(9, 1);
  emitRegOp(op::kSub, 45, 44, 9);  // last index
  const int same = newLabel();
  emitRegOp(op::kEq, 9, 51, 45);
  emitBranchIfNonZero(9, same);
  emitLoad(46, 40, 8, 16);
  emitConst(9, 16);
  emitRegOp(op::kMul, 10, 45, 9);
  emitRegOp(op::kAdd, 46, 46, 10);
  emitLoad(47, 40, 8, 16);
  emitRegOp(op::kMul, 10, 51, 9);
  emitRegOp(op::kAdd, 47, 47, 10);
  emitConst(11, 16);
  emitBlockOp(op::kMove, 0, 47, 46, 11);
  bindLabel(same);
  emitStore(40, 45, 8, 0);
  bindLabel(done);
  emitConst(0, 0);
  emitRetReg(38);
}

void Generator::emitHelperSetAdd() {
  // r1=obj, r2=key, r4=mode -> r0=0.
  emitMov(38, 62);
  emitMov(40, 1);
  emitMov(41, 2);
  emitMov(43, 4);
  emitLoad(44, 40, 8, 0);
  emitLoad(45, 40, 8, 8);
  const int room = newLabel();
  emitRegOp(op::kUlt, 9, 44, 45);
  emitBranchIfNonZero(9, room);
  const int capSet = newLabel();
  emitConst(46, 8);
  emitConst(9, 0);
  emitRegOp(op::kEq, 10, 45, 9);
  emitBranchIfNonZero(10, capSet);
  emitConst(9, 2);
  emitRegOp(op::kMul, 46, 45, 9);
  bindLabel(capSet);
  emitConst(9, 8);
  emitRegOp(op::kMul, 1, 46, 9);
  const std::size_t alloc = requestHelper("__zcp3_alloc");
  emitSymbolCall(62, alloc, 12);
  emitMov(47, 0);
  emitLoad(48, 40, 8, 16);
  const int noOld = newLabel();
  emitConst(9, 0);
  emitRegOp(op::kEq, 10, 48, 9);
  emitBranchIfNonZero(10, noOld);
  emitConst(9, 0);
  emitRegOp(op::kEq, 10, 44, 9);
  emitBranchIfNonZero(10, noOld);
  emitConst(9, 8);
  emitRegOp(op::kMul, 11, 44, 9);
  emitBlockOp(op::kMove, 0, 47, 48, 11);
  bindLabel(noOld);
  emitStore(40, 47, 8, 16);
  emitStore(40, 46, 8, 8);
  bindLabel(room);
  emitConst(51, 0);
  const int scan = newLabel();
  const int append = newLabel();
  const int done = newLabel();
  bindLabel(scan);
  emitRegOp(op::kUlt, 9, 51, 44);
  emitBranchIfZero(9, append);
  emitLoad(52, 40, 8, 16);
  emitConst(9, 8);
  emitRegOp(op::kMul, 10, 51, 9);
  emitRegOp(op::kAdd, 52, 52, 10);
  emitLoad(1, 52, 8, 0);
  emitMov(2, 41);
  emitMov(4, 43);
  const std::size_t keyEq = requestHelper("__zcp3_key_eq");
  emitSymbolCall(62, keyEq, 12);
  const int found = newLabel();
  emitBranchIfNonZero(0, found);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 51, 51, 9);
  emitJump(scan);
  bindLabel(found);
  emitJump(done);
  bindLabel(append);
  emitLoad(52, 40, 8, 16);
  emitConst(9, 8);
  emitRegOp(op::kMul, 10, 44, 9);
  emitRegOp(op::kAdd, 52, 52, 10);
  emitStore(52, 41, 8, 0);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 44, 44, 9);
  emitStore(40, 44, 8, 0);
  bindLabel(done);
  emitConst(0, 0);
  emitRetReg(38);
}

void Generator::emitHelperSetHas() {
  // r1=obj, r2=key, r4=mode -> r0=0/1.
  emitMov(38, 62);
  emitMov(40, 1);
  emitMov(41, 2);
  emitMov(43, 4);
  emitLoad(44, 40, 8, 0);
  emitConst(51, 0);
  const int scan = newLabel();
  const int miss = newLabel();
  bindLabel(scan);
  emitRegOp(op::kUlt, 9, 51, 44);
  emitBranchIfZero(9, miss);
  emitLoad(52, 40, 8, 16);
  emitConst(9, 8);
  emitRegOp(op::kMul, 10, 51, 9);
  emitRegOp(op::kAdd, 52, 52, 10);
  emitLoad(1, 52, 8, 0);
  emitMov(2, 41);
  emitMov(4, 43);
  const std::size_t keyEq = requestHelper("__zcp3_key_eq");
  emitSymbolCall(62, keyEq, 12);
  const int hit = newLabel();
  emitBranchIfNonZero(0, hit);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 51, 51, 9);
  emitJump(scan);
  bindLabel(hit);
  emitConst(0, 1);
  emitRetReg(38);
  bindLabel(miss);
  emitConst(0, 0);
  emitRetReg(38);
}

void Generator::emitHelperSetRemove() {
  // r1=obj, r2=key, r4=mode -> r0=0.
  emitMov(38, 62);
  emitMov(40, 1);
  emitMov(41, 2);
  emitMov(43, 4);
  emitLoad(44, 40, 8, 0);
  emitConst(51, 0);
  const int scan = newLabel();
  const int done = newLabel();
  bindLabel(scan);
  emitRegOp(op::kUlt, 9, 51, 44);
  emitBranchIfZero(9, done);
  emitLoad(52, 40, 8, 16);
  emitConst(9, 8);
  emitRegOp(op::kMul, 10, 51, 9);
  emitRegOp(op::kAdd, 52, 52, 10);
  emitLoad(1, 52, 8, 0);
  emitMov(2, 41);
  emitMov(4, 43);
  const std::size_t keyEq = requestHelper("__zcp3_key_eq");
  emitSymbolCall(62, keyEq, 12);
  const int hit = newLabel();
  emitBranchIfNonZero(0, hit);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 51, 51, 9);
  emitJump(scan);
  bindLabel(hit);
  emitConst(9, 1);
  emitRegOp(op::kSub, 45, 44, 9);
  const int same = newLabel();
  emitRegOp(op::kEq, 9, 51, 45);
  emitBranchIfNonZero(9, same);
  emitLoad(46, 40, 8, 16);
  emitConst(9, 8);
  emitRegOp(op::kMul, 10, 45, 9);
  emitRegOp(op::kAdd, 46, 46, 10);
  emitLoad(47, 40, 8, 16);
  emitRegOp(op::kMul, 10, 51, 9);
  emitRegOp(op::kAdd, 47, 47, 10);
  emitConst(11, 8);
  emitBlockOp(op::kMove, 0, 47, 46, 11);
  bindLabel(same);
  emitStore(40, 45, 8, 0);
  bindLabel(done);
  emitConst(0, 0);
  emitRetReg(38);
}

void Generator::emitHelperSpreadExpand() {
  // r1=cells bytes, r2=attrs bytes, r3=src bytes, r4=paint, r5=count -> r0 result.
  emitMov(38, 62);
  emitMov(40, 1);
  emitMov(41, 2);
  emitMov(42, 3);
  emitMov(43, 4);
  emitMov(44, 5);
  const int bad = newLabel();
  const int zero = newLabel();
  const int done = newLabel();
  const int proceed = newLabel();
  emitConst(9, 0);
  emitRegOp(op::kLt, 10, 44, 9);
  emitBranchIfNonZero(10, bad);
  emitConst(9, kBlockLimit);
  emitRegOp(op::kUlt, 10, 9, 44);
  emitBranchIfNonZero(10, bad);
  emitConst(9, 0);
  emitRegOp(op::kEq, 10, 44, 9);
  emitBranchIfNonZero(10, zero);
  emitConst(9, 3);
  emitRegOp(op::kAnd, 10, 40, 9);
  emitBranchIfNonZero(10, bad);
  emitConst(9, 7);
  emitRegOp(op::kAnd, 10, 41, 9);
  emitBranchIfNonZero(10, bad);
  emitJump(proceed);
  bindLabel(bad);
  emitConst(0, static_cast<uint64_t>(-22));
  emitJump(done);
  bindLabel(zero);
  emitConst(0, 0);
  emitJump(done);
  bindLabel(proceed);
  if (bitMemory_) {
    /* Fill the u64 attribute column with one repeated 8-byte pattern, then
       expand source bytes into u32 cells eight at a time. */
    emitStore(41, 43, 8, 0);
    emitConst(51, 0xff);
    emitConst(52, 8);
    emitConst(53, 32);
    emitMov(48, 41);
    emitMov(49, 41);
    emitRegOp(op::kMul, 50, 44, 52);
    Zcp3Instruction attrsSpread{};
    attrsSpread.opcode = op::kSpread;
    attrsSpread.D = 9;
    attrsSpread.A = 48;
    attrsSpread.B = 49;
    attrsSpread.C = 50;
    attrsSpread.I = 8;
    addInst(attrsSpread);
    emitConst(45, 0);
    const int loop8 = newLabel();
    const int tail = newLabel();
    const int finish = newLabel();
    bindLabel(loop8);
    emitRegOp(op::kAdd, 10, 45, 52);
    emitRegOp(op::kUlt, 11, 44, 10);
    emitBranchIfNonZero(11, tail);
    emitRegOp(op::kMul, 12, 45, 52);
    emitRegOp(op::kAdd, 12, 42, 12);
    emitLoad(46, 12, 8, 0);
    emitRegOp(op::kMul, 13, 45, 53);
    emitRegOp(op::kAdd, 13, 40, 13);
    for (int k = 0; k < 8; k += 1) {
      emitRegOp(op::kAnd, 47, 46, 51);
      emitStore(13, 47, 4, 0);
      emitRegOp(op::kShr, 46, 46, 52);
      emitRegOp(op::kAdd, 13, 13, 53);
    }
    emitRegOp(op::kAdd, 45, 45, 52);
    emitJump(loop8);
    bindLabel(tail);
    const int tailLoop = newLabel();
    bindLabel(tailLoop);
    emitRegOp(op::kUlt, 9, 45, 44);
    emitBranchIfZero(9, finish);
    emitRegOp(op::kMul, 12, 45, 52);
    emitRegOp(op::kAdd, 12, 42, 12);
    emitLoad(46, 12, 1, 0);
    emitRegOp(op::kMul, 13, 45, 53);
    emitRegOp(op::kAdd, 13, 40, 13);
    emitStore(13, 46, 4, 0);
    emitConst(9, 1);
    emitRegOp(op::kAdd, 45, 45, 9);
    emitJump(tailLoop);
    bindLabel(finish);
    emitMov(0, 44);
    bindLabel(done);
    emitRetReg(38);
    return;
  }
  emitConst(45, 0);  // i
  const int loop = newLabel();
  const int finish = newLabel();
  const uint64_t sourceStride = bitMemory_ ? 8u : 1u;
  const uint64_t cellStride = bitMemory_ ? 32u : 4u;
  const uint64_t attributeStride = bitMemory_ ? 64u : 8u;
  bindLabel(loop);
  emitRegOp(op::kUlt, 9, 45, 44);
  emitBranchIfZero(9, finish);
  emitConst(9, sourceStride);
  emitRegOp(op::kMul, 9, 45, 9);
  emitRegOp(op::kAdd, 9, 42, 9);
  emitLoad(46, 9, 1, 0);      // byte
  emitConst(47, cellStride);
  emitRegOp(op::kMul, 10, 45, 47);
  emitRegOp(op::kAdd, 10, 40, 10);
  emitStore(10, 46, 4, 0);    // cell u32
  emitConst(47, attributeStride);
  emitRegOp(op::kMul, 11, 45, 47);
  emitRegOp(op::kAdd, 11, 41, 11);
  emitStore(11, 43, 8, 0);    // attr u64
  emitConst(9, 1);
  emitRegOp(op::kAdd, 45, 45, 9);
  emitJump(loop);
  bindLabel(finish);
  emitMov(0, 44);
  bindLabel(done);
  emitRetReg(38);
}

void Generator::emitHelperLegacyScan() {
  // r1=address, r2=count, r3=mode, r4=state -> r0 result.
  emitMov(38, 62);
  emitMov(40, 1);
  emitMov(41, 2);
  emitMov(42, 3);
  emitMov(43, 4);
  const int bad = newLabel();
  const int zero = newLabel();
  emitConst(9, 0);
  emitRegOp(op::kLt, 10, 41, 9);
  emitBranchIfNonZero(10, bad);
  emitConst(9, kBlockLimit);
  emitRegOp(op::kUlt, 10, 9, 41);
  emitBranchIfNonZero(10, bad);
  emitConst(9, 0);
  emitRegOp(op::kLt, 10, 42, 9);
  emitBranchIfNonZero(10, bad);
  emitConst(9, 7);
  emitRegOp(op::kUlt, 10, 9, 42);
  emitBranchIfNonZero(10, bad);
  emitConst(9, 0);
  emitRegOp(op::kEq, 10, 41, 9);
  emitBranchIfNonZero(10, zero);

  const int invalid = newLabel();
  const int done = newLabel();
  // Dispatch on mode via compare chain (r42).
  const int mode0 = newLabel();
  const int mode1 = newLabel();
  const int mode2 = newLabel();
  const int mode3 = newLabel();
  const int mode4 = newLabel();
  const int mode5 = newLabel();
  const int mode6 = newLabel();
  const int mode7 = newLabel();
  auto scanByteAt = [&](uint8_t dest, uint8_t index) {
    if (bitMemory_) {
      emitConst(11, 8);
      emitRegOp(op::kMul, 11, index, 11);
      emitRegOp(op::kAdd, dest, 40, 11);
    } else {
      emitRegOp(op::kAdd, dest, 40, index);
    }
  };
  for (int m = 0; m <= 6; m += 1) {
    const int* target = m == 0 ? &mode0 : m == 1 ? &mode1 : m == 2 ? &mode2 : m == 3 ? &mode3 : m == 4 ? &mode4 : m == 5 ? &mode5 : &mode6;
    emitConst(9, static_cast<uint64_t>(m));
    emitRegOp(op::kEq, 10, 42, 9);
    emitBranchIfNonZero(10, *target);
  }
  emitJump(mode7);

  auto loopByte = [&](int mode) -> void {
    // r44 i, r45 accum, r46 flags; byte in r47.
    (void)mode;
  };
  (void)loopByte;

  // Mode 0: count newlines.
  bindLabel(mode0);
  emitConst(44, 0);
  emitConst(45, 0);
  const int m0loop = newLabel();
  const int m0end = newLabel();
  bindLabel(m0loop);
  emitRegOp(op::kUlt, 9, 44, 41);
  emitBranchIfZero(9, m0end);
  scanByteAt(9, 44);
  emitLoad(47, 9, 1, 0);
  emitConst(9, 10);
  emitRegOp(op::kEq, 10, 47, 9);
  const int m0skip = newLabel();
  emitBranchIfZero(10, m0skip);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 45, 45, 9);
  bindLabel(m0skip);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 44, 44, 9);
  emitJump(m0loop);
  bindLabel(m0end);
  emitMov(0, 45);
  emitJump(done);

  // Mode 1: words and inWord state bit.
  bindLabel(mode1);
  emitConst(44, 0);
  emitConst(45, 0);  // words
  emitConst(46, 1);
  emitRegOp(op::kAnd, 48, 43, 46); // inWord
  const int m1loop = newLabel();
  const int m1end = newLabel();
  bindLabel(m1loop);
  emitRegOp(op::kUlt, 9, 44, 41);
  emitBranchIfZero(9, m1end);
  scanByteAt(9, 44);
  emitLoad(47, 9, 1, 0);
  // blank = byte==9||10||11||12||13||32 -> compute via comparisons; use r49 blank flag
  emitConst(49, 0);
  for (const uint64_t blank : {9ULL, 10ULL, 11ULL, 12ULL, 13ULL, 32ULL}) {
    emitConst(9, blank);
    emitRegOp(op::kEq, 10, 47, 9);
    emitConst(11, 1);
    emitRegOp(op::kOr, 49, 49, 10); // note OR of flag 1 not bool? compute eq gives 1; fine
  }
  const int m1blank = newLabel();
  const int m1next = newLabel();
  emitBranchIfNonZero(49, m1blank);
  const int m1notNew = newLabel();
  emitBranchIfNonZero(48, m1notNew);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 45, 45, 9);
  emitConst(48, 1);
  bindLabel(m1notNew);
  emitJump(m1next);
  bindLabel(m1blank);
  emitConst(48, 0);
  bindLabel(m1next);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 44, 44, 9);
  emitJump(m1loop);
  bindLabel(m1end);
  emitConst(9, 1);
  emitRegOp(op::kShl, 45, 45, 9);
  emitRegOp(op::kOr, 0, 45, 48);
  emitJump(done);

  // Mode 2: longest/current line.
  bindLabel(mode2);
  emitConst(44, 0);
  emitConst(45, 0);  // longest
  emitConst(9, 0xffffffffULL);
  emitRegOp(op::kAnd, 46, 43, 9); // currentLine
  const int m2loop = newLabel();
  const int m2end = newLabel();
  const int m2next = newLabel();
  bindLabel(m2loop);
  emitRegOp(op::kUlt, 9, 44, 41);
  emitBranchIfZero(9, m2end);
  scanByteAt(9, 44);
  emitLoad(47, 9, 1, 0);
  const int m2notNl = newLabel();
  emitConst(9, 10);
  emitRegOp(op::kEq, 10, 47, 9);
  emitBranchIfZero(10, m2notNl);
  emitRegOp(op::kUlt, 9, 45, 46);
  const int m2noMax = newLabel();
  emitBranchIfZero(9, m2noMax);
  emitMov(45, 46);
  bindLabel(m2noMax);
  emitConst(46, 0);
  emitJump(m2next);
  bindLabel(m2notNl);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 46, 46, 9);
  bindLabel(m2next);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 44, 44, 9);
  emitJump(m2loop);
  bindLabel(m2end);
  emitConst(9, 32);
  emitRegOp(op::kShl, 45, 45, 9);
  emitConst(9, 0xffffffffULL);
  emitRegOp(op::kAnd, 46, 46, 9);
  emitRegOp(op::kOr, 0, 45, 46);
  emitJump(done);

  // Mode 3: UTF-8 scalar count with carry state (exact legacy state machine).
  bindLabel(mode3);
  emitConst(44, 0);  // i
  emitConst(45, 0);  // chars
  emitConst(9, 3);
  emitRegOp(op::kAnd, 46, 43, 9);  // need
  emitConst(9, 2);
  emitRegOp(op::kShr, 47, 43, 9);
  emitConst(9, 3);
  emitRegOp(op::kAnd, 47, 47, 9);  // got
  emitConst(9, 4);
  emitRegOp(op::kShr, 48, 43, 9);
  emitConst(9, 63);
  emitRegOp(op::kAnd, 48, 48, 9);
  emitConst(9, 128);
  emitRegOp(op::kAdd, 48, 48, 9);  // lo
  emitConst(9, 10);
  emitRegOp(op::kShr, 49, 43, 9);
  emitConst(9, 63);
  emitRegOp(op::kAnd, 49, 49, 9);
  emitConst(9, 128);
  emitRegOp(op::kAdd, 49, 49, 9);  // hi
  // Loop labels
  int m3loop = newLabel();
  int m3end = newLabel();
  int m3byte = newLabel();
  int m3again = newLabel();
  int m3next = newLabel();
  bindLabel(m3loop);
  emitRegOp(op::kUlt, 9, 44, 41);
  emitBranchIfZero(9, m3end);
  scanByteAt(9, 44);
  emitLoad(52, 9, 1, 0);
  bindLabel(m3again);
  const int m3need = newLabel();
  emitConst(9, 0);
  emitRegOp(op::kUlt, 9, 9, 46); // need > 0: 0 < need
  emitBranchIfNonZero(9, m3need);
  // need == 0
  const int m3lt128 = newLabel();
  emitConst(9, 128);
  emitRegOp(op::kUlt, 10, 52, 9);
  emitBranchIfNonZero(10, m3lt128);
  const int m3lt194 = newLabel();
  emitConst(9, 194);
  emitRegOp(op::kUlt, 10, 52, 9);
  emitBranchIfNonZero(10, m3lt194);
  const int m3lt224 = newLabel();
  emitConst(9, 224);
  emitRegOp(op::kUlt, 10, 52, 9);
  emitBranchIfNonZero(10, m3lt224);
  const int m3e0 = newLabel();
  emitConst(9, 224);
  emitRegOp(op::kEq, 10, 52, 9);
  emitBranchIfNonZero(10, m3e0);
  const int m3lt237 = newLabel();
  emitConst(9, 237);
  emitRegOp(op::kUlt, 10, 52, 9);
  emitBranchIfNonZero(10, m3lt237);
  const int m3ed = newLabel();
  emitConst(9, 237);
  emitRegOp(op::kEq, 10, 52, 9);
  emitBranchIfNonZero(10, m3ed);
  const int m3lt240 = newLabel();
  emitConst(9, 240);
  emitRegOp(op::kUlt, 10, 52, 9);
  emitBranchIfNonZero(10, m3lt240);
  const int m3f0 = newLabel();
  emitConst(9, 240);
  emitRegOp(op::kEq, 10, 52, 9);
  emitBranchIfNonZero(10, m3f0);
  const int m3lt244 = newLabel();
  emitConst(9, 244);
  emitRegOp(op::kUlt, 10, 52, 9);
  emitBranchIfNonZero(10, m3lt244);
  const int m3f4 = newLabel();
  emitConst(9, 244);
  emitRegOp(op::kEq, 10, 52, 9);
  emitBranchIfNonZero(10, m3f4);
  // else chars++ -> shortcut to next
  emitConst(9, 1);
  emitRegOp(op::kAdd, 45, 45, 9);
  emitJump(m3next);
  bindLabel(m3lt128);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 45, 45, 9);
  emitJump(m3next);
  bindLabel(m3lt194);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 45, 45, 9);
  emitJump(m3next);
  auto setNeed = [&](int needLabel, uint64_t needVal, uint64_t loVal, uint64_t hiVal) {
    (void)needLabel;
    emitConst(46, needVal);
    emitConst(47, 1);
    emitConst(48, loVal);
    emitConst(49, hiVal);
    emitJump(m3next);
  };
  bindLabel(m3lt224); setNeed(0, 1, 128, 191);
  bindLabel(m3e0); setNeed(0, 2, 160, 191);
  bindLabel(m3lt237); setNeed(0, 2, 128, 191);
  bindLabel(m3ed); setNeed(0, 2, 128, 159);
  bindLabel(m3lt240); setNeed(0, 2, 128, 191);
  bindLabel(m3f0); setNeed(0, 3, 144, 191);
  bindLabel(m3lt244); setNeed(0, 3, 128, 191);
  bindLabel(m3f4); setNeed(0, 3, 128, 143);
  bindLabel(m3need);
  // if byte >= lo && byte <= hi
  const int invalidCont = newLabel();
  emitRegOp(op::kUlt, 10, 52, 48);
  emitBranchIfNonZero(10, invalidCont);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 9, 49, 9); // hi+1
  emitRegOp(op::kUlt, 10, 52, 9); // byte < hi+1 => <=hi
  const int valid = newLabel();
  emitBranchIfNonZero(10, valid);
  bindLabel(invalidCont);
  // invalid continuation: chars += got; got=0; need=0; retry
  emitRegOp(op::kAdd, 45, 45, 47);
  emitConst(47, 0);
  emitConst(46, 0);
  emitJump(m3again);
  bindLabel(valid);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 47, 47, 9); // got++
  emitConst(9, 1);
  emitRegOp(op::kSub, 46, 46, 9); // need--
  const int m3notDone = newLabel();
  emitConst(9, 0);
  emitRegOp(op::kEq, 10, 46, 9);
  emitBranchIfZero(10, m3notDone);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 45, 45, 9);
  emitConst(47, 0);
  emitJump(m3next);
  bindLabel(m3notDone);
  emitConst(48, 128);
  emitConst(49, 191);
  bindLabel(m3next);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 44, 44, 9);
  emitJump(m3loop);
  bindLabel(m3end);
  // next = need | (got<<2) | ((lo-128)<<4) | ((hi-128)<<10)
  emitConst(9, 2);
  emitRegOp(op::kShl, 47, 47, 9);
  emitRegOp(op::kOr, 0, 46, 47);
  emitConst(9, 128);
  emitRegOp(op::kSub, 48, 48, 9);
  emitConst(9, 4);
  emitRegOp(op::kShl, 48, 48, 9);
  emitRegOp(op::kOr, 0, 0, 48);
  emitConst(9, 128);
  emitRegOp(op::kSub, 49, 49, 9);
  emitConst(9, 10);
  emitRegOp(op::kShl, 49, 49, 9);
  emitRegOp(op::kOr, 0, 0, 49);
  emitConst(9, 32);
  emitRegOp(op::kShl, 0, 0, 9);
  emitRegOp(op::kOr, 0, 0, 45);
  emitJump(done);

  // Mode 4: non-printable ASCII count.
  bindLabel(mode4);
  emitConst(44, 0);
  emitConst(45, 0);
  int m4loop = newLabel();
  int m4end = newLabel();
  const int m4next = newLabel();
  bindLabel(m4loop);
  emitRegOp(op::kUlt, 9, 44, 41);
  emitBranchIfZero(9, m4end);
  scanByteAt(9, 44);
  emitLoad(47, 9, 1, 0);
  const int m4printable = newLabel();
  for (const uint64_t value : {9ULL, 10ULL, 13ULL}) {
    emitConst(9, value);
    emitRegOp(op::kEq, 10, 47, 9);
    emitBranchIfNonZero(10, m4printable);
  }
  emitConst(9, 32);
  emitRegOp(op::kUlt, 10, 47, 9);
  const int m4notprint = newLabel();
  emitBranchIfNonZero(10, m4notprint);
  emitConst(9, 126);
  emitRegOp(op::kUlt, 10, 9, 47);
  emitBranchIfNonZero(10, m4notprint);
  bindLabel(m4printable);
  emitJump(m4next);
  bindLabel(m4notprint);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 45, 45, 9);
  bindLabel(m4next);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 44, 44, 9);
  emitJump(m4loop);
  bindLabel(m4end);
  emitMov(0, 45);
  emitJump(done);

  // Mode 5: count matching octet.
  bindLabel(mode5);
  emitConst(44, 0);
  emitConst(45, 0);
  emitConst(9, 0xff);
  emitRegOp(op::kAnd, 46, 43, 9);
  int m5loop = newLabel();
  int m5end = newLabel();
  bindLabel(m5loop);
  emitRegOp(op::kUlt, 9, 44, 41);
  emitBranchIfZero(9, m5end);
  scanByteAt(9, 44);
  emitLoad(47, 9, 1, 0);
  emitRegOp(op::kEq, 10, 47, 46);
  const int m5skip = newLabel();
  emitBranchIfZero(10, m5skip);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 45, 45, 9);
  bindLabel(m5skip);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 44, 44, 9);
  emitJump(m5loop);
  bindLabel(m5end);
  emitMov(0, 45);
  emitJump(done);

  // Mode 6: delimiter count + prefix after target delimiter.
  bindLabel(mode6);
  emitConst(44, 0);
  emitConst(45, 0);  // foundCount
  emitConst(46, 0);  // foundPrefix
  emitRegOp(op::kAnd, 47, 43, 0); // placeholder overwritten below
  emitConst(9, 0xff);
  emitRegOp(op::kAnd, 47, 43, 9); // delim
  emitConst(9, 8);
  emitRegOp(op::kShr, 48, 43, 9); // target
  int m6loop = newLabel();
  int m6end = newLabel();
  bindLabel(m6loop);
  emitRegOp(op::kUlt, 9, 44, 41);
  emitBranchIfZero(9, m6end);
  scanByteAt(9, 44);
  emitLoad(52, 9, 1, 0);
  emitRegOp(op::kEq, 10, 52, 47);
  const int m6skip = newLabel();
  emitBranchIfZero(10, m6skip);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 45, 45, 9);
  // if prefix==0 && foundCount==target -> prefix=i+1
  const int m6notTarget = newLabel();
  emitConst(9, 0);
  emitRegOp(op::kEq, 10, 46, 9);
  emitBranchIfZero(10, m6notTarget);
  emitRegOp(op::kEq, 10, 45, 48);
  emitBranchIfZero(10, m6notTarget);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 46, 44, 9);
  bindLabel(m6notTarget);
  bindLabel(m6skip);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 44, 44, 9);
  emitJump(m6loop);
  bindLabel(m6end);
  emitConst(9, 32);
  emitRegOp(op::kShl, 45, 45, 9);
  emitRegOp(op::kOr, 0, 45, 46);
  emitJump(done);

  // Mode 7: combined 7-word state -> returns 0.
  bindLabel(mode7);
  // r43 points to 7 x u64 state words.
  const auto stateWordOffset = [&](int word) -> int64_t {
    return static_cast<int64_t>(word) * (bitMemory_ ? 64 : 8);
  };
  emitConst(9, 1);
  emitRegOp(op::kAnd, 55, 43, 9); // unused placeholder; we load state below
  emitLoad(54, 43, 8, stateWordOffset(0));
  emitConst(9, 1);
  emitRegOp(op::kAnd, 54, 54, 9);  // inWord
  emitLoad(53, 43, 8, stateWordOffset(1));          // currentLine
  emitConst(9, 0xffffffffULL);
  emitRegOp(op::kAnd, 53, 53, 9);
  emitLoad(52, 43, 8, stateWordOffset(2));         // charState
  emitConst(9, 3);
  emitRegOp(op::kAnd, 46, 52, 9);  // need
  emitConst(9, 2);
  emitRegOp(op::kShr, 47, 52, 9);
  emitConst(9, 3);
  emitRegOp(op::kAnd, 47, 47, 9);  // got
  emitConst(9, 4);
  emitRegOp(op::kShr, 48, 52, 9);
  emitConst(9, 63);
  emitRegOp(op::kAnd, 48, 48, 9);
  emitConst(9, 128);
  emitRegOp(op::kAdd, 48, 48, 9);  // lo
  emitConst(9, 10);
  emitRegOp(op::kShr, 49, 52, 9);
  emitConst(9, 63);
  emitRegOp(op::kAnd, 49, 49, 9);
  emitConst(9, 128);
  emitRegOp(op::kAdd, 49, 49, 9);  // hi
  emitLoad(55, 43, 8, stateWordOffset(3));         // lines
  emitLoad(56, 43, 8, stateWordOffset(4));         // words
  emitLoad(57, 43, 8, stateWordOffset(5));         // chars
  emitLoad(58, 43, 8, stateWordOffset(6));         // longest
  emitConst(44, 0);                // i
  int m7loop = newLabel();
  int m7end = newLabel();
  int m7byte = newLabel();
  int m7again = newLabel();
  int m7next = newLabel();
  bindLabel(m7loop);
  emitRegOp(op::kUlt, 9, 44, 41);
  emitBranchIfZero(9, m7end);
  scanByteAt(9, 44);
  emitLoad(52, 9, 1, 0);
  // line/longest
  const int m7notNl = newLabel();
  const int m7afterLine = newLabel();
  emitConst(9, 10);
  emitRegOp(op::kEq, 10, 52, 9);
  emitBranchIfZero(10, m7notNl);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 55, 55, 9);
  emitRegOp(op::kUlt, 9, 58, 53);
  const int m7noLong = newLabel();
  emitBranchIfZero(9, m7noLong);
  emitMov(58, 53);
  bindLabel(m7noLong);
  emitConst(53, 0);
  emitJump(m7afterLine);
  bindLabel(m7notNl);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 53, 53, 9);
  bindLabel(m7afterLine);
  // words
  emitConst(59, 0); // blank flag
  for (const uint64_t blank : {9ULL, 10ULL, 11ULL, 12ULL, 13ULL, 32ULL}) {
    emitConst(9, blank);
    emitRegOp(op::kEq, 10, 52, 9);
    emitRegOp(op::kOr, 59, 59, 10);
  }
  const int m7blank = newLabel();
  const int m7afterWord = newLabel();
  emitBranchIfNonZero(59, m7blank);
  const int m7wordSet = newLabel();
  emitBranchIfNonZero(54, m7wordSet);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 56, 56, 9);
  emitConst(54, 1);
  bindLabel(m7wordSet);
  emitJump(m7afterWord);
  bindLabel(m7blank);
  emitConst(54, 0);
  bindLabel(m7afterWord);
  // UTF-8 state machine reusing regs 46..49, 51(byte), 60(tmp), 61(again)
  bindLabel(m7again);
  // Need a byte register separate from accumulators; use r51 = current octet.
  emitMov(51, 52);
  const int m7need = newLabel();
  emitConst(9, 0);
  emitRegOp(op::kUlt, 9, 9, 46);
  emitBranchIfNonZero(9, m7need);
  const int m7lt128 = newLabel();
  emitConst(9, 128);
  emitRegOp(op::kUlt, 10, 51, 9);
  emitBranchIfNonZero(10, m7lt128);
  const int m7lt194 = newLabel();
  emitConst(9, 194);
  emitRegOp(op::kUlt, 10, 51, 9);
  emitBranchIfNonZero(10, m7lt194);
  const int m7lt224 = newLabel();
  emitConst(9, 224);
  emitRegOp(op::kUlt, 10, 51, 9);
  emitBranchIfNonZero(10, m7lt224);
  const int m7e0 = newLabel();
  emitConst(9, 224);
  emitRegOp(op::kEq, 10, 51, 9);
  emitBranchIfNonZero(10, m7e0);
  const int m7lt237 = newLabel();
  emitConst(9, 237);
  emitRegOp(op::kUlt, 10, 51, 9);
  emitBranchIfNonZero(10, m7lt237);
  const int m7ed = newLabel();
  emitConst(9, 237);
  emitRegOp(op::kEq, 10, 51, 9);
  emitBranchIfNonZero(10, m7ed);
  const int m7lt240 = newLabel();
  emitConst(9, 240);
  emitRegOp(op::kUlt, 10, 51, 9);
  emitBranchIfNonZero(10, m7lt240);
  const int m7f0 = newLabel();
  emitConst(9, 240);
  emitRegOp(op::kEq, 10, 51, 9);
  emitBranchIfNonZero(10, m7f0);
  const int m7lt244 = newLabel();
  emitConst(9, 244);
  emitRegOp(op::kUlt, 10, 51, 9);
  emitBranchIfNonZero(10, m7lt244);
  const int m7f4 = newLabel();
  emitConst(9, 244);
  emitRegOp(op::kEq, 10, 51, 9);
  emitBranchIfNonZero(10, m7f4);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 57, 57, 9);
  emitJump(m7next);
  bindLabel(m7lt128); emitConst(9, 1); emitRegOp(op::kAdd, 57, 57, 9); emitJump(m7next);
  bindLabel(m7lt194); emitConst(9, 1); emitRegOp(op::kAdd, 57, 57, 9); emitJump(m7next);
  auto setNeed7 = [&](uint64_t needVal, uint64_t loVal, uint64_t hiVal) {
    emitConst(46, needVal);
    emitConst(47, 1);
    emitConst(48, loVal);
    emitConst(49, hiVal);
    emitJump(m7next);
  };
  bindLabel(m7lt224); setNeed7(1, 128, 191);
  bindLabel(m7e0); setNeed7(2, 160, 191);
  bindLabel(m7lt237); setNeed7(2, 128, 191);
  bindLabel(m7ed); setNeed7(2, 128, 159);
  bindLabel(m7lt240); setNeed7(2, 128, 191);
  bindLabel(m7f0); setNeed7(3, 144, 191);
  bindLabel(m7lt244); setNeed7(3, 128, 191);
  bindLabel(m7f4); setNeed7(3, 128, 143);
  bindLabel(m7need);
  const int m7valid = newLabel();
  const int m7invalid = newLabel();
  emitRegOp(op::kUlt, 10, 51, 48);
  emitBranchIfNonZero(10, m7invalid);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 9, 49, 9);
  emitRegOp(op::kUlt, 10, 51, 9);
  emitBranchIfNonZero(10, m7valid);
  bindLabel(m7invalid);
  emitRegOp(op::kAdd, 57, 57, 47);
  emitConst(47, 0);
  emitConst(46, 0);
  emitJump(m7again);
  bindLabel(m7valid);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 47, 47, 9);
  emitConst(9, 1);
  emitRegOp(op::kSub, 46, 46, 9);
  const int m7notDone = newLabel();
  emitConst(9, 0);
  emitRegOp(op::kEq, 10, 46, 9);
  emitBranchIfZero(10, m7notDone);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 57, 57, 9);
  emitConst(47, 0);
  emitJump(m7next);
  bindLabel(m7notDone);
  emitConst(48, 128);
  emitConst(49, 191);
  bindLabel(m7next);
  emitConst(9, 1);
  emitRegOp(op::kAdd, 44, 44, 9);
  emitJump(m7loop);
  bindLabel(m7end);
  // write state words: [inWord, currentLine, charState, lines, words, chars, longest]
  emitStore(43, 54, 8, stateWordOffset(0));
  emitStore(43, 53, 8, stateWordOffset(1));
  emitConst(9, 2);
  emitRegOp(op::kShl, 47, 47, 9);
  emitRegOp(op::kOr, 9, 46, 47);
  emitConst(9, 128);
  emitRegOp(op::kSub, 48, 48, 9);
  emitConst(9, 4);
  emitRegOp(op::kShl, 48, 48, 9);
  emitRegOp(op::kOr, 9, 9, 48);
  emitConst(9, 128);
  emitRegOp(op::kSub, 49, 49, 9);
  emitConst(9, 10);
  emitRegOp(op::kShl, 49, 49, 9);
  emitRegOp(op::kOr, 9, 9, 49);
  emitStore(43, 9, 8, stateWordOffset(2));
  emitStore(43, 55, 8, stateWordOffset(3));
  emitStore(43, 56, 8, stateWordOffset(4));
  emitStore(43, 57, 8, stateWordOffset(5));
  emitStore(43, 58, 8, stateWordOffset(6));
  emitConst(0, 0);
  emitJump(done);

  bindLabel(bad);
  emitConst(0, static_cast<uint64_t>(-22));
  emitRetReg(38);
  bindLabel(zero);
  emitConst(0, 0);
  emitRetReg(38);
  bindLabel(invalid);
  emitConst(0, static_cast<uint64_t>(-22));
  bindLabel(done);
  emitRetReg(38);
}

}  // namespace zcp3
}  // namespace obr
