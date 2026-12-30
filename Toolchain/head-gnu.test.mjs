/**
 * head.obr 的 GNU 对照回归（只针对本任务）。
 *
 * 1. 用 Toolchain/Build/Plan.mjs 取 bin/head 的 sources/flags，调用 obrc 编译原文件；
 *    另按任务要求用同一份 flags 加 --legacy 再编一次。不读 head.obr 的文件头声明当规格。
 * 2. 把 head.obr 复制成只替换 OS 边界的主机变体：#DYN 与 print/exit/proc 的导入去掉，
 *    补一个宿主头 headhost.mr 与桩实现，保留真实的 obr.text.text 源码。文件系统用宿主
 *    Zcp3Core/ZbinRuntime 的 svc 平台钩子桥到每个用例自己的 mkdtemp 沙箱（虚拟根就是
 *    沙箱目录，绝不碰仓库或真实用户目录），stdin/stdout/stderr 在沙箱外的窗口区。
 *    再用 Zcp3Core/ZbinRuntime 真执行编出的 ZCP3 机器码，比较 stdout/stderr 原始字节、
 *    退出码。每个用例的 GNU 与宿主各用一份新沙箱。
 * 3. GNU 参考：Linux 用 /usr/bin/head；Windows 从 ProgramFiles 推导 Git Bash，用 NUL
 *    分隔的参数文件把任意参数原样交给 /usr/bin/head，避开 bash.exe 对引号的二次解析。
 *    环境固定 LC_ALL=C/LANG=C。找不到 GNU head 时明确跳过对照（仍跑宿主自检与宿主专项）。
 * 4. 选项错误文案在两个平台上不同：Git Bash 的 MSYS2 getopt 写
 *    “unknown option -- x / ambiguous option -- v / option requires an argument -- n /
 *    option doesn't take an argument -- help”，Linux glibc 的 getopt 写
 *    “invalid option -- 'x' / unrecognized option '--x' / option '--v' is ambiguous ... /
 *    option '--bytes' requires an argument”。head.obr 按任务环境（Git Bash）的实测文案。
 *    因此带 diag 标记的 getopt 诊断用例只在 Windows+8.32 下逐字节比较；其它平台只核对
 *    退出码、stdout 与“确有诊断输出”。head 自己产生的无效数字/用法/打开/读错误文案与
 *    功能输出始终逐字节比较（GNU 版本不是 8.32 时 help/version 只核对关键内容，和其它
 *    GNU 对照测试一样）。
 *
 * 不是客机运行，也不声称验证内核装载、动态库、真实设备或权限位；这里验证的是按 Plan
 * 标志真编译出的 ZCP3 代码的选项解析、文件头、字节/行选取、流式环形保留、错误文案与
 * 退出码。权限拒绝与 EIO 读失败无法在普通临时目录上稳定造给 GNU，另用桥接桩的宿主
 * 专项断言消息与继续处理语义。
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
const textSource = path.join(repo, "Compiler/ObrCompiler/lib/obr/text/text.obr");
const { guestTargets } = await import("./Build/Plan.mjs");

const target = guestTargets(repo).find((item) => item.id === "bin/head");
assert.ok(target, "Plan.mjs 里必须有 bin/head");

const workRoot = path.join(repo, "dev", "tmp");
fs.mkdirSync(workRoot, { recursive: true });
const work = fs.mkdtempSync(path.join(workRoot, "head-linux-"));
/* 断言失败时也要清掉临时沙箱；成功路径末尾还有一次显式删除。 */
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

/* 1. 按 Plan 的 sources/flags 编译原 head.obr；旧后端只要求能编。 */
compile(target.sources, target.flags, path.join(work, "head-plan.bin"), "Plan flags 原文件");
compile(target.sources, [...target.flags, "--legacy"], path.join(work, "head-legacy.bin"), "--legacy 原文件");

/* 2. 生成只替换 OS 边界的主机变体。 */
const headSource = path.join(repo, "ZerOS-PRO/Resource/Bin/head.obr");
let source = fs.readFileSync(headSource, "utf8");
const beforeStrip = source;
source = source
  .split("\n")
  .filter((line) => line.trim() !== "#DYN")
  .filter((line) => !/^import obr\.(sys\.print|proc\.exit|proc\.proc);/.test(line.trim()))
  .join("\n");
assert.notEqual(source, beforeStrip, "head.obr 的 #DYN/OS 导入形态变了，宿主变体需要同步");
assert.ok(source.includes("import memory;"), "head.obr 应保留 memory 导入");
assert.ok(source.includes("import obr.text.text;"), "head.obr 应保留 obr.text.text 导入");
source = source.replace(
  "import memory;",
  "import memory;\nimport headhost;\nimport obr.sys.os;",
);

/* 宿主头：只声明 head.obr 真的用到的桩接口。 */
const headhostMr = String.raw`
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
deRfun open(long home, long flags): long;
deRfun readInto(long home, long fd, long offset, long address, long count): long;
deRfun write(long home, long fd, long offset, long count): long;
deRfun seek(long home, long fd, long offset, long whence): long;
deRfun close(long home, long fd): long;
deRfun stat(long home): long;
deRfun alloc(long home, long size): long;
deRfun free(long home, long block, long size): long;
}
}
`;
fs.writeFileSync(path.join(work, "headhost.mr"), headhostMr);

/*
 * 宿主桩。窗口起点 HOME=0x2000000。桥接 svc 用 group 7：
 * op 1 stat、op 2 open、op 3 readInto、op 4 write、op 5 seek、op 6 close、
 * op 7 print::out、op 8 print::flush。路径由 head 用 obr::text::put 写在
 * home+16384（计数串：+0 长度字，+64 位起八位组相邻 8 位）。请求参数放在
 * home+hReq 的四个字里，宿主平台钩子直接读窗口。不碰宿主真实路径。
 */
const stubs = String.raw`
const long hHome = 33554432L;
const long hEnv = 1130496L;
const long hReq = 1140000L;
const long hOutUsed = 33554432L;
const long hOutData = 33554560L;
const long hOutLimit = 3145728L;
const long hErrUsed = 36700160L;
const long hErrData = 36700288L;
const long hErrLimit = 3145728L;
const long hStdinLen = 39845888L;
const long hStdinData = 40894464L;
const long hHeapStart = 2097152L;
const long hHeapEnd = 29360128L;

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

deRfun obr::proc::stat(long home): long {
  return hBridge(1L, home + 16384L, 1L);
}

deRfun obr::proc::open(long home, long flags): long {
  return hBridge(2L, home + 16384L, flags);
}

deRfun obr::proc::readInto(long home, long fd, long offset, long address, long count): long {
  memory::store64(fd, hHome + hReq);
  memory::store64(offset, hHome + hReq + 8L);
  memory::store64(address, hHome + hReq + 16L);
  memory::store64(count, hHome + hReq + 24L);
  return hBridge(3L, fd, count);
}

deRfun obr::proc::write(long home, long fd, long offset, long count): long {
  memory::store64(fd, hHome + hReq);
  memory::store64(offset, hHome + hReq + 8L);
  memory::store64(count, hHome + hReq + 16L);
  return hBridge(4L, fd, count);
}

deRfun obr::proc::seek(long home, long fd, long offset, long whence): long {
  memory::store64(fd, hHome + hReq);
  memory::store64(offset, hHome + hReq + 8L);
  memory::store64(whence, hHome + hReq + 16L);
  return hBridge(5L, fd, 0L);
}

deRfun obr::proc::close(long home, long fd): long {
  return hBridge(6L, fd, 0L);
}

deRfun obr::print::out(long home, long from, long count): long {
  memory::store64(from, hHome + hReq);
  memory::store64(count, hHome + hReq + 8L);
  return hBridge(7L, from, count);
}

deRfun obr::print::flush(long home): long {
  return hBridge(8L, 0L, 0L);
}

deRfun obr::exit::once(long code): long {
  return code;
}

deRfun obr::proc::home(): long {
  return hHome;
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
  if (bump == 0L) {
    bump = home + hHeapStart;
  }
  if (size < 0L || bump + size > home + hHeapEnd) {
    return 0L;
  }
  long block = bump;
  bump = bump + size;
  return block;
}

deRfun obr::proc::free(long home, long block, long size): long {
  return 0L;
}
`;
const hostSourcePath = path.join(work, "head-host.obr");
fs.writeFileSync(hostSourcePath, source + "\n" + stubs);
compile([hostSourcePath, textSource], target.flags, path.join(work, "head-host.bin"), "主机变体");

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
    sourcefile: "head-linux-entry.ts",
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
const hostBytes = fs.readFileSync(path.join(work, "head-host.bin"));

