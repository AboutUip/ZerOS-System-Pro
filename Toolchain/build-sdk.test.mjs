/**
 * H1 SDK builder regression: deterministic manifest, complete layout and a
 * real compile using only the SDK compiler, headers and standard library.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildSdk, checkSdkSample, sdkCompilerFiles, sdkPublicHeaderPaths } from "./build-sdk.mjs";
import { parseProgramImage } from "./release-integrity.mjs";
import { sha256File } from "./release-check.mjs";
import { createDeterministicZip, extractZip } from "./release-zip.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const checkout = path.resolve(here, "..");
const platform = process.platform;
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-sdk-test-"));
function describeDifferences(first, second) {
  const a = new Map(first.files.map(entry => [entry.path, entry]));
  const b = new Map(second.files.map(entry => [entry.path, entry]));
  const differences = [];
  for (const name of new Set([...a.keys(), ...b.keys()])) {
    const left = a.get(name);
    const right = b.get(name);
    if (left?.sha256 !== right?.sha256 || left?.size !== right?.size) {
      const show = entry => entry ? `${entry.size} B ${entry.sha256}` : "missing";
      differences.push(`${name}: A=${show(left)} B=${show(right)}`);
    }
  }
  for (const [left, right, label] of [[first, second, "A"], [second, first, "B"]]) {
    const names = new Set(right.directories);
    for (const name of left.directories) if (!names.has(name)) differences.push(`${name}/: only in ${label}`);
  }
  for (const key of ["dependencies", "languageTools", "schema", "version"]) {
    if (JSON.stringify(first[key]) !== JSON.stringify(second[key])) differences.push(`SDK-MANIFEST.json: ${key} differs`);
  }
  if (differences.length === 0) {
    for (const [label, left, right] of [["file", [...a.keys()], [...b.keys()]], ["directory", first.directories, second.directories]]) {
      const index = left.findIndex((name, i) => name !== right[i]);
      if (index !== -1) differences.push(`${label} order at ${index}: A=${left[index]} B=${right[index]}`);
    }
  }
  return differences.join("\n");
}
try {
  const repo = path.join(temp, "input");
  const binaries = sdkCompilerFiles(platform);
  function freeze(relative) {
    const from = path.join(checkout, relative);
    const to = path.join(repo, relative);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.cpSync(from, to, { recursive: true });
  }
  for (const name of ["Documents", "LICENSE", "Compiler/ObrCompiler/lib", "Toolchain/Build/CliMain.mjs"]) freeze(name);
  const products = path.join(checkout, "Compiler/ObrCompiler");
  const compiler = process.env.OBRC ? path.dirname(path.resolve(process.env.OBRC)) : products;
  const dllDir = process.env.ZEROS_TEST_COMPILER_DLL_DIR ?? compiler;
  for (const name of binaries) {
    const source = path.join(name.endsWith(".dll") ? dllDir : compiler, name);
    fs.copyFileSync(source, path.join(repo, "Compiler/ObrCompiler", name));
  }
  for (const name of ["pack.mjs", "package.json", "src", "syntaxes", "codecs", "icons", "theme.json", "language.json", "README.md"]) {
    freeze(`Compiler/ObrLanguageTools/${name}`);
  }
  for (const file of sdkPublicHeaderPaths(checkout)) freeze(path.relative(checkout, file));
  const sdkA = path.join(temp, "sdk-a");
  const sdkB = path.join(temp, "sdk-b");
  const languageToolsPackage = JSON.parse(fs.readFileSync(path.join(repo, "Compiler/ObrLanguageTools/package.json"), "utf8"));
  const languageToolsVsix = `${languageToolsPackage.name}-${languageToolsPackage.version}.vsix`;
  const vsix = path.join(repo, "Compiler/ObrLanguageTools", languageToolsVsix);
  execFileSync(process.execPath, [path.join(repo, "Compiler/ObrLanguageTools/pack.mjs")], { cwd: temp, stdio: "inherit" });
  const first = buildSdk(sdkA, { repo, version: "1.0.0", vsix });
  execFileSync(process.execPath, [path.join(checkout, "Toolchain/build-sdk.mjs"), sdkB, "--repo", repo], { cwd: temp });
  const second = JSON.parse(fs.readFileSync(path.join(sdkB, "SDK-MANIFEST.json"), "utf8"));
  const differences = describeDifferences(first.manifest, second);
  assert.equal(first.treeSha256, second.treeSha256, `SDK tree differs:\n${differences}`);
  assert.equal(fs.readFileSync(path.join(sdkA, "SDK-MANIFEST.json")).equals(fs.readFileSync(path.join(sdkB, "SDK-MANIFEST.json"))), true,
    `SDK manifest bytes differ:\n${differences}`);
  const manifest = JSON.parse(fs.readFileSync(path.join(sdkA, "SDK-MANIFEST.json"), "utf8"));
  assert.equal(manifest.schema, "zeros.sdk.manifest/1");
  assert.equal(manifest.version, "1.0.0");
  assert.equal(manifest.treeSha256, first.treeSha256);
  assert.ok(manifest.files.length > 500);
  assert.ok(manifest.directories.length > 10);
  for (const relative of [
    ...binaries.map(name => `bin/${name}`),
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
  assert.equal(manifest.languageTools.vsixSha256, sha256File(vsix));
  assert.match(manifest.dependencies.protocolFingerprint, /^[0-9a-f]{64}$/);

  const staleContent = path.join(temp, "stale-vsix");
  fs.mkdirSync(staleContent);
  extractZip(vsix, staleContent);
  fs.appendFileSync(path.join(staleContent, "extension/src/protocolConstants.generated.js"), "\n// stale generation\n");
  const staleVsix = path.join(temp, "stale.vsix");
  createDeterministicZip(staleContent, staleVsix);
  assert.throws(() => buildSdk(sdkA, { repo, vsix: staleVsix }), /VSIX differs from source extension\/src\/protocolConstants/);
  assert.equal(sha256File(path.join(sdkA, "language-tools", languageToolsVsix)), sha256File(vsix));

  /* Real compile using just the SDK layout. */
  const { stdout, image } = checkSdkSample(sdkA, path.join(temp, "hello.zbin"));
  assert.equal(stdout, "");
  assert.equal(image.format, "ZBIN");
  assert.equal(image.kind, 1);
  checkSdkSample(sdkB, path.join(temp, "hello-b.zbin"));
  assert.equal(sha256File(path.join(temp, "hello-b.zbin")), sha256File(path.join(temp, "hello.zbin")));

  const run = (exe, args) => execFileSync(path.join(sdkA, "bin", platform === "win32" ? `${exe}.exe` : exe), args,
    { cwd: sdkA, encoding: "utf8", windowsHide: true });
  run("obrc", ["--mode=object", "examples/hello.obr", "-I", "include", "-I", "lib", "-o", "hello.zlo"]);
  assert.equal(parseProgramImage(fs.readFileSync(path.join(sdkA, "hello.zlo"))).kind, 4);
  fs.writeFileSync(path.join(sdkA, "examples", "answer.obr"), "#VERSION 2\nexport deRfun answer(): int { return 42; }\n");
  fs.writeFileSync(path.join(sdkA, "examples", "answer.mr"), "deRfun answer(): int;\n");
  fs.writeFileSync(path.join(sdkA, "examples", "uses-answer.obr"), "#VERSION 2\nimport answer;\ndeRfun main(): int { return answer(); }\n");
  run("obrc", ["--mode=object", "examples/answer.obr", "-o", "answer.zlo"]);
  run("obrc", ["--mode=object", "examples/uses-answer.obr", "-I", "examples", "-o", "uses-answer.zlo"]);
  run("obrar", ["r", "hello.zla", "answer.zlo"]);
  assert.equal(parseProgramImage(fs.readFileSync(path.join(sdkA, "hello.zla"))).kind, 5);
  assert.match(run("obrar", ["t", "hello.zla"]), /answer\.zlo/);
  run("obrld", ["uses-answer.zlo", "hello.zla", "-o", "linked.zbin"]);
  assert.equal(parseProgramImage(fs.readFileSync(path.join(sdkA, "linked.zbin")), { role: "exec" }).kind, 1);

  console.log(`build-sdk ok: files=${manifest.files.length} directories=${manifest.directories.length} tree=${manifest.treeSha256} deterministic=1 sample=ZBIN sha256=${sha256File(path.join(temp, "hello.zbin"))}`);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
