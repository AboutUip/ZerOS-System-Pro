import assert from 'node:assert/strict';
import { countedFields, Wire } from './capacity-runtime.mjs';

export function words(...values) {
  const bytes = Buffer.alloc(values.length * 8);
  values.forEach((value, i) => bytes.writeBigUInt64LE(BigInt.asUintN(64, BigInt(value)), i * 8));
  return bytes;
}

export function entry(pid, fd, device, object, kind, path = '') {
  const bytes = Buffer.from(path);
  return Buffer.concat([words(pid, fd, device, object, kind, bytes.length), bytes]);
}

export function openFilesPeer(entries, { maxRows = Infinity, emptyLast = false, denied = false,
  failAt, identities = {} } = {}) {
  const calls = [];
  const tokenBase = 0xa500_0000_0000_0000n;
  const tokens = new Map();
  let nextToken = tokenBase;
  return {
    calls,
    service({ op, input, ov }) {
      if (op === 70) {
        assert.equal(input.length, 0);
        return { reply: [words(19, 20, 19, 20)] };
      }
      if (op === 90) {
        const frame = Buffer.concat(input);
        assert.equal(frame.readBigInt64LE(), -1n);
        const [path] = countedFields(frame, 8, 1);
        const identity = Object.hasOwn(identities, path.toString()) && identities[path.toString()];
        if (!identity) return { status: Wire.notFound };
        const { device, object } = identity;
        return { reply: [words(object, 1, 0, 0, 0o644, 19, 20, 0, 0, device, 1, 1, 0)] };
      }
      if (op !== 99) return undefined;
      assert.equal(input.length, 1);
      assert.equal(input[0].length, 8);
      assert.equal(ov.length, 1);
      const cursor = input[0].readBigUInt64LE();
      const room = Number(ov[0][1]);
      assert.ok(room > 0 && room <= 65536);
      const start = cursor === 0n ? 0 : tokens.get(cursor);
      assert.notEqual(start, undefined, 'continuation must reuse the opaque token');
      calls.push({ cursor, room, start });
      if (denied) return { status: Wire.denied };
      if (start === failAt) return { status: Wire.stale };
      const required = 16 + (entries[start]?.length ?? 0);
      if (required > room) return { status: Wire.small, detail: required };
      let bytes = 16;
      let end = start;
      while (end < entries.length && end - start < maxRows && bytes + entries[end].length <= room) {
        bytes += entries[end++].length;
      }
      const done = end === entries.length && (!emptyLast || start === end);
      const next = done ? 0n : ++nextToken;
      if (cursor !== 0n) tokens.delete(cursor);
      if (!done) tokens.set(next, end);
      return { reply: [Buffer.concat([words(next, Number(done)), ...entries.slice(start, end)])] };
    },
  };
}
