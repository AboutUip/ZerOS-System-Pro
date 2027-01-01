import { suite, fixture } from "./gnu-suite.mjs";
import { wireStatus } from "./gnu-vfs.mjs";

const text = (value) => Buffer.from(value, "utf8");
const lines = (...values) => text(values.map((value) => value + "\n").join(""));
const numbered = (start, end) => {
  const parts = [];
  for (let value = start; value <= end; value += 1) parts.push(String(value).padStart(5, "0") + "\n");
  return text(parts.join(""));
};
const binary = Buffer.from(Array.from({ length: 256 }, (_, index) => index));
const many = numbered(0, 49999);
const longLine = Buffer.concat([Buffer.alloc(300000, 0x78), Buffer.from("\n")]);
const fixtures = {
  a: lines(...Array.from({ length: 12 }, (_, index) => `a${index + 1}`)),
  b: lines("b1", "b2"),
  one: text("x\n"),
  empty: text(""),
  nonl: text("a\nb\nc"),
  nul: text("a\0b\0c\0"),
  "nul-nonl": text("a\0b\0c"),
  "newline-only": text("\n"),
  "newlines-3": text("\n\n\n"),
  "z-lines": text("a\nb\0c\nd\0"),
  bin: binary,
  long: longLine,
  many,
  big: Buffer.from(Array.from({ length: 2048 }, (_, index) => 97 + (index % 26))),
  "sub/f": text("subfile\n"),
  "-2": text("dash2\n"),
  "-v": text("dashv\n"),
  "odd name": text("oddspace\n"),
  "odd'name": text("oddsingle\n"),
  "odd$name": text("odddollar\n"),
  "odd`name": text("oddbacktick\n"),
};
const pick = (...names) => names.map((name) => ({ file: name, body: fixtures[name] }));

const cases = [];
const addCase = (name, args, options = {}) => {
  cases.push({ name, args, fixture: [], ...options });
};

/* 帮助、版本：单独核对。 */
addCase("help", ["--help"], { helpVersion: true });
addCase("help-prefix", ["--hel"], { helpVersion: true });
addCase("version", ["--version"], { helpVersion: true });
addCase("version-prefix", ["--vers"], { helpVersion: true });
addCase("help-after-missing", ["missing", "--help"], { helpVersion: true });
addCase("version-after-missing", ["missing", "--version"], { helpVersion: true });

