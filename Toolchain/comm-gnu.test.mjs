/**
 * comm.obr 的 GNU 对照回归（只针对本任务）。
 *
 * 1. 用 Toolchain/Build/Plan.mjs 取 bin/comm 的 sources/flags，调用 obrc 编译原文件，
 *    确认现代 ZCP3 与旧后端都能编译通过。
 * 2. 把 comm.obr 复制成只替换 OS 边界的主机变体（#DYN 与 proc/print/exit 动态导入去掉，
 *    用 Zcp3Core/ZbinRuntime 可执行的桩替代文件、堆、标准输出/错误边界），在宿主上执行，
 *    再与本机 GNU comm 比较 stdout、stderr 的原始字节和退出码。
 *
 * 这不是客机运行：验证的是按 Plan 标志真实编译产生的 ZCP3 代码的合并、选项解析和
 * 输出逻辑；不声称验证内核装载、动态库或真实设备。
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

const target = guestTargets(repo).find((item) => item.id === "bin/comm");
assert.ok(target, "Plan.mjs 里必须有 bin/comm");

const workRoot = path.join(repo, "dev", "tmp");
fs.mkdirSync(workRoot, { recursive: true });
const work = fs.mkdtempSync(path.join(workRoot, "comm-linux-"));
function compile(sources, flags, output, label) {
  const result = spawnSync(obrc, [...sources, ...flags, "-o", output], {
    encoding: "utf8",
    timeout: 180000,
  });
  assert.equal(
    result.status,
    0,
    `${label} 编译失败（status ${result.status}）：\n${result.stdout}\n${result.stderr}`,
  );
}

/* 1. 按任务要求用 Plan 的 sources/flags 编译原 comm.obr；另外确认旧后端仍可编译。 */
compile(target.sources, target.flags, path.join(work, "comm-plan.bin"), "Plan flags 原文件");
compile(target.sources, [...target.flags, "--legacy"], path.join(work, "comm-legacy.bin"), "--legacy 原文件");

/* 2. 生成只替换 OS 边界的主机变体。 */
const commSource = path.join(repo, "ZerOS-PRO/Resource/Bin/comm.obr");
let source = fs.readFileSync(commSource, "utf8");
source = source
  .split("\n")
  .filter((line) => line.trim() !== "#DYN")
  .filter((line) => !/^import obr\.(sys\.print|sys\.oct|proc\.proc|proc\.exit);/.test(line.trim()))
  .join("\n");

const HOME = 0x2000000;
const HEAP_START = 2 * 1024 * 1024;
const HEAP_END = 4 * 1024 * 1024;
const ARGS_BASE = 524288;
const FILE1_BASE = 8 * 1024 * 1024;
const FILE2_BASE = 12 * 1024 * 1024;
const STDIN_BASE = 16 * 1024 * 1024;
const LEN1_BASE = 7 * 1024 * 1024;
const LEN2_BASE = LEN1_BASE + 64;
const LEN0_BASE = LEN1_BASE + 128;
const ERR_USED = 20 * 1024 * 1024;
const OUT_USED = 24 * 1024 * 1024;
const ERR_DATA = ERR_USED + 64;
const OUT_DATA = OUT_USED + 64;
const ERR_LIMIT = 4 * 1024 * 1024 - 64;
const OUT_LIMIT = 8 * 1024 * 1024 - 64;

