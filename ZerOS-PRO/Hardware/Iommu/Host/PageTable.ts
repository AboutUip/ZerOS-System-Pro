/**
 * @module ZerOS.Hardware.Iommu.PageTable
 * @description 三级 4 KiB 页表，64 位 PTE
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只保存一个域的根表、中间表和叶表，并按 Sync-Contract / ADR-003 的位做一次行走。
 * 不分配 IOVA，不记故障，也不碰 MMIO。
 * 上一级的 PFN 指向下一级表；叶项的 PFN 才是设备最终访问的物理页。
 * 64 位 PTE 的低 33 位是 21 位 PFN + 12 位标志，高位保留为 0。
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
      const Levels = ConfigRoot.Hardware.Iommu.Levels;
      const TableEntries = ConfigRoot.Hardware.Iommu.TableEntries;
      const PteBit = PteRoot.Hardware.Iommu.PteBit;
      const PteMat = PteRoot.Hardware.Iommu.PteMat;
      const PtePfn = PteRoot.Hardware.Iommu.PtePfn;
      const tablePrefix = "[ZerOS.Hardware.Iommu.PageTable]";

      /* ------------------------------------------------------------------ */
      /* 2. 行走结果                                                         */
      /* ------------------------------------------------------------------ */

      /** 每一级 present，并且没有保留位。`pa` 已加上页内偏移。 */
      export interface WalkHit {
        readonly kind: "hit";
        readonly pte: bigint;
        readonly pa: number;
        readonly read: boolean;
        readonly write: boolean;
      }

      /** 某一级 P=0。空域和空指针保护区之外的洞都走这里。 */
      export interface WalkMiss {
        readonly kind: "miss";
      }

      /** MAT=3、IOMMU 禁止的 X/U，或非叶项带 G。 */
      export interface WalkReserved {
        readonly kind: "reserved";
      }

      /** 一次行走的三种结局。权限不够不算保留位，由调用方看 `read` / `write`。 */
      export type WalkResult = WalkHit | WalkMiss | WalkReserved;

      /** 一个域持有的页表。释放之后 `readLeaf` 返回 null，表示表已经不在了。 */
      export interface PageTables {
        held(): boolean;
        /** 建一张空的根表。重复调用不换掉已经存在的表。 */
        hold(): void;
        /** 丢掉根表和全部下级表。调用方必须先确认失效已经完成。 */
        release(): void;
        /** 叶项原字。表已释放时是 null；这一页还没有叶表时是 0n。 */
        readLeaf(iova: number): bigint | null;
        /**
         * 写叶项，并按这一页的方向把 R/W 或进每一级。
         * 上级已经带上的权限只增不减，这样同一张叶表里可以并存只读页和只写页。
         */
        writeLeaf(iova: number, pte: bigint, grantRead: boolean, grantWrite: boolean): void;
        /** 往已经存在的根表项里或进若干位，不新建表项。 */
        orPgd(iova: number, bits: bigint): boolean;
        walk(iova: number): WalkResult;
      }

      /* ------------------------------------------------------------------ */
      /* 3. 建表                                                             */
      /* ------------------------------------------------------------------ */

      function indexBits(): number {
        const bits = Math.log2(TableEntries);
        if (!Number.isInteger(bits) || bits <= 0) {
          throw new Error(`${tablePrefix} tableEntries is not a power of two`);
        }
        return bits;
      }

      function levelShift(level: number): number {
        return PageBits + indexBits() * (Levels - 1 - level);
      }

      function indexAt(iova: number, level: number): number {
        const unit = 2 ** levelShift(level);
        return Math.floor(iova / unit) % TableEntries;
      }

      /**
       * 把物理页编成叶项。
       * 安装时置 A|D，X 与 U 保持 0，MAT 是 WB。这是合同写的安装结果，不是行走时再补的位。
       */
      export function encodeLeaf(pa: number, read: boolean, write: boolean): bigint {
        const pfn = BigInt(Math.floor(pa / PageBytes));
        if (pfn < 0n || pfn > PtePfn.Mask) {
          throw new Error(`${tablePrefix} physical page number is outside the PTE`);
        }
        let pte = PteBit.Present | PteBit.Accessed | PteBit.Dirty | (pfn << PtePfn.Shift);
        if (read) {
          pte |= PteBit.Read;
        }
        if (write) {
          pte |= PteBit.Write;
        }
        return pte;
      }

      function levelReserved(pte: bigint, nonLeaf: boolean): boolean {
        /* P=0 时硬件忽略后面的位，不能把软件留下的 PFN 当成保留位故障。 */
        if ((pte & PteBit.Present) === 0n) {
          return false;
        }
        const mat = (pte >> PteMat.Shift) & PteMat.Mask;
        if (mat === PteMat.Reserved) {
          return true;
        }
        if ((pte & PteBit.Execute) !== 0n || (pte & PteBit.User) !== 0n) {
          return true;
        }
        return nonLeaf && (pte & PteBit.Global) !== 0n;
      }

      /**
       * 空表。`hold` 之前行走一定是 miss，这样域的默认就是拒绝。
       */
      export function createPageTables(): PageTables {
        let root: BigUint64Array | null = null;
        /* 下标 0 故意空着，避免叶表 PFN 和「没有表」分不清。 */
        let frames: (BigUint64Array | null)[] = [null];

        function allocFrame(): number {
          const id = frames.length;
          if (id > Number(PtePfn.Mask)) {
            throw new Error(`${tablePrefix} page-table frame space is exhausted`);
          }
          frames.push(new BigUint64Array(TableEntries));
          return id;
        }

        function wordAt(table: BigUint64Array, index: number): bigint {
          const word = table[index];
          if (word === undefined) {
            throw new Error(`${tablePrefix} page-table index is outside the table`);
          }
          return word;
        }

        function childTable(
          parent: BigUint64Array,
          index: number,
          create: boolean,
          grantRead: boolean,
          grantWrite: boolean,
        ): BigUint64Array | null {
          let pte = wordAt(parent, index);
          if ((pte & PteBit.Present) === 0n) {
            if (!create) {
              return null;
            }
            const id = allocFrame();
            pte = PteBit.Present | PteBit.Accessed | PteBit.Dirty
              | (BigInt(id) << PtePfn.Shift);
          } else if (create) {
            /* 再次安装只补 A|D 和这一页需要的方向，不把已经允许的方向清掉。 */
            pte |= PteBit.Accessed | PteBit.Dirty;
          }
          if (create && grantRead) {
            pte |= PteBit.Read;
          }
          if (create && grantWrite) {
            pte |= PteBit.Write;
          }
          if (create) {
            parent[index] = pte;
          }
          const frameId = Number((pte >> PtePfn.Shift) & PtePfn.Mask);
          const table = frames[frameId];
          if (table === undefined || table === null) {
            return null;
          }
          return table;
        }

        function leafTable(
          iova: number,
          create: boolean,
          grantRead: boolean,
          grantWrite: boolean,
        ): BigUint64Array | null {
          const rootTable = root;
          if (rootTable === null) {
            return null;
          }
          const mid = childTable(rootTable, indexAt(iova, 0), create, grantRead, grantWrite);
          if (mid === null) {
            return null;
          }
          return childTable(mid, indexAt(iova, 1), create, grantRead, grantWrite);
        }

        return {
          held(): boolean {
            return root !== null;
          },
          hold(): void {
            if (root !== null) {
              return;
            }
            root = new BigUint64Array(TableEntries);
          },
          release(): void {
            root = null;
            frames = [null];
          },
          readLeaf(iova: number): bigint | null {
            if (root === null) {
              return null;
            }
            const table = leafTable(iova, false, false, false);
            if (table === null) {
              return 0n;
            }
            return wordAt(table, indexAt(iova, 2));
          },
          writeLeaf(iova: number, pte: bigint, grantRead: boolean, grantWrite: boolean): void {
            const table = leafTable(iova, true, grantRead, grantWrite);
            if (table === null) {
              throw new Error(`${tablePrefix} page table is not held`);
            }
            table[indexAt(iova, 2)] = pte;
          },
          orPgd(iova: number, bits: bigint): boolean {
            const rootTable = root;
            if (rootTable === null) {
              return false;
            }
            const index = indexAt(iova, 0);
            const pte = wordAt(rootTable, index);
            if ((pte & PteBit.Present) === 0n) {
              return false;
            }
            rootTable[index] = pte | bits;
            return true;
          },
          walk(iova: number): WalkResult {
            const rootTable = root;
            if (rootTable === null) {
              return { kind: "miss" };
            }
            const rootPte = wordAt(rootTable, indexAt(iova, 0));
            if ((rootPte & PteBit.Present) === 0n) {
              return { kind: "miss" };
            }
            if (levelReserved(rootPte, true)) {
              return { kind: "reserved" };
            }
            const midId = Number((rootPte >> PtePfn.Shift) & PtePfn.Mask);
            const mid = frames[midId];
            if (mid === undefined || mid === null) {
              return { kind: "reserved" };
            }
            const midPte = wordAt(mid, indexAt(iova, 1));
            if ((midPte & PteBit.Present) === 0n) {
              return { kind: "miss" };
            }
            if (levelReserved(midPte, true)) {
              return { kind: "reserved" };
            }
            const leafId = Number((midPte >> PtePfn.Shift) & PtePfn.Mask);
            const leaf = frames[leafId];
            if (leaf === undefined || leaf === null) {
              return { kind: "reserved" };
            }
            const pte = wordAt(leaf, indexAt(iova, 2));
            if ((pte & PteBit.Present) === 0n) {
              return { kind: "miss" };
            }
            if (levelReserved(pte, false)) {
              return { kind: "reserved" };
            }
            const pfn = (pte >> PtePfn.Shift) & PtePfn.Mask;
            const pa = Number((pfn << PtePfn.Shift) + BigInt(iova % PageBytes));
            return {
              kind: "hit",
              pte,
              pa,
              read: (rootPte & PteBit.Read) !== 0n
                && (midPte & PteBit.Read) !== 0n
                && (pte & PteBit.Read) !== 0n,
              write: (rootPte & PteBit.Write) !== 0n
                && (midPte & PteBit.Write) !== 0n
                && (pte & PteBit.Write) !== 0n,
            };
          },
        };
      }
    }
  }
}
