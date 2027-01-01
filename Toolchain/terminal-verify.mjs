// Validate the exact executable/library/driver closure before browser acceptance.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { guestTargets, paths } from './Build/Plan.mjs';
import { inspectImageBytes } from './image-contract-host.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
const sourceRoot = paths(repo).root;
const bootAndApps = [
  'kernel', 'os/sh', 'app/term', 'app/ime', 'app/vim', 'app/pi',
  'bin/login', 'bin/sh', 'bin/id', 'bin/ps', 'bin/cat', 'bin/echo', 'bin/grep', 'bin/sleep', 'bin/sort', 'bin/tee', 'bin/df', 'bin/ls', 'bin/rmdir',
  'bin/syslog', 'bin/who', 'bin/top',
  'bin/file', 'bin/nm', 'bin/strip',
  'bin/lscpu', 'bin/display', 'bin/mount', 'bin/umount',
];
const requiredModules = ['obr.text.line', 'obr.input', 'obr.input.layout', 'obr.term.key', 'obr.keymap', 'obr.clipboard', 'obr.ime'];
const mandatoryDrivers = ['drivers/kbd', 'drivers/mouse'];

// Catalog order is the full-run order. A selection uses the same
// scripts and report checks, with a fresh workspace for each browser suite.
const terminalSuites = [
  { name:'terminal-e2e', key:'result' },
  { name:'terminal-cursor', key:'cursor' },
  { name:'vim-parity', key:'parity', mode:'reference' },
  { name:'terminal-stress', key:'stress' },
  { name:'terminal-login', key:'login' },
  { name:'terminal-root', key:'root-login', mode:'fresh' },
  { name:'ime-browser', key:'ime', report:'ime-browser-result', mode:'fresh' },
  { name:'managed-browser', key:'managed', report:'managed-results', mode:'fresh' },
  { name:'query-browser', key:'queries', report:'query-results', mode:'fresh' },
  { name:'terminal-bundle', key:'bundle', bundle:true },
  { name:'terminal-bundle-login', key:'bundle-login', bundle:true, mode:'self-staged' },
  { name:'terminal-commands', key:'commands', bundle:true, mode:'fresh' },
];

export function terminalSelection(args) {
  const options = new Set();
  const names = new Set();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--only' || arg.startsWith('--only=')) {
      const name = arg === '--only' ? args[++i] : arg.slice('--only='.length);
      if (!name || name.startsWith('-')) throw new Error('--only requires a suite name; use --list');
      if (!terminalSuites.some(suite => suite.name === name)) throw new Error(`unknown terminal suite: ${name}; use --list`);
      names.add(name);
    } else if (['--installed', '--bundle', '--list', '--help', '--dry-run', '--preflight-only'].includes(arg)) {
      options.add(arg);
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  const selected = names.size > 0;
  const suites = terminalSuites.filter(suite => selected ? names.has(suite.name) : !suite.bundle || options.has('--bundle'));
  return {
    options, selected, suites,
    report: selected ? 'selection.json' : 'acceptance.json',
    progress: selected ? 'selection-progress.json' : 'verification-progress.json',
  };
}

export function terminalSuiteRun(suite, selected) {
  const mode = suite.mode ?? (selected ? 'fresh' : 'prepared');
  return {
    args: mode === 'reference' ? [] : [mode === 'prepared' ? '--prepared' : '--installed'],
    separate: mode === 'fresh' || (selected && mode === 'self-staged'),
    verifyStagedRoot: mode === 'fresh',
    reference: mode === 'reference',
    imageSource: mode === 'fresh' || mode === 'self-staged',
    report: `${suite.report ?? suite.key}.json`,
  };
}

export function terminalTargets() {
  const targets = guestTargets(repo).filter(target => target.output);
  const seeds = [...bootAndApps, ...requiredModules.map(name => `lib/${name}`), ...mandatoryDrivers];
  const byId = new Map(targets.map(target => [target.id, target]));
  for (const id of seeds) assert.ok(byId.get(id), `missing terminal acceptance target ${id}`);
  // Compile the available libraries and registered drivers too; the exact used
  // set is checked from the staged image imports and driver index below.
  const build = targets.filter(target => seeds.includes(target.id) || target.kind === 2 || target.driverMeta);
  return { build, seeds: seeds.map(id => byId.get(id)) };
}

