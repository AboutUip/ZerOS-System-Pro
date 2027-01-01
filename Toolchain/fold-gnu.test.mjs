import { suite } from "./gnu-suite.mjs";

const B = (text) => Buffer.from(text, "latin1");
const longA = (count) => B("a".repeat(count));
const cat = (...parts) => Buffer.concat(parts.map((part) => (Buffer.isBuffer(part) ? part : B(part))));
const cases = [];
const add = (name, args, stdin = Buffer.alloc(0), files = {}, extra = {}) => {
  cases.push({ name, args, stdin, files, ...extra });
};

/* 默认宽度、空行、无末尾换行、普通行。 */
add("default-80-exact", ["-w", "80"], cat(longA(80), B("\n")));
add("default-80-over", [], cat(longA(81), B("\n")));
add("empty-input", [], B(""));
add("empty-lines", [], B("\n\n"));
add("no-final-newline", ["-w4"], B("abcdef"));
add("blank-line-and-text", ["-w2"], B("\nabc\n"));
add("short-lines-untouched", ["-w20"], B("abc\ndef\n"));
add("no-fold-80-default", [], cat(longA(79), B("\n")));

/* -b 与显示列：TAB 8 列、BS 退格、CR 重置；-b 时都只算 1。 */
add("tab-w7", ["-w7"], B("a\tb\n"));
add("tab-w8", ["-w8"], B("a\tb\n"));
add("tab-w9", ["-w9"], B("a\tb\n"));
add("tab-leading-w8", ["-w8"], B("\tb"));
add("tab-only-w1", ["-w1"], B("\t\n"));
add("bytes-tab-w2", ["-b", "-w2"], B("a\tb\n"));
add("bs-column-w3", ["-w3"], B("ab\bcd\n"));
add("bs-column-w2-sequence", ["-w2"], B("abc\b\b\bx\n"));
add("bs-at-zero", ["-w2"], B("\babc"));
add("bytes-bs-w3", ["-b", "-w3"], B("ab\bcd\n"));
add("cr-column-w2", ["-w2"], B("ab\rcd\n"));
add("bytes-cr-w2", ["-b", "-w2"], B("ab\rcd\n"));

/* -s 空白折行、无空白硬切、TAB 也是空白、跨读块保留空白。 */
add("spaces-break", ["-s", "-w4"], B("ab cdef\n"));
add("hard-cut-no-space", ["-w4"], B("ab cdef\n"));
add("spaces-no-blank-hard-cut", ["-s", "-w3"], B("abcdefgh\n"));
add("spaces-multiple-blanks", ["-s", "-w4"], B("ab   cdef\n"));
add("spaces-leading-blanks", ["-s", "-w3"], B("   abcdef\n"));
add("spaces-trailing-blanks", ["-s", "-w3"], B("abc  \n"));
add("spaces-tab-w8", ["-s", "-w8"], B("a\tb\n"));
add("spaces-tab-w1", ["-s", "-w1"], B("a\tb\n"));
add("bytes-spaces-tab", ["-b", "-s", "-w3"], B("a\tbcd\n"));
add("spaces-wide-gap", ["-s", "-w4"], B("abc defg\n"));
add(
  "spaces-blank-across-read-block",
  ["-s", "-w5000"],
  cat(longA(4090), B(" "), B("b".repeat(1000)), B("\n")),
);

/* 长行与动态宽度：超过旧 4096 列/4096 字节固定缓冲，并跨多个 4096 读块。 */
add("wide-5000-over", ["-w", "5000"], cat(longA(6000), B("\n")));
add("wide-5000-exact", ["-w5000"], cat(longA(5000), B("\n")));
add("long-unbroken-default", ["-w80"], cat(longA(9000), B("\n")));
add("long-held-line-9000", ["-w10000"], cat(longA(9000), B("\n")));
add("wide-100000-no-fold", ["-w100000"], cat(longA(7000), B("\n")));
add("long-tail-without-newline", ["-w5000"], longA(5001));

