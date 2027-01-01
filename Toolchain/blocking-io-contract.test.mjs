import assert from 'node:assert/strict';
import fs from 'node:fs';
import { diagnostic } from './d2-service-semantics.test.mjs';

const read = name => fs.readFileSync(new URL(`../ZerOS-PRO/Kernel/${name}.obr`, import.meta.url), 'utf8');
const dispatch = read('Sys/dispatch');
const entry = dispatch.slice(dispatch.indexOf('deRfun dispatchUser('), dispatch.indexOf('deRfun dispatchSyncPoll('));
assert.match(entry, /kabiDispatch\(core, pid, sq\)[^]*?kabiPark\(core, pid, sq\)[^]*?kabiDispatch\(core, pid, sq\)[^]*?state\.requestSq = sq/);
const poll = dispatch.slice(dispatch.indexOf('deRfun dispatchSyncPoll('), dispatch.indexOf('deRfun dispatchWire('));
assert.match(poll, /parkSyncReady\(core\)[^]*?procGeneration\(pid\) != state\.requestGeneration[^]*?state\.requestTid[^]*?sq != state\.requestSq[^]*?state\.requestTag[^]*?state\.requestOp[^]*?dispatchDiscard[^]*?procLeaseWakeReady/);
assert.match(poll, /kabiExpired\(sq\)[^]*?kabiComplete\(sq, 13L, 0L, 0L\)[^]*?interrupted[^]*?kabiComplete\(sq, 29L, 0L, 0L\)[^]*?parkSyncRearm[^]*?kabiDispatch\(core, pid, sq\)/);
assert.match(poll, /status == UserBlocked[^]*?procAccountCore\(core, ProcBlocked\);[^]*?!dispatchDetach\(core, pid\)[^]*?procLeaseRelease[^]*?continue;[^]*?obr::os::pass\(core, status\);\s*procAccountCore\(core, ProcRunning\);\s*obr::os::schedule\(core\)/);
assert.match(dispatch, /state\.requestOp == 50L[^]*?kabiWordCancel\(state\.requestSq\)/);
const fd = read('Fs/fd');
for (const source of ['Pipe', 'PtyOut', 'PtyIn', 'Console']) assert.ok(fd.includes(`swqEventQueueFor(SwqEvent${source},`), source);
await diagnostic('pipewake', ['Fs/pipe', 'Mm/arena', 'Sched/swaitq']);
await diagnostic('pollcheck', null, ['Fs/poll']);
await diagnostic('fdcheck');
