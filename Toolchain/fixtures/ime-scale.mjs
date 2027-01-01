import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

export function diskFiles(work) {
  const root = path.join(work, "files");
  const keys = new Set();
  const host = (name) => {
    const file = path.resolve(root, `.${name}`);
    const relative = path.relative(root, file);
    assert.ok(relative && !path.isAbsolute(relative) && !relative.startsWith(".."));
    return file;
  };
  function access(name, mode, fn) {
    const fd = fs.openSync(host(name), mode);
    try { return fn(fd); } finally { fs.closeSync(fd); }
  }
  return {
    keys: () => keys.values(),
    has: (name) => keys.has(name),
    get: (name) => keys.has(name) ? fs.readFileSync(host(name)) : undefined,
    sizeOf: (name) => keys.has(name) ? fs.statSync(host(name)).size : undefined,
    set(name, bytes) {
      fs.mkdirSync(path.dirname(host(name)), { recursive: true });
      fs.writeFileSync(host(name), bytes);
      keys.add(name);
    },
    delete(name) {
      if (!keys.has(name)) return false;
      fs.unlinkSync(host(name));
      return keys.delete(name);
    },
    rename(source, target) {
      fs.mkdirSync(path.dirname(host(target)), { recursive: true });
      fs.renameSync(host(source), host(target));
      keys.delete(source);
      keys.add(target);
    },
    read(name, offset, limit) {
      const bytes = Buffer.allocUnsafe(limit);
      const n = access(name, "r", (fd) => fs.readSync(fd, bytes, 0, limit, offset));
      return bytes.subarray(0, n);
    },
    write(name, offset, bytes) {
      access(name, "r+", (fd) => assert.equal(fs.writeSync(fd, bytes, 0, bytes.length, offset), bytes.length));
    },
    flush: (name) => access(name, "r+", (fd) => fs.fsyncSync(fd)),
  };
}

const perTable = 35000;
const dict = (name) => `/work/词库/${name}.dict.yaml`;
const codeFor = (id) => {
  let code = "x";
  for (const divisor of [17576, 676, 26, 1]) code += String.fromCharCode(97 + Math.floor(id / divisor) % 26);
  return code;
};

function generate(files) {
  const tables = [
    ["scale", "import_tables: [branch, leaf]\n", "榜首\tni hao\t100%\n边界\t" + "b".repeat(64) + "\t1\n"],
    ["branch", "import_tables: [leaf]\n", "次席\tni hao\t999999\n"],
    ["leaf", "", "第三\tni hao\t999998\n"],
  ];
  return tables.map(([name, header, sentinels], table) => {
    const rows = [];
    for (let i = 0; i < perTable; i++) {
      const id = table * perTable + (i * 7919) % perTable;
      const code = id % 7 === 0 ? "ni hao" : id % 5 === 0 ? `shi ${codeFor(id)}` : codeFor(id);
      rows.push(`样本${id}\t${code}\t${1 + id % 997}\n`);
    }
    const bytes = Buffer.from(`---\nname: ${name}\n${header}...\n# generated offline\n${sentinels}${rows.join("")}`);
    files.set(dict(name), bytes);
    return { name, bytes: bytes.length, rows: perTable + (table === 0 ? 2 : 1) };
  });
}

function distribution(samples) {
  const sorted = samples.map(({ ms }) => ms).sort((a, b) => a - b);
  const percentile = (p) => sorted[Math.ceil(p * sorted.length) - 1];
  const worst = samples.reduce((a, b) => a.ms >= b.ms ? a : b);
  return { n: samples.length, p50: percentile(0.50), p95: percentile(0.95), p99: percentile(0.99), worst };
}

