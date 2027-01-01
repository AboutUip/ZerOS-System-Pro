import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
const artifacts = process.env.SYSTEM_SERVICES_OUTPUT;
const out = path.resolve(artifacts || os.tmpdir());
const obrc = path.resolve(process.env.OBRC ?? path.join(repo, "Compiler/ObrCompiler",
  process.platform === "win32" ? "obrc.exe" : "obrc"));
fs.mkdirSync(out, { recursive: true });
const work = fs.mkdtempSync(path.join(out, "system-services-"));
if (artifacts) console.log(`System services artifacts: ${work}`);
else process.once("exit", () => fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 }));
const app = (name) => `ZerOS-PRO/Resource/App/${name}/${name}.obr`;
const bin = (name) => `ZerOS-PRO/Resource/Bin/${name}.obr`;
const nicSources = ["Driver/Nic/niclib.obr", "Driver/Nic/nicchannel.obr"];
const gpuDir = "ZerOS-PRO/Resource/App/gpucompute";

const built = await build({
  stdin: { contents: `export { ZerOS } from "./Native/ZbinRuntime";
    export { ZerOS as Gpu } from "../Gpu/Host/GpuQueueDevice";`, resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu") },
  bundle: true, write: false, format: "esm", platform: "node", target: "node20",
});
const runtimeModule = path.join(work, "runtime.mjs");
fs.writeFileSync(runtimeModule, built.outputFiles[0].contents);
const { ZerOS: { Hardware: { Cpu: { ZbinRuntime } } }, Gpu: { Hardware: { Gpu: { GpuQueueDevice } } } }
  = await import(pathToFileURL(runtimeModule));

function compile(name, sources, flags = []) {
  const includes = ["Compiler/ObrCompiler/lib", "ZerOS-PRO/Hardware/Memory", "Driver/Time", "Driver/Nic", gpuDir,
    "ZerOS-PRO/Kernel/Drv", "ZerOS-PRO/Kernel/Mm", "ZerOS-PRO/Kernel/Proc", "ZerOS-PRO/Kernel/Sched"];
  const target = path.join(work, name);
  const args = [...sources.map((source) => path.resolve(repo, source)), ...includes.flatMap((dir) => ["-I", path.join(repo, dir)]),
    ...flags, "-o", target];
  const result = spawnSync(obrc, args, { cwd: work, encoding: "utf8", timeout: 120_000 });
  fs.writeFileSync(`${target}.log`, JSON.stringify({ command: [obrc, ...args], status: result.status,
    stdout: result.stdout, stderr: result.stderr }, null, 2));
  assert.equal(result.status, 0, `${result.error ?? ""}\n${result.stdout}\n${result.stderr}`);
  const image = fs.readFileSync(target);
  assert.equal(image.toString("ascii", 0, 4), "ZBIN");
  assert.equal(image.readUInt16LE(6), flags.includes("-shared") ? 2 : 1);
  return image;
}

let nicLibrary;
function nicModule() {
  nicLibrary ??= compile("nic.zdll", nicSources, ["-shared", "-module-name", "nic"]);
  return { name: "nic", bytes: nicLibrary };
}

function words(...fields) {
  const output = Buffer.alloc(fields.length * 8);
  fields.forEach((value, i) => output.writeBigUInt64LE(BigInt.asUintN(64, BigInt(value)), i * 8));
  return output;
}

function readWords(buffer) {
  return Array.from({ length: buffer.length / 8 }, (_, i) => buffer.readBigUInt64LE(i * 8));
}

function counted(text) {
  const data = Buffer.from(text);
  return Buffer.concat([words(data.length), data]);
}

function collectOutput(input, output, fd) {
  const [handle, size] = readWords(input.subarray(0, 16));
  assert.equal(handle, BigInt(fd));
  assert.equal(size, BigInt(input.length - 16));
  output.push(input.subarray(16));
  return { data: words(size) };
}

function run(name, image, args, perRequest, libraries = []) {
  const start = 0x71000000n;
  const scratch = 0x72000000n;
  const initial = Buffer.alloc(4096);
  const binding = [71n, 81n, 91n];
  words(args.length, start + 64n, 0n, 0n, start + 512n).copy(initial);
  words(...binding).copy(initial, 512);
  let offset = 1024;
  for (const [index, arg] of args.entries()) {
    const bytes = Buffer.from(arg);
    words(start + BigInt(offset), bytes.length).copy(initial, 64 + index * 16);
    bytes.copy(initial, offset);
    offset += bytes.length;
  }
  const frames = [];
  let exit;
  let nextTag = 1n;
  const runtime = new ZbinRuntime({
    extraMappings: [
      { kind: "ram", start, memory: initial, readable: true, writable: false, executable: false },
      { kind: "ram", start: scratch, memory: Buffer.alloc(4096), readable: true, writable: true, executable: false },
    ],
    platform: { svc(bytes, sq, core) {
      const [endpoint, generation, queue, tag, op, object, ip, ic, xp, xc, deadline, cq] = readWords(Buffer.from(bytes));
      assert.deepEqual([endpoint, generation, queue], binding);
      assert.equal(tag, nextTag++);
      assert.equal(object, 0n);
      assert.equal(sq % 8n, 0n);
      const memory = core.memory;
      const vectors = (table, count) => Array.from({ length: Number(count) }, (_, i) =>
        readWords(Buffer.from(memory.readRange(table + BigInt(i * 16), 16n))));
      const input = Buffer.concat(vectors(ip, ic).map(([address, length]) => Buffer.from(memory.readRange(address, length))));
      const output = vectors(xp, xc);
      let result;
      if (op === 4n) {
        assert.equal(input.length, 8);
        exit = Number(input.readBigUInt64LE());
        result = { data: words() };
      } else {
        result = perRequest(Number(op), input, deadline, scratch);
      }
      const status = result.status ?? 0;
      const data = result.data ?? words();
      let done = 0;
      for (const [address, length] of output) {
        const part = data.subarray(done, done + Number(length));
        if (part.length > 0) memory.writeRange(address, BigInt(part.length), part);
        done += part.length;
      }
      assert.equal(done, data.length, `op ${op} result capacity`);
      memory.writeRange(cq, 64n, words(...binding, tag, status, data.length, 0, frames.length));
      frames.push({ op: Number(op), tag: String(tag), deadline: String(deadline), status,
        input: input.toString("hex"), output: data.toString("hex") });
      return status;
    } },
  });
  try {
    const { core } = runtime.loadExecutable(image, { registers: [0n, start], libraries });
    const result = core.runSlice(10_000_000);
    assert.equal(result.kind, "halt", JSON.stringify(result, (_, value) => typeof value === "bigint" ? String(value) : value));
    assert.notEqual(exit, undefined, "main must exit via ZKABI2");
    return { exit, frames };
  } finally {
    fs.writeFileSync(path.join(work, `${name}.json`), JSON.stringify(frames, null, 2));
  }
}

test("time: signed realtime, authorized setclock and TZif POSIX footer through byte I/O", () => {
  const library = compile("time.zdll", ["Driver/Time/time.obr"], ["-shared", "-module-name", "time"]);
  const main = compile("time-check", ["Toolchain/fixtures/system-services-time.obr"]);
  const tz = fs.readFileSync(path.join(repo, "ZerOS-PRO/Resource/TimeZone/zoneinfo/America/New_York"));
  const observed = [];
  let position = 0;
  const { exit } = run("time-check", main, ["time-check"], (op, input, deadline, scratch) => {
    observed.push(op);
    if (op === 41) return { data: words(123, -1) };
    if (op === 76) {
      assert.equal(deadline, 0n);
      const attempts = observed.filter((item) => item === 76).length;
      assert.deepEqual(input, words(attempts === 1 ? -1000000n : 9223372036854000000n));
      return attempts === 1 ? {} : { status: 3 };
    }
    if (op === 5) {
      assert.equal(input.readBigUInt64LE(), 1n);
      assert.equal(Number(input.readBigUInt64LE(8)), input.length - 16);
      assert.equal(input.subarray(16).toString(), "/usr/share/zoneinfo/America/New_York");
      position = 0;
      return { data: words(31) };
    }
    if (op === 55) {
      assert.deepEqual(readWords(input), [31n]);
      return { data: words(5, 1, tz.length, 0, 420, 0, 0) };
    }
    if (op === 18) {
      assert.deepEqual(readWords(input), [0n, 0n, BigInt(tz.length), 3n, 1n]);
      return { data: words(scratch) };
    }
    if (op === 9) {
      const [fd, offset, count] = readWords(input);
      assert.equal(fd, 31n);
      assert.equal(offset, BigInt(position));
      assert.equal(count, BigInt(tz.length - position));
      const chunk = tz.subarray(position, position + 131);
      position += chunk.length;
      return { data: Buffer.concat([words(chunk.length), chunk]) };
    }
    if (op === 6) {
      assert.deepEqual(readWords(input), [31n]);
      assert.equal(position, tz.length);
      return {};
    }
    assert.equal(op, 19);
    assert.deepEqual(readWords(input), [scratch, BigInt(tz.length)]);
    return {};
  }, [{ name: "time", bytes: library }]);
  assert.equal(exit, 0);
  assert.equal(observed.filter((op) => op === 76).length, 2, "unrepresentable timestamps do not issue requests");
  assert.equal(observed.filter((op) => op === 5).length, 2, "traversal is rejected before open");
  assert.equal(observed.filter((op) => op === 19).length, 2, "short abbreviation buffer releases the mapping");
});

test("service: paginated list, detailed status and all control actions", () => {
  const image = compile("service", [bin("service")]);
  const record = (name, state) => Buffer.concat([counted(name), words(1, state, 42, 1, 2, 3, 4, 5, 6)]);
  const page = (cursor, end, ...entries) => ({ data: Buffer.concat([words(cursor, end), ...entries]) });
  function check(label, args, expected, fd, handle, checkOutput) {
    const output = [];
    const { exit, frames } = run(`service-${label}`, image, ["service", ...args], (op, input, deadline) => {
      assert.equal(deadline, 0n);
      return op === 8 ? collectOutput(input, output, fd) : handle(op, input);
    });
    assert.equal(exit, expected);
    checkOutput(Buffer.concat(output).toString());
    return frames.filter(({ op }) => op === 78 || op === 79);
  }
  let pageNumber = 0;
  const cursor = 0x8000000000000010n;
  check("list", [], 0, 1, (op, data) => {
    assert.equal(op, 78);
    assert.deepEqual(data, words(pageNumber === 0 ? 0n : cursor, 0n));
    return pageNumber++ === 0 ? page(cursor, 0, record("first", 1)) : page(0, 1, record("task@seat", 2));
  }, (text) => assert.equal(text, "NAME STATE ENABLED PID CONSOLE\nfirst running yes 42 1\ntask@seat failed yes 42 1\n"));
  assert.equal(pageNumber, 2);
  check("status", ["status", "seat"], 0, 1, (op, data) => {
    assert.equal(op, 78);
    assert.deepEqual(data, Buffer.concat([words(0), counted("seat")]));
    return page(0, 1, record("seat", 1));
  }, (text) => assert.match(text, /name: seat\nstate: running\n.*restart: always\nrestarts: 3\nlast-exit: 4\nuid: 5\ngid: 6\n/su));
  for (const [index, action] of ["start", "stop", "restart", "enable", "disable", "reload"].entries()) {
    const reload = action === "reload";
    check(action, reload ? [action] : [action, "seat"], 0, 1, (op, data) => {
      assert.equal(op, 79);
      assert.deepEqual(data, Buffer.concat([words(index + 1), counted(reload ? "" : "seat")]));
      return {};
    }, (text) => assert.equal(text, reload ? "configuration reloaded\n" : `seat: ${action}\n`));
  }
  check("denied", ["stop", "seat"], 1, 2, (op) => {
    assert.equal(op, 79);
    return { status: 3 };
  }, (text) => assert.equal(text, "service: permission denied\n"));
  check("malformed", ["status", "seat"], 1, 2, (op) => {
    assert.equal(op, 78);
    return page(0, 1, record("seat", 1).subarray(0, -1));
  }, (text) => assert.match(text, /invalid service record/u));
  const stale = [];
  const staleRun = run("service-stale", image, ["service", "list"], (op, data) => {
    if (op === 8) return collectOutput(data, stale, data.readBigUInt64LE());
    assert.equal(op, 78);
    if (data.readBigUInt64LE() === 0n) return page(cursor, 0, record("first", 1));
    assert.deepEqual(data, words(cursor, 0));
    return { status: 9 };
  });
  assert.equal(staleRun.exit, 1);
  assert.match(Buffer.concat(stale).toString(), /service list changed; retry the command/u);
  const invalid = check("invalid-name", ["start", "a/b"], 1, 2, (op) => assert.fail(`unexpected service op ${op}`),
    (text) => assert.equal(text, "service: invalid service name\n"));
  assert.deepEqual(invalid, []);
});

test("drv: queries instance records, sends typed mutations with deadlines, rejects bad inputs", () => {
  const pathLibrary = compile("obr.fs.path.zdll", ["Compiler/ObrCompiler/lib/obr/fs/path.obr"],
    ["-shared", "-module-name", "obr.fs.path"]);
  const libraries = [{ name: "obr.fs.path", bytes: pathLibrary }];
  const image = compile("drv", [bin("drv")]);
  const instance = 0x8000000000000002n;
  const route = "/drivers/新.zo";
  const record = (id, state) => Buffer.concat([words(id, id === 0n ? 0 : 5, id === 0n ? 0 : 40, state), counted("gpu"), counted(route)]);
  for (const [args, want, status] of [
    [["list"], `instance ${instance} generation 5 pid 40 running gpu ${route}\n`, 0],
    [["count"], "count 1\n", 0],
    [["info", route], `instance 0 generation 0 pid 0 inactive gpu ${route}\n`, 0],
    [["info", "/missing"], "drv: driver not found\n", 10],
  ]) {
    const output = [];
    const { exit } = run(`drv-query-${args.join("-").replace(/[^a-z]/g, "")}`, image, ["drv", ...args], (op, data, deadline) => {
      if (op === 8) return collectOutput(data, output, status === 0 ? 1 : 2);
      assert.equal(op, 80);
      assert.equal(deadline, 0n);
      assert.deepEqual(data, Buffer.concat([words(0), counted(args[1] ?? "")]));
      if (status !== 0) return { status };
      return { data: Buffer.concat([words(0, 1), args[0] === "info" ? record(0n, 0) : record(instance, 1)]) };
    }, libraries);
    assert.equal(exit, status === 0 ? 0 : 1);
    assert.equal(Buffer.concat(output).toString(), want);
  }
  for (const [args, action, target, level, driverPath, status] of [
    [["load", route], 1, 0n, 0, route, 0],
    [["stop", String(instance)], 2, instance, 0, "", 0],
    [["term", String(instance)], 2, instance, 0, "", 0],
    [["restart", String(instance), route], 3, instance, 0, route, 0],
    [["rollback", String(instance)], 4, instance, 1, "", 0],
    [["rollback", String(instance), "5"], 4, instance, 5, "", 13],
    [["stop", "1"], 2, 1n, 0, "", 3],
  ]) {
    const output = [];
    const { exit, frames } = run(`drv-${args[0]}-${status}`, image, ["drv", ...args], (op, data, deadline) => {
      if (op === 8) return collectOutput(data, output, status === 0 ? 1 : 2);
      if (op === 41) return { data: words(42, 0) };
      assert.equal(op, 81);
      assert.equal(deadline, 6_000_000_042n);
      assert.deepEqual(data, Buffer.concat([words(action, target, level), counted(driverPath)]));
      if (status !== 0) return { status };
      return { data: words(action === 2 ? 0n : instance) };
    }, libraries);
    assert.equal(exit, status === 0 ? 0 : 1);
    assert.deepEqual(frames.map(({ op }) => op), [41, 81, 8, 4]);
    const want = status === 13 ? "drv: rollback timed out\n" : status === 3 ? "drv: permission denied\n"
      : `${action === 2 ? "stopped " : ""}instance ${instance}\n`;
    assert.equal(Buffer.concat(output).toString(), want);
  }
  const output = [];
  const { exit, frames } = run("drv-invalid", image, ["drv", "stop", "18446744073709551616"], (op, data) => {
    assert.equal(op, 8);
    return collectOutput(data, output, 2);
  }, libraries);
  assert.equal(exit, 1);
  assert.deepEqual(frames.map(({ op }) => op), [8, 4]);
  assert.equal(Buffer.concat(output).toString(), "drv: invalid instance\n");

  const resolved = [];
  const relative = run("drv-relative", image, ["drv", "-C", "/drivers", "load", "./old/../新.zo"], (op, data) => {
    if (op === 31) {
      assert.deepEqual(data, counted("/drivers"));
      return {};
    }
    if (op === 30) return { data: counted("/drivers") };
    if (op === 41) return { data: words(12, 0) };
    if (op === 80 || op === 81) {
      assert.equal(op, 81);
      assert.deepEqual(data, Buffer.concat([words(1, 0, 0), counted(route)]));
      return { data: words(9) };
    }
    assert.equal(op, 8);
    return collectOutput(data, resolved, 1);
  }, libraries);
  assert.equal(relative.exit, 0);
  assert.equal(Buffer.concat(resolved).toString(), "instance 9\n");
});

test("matrixrain: bounded animation, key exit and terminal restoration", () => {
  const main = compile("matrixrain", [app("matrixrain")]);
  for (const keys of [false, true]) {
    let terminalFlags = 7n;
    const writes = [];
    const sleeps = [];
    let keyReads = 0;
    const { exit } = run(`matrixrain-${keys ? "key" : "count"}`, main,
      keys ? ["matrixrain", "100", "key"] : ["matrixrain", "2"], (op, input, deadline) => {
        if (op === 46) return { data: words(12, 8, terminalFlags, 19) };
        if (op === 47) {
          const [fd, cols, rows, flags, group] = readWords(input);
          assert.deepEqual([fd, cols, rows, group], [0n, 12n, 8n, 19n]);
          terminalFlags = flags;
          return {};
        }
        if (op === 40) return { data: words(8, 7) };
        if (op === 41) return { data: words(50_000_000, 0) };
        if (op === 24) {
          const [until] = readWords(input);
          sleeps.push(until);
          return { data: words(until) };
        }
        if (op === 7) {
          assert.equal(terminalFlags, 0n);
          assert.deepEqual(readWords(input), [0n, 64n]);
          assert.equal(deadline, 66_666_667n);
          keyReads++;
          return { data: Buffer.concat([words(1), Buffer.from("q")]) };
        }
        assert.equal(op, 8);
        const [fd, count] = readWords(input.subarray(0, 16));
        assert.equal(fd, 1n);
        assert.equal(Number(count), input.length - 16);
        writes.push(input.subarray(16));
        return { data: words(count) };
      });
    assert.equal(exit, 0);
    const vt = Buffer.concat(writes).toString();
    assert.ok(vt.startsWith("\x1b[?1049h\x1b[?25l"));
    assert.match(vt, /\x1b\[\d+;\d+H\x1b\[38;2;240;255;240m[!-Z]/u);
    assert.ok(vt.endsWith("\x1b[0m\x1b[?7h\x1b[?25h\x1b[?1049l"));
    assert.equal(terminalFlags, 7n);
    assert.equal(keyReads, keys ? 1 : 0);
    assert.deepEqual(sleeps, keys ? [] : [66_666_667n]);
  }
});

test("NIC: authorized byte frames are transmitted and read back via the ZNC2 client", () => {
  const library = nicModule();
  const main = compile("nic", [app("nic")]);
  const fd = 0x140000001n;
  const frame = Buffer.from("ffffffffffff02000000000108004e494331", "hex");
  for (const corrupt of [false, true]) {
    let reply = words();
    const outgoing = [];
    const requests = [];
    const { exit } = run(`nic-${corrupt ? "mismatch" : "loopback"}`, main, ["nic"], (op, input) => {
      if (op === 41) return { data: words(1_000_000, 0) };
      if (op === 28) {
        assert.deepEqual(readWords(input), [fd, 5n]);
        assert.ok(reply.length > 0);
        return { data: words(1) };
      }
      if (op === 22) {
        assert.deepEqual(readWords(input), [6n, 3n]);
        return { data: words(fd) };
      }
      if (op === 6) {
        assert.deepEqual(readWords(input), [fd]);
        return {};
      }
      const [handle, length] = readWords(input.subarray(0, 16));
      if (op === 7) {
        assert.equal(handle, fd);
        const data = reply.subarray(0, Number(length));
        assert.ok(data.length > 0);
        reply = reply.subarray(data.length);
        return { data: Buffer.concat([words(data.length), data]) };
      }
      assert.equal(op, 8);
      const data = input.subarray(16);
      assert.equal(Number(length), data.length);
      if (handle !== fd) {
        assert.equal(handle, corrupt ? 2n : 1n);
        outgoing.push(data);
      } else {
        assert.equal(reply.length, 0);
        const request = data.readBigUInt64LE();
        requests.push(request);
        if (request === 256n) {
          assert.deepEqual(data, Buffer.concat([words(256, 1, 1), Buffer.from("loopback")]));
          reply = words(0, 0, 1, 1, 1514, 0x020000000001n, 0);
        } else if (request === 5n) {
          assert.deepEqual(data, Buffer.concat([words(5, 1, 26, 18), frame]));
          reply = words(0, 1);
        } else {
          assert.deepEqual(data, words(6, 1, 72, 500));
          const echo = Buffer.from(frame);
          if (corrupt) echo[echo.length - 1] ^= 1;
          reply = Buffer.concat([words(0, 26, 18), echo]);
        }
      }
      return { data: words(length) };
    }, [library]);
    assert.equal(exit, corrupt ? 1 : 0);
    assert.deepEqual(requests, [256n, 5n, 6n]);
    assert.equal(Buffer.concat(outgoing).toString(), corrupt ? "nic loopback failed\n" : "nic self-check ok\n");
  }
});

test("UDP echo: real guest ARP and UDP over a scripted frame channel", () => {
  const library = nicModule();
  const main = compile("netecho", [app("netecho")]);
  const link = 0x140000001n;
  const config = Buffer.from("wire=virtual\nip=10.0.0.2\ngateway=10.0.0.1\n");
  const arp = Buffer.from("020000000001020000000002080600010800060400020200000000020a0000010200000000010a000002", "hex");
  // UDP/7, valid IPv4 checksum, optional IPv4 UDP checksum omitted.
  const udp = Buffer.from("02000000000102000000000208004500002300010000401166c70a0000010a00000200070007000f00006e65746563686f", "hex");
  for (const mode of ["echo", "arp-silent", "udp-silent"]) {
    let reply = words();
    let ether = [];
    const frames = [];
    const output = [];
    let nowMs = 1000n;
    const { exit } = run(`netecho-${mode}`, main, ["netecho"], (op, input) => {
      if (op === 5) {
        assert.deepEqual(input, Buffer.concat([words(1, 17), Buffer.from("/etc/network.conf")]));
        return { data: words(3) };
      }
      if (op === 6) {
        assert.deepEqual(readWords(input), [3n]);
        return {};
      }
      if (op === 41) return { data: words(nowMs * 1_000_000n, 0) };
      if (op === 28) {
        assert.deepEqual(readWords(input), [link, 5n]);
        assert.ok(reply.length > 0);
        return { data: words(1) };
      }
      if (op === 22) {
        assert.deepEqual(readWords(input), [6n, 3n]);
        return { data: words(link) };
      }
      const [fd, count] = readWords(input.subarray(0, 16));
      if (op === 7) {
        if (fd === 3n) return { data: Buffer.concat([words(config.length), config]) };
        assert.equal(fd, link);
        const chunk = reply.subarray(0, Number(count));
        assert.ok(chunk.length > 0);
        reply = reply.subarray(chunk.length);
        return { data: Buffer.concat([words(chunk.length), chunk]) };
      }
      assert.equal(op, 8);
      const data = input.subarray(16);
      assert.equal(BigInt(data.length), count);
      if (fd !== link) {
        assert.equal(fd, mode === "echo" ? 1n : 2n);
        output.push(data);
      } else {
        assert.equal(reply.length, 0);
        const operation = data.readBigUInt64LE();
        if (operation === 256n) {
          assert.deepEqual(data, Buffer.concat([words(256, 1, 1), Buffer.from("virtual")]));
          nowMs += 30n;
          reply = words(0, 2, 1, 1, 1500, 0x020000000001n, 0);
        } else if (operation === 5n) {
          const [queue, batch, bytes] = readWords(data.subarray(8, 32));
          assert.deepEqual([queue, batch, bytes], [1n, 68n, 60n]);
          const request = data.subarray(32);
          frames.push(request);
          ether.push(request.readUInt16BE(12) === 0x0806 ? arp : udp);
          reply = words(0, 1);
        } else {
          assert.equal(operation, 6n);
          const [queue, , wait] = readWords(data.subarray(8));
          assert.equal(queue, 1n);
          assert.ok(wait > 0n && nowMs + wait <= 1500n);
          const frame = ether.shift();
          assert.ok(frame);
          if (mode === "arp-silent" || (mode === "udp-silent" && frame === udp)) {
            nowMs += wait;
            reply = words(7);
          } else {
            nowMs += 40n;
            reply = Buffer.concat([words(0, frame.length + 8, frame.length), frame]);
          }
        }
      }
      return { data: words(count) };
    }, [library]);
    assert.equal(exit, mode === "echo" ? 0 : 4);
    assert.equal(Buffer.concat(output).toString(), {
      echo: "netecho ok 7\n", "arp-silent": "netecho: send failed 4\n", "udp-silent": "netecho: recv failed 4\n",
    }[mode]);
    assert.deepEqual(frames[0].subarray(0, 42), Buffer.from("ffffffffffff020000000001080600010800060400010200000000010a0000020000000000000a000001", "hex"));
    if (mode === "arp-silent") {
      assert.equal(frames.length, 3);
      assert.ok(frames.every((frame) => frame.equals(frames[0])));
      assert.ok(nowMs >= 1490n && nowMs <= 1500n);
    } else {
      assert.equal(frames.length, 2);
      assert.deepEqual(frames[1].subarray(26, 40), Buffer.from("0a0000020a00000100070007000f", "hex"));
      assert.equal(frames[1].subarray(42, 49).toString(), "netecho");
      if (mode === "udp-silent") assert.equal(nowMs, 1500n);
    }
  }
});

function gpuHardware() {
  const scheduled = [];
  let ns = 100n;
  let notifications = 0;
  const device = new GpuQueueDevice({ nowNs: () => ns, notify: () => notifications++, schedule: (job) => scheduled.push(job) });
  const tick = () => {
    const step = scheduled.shift();
    assert.ok(step, "expected device work");
    ns++;
    step();
  };
  return { device, tick, drain: () => { while (scheduled.length) tick(); }, notifications: () => notifications, time: () => ns };
}

test("GPU device: credit, snapshot, asynchronous fence, isolation, and release", () => {
  const { device, tick, drain, notifications, time } = gpuHardware();
  assert.equal(device.open(1n), 0);
  assert.equal(device.open(2n), 0);
  assert.equal(device.open(1n), -22);
  const request = words(1, 4);
  assert.equal(device.submit(1n, request), 0);
  request.fill(0);
  assert.equal(device.receive(1n, 65536), -11);
  assert.equal(device.submit(1n, words(8)), -11);
  assert.equal(device.submit(2n, words(1, 4)), 0);
  tick();
  assert.equal(notifications(), 1);
  assert.equal(device.receive(1n, 8), -34);
  assert.equal(device.submit(1n, words(8)), -11);
  const [firstStatus, first] = readWords(Buffer.from(device.receive(1n, 65536)));
  assert.equal(firstStatus, 0n);
  assert.equal(device.receive(2n, 65536), -11);
  tick();
  const [secondStatus, second] = readWords(Buffer.from(device.receive(2n, 65536)));
  assert.equal(secondStatus, 0n);
  assert.notEqual(first, second);

  function transfer(key, ...fields) {
    assert.equal(device.submit(key, words(...fields)), 0);
    drain();
    return readWords(Buffer.from(device.receive(key, 65536)));
  }
  assert.notEqual(transfer(2n, 4, first, 0, 4)[0], 0n);
  assert.deepEqual(transfer(2n, 9), [2n]);
  assert.deepEqual(transfer(2n, 1, 4, 123), [1n]);
  assert.deepEqual(transfer(2n, 4, second, 0, 65521), [1n]);
  const [allocated, dst] = transfer(1n, 1, 4);
  assert.equal(allocated, 0n);
  assert.deepEqual(transfer(1n, 3, first, 0, 8, 0), [1n]);
  const upload = Buffer.concat([words(3, first, 0, 4), Buffer.from([7, 0, 0, 0])]);
  assert.equal(device.submit(1n, upload), 0);
  drain();
  assert.deepEqual(readWords(Buffer.from(device.receive(1n, 65536))), [0n, 4n]);
  // Reduce a single u32. The receipt precedes execution, and a following
  // wait cannot overtake the queued batch on this binding.
  assert.equal(device.submit(1n, words(5, 48, 9, 4, dst, first, 1, 3)), 0);
  tick();
  const [batchStatus, fence] = readWords(Buffer.from(device.receive(1n, 65536)));
  assert.equal(batchStatus, 0n);
  assert.equal(device.submit(1n, words(6, fence)), 0);
  tick();
  const completed = time();
  assert.equal(device.receive(1n, 65536), -11);
  tick();
  assert.deepEqual(readWords(Buffer.from(device.receive(1n, 65536))), [0n, completed]);
  assert.equal(device.submit(1n, words(4, dst, 0, 4)), 0);
  drain();
  assert.deepEqual(Buffer.from(device.receive(1n, 65536)), Buffer.concat([words(0, 4), Buffer.from([7, 0, 0, 0])]));
  assert.deepEqual(transfer(1n, 7, dst), [0n]);
  assert.deepEqual(transfer(1n, 8).slice(0, 3), [0n, 4n, 4n]);
  assert.equal(device.submit(1n, words(1, 4)), 0);
  assert.equal(device.close(1n), 0);
  drain();
  assert.equal(device.receive(1n, 65536), -9);
  assert.equal(device.open(3n), 0);
  assert.deepEqual(transfer(3n, 8), [0n, 0n, 0n, 0n, 0n]);
  assert.notEqual(transfer(3n, 4, first, 0, 4)[0], 0n);
  device.reset();
  assert.equal(device.receive(2n, 65536), -9);
  assert.equal(device.open(1n), 0);
});

test("GPU kernel bindings: protected owner, split stream, credit and revoke", () => {
  const fixture = path.join(work, "gpu-kernel-probe.obr");
  fs.writeFileSync(fixture, `
import gpuqueue;
import memory;
import proc;
import park;
import obr.sys.os;

const long WakeupWitness = 68111168L;
deRfun procState(long pid): long { return pid >= 10L && pid <= 13L ? 1L : 0L; }
deRfun procIsRestrictedDriver(long pid): long { return pid == 12L ? 1L : 0L; }
deRfun procCap(long pid, long bit): long { return pid != 13L && bit == CapDevGpu ? 1L : 0L; }
deRfun parkDeviceChanged(): void { memory::store64(memory::load64(WakeupWitness) + 1L, WakeupWitness); }

deRfun main(): int {
  if (gpuChannelOpen(9L, 3L) != -13L || gpuChannelOpen(12L, 3L) != -13L || gpuChannelOpen(13L, 3L) != -13L
      || gpuChannelOpen(10L, 1L) != -13L) return 1;
  long fd = gpuChannelOpen(10L, 3L);
  long other = gpuChannelOpen(11L, 3L);
  if (fd != 0x140000002L || other != 0x240000002L || gpuChannelOpen(10L, 3L) != -16L) return 2;
  long address = 68111112L;
  long base = address;
  memory::store64(1L, base); memory::store64(4L, base + 8L);
  if (gpuChannelReady(10L, fd, 7L) != 2L || gpuChannelRead(10L, fd, address, 4L) != -11L) return 3;
  if (gpuChannelWrite(11L, fd, address, 16L) != -9L || gpuChannelReady(11L, fd, 7L) != 4L) return 4;
  if (gpuChannelWrite(10L, fd, address, 16L) != 16L || gpuChannelWrite(10L, fd, address, 16L) != -11L) return 5;
  if (gpuChannelReady(10L, fd, 7L) != 0L || gpuChannelRead(10L, fd, address, 16L) != -11L) return 6;
  memory::store64(-1L, base); memory::store64(-1L, base + 8L); memory::store64(-1L, base + 16L);
  obr::os::dwell(1L);
  if (gpuChannelReady(10L, fd, 7L) != 1L || gpuChannelWrite(10L, fd, address, 16L) != -11L) return 7;
  if (gpuChannelRead(10L, fd, address, 3L) != 3L || gpuChannelReady(10L, fd, 7L) != 1L) return 8;
  if (gpuChannelRead(10L, fd, address + 3L, 21L) != 13L || gpuChannelReady(10L, fd, 7L) != 2L) return 9;
  long handle = memory::load64(base + 8L);
  if (memory::load64(base) != 0L || handle != 0x100000001L || memory::load64(base + 16L) != -1L) return 10;
  memory::store64(4L, base); memory::store64(handle, base + 8L);
  memory::store64(0L, base + 16L); memory::store64(4L, base + 24L);
  if (gpuChannelWrite(11L, other, address, 32L) != 32L) return 11;
  obr::os::dwell(1L);
  if (gpuChannelRead(11L, other, address, 16L) != 8L || memory::load64(base) == 0L) return 12;
  memory::store64(8L, base);
  if (gpuChannelWrite(10L, fd, address, 8L) != 8L || gpuChannelRevoke(10L) != 0L) return 13;
  if (gpuChannelReady(10L, fd, 7L) != 4L || gpuChannelRead(10L, fd, address, 8L) != -9L) return 14;
  if (gpuChannelClose(11L, other) != 0L) return 15;
  long fresh = gpuChannelOpen(10L, 3L);
  if (fresh != 0x340000002L || gpuChannelClose(10L, fresh) != 0L) return 16;
  return 0;
}
`);
  const image = compile("gpu-kernel-probe", [fixture, "ZerOS-PRO/Kernel/Drv/gpuqueue.obr", "ZerOS-PRO/Kernel/Mm/arena.obr"],
    ["--freestanding"]);
  const { device, tick } = gpuHardware();
  const trace = [];
  const arena = Buffer.alloc(2 * 65536 + 64);
  const base = 67980040n;
  const offset = (byteAddr) => Number(byteAddr - base);
  const runtime = new ZbinRuntime({
    extraMappings: [{ kind: "bridge", start: base, length: BigInt(arena.length), readable: true, writable: true,
      read: (offset, width) => width === 8 ? arena.readBigUInt64LE(Number(offset)) : BigInt(arena.readUIntLE(Number(offset), width)),
      write: (offset, value, width) => width === 8 ? arena.writeBigUInt64LE(value, Number(offset)) : arena.writeUIntLE(Number(value), Number(offset), width),
      readBytes: (offset, bytes) => arena.slice(Number(offset), Number(offset + bytes)),
      writeBytes: (offset, data) => arena.set(data, Number(offset)),
      moveBytes: (from, to, bytes) => { arena.copyWithin(Number(to), Number(from), Number(from + bytes)); return true; },
    }],
    platform: { platformCall(group, operation, args) {
      assert.equal(group, 1n);
      if (operation === 33n) {
        assert.deepEqual(args, [1n]);
        tick();
        return 0;
      }
      assert.deepEqual([operation, args.length], [50n, 4], "GPU I/O must use OS 50");
      const [op, binding, address, count] = args;
      trace.push([Number(op), Number(binding), Number(count)]);
      if (op === 1n) return device.open(binding);
      if (op === 2n) return device.submit(binding, arena.subarray(offset(address), offset(address + count)));
      if (op === 3n) {
        const bytes = device.receive(binding, Number(count));
        if (typeof bytes === "number") return bytes;
        arena.set(bytes, offset(address));
        return bytes.length;
      }
      assert.equal(op, 4n);
      return device.close(binding);
    } },
  });
  const { core } = runtime.loadExecutable(image, { supervisor: true });
  const result = core.runSlice(1_000_000);
  fs.writeFileSync(path.join(work, "gpu-kernel-transfer.json"), JSON.stringify(trace, null, 2));
  assert.equal(result.kind, "halt", `${result.fault?.message ?? ""} at ${result.fault?.address ?? "?"}`);
  assert.equal(core.getRegister(0), 0n, JSON.stringify(trace));
  assert.equal(trace.filter(([op]) => op === 2).length, 3);
  assert.equal(arena.readBigUInt64LE(offset(68111168n)), 5n);
});

test("GPU apps: endpoint 9 executes full ZGP2 batches and verifies actual readback", () => {
  for (const name of ["gpucompute", "gpudraw"]) {
    const main = compile(name, [app(name), `${gpuDir}/gpuchannel.obr`]);
    const fd = 0x140000002n;
    const binding = 1n;
    const { device, drain } = gpuHardware();
    const output = [];
    let reply = words();
    const { exit } = run(name, main, [name], (op, request) => {
      if (op === 22) {
        assert.deepEqual(readWords(request), [9n, 3n]);
        assert.equal(device.open(binding), 0);
        return { data: words(fd) };
      }
      if (op === 6) {
        assert.deepEqual(readWords(request), [fd]);
        assert.equal(reply.length, 0);
        assert.equal(device.close(binding), 0);
        return {};
      }
      const [handle, count] = readWords(request.subarray(0, 16));
      if (handle !== fd) {
        assert.equal(op, 8);
        return collectOutput(request, output, 1);
      }
      if (op === 7) {
        if (reply.length === 0) {
          drain();
          reply = Buffer.from(device.receive(binding, 65536));
        }
        const part = reply.subarray(0, Number(count));
        assert.ok(part.length > 0);
        reply = reply.subarray(part.length);
        return { data: Buffer.concat([words(part.length), part]) };
      }
      assert.equal(op, 8);
      assert.equal(reply.length, 0);
      const data = request.subarray(16);
      assert.equal(BigInt(data.length), count);
      assert.equal(device.submit(binding, data), 0);
      return { data: words(count) };
    });
    assert.equal(exit, 0);
    assert.match(Buffer.concat(output).toString(), new RegExp(`^${name} ok `, "u"));
    assert.equal(device.receive(binding, 65536), -9);

    const deniedOutput = [];
    const denied = run(`${name}-denied`, main, [name], (op, input) => {
      if (op === 8) return collectOutput(input, deniedOutput, 2);
      assert.equal(op, 22);
      assert.deepEqual(readWords(input), [9n, 3n]);
      return { status: 3 };
    });
    assert.equal(denied.exit, 1);
    assert.deepEqual(denied.frames.map(({ op }) => op), [22, 8, 4]);
    assert.match(Buffer.concat(deniedOutput).toString(), /^gpu(?:compute|draw) fail device/u);
  }
});
