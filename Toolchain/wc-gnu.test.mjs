/**
 * wc.obr 的 GNU 8.32 对照回归（只针对本任务）。
 *
 * 1. 用 Toolchain/Build/Plan.mjs 取 bin/wc 的 sources/flags，调用 obrc 编译原文件；
 *    另按任务要求用同一份 flags 加 --legacy 再编一次。不把 wc.obr 文件头的声明当规格。
 * 2. 把 wc.obr 复制成只替换 OS 边界的主机变体：#DYN 与 print/exit/proc/env 的导入去掉，
 *    补 wchost.mr 与桩实现。虚拟根是每例自己的 mkdtemp 沙箱；文件、目录、stdin、stdout、
 *    stderr、退出码经宿主 Zcp3Core/ZbinRuntime 的 svc 平台钩子真执行编出的 ZCP3 机器码。
 * 3. GNU 参考：Linux 直接调用 /usr/bin/wc；Windows 从 ProgramFiles 推导 Git Bash，参数用
 *    沙箱外的 NUL 分隔文件交给 /usr/bin/wc，避开 bash.exe 命令行对引号/换行的二次解析。
 *    每个用例的 GNU 与宿主各建一份全新的 mkdtemp 沙箱。比较 stdout/stderr 原始字节和退出码。
 * 4. 8.32 没有 --total 选项；其 --total=* 是未知长选项，本测试按 8.32 实测核对。
 *    getopt 的诊断措辞随平台不同（Git Bash 8.32 实测 "unknown option -- x"，glibc 是
 *    "invalid option -- 'x'"）；宿主实现按任务参考 Git Bash 写，非 Git Bash 的 GNU 只比较
 *    退出码/stdout 与 Try 提示。C locale 的高位字节可打印性也随 libc 变化：Git Bash 8.32
 *    的 C locale 实测 0xA0..0xFF 可打印（0xAD 除外），glibc C locale 不可打印；这类用例在
 *    非该行为的环境明确跳过并给出原因。UTF-8 用例只在 GNU 的 C.UTF-8/C.utf8 确实按多字节
 *    计数时运行。
 * 5. 没有 GNU wc 时明确跳过对照，仍跑宿主自检并先验证 Plan/legacy 编译。
 * 6. 目录、缺失、空操作数、重名、--files0-from 的各类名单和 POSIXLY_CORRECT 都覆盖；
 *    不可读文件若当前环境无法让 GNU 真失败，则另做宿主专项（桥接 open 返回 EACCES），
 *    断言 wc.obr 的 "Permission denied" 文案、退出码与不打印计数行，并在汇总里注明。
 *
 * 不是客机运行，也不声称验证内核装载、动态库或真实设备；这里验证的是按 Plan 标志真编译出的
 * ZCP3 代码的 getopt、locale 计数、列宽、错误文案、退出码与输出字节。
 */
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

const target = guestTargets(repo).find((item) => item.id === "bin/wc");
assert.ok(target, "Plan.mjs 里必须有 bin/wc");

const workRoot = path.join(repo, "dev", "tmp");
fs.mkdirSync(workRoot, { recursive: true });
const work = fs.mkdtempSync(path.join(workRoot, "wc-linux-"));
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

/* 1. 按 Plan 的 sources/flags 编译原 wc.obr；旧后端只要求能编。 */
compile(target.sources, target.flags, path.join(work, "wc-plan.bin"), "Plan flags 原文件");
compile(target.sources, [...target.flags, "--legacy"], path.join(work, "wc-legacy.bin"), "--legacy 原文件");

/* 2. 生成只替换 OS 边界的主机变体。 */
const wcSource = path.join(repo, "ZerOS-PRO/Resource/Bin/wc.obr");
let source = fs.readFileSync(wcSource, "utf8");
const beforeStrip = source;
source = source
  .split("\n")
  .filter((line) => line.trim() !== "#DYN")
  .filter((line) => !/^import obr\.(sys\.print|proc\.exit|proc\.proc|env\.env);/.test(line.trim()))
  .join("\n");
assert.notEqual(source, beforeStrip, "wc.obr 的 #DYN/OS 导入形态变了，宿主变体需要同步");
assert.ok(source.includes("import obr.text.text;"), "wc.obr 应保留 obr.text.text 导入");
assert.ok(source.includes("import obr.text.width;"), "wc.obr 应保留 obr.text.width 导入");
source = source.replace("import memory;", "import memory;\nimport wchost;\nimport obr.sys.os;");

/* 宿主头：只声明 wc.obr 真的用到的接口与类型。 */
const wchostMr = String.raw`
import memory;
namespace obr {
namespace print {
deRfun out(long home, long from, long count): long;
deRfun flush(long home): long;
}
}
namespace obr {
namespace exit {
deRfun once(long code): long;
}
}
namespace obr {
namespace proc {
deRfun home(): long;
deRfun path(long home): long;
deRfun bytes(long home): long;
deRfun ioOctets(): long;
deRfun slot(long home, long offset): long;
deRfun alloc(long home, long size): long;
deRfun free(long home, long block, long size): long;
deRfun open(long home, long flags): long;
deRfun stat(long home): long;
deRfun readInto(long home, long fd, long offset, long address, long count): long;
deRfun seek(long home, long fd, long offset, long whence): long;
deRfun close(long home, long fd): long;
deRfun write(long home, long fd, long offset, long count): long;
}
}
namespace obr {
namespace env {
enum Status : long { Missing = 2, Argument = 13 }
@Fails deRfun get(string name): string;
}
}
`;
fs.writeFileSync(path.join(work, "wchost.mr"), wchostMr);

/*
 * 宿主桩。地址按宿主 Zcp3Core 的 RAM 映射计算，窗口起点 HOME=0x2000000。
 * 桥接 svc 用 group 7：op 1 stat、2 open、3 read、4 seek、5 close、6 env get、
 * 7 alloc、8 free。路径字符串的布局与 obr.text::put 一致：计数在地址，八位组隔 8 位。
 * 输出/错误/标准输入/环境结果都放在窗口固定偏移；不碰宿主的真实路径。
 */
