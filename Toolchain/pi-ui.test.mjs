import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { pbkdf2Sync, randomBytes } from 'node:crypto';
import console from 'node:console';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { firmwareTargets, guestTargets, paths, resolveObrc } from './Build/Plan.mjs';
import { inspectImageBytes } from './image-contract-host.mjs';
import { assertNoSecret, savedKeyPrompt, sessionKeyAccepted, sessionKeyPrompt } from './fixtures/pi-ui-secret.mjs';
import { validateBootRomImages, validateProvisionedImages } from '../ZerOS-PRO/Hardware/Nas/Server/provision-images.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
const p = paths(repo, { root: path.join(repo, 'ZerOS-PRO/Hardware/Nas/Root') });
const mode = process.argv.slice(2);
const usage = 'usage: pi-ui.test.mjs [--compile-only | --installed [--stage-only]]';
if (mode.length === 1 && ['--help', '--dry-run'].includes(mode[0])) {
  console.log(usage);
  console.log('--installed requires ZEROS_GUEST_ROOT and ROMs in ZEROS_FIRMWARE_DIR (or <guest-root>/firmware).');
  process.exit(0);
}
const installed = mode.includes('--installed');
assert.ok(new Set(mode).size === mode.length && (
  mode.length === 0 || (mode.length === 1 && mode.includes('--compile-only')) ||
  (installed && mode.every(flag => flag === '--installed' || flag === '--stage-only'))), usage);
const compiler = resolveObrc(repo);
const opencodeTemp = path.join(os.tmpdir(), 'opencode');
const scratch = fs.realpathSync(fs.existsSync(opencodeTemp) ? opencodeTemp : os.tmpdir());

function contains(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function existingPath(file) {
  if (fs.existsSync(file)) return fs.realpathSync(file);
  return path.join(existingPath(path.dirname(file)), path.basename(file));
}

function installDirectory(value, label) {
  assert.ok(value && path.isAbsolute(value), `${label} must name an absolute path to a trusted installation`);
  const requested = path.normalize(value);
  const overlaps = (a, b) => contains(a, b) || contains(b, a);
  assert.ok(!overlaps(requested, p.root), `${label} must not point at the live NAS`);
  const actual = fs.realpathSync(requested);
  assert.ok(!overlaps(actual, existingPath(p.root)), `${label} resolves to the live NAS`);
  assert.ok(fs.lstatSync(requested).isDirectory(), `${label} must be a regular directory`);
  assert.ok(!contains(actual, scratch), `test output must be outside ${label}`);
  return actual;
}

const install = installed ? installDirectory(process.env.ZEROS_GUEST_ROOT, 'ZEROS_GUEST_ROOT') : null;
const romSource = installed ? installDirectory(process.env.ZEROS_FIRMWARE_DIR || path.join(install, 'firmware'), 'ZEROS_FIRMWARE_DIR') : null;
const dev = fs.mkdtempSync(path.join(scratch, 'zeros-pi-ui-'));

function copyInstalled(source, destination, relative, required = true) {
  const parts = relative.split('/');
  let file = source;
  for (const [index, part] of parts.entries()) {
    file = path.join(file, part);
    const type = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!type && !required) return;
    assert.ok(index === parts.length - 1 ? type?.isFile() : type?.isDirectory(),
      `missing or non-regular installation entry: ${file}`);
    assert.equal(fs.realpathSync(file), file, `linked installation entry: ${file}`);
  }
  const output = path.join(destination, ...parts);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.copyFileSync(file, output, fs.constants.COPYFILE_EXCL);
}

function stageInstallation(root, firmware) {
  for (const target of guestTargets(repo, { root: install })) {
    if (!target.output) continue;
    for (const file of [target.output, ...(target.aliases ?? [])]) {
      assert.ok(contains(install, file), `installation plan output is outside the install root: ${file}`);
      const relative = path.relative(install, file).split(path.sep).join('/');
      copyInstalled(install, root, relative, relative === 'app/pi');
      if (relative.startsWith('drivers/')) copyInstalled(install, root, `${relative}.drvmeta`, false);
    }
  }
  copyInstalled(install, root, 'drivers/drivers.index');
  const fonts = fs.readdirSync(path.join(p.product, 'Resource/Font')).filter(name => /\.(?:ttf|otf)$/iu.test(name));
  for (const name of fonts) copyInstalled(install, root, `font/${name}`);
  for (const { name } of firmwareTargets(repo)) copyInstalled(romSource, firmware, name);
  validateBootRomImages(firmware);
}

