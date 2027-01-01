import { suite } from "./gnu-suite.mjs";

const text = (value) => Buffer.from(value, "utf8");
const bytes = (...values) => Buffer.from(values);
const copy = (buffer) => Buffer.from(buffer);
const abcNl = text("abc\n");
const abdNl = text("abd\n");
const suffixA = Buffer.alloc(1500, 65);
const suffixB = copy(suffixA);
suffixB[1000] = 66;
const skipA = Buffer.alloc(3000, 65);
const skipB = copy(skipA);
skipB[1500] = 66;
const bigSize = 300000;
const bigA = Buffer.alloc(bigSize, 65);
const bigDiff = copy(bigA);
bigDiff[270000] = 0;
const bigSparse = copy(bigA);
bigSparse[0] = 66;
bigSparse[262143] = 66;
bigSparse[262144] = 66;
bigSparse[299999] = 66;
const bigLineA = Buffer.alloc(bigSize, 120);
bigLineA[10] = 10;
bigLineA[100] = 10;
bigLineA[262143] = 10;
bigLineA[262144] = 10;
const bigLineB = copy(bigLineA);
bigLineB[270000] = 121;
const bigZeroA = Buffer.alloc(270000, 0);
const bigZeroB = copy(bigZeroA);
bigZeroB[269999] = 255;
const wideA = Buffer.alloc(100, 65);
const wideB = copy(wideA);
wideB[0] = 66;
const tenA = Buffer.alloc(10, 65);
const tenB = copy(tenA);
tenB[0] = 66;
const binA = bytes(0, 1, 10, 128, 255);
const binB = bytes(0, 2, 10, 129, 254);
const reprA = bytes(0, 1, 31, 32, 126, 127, 128, 159, 160, 255);
const reprB = Buffer.alloc(reprA.length, 0);

/* 这些例子逐字节比较 stdout/stderr/退出码。输入保持克制，大例只覆盖跨块与
 * 稀疏差异，不做超长穷举。 */
