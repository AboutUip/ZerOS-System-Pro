// Offline user-mode Wire tests. No platform hook, kernel image or NAS mount.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { counted, processService, stdlibTest, words } from './stdlib-test-runtime.mjs';

const test = await stdlibTest('hardware-commands');
try {
  const print = test.printLibrary();
  const images = new Map();
  for (const name of ['display', 'lscpu', 'mount', 'umount']) {
    const source = fileURLToPath(new URL(`../ZerOS-PRO/Resource/Bin/${name}.obr`, import.meta.url));
    images.set(name, test.compileFile(source, name));
  }
  images.set('sdk', test.compile('sdk', `
import obr.abi.core;
deRfun main(array[string] args): int {
  long value = 91L;
  if (obr::abi::hardwareInfo(5L, 3L, 129L, &value) != 0L || value != 88L) { return 1; }
  if (obr::abi::hardwareInfo(4L, 0L, 0L, &value) != -1L || value != 88L) { return 2; }
  if (obr::abi::hardwareInfo(4L, 0L, 0L, &value) != -67L || value != 88L) { return 3; }
  if (obr::abi::hardwareInfo(4L, 0L, 0L, null) != -22L) { return 4; }
  if (obr::abi::displayMode(0L, 0L, 1L) != -22L) { return 5; }
  return 0;
}`));

  const identification = new Map([
    ['1/2', 'Test CPU'], ['1/3', 'Test vendor'], ['1/4', 'ZCP3'],
    ['2/2', 'RAM'], ['2/3', 'Memory vendor'], ['2/4', 'MEM'],
    ['3/2', 'Graphics'], ['3/3', 'GPU vendor'], ['3/4', 'GPU'],
    ['5/1', 'NAS'], ['5/2', 'Disk'], ['5/3', 'Storage vendor'],
  ]);
  function sample(seat, field, index, size) {
    if (seat === 5) {
      if (field === 0) { assert.ok(index >= 0 && index < 4); return [0, 2, 0, 1][index]; }
      assert.ok([1, 3].includes(Math.floor(index / 64)), 'empty ports must not be queried for identifiers');
      index %= 64;
    }
    const name = identification.get(`${seat}/${field}`);
    if (name !== undefined) return index < name.length ? name.charCodeAt(index) : 0;
    assert.equal(index, 0);
    if (seat === 1) {
      assert.ok([0, 1, 5, 6].includes(field));
      return [8, 64, 0, 0, 0, 3, 1_230_000_000][field];
    }
    assert.ok(seat === 3 || seat === 4);
    assert.ok(field < (seat === 3 ? 2 : 3));
    return [...size, 60][field];
  }

  function run(name, args, { code = 0, reject, command, stale = false, fileError, shortBoot, interrupt, size = [1024, 768] } = {}) {
    let exit, submitted, clock = 100n, delayed = stale;
    let scratch;
    const stdout = [], stderr = [];
    const peer = processService([name, ...args], ({ op, input, outputs, deadline }) => {
      assert.equal(deadline, 0n);
      switch (op) {
        case 4:
          assert.equal(input.length, 8);
          assert.deepEqual(outputs, []);
          exit = Number(input.readBigUInt64LE());
          return;
        case 8: {
          const fd = input.readBigUInt64LE();
          assert.ok(fd === 1n || fd === 2n);
          const bytes = input.subarray(16);
          assert.equal(input.readBigUInt64LE(8), BigInt(bytes.length));
          assert.deepEqual(outputs, [8]);
          (fd === 1n ? stdout : stderr).push(bytes);
          return { data: words(bytes.length) };
        }
        case 12:
          assert.deepEqual(input, words(1));
          assert.deepEqual(outputs, []);
          return;
        case 18: return scratch.allocate(input);
        case 19: return scratch.release(input);
        case 111: {
          assert.equal(input.length, 24);
          assert.deepEqual(outputs, [8]);
          const query = [0, 8, 16].map(at => Number(input.readBigUInt64LE(at)));
          return reject?.(...query) ?? { data: words(sample(...query, delayed ? [1024, 768] : size)) };
        }
        case 112:
          assert.ok(command && !submitted, 'one display submission');
          assert.deepEqual(input, words(...command.slice(0, 3)));
          assert.deepEqual(outputs, []);
          submitted = true;
          return { status: command[3] ?? 0 };
        case 5:
          assert.deepEqual(input, Buffer.concat([words(1), counted('/boot/display')]));
          assert.deepEqual(outputs, [8]);
          return fileError ? { status: fileError } : { data: words(17) };
        case 9: {
          const at = Number(input.readBigUInt64LE(8));
          const count = Number(input.readBigUInt64LE(16));
          assert.equal(input.readBigUInt64LE(), 17n);
          assert.deepEqual(outputs, [8, count]);
          const short = shortBoot && (!command || delayed);
          const record = Buffer.alloc(short ? 3 : 5);
          record.writeUInt16LE(delayed ? 1024 : size[0]);
          if (!short) {
            record.writeUInt16LE(delayed ? 768 : size[1], 2);
            record[4] = delayed ? 0 : command?.[0] ?? 0;
          }
          const part = record.subarray(at, at + Math.min(count, 2));
          return { data: Buffer.concat([words(part.length), part]) };
        }
        case 6:
          assert.deepEqual(input, words(17));
          assert.deepEqual(outputs, []);
          return;
        case 41: return { data: words(clock, 0) };
        case 24:
          clock += 10_000_000n;
          assert.deepEqual(input, words(clock));
          delayed = false;
          return interrupt ? { status: 29 } : { data: words(clock) };
        default: assert.fail(`unexpected operation ${op}`);
      }
    });
    const load = { ...peer.load, libraries: [print] };
    scratch = test.scratchMemory(images.get(name), peer.options, load, 1024 * 1024);
    test.execute(name, images.get(name), peer.options, load);
    assert.equal(exit, code, `${name} ${args.join(' ')}: ${Buffer.concat(stderr)}`);
    assert.equal(Boolean(submitted), Boolean(command));
    return { stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'), calls: peer.calls };
  }

  let sdkQueries = 0;
  run('sdk', [], { command: [0, 0, 1, 1], reject: (seat, field, index) => {
    sdkQueries++;
    assert.deepEqual([seat, field, index], sdkQueries === 1 ? [5, 3, 129] : [4, 0, 0]);
    return [{ data: words(88) }, { status: 3 }, { data: Buffer.from([0]) }][sdkQueries - 1];
  } });
  assert.equal(sdkQueries, 3);
  for (const name of ['display', 'lscpu', 'mount', 'umount']) {
    const help = run(name, ['--help']);
    assert.match(help.stdout, /usage:/iu);
    assert.ok(!help.calls.some(call => call.op === 111 || call.op === 112));
  }
  assert.match(run('display', ['-V']).stdout, /^display \(ZerOS\)/);
  assert.equal(run('lscpu', []).stdout, 'Architecture: ZCP3\nVendor: Test vendor\nModel name: Test CPU\nCPU(s): 8\nRegisters: 64\nCPU: 3\nCPU MHz: 1230\n');
  assert.match(run('lscpu', [], { code: 1, reject: (_, field) => field === 4 ? { status: 2 } : undefined }).stderr, /status -38/);
  const mount = run('mount', []).stdout;
  assert.match(mount, /^WHERE PROTO DEVICE VENDOR STATE INFO\n/u);
  assert.match(mount, /panel - - - mounted 1024x768 60Hz\nport0 - - - empty -\nport1 NAS Disk Storage vendor booted -\n/u);
  assert.match(mount, /port3 NAS Disk Storage vendor loaded -\n/u);
  assert.match(run('mount', [], { code: 1, reject: seat => seat === 5 ? { status: 31 } : undefined }).stderr, /status -13/);
  assert.match(run('umount', ['port0'], { code: 1 }).stderr, /not mounted/);
  assert.match(run('umount', ['port1'], { code: 1 }).stderr, /device is busy/);
  assert.match(run('umount', ['port1'], { code: 1, reject: () => ({ status: 3 }) }).stderr, /cannot query port \(status -1\)/);
  assert.match(run('umount', ['unknown'], { code: 1 }).stderr, /not a mount point/);

  assert.equal(run('display', ['--query']).stdout, '1024x768 fixed\n');
  assert.equal(run('display', ['-q'], { reject: seat => seat === 4 ? { data: words(0) } : undefined }).stdout, '1024x768 fixed\n');
  assert.match(run('display', ['-l']).stdout, /1920x1080\nauto\n$/);
  for (const args of [['--set=1280x720'], ['--set', '1280X720'], ['-s1280x720'], ['--', '1280x720']]) {
    const fixed = run('display', args, { command: [0, 1280, 720], size: [1280, 720], stale: true });
    assert.equal(fixed.stdout, '1280x720 fixed\n');
    assert.equal(fixed.calls.filter(call => call.op === 24).length, 1);
  }
  for (const args of [['--auto'], ['-a'], ['auto'], ['--set=auto']]) {
    assert.equal(run('display', args, { command: [1, 0, 0], size: [1600, 900], stale: true }).stdout, '1600x900 auto\n');
  }
  assert.match(run('display', ['-ql'], { code: 1 }).stderr, /conflicting options/);
  assert.match(run('display', ['32768x32768'], { code: 1 }).stderr, /out of range/);
  assert.match(run('display', ['-a'], { code: 1, command: [1, 0, 0, 3] }).stderr, /cannot enter auto mode.*-1/);
  assert.match(run('display', ['-q'], { code: 1, reject: () => ({ status: 2 }) }).stderr, /cannot read display size.*-38/);
  assert.match(run('display', ['-q'], { code: 1, fileError: 10 }).stderr, /cannot read \/boot\/display.*-2/);
  assert.match(run('display', ['-q'], { code: 1, shortBoot: true }).stderr, /cannot read \/boot\/display.*-11/);
  assert.equal(run('display', ['-a'], { command: [1, 0, 0], stale: true, shortBoot: true }).stdout, '1024x768 auto\n');
  const interrupted = run('display', ['-a'], { code: 1, command: [1, 0, 0], stale: true, interrupt: true });
  assert.equal(interrupted.stdout, '');
  assert.match(interrupted.stderr, /did not enter auto mode.*-4/);
  console.log('PASS ZKABI2 hardware queries, display submission and confirmation, and all four user-mode command images');
} finally {
  fs.rmSync(test.work, { recursive: true, force: true, maxRetries: 3 });
}
