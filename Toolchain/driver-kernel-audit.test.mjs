/**
 * 驱动内核审计回归：
 * - DeviceBus：claim 独占/同 pid 幂等/stale 表项回收、新 claim 不重放旧队列、
 *   overflow 返回 -11、header 修复、窗口越界；
 * - InputHub：重复 attach 幂等、TS safe-integer 上界、队列满/回绕/最大帧、
 *   多端点接管保队列、端点失效与旧环回退对齐；
 * - drvman：resourceMask 门槛、重试计数/健康重置、代次切换延迟、handover 槽/代次隔离、
 *   退出 hook 与静态契约。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8").replace(/\r\n/gu, "\n");
const suffix = process.platform === "win32" ? ".exe" : "";
const compiler = process.env.OBRC ?? path.join(repo, "Compiler/ObrCompiler", `obrc${suffix}`);
assert.ok(fs.existsSync(compiler), `obrc is missing at ${compiler}`);

const devicebusObr = read("ZerOS-PRO/Kernel/Drv/devicebus.obr");
const devicebusMr = read("ZerOS-PRO/Kernel/Drv/devicebus.mr");
const inputhubObr = read("ZerOS-PRO/Kernel/Drv/inputhub.obr");
const drvmanObr = read("ZerOS-PRO/Kernel/Drv/drvman.obr");
const drvmanMr = read("ZerOS-PRO/Kernel/Drv/drvman.mr");
const serviceObr = read("ZerOS-PRO/Kernel/Sys/service.obr");
const loaderObr = read("ZerOS-PRO/Kernel/Exec/loader.obr");
const kbdObr = read("Driver/Input/kbd.obr");
const mouseObr = read("Driver/Input/mouse.obr");

/* 静态契约：真实修复点有明确落点。 */
assert.ok(devicebusObr.includes("return -16L;"), "active mailbox claim conflict returns EBUSY");
assert.ok(devicebusObr.includes("deviceBusRefreshClaims();\n  array[DbClaim] table = dbClaims();"), "claim refreshes stale entries");
assert.ok(devicebusObr.includes("long stale = -1L;"), "claim recycles stale table entries");
assert.ok(!devicebusObr.includes("不重放接管前的旧设备字节"), "claim preserves buffered mailbox data");
assert.ok(devicebusObr.includes("return -11L;\n  }\n  if (length == 0L) { return 0L; }"), "send overflow is -11");
assert.ok(devicebusObr.includes("long fixed = 0L;"), "DeviceBus init repairs existing header");
assert.ok(inputhubObr.includes("HubSafeMax = 9007199254740991L"));
assert.ok(kbdObr.includes("SafeMax = 9007199254740991L") && mouseObr.includes("SafeMax = 9007199254740991L"));
assert.ok(inputhubObr.includes("同一驱动重复 attach"), "duplicate attach is idempotent");
assert.match(inputhubObr, /long after = before \+ delta;/);

