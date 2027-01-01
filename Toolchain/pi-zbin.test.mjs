import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { inspectImageBytes } from './image-contract-host.mjs';
import { processEntry } from './obr-language-test-process.mjs';
import { savedKeyPrompt, sessionKeyAccepted, sessionKeyPrompt } from './fixtures/pi-ui-secret.mjs';
import { resolveObrc } from './Build/Plan.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const exe = process.platform === 'win32' ? '.exe' : '';
const selected = process.argv.slice(2);
const suiteNames = ['bundle', 'terminal', 'live', 'guest', 'fullscreen', 'keystore', 'protection', 'ui', 'stream', 'batches', 'rolling', 'recovery'];
const usage = `usage: pi-zbin.test.mjs [${suiteNames.join(' | ')} ...] [--protocol]`;
if (selected.length === 1 && ['--help', '--dry-run'].includes(selected[0])) {
  console.log(usage);
  process.exit(0);
}
assert.ok(new Set(selected).size === selected.length && selected.every(name => suiteNames.includes(name) || name === '--protocol'), usage);
const temp = path.join(os.tmpdir(), 'opencode');
const work = fs.mkdtempSync(path.join(fs.existsSync(temp) ? temp : os.tmpdir(), 'zeros-pi-zbin-'));
const compiler = resolveObrc(repo);
const linker = path.resolve(process.env.ZEROS_ZBIN_OBRLD || process.env.OBRLD || path.join(path.dirname(compiler), `obrld${exe}`));
const app = path.join(repo, 'ZerOS-PRO/Resource/App/pi');
const fixture = path.join(repo, 'Toolchain/fixtures/pi-zbin');
const lib = path.join(repo, 'Compiler/ObrCompiler/lib');
const includes = [lib, path.join(repo, 'ZerOS-PRO/Hardware/Memory'), path.join(repo, 'ZerOS-PRO/Hardware/Motherboard'),
  path.join(repo, 'Driver/Nic'), app, ...['UI', 'Core', 'Tools'].map(d => path.join(app, d))].flatMap(d => ['-I', d]);

function invoke(tool, name, args) {
  const result = spawnSync(tool, args, { cwd: work, encoding: 'utf8', windowsHide: true, timeout: 120000 });
  fs.writeFileSync(path.join(work, name + '.log'), JSON.stringify({ tool, args, status: result.status }) + '\n'
    + (result.stdout ?? '') + (result.stderr ?? '') + (result.error?.message ?? ''));
  assert.equal(result.status, 0, `${name}: ${result.stderr ?? ''}${result.error?.message ?? ''}`);
}
function compile(output, files, flags = []) {
  invoke(compiler, output, [...files, ...includes, ...flags, '-o', output]);
  return fs.readFileSync(path.join(work, output));
}
const piSources = [path.join(app, 'pi.obr'), ...fs.readdirSync(app, { recursive: true }).filter(n => n !== 'pi.obr' && n.endsWith('.obr')).sort().map(n => path.join(app, n))];
const pi = compile('pi.zbin', piSources, ['--heap-bytes', '16777216']);
const product = inspectImageBytes(pi, { role: 'any' });
assert.equal(product.format, 'ZBIN');
assert.ok(product.zbin.dependencies.includes('netlib'));
assert.ok(product.zbin.imports.every(i => i.moduleName === 'netlib' || i.moduleName === 'obr.sys.print'));
const network = compile('netlib.zdll', [path.join(fixture, 'netlib.obr')], ['-shared', '--module-name', 'netlib']);
const libraries = [{ name: 'netlib', bytes: network }];
if (product.zbin.dependencies.includes('obr.sys.print')) {
  libraries.push({ name: 'obr.sys.print', bytes: compile('obr.sys.print.zdll', [path.join(lib, 'obr/sys/print.obr')],
    ['-shared', '--module-name', 'obr.sys.print']) });
}
function buildLifecycle() {
  compile('lifecycle.zlo', [path.join(fixture, 'lifecycle.obr')], ['-c']);
  const objects = ['mem/arena', 'mem/heap', 'proc/job', 'proc/proc', 'abi/core', 'text/text', 'sys/status'].map(module => {
    const name = module.replace('/', '-') + '.zlo';
    compile(name, [path.join(lib, 'obr', module + '.obr')], ['-c']);
    return name;
  });
  compile('keystore.zlo', [path.join(app, 'Core/keystore.obr')], ['-c']);
  objects.push('keystore.zlo');
  invoke(linker, 'lifecycle-link', ['lifecycle.zlo', ...objects, '-o', 'lifecycle.zbin']);
  const lifecycle = fs.readFileSync(path.join(work, 'lifecycle.zbin'));
  assert.equal(inspectImageBytes(lifecycle, { role: 'any' }).format, 'ZBIN');
  return lifecycle;
}

const { outputFiles } = await build({
  entryPoints: [path.join(repo, 'ZerOS-PRO/Hardware/Cpu/Native/ZbinRuntime.ts')],
  bundle: true, write: false, format: 'esm', platform: 'node', target: 'es2022',
});
const { ZerOS: { Hardware: { Cpu: { ZbinRuntime } } } } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
function words(...values) {
  const data = Buffer.alloc(values.length * 8);
  values.forEach((value, index) => data.writeBigUInt64LE(BigInt(value), index * 8));
  return data;
}
function unpack(bytes) {
  const buffer = Buffer.from(bytes);
  return Array.from({ length: buffer.length / 8 }, (_, i) => buffer.readBigUInt64LE(i * 8));
}
function text(value) {
  const body = Buffer.from(value);
  return Buffer.concat([words(body.length), body]);
}

const secret = 'fixture-SENSITIVE-123';
const binding = [81n, 13n, 29n];
const maps = 0x74000000n;
const ttyMode = mode => Buffer.from(`\x1b]1337;TextInput=${mode}\x07`);

function wireScript(script) {
  const start = 0x75000000n;
  const capacity = 81920;
  let size = 8;
  const offsets = script.map(({ body }) => {
    const at = size;
    size += 48 + capacity + Math.ceil(Buffer.byteLength(body) / 8) * 8;
    return at;
  });
  const memory = Buffer.alloc(size + 48);
  memory.writeBigUInt64LE(start + 8n);
  script.forEach(({ body, chunk = 2048 }, i) => {
    words(capacity, Buffer.byteLength(body), 0, 0, 0, chunk).copy(memory, offsets[i]);
    Buffer.from(body).copy(memory, offsets[i] + 48 + capacity);
  });
  const cancelAt = new Set(script.flatMap(({ cancel }, i) => cancel ? [offsets[i]] : []));
  return {
    mapping: { kind: 'ram', start, memory, readable: true, writable: true, executable: false },
    completed() {
      const pos = Number(memory.readBigUInt64LE() - start);
      return pos === size ? script.length : offsets.indexOf(pos);
    },
    interrupt() {
      const pos = Number(memory.readBigUInt64LE() - start);
      return cancelAt.has(pos) && memory.readBigUInt64LE(pos + 24) > 0n && cancelAt.delete(pos);
    },
    requests() {
      assert.equal(memory.readBigUInt64LE(), start + BigInt(size), 'unexpected POST count');
      return offsets.map((pos, i) => {
        assert.equal(memory.readBigUInt64LE(pos + 32), script[i].abort ? 2n : 1n, `POST ${i} close/abort`);
        const count = Number(memory.readBigUInt64LE(pos + 16));
        const bytes = memory.subarray(pos + 48, pos + 48 + count);
        assert.ok(!bytes.includes(secret), 'credential in request body');
        const request = JSON.parse(bytes.toString());
        script[i].check?.(request);
        return request.messages;
      });
    },
  };
}

