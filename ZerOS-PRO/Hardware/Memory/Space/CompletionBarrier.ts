/**
 * @module ZerOS.Hardware.Memory.CompletionBarrier
 * @description 租约回收、撤权、退出与热拔共用的完成屏障
 *
 * 把在途访问租约登记到同一张屏障表。封新操作时用当时仍活动的租约集合
 * 建立一个 sealed 屏障；只有最后一个活动租约完成（或对应资源已经没有
 * 活动租约）才触发 onDrain / 解决 wait()。已经释放的租约不能重复完成。
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Memory {
      export type CompletionKind = "reclaim" | "revoke" | "exit" | "hot-unplug";

      export interface CompletionLease {
        readonly id: number;
        readonly owner: string;
        completed: boolean;
      }

      export interface CompletionBarrierHandle {
        readonly id: number;
        readonly kind: CompletionKind;
        /** 屏障是否已排空。 */
        isDrained(): boolean;
        /** 排空时解决；已经排空则立即解决。 */
        wait(): Promise<void>;
      }

      interface BarrierEntry {
        readonly id: number;
        readonly kind: CompletionKind;
        readonly active: Set<number>;
        drained: boolean;
        readonly waiters: (() => void)[];
        readonly onDrain: (() => void) | null;
      }

      export class CompletionBarrier {
        private nextLeaseId = 1;
        private nextBarrierId = 1;
        private readonly leases = new Map<number, CompletionLease>();
        private readonly barriers = new Map<number, BarrierEntry>();

        /** 登记一个活动租约；完成后必须调用 complete。 */
        public registerLease(owner = "access"): CompletionLease {
          const lease: CompletionLease = {
            id: this.nextLeaseId,
            owner,
            completed: false,
          };
          this.nextLeaseId += 1;
          this.leases.set(lease.id, lease);
          return lease;
        }

        /** 标记租约完成；重复完成返回 false。 */
        public complete(lease: CompletionLease): boolean {
          const stored = this.leases.get(lease.id);
          if (stored === undefined || stored.completed) {
            return false;
          }
          stored.completed = true;
          this.leases.delete(lease.id);
          for (const barrier of this.barriers.values()) {
            if (!barrier.active.delete(lease.id)) {
              continue;
            }
            this.drainIfReady(barrier);
          }
          return true;
        }

        /** 用一组租约封一个新屏障；尚未完成的租约才纳入活动集合。 */
        public seal(
          kind: CompletionKind,
          leases: readonly CompletionLease[],
          onDrain: (() => void) | null = null,
        ): CompletionBarrierHandle {
          const active = new Set<number>();
          for (const lease of leases) {
            if (!lease.completed && this.leases.has(lease.id)) {
              active.add(lease.id);
            }
          }
          const entry: BarrierEntry = {
            id: this.nextBarrierId,
            kind,
            active,
            drained: false,
            waiters: [],
            onDrain,
          };
          this.nextBarrierId += 1;
          this.barriers.set(entry.id, entry);
          this.drainIfReady(entry);
          return {
            id: entry.id,
            kind,
            isDrained: (): boolean => entry.drained,
            wait: (): Promise<void> => {
              if (entry.drained) {
                return Promise.resolve();
              }
              return new Promise<void>((resolve): void => {
                entry.waiters.push(resolve);
              });
            },
          };
        }

        /** 当前活动租约数（诊断用）。 */
        public activeLeaseCount(): number {
          return this.leases.size;
        }

        private drainIfReady(entry: BarrierEntry): void {
          if (entry.drained || entry.active.size > 0) {
            return;
          }
          entry.drained = true;
          /* A drained barrier leaves the lookup map; handles still keep entry. */
          this.barriers.delete(entry.id);
          if (entry.onDrain !== null) {
            entry.onDrain();
          }
          const waiters = entry.waiters.splice(0, entry.waiters.length);
          for (const resolve of waiters) {
            resolve();
          }
        }
      }
    }
  }
}
