/**
 * echo.obr 的 GNU coreutils 8.32 对照回归（只针对本任务）。
 *
 * 1. 用 Toolchain/Build/Plan.mjs 取 bin/echo 的 sources/flags，真编译原文件；另用同一份
 *    flags 加 --legacy 再编一次。不把 echo.obr 的文件头当规格。
 * 2. 复制主机变体：去掉 #DYN 与 env/stream/mem/exit 的导入，保留 memory / status / text，
 *    用 echohost.mr 声明最小 OS 边界。宿主桩在 Zcp3Core/ZbinRuntime 上把 obr::stream 的
 *    stdout 写/关闭、stderr 文本、堆分配、退出码和 POSIXLY_CORRECT 存在位桥到内存窗口；
 *    每个用例独立创建 GNU 与宿主两份 mkdtemp 沙箱（echo 本身不访问文件系统，沙箱是受控
 *    cwd/参数文件位置）。宿主真执行编出的 ZCP3 机器码，逐字节收集 stdout/stderr（含 NUL）
 *    与退出码。注入写失败时宿主桩返回指定的负 errno，用来核对 GNU 的 close_stdout 文案。
 * 3. GNU 参考：Linux 用 /bin/bash 或 /usr/bin/bash 承接 /usr/bin/echo；Windows 从
 *    process.env.ProgramFiles 推导 Git Bash 的 /usr/bin/echo。参数经 NUL 分隔文件交给
 *    mapfile，避免 bash.exe 对引号/换行的二次解析；exec -a 控制 argv[0]；LC_ALL=C，
 *    POSIXLY_CORRECT 按用例设置或删除。找不到 GNU echo 时明确跳过对照，但仍跑宿主自检
 *    与有硬编码期望值的用例。GNU 不是 8.32 时，普通行为仍与 GNU 对照，只有 --help/
 *    --version 正文改由本文件内嵌的 8.32 精确文本核对（其它版本的版本串当然不同）。
 * 4. 覆盖：选项簇与停止规则、--/--foo/-x/单独 -、help/version 及 argv[0]、参数空串与
 *    空格、-e 完整转义集以及边界（\c、未知转义、尾随反斜杠、\x 无位数、\0NNN、\NNN、
 *    八进制 511 截断、NUL 输出）、-E/重复/后写覆盖、POSIXLY_CORRECT（含空值）对选项、
 *    help/version 与强制转义的关闭、非 ASCII 参数、接近 8192 字节的参数、120 个参数、
 *    stdin 不被读取、stdout 关闭与满盘（GNU 对照）、短写续写、部分写失败、EPIPE、
 *    关闭失败（后三种宿主注入，GNU 无法从 Obr 发射信号或稳定制造同类失败）。
 * 5. 已知限制与平台差异（不拿平台偶然行为充数）：
 *    - Obr 的 string/argv 是合法 UTF-8 标量，无法表达 argv 内的 NUL 或非法 UTF-8；
 *      OS 的 argv 本身也不能含 NUL。转义产生的 NUL/高位字节由本测试逐字节比较。
 *    - 参考构建（Git Bash/MSYS）的 set_program_name 会把 argv[0] 结尾的 .exe（大小写
 *      不敏感）去掉，帮助和写错误前缀都是如此；本实现按 POSIX 主机保留 argv[0] 原样。
 *      带 .exe 的 argv[0] 用例在 win32 只做宿主期望断言，在其它平台与 GNU 逐字节对照。
 *    - 断管：GNU 通常被 SIGPIPE 终止（141，stderr 空）；Obr 无法发信号，写失败转成
 *      "echo: write error: Broken pipe" 退出 1。这是剩余差异，只在宿主侧断言。
 *    - GNU stdio 缓冲大小随平台/目标类型变化；本实现固定 65536 字节显式缓冲。成功输出
 *      与退出收尾一致；注入部分写时已提交的前缀取决于缓冲策略，因此短写/部分失败按
 *      宿主桩的注入契约断言，不冒充 GNU 实测。
 *
 * 这不是整机验收：不声称验证内核装载、动态库或真实管道；验证的是按 Plan 标志真编译出的
 * ZCP3 代码在宿主窗口桥下的选项/转义/参数/写失败行为。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const suffix = process.platform === "win32" ? ".exe" : "";
const obrc = path.join(repo, "Compiler/ObrCompiler", `obrc${suffix}`);
const { guestTargets } = await import("./Build/Plan.mjs");

const target = guestTargets(repo).find((item) => item.id === "bin/echo");
assert.ok(target, "Plan.mjs 里必须有 bin/echo");

fs.mkdirSync(path.join(repo, "dev", "tmp"), { recursive: true });
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "echo-gnu-"));
process.on("exit", () => {
  try {
    fs.rmSync(work, { recursive: true, force: true });
  } catch {
    /* 退出阶段只能尽力而为。 */
  }
});

