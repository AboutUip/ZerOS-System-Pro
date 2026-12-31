/**
 * A1-operation-inventory gate.
 *
 * Verifies the migration archive is complete and current against protocol
 * tombstones/schemas, legacy syscall enum and kernel service table, boot/fault
 * sources, libraries/drivers/legacy copies, platform devices, command option
 * literals and live product consumers. Also verifies build-target isolation,
 * explicit-cancel signoffs, missing-capability emptiness, stale detection and
 * in-memory negative mutations of the validator.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import console from "node:console";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { buildInventory, renderMarkdown, validateInventory } from "./operation-inventory.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const jsonRel = "Documents/Migration/OperationInventory.json";
const mdRel = "Documents/Migration/OperationInventory.md";
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");
const readBytes = (rel) => fs.readFileSync(path.join(repo, rel));

const inventory = buildInventory(repo);
validateInventory(inventory, repo);
assert.equal(read(jsonRel), `${JSON.stringify(inventory, null, 2)}\n`, "generated JSON matches source");
assert.equal(read(mdRel), renderMarkdown(inventory), "generated Markdown matches source");
for (const rel of [jsonRel, mdRel]) assert.equal(readBytes(rel).includes(0), false, `no NUL in ${rel}`);
const check = spawnSync(process.execPath, ["Toolchain/operation-inventory.mjs", "--check"], { cwd: repo, encoding: "utf8", windowsHide: true });
assert.equal(check.status, 0, check.stderr || check.stdout);
assert.match(check.stdout, /\[operation-inventory\] archive ok/);

const s = inventory.summary;
assert.equal(s.oldProtocols, 21);
assert.equal(s.newOperations, 265);
assert.deepEqual(s.newOperationCategories, {
  "cpu-instruction": 56,
  "device-operation": 125,
  "draw-compute": 10,
  status: 18,
  "system-call": 56,
});
assert.equal(s.legacySyscalls, 92);
assert.equal(s.legacyKernelServices, 70);
assert.equal(s.legacyServiceCallSites, 17);
for (const service of [73, 74, 75, 76, 77, 172, 173, 174, 175, 176, 177, 178, 179, 180]) {
  assert.ok(inventory.legacyKernelServices.some(entry => entry.service === service && entry.disposition === 'guest-combination'));
}
assert.equal(s.bootFaultPaths, 12);
assert.equal(s.legacyUserlandCopies, 62);
assert.equal(s.platformDevices, 1);
assert.equal(s.protocolEndpoints, 21);
assert.equal(s.commands, 201);
assert.equal(s.commandOptions, 1695);
assert.equal(s.oldProtocolIdHitsInBuildSources, 0);
assert.equal(s.legacyCopiesInBuildSources, 0);
assert.equal(s.missingCapabilities, 0);
assert.equal(s.dispositions["explicit-cancel"], 21 + 1 + 17);
assert.equal(s.dispositions["new-operation"] + s.dispositions["guest-combination"] + s.dispositions["explicit-cancel"] > 0, true);
assert.equal(inventory.buildTargets.targets, 230);
assert.equal(inventory.buildTargets.sourceFiles.length, 405);
for (const part of ['Core/keystore.obr', 'Core/locale.obr', 'UI/screen.obr']) {
  assert.ok(inventory.buildTargets.sourceFiles.includes('ZerOS-PRO/Resource/App/pi/' + part));
}
assert.ok(inventory.buildTargets.sourceFiles.includes('ZerOS-PRO/Resource/App/vim/IO/delta.obr'));
assert.equal(inventory.buildTargets.sourceFiles.includes("ZerOS-PRO/Kernel/Exec/imagecheck.obr"), true);
assert.equal(inventory.buildTargets.sourceFiles.some((rel) => rel.startsWith("ZerOS-PRO/Resource/User/")), false);
assert.equal(inventory.missingCapabilities.length, 0);

/* Tombstones, active schemas and signoffs. */
const registry = JSON.parse(read("Documents/Protocol/protocols.json"));
assert.equal(inventory.oldProtocols.length, registry.tombstones.length);
for (const tomb of registry.tombstones) {
  const archived = inventory.oldProtocols.find((entry) => entry.id === tomb.id);
  assert.ok(archived, `tombstone archived: ${tomb.id}`);
  assert.equal(archived.disposition, "explicit-cancel");
  assert.equal(archived.sourceDocumentPresent, false, `old document absent: ${tomb.id}`);
  assert.equal(archived.productSignoff.record, `Documents/Protocol/protocols.json#tombstones/${tomb.id}`);
  assert.equal(archived.productSignoff.owner, "protocol registry");
  assert.equal(archived.productSignoff.date, tomb.withdrawnIn);
  assert.equal(archived.productSignoff.reason, tomb.reason);
  assert.equal(archived.successorProtocols.every((id) => registry.protocols.some((protocol) => protocol.id === id)), true);
}
for (const tomb of registry.tombstones.slice(0, 5)) {
  assert.equal(inventory.newOperations.some((row) => row.protocol === tomb.id), false, `withdrawn protocol has no active operation: ${tomb.id}`);
}

