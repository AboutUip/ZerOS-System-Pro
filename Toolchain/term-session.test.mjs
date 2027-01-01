import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { inspectImageBytes } from './image-contract-host.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
const app = path.join(repo, 'ZerOS-PRO/Resource/App/term');
const lib = path.join(repo, 'Compiler/ObrCompiler/lib');
const hw = path.join(repo, 'ZerOS-PRO/Hardware');
const obrc = path.resolve(process.env.OBRC || path.join(repo, 'Compiler/ObrCompiler', process.platform === 'win32' ? 'obrc.exe' : 'obrc'));
const clipboardOnly = process.argv.includes('--clipboard-only');
const artifacts = process.env.IME_TEST_WORK;
const scratch = path.resolve(artifacts || os.tmpdir());
fs.mkdirSync(scratch, { recursive: true });
const work = fs.mkdtempSync(path.join(scratch, 'term-session-'));
if (artifacts) console.log(`term-session evidence: ${work}`);
else process.once('exit', () => fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 }));
const include = [app, path.join(app, 'Grid'), lib, path.join(hw, 'Memory'), path.join(hw, 'Motherboard')].flatMap(dir => ['-I', dir]);

function compile(sources, name, flags = []) {
  const output = path.join(work, name);
  const result = spawnSync(obrc, [...sources, ...include, ...flags, '-o', output], {
    cwd: work, windowsHide: true, encoding: 'utf8', timeout: 120000,
  });
  fs.writeFileSync(output + '.build.log', (result.stdout ?? '') + (result.stderr ?? ''));
  assert.equal(result.status, 0, `${name}: ${result.error ?? ''}\n${result.stdout}\n${result.stderr}`);
  const bytes = fs.readFileSync(output);
  assert.equal(bytes.subarray(0, 4).toString(), 'ZBIN');
  assert.equal(bytes.readUInt16LE(6), flags.includes('-shared') ? 2 : 1);
  return bytes;
}

const modules = ['obr/input', 'obr/input/layout', 'obr/keymap', 'obr/term/key', 'obr/clipboard', 'obr/ime'];
const libraries = modules.map(module => {
  const name = module.replaceAll('/', '.');
  return { name, bytes: compile([path.join(lib, `${module}.obr`)], `${name}.zdll`, ['-shared', '--module-name', name]) };
});
const term = compile(['term.obr', 'termwire.obr', 'termclip.obr', 'termime.obr', 'Grid/termgrid.obr'].map(name => path.join(app, name)), 'term.zbin');
const child = compile([path.join(here, 'fixtures/term-session/child.obr')], 'child.zbin');
assert.deepEqual(inspectImageBytes(term).zbin.dependencies.toSorted(), libraries.map(module => module.name).toSorted());

const { outputFiles } = await build({
  stdin: {
    contents: 'export { ZerOS } from "./Native/ZbinRuntime"; export { ZerOS as Core } from "./Native/Zcp3Core";',
    resolveDir: path.join(hw, 'Cpu'),
  },
  bundle: true, write: false, format: 'esm', platform: 'node', target: 'es2022',
});
const { ZerOS, Core } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
const { ZbinRuntime } = ZerOS.Hardware.Cpu;
const { Zcp3ServiceWait } = Core.Hardware.Cpu;

function words(...values) {
  const result = Buffer.alloc(values.length * 8);
  values.forEach((value, i) => result.writeBigUInt64LE(BigInt(value), i * 8));
  return result;
}
function unpack(bytes) {
  const b = Buffer.from(bytes);
  assert.equal(b.length % 8, 0);
  return Array.from({ length: b.length / 8 }, (_, i) => Number(b.readBigUInt64LE(i * 8)));
}
function text(value) {
  const b = Buffer.from(value);
  return Buffer.concat([words(b.length), b]);
}
function program(bytes, libs, args, env, handler) {
  const base = 0x71000000n;
  const data = Buffer.alloc(4096);
  const bind = [1, 1, 1];
  words(args.length, base + 64n, env.length, base + 160n, base + 224n).copy(data);
  words(...bind).copy(data, 224);
  let at = 256;
  for (const [values, offset] of [[args, 64], [env, 160]]) {
    values.forEach((value, i) => {
      const n = data.write(value, at);
      words(base + BigInt(at), n).copy(data, offset + 16 * i);
      at += n;
    });
  }
  let lastTag = 0n;
  const floor = 0x73000000n;
  const limit = 0x77000000n;
  const page = 4096n;
  const round = n => (BigInt(n) + page - 1n) / page * page;
  const runtime = new ZbinRuntime({
    extraMappings: [{ start: base, memory: data, readable: true, writable: false, executable: false }],
    platform: {
      svc(envelope, address, core) {
        const sq = Buffer.from(envelope);
        const [endpoint, generation, queue, tag, op, object, ip, ic, xp, xc, deadline, cq] =
          Array.from({length: 12}, (_, i) => sq.readBigUInt64LE(8 * i));
        assert.deepEqual([endpoint, generation, queue], bind.map(BigInt));
        assert.equal(tag, lastTag + 1n);
        assert.equal(object, 0n);
        assert.equal(address % 8n, 0n);
        assert.equal(cq % 8n, 0n);
        const vectors = (p, n) => Array.from({length: Number(n)}, (_, i) => {
          const pair = Buffer.from(core.memory.readRange(p + BigInt(i * 16), 16n));
          return [pair.readBigUInt64LE(), pair.readBigUInt64LE(8)];
        });
        const input = Buffer.concat(vectors(ip, ic).map(([p, n]) => core.memory.readRange(p, n)));
        const out = vectors(xp, xc);
        let response;
        if (op === 18n) {
          const [zero, offset, n, rights, privateMap] = unpack(input);
          assert.deepEqual([zero, offset, rights, privateMap], [0, 0, 3, 1]);
          assert.ok(n > 0 && n < 64 * 1024 * 1024);
          const p = core.memory.anonymousRange(2n, 0n, round(n), 3n, floor, limit, page, []);
          assert.ok(p > 0n);
          response = { body: words(p) };
        } else if (op === 19n) {
          const [at, n] = unpack(input);
          assert.equal(core.memory.anonymousRange(4n, BigInt(at), round(n), 0n, floor, limit, page, []), 0n);
          response = {};
        }
        else response = handler(Number(op), input, Number(deadline), core);
        if (response === null) throw new Zcp3ServiceWait(address);
        lastTag = tag;
        const { status = 0, body = Buffer.alloc(0) } = response;
        let cursor = 0;
        for (const [p, n] of out) {
          const piece = body.subarray(cursor, cursor + Number(n));
          if (piece.length) core.memory.writeRange(p, BigInt(piece.length), piece);
          cursor += piece.length;
        }
        assert.equal(cursor, body.length, `operation ${op} exceeds output capacity`);
        core.memory.writeRange(cq, 64n, words(endpoint, generation, queue, tag, status, body.length, 0, 4000));
        return BigInt(status);
      },
    },
  });
  return runtime.loadExecutable(bytes, { libraries: libs, registers: [0n, base] });
}

function output(bytes) { return { body: Buffer.concat([words(bytes.length), bytes]) }; }
const master = 31;
const slave = 32;
const session = 0x1_4000_0000;
let stdin = 0;
let display = 0;
let attachment = 0;
let lease = 1;
const nextLease = () => ++lease * 0x100000000 + 0x40000000;
let scope = 1;
let job = 1;
let visible = 1;
let notify = false;
let foregroundRestores = 0;
let needsFocus = false;
let staleWatch = false;
let coalescedFocus = false;
const pid = 73;
const epoch = 90;
const env = ['READ=值'];
const args = ['/bin/term', '/bin/unrelated', '汉字 有空格', ''];
const record = (kind, payload, source = 2) => Buffer.concat([words(kind, 11 + attachment, source, payload.length), payload]);
let sequence = 0;
const key = (hid, action = 1, mods = 0, commit = '') => record(1, Buffer.concat([words(++sequence, 4000, 1, hid, action, mods), text(commit)]));
const pointer = (x, down) => record(2, words(++sequence, 4000, 1, 1, epoch, x * 8 * 256, 0, 0, 0, 0, 0, down ? 1 : 0), 3);
const legacyPasteConfirm = () => key(40, 1, 4);
const getPaste = () => key(25, 1, 4);
const ctrlV = (phase = 1) => key(25, phase, 2);
const shiftedPaste = () => key(25, 1, 3);
const copy = () => key(6, 1, 3);
const cancel = () => key(41, 1, 4);
let inputStep = 0;
const clipboard = Buffer.from('β\nx');
const paste = Buffer.concat([Buffer.from('\x1b[200~'), clipboard, Buffer.from('\x1b[201~')]);
const autoPasted = Buffer.concat([Buffer.from('\x1b[?0ué中🙂'), paste]);
const expected = Buffer.concat([autoPasted, Buffer.from([3, 13])]);
assert.equal(expected.length, 32);
const afterHidden = Buffer.concat([expected, Buffer.from('sxT3!S4~')]);
const textPasteFrame = Buffer.from('\x1b[200~z\nw\x1b[201~');
const toTerm = [];
const toChild = [];
const allKeys = [];
const traces = [];
const snapshots = [];
const closed = [];
let appInstance;
let status = null;
let finalExit;
let secretReady = false;
let ptyMode = 7;
let foregroundUid = 2000;
let rows = 5;
let resized = false;
let resizeModeRaced = false;
let displayVersion = 0;
let displaySnapshot = -1;
let staleDisplayWrites = 0;
let recoveredDisplayWrites = 0;
const displayEpoch = () => epoch + rows - 5 + displayVersion;
const operations = [];
let currentClip = null;
let copied;
const replies = [Buffer.alloc(0), Buffer.from('injected\x1b[201~\n'), Buffer.from('old job clipboard result'), Buffer.from('old focus'),
  Buffer.from('stale before the final fragment'), Buffer.from('β\r\nx'), Buffer.from('isolated\rCR'), Buffer.from('first\nsecond'),
  Buffer.from('must not reach canceled input'), Buffer.from('must not reach secret input'),
  Buffer.alloc(0), Buffer.from('no space'), Buffer.from('no\nline'), Buffer.from('no\rline'), Buffer.from('é'),
  Buffer.from([65, 9, 127]), Buffer.alloc(4097, 65), Buffer.from('discard this hidden fragment'),
  Buffer.from('Wrong-U1D!'), Buffer.from('Echo-Guard!'), Buffer.from('Old-Focus!'), Buffer.from('T3!'), Buffer.from('S4~'), Buffer.from('z\nw')];
