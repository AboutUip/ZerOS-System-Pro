// Real Chromium and guest terminal; only the host Clipboard API is synthetic.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { firmwareTargets, guestTargets } from './Build/Plan.mjs';
import { isolatedGuestRoot } from './i1-guest-root.mjs';
import { validateProvisionedImages, validateBootRomImages } from '../ZerOS-PRO/Hardware/Nas/Server/provision-images.mjs';

const flags = process.argv.slice(2);
const usage = 'usage: terminal-clipboard.test.mjs --installed [--vim] [--case=name]\nSet absolute ZEROS_GUEST_ROOT, ZEROS_DEV_ROOT and ZEROS_FIRMWARE_DIR. The run prints its clipboard-results.json path.';
if (flags.length === 1 && ['--help', '--dry-run'].includes(flags[0])) {
  console.log(usage);
  process.exit(0);
}
assert.ok(flags.includes('--installed') && flags.every(flag => ['--installed', '--vim'].includes(flag) || /^--case=[a-z-]+$/u.test(flag)),
  usage);
const selected = new Set(flags.filter(flag => flag.startsWith('--case=')).map(flag => flag.slice('--case='.length)));
const repo = fileURLToPath(new URL('../', import.meta.url));
function directory(name, create = false) {
  const requested = process.env[name];
  assert.ok(requested && path.isAbsolute(requested), `${name} must be an absolute directory`);
  const resolved = isolatedGuestRoot(repo, requested);
  if (create) fs.mkdirSync(resolved, { recursive:true });
  assert.ok(fs.lstatSync(resolved).isDirectory(), `${name} must be a regular directory`);
  return fs.realpathSync(resolved);
}
function contains(base, candidate) {
  const relative = path.relative(base, candidate);
  return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}
const source = directory('ZEROS_GUEST_ROOT');
const firmware = directory('ZEROS_FIRMWARE_DIR');
const requestedOutput = process.env.ZEROS_DEV_ROOT;
assert.ok(requestedOutput && path.isAbsolute(requestedOutput), 'ZEROS_DEV_ROOT must be an absolute directory');
const outputPath = isolatedGuestRoot(repo, requestedOutput);
let ancestor = outputPath;
while (!fs.existsSync(ancestor)) ancestor = path.dirname(ancestor);
const outputReal = path.resolve(fs.realpathSync(ancestor), path.relative(ancestor, outputPath));
for (const input of [source, firmware]) {
  assert.ok(!contains(input, outputReal), 'test output must not be inside either read-only installation directory');
}
isolatedGuestRoot(repo, outputReal);
const romNames = firmwareTargets(repo).map(({name}) => name);
function installedFile(base, relative, required = true) {
  let file = base;
  const entries = relative.split(path.sep);
  for (const [index, entry] of entries.entries()) {
    file = path.join(file, entry);
    const stat = fs.lstatSync(file, {throwIfNoEntry:false});
    if (!stat && !required) return null;
    assert.ok(index === entries.length - 1 ? stat?.isFile() : stat?.isDirectory(), `missing or linked installed input: ${file}`);
    assert.equal(fs.realpathSync(file), file, 'installed input resolved outside its regular path');
  }
  return file;
}
for (const name of romNames) installedFile(firmware, name);
validateBootRomImages(firmware);
const output = fs.mkdtempSync(path.join(directory('ZEROS_DEV_ROOT', true), 'terminal-clipboard-'));
const evidenceFile = path.join(output, 'clipboard-results.json');
console.log(`Clipboard evidence: ${evidenceFile}`);
// Stage only synthetic system configuration first. Never walk the source
// installation's home, accounts, mutable files, or arbitrary executables.
const empty = path.join(output, 'empty-installation');
fs.mkdirSync(empty);
process.env.ZEROS_GUEST_ROOT = empty;
const { stage, configureConsoles, withBrowser } = await import('./terminal-browser.mjs');
const { seedVolumeMeta } = await import('../ZerOS-PRO/Hardware/Nas/Server/provision.mjs');
const binaries = new Set([path.join('drivers','drivers.index')]);
for (const target of guestTargets(repo, {root:source})) {
  if (!target.output) continue;
  for (const file of [target.output, ...(target.aliases ?? [])]) {
    assert.ok(contains(source, file));
    const relative = path.relative(source, file);
    binaries.add(relative);
    if (relative.startsWith(`drivers${path.sep}`)) binaries.add(`${relative}.drvmeta`);
  }
}
for (const name of fs.readdirSync(path.join(repo,'ZerOS-PRO','Resource','Font')).filter(name => /\.(?:ttf|otf)$/iu.test(name))) {
  binaries.add(path.join('font', name));
}
function copyInput(from, to, relative, required = true) {
  const file = installedFile(from, relative, required);
  if (file === null) return;
  const target = path.join(to, relative);
  fs.mkdirSync(path.dirname(target), {recursive:true});
  fs.copyFileSync(file, target, fs.constants.COPYFILE_EXCL);
}

