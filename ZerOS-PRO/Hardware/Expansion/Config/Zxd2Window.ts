/**
 * @module ZerOS.Hardware.Expansion.Zxd2Window
 * @description ZXD2 BAR 在 MMIO 孔径里的窗口
 */

import { ZerOS as ConfigRoot } from "./Zxd2Config";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Expansion {
      export const AlignBytes = ConfigRoot.Hardware.Expansion.PageBytes;
      export const NativePageBytes = 65536;
      export const BarBaseBytes = ConfigRoot.Hardware.Expansion.BarBaseBytes;
      export const BarSizeBytes = ConfigRoot.Hardware.Expansion.BarSizeBytes;
    }
  }
}
