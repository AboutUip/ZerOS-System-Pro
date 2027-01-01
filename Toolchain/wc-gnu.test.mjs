import { suite, posixEnv } from "./gnu-suite.mjs";
import { wireStatus } from "./gnu-vfs.mjs";

const T = (value) => Buffer.from(value, "utf8");
const B = (...values) => Buffer.concat(values.map((value) => (Buffer.isBuffer(value) ? value : Buffer.from(value, "utf8"))));
const txt = (...lines) => Buffer.from(lines.map((line) => line + "\n").join(""), "utf8");
const list = (...names) => Buffer.concat(names.map((name) => Buffer.concat([Buffer.from(name, "utf8"), Buffer.from([0])])));
const longBody = "x".repeat(12344) + "\n";
const bigText = Buffer.from("alpha beta gamma\n".repeat(12000), "utf8");
const files = { a: txt("a b"), b: txt("c"), "a b": txt("x y"), "a'b": txt("x"), "-l": txt("a b") };

const cases = [];
function addCase(name, args, options = {}) {
  cases.push({ name, args, locale: "C", files: {}, dirs: [], stdin: Buffer.alloc(0), ...options });
}

/* --- 选项、置换、--、标准输入 --- */
addCase("stdin-default", [], { stdin: txt("one two", "three") });
addCase("stdin-empty", [], {});
addCase("stdin-no-newline", [], { stdin: T("abc def") });
addCase("stdin-lines", ["-l"], { stdin: txt("a", "b", "c") });
addCase("stdin-words", ["-w"], { stdin: T("  a  b\tc\n") });
addCase("stdin-bytes", ["-c"], { stdin: T("héllo\n") });
addCase("stdin-chars-C", ["-m"], { stdin: T("héllo\n") });
addCase("stdin-chars-utf8", ["-m"], { stdin: T("héllo\n"), locale: "utf8" });
addCase("stdin-longest-tab", ["-L"], { stdin: T("a\tb\n") });
addCase("stdin-lwc", ["-lwc"], { stdin: txt("a b") });
addCase("stdin-separated-options", ["-w", "-l"], { stdin: txt("a b") });
addCase("stdin-cluster", ["-lwmcL"], { stdin: txt("a b") });
addCase("long-options", ["--lines", "--words", "--bytes"], { stdin: txt("a b") });
addCase("long-prefixes", ["--lin", "--wo", "--byt"], { stdin: txt("a b") });
addCase("long-chars-utf8", ["--chars"], { stdin: T("é\n"), locale: "utf8" });
addCase("long-max-length", ["--max"], { stdin: txt("abc") });
addCase("option-after-operand", ["a", "-l"], { files });
addCase("long-option-after-operand", ["a", "--words"], { files });
addCase("dashdash-option-name-missing", ["--", "-l"], {});
addCase("dashdash-option-name-file", ["--", "-l"], { files: { "-l": txt("a b") } });
addCase("lone-dash", ["-"], { stdin: txt("a b") });
addCase("two-dashes", ["-", "-"], { stdin: txt("a b") });
addCase("dash-and-file", ["-", "a"], { files, stdin: txt("z z") });
addCase("file-and-dash", ["a", "-"], { files, stdin: txt("z z") });
addCase("dash-regular-stdin", ["-"], { stdin: txt("a b"), stdinRegular: true });
addCase("dash-and-file-regular-stdin", ["-", "a"], { files, stdin: txt("z z"), stdinRegular: true });
addCase("dashdash-alone", ["--"], { stdin: txt("a b") });
addCase("dashdash-help-as-file", ["--", "--help"], {});

