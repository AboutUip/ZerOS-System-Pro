import assert from "node:assert/strict";
import { withVim } from "./fixtures/vim-zbin-build.mjs";

await withVim(run => {
  const version = run(["--version"]);
  assert.equal(version.statusCode, 0);
  assert.match(version.output, /ZBIN.*\+diff.*\+windows/);
  const negative = run(["-u", "NONE"], { noTerminal: true });
  assert.equal(negative.statusCode, 1);
  assert.match(negative.errors, /foreground VT/);
  const background = run(["-u", "NONE"], { background: true });
  assert.equal(background.statusCode, 1);
  assert.ok(!background.trace.some(x => x.op === 7 || x.op === 8 || x.op === 47));

  const original = Buffer.from("one\r\n中 two\nlast");
  const args = ["-es", "-u", "NONE", "/doc", "-c", "normal A!<Esc>", "-c", "wq"];
  const saved = run(args, { files: { "/doc": original }, readLimit: 2, writeLimit: 3 });
  assert.equal(saved.statusCode, 0, saved.errors);
  assert.equal(saved.files.get("/doc").data.toString(), "one!\r\n中 two\nlast");
  assert.ok(saved.trace.filter(x => x.op === 10).length > 2);
  const publication = saved.trace.findIndex(x => x.op === 98);
  assert.ok(publication > saved.trace.findIndex(x => x.op === 12));
  assert.equal(saved.trace[publication].flags, 6);
  assert.deepEqual(saved.trace.filter(x => x.op === 37).map(x => x.path), ["/"]);
  const metadata = { mode: 416, uid: 5, gid: 7, context: "user:role:type" };
  const labeled = run(args, { files: { "/doc": original }, fileMeta: { "/doc": metadata } });
  assert.equal(labeled.statusCode, 0, labeled.errors);
  for (const [key, value] of Object.entries(metadata)) assert.equal(labeled.files.get("/doc")[key], value);
  assert.ok(labeled.trace.some(x => x.op === 91) && labeled.trace.some(x => x.op === 95));
  const failed = run(args, { files: { "/doc": original }, writeLimit: 3, failWrite: true });
  assert.equal(failed.statusCode, 1);
  assert.match(failed.errors, /original unchanged/);
  assert.deepEqual(failed.files.get("/doc").data, original);
  assert.ok(!failed.trace.some(x => x.op === 98));
  assert.ok(![...failed.files.keys()].some(x => x.includes(".vim-write-")));
  const changed = run(args, { files: { "/doc": original }, changeDuringSave: "/doc" });
  assert.equal(changed.statusCode, 1);
  assert.match(changed.errors, /File changed during write/);
  assert.equal(changed.files.get("/doc").data.toString(), "external edit\n");
  assert.equal(changed.trace.find(x => x.op === 98).status, 9);
  const racedCreate = run(args, { changeDuringSave: "/doc" });
  assert.match(racedCreate.errors, /File changed during write/);
  assert.deepEqual(racedCreate.trace.filter(x => x.op === 98).map(x => [x.flags, x.status]), [[5, 17]]);
  assert.equal(racedCreate.files.get("/doc").data.toString(), "external edit\n");
  for (const nlink of [2, -1]) {
    const linked = run([...args.slice(0, -1), "wq!"], { files: { "/doc": original }, fileMeta: { "/doc": { nlink } } });
    assert.match(linked.errors, /exactly one link/);
    assert.deepEqual(linked.files.get("/doc").data, original);
    assert.ok(!linked.trace.some(x => x.op === 98));
  }
  const symlink = run(args, { files: { "/doc": original }, fileMeta: { "/doc": { kind: 3 } } });
  assert.match(symlink.errors, /Cannot open/);
  assert.ok(!symlink.trace.some(x => x.op === 98));
  const lost = run(args, { files: { "/doc": original }, lostCommit: "/doc" });
  const [unknown] = lost.trace.filter(x => x.op === 98);
  assert.equal(lost.statusCode, 1);
  assert.match(lost.errors, /Commit outcome unknown; staged path:/);
  assert.deepEqual(lost.files.get("/doc").data, original);
  assert.deepEqual(lost.files.get(unknown.stage).data, saved.files.get("/doc").data);
  assert.equal(lost.trace.filter(x => x.op === 98).length, 1);
  const lostReply = run(args, { files: { "/doc": original }, lostReply: "/doc" });
  assert.equal(lostReply.statusCode, 0, lostReply.errors);
  assert.deepEqual(lostReply.files.get("/doc").data, saved.files.get("/doc").data);
  assert.equal(lostReply.trace.filter(x => x.op === 98).length, 1);

  const esc = "\x1b";
  for (const [label, input, kitty] of [
    ["legacy, single read", [`i登录会话${esc}:wq\r`], false],
    ["legacy, split Escape", ["i登录会话", esc, ":wq\r"], false],
    ["late probe reply", [1, `${esc}[?0ui登录会话${esc}:wq\r`], false],
    ["Kitty Escape", [`${esc}[?0ui登录会话${esc}[27;1:1u${esc}[27;1:3u:wq\r`], true],
    ["legacy bytes during handshake transition", [`${esc}[?0ui登录会话${esc}:wq\r`], true],
  ]) {
    const note = run(["-u", "NONE", "note.txt"], { input });
    assert.equal(note.statusCode, 0, `${label}: ${note.errors}`);
    assert.equal(note.files.get("/note.txt").data.toString(), "登录会话\n", label);
    assert.equal(note.output.includes(`${esc}[>3u`), kitty, label);
  }
  for (const [probe, alt] of [["", `${esc}x`], [`${esc}[?0u`, `${esc}[120;3u`]]) {
    const mapped = run(["-u", "NONE", "-n", "/alt", "-c", "inoremap <M-x> OK"], {
      input: [`${probe}i`, ...(probe ? [`${esc}[58;3u`] : []), alt, `${probe ? `${esc}[27u` : esc}:wq\r`],
    });
    assert.equal(mapped.statusCode, 0, mapped.errors);
    assert.equal(mapped.files.get("/alt").data.toString(), "OK\n");
  }
  {
    const warning = run(["-u", "NONE", "/doc"], {
      files: { "/doc": original }, failDirectorySync: "/", input: ["A!", `${esc}:wq\r`],
    });
    assert.equal(warning.statusCode, 0, warning.errors);
    assert.equal(warning.mode, 7);
    assert.match(warning.errors, /W514:.*directory sync failed, durability not confirmed/);
    assert.deepEqual(warning.files.get("/doc").data, saved.files.get("/doc").data);
    assert.deepEqual(warning.files.get("/doc.vim-swap").data, saved.files.get("/doc").data);
  }
  const interactive = run(["-n", "-u", "NONE", "/view"], {
    files: { "/view": "中界 original\nnext\n" }, clipText: "彩",
    input: [`${esc}[?`, "0u", "0", "\x16l", `${esc}[27u`, 2,
      "i", Buffer.from([0xe7]), Buffer.from([0x95, 0x8c]), `${esc}[27u`,
      '"+p', '"+yy', "qa", "A!", `${esc}[27u`, "q", "@a",
      `${esc}[20`, "0~x\ny", `${esc}[201~`, ":wq\r"],
  });
  assert.equal(interactive.statusCode, 0, interactive.errors);
  assert.equal(interactive.mode, 7);
  assert.match(interactive.output, /\x1b\[\?1049h[\s\S]*\x1b\[\?1049l/);
  assert.match(interactive.output, /\x1b\[\?2004h[\s\S]*\x1b\[\?2004l/);
  assert.match(interactive.output, /\x1b\]1337;TextInput=text\x07[\s\S]*\x1b\]1337;TextInput=off\x07/);
  assert.match(interactive.output, /\x1b\[>3u[\s\S]*\x1b\[<1u/);
  assert.match(interactive.output, /VISUAL BLOCK/);
  assert.equal(interactive.clipWrites.length, 1);
  assert.match(interactive.clipWrites[0].toString(), /彩/);
  assert.equal(interactive.files.get("/view").data.toString(), "中界彩界 original!x\ny!\nnext\n");
  assert.equal(interactive.trace.filter(x => x.op === 47).length, 2);
  assert.ok(interactive.trace.some(x => x.op === 22));
  const legacy = run(["-n", "-u", "NONE", "/legacy"], { files: { "/legacy": "ab\n" }, input: [1, "i!", esc, 1, ":wq\r"] });
  assert.equal(legacy.statusCode, 0, legacy.errors);
  assert.equal(legacy.files.get("/legacy").data.toString(), "!ab\n");
  assert.ok(!legacy.output.includes(`${esc}[>3u`));
  const denial = run(["-u", "NONE", "-n", "/denied"], {
    files: { "/denied": "unchanged\n" }, noClipboard: true, denyStop: true,
    input: [`${esc}[?0u`, "vll", '"+p', `${esc}[27u`, "\x1a", ":q!\r"],
  });
  assert.equal(denial.statusCode, 0, denial.errors);
  assert.equal(denial.files.get("/denied").data.toString(), "unchanged\n");
  assert.match(denial.output, /Clipboard read failed/);
  assert.match(denial.output, /Cannot suspend this job/);
  assert.equal(denial.trace.filter(x => x.op === 29).length, 1);
  const job = run(["-u", "NONE", "-n", "/job"], {
    files: { "/job": "ground\n" }, continueAs: ["bg", "fg", "fg"],
    input: [`${esc}[?0u`, "i!\x1aDISCARD", `${esc}[?0u`, `${esc}[27u`, ":suspend\r",
      `${esc}[?0u`, "A?", `${esc}[27u`, ":wq\r"],
  });
  assert.equal(job.statusCode, 0, job.errors);
  assert.equal(job.files.get("/job").data.toString(), "!ground?\n");
  assert.equal(job.stops, 3);
  const resumed = job.trace.map((x, i) => [x, i]).filter(([x]) => x.resume);
  assert.deepEqual(resumed.map(([x]) => x.resume), ["bg", "fg", "fg"]);
  assert.deepEqual(job.trace.slice(resumed[0][1] + 1, resumed[1][1] - 1).map(x => x.op), [46]);
  assert.deepEqual(job.trace.filter(x => x.op === 47).map(x => x.mode), [0, 7, 0, 7, 0, 7]);
  assert.deepEqual(job.trace.filter(x => x.op === 47 && x.mode === 0).map(x => [x.columns, x.rows]), [[48, 12], [50, 13], [52, 14]]);
  assert.equal(job.output.split(`${esc}[?1049h`).length - 1, 3);
  assert.equal(job.output.split(`${esc}[?u`).length - 1, 3);
  assert.equal(job.output.split(`${esc}[<1u`).length - 1, 3);
  const screens = job.output.split(`${esc}[?1049h`).slice(1);
  for (const [index, screen] of screens.entries()) {
    assert.ok(screen.includes(`${esc}[${12 + index};1H`), `repaint at PTY height ${12 + index}`);
    assert.match(screen, /TextInput=off\x07\x1b\[<1u\x1b\[0m\x1b\[\?2004l\x1b\[\?7h\x1b\[\?25h\x1b\[\?1049l/);
  }
  const split = run(["-n", "-O", "-u", "NONE", "/left", "/right", "-c", "nnoremap Q A?<Esc>"], {
    files: { "/left": "LEFT界\n", "/right": "RIGHT中\n" },
    input: [`${esc}[?0u`, "Q", ":wqall\r"],
  });
  assert.equal(split.statusCode, 0, split.errors);
  assert.match(split.output, /LEFT界/);
  assert.match(split.output, /RIGHT中/);
  assert.equal(split.files.get("/left").data.toString(), "LEFT界?\n");
  assert.equal(split.files.get("/right").data.toString(), "RIGHT中\n");
  const redraw = run(["-n", "-u", "NONE", "/wide"], { files: { "/wide": "界BODY\n" }, input: ["l", ":q\r"] });
  assert.equal(redraw.statusCode, 0, redraw.errors);
  const reads = redraw.trace.filter(x => x.op === 7 && x.fd === 0);
  const diff = Buffer.concat(redraw.stdout.slice(reads[0].stdout, reads[1].stdout)).toString();
  assert.match(diff, /\x1b\[1;3H/, "cursor moves across two terminal cells for one wide scalar");
  assert.ok(!diff.includes("界BODY"), "cursor motion did not repaint the file body");

  const page = 262144;
  const large = Buffer.concat([Buffer.from("head\r\n"), Buffer.alloc(page - 8, 0x61), Buffer.from("🙂\r\nend")]);
  const paged = run(["-es", "-u", "NONE", "/large", "-c", "normal A!<Esc>", "-c", "wq"], { files: { "/large": large } });
  assert.equal(paged.statusCode, 0, paged.errors);
  assert.deepEqual(paged.files.get("/large").data, Buffer.concat([Buffer.from("head!"), large.subarray(4)]));
  assert.ok(paged.trace.some(x => x.op === 9 && x.offset >= page));
  const malformed = Buffer.concat([large.subarray(0, page + 2), Buffer.from([0xff])]);
  const rejected = run(["-es", "-u", "NONE", "/invalid", "-c", "w!"], { files: { "/invalid": malformed } });
  assert.equal(rejected.statusCode, 1);
  assert.ok(!rejected.trace.some(x => x.op === 98));
  assert.deepEqual(rejected.files.get("/invalid").data, malformed);
  const append = run(["-es", "-u", "NONE", "/source", "-c", "w >> /target", "-c", "q"], {
    files: { "/source": "追加\n", "/target": "old\r\n" }, readLimit: 2, writeLimit: 2,
  });
  assert.equal(append.statusCode, 0, append.errors);
  assert.equal(append.files.get("/target").data.toString(), "old\r\n追加\n");
  const filter = run(["-es", "-u", "NONE", "/filter", "-c", "1,2!fixture", "-c", "wq"], {
    files: { "/filter": "a\nb\nc\n" }, filter: { input: "a\nb\n", output: "X\nY\n" },
  });
  assert.equal(filter.statusCode, 0, filter.errors);
  assert.equal(filter.files.get("/filter").data.toString(), "X\nY\nc\n");
  assert.deepEqual([...filter.files.keys()].filter(name => name.includes(".vim-")), []);
  const filterFailure = run(["-es", "-u", "NONE", "/filter", "-c", "1,2!fixture"], {
    files: { "/filter": "a\nb\nc\n" }, filter: { input: "a\nb\n", output: "X\nY\n", status: 1 },
  });
  assert.match(filterFailure.errors, /Shell returned 1/);
  assert.equal(filterFailure.files.get("/filter").data.toString(), "a\nb\nc\n");
  assert.deepEqual([...filterFailure.files.keys()].filter(name => name.includes(".vim-")), []);
  const big = Buffer.concat([Buffer.from("head\n"), Buffer.alloc(page * 4, 0x62), Buffer.from("\nend\n")]);
  const checked = run(["-u", "NONE", "/big"], { files: { "/big": big }, input: ["A!", esc, 1] });
  assert.equal(checked.statusCode, 1);
  assert.match(checked.errors, /unsaved changes/);
  assert.deepEqual(checked.files.get("/big").data, big);
  assert.ok(checked.trace.some(x => x.op === 9));
  assert.ok(checked.trace.filter(x => x.op === 9).every(x => x.offset < page), "first frame, local edit and delta checkpoint stay in page one");
  const delta = checked.files.get("/big.vim-delta")?.data;
  assert.match(delta?.toString() ?? "", /^ZerOS Vim delta 2 .*\n[\s\S]*!\.\nend\n$/);
  const recovered = run(["-es", "-u", "NONE", "-r", "/big", "-c", "wq"], { files: { "/big": big, "/big.vim-delta": delta } });
  assert.equal(recovered.statusCode, 0, recovered.errors);
  assert.deepEqual(recovered.files.get("/big").data, Buffer.concat([Buffer.from("head!"), big.subarray(4)]));
  const badDelta = run(["-es", "-u", "NONE", "-r", "/big", "-c", "wq"], {
    files: { "/big": big, "/big.vim-delta": delta.subarray(0, delta.length - 4) },
  });
  assert.equal(badDelta.statusCode, 1);
  assert.deepEqual(badDelta.files.get("/big").data, big);
  console.log("vim-zbin: whole-app execution, dynamic imports, VT/STOP/bg/fg, macros, block mode, clipboard, atomic short I/O and cross-page UTF-8 OK");
});
