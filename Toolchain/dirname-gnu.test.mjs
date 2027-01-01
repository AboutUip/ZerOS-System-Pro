import { suite, posixEnv } from "./gnu-suite.mjs";

const cases = [];
const addCase = (name, args, options = {}) => cases.push({ name, args, posix: undefined, ...options });

/* 帮助、版本、长选项唯一前缀。 */
addCase("help", ["--help"]);
addCase("version", ["--version"]);
addCase("help-prefix-h", ["--h"]);
addCase("help-prefix-he", ["--he"]);
addCase("help-prefix-hel", ["--hel"]);
addCase("version-prefix-v", ["--v"]);
addCase("version-prefix-ver", ["--ver"]);
addCase("version-prefix-versio", ["--versio"]);
addCase("zero-prefix-z", ["--z", "a/b"]);
addCase("zero-prefix-ze", ["--ze", "a/b"]);
addCase("zero-long", ["--zero", "a/b"]);
addCase("zero-short", ["-z", "a/b"]);
addCase("zero-cluster-zz", ["-zz", "a/b"]);
addCase("zero-cluster-more", ["-zzz", "a/b", "c/d"]);

/* 选项位置、置换、--、单独 -、空串操作数。 */
addCase("permute-after-operand", ["a", "-z", "b"]);
addCase("permute-long-after-operand", ["a", "--zero", "b"]);
addCase("permute-mixed", ["--zero", "a", "-z", "b"]);
addCase("ddash-ends-options", ["--", "-z", "-x", "-"]);
addCase("ddash-then-help", ["--", "--help"]);
addCase("ddash-then-value-like", ["--", "--zero=1"]);
addCase("ddash-only", ["--"]);
addCase("ddash-only-after-z", ["-z", "--"]);
addCase("dash-twice", ["-", "-"]);
addCase("dash-operand", ["-"]);
addCase("empty-operand", [""]);
addCase("permute-preserves-order", ["dir1/x", "-z", "dir2/y"]);
addCase("permute-order-newline", ["dir1/x", "-z", "dir2/y", "-z", "dir3/z"]);
addCase("help-after-operand", ["a", "--help"]);
addCase("help-before-operand", ["--help", "a"]);
addCase("version-after-operand", ["a", "--version"]);
addCase("help-before-bad", ["--help", "--bad"]);
addCase("bad-before-help", ["--bad", "--help"], { getoptError: true });
addCase("version-before-bad", ["--version", "--bad"]);
addCase("empty-then-option", ["", "-z"], { posix: undefined });

/* 缺操作数。 */
addCase("missing-operand", []);
addCase("missing-operand-z", ["-z"]);
addCase("missing-operand-zero", ["--zero"]);

/* 选项错误（gnulib getopt 文案）。 */
addCase("unknown-short-eq", ["-z=1"], { getoptError: true });
addCase("unknown-short-x", ["-zx"], { getoptError: true });
addCase("unknown-short-after-z", ["-xz"], { getoptError: true });
addCase("unknown-short-h", ["-h"], { getoptError: true });
addCase("unknown-long", ["--foo"], { getoptError: true });
addCase("unknown-long-value", ["--foo=bar"], { getoptError: true });
addCase("long-eq-zero", ["--zero=1"], { getoptError: true });
addCase("long-eq-help", ["--help=1"], { getoptError: true });
addCase("long-eq-empty", ["--zero="], { getoptError: true });
addCase("long-eq-prefix", ["--z=1"], { getoptError: true });
addCase("long-ambiguous-empty", ["--=x"], { getoptError: true });
addCase("long-dash-extra", ["---"], { getoptError: true });
addCase("long-zero-dash", ["--zero-"], { getoptError: true });

