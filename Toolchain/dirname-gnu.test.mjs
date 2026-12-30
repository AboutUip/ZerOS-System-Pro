/**
 * dirname.obr 的 GNU 对照回归（只针对本任务）。
 * 1. 用 Toolchain/Build/Plan.mjs 取 bin/dirname 的 sources/flags，真编译原文件；
 *    另加 --legacy 再编一次。文件头注释不作规格，以 GNU coreutils 8.32 实测为准。
 * 2. 把 dirname.obr 复制成只替换 OS 边界的宿主变体：去掉 #DYN 与
 *    proc.exit/proc.proc/sys.print/env.env 的导入，补 memory 桩实现；
 *    HOME=0x2000000，参数块与 comm 相同，stdout/stderr 写到窗口缓冲，退出码读 r0。
 *    env 桩把 POSIXLY_CORRECT 的存在与值从窗口环境槽交给 obr::env::get。
 *    再经 Zcp3Core/ZbinRuntime 真执行编出的 ZCP3 机器码。
 *    每个用例各建一份 mkdtemp 沙箱；宿主在执行期间把进程 cwd 切到该沙箱
 *    （dirname 不访问文件系统，沙箱故意保持空，执行后断言没有新增文件）。
 * 3. GNU 参考：Linux 用 /usr/bin/dirname；Windows 从 process.env.ProgramFiles
 *    推导 Git Bash，用 NUL 分隔参数文件经 bash 调用，再 exec -a 设定 argv[0]，
 *    LC_ALL=C、LANG=C。缺 POSIXLY_CORRECT 时从环境里删掉；用例给空串时保留空值。
 * 4. 找不到 GNU dirname 8.32 时明确跳过对照，只跑宿主专项并打印跳过数。
 *    选项诊断文案由 libc/gnulib 决定：Git Bash 的 gnulib 与 Linux glibc 不同，
 *    这里实现与测试都按 Git Bash 文案；Linux 上只对选项错放宽为「错误存在」。
 *    测试全程在 os.tmpdir() 下的 mkdtemp 目录与各用例沙箱里，退出时清理。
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

const target = guestTargets(repo).find((item) => item.id === "bin/dirname");
assert.ok(target, "Plan.mjs 里必须有 bin/dirname");
const dirnameSource = path.join(repo, "ZerOS-PRO/Resource/Bin/dirname.obr");

fs.mkdirSync(path.join(repo, "dev", "tmp"), { recursive: true });
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "dirname-gnu-"));
process.on("exit", () => {
  try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* 退出阶段尽力而为 */ }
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

/* 1. Plan flags 真编译；旧后端只要求能编。 */
compile(target.sources, target.flags, path.join(work, "dirname-plan.bin"), "Plan flags 原文件");
compile(target.sources, [...target.flags, "--legacy"], path.join(work, "dirname-legacy.bin"), "--legacy 原文件");

/* 2. 生成只替换 OS 边界的宿主变体。 */
let source = fs.readFileSync(dirnameSource, "utf8");
const beforeStrip = source;
source = source
  .split("\n")
  .filter((line) => line.trim() !== "#DYN")
  .filter((line) => !/^import obr\.(env\.env|proc\.(exit|proc)|sys\.print);/.test(line.trim()))
  .join("\n");
assert.notEqual(source, beforeStrip, "dirname.obr 的 #DYN/OS 导入形态变了，宿主变体需要同步");
assert.ok(source.includes("import obr.text.text;"), "dirname.obr 应保留 obr.text.text 的纯声明导入");

/*
 * 宿主桩。地址仍用 comm-gnu.test.mjs 的窗口布局：HOME=0x2000000；各槽都是相对 HOME 的
 * 八位组偏移。stdout/stderr 直接写窗口的缓冲，runHost 读回原始字节；退出码读 r0。
 * POSIXLY_CORRECT 槽：+0 存在标志，+8 八位组数，+16 起每个八位组隔 8 位。
 */
