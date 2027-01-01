/* Real ping command with an in-memory ICMP/DNS/DHCP peer. */
import assert from "node:assert/strict";
import path from "node:path";
import { compileCommand, compileLibrary, compileNetlib, expect, importsOf, makeScratch, removeScratch, repo, runGuestScenario } from "./curl-harness.mjs";

const scratch = makeScratch('ping-e2e-');
let image;
const fail = message => assert.fail(message);
const clientMac = 2199023255553n; // 02:00:00:00:00:01
const peerMac = 35184372088833n; // 20:00:00:00:00:01
const clientIp = 167772162; // 10.0.0.2
const peerIp = 167772161; // 10.0.0.1
const offeredIp = 167772180; // 10.0.0.20
const dhcpDnsIp = 167772211; // 10.0.0.51
const publicDnsIp = 134744072; // 8.8.8.8

function put8(bytes, offset, value) { bytes[offset] = value & 255; }
function put16(bytes, offset, value) {
  bytes[offset] = (value >>> 8) & 255;
  bytes[offset + 1] = value & 255;
}
function put32(bytes, offset, value) {
  bytes[offset] = (value >>> 24) & 255;
  bytes[offset + 1] = (value >>> 16) & 255;
  bytes[offset + 2] = (value >>> 8) & 255;
  bytes[offset + 3] = value & 255;
}
function putMac(bytes, offset, mac) {
  for (let index = 0; index < 6; index += 1) bytes[offset + index] = Number((mac >> BigInt(40 - index * 8)) & 255n);
}
function get8(bytes, offset) { return bytes[offset] ?? 0; }
function get16(bytes, offset) { return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0); }
function get32(bytes, offset) {
  return (((bytes[offset] ?? 0) << 24) | ((bytes[offset + 1] ?? 0) << 16)
    | ((bytes[offset + 2] ?? 0) << 8) | (bytes[offset + 3] ?? 0)) >>> 0;
}
function getMacBytes(frame, offset) {
  let value = 0n;
  for (let index = 0; index < 6; index += 1) value = (value << 8n) | BigInt(frame[offset + index] ?? 0);
  return value;
}
function fold16(sum) {
  let value = sum;
  while (value > 0xffff) value = (value & 0xffff) + (value >>> 16);
  return value;
}
function sumWords(bytes, offset, length, acc = 0) {
  let sum = acc;
  let index = 0;
  while (index + 1 < length) {
    sum += get16(bytes, offset + index);
    index += 2;
  }
  if (index < length) sum += (bytes[offset + index] ?? 0) << 8;
  return sum;
}
function ipChecksumField(header20) {
  return (~fold16(sumWords(header20, 0, 20, 0))) & 0xffff;
}
function udpChecksumField(srcIp, dstIp, udpBytes) {
  let sum = 0;
  sum = fold16(sum + ((srcIp >>> 16) & 0xffff));
  sum = fold16(sum + (srcIp & 0xffff));
  sum = fold16(sum + ((dstIp >>> 16) & 0xffff));
  sum = fold16(sum + (dstIp & 0xffff));
  sum = fold16(sum + 17 + udpBytes.length);
  sum = fold16(sumWords(udpBytes, 0, udpBytes.length, sum));
  let value = (0xffff - sum) & 0xffff;
  if (value === 0) value = 0xffff;
  return value;
}
function ipv4Packet(srcMac, dstMac, srcIp, dstIp, protocol, payload, ident = 1, ttl = 64) {
  const ipTotal = 20 + payload.length;
  const packet = new Uint8Array(Math.max(60, 14 + ipTotal));
  putMac(packet, 0, dstMac);
  putMac(packet, 6, srcMac);
  put16(packet, 12, 0x0800);
  put8(packet, 14, 69);
  put8(packet, 15, 0);
  put16(packet, 16, ipTotal);
  put16(packet, 18, ident & 0xffff);
  put16(packet, 20, 0);
  put8(packet, 22, ttl);
  put8(packet, 23, protocol);
  put16(packet, 24, 0);
  put32(packet, 26, srcIp);
  put32(packet, 30, dstIp);
  put16(packet, 24, ipChecksumField(packet.subarray(14, 34)));
  packet.set(payload, 34);
  return packet;
}
function buildArpReply(dstMac, dstIp, senderIp) {
  const frame = new Uint8Array(60);
  putMac(frame, 0, dstMac);
  putMac(frame, 6, peerMac);
  put16(frame, 12, 0x0806);
  put16(frame, 14, 1);
  put16(frame, 16, 0x0800);
  put8(frame, 18, 6);
  put8(frame, 19, 4);
  put16(frame, 20, 2);
  putMac(frame, 22, peerMac);
  put32(frame, 28, senderIp);
  putMac(frame, 32, dstMac);
  put32(frame, 38, dstIp);
  return frame;
}
function buildIcmpEchoReply(requestFrame, requestLen, ttl = 64) {
  const total = get16(requestFrame, 16);
  if (total < 28 || total > requestLen) return null;
  const icmpLen = total - 20;
  const icmp = new Uint8Array(icmpLen);
  icmp.set(requestFrame.subarray(34, 34 + icmpLen));
  icmp[0] = 0;
  icmp[2] = 0;
  icmp[3] = 0;
  put16(icmp, 2, (~fold16(sumWords(icmp, 0, icmpLen, 0))) & 0xffff);
  return ipv4Packet(peerMac, getMacBytes(requestFrame, 6), get32(requestFrame, 30), get32(requestFrame, 26), 1, icmp, get16(requestFrame, 18), ttl);
}
function buildIcmpUnreachable(requestFrame, requestLen) {
  const total = get16(requestFrame, 16);
  if (total < 28 || total > requestLen) return null;
  const icmp = new Uint8Array(8 + 20 + 8);
  icmp[0] = 3;
  icmp[1] = 1;
  icmp.set(requestFrame.subarray(14, 34), 8);
  icmp.set(requestFrame.subarray(34, 42), 28);
  put16(icmp, 2, (~fold16(sumWords(icmp, 0, icmp.length, 0))) & 0xffff);
  return ipv4Packet(peerMac, getMacBytes(requestFrame, 6), peerIp, get32(requestFrame, 26), 1, icmp, get16(requestFrame, 18), 64);
}
function buildUdpReply(srcIp, srcPort, dstIp, dstPort, payload, dstMac) {
  const udp = new Uint8Array(8 + payload.length);
  put16(udp, 0, srcPort);
  put16(udp, 2, dstPort);
  put16(udp, 4, udp.length);
  put16(udp, 6, 0);
  udp.set(payload, 8);
  put16(udp, 6, udpChecksumField(srcIp, dstIp, udp));
  return ipv4Packet(peerMac, dstMac, srcIp, dstIp, 17, udp, 2);
}
function parseUdp(frame) {
  if (frame.length < 42 || get16(frame, 12) !== 0x0800 || frame[23] !== 17) return null;
  const ipTotal = get16(frame, 16);
  if (frame[14] !== 69 || ipTotal < 28 || 14 + ipTotal > frame.length) return null;
  const udpLen = get16(frame, 38);
  if (udpLen < 8 || 34 + udpLen > 14 + ipTotal) return null;
  return {
    srcIp: get32(frame, 26),
    dstIp: get32(frame, 30),
    srcPort: get16(frame, 34),
    dstPort: get16(frame, 36),
    payload: Uint8Array.from(frame.subarray(42, 34 + udpLen)),
    guestMac: getMacBytes(frame, 6),
  };
}
function dnsQueryName(query) {
  let at = 12;
  const labels = [];
  while (at < query.length && query[at] !== 0) {
    const length = query[at];
    if (length === 0 || at + 1 + length > query.length) break;
    labels.push(Buffer.from(query.subarray(at + 1, at + 1 + length)).toString("ascii"));
    at += 1 + length;
  }
  return labels.join(".");
}
function buildDnsReply(query, address, noAnswer = false) {
  if (query.length < 12) return null;
  const id = get16(query, 0);
  let at = 12;
  while (at < query.length && query[at] !== 0) at += 1 + query[at];
  const nameWire = query.subarray(12, at + 1);
  const answers = noAnswer ? 0 : 1;
  const answer = new Uint8Array(12 + nameWire.length + 4 + answers * 16);
  put16(answer, 0, id);
  put16(answer, 2, noAnswer ? 0x8183 : 0x8180);
  put16(answer, 4, 1);
  put16(answer, 6, answers);
  answer.set(nameWire, 12);
  let cursor = 12 + nameWire.length;
  put16(answer, cursor, 1);
  put16(answer, cursor + 2, 1);
  cursor += 4;
  if (answers === 1) {
    put16(answer, cursor, 0xc00c);
    put16(answer, cursor + 2, 1);
    put16(answer, cursor + 4, 1);
    put32(answer, cursor + 6, 60);
    put16(answer, cursor + 10, 4);
    put32(answer, cursor + 12, address);
  }
  return answer;
}
function buildDhcpReply(kind, requestFrame, config) {
  const frame = new Uint8Array(342);
  const mac = getMacBytes(requestFrame, 6);
  putMac(frame, 0, mac);
  putMac(frame, 6, peerMac);
  put16(frame, 12, 0x0800);
  put8(frame, 14, 69);
  put16(frame, 16, 328);
  put16(frame, 18, 0);
  put16(frame, 20, 0);
  put8(frame, 22, 64);
  put8(frame, 23, 17);
  put32(frame, 26, peerIp);
  put32(frame, 30, config.offeredIp);
  put16(frame, 24, 0);
  put16(frame, 24, ipChecksumField(frame.subarray(14, 34)));
  put16(frame, 34, 67);
  put16(frame, 36, 68);
  put16(frame, 38, 308);
  put8(frame, 42, 2);
  put8(frame, 43, 1);
  put8(frame, 44, 6);
  put32(frame, 46, 16909060);
  put32(frame, 58, config.offeredIp);
  putMac(frame, 70, mac);
  put32(frame, 278, 1669485411);
  put8(frame, 282, 53);
  put8(frame, 283, 1);
  put8(frame, 284, kind);
  put8(frame, 285, 1);
  put8(frame, 286, 4);
  put32(frame, 287, 0xffffff00);
  put8(frame, 291, 3);
  put8(frame, 292, 4);
  put32(frame, 293, peerIp);
  put8(frame, 297, 54);
  put8(frame, 298, 4);
  put32(frame, 299, peerIp);
  let opt = 303;
  if (config.dnsIp !== 0) {
    put8(frame, opt, 6);
    put8(frame, opt + 1, 4);
    put32(frame, opt + 2, config.dnsIp);
    opt += 6;
  }
  put8(frame, opt, 255);
  put16(frame, 40, 0);
  put16(frame, 40, udpChecksumField(peerIp, config.offeredIp, frame.subarray(34, 34 + 308)));
  return frame;
}

