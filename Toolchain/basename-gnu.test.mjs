/**
 * basename.obr 的 GNU 对照回归（只针对本任务）。
 *
 * 1. 用 Toolchain/Build/Plan.mjs 取 bin/basename 的 sources/flags，真编译原文件；
 *    另按任务要求用同一份 flags 加 --legacy 再编一次。不把 basename.obr 的文件头注释当规格。
 * 2. 复制主机变体：去掉 #DYN 与 print/exit/proc 的导入，补上 Zcp3Core/ZbinRuntime 能执行的
 *    桩（内存里的 stdout/stderr 缓冲、argv 窗口、退出码）。basename 不访问文件系统，所以宿主
 *    不需要 fs 桥；仍为每个用例各建一份独立 mkdtemp 沙箱作为受控 cwd，参数与标准流都由宿主
 *    自己摆放。再用 Zcp3Core/ZbinRuntime 真执行编出的 ZCP3 机器码，比较 stdout/stderr 原始
 *    字节、退出码。另设一个宿主内存开关模拟 stdout 写失败，验证退出码与诊断。
 * 3. GNU 参考：Linux 用 /usr/bin/basename；Windows 从 process.env.ProgramFiles 推导 Git Bash，
 *    用 NUL 分隔的参数文件 + mapfile 把任意参数（空串、换行、引号、控制字符）原样交给
 *    /usr/bin/basename，exec -a 控制 argv[0]，LC_ALL=C。每例 GNU 与宿主各用一份新沙箱。
 *    找不到 GNU basename 时明确跳过对照（仍跑宿主自检与有期望值的宿主专项）。
 * 4. 平台差异（按实测记录，不拿它充数）：
 *    - Git Bash 的 basename 8.32 链接 MSYS/Cygwin 的 getopt_long（NetBSD 口径）：警告文案是
 *      "unknown option -- x" / "option requires an argument -- s" /
 *      "option doesn't take an argument -- ..." / "ambiguous option -- ..."；Linux glibc/gnulib
 *      的文案不同。因此选项警告的 stderr 只在 Windows 的 8.32 上逐字节比较，Linux 上只核对
 *      退出码、stdout 与“两边都写/都不写 stderr”。--help/--version 与缺操作数、多余操作数的
 *      文案两边相同，照常逐字节比较（GNU 不是 8.32 时退化为关键内容检查）。
 *    - 该 getopt 在短选项粘连中扫描到 '-' 时把余下部分当长选项（-a-help 等于 --help），
 *      这是参考构建特有行为：Windows 上对照 GNU；别的平台只做宿主期望断言。
 *    - Windows 的 MSYS basename 把反斜杠当分隔符、把 C: 当盘符（FILE_SYSTEM_PREFIX）；
 *      ZerOS 采用 POSIX GNU 字节语义（只把 '/' 当分隔符，反斜杠与盘符是普通字符），所以这些
 *      用例在 win32 只做宿主期望断言，在非 win32 与 GNU 逐字节对照。
 *    - 参考构建的 argv[0] 影响：普通诊断与帮助用 argv[0]（保留目录、去掉大小写不敏感的
 *      .exe 后缀），getopt 警告用它的最后一段，--version 固定 basename。测试覆盖这些前缀；
 *      .exe 规则在该构建实测，非 win32 只做宿主期望断言。
 *    - stdout 写失败：公共打印库只返回失败、不带 errno，宿主统一写 "basename: write error"
 *      并退出 1；GNU 退出 1 但消息带 strerror（fd 关闭时是 Bad file descriptor）。这里比较
 *      退出码和消息前缀，不要求字节相等；管道被关闭时 GNU 可能收到 SIGPIPE（状态 141/信号），
 *      Obr 无法发信号，属剩余差异。
 * 5. 能力边界：Obr 的 string 是 Unicode 标量，main 的 argv 解码要求合法 UTF-8，无法表达 NUL
 *    与非法 UTF-8 字节；非 ASCII 的短选项字符也只能按标量报错。这些不是本测试能穷举的面，
 *    文件头已如实记录。GNU 在 C 区域对多余操作数的引用按字节判断可打印性：参考构建里
 *    U+20AC 这类字符的某个 UTF-8 续字节（0x82）会写成八进制转义，整个诊断不再是合法 UTF-8；
 *    Obr 标量串无法表示，本实现保留原 UTF-8 标量。因此含非 ASCII 的多余操作数用例在
 *    Windows 的 8.32 上逐字节比较，在其它平台只核对退出码、stdout 与是否写 stderr。
 *
 * 这不是整机验收：不声称验证内核装载、动态库、真实设备或真实管道；验证的是按 Plan 标志真
 * 编译出的 ZCP3 代码在宿主桥下的选项解析、名字规则、诊断、引号转义与退出码。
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

const target = guestTargets(repo).find((item) => item.id === "bin/basename");
assert.ok(target, "Plan.mjs 里必须有 bin/basename");

fs.mkdirSync(path.join(repo, "dev", "tmp"), { recursive: true });
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "basename-gnu-"));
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

/* 1. 按 Plan 的 sources/flags 编译原文件；旧后端只要求能编。 */
compile(target.sources, target.flags, path.join(work, "basename-plan.bin"), "Plan flags 原文件");
compile(target.sources, [...target.flags, "--legacy"], path.join(work, "basename-legacy.bin"), "--legacy 原文件");