/* 与桩一致的窗口布局（相对 HOME）。 */
const HOME = 0x2000000;
const WINDOW = 48 * 1024 * 1024;
const ARGS = 524288;
const ENV = 1130496;
const REQ = 1140000;
const STDOUT_USED = 33554432;
const STDOUT_DATA = 33554560;
const STDOUT_LIMIT = 3145728;
const STDERR_USED = 36700160;
const STDERR_DATA = 36700288;
const STDERR_LIMIT = 3145728;
const STDIN_LEN = 39845888;
const STDIN_DATA = 40894464;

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
    case "EIO": return -5;
    default: return -5;
  }
}
/* 虚拟路径 -> 沙箱内真实路径。前导 / 映射到沙箱，.. 到顶就停；绝不逃出沙箱。 */
function resolveVirtual(root, virtualPath) {
  const raw = process.platform === "win32" ? String(virtualPath).replace(/\\/g, "/") : String(virtualPath);
  if (raw.length === 0) return { real: null, trailing: false, empty: true, norm: "/" };
  const trailing = raw.length > 1 && raw.endsWith("/");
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
  if (rel.startsWith("..") || path.isAbsolute(rel)) return { real: null, trailing, empty: false, escape: true, norm: "/" };
  return { real, trailing, empty: false, norm: "/" + stack.join("/") };
}
function setupFixture(dir, fixture) {
  for (const spec of fixture ?? []) {
    if (spec.dir) fs.mkdirSync(path.join(dir, spec.dir), { recursive: true });
    else if (spec.file !== undefined) {
      const full = path.join(dir, spec.file);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, spec.body ?? "x");
    }
  }
}
function readCountedPath(window, relBase) {
  const length = Number(readU64(window, relBase));
  if (!Number.isSafeInteger(length) || length < 0 || length > 8192) return null;
  const bytes = Buffer.alloc(length);
  for (let index = 0; index < length; index += 1) bytes[index] = window[relBase + 64 + index * 8];
  return bytes.toString("utf8");
}
function runHost(args, input, sandbox, options = {}) {
  const window = new Uint8Array(WINDOW);
  const view = new DataView(window.buffer);
  const argv = ["head", ...args];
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
  const stdin = input ?? Buffer.alloc(0);
  if (stdin.length > 0) window.set(stdin, STDIN_DATA);
  writeU64(window, STDIN_LEN, BigInt(stdin.length));
  let stdinPos = 0;
  const openDenied = new Set(options.openDenied ?? []);
  const readError = new Set(options.readError ?? []);
  const stdinChunk = options.stdinChunk ?? 0;
  const stdinReadError = options.stdinReadError ?? false;
  const fds = new Map();
  let nextFd = 3;

  const platform = {
    svc(envelope, address) {
      const env = new DataView(envelope.buffer, envelope.byteOffset, envelope.byteLength);
      const group = env.getBigUint64(24, true);
      const op = env.getBigUint64(32, true);
      if (group === 1n && op === 36n) return 0n; /* core() */
      if (group === 2n && op === 1n) return BigInt(HOME); /* query(1, 8, core()) 的界限 */
      if (group !== 7n) return 0n;
      const req = (offset) => view.getBigUint64(REQ + offset, true);
      const putBuffer = (address, data, count, sourceOffset = 0) => {
        const base = Number(address - BigInt(HOME));
        for (let index = 0; index < count; index += 1) {
          window[base + index * 8] = data[sourceOffset + index];
        }
      };
      try {
        if (op === 1n) { /* stat */
          const vpath = readCountedPath(window, 16384);
          if (vpath === null) return -36n;
          const resolved = resolveVirtual(sandbox, vpath);
          if (resolved.real === null) return -2n;
          let stat;
          try { stat = fs.statSync(resolved.real); } catch (error) { return BigInt(errnoCode(error)); }
          if (resolved.trailing && !stat.isDirectory()) return -20n;
          writeU64(window, 128, BigInt(stat.isDirectory() ? 2 : stat.isFile() ? 1 : 3));
          writeU64(window, 192, BigInt(stat.isDirectory() ? 0 : stat.size));
          return 0n;
        }
        if (op === 2n) { /* open */
          const vpath = readCountedPath(window, 16384);
          if (vpath === null) return -36n;
          if (openDenied.has(vpath)) return -1n;
          const resolved = resolveVirtual(sandbox, vpath);
          if (resolved.real === null) return -2n;
          let stat;
          try { stat = fs.statSync(resolved.real); } catch (error) { return BigInt(errnoCode(error)); }
          if (resolved.trailing && !stat.isDirectory()) return -20n;
          const entry = { name: vpath, isDir: stat.isDirectory(), data: Buffer.alloc(0), failRead: readError.has(vpath), position: 0 };
          if (!entry.isDir) {
            try { entry.data = fs.readFileSync(resolved.real); } catch (error) { return BigInt(errnoCode(error)); }
          }
          const fd = nextFd;
          nextFd += 1;
          fds.set(fd, entry);
          writeU64(window, 192, BigInt(fd));
          return 0n;
        }
        if (op === 3n) { /* readInto */
          const fd = Number(req(0));
          const offset = req(8);
          const address = req(16);
          const count = Number(req(24));
          let n = 0;
          if (fd === 0) {
            if (stdinReadError) return -5n;
            const remaining = stdin.length - stdinPos;
            n = Math.max(0, Math.min(count, remaining));
            if (stdinChunk > 0 && n > stdinChunk) n = stdinChunk;
            if (n > 0) putBuffer(address, stdin, n, stdinPos);
            stdinPos += n;
          } else {
            const entry = fds.get(fd);
            if (entry === undefined) return -9n;
            if (entry.isDir) return -21n;
            if (entry.failRead) return -5n;
            const at = Number(offset);
            if (Number.isFinite(at) && at >= 0 && at < entry.data.length) {
              n = Math.max(0, Math.min(count, entry.data.length - at));
              putBuffer(address, entry.data, n, at);
            }
          }
          writeU64(window, 320, BigInt(n));
          return 0n;
        }
        if (op === 4n) { /* write (stderr via proc::write) */
          const fd = Number(req(0));
          const count = Number(req(16));
          const usedOffset = fd === 2 ? STDERR_USED : fd === 1 ? STDOUT_USED : -1;
          const dataOffset = fd === 2 ? STDERR_DATA : fd === 1 ? STDOUT_DATA : -1;
          const limit = fd === 2 ? STDERR_LIMIT : fd === 1 ? STDOUT_LIMIT : 0;
          if (usedOffset < 0) return 0n;
          const used = Number(readU64(window, usedOffset));
          if (used + count > limit) return 1n;
          for (let index = 0; index < count; index += 1) {
            window[dataOffset + used + index] = window[131072 + index * 8];
          }
          writeU64(window, usedOffset, BigInt(used + count));
          return 0n;
        }
        if (op === 5n) { /* seek */
          const fd = Number(req(0));
          const offset = req(8);
          const whence = Number(req(16));
          if (fd === 0) return -29n;
          const entry = fds.get(fd);
          if (entry === undefined) return -9n;
          if (entry.isDir) return -21n;
          if (whence === 2) return offset + BigInt(entry.data.length);
          if (whence === 1) return offset + BigInt(entry.position);
          return offset;
        }
        if (op === 6n) { /* close */
          const fd = Number(req(0));
          fds.delete(fd);
          return 0n;
        }
        if (op === 7n) { /* print::out */
          const from = req(0);
          const count = Number(req(8));
          const base = Number(from - BigInt(HOME));
          const used = Number(readU64(window, STDOUT_USED));
          if (used + count > STDOUT_LIMIT) return 1n;
          for (let index = 0; index < count; index += 1) {
            window[STDOUT_DATA + used + index] = window[base + index * 8];
          }
          writeU64(window, STDOUT_USED, BigInt(used + count));
          return 0n;
        }
        if (op === 8n) return 0n; /* print::flush */
      } catch (error) {
        return BigInt(errnoCode(error));
      }
      return -5n;
    },
  };
  const runtime = new Runtime.ZbinRuntime({
    platform,
    extraMappings: [
      { kind: "ram", start: BigInt(HOME), memory: window, readable: true, writable: true, executable: false, label: "head:home" },
    ],
  });
  const installed = runtime.loadExecutable(hostBytes, { role: "exec" });
  const outcome = installed.core.runSlice(600_000_000);
  assert.equal(
    outcome.kind,
    "halt",
    `宿主执行没有正常停机：${outcome.kind}（${options.label ?? "?"}；outUsed=${Number(readU64(window, STDOUT_USED))} errUsed=${Number(readU64(window, STDERR_USED))}）`,
  );
  const outUsed = Number(readU64(window, STDOUT_USED));
  const errUsed = Number(readU64(window, STDERR_USED));
  return {
    stdout: Buffer.from(window.subarray(STDOUT_DATA, STDOUT_DATA + outUsed)),
    stderr: Buffer.from(window.subarray(STDERR_DATA, STDERR_DATA + errUsed)),
    status: Number(installed.core.getRegister(0)),
  };
}

