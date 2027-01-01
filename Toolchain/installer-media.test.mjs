/** Offline release-media checks: no installer, boot media, network or service startup. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { snapshotSource, verifyCleanGuestInputs } from "../Compiler/Installer/media.mjs";
import { sdkCompilerFiles } from "./build-sdk.mjs";
import { FixtureGuestImages, makeReleaseStage } from "./release-test-fixture.mjs";
import { sha256File } from "./release-check.mjs";
import { FirmwareStages, inspectProvisionedImages } from "../ZerOS-PRO/Hardware/Nas/Server/provision-images.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const nas = "ZerOS-PRO/Hardware/Nas";
const bash = process.env.ZEROS_TEST_BASH ?? (process.platform === "win32"
  ? path.join(process.env.ProgramFiles, "Git/bin/bash.exe") : "bash");
const temporary = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-iso-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return dir;
};
function write(root, name, content) {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function fixtureSource(input) {
  for (const name of ["Documents/Protocol/protocols.json", "Driver/panel.obr", "LICENSE", "README.md", "package.json", "eslint.config.js",
    "Toolchain/package-lock.json", "Toolchain/build-sdk.mjs", "Compiler/Installer/target-install.sh", "Compiler/Installer/media-build.sh",
    "Compiler/ObrCompiler/build.sh", `${nas}/Server/build-guest.mjs`, "ZerOS-PRO/Resource/Etc/passwd"]) write(input, name, "source\n");
  const omitted = [`${nas}/Root/etc/passwd`, "Toolchain/Dist/index.html", "Toolchain/Zap/Load",
    "Toolchain/node_modules/cache.txt", "Compiler/Installer/work/private.txt", "Compiler/Installer/out/existing.iso",
    "Compiler/ObrCompiler/obrc", "ZerOS-PRO/Resource/Local/词库.dict.yaml", "Driver/renamed-old", "Driver/Rime/cached.index",
    "Compiler/Installer/.env.local", "ZerOS-PRO/Resource/Etc/tls.key", "Toolchain/.zeros-private.json",
    "Toolchain/.zeros-private.json.tmp.123", "Driver/.ime", "Driver/.ime-123/data.idx", "Driver/renamed-index"];
  for (const name of omitted) write(input, name, name.endsWith("renamed-old") ? "ZNB1" : name.endsWith("renamed-index") ? "IME1canary" : "canary");
  return omitted;
}

test("installer source snapshots exclude local guest data, build outputs, dictionaries and old images", t => {
  const temp = temporary(t);
  const input = path.join(temp, "input");
  const out = path.join(temp, "source");
  const omitted = fixtureSource(input);
  snapshotSource(input, out);
  for (const name of omitted) assert.equal(fs.existsSync(path.join(out, name)), false, name);
  assert.equal(fs.readFileSync(path.join(out, "ZerOS-PRO/Resource/Etc/passwd"), "utf8"), "source\n");
  assert.equal(fs.readFileSync(path.join(input, omitted[0]), "utf8"), "canary");
  assert.throws(() => snapshotSource(input, out), /EEXIST/);
});

test("all three ISO builders run offline source preflight and lite rejects a moving ref", {
  skip: process.platform === "win32" && !fs.existsSync(bash),
}, t => {
  const temp = temporary(t);
  const omitted = fixtureSource(temp);
  for (const name of ["build-iso.sh", "build-fast-iso.sh", "build-lite-iso.sh", "lite-bootstrap.sh", "media-build.sh", "media.mjs", "target-install.sh"]) {
    fs.copyFileSync(path.join(repo, "Compiler/Installer", name), path.join(temp, "Compiler/Installer", name));
  }
  const env = { ...process.env, ZEROS_INSTALL_COMMIT: "0123456789abcdef0123456789abcdef01234567" };
  for (const variant of ["", "-fast", "-lite"]) {
    const tools = spawnSync(bash, [`Compiler/Installer/build${variant}-iso.sh`, "--check-tools"], {
      cwd: temp, env: { ...env, ZEROS_NETINST_ISO: "missing-base.iso", ZEROS_INSTALL_COMMIT: "" }, encoding: "utf8",
    });
    assert.ifError(tools.error);
    assert.equal(tools.status, 1);
    assert.match(tools.stdout + tools.stderr, /(?:found|missing) xorriso/);
    assert.match(tools.stderr, /missing base ISO/);
    const result = execFileSync(bash, [`Compiler/Installer/build${variant}-iso.sh`, "--preflight", `output${variant}`], { cwd: temp, env, encoding: "utf8" });
    assert.match(result, /offline source preflight ok/);
    const out = path.join(temp, `output${variant}`);
    const listing = fs.readFileSync(path.join(out, "source-list.txt"), "utf8").split(/\r?\n/);
    assert.ok(listing.includes("./Compiler/Installer/media.mjs"));
    for (const name of omitted) assert.ok(!listing.includes(`./${name}`), `${variant}: ${name}`);
    assert.ok(!fs.readdirSync(out).some(name => name.endsWith(".iso")));
  }
  const rejected = spawnSync(bash, ["Compiler/Installer/build-lite-iso.sh", "--preflight", "moving"], {
    cwd: temp, env: { ...env, ZEROS_INSTALL_COMMIT: "main" }, encoding: "utf8",
  });
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /full, published source commit/);
  assert.equal(fs.existsSync(path.join(temp, "moving")), false);
});

test("base-media preflight requires a matching digest and a new output directory", {
  skip: process.platform === "win32" && !fs.existsSync(bash),
}, t => {
  const temp = temporary(t);
  const sample = write(temp, "base-media.fixture", "not a boot image; digest-only sample\n");
  fs.copyFileSync(path.join(repo, "Compiler/Installer/media-build.sh"), path.join(temp, "media-build.sh"));
  const command = ["-c", "set -e; die() { echo \"$*\" >&2; exit 1; }; source ./media-build.sh; prepare_medium standard; printf '%s\\n' \"$ISO\""];
  const env = { ...process.env, ZEROS_NETINST_ISO: "base-media.fixture", ZEROS_ISO_OUTPUT: "new" };
  const bad = spawnSync(bash, command, { cwd: temp, env: { ...env, ZEROS_NETINST_SHA256: "0".repeat(64) }, encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /base ISO digest mismatch/);
  assert.equal(fs.existsSync(path.join(temp, "new")), false);
  env.ZEROS_NETINST_SHA256 = sha256File(sample);
  const checkOnly = ["-c", "set -e; die() { echo \"$*\" >&2; exit 1; }; source ./media-build.sh; preflight standard --check-base"];
  const checkEnv = { ...env };
  delete checkEnv.ZEROS_ISO_OUTPUT;
  assert.match(execFileSync(bash, checkOnly, { cwd: temp, env: checkEnv, encoding: "utf8" }), /SHA-256 matches supplied digest/);
  assert.equal(fs.existsSync(path.join(temp, "new")), false);
  assert.match(execFileSync(bash, command, { cwd: temp, env, encoding: "utf8" }), /new\/zeros-standard-amd64\.iso/);
  assert.equal(fs.existsSync(path.join(temp, "new", "zeros-standard-amd64.iso")), false);
  const twice = spawnSync(bash, command, { cwd: temp, env, encoding: "utf8" });
  assert.equal(twice.status, 1);
  assert.match(twice.stderr, /output directory already exists/);
  assert.equal(fs.readFileSync(sample, "utf8"), "not a boot image; digest-only sample\n");
});

test("Linux installed kiosk starts a single trusted session with the existing browser allowlist and display fallback", {
  skip: process.platform === "win32" && !fs.existsSync(bash),
}, t => {
  const temp = temporary(t);
  const source = fs.readFileSync(path.join(repo, "Compiler/Installer/target-install.sh"), "utf8");
  const sections = new Map([...source.matchAll(/cat > (\S+) <<'EOF'\r?\n([\s\S]*?)^EOF\r?$/gm)].map(([, name, body]) => [name, body]));
  for (const name of ["zeros-session", "zeros-chromium", "zeros-selfcheck"]) {
    fs.writeFileSync(path.join(temp, name), sections.get(`/usr/local/bin/${name}`));
    execFileSync(bash, ["-n", name], { cwd: temp });
  }
  const session = sections.get("/usr/local/bin/zeros-session");
  assert.match(session, /flock -n -F -E 75 .*volume\.lock.*kiosk-session\.mjs/);
  assert.match(session, /file:\/\/\/opt\/zeros\/fallback\.html/);
  assert.doesNotMatch(source, /zeros-nas\.service|ExecStart=.*serve\.mjs/);
  const chromium = sections.get("/usr/local/bin/zeros-chromium");
  assert.match(chromium, /use-webgpu-adapter=swiftshader/);
  assert.match(chromium, /VK_DRIVER_FILES=.*lvp_icd/);
  assert.doesNotMatch(chromium, /--no-sandbox|--disable-web-security|--remote-debugging-port/);
  const policy = JSON.parse(sections.get("/etc/chromium/policies/managed/zeros.json"));
  assert.deepEqual(policy.URLBlocklist, ["*"]);
  assert.deepEqual(policy.URLAllowlist, ["http://127.0.0.1:8080/*", "file:///opt/zeros/fallback.html"]);
  assert.equal(policy.DeveloperToolsAvailability, 2);
});

test("ISO input gate rejects substituted ROM, mixed guest images, user databases and local test data", async t => {
  const temp = temporary(t);
  const fixture = makeReleaseStage(path.join(temp, "fixture"));
  const guest = path.join(fixture, nas, "Root");
  const rom = path.join(fixture, "Toolchain/Zap");
  write(guest, "etc/ssl/certs/ca-bundle.pem", fs.readFileSync(path.join(repo, "ZerOS-PRO/Resource/Etc/ssl/ca-bundle.pem")));
  await verifyCleanGuestInputs(repo, guest, rom);
  for (const [root, name, contents, expected] of [
    [guest, "bin/true", Buffer.from("5a4e42310100000001000000f4", "hex"), /retired image.*bin\/true/],
    [guest, "drivers/example.zo.drvmeta", fs.readFileSync(path.join(guest, "drivers/example.zo.drvmeta"), "utf8").replace("abi 2", "abi 1"), /example\.zo\.drvmeta:.*abi/],
    [rom, "Bios", fs.readFileSync(path.join(guest, "lib/nic.zdll")), /firmware Bios.*shared library kind 2/],
    [guest, "etc/passwd", "private:$must-not-ship", /account database differs.*passwd/],
    [guest, "home/guest/notes", "private", /runtime data.*home\/guest\/notes/],
    [guest, "share/ime/词库.dict.yaml", "private", /local or diagnostic data.*dict\.yaml/],
    [guest, "share/.env.local", "fixture", /local or diagnostic data.*\.env\.local/],
    [guest, ".zeros-private.json", "CANARY", /local or diagnostic data.*\.zeros-private\.json/],
    [guest, ".zeros-private.json.tmp.123", "CANARY", /local or diagnostic data.*\.zeros-private\.json\.tmp/],
    [guest, "share/.ime", "CANARY", /local or diagnostic data.*\.ime/],
    [guest, "share/.ime-123/data.idx", "CANARY", /local or diagnostic data.*\.ime-123/],
    [guest, "share/data.idx", "CANARY", /local or diagnostic data.*data\.idx/],
    [guest, "share/renamed-index", "IME1canary", /private IME index.*renamed-index/],
    [guest, "etc/ssl/certs/ca-bundle.pem", "not the packaged CA seed", /CA bundle differs from source seed/],
    [guest, "tmp/zxd2-data.txt", "test data", /local or diagnostic data.*zxd2-data/],
  ]) {
    const file = path.join(root, name);
    const original = fs.existsSync(file) ? fs.readFileSync(file) : null;
    write(root, name, contents);
    await assert.rejects(verifyCleanGuestInputs(repo, guest, rom), expected);
    if (original) fs.writeFileSync(file, original);
    else {
      fs.unlinkSync(file);
      if (name === "share/.ime-123/data.idx") fs.rmdirSync(path.dirname(file));
    }
  }
});

test("offline staging includes a real SDK, relocatable NAS validation and the exact three ROM images", async t => {
  const temp = temporary(t);
  const source = path.join(temp, "source");
  const payload = path.join(temp, "payload");
  const fixture = makeReleaseStage(path.join(temp, "fixture"));
  const guest = path.join(fixture, nas, "Root");
  const rom = path.join(fixture, "Toolchain/Zap");
  snapshotSource(repo, source);
  const products = path.join(repo, "Compiler/ObrCompiler");
  const tools = process.env.OBRC ? path.dirname(path.resolve(process.env.OBRC)) : products;
  for (const name of sdkCompilerFiles()) {
    const from = name.endsWith(".dll") ? process.env.ZEROS_TEST_COMPILER_DLL_DIR ?? tools : tools;
    fs.copyFileSync(path.join(from, name), path.join(source, "Compiler/ObrCompiler", name));
  }
  for (const name of ["esbuild", `@esbuild/${process.platform}-${process.arch}`]) {
    const target = path.join(source, "Toolchain/node_modules", name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.cpSync(path.join(repo, "Toolchain/node_modules", name), target, { recursive: true });
  }
  write(source, "Toolchain/Dist/index.html", "<!doctype html><title>offline media fixture</title>\n");
  execFileSync(process.execPath, [path.join(source, "Compiler/ObrLanguageTools/pack.mjs"), temp]);
  const vsix = path.join(temp, fs.readdirSync(temp).find(name => name.endsWith(".vsix")));
  const validation = execFileSync(process.execPath, [path.join(source, "Compiler/Installer/media.mjs"), "stage", source, guest, rom, payload, vsix],
    { cwd: temp, encoding: "utf8" });
  const payloadGuest = path.join(payload, nas, "Root");
  const expectedPaths = Object.values(FixtureGuestImages).flat();
  for (const name of expectedPaths) assert.ok(fs.statSync(path.join(payloadGuest, name)).isFile(), name);
  assert.deepEqual(inspectProvisionedImages(payloadGuest, { required: false }), {
    ok: true, checked: expectedPaths.length, formats: { ZBIN: expectedPaths.length }, problems: [], requiredChecked: false,
  });
  assert.ok(validation.includes(`provision images ok checked=${expectedPaths.length}`));
  assert.deepEqual(fs.readdirSync(path.join(payload, "Toolchain/Zap")).sort(), [...FirmwareStages].sort());
  const tar = process.platform === "win32" ? path.join(process.env.SystemRoot, "System32/tar.exe") : "tar";
  const relocated = path.join(temp, "relocated");
  fs.mkdirSync(relocated);
  execFileSync(tar, ["-czf", "payload.tar.gz", "-C", "payload", "."], { cwd: temp });
  execFileSync(tar, ["-xzf", "payload.tar.gz", "-C", "relocated"], { cwd: temp });
  const server = path.join(relocated, nas, "Server/serve.mjs");
  for (const name of ["Compiler/Installer/kiosk-session.mjs", "Toolchain/nas-kiosk.mjs", "Toolchain/nas-launch.mjs", "Toolchain/browser-executable.mjs"]) {
    assert.equal(sha256File(path.join(relocated, name)), sha256File(path.join(source, name)), name);
  }
  const { kioskAssets } = await import(pathToFileURL(path.join(relocated, "Compiler/Installer/kiosk-session.mjs")));
  const page = kioskAssets(await fs.promises.realpath(path.join(relocated, "web")));
  const dispatch = page.listeners("request")[0];
  async function request(url, method = "GET") {
    const reply = {};
    await dispatch({ url, method }, {
      writeHead(status, headers) { reply.status = status; reply.headers = headers; this.headersSent = true; },
      end(bytes) { reply.bytes = bytes; },
    });
    return reply;
  }
  assert.equal(page.listening, false);
  const index = await request("/");
  assert.equal(index.status, 200);
  assert.equal(index.headers["Cross-Origin-Opener-Policy"], "same-origin");
  assert.equal(index.headers["Cross-Origin-Embedder-Policy"], "require-corp");
  assert.match(index.bytes.toString(), /offline media fixture/);
  assert.equal((await request("/../ZerOS-PRO/Hardware/Nas/Root/.zeros-private.json")).status, 404);
  assert.equal((await request("/", "POST")).status, 404);
  const nasPrivate = `${nas}/Server/nas-private.mjs`;
  assert.equal(sha256File(path.join(relocated, nasPrivate)), sha256File(path.join(source, nasPrivate)));
  execFileSync(process.execPath, ["--input-type=module", "-e", "await import(process.argv[1]);", pathToFileURL(server).href], { cwd: relocated });
  const nasFrame = await import(pathToFileURL(path.join(relocated, nas, "Server/nas-frame.mjs")));
  const { privateRecord } = await import(pathToFileURL(path.join(relocated, nasPrivate)));
  const call29 = nasFrame.parseNasWireRequest(29, Buffer.alloc(32), 8);
  assert.equal(call29.status, nasFrame.NasStatusOk);
  assert.equal(call29.request.op, "privateRecord");
  const isolated = path.join(temp, "private-operation-root");
  fs.mkdirSync(isolated);
  const unexpectedIo = () => assert.fail("unauthorized private request must not write");
  assert.deepEqual(await privateRecord(isolated, call29.request, false, unexpectedIo, unexpectedIo), { status: nasFrame.NasStatusDenied });
  assert.deepEqual(await privateRecord(isolated, call29.request, true, unexpectedIo, unexpectedIo), {
    status: nasFrame.NasStatusOk, dataBytes: Buffer.alloc(0),
  });
  assert.deepEqual(fs.readdirSync(isolated), []);
  assert.equal(fs.existsSync(path.join(payload, `${nas}/Server/check.mjs`)), false);
  const sums = fs.readFileSync(path.join(payload, "SHA256SUMS"), "utf8").trimEnd().split("\n");
  for (const item of sums) assert.equal(sha256File(path.join(relocated, item.slice(66))), item.slice(0, 64));
  for (const name of FirmwareStages) assert.equal(sha256File(path.join(payload, "Toolchain/Zap", name)), sha256File(path.join(rom, name)));
  assert.equal(sha256File(path.join(payload, "SDK/language-tools", path.basename(vsix))), sha256File(vsix));
});
