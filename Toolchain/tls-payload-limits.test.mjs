/**
 * L56 guard: TLS no longer cuts application data at 4 KiB or 1460 B, HTTPS no
 * longer receives in 4 KiB chunks, and handshake assembly/transcript buffers
 * grow on demand instead of being capped by fixed 45/48 KiB windows.
 */
import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { compileStreamFixture, runProcessFixture } from "./fixtures/nic-stream.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");
const tls = read("Driver/Nic/tls.obr");
const https = read("Driver/Nic/https.obr");

assert.match(tls, /const long TlsPlainLimit = 16384L;/, "TLS record plaintext limit is RFC 8446 2^14");
assert.ok(!tls.includes("chunk > 4096L"), "TLS send no longer splits at 4096 bytes");
assert.ok(!tls.includes("chunk > 1460L"), "TLS wire no longer splits at 1460 bytes");
assert.ok(tls.includes("count < 0L || count > TlsPlainLimit"), "tlsSeal accepts up to 2^14 plaintext");
assert.ok(tls.includes("obr::abi::alloc(plainBytes)") && tls.includes("obr::abi::alloc(recordBytes)"), "tlsSeal uses dynamic record scratch");
assert.ok(!tls.includes("HsAsmMax"), "fixed 45 KiB handshake assembly cap removed");
assert.ok(tls.includes("tlsHsEnsure") && tls.includes("tlsTrEnsure"), "handshake/transcript grow dynamically");
assert.ok(tls.includes("off > 0L") && tls.includes("tlsCopy(workspace + tls::RxAt, workspace + tls::RxAt + off"), "TLS Rx window compacts consumed records");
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

const fixture = read("Toolchain/fixtures/nic-stream-tls-records.obr");
const source = `#VERSION 2\nimport networkspace;\n${tls}\n${fixture}`;
const image = compileStreamFixture(source, { network: false, sources: ["Driver/Nic/networkspace.obr", "Driver/Nic/x509.obr"] });
const payload = Buffer.from(Array.from({ length: 60000 }, (_, i) => (19 + i * 37) & 255));
const key = Buffer.from(Array.from({ length: 16 }, (_, i) => i + 11));
function nonce(sequence) {
  const iv = Buffer.from(Array.from({ length: 12 }, (_, i) => i + 41));
  iv[11] ^= sequence;
  return iv;
}

function seal(data, sequence, padding = 0) {
  const plaintext = Buffer.concat([data, Buffer.of(23), Buffer.alloc(padding)]);
  const header = Buffer.of(23, 3, 3, (plaintext.length + 16) >> 8, (plaintext.length + 16) & 255);
  const cipher = createCipheriv("aes-128-gcm", key, nonce(sequence));
  cipher.setAAD(header);
  return Buffer.concat([header, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

function run(mode, inbound = Buffer.alloc(0), failAt = -1) {
  // Exact-length, disjoint mappings catch writes into the alignment padding
  // that a single page-rounded pool would silently accept.
  const start = 0x1000000000000000n;
  const sizes = [6291456];
  if (mode === 0) {
    for (const length of [16384, 16384, 16384, 10848]) sizes.push(length + 1, length + 22);
  }
  const mappings = sizes.map((size, index) => ({
    start: start + BigInt(index) * 0x800000n, memory: Buffer.alloc(size),
    readable: true, writable: true, executable: false,
  }));
  const allocated = new Map();
  const records = [];
  const clocks = 1_000_000_000;
  let offset = 0;
  let initial = true;
  let next = 0;
  let status;
  runProcessFixture(image, (op, input, words) => {
    const arg = i => input.readBigUInt64LE(i * 8);
    switch (op) {
      case 4: status = Number(arg(0)); return 0;
      case 7: {
        assert.equal(arg(0), 0n);
        if (initial) { initial = false; return words(8, mode); }
        const bytes = inbound.subarray(offset, offset + Number(arg(1)));
        offset += bytes.length;
        return Buffer.concat([words(bytes.length), bytes]);
      }
      case 8:
        assert.equal(arg(0), 1n);
        assert.equal(Number(arg(1)), input.length - 16);
        records.push(input.subarray(16));
        return words(arg(1));
      case 18: {
        const size = arg(2);
        assert.equal(size, BigInt(sizes[next]));
        const base = mappings[next].start;
        if (next++ === failAt) return 6; // ZKABI2 RESOURCE
        allocated.set(base, size);
        return words(base);
      }
      case 19:
        assert.equal(allocated.get(arg(0)), arg(1));
        allocated.delete(arg(0));
        return 0;
      case 41: return words(clocks, 0);
      default: assert.fail(`unexpected ZKABI2 operation ${op}`);
    }
  }, mappings);
  assert.equal(next, failAt < 0 ? sizes.length : failAt + 1);
  assert.equal(status, failAt < 0 ? 0 : 5, `guest TLS record assertion ${status}`);
  assert.deepEqual([...allocated], [[start, 6291456n]], "record scratch is released");
  return records;
}

test("TLS record allocation failure releases any plaintext and sends nothing", () => {
  for (const index of [1, 2]) assert.deepEqual(run(0, Buffer.alloc(0), index), []);
});

test("TLS sends 60 KB with complete 16 KiB records and rejects invalid lengths", () => {
  const records = run(0);
  assert.deepEqual(records.map(record => record.length), [16406, 16406, 16406, 10870]);
  const result = records.map((record, sequence) => {
    assert.equal(record.readUInt16BE(3), record.length - 5);
    const decipher = createDecipheriv("aes-128-gcm", key, nonce(sequence));
    decipher.setAAD(record.subarray(0, 5));
    decipher.setAuthTag(record.subarray(-16));
    const plain = Buffer.concat([decipher.update(record.subarray(5, -16)), decipher.final()]);
    assert.equal(plain.at(-1), 23);
    return plain.subarray(0, -1);
  });
  assert.deepEqual(Buffer.concat(result), payload);
});

test("TLS reads 60 KB across TCP fragments, including the maximum padded record", () => {
  const records = [];
  for (let at = 0; at < payload.length; at += 16384) {
    records.push(seal(payload.subarray(at, at + 16384), records.length, at === 0 ? 239 : 0));
  }
  assert.deepEqual(run(1, Buffer.concat(records)), []);
});

test("TLS rejects bad tags, truncation and record limits before delivering plaintext", () => {
  const record = seal(payload.subarray(0, 9000), 0);
  record[record.length - 1] ^= 1;
  assert.deepEqual(run(2, record), []);
  assert.deepEqual(run(3, record.subarray(0, -1)), []);
  assert.deepEqual(run(3, seal(payload.subarray(0, 16385), 0)), []);
  assert.deepEqual(run(3, Buffer.of(23, 3, 3, 65, 1)), []); // 2^14 + 257 bytes
});
