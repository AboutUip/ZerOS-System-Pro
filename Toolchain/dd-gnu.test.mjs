/**
 * dd.obr 的 GNU 对照回归（只针对本任务）。
 *
 * 1. 用 Toolchain/Build/Plan.mjs 取 bin/dd 的 sources/flags，调用 obrc 真编译原文件；
 *    另用同一份 flags 加 --legacy 再编一次。不读 dd.obr 的文件头注释当规格。
 * 2. 把 dd.obr 复制成只替换 OS 边界的主机变体：#DYN 与 proc/proc、proc/exit、fs/info
 *    的导入去掉，补 ddhost.mr 与桩实现。宿主存根通过 Zcp3Core 的 svc 平台钩子把
 *    open/read/write/seek/close/stat/clock 桥到每个用例自己的 mkdtemp 沙箱（虚拟根就是
 *    沙箱目录，绝不碰仓库或真实用户目录），标准输入从内存喂给 fd 0，标准输出/错误
 *    在宿主端捕获。再用 Zcp3Core/ZbinRuntime 真执行编出的 ZCP3 机器码。
 * 3. GNU 参考：Linux 用 /usr/bin/dd；Windows 从 ProgramFiles 推导 Git Bash，用 NUL
 *    分隔的参数文件把任意参数原样交给 /usr/bin/dd。LC_ALL=C。每个用例的 GNU 和宿主
 *    各用一份新沙箱，比较退出码、stdout 原始字节、stderr（只把最终传输行的耗时/速率
 *    归一化）与执行后的完整文件树。找不到 GNU dd 时明确跳过对照（仍跑宿主自检）。
 * 4. 宿主专项（GNU 无法在普通临时目录上稳定造出的）：注入读错/写错、短读/短写、
 *    iflag=fullblock 的短读累积。fullblock 另用 Git Bash 慢速管道的真实 GNU dd 对照。
 * 5. 明确拒绝的打开标志（direct/nonblock/nocache/noatime/nofollow/directory）与
 *    conv=fsync/fdatasync 不在 GNU 对照里：GNU 支持它们，本实现按能力边界拒绝。
 *    另有 USR1 进度信号、status=progress 周期行未实现，见 dd.obr 文件头。
 *
 * 不是客机运行，也不声称验证内核装载、动态库、真实设备或权限位；这里验证的是按 Plan
 * 标志真编译出的 ZCP3 代码的操作数解析、数据流、转换、统计与退出码。
 */
import process from "node:process";
import { Buffer } from "node:buffer";
import console from "node:console";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const suffix = process.platform === "win32" ? ".exe" : "";
const obrc = path.join(repo, "Compiler/ObrCompiler", `obrc${suffix}`);
const { guestTargets } = await import("./Build/Plan.mjs");

const target = guestTargets(repo).find((item) => item.id === "bin/dd");
assert.ok(target, "Plan.mjs 里必须有 bin/dd");

const work = fs.mkdtempSync(path.join(os.tmpdir(), "dd-linux-"));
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

/* 1. 按 Plan 的 sources/flags 编译原 dd.obr；旧后端只要求能编。 */
compile(target.sources, target.flags, path.join(work, "dd-plan.bin"), "Plan flags 原文件");
compile(target.sources, [...target.flags, "--legacy"], path.join(work, "dd-legacy.bin"), "--legacy 原文件");

/* 2. 生成只替换 OS 边界的主机变体。 */
const ddSourcePath = path.join(repo, "ZEROS-PRO/Resource/Bin/dd.obr");
let source = fs.readFileSync(ddSourcePath, "utf8");
const beforeStrip = source;
source = source
  .split("\n")
  .filter((line) => line.trim() !== "#DYN")
  .filter((line) => !/^import obr\.(proc\.exit|proc\.proc|fs\.info);/.test(line.trim()))
  .join("\n");
assert.notEqual(source, beforeStrip, "dd.obr 的 #DYN/OS 导入形态变了，宿主变体需要同步");
assert.ok(source.includes("import obr.sys.status;"), "dd.obr 应保留 obr.sys.status");
source = source.replace(
  "import obr.sys.status;",
  "import obr.sys.status;\nimport ddhost;\nimport obr.sys.os;",
);

/* 宿主头：只声明 dd.obr 用到的 obr.fs.info 类型与函数。 */
const ddhostMr = String.raw`
import memory;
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
`;
fs.writeFileSync(path.join(work, "ddhost.mr"), ddhostMr);

/*
 * 宿主桩。窗口起点 HOME=0x2000000；桥接 svc group 7 的 op：
 * 50 open、51 readInto、52 writeFrom（fd 1/2 走内存捕获）、53 close、54 seek、
 * 55 stat（fs.info 用）、56 clock。
 * 请求路径仍在 home+16384 的计数字符串区（八位组隔 8 位）；stat 走 hPath，
 * 结果字区 hStat；桥信封 hEnv。八位组缓冲按 ZCP3 位地址语义：相邻八位组隔 8。
 */
const stubs = String.raw`
const long hHome = 33554432L;
const long hEnv = 1130496L;
const long hPath = 1048576L;
const long hStat = 1120000L;
const long hHeapStart = 2097152L;
const long hHeapEnd = 31457280L;

deRfun hSvc(long op, long a0, long a1, long a2, long a3): long {
  long env = hHome + hEnv;
  memory::store64(0x4f4252L, env);
  memory::store64(1L, env + 8L);
  memory::store64(0L, env + 16L);
  memory::store64(7L, env + 24L);
  memory::store64(op, env + 32L);
  memory::store64(0L, env + 40L);
  memory::store64(env + 96L, env + 48L);
  memory::store64(0L, env + 56L);
  memory::store64(0L, env + 64L);
  memory::store64(0L, env + 72L);
  memory::store64(0L, env + 80L);
  memory::store64(0L, env + 88L);
  memory::store64(a0, env + 96L);
  memory::store64(a1, env + 104L);
  memory::store64(a2, env + 112L);
  memory::store64(a3, env + 120L);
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
  long status = hSvc(55L, 0L, 0L, 0L, 0L);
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

deRfun obr::exit::once(long code): long {
  return code;
}

deRfun obr::proc::home(): long { return hHome; }
deRfun obr::proc::path(long home): long { return home + 16384L; }
deRfun obr::proc::bytes(long home): long { return home + 131072L; }
deRfun obr::proc::slot(long home, long offset): long { return memory::load64(home + offset); }
deRfun obr::proc::ioOctets(): long { return 262144L; }
deRfun obr::proc::open(long home, long flags): long {
  return hSvc(50L, flags, 0L, 0L, 0L);
}
deRfun obr::proc::readInto(long home, long fd, long offset, long address, long count): long {
  return hSvc(51L, fd, offset, address, count);
}
deRfun obr::proc::writeFrom(long home, long fd, long offset, long address, long count): long {
  return hSvc(52L, fd, offset, address, count);
}
deRfun obr::proc::write(long home, long fd, long offset, long count): long {
  return hSvc(52L, fd, offset, obr::proc::bytes(home), count);
}
deRfun obr::proc::close(long home, long fd): long {
  return hSvc(53L, fd, 0L, 0L, 0L);
}
deRfun obr::proc::seek(long home, long fd, long offset, long whence): long {
  return hSvc(54L, fd, offset, whence, 0L);
}
deRfun obr::proc::clock(long home): long {
  return hSvc(56L, 0L, 0L, 0L, 0L);
}
deRfun obr::proc::alloc(long home, long size): long {
  static long bump = 0L;
  if (bump == 0L) { bump = hHome + hHeapStart; }
  if (size < 0L || bump + size > hHome + hHeapEnd) { return 0L; }
  long block = bump;
  bump = bump + size;
  return block;
}
deRfun obr::proc::free(long home, long block, long size): long {
  return 0L;
}
`;
const hostSource = path.join(work, "dd-host.obr");
fs.writeFileSync(hostSource, source + "\n" + stubs);
compile([hostSource], target.flags, path.join(work, "dd-host.bin"), "主机变体");

