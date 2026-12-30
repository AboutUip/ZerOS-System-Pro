/**
 * rmdir.obr 的 GNU 对照回归（只针对本任务）。
 *
 * 1. 用 Toolchain/Build/Plan.mjs 取 bin/rmdir 的 sources/flags，真编译原文件；
 *    另按任务要求用同一份 flags 加 --legacy 再编一次。文件头注释不作规格，
 *    以 GNU coreutils 8.32 的实测为准：Windows 用 Git Bash 的 /usr/bin/rmdir，
 *    Linux 用 /usr/bin/rmdir。
 * 2. 把 rmdir.obr 复制成只替换 OS 边界的主机变体：#DYN 与 stdout/stderr/exit/
 *    env/fs.info/fs.ops/fs.directory 的导入去掉，补 rmdirhost.mr 与桩实现；
 *    再经 Zcp3Core/ZbinRuntime 真执行编出的 ZCP3 机器码。桩把 svc 组 7 的
 *    stat/rmdir-only/list 操作桥到每个用例自己的 mkdtemp 沙箱：虚拟根就是
 *    沙箱目录，路径按组件解析（中间组件缺失报 ENOENT、非目录报 ENOTDIR，
 *    .. 越过虚拟根按 ENOENT 处理），rmdir-only 操作等价于宿主 rmdir，绝不
 *    unlink 文件。stdout/stderr/退出码都从窗口读原始字节。
 * 3. GNU 参考：Windows 从 process.env.ProgramFiles 推导 Git Bash，Linux 找
 *    /bin/bash 或 /usr/bin/bash；参数用 NUL 分隔文件交给 bash，再
 *    exec -a rmdir /usr/bin/rmdir，LC_ALL=C、LANG=C。每个用例 GNU 与宿主
 *    各用一份新沙箱和受控 cwd；逐字节比较 stdout/stderr/退出码，并比较执行后
 *    的文件树。路径参数用 {SB} 占位表示“GNU 沙箱的 POSIX 绝对路径 / 宿主
 *    虚拟根”，输出把 GNU 沙箱前缀归一化后比较。
 *    找不到 GNU rmdir 时明确跳过对照，仍跑 Plan/legacy 编译、宿主专项和
 *    宿主自检，并打印跳过数。
 * 4. 平台/版本敏感项：Git Bash 8.32 的 getopt 诊断是 MSYS 风格（unknown
 *    option -- x、ambiguous option -- x、option doesn't take an argument -- x），
 *    Linux glibc 的 8.32 文案不同；根 "/" 或 "//" 在 Git Bash 报 Permission
 *    denied、在 Linux 报 Device or resource busy。测试在非 win32 上只比较
 *    退出码和“是否写 stderr”，其余文本在 8.32 下逐字节比较；非 8.32 版本只比
 *    退出码、输出是否存在与文件树。
 * 5. 权限（EACCES）、EBUSY、EEXIST、强制 ENOENT 等平台或时序不可靠的情形，
 *    另设宿主专项：桥只对指定虚拟路径注入状态码，断言文案、退出码、保留树，
 *    并核对 --ignore-fail-on-non-empty 对 ENOTEMPTY/EEXIST 与“非空目录上的
 *    EACCES/EBUSY”忽略、对空目录 EACCES、ENOENT、ENOTDIR 不忽略，以及顶层
 *    被忽略时不再进入 -p 父链、父目录被忽略时悄悄停止。还核对文件、"."、
 *    ".."、根和空串在调用会删节点的接口前就被拦截（桥调用日志里没有 rmdir）。
 *
 * 已知能力边界（文件头也写了）：ZerOS 没有符号链接，obr.fs.info::Kind 也
 * 没有符号链接种类，所以“GNU 对指向目录的符号链接报 Not a directory”无法在
 * 宿主变体里从真实 ZerOS 元数据得到，不在对照用例内。宿主桥的 rmdir-only
 * 操作本身也不会删文件。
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

const target = guestTargets(repo).find((item) => item.id === "bin/rmdir");
assert.ok(target, "Plan.mjs 里必须有 bin/rmdir");

fs.mkdirSync(path.join(repo, "dev", "tmp"), { recursive: true });
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "rmdir-gnu-"));
function loosen(root) {
  let st;
  try { st = fs.lstatSync(root); } catch { return; }
  if (st.isDirectory()) {
    try { fs.chmodSync(root, 0o700); } catch { /* 尽力而为 */ }
    let names = [];
    try { names = fs.readdirSync(root); } catch { names = []; }
    for (const name of names) loosen(path.join(root, name));
  } else {
    try { fs.chmodSync(root, 0o600); } catch { /* Windows 无 POSIX mode */ }
  }
}
function removeTree(root) {
  try { loosen(root); } catch { /* 尽力而为 */ }
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 退出阶段尽力而为 */ }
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

/* 1. Plan flags 真编译原文件；旧后端只要求能编。 */
compile(target.sources, target.flags, path.join(work, "rmdir-plan.bin"), "Plan flags 原文件");
compile(target.sources, [...target.flags, "--legacy"], path.join(work, "rmdir-legacy.bin"), "--legacy 原文件");

/* 2. 生成只替换 OS 边界的主机变体。 */
const rmdirSource = path.join(repo, "ZerOS-PRO/Resource/Bin/rmdir.obr");
let source = fs.readFileSync(rmdirSource, "utf8");
const beforeStrip = source;
source = source
  .split("\n")
  .filter((line) => line.trim() !== "#DYN")
  .filter((line) => !/^import obr\.(sys\.(stdout|stderr)|proc\.exit|env\.env|fs\.(info|ops|directory));/.test(line.trim()))
  .join("\n");
assert.notEqual(source, beforeStrip, "rmdir.obr 的 #DYN/OS 导入形态变了，宿主变体需要同步");
assert.ok(source.includes("import obr.sys.status;"), "rmdir.obr 应保留 obr.sys.status 的纯声明导入");
source = source.replace(
  "import obr.sys.status;",
  "import obr.sys.status;\nimport memory;\nimport obr.text.text;\nimport rmdirhost;\nimport obr.sys.os;",
);

