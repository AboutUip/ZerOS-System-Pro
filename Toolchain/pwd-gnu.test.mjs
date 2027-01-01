import assert from "node:assert/strict";
import { suite, fixture } from "./gnu-suite.mjs";
import { wireStatus } from "./gnu-vfs.mjs";

const SEGMENT = "x".repeat(240);
const DEEP_DEPTH = 34;
const cases = [];
const add = (name, args, options = {}) =>
  cases.push({ name, args, cwd: "", fixture: [], env: {}, ...options });

const baseFixture = [
  { dir: "sub" },
  { dir: ".hidden" },
  { dir: "other" },
  { file: "file", body: "x" },
];
const slashPwd = { PWD: "{SB}/sub/" };

/* 5.1 基本物理/逻辑路径与 PWD 文字/stat 校验。 */
add("default-no-pwd", [], { cwd: "sub", fixture: baseFixture });
add("default-valid-pwd", [], { cwd: "sub", fixture: baseFixture, env: { PWD: "{SB}/sub" } });
add("P-valid-pwd", ["-P"], { cwd: "sub", fixture: baseFixture, env: { PWD: "{SB}/sub/" } });
add("L-valid-pwd", ["-L"], { cwd: "sub", fixture: baseFixture, env: { PWD: "{SB}/sub" } });
add("L-pwd-trailing", ["-L"], { cwd: "sub", fixture: baseFixture, env: { PWD: "{SB}/sub/" } });
add("L-pwd-double-trailing", ["-L"], { cwd: "sub", fixture: baseFixture, env: { PWD: "{SB}/sub//" } });
add("L-pwd-internal-double", ["-L"], { cwd: "sub", fixture: baseFixture, env: { PWD: "{SB}//sub" } });
add("L-pwd-dot", ["-L"], { cwd: "sub", fixture: baseFixture, env: { PWD: "{SB}/sub/." } });
add("L-pwd-dotdot", ["-L"], { cwd: "sub", fixture: baseFixture, env: { PWD: "{SB}/other/../sub" } });
add("L-pwd-dot-slash", ["-L"], { cwd: "sub", fixture: baseFixture, env: { PWD: "{SB}/sub/./" } });
add("L-pwd-dotdot-slash", ["-L"], { cwd: "sub", fixture: baseFixture, env: { PWD: "{SB}/sub/../sub" } });
add("L-pwd-parent", ["-L"], { cwd: "sub", fixture: baseFixture, env: { PWD: "{SB}" } });
add("L-pwd-file", ["-L"], { cwd: "sub", fixture: baseFixture, env: { PWD: "{SB}/file" } });
add("L-pwd-missing", ["-L"], { cwd: "sub", fixture: baseFixture, env: { PWD: "{SB}/nope" } });
add("L-pwd-relative", ["-L"], { cwd: "sub", fixture: baseFixture, env: { PWD: "sub" } });
add("L-pwd-dot-only", ["-L"], { cwd: "sub", fixture: baseFixture, env: { PWD: "." } });
add("L-pwd-dotdot-only", ["-L"], { cwd: "sub", fixture: baseFixture, env: { PWD: ".." } });
add("L-pwd-empty", ["-L"], { cwd: "sub", fixture: baseFixture, env: { PWD: "" } });
add("L-no-pwd", ["-L"], { cwd: "sub", fixture: baseFixture });
add("L-pwd-dotname", ["-L"], { cwd: ".hidden", fixture: baseFixture, env: { PWD: "{SB}/.hidden" } });
add("L-pwd-dotname-trailing", ["-L"], { cwd: ".hidden", fixture: baseFixture, env: { PWD: "{SB}/.hidden/" } });
add("L-pwd-symlink", ["-L"], {
  cwd: "sub",
  fixture: [...baseFixture, { link: "link", target: "sub" }],
  env: { PWD: "{SB}/link" },
});
add("P-ignores-pwd-symlink", ["-P"], {
  cwd: "sub",
  fixture: [...baseFixture, { link: "link", target: "sub" }],
  env: { PWD: "{SB}/link" },
});