function compile(sources, flags, output, label) {
  const result = spawnSync(obrc, [...sources, ...flags, "-o", output], {
    encoding: "utf8",
    timeout: 300000,
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(
    result.status,
    0,
    `${label} 编译失败（status ${result.status}）：\n${result.stdout}\n${result.stderr}`,
  );
}

/* 1. Plan 标志与 --legacy 都真编译。 */
compile(target.sources, target.flags, path.join(work, "echo-plan.bin"), "Plan flags 原文件");
compile(target.sources, [...target.flags, "--legacy"], path.join(work, "echo-legacy.bin"), "--legacy 原文件");

/* 2. 主机变体：只替换 OS 边界。 */
const echoSource = path.join(repo, "ZerOS-PRO/Resource/Bin/echo.obr");
let source = fs.readFileSync(echoSource, "utf8");
const beforeStrip = source;
source = source
  .split("\n")
  .filter((line) => line.trim() !== "#DYN")
  .filter((line) => !/^import obr\.(env\.env|fs\.stream|mem\.heap|proc\.exit);$/.test(line.trim()))
  .join("\n");
assert.notEqual(source, beforeStrip, "echo.obr 的 #DYN/OS 导入形态变了，宿主变体需要同步");
assert.ok(source.includes("import memory;"), "echo.obr 应保留 memory 导入");
assert.ok(source.includes("import obr.sys.status;"), "echo.obr 应保留 obr.sys.status 导入");
assert.ok(source.includes("import obr.text.text;"), "echo.obr 应保留 obr.text.text 导入");
source = source.replace("import memory;", "import memory;\nimport echohost;");

const hostMr = String.raw`
import memory;
namespace obr {
namespace stream {
const long StandardIn = 0L;
const long StandardOut = 1L;
const long StandardErr = 2L;
deRfun writeFrom(long fd, long offset, long address, long count): long;
deRfun close(long fd): long;
deRfun writeText(long fd, string text): long;
}
}
namespace obr {
namespace mem {
deRfun alloc(long size): long;
}
}
namespace obr {
namespace exit {
deRfun once(long code): long;
}
}
namespace obr {
namespace env {
@Fails deRfun get(string name): string;
}
}
`;
fs.writeFileSync(path.join(work, "echohost.mr"), hostMr);

/*
 * 宿主窗口布局（字节偏移；Zcp3Core/ZbinRuntime 的 RAM 映射按字节地址）。
 *   ARGS=524288：main 参数块（与编译器 prologue 的 home+524288 一致）。
 *   CTL=1000000：注入与 POSIXLY_CORRECT 存在位；HEAP=2M..4M；OUT=5M..9M；ERR=10M..12M。
 * 桩用 guest 地址 home+offset 访问，与 JS 的 window 下标一致。
 */
const HOME = 0x2000000;
const WINDOW = 16 * 1024 * 1024;
const ARGS = 524288;
const HEAP_START = 2_000_000;
const HEAP_END = 4_000_000;
const CTL = 1_000_000;
const CTL_WRITE_MODE = CTL + 0;
const CTL_FAIL_STATUS = CTL + 8;
const CTL_BUDGET = CTL + 16;
const CTL_CLOSE_STATUS = CTL + 24;
const CTL_POSIX = CTL + 32;
const OUT_USED = 5_000_000;
const OUT_DATA = 5_000_256;
const OUT_LIMIT = 4_000_000;
const ERR_USED = 10_000_000;
const ERR_DATA = 10_000_256;
const ERR_LIMIT = 2_000_000;

const stubs = String.raw`
const long hHome = ${HOME}L;
const long hHeapStart = ${HEAP_START}L;
const long hHeapEnd = ${HEAP_END}L;
const long hCtl = ${CTL}L;
const long hOutUsed = ${OUT_USED}L;
const long hOutData = ${OUT_DATA}L;
const long hOutLimit = ${OUT_LIMIT}L;
const long hErrUsed = ${ERR_USED}L;
const long hErrData = ${ERR_DATA}L;
const long hErrLimit = ${ERR_LIMIT}L;

/* 描述符 1 的写桩：mode 0 正常，1 每次最多 3 字节（短写），2 先写 budget 字节再按
   failStatus 失败（部分写失败），3 立刻按 failStatus 失败（断管/满盘/关闭描述符）。
   缓冲内容按位地址约定相邻隔 8 位存放，这里按同样步长取字节并连续放进宿主输出区。 */
deRfun obr::stream::writeFrom(long fd, long offset, long address, long count): long {
  if (fd != 1L) {
    return -9L;
  }
  long mode = memory::load64(hHome + hCtl + 0L);
  long failStatus = memory::load64(hHome + hCtl + 8L);
  long budget = memory::load64(hHome + hCtl + 16L);
  if (mode == 3L) {
    return failStatus;
  }
  if (mode == 2L && budget <= 0L) {
    return failStatus;
  }
  long allow = count;
  if (mode == 1L && allow > 3L) {
    allow = 3L;
  }
  if (mode == 2L && allow > budget) {
    allow = budget;
  }
  if (allow < 0L) {
    allow = 0L;
  }
  long used = memory::load64(hHome + hOutUsed);
  long index = 0L;
  while (index < allow && used < hOutLimit) {
    long unit = memory::loadOctet(address + index * 8L);
    if (unit < 0L) {
      unit = unit + 256L;
    }
    memory::storeOctet(unit, hHome + hOutData + used);
    used = used + 1L;
    index = index + 1L;
  }
  memory::store64(used, hHome + hOutUsed);
  if (mode == 2L) {
    memory::store64(budget - allow, hHome + hCtl + 16L);
  }
  if (index < count) {
    /* mode 0 只有在宿主输出区放不下时才走到这里；1/2 是刻意的短写，续写调用会
       继续推进（mode 2 的 budget 用完后下一次调用才返回 failStatus）。 */
    if (mode == 0L) {
      return -28L;
    }
    return index;
  }
  return index;
}

deRfun obr::stream::close(long fd): long {
  if (fd == 1L) {
    return memory::load64(hHome + hCtl + 24L);
  }
  return 0L;
}

deRfun obr::stream::writeText(long fd, string text): long {
  if (fd != 2L) {
    return 0L;
  }
  long used = memory::load64(hHome + hErrUsed);
  int count = length(text);
  int index = 0;
  while (index < count && used < hErrLimit) {
    long unit = (long)text[index];
    if (unit < 0L) {
      unit = unit + 256L;
    }
    if (unit > 255L) {
      unit = unit % 256L;
    }
    memory::storeOctet(unit, hHome + hErrData + used);
    used = used + 1L;
    index = index + 1;
  }
  memory::store64(used, hHome + hErrUsed);
  return used;
}

deRfun obr::mem::alloc(long size): long {
  static long bump = 0L;
  if (bump == 0L) {
    bump = hHome + hHeapStart;
  }
  if (size < 0L || bump + size > hHome + hHeapEnd) {
    return 0L;
  }
  long block = bump;
  bump = bump + size;
  return block;
}

deRfun obr::exit::once(long code): long {
  return code;
}

@Fails deRfun obr::env::get(string name): string {
  if (name == "POSIXLY_CORRECT" && memory::load64(hHome + hCtl + 32L) == 1L) {
    return "1";
  }
  throw fail.of(2L);
}
`;
const hostSource = path.join(work, "echo-host.obr");
fs.writeFileSync(hostSource, source + "\n" + stubs);
compile([hostSource], target.flags, path.join(work, "echo-host.bin"), "主机变体");

/* 3. 打包 Zcp3Core/ZbinRuntime 供宿主执行。 */
const bundle = await build({
  stdin: {
    contents: `
      import { ZerOS as CoreRoot } from "./Native/Zcp3Core";
      import { ZerOS as RuntimeRoot } from "./Native/ZbinRuntime";
      export const Core = CoreRoot.Hardware.Cpu;
      export const Runtime = RuntimeRoot.Hardware.Cpu;
    `,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "echo-gnu-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const { Runtime } = await import(
  "data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64")
);
const hostBytes = fs.readFileSync(path.join(work, "echo-host.bin"));

function readU64(bytes, offset) {
  let value = 0n;
  for (let index = 7; index >= 0; index -= 1) value = (value << 8n) | BigInt(bytes[offset + index] ?? 0);
  return value;
}
function writeU64(bytes, offset, value) {
  let rest = BigInt.asUintN(64, value);
  for (let index = 0; index < 8; index += 1) {
    bytes[offset + index] = Number(rest & 255n);
    rest >>= 8n;
  }
}

/* 宿主执行：参数块 + 控制窗口 + Zcp3Core/ZbinRuntime 真跑。 */
function runHost(args, options = {}) {
  const argv0 = options.argv0 ?? "echo";
  const argv = [argv0, ...args];
  const window = new Uint8Array(WINDOW);
  const argView = new DataView(window.buffer, ARGS, 16384);
  argView.setBigUint64(0, BigInt(argv.length), true);
  let textOffset = 0;
  for (let index = 0; index < argv.length; index += 1) {
    const bytes = Buffer.from(argv[index], "utf8");
    assert.ok(index < 128, "参数个数不能超过 128");
    assert.ok(textOffset + bytes.length <= 8192, "参数字节总数不能超过 8192");
    argView.setBigUint64(32 + index * 8, BigInt(bytes.length), true);
    window.set(bytes, ARGS + 2080 + textOffset);
    textOffset += bytes.length;
  }
  const injection = options.injection ?? {};
  writeU64(window, CTL_WRITE_MODE, BigInt(injection.writeMode ?? 0));
  writeU64(window, CTL_FAIL_STATUS, BigInt(injection.failStatus ?? 0));
  writeU64(window, CTL_BUDGET, BigInt(injection.budget ?? 0));
  writeU64(window, CTL_CLOSE_STATUS, BigInt(injection.closeStatus ?? 0));
  writeU64(window, CTL_POSIX, options.posix === true ? 1n : 0n);

  /* 只允许 prologue 的 core()/home() 两个 query；其它 svc 会说明程序尝试了 OS 操作
     （例如读 stdin / 访问文件），echo 不应发出。 */
  const svcCalls = [];
  const platform = {
    svc(envelope, address, core) {
      const view = new DataView(envelope.buffer, envelope.byteOffset, envelope.byteLength);
      const group = view.getBigUint64(24, true);
      const operation = view.getBigUint64(32, true);
      svcCalls.push(`${group}:${operation}`);
      if (group === 1n && operation === 36n) return 0n; // core()
      if (group === 2n && operation === 1n) return BigInt(HOME); // home()
      return 0n;
    },
  };
  const runtime = new Runtime.ZbinRuntime({
    platform,
    extraMappings: [
      { kind: "ram", start: BigInt(HOME), memory: window, readable: true, writable: true, executable: false, label: "echo:home" },
    ],
  });
  const installed = runtime.loadExecutable(hostBytes, { role: "exec" });
  const outcome = installed.core.runSlice(400_000_000);
  assert.equal(outcome.kind, "halt", `宿主执行没有正常停机：${outcome.kind}`);
  for (const call of svcCalls) {
    assert.ok(
      call === "1:36" || call === "2:1",
      `echo 发出了不期待的 OS 服务调用 ${call}（应只查询 core/home，不读 stdin/不访问文件）`,
    );
  }
  const outUsed = Number(readU64(window, OUT_USED));
  const errUsed = Number(readU64(window, ERR_USED));
  return {
    stdout: Buffer.from(window.subarray(OUT_DATA, OUT_DATA + outUsed)),
    stderr: Buffer.from(window.subarray(ERR_DATA, ERR_DATA + errUsed)),
    status: Number(installed.core.getRegister(0)),
  };
}

/* 4. GNU 参考。Git Bash 路径从 ProgramFiles 推导，仓库里不出现盘符字面量。 */
function findBash() {
  if (process.platform !== "win32") {
    for (const candidate of ["/bin/bash", "/usr/bin/bash"]) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return null;
  }
  const roots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(
    (root) => typeof root === "string" && root.length > 0,
  );
  const candidates = [
    process.env.GIT_BASH,
    ...roots.flatMap((root) => [
      path.join(root, "Git", "usr", "bin", "bash.exe"),
      path.join(root, "Git", "bin", "bash.exe"),
    ]),
  ].filter((candidate) => typeof candidate === "string" && fs.existsSync(candidate));
  return candidates.length > 0 ? candidates[0] : null;
}

const bash = findBash();
const gnuEnv = { ...process.env, LC_ALL: "C", LANG: "C" };
for (const name of ["POSIXLY_CORRECT", "LANGUAGE", "LC_MESSAGES", "LC_CTYPE", "BASH_ENV", "ENV"]) {
  delete gnuEnv[name];
}

function runGnuRaw(args, argv0, cwd, options = {}) {
  if (bash === null) return null;
  const argFile = path.join(cwd, "gnu-argv.bin");
  fs.writeFileSync(
    argFile,
    Buffer.concat(args.map((arg) => Buffer.concat([Buffer.from(arg, "utf8"), Buffer.from([0])]))),
  );
  const env = { ...gnuEnv };
  if (options.posix !== undefined) env.POSIXLY_CORRECT = options.posix;
  const script =
    'mapfile -d "" -t __echo_args < "$1"; exec -a "$2" /usr/bin/echo "${__echo_args[@]}"' +
    (options.redirect ?? "");
  const result = spawnSync(bash, ["-c", script, "echo", argFile, argv0], {
    cwd,
    env,
    encoding: null,
    input: options.input === undefined ? undefined : Buffer.from(options.input, "utf8"),
    maxBuffer: 64 * 1024 * 1024,
    timeout: 30000,
  });
  return {
    status: result.status,
    signal: result.signal,
    stdout: Buffer.from(result.stdout ?? []),
    stderr: Buffer.from(result.stderr ?? []),
  };
}

function resolveGnuEcho() {
  const probeDir = fs.mkdtempSync(path.join(work, "probe-"));
  const probe = runGnuRaw(["--version"], "echo", probeDir);
  if (probe === null || probe.status !== 0) return null;
  const text = probe.stdout.toString("utf8");
  if (!text.startsWith("echo (GNU coreutils)")) return null;
  const match = /^echo \(GNU coreutils\)\s+(\S+)/.exec(text);
  return {
    version: match ? match[1] : "",
    run: (args, argv0, cwd, options = {}) => runGnuRaw(args, argv0, cwd, options),
  };
}
const gnu = resolveGnuEcho();
const exactText = gnu !== null && gnu.version === "8.32";

const fullAvailable =
  bash !== null && spawnSync(bash, ["-c", "test -e /dev/full"], { encoding: null, timeout: 30000 }).status === 0;

/* 5. GNU 8.32 内嵌的精确帮助/版本文本（同时用于 GNU 非 8.32 与找不到 GNU 时的宿主自检）。 */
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

/* 7. 宿主期望（用于平台差异、宿主专属与找不到 GNU 时的自检）。 */
function describe(bytes) {
  const text = bytes.toString("latin1").replace(/[\x00-\x1f\x7f-\xff]/g, (ch) =>
    "\\x" + ch.charCodeAt(0).toString(16).padStart(2, "0"),
  );
  return `${JSON.stringify(text)} (hex ${bytes.toString("hex")})`;
}
function assertHostExpected(testCase, actual) {
  const expected = testCase.expected;
  assert.ok(expected, `${testCase.name} 缺少宿主期望`);
  assert.equal(actual.status, expected.status, `${testCase.name} 退出码不符`);
  assert.deepEqual(actual.stdout, Buffer.from(expected.stdout, "utf8"), `${testCase.name} stdout 不符：${describe(actual.stdout)}`);
  assert.deepEqual(actual.stderr, Buffer.from(expected.stderr, "utf8"), `${testCase.name} stderr 不符：${describe(actual.stderr)}`);
}
function assertHostStrict(testCase, actual) {
  const expected = testCase.hostOnly;
  assert.equal(actual.status, expected.status, `${testCase.name} 退出码不符`);
  assert.deepEqual(actual.stdout, Buffer.from(expected.stdout, "utf8"), `${testCase.name} stdout 不符：${describe(actual.stdout)}`);
  assert.deepEqual(actual.stderr, Buffer.from(expected.stderr, "utf8"), `${testCase.name} stderr 不符：${describe(actual.stderr)}`);
}
function assertHelpVersion(testCase, actual) {
  const argv0 = testCase.argv0 ?? "echo";
  assert.equal(actual.status, 0, `${testCase.name} 退出码应为 0`);
  assert.equal(actual.stderr.length, 0, `${testCase.name} stderr 应为空：${describe(actual.stderr)}`);
  const want = testCase.helpVersion === "help" ? expectedHelp(argv0) : expectedVersion;
  assert.deepEqual(actual.stdout, Buffer.from(want, "utf8"), `${testCase.name} 正文不符：${describe(actual.stdout)}`);
}

/* 8. 逐用例对照。 */
const safeName = (value) => value.replace(/[^a-z0-9]/gi, "_");
let compared = 0;
let hostOnly = 0;
let skipped = 0;
let caseIndex = 0;
for (const testCase of cases) {
  caseIndex += 1;
  const tag = `${caseIndex}-${safeName(testCase.name)}`;
  const sandboxGnu = fs.mkdtempSync(path.join(work, tag + "-gnu-"));
  const sandboxHost = fs.mkdtempSync(path.join(work, tag + "-host-"));
  const argv0 = testCase.argv0 ?? "echo";
  const injection =
    testCase.hostOnly?.injection ??
    (testCase.stdoutFail === "closed"
      ? { writeMode: 3, failStatus: -9, closeStatus: -9 }
      : testCase.stdoutFail === "full"
        ? { writeMode: 3, failStatus: -28 }
        : {});
  const actual = runHost(testCase.args, {
    argv0,
    posix: testCase.posix !== undefined,
    injection,
  });

  if (testCase.hostOnly !== undefined) {
    assertHostStrict(testCase, actual);
    hostOnly += 1;
    continue;
  }

  const normalHelpVersion =
    testCase.helpVersion !== undefined && testCase.stdoutFail === undefined;
  let asserted = false;
  if (normalHelpVersion) {
    assertHelpVersion(testCase, actual);
    asserted = true;
  }

  const hostOwn =
    testCase.msysDiffers === true && process.platform === "win32";
  const fullUnavailable = testCase.stdoutFail === "full" && !fullAvailable;
  const gnuComparable =
    gnu !== null &&
    !hostOwn &&
    !fullUnavailable &&
    !(normalHelpVersion && !exactText);

  if (gnuComparable) {
    const redirect =
      testCase.stdoutFail === "closed"
        ? " 1>&-"
        : testCase.stdoutFail === "full"
          ? " 1>/dev/full"
          : "";
    const expected = gnu.run(testCase.args, argv0, sandboxGnu, {
      posix: testCase.posix,
      redirect,
      input: testCase.input,
    });
    const label = `echo ${testCase.args.map((arg) => JSON.stringify(arg)).join(" ")}（${testCase.name}）`;
    assert.equal(actual.status, expected.status, `${label} 退出码不同（宿主 ${actual.status}，GNU ${expected.status}）`);
    assert.deepEqual(
      actual.stdout,
      expected.stdout,
      `${label} stdout 不同：宿主 ${describe(actual.stdout)}，GNU ${describe(expected.stdout)}`,
    );
    assert.deepEqual(
      actual.stderr,
      expected.stderr,
      `${label} stderr 不同：宿主 ${describe(actual.stderr)}，GNU ${describe(expected.stderr)}`,
    );
    compared += 1;
    continue;
  }

  if (asserted) {
    hostOnly += 1;
    continue;
  }
  if (testCase.expected !== undefined) {
    assertHostExpected(testCase, actual);
    hostOnly += 1;
    continue;
  }
  skipped += 1;
  void sandboxHost;
}

/* 9. GNU 缺失时至少核对硬编码的宿主自检（上面已按 expected/helpVersion/hostOnly 执行），
 *    另外补一个无期望值的快速冒烟，确保宿主二进制确实可执行。 */
if (gnu === null) {
  const smoke = runHost(["-n", "a", "", "b"]);
  assert.equal(smoke.status, 0);
  assert.deepEqual(smoke.stdout, Buffer.from("a  b", "utf8"));
  assert.equal(smoke.stderr.length, 0);
}

let summary;
if (gnu === null) {
  summary =
    `echo-gnu: Plan/legacy 编译与宿主执行通过；${hostOnly} 个宿主专项/自检通过；` +
    `未找到 GNU echo，跳过 ${skipped} 个对照用例`;
} else {
  summary =
    `echo-gnu: Plan/legacy 编译与宿主执行通过；${compared} 个 GNU 对照用例、` +
    `${hostOnly} 个宿主专项/自检通过` +
    `（GNU ${gnu.version}，LC_ALL=C${skipped > 0 ? `，跳过 ${skipped} 个对照用例` : ""}）`;
}
fs.rmSync(work, { recursive: true, force: true });
console.log(summary);
