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
 * - default guest/kernel ZBIN plans, isolated output roots and role selection.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { firmwareTargets, guestTargets, kernelZbinArgs } from "./Build/Plan.mjs";
import { compilerTool } from "./Build/CheckRuntime.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const obrc = compilerTool("obrc");
const obrld = compilerTool("obrld");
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
const work = fs.mkdtempSync(path.join(process.env.ZEROS_BUILD_TEST_TMP ?? os.tmpdir(), "w48-c1zbinbuild-"));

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
  const legacyDriver = run(obrc, ["driver-main.obr", "--legacy", "-driver", "-debug", "-o", "bad-legacy.zo"], 2);
  assert.match(legacyDriver.stderr, /CLI001.*--legacy/);
  assert.equal(fs.existsSync(path.join(work, "bad-legacy.zo")), false);
  assert.equal(fs.existsSync(path.join(work, "bad-legacy.zo.debug")), false);

  /* 2. obrld -zbin -driver links kind 3 and rejects legacy/conflicting modes. */
  run(obrc, ["driver-main.obr", "-c", "-o", "driver-main.zlo"]);
  run(obrld, ["driver-main.zlo", "-driver", "-o", "linked.zo"]);
  assert.equal(zbinView.parseZbin(readBytes("linked.zo")).kind, 3, "default obrld -driver emits kind 3");
  run(obrld, ["driver-main.zlo", "-zbin", "-driver", "-o", "linked2.zo"]);
  assert.deepEqual(readBytes("linked2.zo"), readBytes("linked.zo"), "explicit -zbin link is byte-identical");
  run(obrld, ["driver-main.zlo", "-zbin", "-driver", "-shared", "-o", "linked-shared.zo"], 1);
  assert.equal(fs.existsSync(path.join(work, "linked-shared.zo")), false);
  const legacyLink = run(obrld, ["driver-main.zlo", "--legacy", "-driver", "-o", "linked-legacy.zo"], 1);
  assert.match(legacyLink.stderr, /未知选项 --legacy/);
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

  /* 4. Build entry points use one plan in serial, parallel and cache modes. */
  const guest = path.join(repo, "ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs");
  const kernel = path.join(repo, "ZerOS-PRO/Hardware/Nas/Server/build-kernel.mjs");
  const root = path.join(work, "isolated root");
  const dry = (entry, args = [], status = 0) => run(process.execPath, [entry, "--root", root, "--dry-run", ...args], status);
  const plan = guestTargets(repo, { root });
  assert.ok(kernelZbinArgs.includes("--freestanding"));
  assert.ok(!kernelZbinArgs.includes("--bit-address-memory"));
  assert.equal(plan.find((target) => target.id === "kernel").modeFlags, kernelZbinArgs);
  for (const target of firmwareTargets(repo)) {
    assert.ok(target.flags.includes("--freestanding"));
    assert.ok(!target.flags.includes("--bit-address-memory"));
  }
  const parallel = dry(guest, ["--jobs", "4"]).stdout;
  assert.ok(parallel.startsWith(`mode=zbin-full jobs=4 targets=${plan.length}`));
  for (const target of plan) {
    assert.ok(parallel.includes(`zbin: ${target.id} -> ${target.output || target.outputName} sources=${target.sources.length} kind=${target.kind}`));
    assert.ok(target.flags.every((flag) => !["-slot", "-flat", "-pie", "--bit-address-memory", "--freestanding"].includes(flag)));
    if (target.id !== "kernel") assert.equal(target.modeFlags, undefined);
  }
  assert.match(parallel, /^zbin: app\/pi -> .* kind=1$/m);
  assert.doesNotMatch(parallel, /^zbin: bin\/pi -> /m);
  assert.match(parallel, /^zbin: drivers\/kbd -> .* kind=3$/m);
  assert.match(parallel, /^zbin: lib\/netlib -> .*netlib\.zdll .* kind=2$/m);
  assert.doesNotMatch(parallel, /drivers\/(?:flat-v1|gpuflat)/);
  assert.equal(dry(guest, ["--serial"]).stdout, parallel.replace("jobs=4", "jobs=1"));
  assert.equal(dry(guest, ["--jobs", "4", "--incremental"]).stdout, parallel.replace("mode=zbin-full", "mode=zbin-cache"));
  assert.match(dry(kernel).stdout, /^zbin: kernel -> .*kernel[\\/]start .* kind=1$/m);
  for (const entry of [guest, kernel]) {
    for (const flag of ["--bit-address-memory", "--zbin", "--legacy", "--verify-full", "--link-cache", "--clear-link-cache", "-slot", "-pie", "-flat"]) {
      assert.ok(dry(entry, [flag], 1).stderr.includes(`unknown argument ${flag}`));
    }
  }
  assert.equal(fs.existsSync(root), false);

  console.log(
    "w48-c1zbinbuild: -driver kind3 obrc/obrld, local halt(long) function isolation, " +
      "default ZBIN guest/kernel plans and legacy-option rejection ok",
  );
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
