/** Exercise the Windows pack entrypoint's preflight without copying any real guest root or starting services. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { makeReleaseStage } from "./release-test-fixture.mjs";
import { copyReleaseSources, inspectReleaseGuest } from "./release-integrity.mjs";
import { cleanupReleaseWork } from "./release-build.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));

test("Windows release cleanup releases copied esbuild workers", { skip: process.platform !== "win32" }, async t => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-release-cleanup-"));
  const instances = new Set();
  t.after(() => cleanupReleaseWork(work, instances, false));
  for (const label of ["build-a", "build-b"]) {
    const tooling = path.join(work, label, "repo", "Toolchain");
    for (const name of ["esbuild", `@esbuild/win32-${process.arch}`]) {
      fs.cpSync(path.join(repo, "Toolchain/node_modules", name), path.join(tooling, "node_modules", name), { recursive: true });
    }
    const requireInput = createRequire(path.join(tooling, "image-contract-host.mjs"));
    const esbuild = requireInput("esbuild");
    instances.add(esbuild);
    const { outputFiles } = esbuild.buildSync({ stdin: { contents: "export const value = 42;" }, write: false });
    assert.match(outputFiles[0].text, /42/);
  }
  assert.equal(instances.size, 2);
  let released = false;
  await cleanupReleaseWork(work, [{ async stop() { await Promise.resolve(); released = true; } }], true);
  assert.ok(released && fs.existsSync(work), "--keep-work must preserve the tree after releasing workers");
  await cleanupReleaseWork(work, instances, false);
  assert.equal(fs.existsSync(work), false);
});

test("Windows pack rejects a mixed guest tree before creating or modifying release output", { skip: process.platform !== "win32" }, t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-pack-preflight-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const stage = makeReleaseStage(path.join(temp, "input"));
  const guestRoot = path.join(stage, "ZerOS-PRO/Hardware/Nas/Root");
  const output = path.join(temp, "output");
  const oldProgram = Buffer.from("5a4e42310100000001000000f4", "hex");
  fs.writeFileSync(path.join(guestRoot, "bin/ls"), oldProgram);
  const result = spawnSync("powershell", [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-File", path.join(repo, "Release/Windows/pack.ps1"), "-GuestRoot", guestRoot, "-OutputDir", output,
  ], { cwd: temp, encoding: "utf8", windowsHide: true });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stdout + result.stderr, /bin\/ls: expected a ZBIN image/);
  assert.equal(fs.existsSync(output), false);
  assert.deepEqual(fs.readFileSync(path.join(guestRoot, "bin/ls")), oldProgram);
});

test("Windows launcher requires a package and bundled runtime even with a usable host Node", { skip: process.platform !== "win32" }, t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-launcher-preflight-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const script = path.join(temp, "Start-ZerOS.ps1");
  fs.copyFileSync(path.join(repo, "Release/Windows/Start-ZerOS.ps1"), script);
  const launch = (...args) => spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-File", script, "-CheckOnly", ...args], { cwd: temp, encoding: "utf8", windowsHide: true });
  const conflictingModes = launch("-TrustedLocal", "-PublicPreview");
  assert.ifError(conflictingModes.error);
  assert.equal(conflictingModes.status, 1);
  assert.match(conflictingModes.stderr, /Choose -TrustedLocal or -PublicPreview/);
  const source = launch();
  assert.ifError(source.error);
  assert.equal(source.status, 1);
  assert.doesNotMatch(source.stderr, /node\.exe/i);
  fs.writeFileSync(path.join(temp, "RELEASE-MANIFEST.json"), "{}\n");
  const packageWithoutRuntime = launch();
  assert.ifError(packageWithoutRuntime.error);
  assert.equal(packageWithoutRuntime.status, 1);
  assert.match(packageWithoutRuntime.stderr, /Tools\\node\\node\.exe/i);
});

test("trusted launcher dependency check imports without starting NAS or Chromium", t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-kiosk-check-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const checker = path.join(repo, "Toolchain", "release-check.mjs");
  const run = root => spawnSync(process.execPath, [checker, "launcher", root], {
    cwd: temp, encoding: "utf8", windowsHide: true, timeout: 10000,
  });
  const real = run(repo);
  assert.ifError(real.error);
  assert.equal(real.status, 0, real.stderr);
  assert.match(real.stdout, /trusted launcher modules ok \(offline\)/);

  const stage = makeReleaseStage(path.join(temp, "synthetic-release"));
  assert.equal(run(stage).status, 0);
  fs.unlinkSync(path.join(stage, "Toolchain", "nas-launch.mjs"));
  const incomplete = run(stage);
  assert.equal(incomplete.status, 1);
  assert.match(incomplete.stderr, /ERR_MODULE_NOT_FOUND.*nas-launch\.mjs/);
});

test("Windows pack checks an isolated guest and explicitly selected ROM without writing output", { skip: process.platform !== "win32" }, t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-pack-check-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const stage = makeReleaseStage(path.join(temp, "input"));
  const guest = path.join(stage, "ZerOS-PRO/Hardware/Nas/Root");
  const firmware = path.join(stage, "Toolchain/Zap");
  const output = path.join(temp, "output");
  const check = () => spawnSync("powershell", [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-File", path.join(repo, "Release/Windows/pack.ps1"), "-GuestRoot", guest,
    "-FirmwareDir", firmware, "-OutputDir", output, "-CheckOnly",
  ], { cwd: temp, encoding: "utf8", windowsHide: true });
  const accepted = check();
  assert.ifError(accepted.error);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.stdout, /provision firmware ok/);
  const custom = path.join(guest, "share", "custom");
  fs.mkdirSync(custom, { recursive: true });
  const renamedIndex = path.join(custom, "resource.dat");
  fs.writeFileSync(renamedIndex, "IME1\0");
  const privateInput = check();
  assert.equal(privateInput.status, 1);
  assert.match(privateInput.stderr, /input method index data/);
  assert.equal(fs.existsSync(output), false);
  fs.unlinkSync(renamedIndex);
  fs.unlinkSync(path.join(firmware, "Load"));
  const rejected = check();
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /firmware image missing: Load/);
  assert.equal(fs.existsSync(output), false);
});

test("release source filtering is shared by freezing and direct Windows staging", t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-pack-source-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const source = path.join(temp, "source");
  for (const dir of ["Documents", "Driver", "Toolchain", "ZerOS-PRO", "Release", "Compiler/Debugger", "Compiler/ObrCompiler", "Compiler/ObrLanguageTools"]) {
    fs.mkdirSync(path.join(source, dir), { recursive: true });
  }
  const put = (name, bytes) => {
    const file = path.join(source, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
  };
  const common = ["LICENSE", "README.md", "package.json", "eslint.config.js", "Compiler/ObrCompiler/tests/real.obr",
    "Toolchain/protocol.generated.mjs", "Toolchain/node_modules/vite/bin/vite.js", "ZerOS-PRO/Resource/Etc/ssl/ca-bundle.pem",
    "Toolchain/nas-kiosk.mjs", "Toolchain/nas-launch.mjs", "Toolchain/browser-executable.mjs"];
  for (const name of common) put(name, "synthetic public fixture\n");
  const excluded = [
    ["Compiler/ObrCompiler/tests/local.DICT.YAML", "synthetic"],
    ["Compiler/ObrCompiler/tests/renamed.yaml", "# Rime dictionary\n---\nname: synthetic\n"],
    ["Documents/notes/.rime/catalog", "synthetic"],
    ["Documents/.ime/catalog", "synthetic"],
    ["Driver/fixtures/custom/data.idx", "changed marker"],
    ["Driver/fixtures/custom/renamed", "IME1\0"],
    ["Compiler/ObrCompiler/tests/legacy.txt", "ZLA1\0"],
    ["Compiler/ObrCompiler/tests/changed.zap", "changed marker"],
    ["Toolchain/home/guest/notes.txt", "synthetic"],
    ["Toolchain/cache/.zeros-private.json", "{}\n"],
    ["Documents/notes/.zeros-private.json.tmp-1", "synthetic"],
    ["ZerOS-PRO/Hardware/Nas/Root/public.txt", "synthetic"],
    ["ZerOS-PRO/custom-guest/public.txt", "synthetic"],
    ["Toolchain/node_modules/.vite/cache", "synthetic"],
  ];
  for (const [name, bytes] of excluded) put(name, bytes);
  const products = ["Compiler/ObrCompiler/obrc.exe", "Toolchain/Dist/index.html"];
  for (const name of products) put(name, "synthetic product");
  const guest = path.join(source, "ZerOS-PRO/custom-guest");
  for (const staged of [false, true]) {
    const target = path.join(temp, `out-${staged}`);
    copyReleaseSources(source, target, { products: staged, guest });
    for (const name of common) assert.ok(fs.existsSync(path.join(target, name)), name);
    for (const [name] of excluded) assert.equal(fs.existsSync(path.join(target, name)), false, name);
    for (const name of products) assert.equal(fs.existsSync(path.join(target, name)), staged, name);
  }
  const link = path.join(source, "Toolchain", "foreign");
  fs.symlinkSync(guest, link, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => copyReleaseSources(source, path.join(temp, "out-linked"), { guest }), /link or special/);
  assert.equal(inspectReleaseGuest(link).ok, false);
  fs.unlinkSync(link);
});
