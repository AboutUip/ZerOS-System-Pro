/**
 * E2-command-inventory gate.
 *
 * Verifies the union of real guest build targets, the full Resource/Bin
 * source tree, top-level commands, option literals, 176 historical help samples, per-artifact metadata
 * (caller/link/options/output/status/boundaries/positive/negative), the L02
 * direct-4096L sweep, stale detection and negative validator mutations.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import console from "node:console";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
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
assert.equal(s.sourceFilesTotal, 221);
assert.equal(s.sourceFiles, 219);
assert.equal(s.sourceFilesObr, 210);
assert.equal(s.sourceFilesMr, 9);
assert.equal(s.nonSourceFiles, 2);
assert.equal(s.buildTargets, 230);
assert.equal(s.commandsBuilt, 201);
assert.equal(s.commandsWithCorpus, 201);
assert.equal(s.commandsWithOptions, 198);
assert.equal(s.commandOptions, 1695);
assert.equal(s.historicalHelpSamples, 176);
assert.equal(s.historicalHelpMatched, 176);
assert.deepEqual(s.historicalHelpRemoved, []);
assert.equal(s.newSinceHistorical.length, 25);
assert.equal(s.blockSize.scannedSources, 219);
assert.equal(s.blockSize.directIo4096Hits, 0);
assert.equal(s.blockSize.ioOctets, 262144);
assert.equal(s.sourceOnlyFiles, 12);
assert.equal(s.binSourceFilesInBuild, 207);
assert.equal(s.binSourceFilesNotInBuild, 12);
assert.equal(s.buildOnlySourceFiles, 198);
assert.ok(inventory.artifacts.some(item => item.id === 'app/pi' && item.kind === 'app'));
assert.ok(!inventory.artifacts.some(item => item.id === 'bin/pi'));
assert.deepEqual(s.targetKinds, {
  app: 7,
  command: 201,
  driver: 5,
  kernel: 1,
  "shared-library": 10,
  shell: 1,
  "system-image": 3,
  "temporary-check-fixture": 2,
});

/* Historical help samples: 176 old samples are a subset of the current commands. */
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
assert.deepEqual(s.newSinceHistorical.slice().sort(), ["crash", "curl", "display", "fdisk", "free", "groupadd", "groupdel", "groupmod", "hostsh", "lsblk", "lscpu", "lsof", "mount", "nc", "passwd", "service", "stat", "su", "syslog", "trapuser", "umount", "useradd", "userdel", "usermod", "wget"]);

/* Source tree / build union completeness. */
assert.equal(inventory.sourceTree.length, s.sourceFilesTotal);
assert.equal(inventory.sourceTree.filter((file) => file.source).length, s.sourceFiles);
const nonSourceFiles = inventory.sourceTree.filter((file) => !file.source);
assert.equal(nonSourceFiles.length, 2);
assert.ok(nonSourceFiles.every((file) => file.kind === "non-source"));
for (const file of inventory.sourceTree) {
  assert.ok(fs.existsSync(path.join(repo, file.path)), `source tree file exists: ${file.path}`);
  assert.match(file.sha256, /^[0-9a-f]{64}$/);
}
assert.equal(inventory.buildUnion.sourceOnlyFiles.length, 12);
assert.equal(inventory.buildUnion.sourceOnlyFiles.filter((rel) => rel.endsWith(".mr")).length, 9);
assert.equal(inventory.buildUnion.sourceOnlyFiles.filter((rel) => rel.endsWith(".obr")).length, 3);
assert.ok(inventory.buildUnion.buildOnlySourceCount > 0);

/* Per-artifact required fields and positive/negative contracts. */
assert.equal(inventory.artifacts.length, s.buildTargets);
assert.equal(new Set(inventory.artifacts.map((item) => item.id)).size, s.buildTargets);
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
assert.equal(block.scannedSources, s.sourceFiles);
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
  ["duplicate artifact id", (copy) => { copy.artifacts.push(globalThis.structuredClone(copy.artifacts[0])); }],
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
  const copy = globalThis.structuredClone(inventory);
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

console.log(`command-inventory: ${s.sourceFiles} sources; ${s.buildTargets} build targets; ${s.commandsBuilt} commands / ${s.commandOptions} options / ${s.commandsWithCorpus} corpus; 176 historical help samples matched (${s.newSinceHistorical.length} new); L02 direct4096=0; 10 negative mutations rejected`);
