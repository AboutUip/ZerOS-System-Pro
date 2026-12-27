/**
 * W46 C1 compatibility follow-up: ZBIN/ZCP3 accepts the legacy build flags
 * `-flat` and nonzero `-slot 0..15` (including with `-pie`) for both `obrc`
 * and `obrld`. Because ZBIN uses the unified loader-relocated ZCP3 layout,
 * these flags never apply old core-slot/task-window address math and must not
 * change emitted bytes. Out-of-range slots still fail; legacy default
 * compilation keeps its ZPB1/ZNB1/ZLO1/ZLA1 behavior and layout flags.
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
      sourcefile: "w46-c1flat-entry.ts",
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
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "w46-c1flat-"));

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
function readBytes(name) {
  return fs.readFileSync(path.join(work, name));
}
function writeUtf8(name, text) {
  fs.writeFileSync(path.join(work, name), Buffer.from(text, "utf8"));
}
function executeZbin(bytes, label) {
  const runtime = new Runtime.ZbinRuntime();
  const installed = runtime.loadExecutable(bytes, { sourceFile: "w46.zbin" });
  const result = installed.core.runSlice(5000000);
  assert.equal(result.kind, "halt", `${label}: kind=${result.kind} fault=${result.fault?.message ?? ""}`);
  assert.equal(installed.core.getRegister(0), 0n, `${label}: r0 must be 0`);
}

try {
  writeUtf8("main.obr", "deRfun main(): int { return 0; }\n");

  /* 1. default obrc is ZBIN and accepts compatibility layout flags without changing bytes. */
  run(obrc, ["main.obr", "-o", "base.zbin"]);
  const base = readBytes("base.zbin");
  assert.equal(zbinView.parseZbin(base).kindName, "executable");
  const variants = [
    [["-zbin", "-flat"], "flat.zbin"],
    [["-zbin", "-slot", "1"], "slot1.zbin"],
    [["-zbin", "-slot", "2"], "slot2.zbin"],
    [["-zbin", "-slot", "15"], "slot15.zbin"],
    [["-zbin", "-pie", "-flat", "-slot", "7"], "combo.zbin"],
  ];
  for (const [flags, output] of variants) {
    run(obrc, ["main.obr", ...flags.slice(1), "-o", output]);
    assert.deepEqual(readBytes(output), base, `ZBIN flags ${flags.join(" ")} must not apply legacy slot/window layout`);
    executeZbin(readBytes(output), `obrc ${flags.join(" ")}`);
  }
  const outOfRange = run(obrc, ["main.obr", "-zbin", "-slot", "16", "-o", "bad.zbin"], 1);
  assert.match(outOfRange.stderr, /-slot/);
  assert.equal(fs.existsSync(path.join(work, "bad.zbin")), false);

  /* 2. obrc -c -zbin and obrld -zbin accept the same compatibility flags. */
  run(obrc, ["main.obr", "-c", "-zbin", "-flat", "-slot", "2", "-o", "main.zlo"]);
  run(obrld, [
    "main.zlo", "-zbin", "--entry", "main", "--stack", "65536",
    "-pie", "-flat", "-slot", "2", "-o", "linked.zbin",
  ]);
  assert.equal(zbinView.parseZbin(readBytes("linked.zbin")).kindName, "executable");
  executeZbin(readBytes("linked.zbin"), "obrld compatibility flags");
  run(obrld, [
    "main.zlo", "-zbin", "--entry", "main", "--stack", "65536",
    "-flat", "-slot", "15", "-o", "linked2.zbin",
  ]);
  assert.deepEqual(readBytes("linked2.zbin"), readBytes("linked.zbin"), "obrld compatibility flags leave bytes unchanged");
  const linkBad = run(obrld, [
    "main.zlo", "-zbin", "--entry", "main", "--stack", "65536",
    "-slot", "16", "-o", "linked-bad.zbin",
  ], 1);
  assert.match(linkBad.stderr, /-slot/);
  assert.equal(fs.existsSync(path.join(work, "linked-bad.zbin")), false);

  /* 3. --legacy keeps old layout flag rules. */
  run(obrc, ["main.obr", "--legacy", "-pie", "-slot", "0", "-flat", "-o", "legacy-flat.bin"]);
  const legacyFlatMagic = readBytes("legacy-flat.bin").subarray(0, 4).toString("hex");
  assert.notEqual(legacyFlatMagic, "5a42494e", "legacy --legacy must not switch to ZBIN");
  assert.ok(legacyFlatMagic === "5a504231" || legacyFlatMagic === "5a4e4231", `legacy magic changed: ${legacyFlatMagic}`);
  run(obrc, ["main.obr", "--legacy", "-slot", "2", "-o", "legacy-slot2.bin"]);
  assert.notEqual(readBytes("legacy-slot2.bin").subarray(0, 4).toString("hex"), "5a42494e");
  const legacyBad = run(obrc, ["main.obr", "--legacy", "-pie", "-slot", "2", "-o", "legacy-bad.bin"], 1);
  assert.match(legacyBad.stderr, /-slot/);
  assert.equal(fs.existsSync(path.join(work, "legacy-bad.bin")), false);

  console.log(
    "w46-c1flat: ZBIN obrc/obrld accept -flat and nonzero -slot compatibility flags " +
      "(byte-identical relocated layout, default ZBIN), reject slot 16, and preserve --legacy rules",
  );
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
