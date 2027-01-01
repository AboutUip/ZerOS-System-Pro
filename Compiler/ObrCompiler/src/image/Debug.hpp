#pragma once

#include <cstdint>
#include <string>

namespace obr {

/**
 * 一条最终指令在源码里的位置。
 * 行号从 1 起。0 表示这条指令是编译器补的，没有对应的源行。
 * 源文件和函数名可以是空串。这不是程序二进制的一部分。
 */
struct DebugSite {
  std::string file;
  int line = 0;
  std::string function;
};

}  // namespace obr
