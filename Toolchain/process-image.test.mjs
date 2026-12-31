// Real kernel, shell and commands on a disposable NAS. Run from Toolchain with
// npm run process:image:test. --installed checks an already built guest tree.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertIsolated, compile, compileProbe, configureConsoles, root, stage, testFlags, withBrowser } from './terminal-browser.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const flags = testFlags();
if (!flags.includes('--prepared')) {
  stage();
  if (!flags.includes('--installed')) {
    compile(['kernel', 'lib/obr.text.line', 'os/sh', 'bin/ps', 'bin/top', 'bin/sleep', 'bin/true', 'bin/false']);
  }
}
assertIsolated();
const bin = name => path.join(root, 'bin', name);
// Explicit narrow columns have to end before the first multi-byte character.
const prefix = '123456789012345';
const short = prefix + '中1234567890123';
const full = short + '文end';
assert.equal(Buffer.byteLength(short), 31);
const config = path.join(root, 'etc/init.conf');
const previous = fs.readFileSync(config);
const fixtures = [full, 'clock-test', 'imagecheck'];
for (const name of fixtures) assert.ok(!fs.existsSync(bin(name)), `fixture already exists: ${name}`);

try {
  configureConsoles(false);
  compileProbe(path.join(here, 'fixtures/process-image.obr'), 'imagecheck');
  for (const name of [full, 'clock-test']) fs.copyFileSync(bin('sleep'), bin(name));
  fs.appendFileSync(config, '\n[daemon]\nexec=/bin/clock-test\narg=300\nuser=0\ngroup=0\nconsole=0\nrestart=never\nenabled=yes\n');
  await withBrowser(async ({ text, wait, grid, initial }) => {
    const prompt = 'root@zeros:/#';
    const shellPid = initial.owner;
    assert.ok(shellPid > 1);
    const run = async cmd => {
      const marker = `${prompt} ${cmd}\n`;
      const before = (await grid()).text;
      await text(cmd + '\n');
      const result = await wait(g => g.text !== before && g.text.includes(marker) && g.text.endsWith(prompt), 60000);
      return result.text.slice(result.text.lastIndexOf(marker) + marker.length, -prompt.length).trimEnd();
    };
    const probe = await run('imagecheck');
    assert.equal(probe, 'IMAGE_RESULT=0', probe);
    console.log('PASS fork, failed/successful exec, mutable argv, zombie, wait, PID reuse, signals, migration, ProcRead');

    const jobs = new Map();
    // Exercise row-table growth and long variable-size names.
    for (const name of ['sleep', full, 'sleep', 'sleep', 'sleep', 'sleep', 'sleep', 'sleep']) {
      const job = await run(`${name} ${180 + jobs.size} &`);
      const pid = /^\[\d+\]\s+(\d+)\s+/mu.exec(job)?.[1];
      assert.ok(pid, job);
      jobs.set(Number(pid), name);
    }
    assert.equal(jobs.size, 8);
    const ps = await run('ps -e -o pid,ppid,comm');
    const rows = new Map();
    for (const line of ps.split('\n').slice(1)) {
      const [, pid, ppid, comm] = /^\s*(\d+)\s+(\d+)\s+(\S+)$/u.exec(line) ?? [];
      assert.ok(pid && !rows.has(Number(pid)), ps);
      rows.set(Number(pid), { ppid: Number(ppid), comm });
    }
    assert.deepEqual(rows.get(1), { ppid: 0, comm: 'init' });
    assert.equal(rows.get(shellPid)?.comm, 'sh', ps);
    const names = [...rows.values()].map(row => row.comm);
    assert.equal(names.filter(name => name === 'init').length, 1, ps);
    for (const name of ['ps', 'clock-test', 'kbd.zo', 'mouse.zo']) assert.ok(names.includes(name), ps);
    for (const [pid, comm] of jobs) assert.deepEqual(rows.get(pid), { ppid: shellPid, comm }, ps);
    const list = [...jobs.keys()].join(',');
    const selected = await run(`ps -p ${list} -o comm:16,pid`);
    const lines = selected.split('\n').slice(1).map(line => line.trim().split(/\s+/u));
    assert.deepEqual(lines, [...jobs].sort(([a], [b]) => a - b).map(([pid, name]) => [name === full ? prefix : name, String(pid)]));
    for (const cmd of ['ps', 'ps -l']) {
      const output = await run(cmd);
      assert.ok(output.includes(full) && / ps$/mu.test(output) && / sh$/mu.test(output), output);
      assert.doesNotMatch(output, / (init|clock-test|kbd\.zo|mouse\.zo)$/mu);
    }
    const detailed = await run('ps -ef');
    assert.match(detailed, /^UID +PID +PPID +C STIME TTY +TIME CMD/mu);
    assert.match(detailed, /sleep 180$/mu);
    assert.match(detailed, /\/os\/sh$/mu);
    const aux = await run('ps aux');
    assert.match(aux, /^USER +PID +%CPU +%MEM +VSZ +RSS TTY +STAT START +TIME COMMAND/mu);
    assert.match(aux, /\[init\]$/mu);
    const top = await run('top -b -n 1 -w 160');
    assert.match(top, /PID USER +PR +NI +VIRT +RES +SHR S +%CPU +%MEM +TIME\+ COMMAND/u);
    const observed = new Map(top.split('\n').slice(7).map(line => {
      const fields = line.trim().split(/\s+/u);
      return [Number(fields[0]), fields.at(-1)];
    }));
    for (const [pid, { comm }] of rows) if (comm !== 'ps') assert.equal(observed.get(pid), comm, top);
    assert.ok([...observed.values()].includes('top'), top);
    console.log(`PASS shell, daemon, drivers, ${rows.size} rows, ps selection, UTF-8 boundaries, top\n${ps}`);
  }, { isolatedPorts: true, software: true });
} finally {
  fs.writeFileSync(config, previous);
  for (const name of fixtures) fs.rmSync(bin(name), { force: true });
}