/* Legacy syscall/service mappings and explicit signoffs. */
for (const entry of inventory.legacySyscalls) {
  assert.ok(["new-operation", "guest-combination", "explicit-cancel"].includes(entry.disposition));
  if (entry.disposition === "new-operation") assert.ok(entry.newOperations.length > 0, `${entry.id} targets`);
  if (entry.disposition === "guest-combination") assert.ok(entry.composedOf.length > 0, `${entry.id} basis`);
  if (entry.disposition === "explicit-cancel") assert.ok(entry.productSignoff.record.length > 0, `${entry.id} signoff`);
}
for (const entry of inventory.legacyKernelServices) {
  assert.ok(entry.service > 0);
  if (entry.disposition === "new-operation") assert.ok(entry.newOperations.length > 0, `${entry.id} targets`);
  if (entry.disposition === "guest-combination") assert.ok(entry.composedOf.length > 0, `${entry.id} basis`);
}
for (const entry of inventory.legacyServiceCallSites) {
  assert.equal(entry.disposition, "explicit-cancel");
  assert.equal(entry.productSignoff.record, "Documents/Protocol/PhysicalHardware/Cpu/ZKABI2.md §3");
  assert.equal(entry.productSignoff.owner, "normative protocol decision");
}

/* Boot/fault, libraries, devices and commands. */
for (const entry of inventory.bootFaultPaths) {
  assert.ok(["boot", "fault"].includes(entry.category));
  assert.ok(entry.sources.length > 0);
  for (const source of entry.sources) assert.ok(fs.existsSync(path.join(repo, source)), `boot/fault source exists: ${source}`);
}
const libraryFiles = new Set(inventory.libraries.active.map((entry) => entry.source));
assert.ok(inventory.libraries.active.every((entry) => entry.disposition === "guest-combination" && entry.composedOf.length > 0));
assert.ok(libraryFiles.has("Compiler/ObrCompiler/lib/obr/protocol/generated.mr"));
assert.ok(libraryFiles.has("Compiler/ObrCompiler/lib/obr/proc/proc.mr"));
const legacyCopyFiles = new Set(inventory.libraries.legacyUserlandCopies.map((entry) => entry.source));
assert.equal(legacyCopyFiles.size, s.legacyUserlandCopies);
for (const entry of inventory.libraries.legacyUserlandCopies) {
  assert.ok(entry.source.startsWith("ZerOS-PRO/Resource/User/"));
  assert.equal(inventory.buildTargets.sourceFiles.includes(entry.source), false);
}
assert.equal(inventory.devices.platform[0].deviceId, "trng0");
assert.equal(inventory.devices.platform[0].disposition, "new-operation");
assert.equal(inventory.devices.protocolEndpoints.length, 21);
for (const endpoint of inventory.devices.protocolEndpoints) {
  assert.ok(endpoint.operations.length > 0, `${endpoint.protocol} has registered operations`);
}
for (const command of inventory.commands) {
  assert.equal(command.disposition, "guest-combination");
  assert.equal(command.corpus.file, "Compiler/Debugger/Tools/ztrace-corpus.json");
  assert.ok(command.options.every((option) => option.disposition === "guest-combination" && option.token.length > 1));
  assert.ok(fs.existsSync(path.join(repo, command.source)), `command source exists: ${command.source}`);
}

