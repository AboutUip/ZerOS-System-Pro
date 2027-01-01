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
import { FixtureGuestImages, makeReleaseStage } from "./release-test-fixture.mjs";
import { FirmwareStages } from "../ZerOS-PRO/Hardware/Nas/Server/provision-images.mjs";

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-release-test-"));
try {
  const stage = makeReleaseStage(path.join(temp, "stage"), "1.0.0");
  const provenance = { gitProvenance: false };
  const first = writeManifest(stage, "1.0.0", provenance);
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
  const second = buildManifest(stage, "1.0.0", provenance);
  assert.equal(second.treeSha256, first.treeSha256, "two manifest passes must have the same tree digest");
  assert.equal(second.directoryDigest, first.directoryDigest);
  assert.equal(second.files.length, first.files.length);
  assert.deepEqual(second.files, first.files);
  assert.ok(first.integrity.binaries.relocations >= 2);
  assert.equal(first.integrity.dependencyClosure.unresolved, 0);
  assert.ok(first.integrity.binaries.imports >= 1);
  assert.equal(first.integrity.rootfs.unresolvedImports, 0);
  assert.equal(first.integrity.rootfs.executableImages, FixtureGuestImages.exec.length);
  assert.equal(first.integrity.rootfs.driverImages, FixtureGuestImages.driver.length);
  assert.equal(first.integrity.rootfs.sharedLibraries, FixtureGuestImages.library.length);
  assert.equal(first.integrity.rootfs.checkedImages, Object.values(FixtureGuestImages).flat().length);
  assert.deepEqual(Object.keys(first.integrity.rootfs.firmware), FirmwareStages);
  for (const name of Object.values(FixtureGuestImages).flat()) {
    assert.ok(first.files.some(file => file.path === `ZerOS-PRO/Hardware/Nas/Root/${name}`), name);
  }
  const terminalModule = path.join(stage, "ZerOS-PRO/Hardware/Nas/Root/lib/obr.keymap.zdll");
  const terminalModuleBytes = fs.readFileSync(terminalModule);
  fs.unlinkSync(terminalModule);
  const missingTerminalModule = buildManifest(stage, "1.0.0", provenance);
  assert.deepEqual(missingTerminalModule.integrity.rootfs.requiredMissing, ["lib/obr.keymap.zdll"]);
  assert.equal(missingTerminalModule.integrity.ok, false);
  fs.writeFileSync(terminalModule, terminalModuleBytes);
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

  // Even internally consistent hashes and a claimed clean integrity summary cannot authorize data.
  const policyCases = [
    ["Compiler/ObrCompiler/tests/residue.DICT.YAML", "synthetic\n", /private data/],
    ["ZerOS-PRO/Hardware/Nas/Root/.zeros-private.json", "{}\n", /private data/],
    ["ZerOS-PRO/Hardware/Nas/Root/.zeros-private.json.tmp-1", "partial", /private data/],
    ["Documents/spec/.RIME/cache.txt", "synthetic\n", /private data/],
    ["SDK/docs/cache/.ime/catalog", "synthetic\n", /private data/],
    ["ZerOS-PRO/Hardware/Nas/Root/share/custom/.ime-synthetic/data.idx", "changed marker", /private data/],
    ["ZerOS-PRO/Hardware/Nas/Root/share/custom/data.idx", "changed marker", /input method index/],
    ["ZerOS-PRO/Hardware/Nas/Root/share/custom/renamed.dat", Buffer.from("494d453101000000", "hex"), /input method index/],
    ["SDK/lib/obr/renamed.obr", Buffer.from("494d453101000000", "hex"), /input method index/],
    ["SDK/lib/obr/sys/nas.mr", "// substituted SDK implementation\n", /SDK library differs/],
    ["ZerOS-PRO/Hardware/Nas/Root/home/guest/notes.txt", "synthetic\n", /guest runtime data/],
    ["ZerOS-PRO/Hardware/Nas/Root/.zeros-meta.json", '{"/home/guest/removed.txt": {}}\n', /guest metadata contains runtime data/],
    ["ZerOS-PRO/Hardware/Nas/Root/share/manual.dat", "ZLO1\0", /retired image/],
    ["Compiler/ObrCompiler/tests/renamed.dat", "ZNB1\0", /retired image/],
    ["Compiler/ObrCompiler/tests/retired.zap", "changed marker", /build or test residue/],
    ["ZerOS-PRO/Hardware/Nas/Root/etc/passwd", "synthetic account data\n", /guest account database differs/],
    ["ZerOS-PRO/Resource/Etc/ssl/ca-bundle.pem", "#".repeat(8192) + "\n-----BEGIN PRIVATE KEY-----\nsynthetic\n", /credential data/],
    ...["bin/hidden.manifest", "drivers/extra.zo.drvmeta", "lib/unlisted.dat"].map(name => [
      `ZerOS-PRO/Hardware/Nas/Root/${name}`, fs.readFileSync(path.join(stage, "ZerOS-PRO/Hardware/Nas/Root/bin/ls")), /unexpected compiled guest image/,
    ]),
    ["ZerOS-PRO/Hardware/Nas/Root/.zeros-private.json.cache", "{}\n", /private data/],
    ["Toolchain/.zeros-private.json.cache.tmp-1", "partial", /private data/],
  ];
  for (const [index, [relative, bytes, expected]] of policyCases.entries()) {
    const file = path.join(stage, relative);
    let created = path.dirname(file);
    while (!fs.existsSync(path.dirname(created))) created = path.dirname(created);
    const remove = !fs.existsSync(created);
    const previous = fs.existsSync(file) ? fs.readFileSync(file) : null;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    const manifest = writeManifest(stage);
    assert.equal(manifest.integrity.ok, false, relative);
    manifest.integrity = first.integrity;
    fs.writeFileSync(path.join(stage, ManifestName), JSON.stringify(manifest));
    const result = verifyStage(stage);
    assert.equal(result.ok, false, relative);
    assert.ok(result.problems.some(item => expected.test(item)), result.problems.join("; "));
    if ([1, 2, 3, 5, 8, 10].includes(index) || relative.includes(".zeros-private.json.cache")) {
      const zip = path.join(temp, `rehashed-${index}.zip`);
      createDeterministicZip(stage, zip);
      assert.ok(verifyZip(zip).problems.some(item => expected.test(item)), relative);
    }
    if (remove) fs.rmSync(created, { recursive: true });
    else if (previous === null) fs.unlinkSync(file);
    else fs.writeFileSync(file, previous);
  }
  const kiosk = path.join(stage, "Toolchain/nas-kiosk.mjs");
  const kioskSource = fs.readFileSync(kiosk);
  fs.unlinkSync(kiosk);
  assert.ok(writeManifest(stage).missingRequired.includes("Toolchain/nas-kiosk.mjs"));
  const noKioskZip = path.join(temp, "missing-kiosk.zip");
  createDeterministicZip(stage, noKioskZip);
  for (const result of [verifyStage(stage), verifyZip(noKioskZip)]) {
    assert.equal(result.ok, false);
    assert.ok(result.problems.some(item => /missing required files: .*nas-kiosk\.mjs/.test(item)));
  }
  fs.writeFileSync(kiosk, kioskSource);
  writeManifest(stage);
  const external = fs.mkdtempSync(path.join(temp, "synthetic-target-"));
  const linked = path.join(stage, "SDK", "linked");
  fs.symlinkSync(external, linked, process.platform === "win32" ? "junction" : "dir");
  assert.equal(verifyStage(stage).ok, false);
  assert.throws(() => writeManifest(stage), /links or special entries/);
  fs.unlinkSync(linked);
  const hardlink = path.join(stage, "hardlink.txt");
  fs.linkSync(payload, hardlink);
  assert.equal(verifyStage(stage).ok, false);
  fs.unlinkSync(hardlink);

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
  const badReloc = Buffer.from(lsOriginal);
  const directoryCount = Number(badReloc.readBigUInt64LE(32));
  const sections = Array.from({ length: directoryCount }, (_, index) => 64 + index * 48);
  const relEntry = sections.find(offset => badReloc.readBigUInt64LE(offset) === 6n);
  const patchKind = Number(badReloc.readBigUInt64LE(relEntry + 8)) + 24;
  badReloc.writeBigUInt64LE(0n, patchKind);
  fs.writeFileSync(lsPath, badReloc);
  const invalidRelocation = buildManifest(stage, "1.0.0", provenance).integrity;
  assert.equal(invalidRelocation.ok, false);
  assert.ok(invalidRelocation.problems.some(item => /bin\/ls.*ZBIN_REL_KIND/.test(item)), invalidRelocation.problems.join("; "));
  fs.writeFileSync(lsPath, lsOriginal);

  /* Rehashing cannot authorize an old image or a valid ZBIN in the wrong role. */
  for (const [relative, bytes, expected] of [
    ["Toolchain/Zap/Logo", Buffer.from("5a4e42310100000001000000f4", "hex"), /firmware.*expected a ZBIN/],
    ["ZerOS-PRO/Hardware/Nas/Root/bin/ls", Buffer.from("5a504231030001000100000002000000010001000000000000000000000000000000", "hex"), /bin\/ls.*expected a ZBIN/],
    ["ZerOS-PRO/Hardware/Nas/Root/bin/term", nicOriginal, /bin\/term.*ZBIN_ROLE/],
    ["ZerOS-PRO/Hardware/Nas/Root/drivers/example.zo", lsOriginal, /drivers\/example\.zo.*driver.*kind 3/],
    ["ZerOS-PRO/Hardware/Nas/Root/kernel/drv/pulse", lsOriginal, /kernel\/drv\/pulse.*driver.*kind 3/],
    ["Toolchain/Zap/Load", nicOriginal, /firmware.*ZBIN_ROLE.*shared library kind 2/],
    ["Toolchain/Zap/Bios", lsOriginal, /firmware.*nic/],
  ]) {
    const file = path.join(stage, relative);
    const original = fs.readFileSync(file);
    fs.writeFileSync(file, bytes);
    const manifest = writeManifest(stage, "1.0.0", provenance);
    assert.equal(manifest.integrity.ok, false);
    assert.ok(manifest.integrity.problems.some(item => expected.test(item)), manifest.integrity.problems.join("; "));
    assert.equal(verifyStage(stage).ok, false);
    fs.writeFileSync(file, original);
  }
  writeManifest(stage, "1.0.0", provenance);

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

  const vsixPath = path.join(stage, "Compiler/ObrLanguageTools", first.integrity.languageTools.vsix);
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
  // A ZIP can advertise a link even when its entry names and manifest have not changed.
  const linkedZip = path.join(temp, "linked.zip");
  const zipBytes = fs.readFileSync(zip);
  const end = zipBytes.lastIndexOf(Buffer.from("504b0506", "hex"));
  const central = zipBytes.readUInt32LE(end + 16);
  zipBytes[central + 5] = 3; // Unix creator system.
  zipBytes.writeUInt32LE(0xa1ff0000, central + 38); // symlink mode in external attributes.
  fs.writeFileSync(linkedZip, zipBytes);
  assert.ok(verifyZip(linkedZip).problems.some(problem => /link/i.test(problem)));
  console.log(`release-check ok: files=${first.files.length} directories=${first.directories.length} tree=${first.treeSha256.slice(0, 16)} relocations=${first.integrity.binaries.relocations} imports=${first.integrity.binaries.imports} protocol=${first.protocolFingerprint.fingerprint.slice(0, 12)} sdk=${first.integrity.sdk.treeSha256.slice(0, 12)} tamper/protocol/reloc/closure/vsix/zip verified`);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
