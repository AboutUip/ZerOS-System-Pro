/**
 * I2 toolchain scan gate.
 *
 * Rebuild-independent repository scan that complements the full Toolchain gates:
 * - generated artifacts contain no withdrawn protocol IDs or legacy magic words;
 * - runtime source paths contain no withdrawn protocol ID except explicit legacy
 *   compatibility adapters and historical tombstone/negative-fixture tests;
 * - active protocol magic constants decode to current registry IDs;
 * - kernel guest service documentation and dispatch sets match exactly, and
 *   callers of unimplemented old service numbers are classified separately;
 * - bit-address compatibility stays isolated to the documented adapters;
 * - retired capacity ceilings stay out of runtime sources and the existing
 *   positive/negative capacity suites stay wired into npm test;
 * - blocking waits/sleeps stay limited to the reviewed bounded mailbox retry and
 *   test/external-command helpers;
 * - same-name parallel source files are either reviewed distinct modules or
 *   listed legacy uncompiled copies.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { guestTargets } from "./Build/Plan.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");
const exists = (rel) => fs.existsSync(path.join(repo, rel));

const registry = JSON.parse(read("Documents/Protocol/protocols.json"));
const activeIds = registry.protocols.map((item) => item.id);
const tombstoneIds = registry.tombstones.map((item) => item.id);
const extraWithdrawn = ["ZSB1"];
const withdrawnIds = [...new Set([...tombstoneIds, ...extraWithdrawn])];

const skipDirs = new Set(["node_modules", "build", "Dist", "Zap", "target", "Root", ".git", "work"]);
function walk(dirRel, extensions, options = {}) {
  const out = [];
  const skip = options.skipDirs ?? skipDirs;
  const root = path.join(repo, dirRel);
  if (!fs.existsSync(root)) return out;
  const visit = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (skip.has(entry.name)) continue;
        visit(full);
        continue;
      }
      if (entry.isFile() && extensions.has(path.extname(entry.name).toLowerCase())) {
        out.push(path.relative(repo, full).split(path.sep).join("/"));
      }
    }
  };
  visit(root);
  return out;
}

const sourceExts = new Set([".ts", ".tsx", ".js", ".mjs", ".obr", ".mr", ".cpp", ".hpp", ".h", ".rs", ".sh", ".json"]);
const runtimeRoots = ["ZerOS-PRO", "Driver", "Compiler", "Toolchain"];
const runtimeSourceFiles = runtimeRoots.flatMap((root) => walk(root, sourceExts));

/* Withdrawn IDs may only survive in the isolated ZMP1 bit-compat adapter,
   its isolation audit, the historical tombstone guard test, and this scanner's
   own negative fixtures. */
const legacyIdAllowlist = new Map([
  ["ZerOS-PRO/Hardware/Memory/Compatibility/Zmp1BitProtocol.ts", "isolated ZMP1 bit-address compatibility adapter"],
  ["ZerOS-PRO/Hardware/Memory/Structure/BlockSpan.ts", "isolated legacy ZMP1 block-span compatibility boundary"],
  ["Toolchain/legacy-bit-isolation.test.mjs", "isolation audit for the legacy ZMP1 adapter"],
  ["Toolchain/machine-spec-single-source.test.mjs", "historical tombstone guard and withdrawn ZIRQ1 negative spec fixture"],
  ["Toolchain/i2-toolchain-scan.test.mjs", "scanner negative fixtures"],
]);
const oldIdHits = [];
for (const rel of runtimeSourceFiles) {
  if (legacyIdAllowlist.has(rel)) continue;
  const text = fs.readFileSync(path.join(repo, rel), "utf8");
  for (const id of withdrawnIds) {
    if (text.includes(id)) oldIdHits.push({ path: rel, id });
  }
}
const allowedOldIdHits = [];
for (const rel of legacyIdAllowlist.keys()) {
  if (!exists(rel)) continue;
  const text = read(rel);
  for (const id of withdrawnIds) {
    if (text.includes(id)) allowedOldIdHits.push({ path: rel, id, reason: legacyIdAllowlist.get(rel) });
  }
}