assert.ok(drvmanObr.includes("DrvMailboxResource = 1L"));
assert.ok(drvmanMr.includes("deRfun drvProcessExit(long pid): void;"));
assert.ok(serviceObr.includes("import drvman;") && serviceObr.includes("drvProcessExit(pid);"));
const metaFn = drvmanObr.slice(drvmanObr.indexOf("deRfun drvMetaHitsSlot("), drvmanObr.indexOf("deRfun drvInstanceClear("));
assert.ok(metaFn.includes("deviceBusSlotResourceMask(slot)"), "drvMetaHitsSlot checks mailbox resourceMask");
assert.ok(metaFn.includes("deviceBusSlotState(slot) != 1L"), "drvMetaHitsSlot requires present slot");
assert.ok(drvmanObr.includes("DrvHealthyTime = 20L"));
assert.ok(drvmanObr.includes("inst.startedAt = now;"));
assert.ok(!drvmanObr.includes("if (inst.started == 1L) {"), "restart success does not double count retries");
assert.ok(drvmanObr.includes("drvSuppressPid(oldPid);"));
assert.ok(drvmanObr.includes("drvIntText(inst.slotIndex)") && drvmanObr.includes("drvIntText(inst.generation)"), "handover key isolates slot/generation");
assert.ok(drvmanObr.includes("home / 8L, 272L"), "drvManage header access covers force/rollback level");
assert.ok(drvmanObr.includes("procUserAccessOk(caller, (home + 131072L) / 8L, count) == 0L"), "handover read checks output window");
assert.ok(drvmanObr.includes("drvPumpStopping();\n  drvReconcileSlots();\n  drvPumpStarts();"), "stop runs before reconcile for fast generation handoff");
assert.match(drvmanObr, /inst\.stopDeadline = inst\.handover == 1L && clkMonotonic\(&now\).*DrvStopGraceNs/, 'only handover participants use monotonic grace');
assert.match(drvmanObr, /now - inst\.stopAt >= DrvStopTimeout[\s\S]*?stamp >= inst\.stopDeadline[\s\S]*?procSignal\(inst\.pid, 9L\)/, 'batched timer ticks cannot prematurely kill a cooperating driver');
const pumpFn = drvmanObr.slice(drvmanObr.indexOf("deRfun drvManagerPump("), drvmanObr.indexOf("deRfun drvManagerInit("));
const seqGuard = pumpFn.slice(pumpFn.indexOf("if (seq != state.lastHotplug)"), pumpFn.indexOf("state.lastSlotCount"));
assert.ok(seqGuard.includes("drvIndexLoad();"), "drvIndexLoad only under hotplug seq change");
assert.equal((pumpFn.match(/drvIndexLoad\(\);/g) ?? []).length, 1, "pump does not scan VFS every dispatch");
assert.ok(loaderObr.includes("if (status != 0L) { procUnbound(core); }"), "failed dynbind unbinds core window");

/* NativeRun 夹具：编译 devicebus/inputhub 源码并执行行为断言。 */
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "driver-kernel-audit-"));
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

const auditOut = path.join(work, "audit-native");
compileFixture("Toolchain/fixtures/obr-driver-kernel-audit.obr", auditOut, [
  "ZerOS-PRO/Kernel/Drv/devicebus.obr",
  "ZerOS-PRO/Kernel/Drv/inputhub.obr",
]);

/* drvman 夹具：用内存 NAS/进程/装载桩驱动真实的驱动管理器状态机。 */
const stubDir = path.join(work, "stubs");
fs.mkdirSync(stubDir, { recursive: true });
fs.writeFileSync(path.join(stubDir, "drvman_nas_stub.mr"), `namespace obr {
namespace nas {
deRfun stat64(string path, long* kind, long* size): long;
deRfun open(string path, long mode, long* handle): long;
deRfun close(long handle): long;
deRfun read(long handle, long offset, long address, long count, long* got): long;
}
}
`);
fs.writeFileSync(path.join(stubDir, "drvman_os_stub.mr"), `namespace obr {
namespace os {
deRfun schedule(long core): void;
deRfun dwell(long milliseconds): void;
}
}
`);
const drvmanProbe = path.join(work, "drvman-audit.obr");
fs.writeFileSync(
  drvmanProbe,
  read("ZerOS-PRO/Kernel/Drv/drvman.obr")
    .replace("import obr.sys.nas;", "import drvman_nas_stub;")
    .replace("import obr.sys.os;", "import drvman_os_stub;"),
);
const managerOut = path.join(work, "manager-native");
{
  const args = [
    path.join(repo, "Toolchain/fixtures/obr-driver-manager-audit.obr"),
    path.join(repo, "ZerOS-PRO/Kernel/Drv/devicebus.obr"),
    path.join(repo, "ZerOS-PRO/Kernel/Drv/inputhub.obr"),
    drvmanProbe,
    "--legacy", "-zap", "-slot", "0",
    "-I", stubDir,
    "-I", path.join(repo, "ZerOS-PRO/Hardware/Memory"),
    "-I", path.join(repo, "ZerOS-PRO/Hardware/Motherboard"),
    "-I", path.join(repo, "ZerOS-PRO/Kernel/Drv"),
    "-I", path.join(repo, "ZerOS-PRO/Kernel/Fs"),
    "-I", path.join(repo, "ZerOS-PRO/Kernel/Fs/vfs"),
    "-I", path.join(repo, "ZerOS-PRO/Kernel/Proc"),
    "-I", path.join(repo, "ZerOS-PRO/Kernel/Mm"),
    "-I", path.join(repo, "ZerOS-PRO/Kernel/Sched"),
    "-I", path.join(repo, "ZerOS-PRO/Kernel/Exec"),
    "-I", path.join(repo, "ZerOS-PRO/Kernel/Sys"),
    "-I", path.join(repo, "ZerOS-PRO/Kernel/Init"),
    "-I", path.join(repo, "ZerOS-PRO/Kernel/Obj"),
    "-I", path.join(repo, "Compiler/ObrCompiler/lib"),
    "-o", managerOut,
  ];
  const result = spawnSync(compiler, args, { encoding: "utf8", timeout: 120000, windowsHide: true });
  assert.equal(result.status, 0, `manager fixture compile failed: ${result.stderr || result.stdout}`);
}

