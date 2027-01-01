import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { keys } from "./vim-zbin-build.mjs";

// The Vim test terminal only interprets its emitted CUP, erase, and screen
// controls. Input/commands are never interpreted here.
export function replayVim(run, args, files, steps, settings = {}) {
  let screen = [];
  let chunks = 0;
  let row = 0;
  let column = 0;
  let index = -1;
  let negotiated = settings.negotiate === false;
  let prior;
  const started = performance.now();
  const measure = (readBytes, writtenBytes) => ({
    ms: Math.round(performance.now() - (prior?.time ?? started)),
    read: readBytes - (prior?.readBytes ?? 0), written: writtenBytes - (prior?.writtenBytes ?? 0),
  });
  const decode = new TextDecoder("utf-8", { fatal: true });
  const result = run(args, {
    files, columns: 80, rows: 24, readLimit: 262144, writeLimit: 262144, slices: 1200, ...settings,
    onRead({ stdout, files: current, readBytes, writtenBytes, rows, columns }) {
      const stream = decode.decode(Buffer.concat(stdout.slice(chunks)));
      chunks = stdout.length;
      for (const token of stream.matchAll(/\x1b\][^\x07]*\x07|\x1b\[([0-9;?<>=]*)([A-Za-z~])|[\s\S]/gu)) {
        const [text, params, final] = token;
        if (final === "H") {
          const [y = 1, x = 1] = params.split(";").map(Number);
          row = y - 1; column = x - 1;
        } else if (final === "J" || (params === "?1049" && final === "h")) { screen = []; row = 0; column = 0; }
        else if (text[0] !== "\x1b" && row >= 0 && row < rows && column >= 0 && column < columns) {
          const ch = text.codePointAt(0);
          const width = ch >= 0x1100 && (ch <= 0x115f || ch >= 0x2e80 && ch <= 0xa4cf || ch >= 0x1f300) ? 2 : 1;
          screen[row] ??= [];
          screen[row][column++] = text;
          if (width === 2) screen[row][column++] = "";
        }
      }
      const lines = Array.from({ length: rows }, (_, y) => Array.from({ length: columns }, (_, x) => screen[y]?.[x] ?? " ").join("").trimEnd());
      const sample = measure(readBytes, writtenBytes);
      steps[index]?.after?.({ lines, files: current, readBytes, writtenBytes, sample });
      if (negotiated && index < 0) settings.initial?.({ lines, files: current, readBytes, writtenBytes, sample });
      prior = { time: performance.now(), readBytes, writtenBytes };
      if (!negotiated) { negotiated = true; return "\x1b[?0u"; }
      index++;
      assert.ok(index < steps.length, "Vim read past the scripted terminal input");
      const { send, wire } = steps[index];
      return wire ?? (send === null ? null : keys(send));
    },
  });
  return { ...result, finalSample: measure(result.readBytes, result.writtenBytes) };
}
