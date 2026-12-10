/**
 * @module ZerOS.Hardware.Entropy.HostEntropy
 * @description 宿主原始熵
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只从 `crypto.getRandomValues` 取原始 32 位字。
 * 不混 ChaCha20，不维护 256 位池，不用 `Math.random` 充数。
 * CPU 查询字段 20 仍是驱动现在用的快捷方式，这一份不替换它。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. HostEntropy
 */

import type { ZerOS as SourceRoot } from "../Structure/RawEntropy";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Entropy {
      const sourcePrefix = "[ZerOS.Hardware.Entropy.HostEntropy]";

      /**
       * 默认原始源。
       * 环境没有 `crypto.getRandomValues` 时直接失败，不退回弱随机。
       */
      export const HostEntropy: SourceRoot.Hardware.Entropy.RawEntropy = {
        pull(words: Uint32Array): number {
          /* 要 0 个字就不要碰宿主。调用方用这个表示“这一拍没有额度”。 */
          if (words.length === 0) {
            return 0;
          }
          const cryptoApi = globalThis.crypto;
          if (typeof cryptoApi.getRandomValues !== "function") {
            throw new Error(`${sourcePrefix} crypto.getRandomValues is unavailable`);
          }
          /*
           * 填进一块新的 ArrayBuffer，再抄回调用方。
           * 调用方的视图可能挂在 SharedArrayBuffer 上，当前 lib 的 getRandomValues 不收那种缓冲区。
           */
          const local = new Uint32Array(words.length);
          cryptoApi.getRandomValues(local);
          words.set(local);
          return words.length;
        },
      };
    }
  }
}
