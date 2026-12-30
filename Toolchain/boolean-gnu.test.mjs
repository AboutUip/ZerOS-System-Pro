/**
 * true.obr / false.obr 的 GNU 对照回归（只针对本任务）。
 *
 * 1. 用 Toolchain/Build/Plan.mjs 分别取 bin/true 与 bin/false 的 sources/flags，真编译
 *    两个原文件；另各用同一份 flags 加 --legacy 再编一次。不把文件头注释当规格：
 *    GNU coreutils 8.32 的 true/false 根本不做 getopt，只在“唯一参数恰为 --help 或
 *    --version”时输出版本/帮助；其余 -h、--、-x、--bogus、--help=x、额外操作数等全部
 *    静默忽略。true 正常退出 0，false 正常退出 1；false 的 --help/--version 输出文案后
 *    仍退出 1（实测 8.32，不是 0）。
 * 2. 复制主机变体：去掉 #DYN 与 obr.sys.stdout / obr.sys.stderr / obr.proc.exit 的
 *    导入，补上 Zcp3Core/ZbinRuntime 能执行的桩。桩模拟公开 stdout 的缓冲：text 只把
 *    UTF-8 八位组排进窗口缓冲，flush 才真正搬到 stdout 区；有缓冲字节时可按宿主开关
 *    让 flush 失败，或让 text 直接失败。stderr 也按同样方式进独立缓冲并支持写失败开关；
 *    exit::once 把退出码交回 main。每个用例新建独立 mkdtemp 沙箱作为受控 cwd（宿主不
 *    访问文件系统，仅用于核对无副作用），argv[0] 与参数、环境由宿主按例摆放。编出的
 *    ZCP3 机器码由 ZbinRuntime 真执行，比较 stdout/stderr 原始字节与退出码。
 * 3. GNU 参考：Linux 用 /usr/bin/true、/usr/bin/false；Windows 从 ProgramFiles 推导
 *    Git Bash，用 /usr/bin/true.exe、/usr/bin/false.exe。NUL 分隔的参数文件 + mapfile
 *    把任意参数原样转交，exec -a 控制 argv[0]，LC_ALL=C，POSIXLY_CORRECT 按用例显式
 *    设置或清除。只接受 coreutils 8.32 作为逐字节参考；找不到或版本不符时明确跳过该
 *    命令的全部 GNU 对照并计数，仍跑宿主自检。
 * 4. 平台与剩余差异（按实测记录，不拿它充数）：
 *    - Git Bash 8.32 的 set_program_name 把 argv[0] 末尾 ".exe"（不分大小写、总长 > 4）
 *      去掉；Linux 的 GNU 不去掉。实现按 Windows 参考构建的实测规则处理 .exe，因此
 *      argv0 带 .exe 的用例在 win32 与 GNU 逐字节对照，在其它平台只做宿主专项断言。
 *    - stdout 写失败：真实 GNU 退出 1（false 本来就退出 1）并在 stderr 写
 *      "<程序名>: write error: <strerror>"；没有正文输出的调用不写描述符，关闭 stdout
 *      时 true 仍退出 0、无诊断。Obr 公共输出库只返回失败、没有 errno，宿主统一写
 *      "<程序名>: write error\n" 并退出 1；这里比较退出码、stdout 与消息前缀，不要求
 *      errno 后缀字节相等。关闭 stderr 时 GNU 和宿主都不留下 stderr，退出码不变。
 *    - 每个用例为 GNU 与宿主各建一份新沙箱，并放入哨兵文件；运行前后比较文件树与内容，
 *      确认两命令没有创建、删除或改写文件。宿主没有 fs 桥，结构上也无法访问文件系统。
 * 5. 能力边界：Obr 的 string 是 Unicode 标量，main 的 argv 解码要求合法 UTF-8，无法
 *    表达 NUL 与非法 UTF-8；本测试不穷举全部字符串组合，只覆盖选项、操作数、argv[0]、
 *    POSIXLY_CORRECT、帮助/版本与写失败的代表面。不声称验证内核装载、动态库、真实管道
 *    或整机；验证的是按 Plan 标志真编译出的 ZCP3 代码在宿主桥下的行为。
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

const allTargets = guestTargets(repo);
const targets = {
  true: allTargets.find((item) => item.id === "bin/true"),
  false: allTargets.find((item) => item.id === "bin/false"),
};
assert.ok(targets.true, "Plan.mjs 里必须有 bin/true");
assert.ok(targets.false, "Plan.mjs 里必须有 bin/false");

fs.mkdirSync(path.join(repo, "dev", "tmp"), { recursive: true });
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "boolean-gnu-"));
/* 断言失败时也清掉临时沙箱；成功路径末尾还有一次显式删除。 */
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

