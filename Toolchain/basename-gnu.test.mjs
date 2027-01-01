import { suite } from "./gnu-suite.mjs";

const cases = [];
const add = (name, args, options = {}) => cases.push({ name, args, ...options });

/* 名字规则、空串、根、多斜杠、点、后缀边界、非 ASCII、超长名字、控制字符。 */
add("empty", [""]);
add("empty-legacy-empty", ["", ""]);
add("empty-legacy-slash", ["", "/"]);
add("root-one", ["/"]);
add("root-two", ["//"]);
add("root-three", ["///"]);
add("root-four", ["////"]);
add("root-two-legacy-slash", ["//", "/"]);
add("root-two-legacy-itself", ["//", "//"]);
add("root-two-legacy-x", ["//", "x"]);
add("root-three-legacy-slash", ["///", "/"]);
add("root-three-legacy-two", ["///", "//"]);
add("root-three-legacy-x", ["///", "x"]);
add("root-one-legacy-slash", ["/", "/"]);
add("root-two-multiple", ["-a", "//", "///"]);
add("root-two-zero", ["-z", "//"]);
add("trailing-two", ["foo//"]);
add("trailing-deep", ["foo/bar//"]);
add("trailing-dot", ["foo/./"]);
add("trailing-dot-inner", ["foo/./bar"]);
add("mixed-slashes-dot", ["foo//.//"]);
add("many-components", ["foo//bar//baz/"]);
add("dot", ["."]);
add("dotdot", [".."]);
add("slash-dot", ["/."]);
add("slash-dotdot", ["/.."]);
add("three-dots", ["..."]);
add("dot-slash-dot", ["./."]);
add("dot-slash-dotdot", ["./.."]);
add("inner-dot", ["a/./b"]);
add("inner-dotdot", ["a/../b"]);
add("legacy-suffix-basic", ["foo", ".txt"]);
add("legacy-suffix-empty", ["foo", ""]);
add("legacy-suffix-equal", ["foo", "foo"]);
add("legacy-suffix-partial", ["foo", "oo"]);
add("legacy-suffix-longer", ["foo", "fooo"]);
add("legacy-suffix-miss", ["foo", "x"]);
add("legacy-suffix-dotname-equal", [".x", ".x"]);
add("legacy-suffix-dotdot", ["..", "."]);
add("legacy-suffix-dotdot-equal", ["..", ".."]);
add("legacy-suffix-dot-equal", [".", "."]);
add("legacy-suffix-slash", ["a/x", "/x"]);
add("legacy-suffix-contains-slash", ["a/x", "a/x"]);
add("legacy-suffix-slashes", ["foo//", "/"]);
add("legacy-suffix-trailing-equal", ["foo//", "foo"]);
add("name-with-newline", ["a\nb"]);
add("name-with-tab", ["d/a\tb"]);
add("name-with-space", ["d/a b"]);
add("name-with-apostrophe", ["d/a'b"]);
add("name-with-dquote", ["d/a\"b"]);
add("name-unicode", ["d/\u00e9.txt", ".txt"]);
add("name-cjk", ["\u76ee\u5f55/\u6587\u4ef6.txt", ".txt"]);
add("name-unicode-equal", ["\u00e9", "\u00e9"]);
add("name-emoji", ["a/\ud83d\ude00.dat", ".dat"]);
add("name-unicode-strip", ["a/x\u00e9", "\u00e9"]);
add("name-long", ["dir/" + "n".repeat(3000) + ".txt", ".txt"]);
add("name-long-unicode", ["d/" + "\u00e9".repeat(1000) + ".txt", ".txt"]);
add("name-long-components", ["a/".repeat(300) + "z"]);
add("name-unicode-zero", ["-z", "d/\u00e9.txt", ".txt"]);
const driveToken = "C" + ":";
add("drive-forward-slash", [driveToken + "/foo/bar"]);
add("drive-colon", [driveToken]);
add("backslash-before-slash", ["foo\\/bar"]);
/* 以下把反斜杠/盘符当普通字符（POSIX GNU 字节语义）；win32 的 MSYS 参考相反，只做宿主期望。 */
add("backslash-only", ["foo\\bar"], {
  msysDiffers: true,
  expected: { status: 0, stdout: "foo\\bar\n", stderr: "" },
});
add("drive-backslash", [driveToken + "\\foo\\bar"], {
  msysDiffers: true,
  expected: { status: 0, stdout: driveToken + "\\foo\\bar\n", stderr: "" },
});
add("drive-backslash-trailing", [driveToken + "\\foo\\"], {
  msysDiffers: true,
  expected: { status: 0, stdout: driveToken + "\\foo\\\n", stderr: "" },
});
add("leading-backslash", ["\\foo"], {
  msysDiffers: true,
  expected: { status: 0, stdout: "\\foo\n", stderr: "" },
});
add("trailing-backslash", ["foo\\"], {
  msysDiffers: true,
  expected: { status: 0, stdout: "foo\\\n", stderr: "" },
});
add("drive-colon-legacy-colon", [driveToken, ":"], {
  msysDiffers: true,
  expected: { status: 0, stdout: driveToken.charAt(0) + "\n", stderr: "" },
});
add("backslash-legacy-suffix", ["foo\\bar", "bar"], {
  msysDiffers: true,
  expected: { status: 0, stdout: "foo\\\n", stderr: "" },
});
add("unc-backslash", ["\\\\server\\share\\name"], {
  msysDiffers: true,
  expected: { status: 0, stdout: "\\\\server\\share\\name\n", stderr: "" },
});