/* 基本输入、文件头、多文件、缺文件、目录。 */
addCase("default-stdin", [], { input: numbered(0, 14) });
addCase("default-stdin-short", [], { input: text("a\nb\n") });
addCase("verbose-stdin", ["-v"], { input: text("i1\ni2\n") });
addCase("stdin-and-file", ["-", "b"], { fixture: pick("b"), input: text("i1\ni2\n") });
addCase("file-and-stdin", ["a", "-"], { fixture: pick("a"), input: text("i1\n") });
addCase("two-stdin", ["-", "-"], { input: text("a\nb\n") });
addCase("dash-only", ["-"], { input: text("s1\ns2\n") });
addCase("empty-file", ["empty"], { fixture: pick("empty") });
addCase("one-line", ["one"], { fixture: pick("one") });
addCase("twelve-lines", ["a"], { fixture: pick("a") });
addCase("nine-lines", ["nine"], { fixture: [...pick("a"), { file: "nine", body: numbered(1, 9) }] });
addCase("ten-lines", ["ten"], { fixture: [...pick("a"), { file: "ten", body: numbered(1, 10) }] });
addCase("no-trailing-newline", ["nonl"], { fixture: pick("nonl") });
addCase("multi", ["a", "b"], { fixture: pick("a", "b") });
addCase("multi-quiet", ["-q", "a", "b"], { fixture: pick("a", "b") });
addCase("multi-silent", ["--silent", "a", "b"], { fixture: pick("a", "b") });
addCase("verbose-single", ["-v", "one"], { fixture: pick("one") });
addCase("q-then-v", ["-q", "-v", "one"], { fixture: pick("one") });
addCase("v-then-q", ["-v", "-q", "one"], { fixture: pick("one") });
addCase("missing-first", ["missing", "b"], { fixture: pick("b") });
addCase("missing-middle", ["a", "missing", "b"], { fixture: pick("a", "b") });
addCase("missing-only", ["missing"]);
addCase("missing-quiet", ["-q", "missing", "b"], { fixture: pick("b") });
addCase("dir-and-file", ["d", "b"], { fixture: [...pick("b"), { dir: "d" }] });
addCase("dir-only", ["d"], { fixture: [{ dir: "d" }] });
addCase("dir-middle-file", ["a", "d", "b"], { fixture: [...pick("a", "b"), { dir: "d" }] });
addCase("dir-and-missing-and-file", ["d", "missing", "b"], { fixture: [...pick("b"), { dir: "d" }] });
addCase("three-files", ["a", "b", "one"], { fixture: pick("a", "b", "one") });
addCase("same-file-twice", ["a", "a"], { fixture: pick("a") });
addCase("empty-file-multi", ["empty", "b"], { fixture: pick("empty", "b") });
addCase("verbose-missing", ["-v", "missing"]);
addCase("empty-operand", [""]);
addCase("subdir-file", ["sub/f"], { fixture: pick("sub/f") });
addCase("subdir-and-file", ["sub/f", "b"], { fixture: pick("sub/f", "b") });
addCase("odd-space-header", ["-v", "odd name"], { fixture: pick("odd name") });
addCase("odd-single-header", ["-v", "odd'name"], { fixture: pick("odd'name") });
addCase("odd-dollar-header", ["-v", "odd$name"], { fixture: pick("odd$name") });
addCase("odd-backtick-header", ["-v", "odd`name"], { fixture: pick("odd`name") });
addCase("odd-space-multi", ["odd name", "one"], { fixture: pick("odd name", "one") });
addCase("missing-name-space", ["mis sing"]);
addCase("missing-name-single-quote", ["mis'name"]);
addCase("missing-name-double-quote", ['mis"name']);
addCase("missing-name-backslash", ["mis\\name"]);
addCase("missing-name-dollar", ["mis$name"]);
addCase("missing-name-backtick", ["mis`name"]);
addCase("missing-name-newline", ["mis\nname"]);
addCase("missing-name-tab", ["mis\tname"]);
addCase("missing-name-control", ["mis\u0001name"]);
addCase("dir-space-error", ["d d"], { fixture: [{ dir: "d d" }] });
addCase("dir-single-quote-error", ["d'd"], { fixture: [{ dir: "d'd" }] });

