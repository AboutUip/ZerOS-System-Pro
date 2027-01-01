import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const repo = path.resolve(source, '../..');
const require = createRequire(path.join(repo, 'Toolchain/package.json'));
const { buildSync } = require('esbuild');
const bundle = buildSync({
  entryPoints: [path.join(repo, 'ZerOS-PRO/Hardware/Cpu/Native/ZbinRuntime.ts')],
  write: false, bundle: true, platform: 'node', target: 'es2022', format: 'cjs',
});
// A file-backed bundle keeps exception traces readable.
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'obr-ctest-'));
process.on('exit', () => fs.rmSync(cwd, { recursive: true, force: true }));
export const file = name => path.resolve(cwd, name);
export const bytes = name => fs.readFileSync(file(name));
export const write = (name, data) => fs.writeFileSync(file(name), data);
write('cpu.cjs', bundle.outputFiles[0].contents);
const { ZbinRuntime } = require(file('cpu.cjs')).ZerOS.Hardware.Cpu;

export function run(tool, args, status = 0) {
  const result = spawnSync(tool, args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  if (result.error) throw result.error;
  assert.equal(result.status, status, `${tool} ${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
  return result;
}

export function kind(name, expected) {
  const data = bytes(name);
  assert.equal(data.toString('ascii', 0, 4), 'ZBIN');
  assert.equal(data.readUInt16LE(4), 1);
  assert.equal(data.readUInt16LE(6), expected, name);
  return data;
}

export function compile(obrc, input, out, flags = []) {
  run(obrc, [input, '-I', path.join(source, 'lib'), '-I', path.join(repo, 'ZerOS-PRO/Hardware/Memory'), ...flags, '-o', out]);
  return kind(out, flags.includes('-c') ? 4 : flags.includes('-shared') ? 2 : flags.includes('-driver') ? 3 : 1);
}

export function execute(name, expected, { runtime = {}, options = {}, hooks } = {}) {
  const installed = new ZbinRuntime(runtime).loadExecutable(kind(name, 1), options);
  const sp = installed.core.getRegister(63);
  let result;
  for (let slice = 0; slice < 32; slice++) {
    result = installed.runSlice(1000000, hooks);
    if (result.kind !== 'yield') break;
  }
  assert.equal(result.kind, 'halt', `${name}: ${result.fault?.message ?? result.kind}`);
  assert.equal(BigInt.asIntN(64, installed.core.getRegister(0)), BigInt(expected), name);
  if (expected !== -1) assert.equal(installed.core.getRegister(63), sp, `${name}: unbalanced stack`);
  return installed;
}
