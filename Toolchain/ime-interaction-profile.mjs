// Real Chrome, real guest images, disposable account. Only numeric measurements
// and fixed labels survive. Never print an exception carrying a grid or CDP data.
import { spawn } from 'node:child_process';
import { pbkdf2Sync, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { isolatedGuestRoot, requireBuiltGuest } from './i1-guest-root.mjs';
import { displayedDifference } from './terminal-browser-observe.mjs';
import { statistics } from './terminal-input-profile.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
const contains = (parent, child) => {
  const relative = path.relative(parent, child);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

export function profilePaths(configured, temp = os.tmpdir()) {
  if (!configured) throw new Error('Specify an absolute --source or set ZEROS_GUEST_ROOT.');
  const source = isolatedGuestRoot(repo, configured);
  const realSource = fs.realpathSync.native(source);
  const defaultRoot = path.join(repo, 'ZerOS-PRO/Hardware/Nas/Root');
  let realDefault = defaultRoot;
  try { realDefault = fs.realpathSync.native(defaultRoot); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (contains(realDefault, realSource) || contains(realSource, realDefault)) {
    throw new Error('Source must be isolated from the default NAS root.');
  }
  if (path.relative(source, realSource) || !fs.lstatSync(source).isDirectory()) {
    throw new Error('Source must be a directory without symbolic links or junctions in its path.');
  }

  // A new temp child cannot contain an existing source. Reject any temp base
  // inside the source or default volume before creating that child.
  const realTemp = fs.realpathSync.native(temp);
  if (contains(realSource, realTemp) || contains(defaultRoot, realTemp) || contains(realDefault, realTemp)) {
    throw new Error('Temporary staging must be separate from the source and default NAS root.');
  }
  return { source:realSource, temp:realTemp };
}

async function validateSource(source) {
  // Match the product trees copied by stage({ etc: [...] }). Do not list the
  // volume root or inspect its account, home or runtime data.
  function checkEntry(entry, optional = false) {
    const stat = fs.lstatSync(entry, { throwIfNoEntry:!optional });
    if (!stat) return;
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(entry)) checkEntry(path.join(entry, name));
    } else if (!stat.isFile() || stat.nlink > 1 || optional) {
      throw new Error('Source product trees must contain only directories and unlinked regular files.');
    }
  }
  for (const name of ['app', 'bin', 'os', 'lib', 'kernel', 'drivers', 'font']) {
    checkEntry(path.join(source, name), true);
  }
  await requireBuiltGuest(repo, source, ['/kernel/start', '/os/sh', '/bin/term', '/bin/ime']);
}

export async function collectConcurrent(samples, progress, observe, measure, records) {
  for (let i = 0; i < samples; i++) {
    observe();
    const before = progress.at(-1);
    if (before?.phase !== 'build' || before.final) break;
    const timing = await measure();
    observe();
    records.push({ ...timing, unitsBefore:before.done, unitsAfter:progress.at(-1).done,
      progressRecordsAfterInput:progress.length });
  }
}

export function summarizeSamples(metrics) {
  for (const record of metrics.concurrent) {
    record.overlapConfirmed = metrics.progress.slice(record.progressRecordsAfterInput)
      .some(p => p.phase === 'build' && p.done > record.unitsAfter);
  }
  const concurrent = metrics.concurrent.filter(record => record.overlapConfirmed);
  const summarize = (records, fields) => Object.fromEntries(fields.map(field => [field,
    statistics(records.map(record => record[field]))]));
  return {
    candidates:summarize(metrics.candidates, ['prefixGridMs', 'triggerGridMs', 'compositorUpperMs']),
    concurrent:summarize(concurrent, ['keyMs', 'backspaceMs']),
  };
}

const now = () => performance.now();
const ms = start => Math.round((now() - start) * 100) / 100;
function requireOk(ok) { if (!ok) throw new Error('profile validation'); }
function startMonitor(state, counters) {
  if (process.platform !== 'win32') return;
  const monitor = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-File',
    path.join(here, 'fixtures/ime-profile-process.ps1'), String(process.pid)], { windowsHide: true, stdio: ['ignore','pipe','ignore'] });
  monitor.on('error', () => { state.monitorFailed = true; });
  createInterface({ input: monitor.stdout }).on('line', line => {
    if (!/^\d+ \d+ \d+ \d+$/u.test(line)) return;
    const [t, cpu, rss, processes] = line.split(' ').map(Number);
    counters.push({ t, cpu, rss, processes, phase:state.phase });
  });
  return monitor;
}
function resources(metrics, counters, monitorFailed) {
  const idle = counters.filter(c => c.phase === 'idle');
  if (counters.length) metrics.chrome = { samples: counters.length,
    peakWorkingSetBytes: Math.max(...counters.map(c => c.rss)), peakProcesses: Math.max(...counters.map(c => c.processes)) };
  if (idle.length >= 2) {
    const duration = idle.at(-1).t - idle[0].t;
    metrics.chrome.idle = { samples: idle.length, durationMs: duration,
      cpuPercentOneCore: idle.slice(1).reduce((sum, c) => sum + c.cpu, 0) / 100 / duration,
      peakWorkingSetBytes: Math.max(...idle.map(c => c.rss)) };
  }
  metrics.chromeProcessCountersAvailable = !monitorFailed && idle.length >= 2;
}

