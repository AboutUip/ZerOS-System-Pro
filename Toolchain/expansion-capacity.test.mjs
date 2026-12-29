/**
 * L76 regression: expansion ports grow beyond the reference 4 and protocol
 * names are no longer rejected/truncated at 64 characters.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");
const configSource = read("ZerOS-PRO/Hardware/Motherboard/Config/ExpansionConfig.ts");
const portSource = read("ZerOS-PRO/Hardware/Motherboard/Slot/Expansion/ExpansionPort.ts");
assert.ok(!configSource.includes("DeviceProtocolMaxLength = 64"), "protocol name cap removed");
assert.ok(configSource.includes("DeviceProtocolMaxLength = Number.MAX_SAFE_INTEGER"));
assert.ok(!portSource.includes("[null, null, null, null]"), "port table no longer a fixed 4-element literal");
assert.ok(portSource.includes("export function Capacity(): number"));
assert.ok(portSource.includes("while (ports.length <= index)"));

const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as P } from "./Slot/Expansion/ExpansionPort";
      export const Slot = P.Hardware.Motherboard.Slot;`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Motherboard"),
    sourcefile: "expansion-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { Slot } = module;

function provider(protocol) {
  return {
    ProviderId: "TestDev",
    ProviderVendor: "ZerOS-Team",
    ActiveProtocol: "ZXD2",
    DeviceProtocol: protocol,
    Load() {},
    Boot() {},
    Exchange(_direction, payload) {
      return new Uint8Array(payload);
    },
  };
}

const longName = "P".repeat(200);
assert.equal(Slot.Capacity(), 4);
for (let index = 0; index < 5; index += 1) {
  Slot.Bind(index, provider(index === 4 ? longName : `DEV${String(index)}`));
}
assert.equal(Slot.Capacity(), 5, "binding port 4 grows capacity");
Slot.Load(4);
Slot.Boot(4);
assert.equal(Slot.State(4), 2);
assert.equal(Slot.Identity(4, 0), "P".charCodeAt(0));
assert.equal(Slot.Identity(4, 150), "P".charCodeAt(0), "protocol name beyond 64 readable");
assert.equal(Slot.Identity(4, 200), 0, "past string end returns 0");
const payload = new Uint8Array(5000).fill(7);
const echoed = Slot.Exchange(4, 0, payload);
assert.ok(echoed.length === 5000 && echoed[4999] === 7);
assert.throws(() => Slot.Bind(-1, provider("X")), /扩展口编号/);
assert.throws(() => Slot.Bind(1.5, provider("X")), /扩展口编号/);
assert.throws(() => Slot.FieldChar(4, 0, 10000000000000000000), /偏移超出范围/);

console.log("expansion-capacity: ports grow beyond 4; protocol names beyond 64 chars preserved/readable; dynamic port capacity verified");