/* 1. 按 Plan 的 sources/flags 编译两个原文件；旧后端只要求能编。 */
for (const command of ["true", "false"]) {
  const target = targets[command];
  compile(target.sources, target.flags, path.join(work, `${command}-plan.bin`), `${command} Plan flags 原文件`);
  compile(
    target.sources,
    [...target.flags, "--legacy"],
    path.join(work, `${command}-legacy.bin`),
    `${command} --legacy 原文件`,
  );
}

/* 2. 宿主窗口地址与桩。公开 stdout 是缓冲的：text 只排进窗口，flush 才写 stdout 区。 */
const HOME = 0x2000000;
const WINDOW = 64 * 1024 * 1024;
const ARGS = 524288;
const FAIL = 1048576;
const ERR_FAIL = 1048584;
const BUFFER_USED = 12000000;
const BUFFER_DATA = 12000128;
const BUFFER_LIMIT = 4 * 1024 * 1024;
const OUT_USED = 20000000;
const OUT_DATA = 20000128;
const OUT_LIMIT = 8 * 1024 * 1024;
const ERR_USED = 30000000;
const ERR_DATA = 30000128;
const ERR_LIMIT = 4 * 1024 * 1024;

const stubs = String.raw`
import memory;

deRfun stubU8(long addr): long {
  long value = memory::loadOctet(addr);
  if (value < 0L) {
    value = value + 256L;
  }
  return value;
}

deRfun stubFlag(long home, long slot): long {
  return memory::load64(home + slot);
}

/* 把字符串按 UTF-8 排进窗口缓冲；空间不够就交回失败，模拟写错误。 */
deRfun stubPut(long home, string text, long usedAt, long dataAt, long limit): long {
  long used = memory::load64(home + usedAt);
  int count = length(text);
  int i = 0;
  while (i < count) {
    long c = (long)text[i];
    long need = 1L;
    if (c >= 65536L) {
      need = 4L;
    } else if (c >= 2048L) {
      need = 3L;
    } else if (c >= 128L) {
      need = 2L;
    }
    if (used + need > limit) {
      return 1L;
    }
    if (c < 128L) {
      memory::storeOctet(c, home + dataAt + used);
    } else if (c < 2048L) {
      memory::storeOctet(192L + c / 64L, home + dataAt + used);
      memory::storeOctet(128L + c % 64L, home + dataAt + used + 1L);
    } else if (c < 65536L) {
      memory::storeOctet(224L + c / 4096L, home + dataAt + used);
      memory::storeOctet(128L + (c / 64L) % 64L, home + dataAt + used + 1L);
      memory::storeOctet(128L + c % 64L, home + dataAt + used + 2L);
    } else {
      memory::storeOctet(240L + c / 262144L, home + dataAt + used);
      memory::storeOctet(128L + (c / 4096L) % 64L, home + dataAt + used + 1L);
      memory::storeOctet(128L + (c / 64L) % 64L, home + dataAt + used + 2L);
      memory::storeOctet(128L + c % 64L, home + dataAt + used + 3L);
    }
    used = used + need;
    i = i + 1;
  }
  memory::store64(used, home + usedAt);
  return 0L;
}

deRfun obr::stdout::text(string text): long {
  long home = ${HOME}L;
  if (stubFlag(home, ${FAIL}L) == 1L) {
    return -5L;
  }
  if (stubPut(home, text, ${BUFFER_USED}L, ${BUFFER_DATA}L, ${BUFFER_LIMIT}L) != 0L) {
    return -5L;
  }
  return 0L;
}

deRfun obr::stdout::flush(): long {
  long home = ${HOME}L;
  long used = memory::load64(home + ${BUFFER_USED}L);
  /* 真实 print 库在缓冲里没有字节时不碰描述符；关闭 stdout 时普通调用仍退出正常状态。 */
  if (used < 1L) {
    return 0L;
  }
  if (stubFlag(home, ${FAIL}L) == 2L) {
    return -5L;
  }
  long outUsed = memory::load64(home + ${OUT_USED}L);
  if (outUsed + used > ${OUT_LIMIT}L) {
    return -5L;
  }
  long i = 0L;
  while (i < used) {
    memory::storeOctet(stubU8(home + ${BUFFER_DATA}L + i), home + ${OUT_DATA}L + outUsed + i);
    i = i + 1L;
  }
  memory::store64(outUsed + used, home + ${OUT_USED}L);
  memory::store64(0L, home + ${BUFFER_USED}L);
  return 0L;
}

deRfun obr::stderr::write(string text): long {
  long home = ${HOME}L;
  if (stubFlag(home, ${ERR_FAIL}L) != 0L) {
    return -5L;
  }
  if (stubPut(home, text, ${ERR_USED}L, ${ERR_DATA}L, ${ERR_LIMIT}L) != 0L) {
    return -5L;
  }
  return 0L;
}

deRfun obr::exit::once(long code): long {
  return code;
}
`;

