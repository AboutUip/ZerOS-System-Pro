/**
 * Obr compiler product CLI / diagnostics / lint regression.
 *
 * Exercises the independent support/buffer layer on the real obrc binary:
 *   - standardized options, aliases, --option=value, "--", repeats/conflicts;
 *   - stdout/stderr/log-file isolation and buffered output on failures;
 *   - human/JSON diagnostics, stable codes, --explain, --list-rules;
 *   - progress/log JSONL schemas, --timings, --color, --quiet;
 *   - --lint/--check rules, exit codes, ZCP3 feature compatibility;
 *   - legacy options, old conflict messages and zdll stdout compatibility.
 *
 * Set OBRC to test a compiler binary from a specific worktree.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const suffix = process.platform === "win32" ? ".exe" : "";
const obrc = process.env.OBRC ?? path.join(repo, "Compiler/ObrCompiler", `obrc${suffix}`);
assert.ok(fs.existsSync(obrc), `obrc is missing at ${obrc}; build ObrCompiler first`);

fs.mkdirSync(path.join(repo, "dev", "tmp"), { recursive: true });
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "obr-compiler-cli-product-"));

function write(relative, text) {
  const file = path.join(work, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.from(text, "utf8"));
  return file;
}

function writeBytes(relative, bytes) {
  const file = path.join(work, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  return file;
}

function run(args, options = {}) {
  return spawnSync(obrc, args, {
    cwd: work,
    encoding: "utf8",
    windowsHide: true,
    timeout: 120000,
    ...options,
  });
}

function expectStatus(result, status, label) {
  assert.equal(
    result.status,
    status,
    `${label ?? "obrc"}: expected status ${status}, got ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
  return result;
}

function jsonLines(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
}

function parseDiagnosticDoc(result, expectedStatus, label) {
  expectStatus(result, expectedStatus, label);
  assert.equal(result.stdout, "", `${label}: stdout must stay clean`);
  const lines = result.stderr.split(/\r?\n/).filter((line) => line.length > 0);
  assert.equal(lines.length, 1, `${label}: JSON diagnostics must be one line/document: ${result.stderr}`);
  const doc = JSON.parse(lines[0]);
  assert.equal(doc.schema, "obr-diagnostics");
  assert.equal(doc.version, 1);
  assert.equal(doc.exit_code, expectedStatus);
  assert.equal(doc.success, expectedStatus === 0);
  assert.ok(doc.compiler && doc.compiler.name === "obrc" && typeof doc.compiler.version === "string");
  assert.ok(doc.backend === "zcp3" || doc.backend === "legacy");
  assert.ok(["compile", "object", "shared", "driver", "lint"].includes(doc.mode));
  assert.ok(Array.isArray(doc.diagnostics));
  return doc;
}

const simpleSource = "#VERSION 2\ndeRfun main(): int { return 0; }\n";
const goodLintSource = `#VERSION 2
deRfun main(): int {
  long value = 1L;
  if (value != 1L) return 1;
  return 0;
}
`;
const warningLintSource = `#VERSION 2
deRfun main(): int {
  long unused = 1L;
  const long Limit = 2L;
  long value = 3L;
  value = value;
  return 0;
  long dead = 4L;
}
`;
const badTypeSource = "#VERSION 2\ndeRfun main(): int { long x = \"no\"; return 0; }\n";
const badSyntaxSource = "#VERSION 2\ndeRfun main(): int {\n  return\n}\n";
const featureLintSource = `#VERSION 2
using F = float32;
using LD = long double;
using CD = complex[double];
using FM = fixed[16];
using VI = vector[int, 4];
using Tup = tuple[int, long];
using Maybe = Option[long];
using Res = Result[long, string];
namespace ns {
  using Inner = tuple[long, long];
  deRfun make(long a, long b): Inner { return (a, b); }
}
using namespace ns;
deRfun main(): int {
  F f = 1.0F32;
  LD d = 1.0LD;
  CD z = complex[double](1.0D, 2.0D);
  FM m = fixed[16](1.5D);
  VI v = vector[int, 4](1, 2, 3, 4);
  array[int, 2] ia;
  ia[0] = 1;
  ia[1] = 2;
  long x = 10L;
  span[long] s = span[long]((long)&x, 1L);
  int* p = &ia[0];
  int** pp = &p;
  Maybe o = Option[long]::Some(x);
  Res r = Result[long, string]::Ok(x);
  Tup t = (3, 4L);
  var (a, b) = t;
  var (c1, c2) = make(1L, 2L);
  closure(long):long cl = lambda(long n): long { return n + 1L; };
  if (f == 0.0F32 || d == 0.0LD || z.re == 0.0D || m.raw() == 0L) return 1;
  if (v[0] != 1 || ia[0] != 1 || s[0] != 10L) return 2;
  if (*p != 1 || **pp != 1) return 3;
  if (!o.isSome() || r.isErr()) return 4;
  if ((long)a + b + c1 + c2 != 10L) return 5;
  if (cl(x) != 11L) return 6;
  return 0;
}
`;

try {
  write("main.obr", simpleSource);
  write("-dash.obr", simpleSource);
  write("good.obr", goodLintSource);
  write("warn.obr", warningLintSource);
  write("bad-type.obr", badTypeSource);
  write("bad-syntax.obr", badSyntaxSource);
  write("features.obr", featureLintSource);
  write("inc1/pa.mr", "const long PA = 1L;\n");
  write("inc2/pb.mr", "const long PB = 2L;\n");
  write("multi-include.obr", "#VERSION 2\nimport pa;\nimport pb;\ndeRfun main(): int { return PA + PB == 3L ? 0 : 1; }\n");

  /* ---------------------------------------------------------------------- */
  /* 1. Version, help, capabilities, options catalogue and query modes.     */
  /* ---------------------------------------------------------------------- */
  {
    const version = expectStatus(run(["--version"]), 0, "--version");
    assert.equal(version.stderr, "");
    assert.match(version.stdout, /^obrc \d+\.\d+\.\d+/);
    assert.match(version.stdout, /backend: zcp3 \(default\), legacy/);
    assert.match(version.stdout, /protocol: ZBIN v1/);
    assert.match(version.stdout, /language-version: 1, 2/);
    assert.match(version.stdout, /diagnostics: human, json/);

    const help = expectStatus(run(["--help"]), 0, "--help");
    assert.equal(help.stderr, "");
    assert.match(help.stdout, /用法: obrc/);
    for (const text of ["--mode", "--backend", "--lint", "--diagnostic-format", "--print-options", "--version"]) {
      assert.ok(help.stdout.includes(text), `help mentions ${text}`);
    }

    const options = expectStatus(run(["--print-options"]), 0, "--print-options");
    assert.equal(options.stderr, "");
    const optionsDoc = JSON.parse(options.stdout);
    assert.equal(optionsDoc.schema, "obr-options");
    assert.equal(optionsDoc.version, 1);
    assert.deepEqual(optionsDoc.syntax.longOptionValueForms, ["--option value", "--option=value"]);
    assert.equal(optionsDoc.syntax.optionTerminator, "--");
    const byName = new Map(optionsDoc.options.map((item) => [item.name, item]));
    for (const required of [
      "--output", "--include", "--language-version", "--backend", "--mode", "--shared", "--driver",
      "--legacy", "--zbin", "--heap-bytes", "--guest-panic", "--bit-address-memory", "--slot",
      "--const-base", "--static-base", "--module-name", "--module-version", "--module-abi",
      "--public-header", "--lint", "--check", "--deny-warnings", "--diagnostic-format", "--color",
      "--quiet", "--verbose", "--log-level", "--progress", "--timings", "--log-file",
      "--print-options", "--capabilities", "--explain", "--list-rules", "--version", "--help",
    ]) {
      if (!byName.has(required)) {
        const alias = optionsDoc.options.find((item) => item.aliases.includes(required));
        assert.ok(alias, `--print-options lists ${required}`);
      }
    }
    assert.ok(byName.get("--output").aliases.includes("-o"));
    assert.ok(byName.get("--include").aliases.includes("-I"));
    assert.ok(byName.get("--language-version").aliases.includes("-version"));
    assert.deepEqual(byName.get("--backend").choices, ["auto", "zcp3", "legacy"]);
    assert.deepEqual(byName.get("--mode").choices, ["compile", "object", "shared", "driver", "lint"]);
    assert.ok(optionsDoc.exitCodes.some((item) => item.code === 0));
    assert.ok(optionsDoc.exitCodes.some((item) => item.code === 1));
    assert.ok(optionsDoc.exitCodes.some((item) => item.code === 2));

    const capabilities = expectStatus(run(["--capabilities"]), 0, "--capabilities");
    assert.equal(capabilities.stderr, "");
    const caps = JSON.parse(capabilities.stdout);
    assert.equal(caps.schema, "obr-capabilities");
    assert.equal(caps.version, 1);
    assert.deepEqual(caps.backends.map((item) => item.id), ["zcp3", "legacy"]);
    assert.equal(caps.backends[0].default, true);
    assert.deepEqual(caps.languageVersions, [1, 2]);
    assert.equal(caps.defaultLanguageVersion, 2);
    assert.equal(caps.protocols.zbinFormatVersion, 1);
    assert.equal(caps.protocols.zcp3InstructionBytes, 16);
    assert.equal(caps.diagnostics.schema, "obr-diagnostics");
    assert.equal(caps.diagnostics.version, 1);
    for (const code of ["CLI001", "CLI004", "FRONT001", "MOD001", "SEMA001", "IO001", "BACKEND001", "LINT001", "GEN001"]) {
      assert.ok(caps.diagnostics.codes.includes(code), `capabilities diagnostics.codes includes ${code}`);
    }
    assert.equal(caps.progress.schema, "obr-progress");
    assert.equal(caps.logging.schema, "obr-log");
    assert.equal(caps.timings.schema, "obr-timings");
    assert.deepEqual(caps.lint.rules.map((rule) => rule.code), ["LINT001", "LINT002", "LINT003", "LINT004"]);
    assert.ok(caps.modes.some((mode) => mode.id === "lint"));

    const rules = expectStatus(run(["--list-rules"]), 0, "--list-rules");
    assert.equal(rules.stderr, "");
    for (const code of ["LINT001", "LINT002", "LINT003", "LINT004"]) {
      assert.match(rules.stdout, new RegExp(`^${code}\\t`, "m"));
    }
    const rulesJson = expectStatus(run(["--list-rules", "--diagnostic-format=json"]), 0, "--list-rules json");
    assert.equal(rulesJson.stderr, "");
    const rulesDoc = JSON.parse(rulesJson.stdout);
    assert.equal(rulesDoc.schema, "obr-lint-rules");
    assert.equal(rulesDoc.rules.length, 4);
    assert.ok(rulesDoc.rules.every((rule) => rule.defaultEnabled === true && rule.doc.includes("Lint.md#")));

    const explain = expectStatus(run(["--explain", "SEMA001"]), 0, "--explain SEMA001");
    assert.equal(explain.stderr, "");
    assert.match(explain.stdout, /^SEMA001 /);
    assert.match(explain.stdout, /修复建议:/);
    assert.match(explain.stdout, /Diagnostics\.md#SEMA001/);
    const explainJson = expectStatus(
      run(["--explain", "lint001", "--diagnostic-format=json"]),
      0,
      "--explain LINT001 json",
    );
    assert.equal(explainJson.stderr, "");
    const explainDoc = JSON.parse(explainJson.stdout);
    assert.equal(explainDoc.schema, "obr-explain");
    assert.equal(explainDoc.code, "LINT001");
    assert.match(explainDoc.doc, /Lint\.md#LINT001/);
    assert.ok(explainDoc.fix.length > 0 && explainDoc.example.length > 0);

    const unknownExplain = expectStatus(run(["--explain", "NOPE999"]), 2, "--explain unknown");
    assert.equal(unknownExplain.stdout, "");
    assert.match(unknownExplain.stderr, /CLI006/);
    const queryConflict = expectStatus(run(["--version", "--help"]), 2, "query conflict");
    assert.equal(queryConflict.stdout, "");
    assert.match(queryConflict.stderr, /CLI004/);
  }

  /* ---------------------------------------------------------------------- */
  /* 2. Standardized CLI parsing, aliases, repeats, --, conflicts.          */
  /* ---------------------------------------------------------------------- */
  {
    const repeated = expectStatus(
      run(["main.obr", "--output=first.zbin", "--output", "second.zbin"]),
      0,
      "repeated output",
    );
    assert.equal(repeated.stdout, "");
    assert.equal(repeated.stderr, "");
    assert.equal(fs.existsSync(path.join(work, "first.zbin")), false, "scalar last-wins: first output absent");
    assert.equal(fs.readFileSync(path.join(work, "second.zbin")).subarray(0, 4).toString("latin1"), "ZBIN");

    const objectMode = expectStatus(
      run(["main.obr", "--mode=object", "--output=main-object.zlo"]),
      0,
      "mode object",
    );
    assert.equal(objectMode.stdout, "");
    assert.equal(fs.readFileSync(path.join(work, "main-object.zlo")).subarray(0, 4).toString("latin1"), "ZBIN");

    const repeatedMode = expectStatus(
      run(["--mode=compile", "--mode=object", "main.obr", "--output=main-object2.zlo"]),
      0,
      "repeated mode last-wins",
    );
    assert.equal(repeatedMode.stderr, "");
    assert.ok(fs.existsSync(path.join(work, "main-object2.zlo")));

    const includes = expectStatus(
      run(["multi-include.obr", "-I", "inc1", "--include", "inc2", "-o", "includes.zbin"]),
      0,
      "repeated includes",
    );
    assert.equal(includes.stderr, "");

    expectStatus(run(["main.obr", "--backend=zcp3", "--language-version=2", "--output=eq.zbin"]), 0, "long=value");
    expectStatus(
      run(["main.obr", "--heap-bytes=2097152", "--bit-address-memory", "--guest-panic", "-o", "flags.zbin"]),
      0,
      "long flags and values",
    );
    expectStatus(run(["-q", "--progress=never", "main.obr", "-o", "quietflag.zbin"]), 0, "quiet alias");

    const dash = expectStatus(run(["-o", "dash.zbin", "--", "-dash.obr"]), 0, "-- terminator");
    assert.equal(dash.stderr, "");
    assert.equal(fs.readFileSync(path.join(work, "dash.zbin")).subarray(0, 4).toString("latin1"), "ZBIN");

    const unknown = expectStatus(run(["main.obr", "--bogus"]), 2, "unknown option");
    assert.equal(unknown.stdout, "");
    assert.match(unknown.stderr, /CLI001/);
    assert.match(unknown.stderr, /--bogus/);
    const unknownJson = parseDiagnosticDoc(
      run(["--diagnostic-format=json", "main.obr", "--bogus"]),
      2,
      "unknown option json",
    );
    assert.equal(unknownJson.diagnostics[0].code, "CLI001");
    assert.equal(unknownJson.diagnostics[0].stage, "cli");

    const missing = expectStatus(run(["main.obr", "--output"]), 2, "missing value");
    assert.equal(missing.stdout, "");
    assert.match(missing.stderr, /CLI002/);
    const missingExplain = expectStatus(run(["--explain"]), 2, "missing explain value");
    assert.match(missingExplain.stderr, /CLI002/);

    const invalid = expectStatus(run(["main.obr", "--backend=other", "-o", "badflag.zbin"]), 2, "invalid choice");
    assert.equal(invalid.stdout, "");
    assert.match(invalid.stderr, /CLI003/);
    const invalidInline = expectStatus(run(["main.obr", "--lint=yes"]), 2, "flag with inline value");
    assert.match(invalidInline.stderr, /CLI003/);

    const conflict = expectStatus(run(["--mode=lint", "main.obr", "-o", "lint-out.zbin"]), 2, "lint output conflict");
    assert.equal(conflict.stdout, "");
    assert.match(conflict.stderr, /CLI004/);
    assert.equal(fs.existsSync(path.join(work, "lint-out.zbin")), false);
    const modeConflict = expectStatus(run(["--mode=object", "-shared", "main.obr", "-o", "x"]), 2, "mode conflict");
    assert.match(modeConflict.stderr, /CLI004/);

    /* Legacy conflict text + exit code 1 must remain unchanged. */
    const legacyConflict = expectStatus(run(["main.obr", "--legacy", "-zbin", "-o", "conflict.zbin"]), 1, "legacy conflict");
    assert.equal(legacyConflict.stdout, "");
    assert.match(legacyConflict.stderr, /-legacy\/--legacy 不能与 -zbin\/-zcp3 同时使用/);
    assert.equal(fs.existsSync(path.join(work, "conflict.zbin")), false);

    const legacySlot = expectStatus(run(["main.obr", "-slot", "16", "-o", "slot.zbin"]), 1, "legacy slot validation");
    assert.match(legacySlot.stderr, /-slot/);
    const legacySlotJson = parseDiagnosticDoc(
      run(["main.obr", "-slot", "16", "--diagnostic-format=json", "-o", "slot2.zbin"]),
      1,
      "legacy slot json",
    );
    assert.equal(legacySlotJson.diagnostics[0].code, "CLI003");

    /* Legacy backend options still work and still emit .zap. */
    const legacy = expectStatus(
      run(["main.obr", "--legacy", "-zap", "-slot", "0", "-o", "legacy-out"]),
      0,
      "legacy compile",
    );
    assert.equal(legacy.stdout, "");
    assert.equal(legacy.stderr, "");
    const legacyBytes = fs.readFileSync(path.join(work, "legacy-out"));
    assert.notEqual(legacyBytes.subarray(0, 4).toString("latin1"), "ZBIN");
    assert.ok(fs.existsSync(path.join(work, "legacy-out.zap")), "legacy -zap writes text sidecar");
    expectStatus(
      run(["main.obr", "--legacy", "-no-block-lower", "-o", "legacy-scalar"]),
      0,
      "legacy -no-block-lower compatibility",
    );
    const legacyBackend = expectStatus(
      run(["main.obr", "--backend=legacy", "-o", "legacy-backend-out"]),
      0,
      "--backend=legacy alias",
    );
    assert.equal(legacyBackend.stderr, "");
    assert.notEqual(
      fs.readFileSync(path.join(work, "legacy-backend-out")).subarray(0, 4).toString("latin1"),
      "ZBIN",
    );
    const legacySourceObject = expectStatus(
      run(["main.obr", "--legacy", "-c", "-S", "-o", "legacy-src.zlo"]),
      0,
      "legacy -c -S compatibility",
    );
    assert.equal(legacySourceObject.stderr, "");
    assert.equal(fs.readFileSync(path.join(work, "legacy-src.zlo")).subarray(0, 4).toString("latin1"), "ZLO1");

    /* Legacy manifest zdll stdout contract is unchanged. */
    write("zdllmod/zdllmod.mr", "const long ZDLL_VALUE = 7L;\n");
    write("zdllmod/zdllmod.manifest", "module zdllmod\nzdll libx.zdll\n");
    write("use-zdll.obr", "#VERSION 2\nimport zdllmod;\ndeRfun main(): int { return ZDLL_VALUE == 7L ? 0 : 1; }\n");
    const zdll = expectStatus(
      run(["use-zdll.obr", "-I", "zdllmod", "-o", "use-zdll.zbin"]),
      0,
      "zdll stdout compatibility",
    );
    assert.match(zdll.stdout, /^zdll zdllmod libx\.zdll$/m);
    assert.equal(zdll.stderr, "");
  }

  /* ---------------------------------------------------------------------- */
  /* 3. Output isolation, progress/log JSONL, timings, log-file, color.     */
  /* ---------------------------------------------------------------------- */
  {
    const normal = expectStatus(run(["main.obr", "-o", "silent.zbin"]), 0, "default silent success");
    assert.equal(normal.stdout, "");
    assert.equal(normal.stderr, "");

    const events = expectStatus(
      run(["main.obr", "--progress=json", "--timings", "--log-level=debug", "-o", "events.zbin"]),
      0,
      "progress/log/timings",
    );
    assert.equal(events.stdout, "", "progress/log/timings never touch stdout");
    const lines = jsonLines(events.stderr);
    assert.ok(lines.length > 0);
    const progress = lines.filter((item) => item.schema === "obr-progress");
    const logs = lines.filter((item) => item.schema === "obr-log");
    const timings = lines.filter((item) => item.schema === "obr-timings");
    assert.ok(progress.length >= 12, "start+end events for parse/resolve/sema/lower/emit/validate");
    for (const event of progress) {
      assert.equal(event.version, 1);
      assert.equal(event.event, "stage");
      assert.ok(["parse", "resolve", "sema", "lower", "emit", "validate"].includes(event.stage));
      assert.ok(["start", "ok", "failed"].includes(event.status));
      assert.equal(typeof event.elapsed_ms, "number");
      assert.ok(event.elapsed_ms >= 0);
    }
    const endedStages = progress.filter((item) => item.status === "ok").map((item) => item.stage);
    for (const stage of ["parse", "resolve", "sema", "lower", "emit", "validate"]) {
      assert.ok(endedStages.includes(stage), `progress includes stage ${stage}`);
    }
    assert.ok(logs.length >= 2, "log-level=debug emits logs");
    for (const entry of logs) {
      assert.equal(entry.version, 1);
      assert.ok(["error", "warn", "info", "debug", "trace"].includes(entry.level));
      assert.equal(typeof entry.message, "string");
    }
    assert.ok(logs.some((entry) => entry.level === "info"), "info log present");
    assert.ok(logs.some((entry) => entry.level === "debug"), "debug log present");
    assert.equal(timings.length, 1);
    assert.equal(timings[0].version, 1);
    assert.equal(typeof timings[0].total_ms, "number");
    assert.ok(timings[0].stages.length >= 6);
    for (const stage of timings[0].stages) {
      assert.ok(["parse", "resolve", "sema", "lower", "emit", "validate"].includes(stage.stage));
      assert.equal(stage.status, "ok");
      assert.equal(typeof stage.elapsed_ms, "number");
    }

    const failedEvents = run([
      "bad-type.obr", "--progress=json", "--diagnostic-format=json", "-o", "bad-type.zbin",
    ]);
    assert.equal(failedEvents.status, 1);
    assert.equal(failedEvents.stdout, "");
    const failedLines = jsonLines(failedEvents.stderr);
    const failedProgress = failedLines.filter((item) => item.schema === "obr-progress");
    assert.ok(failedProgress.some((item) => item.stage === "sema" && item.status === "failed"));
    const failedDoc = failedLines[failedLines.length - 1];
    assert.equal(failedDoc.schema, "obr-diagnostics");
    assert.equal(failedDoc.success, false);
    assert.equal(failedDoc.exit_code, 1);
    assert.equal(failedDoc.diagnostics[0].code, "SEMA001");

    const plain = expectStatus(run(["main.obr", "--progress=plain", "-o", "plain.zbin"]), 0, "plain progress");
    assert.equal(plain.stdout, "");
    assert.match(plain.stderr, /\[obrc\] parse: start/);
    assert.match(plain.stderr, /\[obrc\] validate: ok/);

    const quiet = expectStatus(
      run(["main.obr", "--quiet", "--progress=always", "--log-level=debug", "-o", "quiet.zbin"]),
      0,
      "quiet suppresses logs/progress",
    );
    assert.equal(quiet.stdout, "");
    assert.equal(quiet.stderr, "");

    const errorLogOnly = expectStatus(
      run(["main.obr", "--progress=never", "--log-level=error", "-o", "errorlog.zbin"]),
      0,
      "log-level=error is silent on success",
    );
    assert.equal(errorLogOnly.stdout, "");
    assert.equal(errorLogOnly.stderr, "");

    /* With JSON diagnostics, explicitly enabled logs remain JSONL before the
       single obr-diagnostics document. */
    const jsonWithLogs = expectStatus(
      run(["main.obr", "--diagnostic-format=json", "--log-level=info", "-o", "jsonlogs.zbin"]),
      0,
      "JSON diagnostics + info logs",
    );
    assert.equal(jsonWithLogs.stdout, "");
    const jsonLogLines = jsonLines(jsonWithLogs.stderr);
    assert.ok(jsonLogLines.some((item) => item.schema === "obr-log" && item.level === "info"));
    assert.equal(jsonLogLines.at(-1).schema, "obr-diagnostics");
    assert.equal(jsonLogLines.at(-1).success, true);

    const humanTimings = expectStatus(run(["main.obr", "--timings", "-o", "timings.zbin"]), 0, "timings human");
    assert.equal(humanTimings.stdout, "");
    const humanTimingLines = humanTimings.stderr.split(/\r?\n/).filter((line) => line.length > 0);
    assert.equal(humanTimingLines.length, 1);
    const humanTimingDoc = JSON.parse(humanTimingLines[0]);
    assert.equal(humanTimingDoc.schema, "obr-timings");
    assert.ok(humanTimingDoc.stages.length >= 6);

    const jsonTimings = parseDiagnosticDoc(
      run(["main.obr", "--diagnostic-format=json", "--timings", "-o", "timings2.zbin"]),
      0,
      "timings embedded in JSON diagnostics",
    );
    assert.equal(jsonTimings.timings.schema, "obr-timings");
    assert.ok(jsonTimings.timings.stages.length >= 6);

    const logFile = expectStatus(
      run([
        "main.obr", "--progress=json", "--log-level=info", "--log-file", "events.log",
        "-o", "logfile.zbin",
      ]),
      0,
      "log-file routing",
    );
    assert.equal(logFile.stdout, "");
    assert.equal(logFile.stderr, "");
    const fileLines = jsonLines(fs.readFileSync(path.join(work, "events.log"), "utf8"));
    assert.ok(fileLines.length > 0);
    assert.ok(fileLines.every((item) => item.schema === "obr-progress" || item.schema === "obr-log"));

    const colorAlways = expectStatus(
      run(["--color=always", "--bogus"]),
      2,
      "color always",
    );
    assert.match(colorAlways.stderr, /\x1b\[/);
    const colorNever = expectStatus(run(["--color=never", "--bogus"]), 2, "color never");
    assert.doesNotMatch(colorNever.stderr, /\x1b\[/);
    const colorJson = run(["--color=always", "--diagnostic-format=json", "--bogus"]);
    assert.equal(colorJson.status, 2);
    assert.doesNotMatch(colorJson.stderr, /\x1b\[/);
    assert.equal(JSON.parse(colorJson.stderr).diagnostics[0].code, "CLI001");
  }

  /* ---------------------------------------------------------------------- */
  /* 4. Structured diagnostics and real error codes.                        */
  /* ---------------------------------------------------------------------- */
  {
    const okDoc = parseDiagnosticDoc(
      run(["main.obr", "--diagnostic-format=json", "-o", "json-ok.zbin"]),
      0,
      "json diagnostic success",
    );
    assert.equal(okDoc.diagnostics.length, 0);
    assert.equal(okDoc.backend, "zcp3");
    assert.equal(okDoc.mode, "compile");
    assert.equal(Object.hasOwn(okDoc, "timings"), false);

    const semaDoc = parseDiagnosticDoc(
      run(["bad-type.obr", "--diagnostic-format=json", "-o", "bad-type.zbin"]),
      1,
      "json diagnostic sema error",
    );
    assert.equal(semaDoc.diagnostics.length, 1);
    const sema = semaDoc.diagnostics[0];
    assert.equal(sema.schema, "obr-diagnostic");
    assert.equal(sema.version, 1);
    assert.equal(sema.code, "SEMA001");
    assert.equal(sema.severity, "error");
    assert.equal(sema.stage, "sema");
    assert.equal(typeof sema.message, "string");
    assert.ok(sema.file && sema.file.endsWith("bad-type.obr"));
    assert.equal(sema.line, 2);
    assert.equal(sema.column, null);
    assert.equal(sema.endLine, null);
    assert.equal(sema.endColumn, null);
    assert.deepEqual(sema.notes, []);
    assert.equal(typeof sema.help, "string");
    assert.match(sema.doc, /Diagnostics\.md#SEMA001/);
    assert.equal(fs.existsSync(path.join(work, "bad-type.zbin")), false, "failed compile writes no output");
    const semaExplain = JSON.parse(expectStatus(run(["--explain", sema.code, "--diagnostic-format=json"]), 0, "explain real code").stdout);
    assert.equal(semaExplain.code, "SEMA001");

    const parseDoc = parseDiagnosticDoc(
      run(["bad-syntax.obr", "--diagnostic-format=json", "-o", "bad-syntax.zbin"]),
      1,
      "json diagnostic parse error",
    );
    assert.equal(parseDoc.diagnostics[0].code, "FRONT001");
    assert.equal(parseDoc.diagnostics[0].stage, "parse");
    assert.ok(parseDoc.diagnostics[0].file && parseDoc.diagnostics[0].file.endsWith("bad-syntax.obr"));

    const ioDoc = parseDiagnosticDoc(
      run(["missing-file.obr", "--diagnostic-format=json", "-o", "missing.zbin"]),
      1,
      "json diagnostic IO error",
    );
    assert.equal(ioDoc.diagnostics[0].code, "IO001");
    assert.equal(ioDoc.diagnostics[0].file, null);
    assert.equal(typeof ioDoc.diagnostics[0].help, "string");
    const ioExplain = JSON.parse(expectStatus(run(["--explain", ioDoc.diagnostics[0].code, "--diagnostic-format=json"]), 0, "explain IO code").stdout);
    assert.equal(ioExplain.code, "IO001");
  }

  /* ---------------------------------------------------------------------- */
  /* 5. Lint mode: rules, exit codes, JSON output, ZCP3 feature support.    */
  /* ---------------------------------------------------------------------- */
  {
    const clean = expectStatus(run(["--lint", "good.obr"]), 0, "lint clean");
    assert.equal(clean.stdout, "");
    assert.equal(clean.stderr, "");
    const cleanCheck = expectStatus(run(["--check", "good.obr"]), 0, "--check alias");
    assert.equal(cleanCheck.stderr, "");
    const cleanMode = expectStatus(run(["--mode=lint", "good.obr"]), 0, "--mode=lint");
    assert.equal(cleanMode.stderr, "");
    const cleanProgress = expectStatus(
      run(["good.obr", "--lint", "--progress=json"]),
      0,
      "lint progress stages",
    );
    const lintProgress = jsonLines(cleanProgress.stderr).filter((item) => item.schema === "obr-progress");
    const lintEnded = lintProgress.filter((item) => item.status === "ok").map((item) => item.stage);
    assert.deepEqual(lintEnded, ["parse", "resolve", "lint", "sema"]);
    assert.equal(cleanProgress.stdout, "");

    const warn = expectStatus(run(["--lint", "warn.obr"]), 0, "lint warnings do not fail");
    assert.equal(warn.stdout, "");
    for (const code of ["LINT001", "LINT002", "LINT003", "LINT004"]) {
      assert.match(warn.stderr, new RegExp(`warning\\[${code}\\]`));
    }
    assert.match(warn.stderr, /warn\.obr:\d+/);
    const denied = expectStatus(run(["--lint", "warn.obr", "--deny-warnings"]), 1, "lint deny warnings");
    assert.equal(denied.stdout, "");
    assert.match(denied.stderr, /warning\[LINT001\]/);
    const deniedAlias = expectStatus(run(["--check", "warn.obr", "-Werror"]), 1, "lint -Werror alias");
    assert.match(deniedAlias.stderr, /LINT002/);

    const warnDoc = parseDiagnosticDoc(
      run(["warn.obr", "--lint", "--diagnostic-format=json"]),
      0,
      "lint json warnings",
    );
    assert.equal(warnDoc.mode, "lint");
    assert.equal(warnDoc.success, true);
    const codes = new Set(warnDoc.diagnostics.map((item) => item.code));
    assert.deepEqual([...codes].sort(), ["LINT001", "LINT002", "LINT003", "LINT004"]);
    for (const item of warnDoc.diagnostics) {
      assert.equal(item.severity, "warning");
      assert.equal(item.stage, "lint");
      assert.ok(item.file && item.file.endsWith("warn.obr"));
      assert.equal(typeof item.line, "number");
      assert.equal(item.column, null);
      assert.equal(item.endLine, null);
      assert.equal(item.endColumn, null);
      assert.ok(Array.isArray(item.notes));
      assert.equal(typeof item.help, "string");
      assert.match(item.doc, /Lint\.md#LINT00[1-4]/);
    }
    const deniedDoc = parseDiagnosticDoc(
      run(["--lint", "warn.obr", "--deny-warnings", "--diagnostic-format=json"]),
      1,
      "lint deny warnings json",
    );
    assert.equal(deniedDoc.success, false);
    assert.equal(deniedDoc.exit_code, 1);
    assert.ok(deniedDoc.diagnostics.every((item) => item.severity === "warning"));

    const lintError = parseDiagnosticDoc(
      run(["--lint", "bad-type.obr", "--diagnostic-format=json"]),
      1,
      "lint sema error",
    );
    assert.equal(lintError.diagnostics.at(-1).severity, "error");
    assert.equal(lintError.diagnostics.at(-1).code, "SEMA001");

    write("warn-color.obr", warningLintSource);
    const lintColor = expectStatus(run(["warn-color.obr", "--lint", "--color=always"]), 0, "lint color always");
    assert.match(lintColor.stderr, /\x1b\[/);
    const lintNoColor = expectStatus(run(["warn-color.obr", "--lint", "--color=never"]), 0, "lint color never");
    assert.doesNotMatch(lintNoColor.stderr, /\x1b\[/);

    /* All listed ZCP3 features lint cleanly (no errors, no false warnings). */
    const featureDoc = parseDiagnosticDoc(
      run(["features.obr", "--lint", "--diagnostic-format=json"]),
      0,
      "lint all ZCP3 features",
    );
    assert.equal(featureDoc.mode, "lint");
    assert.equal(featureDoc.diagnostics.length, 0);

    /* ZCP3 feature fixtures must lint without errors (warnings do not block). */
    const libDir = path.join(repo, "Compiler/ObrCompiler/lib");
    const testsDir = path.join(repo, "Compiler/ObrCompiler/tests");
    const fixtures = [
      ["zcp3-w43-lang.obr", ["-I", libDir]],
      ["zcp3-full.obr", ["-I", libDir, "-I", path.join(repo, "ZerOS-PRO/Hardware/Memory"), "-I", path.join(repo, "ZerOS-PRO/Hardware/Motherboard")]],
      ["closures.obr", ["-I", libDir]],
      ["zcp3-w35.obr", ["-I", libDir, "-I", path.join(repo, "ZerOS-PRO/Hardware/Memory")]],
    ];
    for (const [fixture, args] of fixtures) {
      const result = run(["--lint", path.join(testsDir, fixture), ...args, "--diagnostic-format=json"]);
      const doc = parseDiagnosticDoc(result, 0, `lint ZCP3 fixture ${fixture}`);
      assert.equal(doc.mode, "lint");
      assert.ok(doc.diagnostics.every((item) => item.severity === "warning"), `${fixture} has no lint errors`);
    }

    /* Legacy gate still applies when explicitly requested for lint. */
    const legacyLint = run([
      "--lint", "--legacy", path.join(testsDir, "zcp3-w43-lang.obr"), "-I", libDir,
      "--diagnostic-format=json",
    ]);
    assert.equal(legacyLint.status, 1);
    assert.equal(legacyLint.stdout, "");
    const legacyDoc = JSON.parse(legacyLint.stderr);
    assert.ok(legacyDoc.diagnostics.some((item) => item.severity === "error"));
  }

  console.log("obr-compiler-cli-product: CLI/product support, diagnostics, progress/log/timings, lint, legacy compatibility ok");
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
