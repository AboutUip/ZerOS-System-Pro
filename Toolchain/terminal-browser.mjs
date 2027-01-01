// Boot the real page with a disposable NAS. Neither the user's home nor live
// account data is part of the fixture. All keyboard input goes through ZKP2.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer, preview } from 'vite';
import { WebSocketServer } from 'ws';
import { paths, resolveObrc } from './Build/Plan.mjs';
import { browserExecutable } from './browser-executable.mjs';
import { startServer } from '../ZerOS-PRO/Hardware/Nas/Server/serve.mjs';
import { bindNasPage } from './nas-launch.mjs';
import { nasBrowserPipe } from './nas-kiosk.mjs';
import { seedVolumeMeta } from '../ZerOS-PRO/Hardware/Nas/Server/provision.mjs';
import { inspectGrid as inspectVisibleGrid, inspectKeyboard, prepareClipboard, browserFrames } from './terminal-browser-observe.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');
const p = paths(repo);
const liveRoot = path.join(p.product, 'Hardware/Nas/Root');
export const work = path.resolve(process.env.ZEROS_DEV_ROOT || path.join(repo, 'dev'), 'Debug', 'terminal');
export const root = path.join(work, 'Root');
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

function assertSeparate(target, source) {
  const overlaps = (parent, child) => {
    const relative = path.relative(parent, child);
    return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  };
  assert.ok(!overlaps(target, source) && !overlaps(source, target), `guest test root must be separate from ${source}`);
}

function workspaceRoot(workspace) {
  if (workspace === work) reserveRoot();
  const realWorkspace = fs.realpathSync(workspace);
  const target = path.join(realWorkspace, 'Root');
  for (const source of [liveRoot, p.root]) {
    assertSeparate(target, fs.existsSync(source) ? fs.realpathSync(source) : source);
  }
  return { target, stamp: path.join(realWorkspace, path.basename(marker)) };
}

export function assertIsolated(workspace = work) {
  const { target, stamp } = workspaceRoot(workspace);
  assert.ok(fs.existsSync(stamp) && fs.lstatSync(stamp).isFile() && fs.readFileSync(stamp, 'utf8') === target,
    'refusing to use an unmarked guest root');
  assert.ok(fs.lstatSync(target).isDirectory() && fs.realpathSync(target) === target, 'guest test root must not be a link');
  return target;
}

export function configureConsoles(login, workspace = work) {
  const target = path.join(assertIsolated(workspace), 'etc/init.conf');
  if (login) fs.copyFileSync(path.join(p.product,'Resource/Etc/init.conf'), target);
  else fs.writeFileSync(target, [1,3].map(n =>
    `[console-shell-${n}]\nexec=/bin/term\narg=/os/sh\nuser=0\ngroup=0\nconsole=${n}\nrestart=never\nenabled=yes\n`).join('\n'));
}

export function stage({ login = false, workspace = work, etc = null } = {}) {
  const { target, stamp } = workspaceRoot(workspace);
  if (fs.existsSync(target)) {
    assert.equal(workspace, work, 'custom guest workspace must be fresh');
    assertIsolated(workspace);
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 125 });
  }
  if (workspace !== work || !fs.existsSync(stamp)) fs.writeFileSync(stamp, target, { flag: 'wx' });
  else assert.ok(fs.lstatSync(stamp).isFile() && fs.readFileSync(stamp, 'utf8') === target, 'invalid guest root marker');
  fs.mkdirSync(target);
  const copy = (source, dest) => fs.cpSync(source, dest, {
    recursive: true,
    filter(file) {
      const entry = fs.lstatSync(file);
      assert.ok(entry.isDirectory() || entry.isFile(), `refusing to stage non-regular entry: ${file}`);
      return true;
    },
  });
  for (const name of ['app', 'bin', 'os', 'lib', 'kernel', 'drivers', 'font']) {
    const source = path.join(p.root, name);
    if (etc === null || fs.existsSync(source)) copy(source, path.join(target, name));
    else fs.mkdirSync(path.join(target, name));
  }
  const etcSource = path.join(p.product, 'Resource/Etc');
  if (etc === null) copy(etcSource, path.join(target, 'etc'));
  else {
    fs.mkdirSync(path.join(target, 'etc'));
    for (const name of etc) {
      assert.match(name, /^[a-zA-Z0-9][a-zA-Z0-9.-]*$/u);
      copy(path.join(etcSource, name), path.join(target, 'etc', name));
    }
  }
  const zones = 'usr/share/zoneinfo';
  if (etc === null && fs.existsSync(path.join(p.root, zones))) copy(path.join(p.root, zones), path.join(target, zones));
  for (const name of ['boot', 'temp/test', 'home/root', 'tmp', 'var/log']) fs.mkdirSync(path.join(target, name), { recursive: true });
  fs.writeFileSync(path.join(target, 'boot/display'), Buffer.from([0, 4, 0, 3, 1]));
  fs.writeFileSync(path.join(target, 'boot/debug'), Buffer.from([process.env.ZEROS_TERMINAL_TRACE ? 1 : 0]));
  if (etc === null) {
    configureConsoles(login, workspace);
    seedVolumeMeta(target);
  }
  return target;
}

