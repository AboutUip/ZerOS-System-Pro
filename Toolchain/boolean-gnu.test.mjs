import assert from "node:assert/strict";
import { suite, compare } from "./gnu-suite.mjs";

const normalCases = [];
const add = (name, args, options = {}) => normalCases.push({ name, args, ...options });

/* 无参数、普通操作数、空串、单独的 - 与 --。 */
add("no-args", []);
add("operand", ["x"]);
add("operands", ["x", "y"]);
add("operand-empty", [""]);
add("operand-dash", ["-"]);
add("operand-ddash", ["--"]);

/* 短选项、长选项、未知/前缀/带值/多横线：全部应被静默忽略。 */
add("short-h", ["-h"]);
add("short-cluster", ["-abc"]);
add("long-unknown", ["--bogus"]);
add("long-prefix", ["--ver"]);
add("long-help-equals", ["--help=x"]);
add("long-version-equals", ["--version=x"]);
add("long-three-dashes", ["---"]);
add("long-empty", ["--="]);

/* 唯一的 --help / --version 与它们前后夹带其他词的情形。 */
add("help", ["--help"]);
add("version", ["--version"]);
add("help-extra-operand", ["--help", "x"]);
add("help-then-version", ["--help", "--version"]);
add("version-extra-operand", ["--version", "x"]);
add("operand-then-help", ["x", "--help"]);
add("unknown-then-help", ["-x", "--help"]);
add("ddash-then-help", ["--", "--help"]);
add("dash-then-help", ["-", "--help"]);
add("h-then-help", ["-h", "--help"]);
add("help-leading-space", [" --help"]);
add("help-trailing-space", ["--help "]);
add("help-extra-newline", ["--help\n"]);

/* argv[0]：帮助前两行与写错误前缀使用它；版本首行/文档链接固定正式名。 */
add("argv0-operand", ["x"], { argv0: "foo" });
add("argv0-help", ["--help"], { argv0: "foo" });
add("argv0-help-dir", ["--help"], { argv0: "dir/name" });
add("argv0-help-empty", ["--help"], { argv0: "" });
add("argv0-help-space", ["--help"], { argv0: "a b" });
add("argv0-help-unicode", ["--help"], { argv0: "\u540d\u5b57" });
add("argv0-version", ["--version"], { argv0: "foo" });
/* Windows 参考构建的 .exe 规则；Linux GNU 不去 .exe，所以只在 win32 对照。 */
add("argv0-exe-help", ["--help"], { argv0: "NAME.EXE", winReferenceOnly: true });
add("argv0-exe-version", ["--version"], { argv0: "NAME.EXE", winReferenceOnly: true });
add("argv0-exe-double", ["--help"], { argv0: "foo.exe.exe", winReferenceOnly: true });
add("argv0-exe-short", ["--help"], { argv0: ".exe", winReferenceOnly: true });

/* POSIXLY_CORRECT 设置与空值：GNU true/false 不读它，行为不变。 */
add("posix-help", ["--help"], { env: { POSIXLY_CORRECT: "1" } });
add("posix-empty-help", ["--help"], { env: { POSIXLY_CORRECT: "" } });
add("posix-version", ["--version"], { env: { POSIXLY_CORRECT: "1" } });
add("posix-unknown", ["-x"], { env: { POSIXLY_CORRECT: "1" } });
add("posix-empty-unknown", ["-x"], { env: { POSIXLY_CORRECT: "" } });
add("posix-operand", ["x"], { env: { POSIXLY_CORRECT: "1" } });
add("posix-ddash", ["--"], { env: { POSIXLY_CORRECT: "" } });

/* 写失败用例：GNU 侧关闭 stdout；宿主侧按 append（text 失败）或 flush 失败注入。 */
const failureCases = [];
const addFailure = (name, args, options = {}) => failureCases.push({ name, args, ...options });
addFailure("closed-plain", []);
addFailure("closed-operand", ["x"]);
addFailure("closed-help", ["--help"]);
addFailure("closed-version", ["--version"]);
addFailure("closed-help-argv0", ["--help"], { argv0: "foo" });
addFailure("closed-version-argv0", ["--version"], { argv0: "dir/name" });
addFailure("closed-help-exe-argv0", ["--help"], { argv0: "foo.exe", winReferenceOnly: true });
addFailure("closed-help-stderr-closed", ["--help"], { closeStderr: true });
addFailure("append-help", ["--help"], { hostMode: "append" });
addFailure("append-version", ["--version"], { hostMode: "append" });
addFailure("append-plain", [], { hostMode: "append" });

