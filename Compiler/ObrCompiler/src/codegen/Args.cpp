/* Args.cpp —— main(array[string]) 的入口序言。
   任务窗口里的参数块已经由内核放好。布局与 obr.proc.proc::args / obr.sys 相同，不另做一套：
   界限起点之后 512 KiB（65536*64，不写成一条不小于 1048576 的立即数），
   字 0 是个数（含程序名），长度从 +256 起一条一个字，UTF-8 八位组从 +16640 起、相邻隔 8 位。
   序言自己 query(1, 8, core()) 取界限。程序不写 home，也不 import obr.sys。
   无参 main 不发这段。个数超出 0..128、长度为负、八位组总数超过 8192，或 UTF-8 不合法时停机。 */

#include "Generator.hpp"

namespace obr {

constexpr int kBuildFrame = 512;
constexpr int kTextFrame = 640;
constexpr int kSlotBase = 64;
constexpr int kSlotArgc = 128;
constexpr int kSlotIndex = 192;
constexpr int kSlotArray = 256;
constexpr int kSlotFilled = 320;
constexpr int kSlotLen = 384;
constexpr int kSlotStr = 448;
constexpr int kTextPtr = 64;
constexpr int kTextLen = 128;
constexpr int kTextCursor = 192;
constexpr int kTextCount = 256;
constexpr int kTextObj = 320;
constexpr int kTextPass = 384;
constexpr int kTextAt = 448;
constexpr int kTextScalar = 512;
constexpr int kTextLead = 576;

void Generator::argsPrologue(int frame) {
  emit("load.64 r4, " + std::to_string(kSp));
  emit("sti.64 r7, r4");
  emit("place r5, " + std::to_string(frame));
  emit("add r4, r4, r5");
  emit("store.64 r4, " + std::to_string(kSp));
}

void Generator::argsEpilogue(int frame) {
  emit("or r6, r0, r0");
  emit("load.64 r4, " + std::to_string(kSp));
  emit("place r5, " + std::to_string(frame));
  emit("sub r4, r4, r5");
  emit("store.64 r4, " + std::to_string(kSp));
  emit("ldi.64 r7, r4");
  emit("or r0, r6, r6");
  emit("ret");
}

void Generator::argsLoad(int frame, int offset) {
  emit("load.64 r4, " + std::to_string(kSp));
  emit("place r5, " + std::to_string(frame));
  emit("sub r4, r4, r5");
  emit("place r5, " + std::to_string(offset));
  emit("add r5, r4, r5");
  emit("ldi.64 r0, r5");
}

void Generator::argsStore(int frame, int offset) {
  emit("or r3, r0, r0");
  emit("load.64 r4, " + std::to_string(kSp));
  emit("place r5, " + std::to_string(frame));
  emit("sub r4, r4, r5");
  emit("place r5, " + std::to_string(offset));
  emit("add r5, r4, r5");
  emit("sti.64 r3, r5");
}

void Generator::emitArgsHeap() {
  const std::string ready = fresh("argv");
  emit("or r3, r0, r0");
  emit("load.64 r4, " + std::to_string(kHeapPtr));
  emit("place r5, 0");
  emit("eq r1, r4, r5");
  emit("jz r1, " + ready);
  emit("place r4, " + std::to_string(kHeap));
  emit(ready + ":");
  emit("or r0, r4, r4");
  emit("add r4, r4, r3");
  emit("store.64 r4, " + std::to_string(kHeapPtr));
}

void Generator::emitArgsNeedByte() {
  const std::string ok = fresh("argv");
  argsLoad(kTextFrame, kTextCursor);
  emit("or r1, r0, r0");
  argsLoad(kTextFrame, kTextLen);
  emit("lt r2, r1, r0");
  emit("jnz r2, " + ok);
  emit("place r1, 1");
  emit("jnz r1, __args_bad");
  emit(ok + ":");
  argsLoad(kTextFrame, kTextPtr);
  emit("or r2, r0, r0");
  emit("place r5, 8");
  emit("mul r5, r1, r5");
  emit("add r5, r2, r5");
  emit("ldi.octet r0, r5");
  emit("place r5, 255");
  emit("and r0, r0, r5");
  emit("or r6, r0, r0");
  emit("place r5, 1");
  emit("add r0, r1, r5");
  argsStore(kTextFrame, kTextCursor);
  emit("or r0, r6, r6");
}

void Generator::emitArgsCont() {
  argsStore(kTextFrame, kTextScalar);
  emitArgsNeedByte();
  emit("or r6, r0, r0");
  emit("place r5, 192");
  emit("and r1, r6, r5");
  emit("place r5, 128");
  emit("eq r2, r1, r5");
  emit("jz r2, __args_bad");
  argsLoad(kTextFrame, kTextScalar);
  emit("place r5, 6");
  emit("shl r0, r0, r5");
  emit("place r5, 63");
  emit("and r1, r6, r5");
  emit("or r0, r0, r1");
}

void Generator::emitArgsLeadCont(int lead, int limit, bool low) {
  const std::string skip = fresh("argv");
  argsLoad(kTextFrame, kTextLead);
  emit("place r1, " + std::to_string(lead));
  emit("eq r2, r0, r1");
  emit("jz r2, " + skip);
  emit("place r1, " + std::to_string(limit));
  if (low) {
    emit("lt r2, r6, r1");
    emit("jnz r2, __args_bad");
  } else {
    emit("le r2, r6, r1");
    emit("jz r2, __args_bad");
  }
  emit(skip + ":");
}

void Generator::emitArgsScalar() {
  const std::string ascii = fresh("argv");
  const std::string two = fresh("argv");
  const std::string three = fresh("argv");
  const std::string four = fresh("argv");
  const std::string done = fresh("argv");
  emitArgsNeedByte();
  emit("place r1, 128");
  emit("lt r2, r0, r1");
  emit("jnz r2, " + ascii);
  emit("or r6, r0, r0");
  argsStore(kTextFrame, kTextLead);
  emit("place r1, 194");
  emit("lt r2, r6, r1");
  emit("jnz r2, __args_bad");
  emit("place r1, 223");
  emit("le r2, r6, r1");
  emit("jnz r2, " + two);
  emit("place r1, 239");
  emit("le r2, r6, r1");
  emit("jnz r2, " + three);
  emit("place r1, 240");
  emit("lt r2, r6, r1");
  emit("jnz r2, __args_bad");
  emit("place r1, 244");
  emit("le r2, r6, r1");
  emit("jz r2, __args_bad");
  emit("place r1, 1");
  emit("jnz r1, " + four);
  emit(ascii + ":");
  emit("place r1, 1");
  emit("jnz r1, " + done);
  emit(two + ":");
  emit("place r5, 31");
  emit("and r0, r6, r5");
  emitArgsCont();
  emit("place r1, 1");
  emit("jnz r1, " + done);
  emit(three + ":");
  emit("place r5, 15");
  emit("and r0, r6, r5");
  argsStore(kTextFrame, kTextScalar);
  emitArgsNeedByte();
  emit("or r6, r0, r0");
  emit("place r5, 192");
  emit("and r1, r6, r5");
  emit("place r5, 128");
  emit("eq r2, r1, r5");
  emit("jz r2, __args_bad");
  emitArgsLeadCont(224, 160, true);
  emitArgsLeadCont(237, 159, false);
  argsLoad(kTextFrame, kTextScalar);
  emit("place r5, 6");
  emit("shl r0, r0, r5");
  emit("place r5, 63");
  emit("and r1, r6, r5");
  emit("or r0, r0, r1");
  emitArgsCont();
  emit("place r1, 1");
  emit("jnz r1, " + done);
  emit(four + ":");
  emit("place r5, 7");
  emit("and r0, r6, r5");
  argsStore(kTextFrame, kTextScalar);
  emitArgsNeedByte();
  emit("or r6, r0, r0");
  emit("place r5, 192");
  emit("and r1, r6, r5");
  emit("place r5, 128");
  emit("eq r2, r1, r5");
  emit("jz r2, __args_bad");
  emitArgsLeadCont(240, 144, true);
  emitArgsLeadCont(244, 143, false);
  argsLoad(kTextFrame, kTextScalar);
  emit("place r5, 6");
  emit("shl r0, r0, r5");
  emit("place r5, 63");
  emit("and r1, r6, r5");
  emit("or r0, r0, r1");
  emitArgsCont();
  emitArgsCont();
  emit(done + ":");
}

void Generator::emitArgsText() {
  const std::string loop = fresh("argv");
  const std::string writing = fresh("argv");
  const std::string next = fresh("argv");
  const std::string endPass = fresh("argv");
  const std::string done = fresh("argv");
  emit("__args_text:");
  argsPrologue(kTextFrame);
  emit("or r0, r1, r1");
  argsStore(kTextFrame, kTextPtr);
  emit("or r0, r2, r2");
  argsStore(kTextFrame, kTextLen);
  emit("place r0, 0");
  argsStore(kTextFrame, kTextCursor);
  argsStore(kTextFrame, kTextCount);
  argsStore(kTextFrame, kTextPass);
  argsStore(kTextFrame, kTextAt);
  emit(loop + ":");
  argsLoad(kTextFrame, kTextCursor);
  emit("or r6, r0, r0");
  argsLoad(kTextFrame, kTextLen);
  emit("lt r2, r6, r0");
  emit("jz r2, " + endPass);
  emitArgsScalar();
  argsStore(kTextFrame, kTextScalar);
  argsLoad(kTextFrame, kTextPass);
  emit("place r1, 0");
  emit("eq r2, r0, r1");
  emit("jz r2, " + writing);
  argsLoad(kTextFrame, kTextCount);
  emit("place r1, 1");
  emit("add r0, r0, r1");
  argsStore(kTextFrame, kTextCount);
  emit("place r1, 1");
  emit("jnz r1, " + next);
  emit(writing + ":");
  argsLoad(kTextFrame, kTextObj);
  emit("or r6, r0, r0");
  argsLoad(kTextFrame, kTextAt);
  emit("place r5, 32");
  emit("mul r0, r0, r5");
  emit("add r0, r6, r0");
  emit("place r5, 64");
  emit("add r0, r0, r5");
  emit("or r6, r0, r0");
  argsLoad(kTextFrame, kTextScalar);
  emit("sti.32 r0, r6");
  argsLoad(kTextFrame, kTextAt);
  emit("place r1, 1");
  emit("add r0, r0, r1");
  argsStore(kTextFrame, kTextAt);
  emit(next + ":");
  emit("place r1, 1");
  emit("jnz r1, " + loop);
  emit(endPass + ":");
  argsLoad(kTextFrame, kTextPass);
  emit("place r1, 0");
  emit("eq r2, r0, r1");
  emit("jz r2, " + done);
  argsLoad(kTextFrame, kTextCount);
  emit("place r5, 32");
  emit("mul r0, r0, r5");
  emit("place r5, 64");
  emit("add r0, r0, r5");
  emit("place r5, 63");
  emit("add r0, r0, r5");
  emit("place r5, -64");
  emit("and r0, r0, r5");
  emitArgsHeap();
  emit("or r6, r0, r0");
  argsLoad(kTextFrame, kTextCount);
  emit("sti.64 r0, r6");
  emit("or r0, r6, r6");
  argsStore(kTextFrame, kTextObj);
  emit("place r0, 1");
  argsStore(kTextFrame, kTextPass);
  emit("place r0, 0");
  argsStore(kTextFrame, kTextCursor);
  argsStore(kTextFrame, kTextAt);
  emit("place r1, 1");
  emit("jnz r1, " + loop);
  emit(done + ":");
  argsLoad(kTextFrame, kTextObj);
  argsEpilogue(kTextFrame);
}

void Generator::emitMainArgs() {
  const std::string loop = fresh("argv");
  const std::string done = fresh("argv");
  emit("__main_args:");
  argsPrologue(kBuildFrame);
  emit("core r0");
  emit("or r3, r0, r0");
  emit("place r1, 1");
  emit("place r2, 8");
  emit("query r0, r1, r2, r3");
  /* 512 KiB = 65536*64。乘积不小于 1048576，不能收成一条 place。 */
  emit("place r1, 65536");
  emit("place r2, 64");
  emit("mul r1, r1, r2");
  emit("add r0, r0, r1");
  argsStore(kBuildFrame, kSlotBase);
  emit("ldi.64 r0, r0");
  argsStore(kBuildFrame, kSlotArgc);
  argsLoad(kBuildFrame, kSlotArgc);
  emit("place r1, 0");
  emit("lt r2, r0, r1");
  emit("jnz r2, __args_bad");
  emit("place r1, 128");
  emit("le r2, r0, r1");
  emit("jz r2, __args_bad");
  emit("place r0, 0");
  argsStore(kBuildFrame, kSlotIndex);
  argsStore(kBuildFrame, kSlotFilled);
  argsLoad(kBuildFrame, kSlotArgc);
  emit("place r1, 1");
  emit("add r0, r0, r1");
  emit("place r1, 64");
  emit("mul r0, r0, r1");
  emitArgsHeap();
  emit("or r6, r0, r0");
  argsLoad(kBuildFrame, kSlotArgc);
  emit("sti.64 r0, r6");
  emit("or r0, r6, r6");
  argsStore(kBuildFrame, kSlotArray);
  emit(loop + ":");
  argsLoad(kBuildFrame, kSlotIndex);
  emit("or r6, r0, r0");
  argsLoad(kBuildFrame, kSlotArgc);
  emit("lt r2, r6, r0");
  emit("jz r2, " + done);
  argsLoad(kBuildFrame, kSlotBase);
  emit("place r1, 256");
  emit("add r6, r0, r1");
  argsLoad(kBuildFrame, kSlotIndex);
  emit("place r5, 64");
  emit("mul r0, r0, r5");
  emit("add r5, r6, r0");
  emit("ldi.64 r0, r5");
  argsStore(kBuildFrame, kSlotLen);
  argsLoad(kBuildFrame, kSlotLen);
  emit("place r1, 0");
  emit("lt r2, r0, r1");
  emit("jnz r2, __args_bad");
  emit("place r1, 8192");
  emit("le r2, r0, r1");
  emit("jz r2, __args_bad");
  emit("or r6, r0, r0");
  argsLoad(kBuildFrame, kSlotFilled);
  emit("add r0, r0, r6");
  emit("place r1, 8192");
  emit("le r2, r0, r1");
  emit("jz r2, __args_bad");
  argsLoad(kBuildFrame, kSlotFilled);
  emit("place r5, 8");
  emit("mul r0, r0, r5");
  emit("or r6, r0, r0");
  argsLoad(kBuildFrame, kSlotBase);
  emit("add r0, r0, r6");
  emit("place r1, 16640");
  emit("add r0, r0, r1");
  emit("or r1, r0, r0");
  argsLoad(kBuildFrame, kSlotLen);
  emit("or r2, r0, r0");
  emit("call __args_text");
  argsStore(kBuildFrame, kSlotStr);
  argsLoad(kBuildFrame, kSlotArray);
  emit("or r6, r0, r0");
  argsLoad(kBuildFrame, kSlotIndex);
  emit("place r5, 64");
  emit("mul r0, r0, r5");
  emit("add r0, r6, r0");
  emit("place r5, 64");
  emit("add r0, r0, r5");
  emit("or r6, r0, r0");
  argsLoad(kBuildFrame, kSlotStr);
  emit("sti.64 r0, r6");
  argsLoad(kBuildFrame, kSlotFilled);
  emit("or r6, r0, r0");
  argsLoad(kBuildFrame, kSlotLen);
  emit("add r0, r6, r0");
  argsStore(kBuildFrame, kSlotFilled);
  argsLoad(kBuildFrame, kSlotIndex);
  emit("place r1, 1");
  emit("add r0, r0, r1");
  argsStore(kBuildFrame, kSlotIndex);
  emit("place r1, 1");
  emit("jnz r1, " + loop);
  emit(done + ":");
  argsLoad(kBuildFrame, kSlotArray);
  argsEpilogue(kBuildFrame);
  emitArgsText();
  emit("__args_bad:");
  emit("halt");
}

}  // namespace obr