/* 多个文件、标准输入、重复操作数、打开/读取失败及继续。 */
add("multiple-files-reset", ["-w4", "a", "b"], Buffer.alloc(0), {
  a: B("abcde"),
  b: B("fghi"),
});
add("multiple-files-newlines", ["-w4", "a", "b"], Buffer.alloc(0), {
  a: B("abc\ndef\n"),
  b: B("ghi\njkl\n"),
});
add("same-file-twice", ["-w2", "a", "a"], Buffer.alloc(0), { a: B("abc") });
add("file-then-stdin", ["-w2", "a", "-"], B("abc"), { a: B("xy") });
add("stdin-then-file-then-stdin", ["-w2", "-", "a", "-"], B("abc"), { a: B("xy") });
add("two-stdin-operands", ["-w2", "-", "-"], B("abc"));
add("empty-file", ["-w2", "a"], Buffer.alloc(0), { a: B("") });
add("missing-file", ["-w2", "missing"], B("zzz\n"), {}, { kind: "file-error" });
add("missing-then-file", ["-w2", "missing", "a"], Buffer.alloc(0), { a: B("abcde") }, { kind: "file-error" });
add("file-then-missing", ["-w2", "a", "missing"], Buffer.alloc(0), { a: B("abcde") }, { kind: "file-error" });
add("missing-with-space", ["-w2", "no such", "a"], Buffer.alloc(0), { a: B("abcde") }, { kind: "file-error" });
add("directory-read-error", ["-w2", "dir"], Buffer.alloc(0), {}, { kind: "file-error" });
add("directory-then-file", ["-w2", "dir", "a"], Buffer.alloc(0), { a: B("abcde") }, { kind: "file-error" });
add("four-files", ["-w2", "a", "b", "c", "d"], Buffer.alloc(0), {
  a: B("abc"),
  b: B("def"),
  c: B("ghi"),
  d: B("jkl"),
});

/* 选项组合/粘连、长选项、唯一前缀、置换、--。 */
add("short-combined-bs", ["-bs", "-w3"], B("a\tbcd\n"));
add("short-attached-w", ["-w4"], B("abcdef\n"));
add("short-sw", ["-sw", "3"], B("ab cdef\n"));
add("short-bw", ["-bw80"], cat(longA(81), B("\n")));
add("short-sw40", ["-sw40"], B("x".repeat(45) + "\n"));
add("short-attached-bad-suffix", ["-w80s"], B("abcdef\n"), Buffer.alloc(0), {
  kind: "width-error",
});
add("short-attached-bad-eq", ["-w=3"], B("abcdef\n"), Buffer.alloc(0), {
  kind: "width-error",
});
add("short-w-next-is-option", ["-w", "--help"], B("abcdef\n"), Buffer.alloc(0), {
  kind: "width-error",
});
add("repeated-width-last-wins", ["-w2", "-w4"], B("abcdef"));
add("digits-w5", ["-5"], B("abcdef\n"));
add("digits-w52", ["-52"], B("abcdef\n"));
add("digits-w05", ["-05"], B("abcdef\n"));
add("digits-after-b", ["-b5"], B("abcdef\n"));
add("digits-before-w", ["-w3", "-5"], B("abcdef\n"));
add("digits-bad-sticky", ["-5w3"], B("abcdef\n"), Buffer.alloc(0), { kind: "width-error" });
add("long-bytes-spaces-width", ["--bytes", "--spaces", "--width=3"], B("a\tbcd\n"));
add("long-width-space", ["--width", "4"], B("abcdef\n"));
add("long-width-attached", ["--width=4"], B("abcdef\n"));
add("long-abbrev-b-s-w", ["--b", "--s", "--w", "3"], B("a\tbcd\n"));
add("long-abbrev-wi-attached", ["--wi=4"], B("abcdef\n"));
add("long-abbrev-wid-space", ["--wid", "4"], B("abcdef\n"));
add("permutation-file-option", ["a", "-w2"], Buffer.alloc(0), { a: B("abcdef\n") });
add("permutation-option-file-option", ["-w2", "a", "-b"], Buffer.alloc(0), { a: B("abcdef\n") });
add("permutation-s-after-file", ["a", "-w4", "-s"], Buffer.alloc(0), { a: B("ab cdef\n") });
add("double-dash-file", ["-w2", "--", "a"], Buffer.alloc(0), { a: B("abcdef\n") });
add("double-dash-stdin", ["-w2", "--", "-"], B("abc"));
add("double-dash-option-looking-file", ["-w2", "--", "-b"], Buffer.alloc(0), {}, { kind: "file-error" });
add("double-dash-help-looking-file", ["-w2", "--", "--help"], Buffer.alloc(0), {}, { kind: "file-error" });
add("double-dash-only", ["-w2", "--"], B("abc"));

