import assert from "node:assert/strict";
import { suite, compare, equalBytes, fixture } from "./gnu-suite.mjs";
import { wireStatus } from "./gnu-vfs.mjs";

function normalizeStderr(buffer) {
  return buffer.toString("latin1").replace(/(copied, )[^,\n]+( s, )[^\n]*/g, "$1<time>$2<rate>");
}
const cases = [];
const addCase = (name, args, options = {}) => cases.push({ name, args, fixture: [], ...options });
const file = (name, body = "x") => ({ file: name, body });
const dir = (name) => ({ dir: name });
const B = (values) => Buffer.from(values);
const zeros = (count) => Buffer.alloc(count, 0);

/* 经典复制、空输入、stdin/stdout 与块的聚合。 */
addCase("copy-default", ["if=in", "of=out"], { fixture: [file("in", "hello world\n")] });
addCase("copy-binary", ["if=in", "of=out"], {
  fixture: [file("in", Buffer.concat([Buffer.from(Array.from({ length: 256 }, (_, i) => i)), B([0, 255, 10, 13, 0, 65])]))],
});
addCase("copy-empty", ["if=in", "of=out"], { fixture: [file("in", "")] });
addCase("stdin-stdout", [], { stdin: Buffer.from("abc\n") });
addCase("stdin-to-file", ["of=out", "bs=2", "count=2"], { stdin: Buffer.from("abcdef") });
addCase("file-to-stdout", ["if=in", "bs=3"], { fixture: [file("in", "abcdefg")] });
addCase("bs-count", ["if=in", "of=out", "bs=4", "count=2"], { fixture: [file("in", "abcdefghij")] });
addCase("bs-overrides-after", ["if=in", "of=out", "ibs=2", "obs=3", "bs=4", "count=2"], { fixture: [file("in", "abcdefghij")] });
addCase("bs-overrides-before", ["if=in", "of=out", "bs=4", "ibs=2", "obs=3", "count=2"], { fixture: [file("in", "abcdefghij")] });
addCase("ibs-obs", ["if=in", "of=out", "ibs=2", "obs=3"], { fixture: [file("in", "abcdefg")] });
addCase("ibs-gt-obs", ["if=in", "of=out", "ibs=5", "obs=2"], { fixture: [file("in", "abcdefghijkl")] });
addCase("obs-gt-ibs", ["if=in", "of=out", "ibs=2", "obs=5"], { fixture: [file("in", "abcdefghijkl")] });
addCase("count-zero-truncates", ["if=in", "of=out", "count=0"], { fixture: [file("in", "abc"), file("out", "OLD")] });
addCase("count-blocks", ["if=in", "of=out", "bs=3", "count=2"], { fixture: [file("in", "abcdefgh")] });
addCase("skip-blocks", ["if=in", "of=out", "bs=4", "skip=2"], { fixture: [file("in", "ABCDEFGHIJ")] });
addCase("skip-bytes", ["if=in", "of=out", "bs=4", "skip=6", "iflag=skip_bytes"], { fixture: [file("in", "ABCDEFGHIJ")] });
addCase("skip-bytes-partial", ["if=in", "of=out", "bs=4", "skip=5", "iflag=skip_bytes"], { fixture: [file("in", "ABCDEFGHIJ")] });
addCase("skip-count-bytes", ["if=in", "of=out", "bs=4", "skip=3", "count=5", "iflag=skip_bytes,count_bytes"], {
  fixture: [file("in", "ABCDEFGHIJKLMN")],
});
addCase("count-bytes", ["if=in", "of=out", "bs=4", "count=6", "iflag=count_bytes"], { fixture: [file("in", "ABCDEFGHIJKLMN")] });
addCase("skip-past-eof", ["if=in", "of=out", "bs=2", "skip=5"], { fixture: [file("in", "ABCD")] });
addCase("skip-past-eof-stdin", ["of=out", "bs=2", "skip=5"], { stdin: Buffer.from("ABCD") });
addCase("stdin-skip", ["of=out", "bs=2", "skip=1"], { stdin: Buffer.from("ABCD") });
addCase("skip-to-eof", ["if=in", "of=out", "bs=2", "skip=2"], { fixture: [file("in", "ABCD")] });