/* 4. GNU 参考：Linux 直接调用；Windows 经 Git Bash，参数用沙箱外的 NUL 分隔文件传。 */
function resolveGnuHead() {
  const roots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]
    .filter((root) => typeof root === "string" && root.length > 0);
  const argFile = path.join(work, "gnu-argv.bin");
  const runWith = (command, prefix, cwd, args, input) => {
    if (prefix !== null) {
      fs.writeFileSync(
        argFile,
        Buffer.concat(args.map((arg) => Buffer.concat([Buffer.from(arg, "utf8"), Buffer.from([0])]))),
      );
    }
    const result = spawnSync(
      command,
      prefix !== null ? [...prefix, argFile] : args,
      {
        cwd,
        env: { ...process.env, LC_ALL: "C", LANG: "C" },
        input,
        encoding: null,
        maxBuffer: 64 * 1024 * 1024,
      },
    );
    return {
      status: result.status,
      stdout: Buffer.from(result.stdout ?? []),
      stderr: Buffer.from(result.stderr ?? []),
    };
  };
  const wrap = (command, prefix) => {
    const run = (args, input, cwd) => runWith(command, prefix, cwd, args, input);
    const probe = run(["--version"], undefined, work);
    const text = probe.stdout.toString("utf8");
    if (probe.status !== 0 || !text.includes("head (GNU coreutils)")) return null;
    const match = /head \(GNU coreutils\)\s+(\d+\.\d+(?:\.\d+)?)/.exec(text);
    return { run, version: match ? match[1] : "", majorMinor: match ? match[1] : "" };
  };
  if (process.platform !== "win32") {
    if (!fs.existsSync("/usr/bin/head")) return null;
    return wrap("/usr/bin/head", null);
  }
  const candidates = [
    process.env.GIT_BASH,
    ...roots.flatMap((root) => [path.join(root, "Git", "usr", "bin", "bash.exe"), path.join(root, "Git", "bin", "bash.exe")]),
  ].filter((candidate) => typeof candidate === "string" && fs.existsSync(candidate));
  for (const bash of candidates) {
    /* mapfile -d '' 按 NUL 读记录，完全避开 bash.exe 对单引号/双引号命令行的再解析。 */
    const found = wrap(bash, [
      "-c",
      'mapfile -d "" -t __head_args < "$1"; exec -a head /usr/bin/head "${__head_args[@]}"',
      "head",
    ]);
    if (found !== null) return found;
  }
  return null;
}
const gnu = resolveGnuHead();
const exactGnu = gnu !== null && gnu.majorMinor === "8.32";

/* 5. 用例。每个用例给 GNU 和宿主各建一份相同的新沙箱。 */
const text = (value) => Buffer.from(value, "utf8");
const lines = (...values) => text(values.map((value) => value + "\n").join(""));
const numbered = (start, end) => {
  const parts = [];
  for (let value = start; value <= end; value += 1) parts.push(String(value).padStart(5, "0") + "\n");
  return text(parts.join(""));
};
const binary = Buffer.from(Array.from({ length: 256 }, (_, index) => index));
const many = numbered(0, 49999);
const longLine = Buffer.concat([Buffer.alloc(300000, 0x78), Buffer.from("\n")]);
const fixtures = {
  a: lines(...Array.from({ length: 12 }, (_, index) => `a${index + 1}`)),
  b: lines("b1", "b2"),
  one: text("x\n"),
  empty: text(""),
  nonl: text("a\nb\nc"),
  nul: text("a\0b\0c\0"),
  "nul-nonl": text("a\0b\0c"),
  "newline-only": text("\n"),
  "newlines-3": text("\n\n\n"),
  "z-lines": text("a\nb\0c\nd\0"),
  bin: binary,
  long: longLine,
  many,
  big: Buffer.from(Array.from({ length: 2048 }, (_, index) => 97 + (index % 26))),
  "sub/f": text("subfile\n"),
  "-2": text("dash2\n"),
  "-v": text("dashv\n"),
  "odd name": text("oddspace\n"),
  "odd'name": text("oddsingle\n"),
  "odd$name": text("odddollar\n"),
  "odd`name": text("oddbacktick\n"),
};
const pick = (...names) => names.map((name) => ({ file: name, body: fixtures[name] }));

const cases = [];
const addCase = (name, args, options = {}) => {
  cases.push({ name, args, fixture: [], ...options });
};