export function compile(ids) {
  const destination = assertIsolated();
  assert.ok(Array.isArray(ids) && ids.length > 0 && ids.every(id => typeof id === 'string' && !id.startsWith('-')),
    'a nonempty list of product targets is required');
  // Use the product builder for all roles, aliases, metadata and dependency checks.
  execFileSync(process.execPath, [path.join(p.product, 'Hardware/Nas/Server/build-guest.mjs'),
    '--root', destination, '--incremental', '--cache-dir', path.join(work, 'build-cache'), ...ids],
  { cwd: repo, stdio: 'inherit', windowsHide: true });
  seedVolumeMeta(destination);
}

// Test-only programs share the guest entry and exit ABI. Keep them off the live NAS.
export function compileProbe(input, name) {
  assertIsolated();
  assert.match(name, /^[a-zA-Z0-9_-]+$/u);
  const output = path.join(root, 'bin', name);
  assert.ok(!fs.existsSync(output), `refusing to overwrite ${output}`);
  try {
    execFileSync(resolveObrc(repo), [
      input,
      '-I', p.lib, '-I', p.memory, '-I', p.board, '-o', output,
    ], { stdio: 'inherit', windowsHide: true });
    seedVolumeMeta(root);
    return output;
  } catch (error) {
    fs.rmSync(output, {force:true});
    throw error;
  }
}

// Vite development mode interprets port 0 as its default port (5173).
async function isolatedVitePort() {
  const listener = net.createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  assert.ok(port !== 5173 && port !== 8765, 'OS selected a live service port');
  return port;
}