/* 宽度解析边界与非法值（GNU invalid number of columns 逐字节比较）。 */
add("width-one", ["-w1"], B("abc\n"));
add("width-zero", ["-w0"], B("abc\n"), Buffer.alloc(0), { kind: "width-error" });
add("width-zeros", ["-w", "000"], B("abc\n"), Buffer.alloc(0), { kind: "width-error" });
add("width-negative", ["-w-1"], B("abc\n"), Buffer.alloc(0), { kind: "width-error" });
add("width-negative-zero", ["-w", "-0"], B("abc\n"), Buffer.alloc(0), { kind: "width-error" });
add("width-plus-zero", ["-w", "+0"], B("abc\n"), Buffer.alloc(0), { kind: "width-error" });
add("width-plus-two", ["-w", "+2"], B("abcdef\n"));
add("width-leading-zeros-decimal", ["-w", "010"], B("abcdefghijk\n"));
add("width-09-decimal", ["-w", "09"], B("abcdefghij\n"));
add("width-leading-space", ["-w", " 2"], B("abcdef\n"));
add("width-trailing-space", ["-w", "2 "], B("abcdef\n"), Buffer.alloc(0), {
  kind: "width-error",
});
add("width-empty", ["--width="], B("abcdef\n"), Buffer.alloc(0), { kind: "width-error" });
add("width-alpha", ["-wabc"], B("abcdef\n"), Buffer.alloc(0), { kind: "width-error" });
add("width-blank", ["-w", " "], B("abcdef\n"), Buffer.alloc(0), { kind: "width-error" });
add("width-exponent", ["-w", "1e3"], B("abcdef\n"), Buffer.alloc(0), {
  kind: "width-error",
});
add("width-hex", ["-w", "0x10"], B("abcdef\n"), Buffer.alloc(0), {
  kind: "width-error",
});
add("width-max-valid", ["-w", "18446744073709551606"], B("abcdef\n"));
add("width-huge-signed", ["-w", "9223372036854775808"], B("abcdef\n"));
add("width-overflow-1", ["-w", "18446744073709551607"], B("abcdef\n"), Buffer.alloc(0), {
  kind: "width-error",
});
add("width-overflow-2", ["-w", "18446744073709551616"], B("abcdef\n"), Buffer.alloc(0), {
  kind: "width-error",
});
add("width-overflow-3", ["-w", "99999999999999999999"], B("abcdef\n"), Buffer.alloc(0), {
  kind: "width-error",
});

/* 任意字节：NUL、孤立高位字节、非法 UTF-8、多字节 UTF-8 都按八位组处理。 */
add(
  "raw-bytes-column",
  ["-w3"],
  Buffer.from([0x00, 0x01, 0x09, 0x0a, 0x0d, 0x7f, 0x80, 0xff, 0xc3, 0xa9, 0x0a]),
);
add(
  "raw-bytes-byte-mode",
  ["-b", "-w3"],
  Buffer.from([0x00, 0x01, 0x09, 0x0a, 0x0d, 0x7f, 0x80, 0xff, 0xc3, 0xa9, 0x0a]),
);
add("utf8-split-by-columns", ["-w2"], Buffer.from("\u00e9\u00e9\n", "utf8"));
add("utf8-raw-preserve", ["-w80"], Buffer.from("caf\u00e9 \u4e2d\u6587\n", "utf8"));