export function exerciseScale({ files, fileTimes, call, ok, frame, live }) {
  const started = performance.now();
  const tables = generate(files);
  const rows = 3 * perTable + 4;
  console.log("Generated", JSON.stringify(tables));
  const offline = { hideSources: true };
  const init = ok(["init", dict("scale"), "--index-dir", "/data"], { progress: true });
  assert.match(init.err, new RegExp(`checked=${rows} accepted=${rows} files=3/3`));
  assert.match(init.err, /build \[={20}\]/);
  assert.match(init.out, /published scale/);
  for (const { name, bytes } of tables) assert.equal(init.metrics.readBytes[dict(name)], bytes);
  console.log("Init", JSON.stringify({ ms: init.ms, cpuUs: init.cpu, ...init.metrics }));
  const marks = init.metrics.marks;
  console.log("Init phases (ms)", JSON.stringify({ parse: marks["parse progress"],
    build: marks["build progress"] - marks["parse progress"],
    save: init.ms - marks["build progress"],
    stagedWriteAndFlush: marks["close:14:data.tmp"] - marks["open:14:data.tmp"],
    stagedRead: marks["close:1:data.tmp"] - marks["open:1:data.tmp"],
    stagedValidation: marks["rename:data.idx"] - marks["close:1:data.tmp"] }));

  const indexPath = () => ok(["dict", "info", "scale"]).out.match(/^index=(.+)$/m)[1];
  const image = indexPath();
  const imageBytes = files.sizeOf(image);
  const header = files.read(image, 0, 32);
  const staging = path.posix.join(path.posix.dirname(image), "data.tmp");
  assert.equal(init.metrics.writtenBytes[staging], imageBytes);
  assert.equal(init.metrics.readBytes[staging], imageBytes);
  assert.deepEqual(init.events.filter(([op]) => op === "rename").map(([, , to]) => path.posix.basename(to)),
    ["data.idx", "catalog"]);
  const verified = ok(["index", "verify", "scale"], offline);
  assert.match(verified.out, new RegExp(`rows=${rows} bytes=${imageBytes}`));
  assert.equal(verified.metrics.readBytes[image], imageBytes);
  assert.equal(verified.metrics.mapped, 0);
  assert.match(ok(["index", "verify", "scale", "--sources"]).out, /sources unchanged files=3/);
  fileTimes.set(dict("leaf"), 100);
  assert.match(call(["index", "verify", "scale", "--sources"]).err, /source changed.*leaf\.dict\.yaml/);
  fileTimes.delete(dict("leaf"));

  const cli = [];
  for (const [keys, expected, page] of [
    ["NI'HAO", /^次席\n第三\n样本25921\n样本32900\n样本4984\n样本11963\n样本18942\n样本60816\n$/],
    [codeFor(1), /^样本1\n$/],
    ["zzz", /^$/], ["b".repeat(64), /^边界\n$/], ["nihao", /^(?:样本\d+\n){8}$/, "256"],
  ]) {
    const result = ok(["query", keys, ...(page ? ["--page", page] : [])], offline);
    assert.match(result.out, expected);
    assert.equal(result.metrics.readBytes[image], imageBytes);
    assert.ok(result.events.every(([, name]) => !name.endsWith(".dict.yaml")));
    cli.push({ label: page ? `${keys} page ${page}` : keys, ms: result.ms,
      afterReadMs: result.ms - result.metrics.marks["close:1:data.idx"] });
  }
  assert.equal(call(["query", "b".repeat(65)], offline).code, 2);
  assert.equal(call(["query", "nihao", "--page", "257"], offline).code, 2);

  const boot = performance.now();
  const session = live();
  assert.equal(session.step(), "service-wait");
  const bootMs = performance.now() - boot;
  const bootInstructions = session.server.core.state().retired;
  const request = (packet, idle = "service-wait") => {
    const before = session.server.core.state().retired;
    const start = performance.now();
    session.send(packet);
    assert.equal(session.step(), idle);
    const reply = session.reply();
    const ms = performance.now() - start;
    return { ...reply, ms, instructions: session.server.core.state().retired - before };
  };
  const manage = (op, expectedAlias, result = 0) => {
    const reply = request(frame(op));
    assert.equal(reply.op, op + 128);
    assert.equal(reply.result, result);
    assert.equal(reply.body.toString(), expectedAlias);
    return reply;
  };
  assert.equal(manage(16, "scale").extra, 3);
  const reloads = [];
  for (let i = 1; i <= 8; i++) {
    const readBefore = session.server.metrics.readBytes[image];
    const { ms, instructions } = manage(17, "scale");
    assert.equal(session.server.metrics.readBytes[image] - readBefore, imageBytes);
    assert.ok(instructions * 2 < bootInstructions, "unchanged reload must not repeat full guest validation");
    const { marks } = session.server.metrics;
    reloads.push({ label: `reload ${i}`, ms, instructions, readMs: marks["close:1:data.idx"] - marks["open:1:data.idx"] });
    console.log(`Resident reload ${i}: ${ms.toFixed(1)} ms`);
  }
  assert.equal(session.server.metrics.peakMapped, 2 * imageBytes);
  const resident = [];
  let sequence = 0;
  let epoch = 0;
  function compose(keys, expectedFirst, expectedTotal) {
    epoch++;
    assert.equal(request(frame(1, ++sequence, 1, epoch, 1)).result, 1);
    let reply;
    for (const key of keys) {
      reply = request(frame(3, ++sequence, 1, epoch, 536870912 + key.charCodeAt(0)));
      assert.equal(reply.result, 1);
      resident.push({ label: reply.body.toString("utf8", 64, 64 + Number(reply.body.readBigUInt64LE())), ms: reply.ms });
    }
    assert.equal(Number(reply.body.readBigUInt64LE(16)), expectedTotal);
    if (expectedFirst) {
      const offset = 64 + keys.length;
      const size = Number(reply.body.readBigUInt64LE(offset));
      assert.equal(reply.body.toString("utf8", offset + 8, offset + 8 + size), expectedFirst);
    }
  }
  const dense = Math.ceil(3 * perTable / 7) + 3;
  compose("ni'hao", "次席", dense);
  for (let id = 1; id < 40; id++) {
    if (id % 5 && id % 7) compose(codeFor(id), `样本${id}`, 1);
  }
  compose("zzz", undefined, 0);

  files.set(dict("alternate"), Buffer.from("---\nname: alternate\n...\n替换\tni hao\t1\n"));
  ok(["dict", "add", dict("alternate")]);
  const switchAway = ok(["dict", "use", "alternate"], offline).ms;
  const reloadAway = manage(17, "alternate").ms;
  compose("nihao", "替换", 1);
  function alternateSize() {
    return files.sizeOf(ok(["dict", "info", "alternate"]).out.match(/^index=(.+)$/m)[1]);
  }
  const smallBytes = alternateSize();
  files.set(dict("alternate"), Buffer.from("---\nname: alternate\n...\n不同\tni hao\t1\n"));
  ok(["index", "rebuild", "alternate"]);
  assert.equal(alternateSize(), smallBytes);
  manage(17, "alternate");
  compose("nihao", "不同", 1);
  const switchBack = ok(["dict", "use", "scale"], offline).ms;
  const reloadBack = manage(17, "scale").ms;

  // Damage the payload, rather than the header, so reload must read and check it.
  const offset = Math.floor(imageBytes / 2);
  const byte = files.read(image, offset, 1);
  files.write(image, offset, Buffer.from([byte[0] ^ 0x80]));
  assert.match(call(["index", "verify", "scale"], offline).err, /invalid or unreadable index/);
  const failed = manage(17, "", -74);
  assert.equal(failed.extra, 7);
  assert.equal(manage(16, "scale").extra, 7);
  compose("nihao", "次席", dense);
  const rebuilt = ok(["index", "rebuild", "scale"], { progress: true });
  assert.notEqual(indexPath(), image);
  assert.deepEqual(files.read(indexPath(), 0, 32), header, "same workload must keep the IME1 layout and checksum");
  const recovered = ok(["index", "recover"], offline);
  assert.match(recovered.out, /recovered committed catalog/);
  const reloadRecovered = manage(17, "scale").ms;
  compose("nihao", "次席", dense);
  const bounded = call(["init", dict("scale"), "--name", "too-small", "--rows", "1", "--payload-mib", "1"]);
  assert.equal(bounded.code, 1);
  assert.match(bounded.err, /arena limit exceeded/);
  assert.doesNotMatch(bounded.out, /published/);
  assert.equal(request(frame(18), "halt").result, 0);
  assert.equal(session.server.finish().code, 0);
  assert.ok(session.server.events.every(([, name]) => !name.endsWith(".dict.yaml")));
  console.log("Scale PASS", JSON.stringify({ rows, imageBytes, imageChecksum: header.readUInt32LE(28).toString(16),
    verifiedMs: verified.ms, bootMs, bootInstructions,
    cliQueryMs: distribution(cli), residentKeyMs: distribution(resident), residentReloadMs: distribution(reloads),
    switchAway, reloadAway, switchBack, reloadBack, corruptReloadMs: failed.ms, rebuildMs: rebuilt.ms,
    recoverMs: recovered.ms, reloadRecovered, residentPeakMapped: session.server.metrics.peakMapped,
    nodeMaxRssKiB: process.resourceUsage().maxRSS, totalMs: performance.now() - started }));
}
