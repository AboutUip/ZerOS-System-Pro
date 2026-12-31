/**
 * cut.obr 的 GNU 对照回归（只针对本任务）。
 *
 * 1. 用 Toolchain/Build/Plan.mjs 取 bin/cut 的 sources/flags，调用 obrc 编译原文件，
 *    并额外确认 --legacy 后端仍能编译。
 * 2. 把 cut.obr 复制成只替换 OS 边界的主机变体（去掉 #DYN 与四个动态库导入，
 *    把 proc/print/exit 换成宿主窗口桩），用 Zcp3Core/ZbinRuntime 在宿主上真的执行，
 *    输入由测试准备好的文件区和标准输入区提供，逐字节读回 stdout/stderr/退出码。
 * 3. 与本机 Git Bash 的 GNU cut（找不到时明确跳过）逐字节比较 stdout、stderr 和退出码。
 *
 * 这不是客机运行：验证的是选项解析、范围/complement/分隔符逻辑在同样编译出的 ZCP3
 * 代码上的行为，以及按 Plan 标志的真实编译；不声称验证了内核装载、动态库或设备写入。
 * GNU 8.32 的 -c 按字节、-n 被忽略；本仓库保留 -c 按 UTF-8 标量和 -n 扩字扩展，
 * 因而不在 GNU 对照里放多字节的 -c/-n 用例，另用自检确认这两项扩展。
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

const target = guestTargets(repo).find((item) => item.id === "bin/cut");
assert.ok(target, "Plan.mjs 里必须有 bin/cut");

const workRoot = path.join(repo, "dev", "tmp");
fs.mkdirSync(workRoot, { recursive: true });
const work = fs.mkdtempSync(path.join(workRoot, "cut-gnu-"));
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

/* 1. 按任务要求用 Plan 的 sources/flags 编译原 cut.obr。 */
compile(target.sources, target.flags, path.join(work, "cut-plan.bin"), "Plan flags 原文件");
/* 产品默认仍走旧后端；额外确认这次扩展没有把旧后端编译弄坏。 */
compile(target.sources, [...target.flags, "--legacy"], path.join(work, "cut-legacy.bin"), "--legacy 原文件");

/* 2. 生成只替换 OS 边界的主机变体。 */
const cutSource = path.join(repo, "ZerOS-PRO/Resource/Bin/cut.obr");
let source = fs.readFileSync(cutSource, "utf8");
source = source
  .split("\n")
  .filter((line) => line.trim() !== "#DYN")
  .filter((line) => !/^import obr\.(sys\.print|sys\.oct|proc\.proc|proc\.exit);/.test(line.trim()))
  .join("\n");

/* 宿主窗口布局（字节偏移都相对 home）。地址在这个宿主里按字节走，cut 自己用隔 8 的步长
   访问自己的记录/输出缓冲；桩按同样的隔 8 步长把数据拷贝进出，等价于客机的位移布局。 */
const HOME = 0x2000000;
const CELL_EXIT = 0x2000;
const CELL_OUT_USED = 0x2008;
const CELL_ERR_USED = 0x2010;
const CELL_STDIN_LEN = 0x2020;
const CELL_FILE_A_LEN = 0x2028;
const CELL_FILE_B_LEN = 0x2030;
const CELL_HEAP = 0x2040;
const OUT_BASE = 0x100000;
const OUT_CAP = 0x80000;
const ERR_BASE = 0x180000;
const ERR_CAP = 0x10000;
const STDIN_BASE = 0x1a0000;
const FILE_A_BASE = 0x1b0000;
const FILE_B_BASE = 0x1c0000;
const DATA_CAP = 0x10000;
const HEAP_START = 0xc0000;
const HEAP_LIMIT = 0x100000;
const WINDOW_BYTES = 0x1d0000;