const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as Run } from "./Native/NativeRun";
      import { ZerOS as State } from "./Structure/NativeState";
      import { ZerOS as Escape } from "./Enum/NativeEscape";
      export const stepNative = Run.Hardware.Cpu.stepNative;
      export const runNativeFast = Run.Hardware.Cpu.runNativeFast;
      export const NativeEscapeMove = Escape.Hardware.Cpu.NativeEscapeMove;
      export const NativeEscapeDwell = Escape.Hardware.Cpu.NativeEscapeDwell;
      export const NativeEscapeQuery = Escape.Hardware.Cpu.NativeEscapeQuery;
      export const NativeEscapeSchedule = Escape.Hardware.Cpu.NativeEscapeSchedule;
      export const fresh = State.Hardware.Cpu.freshNativeState;`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "driver-kernel-audit-entry.ts",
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
  return {
    memory,
    port: {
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
    },
  };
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
      if (outcome.opcode === runtime.NativeEscapeDwell) {
        state.rip = outcome.next;
        continue;
      }
      if (outcome.opcode === runtime.NativeEscapeQuery) {
        const [dest] = outcome.regs;
        state.reg[dest] = 0n;
        state.rip = outcome.next;
        continue;
      }
      if (outcome.opcode === runtime.NativeEscapeSchedule) {
        state.rip = outcome.next;
        continue;
      }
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
  const image = fs.readFileSync(auditOut);
  const { port } = makePort(image);
  const outcome = runFixture(runtime.fresh(96n), port, 300_000_000);
  const code = Number(BigInt.asIntN(64, outcome.state.reg[0]));
  assert.equal(outcome.kind, "halt", `audit fixture stopped on fault (code ${code}, rip ${outcome.state.rip}, steps ${outcome.steps})`);
  assert.equal(code, 0, `audit fixture assertion code ${code}`);
  console.log("driver-kernel-audit: DeviceBus claim isolation/overflow/window/table + InputHub strict/queue/takeover ok");

  const managerImage = fs.readFileSync(managerOut);
  const { port: managerPort } = makePort(managerImage);
  const managerOutcome = runFixture(runtime.fresh(96n), managerPort, 300_000_000);
  const managerCode = Number(BigInt.asIntN(64, managerOutcome.state.reg[0]));
  assert.equal(managerOutcome.kind, "halt", `manager fixture stopped on fault (code ${managerCode}, rip ${managerOutcome.state.rip}, steps ${managerOutcome.steps})`);
  assert.equal(managerCode, 0, `manager fixture assertion code ${managerCode}`);
  console.log("driver-kernel-audit: drvman resourceMask/priority/retry/healthy-reset/hotplug-latency/handover-isolation/exit-hook ok");
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