function execute(name, image, args, { lines = [], config, denyMode = false, splitTty = false, jobs = false, expected = 0n, hidden = secret, beforeInput, extraLibraries = [], records, managed = false, interactive = false, denyLaunch = false, script, jobPlan } = {}) {
  const wire = script && wireScript(script);
  const start = processEntry(args, binding);
  if (managed) {
    const home = Buffer.from('HOME=/synthetic-home');
    words(1, start.mapping.start + 3500n).copy(start.memory, 80);
    words(start.mapping.start + 3520n, home.length).copy(start.memory, 3500);
    home.copy(start.memory, 3520);
  }
  let heap = 0;
  const reusable = new Map();
  const live = new Map();
  const silence = Buffer.alloc(0);
  const out = [];
  const frames = [];
  const sequence = [];
  let terminal = 7n;
  let cols = 80n;
  let rows = 24n;
  let mono = 1000n;
  const signals = new Map([[2n, 0n], [15n, 0n]]);
  let pending = 0n;
  let configAt = 0;
  let inputAt = 0;
  let lastReadOutput = 0;
  let freshReadOutput = 0;
  let childReads = 0;
  let launches = 0;
  let activeJob;
  let exit;

  function svc(envelope, sq, core) {
    const [owner, gen, queue, tag, op, object, ip, ic, xp, xc, deadline, cq] = unpack(envelope);
    assert.deepEqual([owner, gen, queue], binding);
    assert.deepEqual([sq % 8n, cq % 8n, object, tag], [0n, 0n, 0n, BigInt(frames.length + 1)]);
    const { memory } = core;
    const vectors = (ptr, count) => Array.from({ length: Number(count) }, (_, i) => unpack(memory.readRange(ptr + 16n * BigInt(i), 16n)));
    const input = Buffer.concat(vectors(ip, ic).map(([ptr, bytes]) => Buffer.from(memory.readRange(ptr, bytes))));
    const iv = (offset = 0) => input.readBigUInt64LE(offset);
    let status = 0;
    let response = silence;
    const actual = data => Buffer.concat([words(data.length), data]);
    const stdout = () => Buffer.concat(out);
    const meta = () => words(23, 1, config.length, 80, 420, 7, 8);
    switch (Number(op)) {
      case 18: {
        const bytes = Number(iv(16));
        assert.deepEqual(unpack(input), [0n, 0n, BigInt(bytes), 3n, 1n]);
        const rounded = Math.ceil(bytes / 4096) * 4096;
        let address = reusable.get(rounded)?.pop();
        if (address === undefined) {
          address = maps + BigInt(heap);
          heap += rounded;
        }
        assert.ok(!live.has(address));
        live.set(address, bytes);
        response = words(address);
        break;
      }
      case 19: {
        const address = iv();
        const bytes = Number(iv(8));
        assert.equal(live.get(address), bytes);
        assert.ok(Buffer.from(memory.readRange(address, BigInt(bytes))).every(b => b === 0), 'mapped data scrubbed before release');
        live.delete(address);
        const rounded = Math.ceil(bytes / 4096) * 4096;
        if (!reusable.has(rounded)) reusable.set(rounded, []);
        reusable.get(rounded).push(address);
        break;
      }
      case 4: exit = iv(); assert.equal(exit, expected, `${name}: exit, frames ${frames.length}`); break;
      case 41: response = words(mono, 1700000000000000000n); break;
      case 102:
        if (iv() === 0n) {
          assert.equal(iv(8), 0n);
          if (managed === true) response = words(0, 0);
          else status = managed === 'denied' ? 3 : 2;
        } else {
          assert.ok(managed === true && activeJob && iv(8) === BigInt(activeJob.object), 'managed control must use the launch object');
          assert.ok(iv() === 2n || iv() === 3n);
          sequence.push([iv() === 2n ? 'cancel-tree' : 'reap-tree', activeJob.object]);
          if (activeJob.releaseAfter && wire.completed() < activeJob.releaseAfter) {
            status = 13;
            if (deadline > mono) mono = deadline;
          } else {
            response = words(2, activeJob.code ?? (wire ? 0 : 19));
            if (iv() === 3n) activeJob = undefined;
          }
        }
        break;
      case 103: {
        const action = Number(iv());
        const size = Number(iv(8));
        const count = Number(iv(16 + size));
        assert.equal(input.length, 24 + size + count);
        if (!records || records.denied) { status = records?.denied ? 3 : 2; break; }
        const scope = input.subarray(16, 16 + size).toString('hex');
        if (action !== 0) assert.ok(records.scopes.includes(scope), 'unexpected private scope');
        sequence.push(['private', action]);
        if (action === 0) { assert.equal(size + count, 0); response = words(0); }
        else if (action === 1) {
          assert.equal(count, 0);
          if (records.badRead) response = words(1);
          else if (records.values.has(scope)) response = actual(records.values.get(scope));
          else status = 10;
        } else if (action === 2) {
          assert.ok(input.subarray(24 + size).equals(Buffer.from(secret)), 'unexpected synthetic record value');
          records.values.set(scope, Buffer.from(input.subarray(24 + size)));
          response = records.badWrite ? words(1) : words(0);
        } else {
          assert.equal(action, 3);
          assert.equal(count, 0);
          if (records.values.delete(scope)) response = words(0);
          else status = 10;
        }
        break;
      }
      case 101: {
        assert.equal(managed, true);
        assert.equal(iv(), 0n);
        assert.equal(iv(8), 0xffffffffffffffffn);
        assert.equal(iv(16), 4n);
        let offset = 24;
        for (const expectedPath of ['/synthetic-home/.pi/credentials.json', '/synthetic-home/.pi/credentials.json.new',
          '/synthetic-home/.pi/config.json', '/synthetic/config.json']) {
          assert.ok(input.subarray(offset, offset + text(expectedPath).length).equals(text(expectedPath)), 'unexpected protected path');
          offset += text(expectedPath).length;
        }
        assert.equal(iv(offset), BigInt(input.length - offset - 8));
        const stage = input.subarray(offset + 8);
        assert.ok(stage.subarray(0, text('/os/sh').length).equals(text('/os/sh')) && stage.includes(text('echo SYNTHETIC')),
          'unexpected synthetic launch');
        assert.deepEqual(stage.subarray(-56), words(48, 9, 0, 9, 1, 9, 2));
        assert.equal(activeJob, undefined, 'must confirm cleanup before another launch');
        if (jobPlan) assert.ok(launches < jobPlan.length, 'unexpected synthetic job launch');
        const plan = jobPlan?.[launches++];
        if (denyLaunch || plan?.denied) status = 3;
        else {
          activeJob = { object: 801, ...plan };
          sequence.push(['managed-launch', activeJob.object]);
          response = words(activeJob.object, 42, 75);
        }
        break;
      }
      case 84: {
        switch (iv()) {
          case 1n: {
            assert.ok(signals.has(iv(8)) && (iv(16) === 0n || iv(16) === 2n));
            response = words(signals.get(iv(8)));
            signals.set(iv(8), iv(16));
            break;
          }
          case 2n: assert.deepEqual(input, words(2, 0, 0)); response = words(pending); break;
          case 3n: {
            assert.ok(signals.has(iv(8)));
            const lane = 1n << iv(8);
            response = words((pending & lane) !== 0n ? 1 : 0);
            pending &= ~lane;
            break;
          }
          default: assert.fail('Unexpected signal action');
        }
        break;
      }
      case 46: assert.ok(iv() === 0n || iv() === 1n); response = words(cols, rows, terminal, 9); break;
      case 47: {
        assert.deepEqual([iv(), iv(8), iv(16), iv(32)], [0n, cols, rows, 9n]);
        if (denyMode) status = 3;
        else { terminal = iv(24); assert.ok(terminal === 0n || terminal === 7n); }
        break;
      }
      case 72:
        assert.ok(iv() === 0n || iv() === 1n);
        response = text(splitTty && iv() === 1n ? '/dev/pts/second' : '/dev/pts/synthetic');
        break;
      case 15:
        assert.ok(config, 'no implicit credential or configuration read');
        assert.deepEqual(input, text('/synthetic/config.json'));
        response = meta(); break;
      case 55: assert.equal(iv(), 12n); response = meta(); break;
      case 5:
        assert.ok(config);
        assert.deepEqual(input, Buffer.concat([words(1), text('/synthetic/config.json')]));
        response = words(12); break;
      case 6:
        assert.ok(iv() === 12n || ((jobs || managed === true) && (iv() === 8n || iv() === 9n)));
        sequence.push(['close', Number(iv())]); break;
      case 7:
        if (managed === true && iv() === 8n) {
          assert.ok(deadline > mono);
          if (activeJob?.outputBytes) {
            const count = Math.min(Number(iv(8)), activeJob.outputBytes);
            activeJob.outputBytes -= count;
            response = actual(Buffer.alloc(count, 120));
          } else if (activeJob?.timeout) { mono = deadline; status = 13; }
          else if (interactive && ++childReads < 3) status = 13;
          else response = actual(interactive ? Buffer.from('synthetic reply') : Buffer.alloc(0));
        } else if (jobs) {
          assert.equal(iv(), 8n);
          assert.ok(deadline > 0n);
          childReads++;
          const utf8 = Buffer.from('中');
          response = actual(childReads === 1 ? utf8.subarray(0, 2) : utf8.subarray(2));
        } else if (iv() === 12n) {
          const data = config.subarray(configAt, configAt + Number(iv(8)));
          configAt += data.length;
          response = actual(data);
        } else {
          assert.equal(iv(), 0n);
          assert.equal(terminal, 0n, 'PTY must disable echo before it is read');
          assert.equal(denyMode, false);
          if (deadline > 0n && deadline - mono < 250_000_000n) {
            if (wire?.interrupt()) { response = actual(Buffer.from([3])); break; }
            freshReadOutput = out.reduce((sum, buf) => sum + buf.length, 0);
            status = 13;
            break;
          }
          if (beforeInput) {
            const output = stdout();
            beforeInput(inputAt, output.subarray(lastReadOutput).toString());
            lastReadOutput = output.length;
          }
          if (typeof lines[inputAt] === 'bigint') {
            const signal = lines[inputAt++];
            assert.equal(signals.get(signal), 2n);
            pending = 1n << signal;
            status = 12;
            break;
          }
          if (Array.isArray(lines[inputAt])) {
            assert.equal(deadline - mono, 250_000_000n, 'idle resize must wait on a monotonic PTY deadline');
            [cols, rows] = lines[inputAt++].map(BigInt);
            mono = deadline;
            status = 13;
            break;
          }
          const line = lines[inputAt] ?? '';
          if (inputAt < lines.length) inputAt++;
          if (line.includes(hidden)) {
            const before = stdout();
            const locked = Buffer.from(`${ttyMode('secret')}\x1b[?2004l`);
            const lockAt = before.lastIndexOf(locked);
            const pasteAt = before.lastIndexOf(ttyMode('secret-paste'));
            assert.ok(lockAt > before.lastIndexOf(ttyMode('off')), 'secret context established before input');
            if (pasteAt > lockAt) {
              assert.ok(freshReadOutput >= lockAt + locked.length && freshReadOutput <= pasteAt,
                'fresh input must be checked between locking the secret prompt and allowing paste');
            }
          }
          response = actual(Buffer.from(line));
        }
        break;
      case 8: {
        const data = input.subarray(16);
        assert.equal(BigInt(data.length), iv(8));
        if (jobs || (interactive && iv() === 8n)) {
          assert.equal(iv(), 8n);
          assert.ok(data.equals(Buffer.from('ok\n')) && deadline > mono, 'unexpected synthetic PTY write');
          if (interactive) sequence.push(['job-write', 8]);
        }
        else { assert.ok(iv() === 1n || iv() === 2n); out.push(data); }
        response = words(data.length);
        break;
      }
      case 30: response = text('/synthetic'); break;
      case 45: assert.ok(jobs || managed === true); assert.deepEqual(input, words(80, 24)); response = words(8, 9); break;
      case 2:
        assert.ok(jobs, 'Pi may not spawn any model-supplied job');
        assert.deepEqual(input.subarray(0, text('/synthetic-child').length), text('/synthetic-child'));
        assert.deepEqual(input.subarray(-56), words(48, 9, 0, 9, 1, 9, 2));
        assert.equal(input.subarray(-72, -56).readBigUInt64LE(8), 0n, 'empty env');
        sequence.push(['launch', 42]); response = words(42); break;
      case 29: assert.ok(jobs); assert.deepEqual(input, words(42, 4)); sequence.push(['terminate', 42]); break;
      case 3: assert.ok(jobs); assert.deepEqual(input, words(42)); assert.ok(deadline > 0n); sequence.push(['reap', 42]); response = words(19); break;
      default: assert.fail(`${name}: unexpected Wire operation ${op}`);
    }
    let at = 0;
    for (const [addr, cap] of vectors(xp, xc)) {
      const bytes = response.subarray(at, at + Number(cap));
      if (bytes.length) memory.writeRange(addr, BigInt(bytes.length), bytes);
      at += bytes.length;
    }
    assert.equal(at, response.length);
    memory.writeRange(cq, 64n, words(...binding, tag, status, response.length, 0, 0));
    frames.push({ op: Number(op), status, inputBytes: input.length, outputBytes: response.length });
    return BigInt(status);
  }
  const runtime = new ZbinRuntime({ platform: { svc }, extraMappings: [start.mapping, {
    kind: 'ram', start: maps, memory: Buffer.alloc((wire ? 8 : 2) * 1024 * 1024), readable: true, writable: true, executable: false,
  }, ...(wire ? [wire.mapping] : [])] });
  try {
    const { core } = runtime.loadExecutable(image, { registers: [0n, start.entry], libraries: jobs ? [] : [...libraries, ...extraLibraries] });
    let result;
    for (let slice = 0; slice < (wire ? 512 : 32); ++slice) {
      result = core.runSlice(1_000_000);
      if (result.kind !== 'yield' && result.kind !== 'limit') break;
    }
    assert.equal(result.kind, 'halt', result.fault?.message);
    assert.equal(exit, expected, `${name}: managed exit`);
    if (jobPlan) {
      assert.equal(launches, jobPlan.length);
      assert.equal(activeJob, undefined, 'managed job was lost');
    }
    if (jobs) assert.equal(core.getRegister(0), expected);
    assert.equal(live.size, 0);
    assert.equal(terminal, 7n);
    assert.deepEqual([...signals.values()], [0n, 0n]);
    assert.equal(pending, 0n);
    const output = Buffer.concat(out);
    assert.equal(output.includes(hidden), false, 'sensitive data in PTY output');
    return { output, frames, sequence, inputAt, requests: wire?.requests() };
  } finally {
    fs.writeFileSync(path.join(work, name + '.frames.json'), JSON.stringify(frames, null, 2));
    const printable = Buffer.concat(out).toString('utf8').replaceAll(hidden, '[redacted]');
    fs.writeFileSync(path.join(work, name + '.vt.json'), JSON.stringify(printable));
  }
}