/* Consumers: registered contacts exist; live product references do not claim implementation. */
assert.equal(inventory.consumers.length, registry.protocols.length);
for (const consumer of inventory.consumers) {
  assert.ok(consumer.registeredConsumers.length > 0, `${consumer.protocol} registered consumers`);
  for (const registered of consumer.registeredConsumers) {
    assert.ok(fs.existsSync(path.join(repo, registered.path)), `${consumer.protocol} consumer exists: ${registered.path}`);
  }
  assert.ok(consumer.idSourceReferences.length > 0, `${consumer.protocol} live source references`);
  assert.ok(!consumer.idSourceReferences.some(rel => rel.startsWith('ZerOS-PRO/Hardware/Nas/Root/')), 'guest data excluded from the source inventory');
  assert.ok(consumer.buildSourceConsumers.every((rel) => inventory.buildTargets.sourceFiles.includes(rel)));
}

/* Validator negative mutations: every invalid archive is rejected. */
const invalidCases = [
  ["old protocol signoff removed", (copy) => { copy.oldProtocols[0].productSignoff = null; }],
  ["old protocol doc resurrected flag", (copy) => { copy.oldProtocols[0].sourceDocumentPresent = true; }],
  ["registered operation missing", (copy) => { copy.newOperations.pop(); }],
  ["unknown new-operation target", (copy) => { copy.legacySyscalls.find((entry) => entry.name === "Exit").newOperations = ["ZKABI2.KABIOperation.missing"]; }],
  ["empty guest basis", (copy) => { copy.bootFaultPaths[0].composedOf = []; }],
  ["legacy service missing", (copy) => { copy.legacyKernelServices.pop(); }],
  ["command option invalid disposition", (copy) => { copy.commands[0].options.push({ token: "--bad", disposition: "invalid" }); }],
  ["consumer path missing", (copy) => { copy.consumers[0].registeredConsumers[0].path = "ZerOS-PRO/missing.ts"; }],
  ["old id in build sources", (copy) => { copy.buildTargets.oldProtocolIdHitsInBuildSources.push({ path: "x", id: registry.tombstones[0].id }); }],
  ["missing capability left open", (copy) => { copy.missingCapabilities.push({ id: "gap" }); }],
];
for (const [label, mutate] of invalidCases) {
  const copy = globalThis.structuredClone(inventory);
  mutate(copy);
  assert.throws(() => validateInventory(copy, repo), Error, `validator must reject: ${label}`);
}

/* Stale generated archive detection (restore in finally). */
const originalMarkdown = read(mdRel);
try {
  fs.appendFileSync(path.join(repo, mdRel), "\nstale-check\n", "utf8");
  const stale = spawnSync(process.execPath, ["Toolchain/operation-inventory.mjs", "--check"], { cwd: repo, encoding: "utf8", windowsHide: true });
  assert.notEqual(stale.status, 0, "tampered generated archive must fail --check");
  assert.match(stale.stderr, /stale: Documents\/Migration\/OperationInventory\.md/);
} finally {
  fs.writeFileSync(path.join(repo, mdRel), originalMarkdown, "utf8");
}

console.log(`operation-inventory: 21 withdrawn protocols / ${s.newOperations} new operations / 92 legacy syscalls / ${s.legacyKernelServices} legacy services / ${String(s.legacyServiceCallSites)} cancelled call sites / 12 boot-fault paths / ${String(s.activeLibrariesAndDrivers)} library-driver files / 62 legacy copies / ${s.commands} commands (${s.commandOptions} options); build targets ${inventory.buildTargets.targets} guarded; 10 negative mutations rejected`);
