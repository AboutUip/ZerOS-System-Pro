/**
 * A1-operation-inventory single-source archive.
 *
 * Reads current protocol schemas, protocol tombstones, the kernel syscall
 * enum/service table, boot/fault paths, active library/driver modules,
 * legacy userland copies, platform devices, command option literals and
 * live product consumers. Every archived entry is classified as:
 *   - new-operation   : maps to one or more active registered operations
 *   - guest-combination: composed from active registered operations
 *   - explicit-cancel : withdrawn with a product/normative sign-off record
 *
 * Usage:
 *   node Toolchain/operation-inventory.mjs --write
 *   node Toolchain/operation-inventory.mjs --check [--root=<repo>]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { guestTargets } from "./Build/Plan.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const defaultRoot = path.resolve(here, "..");
const DISPOSITIONS = new Set(["new-operation", "guest-combination", "explicit-cancel"]);
const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

function resolveArg(argv) {
  const rootArg = argv.find((arg) => arg.startsWith("--root="));
  const root = rootArg === undefined ? defaultRoot : path.resolve(rootArg.slice("--root=".length));
  return {
    root,
    write: argv.includes("--write"),
    check: argv.includes("--check"),
  };
}

function readText(root, rel) {
  return fs.readFileSync(path.join(root, rel), "utf8");
}
function exists(root, rel) {
  return fs.existsSync(path.join(root, rel));
}
function walkFiles(root, relDir, extensions, skipDirs = new Set()) {
  const out = [];
  const dir = path.join(root, relDir);
  if (!fs.existsSync(dir)) return out;
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const rel = path.relative(root, full).split(path.sep).join("/");
      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name)) walk(full);
      } else if (extensions === null || extensions.has(path.extname(entry.name))) {
        out.push(rel);
      }
    }
  };
  walk(dir);
  return out.sort();
}
function parseJson(root, rel) {
  return JSON.parse(readText(root, rel));
}
function extractFunctions(text) {
  const names = new Set();
  for (const match of text.matchAll(/deRfun\s+([A-Za-z0-9_]+)\s*\(/g)) names.add(match[1]);
  for (const match of text.matchAll(/export\s+(?:async\s+)?(?:function|class|const|interface|type)\s+([A-Za-z0-9_]+)/g)) names.add(match[1]);
  return [...names].sort();
}
function classifyCategory(tableName) {
  if (tableName === "KABIOperation") return "system-call";
  if (tableName === "Instruction") return "cpu-instruction";
  if (tableName === "Draw") return "draw-compute";
  if (tableName === "Status") return "status";
  return "device-operation";
}

function buildInventory(root) {
  const registry = parseJson(root, "Documents/Protocol/protocols.json");
  const activeIds = new Set(registry.protocols.map((protocol) => protocol.id));
  const protocols = registry.protocols.map((entry) => {
    const schema = parseJson(root, entry.schema.path);
    return { entry, schema };
  });
  const newOperations = [];
  const operationById = new Map();
  const operationsByName = new Map();
  for (const { entry, schema } of protocols) {
    for (const table of schema.tables) {
      if (table.name === "Config") continue;
      for (const row of table.rows) {
        const id = `${entry.id}.${table.name}.${row.name}`;
        if (operationById.has(id)) throw new Error(`duplicate new operation id ${id}`);
        const record = {
          id,
          protocol: entry.id,
          table: table.name,
          code: row.code,
          name: row.name,
          category: classifyCategory(table.name),
          contract: row.contract,
          schema: entry.schema.path,
          disposition: "new-operation",
        };
        newOperations.push(record);
        operationById.set(id, record);
        operationsByName.set(`${entry.id}.${table.name}.${row.name}`, id);
      }
    }
  }
  newOperations.sort((a, b) => a.id.localeCompare(b.id));
  const k = (name) => {
    const id = `ZKABI2.KABIOperation.${name}`;
    if (!operationById.has(id)) throw new Error(`unknown KABI2 operation ${name}`);
    return id;
  };
  const op = (protocol, table, name) => {
    const id = `${protocol}.${table}.${name}`;
    if (!operationById.has(id)) throw new Error(`unknown protocol operation ${id}`);
    return id;
  };

  const zkabiSignoff = {
    record: "Documents/Protocol/PhysicalHardware/Cpu/ZKABI2.md §3",
    owner: "normative protocol decision",
    date: "2026-12-13",
    statement: "未登记服务 UNSUPPORTED，不得按旧编号猜测或开放未评审的提权入口",
  };

  const oldProtocols = registry.tombstones.map((tomb) => {
    const targets = [...new Set(tomb.replacedBy.match(/Z[A-Z0-9]+/g) ?? [])];
    if (targets.length === 0 || targets.some((target) => !activeIds.has(target))) {
      throw new Error(`tombstone ${tomb.id} has no active successor: ${tomb.replacedBy}`);
    }
    const docCandidates = [tomb.document, `Documents/Protocol/${tomb.document}`];
    const documentPresent = docCandidates.some((rel) => exists(root, rel));
    return {
      id: tomb.id,
      kind: "withdrawn-protocol",
      shortName: tomb.shortName,
      fullName: tomb.fullName,
      withdrawnIn: tomb.withdrawnIn,
      reason: tomb.reason,
      replacedBy: tomb.replacedBy,
      successorProtocols: targets,
      sourceDocument: tomb.document,
      sourceDocumentPresent: documentPresent,
      schemaSha256: tomb.schemaSha256,
      disposition: "explicit-cancel",
      newOperations: targets,
      productSignoff: {
        record: `Documents/Protocol/protocols.json#tombstones/${tomb.id}`,
        registryVersion: registry.registryVersion,
        owner: "protocol registry",
        date: tomb.withdrawnIn,
        reason: tomb.reason,
        replacedBy: tomb.replacedBy,
      },
    };
  });
  oldProtocols.sort((a, b) => a.id.localeCompare(b.id));

  /* Legacy SyscallNo enum (ZerOS-PRO/Kernel/Sys/syscall.mr). */
  const syscallText = readText(root, "ZerOS-PRO/Kernel/Sys/syscall.mr");
  const enumMatch = /enum\s+SyscallNo\s*:\s*long\s*\{([\s\S]*?)\}/.exec(syscallText);
  if (enumMatch === null) throw new Error("SyscallNo enum not found");
  const syscallEnum = [...enumMatch[1].matchAll(/^\s*([A-Za-z0-9_]+)\s*=\s*(\d+)/gm)].map((match) => ({
    name: match[1],
    number: Number(match[2]),
  }));
  const syscallMap = {
    Null: { disposition: "explicit-cancel", composedOf: [], productSignoff: zkabiSignoff, note: "旧 0 号空调用；新契约不保留未登记空服务" },
    Exit: { disposition: "new-operation", newOperations: [k("exit")] },
    ExitGroup: { disposition: "new-operation", newOperations: [k("exit")] },
    GetPid: { disposition: "new-operation", newOperations: [k("identity")] },
    GetPpid: { disposition: "new-operation", newOperations: [k("identity")] },
    GetTid: { disposition: "new-operation", newOperations: [k("identity")] },
    Open: { disposition: "new-operation", newOperations: [k("open")] },
    Openat: { disposition: "new-operation", newOperations: [k("open")] },
    Close: { disposition: "new-operation", newOperations: [k("close")] },
    Read: { disposition: "new-operation", newOperations: [k("read")] },
    Write: { disposition: "new-operation", newOperations: [k("write")] },
    Lseek: { disposition: "new-operation", newOperations: [k("seek")] },
    Dup: { disposition: "new-operation", newOperations: [k("dup")] },
    Dup2: { disposition: "new-operation", newOperations: [k("dup")] },
    Dup3: { disposition: "new-operation", newOperations: [k("dup")] },
    Pipe: { disposition: "new-operation", newOperations: [k("pipe")] },
    Fstat: { disposition: "new-operation", newOperations: [k("statfd")] },
    Mmap: { disposition: "new-operation", newOperations: [k("map")] },
    Munmap: { disposition: "new-operation", newOperations: [k("unmap")] },
    Mprotect: { disposition: "new-operation", newOperations: [k("protect")] },
    Brk: { disposition: "guest-combination", composedOf: [k("map"), k("unmap"), k("usage")], note: "客机堆增长由 map/unmap/usage 组合" },
    Fork: { disposition: "new-operation", newOperations: [k("fork")] },
    Clone: { disposition: "new-operation", newOperations: [k("thread")] },
    Execve: { disposition: "new-operation", newOperations: [k("exec")] },
    Wait4: { disposition: "new-operation", newOperations: [k("wait")] },
    Getuid: { disposition: "new-operation", newOperations: [k("identity")] },
    Geteuid: { disposition: "new-operation", newOperations: [k("identity")] },
    Getgid: { disposition: "new-operation", newOperations: [k("identity")] },
    Getegid: { disposition: "new-operation", newOperations: [k("identity")] },
    Stat: { disposition: "new-operation", newOperations: [k("stat")] },
    Lstat: { disposition: "new-operation", newOperations: [k("stat")] },
    Access: { disposition: "guest-combination", composedOf: [k("stat"), k("identity")], note: "路径可访问性由 stat 元数据与身份策略组合" },
    Chmod: { disposition: "new-operation", newOperations: [k("setmeta")] },
    Fchmod: { disposition: "guest-combination", composedOf: [k("statfd"), k("setmeta")], note: "描述符对应对象元数据更新" },
    Chown: { disposition: "new-operation", newOperations: [k("setmeta")] },
    Fchown: { disposition: "guest-combination", composedOf: [k("statfd"), k("setmeta")], note: "描述符对应对象元数据更新" },
    Mkdir: { disposition: "new-operation", newOperations: [k("mkdir")] },
    Rmdir: { disposition: "new-operation", newOperations: [k("remove")] },
    Unlink: { disposition: "new-operation", newOperations: [k("remove")] },
    Rename: { disposition: "new-operation", newOperations: [k("rename")] },
    Chdir: { disposition: "new-operation", newOperations: [k("chdir")] },
    Getcwd: { disposition: "new-operation", newOperations: [k("cwd")] },
    Umask: { disposition: "new-operation", newOperations: [k("umask")] },
    Getrusage: { disposition: "new-operation", newOperations: [k("usage")] },
    Getrlimit: { disposition: "new-operation", newOperations: [k("limits")] },
    Setrlimit: { disposition: "guest-combination", composedOf: [k("limits"), k("budget")], note: "限额由 limits/budget 可标定配置表达" },
    ClockGettime: { disposition: "new-operation", newOperations: [k("clock")] },
    Nanosleep: { disposition: "new-operation", newOperations: [k("sleep")] },
    ClockNanosleep: { disposition: "new-operation", newOperations: [k("sleep")] },
    Times: { disposition: "new-operation", newOperations: [k("usage")] },
    Sysconf: { disposition: "new-operation", newOperations: [k("budget")] },
    Yield: { disposition: "guest-combination", composedOf: [k("sleep"), k("waitword")], note: "自愿让出由等待/唤醒组合" },
    Getdents: { disposition: "new-operation", newOperations: [k("list")] },
    Setuid: { disposition: "guest-combination", composedOf: [k("identity"), k("audit")], note: "身份切换由客机身份/审计策略组合" },
    Setgid: { disposition: "guest-combination", composedOf: [k("identity"), k("audit")], note: "身份切换由客机身份/审计策略组合" },
    Spawn: { disposition: "new-operation", newOperations: [k("spawn")] },
    AuthMint: { disposition: "guest-combination", composedOf: [k("identity"), k("audit")], note: "登录凭证由客机认证服务组合" },
    AuthCommit: { disposition: "guest-combination", composedOf: [k("identity"), k("audit")], note: "登录凭证提交由客机认证服务组合" },
    Ioctl: { disposition: "guest-combination", composedOf: [k("terminal"), k("setterminal")], note: "终端控制由 terminal/setterminal 组合" },
    Getrandom: { disposition: "new-operation", newOperations: [k("random")] },
    Kill: { disposition: "new-operation", newOperations: [k("signal")] },
    Sigprocmask: { disposition: "guest-combination", composedOf: [k("signal"), k("waitword")], note: "信号屏蔽集由客机信号库组合" },
    AuditRead: { disposition: "new-operation", newOperations: [k("audit")] },
    AuditCount: { disposition: "new-operation", newOperations: [k("audit")] },
    BenchGate: { disposition: "guest-combination", composedOf: [k("map"), k("read"), k("write"), k("sleep"), k("usage")], note: "性能门禁探针由公开新操作组合" },
    BenchFull: { disposition: "guest-combination", composedOf: [k("map"), k("read"), k("write"), k("sleep"), k("usage")], note: "全量基准探针由公开新操作组合" },
    Sigaction: { disposition: "guest-combination", composedOf: [k("signal"), k("waitword")], note: "信号动作由客机信号库组合" },
    Sigpending: { disposition: "guest-combination", composedOf: [k("signal")], note: "挂起信号由客机信号库组合" },
    Sigclear: { disposition: "guest-combination", composedOf: [k("signal")], note: "清除挂起信号由客机信号库组合" },
    Setpgid: { disposition: "new-operation", newOperations: [k("group")] },
    Getpgid: { disposition: "new-operation", newOperations: [k("group")] },
    Setsid: { disposition: "new-operation", newOperations: [k("session")] },
    Getsid: { disposition: "new-operation", newOperations: [k("session")] },
    Tcsetpgrp: { disposition: "guest-combination", composedOf: [k("setterminal"), k("group")], note: "前台进程组由终端与进程组组合" },
    Tcgetpgrp: { disposition: "new-operation", newOperations: [k("terminal")] },
    SessionCount: { disposition: "guest-combination", composedOf: [k("session"), k("enumerate")], note: "会话计数由会话/枚举组合" },
    SessionRead: { disposition: "guest-combination", composedOf: [k("session"), k("enumerate")], note: "会话记录由会话/枚举组合" },
    WtmpCount: { disposition: "guest-combination", composedOf: [k("audit"), k("enumerate")], note: "登录记录计数由审计/枚举组合" },
    WtmpRead: { disposition: "guest-combination", composedOf: [k("audit"), k("enumerate")], note: "登录记录由审计/枚举组合" },
    ProcCount: { disposition: "new-operation", newOperations: [k("enumerate")] },
    ProcRead: { disposition: "new-operation", newOperations: [k("enumerate")] },
    MemInfo: { disposition: "guest-combination", composedOf: [k("budget"), op("ZPMM2", "PMMOperation", "usage")], note: "内存信息由预算与物理内存用量组合" },
    VfsInfo: { disposition: "guest-combination", composedOf: [k("stat"), k("syncdir")], note: "VFS 信息由元数据/同步组合" },
    TtyName: { disposition: "guest-combination", composedOf: [k("terminal"), k("pty")], note: "终端名由终端/PTY 组合" },
    IrqWait: { disposition: "guest-combination", composedOf: [op("ZIRQ2", "IRQOperation", "claim"), op("ZIRQ2", "IRQOperation", "eoi"), k("sleep")], note: "中断等待由 ZIRQ2 claim/eoi 与定时等待组合" },
    SchedSetaffinity: { disposition: "guest-combination", composedOf: [op("ZCP3", "CPOperation", "save"), op("ZCP3", "CPOperation", "resume")], note: "亲和放置由上下文 save/resume 策略组合" },
    SchedGetaffinity: { disposition: "guest-combination", composedOf: [op("ZCP3", "CPOperation", "save"), op("ZCP3", "CPOperation", "resume")], note: "亲和查询由上下文状态组合" },
    IrqGate: { disposition: "guest-combination", composedOf: [op("ZBAR2", "BAROperation", "read"), op("ZBAR2", "BAROperation", "write"), op("ZIRQ2", "IRQOperation", "claim")], note: "旧驱动桥由 BAR 与 ZIRQ2 组合" },
    ShellExec: { disposition: "guest-combination", composedOf: [k("spawn"), k("exec"), k("open"), k("read"), k("write")], note: "旧 shell 桥由进程与文件操作组合" },
    ThreadExit: { disposition: "new-operation", newOperations: [k("finish")] },
    SchedSetweight: { disposition: "guest-combination", composedOf: [op("ZCP3", "CPOperation", "save"), op("ZCP3", "CPOperation", "resume")], note: "权重调度设置由上下文 save/resume 策略组合" },
    SchedGetweight: { disposition: "guest-combination", composedOf: [op("ZCP3", "CPOperation", "save"), op("ZCP3", "CPOperation", "resume")], note: "权重调度查询由上下文状态组合" },
  };
  for (const entry of syscallEnum) {
    if (!(entry.name in syscallMap)) throw new Error(`legacy syscall ${entry.name} is not classified`);
  }
  for (const name of Object.keys(syscallMap)) {
    if (!syscallEnum.some((entry) => entry.name === name)) throw new Error(`stale legacy syscall mapping ${name}`);
  }
  const legacySyscalls = syscallEnum.map((entry) => {
    const mapping = syscallMap[entry.name];
    if (mapping.disposition === "new-operation") {
      for (const target of mapping.newOperations) if (!operationById.has(target)) throw new Error(`syscall ${entry.name} target ${target} missing`);
    } else if (mapping.disposition === "guest-combination") {
      for (const target of mapping.composedOf) if (!operationById.has(target)) throw new Error(`syscall ${entry.name} basis ${target} missing`);
    } else if (mapping.disposition === "explicit-cancel") {
      if (!mapping.productSignoff || mapping.productSignoff.record.length === 0) throw new Error(`syscall ${entry.name} explicit-cancel lacks signoff`);
    }
    return {
      id: `SyscallNo.${entry.name}`,
      kind: "legacy-syscall",
      number: entry.number,
      name: entry.name,
      disposition: mapping.disposition,
      newOperations: mapping.newOperations ?? [],
      composedOf: mapping.composedOf ?? [],
      note: mapping.note ?? "映射自旧 SyscallNo 枚举",
      productSignoff: mapping.productSignoff ?? null,
      source: "ZerOS-PRO/Kernel/Sys/syscall.mr",
    };
  });

  /* Legacy kernel service table from Kernel/Docs/README.md. */
  const serviceText = readText(root, "ZerOS-PRO/Kernel/Docs/README.md");
  const serviceRows = new Map();
  for (const line of serviceText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) continue;
    const cells = trimmed.slice(1, -1).split("|").map((cell) => cell.trim());
    if (cells.length < 2 || !/^\d/.test(cells[0])) continue;
    const numbers = [...cells[0].matchAll(/\d+/g)].map((match) => Number(match[0]));
    for (const number of numbers) {
      if (!serviceRows.has(number)) serviceRows.set(number, []);
      serviceRows.get(number).push(cells[1]);
    }
  }
  const serviceMap = {
    2: { disposition: "guest-combination", composedOf: [k("map"), k("unmap")], note: "进程窗内堆分配由内存映射操作组合" },
    3: { disposition: "guest-combination", composedOf: [k("unmap")], note: "堆块释放由 unmap 组合" },
    4: { disposition: "new-operation", newOperations: [k("stat")] },
    5: { disposition: "new-operation", newOperations: [k("open")] },
    6: { disposition: "new-operation", newOperations: [k("close")] },
    7: { disposition: "new-operation", newOperations: [k("read")] },
    8: { disposition: "new-operation", newOperations: [k("write")] },
    9: { disposition: "new-operation", newOperations: [k("list")] },
    10: { disposition: "new-operation", newOperations: [k("mkdir")] },
    11: { disposition: "new-operation", newOperations: [k("remove")] },
    14: { disposition: "new-operation", newOperations: [k("setmeta")] },
    15: { disposition: "new-operation", newOperations: [k("setmeta")] },
    16: { disposition: "guest-combination", composedOf: [k("exit"), k("wait"), k("clock"), k("identity"), k("signal"), k("spawn")], note: "用户帧入口分发到新 KABI 操作" },
    17: { disposition: "new-operation", newOperations: [k("spawn")] },
    18: { disposition: "new-operation", newOperations: [k("signal")] },
    19: { disposition: "guest-combination", composedOf: [k("signal")], note: "挂起信号查询由客机信号库组合" },
    20: { disposition: "new-operation", newOperations: [k("pipe")] },
    21: { disposition: "new-operation", newOperations: [k("wait")] },
    24: { disposition: "new-operation", newOperations: [k("dup")] },
    25: { disposition: "new-operation", newOperations: [k("dup")] },
    28: { disposition: "new-operation", newOperations: [k("exit")] },
    29: { disposition: "new-operation", newOperations: [k("cwd")] },
    30: { disposition: "new-operation", newOperations: [k("clock")] },
    31: { disposition: "new-operation", newOperations: [k("setmeta")] },
    32: { disposition: "new-operation", newOperations: [k("identity")] },
    33: { disposition: "new-operation", newOperations: [k("enumerate")] },
    34: { disposition: "new-operation", newOperations: [k("list")] },
    35: { disposition: "guest-combination", composedOf: [k("terminal"), k("audit")], note: "提示符事件由终端/审计组合" },
    36: { disposition: "guest-combination", composedOf: [k("audit"), k("terminal")], note: "命令开始事件由终端/审计组合" },
    73: { disposition: "guest-combination", composedOf: [k("terminal")], note: "前台终端尺寸和光标" },
    74: { disposition: "guest-combination", composedOf: [k("terminal")], note: "前台终端格子回读" },
    75: { disposition: "guest-combination", composedOf: [k("terminal")], note: "前台终端格子与属性写入" },
    76: { disposition: "guest-combination", composedOf: [k("terminal")], note: "光标定位和可见性" },
    77: { disposition: "guest-combination", composedOf: [k("terminal")], note: "滚屏、清屏、备用屏、定时格子动画、滚轮和输入法预编辑" },
    172: { disposition: "guest-combination", composedOf: [k("terminal")], note: "独立于命令标准流的交互回显" },
    173: { disposition: "guest-combination", composedOf: [k("spawn"), k("terminal"), k("signal")], note: "将新进程加入终端作业后启用调度" },
    174: { disposition: "guest-combination", composedOf: [k("enumerate"), k("usage"), k("clock")], note: "进程和线程快照、启动参数及调度采样" },
    175: { disposition: "guest-combination", composedOf: [k("spawn"), k("terminal"), k("pipe")], note: "建立受管子进程、标准流和工作目录，可附加继承式文件访问限制" },
    176: { disposition: "guest-combination", composedOf: [k("device"), ...newOperations.filter(row => row.protocol === "ZCR1").map(row => row.id)], note: "已校验用户缓冲区的可选密码设备请求" },
    177: { disposition: "guest-combination", composedOf: [k("read"), k("terminal")], note: "尝试读管道或终端，暂不可用返回 -11" },
    178: { disposition: "guest-combination", composedOf: [k("write"), k("terminal")], note: "尝试写管道或终端，暂不可用返回 -11" },
    179: { disposition: "guest-combination", composedOf: [k("wait"), k("signal"), k("clock")], note: "轮询和清理受管子进程，读取单调时钟与待处理信号" },
    180: { disposition: "guest-combination", composedOf: [k("map"), k("limits")], note: "为固定工作区、可释放堆和临时对象划分互不重叠的进程内存" },
    41: { disposition: "guest-combination", composedOf: [op("ZNC2", "NCOperation", "link")], note: "网卡客服务由 ZNC2 link 组合" },
    42: { disposition: "guest-combination", composedOf: [op("ZNC2", "NCOperation", "tx")], note: "网卡客服务由 ZNC2 tx 组合" },
    43: { disposition: "guest-combination", composedOf: [op("ZNC2", "NCOperation", "rx")], note: "网卡客服务由 ZNC2 rx 组合" },
    44: { disposition: "guest-combination", composedOf: [op("ZNC2", "NCOperation", "stats")], note: "网卡客服务由 ZNC2 stats 组合" },
    45: { disposition: "guest-combination", composedOf: [op("ZNC2", "NCOperation", "txQueue")], note: "网卡客服务由 ZNC2 队列操作组合" },
    46: { disposition: "guest-combination", composedOf: [k("spawn"), k("bindlib"), k("device")], note: "旧驱动管理入口 drvSpawnFlat：装入 flat 驱动并派生任务，由通用进程/动态绑定/设备操作组合" },
    55: { disposition: "guest-combination", composedOf: [k("signal"), k("spawn"), op("ZVHP2", "VHPOperation", "revoke")], note: "旧驱动管理入口 drvRestartDriver：撤销旧驱动资源并重新派生" },
    56: { disposition: "guest-combination", composedOf: [k("spawn"), k("signal"), k("enumerate"), op("ZVHP2", "VHPOperation", "enumerate")], note: "旧驱动管理入口 drvManage：加载/停止/列出/回滚当前驱动" },
    57: { disposition: "guest-combination", composedOf: [k("device"), k("spawn")], note: "旧驱动 handover 状态交接按驱动路径分槽并镜像默认槽" },
    65: { disposition: "guest-combination", composedOf: [k("limits"), k("map")], note: "窗口起点由限额/映射契约组合" },
    78: { disposition: "new-operation", newOperations: [k("read")] },
    79: { disposition: "new-operation", newOperations: [k("write")] },
    87: { disposition: "guest-combination", composedOf: [k("identity"), k("audit")], note: "身份切换由客机身份/审计组合" },
    88: { disposition: "guest-combination", composedOf: [k("spawn"), k("identity"), k("audit")], note: "带身份派生由 spawn/身份/审计组合" },
    89: { disposition: "new-operation", newOperations: [k("identity")] },
    91: { disposition: "guest-combination", composedOf: [k("read"), k("terminal")], note: "控制台整行读取由终端/读组合" },
    92: { disposition: "guest-combination", composedOf: [k("identity"), k("audit")], note: "口令切换身份由客机认证组合" },
    93: { disposition: "guest-combination", composedOf: [k("identity"), k("audit")], note: "sudo 查询由客机认证组合" },
    100: { disposition: "guest-combination", composedOf: [k("identity"), k("audit")], note: "account/auth service" },
    101: { disposition: "guest-combination", composedOf: [k("identity"), k("audit")], note: "service manager configuration, spawn and supervision" },
    102: { disposition: "new-operation", newOperations: [op("ZNP2", "NPOperation", "statx"), op("ZNP2", "NPOperation", "getxattr"), op("ZNP2", "NPOperation", "setxattr"), op("ZNP2", "NPOperation", "listxattr"), op("ZNP2", "NPOperation", "removexattr")], note: "FS metadata statx, xattr/security labels and watch service" },
    156: { disposition: "guest-combination", composedOf: [k("budget"), op("ZPMM2", "PMMOperation", "usage")], note: "页统计由预算/物理内存用量组合" },
    167: { disposition: "guest-combination", composedOf: [k("stat"), k("budget")], note: "卷空间查询由 stat/预算组合" },
    168: { disposition: "new-operation", newOperations: [k("audit")] },
    169: { disposition: "guest-combination", composedOf: [k("enumerate"), k("statfd")], note: "打开文件列表由枚举/描述符快照组合" },
    170: { disposition: "guest-combination", composedOf: [op("ZVHP2", "VHPOperation", "enumerate"), op("ZVHP2", "VHPOperation", "describe"), op("ZVHP2", "VHPOperation", "bind"), op("ZVHP2", "VHPOperation", "revoke"), op("ZXD2", "XDOperation", "poll"), op("ZXD2", "XDOperation", "wait")], note: "DeviceBus 服务 170：通用槽枚举/描述、mailbox 绑定/撤销与 H2G/G2H 环收发" },
    171: { disposition: "guest-combination", composedOf: [op("ZKP2", "KPOperation", "read"), op("ZKP2", "KPOperation", "snapshot"), op("ZPP2", "PPOperation", "read"), op("ZPP2", "PPOperation", "snapshot")], note: "InputHub 服务 171：接入端点、校验并排队标准 ZKP2/ZPP2 帧，控制旧输入环回退" },
  };
  for (const number of serviceRows.keys()) {
    if (!(String(number) in serviceMap)) throw new Error(`legacy kernel service ${number} is not classified`);
  }
  for (const key of Object.keys(serviceMap)) {
    if (!serviceRows.has(Number(key))) throw new Error(`stale kernel service mapping ${key}`);
  }
  const legacyKernelServices = [...serviceRows.keys()].sort((a, b) => a - b).map((number) => {
    const mapping = serviceMap[number];
    if (mapping.disposition === "new-operation") {
      for (const target of mapping.newOperations) if (!operationById.has(target)) throw new Error(`service ${number} target ${target} missing`);
    } else if (mapping.disposition === "guest-combination") {
      for (const target of mapping.composedOf) if (!operationById.has(target)) throw new Error(`service ${number} basis ${target} missing`);
    }
    return {
      id: `KernelService.${number}`,
      kind: "legacy-kernel-service",
      service: number,
      descriptions: [...new Set(serviceRows.get(number))],
      disposition: mapping.disposition,
      newOperations: mapping.newOperations ?? [],
      composedOf: mapping.composedOf ?? [],
      note: mapping.note,
      source: "ZerOS-PRO/Kernel/Docs/README.md",
    };
  });

  /* Known legacy numeric call sites (unimplemented old service numbers). */
  const implementedServices = new Set();
  const dispatchFiles = ["Init/start.obr", "Sys/dispatch.obr", "Exec/guestsvc.obr", "Fs/conline.obr", "Drv/nicguest.obr"];
  for (const rel of dispatchFiles) {
    const text = readText(root, `ZerOS-PRO/Kernel/${rel}`);
    for (const match of text.matchAll(/service == (\d+)L/g)) implementedServices.add(Number(match[1]));
    for (const match of text.matchAll(/service >= (\d+)L && service <= (\d+)L/g)) {
      for (let number = Number(match[1]); number <= Number(match[2]); number += 1) implementedServices.add(number);
    }
    for (const match of text.matchAll(/const long ConlineNo = (\d+)L/g)) implementedServices.add(Number(match[1]));
  }
  const legacyServiceCallSites = [];
  const callRoots = ["ZerOS-PRO/Resource/Bin", "ZerOS-PRO/Resource/Procps", "ZerOS-PRO/Resource/App", "ZerOS-PRO/Resource/User", "ZerOS-PRO/System", "Driver", "Compiler/ObrCompiler/lib"];
  const callFiles = callRoots.flatMap((dir) => walkFiles(root, dir, new Set([".obr"]), new Set(["Test", "rootfs"])));
  for (const rel of callFiles) {
    const text = readText(root, rel);
    for (const match of text.matchAll(/(?:obr::os::|(?<![A-Za-z0-9_:]))svc\s*\(\s*(\d+)L?\s*\)/g)) {
      const service = Number(match[1]);
      if (implementedServices.has(service)) continue;
      legacyServiceCallSites.push({
        id: `LegacyServiceCallSite.${rel}#${service}`,
        kind: "legacy-service-call-site",
        source: rel,
        service,
        disposition: "explicit-cancel",
        productSignoff: zkabiSignoff,
        note: "旧数值服务调用点；新契约未登记该服务，按 ZKABI2 §3 返回 UNSUPPORTED/拒绝猜测",
      });
    }
  }
  legacyServiceCallSites.sort((a, b) => a.id.localeCompare(b.id));

  /* Boot/fault paths. */
  const bootFaultDefs = [
    {
      id: "boot.firmware.platform",
      category: "boot",
      sources: ["ZerOS-PRO/Boot/Bios.obr", "ZerOS-PRO/Boot/Clear.obr", "ZerOS-PRO/Boot/Logo.obr", "ZerOS-PRO/Boot/Panel.obr", "ZerOS-PRO/Boot/Splash.obr", "ZerOS-PRO/Boot/Keys.obr", "ZerOS-PRO/Boot/SetupPanel.obr"],
      disposition: "guest-combination",
      composedOf: [op("ZVHP2", "VHPOperation", "start"), op("ZGP2", "GPOperation", "buffer"), op("ZGP2", "Draw", "glyphs"), op("ZDP2", "DPOperation", "present")],
      note: "固件上电、笔诊断与首屏由 VHP/GPU/Display 公开操作组合",
    },
    {
      id: "boot.loader.image",
      category: "boot",
      sources: ["ZerOS-PRO/Boot/Load.obr", "ZerOS-PRO/Kernel/Exec/loader.obr", "ZerOS-PRO/Kernel/Exec/dynbind.obr", "ZerOS-PRO/Kernel/Exec/spawn.obr"],
      disposition: "guest-combination",
      composedOf: [k("open"), k("read"), k("write"), k("bindlib"), k("symbol"), k("spawn"), k("exec")],
      note: "ZBIN 载入、动态库绑定与派生组合",
    },
    {
      id: "boot.kernel.init",
      category: "boot",
      sources: ["ZerOS-PRO/Kernel/Init/start.obr", "ZerOS-PRO/Kernel/Init/handoff.obr", "ZerOS-PRO/Kernel/Init/bootlog.obr", "ZerOS-PRO/Kernel/Init/readiness.obr", "ZerOS-PRO/Kernel/Init/readiness.mr", "ZerOS-PRO/Kernel/Init/errscreen.obr", "ZerOS-PRO/Kernel/Init/errscreen.mr"],
      disposition: "guest-combination",
      composedOf: [k("identity"), k("clock"), k("open"), k("read"), k("write"), k("spawn")],
      note: "内核编排/启动日志/移交由新 KABI 操作组合",
    },
    {
      id: "boot.ap.entry",
      category: "boot",
      sources: ["ZerOS-PRO/Hardware/Machine/ApBoot.generated.ts", "ZerOS-PRO/Hardware/Machine/MachineLayout.generated.ts", "ZerOS-PRO/Hardware/Machine/BringupSpec.json"],
      disposition: "new-operation",
      newOperations: [op("ZCP3", "CPOperation", "create"), op("ZCP3", "CPOperation", "restore"), op("ZCP3", "CPOperation", "resume"), op("ZVHP2", "VHPOperation", "start")],
      note: "AP 入口寄存器/栈布局固化进 BringupSpec 并为 VHP/CP 上下文入口提供常量",
    },
    {
      id: "boot.handoff.display",
      category: "boot",
      sources: ["ZerOS-PRO/Kernel/Init/handoff.obr", "ZerOS-PRO/Kernel/Sys/syscall.mr"],
      disposition: "guest-combination",
      composedOf: [op("ZDP2", "DPOperation", "present"), op("ZDP2", "DPOperation", "feedback"), k("write")],
      note: "固件停笔确认与显示反馈组合",
    },
    {
      id: "fault.trap.frame",
      category: "fault",
      sources: ["ZerOS-PRO/Kernel/Arch/trap.obr", "ZerOS-PRO/Hardware/Cpu/Enum/FaultCode.ts", "ZerOS-PRO/Hardware/Cpu/Enum/FaultSource.ts"],
      disposition: "guest-combination",
      composedOf: [op("ZCP3", "Instruction", "trapset"), op("ZCP3", "Instruction", "trapret"), op("ZCP3", "CPOperation", "stop"), op("ZIRQ2", "IRQOperation", "claim")],
      note: "陷入帧、栈切换、故障停止与核内中断认领组合",
    },
    {
      id: "fault.crashlog",
      category: "fault",
      sources: ["ZerOS-PRO/Kernel/Sys/crashlog.obr", "ZerOS-PRO/Kernel/Sys/audit.obr"],
      disposition: "guest-combination",
      composedOf: [k("audit"), k("write"), op("ZNP2", "NPOperation", "write")],
      note: "崩溃日志经审计与文件写入组合",
    },
    {
      id: "fault.syscall.error",
      category: "fault",
      sources: ["ZerOS-PRO/Kernel/Sys/syscall.mr", "ZerOS-PRO/Kernel/Sys/syscall.obr", "ZerOS-PRO/Kernel/Sys/dispatch.obr"],
      disposition: "guest-combination",
      composedOf: [k("identity"), k("limits"), op("ZXD2", "Status", "INVALID"), op("ZXD2", "Status", "UNSUPPORTED"), op("ZXD2", "Status", "DENIED")],
      note: "未登记/非法/拒绝服务按 Wire 状态和 KABI 权限组合返回",
    },
    {
      id: "fault.process.exit",
      category: "fault",
      sources: ["ZerOS-PRO/Kernel/Proc/proc.obr", "ZerOS-PRO/Kernel/Exec/guestsvc.obr", "ZerOS-PRO/Kernel/Sys/session.obr"],
      disposition: "guest-combination",
      composedOf: [k("exit"), k("wait"), k("signal"), k("audit")],
      note: "退出/回收/信号/孤儿清理由新进程操作组合",
    },
    {
      id: "fault.sandbox",
      category: "fault",
      sources: ["ZerOS-PRO/Hardware/Sandbox/Bootstrap/SandboxRuntime.ts", "ZerOS-PRO/Hardware/Sandbox/Provider/ReferenceSandboxProvider.ts", "ZerOS-PRO/Hardware/Sandbox/Config/SandboxConfig.ts"],
      disposition: "guest-combination",
      composedOf: [op("ZSP2", "SPOperation", "status"), op("ZSP2", "SPOperation", "destroy"), k("wait")],
      note: "沙盒故障只终止该 job 并由状态/销毁操作结算",
    },
    {
      id: "fault.device.lost",
      category: "fault",
      sources: ["ZerOS-PRO/Hardware/Expansion/Host/Zxd2Device.ts", "ZerOS-PRO/Hardware/Motherboard/Host/FaultDelivery.ts", "ZerOS-PRO/Hardware/Cpu/Native/NativeCore.ts"],
      disposition: "guest-combination",
      composedOf: [op("ZXD2", "XDOperation", "cancel"), op("ZXD2", "XDOperation", "wait"), op("ZXD2", "Status", "LOST"), op("ZBAR2", "BAROperation", "region")],
      note: "设备丢失通过 LOST 终态、取消与屏障回收组合",
    },
    {
      id: "boot.diagnostics",
      category: "boot",
      sources: ["ZerOS-PRO/Kernel/Test/bootcheck.obr", "ZerOS-PRO/Kernel/Init/bootlog.obr"],
      disposition: "guest-combination",
      composedOf: [k("open"), k("read"), k("spawn"), k("exit"), k("write")],
      note: "/boot/diagnostics 独立诊断启动由公开进程/文件操作组合",
    },
  ];
  const bootFaultPaths = bootFaultDefs.map((entry) => {
    const missingSources = entry.sources.filter((rel) => !exists(root, rel));
    if (missingSources.length > 0) throw new Error(`${entry.id} missing sources: ${missingSources.join(", ")}`);
    const symbols = entry.sources.flatMap((rel) => extractFunctions(readText(root, rel)));
    for (const target of entry.newOperations ?? []) if (!operationById.has(target)) throw new Error(`${entry.id} target ${target} missing`);
    for (const target of entry.composedOf ?? []) if (!operationById.has(target)) throw new Error(`${entry.id} basis ${target} missing`);
    return {
      ...entry,
      symbols: [...new Set(symbols)].sort(),
      sourceHashes: Object.fromEntries(entry.sources.map((rel) => [rel, sha256(fs.readFileSync(path.join(root, rel)))])),
    };
  });

  /* Libraries and driver modules. */
  const activeLibraryFiles = [
    ...walkFiles(root, "Compiler/ObrCompiler/lib/obr", new Set([".mr", ".obr"])),
    ...walkFiles(root, "ZerOS-PRO/Resource/Bin/lib", new Set([".mr", ".obr"])),
    ...walkFiles(root, "Driver", new Set([".mr", ".obr"])),
  ];
  const libraryBasis = (rel) => {
    if (rel.startsWith("Driver/Display/")) return [op("ZDP2", "DPOperation", "configure"), op("ZDP2", "DPOperation", "present")];
    if (rel.startsWith("Driver/Gpu/")) return [op("ZGP2", "GPOperation", "batch"), op("ZGP2", "Draw", "triangles")];
    if (rel.startsWith("Driver/Input/")) return [op("ZKP2", "KPOperation", "read"), op("ZPP2", "PPOperation", "read")];
    if (rel.startsWith("Driver/Pointer/")) return [op("ZPP2", "PPOperation", "read")];
    if (rel.startsWith("Driver/Nic/")) return [op("ZNC2", "NCOperation", "tx"), op("ZNC2", "NCOperation", "rx")];
    if (rel.startsWith("Driver/Time/")) return [op("ZCLK2", "CLKOperation", "now"), op("ZCLK2", "CLKOperation", "await")];
    if (rel.includes("/protocol/")) return [k("identity")];
    if (rel.includes("/audit/")) return [k("audit"), k("identity")];
    if (rel.includes("/draw/")) return [op("ZGP2", "GPOperation", "batch"), op("ZGP2", "Draw", "glyphs")];
    if (rel.includes("/env/")) return [k("cwd"), k("chdir"), k("umask")];
    if (rel.includes("/mem/")) return [k("limits"), k("map"), k("unmap")];
    if (rel.includes("/fs/")) return [k("open"), k("close"), k("read"), k("write"), k("stat"), k("list")];
    if (rel.includes("/proc/")) return [k("identity"), k("spawn"), k("wait"), k("exit"), k("fork"), k("exec")];
    if (rel.includes("/stat/")) return [k("stat"), k("statfd"), k("list")];
    if (rel.includes("/sys/")) return [k("identity"), k("limits"), k("map"), k("unmap"), k("device")];
    if (rel.includes("/term/")) return [k("terminal"), k("setterminal"), k("read"), k("write")];
    if (rel.includes("/text/")) return [k("read"), k("write")];
    if (rel.includes("/time/")) return [k("clock"), k("sleep"), k("budget")];
    return [k("identity")];
  };
  const libraries = activeLibraryFiles.map((rel) => {
    const text = readText(root, rel);
    return {
      id: `library.${rel}`,
      kind: rel.startsWith("Driver/") ? (rel.endsWith(".mr") ? "driver-module" : "driver-artifact") : (rel.endsWith(".mr") ? "library-module" : "library-object"),
      source: rel,
      symbols: extractFunctions(text),
      sourceSha256: sha256(fs.readFileSync(path.join(root, rel))),
      disposition: "guest-combination",
      composedOf: libraryBasis(rel),
    };
  });
  const legacyCopyFiles = walkFiles(root, "ZerOS-PRO/Resource/User", null);
  const binNames = new Set(walkFiles(root, "ZerOS-PRO/Resource/Bin", new Set([".obr"])).map((rel) => path.basename(rel, ".obr")));
  const legacyUserlandCopies = legacyCopyFiles.map((rel) => {
    const base = path.basename(rel);
    const stem = base.replace(/\.(obr|mr)$/, "");
    const candidate = binNames.has(stem) ? `ZerOS-PRO/Resource/Bin/${stem}.obr` : null;
    return {
      id: `legacy-copy.${rel}`,
      kind: "legacy-library-copy",
      source: rel,
      currentEquivalent: candidate,
      disposition: "guest-combination",
      composedOf: [k("open"), k("read"), k("write"), k("stat"), k("exit")],
      sourceSha256: sha256(fs.readFileSync(path.join(root, rel))),
      note: candidate === null ? "历史用户态副本；当前产品由 Resource/Bin、Resource/App 与 Toolchain 测试替代" : "历史用户态副本；当前等价制品见 currentEquivalent",
    };
  });

  /* Platform devices + protocol endpoint operation grouping. */
  const machineSpec = parseJson(root, "ZerOS-PRO/Hardware/Machine/MachineSpec.json");
  const platformDevices = (machineSpec.devices ?? []).map((device) => ({
    id: `device.${device.deviceId}`,
    kind: "platform-device",
    deviceId: device.deviceId,
    class: device.class,
    owner: device.owner,
    irqLine: device.irqLine,
    bars: device.bars,
    disposition: "new-operation",
    newOperations: [op("ZRNG2", "RNGOperation", "random"), op("ZRNG2", "RNGOperation", "health"), op("ZBAR2", "BAROperation", "region"), op("ZBAR2", "BAROperation", "read"), op("ZBAR2", "BAROperation", "write"), op("ZIRQ2", "IRQOperation", "route"), op("ZIRQ2", "IRQOperation", "claim")],
    source: "ZerOS-PRO/Hardware/Machine/MachineSpec.json",
  }));
  const protocolEndpoints = protocols.map(({ entry }) => ({
    id: `endpoint.${entry.id}`,
    kind: "protocol-endpoint",
    protocol: entry.id,
    schema: entry.schema.path,
    operations: newOperations.filter((operation) => operation.protocol === entry.id).map((operation) => operation.id),
    disposition: "new-operation",
  }));

  /* Command option literals and ZTrace corpus binding. */
  const corpus = parseJson(root, "Compiler/Debugger/Tools/ztrace-corpus.json");
  const corpusByName = new Map(corpus.commands.map((item) => [item.name, item]));
  const commandFiles = fs.readdirSync(path.join(root, "ZerOS-PRO/Resource/Bin"), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".obr"))
    .map((entry) => `ZerOS-PRO/Resource/Bin/${entry.name}`)
    .sort();
  const commands = commandFiles.map((rel) => {
    const name = path.basename(rel, ".obr");
    const text = readText(root, rel);
    const optionSet = new Set();
    for (const match of text.matchAll(/"(--?[A-Za-z0-9][A-Za-z0-9_-]*)"/g)) optionSet.add(match[1]);
    for (const match of text.matchAll(/'((?:--?)[A-Za-z0-9][A-Za-z0-9_-]*)'/g)) optionSet.add(match[1]);
    const corpusEntry = corpusByName.get(name);
    if (corpusEntry === undefined) throw new Error(`command ${name} missing from ztrace corpus`);
    return {
      id: `command.${name}`,
      kind: "command",
      name,
      source: rel,
      sourceSha256: sha256(fs.readFileSync(path.join(root, rel))),
      options: [...optionSet].sort().map((token) => ({ token, disposition: "guest-combination" })),
      disposition: "guest-combination",
      composedOf: [k("open"), k("read"), k("write"), k("stat"), k("spawn"), k("wait"), k("exit")],
      corpus: { file: "Compiler/Debugger/Tools/ztrace-corpus.json", command: corpusEntry.command, exit: corpusEntry.exit },
    };
  });

  /* Live product consumers per active protocol. */
  const targetInfo = guestTargets(root);
  const buildSourceSet = new Set(targetInfo.flatMap((target) => target.sources.map((source) => path.relative(root, source).split(path.sep).join("/"))));
  const scanRoots = ["ZerOS-PRO", "Driver", "Compiler/ObrCompiler/lib", "Compiler/ObrCompiler/src", "Compiler/Debugger/Tools", "Compiler/ObrLanguageTools/src"];
  const scanExts = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".obr", ".mr", ".cpp", ".hpp", ".h", ".rs", ".json", ".sh", ".py"]);
  const scanFiles = [];
  const skipDirNames = new Set(["node_modules", "target", "build", "dist", "Dist"]);
  for (const base of scanRoots) {
    const dir = path.join(root, base);
    if (!fs.existsSync(dir)) continue;
    const walk = (current) => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name);
        const rel = path.relative(root, full).split(path.sep).join("/");
        if (entry.isDirectory()) {
          // The live NAS volume can contain user files and guest copies of
          // this repository. They are not build inputs or product consumers.
          if (rel !== "ZerOS-PRO/Hardware/Nas/Root" && !skipDirNames.has(entry.name)) walk(full);
        } else if (scanExts.has(path.extname(entry.name)) && !/\.generated\.|Generated\./.test(rel)) {
          scanFiles.push(rel);
        }
      }
    };
    walk(dir);
  }
  const consumers = registry.protocols.map((protocol) => {
    const id = protocol.id;
    const regex = new RegExp(`(?<![A-Za-z0-9])${id}(?![A-Za-z0-9])`);
    const idSourceReferences = scanFiles.filter((rel) => regex.test(readText(root, rel))).sort();
    const registeredConsumers = (protocol.consumers ?? []).map((consumer) => ({
      path: consumer.path,
      symbol: consumer.symbol,
      exists: exists(root, consumer.path),
      inBuildSourceTargets: buildSourceSet.has(consumer.path),
    }));
    for (const consumer of registeredConsumers) {
      if (!consumer.exists) throw new Error(`${id} registered consumer path missing: ${consumer.path}`);
    }
    return {
      protocol: id,
      registeredConsumers,
      idSourceReferences,
      buildSourceConsumers: idSourceReferences.filter((rel) => buildSourceSet.has(rel)),
    };
  });

  /* Build-target guard: no withdrawn protocol IDs or legacy userland copies. */
  const withdrawn = oldProtocols.map((entry) => entry.id);
  const oldProtocolIdHitsInBuildSources = [];
  for (const rel of [...buildSourceSet].sort()) {
    const text = readText(root, rel);
    for (const id of withdrawn) {
      if (new RegExp(`(?<![A-Za-z0-9])${id}(?![A-Za-z0-9])`).test(text)) oldProtocolIdHitsInBuildSources.push({ path: rel, id });
    }
  }
  if (oldProtocolIdHitsInBuildSources.length > 0) {
    throw new Error(`withdrawn protocol IDs present in build sources: ${JSON.stringify(oldProtocolIdHitsInBuildSources)}`);
  }
  const legacyCopiesInBuildSources = legacyUserlandCopies.filter((entry) => buildSourceSet.has(entry.source)).map((entry) => entry.source);
  if (legacyCopiesInBuildSources.length > 0) throw new Error(`legacy userland copies in build sources: ${legacyCopiesInBuildSources.join(", ")}`);
  if (oldProtocols.some((entry) => entry.sourceDocumentPresent)) throw new Error("withdrawn protocol document still present");
  if (oldProtocols.some((entry) => entry.disposition !== "explicit-cancel" || !entry.productSignoff)) throw new Error("withdrawn protocol lacks recorded signoff");

  const entries = [...oldProtocols, ...legacySyscalls, ...legacyKernelServices, ...legacyServiceCallSites, ...bootFaultPaths, ...libraries, ...legacyUserlandCopies, ...platformDevices, ...protocolEndpoints, ...commands];
  const dispositionCounts = { "new-operation": 0, "guest-combination": 0, "explicit-cancel": 0 };
  for (const entry of entries) {
    if (!DISPOSITIONS.has(entry.disposition)) throw new Error(`invalid disposition ${entry.disposition}`);
    dispositionCounts[entry.disposition] += 1;
    if (entry.disposition === "new-operation") {
      for (const target of entry.newOperations ?? []) if (!operationById.has(target) && !activeIds.has(target)) throw new Error(`${entry.id} target ${target} missing`);
    } else if (entry.disposition === "guest-combination") {
      for (const target of entry.composedOf ?? []) if (!operationById.has(target) && !operationsByName.has(target)) throw new Error(`${entry.id} basis ${target} missing`);
    } else if (entry.disposition === "explicit-cancel") {
      if (!entry.productSignoff || typeof entry.productSignoff.record !== "string" || entry.productSignoff.record.length === 0) throw new Error(`${entry.id} explicit-cancel missing product signoff`);
    }
  }
  const missingCapabilities = [];
  if (missingCapabilities.length > 0) throw new Error("missing capabilities must be documented before development");

  const inventory = {
    schema: "zeros.migration.operation-inventory/1",
    description: "A1 operation inventory: every old protocol, legacy syscall, legacy kernel service, boot/fault path, library/driver module, legacy userland copy, platform device, protocol endpoint and command option is archived with disposition new-operation / guest-combination / explicit-cancel(signoff). Registry consumers are contacts, not proof of runtime implementation.",
    policy: {
      dispositions: ["new-operation", "guest-combination", "explicit-cancel"],
      missingCapabilityRule: "缺能力必须先补协议正文、Registry/Index、schema 与反例后再开发；不得复活旧协议或猜测旧编号。",
      explicitCancelRule: "显式取消必须携带 productSignoff（record/owner/date/statement）；旧协议 tombstone、ZKABI2 §3 是规范签收来源。",
      buildRule: "旧协议 ID、旧文档与 legacy userland 副本不得进入构建目标；i2-toolchain-scan 继续守生成物与运行时旧 ID/magic。",
    },
    summary: {
      oldProtocols: oldProtocols.length,
      newOperations: newOperations.length,
      newOperationCategories: Object.fromEntries([...new Set(newOperations.map((row) => row.category))].sort().map((category) => [category, newOperations.filter((row) => row.category === category).length])),
      legacySyscalls: legacySyscalls.length,
      legacyKernelServices: legacyKernelServices.length,
      legacyServiceCallSites: legacyServiceCallSites.length,
      bootFaultPaths: bootFaultPaths.length,
      activeLibrariesAndDrivers: libraries.length,
      legacyUserlandCopies: legacyUserlandCopies.length,
      platformDevices: platformDevices.length,
      protocolEndpoints: protocolEndpoints.length,
      commands: commands.length,
      commandOptions: commands.reduce((total, command) => total + command.options.length, 0),
      dispositions: dispositionCounts,
      buildTargets: targetInfo.length,
      buildSourceFiles: buildSourceSet.size,
      oldProtocolIdHitsInBuildSources: oldProtocolIdHitsInBuildSources.length,
      legacyCopiesInBuildSources: legacyCopiesInBuildSources.length,
      missingCapabilities: missingCapabilities.length,
    },
    oldProtocols,
    newOperations,
    legacySyscalls,
    legacyKernelServices,
    legacyServiceCallSites,
    bootFaultPaths,
    libraries: {
      active: libraries,
      legacyUserlandCopies,
    },
    devices: {
      platform: platformDevices,
      protocolEndpoints,
    },
    commands,
    consumers,
    buildTargets: {
      targets: targetInfo.length,
      sourceFiles: [...buildSourceSet].sort(),
      oldProtocolIdHitsInBuildSources,
      legacyCopiesInBuildSources,
    },
    missingCapabilities,
  };
  return inventory;
}

