// Run with OBRC set for an out-of-tree build. No guest disk or server needed.
import assert from 'node:assert/strict';
import path from 'node:path';
import { compile, execute, source, write } from '../tests/host.mjs';

const cc = path.resolve(process.env.OBRC || path.join(source, process.platform === 'win32' ? 'obrc.exe' : 'obrc'));
const pack = (...values) => {
  const buf = Buffer.alloc(8 * values.length);
  values.forEach((v, i) => buf.writeBigUInt64LE(BigInt(v), 8 * i));
  return buf;
};
const start = 0x15000000n;
const memory = pack(0, 0, 0, 0, start + 40n, 27, 3, 4);
for (const [fixture, reason] of [['zcp3-panic', 'boom'], ['zcp3-w35-guest-panic', 'boom']]) {
  const input = path.join(source, 'tests', `${fixture}.obr`);
  compile(cc, input, 'firmware', ['--freestanding']);
  execute('firmware', -1, { options: { supervisor: true, registers: [0n, -1n] } });
  compile(cc, input, 'app');
  execute('app', -1);
  // Even a refused stderr write must still lead to a new exit request.
  for (const status of [0n, 1n]) {
    const calls = [];
    function svc(envelope, address, core) {
      const view = Buffer.from(envelope);
      const words = Array.from({ length: 12 }, (_, i) => view.readBigUInt64LE(8 * i));
      const [endpoint, generation, queue, tag, op, object, input, count, output, outCount, deadline, reply] = words;
      assert.deepEqual([endpoint, generation, queue, tag, object, deadline], [27n, 3n, 4n, BigInt(calls.length + 1), 0n, 0n]);
      assert.ok(reply > 0n && reply % 8n === 0n && reply !== address);
      const read = (ptr, size) => Buffer.from(core.memory.readRange(ptr, size));
      const word = ptr => read(ptr, 8n).readBigUInt64LE();
      const store = (ptr, data) => core.memory.writeRange(ptr, BigInt(data.length), data);
      const parts = [];
      for (let i = 0n; i < count; i++) {
        const at = input + i * 16n;
        parts.push(read(word(at), word(at + 8n)));
      }
      const payload = Buffer.concat(parts);
      let used = 0;
      if (op === 8n) {
        assert.deepEqual(payload.subarray(0, 16), pack(2, payload.length - 16));
        const message = payload.toString('utf8', 16);
        assert.ok(message.includes(`${fixture}.obr:`) && message.endsWith(reason), message);
        assert.equal(outCount, 1n);
        assert.equal(word(output + 8n), 8n);
        if (status === 0n) {
          store(word(output), pack(payload.length - 16));
          used = 8;
        }
      } else {
        assert.deepEqual(payload, pack(255));
        assert.deepEqual([output, outCount], [0n, 0n]);
      }
      calls.push(op);
      const result = op === 8n ? status : 0n;
      store(reply, pack(endpoint, generation, queue, tag, result, used, 0, 0));
      return result;
    }
    execute('app', -1, { runtime: { platform: { svc }, extraMappings: [
      { start, memory, readable: true, writable: false, executable: false },
    ] }, options: { registers: [0n, start] } });
    assert.deepEqual(calls, [8n, 4n]);
  }
}

// A caught failure must clean up in reverse order and allow the caller to return.
write('cleanup.obr', `#VERSION 2
deRfun append(long* value, long digit): void { *value = *value * 10L + digit; }
deRfun early(long* value): long {
  defer append(value, 3L);
  defer append(value, 4L);
  return *value;
}
@Fails deRfun unwind(long* value): void {
  defer append(value, 1L);
  defer append(value, 2L);
  throw fail.of(17L);
}
deRfun main(): int {
  long value = 0L;
  try { unwind(&value)?; return 1; }
  catch (fail e) { if (e.code != 17L) return 2; }
  assert value == 21L, "cleanup order";
  if (early(&value) != 21L || value != 2143L) return 3;
  { defer append(&value, 5L); }
  if (value != 21435L) return 4;
  for (long i = 1L; i <= 3L; i += 1L) {
    if (i == 2L) continue;
    defer append(&value, i);
  }
  if (value != 2143513L) return 5;
  return 0;
}`);
for (const flag of ['--zcp3-opt', '--no-zcp3-opt']) {
  compile(cc, 'cleanup.obr', 'cleanup', [flag]);
  execute('cleanup', 0);
}
console.log('panic/assert: unbound halt, firmware halt, fd 2 write success/error then exit(255); deferred cleanup ok');
