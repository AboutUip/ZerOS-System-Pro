import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withVim } from "./fixtures/vim-zbin-build.mjs";
import { bootVim } from "./fixtures/vim-zbin-wire.mjs";
import { replayVim } from "./fixtures/vim-zbin-vt.mjs";

const left = "/temp/test/left.txt";
const right = "/temp/test/right.txt";
const command = `vim -d ${left} ${right}`;
const files = { [left]: "a\nb\nc\nd\ne\n", [right]: "a\ninsert\nb\nc\nnew d\ne\n" };
await withVim((run, work, { Runtime, wire, libraries, repo, lib, tool, obrc }) => {
  const app = path.join(repo, "ZerOS-PRO/Resource/App/sh");
  const include = [lib, path.join(repo, "ZerOS-PRO/Hardware/Memory"), app,
    ...fs.readdirSync(app, { withFileTypes: true }).filter(item => item.isDirectory()).map(item => path.join(app, item.name))];
  function compile(inputs, name, flags = []) {
    const output = path.join(work, name);
    tool(obrc, [...inputs, ...include.flatMap(dir => ["-I", dir]), ...flags, "-o", output]);
    return fs.readFileSync(output);
  }
  const modules = libraries.filter(m => m.name !== "obr.clipboard");
  const encoder = compile([path.join(repo, "Toolchain/fixtures/vim-pty-encode.obr")], "encoder.zbin");
  function encode(control, text = command, ...args) {
    const tx = bootVim(Runtime, encoder, modules, ["encoder", control, text, ...args], { wire });
    assert.equal(tx.statusCode, 0, tx.errors);
    return Buffer.concat(tx.stdout);
  }
  const full = encode("\x1b[>31u");
  assert.equal(full.length, 262);
  assert.equal(full.subarray(248).toString(), "\x1b[13u\x1b[13;1:3u");
  const sources = ["sh.obr", ...fs.readdirSync(app, { recursive: true })
    .filter(name => name.endsWith(".obr") && name !== "sh.obr" && !name.endsWith("-check.obr"))]
    .map(name => path.join(app, name));
  const shell = compile(sources, "sh.zbin");
  for (const source of ["obr/text/line", "obr/sys/oct", "obr/fs/path"]) {
    const name = source.replaceAll("/", ".");
    modules.push({ name, bytes: compile([path.join(lib, source + ".obr")], name + ".zdll", ["-shared"]) });
  }
  const shellRun = settings => bootVim(Runtime, shell, modules, ["sh", "-i"], {
    wire, env: ["PATH=/bin", "HOME=/fixture", "HISTFILE=/dev/null"],
    files: { "/bin/vim": "ZBIN" }, fileMeta: { "/bin/vim": { mode: 0o755 } },
    onJob() { assert.fail("unexpected process launch"); }, ...settings,
  });
  function diffSession(chunks, orphan = false) {
    let bottom;
    const steps = chunks.map(wire => ({ wire }));
    steps.push({ wire: "\x1b[?0u", after({ lines }) { bottom = lines.at(-1); } }, { wire: ":%diffget\r:wqa\r" });
    const vim = replayVim(run, ["-u", "NONE", "-d", left, right], files, steps,
      { negotiate: false, columns: 110, rows: 27, directories: ["/temp", "/temp/test"] });
    assert.equal(vim.statusCode, 0, vim.errors);
    assert.equal(vim.files.get(right).data.toString(), files[right]);
    if (orphan) {
      assert.equal(bottom, ":.,.+03u");
      assert.equal(vim.files.get(left).data.toString(), files[left]);
      return;
    }
    assert.equal(vim.files.get(left).data.toString(), files[right]);
    assert.doesNotMatch(bottom, /^:/);
    assert.deepEqual(vim.trace.filter(x => x.op === 98 && x.path === left).map(x => x.flags), [6]);
  }

  // A split frame stays intact within one decoder. Giving only its orphan
  // suffix to a fresh process reproduces the original prompt even at zero delay.
  const release = full.subarray(253);
  assert.equal(full.subarray(256).toString(), "3;1:3u");
  diffSession([full.subarray(256)], true);
  for (let cut = 253; cut < full.length; cut++) {
    const prefix = release.subarray(0, cut - 253);
    diffSession(prefix.length ? [prefix, release.subarray(prefix.length)] : [release]);
    let stream, position = 0, launched = false, probed = false;
    const session = shellRun({
      onRead({ stderr, count }) {
        assert.equal(count, 256);
        if (!probed) {
          assert.match(Buffer.concat(stderr).toString(), /\x1b\[\?u/);
          probed = true;
          return "\x1b[?0u";
        }
        if (!stream) {
          const control = Buffer.concat(stderr).toString().match(/\x1b\[>\d+u/)?.[0];
          assert.equal(control, "\x1b[>29u");
          stream = encode(control);
          assert.deepEqual(stream, full.subarray(0, 253));
        }
        const limit = position === 0 ? (cut > 256 ? cut - 256 : cut) : count;
        const chunk = stream.subarray(position, position + Math.min(count, limit));
        position += chunk.length;
        return chunk;
      },
      onJob(packet) {
        assert.ok(packet.includes(Buffer.from("/bin/vim")) && packet.includes(Buffer.from(right)));
        launched = true;
      },
    });
    assert.ok(session.crash && launched, session.errors);
    assert.equal(stream.length - position, 0, `PTY suffix at cut ${cut}`);
    assert.match(session.errors, /\x1b\[<1u/);
    diffSession([]);
  }

  const repeat = encode("\x1b[>29u", "echo x", "repeat").toString();
  assert.ok(repeat.endsWith(("\x1b[57407;129u\x1b[0;1;56u").repeat(2) + "\x1b[127u".repeat(2)
    + "\x1b[57407;129;56u".repeat(2) + "\x1b[13u"));
  const phased = encode("\x1b[>31u", "echo x", "repeat").toString();
  assert.match(phased, /\x1b\[57407;129:2;56u\x1b\[57407;129:3u\x1b\[13u\x1b\[13;1:3u$/);
  const literal = "echo '3;1:3u'";
  const edited = shellRun({ input: ["\x1b[?0u", repeat, encode("\x1b[>29u", literal), "\x04"] });
  assert.equal(edited.statusCode, 0, edited.errors);
  assert.equal(edited.output, "x88\n3;1:3u\n");
  for (const [decline, rejectControl] of [[[1]], [["\x1b[?;u", 1]], [[1, "\x1b[?0u"]], [["\x1b[?0u"], "\x1b[>29u"]]) {
    const fallback = shellRun({ input: [...decline, `${literal}\r`, "\x04"], rejectControl });
    assert.equal(fallback.statusCode, 0, fallback.errors);
    assert.equal(fallback.output, "3;1:3u\n");
    if (rejectControl) assert.ok(fallback.trace.some(x => x.op === 8 && x.status === 3));
    assert.doesNotMatch(fallback.errors, /\x1b\[[<>]\d+u/);
  }
  const literalVim = run(["-n", "-u", "NONE", left], { files, directories: ["/temp", "/temp/test"],
    input: ["\x1b[?0u", "i3;1:3u\x1b[27u:wq\r"] });
  assert.equal(literalVim.statusCode, 0, literalVim.errors);
  assert.equal(literalVim.files.get(left).data.toString(), "3;1:3u" + files[left]);
  console.log("vim-pty-handoff: Shell flags 29, 9/9 cuts, flags 31 controls, repeats, releases, fallback and literal text OK");
});