/* Active protocol IDs must be the only ones named by the runtime configs and
   provider manifests. */
const activeConfigExpectations = [
  ["ZerOS-PRO/Hardware/Motherboard/Config/BoardSupport.ts", ["ZMP2", "ZCP3", "ZGP2", "ZXP2", "ZXD2"]],
  ["ZerOS-PRO/Hardware/Memory/Config/MemoryConfig.ts", ["ZMP2"]],
  ["ZerOS-PRO/Hardware/Cpu/Config/CpuConfig.ts", ["ZCP3"]],
  ["ZerOS-PRO/Hardware/Clock/Config/ClockConfig.ts", ["ZCLK2"]],
  ["ZerOS-PRO/Hardware/Dma/Config/DmaConfig.ts", ["ZDMA2", "ZBAR2"]],
  ["ZerOS-PRO/Hardware/Entropy/Config/EntropyConfig.ts", ["ZRNG2", "ZBAR2"]],
  ["ZerOS-PRO/Hardware/Iommu/Config/IommuConfig.ts", ["ZIOMMU2"]],
  ["ZerOS-PRO/Hardware/Nas/Config/NasConfig.ts", ["ZNP2", "ZXD2"]],
  ["ZerOS-PRO/Hardware/Nic/Config/NicConfig.ts", ["ZNC2", "ZXD2"]],
  ["ZerOS-PRO/Hardware/Sandbox/Config/SandboxConfig.ts", ["ZSP2", "ZXD2"]],
  ["ZerOS-PRO/Hardware/Shell/Config/ShellConfig.ts", ["ShellBridge", "ZXD2"]],
  ["ZerOS-PRO/Hardware/Cpu/Provider/ReferenceCpuProvider.ts", ["ZCP3"]],
  ["ZerOS-PRO/Hardware/Memory/Provider/ReferenceMemoryProvider.ts", ["ZMP2"]],
  ["ZerOS-PRO/Hardware/Machine/MachineSpec.json", ["ZIRQ2"]],
];
const activeConfigFailures = [];
for (const [rel, expected] of activeConfigExpectations) {
  const text = read(rel);
  for (const id of expected) if (!text.includes(`"${id}"`)) activeConfigFailures.push(`${rel} missing ${id}`);
  for (const old of withdrawnIds) if (text.includes(`"${old}"`)) activeConfigFailures.push(`${rel} still references ${old}`);
}
const manifestFiles = walk("ZerOS-PRO/Hardware", new Set([".json"])).filter((rel) => rel.endsWith("/ActiveProvider/ProviderManifest.json"));
const manifestFailures = [];
for (const rel of manifestFiles) {
  const manifest = JSON.parse(read(rel));
  if (manifest.Schema !== "ZVHP2-ActiveProvider-Manifest") manifestFailures.push(`${rel} schema ${String(manifest.Schema)}`);
  if ("ActiveProtocol" in manifest && !activeIds.includes(manifest.ActiveProtocol)) {
    manifestFailures.push(`${rel} ActiveProtocol ${String(manifest.ActiveProtocol)}`);
  }
}

/* Generated artifacts: Dist/Zap, guest root executables/libraries, generated
   layouts/registry. Scan raw bytes for old ID ASCII and u32-LE magic values. */