const stubs = String.raw`
const long hHome = 33554432L;
const long hPath = 16384L;
const long hBytes = 131072L;
const long hStat = 1120000L;
const long hEnv = 1130496L;
const long hOutUsed = 12582912L;
const long hOutData = 12582976L;
const long hOutLimit = 4194304L;
const long hErrUsed = 16777216L;
const long hErrData = 16777280L;
const long hErrLimit = 2097152L;
const long hStdinLen = 18874368L;
const long hStdinData = 19922944L;
const long hEnvLen = 22020096L;
const long hEnvData = 23068672L;

deRfun hBridge(long op, long a0, long a1, long a2, long a3): long {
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
  return obr::text::put(hHome + hPath, path);
}

deRfun obr::print::out(long home, long from, long count): long {
  long used = memory::load64(home + hOutUsed);
  long at = 0L;
  while (at < count) {
    if (used >= hOutLimit) {
      return 1L;
    }
    long value = memory::loadOctet(from + at * 8L);
    if (value < 0L) {
      value = value + 256L;
    }
    memory::storeOctet(value, home + hOutData + used);
    used = used + 1L;
    at = at + 1L;
  }
  memory::store64(used, home + hOutUsed);
  return 0L;
}

deRfun obr::print::flush(long home): long {
  return 0L;
}

deRfun obr::exit::once(long code): long {
  return code;
}

deRfun obr::proc::home(): long {
  return hHome;
}

deRfun obr::proc::path(long home): long {
  return home + hPath;
}

deRfun obr::proc::bytes(long home): long {
  return home + hBytes;
}

deRfun obr::proc::ioOctets(): long {
  return 16384L;
}

deRfun obr::proc::slot(long home, long offset): long {
  return memory::load64(home + offset);
}

deRfun obr::proc::write(long home, long fd, long offset, long count): long {
  if (fd != 2L) {
    return 0L;
  }
  long used = memory::load64(home + hErrUsed);
  long at = 0L;
  while (at < count && used < hErrLimit) {
    long value = memory::loadOctet(home + hBytes + at * 8L);
    if (value < 0L) {
      value = value + 256L;
    }
    memory::storeOctet(value, home + hErrData + used);
    used = used + 1L;
    at = at + 1L;
  }
  memory::store64(used, home + hErrUsed);
  return 0L;
}

deRfun obr::proc::open(long home, long flags): long {
  long status = hBridge(2L, home + hPath, flags, 0L, 0L);
  if (status == 0L) {
    memory::store64(memory::load64(home + hStat + 16L), home + 192L);
  }
  return status;
}

deRfun obr::proc::stat(long home): long {
  long status = hBridge(1L, home + hPath, 0L, 0L, 0L);
  if (status == 0L) {
    memory::store64(memory::load64(home + hStat), home + 128L);
    memory::store64(memory::load64(home + hStat + 8L), home + 192L);
  }
  return status;
}

deRfun obr::proc::readInto(long home, long fd, long offset, long address, long count): long {
  long status = hBridge(3L, fd, offset, address, count);
  if (status != 0L) {
    return status;
  }
  memory::store64(memory::load64(home + hStat + 24L), home + 320L);
  return 0L;
}

deRfun obr::proc::seek(long home, long fd, long offset, long whence): long {
  return hBridge(4L, fd, offset, whence, 0L);
}

deRfun obr::proc::close(long home, long fd): long {
  return hBridge(5L, fd, 0L, 0L, 0L);
}

deRfun obr::proc::alloc(long home, long size): long {
  return hBridge(7L, size, 0L, 0L, 0L);
}

deRfun obr::proc::free(long home, long block, long size): long {
  return hBridge(8L, block, size, 0L, 0L);
}

@Fails deRfun obr::env::get(string name): string {
  long put = hPutPath(name);
  if (put != 0L) {
    throw fail.of((obr::env::Status)2);
  }
  long status = hBridge(6L, hHome + hPath, 0L, 0L, 0L);
  if (status != 0L) {
    throw fail.of((obr::env::Status)2);
  }
  long len = memory::load64(hHome + hEnvLen);
  long good = 0L;
  string value = obr::text::decode(hHome + hEnvData, len, &good);
  if (good != 1L) {
    throw fail.of((obr::env::Status)2);
  }
  return value;
}
`;
const hostSource = path.join(work, "wc-host.obr");
fs.writeFileSync(hostSource, source + "\n" + stubs);
compile([hostSource], target.flags, path.join(work, "wc-host.bin"), "主机变体");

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
    sourcefile: "wc-linux-entry.ts",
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

const hostBytes = fs.readFileSync(path.join(work, "wc-host.bin"));

