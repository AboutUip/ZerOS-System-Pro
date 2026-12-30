/**
 * 驱动内核核心回归。
 * - DeviceBus 共享区固定位地址布局与修正后的 G2H 基址（+33792 位 = 4224 B）。
 * - 服务 170：slotCount 固定 16、slotGet/claim/release/current(预绑定优先)/
 *   recv/send、窗口与 pid/代次隔离、streaming 原始字节环与 overflow/stale。
 * - 服务 171：claim 要求、ZKP2/ZPP2 完整帧校验、队列、旧输入环抑制/回退对齐。
 * - 驱动管理器：drivers.index/.drvmeta 解析、通配匹配、非阻塞毫秒级状态机、
 *   handover 57 路径分槽与旧镜像、46/55/56 旧入口。
 * - 真实 obrc 编译 devicebus.obr + inputhub.obr 并由 NativeRun 执行功能断言和
 *   内核热路径微基准（微秒级计时与毫秒级阈值）。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8").replace(/\r\n/gu, "\n");
const suffix = process.platform === "win32" ? ".exe" : "";
const compiler = process.env.OBRC ?? path.join(repo, "Compiler/ObrCompiler", `obrc${suffix}`);
assert.ok(fs.existsSync(compiler), `obrc is missing at ${compiler}`);

const devicebusMr = read("ZerOS-PRO/Kernel/Drv/devicebus.mr");
const devicebusObr = read("ZerOS-PRO/Kernel/Drv/devicebus.obr");
const inputhubMr = read("ZerOS-PRO/Kernel/Drv/inputhub.mr");
const inputhubObr = read("ZerOS-PRO/Kernel/Drv/inputhub.obr");
const drvmanMr = read("ZerOS-PRO/Kernel/Drv/drvman.mr");
const drvmanObr = read("ZerOS-PRO/Kernel/Drv/drvman.obr");
const keyboard = read("ZerOS-PRO/Kernel/Fs/keyboard.obr");
const consoleObr = read("ZerOS-PRO/Kernel/Fs/console.obr");
const dispatch = read("ZerOS-PRO/Kernel/Sys/dispatch.obr");
const start = read("ZerOS-PRO/Kernel/Init/start.obr");
const loaderObr = read("ZerOS-PRO/Kernel/Exec/loader.obr");
const loaderMr = read("ZerOS-PRO/Kernel/Exec/loader.mr");
const dynbindObr = read("ZerOS-PRO/Kernel/Exec/dynbind.obr");
const dynbindMr = read("ZerOS-PRO/Kernel/Exec/dynbind.mr");
const plan = read("Toolchain/Build/Plan.mjs");

/* 1. 共享契约静态核对（含 Host 对齐修正）。 */
assert.match(devicebusMr, /const long DeviceBusBaseBits = 704646784L;/);
assert.match(devicebusMr, /const long DeviceBusRegionBits = 2097152L;/);
assert.match(devicebusMr, /const long DeviceBusMagic = 0x32534244L;/);
assert.match(devicebusMr, /const long DeviceBusMaxSlots = 16L;/);
assert.match(devicebusMr, /const long DeviceBusG2HOffset = 33792L;/);
assert.ok(!devicebusObr.includes("DeviceBusG2HOffset = 32768L"));
assert.ok(!devicebusMr.includes("32768L"));
assert.match(devicebusObr, /memory::store64\(DeviceBusMaxSlots, DeviceBusBaseBits \+ DeviceBusHeaderSlotCount\)/);
assert.match(devicebusObr, /return DeviceBusMaxSlots;/);
assert.match(devicebusMr, /DeviceBusOpSlotCount = 0L/);
assert.match(drvmanObr, /const long DrvStopTimeout = 20L;/);
assert.ok(!drvmanObr.includes("DrvStopTimeout = 120L") && !drvmanObr.includes("DrvRestartDelay = 25L"));
assert.match(drvmanObr, /const long DrvRestartDelay = 1L;/);
assert.match(drvmanObr, /const long DrvRetryMax = 3L;/);

