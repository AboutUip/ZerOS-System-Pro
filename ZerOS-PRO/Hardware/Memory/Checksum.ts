/**
 * @module ZerOS.Hardware.Memory.Checksum
 * @description memory::sum16 的单补码 16 位校验和累加器
 *
 * 输入按大端 16 位字累加：末尾奇数字节作为高八位、低八位为 0。
 * seed 按无符号 64 位解释，全部 16 位字连同进位回卷折叠，返回 0..65535。
 * 原生后端和解释器共用同一规则，只在最后把折叠值写回结果寄存器。
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Memory {
      export const MemorySum16MaxOctets = 268435456;

      /** 把无符号 64 位值（含全部 16 位字）折叠成 0..65535。 */
      export function fold16(value: bigint): number {
        let sum = value & 0xffffffffffffffffn;
        while (sum > 0xffffn) {
          sum = (sum & 0xffffn) + (sum >> 16n);
        }
        return Number(sum);
      }

      /**
       * 从 seed 起累加 bytes 的单补码 16 位和。
       * 分块调用时，除最后一块外每块长度必须是偶数，避免相邻 16 位字跨块错位。
       */
      export function sum16Octets(bytes: Uint8Array, seed: bigint): number {
        let sum = fold16(seed);
        const length = bytes.length;
        let index = 0;
        for (; index + 1 < length; index += 2) {
          sum += ((bytes[index] ?? 0) << 8) | (bytes[index + 1] ?? 0);
          sum = (sum & 0xffff) + (sum >>> 16);
        }
        if (index < length) {
          sum += (bytes[index] ?? 0) << 8;
          sum = (sum & 0xffff) + (sum >>> 16);
        }
        return sum;
      }
    }
  }
}