/* 选项组合、粘连、长前缀/等号、-a/-s/-z 交互。 */
add("multiple", ["-a", "a/x", "b/y"]);
add("multiple-single", ["-a", "foo"]);
add("multiple-long", ["--multiple", "a/x", "b/y", "c/z"]);
add("multiple-prefix", ["--multip", "a/x", "b/y"]);
add("suffix-separate", ["-s", ".txt", "a/x.txt", "b/y.txt"]);
add("suffix-attached", ["-s.txt", "a/x.txt"]);
add("suffix-long-separate", ["--suffix", ".txt", "a/x.txt"]);
add("suffix-long-equals", ["--suffix=.txt", "a/x.txt", "b/y.txt"]);
add("suffix-prefix-equals", ["--suf=.txt", "a/x.txt"]);
add("suffix-prefix-separate", ["--suf", ".txt", "a/x.txt"]);
add("suffix-collapse-s", ["--s", ".txt", "a/x.txt"]);
add("suffix-empty-long", ["--suffix=", "a/x", "b/y"]);
add("suffix-empty-short", ["-s", "", "a/x", "b/y"]);
add("suffix-empty-attached-short", ["-s", "", "--", "-x"]);
add("suffix-prefix-empty-equals", ["--suf=", "a/x"]);
add("suffix-absorbs-z", ["-sz", "a/x"]);
add("suffix-then-zero", ["-s", ".x", "-z", "a/x.x"]);
add("zero-then-suffix", ["-z", "-s", ".x", "a/x.x"]);
add("zero-legacy", ["-z", "a/x", ".x"]);
add("zero-single", ["-z", "a/x"]);
add("zero-multiple", ["-a", "-z", "a/x", "b/y"]);
add("zero-cluster-az", ["-az", "a/x", "b/y"]);
add("zero-cluster-za", ["-za", "a/x", "b/y"]);
add("zero-long", ["-a", "--zero", "a/x"]);
add("suffix-repeat", ["-s", ".x", "-s", ".y", "a/x.y"]);
add("suffix-repeat-last-empty", ["-s", ".x", "-s", "", "a/x.x"]);
add("suffix-repeat-second-miss", ["-s", ".y", "-s", ".x", "a/x.y"]);
add("suffix-and-multiple", ["-a", "-s", ".x", "a/x.x", "b/y.y"]);
add("suffix-multiple-order", ["-s", ".x", "-a", "a/x.x"]);
add("suffix-cluster-as", ["-as.x", "a/x.x"]);
add("suffix-cluster-sa", ["-sa", "a/x"]);
add("multiple-legacy-looking", ["-a", "foo", ".x"]);
add("zero-suffix-cluster", ["-zs", ".x", "a/x.x"]);
add("suffix-does-not-touch-path", ["-s", "/x", "a/x"]);
add("multiple-dash-operands", ["-a", "-", "-"]);
add("suffix-dash", ["-s", "-", "-"]);
add("suffix-long-dash", ["--suffix=-", "-"]);
add("suffix-consumes-ddash", ["-s", "--", "foo"]);
add("suffix-long-consumes-ddash", ["--suffix", "--", "foo"]);
add("multiple-after-four", ["-a", "a", "b", "c", "d"]);