/* DeviceBus 服务隔离/句柄/环。 */
assert.ok(devicebusObr.includes("deRfun deviceBusService(long home, long pid): long"));
assert.match(devicebusObr, /if \(procUserAccessOk\(pid, home \/ 8L, 256L\) == 0L\) \{ return -14L; \}/);
assert.match(devicebusObr, /deviceBusBindTask/);
assert.match(devicebusObr, /deRfun dbFindBinding\(long pid\): long/);
const currentFn = devicebusObr.slice(devicebusObr.indexOf("deRfun dbCurrentService("), devicebusObr.indexOf("deRfun dbRecvService("));
assert.ok(currentFn.indexOf("dbFindBinding(pid)") < currentFn.indexOf("array[DbClaim] table = dbClaims();"));
assert.match(devicebusObr, /if \(generation != claim.generation\) \{ return -13L; \}/);
assert.match(devicebusObr, /producer - consumer > DeviceBusRingBytes/);
assert.match(devicebusObr, /maxBytes < 0L \|\| maxBytes > DeviceBusRingBytes/);
assert.match(devicebusObr, /length < 0L \|\| length > DeviceBusRingBytes/);
assert.match(devicebusObr, /claim.state = 2L;/);
assert.match(devicebusObr, /procState\(claim.pid\) != 1L/);
assert.match(devicebusObr, /dbCopySlotField\(slot, 3L, home, 132864L\)/);
assert.match(devicebusMr, /deRfun deviceBusBindTask\(long pid, long slot, long generation\): long;/);
assert.match(devicebusMr, /deRfun deviceBusClaimValid\(long pid, long slot, long generation\): long;/);