/* 窗口布局必须与上面的 h* 常量一致。 */
const HOME = 0x2000000;
const WINDOW = 24 * 1024 * 1024;
const ARGS = 524288;
const HEAP_START = 2 * 1024 * 1024;
const HEAP_END = 12 * 1024 * 1024;
const STAT_DATA = 1120000;
const ENV_DATA = 1130496;
const STDOUT_USED = 12582912;
const STDOUT_DATA = 12582976;
const STDERR_USED = 16777216;
const STDERR_DATA = 16777280;
const STDIN_LEN = 18874368;
const STDIN_DATA = 19922944;
const ENVLEN_DATA = 22020096;
const ENVDATA_DATA = 23068672;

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
    case "EACCES": return -1;
    case "EPERM": return -1;
    case "ENAMETOOLONG": return -36;
    case "EINVAL": return -22;
    case "ENOSPC": return -28;
    case "EBADF": return -9;
    default: return -5;
  }
}
/* 虚拟路径 -> 沙箱内真实路径。前导 / 映射到沙箱，.. 到顶就停；绝不逃出沙箱。 */
function resolveVirtual(root, virtualPath) {
  if (virtualPath.length === 0) return null;
  const raw = process.platform === "win32" ? String(virtualPath).replace(/\\/g, "/") : String(virtualPath);
  const parts = raw.split("/");
  const stack = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0) stack.pop();
      continue;
    }
    stack.push(part);
  }
  const real = path.join(root, ...stack);
  const rel = path.relative(root, real);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return real;
}
function prepareFixture(dir, fixture) {
  for (const name of fixture.dirs ?? []) fs.mkdirSync(path.join(dir, name), { recursive: true });
  for (const [name, body] of Object.entries(fixture.files ?? {})) {
    const full = path.join(dir, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  for (const [name, mode] of Object.entries(fixture.modes ?? {})) fs.chmodSync(path.join(dir, name), mode);
}

function runHost(fixture) {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "wc-host-case-"));
  prepareFixture(sandbox, fixture);
  const window = new Uint8Array(WINDOW);
  const view = new DataView(window.buffer);
  const argv = ["wc", ...(fixture.args ?? [])];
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
  const stdin = Buffer.isBuffer(fixture.stdin) ? fixture.stdin : Buffer.from(fixture.stdin ?? "", "utf8");
  if (stdin.length > 0) {
    assert.ok(STDIN_DATA + stdin.length <= WINDOW, "stdin 测试数据过大");
    window.set(stdin, STDIN_DATA);
  }
  writeU64(window, STDIN_LEN, BigInt(stdin.length));
  let stdinPos = 0;
  const envMap = new Map(Object.entries(fixture.env ?? { LC_ALL: "C", LANG: "C" }));
  const denied = new Set(fixture.deny ?? []);
  const readFail = new Set(fixture.readFail ?? []);
  let nextFd = 1;
  const fds = new Map();
  const allocated = [];
  const alloc = (size) => {
    const want = (size + 7) & ~7;
    if (want < 0) return 0;
    let candidate = HEAP_START;
    for (const block of allocated) {
      if (block.start >= candidate + want) break;
      if (block.end > candidate) candidate = block.end;
    }
    if (candidate + want > HEAP_END) return 0;
    allocated.push({ start: candidate, end: candidate + want });
    allocated.sort((a, b) => a.start - b.start);
    return candidate;
  };
  const release = (start, size) => {
    const want = (size + 7) & ~7;
    const index = allocated.findIndex((block) => block.start === start && block.end >= start + want);
    if (index >= 0) allocated.splice(index, 1);
  };
  const readString = (address) => {
    const base = Number(address) - HOME;
    const len = Number(readU64(window, base));
    if (len < 0 || len > 8192) return "";
    const bytes = [];
    for (let index = 0; index < len; index += 1) bytes.push(view.getUint8(base + 64 + index * 8));
    return Buffer.from(bytes).toString("utf8");
  };
  const platform = {
    svc(envelope, address) {
      const env = new DataView(envelope.buffer, envelope.byteOffset, envelope.byteLength);
      const group = env.getBigUint64(24, true);
      const op = env.getBigUint64(32, true);
      if (group === 1n && op === 36n) return 0n; /* core() */
      if (group === 2n && op === 1n) return BigInt(HOME); /* query(1, 8, core()) 的界限 */
      if (group !== 7n) return 0n;
      const base = Number(address) - HOME;
      const a0 = view.getBigUint64(base + 96, true);
      const a1 = view.getBigUint64(base + 104, true);
      const a2 = view.getBigUint64(base + 112, true);
      const a3 = view.getBigUint64(base + 120, true);
      try {
        if (op === 1n) {
          const vpath = readString(a0);
          const real = resolveVirtual(sandbox, vpath);
          if (real === null) return -2n;
          let stat;
          try { stat = fs.statSync(real); } catch (error) { return BigInt(errnoCode(error)); }
          const kind = stat.isFile() ? 1 : stat.isDirectory() ? 2 : 3;
          writeU64(window, STAT_DATA, BigInt(kind));
          writeU64(window, STAT_DATA + 8, BigInt(stat.size));
          return 0n;
        }
        if (op === 2n) {
          const vpath = readString(a0);
          if (denied.has(vpath)) return -1n;
          const real = resolveVirtual(sandbox, vpath);
          if (real === null) return -2n;
          let stat;
          try { stat = fs.statSync(real); } catch (error) { return BigInt(errnoCode(error)); }
          let entry;
          if (stat.isDirectory()) {
            entry = { fd: -1, dir: true, path: vpath, fail: readFail.has(vpath) };
          } else {
            try {
              entry = { fd: fs.openSync(real, "r"), dir: false, path: vpath, fail: readFail.has(vpath) };
            } catch (error) {
              return BigInt(errnoCode(error));
            }
          }
          const token = nextFd;
          nextFd += 1;
          fds.set(token, entry);
          writeU64(window, STAT_DATA + 16, BigInt(token));
          return 0n;
        }
        if (op === 3n) {
          const token = Number(a0);
          const offset = Number(a1);
          const addressOffset = Number(a2) - HOME;
          const count = Number(a3);
          if (token === 0) {
            const got = Math.max(0, Math.min(count, stdin.length - stdinPos));
            for (let index = 0; index < got; index += 1) window[addressOffset + index * 8] = stdin[stdinPos + index];
            stdinPos += got;
            writeU64(window, STAT_DATA + 24, BigInt(got));
            return 0n;
          }
          const entry = fds.get(token);
          if (entry === undefined) return -9n;
          if (entry.dir) return -21n;
          if (entry.fail) return -5n;
          try {
            const buffer = Buffer.alloc(count);
            const got = fs.readSync(entry.fd, buffer, 0, count, offset);
            for (let index = 0; index < got; index += 1) window[addressOffset + index * 8] = buffer[index];
            writeU64(window, STAT_DATA + 24, BigInt(got));
            return 0n;
          } catch (error) {
            return BigInt(errnoCode(error));
          }
        }
        if (op === 4n) {
          const token = Number(a0);
          const offset = Number(a1);
          const whence = Number(a2);
          if (token === 0) {
            if (!fixture.stdinRegular) return -1n;
            if (whence === 2) return BigInt(stdin.length);
            if (whence === 0) {
              stdinPos = offset;
              return BigInt(offset);
            }
            return -1n;
          }
          const entry = fds.get(token);
          if (entry === undefined) return -9n;
          if (entry.dir) return -21n;
          try {
            const stat = fs.fstatSync(entry.fd);
            if (whence === 2) return BigInt(stat.size);
            if (whence === 0) return BigInt(offset);
            return -1n;
          } catch (error) {
            return BigInt(errnoCode(error));
          }
        }
        if (op === 5n) {
          const token = Number(a0);
          const entry = fds.get(token);
          if (entry !== undefined) {
            if (!entry.dir && entry.fd >= 0) fs.closeSync(entry.fd);
            fds.delete(token);
          }
          return 0n;
        }
        if (op === 6n) {
          const name = readString(a0);
          if (!envMap.has(name)) return 1n;
          const value = Buffer.from(String(envMap.get(name)), "utf8");
          assert.ok(ENVDATA_DATA + value.length * 8 <= WINDOW, "环境变量值过大");
          for (let index = 0; index < value.length; index += 1) window[ENVDATA_DATA + index * 8] = value[index];
          writeU64(window, ENVLEN_DATA, BigInt(value.length));
          return 0n;
        }
        if (op === 7n) {
          const offset = alloc(Number(a0));
          return offset === 0 ? 0n : BigInt(HOME + offset);
        }
        if (op === 8n) {
          release(Number(a0) - HOME, Number(a1));
          return 0n;
        }
      } catch (error) {
        return BigInt(errnoCode(error));
      }
      return -5n;
    },
  };
  const runtime = new Runtime.ZbinRuntime({
    platform,
    extraMappings: [
      { kind: "ram", start: BigInt(HOME), memory: window, readable: true, writable: true, executable: false, label: "wc:home" },
    ],
  });
  const installed = runtime.loadExecutable(hostBytes, { role: "exec" });
  let outcome = installed.core.runSlice(1_000_000_000);
  for (let round = 0; outcome.kind === "limit" && round < 4; round += 1) {
    outcome = installed.core.runSlice(1_000_000_000);
  }
  assert.equal(outcome.kind, "halt", `宿主执行停机异常：${outcome.kind} ${outcome.fault?.message ?? ""}`);
  const outUsed = Number(readU64(window, STDOUT_USED));
  const errUsed = Number(readU64(window, STDERR_USED));
  const result = {
    stdout: Buffer.from(window.subarray(STDOUT_DATA, STDOUT_DATA + outUsed)),
    stderr: Buffer.from(window.subarray(STDERR_DATA, STDERR_DATA + errUsed)),
    status: Number(installed.core.getRegister(0)),
  };
  fs.rmSync(sandbox, { recursive: true, force: true });
  return result;
}