export async function withBrowser(test, { boot, bundle = false, bundleDirectory = path.join(here, 'Dist'), software = false, isolatedPorts = true,
  nicPort = null, sensitive = false, workspace = work, validateFirmware, clipboard: exposeClipboard = false } = {}) {
  const guestRoot = assertIsolated(workspace);
  assert.ok(isolatedPorts, 'browser tests require isolated ports');
  assert.ok(!validateFirmware || (isolatedPorts && !bundle), 'ROM validation requires isolated Vite source boot');
  if (nicPort !== null) assert.ok(isolatedPorts && Number.isInteger(nicPort) && nicPort > 0 && nicPort <= 65535);
  const exe = browserExecutable();
  const profile = fs.mkdtempSync(path.join(workspace, 'browser-'));
  let nas, vite, browser, pipe, send, grid, shot, nicSink, nasBinding;
  try {
    nas = await startServer(guestRoot, 0);
    const options = { configFile: path.join(here, 'vite.config.ts'), logLevel: 'warn' };
    if (!bundle) {
      if (nicPort === null) {
        nicSink = new WebSocketServer({host:'127.0.0.1', port:0});
        await once(nicSink, 'listening');
        nicPort = nicSink.address().port;
      }
      options.cacheDir = path.join(profile, 'vite-cache');
      // Change only this test server's modules. A running desktop keeps its own NAS.
      options.plugins = [{
        name: 'isolated-guest', enforce: 'pre',
        transform(code, id) {
          if (id.endsWith('/Nic/Config/NicConfig.ts')) {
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
      assert.ok(path.isAbsolute(bundleDirectory) && fs.existsSync(path.join(bundleDirectory, 'index.html')), 'run npm run build first');
      const built = fs.realpathSync(bundleDirectory);
      assertSeparate(built, guestRoot);
      assertSeparate(built, fs.existsSync(liveRoot) ? fs.realpathSync(liveRoot) : liveRoot);
      // Exercise the shipped JavaScript unchanged. The launch channel supplies
      // the private NAS endpoint; block any ambient host bridge at the browser.
      assert.equal(nicPort, null, 'production terminal checks do not use a host NIC');
      vite = await preview({ ...options, build: { outDir: built }, preview: {port:await isolatedVitePort(), strictPort:true, host:'127.0.0.1',
        headers:{'Content-Security-Policy':`connect-src 'self' ws://127.0.0.1:${nas.port}`},
      } });
    } else {
      const firmwareDir = path.join(workspace, 'firmware');
      const previous = process.env.ZEROS_FIRMWARE_DIR;
      if (isolatedPorts) process.env.ZEROS_FIRMWARE_DIR = firmwareDir;
      try {
        vite = await createServer({ ...options, server: { hmr: false, watch: null,
          // The browser receives program assets, never a second file route to the mounted volume.
          fs: { deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/.zeros-private.json*',
            '**/Hardware/Nas/Root/**', `${guestRoot.replaceAll('\\', '/')}/**`] },
          ...(isolatedPorts ? { port: await isolatedVitePort(), strictPort: true, host:'127.0.0.1' } : {}) } });
        await vite.listen();
      } finally {
        if (previous === undefined) delete process.env.ZEROS_FIRMWARE_DIR;
        else process.env.ZEROS_FIRMWARE_DIR = previous;
      }
      await validateFirmware?.(firmwareDir);
    }
    // --user-data-dir always points at a fresh profile. Windows Chrome also
    // needs the real known-folder environment to initialise its subprocesses.
    const browserEnv = workspace === work || process.platform === 'win32' ? process.env : {
      ...process.env, HOME: profile,
      XDG_CONFIG_HOME: profile, XDG_CACHE_HOME: profile, XDG_DATA_HOME: profile, XDG_STATE_HOME: profile,
    };
    browser = spawn(exe, ['--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
      '--remote-debugging-pipe', `--user-data-dir=${profile}`, '--window-size=1024,768', 'about:blank'],
    { env: browserEnv, windowsHide: true, stdio: ['ignore','ignore','ignore','pipe','pipe'] });
    pipe = nasBrowserPipe(browser, () => nasBinding?.close());
    const channel = await pipe.attach();
    send = channel.send;
    const { onEvent } = channel;
    onEvent(m => {
      if (sensitive) return;
      if (m.method === 'Runtime.exceptionThrown') console.error(m.params.exceptionDetails.exception?.description);
      if (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(m.params.type)) console.warn(m.params.args.map(a => a.description ?? a.value).join(' ').slice(0, 600));
      if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') console.warn(m.params.entry.text.slice(0, 600));
    });
    const evaluate = async expression => {
      const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? 'evaluation failed');
      return result.result.value;
    };
    const rawKey = async (key, code = key, modifiers = 0) => {
      for (const type of ['rawKeyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key, code, modifiers, isKeypad:code.startsWith('Numpad') });
    };
    const key = async (value, code = value, modifiers = 0) => {
      // CDP modifiers: Alt=1, Ctrl=2, Meta=4, Shift=8. Only printable keys
      // request a normal browser text edit in addition to physical events.
      if ((modifiers & 7) !== 0 || Array.from(value).length !== 1 || /[\p{Cc}]/u.test(value)) {
        return rawKey(value, code, modifiers);
      }
      const physical = { key:value, code, modifiers, isKeypad:code.startsWith('Numpad') };
      await send('Input.dispatchKeyEvent', { type:'keyDown', ...physical, text:value });
      await send('Input.dispatchKeyEvent', { type:'keyUp', ...physical });
    };
    const text = async value => {
      // Text edits and control keys take separate paths in the browser. Send
      // controls as the corresponding physical chords, including real Enter.
      for (const [chunk] of value.matchAll(/[^\x00-\x1f\x7f]+|[\x00-\x1f\x7f]/gu)) {
        const n = chunk.charCodeAt(0);
        if (n === 10 || n === 13) await rawKey('Enter');
        else if (n === 9) await rawKey('Tab');
        else if (n === 27) await rawKey('Escape');
        else if (n === 8 || n === 127) await rawKey('Backspace');
        else if (n > 0 && n <= 26) await rawKey(String.fromCharCode(96 + n), `Key${String.fromCharCode(64 + n)}`, 2);
        else if (n < 32) throw new Error(`Use an explicit physical chord for control ${n}`);
        else await send('Input.insertText', { text:chunk });
      }
      return Array.from(value).length;
    };
    grid = (slot = 0) => bundle ? Promise.resolve(null) : evaluate(`(${inspectVisibleGrid})(${slot})`);
    const cell = (row, col, slot = 0) => evaluate(`(${inspectVisibleGrid})(${slot},${JSON.stringify([row,col])})`);
    const keyboardStats = () => evaluate(`(${inspectKeyboard})()`);
    const { frame, waitFrameChange } = browserFrames(send, evaluate);
    shot = async name => fs.writeFileSync(path.join(workspace, `${name}.png`), Buffer.from(await frame(), 'base64'));
    let starting = true;
    const bootLog = path.join(guestRoot, 'tmp', 'boot.log');
    const bundleSnapshot = () => ({ serviceStarted: fs.existsSync(bootLog)
      && /^service pid [1-9]\d*\r?$/mu.test(fs.readFileSync(bootLog, 'utf8')) });
    const wait = async (test, ms = 20000, slot = 0) => {
      const until = Date.now() + ms;
      do {
        if (starting && fs.existsSync(bootLog)) {
          const log = fs.readFileSync(bootLog, 'utf8');
          const failure = /^service pid (-\d+|0)\r?$/mu.exec(log);
          if (failure) {
            const stages = log.match(/^s\d+\w* -\d+/gmu) ?? [];
            throw new Error(`Guest startup failed: ${failure[0]} ${stages.join(', ')}; see ${bootLog}`);
          }
        }
        const value = bundle ? bundleSnapshot() : await grid(slot).catch(err => {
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
    // Keep the actual Vite module URLs available to the read-only observers
    // even on a cold boot which loads more than Chromium's default 250 entries.
    if (!bundle) await send('Page.addScriptToEvaluateOnNewDocument', { source:'performance.setResourceTimingBufferSize(4096)' });
    const clipboard = await prepareClipboard(send, evaluate);
    nasBinding = await bindNasPage({ nas, httpServer: vite.httpServer, send, onEvent,
      query: '?g3r=1' + (software ? '&gpu=software' : ''), onFailure: () => { void pipe.shutdown(); } });
    const initial = await wait(boot ?? (bundle ? state => state.serviceStarted : /[#$]$/u), 120000);
    starting = false;
    assert.ok(await clipboard.ready(), 'isolated Clipboard API could not be installed');
    if (bundle) console.log('Dist started the console service');
    else console.log('Boot', initial.cols, initial.rows, sensitive ? '' : initial.text.slice(-200));
    await test({ key, rawKey, text, wait, grid, cell, keyboardStats, shot, frame, waitFrameChange, evaluate, send, initial,
      clipboard: exposeClipboard ? clipboard : undefined });
    assert.equal(await evaluate('globalThis.__zerosG3R.faultCount()'), 0, 'guest fault');
  } catch (error) {
    // Live-provider tests type secrets. Never persist a grid, screenshot or
    // execution trace on their failure path, even if input echo regresses.
    if (sensitive) throw error;
    if (send) {
      const detail = (await send('Runtime.evaluate',{expression:`JSON.stringify({boot:globalThis.__zerosBoot?.slice(-5), faults:globalThis.ZerOSDebug?.faults(), trace:globalThis.ZerOSDebug?.trace.dump().slice(-100)},(_,v)=>typeof v==='bigint'?String(v):v)`}).catch(()=>null))?.result?.value;
      if (detail) { fs.writeFileSync(path.join(workspace, 'failure.json'), detail); console.error(detail.slice(0, 850)); }
    }
    if (shot) await shot('failure').catch(() => {});
    if (grid) {
      const g = await grid().catch(() => null);
      if (g) console.error(g.text);
    }
    throw error;
  } finally {
    nasBinding?.close();
    if (browser?.pid && browser.exitCode === null && browser.signalCode === null) {
      const timeout = setTimeout(() => browser.kill(), 3000);
      void pipe?.shutdown();
      await once(browser, 'exit');
      clearTimeout(timeout);
    }
    await vite?.close();
    await nas?.close();
    if (nicSink) {
      for (const client of nicSink.clients) client.terminate();
      await new Promise(resolve => nicSink.close(resolve));
    }
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
