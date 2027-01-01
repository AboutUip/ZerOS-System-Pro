import assert from "node:assert/strict";
import { withVim } from "./fixtures/vim-zbin-build.mjs";
import { replayVim } from "./fixtures/vim-zbin-vt.mjs";

const path = "/syntax.txt";
const swap = path + ".vim-swap";
const original = "function edit(value) {\n    return value + 1;\n}\n";
const edited = original.replace("{", "{ edited");
const foreign = Buffer.from("external recovery\n");

await withVim(run => {
  function exercise(settings, afterEdit, publications, warning = /E325: Recovery file changed/, expected = foreign) {
    const result = replayVim(run, ["-u", "NONE", path], { [path]: original }, [
      { send: "A edited\x1b", after: afterEdit },
      { send: "A now\x1b", after({ lines, files }) {
        assert.match(lines[0], /edited now$/);
        assert.match(lines.at(-1), warning);
        assert.deepEqual(files.get(swap)?.data, expected ?? undefined);
      } },
      { send: ":q!\r" },
    ], settings);
    assert.equal(result.statusCode, 0, result.errors);
    assert.equal(result.mode, 7);
    assert.equal(result.files.get(path).data.toString(), original);
    assert.deepEqual(result.files.get(swap)?.data, expected ?? undefined);
    assert.ok(!result.trace.some(x => [33, 110].includes(x.op) && x.path === swap));
    assert.deepEqual(result.trace.filter(x => x.op === 98).map(x => [x.path, x.status]), publications);
    assert.deepEqual([...result.files.keys()].filter(name => name.includes(".vim-write-")), []);
  }

  // The file has become visible but Vim has not yet verified ownership.
  exercise({ afterRename(name, files) {
    assert.equal(name, swap);
    files.get(swap).data = foreign;
    files.get(swap).modified += 1n;
  } }, undefined, [[swap, 0]]);
  exercise({ changeDuringSave: swap }, undefined, [[swap, 17]], /Recovery file changed/, Buffer.from("external edit\n"));
  exercise({ initial({ files }) { files.set(swap, { ...files.get(path), id: 400, data: foreign }); } }, undefined, []);

  // Confirmed ownership is lost even for a same-size overwrite that keeps mtime.
  const corrupt = Buffer.from(edited.replace(" edited", " broken"));
  exercise({ afterRename(name, files) { files.get(name).changed = 9n; } }, ({ files }) => {
    assert.equal(files.get(swap).data.toString(), edited);
    files.get(swap).data = corrupt;
    files.get(swap).changed = 10n;
  }, [[swap, 0]], /Recovery file changed/, corrupt);

  let verify = false;
  exercise({ afterRename() { verify = true; }, statFault(name) { if (verify && name === swap) return 14; } },
    undefined, [[swap, 0]], /W10: Recovery publication could not be verified/, Buffer.from(edited));
  exercise({ failRandom: 14 }, undefined, [], /W10: Cannot create recovery file/, null);

  const quit = replayVim(run, ["-u", "NONE", path], { [path]: original }, [
    { send: "A edited\x1b", after({ files }) {
      assert.equal(files.get(swap).data.toString(), edited);
      files.get(swap).data = corrupt;
      files.get(swap).generation = 2;
    } },
    { send: ":q!\r" },
  ]);
  assert.equal(quit.statusCode, 0, quit.errors);
  assert.deepEqual(quit.files.get(swap).data, corrupt);
  assert.ok(!quit.trace.some(x => [33, 110].includes(x.op) && x.path === swap));

  for (const [change, wireStatus] of [["object", 9], ["mtime", 9], ["kind", 19], ["lost", 15], ["ok", 0]]) {
    const result = replayVim(run, ["-u", "NONE", path], { [path]: original }, [
      { send: "A edited\x1b", after({ files }) { assert.equal(files.get(swap).data.toString(), edited); } },
      { send: ":q!\r" },
    ], {
      lostRemoveReply: change === "lost" ? swap : undefined,
      beforeRemove(name, files) {
        assert.equal(name, swap);
        const current = files.get(name);
        if (change === "object") files.set(name, { ...current, id: 901, data: corrupt });
        if (change === "mtime") { current.data = corrupt; current.modified += 1n; }
        if (change === "kind") files.set(name, { ...current, kind: 2, data: Buffer.alloc(0) });
      },
    });
    assert.equal(result.statusCode, 0, result.errors);
    assert.equal(result.mode, 7);
    assert.equal(result.files.get(path).data.toString(), original);
    assert.deepEqual(result.trace.filter(x => [33, 110].includes(x.op)).map(x => [x.op, x.path, x.flags, x.status]),
      [[110, swap, 13, wireStatus]], change);
    if (change === "object" || change === "mtime") assert.deepEqual(result.files.get(swap).data, corrupt);
    else if (change === "kind") assert.equal(result.files.get(swap).kind, 2);
    else assert.ok(!result.files.has(swap));
  }
  const uncertain = replayVim(run, ["-u", "NONE", path], { [path]: original }, [
    { send: "A edited\x1b" },
    { send: ":set noswapfile\r" },
    { send: ":set swapfile\rA now\x1b" },
    { send: ":q!\r" },
  ], { beforeRemove(name) { assert.equal(name, swap); return 15; } });
  assert.equal(uncertain.statusCode, 0, uncertain.errors);
  assert.equal(uncertain.files.get(swap).data.toString(), edited);
  assert.deepEqual(uncertain.trace.filter(x => [33, 98, 110].includes(x.op)).map(x => [x.op, x.path, x.status]),
    [[98, swap, 0], [110, swap, 15]], "an unknown removal blocks later cleanup and publication");

  for (const target of ["in", "out", "directory"]) {
    let kept;
    const filtered = run(["-es", "-u", "NONE", path, "-c", "1,2!fixture", "-c", "wq"], {
      files: { [path]: "a\nb\nc\n" }, filter: { input: "a\nb\n", output: "X\nY\n" },
      beforeRemove(name, files) {
        if (!name.startsWith("/tmp/.vim-filter-")) return;
        const item = files.get(name);
        if (target === "directory" ? item.kind !== 2 : !name.endsWith("/" + target)) return;
        kept = name;
        files.set(name, { ...item, id: 903, data: item.kind === 2 ? item.data : foreign });
      },
    });
    assert.equal(filtered.statusCode, 0, filtered.errors);
    assert.equal(filtered.files.get(path).data.toString(), "X\nY\nc\n");
    assert.equal(filtered.files.get(kept)?.id, 903);
    if (target !== "directory") assert.deepEqual(filtered.files.get(kept).data, foreign);
    const attempts = filtered.trace.filter(x => [33, 110].includes(x.op));
    assert.deepEqual(attempts.map(x => [x.op, x.flags, x.status]), [
      [110, 13, target === "out" ? 9 : 0], [110, 13, target === "in" ? 9 : 0],
      [110, 14, target === "directory" ? 9 : 20],
    ]);
  }
  console.log("vim-recovery-conflict: checkpoint publication races, checked deletion, uncertain cleanup and filter replacement preservation OK");
});