/* 帮助、版本：单独核对。 */
addCase("help", ["--help"], { helpVersion: true });
addCase("help-prefix", ["--hel"], { helpVersion: true });
addCase("version", ["--version"], { helpVersion: true });
addCase("version-prefix", ["--vers"], { helpVersion: true });
addCase("help-after-missing", ["missing", "--help"], { helpVersion: true });
addCase("version-after-missing", ["missing", "--version"], { helpVersion: true });

/* 基本输入、文件头、多文件、缺文件、目录。 */
addCase("default-stdin", [], { input: numbered(0, 14) });
addCase("default-stdin-short", [], { input: text("a\nb\n") });
addCase("verbose-stdin", ["-v"], { input: text("i1\ni2\n") });
addCase("stdin-and-file", ["-", "b"], { fixture: pick("b"), input: text("i1\ni2\n") });
addCase("file-and-stdin", ["a", "-"], { fixture: pick("a"), input: text("i1\n") });
addCase("two-stdin", ["-", "-"], { input: text("a\nb\n") });
addCase("dash-only", ["-"], { input: text("s1\ns2\n") });
addCase("empty-file", ["empty"], { fixture: pick("empty") });
addCase("one-line", ["one"], { fixture: pick("one") });
addCase("twelve-lines", ["a"], { fixture: pick("a") });
addCase("nine-lines", ["nine"], { fixture: [...pick("a"), { file: "nine", body: numbered(1, 9) }] });
addCase("ten-lines", ["ten"], { fixture: [...pick("a"), { file: "ten", body: numbered(1, 10) }] });
addCase("no-trailing-newline", ["nonl"], { fixture: pick("nonl") });
addCase("multi", ["a", "b"], { fixture: pick("a", "b") });
addCase("multi-quiet", ["-q", "a", "b"], { fixture: pick("a", "b") });
addCase("multi-silent", ["--silent", "a", "b"], { fixture: pick("a", "b") });
addCase("verbose-single", ["-v", "one"], { fixture: pick("one") });
addCase("q-then-v", ["-q", "-v", "one"], { fixture: pick("one") });
addCase("v-then-q", ["-v", "-q", "one"], { fixture: pick("one") });
addCase("missing-first", ["missing", "b"], { fixture: pick("b") });
addCase("missing-middle", ["a", "missing", "b"], { fixture: pick("a", "b") });
addCase("missing-only", ["missing"]);
addCase("missing-quiet", ["-q", "missing", "b"], { fixture: pick("b") });
addCase("dir-and-file", ["d", "b"], { fixture: [...pick("b"), { dir: "d" }] });
addCase("dir-only", ["d"], { fixture: [{ dir: "d" }] });
addCase("dir-middle-file", ["a", "d", "b"], { fixture: [...pick("a", "b"), { dir: "d" }] });
addCase("dir-and-missing-and-file", ["d", "missing", "b"], { fixture: [...pick("b"), { dir: "d" }] });
addCase("three-files", ["a", "b", "one"], { fixture: pick("a", "b", "one") });
addCase("same-file-twice", ["a", "a"], { fixture: pick("a") });
addCase("empty-file-multi", ["empty", "b"], { fixture: pick("empty", "b") });
addCase("verbose-missing", ["-v", "missing"]);
addCase("empty-operand", [""]);
addCase("subdir-file", ["sub/f"], { fixture: pick("sub/f") });
addCase("subdir-and-file", ["sub/f", "b"], { fixture: pick("sub/f", "b") });
addCase("odd-space-header", ["-v", "odd name"], { fixture: pick("odd name") });
addCase("odd-single-header", ["-v", "odd'name"], { fixture: pick("odd'name") });
addCase("odd-dollar-header", ["-v", "odd$name"], { fixture: pick("odd$name") });
addCase("odd-backtick-header", ["-v", "odd`name"], { fixture: pick("odd`name") });
addCase("odd-space-multi", ["odd name", "one"], { fixture: pick("odd name", "one") });
addCase("missing-name-space", ["mis sing"]);
addCase("missing-name-single-quote", ["mis'name"]);
addCase("missing-name-double-quote", ['mis"name']);
addCase("missing-name-backslash", ["mis\\name"]);
addCase("missing-name-dollar", ["mis$name"]);
addCase("missing-name-backtick", ["mis`name"]);
addCase("missing-name-newline", ["mis\nname"]);
addCase("missing-name-tab", ["mis\tname"]);
addCase("missing-name-control", ["mis\u0001name"]);
addCase("dir-space-error", ["d d"], { fixture: [{ dir: "d d" }] });
addCase("dir-single-quote-error", ["d'd"], { fixture: [{ dir: "d'd" }] });

