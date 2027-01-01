import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { counted, processService, stdlibTest, words } from "./stdlib-test-runtime.mjs";

const test = await stdlibTest("kabi-managed-client");
const fixture = fileURLToPath(new URL("./fixtures/kabi-managed-client.obr", import.meta.url));
const empty = Buffer.alloc(0);
const concat = (...parts) => Buffer.concat(parts);
const stage = (path, argv, env, pairs) => concat(counted(path), counted(concat(...argv.map(counted))),
  counted(concat(...env.map(counted))), counted(words(...pairs)));
const launch = (cwd, paths, child) => concat(words(0, cwd, paths.length), ...paths.map(counted), counted(child));
const apiStage = stage("/子", ["文", ""], ["A=🙂"], [9, 2, 9, 0, 9, 1]);
const paths = ["/合成/甲", "/synthetic"];
const shortLaunch = launch(-1, paths, apiStage);
const largeLaunch = launch(-1, [paths[0], "/" + "x".repeat(8191)], apiStage);
const mapping = 0x72000000n;
const scratch = Buffer.alloc(16384, 0x5a);

const jobPath = "/synthetic-child";
const jobStage = stage(jobPath, [jobPath], [], [9, 0, 9, 1, 9, 2]);
const jobLaunch = launch(-1, ["/synthetic-policy"], jobStage);
const clock = () => frame(41, empty, [16], words(1_000_000, 0));
const ioDeadline = 11_000_000;
const stopDeadline = 1_001_000_000;
const close = fd => frame(6, words(fd));
const setup = () => [frame(30, empty, [8200], counted("/synthetic-cwd")), frame(45, words(80, 24), [16], words(8, 9))];
const control = (action, object, deadline, data, status) => frame(102, words(action, object), [16], data, status, deadline);
const probe = (status = 0) => control(0, 0, 0, status ? empty : words(0, 0), status);
const readPty = (room, bytes) => frame(7, words(8, room), [8, room],
  bytes ? counted(bytes) : empty, bytes ? 0 : 13, ioDeadline);

const key = Buffer.from([0, 255, 0]);
const value = Buffer.from([1, 165]);
const record = (action, room, data, status = 0, detail = 0) => frame(103,
  concat(words(action), counted(action ? key : empty), counted(action === 2 ? value : empty)),
  [8 + room], data, status, 0, detail);

function frame(op, input = empty, outputs = [], data = empty, status = 0, deadline = 0, detail = 0) {
  return { op, input, outputs, data, status, deadline: BigInt(deadline), detail };
}