const stubs = String.raw`
import memory;

const long hHome = 33554432L;
const long hOutUsed = 20971520L;
const long hOutData = 20971648L;
const long hErrUsed = 25165824L;
const long hErrData = 25165952L;
const long hEnvPosix = 1400000L;

deRfun hOutByte(long home, long octet): void {
  long used = memory::load64(home + hOutUsed);
  if (used < 8388544L) {
    memory::storeOctet(octet & 255L, home + hOutData + used);
    memory::store64(used + 1L, home + hOutUsed);
  }
}

deRfun obr::print::out(long home, long from, long count): long {
  long index = 0L;
  while (index < count) {
    long value = memory::loadOctet(from + index * 8L);
    if (value < 0L) { value = value + 256L; }
    hOutByte(home, value);
    index = index + 1L;
  }
  return 0L;
}

deRfun obr::print::byte(long home, long octet): long {
  hOutByte(home, octet);
  return 0L;
}

deRfun obr::print::flush(long home): long {
  return 0L;
}

deRfun obr::proc::home(): long {
  return hHome;
}

deRfun obr::proc::bytes(long home): long {
  return home + 131072L;
}

deRfun obr::proc::write(long home, long fd, long offset, long count): long {
  if (fd == 2L) {
    long used = memory::load64(home + hErrUsed);
    long at = 0L;
    while (at < count && used < 4194240L) {
      long value = memory::loadOctet(obr::proc::bytes(home) + at * 8L);
      if (value < 0L) { value = value + 256L; }
      memory::storeOctet(value, home + hErrData + used);
      used = used + 1L;
      at = at + 1L;
    }
    memory::store64(used, home + hErrUsed);
  }
  return 0L;
}

deRfun obr::exit::once(long code): long {
  return code;
}

@Fails deRfun obr::env::get(string name): string {
  if (obr::text::same(name, "POSIXLY_CORRECT") == 1L) {
    if (memory::load64(hHome + hEnvPosix) == 0L) { throw fail.of(2L); }
    long len = memory::load64(hHome + hEnvPosix + 8L);
    long ok = 0L;
    string value = obr::text::decode(hHome + hEnvPosix + 16L, len, &ok);
    if (ok != 1L) { throw fail.of(13L); }
    return value;
  }
  throw fail.of(2L);
}
`;
const hostSource = path.join(work, "dirname-host.obr");
fs.writeFileSync(hostSource, source + "\n" + stubs);
compile([hostSource], target.flags, path.join(work, "dirname-host.bin"), "宿主变体");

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
    sourcefile: "dirname-linux-entry.ts",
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

const hostBytes = fs.readFileSync(path.join(work, "dirname-host.bin"));
const HOME = 0x2000000;
const ARGS_BASE = 524288;
const OUT_USED = 20971520;
const OUT_DATA = 20971648;
const ERR_USED = 25165824;
const ERR_DATA = 25165952;
const ENV_POSIX = 1400000;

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
function writeEnv(window, value) {
  if (value === undefined) {
    writeU64(window, ENV_POSIX, 0n);
    writeU64(window, ENV_POSIX + 8, 0n);
    return;
  }
  const bytes = Buffer.from(value, "utf8");
  assert.ok(bytes.length <= 8192, "环境变量值不能超过 8192 八位组");
  writeU64(window, ENV_POSIX, 1n);
  writeU64(window, ENV_POSIX + 8, BigInt(bytes.length));
  for (let index = 0; index < bytes.length; index += 1) {
    window[ENV_POSIX + 16 + index * 8] = bytes[index];
  }
}

function runHost(args, sandbox, options = {}) {
  const argv = [options.argv0 ?? "dirname", ...args];
  const window = new Uint8Array(32 * 1024 * 1024);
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
  writeEnv(window, options.posix);
  const platform = {
    svc(envelope) {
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
      { kind: "ram", start: BigInt(HOME), memory: window, readable: true, writable: true, executable: false, label: "dirname:home" },
    ],
  });
  const previous = process.cwd();
  process.chdir(sandbox);
  try {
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
  } finally {
    process.chdir(previous);
  }
}

