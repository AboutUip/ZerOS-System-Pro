import assert from 'node:assert/strict';
import { formatDriverMeta, formatDriversIndex } from './Build/Plan.mjs';
import { driverMachine, list, control, state, wire, words, word } from './fixtures/kabi-driver-manager.mjs';

const { call, request, get, put, file, files, slot, hotplug, binaries } = await driverMachine();
const names = ['kbd', 'mouse', 'inputdev', 'upgrade', 'wrong', 'forged', 'old'];
const index = formatDriversIndex(names.map(n => `${n}.zo.drvmeta`));
file('/drivers/drivers.index', index);
const kbd = '/drivers/kbd.zo'; const upgrade = '/drivers/upgrade.zo';
const manifests = {};
for (const [i, [name, cls, protocol, provides]] of [
  ['kbd', 'input.keyboard', 'ZKP2', 'input'], ['mouse', 'input.pointer', 'ZPP2', 'input'], ['inputdev', 'input.synthetic', 'TEST', 'test'],
].entries()) {
  slot(i, 7 + i, cls, protocol);
  file(`/drivers/${name}.zo`, binaries[name]);
  manifests[name] = formatDriverMeta({ module: name, version: '1.0.0', abi: 2, matches: [{ class: cls, protocol }], provides: [provides] });
  file(`/drivers/${name}.zo.drvmeta`, manifests[name]);
}
const meta = formatDriverMeta({ module: 'upgrade', version: '2.0.0', abi: 2, matches: [{ class: 'input.keyboard', protocol: 'ZKP2' }], provides: ['input'] });
file(upgrade, binaries.revision); file(upgrade + '.drvmeta', meta);
file('/drivers/forged.zo', binaries.inputdev); file('/drivers/forged.zo.drvmeta', meta.replace('provides input', 'provides test'));
file('/drivers/old.zo', binaries.kbd); file('/drivers/old.zo.drvmeta', meta.replace('abi 2', 'abi 1'));
file('/drivers/wrong.zo', binaries.ordinary); file('/drivers/wrong.zo.drvmeta', meta);
assert.equal(call(0, 2), 0);
assert.equal(get(11), 3, 'three real driver images admitted');
put(32, 1 << 20); request(80, 2, list(), 3); request(81, 2, control(1, 0, upgrade), 3);
put(32, 2 ** 34); put(40, 2 ** 34);
request(80, 1, list(), 3); request(81, 1, control(1, 0, upgrade), 3);
request(82, 2, state(1), 3); request(80, 10, list(), 3);
const first = request(80, 2, list(), 0, 82);
const id = word(first, 16); const cursor = word(first);
assert.ok(cursor > 0); assert.equal(word(first, 24), 7); assert.equal(word(first, 32), 10);
assert.deepEqual(first.subarray(48), Buffer.concat([wire([], 'kbd'), wire([], kbd)]));
request(80, 2, list(cursor, kbd), 1); request(80, 2, wire([0], Buffer.from([47, 255])), 1);
assert.equal(word(request(80, 2, list(cursor)), 32), 11);
assert.equal(request(80, 2, list(), 11, 1).length, first.length);
assert.equal(word(request(80, 2, list(0, upgrade)), 16), 0);
for (const name of ['old', 'forged', 'absent']) request(80, 2, list(0, `/drivers/${name}.zo`), 10);
request(80, 2, list(0, '/drivers/wrong.zo'), 1);
assert.equal(call(22, 10, 1, 3), -13); assert.ok(call(22, 10, 1, 1) > 0);
assert.equal(call(22, 10, 3, 2), -13); assert.ok(call(22, 10, 2, 2) > 0);
assert.ok(call(22, 11, 1, 1) > 0); assert.ok(call(22, 11, 3, 2) > 0);
assert.ok(call(22, 12, 1, 3) > 0); assert.equal(call(22, 12, 2, 2), -13);
const blob = Buffer.alloc(4096, 0xfe); blob[0] = 0; blob[4095] = 42;
request(82, 10, state(2, 0, blob), 1); request(82, 10, state(2, 9, Buffer.alloc(4097)), 1);
assert.deepEqual(request(82, 10, state(2, 9, blob)), words(9, 0));
request(82, 10, state(3), 11, 15); assert.equal(request(82, 10, state(1), 11, 16).length, 4112);
assert.deepEqual(request(82, 11, state(1)), words(0, 0));
const swap = control(3, id, upgrade);
for (const bad of [control(0, id), control(1, id, upgrade), control(2, 0), control(2, id, kbd),
  control(3, id), control(3, id, upgrade, 1), control(4, id), control(4, id, kbd, 1)]) request(81, 2, bad, 1);
