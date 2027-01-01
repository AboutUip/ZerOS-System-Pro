/**
 * W15 cold boot regression: dependency-ordered device readiness ledger with
 * per-device flags, independent diagnostic boot branch (check + fault camera),
 * and error screen that stops the firmware pen first, uses published panel
 * dimensions, draws ASCII, and renders Chinese once the font face is ready.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { diagnosticBootRequested, syncZxd2Fixture } from "../ZerOS-PRO/Hardware/Nas/Server/provision.mjs";
import { bundle, compile, ram, runtimeSource } from "./zcp3-migration-fixture.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");

const start = read("ZerOS-PRO/Kernel/Init/start.obr");
const handoff = read("ZerOS-PRO/Kernel/Init/handoff.obr");
const handoffMr = read("ZerOS-PRO/Kernel/Init/handoff.mr");
const readinessMr = read("ZerOS-PRO/Kernel/Init/readiness.mr");
const readiness = read("ZerOS-PRO/Kernel/Init/readiness.obr");
const errMr = read("ZerOS-PRO/Kernel/Init/errscreen.mr");
const errScreen = read("ZerOS-PRO/Kernel/Init/errscreen.obr");
const bootLog = read("ZerOS-PRO/Kernel/Init/bootlog.obr");
const zxd2Driver = read("ZerOS-PRO/Kernel/Drv/zxd2.obr");
const board = read("ZerOS-PRO/Hardware/Motherboard/Host/BoardDispatch.ts");
const query = read("ZerOS-PRO/Hardware/Motherboard/Host/HardwareQuery.ts");
const errorPictureSource = read("ZerOS-PRO/Hardware/Motherboard/Host/ErrorPicture.ts");

/* Run the real readiness ledger; logging is the only stubbed dependency. */
const init = path.join(repo, "ZerOS-PRO/Kernel/Init");
const { bytes: readinessImage } = compile(`import readiness;
deRfun bootLogNum(string label, long value): long { return 0L; }
deRfun main(): int {
  readinessReset(0L, ReadyMaskAll, 12L);
  for (long id = 0L; id < ReadyDev::Count; id++) {
    if (readinessBegin(id) != 1L) return 1;
    readinessMark(id, 0L);
  }
  if (readinessReadyMask() != ReadyMaskAll) return 2;
  readinessReset(1L, ReadyMaskDiagnostic, 12L);
  readinessWave(1L);
  if (readinessBegin(ReadyDev::Trap) != 1L) return 3;
  readinessMark(ReadyDev::Trap, 0L);
  if (readinessBegin(ReadyDev::Cpu) != 1L) return 4;
  readinessMark(ReadyDev::Cpu, -5L);
  if (readinessBegin(ReadyDev::Sched) != 0L) return 5;
  if (readinessBegin(ReadyDev::Zxd2) != 0L) return 6;
  readinessResult(-5L);
  return 0;
}`, ["--freestanding", "-I", init, path.join(init, "readiness.obr")]);
const { ZbinRuntime } = await bundle(runtimeSource);
// The readiness ledger contains 80 tightly packed u64 words.
const ledger = Buffer.alloc(80 * 8);
const target = new ZbinRuntime({ extraMappings: [ram(78757500n, ledger)] })
  .loadExecutable(readinessImage, { supervisor: true });
const run = target.runSlice(1_000_000);
assert.equal(run.kind, "halt", `${run.fault?.message} address=${run.fault?.address}`);
assert.equal(target.core.getRegister(0), 0n, "readiness scenario exit");
const slot = (index) => ledger.readBigInt64LE(index * 8);
assert.deepEqual(Array.from({ length: 11 }, (_, i) => slot(i)),
  [0x52454144314c3630n, 1n, 1n, 12n, 1n, 24n, 1n, 1n, 1n, 16744575n, -5n]);
assert.equal(slot(16 + 2), -5n, "CPU failure is published");
assert.equal(slot(16 + 3), -3n, "dependent scheduler is skipped");
assert.equal(slot(16 + 9), -2n, "unselected ZXD2 is left untouched");
assert.equal(slot(48 + 3), 1n << 2n, "scheduler depends on CPU");

/* 1. Readiness ledger: deterministic dependency bitmasks, per-device status, waves. */
assert.ok(readinessMr.includes("Magic = 0x52454144314C3630"), "readiness record has a stable magic");
assert.ok(readinessMr.includes("Base = 78757500"), "readiness record has a shared address");
assert.ok(readinessMr.includes("StatusBase = 16") && readinessMr.includes("DepBase = 48"),
  "readiness record separates device statuses from dependency masks");