/* 3. 打包 Zcp3Core/ZbinRuntime 供宿主执行。 */
const bundle = await build({
  stdin: {
    contents: `
      import { ZerOS as CoreRoot } from "./Native/Zcp3Core";
      import { ZerOS as RuntimeRoot } from "./Native/ZbinRuntime";
      export const Core = CoreRoot.Hardware.Cpu;
      export const Runtime = RuntimeRoot.Hardware.Cpu;
    `,
    resolveDir: path.join(repo, "ZEROS-PRO/Hardware/Cpu"),
    sourcefile: "dd-linux-entry.ts",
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
const hostBytes = fs.readFileSync(path.join(work, "dd-host.bin"));

const HOME = 0x2000000;
const WINDOW = 64 * 1024 * 1024;
const ARGS = 524288;
const ARG_NAMES = ARGS + 32;
const ARG_TEXT = ARGS + 2080;
const PATH_USED = 16384;
const PATH_DATA = PATH_USED + 64;
const SLOT_FD = 192;
const SLOT_GOT = 320;
const INFO_PATH = 1048576;
const INFO_STAT = 1120000;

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
    case "EEXIST": return -17;
    case "EACCES": return -1;
    case "EPERM": return -1;
    case "EBADF": return -9;
    case "EINVAL": return -22;
    case "ENOSPC": return -28;
    case "EMFILE": return -23;
    case "ENFILE": return -23;
    case "ENAMETOOLONG": return -36;
    default: return -5;
  }
}
/* 虚拟路径 -> 沙箱内真实路径。/ 映射到沙箱，.. 到顶就停；绝不逃出沙箱。 */
function resolveVirtual(root, virtualPath) {
  const raw = process.platform === "win32" ? String(virtualPath).replace(/\\/g, "/") : String(virtualPath);
  if (raw.length === 0) return { real: null, norm: "/" };
  const stack = [];
  for (const part of raw.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0) stack.pop();
      continue;
    }
    stack.push(part);
  }
  const real = path.join(root, ...stack);
  const rel = path.relative(root, real);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return { real: null, norm: "/" };
  return { real, norm: "/" + stack.join("/") };
}
function setupFixture(dir, fixture) {
  for (const spec of fixture ?? []) {
    if (spec.dir) {
      fs.mkdirSync(path.join(dir, spec.dir), { recursive: true });
    } else if (spec.file !== undefined) {
      const full = path.join(dir, spec.file);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, spec.body ?? "");
    }
  }
}
function snapshotTree(dir) {
  const out = [];
  function walk(rel) {
    const entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const item = rel ? rel + "/" + entry.name : entry.name;
      if (entry.isDirectory()) {
        out.push("d " + item);
        walk(item);
      } else {
        out.push("f " + item + " " + fs.readFileSync(path.join(dir, item)).toString("base64"));
      }
    }
  }
  walk("");
  return out;
}