function makeNet(rttMs = 0) {
  return {
    now: 0,
    oneWayMs: rttMs / 2,
    order: 0,
    timers: [],
    frames: [],
    events: [],
    peer: {
      arp: true,
      icmpSilent: false,
      icmpTtl: 64,
      icmpDuplicateDelayMs: -1,
      dropIcmpSeqs: [],
      unreachableSeqs: [],
      icmpRequests: [],
      udpReply: true,
      dns: "answer",
      dnsNoAnswerNames: [],
      dnsSilentServer: false,
      dhcpMode: "normal",
      dhcpDns: true,
      stationMac: clientMac,
    },
  };
}
function scheduleToGuest(net, guest, frame, at) {
  guest.rxQueue.push({ frame: Uint8Array.from(frame), at, order: net.order++ });
  guest.rxQueue.sort((left, right) => left.at - right.at || left.order - right.order);
  if (guest.waiting && guest.wakeAt > at) guest.wakeAt = at;
}
function schedulePeerFrame(net, guest, frame, at) {
  net.frames.push({ direction: "peer->guest", frame: Uint8Array.from(frame), at });
  scheduleToGuest(net, guest, frame, at);
}
function peerDelay(net) { return net.oneWayMs * 2; }
function replyFromPeer(net, guest, frame) {
  schedulePeerFrame(net, guest, frame, net.now + peerDelay(net));
}
function handleGuestFrame(net, guest, frame) {
  const copy = Uint8Array.from(frame);
  guest.frames.push(copy);
  net.frames.push({ direction: "guest->peer", frame: copy, at: net.now });
  if (frame.length < 14) return;
  const type = get16(frame, 12);
  if (type === 0x0806) {
    const op = get16(frame, 20);
    if (op !== 1) return;
    if (!net.peer.arp) return;
    const targetIp = get32(frame, 38);
    net.events.push({ at: net.now, peer: "arp", ip: targetIp });
    replyFromPeer(net, guest, buildArpReply(getMacBytes(frame, 6), get32(frame, 28), targetIp));
    return;
  }
  if (type !== 0x0800) return;
  const protocol = frame[23];
  if (protocol === 1) {
    if (frame[34] !== 8) return;
    const total = get16(frame, 16);
    if (total < 28 || 14 + total > frame.length) return;
    const seq = get16(frame, 40);
    net.peer.icmpRequests.push({
      seq,
      at: net.now,
      ttl: frame[22],
      flags: get16(frame, 20),
      totalLen: total,
      payload: Uint8Array.from(frame.subarray(42, 14 + total)),
    });
    net.events.push({ at: net.now, peer: "icmp", seq });
    if (net.peer.icmpSilent) return;
    if (net.peer.dropIcmpSeqs.includes(seq)) return;
    if (net.peer.unreachableSeqs.includes(seq)) {
      const unreachable = buildIcmpUnreachable(frame, frame.length);
      if (unreachable !== null) replyFromPeer(net, guest, unreachable);
      return;
    }
    const reply = buildIcmpEchoReply(frame, frame.length, net.peer.icmpTtl);
    if (reply === null) return;
    replyFromPeer(net, guest, reply);
    if (net.peer.icmpDuplicateDelayMs >= 0) {
      const dupAt = net.now + peerDelay(net) + net.peer.icmpDuplicateDelayMs;
      net.timers.push({
        at: dupAt,
        order: net.order++,
        run() {
          schedulePeerFrame(net, guest, reply, dupAt);
        },
      });
    }
    return;
  }
  if (protocol === 17) {
    const udp = parseUdp(frame);
    if (udp === null) return;
    if (udp.dstPort === 67) {
      const kind = frame[284] ?? 0;
      if (net.peer.dhcpMode === "silent") return;
      if (net.peer.dhcpMode === "offer-only" && kind !== 1) return;
      const reply = buildDhcpReply(kind === 1 ? 2 : 5, frame, {
        offeredIp,
        dnsIp: net.peer.dhcpDns ? dhcpDnsIp : 0,
      });
      net.events.push({ at: net.now, peer: kind === 1 ? "dhcp-offer" : "dhcp-ack" });
      replyFromPeer(net, guest, reply);
      return;
    }
    if (udp.dstPort === 53) {
      const isConfigured = udp.dstIp === dhcpDnsIp;
      net.events.push({ at: net.now, peer: isConfigured ? "dns-server" : udp.dstIp === publicDnsIp ? "dns-public" : "dns-gateway" });
      if (net.peer.dns === "silent") return;
      if (net.peer.dnsSilentServer && isConfigured) return;
      const name = dnsQueryName(udp.payload);
      const noAnswer = net.peer.dnsNoAnswerNames.includes(name);
      const reply = buildDnsReply(udp.payload, peerIp, noAnswer);
      if (reply === null) return;
      const replyFrame = buildUdpReply(udp.dstIp, 53, udp.srcIp, udp.srcPort, reply, udp.guestMac);
      replyFromPeer(net, guest, replyFrame);
      return;
    }
    if (udp.dstPort === 7 && net.peer.udpReply) {
      const reply = buildUdpReply(udp.dstIp, 7, udp.srcIp, udp.srcPort, udp.payload, udp.guestMac);
      net.events.push({ at: net.now, peer: "udp-echo" });
      replyFromPeer(net, guest, reply);
      return;
    }
  }
}

