import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const toolchain = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(toolchain);
const product = path.join(repo, "ZerOS-PRO");
const kernel = path.join(product, "Kernel");
const compiler = path.join(repo, "Compiler/ObrCompiler");
const lib = path.join(compiler, "lib");
const artifacts = process.env.KABI_ENTRY_OUTPUT;
const output = path.resolve(artifacts || os.tmpdir());
fs.mkdirSync(output, { recursive: true });
const work = fs.mkdtempSync(path.join(output, "kabi-entry-"));
if (artifacts) console.log(`KABI entry artifacts: ${work}`);
else process.once("exit", () => fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 }));
const suffix = process.platform === "win32" ? ".exe" : "";
const obrc = process.env.OBRC ?? path.join(compiler, `obrc${suffix}`);
const obrld = process.env.OBRLD ?? path.join(compiler, `obrld${suffix}`);

function run(exe, args) {
  const result = spawnSync(exe, args, { cwd: work, encoding: "utf8", windowsHide: true, timeout: 120_000 });
  assert.equal(result.status, 0, `${path.basename(exe)} ${args[0]}\n${result.error ?? ""}\n${result.stdout}\n${result.stderr}`);
}

const sources = ["Proc/proc", "Exec/spawn", "Sys/service", "Proc/terminals", "Drv/drvman", "Sys/syscall"];
const includes = [lib, path.join(product, "Hardware"), kernel];
for (const root of includes.slice(1)) {
  const paths = new Set(fs.readdirSync(root, { withFileTypes: true, recursive: root === kernel })
    .filter(file => root !== kernel ? file.isDirectory() : file.isFile() && file.name.endsWith(".mr"))
    .map(file => root !== kernel ? path.join(file.parentPath, file.name) : file.parentPath));
  includes.push(...paths);
}
const flags = ["--freestanding", ...includes.flatMap(dir => ["-I", dir])];

test("compile the actual P callers with the current kernel memory mode", () => {
  for (const source of sources) {
    run(obrc, [path.join(kernel, `${source}.obr`), "-c", ...flags, "-o", `${path.basename(source)}.zlo`]);
  }
});

const runtimeBundle = await build({
  stdin: {
    contents: 'export { ZerOS } from "./Native/ZbinRuntime";',
    resolveDir: path.join(product, "Hardware/Cpu"),
    sourcefile: "kabi-entry-runtime.ts",
  },
  bundle: true, write: false, format: "esm", platform: "node", target: "es2022",
});
const { ZerOS } = await import(`data:text/javascript;base64,${Buffer.from(runtimeBundle.outputFiles[0].contents).toString("base64")}`);

const CONTROL = 65536;
const ARGS = 69632;
const ENV = 86016;
const WINDOWS = [262144, 2097152];
const SPAN = 1572864;
const ENTRY_OFFSET = Number(/MachineTaskEntryOffsetBytes = (\d+)L/u.exec(fs.readFileSync(path.join(kernel,'Mm/machine.mr'),'utf8'))[1]);
const MIRROR = 524288;

function textList(items) {
  return Buffer.concat(items.flatMap(value => {
    const text = Buffer.from(value);
    const head = Buffer.alloc(8);
    head.writeBigUInt64LE(BigInt(text.length));
    return [head, text];
  }));
}

function physicalBridge(physical) {
  function byteOffset(offset) {
    assert.ok(offset >= 0n && offset <= BigInt(physical.length));
    return Number(offset);
  }
  return {
    kind: "bridge", start: 0n, length: BigInt(physical.length), readable: true, writable: true,
    read(offset, width) {
      const at = byteOffset(offset);
      return width === 8 ? physical.readBigUInt64LE(at) : BigInt(physical.readUIntLE(at, width));
    },
    write(offset, value, width) {
      const at = byteOffset(offset);
      const word = BigInt.asUintN(width * 8, value);
      if (width === 8) physical.writeBigUInt64LE(word, at);
      else physical.writeUIntLE(Number(word), at, width);
    },
    readBytes(offset, count) {
      const at = byteOffset(offset);
      return physical.slice(at, at + Number(count));
    },
    writeBytes(offset, bytes) { physical.set(bytes, byteOffset(offset)); },
    fillBytes(offset, count, value) {
      const at = byteOffset(offset);
      physical.fill(value, at, at + Number(count));
    },
    moveBytes(from, to, count) {
      const at = byteOffset(from);
      physical.copyWithin(byteOffset(to), at, at + Number(count));
      return true;
    },
  };
}

