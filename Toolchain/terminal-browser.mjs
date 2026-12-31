// Boot the real page with a disposable NAS. Neither the user's home nor live
// account data is part of the fixture. All keyboard input goes through ZKP2.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer, preview } from 'vite';
import WebSocket, { WebSocketServer } from 'ws';
import { guestTargets, kernelZbinArgs, paths } from './Build/Plan.mjs';
import { startServer } from '../ZerOS-PRO/Hardware/Nas/Server/serve.mjs';
import { installVim } from '../ZerOS-PRO/Hardware/Nas/Server/provision.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');
const p = paths(repo);
export const work = path.resolve(process.env.ZEROS_DEV_ROOT || path.join(repo, 'dev'), 'Debug', 'terminal');
export const root = path.join(work, 'Root');
const targets = guestTargets(repo);
const marker = path.join(work, '.isolated-terminal-root');
const lock = path.join(work, '.terminal-test.lock');
let locked = false;

// Validate options before reserving or replacing a fixture, including when
// invoked by Node's CLI rather than via the npm script.
export function testFlags(more = []) {
  const flags = process.argv.slice(2);
  const options = ['--prepared','--installed',...more];
  if (flags.includes('--help') || flags.includes('--dry-run')) {
    console.log(`Usage: node ${path.basename(process.argv[1])} ${options.map(s=>`[${s}]`).join(' ')}`);
    process.exit(0);
  }
  for (const flag of flags) assert.ok(options.includes(flag),`unknown option: ${flag}`);
  assert.ok(!flags.includes('--prepared') || !flags.includes('--installed'),'choose --prepared or --installed');
  return flags;
}

function reserveRoot() {
  if (locked) return;
  fs.mkdirSync(work, {recursive:true});
  if (fs.existsSync(lock)) {
    const owner = Number(fs.readFileSync(lock, 'utf8'));
    if (owner === process.ppid && String(owner) === process.env.ZEROS_TERMINAL_LOCK_OWNER) {
      locked = true;
      return;
    }
    if (!Number.isSafeInteger(owner) || owner < 1) throw new Error(`Invalid guest test lock: ${lock}`);
    try {
      process.kill(owner, 0);
      throw new Error(`Guest test root reserved by PID ${owner}; browser suites must run serially`);
    } catch (e) {
      if (e.code !== 'ESRCH') throw e;
      fs.unlinkSync(lock);
    }
  }
  fs.writeFileSync(lock,String(process.pid),{flag:'wx'});
  locked = true;
  process.once('exit',()=>{
    if (fs.existsSync(lock) && fs.readFileSync(lock,'utf8') === String(process.pid)) fs.unlinkSync(lock);
  });
}

export function assertIsolated() {
  reserveRoot();
  assert.ok(fs.existsSync(marker) && fs.readFileSync(marker, 'utf8') === root, 'refusing to use an unmarked guest root');
  assert.ok(!fs.lstatSync(root).isSymbolicLink() && fs.realpathSync(root) !== fs.realpathSync(p.root), 'guest test root must be separate');
}

export function configureConsoles(login) {
  assertIsolated();
  const target = path.join(root,'etc/init.conf');
  if (login) fs.copyFileSync(path.join(p.product,'Resource/Etc/init.conf'), target);
  else fs.writeFileSync(target, [1,3].map(n =>
    `[console-shell-${n}]\nexec=/os/sh\nuser=0\ngroup=0\nconsole=${n}\nrestart=never\nenabled=yes\n`).join('\n'));
}

export function stage({ login = false } = {}) {
  reserveRoot();
  if (fs.existsSync(root)) {
    assertIsolated();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 125 });
  }
  fs.writeFileSync(marker, root);
  for (const name of ['app', 'bin', 'os', 'lib', 'kernel', 'drivers', 'font']) {
    fs.cpSync(path.join(p.root, name), path.join(root, name), { recursive: true });
  }
  fs.cpSync(path.join(p.product, 'Resource/Etc'), path.join(root, 'etc'), { recursive: true });
  const zones = 'usr/share/zoneinfo';
  if (fs.existsSync(path.join(p.root, zones))) fs.cpSync(path.join(p.root, zones), path.join(root, zones), { recursive: true });
  for (const name of ['boot', 'temp/test', 'home/root', 'tmp', 'var/log']) fs.mkdirSync(path.join(root, name), { recursive: true });
  fs.writeFileSync(path.join(root, 'boot/display'), Buffer.from([0, 4, 0, 3, 1]));
  fs.writeFileSync(path.join(root, 'boot/debug'), Buffer.from([process.env.ZEROS_TERMINAL_TRACE ? 1 : 0]));
  configureConsoles(login);
}

