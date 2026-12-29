#include "Generator.hpp"

#include <cstdint>
#include <cstring>

namespace obr {

void Generator::emit(const std::string& line) {
    out_ << line << "\n";
    sites_.push_back(site_);
    const bool call = line.rfind("call ", 0) == 0 || line == "ret" || (!line.empty() && line.back() == ':');
    const std::size_t dest = line.find(" r");
    const bool writesFrame = dest != std::string::npos && line.compare(dest, 3, " r4") == 0 && line.rfind("store", 0) != 0;
    if (call || writesFrame) frameHeld_ = false;
  }

void Generator::emitAddressValue(int reg, long long value) {
    emit(std::string(explicitReloc_ ? "place.addr r" : "place r") + std::to_string(reg) + ", " + std::to_string(value));
}

void Generator::copy(int dest, int src) {
    if (dest == src) return;
    emit("or r" + std::to_string(dest) + ", r" + std::to_string(src) + ", r" + std::to_string(src));
  }

std::string Generator::fresh(const std::string& prefix) { return prefix + std::to_string(labels_++); }

int Generator::frameBits() const { return (words_ + kTemps) * 64; }

void Generator::frameBase() {
    /* IRQ 入口的帧基址在 rbx（irq.hold 从 r1 抄入）。不能再读线程的 kFrame。 */
    if (irqFrame_) {
      emit("irq.frame");
      return;
    }
    emit("load.64 r4, " + std::to_string(kFrame));
  }

void Generator::emitLea(int dest, int base, long long bits) {
    // 字段赋值会原地形成 r0 = r0 + offset。链接映像的 lea 被展开成
    // place dest, offset; add dest, base, dest，同寄存器时第一条就覆盖了基址。
    // r5 是地址生成专用的临时寄存器，在生成阶段选它，不劫持手写 ZAP 的寄存器。
    if (dest == base || bits < -2147483648LL || bits > 2147483647LL) {
      if (base == 5) fail("地址计算不能覆盖临时基址 r5");
      emit("place r5, " + std::to_string(bits));
      emit("add r" + std::to_string(dest) + ", r" + std::to_string(base) + ", r5");
      return;
    }
    emit("lea r" + std::to_string(dest) + ", r" + std::to_string(base) + ", " + std::to_string(bits));
  }

void Generator::address(int slot) {
    slot = locate(slot);
    if (slot < 0) {
      const bool held = frameHeld_;
      emitAddressValue(5, kStatic + (-slot - 1) * 128 + 64);
      frameHeld_ = held;
      return;
    }
    if (!frameHeld_) frameBase();
    emitLea(5, 4, static_cast<long long>(slot) * 64);
    frameHeld_ = true;
  }

/* M-D：volatile 访问以未登记助记符面发射（vld./vst.）——编码与 ldi./sti. 相同
   （assembler 里是同一张表的别名），Peephole 不认识它们：合并/删读/转发/折叠
   四个危险优化按未知助记符全屏蔽（liveOf=Clobber、forward=clearAll）。 */
void Generator::emitStore(TypeKind type, bool volatileAccess) {
    const char* head = volatileAccess ? "vst." : "sti.";
    if (type == TypeKind::Float || type == TypeKind::Double) emit(std::string(head) + "f64 r0, r5");
    else if (type == TypeKind::Short || type == TypeKind::UShort) emit(std::string(head) + "16 r0, r5");
    else if (type == TypeKind::Int || type == TypeKind::Char || type == TypeKind::UInt) emit(std::string(head) + "32 r0, r5");
    else if (type == TypeKind::Long || type == TypeKind::ULong || type == TypeKind::Ptr || type == TypeKind::Interface || type == TypeKind::String) emit(std::string(head) + "64 r0, r5");
    else emit(std::string(head) + "64 r0, r5");
  }

void Generator::emitLoad(TypeKind type, bool volatileAccess, int dest) {
    const char* head = volatileAccess ? "vld." : "ldi.";
    const std::string reg = "r" + std::to_string(dest) + ", r5";
    if (type == TypeKind::Float || type == TypeKind::Double) emit(std::string(head) + "f64 " + reg);
    else if (type == TypeKind::Short || type == TypeKind::UShort) emit(std::string(head) + "16 " + reg);
    else if (type == TypeKind::Int || type == TypeKind::Char || type == TypeKind::UInt) emit(std::string(head) + "32 " + reg);
    else if (type == TypeKind::Long || type == TypeKind::ULong || type == TypeKind::Ptr || type == TypeKind::Interface || type == TypeKind::String) emit(std::string(head) + "64 " + reg);
    else emit(std::string(head) + "64 " + reg);
    if (type == TypeKind::UShort || type == TypeKind::UInt || type == TypeKind::ULong) {
      const int scratch = dest == 6 ? 5 : 6;
      const char* mask = type == TypeKind::UShort ? "65535"
        : (type == TypeKind::UInt ? "4294967295" : "18446744073709551615");
      emit("place r" + std::to_string(scratch) + ", " + mask);
      emit("and r" + std::to_string(dest) + ", r" + std::to_string(dest) + ", r" + std::to_string(scratch));
    }
  }

/* 手写 ZAP 里的 0 号核心帧指针字按当前布局改写。
   -pie 的帧在用户窗口，-slot 的帧在该核心槽上。原样留下 70729728 时，
   用户程序装入后会读到窗口里另一处，字段运算不再返回。 */
std::string frameWord(const std::string& line) {
  const std::string anchor = std::to_string(obr::layout::kFrameAtBits);
  if (line.size() <= anchor.size() || line.compare(line.size() - anchor.size(), anchor.size(), anchor) != 0) {
    return line;
  }
  const std::size_t space = line.rfind(' ');
  if (space == std::string::npos || space + 1 + anchor.size() != line.size()) return line;
  const std::size_t headEnd = line.find(' ');
  if (headEnd == std::string::npos) return line;
  const std::string head = line.substr(0, headEnd);
  if (head != "load.64" && head != "store.64") return line;
  return line.substr(0, space + 1) + std::to_string(kFrame);
}

void Generator::emitZap(const std::string& body, int startLine) {
    const int saved = site_.line;
    int current = startLine;
    std::size_t index = 0;
    while (index < body.size()) {
      std::size_t end = body.find('\n', index);
      if (end == std::string::npos) end = body.size();
      std::string line = body.substr(index, end - index);
      const std::size_t trim = line.find_first_not_of(" \t");
      if (trim == std::string::npos) line.clear();
      else if (trim > 0) line = line.substr(trim);
      if (!line.empty()) {
        if (current > 0) site_.line = current;
        emit(frameWord(line));
      }
      const bool broke = end < body.size();
      index = broke ? end + 1 : end;
      if (broke && current > 0) current += 1;
    }
    site_.line = saved;
    frameHeld_ = false;
  }

void Generator::storeSlot(int slot, TypeKind type) {
    address(slot);
    emitStore(type);
  }

void Generator::loadSlot(int slot, TypeKind type) {
    address(slot);
    emitLoad(type);
  }

int Generator::spill() {
    const int slot = words_ + temp_;
    temp_ += 1;
    if (temp_ > kTemps) fail("表达式临时槽不够");
    storeSlot(slot, TypeKind::Long);
    temp_ -= 1;
    return slot;
  }

void Generator::hold() {
  temp_ += 1;
  if (temp_ > kTemps) fail("表达式临时槽不够");
}

void Generator::release() { temp_ -= 1; }

int Generator::keep(int reg) {
    copy(0, reg);
    const int slot = words_ + temp_;
    hold();
    storeSlot(slot, TypeKind::Long);
    return slot;
  }

}  // namespace obr
