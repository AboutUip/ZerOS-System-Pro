import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { resolveObrc } from '../Build/Plan.mjs';
import { readWords, words } from './curl-zbin.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const compiler = resolveObrc(repo);
const work = fs.mkdtempSync(path.join(process.env.ZEROS_TEST_TMP || os.tmpdir(), 'zcr1-offline-'));
const scratch = 0x17000000n;
const maxBytes = 65536;
const mailbox = scratch + 3n * BigInt(maxBytes);

function compile(name, sources, directories, extra = []) {
  const output = path.join(work, `${name}.zo`);
  execFileSync(compiler, [...sources, '-zbin', ...extra,
    ...['Compiler/ObrCompiler/lib', 'ZerOS-PRO/Hardware/Memory', ...directories].flatMap(dir => ['-I', dir]),
    '-o', output], { cwd: repo, stdio: 'inherit', windowsHide: true });
  return fs.readFileSync(output);
}

const snapshot = (core, address, bytes) => Buffer.from(core.memory.snapshotRam(address, Number(bytes)));
const write = (core, address, bytes) => core.memory.writeRange(address, BigInt(bytes.length), bytes);
const ram = (start, memory, writable = true) => ({ start, memory, readable: true, writable, executable: false });

// Resumption must present the same request. Poll only its result; do not
// dispatch a second device operation for the waiting instruction.
function asyncRequest(dispatch, supervisor = false) {
  let pending;
  return {
    call(address, core, request) {
      if (pending) {
        assert.equal(supervisor, false, 'a waiting platform instruction must not be submitted again');
        assert.equal(core, pending.core);
        assert.equal(address, pending.address);
        assert.deepEqual(request, pending.request);
        assert.equal(core.state().retired, pending.retired);
        const result = pending.result;
        assert.equal(typeof result, 'bigint');
        pending = undefined;
        return result;
      }
      const result = dispatch(core, request);
      if (typeof result === 'bigint') return result;
      const inFlight = { address, core, request, retired: core.state().retired };
      inFlight.done = result.then(value => { inFlight.result = value; });
      pending = inFlight;
      return null;
    },
    async run(core) {
      for (let slice = 0; slice < 1000; slice++) {
        const result = core.runSlice(1000000);
        if (pending) {
          assert.equal(result.kind, 'service-wait');
          await pending.done;
          if (supervisor) {
            const call = core.pendingPlatformCall;
            const [group, operation, args] = pending.request;
            assert.ok(call);
            assert.deepEqual([call.group, call.operation, call.args, call.address], [group, operation, args, pending.address]);
            assert.equal(result.state.retired, pending.retired);
            core.completePlatformCall(call, pending.result);
            pending = undefined;
          }
          continue;
        }
        if (result.kind !== 'limit') return result;
      }
      assert.fail('ZCR1 test instruction budget exceeded');
    },
  };
}

