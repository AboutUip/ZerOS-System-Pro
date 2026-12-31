/**
 * W16 D1 shared image contract regression:
 * - one validator/effective imageBytes contract for ZBIN/ZNB1/ZPB1/ZZAP
 * - 2/16/32/64 MiB generated boundary fixtures + over-budget/truncation/trailing negatives
 * - RO/X mapping plan, atomic mapping swap preserving old space, content-keyed parse cache
 * - consumer integration across Boot/Kernel/System/Sandbox/CPU/provision/install media
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { buildZapImage } from "./zap-image.mjs";
import { validateRootfsImages } from "./image-contract-host.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");

const { outputFiles } = await build({
  entryPoints: [path.resolve(repo, "ZerOS-PRO/Hardware/Cpu/Native/ImageContract.ts")],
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
function u32(value) {
  return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];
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

function buildZpB1({ version = 3, kind = 1, steps = 2, exports = [], imports = [], relocs = [], trailing = [] } = {}) {
  const count = Math.max(1, steps);
  const payload = new Uint8Array(count * 2);
  for (let index = 0; index < count; index += 1) payload[index * 2] = 1;
  const header = new Uint8Array(version === 3 ? 16 : 12);
  header.set(Buffer.from("ZPB1", "latin1"), 0);
  header.set(u16(version), 4);
  header.set(u16(1), 6);
  header.set(u32(steps), 8);
  if (version === 3) header.set(u32(payload.length), 12);
  if (version === 1) return concat(header, payload, trailing);
  const link = [];
  const linkHeader = new Uint8Array(16);
  linkHeader.set(u16(kind), 0);
  linkHeader.set(u16(0), 2);
  linkHeader.set(u32(exports.length), 4);
  linkHeader.set(u32(imports.length), 8);
  linkHeader.set(u32(relocs.length), 12);
  link.push(linkHeader);
  for (const item of exports) {
    const name = utf8(item.name);
    link.push(Uint8Array.from([name.length]), name, u32(item.index));
  }
  for (const item of imports) {
    const sym = utf8(item.name);
    const mod = utf8(item.module);
    link.push(Uint8Array.from([sym.length]), sym, Uint8Array.from([mod.length]), mod, u32(item.site));
  }
  for (const item of relocs) {
    const at = new Uint8Array(14);
    at.set(u32(item.site), 0);
    at[4] = item.field;
    at[5] = 0;
    const addend = BigInt(item.addend);
    let value = addend < 0n ? BigInt.asUintN(64, addend) : addend;
    for (let index = 0; index < 8; index += 1) {
      at[6 + index] = Number(value & 0xffn);
      value >>= 8n;
    }
    link.push(at);
  }
  return concat(header, payload, ...link, trailing);
}

function nativeImage(codeLength) {
  const bytes = new Uint8Array(12 + codeLength);
  bytes.set([0x5a, 0x4e, 0x42, 0x31, 1, 0, 0, 0]);
  bytes.set(u32(codeLength), 8);
  bytes[12] = 1;
  return bytes;
}

function zapWithZeroDigest(payloadText) {
  const payload = Buffer.from(payloadText, "utf8");
  const image = Buffer.alloc(64 + payload.length);
  image.write("ZZAP", 0, "latin1");
  image.writeUInt16LE(1, 4);
  image.writeUInt16LE(64, 6);
  image.writeUInt32LE(1, 8);
  image.writeUInt32LE(payload.length, 12);
  payload.copy(image, 64);
  return new Uint8Array(image);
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
  const first = nativeImage(64 * 1024);
  const sameContent = Uint8Array.from(first);
  const changedContent = Uint8Array.from(first);
  changedContent[changedContent.length - 1] = 0x90;
  const cache = contract.createImageParseCache(2, 4 * 1024 * 1024);
  const a = contract.inspectImage(first, { role: "exec", cache });
  assert.equal(a.format, "ZNB1");
  let stats = cache.stats();
  assert.deepEqual([stats.hits, stats.misses, stats.entries], [0, 1, 1]);
  const b = contract.inspectImage(sameContent, { role: "exec", cache });
  assert.equal(b.effectiveImageBytes, BigInt(first.length));
  stats = cache.stats();
  assert.deepEqual([stats.hits, stats.misses, stats.entries], [1, 1, 1], "identical content hits regardless of array identity");
  assert.throws(() => {
    const output = contract.inspectImage(sameContent, { role: "library", cache });
    void output;
  }, (error) => error.code === "IMAGE_ROLE");
  assert.equal(cache.stats().hits, 2, "role validation still runs on a cached parse");
  const c = contract.inspectImage(changedContent, { role: "exec", cache });
  assert.equal(c.format, "ZNB1");
  stats = cache.stats();
  assert.deepEqual([stats.hits, stats.misses, stats.entries], [2, 2, 2], "same path/length but changed content misses");
  const third = nativeImage(128);
  contract.inspectImage(third, { role: "exec", cache });
  stats = cache.stats();
  assert.equal(stats.entries, 2);
  assert.ok(stats.evictions >= 1, "bounded content cache evicts oldest entries");
  cache.clear();
  assert.deepEqual(cache.stats(), { hits: 0, misses: 0, entries: 0, bytes: 0, evictions: 0 });
}

/* -------------------------------------------------------------------------- */
/* 4. Legacy ZPB1/ZZAP compatibility and strict negatives                     */
/* -------------------------------------------------------------------------- */