/* 选项解析：-n/-c 的粘连、紧贴、长选项、前缀、等号、旧式 -NUM、--、置换。 */
addCase("n-separate", ["-n", "2", "a"], { fixture: pick("a") });
addCase("n-attached", ["-n2", "a"], { fixture: pick("a") });
addCase("n-neg-separate", ["-n", "-2", "a"], { fixture: pick("a") });
addCase("n-neg-attached", ["-n-2", "a"], { fixture: pick("a") });
addCase("lines-equals", ["--lines=3", "a"], { fixture: pick("a") });
addCase("lines-space", ["--lines", "3", "a"], { fixture: pick("a") });
addCase("lines-neg-equals", ["--lines=-2", "a"], { fixture: pick("a") });
addCase("lines-plus", ["--lines=+3", "a"], { fixture: pick("a") });
addCase("lines-leading-space", ["--lines= 3", "a"], { fixture: pick("a") });
addCase("lines-suffix-k", ["-n", "k", "many"], { fixture: pick("many") });
addCase("lines-suffix-1k", ["-n", "1k", "a"], { fixture: pick("a") });
addCase("c-separate", ["-c", "3", "a"], { fixture: pick("a") });
addCase("c-attached", ["-c3", "a"], { fixture: pick("a") });
addCase("c-neg-separate", ["-c", "-3", "a"], { fixture: pick("a") });
addCase("c-neg-attached", ["-c-3", "a"], { fixture: pick("a") });
addCase("bytes-equals", ["--bytes=3", "a"], { fixture: pick("a") });
addCase("bytes-space", ["--bytes", "3", "a"], { fixture: pick("a") });
addCase("bytes-neg-equals", ["--bytes=-3", "a"], { fixture: pick("a") });
addCase("bytes-neg-space", ["--bytes", "-3", "a"], { fixture: pick("a") });
addCase("bytes-suffix-b", ["-c", "1b", "big"], { fixture: pick("big") });
addCase("bytes-suffix-k", ["-c", "1k", "big"], { fixture: pick("big") });
addCase("bytes-suffix-K", ["-c", "1K", "big"], { fixture: pick("big") });
addCase("bytes-suffix-kB", ["-c", "1kB", "big"], { fixture: pick("big") });
addCase("bytes-suffix-KB", ["-c", "1KB", "big"], { fixture: pick("big") });
addCase("bytes-suffix-KiB", ["-c", "1KiB", "big"], { fixture: pick("big") });
addCase("bytes-suffix-m", ["-c", "1m", "big"], { fixture: pick("big") });
addCase("bytes-suffix-M", ["-c", "1M", "big"], { fixture: pick("big") });
addCase("bytes-suffix-MB", ["-c", "1MB", "big"], { fixture: pick("big") });
addCase("bytes-suffix-MiB", ["-c", "1MiB", "big"], { fixture: pick("big") });
addCase("bytes-suffix-G", ["-c", "1G", "big"], { fixture: pick("big") });
addCase("bytes-suffix-T", ["-c", "1T", "big"], { fixture: pick("big") });
addCase("bytes-suffix-P", ["-c", "1P", "big"], { fixture: pick("big") });
addCase("bytes-suffix-E", ["-c", "1E", "big"], { fixture: pick("big") });
addCase("bytes-suffix-15E", ["-c", "15E", "big"], { fixture: pick("big") });
addCase("bytes-suffix-0Y", ["-c", "0Y", "big"], { fixture: pick("big") });
addCase("bytes-suffix-0Z", ["-c", "0Z", "big"], { fixture: pick("big") });
addCase("bytes-suffix-lower-m", ["-c", "2m", "big"], { fixture: pick("big") });
addCase("bytes-suffix-lower-k", ["-c", "2k", "big"], { fixture: pick("big") });
addCase("bytes-suffix-only-k", ["-c", "k", "big"], { fixture: pick("big") });
addCase("bytes-suffix-only-b", ["-c", "b", "big"], { fixture: pick("big") });
addCase("bytes-suffix-only-KiB", ["-c", "KiB", "big"], { fixture: pick("big") });
addCase("bytes-suffix-only-space", ["-c", "  kB", "a"], { fixture: pick("a") });
addCase("bytes-suffix-only-plus", ["-c", "+k", "a"], { fixture: pick("a") });
addCase("bytes-neg-suffix", ["-c", "-k", "big"], { fixture: pick("big") });
addCase("bytes-leading-space", ["-c", " 3", "a"], { fixture: pick("a") });
addCase("bytes-plus", ["-c", "+3", "a"], { fixture: pick("a") });
addCase("bytes-trailing-space", ["-c", "3 ", "a"], { fixture: pick("a") });
addCase("bytes-empty-number", ["-c", "", "a"], { fixture: pick("a") });
addCase("bytes-dash-number", ["-c", "-", "a"], { fixture: pick("a") });
addCase("bytes-neg-x", ["-c", "-x", "a"], { fixture: pick("a") });
addCase("bytes-double-dash3", ["-c", "--3", "a"], { fixture: pick("a") });
addCase("bytes-long-dash-empty", ["--bytes=-", "a"], { fixture: pick("a") });
addCase("bytes-long-dash-x", ["--bytes=-x", "a"], { fixture: pick("a") });
addCase("bytes-long-double-dash3", ["--bytes=--3", "a"], { fixture: pick("a") });
addCase("bytes-long-neg-space3", ["--bytes=- 3", "a"], { fixture: pick("a") });
addCase("bytes-invalid-B", ["-c", "1B", "a"], { fixture: pick("a") });
addCase("bytes-invalid-g", ["-c", "1g", "a"], { fixture: pick("a") });
addCase("bytes-invalid-t", ["-c", "1t", "a"], { fixture: pick("a") });
addCase("bytes-invalid-p", ["-c", "1p", "a"], { fixture: pick("a") });
addCase("bytes-invalid-e", ["-c", "1e", "a"], { fixture: pick("a") });
addCase("bytes-invalid-z", ["-c", "1z", "a"], { fixture: pick("a") });
addCase("bytes-invalid-y", ["-c", "1y", "a"], { fixture: pick("a") });
addCase("bytes-invalid-B-suffix", ["-c", "1B", "a"], { fixture: pick("a") });
addCase("bytes-invalid-Ki", ["-c", "1Ki", "a"], { fixture: pick("a") });
addCase("bytes-invalid-Kib", ["-c", "1Kib", "a"], { fixture: pick("a") });
addCase("bytes-invalid-KBx", ["-c", "1KBx", "a"], { fixture: pick("a") });
addCase("bytes-invalid-space-inside", ["-c", "1 kB", "a"], { fixture: pick("a") });
addCase("bytes-invalid-x", ["-c", "1x", "a"], { fixture: pick("a") });
addCase("bytes-invalid-K", ["-c", "1K", "a"], { fixture: pick("a") });
addCase("bytes-max-uintmax", ["-c", "18446744073709551615", "big"], { fixture: pick("big") });
addCase("lines-max-uintmax", ["-n", "18446744073709551615", "a"], { fixture: pick("a") });
addCase("bytes-units-overflow", ["-c", "18446744073709551616", "a"], { fixture: pick("a") });
addCase("lines-units-overflow", ["-n", "18446744073709551616", "a"], { fixture: pick("a") });
addCase("bytes-Z-overflow", ["-c", "1Z", "a"], { fixture: pick("a") });
addCase("bytes-Y-overflow", ["-c", "1Y", "a"], { fixture: pick("a") });
addCase("bytes-YB-overflow", ["-c", "1YB", "a"], { fixture: pick("a") });
addCase("lines-16E-overflow", ["-n", "16E", "a"], { fixture: pick("a") });
addCase("bytes-overflow-invalid-suffix", ["-c", "99999999999999999999999x", "a"], { fixture: pick("a") });
addCase("bytes-neg-max-uintmax", ["-c", "-18446744073709551615", "a"], { fixture: pick("a") });
addCase("bytes-neg-2pow63", ["-c", "-9223372036854775808", "a"], { fixture: pick("a") });
addCase("bytes-neg-longmax", ["-c", "-9223372036854775807", "a"], { fixture: pick("a") });
addCase("bytes-neg-9E", ["-c", "-9E", "a"], { fixture: pick("a") });
addCase("bytes-neg-8E", ["-c", "-8E", "a"], { fixture: pick("a") });
addCase("bytes-neg-9EB", ["-c", "-9EB", "a"], { fixture: pick("a") });
addCase("bytes-neg-10E", ["-c", "-10E", "a"], { fixture: pick("a") });
addCase("bytes-neg-9E-space", ["-c", "-9E", "big"], { fixture: pick("big") });
addCase("bytes-neg-0E", ["-c", "-0E", "a"], { fixture: pick("a") });
addCase("bytes-neg-1k", ["-c", "-1k", "big"], { fixture: pick("big") });
addCase("n-missing-arg", ["-n"], { diag: true });
addCase("c-missing-arg", ["-c"], { diag: true });
addCase("lines-missing-arg", ["--lines"], { diag: true });
addCase("bytes-missing-arg", ["--bytes"], { diag: true });
addCase("old-2", ["-2", "a"], { fixture: pick("a") });
addCase("old-2c", ["-2c", "a"], { fixture: pick("a") });
addCase("old-2l", ["-2l", "a"], { fixture: pick("a") });
addCase("old-2q", ["-2q", "a", "b"], { fixture: pick("a", "b") });
addCase("old-2v", ["-2v", "one"], { fixture: pick("one") });
addCase("old-2b", ["-2b", "big"], { fixture: pick("big") });
addCase("old-2k", ["-2k", "big"], { fixture: pick("big") });
addCase("old-2m", ["-2m", "big"], { fixture: pick("big") });
addCase("old-2K", ["-2K", "a"], { fixture: pick("a") });
addCase("old-2M", ["-2M", "a"], { fixture: pick("a") });
addCase("old-1x", ["-1x", "a"], { fixture: pick("a") });
addCase("old-0", ["-0", "a"], { fixture: pick("a") });
addCase("old-0c", ["-0c", "a"], { fixture: pick("a") });
addCase("old-2lq", ["-2lq", "one", "a"], { fixture: pick("one", "a") });
addCase("old-2qv", ["-2qv", "a"], { fixture: pick("a") });
addCase("old-2vq", ["-2vq", "a"], { fixture: pick("a") });
addCase("old-after-operand", ["a", "-2"], { fixture: pick("a") });
addCase("old-after-quiet", ["-q", "-2", "a"], { fixture: pick("a") });
addCase("old-then-n", ["-2", "-n2", "a"], { fixture: pick("a") });
addCase("old-overflow-b", ["-9999999999999999999999b", "a"], { fixture: pick("a") });
addCase("old-overflow-lines", ["-9999999999999999999999", "a"], { fixture: pick("a") });
addCase("double-dash", ["--", "a", "b"], { fixture: pick("a", "b") });
addCase("double-dash-missing", ["--", "-2", "a"], { fixture: pick("a") });
addCase("double-dash-file-2", ["--", "-2"], { fixture: pick("-2") });
addCase("double-dash-file-v", ["--", "-v"], { fixture: pick("-v") });
addCase("double-dash-v-first", ["-v", "--", "a", "b"], { fixture: pick("a", "b") });
addCase("double-dash-after-operand", ["a", "--", "-v"], { fixture: pick("a", "-v") });
addCase("permute-v", ["a", "-v"], { fixture: pick("a") });
addCase("permute-bytes", ["a", "--bytes=2"], { fixture: pick("a") });
addCase("permute-n", ["a", "-n2", "b"], { fixture: pick("a", "b") });
addCase("permute-v-q", ["-v", "a", "-q", "b"], { fixture: pick("a", "b") });
addCase("short-qv", ["-qv", "a", "b"], { fixture: pick("a", "b") });
addCase("short-vq", ["-vq", "a", "b"], { fixture: pick("a", "b") });
addCase("short-zn1", ["-zn1", "nul"], { fixture: pick("nul") });
addCase("short-n1z", ["-n1z", "a"], { fixture: pick("a") });
addCase("short-vn2", ["-vn2", "one"], { fixture: pick("one") });
addCase("short-n2v", ["-n2v", "one"], { fixture: pick("one") });
addCase("short-qvz", ["-qvz", "a"], { fixture: pick("a") });
addCase("short-unknown-x", ["-x", "a"], { fixture: pick("a"), diag: true });
addCase("short-unknown-qx", ["-qx", "a"], { fixture: pick("a"), diag: true });
addCase("short-unknown-h", ["-h", "a"], { fixture: pick("a"), diag: true });
addCase("short-unknown-d", ["-d", "a"], { fixture: pick("a"), diag: true });
addCase("long-q", ["--q", "a", "b"], { fixture: pick("a", "b") });
addCase("long-s", ["--s", "a", "b"], { fixture: pick("a", "b") });
addCase("long-b-prefix", ["--b", "2", "a"], { fixture: pick("a") });
addCase("long-l-prefix", ["--l", "2", "a"], { fixture: pick("a") });
addCase("long-verb-prefix", ["--verb", "a", "b"], { fixture: pick("a", "b") });
addCase("long-z-prefix", ["--z", "nul"], { fixture: pick("nul") });
addCase("long-zer-prefix", ["--zer", "nul"], { fixture: pick("nul") });
addCase("long-unknown", ["--bogus", "a"], { fixture: pick("a"), diag: true });
addCase("long-unknown-value", ["--bogus=x", "a"], { fixture: pick("a"), diag: true });
addCase("long-ambiguous-v", ["--v", "a", "b"], { fixture: pick("a", "b"), diag: true });
addCase("long-ambiguous-ver", ["--ver", "a", "b"], { fixture: pick("a", "b"), diag: true });
addCase("long-ambiguous-empty", ["--=x", "a"], { fixture: pick("a"), diag: true });
addCase("long-help-value", ["--help=x"], { diag: true });
addCase("long-hel-value", ["--hel=x"], { diag: true });
addCase("long-verbose-value", ["--verbose=x", "a"], { fixture: pick("a"), diag: true });
addCase("long-quiet-value", ["--quiet=x", "a"], { fixture: pick("a"), diag: true });
addCase("long-silent-value", ["--silent=x", "a"], { fixture: pick("a"), diag: true });
addCase("long-zero-value", ["--zero-terminated=x", "a"], { fixture: pick("a"), diag: true });
addCase("long-verb-value", ["--verb=x", "a"], { fixture: pick("a"), diag: true });
addCase("hidden-presume", ["---presume-input-pipe", "-n", "-1", "a"], { fixture: pick("a") });
addCase("hidden-presume-prefix", ["---presume", "-n", "-1", "a"], { fixture: pick("a") });
addCase("hidden-prefix", ["---p", "a"], { fixture: pick("a") });
addCase("hidden-double-dash", ["--presume-input-pipe", "a"], { fixture: pick("a"), diag: true });
addCase("hidden-value", ["---presume-input-pipe=x", "a"], { fixture: pick("a"), diag: true });

