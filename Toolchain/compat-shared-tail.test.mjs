/**
 * L37: multiple compatibility tasks share the configurable compat tail instead
 * of one machine-wide owner reserving a hard-coded 16 MiB block.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { derive } from "./gen-machine-layout.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");

const { outputFiles } = await build({
  entryPoints: [path.resolve(repo, "ZEROS-PRO/Hardware/Cpu/Structure/CompatOwners.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const CompatOwners = module.ZerOS.Hardware.Cpu.CompatOwners;
assert.equal(typeof CompatOwners, "function");

const owners = new CompatOwners();
assert.equal(owners.count(), 0);
assert.equal(owners.has(4), false);
owners.add(4);
owners.add(5);
owners.add(7);
assert.equal(owners.count(), 3);
assert.equal(owners.has(4), true);
assert.equal(owners.has(5), true);
assert.equal(owners.has(7), true);
assert.deepEqual([...owners.list()], [4, 5, 7]);
owners.add(5);
assert.equal(owners.count(), 3, "duplicate add is idempotent");
assert.equal(owners.remove(4), false, "releasing one of several tasks does not clear the shared tail");
assert.equal(owners.count(), 2);
assert.equal(owners.has(4), false);
assert.equal(owners.remove(99), false, "unknown owner is rejected");
assert.equal(owners.remove(5), false);
assert.equal(owners.remove(7), true, "only the last owner requests tail clearing");
assert.equal(owners.count(), 0);
owners.clear();
assert.equal(owners.count(), 0);

const runtime = read("ZEROS-PRO/Hardware/Cpu/Bootstrap/CpuRuntime.ts");
assert.equal(/\bcompatOwner\b/.test(runtime), false, "single machine-wide compatOwner retired");
assert.equal(runtime.includes("全机同时一份"), false, "runtime no longer claims one compat task per machine");
assert.ok(runtime.includes("const compatOwners = new CompatOwnersRoot.Hardware.Cpu.CompatOwners();"));
assert.ok(runtime.includes("if (!compatOwners.has(ordinal) || bits < 1)"));
assert.ok(runtime.includes("if (compatOwners.remove(to))"));
assert.ok(runtime.includes("await zeroCompatTail(ordinal);"));
assert.ok(runtime.includes("const take = Math.min(chunk, CompatSpaceBytes - offset);"));
const admitStart = runtime.indexOf("export async function nativeAdmit(");
const admitEnd = runtime.indexOf("export async function nativeCapture(", admitStart);
assert.ok(admitStart >= 0 && admitEnd > admitStart);
const admit = runtime.slice(admitStart, admitEnd);
assert.equal(/\bcompatOwner\b/.test(admit), false);
assert.ok(admit.includes("if (compatOwners.has(to))") && admit.includes("compatOwners.add(to)"));
assert.ok(!/if \(compatOwners\.has\(to\)\) \{\s*admitFail\("compat task"\);\s*\}\s*const to/.test(admit), "other cores are not globally blocked while one compat task exists");
const capture = runtime.slice(runtime.indexOf("async function captureContext("), runtime.indexOf("async function restoreContext("));
assert.ok(capture.includes("if (compatOwners.has(target))"));
const restore = runtime.slice(runtime.indexOf("async function restoreContext("), runtime.indexOf("async function restoreContext(") + 4000);
assert.ok(restore.includes("compatOwners.has(target)"));
const frame = read("ZEROS-PRO/Hardware/Cpu/Structure/CompatFrame.ts");
assert.equal(frame.includes("全机只有一份兼容任务"), false);
assert.ok(frame.includes("多个兼容任务共享尾区"));

/* Tail size comes from MachineSpec config and changes derived layout, not a frozen literal. */
const spec = JSON.parse(read("ZEROS-PRO/Hardware/Machine/MachineSpec.json"));
const baseLayout = derive(spec);
const alt = structuredClone(spec);
alt.compat.spaceBytes = 8 * 1024 * 1024;
const altLayout = derive(alt);
assert.equal(altLayout.compatSpaceBytes, 8 * 1024 * 1024);
assert.equal(altLayout.compatTailBits, 8 * 1024 * 1024 * 8);
assert.equal(altLayout.mapEndBits - baseLayout.mapEndBits, (baseLayout.compatSpaceBytes - altLayout.compatSpaceBytes) * 8);

console.log("compat-shared-tail: multiple owners share configurable compat tail; last release clears; single-owner global lock retired");
