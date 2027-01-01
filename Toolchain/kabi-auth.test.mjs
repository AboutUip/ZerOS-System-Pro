import assert from 'node:assert/strict';
import { pbkdf2Sync } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { repo, bin, sys, work, compile, ZbinRuntime, words, text, unpack } from './fixtures/kabi-auth-runtime.mjs';

const salt = Buffer.from('test-only-salt!!');
const password = 'isolated-test';
const record = `$pbkdf2-sha256$v=1$i=256$s=${salt.toString('base64')}$h=${pbkdf2Sync(password, salt, 256, 32, 'sha256').toString('base64')}`;
function exercise(image, scenario, command = 'login') {
  const changing = command === 'passwd';
  const entry = 0x71000000n;
  const data = Buffer.alloc(4096);
  words(2, entry + 64n, 0, 0, entry + 96n).copy(data);
  words(entry + 120n, command.length, entry + 120n + BigInt(command.length), 5, 1, 1, 1).copy(data, 64);
  data.write(command + 'probe', 120);
  let flags = 7n, index = 0, output = '', tag = 0n;
  const replacement = 'test-only-'.repeat(8);
  const line = Buffer.from((scenario === 'wrong' ? 'other' : scenario === 'overflow' ? 'x'.repeat(129) : password) + '\n'
    + (changing ? `${replacement}\n${replacement}\n` : ''));
  const calls = [];
  const runtime = new ZbinRuntime({ extraMappings: [
    { kind: 'ram', start: entry, memory: data, readable: true, writable: false, executable: false },
  ], platform: { svc(sq, address, core) {
    const [ep, gen, queue, id, op, object, iv, ic, ov, oc, deadline, cq] = unpack(sq);
    assert.deepEqual([ep, gen, queue, id, object], [1n, 1n, 1n, ++tag, 0n]);
    const read = (a, n) => Buffer.from(core.memory.readRange(a, n));
    const vec = (a, n) => Array.from({ length: Number(n) }, (_, i) => unpack(read(a + 16n * BigInt(i), 16n)));
    const input = Buffer.concat(vec(iv, ic).map(([a, n]) => read(a, n)));
    let out = Buffer.alloc(0), status = 0;
    calls.push(Number(op));
    switch (Number(op)) {
      case 1: out = words(5, 4, 5, 1201, 1202); break;
      case 61:
        assert.deepEqual(input, words(1201));
        out = Buffer.concat([words(1201, 1202), text('probe'), text('/home/probe'), text('/os/sh')]); break;
      case 60:
        assert.deepEqual(input, text('probe'));
        out = Buffer.concat([words(1201, 1202), text('probe'), text('/home/probe'), text('/os/sh')]); break;
      case 62:
        assert.deepEqual(input, Buffer.concat([words(2), text('probe')]));
        if (scenario === 'denied') status = 3;
        else out = text(scenario === 'locked' ? '!' + record : scenario === 'malformed' ? record.replace('v=1', 'v=2') : record);
        break;
      case 46: out = words(80, 24, flags, 5); break;
      case 47:
        if (scenario === 'no-mode') status = 3;
        else flags = input.readBigUInt64LE(24);
        break;
      case 7:
        assert.equal(flags, 5n); assert.ok(index < line.length);
        out = Buffer.concat([words(1), line.subarray(index, ++index)]); break;
      case 8: output += input.subarray(16).toString(); out = words(input.length - 16); break;
      case 40:
        assert.deepEqual(input, words(16));
        if (scenario === 'no-entropy') status = 3;
        else out = Buffer.concat([words(16), salt]);
        break;
      case 64: {
        const digest = pbkdf2Sync(replacement, salt, 256, 32, 'sha256').toString('base64');
        const updated = record.split('$h=')[0] + '$h=' + digest;
        assert.deepEqual(input, Buffer.concat([words(2), text('probe'), text(updated)]));
        break;
      }
      case 66: assert.deepEqual(input, words(1201, 1202, 1)); out = words(71); break;
      case 67: assert.deepEqual(input, words(71)); break;
      case 31: assert.deepEqual(input, text('/home/probe')); break;
      case 39:
        assert.ok(input.subarray(0, 14).equals(text('/os/sh')));
        assert.ok(input.includes(text('USER=probe')) && input.includes(text('HOME=/home/probe')));
        status = 10; break; // no shell or guest root is installed
      case 4: assert.deepEqual(input, words(changing && scenario === 'ok' ? 0 : 1)); break;
      default: assert.fail(`unexpected operation ${op}`);
    }
    let at = 0;
    for (const [a, n] of vec(ov, oc)) {
      const part = out.subarray(at, at + Number(n));
      if (part.length) core.memory.writeRange(a, BigInt(part.length), part);
      at += part.length;
    }
    assert.equal(at, out.length);
    core.memory.writeRange(cq, 64n, words(ep, gen, queue, id, status, at, 0, tag));
    return status;
  } } });
  const { core } = runtime.loadExecutable(image, { registers: [0n, entry] });
  const stop = core.runSlice(300_000_000);
  assert.equal(stop.kind, 'halt', `${scenario} ${stop.kind} ${calls.slice(-10)} ${output}`);
  assert.equal(flags, 7n);
  assert.ok(!output.includes(password) && !output.includes(record) && !output.includes(replacement));
  assert.deepEqual(calls.filter(x => [64, 66, 67, 31, 39].includes(x)), scenario === 'ok' ? (changing ? [64] : [66, 67, 31, 39]) : [], `${scenario}: ${output}`);
  if (['locked', 'denied', 'no-mode'].includes(scenario)) assert.equal(index, 0);
  assert.equal(calls.at(-1), 4);
  console.log(`${command} ${scenario}: ${calls.length} requests`);
}