export function verifyTerminalImages(root) {
  const { seeds } = terminalTargets();
  const files = new Map();
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  function read(relative) {
    const full = path.join(root, relative);
    assert.ok(fs.lstatSync(full).isFile(), `expected regular file ${relative}`);
    return fs.readFileSync(full);
  }
  function visit(relative, kind) {
    const visited = files.get(relative);
    if (visited) {
      assert.equal(visited.kind, kind, `${relative}: inconsistent roles`);
      return visited;
    }
    const bytes = read(relative);
    const image = inspectImageBytes(bytes);
    assert.equal(image.format, 'ZBIN', relative);
    assert.equal(image.kind, kind, relative);
    assert.ok(image.loadable, `${relative}: image is not loadable`);
    const record = { kind, sha256: hash(bytes), symbols: new Set(image.zbin.exports.map(symbol => symbol.name)) };
    files.set(relative, record);
    for (const { moduleName, name } of image.zbin.imports) {
      assert.match(moduleName, /^[A-Za-z_][\w.-]*$/u, `${relative}: invalid module ${moduleName}`);
      const dependency = visit(`lib/${moduleName}.zdll`, 2);
      assert.ok(dependency.symbols.has(name), `${relative}: unresolved import ${moduleName}:${name}`);
    }
    return record;
  }
  const local = file => path.relative(sourceRoot, file).split(path.sep).join('/');
  for (const target of seeds) {
    const result = visit(local(target.output), target.kind);
    for (const alias of target.aliases ?? []) {
      assert.equal(visit(local(alias), target.kind).sha256, result.sha256, `${local(alias)} differs from ${target.id}`);
    }
  }
  const driverIndex = 'drivers/drivers.index';
  const index = read(driverIndex);
  const descriptors = index.toString('utf8').split(/\r?\n/u).filter(Boolean);
  assert.equal(new Set(descriptors).size, descriptors.length, 'duplicate driver registration');
  for (const name of descriptors) {
    assert.match(name, /^[\w.-]+\.zo\.drvmeta$/u);
    const relative = `drivers/${name}`;
    const descriptor = read(relative);
    assert.match(descriptor.toString('utf8'), /^abi 2\r?$/mu, relative);
    visit(relative.slice(0, -'.drvmeta'.length), 3);
    files.set(relative, { sha256: hash(descriptor) });
  }
  for (const [id, className, protocol] of [['drivers/kbd', 'input.keyboard', 'ZKP2'], ['drivers/mouse', 'input.pointer', 'ZPP2']]) {
    const descriptor = `${id}.zo.drvmeta`;
    assert.ok(files.has(descriptor), `${id}: missing from drivers.index`);
    const matches = read(descriptor).toString('utf8').split(/\r?\n/u).filter(line => line.startsWith('match '));
    assert.ok(matches.some(line => {
      const fields = line.split(/\s+/u);
      return fields.includes(`class=${className}`) && fields.includes(`protocol=${protocol}`);
    }), `${id}: no ${className}/${protocol} driver match`);
  }
  for (const name of ['term', 'vim', 'ime']) {
    assert.equal(files.get(`bin/${name}`)?.sha256, files.get(`app/${name}`)?.sha256, `${name}: missing or mismatched ABI entry alias`);
    assert.ok(files.has(`bin/${name}`), `required executable alias bin/${name} missing from the build plan`);
  }
  files.set(driverIndex, { sha256: hash(index) });
  return Object.fromEntries([...files].sort(([a], [b]) => a.localeCompare(b)).map(([file, data]) => [file, data.sha256]));
}

export function buildTerminalImages(compile) {
  compile(terminalTargets().build.map(target => target.id));
}