function runHost(args, options = {}) {
  const sandbox = fs.mkdtempSync(path.join(work, "host-"));
  setupFixture(sandbox, options.fixture);
  if (options.setup) options.setup(sandbox);
  const window = new Uint8Array(WINDOW);
  const view = new DataView(window.buffer);
  const argv = ["dd", ...args];
  writeU64(window, ARGS, BigInt(argv.length));
  let textOffset = 0;
  for (let index = 0; index < argv.length; index += 1) {
    const bytes = Buffer.from(argv[index], "utf8");
    assert.ok(index < 128, "参数个数不能超过 128");
    assert.ok(textOffset + bytes.length <= 8192, "参数字节总数不能超过 8192");
    writeU64(window, ARG_NAMES + index * 8, BigInt(bytes.length));
    window.set(bytes, ARG_TEXT + textOffset);
    textOffset += bytes.length;
  }
  const stdinBuffer = Buffer.from(options.stdin ?? []);
  let stdinPos = 0;
  const stdoutChunks = [];
  const stderrChunks = [];
  const files = new Map();
  let nextFd = 3;
  const scenario = options.scenario ?? {};
  const readPathRequest = () => {
    const length = Number(readU64(window, PATH_USED));
    if (length < 0 || length > 8192) return "";
    const bytes = Buffer.alloc(length);
    for (let index = 0; index < length; index += 1) bytes[index] = window[PATH_DATA + index * 8];
    return bytes.toString("utf8");
  };
  const readInfoPath = () => {
    const bytes = [];
    for (let index = 0; index < 8192; index += 1) {
      const octet = window[INFO_PATH + index * 8];
      if (octet === 0 || octet === undefined) break;
      bytes.push(octet);
    }
    return Buffer.from(bytes).toString("utf8");
  };
  const writeStat = (stat) => {
    writeU64(window, INFO_STAT, BigInt(stat.isDirectory() ? 2 : stat.isFile() ? 1 : 3));
    writeU64(window, INFO_STAT + 8, BigInt(stat.size));
    writeU64(window, INFO_STAT + 16, BigInt(stat.mode));
    writeU64(window, INFO_STAT + 24, BigInt(stat.uid ?? 0));
    writeU64(window, INFO_STAT + 32, BigInt(stat.gid ?? 0));
    writeU64(window, INFO_STAT + 40, BigInt(stat.dev ?? 0));
    writeU64(window, INFO_STAT + 48, BigInt(stat.ino ?? 0));
    writeU64(window, INFO_STAT + 56, BigInt(stat.nlink ?? 1));
    writeU64(window, INFO_STAT + 64, BigInt(Math.trunc(stat.atimeMs ?? 0)));
    writeU64(window, INFO_STAT + 72, BigInt(Math.trunc(stat.mtimeMs ?? 0)));
    writeU64(window, INFO_STAT + 80, BigInt(Math.trunc(stat.ctimeMs ?? 0)));
  };
  const sizeOfReal = (rec) => {
    if (rec.dir) return 0;
    try { return fs.fstatSync(rec.fd).size; } catch { return 0; }
  };
  const platform = {
    svc(envelope, address) {
      const env = new DataView(envelope.buffer, envelope.byteOffset, envelope.byteLength);
      const group = env.getBigUint64(24, true);
      const envelopeOp = env.getBigUint64(32, true);
      if (group === 1n && envelopeOp === 36n) return 0n; /* core() */
      if (group === 2n && envelopeOp === 1n) return BigInt(HOME); /* 界限 */
      if (group !== 7n) return 0n;
      const base = Number(address - BigInt(HOME));
      const op = view.getBigUint64(base + 32, true);
      const a0 = view.getBigUint64(base + 96, true);
      const a1 = view.getBigUint64(base + 104, true);
      const a2 = view.getBigUint64(base + 112, true);
      const a3 = view.getBigUint64(base + 120, true);
      try {
        if (op === 50n) {
          const vpath = readPathRequest();
          const resolved = resolveVirtual(sandbox, vpath);
          if (resolved.real === null) return -2n;
          const flags = Number(a0);
          let stat = null;
          try { stat = fs.lstatSync(resolved.real); } catch { /* 不存在 */ }
          if (stat !== null && stat.isDirectory()) {
            if (flags !== 0) return -21n;
            const fd = nextFd++;
            files.set(fd, { dir: true, pos: 0, append: false });
            writeU64(window, SLOT_FD, BigInt(fd));
            return 0n;
          }
          if (stat === null && flags === 0) return -2n;
          if (flags === 2 && stat === null) return -2n;
          const mode = flags === 0 ? "r" : flags === 1 ? "w" : flags === 2 ? "r+" : "a";
          let realFd;
          try { realFd = fs.openSync(resolved.real, mode); } catch (error) { return BigInt(errnoCode(error)); }
          const fd = nextFd++;
          files.set(fd, { fd: realFd, pos: 0, append: flags === 3, dir: false });
          writeU64(window, SLOT_FD, BigInt(fd));
          return 0n;
        }
        if (op === 51n) {
          const fd = Number(a0);
          const offset = Number(a1);
          const address = Number(a2 - BigInt(HOME));
          const count = Number(a3);
          if (address < 0 || count < 0 || address + count * 8 > WINDOW) return -14n;
          let got = 0;
          if (fd === 0) {
            const want = Math.min(count, stdinBuffer.length - stdinPos);
            got = Math.max(0, want);
            if (scenario.stdinChunk > 0 && got > scenario.stdinChunk) got = scenario.stdinChunk;
            if (scenario.stdinReadError && stdinPos === scenario.stdinReadError) return -5n;
            for (let index = 0; index < got; index += 1) window[address + index * 8] = stdinBuffer[stdinPos + index];
            stdinPos += got;
          } else {
            const rec = files.get(fd);
            if (rec === undefined || fd === 1 || fd === 2) return -9n;
            if (rec.dir) return -21n;
            const effective = offset > rec.pos ? offset : rec.pos;
            if (scenario.readErrorAt !== undefined && effective === scenario.readErrorAt) return -5n;
            const room = Math.max(0, sizeOfReal(rec) - effective);
            got = Math.min(count, room);
            if (scenario.shortRead > 0 && got > scenario.shortRead) got = scenario.shortRead;
            if (got > 0) {
              const temp = Buffer.alloc(got);
              let n = 0;
              try { n = fs.readSync(rec.fd, temp, 0, got, effective); } catch (error) { return BigInt(errnoCode(error)); }
              got = n;
              for (let index = 0; index < got; index += 1) window[address + index * 8] = temp[index];
            }
            rec.pos = effective + got;
          }
          writeU64(window, SLOT_GOT, BigInt(got));
          return 0n;
        }
        if (op === 52n) {
          const fd = Number(a0);
          const offset = Number(a1);
          const address = Number(a2 - BigInt(HOME));
          let count = Number(a3);
          if (address < 0 || count < 0 || address + count * 8 > WINDOW) return -14n;
          if (fd === 1 || fd === 2) {
            const bytes = Buffer.alloc(count);
            for (let index = 0; index < count; index += 1) bytes[index] = window[address + index * 8];
            (fd === 1 ? stdoutChunks : stderrChunks).push(bytes);
            writeU64(window, SLOT_GOT, BigInt(count));
            return 0n;
          }
          if (fd === 0) return -9n;
          const rec = files.get(fd);
          if (rec === undefined || rec.dir) return -9n;
          if (scenario.writeError === true) return -28n;
          if (scenario.shortWrite > 0 && count > scenario.shortWrite) count = scenario.shortWrite;
          if (count === 0) {
            writeU64(window, SLOT_GOT, 0n);
            return 0n;
          }
          const temp = Buffer.alloc(count);
          for (let index = 0; index < count; index += 1) temp[index] = window[address + index * 8];
          let wrote = 0;
          try {
            if (rec.append) {
              wrote = fs.writeSync(rec.fd, temp, 0, count, null);
              rec.pos = fs.fstatSync(rec.fd).size;
            } else {
              const effective = offset > rec.pos ? offset : rec.pos;
              wrote = fs.writeSync(rec.fd, temp, 0, count, effective);
              rec.pos = effective + wrote;
            }
          } catch (error) {
            return BigInt(errnoCode(error));
          }
          writeU64(window, SLOT_GOT, BigInt(wrote));
          return 0n;
        }
        if (op === 53n) {
          const fd = Number(a0);
          if (fd < 3) return 0n;
          const rec = files.get(fd);
          if (rec === undefined) return -9n;
          if (!rec.dir) { try { fs.closeSync(rec.fd); } catch { /* 已关闭 */ } }
          files.delete(fd);
          return 0n;
        }
        if (op === 54n) {
          const fd = Number(a0);
          if (fd < 3) return -29n;
          const rec = files.get(fd);
          if (rec === undefined || rec.dir) return -29n;
          const offset = Number(BigInt.asIntN(64, a1));
          const whence = Number(a2);
          const base = whence === 0 ? 0 : whence === 1 ? rec.pos : sizeOfReal(rec);
          const next = base + offset;
          if (next < 0) return -22n;
          rec.pos = next;
          return BigInt(next);
        }
        if (op === 55n) {
          const vpath = readInfoPath();
          const resolved = resolveVirtual(sandbox, vpath);
          if (resolved.real === null) return -2n;
          let stat;
          try { stat = fs.lstatSync(resolved.real); } catch (error) { return BigInt(errnoCode(error)); }
          writeStat(stat);
          return 0n;
        }
        if (op === 56n) {
          writeU64(window, 128, BigInt(Date.now()));
          return 0n;
        }
        return -38n;
      } catch (error) {
        return BigInt(errnoCode(error));
      }
    },
  };
  const runtime = new Runtime.ZbinRuntime({
    platform,
    extraMappings: [
      { kind: "ram", start: BigInt(HOME), memory: window, readable: true, writable: true, executable: false, label: "dd:home" },
    ],
  });
  const installed = runtime.loadExecutable(hostBytes, { role: "exec" });
  const outcome = installed.core.runSlice(800_000_000);
  assert.equal(outcome.kind, "halt", `宿主执行没有正常停机：${outcome.kind}`);
  const result = {
    sandbox,
    stdout: Buffer.concat(stdoutChunks),
    stderr: Buffer.concat(stderrChunks),
    status: Number(installed.core.getRegister(0)),
    files: snapshotTree(sandbox),
  };
  if (options.keep !== true) {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
  return result;
}

/* 4. GNU 参考：Linux 直接调用 /usr/bin/dd；Windows 经 Git Bash 的 NUL 参数文件。 */
function resolveGnuDd() {
  const roots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]
    .filter((root) => typeof root === "string" && root.length > 0);
  const argFile = path.join(work, "gnu-argv.bin");
  const invoke = (command, prefix, cwd, args, input) => {
    if (prefix !== null) {
      fs.writeFileSync(
        argFile,
        Buffer.concat(args.map((arg) => Buffer.concat([Buffer.from(arg, "utf8"), Buffer.from([0])]))),
      );
    }
    const result = spawnSync(command, prefix !== null ? [...prefix, argFile] : args, {
      cwd,
      env: { ...process.env, LC_ALL: "C", LANG: "C" },
      input,
      encoding: null,
      maxBuffer: 64 * 1024 * 1024,
      timeout: 30000,
    });
    if (result.error && result.error.code === "ETIMEDOUT") {
      throw new Error(`GNU dd 超时：${args.map((arg) => JSON.stringify(arg)).join(" ")}`);
    }
    return {
      status: result.status,
      stdout: Buffer.from(result.stdout ?? []),
      stderr: Buffer.from(result.stderr ?? []),
    };
  };
  const wrap = (command, prefix, bash) => {
    const run = (args, input, cwd) => invoke(command, prefix, cwd, args, input);
    const probe = run(["--version"], undefined, work);
    const text = probe.stdout.toString("utf8");
    if (probe.status !== 0 || !text.includes("dd (coreutils)")) return null;
    const match = /dd \(coreutils\)\s+(\d+\.\d+(?:\.\d+)?)/.exec(text);
    return { run, version: text, majorMinor: match ? match[1] : "", bash };
  };
  if (process.platform !== "win32") {
    if (!fs.existsSync("/usr/bin/dd")) return null;
    return wrap("/usr/bin/dd", null, fs.existsSync("/bin/bash") ? "/bin/bash" : null);
  }
  const candidates = [
    process.env.GIT_BASH,
    ...roots.flatMap((root) => [path.join(root, "Git", "usr", "bin", "bash.exe"), path.join(root, "Git", "bin", "bash.exe")]),
  ].filter((candidate) => typeof candidate === "string" && fs.existsSync(candidate));
  for (const bash of candidates) {
    const prefix = ["-c", 'mapfile -d "" -t __dd_args < "$1"; exec -a dd /usr/bin/dd "${__dd_args[@]}"', "dd"];
    const found = wrap(bash, prefix, bash);
    if (found !== null) return found;
  }
  return null;
}
const gnu = resolveGnuDd();

