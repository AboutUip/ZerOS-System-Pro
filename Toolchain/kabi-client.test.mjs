import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
const lib = path.join(repo, "Compiler/ObrCompiler/lib");
const hardware = path.join(repo, "ZerOS-PRO/Hardware");
const obrc = process.env.OBRC ? path.resolve(process.env.OBRC)
  : path.join(repo, "Compiler/ObrCompiler", `obrc${process.platform === "win32" ? ".exe" : ""}`);
const work = fs.mkdtempSync(path.join(process.env.KABI_WORKDIR || os.tmpdir(), "kabi-client-"));
const compilerFlags = process.argv.slice(2);

const { outputFiles } = await build({
  stdin: {
    contents: `export { ZerOS } from "./Native/ZbinRuntime";`,
    resolveDir: path.join(hardware, "Cpu"),
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const bundle = path.join(work, "runtime.mjs");
fs.writeFileSync(bundle, outputFiles[0].contents);
const { ZerOS: { Hardware: { Cpu: { ZbinRuntime } } } } = await import(pathToFileURL(bundle));

function compile(source, output, args = []) {
  const result = spawnSync(obrc, [source,
    "-I", work, "-I", lib, "-I", path.join(hardware, "Memory"), "-I", path.join(hardware, "Motherboard"),
    ...compilerFlags, ...args, "-o", output], { cwd: work, encoding: "utf8", timeout: 120000 });
  assert.equal(result.status, 0, `${obrc}: ${result.error || ""}\n${result.stdout}\n${result.stderr}`);
  const bytes = fs.readFileSync(path.join(work, output));
  assert.equal(bytes.toString("ascii", 0, 4), "ZBIN");
  return bytes;
}

function words(...values) {
  const data = Buffer.alloc(values.length * 8);
  values.forEach((value, index) => data.writeBigUInt64LE(BigInt.asUintN(64, BigInt(value)), index * 8));
  return data;
}

function decode(data) {
  const buffer = Buffer.from(data);
  return Array.from({ length: buffer.length / 8 }, (_, i) => buffer.readBigUInt64LE(8 * i));
}

function counted(data) {
  const bytes = Buffer.from(data);
  return Buffer.concat([words(bytes.length), bytes]);
}

function vectors(memory, table, count) {
  if (count === 0n) {
    assert.equal(table, 0n);
    return [];
  }
  assert.equal(table % 8n, 0n);
  return Array.from({ length: Number(count) }, (_, i) => {
    const [address, bytes] = decode(memory.readRange(table + BigInt(i) * 16n, 16n));
    assert.ok(address > 0n && bytes > 0n);
    return { address, bytes };
  });
}

const startup = 0x71000000n;
const mapping = 0x72000000n;
const printBuffer = 0x73000000n;
const binding = [81n, 13n, 29n];
const initial = Buffer.alloc(4096);
words(1, startup + 64n, 1, startup + 80n, startup + 96n).copy(initial);
words(startup + 120n, 3, startup + 123n, 3, ...binding).copy(initial, 64);
Buffer.from("文K=V").copy(initial, 120);

const utf8 = Buffer.from("é文🙂");
const payload = Buffer.from([0, 1, 2]);
const fixture = (name) => path.join(here, "fixtures", `kabi-client-${name}.obr`);
const jobStage = (path, env, pairs) => counted(Buffer.concat([
  counted(path), counted(counted("文")), counted(env), counted(pairs),
]));
const inheritedJobEnv = counted("K=改🙂");
const jobFirst = jobStage("/文", inheritedJobEnv, words(9, 0));
const jobSecond = jobStage("/b", Buffer.alloc(0), Buffer.alloc(0));
const jobOther = jobStage("/文", Buffer.alloc(0), words(9, 0));
const jobTwo = Buffer.concat([words(0, 0, 0, 2), jobFirst, jobSecond]);
const jobLong = Buffer.concat([words(1, 0, 0, 1), jobStage("/" + "x".repeat(8191), inheritedJobEnv, words(9, 0))]);
const printModule = "obr.sys.print";
const ioModule = "obr.sys.io";
const childPath = counted("/子");
const childArgs = counted(Buffer.concat([counted("child"), counted(""), counted("文🙂")]));
const largeChildArgs = counted(Buffer.concat([counted("child"), counted(""), counted("x".repeat(4096))]));
const largeSpawn = Buffer.concat([childPath, largeChildArgs, words(0), counted(words(9, 6))]);
const fileMeta = words(42, 1, 30, (1n << 64n) - 1n, 420, 8, 7);
const directoryMeta = words(43, 2, 0, 1, 448, 9, 6);
const processPage = Buffer.concat([words(0, 1, 72, 50, 8, 50, 40, 1), counted("child")]);
const cases = [
  { op: 1, out: words(50, 20, 51, 1000, 1001), ov: [40] },
  { op: 18, in: words(0, 0, 262152, 3, 1), out: words(printBuffer), ov: [8], module: printModule },
  { op: 8, in: words(1, 9), body: utf8, out: words(2), ov: [8], module: printModule },
  { op: 8, in: words(1, 7), body: utf8.subarray(2), out: words(7), ov: [8], module: printModule },
  { op: 12, in: words(1) },
  { op: 8, in: words(1, 2), body: Buffer.from("yx"), out: words(2), ov: [8], module: "kabipeer" },
  { op: 7, in: words(0, 5), out: Buffer.concat([words(3), payload]), ov: [8, 5] },
  { op: 7, in: words(0, 0), out: words(0), ov: [8] },
  { op: 5, in: words(3, 8), body: Buffer.from("/文🙂"), out: words(9), ov: [8] },
  { op: 11, in: words(9, 30), out: words(30), ov: [8] },
  { op: 10, in: words(9, 44, 3), body: payload, out: words(1), ov: [8] },
  { op: 10, in: words(9, 45, 2), body: payload.subarray(1), out: words(2), ov: [8] },
  { op: 9, in: words(9, 44, 3), out: Buffer.concat([words(3), payload]), ov: [8, 3] },
  { op: 14, in: words(9), out: words(10), ov: [8] },
  { op: 6, in: words(9) },
  { op: 13, out: words(11, 12), ov: [16] },
  { op: 8, in: words(12, 1), body: Buffer.from([1]), out: words(1), ov: [8] },
  { op: 7, in: words(11, 1), out: Buffer.concat([words(1), Buffer.from([1])]), ov: [8, 1] },
  { op: 8, in: words(12, 1), body: Buffer.from([1]), out: words(1), ov: [8] },
  { op: 18, in: words(0, 0, 16, 3, 1), out: words(mapping), ov: [8] },
  { op: 19, in: words(mapping, 16) },
  { op: 18, in: words(0, 0, 9999, 3, 1), ov: [8], status: 6 },
  { op: 18, in: words(0, 0, 3, 3, 1), out: words(mapping), ov: [8] },
  { op: 9, in: words(10, 44, 3), out: Buffer.concat([words(3), payload]), ov: [8, 3] },
  { op: 19, in: words(mapping, 3) },
  { op: 18, in: words(0, 0, 3, 3, 1), out: words(mapping), ov: [8] },
  { op: 10, in: words(10, 48, 3), body: payload, out: words(3), ov: [8] },
  { op: 19, in: words(mapping, 3) },
  { op: 18, in: words(0, 0, 9999, 3, 1), ov: [8], status: 6 },
  { op: 8, in: words(1, 3), body: payload, out: words(0), ov: [8] },
  { op: 1, ov: [8], status: 11, detail: 40, deadline: 77 },
  { op: 999, status: 2 },
  { op: 1, ov: [8], status: 3 },
  { op: 999, status: 2, badTag: true },
  { op: 999, status: 2, badUsed: true },
  { op: 8, in: words(1, 4), body: Buffer.from("hold"), out: words(1), ov: [8], module: printModule },
  { op: 8, in: words(1, 3), body: Buffer.from("old"), ov: [8], status: 3, module: printModule },
  { op: 8, in: words(1, 3), body: Buffer.from("old"), ov: [8], out: words(3), module: printModule },
  { op: 4, in: words(73), status: 3 },
  { op: 2, in: Buffer.concat([childPath, childArgs, counted(counted("K=改🙂")), counted(words(0, 0, 12, 1, 2, 2))]), out: words(72), ov: [8] },
  { op: 3, in: words(72), out: words(130), ov: [8], pending: true },
  { op: 83, in: words(0, 0), out: words(73, 1, 19), ov: [24] },
  { op: 29, in: words(72, 2) },
  { op: 83, in: words(72, 2), out: words(72, 2, 20), ov: [24] },
  { op: 83, in: words(0, 1), out: words(0, 0, 0), ov: [24] },
  { op: 83, in: words(0, 0), out: words(73, 1, 19), ov: [24] },
  { op: 83, in: words(73, 2), status: 10, ov: [24] },
  { op: 83, in: words(72, 0), out: words(72, 2, 20), ov: [24] },
  { op: 84, in: words(1, 2, 2), out: words(0), ov: [8] },
  { op: 84, in: words(2, 0, 0), out: words(4), ov: [8] },
  { op: 84, in: words(3, 2, 0), out: words(1), ov: [8] },
  { op: 84, in: words(4, 0, 4), out: words(0), ov: [8] },
  { op: 84, in: words(4, 0, 0), out: words(4), ov: [8] },
  { op: 52, in: words(0), out: processPage, ov: [8192] },
  { op: 52, in: words(0), out: processPage, ov: [8192] },
  { op: 2, in: Buffer.concat([childPath, childArgs, words(0), counted(words(9, 6))]), ov: [8], status: 3 },
  { op: 39, in: Buffer.concat([childPath, childArgs, words(0)]), status: 10 },
  { op: 18, in: words(0, 0, largeSpawn.length, 3, 1), ov: [8], status: 6 },
  { op: 18, in: words(0, 0, largeSpawn.length, 3, 1), ov: [8], out: words(mapping) },
  { op: 2, in: largeSpawn, ov: [8], status: 3 },
  { op: 19, in: words(mapping, largeSpawn.length) },
  { op: 90, in: words(-1), body: counted("/文"), ov: [1024],
    out: Buffer.concat([words(42, 1, 30, -5000000, 420, 8, 7, -1000000, 12, 2, 3, 8), counted("标")]) },
  { op: 90, in: words(9), body: counted(""), ov: [1024], status: 11, detail: 1204 },
  { op: 18, in: words(0, 0, 1204, 3, 1), ov: [8], out: words(mapping) },
  { op: 90, in: words(9), body: counted(""), ov: [1204],
    out: Buffer.concat([words(42, 1, 30, -5, 420, 8, 7, -1, -1, 2, 3, 8), counted("x".repeat(1100))]) },
  { op: 19, in: words(mapping, 1204) },
  { op: 90, in: words(9), body: counted(""), ov: [1024], status: 11, detail: 1204 },
  { op: 18, in: words(0, 0, 1204, 3, 1), ov: [8], status: 6 },
  { op: 91, in: words(-1, 24, 0, 0, 0, -3000000, 5000000), body: counted("/文") },
  { op: 92, in: words(9, 1), out: words(0), ov: [8] },
  { op: 93, in: words(9, 1, 3), body: Buffer.from("文"), out: words(24), ov: [8] },
  { op: 93, in: words(-1, 1, 4), body: Buffer.from("/文"), status: 18, ov: [8] },
  { op: 94, in: words(2, 1), body: Buffer.concat([counted("/文"), counted("user.名"), words(2)]),
    tail: Buffer.from([0, 255]), out: words(0), ov: [8] },
  { op: 94, in: words(1, 0), body: Buffer.concat([counted("/文"), counted("user.名"), words(0)]),
    out: counted(Buffer.from([255, 0])), ov: [8, 2] },
  { op: 94, in: words(4, 0), body: Buffer.concat([counted("/文"), counted("user.名"), words(0)]), status: 26, ov: [8] },
  { op: 95, in: words(1), body: Buffer.concat([counted("/文"), counted("")]), out: counted("标"), ov: [1024] },
  { op: 95, in: words(2), body: Buffer.concat([counted("/文"), counted("标")]), status: 31, ov: [8] },
  { op: 95, in: words(1), body: Buffer.concat([counted("/文"), counted("")]), status: 11, detail: 1108, ov: [1024] },
  { op: 18, in: words(0, 0, 1108, 3, 1), out: words(mapping), ov: [8] },
  { op: 95, in: words(1), body: Buffer.concat([counted("/文"), counted("")]), out: counted("x".repeat(1100)), ov: [1108] },
  { op: 19, in: words(mapping, 1108) },
  { op: 18, in: words(0, 0, 1120, 3, 1), out: words(mapping), ov: [8] },
  { op: 95, in: words(2), body: Buffer.concat([counted("/文"), counted("x".repeat(1100))]), status: 1, ov: [8] },
  { op: 19, in: words(mapping, 1120) },
  { op: 96, in: words(1, 0), body: counted(""), out: words(17), ov: [8] },
  { op: 96, in: words(2, 17), body: counted("/文"), out: words(18), ov: [8] },
  { op: 96, in: words(3, 18), body: counted(""), out: words(0), ov: [8] },
  { op: 96, in: words(3, 1), body: counted(""), status: 9, ov: [8] },
  { op: 97, in: words(448), body: Buffer.concat([counted("/文"), counted("标")]) },
  { op: 98, in: words(5, 0, 0), body: Buffer.concat([counted("/文"), counted("/新")]), status: 17 },
  { op: 98, in: words(6, 42, -5), body: Buffer.concat([counted("/文"), counted("/新")]) },
  { op: 30, out: counted("/文"), ov: [8200] },
  { op: 31, in: counted("/另") },
  { op: 15, in: counted("/文"), out: fileMeta, ov: [56] },
  { op: 55, in: words(9), out: directoryMeta, ov: [56] },
  { op: 16, in: words(0, 0), body: counted("/文"), out: Buffer.concat([words(99, 1, 0), fileMeta, counted("一")]), ov: [16384] },
  { op: 16, in: words(99, 1), body: counted("/文"), out: Buffer.concat([words(99, 2, 1), fileMeta, counted("🙂")]), ov: [16384] },
  { op: 17, in: words(99) },
  { op: 16, in: words(0, 0), body: counted("/坏"), out: Buffer.concat([words(100, 1, 1), fileMeta, words(42)]), ov: [16384] },
  { op: 17, in: words(100) },
  { op: 32, in: words(448), body: counted("/文") },
  { op: 33, in: counted("/文") },
  { op: 34, in: counted("/文"), body: counted("/新") },
  { op: 35, in: words(9, 33) },
  { op: 36, in: words(384, 8, 7, 1000), body: counted("/新") },
  { op: 37, in: counted("/新") },
  { op: 56, in: words(23), out: words(18), ov: [8] },
  { op: 41, out: words(55_999_999, (1n << 64n) - 1n), ov: [16] },
  { op: 41, out: words(55_999_999, 0), ov: [16] },
  { op: 41, out: words(100, 0), ov: [16] },
  { op: 24, in: words(101), out: words(101), ov: [8] },
  { op: 45, in: words(80, 24), out: words(24, 25), ov: [16] },
  { op: 46, in: words(25), out: words(80, 24, 7, 50), ov: [32] },
  { op: 47, in: words(25, 80, 24, 0, 50) },
  { op: 48, out: words(50, 50), ov: [16] },
  { op: 49, in: words(72, 0) },
  { op: 28, in: words(25, 5), out: words(1), ov: [8], deadline: 88 },
  { op: 28, in: words(25, 1), ov: [8], deadline: 89, status: 13 },
  { op: 7, in: words(25, 3), ov: [8, 3], deadline: 90, status: 13 },
  { op: 8, in: words(24, 3), body: Buffer.alloc(3), ov: [8], deadline: 91, status: 7 },
  { op: 40, in: words(3), out: Buffer.concat([words(3), payload]), ov: [8, 3] },
  { op: 70, out: words(10, 11, 20, 21), ov: [32] },
  { op: 70, out: words(10, 11, 20, 21), ov: [32] },
  { op: 71, in: words(4), body: counted("/文"), status: 3 },
  { op: 72, in: words(25), out: counted("/dev/文"), ov: [8200] },
  { op: 74, in: words(2), out: words(100), ov: [8] },
  { op: 72, in: words((1n << 64n) - 1n), out: counted("/dev/控制"), ov: [8200] },
  { op: 28, in: words(24, 2, 25, 5), out: words(0, 5), ov: [16], deadline: 90 },
  { op: 28, in: words(24, 2, 25, 5), out: words(1, 0), ov: [16], deadline: 91 },
  { op: 73, in: words(24, 10, 1), out: words(4294967306n), ov: [8] },
  { op: 75, out: words(1048576, 65536), ov: [16] },
  { op: 75, out: words(1048576, 65536), ov: [16] },
  { op: 18, in: words(0, 0, 4096, 3, 1), out: words(mapping), ov: [8] },
  { op: 20, in: words(mapping, 4096, 1) },
  { op: 19, in: words(mapping, 4096) },
  ...Array.from(Buffer.from("文\r\n"), (byte) => ({ op: 7, in: words(0, 1),
    out: Buffer.concat([words(1), Buffer.from([byte])]), ov: [8, 1] })),
  { op: 100, in: Buffer.concat([words(2, 0, 7, 16), jobFirst, jobSecond, ...Array(14).fill(jobOther)]),
    out: words(71, 3, ...Array.from({ length: 16 }, (_, i) => [71 + i, 30 + i]).flat()), ov: [272] },
  { op: 100, in: jobTwo, status: 32, ov: [48] },
  { op: 100, in: jobTwo, status: 33, ov: [48] },
  { op: 100, in: jobTwo, status: 11, detail: 48, ov: [48] },
  { op: 100, in: jobTwo, out: words(71, 3, 71, 4, 72), ov: [48] },
  { op: 100, in: jobTwo, out: words(71, 3, 71, 4, 72, 0), ov: [48] },
  { op: 100, in: jobTwo, status: 2, ov: [48] },
  { op: 18, in: words(0, 0, jobLong.length, 3, 1), out: words(mapping), ov: [8] },
  { op: 100, in: jobLong, out: words(91, 6, 91, 7), ov: [32] },
  { op: 19, in: words(mapping, jobLong.length) },
  { op: 18, in: words(0, 0, jobLong.length, 3, 1), out: words(mapping), ov: [8] },
  { op: 100, in: jobLong, status: 32, ov: [32] },
  { op: 19, in: words(mapping, jobLong.length) },
  { op: 18, in: words(0, 0, jobLong.length, 3, 1), status: 6, ov: [8] },
  { op: 100, in: Buffer.concat([words(0, 0, 0, 1), jobFirst]), out: words(55, 6, 92, 8), ov: [32] },
  { op: 8, in: words(1, 3), body: payload, out: words(3), ov: [8] },
  { op: 999, status: 2, terminalTag: true },
  { op: 8, in: words(1, 3), body: Buffer.from("bye"), ov: [8], out: words(3), module: printModule },
  { op: 4, in: words(74) },
];

function assertDisjoint(readonly, writable) {
  for (const [i, target] of writable.entries()) {
    for (const item of [...readonly, ...writable.slice(0, i)]) {
      assert.ok(item.address + item.bytes <= target.address || target.address + target.bytes <= item.address);
    }
  }
}

try {
  fs.copyFileSync(path.join(here, "fixtures/kabi-client-peer.mr"), path.join(work, "kabipeer.mr"));
  fs.writeFileSync(path.join(work, "kabipeer.manifest"), "module kabipeer\nzdll peer.zdll\n");
  const peer = compile(fixture("library"), "peer.zdll", ["-shared", "--module-name", "kabipeer"]);
  const print = compile(path.join(lib, "obr/sys/print.obr"), `${printModule}.zdll`, ["-shared", "--module-name", printModule]);
  const io = compile(path.join(lib, "obr/sys/io.obr"), `${ioModule}.zdll`, ["-shared", "--module-name", ioModule]);
  const main = compile(fixture("main"), "main.zbin");
  assert.equal(peer.readUInt16LE(6), 2);
  assert.equal(main.readUInt16LE(6), 1);
  const empty = Buffer.alloc(0);
  const evidence = [];
  let count = 0;
  let normalTag = 0n;
  let pending;
  let modules;
  const runtime = new ZbinRuntime({
    extraMappings: [
      { kind: "ram", start: startup, memory: initial, readable: true, writable: false, executable: false },
      { kind: "ram", start: mapping, memory: Buffer.alloc(16384), readable: true, writable: true, executable: false },
      { kind: "ram", start: printBuffer, memory: Buffer.alloc(262152), readable: true, writable: true, executable: false },
    ],
    platform: {
      svc(bytes, sq, core) {
        const [endpoint, generation, queue, tag, op, object, ip, ic, xp, xc, deadline, cq] = decode(bytes);
        const expected = cases[count];
        assert.ok(expected, `unexpected svc op=${op} tag=${tag}`);
        assert.deepEqual([endpoint, generation, queue], binding);
        assert.equal(tag, expected.terminalTag ? (1n << 64n) - 1n : normalTag + 1n);
        assert.equal(decode(core.memory.readRange(core.getRegister(61) + 8n, 8n))[0], tag);
        assert.equal(op, BigInt(expected.op), `svc ${count + 1}; input ${ic ? Buffer.from(core.memory.readRange(ip, 16n)).toString("hex") : "empty"}`);
        assert.equal(object, 0n);
        assert.equal(deadline, BigInt(expected.deadline ?? 0));
        assert.equal(sq % 8n, 0n);
        assert.equal(cq % 8n, 0n);
        const module = modules.find(({ code }) => core.pc >= code.address && core.pc < code.address + code.mappedBytes);
        assert.equal(module?.moduleName, expected.module ?? null, `op ${op}: svc PC 0x${core.pc.toString(16)}`);

        const memory = core.memory;
        const iv = vectors(memory, ip, ic);
        const ov = vectors(memory, xp, xc);
        assertDisjoint([{ address: sq, bytes: 96n }, { address: ip, bytes: ic * 16n },
          { address: xp, bytes: xc * 16n }, ...iv], [{ address: cq, bytes: 64n }, ...ov]);
        const input = iv.map(({ address, bytes: size }) => Buffer.from(memory.readRange(address, size)));
        assert.deepEqual(input, [expected.in, expected.body, expected.tail].filter(Boolean));
        assert.deepEqual(ov.map(({ bytes: size }) => Number(size)), expected.ov ?? []);

        if (expected.pending) {
          if (!pending) {
            pending = { sq, bytes: Buffer.from(bytes) };
            return null;
          }
          assert.equal(sq, pending.sq);
          assert.deepEqual(Buffer.from(bytes), pending.bytes);
        }

        const out = expected.out ?? empty;
        const status = expected.status ?? 0;
        let offset = 0;
        for (const { address, bytes: capacity } of ov) {
          const chunk = out.subarray(offset, offset + Number(capacity));
          if (chunk.length) memory.writeRange(address, BigInt(chunk.length), chunk);
          offset += chunk.length;
        }
        assert.equal(offset, out.length);
        memory.writeRange(cq, 64n, words(endpoint, generation, queue, expected.badTag ? tag - 1n : tag,
          status, expected.badUsed ? 1 : out.length, expected.detail ?? 0, 1000 + count));
        evidence.push({ op: Number(op), tag: tag.toString(), in: iv.map((x) => Number(x.bytes)),
          inputHex: Buffer.concat(input).toString("hex"),
          out: ov.map((x) => Number(x.bytes)), used: out.length, status,
          detail: expected.detail ?? 0, module: expected.module ?? null, pending: !!expected.pending });
        if (!expected.terminalTag) normalTag = tag;
        count += 1;
        return status;
      },
    },
  });
  const installed = runtime.loadExecutable(main, { registers: [0n, startup], libraries: [
    { name: "kabipeer", bytes: peer }, { name: printModule, bytes: print }, { name: ioModule, bytes: io },
  ] });
  modules = installed.modules.map(({ moduleName, plan }) => ({
    moduleName, code: plan.mappings.find((segment) => segment.sectionType === 1),
  }));
  const paused = installed.core.runSlice(1_000_000);
  assert.equal(paused.kind, "service-wait", JSON.stringify(paused, (_, value) => typeof value === "bigint" ? value.toString() : value));
  assert.ok(pending);
  const result = installed.core.runSlice(12_000_000);
  assert.equal(result.kind, "halt", JSON.stringify(result, (_, value) => typeof value === "bigint" ? value.toString() : value));
  assert.equal(count, cases.length, `fixture stopped before its final exit call (r0=${installed.core.getRegister(0)})`);
  if (process.env.KABI_WORKDIR) fs.writeFileSync(path.join(work, "frames.json"), JSON.stringify(evidence, null, 2));
  console.log(`ZBIN executable and shared library: ${count} ZCP3 svc frames verified.`);
} finally {
  if (process.env.KABI_WORKDIR) console.log(`KABI test artifacts: ${work}`);
  else fs.rmSync(work, { recursive: true, force: true });
}