/* 4. GNU 参考：Linux 直接调用 /usr/bin/dirname；Windows 经 Git Bash 与 NUL 参数文件。 */
function resolveGnuDirname() {
  const probeEnv = { ...process.env, LC_ALL: "C", LANG: "C" };
  delete probeEnv.POSIXLY_CORRECT;
  const argFile = path.join(work, "gnu-argv.bin");
  const versionOf = (run) => {
    const probe = run(["--version"], work, probeEnv, "dirname");
    const text = probe.stdout.toString("utf8");
    const match = probe.status === 0 && text.includes("dirname (GNU coreutils)")
      ? /dirname \(GNU coreutils\)\s+(\d+\.\d+(?:\.\d+)?)/.exec(text)
      : null;
    return match ? match[1] : null;
  };
  if (process.platform !== "win32") {
    if (!fs.existsSync("/usr/bin/dirname")) return null;
    const run = (args, cwd, env, argv0) => {
      const result = spawnSync("/usr/bin/dirname", args, {
        argv0,
        cwd,
        env,
        encoding: null,
        maxBuffer: 64 * 1024 * 1024,
      });
      return {
        status: result.status,
        stdout: Buffer.from(result.stdout ?? []),
        stderr: Buffer.from(result.stderr ?? []),
      };
    };
    const version = versionOf(run);
    return version === null ? null : { run, version };
  }
  const roots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]
    .filter((root) => typeof root === "string" && root.length > 0);
  const candidates = [
    process.env.GIT_BASH,
    ...roots.flatMap((root) => [
      path.join(root, "Git", "usr", "bin", "bash.exe"),
      path.join(root, "Git", "bin", "bash.exe"),
    ]),
  ].filter((candidate) => typeof candidate === "string" && fs.existsSync(candidate));
  const script = 'mapfile -d "" -t __zeros_args < "$1"; exec -a "$2" /usr/bin/dirname "${__zeros_args[@]}"';
  for (const bash of candidates) {
    const run = (args, cwd, env, argv0) => {
      fs.writeFileSync(
        argFile,
        Buffer.concat(args.map((arg) => Buffer.concat([Buffer.from(arg, "utf8"), Buffer.from([0])]))),
      );
      const result = spawnSync(bash, ["-c", script, "dirname", argFile, argv0], {
        cwd,
        env,
        encoding: null,
        maxBuffer: 64 * 1024 * 1024,
      });
      return {
        status: result.status,
        stdout: Buffer.from(result.stdout ?? []),
        stderr: Buffer.from(result.stderr ?? []),
      };
    };
    const version = versionOf(run);
    if (version !== null) return { run, version };
  }
  return null;
}
const gnu = resolveGnuDirname();

/* 5. 用例。每例的 args 走同一个 argv[0]；posix 给字符串时设置 POSIXLY_CORRECT（空串也算）。 */
const cases = [];
const addCase = (name, args, options = {}) => cases.push({ name, args, posix: undefined, ...options });

/* 帮助、版本、长选项唯一前缀。 */
addCase("help", ["--help"]);
addCase("version", ["--version"]);
addCase("help-prefix-h", ["--h"]);
addCase("help-prefix-he", ["--he"]);
addCase("help-prefix-hel", ["--hel"]);
addCase("version-prefix-v", ["--v"]);
addCase("version-prefix-ver", ["--ver"]);
addCase("version-prefix-versio", ["--versio"]);
addCase("zero-prefix-z", ["--z", "a/b"]);
addCase("zero-prefix-ze", ["--ze", "a/b"]);
addCase("zero-long", ["--zero", "a/b"]);
addCase("zero-short", ["-z", "a/b"]);
addCase("zero-cluster-zz", ["-zz", "a/b"]);
addCase("zero-cluster-more", ["-zzz", "a/b", "c/d"]);

/* 选项位置、置换、--、单独 -、空串操作数。 */
addCase("permute-after-operand", ["a", "-z", "b"]);
addCase("permute-long-after-operand", ["a", "--zero", "b"]);
addCase("permute-mixed", ["--zero", "a", "-z", "b"]);
addCase("ddash-ends-options", ["--", "-z", "-x", "-"]);
addCase("ddash-then-help", ["--", "--help"]);
addCase("ddash-then-value-like", ["--", "--zero=1"]);
addCase("ddash-only", ["--"]);
addCase("ddash-only-after-z", ["-z", "--"]);
addCase("dash-twice", ["-", "-"]);
addCase("dash-operand", ["-"]);
addCase("empty-operand", [""]);
addCase("permute-preserves-order", ["dir1/x", "-z", "dir2/y"]);
addCase("permute-order-newline", ["dir1/x", "-z", "dir2/y", "-z", "dir3/z"]);
addCase("help-after-operand", ["a", "--help"]);
addCase("help-before-operand", ["--help", "a"]);
addCase("version-after-operand", ["a", "--version"]);
addCase("help-before-bad", ["--help", "--bad"]);
addCase("bad-before-help", ["--bad", "--help"], { getoptError: true });
addCase("version-before-bad", ["--version", "--bad"]);
addCase("empty-then-option", ["", "-z"], { posix: undefined });

/* 缺操作数。 */
addCase("missing-operand", []);
addCase("missing-operand-z", ["-z"]);
addCase("missing-operand-zero", ["--zero"]);

/* 选项错误（gnulib getopt 文案）。 */
addCase("unknown-short-eq", ["-z=1"], { getoptError: true });
addCase("unknown-short-x", ["-zx"], { getoptError: true });
addCase("unknown-short-after-z", ["-xz"], { getoptError: true });
addCase("unknown-short-h", ["-h"], { getoptError: true });
addCase("unknown-long", ["--foo"], { getoptError: true });
addCase("unknown-long-value", ["--foo=bar"], { getoptError: true });
addCase("long-eq-zero", ["--zero=1"], { getoptError: true });
addCase("long-eq-help", ["--help=1"], { getoptError: true });
addCase("long-eq-empty", ["--zero="], { getoptError: true });
addCase("long-eq-prefix", ["--z=1"], { getoptError: true });
addCase("long-ambiguous-empty", ["--=x"], { getoptError: true });
addCase("long-dash-extra", ["---"], { getoptError: true });
addCase("long-zero-dash", ["--zero-"], { getoptError: true });