async function runScenario(name, args, options = {}) {
  const net = makeNet(options.rttMs ?? 0);
  Object.assign(net.peer, options.peer);
  const result = await runGuestScenario(image, { ...options, name, network: net, argv: ['ping', ...args],
    epochMs: 1700000000000, setupPeer(network) { network.onFrame = handleGuestFrame; },
  });
  return { ...result, name, stdout: result.stdoutText, stderr: result.stderrText };
}
const CONFIG_STATIC = "wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\n";
const CONFIG_RADIO_DHCP = "wire=radio\nmac=02:00:00:00:00:01\nip=dhcp\n";
const CONFIG_VIRTUAL_DHCP = "wire=virtual\nmac=02:00:00:00:00:01\nip=dhcp\n";

function expectHeader(out, target, ip, size = 56) {
  const header = `PING ${target} (${ip}) ${size}(${size + 28}) bytes of data.\n`;
  expect(out.stdout.includes(header), `${out.name}: missing header ${JSON.stringify(header)} in ${JSON.stringify(out.stdout.slice(0, 160))}`);
}
function expectSummary(out, transmitted, received, loss, extras = {}) {
  expect(out.stdout.includes(`--- ${extras.target ?? "10.0.0.1"} ping statistics ---\n`), `${out.name}: missing statistics header\n${out.stdout}`);
  let line = `${transmitted} packets transmitted, ${received} received`;
  if (extras.duplicates) line += `, +${extras.duplicates} duplicates`;
  if (extras.errors) line += `, +${extras.errors} errors`;
  line += `, ${loss}% packet loss, time `;
  expect(out.stdout.includes(line), `${out.name}: missing summary line ${JSON.stringify(line)}\n${out.stdout}`);
}
function expectNoRtt(out) {
  expect(!out.stdout.includes("rtt min/avg/max/mdev"), `${out.name}: rtt line should be omitted\n${out.stdout}`);
}