/* 4. GNU 参考：Linux 直接调用；Windows 经 Git Bash，参数用沙箱外的 NUL 分隔文件传。 */
const argFile = path.join(work, "gnu-argv.bin");
function resolveGnuWc() {
  const baseEnv = { ...process.env, LC_ALL: "C", LANG: "C" };
  delete baseEnv.POSIXLY_CORRECT;
  const versionOf = (run) => {
    const probe = run(["--version"], undefined, work, baseEnv);
    const text = Buffer.from(probe.stdout ?? []).toString("utf8");
    return probe.status === 0 && text.includes("wc (GNU coreutils)") ? text : null;
  };
  const wrap = (run) => {
    const version = versionOf(run);
    if (version === null) return null;
    const match = /wc \(GNU coreutils\)\s+(\d+\.\d+(?:\.\d+)?)/.exec(version);
    return { run, version, majorMinor: match ? match[1] : "" };
  };
  if (process.platform !== "win32") {
    if (!fs.existsSync("/usr/bin/wc")) return null;
    return wrap((args, input, cwd, env, stdio) => {
      const options = {
        argv0: "wc",
        cwd,
        env,
        encoding: null,
        maxBuffer: 64 * 1024 * 1024,
      };
      if (stdio !== undefined) options.stdio = stdio;
      else options.input = input;
      return spawnSync("/usr/bin/wc", args, options);
    });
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
    const run = (args, input, cwd, env, stdio) => {
      fs.writeFileSync(
        argFile,
        Buffer.concat(args.map((arg) => Buffer.concat([Buffer.from(arg, "utf8"), Buffer.from([0])]))),
      );
      const options = { cwd, env, encoding: null, maxBuffer: 64 * 1024 * 1024 };
      if (stdio !== undefined) options.stdio = stdio;
      else options.input = input;
      return spawnSync(
        bash,
        ["-c", 'mapfile -d "" -t __wc_args < "$1"; exec -a wc /usr/bin/wc "${__wc_args[@]}"', "wc", argFile],
        options,
      );
    };
    const found = wrap(run);
    if (found !== null) return found;
  }
  return null;
}
const gnu = resolveGnuWc();
const envC = { ...process.env, LC_ALL: "C", LANG: "C" };
delete envC.POSIXLY_CORRECT;
const gnuGetoptGitBash = (() => {
  if (gnu === null) return false;
  const probe = gnu.run(["-z"], Buffer.alloc(0), work, envC);
  return Buffer.from(probe.stderr ?? []).toString("latin1").includes("unknown option -- z");
})();
const cLocaleLatin1 = (() => {
  if (gnu === null) return false;
  const probe = gnu.run(["-L"], Buffer.from([0xc3, 0x0a]), work, envC);
  return Buffer.from(probe.stdout ?? []).toString("utf8").trim() === "1";
})();
/* 尝试常见的 UTF-8 locale 名，直到 GNU wc 真按多字节计数。 */
let utf8Locale = null;
if (gnu !== null) {
  for (const name of ["C.utf8", "C.UTF-8", "en_US.UTF-8"]) {
    const env = { ...process.env, LC_ALL: name, LANG: name };
    delete env.POSIXLY_CORRECT;
    const probe = gnu.run(["-m"], Buffer.from("é\n", "utf8"), work, env);
    if (probe.status === 0 && Buffer.from(probe.stdout ?? []).toString("utf8").trim() === "2") {
      utf8Locale = name;
      break;
    }
  }
}
/*
 * Git Bash/MSYS2 的 wchar_t 是 16 位：UTF-8 的四字节补充平面标量会被它当成两个
 * 代理项 wchar_t，-m 计 2 个字符且 -L 宽 0；glibc/Linux 通常计 1 个字符并按 wcwidth
 * 给显示宽度。这是参考构建的差异，ZerOS 的标量模型按标准 Unicode 处理。检测到 16 位
 * 行为时跳过补充平面用例，标准构建上仍会核对；差异在汇总里报告。
 */
const gnuSupplementarySplit = (() => {
  if (utf8Locale === null) return false;
  const env = { ...process.env, LC_ALL: utf8Locale, LANG: utf8Locale };
  delete env.POSIXLY_CORRECT;
  const probe = gnu.run(["-m"], Buffer.from("😀\n", "utf8"), work, env);
  return Buffer.from(probe.stdout ?? []).toString("utf8").trim() === "3";
})();

/* 5. 用例。每个用例的 GNU 与宿主各建一份相同的新 mkdtemp 沙箱。 */
const T = (value) => Buffer.from(value, "utf8");
const B = (...values) => Buffer.concat(values.map((value) => (Buffer.isBuffer(value) ? value : Buffer.from(value, "utf8"))));
const txt = (...lines) => Buffer.from(lines.map((line) => line + "\n").join(""), "utf8");
const list = (...names) => Buffer.concat(names.map((name) => Buffer.concat([Buffer.from(name, "utf8"), Buffer.from([0])])));
const longBody = "x".repeat(12344) + "\n";
const bigText = Buffer.from("alpha beta gamma\n".repeat(12000), "utf8");
const files = { a: txt("a b"), b: txt("c"), "a b": txt("x y"), "a'b": txt("x"), "-l": txt("a b") };