let bindings = Buffer.from('1=Ctrl+Shift+c\n2=Alt+v\n3=Alt+Enter\n4=Alt+Esc\n5=Shift+PageUp\n');
let disabledBracketedPaste = false;
let splitHiddenCanceled = false;
let rearmedHidden = false;
let hiddenUidChanged = false;
let hiddenUidRestored = false;
let hiddenEchoEnabled = false;
let hiddenEchoDisabled = false;
let hiddenFocusLost = false;
const armHidden = Buffer.from('\x1b]1337;TextInput=secret\x07\x1b[?2004l\x1b]1337;TextInput=secret-paste\x07');

const inputSteps = [
  { when: () => true, keys: () => [pointer(0, true), pointer(2, true), pointer(2, false), copy()] },
  // User continues editing and hits new clipboard bindings while the copy result is pending.
  { when: () => operations[0]?.requestReady, keys: () => [key(4), key(0, 5, 0, 'é中🙂'), key(4, 2), getPaste(), copy()] },
  { when: () => operations[0]?.closed, keys: () => [getPaste(), legacyPasteConfirm()] },
  { when: () => operations[1]?.closed, keys: () => [getPaste()] },
  { when: () => operations[2]?.closed, keys: () => [record(5, Buffer.alloc(0), 0), getPaste()] },
  { when: () => operations[3]?.closed && attachment === 2, keys: () => [getPaste()] },
  { when: () => operations[4]?.closed && attachment === 3, keys: () => [getPaste()] },
  // Wait for the complete paste before sending the old binding or any command terminator.
  { when: () => operations[5]?.closed && Buffer.concat(allKeys).length >= autoPasted.length,
    keys: () => [legacyPasteConfirm(), key(6, 1, 2), key(40)] },
  { when: () => snapshots.some(line => line.includes('arm secret')), keys: () => [getPaste()] },
  { when: () => operations[6]?.closed && disabledBracketedPaste, keys: () => [getPaste()] },
  { when: () => operations[7]?.closed, keys: () => [getPaste()] },
  { when: () => operations[8]?.requestReady, keys: () => [cancel()] },
  { when: () => operations[8]?.closed, keys: () => [getPaste()] },
  { when: () => operations[9]?.requestReady, keys: () => [key(0, 5, 0, 's')] },
  { when: () => secretReady, keys: () => [copy(), getPaste(), ctrlV(), shiftedPaste(), legacyPasteConfirm(), key(0, 4, 0, '未提交'), key(0, 5, 0, 'x')] },
  { when: () => snapshots.some(line => line.includes('hidden ready')),
    keys: () => [pointer(0, true), pointer(2, true), pointer(2, false), copy(), getPaste(), ctrlV(3), ctrlV(2), ctrlV()] },
  ...Array.from({ length: 7 }, (_, i) => ({ when: () => operations[10 + i]?.closed, keys: () => [shiftedPaste()] })),
  { when: () => operations[17]?.closed && rearmedHidden, keys: () => [ctrlV()] },
  { when: () => operations[18]?.closed && hiddenUidRestored, keys: () => [ctrlV()] },
  { when: () => operations[19]?.closed && hiddenEchoDisabled, keys: () => [ctrlV()] },
  { when: () => operations[20]?.closed && attachment === 4, keys: () => [ctrlV()] },
  { when: () => operations[21]?.closed && Buffer.concat(allKeys).length >= afterHidden.length - 3, keys: () => [shiftedPaste()] },
  { when: () => operations[22]?.closed && Buffer.concat(allKeys).length >= afterHidden.length,
    keys: () => [key(40)] },
  { when: () => snapshots.some(line => line.includes('text paste ready')), keys: () => [ctrlV()] },
  { when: () => snapshots.some(line => line.includes('plain text ready')), keys: () => [ctrlV()] },
];

function readQueue(queue, max) {
  if (!queue.length) return Buffer.alloc(0);
  const head = queue[0].subarray(0, max);
  queue[0] = queue[0].subarray(head.length);
  if (!queue[0].length) queue.shift();
  return head;
}
function driveApp() {
  if (!appInstance || status !== null) return;
  try {
    const result = appInstance.core.runSlice(1000000);
    assert.equal(result.kind, 'halt', result.fault?.message);
    assert.equal(status, 37);
  } catch (error) {
    if (!(error instanceof Zcp3ServiceWait)) throw error;
  }
}
function childSvc(op, payload) {
  if (op === 8) {
    const [fd, n] = unpack(payload.subarray(0, 16));
    assert.equal(fd, 1);
    assert.equal(n, payload.length - 16);
    toTerm.push(payload.subarray(16));
    if (payload.subarray(16).equals(Buffer.from('ret\x1b\\'))) secretReady = true;
    if (payload.subarray(16).includes(Buffer.from('hidden ready'))) ptyMode = 0;
    return { body: words(n) };
  }
  if (op === 7) {
    const [fd, n] = unpack(payload);
    assert.equal(fd, 0);
    return toChild.length ? output(readQueue(toChild, n)) : null;
  }
  assert.equal(op, 4);
  [status] = unpack(payload);
  return {};
}

