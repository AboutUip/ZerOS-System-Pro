#pragma once

#include "Debug.hpp"
#include "Zbin.hpp"
#include "Zcp3.hpp"

#include <cstddef>
#include <cstdint>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <vector>

namespace obr {

/**
 * ZBIN 写出器、对象/链接/归档桥与独立调试映射。
 *
 * 在 wave1 的严格 Zbin/Zcp3 库之上构造确定性的五类 ZBIN 容器：
 * executable(1)、shared(2)、driver(3)、object(4)、archive(5)。
 * 本模块不改变现有编译器的旧输出路径；写出的容器在返回前经 encodeZbin 与
 * parseZbinBytes 严格校验。所有多字节整数仍为小端。
 */

enum class ZbinEmitErrorCode {
  InvalidArgument,
  InvalidKind,
  InvalidAlignment,
  EmptyCode,
  CodeSizeInvalid,
  InvalidInstruction,
  EntryInvalid,
  StackInvalid,
  SectionInvalid,
  RightsInvalid,
  InvalidName,
  InvalidSymbol,
  DuplicateExport,
  UnresolvedStrongSymbol,
  InvalidRelocation,
  RelocationOrder,
  ArchiveInvalid,
  ArchiveMemberInvalid,
  NestedArchive,
  LinkError,
  DebugLocation,
  IoError,
};

struct ZbinErrorLocation {
  uint64_t pc = 0;
  std::size_t instruction = 0;
  int line = 0;
  std::string file;
  std::string function;
};

const char* zbinEmitErrorCodeName(ZbinEmitErrorCode code) noexcept;
/** 固定格式：`pc=0x... instruction #N (line L) file=... function=...`，缺省部分省略。 */
std::string formatZbinErrorLocation(const ZbinErrorLocation& location);
/** 固定格式：`ZBIN emitter <Code> at <location>: <detail>`。 */
std::string formatZbinEmitError(ZbinEmitErrorCode code, const std::string& detail,
                                const ZbinErrorLocation& location = {});

/* ---- ZCP3 指令流 ---- */

/** 逐条经 encodeZcp3 严格编码为 16 B 指令流。 */
std::vector<uint8_t> encodeZcp3Code(std::span<const Zcp3Instruction> instructions);
/** 严格解码完整 16 B 指令流；长度或字段错误抛 obr::Error。 */
std::vector<Zcp3Instruction> decodeZcp3Code(std::span<const uint8_t> bytes);

/** 程序段构建辅助：按插入顺序保存指令与一一对应的源位置（源位置不进二进制）。 */
class ZbinCodeBuilder {
 public:
  ZbinCodeBuilder() = default;

  /** 校验并追加一条指令，返回零基指令序号。 */
  std::size_t add(const Zcp3Instruction& instruction, DebugSite site = {});
  /** 解析规范 ZCP3 汇编行后追加；错误带指令序号与源行。 */
  std::size_t addAsm(std::string_view text, DebugSite site = {});
  std::size_t addNop(DebugSite site = {});

  std::size_t instructionCount() const noexcept { return instructions_.size(); }
  uint64_t byteSize() const noexcept;
  /** index 必须落在已追加指令内。 */
  uint64_t offsetForInstruction(std::size_t index) const;
  uint64_t pcForInstruction(std::size_t index, uint64_t basePc = 0) const;

  const std::vector<Zcp3Instruction>& instructions() const noexcept { return instructions_; }
  const std::vector<DebugSite>& sites() const noexcept { return sites_; }
  std::vector<uint8_t> bytes() const;