const cases = [];
function addCase(name, args, options = {}) {
  cases.push({ name, args, locale: "C", files: {}, dirs: [], stdin: Buffer.alloc(0), ...options });
}

/* --- 选项、置换、--、标准输入 --- */
addCase("stdin-default", [], { stdin: txt("one two", "three") });
addCase("stdin-empty", [], {});
addCase("stdin-no-newline", [], { stdin: T("abc def") });
addCase("stdin-lines", ["-l"], { stdin: txt("a", "b", "c") });
addCase("stdin-words", ["-w"], { stdin: T("  a  b\tc\n") });
addCase("stdin-bytes", ["-c"], { stdin: T("héllo\n") });
addCase("stdin-chars-C", ["-m"], { stdin: T("héllo\n") });
addCase("stdin-chars-utf8", ["-m"], { stdin: T("héllo\n"), locale: "utf8" });
addCase("stdin-longest-tab", ["-L"], { stdin: T("a\tb\n") });
addCase("stdin-lwc", ["-lwc"], { stdin: txt("a b") });
addCase("stdin-separated-options", ["-w", "-l"], { stdin: txt("a b") });
addCase("stdin-cluster", ["-lwmcL"], { stdin: txt("a b") });
addCase("long-options", ["--lines", "--words", "--bytes"], { stdin: txt("a b") });
addCase("long-prefixes", ["--lin", "--wo", "--byt"], { stdin: txt("a b") });
addCase("long-chars-utf8", ["--chars"], { stdin: T("é\n"), locale: "utf8" });
addCase("long-max-length", ["--max"], { stdin: txt("abc") });
addCase("option-after-operand", ["a", "-l"], { files });
addCase("long-option-after-operand", ["a", "--words"], { files });
addCase("dashdash-option-name-missing", ["--", "-l"], {});
addCase("dashdash-option-name-file", ["--", "-l"], { files: { "-l": txt("a b") } });
addCase("lone-dash", ["-"], { stdin: txt("a b") });
addCase("two-dashes", ["-", "-"], { stdin: txt("a b") });
addCase("dash-and-file", ["-", "a"], { files, stdin: txt("z z") });
addCase("file-and-dash", ["a", "-"], { files, stdin: txt("z z") });
addCase("dash-regular-stdin", ["-"], { stdin: txt("a b"), stdinRegular: true });
addCase("dash-and-file-regular-stdin", ["-", "a"], { files, stdin: txt("z z"), stdinRegular: true });
addCase("dashdash-alone", ["--"], { stdin: txt("a b") });
addCase("dashdash-help-as-file", ["--", "--help"], {});

/* --- 文件、空输入、控制字符 --- */
addCase("file-default", ["a"], { files });
addCase("file-lines", ["-l", "a"], { files });
addCase("file-chars-C", ["-m", "a"], { files: { a: T("héllo\n") } });
addCase("file-chars-utf8", ["-m", "a"], { files: { a: T("héllo\n") }, locale: "utf8" });
addCase("file-longest", ["-L", "a"], { files: { a: T("a\tb\n") } });
addCase("file-cluster", ["-lwmcL", "a"], { files });
addCase("file-empty", ["a"], { files: { a: Buffer.alloc(0) } });
addCase("file-no-newline", ["a"], { files: { a: T("abc def") } });
addCase("file-controls", ["-l", "-w", "-L", "a"], { files: { a: B("a\0 b\n\x01 \t\r\n") } });
addCase("file-cr-tab-vt-ff", ["-l", "-w", "-L", "a"], { files: { a: T("a\tb\rcd\fe\vf g\n") } });
addCase("file-crlf", ["-L", "-l", "a"], { files: { a: T("ab\r\ncd\r\n") } });
addCase("file-space-name", ["a b"], { files });
addCase("file-single-quote-name", ["a'b"], { files });
addCase("file-newline-name-report", ["--files0-from=list"], {
  files: { "a\nb": txt("x y"), list: list("a\nb") },
  nonWindowsFile: true,
});
addCase("file-long-line", ["a"], { files: { a: T("y".repeat(5000) + "\n") } });
addCase("big-input-cross-chunk", ["-l", "-w", "-c", "a"], { files: { a: bigText } });
addCase("big-lines-only-cross-chunk", ["-l", "-c", "a"], { files: { a: bigText } });

/* --- 多文件、总计、列宽、缺失/目录/空操作数 --- */
addCase("two-files", ["a", "b"], { files });
addCase("two-files-cross-digits", ["a", "b"], { files: { a: txt("abcde"), b: txt("fghij") } });
addCase("single-wide-number", ["a"], { files: { a: T(longBody) } });
addCase("missing-first", ["missing", "a"], { files });
addCase("missing-middle", ["a", "missing", "b"], { files });
addCase("missing-all", ["missing", "nope"], {});
addCase("directory-first", ["d", "a"], { files, dirs: ["d"] });
addCase("directory-only", ["d"], { dirs: ["d"] });
addCase("directory-second", ["a", "d"], { files, dirs: ["d"] });
addCase("directory-and-missing", ["d", "missing"], { dirs: ["d"] });
addCase("empty-operand-first", ["", "a"], { files });
addCase("empty-operand-only", [""], {});
addCase("duplicate-file", ["a", "a"], { files });
addCase("missing-space", ["missing file"], {});
addCase("missing-single-quote", ["a'b"], {});
addCase("missing-shell-chars", ["a*b", "a$b"], {});
addCase("missing-newline-name", ["a\nb"], {});
addCase("missing-tab-name", ["c\td"], {});
addCase("bytes-multi", ["-c", "a", "b"], { files });
addCase("bytes-single", ["-c", "a"], { files });
addCase("longest-single-width", ["-L", "a"], { files: { a: T("a\tb\n") } });