/* 6. 参考解析与宿主期望。 */
function stripExe(name) {
  if (name.length > 4 && name.slice(-4).toLowerCase() === ".exe") return name.slice(0, -4);
  return name;
}
function expectedStatus(command) {
  return command === "true" ? 0 : 1;
}
function writesText(args) {
  return args.length === 1 && (args[0] === "--help" || args[0] === "--version");
}

/* 宿主自检：不依赖 GNU 文案也能核对退出码、程序名、版本首行与静默性。 */
function assertHostBasics(command, testCase, actual) {
  const name = stripExe(testCase.argv0 ?? command);
  const label = `${command} ${testCase.name}`;
  assert.equal(actual.status, expectedStatus(command), `${label} 宿主退出码不符`);
  assert.equal(actual.stderr.length, 0, `${label} 宿主不应写 stderr`);
  if (testCase.args.length === 1 && testCase.args[0] === "--help") {
    const out = actual.stdout.toString("utf8");
    assert.ok(
      out.startsWith(`Usage: ${name} [ignored command line arguments]\n  or:  ${name} OPTION\n`),
      `${label} 宿主帮助开头不符：${JSON.stringify(out.slice(0, 120))}`,
    );
    const exitLine =
      command === "true"
        ? "Exit with a status code indicating success.\n"
        : "Exit with a status code indicating failure.\n";
    assert.ok(out.includes(exitLine), `${label} 宿主帮助退出说明不符`);
    assert.ok(out.endsWith(`or available locally via: info '(coreutils) ${command} invocation'\n`), `${label} 宿主帮助结尾不符`);
  } else if (testCase.args.length === 1 && testCase.args[0] === "--version") {
    assert.ok(
      actual.stdout.toString("utf8").startsWith(`${command} (GNU coreutils) 8.32\n`),
      `${label} 宿主版本开头不符`,
    );
  } else {
    assert.equal(actual.stdout.length, 0, `${label} 宿主应静默忽略参数`);
  }
}

/* 写失败时的宿主期望：有正文输出才报一次 write error，退出码按 GNU 语义。 */
function assertHostWriteBasics(command, testCase, actual) {
  const label = `${command} ${testCase.name}`;
  const writes = writesText(testCase.args);
  assert.equal(actual.status, writes ? 1 : expectedStatus(command), `${label} 宿主退出码不符`);
  assert.equal(actual.stdout.length, 0, `${label} 写失败时宿主不应留下 stdout`);
  if (writes && testCase.closeStderr !== true) {
    const name = stripExe(testCase.argv0 ?? command);
    assert.equal(
      actual.stderr.toString("utf8"),
      `${name}: write error\n`,
      `${label} 宿主写错误诊断不符`,
    );
  } else {
    assert.equal(actual.stderr.length, 0, `${label} 宿主不应留下 stderr`);
  }
}

for (const command of ["true", "false"]) {
  suite(command, [
    ...normalCases.map(item => ({ ...item, check(actual, expected, version) {
      assertHostBasics(command, item, actual);
      const help = writesText(item.args) && version !== "8.32" ? item.args[0].slice(2) : undefined;
      compare(actual, expected, { help, compareTree: true });
    } })),
    ...failureCases.map(item => ({ ...item, closedStdout: item.hostMode === "append",
      stdoutFailure: item.hostMode === "append" ? Infinity : 0, closedStderr: item.closeStderr,
      reference: { closedStdout: true },
      check(actual, expected) {
        assertHostWriteBasics(command, item, actual);
        compare(actual, expected, { diagnostic: "write", compareTree: true });
      },
    })),
  ], { files: { "keep/note": "fixture", "seed.bin": Buffer.from([0, 255]) } });
}
