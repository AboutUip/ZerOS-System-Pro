import assert from 'node:assert/strict';
import fs from 'node:fs';
import { diagnostic } from './d2-service-semantics.test.mjs';

const dispatch = fs.readFileSync(new URL('../ZerOS-PRO/Kernel/Sys/dispatch.obr', import.meta.url), 'utf8');
assert.match(dispatch, /dispatchSignals\(core, pid, true\)[^]*?kabiDispatch\(core, pid, sq\)/);
assert.match(dispatch, /pendingStopSig;[^]*?if \(stop != 0L\) \{ dispatchJobStop\(core, pid, stop\)/);
assert.match(dispatch, /state\.stoppedPid == pid\) \{ continue; \}/);
assert.match(dispatch, /if \(kabiExpired\(sq\)\) \{ status = kabiComplete\(sq, 13L, 0L, 0L\); \}\s*else if \(interrupted\) \{ status = kabiComplete\(sq, 29L, 0L, 0L\); \}/);
await diagnostic('jobcheck', null, ['Test/probe']);
