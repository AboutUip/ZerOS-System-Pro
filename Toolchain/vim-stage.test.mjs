import assert from "node:assert/strict";
import { withVim } from "./fixtures/vim-zbin-build.mjs";
import { replayVim } from "./fixtures/vim-zbin-vt.mjs";

const parent = "/temp/test";
const path = parent + "/crash.txt";
const swap = path + ".vim-swap";
const original = "before!\n";
const edited = "before! recover-me\n";
const stage = n => parent + "/.vim-write-" + n.toString(16).padStart(2, "0").repeat(16);
const dirs = ["/temp", parent];
const args = ["-u", "NONE", "-r", path];

await withVim(run => {
  const crashes = [
    replayVim(run, ["-u", "NONE", path], { [path]: original }, [
      { send: "A recover-me\x1b", after({ files }) { assert.equal(files.get(swap).data.toString(), edited); } },
      { send: null },
    ], { directories: dirs }),
    run(["-u", "NONE", path], { directories: dirs, files: { [path]: original },
      input: ["\x1b[?0u", "A recover-me\x1b[27u"], crashAfterRename: swap }),
  ];
  for (const crashed of crashes) {
    assert.ok(crashed.crash);
    assert.deepEqual([...crashed.files.keys()].filter(name => name.includes(".vim-")), [swap]);
    assert.equal(crashed.files.get(swap).data.toString(), edited);
    const source = { [path]: original, [swap]: crashed.files.get(swap).data };

    const legacy = parent + "/.vim-write-7-1";
    const restored = replayVim(run, args, { ...source, [stage(2)]: "foreign bytes" }, [{ send: ":wq\r" }], {
      directories: [...dirs, legacy, stage(1)],
      stageOpen: { path: stage(3), status: 17, data: "raced exclusive create" },
      initial({ lines, files }) {
        assert.match(lines.at(-1), /Recovered in memory/);
        assert.equal(lines[0], edited.trimEnd());
        assert.equal(files.get(path).data.toString(), original);
      },
    });
    assert.equal(restored.statusCode, 0, restored.errors);
    assert.equal(restored.files.get(path).data.toString(), edited);
    assert.equal(restored.files.get(swap).data.toString(), edited, "keep the previous session's swap");
    assert.equal(restored.files.get(legacy).kind, 2);
    assert.equal(restored.files.get(stage(1)).kind, 2);
    assert.equal(restored.files.get(stage(2)).data.toString(), "foreign bytes");
    assert.equal(restored.files.get(stage(3)).data.toString(), "raced exclusive create");
    assert.ok(!restored.trace.some(x => [33, 110].includes(x.op) && x.path.includes(".vim-write-")));
    assert.deepEqual(restored.trace.filter(x => x.op === 5 && x.path.includes(".vim-write-")).map(x => x.status), [17, 17, 17, 0]);
    assert.deepEqual(restored.trace.filter(x => x.op === 98).map(x => [x.stage, x.path, x.flags]), [[stage(4), path, 6]]);
    assert.ok(!restored.files.has(stage(4)));
  }

  const source = { [path]: original, [swap]: edited };

  for (const [label, settings, opens, retained] of [
    ["entropy error", { failRandom: 14 }, 0, []],
    ["open denied", { stageOpen: { path: stage(1), status: 31 } }, 1, []],
    ["open no space", { stageOpen: { path: stage(1), status: 23 } }, 1, []],
    ["open lost", { stageOpen: { path: stage(1), status: 15, data: "" } }, 1, [stage(1)]],
  ]) {
    const failed = run(["-es", ...args, "-c", "wq"], { files: source, directories: dirs, ...settings });
    assert.equal(failed.statusCode, 1, label);
    assert.match(failed.errors, /E212: Cannot stage write/);
    assert.equal(failed.trace.filter(x => x.op === 40).length, 1, label);
    assert.equal(failed.trace.filter(x => x.op === 5 && x.path.includes(".vim-write-")).length, opens, label);
    assert.ok(!failed.trace.some(x => [10, 33, 98, 110].includes(x.op)), label);
    for (const item of retained) assert.ok(failed.files.has(item), label);
    assert.equal(failed.files.get(path).data.toString(), original);
    assert.equal(failed.files.get(swap).data.toString(), edited);
  }

  const occupied = Array.from({ length: 16 }, (_, i) => stage(i + 1));
  const full = run(["-es", ...args, "-c", "wq"], { files: source, directories: [...dirs, ...occupied] });
  assert.equal(full.statusCode, 1);
  assert.match(full.errors, /temporary names already exist/);
  assert.deepEqual(full.trace.filter(x => x.op === 5 && x.path.includes(".vim-write-")).map(x => x.path), occupied);
  assert.ok(occupied.every(dir => full.files.get(dir).kind === 2));
  assert.ok(!full.trace.some(x => [10, 33, 98, 110].includes(x.op)));
  assert.equal(full.files.get(path).data.toString(), original);
  assert.equal(full.files.get(swap).data.toString(), edited);
  const empty = run(["-es", ...args, "-c", "wq"], { files: source, directories: dirs, failFirstWrite: true });
  assert.match(empty.errors, /Stage failed; original unchanged/);
  assert.ok(!empty.files.has(stage(1)));
  assert.deepEqual(empty.trace.filter(x => x.op === 110).map(x => [x.path, x.flags, x.status]), [[stage(1), 13, 0]]);
  assert.ok(!empty.trace.some(x => x.op === 33));
  assert.equal(empty.files.get(path).data.toString(), original);
  assert.equal(empty.files.get(swap).data.toString(), edited);
  const interrupted = run(["-es", ...args, "-c", "wq"], { files: source, directories: dirs, crashBeforeWrite: true });
  assert.ok(interrupted.crash);
  assert.equal(interrupted.files.get(stage(1)).data.length, 0);
  assert.equal(interrupted.trace.find(x => x.op === 5 && x.path === stage(1)).permissions, 0o600);
  assert.equal(interrupted.files.get(path).data.toString(), original);
  const restarted = run(["-es", ...args, "-c", "wq"], {
    files: { ...source, [stage(1)]: interrupted.files.get(stage(1)).data }, directories: dirs,
  });
  assert.equal(restarted.statusCode, 0, restarted.errors);
  assert.equal(restarted.files.get(path).data.toString(), edited);
  assert.equal(restarted.files.get(stage(1)).data.length, 0);
  assert.ok(!restarted.trace.some(x => [33, 110].includes(x.op) && x.path === stage(1)));
  const recreated = run(["-es", ...args, "-c", "wq"], { files: source, directories: dirs, afterRename(name, files) {
    assert.equal(name, path);
    files.set(stage(1), { ...files.get(name), id: 900, data: Buffer.from("reused name") });
  } });
  assert.equal(recreated.statusCode, 0, recreated.errors);
  assert.equal(recreated.files.get(path).data.toString(), edited);
  assert.equal(recreated.files.get(stage(1)).data.toString(), "reused name");
  assert.ok(!recreated.trace.some(x => [33, 110].includes(x.op) && x.path === stage(1)));

  const swapped = run(["-es", ...args, "-c", "wq"], { files: source, directories: dirs, failFirstWrite: true,
    beforeRemove(name, files) {
      assert.equal(name, stage(1));
      files.set(name, { ...files.get(name), id: 901, data: Buffer.from("replacement stage") });
    },
  });
  assert.equal(swapped.statusCode, 1);
  assert.match(swapped.errors, /Stage failed; original unchanged/);
  assert.equal(swapped.files.get(stage(1)).data.toString(), "replacement stage");
  assert.equal(swapped.files.get(path).data.toString(), original);
  assert.equal(swapped.files.get(swap).data.toString(), edited);
  assert.deepEqual(swapped.trace.filter(x => [33, 110].includes(x.op)).map(x => [x.op, x.path, x.flags, x.status]),
    [[110, stage(1), 13, 9]]);
  console.log("vim-stage: recovery after PID reuse, exclusive collision retries, bounded exhaustion and uncertainty OK");
});
