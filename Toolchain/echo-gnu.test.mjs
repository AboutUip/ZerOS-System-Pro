import { suite, posixEnv } from "./gnu-suite.mjs";
import { wireStatus } from "./gnu-vfs.mjs";

const expectedHelp = (program) =>
  String.raw`Usage: ${program} [SHORT-OPTION]... [STRING]...
  or:  ${program} LONG-OPTION
Echo the STRING(s) to standard output.

  -n             do not output the trailing newline
  -e             enable interpretation of backslash escapes
  -E             disable interpretation of backslash escapes (default)
      --help     display this help and exit
      --version  output version information and exit

If -e is in effect, the following sequences are recognized:

  \\      backslash
  \a      alert (BEL)
  \b      backspace
  \c      produce no further output
  \e      escape
  \f      form feed
  \n      new line
  \r      carriage return
  \t      horizontal tab
  \v      vertical tab
  \0NNN   byte with octal value NNN (1 to 3 digits)
  \xHH    byte with hexadecimal value HH (1 to 2 digits)

NOTE: your shell may have its own version of echo, which usually supersedes
the version described here.  Please refer to your shell's documentation
for details about the options it supports.

GNU coreutils online help: <https://www.gnu.org/software/coreutils/>
Report any translation bugs to <https://translationproject.org/team/>
Full documentation <https://www.gnu.org/software/coreutils/echo>
or available locally via: info '(coreutils) echo invocation'
`;
const expectedVersion =
  "echo (GNU coreutils) 8.32\n" +
  "Copyright (C) 2020 Free Software Foundation, Inc.\n" +
  "License GPLv3+: GNU GPL version 3 or later <https://gnu.org/licenses/gpl.html>.\n" +
  "This is free software: you are free to change and redistribute it.\n" +
  "There is NO WARRANTY, to the extent permitted by law.\n" +
  "\n" +
  "Written by Brian Fox and Chet Ramey.\n";

/* 6. 用例。每个用例都有独立 GNU/宿主沙箱。 */
const cases = [];
const add = (name, args, options = {}) => {
  const argv0 = options.argv0 ?? "echo";
  const testCase = { name, args, ...options };
  if (options.stdoutFail !== undefined && testCase.expected === undefined) {
    const reason = options.stdoutFail === "closed" ? "Bad file descriptor" : "No space left on device";
    testCase.expected = { status: 1, stdout: "", stderr: `${argv0}: write error: ${reason}\n` };
  }
  cases.push(testCase);
};

/* 基本输出、空参数与参数间空格。 */
add("no-args", [], { expected: { status: 0, stdout: "\n", stderr: "" } });
add("hello", ["hello"]);
add("n-hello", ["-n", "hello"]);
add("n-alone", ["-n"]);
add("e-alone", ["-e"]);
add("E-alone", ["-E"]);
add("n-then-e-no-string", ["-n", "-e"]);
add("e-then-n-no-string", ["-e", "-n"]);
add("multi-space", ["a", "b", "c"]);
add("multi-n", ["-n", "a", "b"]);
add("empty-one", [""]);
add("empty-two", ["", ""]);
add("empty-middle", ["a", "", "b"], { expected: { status: 0, stdout: "a  b\n", stderr: "" } });
add("empty-first", ["", "a"]);
add("empty-before-slash", ["/", ""]);
add("empty-n-one", ["-n", ""]);
add("empty-n-pair", ["-n", "", ""]);
add("empty-n-mixed", ["-n", "a", "", "b"]);
add("unicode", ["\u00e9", "\u4e2d\u6587", "\ud83d\ude00"]);
add("unicode-n", ["-n", "\u00e9"]);
add("unicode-e", ["-e", "\u00e9\\n\ud83d\ude00"]);

