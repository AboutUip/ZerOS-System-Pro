/** Source-only toolchain/protocol audit. An isolated guest root may be scanned explicitly. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { guestTargets, validateDriverMetaBytes, formatDriversIndex } from "./Build/Plan.mjs";
import { outputPaths } from "./gen-protocol-source.mjs";
import { loadTestPlan } from "./test-runner.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");
const exists = (rel) => fs.existsSync(path.join(repo, rel));
const { values: options } = parseArgs({ options: {
  report: { type: "string" }, "guest-root": { type: "string" },
} });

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

/* Withdrawn IDs may only survive in historical tombstone and negative fixtures. */
const legacyIdAllowlist = new Map([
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

/* Check generated protocol sources on every run; read an explicitly supplied
   isolated guest root only when requested. Inspect headers separately so an
   arbitrary embedded four-byte data string is not treated as a file format. */
const generatedExplicit = outputPaths;
const oldMagicBytes = withdrawnIds.map((id) => {
  const ascii = Buffer.from(id, "ascii");
  return { id, ascii, le: Buffer.from(ascii).reverse() };
});
const generatedOldIdHits = [];
for (const rel of generatedExplicit) {
  const bytes = fs.readFileSync(path.join(repo, rel));
  for (const { id, ascii, le } of oldMagicBytes) {
    if (bytes.includes(ascii) || bytes.includes(le)) generatedOldIdHits.push({ path: rel, id });
  }
}
const guestImageFailures = [];
let guestImages = 0;
if (options["guest-root"]) {
  const isolatedRoot = fs.realpathSync(options["guest-root"]);
  const realVolume = path.join(repo, "ZerOS-PRO/Hardware/Nas/Root");
  const productionRoot = exists(path.relative(repo, realVolume)) ? fs.realpathSync(realVolume) : realVolume;
  const outside = (parent, file) => {
    const relative = path.relative(parent, file);
    return path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`);
  };
  assert.ok(outside(productionRoot, isolatedRoot) && outside(isolatedRoot, productionRoot),
    "--guest-root must be separate from the production guest volume");
  const formats = JSON.parse(read("Documents/Protocol/Software/formats.json")).formats;
  const headerRows = formats.filter((format) => ["executable", "shared", "driver"].includes(format.kind));
  const scanImage = (file) => {
    const header = Buffer.alloc(8);
    const handle = fs.openSync(file, "r");
    let readBytes;
    try { readBytes = fs.readSync(handle, header); } finally { fs.closeSync(handle); }
    const magic = header.toString("ascii", 0, 4);
    const version = header.readUInt16LE(4);
    const kind = header.readUInt16LE(6);
    if (readBytes < header.length || !headerRows.some((format) => format.magic === magic && format.kindCode === kind && format.versions.includes(version))) {
      guestImageFailures.push({ path: file, magic, version, kind });
    }
    guestImages++;
  };
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile() && entry.name.endsWith('.zo.drvmeta')) {
        validateDriverMetaBytes(fs.readFileSync(file), file);
        assert.ok(fs.lstatSync(file.slice(0, -'.drvmeta'.length)).isFile(), `missing registered image for ${file}`);
      } else if (entry.isFile() && entry.name === 'drivers.index' && path.dirname(file) === path.join(isolatedRoot, 'drivers')) {
        const names = fs.readdirSync(dir).filter(name => name.endsWith('.zo.drvmeta'));
        assert.equal(fs.readFileSync(file, 'utf8'), formatDriversIndex(names), 'incomplete driver registration');
      } else if (entry.isFile() && !/\.(?:debug|obrmeta|json)$/.test(entry.name)) scanImage(file);
      else if (entry.isSymbolicLink()) guestImageFailures.push({ path: file, reason: "unexpected image symlink" });
    }
  };
  for (const dir of ["kernel", "os", "app", "lib", "bin", "drivers"]) {
    const root = path.join(isolatedRoot, dir);
    if (fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) visit(root);
  }
  assert.ok(guestImages > 0, "--guest-root contains no guest images in standard product directories");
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

/* Compare the live KABI registry with its schema and reject dispatch numbers
   outside it. A registered operation is not a claim of runtime coverage. */
const kabiSchema = JSON.parse(read("Documents/Protocol/PhysicalHardware/Cpu/ZKABI2.schema.json"));
const kabiRows = kabiSchema.tables.find((table) => table.name === "KABIOperation").rows;
const kabiRegistry = read("Documents/Protocol/PhysicalHardware/Cpu/KABIOperationRegistry.md");
const documentedOperations = [...kabiRegistry.matchAll(/^\|<a id="n(\d+)"><\/a>(\d+)\|`([^`]+)`\|([^|]+)\|$/gm)]
  .map(([, anchor, code, name, contract]) => {
    assert.equal(anchor, code, `KABI operation ${name} anchor matches its number`);
    return { code: Number(code), name, contract: contract.trim() };
  });
assert.deepEqual(documentedOperations, kabiRows, "KABI schema and operation registry match");
const registeredOperations = new Set(kabiRows.map((row) => row.code));
assert.equal(registeredOperations.size, kabiRows.length, "KABI operation numbers are unique");
const dispatcher = fs.readdirSync(path.join(repo, "ZerOS-PRO/Kernel/Sys")).filter(file => /^kabi\w*\.obr$/u.test(file))
  .map((file) => read(`ZerOS-PRO/Kernel/Sys/${file}`)).join("\n");
const dispatchNumbers = new Set([...dispatcher.matchAll(/\bop\s*==\s*(\d+)L/g)].map((match) => Number(match[1])));
for (const match of dispatcher.matchAll(/\bop >= (\d+)L && op <= (\d+)L/g)) {
  const first = Number(match[1]);
  const last = Number(match[2]);
  assert.ok(first <= last && last - first < registeredOperations.size, "KABI dispatch range is bounded by the registered operation count");
  for (let value = first; value <= last; value++) dispatchNumbers.add(value);
}
assert.ok(dispatchNumbers.size > 0, "KABI dispatch operation references found");
const unregisteredDispatchNumbers = [...dispatchNumbers].filter((code) => !registeredOperations.has(code));

/* The retired memory modules have no runtime files or importers. */
const retiredMemoryModuleRe = /(?:\/|['"])(?:Zmp1BitProtocol|BlockSpan)(?:\.(?:ts|mjs|js))?(?:['"]|$)/m;
const retiredMemoryModules = runtimeSourceFiles.filter((rel) =>
  retiredMemoryModuleRe.test(rel)
  || (rel !== "Toolchain/i2-toolchain-scan.test.mjs" && /\.(ts|mjs|js)$/.test(rel) && retiredMemoryModuleRe.test(read(rel))));
const vmText = read("ZerOS-PRO/Kernel/Mm/vm.obr");
assert.ok(vmText.includes("memory::moveBytes(to, from, count)"));
assert.equal(vmText.includes("memory::move("), false, "vm.obr uses byte moveBytes only");

/* Retired capacity rules and their dedicated positive/negative suites. */
const plannedFiles = new Set(loadTestPlan(repo).flatMap((step) => step.files));
const capacitySuites = [
  "line-shell-budget.test.mjs",
  "text-library-capacity.test.mjs",
  "path-limit-consistency.test.mjs",
  "command-stream-block.test.mjs",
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
const missingCapacitySuites = [...new Set(capacitySuites)].filter((name) => !plannedFiles.has(`Toolchain/${name}`));
const lineSrc = read("Compiler/ObrCompiler/lib/obr/text/line.obr");
const jsonSrc = read("Compiler/ObrCompiler/lib/obr/text/json.obr");
const retiredCapacityChecks = [
  { rule: "line 240 B / 32 history ceilings absent", ok: !["len >= 240L", "next > 240L", "got > 240L", "count >= 32L", "index * 2112L"].some((m) => lineSrc.includes(m)) && lineSrc.includes("ensureHistTable") },
  { rule: "JSON recursion bounded at 64 and reported bad", ok: /\bJsonDepthMax\s*=\s*64L?\s*;/.test(jsonSrc) && /if \(\s*(?:\(long\))?depth >= JsonDepthMax\)\s*\{\s*return -1L?;/.test(jsonSrc) },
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
const reviewedBlockingWait = new Set([
  "ZerOS-PRO/Hardware/Cpu/Bootstrap/CpuRuntime.ts",
  "ZerOS-PRO/Hardware/Motherboard/Host/MemoryLink.ts",
]);
for (const item of blockingAtomics) {
  assert.ok(reviewedBlockingWait.has(item.path), `unreviewed blocking wait: ${item.path}`);
  assert.match(item.line, /,\s*1\s*\);/, `${item.path} blocking wait stays bounded to 1 ms`);
}
const reviewedRustSleeps = new Set([
  "ethernet_windows.rs", "port.rs", "radio.rs", "radio_windows.rs", "switch.rs", "wire.rs", "znc2.rs",
].map((file) => `ZerOS-PRO/Hardware/Nic/Server/src/${file}`));
assert.deepEqual(rustSleeps.filter((file) => !reviewedRustSleeps.has(file)), [], "unreviewed Rust blocking sleep");
assert.equal(guestTimers.length, 0, "guest Obr has no host timer/Atomics wait");

/* Review distinct sources with the same basename in compiled guest targets. */
const targets = guestTargets(repo);
const retiredUserPath = /^ZerOS-PRO\/Resource\/User(?:\/|$)/i;
const duplicateTargetSources = new Map();
for (const target of targets) {
  for (const include of target.includes) {
    const rel = path.relative(repo, include).split(path.sep).join("/");
    assert.doesNotMatch(rel, retiredUserPath, `${target.id}: retired userland include`);
  }
  for (const source of target.sources) {
    const rel = path.relative(repo, source).split(path.sep).join("/");
    assert.doesNotMatch(rel, retiredUserPath, `${target.id}: retired userland source`);
    const base = path.basename(rel);
    if (!duplicateTargetSources.has(base)) duplicateTargetSources.set(base, new Set());
    duplicateTargetSources.get(base).add(rel);
  }
}
const reviewedDuplicateTargets = new Map([
  ["proc.obr", "kernel process table vs SDK client library"],
  ["nic.obr", "kernel NIC core vs /app/nic self-check"],
  ["gpu.obr", "kernel GPU ring vs GPU driver"],
  ["text.obr", "SDK text library vs vim text helper"],
  ["display.obr", "Display configuration command and Vim renderer"],
  ["service.obr", "kernel self-start manager vs /bin/service control command"],
  ["sh.obr", "/os/sh gate vs /bin/sh wrapper"],
  ["prompt.obr", "shell prompt drawer vs vim ex prompt"],
  ["env.obr", "shell env module vs /bin/env command"],
  ["expand.obr", "shell expand module vs /bin/expand command"],
  ["time.obr", "/lib/time driver vs /bin/time wrapper"],
  ["curl.obr", "Driver/Curl curl implementation vs /bin/curl thin wrapper"],
  ["config.obr", "Pi configuration vs Vim runtime configuration"],
  ["delta.obr", "Vim edit journal vs /bin/delta command"],
  ["http.obr", "Pi provider transport vs NIC HTTP implementation"],
  ["input.obr", "Raw input library and the Shell and Vim terminal decoders"],
  ["clipboard.obr", "Clipboard device client and Vim register integration"],
  ["ime.obr", "Input-context client library and input-method executable"],
  ["layout.obr", "Obr input protocol layout vs Vim editor layout"],
  ["locale.obr", "Pi localization vs /bin/locale command"],
  ["screen.obr", "Pi UI screen vs screen command library"],
  ["terminal.obr", "Pi tool terminal integration vs Vim terminal I/O"],
]);
const duplicateGroups = [];
for (const [base, files] of [...duplicateTargetSources.entries()].sort(([a], [b]) => a.localeCompare(b))) {
  if (files.size < 2) continue;
  duplicateGroups.push({ base, files: [...files].sort(), reason: reviewedDuplicateTargets.get(base) ?? null });
}
assert.deepEqual(duplicateGroups.filter((g) => g.reason === null).map((g) => g.base), [], "new same-name compiled target needs review");

const report = {
  timestamp: new Date().toISOString(),
  activeProtocolIds: activeIds,
  withdrawnProtocolIds: withdrawnIds,
  oldIdScan: {
    runtimeFiles: runtimeSourceFiles.length,
    activeHits: oldIdHits,
    legacyAllowlistHits: allowedOldIdHits,
    generatedFiles: generatedExplicit.length,
    generatedHits: generatedOldIdHits,
  },
  activeConfigFailures,
  manifestFiles,
  manifestFailures,
  currentMagics,
  oldMagicConstantHits,
  guestImages: { root: options["guest-root"] ?? null, scanned: guestImages, failures: guestImageFailures },
  kabi: { documentedOperations: kabiRows.length, dispatchNumbers: [...dispatchNumbers].sort((a, b) => a - b), unregisteredDispatchNumbers },
  bitAddress: {
    legacyAdapters: [...legacyIdAllowlist.entries()],
    retiredMemoryModules,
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
  },
};

const failures = {
  oldIdHits, activeConfigFailures, manifestFailures, generatedOldIdHits, oldMagicConstantHits,
  guestImageFailures, unregisteredDispatchNumbers, retiredMemoryModules,
  capacity: retiredCapacityChecks.filter((check) => !check.ok),
};
if (options.report) {
  const target = path.resolve(options.report);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}
for (const [check, findings] of Object.entries(failures)) {
  assert.deepEqual(findings, [], `${check}: ${JSON.stringify(findings)}`);
}
console.log(`i2-toolchain-scan: source and ${generatedExplicit.length} generated protocol files checked; ` +
  `${kabiRows.length} KABI registry rows, ${dispatchNumbers.size} distinct dispatch numbers checked; ` +
  `${blockingAtomics.length} bounded waits; ${duplicateGroups.length} reviewed compiled duplicate groups; ` +
  `guest images ${options["guest-root"] ? `checked (${guestImages})` : "not requested"}; no runtime suites executed`);