const generatedRoots = [
  "Toolchain/Dist",
  "Toolchain/Zap",
  "ZerOS-PRO/Hardware/Nas/Root/kernel",
  "ZerOS-PRO/Hardware/Nas/Root/os",
  "ZerOS-PRO/Hardware/Nas/Root/app",
  "ZerOS-PRO/Hardware/Nas/Root/lib",
  "ZerOS-PRO/Hardware/Nas/Root/bin",
  "ZerOS-PRO/Hardware/Nas/Root/drivers",
  "ZerOS-PRO/Hardware/Nas/Root/boot",
  "Compiler/Installer/work/fast/zeros/web/assets",
];
const generatedExplicit = [
  "ZerOS-PRO/Hardware/Machine/MachineLayout.generated.ts",
  "ZerOS-PRO/Hardware/Machine/ApBoot.generated.ts",
  "ZerOS-PRO/Hardware/Machine/TrapCtl.generated.ts",
  "ZerOS-PRO/Hardware/Machine/MachineLayout.cores.generated.ts",
  "ZerOS-PRO/Hardware/Machine/ApBoot.cores.generated.ts",
  "Compiler/ObrCompiler/src/codegen/Layout.generated.hpp",
  "ZerOS-PRO/Kernel/Mm/machine.mr",
  "Documents/Protocol/Registry.md",
  "Compiler/ObrCompiler/lib/obr/sys/nas.obr",
];
const generatedFiles = [];
for (const root of generatedRoots) {
  const full = path.join(repo, root);
  if (!fs.existsSync(full)) continue;
  const visit = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const at = path.join(current, entry.name);
      if (entry.isDirectory()) visit(at);
      else if (entry.isFile()) generatedFiles.push(at);
    }
  };
  visit(full);
}
for (const rel of generatedExplicit) {
  if (exists(rel)) generatedFiles.push(path.join(repo, rel));
}
const oldMagicBytes = tombstoneIds.map((id) => ({ id, ascii: Buffer.from(id, "ascii"), le: Buffer.from([...Buffer.from(id, "ascii")].reverse()) }));
const generatedOldIdHits = [];
for (const file of generatedFiles) {
  const bytes = fs.readFileSync(file);
  for (const { id, ascii, le } of oldMagicBytes) {
    if (bytes.includes(ascii) || bytes.includes(le)) {
      generatedOldIdHits.push({ path: path.relative(repo, file).split(path.sep).join("/"), id });
    }
  }
}

/* Current protocol magic words decode to active IDs. */
const magicBytes = (rel, regex, label) => {
  const match = regex.exec(read(rel));
  assert.ok(match !== null, `${rel} missing ${label}`);
  const value = BigInt(match[1]);
  const bytes = Buffer.from(Number(value & 0xffffffffn).toString(16).padStart(8, "0"), "hex");
  const le = Buffer.from(bytes).reverse();
  return { rel, label, hex: `0x${value.toString(16)}`, be: bytes.toString("latin1"), le: le.toString("latin1") };
};
const currentMagics = [
  magicBytes("ZerOS-PRO/Hardware/Nas/Structure/NasFrame.ts", /NasFrameMagic\s*=\s*(0x[0-9a-fA-F]+)/, "NasFrameMagic"),
  magicBytes("ZerOS-PRO/Hardware/Nas/Server/nas-frame.mjs", /NasFrameMagic\s*=\s*(0x[0-9a-fA-F]+)/, "NasFrameMagic"),
  magicBytes("ZerOS-PRO/Hardware/Input/Config/InputWireLayout.ts", /InputMagicKeyboard\s*=\s*(0x[0-9a-fA-F]+)n/, "InputMagicKeyboard"),
  magicBytes("ZerOS-PRO/Hardware/Input/Config/InputWireLayout.ts", /InputMagicPointer\s*=\s*(0x[0-9a-fA-F]+)n/, "InputMagicPointer"),
  magicBytes("ZerOS-PRO/Hardware/Expansion/Config/Zxd2Config.ts", /\bMagic\s*=\s*(0x[0-9a-fA-F]+)/, "Zxd2 Magic"),
];
for (const [index, expected] of [[0, "ZNP2"], [1, "ZNP2"], [2, "ZKP2"], [3, "ZPP2"], [4, "ZXD2"]]) {
  assert.ok([currentMagics[index].be, currentMagics[index].le].includes(expected), `${currentMagics[index].label} magic does not decode to ${expected}`);
}
const oldMagicConstantHits = [];
for (const rel of runtimeSourceFiles) {
  if (legacyIdAllowlist.has(rel)) continue;
  const text = read(rel);
  for (const match of text.matchAll(/0x([0-9a-fA-F]{8})[nL]?/g)) {
    const value = Number.parseInt(match[1], 16);
    const bytes = Buffer.from((value >>> 0).toString(16).padStart(8, "0"), "hex");
    const be = bytes.toString("latin1");
    const le = Buffer.from(bytes).reverse().toString("latin1");
    const word = tombstoneIds.includes(be) ? be : (tombstoneIds.includes(le) ? le : null);
    if (word !== null) oldMagicConstantHits.push({ path: rel, word, value: match[0] });
  }
}

