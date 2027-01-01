import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

export const repo = fileURLToPath(new URL('../../', import.meta.url));
const root = path.join(repo, 'ZerOS-PRO');
export const bin = path.join(root, 'Resource/Bin');
export const sys = path.join(root, 'Kernel/Sys');
const compiler = path.resolve(process.env.OBRC || path.join(repo, 'Compiler/ObrCompiler', process.platform === 'win32' ? 'obrc.exe' : 'obrc'));
export const work = fs.mkdtempSync(path.join(os.tmpdir(), 'kabi-auth-'));
const includes = [path.join(repo, 'Compiler/ObrCompiler/lib'), path.join(bin, 'lib'),
  ...['Hardware/Memory', 'Hardware/Motherboard', 'Kernel/Sys', 'Kernel/Proc', 'Kernel/Fs',
    'Kernel/Fs/vfs', 'Kernel/Sched', 'Kernel/Arch', 'Kernel/Drv', 'Kernel/Mm', 'Kernel/Obj', 'Kernel/Exec'].map(x => path.join(root, x))];
export function compile(name, ...args) {
  const result = spawnSync(compiler, [...args, ...includes.flatMap(x => ['-I', x]), '-o', name],
    { cwd: work, encoding: 'utf8', timeout: 120000 });
  assert.equal(result.status, 0, `${name}: ${result.error ?? ''} ${result.stderr}`);
  return fs.readFileSync(path.join(work, name));
}
const { outputFiles } = await build({ entryPoints: [path.join(root, 'Hardware/Cpu/Native/ZbinRuntime.ts')],
  bundle: true, write: false, format: 'esm', platform: 'node', target: 'es2022' });
const { ZerOS } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
export const { ZbinRuntime } = ZerOS.Hardware.Cpu;
export function words(...values) {
  const b = Buffer.alloc(values.length * 8);
  values.forEach((v, i) => b.writeBigUInt64LE(BigInt(v), 8 * i));
  return b;
}
export const text = s => Buffer.concat([words(Buffer.byteLength(s)), Buffer.from(s)]);
export const unpack = b => Array.from({ length: b.length / 8 }, (_, i) => Buffer.from(b).readBigUInt64LE(i * 8));