function terminalSvc(op, payload, deadline) {
  traces.push({ op, deadline, payload: payload.toString('hex') });
  switch (op) {
    case 5:
      if (payload.equals(Buffer.concat([words(1), text('/etc/terminal.conf')]))) return { status: 10 };
      assert.deepEqual(payload, Buffer.concat([words(1), text('/etc/term.bindings')]));
      return { body: words(40) };
    case 22: {
      const [endpoint, rights] = unpack(payload);
      assert.equal(rights, endpoint === 4 || endpoint === 8 ? 1 : 3);
      if (endpoint === 8) return { body: words(session) };
      assert.equal(visible, 1, 'cannot open an interactive endpoint while background');
      if (endpoint === 4) {
        attachment++;
        needsFocus = true;
        stdin = nextLease();
        return { body: words(stdin) };
      }
      if (endpoint === 7) {
        display = nextLease();
        return { body: words(display) };
      }
      assert.equal(endpoint, 5);
      assert.equal(currentClip, null, 'previous clipboard lease not closed');
      assert.ok(operations.length < replies.length, 'unexpected clipboard transaction (busy binding, stale input or secret mode)');
      currentClip = { fd: nextLease(), sent: Buffer.alloc(0), received: 0, response: null, ready: 0 };
      operations.push(currentClip);
      return { body: words(currentClip.fd) };
    }
    case 45:
      assert.deepEqual(unpack(payload), [25, 5]);
      return { body: words(master, slave) };
    case 2:
      assert.deepEqual(payload, Buffer.concat([text(args[1]), text(Buffer.concat(args.slice(1).map(text))),
        text(Buffer.concat(env.map(text))), text(words(slave, 0, slave, 1, slave, 2))]));
      appInstance = program(child, [], args.slice(1), env, childSvc);
      return { body: words(pid) };
    case 6: {
      const [fd] = unpack(payload);
      closed.push(fd);
      if (currentClip?.fd === fd) {
        currentClip.closed = true;
        currentClip = null;
      }
      return {};
    }
    case 41:
      return { body: words(4000, 0) };
    case 88:
      assert.deepEqual(unpack(payload), [master]);
      return { body: words(foregroundUid, foregroundUid) };
    case 87:
      assert.equal(unpack(payload)[0], master);
      assert.ok([1, 2].includes(unpack(payload)[1]));
      return { status: 10 };
    case 46:
      assert.deepEqual(unpack(payload), [master]);
      return { body: words(25, rows, resizeModeRaced && !resized ? 0 : ptyMode, pid) };
    case 47:
      assert.deepEqual(unpack(payload), [master, 25, 6, resizeModeRaced ? 0 : 7, pid]);
      if (!resizeModeRaced) { resizeModeRaced = true; return { status: 3 }; }
      resized = true;
      return {};
    case 28: {
      driveApp();
      const items = unpack(payload);
      assert.deepEqual(items.slice(2, 4), [session, 5]);
      assert.ok(closed.includes(slave), 'terminal must close own slave before waiting');
      assert.equal(items[0], master);
      assert.ok([5, 6, 7].includes(items[1]));
      const id = currentClip ? operations.indexOf(currentClip) : -1;
      if (id === 2 && currentClip.received > 48 && !currentClip.revoked) {
        scope += 2;
        job += 2; // same process group in op46, different generation after switch out and back
        notify = currentClip.revoked = true;
        staleWatch = true;
        return { status: 9 }; // a retired optional descriptor can invalidate the vector
      } else if (id === 3 && currentClip.requestReady && visible) {
        scope++;
        visible = 0;
        notify = currentClip.revoked = true;
      } else if (id === 20 && currentClip.received > 48 && !hiddenFocusLost) {
        scope++;
        visible = 0;
        notify = currentClip.revoked = hiddenFocusLost = true;
      } else if (!visible && !notify && operations[3]?.closed) {
        assert.deepEqual(items.slice(2), [session, 5], 'background should watch only PTY and persistent session');
        assert.equal(toTerm.length, 0, 'refocus must not depend on application output');
        scope++;
        visible = 1;
        notify = true;
        foregroundRestores++;
      } else if (id === 4 && currentClip.received > 48 && !coalescedFocus) {
        // A focus out/in coalesces to the same visible value and job epoch
        // while the result is still incomplete.
        scope += 2;
        notify = coalescedFocus = true;
        currentClip.revoked = true;
      }
      if (operations[5]?.closed && !resized) rows = 6;
      if (operations[6]?.closed && !disabledBracketedPaste) {
        toTerm.push(Buffer.from('\x1b[?2004l'));
        disabledBracketedPaste = true;
      }
      if (id === 17 && currentClip.received > 48 && !splitHiddenCanceled) {
        toTerm.push(Buffer.from('\x1b]1337;TextInput=off\x07'));
        splitHiddenCanceled = true;
      } else if (operations[17]?.closed && !rearmedHidden) {
        toTerm.push(armHidden);
        rearmedHidden = true;
      }
      if (operations[18]?.closed && !hiddenUidChanged) {
        // After receive/queue, before the first guarded PTY write.
        foregroundUid++;
        hiddenUidChanged = true;
      } else if (hiddenUidChanged && !hiddenUidRestored) {
        foregroundUid--;
        toTerm.push(armHidden);
        hiddenUidRestored = true;
      }
      if (operations[19]?.closed && !hiddenEchoEnabled) {
        ptyMode = 7;
        hiddenEchoEnabled = true;
      } else if (hiddenEchoEnabled && !hiddenEchoDisabled) {
        ptyMode = 0;
        toTerm.push(armHidden);
        hiddenEchoDisabled = true;
      }
      const result = [];
      for (let i = 0; i < items.length; i += 2) {
        const [fd, mask] = items.slice(i, i + 2);
        let ready = 0;
        if (fd === master) ready = (toTerm.length ? 1 : status !== null ? 4 : 0) | (mask & 2);
        else if (fd === session) ready = notify ? 1 : 0;
        else if (fd === display) ready = displaySnapshot !== displayEpoch() ? 1 : 0;
        else if (fd === stdin) ready = coalescedFocus && attachment === 2 ? 4
          : !toTerm.length && (needsFocus || inputSteps[inputStep]?.when()) ? mask & 1 : 0;
        else {
          assert.equal(fd, currentClip?.fd);
          assert.ok(mask === 5 || mask === 6);
          const secretFrame = secretReady && (!toTerm.length || toTerm[0].equals(Buffer.from('ret\x1b\\')));
          const releaseReply = (id !== 0 || snapshots.some(line => line.includes('live during auth')))
            && (id !== 9 || secretFrame);
          ready = mask === 6 ? 2 : releaseReply && currentClip.response ? 1 : 0;
          currentClip.ready = ready;
        }
        result.push(ready);
      }
      assert.ok(result.some(Boolean), `no fixture transition available at input step ${inputStep}, clipboard ${id}, scope ${scope}`);
      return { body: words(...result) };
    }
    case 7: {
      const [fd, n] = unpack(payload);
      if (fd === session) {
        assert.equal(n, 24);
        notify = false;
        return output(words(scope, visible, job));
      }
      if (fd === display) {
        displaySnapshot = displayEpoch();
        return output(words(25, rows, 8, 16, displaySnapshot, 11 + attachment));
      }
      if (fd === stdin) {
        assert.equal(visible, 1, 'old input was read while background');
        if (needsFocus) {
          needsFocus = false;
          return output(record(3, Buffer.alloc(0), 0));
        }
        assert.ok(inputSteps[inputStep].when());
        if (inputStep === 6) assert.ok(!Buffer.concat(allKeys).includes(Buffer.from('\x1b[200~')), 'an incomplete or stale result leaked paste');
        if (inputStep === 7) assert.deepEqual(Buffer.concat(allKeys), autoPasted, 'paste must be delivered once, without confirmation');
        const batch = Buffer.concat(inputSteps[inputStep++].keys());
        assert.ok(batch.length <= n);
        return output(batch);
      }
      if (fd === master) return output(readQueue(toTerm, n));
      if (fd === currentClip?.fd) {
        assert.equal(currentClip.ready, 1, 'clipboard receive without a new watch');
        assert.ok(!currentClip.revoked, 'clipboard result from an old scope was read');
        currentClip.ready = 0;
        const bytes = currentClip.response.subarray(currentClip.received, currentClip.received + Math.min(n, 7));
        assert.ok(bytes.length);
        currentClip.received += bytes.length;
        return output(bytes);
      }
      assert.equal(fd, 40);
      const read = bindings.subarray(0, n);
      bindings = bindings.subarray(read.length);
      return output(read);
    }
    case 85:
    case 8: {
      const head = op === 85 ? 32 : 16;
      const params = unpack(payload.subarray(0, head));
      const fd = params[0];
      const n = params.at(-1);
      const bytes = payload.subarray(head);
      if (op === 85) assert.deepEqual(params.slice(0, 3), [master, session, scope]);
      assert.equal(bytes.length, n);
      if (fd === 2) {
        assert.fail(`unexpected terminal stderr: ${bytes.toString()}`);
        return { body: words(n) };
      }
      if (fd === currentClip?.fd) {
        assert.equal(currentClip.ready, 2, 'clipboard send without a new watch');
        currentClip.ready = 0;
        const take = Math.min(n, 9);
        currentClip.sent = Buffer.concat([currentClip.sent, bytes.subarray(0, take)]);
        if (currentClip.sent.length >= 48) {
          const index = operations.indexOf(currentClip);
          const kind = index === 0 ? 2 : 1;
          const capacity = index >= 10 && index <= 22 ? 4096 : 32768;
          assert.deepEqual(unpack(currentClip.sent.subarray(0, 48)), [0x3142435a, 1, kind, fd, 0, kind === 1 ? capacity : 3]);
          if (kind === 1 || currentClip.sent.length === 51) {
            if (kind === 2) copied = currentClip.sent.subarray(48).toString();
            const next = replies[index];
            currentClip.response = next.length > capacity ? words(0x3142435a, 1, 3, fd, 3, 0)
              : Buffer.concat([words(0x3142435a, 1, 3, fd, 0, next.length), next]);
            currentClip.requestReady = true;
          }
        }
        return { body: words(take) };
      }
      if (fd === master) {
        const prefix = bytes.subarray(0, 2);
        allKeys.push(prefix);
        toChild.push(prefix);
        return { body: words(prefix.length) };
      }
      assert.equal(fd, display);
      assert.equal(visible, 1, 'background output must remain in the grid until refocus');
      assert.ok(n <= 65536);
      const [generation, cursor, row, col, spans, reserved] = unpack(bytes.subarray(0, 48));
      assert.equal(generation, displaySnapshot);
      if (resized && staleDisplayWrites < 3) {
        // Invalidate after op7 acknowledged the screen, but before op8
        // commits the batch. Cover EBADF, STALE and device access denial.
        displayVersion++;
        return { status: [24, 9, 3][staleDisplayWrites++] };
      }
      assert.equal(generation, displayEpoch(), 'paint must use the refreshed epoch');
      if (recoveredDisplayWrites < staleDisplayWrites) {
        assert.equal(spans, rows, 'discarding an obsolete batch must be followed by a complete repaint');
        recoveredDisplayWrites = staleDisplayWrites;
      }
      assert.ok(cursor <= 1 && row < rows && col < 25 && reserved === 0);
      let position = 48;
      for (let i = 0; i < spans; i++) {
        const [r, c, count] = unpack(bytes.subarray(position, position + 24));
        assert.ok(r < rows && c + count <= 25 && count > 0);
        position += 24;
        let line = '';
        for (let j = 0; j < count; j++, position += 16) {
          const scalar = Number(bytes.readBigUInt64LE(position));
          if (scalar) line += String.fromCodePoint(scalar);
        }
        snapshots.push(line);
      }
      assert.equal(position, n);
      return { body: words(n) };
    }
    case 3:
      assert.deepEqual(unpack(payload), [pid]);
      assert.equal(status, 37);
      return { body: words(status) };
    case 4:
      [finalExit] = unpack(payload);
      return {};
    default: throw new Error(`unexpected terminal op ${op}`);
  }
}

