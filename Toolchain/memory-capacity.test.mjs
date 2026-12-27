/**
 * 8 GiB 机器布局的惰性内存测试。
 *
 * 构造 4096 × 2 MiB 的 MemoryController，确认启动阶段没有提交 8 GiB，
 * 首次写只提交一颗；线性落点用二分命中最后一颗和越界。
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as ControllerRoot } from "./MemoryController";
      export const Controller = ControllerRoot.Hardware.Memory.MemoryController;`,
    resolveDir: path.resolve(here, "../ZerOS-PRO/Hardware/Memory/Controller"),
    sourcefile: "memory-capacity-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { Controller } = module;

const before = process.memoryUsage().rss;
const controller = new Controller();
const after = process.memoryUsage().rss;

const units = controller.UnitsByOrdinal;
assert.equal(units.length, 4096);
assert.equal(units[0].SizeBytes, 2 * 1024 * 1024);
assert.ok(after - before < 256 * 1024 * 1024, `构造 4096 颗不应提交 8 GiB，RSS 增加 ${(after - before) / 1024 / 1024} MiB`);
let committed = 0;
for (const unit of units) {
  if (unit.IsCommitted) committed += 1;
}
assert.equal(committed, 0, "构造后不能有颗粒已提交");

const total = 8n * 1024n * 1024n * 1024n;
const last = controller.locateLinearOctet(total - 1n);
assert.ok(last);
assert.equal(last.unit.UnitOrdinal, 4095);
assert.equal(last.localOctet, 2 * 1024 * 1024 - 1);
assert.equal(controller.locateLinearOctet(total), null);
assert.equal(controller.locateLinearOctet(-1n), null);

controller.WriteOctet(0, 0, 0x5a);
assert.equal(controller.ReadOctet(0, 0), 0x5a);
assert.equal(units[0].IsCommitted, true);
assert.equal(units[1].IsCommitted, false);
assert.equal(units[0].ResidentBytes, 4096n, "one octet write commits one 4 KiB sparse page, not the whole 2 MiB unit");
assert.equal(controller.ReadOctet(1, 0), 0, "uncommitted unit reads as zero page");
assert.equal(units[1].ResidentBytes, 0n, "zero-page read allocates no page");
controller.WriteOctet(1, 4096, 0x3c);
assert.equal(controller.ReadOctet(1, 4096), 0x3c);
assert.equal(units[1].ResidentBytes, 4096n, "second page commits only the touched page");
controller.WriteOctet(1, 0, 0x11);
assert.equal(units[1].ResidentBytes, 8192n, "first page commits on demand separately");
assert.equal(controller.ReadOctet(1, 0), 0x11);
assert.equal(controller.ReadOctet(1, 4096), 0x3c, "sparse pages in one unit stay independent");

/* Span transfer budget starts at 16 MiB and only doubles after a full piece; applying a cap shrinks immediately. */
const spanBuilt = await build({
  entryPoints: [path.resolve(here, "../ZerOS-PRO/Hardware/Motherboard/Host/SpanBudget.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const spanModule = await import("data:text/javascript;base64," + Buffer.from(spanBuilt.outputFiles[0].contents).toString("base64"));
const span = spanModule.ZerOS.Hardware.Motherboard;
const MiB = 1024 * 1024;
assert.equal(span.spanTake(1 * MiB), 1 * MiB, "small span sends only its actual length");
assert.equal(span.spanTake(64 * MiB), 16 * MiB, "default span budget is 16 MiB");
span.spanApply(256 * MiB);
assert.equal(span.spanTake(64 * MiB), 16 * MiB, "budget growth is on-demand, not upfront 256 MiB");
span.spanFilled(16 * MiB);
assert.equal(span.spanTake(64 * MiB), 32 * MiB, "a full piece doubles the budget");
for (const expected of [32, 64, 128, 256]) {
  assert.equal(span.spanTake(512 * MiB), expected * MiB, `budget step ${expected}`);
  if (expected < 256) {
    span.spanFilled(expected * MiB);
  }
}
span.spanApply(16 * MiB);
assert.equal(span.spanTake(128 * MiB), 16 * MiB, "lower kernel cap contracts immediately");

/* BigInt byte-address paths past 4 GiB and past 2^53 remain exact; no Number truncation. */
const fourGiB = 4n * 1024n * 1024n * 1024n;
const boundary = fourGiB - 4n;
controller.WriteLinearInteger(boundary, 8, 0x1122334455667788n);
assert.equal(controller.ReadLinearInteger(boundary, 8), 0x1122334455667788n, "8-byte integer spanning the 4 GiB unit boundary");
const past4g = controller.locateLinearOctet(fourGiB + 12345n);
assert.ok(past4g);
assert.equal(past4g.unit.UnitOrdinal, 2048);
assert.equal(past4g.localOctet, 12345);
controller.WriteLinearOctet(fourGiB + 12345n, 0xab);
assert.equal(controller.ReadLinearOctet(fourGiB + 12345n), 0xab, "byte-u64 octet path at 4 GiB+12345");
assert.throws(() => controller.ReadLinearOctet(-1n), /越出|OutOfRange|Uint64/);
assert.throws(() => controller.WriteLinearOctet((1n << 64n), 1), /越出|OutOfRange|Uint64/);
assert.equal(controller.locateLinearOctet((1n << 53n) + 123n), null, ">2^53 address outside line is null");
assert.throws(() => controller.ReadLinearInteger((1n << 53n) + 123n, 8), /越出|OutOfRange|Uint64/);
assert.throws(() => controller.WriteLinearInteger((1n << 64n) - 1n, 8, 1n), /越出|OutOfRange|Uint64/);

console.log(`memory-capacity: 4096×2 MiB lazy, RSS +${((after - before) / 1024 / 1024).toFixed(1)} MiB; span-budget 16->256 MiB lazy and contracts; 64-bit addr 4GiB+12345->unit2048, >2^53 rejected`);
