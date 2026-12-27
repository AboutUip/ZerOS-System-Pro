#include "NativeImage.hpp"

#include "../Diagnostic.hpp"
#include "../codegen/Layout.hpp"
#include "Native.hpp"

#include <cstdint>
#include <fstream>
#include <sstream>
#include <string>
#include <vector>

namespace obr {
namespace {

constexpr int kScratch = 11;

struct EscapeForm {
  const char* name;
  int opcode;
  int registers;
};

struct WideForm {
  const char* name;
  int opcode;
  int registers;
};

const EscapeForm kEscape[] = {
    {"gate", 0x02, 0},
    {"yield", 0x0A, 0},
    {"gpu.present", 0x11, 0},
    {"core", 0x01, 1},
    {"schedule", 0x06, 1},
    {"release", 0x07, 1},
    {"slice", 0x09, 1},
    {"dwell", 0x1B, 1},
    {"pass", 0x03, 2},
    {"take", 0x04, 2},
    {"svc", 0x05, 2},
    {"capture", 0x0D, 2},
    {"restore", 0x0E, 2},
    {"hertz", 0x0F, 2},
    {"inbox", 0x1C, 2},
    {"port.state", 0x16, 2},
    {"munmap", 0x1A, 2},
    {"bound", 0x08, 3},
    {"install", 0x0C, 3},
    {"admit", 0x1E, 3},
    {"xchg", 0x14, 3},
    {"port.char", 0x17, 3},
    {"query", 0x0B, 4},
    {"attach", 0x10, 4},
    {"mmap", 0x19, 4},
    {"fill", 0x1D, 4},
    {"move", 0x3E, 4},
    {"spread", 0x43, 6},
    {"repeat", 0x44, 4},
    {"span", 0x45, 5},
    {"scanv", 0x46, 5},
    {"compare", 0x47, 4},
    {"sum16", 0x48, 4},
    {"prod", 0x40, 5},
    {"mac", 0x41, 5},
    {"wxor", 0x42, 4},
    {"port.byte", 0x18, 4},
    {"gpu.character", 0x12, 5},
    {"gpu.accel", 0x13, 6},
    {"carry", 0x15, 6},
    {"offer", 0x1F, 6},
    {"tag", 0x20, 2},
    {"pass.task", 0x21, 3},
    {"trap.return", 0x22, 1},
    {"trap.arm", 0x23, 2},
    {"trap.disarm", 0x24, 0},
    {"ap.boot", 0x25, 2},
    {"zap.trap.load", 0x26, 5},
    {"zap.trap.arm", 0x27, 3},
    {"zap.trap.disarm", 0x28, 2},
    {"ipi.send", 0x29, 4},
    {"online.mask", 0x2A, 1},
    {"zap.trap.stats", 0x2B, 2},
    {"ap.boot.core", 0x2C, 3},
    {"ap.boot.direct", 0x2D, 2},
    {"smp.load", 0x3A, 2},
    {"smp.store", 0x3B, 2},
    {"smp.cas", 0x3C, 4},
    {"smp.add", 0x3D, 3},
    {"tvbr.get", 0x2E, 1},
    {"tvbr.set", 0x2F, 2},
    {"irq.mask", 0x30, 2},
    {"irq.wait.gen", 0x34, 3},
    {"irq.wait.arm", 0x35, 6},
    {"irq.wait.cancel", 0x36, 2},
    {"irq.wait.complete", 0x37, 3},
    {"irq.wait.active", 0x38, 3},
    {"irq.wait.take", 0x39, 3},
    {"irq.unmask", 0x31, 2},
    {"irq.eoi", 0x32, 2},
    {"irq.nesting", 0x33, 1},
};

const WideForm kWide[] = {
    {"add", 0x01, 3},  {"sub", 0x02, 3},  {"and", 0x03, 3},  {"or", 0x04, 3},
    {"xor", 0x05, 3},  {"mul", 0x06, 3},  {"div", 0x07, 3},  {"mod", 0x08, 3},
    {"udiv", 0x09, 3}, {"umod", 0x0A, 3}, {"shl", 0x0B, 3},  {"shr", 0x0C, 3},
    {"eq", 0x0D, 3},   {"lt", 0x0E, 3},   {"le", 0x0F, 3},   {"gt", 0x10, 3},
    {"ge", 0x11, 3},   {"not", 0x12, 2},  {"itof", 0x13, 2}, {"fadd", 0x14, 3},
    {"fsub", 0x15, 3}, {"fmul", 0x16, 3}, {"fdiv", 0x17, 3}, {"fpow", 0x18, 3},
    {"fmod", 0x19, 3}, {"feq", 0x1A, 3},
};

const WideForm kIndirect[] = {
    {"ldi.64", 0x20, 0},    {"sti.64", 0x21, 1},    {"ldi.octet", 0x22, 0},
    {"sti.octet", 0x23, 1}, {"ldi.16", 0x24, 0},    {"sti.16", 0x25, 1},
    {"ldi.32", 0x26, 0},    {"sti.32", 0x27, 1},    {"ldi.f64", 0x28, 0},
    {"sti.f64", 0x29, 1},   {"ldi.f32", 0x2A, 0},   {"sti.f32", 0x2B, 1},
    /* M-D：volatile 访问面别名（vld./vst.）——与 ldi./sti. 同一编码（未登记助记符面，
       供 Peephole 屏蔽用；原生映像按同一指令编）。 */
    {"vld.64", 0x20, 0},    {"vst.64", 0x21, 1},    {"vld.octet", 0x22, 0},
    {"vst.octet", 0x23, 1}, {"vld.16", 0x24, 0},    {"vst.16", 0x25, 1},
    {"vld.32", 0x26, 0},    {"vst.32", 0x27, 1},    {"vld.f64", 0x28, 0},
    {"vst.f64", 0x29, 1},   {"vld.f32", 0x2A, 0},   {"vst.f32", 0x2B, 1},
};

void appendByte(std::vector<uint8_t>& out, uint8_t value) { out.push_back(value); }

void append32(std::vector<uint8_t>& out, uint32_t value) {
  for (int shift = 0; shift < 32; shift += 8) {
    appendByte(out, static_cast<uint8_t>((value >> shift) & 0xff));
  }
}

void append16(std::vector<uint8_t>& out, uint16_t value) {
  appendByte(out, static_cast<uint8_t>(value & 0xff));
  appendByte(out, static_cast<uint8_t>((value >> 8) & 0xff));
}

void append64(std::vector<uint8_t>& out, uint64_t value) {
  for (int shift = 0; shift < 64; shift += 8) {
    appendByte(out, static_cast<uint8_t>((value >> shift) & 0xff));
  }
}

std::vector<std::string> tokensOf(const std::string& line) {
  std::vector<std::string> parts;
  std::string current;
  for (char item : line) {
    if (item == ' ' || item == '\t' || item == ',') {
      if (!current.empty()) {
        parts.push_back(current);
        current.clear();
      }
    } else {
      current.push_back(item);
    }
  }
  if (!current.empty()) parts.push_back(current);
  return parts;
}

bool parseUnsigned(const std::string& token, uint64_t& value) {
  if (token.empty()) return false;
  int base = 10;
  std::size_t index = 0;
  if (token.size() > 2 && token[0] == '0' && (token[1] == 'x' || token[1] == 'X')) {
    base = 16;
    index = 2;
  }
  if (index >= token.size()) return false;
  value = 0;
  for (; index < token.size(); index += 1) {
    const char item = token[index];
    int digit = -1;
    if (item >= '0' && item <= '9') digit = item - '0';
    else if (item >= 'a' && item <= 'f') digit = item - 'a' + 10;
    else if (item >= 'A' && item <= 'F') digit = item - 'A' + 10;
    if (digit < 0 || digit >= base) return false;
    if (value > (UINT64_MAX - static_cast<uint64_t>(digit)) / static_cast<uint64_t>(base)) return false;
    value = value * static_cast<uint64_t>(base) + static_cast<uint64_t>(digit);
  }
  return true;
}

uint64_t bitsOf(const std::string& token) {
  bool negative = false;
  std::string body = token;
  if (!body.empty() && body[0] == '-') {
    negative = true;
    body = body.substr(1);
  }
  uint64_t magnitude = 0;
  if (!parseUnsigned(body, magnitude)) fail("立即数无法识别 " + token);
  if (!negative) return magnitude;
  if (magnitude > 0x8000000000000000ull) fail("立即数小于有符号 64 位 " + token);
  if (magnitude == 0) return 0;
  return ~magnitude + 1;
}

int zapReg(const std::string& token) {
  if (token.size() != 2 || token[0] != 'r' || token[1] < '0' || token[1] > '7') {
    fail("寄存器无法识别 " + token);
  }
  /* rax、rdi、rsi、rdx、rcx、r8、r9、r10。六个整数参数是 rdi 到 r9，返回值在 rax。 */
  static const int map[8] = {0, 7, 6, 2, 1, 8, 9, 10};
  return map[token[1] - '0'];
}

int scaleImmediate(const std::string& token) {
  uint64_t value = 0;
  if (!parseUnsigned(token, value) || (value != 1 && value != 2 && value != 4 && value != 8)) {
    fail("比例只能是 1、2、4、8");
  }
  return static_cast<int>(value);
}

int dispImmediate(const std::string& token) {
  const int64_t value = static_cast<int64_t>(bitsOf(token));
  if (value < -2147483648LL || value > 2147483647LL) fail("位移放不进 32 位 " + token);
  return static_cast<int>(value);
}

uint32_t jumpIndex(const std::string& token) {
  uint64_t value = 0;
  if (!parseUnsigned(token, value) || value > 0xffffffffull) fail("跳转目标放不进 32 位 " + token);
  return static_cast<uint32_t>(value);
}

const EscapeForm* findEscape(const std::string& name) {
  for (const EscapeForm& item : kEscape) {
    if (name == item.name) return &item;
  }
  return nullptr;
}

const WideForm* findWide(const std::string& name) {
  for (const WideForm& item : kWide) {
    if (name == item.name) return &item;
  }
  return nullptr;
}

const WideForm* findIndirect(const std::string& name) {
  for (const WideForm& item : kIndirect) {
    if (name == item.name) return &item;
  }
  return nullptr;
}

bool absoluteMemory(const std::string& name) {
  return name.rfind("load.", 0) == 0 || name.rfind("store.", 0) == 0;
}

const WideForm* absoluteAsIndirect(const std::string& name) {
  if (name.rfind("load.", 0) == 0) return findIndirect("ldi." + name.substr(5));
  if (name.rfind("store.", 0) == 0) return findIndirect("sti." + name.substr(6));
  return nullptr;
}

enum class Kind { Bias, Restore, IrqMove, Halt, Return, Place, Jump, Call, Absolute, Indirect, Wide, Escape, Scale, LeaBase, SwitchTable, ItableCall, FnAddr, FnCall };

struct Plan {
  Kind kind = Kind::Halt;
  int opcode = 0;
  int registers = 0;
  int size = 0;
  /** switch.table 的 case 数。 */
  int count = 0;
};

bool supported(const std::vector<std::string>& parts) {
  if (parts.empty()) return false;
  const std::string& head = parts[0];
  if (head == "rsp.bias" || head == "rsp.restore" || head == "irq.hold" || head == "irq.frame" || head == "halt" || head == "place") {
    return parts.size() == (head == "place" ? 3 : 1);
  }
  if (head == "jmp") return parts.size() == 2;
  if (head == "jz" || head == "jnz" || head == "link" || head == "call") return parts.size() == 3;
  if (head == "switch.table") return parts.size() >= 4;
  if (head == "itable.call") return parts.size() >= 5;
  /* M-F：函数指针取址（fnaddr rD, 步号）与间接调用（fncall rN[, 返回标号]）。 */
  if (head == "fnaddr") return parts.size() == 3;
  if (head == "fncall") return parts.size() == 2 || parts.size() == 3;
  if (head == "aidx") {
    if (parts.size() == 4) return true;
    return parts.size() == 5 && (parts[4] == "0" || parts[4] == "1");
  }
  if (head == "lea") return parts.size() == 4 || parts.size() == 6;
  if (head == "load.scale" || head == "store.scale") return parts.size() == 6;
  if (absoluteMemory(head)) return parts.size() == 3 && absoluteAsIndirect(head) != nullptr;
  const WideForm* indirect = findIndirect(head);
  if (indirect != nullptr) return parts.size() == 3;
  const WideForm* wide = findWide(head);
  if (wide != nullptr) return static_cast<int>(parts.size()) == wide->registers + 1;
  const EscapeForm* escape = findEscape(head);
  return escape != nullptr && static_cast<int>(parts.size()) == escape->registers + 1;
}

Plan planOf(const std::vector<std::string>& parts) {
  const std::string& head = parts[0];
  Plan plan;
  if (head == "rsp.bias" || head == "rsp.restore") {
    if (parts.size() != 1) fail("无法编码 " + head);
    plan.kind = head == "rsp.bias" ? Kind::Bias : Kind::Restore;
    plan.size = 4;
    return plan;
  }
  /* irq.hold：mov rbx, rdi。irq.frame：mov rcx, rbx。都不是 Obr 语法。
     rbx 不在 r0–r7 里，处理函数改普通寄存器时帧基址还在。 */
  if (head == "irq.hold" || head == "irq.frame") {
    if (parts.size() != 1) fail("无法编码 " + head);
    plan.kind = Kind::IrqMove;
    plan.opcode = head == "irq.hold" ? 0 : 1;
    plan.size = 3;
    return plan;
  }
  if (head == "halt") {
    if (parts.size() != 1) fail("无法编码 halt");
    plan.kind = Kind::Halt;
    plan.size = 1;
    return plan;
  }
  if (head == "jmp") {
    if (parts.size() != 2) fail("无法编码 jmp");
    plan.kind = Kind::Return;
    plan.size = 1;
    return plan;
  }
  if (head == "place") {
    if (parts.size() != 3) fail("无法编码 place");
    plan.kind = Kind::Place;
    plan.size = 10;
    return plan;
  }
  if (head == "switch.table") {
    if (parts.size() < 4) fail("switch.table 缺少 case");
    plan.kind = Kind::SwitchTable;
    plan.count = static_cast<int>(parts.size()) - 4;
    /* 54 字节分派前缀加每项 4 字节相对偏移。 */
    plan.size = 54 + plan.count * 4;
    return plan;
  }
  if (head == "itable.call") {
    if (parts.size() < 5) fail("itable.call 缺少方法项");
    plan.kind = Kind::ItableCall;
    plan.count = static_cast<int>(parts.size()) - 4;
    /* 51 字节查表/调用前缀、每项 8 字节方法位地址、末尾 1 字节 halt。 */
    plan.size = 52 + plan.count * 8;
    return plan;
  }
  if (head == "fnaddr") {
    if (parts.size() != 3) fail("无法编码 fnaddr");
    plan.kind = Kind::FnAddr;
    plan.size = 10;
    return plan;
  }
  if (head == "fncall") {
    if (parts.size() != 2 && parts.size() != 3) fail("无法编码 fncall");
    plan.kind = Kind::FnCall;
    /* FF /2 是 call r/m64：rdi 到 r10 用 REX.B 前缀，指令长 2 或 3 字节。 */
    plan.opcode = zapReg(parts[1]);
    plan.size = plan.opcode >= 8 ? 3 : 2;
    return plan;
  }
  if (head == "aidx") {
    if (parts.size() != 4 && !(parts.size() == 5 && (parts[4] == "0" || parts[4] == "1"))) fail("无法编码 aidx");
    plan.kind = Kind::Escape;
    plan.opcode = 0x3F;
    plan.registers = 3;
    plan.size = 6;
    plan.count = parts.size() == 5 && parts[4] == "1" ? 1 : 0;
    return plan;
  }
  if (head == "jz" || head == "jnz") {
    if (parts.size() != 3) fail("无法编码 " + head);
    plan.kind = Kind::Jump;
    plan.opcode = head == "jz" ? 0x84 : 0x85;
    /* test 3 字节 + jcc 6 字节。是否为 0 只看低 64 位，与原来的 ZF 相同。 */
    plan.size = 9;
    return plan;
  }
  if (head == "link" || head == "call") {
    if (parts.size() != 3) fail("无法编码 " + head);
    plan.kind = Kind::Call;
    plan.size = 5;
    return plan;
  }
  if (head == "lea" && parts.size() == 4) {
    const int64_t disp = static_cast<int64_t>(bitsOf(parts[3]));
    if (disp < static_cast<int64_t>(INT32_MIN) || disp > static_cast<int64_t>(INT32_MAX)) fail("lea 位移放不进 32 位");
    const std::vector<uint8_t> bytes = nativeLeaBase(zapReg(parts[1]), zapReg(parts[2]), static_cast<int>(disp));
    if (bytes.empty()) fail("无法编码 lea");
    plan.kind = Kind::LeaBase;
    plan.size = static_cast<int>(bytes.size());
    return plan;
  }
  if (head == "lea" || head == "load.scale" || head == "store.scale") {
    if (parts.size() != 6) fail("无法编码 " + head);
    plan.kind = Kind::Scale;
    /* disp8 用 5 字节（mod=01），disp32 用 8 字节（mod=10）。 */
    const int64_t disp = static_cast<int64_t>(bitsOf(parts[5]));
    plan.size = (disp >= -128 && disp <= 127) ? 5 : 8;
    return plan;
  }
  if (absoluteMemory(head)) {
    if (parts.size() != 3 || absoluteAsIndirect(head) == nullptr) fail("无法编码 " + head);
    plan.kind = Kind::Absolute;
    plan.size = 16;
    return plan;
  }
  const WideForm* indirect = findIndirect(head);
  if (indirect != nullptr) {
    if (parts.size() != 3) fail("无法编码 " + head);
    plan.kind = Kind::Indirect;
    plan.opcode = indirect->opcode;
    plan.size = 6;
    return plan;
  }
  const WideForm* wide = findWide(head);
  if (wide != nullptr) {
    if (static_cast<int>(parts.size()) != wide->registers + 1) fail("无法编码 " + head);
    plan.kind = Kind::Wide;
    plan.opcode = wide->opcode;
    plan.registers = wide->registers;
    plan.size = 6;
    return plan;
  }
  const EscapeForm* escape = findEscape(head);
  if (escape == nullptr || static_cast<int>(parts.size()) != escape->registers + 1) fail("无法编码 " + head);
  plan.kind = Kind::Escape;
  plan.opcode = escape->opcode;
  plan.registers = escape->registers;
  plan.size = 3 + escape->registers;
  return plan;
}

void appendRel(std::vector<uint8_t>& out, int64_t next, int64_t target) {
  const int64_t rel = target - next;
  if (rel < -2147483648ll || rel > 2147483647ll) fail("相对位移放不进 32 位");
  append32(out, static_cast<uint32_t>(static_cast<int32_t>(rel)));
}

void appendWide(std::vector<uint8_t>& out, int opcode, int dest, int left, int right) {
  appendByte(out, 0x0F);
  appendByte(out, 0x3E);
  appendByte(out, static_cast<uint8_t>(opcode));
  appendByte(out, static_cast<uint8_t>(dest));
  appendByte(out, static_cast<uint8_t>(left));
  appendByte(out, static_cast<uint8_t>(right));
}

/* M-F：函数指针伪指令的原生编码（fnaddr 取代码位地址、fncall = call r/m64）。
   拆成独立函数，保持 emitOne 的任务域可读且不越过 200 行结构红线。 */
bool emitFnPseudo(std::vector<uint8_t>& out, const std::vector<std::string>& parts, const Plan& plan, const std::vector<int>& starts) {
  if (plan.kind == Kind::FnAddr) {
    /* 函数地址 = 原生映像里的代码位地址（12 个八位组文件头 + 代码偏移，再乘 8）。 */
    const uint32_t step = jumpIndex(parts[2]);
    if (step >= starts.size()) fail("fnaddr 目标越出映像");
    const uint64_t bit = (static_cast<uint64_t>(12) + static_cast<uint64_t>(starts[step])) * 8;
    const std::vector<uint8_t> bytes = nativeMovImm(zapReg(parts[1]), bit);
    out.insert(out.end(), bytes.begin(), bytes.end());
    return true;
  }
  if (plan.kind == Kind::FnCall) {
    /* FF /2 = call r/m64：压硬件返回地址，与 callee 的 ret（C3）配对。
       返回标号只给链接映像的 place r7 用，原生映像不看。 */
    if (plan.opcode >= 8) appendByte(out, 0x41);
    appendByte(out, 0xFF);
    appendByte(out, static_cast<uint8_t>(0xD0 | (plan.opcode & 7)));
    return true;
  }
  return false;
}

void writeLeaBase(std::vector<uint8_t>& out, const std::vector<std::string>& parts, const Plan& plan) {
  const int64_t disp = static_cast<int64_t>(bitsOf(parts[3]));
  const std::vector<uint8_t> bytes = nativeLeaBase(zapReg(parts[1]), zapReg(parts[2]), static_cast<int>(disp));
  if (bytes.size() != static_cast<std::size_t>(plan.size)) fail("无法编码 lea");
  out.insert(out.end(), bytes.begin(), bytes.end());
}

/* jz/jnz：test 该寄存器自身，再按 ZF 跳。不再先把 r11 清零再与它比较。 */
void emitTestJump(std::vector<uint8_t>& out, const std::vector<std::string>& parts, const Plan& plan, int64_t at, const std::vector<int>& starts) {
  const uint32_t index = jumpIndex(parts[2]);
  if (index >= starts.size()) fail("跳转目标越出映像");
  const int reg = zapReg(parts[1]);
  appendByte(out, static_cast<uint8_t>(0x48 | (reg >= 8 ? 0x05 : 0)));
  appendByte(out, 0x85);
  appendByte(out, static_cast<uint8_t>(0xC0 | ((reg & 7) << 3) | (reg & 7)));
  appendByte(out, 0x0F);
  appendByte(out, static_cast<uint8_t>(plan.opcode));
  appendRel(out, at + plan.size, starts[index]);
}

void emitAidx(std::vector<uint8_t>& out, const std::vector<std::string>& parts, const Plan& plan) {
  if (parts[0] != "aidx") fail("无法编码 aidx");
  int dest = zapReg(parts[1]);
  /* 第 7 位是给编译器的失败报告：越界不停止，r1 写成 0 或 1。结果不能占用 r1。 */
  if (plan.count != 0) {
    if (dest == 7) fail("aidx 报告成功时结果寄存器不能是 r1");
    dest |= 0x80;
  }
  appendByte(out, 0x0F);
  appendByte(out, 0x3F);
  appendByte(out, 0x3F);
  appendByte(out, static_cast<uint8_t>(dest));
  appendByte(out, static_cast<uint8_t>(zapReg(parts[2])));
  appendByte(out, static_cast<uint8_t>(zapReg(parts[3])));
}

void emitOne(std::vector<uint8_t>& out, const std::vector<std::string>& parts, const Plan& plan, int64_t at, const std::vector<int>& starts) {
  if (parts[0] == "aidx") { emitAidx(out, parts, plan); return; }
  if (plan.kind == Kind::LeaBase) { writeLeaBase(out, parts, plan); return; }
  if (emitFnPseudo(out, parts, plan, starts)) return;
  if (plan.kind == Kind::Bias) {
    const uint8_t bytes[] = {0x48, 0x83, 0xEC, 0x08};
    out.insert(out.end(), bytes, bytes + 4);
    return;
  }
  if (plan.kind == Kind::IrqMove) {
    const uint8_t hold[] = {0x48, 0x89, 0xFB};
    const uint8_t frame[] = {0x48, 0x89, 0xD9};
    const uint8_t* bytes = plan.opcode == 0 ? hold : frame;
    out.insert(out.end(), bytes, bytes + 3);
    return;
  }
  if (plan.kind == Kind::Restore) {
    const uint8_t bytes[] = {0x48, 0x83, 0xC4, 0x08};
    out.insert(out.end(), bytes, bytes + 4);
    return;
  }
  if (plan.kind == Kind::Halt) {
    appendByte(out, 0xF4);
    return;
  }
  if (plan.kind == Kind::Return) {
    const int reg = zapReg(parts[1]);
    if (reg != 9 && reg != 10) fail("返回只能从链接寄存器");
    appendByte(out, 0xC3);
    return;
  }
  if (plan.kind == Kind::Place) {
    const std::vector<uint8_t> bytes = nativeMovImm(zapReg(parts[1]), bitsOf(parts[2]));
    out.insert(out.end(), bytes.begin(), bytes.end());
    return;
  }
  if (plan.kind == Kind::SwitchTable) {
    if (zapReg(parts[1]) != 0) fail("switch.table 只接受 r0");
    const int64_t min = static_cast<int64_t>(bitsOf(parts[2]));
    if (min < INT32_MIN || min > INT32_MAX) fail("switch.table 最小值放不进 32 位");
    if (plan.count < 1 || plan.count > 0x3fffffff) fail("switch.table case 数不对");
    const uint32_t defaultIndex = jumpIndex(parts[3]);
    if (defaultIndex >= starts.size()) fail("switch.table 默认目标越出映像");
    appendByte(out, 0x48);
    appendByte(out, 0x81);
    appendByte(out, 0xF8);
    append32(out, static_cast<uint32_t>(min));
    appendByte(out, 0x0F);
    appendByte(out, 0x8C);
    appendRel(out, at + 13, starts[defaultIndex]);
    appendByte(out, 0x48);
    appendByte(out, 0x81);
    appendByte(out, 0xE8);
    append32(out, static_cast<uint32_t>(min));
    appendByte(out, 0x48);
    appendByte(out, 0x81);
    appendByte(out, 0xF8);
    append32(out, static_cast<uint32_t>(plan.count));
    appendByte(out, 0x0F);
    appendByte(out, 0x8D);
    appendRel(out, at + 33, starts[defaultIndex]);
    const uint8_t lea[] = {0x4C, 0x8D, 0x1D, 0x0E, 0x00, 0x00, 0x00};
    out.insert(out.end(), lea, lea + sizeof(lea));
    /* 32 位 load 零扩展；原生执行器只支持寄存器形式的 movsxd，不支持内存形式。 */
    const uint8_t load[] = {0x41, 0x8B, 0x04, 0x83};
    out.insert(out.end(), load, load + sizeof(load));
    const uint8_t add[] = {0x49, 0x01, 0xC3};
    out.insert(out.end(), add, add + sizeof(add));
    /* 表里存字节偏移，跳转前换成位地址。 */
    const uint8_t shift[] = {0x49, 0xC1, 0xE3, 0x03};
    out.insert(out.end(), shift, shift + sizeof(shift));
    const uint8_t jump[] = {0x49, 0xFF, 0xE3};
    out.insert(out.end(), jump, jump + sizeof(jump));
    const int64_t tableStart = at + 54;
    for (int index = 0; index < plan.count; index += 1) {
      const uint32_t target = jumpIndex(parts[static_cast<std::size_t>(index + 4)]);
      if (target >= starts.size()) fail("switch.table 目标越出映像");
      const int64_t rel = static_cast<int64_t>(starts[target]) - tableStart;
      if (rel < INT32_MIN || rel > INT32_MAX) fail("switch.table 偏移放不进 32 位");
      append32(out, static_cast<uint32_t>(rel));
    }
    return;
  }
  if (plan.kind == Kind::ItableCall) {
    if (zapReg(parts[1]) != 0) fail("itable.call 只接受 r0");
    const int64_t min = static_cast<int64_t>(bitsOf(parts[2]));
    const int64_t max = static_cast<int64_t>(bitsOf(parts[3]));
    if (min < INT32_MIN || min > INT32_MAX || max < min || max > INT32_MAX) fail("itable.call class ID 范围不对");
    if (plan.count < 1 || plan.count != static_cast<int>(max - min + 1)) fail("itable.call 方法项数量不对");
    const int64_t tableStart = at + 51;
    const int64_t stub = tableStart + static_cast<int64_t>(plan.count) * 8;
    const int64_t after = at + plan.size;
    appendByte(out, 0x48);
    appendByte(out, 0x81);
    appendByte(out, 0xF8);
    append32(out, static_cast<uint32_t>(min));
    appendByte(out, 0x0F);
    appendByte(out, 0x8C);
    appendRel(out, at + 13, stub);
    appendByte(out, 0x48);
    appendByte(out, 0x81);
    appendByte(out, 0xF8);
    append32(out, static_cast<uint32_t>(max));
    appendByte(out, 0x0F);
    appendByte(out, 0x8F);
    appendRel(out, at + 26, stub);
    appendByte(out, 0x48);
    appendByte(out, 0x81);
    appendByte(out, 0xE8);
    append32(out, static_cast<uint32_t>(min));
    const uint8_t lea[] = {0x4C, 0x8D, 0x1D, 0x0B, 0x00, 0x00, 0x00};
    out.insert(out.end(), lea, lea + sizeof(lea));
    /* 表里是 64 位方法位地址，直接 call。 */
    const uint8_t load[] = {0x49, 0x8B, 0x04, 0xC3};
    out.insert(out.end(), load, load + sizeof(load));
    const uint8_t call[] = {0xFF, 0xD0};
    out.insert(out.end(), call, call + sizeof(call));
    appendByte(out, 0xE9);
    appendRel(out, at + 51, after);
    for (int index = 0; index < plan.count; index += 1) {
      const std::string& token = parts[static_cast<std::size_t>(index + 4)];
      int64_t target = stub;
      if (token != "-1") {
        const uint32_t method = jumpIndex(token);
        if (method >= starts.size()) fail("itable.call 方法目标越出映像");
        target = starts[method];
      }
      /* starts 是代码区偏移；原生运行时地址前面还有 12 字节头。 */
      append64(out, static_cast<uint64_t>(target + 12) * 8);
    }
    appendByte(out, 0xF4);
    return;
  }
  if (plan.kind == Kind::Jump) {
    emitTestJump(out, parts, plan, at, starts);
    return;
  }
  if (plan.kind == Kind::Call) {
    const uint32_t index = jumpIndex(parts[2]);
    if (index >= starts.size()) fail("跳转目标越出映像");
    appendByte(out, 0xE8);
    appendRel(out, at + plan.size, starts[index]);
    return;
  }
  if (plan.kind == Kind::Scale) {
    const int scale = scaleImmediate(parts[4]);
    const int disp = dispImmediate(parts[5]);
    const int opcode = parts[0] == "store.scale" ? 0x89 : parts[0] == "load.scale" ? 0x8B : 0x8D;
    const std::vector<uint8_t> bytes = nativeScaled(opcode, zapReg(parts[1]), zapReg(parts[2]), zapReg(parts[3]), scale, disp);
    if (bytes.size() != static_cast<std::size_t>(plan.size)) fail("无法编码 " + parts[0]);
    out.insert(out.end(), bytes.begin(), bytes.end());
    return;
  }
  if (plan.kind == Kind::Absolute) {
    const WideForm* form = absoluteAsIndirect(parts[0]);
    if (form == nullptr) fail("无法编码 " + parts[0]);
    const uint64_t address = bitsOf(parts[2]);
    if (address % 8 != 0) fail("绝对地址没有按 8 位对齐 " + parts[2]);
    const std::vector<uint8_t> mov = nativeMovImm(kScratch, address);
    out.insert(out.end(), mov.begin(), mov.end());
    const bool store = form->registers == 1;
    const int value = zapReg(parts[1]);
    appendWide(out, form->opcode, store ? value : value, kScratch, 0);
    return;
  }
  if (plan.kind == Kind::Indirect) {
    const WideForm* form = findIndirect(parts[0]);
    if (form == nullptr) fail("无法编码 " + parts[0]);
    const bool store = form->registers == 1;
    appendWide(out, form->opcode, zapReg(parts[1]), zapReg(parts[2]), 0);
    (void)store;
    return;
  }
  if (plan.kind == Kind::Wide) {
    const int dest = zapReg(parts[1]);
    const int left = plan.registers >= 2 ? zapReg(parts[2]) : 0;
    const int right = plan.registers >= 3 ? zapReg(parts[3]) : 0;
    appendWide(out, plan.opcode, dest, left, right);
    return;
  }
  appendByte(out, 0x0F);
  appendByte(out, 0x3F);
  appendByte(out, static_cast<uint8_t>(plan.opcode));
  for (int index = 0; index < plan.registers; index += 1) {
    appendByte(out, static_cast<uint8_t>(zapReg(parts[static_cast<std::size_t>(index + 1)])));
  }
}

void writeName(std::vector<uint8_t>& out, const std::string& name) {
  if (name.empty() || name.size() > 64) fail("符号名超出范围");
  for (unsigned char item : name) {
    if (item < 0x21 || item > 0x7e) fail("符号名超出范围");
  }
  appendByte(out, static_cast<uint8_t>(name.size()));
  for (unsigned char item : name) appendByte(out, item);
}

}  // namespace

bool nativeReady(const std::vector<std::string>& lines) {
  for (const std::string& line : lines) {
    const std::vector<std::string> parts = tokensOf(line);
    if (!supported(parts)) return false;
  }
  return true;
}

bool plainField(const std::string& text) {
  for (const char item : text) {
    if (item == '\t' || item == '\n' || item == '\r') return false;
  }
  return true;
}

void writeNativeDebug(const std::string& path, const std::vector<DebugSite>& sites, const std::vector<int>& starts) {
  if (sites.size() != starts.size()) fail("对照表和指令条数不一致");
  std::ostringstream text;
  text << "obr-debug 2\n";
  for (std::size_t index = 0; index < sites.size(); index += 1) {
    const DebugSite& site = sites[index];
    if (!plainField(site.file) || !plainField(site.function)) fail("对照表字段含有制表符或换行");
    const int64_t bit = (static_cast<int64_t>(12) + starts[index]) * 8;
    text << bit << '\t' << site.file << '\t' << site.line << '\t' << site.function << '\n';
  }
  std::ofstream output(path, std::ios::binary);
  if (!output) fail("写不出 " + path);
  const std::string bytes = text.str();
  output.write(bytes.data(), static_cast<std::streamsize>(bytes.size()));
  if (!output) fail("写不出 " + path);
}

void writeNativeProgram(const std::string& path, const std::vector<std::string>& lines, const std::vector<NativeSymbol>& symbols, const std::vector<DebugSite>* sites) {
  if (kUi % 8 != 0 || (kUi / 8) % 16 != 0) fail("硬件栈没有按 16 个八位组对齐");
  std::vector<std::vector<std::string>> tokens;
  std::vector<Plan> plans;
  tokens.reserve(lines.size());
  plans.reserve(lines.size());
  for (const std::string& line : lines) {
    const std::vector<std::string> parts = tokensOf(line);
    if (parts.empty()) fail("空指令");
    tokens.push_back(parts);
    plans.push_back(planOf(parts));
  }
  const int prologue = 10;
  std::vector<int> starts(lines.size(), 0);
  int cursor = prologue;
  for (std::size_t index = 0; index < plans.size(); index += 1) {
    starts[index] = cursor;
    cursor += plans[index].size;
  }
  std::vector<uint8_t> code = nativeMovImm(4, static_cast<uint64_t>(kUi / 8));
  if (static_cast<int>(code.size()) != prologue) fail("栈指针入口长度不对");
  for (std::size_t index = 0; index < plans.size(); index += 1) {
    const std::size_t before = code.size();
    emitOne(code, tokens[index], plans[index], starts[index], starts);
    if (static_cast<int>(code.size() - before) != plans[index].size) {
      fail("指令长度和计划不一致 " + lines[index] + " 实际 " + std::to_string(code.size() - before) + " 计划 " + std::to_string(plans[index].size));
    }
  }
  if (code.size() > 0xffffffffu) fail("原生代码放不进 32 位长度");
  std::vector<uint8_t> bytes;
  appendByte(bytes, 0x5A);
  appendByte(bytes, 0x4E);
  appendByte(bytes, 0x42);
  appendByte(bytes, 0x31);
  append16(bytes, 1);
  append16(bytes, 0);
  append32(bytes, static_cast<uint32_t>(code.size()));
  bytes.insert(bytes.end(), code.begin(), code.end());
  if (!symbols.empty()) {
    /* 与 ZPB1 链接目录统一门槛 65536 同步。 */
    constexpr std::size_t kLinkDirectoryMax = 65536;
    if (symbols.size() > kLinkDirectoryMax) fail("符号太多");
    append32(bytes, static_cast<uint32_t>(symbols.size()));
    for (const NativeSymbol& item : symbols) {
      if (item.index >= starts.size()) fail("没有导出 " + item.name);
      writeName(bytes, item.name);
      append32(bytes, static_cast<uint32_t>(starts[item.index]));
    }
    append32(bytes, 0);
    append32(bytes, 0);
  }
  std::ofstream output(path, std::ios::binary);
  if (!output) fail("写不出 " + path);
  output.write(reinterpret_cast<const char*>(bytes.data()), static_cast<std::streamsize>(bytes.size()));
  if (!output) fail("写不出 " + path);
  if (sites != nullptr) writeNativeDebug(path + ".debug", *sites, starts);
}

}  // namespace obr
