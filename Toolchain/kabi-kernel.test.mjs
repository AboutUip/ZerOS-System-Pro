import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { kernelSources, kernelZbinArgs } from './Build/Plan.mjs';
import { singleMappingTransfer } from './fixtures/kabi-kernel-transfer.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const compiler = process.env.OBRC ? path.resolve(process.env.OBRC) : path.join(repo, 'Compiler/ObrCompiler', process.platform === 'win32' ? 'obrc.exe' : 'obrc');
const kernel = name => path.join(repo, 'ZerOS-PRO/Kernel', `${name}.obr`);
const replay = Number(process.env.KABI_WAIT_REPLAY ?? 0);
assert.ok([0, 1, 2, 3, 4].includes(replay));
const baseline = replay && process.env.KABI_WAIT_BASELINE;
const measured = name => baseline && ['Sys/kabi', 'Sys/dispatch', 'Sched/park', 'Sched/swaitq'].includes(name)
  ? path.join(path.resolve(baseline), `${path.basename(name)}.obr`) : kernel(name);
const source = name => fs.readFileSync(kernel(name), 'utf8');
// Detect drift in limits currently owned by modules outside the A package.
function declared(text, name) {
  const match = text.match(new RegExp(`const long ${name} = (\\d+)L;`));
  assert.ok(match, `missing limit ${name}`); return Number(match[1]);
}
const limits = source('Sys/kabiinspect');
const entry = source('Proc/entry');
const runtimeText = fs.readFileSync(path.join(repo, 'ZerOS-PRO/Hardware/Cpu/Native/ServiceWire.ts'), 'utf8');
assert.equal(declared(limits, 'KabiMaxArguments'), declared(entry, 'EntryMaxItems'));
assert.equal(declared(limits, 'KabiEnvironmentBytes'), declared(entry, 'EntryEnvBudget'));
assert.equal(declared(fs.readFileSync(path.join(repo, 'ZerOS-PRO/Kernel/Sys/kabi.mr'), 'utf8'), 'KabiArgumentBytes'), declared(entry, 'EntryArgBudget'));
const sysconf = source('Sys/syscall');
if (sysconf.includes('const long SysconfLineMax')) {
  assert.equal(declared(fs.readFileSync(path.join(repo, 'ZerOS-PRO/Kernel/Sys/kabi.mr'), 'utf8'), 'KabiTextLineBytes'), declared(sysconf, 'SysconfLineMax'));
}
assert.equal(declared(limits, 'KabiSymbolBytes'), declared(source('Exec/imagecheck'), 'ImagecheckZbinSectionBytes'));
assert.equal(declared(limits, 'KabiTransferBytes'), Number(runtimeText.match(/Zcp3BridgeMaxTransferBytes = (\d+)n/)?.[1]));
assert.equal(declared(limits, 'KabiStagedLibraries'), declared(source('Exec/dynbind'), 'DynLimit'));
const artifacts = process.env.KABI_WORKDIR;
const dir = path.resolve(artifacts || os.tmpdir());
fs.mkdirSync(dir, { recursive: true });
const work = fs.mkdtempSync(path.join(dir, 'kabi-kernel-'));
try {
  const target = kernelSources(repo, { root: work });
  function compile(files, out, flags = []) {
    const result = spawnSync(compiler, [...files, ...new Set([...kernelZbinArgs, '--freestanding']), ...flags,
      ...target.includes.flatMap(folder => ['-I', folder]), '-o', out],
      { cwd: work, encoding: 'utf8', timeout: 300000 });
    assert.equal(result.status, 0, `${out}: ${result.error ?? ''}\n${result.stdout}\n${result.stderr}`);
  }
  const objects = ['Exec/guestsvc', 'Fs/nasfd', 'Sys/kabisys', 'Sys/kabifs', 'Fs/vfs/Perm', 'Sys/kabi', 'Sys/kabiinspect', 'Sys/kabimanage', 'Sys/kabijob', 'Sys/dispatch', 'Sched/park'];
  if (!process.argv.includes('--probe-only')) {
    for (const file of objects) compile([kernel(file)], `${path.basename(file)}.zlo`, ['-c']);
  }
  for (const file of ['Sys/dispatch', 'Sched/park', 'Exec/guestsvc']) {
    assert.doesNotMatch(source(file), /\b(?:guestReset|guestSvc|terminalIsShell|userHome|syscallDispatch|conlinePump|dispatchBreak|parkGuestIo|parkTimerRemain|drvHandover|deviceBusService|inputHubService)\b/);
  }
  // Isolate just the NAS transport under a test namespace. The compiler
  // otherwise also resolves the standard library's own implementation.
  const nasDecl = fs.readFileSync(path.join(repo, 'Compiler/ObrCompiler/lib/obr/sys/nas.mr'), 'utf8');
  fs.writeFileSync(path.join(work, 'testnas.mr'), nasDecl.replace('namespace obr {', 'namespace fixture {'));
  const isolated = file => {
    const text = fs.readFileSync(file, 'utf8');
    const source = text.replaceAll('import obr.sys.nas;', 'import testnas;').replaceAll('obr::nas::', 'fixture::nas::');
    if (text === source) return file;
    const dest = path.join(work, path.basename(file));
    fs.writeFileSync(dest, source);
    return dest;
  };
  compile([...['Sys/kabimem', 'Sys/kabi', 'Sys/kabisys', 'Sys/kabiinspect', 'Sys/kabicred', 'Sys/kabipty', 'Sys/kabifs', 'Sys/kabidir', 'Sys/kabimanage', 'Exec/guestsvc', 'Sched/park', 'Fs/nasfd', 'Fs/fd', 'Fs/pipe', 'Fs/ptty', 'Fs/vfs/Path', 'Fs/vfs/Node', 'Fs/vfs/Perm', 'Sched/swaitq', 'Mm/arena'].map(measured).map(isolated),
    ...['Sys/fsmeta', 'Sys/kabimetaobject', 'Sys/kabimetaattr', 'Sys/kabimetapath', 'Fs/opens'].map(kernel).map(isolated),
    measured('Sys/dispatch'), kernel('Sys/kabijob'), kernel('Sys/kabithread'), kernel('Sys/kabimodule'),
    kernel('Sys/audit'), kernel('Sys/sysshow'), kernel('Sys/security'), kernel('Mm/charge'),
    path.join(repo, 'Toolchain/fixtures/kabi-kernel-services.obr'), path.join(repo, 'Toolchain/fixtures/kabi-kernel-scheduler.obr'),
    path.join(repo, 'Compiler/ObrCompiler/lib/obr/text/text.obr'), isolated(path.join(repo, 'Toolchain/fixtures/kabi-kernel-nas.obr')),
    path.join(repo, 'Toolchain/fixtures/kabi-kernel.obr')], 'probe.zbin', ['-I', work]);
  const { outputFiles } = await build({ stdin: { resolveDir: path.join(repo, 'ZerOS-PRO/Hardware/Cpu/Native'),
    contents: `export { ZerOS } from './ZbinRuntime'; import { ZerOS as Core } from './Zcp3Core'; export const shared = new Core.Hardware.Cpu.Zcp3SharedPages();` },
    bundle: true, write: false, format: 'esm', platform: 'node', target: 'es2022' });
  const { ZerOS, shared } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
  // Same byte-addressed physical bridge as the supervisor; no SQ/CQ knowledge.
  const ram = Buffer.alloc(24000000);
  ram.writeBigUInt64LE(BigInt(replay), 4096);
  const at = Number;
  const platformCalls = [];
  const takesBeforeReply = [];
  let takeCount = 0, hostEpoch = 0n, phase = 'watch', redundantTakes = 0, queries = 0, coreStateQueries = 0;
  let replayDone = false;
  let watchLatched = false, latchHits = 0;
  const idleRounds = 16;
  let remainingIdle = idleRounds;
  const transfer = singleMappingTransfer(4096n, shared);
  const runtime = new ZerOS.Hardware.Cpu.ZbinRuntime({ platform: { platformCall(group, op, args, cpu) {
    const operation = Number(op);
    platformCalls.push([operation, ...args.map(Number)]);
    if (group === 2n) {
      assert.equal(operation, 1);
      const [seat, field, index] = args.map(Number);
      assert.equal(seat, 1);
      if (replay !== 4) {
        assert.equal(index, 4);
        assert.ok([5, 13].includes(field), `unexpected core query ${args}`);
        return 0n; // Core 4 has no outgoing runnable image or hardware notification.
      }
      queries++;
      if (field === 21) return hostEpoch;
      if (field === 19) {
        assert.equal(index, 9);
        if (!watchLatched) return 0n;
        latchHits++;
        return 1n;
      }
      assert.equal(index, 4);
      if (field === 5) { coreStateQueries++; return 1n; }
      assert.equal(field, 11);
      return 0n;
    }
    assert.equal(group, 1n);
    if (replay === 4 && operation === 36) return 9n;
    if (replay === 4 && operation === 6) {
      takeCount++;
      ram.writeBigUInt64LE(BigInt(takeCount) * 100000n, 840);
      const consumer = 8192;
      if (phase === 'reply') {
        if (ram.readBigUInt64LE(consumer + 160) === 99n) {
          assert.equal(++redundantTakes, 1, 'attention should be observed before a second empty take');
          return 0n;
        }
        assert.equal(ram.readBigUInt64LE(consumer + 160), 0n);
        assert.equal(ram.readBigUInt64LE(consumer + 448), 1n);
        takesBeforeReply.push(redundantTakes);
        if (takesBeforeReply.length === 1000) { replayDone = true; return null; }
        redundantTakes = 0;
        ram.writeBigUInt64LE(0n, 4104);
        remainingIdle = idleRounds;
        phase = takesBeforeReply.length % 100 === 0 ? 'timer' : 'watch';
      }
      if (phase === 'timer') {
        const timer = Buffer.alloc(8);
        timer.writeBigUInt64LE(17n);
        cpu.memory.writeRange(args[0], 8n, timer, { allowDevice: false });
        phase = 'watch';
        watchLatched = true;
        return 1n;
      }
      if (phase === 'watch') {
        watchLatched = false;
        const event = Buffer.alloc(8);
        event.writeBigUInt64LE(4n << 32n);
        cpu.memory.writeRange(args[0], 8n, event, { allowDevice: false });
        ram.writeBigUInt64LE(BigInt(takesBeforeReply.length + 1), consumer + 24);
        ram.writeBigUInt64LE(99n, consumer + 160);
        phase = 'publish';
        return 1n;
      }
      if (remainingIdle-- > 0) return 0n;
      assert.equal(ram.readBigUInt64LE(consumer + 160), 99n);
      ram.writeBigUInt64LE(1n, 4104);
      hostEpoch++;
      phase = 'reply';
      return 0n;
    }
    if (operation === 49) {
      const [, action, address, bytes, rights] = args;
      const leases = platformCalls.length === 3 ? [{ address: address + 1n, length: 1n }] : [];
      return installed.memory.anonymousRange(action, address, bytes, rights, 0x1000000000n, 0x2000000000n, 4096n, leases);
    }
    if (operation === 48) {
      if (replay) return 67000000n + (args[0] === 6n ? 16384n : 8192n);
      return ram.readBigUInt64LE(824) === 1n ? 67005000n : 67000000n;
    }
    if (operation === 51) return transfer(cpu.memory, args);
    if (operation === 52) return 0n;
    if (operation === 54 || operation === 55) {
      const [ptr, len] = args.slice(-2);
      const name = Buffer.from(cpu.memory.readRange(ptr, len)).toString();
      assert.equal(name, operation === 54 ? 'lib' : 'run');
      return operation === 54 ? 77n : 4096n;
    }
    assert.ok([1, 3, 40, 41].includes(operation), `unexpected OS operation ${operation}`);
    return 0n;
  } }, extraMappings: [{
    kind: 'bridge', start: 67000000n, length: BigInt(ram.length), readable: true, writable: true,
    read: (offset, width) => width === 8 ? ram.readBigUInt64LE(at(offset)) : BigInt(ram.readUIntLE(at(offset), width)),
    write(offset, value, width) {
      if (width === 8) ram.writeBigUInt64LE(BigInt.asUintN(64, value), at(offset));
      else ram.writeUIntLE(Number(BigInt.asUintN(width * 8, value)), at(offset), width);
    },
    readBytes: (offset, length) => Uint8Array.from(ram.subarray(at(offset), at(offset) + Number(length))),
    writeBytes: (offset, bytes) => ram.set(bytes, at(offset)),
    fillBytes: (offset, length, value) => ram.fill(value, at(offset), at(offset) + Number(length)),
    moveBytes(source, dest, length) { ram.copyWithin(at(dest), at(source), at(source) + Number(length)); return true; }
  }] });
  const installed = runtime.loadExecutable(fs.readFileSync(path.join(work, 'probe.zbin')), { sourceFile: 'probe.zbin', supervisor: true });
  const { core } = installed;
  let stop;
  for (let i = 0; i < (replay ? 256 : 32); i++) {
    stop = core.runSlice(1000000);
    if (replayDone || (stop.kind !== 'yield' && stop.kind !== 'limit')) break;
  }
  if (replay !== 4) {
    assert.equal(stop.kind, 'halt', JSON.stringify(stop, (_, v) => typeof v === 'bigint' ? String(v) : v));
    if (core.getRegister(0) !== 0n) {
      const words = (at, n) => Array.from({ length: n }, (_, i) => ram.readBigUInt64LE(at + i * 8));
      console.error({ sq: words(0, 12), cq: words(128, 8), input: words(320, 5), result: words(1000, 7), platformCalls });
    }
    assert.equal(core.getRegister(0), 0n, `Obr check ${core.getRegister(0)} failed`);
  }
  if (replay === 4) {
    assert.equal(replayDone, true, stop.fault?.message ?? stop.kind);
    assert.equal(takesBeforeReply.length, 1000);
    assert.equal(ram.readBigUInt64LE(4120), 9n, 'the actual loop still handles timer notifications');
    assert.equal(latchHits, baseline ? 0 : 9, 'a latched request still extends the batch');
    const redundant = takesBeforeReply.reduce((sum, n) => sum + n, 0);
    assert.equal(redundant, baseline ? 1000 : 0);
    const syscalls = platformCalls.filter(([op]) => op === 3);
    const schedules = platformCalls.filter(call => call[0] === 1 && call.length === 2);
    assert.deepEqual(syscalls, Array.from({ length: 1000 }, () => [3, 4, 0]));
    assert.deepEqual(schedules, Array.from({ length: 1000 }, () => [1, 4]));
    console.log(`wait replay 4: actual dispatchLoop; ${stop.state.retired} instructions, ${takeCount} takes, ${queries} queries (${coreStateQueries} core-state), ${redundant} extra empty takes before reply, 1000 replies`);
  } else if (replay) {
    const replies = platformCalls.filter(([op]) => op === 3);
    const schedules = platformCalls.filter(([op]) => op === 1);
    if (replay === 3) assert.deepEqual(platformCalls, []);
    else {
      const expected = Array.from({ length: 1000 }, () => [6, 4, 4, 6, 4]).flat();
      assert.deepEqual(replies, expected.map(core => [3, core, 0]));
      assert.deepEqual(schedules, expected.map(core => [1, core]));
    }
    console.log(`wait replay ${replay}: ZCP3 halt r0=0; ${stop.state.retired} instructions, ${platformCalls.length} platform calls, ${replies.length} replies`);
  } else {
    const report = ram.subarray(79000000 - 67000000);
    const printed = Number(report.readBigUInt64LE(16));
    assert.ok(printed > 0 && printed <= 4096);
    assert.match(report.toString('ascii', 16384, 16384 + printed), /0 17 5 37 21 -9\n$/);
    assert.deepEqual(platformCalls.slice(0, 16), [[49, 4, 2, 0, 8192, 3], [49, 4, 3, 0x1000000000, 8192, 1],
      [49, 4, 4, 0x1000000000, 8192, 0], [49, 4, 4, 0x1000000000, 8192, 0],
      [48, 4], [3, 4, 0], [1, 4],
      [48, 4], [48, 4], [3, 4, 0], [1, 4],
      [48, 4], [3, 4, 0], [40, 4, 132], [41, 4, 132], [1, 4]]);
    const services = platformCalls.slice(16);
    assert.deepEqual(services.filter(([op]) => op === 52), [[52, 4, 109, 0, 0, 0], [52, 4, 108, 4096, 8192, 42]]);
    assert.deepEqual(services.filter(([op]) => op >= 54).map(call => call.slice(0, 3)), [[54, 4, 68000000], [55, 4, 77]]);
    // No extra pass/schedule on context restoration, child finish, or spurious wake.
    assert.deepEqual(services.filter(([op, , status]) => op === 3 || (op === 1 && status === undefined)),
      [[3, 4, 13], [1, 4], [3, 4, 0], [3, 4, 0], [1, 4], [3, 4, 0], [1, 4], [3, 4, 29], [1, 4],
        [3, 4, 9], [1, 4], [3, 4, 0], [3, 4, 0]]);
    assert.equal(installed.memory.describeMappings().some(m => m.label === 'anonymous'), false);
    if (!process.argv.includes('--probe-only')) {
      const report = {
        compiler: path.relative(repo, compiler), flags: kernelZbinArgs,
        isolatedObjects: objects,
        executableBytes: fs.statSync(path.join(work, 'probe.zbin')).size,
        result: stop.kind, r0: Number(core.getRegister(0)), retired: String(stop.state.retired), platformCalls,
        coverage: 'ZCP3: production dispatch, park, wait queues, kabimem, kabithread, kabimodule, VFS permissions, NAS fd adapter, PTY, pipe, sysconf, access, redirect, credential reader, enumerate, audit, sysshow, security labels, limits, anonymousRange and metadata 90-98. Isolated scheduler/Proc, OS, loader, NAS transport, device, account, auth and clock fixtures.'
      };
      if (artifacts) {
        const file = path.join(dir, `${path.basename(work)}-result.json`);
        fs.writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
        console.log(`KABI kernel report: ${file}`);
      } else {
        console.log(`KABI kernel probe: ${report.executableBytes} bytes, ${report.retired} retired instructions, r0=${report.r0}`);
      }
    }
    console.log('ZKABI2: ZCP3 dispatch / VFS / NAS fd / PTY / watch / park / mapping / credentials / enumerate / audit / limits / 70-88 / metadata 90-98 / openAt / sync / thread / join / finish / fork / bindlib / symbol / waitword / wakeword passed');
  }
} finally { fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 }); }