/* getopt 层错误：Git Bash GNU 措辞可逐字节比对时再比，glibc 措辞只比较语义。 */
const getoptErrorCases = [];
const addOptError = (name, args) => {
  getoptErrorCases.push({ name, args, stdin: B("abc\n"), files: {}, kind: "getopt-error" });
};
addOptError("short-unknown", ["-x"]);
addOptError("short-h-is-not-an-option", ["-h"]);
addOptError("short-unknown-in-combo", ["-bx"]);
addOptError("short-unknown-equals", ["-b=x"]);
addOptError("short-missing-value", ["-w"]);
addOptError("short-combo-missing-value", ["-bw"]);
addOptError("long-missing-value", ["--width"]);
addOptError("long-abbrev-missing-value", ["--wid"]);
addOptError("long-unknown", ["--bad"]);
addOptError("long-unknown-with-value", ["--bad=x"]);
addOptError("long-noarg-with-value-bytes", ["--bytes=1"]);
addOptError("long-noarg-with-value-help", ["--help=x"]);
addOptError("long-empty-name-ambiguous", ["--=x"]);
addOptError("triple-dash-unknown", ["---help"]);

/* 帮助/版本：--help/--h/--he 与 --version/--v/--ver；选项顺序也有意义。 */
const helpCases = [];
const addHelp = (name, args, files = {}) => {
  helpCases.push({ name, args, stdin: Buffer.alloc(0), files, kind: "help" });
};
addHelp("help-long", ["--help"]);
addHelp("help-prefix-h", ["--h"]);
addHelp("help-prefix-he", ["--he"]);
addHelp("help-before-bad-option", ["--help", "--bad"]);
addHelp("help-before-bad-width", ["--help", "-w0"]);
addHelp("help-after-operand", ["a", "--help"], { a: B("abcdef\n") });
addHelp("version-long", ["--version"]);
addHelp("version-prefix-v", ["--v"]);
addHelp("version-prefix-ver", ["--ver"]);
addHelp("version-before-bad-option", ["--version", "-x"]);

/* 不依赖 GNU 的自检：即使找不到 GNU fold，也要证明编译产物真的执行了。 */
const smoke = [
  { args: ["-w4"], stdin: B("abcdef\n"), stdout: B("abcd\nef\n"), status: 0 },
  {
    args: ["-b", "-w2"],
    stdin: B("a\tb\n"),
    stdout: B("a\t\nb\n"),
    status: 0,
  },
  {
    args: ["-s", "-w3"],
    stdin: B("ab cd\n"),
    stdout: B("ab \ncd\n"),
    status: 0,
  },
  {
    args: ["-w5000"],
    stdin: cat(longA(5001), B("\n")),
    stdout: cat(longA(5000), B("\na\n")),
    status: 0,
  },
  {
    args: ["-w4", "a", "b"],
    stdin: Buffer.alloc(0),
    files: { a: B("abcde"), b: B("fghi") },
    stdout: B("abcd\nefghi"),
    status: 0,
  },
  {
    args: ["-w2", "-", "-"],
    stdin: B("abc"),
    stdout: B("ab\nc"),
    status: 0,
  },
  {
    args: ["-w2", "missing", "a"],
    stdin: Buffer.alloc(0),
    files: { a: B("abcde") },
    stdout: B("ab\ncd\ne"),
    stderr: B("fold: missing: No such file or directory\n"),
    status: 1,
  },
  {
    args: ["-w2", "a", "-b"],
    stdin: Buffer.alloc(0),
    files: { a: B("abcdef\n") },
    stdout: B("ab\ncd\nef\n"),
    stderr: Buffer.alloc(0),
    status: 0,
  },
];

suite("fold", [
  ...cases,
  ...getoptErrorCases.map(item => ({ ...item, diagnostic: process.platform === "win32" ? undefined : "getopt" })),
  ...helpCases.map(item => ({ ...item, exactHelp: "8.32", help: item.name.startsWith("version") ? "version" : "help" })),
  ...smoke.map((item, index) => ({ ...item, name: `frozen ${index + 1}`, expected: item })),
]);
