// Run the real wget command and netlib ZDLL against a local Ethernet peer.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import fs from 'node:fs';
import path from 'node:path';
import { guestTargets } from './Build/Plan.mjs';
import { ca2Pem, compileCommand, compileLibrary, compileNetlib, makeScratch, removeScratch, repo, resultFile, runGuestScenario } from './curl-harness.mjs';

const targets = guestTargets(repo);
const command = targets.find(t => t.id === 'bin/wget');
const library = targets.find(t => t.id === 'lib/netlib');
assert.ok(command && library);
const source = fs.readFileSync(command.sources[0], 'utf8');
assert.match(source, /^#DYN\s*$/m);
assert.match(source, /^import netlib;$/m);
assert.doesNotMatch(source, /^import (net|tcp|tls|dns|nic|netcli);/m);
assert.ok(!command.sources.some(file => file.includes(path.join('Driver', 'Nic'))));
let count = 0;
const work = makeScratch('wget-');
try {
  const print = compileLibrary('obr.sys.print', [path.join(repo, 'Compiler/ObrCompiler/lib/obr/sys/print.obr')], work);
  const image = compileCommand('wget', work, { libraries: [compileNetlib(work), print] });
  const run = async (args, status = 0, options = {}) => {
    const r = await runGuestScenario(image, { ...options, argv: ['wget', ...args], name: `wget ${args.join(' ')}` });
    assert.equal(r.status, status, `${args.join(' ')}: ${r.stderrText} (requests: ${r.requests.map(q => q.url)})`);
    assert.deepEqual([...r.files.keys()].filter(file => file.includes('/.wget-')), [], 'temporary files left over');
    assert.equal(r.guest.fds.size, 3, 'open guest file descriptors');
    count++;
    return r;
  };
  const http = 'http://peer.test';
  const https = 'https://server.test';
  const stdout = ['-qO-'];
  const bytes = Buffer.from([0, 255, 13, 10, 128, 42, 0]);
  const original = { '/tmp/out': 'keep me' };
  const out = ['-O', '/tmp/out'];
  const reply = spec => ({ peer: { responder: () => spec } });
  const raw = data => reply({ raw: data });
  const unchanged = r => assert.equal(resultFile(r, '/tmp/out').toString(), 'keep me');
  assert.match((await run(['--help'])).stdoutText, /HTTPS/u);
  assert.match((await run(['--version'])).stdoutText, /netlib/u);
  for (const args of [[], ['-O'], ['-T0', http], ['--tries=0', http], ['-c', '-O-', http], ['-nc', '-c', http],
    ['-c', '-O/dev/null', http], [http, 'ftp://peer.test/'],
    ['--foo', http], ['--https-only', http], ['ftp://peer.test/'], ['http://a@peer.test/'], ['http://h:65536/'],
    ['http://peer.test/\r\nFoo:yes'], ['--header=Content-Length: 999', http], ['--header=X: a\nb', http]]) {
    assert.equal((await run(args, 2)).requests.length, 0);
  }
  // GNU Wget treats -nv as a two-letter option, not the start of a short-option cluster.
  const second = 'http://peer.test:8080/echo/saved?second';
  const combined = await run(['-nvt1', '-P', '/tmp', second], 2);
  assert.match(combined.stderrText, /invalid arguments/u);
  assert.equal(combined.services.get(22), undefined, 'invalid cluster opened the NIC');
  assert.equal(combined.requests.length, 0);
  assert.equal(resultFile(combined, '/tmp/saved'), null);
  for (const options of [['-nv', '-t1'], ['--no-verbose', '--tries=1']]) {
    const separate = await run([...options, '-P', '/tmp', second]);
    assert.equal(separate.requests.length, 1);
    assert.equal(separate.requests[0].headers.host, 'peer.test:8080');
    assert.equal(resultFile(separate, '/tmp/saved').toString(), 'GET /echo/saved?second\n');
    assert.doesNotMatch(separate.stderrText, /Connecting to|Saving to/u);
  }
  console.log('wget: options and invalid inputs passed');
  const basic = await run([...stdout, 'HTTP://Peer.Test:8080/hello?x=1#anchor']);
  assert.equal(basic.stdoutText, 'hello world\n');
  assert.equal(basic.stderrText, '');
  assert.equal(basic.requests[0].target, '/hello?x=1');
  assert.equal(basic.requests[0].headers.host, 'peer.test:8080');
  const pathParts = 'a/'.repeat(1000);
  assert.equal((await run([...stdout, `${http}/echo/${pathParts}.././b//c/..?x=../z`])).requests[0].target,
    `/echo/${pathParts.slice(2)}b//?x=../z`);
  const radio = await run(['peer.test/hello', '-qO-'], 0, { config: 'wire=radio\nmac=02:00:00:00:00:01\nip=dhcp\n' });
  assert.equal(radio.stdoutText, 'hello world\n');
  assert.ok(radio.events.some(e => e.peer === 'dhcp-ack'));
  assert.equal((await run([...stdout, `${http}/echo/中 a`])).requests[0].target, '/echo/%E4%B8%AD%20a');
  assert.deepEqual((await run([...stdout, http], 0, reply({ body: bytes }))).stdout, bytes);
  assert.deepEqual((await run([...stdout, http], 0, reply({ body: bytes, omitLength: true }))).stdout, bytes);
  assert.deepEqual((await run([...stdout, http], 0, reply({ chunks: [bytes.subarray(0, 2), bytes.subarray(2)], trailers: 'X-Final: ok\r\n' }))).stdout, bytes);
  const interim = 'HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nTransfer-Encoding: Chunked\r\n\r\n3;x=y\r\nabc\r\n2\r\nde\r\n0\r\n\r\n';
  assert.equal((await run([...stdout, http], 0, raw(interim))).stdoutText, 'abcde');
  const big = await run(['-P', '/tmp/new/sub', `${http}/big?size=131072`]);
  assert.deepEqual(resultFile(big, '/tmp/new/sub/big'), Buffer.from(Array.from({ length: 131072 }, (_, i) => i & 255)));
  assert.ok(big.events.some(e => e.peer === 'rx-batch' && e.frames > 1 && e.bytes > 8192));
  const multiChunk = Buffer.alloc(98305);
  for (let i = 0; i < multiChunk.length; i++) multiChunk[i] = (i >>> 8) ^ i;
  assert.deepEqual(resultFile(await run([...out, http], 0, reply({ chunks: [multiChunk] })), '/tmp/out'), multiChunk);
  const slow = `${http}/slow-body?ms=875`;
  assert.equal((await run(['--read-timeout=1', ...stdout, slow])).stdoutText, 'hello\n');
  unchanged(await run(['--read-timeout=.55', '-t1', ...out, slow], 4, { files: original }));
  for (const signalNumber of [2, 15]) {
    const stop = await run([...out, slow, `${http}/hello`], 128 + signalNumber, { files: original, signalAtMs: 325, signalNumber });
    unchanged(stop);
    assert.match(stop.stderrText, /interrupted/u);
    assert.equal(stop.requests.length, 1, 'cancelled request was retried or advanced to another URL');
    assert.ok(stop.elapsed < 875, 'waited for the rest of the body after cancellation');
  }
  assert.deepEqual(resultFile(await run([...out, http], 0, { maxFileWrite: 2, ...reply({ body: bytes }) }), '/tmp/out'), bytes);
  unchanged(await run([...out, `${http}/hello`], 3, { files: original, maxFileWrite: 2, fileCapacity: 5 }));
  const discard = await run(['-O/dev/null', `${http}/hello`]);
  assert.equal(discard.stdout.length, 0);
  assert.equal(resultFile(discard, '/dev/null'), null);
  assert.equal(resultFile(await run([...out, `${http}/status/204`]), '/tmp/out').length, 0);
  const duplicate = await run([`${http}/hello`], 0, { cwd: '/tmp', files: { '/tmp/hello': 'existing' } });
  assert.equal(resultFile(duplicate, '/tmp/hello').toString(), 'existing');
  assert.equal(resultFile(duplicate, '/tmp/hello.1').toString(), 'hello world\n');
  const skip = await run(['-nc', ...out, http], 0, { files: original });
  unchanged(skip); assert.equal(skip.requests.length, 0);
  const trustSkip = await run(['--trust-server-names', '-nc', `${http}/hello`], 0, { files: { '/hello': 'exists' } });
  assert.equal(resultFile(trustSkip, '/hello').toString(), 'exists');
  assert.equal((await run(['--spider', `${http}/hello`])).requests[0].method, 'HEAD');
  const spider = await run(['--spider', http], 0, { peer: { responder: r => r.method === 'HEAD' ? { status: 405 } : { body: 'abc' } } });
  assert.deepEqual(spider.requests.map(r => r.method), ['HEAD', 'GET']);
  assert.equal(resultFile(spider, '/index.html'), null);
  assert.equal(resultFile(await run([...out, `${http}/hello`, `${http}/chunked`]), '/tmp/out').toString(), 'hello world\nhello chunked world\n');
  unchanged(await run([...out, `${http}/hello`, `${http}/status/404`], 8, { files: original }));
  const redir = await run(['-S', '-U', 'fixture', '--header=X-Client: example', `${http}/a/b`], 0, { peer: { responder: r => r.target === '/a/b' ? { status: 308, headers: { Location: '../file?ok#ignored' } } : { body: bytes } } });
  assert.equal(redir.requests[1].target, '/file?ok');
  assert.equal(redir.requests[1].headers['user-agent'], 'fixture');
  assert.equal(redir.requests[1].headers['x-client'], 'example');
  assert.deepEqual(resultFile(redir, '/b'), bytes);
  assert.match(redir.stderrText, /HTTP 308/u);
  assert.equal(resultFile(await run(['--trust-server-names', `${http}/redirect/301?to=/hello`]), '/hello').toString(), 'hello world\n');
  await run(['--max-redirect=0', `${http}/redirect/302`], 8);
  await run([`${http}/redirect-loop`], 8);
  await run(['-t1', 'http://missing.invalid/hello'], 4);
  await run(['-t1', '--timeout=.01', `${http}/slow?ms=200`], 4);
  const retry = await run(['--tries=3', '--waitretry=0', `${http}/retry?fail=2`]);
  assert.equal(retry.requests.length, 3);
  let calls = 0;
  const recovered = await run(['-t2', '--waitretry=0', ...out, http], 0, { files: original, peer: {
    responder: () => ++calls === 1 ? { body: Buffer.alloc(33000, 97), contentLength: 40000 } : { body: bytes },
  } });
  assert.equal(calls, 2);
  assert.deepEqual(resultFile(recovered, '/tmp/out'), bytes);
  const pipe = await run([...stdout, http], 4, reply({ body: 'cut', contentLength: 20 }));
  assert.equal(pipe.stdoutText, 'cut'); assert.equal(pipe.requests.length, 1);
  for (const [url, code] of [['/status/404', 8], ['/status/401', 6], ['/status/403', 8]]) {
    unchanged(await run([...out, http + url], code, { files: original }));
  }
  unchanged(await run(['-t1', ...out, http], 4, { files: original, ...reply({ body: 'cut', contentLength: 20 }) }));
  for (const bad of ['Content-Length: 1\r\nContent-Length: 2', 'Transfer-Encoding: chunked\r\nContent-Length: 1', 'Transfer-Encoding: something', 'Transfer-Encoding: chunked']) {
    unchanged(await run([...out, http], 7, { files: original, ...raw(`HTTP/1.1 200 OK\r\n${bad}\r\n\r\nZ\r\n`) }));
  }
  await run(['-O', '/missing/out', `${http}/hello`], 3);
  const range = Buffer.from(Array.from({ length: 1024 }, (_, i) => 65 + i % 26));
  const resume = await run(['-c', ...out, `${http}/range`], 0, { files: { '/tmp/out': range.subarray(0, 75) } });
  assert.equal(resume.requests[0].headers.range, 'bytes=75-');
  assert.deepEqual(resultFile(resume, '/tmp/out'), range);
  const redirectedRange = await run(['-c', '--trust-server-names', `${http}/redirect/307?to=/range`], 0,
    { files: { '/307': '123', '/range': range.subarray(0, 75) }, maxFileWrite: 31 });
  assert.deepEqual(redirectedRange.requests.map(r => r.headers.range), ['bytes=3-', 'bytes=75-']);
  assert.deepEqual(resultFile(redirectedRange, '/range'), range);
  assert.equal(resultFile(redirectedRange, '/307').toString(), '123');
  assert.deepEqual(resultFile(await run(['-c', ...out, `${http}/range`], 0, { files: { '/tmp/out': range } }), '/tmp/out'), range);
  assert.equal(resultFile(await run(['-c', ...out, `${http}/hello`], 0, { files: original }), '/tmp/out').toString(), 'hello world\n');
  unchanged(await run(['-c', ...out, http], 7, { files: original, ...reply({ status: 206, headers: { 'Content-Range': 'bytes 0-1/2' }, body: 'xx' }) }));
  unchanged(await run(['-c', '-t1', ...out, http], 4, { files: original, ...reply({ status: 206, headers: { 'Content-Range': 'bytes 7-10/11' }, contentLength: 4, body: 'xx' }) }));
  unchanged(await run(['-c', ...out, http], 7, { files: original, ...reply({ status: 206, headers: { 'Content-Range': 'bytes 7-9/10' }, chunks: ['xx', 'xx'] }) }));
  unchanged(await run(['-c', ...out, `${http}/range`], 3, { files: original, fileCapacity: 9 }));
  console.log(`wget: ${count} HTTP, radio DHCP, output, framing, range and redirect cases passed`);

  const upgrade = await run(['--header=X-Private: origin-only', '--header=User-Agent: custom', ...stdout, `${http}/redirect/302?to=${https}/hello`]);
  assert.deepEqual(upgrade.requests.map(r => r.tls), [false, true]);
  assert.equal(upgrade.requests[1].headers['x-private'], undefined);
  assert.equal(upgrade.requests[0].headers['user-agent'], 'custom');
  assert.match(upgrade.requests[1].headers['user-agent'], /^Wget\//u);
  assert.equal(upgrade.stdoutText, 'hello world\n');
  const secure = await run([...out, `${https}/big?size=65536`]);
  assert.deepEqual(resultFile(secure, '/tmp/out'), Buffer.from(Array.from({ length: 65536 }, (_, i) => i & 255)));
  assert.equal((await run([...stdout, `${https}/chunked`])).stdoutText, 'hello chunked world\n');
  const ca = await run(['--ca-certificate=/tmp/local.pem', ...stdout, `${https}/hello`], 0, { files: { '/tmp/local.pem': ca2Pem() }, peer: { tlsIdentity: 'ca2' } });
  assert.equal(ca.stdoutText, 'hello world\n');
  for (const identity of ['wronghost', 'expired', 'selfsigned', 'ca2']) {
    const bad = await run([...out, `${https}/hello`], 5, { files: original, peer: { tlsIdentity: identity } });
    unchanged(bad); assert.equal(bad.requests.length, 0); assert.match(bad.stderrText, /certificate/u);
  }
  const downgrade = await run([...out, `${https}/redirect/301?to=${http}/hello`], 7, { files: original });
  unchanged(downgrade); assert.equal(downgrade.requests.length, 1);
  console.log(`wget: ${count} native scenarios passed, including verified TLS and certificate failures`);
} finally { removeScratch(work); }