/* 每个命令只替换 OS 边界，编一份宿主变体。 */
const hostBytes = {};
for (const command of ["true", "false"]) {
  const target = targets[command];
  const sourcePath = path.join(repo, "ZerOS-PRO/Resource/Bin", `${command}.obr`);
  let source = fs.readFileSync(sourcePath, "utf8");
  const beforeStrip = source;
  source = source
    .split("\n")
    .filter((line) => line.trim() !== "#DYN")
    .filter((line) => !/^import obr\.(sys\.stdout|sys\.stderr|proc\.exit);/.test(line.trim()))
    .join("\n");
  assert.notEqual(source, beforeStrip, `${command}.obr 的 #DYN/OS 导入形态变了，宿主变体需要同步`);
  assert.ok(
    !/^\s*import obr\.(sys\.stdout|sys\.stderr|proc\.exit);/m.test(source),
    `${command}.obr 的 stdout/stderr/exit 导入没有全部去掉`,
  );
  assert.ok(source.includes("obr::stdout::text("), `${command}.obr 应调用公开的 obr::stdout::text`);
  assert.ok(source.includes("obr::stdout::flush("), `${command}.obr 应调用公开的 obr::stdout::flush`);
  assert.ok(source.includes("obr::stderr::write("), `${command}.obr 应调用公开的 obr::stderr::write`);
  assert.ok(source.includes("obr::exit::once("), `${command}.obr 应调用公开的 obr::exit::once`);
  const hostSource = path.join(work, `${command}-host.obr`);
  fs.writeFileSync(hostSource, source + "\n" + stubs);
  const output = path.join(work, `${command}-host.bin`);
  compile([hostSource], target.flags, output, `${command} 宿主变体`);
  hostBytes[command] = fs.readFileSync(output);
}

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
    sourcefile: "boolean-linux-entry.ts",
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

/* 宿主执行：argv[0] 与参数放进 main(array[string]) 的窗口参数块。 */
function runHost(command, args, options = {}) {
  const argv0 = options.argv0 ?? command;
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
  if (options.stdoutMode === "append") writeU64(window, FAIL, 1n);
  if (options.stdoutMode === "flush") writeU64(window, FAIL, 2n);
  if (options.stderrFail === true) writeU64(window, ERR_FAIL, 1n);
  const platform = {
    svc(envelope, address, core) {
      const view = new DataView(envelope.buffer, envelope.byteOffset, envelope.byteLength);
      const group = view.getBigUint64(24, true);
      const operation = view.getBigUint64(32, true);
      if (group === 1n && operation === 36n) return 0n; // core()
      if (group === 2n && operation === 1n) return BigInt(HOME); // home
      return 0n;
    },
  };
  const runtime = new Runtime.ZbinRuntime({
    platform,
    extraMappings: [
      {
        kind: "ram",
        start: BigInt(HOME),
        memory: window,
        readable: true,
        writable: true,
        executable: false,
        label: `boolean:${command}:home`,
      },
    ],
  });
  const installed = runtime.loadExecutable(hostBytes[command], { role: "exec" });
  const outcome = installed.core.runSlice(400_000_000);
  assert.equal(outcome.kind, "halt", `${command} 宿主执行没有正常停机：${outcome.kind}`);
  const outUsed = Number(readU64(window, OUT_USED));
  const errUsed = Number(readU64(window, ERR_USED));
  return {
    stdout: Buffer.from(window.subarray(OUT_DATA, OUT_DATA + outUsed)),
    stderr: Buffer.from(window.subarray(ERR_DATA, ERR_DATA + errUsed)),
    status: Number(installed.core.getRegister(0)),
  };
}