function runGnuCase(args, options = {}) {
  const sandbox = fs.mkdtempSync(path.join(work, "gnu-"));
  setupFixture(sandbox, options.fixture);
  if (options.setup) options.setup(sandbox);
  const result = gnu.run(args, options.stdin, sandbox);
  const snap = { ...result, sandbox, files: snapshotTree(sandbox) };
  fs.rmSync(sandbox, { recursive: true, force: true });
  return snap;
}

/* 最终传输行的耗时与速率每次运行都不同；只归一化这一段，其余 stderr 逐字节比较。 */
function normalizeStderr(buffer) {
  return buffer.toString("latin1").replace(/(copied, )[^,\n]+( s, )[^\n]*/g, "$1<time>$2<rate>");
}
function withSetup(options, setup) {
  return { ...options, setup };
}

/* 5. 用例。每个用例给 GNU 和宿主各建一份相同的新沙箱。 */
const cases = [];
const addCase = (name, args, options = {}) => cases.push({ name, args, fixture: [], ...options });
const file = (name, body = "x") => ({ file: name, body });
const dir = (name) => ({ dir: name });
const B = (values) => Buffer.from(values);
const zeros = (count) => Buffer.alloc(count, 0);

/* 经典复制、空输入、stdin/stdout 与块的聚合。 */
addCase("copy-default", ["if=in", "of=out"], { fixture: [file("in", "hello world\n")] });
addCase("copy-binary", ["if=in", "of=out"], {
  fixture: [file("in", Buffer.concat([Buffer.from(Array.from({ length: 256 }, (_, i) => i)), B([0, 255, 10, 13, 0, 65])]))],
});
addCase("copy-empty", ["if=in", "of=out"], { fixture: [file("in", "")] });
addCase("stdin-stdout", [], { stdin: Buffer.from("abc\n") });
addCase("stdin-to-file", ["of=out", "bs=2", "count=2"], { stdin: Buffer.from("abcdef") });
addCase("file-to-stdout", ["if=in", "bs=3"], { fixture: [file("in", "abcdefg")] });
addCase("bs-count", ["if=in", "of=out", "bs=4", "count=2"], { fixture: [file("in", "abcdefghij")] });
addCase("bs-overrides-after", ["if=in", "of=out", "ibs=2", "obs=3", "bs=4", "count=2"], { fixture: [file("in", "abcdefghij")] });
addCase("bs-overrides-before", ["if=in", "of=out", "bs=4", "ibs=2", "obs=3", "count=2"], { fixture: [file("in", "abcdefghij")] });
addCase("ibs-obs", ["if=in", "of=out", "ibs=2", "obs=3"], { fixture: [file("in", "abcdefg")] });
addCase("ibs-gt-obs", ["if=in", "of=out", "ibs=5", "obs=2"], { fixture: [file("in", "abcdefghijkl")] });
addCase("obs-gt-ibs", ["if=in", "of=out", "ibs=2", "obs=5"], { fixture: [file("in", "abcdefghijkl")] });
addCase("count-zero-truncates", ["if=in", "of=out", "count=0"], { fixture: [file("in", "abc"), file("out", "OLD")] });
addCase("count-blocks", ["if=in", "of=out", "bs=3", "count=2"], { fixture: [file("in", "abcdefgh")] });
addCase("skip-blocks", ["if=in", "of=out", "bs=4", "skip=2"], { fixture: [file("in", "ABCDEFGHIJ")] });
addCase("skip-bytes", ["if=in", "of=out", "bs=4", "skip=6", "iflag=skip_bytes"], { fixture: [file("in", "ABCDEFGHIJ")] });
addCase("skip-bytes-partial", ["if=in", "of=out", "bs=4", "skip=5", "iflag=skip_bytes"], { fixture: [file("in", "ABCDEFGHIJ")] });
addCase("skip-count-bytes", ["if=in", "of=out", "bs=4", "skip=3", "count=5", "iflag=skip_bytes,count_bytes"], {
  fixture: [file("in", "ABCDEFGHIJKLMN")],
});
addCase("count-bytes", ["if=in", "of=out", "bs=4", "count=6", "iflag=count_bytes"], { fixture: [file("in", "ABCDEFGHIJKLMN")] });
addCase("skip-past-eof", ["if=in", "of=out", "bs=2", "skip=5"], { fixture: [file("in", "ABCD")] });
addCase("skip-past-eof-stdin", ["of=out", "bs=2", "skip=5"], { stdin: Buffer.from("ABCD") });
addCase("stdin-skip", ["of=out", "bs=2", "skip=1"], { stdin: Buffer.from("ABCD") });
addCase("skip-to-eof", ["if=in", "of=out", "bs=2", "skip=2"], { fixture: [file("in", "ABCD")] });

/* seek：新文件、已有文件保留前段、seek_bytes、obs 单位。 */
addCase("seek-new", ["if=in", "of=out", "bs=2", "seek=2"], { fixture: [file("in", "ABCD")] });
addCase("seek-existing", ["if=in", "of=out", "bs=2", "seek=2"], { fixture: [file("in", "AB"), file("out", "OLDOLDOLD")] });
addCase("seek-existing-empty-input", ["if=in", "of=out", "bs=2", "seek=2"], { fixture: [file("in", ""), file("out", "OLDLONGDATA")] });
addCase("seek-bytes", ["if=in", "of=out", "bs=2", "seek=3", "oflag=seek_bytes"], { fixture: [file("in", "ABCD")] });
addCase("seek-bytes-existing", ["if=in", "of=out", "bs=2", "seek=1", "oflag=seek_bytes"], { fixture: [file("in", "AB"), file("out", "OLDLONGDATA")] });
addCase("seek-obs3", ["if=in", "of=out", "ibs=2", "obs=3", "seek=2"], { fixture: [file("in", "ABCD")] });
addCase("seek-and-copy", ["if=in", "of=out", "bs=1", "seek=3", "oflag=seek_bytes"], { fixture: [file("in", "XYZ")] });