function accountVectors() {
  // Exercise the same byte-addressed helpers as login and passwd, with no account files.
  fs.writeFileSync(path.join(work, 'vectors.obr'), `
    import userlib;
    import memory;
    import obr.text.text;
    deRfun main(): int {
      long input = 0L;
      long src = (long)&input;
      array[long, 4] result;
      long dst = (long)&result[0];
      if (obr::text::encode(src, 8L, "abc") != 3L || ubB64Encode(src, 3L) != "YWJj") return 1;
      if (ubB64Decode("YWJj", dst) != 3L || memory::compare(src, dst, 3L) != 0L) return 2;
      if (obr::text::encode(src, 8L, "salt") != 4L || ubPbkdf2("password", src, 4L, 1L, dst, 32L) != 0L) return 3;
      if (ubB64Encode(dst, 32L) != "Eg+2z/z4syxD5yJSVsT4N6hlSMkszDVICAWYfLcL4Xs=") return 4;
      return 0;
    }
  `);
  const image = compile('vectors.zbin', '--freestanding', 'vectors.obr', path.join(bin, 'lib/userlib.obr'));
  const { core } = new ZbinRuntime().loadExecutable(image);
  const stop = core.runSlice(2_000_000);
  assert.equal(stop.kind, 'halt', stop.fault?.message ?? stop.kind);
  assert.equal(core.getRegister(0), 0n, 'account helper known-answer vectors');
  console.log('account Base64 and PBKDF2 vectors passed');
}