/* 2. 生成只替换 OS 边界的主机变体。basename 用到 print、proc（home/bytes/write）与 exit。 */
const basenameSource = path.join(repo, "ZerOS-PRO/Resource/Bin/basename.obr");
let source = fs.readFileSync(basenameSource, "utf8");
const beforeStrip = source;
source = source
  .split("\n")
  .filter((line) => line.trim() !== "#DYN")
  .filter((line) => !/^import obr\.(sys\.print|proc\.proc|proc\.exit);/.test(line.trim()))
  .join("\n");
assert.notEqual(source, beforeStrip, "basename.obr 的 #DYN/OS 导入形态变了，宿主变体需要同步");
assert.ok(source.includes("import obr.text.text;"), "basename.obr 应保留 obr.text.text 的导入");

const HOME = 0x2000000;
const WINDOW = 32 * 1024 * 1024;
const ARGS = 524288;
const OUT_USED = 24 * 1024 * 1024;
const OUT_DATA = OUT_USED + 64;
const ERR_USED = 20 * 1024 * 1024;
const ERR_DATA = ERR_USED + 64;
const OUT_LIMIT = 8 * 1024 * 1024 - 64;
const ERR_LIMIT = 4 * 1024 * 1024 - 64;
const FAIL = 1048576;

/*
 * 宿主桩：窗口内摆 argv、stdout/stderr 缓冲与一个写失败开关。所有地址按宿主 Zcp3Core 的
 * 线性映射算；窗口起点 HOME。stdout/stderr 缓冲连续存放，编码后的八位组仍相邻隔 8 位
 * （与 text.encode/text 的位地址语义一致）。
 */
const stubs = `
import memory;

deRfun stubU8(long addr): long {
  long value = memory::loadOctet(addr);
  if (value < 0L) {
    value = value + 256L;
  }
  return value;
}

deRfun stubFail(long home): long {
  return memory::load64(home + ${FAIL}L);
}

deRfun obr::print::byte(long home, long octet): long {
  if (stubFail(home) != 0L) { return 1L; }
  long used = memory::load64(home + ${OUT_USED}L);
  if (used >= ${OUT_LIMIT}L) { return 1L; }
  memory::storeOctet(octet % 256L, home + ${OUT_DATA}L + used);
  memory::store64(used + 1L, home + ${OUT_USED}L);
  return 0L;
}

deRfun obr::print::out(long home, long from, long count): long {
  if (stubFail(home) != 0L) { return 1L; }
  long index = 0L;
  while (index < count) {
    if (obr::print::byte(home, stubU8(from + index * 8L)) != 0L) { return 1L; }
    index = index + 1L;
  }
  return 0L;
}

deRfun obr::print::text(long home, string text): long {
  if (stubFail(home) != 0L) { return 1L; }
  long count = (long)length(text);
  long index = 0L;
  while (index < count) {
    if (obr::print::byte(home, (long)text[(int)index] % 256L) != 0L) { return 1L; }
    index = index + 1L;
  }
  return 0L;
}

deRfun obr::print::fill(long home, long octet, long count): long {
  if (stubFail(home) != 0L) { return 1L; }
  long index = 0L;
  while (index < count) {
    if (obr::print::byte(home, octet) != 0L) { return 1L; }
    index = index + 1L;
  }
  return 0L;
}

deRfun obr::print::flush(long home): long {
  if (stubFail(home) != 0L) { return 1L; }
  return 0L;
}

deRfun obr::exit::once(long code): long {
  return code;
}

deRfun obr::proc::home(): long {
  return ${HOME}L;
}

deRfun obr::proc::path(long home): long {
  return home + 16384L;
}

deRfun obr::proc::bytes(long home): long {
  return home + 131072L;
}

deRfun obr::proc::slot(long home, long offset): long {
  return memory::load64(home + offset);
}

deRfun obr::proc::write(long home, long fd, long offset, long count): long {
  if (fd == 2L) {
    long used = memory::load64(home + ${ERR_USED}L);
    long index = 0L;
    while (index < count && used < ${ERR_LIMIT}L) {
      memory::storeOctet(stubU8(obr::proc::bytes(home) + index * 8L), home + ${ERR_DATA}L + used);
      used = used + 1L;
      index = index + 1L;
    }
    memory::store64(used, home + ${ERR_USED}L);
  } else if (fd == 1L) {
    long used = memory::load64(home + ${OUT_USED}L);
    long index = 0L;
    while (index < count && used < ${OUT_LIMIT}L) {
      memory::storeOctet(stubU8(obr::proc::bytes(home) + index * 8L), home + ${OUT_DATA}L + used);
      used = used + 1L;
      index = index + 1L;
    }
    memory::store64(used, home + ${OUT_USED}L);
  }
  return 0L;
}
`;
const hostSource = path.join(work, "basename-host.obr");
fs.writeFileSync(hostSource, source + "\n" + stubs);
compile([hostSource], target.flags, path.join(work, "basename-host.bin"), "主机变体");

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
    sourcefile: "basename-linux-entry.ts",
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
const hostBytes = fs.readFileSync(path.join(work, "basename-host.bin"));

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

