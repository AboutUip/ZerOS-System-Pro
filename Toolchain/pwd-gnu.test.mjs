/**
 * pwd.obr 的 GNU coreutils 8.32 对照回归（只针对本任务）。
 *
 * 1. 用 Toolchain/Build/Plan.mjs 取 bin/pwd 的 sources/flags 真编译原文件；另用同一份
 *    flags 加 --legacy 再编一次。文件头注释不作规范，以实测的 GNU pwd 8.32 为准。
 * 2. 把 pwd.obr 复制成只替换 OS 边界的主机变体：去掉 #DYN 和
 *    proc.exit/sys.stdout/sys.stderr/fs.ops/fs.info/fs.directory/env.env 的导入，
 *    补 pwdhost.mr 与宿主桩；obr.sys.status 与 obr.text.text 是纯库，继续使用。
 *    再用 Zcp3Core/ZbinRuntime 真执行编出的 ZCP3 机器码。宿主用 svc 平台钩子桥接
 *    每个用例自己的 mkdtemp 沙箱：stat/list/chdir 走受控虚拟目录，getcwd 可注入
 *    失败、空串、自定义串或超过 8192 字节的长串；PWD/POSIXLY_CORRECT 走受控环境；
 *    stdout 可注入正文写失败、flush 失败或两者。完全在临时目录里操作。
 * 3. GNU 参考：Linux 用 /usr/bin/pwd；Windows 从 process.env.ProgramFiles（及可选的
 *    GIT_BASH）推导 Git Bash 的 bash，经 NUL 分隔参数文件 + mapfile + exec -a 把
 *    任意参数和 argv[0] 原样交给 /usr/bin/pwd。PWD 与 POSIXLY_CORRECT 在 bash 启动后
 *    用文件读回再导出，避免 bash 改写非法 PWD。固定 LC_ALL=C、LANG=C、TZ=UTC 并清掉
 *    继承的 PWD/POSIXLY_CORRECT/LANGUAGE/LC_MESSAGES/LC_CTYPE。
 *    每例 GNU 与宿主各用一份独立 mkdtemp 沙箱；GNU 的当前目录路径按 POSIX 形式
 *    归一化到宿主虚拟根。找不到 GNU pwd（或没有 bash 可控制 argv[0]）时明确跳过
 *    对照，仍跑宿主自检与全部宿主专项。
 * 4. 平台差异（实测记录，不拿它充数）：
 *    - Git Bash 的 getopt_long 是 Cygwin/NetBSD 口径：unknown option -- x、
 *      ambiguous option -- name、option doesn't take an argument -- name；Linux glibc
 *      是 invalid option -- 'x' / option '--x' doesn't allow an argument 等。因此
 *      getopt 错误只在 Windows 的 8.32 上逐字节比较；别的平台核对退出码、stdout 与
 *      "两边都写/都不写 stderr"。帮助、版本、多余操作数警告各平台相同，照常逐字节比。
 *    - 参考 getopt 在短选项粘连里扫到 '-' 时把余下部分当长选项（-L-help 等于 --help，
 *      -L--help 报 unknown option -- -help）；Linux 参考把 '-' 当非法短选项。
 *      这些用例只在 Windows 对照 GNU，别的平台断言宿主期望值并标注为平台专项。
 *    - set_program_name 在参考构建里去掉大小写不敏感的 .exe 后缀；Linux GNU 保留它。
 *      argv[0] 带 .exe 的帮助/多余操作数只在 Windows 与 GNU 逐字节比，其余平台核对
 *      宿主的去后缀结果。getopt 诊断本来就在非 Windows 只做宽松核对。
 *    - 前导 "//"：Linux GNU 的 stat("//") 与根同 inode，-L 会原样输出 "//"；Git Bash
 *      的 MSYS 把 "//" 当不同根，校验失败后回退物理路径。宿主虚拟根按 POSIX 语义把
 *      "//" 解析成根。根目录的 PWD="//" 在 Windows 作为记录在案的平台差异断言，在
 *      Linux 与 GNU 逐字节比。
 *    - 删除当前目录：Git Bash 的 getcwd 在目录被删后仍返回旧路径，GNU 8.32 输出成功；
 *      Linux 的 getcwd 返回 ENOENT，GNU 的 robust_getcwd 找不到匹配目录项并报
 *      "couldn't find directory entry in '..' with matching i-node"。宿主通过
 *      "detached 目录"注入同样的 inode 场景并断言 GNU 文案；不拿 Windows 的 GNU
 *      成功路径掩盖这个差异。权限受限同样只能注入，断言 GNU 源码/实测文案。
 *    - Git Bash 与 Linux 的 GNU 8.32 都能输出超过 8192 字节的当前目录（实测 Git Bash
 *      为 9208 字节）；公共 obr.fs.ops::cwd 的上限是 8192（内核 VfsPathMax），所以真
 *      实 VFS 到不了那条长路径。这里用一个真实的长目录与注入的长 getcwd 对照，证明
 *      pwd 本身不截断；系统接口上限属于剩余差异。
 *    - 公共目录接口只给名字/种类、没有 inode/lstat：robust_getcwd 只能逐项 stat 匹配
 *      （跟随符号链接），且不能区分 opendir 与 readdir 失败，统一报
 *      "cannot open directory"。真实 ZerOS VFS 无符号链接，这两点不触发。
 *    - GNU 的 write error 带 ": <strerror>"（关闭时是 Bad file descriptor），公共
 *      stdout 只给失败不给 errno；本实现写 "pwd: write error" 并退出 1。管道关闭时
 *      GNU 可能被 SIGPIPE 终止，Obr 无法发信号。写失败用例只比退出码、空 stdout 与
 *      消息前缀。Obr 的 string 是 Unicode 标量，非法 UTF-8 的短选项（参考构建会
 *      写出半个 UTF-8 字节）无法逐字节复现，不在交叉平台逐字节用例里。
 * 5. 自动清理；所有临时文件都在 os.tmpdir() 的 mkdtemp 下，仓库根不留文件。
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

const target = guestTargets(repo).find((item) => item.id === "bin/pwd");
assert.ok(target, "Plan.mjs 里必须有 bin/pwd");

fs.mkdirSync(path.join(repo, "dev", "tmp"), { recursive: true });
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "pwd-gnu-"));
function removeTree(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* 退出阶段只能尽力而为。 */
  }
}
process.on("exit", () => removeTree(work));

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

/* 1. 按 Plan 的 sources/flags 编译真实源码；legacy 也要能编。 */
compile(target.sources, target.flags, path.join(work, "pwd-plan.bin"), "Plan flags 原文件");
compile(target.sources, [...target.flags, "--legacy"], path.join(work, "pwd-legacy.bin"), "--legacy 原文件");

/* 2. 主机变体：只替换 OS 边界。 */
const pwdSource = path.join(repo, "ZerOS-PRO/Resource/Bin/pwd.obr");
let source = fs.readFileSync(pwdSource, "utf8");
const beforeStrip = source;
source = source
  .split("\n")
  .filter((line) => line.trim() !== "#DYN")
  .filter(
    (line) =>
      !/^import obr\.(proc\.exit|sys\.stdout|sys\.stderr|fs\.ops|fs\.info|fs\.directory|env\.env);/.test(
        line.trim(),
      ),
  )
  .join("\n");
assert.notEqual(source, beforeStrip, "pwd.obr 的 #DYN/OS 边界导入形态变了，宿主变体需要同步");
assert.ok(source.includes("import obr.sys.status;"), "pwd.obr 应保留纯库 obr.sys.status");
assert.ok(source.includes("obr::info::stat("), "pwd.obr 应通过 obr.fs.info::stat 校验 PWD 与回退");
assert.ok(source.includes("obr::directory::list("), "pwd.obr 应通过 obr.fs.directory::list 做回退");
source = source.replace(
  "import obr.sys.status;",
  "import obr.sys.status;\nimport obr.text.text;\nimport pwdhost;\nimport memory;\nimport obr.sys.os;",
);