/* Kernel service documentation and implementation must match exactly. */
const kernelServiceText = ["Init/start.obr", "Sys/dispatch.obr", "Exec/guestsvc.obr", "Fs/conline.obr", "Drv/nicguest.obr"]
  .map((rel) => read(`ZerOS-PRO/Kernel/${rel}`)).join("\n");
const implementedServices = new Set();
for (const match of kernelServiceText.matchAll(/service == (\d+)L/g)) implementedServices.add(Number(match[1]));
for (const match of kernelServiceText.matchAll(/service >= (\d+)L && service <= (\d+)L/g)) {
  for (let n = Number(match[1]); n <= Number(match[2]); n += 1) implementedServices.add(n);
}
for (const match of kernelServiceText.matchAll(/const long ConlineNo = (\d+)L/g)) implementedServices.add(Number(match[1]));
const documentedServices = new Set();
for (const line of read("ZerOS-PRO/Kernel/Docs/README.md").split(/\r?\n/)) {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|")) continue;
  const cell = trimmed.split("|")[1] ?? "";
  for (const match of cell.matchAll(/\d+/g)) documentedServices.add(Number(match[0]));
}
const missingDocumented = [...implementedServices].filter((n) => !documentedServices.has(n)).sort((a, b) => a - b);
const undocumentedImplemented = [...documentedServices].filter((n) => !implementedServices.has(n)).sort((a, b) => a - b);

const svcCallerHits = [];
const svcRoots = ["ZerOS-PRO/Resource/Bin", "ZerOS-PRO/Resource/App", "ZerOS-PRO/Resource/User", "ZerOS-PRO/System", "Driver", "Compiler/ObrCompiler/lib"];
for (const file of svcRoots.flatMap((root) => walk(root, new Set([".obr"]), { skipDirs: new Set(["Test", "rootfs"]) }))) {
  const text = read(file);
  for (const match of text.matchAll(/(?:obr::os::|(?<![A-Za-z0-9_:]))svc\s*\(\s*(\d+)L?\s*\)/g)) {
    const service = Number(match[1]);
    if (!implementedServices.has(service)) svcCallerHits.push({ path: file, service });
  }
}
const legacyServiceCallers = [];
const unexpectedServiceCallers = [];
const legacyServiceFiles = new Set([
  "Driver/Gpu/gpu.obr",
  "Driver/Input/inputdev.obr",
  "Driver/Input/kbd.obr",
  "Driver/Input/mouse.obr",
  "Driver/Time/time.obr",
  "Driver/Test/gpuflat.obr",
  "Driver/Test/handover.obr",
  "Driver/Test/holdover.obr",
  "ZerOS-PRO/Resource/Bin/drv.obr",
  "ZerOS-PRO/Resource/Bin/gpuflat.obr",
  "Compiler/ObrCompiler/lib/obr/proc/proc.obr",
]);
for (const hit of svcCallerHits) {
  if (legacyServiceFiles.has(hit.path)) legacyServiceCallers.push(hit);
  else unexpectedServiceCallers.push(hit);
}

/* Bit-address legacy adapters are isolated; production byte paths never depend
   on BlockSpan and vm.obr uses byte moveBytes. */
const blockSpanImporters = [];
const blockSpanName = ["Block", "Span"].join("");
const blockSpanImportRe = new RegExp(`(?:from\\s+["'][^"']*${blockSpanName}["']|import\\s+[^;]*${blockSpanName})`);
for (const rel of runtimeSourceFiles) {
  if (!/\.(ts|mjs|js)$/.test(rel)) continue;
  if (legacyIdAllowlist.has(rel)) continue;
  const text = read(rel);
  if (blockSpanImportRe.test(text)) blockSpanImporters.push(rel);
}
const unexpectedBlockSpanImporters = blockSpanImporters.filter((rel) =>
  rel !== "ZerOS-PRO/Hardware/Memory/Block/MemoryBlock.ts"
  && rel !== "ZerOS-PRO/Hardware/Memory/Controller/MemoryController.ts"
  && !rel.startsWith("ZerOS-PRO/Hardware/Memory/Test/"));
