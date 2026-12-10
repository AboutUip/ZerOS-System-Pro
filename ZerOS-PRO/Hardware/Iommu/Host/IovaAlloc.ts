/**
 * @module ZerOS.Hardware.Iommu.IovaAlloc
 * @description 一个域里的 IOVA 首适配
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 从 64 KiB 以上按 4 KiB 分配，每次都在后面留一页未映射的保护页。
 * 不建页表。保护页留在空洞里，调用方再去装映射时会被拒绝。
 * 整张表释放之前不把已经分出去的区间还回来，避免失效完成前复用 IOVA。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. createIovaAlloc
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as ConfigRoot } from "../Config/IommuConfig";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Iommu {
      const PageBytes = ConfigRoot.Hardware.Iommu.PageBytes;
      const GuardBytes = ConfigRoot.Hardware.Iommu.GuardBytes;
      const IovaLimit = ConfigRoot.Hardware.Iommu.IovaLimit;

      /** 半开区间。`end` 本身不属于这一段。 */
      interface Span {
        readonly start: number;
        readonly end: number;
      }

      /** `reservePage` 的结果。 */
      export const ReservePage = {
        /** 这一页可以装映射。已经占过的页也返回这个，由页表的存在位再挡一次。 */
        Ok: "ok",
        /** 这一页是保护页，必须保持没有映射。 */
        Guard: "guard",
        /** 后面已经没有一整页可以当保护页，或者地址不在可分配区间。 */
        Range: "range",
        /** 这一页或它后面的保护页已经被占掉。 */
        Busy: "busy",
      } as const;

      /** `ReservePage` 的取值。 */
      export type ReservePageCode = (typeof ReservePage)[keyof typeof ReservePage];

      /** 一个域的 IOVA 空洞。 */
      export interface IovaAlloc {
        /** 分出 `bytes` 再加一页保护页。放不下时返回 null。 */
        alloc(bytes: number): number | null;
        reservePage(iova: number): ReservePageCode;
        /** 整域释放时把区间收回。不在失效完成前单独调用。 */
        releaseAll(): void;
      }

      function contains(spans: readonly Span[], point: number): boolean {
        for (const span of spans) {
          if (point >= span.start && point < span.end) {
            return true;
          }
        }
        return false;
      }

      /* ------------------------------------------------------------------ */
      /* 2. 分配器                                                           */
      /* ------------------------------------------------------------------ */

      /**
       * 初始空洞是 `[64 KiB, 2^32)`。
       * 低 64 KiB 不进空洞，所以首适配也不会把空指针保护区交出去。
       */
      export function createIovaAlloc(): IovaAlloc {
        let free: Span[] = [{ start: GuardBytes, end: IovaLimit }];
        let mapped: Span[] = [];
        let guards: Span[] = [];

        function take(start: number, end: number): boolean {
          const next: Span[] = [];
          let found = false;
          for (const span of free) {
            if (!found && start >= span.start && end <= span.end) {
              found = true;
              if (span.start < start) {
                next.push({ start: span.start, end: start });
              }
              if (end < span.end) {
                next.push({ start: end, end: span.end });
              }
            } else {
              next.push(span);
            }
          }
          if (!found) {
            return false;
          }
          free = next;
          return true;
        }

        return {
          alloc(bytes: number): number | null {
            const need = bytes + PageBytes;
            for (const span of free) {
              if (span.end - span.start < need) {
                continue;
              }
              const start = span.start;
              if (!take(start, start + need)) {
                return null;
              }
              /* 数据页和保护页一起从空洞里抠走，保护页不再参与下一次首适配。 */
              mapped.push({ start, end: start + bytes });
              guards.push({ start: start + bytes, end: start + need });
              return start;
            }
            return null;
          },
          reservePage(iova: number): ReservePageCode {
            if (!Number.isInteger(iova) || iova < GuardBytes || (iova % PageBytes) !== 0) {
              return ReservePage.Range;
            }
            if (contains(guards, iova)) {
              return ReservePage.Guard;
            }
            if (contains(mapped, iova)) {
              return ReservePage.Ok;
            }
            const guard = iova + PageBytes;
            /* 每一页映射都要跟一页保护页，最后一页 32 位 IOVA 因此不能用。 */
            if (guard + PageBytes > IovaLimit) {
              return ReservePage.Range;
            }
            if (contains(guards, guard) || contains(mapped, guard) || !take(iova, guard + PageBytes)) {
              return ReservePage.Busy;
            }
            mapped.push({ start: iova, end: guard });
            guards.push({ start: guard, end: guard + PageBytes });
            return ReservePage.Ok;
          },
          releaseAll(): void {
            free = [{ start: GuardBytes, end: IovaLimit }];
            mapped = [];
            guards = [];
          },
        };
      }
    }
  }
}
