/**
 * B1 item 1: ChannelServer width channels and span operations use byte-u64
 * addresses for octet/wider channels while width-1 preserves the bit protocol.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as C } from "./Controller/MemoryController";
      import { ZerOS as M } from "./Bootstrap/MachineMemory";
      import { ZerOS as H } from "./Host/ChannelServer";
      export const Controller = C.Hardware.Memory.MemoryController;
      export const publish = M.Hardware.Memory.publishMemoryController;
      export const Channel = H.Hardware.Memory;`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Memory"),
    sourcefile: "memory-channel-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { Controller, publish, Channel } = module;

const controller = new Controller();
publish(controller);

/* Width-1 channel keeps explicit bit addressing. */
Channel.executeChannelWrite(7n, 1, 1n);
assert.equal(Channel.executeChannelRead(7n, 1), 1n);
assert.equal(controller.ReadLinearOctet(0n), 0x80);
Channel.executeChannelWrite(7n, 1, 0n);
assert.equal(Channel.executeChannelRead(7n, 1), 0n);

/* Width-8/16/32/64 channel wire addresses are byte u64 (no /8 in ChannelServer). */
const byteAddress = 4n * 1024n * 1024n * 1024n + 12345n;
Channel.executeChannelWrite(byteAddress, 8, 0xabn);
assert.equal(Channel.executeChannelRead(byteAddress, 8), 0xabn);
assert.equal(controller.ReadLinearOctet(byteAddress), 0xab);
Channel.executeChannelWrite(byteAddress, 16, 0x1234n);
assert.equal(Channel.executeChannelRead(byteAddress, 16), 0x1234n);
Channel.executeChannelWrite(byteAddress, 32, 0x12345678n);
assert.equal(Channel.executeChannelRead(byteAddress, 32), 0x12345678n);
Channel.executeChannelWrite(byteAddress, 64, 0x1122334455667788n);
assert.equal(Channel.executeChannelRead(byteAddress, 64), 0x1122334455667788n);
assert.throws(() => Channel.executeChannelRead(byteAddress, 7), /width/);
assert.throws(() => Channel.executeChannelRead(8n * 1024n * 1024n * 1024n, 8), /越出|OutOfRange|Uint64/);

/* Span read/write/move in ChannelServer take byte-u64 addresses and cross unit boundary. */
const boundary = 4n * 1024n * 1024n * 1024n - 4n;
const payload = Uint8Array.from([10, 20, 30, 40, 50, 60, 70, 80]);
Channel.executeSpanWrite(boundary, payload);
const readBack = new Uint8Array(8);
Channel.executeSpanRead(boundary, readBack);
assert.deepEqual(Array.from(readBack), Array.from(payload));
const moveTarget = boundary + 64n;
Channel.executeSpanMove(boundary, moveTarget, 8);
const moved = new Uint8Array(8);
Channel.executeSpanRead(moveTarget, moved);
assert.deepEqual(Array.from(moved), Array.from(payload));
assert.throws(() => Channel.executeSpanRead((1n << 64n) - 4n, new Uint8Array(8)), /left the machine/);

/* Unit sparse page backing: boundary-crossing writes commit two 4 KiB pages, not whole units. */
assert.equal(controller.UnitsByOrdinal[2047].ResidentBytes, 4096n, "unit 2047 commits only its touched tail page");
assert.equal(controller.UnitsByOrdinal[2048].ResidentBytes, 8192n, "unit 2048 commits only page0 (boundary) and page3 (4GiB+12345)");

/* Physical bits share the byte map across a unit boundary without changing adjacent bits. */
const unitStart = 4n * 1024n * 1024n * 1024n;
Channel.executeChannelWrite(unitStart - 1n, 8, 0x35n);
Channel.executeChannelWrite(unitStart, 8, 0xaan);
Channel.executeChannelWrite(unitStart * 8n - 1n, 1, 1n);
Channel.executeChannelWrite(unitStart * 8n, 1, 1n);
assert.equal(Channel.executeChannelRead(unitStart - 1n, 8), 0xb5n);
assert.equal(Channel.executeChannelRead(unitStart, 8), 0xabn);
assert.equal(Channel.executeChannelRead(unitStart * 8n - 1n, 1), 1n);
assert.equal(Channel.executeChannelRead(unitStart * 8n, 1), 1n);
assert.throws(() => Channel.executeChannelRead(-1n, 1));
assert.throws(() => Channel.executeChannelRead(2n * unitStart * 8n, 1), /越出/);
assert.throws(() => Channel.executeChannelRead(1n << 64n, 1));

console.log("memory-channel: width1 bit ok; width8/16/32/64 and span/move byte-u64 at 4GiB+12345 ok; unit sparse pages=4096/8192B");
