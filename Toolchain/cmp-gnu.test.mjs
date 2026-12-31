/**
 * cmp.obr 的 GNU 对照回归（只针对本任务）。
 *
 * 1. 用 Toolchain/Build/Plan.mjs 取 bin/cmp 的 sources/flags，调用 obrc 编译原文件，
 *    确认 ZCP3 默认后端与 --legacy 后端都能编译通过。
 * 2. 把 cmp.obr 复制成只在 OS 边界打桩的主机变体（去掉 #DYN 与
 *    print/oct/proc/exit 的动态导入，换成本地文件、标准输入、输出、错误、退出、
 *    堆和 stat 的桩），用 Zcp3Core/ZbinRuntime 在宿主上真的执行，再与本机 GNU cmp
 *    逐字节比较 stdout/stderr 和退出码。GNU 固定 LC_ALL=C；Windows 从
 *    ProgramFiles 推导 Git Bash 并 exec -a cmp，Linux 用 /usr/bin/cmp。
 *
 * 注意：GNU cmp 属于 GNU diffutils（本机实测 3.8），不是 coreutils。
 * 在 LC_ALL=C 下普通首差用 "differ: char N, line M"，-b 才用
 * "differ: byte N, line M is ..."；EOF 与 -l 格式也以实际 GNU 输出为准。
 *
 * 这不是客机运行：验证的是按 Plan 标志真实编译出的 ZCP3 代码在桩化文件/stdin/
 * stdout/stderr/退出边界上的选项解析、比较、格式与退出码；不声称验证内核装载、
 * 动态库、真实设备读或区域设置。桩把服务字节区按 ZMP 的八位组隔 8 位摆放。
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

const target = guestTargets(repo).find((item) => item.id === "bin/cmp");
assert.ok(target, "Plan.mjs 里必须有 bin/cmp");

const workRoot = path.join(repo, "dev", "tmp");
fs.mkdirSync(workRoot, { recursive: true });
const work = fs.mkdtempSync(path.join(workRoot, "cmp-gnu-"));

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

try {
  /* 1. 按任务要求用 Plan 的 sources/flags 编译原 cmp.obr，并另确认 --legacy。 */
  compile(target.sources, target.flags, path.join(work, "cmp-plan.bin"), "Plan flags 原文件");
  compile(target.sources, [...target.flags, "--legacy"], path.join(work, "cmp-legacy.bin"), "--legacy 原文件");

  /* 2. 生成只替换 OS 边界的主机变体。窗口地址布局（相对 home）：
   *    +512 KiB 参数块；+1 MiB 文件长度元数据；+2 MiB 起 24 MiB 堆；
   *    文件 a/b/c 与目录 d 各占 2 MiB 区；stdin 2 MiB；stdout/stderr 各 4 MiB。
   *    桩把服务八位组按相邻隔 8 位写入/读出，与命令的 u8(addr + i*8) 一致。 */
  const cmpSource = path.join(repo, "ZerOS-PRO/Resource/Bin/cmp.obr");
  let source = fs.readFileSync(cmpSource, "utf8");
  source = source
    .split("\n")
    .filter((line) => line.trim() !== "#DYN")
    .filter((line) => !/^import obr\.(sys\.print|sys\.oct|proc\.proc|proc\.exit);/.test(line.trim()))
    .join("\n");

  const HOME = 0x2000000;
  const WINDOW_BYTES = 48 * 1024 * 1024;
  const ARGS_BASE = 512 * 1024;
  const META_BASE = 1024 * 1024;
  const LEN_A = META_BASE;
  const LEN_B = META_BASE + 64;
  const LEN_C = META_BASE + 128;
  const LEN_D = META_BASE + 192;
  const LEN_0 = META_BASE + 256;
  const HEAP_START = 2 * 1024 * 1024;
  const HEAP_END = 26 * 1024 * 1024;
  const FILE_A_BASE = 28 * 1024 * 1024;
  const FILE_B_BASE = 30 * 1024 * 1024;
  const FILE_C_BASE = 32 * 1024 * 1024;
  const FILE_D_BASE = 34 * 1024 * 1024;
  const STDIN_BASE = 36 * 1024 * 1024;
  const OUT_BASE = 40 * 1024 * 1024;
  const OUT_USED = OUT_BASE - 64;
  const OUT_LIMIT = 4 * 1024 * 1024 - 64;
  const ERR_BASE = 44 * 1024 * 1024;
  const ERR_USED = ERR_BASE - 64;
  const ERR_LIMIT = 4 * 1024 * 1024 - 64;
  const FILE_LIMIT = 2 * 1024 * 1024;

  const stubs = `
import memory;

deRfun stubU8(long addr): long {
  long value = memory::loadOctet(addr);
  if (value < 0L) { value = value + 256L; }
  return value;
}

deRfun obr::print::byte(long home, long octet): long {
  long used = memory::load64(home + ${OUT_USED}L);
  if (used >= ${OUT_LIMIT}L) { return 1L; }
  memory::storeOctet(octet % 256L, home + ${OUT_BASE}L + used);
  memory::store64(used + 1L, home + ${OUT_USED}L);
  return 0L;
}

deRfun obr::print::text(long home, string text): long {
  long count = (long)length(text);
  long index = 0L;
  while (index < count) {
    long octet = (long)text[(int)index];
    if (obr::print::byte(home, octet % 256L) != 0L) { return 1L; }
    index = index + 1L;
  }
  return 0L;
}

deRfun obr::print::out(long home, long from, long count): long {
  long index = 0L;
  while (index < count) {
    if (obr::print::byte(home, stubU8(from + index * 8L)) != 0L) { return 1L; }
    index = index + 1L;
  }
  return 0L;
}

deRfun obr::print::fill(long home, long octet, long count): long {
  long index = 0L;
  while (index < count) {
    if (obr::print::byte(home, octet) != 0L) { return 1L; }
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

deRfun obr::proc::ioOctets(): long {
  return 262144L;
}

deRfun obr::proc::slot(long home, long offset): long {
  return memory::load64(home + offset);
}

deRfun obr::proc::alloc(long home, long size): long {
  static long bump = 0L;
  if (bump == 0L) { bump = home + ${HEAP_START}L; }
  if (size < 0L || bump + size > home + ${HEAP_END}L) { return 0L; }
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
  if (len > 0L) { c0 = stubU8(pathAddr + 64L); }
  long fd = -1L;
  if (len == 1L && c0 == 97L) { fd = 1L; }
  else if (len == 1L && c0 == 98L) { fd = 2L; }
  else if (len == 1L && c0 == 99L) { fd = 3L; }
  else if (len == 1L && c0 == 100L) { fd = 4L; }
  if (fd < 0L) { return -2L; }
  memory::store64(fd, home + 192L);
  return 0L;
}

deRfun obr::proc::stat(long home): long {
  long pathAddr = home + 16384L;
  long len = memory::load64(pathAddr);
  long c0 = 0L;
  if (len > 0L) { c0 = stubU8(pathAddr + 64L); }
  long kind = 0L;
  long size = 0L;
  long known = 0L;
  if (len == 1L && c0 == 97L) {
    kind = 2L; size = memory::load64(home + ${LEN_A}L); known = 1L;
  } else if (len == 1L && c0 == 98L) {
    kind = 2L; size = memory::load64(home + ${LEN_B}L); known = 1L;
  } else if (len == 1L && c0 == 99L) {
    kind = 2L; size = memory::load64(home + ${LEN_C}L); known = 1L;
  } else if (len == 1L && c0 == 100L) {
    kind = 1L; size = 0L; known = 1L;
  }
  if (known == 0L) { return -2L; }
  memory::store64(kind, home + 128L);
  memory::store64(size, home + 192L);
  return 0L;
}

deRfun obr::proc::readInto(long home, long fd, long offset, long address, long count): long {
  if (fd == 4L) { return -21L; }
  long base = 0L;
  long len = 0L;
  if (fd == 0L) {
    base = home + ${STDIN_BASE}L;
    len = memory::load64(home + ${LEN_0}L);
  } else if (fd == 1L) {
    base = home + ${FILE_A_BASE}L;
    len = memory::load64(home + ${LEN_A}L);
  } else if (fd == 2L) {
    base = home + ${FILE_B_BASE}L;
    len = memory::load64(home + ${LEN_B}L);
  } else if (fd == 3L) {
    base = home + ${FILE_C_BASE}L;
    len = memory::load64(home + ${LEN_C}L);
  } else {
    return -9L;
  }
  long got = 0L;
  if (offset >= 0L && offset < len) {
    got = count;
    if (got > len - offset) { got = len - offset; }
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
      memory::storeOctet(stubU8(home + 131072L + index * 8L), home + ${ERR_BASE}L + used);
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
  const hostSource = path.join(work, "cmp-host.obr");
  fs.writeFileSync(hostSource, source + "\n" + stubs);
  compile([hostSource], target.flags, path.join(work, "cmp-host.bin"), "主机变体");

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
      sourcefile: "cmp-gnu-entry.ts",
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

  const hostBytes = fs.readFileSync(path.join(work, "cmp-host.bin"));
  function runHost(args, input = {}) {
    const files = {
      a: input.a ?? Buffer.alloc(0),
      b: input.b ?? Buffer.alloc(0),
      c: input.c ?? Buffer.alloc(0),
    };
    const stdin = input.stdin ?? Buffer.alloc(0);
    for (const [name, bytes] of [["a", files.a], ["b", files.b], ["c", files.c]]) {
      assert.ok(bytes.length <= FILE_LIMIT, `宿主桩文件 ${name} 超过 2 MiB 区`);
    }
    assert.ok(stdin.length <= FILE_LIMIT, "宿主桩标准输入超过 2 MiB 区");
    const window = new Uint8Array(WINDOW_BYTES);
    const view = new DataView(window.buffer);
    window.set(files.a, FILE_A_BASE);
    window.set(files.b, FILE_B_BASE);
    window.set(files.c, FILE_C_BASE);
    window.set(stdin, STDIN_BASE);
    view.setBigUint64(LEN_A, BigInt(files.a.length), true);
    view.setBigUint64(LEN_B, BigInt(files.b.length), true);
    view.setBigUint64(LEN_C, BigInt(files.c.length), true);
    view.setBigUint64(LEN_D, 0n, true);
    view.setBigUint64(LEN_0, BigInt(stdin.length), true);

    const argv = ["cmp", ...args];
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
        const inner = new DataView(envelope.buffer, envelope.byteOffset, envelope.byteLength);
        const group = inner.getBigUint64(24, true);
        const operation = inner.getBigUint64(32, true);
        if (group === 1n && operation === 36n) return 0n; // core()
        if (group === 1n && operation === 33n) return 0n; // dwell
        if (group === 2n && operation === 1n) return BigInt(HOME); // query(1,8,core()) = home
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
          label: "cmp:home",
        },
      ],
    });
    const installed = runtime.loadExecutable(hostBytes, { role: "exec" });
    const outcome = installed.core.runSlice(900_000_000);
    assert.equal(outcome.kind, "halt", `宿主执行停机异常：${outcome.kind}`);
    const outUsed = Number(view.getBigUint64(OUT_USED, true));
    const errUsed = Number(view.getBigUint64(ERR_USED, true));
    assert.ok(outUsed <= OUT_LIMIT, "宿主 stdout 桩区溢出");
    assert.ok(errUsed <= ERR_LIMIT, "宿主 stderr 桩区溢出");
    return {
      stdout: Buffer.from(window.subarray(OUT_BASE, OUT_BASE + outUsed)),
      stderr: Buffer.from(window.subarray(ERR_BASE, ERR_BASE + errUsed)),
      status: Number(installed.core.getRegister(0)),
    };
  }

  /* 4. GNU 对照。Linux 用 /usr/bin/cmp 并设 argv0=cmp；Windows 从 ProgramFiles
   *    推导 Git Bash，用 exec -a cmp 让错误前缀与宿主一样是 cmp。找不到 GNU cmp
   *    时明确跳过对照。 */
  function resolveGnuCmp() {
    const env = { ...process.env, LC_ALL: "C", LANG: "C" };
    const looksLikeGnu = (stdout) => typeof stdout === "string" && stdout.includes("cmp (GNU diffutils)");
    const versionOf = (stdout) => {
      const match = /cmp \(GNU diffutils\)\s+(\d+\.\d+(?:\.\d+)?)/.exec(stdout);
      return match ? match[1] : "";
    };
    if (process.platform !== "win32") {
      if (!fs.existsSync("/usr/bin/cmp")) return null;
      const run = (args, input, cwd) =>
        spawnSync("/usr/bin/cmp", args, {
          argv0: "cmp",
          cwd,
          env,
          input,
          encoding: null,
          maxBuffer: 64 * 1024 * 1024,
        });
      const probe = run(["--version"], undefined, undefined);
      const text = Buffer.from(probe.stdout ?? []).toString("utf8");
      if (probe.status !== 0 || !looksLikeGnu(text)) return null;
      return { run, version: versionOf(text), majorMinor: versionOf(text) };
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
      const probe = spawnSync(bash, ["-c", "/usr/bin/cmp --version"], { encoding: "utf8", env });
      if (probe.status !== 0 || !looksLikeGnu(probe.stdout)) continue;
      const run = (args, input, cwd) =>
        spawnSync(bash, ["-c", 'exec -a cmp /usr/bin/cmp "$@"', "cmp", ...args], {
          cwd,
          env,
          input,
          encoding: null,
          maxBuffer: 64 * 1024 * 1024,
        });
      return { run, version: versionOf(probe.stdout), majorMinor: versionOf(probe.stdout) };
    }
    return null;
  }
  const gnu = resolveGnuCmp();

  const gnuDir = path.join(work, "gnu");
  fs.mkdirSync(gnuDir);
  fs.mkdirSync(path.join(gnuDir, "d"));
  function runGnu(testCase) {
    fs.writeFileSync(path.join(gnuDir, "a"), testCase.a ?? Buffer.alloc(0));
    fs.writeFileSync(path.join(gnuDir, "b"), testCase.b ?? Buffer.alloc(0));
    fs.writeFileSync(path.join(gnuDir, "c"), testCase.c ?? Buffer.alloc(0));
    const result = gnu.run(testCase.args, testCase.stdin ?? Buffer.alloc(0), gnuDir);
    assert.equal(result.error, undefined, `运行 GNU cmp 失败：${result.error}`);
    return {
      stdout: Buffer.from(result.stdout ?? []),
      stderr: Buffer.from(result.stderr ?? []),
      status: result.status,
    };
  }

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

  let summary;
  if (gnu === null) {
    const smoke = runHost(["a", "b"], { a: abcNl, b: abdNl });
    assert.equal(smoke.status, 1);
    assert.equal(smoke.stdout.toString("utf8"), "a b differ: char 3, line 1\n");
    assert.equal(smoke.stderr.length, 0);
    summary = `cmp-gnu: Plan 编译与宿主执行通过；未找到 GNU cmp，跳过 ${functionalCases.length + getoptErrorCases.length} 个对照用例`;
  } else {
    let checked = 0;
    for (const testCase of functionalCases) {
      const expected = runGnu(testCase);
      const actual = runHost(testCase.args, {
        a: testCase.a,
        b: testCase.b,
        c: testCase.c,
        stdin: testCase.stdin,
      });
      const label = `cmp ${testCase.args.map((arg) => JSON.stringify(arg)).join(" ")} (${testCase.name})`;
      assert.equal(actual.status, expected.status, `${label} 退出码不同`);
      assert.deepEqual(actual.stdout, expected.stdout, `${label} stdout 不同：${JSON.stringify(actual.stdout.toString("latin1"))} != ${JSON.stringify(expected.stdout.toString("latin1"))}`);
      assert.deepEqual(actual.stderr, expected.stderr, `${label} stderr 不同：${JSON.stringify(actual.stderr.toString("latin1"))} != ${JSON.stringify(expected.stderr.toString("latin1"))}`);
      checked += 1;
    }
    for (const testCase of getoptErrorCases) {
      const expected = runGnu(testCase);
      const actual = runHost(testCase.args, {
        a: testCase.a,
        b: testCase.b,
        c: testCase.c,
        stdin: testCase.stdin,
      });
      const label = `cmp ${testCase.args.map((arg) => JSON.stringify(arg)).join(" ")} (${testCase.name})`;
      assert.equal(actual.status, expected.status, `${label} 退出码不同`);
      assert.deepEqual(actual.stdout, expected.stdout, `${label} stdout 不同`);
      if (process.platform === "win32") {
        assert.deepEqual(actual.stderr, expected.stderr, `${label} stderr 不同`);
      } else {
        assert.ok(actual.stderr.length > 0 && expected.stderr.length > 0, `${label} 两边都应报选项错误`);
        const actualText = actual.stderr.toString("latin1");
        const expectedText = expected.stderr.toString("latin1");
        assert.ok(actualText.includes("Try 'cmp --help' for more information."), `${label} 宿主缺少 Try 提示`);
        assert.ok(expectedText.includes("--help"), `${label} GNU 缺少 Try 提示`);
      }
      checked += 1;
    }

    /* --help/--version 只核对 GNU 选项语义：退出 0、stderr 空、stdout 有输出；
     * 帮助/版本文案不要求与 GNU 逐字节相同。 */
    for (const args of [["--help"], ["--hel"], ["--version"], ["--vers"], ["-v"], ["a", "-v"]]) {
      const expected = runGnu({ args, a: abcNl, b: abdNl });
      const actual = runHost(args, { a: abcNl, b: abdNl });
      assert.equal(actual.status, 0, `cmp ${args.join(" ")} 退出码应为 0`);
      assert.equal(expected.status, 0, `GNU cmp ${args.join(" ")} 退出码应为 0`);
      assert.ok(actual.stdout.length > 0, `cmp ${args.join(" ")} 应有输出`);
      assert.ok(expected.stdout.length > 0, `GNU cmp ${args.join(" ")} 应有输出`);
      assert.equal(actual.stderr.length, 0, `cmp ${args.join(" ")} 不应写标准错误`);
      assert.equal(expected.stderr.length, 0, `GNU cmp ${args.join(" ")} 不应写标准错误`);
      checked += 1;
    }
    summary = `cmp-gnu: Plan 编译、宿主执行与 ${checked} 个 GNU 对照用例通过（GNU cmp ${gnu.version}）`;
  }
  console.log(summary);
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