/* 数值后缀、只写后缀与 NxM 连乘：用 count=0 + seek=1 让输出文件大小等于 obs。 */
const suffixSizes = [
  ["c", 1], ["w", 2], ["b", 512], ["k", 1024], ["K", 1024], ["kB", 1000],
  ["KB", 1000], ["KiB", 1024], ["MB", 1000000], ["M", 1048576], ["MiB", 1048576],
];
for (const [spec, size] of suffixSizes) {
  addCase(`suffix-${spec}`, ["count=0", `obs=${spec}`, "seek=1", "of=out", "status=none"], {
    assertOutSize: { name: "out", size },
  });
}
for (const [spec, size] of [["2x3", 6], ["2x3x4", 24], ["1Kx2", 2048], ["2Kx3", 6144], ["2x512", 1024]]) {
  addCase(`multiply-${spec}`, ["count=0", `obs=${spec}`, "seek=1", "of=out", "status=none"], {
    assertOutSize: { name: "out", size },
  });
}
for (const [spec, size] of [["k", 1024], ["K", 1024], ["c", 1], ["b", 512], ["w", 2]]) {
  addCase(`suffix-alone-${spec}`, ["count=0", `obs=${spec}`, "seek=1", "of=out", "status=none"], {
    assertOutSize: { name: "out", size },
  });
}
addCase("suffix-bs-1k-copy", ["if=in", "of=out", "bs=1k"], { fixture: [file("in", Buffer.alloc(3000, 97))] });
addCase("suffix-bs-1kB-copy", ["if=in", "of=out", "bs=1kB"], { fixture: [file("in", Buffer.alloc(2500, 97))] });
addCase("suffix-bs-multiply-copy", ["if=in", "of=out", "bs=2x3", "count=1"], { fixture: [file("in", "abcdefgh")] });
addCase("suffix-lead-space-count", ["if=in", "of=out", "bs=3", "count= 2"], { fixture: [file("in", "abcdefgh")] });

/* GNU 数值/操作数诊断。 */
for (const [label, args] of [
  ["count-abc", ["count=abc"]],
  ["bs-zero", ["bs=0"]],
  ["ibs-zero", ["ibs=0"]],
  ["obs-zero", ["obs=0"]],
  ["cbs-zero", ["cbs=0"]],
  ["count-negative", ["count=-1"]],
  ["bs-lower-m", ["bs=1m"]],
  ["bs-upper-X", ["bs=2X3"]],
  ["count-yotta-overflow", ["count=1Y"]],
  ["bs-yotta-overflow", ["bs=1Y"]],
  ["count-exa-overflow", ["count=16E"]],
  ["bs-exa-overflow", ["bs=16E"]],
  ["count-u64-overflow", ["count=18446744073709551616"]],
  ["bs-u64-overflow", ["bs=18446744073709551615"]],
  ["bs-pure-overflow", ["bs=18446744073709551616"]],
  ["bs-multiply-huge", ["bs=2x9223372036854775808"]],
  ["count-multiply-u64", ["count=18446744073709551615x1", "of=out", "bs=4", "if=in"]],
  ["count-multiply-overflow", ["count=18446744073709551615x2"]],
]) {
  addCase(`number-${label}`, args, { fixture: [file("in", "abcdefgh")] });
}
addCase("number-zero-x-warning-count", ["count=0x10", "if=in", "of=out"], { fixture: [file("in", "abcdefgh")] });
addCase("number-zero-x-warning-bs", ["bs=0x10"], { fixture: [] });
addCase("number-double-zero-x-bs", ["bs=00x10"], { fixture: [] });
addCase("number-u64-max-count", ["count=18446744073709551615", "if=in", "of=out"], { fixture: [file("in", "abcdefgh")] });

/* 转换。 */
addCase("conv-ucase", ["if=in", "of=out", "conv=ucase"], { fixture: [file("in", "Hello, World!\n")] });
addCase("conv-lcase", ["if=in", "of=out", "conv=lcase"], { fixture: [file("in", "Hello, World!\n")] });
addCase("conv-swab-default", ["if=in", "of=out", "conv=swab"], { fixture: [file("in", "ABCDE")] });
addCase("conv-swab-bs4", ["if=in", "of=out", "bs=4", "conv=swab"], { fixture: [file("in", "ABCDE")] });
addCase("conv-swab-bs3", ["if=in", "of=out", "bs=3", "conv=swab"], { fixture: [file("in", "ABCDEFG")] });
addCase("conv-swab-bs3-even", ["if=in", "of=out", "bs=3", "conv=swab"], { fixture: [file("in", "ABCDEF")] });
addCase("conv-block", ["if=in", "of=out", "conv=block", "cbs=4"], { fixture: [file("in", "a\nbc\nLonger than four\nend")] });
addCase("conv-block-trailing-newline", ["if=in", "of=out", "conv=block", "cbs=4"], { fixture: [file("in", "a\nbc\nLonger than four\n")] });
addCase("conv-block-empty", ["if=in", "of=out", "conv=block", "cbs=4"], { fixture: [file("in", "")] });
addCase("conv-unblock", ["if=in", "of=out", "conv=unblock", "cbs=4"], { fixture: [file("in", "a   bc  Longer")] });
addCase("conv-unblock-plain", ["if=in", "of=out", "conv=unblock", "cbs=4"], { fixture: [file("in", "a   abcd")] });
addCase("conv-unblock-partial", ["if=in", "of=out", "conv=unblock", "cbs=4"], { fixture: [file("in", "ab")] });
addCase("conv-unblock-empty", ["if=in", "of=out", "conv=unblock", "cbs=4"], { fixture: [file("in", "")] });
addCase("conv-cbs-without-block", ["if=in", "of=out", "cbs=4"], { fixture: [file("in", "abc\ndef\n")] });
addCase("conv-sync", ["if=in", "of=out", "ibs=4", "obs=4", "conv=sync"], { fixture: [file("in", "abcdefghij")] });
addCase("conv-sync-obs2", ["if=in", "of=out", "ibs=4", "obs=2", "conv=sync"], { fixture: [file("in", "abcdefghij")] });
addCase("conv-sync-bs4", ["if=in", "of=out", "bs=4", "conv=sync"], { fixture: [file("in", "abcdefghij")] });
addCase("conv-sync-block", ["if=in", "of=out", "conv=sync,block", "cbs=4", "ibs=4"], { fixture: [file("in", "a\nbc\n")] });
addCase("conv-sync-count-bytes", ["if=in", "of=out", "bs=4", "count=2", "conv=sync", "iflag=count_bytes"], {
  fixture: [file("in", "abcdefgh")],
});
const allBytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
addCase("conv-ascii-table", ["if=in", "of=out", "conv=ascii"], { fixture: [file("in", allBytes)] });
addCase("conv-ebcdic-table", ["if=in", "of=out", "conv=ebcdic"], { fixture: [file("in", allBytes)] });
addCase("conv-ibm-table", ["if=in", "of=out", "conv=ibm"], { fixture: [file("in", allBytes)] });
addCase("conv-ebcdic-block", ["if=in", "of=out", "conv=ebcdic", "block", "cbs=4"], { fixture: [file("in", "a\nbc\nLong\nend")] });
addCase("conv-ascii-unblock", ["if=in", "of=out", "conv=ascii", "unblock", "cbs=4"], { fixture: [file("in", "a   bc  Longer")] });
addCase("conv-ascii-ucase", ["if=in", "of=out", "conv=ascii,ucase"], { fixture: [file("in", allBytes)] });
addCase("conv-ucase-ebcdic", ["if=in", "of=out", "conv=ucase,ebcdic"], { fixture: [file("in", "abcXYZ")] });
addCase("conv-repeated-merge", ["if=in", "of=out", "conv=ucase", "conv=swab", "bs=4"], { fixture: [file("in", "abcdEFGH")] });
addCase("iflag-append-noop", ["if=in", "of=out", "bs=2", "iflag=append"], { fixture: [file("in", "ABCD")] });
addCase("oflag-noctty-noop", ["if=in", "of=out", "bs=2", "oflag=noctty"], { fixture: [file("in", "ABCD")] });
addCase("conv-sparse-zeros", ["if=in", "of=out", "bs=4", "conv=sparse"], { fixture: [file("in", zeros(16))] });
addCase("conv-sparse-mixed", ["if=in", "of=out", "bs=4", "conv=sparse"], {
  fixture: [file("in", Buffer.concat([zeros(8), Buffer.from("ABCD"), zeros(8)]))],
});
addCase("conv-sparse-seek", ["if=in", "of=out", "bs=2", "conv=sparse", "seek=2"], { fixture: [file("in", "ABCD")] });
addCase("conv-sparse-tail", ["if=in", "of=out", "bs=4", "conv=sparse"], { fixture: [file("in", Buffer.concat([Buffer.from("ABCD"), zeros(12)]))] });