/* Input hub 帧校验/队列/回退。 */
assert.match(inputhubMr, /const long InputHubKindKeyboard = 1L;/);
assert.match(inputhubMr, /const long InputHubKindPointer = 2L;/);
assert.match(inputhubObr, /const long HubKbdHeader = 56L;/);
assert.match(inputhubObr, /HubMaxFrameBytes = 65592L/);
assert.match(inputhubObr, /textLength != length - HubKbdHeader/);
assert.match(inputhubObr, /if \(length != 96L\) \{ return 0L; \}/);
assert.match(inputhubObr, /hubUtf8Ok\(/);
assert.match(inputhubObr, /hubAlignLegacy/);
assert.match(inputhubObr, /memory::store64\(producer, base \+ InputHdrConsumer\)/);
assert.match(inputhubObr, /memory::store64\(0L, base \+ InputHdrOverflow\)/);
assert.match(inputhubObr, /deviceBusClaimValid\(pid, slot, generation\) == 0L/);
assert.match(inputhubObr, /q.count >= HubMaxFrames \|\| q.bytesUsed \+ length > HubQueueBytes/);
assert.match(inputhubObr, /deRfun inputHubModeActive\(long kind\): long/);
assert.ok(inputhubObr.includes("hubKindAdjust"));

/* consolePoll / pointer 回退与 hub 消费。 */
assert.ok(keyboard.includes("import inputhub;"));
assert.match(keyboard, /if \(inputHubModeActive\(1L\) == 1L\) \{\n    return consolePollHub\(\);\n  \}/);
assert.ok(keyboard.includes("InputKbdBaseBits + InputHdrConsumer"));
assert.ok(consoleObr.includes("import inputhub;"));
assert.match(consoleObr, /if \(inputHubModeActive\(2L\) == 1L\) \{\n    return consoleTakePointerHub\(\);\n  \}/);
assert.ok(consoleObr.includes("InputPointerBaseBits + InputHdrConsumer"));
assert.match(keyboard, /if \(action == 1L \|\| action == 3L\)/);
assert.match(consoleObr, /inputHubFrameGet64\(2L, 80L\)/);

/* 清单/驱动管理器/旧服务接入。 */
assert.ok(drvmanObr.includes('const string DrvIndexPath = "/drivers/drivers.index";'));
assert.ok(drvmanObr.includes('drvSame(line, "obr-driver-meta 1")'));
for (const key of ['"module"', '"version"', '"abi"', '"match"', '"provides"']) {
  assert.ok(drvmanObr.includes(key), `drvman parses ${key}`);
}
assert.ok(drvmanObr.includes("class DrvMeta") && drvmanObr.includes("class DrvInstance"));
assert.ok(drvmanObr.includes("(long)pat[(int)pi] == 42L"), "wildcard * supported");
assert.ok(drvmanObr.includes("drvMetaHitsSlot"));
assert.ok(drvmanObr.includes("deviceBusHotplugSeq()"));
assert.ok(drvmanObr.includes("drvIndexLoad();"));
assert.ok(drvmanObr.includes("deviceBusSlotLive(inst.slotIndex, inst.generation)"));
assert.ok(drvmanObr.includes("deviceBusBindTask"));
assert.ok(drvmanObr.includes("drvSpawnExec(inst.path, 0L, 0L, inst.slotIndex, inst.generation,"));
assert.ok(drvmanObr.includes("procSignal(oldPid, 15L)") && drvmanObr.includes("procSignal(oldPid, 9L)"));
assert.ok(drvmanObr.includes("drvHandoverKey") && drvmanObr.includes("drvHandoverWrite(") && drvmanObr.includes("drvHandoverRead("));
assert.ok(drvmanMr.includes("deRfun drvSpawnFlat(long caller, long home): long;"));
assert.ok(drvmanMr.includes("deRfun drvRestartDriver(long caller, long home): long;"));
assert.ok(drvmanMr.includes("deRfun drvManage(long caller, long home): long;"));
assert.ok(drvmanMr.includes("deRfun drvHandover(long caller, long home): long;"));
assert.ok(drvmanMr.includes("deRfun drvManagerInit(): long;"));
assert.ok(drvmanMr.includes("deRfun drvManagerPump(): void;"));

assert.match(dispatch, /if \(service == 46L\) \{ return drvSpawnFlat\(pid, home\); \}/);
assert.match(dispatch, /if \(service == 55L\) \{ return drvRestartDriver\(pid, home\); \}/);
assert.match(dispatch, /if \(service == 56L\) \{ return drvManage\(pid, home\); \}/);
assert.match(dispatch, /if \(service == 57L\) \{ return drvHandover\(pid, home\); \}/);
assert.match(dispatch, /if \(service == 170L\) \{ return deviceBusService\(home, pid\); \}/);
assert.match(dispatch, /if \(service == 171L\) \{ return inputHubService\(home, pid\); \}/);
assert.match(dispatch, /dispatchBreak\(\);\n    drvManagerPump\(\);/);
assert.ok(start.includes("import drvman;") && start.includes("drvManagerInit()"));

/* 驱动映像装载路径（ZBIN kind=3 / 旧链驱动角色）。 */
assert.ok(loaderMr.includes("deRfun loaderInstallDriver(long core, long pathAt, long* size): long;"));
assert.ok(loaderObr.includes("loaderCheckDriverAt") && loaderObr.includes("ImagecheckRoleDriver"));
assert.ok(loaderObr.includes("deRfun loaderInstallDriver(long core, long pathAt, long* size): long"));
assert.ok(loaderObr.includes("dynbindZbinDriverAt(core, size, base)"));
assert.ok(dynbindMr.includes("deRfun dynbindZbinDriverAt(long core, long size, long base): long;"));
assert.ok(dynbindObr.includes("deRfun dynbindZbinRole(long core, long size, long base, long role): long"));
assert.ok(dynbindObr.includes("ImagecheckRoleDriver"));
assert.ok(plan.includes('path.join(kernel, "Drv", "devicebus.obr")'));
assert.ok(plan.includes('path.join(kernel, "Drv", "inputhub.obr")'));
assert.ok(plan.includes('path.join(kernel, "Drv", "drvman.obr")'));

/* 2. 真实 obrc 编译 + NativeRun 功能/性能夹具。 */
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "obr-driver-kernel-"));
function compileFixture(source, output, extraSources = []) {
  const args = [
    path.join(repo, source),
    ...extraSources.map((file) => path.join(repo, file)),
    "--legacy", "-zap", "-slot", "0",
    "-I", path.join(repo, "ZerOS-PRO/Hardware/Memory"),
    "-I", path.join(repo, "ZerOS-PRO/Hardware/Motherboard"),
    "-I", path.join(repo, "ZerOS-PRO/Kernel/Drv"),
    "-I", path.join(repo, "ZerOS-PRO/Kernel/Fs"),
    "-I", path.join(repo, "ZerOS-PRO/Kernel/Proc"),
    "-I", path.join(repo, "ZerOS-PRO/Kernel/Mm"),
    "-I", path.join(repo, "Compiler/ObrCompiler/lib"),
    "-o", output,
  ];
  const result = spawnSync(compiler, args, { encoding: "utf8", timeout: 120000, windowsHide: true });
  assert.equal(result.status, 0, `fixture compile failed: ${result.stderr || result.stdout}`);
}
const sources = ["ZerOS-PRO/Kernel/Drv/devicebus.obr", "ZerOS-PRO/Kernel/Drv/inputhub.obr"];
const nativeOut = path.join(work, "native-main");
const benchOut = path.join(work, "native-bench");
compileFixture("Toolchain/fixtures/obr-driver-kernel-native.obr", nativeOut, sources);
compileFixture("Toolchain/fixtures/obr-driver-kernel-bench.obr", benchOut, sources);

