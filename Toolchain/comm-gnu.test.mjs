import { suite } from "./gnu-suite.mjs";

const text = (value) => Buffer.from(value, "utf8");
const lines = (...values) => text(values.map((value) => value + "\n").join(""));
const numericLines = (start, end, step = 1) => {
  const parts = [];
  for (let value = start; value <= end; value += step) parts.push(String(value).padStart(5, "0") + "\n");
  return text(parts.join(""));
};
const longBody = "x".repeat(9000);
const byteCase1 = Buffer.concat([text("a\0b\n"), text("é\n"), Buffer.from([0xff, 0x0a])]);
const byteCase2 = Buffer.concat([text("a\0c\n"), text("é\n"), Buffer.from([0xff, 0x0a])]);

const functionalCases = [
  { name: "三列基本", args: ["a", "b"], file1: lines("a", "c"), file2: lines("b", "c") },
  { name: "-1", args: ["-1", "a", "b"], file1: lines("a", "c"), file2: lines("b", "c") },
  { name: "-2", args: ["-2", "a", "b"], file1: lines("a", "c"), file2: lines("b", "c") },
  { name: "-3", args: ["-3", "a", "b"], file1: lines("a", "c"), file2: lines("b", "c") },
  { name: "-12", args: ["-12", "a", "b"], file1: lines("a", "c"), file2: lines("b", "c") },
  { name: "-13", args: ["-13", "a", "b"], file1: lines("a", "c"), file2: lines("b", "c") },
  { name: "-23", args: ["-23", "a", "b"], file1: lines("a", "c"), file2: lines("b", "c") },
  { name: "-123", args: ["-123", "a", "b"], file1: lines("a", "c"), file2: lines("b", "c") },
  { name: "--output-delimiter=,", args: ["--output-delimiter=,", "a", "b"], file1: lines("a", "c"), file2: lines("b", "c") },
  { name: "--output-delimiter 空格", args: ["--output-delimiter", ",", "a", "b"], file1: lines("a", "c"), file2: lines("b", "c") },
  { name: "--out=: 唯一前缀", args: ["--out=:", "a", "b"], file1: lines("a", "c"), file2: lines("b", "c") },
  { name: "多字节分隔符", args: ["--output-delimiter=::", "a", "b"], file1: lines("a", "c"), file2: lines("b", "c") },
  { name: "空分隔符正文", args: ["--output-delimiter=", "a", "b"], file1: lines("a", "c"), file2: lines("b", "c") },
  { name: "重复相同分隔符", args: ["--output-delimiter=,", "--output-delimiter=,", "a", "b"], file1: lines("a", "c"), file2: lines("b", "c") },
  { name: "重复不同分隔符", args: ["--output-delimiter=,", "--output-delimiter=:", "a", "b"], file1: lines("a", "c"), file2: lines("b", "c") },
  { name: "--total", args: ["--total", "a", "b"], file1: lines("a", "c"), file2: lines("b", "c") },
  { name: "--total -1", args: ["--total", "-1", "a", "b"], file1: lines("a", "c"), file2: lines("b", "c") },
  { name: "--total -12", args: ["--total", "-12", "a", "b"], file1: lines("a", "c"), file2: lines("b", "c") },
  { name: "--total -3", args: ["--total", "-3", "a", "b"], file1: lines("a", "c"), file2: lines("b", "c") },
  { name: "--total 逗号", args: ["--output-delimiter=,", "--total", "a", "b"], file1: lines("a", "c"), file2: lines("b", "c") },
  /* GNU 8.32 omits separators in this total; GNU 9.x uses NULs in the total too. */
  { name: "--total 空分隔符", args: ["--output-delimiter=", "--total", "a", "b"], file1: lines("a", "c"), file2: lines("b", "c"),
    expected: { status: 0, stdout: "a\n\0b\n\0\0c\n111total\n" } },
  { name: "末尾无换行相同", args: ["a", "b"], file1: text("a"), file2: text("a") },
  { name: "末尾无换行不同", args: ["a", "b"], file1: text("a"), file2: text("b") },
  { name: "一边有换行一边没有", args: ["a", "b"], file1: text("a\n"), file2: text("a") },
  { name: "空文件与空行", args: ["a", "b"], file1: text(""), file2: text("\n") },
  { name: "空行与空文件", args: ["a", "b"], file1: text("\n"), file2: text("") },
  { name: "多个空行", args: ["a", "b"], file1: text("\n\n"), file2: text("\n") },
  { name: "任意字节和宽字符", args: ["a", "b"], file1: byteCase1, file2: byteCase2 },
  { name: "按 NUL 分记录", args: ["-z", "a", "b"], file1: text("a\nq\0b\0c\0"), file2: text("a\nq\0b\0d") },
  { name: "-z1 粘写", args: ["-z1", "a", "b"], file1: text("a\0b\0"), file2: text("b\0c\0") },
  { name: "--zero-terminated", args: ["--zero-terminated", "-2", "a", "b"], file1: text("a\0b\0"), file2: text("b\0c\0") },
  { name: "选项写在操作数后 -1", args: ["a", "-1", "b"], file1: lines("a", "c"), file2: lines("b", "c") },
  { name: "选项写在操作数后 -3", args: ["a", "b", "-3"], file1: lines("a", "c"), file2: lines("b", "c") },
  { name: "-- 结束选项", args: ["--", "a", "b"], file1: lines("a", "c"), file2: lines("b", "c") },
  { name: "短选项粘写 -123", args: ["-123", "a", "b"], file1: lines("a", "c"), file2: lines("b", "c") },
  { name: "操作数后 --total", args: ["a", "b", "--total"], file1: lines("a", "c"), file2: lines("b", "c") },
  { name: "标准输入在前", args: ["-", "b"], file1: Buffer.alloc(0), file2: lines("b", "c"), stdin: lines("a", "c") },
  { name: "标准输入在后", args: ["a", "-"], file1: lines("a", "c"), file2: Buffer.alloc(0), stdin: lines("b", "c") },
  { name: "两个标准输入共用流", args: ["-", "-"], file1: Buffer.alloc(0), file2: Buffer.alloc(0), stdin: text("a\nb\nc\n") },
  { name: "默认乱序警告", args: ["a", "b"], file1: lines("b", "a"), file2: lines("b", "c") },
  { name: "--nocheck-order 关闭检查", args: ["--nocheck-order", "a", "b"], file1: lines("b", "a"), file2: lines("b", "c") },
  { name: "--nocheck 唯一前缀", args: ["--nocheck", "a", "b"], file1: lines("b", "a"), file2: lines("b", "c") },
  { name: "--check-order 当场失败", args: ["--check-order", "a", "b"], file1: lines("b", "a"), file2: lines("b", "c") },
  { name: "全部可配对时默认不查", args: ["a", "b"], file1: lines("b", "a"), file2: lines("b", "a") },
  { name: "全部可配对时 --check-order", args: ["--check-order", "a", "b"], file1: lines("b", "a"), file2: lines("b", "a") },
  { name: "长行 >8192", args: ["a", "b"], file1: text(longBody + "\nz\n"), file2: text(longBody + "\ny\n") },
  { name: "超过 8192 行", args: ["a", "b"], file1: numericLines(0, 8999), file2: numericLines(0, 8998, 2) },
  { name: "缺少全部操作数", args: [], file1: Buffer.alloc(0), file2: Buffer.alloc(0) },
  { name: "缺少一个操作数", args: ["a"], file1: Buffer.alloc(0), file2: Buffer.alloc(0) },
  { name: "过多操作数", args: ["a", "b", "c"], file1: Buffer.alloc(0), file2: Buffer.alloc(0) },
  { name: "分隔符吃掉操作数", args: ["--out", "a", "b"], file1: Buffer.alloc(0), file2: Buffer.alloc(0) },
  { name: "文件打开失败", args: ["missing", "b"], file1: Buffer.alloc(0), file2: Buffer.alloc(0) },
  { name: "目录读取失败", args: ["d", "b"], file1: Buffer.alloc(0), file2: Buffer.alloc(0) },
];