/* seek：新文件、已有文件保留前段、seek_bytes、obs 单位。 */
addCase("seek-new", ["if=in", "of=out", "bs=2", "seek=2"], { fixture: [file("in", "ABCD")] });
addCase("seek-existing", ["if=in", "of=out", "bs=2", "seek=2"], { fixture: [file("in", "AB"), file("out", "OLDOLDOLD")] });
addCase("seek-existing-empty-input", ["if=in", "of=out", "bs=2", "seek=2"], { fixture: [file("in", ""), file("out", "OLDLONGDATA")] });
addCase("seek-bytes", ["if=in", "of=out", "bs=2", "seek=3", "oflag=seek_bytes"], { fixture: [file("in", "ABCD")] });
addCase("seek-bytes-existing", ["if=in", "of=out", "bs=2", "seek=1", "oflag=seek_bytes"], { fixture: [file("in", "AB"), file("out", "OLDLONGDATA")] });
addCase("seek-obs3", ["if=in", "of=out", "ibs=2", "obs=3", "seek=2"], { fixture: [file("in", "ABCD")] });
addCase("seek-and-copy", ["if=in", "of=out", "bs=1", "seek=3", "oflag=seek_bytes"], { fixture: [file("in", "XYZ")] });

/* 数值后缀、只写后缀与 NxM 连乘：用 count=0 + seek=1 让输出文件大小等于 obs。 */
const suffixSizes = [
  ["c", 1], ["w", 2], ["b", 512], ["k", 1024], ["K", 1024], ["kB", 1000],
  ["KB", 1000], ["KiB", 1024], ["MB", 1000000], ["M", 1048576], ["MiB", 1048576],
];
for (const [spec, size] of suffixSizes) {
  addCase(`suffix-${spec}`, ["count=0", `obs=${spec}`, "seek=1", "of=out", "status=none"], {
    assertOutSize: { name: "out", size },
  });
}
for (const [spec, size] of [["2x3", 6], ["2x3x4", 24], ["1Kx2", 2048], ["2Kx3", 6144], ["2x512", 1024]]) {
  addCase(`multiply-${spec}`, ["count=0", `obs=${spec}`, "seek=1", "of=out", "status=none"], {
    assertOutSize: { name: "out", size },
  });
}
for (const [spec, size] of [["k", 1024], ["K", 1024], ["c", 1], ["b", 512], ["w", 2]]) {
  addCase(`suffix-alone-${spec}`, ["count=0", `obs=${spec}`, "seek=1", "of=out", "status=none"], {
    assertOutSize: { name: "out", size },
  });
}
addCase("suffix-bs-1k-copy", ["if=in", "of=out", "bs=1k"], { fixture: [file("in", Buffer.alloc(3000, 97))] });
addCase("suffix-bs-1kB-copy", ["if=in", "of=out", "bs=1kB"], { fixture: [file("in", Buffer.alloc(2500, 97))] });
addCase("suffix-bs-multiply-copy", ["if=in", "of=out", "bs=2x3", "count=1"], { fixture: [file("in", "abcdefgh")] });
addCase("suffix-lead-space-count", ["if=in", "of=out", "bs=3", "count= 2"], { fixture: [file("in", "abcdefgh")] });

/* GNU 数值/操作数诊断。 */
for (const [label, args] of [
  ["count-abc", ["count=abc"]],
  ["bs-zero", ["bs=0"]],
  ["ibs-zero", ["ibs=0"]],
  ["obs-zero", ["obs=0"]],
  ["cbs-zero", ["cbs=0"]],
  ["count-negative", ["count=-1"]],
  ["bs-lower-m", ["bs=1m"]],
  ["bs-upper-X", ["bs=2X3"]],
  ["count-yotta-overflow", ["count=1Y"]],
  ["bs-yotta-overflow", ["bs=1Y"]],
  ["count-exa-overflow", ["count=16E"]],
  ["bs-exa-overflow", ["bs=16E"]],
  ["count-u64-overflow", ["count=18446744073709551616"]],
  ["bs-u64-overflow", ["bs=18446744073709551615"]],
  ["bs-pure-overflow", ["bs=18446744073709551616"]],
  ["bs-multiply-huge", ["bs=2x9223372036854775808"]],
  ["count-multiply-u64", ["count=18446744073709551615x1", "of=out", "bs=4", "if=in"]],
  ["count-multiply-overflow", ["count=18446744073709551615x2"]],
]) {
  addCase(`number-${label}`, args, { fixture: [file("in", "abcdefgh")] });
}
addCase("number-zero-x-warning-count", ["count=0x10", "if=in", "of=out"], { fixture: [file("in", "abcdefgh")] });
addCase("number-zero-x-warning-bs", ["bs=0x10"], { fixture: [] });
addCase("number-double-zero-x-bs", ["bs=00x10"], { fixture: [] });
addCase("number-u64-max-count", ["count=18446744073709551615", "if=in", "of=out"], { fixture: [file("in", "abcdefgh")] });

