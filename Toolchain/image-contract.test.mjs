/**
 * W16 D1 shared image contract regression:
 * - ZBIN validation and strict rejection of retired formats
 * - 2/16/32/64 MiB generated boundary fixtures + over-budget/truncation/trailing negatives
 * - RO/X mapping plan, atomic mapping swap preserving old space, content-keyed parse cache
 * - consumer integration across Boot/Kernel/System/Sandbox/CPU/provision/install media
 */
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import console from "node:console";
import { performance } from "node:perf_hooks";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { validateRootfsImages } from "./image-contract-host.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");

const { outputFiles } = await build({
  stdin: {
    resolveDir: repo,
    contents: `export { ZerOS } from './ZerOS-PRO/Hardware/Cpu/Native/ImageContract';
      export { ZerOS as Sandbox } from './ZerOS-PRO/Hardware/Sandbox/Provider/ReferenceSandboxProvider';
      export { ZerOS as Jobs } from './ZerOS-PRO/Hardware/Sandbox/Bootstrap/SandboxRuntime';`,
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const contract = module.ZerOS.Hardware.Cpu;

/* -------------------------------------------------------------------------- */
/* Builders and assertions                                                    */
/* -------------------------------------------------------------------------- */

function concat(...parts) {
  const arrays = parts.map((part) => (part instanceof Uint8Array ? part : Uint8Array.from(part)));
  let total = 0;
  for (const array of arrays) total += array.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const array of arrays) {
    out.set(array, at);
    at += array.length;
  }
  return out;
}
function u16(value) {
  return [value & 0xff, (value >>> 8) & 0xff];
}
function u64(value) {
  let current = BigInt(value);
  const out = new Uint8Array(8);
  for (let index = 0; index < 8; index += 1) {
    out[index] = Number(current & 0xffn);
    current >>= 8n;
  }
  return out;
}
function alignUp(value, alignment) {
  const remainder = value % alignment;
  return remainder === 0n ? value : value + (alignment - remainder);
}
function utf8(text) {
  return Uint8Array.from(Buffer.from(text, "utf8"));
}
function deepFreeze(value) {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}
const bigintJson = (space) => JSON.stringify(space, (_key, value) => (typeof value === "bigint" ? `${value.toString()}n` : value));

function buildZbin({ kind = 1, sections, entry = 0n, stackBytes = 0n }) {
  const placed = [];
  let cursor = 64n + BigInt(sections.length) * 48n;
  for (const section of sections) {
    const type = section.type;
    const data = section.bytes;
    const alignment = section.alignment ?? (type === 1 ? 16n : 1n);
    const offset = alignUp(cursor, alignment);
    const fileSize = BigInt(data.length);
    const memorySize = section.memorySize ?? fileSize;
    const rights = section.rights ?? (type === 1 ? 5n : type === 3 ? 3n : 1n);
    placed.push({ type, data, alignment, offset, fileSize, memorySize, rights });
    cursor = offset + fileSize;
  }
  const fileBytes = cursor;
  const header = concat(
    Uint8Array.from(Buffer.from("ZBIN", "latin1")),
    u16(1),
    u16(kind),
    u64(fileBytes),
    u64(entry),
    u64(64n),
    u64(sections.length),
    u64(stackBytes),
    u64(0n),
    u64(0n),
  );
  const directory = placed.map((section) => concat(
    u64(section.type),
    u64(section.offset),
    u64(section.fileSize),
    u64(section.memorySize),
    u64(section.alignment),
    u64(section.rights),
  ));
  const body = [];
  let written = 64n + BigInt(sections.length) * 48n;
  for (const section of placed) {
    if (section.offset > written) body.push(new Uint8Array(Number(section.offset - written)));
    body.push(section.data);
    written = section.offset + section.fileSize;
  }
  return concat(header, ...directory, ...body);
}

function zbinExecutableWithEffective(targetBytes) {
  const metadata = 112n;
  const stack = 65536n;
  const codeSize = targetBytes - metadata - stack;
  assert.ok(codeSize >= 16n && codeSize % 16n === 0n, "code section aligns");
  return buildZbin({
    kind: 1,
    entry: 0n,
    stackBytes: stack,
    sections: [{ type: 1, bytes: new Uint8Array(Number(codeSize)) }],
  });
}

function zbinShared(exportName = "fn") {
  const name = utf8(exportName);
  const str = concat(u64(name.length), name);
  const sym = concat(
    u64(0n),
    u64(0n),
    u64(0n),
    u64(16n),
    u64(1n),
    u64(0n),
  );
  return buildZbin({
    kind: 2,
    sections: [
      { type: 1, bytes: new Uint8Array(16) },
      { type: 4, bytes: str },
      { type: 5, bytes: sym },
    ],
  });
}

function expectCode(fn, code) {
  assert.throws(fn, (error) => {
    assert.equal(error.code, code, `expected ${code}, got ${String(error.code)}: ${String(error.message)}`);
    return true;
  });
}

/* SHA-256 implementation matches Node crypto (cache content key). */
for (const sample of [new Uint8Array(0), Uint8Array.from([1, 2, 3]), new Uint8Array(65).fill(0xa5), new Uint8Array(1000).fill(0x5a)]) {
  assert.equal(contract.sha256Hex(sample), crypto.createHash("sha256").update(sample).digest("hex"));
}

/* -------------------------------------------------------------------------- */
/* 1. Shared contract + ZBIN effective imageBytes / RO-X mapping              */
/* -------------------------------------------------------------------------- */

assert.equal(contract.ImageBudgetOctets, 67108864, "image budget is the generated 64 MiB matrix ceiling");

{
  const shared = zbinShared("fn");
  const inspected = contract.inspectImage(shared, { role: "library", moduleName: "libx" });
  assert.equal(inspected.format, "ZBIN");
  assert.equal(inspected.kind, 2);
  assert.equal(inspected.readOnlyImage, true);
  assert.equal(inspected.effectiveImageBytes, inspected.zbin.effectiveImageBytes);
  assert.equal(inspected.plan?.readonlyImage, true);
  const code = inspected.plan.mappings.find((mapping) => mapping.sectionType === 1);
  assert.ok(code !== undefined && code.writable === false && code.executable === true);
  assert.ok(inspected.plan.mappings.every((mapping) => !(mapping.writable && mapping.executable)));
  expectCode(() => contract.inspectImage(shared, { role: "exec" }), "ZBIN_ROLE");
  expectCode(() => contract.inspectImage(shared, { role: "exec", allowExecute: false }), "ZBIN_PERMISSION");
  const trailing = concat(shared, [0]);
  expectCode(() => contract.inspectImage(trailing, { role: "library", moduleName: "libx" }), "ZBIN_TRAILING_BYTES");
  const truncated = shared.slice(0, shared.length - 1);
  expectCode(() => contract.inspectImage(truncated, { role: "library", moduleName: "libx" }), "ZBIN_TRUNCATED");
  const badKind = shared.slice();
  badKind[6] = 9;
  expectCode(() => contract.inspectImage(badKind, { role: "any" }), "ZBIN_KIND");
  const badRights = shared.slice();
  badRights[64 + 40] = 7;
  expectCode(() => contract.inspectImage(badRights, { role: "library", moduleName: "libx" }), "ZBIN_SECTION_RIGHTS");
  const entryOutside = shared.slice();
  entryOutside.set(u64(16n), 16);
  entryOutside[16] = 16; // entry nonzero for shared kind
  expectCode(() => contract.inspectImage(entryOutside, { role: "library", moduleName: "libx" }), "ZBIN_ENTRY");
}

/* 2/16/32/64 MiB ZBIN effective imageBytes matrix + effective-only over-budget negative. */
for (const mib of [2, 16, 32, 64]) {
  const target = BigInt(mib) * 1024n * 1024n;
  const fixture = zbinExecutableWithEffective(target);
  assert.ok(fixture.length < Number(target), "zero-fill stack sits outside file bytes");
  const inspected = contract.inspectImage(fixture, { role: "exec" });
  assert.equal(inspected.format, "ZBIN");
  assert.equal(inspected.effectiveImageBytes, target, `${mib} MiB effective imageBytes accepted`);
  assert.equal(inspected.readOnlyImage, true);
  assert.equal(inspected.plan.mappings.every((mapping) => !(mapping.writable && mapping.executable)), true);
  expectCode(() => contract.inspectImage(fixture, { role: "exec", maxEffectiveImageBytes: target - 16n }), "IMAGE_SIZE_LIMIT");
  if (mib === 64) {
    const over = buildZbin({
      kind: 1,
      entry: 0n,
      stackBytes: 65536n + 16n,
      sections: [{ type: 1, bytes: new Uint8Array(Number(target - 112n - 65536n)) }],
    });
    assert.ok(BigInt(over.length) < target, "over-budget fixture file itself stays under 64 MiB");
    expectCode(() => contract.inspectImage(over, { role: "exec" }), "IMAGE_SIZE_LIMIT");
  }
}

/* -------------------------------------------------------------------------- */
/* 2. Atomic mapping swap preserves old space on failure                      */
/* -------------------------------------------------------------------------- */

{
  const libA = zbinShared("fn");
  const libB = zbinShared("fn");
  const planA = contract.inspectImage(libA, { role: "library", moduleName: "libx" }).plan;
  const planB = contract.inspectImage(libB, { role: "library", moduleName: "libx" }).plan;
  assert.ok(planA !== null && planB !== null);
  const initial = contract.applyZbinLoadPlan(undefined, planA);
  assert.ok(initial.mappings.length >= 3);
  const initialSnapshot = bigintJson(initial);
  assert.equal(bigintJson(initial), initialSnapshot);
  const swapped = contract.applyZbinLoadPlan(deepFreeze(initial), planB, { replaceModule: "libx" });
  assert.equal(bigintJson(initial), initialSnapshot, "successful swap must not mutate the previous space");
  assert.ok(swapped.mappings.every((range) => range.label?.startsWith("libx:") === true));
  assert.equal(swapped.mappings.length, initial.mappings.length);

  const conflictLease = {
    mappings: initial.mappings.map((range) => ({ ...range })),
    leases: [{ start: planB.mappings[0].address, length: 4096n, label: "busy-lease" }],
  };
  const conflictSnapshot = bigintJson(conflictLease);
  expectCode(
    () => contract.applyZbinLoadPlan(deepFreeze(conflictLease), planB, { replaceModule: "libx" }),
    "ZBIN_TARGET_CONFLICT",
  );
  assert.equal(bigintJson(conflictLease), conflictSnapshot, "failed swap leaves old mapping space untouched");
  const appendConflict = { mappings: initial.mappings, leases: [] };
  const appendSnapshot = bigintJson(appendConflict);
  expectCode(() => contract.applyZbinLoadPlan(deepFreeze(appendConflict), planB), "ZBIN_TARGET_CONFLICT");
  assert.equal(bigintJson(appendConflict), appendSnapshot, "failed append leaves old mapping space untouched");
}

/* -------------------------------------------------------------------------- */
/* 3. Content-keyed parse validation cache (content hash, not path/mtime)     */
/* -------------------------------------------------------------------------- */

{
  const first = zbinExecutableWithEffective(131072n);
  const sameContent = Uint8Array.from(first);
  const changedContent = Uint8Array.from(first);
  changedContent[changedContent.length - 1] = 0x90;
  const cache = contract.createImageParseCache(2, 4 * 1024 * 1024);
  const a = contract.inspectImage(first, { role: "exec", cache });
  assert.equal(a.format, "ZBIN");
  let stats = cache.stats();
  assert.deepEqual([stats.hits, stats.misses, stats.entries], [0, 1, 1]);
  const b = contract.inspectImage(sameContent, { role: "exec", cache });
  assert.equal(b.effectiveImageBytes, 131072n);
  stats = cache.stats();
  assert.deepEqual([stats.hits, stats.misses, stats.entries], [1, 1, 1], "identical content hits regardless of array identity");
  assert.throws(() => {
    const output = contract.inspectImage(sameContent, { role: "library", cache });
    void output;
  }, (error) => error.code === "ZBIN_ROLE");
  assert.equal(cache.stats().hits, 2, "role validation still runs on a cached parse");
  const c = contract.inspectImage(changedContent, { role: "exec", cache });
  assert.equal(c.format, "ZBIN");
  stats = cache.stats();
  assert.deepEqual([stats.hits, stats.misses, stats.entries], [2, 2, 2], "same path/length but changed content misses");
  const third = zbinExecutableWithEffective(262144n);
  contract.inspectImage(third, { role: "exec", cache });
  stats = cache.stats();
  assert.equal(stats.entries, 2);
  assert.ok(stats.evictions >= 1, "bounded content cache evicts oldest entries");
  cache.clear();
  assert.deepEqual(cache.stats(), { hits: 0, misses: 0, entries: 0, bytes: 0, evictions: 0 });
}

/* -------------------------------------------------------------------------- */
for (const magic of ["ZPB1", "ZNB1", "ZZAP"]) {
  const bytes = zbinExecutableWithEffective(131072n);
  bytes.set(Buffer.from(magic));
  expectCode(() => contract.inspectImage(bytes, { role: "exec" }), "IMAGE_MAGIC");
}

/* 5. Consumer integration: Boot/Kernel/System/Sandbox/CPU/provision/install   */
/* -------------------------------------------------------------------------- */

const { firmwareTargets, kernelTarget } = await import("./Build/Plan.mjs");
const boot = read("ZerOS-PRO/Boot/Load.obr");
assert.ok(boot.includes("imagecheckValidAt(") && boot.includes("MachineImageBudgetOctets"));
const rom = firmwareTargets(repo);
assert.equal(rom.length, 3);
assert.ok(rom.every(t => t.kind === 1 && t.flags.includes("--freestanding")));
assert.ok(rom.find(t => t.name === "Load").sources.some(f => f.endsWith("imagecheck.obr")));
assert.ok(kernelTarget(repo).sources.some(f => f.endsWith("imagecheck.obr")));

/* Host provisioning/install-media scanner catches malformed/corrupted images. */
{
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-image-contract-"));
  try {
    const root = path.join(temp, "Root");
    const write = (relative, bytes) => {
      const full = path.join(root, ...relative.split("/"));
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, bytes);
    };
    const executable = zbinExecutableWithEffective(131072n);
    for (const name of ["kernel/start", "bin/true"]) write(name, executable);
    write("lib/nic.zdll", zbinShared());
    write("drivers/drv.zo", buildZbin({kind:3, stackBytes:65536n, sections:[{type:1,bytes:new Uint8Array(16)}]}));
    const valid = validateRootfsImages(root);
    assert.equal(valid.ok, true, valid.problems.join("; "));
    assert.equal(valid.checked, 4);
    assert.equal(valid.formats.ZBIN, 4);
    write("bin/broken", concat(executable, [0]));
    const broken = validateRootfsImages(root);
    assert.equal(broken.ok, false);
    assert.ok(broken.problems.some((problem) => problem.includes("image bin/broken")), broken.problems.join("; "));
    fs.rmSync(path.join(root, "bin", "broken"));
    write("lib/nic.zdll", executable);
    const wrongRole = validateRootfsImages(root);
    assert.equal(wrongRole.ok, false);
    assert.ok(wrongRole.problems.some((problem) => problem.includes("lib/nic.zdll") && problem.includes("ZBIN_ROLE")));
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

{
  const provider = module.Sandbox.Hardware.Sandbox.ReferenceSandboxProvider;
  const sandbox = module.Jobs.Hardware.Sandbox.createSandboxRuntime({jobs: 1});
  const deadline = () => BigInt(Math.floor(performance.now() * 1e6)) + 500000000n;
  const code = new Uint8Array(32);
  code[0] = 1;
  code[8] = 42;
  code[16] = 40;
  const image = () => buildZbin({kind: 1, stackBytes: 4096n, sections: [{type: 1, bytes: code}]});
  const create = (file, budget = 65536n) => concat(u64(budget), u64(file.length), file);
  const asWord = result => new DataView(result.buffer, result.byteOffset).getBigUint64(0, true);
  const run = id => concat(u64(id), u64(0));
  const input = create(image());
  provider.Boot();
  const job = await provider.Queue(1, 1, 0, [input.slice(0,5),input.slice(5)], [8]);
  assert.equal(job.status, 0);
  const id = asWord(job.result);
  const execute = deadlineNs => provider.Queue(1, 2, 0, [run(id)], [16], deadlineNs);
  assert.equal((await execute(0n)).status, 1);
  assert.equal((await execute(1n)).status, 13);
  const finished = await execute(deadline());
  assert.equal(finished.status, 0);
  assert.equal(asWord(finished.result), 42n);
  assert.equal((await execute(deadline())).status, 9);
  assert.equal((await provider.Queue(1, 4, 0, [u64(id)], [])).status, 0);
  assert.equal((await provider.Queue(1, 3, 0, [u64(id)], [24])).status, 9);
  for (const bytes of [zbinShared(), image().slice(0,64), Buffer.from('ZZAP')]) {
    assert.notEqual((await sandbox.submit(1, create(bytes), 8, 0n)).status, 0);
  }
  assert.equal((await sandbox.submit(1, create(image(), 4096n), 8, 0n)).status, 6);
  code.fill(0); code[0] = 28; code[16] = 40;
  const pending = await sandbox.submit(1, create(image()), 8, 0n);
  assert.equal(pending.status, 0);
  assert.equal((await sandbox.submit(1, create(image()), 8, 0n)).status, 6);
  const second = asWord(pending.result);
  const wait = sandbox.submit(2, run(second), 16, deadline());
  assert.equal(asWord((await sandbox.submit(3, u64(second), 24, 0n)).result), 1n);
  assert.equal((await sandbox.submit(4, u64(second), 0, 0n)).status, 0);
  assert.equal((await wait).status, 12);
  code[0] = 27; // svc without a binding must stay inside the job
  const failing = await sandbox.submit(1, create(image()), 8, 0n);
  assert.equal((await sandbox.submit(2, run(asWord(failing.result)), 16, deadline())).status, 4);
}
console.log("image-contract: ZBIN roles, 2/16/32/64 MiB, immutable plans, rollback, cache, retired-format rejection and isolated sandbox passed");