const SEGMENT = "x".repeat(240);
const DEEP_DEPTH = 34;
/* 超过 8192 字节的宿主 cwd：直接嵌入一条静态长串，避免在 1 MiB 编译器堆里
   用几十次拼接把它造出来（那会先在宿主桩里耗尽堆）。 */
const LONG_PATH_LITERAL = "/" + Array.from({ length: DEEP_DEPTH }, () => SEGMENT).join("/");

/* 宿主头：只声明 pwd.obr 用到的公共接口与结构。 */
const hostMr = String.raw`
import obr.text.text;

namespace obr {
namespace info {
enum Kind : long { Unknown = 0, File = 1, Directory = 2, Device = 3 }
struct Info {
  obr::info::Kind kind;
  long size;
  long mode;
  long uid;
  long gid;
  long dev;
  long ino;
  long nlink;
  long access;
  long modify;
  long change;
  string context;
}
@Fails deRfun stat(string path): obr::info::Info;
}
}
namespace obr {
namespace directory {
struct Entry {
  string name;
  obr::info::Kind kind;
  long size;
  long mode;
  long uid;
  long gid;
  long access;
  long modify;
  long change;
}
@Fails deRfun list(string path): list[obr::directory::Entry];
}
}
namespace obr {
namespace ops {
@Fails deRfun chdir(string path): void;
@Fails deRfun cwd(): string;
}
}
namespace obr {
namespace env {
@Fails deRfun get(string name): string;
}
}
namespace obr {
namespace stdout {
deRfun text(string text): long;
deRfun flush(): long;
}
}
namespace obr {
namespace stderr {
deRfun write(string text): long;
}
}
namespace obr {
namespace exit {
deRfun once(long code): long;
}
}
`;
fs.writeFileSync(path.join(work, "pwdhost.mr"), hostMr);

/*
 * 宿主桩。所有地址按 Zcp3Core 的位地址窗口偏移。桥接 svc group 7：
 * op 1 stat，op 2 列目录，op 3 chdir，op 6 getcwd，op 30 取环境变量。
 * getcwd 可注入失败码、空/自定义串或超过 8192 字节的长串；stdout 可注入正文/flush 失败。
 */
const stubs = String.raw`
const long hHome = 33554432L;
const long hPath = 16384L;
const long hStat = 1200000L;
const long hEnv = 1380000L;
const long hNames = 41943040L;
const long hOutUsed = 20971520L;
const long hOutData = 20971648L;
const long hErrUsed = 25165824L;
const long hErrData = 25166144L;
const long hEnvLen = 1300000L;
const long hEnvData = 1310000L;
const long hCwdLen = 1220000L;
const long hCwdData = 1230000L;
const long hCwdFail = 38999000L;
const long hCwdCustom = 38999064L;
const long hLongDepth = 38999128L;
const long hCwdCustomLen = 38999192L;
const long hFailText = 38999256L;
const long hFailFlush = 38999320L;
const long hCwdCustomData = 40000000L;

deRfun hBridge(long op, long a0, long a1, long a2, long a3): long {
  long env = hHome + hEnv;
  memory::store64(0x4f4252L, env);
  memory::store64(1L, env + 8L);
  memory::store64(0L, env + 16L);
  memory::store64(7L, env + 24L);
  memory::store64(op, env + 32L);
  memory::store64(a0, env + 40L);
  memory::store64(a1, env + 48L);
  memory::store64(a2, env + 56L);
  memory::store64(a3, env + 64L);
  memory::store64(0L, env + 72L);
  memory::store64(0L, env + 80L);
  memory::store64(0L, env + 88L);
  return obr::os::svc(env);
}

deRfun hPutPath(string path): long {
  long octets = obr::text::span(path);
  if (octets < 0L || octets > 8192L) { return -36L; }
  long wrote = obr::text::encode(hHome + hPath, 8192L, path);
  if (wrote != octets) { return -36L; }
  memory::storeOctet(0L, hHome + hPath + wrote * 8L);
  return 0L;
}

deRfun hEmit(long usedAt, long dataAt, string text): long {
  int n = (int)length(text);
  int i = 0;
  while (i < n) {
    long c = (long)text[i];
    long used = memory::load64(hHome + usedAt);
    if (c < 128L) {
      memory::storeOctet(c, hHome + dataAt + used);
      used = used + 1L;
    } else if (c < 2048L) {
      memory::storeOctet(192L + c / 64L, hHome + dataAt + used);
      memory::storeOctet(128L + c % 64L, hHome + dataAt + used + 1L);
      used = used + 2L;
    } else if (c < 65536L) {
      memory::storeOctet(224L + c / 4096L, hHome + dataAt + used);
      memory::storeOctet(128L + (c / 64L) % 64L, hHome + dataAt + used + 1L);
      memory::storeOctet(128L + c % 64L, hHome + dataAt + used + 2L);
      used = used + 3L;
    } else {
      memory::storeOctet(240L + c / 262144L, hHome + dataAt + used);
      memory::storeOctet(128L + (c / 4096L) % 64L, hHome + dataAt + used + 1L);
      memory::storeOctet(128L + (c / 64L) % 64L, hHome + dataAt + used + 2L);
      memory::storeOctet(128L + c % 64L, hHome + dataAt + used + 3L);
      used = used + 4L;
    }
    memory::store64(used, hHome + usedAt);
    i = i + 1;
  }
  return 0L;
}

@Fails deRfun obr::info::stat(string path): obr::info::Info {
  long put = hPutPath(path);
  if (put != 0L) { throw fail.of(put); }
  long status = hBridge(1L, 0L, 0L, 0L, 0L);
  if (status != 0L) { throw fail.of(status); }
  obr::info::Info out;
  out.kind = (obr::info::Kind)memory::load64(hHome + hStat);
  out.size = 0L;
  out.mode = 0L;
  out.uid = 0L;
  out.gid = 0L;
  out.dev = memory::load64(hHome + hStat + 8L);
  out.ino = memory::load64(hHome + hStat + 16L);
  out.nlink = 1L;
  out.access = 0L;
  out.modify = 0L;
  out.change = 0L;
  out.context = "";
  return out;
}

@Fails deRfun obr::directory::list(string path): list[obr::directory::Entry] {
  long put = hPutPath(path);
  if (put != 0L) { throw fail.of(put); }
  long status = hBridge(2L, 0L, 0L, 0L, 0L);
  if (status != 0L) { throw fail.of(status); }
  list[obr::directory::Entry] out = new list[obr::directory::Entry]();
  long count = memory::load64(hHome + hNames);
  long cursor = hHome + hNames + 8L;
  long at = 0L;
  while (at < count) {
    long len = memory::load64(cursor);
    long good = 0L;
    string name = obr::text::decode(cursor + 8L, len, &good);
    if (good != 1L) { throw fail.of(-5L); }
    obr::directory::Entry entry;
    entry.name = name;
    entry.kind = obr::info::Kind::Unknown;
    entry.size = 0L;
    entry.mode = 0L;
    entry.uid = 0L;
    entry.gid = 0L;
    entry.access = 0L;
    entry.modify = 0L;
    entry.change = 0L;
    out.push(entry);
    cursor = cursor + 8L + len * 8L;
    at = at + 1L;
  }
  return out;
}

@Fails deRfun obr::ops::chdir(string path): void {
  long put = hPutPath(path);
  if (put != 0L) { throw fail.of(put); }
  long status = hBridge(3L, 0L, 0L, 0L, 0L);
  if (status != 0L) { throw fail.of(status); }
}

@Fails deRfun obr::ops::cwd(): string {
  long failCode = memory::load64(hHome + hCwdFail);
  if (failCode != 0L) { throw fail.of(failCode); }
  long depth = memory::load64(hHome + hLongDepth);
  if (depth > 0L) {
    return "${LONG_PATH_LITERAL}";
  }
  long custom = memory::load64(hHome + hCwdCustom);
  if (custom != 0L) {
    long len = memory::load64(hHome + hCwdCustomLen);
    long good = 0L;
    string value = obr::text::decode(hHome + hCwdCustomData, len, &good);
    if (good != 1L) { throw fail.of(-5L); }
    return value;
  }
  long status = hBridge(6L, 0L, 0L, 0L, 0L);
  if (status != 0L) { throw fail.of(status); }
  long len = memory::load64(hHome + hCwdLen);
  long good = 0L;
  string value = obr::text::decode(hHome + hCwdData, len, &good);
  if (good != 1L) { throw fail.of(-5L); }
  return value;
}

@Fails deRfun obr::env::get(string name): string {
  long put = hPutPath(name);
  if (put != 0L) { throw fail.of(put); }
  long status = hBridge(30L, 0L, 0L, 0L, 0L);
  if (status != 0L) { throw fail.of(status); }
  long len = memory::load64(hHome + hEnvLen);
  long good = 0L;
  string value = obr::text::decode(hHome + hEnvData, len, &good);
  if (good != 1L) { throw fail.of(-5L); }
  return value;
}

deRfun obr::stdout::text(string text): long {
  if (memory::load64(hHome + hFailText) != 0L) { return 1L; }
  hEmit(hOutUsed, hOutData, text);
  return 0L;
}

deRfun obr::stdout::flush(): long {
  if (memory::load64(hHome + hFailFlush) != 0L) {
    memory::store64(0L, hHome + hOutUsed);
    return 1L;
  }
  return 0L;
}

deRfun obr::stderr::write(string text): long {
  hEmit(hErrUsed, hErrData, text);
  return 0L;
}

deRfun obr::exit::once(long code): long {
  return code;
}
`;
const hostSource = path.join(work, "pwd-host.obr");
fs.writeFileSync(hostSource, source + "\n" + stubs);
compile([hostSource], target.flags, path.join(work, "pwd-host.bin"), "主机变体");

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
    sourcefile: "pwd-linux-entry.ts",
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
const hostBytes = fs.readFileSync(path.join(work, "pwd-host.bin"));

