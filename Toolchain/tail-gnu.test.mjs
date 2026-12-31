/**
 * tail.obr 的 GNU coreutils 8.32 差分回归。
 *
 * 1. 用 Toolchain/Build/Plan.mjs 取 bin/tail 的 sources/flags，调用 obrc 编译原文件，
 *    确认现代 ZCP3 与旧后端都能编译通过。
 * 2. 把 tail.obr 复制成只替换动态标准输出/退出边界的主机变体（#DYN 与
 *    print/exit 动态导入去掉，用 Zcp3Core/ZbinRuntime 可执行的桩替代），按 Plan flags
 *    真编译后，在宿主 ZbinRuntime 上执行。
 * 3. 宿主桥接虚拟文件系统、标准输入/输出/错误、退出、时钟/睡眠与任务表：
 *    - 真实 GNU tail 8.32 在逐例独立 mkdtemp 中运行（Git Bash 用 ProgramFiles 推导，
 *      Linux 用 /usr/bin/tail），LC_ALL=C，argv0=tail；
 *    - 宿主变体用同一组参数/初态文件跑内存 VFS；follow 用虚拟时钟按毫秒推进并触发
 *      追加/截断/替换/删除/重建事件，--pid 用虚拟任务表（含 state=5 的僵尸记录）；
 *    - stdout/stderr/退出码逐字节比较。
 * 4. follow 的 GNU 侧用有限的 sleep 事件脚本与 --pid 短暂存活 helper 收敛，绝不无限等待；
 *    找不到 GNU tail 时明确跳过对照。
 *
 * 这不是客机运行：验证的是按 Plan 标志真实编译产生的 ZCP3 代码的选项解析、读写、
 * 跟随状态机与输出逻辑；不声称验证内核装载、动态库或真实设备。Linux 上 GNU 8.32
 * 的 getopt 诊断文字与 MSYS/newlib 不同，检测到非 newlib 风格时只核对状态与错误存在。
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

const target = guestTargets(repo).find((item) => item.id === "bin/tail");
assert.ok(target, "Plan.mjs 里必须有 bin/tail");

const workRoot = path.join(repo, "dev", "tmp");
fs.mkdirSync(workRoot, { recursive: true });
const work = fs.mkdtempSync(path.join(workRoot, "tail-gnu-"));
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

/* ---------- 1. Plan flags 真编译 + --legacy ---------- */
compile(target.sources, target.flags, path.join(work, "tail-plan.bin"), "Plan flags 原文件");
compile(target.sources, [...target.flags, "--legacy"], path.join(work, "tail-legacy.bin"), "--legacy 原文件");

/* ---------- 2. 主机变体 ---------- */
const tailSource = path.join(repo, "ZEROS-PRO/Resource/Bin/tail.obr");
let source = fs.readFileSync(tailSource, "utf8");
source = source
  .split("\n")
  .filter((line) => line.trim() !== "#DYN")
  .filter((line) => !/^import obr\.(abi\.core|proc\.exit|proc\.proc|proc\.process|proc\.rest|proc\.yield|sys\.print);/.test(line.trim()))
  .join("\n")
  .replace("import memory;", "import memory;\nimport obr.sys.os;");

/*
 * 主机变体把旧 KABI 的 obr::proc/abi 边界整体换成测试专用信箱：
 * 96 B 信封的 group=7、op=1..11，参数放在信封最后四个字；
 * 由本文件 platform.svc 的虚拟 FS/时钟/任务表应答。这样 tail.obr 源码不动。
 */
const hostStubs = `
const long HostHome = 33554432L;
const long HostBox = HostHome + 47185920L;

deRfun hostCall(long op, long a0, long a1, long a2, long a3): long {
  memory::store64(7L, HostBox + 24L);
  memory::store64(op, HostBox + 32L);
  memory::store64(a0, HostBox + 64L);
  memory::store64(a1, HostBox + 72L);
  memory::store64(a2, HostBox + 80L);
  memory::store64(a3, HostBox + 88L);
  return obr::os::svc(HostBox);
}

deRfun obr::proc::home(): long { return HostHome; }
deRfun obr::proc::path(long home): long { return home + 16384L; }
deRfun obr::proc::bytes(long home): long { return home + 131072L; }
deRfun obr::proc::ioOctets(): long { return 262144L; }
deRfun obr::proc::slot(long home, long offset): long { return memory::load64(home + offset); }
deRfun obr::proc::alloc(long home, long size): long { return hostCall(1L, size, 0L, 0L, 0L); }
deRfun obr::proc::free(long home, long block, long size): long { return hostCall(2L, block, size, 0L, 0L); }
deRfun obr::proc::open(long home, long flags): long { return hostCall(3L, flags, 0L, 0L, 0L); }
deRfun obr::proc::readInto(long home, long fd, long offset, long address, long count): long {
  return hostCall(4L, fd, offset, address, count);
}
deRfun obr::proc::writeFrom(long home, long fd, long offset, long address, long count): long {
  return hostCall(5L, fd, offset, address, count);
}
deRfun hostGather(long from, long count, long to): void {
  long i = 0L;
  while (i < count) {
    memory::storeOctet(memory::loadOctet(from + i * 8L), to + i);
    i = i + 1L;
  }
}

deRfun obr::proc::write(long home, long fd, long offset, long count): long {
  long scratch = HostBox + 1024L;
  hostGather(obr::proc::bytes(home), count, scratch);
  return obr::proc::writeFrom(home, fd, offset, scratch, count);
}
deRfun obr::proc::close(long home, long fd): long { return hostCall(6L, fd, 0L, 0L, 0L); }
deRfun obr::proc::seek(long home, long fd, long offset, long whence): long {
  return hostCall(7L, fd, offset, whence, 0L);
}
deRfun obr::proc::clock(long home): long { return hostCall(8L, 0L, 0L, 0L, 0L); }
deRfun obr::proc::watchSeq(long home): long { return 0L; }
deRfun obr::proc::watchPoll(long home, long seq, string path): long { return 0L; }

deRfun obr::abi::fstat(long fd, long* dev, long* ino, long* mode, long* nlink,
                       long* uid, long* gid, long* rdev, long* size,
                       long* blockSize, long* blocks): long {
  long status = hostCall(9L, fd, 0L, 0L, 0L);
  if (status != 0L) { return status; }
  long bits = HostHome + 131072L;
  *dev = memory::load64(bits);
  *ino = memory::load64(bits + 64L);
  *mode = memory::load32(bits + 128L) & 4294967295L;
  *nlink = memory::load32(bits + 160L) & 4294967295L;
  *uid = memory::load32(bits + 192L) & 4294967295L;
  *gid = memory::load32(bits + 224L) & 4294967295L;
  *rdev = memory::load64(bits + 256L);
  *size = memory::load64(bits + 320L);
  *blockSize = memory::load32(bits + 384L) & 4294967295L;
  *blocks = memory::load64(bits + 448L);
  return 0L;
}

deRfun obr::rest::span(long seconds, long nanoseconds): void {
  hostCall(10L, seconds, nanoseconds, 0L, 0L);
}

deRfun obr::process::isAlive(long pid): boolean {
  if (hostCall(11L, pid, 0L, 0L, 0L) != 0L) { return true; }
  return false;
}

deRfun obr::yield::once(): void {
}

deRfun obr::print::out(long home, long from, long count): long {
  if (count < 1L) { return 0L; }
  long source = from;
  long scratch = HostBox + 1024L;
  if (from == HostHome + 131072L) {
    hostGather(from, count, scratch);
    source = scratch;
  }
  long status = obr::proc::writeFrom(home, 1L, 0L, source, count);
  if (status != 0L) { return 1L; }
  if (obr::proc::slot(home, 320L) != count) { return 1L; }
  return 0L;
}

deRfun obr::print::flush(long home): long {
  return 0L;
}

deRfun obr::exit::once(long code): long {
  return code;
}
`;
const hostSource = path.join(work, "tail-host.obr");
fs.writeFileSync(hostSource, source + "\n" + hostStubs);
/* 文件数据缓冲按 ZCP3 字节地址连续存放；text 库的计数串/诊断编码仍是旧式
   stride-8 八位组槽，由主机桩在边界处转换。 */
compile([hostSource], target.flags, path.join(work, "tail-host.bin"), "主机变体");

