// Local native guest CPU + virtual Ethernet. No host network or model endpoint.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { performance } from 'node:perf_hooks';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { compileSources, homeBit, makeScratch, readBytes, readI64, removeScratch,
  repo, runGuestScenario, ca2Pem } from './curl-harness.mjs';

const probe = `import netlib;
import memory;
import obr.proc.proc;
import obr.sys.os;

deRfun now(): long {
  obr::os::svc(30L);
  return memory::load64(obr::proc::home() + 128L);
}

deRfun turn(long i, string url, string token, long mode): void {
  long slot = obr::proc::home() + 40000000L + i * 4096L;
  long body = slot + 256L;
  memory::storeOctet(123L, body);
  memory::storeOctet(125L, body + 8L);
  netlib::clearHeaders();
  netlib::header("Content-Type", "application/json");
  netlib::header("Accept", "text/event-stream, application/json");
  if (i == 1L && netlib::httpPreconnect(url, "Authorization", token, 2000L) != 0L) return;
  long start = now();
  HttpResult result;
  long h = netlib::httpOpenEx("POST", url, "Authorization", token, body, 2L, 2000L, &result);
  memory::store64(result.status, slot);
  if (h <= 0L) { memory::store64(now() - start, slot + 64L); return; }
  if (i == 1L && netlib::httpReused(h) != 1L) return;
  if (i == 13L && netlib::httpReused(h) != 0L) return;
  if (i > 25L && i < 37L && netlib::httpReused(h) != 1L) return;
  if (netlib::httpHeaderGet(h, "Content-Type", body, 128L) <= 0L) return;
  long n = 1L;
  long total = 0L;
  while (n > 0L && total < 400L && mode != 2L) {
    n = netlib::httpRead(h, body + total * 8L, 3L, 100L);
    if (total == 0L) memory::store64(now() - start, slot + 64L);
    if (n > 0L) total = total + n;
  }
  if (n < 0L) total = n;
  memory::store64(total, slot + 128L);
  long rc = 0L;
  if (mode == 1L || n < 0L) rc = netlib::httpAbort(h);
  else rc = netlib::httpClose(h);
  memory::store64(rc, slot + 192L);
}

deRfun main(): int {
  if (netlib::setOption(netlib::HttpOptReceiveBatch, 1L) != 0L) return 5;
  if (netlib::start(6000L) != 0L) return 1;
  long ip = 0L;
  if (netlib::resolve("peer.test", 4000L, &ip) != 0L || ip <= 0L) return 6;
  string url = "http://peer.test/events";
  turn(0L, url, "a", 0L);
  if (netlib::setOption(netlib::HttpOptKeepAlive, 2L) != -7L) return 2;
  if (netlib::setOption(netlib::HttpOptKeepAlive, 1L) != 0L) return 3;
  long i = 1L;
  while (i <= 12L) {
    turn(i, url, "a", 0L);
    i = i + 1L;
  }
  turn(13L, url, "b", 1L);
  turn(14L, url, "b", 2L);
  turn(15L, "http://peer.test/close", "b", 0L);
  turn(16L, "http://peer.test/fin", "b", 0L);
  obr::os::dwell(10L); /* one virtual hop: queued FIN after our last ACK */
  turn(17L, url, "b", 0L);
  netlib::setOption(netlib::HttpOptKeepAlive, 0L);
  netlib::setOption(netlib::HttpOptKeepAlive, 1L);
  turn(18L, url, "b", 0L);
  turn(19L, "http://peer.test/slow", "b", 0L);
  turn(20L, url, "b", 0L);
  turn(21L, "http://peer.test/silent", "b", 0L);
  turn(22L, url, "b", 0L);
  netlib::reset();
  if (netlib::start(2000L) != 0L) return 4;
  turn(23L, "http://peer.test/expire", "b", 0L);
  obr::os::dwell(1000L);
  turn(24L, url, "b", 0L);
  url = "https://server.test/events";
  i = 25L;
  while (i < 37L) {
    turn(i, url, "test", 0L);
    i = i + 1L;
  }
  netlib::setTextOption(netlib::HttpOptCaBundle, "/tmp/other.pem");
  turn(37L, url, "test", 0L);
  netlib::setOption(netlib::HttpOptKeepAlive, 0L);
  return 0;
}`;

