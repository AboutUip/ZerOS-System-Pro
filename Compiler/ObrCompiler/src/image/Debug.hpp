#pragma once

#include <cstdint>
#include <string>
#include <vector>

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

/** 助记符文本，以及与每一行对齐的源位置。位置不写进文本。 */
struct Generated {
  std::string text;
  std::vector<DebugSite> sites;
  /** 对象级链接的数据元信息：常量区从 kHeap+constStart 排到 constEnd（相对地址）。 */
  int64_t constStart = 0;
  int64_t constEnd = 0;
};

}  // namespace obr
