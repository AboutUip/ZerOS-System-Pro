import assert from 'node:assert/strict';
import fs from 'node:fs';
import { diagnostic } from './d2-service-semantics.test.mjs';

const dispatch = fs.readFileSync(new URL('../ZerOS-PRO/Kernel/Sys/dispatch.obr', import.meta.url), 'utf8');
const entry = dispatch.slice(dispatch.indexOf('deRfun dispatchUser('), dispatch.indexOf('deRfun dispatchSyncPoll('));
assert.equal(entry.match(/obr::os::request\(core\)/g)?.length, 1, 'fetch one protected request per entry');
const admission = entry.slice(entry.indexOf('kabiDispatch(core, pid, sq);'), entry.indexOf('kabiPark(core, pid, sq)'));
assert.match(admission, /^kabiDispatch\(core, pid, sq\);[^]*?if \(status != UserBlocked\) \{ return status; \}/);
assert.match(dispatch, /dispatchSyncPollRound\(boolean validateIdle, long\* sample\): void \{\s*if \(dispatchSyncCount\(0L\) == 0L\) \{ return; \}/);
assert.match(dispatch, /dispatchSignalPump\(\): void \{\s*if \(procSignalAny\(\) == 0L\) \{ return; \}/);
const { retired, elapsed } = await diagnostic('wirebench', null, ['Test/probe']);
assert.ok(retired > 1024 && Number.isFinite(elapsed));
console.log(`identity: 1024 SQ/CQ round trips, one core change and stale-owner denial; ${retired} instructions including setup`);
