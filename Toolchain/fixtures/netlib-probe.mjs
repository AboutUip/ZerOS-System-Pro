import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { compileNetlib, compileSources, defaultCaBundle, loadTlsFixture, runGuestScenario } from '../curl-harness.mjs';

export const probeBase = 0x30000000n;
export const newProbeMemory = () => Buffer.alloc(256 * 1024);
export const readI64 = (memory, address) => memory.readBigInt64LE(Number(address - probeBase));
export const writeI64 = (memory, address, value) => memory.writeBigInt64LE(BigInt(value), Number(address - probeBase));
export const readBytes = (memory, address, count) => memory.subarray(Number(address - probeBase), Number(address - probeBase) + count);
export const writeBytes = (memory, address, bytes) => Buffer.from(bytes).copy(memory, Number(address - probeBase));
export const netlibTlsIdentity = loadTlsFixture('valid');
export const netlibTlsFiles = { '/netlib-ca.pem': defaultCaBundle() };

export function compileProbe(source, work, staticSources) {
  const file = path.join(work, 'probe.obr');
  writeFileSync(file, source);
  const bytes = readFileSync(compileSources([file, ...(staticSources ?? [])], path.join(work, 'probe.zbin'),
    { flags: ['--heap-bytes', '16777216'] }));
  return { bytes, libraries: staticSources ? [] : [compileNetlib(work)] };
}

export async function runProbe(image, memory, options) {
  const result = await runGuestScenario(image, { ...options,
    mappings: [{ start: probeBase, memory, readable: true, writable: true, executable: false }],
  });
  assert.equal(result.status, 0, `${options.name}: ${result.stderrText}`);
  return result;
}