/* POSIXLY_CORRECT：存在即停，空值也算；不影响 -- 与前置选项。 */
addCase("posix-stop-short", ["a", "-z", "b"], { posix: "1" });
addCase("posix-stop-long", ["a", "--zero", "b"], { posix: "1" });
addCase("posix-stop-empty", ["a", "-z", "b"], { posix: "" });
addCase("posix-before-operands", ["-z", "a", "b"], { posix: "1" });
addCase("posix-help-operand", ["a", "--help"], { posix: "1" });
addCase("posix-bad-operand", ["a", "--bad"], { posix: "1" });
addCase("posix-ddash", ["--", "-z", "a"], { posix: "1" });
addCase("posix-flags-after-operand", ["-z", "a", "-z"], { posix: "1" });

/* argv[0]：getopt 前缀取 '/' 后的短名，error/Try/usage 取完整 argv[0]，--version 固定。 */
addCase("argv0-alias-help", ["--help"], { argv0: "dname-alt" });
addCase("argv0-alias-missing", [], { argv0: "dname-alt" });
addCase("argv0-alias-version", ["--version"], { argv0: "dname-alt" });
addCase("argv0-alias-bad-option", ["--bad"], { argv0: "dname-alt", getoptError: true });
addCase("argv0-path-missing", [], { argv0: "tools/another-name" });
addCase("argv0-path-help", ["--help"], { argv0: "tools/another-name" });
addCase("argv0-path-bad-option", ["--bad"], { argv0: "tools/another-name", getoptError: true });
addCase("argv0-trailing-slash-bad", ["--bad"], { argv0: "tools/another-name/", getoptError: true });

/* 路径边界：每批多个操作数，dirname 对每个都输出一行。 */
addCase("path-root-and-leading", [
  "a", "a/", "a///", "/", "//", "///", "////", "/a", "//a", "///a", "////a",
  "/a/", "//a/", "///a/", "//a//", "//foo/", "///foo///",
]);
addCase("path-inner-slashes", [
  "a/b", "a/b/", "a/b//", "a//b", "a//b//c", "/a/b", "//a/b", "///a/b", "////a/b",
  "//a//b", "///a//b", "a///b", "x//y", "x///y", "a//b/c", "a/b//c", "x/y/z///",
]);
addCase("path-dots", [
  ".", "..", "./", "../", "./a", "../a", "a/.", "a/..", "a/./", "a/../", "a/./b",
  "a/../b", "foo/bar/..", "foo/bar/.", "x/.y", "x..", "/.", "/..", "/./", "/../",
]);
addCase("path-text-and-unicode", [
  "", " ", "a b", "a b/c", "a\nb", "x\ny/z", "\n/z", "z/\n", "é/ü", "日本/語", "a/é",
  "😀/x", "dir/é/ü", "a\tb/c",
]);
addCase("path-long-names", [
  "a/".repeat(700) + "b",
  "x".repeat(3000),
  "//" + "q/".repeat(400) + "r",
  "/" + "s/".repeat(600) + "t",
]);
addCase("zero-multi", ["-z", "a/b", "/", "a", "", "x/y/"]);
addCase("zero-multi-long", ["--zero", "a\nb", "x\ny/z", "//", "///"]);
/* 反斜杠按 POSIX/Linux 是普通字符；Git Bash 构建按分隔符，所以在 Windows 只做宿主专项。 */
addCase("path-backslash-posix", ["\\", "a\\b", "a\\", "\\\\a", "\\\\\\\\", "a/\\b", "x\\"], {
  posixOnly: true,
  expectedHost: ".\n.\n.\n.\n.\n" + "a\n" + ".\n",
});

suite("dirname", [
  ...cases.map(item => ({ ...item, env: posixEnv(item.posix),
    diagnostic: item.getoptError && process.platform !== "win32" ? "getopt" : undefined,
    expected: item.posixOnly ? { status: 0, stdout: item.expectedHost } : undefined,
    exactHelp: "8.32", help: item.name.startsWith("help") ? "help" : item.name.startsWith("version") ? "version" : undefined,
  })),
  ...["tools/another-name", "tools/another-name/"].map(argv0 => ({ name: `unknown option with argv0 ${argv0}`, args: ["--bad"], argv0,
    expected: { status: 1, stderr: `${argv0.split("/").at(-1)}: unknown option -- bad\nTry '${argv0} --help' for more information.\n` },
  })),
], { compareTree: true });