const functionalCases = [
  /* 基础与默认首差文案 */
  { name: "相同", args: ["a", "b"], a: abcNl, b: abcNl },
  { name: "空文件相同", args: ["a", "b"] },
  { name: "默认首差", args: ["a", "b"], a: abcNl, b: abdNl },
  { name: "换行后首差行号", args: ["a", "b"], a: text("a\nb"), b: text("a\nc") },
  { name: "第三行首差", args: ["a", "b"], a: text("x\ny\nz"), b: text("x\ny\nw") },
  /* -b 与可打印表示 */
  { name: "-b 普通", args: ["-b", "a", "b"], a: abcNl, b: abdNl },
  { name: "--print-bytes", args: ["--print-bytes", "a", "b"], a: abcNl, b: abdNl },
  { name: "-c 旧别名", args: ["-c", "a", "b"], a: abcNl, b: abdNl },
  { name: "--print-chars 旧别名", args: ["--print-chars", "a", "b"], a: abcNl, b: abdNl },
  { name: "-b 控制与高位", args: ["-b", "a", "b"], a: binA, b: binB },
  { name: "NUL 差异默认", args: ["a", "b"], a: binA, b: binB },
  { name: "-b NUL 表示", args: ["-b", "a", "b"], a: bytes(0), b: bytes(1) },
  /* -l / -s 及组合 */
  { name: "-l 普通", args: ["-l", "a", "b"], a: abcNl, b: abdNl },
  { name: "--verbose", args: ["--verbose", "a", "b"], a: abcNl, b: abdNl },
  { name: "-bl 粘写", args: ["-bl", "a", "b"], a: abcNl, b: abdNl },
  { name: "-lb 粘写", args: ["-lb", "a", "b"], a: abcNl, b: abdNl },
  { name: "-b -l 分开", args: ["-b", "-l", "a", "b"], a: abcNl, b: abdNl },
  { name: "-l 表示全扫", args: ["-l", "-b", "a", "b"], a: reprA, b: reprB },
  { name: "-bl 表示全扫", args: ["-bl", "a", "b"], a: reprA, b: reprB },
  { name: "-s 差异", args: ["-s", "a", "b"], a: abcNl, b: abdNl },
  { name: "--quiet", args: ["--quiet", "a", "b"], a: abcNl, b: abdNl },
  { name: "--silent", args: ["--silent", "a", "b"], a: abcNl, b: abdNl },
  { name: "-s 相同", args: ["-s", "a", "b"], a: abcNl, b: abcNl },
  { name: "-bs 静默", args: ["-bs", "a", "b"], a: abcNl, b: abdNl },
  { name: "-cs 静默", args: ["-cs", "a", "b"], a: abcNl, b: abdNl },
  /* -n 与数值 */
  { name: "-n 0", args: ["-n", "0", "a", "b"], a: abcNl, b: abdNl },
  { name: "-n 2", args: ["-n", "2", "a", "b"], a: abcNl, b: abdNl },
  { name: "-n 3", args: ["-n", "3", "a", "b"], a: abcNl, b: abdNl },
  { name: "-n 5", args: ["-n", "5", "a", "b"], a: abcNl, b: abdNl },
  { name: "--bytes=2", args: ["--bytes=2", "a", "b"], a: abcNl, b: abdNl },
  { name: "--bytes 2", args: ["--bytes", "2", "a", "b"], a: abcNl, b: abdNl },
  { name: "-n2 粘连", args: ["-n2", "a", "b"], a: abcNl, b: abdNl },
  { name: "-n +2", args: ["-n", "+2", "a", "b"], a: abcNl, b: abdNl },
  { name: "-n -0", args: ["-n", "-0", "a", "b"], a: abcNl, b: abdNl },
  { name: "-n 0x3", args: ["-n", "0x3", "a", "b"], a: abcNl, b: abdNl },
  { name: "-n 010 八进制", args: ["-n", "010", "a", "b"], a: abcNl, b: abdNl },
  { name: "-n 最大 long", args: ["-n", "9223372036854775807", "a", "b"], a: abcNl, b: abdNl },
  { name: "-n 1kB 后缀", args: ["-n", "1kB", "a", "b"], a: suffixA, b: suffixB },
  { name: "-n 1KB 后缀", args: ["-n", "1KB", "a", "b"], a: suffixA, b: suffixB },
  { name: "-n 1KiB 后缀", args: ["-n", "1KiB", "a", "b"], a: suffixA, b: suffixB },
  { name: "-n 1K 后缀", args: ["-n", "1K", "a", "b"], a: suffixA, b: suffixB },
  { name: "-n 1k 后缀", args: ["-n", "1k", "a", "b"], a: suffixA, b: suffixB },
  { name: "-n 1M 超过文件", args: ["-n", "1M", "a", "b"], a: abcNl, b: abdNl },
  /* -i 与两侧跳过 */
  { name: "-i 1:2", args: ["-i", "1:2", "a", "b"], a: abcNl, b: abdNl },
  { name: "-i 1:2 粘连", args: ["-i1:2", "a", "b"], a: abcNl, b: abdNl },
  { name: "--ignore-initial=1:2", args: ["--ignore-initial=1:2", "a", "b"], a: abcNl, b: abdNl },
  { name: "--ignore-initial 1:2", args: ["--ignore-initial", "1:2", "a", "b"], a: abcNl, b: abdNl },
  { name: "-i 2:1", args: ["-i", "2:1", "a", "b"], a: abcNl, b: abdNl },
  { name: "-i 两边相同", args: ["-i", "1", "a", "b"], a: abcNl, b: abdNl },
  { name: "-i 2 重复取大", args: ["-i", "2", "-i", "1", "a", "b"], a: abcNl, b: abdNl },
  { name: "-i 3:1 再 -i 2", args: ["-i", "3:1", "-i", "2", "a", "b"], a: abcNl, b: abdNl },
  { name: "-i 2:3 后一边空", args: ["-i", "2:3", "a", "b"], a: text("abc"), b: text("abd") },
  { name: "-i 3:3 同尾", args: ["-i", "3:3", "a", "b"], a: abcNl, b: abdNl },
  { name: "-i 4:4 都到尾", args: ["-i", "4:4", "a", "b"], a: abcNl, b: abdNl },
  { name: "-i 1kB", args: ["-i", "1kB", "a", "b"], a: skipA, b: skipB },
  { name: "-i 1KiB", args: ["-i", "1KiB", "a", "b"], a: skipA, b: skipB },
  { name: "-i 1M 超过文件", args: ["-i", "1M", "a", "b"], a: skipA, b: skipB },
  { name: "-i -0", args: ["-i", "-0", "a", "b"], a: abcNl, b: abdNl },
  /* 位置参数 SKIP1/SKIP2 与 -i 叠加 */
  { name: "位置 skip1 skip2", args: ["a", "b", "1", "1"], a: abcNl, b: abdNl },
  { name: "位置 skip 配 -l", args: ["-l", "a", "b", "1", "1"], a: abcNl, b: abdNl },
  { name: "-i 与位置 skip 取大", args: ["-i", "1:2", "a", "b", "0", "0"], a: abcNl, b: abdNl },
  { name: "位置 skip 只给一侧", args: ["a", "b", "1"], a: abcNl, b: abdNl },
  /* 长选项唯一前缀与 --name=value */
  { name: "--byt=2 唯一前缀", args: ["--byt=2", "a", "b"], a: abcNl, b: abdNl },
  { name: "--ign=1:2 唯一前缀", args: ["--ign=1:2", "a", "b"], a: abcNl, b: abdNl },
  { name: "--verb 唯一前缀", args: ["--verb", "a", "b"], a: abcNl, b: abdNl },
  { name: "--q 唯一前缀", args: ["--q", "a", "b"], a: abcNl, b: abdNl },
  { name: "--sil 唯一前缀", args: ["--sil", "a", "b"], a: abcNl, b: abdNl },
  { name: "--print-b 唯一前缀", args: ["--print-b", "a", "b"], a: abcNl, b: abdNl },
  { name: "--b=2 唯一前缀", args: ["--b=2", "a", "b"], a: abcNl, b: abdNl },
  /* 短选项组合与 -- 结束 */
  { name: "-bln2 组合", args: ["-bln2", "a", "b"], a: abcNl, b: abdNl },
  { name: "-- 结束选项", args: ["--", "a", "b"], a: abcNl, b: abdNl },
  /* getopt 置换：选项与文件名交错 */
  { name: "操作数后 -l", args: ["a", "-l", "b"], a: abcNl, b: abdNl },
  { name: "操作数后 -b", args: ["a", "-b", "b"], a: abcNl, b: abdNl },
  { name: "操作数后 -s", args: ["a", "-s", "b"], a: abcNl, b: abdNl },
  { name: "操作数后 -n 2", args: ["a", "b", "-n", "2"], a: abcNl, b: abdNl },
  { name: "操作数后 -i 1:2", args: ["a", "-i", "1:2", "b"], a: abcNl, b: abdNl },
  { name: "操作数后位置 skip 与 -l", args: ["a", "b", "1", "1", "-l"], a: abcNl, b: abdNl },
  { name: "-l 配 -n 2 交错", args: ["a", "-n", "2", "-l", "b"], a: abcNl, b: abdNl },
  /* 一边先结束与 EOF 文案 */
  { name: "EOF 行中", args: ["a", "b"], a: abcNl, b: text("ab") },
  { name: "EOF 反向行中", args: ["a", "b"], a: text("ab"), b: abcNl },
  { name: "EOF 行尾", args: ["a", "b"], a: text("ab\ncd"), b: text("ab\n") },
  { name: "EOF 反向行尾", args: ["a", "b"], a: text("ab\n"), b: text("ab\ncd") },
  { name: "EOF 空文件", args: ["a", "b"], a: text("\n"), b: text("") },
  { name: "EOF -l", args: ["-l", "a", "b"], a: abcNl, b: text("ab") },
  { name: "EOF -b", args: ["-b", "a", "b"], a: abcNl, b: text("ab") },
  { name: "EOF -s", args: ["-s", "a", "b"], a: abcNl, b: text("ab") },
  { name: "-n 到头不报 EOF", args: ["-n", "2", "a", "b"], a: text("ab"), b: text("abcd") },
  { name: "-n 超过短文件报 EOF", args: ["-n", "3", "a", "b"], a: text("ab"), b: text("abcd") },
  /* -l 偏移列宽 */
  { name: "-l 宽 3 对齐", args: ["-l", "a", "b"], a: wideA, b: wideB },
  { name: "-l -n 5 宽度 1", args: ["-l", "-n", "5", "a", "b"], a: wideA, b: wideB },
  { name: "-l -n 50 宽度 2", args: ["-l", "-n", "50", "a", "b"], a: wideA, b: wideB },
  { name: "-l 宽度 2", args: ["-l", "a", "b"], a: tenA, b: tenB },
  /* 标准输入：'-' 与省略 FILE2 */
  { name: "stdin 在前", args: ["-", "b"], b: abcNl, stdin: abdNl },
  { name: "stdin 在后", args: ["a", "-"], a: abcNl, stdin: abdNl },
  { name: "省略 FILE2 读 stdin", args: ["a"], a: abcNl, stdin: abdNl },
  { name: "只给 - 与省略 FILE2", args: ["-"], stdin: abcNl },
  { name: "两个 - 同名短路", args: ["-", "-"], stdin: abcNl },
  { name: "-l stdin 对普通文件列宽", args: ["-l", "-", "b"], b: wideB, stdin: wideA },
  /* 同名文件不同跳过 */
  { name: "同名同跳过短路", args: ["a", "a"], a: abcNl },
  { name: "同名不同跳过", args: ["-i", "1:2", "a", "a"], a: text("abcd") },
  /* 错误：操作数、打开、目录读、选项冲突 */
  { name: "缺少全部操作数", args: [] },
  { name: "缺少操作数只给 -l", args: ["-l"] },
  { name: "多余操作数", args: ["a", "b", "1", "2", "e"], a: abcNl, b: abdNl },
  { name: "位置 skip1 无效", args: ["a", "b", "x", "1"], a: abcNl, b: abdNl },
  { name: "位置 skip2 无效", args: ["a", "b", "1", "x"], a: abcNl, b: abdNl },
  { name: "第一文件不存在", args: ["missing", "a"], a: abcNl },
  { name: "第二文件不存在", args: ["a", "missing"], a: abcNl },
  { name: "-s 打开失败静默", args: ["-s", "missing", "a"], a: abcNl },
  { name: "目录读失败", args: ["d", "a"], a: abcNl },
  { name: "-s 目录读失败仍报错", args: ["-s", "d", "a"], a: abcNl },
  { name: "两个目录同名短路", args: ["d", "d"] },
  { name: "-- 后 -b 当文件名", args: ["--", "-b", "a"], a: abcNl },
  { name: "-l 与 -s 冲突", args: ["-ls", "a", "b"], a: abcNl, b: abdNl },
  { name: "-s 与 -l 冲突", args: ["-sl", "a", "b"], a: abcNl, b: abdNl },
  { name: "-sln 冲突优先于缺参", args: ["-sln", "a", "b"], a: abcNl, b: abdNl },
  /* 数值错误（不是 getopt 产生的文字，跨 GNU 构建稳定） */
  { name: "-n 负数", args: ["-n", "-1", "a", "b"], a: abcNl, b: abdNl },
  { name: "-i 负数", args: ["-i", "-1", "a", "b"], a: abcNl, b: abdNl },
  { name: "-n 八进制非法", args: ["-n", "09", "a", "b"], a: abcNl, b: abdNl },
  { name: "-i 八进制非法", args: ["-i", "09", "a", "b"], a: abcNl, b: abdNl },
  { name: "-n 二进制前缀非法", args: ["-n", "0b11", "a", "b"], a: abcNl, b: abdNl },
  { name: "-n 溢出", args: ["-n", "9223372036854775808", "a", "b"], a: abcNl, b: abdNl },
  { name: "-i 溢出", args: ["-i", "9223372036854775808", "a", "b"], a: abcNl, b: abdNl },
  { name: "-n Z 后缀溢出", args: ["-n", "1Z", "a", "b"], a: abcNl, b: abdNl },
  { name: "-n Y 后缀溢出", args: ["-n", "1Y", "a", "b"], a: abcNl, b: abdNl },
  { name: "-i 1kiB 后缀", args: ["-i", "1kiB", "a", "b"], a: skipA, b: skipB },
  { name: "--bytes= 空值", args: ["--bytes=", "a", "b"], a: abcNl, b: abdNl },
  { name: "-i 冒号后空", args: ["-i", "2:", "a", "b"], a: abcNl, b: abdNl },
  { name: "-i 冒号开头", args: ["-i", ":2", "a", "b"], a: abcNl, b: abdNl },
  { name: "-i 多余冒号", args: ["-i", "2:2:2", "a", "b"], a: abcNl, b: abdNl },
  { name: "-n 粘连非法", args: ["-n", "2a", "b", "c"], a: abcNl, b: abdNl },
  { name: "-sn 吃下一个参数", args: ["-sn", "a", "b"], a: abcNl, b: abdNl },
  /* 跨块与二进制 */
  { name: "大文件相同", args: ["a", "b"], a: bigA, b: copy(bigA) },
  { name: "大文件末段差异", args: ["a", "b"], a: bigA, b: bigDiff },
  { name: "大文件 -l 稀疏差异", args: ["-l", "a", "b"], a: bigA, b: bigSparse },
  { name: "大文件 -bl 表示", args: ["-bl", "a", "b"], a: bigA, b: bigDiff },
  { name: "大文件跨块行号", args: ["a", "b"], a: bigLineA, b: bigLineB },
  { name: "大二进制 NUL 与 255", args: ["-b", "a", "b"], a: bigZeroA, b: bigZeroB },
  { name: "大二进制 -l", args: ["-l", "a", "b"], a: bigZeroA, b: bigZeroB },
];