/* 宿主头：只声明 rmdir.obr 真正用到的公开接口与类型。 */
const rmdirhostMr = String.raw`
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
namespace ops {
@Fails deRfun remove(string path): void;
}
}
namespace obr {
namespace directory {
@Fails deRfun names(string path): list[string];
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
fs.writeFileSync(path.join(work, "rmdirhost.mr"), rmdirhostMr);

/*
 * 宿主桩。约定与 rm-gnu/mktemp-gnu 相同：窗口起点 HOME=0x2000000，窗口内偏移
 * 直接加在 HOME 上；桥接 svc 用组 7：op 1 stat/lstat、op 2 rmdir-only、op 3 列名。
 * 路径由 obr::text::encode 按相邻 8 位写进 hHome+hPath，末尾补 0。
 * 列名结果按 “u64 条数，然后每条 u64 长度 + 八位组（相邻 8 位）” 放回 hNames。
 * 输出区直接写窗口，stdout/stderr 由 runHost 读回。环境只用到 POSIXLY_CORRECT
 * 的“是否存在”；值本身不影响选项解析。
 */
const stubs = String.raw`
const long hHome = 33554432L;
const long hPath = 1048576L;
const long hStat = 1120000L;
const long hEnv = 1130496L;
const long hEnvSlot = 1300000L;
const long hScratch = 131072L;
const long hNames = 41943040L;
const long hOutUsed = 20971520L;
const long hOutData = 20971648L;
const long hErrUsed = 25165824L;
const long hErrData = 25165952L;
const long hHeapStart = 2097152L;
const long hHeapEnd = 19922944L;

