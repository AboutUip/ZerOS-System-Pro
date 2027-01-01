/* The shipping sudo/su programs and userlib run unmodified. Only their
   ZKABI2 peer is synthetic. No guest filesystem, shell or network is opened. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pbkdf2Sync } from 'node:crypto';
import { bin, work, compile, ZbinRuntime, words, text, unpack } from './fixtures/kabi-auth-runtime.mjs';

  const piSearch = ['/bin/pi', '/os/pi', '/kernel/pi', '/app/pi'];
  const sudoCases = [
    // scenario, arguments, status, expected events, optional stat paths and stderr
    [10, ["id", "中"], 1, 12345], [0, ["-V"], 0, 7], [0, ["-h"], 0, 7],
    [0, [], 1, 0], [0, ["-u"], 1, 0], [0, ["-E", "id"], 1, 0],
    [0, ["-n", "id"], 1, 0], [0, ["-nS", "id"], 1, 0],
    [0, ["-u", "guest", "id"], 1, 0], [0, ["-s"], 1, 0],
    [0, ["-i"], 1, 0], [0, ["-lv"], 1, 0], [0, ["-v", "id"], 1, 0],
    [0, ["-l"], 0, 127], [0, ["-l", "sh"], 1, 0], [0, ["-v"], 0, 12],
    [0, ["--user=root", "/bin/id"], 1, 12345], [0, ["-u#0", "id"], 1, 12345],
    [0, ["--user", "nobody", "id"], 1, 0], [0, ["/tmp/id"], 1, 0],
    [1, ["-n", "id"], 1, 5], [1, ["-iu", "guest"], 1, 3465],
    [2, ["id"], 1, 0], [2, ["-S", "id"], 1, 12345],
    [3, ["-n", "id"], 1, 345, ['/bin/id']], [3, ["-n", "sh"], 1, 0],
    [4, ["id"], 1, 0], [5, ["id"], 1, 0], [6, ["id"], 1, 121212],
    [7, ["id"], 1, 123], [8, ["id"], 1, 1234], [9, ["-H", "--", "id", "-u"], 1, 12345],
    [11, ['-n', 'pi'], 1, 345, piSearch],
    [0, ['-n', 'pi'], 1, 0, piSearch, 'sudo: command not permitted as root\n'],
  ];

function fields(data) {
  const result = [];
  for (let at = 0; at < data.length;) {
    const n = Number(data.readBigUInt64LE(at)); at += 8;
    assert.ok(n <= data.length - at);
    result.push(data.subarray(at, at + n)); at += n;
  }
  return result;
}

const entry = 0x71000000n, scratch = 0x72000000n;
function startup(argv) {
  const data = Buffer.alloc(4096);
  const binding = 40 + argv.length * 16;
  words(argv.length, entry + 40n, 0, 0, entry + BigInt(binding)).copy(data);
  words(1, 1, 1).copy(data, binding);
  let at = binding + 24;
  for (const [i, arg] of argv.entries()) {
    const b = Buffer.from(arg);
    words(entry + BigInt(at), b.length).copy(data, 40 + i * 16);
    at += b.copy(data, at);
  }
  return data;
}

const salt = Buffer.from('synthetic-salt!!');
const password = 'synthetic-only';
const digest = pbkdf2Sync(password, salt, 256, 32, 'sha256');
const record = `$pbkdf2-sha256$v=1$i=256$s=${salt.toString('base64')}$h=${digest.toString('base64')}`;
const account = uid => uid === 0 ? 'root' : 'guest';
function profile(uid) {
  const name = account(uid);
  return Buffer.concat([words(uid, uid), text(name), text('/home/' + name), text('/os/sh')]);
}

function exercise(image, command, [scenario, args, exit, expected, expectedStats, expectedStderr]) {
  const sudo = command === 'sudo';
  const uid = scenario === 1 ? 0 : 1000;
  const target = args.includes('guest') ? 1000 : 0;
  const line = Buffer.from(scenario === 6 ? 'wrong\nwrong\nwrong\n' : password + '\n');
  const statPaths = [];
  let flags = 7n, pos = 0, trace = '', output = '', tag = 0n, exited = false, mapped = false;
  const label = `${command} ${scenario} ${JSON.stringify(args)}`;
  const runtime = new ZbinRuntime({ extraMappings: [
    { kind: 'ram', start: entry, memory: startup([command, ...args]), readable: true, writable: false, executable: false },
    { kind: 'ram', start: scratch, memory: Buffer.alloc(36864), readable: true, writable: true, executable: false },
  ], platform: { svc(sq, address, core) {
    const [ep, gen, queue, id, op, object, iv, ic, ov, oc, deadline, cq] = unpack(sq);
    assert.deepEqual([ep, gen, queue, id, object, deadline], [1n, 1n, 1n, ++tag, 0n, 0n]);
    const read = (a, n) => Buffer.from(core.memory.readRange(a, n));
    const vec = (a, n) => Array.from({ length: Number(n) }, (_, i) => unpack(read(a + 16n * BigInt(i), 16n)));
    const input = Buffer.concat(vec(iv, ic).map(([a, n]) => read(a, n)));
    let out = Buffer.alloc(0), status = 0;
    switch (Number(op)) {
      case 1: out = words(5, 4, 5, uid, uid); break;
      case 61: {
        const requested = Number(input.readBigUInt64LE());
        assert.ok([uid, target].includes(requested)); out = profile(requested); break;
      }
      case 60: {
        const name = fields(input)[0].toString();
        if (name === 'nobody') status = 10;
        else { assert.equal(name, account(target), label); out = profile(target); }
        break;
      }
      case 18:
        assert.deepEqual(input, words(0, 0, 32776, 3, 1)); assert.equal(mapped, false);
        mapped = true; out = words(scratch); break;
      case 19:
        assert.deepEqual(input, words(scratch, 32776)); assert.equal(mapped, true); mapped = false; break;
      case 62:
        if (input.readBigUInt64LE() === 4n) {
          assert.ok(sudo && mapped && uid !== 0);
          assert.deepEqual(input, Buffer.concat([words(4), text('')]));
          const rule = scenario === 3 ? 'NOPASSWD: /bin/id' : scenario === 4 ? '/bin/id -u'
            : scenario === 11 ? 'NOPASSWD: /app/pi' : '/bin/id';
          out = text(`guest ALL=(root) ${rule}\n`);
        } else {
          assert.deepEqual(input, Buffer.concat([words(2), text(account(sudo ? uid : target))]));
          out = text(scenario === 5 ? '!' + record : record);
        }
        break;
      case 15: {
        const [file] = fields(input);
        const name = file.toString();
        statPaths.push(name);
        // /app has its own id, but only /app has pi.
        if (['/bin/id', '/app/id', '/app/pi', '/bin/sh', '/os/sh', '/tmp/id'].includes(name)) {
          out = words(9, 1, 4096, 0, 365, 0, 0);
        } else status = 10;
        break;
      }
      case 46:
        if (scenario === 2) status = 21; // NOTTY: standard input is a pipe.
        else out = words(80, 24, flags, 5);
        break;
      case 47:
        assert.deepEqual(input, words(0, 80, 24, flags === 7n ? 5 : 7, 5));
        flags = input.readBigUInt64LE(24); break;
      case 7:
        assert.equal(flags, scenario === 2 ? 7n : 5n, label);
        assert.deepEqual(input, words(0, 1)); assert.ok(pos < line.length);
        out = Buffer.concat([words(1), line.subarray(pos, ++pos)]);
        if (line[pos - 1] === 10) trace += '12';
        break;
      case 8:
        if (input.readBigUInt64LE() === 1n && !trace.endsWith('7')) trace += '7';
        output += input.subarray(16).toString(); out = words(input.length - 16); break;
      case 66:
        assert.equal(flags, 7n); assert.deepEqual(input, words(target, target, 2)); trace += '3';
        if (scenario === 7) status = 3; else out = words(42); break;
      case 67:
        assert.deepEqual(input, words(42)); trace += '4'; if (scenario === 8) status = 3; break;
      case 30: out = text('/work'); break;
      case 31: assert.deepEqual(input, text('/home/' + account(target))); trace += '6'; break;
      case 39: {
        const request = fields(input); assert.equal(request.length, 3);
        const [file, argv, env] = request;
        const path = scenario === 11 ? '/app/pi' : sudo && !args.includes('-iu') ? '/bin/id' : '/os/sh';
        assert.equal(file.toString(), path, label);
        const tail = scenario === 9 ? ['-u'] : scenario === 10 ? ['中'] : [];
        assert.deepEqual(fields(argv).map(x => x.toString()), [path, ...tail]);
        const environment = fields(env).map(x => x.toString());
        assert.equal(environment[0], sudo ? 'PATH=/bin:/os:/kernel:/app' : 'PATH=/bin:/os:/kernel');
        assert.ok(environment.includes(`USER=${account(target)}`));
        assert.ok(environment.includes(`HOME=/home/${account(target)}`));
        if (sudo) for (const v of [`SUDO_USER=${account(uid)}`, `SUDO_UID=${uid}`, `SUDO_GID=${uid}`]) assert.ok(environment.includes(v));
        trace += '5'; status = 10; break; // stop at verified exec, never run a shell
      }
      case 4: assert.deepEqual(input, words(exit), label); exited = true; break;
      default: assert.fail(`${label}: unexpected operation ${op}`);
    }
    let used = 0;
    for (const [a, n] of vec(ov, oc)) {
      const b = out.subarray(used, used + Number(n));
      if (b.length) core.memory.writeRange(a, BigInt(b.length), b);
      used += b.length;
    }
    assert.equal(used, out.length);
    core.memory.writeRange(cq, 64n, words(ep, gen, queue, id, status, used, 0, tag));
    return status;
  } } });
  const { core } = runtime.loadExecutable(image, { registers: [0n, entry] });
  const stop = core.runSlice(500_000_000);
  assert.equal(stop.kind, 'halt', `${label}: ${stop.fault?.message ?? stop.kind}`);
  assert.ok(exited && !mapped, label);
  assert.equal(flags, 7n, label);
  assert.equal(Number(trace), expected, `${label}: ${output}`);
  if (expectedStats) assert.deepEqual(statPaths, expectedStats, label);
  if (expectedStderr) assert.equal(output, expectedStderr, label);
  assert.ok(!output.includes(password) && !output.includes(record));
}

try {
  const suCases = [[0, ['root'], 1, 123465], [5, ['root'], 1, 0], [6, ['root'], 1, 12],
    [1, ['guest'], 1, 3465], [8, ['root'], 1, 1234], [0, ['nobody'], 1, 0]];
  for (const [command, cases] of [['sudo', sudoCases], ['su', suCases]]) {
    const image = compile(command + '.zbin', path.join(bin, command + '.obr'), path.join(bin, 'lib/userlib.obr'));
    for (const c of cases) exercise(image, command, c);
    console.log(`${command}: ${cases.length} ZCP3 cases passed`);
  }
} finally { fs.rmSync(work, { recursive: true, force: true }); }