/* 宿主执行：argv[0] 与参数放进 main(array[string]) 的窗口参数块，stdout/stderr 读内存缓冲。 */
function runHost(args, options = {}) {
  const argv0 = options.argv0 ?? "basename";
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
  if (options.stdoutFail === true) writeU64(window, FAIL, 1n);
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
      { kind: "ram", start: BigInt(HOME), memory: window, readable: true, writable: true, executable: false, label: "basename:home" },
    ],
  });
  const installed = runtime.loadExecutable(hostBytes, { role: "exec" });
  const outcome = installed.core.runSlice(400_000_000);
  assert.equal(outcome.kind, "halt", `宿主执行没有正常停机：${outcome.kind}`);
  const outUsed = Number(readU64(window, OUT_USED));
  const errUsed = Number(readU64(window, ERR_USED));
  return {
    stdout: Buffer.from(window.subarray(OUT_DATA, OUT_DATA + outUsed)),
    stderr: Buffer.from(window.subarray(ERR_DATA, ERR_DATA + errUsed)),
    status: Number(installed.core.getRegister(0)),
  };
}

/* 4. GNU 参考。Linux 与 Windows 都经 bash 的 NUL 参数文件 + mapfile + exec -a 调用，避免
 *    bash.exe 命令行对引号/换行的再解析；Windows 的 bash 从 ProgramFiles 推导出 Git Bash。 */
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

function runGnuRaw(args, argv0, cwd, closeStdout = false) {
  if (bash === null) return null;
  fs.writeFileSync(
    argFile,
    Buffer.concat(args.map((arg) => Buffer.concat([Buffer.from(arg, "utf8"), Buffer.from([0])]))),
  );
  const script =
    'mapfile -d "" -t __bn_args < "$1"; exec -a "$2" /usr/bin/basename "${__bn_args[@]}"' +
    (closeStdout ? " 1>&-" : "");
  const result = spawnSync(bash, ["-c", script, "basename", argFile, argv0], {
    cwd,
    env: gnuEnv,
    encoding: null,
    maxBuffer: 64 * 1024 * 1024,
    timeout: 30000,
  });
  return {
    status: result.status,
    stdout: Buffer.from(result.stdout ?? []),
    stderr: Buffer.from(result.stderr ?? []),
  };
}

function resolveGnuBasename() {
  const probe = runGnuRaw(["--version"], "basename", work);
  if (probe === null || probe.status !== 0) return null;
  const text = probe.stdout.toString("utf8");
  if (!text.startsWith("basename (GNU coreutils)")) return null;
  const match = /basename \(GNU coreutils\)\s+(\d+\.\d+(?:\.\d+)?)/.exec(text);
  return {
    version: match ? match[1] : "",
    majorMinor: match ? match[1] : "",
    run: (args, argv0, cwd, closeStdout = false) => runGnuRaw(args, argv0, cwd, closeStdout),
  };
}
const gnu = resolveGnuBasename();

/* 5. 用例。每个用例 GNU 与宿主各建一份新的 mkdtemp 沙箱；宿主参数与标准流全在内存里。 */
const cases = [];
const add = (name, args, options = {}) => cases.push({ name, args, ...options });