/* 转换。 */
addCase("conv-ucase", ["if=in", "of=out", "conv=ucase"], { fixture: [file("in", "Hello, World!\n")] });
addCase("conv-lcase", ["if=in", "of=out", "conv=lcase"], { fixture: [file("in", "Hello, World!\n")] });
addCase("conv-swab-default", ["if=in", "of=out", "conv=swab"], { fixture: [file("in", "ABCDE")] });
addCase("conv-swab-bs4", ["if=in", "of=out", "bs=4", "conv=swab"], { fixture: [file("in", "ABCDE")] });
addCase("conv-swab-bs3", ["if=in", "of=out", "bs=3", "conv=swab"], { fixture: [file("in", "ABCDEFG")] });
addCase("conv-swab-bs3-even", ["if=in", "of=out", "bs=3", "conv=swab"], { fixture: [file("in", "ABCDEF")] });
addCase("conv-block", ["if=in", "of=out", "conv=block", "cbs=4"], { fixture: [file("in", "a\nbc\nLonger than four\nend")] });
addCase("conv-block-trailing-newline", ["if=in", "of=out", "conv=block", "cbs=4"], { fixture: [file("in", "a\nbc\nLonger than four\n")] });
addCase("conv-block-empty", ["if=in", "of=out", "conv=block", "cbs=4"], { fixture: [file("in", "")] });
addCase("conv-unblock", ["if=in", "of=out", "conv=unblock", "cbs=4"], { fixture: [file("in", "a   bc  Longer")] });
addCase("conv-unblock-plain", ["if=in", "of=out", "conv=unblock", "cbs=4"], { fixture: [file("in", "a   abcd")] });
addCase("conv-unblock-partial", ["if=in", "of=out", "conv=unblock", "cbs=4"], { fixture: [file("in", "ab")] });
addCase("conv-unblock-empty", ["if=in", "of=out", "conv=unblock", "cbs=4"], { fixture: [file("in", "")] });
addCase("conv-cbs-without-block", ["if=in", "of=out", "cbs=4"], { fixture: [file("in", "abc\ndef\n")] });
addCase("conv-sync", ["if=in", "of=out", "ibs=4", "obs=4", "conv=sync"], { fixture: [file("in", "abcdefghij")] });
addCase("conv-sync-obs2", ["if=in", "of=out", "ibs=4", "obs=2", "conv=sync"], { fixture: [file("in", "abcdefghij")] });
addCase("conv-sync-bs4", ["if=in", "of=out", "bs=4", "conv=sync"], { fixture: [file("in", "abcdefghij")] });
addCase("conv-sync-block", ["if=in", "of=out", "conv=sync,block", "cbs=4", "ibs=4"], { fixture: [file("in", "a\nbc\n")] });
addCase("conv-sync-count-bytes", ["if=in", "of=out", "bs=4", "count=2", "conv=sync", "iflag=count_bytes"], {
  fixture: [file("in", "abcdefgh")],
});
const allBytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
addCase("conv-ascii-table", ["if=in", "of=out", "conv=ascii"], { fixture: [file("in", allBytes)] });
addCase("conv-ebcdic-table", ["if=in", "of=out", "conv=ebcdic"], { fixture: [file("in", allBytes)] });
addCase("conv-ibm-table", ["if=in", "of=out", "conv=ibm"], { fixture: [file("in", allBytes)] });
addCase("conv-ebcdic-block", ["if=in", "of=out", "conv=ebcdic", "block", "cbs=4"], { fixture: [file("in", "a\nbc\nLong\nend")] });
addCase("conv-ascii-unblock", ["if=in", "of=out", "conv=ascii", "unblock", "cbs=4"], { fixture: [file("in", "a   bc  Longer")] });
addCase("conv-ascii-ucase", ["if=in", "of=out", "conv=ascii,ucase"], { fixture: [file("in", allBytes)] });
addCase("conv-ucase-ebcdic", ["if=in", "of=out", "conv=ucase,ebcdic"], { fixture: [file("in", "abcXYZ")] });
addCase("conv-repeated-merge", ["if=in", "of=out", "conv=ucase", "conv=swab", "bs=4"], { fixture: [file("in", "abcdEFGH")] });
addCase("iflag-append-noop", ["if=in", "of=out", "bs=2", "iflag=append"], { fixture: [file("in", "ABCD")] });
addCase("oflag-noctty-noop", ["if=in", "of=out", "bs=2", "oflag=noctty"], { fixture: [file("in", "ABCD")] });
addCase("conv-sparse-zeros", ["if=in", "of=out", "bs=4", "conv=sparse"], { fixture: [file("in", zeros(16))] });
addCase("conv-sparse-mixed", ["if=in", "of=out", "bs=4", "conv=sparse"], {
  fixture: [file("in", Buffer.concat([zeros(8), Buffer.from("ABCD"), zeros(8)]))],
});
addCase("conv-sparse-seek", ["if=in", "of=out", "bs=2", "conv=sparse", "seek=2"], { fixture: [file("in", "ABCD")] });
addCase("conv-sparse-tail", ["if=in", "of=out", "bs=4", "conv=sparse"], { fixture: [file("in", Buffer.concat([Buffer.from("ABCD"), zeros(12)]))] });