async function main() {

  let passed = 0;
  const check = (condition, message) => {
    if (!condition) fail(message);
    passed += 1;
  };

  /* ---------- 1. CLI help / version / parser errors (no network needed) ---------- */
  for (const args of [["-h"], ["--help"], ["-?"]]) {
    const out = await runScenario("help", args);
    assert.equal(out.status, 0, `${args.join(" ")} exit 0`);
    assert.match(out.stdout, /Usage\n  ping \[options\] <destination>/);
    assert.match(out.stdout, /--count=/);
    assert.match(out.stdout, /Unsupported iputils options/);
    assert.equal(out.stderr, "");
  }
  for (const args of [["-V"], ["--version"]]) {
    const out = await runScenario("version", args);
    assert.equal(out.status, 0);
    assert.match(out.stdout, /^ping \(ZerOS netlib\) 1\.0\n$/);
    assert.equal(out.stderr, "");
  }
  check(true, "help and version");

  const rejectCases = [
    { args: [], pattern: /Destination address required/ },
    { args: [""], pattern: /Destination address required/ },
    { args: ["-6", "10.0.0.1"], pattern: /unsupported option '-6'/ },
    { args: ["-I", "eth0", "10.0.0.1"], pattern: /unsupported option '-I'/ },
    { args: ["-B", "10.0.0.1"], pattern: /unsupported option '-B'/ },
    { args: ["-Q", "0", "10.0.0.1"], pattern: /unsupported option '-Q'/ },
    { args: ["-T", "ts", "10.0.0.1"], pattern: /unsupported option '-T'/ },
    { args: ["-e", "1", "10.0.0.1"], pattern: /unsupported option '-e'/ },
    { args: ["-m", "1", "10.0.0.1"], pattern: /unsupported option '-m'/ },
    { args: ["-S", "1", "10.0.0.1"], pattern: /unsupported option '-S'/ },
    { args: ["-r", "10.0.0.1"], pattern: /unsupported option '-r'/ },
    { args: ["-R", "10.0.0.1"], pattern: /unsupported option '-R'/ },
    { args: ["-d", "10.0.0.1"], pattern: /unsupported option '-d'/ },
    { args: ["-N", "10.0.0.1"], pattern: /unsupported option '-N'/ },
    { args: ["-C", "10.0.0.1"], pattern: /unsupported option '-C'/ },
    { args: ["-U", "10.0.0.1"], pattern: /unsupported option '-U'/ },
    { args: ["-b", "10.0.0.1"], pattern: /unsupported option '-b'/ },
    { args: ["-g", "10.0.0.1"], pattern: /unsupported option '-g'/ },
    { args: ["-z", "10.0.0.1"], pattern: /unsupported option '-z'/ },
    { args: ["-Z", "10.0.0.1"], pattern: /unsupported option '-Z'/ },
    { args: ["-x", "10.0.0.1"], pattern: /unsupported option '-x'/ },
    { args: ["-u", "10.0.0.1"], pattern: /unsupported option '-u'/ },
    { args: ["-F", "10.0.0.1"], pattern: /unsupported option '-F'/ },
    { args: ["-L", "10.0.0.1"], pattern: /unsupported option '-L'/ },
    { args: ["-k", "10.0.0.1"], pattern: /invalid option '-k'/ },
    { args: ["--bogus", "10.0.0.1"], pattern: /invalid option '--bogus'/ },
    { args: ["--interface=eth0", "10.0.0.1"], pattern: /unsupported option '--interface'/ },
    { args: ["--quiet=1", "10.0.0.1"], pattern: /does not allow an argument/ },
    { args: ["--help=1"], pattern: /does not allow an argument/ },
    { args: ["-c"], pattern: /requires an argument/ },
    { args: ["--count"], pattern: /requires an argument/ },
    { args: ["-i"], pattern: /requires an argument/ },
    { args: ["-W"], pattern: /requires an argument/ },
    { args: ["-w"], pattern: /requires an argument/ },
    { args: ["-s"], pattern: /requires an argument/ },
    { args: ["-t"], pattern: /requires an argument/ },
    { args: ["-p"], pattern: /requires an argument/ },
    { args: ["-l"], pattern: /requires an argument/ },
    { args: ["-M"], pattern: /requires an argument/ },
    { args: ["-c", "0", "10.0.0.1"], pattern: /invalid count/ },
    { args: ["-c", "-1", "10.0.0.1"], pattern: /invalid count/ },
    { args: ["-c", "abc", "10.0.0.1"], pattern: /invalid count/ },
    { args: ["-c", "1.5", "10.0.0.1"], pattern: /invalid count/ },
    { args: ["-i", "0", "10.0.0.1"], pattern: /invalid interval|too small/ },
    { args: ["-i", "0.001", "10.0.0.1"], pattern: /too small/ },
    { args: ["-i", "abc", "10.0.0.1"], pattern: /invalid interval/ },
    { args: ["-i", "-1", "10.0.0.1"], pattern: /invalid interval/ },
    { args: ["-W", "0", "10.0.0.1"], pattern: /invalid timeout/ },
    { args: ["-W", "abc", "10.0.0.1"], pattern: /invalid timeout/ },
    { args: ["-w", "0", "10.0.0.1"], pattern: /invalid deadline/ },
    { args: ["-w", "abc", "10.0.0.1"], pattern: /invalid deadline/ },
    { args: ["-s", "1473", "10.0.0.1"], pattern: /exceeds netlib maximum of 1472/ },
    { args: ["-s", "999999999999", "10.0.0.1"], pattern: /invalid size/ },
    { args: ["-s", "-1", "10.0.0.1"], pattern: /invalid size/ },
    { args: ["--size=1473", "10.0.0.1"], pattern: /exceeds netlib maximum of 1472/ },
    { args: ["-s", "abc", "10.0.0.1"], pattern: /invalid size/ },
    { args: ["-t", "0", "10.0.0.1"], pattern: /invalid ttl/ },
    { args: ["-t", "256", "10.0.0.1"], pattern: /invalid ttl/ },
    { args: ["-t", "abc", "10.0.0.1"], pattern: /invalid ttl/ },
    { args: ["-p", "", "10.0.0.1"], pattern: /invalid pattern/ },
    { args: ["-p", "abc", "10.0.0.1"], pattern: /odd number of hex digits/ },
    { args: ["-p", "zz", "10.0.0.1"], pattern: /invalid hex digit/ },
    { args: ["-p", "00112233445566778899aabbccddeeff00", "10.0.0.1"], pattern: /too long/ },
    { args: ["-l", "0", "10.0.0.1"], pattern: /invalid preload/ },
    { args: ["-l", "129", "10.0.0.1"], pattern: /invalid preload/ },
    { args: ["-M", "probe", "10.0.0.1"], pattern: /unsupported/i },
    { args: ["-M", "want", "10.0.0.1"], pattern: /invalid pmtudisc/ },
    { args: ["-f", "-A", "10.0.0.1"], pattern: /cannot be combined/ },
    { args: ["-c1", "10.0.0.1", "-s1473"], pattern: /exceeds netlib maximum of 1472/ },
    { args: ["--count=1", "--bogus"], pattern: /invalid option '--bogus'/ },
  ];
  for (const item of rejectCases) {
    const out = await runScenario(`reject:${item.args.join(" ")}`, item.args, { config: CONFIG_STATIC });
    if (out.status !== 2) fail(`reject ${JSON.stringify(item.args)}: expected exit 2, got ${String(out.status)} stdout=${JSON.stringify(out.stdout)} stderr=${JSON.stringify(out.stderr)}`);
    if (!item.pattern.test(out.stderr)) fail(`reject ${JSON.stringify(item.args)}: stderr ${JSON.stringify(out.stderr)} !~ ${item.pattern}`);
    if (out.stdout !== "") fail(`reject ${JSON.stringify(item.args)}: stdout should be empty, got ${JSON.stringify(out.stdout)}`);
  }
  passed += rejectCases.length;
  check(rejectCases.length > 50, "argument validation and unsupported option rejection");

  /* ---------- 2. basic IPv4, statistics, output shape ---------- */
  {
    const out = await runScenario("basic-ipv4", ["-c", "3", "-i", "0.01", "10.0.0.1"], { config: CONFIG_STATIC, rttMs: 20, peer: { icmpTtl: 55 } });
    assert.equal(out.status, 0);
    assert.equal(out.stderr, "");
    expectHeader(out, "10.0.0.1", "10.0.0.1");
    for (let seq = 1; seq <= 3; seq += 1) {
      assert.match(out.stdout, new RegExp(`64 bytes from 10\\.0\\.0\\.1: icmp_seq=${seq} ttl=55 time=20\\.000 ms`));
    }
    expectSummary(out, 3, 3, 0);
    assert.match(out.stdout, /rtt min\/avg\/max\/mdev = 20\.000\/20\.000\/20\.000\/0\.000 ms/);
    assert.equal(out.net.peer.icmpRequests.length, 3);
    assert.equal(out.net.peer.icmpRequests[0].ttl, 64);
    assert.equal(out.net.peer.icmpRequests[0].totalLen, 84);
    assert.equal(out.net.peer.icmpRequests[0].flags, 0);
    assert.equal(out.net.peer.icmpRequests[0].payload.length, 56);
    assert.equal(out.net.peer.icmpRequests[0].payload[0], 0);
    assert.equal(out.net.peer.icmpRequests[0].payload[55], 55);
    // default interval 1s not used because -i 0.01; virtual elapsed ~30ms
    assert.ok(out.elapsed >= 20 && out.elapsed < 200, `interval elapsed ${out.elapsed}`);
    console.log("ping-e2e: IPv4 basic header/reply/statistics ok");
  }

  /* ---------- 3. domain via DHCP DNS and DNS fallback ---------- */
  {
    const out = await runScenario("domain-dhcp-dns", ["-c", "2", "-i", "0.01", "host.test"], {
      config: CONFIG_RADIO_DHCP,
      peer: { stationMac: 0x021122334455n },
      rttMs: 5,
    });
    assert.equal(out.status, 0);
    expectHeader(out, "host.test", "10.0.0.1");
    expectSummary(out, 2, 2, 0, { target: "host.test" });
    assert.ok(out.net.events.some((event) => event.peer === "dhcp-offer"));
    assert.ok(out.net.events.some((event) => event.peer === "dhcp-ack"));
    assert.ok(out.net.events.some((event) => event.peer === "dns-server"));
    assert.ok(out.net.events.some((event) => event.peer === "icmp"));
    console.log("ping-e2e: radio station + DHCP + DHCP DNS resolution ok");
  }
  {
    const out = await runScenario("domain-dhcp-fallback", ["-c", "1", "-i", "0.01", "host.test"], {
      config: CONFIG_VIRTUAL_DHCP,
      peer: { dhcpDns: false },
      rttMs: 0,
    });
    assert.equal(out.status, 0);
    expectHeader(out, "host.test", "10.0.0.1");
    assert.ok(out.net.events.some((event) => event.peer === "dns-gateway"));
    assert.ok(!out.net.events.some((event) => event.peer === "dns-server"));
    console.log("ping-e2e: DHCP without option 6 falls back to gateway DNS ok");
  }

  /* ---------- 4. size / ttl / pattern / pmtudisc ---------- */
  {
    const zero = await runScenario("size-0", ["-c", "1", "-i", "0.01", "-s", "0", "10.0.0.1"], { config: CONFIG_STATIC });
    assert.equal(zero.status, 0);
    expectHeader(zero, "10.0.0.1", "10.0.0.1", 0);
    assert.match(zero.stdout, /8 bytes from 10\.0\.0\.1: icmp_seq=1 ttl=64 time=0\.000 ms/);
    expectSummary(zero, 1, 1, 0);
    assert.equal(zero.net.peer.icmpRequests[0].payload.length, 0);

    const max = await runScenario("size-1472", ["-c", "1", "-i", "0.01", "-s", "1472", "10.0.0.1"], { config: CONFIG_STATIC });
    assert.equal(max.status, 0);
    expectHeader(max, "10.0.0.1", "10.0.0.1", 1472);
    assert.match(max.stdout, /1480 bytes from 10\.0\.0\.1: icmp_seq=1/);
    assert.equal(max.net.peer.icmpRequests[0].totalLen, 1500);
    assert.equal(max.net.peer.icmpRequests[0].payload.length, 1472);
  }
  {
    const out = await runScenario("ttl", ["-c", "1", "-i", "0.01", "-t", "33", "10.0.0.1"], { config: CONFIG_STATIC, peer: { icmpTtl: 41 } });
    assert.equal(out.status, 0);
    assert.equal(out.net.peer.icmpRequests[0].ttl, 33);
    assert.match(out.stdout, /ttl=41 time=0\.000 ms/);
  }
  {
    const out = await runScenario("pattern", ["-c", "1", "-i", "0.01", "-s", "10", "-p", "a1B2", "10.0.0.1"], { config: CONFIG_STATIC });
    assert.equal(out.status, 0);
    const payload = out.net.peer.icmpRequests[0].payload;
    const expected = [0xa1, 0xb2, 0xa1, 0xb2, 0xa1, 0xb2, 0xa1, 0xb2, 0xa1, 0xb2];
    assert.deepEqual([...payload], expected);
  }
  {
    const doOut = await runScenario("pmtu-do", ["-c", "1", "-i", "0.01", "-M", "do", "10.0.0.1"], { config: CONFIG_STATIC });
    assert.equal(doOut.status, 0);
    assert.equal(doOut.net.peer.icmpRequests[0].flags & 0x4000, 0x4000);
    const dontOut = await runScenario("pmtu-dont", ["-c", "1", "-i", "0.01", "--pmtudisc=dont", "10.0.0.1"], { config: CONFIG_STATIC });
    assert.equal(dontOut.status, 0);
    assert.equal(dontOut.net.peer.icmpRequests[0].flags & 0x4000, 0);
    const glued = await runScenario("pmtu-glued", ["-Mdo", "-c1", "-i0.01", "10.0.0.1"], { config: CONFIG_STATIC });
    assert.equal(glued.status, 0);
    assert.equal(glued.net.peer.icmpRequests[0].flags & 0x4000, 0x4000);
    console.log("ping-e2e: -s/-t/-p/-M do,dont semantics ok");
  }

  /* ---------- 5. timeouts, deadlines, scheduling precision ---------- */
  {
    const out = await runScenario("timeout-W", ["-c", "1", "-W", "0.05", "10.0.0.1"], {
      config: CONFIG_STATIC,
      peer: { icmpSilent: true },
    });
    assert.equal(out.status, 1);
    expectHeader(out, "10.0.0.1", "10.0.0.1");
    expectSummary(out, 1, 0, 100);
    expectNoRtt(out);
    assert.match(out.stdout, /time 50ms\n/, `timeout elapsed ${out.elapsed}`);
    assert.ok(out.elapsed >= 49 && out.elapsed <= 55, `-W elapsed ${out.elapsed}`);
    console.log("ping-e2e: per-packet -W timeout precise ok");
  }
  {
    const out = await runScenario("deadline-w", ["-c", "10", "-i", "0.01", "-W", "1", "-w", "0.05", "10.0.0.1"], {
      config: CONFIG_STATIC,
      peer: { icmpSilent: true },
    });
    assert.equal(out.status, 1);
    expectSummary(out, 5, 0, 100);
    expectNoRtt(out);
    assert.match(out.stdout, /time 50ms\n/, `deadline elapsed ${out.elapsed}`);
    assert.ok(out.elapsed >= 49 && out.elapsed <= 55, `-w elapsed ${out.elapsed}`);
    console.log("ping-e2e: -w deadline stops sends/waits precisely ok");
  }
  {
    const out = await runScenario("deadline-caps-arp", ["-c", "3", "-W", "1", "-w", "0.04", "10.0.0.1"], {
      config: CONFIG_STATIC,
      peer: { arp: false },
    });
    assert.equal(out.status, 1);
    expectSummary(out, 1, 0, 100, { errors: 1 });
    expectNoRtt(out);
    assert.match(out.stdout, /time 40ms\n/, `arp deadline elapsed ${out.elapsed}`);
    assert.ok(out.elapsed >= 39 && out.elapsed <= 45, `deadline ARP elapsed ${out.elapsed}`);
    assert.equal(out.net.peer.icmpRequests.length, 0);
  }
  {
    const out = await runScenario("default-infinite-deadline", ["-i", "0.01", "-W", "0.5", "-w", "0.03", "10.0.0.1"], {
      config: CONFIG_STATIC,
      peer: { icmpSilent: true },
    });
    assert.equal(out.status, 1);
    expectSummary(out, 3, 0, 100);
    expectNoRtt(out);
    assert.match(out.stdout, /time 30ms\n/, `infinite deadline elapsed ${out.elapsed}`);
  }
  {
    const out = await runScenario("interval-precision", ["-c", "10", "-i", "0.01", "10.0.0.1"], {
      config: CONFIG_STATIC,
      rttMs: 0,
    });
    assert.equal(out.status, 0);
    expectSummary(out, 10, 10, 0);
    assert.match(out.stdout, /time 90ms\n/, `interval elapsed ${out.elapsed}`);
    assert.ok(out.elapsed === 90, `deterministic interval elapsed ${out.elapsed}`);
    assert.ok(out.guest.waitLog.length >= 8, `wait count ${out.guest.waitLog.length}`);
    assert.ok(out.guest.waitLog.every((waited) => waited === 10), `expected 10ms waits (no 100ms polling), got ${JSON.stringify(out.guest.waitLog)}`);
    console.log("ping-e2e: event-driven 10ms interval waits exactly, elapsed 90ms ok");
  }
  {
    const out = await runScenario("interval-fraction", ["-c", "3", "-i", "0.2", "10.0.0.1"], {
      config: CONFIG_STATIC,
      rttMs: 0,
    });
    assert.equal(out.status, 0);
    assert.ok(out.elapsed === 400, `0.2s interval elapsed ${out.elapsed}`);
    assert.match(out.stdout, /time 400ms\n/);
  }

  /* ---------- 6. output modifiers / diagnostics ---------- */
  {
    const out = await runScenario("quiet", ["-q", "-c", "2", "-i", "0.01", "10.0.0.1"], { config: CONFIG_STATIC });
    assert.equal(out.status, 0);
    expectHeader(out, "10.0.0.1", "10.0.0.1");
    expectSummary(out, 2, 2, 0);
    assert.ok(!out.stdout.includes("64 bytes from"), "quiet suppresses per-packet lines");
  }
  {
    const out = await runScenario("numeric", ["-n", "--numeric", "-c", "1", "-i", "0.01", "10.0.0.1"], { config: CONFIG_STATIC });
    assert.equal(out.status, 0);
    assert.match(out.stdout, /64 bytes from 10\.0\.0\.1: icmp_seq=1/);
  }
  {
    const out = await runScenario("outstanding", ["-O", "-c", "2", "-i", "0.01", "10.0.0.1"], {
      config: CONFIG_STATIC,
      rttMs: 30,
    });
    assert.equal(out.status, 0);
    assert.match(out.stdout, /no answer yet for icmp_seq=1\n/);
    expectSummary(out, 2, 2, 0);
  }
  {
    const out = await runScenario("timestamp", ["-D", "-c", "1", "-i", "0.01", "10.0.0.1"], {
      config: CONFIG_STATIC,
      rttMs: 20,
    });
    assert.equal(out.status, 0);
    assert.match(out.stdout, /^PING 10\.0\.0\.1 \(10\.0\.0\.1\) 56\(84\) bytes of data\.\n/);
    assert.match(out.stdout, /^\[1700000000\.040000\] 64 bytes from 10\.0\.0\.1: icmp_seq=1 ttl=64 time=20\.000 ms\n/m);
    assert.match(out.stdout, /^--- 10\.0\.0\.1 ping statistics ---\n/m);
  }
  {
    const out = await runScenario("audible", ["-a", "-c", "1", "-i", "0.01", "10.0.0.1"], { config: CONFIG_STATIC });
    assert.equal(out.status, 0);
    assert.ok(out.stdout.includes("\x07"), "audible emits BEL");
    assert.match(out.stdout, /\x0764 bytes from 10\.0\.0\.1: icmp_seq=1/);
  }
  {
    const out = await runScenario("verbose-timeout", ["-v", "-c", "1", "-W", "0.03", "10.0.0.1"], {
      config: CONFIG_STATIC,
      peer: { icmpSilent: true },
    });
    assert.equal(out.status, 1);
    assert.match(out.stderr, /ping: verbose: netlib ready: wire=virtual ip=10\.0\.0\.2\/24 gateway=10\.0\.0\.1 dns=auto dhcp=0 stage=5/);
    assert.match(out.stderr, /ping: verbose: target 10\.0\.0\.1 resolved to 10\.0\.0\.1/);
    assert.match(out.stderr, /ping: verbose: options size=56 ttl=64 timeoutMs=30/);
    assert.match(out.stderr, /ping: verbose: request timeout for icmp_seq=1/);
    assert.match(out.stderr, /ping: verbose: done:/);
  }

  /* ---------- 7. preload / flood / adaptive / clustered options ---------- */
  {
    const out = await runScenario("preload", ["-l", "3", "-c", "3", "-W", "0.1", "10.0.0.1"], {
      config: CONFIG_STATIC,
      rttMs: 20,
    });
    assert.equal(out.status, 0);
    expectSummary(out, 3, 3, 0);
    assert.equal(out.net.peer.icmpRequests.length, 3);
    const preTimes = out.net.peer.icmpRequests.map((r) => r.at);
    assert.ok(preTimes.every((t) => t === preTimes[0]), `preload sends all 3 before replies: ${JSON.stringify(preTimes)}`);
    assert.ok(out.elapsed >= 20 && out.elapsed < 80, `preload elapsed ${out.elapsed}`);
  }
  {
    const out = await runScenario("preload-count-cap", ["-l", "5", "-c", "2", "-W", "0.1", "10.0.0.1"], {
      config: CONFIG_STATIC,
      rttMs: 10,
    });
    assert.equal(out.status, 0);
    expectSummary(out, 2, 2, 0);
    assert.equal(out.net.peer.icmpRequests.length, 2);
  }
  {
    const out = await runScenario("flood", ["-f", "-c", "5", "-W", "0.1", "10.0.0.1"], {
      config: CONFIG_STATIC,
      rttMs: 0,
    });
    assert.equal(out.status, 0);
    expectSummary(out, 5, 5, 0);
    assert.equal(out.net.peer.icmpRequests.length, 5);
    const floodTimes = out.net.peer.icmpRequests.map((r) => r.at);
    assert.ok(floodTimes.every((t) => t === floodTimes[0]), `flood zero-interval sends: ${JSON.stringify(floodTimes)}`);
    assert.ok(out.elapsed === 0, `flood elapsed ${out.elapsed}`);
  }
  {
    const out = await runScenario("adaptive", ["-A", "-c", "4", "-W", "0.1", "10.0.0.1"], {
      config: CONFIG_STATIC,
      rttMs: 20,
    });
    assert.equal(out.status, 0);
    expectSummary(out, 4, 4, 0);
    const times = out.net.peer.icmpRequests.map((r) => r.at);
    assert.equal(times.length, 4);
    assert.ok(times[1] - times[0] <= 25, `adaptive spacing ${JSON.stringify(times)}`);
    assert.ok(out.elapsed < 200, `adaptive elapsed ${out.elapsed} (default 1s interval would be >3000ms)`);
    console.log("ping-e2e: preload/flood/adaptive scheduling ok");
  }
  {
    const out = await runScenario("clusters", ["-4nqOc2", "-i0.01", "10.0.0.1"], { config: CONFIG_STATIC });
    assert.equal(out.status, 0);
    expectHeader(out, "10.0.0.1", "10.0.0.1");
    expectSummary(out, 2, 2, 0);
    assert.ok(!out.stdout.includes("64 bytes from"));
    const long = await runScenario("long-equals", ["--count=2", "--interval=0.01", "--timeout=0.5", "--deadline=1", "--size=8", "--ttl=65", "--pattern=00ff", "--pmtudisc=do", "10.0.0.1"], { config: CONFIG_STATIC });
    assert.equal(long.status, 0);
    expectHeader(long, "10.0.0.1", "10.0.0.1", 8);
    expectSummary(long, 2, 2, 0);
    assert.equal(long.net.peer.icmpRequests[0].ttl, 65);
    assert.equal(long.net.peer.icmpRequests[0].flags & 0x4000, 0x4000);
    assert.deepEqual([...long.net.peer.icmpRequests[0].payload], [0, 0xff, 0, 0xff, 0, 0xff, 0, 0xff]);
    const split = await runScenario("long-split", ["--count", "1", "--interval", "0.01", "--verbose", "--", "10.0.0.1"], { config: CONFIG_STATIC });
    assert.equal(split.status, 0);
    assert.match(split.stderr, /ping: verbose: netlib ready/);
    console.log("ping-e2e: clustered/glued/long options ok");
  }

  /* ---------- 8. operand/option ordering, multiple operands ---------- */
  {
    const out = await runScenario("option-after-target", ["10.0.0.1", "-c", "1", "-i", "0.01"], { config: CONFIG_STATIC });
    assert.equal(out.status, 0);
    expectSummary(out, 1, 1, 0);
    const extra = await runScenario("extra-operands", ["-c", "1", "-i", "0.01", "10.0.0.1", "10.0.0.99", "ignored"], { config: CONFIG_STATIC });
    assert.equal(extra.status, 0);
    expectHeader(extra, "10.0.0.1", "10.0.0.1");
    assert.equal(extra.net.peer.icmpRequests.length, 1);
    assert.equal(extra.net.peer.icmpRequests[0].seq, 0);
    const dash = await runScenario("dash-target", ["-c", "1", "--", "-not-an-option"], { config: CONFIG_STATIC });
    assert.equal(dash.status, 2);
    assert.match(dash.stderr, /invalid destination|Name or service not known/);
    assert.ok(!dash.stderr.includes("invalid option"));
    console.log("ping-e2e: option permutation, -- terminator and extra operand handling ok");
  }

  /* ---------- 9. duplicates, partial loss, unreachable ---------- */
  {
    const out = await runScenario("duplicate", ["-c", "2", "-i", "0.05", "-W", "0.3", "10.0.0.1"], {
      config: CONFIG_STATIC,
      rttMs: 10,
      peer: { icmpDuplicateDelayMs: 30 },
    });
    assert.equal(out.status, 0);
    assert.match(out.stdout, /64 bytes from 10\.0\.0\.1: icmp_seq=1 ttl=64 time=\d+\.000 ms \(DUP!\)/);
    expectSummary(out, 2, 2, 0, { duplicates: 1 });
    console.log("ping-e2e: duplicate reply output and stats ok");
  }
  {
    const out = await runScenario("partial-loss", ["-c", "4", "-i", "0.01", "-W", "0.05", "10.0.0.1"], {
      config: CONFIG_STATIC,
      rttMs: 0,
      peer: { dropIcmpSeqs: [1] },
    });
    assert.equal(out.status, 0);
    assert.match(out.stdout, /icmp_seq=1 /);
    assert.match(out.stdout, /icmp_seq=3 /);
    assert.match(out.stdout, /icmp_seq=4 /);
    expectSummary(out, 4, 3, 25);
    assert.match(out.stdout, /rtt min\/avg\/max\/mdev = 0\.000\/0\.000\/0\.000\/0\.000 ms/);
    const dead = await runScenario("all-lost", ["-c", "2", "-i", "0.01", "-W", "0.02", "10.0.0.1"], {
      config: CONFIG_STATIC,
      peer: { icmpSilent: true },
    });
    assert.equal(dead.status, 1);
    expectSummary(dead, 2, 0, 100);
    expectNoRtt(dead);
    console.log("ping-e2e: partial loss statistics and exit codes ok");
  }
  {
    const out = await runScenario("unreachable", ["-c", "2", "-i", "0.01", "-W", "0.05", "10.0.0.1"], {
      config: CONFIG_STATIC,
      rttMs: 0,
      peer: { unreachableSeqs: [0] },
    });
    assert.equal(out.status, 0);
    assert.match(out.stdout, /From 10\.0\.0\.1: icmp_seq=1 Destination Host Unreachable/);
    assert.match(out.stdout, /icmp_seq=2 ttl=64/);
    expectSummary(out, 2, 1, 50, { errors: 1 });
    const only = await runScenario("unreachable-only", ["-c", "1", "-W", "0.05", "10.0.0.1"], {
      config: CONFIG_STATIC,
      peer: { unreachableSeqs: [0] },
    });
    assert.equal(only.status, 1);
    assert.match(only.stdout, /Destination Host Unreachable/);
    expectSummary(only, 1, 0, 100, { errors: 1 });
    expectNoRtt(only);
    console.log("ping-e2e: ICMP unreachable output/summary/exit code ok");
  }

  /* ---------- 10. resolution / initialization failures ---------- */
  {
    const out = await runScenario("unresolved", ["-c", "1", "-W", "0.05", "missing.invalid"], {
      config: CONFIG_STATIC,
      peer: { dnsNoAnswerNames: ["missing.invalid"] },
    });
    assert.equal(out.status, 2);
    assert.match(out.stderr, /missing\.invalid: Name or service not known/);
    assert.equal(out.stdout, "");
    assert.equal(out.net.peer.icmpRequests.length, 0);
    assert.ok(out.net.events.some((event) => event.peer === "dns-gateway" || event.peer === "dns-public" || event.peer === "dns-server"));
  }
  {
    const out = await runScenario("dns-timeout", ["-c", "1", "-W", "0.02", "slow.invalid"], {
      config: CONFIG_STATIC,
      peer: { dns: "silent" },
    });
    assert.equal(out.status, 2);
    assert.match(out.stderr, /Temporary failure in name resolution|timeout/i);
    assert.equal(out.stdout, "");
  }
  {
    const out = await runScenario("init-bad-config", ["-c", "1", "10.0.0.1"], {
      config: "wire=bogus\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\n",
    });
    assert.equal(out.status, 2);
    assert.match(out.stderr, /network initialization failed: status=-7 \(invalid argument\) stage=1 \(config\)/);
    assert.equal(out.net.peer.icmpRequests.length, 0);
  }
  {
    const out = await runScenario("init-dhcp-timeout", ["-c", "1", "10.0.0.1"], {
      config: CONFIG_RADIO_DHCP,
      peer: { dhcpMode: "silent" },
    });
    assert.equal(out.status, 2);
    assert.match(out.stderr, /network initialization failed: status=-4 \(timeout\) stage=3 \(dhcp\)/);
    assert.equal(out.stdout, "");
    console.log("ping-e2e: resolution and initialization failures exit 2 ok");
  }

  for (const [signal, silent, at, expected] of [[2, false, 120, 0], [2, true, 100, 1], [15, false, 120, 0]]) {
    const out = await runScenario(`signal ${signal} ${silent ? 'without' : 'with'} reply`, ['-c', '5', '-i', '0.5', '-W', '0.2', '10.0.0.1'], {
      config: CONFIG_STATIC, rttMs: 10, signalAtMs: at, signalNumber: signal, peer: { icmpSilent: silent },
    });
    assert.equal(out.status, expected, out.stderr);
    assert.equal(out.stderr, '');
    expectSummary(out, 1, silent ? 0 : 1, silent ? 100 : 0);
    if (silent) expectNoRtt(out);
    else assert.match(out.stdout, /64 bytes from 10\.0\.0\.1: icmp_seq=1/);
    assert.equal(out.net.peer.icmpRequests.length, 1, 'no further send after SIGINT');
    assert.equal(out.elapsed, at);
    assert.ok(out.services.has(84));
  }
  console.log('ping-e2e: SIGINT/SIGTERM preserve statistics and exit status');
  console.log(`ping-e2e: ${passed} local command checks passed`);
}

try {
  image = compileCommand('ping', scratch, { libraries: [compileNetlib(scratch),
    compileLibrary('time', [path.join(repo, 'Driver/Time/time.obr')], scratch)] });
  if (importsOf(image.bytes).some(symbol => symbol.moduleName === 'obr.sys.print')) {
    image.libraries.push(compileLibrary('obr.sys.print', [path.join(repo, 'Compiler/ObrCompiler/lib/obr/sys/print.obr')], scratch));
  }
  await main();
} finally {
  removeScratch(scratch);
}