const allMask = (1n << 24n) - 1n;
const diagMask = 0x7fn | 0xff8000n;
assert.ok(readinessMr.includes("ReadyMaskAll = 16777215L"), "normal boot selects all 24 devices");
assert.ok(readinessMr.includes("ReadyMaskDiagnostic = 16744575L"), "diagnostic boot selects only core devices plus Rng");
assert.equal(Number(diagMask), 16744575);
assert.equal(Number(allMask), 16777215);
assert.ok(readiness.includes("if (id == (long)ReadyDev::Trap) { return 0L; }"));
assert.ok(readiness.includes("if (id == (long)ReadyDev::Vm) { return 1L << (long)ReadyDev::Trap; }"));
assert.ok(readiness.includes("if (id == (long)ReadyDev::Cpu) { return 1L << (long)ReadyDev::Trap; }"));
assert.ok(readiness.includes("if (id == (long)ReadyDev::Sched) { return 1L << (long)ReadyDev::Cpu; }"));
assert.ok(readiness.includes("if (id == (long)ReadyDev::Zxd2)"));
assert.ok(readiness.includes("(1L << (long)ReadyDev::Zirq) | (1L << (long)ReadyDev::IrqDispatch)"));
assert.ok(readiness.includes("if (id == (long)ReadyDev::Fd) { return 1L << (long)ReadyDev::Vfs; }"));
assert.ok(readiness.includes("if (id == (long)ReadyDev::Proc)"));
assert.ok(readiness.includes("(1L << (long)ReadyDev::Cpu) | (1L << (long)ReadyDev::Sched) | (1L << (long)ReadyDev::Fd)"));
assert.ok(readiness.includes("if (id == (long)ReadyDev::Console)"));
assert.ok(readiness.includes("if (id == (long)ReadyDev::Conline) { return 1L << (long)ReadyDev::Console; }"));
assert.ok(readiness.includes("if (id == (long)ReadyDev::Session)"));
assert.ok(readiness.includes("readyStore((long)ReadyLayout::StatusBase + id, ReadyNotRun);"));
assert.ok(readiness.includes("readyStore((long)ReadyLayout::DepBase + id, readinessDeps(id));"));
assert.ok(readiness.includes("if (readinessDepOk(id) != 1L) {"));
assert.ok(readiness.includes("readinessSkip(id);"));
assert.ok(readiness.includes("readyStore((long)ReadyLayout::StatusBase + id, code);"));
assert.ok(readiness.includes("if (code == ReadyOk)"));
assert.ok(readiness.includes("readyStore((long)ReadyLayout::Wave, wave);"));
assert.ok(!readiness.includes("import trap;") && !readiness.includes("import vfs;"),
  "readiness ledger does not call device init functions itself");

/* 2. Normal init is wave-batched with dependency checks and non-zero failure defaults. */
assert.ok(start.includes("import readiness;") && start.includes("import errscreen;"));
for (const marker of ["long ti = -1000L;", "long vi = -1000L;", "long cpi = -1000L;", "long zqi = -1000L;",
  "long zxi = -1000L;", "long gpi = -1000L;", "long di = -1000L;", "long li = -1000L;", "long ssi = -1000L;"]) {
  assert.ok(start.includes(marker), `initializePlan failure default present: ${marker}`);
}
const planSource = start.slice(start.indexOf("deRfun initializePlan(long mode"), start.indexOf("deRfun initialize(): long {"));
const waveMacros = [...planSource.matchAll(/readinessWave\((\d+)L\);/gu)].map((match) => Number(match[1]));
assert.deepEqual(waveMacros, Array.from({ length: 12 }, (_, index) => index),
  "twelve deterministic waves are emitted in order");