/* 选项解析：-n/-c 的粘连、紧贴、长选项、前缀、等号、旧式 -NUM、--、置换。 */
addCase("n-separate", ["-n", "2", "a"], { fixture: pick("a") });
addCase("n-attached", ["-n2", "a"], { fixture: pick("a") });
addCase("n-neg-separate", ["-n", "-2", "a"], { fixture: pick("a") });
addCase("n-neg-attached", ["-n-2", "a"], { fixture: pick("a") });
addCase("lines-equals", ["--lines=3", "a"], { fixture: pick("a") });
addCase("lines-space", ["--lines", "3", "a"], { fixture: pick("a") });
addCase("lines-neg-equals", ["--lines=-2", "a"], { fixture: pick("a") });
addCase("lines-plus", ["--lines=+3", "a"], { fixture: pick("a") });
addCase("lines-leading-space", ["--lines= 3", "a"], { fixture: pick("a") });
addCase("lines-suffix-k", ["-n", "k", "many"], { fixture: pick("many") });
addCase("lines-suffix-1k", ["-n", "1k", "a"], { fixture: pick("a") });
addCase("c-separate", ["-c", "3", "a"], { fixture: pick("a") });
addCase("c-attached", ["-c3", "a"], { fixture: pick("a") });
addCase("c-neg-separate", ["-c", "-3", "a"], { fixture: pick("a") });
addCase("c-neg-attached", ["-c-3", "a"], { fixture: pick("a") });
addCase("bytes-equals", ["--bytes=3", "a"], { fixture: pick("a") });
addCase("bytes-space", ["--bytes", "3", "a"], { fixture: pick("a") });
addCase("bytes-neg-equals", ["--bytes=-3", "a"], { fixture: pick("a") });
addCase("bytes-neg-space", ["--bytes", "-3", "a"], { fixture: pick("a") });
addCase("bytes-suffix-b", ["-c", "1b", "big"], { fixture: pick("big") });
addCase("bytes-suffix-k", ["-c", "1k", "big"], { fixture: pick("big") });
addCase("bytes-suffix-K", ["-c", "1K", "big"], { fixture: pick("big") });
addCase("bytes-suffix-kB", ["-c", "1kB", "big"], { fixture: pick("big") });
addCase("bytes-suffix-KB", ["-c", "1KB", "big"], { fixture: pick("big") });
addCase("bytes-suffix-KiB", ["-c", "1KiB", "big"], { fixture: pick("big") });
addCase("bytes-suffix-m", ["-c", "1m", "big"], { fixture: pick("big") });
addCase("bytes-suffix-M", ["-c", "1M", "big"], { fixture: pick("big") });
addCase("bytes-suffix-MB", ["-c", "1MB", "big"], { fixture: pick("big") });
addCase("bytes-suffix-MiB", ["-c", "1MiB", "big"], { fixture: pick("big") });
addCase("bytes-suffix-G", ["-c", "1G", "big"], { fixture: pick("big") });
addCase("bytes-suffix-T", ["-c", "1T", "big"], { fixture: pick("big") });
addCase("bytes-suffix-P", ["-c", "1P", "big"], { fixture: pick("big") });
addCase("bytes-suffix-E", ["-c", "1E", "big"], { fixture: pick("big") });
addCase("bytes-suffix-15E", ["-c", "15E", "big"], { fixture: pick("big") });
addCase("bytes-suffix-0Y", ["-c", "0Y", "big"], { fixture: pick("big") });
addCase("bytes-suffix-0Z", ["-c", "0Z", "big"], { fixture: pick("big") });
addCase("bytes-suffix-lower-m", ["-c", "2m", "big"], { fixture: pick("big") });
addCase("bytes-suffix-lower-k", ["-c", "2k", "big"], { fixture: pick("big") });
addCase("bytes-suffix-only-k", ["-c", "k", "big"], { fixture: pick("big") });
addCase("bytes-suffix-only-b", ["-c", "b", "big"], { fixture: pick("big") });
addCase("bytes-suffix-only-KiB", ["-c", "KiB", "big"], { fixture: pick("big") });
addCase("bytes-suffix-only-space", ["-c", "  kB", "a"], { fixture: pick("a") });
addCase("bytes-suffix-only-plus", ["-c", "+k", "a"], { fixture: pick("a") });
addCase("bytes-neg-suffix", ["-c", "-k", "big"], { fixture: pick("big") });
addCase("bytes-leading-space", ["-c", " 3", "a"], { fixture: pick("a") });
addCase("bytes-plus", ["-c", "+3", "a"], { fixture: pick("a") });
addCase("bytes-trailing-space", ["-c", "3 ", "a"], { fixture: pick("a") });
addCase("bytes-empty-number", ["-c", "", "a"], { fixture: pick("a") });
addCase("bytes-dash-number", ["-c", "-", "a"], { fixture: pick("a") });
addCase("bytes-neg-x", ["-c", "-x", "a"], { fixture: pick("a") });
addCase("bytes-double-dash3", ["-c", "--3", "a"], { fixture: pick("a") });
addCase("bytes-long-dash-empty", ["--bytes=-", "a"], { fixture: pick("a") });
addCase("bytes-long-dash-x", ["--bytes=-x", "a"], { fixture: pick("a") });
addCase("bytes-long-double-dash3", ["--bytes=--3", "a"], { fixture: pick("a") });
addCase("bytes-long-neg-space3", ["--bytes=- 3", "a"], { fixture: pick("a") });
addCase("bytes-invalid-B", ["-c", "1B", "a"], { fixture: pick("a") });
addCase("bytes-invalid-g", ["-c", "1g", "a"], { fixture: pick("a") });
addCase("bytes-invalid-t", ["-c", "1t", "a"], { fixture: pick("a") });
addCase("bytes-invalid-p", ["-c", "1p", "a"], { fixture: pick("a") });
addCase("bytes-invalid-e", ["-c", "1e", "a"], { fixture: pick("a") });
addCase("bytes-invalid-z", ["-c", "1z", "a"], { fixture: pick("a") });
addCase("bytes-invalid-y", ["-c", "1y", "a"], { fixture: pick("a") });
addCase("bytes-invalid-B-suffix", ["-c", "1B", "a"], { fixture: pick("a") });
addCase("bytes-invalid-Ki", ["-c", "1Ki", "a"], { fixture: pick("a") });
addCase("bytes-invalid-Kib", ["-c", "1Kib", "a"], { fixture: pick("a") });
addCase("bytes-invalid-KBx", ["-c", "1KBx", "a"], { fixture: pick("a") });
addCase("bytes-invalid-space-inside", ["-c", "1 kB", "a"], { fixture: pick("a") });
addCase("bytes-invalid-x", ["-c", "1x", "a"], { fixture: pick("a") });
addCase("bytes-invalid-K", ["-c", "1K", "a"], { fixture: pick("a") });
addCase("bytes-max-uintmax", ["-c", "18446744073709551615", "big"], { fixture: pick("big") });
addCase("lines-max-uintmax", ["-n", "18446744073709551615", "a"], { fixture: pick("a") });
addCase("bytes-units-overflow", ["-c", "18446744073709551616", "a"], { fixture: pick("a") });
addCase("lines-units-overflow", ["-n", "18446744073709551616", "a"], { fixture: pick("a") });
addCase("bytes-Z-overflow", ["-c", "1Z", "a"], { fixture: pick("a") });
addCase("bytes-Y-overflow", ["-c", "1Y", "a"], { fixture: pick("a") });
addCase("bytes-YB-overflow", ["-c", "1YB", "a"], { fixture: pick("a") });
addCase("lines-16E-overflow", ["-n", "16E", "a"], { fixture: pick("a") });
addCase("bytes-overflow-invalid-suffix", ["-c", "99999999999999999999999x", "a"], { fixture: pick("a") });
addCase("bytes-neg-max-uintmax", ["-c", "-18446744073709551615", "a"], { fixture: pick("a") });
addCase("bytes-neg-2pow63", ["-c", "-9223372036854775808", "a"], { fixture: pick("a") });
addCase("bytes-neg-longmax", ["-c", "-9223372036854775807", "a"], { fixture: pick("a") });
addCase("bytes-neg-9E", ["-c", "-9E", "a"], { fixture: pick("a") });
addCase("bytes-neg-8E", ["-c", "-8E", "a"], { fixture: pick("a") });
addCase("bytes-neg-9EB", ["-c", "-9EB", "a"], { fixture: pick("a") });
addCase("bytes-neg-10E", ["-c", "-10E", "a"], { fixture: pick("a") });
addCase("bytes-neg-9E-space", ["-c", "-9E", "big"], { fixture: pick("big") });
addCase("bytes-neg-0E", ["-c", "-0E", "a"], { fixture: pick("a") });
addCase("bytes-neg-1k", ["-c", "-1k", "big"], { fixture: pick("big") });
addCase("n-missing-arg", ["-n"], { diag: true });
addCase("c-missing-arg", ["-c"], { diag: true });
addCase("lines-missing-arg", ["--lines"], { diag: true });
addCase("bytes-missing-arg", ["--bytes"], { diag: true });
addCase("old-2", ["-2", "a"], { fixture: pick("a") });
addCase("old-2c", ["-2c", "a"], { fixture: pick("a") });
addCase("old-2l", ["-2l", "a"], { fixture: pick("a") });
addCase("old-2q", ["-2q", "a", "b"], { fixture: pick("a", "b") });
addCase("old-2v", ["-2v", "one"], { fixture: pick("one") });
addCase("old-2b", ["-2b", "big"], { fixture: pick("big") });
addCase("old-2k", ["-2k", "big"], { fixture: pick("big") });
addCase("old-2m", ["-2m", "big"], { fixture: pick("big") });
addCase("old-2K", ["-2K", "a"], { fixture: pick("a") });
addCase("old-2M", ["-2M", "a"], { fixture: pick("a") });
addCase("old-1x", ["-1x", "a"], { fixture: pick("a") });
addCase("old-0", ["-0", "a"], { fixture: pick("a") });
addCase("old-0c", ["-0c", "a"], { fixture: pick("a") });
addCase("old-2lq", ["-2lq", "one", "a"], { fixture: pick("one", "a") });
addCase("old-2qv", ["-2qv", "a"], { fixture: pick("a") });
addCase("old-2vq", ["-2vq", "a"], { fixture: pick("a") });
addCase("old-after-operand", ["a", "-2"], { fixture: pick("a") });
addCase("old-after-quiet", ["-q", "-2", "a"], { fixture: pick("a") });
addCase("old-then-n", ["-2", "-n2", "a"], { fixture: pick("a") });
addCase("old-overflow-b", ["-9999999999999999999999b", "a"], { fixture: pick("a") });
addCase("old-overflow-lines", ["-9999999999999999999999", "a"], { fixture: pick("a") });
addCase("double-dash", ["--", "a", "b"], { fixture: pick("a", "b") });
addCase("double-dash-missing", ["--", "-2", "a"], { fixture: pick("a") });
addCase("double-dash-file-2", ["--", "-2"], { fixture: pick("-2") });
addCase("double-dash-file-v", ["--", "-v"], { fixture: pick("-v") });
addCase("double-dash-v-first", ["-v", "--", "a", "b"], { fixture: pick("a", "b") });
addCase("double-dash-after-operand", ["a", "--", "-v"], { fixture: pick("a", "-v") });
addCase("permute-v", ["a", "-v"], { fixture: pick("a") });
addCase("permute-bytes", ["a", "--bytes=2"], { fixture: pick("a") });
addCase("permute-n", ["a", "-n2", "b"], { fixture: pick("a", "b") });
addCase("permute-v-q", ["-v", "a", "-q", "b"], { fixture: pick("a", "b") });
addCase("short-qv", ["-qv", "a", "b"], { fixture: pick("a", "b") });
addCase("short-vq", ["-vq", "a", "b"], { fixture: pick("a", "b") });
addCase("short-zn1", ["-zn1", "nul"], { fixture: pick("nul") });
addCase("short-n1z", ["-n1z", "a"], { fixture: pick("a") });
addCase("short-vn2", ["-vn2", "one"], { fixture: pick("one") });
addCase("short-n2v", ["-n2v", "one"], { fixture: pick("one") });
addCase("short-qvz", ["-qvz", "a"], { fixture: pick("a") });
addCase("short-unknown-x", ["-x", "a"], { fixture: pick("a"), diag: true });
addCase("short-unknown-qx", ["-qx", "a"], { fixture: pick("a"), diag: true });
addCase("short-unknown-h", ["-h", "a"], { fixture: pick("a"), diag: true });
addCase("short-unknown-d", ["-d", "a"], { fixture: pick("a"), diag: true });
addCase("long-q", ["--q", "a", "b"], { fixture: pick("a", "b") });
addCase("long-s", ["--s", "a", "b"], { fixture: pick("a", "b") });
addCase("long-b-prefix", ["--b", "2", "a"], { fixture: pick("a") });
addCase("long-l-prefix", ["--l", "2", "a"], { fixture: pick("a") });
addCase("long-verb-prefix", ["--verb", "a", "b"], { fixture: pick("a", "b") });
addCase("long-z-prefix", ["--z", "nul"], { fixture: pick("nul") });
addCase("long-zer-prefix", ["--zer", "nul"], { fixture: pick("nul") });
addCase("long-unknown", ["--bogus", "a"], { fixture: pick("a"), diag: true });
addCase("long-unknown-value", ["--bogus=x", "a"], { fixture: pick("a"), diag: true });
addCase("long-ambiguous-v", ["--v", "a", "b"], { fixture: pick("a", "b"), diag: true });
addCase("long-ambiguous-ver", ["--ver", "a", "b"], { fixture: pick("a", "b"), diag: true });
addCase("long-ambiguous-empty", ["--=x", "a"], { fixture: pick("a"), diag: true });
addCase("long-help-value", ["--help=x"], { diag: true });
addCase("long-hel-value", ["--hel=x"], { diag: true });
addCase("long-verbose-value", ["--verbose=x", "a"], { fixture: pick("a"), diag: true });
addCase("long-quiet-value", ["--quiet=x", "a"], { fixture: pick("a"), diag: true });
addCase("long-silent-value", ["--silent=x", "a"], { fixture: pick("a"), diag: true });
addCase("long-zero-value", ["--zero-terminated=x", "a"], { fixture: pick("a"), diag: true });
addCase("long-verb-value", ["--verb=x", "a"], { fixture: pick("a"), diag: true });
addCase("hidden-presume", ["---presume-input-pipe", "-n", "-1", "a"], { fixture: pick("a") });
addCase("hidden-presume-prefix", ["---presume", "-n", "-1", "a"], { fixture: pick("a") });
addCase("hidden-prefix", ["---p", "a"], { fixture: pick("a") });
addCase("hidden-double-dash", ["--presume-input-pipe", "a"], { fixture: pick("a"), diag: true });
addCase("hidden-value", ["---presume-input-pipe=x", "a"], { fixture: pick("a"), diag: true });