/* 4. GNU 参考：NUL 参数文件 + mapfile + exec -a，LC_ALL=C，自定义 POSIXLY_CORRECT。 */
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
const argFile = path.join(work, "gnu-argv.bin");
const gnuEnv = { ...process.env, LC_ALL: "C", LANG: "C" };
delete gnuEnv.POSIXLY_CORRECT;
delete gnuEnv.LANGUAGE;
delete gnuEnv.LC_MESSAGES;
delete gnuEnv.LC_CTYPE;

function runGnuRaw(command, args, argv0, cwd, options = {}) {
  if (bash === null) return null;
  fs.writeFileSync(
    argFile,
    Buffer.concat(args.map((arg) => Buffer.concat([Buffer.from(arg, "utf8"), Buffer.from([0])]))),
  );
  const binary = process.platform === "win32" ? `/usr/bin/${command}.exe` : `/usr/bin/${command}`;
  const script =
    'mapfile -d "" -t __bool_args < "$1"; exec -a "$2" ' +
    binary +
    ' "${__bool_args[@]}"' +
    (options.closeStdout === true ? " 1>&-" : "") +
    (options.closeStderr === true ? " 2>&-" : "");
  const env = { ...gnuEnv, ...(options.env ?? {}) };
  const result = spawnSync(bash, ["-c", script, command, argFile, argv0], {
    cwd,
    env,
    encoding: null,
    maxBuffer: 64 * 1024 * 1024,
    timeout: 30000,
  });
  if (result.error) return null;
  return {
    status: result.status,
    stdout: Buffer.from(result.stdout ?? []),
    stderr: Buffer.from(result.stderr ?? []),
  };
}

/* 5. 用例。每个用例 GNU 与宿主各用一份新 sandbox。 */
const normalCases = [];
const add = (name, args, options = {}) => normalCases.push({ name, args, ...options });

/* 无参数、普通操作数、空串、单独的 - 与 --。 */
add("no-args", []);
add("operand", ["x"]);
add("operands", ["x", "y"]);
add("operand-empty", [""]);
add("operand-dash", ["-"]);
add("operand-ddash", ["--"]);

/* 短选项、长选项、未知/前缀/带值/多横线：全部应被静默忽略。 */
add("short-h", ["-h"]);
add("short-cluster", ["-abc"]);
add("long-unknown", ["--bogus"]);
add("long-prefix", ["--ver"]);
add("long-help-equals", ["--help=x"]);
add("long-version-equals", ["--version=x"]);
add("long-three-dashes", ["---"]);
add("long-empty", ["--="]);

/* 唯一的 --help / --version 与它们前后夹带其他词的情形。 */
add("help", ["--help"]);
add("version", ["--version"]);
add("help-extra-operand", ["--help", "x"]);
add("help-then-version", ["--help", "--version"]);
add("version-extra-operand", ["--version", "x"]);
add("operand-then-help", ["x", "--help"]);
add("unknown-then-help", ["-x", "--help"]);
add("ddash-then-help", ["--", "--help"]);
add("dash-then-help", ["-", "--help"]);
add("h-then-help", ["-h", "--help"]);
add("help-leading-space", [" --help"]);
add("help-trailing-space", ["--help "]);
add("help-extra-newline", ["--help\n"]);

/* argv[0]：帮助前两行与写错误前缀使用它；版本首行/文档链接固定正式名。 */
add("argv0-operand", ["x"], { argv0: "foo" });
add("argv0-help", ["--help"], { argv0: "foo" });
add("argv0-help-dir", ["--help"], { argv0: "dir/name" });
add("argv0-help-empty", ["--help"], { argv0: "" });
add("argv0-help-space", ["--help"], { argv0: "a b" });
add("argv0-help-unicode", ["--help"], { argv0: "\u540d\u5b57" });
add("argv0-version", ["--version"], { argv0: "foo" });
/* Windows 参考构建的 .exe 规则；Linux GNU 不去 .exe，所以只在 win32 对照。 */
add("argv0-exe-help", ["--help"], { argv0: "NAME.EXE", winReferenceOnly: true });
add("argv0-exe-version", ["--version"], { argv0: "NAME.EXE", winReferenceOnly: true });
add("argv0-exe-double", ["--help"], { argv0: "foo.exe.exe", winReferenceOnly: true });
add("argv0-exe-short", ["--help"], { argv0: ".exe", winReferenceOnly: true });

