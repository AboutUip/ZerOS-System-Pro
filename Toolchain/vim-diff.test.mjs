import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { withVim } from "./fixtures/vim-zbin-build.mjs";
import { replayVim } from "./fixtures/vim-zbin-vt.mjs";

const left = "/temp/test/left.txt";
const right = "/temp/test/right.txt";
const before = "a\nb\nc\nd\ne\n";
const after = "a\ninsert\nb\nc\nnew d\ne\n";
const files = { [left]: before, [right]: after };
const directories = ["/temp", "/temp/test"];

await withVim((run, work) => {
  const result = replayVim(run, ["-n", "-u", "NONE", "-d", left, right], files, [
    { wire: "\x1b[13;1" }, { wire: 1 },
    { wire: ":3u", after({ lines }) { assert.doesNotMatch(lines.at(-1), /^:/); } },
    { wire: ":%diffget\r:wqa\r" },
  ], { directories, columns: 110, rows: 27, initial({ lines }) {
    assert.match(lines[1], /---.*insert/);
    assert.match(lines[2], /b.*b/);
    assert.ok(lines.at(-2).includes("right.txt"));
  } });
  assert.equal(result.statusCode, 0, result.errors);
  assert.equal(result.files.get(left).data.toString(), after);
  assert.equal(result.files.get(right).data.toString(), after);
  assert.deepEqual(result.trace.filter(x => x.op === 98).map(x => x.path), [left]);

  const exe = process.env.ZEROS_REFERENCE_VIM || (process.platform === "win32"
    ? path.join(process.env.ProgramFiles, "Vim", "vim92", "vim.exe") : "vim");
  for (const [commands, a, b] of [
    [["%diffget", "wqa"], before, after],
    [["%diffput", "wqa"], before, after],
    [["2diffget", "wqa"], "a\nb\nc\nd\n", "a\nX\nY\nd\n"],
    [["2", "diffget", "wqa"], before, after],
    [["$", "diffget", "wqa"], "a\nb\n", "a\nb\nend\n"],
    [["0,$+1diffget", "wqa"], "a\nb\n", "start\na\nb\nend\n"],
    [["%diffget", "undo", "wqa"], before, after],
  ]) {
    const commandsArgs = commands.flatMap(command => ["-c", command]);
    fs.writeFileSync(path.join(work, "left.txt"), a);
    fs.writeFileSync(path.join(work, "right.txt"), b);
    const reference = spawnSync(exe, ["-N", "-es", "-i", "NONE", "-n", "-u", "NONE", "-d", "left.txt", "right.txt", ...commandsArgs],
      { cwd: work, encoding: "utf8", windowsHide: true, timeout: 6000 });
    assert.equal(reference.status, 0, `${commands}: ${reference.error ?? reference.stderr}`);
    const guest = run(["-es", "-n", "-u", "NONE", "-d", left, right, ...commandsArgs], {
      directories, files: { [left]: a, [right]: b },
    });
    assert.equal(guest.statusCode, 0, guest.errors);
    for (const file of [left, right]) {
      assert.deepEqual(guest.files.get(file).data, fs.readFileSync(path.join(work, path.basename(file))), commands.join(" | "));
    }
  }

  const third = "/temp/test/third.txt";
  const multi = replayVim(run, ["-n", "-u", "NONE", "-d", left, right, third], { ...files, [third]: "third\n" }, [
    { send: ":%diffget\r", after({ lines }) { assert.match(lines.at(-1), /E101:/); } },
    { send: ":%diffget 2\r:wqa\r" },
  ], { directories, columns: 110 });
  assert.equal(multi.statusCode, 0, multi.errors);
  assert.equal(multi.files.get(left).data.toString(), after);
  assert.equal(multi.files.get(third).data.toString(), "third\n");

  const format = "/temp/test/format.txt";
  const completion = replayVim(run, ["-n", "-u", "NONE", left], { ...files, [format]: "target\n" }, [
    { wire: ":e! /temp/test/for\t", after({ lines }) { assert.equal(lines.at(-1), ":e! /temp/test/format.txt"); } },
    { wire: "\x1b[27;1" }, { wire: 1 },
    { wire: ":1u\x1b[27;1:3u", after({ lines }) { assert.equal(lines.at(-1), ""); } },
    { wire: ":q!\r" },
  ], { directories });
  assert.equal(completion.statusCode, 0, completion.errors);
  assert.ok(!completion.trace.some(x => x.op === 5 && x.path === format));

  const previous = replayVim(run, ["-n", "-u", "NONE", left, right], files, [
    { send: ":bn\r", after({ lines }) { assert.ok(lines.at(-2).includes("right.txt")); } },
    { wire: "\x1b" }, { wire: 1 }, { wire: "[13;1" }, { wire: 1 },
    { wire: ":3u:bp\r", after({ lines }) { assert.ok(lines.at(-2).includes("left.txt")); } },
    { send: ":q!\r" },
  ], { directories });
  assert.equal(previous.statusCode, 0, previous.errors);
  console.log("vim-diff: delayed Kitty frames, TAB/Esc, and Vim 9.2 diff save parity OK");
});
