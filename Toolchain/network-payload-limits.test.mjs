/**
 * L55 guard: protocol stacks do not shrink payloads at sample limits.
 * UDP uses IPv4 fragmentation up to 65507 B, TCP receives full IPv4 frames,
 * DNS accepts 16-bit-sized replies, and HTTP has no fixed 8 KiB line/64 KiB
 * message ceiling.
 */
import assert from "node:assert/strict";
import console from "node:console";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");
const net = read("Driver/Nic/net.obr");
const netMr = read("Driver/Nic/net.mr");
const tcp = read("Driver/Nic/tcp.obr");
const dns = read("Driver/Nic/dns.obr");
const dnsMr = read("Driver/Nic/dns.mr");
const http = read("Driver/Nic/http.obr");
const httpMr = read("Driver/Nic/http.mr");
const harness = read("ZerOS-PRO/Hardware/Nic/Test/nontcp-fault-e2e.mjs");
const tcpE2E = read("ZerOS-PRO/Hardware/Nic/Test/tcp-window-e2e.mjs");
const httpCheck = read("Driver/Nic/httpcheck.obr");

assert.ok(!net.includes("length > 1472L"), "net UDP no longer rejects above 1472");
assert.ok(net.includes("const long UdpPayloadMax = 65507L;"), "net UDP supports IPv4 maximum payload");
assert.ok(net.includes("buildUdpFragment") && net.includes("udpFragmentTake"), "UDP send/receive fragmentation and reassembly present");
assert.ok(net.includes("udpMapMark") && net.includes("udpMapClear"), "UDP reassembly tracks fragments with out-of-order bitmap");
assert.ok(net.includes("UdpMapAt = net::UdpPayloadAt"), "UDP buffer layout follows public payload offset");
assert.ok(netMr.includes("const long UdpPayloadAt = 2491648L;"), "net header publishes the larger UDP payload offset");
assert.ok(!netMr.includes("<=1472"), "net header no longer documents 1472 cap");
assert.ok(net.includes("udpChecksumSum") && net.includes("udpChecksumFor"), "full-datagram UDP checksum computed across fragments");

assert.ok(!tcp.includes("4200L"), "TCP no longer uses a 4200-byte frame buffer");
const layout = read("ZerOS-PRO/Hardware/Machine/MachineLayout.generated.ts");
const field = (source, name) => Number(new RegExp(`\\b${name} = (\\d+)L?;`).exec(source)?.[1]);
const frameStart = field(tcp, 'TcpRxFrame');
const frameEnd = frameStart + (field(tcp, 'TcpRxMax') + 8) * 8;
assert.ok(frameStart >= field(layout, 'UserImageLimitBits') - field(layout, 'DataFloorBits'),
  'RX must not overwrite the relocated PIE stack, scratch, frame pointer, statics or heap');
assert.ok(frameEnd <= field(tcp, 'TcpRingBase'), 'a full ZNC2 batch including the length must fit before the first receive ring');
assert.ok(tcp.includes("const long TcpRxMax = 65549L;"), "TCP receive capacity matches IPv4 16-bit total length");
assert.ok(tcp.includes("nic::recvWait(rx, TcpRxMax"), "TCP receive passes protocol-sized capacity");
assert.ok(tcpE2E.includes("testLargeSingleFrame") && tcpE2E.includes("6000"), "TCP E2E delivers one 6000-byte payload frame past old 4200 cap");

assert.ok(!dnsMr.includes("const long PayloadMax = 512L;"), "DNS no longer caps queries at 512");
assert.ok(dnsMr.includes("const long PayloadMax = 65535L;"), "DNS query cap is 16-bit protocol maximum");
assert.ok(!dns.includes("length > 2048L"), "DNS read no longer rejects replies above 2048");
assert.ok(dns.includes("length > 65535L"), "DNS read accepts full 16-bit message length");
assert.ok(dns.includes("const long DnsReplyAt = net::UdpPayloadAt;"), "DNS reads from relocated UDP payload area");

assert.ok(!httpMr.includes("LineMax") && !httpMr.includes("MessageMax"), "HTTP header removed fixed line/message caps");
assert.ok(!http.includes("http::LineMax") && !http.includes("http::MessageMax"), "HTTP implementation removed fixed cap checks");
assert.ok(http.includes("while (index < count)") && http.includes("if (index + 1L >= count)"), "HTTP CRLF scan is bounded only by caller count");
assert.ok(httpCheck.includes("9001L") && httpCheck.includes("70000L"), "HTTP fixture exercises >8000 line and 70000 body");

assert.ok(harness.includes("udpbig") && harness.includes("9000"), "UDP E2E crosses 1472/4200 with 9000-byte fragmented echo");
assert.ok(harness.includes("dnsBig") && harness.includes("140"), "DNS E2E serves a >2048-byte reply");
assert.ok(harness.includes("httplong") && harness.includes("70000"), "HTTP E2E parses/encodes >8000-byte lines and 70000-byte body");

console.log("network-payload-limits: UDP fragmentation 65507B, TCP 65549B frame, DNS 65535B msg, HTTP unbounded line/body");
