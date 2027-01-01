import assert from 'node:assert/strict';
import test from 'node:test';
import { helloCommand, linkDiagnostics } from './fixtures/wget-browser-link.mjs';

test('wget diagnostic is quiet by default and does not retain guest output or peer data', () => {
  assert.equal(helloCommand(false), 'wget -qO- -t1 http://peer.test/hello');
  assert.equal(helloCommand(true), 'wget -O- -t1 http://peer.test/hello');
  let now = 1;
  const peer = { events: [{ peer: 'dhcp-ack' }] };
  const log = linkDiagnostics(peer, true, () => now);
  now = 3;
  log.begin(1);
  now = 8;
  log.exit(0, 'private');
  now = 10;
  log.begin(2);
  log.receive({ status: 7 });
  now += 3;
  log.receive({ status: 0, frames: ['private'] });
  peer.events.push({ peer: 'dhcp-offer', url: 'private' }, { peer: 'private' });
  log.events();
  now += 2;
  log.sent(1);
  now += 20;
  log.exit(4, 'private\nwget: cannot initialize DH\nCP (-4)\nprivate');
  const failure = log.failure();
  assert.doesNotMatch(failure.message, /private/);
  const report = JSON.parse(failure.message.slice('wget-link '.length));
  assert.deepEqual(report.ms, { startup: 2, version: 5, fromGuest: 3, offer: 3, toGuest: 5, exit: 25, command: 25, total: 34 });
  assert.equal(report.counts.ack, 0);
  assert.equal(report.counts.offer, 1);
  assert.equal(report.reason, 'dhcp');
  assert.equal(report.code, -4);
  log.begin(3);
  assert.match(log.failure().message, /no-guest-frame/);
  log.pumpFailed();
  assert.match(log.failure().message, /peer-pump/);
});

test('quiet failures ignore stale terminal diagnostics', () => {
  const log = linkDiagnostics({ events: [] }, false);
  log.begin(2);
  log.exit(4, 'wget: cannot initialize network interface (-4)');
  assert.match(log.failure().message, /no-guest-frame/);
  assert.doesNotMatch(log.failure().message, /attach-timeout/);
});

test('version and option failures are reported before the wire is involved', () => {
  const log = linkDiagnostics({ events: [] }, false);
  log.begin(1);
  assert.match(log.failure().message, /"reason":"version-shell"/);
  log.begin(7);
  log.exit(2, '');
  assert.match(log.failure().message, /"reason":"arguments"/);
  log.begin(9);
  log.exit(3, '');
  assert.match(log.failure().message, /"reason":"output"/);
});

test('wire diagnostics distinguish TCP establishment and payload without logging bytes', () => {
  const log = linkDiagnostics({ events: [] }, false);
  const frame = (flags, payload) => {
    const bytes = Buffer.alloc(54 + payload);
    bytes[12] = 8;
    bytes[14] = 0x45;
    bytes[17] = 40 + payload;
    bytes[23] = 6;
    bytes[46] = 0x50;
    bytes[47] = flags;
    return bytes;
  };
  log.begin(2);
  log.receive({ status: 0, frames: [frame(2, 0), frame(16, 3), frame(4, 0)] });
  log.sent(2, [frame(18, 0), frame(16, 4)]);
  const { counts } = JSON.parse(log.failure().message.slice('wget-link '.length));
  assert.deepEqual([counts.guestSyn, counts.guestData, counts.guestReset, counts.peerSynAck, counts.peerData], [1, 1, 1, 1, 1]);
});