const vmText = read("ZerOS-PRO/Kernel/Mm/vm.obr");
assert.ok(vmText.includes("memory::moveBytes(to, from, count)"));
assert.equal(vmText.includes("memory::move("), false, "vm.obr uses byte moveBytes only");

/* Retired capacity rules and their dedicated positive/negative suites. */
const pkg = JSON.parse(read("Toolchain/package.json"));
const npmTestScript = pkg.scripts.test;
const capacitySuites = [
  "line-shell-budget.test.mjs",
  "text-library-capacity.test.mjs",
  "path-limit-consistency.test.mjs",
  "command-stream-block.test.mjs",
  "line-shell-budget.test.mjs",
  "l35-dynamic-capacity.test.mjs",
  "fd-ofd-capacity.test.mjs",
  "vfs-node-capacity.test.mjs",
  "pipe-capacity.test.mjs",
  "console-capacity.test.mjs",
  "opens-paging.test.mjs",
  "sysconf-capacity.test.mjs",
  "sort-tail-limits.test.mjs",
  "l74-dynamic-limits.test.mjs",
  "l75-command-limits.test.mjs",
  "grep-budget-limits.test.mjs",
  "l67-l68-argv-budget.test.mjs",
  "l60-boot-install.test.mjs",
];
const missingCapacitySuites = [...new Set(capacitySuites)].filter((name) => !npmTestScript.includes(name));
const lineSrc = read("Compiler/ObrCompiler/lib/obr/text/line.obr");
const jsonSrc = read("Compiler/ObrCompiler/lib/obr/text/json.obr");
const shSrc = read("ZerOS-PRO/Resource/App/sh/sh.obr");
const retiredCapacityChecks = [
  { rule: "line 240 B / 32 history ceilings absent", ok: !["len >= 240L", "next > 240L", "got > 240L", "count >= 32L", "index * 2112L"].some((m) => lineSrc.includes(m)) && lineSrc.includes("ensureHistTable") },
  { rule: "line root 1024 bits", ok: shSrc.includes("obr::proc::alloc(home, 1024L)") && read("Compiler/ObrCompiler/lib/obr/text/line.mr").includes("1024 位根") },
  { rule: "JSON recursion bounded at 64 and reported bad", ok: jsonSrc.includes("JsonDepthMax = 64L") && jsonSrc.includes("if ((long)depth >= JsonDepthMax)") && jsonSrc.includes("bad = 1;") },
  { rule: "closed retired capacity suites wired", ok: missingCapacitySuites.length === 0 },
];
assert.equal(missingCapacitySuites.length, 0, `missing capacity suites: ${missingCapacitySuites.join(", ")}`);

/* Sleep scan: blocking sync waits only the 1 ms mailbox retry; async waitAsync
   and host timers are listed separately; guest code has no host timers. */
const sleepRoots = ["ZerOS-PRO", "Driver", "Compiler", "Toolchain"];
const sleepFiles = sleepRoots.flatMap((root) => walk(root, new Set([".ts", ".tsx", ".js", ".mjs", ".rs", ".obr", ".mr"])))
  .filter((rel) => !/(\/Test\/|\/test\/|\.test\.|Check\.|check\.mjs$)/.test(rel));
