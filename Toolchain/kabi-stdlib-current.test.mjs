import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { counted, processService, stdlibTest, words } from "./stdlib-test-runtime.mjs";

const test = await stdlibTest("kabi-stdlib-current");
const fixture = fileURLToPath(new URL("./fixtures/kabi-stdlib-current.obr", import.meta.url));
const empty = Buffer.alloc(0);
const join = (...parts) => Buffer.concat(parts);
const frame = (op, input, outputs, data = empty, status = 0) => ({ op, input, outputs, data, status });
const wait = (data, status) => frame(83, words(0, 1), [24], data, status);
const page = (cursor, data, status) => frame(52, words(cursor), [8192], data, status);
const first = join(words(65, 0, 11, 0, 0, 11, 11, 1), counted("根"));
const last = join(words(0, 1, 42, 11, 3, 11, 11, 1), counted("子"));
const spawn = name => join(counted(name), counted(join(counted("合成"), counted(""))), words(0), counted(words(0, 0, 1, 1, 2, 2)));
const meta = join(words(42, 1, 10, 0, 420, 3, 3, -1, 2_900_000_000, 8, 2, 9), counted(""));
const metadata = () => frame(90, join(words(-1), counted("/合成")), [1024], meta);
const rename = join(words(5, 0, 0), counted("/合成"), counted("/目标"));
const tty = () => frame(46, words(9), [32], words(80, 24, 7, 11));
const checkedRemove = (path, status = 0, flags = 2, object = 0, modified = 0) =>
  frame(110, join(words(flags, object, modified), counted(path)), [], empty, status);

const frames = [
  wait(words(42, 1, 0)), wait(words(0, 0, 0)), wait(words(43, 1, 7)),
  wait(words(0, 0, 0)), wait(empty, 10), wait(empty, 3),
  frame(83, words(0, 0), [24], words(50, 1, 130)),
  frame(83, words(0, 0), [24], empty, 10), frame(83, words(0, 0), [24], words(51, 2, 19)),
  frame(83, words(0, 0), [24], words(0, 0, 0)),
  frame(84, words(3, 2, 0), [8], words(1)), frame(84, words(3, 2, 0), [8], words(1)),
  frame(2, spawn("/synthetic-child"), [8], words(51)), frame(3, words(51), [8], words(19)),
  frame(2, spawn("/synthetic-missing"), [8], empty, 10),
  page(0, first), page(65, last), frame(106, words(1), [48], words(42, 11, 3, 1, -1, 0)),
  frame(106, words(0), [48], words(11, 0, 0, 1, 4, 0)), frame(106, words(0), [48], words(11, 0, 0, 1, 4, 0)),
  frame(106, words(2), [48], empty, 10), frame(106, words(0), [48], empty, 9), frame(106, words(0), [48], empty, 2),
  metadata(), metadata(), metadata(), metadata(), frame(98, rename, []), frame(98, rename, [], empty, 17),
  frame(105, counted("/合成"), [8], empty, 2),
  checkedRemove("/合成", 18), checkedRemove("/空目录"), checkedRemove("/空目录", 10),
  checkedRemove("/非空", 20), checkedRemove("/受保护", 31), checkedRemove("/不支持", 2),
  checkedRemove("/文件", 0, 13, 642, -15), checkedRemove("/文件", 9, 6, 643),
  checkedRemove("/文件", 19, 1), checkedRemove(("/" + "x".repeat(255)).repeat(32)),
  tty(), tty(), tty(), frame(47, words(9, 100, 30, 7, 11), []), frame(4, words(0), []),
];

function run(label, source, expectedFrames, args = [], libraries = []) {
  const image = test.compileFile(source, label);
  let at = 0;
  const peer = processService(args, ({ op, input, outputs, deadline }) => {
    if (op === 4) assert.equal(input.readBigUInt64LE(), 0n, `guest assertion after ${at} frames`);
    const expected = expectedFrames[at++];
    assert.ok(expected, `unexpected operation ${op}`);
    assert.deepEqual([op, input, outputs, deadline], [expected.op, expected.input, expected.outputs, 0n], `frame ${at}`);
    return expected;
  });
  assert.equal(test.execute(label, image, peer.options, { ...peer.load, libraries }), 0n);
  assert.equal(at, expectedFrames.length);
}

try {
  run("stdlib-current", fixture, frames, [], [test.printLibrary()]);
  const example = fileURLToPath(new URL("../Compiler/ObrCompiler/examples/dir-remove.obr", import.meta.url));
  const mkdir = path => frame(32, join(words(493), counted(path)), []);
  const outer = "./remove-example";
  const inner = `${outer}/child`;
  const exampleFrames = [mkdir(outer), mkdir(inner), checkedRemove(outer, 20), checkedRemove(inner),
    checkedRemove(outer), checkedRemove(outer, 10), frame(4, words(0), [])];
  run("dir-remove example", example, exampleFrames, ["dir-remove", outer]);
  console.log(`ZCP3 current standard library: ${frames.length} Wire frames and ${exampleFrames.length} example frames verified.`);
} finally {
  fs.rmSync(test.work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