/* 名字规则、空串、根、多斜杠、点、后缀边界、非 ASCII、超长名字、控制字符。 */
add("empty", [""]);
add("empty-legacy-empty", ["", ""]);
add("empty-legacy-slash", ["", "/"]);
add("root-one", ["/"]);
add("root-two", ["//"]);
add("root-three", ["///"]);
add("root-four", ["////"]);
add("root-two-legacy-slash", ["//", "/"]);
add("root-two-legacy-itself", ["//", "//"]);
add("root-two-legacy-x", ["//", "x"]);
add("root-three-legacy-slash", ["///", "/"]);
add("root-three-legacy-two", ["///", "//"]);
add("root-three-legacy-x", ["///", "x"]);
add("root-one-legacy-slash", ["/", "/"]);
add("root-two-multiple", ["-a", "//", "///"]);
add("root-two-zero", ["-z", "//"]);
add("trailing-two", ["foo//"]);
add("trailing-deep", ["foo/bar//"]);
add("trailing-dot", ["foo/./"]);
add("trailing-dot-inner", ["foo/./bar"]);
add("mixed-slashes-dot", ["foo//.//"]);
add("many-components", ["foo//bar//baz/"]);
add("dot", ["."]);
add("dotdot", [".."]);
add("slash-dot", ["/."]);
add("slash-dotdot", ["/.."]);
add("three-dots", ["..."]);
add("dot-slash-dot", ["./."]);
add("dot-slash-dotdot", ["./.."]);
add("inner-dot", ["a/./b"]);
add("inner-dotdot", ["a/../b"]);
add("legacy-suffix-basic", ["foo", ".txt"]);
add("legacy-suffix-empty", ["foo", ""]);
add("legacy-suffix-equal", ["foo", "foo"]);
add("legacy-suffix-partial", ["foo", "oo"]);
add("legacy-suffix-longer", ["foo", "fooo"]);
add("legacy-suffix-miss", ["foo", "x"]);
add("legacy-suffix-dotname-equal", [".x", ".x"]);
add("legacy-suffix-dotdot", ["..", "."]);
add("legacy-suffix-dotdot-equal", ["..", ".."]);
add("legacy-suffix-dot-equal", [".", "."]);
add("legacy-suffix-slash", ["a/x", "/x"]);
add("legacy-suffix-contains-slash", ["a/x", "a/x"]);
add("legacy-suffix-slashes", ["foo//", "/"]);
add("legacy-suffix-trailing-equal", ["foo//", "foo"]);
add("name-with-newline", ["a\nb"]);
add("name-with-tab", ["d/a\tb"]);
add("name-with-space", ["d/a b"]);
add("name-with-apostrophe", ["d/a'b"]);
add("name-with-dquote", ["d/a\"b"]);
add("name-unicode", ["d/\u00e9.txt", ".txt"]);
add("name-cjk", ["\u76ee\u5f55/\u6587\u4ef6.txt", ".txt"]);
add("name-unicode-equal", ["\u00e9", "\u00e9"]);
add("name-emoji", ["a/\ud83d\ude00.dat", ".dat"]);
add("name-unicode-strip", ["a/x\u00e9", "\u00e9"]);
add("name-long", ["dir/" + "n".repeat(3000) + ".txt", ".txt"]);
add("name-long-unicode", ["d/" + "\u00e9".repeat(1000) + ".txt", ".txt"]);
add("name-long-components", ["a/".repeat(300) + "z"]);
add("name-unicode-zero", ["-z", "d/\u00e9.txt", ".txt"]);
const driveToken = "C" + ":";
add("drive-forward-slash", [driveToken + "/foo/bar"]);
add("drive-colon", [driveToken]);
add("backslash-before-slash", ["foo\\/bar"]);
/* 以下把反斜杠/盘符当普通字符（POSIX GNU 字节语义）；win32 的 MSYS 参考相反，只做宿主期望。 */
add("backslash-only", ["foo\\bar"], {
  msysDiffers: true,
  expected: { status: 0, stdout: "foo\\bar\n", stderr: "" },
});
add("drive-backslash", [driveToken + "\\foo\\bar"], {
  msysDiffers: true,
  expected: { status: 0, stdout: driveToken + "\\foo\\bar\n", stderr: "" },
});
add("drive-backslash-trailing", [driveToken + "\\foo\\"], {
  msysDiffers: true,
  expected: { status: 0, stdout: driveToken + "\\foo\\\n", stderr: "" },
});
add("leading-backslash", ["\\foo"], {
  msysDiffers: true,
  expected: { status: 0, stdout: "\\foo\n", stderr: "" },
});
add("trailing-backslash", ["foo\\"], {
  msysDiffers: true,
  expected: { status: 0, stdout: "foo\\\n", stderr: "" },
});
add("drive-colon-legacy-colon", [driveToken, ":"], {
  msysDiffers: true,
  expected: { status: 0, stdout: driveToken.charAt(0) + "\n", stderr: "" },
});
add("backslash-legacy-suffix", ["foo\\bar", "bar"], {
  msysDiffers: true,
  expected: { status: 0, stdout: "foo\\\n", stderr: "" },
});
add("unc-backslash", ["\\\\server\\share\\name"], {
  msysDiffers: true,
  expected: { status: 0, stdout: "\\\\server\\share\\name\n", stderr: "" },
});

