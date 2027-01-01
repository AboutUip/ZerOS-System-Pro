import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

export const words = (...values) => {
  const bytes = Buffer.alloc(values.length * 8);
  values.forEach((value, i) => bytes.writeBigUInt64LE(BigInt.asUintN(64, BigInt(value)), i * 8));
  return bytes;
};

export function readWords(bytes) {
  assert.equal(bytes.length % 8, 0);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Array.from({ length: bytes.length / 8 }, (_, i) => view.getBigUint64(i * 8, true));
}

export async function loadRuntime(hardware, work) {
  const { outputFiles } = await build({
    stdin: { contents: `export { ZerOS as Cpu } from './Cpu/Native/ZbinRuntime';
      export { ZerOS as Nic } from './Nic/Structure/NicWire';`, resolveDir: hardware },
    bundle: true, write: false, format: 'esm', platform: 'node', target: 'es2022',
  });
  const file = path.join(work, 'runtime.mjs');
  writeFileSync(file, outputFiles[0].contents);
  const { Cpu, Nic } = await import(pathToFileURL(file));
  return { Runtime: Cpu.Hardware.Cpu.ZbinRuntime, wire: Nic.Hardware.Nic };
}

export function startProcess(Runtime, image, { argv = [], env = {}, libraries = [], mappings = [], dispatch }) {
  const start = 0x14000000n;
  const binding = [23n, 1n, 1n];
  const args = argv.map(arg => Buffer.from(arg));
  const environment = Object.entries(env).map(([key, value]) => Buffer.from(`${key}=${value}`));
  const entries = [...args, ...environment];
  let cursor = 64 + entries.length * 16;
  const memory = Buffer.alloc(cursor + entries.reduce((sum, item) => sum + item.length, 0));
  words(args.length, args.length ? start + 64n : 0n, environment.length,
    environment.length ? start + BigInt(64 + args.length * 16) : 0n, start + 40n).copy(memory);
  words(...binding).copy(memory, 40);
  entries.forEach((item, i) => {
    words(item.length ? start + BigInt(cursor) : 0n, item.length).copy(memory, 64 + i * 16);
    item.copy(memory, cursor);
    cursor += item.length;
  });
  let lastTag = 0n;
  let pending;
  const runtime = new Runtime({ extraMappings: [{ start, memory, readable: true, writable: false, executable: false }, ...mappings],
    platform: { svc(envelope, address, core) {
      const [endpoint, epoch, queue, tag, op, object, iv, inputs, ov, outputs, deadline, reply] = readWords(envelope);
      assert.deepEqual([endpoint, epoch, queue, object, address % 8n], [...binding, 0n, 0n]);
      if (pending) assert.deepEqual(Buffer.from(envelope), pending);
      else assert.equal(tag, ++lastTag);
      const load = (at, size) => Buffer.from(core.memory.snapshotRam(at, Number(size)));
      const vectors = (at, count) => Array.from({ length: Number(count) }, (_, i) => readWords(load(at + BigInt(i * 16), 16)));
      const input = Buffer.concat(vectors(iv, inputs).map(([at, size]) => load(at, size)));
      const response = dispatch(Number(op), input, deadline, core);
      if (response === null) {
        pending = Buffer.from(envelope);
        return null;
      }
      pending = undefined;
      const status = typeof response === 'number' ? response : response.status ?? 0;
      const detail = response.detail ?? 0;
      const payload = ArrayBuffer.isView(response) ? response : Buffer.alloc(0);
      let used = 0;
      for (const [at, capacity] of vectors(ov, outputs)) {
        const part = payload.subarray(used, used + Number(capacity));
        if (part.length) core.memory.writeRange(at, BigInt(part.length), part);
        used += part.length;
      }
      assert.equal(used, payload.length, `op ${op}: reply fits output vectors`);
      core.memory.writeRange(reply, 64n, words(...binding, tag, status, used, detail, 0));
      return BigInt(status);
    } },
  });
  return runtime.loadExecutable(image, { registers: [0n, start], libraries });
}