const clipboardNotice = /Paste ready: confirm or cancel|Authorize clipboard (?:copy|paste)/u;
const deniedNotice = /Clipboard denied or unavailable/u;
const timeLimit = 10000;
const results = [];

async function until(read, predicate, label) {
  const end = performance.now() + timeLimit;
  let value;
  do {
    value = await read();
    if (predicate(value)) return value;
    await delay(25);
  } while (performance.now() < end);
  assert.ok(false, `${label}: ${JSON.stringify(value)}`);
}

async function scenario(name, test, bindings = null) {
  if (selected.size && !selected.has(name)) return;
  const workspace = fs.mkdtempSync(path.join(output, `${name}-`));
  const result = { name, ok:false, steps:[] };
  results.push(result);
  try {
    const root = stage({workspace, etc:['os-release', 'terminal.conf', 'rc', 'environment', 'profile', 'shrc']});
    for (const file of binaries) copyInput(source, root, file, false);
    configureConsoles(false, workspace);
    fs.writeFileSync(path.join(root, 'etc/passwd'), 'root:0:0:/home/root:/os/sh\n');
    fs.writeFileSync(path.join(root, 'etc/group'), 'root:x:0:root\n');
    fs.writeFileSync(path.join(root, 'etc/shadow'), 'root:!\n');
    if (bindings !== null) fs.writeFileSync(path.join(root, 'etc/term.bindings'), bindings);
    seedVolumeMeta(root);
    validateProvisionedImages(root);
    // Reuse only the three verified boot images and optional debug sidecars.
    const rom = path.join(workspace, 'firmware');
    fs.mkdirSync(rom);
    for (const name of romNames) copyInput(firmware, rom, name);
    validateBootRomImages(rom);
    process.env.ZEROS_FIRMWARE_PREBUILT = '1';
    await withBrowser(async session => {
      const { clipboard, key, text, wait, grid, initial, rawKey, send } = session;
      assert.ok(await clipboard.ready());
      assert.ok(await clipboard.canvasOnly(), 'the display must have one canvas and no host controls');
      await clipboard.guardNative();
      const prompt = initial.text.split('\n').at(-1);
      const run = command => text(`${command}\n`);
      const promptAt = (slot = 0) => wait(g => g.text.endsWith(prompt), timeLimit, slot);
      const line = (wanted, slot = 0) => wait(g => g.lines.includes(wanted), timeLimit, slot);
      const bind = {
        copy: () => rawKey('C','KeyC',10), paste: () => rawKey('V','KeyV',10),
        interrupt: () => rawKey('c','KeyC',2),
        switch: () => rawKey('PageDown','PageDown',3),
      };
      const note = (step, details = {}) => { result.steps.push({step, ...details}); console.log('PASS', `${name}: ${step}`, details); };
      const counts = expected => until(clipboard.stats, value => value.reads === expected.reads && value.writes === expected.writes, 'Clipboard API call counts');
      const startRead = async (value, {hold = false, chord = bind.paste} = {}) => {
        const before = await clipboard.stats();
        await clipboard.set(value);
        if (hold) await clipboard.hold('read');
        await chord();
        await counts({reads:before.reads + 1, writes:before.writes});
        assert.ok(await clipboard.canvasOnly());
        if (hold) await until(clipboard.pending, op => op === 'read', 'synthetic API must be in flight');
      };
      try {
        await test({ ...session, root, prompt, run, promptAt, line, bind, note, counts, startRead });
      } finally {
        result.syntheticCalls = await clipboard.stats();
        assert.ok(await clipboard.canvasOnly());
        assert.equal(await clipboard.unexpectedNative(), 0, 'a native Chrome clipboard path escaped product cancellation');
      }
      assert.equal(await session.evaluate('globalThis.__zerosG3R.faultCount()'), 0);
    }, {workspace, clipboard:true, isolatedPorts:true});
    result.ok = true;
  } catch (error) {
    result.error = error.stack ?? String(error);
    console.error(`FAIL ${name}: ${result.error}`);
  } finally {
    // Preserve failure screenshots and traces, not duplicate copies of the
    // complete installation for every successful clipboard scenario.
    if (result.ok) fs.rmSync(workspace, {recursive:true, force:true, maxRetries:5});
  }
}