/* 选项位置、--、旧式两参数与操作数停止解析。 */
add("option-after-operand", ["foo", "-a"]);
add("help-after-operand", ["foo", "--help"]);
add("bad-option-after-operand", ["foo", "-q"]);
add("suffix-after-operand", ["foo", "-s", ".x"]);
add("multiple-after-two", ["foo", ".x", "-a"]);
add("ddash-between", ["foo", "--", "bar"]);
add("ddash-option-like", ["--", "-a"]);
add("ddash-help-like", ["--", "--help"]);
add("ddash-twice", ["--", "--"]);
add("ddash-legacy", ["--", "-s", ".x"]);
add("multiple-ddash", ["-a", "--", "-z", "-a"]);
add("zero-operand-stops", ["-z", "foo", "-a"]);
add("multiple-operand-stops", ["-a", "foo", "-z"]);
add("multiple-long-operand-stops", ["--multiple", "foo", "--bogus"]);
add("multiple-operand-bad", ["-a", "foo", "-q"]);
add("suffix-ddash", ["-s", ".x", "--", "-a"]);
add("ddash-dash-x", ["--", "-x"]);
add("suffix-ddash-suffix", ["--suffix=.x", "--", "-y.x"]);
add("suffix-ddash-dash-s", ["-s", ".x", "--", "-s"]);
add("legacy-triple", ["a", "b", "c"]);
add("legacy-quad", ["a", "b", "c", "d"]);
add("ddash-triple", ["--", "foo", "bar", "baz"]);
add("dash-only", ["-"]);
add("dash-only-multiple", ["-a", "-"]);

/* 缺操作数、多余操作数与 GNU 引号转义。 */
add("no-args", []);
add("multiple-no-args", ["-a"]);
add("zero-no-args", ["-z"]);
add("suffix-no-args", ["-s", ".x"]);
add("suffix-long-no-args", ["--suffix", ".x"]);
add("suffix-long-empty-no-args", ["--suffix="]);
add("triple-operands", ["foo", ".txt", "extra"]);
add("quad-operands", ["foo", ".txt", "baz", "qux"]);
add("extra-apostrophe", ["foo", "bar", "a'b"]);
add("extra-dquote", ["foo", "bar", "a\"b"]);
add("extra-space", ["foo", "bar", "a b"]);
add("extra-backslash", ["foo", "bar", "a\\b"]);
add("extra-apostrophe-backslash", ["foo", "bar", "a'b\\c"]);
add("extra-newline", ["foo", "bar", "a\nb"]);
add("extra-tab", ["foo", "bar", "a\tb"]);
add("extra-unicode", ["foo", "bar", "\u00e9"], { diagnosticSensitive: true });
add("extra-empty", ["foo", "bar", ""]);
add("extra-dollar", ["foo", "bar", "$x"]);
add("extra-ctrl1", ["foo", "bar", "a\x01b"]);
add("extra-bell", ["foo", "bar", "a\x07b"]);
add("extra-del", ["foo", "bar", "a\x7fb"]);

