import assert from "node:assert/strict";
import { buildInventory, renderMarkdown, validateInventory } from "./operation-inventory.mjs";
import { checkGenerated, generatedFiles, json, repo, sourcePath } from "./inventory-support.mjs";

const inventory = buildInventory(repo);
const outputs = generatedFiles("OperationInventory", inventory, renderMarkdown);
checkGenerated(repo, outputs);
assert.throws(() => checkGenerated(repo, outputs.map(([file, text]) => [file, text + "stale\n"])),
  /stale: Documents\/Migration\/OperationInventory\.json\nstale: Documents\/Migration\/OperationInventory\.md/u);

const registry = json(repo, "Documents/Protocol/protocols.json");
const operationIds = new Set(inventory.operations.map((op) => op.id));
const expectedOperations = registry.protocols.flatMap(({ id, schema }) => json(repo, schema.path).tables
  .filter((table) => table.name !== "Config")
  .flatMap((table) => table.rows.map((row) => `${id}.${table.name}.${row.name}`)));
assert.deepEqual(inventory.operations.map(({ id }) => id).sort(), expectedOperations.sort());
assert.deepEqual(inventory.consumers.map(({ protocol }) => protocol).sort(), registry.protocols.map(({ id }) => id).sort());
for (const entry of registry.protocols) {
  const consumers = inventory.consumers.find(({ protocol }) => protocol === entry.id);
  assert.deepEqual(consumers.registered.map(({ path, symbol }) => ({ path, symbol })), entry.consumers);
  for (const file of [...consumers.literalReferences, ...consumers.registered.map((item) => item.path)]) {
    assert.ok(sourcePath(file), `consumer belongs to source checkout: ${file}`);
  }
  assert.ok(consumers.linkedLiteralReferences.every((file) => consumers.literalReferences.includes(file)));
}
assert.deepEqual(inventory.devices, json(repo, "ZerOS-PRO/Hardware/Machine/MachineSpec.json").devices);
for (const feature of inventory.features) {
  assert.ok(feature.operations.length && feature.operations.every((id) => operationIds.has(id)), feature.id);
  assert.ok(feature.sources.length, feature.id);
}
for (const item of inventory.librariesAndDrivers.linkedModules) {
  assert.equal(item.kindCode, item.role === "shared-library" ? 2 : 3, item.id);
}
assert.deepEqual(inventory.cancellations.map(({ id }) => id).sort(), registry.tombstones.map(({ id }) => id).sort());
for (const tomb of registry.tombstones) {
  const { productSignoff, disposition } = inventory.cancellations.find(({ id }) => id === tomb.id);
  assert.equal(disposition, "explicit-cancel");
  assert.equal(productSignoff.date, tomb.withdrawnIn);
  assert.equal(productSignoff.reason, tomb.reason);
  assert.equal(inventory.operations.some(({ protocol }) => protocol === tomb.id), false);
}
assert.equal(inventory.unregisteredService.status, "ZXD2.Status.UNSUPPORTED");
assert.match(inventory.unregisteredService.productSignoff.record, /ZKABI2\.md §3/u);

const mutations = {
  operations: (copy) => copy.operations.pop(),
  protocols: (copy) => copy.protocols[0].operations.pop(),
  cancellations: (copy) => { delete copy.cancellations[0].productSignoff; },
  unregisteredService: (copy) => { copy.unregisteredService.status = "ZXD2.Status.OK"; },
  features: (copy) => { copy.features[0].operations = ["ZKABI2.KABIOperation.missing"]; },
  devices: (copy) => copy.devices.pop(),
  librariesAndDrivers: (copy) => copy.librariesAndDrivers.linkedModules.pop(),
  consumers: (copy) => { copy.consumers[0].registered[0].symbol = "missing"; },
  commands: (copy) => { copy.commands[0].options.push("--fabricated"); },
};
for (const [section, mutate] of Object.entries(mutations)) {
  const copy = structuredClone(inventory);
  mutate(copy);
  assert.throws(() => validateInventory(copy, repo), new RegExp(`inventory differs from source: ${section}$`, "u"));
}
console.log(`operation-inventory: ${operationIds.size} normative records; ${inventory.cancellations.length} protocol signoffs; stale and ${Object.keys(mutations).length} section mutations rejected`);