const stubs = `
import memory;

deRfun stubU8(long addr): long {
  long value = memory::loadOctet(addr);
  if (value < 0L) {
    value = value + 256L;
  }
  return value;
}

deRfun obr::print::byte(long home, long octet): long {
  long used = memory::load64(home + ${OUT_USED}L);
  if (used >= ${OUT_LIMIT}L) {
    return 1L;
  }
  memory::storeOctet(octet % 256L, home + ${OUT_DATA}L + used);
  memory::store64(used + 1L, home + ${OUT_USED}L);
  return 0L;
}

deRfun obr::print::text(long home, string text): long {
  long count = (long)length(text);
  long index = 0L;
  while (index < count) {
    if (obr::print::byte(home, (long)text[(int)index] % 256L) != 0L) {
      return 1L;
    }
    index = index + 1L;
  }
  return 0L;
}

deRfun obr::print::out(long home, long from, long count): long {
  long index = 0L;
  while (index < count) {
    if (obr::print::byte(home, stubU8(from + index * 8L)) != 0L) {
      return 1L;
    }
    index = index + 1L;
  }
  return 0L;
}

deRfun obr::print::fill(long home, long octet, long count): long {
  long index = 0L;
  while (index < count) {
    if (obr::print::byte(home, octet) != 0L) {
      return 1L;
    }
    index = index + 1L;
  }
  return 0L;
}

deRfun obr::print::flush(long home): long {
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

deRfun obr::proc::alloc(long home, long size): long {
  static long bump = 0L;
  if (bump == 0L) {
    bump = home + ${HEAP_START}L;
  }
  if (size < 0L || bump + size > home + ${HEAP_END}L) {
    return 0L;
  }
  long block = bump;
  bump = bump + size;
  return block;
}

deRfun obr::proc::free(long home, long block, long size): long {
  return 0L;
}

deRfun obr::proc::open(long home, long flags): long {
  long pathAddr = home + 16384L;
  long len = memory::load64(pathAddr);
  long c0 = 0L;
  if (len > 0L) {
    c0 = stubU8(pathAddr + 64L);
  }
  long fd = -1L;
  if (len == 1L && c0 == 45L) {
    fd = 0L;
  } else if (len == 1L && c0 == 97L) {
    fd = 1L;
  } else if (len == 1L && c0 == 98L) {
    fd = 2L;
  } else if (len == 1L && c0 == 100L) {
    fd = 3L;
  }
  if (fd < 0L) {
    return -2L;
  }
  memory::store64(fd, home + 192L);
  return 0L;
}

deRfun obr::proc::readInto(long home, long fd, long offset, long address, long count): long {
  if (fd == 3L) {
    return -21L;
  }
  long base = home + ${FILE1_BASE}L;
  long len = memory::load64(home + ${LEN1_BASE}L);
  if (fd == 2L) {
    base = home + ${FILE2_BASE}L;
    len = memory::load64(home + ${LEN2_BASE}L);
  } else if (fd == 0L) {
    base = home + ${STDIN_BASE}L;
    len = memory::load64(home + ${LEN0_BASE}L);
  } else if (fd != 1L) {
    memory::store64(-1L, home + 320L);
    return 0L;
  }
  long got = 0L;
  if (offset >= 0L && offset < len) {
    got = count;
    if (got > len - offset) {
      got = len - offset;
    }
  }
  long index = 0L;
  while (index < got) {
    memory::storeOctet(stubU8(base + offset + index), address + index * 8L);
    index = index + 1L;
  }
  memory::store64(got, home + 320L);
  return 0L;
}

deRfun obr::proc::write(long home, long fd, long offset, long count): long {
  if (fd == 2L) {
    long used = memory::load64(home + ${ERR_USED}L);
    long index = 0L;
    while (index < count && used < ${ERR_LIMIT}L) {
      memory::storeOctet(stubU8(home + 131072L + index * 8L), home + ${ERR_DATA}L + used);
      used = used + 1L;
      index = index + 1L;
    }
    memory::store64(used, home + ${ERR_USED}L);
  }
  return 0L;
}

deRfun obr::proc::close(long home, long fd): long {
  return 0L;
}
`;
const hostSource = path.join(work, "comm-host.obr");
fs.writeFileSync(hostSource, source + "\n" + stubs);
compile([hostSource], target.flags, path.join(work, "comm-host.bin"), "主机变体");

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
    sourcefile: "comm-linux-entry.ts",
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