// The offline adapter implements just the SQ/CQ transport and map/exit calls.
// All endpoint operations below are sent to the compiled supervisor driver.
async function runGuest(Runtime, image, channelCall) {
  const entry = 0x14000000n;
  const binding = [23n, 1n, 1n];
  const ops = new Set();
  const stdout = [];
  const now = 1000000000n;
  let tag = 0n, exit, allocated = 0n;
  const adapter = asyncRequest(async (core, envelope) => {
    const [endpoint, generation, queue, requestTag, op, object, iv, inputs, ov, outputs, deadline, cq] = readWords(envelope);
    assert.deepEqual([endpoint, generation, queue, requestTag, object], [...binding, ++tag, 0n]);
    const vectors = (addr, count) => Array.from({ length: Number(count) }, (_, i) => readWords(snapshot(core, addr + BigInt(i * 16), 16)));
    const input = Buffer.concat(vectors(iv, inputs).map(([addr, count]) => snapshot(core, addr, count)));
    const output = vectors(ov, outputs);
    ops.add(Number(op));
    let payload = Buffer.alloc(0), status = 0, detail = 0;
    if (op === 18n) {
      const fields = readWords(input);
      assert.deepEqual(fields, [0n, 0n, fields[2], 3n, 1n]);
      assert.equal(allocated, 0n);
      allocated = fields[2];
      payload = words(scratch);
    } else if (op === 19n) {
      assert.deepEqual(readWords(input), [scratch, allocated]);
      assert.deepEqual(snapshot(core, scratch, allocated), Buffer.alloc(Number(allocated)));
      allocated = 0n;
    } else if (op === 4n) {
      [exit] = readWords(input);
    } else if (op === 41n) {
      assert.equal(input.length, 0);
      payload = words(now, 0n);
    } else if (op === 8n && input.readBigUInt64LE() === 1n) {
      const line = input.subarray(16);
      assert.equal(input.readBigUInt64LE(8), BigInt(line.length));
      stdout.push(line);
      payload = words(line.length);
    } else {
      const fields = readWords(op === 8n ? input.subarray(0, 16) : input);
      if (op === 22n) assert.deepEqual(fields, [10n, 3n]);
      if (op === 28n) assert.ok(deadline > now, 'probe watch must have a bounded wait');
      const sent = op === 8n ? input.subarray(16) : Buffer.alloc(0);
      if (op === 8n) assert.equal(BigInt(sent.length), fields[1]);
      const { result, bytes } = await channelCall(op, fields[0], fields[1] ?? 0n, sent);
      if (op === 7n && result < -0x40000000n && result >= -0x40010000n) {
        status = 11;
        detail = Number(-result - 0x40000000n) + 8;
        assert.ok(BigInt(detail) > output.reduce((sum, [, count]) => sum + count, 0n));
      } else if (result < 0n) {
        status = { '-9': 9, '-13': 3, '-16': 8, '-22': 1, '-95': 2 }[result];
        assert.ok(status, `unexpected channel error ${result} for op ${op}`);
      } else if (op === 7n) {
        payload = Buffer.concat([words(result), bytes]);
      } else if (op !== 6n) payload = words(result);
    }
    let used = 0;
    for (const [addr, count] of output) {
      const part = payload.subarray(used, used + Number(count));
      if (part.length) write(core, addr, part);
      used += part.length;
    }
    assert.equal(used, payload.length);
    write(core, cq, words(...binding, tag, status, used, detail, 0));
    return BigInt(status);
  });
  const { core } = new Runtime({ extraMappings: [ram(entry, words(0, 0, 0, 0, entry + 40n, ...binding), false),
    ram(scratch, Buffer.alloc(maxBytes))], platform: {
    svc(envelope, address, core) { return adapter.call(address, core, Buffer.from(envelope)); },
    platformCall() { assert.fail('ZCR1 guest must use the Wire service'); },
  } }).loadExecutable(image, { registers: [0n, entry] });
  const result = await adapter.run(core);
  assert.equal(result.kind, 'halt', result.fault?.message);
  const output = Buffer.concat(stdout).toString();
  assert.equal(exit, 0n, `guest probe checkpoint:\n${output}`);
  assert.equal(output, 'zcr1-probe: entered\nzcr1-probe: exit=0\n');
  assert.equal(allocated, 0n);
  assert.deepEqual([...ops].sort((a, b) => a - b), [4, 6, 7, 8, 18, 19, 22, 28, 41]);
}