async function main() {
  const plan = terminalSelection(process.argv.slice(2));
  const { options, selected, suites } = plan;
  const scope = suites.map(suite => suite.name).join(', ');
  if (options.has('--list')) {
    for (const suite of terminalSuites) console.log(suite.name);
    return;
  }
  if (['--help', '--dry-run', '--preflight-only'].some(flag => options.has(flag))) {
    console.log('Usage: node terminal-verify.mjs [--installed] [--bundle] [--list | --dry-run | --preflight-only] [--only <name> ...]');
    console.log('--bundle adds the two bundle suites to the full run; --only (or --only=<name>) runs exactly the selected suites.');
    console.log(`Planned suites (${suites.length}): ${scope}`);
    const { build } = terminalTargets();
    for (const { id, kind, sources, output } of build) {
      for (const source of sources) assert.ok(fs.existsSync(source), `${id}: missing ${source}`);
      console.log(`${kind} ${id} → ${path.relative(sourceRoot, output)}`);
    }
    return;
  }
  const installed = options.has('--installed');
  if (suites.some(suite => suite.bundle)) assert.ok(fs.existsSync(path.join(here,'Dist/index.html')), 'run npm run build first');
  console.log(`Running ${selected ? 'selected' : 'full'} terminal suites (${suites.length}): ${scope}`);
  if (selected) {
    const { isolatedGuestRoot } = await import('./i1-guest-root.mjs');
    isolatedGuestRoot(repo);
    const temp = process.env.ZEROS_DEV_ROOT ? path.resolve(process.env.ZEROS_DEV_ROOT) : os.tmpdir();
    const location = path.relative(sourceRoot, temp);
    assert.ok(path.isAbsolute(location) || location === '..' || location.startsWith(`..${path.sep}`), 'selection output must be outside the input volume');
    fs.mkdirSync(temp, {recursive:true});
    process.env.ZEROS_DEV_ROOT = fs.mkdtempSync(path.join(temp, 'terminal-selection-'));
    console.log(`Selection output: ${process.env.ZEROS_DEV_ROOT}`);
  }
  const { compile, root:stagedRoot, stage, work, assertIsolated } = await import('./terminal-browser.mjs');
  // Selected children already create their own disposable volumes. An installed
  // selection needs no second copy of the whole guest just to pass it along.
  const useSource = selected && installed;
  if (useSource) fs.mkdirSync(work, {recursive:true});
  else stage();
  const root = useSource ? sourceRoot : stagedRoot;
  const report = path.join(work, plan.report);
  if (!selected) fs.rmSync(report, {force:true});
  if (!installed) buildTerminalImages(compile);
  const sha256 = verifyTerminalImages(root);
  if (installed && !useSource) assert.deepEqual(sha256, verifyTerminalImages(sourceRoot));
  const progress = path.join(work, plan.progress);
  const result = { date:new Date().toISOString(), installed, sha256, suites:[],
    ...(selected ? { scope:'selection', selectedSuites:suites.map(suite => suite.name) } : {}) };
  const saveProgress = () => fs.writeFileSync(progress, JSON.stringify(result, null, 2) + '\n');
  for (const suite of suites) {
    const { name:test, key:filename } = suite;
    const run = terminalSuiteRun(suite, selected);
    const { args, separate, reference } = run;
    const isolated = separate ? fs.mkdtempSync(path.join(path.dirname(work), `${test}-`)) : null;
    const directory = separate ? path.join(isolated, 'Debug/terminal') : work;
    // The self-staged bundle login writes its report to work but stages its
    // guest separately; no normal stage() call creates this report directory.
    if (separate && !run.verifyStagedRoot) fs.mkdirSync(directory, {recursive:true});
    const target = path.join(directory, run.report);
    fs.rmSync(target, {force:true});
    const trace = {test, args, started:new Date().toISOString(), status:null};
    result.suites.push(trace);
    saveProgress();
    const started = performance.now();
    const child = spawnSync(process.execPath, [path.join(here, test + '.test.mjs'), ...args], {
      windowsHide:true,stdio:'inherit',env:{...process.env,ZEROS_TERMINAL_LOCK_OWNER:String(process.pid),
        ...(reference ? { ZEROS_VIM_PARITY_REPORT:target, ZEROS_VIM_IMAGE_ROOT:root } : {}),
        ...(run.imageSource ? { ZEROS_GUEST_ROOT:root } : {}),
        ...(separate ? { ZEROS_DEV_ROOT:isolated } : {})},
    });
    trace.elapsedMs = performance.now() - started;
    trace.status = child.status;
    trace.signal = child.signal;
    saveProgress();
    if (child.error) throw child.error;
    assert.equal(child.status,0,`${test} failed`);
    assert.deepEqual(verifyTerminalImages(root),sha256,`guest image changed during ${test}`);
    if (run.verifyStagedRoot) assert.deepEqual(verifyTerminalImages(path.join(directory,'Root')),sha256);
    const data = JSON.parse(fs.readFileSync(target,'utf8'));
    if (test === 'terminal-stress') assert.equal(data.phaseOne.passed, true);
    if (test === 'query-browser') assert.equal(data.completed, true);
    if (test === 'managed-browser') {
      assert.equal(data.completed, true);
      assert.deepEqual(data.status, {job:0, save:0, read:0});
    }
    result[filename] = reference ? {ref:data.ref.trim(),passed:data.results.filter(t=>t.ok).length,total:data.results.length} : data;
    saveProgress();
    if (selected && run.verifyStagedRoot) {
      fs.rmSync(assertIsolated(directory), {recursive:true, force:true, maxRetries:5});
    }
  }
  if (installed) assert.deepEqual(sha256, verifyTerminalImages(sourceRoot));
  fs.writeFileSync(report, JSON.stringify(result, null, 2) + '\n');
  if (selected) console.log(`PASS selected terminal suites (${suites.length}): ${scope}. ${report}`);
  else console.log(`PASS ${result.result.passed} interactive scenarios; ${result.parity.passed} reference cases; stress and login. ${report}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
