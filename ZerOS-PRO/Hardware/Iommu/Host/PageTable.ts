/**
 * @module ZerOS.Hardware.Iommu.PageTable
 * @description 两级 4 KiB 页表
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只保存一个域的 PGD 和叶表，并按 Sync-Contract / ADR-003 的位做一次行走。
 * 不分配 IOVA，不记故障，也不碰 MMIO。
 * 上一级的 PFN 指向叶表；叶项的 PFN 才是设备最终访问的物理页。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 行走结果
 *   3. createPageTables
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as ConfigRoot } from "../Config/IommuConfig";
import { ZerOS as PteRoot } from "../Enum/PteBit";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Iommu {
      const PageBits = ConfigRoot.Hardware.Iommu.PageBits;
      const PageBytes = ConfigRoot.Hardware.Iommu.PageBytes;
      const TableEntries = ConfigRoot.Hardware.Iommu.TableEntries;
      const PteBit = PteRoot.Hardware.Iommu.PteBit;
      const PteMat = PteRoot.Hardware.Iommu.PteMat;
      const PtePfn = PteRoot.Hardware.Iommu.PtePfn;
      const tablePrefix = "[ZerOS.Hardware.Iommu.PageTable]";

      /* ------------------------------------------------------------------ */
      /* 2. 行走结果                                                         */
      /* ------------------------------------------------------------------ */

      /** 两级都 present，并且没有保留位。`pa` 已加上页内偏移。 */
      export interface WalkHit {
        readonly kind: "hit";
        readonly pte: number;
        readonly pa: number;
        readonly read: boolean;
        readonly write: boolean;
      }

      /** 某一级 P=0。空域和空指针保护区之外的洞都走这里。 */
      export interface WalkMiss {
        readonly kind: "miss";
      }

      /** MAT=3、IOMMU 禁止的 X/U，或上一级带了 G。 */
      export interface WalkReserved {
        readonly kind: "reserved";
      }

      /** 一次行走的三种结局。权限不够不算保留位，由调用方看 `read` / `write`。 */
      export type WalkResult = WalkHit | WalkMiss | WalkReserved;

      /** 一个域持有的页表。释放之后 `readLeaf` 返回 null，表示表已经不在。 */
      export interface PageTables {
        held(): boolean;
        /** 建一张空的 PGD。重复调用不换掉已经存在的表。 */
        hold(): void;
        /** 丢掉 PGD 和全部叶表。调用方必须先确认失效已经完成。 */
        release(): void;
        /** 叶项原字。表已释放时是 null；这一页还没有叶表时是 0。 */
        readLeaf(iova: number): number | null;
        /**
         * 写叶项，并按这一页的方向把 R/W 或进上一级。
         * 上一级已经带上的权限只增不减，这样同一张叶表里可以并存只读页和只写页。
         */
        writeLeaf(iova: number, pte: number, grantRead: boolean, grantWrite: boolean): void;
        /** 往已存在的上一级或进位。没有上一级时不动。 */
        orPgd(iova: number, bits: number): boolean;
        walk(iova: number): WalkResult;
      }

      /* ------------------------------------------------------------------ */
      /* 3. 建表                                                             */
      /* ------------------------------------------------------------------ */

      function u32(value: number): number {
        return value >>> 0;
      }

      function indexBits(): number {
        const bits = Math.log2(TableEntries);
        /* 10+10 才能盖住 32 位 IOVA。不是 2 的幂就无法分成两级索引。 */
        if (!Number.isInteger(bits) || bits <= 0) {
          throw new Error(`${tablePrefix} tableEntries is not a power of two`);
        }
        return bits;
      }

      /**
       * 把物理页编成叶项。
       * 安装时置 A|D，X 和 U 保持 0，MAT 用 WB。这是合同写的安装结果，不是行走时再补的位。
       */
      export function encodeLeaf(pa: number, read: boolean, write: boolean): number {
        const pfn = (pa >>> PtePfn.Shift) & PtePfn.Mask;
        let pte = PteBit.Present | PteBit.Accessed | PteBit.Dirty | u32(pfn << PtePfn.Shift);
        if (read) {
          pte |= PteBit.Read;
        }
        if (write) {
          pte |= PteBit.Write;
        }
        return u32(pte);
      }

      function levelReserved(pte: number, pgd: boolean): boolean {
        /* P=0 时硬件忽略后面的位，不能把软件留下的 PFN 当成保留位故障。 */
        if ((pte & PteBit.Present) === 0) {
          return false;
        }
        const mat = (pte >>> PteMat.Shift) & 0x3;
        if (mat === PteMat.Reserved) {
          return true;
        }
        if ((pte & PteBit.Execute) !== 0 || (pte & PteBit.User) !== 0) {
          return true;
        }
        return pgd && (pte & PteBit.Global) !== 0;
      }

      /**
       * 空表。`hold` 之前行走一定是 miss，这样域的默认就是拒绝。
       */
      export function createPageTables(): PageTables {
        const pgdShift = PageBits + indexBits();
        const indexMask = TableEntries - 1;
        let root: Uint32Array | null = null;
        /* 下标 0 故意空着，避免叶表 PFN 和「没有表」分不清。 */
        let frames: (Uint32Array | null)[] = [null];

        function allocFrame(): number {
          const id = frames.length;
          if (id > PtePfn.Mask) {
            throw new Error(`${tablePrefix} page-table frame space is exhausted`);
          }
          frames.push(new Uint32Array(TableEntries));
          return id;
        }

        function wordAt(table: Uint32Array, index: number): number {
          const word = table[index];
          if (word === undefined) {
            throw new Error(`${tablePrefix} page-table index is outside the table`);
          }
          return word;
        }

        function leafTable(iova: number, create: boolean, grantRead: boolean, grantWrite: boolean): Uint32Array | null {
          const pgdRoot = root;
          if (pgdRoot === null) {
            return null;
          }
          const vpn1 = (iova >>> pgdShift) & indexMask;
          let pgd = wordAt(pgdRoot, vpn1);
          if ((pgd & PteBit.Present) === 0) {
            if (!create) {
              return null;
            }
            const id = allocFrame();
            pgd = u32(PteBit.Present | PteBit.Accessed | PteBit.Dirty | u32(id << PtePfn.Shift));
          } else if (create) {
            /* 再次安装只补 A|D 和这一页需要的方向，不把已经允许的方向清掉。 */
            pgd = u32(pgd | PteBit.Accessed | PteBit.Dirty);
          }
          if (create && grantRead) {
            pgd = u32(pgd | PteBit.Read);
          }
          if (create && grantWrite) {
            pgd = u32(pgd | PteBit.Write);
          }
          if (create) {
            pgdRoot[vpn1] = pgd;
          }
          const frameId = (pgd >>> PtePfn.Shift) & PtePfn.Mask;
          const table = frames[frameId];
          if (table === undefined || table === null) {
            return null;
          }
          return table;
        }

        return {
          held(): boolean {
            return root !== null;
          },
          hold(): void {
            if (root !== null) {
              return;
            }
            root = new Uint32Array(TableEntries);
          },
          release(): void {
            root = null;
            frames = [null];
          },
          readLeaf(iova: number): number | null {
            if (root === null) {
              return null;
            }
            const table = leafTable(iova, false, false, false);
            if (table === null) {
              return 0;
            }
            const vpn0 = (iova >>> PageBits) & indexMask;
            return wordAt(table, vpn0);
          },
          writeLeaf(iova: number, pte: number, grantRead: boolean, grantWrite: boolean): void {
            const table = leafTable(iova, true, grantRead, grantWrite);
            if (table === null) {
              throw new Error(`${tablePrefix} page table is not held`);
            }
            const vpn0 = (iova >>> PageBits) & indexMask;
            table[vpn0] = u32(pte);
          },
          orPgd(iova: number, bits: number): boolean {
            const pgdRoot = root;
            if (pgdRoot === null) {
              return false;
            }
            const vpn1 = (iova >>> pgdShift) & indexMask;
            const pgd = wordAt(pgdRoot, vpn1);
            if ((pgd & PteBit.Present) === 0) {
              return false;
            }
            pgdRoot[vpn1] = u32(pgd | bits);
            return true;
          },
          walk(iova: number): WalkResult {
            const pgdRoot = root;
            if (pgdRoot === null) {
              return { kind: "miss" };
            }
            const table = leafTable(iova, false, false, false);
            const vpn1 = (iova >>> pgdShift) & indexMask;
            const pgd = wordAt(pgdRoot, vpn1);
            if ((pgd & PteBit.Present) === 0) {
              return { kind: "miss" };
            }
            /* 上一级先看保留位。G 只能出现在叶项，出现在这里就是坏表。 */
            if (levelReserved(pgd, true)) {
              return { kind: "reserved" };
            }
            if (table === null) {
              return { kind: "reserved" };
            }
            const vpn0 = (iova >>> PageBits) & indexMask;
            const pte = wordAt(table, vpn0);
            if ((pte & PteBit.Present) === 0) {
              return { kind: "miss" };
            }
            if (levelReserved(pte, false)) {
              return { kind: "reserved" };
            }
            const pfn = (pte >>> PtePfn.Shift) & PtePfn.Mask;
            const pa = u32(u32(pfn << PtePfn.Shift) + (iova & (PageBytes - 1)));
            return {
              kind: "hit",
              pte,
              pa,
              read: (pgd & PteBit.Read) !== 0 && (pte & PteBit.Read) !== 0,
              write: (pgd & PteBit.Write) !== 0 && (pte & PteBit.Write) !== 0,
            };
          },
        };
      }
    }
  }
}
