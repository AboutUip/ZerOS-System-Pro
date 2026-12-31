// Exercise /bin/wget, dynamic netlib, the kernel, NAS and the Rust virtual NIC.
// The only peer is a local test server. No host Internet or installed configuration is used.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { withGuestWire } from './guest-wire.mjs';
import { assertIsolated, compile, configureConsoles, root, stage, testFlags, withBrowser } from './terminal-browser.mjs';

const flags = testFlags(['--large', '--throughput']);
if (!flags.includes('--prepared')) {
  stage();
  if (!flags.includes('--installed')) compile([...(flags.includes('--large') ? ['kernel'] : []), 'lib/netlib', 'bin/wget']);
}
assertIsolated();
configureConsoles(false);
await withGuestWire(null, async (port, peer) => {
  const folder = path.join(root, 'temp/test/wget');
  fs.rmSync(folder, { recursive: true, force: true });
  fs.mkdirSync(folder);
  const range = Buffer.from(Array.from({ length: 1024 }, (_, i) => 65 + i % 26));
  const partial = path.join(folder, 'range');
  fs.writeFileSync(partial, range.subarray(0, 75));
  await withBrowser(async ({ initial, wait, text, key }) => {
    let prompt = initial.text.split('\n').at(-1);
    async function run(cmd, expected = 0) {
      const marker = prompt + ' ' + cmd + '\n';
      await text(cmd + '\n');
      const grid = await wait(g => g.text.includes(marker) && /root@zeros:[^\n]*#$/u.test(g.text), flags.includes('--throughput') ? 480000 : 120000);
      prompt = grid.text.split('\n').at(-1);
      const output = grid.text.split(marker).at(-1).slice(0, -prompt.length).trimEnd();
      console.log(cmd, grid.status, output.slice(0, 220));
      assert.equal(grid.status, expected, output);
      return output;
    }
    assert.match(await run('wget --version'), /HTTPS/u);
    if (flags.includes('--throughput')) {
      for (const [origin, name, length] of [['http://peer.test', 'large', 1048577], ['https://server.test', 'secure', 524289]]) {
        const start = performance.now();
        const output = await run(`wget -t1 -O /temp/test/wget/${name} ${origin}/big?size=${length}`);
        const bytes = fs.readFileSync(path.join(folder, name));
        assert.equal(bytes.length, length);
        assert.ok(bytes.every((octet, index) => octet === (index & 255)), 'downloaded content differs');
        assert.match(output, /\d+ \/ \d+ bytes/u, 'expected an in-place progress report');
        console.log('PASS', origin, length, 'bytes in', Math.round(performance.now() - start), 'ms');
      }
      if (!flags.includes('--large')) return;
    }
    if (flags.includes('--large')) {
      const target = path.join(folder, 'existing');
      fs.writeFileSync(target, 'old contents');
      const parts = () => fs.readdirSync(folder).filter(f => f.startsWith('.wget-')).map(f => fs.statSync(path.join(folder, f)).size);
      // Keep one NIC receive pending. A shell command must complete before the
      // peer sends headers. The subsequent foreground job uses default SIGINT.
      await run('wget -qt1 -O /dev/null http://peer.test/slow?ms=20000 &');
      await wait(() => peer.requests.at(-1)?.target === '/slow?ms=20000', 15000);
      await delay(350);
      const busy = performance.now();
      await text('echo other-task-alive\n');
      await wait(g => g.text.endsWith('other-task-alive\n' + prompt), 3000);
      console.log('PASS concurrent shell during NIC wait', Math.round(performance.now() - busy), 'ms');
      await text('fg\n');
      await wait(g => g.foreground > 0 && g.foreground !== g.owner && g.text.includes('fg\n'));
      await key('c', 'KeyC', 2);
      await wait(g => g.foreground === g.owner && g.text.endsWith(prompt) && g.status === 130, 3000);
      async function interrupt(url, minBytes) {
        const start = performance.now();
        await text(`wget -t1 -O /temp/test/wget/existing ${url}\n`);
        const fg = await wait(g => {
          if (g.text.includes(url) && g.text.endsWith(prompt)) throw new Error(`transfer ended early: ${g.status}`);
          return g.foreground > 0 && g.foreground !== g.owner && g.text.includes('Saving to: /temp/test/wget/existing') &&
            parts().some(size => size >= minBytes);
        }, 120000);
        if (minBytes === 0) await delay(350);
        const sent = performance.now();
        console.log('interrupt', url, 'fg', fg.foreground, 'after ms', Math.round(sent - start), parts());
        await key('c', 'KeyC', 2);
        const done = await wait(g => g.foreground === g.owner && g.text.endsWith(prompt), 3000);
        console.log('returned', Math.round(performance.now() - sent), 'ms, status', done.status, 'temp', parts(), done.text.split('\n').slice(-4));
        assert.equal(done.status, 130);
        assert.deepEqual(parts(), []);
        assert.equal(fs.readFileSync(target, 'utf8'), 'old contents');
        assert.equal(await run(`echo "interrupt-${minBytes}=$?"`), `interrupt-${minBytes}=130`);
      }
      await interrupt('http://peer.test/big?size=4194304', 65536);
      await interrupt('https://server.test/big?size=4194304', 32768);
      await interrupt('http://peer.test/slow-body?ms=8000', 0);
      await run('wget -t1 -O /temp/test/wget/slow http://peer.test/slow-body?ms=1500');
      assert.equal(fs.readFileSync(path.join(folder, 'slow'), 'utf8'), 'hello\n');
      await run('wget -t1 -O /temp/test/wget/existing --read-timeout=1 http://peer.test/slow-body?ms=5000', 4);
      assert.equal(fs.readFileSync(target, 'utf8'), 'old contents');
      assert.deepEqual(parts(), []);
      console.log('PASS concurrent jobs, interrupted HTTP, HTTPS, stalled body, resume after a pause, read timeout');
      return;
    }
    assert.equal(await run('wget -qO- -t1 http://peer.test/hello'), 'hello world');
    assert.ok(peer.events.some(e => e.peer === 'dhcp-ack'));
    assert.ok(peer.events.some(e => e.peer === 'dns'));
    const name = `wget-test-${process.pid}`;
    await run(`wget http://peer.test/echo/${name}`);
    assert.equal(fs.readFileSync(path.join(root, name), 'utf8'), `GET /echo/${name}\n`);
    await run(`wget -nv http://peer.test:8080/echo/${name}?second`);
    assert.equal(fs.readFileSync(path.join(root, name + '.1'), 'utf8'), `GET /echo/${name}?second\n`);
    assert.equal(peer.requests.at(-1).headers.host, 'peer.test:8080');
    await run('wget --spider http://peer.test/hello');
    assert.equal(peer.requests.at(-1).method, 'HEAD');
    await run('wget -t1 -O /temp/test/wget/data http://peer.test/redirect/302?to=/chunked');
    const file = path.join(folder, 'data');
    assert.equal(fs.readFileSync(file, 'utf8'), 'hello chunked world\n');
    await run('wget -t1 -O /temp/test/wget/data http://peer.test/status/404', 8);
    assert.equal(fs.readFileSync(file, 'utf8'), 'hello chunked world\n');
    await run('wget -t1 -P /temp/test/wget/sub http://peer.test/big?size=65537');
    assert.deepEqual(fs.readFileSync(path.join(folder, 'sub/big')), Buffer.from(Array.from({ length: 65537 }, (_, i) => i & 255)));
    await run('wget -ct1 -P /temp/test/wget http://peer.test/range');
    assert.deepEqual(fs.readFileSync(partial), range);
    assert.equal(peer.requests.at(-1).headers.range, 'bytes=75-');
    await run('wget -t1 -O /temp/test/wget/data https://server.test/hello');
    assert.equal(fs.readFileSync(file, 'utf8'), 'hello world\n');
    assert.equal(peer.requests.at(-1).tls, true);
    await run('wget -t1 -O /temp/test/wget/data https://wrong.test/hello', 5);
    assert.equal(fs.readFileSync(file, 'utf8'), 'hello world\n');
    assert.ok(!fs.readdirSync(folder, { recursive: true }).some(name => name.includes('.wget-')));
    console.log('PASS real guest: DHCP/DNS, HTTP, output names, HEAD, redirect, chunked, binary, Range, HTTPS, hostname verification, NAS preservation');
  }, { software: true, isolatedPorts: true, nicPort: port });
});
