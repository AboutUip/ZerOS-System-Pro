/**
 * H1 release manifest/integrity regression: deterministic manifest, directory
 * entries, relocations, dependency closure, protocol fingerprint, SDK/VSIX
 * closure, tamper detection, SHA256SUMS and deterministic zip verification.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ManifestName, SumsName, buildManifest, verifyStage, verifyZip, writeManifest } from "./release-check.mjs";
import { createDeterministicZip, readZipDirectory } from "./release-zip.mjs";
import { makeReleaseStage } from "./release-test-fixture.mjs";

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-release-test-"));
try {
  const stage = makeReleaseStage(path.join(temp, "stage"), "1.0.0");
  const first = writeManifest(stage, "1.0.0");
  assert.equal(first.missingRequired.length, 0);
  assert.equal(first.version, "1.0.0");
  assert.equal(first.integrity.ok, true, first.integrity.problems.join("; "));
  assert.equal(first.protocolFingerprint.ok, true);
  assert.ok(first.protocolFingerprint.count >= 1);
  assert.ok(first.protocolFingerprint.tombstoneCount >= 0);
  assert.match(first.protocolFingerprint.fingerprint, /^[0-9a-f]{64}$/);
  assert.ok(first.directories.length > 0);
  assert.ok(fs.existsSync(path.join(stage, ManifestName)));
  assert.ok(fs.existsSync(path.join(stage, SumsName)));
  assert.equal(fs.readFileSync(path.join(stage, SumsName), "utf8").trimEnd().split(/\r?\n/).length, first.files.length);
  const second = buildManifest(stage, "1.0.0");
  assert.equal(second.treeSha256, first.treeSha256, "two manifest passes must have the same tree digest");
  assert.equal(second.directoryDigest, first.directoryDigest);
  assert.equal(second.files.length, first.files.length);
  assert.equal(second.files[0].path, "Compiler/ObrCompiler/libgcc_s_seh-1.dll");
  assert.ok(first.integrity.binaries.relocations >= 2);
  assert.equal(first.integrity.dependencyClosure.unresolved, 0);
  assert.ok(first.integrity.binaries.imports >= 1);
  assert.equal(first.integrity.rootfs.unresolvedImports, 0);
  assert.ok(Object.keys(first.integrity.rootfs.firmware).length === 3);
  assert.ok(first.integrity.sdk.treeSha256);
  assert.ok(first.integrity.languageTools.sha256);
  const verified = verifyStage(stage);
  assert.equal(verified.ok, true, verified.problems.join("; "));
  assert.deepEqual(verified.problems, []);

  /* SHA256SUMS and manifest are excluded from their own file list. */
  assert.ok(!first.files.some((file) => file.path === ManifestName || file.path === SumsName));

  /* Tampering with a payload must fail verification. */
  const payload = path.join(stage, "ZerOS-PRO/Hardware/Nas/Root/etc/os-release");
  const original = fs.readFileSync(payload);
  fs.writeFileSync(payload, "tampered\n");
  const tampered = verifyStage(stage);
  assert.equal(tampered.ok, false);
  assert.ok(tampered.problems.some((item) => item.includes("sha256 mismatch")));
  fs.writeFileSync(payload, original);
  assert.equal(verifyStage(stage).ok, true);

  /* Extra files and directories must also fail; the manifest is an exact closure. */
  fs.writeFileSync(path.join(stage, "extra.txt"), "extra\n");
  const extra = verifyStage(stage);
  assert.equal(extra.ok, false);
  assert.ok(extra.problems.some((item) => item.includes("extra file extra.txt")));
  fs.rmSync(path.join(stage, "extra.txt"));
  fs.mkdirSync(path.join(stage, "extra-dir"));
  const extraDir = verifyStage(stage);
  assert.equal(extraDir.ok, false);
  assert.ok(extraDir.problems.some((item) => item.includes("extra directory extra-dir")));
  fs.rmSync(path.join(stage, "extra-dir"), { recursive: true, force: true });

  /* Diagnostic-only ZXD2 fixtures must not leak into a normal release. */
  const zxd2Fixture = path.join(stage, "ZerOS-PRO/Hardware/Nas/Root/tmp/big512.bin");
  fs.mkdirSync(path.dirname(zxd2Fixture), { recursive: true });
  fs.writeFileSync(zxd2Fixture, "diagnostic-only\n");
  const leakedFixture = verifyStage(stage);
  assert.equal(leakedFixture.ok, false);
  assert.ok(leakedFixture.problems.some((item) => item.includes("diagnostic-only ZXD2 fixture")), leakedFixture.problems.join("; "));
  fs.rmSync(zxd2Fixture, { force: true });
  fs.rmSync(path.dirname(zxd2Fixture), { recursive: true, force: true });

  /* Relocation/dependency integrity: a missing export breaks the closure. */
  const nicPath = path.join(stage, "ZerOS-PRO/Hardware/Nas/Root/lib/nic.zdll");
  const nicOriginal = fs.readFileSync(nicPath);
  const text = nicOriginal.toString("latin1");
  assert.ok(text.includes("nicInit"));
  fs.writeFileSync(nicPath, Buffer.from(text.replace("nicInit", "nicInix"), "latin1"));
  const brokenClosure = verifyStage(stage);
  assert.equal(brokenClosure.ok, false);
  assert.ok(brokenClosure.problems.some((item) => item.includes("does not export nicInit")), brokenClosure.problems.join("; "));
  fs.writeFileSync(nicPath, nicOriginal);

  /* Malformed relocation record must fail binary integrity. */
  const lsPath = path.join(stage, "ZerOS-PRO/Hardware/Nas/Root/bin/ls");
  const lsOriginal = fs.readFileSync(lsPath);
  fs.writeFileSync(lsPath, lsOriginal.subarray(0, lsOriginal.length - 1));
  const brokenBinary = verifyStage(stage);
  assert.equal(brokenBinary.ok, false);
  assert.ok(brokenBinary.problems.some((item) => item.includes("integrity:")), brokenBinary.problems.join("; "));
  fs.writeFileSync(lsPath, lsOriginal);

  /* Protocol document/schema hash mismatch must fail the protocol fingerprint. */
  const protocolDoc = path.join(stage, "Documents/Protocol/PhysicalHardware/Memory/ZMP2.md");
  const protocolOriginal = fs.readFileSync(protocolDoc);
  fs.writeFileSync(protocolDoc, "tampered protocol\n");
  const brokenProtocol = verifyStage(stage);
  assert.equal(brokenProtocol.ok, false);
  assert.ok(brokenProtocol.problems.some((item) => item.includes("protocol:") && item.includes("documentSha256 mismatch")), brokenProtocol.problems.join("; "));
  fs.writeFileSync(protocolDoc, protocolOriginal);

  /* SDK exact closure and VSIX contents are enforced. */
  const sdkReadme = path.join(stage, "SDK/README.md");
  const sdkOriginal = fs.readFileSync(sdkReadme);
  fs.writeFileSync(sdkReadme, "tampered sdk\n");
  const brokenSdk = verifyStage(stage);
  assert.equal(brokenSdk.ok, false);
  assert.ok(brokenSdk.problems.some((item) => item.includes("SDK sha256 mismatch README.md")), brokenSdk.problems.join("; "));
  fs.writeFileSync(sdkReadme, sdkOriginal);

  const vsixPath = path.join(stage, "Compiler/ObrLanguageTools/objective-r-file-support-1.0.0.vsix");
  const vsixOriginal = fs.readFileSync(vsixPath);
  fs.writeFileSync(vsixPath, Buffer.from("not a zip\n"));
  const brokenVsix = verifyStage(stage);
  assert.equal(brokenVsix.ok, false);
  assert.ok(brokenVsix.problems.some((item) => item.includes("language tools VSIX") || item.includes("integrity:")), brokenVsix.problems.join("; "));
  fs.writeFileSync(vsixPath, vsixOriginal);

  /* Deterministic zip round trip, explicit directory entries and byte equality. */
  const zip = path.join(temp, "release.zip");
  const zipAgain = path.join(temp, "release-again.zip");
  const zipInfo = createDeterministicZip(stage, zip);
  createDeterministicZip(stage, zipAgain);
  assert.equal(fs.readFileSync(zip).equals(fs.readFileSync(zipAgain)), true, "deterministic zip bytes must match");
  const listing = readZipDirectory(zip);
  assert.deepEqual(listing.problems, []);
  assert.equal(listing.fileCount, zipInfo.files);
  assert.equal(listing.directoryCount, zipInfo.directories);
  const fromZip = verifyZip(zip);
  assert.equal(fromZip.ok, true, fromZip.problems.join("; "));
  assert.equal(fromZip.manifest.treeSha256, first.treeSha256);
  assert.equal(fromZip.manifest.directoryDigest, first.directoryDigest);
  assert.equal(fromZip.manifest.integrity.dependencyClosure.digest, first.integrity.dependencyClosure.digest);
  console.log(`release-check ok: files=${first.files.length} directories=${first.directories.length} tree=${first.treeSha256.slice(0, 16)} relocations=${first.integrity.binaries.relocations} imports=${first.integrity.binaries.imports} protocol=${first.protocolFingerprint.fingerprint.slice(0, 12)} sdk=${first.integrity.sdk.treeSha256.slice(0, 12)} tamper/protocol/reloc/closure/vsix/zip verified`);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