/* help/version 只在精确、独处且 allow_options 时识别。 */
add("help", ["--help"], { helpVersion: "help", expectedHelp: true });
add("version", ["--version"], { helpVersion: "version" });
add("help-prefix-one", ["--h"]);
add("help-prefix-two", ["--hel"]);
add("version-prefix", ["--vers"]);
add("help-with-operand", ["--help", "x"]);
add("version-with-operand", ["--version", "x"]);
add("operand-before-help", ["x", "--help"]);
add("help-and-version", ["--help", "--version"]);
add("version-and-help", ["--version", "--help"]);
add("help-after-n", ["-n", "--help"]);
add("help-before-n", ["--help", "-n"]);
add("version-after-n", ["-n", "--version"]);
add("version-before-n", ["--version", "-n"]);
add("help-equals", ["--help=x"]);
add("help-with-empty", ["--help", ""]);
add("argv0-help", ["--help"], { argv0: "foo", helpVersion: "help", expectedHelp: true });
add("argv0-help-dir", ["--help"], { argv0: "dir/echo", helpVersion: "help", expectedHelp: true });
add("argv0-help-empty", ["--help"], { argv0: "", helpVersion: "help", expectedHelp: true });
add("argv0-version", ["--version"], { argv0: "foo", helpVersion: "version" });
add("argv0-version-empty", ["--version"], { argv0: "", helpVersion: "version" });
/* MSYS 参考构建去掉 argv[0] 的 .exe；POSIX 主机保留。仅 win32 做宿主期望断言。 */
add("argv0-exe-help", ["--help"], {
  argv0: "dir/echo.exe",
  helpVersion: "help",
  msysDiffers: true,
  expected: { status: 0, stdout: expectedHelp("dir/echo.exe"), stderr: "" },
});
add("argv0-exe-version", ["--version"], { argv0: "ECHO.EXE", helpVersion: "version" });

/* 选项簇、后写覆盖与停止规则。 */
add("cluster-ne", ["-ne", "a\\tb"]);
add("cluster-en", ["-en", "a\\tb"]);
add("cluster-nE", ["-nE", "a\\tb"]);
add("cluster-neE", ["-neE", "a\\tb"]);
add("cluster-nEe", ["-nEe", "a\\tb"]);
add("cluster-nn", ["-nn", "x"]);
add("cluster-nnn", ["-nnn"]);
add("cluster-eE-no-string", ["-eE"]);
add("cluster-Ee-no-string", ["-Ee"]);
add("cluster-mixed", ["-nneEne", "x"]);
add("invalid-N", ["-N"]);
add("invalid-x", ["-x"]);
add("invalid-nx", ["-nx"]);
add("invalid-xn", ["-xn"]);
add("invalid-n-", ["-n-"]);
add("invalid-e-n", ["-e-n"]);
add("invalid-N-with-n", ["-n", "-N", "-e", "a\\tb"]);
add("stop-at-x-after-e", ["-e", "-x", "a\\tb"]);
add("stop-at-x-after-n", ["-n", "-x", "-e", "a\\tb"]);
add("stop-at-dashdash", ["-n", "--", "x"]);
add("dashdash-first", ["--", "-n"]);
add("dashdash-only", ["--"]);
add("dash-only", ["-"]);
add("dash-only-n", ["-n", "-"]);
add("dashdash-foo", ["--foo"]);
add("n-dashdash-foo", ["-n", "--foo"]);
add("operand-stops-n", ["foo", "-n", "bar"]);
add("operand-stops-e", ["foo", "-e", "a\\tb"]);
add("empty-stops", ["", "-e", "a\\tb"]);
add("n-operand-e", ["-n", "foo", "-e"]);
add("e-then-E", ["-e", "-E", "a\\tb"]);
add("E-then-e", ["-E", "-e", "a\\tb"]);
add("e-E-e", ["-e", "-E", "-e", "a\\tb"]);
add("e-n", ["-e", "-n", "a\\tb"]);
add("repeat-n", ["-n", "-n", "x"]);
add("empty-interleaved", ["-e", "a", "", "b"]);

