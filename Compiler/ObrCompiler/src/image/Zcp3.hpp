#pragma once

#include "Debug.hpp"

#include <array>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <vector>

namespace obr {

/**
 * ZCP3 固定 16 B 指令格式基础库。
 *
 * 字节布局：0..1 小端 u16 操作码，2..6 依次 D、A、B、C、W，7 保留零，
 * 8..15 小端 u64 I。D/A/B/C 为 r0..r63；W 仅 load/store 使用，值 1、2、4、8。
 * load/store 的地址位移与 jz/jnz/jump/call 的相对跳转 I 为 i64，其余 I 为 u64。
 * 未用字段、未用 W、保留字节必须为零；nop（操作码 0）所有字段为零。
 *
 * 严格附加约束（规范有歧义时取最严格解释）：
 *   locate I >= 1（Blocks.md：I 从 1 起）
 *   spread I >= 1（Blocks.md：I 必须为正）
 *   complete I >= 1（InstructionRegistry.md：I 为正容量）
 *   scan I <= 5（Blocks.md：I=0..5）
 *   vector I <= 3（Blocks.md：I=0..3）
 *   submit C >= 1（Blocks.md：批量项数 1..vectors）
 *   waitany B >= 1（Blocks.md：表项 1..vectors）
 */
inline constexpr std::size_t kZcp3InstructionBytes = 16;
inline constexpr std::size_t kZcp3RegisterCount = 64;
inline constexpr std::uint16_t kZcp3OpcodeCount = 56;

enum class Zcp3Field : std::uint8_t {
  None,
  Opcode,
  D,
  A,
  B,
  C,
  W,
  Reserved,
  I,
  Pc,
  Target,
  Line,
};

enum class Zcp3ErrorCode : std::uint8_t {
  UnknownOpcode,
  ReservedByteNonZero,
  NopNonZero,
  RegisterOutOfRange,
  UnusedFieldNonZero,
  WidthNotAllowed,
  InvalidWidth,
  FieldConstraint,
  InvalidInstructionSize,
  InvalidAsmSyntax,
  InvalidFieldSyntax,
  ImmediateOverflow,
  PcMisaligned,
  PcOutOfRange,
  PcOverflow,
  BranchTargetOverflow,
  BranchTargetMisaligned,
  SourceLineInvalid,
};

struct Zcp3Location {
  std::uint64_t pc = 0;
  std::size_t instruction = 0;
  std::size_t line = 0;  /* 1 起的源行号；0 表示未知 */
};

struct Zcp3ErrorInfo {
  Zcp3ErrorCode code = Zcp3ErrorCode::InvalidAsmSyntax;
  std::uint64_t pc = 0;
  std::size_t instruction = 0;
  std::size_t line = 0;
  Zcp3Field field = Zcp3Field::None;
  std::string detail;
};

const char* zcp3ErrorCodeName(Zcp3ErrorCode code) noexcept;
const char* zcp3FieldName(Zcp3Field field) noexcept;
/** 固定格式：`ZCP3 <Code> at instruction #N (line L) pc=0x... field=<F>: <detail>`。 */
std::string formatZcp3Error(const Zcp3ErrorInfo& error);
[[noreturn]] void throwZcp3(const Zcp3ErrorInfo& error);

struct Zcp3Instruction {
  std::uint16_t opcode = 0;
  std::uint8_t D = 0;
  std::uint8_t A = 0;
  std::uint8_t B = 0;
  std::uint8_t C = 0;
  std::uint8_t W = 0;
  std::uint64_t I = 0;