async function run(dir, metrics, state, counters) {
  const { rows, samples, idleMs, pasteBytes } = metrics;
  const { stage, root, assertIsolated, withBrowser } = await import('./terminal-browser.mjs');
  const { verifyTerminalImages } = await import('./terminal-verify.mjs');
  const { seedVolumeMeta } = await import('../ZerOS-PRO/Hardware/Nas/Server/provision.mjs');
  stage({ login:true, etc:['init.conf','passwd','group','environment','profile','shrc','terminal.conf'] });
  assertIsolated();
  const stagedRoot = fs.realpathSync.native(root);
  requireOk(path.relative(dir, stagedRoot) && contains(dir, stagedRoot));
  const images = verifyTerminalImages(root);
  metrics.images = Object.fromEntries(['kernel/start','bin/term','os/sh','bin/ime'].map(name => [name, images[name]]));
  const home = path.join(root, 'home/guest');
  fs.mkdirSync(home);
  const secret = randomBytes(12).toString('hex'), salt = randomBytes(16);
  const hash = pbkdf2Sync(secret, salt, 256, 32, 'sha256');
  fs.writeFileSync(path.join(root, 'etc/passwd'), 'root:0:0:/home/root:/os/sh\nguest:1000:1000:/home/guest:/os/sh\n');
  fs.writeFileSync(path.join(root, 'etc/group'), 'root:x:0:root\nguest:x:1000:guest\n');
  fs.writeFileSync(path.join(root, 'etc/shadow'), `guest:$pbkdf2-sha256$v=1$i=256$s=${salt.toString('base64')}$h=${hash.toString('base64')}\n`, {flag:'wx'});
  const table = '---\nname: p\n...\n你\tni\t100\n' + Array.from({length:rows - 1}, (_, i) =>
    `合成${i}\tni hao${String.fromCharCode(97 + i % 26)}\t${i % 97}\n`).join('');
  metrics.tableBytes = Buffer.byteLength(table);
  fs.writeFileSync(path.join(home, 'p.dict.yaml'), table, {flag:'wx'});
  seedVolumeMeta(root);
  state.monitor = startMonitor(state, counters);
  state.phase = 'boot';
  const boot = now();
  await withBrowser(async ({ text, key, rawKey, wait, grid, clipboard, send, evaluate, initial }) => {
    metrics.bootToLoginGridMs = ms(boot);
    metrics.navigationToLoginObservationMs = await evaluate('performance.now()');
    metrics.browser = (await send('Browser.getVersion')).product;
    state.phase = 'login';
    const prompt = 'guest@zeros:~$';
    const login = now();
    await text('guest\n'); await wait(/Password:$/u, 30000); await text(secret + '\n');
    const shell = await wait(g => g.text.endsWith(prompt), 90000);
    requireOk(!shell.text.includes(secret));
    metrics.loginToShellMs = ms(login); metrics.bootToShellMs = ms(boot);
    const command = async (cmd, match) => {
      const start = now();
      await text(cmd);
      await wait(g => g.text.endsWith(`${prompt} ${cmd}`));
      const editMs = ms(start), submit = now();
      await key('Enter');
      const line = `${prompt} ${cmd}\n`;
      const output = await wait(g => g.text.includes(line) && match.test(g.text.slice(g.text.lastIndexOf(line) + line.length)), 30000);
      const firstOutputMs = ms(submit);
      if (!output.text.endsWith(prompt)) await wait(g => g.text.endsWith(prompt), 30000);
      return { editMs, firstOutputMs, promptMs:ms(submit) };
    };
    state.phase = 'firstCommand';
    metrics.firstCommand = await command('id -u', /^1000$/mu);
    state.phase = 'emptyService';
    metrics.emptyStatus = await command('ime status', /service=running[\s\S]*index=unavailable/u);
    await send('Performance.enable');
    const perf = async () => Object.fromEntries((await send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
    state.phase = 'idle';
    const baseline = await perf(), idle = now(); let last = baseline, peak = baseline.JSHeapUsedSize;
    while (now() - idle < idleMs) {
      await delay(250); last = await perf(); peak = Math.max(peak, last.JSHeapUsedSize);
    }
    metrics.rendererIdle = { durationMs:ms(idle), peakJsHeapUsedBytes:peak,
      taskBusyPercent:100 * (last.TaskDuration - baseline.TaskDuration) / (last.Timestamp - baseline.Timestamp) };
    state.phase = 'backgroundBuild';
    const progressFile = path.join(home, 'progress');
    const started = now();
    let processed = 0;
    const observe = () => {
      if (!fs.existsSync(progressFile)) return;
      const contents = fs.readFileSync(progressFile, 'utf8');
      const lines = contents.split('\n');
      lines.pop();
      metrics.progressState = { bytes:Buffer.byteLength(contents), lines:lines.length, build:contents.includes('build ['),
        error:/failed|error|cannot|invalid|denied|unsupported|missing|too large|budget|unexpected|unavailable/iu.test(contents),
        status:Number(/\((-\d+)\)/u.exec(contents)?.[1] ?? 0), catalog:fs.existsSync(path.join(home,'.ime/catalog')) };
      for (const line of lines.slice(processed)) {
        const parse = /parse\/validate .*checked=(\d+) accepted=(\d+)/u.exec(line);
        const build = /build \[([^\]]+)\] +(\d+)(?:\/(\d+))? units/u.exec(line);
        if (parse) metrics.progress.push({ atMs:ms(started), phase:'parse', checked:+parse[1], accepted:+parse[2] });
        else if (build) metrics.progress.push({atMs:ms(started), phase:'build', done:+build[2], total:build[3] ? +build[3] : null,
          final:build[1] === '='.repeat(20) });
      }
      processed = lines.length;
    };
    const until = async predicate => {
      while (now() - started < 60000) {
        observe(); if (predicate()) return;
        if (metrics.progressState?.error || metrics.progressState?.catalog) break;
        await delay(35);
      }
      throw new Error('build observation');
    };
    const init = `ime init p.dict.yaml --name bench --rows ${rows} --payload-mib 8 </dev/null >/dev/null 2>progress &`;
    await text(init + '\n');
    await until(() => metrics.progress.some(p => p.phase === 'build'));
    await wait(g => g.text.endsWith(prompt));
    state.phase = 'concurrentInput';
    await collectConcurrent(samples, metrics.progress, observe, async () => {
      const start = now(); await key('a', 'KeyA'); await wait(g => g.text.endsWith(`${prompt} a`));
      const keyMs = ms(start), erase = now(); await key('Backspace'); await wait(g => g.text.endsWith(prompt));
      return { keyMs, backspaceMs:ms(erase), startMs:Math.round(start-started), endMs:ms(started) };
    }, metrics.concurrent);
    state.phase = 'buildComplete';
    await until(() => metrics.progress.some(p => p.final));
    metrics.buildObservedMs = ms(started);
    requireOk(metrics.progress.some(p => p.accepted === rows));
    await text('wait\n'); await wait(g => g.text.includes(`${prompt} wait\n`) && g.text.endsWith(prompt), 90000);
    observe();
    requireOk(metrics.progressState.catalog && !metrics.progressState.error);
    metrics.publishAndWaitMs = ms(started);
    state.phase = 'reload';
    metrics.reload = await command('ime reload', /dictionary=bench[\s\S]*index=ready/u);
    state.phase = 'candidate';
    await rawKey('l','KeyL',2); await wait(g => g.text === prompt);
    await text('echo '); await wait(g => g.text.endsWith(`${prompt} echo`));
    // Only the preedit suffix and first candidate cells are compared, in memory.
    const canvas = await evaluate(`(() => { const c=document.querySelector('canvas'), r=c.getBoundingClientRect();
      return [r.x,r.y,r.width,r.height,c.width,c.height,devicePixelRatio,innerHeight]; })()`);
    const [x,y,w,h,cw,ch,dpr,vh] = canvas;
    const font = cw < 800 ? 16 : cw < 1024 ? 18 : cw < 1600 ? 20 : 24, width = font/2, height = font+6;
    requireOk(w === cw && h === ch && dpr === 1 && Math.floor((cw-12)/width) === initial.cols && Math.floor((ch-8)/height) === initial.rows);
    const clip = {x:x+6+5*width, y:y+4+(initial.rows-1)*height, width:8*width, height, scale:1};
    requireOk(clip.y + height <= vh);
    const crop = async () => (await send('Page.captureScreenshot', { format:'png', fromSurface:true, captureBeyondViewport:false, clip })).data;
    const diff = (a,b) => evaluate(`(${displayedDifference})(${JSON.stringify(a)},${JSON.stringify(b)})`);
    let reference;
    for (let i = 0; i <= samples; i++) {
      const start = now(); await key('n','KeyN'); await wait(g => g.lines.at(-1).startsWith('[1] n '));
      const prefixMs = ms(start);
      let before = await crop();
      if (reference) {
        // Do not let a stale frame from the previous cycle satisfy this trigger.
        const deadline = now() + 5000;
        while (await diff(before, reference) === 0) {
          requireOk(now() < deadline);
          before = await crop();
        }
      }
      const trigger = now(); await key('i','KeyI');
      await wait(g => g.lines.at(-1).startsWith('[1] ni 1:你'));
      const gridMs = ms(trigger);
      let match = false, observed;
      do {
        const current = await crop(); observed = ms(trigger);
        if (!reference) {
          if (await diff(before,current) > 0 && await diff(current,await crop()) === 0) { reference = current; match = true; }
        } else match = await diff(reference,current) === 0;
      } while (!match && ms(trigger) < 5000);
      requireOk(match && await diff(before,reference) > 0);
      if (i) metrics.candidates.push({ prefixGridMs:prefixMs, triggerGridMs:gridMs, compositorUpperMs:observed });
      await key('Escape'); await wait(g => g.lines.at(-1) === '' && g.text.endsWith(`${prompt} echo`));
    }
    state.phase = 'switch';
    const toggle = now(); await rawKey(' ', 'Space', 2); await key('a','KeyA');
    await wait(g => g.text.endsWith(`${prompt} echo a`)); metrics.switchToAsciiAndKeyMs = ms(toggle);
    await key('Backspace'); await wait(g => g.text.endsWith(`${prompt} echo`));
    state.phase = 'paste';
    await clipboard.guardNative();
    const payload = 'p'.repeat(pasteBytes - 8) + 'ENDPASTE';
    await clipboard.set(payload);
    const paste = now(); await rawKey('V','KeyV',10);
    await wait(g => g.text.endsWith('ENDPASTE'));
    metrics.paste = { requestToSuffixGridMs:ms(paste) };
    requireOk(await clipboard.canvasOnly());
    requireOk(await clipboard.unexpectedNative() === 0);
    await text(' > verified\n');
    const target = path.join(home, 'verified');
    await wait(g => g.text.endsWith(prompt) && fs.existsSync(target), 30000);
    requireOk(fs.readFileSync(target, 'utf8') === payload + '\n');
    metrics.paste.verified = true;
    state.phase = 'logout'; await text('exit\n'); await wait(/zeros login:$/u, 30000);
  }, { boot:/zeros login:$/u, sensitive:true, isolatedPorts:true, clipboard:true });
}

async function main() {
  const { values } = parseArgs({ options: {
    source: { type:'string' },
    rows: { type:'string', default:'8192' }, samples: { type:'string', default:'1' },
    'idle-ms': { type:'string', default:'2500' }, 'paste-bytes': { type:'string', default:'2048' },
    'preflight-only': { type:'boolean' }, help: { type:'boolean' },
  } });
  if (values.help) {
    console.log('node Toolchain/ime-interaction-profile.mjs [--source ABSOLUTE_PATH (or ZEROS_GUEST_ROOT)] [--preflight-only] [--rows 8192] [--samples 1] [--idle-ms 2500] [--paste-bytes 2048]');
    return;
  }
  const integer = (key, min, max) => {
    const n = Number(values[key]);
    if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`Invalid ${key}`);
    return n;
  };
  const rows = integer('rows', 1024, 105004), samples = integer('samples', 1, 20);
  const idleMs = integer('idle-ms', 2000, 30000), pasteBytes = integer('paste-bytes', 1024, 16384);
  const { source, temp } = profilePaths(values.source ?? process.env.ZEROS_GUEST_ROOT);
  try { await validateSource(source); }
  catch (error) {
    const detail = error.message.startsWith('Source product trees') ? ` ${error.message}` : '';
    throw new Error(`Source preflight failed: supply an isolated guest with complete built images.${detail}`);
  }
  if (values['preflight-only']) {
    console.log('PASS source preflight');
    return;
  }

  const dir = fs.mkdtempSync(path.join(temp, 'zeros-ime-profile-'));
  const scratch = path.join(dir, 'session');
  process.env.ZEROS_GUEST_ROOT = source;
  process.env.ZEROS_DEV_ROOT = scratch;
  process.env.ZEROS_FIRMWARE_DIR = path.join(scratch, 'firmware');
  delete process.env.ZEROS_TERMINAL_TRACE;
  const metrics = { schema:1, rows, samples, idleMs, pasteBytes,
    clock:'host monotonic ms', progress:[], concurrent:[], candidates:[], completed:false };
  const state = { phase:'stage', monitorFailed:false }, counters = [];
  try { await run(dir, metrics, state, counters); }
  catch { metrics.failedPhase = state.phase; }
  finally {
    state.monitor?.kill(); resources(metrics, counters, state.monitorFailed);
    metrics.summary = summarizeSamples(metrics);
    metrics.confirmedConcurrentSamples = metrics.concurrent.filter(record => record.overlapConfirmed).length;
    if (!metrics.failedPhase && (metrics.confirmedConcurrentSamples !== samples || metrics.candidates.length !== samples)) {
      metrics.failedPhase = 'coverage';
    }
    if (!metrics.failedPhase && !metrics.chromeProcessCountersAvailable) {
      metrics.failedPhase = 'chrome-process-sampling';
    }
    metrics.completed = !metrics.failedPhase;
    if (!metrics.completed) process.exitCode = 1;
    fs.rmSync(scratch, { recursive:true, force:true, maxRetries:5 });
    const file = path.join(dir, 'metrics.json');
    fs.writeFileSync(file, JSON.stringify(metrics, null, 2) + '\n');
    console.log(metrics.completed ? 'PASS' : `FAIL ${metrics.failedPhase}`, file);
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try { await main(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
