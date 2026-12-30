/**
 * E2-command-inventory gate.
 *
 * Verifies the union of real guest build targets (224), the full Resource/Bin
 * source tree (214 sources + 2 non-source files), 198 top-level commands,
 * 1531 option literals, 176 historical help samples, per-artifact metadata
 * (caller/link/options/output/status/boundaries/positive/negative), the L02
 * direct-4096L sweep, stale detection and negative validator mutations.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildInventory, renderMarkdown, validateCommandInventory } from "./command-inventory.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const jsonRel = "Documents/Migration/CommandInventory.json";
const mdRel = "Documents/Migration/CommandInventory.md";
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");
const inventory = buildInventory(repo);
validateCommandInventory(inventory, repo);
assert.equal(read(jsonRel), `${JSON.stringify(inventory, null, 2)}\n`, "generated JSON matches source");
assert.equal(read(mdRel), renderMarkdown(inventory), "generated Markdown matches source");
for (const rel of [jsonRel, mdRel, "Documents/Migration/HistoricalHelpSamples.json"]) {
  assert.equal(fs.readFileSync(path.join(repo, rel)).includes(0), false, `no NUL in ${rel}`);
}
const check = spawnSync(process.execPath, ["Toolchain/command-inventory.mjs", "--check"], { cwd: repo, encoding: "utf8", windowsHide: true });
assert.equal(check.status, 0, check.stderr || check.stdout);
assert.match(check.stdout, /\[command-inventory\] archive ok/);

const s = inventory.summary;
assert.equal(s.sourceFilesTotal, 216);
assert.equal(s.sourceFiles, 214);
assert.equal(s.sourceFilesObr, 206);
assert.equal(s.sourceFilesMr, 8);
assert.equal(s.nonSourceFiles, 2);
assert.equal(s.buildTargets, 224);
assert.equal(s.commandsBuilt, 198);
assert.equal(s.commandsWithCorpus, 198);
assert.equal(s.commandsWithOptions, 196);
assert.equal(s.commandOptions, 1531);
assert.equal(s.historicalHelpSamples, 176);
assert.equal(s.historicalHelpMatched, 176);
assert.deepEqual(s.historicalHelpRemoved, []);
assert.equal(s.newSinceHistorical.length, 22);
assert.equal(s.blockSize.scannedSources, 214);
assert.equal(s.blockSize.directIo4096Hits, 0);
assert.equal(s.blockSize.ioOctets, 262144);
assert.equal(s.sourceOnlyFiles, 11);
assert.equal(s.binSourceFilesInBuild, 203);
assert.equal(s.binSourceFilesNotInBuild, 11);
assert.equal(s.buildOnlySourceFiles, 171);
assert.deepEqual(s.targetKinds, {
  app: 6,
  command: 198,
  driver: 5,
  kernel: 1,
  "shared-library": 8,
  shell: 1,
  "system-image": 3,
  "temporary-check-fixture": 2,
});

/* Historical help samples: 176 old samples are a subset of current 198 commands. */
const helpSnapshot = JSON.parse(read("Documents/Migration/HistoricalHelpSamples.json"));
assert.equal(helpSnapshot.schema, "zeros.migration.help-samples/1");
assert.equal(helpSnapshot.commandCount, 176);
assert.equal(helpSnapshot.commands.length, 176);
assert.equal(new Set(helpSnapshot.commands.map((item) => item.cmd)).size, 176);
const currentNames = new Set(inventory.artifacts.filter((item) => item.kind === "command").map((item) => item.name));
for (const item of helpSnapshot.commands) {
  assert.equal(currentNames.has(item.cmd), true, `historical command still present: ${item.cmd}`);
  assert.equal(typeof item.prefix, "string");
  assert.match(item.sha256, /^[0-9a-f]{64}$/);
  assert.equal(item.status, 0);
}
assert.deepEqual(s.newSinceHistorical.slice().sort(), ["crash", "display", "fdisk", "free", "groupadd", "groupdel", "groupmod", "hostsh", "lsblk", "lscpu", "lsof", "mount", "passwd", "service", "stat", "su", "syslog", "trapuser", "umount", "useradd", "userdel", "usermod"]);

/* Source tree / build union completeness. */
assert.equal(inventory.sourceTree.length, 216);
assert.equal(inventory.sourceTree.filter((file) => file.source).length, 214);
const nonSourceFiles = inventory.sourceTree.filter((file) => !file.source);
assert.equal(nonSourceFiles.length, 2);
assert.ok(nonSourceFiles.every((file) => file.kind === "non-source"));
for (const file of inventory.sourceTree) {
  assert.ok(fs.existsSync(path.join(repo, file.path)), `source tree file exists: ${file.path}`);
  assert.match(file.sha256, /^[0-9a-f]{64}$/);
}
assert.equal(inventory.buildUnion.sourceOnlyFiles.length, 11);
assert.equal(inventory.buildUnion.sourceOnlyFiles.filter((rel) => rel.endsWith(".mr")).length, 8);
assert.equal(inventory.buildUnion.sourceOnlyFiles.filter((rel) => rel.endsWith(".obr")).length, 3);
assert.ok(inventory.buildUnion.buildOnlySourceCount > 0);

