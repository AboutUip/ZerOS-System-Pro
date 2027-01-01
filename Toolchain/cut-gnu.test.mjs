import { suite, compare } from "./gnu-suite.mjs";

const B = (text) => Buffer.from(text, "latin1");
const cases = [];
const add = (name, args, stdin = Buffer.alloc(0), files = {}) => {
  cases.push({ name, args, stdin, files });
};

/* -b / -c / -f 与列表 */
add("bytes-single", ["-b1"], B("abcdef\n"));
add("bytes-range", ["-b2-4"], B("abcdef\n"));
add("bytes-to-end", ["-b4-"], B("abcdef\n"));
add("bytes-from-start", ["-b-3"], B("abcdef\n"));
add("bytes-open-end", ["-b5-"], B("abcdef\n"));
add("bytes-out-of-order", ["-b3,1"], B("abcdef\n"));
add("bytes-overlap", ["-b1-3,2-4"], B("abcdef\n"));
add("bytes-repeat", ["-b1,1,1"], B("abcdef\n"));
add("bytes-separate-value", ["-b", "1-3"], B("abcdef\n"));
add("bytes-attached-value", ["-b1-3"], B("abcdef\n"));
add("bytes-no-final-newline", ["-b1"], B("abc"));
add("bytes-empty-input", ["-b1"], B(""));
add("bytes-blank-line", ["-b1"], B("\n"));
add("bytes-output-delim-utf8", ["-b1,3", "--output-delimiter=é"], B("abcdef\n"));
add("bytes-n-ignored-ascii", ["-b2", "-n"], B("abcdef\n"));
add("bytes-complement", ["-b2,4,6", "--complement"], B("abcdef\n"));
add("bytes-complement-out-of-order", ["-b3,1", "--complement"], B("abcdef\n"));
add("bytes-complement-past-end", ["-b20-", "--complement"], B("abcdef\n"));
add("bytes-complement-all", ["-b1-", "--complement"], B("abcdef\n"));
add("chars-basic", ["-c1,3"], B("abcdef\n"));
add("chars-range", ["-c2-4"], B("abcdef\n"));
add("chars-complement", ["-c2,4", "--complement"], B("abcdef\n"));

/* --output-delimiter 与区间边界 */
add("bytes-adjacent-output-delim", ["-b1-2,3-4", "--output-delimiter=:"], B("abcdef\n"));
add("bytes-ranges-output-delim", ["-b1,3,5", "--output-delimiter=:"], B("abcdef\n"));
add("bytes-output-delim-string", ["-b1,3", "--output-delimiter=XY"], B("abcdef\n"));
add("bytes-output-delim-empty", ["-b1,3", "--output-delimiter="], B("abcdef\n"));
add("bytes-output-delim-past-end", ["-b2,4", "--output-delimiter=:"], B("abc"));
add("bytes-output-delim-range-past-end", ["-b1-2,4-5", "--output-delimiter=:"], B("abc"));
add("bytes-complement-output-delim", ["-b1-3", "--complement", "--output-delimiter=:"], B("abcdef\n"));
add("bytes-complement-gap-output-delim", ["-b2-3", "--complement", "--output-delimiter=:"], B("abcdef\n"));
add("chars-complement-output-delim", ["-c2-3", "--complement", "--output-delimiter=:"], B("abcdef\n"));
add("fields-output-delim-string", ["-f1,3", "-d:", "--output-delimiter=XY"], B("a:b:c\n"));
add("fields-output-delim-empty", ["-f1,3", "-d:", "--output-delimiter="], B("a:b:c\n"));
add("fields-complement", ["-f1,3", "-d:", "--complement"], B("a:b:c:d\n"));
add("fields-complement-all", ["-f1-4", "-d:", "--complement"], B("a:b:c:d\n"));
add("fields-complement-open", ["-f2-", "-d:", "--complement"], B("a:b:c:d\n"));
add("fields-complement-nondelimited", ["-f1", "-d:", "--complement"], B("abc\n"));
add("fields-complement-skip-nondelimited", ["-f1", "-d:", "--complement", "-s"], B("abc\n"));
add("fields-n-ignored", ["-f2", "-n", "-d:"], B("a:b\n"));
add("delimiter-before-fields", ["-d:", "-f2"], B("a:b\n"));