const HOME = 0x2000000;
const WINDOW = 64 * 1024 * 1024;
const ARGS = 524288;
const STDOUT_USED = 20971520;
const STDOUT_DATA = 20971648;
const STDERR_USED = 25165824;
const STDERR_DATA = 25166144;
const PATH_DATA = 16384;
const STAT_DATA = 1200000;
const NAMES_DATA = 41943040;
const ENV_LEN = 1300000;
const ENV_DATA = 1310000;
const CWD_LEN = 1220000;
const CWD_DATA = 1230000;
const CWD_FAIL = 38999000;
const CWD_CUSTOM = 38999064;
const LONG_DEPTH = 38999128;
const CWD_CUSTOM_LEN = 38999192;
const FAIL_TEXT = 38999256;
const FAIL_FLUSH = 38999320;
const CWD_CUSTOM_DATA = 40000000;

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
function errnoCode(error) {
  switch (error?.code) {
    case "ENOENT": return -2;
    case "ENOTDIR": return -20;
    case "EACCES":
    case "EPERM": return -13;
    case "ENAMETOOLONG": return -36;
    case "EISDIR": return -21;
    case "ENOTEMPTY": return -39;
    case "EEXIST": return -17;
    case "EINVAL": return -22;
    case "EIO": return -5;
    case "ENOMEM": return -12;
    default: return -5;
  }
}
function readStride8(window, start, maximum = 8192) {
  const bytes = [];
  for (let index = 0; index < maximum; index += 1) {
    const octet = window[start + index * 8];
    if (octet === 0 || octet === undefined) break;
    bytes.push(octet);
  }
  return Buffer.from(bytes).toString("utf8");
}
function writeStride8(window, start, buffer) {
  for (let index = 0; index < buffer.length; index += 1) window[start + index * 8] = buffer[index];
}

/*
 * 宿主执行：argv 参数块、环境、getcwd/chdir/stat/list、写失败开关都在窗口里。
 * 每个用例自带一份 sandbox；虚拟根 "/" 映射到该 sandbox，chdir 只改虚拟 cwd。
 */
function runHost(args, sandbox, options = {}) {
  const argv0 = options.argv0 ?? "pwd";
  const argv = [argv0, ...args];
  const window = new Uint8Array(WINDOW);
  const env = options.env ?? {};
  const fail = options.fail ?? {};
  const failOf = (kind, key) => {
    const table = fail[kind];
    if (table && Object.prototype.hasOwnProperty.call(table, key)) return table[key];
    return null;
  };
  let virtualCwd = options.cwd ?? "/";

  function virtualNorm(raw) {
    const value = String(raw);
    return value.startsWith("/") ? path.posix.resolve("/", value) : path.posix.resolve(virtualCwd, value);
  }
  function realOf(norm) {
    const parts = norm.split("/").filter((item) => item.length > 0);
    return parts.length === 0 ? sandbox : path.join(sandbox, ...parts);
  }
  function putStat(meta) {
    writeU64(window, STAT_DATA, BigInt(meta.kind));
    writeU64(window, STAT_DATA + 8, meta.dev);
    writeU64(window, STAT_DATA + 16, meta.ino);
  }

  const platform = {
    svc(envelope) {
      const envView = new DataView(envelope.buffer, envelope.byteOffset, envelope.byteLength);
      const group = envView.getBigUint64(24, true);
      const op = envView.getBigUint64(32, true);
      if (group === 1n && op === 36n) return 0n; /* core() */
      if (group === 2n && op === 1n) return BigInt(HOME); /* query(1, 8, core()) */
      if (group !== 7n) return 0n;
      try {
        if (op === 1n) {
          const norm = virtualNorm(readStride8(window, PATH_DATA));
          const injected = failOf("stat", norm);
          if (injected !== null) return BigInt(injected);
          if (options.detached && norm === options.detached.path) {
            putStat({ kind: 2, dev: options.detached.dev, ino: options.detached.ino });
            return 0n;
          }
          let st;
          try {
            st = fs.statSync(realOf(norm), { bigint: true });
          } catch (error) {
            return BigInt(errnoCode(error));
          }
          putStat({ kind: st.isDirectory() ? 2 : st.isFile() ? 1 : 3, dev: st.dev, ino: st.ino });
          return 0n;
        }
        if (op === 2n) {
          const norm = virtualNorm(readStride8(window, PATH_DATA));
          const injected = failOf("list", norm);
          if (injected !== null) return BigInt(injected);
          let names;
          try {
            names = fs.readdirSync(realOf(norm));
          } catch (error) {
            return BigInt(errnoCode(error));
          }
          writeU64(window, NAMES_DATA, BigInt(names.length));
          let cursor = NAMES_DATA + 8;
          for (const name of names) {
            const bytes = Buffer.from(name, "utf8");
            writeU64(window, cursor, BigInt(bytes.length));
            for (let index = 0; index < bytes.length; index += 1) {
              window[cursor + 8 + index * 8] = bytes[index];
            }
            cursor += 8 + bytes.length * 8;
          }
          return 0n;
        }
        if (op === 3n) {
          const norm = virtualNorm(readStride8(window, PATH_DATA));
          const injected = failOf("chdir", norm);
          if (injected !== null) return BigInt(injected);
          let st;
          try {
            st = fs.statSync(realOf(norm));
          } catch (error) {
            return BigInt(errnoCode(error));
          }
          if (!st.isDirectory()) return -20n;
          virtualCwd = norm;
          return 0n;
        }
        if (op === 6n) {
          const bytes = Buffer.from(virtualCwd, "utf8");
          if (bytes.length > 8192) return -34n;
          writeU64(window, CWD_LEN, BigInt(bytes.length));
          writeStride8(window, CWD_DATA, bytes);
          return 0n;
        }
        if (op === 30n) {
          const name = readStride8(window, PATH_DATA);
          if (!Object.prototype.hasOwnProperty.call(env, name)) return -2n;
          const bytes = Buffer.from(String(env[name]), "utf8");
          if (bytes.length > 8192) return -34n;
          writeU64(window, ENV_LEN, BigInt(bytes.length));
          writeStride8(window, ENV_DATA, bytes);
          return 0n;
        }
      } catch (error) {
        return BigInt(errnoCode(error));
      }
      return -38n;
    },
  };

  const runtime = new Runtime.ZbinRuntime({
    platform,
    extraMappings: [
      { kind: "ram", start: BigInt(HOME), memory: window, readable: true, writable: true, executable: false, label: "pwd:home" },
    ],
  });
  const installed = runtime.loadExecutable(hostBytes, { role: "exec" });

  /* 映像的数据/栈映射可能落在窗口里；参数与受控状态在装载之后再写。 */
  writeU64(window, ARGS, BigInt(argv.length));
  let textOffset = 0;
  for (let index = 0; index < argv.length; index += 1) {
    const bytes = Buffer.from(argv[index], "utf8");
    assert.ok(index < 128, "参数个数不能超过 128");
    assert.ok(textOffset + bytes.length <= 8192, "参数字节总数不能超过 8192");
    writeU64(window, ARGS + 32 + index * 8, BigInt(bytes.length));
    window.set(bytes, ARGS + 2080 + textOffset);
    textOffset += bytes.length;
  }
  if (options.cwdFail !== undefined && options.cwdFail !== 0) writeU64(window, CWD_FAIL, BigInt(options.cwdFail));
  if (options.cwdCustom !== undefined) {
    const bytes = Buffer.from(String(options.cwdCustom), "utf8");
    writeU64(window, CWD_CUSTOM, 1n);
    writeU64(window, CWD_CUSTOM_LEN, BigInt(bytes.length));
    writeStride8(window, CWD_CUSTOM_DATA, bytes);
  }
  if (options.longDepth !== undefined && options.longDepth > 0) writeU64(window, LONG_DEPTH, BigInt(options.longDepth));
  if (options.failText === true) writeU64(window, FAIL_TEXT, 1n);
  if (options.failFlush === true) writeU64(window, FAIL_FLUSH, 1n);

  const outcome = installed.core.runSlice(900_000_000);
  assert.equal(outcome.kind, "halt", `宿主执行没有正常停机：${outcome.kind}`);
  const outUsed = Number(readU64(window, STDOUT_USED));
  const errUsed = Number(readU64(window, STDERR_USED));
  return {
    stdout: Buffer.from(window.subarray(STDOUT_DATA, STDOUT_DATA + outUsed)),
    stderr: Buffer.from(window.subarray(STDERR_DATA, STDERR_DATA + errUsed)),
    status: Number(installed.core.getRegister(0)),
  };
}