function exerciseIme(app, short, delayedJob = false, staged = false, revokeInstall = false, cold = false) {
  const hiddenProbe = !short && !delayedJob && !staged && !cold;
  const pid = 74;
  const imeIn = 61;
  const imeOut = 62;
  const ctlOut = 63;
  const ctlIn = 64;
  const keyToken = (code, mods = 0) => code + mods * 2097152 + 536870912;
  const shiftTap = 3*536870912 + 1114112 + 225;
  const toggle = staged ? shiftTap : keyToken(105, 2);
  const dictionary = keyToken(100, staged ? 5 : 2);
  let switchRounds = 0, switchStatus = false, switchStarted = 0;
  const requests = [];
  const management = [];
  const writes = [];
  let managementBytes = 0;
  let controlNumber = 0;
  let jobGap = 0;
  let expiredRevokedFocus = false;
  let mixedWatchFailed = false;
  let verifiedPair = false;
  let expiredReload = false;
  let loadRounds = 0;
  let loadStarted = 0;
  let duringLoad = false;
  let installRevoked = false;
  let revokedIdle = false;
  let deniedChecks = 0;
  let resumedFocus = 0;
  let foreign = false;
  let revoked = false;
  let selectionGap = 0;
  let focusBeforeGap = 0;
  let failedPrefix = 0;
  let timedPrefix = 0;
  let lostWrites = 0;
  let budgetTimeouts = 0;
  let controlExpires = 0;
  let watchDeadline = 0;
  let expiredImeWrite = false;
  let coldAuth = 0;
  let coldTimeouts = 0;
  let originalUntil = 0;
  let startupConfirmed = false;
  const startupControls = [16, 18, 19];
  const startupReplies = [];
  let startupFocus = 0;
  const offered = new Set();
  const live = new Map();
  const pipeReady = new Map();
  const toApp = [];
  const fromApp = [];
  const lines = [];
  const delivered = [];
  const observed = [];
  let instance;
  let status = null;
  let exited;
  let serial = 100;
  let imeJob = 1;
  let rejectedOldKey = false;
  let cutInput = false;
  let opens = 0;
  let displayOpens = 0;
  let switched = false;
  let visible = 1;
  let notice = false;
  let inputFd = 0;
  let displayFd = 0;
  let inputEpoch = 200;
  let focus = false;
  let requestStep = 0;
  let imeClock = 5000;
  let overlayTick = false;
  let overlayFrame = false;
  let failureCount = 0;
  let response = Buffer.alloc(0);
  let request = Buffer.alloc(0);
  let command = Buffer.alloc(0);
  let probeFragment = false;
  let probeCompleted = false;
  let probeInputMode = 'text';
  let hiddenProbeInstalled = false;
  let hiddenProbeRestored = false;
  let probeIdentityGap = 0;
  let candidateFragment = false;
  let candidateCompleted = false;
  let nkeys = '';
  let page = 0;
  let catalog = false;
  let enabled = false;
  let revision = 20;
  function frame(op, seq, ctx, ep, arg, extra, body = Buffer.alloc(0)) {
    return Buffer.concat([words(0x314d495a, op, seq, ctx, ep, BigInt.asUintN(64, BigInt(arg)), extra, body.length), body]);
  }
  function feedService(bytes) {
    assert.ok(jobGap !== 1 && selectionGap !== 1, 'request sent without foreground identity');
    assert.ok(visible && !foreign, 'request sent without visible foreground identity');
    const [magic, op, seq, ctx, ep, arg, extra, size] = unpack(bytes);
    assert.equal(magic, 0x314d495a);
    assert.equal(size, 0);
    if (probeInputMode !== 'text' && hiddenProbeRestored) {
      // The child later leaves an established text context for a second
      // hidden prompt. The only valid frame here is the revocation (Blur).
      assert.equal(probeInputMode, 'secret');
      assert.deepEqual([op, ctx, arg, extra], [2, 0, 0, 0]);
      assert.ok(seq > 0 && ep > 0);
    } else if (probeInputMode !== 'text') {
      assert.deepEqual([op, seq, ctx, ep, arg, extra], probeInputMode === 'secret' ? [20, 0, 0, 0, 1, 0] : [21, 0, 0, 0, 2, 0],
        'only context-free startup work may go to the IME during hidden input');
    }
    requests.push({ op, seq, ctx, ep, arg, extra });
    let body = Buffer.alloc(0);
    let result = 0;
    let replyExtra = 0;
    if (staged && op === 3 && arg === dictionary) {
      assert.equal(extra,1); assert.ok(enabled && catalog && ctx && ep);
      switchStarted = imeClock; switchRounds = 1;
      result = -115; replyExtra = 30;
      command = frame(16,0,0,0,0,0); offered.add(2); noticeChange();
      fromApp.push(Buffer.from('live during dictionary switch\r\n'));
    } else if (switchRounds && op >= 20) {
      assert.deepEqual([op,seq,ctx,ep,arg,extra],[switchRounds===4 ? 21 : 20,0,0,0,29+switchRounds,0]);
      switchRounds++;
      if (op===21) {
        assert.ok(switchStatus && hasLine('live during dictionary switch') && imeClock-switchStarted > 500000000);
        replyExtra=3; body=Buffer.from('other');
      } else { result=switchRounds===4 ? 4 : 3; replyExtra=29+switchRounds; }
    } else if (staged && live.has(ctlIn) && op >= 19) {
      if (!loadRounds) loadStarted = imeClock;
      assert.deepEqual([op, seq, ctx, ep, arg, extra], [loadRounds === 0 ? 19 : loadRounds === 4 ? 21 : 20, 0, 0, 0,
        loadRounds === 0 ? 0 : 1 + loadRounds, 0]);
      loadRounds++;
      if (op === 21) {
        assert.ok(duringLoad && imeClock - loadStarted > 500000000);
        catalog = true; replyExtra = 1; body = Buffer.from('fixture');
      } else {
        result = loadRounds === 4 ? 4 : 3;
        replyExtra = loadRounds + 1;
      }
    } else if (op === 19) {
      assert.deepEqual([seq, ctx, ep, arg, extra], [0, 0, 0, 0, 0]);
      result = hiddenProbe ? 3 : 4; replyExtra = 1;
    } else if (hiddenProbe && op === 20) {
      result = 4; replyExtra = 2;
    } else if (op === 21) {
      assert.deepEqual([seq, ctx, ep, arg, extra], [0, 0, 0, hiddenProbe ? 2 : 1, 0]);
    } else if (op >= 16) {
      assert.deepEqual([seq, ctx, ep, arg, extra], [0, 0, 0, 0, 0]);
      if (op === 17) catalog = true;
      replyExtra = catalog ? 1 : 0;
      body = catalog ? Buffer.from('fixture') : body;
    } else if (op === 2) { nkeys = ''; page = 0; }
    else if (op === 4) {
      assert.equal(extra, revision, 'confirm did not use displayed revision');
      assert.equal(arg, 0);
      result = 2;
      body = Buffer.from('妮');
      nkeys = ''; page = 0;
    } else {
      if (op === 1) { nkeys = ''; page = 0; }
      else if (op === 3 && arg === toggle) enabled = !enabled;
      else if (op === 3 && catalog && enabled) nkeys += String.fromCodePoint(arg % 2097152);
      else if (op === 6) page++;
      else assert.fail(`unexpected composition request ${op}/${arg}`);
      const candidate = page === 0 ? '你' : '妮';
      body = Buffer.concat([words(nkeys.length, page, nkeys ? 2 : 0, nkeys ? 1 : 0, catalog ? (enabled ? 3 : 1) : 0, toggle, dictionary, 0),
        Buffer.from(nkeys), ...(nkeys ? [text(candidate)] : [])]);
      result = 1;
      replyExtra = ++revision;
    }
    assert.equal(response.length, 0, 'more than one outstanding service request');
    response = frame(op + 128, seq, ctx, ep, result, replyExtra, body);
  }
  function raw(action, hid, mods = 0, value = '') {
    return Buffer.concat([words(1, inputEpoch, 1, 56 + Buffer.byteLength(value)), words(++sequence, 5000, 1, hid, action, mods), text(value)]);
  }
  const typed = (letters) => [...letters].flatMap(ch => [raw(1, ch.charCodeAt(0) - 93), raw(5, 0, 0, ch), raw(2, ch.charCodeAt(0) - 93)]);
  const prefix = '\x1b[?0uecho one\re';
  const beforeLoad = staged ? prefix.slice(0, -1) : prefix;
  const ptyInput = () => Buffer.concat(delivered).toString();
  const selections = () => requests.filter(r => r.op === 4).length;
  const updates = () => requests.filter(r => r.op === 1).length;
  const hasLine = (match) => lines.some(line => line.includes(match));
  const left = () => raw(1,225,1), up = () => raw(2,225);
  const right = () => raw(1,229,1), rightUp = () => raw(2,229);
  const toggles = () => requests.filter(r => r.op===3 && r.arg===toggle).length;
  const shiftCases = () => [
    up(), left(),raw(1,4,1),raw(2,4,1),up(), left(),raw(1,30,1),up(),raw(2,30),
    left(),right(),raw(2,225,1),rightUp(), left(),raw(3,225,1),up(),
    right(),raw(6,0),rightUp(), left(),raw(4,0,0,'preview'),up(), left(),raw(5,0,0,'\t'),up(),
    left(),Buffer.concat([words(2,inputEpoch,3,96),words(++sequence,5000,1,1,1,0,0,0,0,0,0,0)]),up(),
    left(),raw(1,224,3),raw(1,25,3),raw(2,25,3),raw(2,224,1),up(),
    raw(1,224,2),raw(1,225,3),raw(2,224,1),up(),
    raw(1,4),left(),up(),raw(2,4),left(),raw(1,225,1),up(),
    left(),raw(6,0),up(),left(),up(),up()
  ];
  const input = [
    [() => true, () => typed('o')],
    [() => cutInput, () => [words(5, inputEpoch, 0, 0), raw(5, 0, 0, 'echo one'), raw(1, 40)]],
    [() => staged ? loadRounds === 2 && response.length > 0 : probeFragment,
      () => hiddenProbe ? [raw(4, 0, 0, '未提交'), ...typed('e')] : typed('e')],
    [() => managementBytes === 71 && updates() >= (delayedJob ? 4 : staged ? 3 : 2) && response.length === 0 && !live.has(ctlIn)
      && (!short || controlNumber === 3), () => {
        if (!staged) return [raw(1, 12, 4)];
        fromApp.push(Buffer.from('\x1b]1337;TextInput=secret\x07'));
        return [left()];
      }],
    ...(staged ? [
      [() => requests.at(-1)?.op===2 && !response.length, () => {
        assert.equal(toggles(),0,'press alone must not toggle');
        fromApp.push(Buffer.from('\x1b]1337;TextInput=text\x07'));
        return [up(),left(),up(),right()];
      }],
      [() => requests.at(-1)?.op===1 && !response.length, () => {
        assert.equal(toggles(),0,'secret input must not toggle');
        return [rightUp(), ...shiftCases()];
      }],
      [() => toggles()===1 && !response.length, () => [right()]],
      [() => toggles()===1 && !response.length, () => [rightUp()]],
      [() => toggles()===2 && !response.length, () => [left(),up()]],
      [() => toggles()===3 && enabled && !response.length, () => [left(),raw(1,224,3),raw(1,7,3),raw(2,7,3),raw(2,224,1),up()]],
    ] : []),
    [() => enabled && (!staged || switchRounds===5 && !response.length), () => typed('ni')],
    [() => overlayFrame, () => [raw(1, 78)]],
    [() => hasLine('[2] ni 1:妮'), () => [raw(1, 40)]],
    ...(!short ? [
      [() => selectionGap === 2 && updates() > focusBeforeGap && response.length === 0, () => [...typed('ni'), raw(1, 78)]],
      [() => page === 1 && selections() === 1, () => [raw(1, 40)]],
    ] : []),
    [() => failureCount === 1 && updates() > (short ? 3 : focusBeforeGap + 1) && response.length === 0, () => [...typed('ni'), raw(1, 78)]],
    [() => page === 1 && selections() === (short ? 1 : 2), () => [raw(1, 40)]],
    [() => ptyInput() === `${prefix}妮`, () => typed('z')],
    [() => hasLine('ime finished') && (foreign || revoked) && !live.has(imeIn), () => [raw(1, 76, 4)]],
    [() => switched && visible, () => typed('q')],
  ];
  function noticeChange() { serial++; notice = true; }
  function childHandler(op, payload) {
    if (op === 7) return toApp.length ? output(readQueue(toApp, unpack(payload)[1])) : null;
    if (op === 8) {
      assert.equal(unpack(payload.subarray(0, 16))[0], 1);
      fromApp.push(payload.subarray(16));
      return { body: words(payload.length - 16) };
    }
    assert.equal(op, 4);
    [status] = unpack(payload);
    return {};
  }
  function handle(op, payload, deadline) {
    observed.push(op);
    if (op === 5) return payload.equals(Buffer.concat([words(1), text('/etc/terminal.conf')])) ? { status: 10 } : { body: words(40) };
    if (op === 22) {
      const [endpoint] = unpack(payload);
      if (endpoint === 8) return { body: words(session) };
      assert.equal(visible, 1);
      if (endpoint === 4) { opens++; inputFd = nextLease(); inputEpoch++; focus = true; return { body: words(inputFd) }; }
      assert.equal(endpoint, 7, 'unexpected ancillary service during sensitive input');
      displayOpens++;
      displayFd = nextLease();
      return { body: words(displayFd) };
    }
    if (op === 45) return { body: words(master, slave) };
    if (op === 46) return { body: words(40, 5, probeInputMode === 'text' ? 7 : 0, pid) };
    if (op === 41) return { body: words(imeClock, 0) };
    if (op === 88) {
      if (cold && requests.length === 1 && pipeReady.get(imeIn) === 2) {
        // The first Install coincides with a long foreground lookup. A
        // scheduler timeout on a fresh pipe must not publish a lone byte.
        imeClock += 22000000;
        coldAuth++;
      }
      if (delayedJob && probeCompleted && requests.length === 1 && probeIdentityGap === 0) {
        probeIdentityGap = 1;
        return { status: 3 };
      }
      if (jobGap === 1 || selectionGap === 1) { deniedChecks++; return { status: 3 }; }
      return { body: words(foreign ? 5678 : 1234, 1234) };
    }
    if (op === 87) {
      assert.ok(jobGap !== 1 && selectionGap !== 1, 'took an offer without authorization');
      assert.equal(probeInputMode, 'text', 'took a new IME offer during hidden input');
      const [fd, channel] = unpack(payload);
      assert.equal(fd, master);
      if (!offered.delete(channel)) return { status: 10 };
      const pair = channel === 1 ? [imeIn, imeOut] : [ctlOut, ctlIn];
      if (channel === 2) controlNumber++;
      for (const handle of pair) live.set(handle, true);
      return { body: words(...pair, 1234) };
    }
    if (op === 77) {
      assert.equal(payload.readBigInt64LE(), -1n);
      switched = true; visible = 0; noticeChange();
      return {};
    }
    if (op === 2) { instance = program(app, [], ['/bin/editor'], [], childHandler); return { body: words(pid) }; }
    if (op === 6) {
      const [fd] = unpack(payload);
      if (fd === imeIn || fd === imeOut) assert.ok(foreign || revoked, `resident service lost in job gap ${jobGap}`);
      live.delete(fd); return {};
    }
    if (op === 3) { assert.equal(status, 41); return { body: words(status) }; }
    if (op === 4) { [exited] = unpack(payload); return {}; }
    if (op === 28) {
      if (probeIdentityGap === 1) {
        assert.ok(live.has(imeIn) && live.has(imeOut), 'completed probe closed during a transient identity gap');
        probeIdentityGap = 2;
        noticeChange();
      }
      watchDeadline = deadline;
      if (instance && status === null) {
        try {
          const result = instance.core.runSlice(500000);
          assert.equal(result.kind, 'halt', result.fault?.message);
        } catch (error) {
          if (!(error instanceof Zcp3ServiceWait)) throw error;
        }
      }
      const items = unpack(payload);
      if (hiddenProbeInstalled && !hiddenProbeRestored) {
        assert.equal(probeInputMode, 'secret-paste');
        assert.ok(!items.includes(imeIn), 'installed IME must not send Focus during hidden input');
        assert.equal(ptyInput(), beforeLoad, 'hidden commit must reach only the PTY');
        fromApp.push(Buffer.from('\x1b]1337;TextInput=off\x07\x1b]1337;TextInput=text\x07'));
        hiddenProbeRestored = true;
      }
      if (revokeInstall && loadRounds === 4 && !installRevoked && !command.length && items.includes(imeIn)) {
        installRevoked = true;
        imeJob++; noticeChange();
      }
      if (installRevoked && !live.has(ctlIn) && !managementBytes) {
        assert.ok(!catalog && loadRounds === 4 && !request.length, 'old Install reached the resident');
        assert.ok(!requests.some((r, index) => index > 1 && r.op === 21));
        revokedIdle = true;
        return null;
      }
      if (delayedJob && !mixedWatchFailed && jobGap === 3 && managementBytes === 71 && updates() >= 3 && live.has(imeOut) && !live.has(ctlOut) && !request.length && !response.length) {
        mixedWatchFailed = true;
        return {status:9}; // A different lease went stale in the same watch.
      }
      if (delayedJob && mixedWatchFailed && !verifiedPair && items.length === 4 && items[0] === imeIn) {
        assert.deepEqual(items, [imeIn, 6, imeOut, 5]);
        assert.ok(deadline > imeClock && deadline <= imeClock + 16000000);
        verifiedPair = true;
        return {body:words(2, 0)};
      }
      if (delivered.length && requests.length === 0 && !live.has(imeIn)) {
        offered.add(1); serial++; noticeChange(); // unrelated coalesced offer notices
        if (cold) {
          command = frame(startupControls[0], 0, 0, 0, 0, 0);
          offered.add(2); noticeChange(); // shell's first Status races probe
        }
      }
      if (cold && startupReplies.length > 0 && startupReplies.length < startupControls.length
          && !command.length && !live.has(ctlIn) && !offered.has(2)) {
        command = frame(startupControls[startupReplies.length], 0, 0, 0, 0, 0);
        offered.add(2); noticeChange();
      }
      if (cold && startupConfirmed && !live.has(ctlIn) && startupFocus < 2) {
        if (startupFocus === 0) {
          visible = 0; startupFocus = 1; noticeChange();
        } else if (!notice) {
          assert.ok(live.has(imeIn) && live.has(imeOut), 'cutting away must not close an authorized startup');
          assert.ok(!items.includes(imeIn) && !items.includes(imeOut), 'background must not drive startup pipes');
          imeClock += 900000000; // More than a frame budget, while suspended.
          visible = 1; startupFocus = 2; noticeChange();
        }
      }
      if (!jobGap && updates() === 1 && response.length > 0 && response.length < 128) {
        // A short-lived foreground group exits halfway through an old Focus reply.
        jobGap = 1; imeJob++; noticeChange();
        if (delayedJob) {
          imeClock += 800000000;
          expiredRevokedFocus = true;
        }
      } else if (jobGap === 1 && deniedChecks && !response.length) {
        jobGap = 2; imeJob++; noticeChange();
        fromApp.push(Buffer.from('\x1b]1337;TextInput=text\x07'));
      } else if (jobGap === 2 && updates() >= 2 && !response.length) {
        resumedFocus = requests.findLast(r => r.op === 1).ep;
        jobGap = 3;
      }
      if (!foreign && !revoked && hasLine('ime finished')) {
        if (short) revoked = true;
        else foreign = true;
        imeJob++; noticeChange();
      }
      if (!short && selections() === 1 && !selectionGap && response.length === 3) {
        // The old Select header is complete, but its UTF-8 body is late.
        selectionGap = 1; focusBeforeGap = updates(); imeJob++; noticeChange();
      } else if (selectionGap === 1 && !response.length) {
        assert.equal(ptyInput(), prefix);
        selectionGap = 2; imeJob++; noticeChange();
        fromApp.push(Buffer.from('\x1b]1337;TextInput=text\x07'));
      }
      if (requestStep === (staged ? 2 : 3) && jobGap === 3 && probeCompleted && ptyInput() === beforeLoad && !command.length && !live.has(ctlIn)
          && (controlNumber === 0 || cold && startupConfirmed && controlNumber === startupControls.length || short && controlNumber < 3 || delayedJob && controlNumber === 1 && expiredReload)) {
        command = frame(staged ? 19 : cold || controlNumber === 0 || delayedJob ? 17 : 16, 0, 0, 0, 0, 0); offered.add(2); noticeChange();
      }
      if (switched && !visible && !notice) { visible = 1; noticeChange(); }
      if (delayedJob && !expiredReload && requests.at(-1)?.op === 17 && response.length > 0) {
        assert.ok(deadline > 0 && deadline <= imeClock + 500000000);
        expiredReload = true;
        imeClock += 600000000;
        return {status:13};
      }
      pipeReady.clear();
      const result = [];
      for (let at = 0; at < items.length; at += 2) {
        const [fd, mask] = items.slice(at, at + 2);
        let events = 0;
        if (fd === master) events = (fromApp.length ? 1 : status !== null ? 4 : 0) | (mask & 2);
        else if (fd === session) events = notice ? 1 : 0;
        else if (fd === inputFd) events = visible && (!fromApp.length || requestStep === 1)
          && (focus || input[requestStep]?.[0]()) ? mask & 1 : 0;
        else if (fd === imeIn) events = revoked ? 4 : cold && requests.length === 1 && startupFocus !== 2 ? 0 : mask & 2;
        else if (fd === imeOut) {
          const probeReady = !probeFragment || probeCompleted || (hasLine('live with IME half-frame') && ptyInput() === beforeLoad);
          const candidateReady = !candidateFragment || candidateCompleted || hasLine('live during candidate');
          events = revoked ? 4 : response.length && probeReady && candidateReady ? mask & 1 : switched && live.has(imeOut) ? 4 : 0;
          if (staged && loadRounds === 2 && !duringLoad) events = 0;
        }
        else if (fd === ctlIn) events = command.length ? 1 : 0;
        else if (fd === ctlOut) events = 2;
        else assert.equal(fd, displayFd);
        if ([imeIn, imeOut, ctlIn, ctlOut].includes(fd)) pipeReady.set(fd, events);
        result.push(events);
      }
      if (controlNumber === 3 && timedPrefix === 1 && live.has(ctlOut) && imeClock < controlExpires) {
        // Leave exactly 1 ms in the original transaction when the pipe next
        // becomes writable. Its next attempt must use that shorter budget.
        imeClock = controlExpires - 1000000;
        if (deadline <= imeClock) return { status: 13 };
      }
      if (!result.some(Boolean) && hasLine('[1] ni 1:你') && !overlayTick) {
        assert.equal(deadline, imeClock + 500000000);
        imeClock = deadline;
        overlayTick = true;
        return { status: 13 };
      }
      assert.ok(result.some(Boolean), `IME scenario stalled at input ${requestStep}, requests=${JSON.stringify(requests)}, display=${lines.join('|')}`);
      return { body: words(...result) };
    }
    if (op === 7) {
      const [fd, n] = unpack(payload);
      if (fd === 40) {
        if (live.has(fd)) return output(Buffer.alloc(0));
        live.set(fd, true); return output(Buffer.from('9=Alt+Delete\n'));
      }
      if (fd === session) { notice = false; return output(words(serial, visible, imeJob)); }
      if (fd === displayFd) return output(words(40, 5, 8, 16, 1, inputEpoch));
      if (fd === master) {
        const chunk = readQueue(fromApp, n);
        if (hiddenProbe && chunk.includes(Buffer.from('TextInput=secret\x07'))) probeInputMode = 'secret';
        if (hiddenProbe && chunk.includes(Buffer.from('TextInput=secret-paste'))) probeInputMode = 'secret-paste';
        if (hiddenProbeRestored && (chunk.includes(Buffer.from('TextInput=text')) || chunk.includes(Buffer.from('TextInput=off')))) probeInputMode = 'text';
        return output(chunk);
      }
      if (fd === inputFd) {
        if (focus) { focus = false; return output(words(3, inputEpoch, 0, 0)); }
        return output(Buffer.concat(input[requestStep++][1]()));
      }
      if (fd === imeOut || fd === ctlIn) {
        assert.ok(pipeReady.get(fd) & 1, 'a second pipe read without a fresh readiness event would park');
        pipeReady.delete(fd);
        const source = fd === imeOut ? response : command;
        const piece = source.subarray(0, Math.min(n, short ? 1 : 19));
        assert.ok(piece.length);
        if (fd === imeOut) {
          if (switchRounds>=2 && switchRounds<=4 && response.length===64) {
            assert.ok(watchDeadline>imeClock && watchDeadline<=imeClock+500000000);
            imeClock+=200000000;
          }
          if (staged && loadRounds > 0 && loadRounds <= 4 && response.length === 64) {
            assert.ok(watchDeadline > imeClock && watchDeadline <= imeClock + 500000000);
            imeClock += 200000000;
          }
          if (!probeFragment && requests.length === 1) {
            probeFragment = true;
            fromApp.push(Buffer.from((hiddenProbe ? '\x1b]1337;TextInput=secret\x07\x1b[?2004l' : '') + 'live with IME half-frame\r\n'));
          } else if (!probeCompleted) {
            assert.ok(hasLine('live with IME half-frame'));
            assert.equal(ptyInput(), beforeLoad);
          }
          if (!candidateFragment && requests.at(-1).arg === keyToken(110)) {
            candidateFragment = true;
            fromApp.push(Buffer.from('live during candidate\r\n'));
          } else if (candidateFragment && !candidateCompleted) assert.ok(hasLine('live during candidate'));
          response = source.subarray(piece.length);
          if (probeFragment && response.length === 0) probeCompleted = true;
          if (hiddenProbe && response.length === 0) {
            if (requests.length === 2 && requests.at(-1).op === 20) {
              fromApp.push(Buffer.from('\x1b]1337;TextInput=secret-paste\x1b\\'));
              noticeChange(); // A scope notice must recheck the resident, without taking new offers.
            }
            if (requests.length === 3 && requests.at(-1).op === 21) hiddenProbeInstalled = true;
          }
          if (candidateFragment && response.length === 0) candidateCompleted = true;
        } else {
          command = source.subarray(piece.length);
          if (!command.length) controlExpires = imeClock + 500000000;
        }
        return output(piece);
      }
    }
    if (op === 8 || op === 85) {
      const head = op === 85 ? 32 : 16;
      const fields = unpack(payload.subarray(0, head));
      const fd = fields[0];
      const data = payload.subarray(head);
      if (fd === imeIn || fd === ctlOut) {
        assert.ok(jobGap !== 1 && selectionGap !== 1 && !foreign, 'pipe publication without confirmed identity');
        assert.equal(pipeReady.get(fd), 2);
        pipeReady.delete(fd);
        assert.ok(live.has(fd), 'write attempted on a discarded stream');
        assert.ok(deadline > 0 && deadline <= imeClock + 16000000, 'write exceeded UI budget');
        assert.ok(deadline <= watchDeadline, 'write extended the active deadline');
        writes.push({ fd, length: data.length, deadline, at: imeClock, controlNumber });
        if (deadline <= imeClock) {
          assert.equal(fd, imeIn, 'unexpected expired attempt');
          expiredImeWrite = true;
          return { status: 13 };
        }
      }
      if (fd === imeIn) {
        if (cold && requests.length === 1) {
          assert.equal(data.length, 64);
          assert.ok(deadline > imeClock, 'stale write deadline after checking the foreground');
          assert.ok(watchDeadline <= imeClock + 500000000);
          if (!coldTimeouts) {
            originalUntil = watchDeadline;
            coldTimeouts++;
            imeClock = deadline;
            return {status:13};
          }
          assert.equal(watchDeadline, originalUntil, 'an unpublished attempt cannot extend Install');
        }
        assert.equal(data.length, expiredImeWrite ? 1 : 64 - request.length);
        expiredImeWrite = false;
        const accepted = short ? data.subarray(0, 1) : data;
        request = Buffer.concat([request, accepted]);
        if (request.length === 64) { feedService(request); request = Buffer.alloc(0); }
        return { body: words(accepted.length) };
      } else if (fd === ctlOut) {
        if (switchRounds) {
          assert.equal(data.length,64); assert.equal(data.readBigUInt64LE(8),144n);
          assert.equal(data.readBigInt64LE(40),-115n); switchStatus=true;
          return {body:words(64)};
        }
        if (cold && controlNumber <= startupControls.length) {
          const operation = startupControls[startupReplies.length];
          const [magic, replyOp, seq, ctx, ep, , extra, length] = unpack(data);
          assert.deepEqual([magic, replyOp, seq, ctx, ep, extra, length], [0x314d495a, operation + 128, 0, 0, 0, 0, 0]);
          assert.equal(data.readBigInt64LE(40), -115n);
          assert.ok(imeClock < controlExpires && requests.length === 1, 'loading reply must precede Install, without forwarding management');
          startupReplies.push(operation);
          startupConfirmed = startupReplies.length === startupControls.length;
          return {body:words(64)};
        }
        if (staged && loadRounds <= 4) {
          assert.equal(data.length, 64);
          assert.deepEqual(unpack(data), [0x314d495a, loadRounds === 1 ? 147 : 148, 0, 0, 0,
            loadRounds === 4 ? 4 : 3, loadRounds + 1, 0]);
          command = frame(loadRounds === 4 ? 21 : 20, 0, 0, 0, loadRounds + 1, 0);
          return {body: words(64)};
        }
        if (controlNumber === 2 && short) {
          if (failedPrefix === 0) { failedPrefix++; return { body: words(1) }; }
          assert.equal(data.length, 70);
          assert.equal(lostWrites++, 0, 'ambiguous completion was retried');
          return { status: 15 }; // LOST: completion is unknown
        }
        if (controlNumber === 3 && short) {
          if (timedPrefix === 0) { timedPrefix++; return { body: words(1) }; }
          assert.equal(data.length, 70);
          assert.equal(deadline, controlExpires);
          imeClock = deadline;
          timedPrefix++;
          return { status: 13 };
        }
        if (short && managementBytes === 0 && budgetTimeouts === 0) {
          assert.equal(data.length, 71);
          budgetTimeouts++;
          imeClock = deadline;
          return { status: 13 }; // writable but atomic frame does not fit
        }
        assert.equal(data.length, short && managementBytes === 0 ? 1 : 71 - managementBytes);
        const accepted = short ? data.subarray(0, 1) : data;
        management.push(accepted);
        managementBytes += accepted.length;
        return { body: words(accepted.length) };
      }
      else if (fd === master) {
        assert.equal(op, 85);
        assert.ok(jobGap !== 1 && selectionGap !== 1, 'PTY publication in identity gap');
        if (!short && data.toString() === '妮') assert.ok(selections() >= 2, 'replayed stale Select');
        assert.deepEqual(fields.slice(0, 3), [master, session, serial]);
        if (!rejectedOldKey) {
          assert.equal(data.toString(), 'o');
          rejectedOldKey = cutInput = true;
          imeJob++; noticeChange();
          fromApp.push(Buffer.from('\x1b[?u'));
          return { status: 9 };
        }
        if (data.toString() === '妮' && failureCount === 0) {
          failureCount++; serial += 2; notice = true; return { status: 9 };
        }
        if (staged && data.toString() === 'e') {
          assert.equal(loadRounds, 2);
          assert.ok(response.length && !catalog, 'English must pass before the outstanding load reply');
          duringLoad = true;
        }
        toApp.push(data); delivered.push(data);
      } else {
        assert.equal(fd, displayFd);
        if (overlayTick && !overlayFrame) {
          assert.deepEqual(unpack(data), [1, 0, 0, 0, 0, 0], 'blink rewrote the candidates or displayed the stale phase');
          overlayFrame = true;
        }
        for (let at = 48; at < data.length;) {
          const count = Number(data.readBigUInt64LE(at + 16));
          at += 24;
          let line = '';
          for (let j = 0; j < count; j++, at += 16) {
            const cp = Number(data.readBigUInt64LE(at));
            if (cp) line += String.fromCodePoint(cp);
          }
          lines.push(line.trimEnd());
        }
      }
      return { body: words(data.length) };
    }
    throw new Error(`unexpected IME scenario op ${op}`);
  }
  const { core } = program(term, libraries, ['/bin/term', '/bin/editor'], [], handle);
  try {
    let result;
    try { result = core.runSlice(20000000); }
    catch (error) {
      if (!revokeInstall || !(error instanceof Zcp3ServiceWait)) throw error;
      result = {kind:'service-wait'};
    }
    if (revokeInstall) {
      assert.equal(result.kind, 'service-wait', result.fault?.message);
      assert.ok(installRevoked && duringLoad && revokedIdle);
      console.log('PASS foreground job changed before Install: no old request or management confirmation');
      return;
    }
    assert.equal(result.kind, 'halt', result.fault?.message ?? result.kind);
    assert.equal(exited, 41);
    assert.equal(ptyInput(), `${prefix}妮zq`);
    assert.equal(selections(), short ? 2 : 3);
    if (!short) assert.equal(selectionGap, 2);
    assert.equal(failureCount, 1);
    assert.ok(rejectedOldKey && probeCompleted && candidateCompleted);
    if (hiddenProbe) {
      assert.ok(hiddenProbeInstalled && hiddenProbeRestored);
      assert.deepEqual(requests.slice(0, 4).map(r => r.op), [19, 20, 21, 1],
        'the existing probe must install in hidden input and Focus only after returning to text');
    }
    assert.ok(deniedChecks > 0 && resumedFocus > requests.find(r => r.op === 1).ep && (short ? revoked : foreign));
    assert.ok(overlayFrame);
    if (delayedJob) {
      assert.equal(probeIdentityGap, 2);
      assert.ok(expiredRevokedFocus && expiredReload && mixedWatchFailed && verifiedPair);
      assert.equal(controlNumber, 2);
      assert.equal(requests.filter(r=>r.op===17).length, 2, 'expired response must not satisfy the next reload');
    }
    assert.equal(opens, delayedJob || cold ? 3 : 2, 'job/offer notices reopened raw input');
    assert.equal(displayOpens, delayedJob || cold ? 3 : 2, 'job/offer notices reopened display');
    assert.ok(switched && observed.includes(77));
    assert.ok(!live.has(imeIn) && !live.has(imeOut) && !live.has(ctlIn) && !live.has(ctlOut));
    const reply = Buffer.concat(management);
    assert.deepEqual(unpack(reply.subarray(0, 64)), [0x314d495a, staged ? 149 : 145, 0, 0, 0, 0, 1, 7]);
    assert.equal(reply.subarray(64).toString(), 'fixture');
    if (short) {
      assert.deepEqual([controlNumber, failedPrefix, lostWrites, timedPrefix, budgetTimeouts], [3, 1, 1, 2, 1]);
    } else {
      assert.deepEqual(writes.filter(w => w.fd === imeIn).map(w => w.length), Array(requests.length + (cold ? 1 : 0)).fill(64));
      if (cold) {
        assert.equal(coldAuth, 2);
        assert.ok(startupConfirmed && startupFocus === 2 && coldTimeouts === 1);
        assert.deepEqual(startupReplies, startupControls);
        assert.deepEqual(requests.slice(0,3).map(r=>r.op), [19,21,1]);
        console.log('PASS coalesced login + management: Status, Stop and BeginLoad report loading; refocus resumes the same Install within its remaining budget');
      }
      assert.deepEqual(writes.filter(w => w.fd === ctlOut).map(w => w.length), staged ? [64,64,64,64,71,64] : cold ? [64,64,64,71] : [71]);
      if (staged) {
        assert.ok(switchStatus && switchRounds===5);
        console.log('PASS staged dictionary switch over 600 ms: responsive PTY, loading status and fresh tickets');
        assert.ok(duringLoad && loadRounds === 5);
        console.log('PASS 800 ms staged activation: English delivered while a step reply was withheld; only Install confirmed');
      }
      assert.ok(writes.every(w => w.deadline - w.at === 16000000));
    }
    assert.deepEqual(requests.filter(r => r.op === 3).map(r => r.arg), [toggle, ...(staged ? [toggle,toggle,dictionary] : []), ...Array(short ? 2 : 3).fill([keyToken(110), keyToken(105)]).flat()]);
    if (staged) console.log('PASS Shift taps on release only: left/right, repeats, chords, held letters, pointer, ComposeClear, secret boundaries and dictionary switch');
    console.log('PASS real ZCP3 terminal/user program: first command after job cut, raw/display lease stability, live PTY and English during an IME half-frame, reload, paging, guarded commit, secret and rebound console');
  } finally {
    fs.writeFileSync(path.join(work, cold ? 'ime-cold-wire.json' : staged ? 'ime-load-wire.json' : delayedJob ? 'ime-delayed-wire.json' : short ? 'ime-short-wire.json' : 'ime-wire.json'), JSON.stringify({ requests, observed, writes, lines, exited,
      opens, displayOpens, rejectedOldKey, probeCompleted, candidateCompleted, deniedChecks, resumedFocus, selectionGap, foreign, revoked, delivered: ptyInput() }, null, 2));
  }
}