/* -f 字段与 -s */
add("fields-default-tab", ["-f2"], B("a\tb\tc\n"));
add("fields-basic", ["-f2", "-d:"], B("a:b:c\n"));
add("fields-multi", ["-f1,3", "-d:"], B("a:b:c\n"));
add("fields-open", ["-f2-", "-d:"], B("a:b:c:d\n"));
add("fields-beyond-end", ["-f2,4", "-d:"], B("a:b:c\n"));
add("fields-trailing-empty", ["-f1,3", "-d:"], B("a:b:" + "\n"));
add("fields-leading-empty", ["-f1,3", "-d:"], B(":a:b\n"));
add("fields-empty-middle", ["-f1,3", "-d:"], B("a::b\n"));
add("fields-non-delimited", ["-f2", "-d:"], B("abc\n"));
add("fields-skip-nondelimited", ["-f2", "-d:", "-s"], B("abc\n"));
add("fields-skip-mixed", ["-f2", "-d:", "-s"], B("a:b\nabc\n"));
add("fields-no-final-newline", ["-f1", "-d:"], B("a:b"));
add("fields-empty-input", ["-f1", "-d:"], B(""));
add("fields-blank-line", ["-f1", "-d:"], B("\n"));
add("fields-blank-line-skip", ["-f1", "-d:", "-s"], B("\n"));
add("fields-empty-delimiter-nul", ["-f1", "-d", ""], B("a\0b\n"));

/* -z 的 NUL 记录与 NUL/自定义分隔 */
add("zero-bytes", ["-z", "-b1"], B("a\0b\0"));
add("zero-bytes-no-final", ["-z", "-b1"], B("abc"));
add("zero-empty-records", ["-z", "-b1"], B("\0\0"));
add("zero-fields", ["-z", "-f1", "-d:"], B("a:b\0c:d\0"));
add("zero-empty-input", ["-z", "-b1"], B(""));
add("zero-fields-second", ["-z", "-f2", "-d:"], B("a:b\0c:d\0"));
add("zero-fields-skip", ["-z", "-f1", "-d:", "-s"], B("a:b\0abc\0"));
add("zero-fields-no-final", ["-z", "-f1", "-d:"], B("a:b\0abc"));
add("zero-bytes-output-delim", ["-z", "-b1,3,5", "--output-delimiter=:"], B("abcdef\0"));
add("zero-fields-output-delim", ["-z", "-f1,3", "-d:", "--output-delimiter=XY"], B("a:b:c\0"));
add("zero-complement", ["-z", "-c1,3", "--complement"], B("abcdef\0"));
add("zero-nul-delim-f1", ["-z", "-d", "", "-f1"], B("a\0b\0"));
add("zero-nul-delim-f2", ["-z", "-d", "", "-f2"], B("a\0b\0"));
add("zero-nul-delim-f13", ["-z", "-d", "", "-f1,3"], B("a\0b\0"));
add("zero-nul-delim-f2s", ["-z", "-d", "", "-f2", "-s"], B("a\0b\0"));
add("zero-nul-delim-open", ["-z", "-d", "", "-f1,3"], B("a\0b\0c"));
add("zero-nul-delim-only", ["-z", "-d", "", "-f2", "-s"], B("\0"));

/* 长选项、缩写、粘连、置换与操作数 */
add("long-bytes-eq", ["--bytes=2-3"], B("abcdef\n"));
add("long-characters-eq", ["--characters=2-3"], B("abcdef\n"));
add("long-fields-eq", ["--fields=2", "--delimiter=:"], B("a:b\n"));
add("long-fields-space", ["--fields", "2", "--delimiter", ":"], B("a:b\n"));
add("long-only-delimited", ["--only-delimited", "-f2", "-d:"], B("a:b\nabc\n"));
add("long-complement-abbrev", ["--comp", "-b1"], B("abcdef\n"));
add("long-output-delim-abbrev", ["--out=:", "-b1,3"], B("abcdef\n"));
add("long-zero-abbrev", ["--zero", "--bytes=1"], B("a\0b\0"));
add("combined-nsf", ["-nsf1", "-d:"], B("a:b\nabc\n"));
add("combined-znb", ["-znb1"], B("ab\0"));
add("combined-d-attached", ["-f2", "-d:"], B("a:b\n"));
add("separate-delim", ["-f2", "-d", ":"], B("a:b\n"));
add("attached-delim", ["-f2", "-d:"], B("a:b\n"));
add("permutation", ["a", "-b2"], Buffer.alloc(0), { a: B("abcdef\n") });
add("permutation-fields", ["a", "-f2", "-d:"], Buffer.alloc(0), { a: B("x:y\n") });
add("double-dash-file", ["-b2", "--", "a"], Buffer.alloc(0), { a: B("abcdef\n") });
add("dash-stdin", ["-b2", "-"], B("abc\n"));
add("two-dash-stdin", ["-b1", "-", "-"], B("abc\n"));
add("double-dash-only-stdin", ["-b1", "--"], B("abc\n"));
add("multiple-files", ["-b1", "a", "b"], Buffer.alloc(0), { a: B("abc\n"), b: B("xyz\n") });
add("missing-file", ["-b1", "missing"], B("zzz\n"));
add("missing-then-file", ["-b1", "missing", "a"], Buffer.alloc(0), { a: B("abc\n") });
add("no-operands-stdin", ["-f2", "-d:"], B("a:b\n"));