/* 数值边界与零。 */
addCase("n-zero", ["-n", "0", "a"], { fixture: pick("a") });
addCase("n-zero-attached", ["-n0", "a"], { fixture: pick("a") });
addCase("n-neg-zero", ["-n", "-0", "a"], { fixture: pick("a") });
addCase("n-neg-zero-attached", ["-n-0", "a"], { fixture: pick("a") });
addCase("c-zero", ["-c", "0", "a"], { fixture: pick("a") });
addCase("c-zero-attached", ["-c0", "a"], { fixture: pick("a") });
addCase("c-neg-zero", ["-c", "-0", "a"], { fixture: pick("a") });
addCase("n-1", ["-n", "1", "a"], { fixture: pick("a") });
addCase("n-9", ["-n", "9", "a"], { fixture: pick("a") });
addCase("n-10", ["-n", "10", "a"], { fixture: pick("a") });
addCase("n-11", ["-n", "11", "a"], { fixture: pick("a") });
addCase("n-12", ["-n", "12", "a"], { fixture: pick("a") });
addCase("n-13", ["-n", "13", "a"], { fixture: pick("a") });
addCase("n-neg-1", ["-n", "-1", "a"], { fixture: pick("a") });
addCase("n-neg-2", ["-n", "-2", "a"], { fixture: pick("a") });
addCase("n-neg-11", ["-n", "-11", "a"], { fixture: pick("a") });
addCase("n-neg-12", ["-n", "-12", "a"], { fixture: pick("a") });
addCase("n-neg-13", ["-n", "-13", "a"], { fixture: pick("a") });
addCase("c-1", ["-c", "1", "a"], { fixture: pick("a") });
addCase("c-35", ["-c", "35", "a"], { fixture: pick("a") });
addCase("c-36", ["-c", "36", "a"], { fixture: pick("a") });
addCase("c-37", ["-c", "37", "a"], { fixture: pick("a") });
addCase("c-neg-1", ["-c", "-1", "a"], { fixture: pick("a") });
addCase("c-neg-35", ["-c", "-35", "a"], { fixture: pick("a") });
addCase("c-neg-36", ["-c", "-36", "a"], { fixture: pick("a") });
addCase("c-neg-37", ["-c", "-37", "a"], { fixture: pick("a") });
addCase("empty-n1", ["-n", "1", "empty"], { fixture: pick("empty") });
addCase("empty-n-neg1", ["-n", "-1", "empty"], { fixture: pick("empty") });
addCase("empty-c1", ["-c", "1", "empty"], { fixture: pick("empty") });
addCase("empty-c-neg1", ["-c", "-1", "empty"], { fixture: pick("empty") });
addCase("nonl-n1", ["-n", "1", "nonl"], { fixture: pick("nonl") });
addCase("nonl-n2", ["-n", "2", "nonl"], { fixture: pick("nonl") });
addCase("nonl-n3", ["-n", "3", "nonl"], { fixture: pick("nonl") });
addCase("nonl-n4", ["-n", "4", "nonl"], { fixture: pick("nonl") });
addCase("nonl-n-neg1", ["-n", "-1", "nonl"], { fixture: pick("nonl") });
addCase("nonl-n-neg2", ["-n", "-2", "nonl"], { fixture: pick("nonl") });
addCase("nonl-n-neg3", ["-n", "-3", "nonl"], { fixture: pick("nonl") });
addCase("nonl-n-neg4", ["-n", "-4", "nonl"], { fixture: pick("nonl") });
addCase("nonl-c-neg1", ["-c", "-1", "nonl"], { fixture: pick("nonl") });
addCase("nonl-c1", ["-c", "1", "nonl"], { fixture: pick("nonl") });
addCase("newline-only-n1", ["-n", "1", "newline-only"], { fixture: pick("newline-only") });
addCase("newline-only-n-neg1", ["-n", "-1", "newline-only"], { fixture: pick("newline-only") });
addCase("newlines3-n1", ["-n", "1", "newlines-3"], { fixture: pick("newlines-3") });
addCase("newlines3-n-neg1", ["-n", "-1", "newlines-3"], { fixture: pick("newlines-3") });
addCase("newlines3-n-neg2", ["-n", "-2", "newlines-3"], { fixture: pick("newlines-3") });
addCase("newlines3-n-neg3", ["-n", "-3", "newlines-3"], { fixture: pick("newlines-3") });
addCase("newlines3-c-neg1", ["-c", "-1", "newlines-3"], { fixture: pick("newlines-3") });