/* getopt 警告。Windows/Cygwin 8.32 与 Linux glibc 文案不同，按上面的平台规则比较。 */
add("bad-short", ["-q", "foo"], { diagnosticSensitive: true });
add("bad-short-after-a", ["-aq", "foo"], { diagnosticSensitive: true });
add("bad-short-before-a", ["-qa", "foo"], { diagnosticSensitive: true });
add("bad-short-after-z", ["-zq", "foo"], { diagnosticSensitive: true });
add("bad-short-cluster", ["-axz", "a/x"], { diagnosticSensitive: true });
add("bad-short-pair", ["-xz", "foo"], { diagnosticSensitive: true });
add("short-missing-arg", ["-s"], { diagnosticSensitive: true });
add("short-missing-arg-after-a", ["-a", "-s"], { diagnosticSensitive: true });
add("short-missing-arg-cluster", ["-as"], { diagnosticSensitive: true });
add("short-missing-arg-cluster-z", ["-zs"], { diagnosticSensitive: true });
add("bad-long", ["--bogus"], { diagnosticSensitive: true });
add("bad-long-value", ["--bogus=x"], { diagnosticSensitive: true });
add("bad-long-extended", ["--suffixx"], { diagnosticSensitive: true });
add("bad-long-with-operand", ["--bad", "foo"], { diagnosticSensitive: true });
add("three-dashes", ["---"], { diagnosticSensitive: true });
add("ambiguous-empty", ["--=x"], { diagnosticSensitive: true });
add("ambiguous-empty2", ["--="], { diagnosticSensitive: true });
add("noarg-long-value", ["--mult=x", "foo"], { diagnosticSensitive: true });
add("noarg-long-value-full", ["--multiple=x", "foo"], { diagnosticSensitive: true });
add("noarg-long-value-short", ["--multi=1", "foo"], { diagnosticSensitive: true });
add("noarg-zero-value", ["--zero="], { diagnosticSensitive: true });
add("noarg-help-value", ["--help=x"], { diagnosticSensitive: true });
add("noarg-version-value", ["--version=", "foo"], { diagnosticSensitive: true });
add("long-missing-arg", ["--suffix"], { diagnosticSensitive: true });
add("long-missing-arg-short", ["--s"], { diagnosticSensitive: true });
add("long-missing-arg-abbrev", ["--suf"], { diagnosticSensitive: true });

/* --help/--version、长前缀、顺序。 */
add("help", ["--help"], { helpVersion: "help" });
add("version", ["--version"], { helpVersion: "version" });
add("help-prefix", ["--h"], { helpVersion: "help" });
add("help-prefix2", ["--hel"], { helpVersion: "help" });
add("version-prefix", ["--v"], { helpVersion: "version" });
add("version-prefix2", ["--versi"], { helpVersion: "version" });
add("help-with-operand", ["--help", "foo"], { helpVersion: "help" });
add("version-with-operand", ["--version", "foo"], { helpVersion: "version" });
add("version-before-help", ["--version", "--help"], { helpVersion: "version" });
add("help-before-version", ["--help", "--version"], { helpVersion: "help" });

/* argv[0] 对普通诊断/帮助的前缀影响；非 .exe 变体两边一致。 */
add("argv0-help", ["--help"], { argv0: "foo", helpVersion: "help" });
add("argv0-version", ["--version"], { argv0: "foo", helpVersion: "version" });
add("argv0-missing", [], { argv0: "foo" });
add("argv0-missing-dir", [], { argv0: "dir/foo" });
add("argv0-missing-abs", [], { argv0: "/x/y/foo" });
add("argv0-extra", ["a", "b", "c"], { argv0: "dir/foo" });
add("argv0-getopt-short", ["-q"], {
  argv0: "dir/name",
  referenceBuildOnly: true,
  diagnosticSensitive: true,
  expected: { status: 1, stdout: "", stderr: "name: unknown option -- q\nTry 'dir/name --help' for more information.\n" },
});
add("argv0-exe-getopt-short", ["-q"], {
  argv0: "dir/name.exe",
  referenceBuildOnly: true,
  diagnosticSensitive: true,
  expected: { status: 1, stdout: "", stderr: "name: unknown option -- q\nTry 'dir/name --help' for more information.\n" },
});
add("argv0-trailing-slash-getopt", ["-q"], {
  argv0: "dir/",
  referenceBuildOnly: true,
  diagnosticSensitive: true,
  expected: { status: 1, stdout: "", stderr: ": unknown option -- q\nTry 'dir/ --help' for more information.\n" },
});
add("argv0-exe-missing", [], {
  argv0: "basename.exe",
  referenceBuildOnly: true,
  expected: { status: 1, stdout: "", stderr: "basename: missing operand\nTry 'basename --help' for more information.\n" },
});
add("argv0-exe-version", ["--version"], {
  argv0: "BASENAME.EXE",
  referenceBuildOnly: true,
  helpVersion: "version",
  expectedVersion: true,
});
add("argv0-empty-missing", [], {
  argv0: "",
  referenceBuildOnly: true,
  expected: { status: 1, stdout: "", stderr: ": missing operand\nTry ' --help' for more information.\n" },
});
add("argv0-empty-help", ["--help"], {
  argv0: "",
  referenceBuildOnly: true,
  helpVersion: "help",
  expectedHelp: true,
});

