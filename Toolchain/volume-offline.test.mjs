/**
 * H1 offline user-volume conversion / verification / new-volume restore test.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  convertLegacyVolume,
  inspectVolume,
  restoreVolumeBundle,
  snapshotTree,
  verifyVolumeBundle,
} from "./volume-offline.mjs";

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-volume-test-"));
const write = (root, relative, text) => {
  const full = path.join(root, ...relative.split("/"));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
};

try {
  const oldVolume = path.join(temp, "old-volume");
  fs.mkdirSync(oldVolume, { recursive: true });
  write(oldVolume, "home/root/notes.txt", "root note\n");
  write(oldVolume, "home/guest/secret.txt", "guest secret\n");
  write(oldVolume, "etc/custom.conf", "custom=1\n");
  write(oldVolume, "srv/data.bin", Buffer.from([0, 1, 2, 255]));
  fs.mkdirSync(path.join(oldVolume, "home", "guest", "empty"), { recursive: true });
  /* Old system payloads must be recorded and excluded, never copied to a new release. */
  write(oldVolume, "kernel/start", "OLD-KERNEL-IMAGE\n");
  write(oldVolume, "bin/ls", "OLD-LS-IMAGE\n");
  write(oldVolume, "etc/passwd", "root:old\n");
  write(oldVolume, ".zeros-private.json", "synthetic old volume record\n");
  write(oldVolume, ".zeros-private.json.tmp-1", "synthetic partial write\n");
  write(oldVolume, ".zeros-private.json.cache", "synthetic old image cache\n");
  write(oldVolume, ".zeros-private.json.cache.tmp-1", "synthetic partial cache write\n");
  write(oldVolume, "boot/display", Buffer.from([128, 2, 224, 1, 1]));
  write(oldVolume, "usr/share/zoneinfo/UTC", "OLD-TZ\n");
  write(oldVolume, "tmp/scratch.tmp", "old temp\n");
  write(oldVolume, ".zeros-meta.json", JSON.stringify({
    "home/root": { mode: 448, uid: 0, gid: 0 },
    "home/guest": { mode: "0755", uid: 1000, gid: 1000 },
    "home/guest/secret.txt": { mode: "0600", uid: 1000, gid: 1000 },
    "home/root/notes.txt": { mode: 420 },
    "etc/custom.conf": { mode: 420, uid: 0, gid: 0 },
    "stale/missing.txt": { mode: 420, uid: 0, gid: 0 },
    "/": { mode: 493, uid: 0, gid: 0 },
  }));

  const before = snapshotTree(oldVolume);
  const bundle = path.join(temp, "bundle");
  const report = convertLegacyVolume(oldVolume, bundle, { report: path.join(temp, "report.json") });
  assert.equal(report.ok, true);
  assert.equal(report.sourceBefore, before.digest);
  assert.equal(report.sourceAfter, before.digest);
  assert.equal(report.sourceUnchanged, true);
  assert.equal(report.convertedFiles, 4);
  assert.ok(report.convertedDirectories >= 4);
  for (const excluded of ["/kernel/start", "/bin/ls", "/etc/passwd", "/boot/display", "/usr/share/zoneinfo/UTC", "/tmp/scratch.tmp",
    "/.zeros-private.json", "/.zeros-private.json.tmp-1", "/.zeros-private.json.cache", "/.zeros-private.json.cache.tmp-1"]) {
    assert.ok(report.excludedSystem.some((entry) => entry.path === excluded), `expected excluded ${excluded}`);
    assert.equal(fs.existsSync(path.join(bundle, "volume", excluded.slice(1))), false);
  }
  assert.equal(fs.readFileSync(path.join(oldVolume, "kernel", "start"), "utf8"), "OLD-KERNEL-IMAGE\n");
  assert.equal(snapshotTree(oldVolume).digest, before.digest);
  assert.ok(!fs.existsSync(path.join(bundle, "volume", "kernel", "start")));
  assert.ok(fs.existsSync(path.join(bundle, "volume", "home", "guest", "empty")));
  const metaPath = path.join(bundle, "volume", ".zeros-meta.json");
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  assert.equal(meta["/home/guest/secret.txt"].mode, 0o600);
  assert.equal(meta["/home/root/notes.txt"].mode, 0o644);
  assert.equal(meta["/home/guest"].uid, 1000);
  assert.equal(meta["/"].mode, 0o755);
  assert.equal(meta["/stale/missing.txt"], undefined);
  assert.equal(meta["/kernel/start"], undefined);
  assert.equal(report.treeSha256, verifyVolumeBundle(bundle).treeSha256);
  assert.equal(verifyVolumeBundle(bundle).ok, true, verifyVolumeBundle(bundle).problems.join("; "));
  assert.equal(inspectVolume(oldVolume).links, 0);
  assert.ok(fs.existsSync(path.join(temp, "report.json")));
  const cacheAlias = path.join(oldVolume, "srv", "alias");
  fs.linkSync(path.join(oldVolume, ".zeros-private.json.cache"), cacheAlias);
  try {
    assert.throws(() => convertLegacyVolume(oldVolume, path.join(temp, "linked-cache")), /linked private metadata/);
  } finally {
    fs.unlinkSync(cacheAlias);
  }

  /* Bundle tamper and extra entries are rejected. */
  const bundleFile = path.join(bundle, "volume", "home", "root", "notes.txt");
  const originalNote = fs.readFileSync(bundleFile);
  fs.writeFileSync(bundleFile, "tampered note\n");
  const tampered = verifyVolumeBundle(bundle);
  assert.equal(tampered.ok, false);
  assert.ok(tampered.problems.some((item) => item.includes("sha256 mismatch")));
  assert.throws(() => restoreVolumeBundle(bundle, path.join(temp, "tamper-restore")), /bundle verification failed/);
  assert.equal(fs.existsSync(path.join(temp, "tamper-restore")), false);
  fs.writeFileSync(bundleFile, originalNote);
  fs.writeFileSync(path.join(bundle, "volume", "extra.txt"), "extra\n");
  assert.equal(verifyVolumeBundle(bundle).ok, false);
  fs.rmSync(path.join(bundle, "volume", "extra.txt"));
  assert.equal(verifyVolumeBundle(bundle).ok, true);

  /* Restore to a fresh empty volume. */
  const newVolume = path.join(temp, "new-empty-volume");
  const restored = restoreVolumeBundle(bundle, newVolume);
  assert.equal(restored.ok, true);
  assert.equal(restored.restoredFiles, 4);
  assert.equal(restored.bundleUnchanged, true);
  assert.equal(fs.readFileSync(path.join(newVolume, "home", "root", "notes.txt"), "utf8"), "root note\n");
  assert.deepEqual(fs.readFileSync(path.join(newVolume, "srv", "data.bin")), Buffer.from([0, 1, 2, 255]));
  assert.ok(fs.existsSync(path.join(newVolume, "home", "guest", "empty")));
  const restoredMeta = JSON.parse(fs.readFileSync(path.join(newVolume, ".zeros-meta.json"), "utf8"));
  assert.equal(restoredMeta["/home/guest/secret.txt"].mode, 0o600);
  assert.equal(inspectVolume(newVolume).problems.length, 0);

  /* Restore/merge into a freshly installed new root volume: keep new system files, restore user data. */
  const newRoot = path.join(temp, "new-release-root");
  fs.mkdirSync(newRoot, { recursive: true });
  const newKernel = Buffer.from("NEW-KERNEL-IMAGE\n");
  write(newRoot, "kernel/start", newKernel);
  write(newRoot, "etc/passwd", "root:new\n");
  write(newRoot, ".zeros-private.json", "synthetic new volume record\n");
  write(newRoot, ".zeros-private.json.cache", "synthetic new image cache\n");
  write(newRoot, ".zeros-meta.json", JSON.stringify({
    "/": { mode: 493, uid: 0, gid: 0 },
    "/home": { mode: 493, uid: 0, gid: 0 },
    "/home/root": { mode: 448, uid: 0, gid: 0 },
    "/etc/passwd": { mode: 420, uid: 0, gid: 0 },
  }));
  const bundleDigest = snapshotTree(bundle).digest;
  const merged = restoreVolumeBundle(bundle, newRoot, { merge: true });
  assert.equal(merged.ok, true);
  assert.equal(merged.merge, true);
  assert.equal(fs.readFileSync(path.join(newRoot, "kernel", "start"), "utf8"), newKernel.toString("utf8"));
  assert.equal(fs.readFileSync(path.join(newRoot, "etc", "passwd"), "utf8"), "root:new\n");
  assert.equal(fs.readFileSync(path.join(newRoot, ".zeros-private.json"), "utf8"), "synthetic new volume record\n");
  assert.equal(fs.readFileSync(path.join(newRoot, ".zeros-private.json.cache"), "utf8"), "synthetic new image cache\n");
  assert.equal(fs.readFileSync(path.join(newRoot, "home", "root", "notes.txt"), "utf8"), "root note\n");
  assert.equal(fs.readFileSync(path.join(newRoot, "home", "guest", "secret.txt"), "utf8"), "guest secret\n");
  const mergedMeta = JSON.parse(fs.readFileSync(path.join(newRoot, ".zeros-meta.json"), "utf8"));
  assert.equal(mergedMeta["/etc/passwd"].mode, 420);
  assert.equal(mergedMeta["/home/guest/secret.txt"].mode, 0o600);
  assert.equal(mergedMeta["/home/guest"].uid, 1000);
  assert.equal(snapshotTree(bundle).digest, bundleDigest);

  /* Merge conflict on an existing user file is rejected without touching the target. */
  const targetBefore = snapshotTree(newRoot).digest;
  const conflict = path.join(temp, "conflict-root");
  fs.mkdirSync(conflict, { recursive: true });
  write(conflict, "home/root/notes.txt", "existing user data\n");
  const conflictBefore = snapshotTree(conflict).digest;
  assert.throws(() => restoreVolumeBundle(bundle, conflict, { merge: true }), /already contains user file/);
  assert.equal(snapshotTree(conflict).digest, conflictBefore);
  assert.equal(snapshotTree(newRoot).digest, targetBefore);

  /* Non-empty restore without merge is rejected. */
  assert.throws(() => restoreVolumeBundle(bundle, conflict), /not empty/);

  /* Unsafe legacy metadata path is rejected before any output is kept. */
  const unsafe = path.join(temp, "unsafe-old");
  write(unsafe, "home/guest/a.txt", "a\n");
  write(unsafe, ".zeros-meta.json", JSON.stringify({ "../outside": { mode: 420 } }));
  const unsafeBefore = snapshotTree(unsafe).digest;
  const unsafeBundle = path.join(temp, "unsafe-bundle");
  assert.throws(() => convertLegacyVolume(unsafe, unsafeBundle), /unsafe guest path/);
  assert.equal(fs.existsSync(unsafeBundle), false);
  assert.equal(snapshotTree(unsafe).digest, unsafeBefore);

  /* Destination inside source is refused. */
  assert.throws(() => convertLegacyVolume(oldVolume, path.join(oldVolume, "bundle")), /contain each other/);
  assert.equal(snapshotTree(oldVolume).digest, before.digest);

  console.log(`volume-offline ok: converted=${report.convertedFiles} excluded=${report.excludedSystemCount} sourceUnchanged=${report.sourceUnchanged} restoredFresh=${restored.restoredFiles} merged=${merged.restoredFiles} tamper/conflict/unsafe rejected`);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