function compileProbe(output) {
  const ui = path.join(p.product, 'Resource/App/pi/UI');
  execFileSync(compiler, [
    path.join(here, 'fixtures/pi-ui.obr'), path.join(ui, 'ui.obr'), path.join(ui, 'screen.obr'),
    ...[ui, p.lib, p.memory, p.board].flatMap(dir => ['-I', dir]),
    '-o', output,
  ], { cwd: dev, stdio: 'inherit', windowsHide: true });
  const image = inspectImageBytes(fs.readFileSync(output));
  assert.equal(image.format, 'ZBIN');
  assert.equal(image.kind, 1);
  assert.ok(image.zbin.imports.every(i => !i.unresolved && i.moduleName === 'obr.sys.print'),
    'Pi UI probe may import only the compiler print runtime');
}

const sessionToken = 'synthetic-session-fixture';
const savedToken = 'fixture-private-browser-marker';

async function pasteFromClipboard(clipboard, key, value, modifiers) {
  const { reads, writes } = await clipboard.stats();
  await clipboard.set(value);
  await key(modifiers === 2 ? 'v' : 'V', 'KeyV', modifiers);
  const end = performance.now() + 2000;
  while ((await clipboard.stats()).reads === reads && performance.now() < end) await delay(10);
  assert.deepEqual(await clipboard.stats(), { reads: reads + 1, writes });
  assert.ok(await clipboard.canvasOnly());
}

