import assert from "node:assert/strict";
import { withVim } from "./fixtures/vim-zbin-build.mjs";
import { replayVim } from "./fixtures/vim-zbin-vt.mjs";

const path = "/caret.txt";
const row = "Notebook中gyp 12312.5+7";
const files = { [path]: `${row}\n890\nsecond\n` };
const csi = params => `\x1b[${params}`;
const at = (line, col) => ({ lines }) => assert.match(lines.at(-2), new RegExp(`${line},\\s+${col}$`));

await withVim(run => {
  const result = replayVim(run, ["-n", "-u", "NONE", path], files, [
    { wire: csi("C"), after: at(1, 2) },
    { wire: csi("D"), after: at(1, 1) },
    { send: "8l", after: at(1, 9) },
    { wire: csi("57418") }, { wire: ";1u", after: at(1, 11) },
    { wire: csi("57418;1:3u"), after: at(1, 11) },
    { wire: csi("57418;1:2u"), after: at(1, 12) },
    { wire: csi("57417;2u"), after: at(1, 11) }, // Shift, as for main Left
    { wire: csi("57417;5u"), after: at(1, 9) }, // Ctrl, as for main Left
    { wire: csi("57418;3u") + csi("57418;33u"), after: at(1, 9) }, // Alt / Meta
    { wire: csi("57423;65u"), after: at(1, 1) }, // Home with Caps Lock
    { wire: csi("57420u"), after: at(2, 1) },
    { wire: csi("57419u"), after: at(1, 1) },
    { wire: csi("57424u"), after: at(1, 23) },
    { wire: csi("57422u"), after: at(3, 6) },
    { wire: csi("57421u") }, { send: "0", after: at(1, 1) },
    { send: ":nnoremap <Right> 2l\r" },
    { wire: csi("C"), after: at(1, 3) },
    { wire: csi("57418u"), after: at(1, 4) },
    { send: ":nnoremap <kRight> $\r" },
    { wire: csi("57418u"), after: at(1, 23) },
    { send: ":q!\r" },
  ], { columns: 110, rows: 27 });
  assert.equal(result.statusCode, 0, result.errors);
  assert.equal(result.files.get(path).data.toString(), files[path]);

  const edited = replayVim(run, ["-n", "-u", "NONE", path], files, [
    { send: "8l" },
    { wire: csi("57425u") + "!" + csi("57426u") },
    { send: "\x1b:wq\r" },
  ]);
  assert.equal(edited.statusCode, 0, edited.errors);
  assert.equal(edited.files.get(path).data.toString(), files[path].replace("中", "!"));
});
console.log("vim-keypad: NumLock-off CJK navigation, repeats, releases, modifiers and distinct mappings OK");