/* NUL 记录。 */
addCase("z-default", ["-z", "nul"], { fixture: pick("nul") });
addCase("z-n1", ["-z", "-n", "1", "nul"], { fixture: pick("nul") });
addCase("z-n2", ["-z", "-n", "2", "nul"], { fixture: pick("nul") });
addCase("z-n-neg1", ["-z", "-n", "-1", "nul"], { fixture: pick("nul") });
addCase("z-n-neg2", ["-z", "-n", "-2", "nul"], { fixture: pick("nul") });
addCase("z-n0", ["-z", "-n", "0", "nul"], { fixture: pick("nul") });
addCase("z-n-neg0", ["-z", "-n", "-0", "nul"], { fixture: pick("nul") });
addCase("z-nonl-n1", ["-z", "-n", "1", "nul-nonl"], { fixture: pick("nul-nonl") });
addCase("z-nonl-n2", ["-z", "-n", "2", "nul-nonl"], { fixture: pick("nul-nonl") });
addCase("z-nonl-n3", ["-z", "-n", "3", "nul-nonl"], { fixture: pick("nul-nonl") });
addCase("z-nonl-n4", ["-z", "-n", "4", "nul-nonl"], { fixture: pick("nul-nonl") });
addCase("z-nonl-n-neg1", ["-z", "-n", "-1", "nul-nonl"], { fixture: pick("nul-nonl") });
addCase("z-nonl-n-neg2", ["-z", "-n", "-2", "nul-nonl"], { fixture: pick("nul-nonl") });
addCase("z-nonl-n-neg3", ["-z", "-n", "-3", "nul-nonl"], { fixture: pick("nul-nonl") });
addCase("z-c3", ["-z", "-c", "3", "nul"], { fixture: pick("nul") });
addCase("z-c-neg2", ["-z", "-c", "-2", "nul"], { fixture: pick("nul") });
addCase("z-verbose", ["-z", "-v", "nul"], { fixture: pick("nul") });
addCase("z-long", ["--zero-terminated", "-n1", "nul"], { fixture: pick("nul") });
addCase("z-lines-n1", ["-z", "-n", "1", "z-lines"], { fixture: pick("z-lines") });
addCase("z-lines-n-neg1", ["-z", "-n", "-1", "z-lines"], { fixture: pick("z-lines") });
addCase("z-stdin", ["-z", "-n", "2"], { input: text("a\0b\0c\0") });
addCase("z-stdin-neg", ["-z", "-n", "-1"], { input: text("a\0b\0c\0") });