/* 转换/标志的互斥与非法符号诊断。 */
for (const [label, args] of [
  ["unknown-conv", ["conv=nope"]],
  ["unknown-conv-empty", ["conv="]],
  ["unknown-iflag", ["iflag=nope"]],
  ["unknown-oflag", ["oflag=nope"]],
  ["unknown-status", ["status=nope"]],
  ["combine-ascii-ebcdic", ["conv=ascii,ebcdic"]],
  ["combine-ascii-ibm", ["conv=ascii,ibm"]],
  ["combine-ebcdic-ibm", ["conv=ebcdic,ibm"]],
  ["combine-block-unblock", ["conv=block,unblock", "cbs=4"]],
  ["combine-lcase-ucase", ["conv=lcase", "conv=ucase"]],
  ["combine-excl-nocreat", ["conv=excl,nocreat"]],
  ["output-fullblock", ["oflag=fullblock"]],
  ["input-seek-bytes", ["iflag=seek_bytes"]],
  ["output-count-bytes", ["oflag=count_bytes"]],
  ["output-skip-bytes", ["oflag=skip_bytes"]],
  ["unknown-operand", ["foo"]],
  ["unknown-operand-eq", ["foo=bar"]],
  ["empty-operand-name", ["=x"]],
  ["if-empty", ["if="]],
  ["of-empty", ["of="]],
  ["missing-if", ["if=missing", "of=out"]],
  ["missing-of-parent", ["if=in", "of=no/dir/out"], { fixture: [file("in", "abc")] }],
  ["of-directory", ["if=in", "of=d"], { fixture: [file("in", "abc"), dir("d")] }],
  ["input-unknown-flag", ["iflag=bogus"]],
  ["oflag-unknown-2", ["oflag=seek_bytes,count_bytes"]],
]) {
  addCase(`diag-${label}`, args, { fixture: [] });
}
addCase("read-directory", ["if=d", "of=out"], { fixture: [dir("d")] });

