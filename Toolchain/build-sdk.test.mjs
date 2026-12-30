/**
 * H1 SDK builder regression: deterministic manifest, complete layout and a
 * real compile using only the SDK compiler, headers and standard library.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildSdk } from "./build-sdk.mjs";
import { parseProgramImage } from "./release-integrity.mjs";
import { sha256File } from "./release-check.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const tempRoot = path.join(repo, "dev", "tmp");
fs.mkdirSync(tempRoot, { recursive: true });
const temp = fs.mkdtempSync(path.join(tempRoot, "zeros-sdk-test-"));
try {
  const sdkA = path.join(temp, "sdk-a");
  const sdkB = path.join(temp, "sdk-b");
  const languageToolsPackage = JSON.parse(fs.readFileSync(path.join(repo, "Compiler/ObrLanguageTools/package.json"), "utf8"));
  const languageToolsVsix = `${languageToolsPackage.name}-${languageToolsPackage.version}.vsix`;
  const first = buildSdk(sdkA, { repo, version: "1.0.0" });
  const second = buildSdk(sdkB, { repo, version: "1.0.0" });
  assert.equal(first.treeSha256, second.treeSha256);
  assert.equal(fs.readFileSync(path.join(sdkA, "SDK-MANIFEST.json")).equals(fs.readFileSync(path.join(sdkB, "SDK-MANIFEST.json"))), true);
  const manifest = JSON.parse(fs.readFileSync(path.join(sdkA, "SDK-MANIFEST.json"), "utf8"));
  assert.equal(manifest.schema, "zeros.sdk.manifest/1");
  assert.equal(manifest.version, "1.0.0");
  assert.equal(manifest.treeSha256, first.treeSha256);
  assert.ok(manifest.files.length > 500);
  assert.ok(manifest.directories.length > 10);
  for (const relative of [
    "bin/obrc.exe",
    "bin/obrld.exe",
    "bin/obrar.exe",
    "bin/libgcc_s_seh-1.dll",
    "include/memory.mr",
    "include/board.mr",
    "include/gpu.mr",
    "lib/obr/sys/nas.mr",
    "docs/Protocol/protocols.json",
    "docs/Skills/ObrLanguage/SKILL.md",
    `language-tools/${languageToolsVsix}`,
    "examples/hello.obr",
    "README.md",
    "sdk.json",
  ]) {
    assert.ok(fs.existsSync(path.join(sdkA, ...relative.split("/"))), `SDK missing ${relative}`);
  }
  const hash = crypto.createHash("sha256");
  for (const entry of manifest.files) {
    const full = path.join(sdkA, ...entry.path.split("/"));
    assert.equal(fs.statSync(full).size, entry.size);
    assert.equal(sha256File(full), entry.sha256);
    hash.update(`${entry.sha256}  ${entry.path}\n`);
  }
  assert.equal(hash.digest("hex"), manifest.treeSha256);
  assert.equal(manifest.languageTools.vsixSha256, sha256File(path.join(repo, "Compiler/ObrLanguageTools", languageToolsVsix)));
  assert.match(manifest.dependencies.protocolFingerprint, /^[0-9a-f]{64}$/);

  /* Real compile using just the SDK layout. */
  const output = path.join(temp, "hello.bin");
  const result = execFileSync(path.join(sdkA, "bin", "obrc.exe"), [
    path.join(sdkA, "examples", "hello.obr"),
    "-I", path.join(sdkA, "include"),
    "-I", path.join(sdkA, "lib"),
    "-pie", "-slot", "0",
    "-o", output,
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  assert.equal(result, "");
  const image = parseProgramImage(fs.readFileSync(output));
  assert.equal(image.format, "ZBIN");
  assert.equal(image.kind, 1);

  console.log(`build-sdk ok: files=${manifest.files.length} directories=${manifest.directories.length} tree=${manifest.treeSha256.slice(0, 16)} deterministic=1 sample=ZBIN`);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