try {
  const instance = program(term, libraries, args, env, terminalSvc);
  let verdict;
  for (let i = 0; i < 48; i++) {
    verdict = instance.core.runSlice(2000000);
    if (verdict.kind !== 'yield' && verdict.kind !== 'limit') break;
  }
  assert.equal(verdict.kind, 'halt', verdict.fault?.message ?? `terminal stopped at input step ${inputStep} with ${operations.length} clipboard operations`);
  assert.equal(finalExit, 37);
  assert.deepEqual(Buffer.concat(allKeys), Buffer.concat([afterHidden, Buffer.from([13]), textPasteFrame, Buffer.from([22])]));
  assert.equal(copied, 'app');
  assert.equal(operations.length, replies.length);
  assert.ok(operations[2].revoked && operations[2].received > 48 && operations[2].received < operations[2].response.length);
  assert.ok(operations[3].revoked && operations[3].received === 0);
  assert.ok(operations[4].revoked && operations[4].received > 48 && operations[4].received < operations[4].response.length);
  assert.equal(operations[5].received, operations[5].response.length, 'automatic paste requires a complete reply');
  assert.equal(operations[6].received, operations[6].response.length, 'lone CR must be rejected after receiving the complete reply');
  assert.equal(operations[7].received, operations[7].response.length, 'multiline text without bracketed paste must be rejected');
  assert.ok(snapshots.some(line => line.startsWith('Unsafe or oversized')), 'lone CR did not produce a paste rejection');
  assert.equal(operations[8].received, 0, 'Alt+Esc must cancel a ready clipboard reply before reading it');
  assert.equal(operations[9].received, 0, 'secret OSC must cancel a ready clipboard reply before reading it');
  for (const operation of operations.slice(10, 17)) assert.equal(operation.received, operation.response.length);
  assert.ok(operations[17].received > 48 && operations[17].received < operations[17].response.length,
    'leaving the hidden prompt must cancel a partial reply');
  assert.ok(hiddenUidChanged && hiddenUidRestored && operations[18].received === operations[18].response.length,
    'a complete hidden result must be discarded when the foreground identity changes before writing');
  assert.ok(hiddenEchoEnabled && hiddenEchoDisabled && operations[19].received === operations[19].response.length,
    'a complete hidden result must be discarded when PTY echo becomes enabled before writing');
  assert.ok(hiddenFocusLost && operations[20].revoked && operations[20].received > 48
    && operations[20].received < operations[20].response.length, 'focus loss must cancel even a partially received hidden paste');
  assert.equal(operations[21].received, operations[21].response.length, 'same hidden prompt must accept a fresh shortcut after refocus');
  assert.ok(snapshots.some(line => line.startsWith('Pasted - press Enter')), 'hidden paste success hint was not painted');
  assert.ok(snapshots.every(line => !line.includes('T3!') && !line.includes('S4~')), 'hidden paste content appeared in the display');
  assert.ok(staleWatch && coalescedFocus);
  assert.equal(foregroundRestores, 2);
  assert.ok(resized && resizeModeRaced);
  assert.equal(staleDisplayWrites, 3);
  assert.equal(recoveredDisplayWrites, 3);
  assert.ok(snapshots.some(line => line.includes('app: 汉字')), snapshots.join('\n'));
  assert.ok(snapshots.some(line => line.includes('child done')), snapshots.join('\n'));
  assert.ok(snapshots.every(line => !/^(Authorize clipboard|Paste ready|Copy complete|Paste complete)/u.test(line)), snapshots.join('\n'));
  assert.ok(snapshots.some(line => line.startsWith('ALT-SUFFIX')), 'alternate screen did not display the output suffix');
  assert.ok(operations.every(item => closed.includes(item.fd)));
  assert.deepEqual(closed.slice(-4), [stdin, display, session, master]);
  console.log('PASS real Obr terminal + child ZCP3: clipboard fragments, focus/job isolation, hidden and text paste opt-ins, resize and child exit');
} finally {
  fs.writeFileSync(path.join(work, 'wire.json'), JSON.stringify({ traces, snapshots, finalExit }, null, 2));
}
if (!clipboardOnly) {
  const imeChild = compile([path.join(here, 'fixtures/term-session/ime-child.obr')], 'ime-child.zbin');
  exerciseIme(imeChild, false);
  exerciseIme(imeChild, true);
  exerciseIme(imeChild, false, true);
  exerciseIme(imeChild, false, false, true);
  exerciseIme(imeChild, false, false, true, true);
  exerciseIme(imeChild, false, false, false, false, true);
  console.log('PASS ZIM1 writes: one call per normal frame, 16 ms UI budget, one-byte short I/O, transaction timeout and ambiguous completion without replay');
}

