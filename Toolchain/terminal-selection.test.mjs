// Planner and CLI-only checks. The CLI subprocesses cannot load the runner.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { terminalSelection, terminalSuiteRun } from './terminal-verify.mjs';

const catalog = [
  'terminal-e2e', 'terminal-cursor', 'vim-parity', 'terminal-stress', 'terminal-login',
  'terminal-root', 'ime-browser', 'managed-browser', 'query-browser', 'terminal-bundle',
  'terminal-bundle-login', 'terminal-commands',
];
const names = plan => plan.suites.map(suite => suite.name);
const full = terminalSelection([]);
assert.deepEqual(names(full), catalog.slice(0, 9));
assert.equal(full.selected, false);
assert.equal(full.report, 'acceptance.json');
assert.equal(full.progress, 'verification-progress.json');
assert.deepEqual(names(terminalSelection(['--bundle'])), catalog);
assert.deepEqual(full.suites.map(suite => terminalSuiteRun(suite, false).args), [
  ['--prepared'], ['--prepared'], [], ['--prepared'], ['--prepared'],
  ['--installed'], ['--installed'], ['--installed'], ['--installed'],
]);

const combined = terminalSelection(['--only=query-browser', '--only', 'terminal-login', '--only=terminal-login']);
assert.deepEqual(names(combined), ['terminal-login', 'query-browser']);
assert.equal(combined.selected, true);
assert.equal(combined.report, 'selection.json');
assert.equal(combined.progress, 'selection-progress.json');
assert.equal(terminalSelection(catalog.map(name => `--only=${name}`)).selected, true);

for (const name of catalog) {
  const plan = terminalSelection(['--bundle', '--only', name]);
  assert.deepEqual(names(plan), [name], `${name} must run independently`);
  const run = terminalSuiteRun(plan.suites[0], plan.selected);
  if (name === 'vim-parity') {
    assert.equal(run.reference, true);
    assert.deepEqual(run.args, []);
  } else {
    assert.deepEqual(run.args, ['--installed'], `${name} must not reuse another suite's prepared guest`);
    assert.equal(run.separate, true);
    assert.equal(run.imageSource, true);
    assert.equal(run.verifyStagedRoot, name !== 'terminal-bundle-login');
  }
}
assert.equal(terminalSuiteRun(combined.suites[1], true).report, 'query-results.json');

const entry = fileURLToPath(new URL('./terminal-verify.mjs', import.meta.url));
const guard = `import { registerHooks } from 'node:module';
registerHooks({ resolve(specifier, context, next) {
  if (specifier.endsWith('/terminal-browser.mjs')) throw new Error('terminal runner must not be loaded');
  return next(specifier, context);
} });`;
function cli(...args) {
  const result = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(guard)}`, entry, ...args], {
    encoding:'utf8', windowsHide:true, timeout:10000,
    // A file cannot serve as a staging directory or guest root.
    env:{ ...process.env, ZEROS_DEV_ROOT:entry, ZEROS_GUEST_ROOT:entry },
  });
  assert.ifError(result.error);
  assert.doesNotMatch(result.stderr, /terminal runner must not be loaded/u);
  return result;
}

const listing = cli('--list');
assert.equal(listing.status, 0, listing.stderr);
assert.deepEqual(listing.stdout.trim().split(/\r?\n/u), catalog);
for (const option of ['--help', '--dry-run', '--preflight-only']) {
  const preview = cli(option, '--only=terminal-bundle-login');
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /^Planned suites \(1\): terminal-bundle-login$/mu);
  assert.doesNotMatch(preview.stdout, /Running|Selection output:/u);
}
for (const [args, error] of [
  [['--only'], /--only requires a suite name/u],
  [['--only='], /--only requires a suite name/u],
  [['--list', '--only', '--installed'], /--only requires a suite name/u],
  [['--help', '--only', 'login'], /unknown terminal suite: login/u],
  [['--only=terminal-login', '--typo'], /unknown option: --typo/u],
  [['terminal-login'], /unknown option: terminal-login/u],
]) {
  const invalid = cli(...args);
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, '');
  assert.match(invalid.stderr, error);
}
console.log('PASS terminal selection: catalog, exact suite plans, isolated reports, previews and option errors');
