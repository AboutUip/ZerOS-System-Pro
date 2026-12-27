/**
 * @module ZerOS.Hardware.Cpu.Scanv
 * @description ZCP3 `scanv` 的纯字节扫描器。
 *
 * 12 字：lines、words、longest、scalars、other、hits、inWord、column、
 * need、partial、minCode、needle；只在成功时发布新状态；非法 UTF-8 或
 * 计数/状态越界时保持原状态，返回受控错误码。
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      export const ScanvWords = 12;
      export const ScanvStatusOk = 0;
      export const ScanvStatusInvalid = -22;
      export const ScanvStatusOverflow = -75;

      export interface ScanvOutcome {
        readonly ok: boolean;
        readonly status: number;
        readonly state: readonly bigint[];
      }

      const MaxSafe = Number.MAX_SAFE_INTEGER;

      /* ASCII 分类位：1 空白（9,10,11,12,13,32），2 其他不可打印（<32 或 >126）。 */
      const AsciiSpace = 1;
      const AsciiOther = 2;
      const AsciiClass = new Uint8Array(128);
      for (let octet = 0; octet < 128; octet += 1) {
        let bits = 0;
        if (octet === 9 || octet === 10 || octet === 11 || octet === 12 || octet === 13 || octet === 32) {
          bits |= AsciiSpace;
        }
        if (octet < 32 || octet > 126) {
          bits |= AsciiOther;
        }
        AsciiClass[octet] = bits;
      }

      /*
       * 双字节 ASCII 快查表。位布局：
       *   0 高位置位（不是纯 ASCII）
       *   1 含换行 10
       *   2..3 其他不可打印个数 0..2
       *   4 第二字节是空白
       *   5 含 NUL
       *   6 初态 inWord=0 时本对产生一个词首
       *   7 初态 inWord=1 时本对产生一个词首
       */
      const PairHigh = 1;
      const PairNewline = 2;
      const PairNul = 32;
      const PairSecondSpace = 16;
      const PairWord0 = 64;
      const PairWord1 = 128;
      let pairFlagsTable: Uint8Array | null = null;
      let pairLinesTable: Uint8Array | null = null;
      let pairNonPrintTable: Uint8Array | null = null;
      let pairInfoTable: Uint16Array | null = null;
      function ensurePairTables(): void {
        if (pairFlagsTable !== null && pairLinesTable !== null && pairNonPrintTable !== null) return;
        const flagsTable = new Uint8Array(65536);
        const linesTable = new Uint8Array(65536);
        const nonPrintTable = new Uint8Array(65536);
        const otherTable = new Uint8Array(65536);
        const nulTable = new Uint8Array(65536);
        const wordTable = new Uint8Array(131072);
        const infoTable = new Uint16Array(65536);
        for (let key = 0; key < 65536; key += 1) {
          const b0 = key & 0xff;
          const b1 = (key >>> 8) & 0xff;
          let flags = 0;
          if (b0 >= 128 || b1 >= 128) flags |= PairHigh;
          if (b0 === 10 || b1 === 10) flags |= PairNewline;
          linesTable[key] = (b0 === 10 ? 1 : 0) + (b1 === 10 ? 1 : 0);
          const otherB0 = b0 < 32 || b0 > 126;
          const otherB1 = b1 < 32 || b1 > 126;
          const otherCount = (otherB0 ? 1 : 0) + (otherB1 ? 1 : 0);
          flags |= otherCount << 2;
          otherTable[key] = otherCount;
          const printableB0 = b0 === 9 || b0 === 10 || b0 === 13 || (b0 >= 32 && b0 <= 126);
          const printableB1 = b1 === 9 || b1 === 10 || b1 === 13 || (b1 >= 32 && b1 <= 126);
          nonPrintTable[key] = (printableB0 ? 0 : 1) + (printableB1 ? 0 : 1);
          const nulCount = (b0 === 0 ? 1 : 0) + (b1 === 0 ? 1 : 0);
          nulTable[key] = nulCount;
          if (nulCount > 0) flags |= PairNul;
          const ws0 = b0 === 9 || b0 === 10 || b0 === 11 || b0 === 12 || b0 === 13 || b0 === 32;
          const ws1 = b1 === 9 || b1 === 10 || b1 === 11 || b1 === 12 || b1 === 13 || b1 === 32;
          if (ws1) flags |= PairSecondSpace;
          for (let inWord = 0; inWord < 2; inWord += 1) {
            let state = inWord;
            let starts = 0;
            if (!ws0) {
              if (state === 0) starts += 1;
              state = 1;
            } else {
              state = 0;
            }
            if (!ws1) {
              if (state === 0) starts += 1;
              state = 1;
            } else {
              state = 0;
            }
            wordTable[(key << 1) | inWord] = (starts << 1) | state;
          }
          if (((wordTable[key << 1] ?? 0) & 2) !== 0) flags |= PairWord0;
          if (((wordTable[(key << 1) | 1] ?? 0) & 2) !== 0) flags |= PairWord1;
          flagsTable[key] = flags;
          infoTable[key] = (linesTable[key] ?? 0)
            | ((otherTable[key] ?? 0) << 2)
            | ((nulTable[key] ?? 0) << 4)
            | (((wordTable[key << 1] ?? 0) & 3) << 6)
            | (((wordTable[(key << 1) | 1] ?? 0) & 3) << 8);
        }
        pairFlagsTable = flagsTable;
        pairLinesTable = linesTable;
        pairNonPrintTable = nonPrintTable;
        pairInfoTable = infoTable;
      }
      function pairFlags(): Uint8Array {
        ensurePairTables();
        return pairFlagsTable ?? new Uint8Array(0);
      }

      function readWord(state: readonly bigint[], index: number): number | null {
        const word = state[index];
        if (word === undefined || word < 0n || word > BigInt(MaxSafe)) {
          return null;
        }
        return Number(word);
      }

      function overflow(value: number): boolean {
        return !Number.isSafeInteger(value) || value > MaxSafe;
      }

      /**
       * 扫一页八位组并更新 12 字状态；needle 计数只在这里，不改状态字。
       * 非法输入不写回任何字。
       */
      interface ScanvAsciiResult {
        readonly index: number;
        readonly lines: number;
        readonly words: number;
        readonly longest: number;
        readonly scalars: number;
        readonly other: number;
        readonly hits: number;
        readonly inWord: number;
        readonly column: number;
      }

      /** Aligned ASCII word path for scanv; keeps the hot loop small for JIT. */
      function scanvAsciiWords(
        bytes: Uint8Array,
        start: number,
        length: number,
        lines: number,
        words: number,
        longest: number,
        scalars: number,
        other: number,
        hits: number,
        inWord: number,
        column: number,
        needle: number,
      ): ScanvAsciiResult {
        const infoTable = pairInfoTable ?? new Uint16Array(0);
        const wordCount = length >>> 2;
        const wordView = new Uint32Array(bytes.buffer, bytes.byteOffset, wordCount);
        let index = start;
        let linesC = lines;
        let wordsC = words;
        let longestC = longest;
        let scalarsC = scalars;
        let otherC = other;
        let hitsC = hits;
        let inWordC = inWord;
        let columnC = column;
        while (index + 7 < length && ((index & 3) === 0)) {
          const wi = index >>> 2;
          const raw0 = wordView[wi] ?? 0;
          const raw1 = wordView[wi + 1] ?? 0;
          if (((raw0 | raw1) & 0x80808080) !== 0) {
            break;
          }
          const k0 = raw0 & 0xffff;
          const k1 = raw0 >>> 16;
          const k2 = raw1 & 0xffff;
          const k3 = raw1 >>> 16;
          const i0 = infoTable[k0] ?? 0;
          const i1 = infoTable[k1] ?? 0;
          const i2 = infoTable[k2] ?? 0;
          const i3 = infoTable[k3] ?? 0;
          if (((i0 | i1 | i2 | i3) & 3) === 0) {
            otherC += ((i0 >>> 2) & 3) + ((i1 >>> 2) & 3) + ((i2 >>> 2) & 3) + ((i3 >>> 2) & 3);
            let transition = (i0 >>> (6 + (inWordC << 1))) & 3;
            wordsC += transition >>> 1;
            inWordC = transition & 1;
            transition = (i1 >>> (6 + (inWordC << 1))) & 3;
            wordsC += transition >>> 1;
            inWordC = transition & 1;
            transition = (i2 >>> (6 + (inWordC << 1))) & 3;
            wordsC += transition >>> 1;
            inWordC = transition & 1;
            transition = (i3 >>> (6 + (inWordC << 1))) & 3;
            wordsC += transition >>> 1;
            inWordC = transition & 1;
            scalarsC += 8;
            columnC += 8;
            if (columnC > longestC) longestC = columnC;
            if (needle === 0) {
              hitsC += ((i0 >>> 4) & 3) + ((i1 >>> 4) & 3) + ((i2 >>> 4) & 3) + ((i3 >>> 4) & 3);
            } else {
              const b0 = raw0 & 0xff;
              const b1 = (raw0 >>> 8) & 0xff;
              const b2 = (raw0 >>> 16) & 0xff;
              const b3 = raw0 >>> 24;
              const b4 = raw1 & 0xff;
              const b5 = (raw1 >>> 8) & 0xff;
              const b6 = (raw1 >>> 16) & 0xff;
              const b7 = raw1 >>> 24;
              if (b0 === needle) hitsC += 1;
              if (b1 === needle) hitsC += 1;
              if (b2 === needle) hitsC += 1;
              if (b3 === needle) hitsC += 1;
              if (b4 === needle) hitsC += 1;
              if (b5 === needle) hitsC += 1;
              if (b6 === needle) hitsC += 1;
              if (b7 === needle) hitsC += 1;
            }
            index += 8;
            continue;
          }
          otherC += ((i0 >>> 2) & 3) + ((i1 >>> 2) & 3) + ((i2 >>> 2) & 3) + ((i3 >>> 2) & 3);
          const keys = [k0, k1, k2, k3];
          const infos = [i0, i1, i2, i3];
          for (let step = 0; step < 4; step += 1) {
            const key = keys[step] ?? 0;
            const info = infos[step] ?? 0;
            const transition = (info >>> (6 + (inWordC << 1))) & 3;
            wordsC += transition >>> 1;
            inWordC = transition & 1;
            const lineCount = info & 3;
            if (lineCount === 0) {
              columnC += 2;
              if (columnC > longestC) longestC = columnC;
            } else {
              linesC += lineCount;
              if ((key & 0xff) === 10) {
                if ((key >>> 8) === 10) {
                  columnC = 0;
                } else {
                  columnC = 1;
                  if (columnC > longestC) longestC = columnC;
                }
              } else {
                const candidate = columnC + 1;
                if (candidate > longestC) longestC = candidate;
                columnC = 0;
              }
            }
          }
          scalarsC += 8;
          if (needle === 0) {
            hitsC += ((i0 >>> 4) & 3) + ((i1 >>> 4) & 3) + ((i2 >>> 4) & 3) + ((i3 >>> 4) & 3);
          } else {
            const b0 = raw0 & 0xff;
            const b1 = (raw0 >>> 8) & 0xff;
            const b2 = (raw0 >>> 16) & 0xff;
            const b3 = raw0 >>> 24;
            const b4 = raw1 & 0xff;
            const b5 = (raw1 >>> 8) & 0xff;
            const b6 = (raw1 >>> 16) & 0xff;
            const b7 = raw1 >>> 24;
            if (b0 === needle) hitsC += 1;
            if (b1 === needle) hitsC += 1;
            if (b2 === needle) hitsC += 1;
            if (b3 === needle) hitsC += 1;
            if (b4 === needle) hitsC += 1;
            if (b5 === needle) hitsC += 1;
            if (b6 === needle) hitsC += 1;
            if (b7 === needle) hitsC += 1;
          }
          index += 8;
        }
        while (index + 3 < length && ((index & 3) === 0)) {
          const raw = wordView[index >>> 2] ?? 0;
          if ((raw & 0x80808080) !== 0) {
            break;
          }
          const k0 = raw & 0xffff;
          const k1 = raw >>> 16;
          const i0 = infoTable[k0] ?? 0;
          const i1 = infoTable[k1] ?? 0;
          if (((i0 | i1) & 3) === 0) {
            otherC += ((i0 >>> 2) & 3) + ((i1 >>> 2) & 3);
            let transition = (i0 >>> (6 + (inWordC << 1))) & 3;
            wordsC += transition >>> 1;
            inWordC = transition & 1;
            transition = (i1 >>> (6 + (inWordC << 1))) & 3;
            wordsC += transition >>> 1;
            inWordC = transition & 1;
            scalarsC += 4;
            columnC += 4;
            if (columnC > longestC) longestC = columnC;
            if (needle === 0) {
              hitsC += ((i0 >>> 4) & 3) + ((i1 >>> 4) & 3);
            } else {
              const b0 = raw & 0xff;
              const b1 = (raw >>> 8) & 0xff;
              const b2 = (raw >>> 16) & 0xff;
              const b3 = raw >>> 24;
              if (b0 === needle) hitsC += 1;
              if (b1 === needle) hitsC += 1;
              if (b2 === needle) hitsC += 1;
              if (b3 === needle) hitsC += 1;
            }
          } else {
            for (let step = 0; step < 2; step += 1) {
              const key = step === 0 ? k0 : k1;
              const info = step === 0 ? i0 : i1;
              otherC += (info >>> 2) & 3;
              const transition = (info >>> (6 + (inWordC << 1))) & 3;
              wordsC += transition >>> 1;
              inWordC = transition & 1;
              const lineCount = info & 3;
              if (lineCount === 0) {
                columnC += 2;
                if (columnC > longestC) longestC = columnC;
              } else {
                linesC += lineCount;
                if ((key & 0xff) === 10) {
                  if ((key >>> 8) === 10) {
                    columnC = 0;
                  } else {
                    columnC = 1;
                    if (columnC > longestC) longestC = columnC;
                  }
                } else {
                  const candidate = columnC + 1;
                  if (candidate > longestC) longestC = candidate;
                  columnC = 0;
                }
              }
            }
            scalarsC += 4;
            if (needle === 0) {
              hitsC += ((i0 >>> 4) & 3) + ((i1 >>> 4) & 3);
            } else {
              const b0 = raw & 0xff;
              const b1 = (raw >>> 8) & 0xff;
              const b2 = (raw >>> 16) & 0xff;
              const b3 = raw >>> 24;
              if (b0 === needle) hitsC += 1;
              if (b1 === needle) hitsC += 1;
              if (b2 === needle) hitsC += 1;
              if (b3 === needle) hitsC += 1;
            }
          }
          index += 4;
        }
        return {
          index,
          lines: linesC,
          words: wordsC,
          longest: longestC,
          scalars: scalarsC,
          other: otherC,
          hits: hitsC,
          inWord: inWordC,
          column: columnC,
        };
      }

      export function scanvBytes(bytes: Uint8Array, state: readonly bigint[]): ScanvOutcome {
        const original = state.slice();
        if (state.length !== ScanvWords) {
          return { ok: false, status: ScanvStatusInvalid, state: original };
        }
        const lines = readWord(state, 0);
        const words = readWord(state, 1);
        const longest = readWord(state, 2);
        const scalars = readWord(state, 3);
        const other = readWord(state, 4);
        const hits = readWord(state, 5);
        const inWord = readWord(state, 6);
        const column = readWord(state, 7);
        const need = readWord(state, 8);
        const partial = readWord(state, 9);
        const minCode = readWord(state, 10);
        const needle = readWord(state, 11);
        if (
          lines === null || words === null || longest === null || scalars === null
          || other === null || hits === null || inWord === null || column === null
          || need === null || partial === null || minCode === null || needle === null
          || (inWord !== 0 && inWord !== 1) || need < 0 || need > 3
          || partial < 0 || partial > 0x10ffff || minCode < 0 || minCode > 0xff
          || needle < 0 || needle > 255
        ) {
          return { ok: false, status: ScanvStatusInvalid, state: original };
        }

        let nextLines = lines;
        let nextWords = words;
        let nextLongest = longest;
        let nextScalars = scalars;
        let nextOther = other;
        let nextHits = hits;
        let nextInWord = inWord;
        let nextColumn = column;
        let nextNeed = need;
        let nextPartial = partial;
        let nextMinCode = minCode;

        const table = AsciiClass;
        const pairs = pairFlags();
        const infoTable = pairInfoTable ?? new Uint16Array(0);
        const length = bytes.length;
        let index = 0;
        if (nextNeed === 0 && length >= 4 && (bytes.byteOffset & 3) === 0) {
          const fast = scanvAsciiWords(
            bytes,
            0,
            length,
            nextLines,
            nextWords,
            nextLongest,
            nextScalars,
            nextOther,
            nextHits,
            nextInWord,
            nextColumn,
            needle,
          );
          index = fast.index;
          nextLines = fast.lines;
          nextWords = fast.words;
          nextLongest = fast.longest;
          nextScalars = fast.scalars;
          nextOther = fast.other;
          nextHits = fast.hits;
          nextInWord = fast.inWord;
          nextColumn = fast.column;
        }
        while (index < length) {
          /* 8-byte ASCII fast path without high bytes or line breaks. */
          if (nextNeed === 0 && index + 7 < length) {
            const b0 = bytes[index] ?? 0;
            const b1 = bytes[index + 1] ?? 0;
            const b2 = bytes[index + 2] ?? 0;
            const b3 = bytes[index + 3] ?? 0;
            const b4 = bytes[index + 4] ?? 0;
            const b5 = bytes[index + 5] ?? 0;
            const b6 = bytes[index + 6] ?? 0;
            const b7 = bytes[index + 7] ?? 0;
            const key0 = b0 | (b1 << 8);
            const key1 = b2 | (b3 << 8);
            const key2 = b4 | (b5 << 8);
            const key3 = b6 | (b7 << 8);
            if (((key0 | key1 | key2 | key3) & 0x8080) === 0) {
              const i0 = infoTable[key0] ?? 0;
              const i1 = infoTable[key1] ?? 0;
              const i2 = infoTable[key2] ?? 0;
              const i3 = infoTable[key3] ?? 0;
              if (((i0 | i1 | i2 | i3) & 3) === 0) {
                nextOther += ((i0 >>> 2) & 3) + ((i1 >>> 2) & 3) + ((i2 >>> 2) & 3) + ((i3 >>> 2) & 3);
                let transition = (i0 >>> (6 + (nextInWord << 1))) & 3;
                nextWords += transition >>> 1;
                nextInWord = transition & 1;
                transition = (i1 >>> (6 + (nextInWord << 1))) & 3;
                nextWords += transition >>> 1;
                nextInWord = transition & 1;
                transition = (i2 >>> (6 + (nextInWord << 1))) & 3;
                nextWords += transition >>> 1;
                nextInWord = transition & 1;
                transition = (i3 >>> (6 + (nextInWord << 1))) & 3;
                nextWords += transition >>> 1;
                nextInWord = transition & 1;
                nextScalars += 8;
                nextColumn += 8;
                if (nextColumn > nextLongest) nextLongest = nextColumn;
                if (needle === 0) {
                  nextHits += ((i0 >>> 4) & 3) + ((i1 >>> 4) & 3) + ((i2 >>> 4) & 3) + ((i3 >>> 4) & 3);
                } else {
                  if (b0 === needle) nextHits += 1;
                  if (b1 === needle) nextHits += 1;
                  if (b2 === needle) nextHits += 1;
                  if (b3 === needle) nextHits += 1;
                  if (b4 === needle) nextHits += 1;
                  if (b5 === needle) nextHits += 1;
                  if (b6 === needle) nextHits += 1;
                  if (b7 === needle) nextHits += 1;
                }
                index += 8;
                continue;
              }
            }
          }
          /* 4-byte ASCII path; handles line breaks per pair without leaving
             the fast table path. */
          if (nextNeed === 0 && index + 3 < length) {
            const b0 = bytes[index] ?? 0;
            const b1 = bytes[index + 1] ?? 0;
            const b2 = bytes[index + 2] ?? 0;
            const b3 = bytes[index + 3] ?? 0;
            const key0 = b0 | (b1 << 8);
            const key1 = b2 | (b3 << 8);
            if (((key0 | key1) & 0x8080) === 0) {
              const i0 = infoTable[key0] ?? 0;
              const i1 = infoTable[key1] ?? 0;
              if (((i0 | i1) & 3) === 0) {
                nextOther += ((i0 >>> 2) & 3) + ((i1 >>> 2) & 3);
                let transition = (i0 >>> (6 + (nextInWord << 1))) & 3;
                nextWords += transition >>> 1;
                nextInWord = transition & 1;
                transition = (i1 >>> (6 + (nextInWord << 1))) & 3;
                nextWords += transition >>> 1;
                nextInWord = transition & 1;
                nextScalars += 4;
                nextColumn += 4;
                if (nextColumn > nextLongest) nextLongest = nextColumn;
                if (needle === 0) {
                  nextHits += ((i0 >>> 4) & 3) + ((i1 >>> 4) & 3);
                } else {
                  if (b0 === needle) nextHits += 1;
                  if (b1 === needle) nextHits += 1;
                  if (b2 === needle) nextHits += 1;
                  if (b3 === needle) nextHits += 1;
                }
              } else {
                for (let step = 0; step < 2; step += 1) {
                  const key = step === 0 ? key0 : key1;
                  const info = step === 0 ? i0 : i1;
                  nextOther += (info >>> 2) & 3;
                  const transition = (info >>> (6 + (nextInWord << 1))) & 3;
                  nextWords += transition >>> 1;
                  nextInWord = transition & 1;
                  const lineCount = info & 3;
                  if (lineCount === 0) {
                    nextColumn += 2;
                    if (nextColumn > nextLongest) nextLongest = nextColumn;
                  } else {
                    nextLines += lineCount;
                    if ((key & 0xff) === 10) {
                      if ((key >>> 8) === 10) {
                        nextColumn = 0;
                      } else {
                        nextColumn = 1;
                        if (nextColumn > nextLongest) nextLongest = nextColumn;
                      }
                    } else {
                      const candidate = nextColumn + 1;
                      if (candidate > nextLongest) nextLongest = candidate;
                      nextColumn = 0;
                    }
                  }
                }
                nextScalars += 4;
                if (needle === 0) {
                  nextHits += ((i0 >>> 4) & 3) + ((i1 >>> 4) & 3);
                } else {
                  if (b0 === needle) nextHits += 1;
                  if (b1 === needle) nextHits += 1;
                  if (b2 === needle) nextHits += 1;
                  if (b3 === needle) nextHits += 1;
                }
              }
              index += 4;
              continue;
            }
          }
          /* Two-byte ASCII fast path; a line break in the pair is consumed
             here instead of falling back to the generic UTF-8 byte loop. */
          if (nextNeed === 0 && index + 1 < length) {
            const b0 = bytes[index] ?? 0;
            const b1 = bytes[index + 1] ?? 0;
            const key = b0 | (b1 << 8);
            const flags = pairs[key] ?? 0;
            if ((flags & PairHigh) === 0) {
              if ((flags & PairNewline) === 0) {
                if (nextInWord === 0) {
                  if ((flags & PairWord0) !== 0) nextWords += 1;
                } else if ((flags & PairWord1) !== 0) {
                  nextWords += 1;
                }
                nextInWord = (flags & PairSecondSpace) === 0 ? 1 : 0;
                nextOther += (flags >>> 2) & 3;
                nextColumn += 2;
                if (nextColumn > nextLongest) nextLongest = nextColumn;
                nextScalars += 2;
                if (needle === 0) {
                  if ((flags & PairNul) !== 0) {
                    if (b0 === 0) nextHits += 1;
                    if (b1 === 0) nextHits += 1;
                  }
                } else {
                  if (b0 === needle) nextHits += 1;
                  if (b1 === needle) nextHits += 1;
                }
              } else {
                let k = 0;
                while (k < 2) {
                  const b = k === 0 ? b0 : b1;
                  if (b === 10) {
                    nextLines += 1;
                    nextColumn = 0;
                    nextInWord = 0;
                    nextOther += 1;
                  } else {
                    nextColumn += 1;
                    if (nextColumn > nextLongest) nextLongest = nextColumn;
                    if (b === 32 || b === 9 || b === 11 || b === 12 || b === 13) {
                      nextInWord = 0;
                    } else if (nextInWord === 0) {
                      nextWords += 1;
                      nextInWord = 1;
                    }
                    if (b < 32 || b > 126) nextOther += 1;
                  }
                  nextScalars += 1;
                  if (b === needle) nextHits += 1;
                  k += 1;
                }
              }
              index += 2;
              continue;
            }
          }
          const octet = bytes[index] ?? 0;
          if (nextNeed > 0) {
            let low = 0x80;
            let high = 0xbf;
            if (nextNeed === 2 && nextPartial === 0x0d) {
              high = 0x9f;
            } else if (nextNeed === 3 && nextPartial === 0x00) {
              low = 0x90;
            } else if (nextNeed === 3 && nextPartial === 0x04) {
              high = 0x8f;
            } else if (nextNeed === 2 && nextPartial === 0x00) {
              low = 0xa0;
            }
            if (octet < low || octet > high) {
              return { ok: false, status: ScanvStatusInvalid, state: original };
            }
            nextColumn += 1;
            if (nextColumn > nextLongest) {
              nextLongest = nextColumn;
            }
            if (nextInWord === 0) {
              nextWords += 1;
              nextInWord = 1;
            }
            if (octet > 126) {
              nextOther += 1;
            }
            if (octet === needle) {
              nextHits += 1;
            }
            nextPartial = (nextPartial << 6) | (octet & 0x3f);
            nextNeed -= 1;
            if (nextNeed === 0) {
              nextScalars += 1;
              nextPartial = 0;
              nextMinCode = 0x80;
            }
            index += 1;
            continue;
          }
          if (octet >= 0x80) {
            nextColumn += 1;
            if (nextColumn > nextLongest) {
              nextLongest = nextColumn;
            }
            if (nextInWord === 0) {
              nextWords += 1;
              nextInWord = 1;
            }
            nextOther += 1;
            if (octet === needle) {
              nextHits += 1;
            }
            if (octet >= 0xc2 && octet <= 0xdf) {
              nextNeed = 1;
              nextPartial = octet & 0x1f;
              nextMinCode = 0x80;
            } else if (octet === 0xe0) {
              nextNeed = 2;
              nextPartial = 0;
              nextMinCode = 0xa0;
            } else if ((octet >= 0xe1 && octet <= 0xec) || (octet >= 0xee && octet <= 0xef)) {
              nextNeed = 2;
              nextPartial = octet & 0x0f;
              nextMinCode = 0x80;
            } else if (octet === 0xed) {
              nextNeed = 2;
              nextPartial = 0x0d;
              nextMinCode = 0x80;
            } else if (octet === 0xf0) {
              nextNeed = 3;
              nextPartial = 0;
              nextMinCode = 0x90;
            } else if (octet >= 0xf1 && octet <= 0xf3) {
              nextNeed = 3;
              nextPartial = octet & 0x07;
              nextMinCode = 0x80;
            } else if (octet === 0xf4) {
              nextNeed = 3;
              nextPartial = 0x04;
              nextMinCode = 0x80;
            } else {
              return { ok: false, status: ScanvStatusInvalid, state: original };
            }
            index += 1;
            continue;
          }
          /* 单字节 ASCII：处理换行、高位/换行对或尾部。 */
          const kind = table[octet] ?? (AsciiSpace | AsciiOther);
          if (octet === 10) {
            nextLines += 1;
            nextColumn = 0;
            nextInWord = 0;
            nextOther += 1;
          } else {
            nextColumn += 1;
            if (nextColumn > nextLongest) nextLongest = nextColumn;
            if ((kind & AsciiSpace) !== 0) {
              nextInWord = 0;
            } else if (nextInWord === 0) {
              nextWords += 1;
              nextInWord = 1;
            }
            if ((kind & AsciiOther) !== 0) nextOther += 1;
          }
          if (octet === needle) nextHits += 1;
          nextScalars += 1;
          index += 1;
        }

        if (
          overflow(nextLines) || overflow(nextWords) || overflow(nextLongest)
          || overflow(nextScalars) || overflow(nextOther) || overflow(nextHits)
          || overflow(nextColumn)
        ) {
          return { ok: false, status: ScanvStatusOverflow, state: original };
        }

        const out: bigint[] = [
          BigInt(nextLines),
          BigInt(nextWords),
          BigInt(nextLongest),
          BigInt(nextScalars),
          BigInt(nextOther),
          BigInt(nextHits),
          BigInt(nextInWord),
          BigInt(nextColumn),
          BigInt(nextNeed),
          BigInt(nextPartial),
          BigInt(nextMinCode),
          BigInt(needle),
        ];
        return { ok: true, status: ScanvStatusOk, state: out };
      }

      /** ????????scan mode 0?? */
      export function scanCountLines(bytes: Uint8Array): number {
        ensurePairTables();
        const table = pairLinesTable;
        if (table === null) return 0;
        let count = 0;
        const length = bytes.length;
        let index = 0;
        if ((bytes.byteOffset & 3) === 0 && length >= 4) {
          const words = new Uint32Array(bytes.buffer, bytes.byteOffset, length >>> 2);
          for (const value of words) {
            count += (table[value & 0xffff] ?? 0) + (table[value >>> 16] ?? 0);
          }
          index = words.length << 2;
        }
        while (index + 1 < length) {
          const key = (bytes[index] ?? 0) | ((bytes[index + 1] ?? 0) << 8);
          count += table[key] ?? 0;
          index += 2;
        }
        if (index < length && bytes[index] === 10) count += 1;
        return count;
      }

      /** ????????????scan mode 4?9?10?13?32..126 ???? */
      export function scanCountOther(bytes: Uint8Array): number {
        ensurePairTables();
        const table = pairNonPrintTable;
        if (table === null) return 0;
        let count = 0;
        const length = bytes.length;
        let index = 0;
        if ((bytes.byteOffset & 3) === 0 && length >= 4) {
          const words = new Uint32Array(bytes.buffer, bytes.byteOffset, length >>> 2);
          for (const value of words) {
            const low = table[value & 0xffff] ?? 0;
            const high = table[value >>> 16] ?? 0;
            if ((low | high) !== 0) count += low + high;
          }
          index = words.length << 2;
        }
        while (index + 1 < length) {
          const key = (bytes[index] ?? 0) | ((bytes[index + 1] ?? 0) << 8);
          count += table[key] ?? 0;
          index += 2;
        }
        if (index < length) {
          const octet = bytes[index] ?? 0;
          if (!(octet === 9 || octet === 10 || octet === 13 || (octet >= 32 && octet <= 126))) count += 1;
        }
        return count;
      }

      /** ?????????scan mode 5?? */
      export function scanCountByte(bytes: Uint8Array, target: number): number {
        if (target === 10) return scanCountLines(bytes);
        let count = 0;
        const length = bytes.length;
        for (let index = 0; index < length; index += 1) {
          if (bytes[index] === target) {
            count += 1;
          }
        }
        return count;
      }

      /** ?? (????? << 32) | ? target ??????????scan mode 6?? */
      export function scanDelimiter(bytes: Uint8Array, delim: number, target: number): bigint {
        let count = 0;
        let prefix = 0;
        const length = bytes.length;
        if (delim === 10) {
          ensurePairTables();
          const table = pairLinesTable;
          if (table !== null) {
            let index = 0;
            while (index + 1 < length) {
              const b0 = bytes[index] ?? 0;
              const b1 = bytes[index + 1] ?? 0;
              const key = b0 | (b1 << 8);
              const pairCount = table[key] ?? 0;
              if (prefix === 0 && pairCount > 0) {
                if (b0 === 10 && count + 1 === target) {
                  prefix = index + 1;
                } else if (b1 === 10 && count + (b0 === 10 ? 2 : 1) === target) {
                  prefix = index + 2;
                }
              }
              count += pairCount;
              index += 2;
            }
            if (index < length && (bytes[index] ?? 0) === 10) {
              count += 1;
              if (prefix === 0 && count === target) prefix = length;
            }
            return (BigInt(count) << 32n) | BigInt(prefix);
          }
        }
        for (let index = 0; index < length; index += 1) {
          if (bytes[index] === delim) {
            count += 1;
            if (prefix === 0 && count === target) {
              prefix = index + 1;
            }
          }
        }
        return (BigInt(count) << 32n) | BigInt(prefix);
      }
    }
  }
}