function exerciseCursor(configured) {
  const period = configured ? 750 : 500;
  const config = Buffer.from('# cursor settings\r\nTERM_CURSOR_BLINK= 750\r\nTERM_CURSOR_BLINK=99\n');
  const origin = 1000000000;
  const at = ms => origin + ms * 1000000;
  let now = 0;
  let step = 0;
  let scope = 1;
  let visible = true;
  let focusEpoch = 290;
  let inputFd, displayFd, pty, rawInput, exit;
  let configRead = 0;
  const frames = [];
  const watches = [];
  const oscBlink = (value, end = '\x07') => `\x1b]1337;CursorBlink=${value}${end}`;
  const record = (kind, hid = 0, mods = 0) => {
    const body = kind === 1 ? words(++sequence, at(now), 1, hid, 1, mods, 0) : Buffer.alloc(0);
    return Buffer.concat([words(kind, focusEpoch, kind === 1 ? 2 : 0, body.length), body]);
  };
  // Each row asserts the watch's deadline and the frames emitted since the
  // previous event, then supplies one deterministic event (or a timeout).
  const cursor = (lit, row, col) => [focusEpoch, lit, row, col, 0, 0];
  const check = (lit, row = 0, col = 0) => assert.deepEqual(frames, [cursor(lit, row, col)]);
  const idle = () => assert.deepEqual(frames, []);
  const appOutput = value => { pty = Buffer.from(value); return master; };
  const input = (...records) => { rawInput = Buffer.concat(records); return inputFd; };
  const timeline = [
    [0, 0, () => assert.equal(frames.at(-1)[1], 0), () => input(record(3))],
    [1, period, () => check(1), () => appOutput('\x1b[5;1H\n\x1b[1;3H')],
    [period + 1, period + 1, () => assert.deepEqual(frames.at(-1).slice(1, 4), [1, 0, 2]), () => 0],
    [2 * period + 1, 2 * period + 1, () => check(0), () => 0],
    [3 * period + 1, 3 * period + 1, () => check(1, 0, 2), () => 0],
    [3 * period + 2, 4 * period + 1, () => check(0), () => input(record(1, 4))],
    [4 * period + 2, 4 * period + 2, () => check(1, 0, 2), () => 0],
    [4 * period + 3, 5 * period + 2, () => check(0), () => appOutput('\x1b[1;6H')],
    [4 * period + 4, 5 * period + 3, () => check(1, 0, 5), () => appOutput('\x1b[?12l')],
    [4 * period + 5, 0, idle, () => appOutput('\x1b[?12h' + oscBlink(250, '\x1b\\'))],
    [4 * period + 255, 4 * period + 255, idle, () => 0],
    [4 * period + 256, 4 * period + 505, () => check(0), () => appOutput('\x1b[?25l')],
    [4 * period + 257, 0, idle, () => appOutput('\x1b[?25h' + oscBlink(0))],
    [4 * period + 258, 0, () => check(1, 0, 5), () => appOutput(oscBlink(250))],
    [4 * period + 259, 4 * period + 508, idle, () => input(record(1, 75, 1))],
    [4 * period + 260, 0, () => assert.equal(frames.at(-1)[1], 0), () => input(record(1, 77, 1))],
    [4 * period + 510, 4 * period + 510, () => assert.deepEqual(frames.at(-1).slice(1, 4), [1, 0, 5]), () => {
      visible = false; scope++; return session;
    }],
    [4 * period + 600, 0, idle, () => { visible = true; scope++; return session; }],
    [4 * period + 601, 0, () => assert.equal(frames.at(-1)[1], 0), () => input(record(3))],
    [4 * period + 602, 4 * period + 851, () => check(1, 0, 5), () => appOutput('\x1b[?1049hVim')],
    [4 * period + 852, 4 * period + 852, () => assert.deepEqual(frames.at(-1).slice(1, 4), [1, 0, 3]), () => 0],
    [4 * period + 853, 4 * period + 1102, () => check(0), () => appOutput('\x1b[?1049l')],
    [4 * period + 854, 4 * period + 1103, () => assert.deepEqual(frames.at(-1).slice(1, 4), [1, 0, 5]), () => {
      pty = Buffer.alloc(0); return master;
    }],
  ];
  function handle(op, payload, deadline) {
    if (op === 5) {
      if (configured && payload.equals(Buffer.concat([words(1), text('/etc/terminal.conf')]))) return { body: words(40) };
      return { status: 10 };
    }
    if (op === 22) {
      const [endpt] = unpack(payload);
      if (endpt === 8) return { body: words(session) };
      assert.ok(visible);
      if (endpt === 4) { focusEpoch++; inputFd = nextLease(); return { body: words(inputFd) }; }
      assert.equal(endpt, 7);
      displayFd = nextLease();
      return { body: words(displayFd) };
    }
    if (op === 7) {
      const [fd, n] = unpack(payload);
      if (fd === 40) {
        const data = config.subarray(configRead, configRead + Math.min(n, 9));
        configRead += data.length;
        return output(data);
      }
      if (fd === session) return output(words(scope, Number(visible), 1));
      if (fd === displayFd) return output(words(25, 5, 8, 16, focusEpoch, focusEpoch));
      if (fd === inputFd) return output(rawInput);
      assert.equal(fd, master);
      return output(pty);
    }
    if (op === 8) {
      assert.equal(unpack(payload.subarray(0, 16))[0], displayFd);
      frames.push(unpack(payload.subarray(16, 64)));
      return { body: words(payload.length - 16) };
    }
    if (op === 28) {
      assert.ok(step < timeline.length, 'extra watch');
      const [time, due, verify, event] = timeline[step++];
      assert.equal(deadline, due === 0 ? 0 : at(due), `watch ${step}`);
      verify();
      watches.push({ time, due, frames: frames.splice(0) });
      now = time;
      const fd = event();
      if (!fd) { assert.equal(time, due); return { status: 13 }; }
      const items = unpack(payload);
      const events = items.filter((_, index) => index % 2 === 0).map(handle => Number(handle === fd));
      assert.equal(events.filter(Boolean).length, 1);
      return { body: words(...events) };
    }
    if (op === 41) return { body: words(at(now), 0) };
    if (op === 45) return { body: words(master, slave) };
    if (op === 2) return { body: words(pid) };
    if (op === 3) return { body: words(42) };
    if (op === 4) { [exit] = unpack(payload); return {}; }
    if (op === 6) return {};
    if (op === 88) return { body: words(1234, 1234) };
    if (op === 87) return { status: 10 };
    throw new Error(`unexpected cursor scenario op ${op}`);
  }
  const { core } = program(term, libraries, ['/bin/term', '/bin/editor'], [], handle);
  const result = core.runSlice(5000000);
  assert.equal(result.kind, 'halt', result.fault?.message);
  assert.equal(exit, 42);
  assert.equal(step, timeline.length);
  fs.writeFileSync(path.join(work, `cursor-${period}.json`), JSON.stringify(watches, null, 2));
}