/* 参考构建（Cygwin/NetBSD getopt_long）在短选项粘连中遇到 '-' 转长选项。 */
add("cluster-help", ["-a-help"], { referenceBuildOnly: true, helpVersion: "help", expectedHelp: true });
add("cluster-help-operand", ["-a-help", "foo"], { referenceBuildOnly: true, helpVersion: "help", expectedHelp: true });
add("cluster-suffix-missing", ["-a-s"], {
  referenceBuildOnly: true,
  diagnosticSensitive: true,
  expected: { status: 1, stdout: "", stderr: "basename: option requires an argument -- s\nTry 'basename --help' for more information.\n" },
});
add("cluster-suffix-consume", ["-a-s", ".x", "foo"], {
  referenceBuildOnly: true,
  expected: { status: 0, stdout: "foo\n", stderr: "" },
});
add("cluster-suffix-zero", ["-a-z", "foo"], {
  referenceBuildOnly: true,
  expected: { status: 0, stdout: "foo\u0000", stderr: "" },
});
add("cluster-unknown-b", ["-a-b"], {
  referenceBuildOnly: true,
  diagnosticSensitive: true,
  expected: { status: 1, stdout: "", stderr: "basename: unknown option -- b\nTry 'basename --help' for more information.\n" },
});
add("cluster-ambiguous-one", ["-a-"], {
  referenceBuildOnly: true,
  diagnosticSensitive: true,
  expected: { status: 1, stdout: "", stderr: "basename: ambiguous option -- \nTry 'basename --help' for more information.\n" },
});
add("cluster-ambiguous-z", ["-z-"], {
  referenceBuildOnly: true,
  diagnosticSensitive: true,
  expected: { status: 1, stdout: "", stderr: "basename: ambiguous option -- \nTry 'basename --help' for more information.\n" },
});
add("cluster-unknown-dashdash", ["-a--"], {
  referenceBuildOnly: true,
  diagnosticSensitive: true,
  expected: { status: 1, stdout: "", stderr: "basename: unknown option -- -\nTry 'basename --help' for more information.\n" },
});
add("cluster-unknown-help", ["-a--help"], {
  referenceBuildOnly: true,
  diagnosticSensitive: true,
  expected: { status: 1, stdout: "", stderr: "basename: unknown option -- -help\nTry 'basename --help' for more information.\n" },
});

const writeFailCases = [
  ["write-error-name", ["foo"]],
  ["write-error-multiple", ["-a", "a/x", "b/y"]],
  ["write-error-help", ["--help"]],
  ["write-error-version", ["--version"]],
];

suite("basename", [
  ...cases.map(item => ({ ...item,
    expected: item.msysDiffers || item.referenceBuildOnly ? item.expected : undefined,
    exactHelp: "8.32", help: item.helpVersion, helpTokens: ["-a, --multiple", "-s, --suffix=SUFFIX", "-z, --zero", "--help", "--version"],
    diagnostic: item.diagnosticSensitive && process.platform !== "win32" ? "getopt" : undefined,
  })),
  ...writeFailCases.map(([name, args]) => ({ name, args, closedStdout: true, diagnostic: "write" })),
], { compareTree: true });