/* 打开方式：notrunc/excl/nocreat/append。 */
addCase("conv-notrunc-existing", ["if=in", "of=out", "bs=2", "count=1", "conv=notrunc"], { fixture: [file("in", "AB"), file("out", "OLDOLD")] });
addCase("conv-notrunc-new", ["if=in", "of=out", "bs=2", "count=1", "conv=notrunc"], { fixture: [file("in", "AB")] });
addCase("conv-notrunc-seek", ["if=in", "of=out", "bs=2", "count=1", "conv=notrunc", "seek=1"], { fixture: [file("in", "AB"), file("out", "OLDOLD")] });
addCase("conv-excl-existing", ["if=in", "of=out", "bs=2", "count=1", "conv=excl"], { fixture: [file("in", "AB"), file("out", "OLD")] });
addCase("conv-excl-new", ["if=in", "of=out", "bs=2", "count=1", "conv=excl"], { fixture: [file("in", "AB")] });
addCase("conv-nocreat-missing", ["if=in", "of=out", "bs=2", "count=1", "conv=nocreat"], { fixture: [file("in", "AB")] });
addCase("conv-nocreat-existing", ["if=in", "of=out", "bs=2", "count=1", "conv=nocreat"], { fixture: [file("in", "AB"), file("out", "OLDOLD")] });
addCase("conv-nocreat-notrunc-existing", ["if=in", "of=out", "bs=2", "count=1", "conv=nocreat,notrunc"], { fixture: [file("in", "AB"), file("out", "OLDOLD")] });
addCase("oflag-append-existing", ["if=in", "of=out", "bs=2", "count=1", "oflag=append"], { fixture: [file("in", "AB"), file("out", "OLDOLD")] });
addCase("oflag-append-notrunc-existing", ["if=in", "of=out", "bs=2", "count=1", "oflag=append", "conv=notrunc"], { fixture: [file("in", "AB"), file("out", "OLDOLD")] });
addCase("oflag-append-notrunc-new", ["if=in", "of=out", "bs=2", "count=1", "oflag=append", "conv=notrunc"], { fixture: [file("in", "AB")] });
addCase("oflag-append-notrunc-seek", ["if=in", "of=out", "bs=2", "count=1", "oflag=append", "conv=notrunc", "seek=1"], { fixture: [file("in", "AB"), file("out", "OLDOLD")] });

/* 同文件：GNU dd 8.32 不检测，输出先截断。 */
addCase("same-file", ["if=in", "of=in", "bs=512", "count=1"], { fixture: [file("in", Buffer.alloc(2000, 97))] });
addCase("same-file-no-count", ["if=in", "of=in", "bs=512"], { fixture: [file("in", Buffer.alloc(2000, 97))] });
addCase("same-file-notrunc", ["if=in", "of=in", "bs=512", "count=1", "conv=notrunc"], { fixture: [file("in", "ABCDEFGH")] });
addCase("same-file-append-notrunc", ["if=in", "of=in", "bs=4", "count=1", "oflag=append", "conv=notrunc"], { fixture: [file("in", "ABCDEFGH")] });
addCase("same-file-hardlink", ["if=in", "of=link", "bs=512", "count=1"], {
  fixture: [file("in", Buffer.alloc(2000, 97))], hardlinks: { link: "in" },
});
/* status 与统计格式。 */
addCase("status-none", ["if=in", "of=out", "bs=1", "count=1", "status=none"], { fixture: [file("in", "abcdef")] });
addCase("status-noxfer", ["if=in", "of=out", "bs=1", "count=1", "status=noxfer"], { fixture: [file("in", "abcdef")] });
addCase("status-progress", ["if=in", "of=out", "bs=1", "count=1", "status=progress"], { fixture: [file("in", "abcdef")] });
for (const size of [0, 1, 10, 511, 512, 513, 1000, 1024, 1500, 10000, 100000]) {
  addCase(`stats-size-${size}`, ["if=in", "of=out", "bs=512"], { fixture: [file("in", Buffer.alloc(size, 97))] });
}

/* 选项解析：帮助/版本、长选项缩写、未知选项、操作数置换与 --。 */
for (const [label, args] of [
  ["help", ["--help"]],
  ["he", ["--he"]],
  ["h-prefix", ["--h"]],
  ["version", ["--version"]],
  ["v-prefix", ["--v"]],
  ["ver-prefix", ["--ver"]],
  ["short-h-unknown", ["-h"]],
  ["short-x-unknown", ["-x"]],
  ["short-cluster", ["-hx"]],
  ["long-unknown", ["--bogus"]],
  ["long-unknown-value", ["--bogus=1"]],
  ["help-takes-no-arg", ["--help=x"]],
  ["version-takes-no-arg", ["--version=x"]],
  ["old-append-unknown", ["--append"]],
  ["old-notrunc-unknown", ["--notrunc"]],
  ["dashdash-help-is-operand", ["--", "--help"]],
  ["single-dash-operand", ["-"]],
  ["help-wins-over-later-bad", ["--help", "--bogus"]],
  ["version-wins-over-later-help", ["--version", "--help"]],
]) {
  addCase(`option-${label}`, args, { fixture: [] });
}
addCase("option-help-after-operand", ["if=in", "of=out", "--help"], { fixture: [file("in", "abc")] });
addCase("option-dashdash-operands", ["--", "if=in", "of=out", "bs=2"], { fixture: [file("in", "abcd")] });
addCase("option-unknown-before-help", ["--bogus", "--help"], { fixture: [] });

