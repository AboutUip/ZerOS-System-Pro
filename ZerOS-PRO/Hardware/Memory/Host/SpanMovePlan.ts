/**
 * @module ZerOS.Hardware.Memory.SpanMovePlan
 * @description 有界分块、重叠方向安全的 64 位字节地址搬运行计划
 *
 * 源/目标地址是字节 u64 bigint；区间在 bigint 上检查 u64 溢出。
 * 不分配与整段长度等大的临时数组；调用方用固定的最多 1 MiB 暂存区逐块搬。
 */

import { ZerOS as AddressRoot } from "../Structure/ByteAddress";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Memory {
      const checkedByteRange = AddressRoot.Hardware.Memory.checkedByteRange;

      export const SpanMoveChunkBytes = 1024 * 1024;
      export const SpanMoveCeilBytes = 268435456;

      export interface SpanMoveChunk {
        readonly from: bigint;
        readonly to: bigint;
        readonly count: number;
      }

      /** 按重叠方向生成有界块序列；to < from 正序，to > from 逆序，同址为空。 */
      export function planSpanMove(
        from: bigint,
        to: bigint,
        length: number,
        chunkBytes: number = SpanMoveChunkBytes,
      ): readonly SpanMoveChunk[] {
        if (typeof from !== "bigint" || typeof to !== "bigint"
            || !Number.isInteger(length) || length < 1 || length > SpanMoveCeilBytes
            || !Number.isInteger(chunkBytes) || chunkBytes < 1 || chunkBytes > SpanMoveCeilBytes
            || checkedByteRange(from, length) === null
            || checkedByteRange(to, length) === null) {
          throw new Error("[ZerOS.Hardware.Memory] invalid span move plan");
        }
        if (from === to) {
          return [];
        }
        const chunks: SpanMoveChunk[] = [];
        if (to < from) {
          let offset = 0;
          while (offset < length) {
            const count = Math.min(chunkBytes, length - offset);
            chunks.push({
              from: from + BigInt(offset),
              to: to + BigInt(offset),
              count,
            });
            offset += count;
          }
        } else {
          let offset = length;
          while (offset > 0) {
            const count = Math.min(chunkBytes, offset);
            offset -= count;
            chunks.push({
              from: from + BigInt(offset),
              to: to + BigInt(offset),
              count,
            });
          }
        }
        return chunks;
      }
    }
  }
}
