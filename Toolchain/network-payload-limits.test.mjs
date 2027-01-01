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
const stream = read("Toolchain/nic-stream.test.mjs");
const httpCheck = read("ZerOS-PRO/Hardware/Nic/Test/Fixtures/httpcheck.obr");
const dnsCheck = read("ZerOS-PRO/Hardware/Nic/Test/Fixtures/dnscheck.obr");

assert.ok(!net.includes("length > 1472L"), "net UDP no longer rejects above 1472");
assert.ok(net.includes("const long UdpPayloadMax = 65507L;"), "net UDP supports IPv4 maximum payload");
assert.ok(net.includes("buildUdpFragment") && net.includes("udpFragmentTake"), "UDP send/receive fragmentation and reassembly present");
assert.ok(net.includes("udpMapMark") && net.includes("udpMapClear"), "UDP reassembly tracks fragments with out-of-order bitmap");
assert.ok(netMr.includes("const long UdpPayloadBytes = 65535L;"), "private UDP workspace can hold the full IPv4 payload");
assert.ok(!netMr.includes("<=1472"), "net header no longer documents 1472 cap");
assert.ok(net.includes("udpChecksumSum") && net.includes("udpChecksumFor"), "full-datagram UDP checksum computed across fragments");

assert.ok(!tcp.includes("4200L"), "TCP no longer uses a 4200-byte frame buffer");
assert.ok(tcp.includes("const long TcpRxMax = 65549L;"), "TCP receive capacity matches IPv4 16-bit total length");
assert.ok(tcp.includes("nic::recvWait(rx, TcpRxMax"), "TCP receive passes protocol-sized capacity");
assert.ok(stream.includes("6000-byte TCP segment"), "TCP E2E delivers one 6000-byte payload frame past old 4200 cap");

assert.ok(!dnsMr.includes("const long PayloadMax = 512L;"), "DNS no longer caps queries at 512");
assert.ok(dnsMr.includes("const long PayloadMax = 65535L;"), "DNS query cap is 16-bit protocol maximum");
assert.ok(!dns.includes("length > 2048L"), "DNS read no longer rejects replies above 2048");
assert.ok(dns.includes("length > 65535L"), "DNS read accepts full 16-bit message length");
assert.ok(dns.includes("net::udpData()"), "DNS reads the delivered UDP payload");

assert.ok(!httpMr.includes("LineMax") && !httpMr.includes("MessageMax"), "HTTP header removed fixed line/message caps");
assert.ok(!http.includes("http::LineMax") && !http.includes("http::MessageMax"), "HTTP implementation removed fixed cap checks");
assert.ok(http.includes("while (index < count)") && http.includes("if (index + 1L >= count)"), "HTTP CRLF scan is bounded only by caller count");
assert.ok(httpCheck.includes("9001L") && httpCheck.includes("70000L"), "HTTP fixture exercises >8000 line and 70000 body");

assert.ok(stream.includes("9000-byte checksummed datagram"), "UDP E2E reassembles 9000 bytes across IP fragments");
assert.ok(dnsCheck.includes("140L"), "DNS fixture parses a >2048-byte reply");

console.log("network-payload-limits: UDP fragmentation 65507B, TCP 65549B frame, DNS 65535B msg, HTTP unbounded line/body");

// Execute the C4 guest boundary and rejection cases, rather than accepting
// the presence of source constants or fixture labels as runtime evidence.
await import("./nic-stream.test.mjs");
await import("../ZerOS-PRO/Hardware/Nic/Test/protocol-fixtures.test.mjs");
