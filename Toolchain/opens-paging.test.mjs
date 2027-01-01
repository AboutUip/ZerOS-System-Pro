import assert from "node:assert/strict";
import { test } from "node:test";
import { runCommand, Wire } from "./fixtures/capacity-runtime.mjs";
import { entry, openFilesPeer, words } from "./fixtures/opens-paging.mjs";

const header = 'PID FD DEVICE OBJECT KIND PATH\n';

test("lsof help does not request or disclose process descriptor information", () => {
  const result = runCommand("lsof", ["--help"]);
  assert.equal(result.exit, 0, result.stderr.toString());
  assert.match(result.stdout.toString(), /^usage: lsof /);
  assert.ok(result.trace.every(({ op }) => [4, 8, 18, 19].includes(op)));
});

test("lsof provides authorized enumeration with >32 descriptors, >48-byte paths and >4096 output bytes", () => {
  const paths = Array.from({ length: 48 }, (_, i) => `/目录/${i}/` + 'a'.repeat(120 + i));
  const records = paths.map((path, i) => entry(7, i, 8, 40 + i, 1, path));
  records.push(entry(9, 0, 0, 0, 0));
  records.push(entry(9, 1, 8, 98, 1));
  const peer = openFilesPeer(records, { maxRows: 12 });
  const result = runCommand("lsof", [], { service: peer.service, shortWrite: 31 });
  assert.equal(result.exit, 0, result.stderr.toString());
  const [title, ...rows] = result.stdout.toString().trimEnd().split("\n");
  assert.equal(`${title}\n`, header);
  assert.ok(rows.length > 32, "all descriptors must be emitted across pages");
  assert.ok(result.stdout.length > 4096, "enumeration must not stop at the old output limit");
  assert.ok(rows.some((row) => /\/\S{48,}/.test(row)), "long paths must survive enumeration");
  assert.deepEqual(rows, [...paths.map((path, i) => `7 ${i} 8 ${40 + i} 1 ${path}`), '9 0 0 0 0 -', '9 1 8 98 1 -']);
  assert.deepEqual(peer.calls.map(call => call.start), [0, 12, 24, 36, 48]);
});

test("lsof does not disclose descriptor rows when the peer rejects enumeration", () => {
  const peer = openFilesPeer([entry(7, 0, 4, 3, 1, '/private')], { denied: true });
  const result = runCommand("lsof", [], { service: peer.service });
  assert.notEqual(result.exit, 0);
  assert.equal(result.stdout.length, 0);
  assert.equal(peer.calls.length, 1);
});

test('lsof retains authorized rows on continuation failure and does not restart', () => {
  const peer = openFilesPeer([entry(7, 0, 4, 3, 1, '/first'), entry(8, 0, 4, 4, 1, '/second')],
    { maxRows: 1, failAt: 1 });
  const result = runCommand('lsof', [], { service: peer.service });
  assert.equal(result.exit, 1);
  assert.equal(result.stdout.toString(), header + '7 0 4 3 1 /first\n');
  assert.match(result.stderr.toString(), /enumeration became stale/);
  assert.deepEqual(peer.calls.map(call => call.start), [0, 1]);
});

test('lsof accepts an empty terminal page, including after a nonempty page', () => {
  for (const records of [[], [entry(7, 0, 4, 3, 1, '/a\nb')]]) {
    const peer = openFilesPeer(records, { emptyLast: true });
    const result = runCommand('lsof', [], { service: peer.service });
    assert.equal(result.exit, 0, result.stderr.toString());
    assert.equal(result.stdout.toString(), header + (records.length ? '7 0 4 3 1 /a\\x0ab\n' : ''));
    assert.equal(peer.calls.length, records.length + 1);
  }
});

test('lsof retries SMALL on the same continuation without losing or repeating rows', () => {
  const long = '/深/' + 'x'.repeat(5100);
  const peer = openFilesPeer([entry(7, 0, 4, 3, 1, '/first'), entry(7, 1, 4, 3, 1, long)]);
  const result = runCommand('lsof', [], { service: peer.service });
  assert.equal(result.exit, 0, result.stderr.toString());
  assert.equal(result.stdout.toString(), header + `7 0 4 3 1 /first\n7 1 4 3 1 ${long}\n`);
  assert.deepEqual(peer.calls.map(call => call.start), [0, 1, 1]);
  assert.equal(peer.calls[1].cursor, peer.calls[2].cursor);
  assert.equal(peer.calls[2].room, 64 + Buffer.byteLength(long));
  assert.equal(result.trace.filter(call => call.op === 19).length, 2);
});

test('lsof rejects an oversized SMALL and malformed pages before displaying any rows', () => {
  const malformed = [
    { status: Wire.small, detail: 65537 },
    { reply: [words(123, 0)] }, // nonterminal empty page
    { reply: [Buffer.concat([words(0, 1), entry(7, 0, 3, 4, 1, '/ok'),
      entry(8, 1, 3, 5, 1, Buffer.from([0xff]))])] },
    { reply: [Buffer.concat([words(0, 1), entry(7, 0, 3, 4, 1, '/ok'), Buffer.from([0])])] },
  ];
  for (const response of malformed) {
    const result = runCommand('lsof', [], { service: ({ op }) => op === 99 ? response : undefined });
    assert.equal(result.exit, 1);
    assert.equal(result.stdout.length, 0);
    assert.equal(result.trace.filter(call => call.op === 99).length, 1);
  }
});

test('lsof rejects a descriptor repeated at the next page boundary', () => {
  const peer = openFilesPeer([entry(7, 0, 4, 3, 1, '/first'), entry(7, 0, 4, 4, 1, '/duplicate')],
    { maxRows: 1 });
  const result = runCommand('lsof', [], { service: peer.service });
  assert.equal(result.exit, 1);
  assert.equal(result.stdout.toString(), header + '7 0 4 3 1 /first\n');
  assert.equal(peer.calls.length, 2);
});

test('fuser matches device and object across pages and ignores display names', () => {
  const records = [entry(7, 0, 4, 80, 1, '/renamed'), entry(7, 1, 4, 80, 1),
    entry(8, 0, 5, 80, 1, '/target'), entry(9, 0, 4, 79, 1, '/target'),
    entry(9, 1, 0, 0, 0), entry(10, 0, 4, 80, 1)];
  const identities = { '/target': { device: 4, object: 80 }, '/unused': { device: 7, object: 80 } };
  const invoke = (args, options) => {
    const peer = openFilesPeer(records, { maxRows: 1, identities, ...options });
    const result = runCommand('fuser', args, { service: peer.service });
    return { ...result, calls: peer.calls };
  };
  const result = invoke(['-u', '/target']);
  assert.equal(result.exit, 0, result.stderr.toString());
  assert.equal(result.stdout.toString(), '/target 7(19) 10(19)\n');
  assert.equal(result.calls.length, records.length);
  const silent = invoke(['-s', '/target']);
  assert.equal(silent.exit, 0);
  assert.equal(silent.stdout.length + silent.stderr.length, 0);
  const unmatched = invoke(['/unused']);
  assert.equal(unmatched.exit, 1);
  assert.equal(unmatched.stdout.length, 0);
  for (const options of [{ denied: true }, { failAt: 1 }]) {
    const denied = invoke(['/target'], options);
    assert.equal(denied.exit, 1);
    assert.equal(denied.stdout.length, 0);
  }
});
