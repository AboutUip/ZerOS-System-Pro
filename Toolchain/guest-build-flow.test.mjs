import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { formatDriverMeta, guestTargets, resolveObrc, validateDriverMetaText } from "./Build/Plan.mjs";
import { buildGuestImages } from "./Build/ZbinSupport.mjs";
import { inspectImageBytes } from "./image-contract-host.mjs";
import { inspectProvisionedImages, RequiredBootImages } from "../ZerOS-PRO/Hardware/Nas/Server/provision-images.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const work = fs.mkdtempSync(path.join(process.env.ZEROS_BUILD_TEST_TMP ?? os.tmpdir(), "guest-build-flow-"));
const guest = pathToFileURL(path.join(repo, "ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs")).href;
const fakeRepo = path.join(work, "manifest-repo");
const compilerName = process.platform === "win32" ? "obrc.exe" : "obrc";
const compiler = path.join("Compiler", "ObrCompiler", compilerName);
const stdlib = path.join(fakeRepo, "Compiler", "ObrCompiler", "lib", "obr");
const resources = path.join(fakeRepo, "ZerOS-PRO", "Resource");
const cache = path.join(work, "cache");
const cold = path.join(work, "cold");
const warm = path.join(work, "warm");
const full = path.join(work, "full");
const check = path.join(work, "check");

function run(entry, root, args) {
  const script = `import { runBuildCli } from ${JSON.stringify(guest)}; await runBuildCli(${JSON.stringify(entry)}, ${JSON.stringify(args)}, { repoRoot: ${JSON.stringify(fakeRepo)} });`;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
    cwd: repo, encoding: "utf8", windowsHide: true, timeout: 120000,
    env: { ...process.env, ZEROS_ZBIN_OBRC: path.join(fakeRepo, compiler), ZEROS_GUEST_ROOT: root,
      ZEROS_ZBIN_CACHE_DIR: cache, ZEROS_ZBIN_CACHE_MAX_BYTES: "0" },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout || String(result.error));
  return result.stdout;
}

