#pragma once

#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

namespace obr {

/* ZBIN 固定布局常量。所有多字节整数均为小端。 */
inline constexpr uint64_t kZbinHeaderBytes = 64;
inline constexpr uint64_t kZbinDirectoryOffset = 64;
inline constexpr uint64_t kZbinDirectoryEntryBytes = 48;
inline constexpr uint16_t kZbinFormatVersion = 1;
inline constexpr uint64_t kZbinSymbolEntryBytes = 48;
inline constexpr uint64_t kZbinRelocationEntryBytes = 40;
inline constexpr uint64_t kZbinPatchBytes = 8;
inline constexpr uint64_t kZbinCodeAlignment = 16;
inline constexpr uint64_t kZbinStackAlignment = 16;

/* Wire 权限位；各段必须使用 SectionRegistry 登记的精确权限。 */
inline constexpr uint64_t kZbinRightsRead = 1;
inline constexpr uint64_t kZbinRightsWrite = 2;
inline constexpr uint64_t kZbinRightsExecute = 4;
inline constexpr uint64_t kZbinRightsManage = 8;
inline constexpr uint64_t kZbinRightsGrant = 16;
inline constexpr uint64_t kZbinRightsMask = 31;
inline constexpr uint64_t kZbinHeaderFlagsZero = 0;
inline constexpr uint64_t kZbinHeaderReservedZero = 0;

enum class ZbinKind : uint16_t {
  Executable = 1,
  Shared = 2,
  Driver = 3,
  Object = 4,
  Archive = 5,
};

enum class ZbinSectionType : uint64_t {
  Code = 1,
  Ro = 2,
  Data = 3,
  Str = 4,
  Sym = 5,
  Rel = 6,
  Members = 7,
};

enum class ZbinSymbolBinding : uint64_t {
  Local = 0,
  Export = 1,
  Import = 2,
};

enum class ZbinRelocationKind : uint64_t {
  Address = 1,
  Relative = 2,
};

struct ZbinHeader {
  uint16_t formatVersion = kZbinFormatVersion;
  uint16_t kind = 0;
  uint64_t fileBytes = 0;
  uint64_t entry = 0;
  uint64_t directory = kZbinDirectoryOffset;
  uint64_t count = 0;
  uint64_t stackBytes = 0;
  uint64_t flags = kZbinHeaderFlagsZero;
  uint64_t reserved = kZbinHeaderReservedZero;
};

struct ZbinSection {
  uint64_t type = 0;
  uint64_t offset = 0;
  uint64_t fileSize = 0;
  uint64_t memorySize = 0;
  uint64_t alignment = 1;
  uint64_t rights = 0;
  /* 文件内字节；编码时 fileSize 由它推导，解析时等于 fileSize。 */
  std::vector<uint8_t> data;
};

struct ZbinSymbol {
  uint64_t nameOffset = 0;
  uint64_t section = 0; /* 零基目录索引；导入时为 0 */
  uint64_t offset = 0;
  uint64_t size = 0;
  uint64_t binding = 0; /* 0 本地 / 1 导出 / 2 导入 */
  uint64_t module = 0;  /* 0 静态未解析；否则 STR 模块名偏移 + 1 */
  /* 解析时填写的名字视图；编码从原始字段生成，不从这里回填。 */
  std::string name;
  std::string moduleName;
};

struct ZbinRelocation {
  uint64_t section = 0; /* 零基目录索引 */
  uint64_t offset = 0;
  uint64_t symbol = 0; /* 零基 SYM 索引 */
  uint64_t kind = 0;   /* 1 地址+addend；2 相对补丁末端 */
  int64_t addend = 0;
};

struct ZbinArchiveMember {
  std::string name;
  /* 完整 ZBIN kind=4 字节。 */
  std::vector<uint8_t> object;
};

struct ZbinImage {
  ZbinHeader header;
  std::vector<ZbinSection> sections;
  /* 解析得到的结构视图；不改变 sections 里的原始字节。 */
  std::vector<ZbinSymbol> symbols;
  std::vector<ZbinRelocation> relocations;
  std::vector<ZbinArchiveMember> members;
};

struct ZbinStringTable {
  std::vector<uint8_t> bytes;
  /* 与输入名字一一对应；重复名字复用同一长度字偏移。 */
  std::vector<uint64_t> offsets;
};

std::string zbinKindName(uint16_t kind);
bool zbinIsKnownKind(uint16_t kind);
bool zbinIsKnownSectionType(uint64_t type);
/* 未知类型返回 0。 */
uint64_t zbinSectionRights(uint64_t type);

/** 严格解析并校验完整 ZBIN 容器；失败抛 obr::Error。 */
ZbinImage parseZbinBytes(const std::vector<uint8_t>& data, const std::string& label = {});
ZbinImage readZbin(const std::string& path);

/** 按确定性布局编码并回读校验；相同输入得到相同字节。 */
std::vector<uint8_t> encodeZbin(const ZbinImage& image);
void writeZbin(const std::string& path, const ZbinImage& image);

/** 按 SectionRegistry 填权限，memorySize=0 取 fileSize，alignment=0 取段默认。 */
ZbinSection makeZbinSection(uint64_t type, std::vector<uint8_t> data, uint64_t memorySize = 0,
                            uint64_t alignment = 0);
ZbinStringTable buildZbinStringTable(const std::vector<std::string>& names);
std::vector<uint8_t> encodeZbinSymbolTable(const std::vector<ZbinSymbol>& symbols);
std::vector<uint8_t> encodeZbinRelocationTable(const std::vector<ZbinRelocation>& relocations);
std::vector<uint8_t> encodeZbinArchiveMembers(const std::vector<ZbinArchiveMember>& members);

/**
 * 应用一条重定位并返回 64 位写入值。
 * kind=1：符号地址 + addend，按 u64 数学范围检查。
 * kind=2：符号地址 + addend - patchEndAddress，按 i64 数学范围检查，返回补码位型。
 */
uint64_t zbinApplyRelocation(uint64_t kind, uint64_t symbolAddress, int64_t addend, uint64_t patchEndAddress);

}  // namespace obr