/* 选项组合、粘连、长前缀/等号、-a/-s/-z 交互。 */
add("multiple", ["-a", "a/x", "b/y"]);
add("multiple-single", ["-a", "foo"]);
add("multiple-long", ["--multiple", "a/x", "b/y", "c/z"]);
add("multiple-prefix", ["--multip", "a/x", "b/y"]);
add("suffix-separate", ["-s", ".txt", "a/x.txt", "b/y.txt"]);
add("suffix-attached", ["-s.txt", "a/x.txt"]);
add("suffix-long-separate", ["--suffix", ".txt", "a/x.txt"]);
add("suffix-long-equals", ["--suffix=.txt", "a/x.txt", "b/y.txt"]);
add("suffix-prefix-equals", ["--suf=.txt", "a/x.txt"]);
add("suffix-prefix-separate", ["--suf", ".txt", "a/x.txt"]);
add("suffix-collapse-s", ["--s", ".txt", "a/x.txt"]);
add("suffix-empty-long", ["--suffix=", "a/x", "b/y"]);
add("suffix-empty-short", ["-s", "", "a/x", "b/y"]);
add("suffix-empty-attached-short", ["-s", "", "--", "-x"]);
add("suffix-prefix-empty-equals", ["--suf=", "a/x"]);
add("suffix-absorbs-z", ["-sz", "a/x"]);
add("suffix-then-zero", ["-s", ".x", "-z", "a/x.x"]);
add("zero-then-suffix", ["-z", "-s", ".x", "a/x.x"]);
add("zero-legacy", ["-z", "a/x", ".x"]);
add("zero-single", ["-z", "a/x"]);
add("zero-multiple", ["-a", "-z", "a/x", "b/y"]);
add("zero-cluster-az", ["-az", "a/x", "b/y"]);
add("zero-cluster-za", ["-za", "a/x", "b/y"]);
add("zero-long", ["-a", "--zero", "a/x"]);
add("suffix-repeat", ["-s", ".x", "-s", ".y", "a/x.y"]);
add("suffix-repeat-last-empty", ["-s", ".x", "-s", "", "a/x.x"]);
add("suffix-repeat-second-miss", ["-s", ".y", "-s", ".x", "a/x.y"]);
add("suffix-and-multiple", ["-a", "-s", ".x", "a/x.x", "b/y.y"]);
add("suffix-multiple-order", ["-s", ".x", "-a", "a/x.x"]);
add("suffix-cluster-as", ["-as.x", "a/x.x"]);
add("suffix-cluster-sa", ["-sa", "a/x"]);
add("multiple-legacy-looking", ["-a", "foo", ".x"]);
add("zero-suffix-cluster", ["-zs", ".x", "a/x.x"]);
add("suffix-does-not-touch-path", ["-s", "/x", "a/x"]);
add("multiple-dash-operands", ["-a", "-", "-"]);
add("suffix-dash", ["-s", "-", "-"]);
add("suffix-long-dash", ["--suffix=-", "-"]);
add("suffix-consumes-ddash", ["-s", "--", "foo"]);
add("suffix-long-consumes-ddash", ["--suffix", "--", "foo"]);
add("multiple-after-four", ["-a", "a", "b", "c", "d"]);

/* 选项位置、--、旧式两参数与操作数停止解析。 */
add("option-after-operand", ["foo", "-a"]);
add("help-after-operand", ["foo", "--help"]);
add("bad-option-after-operand", ["foo", "-q"]);
add("suffix-after-operand", ["foo", "-s", ".x"]);
add("multiple-after-two", ["foo", ".x", "-a"]);
add("ddash-between", ["foo", "--", "bar"]);
add("ddash-option-like", ["--", "-a"]);
add("ddash-help-like", ["--", "--help"]);
add("ddash-twice", ["--", "--"]);
add("ddash-legacy", ["--", "-s", ".x"]);
add("multiple-ddash", ["-a", "--", "-z", "-a"]);
add("zero-operand-stops", ["-z", "foo", "-a"]);
add("multiple-operand-stops", ["-a", "foo", "-z"]);
add("multiple-long-operand-stops", ["--multiple", "foo", "--bogus"]);
add("multiple-operand-bad", ["-a", "foo", "-q"]);
add("suffix-ddash", ["-s", ".x", "--", "-a"]);
add("ddash-dash-x", ["--", "-x"]);
add("suffix-ddash-suffix", ["--suffix=.x", "--", "-y.x"]);
add("suffix-ddash-dash-s", ["-s", ".x", "--", "-s"]);
add("legacy-triple", ["a", "b", "c"]);
add("legacy-quad", ["a", "b", "c", "d"]);
add("ddash-triple", ["--", "foo", "bar", "baz"]);
add("dash-only", ["-"]);
add("dash-only-multiple", ["-a", "-"]);

/* 缺操作数、多余操作数与 GNU 引号转义。 */
add("no-args", []);
add("multiple-no-args", ["-a"]);
add("zero-no-args", ["-z"]);
add("suffix-no-args", ["-s", ".x"]);
add("suffix-long-no-args", ["--suffix", ".x"]);
add("suffix-long-empty-no-args", ["--suffix="]);
add("triple-operands", ["foo", ".txt", "extra"]);
add("quad-operands", ["foo", ".txt", "baz", "qux"]);
add("extra-apostrophe", ["foo", "bar", "a'b"]);
add("extra-dquote", ["foo", "bar", "a\"b"]);
add("extra-space", ["foo", "bar", "a b"]);
add("extra-backslash", ["foo", "bar", "a\\b"]);
add("extra-apostrophe-backslash", ["foo", "bar", "a'b\\c"]);
add("extra-newline", ["foo", "bar", "a\nb"]);
add("extra-tab", ["foo", "bar", "a\tb"]);
add("extra-unicode", ["foo", "bar", "\u00e9"], { diagnosticSensitive: true });
add("extra-empty", ["foo", "bar", ""]);
add("extra-dollar", ["foo", "bar", "$x"]);
add("extra-ctrl1", ["foo", "bar", "a\x01b"]);
add("extra-bell", ["foo", "bar", "a\x07b"]);
add("extra-del", ["foo", "bar", "a\x7fb"]);