function kernelProbe() {
  // Keep the production parser, account operations and grant lifecycle. Replace
  // only storage, scheduling, terminal and process dependencies in the probe.
  const source = name => fs.readFileSync(path.join(sys, name + '.obr'), 'utf8');
  function part(name, first, next) {
    const s = source(name), i = s.indexOf(first), j = next ? s.indexOf(next, i) : s.length;
    assert.ok(i >= 0 && j > i, first); return s.slice(i, j);
  }
  const functions = (name, names) => names.map(fn => {
    const s = source(name), i = s.indexOf(`deRfun ${fn}(`), j = s.indexOf('\n}', i);
    assert.ok(i >= 0 && j > i, fn);
    return s.slice(i, j + 2);
  }).join('\n');
  const probe = [
    'import account; import memory; import kabi; import auth; import kabicred; import proc;',
    'import vfs; import Share; import swaitq; import machine; import obr.text.text;',
    part('../Fs/vfs/Perm', 'deRfun permTextOct(', 'deRfun vfsRenameUserPid('),
    part('../Fs/vfs/Perm', 'deRfun nasPathLen(', 'deRfun nasPathUnderEtc('),
    part('../Proc/entry', 'deRfun entryRange(', 'deRfun entryPlan('),
    functions('../Exec/spawn', ['spawnProgramToken', 'spawnAuthorizePath', 'spawnPtyCheck']),
    part('../Proc/proc', 'class ManagedTree {', 'class ProcEntry {'),
    part('../Proc/proc', 'class ProcEntry {', '\n}') + '\n}',
    functions('../Proc/proc', ['procNextProgToken', 'procExitNotify', 'procRootCaps', 'procProgToken',
      'procGeneration', 'procCommitIdentity', 'procPublishIdentity', 'procSetCaps', 'procRefreshNetwork',
      'procInstallFileCaps', 'procIsRestrictedDriver', 'procSetCtty', 'procSupervised',
      'managedPool', 'managedCancel', 'managedOwnerGone']),
    part('kabi', 'deRfun kabiLoad(', 'deRfun kabiAlloc('),
    part('kabi', 'deRfun kabiStatus(', '/* Return logical span'),
    functions('security', ['secHasCap', 'secFieldIsText', 'secIsSecretText', 'securityPermitText']),
    part('account', 'const long AcctScratchA', 'const string AcctDefaultPasswd'),
    part('account', 'deRfun acctHasCap(', 'deRfun acctPlantPath('),
    part('account', 'deRfun acctPutByte(', 'deRfun acctEnsureHomeText('),
    part('account', 'deRfun acctBuildPasswdLine(', 'deRfun acctNormalizeShadow('),
    part('account', 'deRfun accountKnown('),
    part('auth', 'class AuthEnt'), part('kabicred', 'struct CredReader'),
    fs.readFileSync(path.join(repo, 'Toolchain/fixtures/kabi-auth-kernel.obr'), 'utf8').replace('TEST_RECORD', () => record),
  ].join('\n');
  fs.writeFileSync(path.join(work, 'probe.obr'), probe);
  const image = compile('probe.zbin', '--freestanding', 'probe.obr',
    ...['Node', 'Path'].map(name => path.join(sys, '../Fs/vfs', name + '.obr')),
    path.join(repo, 'Compiler/ObrCompiler/lib/obr/text/text.obr'));
  const ram = Buffer.alloc(18_000_000);
  const at = Number;
  const runtime = new ZbinRuntime({ extraMappings: [{
    kind: 'bridge', start: 66250000n, length: BigInt(ram.length), readable: true, writable: true,
    read: (o, w) => w === 8 ? ram.readBigUInt64LE(at(o)) : BigInt(ram.readUIntLE(at(o), w)),
    write(o, v, w) {
      if (w === 8) ram.writeBigUInt64LE(BigInt.asUintN(64, v), at(o));
      else ram.writeUIntLE(Number(BigInt.asUintN(w * 8, v)), at(o), w);
    },
    moveBytes(src, dst, n) { ram.copyWithin(at(dst), at(src), at(src) + Number(n)); return true; },
    readBytes: (o, n) => Uint8Array.from(ram.subarray(at(o), at(o) + Number(n))),
    writeBytes: (o, b) => ram.set(b, at(o)),
  }] });
  const { core } = runtime.loadExecutable(image, { supervisor: true });
  const stop = core.runSlice(50_000_000);
  assert.equal(stop.kind, 'halt', JSON.stringify(stop, (_, x) => typeof x === 'bigint' ? String(x) : x));
  assert.equal(core.getRegister(0), 0n, `kernel check ${core.getRegister(0)}`);
  console.log('isolated kernel credential probe passed');
}

try {
  const commands = ['groupadd', 'groupdel', 'groupmod', 'login', 'passwd', 'sh', 'su', 'sudo', 'useradd', 'userdel', 'usermod'];
  for (const name of ['account', 'auth', 'kabicred']) compile(name + '.zlo', '--freestanding', '-c', path.join(sys, name + '.obr'));
  kernelProbe();
  if (!process.argv.includes('--kernel-only')) {
    accountVectors();
    for (const name of commands) {
      const image = compile(name + '.zbin', path.join(bin, name + '.obr'), path.join(bin, 'lib/userlib.obr'));
      if (name === 'login') for (const scenario of ['denied', 'locked', 'no-mode', 'overflow', 'malformed', 'wrong', 'ok']) exercise(image, scenario);
      if (name === 'passwd') for (const scenario of ['wrong', 'no-entropy', 'ok']) exercise(image, scenario, name);
    }
    console.log(`${commands.length} commands linked; 3 kernel objects compiled`);
  }
} finally { fs.rmSync(work, { recursive: true, force: true }); }