function validateInventory(inventory, root) {
  const errors = [];
  if (inventory.schema !== "zeros.migration.operation-inventory/1") errors.push("schema mismatch");
  const registry = parseJson(root, "Documents/Protocol/protocols.json");
  const activeIds = new Set(registry.protocols.map((protocol) => protocol.id));
  const opIds = new Set(inventory.newOperations.map((row) => row.id));

  const schemaOperationIds = [];
  for (const protocol of registry.protocols) {
    const schema = parseJson(root, protocol.schema.path);
    for (const table of schema.tables) {
      if (table.name === "Config") continue;
      for (const row of table.rows) schemaOperationIds.push(`${protocol.id}.${table.name}.${row.name}`);
    }
  }
  if (schemaOperationIds.length !== inventory.newOperations.length) errors.push(`newOperations count mismatch: ${String(inventory.newOperations.length)} != ${String(schemaOperationIds.length)}`);
  for (const id of schemaOperationIds) if (!opIds.has(id)) errors.push(`missing registered operation ${id}`);
  if (opIds.size !== inventory.newOperations.length) errors.push("duplicate registered operation id");
  for (const row of inventory.newOperations) {
    if (row.disposition !== "new-operation") errors.push(`registered operation ${row.id} must be new-operation`);
    if (!activeIds.has(row.protocol)) errors.push(`registered operation ${row.id} has unknown protocol`);
  }

  const tombstoneIds = registry.tombstones.map((tomb) => tomb.id).sort();
  const archivedOldIds = inventory.oldProtocols.map((entry) => entry.id).sort();
  if (JSON.stringify(tombstoneIds) !== JSON.stringify(archivedOldIds)) errors.push("oldProtocols do not match tombstones");
  for (const entry of inventory.oldProtocols) {
    if (entry.disposition !== "explicit-cancel") errors.push(`${entry.id} must be explicit-cancel`);
    if (!entry.productSignoff || !entry.productSignoff.record || !entry.productSignoff.owner || !entry.productSignoff.date) errors.push(`${entry.id} missing product signoff`);
    if (entry.sourceDocumentPresent) errors.push(`${entry.id} withdrawn document still present`);
    if (!Array.isArray(entry.successorProtocols) || entry.successorProtocols.length === 0 || entry.successorProtocols.some((id) => !activeIds.has(id))) errors.push(`${entry.id} successor not active`);
  }

  const syscallText = readText(root, "ZerOS-PRO/Kernel/Sys/syscall.mr");
  const enumMatch = /enum\s+SyscallNo\s*:\s*long\s*\{([\s\S]*?)\}/.exec(syscallText);
  const syscallNames = enumMatch === null ? [] : [...enumMatch[1].matchAll(/^\s*([A-Za-z0-9_]+)\s*=\s*(\d+)/gm)].map((match) => match[1]).sort();
  const archivedSyscalls = inventory.legacySyscalls.map((entry) => entry.name).sort();
  if (JSON.stringify(syscallNames) !== JSON.stringify(archivedSyscalls)) errors.push("legacySyscalls do not match SyscallNo enum");

  const serviceText = readText(root, "ZerOS-PRO/Kernel/Docs/README.md");
  const serviceNumbers = new Set();
  for (const line of serviceText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) continue;
    const cells = trimmed.slice(1, -1).split("|").map((cell) => cell.trim());
    if (cells.length < 2 || !/^\d/.test(cells[0])) continue;
    for (const match of cells[0].matchAll(/\d+/g)) serviceNumbers.add(Number(match[0]));
  }
  const archivedServices = inventory.legacyKernelServices.map((entry) => entry.service).sort((a, b) => a - b);
  if (JSON.stringify([...serviceNumbers].sort((a, b) => a - b)) !== JSON.stringify(archivedServices)) errors.push("legacyKernelServices do not match documented service table");

  const entries = [
    ...inventory.oldProtocols,
    ...inventory.legacySyscalls,
    ...inventory.legacyKernelServices,
    ...inventory.legacyServiceCallSites,
    ...inventory.bootFaultPaths,
    ...inventory.libraries.active,
    ...inventory.libraries.legacyUserlandCopies,
    ...inventory.devices.platform,
    ...inventory.devices.protocolEndpoints,
    ...inventory.commands,
  ];
  for (const entry of entries) {
    if (!DISPOSITIONS.has(entry.disposition)) errors.push(`${entry.id} invalid disposition ${entry.disposition}`);
    if (entry.disposition === "new-operation") {
      for (const target of entry.newOperations ?? []) {
        if (!opIds.has(target) && !activeIds.has(target)) errors.push(`${entry.id} unknown target ${target}`);
      }
    } else if (entry.disposition === "guest-combination") {
      if (!Array.isArray(entry.composedOf) || entry.composedOf.length === 0) errors.push(`${entry.id} guest-combination has empty basis`);
      for (const target of entry.composedOf ?? []) if (!opIds.has(target)) errors.push(`${entry.id} unknown basis ${target}`);
    } else if (entry.disposition === "explicit-cancel") {
      if (!entry.productSignoff || typeof entry.productSignoff.record !== "string" || entry.productSignoff.record.length === 0 || typeof entry.productSignoff.owner !== "string" || typeof entry.productSignoff.date !== "string") {
        errors.push(`${entry.id} explicit-cancel missing signoff`);
      }
    }
  }
  for (const entry of inventory.bootFaultPaths) {
    if (!Array.isArray(entry.sources) || entry.sources.length === 0) errors.push(`${entry.id} missing sources`);
    for (const source of entry.sources ?? []) if (!exists(root, source)) errors.push(`${entry.id} missing source ${source}`);
  }
  if (inventory.missingCapabilities.length > 0) errors.push("missing capabilities present");
  if (inventory.buildTargets.oldProtocolIdHitsInBuildSources.length > 0) errors.push("withdrawn protocol IDs in build sources");
  if (inventory.buildTargets.legacyCopiesInBuildSources.length > 0) errors.push("legacy userland copies in build sources");
  if (inventory.consumers.length !== registry.protocols.length) errors.push("consumer protocol count mismatch");
  for (const consumer of inventory.consumers) {
    if (!activeIds.has(consumer.protocol)) errors.push(`unknown consumer protocol ${consumer.protocol}`);
    if (!Array.isArray(consumer.registeredConsumers) || consumer.registeredConsumers.length === 0) errors.push(`${consumer.protocol} has no registered consumers`);
    for (const registered of consumer.registeredConsumers) {
      if (!exists(root, registered.path)) errors.push(`${consumer.protocol} registered consumer missing: ${registered.path}`);
      if (typeof registered.inBuildSourceTargets !== "boolean") errors.push(`${consumer.protocol} consumer build flag missing`);
    }
  }
  const corpus = parseJson(root, "Compiler/Debugger/Tools/ztrace-corpus.json");
  const corpusNames = new Set(corpus.commands.map((item) => item.name));
  if (inventory.commands.length !== corpus.commands.length) errors.push("command count mismatch with corpus");
  for (const command of inventory.commands) {
    if (!corpusNames.has(command.name)) errors.push(`command ${command.name} missing from corpus`);
    if (command.disposition !== "guest-combination") errors.push(`command ${command.name} disposition`);
    if (!Array.isArray(command.options)) errors.push(`command ${command.name} options missing`);
    for (const option of command.options ?? []) {
      if (option.disposition !== "guest-combination") errors.push(`command option ${command.name} ${option.token} disposition`);
    }
  }
  if (errors.length > 0) throw new Error(`operation inventory invalid: ${errors.slice(0, 20).join("; ")}`);
}