async function selectLine({evaluate, send, frame, waitFrameChange}, row, length) {
  const bounds = await evaluate(`(() => { const c = document.querySelector('canvas'); const r = c.getBoundingClientRect();
    return { x:r.x,y:r.y,sx:r.width/c.width,sy:r.height/c.height,width:c.width }; })()`);
  const font = bounds.width < 800 ? 16 : bounds.width < 1024 ? 18 : bounds.width < 1600 ? 20 : 24;
  const step = font / 2, y = bounds.y + (row + .5) * (font + 6) * bounds.sy;
  const x = col => bounds.x + (col * step + step * .75) * bounds.sx;
  const before = await frame();
  await send('Input.dispatchMouseEvent', {type:'mousePressed', x:x(0), y, button:'left', buttons:1, clickCount:1});
  await delay(80);
  await send('Input.dispatchMouseEvent', {type:'mouseMoved', x:x(length - 1), y, button:'none', buttons:1});
  await delay(80);
  await send('Input.dispatchMouseEvent', {type:'mouseReleased', x:x(length - 1), y, button:'left', buttons:0, clickCount:1});
  await waitFrameChange(before).catch(async error => {
    const pointer = await evaluate(`(async () => {
      const url = performance.getEntriesByType('resource').find(entry => new URL(entry.name).pathname.endsWith('/Host/PublishPointer.ts'))?.name;
      return url ? (await import(url)).ZerOS.Hardware.Display.pointerProtocolStats() : null;
    })()`);
    throw new Error(`drag did not produce a visible selection: ${error.message}; pointer=${JSON.stringify(pointer)}`);
  });
}

await scenario('copy', async s => {
  const { clipboard, run, line, bind, note, promptAt, counts, wait } = s;
  const marker = 'CLIP-COPY-FIXTURE';
  // Copy leaves the selection highlighted. Drag a different row for the
  // denial check so that each drag must produce a real pixel transition.
  const deniedMarker = 'CLIP-COPY-REFUSED';
  await run(`echo ${marker}; echo ${deniedMarker}; cat -n`);
  await line(deniedMarker);
  await delay(200); // let the external job take the terminal after the preceding echo
  const proveAlive = async wanted => {
    await run(wanted);
    await wait(g => g.lines.some(value => new RegExp(`^\\s*\\d+\\s+${wanted}$`, 'u').test(value)), timeLimit);
  };
  // A numbered response proves the foreground job is running before the
  // first chord. Plain terminal echo cannot satisfy this assertion.
  await proveAlive('copy-job-active');
  await bind.copy();
  await proveAlive('no-selection-alive');
  assert.ok(await clipboard.canvasOnly());
  assert.deepEqual(await clipboard.stats(), {reads:0,writes:0});
  note('Ctrl+Shift+C without selection did not interrupt foreground cat');
  for (const refuse of [false,true]) {
    await clipboard.set('synthetic-sentinel');
    await clipboard.denyWrite(refuse);
    const selectedLine = refuse ? deniedMarker : marker;
    const screen = await line(selectedLine);
    await selectLine(s, screen.lines.indexOf(selectedLine), selectedLine.length);
    await bind.copy();
    await counts({reads:0,writes:refuse ? 2 : 1});
    if (refuse) await s.wait(g => deniedNotice.test(g.text));
    assert.equal(await clipboard.value(), refuse ? 'synthetic-sentinel' : marker);
    await proveAlive(refuse ? 'denied-alive' : 'copied-alive');
    note(refuse ? 'denied write left selection operation and foreground cat isolated' : 'selected text copied exactly without interrupting foreground cat');
  }
  await bind.interrupt();
  await promptAt();
  await run('echo "CLIP_INT=$?"');
  await line('CLIP_INT=130');
  note('physical Ctrl+C interrupted foreground cat with exit 130');
});