/* getopt 警告。Windows/Cygwin 8.32 与 Linux glibc 文案不同，按上面的平台规则比较。 */
add("bad-short", ["-q", "foo"], { diagnosticSensitive: true });
add("bad-short-after-a", ["-aq", "foo"], { diagnosticSensitive: true });
add("bad-short-before-a", ["-qa", "foo"], { diagnosticSensitive: true });
add("bad-short-after-z", ["-zq", "foo"], { diagnosticSensitive: true });
add("bad-short-cluster", ["-axz", "a/x"], { diagnosticSensitive: true });
add("bad-short-pair", ["-xz", "foo"], { diagnosticSensitive: true });
add("short-missing-arg", ["-s"], { diagnosticSensitive: true });
add("short-missing-arg-after-a", ["-a", "-s"], { diagnosticSensitive: true });
add("short-missing-arg-cluster", ["-as"], { diagnosticSensitive: true });
add("short-missing-arg-cluster-z", ["-zs"], { diagnosticSensitive: true });
add("bad-long", ["--bogus"], { diagnosticSensitive: true });
add("bad-long-value", ["--bogus=x"], { diagnosticSensitive: true });
add("bad-long-extended", ["--suffixx"], { diagnosticSensitive: true });
add("bad-long-with-operand", ["--bad", "foo"], { diagnosticSensitive: true });
add("three-dashes", ["---"], { diagnosticSensitive: true });
add("ambiguous-empty", ["--=x"], { diagnosticSensitive: true });
add("ambiguous-empty2", ["--="], { diagnosticSensitive: true });
add("noarg-long-value", ["--mult=x", "foo"], { diagnosticSensitive: true });
add("noarg-long-value-full", ["--multiple=x", "foo"], { diagnosticSensitive: true });
add("noarg-long-value-short", ["--multi=1", "foo"], { diagnosticSensitive: true });
add("noarg-zero-value", ["--zero="], { diagnosticSensitive: true });
add("noarg-help-value", ["--help=x"], { diagnosticSensitive: true });
add("noarg-version-value", ["--version=", "foo"], { diagnosticSensitive: true });
add("long-missing-arg", ["--suffix"], { diagnosticSensitive: true });
add("long-missing-arg-short", ["--s"], { diagnosticSensitive: true });
add("long-missing-arg-abbrev", ["--suf"], { diagnosticSensitive: true });

/* --help/--version、长前缀、顺序。 */
add("help", ["--help"], { helpVersion: "help" });
add("version", ["--version"], { helpVersion: "version" });
add("help-prefix", ["--h"], { helpVersion: "help" });
add("help-prefix2", ["--hel"], { helpVersion: "help" });
add("version-prefix", ["--v"], { helpVersion: "version" });
add("version-prefix2", ["--versi"], { helpVersion: "version" });
add("help-with-operand", ["--help", "foo"], { helpVersion: "help" });
add("version-with-operand", ["--version", "foo"], { helpVersion: "version" });
add("version-before-help", ["--version", "--help"], { helpVersion: "version" });
add("help-before-version", ["--help", "--version"], { helpVersion: "help" });

/* argv[0] 对普通诊断/帮助的前缀影响；非 .exe 变体两边一致。 */
add("argv0-help", ["--help"], { argv0: "foo", helpVersion: "help" });
add("argv0-version", ["--version"], { argv0: "foo", helpVersion: "version" });
add("argv0-missing", [], { argv0: "foo" });
add("argv0-missing-dir", [], { argv0: "dir/foo" });
add("argv0-missing-abs", [], { argv0: "/x/y/foo" });
add("argv0-extra", ["a", "b", "c"], { argv0: "dir/foo" });
add("argv0-getopt-short", ["-q"], {
  argv0: "dir/name",
  referenceBuildOnly: true,
  diagnosticSensitive: true,
  expected: { status: 1, stdout: "", stderr: "name: unknown option -- q\nTry 'dir/name --help' for more information.\n" },
});
add("argv0-exe-getopt-short", ["-q"], {
  argv0: "dir/name.exe",
  referenceBuildOnly: true,
  diagnosticSensitive: true,
  expected: { status: 1, stdout: "", stderr: "name: unknown option -- q\nTry 'dir/name --help' for more information.\n" },
});
add("argv0-trailing-slash-getopt", ["-q"], {
  argv0: "dir/",
  referenceBuildOnly: true,
  diagnosticSensitive: true,
  expected: { status: 1, stdout: "", stderr: ": unknown option -- q\nTry 'dir/ --help' for more information.\n" },
});
add("argv0-exe-missing", [], {
  argv0: "basename.exe",
  referenceBuildOnly: true,
  expected: { status: 1, stdout: "", stderr: "basename: missing operand\nTry 'basename --help' for more information.\n" },
});
add("argv0-exe-version", ["--version"], {
  argv0: "BASENAME.EXE",
  referenceBuildOnly: true,
  helpVersion: "version",
  expectedVersion: true,
});
add("argv0-empty-missing", [], {
  argv0: "",
  referenceBuildOnly: true,
  expected: { status: 1, stdout: "", stderr: ": missing operand\nTry ' --help' for more information.\n" },
});
add("argv0-empty-help", ["--help"], {
  argv0: "",
  referenceBuildOnly: true,
  helpVersion: "help",
  expectedHelp: true,
});

