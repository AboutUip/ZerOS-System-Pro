/** Real guest and supervisor ZBIN, no browser or service endpoints. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { MessageChannel, Worker, workerData, parentPort } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { resolveObrc } from './Build/Plan.mjs';

const repo = path.resolve(import.meta.dirname, '..');
const product = path.join(repo, 'ZerOS-PRO/Hardware');
const mm=path.join(repo,'ZerOS-PRO/Kernel/Mm');
const quantum=Number(/MachineTaskWindowQuantumBytes = (\d+)L/.exec(fs.readFileSync(path.join(mm,'machine.mr'),'utf8'))[1]);
if (parentPort) {
  const {cpu, ram, counters} = await import(pathToFileURL(workerData.bundle).href);
  globalThis.postMessage = message => { if (message.kind?.includes('fault')) parentPort.postMessage(message); };
  const {directoryBytes} = ram.RamPagePoolConstants;
  const pool = new SharedArrayBuffer(4 * quantum);
  const directory = new SharedArrayBuffer(directoryBytes);
  assert.ok(ram.bindRamPageAllocator(pool, directory));
  cpu.bindMachineRamPool(pool, directory);
  cpu.declareCoreCount(8);
  for (let i = 0; i < pool.byteLength / 4096; i++) assert.ok(ram.allocateRamPage(65536 + i));
  for (const id of [2, 4, 5, 6, 7]) {
    const channel = new MessageChannel();
    cpu.acceptMountedCore(id, channel.port1);
    channel.port2.unref();
  }
  cpu.seatZbinImage(2, fs.readFileSync(workerData.gate), undefined, true);
  for (let id = 4; id < 8; id++) {
    const origin = 268435456n + BigInt(id - 4) * BigInt(quantum);
    await cpu.nativeBound(2, BigInt(id), origin, BigInt(quantum));
    cpu.seatZbinImage(id, fs.readFileSync(workerData.guest));
  }
  let beatAt = performance.now();
  let timerMax = 0;
  const timer = setInterval(() => { const now = performance.now(); timerMax = Math.max(timerMax, now - beatAt); beatAt = now; }, 1);
  const start = performance.now();
  cpu.schedule(2);
  await cpu.startedRun(2);
  assert.equal(cpu.zcp3CoreReport(2).registers[0], '0', 'supervisor result');
  for (let id = 4; id < 8; id++) await cpu.startedRun(id);
  clearInterval(timer);
  const elapsed = performance.now() - start;
  for (const id of [2, 4, 5, 6, 7]) assert.equal(cpu.zcp3CoreReport(id).registers[0], '0', `core ${id}`);
  const {samples, ...totals} = counters;
  assert.equal(samples.length, 6000);
  const sorted = samples.sort((a, b) => a - b);
  const percentile = q => +sorted[Math.ceil(sorted.length * q) - 1].toFixed(3);
  parentPort.postMessage({result: {elapsedMs: +elapsed.toFixed(1), requestsPerSec: Math.round(6000000 / elapsed),
    p50Ms: percentile(0.50), p95Ms: percentile(0.95), p99Ms: percentile(0.99), timerMaxMs: +timerMax.toFixed(2),
    ...totals, publishMs: +totals.publishMs.toFixed(1), completeMs: +totals.completeMs.toFixed(1)}});
} else {
  const work = fs.mkdtempSync(path.join(process.env.ZEROS_TEST_TMP || os.tmpdir(), 'cpu-wire-'));
  const runtime = path.join(product, 'Cpu/Bootstrap/CpuRuntime.ts');
  const compiler = resolveObrc(repo);
  try {
    for (const [kind, name] of [['gate', 'Gate'], ['guest', 'Guest']]) {
      execFileSync(compiler, [path.join(product, `Cpu/Test/WireThroughput${name}.obr`),
        ...(kind === 'gate' ? ['--freestanding'] : []), '-I', path.join(repo, 'Compiler/ObrCompiler/lib'),
        '-I', mm, '-I', path.join(product, 'Memory'), '-I', path.join(product, 'Motherboard'), '-o', path.join(work, kind)], {cwd: work});
    }
    for (const [label, file] of [['before', process.env.ZEROS_CPU_BASELINE], ['after', runtime]]) {
      if (!file) continue;
      const bundle = path.join(work, `${label}.mjs`);
      await build({stdin: {contents: `import {ZerOS as C, counters} from './Cpu/Bootstrap/CpuRuntime';
        import {ZerOS as R} from './Memory/Space/RamPagePool'; export const cpu=C.Hardware.Cpu, ram=R.Hardware.Memory; export {counters};`,
        resolveDir: product, loader: 'ts'}, bundle: true, platform: 'node', format: 'esm', outfile: bundle,
      plugins: [{name: 'measure-wire', setup(build) {
        build.onLoad({filter: /CpuRuntime\.ts$/}, args => {
          assert.equal(args.path, runtime);
          const contents = fs.readFileSync(file, 'utf8')
            .replace('function yieldHostTurn(): Promise<void> {', 'function yieldHostTurn(): Promise<void> { counters.hostTurns++;')
            .replace('function submitWire(ordinal: number, core: MountedCore, pending: Zcp3SvcPending): boolean {',
              'function submitWire(ordinal: number, core: MountedCore, pending: Zcp3SvcPending): boolean { counters.submitAttempts++; if (!started.has(pending)) started.set(pending,performance.now());')
            .replace('function completeWire(core: MountedCore, pending: Zcp3SvcPending, reply: bigint): void {',
              'function completeWire(core: MountedCore, pending: Zcp3SvcPending, reply: bigint): void { const at=performance.now(); counters.samples.push(at-started.get(pending)); try {')
            .replace(/(pending.phase = "ready";\r?\n)(\s*}\r?\n\r?\n\s*interface ZbinInstallationCandidate)/,
              '$1} finally { counters.completeMs += performance.now()-at; }$2')
            .replace('if (!publishRequest(image, task, pending)) {',
              'const at=performance.now(); const published=publishRequest(image,task,pending); counters.publishMs+=performance.now()-at; if (!published) {')
            .replace('result = installation.runSlice(', 'counters.slices++; result = installation.runSlice(')
            .replaceAll('core.port.postMessage({ kind: "state",', 'counters.stateMessages++; core.port.postMessage({ kind: "state",')
            .replace('port.postMessage({ kind: "sync-memory" });', 'counters.mailbox++; port.postMessage({ kind: "sync-memory" });')
            .concat('\nexport const counters={hostTurns:0,submitAttempts:0,mailbox:0,slices:0,stateMessages:0,publishMs:0,completeMs:0,samples:[]}; const started=new WeakMap();');
          return {contents, loader: 'ts', resolveDir: path.dirname(runtime)};
        });
      }}]});
      for (let run = 0; run < Number(process.env.ZEROS_CPU_RUNS ?? 3); run++) {
        const worker = new Worker(new URL(import.meta.url), {workerData: {bundle, gate: path.join(work, 'gate'), guest: path.join(work, 'guest')}});
        try {
          const result = await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(Error('Wire benchmark timed out')), 30000);
            worker.on('message', message => {
              if (message.result) { clearTimeout(timeout); resolve(message.result); }
              else console.error(message);
            });
            worker.once('error', error => { clearTimeout(timeout); reject(error); });
          });
          assert.ok(result.slices > 0, 'Wire replay must observe CPU execution slices');
          console.log(JSON.stringify({label, run, ...result}));
        } finally { await worker.terminate(); }
      }
    }
  } finally { fs.rmSync(work, {recursive: true, force: true}); }
}
