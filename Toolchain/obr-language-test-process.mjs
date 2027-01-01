import assert from "node:assert/strict";

function processWords(...values) {
  const bytes = Buffer.alloc(values.length * 8);
  values.forEach((value, index) => bytes.writeBigUInt64LE(BigInt(value), index * 8));
  return bytes;
}

function readWords(bytes) {
  const buffer = Buffer.from(bytes);
  return Array.from({ length: buffer.length / 8 }, (_, index) => buffer.readBigUInt64LE(index * 8));
}

export function processEntry(args, binding) {
  const start = 0x14000000n;
  const memory = Buffer.alloc(4096);
  const entry = start + 64n;
  const table = start + 128n;
  processWords(args.length, args.length ? table : 0n, 0, 0, binding ? start + 104n : 0n).copy(memory, 64);
  if (binding) processWords(...binding).copy(memory, 104);
  let text = 512;
  args.forEach((arg, index) => {
    const bytes = Buffer.from(arg);
    processWords(bytes.length ? start + BigInt(text) : 0n, bytes.length).copy(memory, 128 + index * 16);
    bytes.copy(memory, text);
    text += bytes.length;
    memory[text++] = 0xff; // Not a C string; the decoder must honor the explicit byte length.
  });
  return { entry, memory, mapping: { start, memory, readable: true, writable: false, executable: false } };
}

export function captureProcessServices(binding, expectedEntry) {
  const calls = [];
  const svc = (envelope, address, core) => {
    const [handle, epoch, queue, tag, op, object, input, count, output, capacity, deadline, reply] = readWords(envelope);
    const read = (ptr, size) => core.memory.snapshotRam(ptr, Number(size));
    const thread = core.getRegister(61);
    assert.ok(thread > 0n && thread % 16n === 0n, "r61 points to an aligned thread header");
    assert.deepEqual(readWords(read(thread, 16)), [expectedEntry, tag], "thread header holds r1 and the current tag");
    assert.deepEqual([handle, epoch, queue], binding, "Wire binding is copied from process entry");
    assert.deepEqual([address % 8n, input % 8n, reply % 8n, object, deadline], Array(5).fill(0n));
    assert.ok(input > 0n && reply > 0n);
    assert.equal(count, op === 8n ? 2n : 1n, "write uses header+data iovecs; exit uses one iovec");

    const ranges = [[address, 96n], [reply, 64n], [input, count * 16n]];
    const parts = [];
    for (let i = 0n; i < count; i++) {
      const [ptr, size] = readWords(read(input + i * 16n, 16));
      assert.ok(ptr > 0n && size > 0n);
      ranges.push([ptr, size]);
      parts.push(Buffer.from(read(ptr, size)));
    }
    let used = 0;
    if (op === 8n) {
      const [header, message] = parts;
      assert.deepEqual(readWords(header), [2n, BigInt(message.length)], "write to stderr with exact byte length");
      assert.deepEqual([output % 8n, capacity], [0n, 1n]);
      const [result, size] = readWords(read(output, 16));
      assert.equal(size, 8n);
      ranges.push([output, 16n], [result, size]);
      core.memory.writeRange(result, size, processWords(message.length));
      used = 8;
      assert.equal(message.includes(0), false);
      calls.push([op, tag, new TextDecoder("utf-8", { fatal: true }).decode(message)]);
    } else {
      assert.deepEqual([op, output, capacity, parts[0].length], [4n, 0n, 0n, 8]);
      calls.push([op, tag, parts[0].readBigUInt64LE()]);
    }
    ranges.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    for (let i = 1; i < ranges.length; i++) {
      assert.ok(ranges[i - 1][0] + ranges[i - 1][1] <= ranges[i][0], "Wire service storage must not overlap");
    }
    core.memory.writeRange(reply, 64n, processWords(...binding, tag, 0, used, 0, 0));
    return 0n;
  };
  return { calls, platform: { svc } };
}