const stubs = `
import memory;

deRfun obr::proc::home(): long {
  return ${HOME}L;
}

deRfun obr::proc::path(long home): long {
  return home + 16384L;
}

deRfun obr::proc::bytes(long home): long {
  return home + 131072L;
}

deRfun obr::proc::ioOctets(): long {
  return 4096L;
}

deRfun obr::proc::slot(long home, long offset): long {
  return memory::load64(home + offset);
}

/* 一个只向后长的堆；块的地址是 home 以上，释放是空操作（一次运行足够短）。 */
deRfun obr::proc::alloc(long home, long size): long {
  long next = memory::load64(${HOME + CELL_HEAP}L);
  long at = next + 7L;
  at = at - (at % 8L);
  if (size < 0L) {
    return 0L;
  }
  if (at + size > ${HOME + HEAP_LIMIT}L) {
    return 0L;
  }
  memory::store64(at + size, ${HOME + CELL_HEAP}L);
  return at;
}

deRfun obr::proc::free(long home, long block, long size): long {
  return 0L;
}

deRfun obr::proc::close(long home, long fd): long {
  return 0L;
}

/* 测试夹具只有文件 a、b；其它路径按不存在处理。 */
deRfun obr::proc::open(long home, long flags): long {
  long at = obr::proc::path(home);
  long count = obr::text::len(at);
  if (count == 1L && obr::text::at(at, 0L) == 97L) {
    memory::store64(3L, home + 192L);
    return 0L;
  }
  if (count == 1L && obr::text::at(at, 0L) == 98L) {
    memory::store64(4L, home + 192L);
    return 0L;
  }
  return -2L;
}

deRfun obr::proc::read(long home, long fd, long offset, long count): long {
  long src = 0L;
  long total = 0L;
  if (fd == 0L) {
    src = ${HOME + STDIN_BASE}L;
    total = memory::load64(${HOME + CELL_STDIN_LEN}L);
  } else if (fd == 3L) {
    src = ${HOME + FILE_A_BASE}L;
    total = memory::load64(${HOME + CELL_FILE_A_LEN}L);
  } else if (fd == 4L) {
    src = ${HOME + FILE_B_BASE}L;
    total = memory::load64(${HOME + CELL_FILE_B_LEN}L);
  } else {
    total = 0L;
  }
  long n = total - offset;
  if (n < 0L) {
    n = 0L;
  }
  if (n > count) {
    n = count;
  }
  long dest = obr::proc::bytes(home);
  long i = 0L;
  while (i < n) {
    memory::storeOctet(memory::loadOctet(src + offset + i), dest + i * 8L);
    i = i + 1L;
  }
  memory::store64(n, home + 320L);
  return 0L;
}

/* 只有标准错误走 proc::write；标准输出由 print 桩收集。 */
deRfun obr::proc::write(long home, long fd, long offset, long count): long {
  long used = memory::load64(${HOME + CELL_ERR_USED}L);
  long src = obr::proc::bytes(home);
  long i = 0L;
  while (i < count) {
    memory::storeOctet(memory::loadOctet(src + i * 8L), ${HOME + ERR_BASE}L + used + i);
    i = i + 1L;
  }
  memory::store64(used + count, ${HOME + CELL_ERR_USED}L);
  return 0L;
}

deRfun obr::print::flush(long home): long {
  return 0L;
}

deRfun obr::print::byte(long home, long octet): long {
  long used = memory::load64(${HOME + CELL_OUT_USED}L);
  memory::storeOctet(octet % 256L, ${HOME + OUT_BASE}L + used);
  memory::store64(used + 1L, ${HOME + CELL_OUT_USED}L);
  return 0L;
}

deRfun obr::print::out(long home, long from, long count): long {
  long used = memory::load64(${HOME + CELL_OUT_USED}L);
  long i = 0L;
  while (i < count) {
    memory::storeOctet(memory::loadOctet(from + i * 8L), ${HOME + OUT_BASE}L + used + i);
    i = i + 1L;
  }
  memory::store64(used + count, ${HOME + CELL_OUT_USED}L);
  return 0L;
}

deRfun obr::print::text(long home, string text): long {
  long count = (long)length(text);
  long i = 0L;
  while (i < count) {
    if (obr::print::byte(home, (long)text[(int)i]) != 0L) {
      return 1L;
    }
    i = i + 1L;
  }
  return 0L;
}

deRfun obr::exit::once(long code): long {
  memory::store64(code, ${HOME + CELL_EXIT}L);
  return 0L;
}
`;
const hostSource = path.join(work, "cut-host.obr");
fs.writeFileSync(hostSource, source + "\n" + stubs);
compile([hostSource], target.flags, path.join(work, "cut-host.bin"), "主机变体");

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
    sourcefile: "cut-gnu-entry.ts",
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