/* --- C locale 与 UTF-8 locale 的差异 --- */
addCase("utf8-cjk", ["-m", "-w", "-L", "a"], { files: { a: T("中\n") }, locale: "utf8" });
addCase("utf8-cjk-c", ["-m", "-L", "a"], { files: { a: T("中\n") }, cHighBytes: true });
addCase("utf8-combining", ["-m", "-w", "-L", "a"], { files: { a: T("e\u0301\n") }, locale: "utf8" });
addCase("utf8-invalid", ["-m", "-w", "-L", "a"], { files: { a: B("a", Buffer.from([0xff]), "b\n") }, locale: "utf8" });
addCase("utf8-invalid-c", ["-m", "-w", "-L", "a"], { files: { a: B("a", Buffer.from([0xff]), "b\n") }, cHighBytes: true });
addCase("utf8-nbsp", ["-m", "-w", "-L", "a"], { files: { a: T("a\u00a0b\n") }, locale: "utf8" });
addCase("utf8-nbsp-posix", ["-m", "-w", "-L", "a"], { files: { a: T("a\u00a0b\n") }, locale: "utf8", posix: true });
addCase("utf8-emspace", ["-w", "-L", "a"], { files: { a: T("a\u2003b\n") }, locale: "utf8" });
addCase("utf8-ideographic-space", ["-w", "-L", "a"], { files: { a: T("a\u3000b\n") }, locale: "utf8" });
addCase("utf8-emoji", ["-m", "-L", "a"], { files: { a: T("中😀\n") }, locale: "utf8", supplementary: true });
addCase("utf8-truncated", ["-m", "-w", "-L", "a"], { files: { a: Buffer.from([0xe4, 0xb8]) }, locale: "utf8" });
addCase("utf8-nul", ["-m", "-w", "-L", "a"], { files: { a: B("a\0b\n") }, locale: "utf8" });
addCase("utf8-split-chunk", ["-m", "-w", "-L", "a"], {
  files: { a: B(Buffer.alloc(65535, 0x61), T("中".repeat(50)), T("\n")) },
  locale: "utf8",
});
addCase("utf8-split-etwo", ["-m", "-L", "a"], {
  files: { a: B(Buffer.alloc(65535, 0x61), T("é".repeat(200)), T("\n")) },
  locale: "utf8",
});
addCase("c-high-bytes", ["-L", "-w", "-m", "a"], {
  files: { a: Buffer.concat([Buffer.from([0xa0, 0xc3, 0xad, 0xff]), Buffer.from("\n")]) },
  cHighBytes: true,
});
addCase("c-nbsp-byte", ["-w", "-L", "a"], {
  files: { a: Buffer.concat([Buffer.from("a"), Buffer.from([0xa0]), Buffer.from("b\n")]) },
  cHighBytes: true,
});
addCase("utf8-cjk-single-count-width", ["-L", "a"], { files: { a: T("中\n") }, locale: "utf8" });

/* --- --files0-from --- */
addCase("files0-two", ["--files0-from=list"], { files: { ...files, list: list("a", "b") } });
addCase("files0-single", ["--files0-from=list"], { files: { ...files, list: list("a") } });
addCase("files0-empty", ["--files0-from=list"], { files: { list: Buffer.alloc(0) } });
addCase("files0-empty-middle", ["--files0-from=list"], { files: { ...files, list: list("a", "", "a") } });
addCase("files0-empty-trailing", ["--files0-from=list"], { files: { ...files, list: list("a", "") } });
addCase("files0-empty-leading", ["--files0-from=list"], { files: { list: list("") } });
addCase("files0-unterminated", ["--files0-from=list"], { files: { ...files, list: Buffer.from("a", "utf8") } });
addCase("files0-stdin-list", ["--files0-from=-"], { files, stdin: list("a", "b") });
addCase("files0-stdin-dash", ["--files0-from=-"], { files, stdin: list("a", "-", "a") });
addCase("files0-file-dash", ["--files0-from=list"], { files, stdin: txt("z z"), filesExtra: true, listData: list("-", "a") });
addCase("files0-missing-list", ["--files0-from=missing"], {});
addCase("files0-list-directory", ["--files0-from=d"], { dirs: ["d"] });
addCase("files0-space-name", ["--files0-from=list"], { files: { ...files, list: list("a b") } });
addCase("files0-missing-space", ["--files0-from=list"], { files: { list: list("missing file") } });
addCase("files0-missing-newline", ["--files0-from=list"], { files: { list: list("missing\nname") } });
addCase("files0-extra-operand", ["--files0-from=list", "a"], { files: { ...files, list: list("a") } });
addCase("files0-extra-empty", ["--files0-from=list", ""], { files: { list: list("a") } });
addCase("files0-help-after", ["--files0-from=list", "--help"], { files: { list: list("a") } });
addCase("files0-empty-arg", ["--files0-from="], {});
addCase("files0-last-wins", ["--files0-from=missing", "--files0-from=list"], { files: { ...files, list: list("a") } });
addCase("files0-duplicate", ["--files0-from=list"], { files: { ...files, list: list("a", "a") } });
addCase("files0-directory-entry", ["--files0-from=list"], { files: { ...files, list: list("d", "a") }, dirs: ["d"] });
addCase("files0-long-regular-width", ["--files0-from=list"], {
  files: { big: T(longBody), list: list("big", "big") },
});
addCase("files0-long-stdin-width", ["--files0-from=-"], {
  files: { big: T(longBody) },
  stdin: list("big", "big"),
});
addCase("files0-long-stdin-regular-width", ["--files0-from=-"], {
  files: { big: T(longBody) },
  stdin: list("big", "big"),
  stdinRegular: true,
});

/* --- help/version 与 getopt 诊断 --- */
addCase("help", ["--help"], { kind: "help" });
addCase("help-prefix", ["--hel"], { kind: "help" });
addCase("version", ["--version"], { kind: "help" });
addCase("version-prefix", ["--vers"], { kind: "help" });
addCase("help-after-operand", ["a", "--help"], { files, kind: "help" });
addCase("help-extra", ["--help", "x"], { kind: "help" });
addCase("help-with-value", ["--help=x"], { kind: "getopt" });
addCase("version-with-value", ["--version=x"], { kind: "getopt" });
addCase("unknown-short", ["-z"], { kind: "getopt" });
addCase("unknown-cluster", ["-lz"], { kind: "getopt" });
addCase("unknown-long", ["--bogus"], { kind: "getopt" });
addCase("unknown-long-value", ["--bogus=x"], { kind: "getopt" });
addCase("noarg-value", ["--bytes=x"], { kind: "getopt" });
addCase("noarg-prefix-value", ["--byt=x"], { kind: "getopt" });
addCase("noarg-empty-value", ["--bytes="], { kind: "getopt" });
addCase("missing-arg-long", ["--files0-from"], { kind: "getopt" });
addCase("missing-arg-prefix", ["--f"], { kind: "getopt" });
addCase("missing-arg-prefix2", ["--files0-fro"], { kind: "getopt" });
addCase("unknown-long-near", ["--files0-fromx"], { kind: "getopt" });
addCase("ambiguous-empty", ["--=x"], { kind: "getopt" });
addCase("ambiguous-empty2", ["--="], { kind: "getopt" });
addCase("triple-dash", ["---"], { kind: "getopt" });
addCase("short-eq", ["-l="], { kind: "getopt" });
addCase("short-dash-eq", ["-="], { kind: "getopt" });
for (const value of ["auto", "always", "only", "never"]) {
  addCase(`total-${value}`, [`--total=${value}`], { kind: "getopt", only832: true });
}
addCase("total-bare", ["--total"], { kind: "getopt", only832: true });
addCase("total-prefix", ["--tot"], { kind: "getopt", only832: true });

