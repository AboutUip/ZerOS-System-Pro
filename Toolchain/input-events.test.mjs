import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
const require = createRequire(import.meta.url);
const { build } = require("esbuild");
const { parseZbin } = require(path.join(repo, "Compiler/ObrLanguageTools/codecs/zbinView.js"));
const ext = process.platform === "win32" ? ".exe" : "";
const c = path.join(repo, "Compiler/ObrCompiler");
const obrc = path.resolve(process.env.OBRC || path.join(c, `obrc${ext}`));
const obrld = path.resolve(process.env.OBRLD || path.join(path.dirname(obrc), `obrld${ext}`));
const lib = path.join(repo, "Compiler/ObrCompiler/lib");
const preferred = path.join(os.tmpdir(), "opencode");
const work = fs.mkdtempSync(path.join(fs.existsSync(preferred) ? preferred : os.tmpdir(), "input-events-"));

function tool(executable, args) {
  const result = spawnSync(executable, args, { cwd: work, encoding: "utf8", windowsHide: true, timeout: 120_000 });
  assert.equal(result.status, 0, `${executable} ${args.join(" ")}\n${result.error ?? ""}\n${result.stdout}\n${result.stderr}`);
}

function words(...values) {
  const buf = Buffer.alloc(values.length * 8);
  values.forEach((value, index) => buf.writeBigUInt64LE(BigInt.asUintN(64, BigInt(value)), index * 8));
  return buf;
}

function record(kind, epoch, source, payload = Buffer.alloc(0)) {
  return Buffer.concat([words(kind, epoch, source, payload.length), payload]);
}

function keyboard(epoch, source, seq, hid, action, mods, text = Buffer.alloc(0)) {
  return record(1, epoch, source, Buffer.concat([words(seq, 90, 3, hid, action, mods, text.length), text]));
}

const epoch = 0x8000_0000_0000_0001n; // unsigned comparison across the sign boundary
const source = 41n;
// Device bindings are opaque. No dependency on a kernel slot or generation layout.
const fd = 0x2_0000_001bn;
const commit = Buffer.from("é中🙂"); // 9 bytes; the following record is unaligned
const firstBatch = Buffer.concat([
  record(3, epoch, 0),
  keyboard(epoch, source, 1, 6, 1, 3),
  keyboard(epoch, source, 2, 6, 3, 3),
  keyboard(epoch, source, 3, 6, 2, 3),
  keyboard(epoch, source, 4, 0, 5, 0, commit),
  record(2, epoch, 92, words(1, 90, 2, 3, 4, -5, 7, -0x8000_0000_0000_0000n, 10, -256, 256, 0x8000_0000_0000_0001n)),
  record(5, epoch, source),
  keyboard(epoch, source, 5, 89, 1, 0),
  record(4, epoch + 1n, 0),
  keyboard(epoch, source, 6, 4, 1, 0),
  keyboard(epoch + 1n, source, 7, 4, 1, 0),
  record(3, epoch, 0),
  record(3, epoch + 1n, 0),
  keyboard(epoch + 1n, source, 8, 0, 4, 0, Buffer.from("候")),
  keyboard(epoch + 1n, source, 9, 0, 6, 0),
  keyboard(epoch + 2n, source, 10, 4, 1, 0),
]);
const maxCommit = Buffer.alloc(65536, 0x61);
Buffer.from("🙂").copy(maxCommit, maxCommit.length - 4);
const maxBatch = keyboard(epoch + 2n, source, 12, 0, 5, 0, maxCommit);
const badUtf8 = keyboard(epoch + 2n, source, 20, 0, 5, 0, Buffer.from([0xed, 0xa0, 0x80]));
const readAddress = 0x7200_0001n;
const capacity = 65624;
assert.equal(maxBatch.length, capacity);
const responses = [
  { op: 22, input: words(4, 1), caps: [8], status: 3 },
  { op: 22, input: words(4, 1), caps: [8] }, // short success is a bad reply
  { op: 22, input: words(4, 1), caps: [8], out: words(0) }, // zero is not a binding
  { op: 22, input: words(4, 1), caps: [8], out: words(fd) },
  { op: 7, input: words(fd, capacity), caps: [8, capacity], batch: firstBatch },
  { op: 7, input: words(fd, capacity), caps: [8, capacity], batch: record(3, epoch + 2n, 0) },
  { op: 7, input: words(fd, 32), caps: [8, 32], status: 1 }, // head record is larger than the requested read
  { op: 7, input: words(fd, capacity), caps: [8, capacity], batch: maxBatch },
  { op: 7, input: words(fd, capacity), caps: [8, capacity], batch: Buffer.alloc(0) },
  { op: 7, input: words(fd, capacity), caps: [8, capacity], batch: badUtf8 },
  { op: 7, input: words(fd, capacity), caps: [8, capacity], batch: keyboard(epoch + 2n, source, 21, 4, 1, 0).subarray(0, 45) },
  { op: 7, input: words(fd, capacity), caps: [8, capacity], status: 9 },
  { op: 6, input: words(fd), caps: [] },
];