/* POSIXLY_CORRECT 设置与空值：GNU true/false 不读它，行为不变。 */
add("posix-help", ["--help"], { env: { POSIXLY_CORRECT: "1" } });
add("posix-empty-help", ["--help"], { env: { POSIXLY_CORRECT: "" } });
add("posix-version", ["--version"], { env: { POSIXLY_CORRECT: "1" } });
add("posix-unknown", ["-x"], { env: { POSIXLY_CORRECT: "1" } });
add("posix-empty-unknown", ["-x"], { env: { POSIXLY_CORRECT: "" } });
add("posix-operand", ["x"], { env: { POSIXLY_CORRECT: "1" } });
add("posix-ddash", ["--"], { env: { POSIXLY_CORRECT: "" } });

/* 写失败用例：GNU 侧关闭 stdout；宿主侧按 append（text 失败）或 flush 失败注入。 */
const failureCases = [];
const addFailure = (name, args, options = {}) => failureCases.push({ name, args, ...options });
addFailure("closed-plain", []);
addFailure("closed-operand", ["x"]);
addFailure("closed-help", ["--help"]);
addFailure("closed-version", ["--version"]);
addFailure("closed-help-argv0", ["--help"], { argv0: "foo" });
addFailure("closed-version-argv0", ["--version"], { argv0: "dir/name" });
addFailure("closed-help-exe-argv0", ["--help"], { argv0: "foo.exe", winReferenceOnly: true });
addFailure("closed-help-stderr-closed", ["--help"], { closeStderr: true });
addFailure("append-help", ["--help"], { hostMode: "append" });
addFailure("append-version", ["--version"], { hostMode: "append" });
addFailure("append-plain", [], { hostMode: "append" });

/* 6. 参考解析与宿主期望。 */
function stripExe(name) {
  if (name.length > 4 && name.slice(-4).toLowerCase() === ".exe") return name.slice(0, -4);
  return name;
}
function expectedStatus(command) {
  return command === "true" ? 0 : 1;
}
function writesText(args) {
  return args.length === 1 && (args[0] === "--help" || args[0] === "--version");
}

/* 宿主自检：不依赖 GNU 文案也能核对退出码、程序名、版本首行与静默性。 */
function assertHostBasics(command, testCase, actual) {
  const name = stripExe(testCase.argv0 ?? command);
  const label = `${command} ${testCase.name}`;
  assert.equal(actual.status, expectedStatus(command), `${label} 宿主退出码不符`);
  assert.equal(actual.stderr.length, 0, `${label} 宿主不应写 stderr`);
  if (testCase.args.length === 1 && testCase.args[0] === "--help") {
    const out = actual.stdout.toString("utf8");
    assert.ok(
      out.startsWith(`Usage: ${name} [ignored command line arguments]\n  or:  ${name} OPTION\n`),
      `${label} 宿主帮助开头不符：${JSON.stringify(out.slice(0, 120))}`,
    );
    const exitLine =
      command === "true"
        ? "Exit with a status code indicating success.\n"
        : "Exit with a status code indicating failure.\n";
    assert.ok(out.includes(exitLine), `${label} 宿主帮助退出说明不符`);
    assert.ok(out.endsWith(`or available locally via: info '(coreutils) ${command} invocation'\n`), `${label} 宿主帮助结尾不符`);
  } else if (testCase.args.length === 1 && testCase.args[0] === "--version") {
    assert.ok(
      actual.stdout.toString("utf8").startsWith(`${command} (GNU coreutils) 8.32\n`),
      `${label} 宿主版本开头不符`,
    );
  } else {
    assert.equal(actual.stdout.length, 0, `${label} 宿主应静默忽略参数`);
  }
}