function runImage(image, physical, operation) {
  const runtime = new ZerOS.Hardware.Cpu.ZbinRuntime({
    addressSpace: { start: 0x10000000000n, end: 0x10100000000n },
    extraMappings: [physicalBridge(physical)],
    platform: {
      platformCall(group, op, args, _core, address) {
        assert.equal(group, 1n);
        if (args.length === 0) assert.equal(address, 0n);
        else assert.ok(address > 0n && address % 8n === 0n);
        return operation(Number(op), args.map(Number));
      },
    },
  });
  const { core } = runtime.loadExecutable(image, { supervisor: true });
  let result;
  for (let i = 0; i < 20; i += 1) {
    result = core.runSlice(1000000);
    if (result.kind !== "yield" && result.kind !== "limit") break;
  }
  assert.equal(result.kind, "halt", result.fault?.message);
  assert.equal(core.getRegister(0), 0n);
}

function execute(image, { mode = 0, args = textList(["p"]), env = Buffer.alloc(0), span = SPAN,
                          two = false, reject = 0, preallocated = 0 } = {}) {
  const physical = Buffer.alloc(4 * 1024 * 1024);
  const u64 = at => Number(physical.readBigUInt64LE(at));
  const store = (at, value) => physical.writeBigUInt64LE(BigInt(value), at);
  store(CONTROL, mode);
  store(CONTROL + 8, args.length);
  store(CONTROL + 16, env.length);
  store(CONTROL + 24, span);
  store(CONTROL + 32, Number(two));
  store(CONTROL + 40, preallocated);
  args.copy(physical, ARGS);
  env.copy(physical, ENV);
  for (const origin of WINDOWS) {
    physical[origin] = 0x6d;
    physical[origin + 600000] = 0x3a;
    physical[origin + ENTRY_OFFSET - 1] = 0x18;
    physical[origin + ENTRY_OFFSET + 40000] = 0x81;
  }

  const calls = [];
  runImage(image, physical, (operation, [target, base, size]) => {
    assert.equal(operation, 47);
    assert.equal(target, 5);
    assert.equal(base, WINDOWS[calls.length] + ENTRY_OFFSET);
    assert.ok(size >= 64 && size < 40000);
    const end = base + size;
    const pairArray = (count, pairs) => {
      if (count === 0) assert.equal(pairs, 0);
      else assert.ok(pairs >= base && pairs + count * 16 <= end);
      return Array.from({ length: count }, (_, index) => {
        const ptr = u64(pairs + index * 16);
        const bytes = u64(pairs + index * 16 + 8);
        assert.ok(ptr >= base && ptr < end && bytes <= end - ptr);
        return physical.toString("utf8", ptr, ptr + bytes);
      });
    };
    const binding = u64(base + 32);
    assert.ok(binding >= base && binding + 24 <= end);
    assert.deepEqual([0, 8, 16].map(offset => u64(binding + offset)), [1, 1, 1]);
    const argv = pairArray(u64(base), u64(base + 8));
    const environ = pairArray(u64(base + 16), u64(base + 24));
    assert.equal(u64(base - ENTRY_OFFSET + MIRROR), 0);
    calls.push({ base, size, argv, env: environ });
    return BigInt(reject);
  });
  assert.equal(u64(CONTROL + 40), preallocated, "entry snapshot must be released");
  for (const origin of WINDOWS) {
    assert.deepEqual([0, 600000, ENTRY_OFFSET - 1, ENTRY_OFFSET + 40000].map(offset => physical[origin + offset]),
      [0x6d, 0x3a, 0x18, 0x81], "entry must not overwrite unrelated window bytes");
  }
  return { calls, physical, status: Number(physical.readBigInt64LE(CONTROL)), allocations: u64(CONTROL + 48),
    commandBytes: u64(CONTROL + 56) };
}