{
  const exec = buildZpB1({ kind: 1, steps: 2, exports: [{ name: "main", index: 0 }], imports: [{ name: "ext", module: "mod.a", site: 1 }], relocs: [{ site: 1, field: 1, addend: 0 }, { site: 0, field: 0, addend: 4096 }] });
  const parsed = contract.inspectImage(exec, { role: "exec" });
  assert.equal(parsed.format, "ZPB1");
  assert.equal(parsed.kind, 1);
  assert.equal(parsed.effectiveImageBytes, BigInt(exec.length));
  assert.equal(parsed.readOnlyImage, true);
  assert.equal(parsed.program?.steps.length, 2);
  const shared = buildZpB1({ kind: 2, steps: 2, exports: [{ name: "fn", index: 0 }] });
  assert.equal(contract.inspectImage(shared, { role: "library" }).kind, 2);
  expectCode(() => contract.inspectImage(shared, { role: "exec" }), "IMAGE_ROLE");
  expectCode(() => contract.inspectImage(exec, { role: "library" }), "IMAGE_ROLE");
  expectCode(() => contract.inspectImage(concat(exec, [0]), { role: "exec" }), "IMAGE_FORMAT");
  expectCode(() => contract.inspectImage(exec.slice(0, exec.length - 1), { role: "exec" }), "IMAGE_FORMAT");
  const badVersion = exec.slice();
  badVersion[4] = 9;
  expectCode(() => contract.inspectImage(badVersion, { role: "exec" }), "IMAGE_FORMAT");
  expectCode(() => contract.inspectImage(buildZpB1({ kind: 1, steps: 2, exports: [{ name: "dup", index: 0 }, { name: "dup", index: 1 }] }), { role: "exec" }), "IMAGE_SYMBOL");
  expectCode(() => contract.inspectImage(buildZpB1({ kind: 1, steps: 2, relocs: [{ site: 0, field: 0, addend: 0 }] }), { role: "exec" }), "IMAGE_RELOCATION");
  expectCode(() => contract.inspectImage(buildZpB1({ kind: 1, steps: 2, relocs: [{ site: 0, field: 1, addend: 2 }] }), { role: "exec" }), "IMAGE_RELOCATION");
  const legacyV2 = buildZpB1({ version: 2, kind: 1, steps: 2 });
  assert.equal(contract.inspectImage(legacyV2, { role: "exec" }).version, 2);
}