export function compile(ids, destination = root) {
  for (const id of ids) {
    const target = targets.find(t => t.id === id);
    assert.ok(target?.output, `No guest target ${id}`);
    const out = path.join(destination, path.relative(p.root, target.output)) + (target.flags.includes('-shared') ? '.zdll' : '');
    fs.mkdirSync(path.dirname(out), {recursive:true});
    const args = id === 'kernel' ? kernelZbinArgs : ['--legacy'];
    // The compiler derives the shared module name in .obrmeta from the basename.
    const tempDir = fs.mkdtempSync(path.join(path.dirname(out), '.compile-'));
    const temp = path.join(tempDir, path.basename(out));
    console.log('Building', id);
    try {
      const result = spawnSync(path.join(p.compiler, process.platform === 'win32' ? 'obrc.exe' : 'obrc'),
        [...target.sources, ...args, ...target.flags, '-o', temp], { stdio: 'inherit', windowsHide: true });
      if (result.error) throw result.error;
      assert.equal(result.status, 0, `failed to compile ${id}`);
      fs.renameSync(temp, out);
      if (fs.existsSync(temp + '.obrmeta')) fs.renameSync(temp + '.obrmeta', out + '.obrmeta');
    } finally { fs.rmSync(tempDir, { recursive: true, force: true }); }
    if (id === 'app/vim') installVim(destination);
  }
}

// Test-only programs share the guest entry and exit ABI. Keep them off the live NAS.
export function compileProbe(input, name) {
  assertIsolated();
  assert.match(name, /^[a-zA-Z0-9_-]+$/u);
  const output = path.join(root, 'bin', name);
  assert.ok(!fs.existsSync(output), `refusing to overwrite ${output}`);
  try {
    execFileSync(path.join(p.compiler, process.platform === 'win32' ? 'obrc.exe' : 'obrc'), [
      input, path.join(p.lib, 'obr/proc/exit.obr'), '--legacy', '-pie', '-slot', '0',
      '-I', p.lib, '-I', p.memory, '-I', p.board, '-o', output,
    ], { stdio: 'inherit', windowsHide: true });
    return output;
  } catch (error) {
    fs.rmSync(output, {force:true});
    throw error;
  }
}

// Decode the supervisor's published row ring, including wide-cell continuations.
async function inspectGrid(slot) {
  if (!globalThis.__zerosBoot?.some(m => m.Name === 'prompt' || m.Name === 'sh-run')) return null;
  const url = globalThis.performance.getEntriesByType('resource').find(e => e.name.includes('/Motherboard/Bootstrap/Motherboard.ts'))?.name;
  if (!url) return null;
  const page = (await import(url)).ZerOS.Hardware.Motherboard.Motherboard;
  const layout = (await import(new globalThis.URL('../../Machine/MachineLayout.generated.ts', url).href)).ZerOS.Hardware.Machine;
  const read = async (at, n) => {
    const data = await page.ReadKernel(at, n);
    return new DataView(data.buffer, data.byteOffset, data.length);
  };
  const word = (v, i) => Number(v.getBigUint64(i * 8, true));
  const directory = await read(layout.SupervisorOriginBits + 13440, 16);
  if (slot >= word(directory, 1) || !word(directory, 0)) return null;
  const base = word(await read(word(directory, 0) + slot * 64, 8), 0);
  if (!base) return null;
  const h = await read(base, 128);
  if (word(h, 0) !== 0x434f4e31) return null;
  const cols = word(h, 1), cap = word(h, 2), rows = word(h, 3), first = word(h, 4), stride = word(h, 5) / 8;
  const bytes = new Uint8Array(cap * stride);
  for (let i = 0; i < bytes.length; i += 49152) {
    bytes.set(await page.ReadKernel(base + 1024 + i * 8, Math.min(49152, bytes.length - i)), i);
  }
  const v = new DataView(bytes.buffer);
  const lines = [];
  for (let y = 0; y < rows; y++) {
    const offset = ((y + first) % cap) * stride;
    const n = Math.min(cols, v.getUint32(offset, true));
    let s = '';
    for (let i = 0; i < n; i++) {
      const c = v.getUint32(offset + 8 + 4 * i, true);
      if (c) s += String.fromCodePoint(c);
    }
    lines.push(s.trimEnd());
  }
  return { cols, rows, lines, text: lines.join('\n').trimEnd(), base, first, stride,
    foreground:word(h,11),owner:word(h,12),alternate:word(h,13), status: globalThis.__zerosG3R?.status().Status };
}