/* --- 文件、空输入、控制字符 --- */
addCase("file-default", ["a"], { files });
addCase("file-lines", ["-l", "a"], { files });
addCase("file-chars-C", ["-m", "a"], { files: { a: T("héllo\n") } });
addCase("file-chars-utf8", ["-m", "a"], { files: { a: T("héllo\n") }, locale: "utf8" });
addCase("file-longest", ["-L", "a"], { files: { a: T("a\tb\n") } });
addCase("file-cluster", ["-lwmcL", "a"], { files });
addCase("file-empty", ["a"], { files: { a: Buffer.alloc(0) } });
addCase("file-no-newline", ["a"], { files: { a: T("abc def") } });
addCase("file-controls", ["-l", "-w", "-L", "a"], { files: { a: B("a\0 b\n\x01 \t\r\n") } });
addCase("file-cr-tab-vt-ff", ["-l", "-w", "-L", "a"], { files: { a: T("a\tb\rcd\fe\vf g\n") } });
addCase("file-crlf", ["-L", "-l", "a"], { files: { a: T("ab\r\ncd\r\n") } });
addCase("file-space-name", ["a b"], { files });
addCase("file-single-quote-name", ["a'b"], { files });
addCase("file-newline-name-report", ["--files0-from=list"], {
  files: { "a\nb": txt("x y"), list: list("a\nb") },
  nonWindowsFile: true,
});
addCase("file-long-line", ["a"], { files: { a: T("y".repeat(5000) + "\n") } });
addCase("big-input-cross-chunk", ["-l", "-w", "-c", "a"], { files: { a: bigText } });
addCase("big-lines-only-cross-chunk", ["-l", "-c", "a"], { files: { a: bigText } });

/* --- 多文件、总计、列宽、缺失/目录/空操作数 --- */
addCase("two-files", ["a", "b"], { files });
addCase("two-files-cross-digits", ["a", "b"], { files: { a: txt("abcde"), b: txt("fghij") } });
addCase("single-wide-number", ["a"], { files: { a: T(longBody) } });
addCase("missing-first", ["missing", "a"], { files });
addCase("missing-middle", ["a", "missing", "b"], { files });
addCase("missing-all", ["missing", "nope"], {});
addCase("directory-first", ["d", "a"], { files, dirs: ["d"] });
addCase("directory-only", ["d"], { dirs: ["d"] });
addCase("directory-second", ["a", "d"], { files, dirs: ["d"] });
addCase("directory-and-missing", ["d", "missing"], { dirs: ["d"] });
addCase("empty-operand-first", ["", "a"], { files });
addCase("empty-operand-only", [""], {});
addCase("duplicate-file", ["a", "a"], { files });
addCase("missing-space", ["missing file"], {});
addCase("missing-single-quote", ["a'b"], {});
addCase("missing-shell-chars", ["a*b", "a$b"], {});
addCase("missing-newline-name", ["a\nb"], {});
addCase("missing-tab-name", ["c\td"], {});
addCase("bytes-multi", ["-c", "a", "b"], { files });
addCase("bytes-single", ["-c", "a"], { files });
addCase("longest-single-width", ["-L", "a"], { files: { a: T("a\tb\n") } });

/* --- C locale 与 UTF-8 locale 的差异 --- */
addCase("utf8-cjk", ["-m", "-w", "-L", "a"], { files: { a: T("中\n") }, locale: "utf8" });
addCase("utf8-cjk-c", ["-m", "-L", "a"], { files: { a: T("中\n") }, cHighBytes: true });
addCase("utf8-combining", ["-m", "-w", "-L", "a"], { files: { a: T("e\u0301\n") }, locale: "utf8" });
addCase("utf8-invalid", ["-m", "-w", "-L", "a"], { files: { a: B("a", Buffer.from([0xff]), "b\n") }, locale: "utf8" });
addCase("utf8-invalid-c", ["-m", "-w", "-L", "a"], { files: { a: B("a", Buffer.from([0xff]), "b\n") }, cHighBytes: true });
addCase("utf8-nbsp", ["-m", "-w", "-L", "a"], { files: { a: T("a\u00a0b\n") }, locale: "utf8" });
addCase("utf8-nbsp-posix", ["-m", "-w", "-L", "a"], { files: { a: T("a\u00a0b\n") }, locale: "utf8", posix: true });
addCase("utf8-emspace", ["-w", "-L", "a"], { files: { a: T("a\u2003b\n") }, locale: "utf8" });
addCase("utf8-ideographic-space", ["-w", "-L", "a"], { files: { a: T("a\u3000b\n") }, locale: "utf8" });
addCase("utf8-emoji", ["-m", "-L", "a"], { files: { a: T("中😀\n") }, locale: "utf8", supplementary: true });
addCase("utf8-truncated", ["-m", "-w", "-L", "a"], { files: { a: Buffer.from([0xe4, 0xb8]) }, locale: "utf8" });
addCase("utf8-nul", ["-m", "-w", "-L", "a"], { files: { a: B("a\0b\n") }, locale: "utf8" });
addCase("utf8-split-chunk", ["-m", "-w", "-L", "a"], {
  files: { a: B(Buffer.alloc(65535, 0x61), T("中".repeat(50)), T("\n")) },
  locale: "utf8",
});
addCase("utf8-split-etwo", ["-m", "-L", "a"], {
  files: { a: B(Buffer.alloc(65535, 0x61), T("é".repeat(200)), T("\n")) },
  locale: "utf8",
});
addCase("c-high-bytes", ["-L", "-w", "-m", "a"], {
  files: { a: Buffer.concat([Buffer.from([0xa0, 0xc3, 0xad, 0xff]), Buffer.from("\n")]) },
  cHighBytes: true,
});
addCase("c-nbsp-byte", ["-w", "-L", "a"], {
  files: { a: Buffer.concat([Buffer.from("a"), Buffer.from([0xa0]), Buffer.from("b\n")]) },
  cHighBytes: true,
});
addCase("utf8-cjk-single-count-width", ["-L", "a"], { files: { a: T("中\n") }, locale: "utf8" });

