import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { resolveObrc } from './Build/Plan.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const temp = path.join(os.tmpdir(), 'opencode');
const work = fs.mkdtempSync(path.join(fs.existsSync(temp) ? temp : os.tmpdir(), 'zeros-json-sse-'));
const compiler = resolveObrc(repo);
const output = path.join(work, 'json-sse.zbin');
const args = [path.join(repo, 'Toolchain/fixtures/json-sse.obr'), ...[
  'Compiler/ObrCompiler/lib', 'ZerOS-PRO/Hardware/Memory', 'ZerOS-PRO/Hardware/Motherboard',
].flatMap(dir => ['-I', path.join(repo, dir)]), '-o', output];
const built = spawnSync(compiler, args, { cwd: work, encoding: 'utf8', windowsHide: true, timeout: 120000 });
fs.writeFileSync(path.join(work, 'build.log'), JSON.stringify({ compiler, args, status: built.status }) + '\n'
  + `${built.stdout ?? ''}${built.stderr ?? ''}${built.error?.message ?? ''}`);
assert.equal(built.status, 0, built.stderr || built.error?.message);
const bytes = fs.readFileSync(output);
assert.equal(bytes.toString('ascii', 0, 4), 'ZBIN');

const { outputFiles } = await build({ entryPoints: [path.join(repo, 'ZerOS-PRO/Hardware/Cpu/Native/ZbinRuntime.ts')],
  bundle: true, write: false, format: 'esm', platform: 'node', target: 'es2022' });
const { ZerOS } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
const { core } = new ZerOS.Hardware.Cpu.ZbinRuntime().loadExecutable(bytes);
let result;
for (let slice = 0; slice < 128; slice++) {
  result = core.runSlice(1_000_000);
  if (result.kind !== 'yield' && result.kind !== 'limit') break;
}
assert.equal(result.kind, 'halt', result.fault?.message);
assert.equal(core.getRegister(0), 0n, `JSON/SSE fixture assertion ${core.getRegister(0)}`);
console.log(`PASS JSON/SSE on ZCP3: byte addresses, interleaving, strict and replacement UTF-8, FIFO and EOF: ${work}`);