/* Per-artifact required fields and positive/negative contracts. */
assert.equal(inventory.artifacts.length, 224);
assert.equal(new Set(inventory.artifacts.map((item) => item.id)).size, 224);
for (const artifact of inventory.artifacts) {
  assert.equal(typeof artifact.caller, "string");
  assert.ok(artifact.caller.length > 0, `${artifact.id} caller`);
  assert.ok(artifact.linkMode.length > 0, `${artifact.id} linkMode`);
  assert.ok(Array.isArray(artifact.options), `${artifact.id} options`);
  assert.ok(artifact.output.length > 0, `${artifact.id} output`);
  assert.ok(artifact.sources.length > 0, `${artifact.id} sources`);
  assert.ok(artifact.boundaries.sourceBytes > 0, `${artifact.id} sourceBytes`);
  assert.ok(artifact.positive && artifact.negative, `${artifact.id} positive/negative`);
  assert.equal(Array.isArray(artifact.linkFlags), true);
  for (const source of artifact.sources) assert.ok(fs.existsSync(path.join(repo, source)), `${artifact.id} source exists: ${source}`);
  if (artifact.kind === "command") {
    assert.equal(artifact.positive.kind, "ztrace-corpus");
    assert.equal(artifact.status.expectedExit, artifact.positive.expectedExit);
    assert.equal(artifact.negative.kind, "option-contract-negative");
    assert.equal(artifact.negative.probe, `${artifact.name} --definitely-invalid-option`);
    assert.equal(artifact.boundaries.directIo4096, false, `${artifact.name} no direct 4096 I/O`);
  } else {
    assert.equal(artifact.positive.kind, "build-gate");
    assert.equal(artifact.negative.kind, "build/load-reject-gate");
  }
}

/* L02 block sweep. */
const block = inventory.blockSizeAudit;
assert.equal(block.scannedSources, 214);
assert.equal(block.directIo4096Hits.length, 0);
assert.equal(block.ioOctets, 262144);
assert.ok(block.ioOctetsSources.length >= 41);
assert.ok(block.semantic4096Sites.some((site) => site.path.endsWith("/uudecode.obr")));
assert.ok(block.semantic4096Sites.some((site) => site.path.endsWith("/uuencode.obr")));
assert.ok(block.semantic4096Sites.some((site) => site.path.endsWith("/lex.obr")));
assert.ok(block.semantic4096Sites.some((site) => site.path.endsWith("/tee.obr")));
const l02 = spawnSync(process.execPath, ["Toolchain/command-stream-block.test.mjs"], { cwd: repo, encoding: "utf8", windowsHide: true });
assert.equal(l02.status, 0, l02.stderr || l02.stdout);
assert.match(l02.stdout, /command-stream-block: 41 commands use ioOctets 262144/);

/* Validator negative mutations. */
const invalidCases = [
  ["missing artifact", (copy) => { copy.artifacts.pop(); }],
  ["duplicate artifact id", (copy) => { copy.artifacts.push(structuredClone(copy.artifacts[0])); }],
  ["missing caller", (copy) => { copy.artifacts[0].caller = ""; }],
  ["missing options array", (copy) => { delete copy.artifacts[0].options; }],
  ["missing command corpus positive", (copy) => { delete copy.artifacts.find((item) => item.kind === "command").positive; }],
  ["invalid command negative probe", (copy) => { const cmd = copy.artifacts.find((item) => item.kind === "command"); cmd.negative.probe = "wrong"; }],
  ["historical help count tampered", (copy) => { copy.summary.historicalHelpSamples = 175; }],
  ["source tree missing file", (copy) => { copy.sourceTree.pop(); }],
  ["direct 4096 hit injected", (copy) => { copy.blockSizeAudit.directIo4096Hits.push("ZerOS-PRO/Resource/Bin/cp.obr"); }],
  ["block sweep count tampered", (copy) => { copy.summary.blockSize.scannedSources = 201; }],
];
for (const [label, mutate] of invalidCases) {
  const copy = structuredClone(inventory);
  mutate(copy);
  assert.throws(() => validateCommandInventory(copy, repo), Error, `validator must reject: ${label}`);
}

/* Stale generated markdown detection and restore. */
const originalMarkdown = read(mdRel);
try {
  fs.appendFileSync(path.join(repo, mdRel), "\nstale-check\n", "utf8");
  const stale = spawnSync(process.execPath, ["Toolchain/command-inventory.mjs", "--check"], { cwd: repo, encoding: "utf8", windowsHide: true });
  assert.notEqual(stale.status, 0, "tampered generated archive must fail --check");
  assert.match(stale.stderr, /stale: Documents\/Migration\/CommandInventory\.md/);
} finally {
  fs.writeFileSync(path.join(repo, mdRel), originalMarkdown, "utf8");
}

console.log(`command-inventory: 216 Bin files = 214 sources (206 obr + 8 mr) + 2 non-source; 224 build targets; 198 commands / ${s.commandOptions} options / 198 corpus; 176 historical help samples matched (22 new); L02 214-source sweep direct4096=0; 10 negative mutations rejected`);