{
  const zap = new Uint8Array(buildZapImage("halt\n"));
  const inspected = contract.inspectImage(zap, { role: "exec" });
  assert.equal(inspected.format, "ZZAP");
  assert.equal(inspected.zap?.digestVerified, true);
  assert.deepEqual(inspected.zap?.lines, ["halt"]);
  const legacyZeroDigest = zapWithZeroDigest("halt\nyield\n");
  const legacyInspection = contract.inspectImage(legacyZeroDigest, { role: "exec" });
  assert.equal(legacyInspection.zap?.digestVerified, false);
  assert.deepEqual(legacyInspection.zap?.lines, ["halt", "yield"]);
  expectCode(() => contract.inspectImage(zap, { role: "library" }), "IMAGE_ROLE");
  const badDigest = zap.slice();
  badDigest[48] ^= 0xff;
  expectCode(() => contract.inspectImage(badDigest, { role: "exec" }), "IMAGE_DIGEST");
  const noExec = zap.slice();
  noExec[8] = 0;
  expectCode(() => contract.inspectImage(noExec, { role: "exec" }), "IMAGE_PERMISSION");
  expectCode(() => contract.inspectImage(concat(zap, [0]), { role: "exec" }), "IMAGE_TRAILING_BYTES");
  expectCode(() => contract.inspectImage(zap.slice(0, zap.length - 1), { role: "exec" }), "IMAGE_TRUNCATED");
  const badVersion = zap.slice();
  badVersion[4] = 2;
  expectCode(() => contract.inspectImage(badVersion, { role: "exec" }), "IMAGE_VERSION");
  const badUtf8 = zapWithZeroDigest("halt\n");
  badUtf8[64] = 0xff;
  expectCode(() => contract.inspectImage(badUtf8, { role: "exec" }), "IMAGE_UTF8");
}

/* -------------------------------------------------------------------------- */
/* 5. Consumer integration: Boot/Kernel/System/Sandbox/CPU/provision/install   */
/* -------------------------------------------------------------------------- */

const boot = read("ZerOS-PRO/Boot/Load.obr");
const loader = read("ZerOS-PRO/Kernel/Exec/loader.obr");
const dynbind = read("ZerOS-PRO/Kernel/Exec/dynbind.obr");
const imagecheck = read("ZerOS-PRO/Kernel/Exec/imagecheck.obr");
const systemLoader = read("ZerOS-PRO/System/Loader/loader.obr");
const cpuRuntime = read("ZerOS-PRO/Hardware/Cpu/Bootstrap/CpuRuntime.ts");
const cpuDispatch = read("ZerOS-PRO/Hardware/Cpu/Host/CpuDispatch.ts");
const coreDispatch = read("ZerOS-PRO/Hardware/Cpu/Host/CoreDispatch.ts");
const sandboxRuntime = read("ZerOS-PRO/Hardware/Sandbox/Bootstrap/SandboxRuntime.ts");
const provision = read("ZerOS-PRO/Hardware/Nas/Server/provision.mjs");
const releaseCheck = read("Toolchain/release-check.mjs");
const plan = read("Toolchain/Build/Plan.mjs");
const buildGuest = read("ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs");
const vite = read("Toolchain/vite.config.ts");

for (const [name, source] of [
  ["Boot/Load", boot],
  ["K/Exec loader", loader],
  ["K/Exec dynbind", dynbind],
  ["System Loader", systemLoader],
]) {
  assert.ok(source.includes("import imagecheck;"), `${name} imports shared OBR imagecheck`);
  assert.ok(source.includes("imagecheckValidAt("), `${name} calls shared imagecheckValidAt`);
}
assert.ok(boot.includes("MachineImageBudgetOctets") && loader.includes("MachineImageBudgetOctets"));
assert.ok(dynbind.includes("MachineImageBudgetOctets") && systemLoader.includes("MachineImageBudgetOctets"));
assert.ok(loader.includes("ImagecheckRoleExec") && dynbind.includes("ImagecheckRoleLibrary"));
assert.ok(systemLoader.includes("ImagecheckRoleLibrary") && systemLoader.includes("ImagecheckRoleExec"));
assert.ok(imagecheck.includes("MachineImageBudgetOctets"));
assert.ok(plan.includes("imagecheck.obr"), "kernel target links shared imagecheck.obr");
assert.ok(buildGuest.includes('...serialKernel.sources') && buildGuest.includes('...kernelZbinArgs'),
  'serial guest build uses the common ZBIN kernel target and its image checks');
