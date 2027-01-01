/** Real page, workers, software GPU and NAS on an isolated root. Node 22+, Chromium. */
import assert from 'node:assert/strict';
import process from 'node:process';
import console from 'node:console';
import { Buffer } from 'node:buffer';
import { setTimeout, clearTimeout } from 'node:timers';
import fs from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'vite';
import { browserExecutable } from './browser-executable.mjs';
import { redirectGuestEndpoints } from './i1-vite.mjs';
import { firmwareTargets, kernelTarget, kernelZbinArgs, resolveObrc } from './Build/Plan.mjs';
import { startServer } from '../ZerOS-PRO/Hardware/Nas/Server/serve.mjs';
import { inspectImageFile } from './image-contract-host.mjs';

const repo = path.resolve(import.meta.dirname, '..');
const temp = fs.mkdtempSync(path.join(process.env.ZEROS_TEST_TMP || os.tmpdir(), 'zeros-rom-'));
const root = path.join(temp, 'Root');
const rom = process.env.ZEROS_FIRMWARE_DIR = path.join(temp, 'ROM');
const kernel = path.join(root, 'kernel/start');
const compiler = resolveObrc(repo);
const wire = process.argv.includes('--wire');
const chrome = browserExecutable(process.env.CHROME_PATH);
let server, httpServer, nas, child, socket;
try {
  fs.mkdirSync(path.dirname(kernel), { recursive: true });
  fs.mkdirSync(path.join(root, 'boot'));
  const target = kernelTarget(repo, { root });
  if (wire) {
    const {buildStaticReturnImage, buildLibraryImage, buildThreadLibrary} = await import('./zbin-load-probe.mjs');
    fs.writeFileSync(path.join(root,'branch.zdll'), buildThreadLibrary());
    fs.writeFileSync(path.join(root, 'client'), buildStaticReturnImage());
    fs.writeFileSync(path.join(root, 'libprobe.zdll'), buildLibraryImage(7));
    const flags = target.includes.flatMap(d => ['-I', d]);
    const fixtures = path.join(repo, 'ZerOS-PRO/Hardware/Cpu/Test');
    execFileSync(compiler, [path.join(repo,'ZerOS-PRO/Hardware/Sandbox/Test/StreamEcho.obr'), ...flags, '-o', path.join(root, 'echo')]);
    // Exceed the old 8 MiB total allocation even before the reserved prefix and stack.
    execFileSync(compiler, [path.join(fixtures,'WireGuest.obr'), '--heap-bytes', '9437184', ...flags, '-o', path.join(root, 'guest')]);
    const reserved = inspectImageFile(path.join(root, 'guest'), {role:'exec'}).plan.totalReservedBytes;
    assert.ok(reserved > 8388608n, 'fixture must exceed the old task quantum');
    console.log('guest reserved bytes:', String(reserved));
    execFileSync(compiler, [path.join(fixtures,'WireSupervisor.obr'), path.join(repo,'Compiler/ObrCompiler/lib/obr/sys/nas.obr'), '--freestanding', ...flags, '-o', kernel]);
  } else if (process.env.ZEROS_TEST_KERNEL) fs.copyFileSync(process.env.ZEROS_TEST_KERNEL, kernel);
  else execFileSync(compiler,
    [...target.sources, ...kernelZbinArgs, ...target.linkFlags, ...target.includes.flatMap(d => ['-I', d]), '-o', kernel]);
  nas = await startServer(root, 0);
  server = await createServer({
    configFile: path.join(import.meta.dirname, 'vite.config.ts'),
    cacheDir: path.join(temp, 'vite'),
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
    plugins: [{
      name: 'isolated-boot', enforce: 'pre',
      // Vite injects a reload client even when its WebSocket listener is disabled.
      transformIndexHtml: { order: 'post', handler: html => html.replace('<script type="module" src="/@vite/client"></script>', '') },
      // This boot fixture has no NIC peer. Keep any NIC requests on its own listener.
      transform: (source, id) => redirectGuestEndpoints(source, id, { nas: nas.port, nic: nas.port }),
    }],
  });
  httpServer = createHttpServer(server.middlewares);
  httpServer.listen(Number(process.env.ZEROS_TEST_PORT ?? 0), '127.0.0.1');
  await once(httpServer, 'listening');
  const origin = `http://127.0.0.1:${httpServer.address().port}`;
  for (const file of [...firmwareTargets(repo).map(t => path.join(rom, t.name)), kernel, ...(wire ? [path.join(root, 'guest')] : [])]) {
    const bytes = fs.readFileSync(file);
    assert.equal(bytes.toString('latin1', 0, 4), 'ZBIN');
    assert.equal(bytes.readUInt16LE(6), 1);
    assert.equal(bytes.readBigUInt64LE(8), BigInt(bytes.length));
    console.log(path.basename(file), 'ZBIN kind=1', bytes.length);
  }
  child = spawn(chrome, ['--headless', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=0', `--user-data-dir=${path.join(temp, 'profile')}`, 'about:blank'], {stdio:['ignore','ignore','pipe']});
  const endpoint = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', () => reject(Error('Chrome exited')));
    child.stderr.on('data', chunk => {
      const url = /DevTools listening on ws:\/\/([^/]+)/.exec(String(chunk));
      if (url) resolve('http://' + url[1]);
    });
  });
  const tab = (await (await globalThis.fetch(endpoint + '/json/list')).json()).find(t => t.type === 'page');
  socket = new globalThis.WebSocket(tab.webSocketDebuggerUrl);
  await once(socket, 'open');
  let seq = 0;
  const callbacks = new Map();
  const webSockets = new Set();
  socket.onmessage = ({data}) => {
    const {id,result,error,method,params} = JSON.parse(data);
    if (id) { callbacks.get(id)?.(result,error); callbacks.delete(id); }
    if (method === 'Network.webSocketCreated') webSockets.add(params.url);
    if (method === 'Runtime.exceptionThrown' || (method === 'Runtime.consoleAPICalled' && params.type === 'error')) console.error(JSON.stringify(params).slice(0,900));
  };
  function call(method,params = {}) {
    return new Promise((resolve,reject) => {
      callbacks.set(++seq,(result,error) => error ? reject(Error(error.message)) : resolve(result));
      socket.send(JSON.stringify({id:seq,method,params}));
    });
  }
  await call('Runtime.enable');
  await call('Page.enable');
  await call('Network.enable');
  await call('Page.addScriptToEvaluateOnNewDocument',{source:`
    globalThis.Worker = class extends Worker {
      constructor(...args) { super(...args); this.addEventListener('message', ({data}) => {
        if (data?.message) globalThis.__boardError = String(data.message);
        if (data?.kind === 'core-stop' && data.ordinal === 2 && data.snapshot?.Mode === 'zcp3') {
          globalThis.__supervisorStop = [data.reason, data.op, data.snapshot.Registers[0], data.snapshot.Pc];
        }
      }); }
    };`});
  const original = fs.readFileSync(kernel);
  for (const scenario of wire ? ['wire'] : ['boot','driver','old','truncated']) {
    const bad = scenario !== 'boot' && scenario !== 'wire';
    const bytes = Buffer.from(original);
    if (scenario === 'driver') bytes.writeUInt16LE(3,6);
    if (scenario === 'old') bytes.write('ZPB1',0);
    if (bad) fs.writeFileSync(kernel, scenario === 'truncated' ? bytes.subarray(0, 64) : bytes);
    console.log('scenario:',scenario);
    await call('Page.navigate',{url:`${origin}/?gpu=software&scenario=${scenario}`});
    const end = Date.now() + 45000;
    const goal = wire ? 'guest-58' : bad ? 'guest-54' : 'flag-ack';
    let marks = [], last = [];
    while (Date.now() < end) {
      const state = await call('Runtime.evaluate',{expression:`location.search.includes('scenario=${scenario}') && (globalThis.__boardError || globalThis.__zerosBoot?.map(m=>m.Name))`,returnByValue:true});
      marks = state.result.value || [];
      if (typeof marks === 'string') throw Error(marks);
      if (marks.length > last.length) console.log(marks.slice(last.length).join(','));
      last = marks;
      if (marks.includes(goal)) break;
      if (wire && marks.includes('load-go')) {
        const stop = await call('Runtime.evaluate',{expression:'globalThis.__supervisorStop',returnByValue:true});
        if (stop.result.value) throw Error(`premature supervisor stop ${JSON.stringify(stop.result.value)}`);
      }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    for (const name of ['logo','loader','bios','bios-go','load-enter','load-read',goal]) assert.ok(marks.includes(name),`missing ${name}`);
    const inputInjection = await call('Runtime.evaluate', { expression:"'ZerOSFeedText' in globalThis", returnByValue:true });
    assert.equal(inputInjection.result.value, false, 'page must not export a global text injector');
    assert.equal(marks.includes('load-go'), !bad);
    if (wire) assert.ok(marks.includes('guest-59'), 'missing successful remap');
    if (wire) assert.ok(marks.includes('guest-60'), 'missing rejected install rollback');
    if (wire) assert.ok(marks.includes('guest-61'), 'missing explicit module transaction');
    if (wire) assert.ok(marks.includes('guest-62'), 'missing GPU transfer and attention');
    if (wire) assert.ok(marks.includes('guest-63'), 'missing isolated sandbox streams');
    if (wire) assert.ok(marks.includes('guest-64'), 'missing shared thread, fork and module checks');
    if (wire) assert.ok(marks.includes('raw-65'), 'missing shared page lifecycle checks');
    if (!wire) assert.equal(marks.includes('boot'), !bad);
    if (scenario === 'boot') assert.ok(marks.includes('vfs-enter') && marks.includes('flag-stop'));
    if (bad) assert.ok(!marks.includes('flag-done') && !marks.includes('flag-ack'));
  }
  assert.deepEqual([...webSockets], [`ws://127.0.0.1:${nas.port}/fs`], 'boot opens only the isolated NAS WebSocket');
} finally {
  if (socket?.readyState === 1) socket.send(JSON.stringify({id:999999,method:'Browser.close'}));
  if (child?.pid && child.exitCode === null) {
    const timer = setTimeout(() => child.kill(),3000);
    await once(child,'exit');
    clearTimeout(timer);
  }
  if (httpServer?.listening) await new Promise((resolve, reject) => {
    httpServer.close(error => error ? reject(error) : resolve());
  });
  await server?.close();
  await nas?.close();
  fs.rmSync(temp,{recursive:true,force:true,maxRetries:5});
}
