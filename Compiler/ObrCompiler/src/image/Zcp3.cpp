#include "Zcp3.hpp"

#include "../Diagnostic.hpp"

#include <bit>
#include <iomanip>
#include <limits>
#include <sstream>
#include <utility>

namespace obr {
namespace {

constexpr std::uint64_t kMaxU64 = 0xffffffffffffffffull;
constexpr std::uint64_t kSignBit = 0x8000000000000000ull;

constexpr std::uint8_t U(std::uint8_t mask) { return mask; }

constexpr std::uint8_t kD = U(kZcp3UsesD);
constexpr std::uint8_t kA = U(kZcp3UsesA);
constexpr std::uint8_t kB = U(kZcp3UsesB);
constexpr std::uint8_t kC = U(kZcp3UsesC);
constexpr std::uint8_t kW = U(kZcp3UsesW);
constexpr std::uint8_t kI = U(kZcp3UsesI);

constexpr std::uint8_t DAB = static_cast<std::uint8_t>(kD | kA | kB);
constexpr std::uint8_t DA = static_cast<std::uint8_t>(kD | kA);
constexpr std::uint8_t DABC = static_cast<std::uint8_t>(kD | kA | kB | kC);

Zcp3ErrorInfo makeError(Zcp3ErrorCode code, Zcp3Field field, std::string detail, const Zcp3Location& loc) {
  Zcp3ErrorInfo error;
  error.code = code;
  error.field = field;
  error.detail = std::move(detail);
  error.pc = loc.pc;
  error.instruction = loc.instruction;
  error.line = loc.line;
  return error;
}

std::string_view trimView(std::string_view text) {
  std::size_t begin = 0;
  while (begin < text.size() && (text[begin] == ' ' || text[begin] == '\t' || text[begin] == '\r' ||
                                 text[begin] == '\n')) {
    ++begin;
  }
  std::size_t end = text.size();
  while (end > begin && (text[end - 1] == ' ' || text[end - 1] == '\t' || text[end - 1] == '\r' ||
                         text[end - 1] == '\n')) {
    --end;
  }
  return text.substr(begin, end - begin);
}

bool allDigits(std::string_view text) {
  if (text.empty()) return false;
  for (char item : text) {
    if (item < '0' || item > '9') return false;
  }
  return true;
}

bool parseBoundedDigits(std::string_view digits, std::uint64_t limit, std::uint64_t& value) {
  if (!allDigits(digits)) return false;
  std::uint64_t result = 0;
  for (char item : digits) {
    const std::uint64_t digit = static_cast<std::uint64_t>(item - '0');
    if (result > (limit - digit) / 10u) return false;
    result = result * 10u + digit;
  }
  value = result;
  return true;
}

bool fieldUsed(const Zcp3OpcodeInfo& info, std::size_t index) {
  /* 0=D,1=A,2=B,3=C,4=W,5=I */
  if (index < 4) return (info.uses & static_cast<std::uint8_t>(1u << index)) != 0;
  if (index == 4) return (info.uses & kZcp3UsesW) != 0;
  return (info.uses & kZcp3UsesI) != 0;
}

Zcp3Field fieldAt(std::size_t index) {
  switch (index) {
    case 0: return Zcp3Field::D;
    case 1: return Zcp3Field::A;
    case 2: return Zcp3Field::B;
    case 3: return Zcp3Field::C;
    case 4: return Zcp3Field::W;
    default: return Zcp3Field::I;
  }
}

std::string fieldAtName(std::size_t index) {
  switch (index) {
    case 0: return "D";
    case 1: return "A";
    case 2: return "B";
    case 3: return "C";
    case 4: return "W";
    default: return "I";
  }
}

bool parseRegisterToken(std::string_view token, std::uint8_t& out, Zcp3ErrorInfo& error, const Zcp3Location& loc) {
  if (token.size() < 2 || token[0] != 'r' || !allDigits(token.substr(1))) {
    error = makeError(Zcp3ErrorCode::InvalidFieldSyntax, Zcp3Field::None,
                      "register must be written r0..r63", loc);
    return false;
  }
  std::uint64_t value = 0;
  for (std::size_t index = 1; index < token.size(); ++index) {
    const std::uint64_t digit = static_cast<std::uint64_t>(token[index] - '0');
    if (value > kZcp3RegisterCount) {
      value = kZcp3RegisterCount;
    } else {
      value = value * 10u + digit;
    }
  }
  if (value >= kZcp3RegisterCount) {
    error = makeError(Zcp3ErrorCode::RegisterOutOfRange, Zcp3Field::None,
                      "register " + std::string(token) + " is outside r0..r63", loc);
    return false;
  }
  out = static_cast<std::uint8_t>(value);
  return true;
}

bool parseUnsignedToken(std::string_view token, std::uint64_t& out, Zcp3ErrorInfo& error,
                        const Zcp3Location& loc) {
  if (token.size() >= 2 && token[0] == '-' && allDigits(token.substr(1))) {
    error = makeError(Zcp3ErrorCode::ImmediateOverflow, Zcp3Field::I,
                      "unsigned immediate '" + std::string(token) + "' is negative", loc);
    return false;
  }
  if (!allDigits(token)) {
    error = makeError(Zcp3ErrorCode::InvalidFieldSyntax, Zcp3Field::I,
                      "invalid unsigned immediate '" + std::string(token) + "'", loc);
    return false;
  }
  if (!parseBoundedDigits(token, kMaxU64, out)) {
    error = makeError(Zcp3ErrorCode::ImmediateOverflow, Zcp3Field::I,
                      "unsigned immediate '" + std::string(token) + "' does not fit u64", loc);
    return false;
  }
  return true;
}

bool parseSignedToken(std::string_view token, std::uint64_t& raw, Zcp3ErrorInfo& error,
                      const Zcp3Location& loc) {
  if (token.size() >= 2 && token[0] == '-') {
    const std::string_view digits = token.substr(1);
    std::uint64_t magnitude = 0;
    if (!allDigits(digits)) {
      error = makeError(Zcp3ErrorCode::InvalidFieldSyntax, Zcp3Field::I,
                        "invalid signed immediate '" + std::string(token) + "'", loc);
      return false;
    }
    if (!parseBoundedDigits(digits, kSignBit, magnitude)) {
      error = makeError(Zcp3ErrorCode::ImmediateOverflow, Zcp3Field::I,
                        "signed immediate '" + std::string(token) + "' does not fit i64", loc);
      return false;
    }
    raw = magnitude == kSignBit ? kSignBit : static_cast<std::uint64_t>(0) - magnitude;
    return true;
  }
  std::uint64_t magnitude = 0;
  if (!allDigits(token)) {
    error = makeError(Zcp3ErrorCode::InvalidFieldSyntax, Zcp3Field::I,
                      "invalid signed immediate '" + std::string(token) + "'", loc);
    return false;
  }
  if (!parseBoundedDigits(token, static_cast<std::uint64_t>(std::numeric_limits<std::int64_t>::max()), magnitude)) {
    error = makeError(Zcp3ErrorCode::ImmediateOverflow, Zcp3Field::I,
                      "signed immediate '" + std::string(token) + "' does not fit i64", loc);
    return false;
  }
  raw = magnitude;
  return true;
}

bool addSignedOffset(std::uint64_t base, std::int64_t offset, std::uint64_t& target) {
  if (offset >= 0) {
    const std::uint64_t delta = static_cast<std::uint64_t>(offset);
    if (base > kMaxU64 - delta) return false;
    target = base + delta;
    return true;
  }
  const std::uint64_t magnitude = static_cast<std::uint64_t>(-(offset + 1)) + 1u;
  if (base < magnitude) return false;
  target = base - magnitude;
  return true;
}

bool computePcPlus16(std::uint64_t pc, std::uint64_t& next, const Zcp3Location& loc, Zcp3ErrorInfo& error) {
  if (pc > kMaxU64 - kZcp3InstructionBytes) {
    error = makeError(Zcp3ErrorCode::PcOverflow, Zcp3Field::Pc,
                      "pc + 16 overflows 64-bit address space", loc);
    return false;
  }
  next = pc + kZcp3InstructionBytes;
  return true;
}

struct StepOutcome {
  std::uint64_t nextPc = 0;
  bool branchTaken = false;
  bool writesLink = false;
  std::uint8_t linkRegister = 0;
  std::uint64_t linkValue = 0;
};

bool computeStepOutcome(const Zcp3Instruction& instruction, std::uint64_t pc,
                        const std::array<std::uint64_t, kZcp3RegisterCount>& registers,
                        const Zcp3Location& loc, StepOutcome& outcome, Zcp3ErrorInfo& error) {
  error = Zcp3ErrorInfo{};
  const Zcp3OpcodeInfo* info = findZcp3Opcode(instruction.opcode);
  if (info == nullptr) {
    error = makeError(Zcp3ErrorCode::UnknownOpcode, Zcp3Field::Opcode,
                      "unknown opcode " + std::to_string(instruction.opcode), loc);
    return false;
  }
  if (!zcp3PcAligned(pc)) {
    error = makeError(Zcp3ErrorCode::PcMisaligned, Zcp3Field::Pc,
                      "instruction pc is not 16-byte aligned", loc);
    return false;
  }
  StepOutcome result;
  const std::size_t opcode = instruction.opcode;
  if (opcode == 25) { /* jump */
    std::uint64_t target = 0;
    const std::int64_t offset = std::bit_cast<std::int64_t>(instruction.I);
    if (!addSignedOffset(registers[instruction.A], offset, target)) {
      error = makeError(Zcp3ErrorCode::BranchTargetOverflow, Zcp3Field::Target,
                        "jump target A+I overflows 64-bit address space", loc);
      return false;
    }
    if (!zcp3PcAligned(target)) {
      error = makeError(Zcp3ErrorCode::BranchTargetMisaligned, Zcp3Field::Target,
                        "jump target is not 16-byte aligned", loc);
      return false;
    }
    result.nextPc = target;
    result.branchTaken = true;
    outcome = result;
    return true;
  }
  std::uint64_t nextDefault = 0;
  if (!computePcPlus16(pc, nextDefault, loc, error)) return false;
  if (opcode == 26) { /* call */
    std::uint64_t target = 0;
    const std::int64_t offset = std::bit_cast<std::int64_t>(instruction.I);
    if (!addSignedOffset(registers[instruction.A], offset, target)) {
      error = makeError(Zcp3ErrorCode::BranchTargetOverflow, Zcp3Field::Target,
                        "call target A+I overflows 64-bit address space", loc);
      return false;
    }
    if (!zcp3PcAligned(target)) {
      error = makeError(Zcp3ErrorCode::BranchTargetMisaligned, Zcp3Field::Target,
                        "call target is not 16-byte aligned", loc);
      return false;
    }
    result.nextPc = target;
    result.branchTaken = true;
    result.writesLink = true;
    result.linkRegister = instruction.D;
    result.linkValue = nextDefault;
    outcome = result;
    return true;
  }
  if (opcode == 23 || opcode == 24) { /* jz / jnz */
    const bool isZero = registers[instruction.A] == 0;
    const bool take = opcode == 23 ? isZero : !isZero;
    if (take) {
      std::uint64_t target = 0;
      const std::int64_t offset = std::bit_cast<std::int64_t>(instruction.I);
      if (!addSignedOffset(nextDefault, offset, target)) {
        error = makeError(Zcp3ErrorCode::BranchTargetOverflow, Zcp3Field::Target,
                          std::string(info->name) + " target nextPc+I overflows 64-bit address space", loc);
        return false;
      }
      if (!zcp3PcAligned(target)) {
        error = makeError(Zcp3ErrorCode::BranchTargetMisaligned, Zcp3Field::Target,
                          std::string(info->name) + " target is not 16-byte aligned", loc);
        return false;
      }
      result.nextPc = target;
      result.branchTaken = true;
    } else {
      result.nextPc = nextDefault;
      result.branchTaken = false;
    }
    outcome = result;
    return true;
  }
  result.nextPc = nextDefault;
  outcome = result;
  return true;
}

}  // namespace

const char* zcp3ErrorCodeName(Zcp3ErrorCode code) noexcept {
  switch (code) {
    case Zcp3ErrorCode::UnknownOpcode: return "UnknownOpcode";
    case Zcp3ErrorCode::ReservedByteNonZero: return "ReservedByteNonZero";
    case Zcp3ErrorCode::NopNonZero: return "NopNonZero";
    case Zcp3ErrorCode::RegisterOutOfRange: return "RegisterOutOfRange";
    case Zcp3ErrorCode::UnusedFieldNonZero: return "UnusedFieldNonZero";
    case Zcp3ErrorCode::WidthNotAllowed: return "WidthNotAllowed";
    case Zcp3ErrorCode::InvalidWidth: return "InvalidWidth";
    case Zcp3ErrorCode::FieldConstraint: return "FieldConstraint";
    case Zcp3ErrorCode::InvalidInstructionSize: return "InvalidInstructionSize";
    case Zcp3ErrorCode::InvalidAsmSyntax: return "InvalidAsmSyntax";
    case Zcp3ErrorCode::InvalidFieldSyntax: return "InvalidFieldSyntax";
    case Zcp3ErrorCode::ImmediateOverflow: return "ImmediateOverflow";
    case Zcp3ErrorCode::PcMisaligned: return "PcMisaligned";
    case Zcp3ErrorCode::PcOutOfRange: return "PcOutOfRange";
    case Zcp3ErrorCode::PcOverflow: return "PcOverflow";
    case Zcp3ErrorCode::BranchTargetOverflow: return "BranchTargetOverflow";
    case Zcp3ErrorCode::BranchTargetMisaligned: return "BranchTargetMisaligned";
    case Zcp3ErrorCode::SourceLineInvalid: return "SourceLineInvalid";
  }
  return "Unknown";
}

const char* zcp3FieldName(Zcp3Field field) noexcept {
  switch (field) {
    case Zcp3Field::None: return "-";
    case Zcp3Field::Opcode: return "opcode";
    case Zcp3Field::D: return "D";
    case Zcp3Field::A: return "A";
    case Zcp3Field::B: return "B";
    case Zcp3Field::C: return "C";
    case Zcp3Field::W: return "W";
    case Zcp3Field::Reserved: return "reserved";
    case Zcp3Field::I: return "I";
    case Zcp3Field::Pc: return "pc";
    case Zcp3Field::Target: return "target";
    case Zcp3Field::Line: return "line";
  }
  return "-";
}

std::string formatZcp3Error(const Zcp3ErrorInfo& error) {
  std::ostringstream out;
  out << "ZCP3 " << zcp3ErrorCodeName(error.code) << " at instruction #" << error.instruction;
  if (error.line != 0) out << " (line " << error.line << ")";
  out << " pc=0x" << std::hex << std::setw(16) << std::setfill('0') << error.pc << std::dec;
  out << " field=" << zcp3FieldName(error.field);
  if (!error.detail.empty()) out << ": " << error.detail;
  return out.str();
}

[[noreturn]] void throwZcp3(const Zcp3ErrorInfo& error) { fail(formatZcp3Error(error)); }

const std::array<Zcp3OpcodeInfo, kZcp3OpcodeCount> kZcp3Opcodes = {{
    {0, "nop", 0, false, 0, kMaxU64, 0, 0, "无副作用"},
    {1, "const", static_cast<std::uint8_t>(kD | kI), false, 0, kMaxU64, 0, 0, "D=I 的 64 位原始位型"},
    {2, "mov", DA, false, 0, kMaxU64, 0, 0, "D=A"},
    {3, "add", DAB, false, 0, kMaxU64, 0, 0, "D=A+B"},
    {4, "sub", DAB, false, 0, kMaxU64, 0, 0, "D=A−B"},
    {5, "mul", DAB, false, 0, kMaxU64, 0, 0, "D=A×B"},
    {6, "udiv", DAB, false, 0, kMaxU64, 0, 0, "D=无符号 A/B 商，除零陷入"},
    {7, "sdiv", DAB, false, 0, kMaxU64, 0, 0, "D=有符号 A/B 向零截断，除零陷入"},
    {8, "rem", DAB, false, 0, kMaxU64, 0, 0, "D=无符号 A 除以 B 的余数，除零陷入"},
    {9, "and", DAB, false, 0, kMaxU64, 0, 0, "D=A 按位与 B"},
    {10, "or", DAB, false, 0, kMaxU64, 0, 0, "D=A 按位或 B"},
    {11, "xor", DAB, false, 0, kMaxU64, 0, 0, "D=A 按位异或 B"},
    {12, "shl", DAB, false, 0, kMaxU64, 0, 0, "D=A 左移 B 低六位"},
    {13, "shr", DAB, false, 0, kMaxU64, 0, 0, "D=A 零扩展右移 B 低六位"},
    {14, "sar", DAB, false, 0, kMaxU64, 0, 0, "D=A 符号扩展右移 B 低六位"},
    {15, "eq", DAB, false, 0, kMaxU64, 0, 0, "D=(A=B)"},
    {16, "lt", DAB, false, 0, kMaxU64, 0, 0, "D=(有符号 A<B)"},
    {17, "ult", DAB, false, 0, kMaxU64, 0, 0, "D=(无符号 A<B)"},
    {18, "load", static_cast<std::uint8_t>(kD | kA | kW | kI), true, 0, kMaxU64, 0, 0,
     "D=地址 A+I 处 W 字节，零扩展"},
    {19, "store", static_cast<std::uint8_t>(kA | kB | kW | kI), true, 0, kMaxU64, 0, 0,
     "将 B 低 W 字节写到地址 A+I"},
    {20, "cas", DABC, false, 0, kMaxU64, 0, 0, "原子比较地址 A 的 8 B 与 B，相同写 C，D=旧值"},
    {21, "fetchadd", DAB, false, 0, kMaxU64, 0, 0, "地址 A 的 8 B 原子加 B，D=旧值"},
    {22, "fence", 0, false, 0, kMaxU64, 0, 0, "全序读写屏障"},
    {23, "jz", static_cast<std::uint8_t>(kA | kI), true, 0, kMaxU64, 0, 0, "A=0 时 PC=下一 PC+I"},
    {24, "jnz", static_cast<std::uint8_t>(kA | kI), true, 0, kMaxU64, 0, 0, "A≠0 时 PC=下一 PC+I"},
    {25, "jump", static_cast<std::uint8_t>(kA | kI), true, 0, kMaxU64, 0, 0, "PC=A+I"},
    {26, "call", static_cast<std::uint8_t>(kD | kA | kI), true, 0, kMaxU64, 0, 0,
     "D=下一 PC，PC=A+I"},
    {27, "svc", DA, false, 0, kMaxU64, 0, 0, "A 指向一个请求信封，走内核陷入，D=完成状态"},
    {28, "yield", 0, false, 0, kMaxU64, 0, 0, "让出当前执行权"},
    {29, "move", DABC, false, 0, kMaxU64, 0, 0, "将 B 起 C 字节搬到 A，D=C"},
    {30, "repeat", DABC, false, 0, kMaxU64, 0, 0, "将 A 起 C 字节填为 B 低字节，D=C"},
    {31, "movev", DAB, false, 0, kMaxU64, 0, 0, "A 指向 B 个三元组，D=总字节"},
    {32, "compare", DABC, false, 0, kMaxU64, 0, 0, "A、B 起各 C 字节字典序，D=−1、0 或 1"},
    {33, "locate", static_cast<std::uint8_t>(DABC | kI), false, 1, kMaxU64, 0, 0,
     "A 起 B 字节中查找 C 低字节的第 I 次出现，D=零基偏移或全一"},
    {34, "scanv", DABC, false, 0, kMaxU64, 0, 0, "A 起 B 字节扫描并更新 C 指向的状态，D=B"},
    {35, "transcode", DABC, false, 0, kMaxU64, 0, 0,
     "A 起 B 字节转换到 C 指向的目标记录，D=写入字节"},
    {36, "submit", DABC, false, 0, kMaxU64, 0, 1, "A 为绑定句柄，B 指向 C 个请求信封，D=已接受前缀项数"},
    {37, "complete", static_cast<std::uint8_t>(DABC | kI), false, 1, kMaxU64, 0, 0,
     "A 为绑定，B 为队列号，C 指向输出信封数组，I 为正容量，D=实际收割项数"},
    {38, "waitany", DABC, false, 0, kMaxU64, 1, 0,
     "A 指向 B 个等待项，C 为绝对期限，D=就绪项最小下标或超时全一"},
    {39, "trapret", kA, false, 0, kMaxU64, 0, 0, "仅监督态，从 A 指向的帧恢复"},
    {40, "halt", 0, false, 0, kMaxU64, 0, 0, "停止本上下文并通知监督态"},
    {41, "fadd", DAB, false, 0, kMaxU64, 0, 0, "D=A+B，binary64"},
    {42, "fsub", DAB, false, 0, kMaxU64, 0, 0, "D=A−B，binary64"},
    {43, "fmul", DAB, false, 0, kMaxU64, 0, 0, "D=A×B，binary64"},
    {44, "fdiv", DAB, false, 0, kMaxU64, 0, 0, "D=A/B，binary64"},
    {45, "flt", DAB, false, 0, kMaxU64, 0, 0, "D=(binary64 A<B)，NaN 返回 0"},
    {46, "itof", DA, false, 0, kMaxU64, 0, 0, "D=有符号 A 转 binary64"},
    {47, "ftoi", DA, false, 0, kMaxU64, 0, 0, "D=binary64 A 向零取整转有符号整数，越界或非有限陷入"},
    {48, "spread", static_cast<std::uint8_t>(DABC | kI), false, 1, kMaxU64, 0, 0,
     "以 B 起 I 字节模式循环填满 A 起 C 字节，D=C"},
    {49, "span", DABC, false, 0, kMaxU64, 0, 0, "A 起 B 字节内等于 C 低字节的最长前缀长度写 D"},
    {50, "scan", static_cast<std::uint8_t>(DABC | kI), false, 0, 5, 0, 0,
     "与 scanv 同布局；仅更新由 I 选择的单项计数及其跨块状态"},
    {51, "vector", static_cast<std::uint8_t>(DABC | kI), false, 0, 3, 0, 0,
     "A、B 指向两个源，C 指向输出，I 选择向量算子，D=元素数"},
    {52, "trapset", static_cast<std::uint8_t>(kA | kB), false, 0, kMaxU64, 0, 0,
     "仅监督态，登记 A 为本核陷入入口，B 为该核陷入栈顶"},
    {53, "sum16", DABC, false, 0, kMaxU64, 0, 0,
     "A 起 B 字节按大端 16 位字一补码累加并折叠进位到 C 种子，D=16 位校验和"},
    {54, "f32op", static_cast<std::uint8_t>(DAB | kI), false, 0, 12, 0, 0,
     "I 子操作 0..12 的 binary32 运算/转换；D/A/B 为寄存器，binary32 位型在低 32 位、高 32 位清零"},
    {55, "f128op", static_cast<std::uint8_t>(DAB | kI), false, 0, 14, 0, 0,
     "I 子操作 0..14 的 binary128 运算/转换；D/A/B 为寄存器对低字基址（高字在 rN+1，N≤62）"},
    {56, "platform", static_cast<std::uint8_t>(DAB | kI), false, 0, 0xffffffffULL, 0, 0,
     "仅监督态，I 为平台操作选择器，A 指向 B 个连续参数字，D=结果"},
}};

const Zcp3OpcodeInfo* findZcp3Opcode(std::uint16_t opcode) noexcept {
  if (opcode >= kZcp3OpcodeCount) return nullptr;
  return &kZcp3Opcodes[opcode];
}

const Zcp3OpcodeInfo* findZcp3OpcodeByName(std::string_view name) noexcept {
  for (const Zcp3OpcodeInfo& info : kZcp3Opcodes) {
    if (name == info.name) return &info;
  }
  return nullptr;
}

const Zcp3OpcodeInfo& zcp3OpcodeInfo(std::uint16_t opcode, const Zcp3Location& loc) {
  const Zcp3OpcodeInfo* info = findZcp3Opcode(opcode);
  if (info == nullptr) {
    throwZcp3(makeError(Zcp3ErrorCode::UnknownOpcode, Zcp3Field::Opcode,
                        "unknown opcode " + std::to_string(opcode), loc));
  }
  return *info;
}

bool zcp3UsesField(const Zcp3OpcodeInfo& info, Zcp3Field field) noexcept {
  switch (field) {
    case Zcp3Field::D: return (info.uses & kZcp3UsesD) != 0;
    case Zcp3Field::A: return (info.uses & kZcp3UsesA) != 0;
    case Zcp3Field::B: return (info.uses & kZcp3UsesB) != 0;
    case Zcp3Field::C: return (info.uses & kZcp3UsesC) != 0;
    case Zcp3Field::W: return (info.uses & kZcp3UsesW) != 0;
    case Zcp3Field::I: return (info.uses & kZcp3UsesI) != 0;
    default: return false;
  }
}

bool zcp3ImmediateSigned(std::uint16_t opcode) noexcept {
  const Zcp3OpcodeInfo* info = findZcp3Opcode(opcode);
  return info != nullptr && info->signedI;
}

std::int64_t zcp3SignedImmediate(const Zcp3Instruction& instruction) noexcept {
  return std::bit_cast<std::int64_t>(instruction.I);
}

bool zcp3PcAligned(std::uint64_t pc) noexcept { return (pc & (kZcp3InstructionBytes - 1)) == 0; }

void requireZcp3PcAligned(std::uint64_t pc, const Zcp3Location& loc) {
  if (zcp3PcAligned(pc)) return;
  Zcp3Location where = loc;
  where.pc = pc;
  throwZcp3(makeError(Zcp3ErrorCode::PcMisaligned, Zcp3Field::Pc,
                      "pc 0x" + [&]() {
                        std::ostringstream text;
                        text << std::hex << pc;
                        return text.str();
                      }() + " is not 16-byte aligned",
                      where));
}

bool tryValidateZcp3(const Zcp3Instruction& instruction, Zcp3ErrorInfo& error, const Zcp3Location& loc) {
  error = Zcp3ErrorInfo{};
  const Zcp3OpcodeInfo* info = findZcp3Opcode(instruction.opcode);
  if (info == nullptr) {
    error = makeError(Zcp3ErrorCode::UnknownOpcode, Zcp3Field::Opcode,
                      "unknown opcode " + std::to_string(instruction.opcode), loc);
    return false;
  }
  if (instruction.opcode == 0) {
    const std::uint8_t registers[4] = {instruction.D, instruction.A, instruction.B, instruction.C};
    static constexpr Zcp3Field fields[4] = {Zcp3Field::D, Zcp3Field::A, Zcp3Field::B, Zcp3Field::C};
    for (std::size_t index = 0; index < 4; ++index) {
      if (registers[index] != 0) {
        error = makeError(Zcp3ErrorCode::NopNonZero, fields[index],
                          std::string("nop field ") + zcp3FieldName(fields[index]) + " must be zero", loc);
        return false;
      }
    }
    if (instruction.W != 0) {
      error = makeError(Zcp3ErrorCode::NopNonZero, Zcp3Field::W, "nop field W must be zero", loc);
      return false;
    }
    if (instruction.I != 0) {
      error = makeError(Zcp3ErrorCode::NopNonZero, Zcp3Field::I, "nop field I must be zero", loc);
      return false;
    }
    return true;
  }
  const std::uint8_t registers[4] = {instruction.D, instruction.A, instruction.B, instruction.C};
  static constexpr Zcp3Field registerFields[4] = {Zcp3Field::D, Zcp3Field::A, Zcp3Field::B, Zcp3Field::C};
  for (std::size_t index = 0; index < 4; ++index) {
    const bool used = fieldUsed(*info, index);
    const std::uint8_t value = registers[index];
    if (used) {
      if (value >= kZcp3RegisterCount) {
        error = makeError(Zcp3ErrorCode::RegisterOutOfRange, registerFields[index],
                          std::string("register ") + std::to_string(value) + " is outside r0..r63", loc);
        return false;
      }
    } else if (value != 0) {
      error = makeError(Zcp3ErrorCode::UnusedFieldNonZero, registerFields[index],
                        std::string("unused field ") + zcp3FieldName(registerFields[index]) + " must be zero",
                        loc);
      return false;
    }
  }
  if (instruction.opcode == 55) {
    static constexpr Zcp3Field pairFields[3] = {Zcp3Field::D, Zcp3Field::A, Zcp3Field::B};
    const std::uint8_t pairRegisters[3] = {instruction.D, instruction.A, instruction.B};
    for (std::size_t index = 0; index < 3; ++index) {
      if (zcp3UsesField(*info, pairFields[index]) && pairRegisters[index] > 62) {
        error = makeError(Zcp3ErrorCode::RegisterOutOfRange, pairFields[index],
                          std::string("f128op register pair base r") +
                              std::to_string(pairRegisters[index]) + " is outside r0..r62",
                          loc);
        return false;
      }
    }
  }
  if (zcp3UsesField(*info, Zcp3Field::W)) {
    if (instruction.W != 1 && instruction.W != 2 && instruction.W != 4 && instruction.W != 8) {
      error = makeError(Zcp3ErrorCode::InvalidWidth, Zcp3Field::W,
                        "load/store W must be 1, 2, 4, or 8; got " + std::to_string(instruction.W), loc);
      return false;
    }
  } else if (instruction.W != 0) {
    error = makeError(Zcp3ErrorCode::WidthNotAllowed, Zcp3Field::W,
                      std::string(info->name) + " does not accept W; W must be zero", loc);
    return false;
  }
  if (zcp3UsesField(*info, Zcp3Field::I)) {
    if (!info->signedI) {
      if (instruction.I < info->minI || instruction.I > info->maxI) {
        error = makeError(Zcp3ErrorCode::FieldConstraint, Zcp3Field::I,
                          std::string(info->name) + " immediate " + std::to_string(instruction.I) +
                              " is outside [" + std::to_string(info->minI) + ", " +
                              std::to_string(info->maxI) + "]",
                          loc);
        return false;
      }
    }
  } else if (instruction.I != 0) {
    error = makeError(Zcp3ErrorCode::UnusedFieldNonZero, Zcp3Field::I,
                      std::string(info->name) + " does not accept I; I must be zero", loc);
    return false;
  }
  if (info->minB != 0 && instruction.B < info->minB) {
    error = makeError(Zcp3ErrorCode::FieldConstraint, Zcp3Field::B,
                      std::string(info->name) + " B must be at least " + std::to_string(info->minB), loc);
    return false;
  }
  if (info->minC != 0 && instruction.C < info->minC) {
    error = makeError(Zcp3ErrorCode::FieldConstraint, Zcp3Field::C,
                      std::string(info->name) + " C must be at least " + std::to_string(info->minC), loc);
    return false;
  }
  return true;
}

void validateZcp3(const Zcp3Instruction& instruction, const Zcp3Location& loc) {
  Zcp3ErrorInfo error;
  if (!tryValidateZcp3(instruction, error, loc)) throwZcp3(error);
}

bool tryEncodeZcp3(const Zcp3Instruction& instruction, std::array<std::uint8_t, kZcp3InstructionBytes>& out,
                   Zcp3ErrorInfo& error, const Zcp3Location& loc) {
  if (!tryValidateZcp3(instruction, error, loc)) return false;
  out.fill(0);
  out[0] = static_cast<std::uint8_t>(instruction.opcode & 0xffu);
  out[1] = static_cast<std::uint8_t>((instruction.opcode >> 8) & 0xffu);
  out[2] = instruction.D;
  out[3] = instruction.A;
  out[4] = instruction.B;
  out[5] = instruction.C;
  out[6] = instruction.W;
  out[7] = 0;
  for (int index = 0; index < 8; ++index) {
    out[8 + static_cast<std::size_t>(index)] =
        static_cast<std::uint8_t>((instruction.I >> (index * 8)) & 0xffu);
  }
  return true;
}

std::array<std::uint8_t, kZcp3InstructionBytes> encodeZcp3(const Zcp3Instruction& instruction,
                                                          const Zcp3Location& loc) {
  std::array<std::uint8_t, kZcp3InstructionBytes> out{};
  Zcp3ErrorInfo error;
  if (!tryEncodeZcp3(instruction, out, error, loc)) throwZcp3(error);
  return out;
}

bool tryDecodeZcp3(std::span<const std::uint8_t> bytes, Zcp3Instruction& out, Zcp3ErrorInfo& error,
                   const Zcp3Location& loc) {
  error = Zcp3ErrorInfo{};
  if (bytes.size() != kZcp3InstructionBytes) {
    error = makeError(Zcp3ErrorCode::InvalidInstructionSize, Zcp3Field::None,
                      "ZCP3 instruction must be exactly 16 bytes; got " + std::to_string(bytes.size()), loc);
    return false;
  }
  Zcp3Instruction decoded;
  decoded.opcode = static_cast<std::uint16_t>(bytes[0] | (static_cast<std::uint16_t>(bytes[1]) << 8));
  decoded.D = bytes[2];
  decoded.A = bytes[3];
  decoded.B = bytes[4];
  decoded.C = bytes[5];
  decoded.W = bytes[6];
  decoded.I = 0;
  for (int index = 0; index < 8; ++index) {
    decoded.I |= static_cast<std::uint64_t>(bytes[8 + static_cast<std::size_t>(index)]) << (index * 8);
  }
  if (findZcp3Opcode(decoded.opcode) == nullptr) {
    error = makeError(Zcp3ErrorCode::UnknownOpcode, Zcp3Field::Opcode,
                      "unknown opcode " + std::to_string(decoded.opcode), loc);
    return false;
  }
  if (bytes[7] != 0) {
    error = makeError(Zcp3ErrorCode::ReservedByteNonZero, Zcp3Field::Reserved,
                      "byte 7 is reserved and must be zero; got " + std::to_string(bytes[7]), loc);
    return false;
  }
  if (!tryValidateZcp3(decoded, error, loc)) return false;
  out = decoded;
  return true;
}

Zcp3Instruction decodeZcp3(std::span<const std::uint8_t> bytes, const Zcp3Location& loc) {
  Zcp3Instruction out;
  Zcp3ErrorInfo error;
  if (!tryDecodeZcp3(bytes, out, error, loc)) throwZcp3(error);
  return out;
}

Zcp3Instruction decodeZcp3(const std::array<std::uint8_t, kZcp3InstructionBytes>& bytes,
                           const Zcp3Location& loc) {
  return decodeZcp3(std::span<const std::uint8_t>(bytes), loc);
}

std::string disassembleZcp3(const Zcp3Instruction& instruction, const Zcp3Location& loc) {
  const Zcp3OpcodeInfo& info = zcp3OpcodeInfo(instruction.opcode, loc);
  validateZcp3(instruction, loc);
  if (info.uses == 0) return info.name;
  const std::array<std::uint8_t, 4> registers = {instruction.D, instruction.A, instruction.B, instruction.C};
  std::string text = info.name;
  text += ' ';
  for (std::size_t index = 0; index < 6; ++index) {
    if (index != 0) text += ',';
    if (!fieldUsed(info, index)) {
      text += '0';
      continue;
    }
    if (index < 4) {
      text += 'r';
      text += std::to_string(registers[index]);
    } else if (index == 4) {
      text += std::to_string(instruction.W);
    } else if (info.signedI) {
      text += std::to_string(std::bit_cast<std::int64_t>(instruction.I));
    } else {
      text += std::to_string(instruction.I);
    }
  }
  return text;
}

bool tryParseZcp3AsmLine(std::string_view line, Zcp3Instruction& out, Zcp3ErrorInfo& error,
                         const Zcp3Location& loc) {
  error = Zcp3ErrorInfo{};
  const std::size_t comment = line.find_first_of(";#");
  if (comment != std::string_view::npos) line = line.substr(0, comment);
  line = trimView(line);
  if (line.empty()) {
    error = makeError(Zcp3ErrorCode::InvalidAsmSyntax, Zcp3Field::None, "empty instruction", loc);
    return false;
  }
  std::size_t split = 0;
  while (split < line.size() && line[split] != ' ' && line[split] != '\t') ++split;
  const std::string_view mnemonic = line.substr(0, split);
  const std::string_view rest = trimView(line.substr(split));
  const Zcp3OpcodeInfo* info = findZcp3OpcodeByName(mnemonic);
  if (info == nullptr) {
    error = makeError(Zcp3ErrorCode::UnknownOpcode, Zcp3Field::Opcode,
                      "unknown instruction mnemonic '" + std::string(mnemonic) + "'", loc);
    return false;
  }
  if (rest.empty()) {
    if (info->uses != 0) {
      error = makeError(Zcp3ErrorCode::InvalidAsmSyntax, Zcp3Field::None,
                        "instruction '" + std::string(mnemonic) + "' requires D,A,B,C,W,I fields", loc);
      return false;
    }
    Zcp3Instruction instruction;
    instruction.opcode = info->opcode;
    if (!tryValidateZcp3(instruction, error, loc)) return false;
    out = instruction;
    return true;
  }
  std::array<std::string_view, 6> parts{};
  std::size_t count = 0;
  std::size_t start = 0;
  while (true) {
    const std::size_t comma = rest.find(',', start);
    if (count >= parts.size()) {
      error = makeError(Zcp3ErrorCode::InvalidAsmSyntax, Zcp3Field::None,
                        "expected exactly 6 fields D,A,B,C,W,I", loc);
      return false;
    }
    parts[count] = trimView(rest.substr(start, comma == std::string_view::npos ? std::string_view::npos
                                                                               : comma - start));
    ++count;
    if (comma == std::string_view::npos) break;
    start = comma + 1;
  }
  if (count != 6) {
    error = makeError(Zcp3ErrorCode::InvalidAsmSyntax, Zcp3Field::None,
                      "expected exactly 6 fields D,A,B,C,W,I; got " + std::to_string(count), loc);
    return false;
  }
  for (std::size_t index = 0; index < 6; ++index) {
    if (parts[index].empty()) {
      error = makeError(Zcp3ErrorCode::InvalidAsmSyntax, fieldAt(index),
                        "field " + fieldAtName(index) + " is empty", loc);
      return false;
    }
  }
  Zcp3Instruction instruction;
  instruction.opcode = info->opcode;
  for (std::size_t index = 0; index < 6; ++index) {
    const std::string_view token = parts[index];
    const Zcp3Field field = fieldAt(index);
    const bool used = fieldUsed(*info, index);
    if (index < 4) {
      if (used) {
        std::uint8_t value = 0;
        Zcp3ErrorInfo local;
        if (!parseRegisterToken(token, value, local, loc)) {
          local.field = field;
          error = local;
          return false;
        }
        if (index == 0) instruction.D = value;
        else if (index == 1) instruction.A = value;
        else if (index == 2) instruction.B = value;
        else instruction.C = value;
      } else {
        if (token == "0") {
          /* zero */
        } else {
          bool numeric = false;
          if (token.find_first_not_of("0123456789") == std::string_view::npos) numeric = true;
          if (token.size() >= 2 && token[0] == '-' &&
              token.find_first_not_of("0123456789", 1) == std::string_view::npos) {
            numeric = true;
          }
          if (numeric) {
            bool nonzero = false;
            for (char item : token) {
              if (item >= '1' && item <= '9') nonzero = true;
            }
            if (nonzero) {
              error = makeError(Zcp3ErrorCode::UnusedFieldNonZero, field,
                                "unused field " + fieldAtName(index) + " must be zero", loc);
            } else {
              error = makeError(Zcp3ErrorCode::InvalidFieldSyntax, field,
                                "unused field " + fieldAtName(index) + " must be written as 0", loc);
            }
          } else if ((token[0] == 'r' || token[0] == 'R') && allDigits(token.substr(1))) {
            std::uint64_t value = 0;
            bool nonzero = false;
            for (std::size_t pos = 1; pos < token.size(); ++pos) {
              value = value * 10u + static_cast<std::uint64_t>(token[pos] - '0');
              if (value > 63) break;
              if (value != 0) nonzero = true;
            }
            if (nonzero) {
              error = makeError(Zcp3ErrorCode::UnusedFieldNonZero, field,
                                "unused field " + fieldAtName(index) + " must be zero", loc);
            } else {
              error = makeError(Zcp3ErrorCode::InvalidFieldSyntax, field,
                                "unused field " + fieldAtName(index) + " must be written as 0", loc);
            }
          } else {
            error = makeError(Zcp3ErrorCode::InvalidFieldSyntax, field,
                              "invalid unused field '" + std::string(token) + "'", loc);
          }
          return false;
        }
      }
    } else if (index == 4) {
      if (!allDigits(token)) {
        if (!used && token.size() >= 2 && token[0] == '-' && allDigits(token.substr(1))) {
          error = makeError(Zcp3ErrorCode::WidthNotAllowed, field,
                            std::string(info->name) + " does not accept W; W must be zero", loc);
        } else if (used) {
          error = makeError(Zcp3ErrorCode::InvalidFieldSyntax, field,
                            "width must be decimal 1, 2, 4, or 8", loc);
        } else {
          error = makeError(Zcp3ErrorCode::InvalidFieldSyntax, field,
                            "unused field W must be zero", loc);
        }
        return false;
      }
      std::uint64_t value = 0;
      if (!parseBoundedDigits(token, 255, value)) {
        if (used) {
          error = makeError(Zcp3ErrorCode::InvalidWidth, field, "load/store W must be 1, 2, 4, or 8", loc);
        } else {
          error = makeError(Zcp3ErrorCode::WidthNotAllowed, field,
                            std::string(info->name) + " does not accept W; W must be zero", loc);
        }
        return false;
      }
      instruction.W = static_cast<std::uint8_t>(value);
      if (!used && value != 0) {
        error = makeError(Zcp3ErrorCode::WidthNotAllowed, field,
                          std::string(info->name) + " does not accept W; W must be zero", loc);
        return false;
      }
    } else {
      if (used) {
        if (info->signedI) {
          std::uint64_t raw = 0;
          Zcp3ErrorInfo local;
          if (!parseSignedToken(token, raw, local, loc)) {
            local.field = Zcp3Field::I;
            error = local;
            return false;
          }
          instruction.I = raw;
        } else {
          std::uint64_t value = 0;
          Zcp3ErrorInfo local;
          if (!parseUnsignedToken(token, value, local, loc)) {
            local.field = Zcp3Field::I;
            error = local;
            return false;
          }
          instruction.I = value;
        }
      } else {
        if (token == "0") {
          /* zero */
        } else {
          bool numeric = false;
          if (allDigits(token)) numeric = true;
          if (token.size() >= 2 && token[0] == '-' && allDigits(token.substr(1))) numeric = true;
          if (numeric) {
            bool nonzero = false;
            for (char item : token) {
              if (item >= '1' && item <= '9') nonzero = true;
            }
            if (nonzero) {
              error = makeError(Zcp3ErrorCode::UnusedFieldNonZero, field,
                                "unused field I must be zero", loc);
            } else {
              error = makeError(Zcp3ErrorCode::InvalidFieldSyntax, field,
                                "unused field I must be written as 0", loc);
            }
          } else {
            error = makeError(Zcp3ErrorCode::InvalidFieldSyntax, field,
                              "invalid unused field '" + std::string(token) + "'", loc);
          }
          return false;
        }
      }
    }
  }
  if (!tryValidateZcp3(instruction, error, loc)) return false;
  out = instruction;
  return true;
}

Zcp3Instruction parseZcp3AsmLine(std::string_view line, const Zcp3Location& loc) {
  Zcp3Instruction out;
  Zcp3ErrorInfo error;
  if (!tryParseZcp3AsmLine(line, out, error, loc)) throwZcp3(error);
  return out;
}

std::uint64_t zcp3PcForInstruction(std::uint64_t basePc, std::size_t instructionIndex,
                                   const Zcp3Location& loc) {
  if (!zcp3PcAligned(basePc)) {
    throwZcp3(makeError(Zcp3ErrorCode::PcMisaligned, Zcp3Field::Pc,
                        "base pc is not 16-byte aligned", loc));
  }
  if (instructionIndex > static_cast<std::size_t>((kMaxU64 - basePc) / kZcp3InstructionBytes)) {
    throwZcp3(makeError(Zcp3ErrorCode::PcOverflow, Zcp3Field::Pc,
                        "instruction pc calculation overflows 64-bit address space", loc));
  }
  return basePc + static_cast<std::uint64_t>(instructionIndex) * kZcp3InstructionBytes;
}

std::size_t zcp3InstructionForPc(std::uint64_t basePc, std::size_t instructionCount, std::uint64_t pc) {
  Zcp3Location loc;
  loc.pc = pc;
  if (!zcp3PcAligned(basePc)) {
    throwZcp3(makeError(Zcp3ErrorCode::PcMisaligned, Zcp3Field::Pc,
                        "base pc is not 16-byte aligned", loc));
  }
  if (!zcp3PcAligned(pc)) {
    throwZcp3(makeError(Zcp3ErrorCode::PcMisaligned, Zcp3Field::Pc,
                        "instruction pc is not 16-byte aligned", loc));
  }
  if (pc < basePc) {
    throwZcp3(makeError(Zcp3ErrorCode::PcOutOfRange, Zcp3Field::Pc,
                        "pc precedes image base", loc));
  }
  const std::uint64_t offset = pc - basePc;
  const std::uint64_t index = offset / kZcp3InstructionBytes;
  if (index >= instructionCount) {
    throwZcp3(makeError(Zcp3ErrorCode::PcOutOfRange, Zcp3Field::Pc,
                        "pc is outside instruction image", loc));
  }
  return static_cast<std::size_t>(index);
}

std::vector<Zcp3Instruction> assembleZcp3(std::string_view text, std::uint64_t basePc) {
  if (!zcp3PcAligned(basePc)) {
    throwZcp3(makeError(Zcp3ErrorCode::PcMisaligned, Zcp3Field::Pc,
                        "base pc is not 16-byte aligned", Zcp3Location{}));
  }
  std::vector<Zcp3Instruction> out;
  std::size_t lineNumber = 0;
  std::size_t start = 0;
  while (start <= text.size()) {
    const std::size_t newline = text.find('\n', start);
    const std::string_view raw = newline == std::string_view::npos
                                     ? text.substr(start)
                                     : text.substr(start, newline - start);
    ++lineNumber;
    std::string_view line = raw;
    const std::size_t comment = line.find_first_of(";#");
    if (comment != std::string_view::npos) line = line.substr(0, comment);
    line = trimView(line);
    if (!line.empty()) {
      const std::size_t index = out.size();
      Zcp3Location loc;
      loc.instruction = index;
      loc.line = lineNumber;
      loc.pc = zcp3PcForInstruction(basePc, index, loc);
      out.push_back(parseZcp3AsmLine(line, loc));
    }
    if (newline == std::string_view::npos) break;
    start = newline + 1;
  }
  return out;
}

std::vector<std::uint8_t> assembleZcp3Bytes(std::string_view text, std::uint64_t basePc) {
  const std::vector<Zcp3Instruction> instructions = assembleZcp3(text, basePc);
  std::vector<std::uint8_t> bytes;
  bytes.reserve(instructions.size() * kZcp3InstructionBytes);
  for (std::size_t index = 0; index < instructions.size(); ++index) {
    Zcp3Location loc;
    loc.instruction = index;
    loc.pc = zcp3PcForInstruction(basePc, index, loc);
    const std::array<std::uint8_t, kZcp3InstructionBytes> encoded = encodeZcp3(instructions[index], loc);
    bytes.insert(bytes.end(), encoded.begin(), encoded.end());
  }
  return bytes;
}

std::vector<Zcp3Instruction> disassembleZcp3Bytes(std::span<const std::uint8_t> image,
                                                  std::uint64_t basePc) {
  if (!zcp3PcAligned(basePc)) {
    throwZcp3(makeError(Zcp3ErrorCode::PcMisaligned, Zcp3Field::Pc,
                        "base pc is not 16-byte aligned", Zcp3Location{}));
  }
  if (image.size() % kZcp3InstructionBytes != 0) {
    const std::size_t complete = image.size() / kZcp3InstructionBytes;
    Zcp3Location loc;
    loc.instruction = complete;
    loc.pc = zcp3PcForInstruction(basePc, complete, loc);
    throwZcp3(makeError(Zcp3ErrorCode::InvalidInstructionSize, Zcp3Field::None,
                        "instruction image size " + std::to_string(image.size()) + " is not a multiple of 16",
                        loc));
  }
  std::vector<Zcp3Instruction> out;
  const std::size_t count = image.size() / kZcp3InstructionBytes;
  out.reserve(count);
  for (std::size_t index = 0; index < count; ++index) {
    Zcp3Location loc;
    loc.instruction = index;
    loc.pc = zcp3PcForInstruction(basePc, index, loc);
    out.push_back(decodeZcp3(image.subspan(index * kZcp3InstructionBytes, kZcp3InstructionBytes), loc));
  }
  return out;
}

std::string disassembleZcp3Text(std::span<const Zcp3Instruction> instructions, std::uint64_t basePc) {
  std::string out;
  for (std::size_t index = 0; index < instructions.size(); ++index) {
    Zcp3Location loc;
    loc.instruction = index;
    loc.pc = zcp3PcForInstruction(basePc, index, loc);
    out += disassembleZcp3(instructions[index], loc);
    out += '\n';
  }
  return out;
}

std::string disassembleZcp3Text(const std::vector<Zcp3Instruction>& instructions, std::uint64_t basePc) {
  return disassembleZcp3Text(std::span<const Zcp3Instruction>(instructions), basePc);
}

Zcp3Instruction fetchZcp3(std::span<const std::uint8_t> image, std::uint64_t basePc, std::uint64_t pc,
                          const Zcp3Location& loc) {
  if (!zcp3PcAligned(basePc)) {
    throwZcp3(makeError(Zcp3ErrorCode::PcMisaligned, Zcp3Field::Pc,
                        "base pc is not 16-byte aligned", loc));
  }
  if (!zcp3PcAligned(pc)) {
    Zcp3Location where = loc;
    where.pc = pc;
    throwZcp3(makeError(Zcp3ErrorCode::PcMisaligned, Zcp3Field::Pc,
                        "instruction pc is not 16-byte aligned", where));
  }
  if (pc < basePc) {
    Zcp3Location where = loc;
    where.pc = pc;
    throwZcp3(makeError(Zcp3ErrorCode::PcOutOfRange, Zcp3Field::Pc,
                        "pc precedes image base", where));
  }
  const std::uint64_t offset = pc - basePc;
  if (offset > image.size() || image.size() - static_cast<std::size_t>(offset) < kZcp3InstructionBytes) {
    Zcp3Location where = loc;
    where.pc = pc;
    throwZcp3(makeError(Zcp3ErrorCode::PcOutOfRange, Zcp3Field::Pc,
                        "pc does not address a complete 16-byte instruction in the image", where));
  }
  Zcp3Location where = loc;
  where.pc = pc;
  where.instruction = static_cast<std::size_t>(offset / kZcp3InstructionBytes);
  return decodeZcp3(image.subspan(static_cast<std::size_t>(offset), kZcp3InstructionBytes), where);
}

std::uint64_t zcp3NextPc(const Zcp3Instruction& instruction, std::uint64_t pc,
                         const std::array<std::uint64_t, kZcp3RegisterCount>& registers,
                         const Zcp3Location& loc) {
  Zcp3Location where = loc;
  where.pc = pc;
  validateZcp3(instruction, where);
  StepOutcome outcome;
  Zcp3ErrorInfo error;
  if (!computeStepOutcome(instruction, pc, registers, where, outcome, error)) throwZcp3(error);
  return outcome.nextPc;
}

Zcp3StepResult stepZcp3(std::span<const std::uint8_t> image, std::uint64_t basePc, std::uint64_t pc,
                        const std::array<std::uint64_t, kZcp3RegisterCount>& registers,
                        const Zcp3Location& loc) {
  Zcp3Location effective = loc;
  effective.pc = pc;
  if (zcp3PcAligned(basePc) && zcp3PcAligned(pc) && pc >= basePc) {
    const std::uint64_t offset = pc - basePc;
    if (offset / kZcp3InstructionBytes <= std::numeric_limits<std::size_t>::max()) {
      effective.instruction = static_cast<std::size_t>(offset / kZcp3InstructionBytes);
    }
  }
  Zcp3Instruction instruction = fetchZcp3(image, basePc, pc, effective);
  Zcp3Location actual = effective;
  actual.pc = pc;
  actual.instruction = static_cast<std::size_t>((pc - basePc) / kZcp3InstructionBytes);
  StepOutcome outcome;
  Zcp3ErrorInfo error;
  if (!computeStepOutcome(instruction, pc, registers, actual, outcome, error)) throwZcp3(error);
  Zcp3StepResult result;
  result.instruction = instruction;
  result.pc = pc;
  result.nextPc = outcome.nextPc;
  result.branchTaken = outcome.branchTaken;
  result.writesLink = outcome.writesLink;
  result.linkRegister = outcome.linkRegister;
  result.linkValue = outcome.linkValue;
  return result;
}

const DebugSite* zcp3SiteForPc(const std::vector<DebugSite>& sites, std::uint64_t basePc, std::uint64_t pc) {
  const std::size_t index = zcp3InstructionForPc(basePc, sites.size(), pc);
  return &sites[index];
}

int zcp3LineForPc(const std::vector<DebugSite>& sites, std::uint64_t basePc, std::uint64_t pc) {
  return zcp3SiteForPc(sites, basePc, pc)->line;
}

std::optional<std::uint64_t> zcp3PcForLine(const std::vector<DebugSite>& sites, std::uint64_t basePc, int line) {
  Zcp3Location loc;
  if (line <= 0) {
    throwZcp3(makeError(Zcp3ErrorCode::SourceLineInvalid, Zcp3Field::Line,
                        "source line must be >= 1; got " + std::to_string(line), loc));
  }
  if (!zcp3PcAligned(basePc)) {
    throwZcp3(makeError(Zcp3ErrorCode::PcMisaligned, Zcp3Field::Pc,
                        "base pc is not 16-byte aligned", loc));
  }
  for (std::size_t index = 0; index < sites.size(); ++index) {
    if (sites[index].line == line) return zcp3PcForInstruction(basePc, index);
  }
  return std::nullopt;
}

}  // namespace obr