/* 转换/标志的互斥与非法符号诊断。 */
for (const [label, args] of [
  ["unknown-conv", ["conv=nope"]],
  ["unknown-conv-empty", ["conv="]],
  ["unknown-iflag", ["iflag=nope"]],
  ["unknown-oflag", ["oflag=nope"]],
  ["unknown-status", ["status=nope"]],
  ["combine-ascii-ebcdic", ["conv=ascii,ebcdic"]],
  ["combine-ascii-ibm", ["conv=ascii,ibm"]],
  ["combine-ebcdic-ibm", ["conv=ebcdic,ibm"]],
  ["combine-block-unblock", ["conv=block,unblock", "cbs=4"]],
  ["combine-lcase-ucase", ["conv=lcase", "conv=ucase"]],
  ["combine-excl-nocreat", ["conv=excl,nocreat"]],
  ["output-fullblock", ["oflag=fullblock"]],
  ["input-seek-bytes", ["iflag=seek_bytes"]],
  ["output-count-bytes", ["oflag=count_bytes"]],
  ["output-skip-bytes", ["oflag=skip_bytes"]],
  ["unknown-operand", ["foo"]],
  ["unknown-operand-eq", ["foo=bar"]],
  ["empty-operand-name", ["=x"]],
  ["if-empty", ["if="]],
  ["of-empty", ["of="]],
  ["missing-if", ["if=missing", "of=out"]],
  ["missing-of-parent", ["if=in", "of=no/dir/out"], { fixture: [file("in", "abc")] }],
  ["of-directory", ["if=in", "of=d"], { fixture: [file("in", "abc"), dir("d")] }],
  ["input-unknown-flag", ["iflag=bogus"]],
  ["oflag-unknown-2", ["oflag=seek_bytes,count_bytes"]],
]) {
  addCase(`diag-${label}`, args, { fixture: [] });
}
addCase("read-directory", ["if=d", "of=out"], { fixture: [dir("d")] });

/* 打开方式：notrunc/excl/nocreat/append。 */
addCase("conv-notrunc-existing", ["if=in", "of=out", "bs=2", "count=1", "conv=notrunc"], { fixture: [file("in", "AB"), file("out", "OLDOLD")] });
addCase("conv-notrunc-new", ["if=in", "of=out", "bs=2", "count=1", "conv=notrunc"], { fixture: [file("in", "AB")] });
addCase("conv-notrunc-seek", ["if=in", "of=out", "bs=2", "count=1", "conv=notrunc", "seek=1"], { fixture: [file("in", "AB"), file("out", "OLDOLD")] });
addCase("conv-excl-existing", ["if=in", "of=out", "bs=2", "count=1", "conv=excl"], { fixture: [file("in", "AB"), file("out", "OLD")] });
addCase("conv-excl-new", ["if=in", "of=out", "bs=2", "count=1", "conv=excl"], { fixture: [file("in", "AB")] });
addCase("conv-nocreat-missing", ["if=in", "of=out", "bs=2", "count=1", "conv=nocreat"], { fixture: [file("in", "AB")] });
addCase("conv-nocreat-existing", ["if=in", "of=out", "bs=2", "count=1", "conv=nocreat"], { fixture: [file("in", "AB"), file("out", "OLDOLD")] });
addCase("conv-nocreat-notrunc-existing", ["if=in", "of=out", "bs=2", "count=1", "conv=nocreat,notrunc"], { fixture: [file("in", "AB"), file("out", "OLDOLD")] });
addCase("oflag-append-existing", ["if=in", "of=out", "bs=2", "count=1", "oflag=append"], { fixture: [file("in", "AB"), file("out", "OLDOLD")] });
addCase("oflag-append-notrunc-existing", ["if=in", "of=out", "bs=2", "count=1", "oflag=append", "conv=notrunc"], { fixture: [file("in", "AB"), file("out", "OLDOLD")] });
addCase("oflag-append-notrunc-new", ["if=in", "of=out", "bs=2", "count=1", "oflag=append", "conv=notrunc"], { fixture: [file("in", "AB")] });
addCase("oflag-append-notrunc-seek", ["if=in", "of=out", "bs=2", "count=1", "oflag=append", "conv=notrunc", "seek=1"], { fixture: [file("in", "AB"), file("out", "OLDOLD")] });

/* 同文件：GNU dd 8.32 不检测，输出先截断。 */
addCase("same-file", ["if=in", "of=in", "bs=512", "count=1"], { fixture: [file("in", Buffer.alloc(2000, 97))] });
addCase("same-file-no-count", ["if=in", "of=in", "bs=512"], { fixture: [file("in", Buffer.alloc(2000, 97))] });
addCase("same-file-notrunc", ["if=in", "of=in", "bs=512", "count=1", "conv=notrunc"], { fixture: [file("in", "ABCDEFGH")] });
addCase("same-file-append-notrunc", ["if=in", "of=in", "bs=4", "count=1", "oflag=append", "conv=notrunc"], { fixture: [file("in", "ABCDEFGH")] });
addCase("same-file-hardlink", ["if=in", "of=link", "bs=512", "count=1"], withSetup({ fixture: [file("in", Buffer.alloc(2000, 97))] }, (sandbox) => {
  fs.linkSync(path.join(sandbox, "in"), path.join(sandbox, "link"));
}));

/* status 与统计格式。 */
addCase("status-none", ["if=in", "of=out", "bs=1", "count=1", "status=none"], { fixture: [file("in", "abcdef")] });
addCase("status-noxfer", ["if=in", "of=out", "bs=1", "count=1", "status=noxfer"], { fixture: [file("in", "abcdef")] });
addCase("status-progress", ["if=in", "of=out", "bs=1", "count=1", "status=progress"], { fixture: [file("in", "abcdef")] });
for (const size of [0, 1, 10, 511, 512, 513, 1000, 1024, 1500, 10000, 100000]) {
  addCase(`stats-size-${size}`, ["if=in", "of=out", "bs=512"], { fixture: [file("in", Buffer.alloc(size, 97))] });
}