try {
  const app = path.join(resources, "App", "pure-library");
  for (const dir of [stdlib, app, path.join(resources, "Bin")]) fs.mkdirSync(dir, { recursive: true });
  const realCompiler = resolveObrc(repo);
  fs.copyFileSync(realCompiler, path.join(fakeRepo, compiler));
  fs.chmodSync(path.join(fakeRepo, compiler), 0o755);
  if (process.platform === "win32") {
    const compilerDir = path.dirname(realCompiler);
    for (const name of fs.readdirSync(compilerDir).filter((file) => file.endsWith(".dll"))) {
      fs.copyFileSync(path.join(compilerDir, name), path.join(fakeRepo, path.dirname(compiler), name));
    }
  }
  const manifest = path.join(stdlib, "example.manifest");
  const declaration = "module obr.example\nzdll obr.example.zdll\n";
  fs.writeFileSync(manifest, declaration);
  fs.writeFileSync(path.join(stdlib, "example.mr"), "namespace obr { namespace example { deRfun fixture(): int; } }\n");
  fs.writeFileSync(path.join(stdlib, "example.obr"), "import obr.example;\nexport deRfun obr::example::fixture(): int { return 1; }\n");
  const modules = path.join(resources, "Bin", "lib");
  fs.mkdirSync(modules);
  fs.writeFileSync(path.join(modules, "helper.mr"), "deRfun staticValue(): int;\n");
  fs.writeFileSync(path.join(modules, "helper.manifest"), "module helper\nimpl helper.obr\n");
  fs.writeFileSync(path.join(modules, "helper.obr"), "import helper;\ndeRfun staticValue(): int { return 2; }\n");
  fs.writeFileSync(path.join(app, "library.obr"), "/* deRfun main() is not defined here */\n");
  fs.writeFileSync(path.join(resources, "Bin", "true.obr"), "deRfun main(): int { return 0; }\n");
  fs.writeFileSync(path.join(resources, "Bin", "false.obr"), "deRfun main(): int { return 1; }\n");
  const dependent = path.join(resources, "Bin", "dependent.obr");
  fs.writeFileSync(dependent, "#DYN\nimport obr.example;\nimport helper;\ndeRfun main(): int { return obr::example::fixture() + staticValue(); }\n");
  const ids = ["bin/true", "bin/false"];
  assert.match(run("build-guest", cold, ["--jobs", "2", "--incremental", ...ids]), /hits=0 misses=2/);
  assert.match(run("interactive", check, ["--root", warm, "--serial", "--incremental", "--verify", ...ids]), /hits=2 misses=0.*jobs=1/);
  assert.match(run("build-guest", full, ["--full", "--serial", ...ids]), /mode=zbin-full targets=2 jobs=1/);
  run("interactive", check, ["--check", "--jobs", "2", ...ids]);
  assert.equal(fs.existsSync(check), false, "check and CLI override do not publish to env root");
  for (const id of ids) {
    const expected = fs.readFileSync(path.join(cold, id));
    assert.equal(expected.toString("ascii", 0, 4), "ZBIN");
    for (const root of [warm, full]) assert.deepEqual(fs.readFileSync(path.join(root, id)), expected);
  }

  const entries = path.join(cache, "entries");
  const blob = fs.readdirSync(entries, { recursive: true }).find((file) => file.endsWith(".0.bin"));
  assert.ok(blob);
  fs.writeFileSync(path.join(entries, blob), "corrupt");
  assert.match(run("build-guest", warm, ["--incremental", "--jobs", "2", ...ids]), /hits=1 misses=1 corrupt=1/);
  assert.match(run("build-guest", warm, ["--incremental", "--jobs", "2", ...ids]), /hits=2 misses=0 corrupt=0/);
  assert.match(run("build-guest", warm, ["--incremental", "--serial", "--debug", "--verify", "lib/obr.example"]), /hits=0 misses=1/);
  const module = path.join(warm, "lib", "obr.example.zdll");
  assert.ok(fs.existsSync(`${module}.debug`));
  assert.match(fs.readFileSync(`${module}.obrmeta`, "utf8"), /module obr\.example\nversion 0\.0\.0\nabi 1\n/u);
  const volumeMeta = path.join(warm, '.zeros-meta.json');
  const legacyMode = { mode: 0o666, uid: 0, gid: 0, generation: 1, context: 'system_u:object_r:bin_t:s0' };
  const other = '/lib/unrelated.zdll';
  fs.writeFileSync(volumeMeta, JSON.stringify({ '/lib/obr.example.zdll': legacyMode, [other]: legacyMode }));
  run("interactive", warm, ["--serial", "lib/obr.example.zdll"]);
  const migrated = JSON.parse(fs.readFileSync(volumeMeta));
  assert.deepEqual(migrated['/lib/obr.example.zdll'], { ...legacyMode, mode: 0o644, generation: 2 });
  assert.deepEqual(migrated[other], legacyMode);
  assert.equal(fs.existsSync(`${module}.debug`), false, "ordinary build drops stale debug map");

  const images = inspectProvisionedImages(warm, { required: false });
  assert.deepEqual(images.formats, { ZBIN: 3 });
  run("interactive", warm, ["--serial", "bin/dependent"]);
  fs.copyFileSync(path.join(warm, "bin", "dependent"), path.join(full, "bin", "dependent"));
  assert.match(inspectProvisionedImages(full, { required: false }).problems.join("\n"), /ZBIN_MISSING_DEPENDENCY.*obr\.example/u);
  fs.writeFileSync(path.join(warm, "bin", "false"), "ZPB1");
  assert.match(inspectProvisionedImages(warm, { required: false }).problems.join("\n"), /bin\/false: expected a ZBIN image/);
  const drivers = path.join(warm, "drivers");
  fs.mkdirSync(drivers);
  fs.copyFileSync(path.join(warm, "bin", "true"), path.join(drivers, "fake.zo"));
  assert.match(inspectProvisionedImages(warm, { required: false }).problems.join("\n"), /drivers\/fake\.zo:/);

  const provisionRoot = path.join(work, "provision");
  for (const relative of RequiredBootImages) {
    const output = path.join(provisionRoot, relative);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.copyFileSync(relative.endsWith(".zdll") ? module : path.join(full, "bin", "true"), output);
  }
  fs.mkdirSync(path.join(provisionRoot, "app"));
  fs.copyFileSync(path.join(full, "bin", "true"), path.join(provisionRoot, "app", "term"));
  fs.mkdirSync(path.join(provisionRoot, "boot"));
  const display = path.join(provisionRoot, "boot", "display");
  fs.writeFileSync(display, "existing display setting");
  const provision = spawnSync(process.execPath, ["ZerOS-PRO/Hardware/Nas/Server/provision.mjs", "--root", provisionRoot], {
    cwd: repo, encoding: "utf8", windowsHide: true, timeout: 120000,
    env: { ...process.env, ZEROS_GUEST_ROOT: check },
  });
  assert.equal(provision.status, 0, provision.stderr || provision.stdout || String(provision.error));
  const expectedImages = RequiredBootImages.length + 1;
  assert.ok(provision.stdout.includes(`provision images ok checked=${expectedImages} formats={"ZBIN":${expectedImages}}`));
  assert.equal(fs.readFileSync(display, "utf8"), "existing display setting");
  assert.ok(fs.existsSync(path.join(provisionRoot, "etc", "rc")));
  assert.deepEqual(fs.readFileSync(path.join(provisionRoot, "bin", "term")), fs.readFileSync(path.join(provisionRoot, "app", "term")));
  assert.ok(!fs.existsSync(check));

  const plan = guestTargets(fakeRepo, { root: full });
  assert.deepEqual(plan.find((target) => target.id === "bin/dependent").sources, [dependent]);
  assert.ok(!plan.some(({ id }) => id === "kernel/init" || id === "os/session"));
  assert.ok(!RequiredBootImages.includes("kernel/init") && !RequiredBootImages.includes("os/session"));
  const library = plan.find((target) => target.id === "lib/obr.example");
  assert.equal(library.kind, 2);
  assert.equal(library.manifest, manifest);
  assert.deepEqual(library.sources, [path.join(stdlib, "example.obr")]);
  assert.equal(library.output, path.join(full, "lib", "obr.example.zdll"));
  assert.ok(!plan.some((target) => target.id === "app/pure-library"));
  assert.ok(plan.every((target) => !target.includes.includes(path.join(resources, "User"))));
  fs.writeFileSync(manifest, `${declaration}impl example.obr\n`);
  assert.throws(() => guestTargets(fakeRepo, { root: full }), /shared library manifest must not declare impl/u);
  fs.writeFileSync(manifest, declaration.replace("zdll obr.example.zdll", "zdll example.zdll"));
  assert.throws(() => guestTargets(fakeRepo, { root: full }), /invalid shared library manifest/u);
  fs.writeFileSync(manifest, declaration);
  const print = path.join(stdlib, "sys", "print");
  fs.mkdirSync(path.dirname(print));
  fs.writeFileSync(`${print}.manifest`, "module obr.sys.print\nzdll obr.sys.print.zdll\n");
  fs.writeFileSync(path.join(resources, "Bin", "print-user.obr"), "import obr.sys.print;\ndeRfun main(): int { return 0; }\n");
  const printPlan = guestTargets(fakeRepo, { root: full });
  assert.deepEqual(printPlan.find((target) => target.id === "lib/obr.sys.print").sources, [`${print}.obr`]);
  assert.ok(!printPlan.find((target) => target.id === "bin/print-user").sources.includes(`${print}.obr`));
  const metadata = formatDriverMeta({ module: "fixture", matches: [{ class: "input.keyboard" }] });
  assert.equal(validateDriverMetaText(metadata).abi, 2);
  const oldMetadata = metadata.replace("abi 2", "abi 1");
  assert.throws(() => validateDriverMetaText(oldMetadata), /abi \(must be 2\)/u);
  fs.writeFileSync(path.join(drivers, "drivers.index"), "fake.zo.drvmeta\n");
  fs.writeFileSync(path.join(drivers, "fake.zo.drvmeta"), oldMetadata);
  assert.match(inspectProvisionedImages(warm, { required: false }).problems.join("\n"), /drivers\/fake\.zo\.drvmeta: .*abi \(must be 2\)/u);

  for (const name of ["ime", "term", "vim"]) {
    const directory = path.join(resources, "App", name);
    fs.mkdirSync(directory);
    const source = name === "vim" ? "deRfun main(): int { array[long] values = new array[long](4); return (int)values[2]; }\n"
      : "deRfun main(): int { return 0; }\n";
    fs.writeFileSync(path.join(directory, `${name}.obr`), source);
  }
  // The app's own source modules are explicit build units, even without a manifest.
  const termSource = path.join(resources, "App", "term");
  fs.writeFileSync(path.join(termSource, "term.obr"), "import service;\ndeRfun main(): int { return serve(); }\n");
  fs.writeFileSync(path.join(termSource, "service.mr"), "deRfun serve(): int;\n");
  fs.writeFileSync(path.join(termSource, "service.obr"), "import service;\ndeRfun serve(): int { return 0; }\n");
  run("interactive", full, ["--serial", "--incremental", "bin/ime", "app/term", "bin/vim"]);
  for (const name of ["ime", "term", "vim"]) {
    assert.deepEqual(fs.readFileSync(path.join(full, "bin", name)), fs.readFileSync(path.join(full, "app", name)));
  }
  const vim = guestTargets(fakeRepo, { root: full }).find(({ id }) => id === "app/vim");
  const heapFlag = vim.flags.indexOf("--heap-bytes");
  assert.notEqual(heapFlag, -1);
  assert.equal(vim.flags[heapFlag + 1], "50331648");
  const vimImage = inspectImageBytes(fs.readFileSync(vim.output), { role: "exec" }).zbin;
  assert.ok(vimImage.sections.find(({ type }) => type === 3).memorySize >= 50331648n);
  const smallerFlags = [...vim.flags];
  smallerFlags[heapFlag + 1] = "33554432";
  const resized = await buildGuestImages({
    repoRoot: fakeRepo, root: full, targets: [{ ...vim, flags: smallerFlags }], jobs: 1,
    incremental: true, cacheDir: cache, cacheMaxBytes: 0,
    validate: (stage) => assert.deepEqual(inspectProvisionedImages(stage, { required: false }).problems, []),
  });
  assert.equal(resized.misses, 1, "changing only the target heap size must miss the cache");
  const smallerImage = inspectImageBytes(fs.readFileSync(vim.output), { role: "exec" }).zbin;
  assert.ok(smallerImage.sections.find(({ type }) => type === 3).memorySize < 50331648n);
  assert.match(run("interactive", full, ["--serial", "--incremental", "--verify", "bin/vim"]), /hits=1 misses=0/);

  const failingRoot = path.join(work, "failed");
  const target = guestTargets(fakeRepo, { root: failingRoot }).find((item) => item.id === "bin/true");
  const badSource = path.join(work, "invalid.obr");
  fs.writeFileSync(badSource, "deRfun main( {\n");
  const invalid = ["one", "two"].map((id) => ({ ...target, id, output: path.join(failingRoot, "bin", id), sources: [badSource] }));
  await assert.rejects(buildGuestImages({
    repoRoot: fakeRepo, root: failingRoot, targets: [target, ...invalid], jobs: 2,
    validate: () => assert.fail("validation called after compiler failure"),
  }), /one:[\s\S]+invalid\.obr[\s\S]+two:[\s\S]+invalid\.obr/u);
  assert.equal(fs.existsSync(failingRoot), false, "failed batch publishes no image");
  console.log("guest build flow ok: isolation, serial/parallel, cache/verify/corruption, manifest libraries, dependency/role validation and compiler failure");
} finally {
  const zoneInfo = path.join(work, "provision", "usr", "share", "zoneinfo");
  function restoreDirectoryMode(directory) {
    fs.chmodSync(directory, 0o755);
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) restoreDirectoryMode(path.join(directory, entry.name));
    }
  }
  if (fs.existsSync(zoneInfo)) restoreDirectoryMode(zoneInfo);
  fs.rmSync(work, { recursive: true, force: true });
}