/* POSIXLY_CORRECT 存在（含空值）关闭选项/help/version，且强制解释转义。 */
add("posix-help", ["--help"], { posix: "", expected: { status: 0, stdout: "--help\n", stderr: "" } });
add("posix-version", ["--version"], { posix: "1", expected: { status: 0, stdout: "--version\n", stderr: "" } });
add("posix-n-e", ["-n", "-e", "a\\tb"], { posix: "" });
add("posix-n-e-one", ["-n", "-e", "a\\tb"], { posix: "1" });
add("posix-n-E", ["-n", "-E", "a\\tb"], { posix: "1" });
add("posix-n-e-E", ["-n", "-e", "-E", "a\\tb"], { posix: "0" });
add("posix-e-only", ["-e", "a\\tb"], { posix: "1" });
add("posix-e-single", ["-e"], { posix: "1" });
add("posix-E-only", ["-E", "a\\tb"], { posix: "1" });
add("posix-nE-literal", ["-nE", "a\\tb"], { posix: "1" });
add("posix-escape-default", ["a\\tb"], { posix: "1" });
add("posix-n-x", ["-n", "x"], { posix: "1" });
add("posix-n-help", ["-n", "--help"], { posix: "" });
add("posix-e-help", ["-e", "--help"], { posix: "" });
add("posix-help-n", ["--help", "-n"], { posix: "1" });
add("posix-n-args", ["-n", "a\\tb", "c"], { posix: "" });
add("posix-n-empty", ["-n", "-e", ""], { posix: "1" });
add("posix-n-E-e", ["-n", "-E", "-e", "a\\tb"], { posix: "1" });
add("posix-cluster-n", ["-n", "-n", "\\c", "x"], { posix: "1" });

/* GNU 8.32 转义完整集与边界。 */
add("esc-simple-set", ["-e", "\\a\\b\\e\\f\\n\\r\\t\\v\\\\"], { expected: { status: 0, stdout: "\u0007\u0008\u001b\u000c\n\r\t\u000b\\\n", stderr: "" } });
add("esc-around", ["-e", "A\\aB", "C\\nD"]);
add("esc-unknown-e-E", ["-E", "a\\Eb"], { expected: { status: 0, stdout: "a\\Eb\n", stderr: "" } });
add("esc-unknown-set", ["-e", "\\z\\E\\u0041\\U0001F600"], { expected: { status: 0, stdout: "\\z\\E\\u0041\\U0001F600\n", stderr: "" } });
add("esc-unknown-digits", ["-e", "\\8\\9"]);
add("esc-trailing-backslash", ["-e", "a\\"]);
add("esc-trailing-backslash-only", ["-e", "\\"]);
add("esc-double-backslash", ["-e", "\\\\"]);
add("esc-unknown-z", ["-e", "a\\zb"]);
add("esc-c-only", ["-e", "\\c"], { expected: { status: 0, stdout: "", stderr: "" } });
add("esc-c-middle", ["-e", "a\\cb", "c"], { expected: { status: 0, stdout: "a", stderr: "" } });
add("esc-c-first", ["-e", "\\c", "x"]);
add("esc-c-with-n", ["-n", "-e", "a\\c", "b"]);
add("esc-c-in-ne", ["-ne", "a\\cb"]);
add("esc-c-twice", ["-e", "a\\c\\cb"]);
add("esc-c-second-arg", ["-e", "a", "\\c", "b"]);
add("esc-c-before-n", ["-e", "\\c\\n"]);
add("esc-c-last", ["-e", "a\\c"]);
add("esc-x-no-digit", ["-e", "\\x", "A"]);
add("esc-x-no-digit-word", ["-e", "a\\xb"]);
add("esc-x-one", ["-e", "\\x41b"]);
add("esc-x-upper", ["-e", "\\x4b"]);
add("esc-x-two-then-text", ["-e", "\\x4142"]);
add("esc-x-del", ["-e", "\\x7f"]);
add("esc-x-high", ["-e", "\\xff"]);
add("esc-x-nul", ["-e", "\\x00b"]);
add("esc-x-partial", ["-e", "\\xFG"]);
add("esc-x-zero", ["-e", "\\x0"]);
add("esc-x-bad-second-word", ["-e", "a\\xb"]);
add("esc-oct-zero-alone", ["-e", "\\0"]);
add("esc-oct-zero-letter", ["-e", "a\\0b"]);
add("esc-oct-zero-zero", ["-e", "a\\00b"]);
add("esc-oct-zero-three", ["-e", "a\\000b"]);
add("esc-oct-zero-four", ["-e", "a\\0000b"]);
add("esc-oct-zero-seven", ["-e", "a\\0777b"]);
add("esc-oct-zero-one-zero", ["-e", "a\\0100b"]);
add("esc-oct-1", ["-e", "a\\1b"]);
add("esc-oct-12", ["-e", "a\\12b"]);
add("esc-oct-123", ["-e", "a\\123b"]);
add("esc-oct-1234", ["-e", "a\\1234b"]);
add("esc-oct-7", ["-e", "a\\7b"]);
add("esc-oct-77", ["-e", "a\\77b"]);
add("esc-oct-777", ["-e", "a\\777b"]);
add("esc-oct-7777", ["-e", "a\\7777b"]);
add("esc-oct-08", ["-e", "\\08"]);
add("esc-oct-0777", ["-e", "\\0777"]);
add("esc-oct-400", ["-e", "\\400"]);
add("esc-oct-000", ["-e", "\\000"]);
add("esc-mixed", ["-e", "\\x41\\101\\u0041\\U0001F600"]);
add("esc-nul-middle", ["-e", "a\\x00b", "c"]);
add("esc-backslash-split", ["-e", "\\", "a"]);
add("esc-backslash-empty", ["-e", "\\", ""]);
add("esc-nonascii-string", ["-e", "\\xc3\\xa9"]);
add("esc-high-utf8-mix", ["-e", "\u00e9\\xff"]);
add("esc-E-after-e", ["-e", "-E", "a\\tb"]);
add("esc-e-after-E", ["-E", "-e", "a\\tb"]);

