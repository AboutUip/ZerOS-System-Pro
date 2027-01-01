import assert from "node:assert/strict";
import { withVim } from "./fixtures/vim-zbin-build.mjs";
import { replayVim } from "./fixtures/vim-zbin-vt.mjs";

const quick = process.argv.includes("--quick");
const baseline = process.argv.includes("--baseline");
assert.ok(process.argv.slice(2).every(arg => arg === "--quick" || arg === "--baseline"));
const MiB = 1024 * 1024;
const line = "0123456789".repeat(10) + "\n";
const cursor = (row, col) => new RegExp(`\\s${row},\\s*${col}$`, "u");
const same = (actual, expected, label) => assert.ok(actual?.equals(Buffer.from(expected)), label);
function median(group) {
  const times = group.map(sample => sample.ms).sort((a, b) => a - b);
  return (times[Math.floor((times.length - 1) / 2)] + times[Math.floor(times.length / 2)]) / 2;
}

await withVim(run => {
  function bench(size, swap) {
    const single = size === 0;
    const name = `/${size || "long"}${swap ? "" : "-n"}.txt`;
    const n = size * MiB - 16;
    const rows = Math.floor(n / line.length);
    const source = single ? "a".repeat(65535) + "页" + "b".repeat(213000) + "\r\n"
      : "first line\n" + line.repeat(rows) + "x".repeat(n % line.length) + "last\n";
    const steps = [];
    const samples = {};
    const sample = (label, send, pattern, row = -2, extra) => steps.push({ send, after(view) {
      const rendered = view.lines.at(row);
      assert.match(rendered, pattern, `${name} ${label}`);
      (samples[label] ??= []).push(view.sample);
      extra?.(view);
    } });
    for (let i = 1; i <= 4; i++) sample("move", single ? "l" : "j", single ? cursor(1, i + 1) : cursor(i + 1, 1));
    sample("burst", (single ? "l" : "j").repeat(32), single ? cursor(1, 37) : cursor(37, 1));
    if (single) sample("home", "0", cursor(1, 1));
    else {
      for (let i = 1; i <= 3; i++) sample("scroll", "j", cursor(37 + i, 1));
      sample("address", ":2\n", cursor(2, 1));
    }
    const y = single ? 1 : 2;
    sample("insert", "i", /-- INSERT --/, -1);
    for (let i = 0; i < 3; i++) sample("type", "abc"[i], cursor(y, i + 2));
    sample("esc", "\x1b", /^$/, -1, ({ files }) => {
      assert.equal(files.has(name + ".vim-delta") || files.has(name + ".vim-swap"), swap);
      if (swap && !baseline) assert.ok(files.has(name + ".vim-delta"));
      same(files.get(name).data, source, "checkpoint altered original");
    });
    if (swap) sample("edit", "hx", cursor(y, 2));
    sample("colon", ":", /^:$/, -1);
    sample("command", "echo 123\n", /^123$/, -1);
    if (!single) sample("last", "G", cursor(rows + 2, 1));
    if (single && !baseline) {
      sample("end", "$", cursor(1, 278539));
      for (let i = 1; i <= 3; i++) sample("leftAtEnd", "h", cursor(1, 278539 - i));
    }
    steps.push({ send: ":wq\n" });
    const result = replayVim(run, ["-u", "NONE", ...(swap ? [] : ["-n"]), name], { [name]: source }, steps, { slices: 5000 });
    samples.save = [result.finalSample];
    assert.equal(result.statusCode, 0, result.errors);
    const at = single ? 0 : "first line\n".length;
    same(result.files.get(name).data, source.slice(0, at) + (swap ? "ac" : "abc") + source.slice(at), `${name} edit/save`);
    assert.ok(!result.files.has(name + ".vim-delta") && !result.files.has(name + ".vim-swap"));
    if (!baseline) {
      for (const [label, group] of Object.entries(samples)) {
        if (label === "last" || label === "save") continue;
        for (const s of group) assert.ok(s.read < MiB && s.written < 4096, `${name} ${label}: ${JSON.stringify(s)}`);
      }
      for (const label of ["move", "type", "colon", "command"]) assert.ok(median(samples[label]) < 500, `${name}: slow ${label}`);
    }
    console.log(name, "isolated ZCP3 median ms", Object.fromEntries(Object.entries(samples).map(([label, group]) => [label, median(group)])),
      "Esc I/O", samples.esc[0], `read=${result.readBytes} written=${result.writtenBytes} instructions=${result.steps}`);
  }

  for (const size of quick ? [10, 0] : [1, 10, 64, 0]) bench(size, true);
  if (!quick) bench(64, false);
  if (baseline) return;

  const boundary = "/boundaries.txt";
  const head = "header\n\n\tsecond\ncombining e\u0301\nfind-trace\n";
  const middle = ("abcdefghij".repeat(9) + "\n").repeat(22000);
  let nearBytes;
  const edited = replayVim(run, ["-u", "NONE", boundary], { [boundary]: head + middle + "tail" }, [
    { send: "/find-trace\n", after({ lines, readBytes }) { assert.match(lines.at(-2), cursor(5, 1)); assert.equal(readBytes, nearBytes); } },
    { send: ":noh\nggddO前缀\x1b", after({ lines, readBytes }) {
      assert.equal(lines[0], "前缀"); assert.equal(lines[1], ""); assert.match(lines[2], /second$/u); assert.equal(readBytes, nearBytes);
    } },
    { send: ":set nu rnu cul\n", after({ lines }) { assert.match(lines[0], /^\s*1\s+前缀$/u); } },
    { send: "j", after({ lines }) { assert.match(lines[1], /^\s*2$/u); } },
    { send: ":set nonu nornu nocul\n:15000\nA!\x1bG", after({ lines }) { assert.ok(lines.slice(0, -2).includes("tail")); } },
    { send: "gg", after({ lines }) { assert.equal(lines[0], "前缀"); assert.equal(lines[4], "find-trace"); } },
    { send: ":wq\n" },
  ], { initial({ lines, readBytes }) { assert.equal(lines[0], "header"); assert.equal(lines[1], ""); nearBytes = readBytes; } });
  assert.equal(edited.statusCode, 0, edited.errors);
  const desired = (head.replace("header", "前缀") + middle + "tail").split("\n");
  desired[14999] += "!";
  same(edited.files.get(boundary).data, desired.join("\n"), "local movement and paged save");
  assert.ok(!edited.files.has(boundary + ".vim-delta"));

  const name = "/recover.txt";
  const delta = name + ".vim-delta";
  const base = "\ufefffirst\r\n" + ("xyz0123456789".repeat(7) + "\r\n").repeat(12200) + "尾行";
  const disk = base.replace("first", "first!");
  const crash = replayVim(run, ["-u", "NONE", name], { [name]: base }, [
    { send: "A!\x1b:w\n", after({ lines, files }) { assert.match(lines.at(-1), /L written$/); same(files.get(name).data, disk, "save before crash"); } },
    { send: "uO新行\x1b:5000\nA.\x1bGA!\x1b", after({ lines, files }) {
      assert.ok(lines.includes("尾行!")); assert.ok(files.get(delta)?.data.length < 4096); same(files.get(name).data, disk, "checkpoint changed disk");
    } },
    { send: null },
  ]);
  assert.ok(crash.crash);
  const record = crash.files.get(delta).data;
  const originalMeta = crash.files.get(name);
  const recovered = (bytes, steps, initial, current = originalMeta) => replayVim(run, ["-u", "NONE", "-r", name],
    { [name]: current.data, [delta]: bytes }, steps, { initial, fileMeta: { [name]: current } });
  const bad = recovered(record.subarray(0, -4), [{ send: ":q!\n" }], ({ lines }) => {
    assert.match(lines.at(-1), /E513:/);
    assert.equal(lines[0], "first!");
    assert.ok(!lines.at(-2).includes("[+]"));
  });
  assert.equal(bad.statusCode, 0, bad.errors);
  same(bad.files.get(name).data, disk, "truncated recovery");
  const restored = recovered(record, [
    { send: "u", after({ lines }) { assert.equal(lines[0], "first!"); } }, { send: "\x12:wq\n" },
  ], ({ lines }) => {
    assert.equal(lines[0], "新行");
    assert.match(lines.at(-1), /Recovered in memory/);
  });
  assert.equal(restored.statusCode, 0, restored.errors);
  const lines = base.slice(1).split("\r\n");
  lines.unshift("新行"); lines[4999] += "."; lines[lines.length - 1] += "!";
  same(restored.files.get(name).data, "\ufeff" + lines.join("\r\n"), "recovered bytes");
  same(restored.files.get(delta).data, record, "foreign checkpoint ownership");
  const stale = recovered(record, [{ send: ":q!\n" }], ({ lines }) => {
    assert.match(lines.at(-1), /E325: Recovery base changed/);
  }, restored.files.get(name));
  assert.equal(stale.statusCode, 0, stale.errors);
  console.log("Vim interactive: local edits/search, cross-save undo/redo, truncated and stale recovery verified");
});