test("compile, link and run the entry builder and exercise platform publication", async t => {
  run(obrc, [path.join(kernel, "Proc/entry.obr"), "-c", ...flags, "-o", "entry.zlo"]);
  run(obrc, [path.join(toolchain, "fixtures/kabi-entry.obr"), "-c", ...flags, "-o", "fixture.zlo"]);
  run(obrc, [path.join(lib, "obr/text/text.obr"), "-c", ...flags, "-o", "text.zlo"]);
  run(obrld, ["fixture.zlo", "entry.zlo", "text.zlo", "-o", "entry-test.zbin"]);
  const image = fs.readFileSync(path.join(work, "entry-test.zbin"));

  await t.test("image metadata retains the executable name independently of argv", () => {
    const source = fs.readFileSync(path.join(kernel, "Proc/proc.obr"), "utf8");
    const start = source.indexOf("struct ProcImage {");
    const end = source.indexOf("class ProcEntry {", start);
    assert.ok(start >= 0 && end > start);
    const fixture = fs.readFileSync(path.join(toolchain, "fixtures/kabi-entry.obr"), "utf8");
    const probe = ["import proc; import vfs; import obr.text.text;", fixture.slice(0, fixture.indexOf("deRfun main(")),
      source.slice(start, end), `deRfun main(): int {
        long image = procImagePrepare(0L, "/demo/application");
        if (image <= 0L || procImageRefs(image) != 1L) { return 1; }
        long held = procImageRetain(image);
        procImageRelease(image);
        if (procImageWriteComm(held, Args) != 11L) { return 2; }
        procImageRelease(held);
        if (fixtureRead(40L) != 0L) { return 3; }
        return 0;
      }`].join("\n");
    fs.writeFileSync(path.join(work, "image-probe.obr"), probe);
    run(obrc, ["image-probe.obr", "-c", ...flags, "-o", "image-probe.zlo"]);
    run(obrld, ["image-probe.zlo", "entry.zlo", "text.zlo", "-o", "image-probe.zbin"]);
    const physical = Buffer.alloc(4 * 1024 * 1024);
    runImage(fs.readFileSync(path.join(work, "image-probe.zbin")), physical, () => assert.fail("unexpected platform request"));
    assert.equal(physical.toString("ascii", ARGS, ARGS + 11), "application");
  });

  await t.test("relocate byte pairs at two origins; preserve argv[0], empty and UTF-8 items", () => {
    const argv = ["run-as", "", "世界🙂", ""];
    const env = ["EMPTY=", "界=a=b", "EMPTY_EXTRA=x"];
    const got = execute(image, { args: textList(argv), env: textList(env), two: true });
    assert.equal(got.status, 0);
    assert.equal(got.commandBytes, Buffer.byteLength(argv.join(" ")));
    assert.deepEqual(got.calls.map(call => [call.argv, call.env]), [[argv, env], [argv, env]]);
    assert.equal(got.calls[1].base - got.calls[0].base, WINDOWS[1] - WINDOWS[0]);
  });

  await t.test("publish configured service arguments without a second copy", () => {
    const service = execute(image, { mode: 2 });
    assert.deepEqual(service.calls[0].argv, ["/os/login", "", "世界"]);
  });

  await t.test("unpack length-prefixed spawn and exec vectors without alignment padding", () => {
    const fields = ["/x3", textList(["call", ""]), textList(["X=界"])];
    const inherit = Buffer.alloc(16);
    inherit.writeBigUInt64LE(0x100000003n);
    inherit.writeBigUInt64LE(2n, 8);
    const input = textList([...fields, inherit]);
    const spawn = execute(image, { mode: 4, args: input });
    assert.equal(spawn.status, 0);
    assert.deepEqual(spawn.calls[0].argv, ["call", ""]);
    assert.deepEqual(spawn.calls[0].env, ["X=界"]);
    assert.deepEqual([96, 104, 112, 120].map(offset => spawn.physical.readBigUInt64LE(CONTROL + offset)),
      [3n, 16n, 0x100000003n, 2n]);
    const exec = execute(image, { mode: 5, args: textList(fields) });
    assert.equal(exec.status, 0);
    assert.deepEqual(exec.calls[0].argv, ["call", ""]);
    assert.deepEqual(exec.calls[0].env, ["X=界"]);
    for (const [mode, args] of [
      [5, textList([...fields, ""])],
      [4, input.subarray(0, -1)], [4, textList(fields)], [4, textList([...fields, "short"])],
      [4, Buffer.concat([input, Buffer.alloc(1)])], [4, Buffer.alloc(32, 255)], [5, input],
    ]) {
      const rejected = execute(image, { mode, args });
      assert.equal(rejected.status, -22);
      assert.deepEqual(rejected.calls, []);
      assert.equal(rejected.allocations, 0);
    }
  });

  await t.test("reject malformed input before publishing and release the snapshot", () => {
    const bad = [
      [{ args: Buffer.alloc(0) }, -22],
      [{ args: textList([""]) }, -22],
      [{ args: textList(["p", Buffer.from([0])]) }, -22],
      [{ args: textList(["p", Buffer.from([0xe0, 0x80, 0x80])]) }, -22],
      [{ args: textList(["p", Buffer.from([0xed, 0xa0, 0x80])]) }, -22],
      [{ args: textList(["p", Buffer.from([0xf4, 0x90, 0x80, 0x80])]) }, -22],
      [{ args: textList(["p", Buffer.from([0xc2]), Buffer.from([0xa2])]) }, -22],
      [{ args: textList(["p", "end"]).subarray(0, -1) }, -22],
      [{ args: Buffer.alloc(8, 255) }, -22],
      [{ args: textList(["p", ...Array(128).fill("")]) }, -7],
      [{ args: textList([Buffer.alloc(8185, 65)]) }, -7],
      [{ env: textList(["X=", "X=second"]) }, -22],
      [{ env: textList(["=value"]) }, -22],
      [{ env: textList(["noeq"]) }, -22],
    ];
    for (const [input, expected] of bad) {
      const got = execute(image, input);
      assert.equal(got.status, expected);
      assert.deepEqual(got.calls, []);
    }
  });

  await t.test("leave no start block or mirror on arena, extent or CPU publication failure", () => {
    for (const [input, status, calls, allocations] of [
      [{ preallocated: 1 }, -12, 0, 0],
      [{ span: ENTRY_OFFSET + 64 }, -7, 0, 1],
      [{ reject: -14, mode: 2 }, -14, 1, 1],
    ]) {
      const got = execute(image, input);
      assert.equal(got.status, status);
      assert.equal(got.calls.length, calls);
      assert.equal(got.allocations, allocations);
      assert.deepEqual(got.physical.subarray(WINDOWS[0] + ENTRY_OFFSET, WINDOWS[0] + ENTRY_OFFSET + 100), Buffer.alloc(100));
      assert.deepEqual(got.physical.subarray(WINDOWS[0] + MIRROR, WINDOWS[0] + MIRROR + 26656), Buffer.alloc(26656));
    }
  });
});

