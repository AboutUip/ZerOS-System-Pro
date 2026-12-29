/**
 * L84 regression: sandbox text/fault budgets and guest core are configurable
 * runtime capacities, not fixed 4096 bytes / 256 chars / core 1.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");
const config = read("ZerOS-PRO/Hardware/Sandbox/Config/SandboxConfig.ts");
const runtimeSource = read("ZerOS-PRO/Hardware/Sandbox/Bootstrap/SandboxRuntime.ts");

assert.ok(!config.includes("TextMax: 4096"), "sandbox text budget no longer fixed at 4096");
assert.ok(!config.includes("FaultMax: 256"), "sandbox fault budget no longer fixed at 256");
assert.ok(!config.includes("GuestCore: 1,"), "sandbox guest core no longer hardcoded to 1");
assert.ok(config.includes("GuestCore: Math.max(1, Machine.CoreCount - 1)"), "sandbox default guest core derives from machine layout");
assert.ok(config.includes("TextMax: Number.MAX_SAFE_INTEGER"));
assert.ok(config.includes("FaultMax: Number.MAX_SAFE_INTEGER"));
assert.ok(runtimeSource.includes("createSandboxRuntime(options: SandboxRuntimeOptions = {})"));
assert.ok(runtimeSource.includes("options.guestCore"));
assert.ok(runtimeSource.includes("text.length + count > textMax"));
assert.ok(runtimeSource.includes("fault.length > faultMax"));

const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as ConfigRoot } from "./Sandbox/Config/SandboxConfig";
      import { ZerOS as RuntimeRoot } from "./Sandbox/Bootstrap/SandboxRuntime";
      import { ZerOS as MachineRoot } from "./Machine/MachineLayout.generated";
      export const Config = ConfigRoot.Hardware.Sandbox.SandboxConfig;
      export const createSandboxRuntime = RuntimeRoot.Hardware.Sandbox.createSandboxRuntime;
      export const Machine = MachineRoot.Hardware.Machine;`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware"),
    sourcefile: "sandbox-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { Config, createSandboxRuntime, Machine } = module;

function word(bytes) {
  const out = new Uint8Array(8);
  for (let index = 0; index < bytes.length && index < 8; index += 1) out[index] = bytes[index];
  return out;
}
function readWord(bytes) {
  let value = 0n;
  for (let index = 0; index < bytes.length; index += 1) value += BigInt(bytes[index] ?? 0) << BigInt(index * 8);
  return value;
}
function append(runtime, text) {
  let last = 0n;
  for (let at = 0; at < text.length; at += 6) {
    const piece = text.slice(at, at + 6);
    const bytes = [Config.CommandAppend, piece.length];
    for (let i = 0; i < piece.length; i += 1) bytes.push(piece.charCodeAt(i));
    last = readWord(runtime.exchangeWord(0, word(bytes)));
  }
  return last;
}
function query(runtime, code, extra = 0) {
  return readWord(runtime.exchangeWord(1, word([code, extra])));
}

/* Defaults derive from configuration/machine, and >4096 text is accepted. */
const defaultRuntime = createSandboxRuntime();
assert.equal(defaultRuntime.textMax, Number.MAX_SAFE_INTEGER);
assert.equal(defaultRuntime.faultMax, Number.MAX_SAFE_INTEGER);
assert.equal(defaultRuntime.guestCore, Math.max(1, Machine.CoreCount - 1));
assert.equal(defaultRuntime.guestCore, 15);
const large = "x".repeat(4200);
assert.equal(append(defaultRuntime, large), 4200n);
assert.equal(query(defaultRuntime, Config.QueryTextLength), 4200n);

/* Custom capacities and core are honored. */
const custom = createSandboxRuntime({ textMax: 8, faultMax: 5, guestCore: 7 });
assert.equal(custom.textMax, 8);
assert.equal(custom.faultMax, 5);
assert.equal(custom.guestCore, 7);
assert.equal(append(custom, "halt\n"), 5n);
assert.equal(readWord(custom.exchangeWord(0, word([Config.CommandRun]))), 2n);
const pending = custom.takeLaunch();
assert.ok(pending !== null);
assert.deepEqual(pending.lines, ["halt"]);
/* Budget overflow rejects the whole append without changing existing text. */
custom.exchangeWord(0, word([Config.CommandReset]));
assert.equal(append(custom, "12345678"), 8n);
assert.throws(() => append(custom, "1234"), /超过预算/);
assert.equal(query(custom, Config.QueryTextLength), 8n);
/* Guest core shift relocates data addresses by guestCore * SlotBits. */
const relocated = createSandboxRuntime({ guestCore: 7 });
const value = 2000000;
append(relocated, `place r1, ${String(value)}\nhalt\n`);
assert.equal(readWord(relocated.exchangeWord(0, word([Config.CommandRun]))), 2n);
const launch = relocated.takeLaunch();
assert.ok(launch !== null);
assert.ok(launch.lines.some((line) => line.includes(String(value + 7 * Config.CoreSlotBits))),
  "guest core relocation uses configured core slot shift");
