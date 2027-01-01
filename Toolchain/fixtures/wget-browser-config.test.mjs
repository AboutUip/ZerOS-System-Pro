import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { repo } from '../curl-harness.mjs';
import { runProcessFixture } from './nic-stream.mjs';
import { checkGuestConfig, compileConfigProbe } from './wget-browser-config.mjs';

test('configuration ZBIN reports the failing operation and its original status', () => {
  const folder = fs.mkdtempSync(path.join(repo, 'Toolchain/fixtures/wget-browser-config-test-'));
  try {
    const image = fs.readFileSync(compileConfigProbe(folder));
    const valid = Buffer.from('wire=virtual\nmac=02:00:00:00:00:01\nip=dhcp\n');
    for (const scenario of [
      { code: 0, stage: 0 },
      { open: 31, code: -13, stage: 1 },
      { open: 3, code: -1, stage: 1 },
      { read: 14, close: 24, code: -5, stage: 2 },
      { data: Buffer.alloc(4096), code: -7, stage: 2 },
      { close: 24, code: -9, stage: 3 },
      { data: Buffer.from('ip=invalid\n'), code: -7, stage: 4 },
      { open: 10, code: -2, stage: 5 },
      { data: Buffer.from('wire=loopback\nip=dhcp\n'), code: 0, stage: 6 },
    ]) {
      const operations = [];
      const output = [];
      const stage = runProcessFixture(image, (op, input, words) => {
        operations.push(op);
        switch (op) {
          case 5:
            assert.deepEqual(input, Buffer.concat([words(1, 17), Buffer.from('/etc/network.conf')]));
            return scenario.open ?? words(3);
          case 7: {
            assert.deepEqual(input, words(3, 4096));
            const data = scenario.data ?? valid;
            return scenario.read ?? Buffer.concat([words(data.length), data]);
          }
          case 6:
            assert.deepEqual(input, words(3));
            return scenario.close ?? 0;
          case 8:
            assert.equal(input.readBigUInt64LE(), 1n);
            output.push(input.subarray(16));
            return words(input.length - 16);
          case 4: return 0;
          default: assert.fail(`unexpected guest operation ${op}`);
        }
      }, []);
      assert.equal(stage, scenario.stage);
      assert.equal(Buffer.concat(output).toString(), `${scenario.stage} ${scenario.code}\n`);
      assert.deepEqual(operations.filter(op => op !== 8), scenario.open ? [5, 4] : [5, 7, 6, 4]);
    }
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('browser configuration check records cat exit and rejects arbitrary probe output', async () => {
  for (const output of ['1 -13', '1 -13\nprivate']) {
    const commands = [];
    const results = [{ status: 1 }, { status: 0 }, { status: 1, output }];
    const report = await checkGuestConfig({
      async start(command, options) {
        commands.push([command, options]);
        return { finish: async () => results.shift() };
      },
    }, '/temp/test/fixture');
    assert.deepEqual(commands[0], ['cat /etc/network.conf > /dev/null 2>&1', { capture: false, track: false }]);
    assert.equal(report.catExit, 1);
    assert.equal(report.probeExit, 1);
    assert.equal(report.stage, output === '1 -13' ? 1 : undefined);
    assert.equal(report.code, output === '1 -13' ? -13 : undefined);
    assert.doesNotMatch(JSON.stringify(report), /private/);
  }
});
