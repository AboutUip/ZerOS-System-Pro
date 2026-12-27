#pragma once

#include "../image/Debug.hpp"

#include <string>
#include <vector>

namespace obr {

/**
 * 在已经生成的指令上做窥孔。
 * 同一地址的重复装入会去掉。整数立即数折叠覆盖完整有符号 64 位，不再按数值区间猜测。
 * 数据地址显式标记为 place.addr，与普通立即数分属不同地址身份，不会被数值折叠或重定位混淆。
 *
 * M-D（volatile 面全关）：volatile 访问以 `vld.` / `vst.` 未登记助记符面发射（编码与
 * ldi./sti. 相同）。四个危险优化——重复 load 合并（takeLoad/holds）、常量匹配删读（holds
 * 常量条件）、store→load 转发（rememberStore）、常量指针折叠（Fold::knownAddr_）——对
 * volatile 访问全部屏蔽：vld./vst. 在这里按未知助记符待遇（liveOf=Keep+Clobber、
 * forward=clearAll），任何一条 volatile 访问都逐条保留。重排今天本就不存在：forward 只删
 * 或原位替换，从不交换顺序——「不可重排」已成立；将来若加重排器，volatile 面是硬约束。
 * 内联展开不跨 volatile 合并（展开后 volatile 访问仍逐条保留）。
 */
void peel(std::string& text, std::vector<DebugSite>& sites);

}  // namespace obr