if (!clipboardOnly) {
  exerciseCursor(false);
  exerciseCursor(true);
}

// A foreground command may exit between terminal() and setTerminal().
// The display stays live while the PTY has no foreground group. A second
// geometry replaces the first, and the shell's return is the only wakeup.
function exerciseResizeHandoff(denyStable) {
  let step = 0, group = pid + 1, exit, committed = false;
  const watches = [display, display, session, master];
  const painted = [];
  function handle(op, payload) {
    if (op === 5 || op === 87) return { status: 10 };
    if (op === 88) return { body: words(1234, 1234) };
    if (op === 22) return { body: words(({4: stdin, 7: display, 8: session})[unpack(payload)[0]]) };
    if (op === 45) return { body: words(master, slave) };
    if (op === 2) return { body: words(pid) };
    if (op === 3) return { body: words(42) };
    if (op === 4) { [exit] = unpack(payload); return {}; }
    if (op === 6) return {};
    if (op === 41) return { body: words(4000, 0) };
    if (op === 28) {
      const fd = watches[step++];
      assert.ok(fd, 'unexpected watch');
      if (fd === session) group = pid;
      const handles = unpack(payload).filter((_, i) => i % 2 === 0);
      assert.ok(handles.includes(fd));
      return { body: words(...handles.map(h => Number(h === fd))) };
    }
    if (op === 7) {
      const [fd] = unpack(payload);
      if (fd === session) return output(words(step + 1, 1, step + 1));
      if (fd === display) return output(words(25, 5 + step, 8, 16, epoch + step, 11));
      assert.equal(fd, master);
      return output(Buffer.alloc(0));
    }
    if (op === 46) return { body: words(25, 5, group === pid ? 0 : 7, group) };
    if (op === 47) {
      assert.ok(group > 0, 'never submit a resize to a retired foreground group');
      if (group !== pid) {
        assert.deepEqual(unpack(payload), [master, 25, 6, 7, group]);
        if (!denyStable) group = 0;
        return { status: 3 };
      }
      assert.deepEqual(unpack(payload), [master, 25, 7, 0, pid]);
      assert.ok(!committed);
      committed = true;
      return {};
    }
    if (op === 8) {
      if (denyStable && unpack(payload.subarray(0, 16))[0] === 2) {
        assert.equal(payload.subarray(16).toString(), 'term: session failed (-1)\n');
        return { body: words(payload.length - 16) };
      }
      assert.equal(unpack(payload.subarray(0, 16))[0], display);
      painted.push(unpack(payload.subarray(16, 24))[0]);
      return { body: words(payload.length - 16) };
    }
    assert.fail(`unexpected resize operation ${op}`);
  }
  const { core } = program(term, libraries, ['/bin/term', '/bin/editor'], [], handle);
  const result = core.runSlice(5000000);
  assert.equal(result.kind, 'halt', result.fault?.message);
  if (denyStable) {
    assert.equal(exit, 1);
    assert.equal(step, 1, 'a stable permission denial must not be deferred');
    return;
  }
  assert.equal(exit, 42);
  assert.ok(committed && painted.includes(epoch + 1) && painted.includes(epoch + 2));
  console.log('PASS resize during foreground exit: latest geometry committed on shell return');
}
if (!clipboardOnly) {
  exerciseResizeHandoff(true);
  exerciseResizeHandoff(false);
}

