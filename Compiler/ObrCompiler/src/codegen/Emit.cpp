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
    if (bits < -2147483648LL || bits > 2147483647LL) {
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
      emit("place r5, " + std::to_string(kStatic + (-slot - 1) * 128 + 64));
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
    else if (type == TypeKind::Short) emit(std::string(head) + "16 r0, r5");
    else if (type == TypeKind::Int || type == TypeKind::Char) emit(std::string(head) + "32 r0, r5");
    else if (type == TypeKind::Long || type == TypeKind::Ptr || type == TypeKind::Interface || type == TypeKind::String) emit(std::string(head) + "64 r0, r5");
    else emit(std::string(head) + "64 r0, r5");
  }

void Generator::emitLoad(TypeKind type, bool volatileAccess, int dest) {
    const char* head = volatileAccess ? "vld." : "ldi.";
    const std::string reg = "r" + std::to_string(dest) + ", r5";
    if (type == TypeKind::Float || type == TypeKind::Double) emit(std::string(head) + "f64 " + reg);
    else if (type == TypeKind::Short) emit(std::string(head) + "16 " + reg);
    else if (type == TypeKind::Int || type == TypeKind::Char) emit(std::string(head) + "32 " + reg);
    else if (type == TypeKind::Long || type == TypeKind::Ptr || type == TypeKind::Interface || type == TypeKind::String) emit(std::string(head) + "64 " + reg);
    else emit(std::string(head) + "64 " + reg);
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
        emit(line);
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