try {
  const supervisor = compile('channel', ['Toolchain/fixtures/crypto-channel-probe.obr', 'ZerOS-PRO/Kernel/Drv/cryptodev.obr'], [
    'ZerOS-PRO/Hardware/Motherboard', 'ZerOS-PRO/Kernel/Drv', 'ZerOS-PRO/Kernel/Proc',
    'ZerOS-PRO/Kernel/Mm', 'ZerOS-PRO/Kernel/Sched', 'ZerOS-PRO/Kernel/Fs', 'ZerOS-PRO/Kernel/Fs/vfs',
  ], ['--freestanding']);
  const bundle = path.join(work, 'runtime.mjs');
  await build({ stdin: { contents: `export { ZerOS as Cpu } from './Cpu/Native/ZbinRuntime';
    export { ZerOS as Crypto } from './Crypto/ActiveProvider/Provider';
    export { ZerOS as Expansion } from './Motherboard/Slot/Expansion/ExpansionPort';`,
    resolveDir: path.join(repo, 'ZerOS-PRO/Hardware') },
    bundle: true, format: 'esm', platform: 'node', outfile: bundle });
  const { Cpu, Crypto, Expansion } = await import(pathToFileURL(bundle));
  const Runtime = Cpu.Hardware.Cpu.ZbinRuntime;
  const ports = Expansion.Hardware.Motherboard.Slot;
  const device = Crypto.Hardware.Crypto.ActiveCryptoProvider;
  assert.equal(device.DeviceProtocol, 'ZCR1');
  ports.Bind(0, device);
  ports.Load(0);
  ports.Boot(0);

  let offers = 0, wrongId = true;
  const board = asyncRequest((core, [group, operation, args]) => {
    if (group === 2n && operation === 1n) {
      assert.equal(args.length, 3);
      const [seat, field, index] = args;
      assert.equal(seat, 5n);
      if (field === 0n) { assert.equal(index, 0n); return BigInt(ports.State(0)); }
      assert.equal(field, 1n);
      assert.ok(index >= 0n && index <= 4n);
      if (index === 4n && wrongId) { wrongId = false; return 88n; }
      return BigInt(ports.Identity(0, Number(index)));
    }
    assert.deepEqual([group, operation], [4n, 5n]);
    assert.equal(args.length, 5);
    const [port, request, length, reply, limit] = args;
    assert.equal(port, 0n);
    assert.equal(request, reply);
    assert.ok(request === scratch || request === scratch + BigInt(maxBytes), 'board receives a byte address');
    assert.equal(limit, BigInt(maxBytes));
    offers++;
    return ports.Offer(Number(port), snapshot(core, request, length), Number(limit)).then(result => {
      assert.ok(result);
      if (result.status) { assert.equal(result.bytes.length, 0); return BigInt(-result.status); }
      if (result.bytes.length) write(core, reply, result.bytes);
      return BigInt(result.bytes.length);
    });
  }, true);
  const { core: kernel } = new Runtime({ extraMappings: [ram(scratch, Buffer.alloc(4 * maxBytes + 32))], platform: {
    svc() { assert.fail('ZCR1 supervisor must use the platform instruction'); },
    platformCall(group, operation, args, core, address) {
      return board.call(address, core, [group, operation, [...args]]);
    },
  } }).loadExecutable(supervisor, { supervisor: true });
  const checkpoint = await board.run(kernel);
  assert.equal(checkpoint.kind, 'yield', checkpoint.fault?.message ?? `channel checkpoint ${kernel.getRegister(0)}`);
  assert.equal(offers, 4, 'denied, busy and cross-process operations never submit a frame');
  assert.deepEqual(snapshot(kernel, scratch, 2 * maxBytes), Buffer.alloc(2 * maxBytes));
  console.log('ZCR1 byte channel: live offers, denied access, private replies, and cleared arena passed');

  const guest = compile('guest', ['Toolchain/fixtures/crypto-probe.obr'], []);
  await runGuest(Runtime, guest, async (op, fd, count, input) => {
    if (input.length) write(kernel, mailbox + 32n, input);
    write(kernel, mailbox, words(op, fd, count, -999));
    const result = await board.run(kernel);
    assert.equal(result.kind, 'yield', result.fault?.message);
    const value = snapshot(kernel, mailbox + 24n, 8).readBigInt64LE();
    assert.notEqual(value, -999n);
    const bytes = op === 7n && value > 0n ? snapshot(kernel, mailbox + 32n, value) : Buffer.alloc(0);
    // Emulate the caller's staged-buffer retirement; the driver scratch is checked separately.
    const used = Math.max(input.length, bytes.length);
    if (used) write(kernel, mailbox + 32n, Buffer.alloc(used));
    return { result: value, bytes };
  });
  write(kernel, mailbox, words(99));
  const finished = await board.run(kernel);
  assert.equal(finished.kind, 'halt', finished.fault?.message);
  assert.equal(kernel.getRegister(0), 0n, 'all device allocations were wiped and retired');
  assert.deepEqual(snapshot(kernel, scratch, 2 * maxBytes), Buffer.alloc(2 * maxBytes));
  assert.equal(offers, 11);
  console.log('ZCR1 byte guest -> compiled channel -> live expansion provider: vectors, rejection, SMALL, revoke and zeroization passed');
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