/* POSIXLY_CORRECT：存在即停，空值也算；不影响 -- 与前置选项。 */
addCase("posix-stop-short", ["a", "-z", "b"], { posix: "1" });
addCase("posix-stop-long", ["a", "--zero", "b"], { posix: "1" });
addCase("posix-stop-empty", ["a", "-z", "b"], { posix: "" });
addCase("posix-before-operands", ["-z", "a", "b"], { posix: "1" });
addCase("posix-help-operand", ["a", "--help"], { posix: "1" });
addCase("posix-bad-operand", ["a", "--bad"], { posix: "1" });
addCase("posix-ddash", ["--", "-z", "a"], { posix: "1" });
addCase("posix-flags-after-operand", ["-z", "a", "-z"], { posix: "1" });

/* argv[0]：getopt 前缀取 '/' 后的短名，error/Try/usage 取完整 argv[0]，--version 固定。 */
addCase("argv0-alias-help", ["--help"], { argv0: "dname-alt" });
addCase("argv0-alias-missing", [], { argv0: "dname-alt" });
addCase("argv0-alias-version", ["--version"], { argv0: "dname-alt" });
addCase("argv0-alias-bad-option", ["--bad"], { argv0: "dname-alt", getoptError: true });
addCase("argv0-path-missing", [], { argv0: "tools/another-name" });
addCase("argv0-path-help", ["--help"], { argv0: "tools/another-name" });
addCase("argv0-path-bad-option", ["--bad"], { argv0: "tools/another-name", getoptError: true });
addCase("argv0-trailing-slash-bad", ["--bad"], { argv0: "tools/another-name/", getoptError: true });

/* 路径边界：每批多个操作数，dirname 对每个都输出一行。 */
addCase("path-root-and-leading", [
  "a", "a/", "a///", "/", "//", "///", "////", "/a", "//a", "///a", "////a",
  "/a/", "//a/", "///a/", "//a//", "//foo/", "///foo///",
]);
addCase("path-inner-slashes", [
  "a/b", "a/b/", "a/b//", "a//b", "a//b//c", "/a/b", "//a/b", "///a/b", "////a/b",
  "//a//b", "///a//b", "a///b", "x//y", "x///y", "a//b/c", "a/b//c", "x/y/z///",
]);
addCase("path-dots", [
  ".", "..", "./", "../", "./a", "../a", "a/.", "a/..", "a/./", "a/../", "a/./b",
  "a/../b", "foo/bar/..", "foo/bar/.", "x/.y", "x..", "/.", "/..", "/./", "/../",
]);
addCase("path-text-and-unicode", [
  "", " ", "a b", "a b/c", "a\nb", "x\ny/z", "\n/z", "z/\n", "é/ü", "日本/語", "a/é",
  "😀/x", "dir/é/ü", "a\tb/c",
]);
addCase("path-long-names", [
  "a/".repeat(700) + "b",
  "x".repeat(3000),
  "//" + "q/".repeat(400) + "r",
  "/" + "s/".repeat(600) + "t",
]);
addCase("zero-multi", ["-z", "a/b", "/", "a", "", "x/y/"]);
addCase("zero-multi-long", ["--zero", "a\nb", "x\ny/z", "//", "///"]);
/* 反斜杠按 POSIX/Linux 是普通字符；Git Bash 构建按分隔符，所以在 Windows 只做宿主专项。 */
addCase("path-backslash-posix", ["\\", "a\\b", "a\\", "\\\\a", "\\\\\\\\", "a/\\b", "x\\"], {
  posixOnly: true,
  expectedHost: ".\n.\n.\n.\n.\n" + "a\n" + ".\n",
});

/* 6. GNU 与宿主逐例对照；每例自己的 mkdtemp 沙箱与受控 cwd。 */
let compared = 0;
let skipped = 0;
let hostOnly = 0;
let summary;
const exactGetopt = gnu !== null && gnu.version === "8.32" && process.platform === "win32";
const exactAll = gnu !== null && gnu.version === "8.32";

