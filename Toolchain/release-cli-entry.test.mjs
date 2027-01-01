/** Exercise release CLI dispatch without building a guest, starting a service or invoking native tools. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isCliMain } from "./Build/CliMain.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const linkType = process.platform === "win32" ? "junction" : "dir";
const guestCli = "ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs";
const releaseCli = "Toolchain/release-build.mjs";
const cases = [
  [guestCli, ["--help"], 0, /build-guest:.*--root ABS/],
  [releaseCli, ["--help"], 0, /Usage: release-build\.mjs/],
  ["Toolchain/build-sdk.mjs", [], 1, /usage: build-sdk\.mjs/],
  ["ZerOS-PRO/Hardware/Nic/Server/build.mjs", ["--help"], 0, /Usage: build\.mjs/],
  ["Compiler/ObrLanguageTools/pack.mjs", ["--help"], 0, /Usage: pack\.mjs/],
  ["Toolchain/gen-protocol-source.mjs", [], 2, /gen-protocol-source\.mjs --write/],
  ["Toolchain/release-check.mjs", [], 2, /usage: release-check\.mjs/],
  ["Toolchain/release-zip.mjs", [], 2, /usage: release-zip\.mjs/],
  ["Toolchain/release-install.mjs", [], 1, /usage: release-install\.mjs/],
  ["Toolchain/nas-kiosk.mjs", [], 1, /Usage: node nas-kiosk\.mjs/],
  ["Toolchain/nas-vite.mjs", [], 1, /Usage: node nas-vite\.mjs/],
  ["ZerOS-PRO/Hardware/Nas/Server/serve.mjs", [], 1, /ZEROS_GUEST_ROOT requires an absolute path/],
];

function node(args, cwd) {
  const result = spawnSync(process.execPath, args, {
    cwd, env: { ...process.env, NODE_OPTIONS: "", ZEROS_GUEST_ROOT: "invalid-relative-root" },
    encoding: "utf8", windowsHide: true, timeout: 10000,
  });
  assert.ifError(result.error);
  return result;
}

test("release CLIs dispatch through a directory alias and stay inert when imported", t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-cli-entry-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const alias = path.join(scratch, "repo alias");
  fs.symlinkSync(repo, alias, linkType);
  for (const [file, args, status, message] of cases) {
    const entry = path.join(alias, file);
    const result = node([entry, ...args], scratch);
    assert.equal(result.status, status, `${file}: ${result.stderr}`);
    assert.match(result.stdout + result.stderr, message, file);
  }
  const preserved = node(["--preserve-symlinks-main", path.join(alias, guestCli), "--help"], scratch);
  assert.equal(preserved.status, 0, preserved.stderr);
  assert.match(preserved.stdout, /build-guest:.*--root ABS/);
  const volume = path.join(scratch, "would-be-volume");
  const cache = path.join(scratch, "would-be-cache");
  const guestPlan = node([path.join(alias, guestCli), "--root", volume, "--cache-dir", cache, "--dry-run", "kernel"], scratch);
  assert.equal(guestPlan.status, 0, guestPlan.stderr);
  assert.match(guestPlan.stdout, /zbin: kernel -> /);
  assert.ok(guestPlan.stdout.includes(path.join(volume, "kernel", "start")));
  assert.equal(fs.existsSync(volume) || fs.existsSync(cache), false);

  const imports = cases.map(([file]) => pathToFileURL(path.join(alias, file)).href);
  const wrapper = path.join(scratch, "import-only.mjs");
  fs.writeFileSync(wrapper, `for (const entry of ${JSON.stringify(imports)}) await import(entry);\n`);
  const imported = node([wrapper, "unused", "unused"], scratch);
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout + imported.stderr, "");

  // Exercise the older-Node branch independently of the Node running this test.
  const realEntry = path.join(repo, guestCli);
  const aliasedEntry = path.join(alias, guestCli);
  assert.equal(isCliMain({ url: pathToFileURL(realEntry).href }, aliasedEntry), true);
  assert.equal(isCliMain({ url: pathToFileURL(aliasedEntry).href }, realEntry), true);
  assert.equal(isCliMain({ url: pathToFileURL(realEntry).href }, wrapper), false);
  assert.equal(isCliMain({ url: pathToFileURL(realEntry).href }, path.join(scratch, "missing")), false);
  assert.equal(isCliMain({ main: false, url: pathToFileURL(realEntry).href }, aliasedEntry), false);
  const helperUrl = new URL("./Build/CliMain.mjs", import.meta.url).href;
  const evaluated = node(["--input-type=module", "--eval",
    `import { isCliMain } from ${JSON.stringify(helperUrl)};\n` +
    `if (isCliMain({ url: ${JSON.stringify(pathToFileURL(realEntry).href)} })) process.exitCode = 1;`, aliasedEntry], scratch);
  assert.equal(evaluated.status, 0, evaluated.stderr);
});

const asciiParent = [os.tmpdir(), repo].find(dir => /^[\x20-\x7e]+$/.test(dir));
test("release rejects an ASCII work alias with a non-ASCII real path before creating output", { skip: !asciiParent }, t => {
  const scratch = fs.mkdtempSync(path.join(asciiParent, "zeros-cli-work-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const real = fs.mkdirSync(path.join(scratch, "real-卷"), { recursive: true });
  const alias = path.join(scratch, "alias");
  fs.symlinkSync(real, alias, linkType);
  const evidence = path.join(scratch, "evidence");
  const result = node([path.join(repo, releaseCli), "--repo", path.join(scratch, "no-source"),
    "--work", path.join(alias, "new-work"), "--evidence", evidence], scratch);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /work directory resolves to a non-ASCII path/);
  assert.equal(fs.existsSync(evidence), false);
  assert.deepEqual(fs.readdirSync(real), []);

  if (/^[\x20-\x7e]+$/.test(fs.realpathSync.native(scratch))) {
    const asciiTarget = fs.mkdirSync(path.join(scratch, "real-ascii"), { recursive: true });
    const asciiAlias = path.join(scratch, "ascii-alias");
    fs.symlinkSync(asciiTarget, asciiAlias, linkType);
    const accepted = node([path.join(repo, releaseCli), "--repo", path.join(scratch, "no-source"),
      "--work", path.join(asciiAlias, "new-work"), "--evidence", evidence, "--jobs", "invalid-jobs"], scratch);
    assert.equal(accepted.status, 1, accepted.stderr);
    assert.match(accepted.stderr, /jobs .*invalid-jobs/);
    assert.equal(fs.existsSync(evidence), false);
    assert.deepEqual(fs.readdirSync(asciiTarget), []);
  }
});