const frames = [
  frame(101, launch(77, paths, apiStage), [24], words(600, 42, 13)),
  frame(101, shortLaunch, [24], words(600, 42, 0)),
  frame(101, shortLaunch, [24], empty, 3),
  frame(18, words(0, 0, largeLaunch.length, 3, 1), [8], words(mapping)),
  frame(101, largeLaunch, [24], words(601, 43, 14)),
  frame(19, words(mapping, largeLaunch.length)),

  probe(), control(1, 600, 0, words(1, 0)), control(1, 42, 0, empty, 9),
  control(2, 600, 120, words(2, 17)), control(3, 600, 121, empty, 13),
  control(3, 600, 122, words(1, 0)), control(3, 600, 123, words(2, 17)), control(3, 600, 124, empty, 10),

  probe(2), probe(),
  ...setup(), frame(101, jobLaunch, [24], empty, 3), close(9), close(8),
  ...setup(), frame(101, jobLaunch, [24], words(701, 51, 16)), close(9), clock(), readPty(8192),
  clock(), frame(8, concat(words(8, 3), Buffer.from("ok\n")), [8], words(3), 0, ioDeadline),
  readPty(8192, Buffer.from([0xe4])), clock(), readPty(8191, Buffer.from([0xb8, 0xad])),
  clock(), readPty(8192, empty), close(8), control(3, 701, ioDeadline, empty, 13),
  clock(), control(3, 701, ioDeadline, words(2, 19)),
  ...setup(), frame(101, jobLaunch, [24], words(702, 52, 17)), close(9), clock(), readPty(8192),
  close(8), clock(), control(2, 702, stopDeadline, words(1, 0)), control(3, 702, stopDeadline, empty, 13),
  clock(), control(2, 702, stopDeadline, words(2, 130)), control(3, 702, stopDeadline, words(2, 130)),
  clock(), ...setup(), frame(101, jobLaunch, [24], words(703, 53, 18)), close(9),
  readPty(8192, Buffer.alloc(8192, 65)), readPty(4096, Buffer.alloc(4096, 66)), readPty(4096, Buffer.from('tail')),
  readPty(4096, empty), close(8), control(3, 703, ioDeadline, words(2, 7)),
  clock(), ...setup(), frame(101, jobLaunch, [24], words(704, 54, 19)), close(9),
  readPty(8192, Buffer.alloc(8192, 67)), readPty(4096, empty), close(8), control(3, 704, ioDeadline, words(2, 0)),
  clock(), ...setup(), frame(101, jobLaunch, [24], words(705, 55, 20)), close(9), readPty(8192),
  close(8), clock(), control(2, 705, stopDeadline, words(1, 0)), control(3, 705, stopDeadline, words(2, 130)),
  clock(), ...setup(), frame(101, jobLaunch, [24], words(706, 56, 21)), close(9), readPty(8192, Buffer.from('recovered')),
  readPty(8183, empty), close(8), control(3, 706, ioDeadline, words(2, 0)),
  clock(), ...setup(), frame(2, jobStage, [8], words(55)), close(9), readPty(8192, Buffer.from("ordinary")),
  readPty(8184, empty), close(8), frame(3, words(55), [8], words(12), 0, ioDeadline),
  ...setup(), frame(2, jobStage, [8], words(56)), close(9), clock(), readPty(8192),
  close(8), clock(), frame(29, words(56, 4)), frame(3, words(56), [8], words(130), 0, stopDeadline),

  record(0, 0, words(0)), record(2, 0, words(0)), record(1, 4, counted(value)),
  record(1, 1, empty, 11, 10), record(1, 0, empty, 11, 10),
  record(1, 8, concat(words(3), value)), record(2, 0, empty, 15),
  record(3, 0, words(0)), record(1, 8, empty, 10), record(1, 8, counted(value)),
  frame(4, words(0)),
];

try {
  const binary = test.compileFile(fixture, "managed-client", { args: process.argv.slice(2) });
  let at = 0;
  const service = processService([], call => {
    if (call.op === 4) assert.equal(call.input.readBigUInt64LE(), 0n, `guest assertion after ${at} Wire frames`);
    const expected = frames[at++];
    assert.ok(expected, `unexpected Wire operation ${call.op}`);
    const fields = { op: expected.op, input: expected.input, outputs: expected.outputs, deadline: expected.deadline };
    assert.deepEqual(call, fields, `Wire frame ${at}: operation ${expected.op}`);
    if (call.op === 19) {
      assert.deepEqual(scratch.subarray(0, largeLaunch.length), Buffer.alloc(largeLaunch.length), "launch frame cleared before unmap");
      assert.equal(scratch[largeLaunch.length], 0x5a, "clearing respects allocation length");
    }
    return expected;
  });
  const submit = service.options.platform.svc;
  let recordBuffers;
  service.options.platform.svc = (envelope, sq, core) => {
    const wire = Buffer.from(envelope);
    const op = wire.readBigUInt64LE(32);
    if (op === 103n && frames[at + 1]?.op === 4) {
      recordBuffers = [48, 64].map(offset => {
        const table = wire.readBigUInt64LE(offset);
        const vector = Buffer.from(core.memory.readRange(table, 16n));
        return [vector.readBigUInt64LE(), vector.readBigUInt64LE(8)];
      });
    }
    if (op === 4n && recordBuffers) {
      for (const [address, size] of recordBuffers) {
        assert.deepEqual(Buffer.from(core.memory.readRange(address, size)), Buffer.alloc(Number(size)),
          "private record scatter/gather scratch cleared after completion");
      }
    }
    return submit(envelope, sq, core);
  };
  service.options.extraMappings.push({ kind: "ram", start: mapping, memory: scratch, readable: true, writable: true });
  assert.equal(test.execute("managed client", binary, service.options, service.load), 0n, `guest assertion after ${at} Wire frames`);
  assert.equal(at, frames.length);
  console.log(`ZCP3 managed job and private record client: ${at} Wire frames verified.`);
} finally {
  fs.rmSync(test.work, { recursive: true, force: true });
}