// Measure the production terminal between idle watches, excluding startup.
function measureKeys() {
  const inputFd = nextLease(), screen = nextLease();
  const echo = [Buffer.from('a'), Buffer.from('\b \b')];
  const expected = [Buffer.from('a'), Buffer.from([127])];
  let batch = -2, sent = false, readEcho = false, drawn = false;
  let scope = 1, job = 1, timedWrite = false, retried = false;
  let now = 1000000000, sampled = 0, start, end;
  const ops = [], results = [];
  const record = (action, hid, value = '') => Buffer.concat([
    words(1, 41, 1, 56 + Buffer.byteLength(value)), words(++sequence, now, 1, hid, action, 0), text(value),
  ]);
  const handle = (op, payload, deadline, core) => {
    if (batch >= 0 && batch < echo.length) ops.push(op);
    switch (op) {
      case 5: return { status: 10 };
      case 22: return { body: words(({ 4: inputFd, 7: screen, 8: session })[unpack(payload)[0]]) };
      case 45: return { body: words(master, slave) };
      case 2: return { body: words(pid) };
      case 41: sampled = now; return { body: words(now, 0) };
      case 88: return { body: words(1234, 1234) };
      case 87: return { status: 10 };
      case 28: {
        const watched = unpack(payload);
        const ready = (fd, mask = 1) => ({ body: words(...watched.filter((_, i) => i % 2 === 0).map((item, i) => {
          if (item !== fd) return 0;
          assert.ok(watched[i * 2 + 1] & mask);
          return mask;
        })) });
        if (batch === 2) { batch++; scope++; job++; return ready(session); }
        if (batch === 3) { batch++; return ready(inputFd); }
        if (batch === 4) return sent ? ready(master) : ready(master, 2);
        if (batch < 0 || drawn) {
          end = core.state().retired;
          if (drawn) results.push({ key: batch === 1 ? 'Backspace' : 'a', frames: ops.length,
            instructions: end - start, ops: ops.splice(0) });
          batch++;
          start = end;
          sent = readEcho = drawn = false;
          return ready(inputFd);
        }
        return ready(master, sent ? 1 : 2);
      }
      case 7: {
        const [fd] = unpack(payload);
        if (fd === session) return output(words(scope, 1, job));
        if (fd === screen) return output(words(110, 27, 8, 16, 1, 41));
        if (fd === inputFd) {
          now += 1000000;
          if (batch < 0) return output(words(3, 41, 0, 0));
          if (batch === 2) return output(Buffer.concat([record(1, 83), record(2, 83)]));
          if (batch === 4) return output(Buffer.concat([words(5, 41, 0, 0), record(1, 89), record(2, 89)]));
          return output(batch === 0 ? Buffer.concat([record(1, 4), record(5, 0, 'a'), record(2, 4)])
            : Buffer.concat([record(1, 42), record(2, 42)]));
        }
        assert.equal(fd, master);
        readEcho = true;
        return output(echo[batch] ?? Buffer.alloc(0));
      }
      case 85:
        assert.deepEqual(unpack(payload.subarray(0, 24)), [master, session, scope]);
        assert.deepEqual(payload.subarray(32), batch === 4 ? Buffer.from('\x1bOq') : expected[batch]);
        if (batch === 4 && !timedWrite) {
          assert.equal(deadline, sampled + 1000000);
          timedWrite = true;
          now = deadline;
          return { status: 13 };
        }
        if (batch === 4) { assert.equal(deadline, 0); retried = true; }
        sent = true;
        return { body: words(payload.length - 32) };
      case 8:
        assert.equal(unpack(payload.subarray(0, 8))[0], screen);
        if (readEcho) drawn = true;
        return { body: words(payload.length - 16) };
      case 3: return { body: words(0) };
      case 4:
      case 6: return {};
      default: assert.fail(`unexpected benchmark op ${op}`);
    }
  };
  const { core } = program(term, libraries, ['/bin/term', '/bin/editor'], [], handle);
  const result = core.runSlice(2000000);
  assert.equal(result.kind, 'halt', result.fault?.message ?? result.kind);
  assert.equal(results.length, 2);
  for (const { ops } of results) assert.deepEqual(ops, [41, 7, 85, 28, 41, 7, 8, 28]);
  assert.ok(timedWrite && retried, 'NumLock survived the job cut and its guarded key retried only after write readiness');
  fs.writeFileSync(path.join(work, 'key-cost.json'), JSON.stringify(results, null, 2));
  console.log('ZCP3 key costs:', JSON.stringify(results));
  console.log('PASS NumLock across a same-keyboard job cut, op85 timeout and ready-only retry');
}

if (!clipboardOnly) {
  measureKeys();
  console.log('PASS real ZCP3 cursor deadlines: default/config, cursor-only phases, key/motion, DEC 12/25, OSC, history and refocus');
}