/* stdin 不应被读取；GNU 与宿主都忽略输入。 */
add("stdin-ignored", ["a", "b"], { input: "should not be read\n" });
add("stdin-ignored-e", ["-e", "b\\n"], { input: "ignored\n" });

/* stdout 写失败：GNU 实测的关闭描述符与满盘，宿主桩注入同样的负 errno。 */
add("write-closed-hello", ["hello"], { stdoutFail: "closed" });
add("write-closed-n-hello", ["-n", "hello"], { stdoutFail: "closed" });
add("write-closed-help", ["--help"], { stdoutFail: "closed" });
add("write-closed-version", ["--version"], { stdoutFail: "closed" });
add("write-closed-no-args", [], { stdoutFail: "closed" });
add("write-closed-empty-arg", [""], { stdoutFail: "closed" });
add("write-closed-c", ["-e", "a\\cb", "x"], { stdoutFail: "closed" });
/* 没有任何待写字节时 GNU 忽略 fclose 的 EBADF（close_stream 语义），仍退出 0。 */
add("write-closed-c-only", ["-e", "\\c"], {
  stdoutFail: "closed",
  expected: { status: 0, stdout: "", stderr: "" },
});
add("write-closed-n-only", ["-n"], {
  stdoutFail: "closed",
  expected: { status: 0, stdout: "", stderr: "" },
});
add("write-closed-n-e", ["-n", "-e"], {
  stdoutFail: "closed",
  expected: { status: 0, stdout: "", stderr: "" },
});
add("write-closed-argv0", ["hello"], { stdoutFail: "closed", argv0: "dir/echo" });
add("write-closed-argv0-empty", ["hello"], { stdoutFail: "closed", argv0: "" });
add("write-closed-posix", ["-n", "-e", "a\\tb"], { stdoutFail: "closed", posix: "1" });
add("write-full-hello", ["hello"], { stdoutFail: "full" });
add("write-full-n-hello", ["-n", "hello"], { stdoutFail: "full" });
add("write-full-help", ["--help"], { stdoutFail: "full" });
add("write-full-c", ["-e", "a\\cb", "x"], { stdoutFail: "full" });
add("write-full-no-args", [], { stdoutFail: "full" });
add("write-full-n-only", ["-n"], {
  stdoutFail: "full",
  expected: { status: 0, stdout: "", stderr: "" },
});
add("write-full-c-only", ["-e", "\\c"], {
  stdoutFail: "full",
  expected: { status: 0, stdout: "", stderr: "" },
});