/* 8.32 的 getopt 诊断文字与 9.x 不同；这些用例在更高版本只核对状态与错误存在。 */
const optionErrorCases = [
  { name: "-h 不是 GNU 短选项", args: ["-h", "a", "b"], file1: Buffer.alloc(0), file2: Buffer.alloc(0) },
  { name: "-d 不是 GNU 选项", args: ["-d,", "a", "b"], file1: Buffer.alloc(0), file2: Buffer.alloc(0) },
  { name: "--delimiter 不是 GNU 选项", args: ["--delimiter=,", "a", "b"], file1: Buffer.alloc(0), file2: Buffer.alloc(0) },
  { name: "未知长选项", args: ["--bad=x", "a", "b"], file1: Buffer.alloc(0), file2: Buffer.alloc(0) },
  { name: "短选项粘连未知字符", args: ["-1x", "a", "b"], file1: Buffer.alloc(0), file2: Buffer.alloc(0) },
  { name: "无参长选项带值", args: ["--tot=x", "a", "b"], file1: Buffer.alloc(0), file2: Buffer.alloc(0) },
  { name: "长选项缺值", args: ["--out"], file1: Buffer.alloc(0), file2: Buffer.alloc(0) },
  { name: "空长选项名歧义", args: ["--=x", "a", "b"], file1: Buffer.alloc(0), file2: Buffer.alloc(0) },
];

suite("comm", [
  ...[...functionalCases, ...optionErrorCases].map(item => ({ ...item,
    files: { a: item.file1, b: item.file2 },
    diagnostic: optionErrorCases.includes(item) && process.platform !== "win32" ? "getopt" : undefined,
  })),
  { name: "help", args: ["--help"], exactHelp: "8.32", help: "help", helpTokens: ["--check-order", "--nocheck-order", "--output-delimiter", "--total", "--zero-terminated"] },
  { name: "version", args: ["--version"], exactHelp: "8.32", help: "version" },
], { dirs: ["d"] });