const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as Run } from "./Native/NativeRun";
      import { ZerOS as State } from "./Structure/NativeState";
      import { ZerOS as Escape } from "./Enum/NativeEscape";
      export const stepNative = Run.Hardware.Cpu.stepNative;
      export const runNativeFast = Run.Hardware.Cpu.runNativeFast;
      export const NativeEscapeMove = Escape.Hardware.Cpu.NativeEscapeMove;
      export const fresh = State.Hardware.Cpu.freshNativeState;`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "obr-driver-kernel-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const runtime = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));

function makePort(image) {
  const memory = new Uint8Array(90 * 1024 * 1024);
  memory.set(image, 0);
  const port = {
    limitBit: BigInt(memory.length) * 8n,
    load: (bit) => memory[Number(bit / 8n)] ?? 0,
    store: (bit, value) => { memory[Number(bit / 8n)] = value & 255; },
    loadNumber: (bit) => memory[bit >>> 3] ?? 0,
    storeNumber: (bit, value) => { memory[bit >>> 3] = value & 255; },
    loadWide: (bit, count) => {
      if (bit < 0n || bit % 8n !== 0n) return null;
      const at = Number(bit / 8n);
      if (count < 1 || count > 8 || at + count > memory.length) return null;
      let value = 0n;
      for (let index = count - 1; index >= 0; index -= 1) {
        value = (value << 8n) | BigInt(memory[at + index] ?? 0);
      }
      return { hit: true, ok: true, value };
    },
    storeWide: (bit, count, value) => {
      if (bit < 0n || bit % 8n !== 0n) return null;
      const at = Number(bit / 8n);
      if (count < 1 || count > 8 || at + count > memory.length) return null;
      let rest = BigInt.asUintN(count * 8, value);
      for (let index = 0; index < count; index += 1) {
        memory[at + index] = Number(rest & 255n);
        rest >>= 8n;
      }
      return { hit: true, ok: true };
    },
    moveOctets: (fromBit, toBit, count) => {
      if (fromBit < 0 || toBit < 0 || (fromBit & 7) !== 0 || (toBit & 7) !== 0) return false;
      const from = fromBit / 8;
      const to = toBit / 8;
      if (from + count > memory.length || to + count > memory.length) return false;
      const copy = memory.slice(from, from + count);
      memory.set(copy, to);
      return true;
    },
    codeBuffer: image,
    codeBaseBit: 0,
  };
  return { memory, port };
}

function runFixture(state, port, maxSteps) {
  let steps = 0;
  let guards = 0;
  while (steps < maxSteps && guards < maxSteps) {
    guards += 1;
    const batch = runtime.runNativeFast(state, port, 8192);
    steps += batch.steps;
    if (batch.kind === "halt") return { kind: "halt", state, steps };
    if (batch.kind === "cont") continue;
    const before = state.rip;
    const outcome = runtime.stepNative(state, port);
    steps += 1;
    if (outcome === "halt") return { kind: "halt", state, steps };
    if (outcome === "fault") return { kind: "fault", state, steps };
    if (outcome === "syscall") return { kind: "wait", state, steps };
    if (outcome === "cont") continue;
    if (outcome !== null && typeof outcome === "object" && outcome.kind === "escape") {
      if (outcome.opcode === runtime.NativeEscapeMove) {
        const [dest, toReg, fromReg, countReg] = outcome.regs;
        const to = state.reg[toReg] ?? 0n;
        const from = state.reg[fromReg] ?? 0n;
        const countRaw = state.reg[countReg] ?? 0n;
        const signedCount = BigInt.asIntN(64, countRaw);
        if (signedCount < 0n || signedCount > 268435456n) {
          state.reg[dest] = BigInt.asUintN(64, -22n);
        } else if (signedCount === 0n) {
          state.reg[dest] = 0n;
        } else if (!port.moveOctets(Number(from), Number(to), Number(signedCount))) {
          return { kind: "fault", state, steps };
        } else {
          state.reg[dest] = signedCount;
        }
        state.rip = outcome.next;
        continue;
      }
    }
    if (state.rip === before && batch.steps === 0) {
      return { kind: "fault", state, steps };
    }
  }
  return { kind: "fault", state, steps };
}

try {
  /* 功能夹具：170/171 全操作、错误码、流式 recv/send、代次/pid 隔离、预绑定。 */
  const nativeImage = fs.readFileSync(nativeOut);
  const { port: nativePort } = makePort(nativeImage);
  const functional = runFixture(runtime.fresh(96n), nativePort, 300_000_000);
  const functionalCode = Number(BigInt.asIntN(64, functional.state.reg[0]));
  assert.equal(functional.kind, "halt", `native functional fixture stopped on fault (code ${functionalCode})`);
  assert.equal(functionalCode, 0, `native functional fixture assertion code ${functionalCode}`);

  /* 3. 内核热路径微基准：200 次 recv(DeviceBus H2G) -> submit(171) -> 读取/弹出，
     200 次 close/attach 回退切换；多次运行取中位数核对毫秒级。 */
  const benchImage = fs.readFileSync(benchOut);
  const { port: benchPort } = makePort(benchImage);
  const wallRuns = [];
  const cpuRuns = [];
  for (let run = 0; run < 3; run += 1) {
    const cpuStart = process.cpuUsage();
    const startAt = performance.now();
    const outcome = runFixture(runtime.fresh(96n), benchPort, 500_000_000);
    const elapsed = performance.now() - startAt;
    const cpu = process.cpuUsage(cpuStart);
    const code = Number(BigInt.asIntN(64, outcome.state.reg[0]));
    assert.equal(outcome.kind, "halt", `benchmark run ${run} fault (code ${code})`);
    assert.equal(code, 0, `benchmark run ${run} assertion code ${code}`);
    wallRuns.push(elapsed);
    cpuRuns.push((cpu.user + cpu.system) / 1000);
  }
  wallRuns.sort((a, b) => a - b);
  cpuRuns.sort((a, b) => a - b);
  const operations = 400;
  const medianWallMs = wallRuns[Math.floor(wallRuns.length / 2)];
  const medianCpuMs = cpuRuns[Math.floor(cpuRuns.length / 2)];
  const perOperationCpuUs = (medianCpuMs / operations) * 1000;
  console.log(`obr-driver-kernel: native functional fixture ok; benchmark 400 kernel ops median wall ${medianWallMs.toFixed(2)} ms / CPU ${medianCpuMs.toFixed(2)} ms = ${perOperationCpuUs.toFixed(2)} us CPU per kernel op (wall runs ${wallRuns.map((v) => v.toFixed(1)).join("/")} ms)`);
  /* 旧 NativeRun 夹具含 JS 解释器开销；CPU 口径仍须小于 5ms/内核 op。实际 1ms p99 由集成宿主/ZCP3 测试复核。 */
  assert.ok(perOperationCpuUs < 5000, `kernel hot path operation exceeds 5ms CPU: ${perOperationCpuUs.toFixed(2)} us`);
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}

console.log("obr-driver-kernel: DeviceBus/InputHub services, driver manager metadata/lifecycle, handover and console fallback ok");