const hostBytes = fs.readFileSync(path.join(work, "comm-host.bin"));
function readU64(bytes, offset) {
  let value = 0n;
  for (let index = 7; index >= 0; index -= 1) value = (value << 8n) | BigInt(bytes[offset + index] ?? 0);
  return value;
}
function writeU64(bytes, offset, value) {
  let rest = value;
  for (let index = 0; index < 8; index += 1) {
    bytes[offset + index] = Number(rest & 255n);
    rest >>= 8n;
  }
}
function runHost(args, input = Buffer.alloc(0)) {
  const argv = ["comm", ...args];
  const window = new Uint8Array(32 * 1024 * 1024);
  writeU64(window, LEN1_BASE, BigInt(input.file1?.length ?? 0));
  writeU64(window, LEN2_BASE, BigInt(input.file2?.length ?? 0));
  writeU64(window, LEN0_BASE, BigInt(input.stdin?.length ?? 0));
  if (input.file1) window.set(input.file1, FILE1_BASE);
  if (input.file2) window.set(input.file2, FILE2_BASE);
  if (input.stdin) window.set(input.stdin, STDIN_BASE);
  const argView = new DataView(window.buffer, ARGS_BASE, 16384);
  argView.setBigUint64(0, BigInt(argv.length), true);
  let textOffset = 0;
  for (let index = 0; index < argv.length; index += 1) {
    const bytes = Buffer.from(argv[index], "utf8");
    assert.ok(index < 128, "参数个数不能超过 128");
    argView.setBigUint64(32 + index * 8, BigInt(bytes.length), true);
    assert.ok(textOffset + bytes.length <= 8192, "参数字节总数不能超过 8192");
    window.set(bytes, ARGS_BASE + 2080 + textOffset);
    textOffset += bytes.length;
  }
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
      { kind: "ram", start: BigInt(HOME), memory: window, readable: true, writable: true, executable: false, label: "comm:home" },
    ],
  });
  const installed = runtime.loadExecutable(hostBytes, { role: "exec" });
  const outcome = installed.core.runSlice(200_000_000);
  assert.equal(outcome.kind, "halt", `宿主执行停机异常：${outcome.kind}`);
  const outUsed = Number(readU64(window, OUT_USED));
  const errUsed = Number(readU64(window, ERR_USED));
  return {
    stdout: Buffer.from(window.subarray(OUT_DATA, OUT_DATA + outUsed)),
    stderr: Buffer.from(window.subarray(ERR_DATA, ERR_DATA + errUsed)),
    status: Number(installed.core.getRegister(0)),
  };
}

/* 4. GNU 对照。Linux 直接调用系统 comm；Windows 找 Git Bash。找不到时明确跳过对照。 */
function resolveGnuComm() {
  const versionOf = (runner) => {
    const probe = runner(["--version"], undefined);
    const text = Buffer.from(probe.stdout ?? []).toString("utf8");
    return probe.status === 0 && text.includes("comm (GNU coreutils)") ? text : null;
  };
  const wrap = (run) => {
    const version = versionOf(run);
    if (version === null) return null;
    const match = /comm \(GNU coreutils\)\s+(\d+\.\d+(?:\.\d+)?)/.exec(version);
    return { run, version, majorMinor: match ? match[1] : "" };
  };
  if (process.platform !== "win32") {
    if (!fs.existsSync("/usr/bin/comm")) return null;
    return wrap((args, input, cwd) =>
      spawnSync("/usr/bin/comm", args, {
        argv0: "comm",
        cwd,
        env: { ...process.env, LC_ALL: "C", LANG: "C" },
        input,
        encoding: null,
        maxBuffer: 64 * 1024 * 1024,
      }),
    );
  }
  const programRoots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]
    .filter((root) => typeof root === "string" && root.length > 0);
  const candidates = [
    process.env.GIT_BASH,
    ...programRoots.flatMap((root) => [
      path.join(root, "Git", "usr", "bin", "bash.exe"),
      path.join(root, "Git", "bin", "bash.exe"),
    ]),
  ].filter((candidate) => typeof candidate === "string" && fs.existsSync(candidate));
  for (const bash of candidates) {
    const run = (args, input, cwd) =>
      spawnSync(bash, ["-c", 'exec -a comm /usr/bin/comm "$@"', "comm", ...args], {
        cwd,
        env: { ...process.env, LC_ALL: "C", LANG: "C" },
        input,
        encoding: null,
        maxBuffer: 64 * 1024 * 1024,
      });
    const found = wrap(run);
    if (found !== null) return found;
  }
  return null;
}
const gnu = resolveGnuComm();