async function checkProductPi({ key, text, grid, wait, clipboard }, restarted = false) {
  const shellPrompt = g => /[#$]\s*$/u.test(g.text);
  const submit = async command => { await text(command); await key('Enter'); };
  const composer = g => g.lines[g.rows - 3]?.trim();
  const piPrompt = g => composer(g)?.includes('Message Pi or type /help');
  const safe = predicate => g => {
    assertNoSecret(g, sessionToken);
    assertNoSecret(g, savedToken);
    return predicate(g);
  };
  const respond = async (label, action, predicate, summarize) => {
    const start = performance.now();
    await action();
    const remaining = 2000 - (performance.now() - start);
    assert.ok(remaining > 0, `${label}: input delivery exceeded 2000 ms`);
    let result;
    let observed;
    try {
      result = await wait(safe(g => { observed = g; return predicate(g); }), remaining);
    } catch (error) {
      if (!error.message.startsWith('timeout waiting for ')) throw error;
      throw new Error(`${label}: no expected response within 2000 ms${summarize ? `; ${JSON.stringify(summarize(observed))}` : ''}`);
    }
    assert.ok(performance.now() - start <= 2000, `${label}: response exceeded 2000 ms`);
    return result;
  };
  const marker = 'PI_SHELL_RESTORED';
  const start = (config = 'pi') => submit(`/app/pi --config /temp/test/${config}.json --fullscreen --no-tools`);
  const setting = (config, state) => respond(`launch ${config} (${state})`, () => start(config),
    g => piPrompt(g) && g.lines[1]?.includes(state === 'saved' ? 'Saved key' : 'No key'));
  const exit = () => respond('restore shell', () => submit('/exit'), g => g.lines.includes(marker) && shellPrompt(g));
  await submit(`echo ${marker}`);
  await wait(g => g.lines.includes(marker) && shellPrompt(g));
  if (restarted) {
    await setting('pi', 'saved');
    await respond('show loaded key in /config', () => submit('/config'),
      g => piPrompt(g) && g.text.includes('key saved |') && g.lines[1]?.includes('Saved key'));
    await respond('detach saved key on endpoint change', () => submit('/endpoint https://pi-browser.invalid/v1/chat/completions?fixture=other'),
      g => piPrompt(g) && g.text.includes('key unset') && g.text.includes('No key'));
    await exit();
    await setting('pi-other', 'unset');
    await exit();
    await setting('pi', 'saved');
    await respond('forget persisted key', () => submit('/key forget'),
      g => piPrompt(g) && g.text.includes('no private record remains') && g.text.includes('No key'));
    await exit();
    await setting('pi', 'unset');
    await exit();
    console.log('PASS /app/pi: restarted NAS and guest, exact URL scope and private record removal');
    return;
  }
  // These launch checks use only the disposable account and local commands.
  // The same bytes passed with --config cannot authorize unattended calls.
  for (const [options, label] of [
    ['', 'ALLOW ALL'],
    [' --config /home/root/.pi/config.json', 'ASK FIRST'],
    [' --endpoint https://other.invalid/chat/completions', 'ASK FIRST'],
    [' --no-tools', 'TOOLS OFF'],
  ]) {
    await submit('/app/pi' + options);
    await wait(g => piPrompt(g) && g.lines[0]?.includes(label), 15000);
    await exit();
  }
  await start();
  const full = await wait(g => piPrompt(g) && g.text.includes('Enter send'));
  assert.ok(!full.lines.includes(marker), 'Pi did not enter the alternate screen');

  // Use only local slash commands: an editing failure must not submit a model request.
  const edit = value => g => composer(g) === `> ${value}`;
  await respond('Ctrl+V in Pi composer', () => pasteFromClipboard(clipboard, key, '/config', 2), edit('/config'));
  await respond('cancel pasted command', () => key('c', 'KeyC', 2), piPrompt);
  await respond('printable key', () => key('/', 'Slash'), edit('/'));
  await respond('pure text commit', () => text('confog'), edit('/confog'));
  await respond('ArrowLeft and Backspace', async () => {
    await key('ArrowLeft');
    await key('Backspace');
  }, edit('/confg'));
  await respond('wide text insert', () => text('中'), edit('/conf中g'));
  await respond('wide Backspace', () => key('Backspace'), edit('/confg'));
  await respond('correct command', () => text('i'), edit('/config'));
  await respond('submit /config', () => key('Enter'), g => piPrompt(g) && g.text.includes('key unset'));
  await respond('request permission confirmation', () => submit('/permission allow'),
    g => composer(g) === 'Allow all for this session? [y/N]' && g.text.includes('TOOLS OFF'));
  const declined = await respond('decline permission confirmation', () => submit('n'),
    g => piPrompt(g) && g.text.includes('Permissions unchanged') && g.text.includes('TOOLS OFF'));
  const deniedSettings = g => g.lines.filter(line => line.includes('| tools off |')).length;
  await respond('permission remains denied', () => submit('/config'),
    g => piPrompt(g) && deniedSettings(g) > deniedSettings(declined) && g.text.includes('TOOLS OFF'));

  const hidden = await respond('secret prompt', () => submit('/key'),
    g => composer(g) === sessionKeyPrompt);
  const token = sessionToken;
  const assertHiddenEdit = async () => {
    const snapshot = await grid();
    assert.ok(snapshot, 'secret input grid unavailable');
    assertNoSecret(snapshot, token);
    assert.ok(snapshot.lines.length === hidden.lines.length && snapshot.lines.every((line, i) => line === hidden.lines[i]),
      'secret editing changed the visible grid');
  };
  // The trailing space makes the token invalid until Backspace is handled.
  await text(`${token} `);
  await assertHiddenEdit();
  await key('Backspace');
  await assertHiddenEdit();
  await respond('accept secret', () => key('Enter'), g => sessionKeyAccepted(g, token), g => ({
    observed: Boolean(g), hiddenPrompt: g ? composer(g) === sessionKeyPrompt : false,
    normalPrompt: g ? Boolean(piPrompt(g)) : false,
    accepted: g?.text.includes('Key set for this endpoint and session') ?? false,
    invalid: g?.text.includes('Invalid API key format') ?? false,
  }));
  const noSecret = predicate => g => { assertNoSecret(g, token); return predicate(g); };
  await respond('history excludes secret', () => key('ArrowUp'), noSecret(edit('/key')));
  await respond('cancel edit', () => key('c', 'KeyC', 2), noSecret(piPrompt));

  const restored = await exit();
  assertNoSecret(restored, token);
  assert.ok(!restored.text.includes('Message Pi or type /help'));
  // Separate printable text and Enter to check normal shell echo and input mode.
  await respond('shell echo', () => text('echo "PI_EXIT=$?"'), g => g.text.endsWith('echo "PI_EXIT=$?"'));
  await respond('shell exit status', () => key('Enter'), g => g.lines.includes('PI_EXIT=0') && shellPrompt(g));
  console.log('PASS /app/pi: alternate screen, PTY edits, session-only input and shell restoration');
  await setting('pi', 'unset');
  const hiddenSave = await respond('private save hidden prompt', () => submit('/key save'), g => composer(g) === savedKeyPrompt);
  const beforeSave = await respond('paste into hidden key field', () => pasteFromClipboard(clipboard, key, savedToken, 10),
    g => composer(g) === savedKeyPrompt && g.lines.at(-1) === 'Pasted - press Enter');
  assert.deepEqual(beforeSave.lines.slice(0, -1), hiddenSave.lines.slice(0, -1), 'private paste changed the grid outside the status row');
  assertNoSecret(beforeSave, savedToken);
  await respond('save private record', () => key('Enter'),
    g => piPrompt(g) && g.text.includes('Key saved in a private record.') && g.lines[1]?.includes('Saved key'));
  await respond('show saved key in /config', () => submit('/config'), g => piPrompt(g) && g.text.includes('key saved |'));
  await exit();
  console.log('PASS /app/pi: permission confirmation cancelled and synthetic private record saved');
}

async function run() {
  if (mode.includes('--compile-only')) {
    compileProbe(path.join(dev, 'pi-ui-probe.zbin'));
    console.log('PASS C compiler Pi UI probe, ZBIN executable and resolved imports');
    return;
  }
  // Let the shared harness create a synthetic filesystem from an empty input.
  // Only stageInstallation reads the explicit installation, by allowlist.
  const empty = path.join(dev, 'empty-source');
  fs.mkdirSync(empty);
  process.env.ZEROS_GUEST_ROOT = empty;
  process.env.ZEROS_ZBIN_OBRC = compiler;
  const { stage, configureConsoles, withBrowser } = await import('./terminal-browser.mjs');
  const { seedVolumeMeta } = await import('../ZerOS-PRO/Hardware/Nas/Server/provision.mjs');
  const root = stage({ workspace: dev, etc: ['os-release', 'terminal.conf', 'rc', 'environment', 'profile', 'shrc'] });
  const firmware = path.join(dev, 'firmware');
  const stagedRoms = new Map();
  if (installed) {
    stageInstallation(root, firmware);
    for (const { name } of firmwareTargets(repo)) {
      const file = path.join(firmware, name);
      stagedRoms.set(name, { bytes: fs.readFileSync(file), changed: fs.statSync(file, { bigint: true }).ctimeNs });
    }
  } else {
    const targets = ['kernel', 'app/pi', 'app/term', 'app/ime', 'os/sh', 'bin/login', 'bin/echo', 'bin/ls', 'bin/true',
      'drivers/inputdev', 'drivers/kbd', 'drivers/mouse', 'lib/netlib', 'lib/nic', 'lib/time',
      'lib/obr.sys.print', 'lib/obr.input', 'lib/obr.input.layout', 'lib/obr.ime', 'lib/obr.keymap', 'lib/obr.term.key',
      'lib/obr.clipboard', 'lib/obr.text.line', 'lib/obr.sys.oct', 'lib/obr.fs.path'];
    execFileSync(process.execPath, [path.join(p.product, 'Hardware/Nas/Server/build-guest.mjs'),
      '--root', root, '--full', ...targets], { cwd: dev, stdio: 'inherit', windowsHide: true });
  }
  validateProvisionedImages(root);
  assert.ok(fs.lstatSync(path.join(root, 'app/pi')).isFile());
  assert.ok(!fs.existsSync(path.join(root, 'bin/pi')), 'Pi is installed by the current plan at /app/pi');
  // A standalone shell has no foreground login grant (op 88). Authenticate
  // through the installed login executable for the hidden paste scenarios.
  assert.ok(fs.existsSync(path.join(root, 'bin/login')), 'Pi paste checks require the installed login program');
  configureConsoles(true, dev);
  const loginSecret = randomBytes(12).toString('hex');
  const salt = randomBytes(16);
  const proof = pbkdf2Sync(loginSecret, salt, 256, 32, 'sha256');
  fs.writeFileSync(path.join(root, 'etc/passwd'), 'root:0:0:/home/root:/os/sh\n');
  fs.writeFileSync(path.join(root, 'etc/group'), 'root:x:0:root\n');
  fs.writeFileSync(path.join(root, 'etc/shadow'), `root:$pbkdf2-sha256$v=1$i=256$s=${salt.toString('base64')}$h=${proof.toString('base64')}\n`, { flag:'wx' });
  const settings = {
    endpoint: 'https://pi-browser.invalid/v1/chat/completions', model: 'pi-browser-fixture', language: 'en',
  };
  fs.writeFileSync(path.join(root, 'temp/test/pi.json'), JSON.stringify(settings));
  fs.writeFileSync(path.join(root, 'temp/test/pi-other.json'), JSON.stringify({ ...settings, endpoint: `${settings.endpoint}?fixture=other` }));
  if (mode.includes('--stage-only')) {
    seedVolumeMeta(root);
    console.log('PASS staged /app/pi, installed dependencies, fonts and boot ROMs (Chrome not started)');
    return;
  }
  const name = 'pi-ui-probe';
  compileProbe(path.join(root, 'app', name));
  assert.ok(!fs.existsSync(path.join(root, 'bin', name)));
  seedVolumeMeta(root);
  const defaults = path.join(root, 'home/root/.pi');
  fs.mkdirSync(defaults);
  fs.writeFileSync(path.join(defaults, 'config.json'), JSON.stringify({ ...settings, permission: 'allow' }), { flag: 'wx' });
  const metaPath = path.join(root, '.zeros-meta.json');
  const metadata = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  const privateEntry = { uid: 0, gid: 0, context: metadata['/home/root'].context };
  metadata['/home/root/.pi'] = { ...privateEntry, mode: 0o700 };
  metadata['/home/root/.pi/config.json'] = { ...privateEntry, mode: 0o600 };
  fs.writeFileSync(metaPath, JSON.stringify(metadata) + '\n');
  process.env.ZEROS_FIRMWARE_PREBUILT = installed ? '1' : '0';
  const browserOptions = {
    workspace: dev, isolatedPorts: true, software: true, clipboard: true, sensitive: true,
    boot: /zeros login:$/u,
    validateFirmware(directory) {
      assert.equal(directory, firmware);
      validateBootRomImages(directory);
      for (const [name, { bytes, changed }] of stagedRoms) {
        const file = path.join(directory, name);
        assert.equal(fs.statSync(file, { bigint: true }).ctimeNs, changed, `Vite rewrote the installed ${name} ROM`);
        assert.ok(fs.readFileSync(file).equals(bytes), `Vite changed the installed ${name} ROM bytes`);
      }
    },
  };

  const login = async ({ text, wait, clipboard }) => {
    assert.ok(clipboard, 'withBrowser must install the isolated Clipboard API fixture before navigation');
    await clipboard.guardNative();
    await text('root\n');
    await wait(/Password:$/u);
    await text(loginSecret + '\n');
    const initial = await wait(g => g.text.endsWith('root@zeros:~#'), 30000);
    assertNoSecret(initial, loginSecret);
    return initial;
  };
  await withBrowser(async ({ key, text, grid, wait, evaluate, send, clipboard }) => {
    const initial = await login({ text, wait, clipboard });
    const timings = {};
    const respond = async (label, action, condition, summarize) => {
      const start = performance.now();
      await action();
      let result;
      do {
        result = await grid();
        if (result && condition(result)) {
          const elapsed = performance.now() - start;
          assert.ok(elapsed <= 2000, `${label} took ${elapsed.toFixed(1)} ms`);
          timings[label] = Math.round(elapsed);
          return result;
        }
        await delay(5);
      } while (performance.now() - start < 2000);
      assert.fail(`${label} exceeded 2000 ms${summarize ? `; ${JSON.stringify(summarize(result))}` : ''}`);
    };
    const last = pattern => g => pattern.test(g.lines.filter(Boolean).at(-1));
    const paste = value => pasteFromClipboard(clipboard, key, value, 10);
    const prompt = initial.text.split('\n').at(-1);
    const checkExit = async label => {
      await text(`echo "${label}=$?"\n`);
      await wait(x => x.text.endsWith(`\n${label}=0\n${prompt}`));
    };

    await text(`/app/${name}\n`);
    let g = await wait(last(/API key:$/u));
    assert.match(g.text, /◆ Pi {2}· {2}ZerOS AI\n {2}model {2}测试模型\n {2}via {4}https:\/\/example\.invalid\/api/u);
    assert.match(g.text, /\[info\] probe\n\[error\] test error\n\[tool\] test tool\n\[usage\] test usage/u);
    assert.match(g.text, /stream:before!after中文\nstream:end!\ninvalid:�!\n\[answer\] ready\nAPI key:/u);
    await clipboard.set('must-not-reach-secret-input');
    const beforeSecret = (await clipboard.stats()).reads;
    await key('V', 'KeyV', 10);
    await send('Input.insertText', { text: 'test-ke' });
    await key('z', 'KeyZ');
    await key('Backspace');
    await key('y', 'KeyY');
    const hidden = await grid();
    assert.ok(hidden && hidden.lines.length === g.lines.length && hidden.lines.every((line, i) => line === g.lines[i]),
      'probe secret editing changed the visible grid');
    g = await respond('secret submit', () => key('Enter'), x => {
      assertNoSecret(x, 'test-key');
      return x.text.includes('secret accepted') && last(/pi >$/u)(x);
    });
    assert.equal((await clipboard.stats()).reads, beforeSecret, 'secret input opened the clipboard');
    assert.ok(await clipboard.canvasOnly(), 'secret input must not create host controls');
    await key('ArrowUp');
    await key('Enter');
    await wait(/\[answer\] \{\}/u);

    await respond('ASCII a', () => key('a', 'KeyA'), last(/pi > a$/u));
    await respond('ASCII b', () => key('b', 'KeyB'), last(/pi > ab$/u));
    await key('ArrowLeft');
    const nativePreview = performance.now();
    await send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 });
    assert.ok(await clipboard.canvasOnly());
    assert.equal(await evaluate('document.activeElement.tagName'), 'CANVAS');
    timings.hostImePreview = Math.round(performance.now() - nativePreview);
    assert.ok(timings.hostImePreview <= 2000, 'native IME preview exceeded 2000 ms');
    assert.ok(last(/pi > ab$/u)(await grid()), 'host preedit was inserted in the Pi edit line');
    await respond('IME commit', () => send('Input.insertText', { text: '中' }), last(/pi > a中b$/u));
    await respond('wide Backspace', () => key('Backspace'), last(/pi > ab$/u));
    await respond('ASCII insert', () => key('x', 'KeyX'), last(/pi > axb$/u));
    await respond('Delete', () => key('Delete'), last(/pi > ax$/u));
    await respond('Home and insert', async () => { await key('Home'); await key('q', 'KeyQ'); }, last(/pi > qax$/u));
    await respond('End and insert', async () => { await key('End'); await key('z', 'KeyZ'); }, last(/pi > qaxz$/u));
    await respond('submit', () => key('Enter'), x => x.text.includes('[answer] {qaxz}') && last(/pi >$/u)(x));

    await respond('draft', () => text('草稿'), last(/pi > 草稿$/u));
    await respond('history up', () => key('ArrowUp'), last(/pi > qaxz$/u));
    await respond('history down', () => key('ArrowDown'), last(/pi > 草稿$/u));
    await respond('Ctrl+C', () => key('c', 'KeyC', 2), x => /pi > \^C\n *\[info\] interrupted/u.test(x.text) && last(/pi >$/u)(x));

    await clipboard.hold('read');
    await paste('cancelled paste\nshould-not-submit');
    await clipboard.waitPending('read');
    assert.doesNotMatch((await grid()).text, /cancelled paste|should-not-submit/u);
    await key('Escape', 'Escape', 1);
    await respond('interrupt after cancel', () => key('c', 'KeyC', 2), x => x.text.match(/\[info\] interrupted/gu)?.length === 2 && last(/pi >$/u)(x));
    await clipboard.release();
    await respond('drop canceled clipboard text', () => send('Input.insertText', { text: 'survivor' }), last(/pi > survivor$/u));
    g = await respond('submit after cancellation', () => key('Enter'), x => x.text.includes('[answer] {survivor}') && last(/pi >$/u)(x));
    assert.ok(!g.text.includes('should-not-submit'), 'cancelled clipboard text reached Pi');

    const crlfSample = '甲\r\n乙\n丙';
    const lfSample = crlfSample.replace(/\r\n/gu, '\n');
    const expectedEdit = `pi > ${lfSample.replaceAll('\n', '↵')}`;
    const refusedPaste = 'Unsafe or oversized clipboard text';
    const pasteState = (sample, snapshot) => ({
      utf8Bytes: Buffer.byteLength(sample),
      gridAvailable: Boolean(snapshot),
      rejected: snapshot?.text.includes(refusedPaste) ?? false,
      matchesLastLine: snapshot?.lines.filter(Boolean).at(-1)?.trim() === expectedEdit,
      matchesAnyLine: snapshot?.lines.some(line => line.trim() === expectedEdit) ?? false,
    });
    const isolatedCr = '甲\r乙\n丙';
    const refused = await respond('isolated CR clipboard rejection', () => paste(isolatedCr),
      x => x.text.includes(refusedPaste),
      x => pasteState(isolatedCr, x));
    assert.ok(!refused.lines.some(line => line.includes('甲') || line.includes('乙') || line.includes('丙')),
      'isolated CR payload reached the Pi grid');
    await respond('multiline CRLF paste', () => paste(crlfSample), last(/pi > 甲↵乙↵丙$/u), x => pasteState(crlfSample, x));
    const answerLines = ['[answer] {甲', '乙', '丙}'];
    g = await respond('multiline submit', () => key('Enter'), x => last(/pi >$/u)(x) &&
      x.lines.some((line, i) => answerLines.every((answer, offset) => x.lines[i + offset] === answer)));
    let long = 'x'.repeat(g.cols * 2) + '尾';
    await respond('long paste', () => paste(long), last(/pi > ‹x+尾$/u));
    await respond('long Home', () => key('Home'), last(/pi > x+›$/u));
    await respond('insert before long tail', () => text('首'), last(/pi > 首x+›$/u));
    long = '首' + long;
    g = await respond('long submit', () => key('Enter'), x => x.text.includes('尾}') && last(/pi >$/u)(x));
    assert.ok(g.text.replaceAll('\n', '').includes(`[answer] {${long}}`));

    // Evict the start of the reply from the live grid, then scroll back with a browser wheel event.
    const rows = Array.from({ length: g.rows + 5 }, (_, i) => `scroll-${i}`);
    await respond('scrolling paste', () => paste(rows.join('\n')), last(/scroll-\d+$/u));
    g = await respond('scrolling submit', () => key('Enter'), x => x.text.includes(`${rows.at(-1)}}`) && last(/pi >$/u)(x));
    assert.ok(!g.text.includes('[answer] {scroll-0'));
    const live = g;
    const wheel = deltaY => send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 100, y: 100, deltaX: 0, deltaY });
    const historyStart = '[answer] {scroll-0';
    const reply = [historyStart, ...rows.slice(1, -1), `${rows.at(-1)}}`];
    const wheelRows = 3;
    const limit = Math.ceil(rows.length / wheelRows) + 2;
    const sameGrid = (a, b) => a.cols === b.cols && a.rows === b.rows && a.lines.length === b.lines.length &&
      a.lines.every((line, i) => line === b.lines[i]);
    const hasStart = x => x.lines.some((line, i) => line === historyStart && x.lines[i + 1] === rows[1]);
    const summary = x => ({
      gridAvailable: Boolean(x), rows: x?.rows,
      titleAtColumnZero: x?.lines.includes(historyStart) ?? false,
      titleVisible: x?.lines.some(line => line.trimStart() === historyStart) ?? false,
      nextAtColumnZero: x?.lines.includes(rows[1]) ?? false,
      adjacentAtColumnZero: x ? hasStart(x) : false,
    });
    const views = [live];
    let historical = live;
    while (!hasStart(historical) && views.length <= limit) {
      const previous = historical;
      // A changed row alone can be a partially published display batch.
      const overlap = previous.lines.slice(0, -wheelRows);
      const anchor = previous.lines.findIndex(line => reply.includes(line));
      assert.ok(anchor >= 0, 'scrollback lost the synthetic reply');
      const replyTop = anchor + wheelRows - reply.indexOf(previous.lines[anchor]);
      historical = await respond('scroll up', () => wheel(-1200), x =>
        x.rows === previous.rows && x.cols === previous.cols && !sameGrid(x, previous) &&
        overlap.every((line, i) => x.lines[i + wheelRows] === line) &&
        reply.every((line, i) => replyTop + i < 0 || replyTop + i >= x.rows || x.lines[replyTop + i] === line), summary);
      views.push(historical);
    }
    assert.ok(hasStart(historical), `scrollback did not show the start of the reply; ${JSON.stringify(summary(historical))}`);
    assert.ok(!historical.text.includes(`${rows.at(-1)}}`) && !last(/pi >$/u)(historical));
    for (const expected of views.slice(0, -1).reverse()) {
      await respond('restore scrollback', () => wheel(1200), x => sameGrid(x, expected), summary);
    }
    await respond('live output after scrollback', () => text('live-after-scroll\n'),
      x => x.text.includes('[answer] {live-after-scroll}') && last(/pi >$/u)(x));
    await respond('Ctrl+D', () => key('d', 'KeyD', 2), x => x.text.includes('[info] eof') && x.text.endsWith(prompt));
    await checkExit('pi-edit-exit');
    await text(`/app/${name} --review\n`);
    const review = x => x.lines.at(-3)?.includes('[y/N]') && x.text.includes('PgUp  Review full command');
    const hasEnd = x => x.lines.slice(2,-5).map(line=>line.trimStart()).join('').includes('END-CHECK');
    const reviewTail = x => review(x) && hasEnd(x) && !x.text.includes('previous-command');
    const reviewState = x => ({
      cols: x?.cols, rows: x?.rows, prompt: x?.lines.at(-3)?.includes('[y/N]') ?? false,
      pageUp: x?.text.includes('PgUp  Review full command') ?? false,
      scrollStatus: x?.text.includes('Scroll  +') ?? false, tail: x ? hasEnd(x) : false,
      tailOnOtherRows: x?.text.includes('END-CHECK') ?? false,
      begin: x?.text.includes('BEGIN-CHECK') ?? false,
      promptOnOtherRows: x?.text.includes('[y/N]') ?? false,
      reviewHeader: x?.lines[0]?.includes('review') ?? false,
      footer: x?.lines.at(-1)?.includes('Enter send') ?? false,
      shell: /[#$]$/u.test(x?.text ?? ''),
    });
    g = await wait(x => review(x) && hasEnd(x));
    assert.ok(!g.text.includes('previous-command') && g.text.includes('PgUp  Review full command'));
    await respond('review start', () => key('PageUp'), x => review(x) && x.text.includes('BEGIN-CHECK'));
    await respond('review resize smaller', () => send('Emulation.setDeviceMetricsOverride',
      {width:800,height:480,deviceScaleFactor:1,mobile:false}), x => x.cols < g.cols && x.rows < g.rows && reviewTail(x), reviewState);
    await respond('review resize restored', () => send('Emulation.clearDeviceMetricsOverride'),
      x => x.cols === g.cols && x.rows === g.rows && reviewTail(x), reviewState);
    g = await respond('review decline', () => text('n\n'), x => x.text.includes('safe-中文-response') && x.lines.at(-3).includes('/help'));
    assert.ok(g.text.includes('exit 3') && !/CHECK|previous-command|demo-output|demo-stderr/u.test(g.text));
    g = await respond('expand details', () => key('o','KeyO',2), x => x.text.includes('demo-output') && x.text.includes('demo-stderr'));
    assert.ok(g.text.includes('echo demo') && hasEnd(g));
    await respond('collapse details', () => key('o','KeyO',2), x => x.text.includes('Collapsed') && !x.text.includes('demo-output'));
    await respond('restore shell', () => key('d','KeyD',2), x => x.text.endsWith(prompt));
    await checkExit('pi-review-exit');
    await checkProductPi({ key, text, grid, wait, clipboard });
    console.log('Pi UI guest ring latency (ms):', timings);
  }, browserOptions);
  // A new browser and NAS server boot from the same disposable guest volume.
  await withBrowser(async session => {
    await login(session);
    await checkProductPi(session, true);
  }, browserOptions);
}

try {
  await run();
} finally {
  if (process.env.ZEROS_KEEP_PI_UI_TEST_ROOT === '1') console.log('Pi UI test root:', dev);
  else fs.rmSync(dev, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