await scenario('paste', async s => {
  const { clipboard, startRead, wait, grid, prompt, promptAt, run, line, root, note } = s;
  const target = path.join(root, 'tmp/paste-count');
  await startRead('echo alpha >> /tmp/paste-count\necho beta >> /tmp/paste-count');
  const edited = await wait(g => g.text.endsWith('echo alpha >> /tmp/paste-count;echo beta >> /tmp/paste-count'));
  assert.doesNotMatch(edited.text, clipboardNotice);
  assert.equal(edited.text.match(/echo alpha/gu)?.length, 1, 'one paste produced duplicate input');
  assert.ok(!fs.existsSync(target), 'multiline paste executed without bare Enter');
  await s.key('Enter');
  await promptAt();
  assert.equal(fs.readFileSync(target,'utf8'), 'alpha\nbeta\n');
  assert.deepEqual(await clipboard.stats(), {reads:1,writes:0});
  note('one read-only multiline paste with no confirmation or automatic execution');
  await clipboard.denyRead(true);
  await startRead('echo read-denied-must-not-appear');
  await wait(g => deniedNotice.test(g.text));
  assert.doesNotMatch((await grid()).text, /read-denied-must-not-appear/u);
  await clipboard.denyRead(false);
  await startRead('fake-end\x1b[201~\necho must-not-execute');
  await wait(g => /Unsafe or oversized clipboard text/u.test(g.text));
  assert.doesNotMatch((await grid()).text, /fake-end|must-not-execute/u);
  await run('echo PASTE_RECOVERED'); await line('PASTE_RECOVERED');
  await wait(g => g.lines.includes('PASTE_RECOVERED') && g.lines.includes(prompt));
  note('read denial and forged bracketed-paste terminator injected no text');
});

async function proveNoLate(s, marker, slot = 0) {
  const { run, line } = s;
  await run(`echo ${marker}`);
  const screen = await line(marker, slot);
  assert.doesNotMatch(screen.text, clipboardNotice);
  assert.doesNotMatch(screen.text, /late-(?:focus|tty|job|cancel)-secret/u);
}

await scenario('late-focus', async s => {
  const { clipboard, startRead, send, evaluate, note } = s;
  await startRead('late-focus-secret', {hold:true});
  const {targetInfo: {targetId: original}} = await send('Target.getTargetInfo');
  const {targetId: other} = await send('Target.createTarget', {url:'about:blank', newWindow:true});
  const {windowId, bounds} = await send('Browser.getWindowForTarget', {targetId:original});
  const focus = () => evaluate('({focused:document.hasFocus(), hidden:document.hidden})');
  try {
    await send('Target.activateTarget', {targetId:other});
    const state = await focus();
    if (state.focused && !state.hidden) await send('Browser.setWindowBounds', {windowId, bounds:{windowState:'minimized'}});
    await until(focus, value => value.focused === false || value.hidden === true, 'Chrome terminal must actually lose focus or visibility');
    await clipboard.release();
  } finally {
    await send('Browser.setWindowBounds', {windowId, bounds:{windowState:bounds.windowState}});
    await send('Target.closeTarget', {targetId:other});
    await send('Target.activateTarget', {targetId:original});
  }
  await until(focus, value => value.focused === true && value.hidden === false, 'terminal focus restoration');
  await proveNoLate(s, 'AFTER_FOCUS');
  note('pending clipboard read lost authorization when Chrome tab changed');
});

await scenario('late-tty', async s => {
  const { clipboard, startRead, bind, run, line, grid, note, promptAt } = s;
  const switchVisible = async () => {
    const previous = await s.frame();
    await bind.switch();
    await s.waitFrameChange(previous);
  };
  await run('echo TTY1_ORIGINAL');
  await line('TTY1_ORIGINAL');
  await startRead('late-tty-secret', {hold:true});
  await switchVisible();
  await promptAt(2);
  await run('echo ON_TTY3'); await line('ON_TTY3', 2);
  await clipboard.release();
  await proveNoLate(s, 'TTY3_RECOVERED', 2);
  await switchVisible();
  await until(() => grid(0), state => state?.lines.includes('TTY1_ORIGINAL') && !clipboardNotice.test(state.text), 'tty1 no longer has an eligible clipboard request');
  await proveNoLate(s, 'TTY1_RECOVERED');
  assert.doesNotMatch((await grid(2)).text, /late-tty-secret/u);
  note('pending result released on tty3 reached neither tty3 nor the old tty1');
});

await scenario('late-job', async s => {
  const { clipboard, startRead, bind, run, grid, wait, note, promptAt } = s;
  await startRead('late-job-secret', {hold:true});
  const numbered = async (index, marker) => {
    await run(marker);
    await wait(g => g.lines.some(value => new RegExp(`^\\s*${index}\\s+${marker}$`, 'u').test(value)), timeLimit);
  };
  // The leader can write only after the guest commits the new foreground
  // group. Its exec keeps the same PTY and group, including queued input.
  await run("sh -c 'echo NEW_JOB_OWNS_PTY; exec cat -n'");
  await wait(g => g.lines.includes('NEW_JOB_OWNS_PTY') && !g.text.endsWith(s.prompt), timeLimit);
  await numbered(1, 'NEW_JOB_ACTIVE');
  await clipboard.release();
  await numbered(2, 'NEW_JOB_RECOVERED');
  assert.doesNotMatch((await grid()).text, clipboardNotice);
  await bind.interrupt(); await promptAt();
  assert.doesNotMatch((await grid()).text, /late-job-secret/u);
  note('old result did not cross a real foreground process-group change');
});