assert.ok(vite.includes("imagecheck.obr"), "firmware Load build links shared imagecheck.obr");

assert.ok(cpuRuntime.includes("ImageContractRoot.Hardware.Cpu.inspectImage"));
assert.ok(cpuRuntime.includes("createImageParseCache"));
assert.ok(cpuRuntime.includes("cache: imageParseCache"));
assert.ok(cpuRuntime.includes("inspectImage(octets,"));
{
  const attachStart = cpuRuntime.indexOf("async function attachImage(");
  const attachEnd = cpuRuntime.indexOf("async function zeroInstalledStatics(");
  const attachBlock = cpuRuntime.slice(attachStart, attachEnd);
  const commitAt = attachBlock.indexOf("targetCore.installed = prefix.concat(library);");
  const lastValidation = attachBlock.lastIndexOf("attachFail(");
  assert.ok(attachStart >= 0 && commitAt > lastValidation,
    "attach validates/rebuilds atomically before committing targetCore state");
  assert.ok(attachBlock.includes("scheduleProgramPrefetch(target, targetCore, targetCore.installed, attachedKey)"));
}
assert.ok(cpuDispatch.includes("inspectImage(binary, {"));
assert.ok(cpuDispatch.includes("inspectImage(image, {"));
assert.ok(coreDispatch.includes("Machine.ImageBudgetOctets"));
assert.ok(sandboxRuntime.includes("ImageContractRoot.Hardware.Cpu.inspectImage"));
assert.ok(sandboxRuntime.includes("validateImage(octets: Uint8Array): ImageInspection"));
const provisionImages = read("ZerOS-PRO/Hardware/Nas/Server/provision-images.mjs");
assert.ok(provision.includes("provision-images.mjs") && provision.includes("validateProvisionedImages"));
assert.ok(provisionImages.includes("validateRootfsImages") && provisionImages.includes("validateProvisionedImages"));
assert.ok(provisionImages.includes("inspectProvisionedImages"));
assert.ok(releaseCheck.includes("inspectProvisionedImages"));
assert.ok(releaseCheck.includes("imageContract.problems"));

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
    write("kernel/start", nativeImage(32));
    write("kernel/init", buildZpB1({ kind: 1, steps: 2 }));
    write("bin/true", buildZpB1({ kind: 1, steps: 2 }));
    write("lib/nic.zdll", buildZpB1({ kind: 2, steps: 2, exports: [{ name: "nicInit", index: 0 }] }));
    write("drivers/drv.zo", buildZpB1({ kind: 1, steps: 2 }));
    const valid = validateRootfsImages(root);
    assert.equal(valid.ok, true, valid.problems.join("; "));
    assert.equal(valid.checked, 5);
    assert.equal(valid.formats.ZNB1, 1);
    assert.equal(valid.formats.ZPB1, 4);
    write("bin/broken", concat(buildZpB1({ kind: 1, steps: 2 }), [0]));
    const broken = validateRootfsImages(root);
    assert.equal(broken.ok, false);
    assert.ok(broken.problems.some((problem) => problem.includes("image bin/broken")), broken.problems.join("; "));
    fs.rmSync(path.join(root, "bin", "broken"));
    write("lib/nic.zdll", buildZpB1({ kind: 1, steps: 2, exports: [{ name: "nicInit", index: 0 }] }));
    const wrongRole = validateRootfsImages(root);
    assert.equal(wrongRole.ok, false);
    assert.ok(wrongRole.problems.some((problem) => problem.includes("lib/nic.zdll") && problem.includes("IMAGE_ROLE")));
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

console.log("image-contract: shared ZBIN/ZNB1/ZPB1/ZZAP validation, 2/16/32/64 MiB effective imageBytes, readonly plans, atomic swap and content-keyed cache verified across consumers");
