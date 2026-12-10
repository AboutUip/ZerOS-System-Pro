/**
 * @module ZerOS.Hardware.Dma.DescriptorStore
 * @description 在调用方字节里读写一条 32 字节描述符
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只按 ZDMA1 的小端布局读字段、回写 LENGTH / STATUS / COOKIE。
 * 不判断环是否已满，也不查看测试映射。
 * 回写留在同一块字节上，自检才能看见 DONE 和 COOKIE。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 读写
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as ConfigRoot } from "../Config/DmaConfig";
import { ZerOS as FieldRoot } from "../Enum/DescriptorField";
import type { ZerOS as DescRoot } from "../Structure/Descriptor";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Dma {
      const DescriptorBytes = ConfigRoot.Hardware.Dma.DescriptorBytes;
      const DescriptorField = FieldRoot.Hardware.Dma.DescriptorField;
      const storePrefix = "[ZerOS.Hardware.Dma.DescriptorStore]";
      /** STATUS 字段是 16 位。回写时只留下这一宽。 */
      const StatusWidthMask = (1 << 16) - 1;

      type Descriptor = DescRoot.Hardware.Dma.Descriptor;

      /* ------------------------------------------------------------------ */
      /* 2. 读写                                                             */
      /* ------------------------------------------------------------------ */

      function viewOf(bytes: Uint8Array): DataView {
        return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      }

      function requireRoom(bytes: Uint8Array, byteOffset: number): void {
        /* 环槽必须整条落在这块字节里。越出是模型自己的错误，不是客机 fault。 */
        if (!Number.isInteger(byteOffset) || byteOffset < 0 || byteOffset + DescriptorBytes > bytes.length) {
          throw new Error(`${storePrefix} descriptor is outside the mapped bytes`);
        }
      }

      /** 从小端字节读出一条描述符。偏移相对 `bytes`，不是相对 IOVA。 */
      export function readDescriptor(bytes: Uint8Array, byteOffset: number): Descriptor {
        requireRoom(bytes, byteOffset);
        const view = viewOf(bytes);
        return {
          iovaLo: view.getUint32(byteOffset + DescriptorField.IovaLo, true) >>> 0,
          iovaHi: view.getUint32(byteOffset + DescriptorField.IovaHi, true) >>> 0,
          length: view.getUint32(byteOffset + DescriptorField.Length, true) >>> 0,
          flags: view.getUint16(byteOffset + DescriptorField.Flags, true),
          status: view.getUint16(byteOffset + DescriptorField.Status, true),
          cookie: view.getBigUint64(byteOffset + DescriptorField.Cookie, true),
          reserved: view.getBigUint64(byteOffset + DescriptorField.Reserved, true),
        };
      }

      /**
       * 回写设备有权改的三处：LENGTH、STATUS、COOKIE。
       * FLAGS、IOVA 和 RESERVED 保持驱动写下来的原样。
       */
      export function writeDescriptorResult(
        bytes: Uint8Array,
        byteOffset: number,
        status: number,
        length: number,
        cookie: bigint,
      ): void {
        requireRoom(bytes, byteOffset);
        const view = viewOf(bytes);
        view.setUint32(byteOffset + DescriptorField.Length, length >>> 0, true);
        view.setUint16(byteOffset + DescriptorField.Status, status & StatusWidthMask, true);
        view.setBigUint64(byteOffset + DescriptorField.Cookie, cookie, true);
      }
    }
  }
}
