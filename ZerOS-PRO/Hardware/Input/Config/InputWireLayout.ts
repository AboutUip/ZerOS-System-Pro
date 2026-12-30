/**
 * @module ZerOS.Hardware.Input.InputWireLayout
 * @description Guest-visible ZKP2 / ZPP2 event ring layout in supervisor RAM.
 *
 * Both rings live in a SharedArrayBuffer mapped by the CPU and board workers,
 * so producer writes are immediately visible to the supervisor without page
 * cache invalidation and without memory-worker transactions. Addresses in the
 * kernel header (inputwire.mr) and here are bit addresses; each byte is eight
 * bits apart like every other Obr memory address.
 */

import { ZerOS as DeviceBusLayoutRoot } from "../../DeviceBus/Config/DeviceBusLayout";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Input {
      const DeviceBusLayout = DeviceBusLayoutRoot.Hardware.DeviceBus;
      /* 输入环位于监督核槽尾的空闲窗口（WindowLimit 之后、AP 引导记录之前），
         不再落进动态控制台区；G3-R 回滚扩容曾因此覆盖键盘环头并让输入永久失效。 */
      export const InputRingBaseBit = 676000000;
      export const InputKeyboardBaseBit = 676000000;
      export const InputKeyboardHeaderBits = 128 * 8;
      export const InputKeyboardSlots = 4096;
      export const InputKeyboardTextBytes = 65536;
      export const InputKeyboardDescBaseBit = InputKeyboardBaseBit + InputKeyboardHeaderBits;
      export const InputKeyboardArenaBaseBit = InputKeyboardDescBaseBit + InputKeyboardSlots * 64;
      export const InputKeyboardArenaBytes = 3145728;
      export const InputKeyboardEndBit = InputKeyboardArenaBaseBit + InputKeyboardArenaBytes * 8;

      export const InputPointerBaseBit = 701500032;
      export const InputPointerHeaderBits = 128 * 8;
      export const InputPointerSlots = 4096;
      export const InputPointerPointers = 32;
      export const InputPointerStrideBits = 96 * 8;
      export const InputPointerEventsBaseBit = InputPointerBaseBit + InputPointerHeaderBits;
      export const InputPointerEndBit = InputPointerEventsBaseBit + InputPointerSlots * InputPointerStrideBits;

      export const InputRingEndBit = InputPointerEndBit;

      /* DeviceBus v1 紧接旧输入环之后，和旧输入环共用同一块共享监督内存页。
         旧输入环的基址/偏移/布局保持不变；DeviceBusBaseBit 恰好等于 InputRingEndBit。 */
      export const DeviceBusBaseBit = DeviceBusLayout.DeviceBusBaseBit;
      export const DeviceBusBaseBits = DeviceBusLayout.DeviceBusBaseBits;
      export const DeviceBusBitLength = DeviceBusLayout.DeviceBusBitLength;
      export const DeviceBusEndBit = DeviceBusLayout.DeviceBusEndBit;
      export const DeviceBusBytes = DeviceBusLayout.DeviceBusBytes;
      export const SharedPageBaseBit = InputRingBaseBit;
      export const SharedPageEndBit = DeviceBusEndBit;
      /** 整个共享监督页（旧输入环 + DeviceBus）的字节数，8 字节对齐。 */
      export const InputRingPageBytes = (SharedPageEndBit - InputRingBaseBit) / 8;
      /** DeviceBus 区在共享页内的字节偏移。 */
      export const DeviceBusBaseOffsetBytes = (DeviceBusBaseBit - InputRingBaseBit) / 8;

      export const InputMagicKeyboard = 0x32504b5an;
      export const InputMagicPointer = 0x3250505an;
      export const InputHeaderGeneration = 1n;
      export const InputHeaderEvents = 4096n;
      export const InputHeaderTextBytes = 65536n;
      export const InputHeaderPointers = 32n;

      /** Header word byte offsets from each ring base. */
      export const InputHeaderOffset = {
        Magic: 0,
        Generation: 8,
        Events: 16,
        Param: 24,
        Ready: 32,
        Producer: 40,
        Consumer: 48,
        Overflow: 56,
        OverflowCount: 64,
        Invalid: 72,
        Reserved: 80,
      } as const;

      export const InputKeyboardBaseOffsetBytes = (InputKeyboardBaseBit - InputRingBaseBit) / 8;
      export const InputPointerBaseOffsetBytes = (InputPointerBaseBit - InputRingBaseBit) / 8;
      export const InputKeyboardDescOffsetBytes = (InputKeyboardDescBaseBit - InputRingBaseBit) / 8;
      export const InputKeyboardArenaOffsetBytes = (InputKeyboardArenaBaseBit - InputRingBaseBit) / 8;
      export const InputPointerEventsOffsetBytes = (InputPointerEventsBaseBit - InputRingBaseBit) / 8;
    }
  }
}