 private:
  std::vector<Zcp3Instruction> instructions_;
  std::vector<DebugSite> sites_;
};

/* ---- 程序/对象模型 ---- */

struct ZbinSymbolSpec {
  std::string name;
  ZbinSymbolBinding binding = ZbinSymbolBinding::Local;
  /** 定义符号的目标逻辑段（CODE/RO/DATA）；导入符号忽略并使用 wire 0。 */
  ZbinSectionType section = ZbinSectionType::Code;
  uint64_t offset = 0;
  uint64_t size = 0;
  /** 导入所属模块的点分 ASCII 名；空串表示 module=0 静态未解析项。 */
  std::string module;
};

struct ZbinRelocationSpec {
  ZbinSectionType section = ZbinSectionType::Code;
  uint64_t offset = 0;
  /** symbols 向量中的零基索引。 */
  uint64_t symbol = 0;
  ZbinRelocationKind kind = ZbinRelocationKind::Address;
  int64_t addend = 0;
};

struct ZbinModuleSpec {
  std::vector<Zcp3Instruction> code;
  std::vector<uint8_t> ro;
  std::vector<uint8_t> data;
  /** 0 表示与 data.size() 相同；更大值令 DATA 在内存中零填扩展到该长度。 */
  uint64_t dataMemorySize = 0;
  uint64_t codeAlignment = kZbinCodeAlignment;
  uint64_t roAlignment = 1;
  uint64_t dataAlignment = 1;
  uint64_t stringAlignment = 1;
  uint64_t symbolAlignment = 1;
  uint64_t relocationAlignment = 1;
  std::vector<ZbinSymbolSpec> symbols;
  std::vector<ZbinRelocationSpec> relocations;
  /** 可选，空或与 code 一一对应；仅用于错误定位与调试导出，不写进二进制。 */
  std::vector<DebugSite> codeSites;
};

struct ZbinProgramSpec {
  ZbinKind kind = ZbinKind::Executable;
  ZbinModuleSpec module;
  /** 相对 CODE 起点字节偏移；可执行/驱动必须 16 B 对齐且落在一整条指令内。 */
  uint64_t entryOffset = 0;
  /** 可执行/驱动必须为正 16 B 倍数；其余种类必须为 0。 */
  uint64_t stackBytes = 0;
};

enum class ZbinArchiveOrder {
  InputOrder,
  NameAscending,
};

struct ZbinArchiveSpec {
  std::vector<ZbinArchiveMember> members;
  ZbinArchiveOrder order = ZbinArchiveOrder::InputOrder;
};

/** 严格校验模型并生成确定性布局（段偏移、fileBytes 均已填）的 ZbinImage。 */
ZbinImage buildZbinProgramImage(const ZbinProgramSpec& spec);
/** 五类入口之一；返回经严格 parse 回读的 ZBIN 字节。 */
std::vector<uint8_t> emitZbinProgram(const ZbinProgramSpec& spec);
void writeZbinProgram(const std::string& path, const ZbinProgramSpec& spec);

std::vector<uint8_t> emitZbinExecutable(const ZbinModuleSpec& module, uint64_t entryOffset,
                                        uint64_t stackBytes);
std::vector<uint8_t> emitZbinShared(const ZbinModuleSpec& module);
std::vector<uint8_t> emitZbinDriver(const ZbinModuleSpec& module, uint64_t entryOffset,
                                    uint64_t stackBytes);

ZbinImage buildZbinObjectImage(const ZbinModuleSpec& spec);
std::vector<uint8_t> emitZbinObject(const ZbinModuleSpec& spec);
void writeZbinObject(const std::string& path, const ZbinModuleSpec& spec);

/** 对已构造的 ZbinImage 走严格 encode/parse（拒绝非法权限、边界、布局等）。 */
std::vector<uint8_t> emitZbinImage(const ZbinImage& image);

/** 只做确定性排序；未知 order 拒绝。 */
std::vector<ZbinArchiveMember> sortZbinArchiveMembers(std::vector<ZbinArchiveMember> members,
                                                      ZbinArchiveOrder order);
/** 成员必须为完整 kind=4 对象；拒绝嵌套归档、坏名与重复名。 */
std::vector<uint8_t> emitZbinArchive(const ZbinArchiveSpec& spec);
void writeZbinArchive(const std::string& path, const ZbinArchiveSpec& spec);

/* ---- 链接桥 ---- */

struct ZbinLinkInput {
  /** 零基根对象（完整 kind=4 ZBIN 字节）。 */
  std::vector<std::vector<uint8_t>> objects;
  /** 可选静态归档（完整 kind=5 ZBIN 字节），按成员顺序解析未解析强符号。 */
  std::vector<std::vector<uint8_t>> archives;
};

struct ZbinLinkOptions {
  ZbinKind kind = ZbinKind::Executable;
  std::string entrySymbol;
  uint64_t entryOffset = 0;
  uint64_t stackBytes = 0;
};

struct ZbinLinkObjectSpan {
  std::string label;
  uint64_t codeOffset = 0;
  uint64_t codeBytes = 0;
  std::size_t instructionCount = 0;
};

struct ZbinLinkPlan {
  ZbinKind kind = ZbinKind::Executable;
  std::vector<Zcp3Instruction> code;
  std::vector<uint8_t> ro;
  std::vector<uint8_t> data;
  uint64_t dataMemorySize = 0;
  uint64_t codeAlignment = kZbinCodeAlignment;
  uint64_t roAlignment = 1;
  uint64_t dataAlignment = 1;
  uint64_t entryOffset = 0;
  uint64_t stackBytes = 0;
  std::vector<ZbinSymbolSpec> symbols;
  std::vector<ZbinRelocationSpec> relocations;
  /** 被拉入的归档成员稳定标签 `archive#N/member`，按选择顺序。 */
  std::vector<std::string> selectedArchiveMembers;
  /** 合并后各对象在 CODE 中的位置（根对象在前，归档成员在后），供调试侧车合并。 */
  std::vector<ZbinLinkObjectSpan> objectSpans;
};

/** 合并同类段、解析强/动态符号、平移符号与重定位并生成待发射计划。 */
ZbinLinkPlan planZbinLink(const ZbinLinkInput& input, const ZbinLinkOptions& options);
/** 以计划直接发射 executable/shared/driver 的 ZBIN 字节。 */
std::vector<uint8_t> emitZbinLink(const ZbinLinkInput& input, const ZbinLinkOptions& options);

struct ZbinAppliedRelocation {
  uint64_t section = 0;
  uint64_t offset = 0;
  uint64_t symbolAddress = 0;
  uint64_t patchEndAddress = 0;
  uint64_t value = 0;
};

/**
 * 应用单条重定位到 image.sections[relocation.section].data 的 8 B 小端补丁。
 * sectionAddress 为该段装载基址；symbolAddress 为解析后的符号地址。
 * 数学越界（u64/i64）或补丁超出文件字节拒绝。
 */
ZbinAppliedRelocation applyZbinRelocationPatch(ZbinImage& image, const ZbinRelocation& relocation,
                                               uint64_t sectionAddress, uint64_t symbolAddress);

/**
 * 按 sectionBases（目录索引）与 externalSymbolAddresses（按符号索引；空表示无导入）
 * 解析并应用全部重定位。定义符号地址为 sectionBases[symbol.section]+symbol.offset。
 */
std::vector<ZbinAppliedRelocation> applyZbinRelocations(
    ZbinImage& image, const std::vector<uint64_t>& sectionBases,
    const std::vector<uint64_t>& externalSymbolAddresses = {});

/* ---- 调试/反汇编桥（不改变二进制） ---- */

struct ZbinDebugEntry {
  std::size_t instruction = 0;
  uint64_t codeOffset = 0;
  uint64_t pc = 0;
  std::string instructionText;
  int line = 0;
  std::string file;
  std::string function;
};

struct ZbinDebugMap {
  uint64_t basePc = 0;
  uint64_t codeBytes = 0;
  std::vector<ZbinDebugEntry> entries;
};

/** sites 为空或与指令数一致；basePc 必须 16 B 对齐。 */
ZbinDebugMap buildZbinDebugMap(std::span<const uint8_t> codeBytes,
                               std::span<const DebugSite> sites = {}, uint64_t basePc = 0);
/** 取 image 的 CODE 段字节。 */
ZbinDebugMap buildZbinDebugMap(const ZbinImage& image, std::span<const DebugSite> sites = {},
                               uint64_t basePc = 0);
/** 使用 spec.module.code 与 spec.module.codeSites。 */
ZbinDebugMap buildZbinDebugMap(const ZbinProgramSpec& spec, uint64_t basePc = 0);

const ZbinDebugEntry* findZbinDebugEntryAtPc(const ZbinDebugMap& map, uint64_t pc) noexcept;
/** 校验 PC 对齐与范围；失败抛带位置格式的 obr::Error。 */
const ZbinDebugEntry& zbinDebugEntryAtPc(const ZbinDebugMap& map, uint64_t pc);
int zbinDebugLineAtPc(const ZbinDebugMap& map, uint64_t pc);
/** 返回首个命中该源行的指令 PC；行号必须 >=1。 */
std::optional<uint64_t> zbinDebugPcForLine(const ZbinDebugMap& map, int line);

std::string formatZbinDebugText(const ZbinDebugMap& map);
std::string formatZbinDebugJson(const ZbinDebugMap& map);

/** `obr-zbin-debug 1` textual sidecar (same format consumed by zbin-tool/imageView). */
std::string formatZbinDebugSidecar(const ZbinImage& image, const ZbinDebugMap& map);
void writeZbinDebugSidecar(const std::string& path, const ZbinImage& image, const ZbinDebugMap& map);

}  // namespace obr
