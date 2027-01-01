import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { counted, processService, stdlibTest, words } from "./stdlib-test-runtime.mjs";

const test = await stdlibTest("kabi-query-sdk");
const fixture = fileURLToPath(new URL("./fixtures/kabi-query-sdk.obr", import.meta.url));
const allocationExample = fileURLToPath(new URL("../Compiler/ObrCompiler/examples/brk-at.obr", import.meta.url));
const empty = Buffer.alloc(0);
const frame = (op, input, outputs, data = empty, status = 0) => ({ op, input, outputs, data, status });
const volume = (data = words(4096, 65536, 512, 17), status) => frame(104, empty, [32], data, status);
const blocks = (path, data, status) => frame(105, counted(`/合成/${path}`), [8], data, status);
const sample = (index, data) => frame(106, words(index), [48], data);
const entry = (table, index, data, status) => frame(107, words(table, index), [64], data, status);
const count = (total) => words(total, 0, 0, 0, 0, 0, 0, 0);
const limit = (resource, action, soft, hard, data, status) => frame(108, words(resource, action, soft, hard), [16], data, status);
const affinity = (tid, action, mask, data, status) => frame(109, words(tid, action, mask), [8], data, status);
const audit = () => entry(1, 258, words(260, 258, 41, 12, 0, 0, -8, 0));
const session = () => entry(2, 0, words(1, 42, 33, 11, 61, 1, 111, 0));
const wtmp = () => entry(3, 4, words(5, 42, 33, 11, 1, 12345, 4, 0));
const stopped = () => sample(1, words(42, 11, 33, 3, -1, 0));
const frames = [
  volume(), volume(), volume(), volume(), volume(words(4096, 65536, 768, 55)),
  volume(words(1n << 62n, 1n << 62n, 512, 17)),
  volume(empty, 14), volume(words(4096, 65536, 17, 512)),
  blocks("sparse", words(8)), blocks("empty", words(0)), blocks("missing", empty, 10), blocks("device", empty, 2),
  sample(0, words(42, 11, 33, 1, 4, 17)), stopped(), stopped(), stopped(),
  entry(1, -1, count(260)), audit(), audit(), audit(), audit(), entry(1, 0, empty, 9),
  entry(2, -1, count(1)), session(), session(), session(), entry(2, 1, empty, 10),
  entry(3, -1, empty, 3), wtmp(), wtmp(), entry(3, -1, words(5, 0, 0, 0, 0, 0, 0, 1)),
  limit(7, 0, 0, 0, words(80, 128)), limit(7, 0, 0, 0, words(80, 128)), limit(7, 1, 70, 100, words(70, 100)),
  limit(7, 1, 90, 101, empty, 3), limit(6, 0, 0, 0, empty, 2),
  affinity(0, 0, 0, words(12)), affinity(7, 0, 0, words(8)), affinity(7, 1, 8, words(8)),
  affinity(91, 0, 0, empty, 10), affinity(0, 1, 8, empty, 8), frame(4, words(0), []),
];

function execute(label, image, frames, extra = []) {
  let at = 0;
  const peer = processService([], ({ op, input, outputs, deadline }) => {
    if (op === 4) assert.equal(input.readBigUInt64LE(), 0n, `${label}: guest assertion after ${at} frames`);
    const expected = frames[at++];
    assert.ok(expected, `${label}: unexpected operation ${op}`);
    assert.deepEqual([op, input, outputs, deadline], [expected.op, expected.input, expected.outputs, 0n], `${label}: frame ${at}`);
    return expected;
  });
  peer.options.extraMappings.push(...extra);
  assert.equal(test.execute(label, image, peer.options, peer.load), 0n);
  assert.equal(at, frames.length);
}

try {
  execute("query SDK", test.compileFile(fixture, "query-sdk"), frames);
  const address = 0x72000000n;
  const bytes = Buffer.alloc(32);
  execute("anonymous allocation example", test.compileFile(allocationExample, "anonymous-example"), [
    frame(18, words(0, 0, 32, 3, 1), [8], words(address)), frame(19, words(address, 32), []), frame(4, words(0), []),
  ], [{ kind: "ram", start: address, memory: bytes, readable: true, writable: true }]);
  assert.equal(bytes[31], 42);
  console.log(`ZCP3 query SDK: ${frames.length} Wire frames plus anonymous allocation example passed.`);
} finally {
  fs.rmSync(test.work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