/* 数值边界与零。 */
addCase("n-zero", ["-n", "0", "a"], { fixture: pick("a") });
addCase("n-zero-attached", ["-n0", "a"], { fixture: pick("a") });
addCase("n-neg-zero", ["-n", "-0", "a"], { fixture: pick("a") });
addCase("n-neg-zero-attached", ["-n-0", "a"], { fixture: pick("a") });
addCase("c-zero", ["-c", "0", "a"], { fixture: pick("a") });
addCase("c-zero-attached", ["-c0", "a"], { fixture: pick("a") });
addCase("c-neg-zero", ["-c", "-0", "a"], { fixture: pick("a") });
addCase("n-1", ["-n", "1", "a"], { fixture: pick("a") });
addCase("n-9", ["-n", "9", "a"], { fixture: pick("a") });
addCase("n-10", ["-n", "10", "a"], { fixture: pick("a") });
addCase("n-11", ["-n", "11", "a"], { fixture: pick("a") });
addCase("n-12", ["-n", "12", "a"], { fixture: pick("a") });
addCase("n-13", ["-n", "13", "a"], { fixture: pick("a") });
addCase("n-neg-1", ["-n", "-1", "a"], { fixture: pick("a") });
addCase("n-neg-2", ["-n", "-2", "a"], { fixture: pick("a") });
addCase("n-neg-11", ["-n", "-11", "a"], { fixture: pick("a") });
addCase("n-neg-12", ["-n", "-12", "a"], { fixture: pick("a") });
addCase("n-neg-13", ["-n", "-13", "a"], { fixture: pick("a") });
addCase("c-1", ["-c", "1", "a"], { fixture: pick("a") });
addCase("c-35", ["-c", "35", "a"], { fixture: pick("a") });
addCase("c-36", ["-c", "36", "a"], { fixture: pick("a") });
addCase("c-37", ["-c", "37", "a"], { fixture: pick("a") });
addCase("c-neg-1", ["-c", "-1", "a"], { fixture: pick("a") });
addCase("c-neg-35", ["-c", "-35", "a"], { fixture: pick("a") });
addCase("c-neg-36", ["-c", "-36", "a"], { fixture: pick("a") });
addCase("c-neg-37", ["-c", "-37", "a"], { fixture: pick("a") });
addCase("empty-n1", ["-n", "1", "empty"], { fixture: pick("empty") });
addCase("empty-n-neg1", ["-n", "-1", "empty"], { fixture: pick("empty") });
addCase("empty-c1", ["-c", "1", "empty"], { fixture: pick("empty") });
addCase("empty-c-neg1", ["-c", "-1", "empty"], { fixture: pick("empty") });
addCase("nonl-n1", ["-n", "1", "nonl"], { fixture: pick("nonl") });
addCase("nonl-n2", ["-n", "2", "nonl"], { fixture: pick("nonl") });
addCase("nonl-n3", ["-n", "3", "nonl"], { fixture: pick("nonl") });
addCase("nonl-n4", ["-n", "4", "nonl"], { fixture: pick("nonl") });
addCase("nonl-n-neg1", ["-n", "-1", "nonl"], { fixture: pick("nonl") });
addCase("nonl-n-neg2", ["-n", "-2", "nonl"], { fixture: pick("nonl") });
addCase("nonl-n-neg3", ["-n", "-3", "nonl"], { fixture: pick("nonl") });
addCase("nonl-n-neg4", ["-n", "-4", "nonl"], { fixture: pick("nonl") });
addCase("nonl-c-neg1", ["-c", "-1", "nonl"], { fixture: pick("nonl") });
addCase("nonl-c1", ["-c", "1", "nonl"], { fixture: pick("nonl") });
addCase("newline-only-n1", ["-n", "1", "newline-only"], { fixture: pick("newline-only") });
addCase("newline-only-n-neg1", ["-n", "-1", "newline-only"], { fixture: pick("newline-only") });
addCase("newlines3-n1", ["-n", "1", "newlines-3"], { fixture: pick("newlines-3") });
addCase("newlines3-n-neg1", ["-n", "-1", "newlines-3"], { fixture: pick("newlines-3") });
addCase("newlines3-n-neg2", ["-n", "-2", "newlines-3"], { fixture: pick("newlines-3") });
addCase("newlines3-n-neg3", ["-n", "-3", "newlines-3"], { fixture: pick("newlines-3") });
addCase("newlines3-c-neg1", ["-c", "-1", "newlines-3"], { fixture: pick("newlines-3") });

