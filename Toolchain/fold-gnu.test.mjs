/**
 * fold.obr 的 GNU coreutils 8.32 对照回归（只针对本任务）。
 *
 * 1. 用 Toolchain/Build/Plan.mjs 取 bin/fold 的 sources/flags，调用 obrc 编译原文件，
 *    确认 ZCP3 后端与 --legacy 后端都能编译通过。
 * 2. 把 fold.obr 复制成只替换 OS 边界的主机变体（去掉 #DYN 与 print/oct/proc/exit
 *    动态导入，用 Zcp3Core/ZbinRuntime 可执行的桩替代文件打开/分块读取/堆/标准输出/
 *    标准错误/退出），真执行后逐字节读回 stdout/stderr 与退出码。
 * 3. 与本机 GNU fold 对照：Linux 用 /usr/bin/fold，Windows 从 ProgramFiles 推导 Git Bash
 *    的 /usr/bin/fold；LC_ALL=C。找不到 GNU fold 时明确跳过对照，但真实编译、宿主执行
 *    和内置自检仍然必须通过。
 *
 * 覆盖：GNU 短选项组合/粘连（-bs、-w80、-sw 40）、旧式数字选项（-5、-52）、长选项唯一
 * 前缀与 --name=value、getopt 置换、--、缺值/非法值/未知选项；TAB/BS/CR 的显示列与
 * -b 字节列；-s 在空格/TAB 处折行及跨读块空白；每个文件重置并冲出残留缓冲、多个 -
 * 共用 stdin 位置；空行/无末尾换行/长行/动态宽度（5000 列，超过旧 4096 上限）；
 * NUL/高位字节/UTF-8 原样；缺文件/目录读取失败/后续文件继续；帮助、版本与退出码。
 *
 * 这不是客机运行：验证的是按 Plan 标志真实编译出的 ZCP3 代码在宿主桩上的行为，
 * 不声称验证内核装载、动态库、真实设备或终端区域设置。getopt 的选项诊断文字随
 * GNU 构建/平台变化（Git Bash 与 glibc 的措辞不同），这一层在 GNU 使用 Git Bash
 * 措辞时逐字节比较，否则只比较退出码、空 stdout 与 Try 提示；非法宽度诊断、帮助/
 * 版本正文（GNU 8.32 时）仍逐字节比较。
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

const target = guestTargets(repo).find((item) => item.id === "bin/fold");
assert.ok(target, "Plan.mjs 里必须有 bin/fold");

const workRoot = path.join(repo, "dev", "tmp");
fs.mkdirSync(workRoot, { recursive: true });
const work = fs.mkdtempSync(path.join(workRoot, "fold-gnu-"));
try {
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

  /* 1. 按任务要求用 Plan 的 sources/flags 编译原 fold.obr；另确认旧后端仍可编译。 */
  compile(target.sources, target.flags, path.join(work, "fold-plan.bin"), "Plan flags 原文件");
  compile(target.sources, [...target.flags, "--legacy"], path.join(work, "fold-legacy.bin"), "--legacy 原文件");

  /* 2. 只替换 OS 边界，保留 fold.obr 全部解析/折行逻辑。 */
  const foldSource = path.join(repo, "ZerOS-PRO/Resource/Bin/fold.obr");
  let source = fs.readFileSync(foldSource, "utf8");
  source = source
    .split("\n")
    .filter((line) => line.trim() !== "#DYN")
    .filter((line) => !/^import obr\.(sys\.print|sys\.oct|proc\.proc|proc\.exit);/.test(line.trim()))
    .join("\n");

  /* 宿主窗口布局（都相对 home）。地址在宿主里按字节走；客程序自己的八位组区按隔 8 位
     访问，桩在搬运时同样用隔 8 步长，和 cut/comm 测试口径一致。
     窗口 32 MiB：输出 2 MiB、错误 1 MiB、stdin 1 MiB、四个文件各 1 MiB、堆 21 MiB。 */
  const HOME = 0x2000000;
  const WINDOW_BYTES = 32 * 1024 * 1024;
  const ARGS_BASE = 0x80000;
  const CELL_EXIT = 0x1000;
  const CELL_OUT_USED = 0x1008;
  const CELL_ERR_USED = 0x1010;
  const CELL_STDIN_LEN = 0x1018;
  const CELL_A_LEN = 0x1020;
  const CELL_B_LEN = 0x1028;
  const CELL_C_LEN = 0x1030;
  const CELL_D_LEN = 0x1038;
  const CELL_HEAP = 0x1040;
  const OUT_BASE = 0x100000;
  const OUT_CAP = 0x200000;
  const ERR_BASE = 0x300000;
  const ERR_CAP = 0x100000;
  const STDIN_BASE = 0x400000;
  const DATA_CAP = 0x100000;
  const FILE_A_BASE = 0x500000;
  const FILE_B_BASE = 0x600000;
  const FILE_C_BASE = 0x700000;
  const FILE_D_BASE = 0x800000;
  const HEAP_START = 0xa00000;
  const HEAP_LIMIT = 0x1f00000;

  const stubs = `
import memory;

deRfun stubU8(long addr): long {
  long value = memory::loadOctet(addr);
  if (value < 0L) { value = value + 256L; }
  return value;
}

deRfun obr::oct::get(long addr): long {
  return stubU8(addr);
}

deRfun obr::oct::put(long addr, long index, long value): void {
  memory::storeOctet(value % 256L, addr + index * 8L);
}

deRfun obr::oct::copy(long from, long to, long count): void {
  long index = 0L;
  while (index < count) {
    memory::storeOctet(stubU8(from + index * 8L), to + index * 8L);
    index = index + 1L;
  }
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
  return 4096L;
}

deRfun obr::proc::slot(long home, long offset): long {
  return memory::load64(home + offset);
}

deRfun stubPathIs(string name): long {
  long at = obr::proc::path(${HOME}L);
  long n = memory::load64(at);
  if (n != (long)length(name)) { return 0L; }
  long index = 0L;
  while (index < n) {
    long value = memory::loadOctet(at + 64L + index * 8L);
    if (value < 0L) { value = value + 256L; }
    if (value != (long)name[(int)index]) { return 0L; }
    index = index + 1L;
  }
  return 1L;
}

/* 支持 a/b/c/d 四个普通文件和 dir（打开成功、读取按 Is a directory 失败）。 */
deRfun obr::proc::open(long home, long flags): long {
  long fd = -1L;
  if (stubPathIs("a")) { fd = 3L; }
  else if (stubPathIs("b")) { fd = 4L; }
  else if (stubPathIs("c")) { fd = 5L; }
  else if (stubPathIs("d")) { fd = 6L; }
  else if (stubPathIs("dir")) { fd = 7L; }
  if (fd < 0L) { return -2L; }
  memory::store64(fd, home + 192L);
  return 0L;
}

deRfun stubSource(long fd, long* src, long* total): void {
  if (fd == 0L) {
    *src = ${HOME + STDIN_BASE}L;
    *total = memory::load64(${HOME + CELL_STDIN_LEN}L);
  } else if (fd == 3L) {
    *src = ${HOME + FILE_A_BASE}L;
    *total = memory::load64(${HOME + CELL_A_LEN}L);
  } else if (fd == 4L) {
    *src = ${HOME + FILE_B_BASE}L;
    *total = memory::load64(${HOME + CELL_B_LEN}L);
  } else if (fd == 5L) {
    *src = ${HOME + FILE_C_BASE}L;
    *total = memory::load64(${HOME + CELL_C_LEN}L);
  } else if (fd == 6L) {
    *src = ${HOME + FILE_D_BASE}L;
    *total = memory::load64(${HOME + CELL_D_LEN}L);
  } else {
    *src = 0L;
    *total = 0L;
  }
}

deRfun obr::proc::readInto(long home, long fd, long offset, long address, long count): long {
  if (fd == 7L) { return -21L; }
  long src = 0L;
  long total = 0L;
  stubSource(fd, &src, &total);
  long avail = total - offset;
  if (avail < 0L) { avail = 0L; }
  long n = count;
  if (n > avail) { n = avail; }
  long i = 0L;
  while (i < n) {
    memory::storeOctet(stubU8(src + offset + i), address + i * 8L);
    i = i + 1L;
  }
  memory::store64(n, home + 320L);
  return 0L;
}

/* 只向后长的堆；释放是空操作，测试运行的几何增长总量远小于窗口。 */
deRfun obr::proc::alloc(long home, long size): long {
  long next = memory::load64(${HOME + CELL_HEAP}L);
  long at = next + 7L;
  at = at - (at % 8L);
  if (size < 0L) { return 0L; }
  if (at + size > ${HOME + HEAP_LIMIT}L) { return 0L; }
  memory::store64(at + size, ${HOME + CELL_HEAP}L);
  return at;
}

deRfun obr::proc::free(long home, long block, long size): long {
  return 0L;
}

deRfun obr::proc::close(long home, long fd): long {
  return 0L;
}

/* 标准错误走 proc::write；标准输出由 print 桩收集。 */
deRfun obr::proc::write(long home, long fd, long offset, long count): long {
  if (fd == 2L) {
    long used = memory::load64(${HOME + CELL_ERR_USED}L);
    long src = obr::proc::bytes(home);
    long i = 0L;
    while (i < count && used < ${ERR_CAP}L) {
      memory::storeOctet(stubU8(src + i * 8L), ${HOME + ERR_BASE}L + used);
      used = used + 1L;
      i = i + 1L;
    }
    memory::store64(used, ${HOME + CELL_ERR_USED}L);
  }
  return 0L;
}

deRfun obr::print::flush(long home): long {
  return 0L;
}

deRfun obr::print::byte(long home, long octet): long {
  long used = memory::load64(${HOME + CELL_OUT_USED}L);
  if (used >= ${OUT_CAP}L) { return 1L; }
  long value = octet;
  if (value < 0L) { value = value + 256L; }
  memory::storeOctet(value % 256L, ${HOME + OUT_BASE}L + used);
  memory::store64(used + 1L, ${HOME + CELL_OUT_USED}L);
  return 0L;
}

deRfun obr::print::out(long home, long from, long count): long {
  long used = memory::load64(${HOME + CELL_OUT_USED}L);
  if (count < 0L || used + count > ${OUT_CAP}L) { return 1L; }
  long i = 0L;
  while (i < count) {
    memory::storeOctet(stubU8(from + i * 8L), ${HOME + OUT_BASE}L + used + i);
    i = i + 1L;
  }
  memory::store64(used + count, ${HOME + CELL_OUT_USED}L);
  return 0L;
}

deRfun obr::print::text(long home, string text): long {
  long count = (long)length(text);
  long i = 0L;
  while (i < count) {
    if (obr::print::byte(home, (long)text[(int)i]) != 0L) { return 1L; }
    i = i + 1L;
  }
  return 0L;
}

deRfun obr::exit::once(long code): long {
  memory::store64(code, ${HOME + CELL_EXIT}L);
  return 0L;
}
`;
  const hostSource = path.join(work, "fold-host.obr");
  fs.writeFileSync(hostSource, source + "\n" + stubs);
  compile(
    [hostSource, path.join(repo, "Compiler/ObrCompiler/lib/obr/text/text.obr")],
    target.flags,
    path.join(work, "fold-host.bin"),
    "主机变体",
  );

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
      sourcefile: "fold-gnu-entry.ts",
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
  const hostBytes = fs.readFileSync(path.join(work, "fold-host.bin"));
  function runHost(args, options = {}) {
    const stdin = options.stdin ?? Buffer.alloc(0);
    const files = options.files ?? {};
    const names = ["a", "b", "c", "d"];
    const fileBuffers = names.map((name) => files[name] ?? Buffer.alloc(0));
    const argv = ["fold", ...args];
    const window = new Uint8Array(WINDOW_BYTES);
    const view = new DataView(window.buffer);

    /* 参数块：main(array[string] args) 的序言按这个布局读。 */
    const argView = new DataView(window.buffer, ARGS_BASE, 16384);
    argView.setBigUint64(0, BigInt(argv.length), true);
    let textOffset = 0;
    for (let index = 0; index < argv.length; index += 1) {
      const bytes = Buffer.from(argv[index], "utf8");
      assert.ok(index < 128, "参数个数不能超过 128");
      argView.setBigUint64(32 + index * 8, BigInt(bytes.length), true);
      assert.ok(textOffset + bytes.length <= 8192, "参数字节总数不能超过参数块");
      window.set(bytes, ARGS_BASE + 2080 + textOffset);
      textOffset += bytes.length;
    }

    view.setBigUint64(CELL_EXIT, 0n, true);
    view.setBigUint64(CELL_OUT_USED, 0n, true);
    view.setBigUint64(CELL_ERR_USED, 0n, true);
    view.setBigUint64(CELL_STDIN_LEN, BigInt(stdin.length), true);
    view.setBigUint64(CELL_A_LEN, BigInt(fileBuffers[0].length), true);
    view.setBigUint64(CELL_B_LEN, BigInt(fileBuffers[1].length), true);
    view.setBigUint64(CELL_C_LEN, BigInt(fileBuffers[2].length), true);
    view.setBigUint64(CELL_D_LEN, BigInt(fileBuffers[3].length), true);
    view.setBigUint64(CELL_HEAP, BigInt(HOME + HEAP_START), true);
    assert.ok(stdin.length <= DATA_CAP, "stdin 夹具过长");
    for (const buffer of fileBuffers) {
      assert.ok(buffer.length <= DATA_CAP, "文件夹具过长");
    }
    window.set(stdin, STDIN_BASE);
    window.set(fileBuffers[0], FILE_A_BASE);
    window.set(fileBuffers[1], FILE_B_BASE);
    window.set(fileBuffers[2], FILE_C_BASE);
    window.set(fileBuffers[3], FILE_D_BASE);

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
          label: "fold:home",
        },
      ],
    });
    const installed = runtime.loadExecutable(hostBytes, { role: "exec" });
    const outcome = installed.core.runSlice(2_000_000_000);
    assert.equal(outcome.kind, "halt", `宿主执行停机异常：${outcome.kind}`);

    const status = Number(view.getBigUint64(CELL_EXIT, true));
    const outLength = Number(view.getBigUint64(CELL_OUT_USED, true));
    const errLength = Number(view.getBigUint64(CELL_ERR_USED, true));
    assert.ok(outLength <= OUT_CAP && errLength <= ERR_CAP, "宿主输出超出测试窗口");
    return {
      stdout: Buffer.from(window.subarray(OUT_BASE, OUT_BASE + outLength)),
      stderr: Buffer.from(window.subarray(ERR_BASE, ERR_BASE + errLength)),
      status,
    };
  }

  /* 4. GNU 对照。Linux 用 /usr/bin/fold；Windows 从 ProgramFiles 推导 Git Bash。 */
  function resolveGnuFold() {
    const env = { ...process.env, LC_ALL: "C", LANG: "C" };
    const looksGnu = (text) => typeof text === "string" && text.includes("fold (GNU coreutils)");
    const wrap = (run, version) => {
      const match = /fold \(GNU coreutils\)\s+(\d+\.\d+(?:\.\d+)?)/.exec(version);
      return { run, version, majorMinor: match ? match[1] : "" };
    };
    if (process.platform !== "win32") {
      if (!fs.existsSync("/usr/bin/fold")) return null;
      const probe = spawnSync("/usr/bin/fold", ["--version"], { encoding: "utf8", env });
      if (probe.status !== 0 || !looksGnu(probe.stdout)) return null;
      return wrap(
        (args, input, cwd) =>
          spawnSync("/usr/bin/fold", args, {
            argv0: "fold",
            cwd,
            env,
            input,
            encoding: null,
            maxBuffer: 64 * 1024 * 1024,
            timeout: 20000,
          }),
        probe.stdout,
      );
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
      const probe = spawnSync(bash, ["-c", "LC_ALL=C /usr/bin/fold --version"], {
        encoding: "utf8",
        env,
        timeout: 20000,
      });
      if (probe.status !== 0 || !looksGnu(probe.stdout)) continue;
      return wrap(
        (args, input, cwd) =>
          spawnSync(bash, ["-c", 'exec -a fold /usr/bin/fold "$@"', "fold", ...args], {
            cwd,
            env,
            input,
            encoding: null,
            maxBuffer: 64 * 1024 * 1024,
            timeout: 20000,
          }),
        probe.stdout,
      );
    }
    return null;
  }
  const gnu = resolveGnuFold();

  const B = (text) => Buffer.from(text, "latin1");
  const longA = (count) => B("a".repeat(count));
  const cat = (...parts) => Buffer.concat(parts.map((part) => (Buffer.isBuffer(part) ? part : B(part))));
  const cases = [];
  const add = (name, args, stdin = Buffer.alloc(0), files = {}, extra = {}) => {
    cases.push({ name, args, stdin, files, ...extra });
  };

  /* 默认宽度、空行、无末尾换行、普通行。 */
  add("default-80-exact", ["-w", "80"], cat(longA(80), B("\n")));
  add("default-80-over", [], cat(longA(81), B("\n")));
  add("empty-input", [], B(""));
  add("empty-lines", [], B("\n\n"));
  add("no-final-newline", ["-w4"], B("abcdef"));
  add("blank-line-and-text", ["-w2"], B("\nabc\n"));
  add("short-lines-untouched", ["-w20"], B("abc\ndef\n"));
  add("no-fold-80-default", [], cat(longA(79), B("\n")));

  /* -b 与显示列：TAB 8 列、BS 退格、CR 重置；-b 时都只算 1。 */
  add("tab-w7", ["-w7"], B("a\tb\n"));
  add("tab-w8", ["-w8"], B("a\tb\n"));
  add("tab-w9", ["-w9"], B("a\tb\n"));
  add("tab-leading-w8", ["-w8"], B("\tb"));
  add("tab-only-w1", ["-w1"], B("\t\n"));
  add("bytes-tab-w2", ["-b", "-w2"], B("a\tb\n"));
  add("bs-column-w3", ["-w3"], B("ab\bcd\n"));
  add("bs-column-w2-sequence", ["-w2"], B("abc\b\b\bx\n"));
  add("bs-at-zero", ["-w2"], B("\babc"));
  add("bytes-bs-w3", ["-b", "-w3"], B("ab\bcd\n"));
  add("cr-column-w2", ["-w2"], B("ab\rcd\n"));
  add("bytes-cr-w2", ["-b", "-w2"], B("ab\rcd\n"));

  /* -s 空白折行、无空白硬切、TAB 也是空白、跨读块保留空白。 */
  add("spaces-break", ["-s", "-w4"], B("ab cdef\n"));
  add("hard-cut-no-space", ["-w4"], B("ab cdef\n"));
  add("spaces-no-blank-hard-cut", ["-s", "-w3"], B("abcdefgh\n"));
  add("spaces-multiple-blanks", ["-s", "-w4"], B("ab   cdef\n"));
  add("spaces-leading-blanks", ["-s", "-w3"], B("   abcdef\n"));
  add("spaces-trailing-blanks", ["-s", "-w3"], B("abc  \n"));
  add("spaces-tab-w8", ["-s", "-w8"], B("a\tb\n"));
  add("spaces-tab-w1", ["-s", "-w1"], B("a\tb\n"));
  add("bytes-spaces-tab", ["-b", "-s", "-w3"], B("a\tbcd\n"));
  add("spaces-wide-gap", ["-s", "-w4"], B("abc defg\n"));
  add(
    "spaces-blank-across-read-block",
    ["-s", "-w5000"],
    cat(longA(4090), B(" "), B("b".repeat(1000)), B("\n")),
  );

  /* 长行与动态宽度：超过旧 4096 列/4096 字节固定缓冲，并跨多个 4096 读块。 */
  add("wide-5000-over", ["-w", "5000"], cat(longA(6000), B("\n")));
  add("wide-5000-exact", ["-w5000"], cat(longA(5000), B("\n")));
  add("long-unbroken-default", ["-w80"], cat(longA(9000), B("\n")));
  add("long-held-line-9000", ["-w10000"], cat(longA(9000), B("\n")));
  add("wide-100000-no-fold", ["-w100000"], cat(longA(7000), B("\n")));
  add("long-tail-without-newline", ["-w5000"], longA(5001));

  /* 多个文件、标准输入、重复操作数、打开/读取失败及继续。 */
  add("multiple-files-reset", ["-w4", "a", "b"], Buffer.alloc(0), {
    a: B("abcde"),
    b: B("fghi"),
  });
  add("multiple-files-newlines", ["-w4", "a", "b"], Buffer.alloc(0), {
    a: B("abc\ndef\n"),
    b: B("ghi\njkl\n"),
  });
  add("same-file-twice", ["-w2", "a", "a"], Buffer.alloc(0), { a: B("abc") });
  add("file-then-stdin", ["-w2", "a", "-"], B("abc"), { a: B("xy") });
  add("stdin-then-file-then-stdin", ["-w2", "-", "a", "-"], B("abc"), { a: B("xy") });
  add("two-stdin-operands", ["-w2", "-", "-"], B("abc"));
  add("empty-file", ["-w2", "a"], Buffer.alloc(0), { a: B("") });
  add("missing-file", ["-w2", "missing"], B("zzz\n"), {}, { kind: "file-error" });
  add("missing-then-file", ["-w2", "missing", "a"], Buffer.alloc(0), { a: B("abcde") }, { kind: "file-error" });
  add("file-then-missing", ["-w2", "a", "missing"], Buffer.alloc(0), { a: B("abcde") }, { kind: "file-error" });
  add("missing-with-space", ["-w2", "no such", "a"], Buffer.alloc(0), { a: B("abcde") }, { kind: "file-error" });
  add("directory-read-error", ["-w2", "dir"], Buffer.alloc(0), {}, { kind: "file-error" });
  add("directory-then-file", ["-w2", "dir", "a"], Buffer.alloc(0), { a: B("abcde") }, { kind: "file-error" });
  add("four-files", ["-w2", "a", "b", "c", "d"], Buffer.alloc(0), {
    a: B("abc"),
    b: B("def"),
    c: B("ghi"),
    d: B("jkl"),
  });

  /* 选项组合/粘连、长选项、唯一前缀、置换、--。 */
  add("short-combined-bs", ["-bs", "-w3"], B("a\tbcd\n"));
  add("short-attached-w", ["-w4"], B("abcdef\n"));
  add("short-sw", ["-sw", "3"], B("ab cdef\n"));
  add("short-bw", ["-bw80"], cat(longA(81), B("\n")));
  add("short-sw40", ["-sw40"], B("x".repeat(45) + "\n"));
  add("short-attached-bad-suffix", ["-w80s"], B("abcdef\n"), Buffer.alloc(0), {
    kind: "width-error",
  });
  add("short-attached-bad-eq", ["-w=3"], B("abcdef\n"), Buffer.alloc(0), {
    kind: "width-error",
  });
  add("short-w-next-is-option", ["-w", "--help"], B("abcdef\n"), Buffer.alloc(0), {
    kind: "width-error",
  });
  add("repeated-width-last-wins", ["-w2", "-w4"], B("abcdef"));
  add("digits-w5", ["-5"], B("abcdef\n"));
  add("digits-w52", ["-52"], B("abcdef\n"));
  add("digits-w05", ["-05"], B("abcdef\n"));
  add("digits-after-b", ["-b5"], B("abcdef\n"));
  add("digits-before-w", ["-w3", "-5"], B("abcdef\n"));
  add("digits-bad-sticky", ["-5w3"], B("abcdef\n"), Buffer.alloc(0), { kind: "width-error" });
  add("long-bytes-spaces-width", ["--bytes", "--spaces", "--width=3"], B("a\tbcd\n"));
  add("long-width-space", ["--width", "4"], B("abcdef\n"));
  add("long-width-attached", ["--width=4"], B("abcdef\n"));
  add("long-abbrev-b-s-w", ["--b", "--s", "--w", "3"], B("a\tbcd\n"));
  add("long-abbrev-wi-attached", ["--wi=4"], B("abcdef\n"));
  add("long-abbrev-wid-space", ["--wid", "4"], B("abcdef\n"));
  add("permutation-file-option", ["a", "-w2"], Buffer.alloc(0), { a: B("abcdef\n") });
  add("permutation-option-file-option", ["-w2", "a", "-b"], Buffer.alloc(0), { a: B("abcdef\n") });
  add("permutation-s-after-file", ["a", "-w4", "-s"], Buffer.alloc(0), { a: B("ab cdef\n") });
  add("double-dash-file", ["-w2", "--", "a"], Buffer.alloc(0), { a: B("abcdef\n") });
  add("double-dash-stdin", ["-w2", "--", "-"], B("abc"));
  add("double-dash-option-looking-file", ["-w2", "--", "-b"], Buffer.alloc(0), {}, { kind: "file-error" });
  add("double-dash-help-looking-file", ["-w2", "--", "--help"], Buffer.alloc(0), {}, { kind: "file-error" });
  add("double-dash-only", ["-w2", "--"], B("abc"));

  /* 宽度解析边界与非法值（GNU invalid number of columns 逐字节比较）。 */
  add("width-one", ["-w1"], B("abc\n"));
  add("width-zero", ["-w0"], B("abc\n"), Buffer.alloc(0), { kind: "width-error" });
  add("width-zeros", ["-w", "000"], B("abc\n"), Buffer.alloc(0), { kind: "width-error" });
  add("width-negative", ["-w-1"], B("abc\n"), Buffer.alloc(0), { kind: "width-error" });
  add("width-negative-zero", ["-w", "-0"], B("abc\n"), Buffer.alloc(0), { kind: "width-error" });
  add("width-plus-zero", ["-w", "+0"], B("abc\n"), Buffer.alloc(0), { kind: "width-error" });
  add("width-plus-two", ["-w", "+2"], B("abcdef\n"));
  add("width-leading-zeros-decimal", ["-w", "010"], B("abcdefghijk\n"));
  add("width-09-decimal", ["-w", "09"], B("abcdefghij\n"));
  add("width-leading-space", ["-w", " 2"], B("abcdef\n"));
  add("width-trailing-space", ["-w", "2 "], B("abcdef\n"), Buffer.alloc(0), {
    kind: "width-error",
  });
  add("width-empty", ["--width="], B("abcdef\n"), Buffer.alloc(0), { kind: "width-error" });
  add("width-alpha", ["-wabc"], B("abcdef\n"), Buffer.alloc(0), { kind: "width-error" });
  add("width-blank", ["-w", " "], B("abcdef\n"), Buffer.alloc(0), { kind: "width-error" });
  add("width-exponent", ["-w", "1e3"], B("abcdef\n"), Buffer.alloc(0), {
    kind: "width-error",
  });
  add("width-hex", ["-w", "0x10"], B("abcdef\n"), Buffer.alloc(0), {
    kind: "width-error",
  });
  add("width-max-valid", ["-w", "18446744073709551606"], B("abcdef\n"));
  add("width-huge-signed", ["-w", "9223372036854775808"], B("abcdef\n"));
  add("width-overflow-1", ["-w", "18446744073709551607"], B("abcdef\n"), Buffer.alloc(0), {
    kind: "width-error",
  });
  add("width-overflow-2", ["-w", "18446744073709551616"], B("abcdef\n"), Buffer.alloc(0), {
    kind: "width-error",
  });
  add("width-overflow-3", ["-w", "99999999999999999999"], B("abcdef\n"), Buffer.alloc(0), {
    kind: "width-error",
  });

  /* 任意字节：NUL、孤立高位字节、非法 UTF-8、多字节 UTF-8 都按八位组处理。 */
  add(
    "raw-bytes-column",
    ["-w3"],
    Buffer.from([0x00, 0x01, 0x09, 0x0a, 0x0d, 0x7f, 0x80, 0xff, 0xc3, 0xa9, 0x0a]),
  );
  add(
    "raw-bytes-byte-mode",
    ["-b", "-w3"],
    Buffer.from([0x00, 0x01, 0x09, 0x0a, 0x0d, 0x7f, 0x80, 0xff, 0xc3, 0xa9, 0x0a]),
  );
  add("utf8-split-by-columns", ["-w2"], Buffer.from("\u00e9\u00e9\n", "utf8"));
  add("utf8-raw-preserve", ["-w80"], Buffer.from("caf\u00e9 \u4e2d\u6587\n", "utf8"));

  /* getopt 层错误：Git Bash GNU 措辞可逐字节比对时再比，glibc 措辞只比较语义。 */
  const getoptErrorCases = [];
  const addOptError = (name, args) => {
    getoptErrorCases.push({ name, args, stdin: B("abc\n"), files: {}, kind: "getopt-error" });
  };
  addOptError("short-unknown", ["-x"]);
  addOptError("short-h-is-not-an-option", ["-h"]);
  addOptError("short-unknown-in-combo", ["-bx"]);
  addOptError("short-unknown-equals", ["-b=x"]);
  addOptError("short-missing-value", ["-w"]);
  addOptError("short-combo-missing-value", ["-bw"]);
  addOptError("long-missing-value", ["--width"]);
  addOptError("long-abbrev-missing-value", ["--wid"]);
  addOptError("long-unknown", ["--bad"]);
  addOptError("long-unknown-with-value", ["--bad=x"]);
  addOptError("long-noarg-with-value-bytes", ["--bytes=1"]);
  addOptError("long-noarg-with-value-help", ["--help=x"]);
  addOptError("long-empty-name-ambiguous", ["--=x"]);
  addOptError("triple-dash-unknown", ["---help"]);

  /* 帮助/版本：--help/--h/--he 与 --version/--v/--ver；选项顺序也有意义。 */
  const helpCases = [];
  const addHelp = (name, args, files = {}) => {
    helpCases.push({ name, args, stdin: Buffer.alloc(0), files, kind: "help" });
  };
  addHelp("help-long", ["--help"]);
  addHelp("help-prefix-h", ["--h"]);
  addHelp("help-prefix-he", ["--he"]);
  addHelp("help-before-bad-option", ["--help", "--bad"]);
  addHelp("help-before-bad-width", ["--help", "-w0"]);
  addHelp("help-after-operand", ["a", "--help"], { a: B("abcdef\n") });
  addHelp("version-long", ["--version"]);
  addHelp("version-prefix-v", ["--v"]);
  addHelp("version-prefix-ver", ["--ver"]);
  addHelp("version-before-bad-option", ["--version", "-x"]);

  /* 不依赖 GNU 的自检：即使找不到 GNU fold，也要证明编译产物真的执行了。 */
  const smoke = [
    { args: ["-w4"], stdin: B("abcdef\n"), stdout: B("abcd\nef\n"), status: 0 },
    {
      args: ["-b", "-w2"],
      stdin: B("a\tb\n"),
      stdout: B("a\t\nb\n"),
      status: 0,
    },
    {
      args: ["-s", "-w3"],
      stdin: B("ab cd\n"),
      stdout: B("ab \ncd\n"),
      status: 0,
    },
    {
      args: ["-w5000"],
      stdin: cat(longA(5001), B("\n")),
      stdout: cat(longA(5000), B("\na\n")),
      status: 0,
    },
    {
      args: ["-w4", "a", "b"],
      stdin: Buffer.alloc(0),
      files: { a: B("abcde"), b: B("fghi") },
      stdout: B("abcd\nefghi"),
      status: 0,
    },
    {
      args: ["-w2", "-", "-"],
      stdin: B("abc"),
      stdout: B("ab\nc"),
      status: 0,
    },
    {
      args: ["-w2", "missing", "a"],
      stdin: Buffer.alloc(0),
      files: { a: B("abcde") },
      stdout: B("ab\ncd\ne"),
      stderr: B("fold: missing: No such file or directory\n"),
      status: 1,
    },
    {
      args: ["-w2", "a", "-b"],
      stdin: Buffer.alloc(0),
      files: { a: B("abcdef\n") },
      stdout: B("ab\ncd\nef\n"),
      stderr: Buffer.alloc(0),
      status: 0,
    },
  ];
  for (const item of smoke) {
    const actual = runHost(item.args, { stdin: item.stdin, files: item.files });
    const label = `自检 fold ${JSON.stringify(item.args)}`;
    assert.equal(actual.status, item.status, `${label} 退出码不同`);
    assert.deepEqual(actual.stdout, item.stdout, `${label} stdout 不同`);
    assert.deepEqual(actual.stderr, item.stderr ?? Buffer.alloc(0), `${label} stderr 不同`);
  }

  const helpRun = runHost(["--help"]);
  assert.equal(helpRun.status, 0, "fold --help 应退出 0");
  assert.equal(helpRun.stderr.length, 0, "fold --help 不应写标准错误");
  const helpText = helpRun.stdout.toString("utf8");
  for (const needle of [
    "Usage: fold [OPTION]... [FILE]...",
    "  -b, --bytes",
    "  -s, --spaces",
    "  -w, --width=WIDTH",
    "      --help",
    "      --version",
  ]) {
    assert.ok(helpText.includes(needle), `fold --help 缺少 ${needle}`);
  }
  const versionRun = runHost(["--version"]);
  assert.equal(versionRun.status, 0, "fold --version 应退出 0");
  assert.equal(versionRun.stderr.length, 0, "fold --version 不应写标准错误");
  assert.match(versionRun.stdout.toString("utf8"), /^fold \(GNU coreutils\) 8\.32\n/);

  if (gnu === null) {
    console.log(
      `fold-gnu: Plan 编译与宿主执行通过；未找到 GNU fold，跳过 ${cases.length + getoptErrorCases.length + helpCases.length} 个对照用例（已跑 ${smoke.length} 个自检）`,
    );
  } else {
    /* 5. GNU 对照：临时目录里准备文件，stdout/stderr 原始字节与退出码逐项比较。 */
    const gnuDir = path.join(work, "gnu-cwd");
    fs.mkdirSync(gnuDir);
    fs.mkdirSync(path.join(gnuDir, "dir"));
    function runGnu(item) {
      for (const name of ["a", "b", "c", "d"]) {
        const full = path.join(gnuDir, name);
        if (item.files && item.files[name] !== undefined) {
          fs.writeFileSync(full, item.files[name]);
        } else {
          fs.rmSync(full, { force: true });
        }
      }
      const result = gnu.run(item.args, item.stdin, gnuDir);
      assert.equal(result.error, undefined, `运行 GNU fold 失败：${result.error}`);
      return {
        stdout: Buffer.from(result.stdout ?? []),
        stderr: Buffer.from(result.stderr ?? []),
        status: result.status,
      };
    }
    function labelOf(item) {
      return `fold ${JSON.stringify(item.args)} (${item.name})`;
    }
    function compareStdoutStatus(item, expected, actual) {
      const label = labelOf(item);
      assert.equal(actual.status, expected.status, `${label} 退出码不同`);
      assert.deepEqual(
        actual.stdout,
        expected.stdout,
        `${label} stdout 不同：${actual.stdout.toString("hex")} != ${expected.stdout.toString("hex")}`,
      );
    }

    /* 探测 GNU 的 getopt 诊断风格：Git Bash 是 unknown option -- x，glibc 是 invalid option -- 'x'。 */
    const styleProbe = runGnu({ args: ["-x"], stdin: Buffer.alloc(0), files: {} });
    const gitBashStyle = styleProbe.stderr.toString("utf8").includes("unknown option -- x");

    let checked = 0;
    for (const item of cases) {
      const expected = runGnu(item);
      const actual = runHost(item.args, { stdin: item.stdin, files: item.files });
      compareStdoutStatus(item, expected, actual);
      if (item.kind === "width-error" || item.kind === "file-error") {
        assert.deepEqual(actual.stderr, expected.stderr, `${labelOf(item)} stderr 不同`);
      } else {
        assert.equal(actual.stderr.length, 0, `${labelOf(item)} 不应写标准错误`);
      }
      checked += 1;
    }
    for (const item of getoptErrorCases) {
      const expected = runGnu(item);
      const actual = runHost(item.args, { stdin: item.stdin, files: item.files });
      compareStdoutStatus(item, expected, actual);
      assert.equal(actual.status, 1, `${labelOf(item)} 退出码应为 1`);
      assert.equal(actual.stdout.length, 0, `${labelOf(item)} 不应写 stdout`);
      assert.ok(
        actual.stderr.toString("utf8").includes("Try 'fold --help' for more information."),
        `${labelOf(item)} 应写 Try 提示`,
      );
      assert.ok(
        expected.stderr.toString("utf8").includes("Try 'fold --help' for more information."),
        `GNU ${labelOf(item)} 的 Try 提示缺失`,
      );
      if (gitBashStyle) {
        assert.deepEqual(actual.stderr, expected.stderr, `${labelOf(item)} stderr 不同`);
      } else {
        /* glibc 与 Git Bash 的 getopt 措辞不同；这里只核对两边都有诊断，语义已由退出码/Try 覆盖。 */
        assert.ok(actual.stderr.length > 0 && expected.stderr.length > 0, `${labelOf(item)} 两边都应报选项错误`);
      }
      checked += 1;
    }
    for (const item of helpCases) {
      const expected = runGnu(item);
      const actual = runHost(item.args, { stdin: item.stdin, files: item.files });
      compareStdoutStatus(item, expected, actual);
      assert.equal(actual.status, 0, `${labelOf(item)} 退出码应为 0`);
      assert.equal(actual.stderr.length, 0, `${labelOf(item)} 不应写标准错误`);
      if (gnu.majorMinor === "8.32") {
        assert.deepEqual(actual.stdout, expected.stdout, `${labelOf(item)} stdout 不同`);
      } else if (item.name.startsWith("version")) {
        assert.match(actual.stdout.toString("utf8"), /^fold \(GNU coreutils\) /, `${labelOf(item)} 版本行`);
      } else {
        assert.ok(actual.stdout.toString("utf8").includes("Usage: fold"), `${labelOf(item)} 用法行`);
      }
      checked += 1;
    }

    console.log(
      `fold-gnu: Plan 编译、宿主执行与 ${checked} 个 GNU 对照用例通过（GNU ${gnu.majorMinor}，getopt 诊断风格 ${gitBashStyle ? "Git Bash" : "glibc"}）`,
    );
  }
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
