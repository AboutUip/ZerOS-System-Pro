import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { withRustWire } from './fixtures/netlib-rust-wire.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
function words(...items) {
  const data = Buffer.alloc(items.length * 8);
  items.forEach((n, i) => data.writeBigUInt64LE(BigInt(n), i * 8));
  return data;
}

test('motherboard NIC lease: virtual attach, bidirectional Rust frames, cancellation and reuse', async () => {
  const work = fs.mkdtempSync(path.join(repo, 'Toolchain/fixtures/nic-board-'));
  try {
    const entry = path.join(work, 'slot.mjs');
    await build({ stdin: { contents: `
      export { ZerOS as Board } from './Motherboard/Slot/Expansion/ExpansionPort';
      export { ZerOS as Active } from './Nic/ActiveProvider/Provider';
      export { ZerOS as Runtime } from './Nic/Bootstrap/NicRuntime';
      export { ZerOS as Config } from './Nic/Config/NicConfig';`, resolveDir: path.join(repo, 'ZerOS-PRO/Hardware') },
      bundle: true, platform: 'node', format: 'esm', outfile: entry });
    const { Board, Active, Runtime, Config } = await import(pathToFileURL(entry));
    const slot = Board.Hardware.Motherboard.Slot;
    const nic = Config.Hardware.Nic.NicConfig.OfficialPort;
    assert.equal(nic, 1);
    slot.Bind(nic, Active.Hardware.Nic.ActiveNicProvider);
    slot.Load(nic);
    slot.Boot(nic);
    assert.equal(slot.State(nic), 2);
    await withRustWire(repo, work, async (open, port) => {
      Runtime.Hardware.Nic.setNicServiceUrl(`ws://127.0.0.1:${port}/nic2`);
      const peer = await open(2n);
      assert.equal((await peer.link()).status, 0);
      const control = async (command, generation) => Buffer.from(await slot.Exchange(nic, 0,
        words(generation * 256 + command))).readBigUInt64LE();
      const submit = (generation, data) => slot.Offer(nic, Buffer.concat([words(generation), data]), 1);
      async function transaction(generation, data) {
        assert.equal((await submit(generation, data)).status, 0);
        const end = performance.now() + 3000;
        let size;
        while ((size = await control(5, generation)) === 0n) {
          assert.ok(performance.now() < end, 'NIC reply deadline');
          await delay(2);
        }
        const reply = await slot.Carry(nic, 2147483648, generation, Number(size));
        assert.equal(reply.status, 0);
        assert.equal(BigInt(reply.bytes.length), size);
        return Buffer.from(reply.bytes);
      }
      const attach = Buffer.concat([words(256, 1, 1), Buffer.from('virtual')]);
      try {
        assert.deepEqual((await transaction(1, attach)).subarray(0, 32), words(0, 2, 1, 1));
        const frame = Buffer.alloc(1514, 42);
        frame.fill(255, 0, 6);
        frame[6] = 2;
        const tx = Buffer.concat([words(5, 1, frame.length + 8, frame.length), frame]);
        assert.deepEqual(await transaction(1, tx), words(0, 1));
        const got = await peer.receiveQueue(1, 8192, 500);
        assert.equal(got.status, 0);
        assert.deepEqual(Buffer.from(got.frames[0]), frame);
        frame[11]++;
        const [rx, sent] = await Promise.all([
          transaction(1, words(6, 1, 65560, 1000)), peer.sendFramesQueue(1, [frame]),
        ]);
        assert.equal(sent.status, 0);
        assert.deepEqual(rx, Buffer.concat([words(0, 1522, 1514), frame]));
        assert.equal((await submit(1, words(6, 1, 65560, 60000))).status, 0);
        await control(4, 1);
        assert.deepEqual((await transaction(2, attach)).subarray(0, 32), words(0, 2, 1, 1));
        assert.equal(await control(5, 1), 0n);
      } finally {
        await control(4, 1);
        await control(4, 2);
      }
    });
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});