/* 参考构建（Cygwin/NetBSD getopt_long）在短选项粘连中遇到 '-' 转长选项。 */
add("cluster-help", ["-a-help"], { referenceBuildOnly: true, helpVersion: "help", expectedHelp: true });
add("cluster-help-operand", ["-a-help", "foo"], { referenceBuildOnly: true, helpVersion: "help", expectedHelp: true });
add("cluster-suffix-missing", ["-a-s"], {
  referenceBuildOnly: true,
  diagnosticSensitive: true,
  expected: { status: 1, stdout: "", stderr: "basename: option requires an argument -- s\nTry 'basename --help' for more information.\n" },
});
add("cluster-suffix-consume", ["-a-s", ".x", "foo"], {
  referenceBuildOnly: true,
  expected: { status: 0, stdout: "foo\n", stderr: "" },
});
add("cluster-suffix-zero", ["-a-z", "foo"], {
  referenceBuildOnly: true,
  expected: { status: 0, stdout: "foo\u0000", stderr: "" },
});
add("cluster-unknown-b", ["-a-b"], {
  referenceBuildOnly: true,
  diagnosticSensitive: true,
  expected: { status: 1, stdout: "", stderr: "basename: unknown option -- b\nTry 'basename --help' for more information.\n" },
});
add("cluster-ambiguous-one", ["-a-"], {
  referenceBuildOnly: true,
  diagnosticSensitive: true,
  expected: { status: 1, stdout: "", stderr: "basename: ambiguous option -- \nTry 'basename --help' for more information.\n" },
});
add("cluster-ambiguous-z", ["-z-"], {
  referenceBuildOnly: true,
  diagnosticSensitive: true,
  expected: { status: 1, stdout: "", stderr: "basename: ambiguous option -- \nTry 'basename --help' for more information.\n" },
});
add("cluster-unknown-dashdash", ["-a--"], {
  referenceBuildOnly: true,
  diagnosticSensitive: true,
  expected: { status: 1, stdout: "", stderr: "basename: unknown option -- -\nTry 'basename --help' for more information.\n" },
});
add("cluster-unknown-help", ["-a--help"], {
  referenceBuildOnly: true,
  diagnosticSensitive: true,
  expected: { status: 1, stdout: "", stderr: "basename: unknown option -- -help\nTry 'basename --help' for more information.\n" },
});

/* 6. 宿主期望断言（用于平台差异与参考构建特有行为）。 */
const helpCache = new Map();
function hostHelpFor(argv0) {
  if (!helpCache.has(argv0)) helpCache.set(argv0, runHost(["--help"], { argv0 }).stdout);
  return helpCache.get(argv0);
}
function assertHostExpected(testCase, actual) {
  const expected = testCase.expected ?? {};
  const argv0 = testCase.argv0 ?? "basename";
  assert.equal(actual.status, expected.status, `${testCase.name} 退出码不符`);
  let want;
  if (testCase.expectedHelp === true) {
    want = hostHelpFor(argv0);
  } else if (testCase.expectedVersion === true) {
    want = runHost(["--version"], { argv0 }).stdout;
  } else {
    want = Buffer.from(expected.stdout ?? "", "utf8");
  }
  assert.deepEqual(actual.stdout, want, `${testCase.name} stdout 不符：${JSON.stringify(actual.stdout.toString("utf8"))}`);
  assert.deepEqual(
    actual.stderr,
    Buffer.from(expected.stderr ?? "", "utf8"),
    `${testCase.name} stderr 不符：${JSON.stringify(actual.stderr.toString("utf8"))}`,
  );
}