export async function withBrowser(test, { boot = /[#$]$/, bundle = false, software = false, isolatedPorts = false, nicPort = null, sensitive = false } = {}) {
  assertIsolated();
  if (nicPort !== null) assert.ok(isolatedPorts && Number.isInteger(nicPort) && nicPort > 0 && nicPort <= 65535);
  const locations = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean);
  const exe = [process.env.ZEROS_CHROME, ...locations.flatMap(dir => ['Google/Chrome/Application/chrome.exe',
    'Microsoft/Edge/Application/msedge.exe'].map(file => path.join(dir, file))), '/usr/bin/chromium', '/usr/bin/google-chrome'].find(x => x && fs.existsSync(x));
  assert.ok(exe, 'Set ZEROS_CHROME to a Chromium executable');
  const profile = fs.mkdtempSync(path.join(work, 'browser-'));
  let nas, vite, browser, ws, send, grid, shot, isolatedBundle, shellSink;
  try {
    nas = await startServer(root, isolatedPorts ? 0 : 8765);
    const options = { configFile: path.join(here, 'vite.config.ts'), logLevel: 'warn' };
    if (isolatedPorts && !bundle) {
      // Change only this test server's modules. A running desktop keeps its own NAS.
      options.plugins = [{
        name: 'isolated-guest', enforce: 'pre',
        transform(code, id) {
          // A live shell bridge may send its own startup command to a new page.
          if (id.endsWith('/Shell/Host/ShellSession.ts')) {
            return 'export const ZerOS = { Hardware: { Shell: { startShellSession() {} } } };';
          }
          if (nicPort !== null && id.endsWith('/Nic/Config/NicConfig.ts')) {
            const endpoint = 'ws://127.0.0.1:8766/';
            assert.ok(code.includes(endpoint + 'nic2'), 'unknown NIC configuration');
            return code.replaceAll(endpoint, `ws://127.0.0.1:${nicPort}/`);
          }
          if (!id.endsWith('/Nas/Config/NasConfig.ts')) return;
          const endpoint = 'ws://127.0.0.1:8765/fs';
          assert.ok(code.includes(endpoint), 'unknown NAS configuration');
          return code.replace(endpoint, `ws://127.0.0.1:${nas.port}/fs`);
        },
      }];
    }
    if (bundle) {
      assert.ok(fs.existsSync(path.join(here,'Dist/index.html')), 'run npm run build first');
      if (isolatedPorts) {
        // Test a disposable copy with just the fixed device URLs redirected.
        // Keep the shipped files intact and never connect to a live shell.
        isolatedBundle = fs.mkdtempSync(path.join(work,'bundle-'));
        fs.cpSync(path.join(here,'Dist'),isolatedBundle,{recursive:true});
        shellSink = new WebSocketServer({host:'127.0.0.1', port:0});
        await once(shellSink, 'listening');
        const sink = `ws://127.0.0.1:${shellSink.address().port}/`;
        const assets = path.join(isolatedBundle,'assets');
        let redirected = false;
        for (const file of fs.readdirSync(assets).filter(f=>f.endsWith('.js'))) {
          const name = path.join(assets,file);
          const original = fs.readFileSync(name,'utf8');
          if (original.includes('ws://127.0.0.1:8765/fs')) redirected = true;
          const updated = original.replaceAll('ws://127.0.0.1:8765/fs',`ws://127.0.0.1:${nas.port}/fs`)
            .replaceAll('ws://127.0.0.1:8773/', sink)
            .replaceAll('ws://127.0.0.1:8766/',nicPort === null ? sink : `ws://127.0.0.1:${nicPort}/`);
          if (updated !== original) fs.writeFileSync(name,updated);
        }
        assert.ok(redirected, 'unknown production NAS URL');
        options.build = {outDir:isolatedBundle};
      }
      vite = await preview({ ...options, preview: {port:isolatedPorts ? 15173 : 5173,strictPort:!isolatedPorts} });
    } else {
      vite = await createServer({ ...options, server: { hmr: false, watch: null, ...(isolatedPorts ? { port: 15173, strictPort: false } : {}) } });
      await vite.listen();
    }
    browser = spawn(exe, ['--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
      '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--window-size=1024,768', 'about:blank'], { windowsHide: true, stdio: 'ignore' });
    const deadline = Date.now() + 15000;
    const active = path.join(profile, 'DevToolsActivePort');
    while (!fs.existsSync(active) && browser.exitCode === null && Date.now() < deadline) await delay(40);
    const port = parseInt(fs.readFileSync(active, 'utf8'), 10);
    const tab = (await (await globalThis.fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t => t.type === 'page');
    ws = new WebSocket(tab.webSocketDebuggerUrl);
    await once(ws, 'open');
    const pending = new Map();
    let id = 0;
    ws.on('message', b => {
      const m = JSON.parse(b.toString());
      if (sensitive && !m.id) return;
      if (m.method === 'Runtime.exceptionThrown') console.error(m.params.exceptionDetails.exception?.description);
      if (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(m.params.type)) console.warn(m.params.args.map(a => a.description ?? a.value).join(' ').slice(0, 600));
      if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error' && !m.params.entry.text.includes('8773')) console.warn(m.params.entry.text.slice(0, 600));
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    });
    send = (method, params = {}) => new Promise((resolve, reject) => {
      const key = ++id;
      const timer = setTimeout(() => { pending.delete(key); reject(new Error(`CDP timeout: ${method}`)); }, 15000);
      pending.set(key, m => { clearTimeout(timer); if (m.error) reject(new Error(m.error.message)); else resolve(m.result); });
      ws.send(JSON.stringify({ id: key, method, params }));
    });
    const evaluate = async expression => {
      const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? 'evaluation failed');
      return result.result.value;
    };
    const key = async (key, code = key, modifiers = 0) => {
      for (const type of ['rawKeyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key, code, modifiers, isKeypad:code.startsWith('Numpad') });
    };
    const text = s => evaluate(`globalThis.ZerOSFeedText(${JSON.stringify(s)})`);
    // Production bundles have no importable .ts modules. Use the existing
    // opt-in prompt counter and file reads for that test, without modifying Dist.
    grid = bundle ? () => evaluate('globalThis.__zerosG3R?.status() ?? null') : (slot = 0) => evaluate(`(${inspectGrid})(${slot})`);
    shot = async name => {
      // The supervisor updates the row ring before GPU scanout. Wait for the
      // compositor to consume the frame as well as checking the guest state.
      await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve(1)))))');
      fs.writeFileSync(path.join(work, `${name}.png`), Buffer.from((await send('Page.captureScreenshot')).data, 'base64'));
    };
    const wait = async (test, ms = 20000, slot = 0) => {
      const until = Date.now() + ms;
      do {
        const value = await grid(slot).catch(err => {
          if (/context was destroyed|Cannot find context|Inspected target navigated/.test(err.message)) return null;
          throw err;
        });
        if (value && (typeof test === 'function' ? test(value) : test.test(value.text))) return value;
        await delay(60);
      } while (Date.now() < until);
      throw new Error(`timeout waiting for ${test}`);
    };
    await send('Runtime.enable');
    await send('Log.enable');
    await send('Page.enable');
    const pagePort = vite.httpServer.address().port;
    await send('Page.navigate', { url: `http://localhost:${pagePort}/?g3r=1` + (software ? '&gpu=software' : '') });
    const initial = await wait(boot, 120000);
    if (bundle) console.log('Dist booted, prompts:',initial.Prompts);
    else console.log('Boot', initial.cols, initial.rows, initial.text.slice(-200));
    await test({ key, text, wait, grid, shot, evaluate, send, initial });
    assert.equal(await evaluate('globalThis.__zerosG3R.faultCount()'), 0, 'guest fault');
  } catch (error) {
    // Live-provider tests type secrets. Never persist a grid, screenshot or
    // execution trace on their failure path, even if input echo regresses.
    if (sensitive) throw error;
    if (send) {
      const detail = (await send('Runtime.evaluate',{expression:`JSON.stringify({boot:globalThis.__zerosBoot?.slice(-5), status:globalThis.__zerosG3R?.status(), faults:globalThis.ZerOSDebug?.faults(), trace:globalThis.ZerOSDebug?.trace.dump().slice(-100)},(_,v)=>typeof v==='bigint'?String(v):v)`}).catch(()=>null))?.result?.value;
      if (detail) { fs.writeFileSync(path.join(work, 'failure.json'), detail); console.error(detail.slice(0, 850)); }
    }
    if (shot) await shot('failure').catch(() => {});
    if (grid) {
      const g = await grid().catch(() => null);
      if (g) console.error(`tty owner=${g.owner} foreground=${g.foreground} alternate=${g.alternate}\n${g.text}`);
    }
    throw error;
  } finally {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id: 0, method: 'Browser.close' }));
    if (browser && browser.exitCode === null) {
      const timeout = setTimeout(() => browser.kill(), 3000);
      await once(browser, 'exit');
      clearTimeout(timeout);
    }
    ws?.terminate();
    await vite?.close();
    await nas?.close();
    if (shellSink) {
      for (const client of shellSink.clients) client.terminate();
      await new Promise(resolve => shellSink.close(resolve));
    }
    if (isolatedBundle) fs.rmSync(isolatedBundle, {recursive:true,force:true,maxRetries:5});
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