  bool operator==(const Zcp3Instruction&) const = default;
};

inline constexpr std::uint8_t kZcp3UsesD = 1u << 0;
inline constexpr std::uint8_t kZcp3UsesA = 1u << 1;
inline constexpr std::uint8_t kZcp3UsesB = 1u << 2;
inline constexpr std::uint8_t kZcp3UsesC = 1u << 3;
inline constexpr std::uint8_t kZcp3UsesW = 1u << 4;
inline constexpr std::uint8_t kZcp3UsesI = 1u << 5;

struct Zcp3OpcodeInfo {
  std::uint16_t opcode = 0;
  const char* name = "";
  std::uint8_t uses = 0;
  bool signedI = false;
  std::uint64_t minI = 0;
  std::uint64_t maxI = 0xffffffffffffffffull;
  std::uint8_t minB = 0;
  std::uint8_t minC = 0;
  const char* contract = "";
};

/** 全部 56 个已登记操作码（顺序、名称、契约与 InstructionRegistry.md 对齐）。 */
extern const std::array<Zcp3OpcodeInfo, kZcp3OpcodeCount> kZcp3Opcodes;

const Zcp3OpcodeInfo* findZcp3Opcode(std::uint16_t opcode) noexcept;
const Zcp3OpcodeInfo* findZcp3OpcodeByName(std::string_view name) noexcept;
const Zcp3OpcodeInfo& zcp3OpcodeInfo(std::uint16_t opcode, const Zcp3Location& loc = {});
bool zcp3UsesField(const Zcp3OpcodeInfo& info, Zcp3Field field) noexcept;
bool zcp3ImmediateSigned(std::uint16_t opcode) noexcept;
std::int64_t zcp3SignedImmediate(const Zcp3Instruction& instruction) noexcept;

/** 规范示例 `const r1,0,0,0,0,42` 的精确 16 B。 */
inline constexpr std::array<std::uint8_t, kZcp3InstructionBytes> kZcp3ExampleConstR1 = {
    0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x2a, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
};

bool zcp3PcAligned(std::uint64_t pc) noexcept;
void requireZcp3PcAligned(std::uint64_t pc, const Zcp3Location& loc = {});

bool tryValidateZcp3(const Zcp3Instruction& instruction, Zcp3ErrorInfo& error, const Zcp3Location& loc = {});
void validateZcp3(const Zcp3Instruction& instruction, const Zcp3Location& loc = {});

bool tryEncodeZcp3(const Zcp3Instruction& instruction, std::array<std::uint8_t, kZcp3InstructionBytes>& out,
                   Zcp3ErrorInfo& error, const Zcp3Location& loc = {});
std::array<std::uint8_t, kZcp3InstructionBytes> encodeZcp3(const Zcp3Instruction& instruction,
                                                          const Zcp3Location& loc = {});

bool tryDecodeZcp3(std::span<const std::uint8_t> bytes, Zcp3Instruction& out, Zcp3ErrorInfo& error,
                   const Zcp3Location& loc = {});
Zcp3Instruction decodeZcp3(std::span<const std::uint8_t> bytes, const Zcp3Location& loc = {});
Zcp3Instruction decodeZcp3(const std::array<std::uint8_t, kZcp3InstructionBytes>& bytes,
                           const Zcp3Location& loc = {});

/** 反汇编为规范文本：用到寄存器写 rN，未用字段写 0；无字段指令写助记符简写。 */
std::string disassembleZcp3(const Zcp3Instruction& instruction, const Zcp3Location& loc = {});

bool tryParseZcp3AsmLine(std::string_view line, Zcp3Instruction& out, Zcp3ErrorInfo& error,
                         const Zcp3Location& loc = {});
Zcp3Instruction parseZcp3AsmLine(std::string_view line, const Zcp3Location& loc = {});
/** 每行一条；空行及 ; / # 注释忽略；错误带物理行号、指令序号与 PC。 */
std::vector<Zcp3Instruction> assembleZcp3(std::string_view text, std::uint64_t basePc = 0);
std::vector<std::uint8_t> assembleZcp3Bytes(std::string_view text, std::uint64_t basePc = 0);
std::vector<Zcp3Instruction> disassembleZcp3Bytes(std::span<const std::uint8_t> image,
                                                  std::uint64_t basePc = 0);
std::string disassembleZcp3Text(std::span<const Zcp3Instruction> instructions, std::uint64_t basePc = 0);
std::string disassembleZcp3Text(const std::vector<Zcp3Instruction>& instructions, std::uint64_t basePc = 0);

/** 取指：校验 PC 对齐与范围，读 16 B 并严格解码。 */
Zcp3Instruction fetchZcp3(std::span<const std::uint8_t> image, std::uint64_t basePc, std::uint64_t pc,
                          const Zcp3Location& loc = {});

struct Zcp3StepResult {
  Zcp3Instruction instruction;
  std::uint64_t pc = 0;
  std::uint64_t nextPc = 0;
  bool branchTaken = false;
  bool writesLink = false;
  std::uint8_t linkRegister = 0;
  std::uint64_t linkValue = 0;
};

/**
 * 计算下一 PC（不修改寄存器）。默认 PC+16；jz/jnz 取 nextPc+I；jump/call 取 A+I。
 * 控制流目标必须 16 B 对齐且不得无符号/有符号溢出；call 先检查链接值再检查目标。
 */
std::uint64_t zcp3NextPc(const Zcp3Instruction& instruction, std::uint64_t pc,
                         const std::array<std::uint64_t, kZcp3RegisterCount>& registers,
                         const Zcp3Location& loc = {});
Zcp3StepResult stepZcp3(std::span<const std::uint8_t> image, std::uint64_t basePc, std::uint64_t pc,
                        const std::array<std::uint64_t, kZcp3RegisterCount>& registers,
                        const Zcp3Location& loc = {});

/** 源映射/行号映射辅助；sites 与指令一一对齐（复用 Debug.hpp 的 DebugSite）。 */
std::uint64_t zcp3PcForInstruction(std::uint64_t basePc, std::size_t instructionIndex,
                                   const Zcp3Location& loc = {});
std::size_t zcp3InstructionForPc(std::uint64_t basePc, std::size_t instructionCount, std::uint64_t pc);
const DebugSite* zcp3SiteForPc(const std::vector<DebugSite>& sites, std::uint64_t basePc, std::uint64_t pc);
int zcp3LineForPc(const std::vector<DebugSite>& sites, std::uint64_t basePc, std::uint64_t pc);
std::optional<std::uint64_t> zcp3PcForLine(const std::vector<DebugSite>& sites, std::uint64_t basePc, int line);

}  // namespace obr
