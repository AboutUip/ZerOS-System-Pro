#pragma once

#include "../Ast.hpp"
#include "Debug.hpp"

#include <cstdint>
#include <string>
#include <vector>

namespace obr {

struct StoredHeader {
  std::string name;
  std::string path;
  std::string text;
};

struct ObjectSymbol {
  std::string name;
  /** 导入所属模块；导出为空串。 */
  std::string module;
  uint8_t binding = 0; /* 0 local, 1 global, 2 undefined */
  uint8_t visibility = 0;
  uint32_t section = 0;
  uint64_t value = 0;
  uint64_t size = 0;
};

struct ObjectReloc {
  uint32_t type = 0;
  uint8_t width = 64;
  uint64_t offset = 0;
  uint32_t symbol = 0;
  int64_t addend = 0;
};

/** 对象生成时的布局与数据切片。旧对象没有这一段，链接器退回文本重定位。 */
struct ObjectLayout {
  int64_t sp = 0;
  int64_t stack = 0;
  int64_t frame = 0;
  int64_t staticBase = 0;
  int64_t heapPtr = 0;
  int64_t heap = 0;
  int64_t ui = 0;
  int64_t constStart = 0;
  int64_t constEnd = 0;
  int64_t staticCount = 0;
};

struct ObjectData {
  std::string code;
  std::string source;
  std::string sourcePath;
  std::string compilerBuildId;
  uint64_t sourceHash = 0;
  uint64_t sourceSize = 0;
  uint32_t formatVersion = 0;
  uint32_t languageVersion = 0;
  uint32_t abiVersion = 0;
  std::vector<StoredHeader> headers;
  std::vector<ObjectSymbol> symbols;
  std::vector<ObjectReloc> relocs;
  std::vector<DebugSite> debug;
  ObjectLayout layout;
  bool hasLayout = false;
};

/* FNV-1a 64; 只用于对象/缓存标识，不当作密码学摘要。 */
uint64_t objectHash(const std::string& text);

/* 写 `.zlo`。sourcePath/header path 会转成相对路径；绝对宿主路径不落盘。 */
void writeObject(const std::string& path, const std::string& sourceText, const std::string& sourcePath,
                 int languageVersion, const std::vector<HeaderFile>& headers, const Generated& generated,
                 const Unit& unit, bool writeDebugSidecar);

ObjectData readObject(const std::string& path);

/** 从内存字节读一个对象；供 `.zla` 成员和对象预览复用。 */
ObjectData readObjectBytes(const std::vector<uint8_t>& data, const std::string& label);

}  // namespace obr