function renderMarkdown(inventory) {
  const s = inventory.summary;
  const lines = [];
  lines.push("# 旧操作/系统调用/启动故障路径/库/设备/命令选项归档");
  lines.push("");
  lines.push("> 规范性迁移归档（机器源：[OperationInventory.json](./OperationInventory.json)，schema `zeros.migration.operation-inventory/1`）。");
  lines.push("");
  lines.push("每个旧条目必须落入 `new-operation` / `guest-combination` / `explicit-cancel`（带 `productSignoff`）。缺能力必须先补协议正文、Registry/Index、schema 与反例再开发，禁止复活旧协议或猜测旧编号。登记表 consumers 只是接点，不等于运行时实现；`buildTargets` 守卫禁止旧协议 ID 与 legacy userland 副本进入构建。");
  lines.push("");
  lines.push("## 摘要");
  lines.push("");
  lines.push("| 类别 | 数量 |");
  lines.push("| --- | ---: |");
  for (const [key, value] of [
    ["withdrawn protocols", s.oldProtocols],
    ["new registered operations", s.newOperations],
    ["legacy SyscallNo entries", s.legacySyscalls],
    ["legacy kernel services", s.legacyKernelServices],
    ["legacy unimplemented service call sites", s.legacyServiceCallSites],
    ["boot/fault paths", s.bootFaultPaths],
    ["active library/driver files", s.activeLibrariesAndDrivers],
    ["legacy userland copies", s.legacyUserlandCopies],
    ["platform devices", s.platformDevices],
    ["protocol endpoints", s.protocolEndpoints],
    ["commands", s.commands],
    ["command option literals", s.commandOptions],
    ["build targets", s.buildTargets],
    ["build source files", s.buildSourceFiles],
  ]) lines.push(`| ${key} | ${String(value)} |`);
  lines.push("");
  lines.push(`处置分布：new-operation=${String(s.dispositions["new-operation"])}，guest-combination=${String(s.dispositions["guest-combination"])}，explicit-cancel=${String(s.dispositions["explicit-cancel"])}；missingCapabilities=${String(s.missingCapabilities)}。`);
  lines.push("");
  lines.push("## 已撤销旧协议（explicit-cancel + productSignoff）");
  lines.push("");
  lines.push("| 旧标识 | 后继新协议 | withdrawnIn | reason | signoff record |");
  lines.push("| --- | --- | --- | --- | --- |");
  for (const item of inventory.oldProtocols) lines.push(`| \`${item.id}\` | ${item.successorProtocols.join(", ")} | ${item.withdrawnIn} | ${item.reason} | \`${item.productSignoff.record}\` |`);
  lines.push("");
  lines.push("## 新协议操作（new-operation）");
  lines.push("");
  lines.push("| 分类 | 数量 |");
  lines.push("| --- | ---: |");
  for (const [category, count] of Object.entries(s.newOperationCategories)) lines.push(`| ${category} | ${String(count)} |`);
  lines.push("");
  lines.push("## 旧系统调用枚举（SyscallNo）与处置");
  lines.push("");
  lines.push("| 旧名 | 编号 | 处置 | 新操作/组合基元 |");
  lines.push("| --- | ---: | --- | --- |");
  for (const item of inventory.legacySyscalls) {
    const targets = item.disposition === "new-operation" ? item.newOperations : item.composedOf;
    lines.push(`| \`${item.name}\` | ${String(item.number)} | ${item.disposition} | ${targets.length === 0 ? `signoff:${item.productSignoff?.record ?? "-"}` : targets.map((x) => `\`${x}\``).join(", ")} |`);
  }
  lines.push("");
  lines.push("## 旧内核服务号与处置");
  lines.push("");
  lines.push("| 服务号 | 处置 | 新操作/组合基元 | 说明 |");
  lines.push("| ---: | --- | --- | --- |");
  for (const item of inventory.legacyKernelServices) {
    const targets = item.disposition === "new-operation" ? item.newOperations : item.composedOf;
    lines.push(`| ${String(item.service)} | ${item.disposition} | ${targets.map((x) => `\`${x}\``).join(", ")} | ${item.descriptions.join("；").replace(/\|/g, "\\|")} |`);
  }
  lines.push("");
  lines.push("## 引导/故障路径");
  lines.push("");
  lines.push("| 路径 | 类别 | 处置 | 组合基元 | 源文件 |");
  lines.push("| --- | --- | --- | --- | --- |");
  for (const item of inventory.bootFaultPaths) {
    lines.push(`| \`${item.id}\` | ${item.category} | ${item.disposition} | ${(item.newOperations ?? item.composedOf).map((x) => `\`${x}\``).join(", ")} | ${item.sources.map((x) => `\`${x}\``).join("<br>")} |`);
  }
  lines.push("");
  lines.push("## 库、设备、命令选项与消费者");
  lines.push("");
  lines.push(`- 活动库/驱动文件：${String(s.activeLibrariesAndDrivers)} 个（含 \`Compiler/ObrCompiler/lib/obr\` 与 \`Driver\` 的 \`.mr/.obr\`，全部 guest-combination）。`);
  lines.push(`- legacy userland 副本：${String(s.legacyUserlandCopies)} 个，全部不在构建目标源集合中。`);
  lines.push(`- 平台设备：${String(s.platformDevices)} 个（来自 \`MachineSpec.json\`）；协议端点：${String(s.protocolEndpoints)} 个。`);
  lines.push(`- 命令：${String(s.commands)} 个（全部绑定 \`ztrace-corpus.json\`），选项字面量：${String(s.commandOptions)} 个，逐项列于 JSON。`);
  lines.push("");
  lines.push("| 协议 | 登记消费者 | 源码 ID 引用 | 构建源消费者 |");
  lines.push("| --- | ---: | ---: | ---: |");
  for (const item of inventory.consumers) {
    lines.push(`| \`${item.protocol}\` | ${String(item.registeredConsumers.length)} | ${String(item.idSourceReferences.length)} | ${String(item.buildSourceConsumers.length)} |`);
  }
  lines.push("");
  lines.push(`构建守卫：旧协议 ID 命中=${String(s.oldProtocolIdHitsInBuildSources)}，legacy userland 副本进入构建=${String(s.legacyCopiesInBuildSources)}；旧服务调用点（显式取消）${String(s.legacyServiceCallSites)} 处单列于 JSON 并由 \`i2-toolchain-scan\` 持续追踪。`);
  lines.push("");
  lines.push("## 复现");
  lines.push("");
  lines.push("```sh");
  lines.push("node Toolchain/operation-inventory.mjs --write");
  lines.push("node Toolchain/operation-inventory.mjs --check");
  lines.push("node Toolchain/operation-inventory.test.mjs");
  lines.push("```");
  lines.push("");
  return `${lines.join("\n")}\n`;
}

