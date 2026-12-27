/**
 * @module ZerOS.Hardware.Memory.Compare
 * @description memory::compare 的纯八位组比较
 *
 * 两段等长输入按无符号八位组字典序比较：相等返回 0，左边小返回 -1，
 * 右边小返回 1。长度不等时先比公共前缀，再按长度决定前缀顺序。
 * 解释器和原生后端共用同一规则，避免两条路径各写一份尾字节处理。
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Memory {
      export const MemoryCompareMaxOctets = 268435456;

      export function compareOctets(left: Uint8Array, right: Uint8Array): number {
        const length = left.length < right.length ? left.length : right.length;
        let start = 0;
        if ((left.byteOffset & 3) === 0 && (right.byteOffset & 3) === 0 && length >= 4) {
          const words = length >>> 2;
          const leftWords = new Uint32Array(left.buffer, left.byteOffset, words);
          const rightWords = new Uint32Array(right.buffer, right.byteOffset, words);
          for (let index = 0; index < words; index += 1) {
            if (leftWords[index] !== rightWords[index]) {
              const at = index * 4;
              for (let octet = at; octet < at + 4; octet += 1) {
                const difference = (left[octet] ?? 0) - (right[octet] ?? 0);
                if (difference !== 0) {
                  return difference < 0 ? -1 : 1;
                }
              }
            }
          }
          start = words * 4;
        }
        for (let index = start; index < length; index += 1) {
          const difference = (left[index] ?? 0) - (right[index] ?? 0);
          if (difference !== 0) {
            return difference < 0 ? -1 : 1;
          }
        }
        if (left.length === right.length) {
          return 0;
        }
        return left.length < right.length ? -1 : 1;
      }
    }
  }
}
