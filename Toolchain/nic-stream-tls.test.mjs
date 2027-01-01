import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { X509Certificate } from "node:crypto";
import { compileStreamFixture, runProcessFixture } from "./fixtures/nic-stream.mjs";

const image = compileStreamFixture(`#VERSION 2
import tls;
import x509;
import networkspace;
import obr.abi.core;
import memory;
deRfun main(): long {
  long workspace = network::workspace();
  if (workspace == 0L) return 249L;
  array[long, 1024] body;
  long at = (long)&body[0];
  long count = obr::abi::read(0L, at, 8192L);
  if (count < 0L) return 250L;
  if (count == 0L) {
    long result = tls::check(workspace);
    return result == 0L ? 0L : 0L - result;
  }
  long name = memory::loadOctet(at);
  string host = name == 1L ? "ec256.test" : (name == 2L ? "ec384.test" : "server.test");
  long state = x509::create(workspace, host, "/etc/ssl/certs/ca-bundle.pem");
  if (state == 0L) return 251L;
  long verified = x509::verifyChain(workspace, state, at + 1L, count - 1L);
  x509::destroy(workspace, state);
  return verified == 0L ? 0L : 1L;
}
`, { sources: ["Driver/Nic/tls.obr", "Driver/Nic/x509.obr", "Driver/Nic/networkspace.obr"] });

const certificate = name => readFileSync(new URL(`./tls-verify-fixtures/${name}.pem`, import.meta.url));
const ca = certificate("ca-bundle");
const u24 = length => Buffer.from([length >> 16, length >> 8 & 255, length & 255]);
function chain(names) {
  const list = Buffer.concat(names.map(name => {
    const der = new X509Certificate(certificate(name)).raw;
    return Buffer.concat([u24(der.length), der, Buffer.alloc(2)]);
  }));
  return Buffer.concat([Buffer.alloc(1), u24(list.length), list]);
}

function run(input) {
  const start = 0x1000000000000000n;
  const mappings = [6291456, 73728, 65536].map((size, index) => ({
    start: start + BigInt(index) * 0x800000n,
    memory: Buffer.alloc(size), readable: true, writable: true, executable: false,
  }));
  let next = 0;
  let fileOffset = 0;
  let fileOpen = false;
  let status;
  const allocations = new Map();
  runProcessFixture(image, (op, data, words) => {
    const arg = i => data.readBigUInt64LE(i * 8);
    switch (op) {
      case 4:
        status = Number(arg(0));
        return 0;
      case 5:
        assert.equal(data.subarray(16).toString(), "/etc/ssl/certs/ca-bundle.pem");
        assert.equal(fileOpen, false);
        fileOpen = true;
        return words(3);
      case 6:
        assert.equal(arg(0), 3n);
        assert.equal(fileOpen, true);
        fileOpen = false;
        return 0;
      case 7: {
        const count = Number(arg(1));
        const data = arg(0) === 0n ? input : ca.subarray(fileOffset, fileOffset + count);
        if (arg(0) !== 0n) {
          assert.ok(fileOpen && arg(0) === 3n);
          fileOffset += data.length;
        }
        assert.ok(data.length <= count);
        return Buffer.concat([words(data.length), data]);
      }
      case 18: {
        const size = arg(2);
        const mapping = mappings[next++];
        assert.equal(size, BigInt(mapping.memory.length));
        const ptr = mapping.start;
        allocations.set(ptr, size);
        return words(ptr);
      }
      case 19:
        assert.equal(allocations.get(arg(0)), arg(1));
        allocations.delete(arg(0));
        return 0;
      case 41:
        return words(0, BigInt(Date.UTC(2030, 0, 1)) * 1_000_000n);
      default:
        assert.fail(`unexpected certificate service ${op}`);
    }
  }, mappings);
  assert.equal(fileOpen, false);
  assert.deepEqual([...allocations], [[start, 6291456n]], "only the process workspace remains mapped");
  return status;
}

test("TLS Obr primitives still match the existing protocol vectors under ZCP3", () => {
  const result = run(Buffer.alloc(0));
  assert.equal(result, 0, `TLS known-answer vector returned ${result}`);
});

for (const [leaf, intermediate, host, want] of [
  ["leaf-rsa2048", "inter-rsa", 0, 0],
  ["leaf-rsa2048-tampered", "inter-rsa", 0, 1],
  ["leaf-ec256", "inter-ec256", 1, 0],
  ["leaf-ec384", "inter-ec384", 2, 0],
  ["leaf-wronghost", "inter-rsa", 0, 1],
]) {
  test(`guest certificate validation: ${leaf}`, () =>
    assert.equal(run(Buffer.concat([Buffer.from([host]), chain([leaf, intermediate])])), want));
}
