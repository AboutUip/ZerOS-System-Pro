/**
 * L27 regression: the 200 ms storage tick is a bounded work slice, never a
 * sleep/wait. Empty ticks return immediately, early completion starts the
 * next piece without waiting, and only work reaching TickWorkMs yields.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const sourcePath = path.join(repo, "ZEROS-PRO/Hardware/Memory/Host/StorageTick.ts");
const source = fs.readFileSync(sourcePath, "utf8");
assert.ok(!/\bsetTimeout\b|\bawait\b|\bsleep\b/.test(source), "StorageTick has no sleep/timer wait");
assert.ok(source.includes("export const TickWorkMs = 200;"));
assert.ok(source.includes("export function runStorageTick"));
assert.ok(source.includes("export function drainStorage"));

const { outputFiles } = await build({
  entryPoints: [sourcePath],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const mod = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { runStorageTick, drainStorage, TickWorkMs } = mod.ZerOS.Hardware.Memory;
assert.equal(TickWorkMs, 200);

function piece(channel, octets, run) {
  const work = { channel, octets, moved: 0, run: () => run(work) };
  return work;
}

let now = 0;
runStorageTick([], { now: () => now });
assert.equal(now, 0, "empty tick must not advance or wait");

now = 0;
const a = piece(1, 8, (work) => { work.moved = work.octets; now += 1; });
const b = piece(1, 8, (work) => { work.moved = work.octets; now += 1; });
runStorageTick([a, b], { now: () => now });
assert.equal(a.moved, 8);
assert.equal(b.moved, 8, "early piece starts next piece in same tick");
assert.ok(now < TickWorkMs, "early work must not wait out the 200 ms slice");

now = 0;
const c = piece(3, 10, (work) => { work.moved = work.octets; now += TickWorkMs; });
const d = piece(3, 10, (work) => { work.moved = work.octets; });
runStorageTick([c, d], { now: () => now });
assert.equal(c.moved, 10);
assert.equal(d.moved, 0, "slice stops at 200 ms work budget");
drainStorage([c, d], { now: () => now });
assert.equal(d.moved, 10, "next tick continues without extra delay");

now = 0;
const channels = Array.from({ length: 5 }, (_, channel) => piece(channel, 4, (work) => { work.moved = work.octets; }));
runStorageTick(channels, { now: () => now });
assert.ok(channels.every((work) => work.moved === 4), "all chip channels progress in parallel in one work slice");

console.log("storage-tick: 200ms is bounded work not wait; empty/early/parallel/drain ok");