const beginDevices = [...planSource.matchAll(/readinessBegin\(ReadyDev::(\w+)\)/gu)].map((match) => match[1]);
for (const name of ["Trap", "Vm", "Cpu", "Sched", "Clock", "Vfs", "Rng", "Zirq", "IrqDispatch", "Zxd2",
  "Zbar", "Zdma", "Ziommu", "Nic", "Gpu", "Fd", "Ptty", "Proc", "Console", "Conline", "Lockdep",
  "Audit", "Auth", "Session"]) {
  assert.ok(beginDevices.includes(name), `device ${name} goes through readinessBegin`);
}
assert.equal(beginDevices.length, 24);
function waveSlice(wave) {
  const from = planSource.indexOf(`readinessWave(${wave}L);`);
  const next = planSource.indexOf(`readinessWave(${wave + 1}L);`, from + 1);
  assert.ok(from >= 0 && (next < 0 || next > from), `wave ${wave} appears`);
  return planSource.slice(from, next < 0 ? planSource.length : next);
}
assert.ok((waveSlice(1).match(/readinessBegin/g) ?? []).length === 2, "Vm and Cpu are batched in wave 1");
assert.ok((waveSlice(7).match(/readinessBegin/g) ?? []).length === 6, "Zxd2/Zbar/Zdma/Ziommu/Nic/Gpu are batched in wave 7");
assert.ok((waveSlice(11).match(/readinessBegin/g) ?? []).length === 4, "lockdep/audit/auth/session are batched in wave 11");
assert.ok(start.includes("if (readinessReadyMask() == selection && (mode != 0L || (ti == 0L && vi == 0L && pi == 0L && si == 0L && cpi == 0L && sl == 0L && sc >= 3L"));
assert.ok(start.includes("&& li == 0L && lk == 0L && ad == 0L && ai == 0L && ssi == 0L)))"));
assert.ok(start.includes('deRfun initialize(): long {\n  return initializePlan(0L, ReadyMaskAll, ReadyWaves);\n}'));
assert.ok(start.includes("deRfun diagnosticInitialize(): long {\n  return initializePlan(1L, ReadyMaskDiagnostic, ReadyWaves);\n}"));
assert.ok(!start.includes('obr::nas::stat("/boot/diagnostics"') || start.indexOf("bootDiagMode") < start.indexOf("deRfun initializePlan"),
  "diagnostic trigger is read before normal device initialization");

/* 3. Diagnostic boot branch is selected before normal init and isolated from it. */
const mainStart = start.indexOf("deRfun main(): int {");
const mainBody = start.slice(mainStart);
const diagCall = mainBody.indexOf("long diag = bootDiagMode();");
const initCall = mainBody.indexOf("long result = initialize();");
assert.ok(diagCall >= 0 && initCall > diagCall, "diagnostic mode check precedes normal initialize()");
assert.ok(mainBody.indexOf("if (diag != 0L)", diagCall) < initCall, "diagnostic branch bypasses normal initialize");
assert.ok(mainBody.includes("return diagnosticBoot(diag);"));
assert.ok(start.includes("deRfun bootDiagMode(): long"));
assert.ok(start.indexOf('obr::nas::stat("/boot/diagnostics"') > start.indexOf("deRfun bootDiagMode"));
const diagBoot = start.slice(start.indexOf("deRfun diagnosticBoot(long mode): int {"), start.indexOf("deRfun main(): int {"));
assert.ok(diagBoot.includes("readinessReset(2L, 1L << ReadyDev::Trap, 1L);"));
assert.ok(diagBoot.includes("errorScreenShow(2L, ti);"));
assert.ok(diagBoot.includes("long result = diagnosticInitialize();"));
assert.ok(diagBoot.includes("long zxd = zxd2DiagInit();"));
assert.ok(diagBoot.includes("screenCode = bootCheck(readinessStatus(ReadyDev::Trap));"));
assert.ok(diagBoot.includes("errorScreenShow(3L, screenCode);"));
assert.ok(diagBoot.includes("handoffStopPen();"));
assert.ok(!diagBoot.includes("terminalBoot()") && !diagBoot.includes("dispatchLoop()"),
  "diagnostic boot never starts normal terminal/session/dispatch");
const initializeWrapper = start.slice(start.indexOf("deRfun initialize(): long {"), start.indexOf("/* 诊断启动的独立初始化"));
assert.ok(!initializeWrapper.includes("bootCheck"), "normal initialize wrapper no longer runs bootCheck after full init");

/* Boot log uses the standard guest /tmp directory, not the /temp fixture area. */
assert.ok(bootLog.includes('obr::nas::open("/tmp/boot.log"'), "bootlog writes /tmp/boot.log");
assert.equal(bootLog.includes("/temp/boot.log"), false, "bootlog no longer writes /temp/boot.log");
assert.ok(errScreen.includes("log: /tmp/boot.log"), "error screen shows /tmp/boot.log");
assert.equal(errScreen.includes("log: /temp/boot.log"), false, "error screen no longer shows /temp/boot.log");

/* ZXD2 fixture-heavy checks only run in diagnostic boot; normal boot and
   provisioning must not create the 512 MiB file or /tmp/zxd2-data.txt. */
