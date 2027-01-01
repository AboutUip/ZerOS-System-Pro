/* Run with ZEROS_GUEST_ROOT and ZEROS_FIRMWARE_DIR pointing at a disposable
   installation. Only built images are copied; ztrace provisions its own shell.
   The second boot removes automatic cleanup in a private copy of the child. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { guestTargets, resolveObrc } from './Build/Plan.mjs';
import { previewInputs, regularFile } from '../Compiler/Debugger/Tools/ztrace-preview.mjs';
import { runCaptureChild } from '../Compiler/Debugger/Tools/ztrace-child.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const { source } = previewInputs();
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dtor-lifecycle-'));
const root = path.join(work, 'Root');
const originalRoot = process.env.ZEROS_GUEST_ROOT;
const commands = ['dtorreap hold', 'dtorvictim'];

function copy(relative) {
  const file = regularFile(source, relative);
  if (!file) return;
  const dest = path.join(root, relative);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(file, dest);
}

async function replay(name, expected) {
  const out = path.join(work, name);
  const run = await runCaptureChild([path.join(repo, 'Compiler/Debugger/Tools/ztrace.mjs'),
    '--out', out, '--timeout', '45000', '--key-delay', '200',
    ...commands.flatMap(cmd => ['--command', cmd])], 210000, { stream: true });
  assert.deepEqual(run, { code: 0, killed: false });
  const capture = JSON.parse(fs.readFileSync(path.join(out, 'capture.json'), 'utf8'));
  assert.deepEqual(capture.commands.map(c => c.command), commands);
  for (const c of capture.commands) {
    assert.equal(c.completion, 'terminal-grid');
    assert.equal(c.exitCodeSource, 'shell-status');
    assert.equal(c.exitCode, expected, `${name}: ${c.command}`);
    assert.deepEqual(c.faults, []);
    assert.equal(c.status.Pending, 0);
  }
}

try {
  const targets = guestTargets(repo, { root });
  copy(path.join('drivers', 'drivers.index'));
  for (const t of targets) {
    if (!t.output || t.id === 'bin/dtorvictim' || t.id === 'bin/dtorreap') continue;
    for (const file of [t.output, ...(t.aliases ?? [])]) {
      const relative = path.relative(root, file);
      copy(relative);
      if (relative.startsWith(`drivers${path.sep}`)) copy(`${relative}.drvmeta`);
    }
  }
  for (const font of fs.readdirSync(path.join(repo, 'ZerOS-PRO/Resource/Font'))) {
    if (/\.(ttf|otf)$/i.test(font)) copy(path.join('font', font));
  }
  const build = (id, override) => {
    const t = targets.find(job => job.id === id);
    execFileSync(resolveObrc(repo), [override ?? t.sources[0], '-zbin', ...t.flags, '-o', t.output],
      { cwd: work, timeout: 90000 });
    return fs.readFileSync(t.sources[0], 'utf8');
  };
  build('bin/dtorreap');
  const child = build('bin/dtorvictim');
  process.env.ZEROS_GUEST_ROOT = root;
  await replay('production', 0);
  const mutant = path.join(work, 'dtorvictim.obr');
  assert.match(child, /@Destruct\s+deRfun cleanup/);
  fs.writeFileSync(mutant, child.replace('@Destruct', ''));
  build('bin/dtorvictim', mutant);
  await replay('missing-cleanup', 1);
  console.log('dtor lifecycle: cancellation, LIFO, default TERM, EOF and missing cleanup verified');
} finally {
  process.env.ZEROS_GUEST_ROOT = originalRoot;
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 5 });
}