/* ---------- 3. 打包 Zcp3Core/ZbinRuntime ---------- */
const bundle = await build({
  stdin: {
    contents: `
      import { ZerOS as CoreRoot } from "./Native/Zcp3Core";
      import { ZerOS as RuntimeRoot } from "./Native/ZbinRuntime";
      export const Core = CoreRoot.Hardware.Cpu;
      export const Runtime = RuntimeRoot.Hardware.Cpu;
    `,
    resolveDir: path.join(repo, "ZEROS-PRO/Hardware/Cpu"),
    sourcefile: "tail-linux-entry.ts",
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
const hostBytes = fs.readFileSync(path.join(work, "tail-host.bin"));

/* ---------- 4. 宿主桥：虚拟 FS / 时钟 / 任务表 ---------- */
const HOME = 0x2000000;
const HOME_BIG = BigInt(HOME);
const ARGS_BASE = 524288;
const WINDOW_BYTES = 48 * 1024 * 1024;
const HEAP_START = HOME + 2 * 1024 * 1024;
const HEAP_END = HOME + 44 * 1024 * 1024;
const START_NOW = 1000000;

const text = (value) => Buffer.from(value, "utf8");
const lines = (...values) => text(values.map((value) => value + "\n").join(""));

function readU64(window, offset) {
  let value = 0n;
  for (let index = 7; index >= 0; index -= 1) value = (value << 8n) | BigInt(window[offset + index] ?? 0);
  return value;
}
function writeU64(window, offset, value) {
  let rest = BigInt.asUintN(64, typeof value === "bigint" ? value : BigInt(value));
  for (let index = 0; index < 8; index += 1) {
    window[offset + index] = Number(rest & 255n);
    rest >>= 8n;
  }
}
function writeU32(window, offset, value) {
  let rest = BigInt.asUintN(32, BigInt(value));
  for (let index = 0; index < 4; index += 1) {
    window[offset + index] = Number(rest & 255n);
    rest >>= 8n;
  }
}

function runHost(argsTemplate, scenario = {}) {
  const args = argsTemplate.map((arg) =>
    arg
      .replaceAll("{PID}", String(scenario.virtualPid ?? 7))
      .replaceAll("{ZOMBIE}", String(scenario.virtualZombie ?? 4242)),
  );
  const argv = ["tail", ...args];
  const window = new Uint8Array(WINDOW_BYTES);
  const homeOffset = 0;
  const u64 = (offset) => readU64(window, offset);
  const off = (addressBig) => {
    const offset = Number(BigInt(addressBig) - HOME_BIG);
    assert.ok(offset >= 0 && offset + 8 <= WINDOW_BYTES, `guest address 0x${BigInt(addressBig).toString(16)} outside home window`);
    return offset;
  };
  const offNumber = (address) => off(BigInt(address));

  /* 参数块：+0 个数、+32+i*8 长度、+2080 起 UTF-8 连续八位组。 */
  const argView = new DataView(window.buffer, ARGS_BASE, 16384);
  assert.ok(argv.length <= 128, "参数个数不能超过 128");
  argView.setBigUint64(0, BigInt(argv.length), true);
  let textOffset = 0;
  for (let index = 0; index < argv.length; index += 1) {
    const bytes = Buffer.from(argv[index], "utf8");
    argView.setBigUint64(32 + index * 8, BigInt(bytes.length), true);
    assert.ok(textOffset + bytes.length <= 8192, "参数字节总数不能超过 8192");
    window.set(bytes, ARGS_BASE + 2080 + textOffset);
    textOffset += bytes.length;
  }

  /* 虚拟文件系统节点；fd 持有节点引用，所以替换/删除后旧 fd 仍指向旧 inode。 */
  let nextIno = 1;
  const makeFile = (content, mtime) => ({
    kind: "file",
    content: Buffer.from(content),
    mtime: mtime ?? START_NOW,
    ino: nextIno++,
    dev: 1,
  });
  const makeDir = (mtime) => ({ kind: "dir", content: Buffer.alloc(0), mtime: mtime ?? START_NOW, ino: nextIno++, dev: 1 });
  const root = new Map();
  for (const [name, value] of Object.entries(scenario.files ?? {})) {
    if (value && typeof value === "object" && value.dir === true) root.set(name, makeDir());
    else root.set(name, makeFile(value ?? Buffer.alloc(0)));
  }
  const stdin = Buffer.from(scenario.stdin ?? Buffer.alloc(0));
  const fds = new Map();
  fds.set(0, { kind: "stdin", cursor: 0 });
  fds.set(1, { kind: "stdout" });
  fds.set(2, { kind: "stderr" });
  let nextFd = 3;
  const stdoutParts = [];
  const stderrParts = [];

  /* 虚拟时钟与事件。 */
  let now = START_NOW;
  const events = [...(scenario.events ?? [])]
    .map((event) => ({ ...event, at: START_NOW + event.at }))
    .sort((left, right) => left.at - right.at);
  let eventIndex = 0;
  function applyEvent(event) {
    const name = event.path;
    const data = Buffer.from(event.data ?? Buffer.alloc(0));
    if (event.op === "delete") {
      root.delete(name);
    } else if (event.op === "create" || event.op === "replace") {
      root.set(name, makeFile(data, event.at));
    } else if (event.op === "truncate") {
      const node = root.get(name);
      if (node && node.kind === "file") {
        node.content = data;
        node.mtime = event.at;
      } else {
        root.set(name, makeFile(data, event.at));
      }
    } else if (event.op === "append") {
      const node = root.get(name);
      if (node && node.kind === "file") {
        node.content = Buffer.concat([node.content, data]);
        node.mtime = event.at;
      } else {
        root.set(name, makeFile(data, event.at));
      }
    } else {
      throw new Error(`unknown scenario event ${event.op}`);
    }
  }
  function applyDue() {
    while (eventIndex < events.length && events[eventIndex].at <= now) {
      applyEvent(events[eventIndex]);
      eventIndex += 1;
    }
  }
  const tasks = (scenario.tasks ?? []).map((task) => ({ ...task }));
  for (const task of tasks) task.state = 1;
  function taskState(task) {
    if (now >= START_NOW + task.dieAt) return 5;
    return 1;
  }

  const statBuffer = (addressBig, stats) => {
    const base = off(addressBig);
    writeU64(window, base + 0, stats.dev);
    writeU64(window, base + 64, stats.ino);
    writeU32(window, base + 128, stats.mode);
    writeU32(window, base + 160, 1);
    writeU32(window, base + 192, 1000);
    writeU32(window, base + 224, 1000);
    writeU64(window, base + 256, 0);
    writeU64(window, base + 320, stats.size);
    writeU32(window, base + 384, 4096);
    writeU64(window, base + 448, Math.ceil(stats.size / 512));
    writeU64(window, base + 512, 0);
    writeU64(window, base + 576, 0);
    writeU64(window, base + 640, Math.floor(stats.mtime / 1000));
    writeU64(window, base + 704, (stats.mtime % 1000) * 1000000);
    writeU64(window, base + 768, 0);
    writeU64(window, base + 832, 0);
  };
  const nodeStats = (node) => {
    if (node.kind === "dir") return { mode: 16384 | 493, size: 0, mtime: node.mtime, dev: node.dev, ino: node.ino };
    return { mode: 32768 | 420, size: node.content.length, mtime: node.mtime, dev: node.dev, ino: node.ino };
  };
  const stdinStats = () => ({ mode: 4096 | 384, size: 0, mtime: START_NOW, dev: 2, ino: 1 });

  const readPath = () => {
    const base = homeOffset + 16384;
    const len = Number(u64(base));
    assert.ok(len >= 0 && len <= 8192, "guest path length out of range");
    const bytes = Buffer.alloc(len);
    for (let index = 0; index < len; index += 1) bytes[index] = window[base + 64 + index * 8];
    return bytes.toString("utf8");
  };
  const putPath = () => {};
  void putPath;

  let heapBump = HEAP_START;
  const freeBlocks = [];
  function allocBits(sizeBig) {
    let size = Number(sizeBig);
    if (!Number.isSafeInteger(size) || size < 0) return 0n;
    for (let index = 0; index < freeBlocks.length; index += 1) {
      if (freeBlocks[index].size >= size) {
        const block = freeBlocks[index];
        freeBlocks.splice(index, 1);
        if (block.size > size) freeBlocks.push({ block: block.block + size, size: block.size - size });
        return BigInt(block.block);
      }
    }
    if (heapBump + size > HEAP_END) return 0n;
    const block = heapBump;
    heapBump += size;
    return BigInt(block);
  }

  function writeOutput(fd, fromBig, countBig) {
    const count = Number(countBig);
    if (count <= 0) return 0;
    const from = off(fromBig);
    const bytes = Buffer.from(window.subarray(from, from + count));
    if (fd === 1) stdoutParts.push(bytes);
    else if (fd === 2) stderrParts.push(bytes);
    return count;
  }

  function openGuest() {
    const name = readPath();
    const node = root.get(name);
    if (node === undefined) return -2;
    const fd = nextFd;
    nextFd += 1;
    fds.set(fd, { kind: node.kind, node });
    writeU64(window, 192, fd);
    return 0;
  }
  function closeGuest(fd) {
    if (fd >= 3) fds.delete(fd);
    return 0;
  }
  function statGuest() {
    const name = readPath();
    const node = root.get(name);
    if (node === undefined) return -2;
    const stats = nodeStats(node);
    writeU64(window, 128, node.kind === "dir" ? 2 : 1);
    writeU64(window, 192, stats.size);
    writeU64(window, 256, stats.mode & 4095);
    writeU64(window, 576, stats.mtime);
    writeU64(window, 704, stats.dev);
    writeU64(window, 768, stats.ino);
    return 0;
  }
  function readIntoGuest(fd, offsetBig, addressBig, countBig) {
    const entry = fds.get(fd);
    if (entry === undefined) return -9;
    if (entry.kind === "dir") return -21;
    const count = Number(countBig);
    let source;
    let position;
    if (entry.kind === "stdin") {
      source = stdin;
      position = entry.cursor;
    } else if (entry.kind === "file") {
      source = entry.node.content;
      position = Number(offsetBig);
      if (position < 0) position = 0;
    } else {
      return -9;
    }
    const got = Math.max(0, Math.min(count, source.length - position));
    const target = off(addressBig);
    if (got > 0) window.set(source.subarray(position, position + got), target);
    if (entry.kind === "stdin") entry.cursor += got;
    writeU64(window, 320, got);
    return 0;
  }
  function writeFromGuest(fd, _offsetBig, addressBig, countBig) {
    const count = writeOutput(fd, addressBig, countBig);
    writeU64(window, 320, count);
    return 0;
  }
  function fstatGuest(fd, addressBig) {
    const entry = fds.get(fd);
    if (entry === undefined) return -9;
    let stats;
    if (entry.kind === "stdin") stats = stdinStats();
    else if (entry.kind === "dir") stats = nodeStats(entry.node);
    else if (entry.kind === "file") stats = nodeStats(entry.node);
    else return -9;
    statBuffer(addressBig, stats);
    return 0;
  }
  function seekGuest(fd, offsetBig, whenceBig) {
    const entry = fds.get(fd);
    if (entry === undefined) return -9;
    if (entry.kind === "stdin") return -29;
    if (whenceBig === 0n) return Number(offsetBig);
    return Number(offsetBig);
  }
  function sleepGuest(secondsBig, nanosBig) {
    let millis = secondsBig * 1000n + (nanosBig + 999999n) / 1000000n;
    if (millis > 100000000n) millis = 100000000n;
    const advance = Number(millis);
    now += advance;
    applyDue();
    return 0;
  }

  function syscall(nr, a0, a1, a2, a3, a4, a5) {
    void a3; void a4; void a5;
    if (nr === 13n) {
      /* Lseek：a1 是偏移字地址/8。 */
      const offsetAddress = a1 * 8n;
      const offset = new DataView(window.buffer).getBigInt64(off(offsetAddress), true);
      return BigInt(seekGuest(Number(a0), offset, a2));
    }
    if (nr === 23n) return BigInt(fstatGuest(Number(a0), a1 * 8n));
    if (nr === 92n) {
      const base = off(a1 * 8n);
      const seconds = readU64(window, base);
      const nanos = readU64(window, base + 64);
      return BigInt(sleepGuest(seconds, nanos));
    }
    if (nr === 154n) return BigInt(tasks.length);
    if (nr === 155n) {
      const index = Number(a0);
      if (index < 0 || index >= tasks.length) return -22n;
      const base = off(a1 * 8n);
      const task = tasks[index];
      writeU64(window, base + 0, task.pid);
      writeU64(window, base + 64, 0);
      writeU64(window, base + 128, 1000);
      writeU64(window, base + 192, taskState(task));
      writeU64(window, base + 256, 0);
      writeU64(window, base + 320, 0);
      return 0n;
    }
    if (nr === 94n) return BigInt(now - START_NOW);
    return 0n;
  }

  const platform = {
    svc(envelope) {
      const view = new DataView(envelope.buffer, envelope.byteOffset, envelope.byteLength);
      const group = view.getBigUint64(24, true);
      const operation = view.getBigUint64(32, true);
      if (group === 2n && operation === 1n) return HOME_BIG;
      if (group === 7n) {
        const op = Number(operation);
        const a0 = view.getBigUint64(64, true);
        const a1 = view.getBigUint64(72, true);
        const a2 = view.getBigUint64(80, true);
        const a3 = view.getBigUint64(88, true);
        if (op === 1) return allocBits(a0);
        if (op === 2) {
          freeBlocks.push({ block: Number(a0), size: Number(a1) });
          return 0n;
        }
        if (op === 3) return BigInt(openGuest());
        if (op === 4) return BigInt(readIntoGuest(Number(a0), a1, a2, a3));
        if (op === 5) return BigInt(writeFromGuest(Number(a0), a1, a2, a3));
        if (op === 6) return BigInt(closeGuest(Number(a0)));
        if (op === 7) return BigInt(seekGuest(Number(a0), a1, a2));
        if (op === 8) {
          writeU64(window, 128, now);
          return 0n;
        }
        if (op === 9) return BigInt(fstatGuest(Number(a0), HOME_BIG + 131072n));
        if (op === 10) return BigInt(sleepGuest(a0, a1));
        if (op === 11) {
          const task = tasks.find((candidate) => candidate.pid === Number(a0));
          if (task === undefined) return 0n;
          return taskState(task) === 5 ? 0n : 1n;
        }
        return 0n;
      }
      if (group === 1n && operation === 36n) return 0n; /* core() */
      if (group === 1n && operation === 33n) return 0n; /* dwell */
      if (group !== 1n) return 0n;
      if (operation === 16n) {
        const nr = readU64(window, 0);
        const a0 = readU64(window, 448);
        const a1 = readU64(window, 384);
        const a2 = readU64(window, 128);
        const a3 = readU64(window, 640);
        const a4 = readU64(window, 512);
        const a5 = readU64(window, 576);
        return syscall(nr, a0, a1, a2, a3, a4, a5);
      }
      if (operation === 2n) return allocBits(readU64(window, 0));
      if (operation === 3n) {
        const block = Number(readU64(window, 0));
        const size = Number(readU64(window, 64));
        freeBlocks.push({ block, size });
        return 0n;
      }
      if (operation === 4n) return BigInt(statGuest());
      if (operation === 5n) return BigInt(openGuest());
      if (operation === 6n) return BigInt(closeGuest(Number(readU64(window, 128))));
      if (operation === 8n) {
        const fd = Number(readU64(window, 128));
        const count = readU64(window, 256);
        const from = readU64(window, 384);
        const wrote = writeOutput(fd, from, count);
        writeU64(window, 320, wrote);
        return 0n;
      }
      if (operation === 78n) {
        const fd = Number(readU64(window, 128));
        const offset = readU64(window, 192);
        const count = readU64(window, 256);
        const address = readU64(window, 384);
        return BigInt(readIntoGuest(fd, offset, address, count));
      }
      if (operation === 79n) {
        const fd = Number(readU64(window, 128));
        const offset = readU64(window, 192);
        const count = readU64(window, 256);
        const address = readU64(window, 384);
        return BigInt(writeFromGuest(fd, offset, address, count));
      }
      if (operation === 30n) {
        writeU64(window, 128, now);
        return 0n;
      }
      if (operation === 102n) {
        /* 文件系统 watch：本桥不产生 inotify 事件，序列号恒为 0。 */
        writeU64(window, 704, 0);
        return 0n;
      }
      if (operation === 97n || operation === 1n || operation === 28n) return 0n;
      return 0n;
    },
  };

  const runtime = new Runtime.ZbinRuntime({
    platform,
    extraMappings: [
      { kind: "ram", start: HOME_BIG, memory: window, readable: true, writable: true, executable: false, label: "tail:home" },
    ],
  });
  const installed = runtime.loadExecutable(hostBytes, { role: "exec" });
  let outcome = installed.core.runSlice(30_000_000);
  let slices = 0;
  const maxSlices = scenario.maxSlices ?? 6;
  while (outcome.kind !== "halt" && outcome.kind !== "fault" && slices < maxSlices) {
    if (now > START_NOW + (scenario.maxVirtualMs ?? 30000)) break;
    outcome = installed.core.runSlice(30_000_000);
    slices += 1;
  }
  if (outcome.kind === "fault") {
    const detail = outcome.fault ? `: ${outcome.fault.detail ?? outcome.fault.statusName ?? String(outcome.fault)}` : "";
    assert.fail(`tail 宿主执行 fault${detail} ${JSON.stringify(outcome.fault ?? null, (_key, value) => (typeof value === "bigint" ? value.toString(16) : value))}`);
  }
  assert.equal(outcome.kind, "halt", "tail 宿主执行未在预算内停机（可能是跟随死循环）");
  const status = Number(installed.core.getRegister(0));
  return {
    stdout: Buffer.concat(stdoutParts),
    stderr: Buffer.concat(stderrParts),
    status,
  };
}

/* ---------- 5. GNU tail 定位与运行 ---------- */
function locateGnuTail() {
  if (process.platform !== "win32") {
    if (!fs.existsSync("/usr/bin/tail")) return null;
    return { exe: "/usr/bin/tail", bash: fs.existsSync("/bin/bash") ? "/bin/bash" : "/usr/bin/bash" };
  }
  const programRoots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(
    (root) => typeof root === "string" && root.length > 0,
  );
  const candidates = [process.env.GIT_BASH, ...programRoots.map((root) => path.join(root, "Git", "usr", "bin", "bash.exe"))]
    .filter((candidate) => typeof candidate === "string" && fs.existsSync(candidate));
  for (const bash of candidates) {
    const exe = path.join(path.dirname(bash), "tail.exe");
    if (fs.existsSync(exe)) return { exe, bash };
  }
  return null;
}
const gnuTail = locateGnuTail();
const gnuEnv = { ...process.env, LC_ALL: "C", LANG: "C" };
const gnuInfo = (() => {
  if (gnuTail === null) return null;
  const probe = spawnSync(gnuTail.exe, ["--version"], { argv0: "tail", env: gnuEnv, encoding: "utf8", timeout: 10000 });
  const versionText = probe.stdout ?? "";
  if (probe.status !== 0 || !versionText.startsWith("tail (GNU coreutils)")) return null;
  const match = /tail \(GNU coreutils\)\s+(\d+\.\d+(?:\.\d+)?)/.exec(versionText);
  const majorMinor = match ? match[1] : "";
  const diag = spawnSync(gnuTail.exe, ["--s"], { argv0: "tail", env: gnuEnv, encoding: "utf8", timeout: 10000 });
  const newlibStyle = (diag.stderr ?? "").includes("ambiguous option -- s");
  return { ...gnuTail, versionText, majorMinor, newlibStyle };
})();

function runGnu(args, cwd, input) {
  const result = spawnSync(gnuInfo.exe, args, {
    cwd,
    argv0: "tail",
    env: gnuEnv,
    input: input ?? Buffer.alloc(0),
    encoding: null,
    maxBuffer: 128 * 1024 * 1024,
    timeout: 10000,
  });
  assert.ok(result.error === undefined, `GNU tail 运行失败：${String(result.error)}`);
  return {
    stdout: Buffer.from(result.stdout ?? []),
    stderr: Buffer.from(result.stderr ?? []),
    status: result.status,
  };
}

const ASCII_OCTAL = (buffer) => {
  let out = "";
  for (const byte of buffer) out += "\\0" + byte.toString(8).padStart(3, "0");
  return out;
};
const shellQuote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
function gnuShellArg(arg) {
  if (arg.includes("{ZOMBIE}")) return shellQuote(arg.replaceAll("{ZOMBIE}", "99999999"));
  if (!arg.includes("{PID}")) return shellQuote(arg);
  const parts = arg.split("{PID}");
  let out = "";
  for (let index = 0; index < parts.length; index += 1) {
    if (index > 0) out += "$hp";
    if (parts[index].length > 0) out += shellQuote(parts[index]);
  }
  return out;
}
function shellEvent(event) {
  const data = ASCII_OCTAL(Buffer.from(event.data ?? Buffer.alloc(0)));
  const name = shellQuote(event.path);
  if (event.op === "delete") return `/usr/bin/rm -f ${name}`;
  if (event.op === "append") return `printf '%b' ${shellQuote(data)} >> ${name}`;
  if (event.op === "replace" || event.op === "create") {
    const tmp = shellQuote(event.path + ".tailtmp");
    return `printf '%b' ${shellQuote(data)} > ${tmp} && /usr/bin/mv ${tmp} ${name}`;
  }
  if (event.op === "truncate") return `printf '%b' ${shellQuote(data)} > ${name}`;
  throw new Error(`unknown event op ${event.op}`);
}
function runGnuFollow(caseDef, cwd) {
  const args = caseDef.args.map(gnuShellArg);
  let script = "";
  if (caseDef.args.some((arg) => arg.includes("{PID}"))) {
    script += `/usr/bin/sleep ${(caseDef.pidDieAt / 1000).toFixed(3)} & hp=$!\n`;
  }
  const events = [...(caseDef.events ?? [])].sort((left, right) => left.at - right.at);
  if (events.length > 0) {
    const commands = [];
    let previous = 0;
    for (const event of events) {
      const gap = event.at - previous;
      if (gap > 0) commands.push(`/usr/bin/sleep ${(gap / 1000).toFixed(3)}`);
      commands.push(shellEvent(event));
      previous = event.at;
    }
    script += `( ${commands.join("; ")} ) &\n`;
  }
  script += `( exec -a tail /usr/bin/tail ${args.join(" ")} ) & tp=$!\n`;
  script += `wait $tp; exit $?\n`;
  if (process.env.TAIL_DEBUG) fs.writeFileSync(path.join(os.tmpdir(), "tail-gnu-last-script.txt"), script);
  const result = spawnSync(gnuInfo.bash, ["-c", script], {
    cwd,
    env: { ...gnuEnv, PATH: "/usr/bin:/bin:" + (process.env.PATH ?? "") },
    encoding: null,
    maxBuffer: 128 * 1024 * 1024,
    timeout: 15000,
  });
  assert.ok(result.error === undefined, `GNU follow 脚本失败：${String(result.error)}`);
  return {
    stdout: Buffer.from(result.stdout ?? []),
    stderr: Buffer.from(result.stderr ?? []),
    status: result.status,
  };
}

/* ---------- 6. 用例数据 ---------- */
const a = text("1\n2\n3\n4\n5\n");
const b = text("x\ny\n");
const nonl = text("1\n2\n3");
const blank = text("a\n\n\n");
const bin = Buffer.concat([text("a\0b\n"), Buffer.from([0xff, 0x0a]), text("é\n")]);
const nums = text(Array.from({ length: 30 }, (_, i) => String(i + 1) + "\n").join(""));
const bigLen = 1050000;
const big = Buffer.alloc(bigLen);
for (let index = 0; index < bigLen; index += 1) big[index] = 48 + (index % 10);
const longLine = Buffer.concat([Buffer.from("L".repeat(1200000)), text("\nsecond\n")]);
const streamLarge = Buffer.concat([Buffer.from(Array.from({ length: 20000 }, (_, i) => `line-${i}\n`).join("")), Buffer.from("x".repeat(300000)), text("\n")]);
const streamMany = Buffer.concat([
  Buffer.from(Array.from({ length: 9000 }, (_, i) => String(i).padStart(6, "0") + "\n").join("")),
  text("tail\n"),
]);

const baseFiles = { a, b, empty: Buffer.alloc(0), nonl, blank, bin, nums, big, longLine, d: { dir: true } };

const plainCases = [
  { name: "默认末尾十行", args: ["a"] },
  { name: "-n 1", args: ["-n", "1", "a"] },
  { name: "-n2 粘写", args: ["-n2", "a"] },
  { name: "-n 0", args: ["-n", "0", "a"] },
  { name: "-n -2", args: ["-n", "-2", "a"] },
  { name: "-n +1", args: ["-n", "+1", "a"] },
  { name: "-n +2", args: ["-n", "+2", "a"] },
  { name: "-n +0", args: ["-n", "+0", "a"] },
  { name: "-n +6", args: ["-n", "+6", "a"] },
  { name: "-n +99", args: ["-n", "+99", "a"] },
  { name: "-n 999", args: ["-n", "999", "a"] },
  { name: "-n0 提前成功且不报打开错", args: ["-n0", "missing", "a"] },
  { name: "-c0 提前成功且不报打开错", args: ["-c0", "missing", "a"] },
  { name: "-c 1", args: ["-c", "1", "a"] },
  { name: "-c 0", args: ["-c", "0", "a"] },
  { name: "-c -2", args: ["-c", "-2", "a"] },
  { name: "-c +1", args: ["-c", "+1", "a"] },
  { name: "-c +2", args: ["-c", "+2", "a"] },
  { name: "-c +0", args: ["-c", "+0", "a"] },
  { name: "-c +100", args: ["-c", "+100", "a"] },
  { name: "-c 100", args: ["-c", "100", "a"] },
  { name: "末尾无换行 -n1", args: ["-n", "1", "nonl"] },
  { name: "末尾无换行 -n2", args: ["-n", "2", "nonl"] },
  { name: "末尾无换行 -n3", args: ["-n", "3", "nonl"] },
  { name: "末尾无换行 -n4", args: ["-n", "4", "nonl"] },
  { name: "末尾无换行 -n+3", args: ["-n", "+3", "nonl"] },
  { name: "末尾无换行 -n+4", args: ["-n", "+4", "nonl"] },
  { name: "空行 -n1", args: ["-n", "1", "blank"] },
  { name: "空行 -n2", args: ["-n", "2", "blank"] },
  { name: "空行 -n3", args: ["-n", "3", "blank"] },
  { name: "空行 -n+2", args: ["-n", "+2", "blank"] },
  { name: "空文件", args: ["empty"] },
  { name: "空文件 +2", args: ["-n", "+2", "empty"] },
  { name: "空文件 -n0", args: ["-n0", "empty"] },
  { name: "NUL 和宽字符 -z -n2", args: ["-z", "-n", "2", "bin"] },
  { name: "-z -n+2", args: ["-z", "-n", "+2", "bin"] },
  { name: "-z -c2", args: ["-z", "-c", "2", "bin"] },
  { name: "-z -n0", args: ["-z", "-n0", "bin"] },
  { name: "-qv 单文件", args: ["-qv", "a"] },
  { name: "-q -v", args: ["-q", "-v", "a"] },
  { name: "-v -q", args: ["-v", "-q", "a"] },
  { name: "单文件 -v", args: ["-v", "a"] },
  { name: "单文件 -q", args: ["-q", "a"] },
  { name: "多文件", args: ["a", "b"] },
  { name: "多文件 -q", args: ["-q", "a", "b"] },
  { name: "多文件 -v", args: ["-v", "a", "b"] },
  { name: "多文件 -q -v", args: ["-q", "-v", "a", "b"] },
  { name: "多文件 -v -q", args: ["-v", "-q", "a", "b"] },
  { name: "缺少文件", args: ["missing"] },
  { name: "缺少文件后继续", args: ["missing", "b"] },
  { name: "缺少文件 -q", args: ["-q", "missing", "b"] },
  { name: "两个都缺少", args: ["missing", "missing2"] },
  { name: "目录读失败", args: ["d"] },
  { name: "目录读失败后继续", args: ["d", "b"] },
  { name: "目录 -v", args: ["-v", "d"] },
  { name: "-- 结束选项", args: ["--", "a"] },
  { name: "-- 后缺文件", args: ["--", "missing"] },
  { name: "-- 后 -", args: ["--", "-"], stdin: text("s1\ns2\n") },
  { name: "操作数后选项", args: ["a", "-n", "2"] },
  { name: "操作数后旧式无效上下文", args: ["a", "-2"] },
  { name: "操作数后 -v", args: ["a", "b", "-v"] },
  { name: "操作数后 --", args: ["a", "--", "b"] },
  { name: "操作数后 -- 与 -v", args: ["a", "--", "-v"] },
  { name: "长选项 --bytes=2", args: ["--bytes=2", "a"] },
  { name: "长选项 --bytes 2", args: ["--bytes", "2", "a"] },
  { name: "长选项唯一前缀 --byt=2", args: ["--byt=2", "a"] },
  { name: "长选项 --lines=+2", args: ["--lines=+2", "a"] },
  { name: "长选项唯一前缀 --lin=2", args: ["--lin=2", "a"] },
  { name: "长选项 --q", args: ["--q", "a"] },
  { name: "长选项 --sil", args: ["--sil", "a"] },
  { name: "长选项 --verb", args: ["--verb", "a"] },
  { name: "长选项 --vers", args: ["--vers"] },
  { name: "长选项 --b=1", args: ["--b=1", "a"] },
  { name: "长选项 --l=1", args: ["--l=1", "a"] },
  { name: "长选项空格参数", args: ["--bytes", "2", "a"] },
  { name: "长选项未知 --name", args: ["--name", "a"], getopt: true },
  { name: "长选项未知带值", args: ["--unknown=1", "a"], getopt: true },
  { name: "长选项空名歧义", args: ["--=x", "a"], getopt: true },
  { name: "长选项 --n=2 未知", args: ["--n=2", "a"], getopt: true },
  { name: "长选项 --s 歧义", args: ["--s", "a"], getopt: true },
  { name: "长选项 --v 歧义", args: ["--v", "a"], getopt: true },
  { name: "长选项 --ver 歧义", args: ["--ver"], getopt: true },
  { name: "长选项 --quiet 带值", args: ["--quiet=x", "a"], getopt: true },
  { name: "长选项 --help 带值", args: ["--help=x"], getopt: true },
  { name: "长选项 --bytes 缺值", args: ["--bytes"], getopt: true },
  { name: "长选项 --lines 缺值", args: ["--lines"], getopt: true },
  { name: "长选项 --pid 缺值", args: ["--pid"], getopt: true },
  { name: "短选项未知 -h", args: ["-h", "a"], getopt: true },
  { name: "短选项未知 -x", args: ["-x", "a"], getopt: true },
  { name: "短选项粘连未知 -qx", args: ["-qx", "a"], getopt: true },
  { name: "短选项缺值 -n", args: ["-n"], getopt: true },
  { name: "短选项缺值 -c", args: ["-c"], getopt: true },
  { name: "短选项缺值 -s", args: ["-s"], getopt: true },
  { name: "短选项参数是 --", args: ["-n", "--", "a"] },
  { name: "短选项参数是 -", args: ["-n", "-", "a"] },
  { name: "短选项参数 -+2", args: ["-n", "-+2", "a"] },
  { name: "短选项参数 --1", args: ["-c", "--1", "a"] },
  { name: "-n2 -c3 后者生效", args: ["-n2", "-c3", "a"] },
  { name: "-n2c3 粘连非法", args: ["-n2c3", "a"] },
  { name: "-cn 值 n", args: ["-cn", "a"] },
  { name: "-c-2 粘写", args: ["-c-2", "a"] },
  { name: "-c+2 粘写", args: ["-c+2", "a"] },
  { name: "-n+2 粘写", args: ["-n+2", "a"] },
  { name: "-n-2 粘写", args: ["-n-2", "a"] },
  { name: "旧式 -2", args: ["-2", "a"] },
  { name: "旧式 +2", args: ["+2", "a"] },
  { name: "旧式 -0", args: ["-0", "a"] },
  { name: "旧式 +0", args: ["+0", "a"] },
  { name: "旧式 -2 多文件无效", args: ["-2", "a", "b"] },
  { name: "旧式 -1 -v 无效", args: ["-1", "-v", "a"] },
  { name: "旧式 -v -1 无效", args: ["-v", "-1", "a"] },
  { name: "旧式 -1 --", args: ["-1", "--", "a"] },
  { name: "旧式 -2 -- a", args: ["-2", "--", "a"] },
  { name: "旧式 -2 -- 多文件无效", args: ["-2", "--", "a", "b"] },
  { name: "旧式 -2x 无效", args: ["-2x", "a"] },
  { name: "旧式 -1b", args: ["-1b", "big"] },
  { name: "旧式 -1c", args: ["-1c", "a"] },
  { name: "旧式 -1l", args: ["-1l", "a"] },
  { name: "旧式 -5b", args: ["-5b", "a"] },
  { name: "旧式 -5c", args: ["-5c", "a"] },
  { name: "旧式 -5l", args: ["-5l", "a"] },
  { name: "旧式 +1c", args: ["+1c", "big"] },
  { name: "旧式 +1l", args: ["+1l", "a"] },
  { name: "旧式 -2 --", args: ["-2", "--"], stdin: Buffer.alloc(0) },
  { name: "+1 多文件被当文件名", args: ["+1", "a", "b"] },
  { name: "后缀 1b", args: ["-c", "1b", "big"] },
  { name: "后缀 1k", args: ["-c", "1k", "big"] },
  { name: "后缀 1K", args: ["-c", "1K", "big"] },
  { name: "后缀 1KiB", args: ["-c", "1KiB", "big"] },
  { name: "后缀 1kB", args: ["-c", "1kB", "big"] },
  { name: "后缀 1KB", args: ["-c", "1KB", "big"] },
  { name: "后缀 1KD", args: ["-c", "1KD", "big"] },
  { name: "后缀 1kiB", args: ["-c", "1kiB", "big"] },
  { name: "后缀 1m", args: ["-c", "1m", "big"] },
  { name: "后缀 1M", args: ["-c", "1M", "big"] },
  { name: "后缀 1MB", args: ["-c", "1MB", "big"] },
  { name: "后缀 1MiB", args: ["-c", "1MiB", "big"] },
  { name: "后缀 +1M", args: ["-c", "+1M", "big"] },
  { name: "后缀 +1MB", args: ["-c", "+1MB", "big"] },
  { name: "后缀 +1m", args: ["-c", "+1m", "big"] },
  { name: "后缀 +1MiB", args: ["-c", "+1MiB", "big"] },
  { name: "后缀 仅 K", args: ["-c", "K", "big"] },
  { name: "后缀 仅 b", args: ["-c", "b", "big"] },
  { name: "后缀 1g 非法", args: ["-c", "1g", "a"] },
  { name: "后缀 1t 非法", args: ["-c", "1t", "a"] },
  { name: "后缀 1B 非法", args: ["-c", "1B", "a"] },
  { name: "后缀 1c 非法", args: ["-c", "1c", "a"] },
  { name: "后缀 1l 非法", args: ["-c", "1l", "a"] },
  { name: "后缀 1f 非法", args: ["-c", "1f", "a"] },
  { name: "后缀 1Kib 非法", args: ["-c", "1Kib", "a"] },
  { name: "后缀 1Kb 非法", args: ["-c", "1Kb", "a"] },
  { name: "后缀尾随空格非法", args: ["-c", "1K ", "a"] },
  { name: "小数值非法", args: ["-c", "1.5K", "a"] },
  { name: "数字非法 x", args: ["-c", "x", "a"] },
  { name: "数字非法 +", args: ["-c", "+", "a"] },
  { name: "数字非法 -", args: ["-c", "-", "a"] },
  { name: "数字非法 --1", args: ["-c", "--1", "a"] },
  { name: "数字非法 +K", args: ["-c", "+K", "a"] },
  { name: "数字空", args: ["-c", "", "a"] },
  { name: "数字 0b", args: ["-c", "0b", "a"] },
  { name: "数字 00", args: ["-c", "00", "a"] },
  { name: "数字 0002", args: ["-c", "0002", "a"] },
  { name: "数字 9223372036854775808", args: ["-c", "9223372036854775808", "a"] },
  { name: "数字 UINTMAX", args: ["-c", "18446744073709551615", "a"] },
  { name: "数字 UINTMAX+1 溢出", args: ["-c", "18446744073709551616", "a"] },
  { name: "后缀 1Z 溢出", args: ["-c", "1Z", "a"] },
  { name: "后缀 1Y 溢出", args: ["-c", "1Y", "a"] },
  { name: "行数 UINTMAX", args: ["-n", "18446744073709551615", "a"] },
  { name: "行数溢出", args: ["-n", "18446744073709551616", "a"] },
  { name: "行后缀 1K", args: ["-n", "1K", "a"] },
  { name: "行后缀 1b", args: ["-n", "1b", "a"] },
  { name: "-s 0", args: ["-s", "0", "a"] },
  { name: "-s .5", args: ["-s", ".5", "a"] },
  { name: "-s 前导空格", args: ["-s", " 1", "a"] },
  { name: "-s 尾随空格非法", args: ["-s", "1 ", "a"] },
  { name: "-s 1e2", args: ["-s", "1e2", "a"] },
  { name: "-s 0x10", args: ["-s", "0x10", "a"] },
  { name: "-s 0x1p3", args: ["-s", "0x1p3", "a"] },
  { name: "-s inf", args: ["-s", "inf", "a"] },
  { name: "-s -1", args: ["-s", "-1", "a"] },
  { name: "-s nan", args: ["-s", "nan", "a"] },
  { name: "-s 1e999", args: ["-s", "1e999", "a"] },
  { name: "-s 空", args: ["-s", "", "a"] },
  { name: "-s 负数零", args: ["-s", "-0", "a"] },
  { name: "-s 1e-2", args: ["-s", "1e-2", "a"] },
  { name: "-s .", args: ["-s", ".", "a"] },
  { name: "-s 0x", args: ["-s", "0x", "a"] },
  { name: "-s infinityx", args: ["-s", "infinityx", "a"] },
  { name: "--sleep-interval=.5", args: ["--sleep-interval=.5", "a"] },
  { name: "--sleep-interval 缺值", args: ["--sleep-interval", "a"] },
  { name: "--max-unchanged-stats=+2", args: ["--max-unchanged-stats=+2", "a"] },
  { name: "--max-unchanged-stats 空格", args: ["--max-unchanged-stats= 2", "a"] },
  { name: "--max-unchanged-stats 尾随空格非法", args: ["--max-unchanged-stats=2 ", "a"] },
  { name: "--max-unchanged-stats=-1", args: ["--max-unchanged-stats=-1", "a"] },
  { name: "--max-unchanged-stats=x", args: ["--max-unchanged-stats=x", "a"] },
  { name: "--max-unchanged-stats 空", args: ["--max-unchanged-stats=", "a"] },
  { name: "--max-unchanged-stats UINTMAX", args: ["--max-unchanged-stats=18446744073709551615", "a"] },
  { name: "--max-unchanged-stats 溢出", args: ["--max-unchanged-stats=18446744073709551616", "a"] },
  { name: "--max-unchanged-stats 缺值", args: ["--max-unchanged-stats"] },
  { name: "--pid=0", args: ["--pid=0", "a"] },
  { name: "--pid=+5", args: ["--pid=+5", "a"] },
  { name: "--pid= 5", args: ["--pid= 5", "a"] },
  { name: "--pid=5 尾随空格非法", args: ["--pid=5 ", "a"] },
  { name: "--pid=-1", args: ["--pid=-1", "a"] },
  { name: "--pid=-0", args: ["--pid=-0", "a"] },
  { name: "--pid=x", args: ["--pid=x", "a"] },
  { name: "--pid= 空", args: ["--pid=", "a"] },
  { name: "--pid=2147483647", args: ["--pid=2147483647", "a"] },
  { name: "--pid=2147483648 溢出", args: ["--pid=2147483648", "a"] },
  { name: "--pid=巨大", args: ["--pid=999999999999999999999", "a"] },
  { name: "--pid 缺值", args: ["--pid"] },
  { name: "--retry 警告", args: ["--retry", "a"] },
  { name: "--retry 与 --pid 警告顺序", args: ["--retry", "--pid=3", "a"] },
  { name: "--pid 与 --retry 警告顺序", args: ["--pid=3", "--retry", "a"] },
  { name: "--retry -n0 早退", args: ["-n0", "--retry", "missing", "a"] },
  { name: "--pid -n0 早退", args: ["-n0", "--pid=5", "a"] },
  { name: "--follow 非法参数", args: ["--follow=bad", "a"] },
  { name: "--follow 空参数歧义", args: ["--follow=", "a"] },
  { name: "--follow 大写非法", args: ["--follow=NAME", "a"] },
  { name: "--follow 描述符缺文件", args: ["--follow=descriptor", "-s", "0.05", "missing"], follow: true },
  { name: "--follow 可选参数不吞下一项", args: ["--follow", "-s", "0.05", "missing"], follow: true },
  { name: "stdin 默认", args: [], stdin: text("s1\ns2\n") },
  { name: "stdin 单个 -", args: ["-"], stdin: text("s1\ns2\n") },
  { name: "stdin 在前", args: ["-", "a"], stdin: text("s1\ns2\n") },
  { name: "stdin 在后", args: ["a", "-"], stdin: text("s1\ns2\n") },
  { name: "stdin 两次共用", args: ["-", "-"], stdin: text("s1\ns2\n") },
  { name: "stdin -v", args: ["-v"], stdin: text("a\nb\n") },
  { name: "stdin -v -q", args: ["-v", "-q"], stdin: text("a\nb\n") },
  { name: "缺少文件与 stdin", args: ["missing", "-"], stdin: text("s\n") },
  { name: "长行 1.2MB 文件", args: ["-n", "1", "longLine"], files: { longLine } },
  { name: "长行 1.2MB stdin", args: ["-n", "1"], stdin: longLine },
  { name: "大文件末尾", args: ["-n", "2", "big"], files: { big } },
  { name: "大文件字节 +", args: ["-c", "+1000000", "big"], files: { big } },
  { name: "大 stream 末尾行", args: ["-n", "3"], stdin: streamLarge },
  { name: "大 stream 字节", args: ["-c", "400000"], stdin: streamLarge },
  { name: "大 stream +N 字节", args: ["-c", "+300000"], stdin: streamLarge },
  { name: "5000 行 stream", args: ["-n", "5000"], stdin: streamMany },
  { name: "5000 行 stream +N", args: ["-n", "+1000"], stdin: streamMany },
  { name: "-z 二进制末尾", args: ["-z", "-n", "2"], stdin: bin },
  { name: "-c 二进制", args: ["-c", "4"], stdin: bin },
  { name: "-c +3 二进制", args: ["-c", "+3"], stdin: bin },
];

/* 宿主初始文件集按用例覆盖；默认给常用文件。 */
for (const testCase of plainCases) {
  if (!testCase.files) testCase.files = baseFiles;
}

/* follow 用例：事件 at 为毫秒，pidDieAt 用于虚拟任务表与 GNU sleep helper。 */
const followCases = [
  {
    name: "follow 追加",
    args: ["-f", "-s", "0.05", "--pid={PID}", "f"],
    files: { f: text("a\n") },
    events: [
      { at: 250, op: "append", path: "f", data: text("b\n") },
      { at: 550, op: "append", path: "f", data: text("c\n") },
    ],
    pidDieAt: 1200,
  },
  {
    name: "follow -n0 追加",
    args: ["-f", "-n0", "-s", "0.05", "--pid={PID}", "f"],
    files: { f: text("a\n") },
    events: [{ at: 250, op: "append", path: "f", data: text("b\n") }],
    pidDieAt: 1000,
  },
  {
    name: "follow 多文件标题切换",
    args: ["-f", "-s", "0.05", "--pid={PID}", "a", "b"],
    files: { a: text("a1\n"), b: text("b1\n") },
    events: [
      { at: 250, op: "append", path: "b", data: text("b2\n") },
      { at: 550, op: "append", path: "a", data: text("a2\n") },
      { at: 850, op: "append", path: "b", data: text("b3\n") },
    ],
    pidDieAt: 1400,
  },
  {
    name: "follow 多文件 -v",
    args: ["-v", "-f", "-s", "0.05", "--pid={PID}", "a", "b"],
    files: { a: text("a1\n"), b: text("b1\n") },
    events: [
      { at: 250, op: "append", path: "b", data: text("b2\n") },
      { at: 550, op: "append", path: "a", data: text("a2\n") },
    ],
    pidDieAt: 1200,
  },
  {
    name: "follow 多文件 -q",
    args: ["-q", "-f", "-s", "0.05", "--pid={PID}", "a", "b"],
    files: { a: text("a1\n"), b: text("b1\n") },
    events: [
      { at: 250, op: "append", path: "b", data: text("b2\n") },
      { at: 550, op: "append", path: "a", data: text("a2\n") },
    ],
    pidDieAt: 1200,
  },
  {
    name: "follow 截断",
    args: ["-f", "-s", "0.05", "--pid={PID}", "f"],
    files: { f: text("a\nb\n") },
    events: [{ at: 250, op: "truncate", path: "f", data: text("c\n") }],
    pidDieAt: 1100,
  },
  {
    name: "follow 截断为空再追加",
    args: ["-f", "-s", "0.05", "--pid={PID}", "f"],
    files: { f: text("a\nb\n") },
    events: [
      { at: 250, op: "truncate", path: "f", data: Buffer.alloc(0) },
      { at: 500, op: "append", path: "f", data: text("c\n") },
    ],
    pidDieAt: 1300,
  },
  {
    name: "follow 截断后变长启发式",
    args: ["-f", "-s", "0.05", "--pid={PID}", "f"],
    files: { f: text("a\nb\n") },
    events: [
      { at: 250, op: "truncate", path: "f", data: text("XYZ") },
      { at: 500, op: "append", path: "f", data: text("q\n") },
    ],
    pidDieAt: 1300,
  },
  {
    name: "follow=name 替换 max=1",
    args: ["--follow=name", "--max-unchanged-stats=1", "-s", "0.05", "--pid={PID}", "f"],
    files: { f: text("a\n") },
    events: [{ at: 250, op: "replace", path: "f", data: text("b\n") }],
    pidDieAt: 1300,
  },
  {
    name: "follow=name 替换默认 max",
    args: ["--follow=name", "-s", "0.05", "--pid={PID}", "f"],
    files: { f: text("a\n") },
    events: [{ at: 250, op: "replace", path: "f", data: text("b\n") }],
    pidDieAt: 1800,
  },
  {
    name: "follow=name 前缀缩写替换",
    args: ["--fol=name", "--max-unchanged-stats=1", "-s", "0.05", "--pid={PID}", "f"],
    files: { f: text("a\n") },
    events: [{ at: 250, op: "replace", path: "f", data: text("b\n") }],
    pidDieAt: 1300,
  },
  {
    name: "follow 描述符替换后仍跟旧文件",
    args: ["-f", "-s", "0.05", "--pid={PID}", "f"],
    files: { f: text("a\n") },
    events: [
      { at: 250, op: "replace", path: "f", data: text("b\n") },
      { at: 550, op: "append", path: "f", data: text("c\n") },
    ],
    pidDieAt: 1300,
  },
  {
    name: "follow -F 删除后重建",
    args: ["-F", "-s", "0.05", "--pid={PID}", "f"],
    files: { f: text("a\n") },
    events: [
      { at: 250, op: "delete", path: "f" },
      { at: 550, op: "create", path: "f", data: text("b\n") },
    ],
    pidDieAt: 1600,
  },
  {
    name: "follow=name 删除后无 retry 退出",
    args: ["--follow=name", "--max-unchanged-stats=1", "-s", "0.05", "--pid={PID}", "f"],
    files: { f: text("a\n") },
    events: [
      { at: 250, op: "delete", path: "f" },
      { at: 550, op: "create", path: "f", data: text("b\n") },
    ],
    pidDieAt: 1600,
  },
  {
    name: "follow=name --retry 删除后重建",
    args: ["--follow=name", "--retry", "--max-unchanged-stats=1", "-s", "0.05", "--pid={PID}", "f"],
    files: { f: text("a\n") },
    events: [
      { at: 250, op: "delete", path: "f" },
      { at: 550, op: "create", path: "f", data: text("b\n") },
    ],
    pidDieAt: 1600,
  },
  {
    name: "follow 描述符删除后不跟新文件",
    args: ["-f", "-s", "0.05", "--pid={PID}", "f"],
    files: { f: text("a\n") },
    events: [
      { at: 250, op: "delete", path: "f" },
      { at: 550, op: "create", path: "f", data: text("b\n") },
    ],
    pidDieAt: 1300,
  },
  {
    name: "follow -F 缺文件后创建",
    args: ["-F", "-s", "0.05", "--pid={PID}", "f"],
    files: {},
    events: [{ at: 300, op: "create", path: "f", data: text("b\n") }],
    pidDieAt: 1300,
  },
  {
    name: "follow=name --retry 缺文件后创建",
    args: ["--follow=name", "--retry", "-s", "0.05", "--pid={PID}", "f"],
    files: {},
    events: [{ at: 300, op: "create", path: "f", data: text("b\n") }],
    pidDieAt: 1300,
  },
  {
    name: "follow --retry 缺文件重试到 pid 死亡",
    args: ["-f", "--retry", "-s", "0.05", "--pid={PID}", "f"],
    files: {},
    events: [],
    pidDieAt: 900,
  },
  {
    name: "follow -f 缺文件",
    args: ["-f", "-s", "0.05", "f"],
    files: {},
    events: [],
  },
  {
    name: "follow=name 缺文件无 retry",
    args: ["--follow=name", "-s", "0.05", "f"],
    files: {},
    events: [],
  },
  {
    name: "follow 目录",
    args: ["-f", "-s", "0.05", "d"],
    files: { d: { dir: true } },
    events: [],
  },
  {
    name: "follow --pid 死亡后退出",
    args: ["-f", "-s", "0.05", "--pid={PID}", "f"],
    files: { f: text("a\n") },
    events: [{ at: 200, op: "append", path: "f", data: text("b\n") }],
    pidDieAt: 600,
  },
  {
    name: "follow --pid 起始即不存在",
    args: ["-f", "--pid=99999999", "-s", "0.05", "f"],
    files: { f: text("a\n") },
    events: [{ at: 200, op: "append", path: "f", data: text("b\n") }],
  },
  {
    name: "follow --pid 任务表僵尸视为不存活",
    args: ["-f", "--pid={ZOMBIE}", "-s", "0.05", "f"],
    files: { f: text("a\n") },
    events: [{ at: 200, op: "append", path: "f", data: text("b\n") }],
    virtualZombie: 4242,
    zombieTask: true,
  },
  {
    name: "follow=name 删除后无 retry 退出码",
    args: ["--follow=name", "--max-unchanged-stats=1", "-s", "0.05", "--pid={PID}", "f"],
    files: { f: text("a\n") },
    events: [{ at: 250, op: "delete", path: "f" }],
    pidDieAt: 1500,
  },
  {
    name: "follow stdin 管道被忽略",
    args: ["-f", "-s", "0.05"],
    files: {},
    stdin: text("a\n"),
    events: [],
  },
  {
    name: "-F - 不能按名跟随",
    args: ["-F", "-"],
    files: {},
    stdin: text("a\n"),
    events: [],
  },
  {
    name: "follow 描述符 --retry 警告",
    args: ["-f", "--retry", "-s", "0.05", "--pid={PID}", "f"],
    files: { f: text("a\n") },
    events: [{ at: 250, op: "append", path: "f", data: text("b\n") }],
    pidDieAt: 1100,
  },
  {
    name: "-F --retry 无警告",
    args: ["-F", "--retry", "-s", "0.05", "--pid={PID}", "f"],
    files: { f: text("a\n") },
    events: [{ at: 250, op: "append", path: "f", data: text("b\n") }],
    pidDieAt: 1100,
  },
  {
    name: "follow=descriptor 缺文件无 retry",
    args: ["--follow=descriptor", "-s", "0.05", "f"],
    files: {},
    events: [],
  },
];

for (const testCase of followCases) testCase.follow = true;

/* 默认跑一组可重复的精选语料；TAIL_GNU_FULL=1 才展开上面的完整清单。 */
const minimalPlainNames = new Set([
  "默认末尾十行", "-n 1", "-n 0", "-n +2", "-n0 提前成功且不报打开错", "-c 1", "-c +2",
  "-c 0", "末尾无换行 -n2", "空行 -n2", "空文件", "NUL 和宽字符 -z -n2", "-qv 单文件",
  "多文件", "缺少文件后继续", "目录读失败后继续", "长选项 --bytes=2", "长选项 --s 歧义",
  "短选项未知 -h", "旧式 -2", "旧式 -2 多文件无效", "后缀 1KiB", "后缀 1kB",
  "数字 UINTMAX+1 溢出", "后缀 1Z 溢出", "-s 1e999", "--pid=+5", "--retry 警告",
  "--follow 非法参数", "stdin 默认", "stdin 两次共用", "长行 1.2MB 文件",
  "长行 1.2MB stdin", "大文件字节 +", "-c 二进制", "--follow 描述符缺文件",
  "--follow 可选参数不吞下一项",
]);
const minimalFollowNames = new Set([
  "follow 追加", "follow 多文件标题切换", "follow 截断", "follow --pid 死亡后退出",
]);
const runPlainCases = process.env.TAIL_GNU_FULL === "1"
  ? plainCases
  : plainCases.filter((testCase) => minimalPlainNames.has(testCase.name));
const runFollowCases = process.env.TAIL_GNU_FULL === "1"
  ? followCases
  : followCases.filter((testCase) => minimalFollowNames.has(testCase.name));
const helpCases = ["--help", "--version"];

/* ---------- 7. 运行与比较 ---------- */
let summary;
if (gnuInfo === null) {
  const smoke = runHost(["a"], { files: { a } });
  assert.equal(smoke.status, 0);
  assert.equal(smoke.stdout.toString("hex"), "310a320a330a340a350a");
  assert.equal(smoke.stderr.length, 0);
  summary = `tail-gnu: Plan 编译与宿主执行通过；未找到 GNU tail 8.32，跳过 ${runPlainCases.length + runFollowCases.length + helpCases.length} 个对照用例`;
} else {
  let checked = 0;
  const failures = [];
  const compare = (label, actual, expected, options = {}) => {
    try {
      assert.equal(
        actual.status,
        expected.status,
        `${label} 退出码不同：${actual.status} != ${expected.status}；stdout=${JSON.stringify(actual.stdout.toString())} 期望stdout=${JSON.stringify(expected.stdout.toString())}；stderr=${JSON.stringify(actual.stderr.toString())} 期望stderr=${JSON.stringify(expected.stderr.toString())}`,
      );
      assert.deepEqual(
        actual.stdout,
        expected.stdout,
        `${label} stdout 不同：\n实际 ${actual.stdout.toString("hex")}\n期望 ${expected.stdout.toString("hex")}`,
      );
      if (options.relaxStderr === true) {
        assert.ok(
          actual.stderr.length > 0 && expected.stderr.length > 0,
          `${label} 两边都应输出诊断：actual=${JSON.stringify(actual.stderr.toString())} expected=${JSON.stringify(expected.stderr.toString())}`,
        );
      } else {
        assert.deepEqual(
          actual.stderr,
          expected.stderr,
          `${label} stderr 不同：\n实际 ${JSON.stringify(actual.stderr.toString())}\n期望 ${JSON.stringify(expected.stderr.toString())}`,
        );
      }
      checked += 1;
    } catch (error) {
      failures.push(String(error?.message ?? error));
    }
  };

  for (const testCase of [...runPlainCases, ...runFollowCases]) {
    if (process.env.TAIL_GNU_ONLY && !testCase.name.includes(process.env.TAIL_GNU_ONLY)) continue;
    if (process.env.TAIL_PROGRESS) process.stderr.write(`CASE ${testCase.name}\n`);
    const dir = fs.mkdtempSync(path.join(work, "case-"));
    const files = testCase.files ?? {};
    for (const [name, value] of Object.entries(files)) {
      const full = path.join(dir, name);
      if (value && typeof value === "object" && value.dir === true) fs.mkdirSync(full, { recursive: true });
      else fs.writeFileSync(full, value ?? Buffer.alloc(0));
    }
    const guestScenario = {
      files,
      stdin: testCase.stdin,
      events: testCase.events,
      pidDieAt: testCase.pidDieAt,
      virtualZombie: testCase.virtualZombie,
      tasks: testCase.zombieTask
        ? [{ pid: testCase.virtualZombie ?? 4242, dieAt: 0 }]
        : testCase.args.some((arg) => arg.includes("{PID}"))
          ? [{ pid: 7, dieAt: testCase.pidDieAt ?? 1000 }]
          : [],
      maxVirtualMs: testCase.maxVirtualMs ?? 30000,
    };
    const actual = runHost(testCase.args, guestScenario);
    const expected = testCase.follow === true
      ? runGnuFollow(testCase, dir)
      : runGnu(testCase.args, dir, testCase.stdin);
    const relaxStderr =
      (testCase.getopt === true && gnuInfo.newlibStyle === false)
      || (gnuInfo.majorMinor !== "8.32" && testCase.getopt === true);
    compare(`tail ${testCase.args.map((arg) => JSON.stringify(arg)).join(" ")} (${testCase.name})`, actual, expected, { relaxStderr });
    fs.rmSync(dir, { recursive: true, force: true });
  }

  for (const option of helpCases) {
    const dir = fs.mkdtempSync(path.join(work, "help-"));
    const actual = runHost([option], { files: {}, tasks: [] });
    const expected = runGnu([option], dir, Buffer.alloc(0));
    if (gnuInfo.majorMinor === "8.32") {
      compare(`tail ${option}`, actual, expected);
    } else {
      assert.equal(actual.status, expected.status, `tail ${option} 退出码不同`);
      assert.equal(actual.status, 0);
      assert.equal(actual.stderr.length, 0, `tail ${option} stderr 应为空`);
      const out = actual.stdout.toString("utf8");
      if (option === "--help") {
        for (const needle of ["Usage: tail", "--bytes", "--follow", "--max-unchanged-stats", "--pid", "--retry", "--sleep-interval", "--zero-terminated"]) {
          assert.ok(out.includes(needle), `tail --help 缺少 ${needle}`);
        }
      } else {
        assert.match(out, /^tail \(GNU coreutils\) /);
      }
      checked += 1;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }

  if (failures.length > 0) {
    fs.rmSync(work, { recursive: true, force: true });
    throw new Error(`tail-gnu: ${failures.length} 个用例失败：\n` + failures.slice(0, 20).join("\n\n"));
  }
  summary = `tail-gnu: Plan 编译、宿主执行与 ${checked} 个 GNU ${gnuInfo.majorMinor} 对照用例通过` +
    (gnuInfo.newlibStyle ? "" : "（GNU getopt 文案非 newlib 风格，诊断用例只核对状态与存在）");
}

fs.rmSync(work, { recursive: true, force: true });
console.log(summary);