/* --- POSIXLY_CORRECT --- */
addCase("posix-operand-before-option", ["a", "-l"], { files, posix: true });
addCase("posix-option-before-operand", ["-l", "a"], { files, posix: true });
addCase("posix-long-option-after", ["a", "--words"], { files, posix: true });
addCase("posix-dashdash-after-operand", ["a", "--", "-l"], { files, posix: true });

function caseEnv(item) {
  const base = item.locale === "utf8"
    ? { LC_ALL: utf8Locale, LANG: utf8Locale }
    : { LC_ALL: "C", LANG: "C" };
  if (item.posix === true) base.POSIXLY_CORRECT = "1";
  return base;
}
function gnuEnv(item) {
  const env = { ...process.env, ...caseEnv(item) };
  if (item.posix !== true) delete env.POSIXLY_CORRECT;
  return env;
}
function skipReason(item) {
  if (item.locale === "utf8" && utf8Locale === null) return "GNU 的 C.UTF-8/C.utf8 不可用或未按多字节计数";
  if (item.locale === "C" && item.cHighBytes === true && !cLocaleLatin1) return "当前 libc 的 C locale 高位字节不可打印（Git Bash 参考行为不同）";
  if (item.supplementary === true && gnuSupplementarySplit) return "Git Bash 的 16 位 wchar_t 把补充平面拆成两个代理项；标准 Unicode 实现不照搬该构建差异";
  if (item.nonWindowsFile === true && process.platform === "win32") return "Windows 文件名不允许换行，无法创建该参考文件";
  if (item.only832 === true && (gnu === null || gnu.majorMinor !== "8.32")) return "GNU 版本不是 8.32";
  return null;
}
function fixtureOf(item) {
  const out = { args: item.args, files: { ...item.files }, dirs: item.dirs, stdin: item.stdin, env: caseEnv(item), deny: item.deny, readFail: item.readFail, stdinRegular: item.stdinRegular };
  if (item.filesExtra === true) out.files.list = item.listData;
  return out;
}
function runGnu(item) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wc-gnu-case-"));
  try {
    prepareFixture(dir, fixtureOf(item));
    const stdinBuffer = Buffer.isBuffer(item.stdin) ? item.stdin : Buffer.from(item.stdin ?? "", "utf8");
    let result;
    if (item.stdinRegular === true) {
      const stdinPath = path.join(dir, ".wc-stdin-regular");
      fs.writeFileSync(stdinPath, stdinBuffer);
      const fd = fs.openSync(stdinPath, "r");
      try {
        result = gnu.run(item.args, undefined, dir, gnuEnv(item), [fd, "pipe", "pipe"]);
      } finally {
        fs.closeSync(fd);
      }
    } else {
      result = gnu.run(item.args, stdinBuffer, dir, gnuEnv(item));
    }
    assert.equal(result.error, undefined, `运行 GNU wc 失败：${result.error}`);
    assert.equal(result.signal, null, `GNU wc 收到信号：${result.signal}`);
    return {
      stdout: Buffer.from(result.stdout ?? []),
      stderr: Buffer.from(result.stderr ?? []),
      status: result.status,
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
function labelOf(item) {
  return `wc ${item.args.map((arg) => JSON.stringify(arg)).join(" ")} (${item.name})`;
}

/* 6. 没有 GNU 时仍验证宿主编译结果；有 GNU 时逐字节对照。 */
let summary;
if (gnu === null) {
  const smoke = runHost(fixtureOf({ name: "smoke", args: ["-l", "-w", "-c", "a"], locale: "C", files: { a: txt("a b") }, dirs: [], stdin: Buffer.alloc(0) }));
  assert.equal(smoke.status, 0);
  assert.equal(smoke.stdout.toString("utf8"), "1 2 4 a\n");
  assert.equal(smoke.stderr.length, 0);
  const err = runHost(fixtureOf({ name: "smoke-err", args: ["--total=always"], locale: "C", files: {}, dirs: [], stdin: Buffer.alloc(0) }));
  assert.equal(err.status, 1);
  assert.equal(err.stdout.length, 0);
  assert.ok(err.stderr.toString("utf8").includes("unknown option -- total=always"));
  summary = `wc-gnu: Plan/legacy 编译与宿主自检通过；未找到 GNU wc，跳过 ${cases.length} 个对照用例`;
} else {
  let checked = 0;
  let skipped = 0;
  const skipNotes = [];
  const onlyCase = process.env.WC_ONLY;
  for (const item of cases) {
    const label = labelOf(item);
    if (onlyCase !== undefined && onlyCase !== "" && item.name !== onlyCase) {
      continue;
    }
    const reason = skipReason(item);
    if (reason !== null) {
      skipped += 1;
      if (!skipNotes.includes(reason)) skipNotes.push(reason);
      continue;
    }
    const expected = runGnu(item);
    const actual = runHost(fixtureOf(item));
    assert.equal(
      actual.status,
      expected.status,
      `${label} 退出码不同：${actual.status} != ${expected.status}；宿主 stderr=${JSON.stringify(actual.stderr.toString("latin1"))}；GNU stderr=${JSON.stringify(expected.stderr.toString("latin1"))}`,
    );
    assert.deepEqual(actual.stdout, expected.stdout, `${label} stdout 不同：${JSON.stringify(actual.stdout.toString("latin1"))} != ${JSON.stringify(expected.stdout.toString("latin1"))}`);
    if (item.kind === "getopt") {
      if (gnuGetoptGitBash) {
        assert.deepEqual(actual.stderr, expected.stderr, `${label} stderr 不同：${JSON.stringify(actual.stderr.toString("latin1"))} != ${JSON.stringify(expected.stderr.toString("latin1"))}`);
      } else {
        assert.ok(actual.stderr.length > 0 && expected.stderr.length > 0, `${label} 两边都应报选项错误`);
        assert.ok(actual.stderr.toString("latin1").includes("Try 'wc --help' for more information."), `${label} 宿主缺少 Try 提示`);
        assert.ok(expected.stderr.toString("latin1").includes("--help"), `${label} GNU 缺少 Try 提示`);
      }
    } else if (item.kind === "help") {
      assert.equal(actual.stderr.length, 0, `${label} 宿主 stderr 应为空`);
      assert.equal(expected.stderr.length, 0, `${label} GNU stderr 应为空`);
      if (gnu.majorMinor === "8.32") {
        assert.deepEqual(actual.stdout, expected.stdout, `${label} stdout 不同`);
      } else if (item.name.startsWith("version")) {
        assert.match(actual.stdout.toString("utf8"), /^wc \(GNU coreutils\) /, `${label} 版本行`);
      } else {
        assert.ok(actual.stdout.toString("utf8").includes("Usage: wc"), `${label} 用法行`);
      }
    } else {
      assert.deepEqual(actual.stderr, expected.stderr, `${label} stderr 不同：${JSON.stringify(actual.stderr.toString("latin1"))} != ${JSON.stringify(expected.stderr.toString("latin1"))}`);
    }
    checked += 1;
  }

  /* 不可读文件：能在当前环境让 GNU 真失败时做逐字节对照；否则做宿主专项并注明。 */
  const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), "wc-perm-probe-"));
  let gnuPermission = false;
  try {
    fs.writeFileSync(path.join(probeDir, "locked"), "x\n");
    fs.chmodSync(path.join(probeDir, "locked"), 0o000);
    const probe = gnu.run(["locked"], Buffer.alloc(0), probeDir, envC);
    gnuPermission = probe.status === 1 && Buffer.from(probe.stderr ?? []).toString("utf8").includes("Permission denied");
  } finally {
    fs.rmSync(probeDir, { recursive: true, force: true });
  }
  let hostOnly = 0;
  if (gnuPermission) {
    const item = { name: "unreadable", args: ["locked"], files: { locked: "x\n", a: txt("a b") }, pathsForChmod: ["locked"], locale: "C", dirs: [], stdin: Buffer.alloc(0) };
    /* 真 chmod 000 只能作用于临时沙箱里的副本。 */
    const expectedDir = fs.mkdtempSync(path.join(os.tmpdir(), "wc-gnu-perm-"));
    const actualDir = fs.mkdtempSync(path.join(os.tmpdir(), "wc-host-perm-"));
    try {
      for (const dir of [expectedDir, actualDir]) {
        for (const name of Object.keys(item.files)) fs.writeFileSync(path.join(dir, name), item.files[name]);
        fs.chmodSync(path.join(dir, "locked"), 0o000);
      }
      const expected = gnu.run(["locked", "a"], Buffer.alloc(0), expectedDir, envC);
      /* 宿主桥接也按同一规则拒读：open 返回 EACCES。 */
      const actual = runHost({ ...fixtureOf(item), args: ["locked", "a"], deny: ["locked"] });
      const expectedBytes = {
        stdout: Buffer.from(expected.stdout ?? []),
        stderr: Buffer.from(expected.stderr ?? []),
        status: expected.status,
      };
      assert.equal(actual.status, expectedBytes.status, "不可读文件退出码不同");
      assert.deepEqual(actual.stdout, expectedBytes.stdout, "不可读文件 stdout 不同");
      assert.deepEqual(actual.stderr, expectedBytes.stderr, "不可读文件 stderr 不同");
      checked += 1;
      hostOnly += 1;
    } finally {
      fs.rmSync(expectedDir, { recursive: true, force: true });
      fs.rmSync(actualDir, { recursive: true, force: true });
    }
  } else {
    const denied = runHost({ args: ["locked", "a"], files: { locked: "x\n", a: txt("a b") }, env: { LC_ALL: "C", LANG: "C" }, deny: ["locked"], dirs: [], stdin: Buffer.alloc(0) });
    assert.equal(denied.status, 1, "宿主专项：不可读文件退出码应为 1");
    assert.equal(denied.stdout.toString("utf8"), "1 2 4 a\n1 2 4 total\n", "宿主专项：不可读文件不应打印计数行，后续文件与 total 应继续");
    assert.equal(denied.stderr.toString("utf8"), "wc: locked: Permission denied\n", "宿主专项：Permission denied 文案");
    hostOnly += 1;
  }
  /* 打开成功但读失败的路径：目录已做 GNU 对照；这里再核对 I/O 错误文案与零计数行。 */
  const readErr = runHost({ args: ["broken"], files: { broken: "x\n" }, env: { LC_ALL: "C", LANG: "C" }, readFail: ["broken"], dirs: [], stdin: Buffer.alloc(0) });
  assert.equal(readErr.status, 1, "宿主专项：读失败退出码应为 1");
  assert.equal(readErr.stdout.toString("utf8"), "0 0 0 broken\n", "宿主专项：读失败仍打印已统计的零计数行");
  assert.equal(readErr.stderr.toString("utf8"), "wc: broken: Input/output error\n", "宿主专项：读失败文案");
  hostOnly += 1;

  const detail = [
    `GNU ${gnu.majorMinor}`,
    gnuGetoptGitBash ? "getopt=Git Bash" : "getopt=glibc（仅比较语义）",
    utf8Locale === null ? "无 UTF-8 locale" : `UTF-8 locale=${utf8Locale}`,
    cLocaleLatin1 ? "C locale 高位字节可打印" : "C locale 高位字节不可打印",
    `跳过 ${skipped} 个${skipped > 0 && skipNotes.length > 0 ? `（${skipNotes.join("；")}）` : ""}`,
    `宿主专项 ${hostOnly} 个`,
  ].join("，");
  summary = `wc-gnu: Plan/legacy 编译、宿主执行与 ${checked} 个 GNU 对照用例通过（${detail}）`;
}
fs.rmSync(work, { recursive: true, force: true });
console.log(summary);
