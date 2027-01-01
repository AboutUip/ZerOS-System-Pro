import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { gnuReference, guestTree } from './gnu-reference.mjs';
import { guestCommands } from './gnu-zbin.mjs';

function summarize(buffer) {
  return JSON.stringify(buffer.subarray(0, 180).toString('latin1')) + (buffer.length > 180 ? '…' : '') + ` (${buffer.length} bytes)`;
}

export function equalBytes(actual, expected, channel) {
  expected = Buffer.from(expected);
  if (!actual.equals(expected)) {
    let offset = 0;
    while (offset < Math.min(actual.length, expected.length) && actual[offset] === expected[offset]) offset++;
    assert.fail(`${channel} differs at byte ${offset}: guest ${summarize(actual)}; reference ${summarize(expected)}`);
  }
}

export function posixEnv(value) {
  return value === undefined ? {} : { POSIXLY_CORRECT: value };
}

export function fixture(items) {
  const files = {}, dirs = [], links = {};
  for (const item of items) {
    if (item.dir !== undefined) dirs.push(item.dir);
    else if (item.file !== undefined) files[item.file] = item.body ?? '';
    else if (item.link !== undefined) links[item.link] = item.target;
    else if (item.deep) dirs.push(Array(item.deep.depth).fill(item.deep.name).join('/'));
    else assert.fail('unrecognized filesystem fixture');
  }
  return { files, dirs, links };
}

export function compare(actual, expected, item = {}) {
  assert.equal(actual.status, expected.status, `exit status; guest stderr ${summarize(actual.stderr)}; reference stderr ${summarize(Buffer.from(expected.stderr ?? ''))}`);
  if (item.help === 'help') {
    assert.match(actual.stdout.toString(), /^Usage: /);
    for (const token of item.helpTokens ?? []) assert.ok(actual.stdout.includes(token), `help missing ${token}`);
  } else if (item.help === 'version') {
    assert.match(actual.stdout.toString(), /\((?:GNU coreutils|coreutils|GNU diffutils)\) \d+\./);
  } else {
    equalBytes(actual.stdout, expected.stdout ?? '', 'stdout');
  }
  const expectedStderr = Buffer.from(expected.stderr ?? '');
  if (item.diagnostic === 'getopt' && expectedStderr.includes('--help')) {
    assert.ok(actual.stderr.includes('--help'), `missing help hint: ${summarize(actual.stderr)}`);
    assert.equal(actual.stderr.toString().trimEnd().split('\n').length, expectedStderr.toString().trimEnd().split('\n').length, 'option diagnostic line count');
  } else if (item.diagnostic === 'write' && expectedStderr.includes(': write error')) {
    assert.equal(actual.stderr.toString().split(': write error')[0], expectedStderr.toString().split(': write error')[0]);
    assert.match(actual.stderr.toString(), /: write error(?:[:\n])/);
  } else if (typeof item.diagnostic === 'function') {
    assert.equal(item.diagnostic(actual.stderr), item.diagnostic(expectedStderr), 'stderr');
  } else {
    equalBytes(actual.stderr, expectedStderr, 'stderr');
  }
  if (item.compareTree) assert.deepEqual(guestTree(actual.tree), expected.tree ?? [], 'final file tree');
}

export function suite(command, cases, defaults = {}) {
  describe(`${command}: ZBIN / ZKABI2`, () => {
    let work, guest, gnu;
    before(async () => {
      const out = process.env.GNU_TEST_WORKDIR ?? os.tmpdir();
      fs.mkdirSync(out, { recursive: true });
      work = fs.mkdtempSync(path.join(out, `${command}-gnu-`));
      guest = await guestCommands(work);
      gnu = gnuReference(work);
    });
    after(() => { if (work && !process.env.GNU_TEST_KEEP) fs.rmSync(work, { recursive: true, force: true }); });
    for (const item of cases) {
      it(String(item.name), () => {
        const options = { ...defaults, ...item };
        let expected = item.expected;
        let version;
        if (!expected || item.referenceExpected) {
          version = gnu.version(command);
          const reference = item.reference ?? {};
          const live = gnu.execute(command, reference.args ?? item.args, { ...options, ...reference });
          if (item.referenceExpected) compare(live, item.referenceExpected);
          expected ??= live;
          if (item.exactHelp && version === item.exactHelp) options.help = undefined;
        }
        const actual = guest(command, item.args, options);
        const failures = [...actual.protocolErrors];
        try {
          if (item.check) item.check(actual, expected, version);
          else compare(actual, expected, options);
        } catch (error) {
          if (failures.length === 0) throw error;
          failures.push(error.message);
        }
        assert.equal(failures.length, 0, failures.join('\n'));
      });
    }
  });
}