const scratch = makeScratch('keepalive-');
try {
  const file = path.join(scratch, 'probe.obr');
  writeFileSync(file, probe);
  const image = compileSources([file, ...['netlib','net','niclocal','dhcp','dns','tcp','http','httpreq','x509','tls','https']
    .map(name => path.join(repo, `Driver/Nic/${name}.obr`)), path.join(repo, 'Compiler/ObrCompiler/lib/obr/proc/proc.obr')], path.join(scratch, 'probe'));
  const data = 'data: hello\n\ndata: [DONE]\n\n';
  const receivedAt = [];
  let httpNoise = 0, tlsNoise = 0;
  const {guest, requests, status, events} = await runGuestScenario(image, {
    name: 'netlib-keepalive', rttMs: 20, files: {'/tmp/other.pem': ca2Pem()},
    config: 'wire=radio\nmac=02:00:00:00:00:01\nip=dhcp\n',
    peer: {
      dropFirstOffer: true, dropFirstDns: true,
      // Local synthetic frames only. Place a full batch of unrelated traffic
      // ahead of a SYN-ACK, an upload ACK and early HTTP/TLS segments.
      schedulePeerFrame(frame, at) {
        const schedule = Object.getPrototypeOf(this).schedulePeerFrame.bind(this);
        const tls = this.net.requests.length === 25;
        if ((httpNoise < 1024 && this.net.requests.length < 2) || (tls && tlsNoise < 1024)) {
          const other = new Uint8Array(256);
          other.set(frame.subarray(0,54));
          other[36] = 0; other[37] = 1;
          for (let i=0; i<256; i++) schedule(other, at);
          if (tls) tlsNoise += 256;
          else httpNoise += 256;
        }
        schedule(frame, at);
      },
      responder(req) {
        receivedAt.push(performance.now());
        if (req.url === '/silent') return {delayMs: 3000, body: data};
        if (req.url === '/slow') return {chunks: [{delayMs: 250, data}], end: false};
        if (req.url === '/close') return {connection: 'foo, ClOsE', body: data, end: false};
        if (req.url === '/fin') return {connection: 'keep-alive', body: data};
        if (req.url === '/expire') return {connection: 'keep-alive', headers: {'Keep-Alive':'max=8, timeout=1'}, end:false, body:data};
        if (req.headers.connection === 'close') return {body: data};
        return {connection: 'keep-alive', end: false, contentType: 'text/event-stream', chunks: [data.slice(0, 5), data.slice(5)], trailers: 'X-End: ok\r\n'};
      },
    },
  });
  const addr = i => homeBit + 40000000n + BigInt(i) * 4096n;
  const slot = (i, j) => Number(readI64(guest.memory, addr(i) + BigInt(j) * 64n));
  const ids = requests.map(r => r.connId);
  const times = ids.map((_,i) => slot(i, 1));
  console.log('connection IDs:', ids, 'virtual ms to first body bytes:', times);
  assert.equal(status, 0);
  assert.equal(httpNoise, 1024);
  assert.equal(tlsNoise, 1024);
  const batches = events.filter(e => e.peer === 'rx-batch');
  console.log('synthetic unrelated frames:', httpNoise + tlsNoise, 'largest batch:', Math.max(...batches.map(e=>e.frames)));
  assert.ok(batches.filter(e => e.frames > 200).length >= 6, 'bulk drain before and during TLS');
  assert.ok(events.slice(0,events.findIndex(e => e.peer === 'http-POST')).filter(e => e.peer==='rx-batch').length >= 7,
    'station, DHCP, ARP, DNS and TCP handshake batched before first request');
  assert.ok(events.some(e=>e.peer==='dhcp-ack') && events.some(e=>e.peer==='dns'));
  const first = type => events.find(e=>e.peer===type).at;
  assert.equal(first('dhcp-offer') - first('drop-dhcp-offer'),4000);
  assert.ok(first('dns') - first('drop-dns') <= 350, 'retry a lost DNS response within the resolver stage');
  assert.equal(events.filter(e=>e.peer==='config' && e.text==='radio:link').length, 2, 'one link selection per start');
  for (let i = 0; i < 38; i++) {
    assert.equal(slot(i, 0), i === 37 ? -13 : i === 21 ? -4 : 200, `turn ${i} status`);
    if (i === 37 || i === 21) continue;
    assert.equal(slot(i, 3), 0, `turn ${i} release`);
    assert.equal(slot(i, 2), i === 19 ? -4 : i === 14 ? 0 : data.length, `turn ${i} read`);
    if (i !== 19 && i !== 14) assert.equal(Buffer.from(readBytes(guest.memory, addr(i)+256n, data.length)).toString(), data);
  }
  assert.equal(ids.length, 37, 'no replay on timeout, no request with wrong CA');
  for (const [i,r] of requests.entries()) {
    assert.equal(r.bodyText, '{}');
    assert.equal(r.headers.authorization, `Bearer ${i < 13 ? 'a' : i < 25 ? 'b' : 'test'}`);
    assert.equal(r.headers.connection, i ? 'keep-alive' : 'close');
    if (i) assert.equal(ids[i] === ids[i-1], (i >= 2 && i <= 12) || i === 19 || i === 21 || i >= 26, `turn ${i} reuse`);
  }
  assert.ok(times[26] < times[25]);
  assert.ok(times[19] >= 100 && times[19] < 250, 'body timeout');
  assert.equal(times[21], 2000, 'header deadline');
  const intervals = receivedAt.slice(26).map((t,i) => Math.round(t - receivedAt[i+25])).sort((a,b) => a-b);
  console.log('host ms between requests (includes previous response processing), TLS cold transition / warm median:',
    Math.round(receivedAt[25]-receivedAt[24]), intervals[5]);
  console.log('netlib-keepalive: HTTP/verified TLS, chunked SSE, timeout, cancellation and invalidation ok');
} finally { removeScratch(scratch); }
