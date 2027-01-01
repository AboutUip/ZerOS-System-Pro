import assert from "node:assert/strict";
import test from "node:test";
import { compileStreamFixture, runSupervisorFixture } from "./fixtures/nic-stream.mjs";

test("supervisor ZNC2 transaction: permission, chunked reply and generation", () => {
  const image = compileStreamFixture(`#VERSION 2
import netchannel;
import memory;
import arena;
deRfun kernelArenaAlloc(long bytes): long {
  if (bytes < 1L || bytes > 73728L) return 0L;
  return 0x6002000L;
}
deRfun kernelArenaFree(long base, long count): void {}
deRfun word(long address, long index): long { return memory::load64(address + index * 8L); }
deRfun main(): long {
  if (netChannelOpen(11L, 3L) != -13L) return 1L;
  if (netChannelGrant(11L) != 0L || netChannelGrant(22L) != 0L) return 2L;
  if (netChannelOpen(11L, 1L) != -13L) return 3L;
  long fd = netChannelOpen(11L, 3L);
  if (fd < 0L || (long)(fd & 4294967295L) != 0x40000001L) return 4L;
  if (netChannelOpen(22L, 3L) != -16L) return 5L;
  long input = 0x6000000L;
  long output = input + 64L;
  memory::store64(1L, input);
  if (netChannelWrite(22L, fd, input, 8L) != -9L) return 6L;
  if (netChannelRead(11L, fd, output, 8L) != -11L) return 7L;
  if (netChannelReady(11L, fd, 3L) != 2L) return 19L;
  if (netChannelWrite(11L, fd, input, 8L) != 8L) return 8L;
  if (netChannelReady(11L, fd, 3L) != 0L) return 26L;
  if (netChannelReady(11L, fd, 3L) != 1L) return 20L;
  if (netChannelWrite(11L, fd, input, 8L) != -16L) return 9L;
  if (netChannelRead(11L, fd, output, 8L) != 8L || word(output, 0L) != 0L) return 10L;
  if (netChannelRead(11L, fd, output, 32L) != 32L || word(output, 0L) != 1L || word(output, 1L) != 1500L || word(output, 2L) != 0x020000000007L) return 11L;
  memory::store64(5L, input);
  memory::store64(2L, input + 8L);
  memory::store64(22L, input + 16L);
  memory::store64(15L, input + 24L);
  memory::store64(0x0807060504030201L, input + 32L);
  if (netChannelWrite(11L, fd, input, 46L) != 46L) return 22L;
  if (netChannelRead(11L, fd, output, 16L) != 8L || word(output, 0L) != 1L) return 23L;
  memory::store64(14L, input + 24L);
  if (netChannelWrite(11L, fd, input, 46L) != 46L) return 24L;
  if (netChannelRead(11L, fd, output, 16L) != 16L || word(output, 0L) != 0L || word(output, 1L) != 1L) return 25L;
  memory::store64(6L, input);
  memory::store64(1L, input + 8L);
  memory::store64(8192L, input + 16L);
  memory::store64(0L, input + 24L);
  if (netChannelWrite(11L, fd, input, 32L) != 32L) return 12L;
  if (netChannelRead(11L, fd, output, 4096L) != 4096L) return 13L;
  if (word(output, 0L) != 0L || word(output, 1L) != 6010L || word(output, 2L) != 6002L || word(output, 3L) != 0x2a2a2a2a2a2a2a2aL) return 14L;
  if (netChannelRevoke(11L) != 0L) return 15L;
  if (netChannelReady(11L, fd, 7L) != 4L) return 21L;
  if (netChannelRead(11L, fd, output, 8L) != -9L || netChannelOpen(11L, 3L) != -13L) return 16L;
  long replacement = netChannelOpen(22L, 3L);
  if (replacement == fd || replacement < 0L) return 17L;
  if (netChannelRead(22L, replacement, output, 8L) != -11L) return 18L;
  memory::store64(60000L, input + 24L);
  if (netChannelWrite(22L, replacement, input, 32L) != 32L) return 27L;
  if (netChannelRead(22L, replacement, output, 8L) != -11L) return 28L;
  return netChannelClose(22L, replacement);
}`, { network: false, sources: ["ZerOS-PRO/Kernel/Drv/netchannel.obr"] });

  let captures = 0;
  let transmissions = 0;
  let pending = null;
  let delayed = false;
  const cancelled = [];
  const words = (...items) => {
    const bytes = Buffer.alloc(items.length * 8);
    items.forEach((item, i) => bytes.writeBigUInt64LE(BigInt(item), i * 8));
    return bytes;
  };
  const physical = Buffer.alloc(82 * 1024);
  const start = 0x6000000n;
  const index = offset => Number(offset);
  const bridge = {
    kind: "bridge", start, length: BigInt(physical.length), readable: true, writable: true,
    read(offset, width) { assert.equal(width, 8); return physical.readBigUInt64LE(index(offset)); },
    write(offset, value, width) { assert.equal(width, 8); physical.writeBigUInt64LE(value, index(offset)); },
    moveBytes(from, to, length) {
      physical.copyWithin(index(to), index(from), index(from) + Number(length));
      return true;
    },
  };
  const status = runSupervisorFixture(image, (group, operation, args) => {
    assert.equal(group, 4n, "only physical port operations reach the supervisor platform");
    assert.equal(args[0], 1n);
    switch (operation) {
      case 1n: assert.equal(args.length, 1); return 2n;
      case 3n:
        assert.equal(args.length, 3);
        assert.equal(args[1], 0n);
        if (args[2] % 256n === 4n) {
          cancelled.push(args[2] >> 8n);
          pending = null;
          return 0n;
        }
        assert.equal(args[2] % 256n, 5n);
        if (delayed) { delayed = false; return 0n; }
        return BigInt(pending?.length ?? 0);
      case 5n: {
        assert.equal(args.length, 5);
        assert.equal(args[4], 1n);
        const at = index(args[1] - start);
        const req = physical.subarray(at, at + Number(args[2]));
        const generation = req.readBigUInt64LE();
        switch (req.readBigUInt64LE(8)) {
          case 1n:
            pending = words(0, 1, 1500, 0x020000000007n, 0);
            delayed = true;
            break;
          case 5n:
            assert.equal(req.readBigUInt64LE(16), 2n);
            assert.equal(req.readBigUInt64LE(24), 22n);
            if (req.readBigUInt64LE(32) !== 14n) { pending = words(1); break; }
            assert.deepEqual(req.subarray(40, 48), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
            pending = words(0, 1);
            transmissions++;
            break;
          case 6n:
            assert.equal(req.readBigUInt64LE(16), 1n);
            assert.equal(req.readBigUInt64LE(24), 8192n);
            if (generation === 2n) {
              assert.equal(req.readBigUInt64LE(32), 60000n);
              break;
            }
            assert.equal(req.readBigUInt64LE(32), 0n);
            pending = Buffer.concat([words(0, 6010, 6002), Buffer.alloc(6002, 42)]);
            captures++;
            break;
          default: assert.fail("unexpected ZNC2 request");
        }
        return 0n;
      }
      case 6n: {
        assert.equal(args.length, 5);
        assert.deepEqual([args[1], args[2], args[4]], [2147483648n, 1n, BigInt(pending.length)]);
        const size = pending.length;
        pending.copy(physical, index(args[3] - start));
        pending = null;
        return BigInt(size);
      }
      default: assert.fail(`unexpected port operation ${operation}`);
    }
  }, [bridge]);
  assert.equal(status, 0, `supervisor assertion ${status}`);
  assert.equal(captures, 1);
  assert.equal(transmissions, 1);
  assert.deepEqual(cancelled, [1n, 2n]);
});