assert.ok(zxd2Driver.includes("deRfun zxd2InitMode(long full): long"));
assert.ok(zxd2Driver.includes("deRfun zxd2Init(): long"));
assert.ok(zxd2Driver.includes("deRfun zxd2DiagInit(): long"));
assert.ok(zxd2Driver.includes("if (full != 0L)"));
{
  const policyRoot = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-zxd2-policy-"));
  try {
    fs.mkdirSync(path.join(policyRoot, "boot"), { recursive: true });
    fs.mkdirSync(path.join(policyRoot, "tmp"), { recursive: true });
    fs.writeFileSync(path.join(policyRoot, "tmp", "big512.bin"), "placeholder");
    fs.writeFileSync(path.join(policyRoot, "tmp", "zxd2-data.txt"), "hello zxd2");
    assert.equal(diagnosticBootRequested(policyRoot), false);
    assert.equal(syncZxd2Fixture(policyRoot), false);
    assert.equal(fs.existsSync(path.join(policyRoot, "tmp", "big512.bin")), false, "normal root drops big512 fixture");
    assert.equal(fs.existsSync(path.join(policyRoot, "tmp", "zxd2-data.txt")), false, "normal root drops zxd2 data fixture");
    fs.writeFileSync(path.join(policyRoot, "boot", "diagnostics"), Buffer.from([1]));
    assert.equal(diagnosticBootRequested(policyRoot), true);
    fs.writeFileSync(path.join(policyRoot, "boot", "diagnostics"), Buffer.from([2]));
    assert.equal(diagnosticBootRequested(policyRoot), false, "fault-screen mode is not full diagnostic boot");
  } finally {
    fs.rmSync(policyRoot, { recursive: true, force: true });
  }
}

/* 4. Error path stops firmware pen before drawing; error screen uses published panel dims. */
for (const [name, offset] of Object.entries({ FirmwareLoaded: 744, FirmwareStop: 784, FirmwareStopped: 792,
  FirmwareStage: 912 })) {
  assert.ok(handoffMr.includes(`const long ${name} = ${offset}L;`), `${name} is a byte offset`);
}
assert.doesNotMatch(handoffMr, /\bFirmwareBreak\b|=\s*824L\s*;/u, "handoff has no host interrupt flag");
assert.ok(handoffMr.includes("deRfun handoffStopPen(): void;"));
const stopFn = handoff.slice(handoff.indexOf("deRfun handoffStopPen(): void {"), handoff.indexOf("deRfun handoffFinish"));
const stopWrite = stopFn.indexOf("*stop = 1L;");
const stopWait = stopFn.indexOf("while (*ack == 0L)");
assert.ok(stopWrite >= 0 && stopWait > stopWrite, "stop pen writes FirmwareStop before waiting FirmwareStopped");
const finishFn = handoff.slice(handoff.indexOf("deRfun handoffFinish"));
assert.ok(finishFn.indexOf("handoffStopPen();") < finishFn.indexOf("errorScreenShow(1L, pid);"),
  "failure path stops pen before drawing error screen");
assert.ok(!handoff.includes('obr::ui::text(8L, 8L, 16L, "Boot failed'));
assert.ok(errScreen.includes("import board;"), "error screen imports board query declarations");
assert.ok(errScreen.includes("query(4L, field, 0L)"),
  "panel width/height are queried from published panel seat 4 through ordinary Obr query");
assert.ok(errScreen.includes("ErrorField::PanelWidth") && errScreen.includes("ErrorField::PanelHeight"));
assert.ok(errScreen.includes("memory::load64(FirmwareStop)") && errScreen.includes("memory::load64(FirmwareStopped)"),
  "error screen records firmware pen stop request and ack");
assert.ok(errScreen.includes("if (face > 0L)"));
assert.ok(errScreen.includes('string cjk = "系统启动失败 请检查日志";'));
assert.ok(errScreen.indexOf("if (face > 0L) {") < errScreen.indexOf("chinese = errorChinese(face"));
assert.ok(errScreen.includes("obr::font::select(face, x, baseline);"));
assert.ok(errScreen.includes("obr::font::draw(MachineFontBaseBytes, count);"));
assert.ok(errScreen.includes("obr::ui::clear(ErrorBackground, 255L);"));
assert.ok(errScreen.includes("obr::ui::text(x, y, size, text, ink, 255L);"));
assert.ok(errScreen.includes("obr::ui::glyph(48L + digit, x, y, size, ink, 255L);"));
assert.ok(errScreen.includes("obr::ui::present();"));
assert.ok(errMr.includes("Base = 78758750") && errMr.includes("Magic = 0x45525231573135"));
assert.ok(errMr.includes("PenStopRequested = 10") && errMr.includes("PenStoppedAck = 11"));
assert.ok(errMr.includes("ChineseFirst = 9") && errMr.includes("ChineseCount = 8"));