const gnuDir = path.join(work, "gnu");
fs.mkdirSync(gnuDir);
fs.mkdirSync(path.join(gnuDir, "d"));
function runGnu(testCase) {
  fs.writeFileSync(path.join(gnuDir, "a"), testCase.file1 ?? Buffer.alloc(0));
  fs.writeFileSync(path.join(gnuDir, "b"), testCase.file2 ?? Buffer.alloc(0));
  const result = gnu.run(testCase.args, testCase.stdin, gnuDir);
  return {
    stdout: Buffer.from(result.stdout ?? []),
    stderr: Buffer.from(result.stderr ?? []),
    status: result.status,
  };
}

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
  /* GNU 9.x 修了空分隔符在 --total 摘要里也写 NUL 的行为；本实现按 8.32，遇新版本跳过这一例。 */
  { name: "--total 空分隔符", args: ["--output-delimiter=", "--total", "a", "b"], file1: lines("a", "c"), file2: lines("b", "c"), onlyGnu: "8.32" },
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

let summary;
if (gnu === null) {
  const smoke = runHost(["a", "b"], { file1: lines("a", "c"), file2: lines("b", "c") });
  assert.equal(smoke.status, 0);
  assert.equal(smoke.stdout.toString("hex"), "610a09620a0909630a");
  assert.equal(smoke.stderr.length, 0);
  summary = `comm-gnu: Plan 编译与宿主执行通过；未找到 GNU comm，跳过 ${functionalCases.length + optionErrorCases.length + 2} 个对照用例`;
} else {
  let checked = 0;
  let skipped = 0;
  for (const testCase of [...functionalCases, ...optionErrorCases]) {
    if (testCase.onlyGnu && gnu.version.includes(testCase.onlyGnu) === false && gnu.majorMinor !== testCase.onlyGnu) {
      skipped += 1;
      continue;
    }
    const expected = runGnu(testCase);
    const actual = runHost(testCase.args, {
      file1: testCase.file1,
      file2: testCase.file2,
      stdin: testCase.stdin,
    });
    const label = `comm ${testCase.args.map((arg) => JSON.stringify(arg)).join(" ")} (${testCase.name})`;
    assert.equal(actual.status, expected.status, `${label} 退出码不同`);
    assert.deepEqual(actual.stdout, expected.stdout, `${label} stdout 不同：${actual.stdout.toString("hex")} != ${expected.stdout.toString("hex")}`);
    if (optionErrorCases.includes(testCase) && gnu.majorMinor !== "8.32") {
      assert.ok(actual.stderr.length > 0 && expected.stderr.length > 0, `${label} 两边都应报选项错误`);
    } else {
      assert.deepEqual(actual.stderr, expected.stderr, `${label} stderr 不同：${JSON.stringify(actual.stderr.toString())} != ${JSON.stringify(expected.stderr.toString())}`);
    }
    checked += 1;
  }

  /* --help/--version：8.32 逐字节对照；更新版本的文案会变，只核对关键内容与状态。 */
  for (const option of ["--help", "--version"]) {
    const expected = runGnu({ args: [option] });
    const actual = runHost([option]);
    assert.equal(actual.status, expected.status, `comm ${option} 退出码不同`);
    assert.equal(actual.status, 0);
    if (gnu.majorMinor === "8.32") {
      assert.deepEqual(actual.stdout, expected.stdout, `comm ${option} stdout 不同`);
    } else if (option === "--help") {
      const out = actual.stdout.toString("utf8");
      for (const needle of ["Usage: comm", "--check-order", "--nocheck-order", "--output-delimiter", "--total", "--zero-terminated"]) {
        assert.ok(out.includes(needle), `comm --help 缺少 ${needle}`);
      }
    } else {
      assert.match(actual.stdout.toString("utf8"), /^comm \(GNU coreutils\) /);
    }
    assert.equal(actual.stderr.length, 0, `comm ${option} stderr 应为空`);
    checked += 1;
  }
  summary = `comm-gnu: Plan 编译、宿主执行与 ${checked} 个 GNU 对照用例通过（GNU ${gnu.majorMinor}${skipped > 0 ? `，按 GNU 版本跳过 ${skipped} 个` : ""}）`;
}
fs.rmSync(work, { recursive: true, force: true });
console.log(summary);