/* 二进制与 NUL 字节。 */
addCase("binary-c256", ["-c", "256", "bin"], { fixture: pick("bin") });
addCase("binary-c-neg10", ["-c", "-10", "bin"], { fixture: pick("bin") });
addCase("binary-n1", ["-n", "1", "bin"], { fixture: pick("bin") });
addCase("binary-n-neg1", ["-n", "-1", "bin"], { fixture: pick("bin") });
addCase("binary-z-n1", ["-z", "-n", "1", "bin"], { fixture: pick("bin") });
addCase("binary-c-4096", ["-c", "4096", "bin"], { fixture: pick("bin") });

/* 长行、跨块输入。 */
addCase("long-n1", ["-n", "1", "long"], { fixture: pick("long") });
addCase("long-n2", ["-n", "2", "long"], { fixture: pick("long") });
addCase("long-c-neg1", ["-c", "-1", "long"], { fixture: pick("long") });
addCase("long-c-131072", ["-c", "131072", "long"], { fixture: pick("long") });
addCase("long-c-262145", ["-c", "262145", "long"], { fixture: pick("long") });
addCase("long-n-neg1", ["-n", "-1", "long"], { fixture: pick("long") });
addCase("many-n10", ["-n", "10", "many"], { fixture: pick("many") });
addCase("many-n30000", ["-n", "30000", "many"], { fixture: pick("many") });
addCase("many-n50000", ["-n", "50000", "many"], { fixture: pick("many") });
addCase("many-n50001", ["-n", "50001", "many"], { fixture: pick("many") });
addCase("many-n-neg10", ["-n", "-10", "many"], { fixture: pick("many") });
addCase("many-n-neg30000", ["-n", "-30000", "many"], { fixture: pick("many") });
addCase("many-n-neg50000", ["-n", "-50000", "many"], { fixture: pick("many") });
addCase("many-n-neg50001", ["-n", "-50001", "many"], { fixture: pick("many") });
addCase("many-c100000", ["-c", "100000", "many"], { fixture: pick("many") });
addCase("many-c-neg100000", ["-c", "-100000", "many"], { fixture: pick("many") });
addCase("many-c-neg300000", ["-c", "-300000", "many"], { fixture: pick("many") });
addCase("many-c-neg299999", ["-c", "-299999", "many"], { fixture: pick("many") });
addCase("many-c300001", ["-c", "300001", "many"], { fixture: pick("many") });
addCase("stdin-many-n10", ["-n", "10"], { input: many });
addCase("stdin-many-n30000", ["-n", "30000"], { input: many });
addCase("stdin-many-n-neg10", ["-n", "-10"], { input: many });
addCase("stdin-many-c100000", ["-c", "100000"], { input: many });
addCase("stdin-many-c-neg100000", ["-c", "-100000"], { input: many });
addCase("stdin-many-c-neg299999", ["-c", "-299999"], { input: many });
addCase("stdin-long-n1", ["-n", "1"], { input: longLine });
addCase("stdin-long-c-neg1", ["-c", "-1"], { input: longLine });