/* 5. Host fault path uses published panel info and stops pen before runFaultPicture. */
assert.ok(query.includes("export function panelInfo()"));
assert.ok(query.includes("return { width: panelWidth, height: panelHeight, hertz: panelHertz };"));
const showFault = board.slice(board.indexOf("async function stopFirmwarePen()"), board.indexOf("function showError("));
// The motherboard's shared-word helpers still take physical bus bit coordinates.
assert.ok(showFault.includes("readSharedWord(6336n)") && showFault.includes("readSharedWord(5952n)"));
assert.ok(showFault.includes("writeSharedWord(6272n, 1n)"));
const penWrite = showFault.indexOf("writeSharedWord(6272n, 1n)");
const penWait = showFault.indexOf("readSharedWord(6336n) === 1n", penWrite);
const penDeadline = showFault.indexOf("const deadline = Date.now() + 1000;");
assert.ok(penWrite >= 0 && penWait > penWrite && penDeadline > penWrite,
  "host stopFirmwarePen requests stop then waits for firmware ack");
const showFaultBody = showFault.slice(showFault.indexOf("function showFault("));
assert.ok(showFaultBody.includes("const panel = panelInfo();"));
assert.ok(showFaultBody.includes("panel.width >= 320 && panel.height >= 240 ? panel.width : gpu.width"));
assert.ok(showFaultBody.includes("errorPicture(placed, width, height)"));
const stopCall = showFaultBody.indexOf("stopFirmwarePen()");
const pictureCall = showFaultBody.indexOf("runFaultPicture(lines)");
assert.ok(stopCall >= 0 && pictureCall > stopCall, "host fault path stops firmware pen before drawing");
assert.ok(!board.includes("const lines = errorPicture(placed, gpu.width, gpu.height);"),
  "host fault path no longer hardcodes GPU info over published panel");

/* 6. Executable ErrorPicture check at published frame size: ASCII only, panel-sized. */
const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as Fault } from "./Cpu/Structure/FaultRecord";
      import { ZerOS as Picture } from "./Motherboard/Host/ErrorPicture";
      export const fault = Fault.Hardware.Cpu;
      export const picture = Picture.Hardware.Motherboard;`,
    resolveDir: path.resolve(repo, "ZerOS-PRO/Hardware"),
    sourcefile: "w15-error-picture-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const record = module.fault.faultFromText("privileged instruction", 3, 123456789, "gate", "at frame 0", 7, ["pc=1"], 42n, 99n);
const lines800 = module.picture.errorPicture(record, 800, 600);
const lines640 = module.picture.errorPicture(record, 640, 480);
assert.ok(lines800.includes("place r3, 800") && lines800.includes("place r4, 600"), "error picture uses 800x600 frame");
assert.ok(!lines800.includes("place r3, 640") || !lines800.includes("place r4, 480"), "800x600 frame is not fixed 640x480");
assert.ok(lines800.includes("gpu.present") && lines800.includes("halt"));
assert.ok(lines800.some((line) => line.includes("gpu.glyph")));
assert.ok(lines800.every((line) => /^[\x20-\x7e]*$/u.test(line)), "error picture text lines remain printable ASCII");
const glyphValues = [];
for (let index = 0; index < lines800.length; index += 1) {
  if (lines800[index] === "gpu.glyph r7, r1") {
    const previous = lines800[index - 1] ?? "";
    const match = /^place r1, (\d+)$/u.exec(previous);
    if (match !== null) glyphValues.push(Number(match[1]));
  }
}
assert.ok(glyphValues.length > 20, "error picture emits glyph codes");
assert.ok(glyphValues.every((code) => code >= 0x20 && code <= 0x7e), "error picture glyph codes stay in ASCII range");
assert.notDeepEqual(lines800, lines640, "published panel size changes error picture layout");
assert.ok(errorPictureSource.includes(".charAt(col)") && errorPictureSource.includes("asciiText"));

console.log("w15-boot-readiness: ZCP3 readiness ledger, diagnostic selection and failure propagation; isolated provisioning and host error-picture checks");
