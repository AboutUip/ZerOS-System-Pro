import assert from "node:assert/strict";
import { withVim } from "./fixtures/vim-zbin-build.mjs";
import { replayVim } from "./fixtures/vim-zbin-vt.mjs";

const MiB = 1024 * 1024;
const page = 256 * 1024;
const readback = (files, name, expected) => assert.ok(files.get(name)?.data.equals(Buffer.from(expected)), `${name}: incorrect bytes`);
const line = "0123456789".repeat(10) + "\n";

await withVim(run => {
  function check(name, data, first, steps, expected, { options = ["-n"], additional = {} } = {}) {
    const file = `/${name}.txt`;
    const result = replayVim(run, ["-u", "NONE", ...options, file], { [file]: data, ...additional }, steps, {
      initial({ lines, files, readBytes }) {
        assert.ok(lines[0].startsWith(first), `${name}: ${lines[0]}`);
        assert.ok(lines.at(-2).includes(`${name}.txt`));
        if (options.includes("-r")) readback(files, file, data);
        if (Buffer.byteLength(data) >= 8 * MiB) assert.ok(readBytes > 0 && readBytes <= 2 * MiB, `${name}: ${readBytes} bytes on open`);
      },
    });
    assert.equal(result.statusCode, 0, result.errors);
    readback(result.files, file, expected);
    assert.ok(![...result.files.keys()].some(path => path.includes(".vim-write-")));
    if (!options.includes("-r")) assert.ok(!result.files.has(file + ".vim-swap"));
    console.log(`Vim large ${name}: read=${result.readBytes} written=${result.writtenBytes} instructions=${result.steps}`);
    return result;
  }

  const n = 10 * MiB - 16;
  const rows = Math.floor(n / line.length);
  const many = "first line\n" + line.repeat(rows) + "x".repeat(n % line.length) + "last\n";
  check("many", many, "first line", [
    { send: ":set number\n20j", after({ lines, readBytes }) {
      assert.match(lines.at(-2), /21,\s*1$/u); assert.ok(readBytes <= 2 * MiB);
    } },
    { send: "\x07", after({ lines }) { assert.ok(lines.at(-1).endsWith(`21 of ${rows + 2}`)); } },
    { send: "ggOheader\x1bG", after({ lines }) { assert.ok(lines.slice(0, -2).some(l => l.endsWith("last")), JSON.stringify(lines)); } },
    { send: "A!\x1b:wq\n" },
  ], "header\n" + many.slice(0, -1) + "!\n");

  const single = Buffer.alloc(16 * MiB, 97);
  const viewed = check("single", single, "aaaaaaaa", [
    { send: "gg10l:set number\n", after({ lines }) { assert.match(lines.at(-2), /1,\s*11$/u); } }, { send: ":q!\n" },
  ], single);
  assert.ok(viewed.readBytes <= 2 * MiB, "view/quit scanned the remainder of the single line");
  const unicode = "a".repeat(65535) + "页" + "b".repeat(page - 65539) + "🙂" + "c".repeat(16384) + "\r\n";
  check("unicode", unicode, "aaaaaaaa", [{ send: "i!\x1bu\x12:wq\n" }], "!" + unicode);

  const crlf = "x".repeat(page - 1) + "\r\n最后一行";
  check("split", crlf, "xxxxxxxx", [
    { send: ":set ff?\n", after({ lines }) { assert.equal(lines.at(-1), "fileformat=dos"); } },
    { send: ":set eol\n:wq\n" },
  ], crlf + "\r\n");
  const unix = ("\t" + "z".repeat(640) + "界\n").repeat(420);
  check("convert", unix, "        zzz", [{ send: ":set ff=dos\n:wq\n" }], unix.replaceAll("\n", "\r\n"));

  const mixed = "\ufeff第一行\r\n" + "int value = 123;\n".repeat(16000) + "尾行";
  const changed = mixed.replace("第一行", "第一行!");
  check("mixed", mixed, "第一行", [
    { send: "A!\x1b", after({ lines, files }) {
      assert.equal(lines[0], "第一行!");
      readback(files, "/mixed.txt.vim-swap", changed); readback(files, "/mixed.txt", mixed);
    } },
    { send: ":w\n", after({ lines, files }) {
      assert.match(lines.at(-1), /L written$/); assert.ok(!files.has("/mixed.txt.vim-swap")); readback(files, "/mixed.txt", changed);
    } },
    { send: "GA!\x1b:wq\n" },
  ], changed + "!", { options: [] });

  const original = "start\r\n" + ("x".repeat(512) + "\n").repeat(520) + "end";
  const saved = original.replace("start", "restored") + " too";
  const recovered = check("recover", original, "restored", [
    { send: "u", after({ lines }) { assert.equal(lines[0], "start"); } }, { send: "\x12:wq\n" },
  ], saved, { options: ["-r"], additional: { "/recover.txt.vim-swap": saved } });
  readback(recovered.files, "/recover.txt.vim-swap", saved);

  const bad = Buffer.concat([Buffer.from("head\n"), Buffer.alloc(page, 97), Buffer.from([0xe2, 0x82])]);
  check("bad", bad, "head", [
    { send: ":w!\n", after({ lines }) { assert.match(lines.at(-1), /E513:/); } }, { send: ":q!\n" },
  ], bad);
});