function imageImports(image) {
  return image.symbols.filter(({ bindingName }) => bindingName === "import")
    .map(({ moduleName, name }) => `${moduleName}:${name}`).sort();
}

try {
  const include = ["-I", lib, "-I", path.join(repo, "ZerOS-PRO/Hardware/Memory"), "-I", path.join(repo, "ZerOS-PRO/Hardware/Motherboard")];
  const modules = ["obr/input", "obr/input/layout", "obr/keymap", "obr/term/key"];
  const libraries = modules.map((module) => {
    const name = module.replaceAll("/", ".");
    const output = path.join(work, `${name}.zdll`);
    tool(obrc, [path.join(lib, `${module}.obr`), ...include, "-shared", "--module-name", name, "-o", output]);
    const bytes = fs.readFileSync(output);
    const image = parseZbin(bytes);
    assert.equal(image.kind, 2);
    assert.deepEqual(imageImports(image), []);
    assert.ok(image.symbols.some((s) => s.bindingName === "export"));
    if (name === "obr.input") {
      assert.ok(image.symbols.some((s) => s.name === "obr_abi_request" && s.bindingName === "local"));
      assert.ok(image.symbols.some(s => s.bindingName === "export" && s.name === "obr_input_handle"));
    }
    if (name === "obr.input.layout") assert.ok(!image.sections.some((section) => section.name === "DATA"));
    return { name, bytes };
  });
  const fixture = path.join(here, "fixtures/input-events-probe.obr");
  const object = path.join(work, "probe.zlo");
  const linked = path.join(work, "linked.zbin");
  const full = path.join(work, "full.zbin");
  tool(obrc, [fixture, ...include, "-c", "-o", object]);
  tool(obrld, [object, "--entry", "main", ...libraries.flatMap(({ name }) => ["--dynamic-module", name]), "-o", linked]);
  tool(obrc, [fixture, ...include, "-o", full]);
  const bytes = fs.readFileSync(full);
  const main = parseZbin(bytes);
  assert.equal(main.kind, 1);
  assert.deepEqual(imageImports(main), imageImports(parseZbin(fs.readFileSync(linked))));
  assert.deepEqual([...new Set(main.symbols.filter((s) => s.bindingName === "import").map((s) => s.moduleName))].sort(),
    libraries.map(({ name }) => name).sort());
  assert.ok(!main.symbols.some((s) => s.bindingName !== "import" && /^obr_(input|keymap|term_key)_/.test(s.name)));

  const { outputFiles } = await build({
    stdin: { contents: 'export { ZerOS } from "./ZerOS-PRO/Hardware/Cpu/Native/ZbinRuntime.ts";', resolveDir: repo },
    bundle: true, write: false, platform: "node", format: "esm", target: "node22",
  });
  const { ZerOS } = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
  const Runtime = ZerOS.Hardware.Cpu.ZbinRuntime;
  assert.throws(() => new Runtime().loadExecutable(bytes, { libraries: libraries.slice(1) }), /import|missing|module|dependency/i);
  for (const program of [bytes, fs.readFileSync(linked)]) {
    const startup = 0x7100_0000n;
    const binding = [91n, 12n, 17n];
    const startupData = Buffer.alloc(4096);
    words(0, 0, 0, 0, startup + 64n).copy(startupData);
    words(...binding).copy(startupData, 64);
    const readMemory = Buffer.alloc(17 * 4096, 0xcc);
    let index = 0;
    let exitCode;
    let inputCode;
    const runtime = new Runtime({
      extraMappings: [
        { kind: "ram", start: startup, memory: startupData, readable: true, writable: false, executable: false },
        { kind: "ram", start: readAddress - 1n, memory: readMemory, readable: true, writable: true, executable: false },
      ],
      platform: {
        svc(bytes, sq, core) {
          const envelope = Buffer.from(bytes);
          const [endpoint, generation, queue, tag, op, object, ip, ic, xp, xc, deadline, cq] = Array.from(
            { length: 12 }, (_, i) => envelope.readBigUInt64LE(i * 8));
          assert.deepEqual([endpoint, generation, queue], binding);
          assert.deepEqual([tag, object, ic, deadline], [BigInt(index + 1), 0n, 1n, 0n]);
          assert.equal(sq % 8n, 0n);
          const vec = (table, i) => {
            const data = Buffer.from(core.memory.readRange(table + BigInt(i) * 16n, 16n));
            return [data.readBigUInt64LE(0), data.readBigUInt64LE(8)];
          };
          const [addr, length] = vec(ip, 0);
          const fromInput = core.pc >= inputCode.address && core.pc < inputCode.address + inputCode.mappedBytes;
          if (op === 4n) {
            assert.ok(!fromInput && exitCode === undefined);
            assert.deepEqual([length, xc], [8n, 0n]);
            exitCode = Buffer.from(core.memory.readRange(addr, length)).readBigUInt64LE();
            core.memory.writeRange(cq, 64n, words(endpoint, generation, queue, tag, 0, 0, 0, index));
            return 0;
          }
          assert.ok(fromInput, "device SVC originates in obr.input, not main");
          const expected = responses[index];
          assert.ok(expected, `unexpected svc ${op}`);
          assert.equal(op, BigInt(expected.op));
          assert.deepEqual(Buffer.from(core.memory.readRange(addr, length)), expected.input);
          const ov = Array.from({ length: Number(xc) }, (_, i) => vec(xp, i));
          assert.deepEqual(ov.map(([, capacity]) => Number(capacity)), expected.caps);
          if (expected.op === 7) assert.equal(ov[1][0], readAddress);
          const pieces = expected.batch ? [words(expected.batch.length), expected.batch] : (expected.out ? [expected.out] : []);
          let used = 0;
          pieces.forEach((piece, i) => {
            if (piece.length) core.memory.writeRange(ov[i][0], BigInt(piece.length), piece);
            used += piece.length;
          });
          const status = expected.status ?? 0;
          core.memory.writeRange(cq, 64n, words(endpoint, generation, queue, tag, status, used, 0, index));
          index += 1;
          return status;
        },
      },
    });
    const { core, modules: installed } = runtime.loadExecutable(program, { registers: [0n, startup], libraries });
    const inputMappings = installed.find((item) => item.moduleName === "obr.input")?.plan.mappings;
    inputCode = inputMappings?.find((mapping) => mapping.sectionType === 1);
    assert.ok(inputCode, "obr.input loaded as its own executable segment");
    const inputData = inputMappings.find((mapping) => mapping.sectionType === 3);
    const idleData = inputData ? Buffer.from(core.memory.readRange(inputData.address, inputData.mappedBytes)) : null;
    let result;
    for (let i = 0; i < 64; i += 1) {
      result = core.runSlice(1_000_000);
      if (result.kind !== "limit" && result.kind !== "yield") break;
    }
    assert.equal(result.kind, "halt", JSON.stringify(result, (_, v) => typeof v === "bigint" ? String(v) : v));
    assert.equal(core.getRegister(0), 0n, "Obr fixture assertion number");
    assert.equal(exitCode, 0n, "default ZCP3 entry exited using the same U tag stream");
    assert.equal(index, responses.length);
    assert.equal(core.memory.readRange(readAddress - 1n, 1n)[0], 0xcc);
    assert.equal(core.memory.readRange(readAddress + BigInt(capacity), 1n)[0], 0xcc);
    if (inputData) assert.deepEqual(Buffer.from(core.memory.readRange(inputData.address, inputData.mappedBytes)), idleData,
      "device I/O and decoding must not write library DATA or advance any compiler-generated heap");
  }
  console.log(`input-events: four kind=2 modules, both dynamic link paths, ${responses.length} ZCP3 SVC frames each, focus, unaligned records, 64 KiB commit, HID→keymap→Kitty OK`);
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
}
