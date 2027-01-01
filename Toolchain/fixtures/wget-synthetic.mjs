/* Large wget transfers and destination preservation on a synthetic NIC/NAS boundary. */
import assert from 'node:assert/strict';
import path from 'node:path';
import { compileCommand, compileLibrary, compileNetlib, makeScratch, removeScratch, repo,
  resultFile, runGuestScenario } from '../curl-harness.mjs';

const work = makeScratch('wget-guest-');
try {
  const print = compileLibrary('obr.sys.print', [path.join(repo, 'Compiler/ObrCompiler/lib/obr/sys/print.obr')], work);
  const image = compileCommand('wget', work, { libraries: [print, compileNetlib(work)] });
  async function run(args, status = 0, options = {}) {
    const result = await runGuestScenario(image, { ...options, name: `wget ${args.join(' ')}`, argv: ['wget', '-t1', ...args] });
    assert.equal(result.status, status, result.stderrText);
    assert.deepEqual([...result.files.keys()].filter(name => name.includes('/.wget-')), []);
    return result;
  }
  const binary = size => Buffer.from(Array.from({ length: size }, (_, index) => index & 255));
  const http = 'http://peer.test';
  const https = 'https://server.test';
  const name = '/tmp/data';
  assert.match((await run(['--version'])).stdoutText, /HTTPS/u);
  const dhcp = await run(['-qO-', `${http}/hello`], 0, { config: 'wire=virtual\nmac=02:00:00:00:00:01\nip=dhcp\n' });
  assert.equal(dhcp.stdoutText, 'hello world\n');
  assert.ok(dhcp.events.some(event => event.peer === 'dhcp-ack'));
  assert.ok(dhcp.events.some(event => event.peer === 'dns'));
  const duplicate = await run([`${http}:8080/echo/saved?second`], 0, { files: { '/saved': 'original' } });
  assert.equal(resultFile(duplicate, '/saved').toString(), 'original');
  assert.equal(resultFile(duplicate, '/saved.1').toString(), 'GET /echo/saved?second\n');
  assert.equal(duplicate.requests[0].headers.host, 'peer.test:8080');
  assert.equal((await run(['--spider', `${http}/hello`])).requests[0].method, 'HEAD');
  const redirect = await run(['-O', name, `${http}/redirect/302?to=/chunked`]);
  assert.equal(resultFile(redirect, name).toString(), 'hello chunked world\n');
  const longTarget = `/echo/${'segment/'.repeat(175)}file?x=one&y=two`;
  const longRedirect = await run(['-qO-', `${http}/redirect/302?to=${encodeURIComponent(longTarget)}`]);
  assert.equal(longRedirect.stdoutText, `GET ${longTarget}\n`);
  assert.equal(longRedirect.requests.at(-1).target, longTarget);
  assert.equal((await run(['-qO-', `${http}/echo/中 a`])).stdoutText, 'GET /echo/%E4%B8%AD%20a\n');
  const old = { [name]: resultFile(redirect, name) };
  for (const [url, args, status] of [
    [`${http}/status/404`, [], 8],
    [`https://wrong.test/hello`, [], 5],
    [`${http}/slow-body?ms=5000`, ['--read-timeout=1'], 4],
  ]) {
    assert.deepEqual(resultFile(await run(['-O', name, ...args, url], status, { files: old }), name), old[name]);
  }
  assert.equal(resultFile(await run(['-O', name, `${http}/slow-body?ms=1500`]), name).toString(), 'hello\n');
  const partial = Buffer.from(Array.from({ length: 1024 }, (_, i) => 65 + i % 26));
  const resumed = await run(['-c', '-P', '/tmp', `${http}/range`], 0, { files: { '/tmp/range': partial.subarray(0, 75) } });
  assert.deepEqual(resultFile(resumed, '/tmp/range'), partial);
  assert.equal(resumed.requests[0].headers.range, 'bytes=75-');
  const sizes = process.argv.includes('--throughput') ? [1048577, 524289] : [65537, 32769];
  for (const [i, origin] of [http, https].entries()) {
    const result = await run(['-P', '/tmp/sub', `${origin}/big?size=${sizes[i]}`]);
    assert.deepEqual(resultFile(result, '/tmp/sub/big'), binary(sizes[i]));
    assert.equal(result.requests[0].tls, i === 1);
  }
  if (process.argv.includes('--large')) {
    for (const [url, signalNumber] of [[`${http}/big?size=4194304`, 2], [`${https}/big?size=4194304`, 2],
      [`${http}/slow-body?ms=8000`, 2], [`${http}/slow-body?ms=8000`, 15]]) {
      const result = await run(['-O', name, url, `${http}/status/404`], 128 + signalNumber,
        { files: old, rttMs: 20, signalAtMs: 600, signalNumber });
      assert.deepEqual(resultFile(result, name), old[name]);
      assert.match(result.stderrText, /interrupted/i);
      assert.equal(result.requests.length, 1, 'interrupted download must not retry or start the next URL');
    }
  }
  console.log('wget-guest: synthetic DHCP/DNS, redirects, Range, large HTTP(S) and destination preservation');
} finally {
  removeScratch(work);
}