deRfun hBridge(long op, long arg, long count): long {
  long env = hHome + hEnv;
  memory::store64(0x4f4252L, env);
  memory::store64(1L, env + 8L);
  memory::store64(0L, env + 16L);
  memory::store64(7L, env + 24L);
  memory::store64(op, env + 32L);
  memory::store64(0L, env + 40L);
  memory::store64(env + 96L, env + 48L);
  memory::store64(count, env + 56L);
  memory::store64(0L, env + 64L);
  memory::store64(0L, env + 72L);
  memory::store64(0L, env + 80L);
  memory::store64(0L, env + 88L);
  memory::store64(arg, env + 96L);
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

@Fails deRfun obr::info::stat(string path): obr::info::Info {
  long put = hPutPath(path);
  if (put != 0L) { throw fail.of((obr::status::Status)put); }
  long status = hBridge(1L, hHome + hPath, 1L);
  if (status != 0L) { throw fail.of((obr::status::Status)status); }
  obr::info::Info out;
  out.kind = (obr::info::Kind)memory::load64(hHome + hStat);
  out.size = memory::load64(hHome + hStat + 8L);
  out.mode = memory::load64(hHome + hStat + 16L);
  out.uid = memory::load64(hHome + hStat + 24L);
  out.gid = memory::load64(hHome + hStat + 32L);
  out.dev = memory::load64(hHome + hStat + 40L);
  out.ino = memory::load64(hHome + hStat + 48L);
  out.nlink = memory::load64(hHome + hStat + 56L);
  out.access = memory::load64(hHome + hStat + 64L);
  out.modify = memory::load64(hHome + hStat + 72L);
  out.change = memory::load64(hHome + hStat + 80L);
  out.context = "";
  return out;
}

@Fails deRfun obr::ops::remove(string path): void {
  long put = hPutPath(path);
  if (put != 0L) { throw fail.of((obr::status::Status)put); }
  long status = hBridge(2L, hHome + hPath, 1L);
  if (status != 0L) { throw fail.of((obr::status::Status)status); }
}

@Fails deRfun obr::directory::names(string path): list[string] {
  long put = hPutPath(path);
  if (put != 0L) { throw fail.of((obr::status::Status)put); }
  long status = hBridge(3L, hHome + hPath, 1L);
  if (status != 0L) { throw fail.of((obr::status::Status)status); }
  list[string] out = new list[string]();
  long count = memory::load64(hHome + hNames);
  long cursor = hHome + hNames + 8L;
  long at = 0L;
  while (at < count) {
    long len = memory::load64(cursor);
    long good = 0L;
    string name = obr::text::decode(cursor + 8L, len, &good);
    if (good != 1L) { throw fail.of(obr::status::Status::Io); }
    out.push(name);
    cursor = cursor + 8L + len * 8L;
    at = at + 1L;
  }
  return out;
}

@Fails deRfun obr::env::get(string name): string {
  if (obr::text::same(name, "POSIXLY_CORRECT") == 1L) {
    if (memory::load64(hHome + hEnvSlot) == 0L) {
      throw fail.of(obr::status::Status::Missing);
    }
    return "";
  }
  throw fail.of(obr::status::Status::Missing);
}

/* 把 text 的 UTF-8 八位组接到窗口里的 stdout 或 stderr 区。 */
deRfun hWriteText(long home, string text, long fd): long {
  int total = length(text);
  int at = 0;
  long written = 0L;
  while (at < total) {
    int take = total - at;
    if (take > 512) { take = 512; }
    string piece = text.sub(at, take);
    long bytes = obr::text::encode(home + hScratch, 4096L, piece);
    long k = 0L;
    while (k < bytes) {
      long value = memory::loadOctet(home + hScratch + k * 8L);
      if (value < 0L) { value = value + 256L; }
      long usedSlot = fd == 2L ? hErrUsed : hOutUsed;
      long dataSlot = fd == 2L ? hErrData : hOutData;
      long limit = fd == 2L ? 4194304L : 12582912L;
      long used = memory::load64(home + usedSlot);
      if (used < limit) {
        memory::storeOctet(value, home + dataSlot + used);
        memory::store64(used + 1L, home + usedSlot);
        written = written + 1L;
      }
      k = k + 1L;
    }
    at = at + take;
  }
  return written;
}

deRfun obr::stdout::text(string text): long {
  return hWriteText(hHome, text, 1L);
}

deRfun obr::stdout::flush(): long {
  return 0L;
}

deRfun obr::stderr::write(string text): long {
  return hWriteText(hHome, text, 2L);
}

deRfun obr::exit::once(long code): long {
  return code;
}
`;
const hostSource = path.join(work, "rmdir-host.obr");
fs.writeFileSync(hostSource, source + "\n" + stubs);
compile([hostSource], target.flags, path.join(work, "rmdir-host.bin"), "主机变体");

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
    sourcefile: "rmdir-linux-entry.ts",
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
const hostBytes = fs.readFileSync(path.join(work, "rmdir-host.bin"));

const HOME = 0x2000000;
const WINDOW = 64 * 1024 * 1024;
const ARGS = 524288;
const STDOUT_USED = 20971520;
const STDOUT_DATA = 20971648;
const STDERR_USED = 25165824;
const STDERR_DATA = 25165952;
const STAT_DATA = 1120000;
const ENV_SLOT = 1300000;
const NAMES_DATA = 41943040;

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
    case "EISDIR": return -21;
    case "ENOTEMPTY": return -39;
    case "EEXIST": return -17;
    case "EACCES": return -1;
    case "EPERM": return -1;
    case "EBUSY": return -16;
    case "ENAMETOOLONG": return -36;
    case "EINVAL": return -22;
    case "ENOSPC": return -28;
    default: return -5;
  }
}
/*
 * 虚拟路径 -> 沙箱内真实路径。按组件顺序解析，校验所有中间组件：
 * 中间缺失 ENOENT、中间不是目录 ENOTDIR（与内核在 .. 之前先走完路径一致）；
 * ".." 越过虚拟根时返回 escape，让宿主命令得到 ENOENT，绝不逃出沙箱。
 * 返回值里 norm 形如 /d、/a/b，用作注入键和调用日志。
 */
function resolveVirtual(root, virtualPath) {
  const raw = String(virtualPath);
  if (raw.length === 0) return { error: -2, norm: "/" };
  const trailing = raw.length > 1 && raw.endsWith("/");
  const parts = raw.split("/");
  let lastNormal = -1;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (part !== "" && part !== "." && part !== "..") lastNormal = index;
  }
  const stack = [];
  let real = root;
  let target = null;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (stack.length === 0) return { error: -2, norm: "/", escape: true };
      stack.pop();
      real = path.join(root, ...stack);
      continue;
    }
    const candidate = path.join(real, part);
    if (index < lastNormal) {
      let st;
      try { st = fs.lstatSync(candidate); } catch (error) { return { error: errnoCode(error), norm: "/" + [...stack, part].join("/") }; }
      if (!st.isDirectory()) return { error: -20, norm: "/" + [...stack, part].join("/") };
      if (st.isSymbolicLink()) return { error: -20, norm: "/" + [...stack, part].join("/") };
    }
    stack.push(part);
    real = candidate;
    target = candidate;
  }
  if (target === null) return { error: -2, norm: "/" + stack.join("/") };
  return { real: target, trailing, norm: "/" + stack.join("/") };
}
function setupFixture(dir, fixture) {
  for (const spec of fixture ?? []) {
    if (spec.dir !== undefined) fs.mkdirSync(path.join(dir, spec.dir), { recursive: true });
    else if (spec.file !== undefined) {
      const full = path.join(dir, spec.file);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, spec.body ?? "x");
    }
  }
}
function treeOf(dir) {
  const out = [];
  function walk(rel) {
    let names = [];
    try { names = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }); } catch { names = []; }
    for (const ent of names.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const item = rel ? rel + "/" + ent.name : ent.name;
      out.push((ent.isDirectory() ? "d " : ent.isSymbolicLink() ? "l " : "f ") + item);
      if (ent.isDirectory() && !ent.isSymbolicLink()) walk(item);
    }
  }
  walk("");
  return out.join("\n");
}
function runHost(args, sandbox, options = {}) {
  const window = new Uint8Array(WINDOW);
  const view = new DataView(window.buffer);
  const inject = options.inject ?? {};
  const calls = [];
  function writeInputs() {
    const argv = ["rmdir", ...args];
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
    writeU64(window, ENV_SLOT, options.posix !== undefined ? 1n : 0n);
  }
  const platform = {
    svc(envelope, address) {
      const env = new DataView(envelope.buffer, envelope.byteOffset, envelope.byteLength);
      const group = env.getBigUint64(24, true);
      const op = env.getBigUint64(32, true);
      if (group === 1n && op === 36n) return 0n;
      if (group === 2n && op === 1n) return BigInt(HOME);
      if (group !== 7n) return 0n;
      const base = Number(address - BigInt(HOME));
      const opNumber = view.getBigUint64(base + 32, true);
      const arg0 = view.getBigUint64(base + 96, true);
      let vpath = "";
      if (arg0 !== 0n) {
        const start = Number(arg0 - BigInt(HOME));
        const bytes = [];
        for (let index = 0; index < 8192; index += 1) {
          const octet = view.getUint8(start + index * 8);
          if (octet === 0) break;
          bytes.push(octet);
        }
        vpath = Buffer.from(bytes).toString("utf8");
      }
      const resolved = resolveVirtual(sandbox, vpath);
      const record = (status) => {
        calls.push({ op: Number(opNumber), path: vpath, norm: resolved.norm, status });
        return BigInt(status);
      };
      const injectFor = (key) => (Object.prototype.hasOwnProperty.call(inject, key)
        && Object.prototype.hasOwnProperty.call(inject[key], resolved.norm)
        ? inject[key][resolved.norm] : null);
      if (opNumber !== 1n && opNumber !== 2n && opNumber !== 3n) return record(-5);
      if (resolved.error !== undefined) return record(resolved.error);
      if (opNumber === 1n) {
        const forced = injectFor("stat");
        if (forced !== null) return record(forced);
        let st;
        try { st = fs.lstatSync(resolved.real); } catch (error) { return record(errnoCode(error)); }
        if (resolved.trailing && !st.isDirectory()) return record(-20);
        writeU64(window, STAT_DATA, BigInt(st.isDirectory() ? 2 : st.isFile() ? 1 : st.isSymbolicLink() ? 1 : 3));
        return record(0);
      }
      if (opNumber === 2n) {
        const forced = injectFor("remove");
        if (forced !== null) return record(forced);
        let st;
        try { st = fs.lstatSync(resolved.real); } catch (error) { return record(errnoCode(error)); }
        if (!st.isDirectory() || st.isSymbolicLink()) return record(-20);
        if (resolved.trailing && !st.isDirectory()) return record(-20);
        try { fs.rmdirSync(resolved.real); } catch (error) { return record(errnoCode(error)); }
        return record(0);
      }
      const forced = injectFor("list");
      if (forced !== null) return record(forced);
      let st;
      try { st = fs.lstatSync(resolved.real); } catch (error) { return record(errnoCode(error)); }
      if (!st.isDirectory() || st.isSymbolicLink()) return record(-20);
      let names;
      try { names = fs.readdirSync(resolved.real); } catch (error) { return record(errnoCode(error)); }
      writeU64(window, NAMES_DATA, BigInt(names.length));
      let cursor = NAMES_DATA + 8;
      for (const name of names) {
        const bytes = Buffer.from(name, "utf8");
        writeU64(window, cursor, BigInt(bytes.length));
        for (let index = 0; index < bytes.length; index += 1) window[cursor + 8 + index * 8] = bytes[index];
        cursor += 8 + bytes.length * 8;
      }
      return record(0);
    },
  };
  const runtime = new Runtime.ZbinRuntime({
    platform,
    extraMappings: [
      { kind: "ram", start: BigInt(HOME), memory: window, readable: true, writable: true, executable: false, label: "rmdir:home" },
    ],
  });
  const installed = runtime.loadExecutable(hostBytes, { role: "exec" });
  /* 映像自己的数据/栈映射可能落在窗口里；参数/环境必须在装载之后再写。 */
  writeInputs();
  const outcome = installed.core.runSlice(400_000_000);
  assert.equal(outcome.kind, "halt", `宿主执行没有正常停机：${outcome.kind}`);
  const outUsed = Number(readU64(window, STDOUT_USED));
  const errUsed = Number(readU64(window, STDERR_USED));
  return {
    stdout: Buffer.from(window.subarray(STDOUT_DATA, STDOUT_DATA + outUsed)),
    stderr: Buffer.from(window.subarray(STDERR_DATA, STDERR_DATA + errUsed)),
    status: Number(installed.core.getRegister(0)),
    calls,
  };
}

/* 4. GNU 参考：Linux 直接调用 /usr/bin/rmdir；Windows 经 Git Bash 与 NUL 参数文件。 */
function bashCandidates() {
  const roots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]
    .filter((root) => typeof root === "string" && root.length > 0);
  return [
    process.env.GIT_BASH,
    ...roots.flatMap((root) => [path.join(root, "Git", "usr", "bin", "bash.exe"), path.join(root, "Git", "bin", "bash.exe")]),
    "/bin/bash",
    "/usr/bin/bash",
  ].filter((candidate) => typeof candidate === "string" && candidate.length > 0 && fs.existsSync(candidate));
}
function resolveGnuRmdir() {
  const argFile = path.join(work, "gnu-argv.bin");
  const writeArgs = (args) => {
    fs.writeFileSync(
      argFile,
      Buffer.concat(args.map((arg) => Buffer.concat([Buffer.from(arg, "utf8"), Buffer.from([0])]))),
    );
  };
  const envFor = () => {
    const env = { ...process.env, LC_ALL: "C", LANG: "C" };
    delete env.POSIXLY_CORRECT;
    return env;
  };
  const runWithBash = (bash, args, cwd, extraEnv = {}) => {
    writeArgs(args);
    const result = spawnSync(
      bash,
      ["-c", 'mapfile -d "" -t __rmdir_args < "$1"; exec -a rmdir /usr/bin/rmdir "${__rmdir_args[@]}"', "rmdir", argFile],
      { cwd, env: { ...envFor(), ...extraEnv }, encoding: null, maxBuffer: 64 * 1024 * 1024 },
    );
    return { status: result.status, stdout: Buffer.from(result.stdout ?? []), stderr: Buffer.from(result.stderr ?? []) };
  };
  const runDirect = (args, cwd, extraEnv = {}) => {
    const result = spawnSync("/usr/bin/rmdir", args, {
      cwd,
      env: { ...envFor(), ...extraEnv },
      encoding: null,
      maxBuffer: 64 * 1024 * 1024,
    });
    return { status: result.status, stdout: Buffer.from(result.stdout ?? []), stderr: Buffer.from(result.stderr ?? []) };
  };
  const make = (run, bash) => {
    const probe = run(["--version"], work);
    const text = probe.stdout.toString("utf8");
    if (probe.status !== 0 || !text.includes("rmdir (GNU coreutils)")) return null;
    const match = /rmdir \(GNU coreutils\)\s+(\d+\.\d+(?:\.\d+)?)/.exec(text);
    return { run, version: match ? match[1] : "", majorMinor: match ? match[1] : "", bash };
  };
  if (process.platform !== "win32") {
    if (!fs.existsSync("/usr/bin/rmdir")) return null;
    const bash = ["/bin/bash", "/usr/bin/bash"].find((candidate) => fs.existsSync(candidate));
    if (bash) {
      const found = make((args, cwd, extraEnv) => runWithBash(bash, args, cwd, extraEnv), bash);
      if (found) return found;
    }
    return make((args, cwd, extraEnv) => runDirect(args, cwd, extraEnv), null);
  }
  for (const bash of bashCandidates()) {
    const found = make((args, cwd, extraEnv) => runWithBash(bash, args, cwd, extraEnv), bash);
    if (found) return found;
  }
  return null;
}
const gnu = resolveGnuRmdir();
/* GNU 侧用 POSIX 绝对路径时的沙箱前缀；只有在用例写了 {SB} 时才计算。 */
function posixPathOf(dir) {
  if (process.platform !== "win32") return dir;
  for (const bash of bashCandidates()) {
    const result = spawnSync(bash, ["-c", 'cd "$1" && pwd', "x", dir], { encoding: "utf8" });
    if (result.status === 0) return result.stdout.trim();
  }
  return dir;
}
function runGnu(args, cwd, posix) {
  const env = posix === undefined ? {} : { POSIXLY_CORRECT: posix };
  return gnu.run(args, cwd, env);
}

/* 5. 用例。每个用例给 GNU 和宿主各建一份相同的新沙箱；参数里的 {SB} 表示 GNU
 * 沙箱的 POSIX 绝对路径 / 宿主虚拟根。所有 GNU 侧的绝对路径用例都在沙箱根放
 * 一个 keep 文件，保证 GNU 的 -p 不会删掉沙箱本身或向外扩散。 */
const cases = [];
const addCase = (name, args, options = {}) => cases.push({ name, args, fixture: [], ...options });
const dir = (name) => ({ dir: name });
const file = (name, body = "x") => ({ file: name, body });

/* 选项解析、短组合/长前缀/等号、--、置换、POSIXLY_CORRECT、诊断文案。 */
addCase("noargs", []);
addCase("only-v", ["-v"]);
addCase("only-pv", ["-pv"]);
addCase("help", ["--help"]);
addCase("help-prefix", ["--hel"]);
addCase("h-prefix", ["--h"]);
addCase("version", ["--version"]);
addCase("version-prefix", ["--vers"]);
addCase("unknown-short", ["-z"], { getoptError: true });
addCase("unknown-short-combined", ["-pvz", "d"], { fixture: [dir("d")], getoptError: true });
addCase("unknown-short-first", ["-zpv", "d"], { fixture: [dir("d")], getoptError: true });
addCase("unknown-long", ["--bogus"], { getoptError: true });
addCase("unknown-long-value", ["--bogus=x"], { getoptError: true });
addCase("ambiguous-v", ["--v"], { getoptError: true });
addCase("ambiguous-ver", ["--ver"], { getoptError: true });
addCase("ambiguous-ver-value", ["--ver=x"], { getoptError: true });
addCase("unknown-long-prefix", ["--x"], { getoptError: true });
addCase("eq-only", ["--=x"], { getoptError: true });
addCase("triple-dash", ["---", "d"], { fixture: [dir("d")], getoptError: true });
addCase("short-eq", ["-v=x", "d"], { fixture: [dir("d")], getoptError: true });
addCase("p-alias-ambiguous-short", ["--p", "d"], { fixture: [dir("d")] });
addCase("parents-prefix", ["--par", "a/b"], { fixture: [dir("a/b")] });
addCase("path-alias", ["--path", "a/b"], { fixture: [dir("a/b")] });
addCase("path-prefix", ["--pat", "a/b"], { fixture: [dir("a/b")] });
addCase("path-value-prefix", ["--pat=x", "d"], { fixture: [dir("d")], getoptError: true });
addCase("verbose-prefix-value", ["--verb=x", "d"], { fixture: [dir("d")], getoptError: true });
addCase("parents-value", ["--parents=x", "d"], { fixture: [dir("d")], getoptError: true });
addCase("help-value", ["--help=x"], { getoptError: true });
addCase("missing-operand-after-options", ["-v", "--"], { getoptError: true });
addCase("ddash-only", ["--"], { getoptError: true });
addCase("dash-operand", ["-"], { fixture: [dir("-")] });
addCase("dash-missing", ["-"]);
addCase("ddash-v", ["--", "-v"], { fixture: [dir("-v")] });
addCase("ddash-dash", ["--", "--"], { fixture: [dir("--")] });
addCase("operand-then-ddash", ["d", "--", "-v"], { fixture: [dir("d"), dir("-v")] });
addCase("permute", ["d", "-v"], { fixture: [dir("d")] });
addCase("permute-two", ["d1", "-v", "d2"], { fixture: [dir("d1"), dir("d2")] });
addCase("permute-pv", ["a/b", "-pv"], { fixture: [dir("a/b")] });
addCase("help-after-operand", ["d", "--help"], { fixture: [dir("d")] });
addCase("help-after-missing", ["missing", "--help"]);
addCase("help-before-version", ["--help", "--version"]);
addCase("version-before-help", ["--version", "--help"]);
addCase("bad-before-help", ["--bogus", "--help"], { getoptError: true });
addCase("help-before-bad", ["--help", "--bogus"]);
addCase("posix-permute", ["d", "-v"], { fixture: [dir("d")], posix: "1" });
addCase("posix-permute-p", ["a/b", "-p"], { fixture: [dir("a/b")], posix: "1" });
addCase("posix-option-first", ["-v", "d", "-p"], { fixture: [dir("d")], posix: "1" });
addCase("posix-ddash", ["-v", "--", "d"], { fixture: [dir("d")], posix: "1" });
addCase("posix-empty", ["d", "-v"], { fixture: [dir("d")], posix: "" });
addCase("posix-help-after-operand", ["d", "--help"], { fixture: [dir("d")], posix: "1" });
addCase("posix-ddash-after-operand", ["d", "--", "x"], { fixture: [dir("d"), dir("x")], posix: "1" });

/* 删除语义：空、非空、文件、缺失、尾斜杠、"."、".."、多操作数、已删除后再删。 */
addCase("empty-dir", ["d"], { fixture: [dir("d")] });
addCase("nonempty-dir", ["d"], { fixture: [dir("d"), file("d/x")] });
addCase("file", ["f"], { fixture: [file("f")] });
addCase("missing", ["missing"]);
addCase("empty-operand", [""]);
addCase("trailing-empty", ["d/"], { fixture: [dir("d")] });
addCase("trailing-many", ["d///"], { fixture: [dir("d")] });
addCase("file-slash", ["f/"], { fixture: [file("f")] });
addCase("missing-slash", ["missing/"]);
addCase("dot", ["."], { fixture: [file("keep")] });
addCase("dot-empty", ["."]);
addCase("dotdot", [".."], { fixture: [dir("x")] });
addCase("a-dot", ["a/."], { fixture: [dir("a")] });
addCase("a-dot-slash", ["a/./"], { fixture: [dir("a")] });
addCase("a-dotdot", ["a/.."], { fixture: [dir("a")] });
addCase("dotdot-outside", ["../outside-missing"]);
addCase("missing-dotdot", ["missing/../x"], { fixture: [dir("x")] });
addCase("already-removed", ["d", "d"], { fixture: [dir("d")] });
addCase("multi-missing-file-dir", ["missing", "f", "d"], { fixture: [file("f"), dir("d")] });
addCase("multi-missing-dir-file", ["missing", "d", "f"], { fixture: [file("f"), dir("d")] });
addCase("multi-v", ["-v", "d1", "missing", "d2"], { fixture: [dir("d1"), dir("d2")] });

/* -p：各级、尾斜杠、重复斜杠、. / ..、根、绝对路径、停止点、多操作数。 */
addCase("p-basic", ["-pv", "a/b/c"], { fixture: [dir("a/b/c")] });
addCase("p-nonempty-mid", ["-pv", "a/b/c"], { fixture: [dir("a/b/c"), file("a/b/x")] });
addCase("p-nonempty-hi", ["-pv", "a/b/c"], { fixture: [dir("a/b/c"), file("a/x")] });
addCase("p-nonempty-top", ["-p", "a/b/c"], { fixture: [dir("a/b/c"), file("a/b/x")] });
addCase("p-nonexistent", ["-p", "missing/a"]);
addCase("p-trailing", ["-pv", "a/b/c///"], { fixture: [dir("a/b/c")] });
addCase("p-mid-slashes", ["-pv", "a//b///c"], { fixture: [dir("a/b/c")] });
addCase("p-dot-components", ["-pv", "a/./b/c"], { fixture: [dir("a/b/c")] });
addCase("p-dotdot-components", ["-pv", "a/b/../c"], { fixture: [dir("a/b"), dir("a/c")] });
addCase("p-dot-prefix", ["-pv", "./a/b"], { fixture: [dir("a/b")] });
addCase("p-root-relative", ["-pv", "a/b/../.."], { fixture: [dir("a/b"), file("keep")] });
addCase("p-shared-ancestor", ["-p", "a/b", "a"], { fixture: [dir("a/b")] });
addCase("p-two-args", ["-p", "a/b", "c/d"], { fixture: [dir("a/b"), dir("c/d")] });
addCase("p-stop-not-restart", ["-p", "a/b/c", "a/b/d"], { fixture: [dir("a/b/c"), dir("a/b/d")] });
addCase("p-root", ["-pv", "/"], { fixture: [file("keep")], rootLike: true });
addCase("double-slash-root", ["-pv", "//"], { fixture: [file("keep")], rootLike: true });
addCase("p-abs", ["-pv", "{SB}/a/b/c"], { fixture: [dir("a/b/c"), file("a/keep"), file("keep")] });
addCase("p-abs-stop", ["-pv", "{SB}/a/b/c"], { fixture: [dir("a/b/c"), file("a/b/x"), file("keep")] });
addCase("p-abs-ignore", ["-pv", "--ignore-fail-on-non-empty", "{SB}/a/b/c"], {
  fixture: [dir("a/b/c"), file("a/keep"), file("keep")],
});
addCase("abs-file", ["{SB}/f"], { fixture: [file("f"), file("keep")] });
addCase("abs-trailing", ["-v", "{SB}/a///"], { fixture: [dir("a"), file("keep")] });

/* --ignore-fail-on-non-empty：非空、文件、缺失、空目录、-p 顶层/中间/高层、多操作数。 */
addCase("ignore-nonempty", ["--ignore-fail-on-non-empty", "d"], { fixture: [dir("d"), file("d/x")] });
addCase("ignore-nonempty-v", ["-v", "--ignore-fail-on-non-empty", "d"], { fixture: [dir("d"), file("d/x")] });
addCase("ignore-file", ["--ignore-fail-on-non-empty", "f"], { fixture: [file("f")] });
addCase("ignore-missing", ["--ignore-fail-on-non-empty", "missing"]);
addCase("ignore-empty", ["--ignore-fail-on-non-empty", "d"], { fixture: [dir("d")] });
addCase("ignore-p-top-nonempty", ["-pv", "--ignore-fail-on-non-empty", "a/b/c"], {
  fixture: [dir("a/b/c"), file("a/b/c/x")],
});
addCase("ignore-p-mid", ["-pv", "--ignore-fail-on-non-empty", "a/b/c"], {
  fixture: [dir("a/b/c"), file("a/b/x")],
});
addCase("ignore-p-hi", ["-pv", "--ignore-fail-on-non-empty", "a/b/c"], {
  fixture: [dir("a/b/c"), file("a/x")],
});
addCase("ignore-p-then-next", ["-pv", "--ignore-fail-on-non-empty", "a/b/c", "z"], {
  fixture: [dir("a/b/c"), file("a/b/x"), dir("z")],
});
addCase("ignore-multi", ["--ignore-fail-on-non-empty", "d", "f", "missing"], {
  fixture: [dir("d"), file("d/x"), file("f")],
});

/* -v 与 quoteaf 转义。疑难字符用缺失路径测输出，避免 Windows 文件名限制。 */
addCase("v-ok", ["-v", "d"], { fixture: [dir("d")] });
addCase("v-nonempty", ["-v", "d"], { fixture: [dir("d"), file("d/x")] });
addCase("v-missing", ["-v", "missing"]);
addCase("v-unicode", ["-v", "odd\u00e9name"], { fixture: [dir("odd\u00e9name")] });
for (const [name, value] of [
  ["quote-space", "odd name"],
  ["quote-apostrophe", "odd'name"],
  ["quote-dquote", 'odd"name'],
  ["quote-dollar", "odd$name"],
  ["quote-backslash", "odd\\name"],
  ["quote-tab", "odd\tname"],
  ["quote-newline", "odd\nname"],
  ["quote-control", "odd\u0001name"],
  ["quote-delete", "odd\u007fname"],
  ["quote-unicode", "odd\u00e9name"],
  ["quote-brace", "{x}"],
  ["quote-hash", "#odd"],
  ["quote-tilde", "~odd"],
  ["quote-semicolon", "odd;name"],
  ["quote-apostrophe-combo", "a b'c"],
  ["quote-apostrophe-backslash", "a'b\\c"],
  ["quote-apostrophe-newline", "a'b\nc"],
]) {
  addCase(name, [value]);
}
addCase("quote-missing-apostrophe", ["odd'name2"]);
addCase("quote-missing-newline", ["odd\nname2"]);

/* 深路径与长名字：确认没有额外的小上限。 */
addCase("deep-40-p", ["-pv", "a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a"], {
  fixture: [dir("a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a")],
});
addCase("long-name-120", ["-pv", "n".repeat(120)], { fixture: [dir("n".repeat(120))] });

/* 6. GNU 与宿主逐用例对照。 */
let compared = 0;
let skipped = 0;
const exactGnu = gnu !== null && gnu.majorMinor === "8.32";
const exactGetopt = exactGnu && process.platform === "win32";
const exactRoot = exactGnu && process.platform === "win32";
const safeName = (value) => value.replace(/[^a-z0-9]/gi, "_");
function normalizeGnu(text, posixSandbox) {
  let out = text;
  if (posixSandbox !== null) {
    out = out.split(posixSandbox).join("");
    out = out.split("''").join("'/'");
  }
  if (process.platform !== "win32") {
    out = out.split("/usr/bin/rmdir").join("rmdir");
  }
  return out;
}
let caseIndex = 0;
for (const testCase of cases) {
  caseIndex += 1;
  const tag = `${caseIndex}-${safeName(testCase.name)}`;
  const sandboxGnu = fs.mkdtempSync(path.join(work, `g-${tag}-`));
  const sandboxHost = fs.mkdtempSync(path.join(work, `h-${tag}-`));
  setupFixture(sandboxGnu, testCase.fixture);
  setupFixture(sandboxHost, testCase.fixture);
  const usesAbsolute = testCase.args.some((arg) => arg.includes("{SB}"));
  const posixSandbox = usesAbsolute && gnu !== null ? posixPathOf(sandboxGnu) : null;
  const hostArgs = testCase.args.map((arg) => arg.split("{SB}").join(""));
  const gnuArgs = testCase.args.map((arg) => arg.split("{SB}").join(posixSandbox ?? ""));
  const hostResult = runHost(hostArgs, sandboxHost, {
    posix: testCase.posix,
    inject: testCase.inject,
  });
  if (gnu === null) {
    skipped += 1;
    continue;
  }
  const gnuResult = runGnu(gnuArgs, sandboxGnu, testCase.posix);
  const label = `rmdir ${testCase.args.map((arg) => JSON.stringify(arg)).join(" ")}（${testCase.name}）`;
  assert.equal(hostResult.status, gnuResult.status, `${label} 退出码不同`);
  const hostOut = hostResult.stdout.toString("utf8");
  const hostErr = hostResult.stderr.toString("utf8");
  const gnuOut = normalizeGnu(gnuResult.stdout.toString("utf8"), posixSandbox);
  const gnuErr = normalizeGnu(gnuResult.stderr.toString("utf8"), posixSandbox);
  if (!exactGnu) {
    assert.equal(hostOut.length > 0, gnuOut.length > 0, `${label} 是否写 stdout 不同`);
    assert.equal(hostErr.length > 0, gnuErr.length > 0, `${label} 是否写 stderr 不同`);
  } else if (testCase.getoptError && !exactGetopt) {
    assert.equal(hostOut.length > 0, gnuOut.length > 0, `${label} 是否写 stdout 不同`);
    assert.equal(hostErr.length > 0, gnuErr.length > 0, `${label} 是否写 stderr 不同`);
  } else if (testCase.rootLike && !exactRoot) {
    assert.equal(hostOut, gnuOut, `${label} stdout 不同`);
    assert.equal(hostErr.length > 0, gnuErr.length > 0, `${label} 是否写 stderr 不同`);
  } else {
    assert.equal(hostOut, gnuOut, `${label} stdout 不同`);
    assert.equal(hostErr, gnuErr, `${label} stderr 不同`);
  }
  assert.equal(treeOf(sandboxHost), treeOf(sandboxGnu), `${label} 执行后的文件树不同`);
  compared += 1;
}

/* 7. 宿主专项：受控 errno、--ignore-fail-on-non-empty 的精确范围、删除前安全拦截。 */
let hostOnlyCount = 0;
function hostOnly(name, args, options) {
  const sandbox = fs.mkdtempSync(path.join(work, `o-${safeName(name)}-`));
  setupFixture(sandbox, options.fixture);
  const result = runHost(args, sandbox, {
    posix: options.posix,
    inject: options.inject,
  });
  assert.equal(result.status, options.status, `${name} 退出码不同`);
  assert.equal(result.stdout.toString("utf8"), options.stdout ?? "", `${name} stdout 不同`);
  assert.equal(result.stderr.toString("utf8"), options.stderr ?? "", `${name} stderr 不同`);
  assert.equal(treeOf(sandbox), options.tree ?? "", `${name} 执行后的文件树不同`);
  if (options.noRemove !== undefined) {
    const removals = result.calls.filter((call) => call.op === 2).map((call) => call.norm);
    for (const forbidden of options.noRemove) {
      assert.ok(!removals.includes(forbidden), `${name} 不应调用 rmdir(${forbidden})`);
    }
  }
  hostOnlyCount += 1;
  return result;
}

/* 7.1 权限/平台不可靠错误：只注入 remove/stat/list 的状态码。 */
hostOnly("ignore-eacces-empty-dir", ["--ignore-fail-on-non-empty", "d"], {
  fixture: [dir("d")],
  inject: { remove: { "/d": -1 } },
  status: 1,
  stderr: "rmdir: failed to remove 'd': Permission denied\n",
  tree: "d d",
});
hostOnly("noignore-eacces-empty-dir", ["d"], {
  fixture: [dir("d")],
  inject: { remove: { "/d": -1 } },
  status: 1,
  stderr: "rmdir: failed to remove 'd': Permission denied\n",
  tree: "d d",
});
hostOnly("ignore-eacces-nonempty-dir", ["--ignore-fail-on-non-empty", "d"], {
  fixture: [dir("d"), file("d/x")],
  inject: { remove: { "/d": -1 } },
  status: 0,
  tree: "d d\nf d/x",
});
hostOnly("ignore-ebusy-nonempty-dir", ["--ignore-fail-on-non-empty", "d"], {
  fixture: [dir("d"), file("d/x")],
  inject: { remove: { "/d": -16 } },
  status: 0,
  tree: "d d\nf d/x",
});
hostOnly("ignore-ebusy-empty-dir", ["--ignore-fail-on-non-empty", "d"], {
  fixture: [dir("d")],
  inject: { remove: { "/d": -16 } },
  status: 1,
  stderr: "rmdir: failed to remove 'd': Device or resource busy\n",
  tree: "d d",
});
hostOnly("ignore-enoent-still-reported", ["--ignore-fail-on-non-empty", "d"], {
  fixture: [dir("d")],
  inject: { remove: { "/d": -2 } },
  status: 1,
  stderr: "rmdir: failed to remove 'd': No such file or directory\n",
  tree: "d d",
});
hostOnly("ignore-eexist", ["--ignore-fail-on-non-empty", "d"], {
  fixture: [dir("d")],
  inject: { remove: { "/d": -17 } },
  status: 0,
  tree: "d d",
});
hostOnly("noignore-eexist", ["d"], {
  fixture: [dir("d")],
  inject: { remove: { "/d": -17 } },
  status: 1,
  stderr: "rmdir: failed to remove 'd': File exists\n",
  tree: "d d",
});
hostOnly("ignore-eacces-parent-nonempty", ["-p", "--ignore-fail-on-non-empty", "a/b"], {
  fixture: [dir("a/b"), file("a/x")],
  inject: { remove: { "/a": -1 } },
  status: 0,
  tree: "d a\nf a/x",
});
hostOnly("ignore-eacces-parent-empty", ["-p", "--ignore-fail-on-non-empty", "a/b"], {
  fixture: [dir("a/b")],
  inject: { remove: { "/a": -1 } },
  status: 1,
  stderr: "rmdir: failed to remove directory 'a': Permission denied\n",
  tree: "d a",
});
hostOnly("ignore-list-failure-not-ignored", ["--ignore-fail-on-non-empty", "d"], {
  fixture: [dir("d"), file("d/x")],
  inject: { remove: { "/d": -1 }, list: { "/d": -1 } },
  status: 1,
  stderr: "rmdir: failed to remove 'd': Permission denied\n",
  tree: "d d\nf d/x",
});
hostOnly("ignore-stat-failure-not-ignored", ["--ignore-fail-on-non-empty", "d"], {
  fixture: [dir("d")],
  inject: { stat: { "/d": -1 } },
  status: 1,
  stderr: "rmdir: failed to remove 'd': Permission denied\n",
  tree: "d d",
});
hostOnly("ignore-parent-enotempty-stops", ["-p", "--ignore-fail-on-non-empty", "a/b/c"], {
  fixture: [dir("a/b/c"), file("a/b/x")],
  status: 0,
  tree: "d a\nd a/b\nf a/b/x",
});

/* 7.2 删除前安全拦截：这些路径绝不能落到会删节点/文件的 rmdir 调用。 */
hostOnly("file-never-removed", ["f"], {
  fixture: [file("f")],
  status: 1,
  stderr: "rmdir: failed to remove 'f': Not a directory\n",
  tree: "f f",
  noRemove: ["/f"],
});
hostOnly("file-slash-never-removed", ["f/"], {
  fixture: [file("f")],
  status: 1,
  stderr: "rmdir: failed to remove 'f/': Not a directory\n",
  tree: "f f",
  noRemove: ["/f"],
});
hostOnly("dot-never-removed", ["."], {
  fixture: [file("keep")],
  status: 1,
  stderr: "rmdir: failed to remove '.': Invalid argument\n",
  tree: "f keep",
  noRemove: ["/"],
});
hostOnly("dotdot-never-removed", [".."], {
  fixture: [dir("x")],
  status: 1,
  stderr: "rmdir: failed to remove '..': Directory not empty\n",
  tree: "d x",
  noRemove: ["/"],
});
hostOnly("dotdot-chain-never-removed", ["-p", "a/.."], {
  fixture: [dir("a"), file("keep")],
  status: 1,
  stderr: "rmdir: failed to remove 'a/..': Directory not empty\n",
  tree: "d a\nf keep",
  noRemove: ["/", "/a"],
});
hostOnly("root-never-removed", ["/"], {
  fixture: [file("keep")],
  status: 1,
  stderr: "rmdir: failed to remove '/': Permission denied\n",
  tree: "f keep",
  noRemove: ["/"],
});
hostOnly("empty-never-removed", [""], {
  fixture: [file("keep")],
  status: 1,
  stderr: "rmdir: failed to remove '': No such file or directory\n",
  tree: "f keep",
  noRemove: ["/"],
});

/* 找不到 GNU rmdir 时至少跑一个宿主自检，确认 Plan 标志编译出的机器码能真跑。 */
if (gnu === null) {
  const sandbox = fs.mkdtempSync(path.join(work, "host-smoke-"));
  setupFixture(sandbox, [dir("d")]);
  const smoke = runHost(["d"], sandbox, {});
  assert.equal(smoke.status, 0);
  assert.equal(smoke.stderr.length, 0);
  assert.equal(treeOf(sandbox), "");
}

let summary;
if (gnu === null) {
  summary = `rmdir-gnu: Plan/legacy 编译、宿主执行与 ${hostOnlyCount} 个宿主专项通过；未找到 GNU rmdir，跳过 ${skipped} 个对照用例`;
} else {
  summary = `rmdir-gnu: Plan/legacy 编译、宿主执行与 ${compared} 个 GNU 对照用例、${hostOnlyCount} 个宿主专项通过（GNU ${gnu.version}${skipped > 0 ? `，跳过 ${skipped} 个平台/版本不适用用例` : ""}）`;
}
fs.rmSync(work, { recursive: true, force: true });
console.log(summary);
