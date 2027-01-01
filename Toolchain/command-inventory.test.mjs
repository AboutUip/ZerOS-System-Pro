import assert from "node:assert/strict";
import { firmwareTargets, guestTargets } from "./Build/Plan.mjs";
import { FirmwareStages, RequiredBootImages } from "../ZerOS-PRO/Hardware/Nas/Server/provision-images.mjs";
import { buildInventory, corpusFile, hasMainDefinition, optionLiterals, renderMarkdown, validateCommandInventory }
  from "./command-inventory.mjs";
import { checkGenerated, generatedFiles, json, repo } from "./inventory-support.mjs";

const inventory = buildInventory(repo);
const outputs = generatedFiles("CommandInventory", inventory, renderMarkdown);
checkGenerated(repo, outputs);
assert.throws(() => checkGenerated(repo, outputs.map(([file, text]) => [file, text + "stale\n"])),
  /stale: Documents\/Migration\/CommandInventory\.json\nstale: Documents\/Migration\/CommandInventory\.md/u);

const artifacts = new Map(inventory.artifacts.map((item) => [item.id, item]));
const commands = inventory.artifacts.filter((item) => item.role === "command");
const corpus = json(repo, corpusFile);
assert.deepEqual(commands.map((item) => item.id).sort(), corpus.commands.map(({ name }) => `bin/${name}`).sort());
for (const { name, command, exit } of corpus.commands) {
  assert.deepEqual(artifacts.get(`bin/${name}`).example, { file: corpusFile, command, expectedExit: exit });
}
assert.deepEqual(inventory.artifacts.filter((item) => item.role === "firmware").map((item) => item.id).sort(), [...FirmwareStages].sort());
const installed = new Set(inventory.artifacts.filter((item) => item.destination === "guest root").flatMap((item) => [item.output, ...item.aliases]));
for (const file of RequiredBootImages) assert.ok(installed.has(file), `provisioning image ${file}`);
assert.equal(artifacts.get("app/pi").role, "app");
assert.equal(artifacts.has("bin/pi"), false);
assert.deepEqual(artifacts.get("app/vim").aliases, ["bin/vim"]);
for (const name of ["term", "ime"]) {
  const app = artifacts.get(`app/${name}`);
  if (app) assert.deepEqual(app.aliases, [`bin/${name}`]);
}
for (const item of inventory.artifacts) {
  const kind = item.role === "shared-library" ? 2 : item.role === "driver" ? 3 : 1;
  assert.equal(item.image.kindCode, kind, item.id);
  assert.equal(item.image.format, "ZBIN", item.id);
  assert.ok(item.link.compilerFlags.includes("-zbin"), item.id);
  assert.equal(item.link.mode, "source-to-image", item.id);
  if (item.role === "check-fixture") {
    assert.equal(item.output, null);
    assert.equal(item.destination, "staging-only");
  }
}

assert.equal(hasMainDefinition('/* deRfun main(): int {} */\nstring tip = "deRfun main() {";\ndeRfun main(): int;'), false);
assert.equal(hasMainDefinition("deRfun /* comment */ main(\n): int { return 0; }"), true);
assert.deepEqual(optionLiterals('"https://host"; /* "--not-an-option" */ "--real"; // "--ignored"'), ["--real"]);

// Mutate actual plan rows, not just the rendered inventory. These would still
// produce internally consistent counts and fresh files in a plan-only check.
for (const predicate of [
  (item) => item.id.startsWith("bin/"),
  (item) => item.id === "app/pi",
  (item) => item.temporary,
  (item) => item.id === "drivers/kbd",
  (item) => item.id === "lib/obr.sys.io",
  (item) => item.id === "kernel",
]) {
  const removed = guestTargets(repo).find(predicate);
  assert.ok(removed);
  assert.throws(() => buildInventory(repo, {
    guest: (root, options) => guestTargets(root, options).filter((item) => item.id !== removed.id),
  }), /guest targets versus entry points, manifests and wired consumers mismatch/u, `missing ${removed.id}`);
}
for (const module of inventory.artifacts.filter((item) => item.manifest)) {
  assert.throws(() => buildInventory(repo, {
    guest: (root, options) => guestTargets(root, options).filter((item) => item.id !== module.id),
  }), /guest targets versus entry points, manifests and wired consumers mismatch/u, `missing ${module.id}`);
}
assert.throws(() => buildInventory(repo, {
  firmware: (root) => firmwareTargets(root).filter((item) => item.id !== FirmwareStages[0]),
}), /ROM targets versus firmware provisioning stages mismatch/u);
assert.throws(() => buildInventory(repo, {
  guest: (root, options) => guestTargets(root, options).map((item) => item.id === "drivers/kbd"
    ? { ...item, kind: 1, driver: false, linkFlags: [], flags: item.flags.filter((flag) => flag !== "-driver") } : item),
}), /drivers\/kbd: build kind, role flags or install policy/u);
assert.throws(() => buildInventory(repo, {
  guest: (root, options) => guestTargets(root, options).map((item) => item.id === "app/pi"
    ? { ...item, sources: item.sources.slice(0, 1) } : item),
}), /app\/pi: sources do not match/u);
assert.throws(() => buildInventory(repo, {
  guest: (root, options) => guestTargets(root, options).map((item) => item.id === "app/vim" ? { ...item, aliases: [] } : item),
}), /app\/vim: output, aliases or manifest/u);

const missing = structuredClone(inventory);
missing.artifacts.pop();
assert.throws(() => validateCommandInventory(missing, repo), /inventory differs from source: artifacts/u);
console.log(`command-inventory: ${commands.length} corpus cases; ${inventory.artifacts.length} guest and ROM targets; stale, omission and role mutations rejected`);