/* 4. GNU 参考。 */
function programRoots() {
  return [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(
    (root) => typeof root === "string" && root.length > 0,
  );
}
function findBash() {
  if (process.platform !== "win32") {
    for (const candidate of ["/bin/bash", "/usr/bin/bash"]) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return null;
  }
  const roots = programRoots();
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
const pwdEnvFile = path.join(work, "gnu-pwd.bin");
const posixEnvFile = path.join(work, "gnu-posix.bin");

function runGnuRaw(args, argv0, posixCwd, env, closeStdout = false) {
  if (bash === null) return null;
  fs.writeFileSync(
    argFile,
    Buffer.concat(args.map((arg) => Buffer.concat([Buffer.from(arg, "utf8"), Buffer.from([0])]))),
  );
  const hasPwd = Object.prototype.hasOwnProperty.call(env, "PWD");
  const hasPosix = Object.prototype.hasOwnProperty.call(env, "POSIXLY_CORRECT");
  const spawnEnv = { ...env };
  delete spawnEnv.PWD;
  delete spawnEnv.POSIXLY_CORRECT;
  /* 对齐到用例目录放在 bash 里逐段 cd：一次 chdir 到超过 8192 字节的路径在
     Windows 的 MSYS 上偶发静默失败，而一次只走一个分量很稳定。
     这也必须在设置受控 PWD 之前，否则 bash 会把 PWD 改回真实 cwd。 */
  let script =
    'cd / || exit 97\n' +
    'IFS=/ read -r -a __pwd_segs <<< "$5"\n' +
    'for __pwd_seg in "${__pwd_segs[@]}"; do if [ -n "$__pwd_seg" ]; then cd "$__pwd_seg" || exit 97; fi; done\n';
  if (hasPwd) {
    fs.writeFileSync(pwdEnvFile, Buffer.concat([Buffer.from(String(env.PWD), "utf8"), Buffer.from([0])]));
    script += 'IFS= read -r -d "" __pwd_value < "$3"; PWD="$__pwd_value"; export PWD\n';
  } else {
    script += "unset PWD\n";
  }
  if (hasPosix) {
    fs.writeFileSync(posixEnvFile, Buffer.concat([Buffer.from(String(env.POSIXLY_CORRECT), "utf8"), Buffer.from([0])]));
    script += 'IFS= read -r -d "" __posix_value < "$4"; POSIXLY_CORRECT="$__posix_value"; export POSIXLY_CORRECT\n';
  } else {
    script += "unset POSIXLY_CORRECT\n";
  }
  script +=
    'mapfile -d "" -t __pwd_args < "$1"\n' +
    'exec -a "$2" /usr/bin/pwd "${__pwd_args[@]}"' +
    (closeStdout ? " 1>&-" : "");
  const result = spawnSync(bash, ["-c", script, "pwd", argFile, argv0, pwdEnvFile, posixEnvFile, posixCwd], {
    cwd: work,
    env: spawnEnv,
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

const gnuBaseEnv = { ...process.env, LC_ALL: "C", LANG: "C", TZ: "UTC" };
for (const name of ["PWD", "POSIXLY_CORRECT", "LANGUAGE", "LC_MESSAGES", "LC_CTYPE"]) delete gnuBaseEnv[name];

function resolveGnuPwd() {
  if (bash === null) return null;
  if (process.platform !== "win32" && !fs.existsSync("/usr/bin/pwd")) return null;
  const probe = runGnuRaw(["--version"], "pwd", "/", gnuBaseEnv);
  if (probe === null || probe.status !== 0) return null;
  const text = probe.stdout.toString("utf8");
  if (!text.startsWith("pwd (GNU coreutils)")) return null;
  const match = /pwd \(GNU coreutils\)\s+(\d+\.\d+(?:\.\d+)?)/.exec(text);
  return {
    version: match ? match[1] : "",
    majorMinor: match ? match[1] : "",
    run: (args, argv0, cwd, env, closeStdout = false) => runGnuRaw(args, argv0, cwd, env, closeStdout),
  };
}
const gnu = resolveGnuPwd();

let posixWork = work;
if (gnu !== null) {
  const probe = spawnSync(bash, ["-c", 'cd "$1" && /usr/bin/pwd -P', "x", work], {
    cwd: work,
    env: gnuBaseEnv,
    encoding: "utf8",
    timeout: 30000,
  });
  if (probe.status === 0) posixWork = probe.stdout.replace(/\r?\n$/u, "");
}

/* 5. 用例与夹具。 */
const cases = [];
const add = (name, args, options = {}) =>
  cases.push({ name, args, cwd: "", fixture: [], env: {}, ...options });

const baseFixture = [
  { dir: "sub" },
  { dir: ".hidden" },
  { dir: "other" },
  { file: "file", body: "x" },
];
const slashPwd = { PWD: "{SB}/sub/" };

/* 5.1 基本物理/逻辑路径与 PWD 文字/stat 校验。 */
add("default-no-pwd", [], { cwd: "sub", fixture: baseFixture });
add("default-valid-pwd", [], { cwd: "sub", fixture: baseFixture, env: { PWD: "{SB}/sub" } });
add("P-valid-pwd", ["-P"], { cwd: "sub", fixture: baseFixture, env: { PWD: "{SB}/sub/" } });
add("L-valid-pwd", ["-L"], { cwd: "sub", fixture: baseFixture, env: { PWD: "{SB}/sub" } });
add("L-pwd-trailing", ["-L"], { cwd: "sub", fixture: baseFixture, env: { PWD: "{SB}/sub/" } });
add("L-pwd-double-trailing", ["-L"], { cwd: "sub", fixture: baseFixture, env: { PWD: "{SB}/sub//" } });
add("L-pwd-internal-double", ["-L"], { cwd: "sub", fixture: baseFixture, env: { PWD: "{SB}//sub" } });
add("L-pwd-dot", ["-L"], { cwd: "sub", fixture: baseFixture, env: { PWD: "{SB}/sub/." } });
add("L-pwd-dotdot", ["-L"], { cwd: "sub", fixture: baseFixture, env: { PWD: "{SB}/other/../sub" } });
add("L-pwd-dot-slash", ["-L"], { cwd: "sub", fixture: baseFixture, env: { PWD: "{SB}/sub/./" } });
add("L-pwd-dotdot-slash", ["-L"], { cwd: "sub", fixture: baseFixture, env: { PWD: "{SB}/sub/../sub" } });
add("L-pwd-parent", ["-L"], { cwd: "sub", fixture: baseFixture, env: { PWD: "{SB}" } });
add("L-pwd-file", ["-L"], { cwd: "sub", fixture: baseFixture, env: { PWD: "{SB}/file" } });
add("L-pwd-missing", ["-L"], { cwd: "sub", fixture: baseFixture, env: { PWD: "{SB}/nope" } });
add("L-pwd-relative", ["-L"], { cwd: "sub", fixture: baseFixture, env: { PWD: "sub" } });
add("L-pwd-dot-only", ["-L"], { cwd: "sub", fixture: baseFixture, env: { PWD: "." } });
add("L-pwd-dotdot-only", ["-L"], { cwd: "sub", fixture: baseFixture, env: { PWD: ".." } });
add("L-pwd-empty", ["-L"], { cwd: "sub", fixture: baseFixture, env: { PWD: "" } });
add("L-no-pwd", ["-L"], { cwd: "sub", fixture: baseFixture });
add("L-pwd-dotname", ["-L"], { cwd: ".hidden", fixture: baseFixture, env: { PWD: "{SB}/.hidden" } });
add("L-pwd-dotname-trailing", ["-L"], { cwd: ".hidden", fixture: baseFixture, env: { PWD: "{SB}/.hidden/" } });
add("L-pwd-symlink", ["-L"], {
  cwd: "sub",
  fixture: [...baseFixture, { link: "link", target: "sub" }],
  env: { PWD: "{SB}/link" },
});
add("P-ignores-pwd-symlink", ["-P"], {
  cwd: "sub",
  fixture: [...baseFixture, { link: "link", target: "sub" }],
  env: { PWD: "{SB}/link" },
});

/* 5.2 默认 -P、POSIXLY_CORRECT、选项顺序与长前缀。 */
add("default-no-posix", [], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("default-posix-1", [], { cwd: "sub", fixture: baseFixture, env: { ...slashPwd, POSIXLY_CORRECT: "1" } });
add("default-posix-empty", [], { cwd: "sub", fixture: baseFixture, env: { ...slashPwd, POSIXLY_CORRECT: "" } });
add("L-explicit", ["-L"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("P-explicit", ["-P"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("cluster-LP", ["-LP"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("cluster-PL", ["-PL"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("order-L-P", ["-L", "-P"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("order-P-L", ["-P", "-L"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("long-logical", ["--logical"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("long-physical", ["--physical"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("long-prefix-l", ["--l"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("long-prefix-logi", ["--logi"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("long-prefix-p", ["--p"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("long-prefix-phys", ["--phys"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("long-order-logical-physical", ["--logical", "--physical"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("long-order-physical-logical", ["--physical", "--logical"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("cluster-many", ["-LPLPLP"], { cwd: "sub", fixture: baseFixture, env: slashPwd });

/* 5.3 选项置换、POSIX 停止、-- 与多余操作数。 */
add("operand-then-P", ["foo", "-P"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("operand-then-P-posix", ["foo", "-P"], { cwd: "sub", fixture: baseFixture, env: { ...slashPwd, POSIXLY_CORRECT: "1" } });
add("operand-then-help", ["foo", "--help"], { cwd: "sub", fixture: baseFixture, env: slashPwd, text: true });
add("operand-then-help-posix", ["foo", "--help"], { cwd: "sub", fixture: baseFixture, env: { ...slashPwd, POSIXLY_CORRECT: "1" } });
add("operand-then-bad", ["foo", "--bogus"], { cwd: "sub", fixture: baseFixture, env: slashPwd, getoptError: true });
add("operand-then-bad-posix", ["foo", "--bogus"], { cwd: "sub", fixture: baseFixture, env: { ...slashPwd, POSIXLY_CORRECT: "1" } });
add("operand-before-ddash", ["foo", "--", "-P"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("operand-before-ddash-posix", ["foo", "--", "-P"], { cwd: "sub", fixture: baseFixture, env: { ...slashPwd, POSIXLY_CORRECT: "1" } });
add("ddash-option", ["--", "-P"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("ddash-option-posix", ["--", "-P"], { cwd: "sub", fixture: baseFixture, env: { ...slashPwd, POSIXLY_CORRECT: "1" } });
add("ddash-help", ["--", "--help"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("extra-one", ["foo"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("extra-two", ["foo", "bar"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("lone-dash", ["-"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("empty-operand", [""], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("extra-special", ["a b", "a'b", "a\nb"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("operand-then-L", ["foo", "-L"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("help-before-bad", ["--help", "--bogus"], { text: true });
add("bad-before-help", ["--bogus", "--help"], { getoptError: true });
add("version-before-help", ["--version", "--help"], { text: true });
add("help-before-version", ["--help", "--version"], { text: true });

/* 5.4 getopt 文案、前缀、等号与空名字。错误文案只在 Windows 参考构建逐字节比对。 */
add("bad-short-x", ["-x"], { getoptError: true });
add("bad-short-cluster", ["-Lx"], { getoptError: true });
add("bad-short-after-P", ["-Pq"], { getoptError: true });
add("bad-short-question", ["-?"], { getoptError: true });
add("bad-short-equals", ["-L=x"], { getoptError: true });
add("bad-short-lower", ["-l"], { getoptError: true });
add("bad-long", ["--bogus"], { getoptError: true });
add("bad-long-eq", ["--bogus=x"], { getoptError: true });
add("ambiguous-empty", ["--=x"], { getoptError: true });
add("ambiguous-empty2", ["--="], { getoptError: true });
add("noarg-value", ["--logical=1"], { getoptError: true });
add("noarg-value-empty", ["--logical="], { getoptError: true });
add("noarg-abbrev-value", ["--logi=1"], { getoptError: true });
add("noarg-help-value", ["--help=1"], { getoptError: true });
add("noarg-version-value", ["--version="], { getoptError: true });
add("three-dash", ["---"], { getoptError: true });
add("overlong-long", ["--logicals"], { getoptError: true });
add("long-help-dash", ["--help-"], { getoptError: true });
add("long-upper", ["--LOGICAL"], { getoptError: true });
add("long-space-value", ["--logical", "x"], { cwd: "sub", fixture: baseFixture, env: slashPwd });
add("long-space-equals", ["--logical", "="], { cwd: "sub", fixture: baseFixture, env: slashPwd });

/* 参考构建特有：短选项粘连里的 '-' 转成长选项。非 Windows 只断言宿主期望。 */
add("cluster-dash-help", ["-L-help"], { referenceBuildOnly: true, hostShape: "help", hostUsage: "pwd" });
add("cluster-dash-h", ["-L-h"], { referenceBuildOnly: true, hostShape: "help", hostUsage: "pwd" });
add("cluster-dash-bogus", ["-L-bogus"], {
  referenceBuildOnly: true,
  hostExpected: { status: 1, stdout: "", stderr: "pwd: unknown option -- bogus\nTry 'pwd --help' for more information.\n" },
});
add("cluster-dashdash", ["-L--"], {
  referenceBuildOnly: true,
  hostExpected: { status: 1, stdout: "", stderr: "pwd: unknown option -- -\nTry 'pwd --help' for more information.\n" },
});
add("cluster-dash-help2", ["-L--help"], {
  referenceBuildOnly: true,
  hostExpected: { status: 1, stdout: "", stderr: "pwd: unknown option -- -help\nTry 'pwd --help' for more information.\n" },
});
add("cluster-dash-logical", ["-L-logical"], {
  referenceBuildOnly: true,
  cwd: "sub",
  fixture: baseFixture,
  env: slashPwd,
  hostExpected: { status: 0, stdout: "/sub/\n", stderr: "" },
});
add("cluster-dash-physical", ["-L-physical"], {
  referenceBuildOnly: true,
  cwd: "sub",
  fixture: baseFixture,
  env: slashPwd,
  hostExpected: { status: 0, stdout: "/sub\n", stderr: "" },
});
add("cluster-dash-version", ["-L-version"], { referenceBuildOnly: true, hostShape: "version" });
add("cluster-long-abbrev-eq", ["-L-logi=1"], {
  referenceBuildOnly: true,
  hostExpected: { status: 1, stdout: "", stderr: "pwd: option doesn't take an argument -- logi\nTry 'pwd --help' for more information.\n" },
});
add("cluster-long-empty-eq", ["-L-=x"], {
  referenceBuildOnly: true,
  hostExpected: { status: 1, stdout: "", stderr: "pwd: ambiguous option -- \nTry 'pwd --help' for more information.\n" },
});

/* 5.5 帮助、版本与 argv[0]。 */
add("help", ["--help"], { text: true });
add("version", ["--version"], { text: true });
add("help-prefix-h", ["--h"], { text: true });
add("help-prefix-he", ["--he"], { text: true });
add("version-prefix-v", ["--v"], { text: true });
add("version-prefix-versi", ["--versi"], { text: true });
add("help-with-operand", ["--help", "foo"], { text: true });
add("version-with-operand", ["--version", "foo"], { text: true });
add("argv0-help-foo", ["--help"], { argv0: "foo", text: true });
add("argv0-help-dir", ["--help"], { argv0: "dir/foo", text: true });
add("argv0-help-abs", ["--help"], { argv0: "/x/y/foo", text: true });
add("argv0-help-empty", ["--help"], { argv0: "", text: true });
add("argv0-version-foo", ["--version"], { argv0: "foo", text: true });
add("argv0-version-abs", ["--version"], { argv0: "/x/y/foo", text: true });
add("argv0-extra-dir", ["x"], { argv0: "dir/foo" });
add("argv0-getopt-short", ["-q"], { argv0: "dir/name", getoptError: true });
add("argv0-getopt-long", ["--bogus"], { argv0: "dir/name", getoptError: true });
add("argv0-noarg", ["--logical=1"], { argv0: "dir/name", getoptError: true });
add("argv0-empty-short", ["-q"], { argv0: "", getoptError: true });
add("argv0-trailing-slash", ["-q"], { argv0: "dir/", getoptError: true });
add("argv0-exe-help", ["--help"], {
  argv0: "PWD.EXE",
  text: true,
  referenceBuildOnly: true,
  hostShape: "help",
  hostUsage: "PWD",
});
add("argv0-exe-version", ["--version"], { argv0: "PWD.EXE", text: true });
add("argv0-exe-extra", ["x"], {
  argv0: "dir/name.exe",
  referenceBuildOnly: true,
  hostExpected: { status: 0, stdout: "/\n", stderr: "dir/name: ignoring non-option arguments\n" },
});
add("argv0-exe-getopt", ["-q"], { argv0: "dir/name.exe", getoptError: true });
add("argv0-exe-noarg", ["--logical=1"], { argv0: "dir/name.exe", getoptError: true });

/* 5.6 根目录与 PWD="//" / "///"。 */
add("root-default", [], { gnuRoot: true });
add("root-L-pwd-root", ["-L"], { gnuRoot: true, env: { PWD: "/" } });
add("root-L-pwd-double", ["-L"], {
  gnuRoot: true,
  env: { PWD: "//" },
  msysDiffers: true,
  hostExpected: { status: 0, stdout: "//\n", stderr: "" },
  gnuExpected: { status: 0, stdout: "/\n", stderr: "" },
});
add("root-L-pwd-triple", ["-L"], { gnuRoot: true, env: { PWD: "///" } });
add("root-L-pwd-dot", ["-L"], { gnuRoot: true, env: { PWD: "/." } });
add("root-L-pwd-dotdot", ["-L"], { gnuRoot: true, env: { PWD: "/.." } });
add("root-L-pwd-tmp", ["-L"], { gnuRoot: true, env: { PWD: "/tmp" } });
add("root-P-pwd-double", ["-P"], { gnuRoot: true, env: { PWD: "//" } });
add("root-default-posix-triple", [], { gnuRoot: true, env: { PWD: "///", POSIXLY_CORRECT: "1" } });

/* 5.7 超过 8192 字节的物理 cwd：真实长目录与注入长串对照。 */
const deepParts = Array.from({ length: DEEP_DEPTH }, () => SEGMENT);
const deepRel = deepParts.join("/");
add("long-cwd-over-8192", [], {
  cwd: deepRel,
  fixture: [{ deep: { depth: DEEP_DEPTH, name: SEGMENT } }],
  fixtureHost: [],
  hostCwd: "/",
  longDepth: DEEP_DEPTH,
});

/* 6. GNU 与宿主逐用例对照。 */
function substitute(value, gnuSide, posixSandbox) {
  return String(value).replaceAll("{SB}", gnuSide ? posixSandbox : "");
}
function createFixtures(sandbox, fixture) {
  for (const item of fixture) {
    if (item.dir !== undefined) {
      fs.mkdirSync(path.join(sandbox, item.dir), { recursive: true });
    } else if (item.file !== undefined) {
      const full = path.join(sandbox, item.file);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, item.body ?? "");
    } else if (item.deep !== undefined) {
      let current = sandbox;
      for (let index = 0; index < item.deep.depth; index += 1) {
        current = path.join(current, item.deep.name);
        fs.mkdirSync(current);
      }
    }
  }
  for (const item of fixture) {
    if (item.link !== undefined) {
      const full = path.join(sandbox, item.link);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      const target = path.resolve(sandbox, item.target);
      try {
        fs.symlinkSync(target, full, process.platform === "win32" ? "junction" : "dir");
      } catch (error) {
        if (process.platform !== "win32") throw error;
        fs.symlinkSync(target, full, "dir");
      }
    }
  }
}

const exactText = gnu !== null && gnu.majorMinor === "8.32";
const exactGetopt = exactText && process.platform === "win32";
function hostExpectedFor(testCase, actual) {
  if (testCase.hostShape === "help") {
    assert.equal(actual.status, 0, `${testCase.name} 帮助退出码`);
    assert.equal(actual.stderr.length, 0, `${testCase.name} 帮助 stderr 应为空`);
    assert.ok(
      actual.stdout.toString("utf8").startsWith(`Usage: ${testCase.hostUsage} [OPTION]...\n`),
      `${testCase.name} 帮助开头不符：${JSON.stringify(actual.stdout.toString("utf8").slice(0, 80))}`,
    );
    return;
  }
  if (testCase.hostShape === "version") {
    assert.equal(actual.status, 0, `${testCase.name} 版本退出码`);
    assert.equal(actual.stderr.length, 0, `${testCase.name} 版本 stderr 应为空`);
    assert.ok(actual.stdout.toString("utf8").startsWith("pwd (GNU coreutils) 8.32\n"), `${testCase.name} 版本开头不符`);
    return;
  }
  const expected = testCase.hostExpected;
  assert.ok(expected, `${testCase.name} 缺少 hostExpected`);
  assert.equal(actual.status, expected.status, `${testCase.name} 宿主退出码`);
  assert.deepEqual(actual.stdout, Buffer.from(expected.stdout, "utf8"), `${testCase.name} 宿主 stdout`);
  assert.deepEqual(actual.stderr, Buffer.from(expected.stderr, "utf8"), `${testCase.name} 宿主 stderr`);
}

let compared = 0;
let hostOnly = 0;
let skipped = 0;
let platformHost = 0;
let caseIndex = 0;
const safeName = (value) => value.replace(/[^a-z0-9]/gi, "_");

for (const testCase of cases) {
  caseIndex += 1;
  const tag = `${caseIndex}-${safeName(testCase.name)}`;
  const sandboxGnu = fs.mkdtempSync(path.join(work, tag + "-gnu-"));
  const sandboxHost = fs.mkdtempSync(path.join(work, tag + "-host-"));
  createFixtures(sandboxGnu, testCase.fixture);
  createFixtures(sandboxHost, testCase.fixtureHost ?? testCase.fixture);

  const posixSandbox = posixWork + "/" + path.basename(sandboxGnu);
  const gnuPosixCwd = testCase.gnuRoot
    ? "/"
    : posixSandbox + (testCase.cwd === "" ? "" : "/" + testCase.cwd);
  const hostCwd = testCase.gnuRoot ? "/" : testCase.hostCwd ?? (testCase.cwd === "" ? "/" : "/" + testCase.cwd);

  const hostEnv = { LC_ALL: "C", TZ: "UTC" };
  for (const [name, value] of Object.entries(testCase.env)) hostEnv[name] = substitute(value, false, posixSandbox);
  const hostResult = runHost(testCase.args, sandboxHost, {
    argv0: testCase.argv0 ?? "pwd",
    cwd: hostCwd,
    env: hostEnv,
    fail: testCase.fail,
    detached: testCase.detached,
    cwdFail: testCase.cwdFail,
    cwdCustom: Object.prototype.hasOwnProperty.call(testCase, "cwdCustom") ? testCase.cwdCustom : undefined,
    longDepth: testCase.longDepth,
    failText: testCase.failText === true,
    failFlush: testCase.failFlush === true,
  });

  /* 只在 Windows 有意义的参考构建专有行为，在别的平台断言宿主期望后跳过 GNU。 */
  if (testCase.referenceBuildOnly === true && process.platform !== "win32") {
    hostExpectedFor(testCase, hostResult);
    platformHost += 1;
    continue;
  }
  /* POSIX 语义下 "//" 在根上解析成根；Windows 的 MSYS 参考相反，记录为平台差异。 */
  if (testCase.msysDiffers === true && process.platform === "win32") {
    assert.equal(hostResult.status, testCase.hostExpected.status, `${testCase.name} 宿主退出码`);
    assert.deepEqual(hostResult.stdout, Buffer.from(testCase.hostExpected.stdout, "utf8"), `${testCase.name} 宿主 stdout`);
    assert.deepEqual(hostResult.stderr, Buffer.from(testCase.hostExpected.stderr, "utf8"), `${testCase.name} 宿主 stderr`);
    if (gnu !== null) {
      const raw = gnu.run(testCase.args, testCase.argv0 ?? "pwd", "/", { ...gnuBaseEnv, ...testCase.env });
      assert.equal(raw.status, testCase.gnuExpected.status, `${testCase.name} GNU 退出码`);
      assert.deepEqual(raw.stdout, Buffer.from(testCase.gnuExpected.stdout, "utf8"), `${testCase.name} GNU stdout`);
      assert.deepEqual(raw.stderr, Buffer.from(testCase.gnuExpected.stderr, "utf8"), `${testCase.name} GNU stderr`);
      compared += 1;
    } else {
      skipped += 1;
    }
    continue;
  }
  if (gnu === null) {
    skipped += 1;
    continue;
  }

  const gnuEnv = { ...gnuBaseEnv };
  for (const [name, value] of Object.entries(testCase.env)) gnuEnv[name] = substitute(value, true, posixSandbox);
  const gnuResult = gnu.run(testCase.args, testCase.argv0 ?? "pwd", gnuPosixCwd, gnuEnv);
  assert.ok(gnuResult.status !== null, `${testCase.name} GNU 退出异常`);
  const label = `pwd ${testCase.args.map((arg) => JSON.stringify(arg)).join(" ")}（${testCase.name}）`;
  assert.equal(hostResult.status, gnuResult.status, `${label} 退出码不同`);

  const normalize = (buffer) => {
    if (testCase.gnuRoot) return buffer;
    let text = buffer.toString("utf8");
    text = text.split(posixSandbox + "/").join("/");
    text = text.split(posixSandbox).join("/");
    return Buffer.from(text, "utf8");
  };
  const gnuStdout = normalize(gnuResult.stdout);
  const gnuStderr = normalize(gnuResult.stderr);

  if (testCase.text === true) {
    if (exactText) {
      assert.deepEqual(
        hostResult.stdout,
        gnuStdout,
        `${label} stdout 不同：${JSON.stringify(hostResult.stdout.toString("utf8"))} != ${JSON.stringify(gnuStdout.toString("utf8"))}`,
      );
      assert.deepEqual(hostResult.stderr, gnuStderr, `${label} stderr 不同`);
    } else {
      assert.ok(hostResult.stdout.length > 0, `${label} 宿主帮助/版本应为非空`);
      assert.equal(hostResult.stderr.length, 0, `${label} 宿主 stderr 应为空`);
    }
    compared += 1;
    continue;
  }
  assert.deepEqual(
    hostResult.stdout,
    gnuStdout,
    `${label} stdout 不同：${JSON.stringify(hostResult.stdout.toString("utf8"))} != ${JSON.stringify(gnuStdout.toString("utf8"))}`,
  );
  if (testCase.getoptError === true && !exactGetopt) {
    assert.equal(hostResult.stderr.length > 0, gnuStderr.length > 0, `${label} 是否写 stderr 不同`);
    compared += 1;
    continue;
  }
  assert.deepEqual(
    hostResult.stderr,
    gnuStderr,
    `${label} stderr 不同：${JSON.stringify(hostResult.stderr.toString("utf8"))} != ${JSON.stringify(gnuStderr.toString("utf8"))}`,
  );
  compared += 1;
}

/* 7. 宿主专项：物理 cwd 的各种返回形态、cwd 不可得/回退/权限与删除场景。 */
const hostOnlyCases = [
  {
    name: "host-cwd-trailing",
    args: [],
    options: { cwd: "/sub", cwdCustom: "/sub/" },
    fixture: [{ dir: "sub" }],
    expected: { status: 0, stdout: "/sub/\n", stderr: "" },
  },
  {
    name: "host-cwd-double-leading",
    args: [],
    options: { cwd: "/sub", cwdCustom: "//sub" },
    fixture: [{ dir: "sub" }],
    expected: { status: 0, stdout: "//sub\n", stderr: "" },
  },
  {
    name: "host-cwd-multiple",
    args: [],
    options: { cwd: "/a", cwdCustom: "/a//b/" },
    fixture: [{ dir: "a/b" }],
    expected: { status: 0, stdout: "/a//b/\n", stderr: "" },
  },
  {
    name: "host-cwd-relative",
    args: [],
    options: { cwd: "/", cwdCustom: "sub" },
    fixture: [{ dir: "sub" }],
    expected: { status: 0, stdout: "sub\n", stderr: "" },
  },
  {
    name: "host-cwd-root-double",
    args: [],
    options: { cwd: "/", cwdCustom: "//" },
    expected: { status: 0, stdout: "//\n", stderr: "" },
  },
  {
    name: "host-cwd-empty-root",
    args: [],
    options: { cwd: "/", cwdCustom: "" },
    expected: { status: 0, stdout: "/\n", stderr: "" },
  },
  {
    name: "host-cwd-empty-sub",
    args: [],
    options: { cwd: "/sub", cwdCustom: "" },
    fixture: [{ dir: "sub" }],
    expected: { status: 0, stdout: "/sub\n", stderr: "" },
  },
  {
    name: "host-cwd-fail-robust",
    args: [],
    options: { cwd: "/sub", cwdFail: -13 },
    fixture: [{ dir: "sub" }],
    expected: { status: 0, stdout: "/sub\n", stderr: "" },
  },
  {
    name: "host-cwd-fail-root",
    args: [],
    options: { cwd: "/", cwdFail: -2 },
    expected: { status: 0, stdout: "/\n", stderr: "" },
  },
  {
    name: "host-cwd-too-long-fallback",
    args: [],
    options: { cwd: "/sub", cwdFail: -34 },
    fixture: [{ dir: "sub" }],
    expected: { status: 0, stdout: "/sub\n", stderr: "" },
  },
  {
    name: "host-L-valid-pwd-with-cwd-fail",
    args: ["-L"],
    options: { cwd: "/sub", cwdFail: -13, env: { PWD: "/sub/" } },
    fixture: [{ dir: "sub" }],
    expected: { status: 0, stdout: "/sub/\n", stderr: "" },
  },
  {
    name: "host-P-ignores-pwd-with-cwd-fail",
    args: ["-P"],
    options: { cwd: "/sub", cwdFail: -13, env: { PWD: "/sub/" } },
    fixture: [{ dir: "sub" }],
    expected: { status: 0, stdout: "/sub\n", stderr: "" },
  },
  {
    name: "host-L-invalid-pwd-with-cwd-fail",
    args: ["-L"],
    options: { cwd: "/sub", cwdFail: -13, env: { PWD: "/sub/." } },
    fixture: [{ dir: "sub" }],
    expected: { status: 0, stdout: "/sub\n", stderr: "" },
  },
  {
    name: "host-cwd-deleted",
    args: [],
    options: { cwd: "/gone", cwdFail: -2, detached: { path: "/gone", dev: 999n, ino: 999999n } },
    expected: {
      status: 1,
      stdout: "",
      stderr: "pwd: couldn't find directory entry in '..' with matching i-node\n",
    },
  },
  {
    name: "host-cwd-root-stat-denied",
    args: [],
    options: { cwd: "/", cwdFail: -13, fail: { stat: { "/": -13 } } },
    expected: { status: 1, stdout: "", stderr: "pwd: failed to get attributes of '/': Permission denied\n" },
  },
  {
    name: "host-cwd-stat-dot-denied",
    args: [],
    options: { cwd: "/denied/child", cwdFail: -13, fail: { stat: { "/denied/child": -13 } } },
    fixture: [{ dir: "denied/child" }],
    expected: { status: 1, stdout: "", stderr: "pwd: failed to stat '.': Permission denied\n" },
  },
  {
    name: "host-cwd-list-denied",
    args: [],
    options: { cwd: "/denied/child", cwdFail: -13, fail: { list: { "/denied": -13 } } },
    fixture: [{ dir: "denied/child" }],
    expected: { status: 1, stdout: "", stderr: "pwd: cannot open directory '..': Permission denied\n" },
  },
  {
    name: "host-cwd-chdir-denied",
    args: [],
    options: { cwd: "/denied/child", cwdFail: -13, fail: { chdir: { "/denied": -13 } } },
    fixture: [{ dir: "denied/child" }],
    expected: { status: 1, stdout: "", stderr: "pwd: failed to chdir to '..': Permission denied\n" },
  },
  {
    name: "host-cwd-parent-stat-denied",
    args: [],
    options: { cwd: "/denied/child", cwdFail: -13, fail: { stat: { "/denied": -13 } } },
    fixture: [{ dir: "denied/child" }],
    expected: { status: 1, stdout: "", stderr: "pwd: failed to stat '..': Permission denied\n" },
  },
];
for (const testCase of hostOnlyCases) {
  const sandbox = fs.mkdtempSync(path.join(work, "hostonly-" + safeName(testCase.name) + "-"));
  createFixtures(sandbox, testCase.fixture ?? []);
  const result = runHost(testCase.args, sandbox, testCase.options);
  const label = `宿主专项 ${testCase.name}`;
  assert.equal(result.status, testCase.expected.status, `${label} 退出码`);
  assert.deepEqual(result.stdout, Buffer.from(testCase.expected.stdout, "utf8"), `${label} stdout`);
  assert.deepEqual(result.stderr, Buffer.from(testCase.expected.stderr, "utf8"), `${label} stderr`);
  hostOnly += 1;
}

/* 8. stdout 写失败 / flush 失败；GNU 用关闭 fd 1 对照，只比退出码、空 stdout 与前缀。 */
const writeFailCases = [
  { name: "write-normal-text", args: [], failText: true, failFlush: false },
  { name: "write-normal-flush", args: [], failText: false, failFlush: true },
  { name: "write-normal-both", args: [], failText: true, failFlush: true },
  { name: "write-help-text", args: ["--help"], failText: true, failFlush: false },
  { name: "write-help-flush", args: ["--help"], failText: false, failFlush: true },
  { name: "write-version-flush", args: ["--version"], failText: false, failFlush: true },
  { name: "write-extra-flush", args: ["foo"], failText: false, failFlush: true, warning: true },
];
let writeFailCompared = 0;
for (const testCase of writeFailCases) {
  const sandboxGnu = fs.mkdtempSync(path.join(work, safeName(testCase.name) + "-gnu-"));
  const sandboxHost = fs.mkdtempSync(path.join(work, safeName(testCase.name) + "-host-"));
  const hostResult = runHost(testCase.args, sandboxHost, {
    cwd: "/",
    env: { LC_ALL: "C", TZ: "UTC" },
    failText: testCase.failText,
    failFlush: testCase.failFlush,
  });
  assert.equal(hostResult.status, 1, `${testCase.name} 宿主退出码应为 1`);
  assert.equal(hostResult.stdout.length, 0, `${testCase.name} 宿主 stdout 应为空`);
  const expectedStderr = testCase.warning === true
    ? "pwd: ignoring non-option arguments\npwd: write error\n"
    : "pwd: write error\n";
  assert.equal(hostResult.stderr.toString("utf8"), expectedStderr, `${testCase.name} 宿主写错误诊断`);
  if (gnu !== null) {
    const expected = gnu.run(testCase.args, "pwd", "/", gnuBaseEnv, true);
    assert.equal(expected.status, 1, `${testCase.name} GNU 退出码应为 1`);
    assert.equal(expected.stdout.length, 0, `${testCase.name} GNU stdout 应为空`);
    const message = expected.stderr.toString("utf8");
    const prefix = testCase.warning === true
      ? "pwd: ignoring non-option arguments\npwd: write error"
      : "pwd: write error";
    assert.ok(message.startsWith(prefix), `${testCase.name} GNU 应报 write error：${JSON.stringify(message)}`);
    writeFailCompared += 1;
  }
}

/* 找不到 GNU pwd 时至少跑一个宿主自检。 */
if (gnu === null) {
  const sandbox = fs.mkdtempSync(path.join(work, "smoke-"));
  fs.mkdirSync(path.join(sandbox, "sub"));
  const result = runHost([], sandbox, { cwd: "/sub", env: { LC_ALL: "C", TZ: "UTC" } });
  assert.equal(result.status, 0);
  assert.deepEqual(result.stdout, Buffer.from("/sub\n", "utf8"));
  assert.equal(result.stderr.length, 0);
}

let summary;
if (gnu === null) {
  summary =
    `pwd-gnu: Plan/legacy 编译、宿主执行与 ${hostOnly} 个宿主专项、${writeFailCases.length} 个写失败自检通过；` +
    `未找到 GNU pwd 或可控制 argv[0] 的 bash，跳过 ${skipped} 个对照用例`;
} else {
  summary =
    `pwd-gnu: Plan/legacy 编译、宿主执行与 ${compared} 个 GNU 对照用例、${hostOnly} 个宿主专项、` +
    `${platformHost} 个平台专项${writeFailCompared > 0 ? `、${writeFailCompared} 个写失败对照` : ""}通过` +
    `（GNU ${gnu.version}，LC_ALL=C${skipped > 0 ? `，跳过 ${skipped} 个平台/缺参考用例` : ""}）`;
}
removeTree(work);
console.log(summary);