const blockingAtomics = [];
const asyncAtomics = [];
const hostTimers = [];
const hostIntervals = [];
const rustSleeps = [];
const guestTimers = [];
for (const rel of sleepFiles) {
  if (rel.startsWith("Compiler/Installer/") || rel.startsWith("Compiler/Debugger/Tools/")) continue;
  const text = read(rel);
  if (/Atomics\.wait\s*\(/.test(text)) {
    for (const match of text.matchAll(/Atomics\.wait\s*\(([^\n]*)/g)) blockingAtomics.push({ path: rel, line: match[1].trim() });
  }
  if (/Atomics\.waitAsync\s*\(/.test(text)) asyncAtomics.push(rel);
  if (/\bsetTimeout\s*\(/.test(text)) hostTimers.push(rel);
  if (/\bsetInterval\s*\(/.test(text)) hostIntervals.push(rel);
  if (/std::thread::sleep\s*\(/.test(text)) rustSleeps.push(rel);
  if (/\.(obr|mr)$/.test(rel) && /(setTimeout|setInterval|Atomics\.wait)/.test(text)) guestTimers.push(rel);
}
assert.deepEqual(
  blockingAtomics.map((item) => item.path),
  [
    "ZerOS-PRO/Hardware/Cpu/Bootstrap/CpuRuntime.ts",
    "ZerOS-PRO/Hardware/Motherboard/Host/MemoryLink.ts",
  ],
);
for (const item of blockingAtomics) {
  assert.ok(item.line.includes(", 1);"), `${item.path} blocking wait stays bounded to 1 ms`);
}
assert.deepEqual([...new Set(rustSleeps)].sort(), [
  "ZerOS-PRO/Hardware/Nic/Server/src/ethernet_windows.rs",
  "ZerOS-PRO/Hardware/Nic/Server/src/port.rs",
  "ZerOS-PRO/Hardware/Nic/Server/src/radio.rs",
  "ZerOS-PRO/Hardware/Nic/Server/src/radio_windows.rs",
  "ZerOS-PRO/Hardware/Nic/Server/src/switch.rs",
  "ZerOS-PRO/Hardware/Nic/Server/src/wire.rs",
  "ZerOS-PRO/Hardware/Nic/Server/src/znc2.rs",
]);
assert.equal(guestTimers.length, 0, "guest Obr has no host timer/Atomics wait");

/* Same-name parallel source scan over compiled guest targets and legacy copies. */
const targets = guestTargets(repo);
const compiledSources = new Set();
const duplicateTargetSources = new Map();
for (const target of targets) {
  for (const source of target.sources) {
    const rel = path.relative(repo, source).split(path.sep).join("/");
    compiledSources.add(rel);
    const base = path.basename(rel);
    if (!duplicateTargetSources.has(base)) duplicateTargetSources.set(base, new Set());
    duplicateTargetSources.get(base).add(rel);
  }
}
const reviewedDuplicateTargets = new Map([
  ["session.obr", "kernel session server vs /os/session program"],
  ["proc.obr", "kernel process table vs SDK client library"],
  ["nic.obr", "kernel NIC core vs /app/nic self-check"],
  ["gpu.obr", "kernel GPU ring vs legacy flat GPU driver"],
  ["text.obr", "SDK text library vs vim text helper"],
  ["display.obr", "/os/display program vs vim renderer"],
  ["service.obr", "kernel self-start manager vs /bin/service control command"],
  ["sh.obr", "/os/sh gate vs /bin/sh wrapper"],
  ["prompt.obr", "shell prompt drawer vs vim ex prompt"],
  ["env.obr", "shell env module vs /bin/env command"],
  ["expand.obr", "shell expand module vs /bin/expand command"],
  ["time.obr", "/lib/time driver vs /bin/time wrapper"],
  ["curl.obr", "Driver/Curl curl implementation vs /bin/curl thin wrapper"],
]);
const duplicateGroups = [];
for (const [base, files] of [...duplicateTargetSources.entries()].sort(([a], [b]) => a.localeCompare(b))) {
  if (files.size < 2) continue;
  duplicateGroups.push({ base, files: [...files].sort(), reason: reviewedDuplicateTargets.get(base) ?? null });
}
assert.deepEqual(duplicateGroups.filter((g) => g.reason === null).map((g) => g.base), [], "new same-name compiled target needs review");

const userLegacyCopies = [];
const binObr = new Set(walk("ZerOS-PRO/Resource/Bin", new Set([".obr"])).map((rel) => path.basename(rel)));
for (const rel of walk("ZerOS-PRO/Resource/User", new Set([".obr"]))) {
  const base = path.basename(rel);
  if (binObr.has(base)) {
    userLegacyCopies.push({ legacy: rel, active: `ZerOS-PRO/Resource/Bin/${base}`, compiled: compiledSources.has(rel) });
  }
}
assert.equal(userLegacyCopies.some((item) => item.compiled), false, "legacy Resource/User copies are not in compiled targets");

const report = {
  timestamp: new Date().toISOString(),
  activeProtocolIds: activeIds,
  withdrawnProtocolIds: withdrawnIds,
  oldIdScan: {
    runtimeFiles: runtimeSourceFiles.length,
    activeHits: oldIdHits,
    legacyAllowlistHits: allowedOldIdHits,
    generatedFiles: generatedFiles.length,
    generatedHits: generatedOldIdHits,
  },
  activeConfigFailures,
  manifestFiles,
  manifestFailures,
  currentMagics,
  oldMagicConstantHits,
  services: {
    documented: [...documentedServices].sort((a, b) => a - b),
    implemented: [...implementedServices].sort((a, b) => a - b),
    missingDocumented,
    undocumentedImplemented,
    legacyServiceCallers,
    unexpectedServiceCallers,
  },
  bitAddress: {
    legacyAdapters: [...legacyIdAllowlist.entries()],
    blockSpanImporters,
    unexpectedBlockSpanImporters,
    vmUsesMoveBytes: true,
  },
  capacity: {
    retiredCapacityChecks,
    suites: [...new Set(capacitySuites)],
    missingCapacitySuites,
  },
  sleep: {
    blockingAtomics,
    asyncAtomics,
    hostTimers,
    hostIntervals,
    rustSleeps: [...new Set(rustSleeps)],
    guestTimers,
    note: "Host event-loop timers and Atomics.waitAsync are non-blocking scheduling; Rust sleeps are external netsh polling and a znc2 test fixture.",
  },
  duplicateNames: {
    compiledDuplicateGroups: duplicateGroups,
    legacyUserlandCopies: userLegacyCopies,
  },
};

assert.deepEqual(oldIdHits, [], `withdrawn IDs in runtime sources: ${JSON.stringify(oldIdHits)}`);
assert.deepEqual(activeConfigFailures, [], activeConfigFailures.join("; "));
assert.deepEqual(manifestFailures, [], manifestFailures.join("; "));
assert.deepEqual(generatedOldIdHits, [], `withdrawn IDs/magic in generated artifacts: ${JSON.stringify(generatedOldIdHits)}`);
assert.deepEqual(oldMagicConstantHits, [], `old magic constants: ${JSON.stringify(oldMagicConstantHits)}`);
assert.deepEqual(missingDocumented, [], `kernel services not documented: ${missingDocumented.join(",")}`);
assert.deepEqual(undocumentedImplemented, [], `documented services not implemented: ${undocumentedImplemented.join(",")}`);
assert.deepEqual(unexpectedServiceCallers, [], `unclassified unimplemented service callers: ${JSON.stringify(unexpectedServiceCallers)}`);
assert.deepEqual(unexpectedBlockSpanImporters, [], `unexpected BlockSpan importers: ${unexpectedBlockSpanImporters.join(",")}`);
for (const check of retiredCapacityChecks) assert.ok(check.ok, `capacity rule failed: ${check.rule}`);

const reportArg = process.argv.find((arg) => arg.startsWith("--report="));
if (reportArg !== undefined) {
  const target = path.resolve(reportArg.slice("--report=".length));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}

console.log(
  `i2-toolchain-scan: runtime old-ID hits=0 (legacy allowlist=${allowedOldIdHits.length}); generated roots clean (${generatedFiles.length} files); old magic=0; services docs/impl=${implementedServices.size} exact with legacy callers=${legacyServiceCallers.length}; bit adapters=${blockSpanImporters.length}; capacity rules=${retiredCapacityChecks.length}/${retiredCapacityChecks.length}; blocking wait=1 bounded; compiled duplicate groups=${duplicateGroups.length} reviewed, legacy userland copies=${userLegacyCopies.length}`,
);
