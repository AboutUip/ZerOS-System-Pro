/**
 * Driver packaging + Obr .zo driver integration tests.
 *
 * Covers:
 * - `/drivers/<name>.zo.drvmeta` generation (schema marker, key/value lines,
 *   match class/protocol fields, sorting and LF-only `/drivers/drivers.index`);
 * - `obr.drv` module compile (current ZCP3/ZBIN and legacy backends) and the
 *   exported high-level API surface;
 * - kbd/mouse/inputdev compile to kind=3 `.zo` driver images with the current
 *   obrc, use obr.drv, avoid the retired 58/59/62/64/72/83 input services and
 *   avoid coarse 100 ms dwell polling in their main loops;
 * - a mailbox-layout latency model (host publish -> DeviceBus H2G ring ->
 *   driver reassembly/validation -> input hub queue) for millisecond budget
 *   evidence, including generation-change rebind detection.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import {
  formatDriverMeta,
  formatDriversIndex,
  guestTargets,
} from "./Build/Plan.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const suffix = process.platform === "win32" ? ".exe" : "";
const compiler = process.env.OBRC ?? path.join(repo, "Compiler/ObrCompiler", `obrc${suffix}`);
assert.ok(fs.existsSync(compiler), `obrc is missing at ${compiler}; build ObrCompiler first`);
const lib = path.join(repo, "Compiler/ObrCompiler/lib");
const includeDirs = [
  lib,
  path.join(repo, "ZerOS-PRO/Hardware/Memory"),
  path.join(repo, "ZerOS-PRO/Hardware/Motherboard"),
  path.join(repo, "Driver/Nic"),
  path.join(repo, "Driver/Time"),
];
fs.mkdirSync(path.join(repo, "dev", "tmp"), { recursive: true });
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "driver-package-"));

function runCompiler(args, expectedStatus = 0) {
  const result = spawnSync(compiler, args, {
    cwd: work,
    encoding: "utf8",
    windowsHide: true,
    timeout: 120000,
  });
  assert.equal(
    result.status,
    expectedStatus,
    `obrc ${args.join(" ")} failed (status ${result.status}):\n${result.stdout}\n${result.stderr}`,
  );
  return result;
}

function compileDriver(source, output, { zbin = true, extra = [] } = {}) {
  const args = [
    source,
    ...(zbin ? ["-zbin", "-driver"] : ["--legacy"]),
    "-pie", "-slot", "0", "-flat",
    ...extra,
    ...includeDirs.flatMap((dir) => ["-I", dir]),
    "-o", output,
  ];
  runCompiler(args);
  assert.ok(fs.existsSync(output), `missing compiled output ${output}`);
  const bytes = fs.readFileSync(output);
  if (zbin) {
    assert.equal(bytes.subarray(0, 4).toString("ascii"), "ZBIN", `${path.basename(output)} must be ZBIN`);
    assert.equal(bytes.readUInt16LE(4), 1, `${path.basename(output)} ZBIN version`);
    assert.equal(bytes.readUInt16LE(6), 3, `${path.basename(output)} must be kind=3 driver`);
  }
  return bytes;
}

/* Load the ZBIN view helper for inspecting kind=3 driver metadata if available. */
async function loadZbinView() {
  const { outputFiles } = await build({
    stdin: {
      contents: `const view = require(${JSON.stringify(path.join(repo, "Compiler/ObrLanguageTools/codecs/zbinView.js"))}); export const parseZbin = view.parseZbin;`,
      resolveDir: path.join(repo, "Toolchain"),
      sourcefile: "driver-package-zbin-view.mjs",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "es2022",
  });
  return await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
}

try {
  /* ---------------------------------------------------------------------- */
  /* 1. Driver metadata format and build-plan metadata.                     */
  /* ---------------------------------------------------------------------- */
  const sampleMeta = {
    module: "sample",
    version: "1.2.3",
    abi: 1,
    matches: [
      { class: "input.synthetic", protocol: "TEST" },
      { class: "input.*", vendor: "*", device: "*" },
    ],
    provides: ["test"],
  };
  const sampleText = formatDriverMeta(sampleMeta);
  assert.equal(sampleText.endsWith("\n"), true, "drvmeta ends with LF");
  assert.equal(sampleText.includes("\r"), false, "drvmeta uses LF only");
  const sampleLines = sampleText.trimEnd().split("\n");
  assert.equal(sampleLines[0], "obr-driver-meta 1");
  assert.deepEqual(sampleLines.slice(1), [
    "module sample",
    "version 1.2.3",
    "abi 1",
    "match class=input.synthetic protocol=TEST",
    "match class=input.* vendor=* device=*",
    "provides test",
  ]);
  assert.throws(() => formatDriverMeta({ ...sampleMeta, matches: [] }), /match/);
  assert.throws(() => formatDriverMeta({ ...sampleMeta, version: "1.0" }), /x\.y\.z/);
  assert.throws(() => formatDriverMeta({ ...sampleMeta, abi: 2 }), /abi/);
  assert.throws(() => formatDriverMeta({ ...sampleMeta, module: "has space" }), /module/);

  const indexText = formatDriversIndex(["mouse.zo.drvmeta", "kbd.zo.drvmeta", "inputdev.zo.drvmeta"]);
  assert.equal(indexText, "inputdev.zo.drvmeta\nkbd.zo.drvmeta\nmouse.zo.drvmeta\n");
  assert.equal(indexText.endsWith("\n"), true);
  assert.equal(indexText.includes("\r"), false);
  assert.throws(() => formatDriversIndex(["../escape.drvmeta"]), /relative filename/);

  const targets = guestTargets(repo);
  const expectedMeta = new Map([
    ["drivers/kbd", { module: "kbd", cls: "input.keyboard", protocol: "ZKP2" }],
    ["drivers/mouse", { module: "mouse", cls: "input.pointer", protocol: "ZPP2" }],
    ["drivers/inputdev", { module: "inputdev", cls: "input.synthetic", protocol: "TEST" }],
  ]);
  const metaNames = [];
  for (const [id, want] of expectedMeta) {
    const target = targets.find((item) => item.id === id);
    assert.ok(target, `missing ${id} target`);
    assert.ok(target.driverMeta, `${id} has driverMeta`);
    assert.equal(target.driverMeta.module, want.module);
    assert.equal(target.driverMeta.abi, 1);
    const match = target.driverMeta.matches.find((item) => item.class === want.cls);
    assert.ok(match, `${id} matches class ${want.cls}`);
    assert.equal(match.protocol, want.protocol, `${id} protocol`);
    assert.equal(target.driverMetaOutput, `${target.output}.drvmeta`);
    const text = formatDriverMeta(target.driverMeta);
    const lines = text.trimEnd().split("\n");
    assert.equal(lines[0], "obr-driver-meta 1");
    assert.ok(lines.includes(`match class=${want.cls} protocol=${want.protocol}`), `${id} match line`);
    assert.ok(lines.some((line) => line.startsWith("provides ")), `${id} provides line`);
    metaNames.push(path.basename(target.driverMetaOutput));
  }
  assert.equal(indexText, formatDriversIndex(metaNames));

  /* Field matching: parsed match lines require every key=value token to hit the
     descriptor field, with `*` globbing, and multiple match lines OR together. */
  const globMatch = (pattern, value) => {
    const source = pattern.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*");
    return new RegExp(`^${source}$`).test(value);
  };
  const matchDescriptor = (text, descriptor) => {
    for (const line of text.trimEnd().split("\n")) {
      if (!line.startsWith("match ")) continue;
      let ok = true;
      for (const token of line.slice(6).split(/\s+/)) {
        const eq = token.indexOf("=");
        assert.ok(eq > 0, `match token ${token}`);
        const key = token.slice(0, eq);
        const pattern = token.slice(eq + 1);
        if (!["class", "protocol", "vendor", "device"].includes(key)) ok = false;
        else if (!globMatch(pattern, descriptor[key] ?? "")) ok = false;
      }
      if (ok) return true;
    }
    return false;
  };
  const descriptor = (cls, protocol) => ({ class: cls, protocol, vendor: "", device: "" });
  const kbdMetaText = formatDriverMeta(targets.find((item) => item.id === "drivers/kbd").driverMeta);
  assert.equal(matchDescriptor(kbdMetaText, descriptor("input.keyboard", "ZKP2")), true);
  assert.equal(matchDescriptor(kbdMetaText, descriptor("input.pointer", "ZPP2")), false);
  assert.equal(
    matchDescriptor(formatDriverMeta(targets.find((item) => item.id === "drivers/mouse").driverMeta), descriptor("input.pointer", "ZPP2")),
    true,
  );
  assert.equal(
    matchDescriptor(formatDriverMeta(targets.find((item) => item.id === "drivers/inputdev").driverMeta), descriptor("input.synthetic", "TEST")),
    true,
  );
  assert.equal(matchDescriptor(sampleText, descriptor("input.keyboard", "ZKP2")), true, "OR match lines");

  /* ---------------------------------------------------------------------- */
  /* 2. obr.drv compile and API surface.                                    */
  /* ---------------------------------------------------------------------- */
  const drvMr = fs.readFileSync(path.join(lib, "obr/drv.mr"), "utf8");
  for (const name of [
    "currentSlot", "currentGeneration", "claim", "release", "recv", "send",
    "inputAttach", "inputSubmit", "inputClose",
  ]) {
    assert.match(drvMr, new RegExp(`deRfun ${name}\\(`), `obr.drv declares ${name}`);
  }
  assert.match(drvMr, /const long ServiceDeviceBus = 170L;/);
  assert.match(drvMr, /const long ServiceInputHub = 171L;/);
  const drvManifest = fs.readFileSync(path.join(lib, "obr/drv.manifest"), "utf8");
  assert.match(drvManifest, /^module obr\.drv$/m);
  assert.match(drvManifest, /^impl drv\.obr$/m);
  assert.match(drvManifest, /^abi 1$/m);

  const apiFixture = path.join(work, "drv-api.obr");
  fs.writeFileSync(apiFixture, `import obr.drv;
import obr.sys.os;
deRfun main(): int {
  long slot = 0L;
  long generation = 0L;
  long bind = obr::drv::currentBinding(slot, generation);
  if (bind != 0L) { return 0; }
  if (obr::drv::currentSlot() < 0L || obr::drv::currentGeneration() < 0L) { return 0; }
  long h = obr::drv::claim(slot, generation, obr::drv::ResourceMailbox);
  if (h <= 0L) { return 0; }
  long got = obr::drv::recv(h, 4096L);
  if (got > 0L) {
    if (obr::drv::inputSubmit(1L, got) == 0L) {
      obr::drv::send(h, got);
    }
  }
  long ep = obr::drv::inputAttach(obr::drv::InputKeyboard, slot, generation);
  if (ep > 0L) {
    obr::drv::inputSubmit(ep, 0L);
    obr::drv::inputClose(ep);
  }
  obr::drv::inputActiveCount(obr::drv::InputKeyboard);
  obr::drv::release(h);
  return 0;
}
`, "utf8");
  const zbinApi = compileDriver(apiFixture, path.join(work, "drv-api.zo"), { zbin: true });
  const zbinView = await loadZbinView();
  const parsed = zbinView.parseZbin(zbinApi);
  assert.equal(parsed.kindName, "driver");
  assert.equal(parsed.kind, 3);
  compileDriver(apiFixture, path.join(work, "drv-api-legacy.zo"), { zbin: false });

  /* ---------------------------------------------------------------------- */
  /* 3. kbd/mouse/inputdev as real .zo drivers.                             */
  /* ---------------------------------------------------------------------- */
  const driverSources = {
    kbd: "Driver/Input/kbd.obr",
    mouse: "Driver/Input/mouse.obr",
    inputdev: "Driver/Input/inputdev.obr",
  };
  for (const [name, rel] of Object.entries(driverSources)) {
    const sourcePath = path.join(repo, rel);
    const source = fs.readFileSync(sourcePath, "utf8");
    assert.match(source, /import obr\.drv;/, `${name} imports obr.drv`);
    for (const retired of ["58L", "59L", "62L", "64L", "72L", "83L"]) {
      assert.equal(
        new RegExp(`obr::os::svc\\(${retired}\\)`).test(source),
        false,
        `${name} must not call retired input service ${retired}`,
      );
    }
    assert.equal(/\bdwell\s*\(\s*(?:[1-9][0-9]{2,}|[2-9][0-9])\s*L\s*\)/.test(source), false, `${name} avoids coarse dwell polling`);
    const zbytes = compileDriver(sourcePath, path.join(work, `${name}.zo`), { zbin: true });
    assert.equal(zbinView.parseZbin(zbytes).kindName, "driver", `${name}.zo kind`);
    compileDriver(sourcePath, path.join(work, `${name}-legacy.zo`), { zbin: false });
  }

  /* ---------------------------------------------------------------------- */
  /* 3b. build-guest custom plan writes drvmeta + sorted drivers.index.      */
  /* ---------------------------------------------------------------------- */
  const buildGuest = path.join(repo, "ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs");
  {
    const outDir = path.join(work, "build-zbin", "drivers");
    const planPath = path.join(work, "plan-zbin.json");
    const kbdTarget = targets.find((item) => item.id === "drivers/kbd");
    fs.writeFileSync(planPath, `${JSON.stringify({
      skipProvision: true,
      skipObsoleteCleanup: true,
      targets: [{
        id: "drivers/kbd",
        driver: true,
        sources: [path.join(repo, "Driver/Input/kbd.obr")],
        includes: includeDirs,
        linkFlags: ["-pie", "-slot", "0", "-flat"],
        output: path.join(outDir, "kbd.zo"),
        driverMeta: kbdTarget.driverMeta,
      }],
    }, null, 2)}\n`, "utf8");
    const built = spawnSync(process.execPath, [buildGuest, "--zbin", "--full", "--jobs", "4"], {
      cwd: work,
      env: { ...process.env, ZEROS_ZBIN_GUEST_PLAN: planPath },
      encoding: "utf8",
      windowsHide: true,
      timeout: 180000,
    });
    assert.equal(
      built.status,
      0,
      `build-guest zbin custom plan failed (${built.status}):\n${built.stdout}\n${built.stderr}`,
    );
    const metaFile = path.join(outDir, "kbd.zo.drvmeta");
    const indexFile = path.join(outDir, "drivers.index");
    assert.ok(fs.existsSync(metaFile), "zbin: kbd.zo.drvmeta written");
    assert.ok(fs.existsSync(indexFile), "zbin: drivers.index written");
    assert.equal(fs.readFileSync(metaFile, "utf8"), formatDriverMeta(kbdTarget.driverMeta));
    assert.equal(fs.readFileSync(indexFile, "utf8"), "kbd.zo.drvmeta\n");
    const image = fs.readFileSync(path.join(outDir, "kbd.zo"));
    assert.equal(image.subarray(0, 4).toString("ascii"), "ZBIN");
    assert.equal(image.readUInt16LE(6), 3);
    /* ZBIN incremental cache stores and restores the .drvmeta sidecar. */
    const cacheDir = path.join(work, "zbin-cache");
    const outputs = [];
    for (const pass of ["miss", "hit"]) {
      const incremental = spawnSync(
        process.execPath,
        [buildGuest, "--zbin", "--incremental", "--jobs", "4", "--cache-dir", cacheDir],
        {
          cwd: work,
          env: { ...process.env, ZEROS_ZBIN_GUEST_PLAN: planPath },
          encoding: "utf8",
          windowsHide: true,
          timeout: 180000,
        },
      );
      assert.equal(
        incremental.status,
        0,
        `build-guest cache ${pass} failed (${incremental.status}):\n${incremental.stdout}\n${incremental.stderr}`,
      );
      assert.equal(fs.readFileSync(metaFile, "utf8"), formatDriverMeta(kbdTarget.driverMeta));
      assert.equal(fs.readFileSync(indexFile, "utf8"), "kbd.zo.drvmeta\n");
      outputs.push(incremental.stdout);
    }
    assert.match(outputs[0], /hits=0 misses=1/, "first incremental build populates cache");
    assert.match(outputs[1], /hits=1 misses=0/, "second incremental build is a cache hit");
  }

  /* ---------------------------------------------------------------------- */
  /* 4. Millisecond path model: DeviceBus mailbox -> parser -> input hub.    */
  /* ---------------------------------------------------------------------- */
  const SLOT_MAILBOX_BYTES = 12288;
  const mailbox = new SharedArrayBuffer(SLOT_MAILBOX_BYTES);
  const mailboxView = new DataView(mailbox);
  const RING_CAPACITY = 4096;
  const RING_DATA = 128;
  /* Aligned contract: H2G occupies +0..+4224 bytes (128-byte header + 4096 data);
     G2H starts at +33792 bits = +4224 bytes, avoiding the old +32768-bit overlap. */
  const G2H_SECOND_BYTES = 4224;
  function ringBase(direction) {
    return direction === "g2h" ? G2H_SECOND_BYTES : 0;
  }
  function ringHeader(direction) {
    const base = ringBase(direction);
    return {
      producer: base + 0,
      consumer: base + 8,
      generation: base + 16,
      overflow: base + 24,
      data: base + RING_DATA,
    };
  }
  const h2g = ringHeader("h2g");
  const g2h = ringHeader("g2h");
  mailboxView.setBigUint64(h2g.generation, 7n, true);
  mailboxView.setBigUint64(g2h.generation, 7n, true);

  let generation = 7n;
  function hostSend(bytes) {
    const producer = mailboxView.getBigUint64(h2g.producer, true);
    const consumer = mailboxView.getBigUint64(h2g.consumer, true);
    assert.ok(producer - consumer + BigInt(bytes.length) <= BigInt(RING_CAPACITY), "ring space");
    const at = Number(producer % BigInt(RING_CAPACITY));
    const first = Math.min(bytes.length, RING_CAPACITY - at);
    new Uint8Array(mailbox, h2g.data + at, first).set(bytes.subarray(0, first));
    if (bytes.length > first) new Uint8Array(mailbox, h2g.data, bytes.length - first).set(bytes.subarray(first));
    mailboxView.setBigUint64(h2g.producer, producer + BigInt(bytes.length), true);
  }
  function guestRecv(maxBytes) {
    const producer = mailboxView.getBigUint64(h2g.producer, true);
    const consumer = mailboxView.getBigUint64(h2g.consumer, true);
    if (mailboxView.getBigUint64(h2g.generation, true) !== generation
      || producer < consumer) return { status: -13, bytes: new Uint8Array(0) };
    const available = Number(producer - consumer);
    if (available === 0) return { status: -11, bytes: new Uint8Array(0) };
    const take = Math.min(maxBytes, available);
    const at = Number(consumer % BigInt(RING_CAPACITY));
    const out = new Uint8Array(take);
    const first = Math.min(take, RING_CAPACITY - at);
    out.set(new Uint8Array(mailbox, h2g.data + at, first), 0);
    if (take > first) out.set(new Uint8Array(mailbox, h2g.data, take - first), first);
    mailboxView.setBigUint64(h2g.consumer, consumer + BigInt(take), true);
    return { status: 0, bytes: out };
  }
  function validUtf8Model(bytes, start, count) {
    let i = start;
    const end = start + count;
    while (i < end) {
      const b0 = bytes[i];
      if (b0 <= 0x7f) i += 1;
      else if (b0 >= 0xc2 && b0 <= 0xdf) {
        if (i + 1 >= end || bytes[i + 1] < 0x80 || bytes[i + 1] > 0xbf) return false;
        i += 2;
      } else if (b0 >= 0xe0 && b0 <= 0xef) {
        if (i + 2 >= end) return false;
        const b1 = bytes[i + 1];
        const b2 = bytes[i + 2];
        if (b1 < 0x80 || b1 > 0xbf || b2 < 0x80 || b2 > 0xbf) return false;
        if (b0 === 0xe0 && b1 < 0xa0) return false;
        if (b0 === 0xed && b1 > 0x9f) return false;
        i += 3;
      } else if (b0 >= 0xf0 && b0 <= 0xf4) {
        if (i + 3 >= end) return false;
        const b1 = bytes[i + 1];
        const b2 = bytes[i + 2];
        const b3 = bytes[i + 3];
        if (b1 < 0x80 || b1 > 0xbf || b2 < 0x80 || b2 > 0xbf || b3 < 0x80 || b3 > 0xbf) return false;
        if (b0 === 0xf0 && b1 < 0x90) return false;
        if (b0 === 0xf4 && b1 > 0x8f) return false;
        i += 4;
      } else return false;
    }
    return true;
  }
  function validateFrame(kind, bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (kind === "keyboard") {
      if (bytes.length < 56) return false;
      const sequence = view.getBigUint64(0, true);
      const time = view.getBigInt64(8, true);
      const seat = view.getBigUint64(16, true);
      const key = view.getBigUint64(24, true);
      const action = view.getBigUint64(32, true);
      const modifiers = view.getBigUint64(40, true);
      const textLength = view.getBigUint64(48, true);
      if (sequence <= 0n || time < 0n || seat <= 0n) return false;
      if (key > 65535n || action < 1n || action > 6n || modifiers > 15n) return false;
      if (textLength > 65536n || BigInt(bytes.length) !== 56n + textLength) return false;
      if (action <= 3n) {
        if (key < 1n || textLength !== 0n) return false;
      } else if (action === 4n || action === 5n) {
        if (action === 5n && textLength < 1n) return false;
        if (textLength > 0n && !validUtf8Model(bytes, 56, Number(textLength))) return false;
      } else if (textLength !== 0n) return false;
      return true;
    }
    if (bytes.length !== 96) return false;
    const sequence = view.getBigUint64(0, true);
    const time = view.getBigInt64(8, true);
    const pointer = view.getBigUint64(16, true);
    const output = view.getBigUint64(24, true);
    const epoch = view.getBigUint64(32, true);
    const buttons = view.getBigUint64(88, true);
    return sequence > 0n && time >= 0n && pointer >= 1n && pointer <= 32n
      && output > 0n && epoch > 0n && buttons < (1n << 63n);
  }

  function keyboardFrame(seq, text = "") {
    const textBytes = Buffer.from(text, "utf8");
    const out = new Uint8Array(56 + textBytes.length);
    const view = new DataView(out.buffer);
    view.setBigUint64(0, BigInt(seq), true);
    view.setBigUint64(8, BigInt(seq), true);
    view.setBigUint64(16, 1n, true);
    view.setBigUint64(24, textBytes.length > 0 ? 0n : 4n, true);
    view.setBigUint64(32, textBytes.length > 0 ? 5n : 1n, true);
    view.setBigUint64(40, 0n, true);
    view.setBigUint64(48, BigInt(textBytes.length), true);
    out.set(textBytes, 56);
    return out;
  }
  function pointerFrame(seq) {
    const out = new Uint8Array(96);
    const view = new DataView(out.buffer);
    view.setBigUint64(0, BigInt(seq), true);
    view.setBigUint64(8, BigInt(seq), true);
    view.setBigUint64(16, 1n, true);
    view.setBigUint64(24, 1n, true);
    view.setBigUint64(32, 1n, true);
    view.setBigInt64(40, 256n, true);
    view.setBigInt64(48, 512n, true);
    view.setBigUint64(88, 1n, true);
    return out;
  }
  let stage = new Uint8Array(0);
  const submitted = [];
  function drainAndValidate(kind) {
    let guard = 0;
    while (guard < 8) {
      guard += 1;
      const result = guestRecv(4096);
      if (result.status !== 0) break;
      const merged = new Uint8Array(stage.length + result.bytes.length);
      merged.set(stage, 0);
      merged.set(result.bytes, stage.length);
      stage = merged;
      if (kind === "keyboard") {
        let offset = 0;
        while (stage.length - offset >= 56) {
          const view = new DataView(stage.buffer, stage.byteOffset + offset, stage.length - offset);
          const textLength = Number(view.getBigUint64(48, true));
          const frameSize = 56 + textLength;
          if (stage.length - offset < frameSize) break;
          const frame = stage.subarray(offset, offset + frameSize);
          if (validateFrame("keyboard", frame)) submitted.push(frame.length);
          offset += frameSize;
        }
        stage = stage.slice(offset);
      } else {
        let offset = 0;
        while (stage.length - offset >= 96) {
          const frame = stage.subarray(offset, offset + 96);
          if (validateFrame("pointer", frame)) submitted.push(frame.length);
          offset += 96;
        }
        stage = stage.slice(offset);
      }
    }
  }

  /* Streaming reassembly: a keyboard frame split across recv calls submits only
     after the complete body arrives; concatenated small frames split in one chunk.
     Small complete frames are submitted immediately without waiting for 4 KiB. */
  {
    const text = "hello 中文";
    const frame = keyboardFrame(1, text);
    submitted.length = 0;
    stage = new Uint8Array(0);
    hostSend(frame.subarray(0, 20));
    drainAndValidate("keyboard");
    assert.equal(submitted.length, 0, "partial header waits");
    hostSend(frame.subarray(20, 56));
    drainAndValidate("keyboard");
    assert.equal(submitted.length, 0, "header without body waits");
    hostSend(frame.subarray(56));
    drainAndValidate("keyboard");
    assert.deepEqual(submitted, [frame.length], "complete keyboard frame submits once");
    submitted.length = 0;
    const p1 = pointerFrame(10);
    const p2 = pointerFrame(11);
    const two = new Uint8Array(192);
    two.set(p1, 0);
    two.set(p2, 96);
    hostSend(two);
    drainAndValidate("pointer");
    assert.deepEqual(submitted, [96, 96], "two pointer frames in one chunk both submit");
    submitted.length = 0;
    const big = keyboardFrame(12, "x".repeat(5000));
    let sent = 0;
    while (sent < big.length) {
      const chunk = Math.min(1000, big.length - sent);
      hostSend(big.subarray(sent, sent + chunk));
      sent += chunk;
      drainAndValidate("keyboard");
      if (sent < big.length) assert.equal(submitted.length, 0, "large frame waits for all chunks");
    }
    assert.deepEqual(submitted, [big.length], "large keyboard frame submits after streaming chunks");
  }

  const samples = [];
  submitted.length = 0;
  stage = new Uint8Array(0);
  const frames = 1500;
  for (let index = 0; index < frames; index += 1) {
    const kind = index % 2 === 0 ? "keyboard" : "pointer";
    const frame = kind === "keyboard"
      ? keyboardFrame(index + 1, index % 3 === 0 ? "ok" : "")
      : pointerFrame(index + 1);
    const started = performance.now();
    hostSend(frame);
    drainAndValidate(kind);
    assert.ok(submitted.length > 0 && submitted[submitted.length - 1] === frame.length, `${kind} frame reached hub`);
    samples.push(performance.now() - started);
  }
  samples.sort((left, right) => left - right);
  const pick = (q) => samples[Math.min(samples.length - 1, Math.floor((samples.length - 1) * q))];
  const p50 = pick(0.5);
  const p99 = pick(0.99);
  const max = samples[samples.length - 1];
  assert.ok(p99 < 1, `mailbox path model p99 ${p99.toFixed(4)} ms must be < 1 ms`);

  /* Generation change is detected on the very next poll and stale data is rejected. */
  hostSend(pointerFrame(9999));
  mailboxView.setBigUint64(h2g.generation, generation + 1n, true);
  const stale = guestRecv(4096);
  assert.equal(stale.status, -13, "generation mismatch returns stale");
  assert.equal(mailboxView.getBigUint64(h2g.producer, true) - mailboxView.getBigUint64(h2g.consumer, true), 96n, "stale read does not consume");

  const sourceDwells = [];
  let backoffLoops = 0;
  for (const rel of ["Compiler/ObrCompiler/lib/obr/drv.obr", ...Object.values(driverSources)]) {
    const text = fs.readFileSync(path.join(repo, rel), "utf8");
    for (const match of text.matchAll(/\bdwell\s*\(\s*(\d+)L\s*\)/g)) sourceDwells.push(Number(match[1]));
    for (const match of text.matchAll(/\bidle\s*>=\s*(\d+)L/g)) {
      assert.ok(Number(match[1]) >= 64, `${rel} idle backoff threshold is not a tight spin`);
      backoffLoops += 1;
    }
    const retry = /\bcurrentSlot\s*\(/.test(text) || /\bcurrentBinding\s*\(/.test(text);
    assert.ok(retry || rel.endsWith("drv.obr"), `${rel} queries binding before use`);
  }
  assert.ok(sourceDwells.every((value) => value <= 1), "driver stack has no coarse >1ms dwell polling");
  assert.ok(backoffLoops >= 5, "drivers use yield + short 1ms idle backoff");

  console.log(
    `driver-package ok: 3 drvmeta entries, obr.drv compiled (zbin+legacy), kbd/mouse/inputdev .zo kind=3, `
    + `streaming reassembly + stale generation checked, no dwell>1ms, `
    + `mailbox path model p50=${p50.toFixed(4)}ms p99=${p99.toFixed(4)}ms max=${max.toFixed(4)}ms over ${frames} frames`,
  );
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