const config = Buffer.from(JSON.stringify({ endpoint: 'https://synthetic.invalid/chat/completions', model: 'synthetic', language: 'en', fullscreen: false }));
const configured = ['pi', '--config', '/synthetic/config.json'];
const scriptedConfig = Buffer.from(JSON.stringify({ ...JSON.parse(config), endpoint: 'https://script.invalid/chat/completions' }));
const event = (delta, finish_reason = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
const done = 'data: [DONE]\n\n';
const answer = content => ({ body: event({ content }, 'stop') + done });
const jsonAnswer = content => ({ body: JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] }) });
const tool = (id, index) => ({ index, id, type: 'function', function: { name: 'terminal', arguments: '{"command":"echo SYNTHETIC"}' } });
const toolBatch = calls => ({ body: event({ tool_calls: calls }, 'tool_calls') + done });
const terminalCall = (id, args, index = 0) => ({ ...tool(id, index), function: { name: 'terminal', arguments: typeof args === 'string' ? args : JSON.stringify(args) } });
function assertComplete(messages) {
  assert.equal(messages[0].role, 'system');
  let next = 'user';
  const pending = [];
  for (const m of messages.slice(1)) {
    assert.equal(m.role, next);
    if (m.role === 'user') next = 'assistant';
    else if (m.role === 'assistant') {
      if (!m.tool_calls) next = 'user';
      else { pending.push(...m.tool_calls.map(c => c.id)); next = 'tool'; }
    } else {
      assert.equal(m.tool_call_id, pending.shift());
      assert.equal(JSON.parse(m.content).exit_code, 0);
      if (!pending.length) next = 'assistant';
    }
  }
  assert.equal(next, 'assistant');
}
const suites = {
  recovery() {
    const args = [...configured, '--no-auth', '--collapse-tools', '--permission', 'allow'];
    const run = { action: 'run', command: 'echo SYNTHETIC', input: null, timeout_ms: null, cwd: '' };
    const managed = { managed: true, config: scriptedConfig };
    const jobs = execute('recover-managed', pi, args, { ...managed,
      jobPlan: [{ object: 801, code: 127 }, { object: 802, timeout: true, releaseAfter: 3 },
        { object: 803, outputBytes: 8800 }, { object: 804, timeout: true }, { denied: true }],
      script: [toolBatch([tool('missing', 0), tool('slow', 1), tool('blocked', 2)]), answer('failed commands explained'),
        toolBatch([terminalCall('fresh', run)]), answer('new command complete'),
        toolBatch([tool('deadline', 0), tool('denied', 1)]), answer('stopped safely')],
      lines: ['first\n', 'new request\n', 'timeout and denial\n', '/exit\n'],
    });
    const reports = messages => messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
    assert.deepEqual(reports(jobs.requests.at(-1)).map(r => [r.exit_code, r.reason, r.session]), [
      [127, 'command_unavailable', 0], [125, 'timeout_cleanup', 0], [125, 'cleanup_pending', 0],
      [0, undefined, 0], [124, 'timeout', 0], [125, 'isolation_failed', 0],
    ]);
    assert.match(jobs.output.toString(), /exit 127 \| command unavailable[\s\S]*timeout, cleanup pending[\s\S]*job cleanup pending/u);
    assert.match(jobs.output.toString(), /exit 0[\s\S]*exit 124 \| timeout[\s\S]*protected launch failed/u);
    assert.match(jobs.output.toString(), /exit 0 \| \d+ ms \| truncated/u);
    const drained = reports(jobs.requests.at(-1))[3];
    assert.ok(drained.truncated && drained.stdout.length === 8192);
    assert.ok(!jobs.frames.some(f => [2, 29, 3].includes(f.op)), 'no unmanaged fallback');
    const corrected = execute('correct-arguments', pi, [...configured, '--no-auth'], { ...managed,
      jobPlan: [{ object: 817 }],
      script: [toolBatch([tool('must-not-run', 0), terminalCall('bad', { ...run, timeout_ms: 1.5 }, 1)]),
        toolBatch([terminalCall('fixed', run)]), answer('corrected result')],
      lines: ['correct this\n', 'y\n', '/exit\n'],
    });
    assert.deepEqual(reports(corrected.requests[1]).map(x => [x.error.code, x.executed]), [['batch_skipped', false], ['invalid_arguments', false]]);
    assert.match(reports(corrected.requests[1])[1].error.message, /timeout_ms/u);
    assert.equal(reports(corrected.requests[2]).at(-1).exit_code, 0);
    assert.equal(corrected.output.toString().split('Run in ZerOS and send output to model?').length, 2);
    const paused = execute('stalled-tools', pi, args, { ...managed, jobPlan: [{ object: 818 }],
      script: [{ ...toolBatch([terminalCall('bad-1', { action: 'run', command: '   ' })]), check(req) {
        assert.match(req.messages[0].content, /Answer general knowledge.*directly/u);
        assert.equal(req.tools[0].function.parameters.additionalProperties, false);
      } }, toolBatch([terminalCall('bad-2', { action: 'write', input: null })]),
      { ...answer('answer without tools'), check(req) { assert.ok(!req.tools); } },
      { ...toolBatch([terminalCall('new-turn', { ...run, action: null, input: '', cwd: null })]), check(req) { assert.ok(req.tools); } }, answer('tools restored')],
      lines: ['no progress\n', 'new turn\n', '/exit\n'],
    });
    assert.match(paused.output.toString(), /No tool progress[\s\S]*answer without tools[\s\S]*tools restored/u);
    const refused = execute('invalid-then-refused', pi, configured, { ...managed, jobPlan: [],
      script: [toolBatch([terminalCall('bad', { cwd: '/other' })]), toolBatch([tool('declined', 0)]),
        toolBatch([terminalCall('invalid', '{}'), terminalCall('reflected', `{"command":"${secret.replace('1', '\\u0031')}"}`, 1)])],
      lines: ['/key\n', `${secret}\n`, 'ask\n', 'n\n', 'reflect\n', '/exit\n'],
    });
    assert.match(refused.output.toString(), /Terminal request declined[\s\S]*Provider response withheld/u);
    assert.deepEqual(refused.requests[2].slice(1).map(m => m.content), ['reflect']);
  },
  stream() {
    const reasoning = `data: ${JSON.stringify({ id: 'chatcmpl-836d571a-4f95-417c-87d1-644003312a34', object: 'chat.completion.chunk',
      created: 1755555555, model: 'synthetic-chat', system_fingerprint: 'fp_synthetic',
      choices: [{ index: 0, delta: { content: null, reasoning_content: '仅供内部推理' }, logprobs: null, finish_reason: null }] })}\r\n\r\n`;
    const large = reasoning.repeat(Math.ceil(131073 / Buffer.byteLength(reasoning))) + event({ content: '中文回复' }, 'stop') + done;
    assert.ok(Buffer.byteLength(large) > 128 * 1024);
    const script = [{ body: large, chunk: 1703 }, { body: event({ content: 'x'.repeat(32768) }) + done, abort: true },
      { body: large, cancel: true, abort: true }, answer('recovered')];
    const result = execute('long-stream', pi, configured, { config: scriptedConfig, script,
      lines: ['/key\n', `${secret}\n`, '请介绍这个系统。\n', 'too big\n', 'cancel\n', 'retry manually\n', '/exit\n'] });
    const output = result.output.toString();
    assert.match(output, /中文回复[\s\S]*Invalid or oversized stream event[\s\S]*Cancelled[\s\S]*recovered/u);
    assert.doesNotMatch(output, /仅供内部推理|restart Pi|budget exhausted/u);
    assert.deepEqual(result.requests.at(-1).slice(1).map(m => m.content), ['请介绍这个系统。', '中文回复', 'retry manually']);
  },
  batches() {
    const calls = Array.from({ length: 12 }, (_, i) => tool(`batch-${i}`, i));
    const first = calls.map(c => ({ ...c, function: { name: 'ter', arguments: '{"command":"echo ' } }));
    const last = calls.map(c => ({ index: c.index, function: { name: 'minal', arguments: 'SYNTHETIC"}' } })).reverse();
    const script = [{ body: event({ reasoning_content: 'batch thought', tool_calls: first }) + event({ tool_calls: last }, 'tool_calls') + done, chunk: 191 },
      ...Array.from({ length: 9 }, (_, i) => ({ body: event({ reasoning_content: '思'.repeat(2500), tool_calls: [tool(`round-${i}`, 0)] }, 'tool_calls') + done })), answer('all batches complete'),
      toolBatch([tool('once', 0)]), toolBatch([tool('once', 0)]), { ...toolBatch([tool('invalid', 1.5)]), abort: true },
      toolBatch([tool('unexecuted', 0), tool('gap', 2)]), answer('batch recovery')];
    const result = execute('long-batches', pi, [...configured, '--no-auth', '--permission', 'allow'], { managed: true, config: scriptedConfig,
      script, lines: ['many\n', 'duplicate\n', 'fraction\n', 'gap\n', 'resume\n', '/exit\n'] });
    assert.match(result.output.toString(), /all batches complete[\s\S]*Duplicate tool call ID[\s\S]*Invalid or disabled tool request[\s\S]*batch recovery/u);
    assert.equal(result.sequence.filter(([op]) => op === 'managed-launch').length, 22);
    result.requests.forEach(assertComplete);
    assert.equal(result.requests[1][2].reasoning_content, 'batch thought');
    assert.deepEqual(result.requests[1].slice(3).map(m => m.tool_call_id), calls.map(c => c.id));
    assert.equal(result.requests[10][1].content, 'many');
    assert.ok(!result.requests[10].some(m => m.tool_call_id === 'batch-0'), 'old batch must roll off intact');
    assert.equal(result.requests[10].at(-1).tool_call_id, 'round-8');
    assert.deepEqual(result.requests.at(-1).filter(m => m.role === 'user').map(m => m.content), ['many', 'resume']);
  },
  rolling() {
    const calls = Array.from({ length: 11 }, (_, i) => tool(`plain-${i}`));
    const batch = { body: JSON.stringify({ choices: [{ message: { tool_calls: calls }, finish_reason: 'tool_calls' }] }) };
    const script = [batch, jsonAnswer('json tools complete'), ...Array.from({ length: 34 }, (_, i) => jsonAnswer(`ok-${i}`)),
      ...Array.from({ length: 3 }, () => jsonAnswer('答'.repeat(7700))), jsonAnswer('长'.repeat(22500) + '尾'),
      { ...jsonAnswer('A'.repeat(262144)), abort: true }, jsonAnswer('json recovered')];
    const result = execute('rolling-json', pi, [...configured, '--no-auth', '--no-stream', '--permission', 'allow'], {
      config: scriptedConfig, managed: true, script,
      lines: ['tools\n', ...Array.from({ length: 34 }, (_, i) => `ask-${i}\n`), 'large-a\n', 'large-b\n', 'large-c\n', 'visible-only\n', 'too-big\n', 'recover\n', '/exit\n'],
    });
    assert.match(result.output.toString(), /json tools complete[\s\S]*ok-33[\s\S]*长尾[\s\S]*too large to retain in context[\s\S]*Invalid or oversized JSON response[\s\S]*json recovered/u);
    assert.equal(result.sequence.filter(([op]) => op === 'managed-launch').length, 11);
    result.requests.forEach(assertComplete);
    assert.deepEqual(result.requests.at(-1).filter(m => m.role === 'user').map(m => m.content), ['large-b', 'large-c', 'recover']);
  },
  bundle() {
    const result = execute('bundle', pi, ['pi', '--version']);
    assert.match(result.output.toString(), /Pi 2\.0 .*Chat Completions/u);
    assert.equal(result.inputAt, 0);
    assert.throws(() => new ZbinRuntime().loadExecutable(pi), /netlib/u);
    const retired = path.join(work, 'retired-window.obr');
    const retiredImage = path.join(work, 'retired-window.zbin');
    fs.writeFileSync(retired, 'import obr.proc.proc;\ndeRfun main(): int { return (int)obr::proc::home(); }\n');
    const refused = spawnSync(compiler, [retired, ...includes, '-o', retiredImage], { cwd: work, encoding: 'utf8', windowsHide: true, timeout: 120000 });
    assert.equal(refused.status, 1, refused.stderr || refused.error?.message);
    assert.match(refused.stderr, /obr::proc::home/u);
    assert.ok(!fs.existsSync(retiredImage));
  },
  terminal() {
    const life = execute('lifecycle', buildLifecycle(), ['lifecycle'], { jobs: true });
    assert.deepEqual(life.sequence, [['launch', 42], ['close', 9], ['close', 8], ['terminate', 42], ['reap', 42]]);
  },
  live() {
    const lines = ['/key\n', `\x1b[200~ignored-paste\x1b[201~${secret}\n`, '你好\n', 'reflection\n', 'bad TLS\n',
      'truncated\n', 'after errors\n', '/endpoint https://second.invalid/chat/completions\n', '/config\n', '/exit\n'];
    const inline = execute('authenticated', pi, configured, { config, lines });
    assert.equal(inline.inputAt, lines.length);
    assert.ok(inline.output.includes(ttyMode('text')) && inline.output.includes(ttyMode('secret-paste')) && inline.output.includes(ttyMode('off')));
    assert.ok(inline.output.includes('合成🚀') && inline.output.includes('history intact'));
    assert.ok(inline.output.includes('Provider response withheld') && inline.output.includes('TLS certificate rejected'));
    assert.ok(inline.output.includes('Incomplete event stream'));
    assert.ok(!inline.output.includes('fixture-SENSITIVE-') && !inline.output.includes('ignored-paste') && !inline.output.includes('incomplete body'));
    assert.ok(inline.output.includes('key unset'), 'endpoint change detaches the previous credential');
  },
  guest() {
    const plain = execute('public-config', pi, configured, { config, lines: ['/stream off\n', '/exit\n'] });
    assert.ok(plain.output.includes('synthetic.invalid') && plain.output.includes('stream off'));
    const reply = execute('plain-json', pi, [...configured, '--no-auth', '--no-stream'], { config, lines: ['redirect\n', 'plain\n', '/exit\n'] });
    assert.ok(reply.output.includes('HTTP 302') && reply.output.includes('plain 中文'));
  },
  fullscreen() {
    const fullscreen = execute('fullscreen', pi, [...configured, '--fullscreen', '--no-auth'], { config, lines: ['\x03', '/fullscreen off\n', '/exit\n'] });
    assert.ok(fullscreen.output.includes('\x1b[?1049h') && fullscreen.output.includes('\x1b[?1049l'));
    assert.ok(fullscreen.output.indexOf('\x1b[?1049h') < fullscreen.output.indexOf('\x1b[?1049l'));
    assert.equal(fullscreen.inputAt, 3);
    const lines = ['/', 'confog', '\x1b[D', '\x7f中', '\x7fi', '\n', '/key\n', `${secret} `, '\x7f', '\n', '\x1b[A', '\x03', '/exit\n'];
    const edits = [undefined, '/', '/confog', '/confog', '/conf中g', '/config'];
    const interactive = execute('fullscreen-edit', pi, [...configured, '--fullscreen', '--no-tools'], {
      config, lines,
      beforeInput(index, vt) {
        if (index === 0) assert.ok(vt.includes(`${ttyMode('text')}\x1b[?2004h${ttyMode('text-paste')}`));
        const expected = edits[index];
        if (expected !== undefined) {
          const render = vt.replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '');
          assert.ok(render.includes(`> ${expected} `), `fullscreen edit ${JSON.stringify(expected)} must be painted before the next PTY read`);
        }
        if (index === 6) assert.ok(vt.includes('key unset'));
        if (index === 7) {
          const locked = vt.indexOf(`${ttyMode('secret')}\x1b[?2004l`);
          assert.ok(locked >= 0 && vt.indexOf(ttyMode('secret-paste')) > locked && vt.includes(sessionKeyPrompt));
        }
        if (index === 8 || index === 9) assert.ok(vt.length === 0, 'editing a secret must not write to the PTY');
        if (index === 10) {
          assert.ok(vt.includes('Key set for this endpoint and session') && vt.includes('Message Pi or type /help'));
          assert.ok(vt.indexOf(ttyMode('off')) >= 0 && vt.indexOf(ttyMode('text-paste')) > vt.indexOf(ttyMode('off')));
        }
        if (index === 11) assert.ok(vt.replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '').includes('> /key '), 'history recalls the command, not the secret');
      },
    });
    assert.equal(interactive.inputAt, lines.length);
    const stopped = execute('fullscreen-sigterm', pi, [...configured, '--fullscreen', '--no-auth'], { config, lines: [15n], expected: 143n });
    assert.ok(stopped.output.includes('\x1b[?1049l'));
    assert.equal(stopped.inputAt, 1);
  },
  keystore() {
    const noSave = execute('no-save', pi, configured, { config, lines: ['/help\n', '/key save\n', '/key forget\n', '/exit\n'] });
    assert.ok(noSave.output.includes('Private credential storage is unavailable') && noSave.output.includes('no credential file was accessed'));
    assert.ok(noSave.output.includes('/key session     use a key for this session only') && noSave.output.includes('/key save        save a key in a private record'));
    assert.ok(!noSave.output.includes(ttyMode('secret')));
    for (const [name, fields] of Object.entries({ 'inline-secret': { api_key: secret }, 'external-secret': { api_key_file: '/secret/synthetic' }, 'remember-secret': { remember_key: true } })) {
      const rejected = execute(name, pi, configured, { config: Buffer.from(JSON.stringify(fields)), expected: 2n });
      assert.equal(rejected.inputAt, 0);
      assert.ok(rejected.output.includes('Private credential'));
    }
    const endpoint = 'https://synthetic.invalid/chat/completions?scope=fixture';
    const fixtureSettings = { endpoint, auth_header: 'AuThOrIzAtIoN', language: 'en', fullscreen: false };
    const settings = Buffer.from(JSON.stringify(fixtureSettings));
    const remember = Buffer.from(JSON.stringify({ ...fixtureSettings, remember_key: true }));
    const scope = Buffer.concat([Buffer.from('zeros.pi.key.v1'), text(endpoint), text('authorization')]).toString('hex');
    const records = { scopes: [scope], values: new Map() };
    const sessionOnly = execute('private-default', pi, configured, {
      records, config: settings, lines: ['/key\n', `${secret}\n`, '/config\n', '/exit\n'],
    });
    assert.ok(sessionOnly.output.includes(sessionKeyPrompt) && sessionOnly.output.includes('key session'));
    assert.ok(!sessionOnly.sequence.some(([op, action]) => op === 'private' && action === 2));
    assert.ok(!records.values.has(scope));
    const saved = execute('private-save', pi, configured, { records, config: remember, lines: ['/key\n', `${secret}\n`, '/config\n', '/exit\n'],
      beforeInput(index, vt) {
        if (index === 1) assert.ok(vt.includes(savedKeyPrompt) && vt.includes(ttyMode('secret-paste')));
        if (index === 2) assert.ok(vt.indexOf(ttyMode('secret')) >= 0 && vt.indexOf(ttyMode('off')) > vt.indexOf(ttyMode('secret')));
      },
    });
    assert.ok(saved.output.includes('Key saved in a private record') && saved.output.includes('key saved |'));
    assert.ok(records.values.has(scope));
    assert.equal(saved.sequence.filter(([op, action]) => op === 'private' && action === 2).length, 1);
    const expiredScope = Buffer.concat([Buffer.from('zeros.pi.key.v1'), text('https://synthetic.invalid/chat/completions'), text('authorization')]).toString('hex');
    // Asking a question without using /key is the normal first-run path.
    // The isolated transport checks the header and rejects secrets in the body.
    const autoRecords = { scopes: [expiredScope], values: new Map() };
    const autoConfig = Buffer.from(JSON.stringify({ ...JSON.parse(config), remember_key: true }));
    const firstQuestion = execute('remember-first-question', pi, [...configured, '--no-tools'], {
      records: autoRecords, config: autoConfig, lines: ['你好\n', `${secret}\n`, '/exit\n'],
    });
    assert.ok(firstQuestion.output.includes(savedKeyPrompt) && firstQuestion.output.includes('合成🚀'));
    assert.equal(firstQuestion.sequence.filter(([op, action]) => op === 'private' && action === 2).length, 1);
    const nextQuestion = execute('remember-next-launch', pi, [...configured, '--no-tools'], {
      records: autoRecords, config: autoConfig, lines: ['你好\n', '/exit\n'],
    });
    assert.ok(!nextQuestion.output.includes(ttyMode('secret')) && nextQuestion.output.includes('合成🚀'));
    assert.ok(!nextQuestion.sequence.some(([op, action]) => op === 'private' && action === 2));
    const expired = execute('private-expired', pi, [...configured, '--no-tools'], {
      records: { scopes: [expiredScope], values: new Map([[expiredScope, Buffer.from(secret)]]) }, config,
      lines: ['/config\n', 'expired fixture\n', '/config\n', '/exit\n'],
    });
    assert.match(expired.output.toString(), /key saved \|[\s\S]*HTTP 401[\s\S]*key unset/u);
    assert.equal(expired.sequence.filter(([op, action]) => op === 'private' && action === 1).length, 1);
    const loaded = execute('private-load', pi, configured, { records, config: remember,
      lines: ['/config\n', '/key session\n', `${secret}\n`, '/config\n', '/endpoint https://synthetic.invalid/different\n', '/config\n', '/exit\n'] });
    assert.match(loaded.output.toString(), /key saved \|[\s\S]*key session \|[\s\S]*key unset/u);
    assert.ok(!loaded.sequence.some(([op, action]) => op === 'private' && action === 2));
    const anonymous = execute('private-anonymous', pi, [...configured, '--no-auth'], { records, config: settings, lines: ['/key save\n', '/key forget\n', '/exit\n'] });
    assert.ok(!anonymous.frames.some(frame => frame.op === 103));
    const bad = execute('private-bad-read', pi, configured, { records: { ...records, badRead: true }, config: settings, lines: ['/config\n', '/exit\n'] });
    assert.ok(bad.output.includes('Private record could not be loaded') && bad.output.includes('key unset'));
    const forgotten = execute('private-forget', pi, configured, { records, config: settings, lines: ['/key forget\n', '/config\n', '/exit\n'] });
    assert.ok(forgotten.output.includes('no private record remains') && forgotten.output.includes('key unset') && !records.values.has(scope));
    const denied = execute('private-denied', pi, configured, { records: { denied: true }, config: settings, lines: ['/key save\n', '/exit\n'] });
    assert.ok(denied.output.includes('Private credential storage is unavailable') && !denied.output.includes(ttyMode('secret')));
    assert.ok(denied.frames.some(frame => frame.op === 103 && frame.status === 3), 'the unprivileged replay must exercise a real denial response');
    const uncertain = execute('private-uncertain', pi, configured, { records: { ...records, badWrite: true }, config: settings,
      lines: ['/key save\n', `${secret}\n`, '/config\n', '/exit\n'] });
    assert.ok(uncertain.output.includes('Private record save not confirmed') && uncertain.output.includes('key unset'));
    assert.equal(uncertain.sequence.filter(([op, action]) => op === 'private' && action === 2).length, 1);
  },
  protection() {
    const denied = execute('no-echo-denied', pi, ['pi', '--inline'], { denyMode: true, expected: 1n });
    assert.equal(denied.inputAt, 0);
    assert.ok(!denied.output.includes(ttyMode('secret')));
    const split = execute('separate-pty', pi, configured, { config, splitTty: true, lines: ['/key\n', '/exit\n'] });
    assert.ok(!split.output.includes(ttyMode('secret')));
    const calls = execute('force-tool', pi, configured, { config, lines: ['/key\n', `${secret}\n`, '你好\n', '/permission allow\n', 'forced tool\n', 'after errors\n', '/exit\n'] });
    assert.ok(calls.output.includes('Protected terminal execution is unavailable') && calls.output.includes('Invalid or disabled tool request'));
    assert.ok(calls.output.includes('history intact'));
    assert.ok(!calls.output.includes('SYNTHETIC') && !calls.frames.some(frame => [2, 29, 45].includes(frame.op)));
    const deniedProbe = execute('managed-denied', pi, configured, { config, managed: 'denied', lines: ['/permission allow\n', '/exit\n'] });
    assert.ok(deniedProbe.output.includes('Protected terminal execution is unavailable') && !deniedProbe.frames.some(frame => [2, 45, 101].includes(frame.op)));
    assert.ok(deniedProbe.frames.some(frame => frame.op === 102 && frame.status === 3), 'the unprivileged replay must exercise a real denial response');
    const approved = execute('managed-approved', pi, [...configured, '--no-auth'], { config, managed: true, lines: ['approved fixture\n', 'y\n', '/exit\n'] });
    assert.ok(approved.output.includes('managed fixture complete'));
    assert.ok(approved.output.includes(ttyMode('secret')) && !approved.output.includes(ttyMode('secret-paste')));
    assert.deepEqual(approved.sequence.filter(([op]) => op === 'managed-launch' || op === 'reap-tree'), [['managed-launch', 801], ['reap-tree', 801]]);
    const refused = execute('managed-declined', pi, [...configured, '--no-auth'], { config, managed: true, lines: ['approved fixture\n', 'n\n', '/exit\n'] });
    assert.ok(!refused.frames.some(frame => [2, 45, 101].includes(frame.op)));
    const blocked = execute('managed-files-denied', pi, [...configured, '--no-auth'], {
      config, managed: true, denyLaunch: true, lines: ['approved fixture\n', 'y\n', '/exit\n'],
    });
    assert.ok(blocked.frames.some(frame => frame.op === 101 && frame.status === 3));
    assert.ok(!blocked.frames.some(frame => frame.op === 2 || frame.op === 29));
    assert.deepEqual(blocked.sequence.filter(([op, fd]) => op === 'close' && fd !== 12), [['close', 9], ['close', 8]]);
    const terminalProbe = compile('managed-terminal.zbin', [path.join(fixture, 'managed-terminal.obr'), path.join(app, 'Tools/terminal.obr')]);
    const session = execute('managed-session', terminalProbe, ['managed-terminal'], { managed: true, interactive: true });
    assert.deepEqual(session.sequence, [['managed-launch', 801], ['close', 9], ['job-write', 8], ['close', 8], ['cancel-tree', 801], ['reap-tree', 801]]);
  },
  ui() {
    const encoder = compile('pi-paste-encoder.zbin', [path.join(fixture, 'paste.obr')]);
    const termKey = compile('obr.term.key.zdll', [path.join(lib, 'obr/term/key.obr')], ['-shared']);
    execute('pi-paste-encoder', encoder, ['pi-paste-encoder'], { extraLibraries: [{ name: 'obr.term.key', bytes: termKey }] });
    const observed = (status, composer) => {
      const lines = [status, composer, '', 'Enter send'];
      return { lines, rows: lines.length, text: lines.join('\n') };
    };
    const accepted = 'Key set for this endpoint and session';
    const ready = '>  Message Pi or type /help';
    assert.equal(sessionKeyAccepted(observed('No key', sessionKeyPrompt), secret), false);
    assert.equal(sessionKeyAccepted(observed(accepted, sessionKeyPrompt), secret), false, 'notice may appear before the composer is repainted');
    assert.equal(sessionKeyAccepted(observed('No key', ready), secret), false);
    assert.equal(sessionKeyAccepted(observed(accepted, ready), secret), true);
    assert.throws(() => sessionKeyAccepted(observed(accepted, `${sessionKeyPrompt} ****`), secret), /unexpected input/u);
    assert.throws(() => sessionKeyAccepted(observed(`${accepted} ${secret.slice(0, 8)}`, ready), secret), /appeared on the grid/u);
    const image = compile('pi-ui.zbin', [path.join(repo, 'Toolchain/fixtures/pi-ui.obr'),
      path.join(app, 'UI/ui.obr'), path.join(app, 'UI/screen.obr')]);
    const info = inspectImageBytes(image, { role: 'any' });
    assert.equal(info.format, 'ZBIN');
    assert.equal(info.kind, 1);
    assert.ok(info.zbin.imports.every(i => !i.unresolved && i.moduleName === 'obr.sys.print'));
    const hidden = 'test-key';
    const edit = execute('ui-edit', image, ['pi-ui'], { hidden, lines: [`${hidden}\n`, '\x1b[A\n', 'ab\x1b[D中\x7fx\x1b[3~\n', '\x03', 2n, '\x04'] });
    assert.ok(edit.output.includes(ttyMode('secret')) && !edit.output.includes(ttyMode('secret-paste')));
    const visible = edit.output.toString().replace(/\x1b\[[0-9;]*m/gu, '').replaceAll('\r\n', '\n');
    assert.match(visible, /stream:before!after中文\nstream:end!\ninvalid:�!/u);
    for (const marker of ['secret accepted', '[answer] {}', '[answer] {ax}', '[info] eof']) {
      assert.ok(visible.includes(marker), marker);
    }
    assert.equal(visible.match(/\[info\] interrupted/gu)?.length, 2, 'raw Ctrl+C and delivered SIGINT');
    const keypad = execute('ui-keypad-navigation', image, ['pi-ui'], {
      hidden, lines: [`${hidden}\n`, 'Notebook中g', '\x1b[57423u', '\x1b[57418u'.repeat(8),
        '\x1b[57418', ';1u', '\x1b[57418;1:3u', '!', '\x1b[57417;1:2u',
        '\x1b[57417;3u\x1b[57417;5u\x1b[57417;2u\x1b[57407;129u', '\x1b[57426;65u',
        '\x1b[57424u', '?\n', 'draft', '\x1b[57419u\x1b[57420u\n', '\x1b[57419u\x1b[57419u\n', '\x04'],
    });
    const keypadOutput = keypad.output.toString().replace(/\x1b\[[0-9;]*m/gu, '');
    assert.match(keypadOutput, /\[answer\] \{draft\}/u, 'keypad Down restores the draft');
    assert.equal(keypadOutput.match(/\[answer\] \{Notebook中g\?\}/gu)?.length, 2,
      'keypad navigation edits across CJK and recalls the submitted text');
    const paste = execute('ui-paste', image, ['pi-ui'], {
      hidden, lines: [`${hidden}\n`, '\x1b[200~甲\r', '\n乙\n丙\x1b[201~', '\n', '\x1b[200~甲\n乙\n丙\x1b[201~', '\n', '\x04'],
      beforeInput(index, vt) {
        if (index === 2) assert.ok(!vt.includes('甲'), 'partial paste must stay buffered');
        if (index === 3 || index === 5) {
          const rendered = vt.replace(/\x1b\[[0-9;]*m/gu, '');
          assert.ok(rendered.endsWith('pi > 甲↵乙↵丙'), 'completed bracketed paste must be visible before Enter');
          assert.ok(!rendered.includes('[answer]'), 'paste line breaks must not submit a command');
        }
        if (index === 4 || index === 6) {
          const rendered = vt.replace(/\x1b\[[0-9;]*m/gu, '');
          assert.ok(rendered.includes('[answer] {甲\r\n乙\r\n丙}\r\n'), 'multiline reply returns the raw VT cursor to column zero');
        }
      },
    });
    assert.equal(paste.inputAt, 7);
    const scrollRows = Array.from({ length: 32 }, (_, i) => `scroll-${i}`);
    execute('ui-scroll-reply', image, ['pi-ui'], {
      hidden, lines: [`${hidden}\n`, `\x1b[200~${scrollRows.join('\n')}\x1b[201~`, '\n', '\x04'],
      beforeInput(index, vt) {
        if (index === 3) {
          const rendered = vt.replace(/\x1b\[[0-9;]*m/gu, '');
          assert.ok(rendered.includes(`[answer] {${scrollRows.join('\r\n')}}\r\n`),
            'the scrollback reply title and every adjacent row must start at column zero on a raw VT');
          assert.ok(!/(?<!\r)\n/u.test(vt), 'raw VT reply contains a line feed without a carriage return');
        }
      },
    });
    const review = execute('ui-review', image, ['pi-ui', '--review'], {
      lines: ['\x1b[5~', '\x1b[57421;1:2u', [62, 18], [62, 18], [80, 24], 'n\n', '\x0f', '\x0f', '\x04'],
      beforeInput(index, vt) {
        if (index === 2) assert.ok(vt.includes('BEGIN-CHECK'));
        if (index === 3 || index === 5) {
          const composer = index === 3 ? 16 : 22;
          assert.ok(vt.includes(`\x1b[${composer};1H`) && vt.includes('Review? [y/N]') && vt.includes('END-CHECK'));
          assert.ok(vt.includes('PgUp  Review full command') && !vt.includes('previous-command'));
          assert.ok(!vt.includes(ttyMode('off')) && !vt.includes(ttyMode('text')), 'resize preserves the secret input context');
        }
        if (index === 4) assert.ok(vt.length === 0, 'an idle deadline at unchanged dimensions must not repaint');
      },
    });
    assert.ok(review.output.includes('\x1b[?1049h') && review.output.includes('\x1b[?1049l'));
    assert.ok(review.output.includes('demo-output'));
  },
};

const requested = selected.filter(name => name !== '--protocol');
for (const name of requested.length ? requested : suiteNames) {
  suites[name]();
  console.log(`PASS Pi ${name}: default ZBIN / synthetic inputs only (${work})`);
}
if (selected.includes('--protocol')) {
  await import('./json-sse.test.mjs');
}