/* 写失败时的宿主期望：有正文输出才报一次 write error，退出码按 GNU 语义。 */
function assertHostWriteBasics(command, testCase, actual) {
  const label = `${command} ${testCase.name}`;
  const writes = writesText(testCase.args);
  assert.equal(actual.status, writes ? 1 : expectedStatus(command), `${label} 宿主退出码不符`);
  assert.equal(actual.stdout.length, 0, `${label} 写失败时宿主不应留下 stdout`);
  if (writes && testCase.closeStderr !== true) {
    const name = stripExe(testCase.argv0 ?? command);
    assert.equal(
      actual.stderr.toString("utf8"),
      `${name}: write error\n`,
      `${label} 宿主写错误诊断不符`,
    );
  } else {
    assert.equal(actual.stderr.length, 0, `${label} 宿主不应留下 stderr`);
  }
}

function resolveGnu(command) {
  if (bash === null) return { usable: false, reason: "未找到 bash，无法运行 GNU 参考" };
  const probe = runGnuRaw(command, ["--version"], command, work);
  if (probe === null) return { usable: false, reason: "无法运行 GNU 参考" };
  const text = probe.stdout.toString("utf8");
  const prefix = `${command} (GNU coreutils) `;
  if (!text.startsWith(prefix)) return { usable: false, reason: `未找到 GNU ${command}` };
  const version = text.slice(prefix.length).split("\n")[0].trim();
  if (version !== "8.32") return { usable: false, reason: `找到 GNU ${command} ${version}，不是 8.32` };
  return {
    usable: true,
    version,
    run: (args, argv0, cwd, options) => runGnuRaw(command, args, argv0, cwd, options),
  };
}
const references = {
  true: resolveGnu("true"),
  false: resolveGnu("false"),
};

/* 沙箱哨兵：两命令不得创建、删除或改写文件。 */
function seedSandbox(root) {
  fs.writeFileSync(path.join(root, "keep.txt"), "keep\n");
  fs.mkdirSync(path.join(root, "sub"));
  fs.writeFileSync(path.join(root, "sub", "data.bin"), Buffer.from([0, 1, 2, 255]));
}
function snapshotSandbox(root) {
  const items = [];
  const walk = (dir, rel) => {
    const names = fs.readdirSync(dir).sort();
    for (const name of names) {
      const full = path.join(dir, name);
      const key = rel === "" ? name : `${rel}/${name}`;
      const stat = fs.lstatSync(full);
      if (stat.isDirectory()) {
        items.push(`${key}/`);
        walk(full, key);
      } else {
        items.push(`${key}:${fs.readFileSync(full).toString("hex")}`);
      }
    }
  };
  walk(root, "");
  return items.join("|");
}

/* 7. 逐用例执行与对照。 */
const stats = {
  true: { compared: 0, writeCompared: 0, hostOnly: 0, skipped: 0 },
  false: { compared: 0, writeCompared: 0, hostOnly: 0, skipped: 0 },
};

function runCaseSandboxes(tag) {
  const gnuRoot = fs.mkdtempSync(path.join(work, `${tag}-gnu-`));
  const hostRoot = fs.mkdtempSync(path.join(work, `${tag}-host-`));
  seedSandbox(gnuRoot);
  seedSandbox(hostRoot);
  return { gnuRoot, hostRoot, gnuBefore: snapshotSandbox(gnuRoot), hostBefore: snapshotSandbox(hostRoot) };
}
function checkNoSideEffects(boxes, tag) {
  assert.equal(snapshotSandbox(boxes.gnuRoot), boxes.gnuBefore, `${tag} GNU 运行改动了沙箱文件树`);
  assert.equal(snapshotSandbox(boxes.hostRoot), boxes.hostBefore, `${tag} 宿主运行改动了沙箱文件树`);
}
function dropSandboxes(boxes) {
  fs.rmSync(boxes.gnuRoot, { recursive: true, force: true });
  fs.rmSync(boxes.hostRoot, { recursive: true, force: true });
}