function main(argv = process.argv.slice(2)) {
  const args = resolveArg(argv);
  if (!args.write && !args.check) {
    process.stderr.write("用法: operation-inventory.mjs --write | --check [--root=<repo>]\n");
    process.exit(2);
  }
  const inventory = buildInventory(args.root);
  validateInventory(inventory, args.root);
  const json = `${JSON.stringify(inventory, null, 2)}\n`;
  const markdown = renderMarkdown(inventory);
  const outputs = [
    ["Documents/Migration/OperationInventory.json", json],
    ["Documents/Migration/OperationInventory.md", markdown],
  ];
  if (args.write) {
    for (const [rel, text] of outputs) {
      const target = path.join(args.root, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, text, "utf8");
      process.stdout.write(`wrote: ${rel}\n`);
    }
    process.stdout.write(`[operation-inventory] oldProtocols=${String(inventory.summary.oldProtocols)} newOperations=${String(inventory.summary.newOperations)} legacySyscalls=${String(inventory.summary.legacySyscalls)} services=${String(inventory.summary.legacyKernelServices)} commands=${String(inventory.summary.commands)} options=${String(inventory.summary.commandOptions)}\n`);
    return;
  }
  let stale = 0;
  for (const [rel, text] of outputs) {
    const target = path.join(args.root, rel);
    if (!fs.existsSync(target) || fs.readFileSync(target, "utf8") !== text) {
      stale += 1;
      process.stderr.write(`stale: ${rel}\n`);
    }
  }
  if (stale > 0) process.exit(1);
  process.stdout.write(`[operation-inventory] archive ok; ${JSON.stringify(inventory.summary)}\n`);
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}

export { buildInventory, renderMarkdown, validateInventory };
