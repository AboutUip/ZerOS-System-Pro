import assert from 'node:assert/strict';
import test from 'node:test';
import { compileStreamFixture, runProcessFixture } from './fixtures/nic-stream.mjs';

const image = compileStreamFixture(`#VERSION 2
import nicchannel;
import nic;
deRfun main(): long {
  NicChannelInfo info;
  long status = ncAttach("virtual", 1L, 1L, 100L, &info);
  if (status != 0L) return status;
  if (info.kind != 2L) return 42L;
  array[long, 8] frame;
  long got = ncReceive(1L, (long)&frame[0], 64L, 50L, false);
  if (got != 60L) return got;
  if (frame[0] != 123L) return 43L;
  return ncClose();
}`, { network: false, sources: ['Driver/Nic/nicchannel.obr'] });

function exercise({ delayMs = 0, deny = false, cancel = false } = {}) {
  const fd = 0x140000001n;
  const ms = 1000000n;
  let now = 0n;
  let stop;
  let writes = 0, reads = 0, closed = 0;
  let reply;
  const status = runProcessFixture(image, (op, input, words, deadline) => {
    switch (op) {
      case 22:
        assert.deepEqual(input, words(6, 3));
        return deny ? 3 : words(fd);
      case 8:
        assert.equal(input.readBigUInt64LE(), fd);
        stop = now + 100n * ms;
        if (++writes === 1) {
          assert.deepEqual(input.subarray(16), Buffer.concat([words(256, 1, 1), Buffer.from('virtual')]));
          reply = words(0, 2, 1, 1, 1500, 0, 0);
        } else {
          assert.deepEqual(input.subarray(16), words(6, 1, 72, 50));
          reply = Buffer.concat([words(0, 68, 60, 123), Buffer.alloc(52)]);
        }
        return words(input.length - 16);
      case 41: return words(now, 0);
      case 28:
        assert.deepEqual(input, words(fd, 5));
        assert.ok(deadline > now && deadline <= stop);
        // kabiDispatch checks expiry before it gets to netChannelReady.
        now += BigInt(delayMs) * ms;
        return cancel ? 12 : now >= deadline ? 13 : words(1);
      case 7: {
        reads++;
        const n = Number(input.readBigUInt64LE(8));
        const data = reply.subarray(0, n);
        reply = reply.subarray(n);
        return Buffer.concat([words(data.length), data]);
      }
      case 6: assert.deepEqual(input, words(fd)); closed++; return 0;
      case 4: return 0;
      default: assert.fail(`unexpected operation ${op}`);
    }
  }, []);
  return { status, writes, reads, closed };
}

test('NIC attach and virtual receive survive dispatch latency above 4 ms', () => {
  assert.deepEqual(exercise({ delayMs: 9 }), { status: 0, writes: 2, reads: 5, closed: 1 });
});
test('NIC attachment preserves denial, cancellation and the absolute timeout', () => {
  assert.deepEqual(exercise({ deny: true }), { status: -2, writes: 0, reads: 0, closed: 0 });
  assert.deepEqual(exercise({ cancel: true }), { status: -15, writes: 1, reads: 0, closed: 1 });
  assert.deepEqual(exercise({ delayMs: 101 }), { status: -4, writes: 1, reads: 0, closed: 1 });
});