/* Fault budget configurable (default >256, custom truncates only at configured budget). */
const longFault = "e".repeat(300);
const shortFault = createSandboxRuntime({ faultMax: 5 });
append(shortFault, "halt\n");
shortFault.exchangeWord(0, word([Config.CommandRun]));
const second = shortFault.takeLaunch();
assert.ok(second !== null);
shortFault.noteGuestResult(second.ticket, false, longFault, []);
assert.equal(readWord(shortFault.exchangeWord(1, word([Config.QueryStatus]))), 4n);
assert.equal(query(shortFault, Config.QueryFaultLength), 5n);
const wideFault = createSandboxRuntime({ faultMax: 1024 });
append(wideFault, "halt\n");
wideFault.exchangeWord(0, word([Config.CommandRun]));
const third = wideFault.takeLaunch();
assert.ok(third !== null);
wideFault.noteGuestResult(third.ticket, false, longFault, []);
assert.equal(query(wideFault, Config.QueryFaultLength), 300n);
/* Invalid configuration rejected. */
for (const bad of [{ textMax: 0 }, { textMax: 1.5 }, { faultMax: -1 }, { guestCore: 0 }, { guestCore: Machine.CoreCount }, { imageBytesMax: 0 }]) {
  assert.throws(() => createSandboxRuntime(bad), /超出范围/);
}

/* W16: sandbox accepts complete ZBIN executable through the shared ImageContract
   with the same effective imageBytes budget and rejects malformed/role-mismatched images. */
function minimalZbin() {
  const bytes = new Uint8Array(128);
  const view = new DataView(bytes.buffer);
  bytes.set(Buffer.from("ZBIN", "latin1"), 0);
  view.setUint16(4, 1, true);
  view.setUint16(6, 1, true);
  view.setBigUint64(8, 128n, true);
  view.setBigUint64(16, 0n, true);
  view.setBigUint64(24, 64n, true);
  view.setBigUint64(32, 1n, true);
  view.setBigUint64(40, 65536n, true);
  const dir = 64;
  view.setBigUint64(dir, 1n, true);
  view.setBigUint64(dir + 8, 112n, true);
  view.setBigUint64(dir + 16, 16n, true);
  view.setBigUint64(dir + 24, 16n, true);
  view.setBigUint64(dir + 32, 16n, true);
  view.setBigUint64(dir + 40, 5n, true);
  bytes[112] = 0x28;
  return bytes;
}
const sandboxImage = minimalZbin();
assert.equal(defaultRuntime.imageBytesMax, 67108864, "sandbox default effective imageBytes budget derives from MachineSpec");
const admitted = defaultRuntime.validateImage(sandboxImage);
assert.equal(admitted.format, "ZBIN");
assert.equal(admitted.kind, 1);
assert.equal(admitted.effectiveImageBytes, 128n + 65536n);
assert.equal(admitted.readOnlyImage, true);
assert.equal(admitted.plan?.readonlyImage, true);
assert.throws(() => defaultRuntime.validateImage(Uint8Array.from([...sandboxImage, 0])), (error) => error.code === "ZBIN_TRAILING_BYTES");
assert.throws(() => createSandboxRuntime({ imageBytesMax: 64 }).validateImage(sandboxImage), (error) => error.code === "IMAGE_SIZE_LIMIT");
const driverOnly = Uint8Array.from(sandboxImage);
driverOnly[6] = 3;
assert.throws(() => defaultRuntime.validateImage(driverOnly), (error) => error.code === "ZBIN_ROLE");

console.log("sandbox-capacity: text/fault budgets and guest core configurable; >4096 text accepted; core relocation follows configured core; ZBIN validateImage uses shared contract/budget");