const HOME_BIG = BigInt(HOME);
const hostBytes = fs.readFileSync(path.join(work, "cut-host.bin"));

function runHost(args, options = {}) {
  const stdin = options.stdin ?? Buffer.alloc(0);
  const files = options.files ?? {};
  const fileA = files.a ?? Buffer.alloc(0);
  const fileB = files.b ?? Buffer.alloc(0);
  const argv = ["cut", ...args];
  const window = new Uint8Array(WINDOW_BYTES);
  const view = new DataView(window.buffer);

  /* 参数块：main(array[string] args) 的序言按这个布局读。 */
  const argBase = 0x80000;
  const argView = new DataView(window.buffer, argBase, 16384);
  argView.setBigUint64(0, BigInt(argv.length), true);
  let textOffset = 0;
  for (let index = 0; index < argv.length; index += 1) {
    const bytes = Buffer.from(argv[index], "utf8");
    if (index < 128) argView.setBigUint64(32 + index * 8, BigInt(bytes.length), true);
    assert.ok(textOffset + bytes.length <= 8192, "测试参数总长超出参数块");
    window.set(bytes, argBase + 2080 + textOffset);
    textOffset += bytes.length;
  }

  view.setBigUint64(CELL_EXIT, 0n, true);
  view.setBigUint64(CELL_OUT_USED, 0n, true);
  view.setBigUint64(CELL_ERR_USED, 0n, true);
  view.setBigUint64(CELL_STDIN_LEN, BigInt(stdin.length), true);
  view.setBigUint64(CELL_FILE_A_LEN, BigInt(fileA.length), true);
  view.setBigUint64(CELL_FILE_B_LEN, BigInt(fileB.length), true);
  view.setBigUint64(CELL_HEAP, BigInt(HOME + HEAP_START), true);
  assert.ok(stdin.length <= DATA_CAP && fileA.length <= DATA_CAP && fileB.length <= DATA_CAP, "夹具数据过长");
  window.set(stdin, STDIN_BASE);
  window.set(fileA, FILE_A_BASE);
  window.set(fileB, FILE_B_BASE);

  const platform = {
    svc(envelope) {
      const packet = new DataView(envelope.buffer, envelope.byteOffset, envelope.byteLength);
      const group = packet.getBigUint64(24, true);
      const operation = packet.getBigUint64(32, true);
      if (group === 1n && operation === 36n) return 0n; // core()
      if (group === 1n && operation === 33n) return 0n; // dwell
      if (group === 2n && operation === 1n) return HOME_BIG; // query(1,8,core()) = home
      return 0n;
    },
  };
  const runtime = new Runtime.ZbinRuntime({
    platform,
    extraMappings: [
      {
        kind: "ram",
        start: HOME_BIG,
        memory: window,
        readable: true,
        writable: true,
        executable: false,
        label: "cut:home",
      },
    ],
  });
  const installed = runtime.loadExecutable(hostBytes, { role: "exec" });
  const outcome = installed.core.runSlice(100_000_000);
  assert.equal(outcome.kind, "halt", `宿主执行停机异常：${outcome.kind}`);

  const status = Number(view.getBigUint64(CELL_EXIT, true));
  const outLen = Number(view.getBigUint64(CELL_OUT_USED, true));
  const errLen = Number(view.getBigUint64(CELL_ERR_USED, true));
  assert.ok(outLen <= OUT_CAP && errLen <= ERR_CAP, "宿主输出超出测试窗口");
  return {
    stdout: Buffer.from(window.subarray(OUT_BASE, OUT_BASE + outLen)),
    stderr: Buffer.from(window.subarray(ERR_BASE, ERR_BASE + errLen)),
    status,
  };
}

/* 4. GNU 对照。Linux 直接调用系统 cut；Windows 找 Git Bash。
   找不到 GNU cut 时跳过对照，但前面的真实编译、宿主执行和自检仍然必须通过。 */
