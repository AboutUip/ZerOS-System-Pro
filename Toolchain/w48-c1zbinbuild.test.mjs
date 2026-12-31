/**
 * W48 C1 ZBIN/ZCP3 build-switch blockers.
 *
 * Covers:
 * - `-zbin -driver` emitting ZBIN kind=3 for obrc and obrld, with negative
 *   combinations (driver+shared, driver+object, legacy -driver) writing no
 *   output;
 * - user-defined `halt(long)` function names not being captured by the
 *   zero-argument `halt` intrinsic (the remaining shipped bin targets that
 *   failed the first 224-target ZBIN build);
 * - build-guest/build-kernel --zbin dry-run plan reporting all 224 guest
 *   targets in zbin-full mode and the ZBIN kernel output path.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const suffix = process.platform === "win32" ? ".exe" : "";
const obrc = path.join(repo, "Compiler/ObrCompiler", `obrc${suffix}`);
const obrld = path.join(repo, "Compiler/ObrCompiler", `obrld${suffix}`);
for (const [label, tool] of [["obrc", obrc], ["obrld", obrld]]) {
  assert.ok(fs.existsSync(tool), `${label} is missing at ${tool}; build ObrCompiler first`);
}
const require = createRequire(import.meta.url);
const zbinView = require(path.resolve(repo, "Compiler/ObrLanguageTools/codecs/zbinView.js"));

async function loadRuntime() {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import { ZerOS as RuntimeRoot } from "./Native/ZbinRuntime";
        export const Runtime = RuntimeRoot.Hardware.Cpu;
      `,
      resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
      sourcefile: "w48-c1zbinbuild-entry.ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "es2022",
  });
  return await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
}

const { Runtime } = await loadRuntime();
fs.mkdirSync(path.join(repo, "dev", "tmp"), { recursive: true });
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "w48-c1zbinbuild-"));

function run(tool, args, expectedStatus = 0) {
  const result = spawnSync(tool, args, {
    cwd: work,
    encoding: "utf8",
    windowsHide: true,
    timeout: 120000,
  });
  if (expectedStatus !== null) {
    assert.equal(
      result.status,
      expectedStatus,
      `${path.basename(tool)} ${args.join(" ")} failed (status ${result.status}):\n${result.stdout}\n${result.stderr}`,
    );
  }
  return result;
}
function writeUtf8(name, text) {
  fs.writeFileSync(path.join(work, name), Buffer.from(text, "utf8"));
}
function readBytes(name) {
  return fs.readFileSync(path.join(work, name));
}

try {
  writeUtf8("driver-main.obr", "deRfun main(): int { return 0; }\n");
  /* 1. obrc -driver emits kind 3 and rejects invalid combinations. */
  run(obrc, ["driver-main.obr", "-driver", "-o", "driver-a.zo"]);
  run(obrc, ["driver-main.obr", "-zbin", "-driver", "-o", "driver-b.zo"]);
  const driver = readBytes("driver-a.zo");
  assert.deepEqual(readBytes("driver-b.zo"), driver, "driver image is deterministic");
  assert.equal(zbinView.parseZbin(driver).kind, 3, "default obrc -driver emits kind 3");
  assert.equal(zbinView.parseZbin(driver).kindName, "driver");
  run(obrc, ["driver-main.obr", "-o", "exec.zbin"]);
  assert.equal(zbinView.parseZbin(readBytes("exec.zbin")).kind, 1, "plain -zbin remains executable kind 1");
  assert.notDeepEqual(driver, readBytes("exec.zbin"), "driver image differs from executable");

  run(obrc, ["driver-main.obr", "-zbin", "-driver", "-shared", "-o", "bad-shared.zo"], 1);
  assert.equal(fs.existsSync(path.join(work, "bad-shared.zo")), false);
  run(obrc, ["driver-main.obr", "-zbin", "-driver", "-c", "-o", "bad-object.zlo"], 1);
  assert.equal(fs.existsSync(path.join(work, "bad-object.zlo")), false);
  const legacyDriver = run(obrc, ["driver-main.obr", "--legacy", "-driver", "-o", "bad-legacy.zo"], 1);
  assert.match(legacyDriver.stderr, /-driver/);
  assert.equal(fs.existsSync(path.join(work, "bad-legacy.zo")), false);

  /* 2. obrld -zbin -driver links kind 3 and rejects legacy/conflicting modes. */
  run(obrc, ["driver-main.obr", "-c", "-o", "driver-main.zlo"]);
  run(obrld, ["driver-main.zlo", "-driver", "-o", "linked.zo"]);
  assert.equal(zbinView.parseZbin(readBytes("linked.zo")).kind, 3, "default obrld -driver emits kind 3");
  run(obrld, ["driver-main.zlo", "-zbin", "-driver", "-o", "linked2.zo"]);
  assert.deepEqual(readBytes("linked2.zo"), readBytes("linked.zo"), "explicit -zbin link is byte-identical");
  run(obrld, ["driver-main.zlo", "-zbin", "-driver", "-shared", "-o", "linked-shared.zo"], 1);
  assert.equal(fs.existsSync(path.join(work, "linked-shared.zo")), false);
  const legacyLink = run(obrld, ["driver-main.zlo", "--legacy", "-driver", "-o", "linked-legacy.zo"], 1);
  assert.match(legacyLink.stderr, /-driver|未知选项/);
  assert.equal(fs.existsSync(path.join(work, "linked-legacy.zo")), false);

  /* 3. Local function named halt(long) compiles and runs as a normal call. */
  writeUtf8(
    "local-halt.obr",
    "#VERSION 2\ndeRfun halt(long code): int {\n  if (code == 0L) return 11;\n  return (int)code;\n}\ndeRfun main(): int {\n  return halt(7L);\n}\n",
  );
  run(obrc, ["local-halt.obr", "-o", "local-halt.zbin"]);
  const runtime = new Runtime.ZbinRuntime();
  const installed = runtime.loadExecutable(readBytes("local-halt.zbin"), { sourceFile: "local-halt.zbin" });
  const outcome = installed.core.runSlice(50000);
  assert.equal(outcome.kind, "halt");
  assert.equal(installed.core.getRegister(0), 7n, "local halt(7L) returns 7 instead of invoking the intrinsic");

  /* 4. Build scripts expose non-destructive kernel ZBIN and guest format plans. */
  const guestDefaultPlan = spawnSync(
    process.execPath,
    [path.join(repo, "ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs"), "--dry-run"],
    { cwd: repo, encoding: "utf8", windowsHide: true, timeout: 120000 },
  );
  assert.equal(guestDefaultPlan.status, 0, guestDefaultPlan.stderr || guestDefaultPlan.stdout);
  assert.match(guestDefaultPlan.stdout, /^mode=full jobs=\d+ targets=229/m);
  assert.match(guestDefaultPlan.stdout, /^zbin: kernel -> .*kernel[\\/]start sources=\d+$/m);
  assert.match(guestDefaultPlan.stdout, /^full: kernel\/init -> /m);
  assert.match(guestDefaultPlan.stdout, /^full: app\/pi -> .*app[\\/]pi sources=\d+$/m);
  assert.doesNotMatch(guestDefaultPlan.stdout, /^full: bin\/pi -> /m);
  const serial = spawnSync(process.execPath, [path.join(repo, 'ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs'), '--serial', '--dry-run'],
    { cwd: repo, encoding: 'utf8', windowsHide: true, timeout: 120000 });
  assert.equal(serial.status, 0, serial.stderr || serial.stdout);
  assert.equal(serial.stdout.replace('jobs=1 ', 'jobs=N '), guestDefaultPlan.stdout.replace(/jobs=\d+ /u, 'jobs=N '));
  const guestLegacyPlan = spawnSync(
    process.execPath,
    [path.join(repo, "ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs"), "--legacy", "--dry-run"],
    { cwd: repo, encoding: "utf8", windowsHide: true, timeout: 120000 },
  );
  assert.equal(guestLegacyPlan.status, 0, guestLegacyPlan.stderr || guestLegacyPlan.stdout);
  assert.match(guestLegacyPlan.stdout, /^mode=full jobs=\d+ targets=229/m);
  assert.match(guestLegacyPlan.stdout, /^zbin: kernel -> .*kernel[\\/]start sources=\d+$/m);
  const kernelDefaultPlan = spawnSync(
    process.execPath,
    [path.join(repo, "ZerOS-PRO/Hardware/Nas/Server/build-kernel.mjs"), "--dry-run"],
    { cwd: repo, encoding: "utf8", windowsHide: true, timeout: 120000 },
  );
  assert.equal(kernelDefaultPlan.status, 0, kernelDefaultPlan.stderr || kernelDefaultPlan.stdout);
  assert.match(kernelDefaultPlan.stdout, /^zbin: .*kernel[\\/]start/m);
  const legacyPlan = spawnSync(
    process.execPath,
    [path.join(repo, "ZerOS-PRO/Hardware/Nas/Server/build-kernel.mjs"), "--legacy", "--dry-run"],
    { cwd: repo, encoding: "utf8", windowsHide: true, timeout: 120000 },
  );
  assert.equal(legacyPlan.status, 0, legacyPlan.stderr || legacyPlan.stdout);
  assert.match(legacyPlan.stdout, /^zlo: /m);
  const guestPlan = spawnSync(
    process.execPath,
    [path.join(repo, "ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs"), "--zbin", "--dry-run"],
    { cwd: repo, encoding: "utf8", windowsHide: true, timeout: 120000 },
  );
  assert.equal(guestPlan.status, 0, guestPlan.stderr || guestPlan.stdout);
  assert.match(guestPlan.stdout, /^mode=zbin-full jobs=\d+ targets=229/m);
  assert.match(guestPlan.stdout, /zbin: drivers\/kbd ->/);
  assert.doesNotMatch(guestPlan.stdout, /drivers\/flat-v1/);
  assert.doesNotMatch(guestPlan.stdout, /drivers\/gpuflat/);
  const kernelPlan = spawnSync(
    process.execPath,
    [path.join(repo, "ZerOS-PRO/Hardware/Nas/Server/build-kernel.mjs"), "--zbin", "--dry-run"],
    { cwd: repo, encoding: "utf8", windowsHide: true, timeout: 120000 },
  );
  assert.equal(kernelPlan.status, 0, kernelPlan.stderr || kernelPlan.stdout);
  assert.match(kernelPlan.stdout, /^zbin: .*kernel[\\/]start/m);

  console.log(
    "w48-c1zbinbuild: -driver kind3 obrc/obrld, local halt(long) function isolation, " +
      "ZBIN kernel default and legacy/--zbin guest build plans ok",
  );
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