/* 选项解析：帮助/版本、长选项缩写、未知选项、操作数置换与 --。 */
for (const [label, args] of [
  ["help", ["--help"]],
  ["he", ["--he"]],
  ["h-prefix", ["--h"]],
  ["version", ["--version"]],
  ["v-prefix", ["--v"]],
  ["ver-prefix", ["--ver"]],
  ["short-h-unknown", ["-h"]],
  ["short-x-unknown", ["-x"]],
  ["short-cluster", ["-hx"]],
  ["long-unknown", ["--bogus"]],
  ["long-unknown-value", ["--bogus=1"]],
  ["help-takes-no-arg", ["--help=x"]],
  ["version-takes-no-arg", ["--version=x"]],
  ["old-append-unknown", ["--append"]],
  ["old-notrunc-unknown", ["--notrunc"]],
  ["dashdash-help-is-operand", ["--", "--help"]],
  ["single-dash-operand", ["-"]],
  ["help-wins-over-later-bad", ["--help", "--bogus"]],
  ["version-wins-over-later-help", ["--version", "--help"]],
]) {
  addCase(`option-${label}`, args, { fixture: [] });
}
addCase("option-help-after-operand", ["if=in", "of=out", "--help"], { fixture: [file("in", "abc")] });
addCase("option-dashdash-operands", ["--", "if=in", "of=out", "bs=2"], { fixture: [file("in", "abcd")] });
addCase("option-unknown-before-help", ["--bogus", "--help"], { fixture: [] });

/* 写入非可寻址 stdout 的 seek 错误：spawnSync 的 stdout 就是管道，GNU 与宿主都应拒绝。 */
addCase("seek-stdout-pipe", ["if=in", "bs=1", "seek=2"], { fixture: [file("in", "ABCDEFGH")] });

