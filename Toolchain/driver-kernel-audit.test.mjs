// Lifecycle under a running supervisor, including failures that do not originate
// from a control request. Wire validation and package swaps live in the KABI suite.
import assert from 'node:assert/strict';
import { formatDriverMeta, formatDriversIndex } from './Build/Plan.mjs';
import { driverMachine, list, control, state, wire, words, word } from './fixtures/kabi-driver-manager.mjs';

const { call, request, get, put, file, files, slot, hotplug, binaries } = await driverMachine();
const pump = now => { put(17, now); assert.equal(call(1, 2), 0); };
const stats = () => [get(18), get(19), get(21)];
const spawned = () => get(14);
const latest = () => spawned() + 9;
const lookup = path => request(80, 2, list(0, path));
const pidAt = path => word(lookup(path), 32);
const keyboard = '/drivers/a.zo'; const pointer = '/drivers/c.zo';
const descriptors = [
  ['a', 'kbd', 'input.keyboard', 'ZKP2', 'input', 'AC*'],
  ['b', 'inputdev', 'input.synthetic', 'TEST', 'test'],
  ['c', 'mouse', 'input.pointer', 'ZPP2', 'input'],
  ['d', 'kbd', 'input.*', '*', 'input'],
];
file('/drivers/drivers.index', formatDriversIndex([...descriptors.map(([n]) => `${n}.zo.drvmeta`), 'missing.zo.drvmeta']));
for (const [name, binary, cls, protocol, provides, vendor] of descriptors) {
  const text = formatDriverMeta({ module: name, version: '1.0.0', abi: 2,
    matches: [{ class: cls, protocol, ...(vendor ? { vendor } : {}) }], provides: [provides] });
  file(`/drivers/${name}.zo`, binaries[binary]);
  file(`/drivers/${name}.zo.drvmeta`, name === 'b' ? text.replace('abi 2', 'abi 1') : text);
}
const key = (i, generation, vendor = 'ACME', mask = 1, live = 1) => slot(i, generation, 'input.keyboard', 'ZKP2', vendor, mask, live);
key(0, 7); key(1, 8, 'ACME', 0);
slot(2, 9, 'input.pointer', 'ZPP2'); slot(3, 10, 'input.none', 'NONE');
slot(8, 11, 'input.synthetic', 'TEST'); key(9, 12, 'Z');
put(32, 2 ** 34);
assert.equal(call(0, 2), 0);
assert.equal(spawned(), 2, 'reject no mailbox, unsupported descriptor, bad ABI and wildcard authority');
assert.equal(get(23), 2); assert.equal(get(11), 2);
assert.equal(pidAt(keyboard), 10); assert.equal(pidAt(pointer), 11);
assert.equal(get(24), files.get(pointer));
const idle = stats();
for (let i = 0; i < 5; i++) pump(0);
assert.deepEqual(stats(), idle, 'idle supervision must not reopen the index');

// Missed exit notification: a dead PID is charged once, at increasing delays.
for (const [i, [death, due]] of [[1, 2], [3, 5], [6, 9]].entries()) {
  const old = pidAt(keyboard);
  put(100 + old, 0); pump(death); pump(due - 1);
  assert.equal(spawned(), 2 + i); assert.equal(pidAt(keyboard), 0);
  pump(due); assert.equal(spawned(), 3 + i); assert.notEqual(pidAt(keyboard), old);
  assert.equal(get(24), files.get(keyboard));
}
put(100 + pidAt(keyboard), 0); pump(10); pump(30);
assert.equal(spawned(), 5); assert.equal(word(lookup(keyboard), 40), 3, 'retry budget exhausted');
for (let cycle = 0; cycle < 4; cycle++) {
  const old = pidAt(pointer); const t = get(17) + 1;
  put(100 + old, 0); pump(t); pump(t + 1);
  assert.ok(pidAt(pointer) > 0 && pidAt(pointer) !== old);
  pump(t + 21); // Healthy interval resets the previous failure count.
}
assert.equal(spawned(), 9);

key(6, 30); key(7, 31); hotplug(); pump(400);
assert.equal(spawned(), 11); assert.ok(get(18) > idle[0]);
const first = latest() - 1; const second = latest();
const h1 = call(22, first, 1, 1); const h2 = call(22, second, 1, 1);
assert.ok(h1 > 0 && h2 > 0 && h1 !== h2); assert.ok(call(6, second, h1) < 0);
for (const [pid, value] of [[first, 111], [second, 222]]) request(82, pid, state(2, 1, words(value)));
for (const [pid, value] of [[first, 111], [second, 222]]) assert.deepEqual(request(82, pid, state(1)), wire([1], words(value)));
request(82, 1, state(1), 3);
put(28, 1); key(6, 32); hotplug(); pump(401);
assert.equal(spawned(), 12); const fresh = latest();
assert.equal(get(100 + first), 0); assert.equal(get(27), first);
assert.equal(get(100 + second), 1); assert.equal(call(6, second, h2), 0);
assert.ok(call(6, fresh, h1) < 0); assert.deepEqual(request(82, fresh, state(1)), words(0, 0));
assert.deepEqual(request(82, second, state(1)), wire([1], words(222)));

// Stop while the child remains live, then observe its death directly on retry.
put(28, 0); const pointerPid = pidAt(pointer); const stop = control(2, word(lookup(pointer), 16));
const signals = get(12); request(81, 2, stop, 7); request(81, 2, stop, 7);
assert.equal(get(100 + pointerPid), 1); assert.equal(get(12), signals + 1);
put(100 + pointerPid, 0); assert.deepEqual(request(81, 2, stop), words(0));
pump(402); assert.equal(spawned(), 12); assert.equal(pidAt(pointer), 0);

assert.equal(call(22, fresh, 1, 3), -13);
const claim = call(22, fresh, 1, 1); assert.ok(claim > 0 && call(22, fresh, 2, 2) > 0);
assert.equal(call(5, 1), 1); call(4, fresh);
assert.equal(call(5, 1), 0); assert.ok(call(6, fresh, claim) < 0);
put(100 + fresh, 1); assert.equal(call(22, fresh, 1, 1), -13); request(82, fresh, state(1), 3);
put(100 + fresh, 0); pump(450);

const aborts = get(13); const prior = spawned();
put(25, -8); key(10, 70); hotplug(); pump(700);
assert.equal(get(13), aborts + 1); assert.equal(get(29), 73); assert.equal(get(30), 0); assert.equal(spawned(), prior);
put(25, 0); put(15, -13); pump(701);
assert.equal(get(13), aborts + 2); assert.equal(get(29), 73); assert.equal(get(30), 1); assert.equal(spawned(), prior + 1);
assert.equal(get(100 + latest()), 0); assert.ok(call(22, latest(), 1, 1) < 0);
put(15, 0); pump(703); assert.equal(spawned(), prior + 2);
const recovered = latest(); assert.ok(call(22, recovered, 1, 1) > 0);
key(10, 71, 'ACME', 1, 0); hotplug(); pump(704);
assert.equal(get(27), recovered); assert.equal(call(22, recovered, 1, 1), -13);
request(82, recovered, state(1), 3); pump(900); assert.equal(spawned(), prior + 2);
console.log('driver-kernel-audit: ZCP3 retry exhaustion, health recovery, multi-slot isolation, stop, PID reuse, hotplug and install failures passed');