/* 5.2 默认 -P、POSIXLY_CORRECT、选项顺序与长前缀。 */
add("default-no-posix", [], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("default-posix-1", [], { cwd: "sub", fixture: baseFixture, env: { ...slashPwd, POSIXLY_CORRECT: "1" } });
add("default-posix-empty", [], { cwd: "sub", fixture: baseFixture, env: { ...slashPwd, POSIXLY_CORRECT: "" } });
add("L-explicit", ["-L"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("P-explicit", ["-P"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("cluster-LP", ["-LP"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("cluster-PL", ["-PL"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("order-L-P", ["-L", "-P"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("order-P-L", ["-P", "-L"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("long-logical", ["--logical"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("long-physical", ["--physical"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("long-prefix-l", ["--l"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("long-prefix-logi", ["--logi"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("long-prefix-p", ["--p"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("long-prefix-phys", ["--phys"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("long-order-logical-physical", ["--logical", "--physical"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("long-order-physical-logical", ["--physical", "--logical"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("cluster-many", ["-LPLPLP"], { cwd: "sub", fixture: baseFixture, env: slashPwd });

/* 5.3 选项置换、POSIX 停止、-- 与多余操作数。 */
add("operand-then-P", ["foo", "-P"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("operand-then-P-posix", ["foo", "-P"], { cwd: "sub", fixture: baseFixture, env: { ...slashPwd, POSIXLY_CORRECT: "1" } });
add("operand-then-help", ["foo", "--help"], { cwd: "sub", fixture: baseFixture, env: slashPwd, text: true });
add("operand-then-help-posix", ["foo", "--help"], { cwd: "sub", fixture: baseFixture, env: { ...slashPwd, POSIXLY_CORRECT: "1" } });
add("operand-then-bad", ["foo", "--bogus"], { cwd: "sub", fixture: baseFixture, env: slashPwd, getoptError: true });
add("operand-then-bad-posix", ["foo", "--bogus"], { cwd: "sub", fixture: baseFixture, env: { ...slashPwd, POSIXLY_CORRECT: "1" } });
add("operand-before-ddash", ["foo", "--", "-P"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("operand-before-ddash-posix", ["foo", "--", "-P"], { cwd: "sub", fixture: baseFixture, env: { ...slashPwd, POSIXLY_CORRECT: "1" } });
add("ddash-option", ["--", "-P"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("ddash-option-posix", ["--", "-P"], { cwd: "sub", fixture: baseFixture, env: { ...slashPwd, POSIXLY_CORRECT: "1" } });
add("ddash-help", ["--", "--help"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("extra-one", ["foo"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("extra-two", ["foo", "bar"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("lone-dash", ["-"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("empty-operand", [""], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("extra-special", ["a b", "a'b", "a\nb"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("operand-then-L", ["foo", "-L"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("help-before-bad", ["--help", "--bogus"], { text: true });
add("bad-before-help", ["--bogus", "--help"], { getoptError: true });
add("version-before-help", ["--version", "--help"], { text: true });
add("help-before-version", ["--help", "--version"], { text: true });

/* 5.4 getopt 文案、前缀、等号与空名字。错误文案只在 Windows 参考构建逐字节比对。 */
add("bad-short-x", ["-x"], { getoptError: true });
add("bad-short-cluster", ["-Lx"], { getoptError: true });
add("bad-short-after-P", ["-Pq"], { getoptError: true });
add("bad-short-question", ["-?"], { getoptError: true });
add("bad-short-equals", ["-L=x"], { getoptError: true });
add("bad-short-lower", ["-l"], { getoptError: true });
add("bad-long", ["--bogus"], { getoptError: true });
add("bad-long-eq", ["--bogus=x"], { getoptError: true });
add("ambiguous-empty", ["--=x"], { getoptError: true });
add("ambiguous-empty2", ["--="], { getoptError: true });
add("noarg-value", ["--logical=1"], { getoptError: true });
add("noarg-value-empty", ["--logical="], { getoptError: true });
add("noarg-abbrev-value", ["--logi=1"], { getoptError: true });
add("noarg-help-value", ["--help=1"], { getoptError: true });
add("noarg-version-value", ["--version="], { getoptError: true });
add("three-dash", ["---"], { getoptError: true });
add("overlong-long", ["--logicals"], { getoptError: true });
add("long-help-dash", ["--help-"], { getoptError: true });
add("long-upper", ["--LOGICAL"], { getoptError: true });
add("long-space-value", ["--logical", "x"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("long-space-equals", ["--logical", "="], { cwd: "sub", fixture: baseFixture, env: slashPwd });

/* 参考构建特有：短选项粘连里的 '-' 转成长选项。非 Windows 只断言宿主期望。 */
add("cluster-dash-help", ["-L-help"], { referenceBuildOnly: true, hostShape: "help", hostUsage: "pwd" });
add("cluster-dash-h", ["-L-h"], { referenceBuildOnly: true, hostShape: "help", hostUsage: "pwd" });
add("cluster-dash-bogus", ["-L-bogus"], {
  referenceBuildOnly: true,
  hostExpected: { status: 1, stdout: "", stderr: "pwd: unknown option -- bogus\nTry 'pwd --help' for more information.\n" },
});
add("cluster-dashdash", ["-L--"], {
  referenceBuildOnly: true,
  hostExpected: { status: 1, stdout: "", stderr: "pwd: unknown option -- -\nTry 'pwd --help' for more information.\n" },
});
add("cluster-dash-help2", ["-L--help"], {
  referenceBuildOnly: true,
  hostExpected: { status: 1, stdout: "", stderr: "pwd: unknown option -- -help\nTry 'pwd --help' for more information.\n" },
});
add("cluster-dash-logical", ["-L-logical"], {
  referenceBuildOnly: true,
  cwd: "sub",
  fixture: baseFixture,
  env: slashPwd,
  hostExpected: { status: 0, stdout: "/sub/\n", stderr: "" },
});
add("cluster-dash-physical", ["-L-physical"], {
  referenceBuildOnly: true,
  cwd: "sub",
  fixture: baseFixture,
  env: slashPwd,
  hostExpected: { status: 0, stdout: "/sub\n", stderr: "" },
});
add("cluster-dash-version", ["-L-version"], { referenceBuildOnly: true, hostShape: "version" });
add("cluster-long-abbrev-eq", ["-L-logi=1"], {
  referenceBuildOnly: true,
  hostExpected: { status: 1, stdout: "", stderr: "pwd: option doesn't take an argument -- logi\nTry 'pwd --help' for more information.\n" },
});
add("cluster-long-empty-eq", ["-L-=x"], {
  referenceBuildOnly: true,
  hostExpected: { status: 1, stdout: "", stderr: "pwd: ambiguous option -- \nTry 'pwd --help' for more information.\n" },
});

/* 5.5 帮助、版本与 argv[0]。 */
add("help", ["--help"], { text: true });
add("version", ["--version"], { text: true });
add("help-prefix-h", ["--h"], { text: true });
add("help-prefix-he", ["--he"], { text: true });
add("version-prefix-v", ["--v"], { text: true });
add("version-prefix-versi", ["--versi"], { text: true });
add("help-with-operand", ["--help", "foo"], { text: true });
add("version-with-operand", ["--version", "foo"], { text: true });
add("argv0-help-foo", ["--help"], { argv0: "foo", text: true });
add("argv0-help-dir", ["--help"], { argv0: "dir/foo", text: true });
add("argv0-help-abs", ["--help"], { argv0: "/x/y/foo", text: true });
add("argv0-help-empty", ["--help"], { argv0: "", text: true });
add("argv0-version-foo", ["--version"], { argv0: "foo", text: true });
add("argv0-version-abs", ["--version"], { argv0: "/x/y/foo", text: true });
add("argv0-extra-dir", ["x"], { argv0: "dir/foo" });
add("argv0-getopt-short", ["-q"], { argv0: "dir/name", getoptError: true });
add("argv0-getopt-long", ["--bogus"], { argv0: "dir/name", getoptError: true });
add("argv0-noarg", ["--logical=1"], { argv0: "dir/name", getoptError: true });
add("argv0-empty-short", ["-q"], { argv0: "", getoptError: true });
add("argv0-trailing-slash", ["-q"], { argv0: "dir/", getoptError: true });
add("argv0-exe-help", ["--help"], {
  argv0: "PWD.EXE",
  text: true,
  referenceBuildOnly: true,
  hostShape: "help",
  hostUsage: "PWD",
});
add("argv0-exe-version", ["--version"], { argv0: "PWD.EXE", text: true });
add("argv0-exe-extra", ["x"], {
  argv0: "dir/name.exe",
  referenceBuildOnly: true,
  hostExpected: { status: 0, stdout: "/\n", stderr: "dir/name: ignoring non-option arguments\n" },
});
add("argv0-exe-getopt", ["-q"], { argv0: "dir/name.exe", getoptError: true });
add("argv0-exe-noarg", ["--logical=1"], { argv0: "dir/name.exe", getoptError: true });

/* 5.6 根目录与 PWD="//" / "///"。 */
add("root-default", [], { gnuRoot: true });
add("root-L-pwd-root", ["-L"], { gnuRoot: true, env: { PWD: "/" } });
add("root-L-pwd-double", ["-L"], {
  gnuRoot: true,
  env: { PWD: "//" },
  msysDiffers: true,
  hostExpected: { status: 0, stdout: "//\n", stderr: "" },
  gnuExpected: { status: 0, stdout: "/\n", stderr: "" },
});
add("root-L-pwd-triple", ["-L"], { gnuRoot: true, env: { PWD: "///" } });
add("root-L-pwd-dot", ["-L"], { gnuRoot: true, env: { PWD: "/." } });
add("root-L-pwd-dotdot", ["-L"], { gnuRoot: true, env: { PWD: "/.." } });
add("root-L-pwd-tmp", ["-L"], { gnuRoot: true, env: { PWD: "/tmp" } });
add("root-P-pwd-double", ["-P"], { gnuRoot: true, env: { PWD: "//" } });
add("root-default-posix-triple", [], { gnuRoot: true, env: { PWD: "///", POSIXLY_CORRECT: "1" } });

/* 5.7 超过 8192 字节的物理 cwd：真实长目录与注入长串对照。 */
const deepParts = Array.from({ length: DEEP_DEPTH }, () => SEGMENT);
const deepRel = deepParts.join("/");
add("long-cwd-over-8192", [], {
  cwd: deepRel,
  fixture: [{ deep: { depth: DEEP_DEPTH, name: SEGMENT } }],
  fixtureHost: [],
  hostCwd: "/",
  longDepth: DEEP_DEPTH,
});

const hostOnlyCases = [
  {
    name: "host-cwd-trailing",
    args: [],
    options: { cwd: "/sub", cwdCustom: "/sub/" },
    fixture: [{ dir: "sub" }],
    expected: { status: 0, stdout: "/sub/\n", stderr: "" },
  },
  {
    name: "host-cwd-double-leading",
    args: [],
    options: { cwd: "/sub", cwdCustom: "//sub" },
    fixture: [{ dir: "sub" }],
    expected: { status: 0, stdout: "//sub\n", stderr: "" },
  },
  {
    name: "host-cwd-multiple",
    args: [],
    options: { cwd: "/a", cwdCustom: "/a//b/" },
    fixture: [{ dir: "a/b" }],
    expected: { status: 0, stdout: "/a//b/\n", stderr: "" },
  },
  {
    name: "host-cwd-relative",
    args: [],
    options: { cwd: "/", cwdCustom: "sub" },
    fixture: [{ dir: "sub" }],
    expected: { status: 0, stdout: "sub\n", stderr: "" },
  },
  {
    name: "host-cwd-root-double",
    args: [],
    options: { cwd: "/", cwdCustom: "//" },
    expected: { status: 0, stdout: "//\n", stderr: "" },
  },
  {
    name: "host-cwd-empty-root",
    args: [],
    options: { cwd: "/", cwdCustom: "" },
    expected: { status: 0, stdout: "/\n", stderr: "" },
  },
  {
    name: "host-cwd-empty-sub",
    args: [],
    options: { cwd: "/sub", cwdCustom: "" },
    fixture: [{ dir: "sub" }],
    expected: { status: 0, stdout: "/sub\n", stderr: "" },
  },
  {
    name: "host-cwd-fail-robust",
    args: [],
    options: { cwd: "/sub", cwdFail: -13 },
    fixture: [{ dir: "sub" }],
    expected: { status: 0, stdout: "/sub\n", stderr: "" },
  },
  {
    name: "host-cwd-fail-root",
    args: [],
    options: { cwd: "/", cwdFail: -2 },
    expected: { status: 0, stdout: "/\n", stderr: "" },
  },
  {
    name: "host-cwd-too-long-fallback",
    args: [],
    options: { cwd: "/sub", cwdFail: -34 },
    fixture: [{ dir: "sub" }],
    expected: { status: 0, stdout: "/sub\n", stderr: "" },
  },
  {
    name: "host-L-valid-pwd-with-cwd-fail",
    args: ["-L"],
    options: { cwd: "/sub", cwdFail: -13, env: { PWD: "/sub/" } },
    fixture: [{ dir: "sub" }],
    expected: { status: 0, stdout: "/sub/\n", stderr: "" },
  },
  {
    name: "host-P-ignores-pwd-with-cwd-fail",
    args: ["-P"],
    options: { cwd: "/sub", cwdFail: -13, env: { PWD: "/sub/" } },
    fixture: [{ dir: "sub" }],
    expected: { status: 0, stdout: "/sub\n", stderr: "" },
  },
  {
    name: "host-L-invalid-pwd-with-cwd-fail",
    args: ["-L"],
    options: { cwd: "/sub", cwdFail: -13, env: { PWD: "/sub/." } },
    fixture: [{ dir: "sub" }],
    expected: { status: 0, stdout: "/sub\n", stderr: "" },
  },
  {
    name: "host-cwd-deleted",
    args: [],
    options: { cwd: "/gone", cwdFail: -2, detached: { path: "/gone", dev: 999n, ino: 999999n } },
    expected: {
      status: 1,
      stdout: "",
      stderr: "pwd: couldn't find directory entry in '..' with matching i-node\n",
    },
  },
  {
    name: "host-cwd-root-stat-denied",
    args: [],
    options: { cwd: "/", cwdFail: -13, fail: { stat: { "/": -13 } } },
    expected: { status: 1, stdout: "", stderr: "pwd: failed to get attributes of '/': Permission denied\n" },
  },
  {
    name: "host-cwd-stat-dot-denied",
    args: [],
    options: { cwd: "/denied/child", cwdFail: -13, fail: { stat: { "/denied/child": -13 } } },
    fixture: [{ dir: "denied/child" }],
    expected: { status: 1, stdout: "", stderr: "pwd: failed to stat '.': Permission denied\n" },
  },
  {
    name: "host-cwd-list-denied",
    args: [],
    options: { cwd: "/denied/child", cwdFail: -13, fail: { list: { "/denied": -13 } } },
    fixture: [{ dir: "denied/child" }],
    expected: { status: 1, stdout: "", stderr: "pwd: cannot open directory '..': Permission denied\n" },
  },
  {
    name: "host-cwd-chdir-denied",
    args: [],
    options: { cwd: "/denied/child", cwdFail: -13, fail: { chdir: { "/denied": -13 } } },
    fixture: [{ dir: "denied/child" }],
    expected: { status: 1, stdout: "", stderr: "pwd: failed to chdir to '..': Permission denied\n" },
  },
  {
    name: "host-cwd-parent-stat-denied",
    args: [],
    options: { cwd: "/denied/child", cwdFail: -13, fail: { stat: { "/denied": -13 } } },
    fixture: [{ dir: "denied/child" }],
    expected: { status: 1, stdout: "", stderr: "pwd: failed to stat '..': Permission denied\n" },
  },
];

const writeFailCases = [
  { name: "write-normal-text", args: [], failText: true, failFlush: false },
  { name: "write-normal-flush", args: [], failText: false, failFlush: true },
  { name: "write-normal-both", args: [], failText: true, failFlush: true },
  { name: "write-help-text", args: ["--help"], failText: true, failFlush: false },
  { name: "write-help-flush", args: ["--help"], failText: false, failFlush: true },
  { name: "write-version-flush", args: ["--version"], failText: false, failFlush: true },
  { name: "write-extra-flush", args: ["foo"], failText: false, failFlush: true, warning: true },
];

function guestEnv(env) {
  return Object.fromEntries(Object.entries(env ?? {}).map(([name, value]) => [name, value.replaceAll("{SB}", "")]));
}

function pathErrors(fail = {}) {
  return Object.fromEntries(Object.entries(fail).map(([op, paths]) =>
    [op, Object.fromEntries(Object.entries(paths).map(([name, errno]) => [name, wireError(errno)]))]));
}

function wireError(errno) {
  switch (errno) {
    case undefined: return undefined;
    case -2: return 10; // NOTFOUND
    case -13: return wireStatus.access;
    case -34: return 5; // OVERFLOW
    default: assert.fail(`unmapped fixture error ${errno}`);
  }
}

suite("pwd", [
  ...cases.map(item => {
    const files = fixture(item.fixture);
    const cwd = item.gnuRoot ? "/" : `/${item.cwd}`;
    const textOption = item.args.find(arg => /^(?:--v|--h)/.test(arg));
    const help = item.hostShape ?? (item.text ? textOption?.startsWith("--v") ? "version" : "help" : undefined);
    return { ...item, ...files, cwd, env: guestEnv(item.env), exactHelp: "8.32", help,
      helpTokens: item.hostUsage === undefined ? [] : [`Usage: ${item.hostUsage} [OPTION]...`],
      diagnostic: item.getoptError && process.platform !== "win32" ? "getopt" : undefined,
      reference: { cwd: item.cwd, normalizeRoot: !item.gnuRoot, env: item.env },
      referenceExpected: item.msysDiffers && process.platform === "win32" ? item.gnuExpected : undefined,
      expected: item.hostExpected ?? (item.hostShape ? { status: 0 } : undefined) ??
        (item.longDepth ? { status: 0, stdout: `${cwd}\n` } : undefined),
    };
  }),
  ...hostOnlyCases.map(item => ({ ...item, ...fixture(item.fixture ?? []), cwd: item.options.cwd,
    env: item.options.env, cwdText: item.options.cwdCustom, detached: item.options.detached,
    cwdError: wireError(item.options.cwdFail), pathErrors: pathErrors(item.options.fail),
  })),
  ...writeFailCases.map(item => ({ ...item, closedStdout: item.failText,
    stdoutFailure: item.failFlush ? 0 : Infinity, reference: { closedStdout: true }, diagnostic: "write",
  })),
]);