test("exec keeps the old request and window on failure, and only schedules a committed replacement", () => {
  run(obrc, [path.join(kernel, "Exec/exec-launch.obr"), "-c", ...flags, "-o", "exec-launch.zlo"]);
  run(obrc, [path.join(toolchain, "fixtures/kabi-entry-exec.obr"), "-c", ...flags, "-o", "exec-fixture.zlo"]);
  run(obrld, ["exec-fixture.zlo", "exec-launch.zlo", "-o", "exec-test.zbin"]);
  const image = fs.readFileSync(path.join(work, "exec-test.zbin"));
  const oldWindow = 2097152;
  const newWindow = 4194304;
  for (const [failure, expected, calls, reclaimed, released, committed, bound, terminal] of [
    [1, -11, [], 0, 0, 0, oldWindow, 0],
    [2, -8, [40, 41], 0, 9, 0, oldWindow, 0],
    [3, -14, [40, 41], newWindow, 9, 0, oldWindow, 0],
    [0, -1002, [40, 1], 0, 9, 9, newWindow, 10],
  ]) {
    const physical = Buffer.alloc(4 * 1024 * 1024);
    physical.writeBigUInt64LE(BigInt(failure), CONTROL);
    const word = offset => Number(physical.readBigInt64LE(CONTROL + offset));
    const seen = [];
    runImage(image, physical, (operation, args) => {
      seen.push(operation);
      if (operation === 40 || operation === 41) {
        assert.deepEqual(args, [5, 9]);
        assert.equal(word(40), oldWindow);
      } else {
        assert.equal(operation, 1);
        assert.deepEqual(args, [5]);
        assert.equal(word(32), 9, "saved request revoked before first schedule");
        assert.equal(word(56), 10, "new file credentials installed before first schedule");
        assert.equal(word(40), newWindow);
      }
      return 0n;
    });
    assert.deepEqual(seen, calls);
    assert.equal(word(56), failure === 0 ? 10 : 0);
    assert.deepEqual([8, 16, 24, 32, 40, 48].map(word), [expected, reclaimed, released, committed, bound, terminal]);
  }
});
