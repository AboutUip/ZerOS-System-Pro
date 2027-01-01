import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { firmwareTargets, paths } from './Build/Plan.mjs';
import { inspectImageBytes } from './image-contract-host.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
const p = paths(repo);
const fixtures = path.join(here, 'fixtures/zbin-system');
const compiler = path.resolve(process.env.OBRC || path.join(p.compiler, process.platform === 'win32' ? 'obrc.exe' : 'obrc'));
const debug = path.resolve(process.env.ZEROS_DEV_ROOT || path.join(repo, 'dev'), 'Debug/ZerOS-Renewal/V');
const service = 'bin/zbin-system';
const library = 'lib/vstage.zdll';
const kinds = { exec: 1, library: 2, driver: 3 };
// These two negative probes deliberately execute one forbidden operation each.
// The CPU applies the same user-mode denial to them as to every other process.
const faultProbes = new Map([['bin/crash',0x10008], ['bin/trapuser',0x10027]]);
const approvedFlags = ['--preflight-only', '--compile-only'];
const options = process.argv.slice(2);
const usage = `node Toolchain/zbin-system.test.mjs [${approvedFlags.join(' | ')}]`;
if (options.length === 1 && options[0] === '--help') {
  console.log(usage);
  process.exit(0);
}
assert.ok(options.length === 0 || (options.length === 1 && approvedFlags.includes(options[0])), usage);
// Resolve existing parents before creating an evidence directory, including
// junctions supplied through ZEROS_DEV_ROOT.
function existingPath(file) {
  if (fs.existsSync(file)) return fs.realpathSync(file);
  const parent = path.dirname(file);
  return parent === file ? file : path.join(existingPath(parent), path.basename(file));
}
for (const source of [p.product, p.root]) {
  const relative = path.relative(existingPath(source), existingPath(debug));
  assert.ok(path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`),
    `test output cannot be inside ${source}`);
}
fs.mkdirSync(debug, { recursive: true });
const work = fs.mkdtempSync(path.join(debug, 'run-'));
const report = { mode: options[0] ?? 'end-to-end', source: p.root, compiler, status: 'incomplete' };

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function image(file, role) {
  assert.ok(fs.lstatSync(file).isFile(), `not a regular image: ${file}`);
  const bytes = fs.readFileSync(file);
  const magic = bytes.subarray(0, 4).toString('ascii');
  assert.ok(magic === 'ZBIN', `${file}: expected ZBIN kind=${kinds[role]}, got ${JSON.stringify(magic)}`);
  const parsed = inspectImageBytes(bytes, { role: 'any' });
  assert.equal(parsed.kind, kinds[role], `${file}: expected ${role} kind=${kinds[role]}`);
  const code = parsed.zbin.sections.find(section => section.name === 'CODE');
  assert.ok(code && code.executable && code.fileSize % 16n === 0n, `${file}: missing aligned code`);
  const platform = [];
  let services = 0;
  for (let pos = Number(code.offset), end = Number(code.offset + code.fileSize); pos < end; pos += 16) {
    const op = bytes.readUInt16LE(pos);
    if (op === 27) services++;
    if (op === 56) {
      const selector = bytes.readBigUInt64LE(pos + 8);
      assert.ok(selector <= 0xffffffffn, `${file}: invalid platform selector`);
      platform.push(Number(selector));
    }
  }
  return { bytes, parsed, summary: { role, kind: parsed.kind, size: bytes.length, sha256: digest(bytes), services, platform } };
}

function scanImages(root) {
  const entries = {};
  const errors = [];
  const modules = new Map();
  const imports = new Map();
  const walk = (relative, role) => {
    const full = path.join(root, relative);
    if (!fs.existsSync(full)) return;
    const type = fs.lstatSync(full);
    if (type.isDirectory()) {
      for (const name of fs.readdirSync(full).sort()) walk(`${relative}/${name}`, role);
      return;
    }
    try {
      assert.ok(type.isFile(), `${relative}: refusing non-regular entry`);
      if (/\.(?:debug|manifest|json|obrmeta|drvmeta)$/u.test(relative) || relative === 'drivers/drivers.index') {
        const fd = fs.openSync(full, 'r');
        const header = Buffer.alloc(4);
        try { fs.readSync(fd, header); } finally { fs.closeSync(fd); }
        assert.doesNotMatch(header.toString('latin1'), /^(?:ZBIN|ZPB1|ZNB1|ZLO1|ZLA1|ZZAP)$/u, `${relative}: image in metadata`);
        return;
      }
      const { parsed, summary } = image(full, relative.startsWith('kernel/drv/') ? 'driver' : role);
      if (relative === 'kernel/start') {
        assert.ok(summary.platform.length > 0, 'supervisor has no platform calls');
        assert.equal(summary.services, 0, 'supervisor must not use the user service gate');
      } else {
        const selector = faultProbes.get(relative);
        assert.deepEqual(summary.platform, selector === undefined ? [] : [selector], `${relative}: unexpected privileged instruction`);
      }
      entries[relative] = summary;
      imports.set(relative, parsed.zbin.imports);
      if (role === 'library') {
        assert.match(path.basename(relative), /^.+\.zdll$/u, `${relative}: library has no module filename`);
        const name = path.basename(relative, '.zdll');
        assert.ok(!modules.has(name), `${relative}: duplicate library module ${name}`);
        modules.set(name, new Set(parsed.zbin.exports.map(symbol => symbol.name)));
      }
    } catch (error) {
      errors.push(error.message);
    }
  };
  assert.ok(fs.lstatSync(root).isDirectory(), `product guest source must be a regular directory: ${root}`);
  for (const dir of ['kernel', 'bin', 'os', 'app']) walk(dir, 'exec');
  walk('lib', 'library');
  walk('drivers', 'driver');
  for (const [relative, symbols] of imports) {
    for (const { moduleName, name } of symbols) {
      if (!modules.get(moduleName)?.has(name)) errors.push(`${relative}: unresolved ZBIN import ${moduleName}:${name}`);
    }
  }
  if (!entries['kernel/start']) errors.push('kernel/start: missing validated kernel executable');
  return { entries, errors };
}

function keyboardRegistration(root, entries) {
  const readText = relative => {
    const full = path.join(root, relative);
    assert.ok(fs.lstatSync(full).isFile(), `not a regular driver descriptor: ${relative}`);
    return new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(full));
  };
  const names = readText('drivers/drivers.index').split(/\r?\n/u).filter(Boolean);
  const keyboard = [];
  const sidecars = {};
  assert.equal(new Set(names).size, names.length, 'duplicate drivers.index entry');
  for (const name of names) {
    assert.match(name, /^[\w.-]+\.zo\.drvmeta$/u, 'invalid drivers.index entry');
    assert.equal(entries['drivers/' + name.slice(0, -'.drvmeta'.length)]?.kind, 3, `${name}: no validated driver image`);
    const text = readText(`drivers/${name}`);
    assert.match(text, /^abi 2\r?$/mu, `${name}: expected migrated driver ABI 2`);
    sidecars[name] = digest(text);
    const matches = text.split(/\r?\n/u).filter(line => line.startsWith('match '));
    if (matches.some(line => {
      const fields = line.split(/\s+/u);
      return fields.includes('class=input.keyboard') && fields.includes('protocol=ZKP2');
    })) keyboard.push(name);
  }
  assert.ok(keyboard.length, 'drivers.index must register a ZKP2 input.keyboard driver');
  return { names, keyboard, sidecars };
}

function validateRoot(root, field) {
  const result = scanImages(root);
  report[field] = result;
  assert.equal(result.errors.length, 0,
    `ZBIN preflight rejected ${root} (${result.errors.length} issue(s)):\n${result.errors.slice(0, 12).join('\n')}`);
  result.drivers = keyboardRegistration(root, result.entries);
  return result;
}

function buildFixtures() {
  const out = path.join(work, 'build');
  fs.mkdirSync(out);
  const includes = [fixtures, p.lib, p.memory, p.board].flatMap(dir => ['-I', dir]);
  function compile(output, args) {
    const result = spawnSync(compiler, [...includes, ...args, '-o', output], {
      cwd: out, encoding: 'utf8', windowsHide: true, timeout: 120000,
    });
    fs.writeFileSync(`${output}.build.log`, `${result.stdout ?? ''}${result.stderr ?? ''}${result.error?.message ?? ''}`);
    assert.equal(result.status, 0, `obrc failed: ${output}\n${result.stderr || result.error?.message || result.stdout}`);
  }
  const lib = path.join(out, path.basename(library));
  const exe = path.join(out, path.basename(service));
  compile(lib, [path.join(fixtures, 'vstage.obr'), '-shared']);
  compile(exe, [path.join(fixtures, 'service.obr'), path.join(p.lib, 'obr/text/num.obr')]);
  const verifiedLibrary = image(lib, 'library');
  const verifiedService = image(exe, 'exec');
  const inputs = ['obr.input', 'obr.input.layout'];
  assert.deepEqual([...verifiedService.parsed.zbin.dependencies].sort(), [...inputs, 'vstage']);
  assert.ok(verifiedService.parsed.zbin.imports.some(s => s.moduleName === 'vstage' && s.name === 'vstageStartup'),
    'ordinary Obr service must import the function actually used from vstage');
  const libraries = inputs.map(name => {
    const output = path.join(out, `${name}.zdll`);
    compile(output, [path.join(p.lib, ...name.split('.')) + '.obr', '-shared', '-module-name', name]);
    return { name, image: image(output, 'library').bytes };
  });
  assert.throws(() => inspectImageBytes(verifiedService.bytes, { role: 'exec', libraries }), /ZBIN_MISSING_DEPENDENCY/u);
  libraries.push({ name: 'vstage', image: verifiedLibrary.bytes });
  inspectImageBytes(verifiedService.bytes, { role: 'exec', libraries });
  report.fixtures = { [service]: verifiedService.summary, [library]: verifiedLibrary.summary };
  assert.throws(() => image(lib, 'exec'), /expected exec kind=1/u);
  console.log('PASS fresh Obr fixture and dynamic ZBIN dependency (compile and link only)');
  return { lib, exe };
}

async function waitForReceipt(round, root, pid, input, grid) {
  const file = path.join(root, `tmp/v-${round}.ok`);
  const expected = `${round} ${pid}\n`;
  const until = Date.now() + 20000;
  do {
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === expected) {
      assert.equal(fs.readFileSync(path.join(root, `tmp/v-${round}.txt`), 'utf8'), `${input}\n`);
      return;
    }
    const state = await grid();
    assert.ok(!state?.lines.some(line => line.startsWith('V FAIL ')), state?.text);
    await delay(80);
  } while (Date.now() < until);
  assert.fail(`round ${round}: no guest readback receipt ${JSON.stringify(expected)} at ${file}`);
}

// Only this supervision test inspects the console's published ownership. An
// application behind a PTY does not own the console or the physical input.
async function consoleOwnership() {
  const url = performance.getEntriesByType('resource').find(r => r.name.includes('/Motherboard/Bootstrap/Motherboard.ts'))?.name;
  if (!url) throw new Error('missing machine observer');
  const page = (await import(url)).ZerOS.Hardware.Motherboard.Motherboard;
  const layout = (await import(new URL('../../Machine/MachineLayout.generated.ts', url))).ZerOS.Hardware.Machine;
  const perByte = layout.BitsPerByte;
  const wordBytes = 8;
  const arenaStart = layout.ConsoleArenaOriginBits / perByte;
  const arenaEnd = layout.ConsoleArenaEndBits / perByte;
  const inArena = (at, length) => Number.isSafeInteger(at) && at % wordBytes === 0
    && Number.isSafeInteger(length) && length > 0 && at >= arenaStart && length <= arenaEnd - at;
  const words = async (byteAddress, count) => {
    const length = count * wordBytes;
    const bytes = await page.ReadKernel(byteAddress * perByte, length);
    if (bytes.byteLength !== length) throw new Error('short console observation read');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return Array.from({length: count}, (_, i) => Number(view.getBigUint64(i * wordBytes, true)));
  };
  const [dir, slots] = await words(layout.SupervisorOriginBits / perByte + 1680, 2);
  if (!inArena(dir, slots * wordBytes)) throw new Error('console directory unpublished or outside console arena');
  const [base] = await words(dir, 1);
  if (!inArena(base, layout.ConsoleHeaderBits / perByte) || (await words(base, 1))[0] !== 0x434f4e31) {
    throw new Error('console header unpublished or invalid');
  }
  const [foreground, owner] = await words(base + 88, 2);
  return {foreground, owner};
}

async function runBrowser(built, source) {
  const { stage, withBrowser } = await import('./terminal-browser.mjs');
  const { seedVolumeMeta } = await import('../ZerOS-PRO/Hardware/Nas/Server/provision.mjs');
  const cases = [['keyboard', true], ['without-keyboard', false]];
  for (const name of ['obr.input', 'obr.input.layout']) {
    assert.equal(source.entries[`lib/${name}.zdll`]?.kind, 2, `missing installed input library: ${name}`);
  }
  let roms;
  const keys = async (key, value) => {
    for (const c of value) await key(c, /[a-z]/u.test(c) ? `Key${c.toUpperCase()}` : `Digit${c}`);
  };
  const readyPid = (lines, round) => Number(lines.find(line => new RegExp(`^V READY ${round} [1-9]\\d*$`, 'u').test(line))?.split(' ').at(-1));
  function ready(round) {
    return ({ lines, text }) => {
      assert.ok(!lines.some(line => line.startsWith('V FAIL ')), text);
      return readyPid(lines, round) > 0;
    };
  }
  for (const [name, enabled] of cases) {
    const workspace = path.join(work, name);
    fs.mkdirSync(workspace);
    const root = stage({ workspace, etc: ['os-release', 'terminal.conf', 'rc', 'environment'] });
    const staged = validateRoot(root, name);
    assert.deepEqual(staged, source, 'product source changed after preflight');
    fs.copyFileSync(built.exe, path.join(root, service), fs.constants.COPYFILE_EXCL);
    fs.copyFileSync(built.lib, path.join(root, library), fs.constants.COPYFILE_EXCL);
    assert.deepEqual(image(path.join(root, service), 'exec').summary, report.fixtures[service]);
    assert.deepEqual(image(path.join(root, library), 'library').summary, report.fixtures[library]);
    fs.copyFileSync(path.join(fixtures, 'init.conf'), path.join(root, 'etc/init.conf'), fs.constants.COPYFILE_EXCL);
    fs.writeFileSync(path.join(root, 'etc/passwd'), 'root:0:0:/home/root:/bin/zbin-system\nvfixture:42001:42002:/home/vfixture:/bin/zbin-system\n');
    fs.writeFileSync(path.join(root, 'etc/group'), 'root:x:0:root\nvfixture:x:42002:vfixture\n');
    fs.writeFileSync(path.join(root, 'etc/shadow'), 'root:!\nvfixture:!\n');
    fs.mkdirSync(path.join(root, 'home/vfixture'));
    seedVolumeMeta(root);
    if (!enabled) {
      const { names, keyboard } = staged.drivers;
      const retained = names.filter(entry => !keyboard.includes(entry));
      fs.writeFileSync(path.join(root, 'drivers/drivers.index'), retained.length ? `${retained.join('\n')}\n` : '');
    }
    await withBrowser(async ({ initial, rawKey: key, wait, grid, evaluate }) => {
      const ownership = () => evaluate(`(${consoleOwnership})()`);
      const first = readyPid(initial.lines, 1);
      assert.deepEqual(await ownership(), { foreground:first, owner:first }, 'service must own the foreground');
      staged.firstPid = first;
      await keys(key, 'q7z');
      await delay(250);
      assert.ok(!fs.existsSync(path.join(root, 'tmp/v-1.txt')), 'guest committed input before Enter');
      await key('Enter', 'Enter');
      if (!enabled) {
        const until = Date.now() + 5000;
        do {
          assert.ok(!fs.existsSync(path.join(root, 'tmp/v-1.txt')), 'input bypassed the registered ZKP2 driver');
          const state = await grid();
          assert.ok(state && ready(1)(state), 'control service did not stay ready with keyboard registration removed');
          await delay(80);
        } while (Date.now() < until);
        assert.deepEqual(await ownership(), { foreground:first, owner:first }, 'control service lost the foreground');
        return;
      }
      await waitForReceipt(1, root, first, 'q7z', grid);
      const restarted = await wait(ready(2));
      // ready(2) is emitted only on entry, after verifying the first receipt
      // and the new thread and module state. A reaped PID can be reused.
      const second = readyPid(restarted.lines, 2);
      assert.deepEqual(await ownership(), { foreground:second, owner:second }, 'restarted service must own the terminal');
      staged.secondPid = second;
      await keys(key, 'm3x');
      await key('Enter', 'Enter');
      await waitForReceipt(2, root, second, 'm3x', grid);
      const deadline = Date.now() + 20000;
      for (;;) {
        const { foreground, owner } = await ownership();
        if (foreground === 0 && owner === 0) break;
        assert.ok(Date.now() < deadline, `service left console owned by ${owner}, foreground ${foreground}`);
        await delay(60);
      }
    }, {
      workspace, isolatedPorts: true, software: true, boot: ready(1),
      validateFirmware(dir) {
        staged.firmware = {};
        for (const target of firmwareTargets(repo)) {
          const rom = image(path.join(dir, target.name), 'exec');
          inspectImageBytes(rom.bytes, { role: 'exec' });
          assert.equal(rom.summary.services, 0, 'boot ROM must not use user service calls');
          assert.ok(rom.summary.platform.length > 0, `${target.name}: firmware must use the hardware interface`);
          staged.firmware[target.name] = rom.summary;
        }
        assert.deepEqual(Object.keys(staged.firmware).sort(), ['Bios', 'Load', 'Logo']);
        if (roms) assert.deepEqual(staged.firmware, roms, 'ROMs changed between isolated boots');
        else roms = staged.firmware;
      },
    });
    console.log(`PASS ${name}: ${enabled ? 'physical press/release, file readback and service restart' : 'no input without registered keyboard driver'}`);
  }
}

console.log(`zbin-system evidence: ${work}`);
try {
  if (options[0] === '--compile-only') {
    buildFixtures();
    report.status = 'compile-only passed';
  } else {
    const source = validateRoot(p.root, 'preflight');
    console.log(`PASS product preflight: ${Object.keys(source.entries).length} ZBIN images; keyboard=${source.drivers.keyboard.join(', ')}`);
    if (options[0] === '--preflight-only') report.status = 'preflight-only passed';
    else {
      await runBrowser(buildFixtures(), source);
      report.status = 'end-to-end passed';
    }
  }
} catch (error) {
  report.error = error.message;
  throw error;
} finally {
  fs.writeFileSync(path.join(work, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
}
