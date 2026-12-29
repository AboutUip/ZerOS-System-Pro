#pragma once

#include <cstdint>

#include "../Diagnostic.hpp"
#include "Layout.generated.hpp"

namespace obr {

// 这些地址会随 -slot 改写，所以不是编译期常量。0 号核心保持原值。
// 窗口起点是调用参数字。alloc 把位数写在这里，监督核从同一处读。
// 栈指针若也放在起点，内联进调用方之后这次写入会把栈指针盖成参数，下一次调用越界。
// 栈数据从 kStack 往上长。指针字放在栈数据前一个字，落在数据下限和栈之间的空隙里。
// 初值全部来自 MachineSpec → Layout.generated.hpp；这里不再手写。
inline std::int64_t kSp = obr::layout::kSpAtBits;
inline std::int64_t kStack = obr::layout::kStackAtBits;
inline std::int64_t kFrame = obr::layout::kFrameAtBits;
inline std::int64_t kStatic = obr::layout::kStaticAtBits;
inline std::int64_t kHeapPtr = obr::layout::kHeapPtrAtBits;
inline std::int64_t kHeap = obr::layout::kHeapAtBits;
// 界面库的原点栈、按键边沿和运行时参数。每个槽 64 位。
inline std::int64_t kUi = obr::layout::kUiAtBits;
/* 对象级链接的编译期数据基址：常量字符串/结构体/类常量从 kHeap+kConstBase
   开始排；普通单文件编译和源码级链接都用 0。 */
inline std::int64_t kConstBase = 0;
/* M2 触发点 (d)：影子析构记录链的运行时单元（索引同 kUi 单元块，155-157 空位）。
   链根每任务一个字（窗口私有，任务入口清零），不占任务结构 19 字。 */
constexpr int kDtorRootCell = 155;
constexpr int kDtorLinkCell = 156;
constexpr int kDtorFrameCell = 157;
constexpr int kDtorSweepCell = 158;
constexpr int kDeferLinkCell = 159;
constexpr int kDtorSpCell = 171;
/* 字符串内容比较的暂存。172 起，不和析构链、集合例程的单元重叠。
   比较整段标量一次做完，不在循环里让出。 */
constexpr int kStrEqLinkCell = 172;
constexpr int kStrEqLeftCell = 173;
constexpr int kStrEqRightCell = 174;
constexpr int kStrEqLenCell = 175;
constexpr int kStrEqIndexCell = 176;
/* 字符串拼接和 obr::text::from 的暂存。177 起继续用 kUi 单元块；
   旧实现把槽写死在低地址，代码映像长大后会直接盖住代码。 */
constexpr int kConcatLinkCell = 177;
constexpr int kConcatLeftCell = 178;
constexpr int kConcatRightCell = 179;
constexpr int kConcatLeftLenCell = 180;
constexpr int kConcatRightLenCell = 181;
constexpr int kConcatOutCell = 182;
constexpr int kFromLinkCell = 183;
constexpr int kFromArrayCell = 184;
constexpr int kFromCountCell = 185;
constexpr int kFromStringCell = 186;
constexpr int kFromIndexCell = 187;
/* 一次调用会把每个参数都停在临时槽里。九个参数时第八个槽正好压住栈顶，
   随后第一次压栈会盖掉最后一个参数，被调用方读到 0。槽要比最长的参数表多。 */
constexpr int kTemps = 32;
constexpr int kWordStride = 64;
inline std::int64_t kStackStride = obr::layout::kStackStrideBits;
inline std::int64_t kHeapStride = obr::layout::kHeapStrideBits;
inline std::int64_t kStaticStride = obr::layout::kStaticStrideBits;
/* 任务窗口布局的地址下限。窗口基址由内核分配，CPU install 把数据地址加上
   windowOrigin - kTaskDataFloor。 */
constexpr int kTaskDataFloor = obr::layout::kTaskDataFloorBits;

/**
 * 用户任务的 flat 布局：栈、静态区、堆都放进 512KiB 任务窗口。
 * 所有地址仍从 kTaskDataFloor 起，因此 CPU 会把它们按任务窗口基址重定位。
 * 内核/固件仍用 applySlot 的旧布局。
 */
inline void applyFlat() {
  kSp = kTaskDataFloor + 0x1000;
  kStack = kTaskDataFloor + 0x2000;
  kStatic = kTaskDataFloor + 0x90000;
  kHeapPtr = kTaskDataFloor + 0xA0000;
  kFrame = kTaskDataFloor + 0xA1000;
  kUi = kTaskDataFloor + 0xA2000;
  kHeap = kTaskDataFloor + 0xB0000;
  kStackStride = 0x80000;
  kStaticStride = 0x10000;
  kHeapStride = 0x200000;
}

/**
 * 用户 -pie / -shared 的紧凑布局。
 * 运行堆起点（kUserSpan）在参数块之后，由 task.obr 使用；这里只放编译器数据。
 * 内核仍用 applySlot 的旧布局。
 */
inline void applyUser() {
  kSp = obr::layout::kUserSpAtBits;
  kStack = obr::layout::kUserStackAtBits;
  kFrame = obr::layout::kUserFrameAtBits;
  kStatic = obr::layout::kUserStaticAtBits;
  kHeapPtr = obr::layout::kUserHeapPtrAtBits;
  kHeap = obr::layout::kUserHeapAtBits;
  kUi = obr::layout::kUserUiAtBits;
  kStackStride = obr::layout::kUserStackStrideBits;
  kHeapStride = obr::layout::kUserHeapStrideBits;
  kStaticStride = obr::layout::kUserStaticStrideBits;
}

// 把编译器自己的窗口挪到核心 slot 上。用户写出的小立即数不动。
// 槽距由 MachineSpec 派生，与沙盒、内核契约相同，是官方标定，不是协议。
// 0 号核心上，数据下限到编译器栈之间是 8 份用户堆，每份 8388608 位。
inline void applySlot(int slot) {
  if (slot == 0) return;
  if (slot < 0 || slot > obr::layout::kMaxCompilerSlot) fail("核心槽不在编译器的 0 到 kMaxCompilerSlot");
  const std::int64_t delta = static_cast<std::int64_t>(slot) * obr::layout::kSlotBits;
  kSp += delta;
  kStack += delta;
  kFrame += delta;
  kStatic += delta;
  kHeapPtr += delta;
  kHeap += delta;
  kUi += delta;
}

}  // namespace obr