function resolveGnuCut() {
  const check = (file, args) => {
    const probe = spawnSync(file, args, {
      encoding: "utf8",
      timeout: 10000,
      env: { ...process.env, LC_ALL: "C" },
    });
    return probe.status === 0 && probe.stdout.includes("cut (GNU coreutils)");
  };
  if (process.platform !== "win32") {
    if (fs.existsSync("/usr/bin/cut") && check("/usr/bin/cut", ["--version"])) {
      return (args, input, cwd) =>
        spawnSync("/usr/bin/cut", args, {
          cwd,
          input,
          encoding: "buffer",
          timeout: 10000,
          env: { ...process.env, LC_ALL: "C" },
        });
    }
    return null;
  }
  const programRoots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(
    (root) => typeof root === "string" && root.length > 0,
  );
  const candidates = [
    process.env.GIT_BASH,
    ...programRoots.flatMap((root) => [
      path.join(root, "Git", "usr", "bin", "bash.exe"),
      path.join(root, "Git", "bin", "bash.exe"),
    ]),
  ].filter((candidate) => typeof candidate === "string" && fs.existsSync(candidate));
  for (const bash of candidates) {
    if (!check(bash, ["-c", "LC_ALL=C /usr/bin/cut --version"])) continue;
    return (args, input, cwd) =>
      spawnSync(bash, ["-c", 'exec -a cut /usr/bin/cut "$@"', "cut", ...args], {
        cwd,
        input,
        encoding: "buffer",
        timeout: 10000,
        env: { ...process.env, LC_ALL: "C" },
      });
  }
  return null;
}
const gnuCut = resolveGnuCut();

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
for (const item of smoke) {
  const actual = runHost(item.args, { stdin: item.stdin });
  assert.equal(actual.status, item.status, `自检 ${JSON.stringify(item.args)} 退出码不同`);
  assert.ok(actual.stdout.equals(item.stdout), `自检 ${JSON.stringify(item.args)} stdout 不同`);
  assert.equal(actual.stderr.length, 0, `自检 ${JSON.stringify(item.args)} 有标准错误输出`);
}

/* 帮助与版本不逐字节对照 GNU，只确认成功退出并写出自己的一份文字。 */
const helpRun = runHost(["--help"]);
assert.equal(helpRun.status, 0, "--help 应退出 0");
assert.ok(helpRun.stdout.toString("utf8").startsWith("Usage: cut "), "--help 应写用法");
assert.ok(helpRun.stdout.toString("utf8").includes("--complement"), "--help 应列出 --complement");
assert.ok(helpRun.stdout.toString("utf8").includes("--output-delimiter"), "--help 应列出 --output-delimiter");
const versionRun = runHost(["--version"]);
assert.equal(versionRun.status, 0, "--version 应退出 0");
assert.ok(versionRun.stdout.toString("utf8").startsWith("cut "), "--version 应写版本行");

let summary;
if (gnuCut === null) {
  summary = `cut-gnu: Plan 编译与宿主执行通过；未找到 GNU cut，跳过 ${cases.length} 个对照用例（已跑 ${smoke.length} 个自检）`;
} else {
  const dir = fs.mkdtempSync(path.join(work, "gnu-cwd-"));
  for (const item of cases) {
    for (const name of ["a", "b"]) {
      const full = path.join(dir, name);
      if (item.files[name]) fs.writeFileSync(full, item.files[name]);
      else fs.rmSync(full, { force: true });
    }
    const expected = gnuCut(item.args, item.stdin, dir);
    const actual = runHost(item.args, { stdin: item.stdin, files: item.files });
    const label = `cut ${item.name}: ${JSON.stringify(item.args)}`;
    assert.equal(
      actual.status,
      expected.status,
      `${label} 退出码不同\nGNU stderr=${expected.stderr.toString("latin1")}\ncut stderr=${actual.stderr.toString("latin1")}`,
    );
    assert.ok(
      actual.stdout.equals(expected.stdout),
      `${label} stdout 不同\nGNU=${expected.stdout.toString("latin1")}\ncut=${actual.stdout.toString("latin1")}`,
    );
    assert.ok(
      actual.stderr.equals(expected.stderr),
      `${label} stderr 不同\nGNU=${expected.stderr.toString("latin1")}\ncut=${actual.stderr.toString("latin1")}`,
    );
  }
  summary = `cut-gnu: Plan 编译、宿主执行与 ${cases.length} 个 GNU 对照用例通过`;
}
fs.rmSync(work, { recursive: true, force: true });
console.log(summary);