/* --- --files0-from --- */
addCase("files0-two", ["--files0-from=list"], { files: { ...files, list: list("a", "b") } });
addCase("files0-single", ["--files0-from=list"], { files: { ...files, list: list("a") } });
addCase("files0-empty", ["--files0-from=list"], { files: { list: Buffer.alloc(0) } });
addCase("files0-empty-middle", ["--files0-from=list"], { files: { ...files, list: list("a", "", "a") } });
addCase("files0-empty-trailing", ["--files0-from=list"], { files: { ...files, list: list("a", "") } });
addCase("files0-empty-leading", ["--files0-from=list"], { files: { list: list("") } });
addCase("files0-unterminated", ["--files0-from=list"], { files: { ...files, list: Buffer.from("a", "utf8") } });
addCase("files0-stdin-list", ["--files0-from=-"], { files, stdin: list("a", "b") });
addCase("files0-stdin-dash", ["--files0-from=-"], { files, stdin: list("a", "-", "a") });
addCase("files0-file-dash", ["--files0-from=list"], { files, stdin: txt("z z"), filesExtra: true, listData: list("-", "a") });
addCase("files0-missing-list", ["--files0-from=missing"], {});
addCase("files0-list-directory", ["--files0-from=d"], { dirs: ["d"] });
addCase("files0-space-name", ["--files0-from=list"], { files: { ...files, list: list("a b") } });
addCase("files0-missing-space", ["--files0-from=list"], { files: { list: list("missing file") } });
addCase("files0-missing-newline", ["--files0-from=list"], { files: { list: list("missing\nname") } });
addCase("files0-extra-operand", ["--files0-from=list", "a"], { files: { ...files, list: list("a") } });
addCase("files0-extra-empty", ["--files0-from=list", ""], { files: { list: list("a") } });
addCase("files0-help-after", ["--files0-from=list", "--help"], { files: { list: list("a") } });
addCase("files0-empty-arg", ["--files0-from="], {});
addCase("files0-last-wins", ["--files0-from=missing", "--files0-from=list"], { files: { ...files, list: list("a") } });
addCase("files0-duplicate", ["--files0-from=list"], { files: { ...files, list: list("a", "a") } });
addCase("files0-directory-entry", ["--files0-from=list"], { files: { ...files, list: list("d", "a") }, dirs: ["d"] });
addCase("files0-long-regular-width", ["--files0-from=list"], {
  files: { big: T(longBody), list: list("big", "big") },
});
addCase("files0-long-stdin-width", ["--files0-from=-"], {
  files: { big: T(longBody) },
  stdin: list("big", "big"),
});
addCase("files0-long-stdin-regular-width", ["--files0-from=-"], {
  files: { big: T(longBody) },
  stdin: list("big", "big"),
  stdinRegular: true,
});