for (let caseIndex = 0; caseIndex < cases.length; caseIndex += 1) {
  const testCase = cases[caseIndex];
  const tag = `${caseIndex + 1}-${testCase.name}`;
  const sandboxHost = fs.mkdtempSync(path.join(work, `host-${tag}-`));
  const sandboxGnu = fs.mkdtempSync(path.join(work, `gnu-${tag}-`));
  const hostResult = runHost(testCase.args, sandboxHost, { argv0: testCase.argv0, posix: testCase.posix });
  assert.deepEqual(fs.readdirSync(sandboxHost), [], `${testCase.name} 宿主不应在沙箱新建文件`);
  if (gnu === null || !exactAll || testCase.posixOnly) {
    if (testCase.posixOnly) {
      assert.equal(hostResult.status, 0, `${testCase.name} 退出码应为 0`);
      assert.equal(hostResult.stdout.toString("utf8"), testCase.expectedHost, `${testCase.name} stdout 不同`);
      assert.equal(hostResult.stderr.length, 0, `${testCase.name} stderr 应为空`);
      hostOnly += 1;
    } else {
      skipped += 1;
    }
    continue;
  }
  const gnuEnv = { ...process.env, LC_ALL: "C", LANG: "C" };
  delete gnuEnv.POSIXLY_CORRECT;
  if (testCase.posix !== undefined) gnuEnv.POSIXLY_CORRECT = testCase.posix;
  const gnuResult = gnu.run(
    testCase.args,
    sandboxGnu,
    gnuEnv,
    testCase.argv0 ?? "dirname",
  );
  assert.deepEqual(fs.readdirSync(sandboxGnu), [], `${testCase.name} GNU 不应在沙箱新建文件`);
  const label = `dirname ${testCase.args.map((arg) => JSON.stringify(arg)).join(" ")}（${testCase.name}）`;
  assert.equal(hostResult.status, gnuResult.status, `${label} 退出码不同`);
  assert.deepEqual(hostResult.stdout, gnuResult.stdout, `${label} stdout 不同：${hostResult.stdout.toString("hex")} != ${gnuResult.stdout.toString("hex")}`);
  if (testCase.getoptError && !exactGetopt) {
    assert.equal(hostResult.stderr.length > 0, gnuResult.stderr.length > 0, `${label} 是否写 stderr 不同`);
  } else {
    assert.deepEqual(hostResult.stderr, gnuResult.stderr, `${label} stderr 不同：${JSON.stringify(hostResult.stderr.toString())} != ${JSON.stringify(gnuResult.stderr.toString())}`);
  }
  compared += 1;
}

/* 7. 额外的宿主专项：argv[0] 带斜杠时 getopt 前缀按 basename 实测（Git Bash 构建）。
       Windows 上还在对照循环里逐字节核过；这里固定断言，Linux 不依赖 glibc 文案。 */
const aliasBad = runHost(["--bad"], fs.mkdtempSync(path.join(work, "host-argv0-")), { argv0: "tools/another-name" });
assert.equal(aliasBad.status, 1, "argv0 路径的未知选项应退出 1");
assert.equal(aliasBad.stdout.length, 0, "argv0 路径的未知选项不应写 stdout");
assert.ok(
  aliasBad.stderr.toString("utf8").startsWith("another-name: unknown option -- bad\nTry 'tools/another-name --help' for more information.\n"),
  `argv0 路径诊断前缀应按 basename，实际：${JSON.stringify(aliasBad.stderr.toString("utf8"))}`,
);
const trailingBad = runHost(["--bad"], fs.mkdtempSync(path.join(work, "host-argv0-tail-")), { argv0: "tools/another-name/" });
assert.equal(trailingBad.status, 1, "argv0 尾斜杠的未知选项应退出 1");
assert.ok(
  trailingBad.stderr.toString("utf8").startsWith(": unknown option -- bad\nTry 'tools/another-name/ --help' for more information.\n"),
  `argv0 尾斜杠后应得空短名，实际：${JSON.stringify(trailingBad.stderr.toString("utf8"))}`,
);
hostOnly += 2;

if (gnu === null) {
  summary = `dirname-gnu: Plan/--legacy 编译与宿主执行通过；宿主专项 ${hostOnly} 个；未找到 GNU dirname 8.32，跳过 ${skipped} 个对照用例`;
} else if (!exactAll) {
  summary = `dirname-gnu: 找到 GNU dirname ${gnu.version}（不是 8.32），跳过逐字节对照；宿主专项 ${hostOnly} 个`;
} else {
  summary = `dirname-gnu: Plan/--legacy 编译、宿主执行与 ${compared} 个 GNU 8.32 对照用例通过；宿主专项 ${hostOnly} 个${skipped > 0 ? `，跳过 ${skipped} 个` : ""}`;
}
console.log(summary);