await scenario('late-cancel', async s => {
  await s.startRead('late-cancel-secret', {hold:true});
  await s.rawKey('Escape','Escape',1);
  await s.run('echo CANCELLED_IN_GUEST');
  await s.line('CANCELLED_IN_GUEST');
  assert.equal(await s.clipboard.pending(), 'read');
  await s.clipboard.release();
  await proveNoLate(s, 'CANCEL_RECOVERED');
  s.note('guest cancellation revoked a request already pending in the synthetic host API');
});

await scenario('rebind', async s => {
  const { clipboard, bind, run, line, wait, grid, rawKey, startRead, note } = s;
  const before = await clipboard.stats();
  const marker = 'CLIP-REBIND-FIXTURE';
  await run(`echo ${marker}`);
  const painted = await line(marker);
  await selectLine(s, painted.lines.indexOf(marker), marker.length);
  await bind.copy();
  await delay(150);
  assert.ok(await clipboard.canvasOnly());
  assert.deepEqual(await clipboard.stats(), before);
  await rawKey('c','KeyC',1);
  await s.counts({reads:before.reads, writes:before.writes + 1});
  assert.equal(await clipboard.value(), marker, 'new copy binding did not use the unchanged selection');
  await clipboard.set('rebind-old-must-not-paste');
  await bind.paste();
  await run('echo OLD_CHORDS_RETURNED'); await line('OLD_CHORDS_RETURNED');
  assert.ok(await clipboard.canvasOnly());
  assert.deepEqual(await clipboard.stats(), {reads:before.reads, writes:before.writes + 1});
  assert.doesNotMatch((await grid()).text, /rebind-old-must-not-paste/u);
  await startRead('echo NEW_BINDING', {chord:() => rawKey('v','KeyV',1)});
  await wait(g => g.text.endsWith('echo NEW_BINDING'));
  await s.key('Enter'); await line('NEW_BINDING');
  note('old Ctrl+Shift chords did not open clipboard; guest Alt+C and Alt+V bindings did');
}, '1=Alt+c\n2=Alt+v\n4=Alt+Esc\n9=Ctrl+Alt+PageDown\n');

if (flags.includes('--vim')) await scenario('vim-block', async s => {
  const {run, wait, rawKey, key, clipboard, note, promptAt} = s;
  await run('vim -n -u NONE /tmp/clipboard-vim-block');
  await wait(g => g.lines.at(-2).includes('clipboard-vim-block') && !g.text.includes(s.prompt));
  await rawKey('v','KeyV',2);
  await wait(g => g.text.includes('VISUAL BLOCK'));
  assert.deepEqual(await clipboard.stats(), {reads:0,writes:0});
  await key('Escape'); await run(':q!'); await promptAt();
  note('physical Vim Ctrl+V enters block mode without Clipboard API');
});

await scenario('large-paste', async s => {
  const {root, run, wait, key, startRead, note, promptAt, text} = s;
  const target = path.join(root, 'tmp/clipboard-vim');
  await run('vim -n -u NONE /tmp/clipboard-vim');
  await wait(g => g.lines.at(-2).includes('clipboard-vim') && !g.text.includes(s.prompt));
  await key('i','KeyI');
  await wait(g => g.text.includes('-- INSERT --'));
  const sample = '\u6587\u5b57\u6210\u5bf9\n'.repeat(750) + 'clipboard-fragment-end';
  const requested = performance.now();
  await startRead(sample);
  await wait(g => g.text.includes('clipboard-fragment-end'), 30000);
  const visible = performance.now();
  await key('Escape'); await text(':wq\n'); await promptAt();
  const written = fs.readFileSync(target);
  assert.ok(written.equals(Buffer.from(`${sample}\n`)), 'large UTF-8 paste must match every byte and appear only once');
  note('fragmented UTF-8 clipboard payload saved byte-for-byte', {bytes:written.length, sha256:createHash('sha256').update(written).digest('hex'),
    requestToGridMs:visible-requested, requestToSavedMs:performance.now()-requested});
});

fs.writeFileSync(evidenceFile, `${JSON.stringify({source, firmware, results}, null, 2)}\n`, {flag:'wx'});
assert.ok(results.length && (!selected.size || results.length === selected.size) && results.every(result => result.ok),
  'one or more requested real Chrome Clipboard scenarios failed or were unavailable; see clipboard-results.json');