let caseIndex = 0;
for (const command of ["true", "false"]) {
  const state = stats[command];
  const reference = references[command];

  for (const testCase of normalCases) {
    caseIndex += 1;
    const tag = `${caseIndex}-${command}-${testCase.name.replace(/[^a-z0-9]/gi, "_")}`;
    const argv0 = testCase.argv0 ?? command;
    const boxes = runCaseSandboxes(tag);
    const actual = runHost(command, testCase.args, { argv0 });
    assertHostBasics(command, testCase, actual);

    const label = `${command} ${testCase.args.map((arg) => JSON.stringify(arg)).join(" ")}（${testCase.name}, argv0=${JSON.stringify(argv0)}）`;
    const winOnly = testCase.winReferenceOnly === true && process.platform !== "win32";
    if (reference.usable && !winOnly) {
      const expected = reference.run(testCase.args, argv0, boxes.gnuRoot, { env: testCase.env });
      assert.ok(expected !== null, `${label} GNU 运行失败`);
      assert.equal(actual.status, expected.status, `${label} 退出码不同`);
      assert.deepEqual(
        actual.stdout,
        expected.stdout,
        `${label} stdout 不同：${JSON.stringify(actual.stdout.toString("utf8"))} != ${JSON.stringify(expected.stdout.toString("utf8"))}`,
      );
      assert.deepEqual(
        actual.stderr,
        expected.stderr,
        `${label} stderr 不同：${JSON.stringify(actual.stderr.toString("utf8"))} != ${JSON.stringify(expected.stderr.toString("utf8"))}`,
      );
      state.compared += 1;
    } else if (winOnly) {
      /* Linux GNU 不去 .exe；此处按 Windows 参考构建的规则核对宿主自己的输出。 */
      state.hostOnly += 1;
    } else {
      state.skipped += 1;
    }
    checkNoSideEffects(boxes, tag);
    dropSandboxes(boxes);
  }

  for (const testCase of failureCases) {
    caseIndex += 1;
    const tag = `${caseIndex}-${command}-${testCase.name.replace(/[^a-z0-9]/gi, "_")}`;
    const argv0 = testCase.argv0 ?? command;
    const boxes = runCaseSandboxes(tag);
    const actual = runHost(command, testCase.args, {
      argv0,
      stdoutMode: testCase.hostMode ?? "flush",
      stderrFail: testCase.closeStderr === true,
    });
    assertHostWriteBasics(command, testCase, actual);

    const label = `${command} 写失败 ${testCase.name}（argv0=${JSON.stringify(argv0)}）`;
    const winOnly = testCase.winReferenceOnly === true && process.platform !== "win32";
    if (reference.usable && !winOnly) {
      const expected = reference.run(testCase.args, argv0, boxes.gnuRoot, {
        env: testCase.env,
        closeStdout: true,
        closeStderr: testCase.closeStderr === true,
      });
      assert.ok(expected !== null, `${label} GNU 运行失败`);
      assert.equal(actual.status, expected.status, `${label} 退出码不同`);
      assert.deepEqual(actual.stdout, expected.stdout, `${label} stdout 不同`);
      const writes = writesText(testCase.args);
      if (writes && testCase.closeStderr !== true) {
        const expectedText = expected.stderr.toString("utf8");
        const at = expectedText.indexOf(": write error");
        assert.ok(at >= 0, `${label} GNU 应报 write error：${JSON.stringify(expectedText)}`);
        const prefix = expectedText.slice(0, at);
        assert.equal(
          actual.stderr.toString("utf8"),
          `${prefix}: write error\n`,
          `${label} 写错误消息前缀不符`,
        );
      } else {
        assert.deepEqual(actual.stderr, expected.stderr, `${label} stderr 不同`);
      }
      state.writeCompared += 1;
    } else if (winOnly) {
      state.hostOnly += 1;
    } else {
      state.skipped += 1;
    }
    checkNoSideEffects(boxes, tag);
    dropSandboxes(boxes);
  }
}

/* 8. 汇总。找不到任一 GNU 参考（或版本不符）时明确跳过并计数。 */
const pieces = [];
for (const command of ["true", "false"]) {
  const state = stats[command];
  const reference = references[command];
  if (!reference.usable) {
    pieces.push(`${command}: 宿主自检通过；${reference.reason}，跳过 ${state.skipped} 个 GNU 对照`);
  } else {
    const extras = [];
    if (state.hostOnly > 0) extras.push(`${state.hostOnly} 个宿主专项`);
    if (state.skipped > 0) extras.push(`跳过 ${state.skipped} 个`);
    pieces.push(
      `${command}: ${state.compared} 个 GNU 逐字节对照、${state.writeCompared} 个写失败对照` +
        `${extras.length > 0 ? "、" + extras.join("、") : ""}通过`,
    );
  }
}
fs.rmSync(work, { recursive: true, force: true });
console.log(`boolean-gnu: 两命令的 Plan/--legacy/宿主变体共 6 次编译通过；${pieces.join("；")}`);