/* 7. 逐用例对照。 */
const exactText = gnu !== null && gnu.majorMinor === "8.32";
const exactDiagnostics = exactText && process.platform === "win32";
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
  const argv0 = testCase.argv0 ?? "basename";
  const actual = runHost(testCase.args, { argv0, stdoutFail: testCase.stdoutFail === true });
  const hostOnlyHere =
    (testCase.referenceBuildOnly === true && process.platform !== "win32") ||
    (testCase.msysDiffers === true && process.platform === "win32");
  if (hostOnlyHere || (gnu === null && testCase.expected !== undefined) || (gnu === null && testCase.expectedHelp === true) || (gnu === null && testCase.expectedVersion === true)) {
    assertHostExpected(testCase, actual);
    hostOnly += 1;
    continue;
  }
  if (gnu === null) {
    skipped += 1;
    continue;
  }
  const expected = gnu.run(testCase.args, argv0, sandboxGnu);
  const label = `basename ${testCase.args.map((arg) => JSON.stringify(arg)).join(" ")}（${testCase.name}）`;
  assert.equal(actual.status, expected.status, `${label} 退出码不同`);
  if (testCase.helpVersion !== undefined) {
    assert.equal(expected.status, 0, `${label} GNU 应成功`);
    assert.equal(expected.stderr.length, 0, `${label} GNU stderr 应为空`);
    if (exactText) {
      assert.deepEqual(actual.stdout, expected.stdout, `${label} stdout 不同`);
    } else if (testCase.helpVersion === "help") {
      const out = actual.stdout.toString("utf8");
      assert.ok(out.startsWith(`Usage: ${argv0} NAME [SUFFIX]\n`), `${label} 帮助开头不符`);
      for (const needle of ["-a, --multiple", "-s, --suffix=SUFFIX", "-z, --zero", "--help", "--version"]) {
        assert.ok(out.includes(needle), `${label} 帮助缺少 ${needle}`);
      }
    } else {
      assert.match(actual.stdout.toString("utf8"), /^basename \(GNU coreutils\) /, `${label} 版本开头不符`);
    }
    assert.equal(actual.stderr.length, 0, `${label} 宿主 stderr 应为空`);
  } else {
    assert.deepEqual(
      actual.stdout,
      expected.stdout,
      `${label} stdout 不同：${JSON.stringify(actual.stdout.toString("utf8"))} != ${JSON.stringify(expected.stdout.toString("utf8"))}`,
    );
    if (exactText && !(testCase.diagnosticSensitive === true && !exactDiagnostics)) {
      assert.deepEqual(
        actual.stderr,
        expected.stderr,
        `${label} stderr 不同：${JSON.stringify(actual.stderr.toString("utf8"))} != ${JSON.stringify(expected.stderr.toString("utf8"))}`,
      );
    } else {
      assert.equal(
        actual.stderr.length === 0,
        expected.stderr.length === 0,
        `${label} 是否写 stderr 不同`,
      );
    }
  }
  compared += 1;
}

/* 8. 宿主专项：stdout 写失败。GNU 退出 1 并在 stderr 写 "basename: write error: <errno 文字>"；
 *    Obr 公共打印库只返回失败、不暴露 errno，宿主写 "basename: write error\n" 并退出 1。
 *    这里比较退出码与消息前缀，不要求字节相等；这个差异已写进文件头。 */
const writeFailCases = [
  ["write-error-name", ["foo"]],
  ["write-error-multiple", ["-a", "a/x", "b/y"]],
  ["write-error-help", ["--help"]],
  ["write-error-version", ["--version"]],
];
let writeFailCompared = 0;
for (const [name, args] of writeFailCases) {
  const sandboxGnu = fs.mkdtempSync(path.join(work, name + "-gnu-"));
  const sandboxHost = fs.mkdtempSync(path.join(work, name + "-host-"));
  const actual = runHost(args, { stdoutFail: true });
  assert.equal(actual.status, 1, `${name} 宿主退出码应为 1`);
  assert.equal(actual.stdout.length, 0, `${name} 宿主不应留下 stdout`);
  assert.equal(
    actual.stderr.toString("utf8"),
    "basename: write error\n",
    `${name} 宿主写错误诊断不符`,
  );
  if (gnu !== null) {
    const expected = gnu.run(args, "basename", sandboxGnu, true);
    assert.equal(expected.status, 1, `${name} GNU 退出码应为 1`);
    assert.equal(expected.stdout.length, 0, `${name} GNU 不应留下 stdout`);
    const message = expected.stderr.toString("utf8");
    assert.ok(message.startsWith("basename: write error"), `${name} GNU 应报 write error`);
    writeFailCompared += 1;
  }
  void sandboxHost;
}

/* 找不到 GNU basename 时至少跑一个宿主自检，并核对宿主专项的期望值。 */
if (gnu === null) {
  const smoke = runHost(["a/b.txt", ".txt"]);
  assert.equal(smoke.status, 0);
  assert.deepEqual(smoke.stdout, Buffer.from("b\n", "utf8"));
  assert.equal(smoke.stderr.length, 0);
  const expectedOnly = cases.filter(
    (testCase) =>
      (testCase.referenceBuildOnly === true && process.platform !== "win32") ||
      (testCase.msysDiffers === true && process.platform === "win32") ||
      testCase.expected !== undefined ||
      testCase.expectedHelp === true ||
      testCase.expectedVersion === true,
  );
  for (const testCase of expectedOnly) {
    if (testCase.expected === undefined && testCase.expectedHelp !== true && testCase.expectedVersion !== true) continue;
    assertHostExpected(testCase, runHost(testCase.args, { argv0: testCase.argv0 ?? "basename" }));
  }
}

let summary;
if (gnu === null) {
  summary = `basename-gnu: Plan/legacy 编译、宿主执行、${hostOnly} 个宿主专项与 ${writeFailCases.length} 个写失败自检通过；未找到 GNU basename，跳过 ${skipped} 个对照用例`;
} else {
  summary =
    `basename-gnu: Plan/legacy 编译、宿主执行与 ${compared} 个 GNU 对照用例、` +
    `${hostOnly} 个宿主专项${writeFailCompared > 0 ? `、${writeFailCompared} 个写失败对照` : ""}通过` +
    `（GNU ${gnu.version}，LC_ALL=C${skipped > 0 ? `，跳过 ${skipped} 个对照用例` : ""}）`;
}
fs.rmSync(work, { recursive: true, force: true });
console.log(summary);