/* 错误与退出码 */
add("short-bytes-missing-arg", ["-b"], B("abcdef\n"));
add("long-bytes-missing-arg", ["--bytes"], B("abcdef\n"));
add("long-abbrev-missing-arg", ["--byt"], B("abcdef\n"));
add("short-unknown", ["-x"], B("abcdef\n"));
add("short-h-unknown", ["-h"], B("abcdef\n"));
add("long-unknown", ["--foo"], B("abcdef\n"));
add("long-unknown-eq", ["--foo=bar"], B("abcdef\n"));
add("long-ambiguous", ["--c"], B("abcdef\n"));
add("long-noarg-with-value", ["--comp=x"], B("abcdef\n"));
add("no-delimiter-unknown", ["--no-delimiter"], B("abcdef\n"));
add("mode-b-c", ["-b1", "-c1"], B("abcdef\n"));
add("mode-b-b", ["-b1", "-b2"], B("abcdef\n"));
add("delim-with-bytes", ["-b1", "-d:"], B("abcdef\n"));
add("suppress-with-bytes", ["-b1", "-s"], B("abcdef\n"));
add("suppress-without-list", ["-s"], B("abcdef\n"));
add("delim-without-list", ["-d:"], B("abcdef\n"));
add("delim-too-long", ["-f1", "-d::"], B("abcdef\n"));
add("delim-multibyte", ["-f1", "-dä"], B("abcdef\n"));
add("list-zero", ["-b0"], B("abcdef\n"));
add("list-invalid", ["-babc"], B("abcdef\n"));
add("list-multi-dash", ["-b1-2-3"], B("abcdef\n"));
add("list-decreasing", ["-b3-1"], B("abcdef\n"));
add("list-lone-dash", ["-b-"], B("abcdef\n"));
add("list-empty-segment", ["-b1,,2"], B("abcdef\n"));
add("list-trailing-comma", ["-b1,"], B("abcdef\n"));
add("list-empty", ["--bytes="], B("abcdef\n"));
add("list-leading-blank", ["-b", " 1"], B("abcdef\n"));
add("list-blank-separator", ["-b1 2"], B("abcdef\n"));
add("list-plus", ["-b+1"], B("abcdef\n"));
add("list-field-zero", ["-f0"], B("a:b\n"));
add("list-field-invalid", ["-fabc"], B("a:b\n"));
add("list-field-decreasing", ["-f3-1"], B("a:b:c:d\n"));
add("list-field-multi-dash", ["-f1-2-3"], B("a:b\n"));
add("list-too-large-bytes", ["-b99999999999999999999"], B("abcdef\n"));
add("list-too-large-fields", ["-f99999999999999999999"], B("a:b\n"));

/* 超过初始 1024 八位组容量的行，验证记录/输出缓冲真的在长。 */
const longLine = B("x".repeat(3000) + "\n");
add("long-line-bytes", ["-b1-"], longLine);
add("long-line-chars", ["-c1-"], longLine);

/* 不依赖 GNU 的自检：核心行为与 ZerOS 保留的扩展（-c 标量、-n 扩字）。 */
const smoke = [
  { args: ["-b1-3"], stdin: B("abcdef\n"), stdout: B("abc\n"), status: 0 },
  { args: ["-f2", "-d:"], stdin: B("a:b\n"), stdout: B("b\n"), status: 0 },
  { args: ["-b1", "--complement"], stdin: B("abcdef\n"), stdout: B("bcdef\n"), status: 0 },
  { args: ["-z", "-f1", "-d:"], stdin: B("a:b\0c:d\0"), stdout: B("a\0c\0"), status: 0 },
  /* GNU 8.32 的 -c 会切出半个 UTF-8；这里保留按标量。 */
  { args: ["-c1"], stdin: Buffer.from("äö\n", "utf8"), stdout: Buffer.from("ä\n", "utf8"), status: 0 },
  /* GNU 8.32 忽略 -n；这里按已有扩展保留命中任一字节就输出整个标量。 */
  { args: ["-b2", "-n"], stdin: Buffer.from("ä\n", "utf8"), stdout: Buffer.from("ä\n", "utf8"), status: 0 },
  /* -n 与其它模式同用照 GNU 一样被接受并忽略。 */
  { args: ["-c1", "-n"], stdin: B("abc\n"), stdout: B("a\n"), status: 0 },
];

suite("cut", [
  ...cases,
  ...smoke.map((item, index) => ({ ...item, name: `frozen ${index + 1}`, expected: item })),
  { name: "help", args: ["--help"], help: "help", helpTokens: ["Usage: cut", "--complement", "--output-delimiter"] },
  { name: "version", args: ["--version"], check(actual, expected) {
    compare(actual, { ...expected, stdout: "cut (ZerOS Obr) 1.0\n" });
  } },
]);