/* 写入非可寻址 stdout 的 seek 错误：spawnSync 的 stdout 就是管道，GNU 与宿主都应拒绝。 */
addCase("seek-stdout-pipe", ["if=in", "bs=1", "seek=2"], { fixture: [file("in", "ABCDEFGH")] });

const stats = (inLine, outLine, tail, truncated) => {
  let text = "";
  if (inLine !== null) text += `${inLine} records in\n${outLine} records out\n`;
  if (truncated) text += `${truncated}\n`;
  return text + `${tail}\n`;
};
const faultCases = [
  {
    name: "seek-resize-error-keeps-original",
    args: ["if=in", "of=out", "bs=4", "seek=2"],
    fixture: [file("in", "DATA"), file("out", "original content")],
    scenario: { resizeError: true },
    expect: { status: 1, stderr: "dd: cannot truncate 'out': Input/output error\n", out: "original content" },
  },
  {
    name: "read-error-stops",
    args: ["if=in", "of=out", "bs=4"],
    fixture: [file("in", "ABCDEFGH")],
    scenario: { readErrorAt: 4 },
    expect: {
      status: 1,
      stderr: `dd: error reading 'in': Input/output error\n${stats("1+0", "1+0", "4 bytes copied, 0 s, 0 B/s")}`,
      out: "ABCD",
    },
  },
  {
    name: "read-error-noerror-continues",
    args: ["if=in", "of=out", "bs=4", "conv=noerror"],
    fixture: [file("in", "ABCDEFGH")],
    scenario: { readErrorAt: 4 },
    expect: {
      status: 0,
      stderr: `dd: error reading 'in': Input/output error\n${stats("1+0", "1+0", "4 bytes copied, 0 s, 0 B/s")}${stats("1+0", "1+0", "4 bytes copied, 0 s, 0 B/s")}`,
      out: "ABCD",
    },
  },
  {
    name: "read-error-noerror-sync",
    args: ["if=in", "of=out", "bs=4", "conv=noerror,sync"],
    fixture: [file("in", "ABCDEFGH")],
    scenario: { readErrorAt: 4 },
    expect: {
      status: 0,
      stderr: `dd: error reading 'in': Input/output error\n${stats("1+0", "1+0", "4 bytes copied, 0 s, 0 B/s")}${stats("1+1", "2+0", "8 bytes copied, 0 s, 0 B/s")}`,
      out: Buffer.concat([Buffer.from("ABCD"), zeros(4)]),
    },
  },
  {
    name: "write-error-full-block-direct",
    args: ["if=in", "of=out", "bs=4"],
    fixture: [file("in", "ABCDEFGH")],
    scenario: { writeError: true },
    expect: {
      status: 1,
      stderr: `dd: error writing 'out': No space left on device\n${stats("1+0", "0+0", "0 bytes copied, 0 s, 0 B/s")}`,
      out: "",
    },
  },
  {
    name: "write-error-full-block-buffered",
    args: ["if=in", "of=out", "conv=lcase"],
    fixture: [file("in", Buffer.alloc(600, 65))],
    scenario: { writeError: true },
    expect: {
      status: 1,
      stderr: `dd: writing to 'out': No space left on device\n${stats("1+0", "0+0", "0 bytes copied, 0 s, 0 B/s")}`,
      out: "",
    },
  },
  {
    name: "write-error-final-partial",
    args: ["if=in", "of=out", "bs=4"],
    fixture: [file("in", "AB")],
    scenario: { writeError: true },
    expect: {
      status: 1,
      stderr: `dd: error writing 'out': No space left on device\n${stats("0+1", "0+0", "0 bytes copied, 0 s, 0 B/s")}`,
      out: "",
    },
  },
  {
    name: "short-read-without-fullblock",
    args: ["bs=10", "count=1"],
    stdin: Buffer.from("abcdef"),
    scenario: { stdinChunk: 2 },
    expect: {
      status: 0,
      stderr: stats("0+1", "0+1", "2 bytes copied, 0 s, 0 B/s"),
      stdout: "ab",
    },
  },
  {
    name: "short-read-with-fullblock",
    args: ["bs=10", "count=1", "iflag=fullblock"],
    stdin: Buffer.from("abcdef"),
    scenario: { stdinChunk: 2 },
    expect: {
      status: 0,
      stderr: stats("0+1", "0+1", "6 bytes copied, 0 s, 0 B/s"),
      stdout: "abcdef",
    },
  },
  {
    name: "short-write-loop",
    args: ["if=in", "of=out", "bs=8"],
    fixture: [file("in", "ABCDEFGHIJKLMNOP")],
    scenario: { shortWrite: 3 },
    expect: { status: 0, stderr: stats("2+0", "2+0", "16 bytes copied, 0 s, 0 B/s"), out: "ABCDEFGHIJKLMNOP" },
  },
];