/* git/glibc 的 getopt 诊断措辞随构建而变（Windows Git Bash 实测为
 * "unknown option -- x" 等）；这几项在 win32 逐字节比较，非 win32 只核对
 * 退出码、空 stdout、非空 stderr 和 GNU 的 Try 提示。 */
const getoptErrorCases = [
  { name: "未知短选项", args: ["-h", "a", "b"], a: abcNl, b: abdNl },
  { name: "未知短选项 x", args: ["-x", "a", "b"], a: abcNl, b: abdNl },
  { name: "未知长选项", args: ["--bad", "a", "b"], a: abcNl, b: abdNl },
  { name: "未知长选项带值", args: ["--bad=x", "a", "b"], a: abcNl, b: abdNl },
  { name: "长选项歧义 print", args: ["--print", "a", "b"], a: abcNl, b: abdNl },
  { name: "长选项歧义 v", args: ["--v"], a: abcNl },
  { name: "长选项缺参 bytes", args: ["--bytes", "a", "b"], a: abcNl, b: abdNl },
  { name: "长选项缺参 ignore-initial", args: ["--ignore-initial"], a: abcNl },
  { name: "长选项多给值 verbose", args: ["--verbose=x", "a", "b"], a: abcNl, b: abdNl },
  { name: "长选项多给值 help", args: ["--help=x"], a: abcNl },
  { name: "短选项缺参 -i", args: ["-i"], a: abcNl },
  { name: "短选项缺参 -n", args: ["-n"], a: abcNl },
  { name: "空长选项名", args: ["--=x", "a", "b"], a: abcNl, b: abdNl },
  { name: "未知长前缀 comp", args: ["--comp", "a", "b"], a: abcNl, b: abdNl },
];

const empty = Buffer.alloc(0);
suite("cmp", [
  ...[...functionalCases, ...getoptErrorCases].map(item => ({ ...item,
    files: { a: item.a ?? empty, b: item.b ?? empty, ...(item.c ? { c: item.c } : {}) },
    diagnostic: getoptErrorCases.includes(item) && process.platform !== "win32" ? "getopt" : undefined,
  })),
  ...["--help", "--version"].map(arg => ({ name: arg, args: [arg], help: arg.slice(2) })),
], { dirs: ["d"] });