/* 短读：宿主每次从 stdin 只交付 3 字节；结果仍须与 GNU 完整管道一致。 */
addCase("shortread-default", [], { input: numbered(0, 14), stdinChunk: 3 });
addCase("shortread-c5", ["-c", "5"], { input: text("a\nb\nc\nd\n"), stdinChunk: 3 });
addCase("shortread-n-neg1", ["-n", "-1"], { input: text("a\nb\nc\nd\n"), stdinChunk: 3 });
addCase("shortread-c-neg2", ["-c", "-2"], { input: text("a\nb\nc\nd\n"), stdinChunk: 3 });
addCase("shortread-z-n2", ["-z", "-n", "2"], { input: text("a\0b\0c\0"), stdinChunk: 3 });
addCase("shortread-many-neg10", ["-n", "-10"], { input: many, stdinChunk: 8191 });

/* 打开/读错误：目录与缺失已与 GNU 对照；权限拒绝/EIO 走宿主专项。 */
addCase("host-permission-denied", ["locked"], {
  fixture: [{ file: "locked", body: "x\n" }],
  hostOnly: true,
  openDenied: ["locked"],
  expectedHost: {
    status: 1,
    stdout: "",
    stderr: "head: cannot open 'locked' for reading: Permission denied\n",
  },
});
addCase("host-read-error-continue", ["bad", "good"], {
  fixture: [{ file: "bad", body: "x\n" }, { file: "good", body: "good\n" }],
  hostOnly: true,
  readError: ["bad"],
  expectedHost: {
    status: 1,
    stdout: "==> bad <==\n\n==> good <==\ngood\n",
    stderr: "head: error reading 'bad': Input/output error\n",
  },
});
addCase("host-stdin-read-error", ["-"], {
  input: text("x\n"),
  hostOnly: true,
  stdinReadError: true,
  expectedHost: {
    status: 1,
    stdout: "",
    stderr: "head: error reading 'standard input': Input/output error\n",
  },
});

suite("head", cases.map(item => ({ ...item, ...fixture(item.fixture), stdin: item.input,
  pathErrors: { open: Object.fromEntries((item.openDenied ?? []).map(name => [`/${name}`, wireStatus.access])) },
  readErrors: item.readError, readError: item.stdinReadError, expected: item.expectedHost,
  exactHelp: "8.32", help: item.helpVersion ? item.name.startsWith("version") ? "version" : "help" : undefined,
  diagnostic: item.diag && process.platform !== "win32" ? "getopt" : undefined,
})));