/* 宿主专属写失败场景（GNU 无法稳定制造同样失败或会被 SIGPIPE 终止）。 */
add("short-write", ["-e", "a\\tb", "", "c"], {
  hostOnly: {
    injection: { writeMode: 1 },
    status: 0,
    stdout: "a\tb  c\n",
    stderr: "",
  },
});
add("short-write-newline", [], {
  hostOnly: { injection: { writeMode: 1 }, status: 0, stdout: "\n", stderr: "" },
});
add("short-write-c", ["-e", "a\\cb", "z"], {
  hostOnly: { injection: { writeMode: 1 }, status: 0, stdout: "a", stderr: "" },
});
add("partial-write-fail", ["hello", "world"], {
  hostOnly: {
    injection: { writeMode: 2, budget: 5, failStatus: -28 },
    status: 1,
    stdout: "hello",
    stderr: "echo: write error: No space left on device\n",
  },
});
add("partial-write-fail-n", ["-n", "abcdefghij"], {
  hostOnly: {
    injection: { writeMode: 2, budget: 4, failStatus: -28 },
    status: 1,
    stdout: "abcd",
    stderr: "echo: write error: No space left on device\n",
  },
});
add("broken-pipe", ["hello"], {
  hostOnly: {
    injection: { writeMode: 3, failStatus: -32 },
    status: 1,
    stdout: "",
    stderr: "echo: write error: Broken pipe\n",
  },
});
add("broken-pipe-e", ["-e", "a\\n", "b"], {
  hostOnly: {
    injection: { writeMode: 3, failStatus: -32 },
    status: 1,
    stdout: "",
    stderr: "echo: write error: Broken pipe\n",
  },
});
add("close-fail", ["hello"], {
  hostOnly: {
    injection: { closeStatus: -5 },
    status: 1,
    stdout: "hello\n",
    stderr: "echo: write error: Input/output error\n",
  },
});
add("close-fail-n", ["-n", "hello"], {
  hostOnly: {
    injection: { closeStatus: -5 },
    status: 1,
    stdout: "hello",
    stderr: "echo: write error: Input/output error\n",
  },
});
add("close-fail-help", ["--help"], {
  hostOnly: {
    injection: { closeStatus: -5 },
    status: 1,
    stdout: expectedHelp("echo"),
    stderr: "echo: write error: Input/output error\n",
  },
});
add("write-fail-close-fail", ["hello"], {
  hostOnly: {
    injection: { writeMode: 3, failStatus: -28, closeStatus: -5 },
    status: 1,
    stdout: "",
    stderr: "echo: write error: No space left on device\n",
  },
});

/* 接近平台参数限制（main 参数块：个数 <=128、总字节 <=8192，含 argv[0]）。 */
add("long-near-limit-n", ["-n", "x".repeat(8184)]);
add("long-near-limit-newline", ["y".repeat(8186)]);
add("long-escape-pattern", ["-e", "ab\\n".repeat(2040)]);
add("long-unicode", ["\u00e9".repeat(2000)]);
add("long-emoji", ["\ud83d\ude00".repeat(1000)]);
add("many-args", Array(100).fill("a"));
add("long-multi-args", Array(30).fill("z".repeat(270)));

suite("echo", cases.map(item => {
  const injection = item.hostOnly?.injection ?? {};
  const closedStdout = item.stdoutFail === "closed";
  const failStatus = item.stdoutFail === "full" ? -28 : injection.failStatus;
  const writeLimit = injection.writeMode === 1 ? 1 : Infinity;
  const stdoutFailure = injection.budget ?? (failStatus ? 0 : Infinity);
  return { ...item, stdin: item.input, env: posixEnv(item.posix), closedStdout, writeLimit,
    stdoutFailure,
    writeStatus: failStatus === -28 ? wireStatus.noSpace : undefined, closeFailure: Boolean(injection.closeStatus),
    expected: item.hostOnly ?? (item.msysDiffers || item.stdoutFail === "full" ? item.expected : undefined),
  };
}));
