import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { compileStreamFixture, runProcessFixture } from "../../../../Toolchain/fixtures/nic-stream.mjs";

const cases = [
  ["dhcpcheck", ["dhcp"], false],
  ["dnscheck", ["dns"], true],
  ["httpcheck", ["http"], false],
  ["httpreqcheck", ["http", "httpreq"], true],
  ["mcpcheck", ["mcp"], false],
  ["ssecheck", ["nicsse", "dhcp", "dns", "http", "httpreq", "https", "tls", "x509"], true],
  ["tcpcheck", [], true],
];

for (const [name, modules, network] of cases) {
  test(`${name}: retained Obr assertions on ZCP3`, () => {
    const source = readFileSync(new URL(`./Fixtures/${name}.obr`, import.meta.url), "utf8");
    const sources = ["networkspace", ...modules].map(unit => `Driver/Nic/${unit}.obr`);
    const image = compileStreamFixture(source, { network, sources });
    let status;
    runProcessFixture(image, (op, input, words) => {
      if (op === 4) { status = Number(input.readBigInt64LE()); return 0; }
      if (op === 41) return words(1_000_000_000, 0);
      assert.fail(`unexpected service ${op}`);
    }, []);
    assert.equal(status, 0, `Obr assertion ${status}`);
  });
}
