/**
 * @module ZerOS.Hardware.Motherboard.ErrorPicture
 * @description 把一次失败画成协议规定的停机帧
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只生成指令文本，不执行。画面铺满当前已经发布的帧，不再写死 640×480。
 * BIOS 换过分辨率之后，旧的 640 宽会把字切在半路，右边留下一块没画的黑。
 * 协议字段的行首仍是 ERROR、CODE、SRC、CORE、AT、SITE。
 * 说明按帧宽折行，调用栈每一帧都画，一行放不下就折，不再截成四行或收短。
 * 字形表只有 ASCII。记录在进来之前已经收成这个范围，这里再收一次。
 * 整幅是蓝底。笑脸用方块拼成 ":("，冒号和左括号挨在一起，一眼能认出来。
 * 字段画完后，用短的英文说明这一帧停在哪里，并说明客机已经停住。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 画面
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import type { ZerOS as FaultRoot } from "../../Cpu/Structure/FaultRecord";
import { ZerOS as SourceRoot } from "../../Cpu/Enum/FaultSource";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Motherboard {
      type FaultRecord = FaultRoot.Hardware.Cpu.FaultRecord;
      const FaultSourceName = SourceRoot.Hardware.Cpu.FaultSourceName;

      /* ------------------------------------------------------------------ */
      /* 2. 画面                                                             */
      /* ------------------------------------------------------------------ */

      const Ink = 16777215;
      /** Windows 停机蓝 #0078D7。整幅铺这一种，不再用近黑玻璃。 */
      const Field = 30935;
      const Margin = 16;

      /**
       * Windows 停机画面上的那张脸，就是 ":("。
       * 用 5×7 方块字里的冒号和左括号拼，冒号 2 格宽，中间空 1 格，括号 3 格宽。
       * 这样放大后仍能一眼认出是 ":("，不会散成两条断开的竖线和一段弧。
       */
      const FaceColon = [
        "##",
        "##",
        "..",
        "##",
        "##",
        "..",
        "..",
      ];
      const FaceParen = [
        "..#",
        ".#.",
        "#..",
        "#..",
        "#..",
        ".#.",
        "..#",
      ];

      /**
       * 标题用的方块字，只收横幅里出现过的大写字母和一个空格。
       * 每个字母 5×7 点。字形只有 8 像素时，用方块放大这一行短句。
       */
      const BlockFont: Readonly<Record<string, readonly string[]>> = {
        " ": [
          ".....",
          ".....",
          ".....",
          ".....",
          ".....",
          ".....",
          ".....",
        ],
        "D": [
          "####.",
          "#...#",
          "#...#",
          "#...#",
          "#...#",
          "#...#",
          "####.",
        ],
        "E": [
          "#####",
          "#....",
          "#....",
          "####.",
          "#....",
          "#....",
          "#####",
        ],
        "O": [
          ".###.",
          "#...#",
          "#...#",
          "#...#",
          "#...#",
          "#...#",
          ".###.",
        ],
        "P": [
          "####.",
          "#...#",
          "#...#",
          "####.",
          "#....",
          "#....",
          "#....",
        ],
        "R": [
          "####.",
          "#...#",
          "#...#",
          "####.",
          "#..#.",
          "#...#",
          "#...#",
        ],
        "S": [
          ".####",
          "#....",
          "#....",
          ".###.",
          "....#",
          "....#",
          "####.",
        ],
        "T": [
          "#####",
          "..#..",
          "..#..",
          "..#..",
          "..#..",
          "..#..",
          "..#..",
        ],
        "Z": [
          "#####",
          "....#",
          "...#.",
          "..#..",
          ".#...",
          "#....",
          "#####",
        ],
      };
      const Banner = "ZEROS STOPPED";

      /**
       * 先清成 0，再铺满停机蓝，左上角用方块拼出笑脸，右上角放大标题。
       * 下面按协议写失败字段，说明和全部调用栈。宽高用已经发布的帧。
       * 还没发布，或小到放不下协议行时，退回 640×480。
       * r6 始终是蓝底盒，装饰方块只写 r7，否则后面的文本会挂到最后一块方块上。
       */
      export function errorPicture(record: FaultRecord, width = 640, height = 480): readonly string[] {
        const frame = fitFrame(width, height);
        const lines = [
          "place r0, 0",
          "place r1, 0",
          "place r2, 0",
          `place r3, ${String(frame.width)}`,
          `place r4, ${String(frame.height)}`,
          "place r5, 0",
          "gpu.box r6, r0, r1, r2, r3, r4, r5",
          "place r0, 0",
          "place r1, 0",
          "place r2, 0",
          `place r3, ${String(frame.width)}`,
          `place r4, ${String(frame.height)}`,
          `place r5, ${String(Field)}`,
          "gpu.box r6, r0, r1, r2, r3, r4, r5",
        ];
        const fit = textFit(frame.width, frame.height);
        const columns = Math.max(1, Math.floor((frame.width - Margin * 2) / fit.glyph));
        const fieldWidth = columns * fit.glyph;
        const face = sadFace(lines, frame.width, frame.height);
        /* 很矮的帧先保住字段，不放标题和状态说明。 */
        const compact = frame.height < 360;
        let topBottom = face.bottom;
        if (!compact) {
          const bannerScale = frame.height >= 700 ? 4 : frame.height >= 420 ? 3 : 2;
          const bannerWidth = Banner.length * 6 * bannerScale - bannerScale;
          const bannerHeight = 7 * bannerScale;
          const bannerX = face.right + 32;
          const bannerY = 28 + Math.max(0, Math.floor((face.bottom - 28 - bannerHeight) / 2));
          if (bannerX + bannerWidth <= frame.width - Margin) {
            bannerLines(lines, bannerX, bannerY, bannerScale);
          } else {
            const below = face.bottom + 16;
            bannerLines(lines, Margin, below, bannerScale);
            topBottom = below + bannerHeight;
          }
        }
        let row = Math.ceil((topBottom + (compact ? 8 : 16)) / fit.line);
        /* 2 倍字已经占满行高。状态段和空行会把调用栈、字段说明挤出 800 高的核对帧。 */
        const blank = compact || fit.large ? 0 : 1;
        if (!compact && !fit.large) {
          const status = [
            "A hardware fault stopped the guest.",
            "The guest is halted until the machine is reset.",
            "The fields below are printed from the fault record.",
          ];
          for (const text of status) {
            row = paint(lines, text, row, Margin, fieldWidth, frame.height, fit);
          }
          row += 1;
        }
        const gap = fit.large ? 0 : frame.height >= 700 ? 1 : 0;
        const name = FaultSourceName[record.Source] ?? "Board";
        const site = record.Site.length > 0 ? asciiText(record.Site) : "-";
        const core = record.Core < 0 ? "CORE -" : `CORE ${String(record.Core)}`;
        const op = record.Op.length > 0 ? `AT ${String(record.Index)} ${asciiText(record.Op)}` : `AT ${String(record.Index)}`;
        const time = record.At > 0 ? `${String(record.At)} us` : "-";
        row = paint(lines, "ERROR", row, Margin, fieldWidth, frame.height, fit);
        row = paint(lines, asciiText(record.Text).length > 0 ? asciiText(record.Text) : "unspecified fault", row, Margin, fieldWidth, frame.height, fit);
        row += blank;
        row = paint(lines, `CODE ${String(record.Code)}`, row, Margin, fieldWidth, frame.height, fit);
        row += gap;
        row = paint(lines, `SRC ${String(record.Source)} ${name}`, row, Margin, fieldWidth, frame.height, fit);
        row += gap;
        row = paint(lines, core, row, Margin, fieldWidth, frame.height, fit);
        row += gap;
        row = paint(lines, op, row, Margin, fieldWidth, frame.height, fit);
        row += gap;
        row = paint(lines, `SITE ${site}`, row, Margin, fieldWidth, frame.height, fit);
        row += gap;
        row = paint(lines, `TIME ${time}`, row, Margin, fieldWidth, frame.height, fit);
        row += gap;
        const request = record.Request.length > 0 ? asciiText(record.Request) : "0";
        row = paint(lines, `REQ ${request}`, row, Margin, fieldWidth, frame.height, fit);
        row += gap;
        const address = record.Address.length > 0 ? asciiText(record.Address) : "-";
        row = paint(lines, `ADDR ${address}`, row, Margin, fieldWidth, frame.height, fit);
        row += blank;
        const stack = record.Stack.length > 0 ? record.Stack : record.HostStack;
        row = paint(lines, `STACK TRACE (${String(stack.length)} FRAMES)`, row, Margin, fieldWidth, frame.height, fit);
        if (stack.length < 1) {
          row = paint(lines, "No host stack frames were captured.", row, Margin, fieldWidth, frame.height, fit);
        } else {
          for (const item of stack) {
            row = paint(lines, `STACK ${asciiText(item)}`, row, Margin, fieldWidth, frame.height, fit);
          }
        }
        if (record.OmittedHostFrames > 0) {
          row = paint(lines, `STACK OMITTED ${String(record.OmittedHostFrames)} FRAMES`, row, Margin, fieldWidth, frame.height, fit);
        }
        if (record.GuestStack.length > 0) {
          row += blank;
          row = paint(lines, `GUEST STACK (${String(record.GuestStack.length)} FRAMES)`, row, Margin, fieldWidth, frame.height, fit);
          for (const item of record.GuestStack) {
            row = paint(lines, `GUEST ${asciiText(item)}`, row, Margin, fieldWidth, frame.height, fit);
          }
        }
        if (record.OmittedGuestFrames > 0) {
          row = paint(lines, `GUEST OMITTED ${String(record.OmittedGuestFrames)} FRAMES`, row, Margin, fieldWidth, frame.height, fit);
        }
        if (record.Truncated) {
          row = paint(lines, "RECORD TRUNCATED; see crash log for explicit limits.", row, Margin, fieldWidth, frame.height, fit);
        }
        row += blank;
        row = paint(lines, "STOPPED HERE", row, Margin, fieldWidth, frame.height, fit);
        const where = record.Op.length > 0
          ? `The guest stopped at instruction ${String(record.Index)} in ${asciiText(record.Op)}.`
          : `The guest stopped at instruction ${String(record.Index)}.`;
        row = paint(lines, where, row, Margin, fieldWidth, frame.height, fit);
        row += gap;
        const coreLine = record.Core < 0
          ? "No guest core was attached to this fault."
          : `The fault was reported by CPU core ${String(record.Core)}.`;
        row = paint(lines, coreLine, row, Margin, fieldWidth, frame.height, fit);
        row += gap;
        const siteLine = site === "-"
          ? "No source location was recorded for this fault."
          : `The source location is ${site}.`;
        row = paint(lines, siteLine, row, Margin, fieldWidth, frame.height, fit);
        row += gap;
        row = paint(lines, "The guest is halted and will not run again until the machine is reset.", row, Margin, fieldWidth, frame.height, fit);
        const glossary = [
          "FAULT RECORD FIELDS",
          "These are the failure fields carried by this fault record.",
          "CODE is the registered fault code.",
          "SRC is the hardware source number and its short name.",
          "CORE is the guest core, or - when no core was attached.",
          "AT is the guest instruction index and the opcode name.",
          "SITE is the debug source location recorded for the fault.",
          "TIME is the session time in microseconds, or - when none was given.",
          "STACK lists every host frame captured for this fault.",
          "GUEST lists the guest stack summary when one is present.",
        ];
        let glossaryRows = 0;
        for (const text of glossary) {
          glossaryRows += blockRows(text, columns);
        }
        glossaryRows += gap * Math.max(0, glossary.length - 1);
        if (row + 2 + glossaryRows <= Math.floor(frame.height / fit.line)) {
          row += 1;
          for (const text of glossary) {
            row = paint(lines, text, row, Margin, fieldWidth, frame.height, fit);
            row += gap;
          }
        }
        const footerRow = Math.max(row + 1, Math.floor(frame.height / fit.line) - 2);
        paint(lines, "END OF FAULT RECORD. RESET THE MACHINE TO START AGAIN.", footerRow, Margin, fieldWidth, frame.height, fit);
        lines.push("gpu.compose", "gpu.present", "halt");
        return lines;
      }

      /**
       * 把笑脸拼进画面。返回脸的下沿和右沿，协议文字从下面开始，免得压住眼睛。
       * 帧太矮时缩小格子。每个方块都写到 r7，蓝底盒 r6 始终不动。
       */
      function sadFace(
        lines: string[],
        frameWidth: number,
        frameHeight: number,
      ): { readonly right: number; readonly bottom: number } {
        const cell = frameHeight >= 700 ? 16 : frameHeight >= 420 ? 14 : frameHeight >= 280 ? 10 : 8;
        const originX = 40;
        const originY = 32;
        faceGlyph(lines, FaceColon, originX, originY, cell, frameWidth, frameHeight);
        faceGlyph(lines, FaceParen, originX + 3 * cell, originY, cell, frameWidth, frameHeight);
        return {
          right: Math.min(originX + 6 * cell, frameWidth),
          bottom: Math.min(originY + 7 * cell, frameHeight),
        };
      }

      /** 把 5×7 方块字的一格画成一个白盒；越出帧的格子不画。 */
      function faceGlyph(
        lines: string[],
        glyph: readonly string[],
        x: number,
        y: number,
        cell: number,
        frameWidth: number,
        frameHeight: number,
      ): void {
        for (let row = 0; row < glyph.length; row += 1) {
          const mask = glyph[row] ?? "";
          for (let col = 0; col < mask.length; col += 1) {
            if (mask.charAt(col) !== "#") {
              continue;
            }
            const left = x + col * cell;
            const top = y + row * cell;
            if (left + cell > frameWidth || top + cell > frameHeight) {
              continue;
            }
            box(lines, left, top, cell, cell);
          }
        }
      }

      /** 把横幅里的字母用方块放大。只画有 # 的连续格，一条横线只出一个盒子。 */
      function bannerLines(lines: string[], x: number, y: number, scale: number): void {
        for (let index = 0; index < Banner.length; index += 1) {
          const glyph = BlockFont[Banner.charAt(index)] ?? null;
          if (glyph === null) {
            continue;
          }
          const cellX = x + index * 6 * scale;
          for (let row = 0; row < glyph.length; row += 1) {
            const bits = glyph[row] ?? "";
            let col = 0;
            while (col < bits.length) {
              if (bits.charAt(col) !== "#") {
                col += 1;
                continue;
              }
              let end = col + 1;
              while (end < bits.length && bits.charAt(end) === "#") {
                end += 1;
              }
              box(lines, cellX + col * scale, y + row * scale, (end - col) * scale, scale);
              col = end;
            }
          }
        }
      }

      /**
       * 往蓝底盒 r6 下加一块白块，编号写 r7。
       * 不能写 r6：r6 是蓝底盒，后面的每个文本节点都要挂在它下面。
       */
      function box(lines: string[], x: number, y: number, width: number, height: number): void {
        lines.push(
          `place r1, ${String(x)}`,
          `place r2, ${String(y)}`,
          `place r3, ${String(width)}`,
          `place r4, ${String(height)}`,
          `place r5, ${String(Ink)}`,
          "gpu.box r7, r6, r1, r2, r3, r4, r5",
        );
      }

      /**
       * 宽帧用 16 像素一格、2 倍字形。
       * 640×480 的通电核对必须放下协议行和整段调用栈。
       * 这一档若也用 16 像素，STACK 会被挤出帧外，核对失败，机器不通电。
       */
      interface TextFit {
        readonly glyph: number;
        readonly line: number;
        readonly scale: number;
        readonly large: boolean;
      };

      function textFit(width: number, height: number): TextFit {
        if (width >= 1152 && height >= 640) {
          return { glyph: 16, line: 18, scale: 2, large: true };
        }
        return { glyph: 8, line: 10, scale: 1, large: false };
      }

      /** 边长还没发布，或小到放不下协议行和笑脸时，用上电时的 640×480。 */
      function fitFrame(width: number, height: number): { readonly width: number; readonly height: number } {
        if (!Number.isInteger(width) || !Number.isInteger(height) || width < 320 || height < 240) {
          return { width: 640, height: 480 };
        }
        return { width, height };
      }

      /** 一行能放几个字形。给折行和“还放不放得下”的计算共用。 */
      function blockRows(text: string, columns: number): number {
        return Math.max(1, Math.ceil(text.length / Math.max(1, columns)));
      }

      /** 记录里的字段可能来自调用方直接构造。只保留面板能画的 ASCII。 */
      function asciiText(text: string): string {
        let out = "";
        for (let index = 0; index < text.length; index += 1) {
          const code = text.charCodeAt(index);
          out += code >= 0x20 && code <= 0x7e ? text.charAt(index) : "?";
        }
        return out;
      }

      /**
       * 一块文本一个节点。高度按折行后的整块留足，放不下的行不画出帧外。
       * 字的底色和停机蓝相同，空字位不会再抠出黑块。
       * 返回下一块可用的行号。调用方已经把帧宽换成了列数，所以不会只按 80 列算。
       */
      function paint(
        lines: string[],
        text: string,
        row: number,
        left: number,
        width: number,
        frameHeight: number,
        fit: TextFit,
      ): number {
        const columns = Math.max(1, Math.floor(width / fit.glyph));
        const rows = blockRows(text, columns);
        const y = row * fit.line;
        if (text.length < 1 || y + fit.line > frameHeight) {
          return row;
        }
        const roomRows = Math.max(1, Math.floor((frameHeight - y) / fit.line));
        const height = Math.min(rows, roomRows) * fit.line;
        lines.push(
          `place r1, ${String(left)}`,
          `place r2, ${String(y)}`,
          `place r3, ${String(width)}`,
          `place r4, ${String(height)}`,
          "gpu.text r7, r6, r1, r2, r3, r4",
          `place r1, ${String(fit.scale)}`,
          "gpu.scale r7, r1",
          `place r1, ${String(Ink)}`,
          `place r2, ${String(Field)}`,
          "gpu.paint r7, r1, r2",
        );
        for (let index = 0; index < text.length; index += 1) {
          lines.push(`place r1, ${String(text.charCodeAt(index))}`, "gpu.glyph r7, r1");
        }
        return row + rows;
      }
    }
  }
}