const unsupported = [
    ["iflag=direct", "iflag 'direct'"],
    ["iflag=nonblock", "iflag 'nonblock'"],
    ["iflag=nocache", "iflag 'nocache'"],
    ["iflag=noatime", "iflag 'noatime'"],
    ["iflag=nofollow", "iflag 'nofollow'"],
    ["iflag=directory", "iflag 'directory'"],
    ["oflag=direct", "oflag 'direct'"],
    ["oflag=dsync", "oflag 'dsync'"],
    ["oflag=sync", "oflag 'sync'"],
    ["oflag=nonblock", "oflag 'nonblock'"],
    ["oflag=noatime", "oflag 'noatime'"],
    ["oflag=nocache", "oflag 'nocache'"],
    ["oflag=directory", "oflag 'directory'"],
    ["oflag=nofollow", "oflag 'nofollow'"],
    ["conv=fsync", "conv=fsync/fdatasync"],
    ["conv=fdatasync", "conv=fsync/fdatasync"],
];

suite("dd", [
  ...cases.map(item => ({ ...item, ...fixture(item.fixture),
    check(actual, expected) {
      const help = expected.status === 0 && /^(Usage: dd|dd \(coreutils\))/.test(expected.stdout.toString());
      compare(actual, expected, { compareTree: true, diagnostic: normalizeStderr,
        help: help ? expected.stdout.toString().startsWith("Usage:") ? "help" : "version" : undefined,
        helpTokens: ["bs=BYTES", "cbs=BYTES", "conv=CONVS", "iflag=FLAGS", "oflag=FLAGS", "status=LEVEL",
          "ascii", "ebcdic", "ibm", "block", "unblock", "lcase", "ucase", "sparse", "swab", "sync", "excl",
          "nocreat", "notrunc", "noerror", "fdatasync", "fsync", "fullblock", "count_bytes", "skip_bytes", "seek_bytes", "USR1"],
      });
      if (item.assertOutSize) {
        const { name, size } = item.assertOutSize;
        const out = actual.tree.find(([entry]) => entry === `/${name}`)?.[1];
        assert.ok(out, `missing ${name}`);
        equalBytes(out.bytes.subarray(0, out.size), Buffer.alloc(size), name);
      }
    },
  })),
  ...faultCases.map(item => ({ ...item, ...fixture(item.fixture ?? []), ...item.scenario,
    writeLimit: item.scenario.shortWrite, writeStatus: item.scenario.writeError ? wireStatus.noSpace : undefined,
    expected: item.expect,
    check(actual, expected) {
      compare(actual, expected, { diagnostic: normalizeStderr });
      if (expected.out !== undefined) {
        const file = actual.tree.find(([name]) => name === "/out")?.[1];
        assert.ok(file, "missing output file");
        equalBytes(file.bytes.subarray(0, file.size), expected.out, "output file");
      }
    },
  })),
  ...[false, true].map(fullblock => ({ name: `GNU pipe fullblock=${fullblock}`,
    args: ["bs=10", "count=1", ...(fullblock ? ["iflag=fullblock"] : [])],
    stdin: Buffer.from("abcdef"), stdinChunk: 2, reference: { pipeChunk: 2 }, diagnostic: normalizeStderr,
  })),
  ...unsupported.map(([arg, needle]) => ({ name: `reject ${arg}`, args: ["if=in", "of=out", arg], files: { in: "abc" },
    expected: { status: 1, stdout: "" }, check(actual, expected) {
      assert.equal(actual.status, expected.status);
      equalBytes(actual.stdout, expected.stdout, "stdout");
      assert.ok(actual.stderr.includes(`${needle} is not supported on this system`), actual.stderr.toString());
    },
  })),
]);