/* --- help/version 与 getopt 诊断 --- */
addCase("help", ["--help"], { kind: "help" });
addCase("help-prefix", ["--hel"], { kind: "help" });
addCase("version", ["--version"], { kind: "help" });
addCase("version-prefix", ["--vers"], { kind: "help" });
addCase("help-after-operand", ["a", "--help"], { files, kind: "help" });
addCase("help-extra", ["--help", "x"], { kind: "help" });
addCase("help-with-value", ["--help=x"], { kind: "getopt" });
addCase("version-with-value", ["--version=x"], { kind: "getopt" });
addCase("unknown-short", ["-z"], { kind: "getopt" });
addCase("unknown-cluster", ["-lz"], { kind: "getopt" });
addCase("unknown-long", ["--bogus"], { kind: "getopt" });
addCase("unknown-long-value", ["--bogus=x"], { kind: "getopt" });
addCase("noarg-value", ["--bytes=x"], { kind: "getopt" });
addCase("noarg-prefix-value", ["--byt=x"], { kind: "getopt" });
addCase("noarg-empty-value", ["--bytes="], { kind: "getopt" });
addCase("missing-arg-long", ["--files0-from"], { kind: "getopt" });
addCase("missing-arg-prefix", ["--f"], { kind: "getopt" });
addCase("missing-arg-prefix2", ["--files0-fro"], { kind: "getopt" });
addCase("unknown-long-near", ["--files0-fromx"], { kind: "getopt" });
addCase("ambiguous-empty", ["--=x"], { kind: "getopt" });
addCase("ambiguous-empty2", ["--="], { kind: "getopt" });
addCase("triple-dash", ["---"], { kind: "getopt" });
addCase("short-eq", ["-l="], { kind: "getopt" });
addCase("short-dash-eq", ["-="], { kind: "getopt" });
for (const value of ["auto", "always", "only", "never"]) {
  addCase(`total-${value}`, [`--total=${value}`], { kind: "getopt", only832: true });
}
addCase("total-bare", ["--total"], { kind: "getopt", only832: true });
addCase("total-prefix", ["--tot"], { kind: "getopt", only832: true });

/* --- POSIXLY_CORRECT --- */
addCase("posix-operand-before-option", ["a", "-l"], { files, posix: true });
addCase("posix-option-before-operand", ["-l", "a"], { files, posix: true });
addCase("posix-long-option-after", ["a", "--words"], { files, posix: true });
addCase("posix-dashdash-after-operand", ["a", "--", "-l"], { files, posix: true });

suite("wc", [
  ...cases.map(item => ({ ...item, files: { ...item.files, ...(item.filesExtra ? { list: item.listData } : {}) },
    env: { LC_ALL: item.locale === "utf8" ? "C.UTF-8" : "C", ...posixEnv(item.posix ? "1" : undefined) },
    // Debian GNU 9.7: Windows disallows the newline filename, and MSYS wchar_t splits the emoji.
    expected: item.nonWindowsFile ? { status: 0, stdout: "1 2 4 'a'$'\\n''b'\n" }
      : item.supplementary ? { status: 0, stdout: "3 4 a\n" }
      // GNU 8.32 predates --total; freeze these diagnostics across GNU versions.
      : item.only832 ? { status: 1, stderr: `wc: unknown option -- ${item.args[0].slice(2)}\nTry 'wc --help' for more information.\n` }
      : undefined,
    exactHelp: "8.32", help: item.kind === "help" ? item.name.startsWith("version") ? "version" : "help" : undefined,
    diagnostic: item.kind === "getopt" && process.platform !== "win32" ? "getopt" : undefined,
  })),
  { name: "unreadable", args: ["locked", "a"], files: { locked: "x\n", a: txt("a b") },
    pathErrors: { open: { "/locked": wireStatus.access } },
    expected: { status: 1, stdout: "1 2 4 a\n1 2 4 total\n", stderr: "wc: locked: Permission denied\n" } },
  { name: "read-error", args: ["broken"], files: { broken: "x\n" }, readErrors: ["broken"],
    expected: { status: 1, stdout: "0 0 0 broken\n", stderr: "wc: broken: Input/output error\n" } },
]);