/* NUL 记录。 */
addCase("z-default", ["-z", "nul"], { fixture: pick("nul") });
addCase("z-n1", ["-z", "-n", "1", "nul"], { fixture: pick("nul") });
addCase("z-n2", ["-z", "-n", "2", "nul"], { fixture: pick("nul") });
addCase("z-n-neg1", ["-z", "-n", "-1", "nul"], { fixture: pick("nul") });
addCase("z-n-neg2", ["-z", "-n", "-2", "nul"], { fixture: pick("nul") });
addCase("z-n0", ["-z", "-n", "0", "nul"], { fixture: pick("nul") });
addCase("z-n-neg0", ["-z", "-n", "-0", "nul"], { fixture: pick("nul") });
addCase("z-nonl-n1", ["-z", "-n", "1", "nul-nonl"], { fixture: pick("nul-nonl") });
addCase("z-nonl-n2", ["-z", "-n", "2", "nul-nonl"], { fixture: pick("nul-nonl") });
addCase("z-nonl-n3", ["-z", "-n", "3", "nul-nonl"], { fixture: pick("nul-nonl") });
addCase("z-nonl-n4", ["-z", "-n", "4", "nul-nonl"], { fixture: pick("nul-nonl") });
addCase("z-nonl-n-neg1", ["-z", "-n", "-1", "nul-nonl"], { fixture: pick("nul-nonl") });
addCase("z-nonl-n-neg2", ["-z", "-n", "-2", "nul-nonl"], { fixture: pick("nul-nonl") });
addCase("z-nonl-n-neg3", ["-z", "-n", "-3", "nul-nonl"], { fixture: pick("nul-nonl") });
addCase("z-c3", ["-z", "-c", "3", "nul"], { fixture: pick("nul") });
addCase("z-c-neg2", ["-z", "-c", "-2", "nul"], { fixture: pick("nul") });
addCase("z-verbose", ["-z", "-v", "nul"], { fixture: pick("nul") });
addCase("z-long", ["--zero-terminated", "-n1", "nul"], { fixture: pick("nul") });
addCase("z-lines-n1", ["-z", "-n", "1", "z-lines"], { fixture: pick("z-lines") });
addCase("z-lines-n-neg1", ["-z", "-n", "-1", "z-lines"], { fixture: pick("z-lines") });
addCase("z-stdin", ["-z", "-n", "2"], { input: text("a\0b\0c\0") });
addCase("z-stdin-neg", ["-z", "-n", "-1"], { input: text("a\0b\0c\0") });

/* 二进制与 NUL 字节。 */
addCase("binary-c256", ["-c", "256", "bin"], { fixture: pick("bin") });
addCase("binary-c-neg10", ["-c", "-10", "bin"], { fixture: pick("bin") });
addCase("binary-n1", ["-n", "1", "bin"], { fixture: pick("bin") });
addCase("binary-n-neg1", ["-n", "-1", "bin"], { fixture: pick("bin") });
addCase("binary-z-n1", ["-z", "-n", "1", "bin"], { fixture: pick("bin") });
addCase("binary-c-4096", ["-c", "4096", "bin"], { fixture: pick("bin") });

/* 长行、跨块输入。 */
addCase("long-n1", ["-n", "1", "long"], { fixture: pick("long") });
addCase("long-n2", ["-n", "2", "long"], { fixture: pick("long") });
addCase("long-c-neg1", ["-c", "-1", "long"], { fixture: pick("long") });
addCase("long-c-131072", ["-c", "131072", "long"], { fixture: pick("long") });
addCase("long-c-262145", ["-c", "262145", "long"], { fixture: pick("long") });
addCase("long-n-neg1", ["-n", "-1", "long"], { fixture: pick("long") });
addCase("many-n10", ["-n", "10", "many"], { fixture: pick("many") });
addCase("many-n30000", ["-n", "30000", "many"], { fixture: pick("many") });
addCase("many-n50000", ["-n", "50000", "many"], { fixture: pick("many") });
addCase("many-n50001", ["-n", "50001", "many"], { fixture: pick("many") });
addCase("many-n-neg10", ["-n", "-10", "many"], { fixture: pick("many") });
addCase("many-n-neg30000", ["-n", "-30000", "many"], { fixture: pick("many") });
addCase("many-n-neg50000", ["-n", "-50000", "many"], { fixture: pick("many") });
addCase("many-n-neg50001", ["-n", "-50001", "many"], { fixture: pick("many") });
addCase("many-c100000", ["-c", "100000", "many"], { fixture: pick("many") });
addCase("many-c-neg100000", ["-c", "-100000", "many"], { fixture: pick("many") });
addCase("many-c-neg300000", ["-c", "-300000", "many"], { fixture: pick("many") });
addCase("many-c-neg299999", ["-c", "-299999", "many"], { fixture: pick("many") });
addCase("many-c300001", ["-c", "300001", "many"], { fixture: pick("many") });
addCase("stdin-many-n10", ["-n", "10"], { input: many });
addCase("stdin-many-n30000", ["-n", "30000"], { input: many });
addCase("stdin-many-n-neg10", ["-n", "-10"], { input: many });
addCase("stdin-many-c100000", ["-c", "100000"], { input: many });
addCase("stdin-many-c-neg100000", ["-c", "-100000"], { input: many });
addCase("stdin-many-c-neg299999", ["-c", "-299999"], { input: many });
addCase("stdin-long-n1", ["-n", "1"], { input: longLine });
addCase("stdin-long-c-neg1", ["-c", "-1"], { input: longLine });