/* 6. 执行对照。 */
let checked = 0;
if (gnu === null) {
  /* 没有 GNU dd 时仍做宿主自检：一条基本复制与一条转换。 */
  const smoke = runHost(["if=in", "of=out", "bs=4", "conv=ucase"], { fixture: [file("in", "abcdef")] });
  assert.equal(smoke.status, 0);
  assert.ok(smoke.files.includes(`f out ${Buffer.from("ABCDEF").toString("base64")}`));
  console.log("dd-gnu: Plan 编译与宿主执行通过；未找到 GNU dd，跳过全部 GNU 对照用例");
} else {
  for (const testCase of cases) {
    const label = `dd ${testCase.args.map((arg) => JSON.stringify(arg)).join(" ")} (${testCase.name})`;
    const expected = runGnuCase(testCase.args, testCase);
    const actual = runHost(testCase.args, testCase);
    assert.equal(actual.status, expected.status, `${label} 退出码不同`);
    assert.deepEqual(actual.stdout, expected.stdout, `${label} stdout 不同：${JSON.stringify(actual.stdout.toString("latin1"))} != ${JSON.stringify(expected.stdout.toString("latin1"))}`);
    assert.equal(
      normalizeStderr(actual.stderr),
      normalizeStderr(expected.stderr),
      `${label} stderr 不同：\n实际 ${JSON.stringify(actual.stderr.toString("latin1"))}\nGNU  ${JSON.stringify(expected.stderr.toString("latin1"))}`,
    );
    assert.deepEqual(actual.files, expected.files, `${label} 执行后的文件树不同`);
    if (testCase.assertOutSize !== undefined) {
      const { name, size } = testCase.assertOutSize;
      assert.ok(actual.files.includes(`f ${name} ${Buffer.alloc(size, 0).toString("base64")}`), `${label} 输出文件应为 ${size} 个 NUL`);
    }
    checked += 1;
  }

  /* --help/--version 的语义。8.32 本机 Git Bash 的 help 与嵌入文案逐字节一致时做精确比较；
     其他构建（如 Linux 8.32 会列出 nofollow、没有 binary/text 行）只核对稳定段落。 */
  const helpProbe = gnu.run(["--help"], undefined, work);
  const helpText = helpProbe.stdout.toString("utf8");
  const exactHelpVariant = helpText.includes("binary    use binary I/O for data") && !helpText.includes("nofollow  do not follow symlinks");
  const hostHelp = runHost(["--help"], {});
  assert.equal(hostHelp.status, 0, "dd --help 退出码应为 0");
  assert.equal(hostHelp.stderr.length, 0, "dd --help stderr 应为空");
  if (gnu.majorMinor === "8.32" && exactHelpVariant) {
    assert.deepEqual(hostHelp.stdout, helpProbe.stdout, "dd --help stdout 应与 GNU 8.32 逐字节一致");
  } else {
    const text = hostHelp.stdout.toString("utf8");
    for (const needle of [
      "Usage: dd [OPERAND]...",
      "bs=BYTES", "cbs=BYTES", "conv=CONVS", "iflag=FLAGS", "oflag=FLAGS", "status=LEVEL",
      "N and BYTES may be followed by the following multiplicative suffixes:",
      "Each CONV symbol may be:", "ascii", "ebcdic", "ibm", "block", "unblock", "lcase", "ucase",
      "sparse", "swab", "sync", "excl", "nocreat", "notrunc", "noerror", "fdatasync", "fsync",
      "Each FLAG symbol may be:", "fullblock", "count_bytes", "skip_bytes", "seek_bytes",
      "Sending a USR1 signal", "--help     display this help and exit", "--version  output version information and exit",
    ]) {
      assert.ok(text.includes(needle), `dd --help 缺少 ${needle}`);
    }
  }
  const versionProbe = gnu.run(["--version"], undefined, work);
  const hostVersion = runHost(["--version"], {});
  assert.equal(hostVersion.status, 0, "dd --version 退出码应为 0");
  assert.equal(hostVersion.stderr.length, 0, "dd --version stderr 应为空");
  if (gnu.majorMinor === "8.32") {
    assert.deepEqual(hostVersion.stdout, versionProbe.stdout, "dd --version stdout 应与 GNU 8.32 逐字节一致");
  } else {
    assert.match(hostVersion.stdout.toString("utf8"), /^dd \(coreutils\) /);
  }
  checked += 2;

  /* 宿主专项：注入读错/写错与短读。GNU 8.32 的相同路径已在文件头与注释里由大管道/写满设备证实；
     这里断言的是本实现按 GNU dd.c 规则产生的记录、字节、文件内容与退出码。 */
  const stats = (inLine, outLine, tail, truncated) => {
    let text = "";
    if (inLine !== null) text += `${inLine} records in\n${outLine} records out\n`;
    if (truncated) text += `${truncated}\n`;
    return text + `${tail}\n`;
  };
  const hostOnly = [
    {
      name: "seek-prefix-read-error-keeps-original",
      args: ["if=in", "of=out", "bs=4", "seek=2"],
      fixture: [file("in", "DATA"), file("out", "original content")],
      scenario: { shortRead: 4, readErrorAt: 4 },
      expect: { status: 1, stderr: "dd: cannot preserve prefix of 'out'\n", out: "original content" },
    },
    {
      name: "read-error-stops",
      args: ["if=in", "of=out", "bs=4"],
      fixture: [file("in", "ABCDEFGH")],
      scenario: { readErrorAt: 4 },
      expect: {
        status: 1,
        stderr: `dd: error reading 'in': Input/output error\n${stats("1+0", "1+0", "4 bytes copied, 0 s, 0 B/s")}`,
        out: "ABCD",
      },
    },
    {
      name: "read-error-noerror-continues",
      args: ["if=in", "of=out", "bs=4", "conv=noerror"],
      fixture: [file("in", "ABCDEFGH")],
      scenario: { readErrorAt: 4 },
      expect: {
        status: 0,
        stderr: `dd: error reading 'in': Input/output error\n${stats("1+0", "1+0", "4 bytes copied, 0 s, 0 B/s")}${stats("1+0", "1+0", "4 bytes copied, 0 s, 0 B/s")}`,
        out: "ABCD",
      },
    },
    {
      name: "read-error-noerror-sync",
      args: ["if=in", "of=out", "bs=4", "conv=noerror,sync"],
      fixture: [file("in", "ABCDEFGH")],
      scenario: { readErrorAt: 4 },
      expect: {
        status: 0,
        stderr: `dd: error reading 'in': Input/output error\n${stats("1+0", "1+0", "4 bytes copied, 0 s, 0 B/s")}${stats("1+1", "2+0", "8 bytes copied, 0 s, 0 B/s")}`,
        out: Buffer.concat([Buffer.from("ABCD"), zeros(4)]),
      },
    },
    {
      name: "write-error-full-block-direct",
      args: ["if=in", "of=out", "bs=4"],
      fixture: [file("in", "ABCDEFGH")],
      scenario: { writeError: true },
      expect: {
        status: 1,
        stderr: `dd: error writing 'out': No space left on device\n${stats("1+0", "0+0", "0 bytes copied, 0 s, 0 B/s")}`,
        out: "",
      },
    },
    {
      name: "write-error-full-block-buffered",
      args: ["if=in", "of=out", "conv=lcase"],
      fixture: [file("in", Buffer.alloc(600, 65))],
      scenario: { writeError: true },
      expect: {
        status: 1,
        stderr: `dd: writing to 'out': No space left on device\n${stats("1+0", "0+0", "0 bytes copied, 0 s, 0 B/s")}`,
        out: "",
      },
    },
    {
      name: "write-error-final-partial",
      args: ["if=in", "of=out", "bs=4"],
      fixture: [file("in", "AB")],
      scenario: { writeError: true },
      expect: {
        status: 1,
        stderr: `dd: error writing 'out': No space left on device\n${stats("0+1", "0+0", "0 bytes copied, 0 s, 0 B/s")}`,
        out: "",
      },
    },
    {
      name: "short-read-without-fullblock",
      args: ["bs=10", "count=1"],
      stdin: Buffer.from("abcdef"),
      scenario: { stdinChunk: 2 },
      expect: {
        status: 0,
        stderr: stats("0+1", "0+1", "2 bytes copied, 0 s, 0 B/s"),
        stdout: "ab",
      },
    },
    {
      name: "short-read-with-fullblock",
      args: ["bs=10", "count=1", "iflag=fullblock"],
      stdin: Buffer.from("abcdef"),
      scenario: { stdinChunk: 2 },
      expect: {
        status: 0,
        stderr: stats("0+1", "0+1", "6 bytes copied, 0 s, 0 B/s"),
        stdout: "abcdef",
      },
    },
    {
      name: "short-write-loop",
      args: ["if=in", "of=out", "bs=8"],
      fixture: [file("in", "ABCDEFGHIJKLMNOP")],
      scenario: { shortWrite: 3 },
      expect: { status: 0, stderr: stats("2+0", "2+0", "16 bytes copied, 0 s, 0 B/s"), out: "ABCDEFGHIJKLMNOP" },
    },
  ];
  for (const testCase of hostOnly) {
    const actual = runHost(testCase.args, testCase);
    const label = `dd 宿主专项 ${testCase.name}`;
    assert.equal(actual.status, testCase.expect.status, `${label} 退出码不同：stderr=${JSON.stringify(actual.stderr.toString("latin1"))}`);
    assert.equal(normalizeStderr(actual.stderr), normalizeStderr(Buffer.from(testCase.expect.stderr, "latin1")), `${label} stderr 不同`);
    if (testCase.expect.stdout !== undefined) {
      assert.equal(actual.stdout.toString("latin1"), testCase.expect.stdout, `${label} stdout 不同`);
    }
    if (testCase.expect.out !== undefined) {
      const out = Buffer.from(testCase.expect.out);
      assert.ok(actual.files.includes(`f out ${out.toString("base64")}`), `${label} 输出文件内容不同`);
    }
    checked += 1;
  }

  /* 明确拒绝、不静默假装支持的打开标志与同步转换。 */
  for (const [arg, needle] of [
    ["iflag=direct", "iflag 'direct'"],
    ["iflag=nonblock", "iflag 'nonblock'"],
    ["iflag=nocache", "iflag 'nocache'"],
    ["iflag=noatime", "iflag 'noatime'"],
    ["iflag=nofollow", "iflag 'nofollow'"],
    ["iflag=directory", "iflag 'directory'"],
    ["oflag=direct", "oflag 'direct'"],
    ["oflag=dsync", "oflag 'dsync'"],
    ["oflag=sync", "oflag 'sync'"],
    ["oflag=nonblock", "oflag 'nonblock'"],
    ["oflag=noatime", "oflag 'noatime'"],
    ["oflag=nocache", "oflag 'nocache'"],
    ["oflag=directory", "oflag 'directory'"],
    ["oflag=nofollow", "oflag 'nofollow'"],
    ["conv=fsync", "conv=fsync/fdatasync"],
    ["conv=fdatasync", "conv=fsync/fdatasync"],
  ]) {
    const actual = runHost(["if=in", "of=out", arg], { fixture: [file("in", "abc")] });
    assert.equal(actual.status, 1, `dd ${arg} 应明确拒绝（退出 1）`);
    assert.equal(actual.stdout.length, 0, `dd ${arg} 不应写 stdout`);
    assert.ok(
      actual.stderr.toString("latin1").includes(`${needle} is not supported on this system`),
      `dd ${arg} 的拒绝诊断不明确：${JSON.stringify(actual.stderr.toString("latin1"))}`,
    );
    checked += 1;
  }

  /* fullblock 的真实 GNU 对照：Git Bash 里用慢速两段管道制造第一次短读。 */
  if (gnu.bash !== null && process.platform === "win32") {
    for (const fullblock of [false, true]) {
      const sandbox = fs.mkdtempSync(path.join(work, "gnu-pipe-"));
      const script = [
        'cd "$1" || exit 99',
        `{ /usr/bin/printf ab; /usr/bin/sleep 0.15; /usr/bin/printf cdef; } | LC_ALL=C /usr/bin/dd bs=10 count=1 ${fullblock ? "iflag=fullblock" : ""} 2>err`,
      ].join("\n");
      const result = spawnSync(gnu.bash, ["-c", script, "dd", sandbox], {
        env: { ...process.env, LC_ALL: "C", LANG: "C" },
        encoding: null,
        maxBuffer: 1024 * 1024,
        timeout: 30000,
      });
      const expected = {
        status: result.status,
        stdout: Buffer.from(result.stdout ?? []),
        stderr: fs.readFileSync(path.join(sandbox, "err")),
      };
      fs.rmSync(sandbox, { recursive: true, force: true });
      const actual = runHost(
        ["bs=10", "count=1", ...(fullblock ? ["iflag=fullblock"] : [])],
        { stdin: Buffer.from("abcdef"), scenario: { stdinChunk: 2 } },
      );
      assert.equal(actual.status, expected.status, `GNU 管道 fullblock=${fullblock} 退出码不同`);
      assert.deepEqual(actual.stdout, expected.stdout, `GNU 管道 fullblock=${fullblock} stdout 不同`);
      assert.equal(normalizeStderr(actual.stderr), normalizeStderr(expected.stderr), `GNU 管道 fullblock=${fullblock} stderr 不同`);
      checked += 1;
    }
  }
  console.log(`dd-gnu: Plan 编译、宿主执行与 ${checked} 个 GNU 对照用例通过（GNU ${gnu.majorMinor}）`);
}

fs.rmSync(work, { recursive: true, force: true });
