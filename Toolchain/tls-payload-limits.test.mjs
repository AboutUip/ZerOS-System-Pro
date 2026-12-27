/**
 * L56 guard: TLS no longer cuts application data at 4 KiB or 1460 B, HTTPS no
 * longer receives in 4 KiB chunks, and handshake assembly/transcript buffers
 * grow on demand instead of being capped by fixed 45/48 KiB windows.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");
const tls = read("Driver/Nic/tls.obr");
const https = read("Driver/Nic/https.obr");
const harness = read("ZerOS-PRO/Hardware/Nic/Test/nontcp-fault-e2e.mjs");

assert.match(tls, /const long TlsPlainLimit = 16384L;/, "TLS record plaintext limit is RFC 8446 2^14");
assert.ok(!tls.includes("chunk > 4096L"), "TLS send no longer splits at 4096 bytes");
assert.ok(!tls.includes("chunk > 1460L"), "TLS wire no longer splits at 1460 bytes");
assert.ok(tls.includes("count < 0L || count > TlsPlainLimit"), "tlsSeal accepts up to 2^14 plaintext");
assert.ok(tls.includes("obr::proc::alloc(home, plainBits)") && tls.includes("obr::proc::alloc(home, recordBits)"), "tlsSeal uses dynamic record scratch");
assert.ok(!tls.includes("HsAsmMax"), "fixed 45 KiB handshake assembly cap removed");
assert.ok(tls.includes("tlsHsEnsure") && tls.includes("tlsTrEnsure"), "handshake/transcript grow dynamically");
assert.ok(tls.includes("off > 0L") && tls.includes("tlsCopy(home + tls::RxAt, home + tls::RxAt + off * 8L"), "TLS Rx window compacts consumed records");
assert.ok(!tls.includes("while (spins < 48L)") && !tls.includes("while (spins < 32L)"), "fixed TLS spin budgets removed");
assert.ok(tls.includes("if (recBytes > TlsPendingMax)"), "deferred Finished record is bounded explicitly");

assert.ok(https.includes("const long RawMax = 16384L;"), "HTTPS raw window accepts a full TLS record");
assert.ok(!https.includes("rawLen + 4096L > RawMax"), "HTTPS no longer limits fill to 4096 bytes");
assert.ok(!https.includes("if (room > 4096L)"), "HTTPS headers no longer fetch 4096-byte chunks");
assert.ok(https.includes("long room = RawMax - rawLen;"), "HTTPS asks for the whole free raw window");
assert.ok(https.includes("tls::recv(home, conn, scratch, room, timeoutMs)"), "HTTPS passes full window to TLS receive");
assert.ok(!https.includes("while (guard < 8L)"), "HTTPS read no longer uses a fixed eight-round guard");
assert.ok(https.includes("unread >= 8192L"), "HTTPS read drains a full 8 KiB unread window instead of spinning");
assert.ok(!https.includes("spins < 32L"), "HTTPS request no longer uses a fixed 32-round guard");

assert.ok(harness.includes('request.url === "/large"'), "E2E fixture serves a large HTTPS body");
assert.ok(harness.includes("60000") && harness.includes("post9000"), "E2E covers 60 KB receive and 9 KB send");
assert.ok(harness.includes("record.length > 4096"), "E2E inspects on-wire TLS record length > 4096");

console.log("tls-payload-limits: 2^14 TLS records, dynamic handshake/transcript, HTTPS full-window receive, >4K on-wire/60K E2E fixtures");
