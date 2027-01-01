/**
 * H1 versioned install / atomic activation / rollback / new-volume recovery regression.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { install, recover, rollback, status } from "./release-install.mjs";
import { createDeterministicZip } from "./release-zip.mjs";
import { makeReleaseStage } from "./release-test-fixture.mjs";

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-install-test-"));
try {
  const installRoot = path.join(temp, "install");
  const stage1 = makeReleaseStage(path.join(temp, "stage1"), "1.0.0", { tag: "one" });
  const stage2 = makeReleaseStage(path.join(temp, "stage2"), "1.0.1", { tag: "two" });
  const tree1 = JSON.parse(fs.readFileSync(path.join(stage1, "RELEASE-MANIFEST.json"), "utf8")).treeSha256;
  const tree2 = JSON.parse(fs.readFileSync(path.join(stage2, "RELEASE-MANIFEST.json"), "utf8")).treeSha256;
  assert.notEqual(tree1, tree2);

  const one = install(stage1, installRoot, "1.0.0");
  assert.equal(one.active, "1.0.0");
  assert.equal(one.previous, null);
  assert.equal(one.activeTreeSha256, tree1);
  assert.equal(status(installRoot).activeVerified, true);

  const two = install(stage2, installRoot, "1.0.1");
  assert.equal(two.active, "1.0.1");
  assert.equal(two.previous, "1.0.0");
  assert.deepEqual(two.installed, ["1.0.0", "1.0.1"]);
  assert.equal(status(installRoot).activeTreeSha256, tree2);
  assert.equal(status(installRoot).previousVerified, true);

  const rolled = rollback(installRoot);
  assert.equal(rolled.active, "1.0.0");
  assert.equal(rolled.previous, "1.0.1");
  assert.equal(status(installRoot).activeTreeSha256, tree1);
  assert.equal(status(installRoot).activeVerified, true);

  /* Roll forward again via rollback toggling is explicit and verified. */
  const forward = rollback(installRoot);
  assert.equal(forward.active, "1.0.1");
  assert.equal(status(installRoot).activeTreeSha256, tree2);
  assert.equal(fs.readdirSync(installRoot).some((name) => name.startsWith(".staging-")), false);
  assert.equal(fs.readdirSync(path.join(installRoot, "releases")).some((name) => name.endsWith(".tmp")), false);

  /* A tampered package must be rejected without changing active state. */
  const badStage = makeReleaseStage(path.join(temp, "bad"), "9.9.9", { tag: "bad" });
  fs.writeFileSync(path.join(badStage, "VERSION"), "tampered\n");
  assert.throws(() => install(badStage, installRoot, "9.9.9"), /verification failed/);
  const after = status(installRoot);
  assert.equal(after.active, "1.0.1");
  assert.equal(after.activeTreeSha256, tree2);
  assert.equal(fs.existsSync(path.join(installRoot, "releases", "9.9.9")), false);
  assert.equal(fs.readdirSync(installRoot).some((name) => name.startsWith(".staging-")), false);

  /* Zip package cold extraction + verification + install. */
  const zip = path.join(temp, "stage2.zip");
  createDeterministicZip(stage2, zip);
  const installRoot2 = path.join(temp, "install-zip");
  const fromZip = install(zip, installRoot2, "2.0.0");
  assert.equal(fromZip.active, "2.0.0");
  assert.equal(fromZip.activeTreeSha256, tree2);
  assert.equal(status(installRoot2).activeVerified, true);

  /* Rollback must work even when the active release is damaged; target stays verified. */
  const installRoot3 = path.join(temp, "install-damaged");
  install(stage1, installRoot3, "1.0.0");
  install(stage2, installRoot3, "1.0.1");
  fs.writeFileSync(path.join(installRoot3, "releases", "1.0.1", "VERSION"), "damaged\n");
  assert.equal(status(installRoot3).activeVerified, false);
  const rescued = rollback(installRoot3);
  assert.equal(rescued.active, "1.0.0");
  assert.equal(rescued.previous, "1.0.1");
  assert.equal(status(installRoot3).activeVerified, true);
  assert.equal(status(installRoot3).previousVerified, false);
  assert.throws(() => rollback(installRoot3), /rollback target is damaged/);

  /* New-volume recovery copies every verified release and state atomically. */
  const sourceRoot = path.join(temp, "install-recover-src");
  install(stage1, sourceRoot, "1.0.0");
  install(stage2, sourceRoot, "1.0.1");
  const recoveredRoot = path.join(temp, "recovered-volume");
  const recovered = recover(sourceRoot, recoveredRoot);
  assert.equal(recovered.active, "1.0.1");
  assert.equal(recovered.previous, "1.0.0");
  assert.equal(recovered.activeVerified, true);
  assert.equal(recovered.previousVerified, true);
  assert.deepEqual(recovered.installed, ["1.0.0", "1.0.1"]);
  assert.equal(recovered.activeTreeSha256, tree2);
  assert.equal(recovered.previousTreeSha256, tree1);

  /* Recovery must refuse a damaged source before creating a new root. */
  fs.writeFileSync(path.join(sourceRoot, "releases", "1.0.1", "VERSION"), "damaged\n");
  const badRecover = path.join(temp, "recover-bad");
  assert.throws(() => recover(sourceRoot, badRecover), /damaged/);
  assert.equal(fs.existsSync(badRecover), false);

  console.log(`release-install ok: activate 1.0.0->1.0.1, rollback ${rolled.active}, roll-forward ${forward.active}, damaged-active rollback ${rescued.active}, recover ${recovered.active}, tamper/zip cold install verified`);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