request(81, 2, control(1, 0, kbd), 8);
request(81, 2, swap, 11, 7); request(81, 2, Buffer.concat([swap, words(1)]), 1);
request(81, 2, control(3, id, '/drivers/mouse.zo'), 3);
request(81, 2, control(3, id, '/drivers/wrong.zo'), 1);
file(upgrade, binaries.revision, 0o666); request(81, 2, swap, 10); file(upgrade, binaries.revision);
file(upgrade + '.drvmeta', meta, 0o644, 1); request(81, 2, swap, 10); file(upgrade + '.drvmeta', meta);
file('/drivers/drivers.index', index, 0o664); request(81, 2, swap, 10); file('/drivers/drivers.index', index);
file('/drivers', '', 0o777); request(81, 2, swap, 10); file('/drivers');
put(22, files.get(upgrade + '.drvmeta')); request(81, 2, swap, 10); put(22, 0); // manifest changed during read
put(26, 1); request(81, 2, swap, 9); put(26, 0); // image changed between registration and install
put(15, -13); request(81, 2, swap, 3); put(15, 0);
put(16, -12); request(81, 2, swap, 6); put(16, 0);
assert.equal(get(12), 0); assert.equal(get(11), 3);
assert.deepEqual(request(82, 10, state(1)), wire([9], blob));
const next = word(request(81, 2, swap));
request(81, 2, swap, 9);
request(80, 2, list(cursor), 9); request(82, 10, state(1), 3);
const replacement = word(request(80, 2, list(0, upgrade)), 32);
assert.ok(call(22, replacement, 1, 1) > 0); assert.deepEqual(request(82, replacement, state(1)), wire([9], blob));
request(81, 2, control(4, next, '', 2), 10);
file(kbd + '.drvmeta', meta); request(81, 2, control(4, next, '', 1), 9);
assert.deepEqual(request(82, replacement, state(1)), wire([9], blob));
file(kbd + '.drvmeta', manifests.kbd);
const restored = word(request(81, 2, control(4, next, '', 1)));
assert.equal(word(request(80, 2, list(0, kbd)), 16), restored);
const pid = word(request(80, 2, list()), 32);
assert.deepEqual(request(82, pid, state(1)), wire([9], blob));
assert.deepEqual(request(82, pid, state(3)), words(0, 0));
put(17, 10); request(81, 2, control(2, restored), 13, 8, 10);
const signals = get(12);
request(81, 2, control(2, restored), 7); request(81, 2, control(2, restored), 7);
request(81, 2, control(2, restored), 13, 8, 10);
assert.equal(word(request(80, 2, list()), 40), 2);
assert.equal(get(12), signals + 1); request(82, pid, state(1), 3);
call(4, pid); assert.deepEqual(request(81, 2, control(2, restored)), words(0));
call(1, 2); assert.equal(word(request(80, 2, list()), 32), 0);
request(81, 2, control(1, 0, kbd));
const loaded = word(request(80, 2, list()), 32);
request(82, loaded, state(2, 4, 'restart')); call(4, loaded); put(17, 11); call(1, 2);
const restarted = word(request(80, 2, list()), 32);
assert.notEqual(loaded, restarted); assert.deepEqual(request(82, restarted, state(1)), wire([4], 'restart'));
slot(0, 20, 'input.keyboard', 'ZKP2'); hotplug();
request(82, restarted, state(1), 3); call(1, 2);
assert.equal(call(22, restarted, 1, 1), -13);
const replugged = word(request(80, 2, list()), 32);
assert.deepEqual(request(82, replugged, state(1)), words(0, 0));
call(3, replugged); request(82, replugged, state(1), 3);
let current = word(request(80, 2, list()), 16);
for (const path of [upgrade, kbd, upgrade]) current = word(request(81, 2, control(3, current, path)));
request(81, 2, control(4, current, '', 4), 10);
const back = word(request(81, 2, control(4, current, '', 3)));
assert.equal(word(request(80, 2, list(0, kbd)), 16), back);
request(81, 2, control(4, back, '', 1), 10);

// Replacing the same pathname must never turn a stale revision into history.
const oldPid = word(request(80, 2, list()), 32);
request(82, oldPid, state(2, 5, 'retained'));
const oldObject = files.get(kbd);
file(kbd, binaries.kbd, 0o644, 0, oldObject, 1800000000000000002n);
request(81, 2, control(3, back, kbd), 9); // one nanosecond, same object and size
assert.deepEqual(request(82, oldPid, state(1)), wire([5], 'retained'));
file(kbd, binaries.revision, 0o644, 0, 90001);
request(81, 2, control(3, back, kbd), 9); // new object, same metadata
file(kbd + '.drvmeta', manifests.kbd.replace('1.0.0', '2.0.0'));
const updated = word(request(81, 2, control(3, back, kbd)));
const newPid = word(request(80, 2, list()), 32);
assert.equal(get(24), 90001); request(82, oldPid, state(1), 3);
const undo = control(4, updated, '', 1);
request(81, 2, undo, 9); // no retained object
const archive = '/drivers/saved.zo';
file('/drivers/drivers.index', index + 'saved.zo.drvmeta\n');
file(archive + '.drvmeta', manifests.kbd);
file(archive, binaries.kbd); request(81, 2, undo, 9); // different object even with identical bytes
file(archive, binaries.kbd, 0o644, 0, oldObject, 1800000000000000002n); request(81, 2, undo, 9);
file(archive, binaries.kbd.subarray(1), 0o644, 0, oldObject); request(81, 2, undo, 9);
file(archive, binaries.kbd, 0o664, 0, oldObject); request(81, 2, undo, 9);
assert.deepEqual(request(82, newPid, state(1)), wire([5], 'retained'));
file(archive, binaries.kbd, 0o644, 0, oldObject); // rename retaining the original inode and mtime
const archived = word(request(81, 2, undo));
assert.equal(get(24), oldObject); assert.equal(word(request(80, 2, list(0, archive)), 16), archived);
request(82, newPid, state(1), 3);
const archivedPid = word(request(80, 2, list()), 32);
assert.deepEqual(request(82, archivedPid, state(1)), wire([5], 'retained'));
file(archive, binaries.kbd, 0o644, 0, oldObject, 1800000000000000003n);
const schedules = get(11); call(4, archivedPid); put(17, 12); call(1, 2);
assert.equal(get(11), schedules, 'a changed object must not inherit authority via restart');
console.log('ZCP3 driver manager: 80–82, kind-3 input images, grants, stop, restart, version checks and archived rollback passed');