/* 短读：宿主每次从 stdin 只交付 3 字节；结果仍须与 GNU 完整管道一致。 */
addCase("shortread-default", [], { input: numbered(0, 14), stdinChunk: 3 });
addCase("shortread-c5", ["-c", "5"], { input: text("a\nb\nc\nd\n"), stdinChunk: 3 });
addCase("shortread-n-neg1", ["-n", "-1"], { input: text("a\nb\nc\nd\n"), stdinChunk: 3 });
addCase("shortread-c-neg2", ["-c", "-2"], { input: text("a\nb\nc\nd\n"), stdinChunk: 3 });
addCase("shortread-z-n2", ["-z", "-n", "2"], { input: text("a\0b\0c\0"), stdinChunk: 3 });
addCase("shortread-many-neg10", ["-n", "-10"], { input: many, stdinChunk: 8191 });

/* 打开/读错误：目录与缺失已与 GNU 对照；权限拒绝/EIO 走宿主专项。 */
addCase("host-permission-denied", ["locked"], {
  fixture: [{ file: "locked", body: "x\n" }],
  hostOnly: true,
  openDenied: ["locked"],
  expectedHost: {
    status: 1,
    stdout: "",
    stderr: "head: cannot open 'locked' for reading: Permission denied\n",
  },
});
addCase("host-read-error-continue", ["bad", "good"], {
  fixture: [{ file: "bad", body: "x\n" }, { file: "good", body: "good\n" }],
  hostOnly: true,
  readError: ["bad"],
  expectedHost: {
    status: 1,
    stdout: "==> bad <==\n\n==> good <==\ngood\n",
    stderr: "head: error reading 'bad': Input/output error\n",
  },
});
addCase("host-stdin-read-error", ["-"], {
  input: text("x\n"),
  hostOnly: true,
  stdinReadError: true,
  expectedHost: {
    status: 1,
    stdout: "",
    stderr: "head: error reading 'standard input': Input/output error\n",
  },
});

/* 6. GNU 与宿主逐用例对照。 */
const safeName = (value) => value.replace(/[^a-z0-9]/gi, "_");
let compared = 0;
let skipped = 0;
let hostOnlyChecked = 0;
const collect = process.env.HEAD_GNU_COLLECT === "1";
const failures = [];
const fail = (label, message) => {
  if (collect) failures.push(`${label}: ${message}`);
  else assert.fail(`${label}: ${message}`);
};
let caseIndex = 0;
for (const testCase of cases) {
  if (process.env.HEAD_GNU_ONLY && !testCase.name.includes(process.env.HEAD_GNU_ONLY)) continue;
  caseIndex += 1;
  const tag = `${caseIndex}-${safeName(testCase.name)}`;
  const sandboxGnu = path.join(work, `gnu-${tag}`);
  const sandboxHost = path.join(work, `host-${tag}`);
  fs.mkdirSync(sandboxGnu);
  fs.mkdirSync(sandboxHost);
  setupFixture(sandboxGnu, testCase.fixture);
  setupFixture(sandboxHost, testCase.fixture);
  const input = testCase.input ?? Buffer.alloc(0);
  const actual = runHost(testCase.args, input, sandboxHost, {
    label: testCase.name,
    openDenied: testCase.openDenied,
    readError: testCase.readError,
    stdinChunk: testCase.stdinChunk,
    stdinReadError: testCase.stdinReadError,
  });
  const label = `head ${testCase.args.map((arg) => JSON.stringify(arg)).join(" ")}（${testCase.name}）`;
  if (testCase.hostOnly) {
    const expected = testCase.expectedHost;
    if (actual.status !== expected.status) fail(label, `退出码 ${actual.status} != ${expected.status}`);
    if (!actual.stdout.equals(Buffer.from(expected.stdout, "utf8"))) {
      fail(label, `stdout ${JSON.stringify(actual.stdout.toString("utf8"))} != ${JSON.stringify(expected.stdout)}`);
    }
    if (!actual.stderr.equals(Buffer.from(expected.stderr, "utf8"))) {
      fail(label, `stderr ${JSON.stringify(actual.stderr.toString("utf8"))} != ${JSON.stringify(expected.stderr)}`);
    }
    hostOnlyChecked += 1;
    continue;
  }
  if (gnu === null) {
    skipped += 1;
    continue;
  }
  const expected = gnu.run(testCase.args, input, sandboxGnu);
  if (actual.status !== expected.status) {
    fail(label, `退出码 ${actual.status} != ${expected.status}`);
  }
  if (testCase.helpVersion && !exactGnu) {
    /* 非 8.32 的版本文案会变，只核对关键内容与状态。 */
    const out = actual.stdout.toString("utf8");
    if (testCase.args.some((arg) => arg.startsWith("--help") || arg.startsWith("--hel"))) {
      if (!out.includes("Usage: head")) fail(label, "help 缺少 Usage: head");
    } else if (!/^head \(GNU coreutils\) /.test(out)) {
      fail(label, "version 输出前缀不对");
    }
    if (actual.stderr.length !== 0) fail(label, "stderr 应为空");
  } else if (testCase.diag && !(process.platform === "win32" && exactGnu)) {
    if (actual.stdout.length !== expected.stdout.length || !actual.stdout.equals(expected.stdout)) {
      fail(label, "stdout 应与 GNU 一致");
    }
    if (actual.stderr.length === 0 || expected.stderr.length === 0) fail(label, "两边都应有 getopt 诊断");
  } else {
    if (!actual.stdout.equals(expected.stdout)) {
      fail(label, `stdout 不同：${JSON.stringify(actual.stdout.toString("utf8").slice(0, 160))} != ${JSON.stringify(expected.stdout.toString("utf8").slice(0, 160))}`);
    }
    if (!actual.stderr.equals(expected.stderr)) {
      fail(label, `stderr 不同：${JSON.stringify(actual.stderr.toString("utf8"))} != ${JSON.stringify(expected.stderr.toString("utf8"))}`);
    }
  }
  compared += 1;
}

/* 7. 找不到 GNU head 时至少跑宿主自检，确认 Plan 标志编译出的机器码能真跑。 */
let smoke = null;
if (gnu === null) {
  const sandbox = path.join(work, "host-smoke");
  fs.mkdirSync(sandbox);
  setupFixture(sandbox, pick("a", "b"));
  smoke = runHost(["a", "b"], Buffer.alloc(0), sandbox);
  assert.equal(smoke.status, 0);
  assert.equal(smoke.stderr.length, 0);
  assert.ok(smoke.stdout.toString("utf8").startsWith("==> a <==\na1\n"));
}

if (collect && failures.length > 0) {
  console.log(`HEAD_GNU_COLLECT: ${failures.length} 处差异`);
  for (const item of failures) console.log("  - " + item);
}
let summary;
if (gnu === null) {
  summary = `head-gnu: Plan/legacy 编译、宿主执行与 ${hostOnlyChecked} 个宿主专项通过；未找到 GNU head，跳过 ${skipped} 个对照用例`;
} else {
  summary = `head-gnu: Plan/legacy 编译、宿主执行与 ${compared} 个 GNU 对照用例、${hostOnlyChecked} 个宿主专项通过（GNU ${gnu.version}${skipped > 0 ? `，跳过 ${skipped} 个不适用用例` : ""}${failures.length > 0 ? `，另有 ${failures.length} 处差异` : ""}）`;
}
fs.rmSync(work, { recursive: true, force: true });
if (collect && failures.length > 0) process.exitCode = 1;
console.log(summary);
