/**
 * W39 D1 closure regression (static + host contract wiring).
 *
 * Closes the remaining D1 boundaries above the W33/W34 slices:
 * - AP reseat accepts ZBIN through shared ImageContract/ZbinImage planning and
 *   keeps candidate construction before old core release;
 * - guest ZBIN archive objects are structurally validated (member framing,
 *   unique UTF-8 names, no slash/nesting, complete kind 4 objects);
 * - guest external-library binding preflights every required library/export
 *   before staging so a later failure cannot leak earlier staged libraries;
 * - ZCP3 svc adds common stat/lseek operations through the same supervisor
 *   bridge;
 * - install media/release integrity shares ImageContract for ZBIN/ZZAP plus
 *   dependency-aware ZBIN rootfs closure, and sandbox/provisioning keep the
 *   single generated effective imageBytes budget without shrink/slot tail caps.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");

const cpuRuntime = read("ZerOS-PRO/Hardware/Cpu/Bootstrap/CpuRuntime.ts");
const cpuDispatch = read("ZerOS-PRO/Hardware/Cpu/Host/CpuDispatch.ts");
const imageContract = read("ZerOS-PRO/Hardware/Cpu/Native/ImageContract.ts");
const sandbox = read("ZerOS-PRO/Hardware/Sandbox/Bootstrap/SandboxRuntime.ts");
const imagecheck = read("ZerOS-PRO/Kernel/Exec/imagecheck.obr");
const dynbind = read("ZerOS-PRO/Kernel/Exec/dynbind.obr");
const systemLoader = read("ZerOS-PRO/System/Loader/loader.obr");
const provisionImages = read("ZerOS-PRO/Hardware/Nas/Server/provision-images.mjs");
const releaseCheck = read("Toolchain/release-check.mjs");
const releaseIntegrity = read("Toolchain/release-integrity.mjs");
const hostBridge = read("Toolchain/image-contract-host.mjs");

/* 1. AP/core reseat accepts ZBIN with shared ImageContract/budget and atomic preflight. */
const reseatBlock = cpuDispatch.slice(cpuDispatch.indexOf('if (op === "reseatAp")'), cpuDispatch.indexOf('if (op === "zbinState")'));
assert.ok(reseatBlock.includes('inspection.format === "ZNB1"'), "legacy ZNB1 reseat path remains");
assert.ok(reseatBlock.includes('inspection.format === "ZBIN"'), "reseatAp accepts ZBIN AP/core images");
assert.ok(reseatBlock.includes("nativeInstallTestZbinImage(gate, 3n, image)"), "ZBIN AP image installs through dedicated atomic bridge");
assert.ok(reseatBlock.includes("nativeApBootDirect(gate, 3)"), "ZBIN AP boots through shared AP entry");
assert.ok(reseatBlock.includes("supervisorOrdinal()"), "AP reseat resolves the active gate core");
assert.ok(reseatBlock.includes("inspection.kind !== 1"), "ZBIN AP reseat restricts to executable kind 1");
assert.ok(reseatBlock.includes("inspection.zbin === null || inspection.plan === null"), "ZBIN AP reseat uses parsed image and load plan");
assert.ok(reseatBlock.includes("image.length > ImageOctetLimit"), "reseat still enforces effective imageBytes budget");
assert.ok(reseatBlock.includes("zcp3: report"), "reseat reports readonly mapping/core state");
assert.ok(reseatBlock.includes("dataHex"), "reseat surfaces AP DATA evidence");
assert.ok(cpuRuntime.includes("export async function nativeInstallTestZbinImage("));
const apInstallStart = cpuRuntime.indexOf("export async function nativeInstallTestZbinImage(");
const apInstallEnd = cpuRuntime.indexOf("/** 目标核心的 timer 固定入口", apInstallStart);
const apInstall = cpuRuntime.slice(apInstallStart, apInstallEnd);
const apBuild = apInstall.indexOf("buildZbinInstallation(");
const apRelease = apInstall.indexOf("await nativeRelease(ordinal, target)");
assert.ok(apBuild >= 0 && apRelease > apBuild, "ZBIN AP candidate builds before old core release");
assert.ok(cpuRuntime.includes("async function nativeApBootDirectZcp3("));
assert.ok(cpuRuntime.includes("if (core.zcp3 !== null) return await nativeApBootDirectZcp3(ordinal, cpu, core);"));
assert.ok(cpuRuntime.includes("boundOrigin: bigint = targetCore.boundOrigin"));
assert.ok(cpuRuntime.includes("boundLength: bigint = targetCore.boundLength"));
const zcp3ApStart = cpuRuntime.indexOf("async function nativeApBootDirectZcp3(");
const zcp3ApEnd = cpuRuntime.indexOf("/** 启动已装入的 AP", zcp3ApStart);
const zcp3Ap = cpuRuntime.slice(zcp3ApStart, zcp3ApEnd);
assert.ok(zcp3Ap.includes("report.halted") && zcp3Ap.includes("report.faulted") && zcp3Ap.includes("report.retired <= 0"),
  "ZCP3 AP boot requires clean halt with retired instructions");

/* 2. Guest ZBIN archive/object structural validation. */
assert.ok(imagecheck.includes("deRfun imagecheckZbinArchive("));
assert.ok(imagecheck.includes("deRfun imagecheckArchiveDup("));
assert.ok(imagecheck.includes("return imagecheckZbinArchive(base, membersAt, membersSize);"));
const archiveBlock = imagecheck.slice(imagecheck.indexOf("deRfun imagecheckZbinArchive("), imagecheck.indexOf("/* Strict ZBIN v1 validation"));
for (const needle of ["nameLength <= 0L", "imagecheckUtf8(", "== 47L", "imagecheckArchiveDup(", "objectLength <= 0L", "imagecheck16(memberBase, 6L) != 4L", "imagecheckZbin(memberBase, objectLength, ImagecheckRoleAny)", "members < 1L"]) {
  assert.ok(archiveBlock.includes(needle), `archive validator enforces ${needle}`);
}

/* 3. Library attach ordering: preflight all required modules before staging/attach. */
const dynStart = dynbind.indexOf("deRfun dynbindZbinRole(");
const dynEnd = dynbind.indexOf("deRfun dynbindZbinAt(", dynStart);
const dynBody = dynbind.slice(dynStart, dynEnd);
const preflight = dynBody.indexOf("dynCheckZbin(size, base, strAt, strSize, symAt, symSize, dynEntry(size, index))");
const firstAttach = dynBody.indexOf("dynReadZbin(size, core, base");
assert.ok(dynbind.includes("deRfun dynCheckZbin("));
assert.ok(dynbind.includes("return dynbindZbinRole(core, size, base, ImagecheckRoleExec);"), "dynbindZbinAt delegates to shared ZBIN role binder");
assert.ok(preflight >= 0 && firstAttach > preflight, "dynbind preflights every required library before staging any");
const sysStart = systemLoader.indexOf("deRfun bindZbinLibs(");
const sysEnd = systemLoader.indexOf("/* 读已经装上的那份映像", sysStart);
const sysBody = systemLoader.slice(sysStart, sysEnd);
const sysPreflight = sysBody.indexOf("pullAt(path, &probeSize)");
assert.ok(sysPreflight >= 0, "System Loader preflights ZBIN libraries before attach");
assert.ok(sysBody.indexOf("bindOne(core, home, index)") > sysPreflight, "System Loader preflight precedes bind/attach");

/* 4. ZCP3 svc common syscall extensions: stat (9) and lseek (10). */
assert.ok(cpuRuntime.includes("op === 9 || op === 10"), "ZCP3 svc supports stat/lseek");
assert.ok(cpuRuntime.includes("if (op === 9) return 72n;"), "ZCP3 stat requires 72-byte output");
assert.ok(cpuRuntime.includes("if (inTotal !== 16n)"), "ZCP3 lseek requires 16-byte offset/whence input");
assert.ok(cpuRuntime.includes("zcp3ReadU64(lseekInput, 8) > 2n"), "ZCP3 lseek validates whence locally before staging");
assert.ok(cpuRuntime.includes('"stat path is invalid"'), "ZCP3 stat validates path input");
assert.ok(cpuRuntime.includes('"lseek whence is invalid"'), "ZCP3 lseek validates whence");
assert.ok(cpuRuntime.includes("case 9:") && cpuRuntime.includes("case 10:"), "ZCP3 svc prepare/reply implement stat/lseek");

/* 5. Shared ImageContract across sandbox/provisioning/install media; no legacy ZBIN reject. */
assert.ok(imageContract.includes("export const ImageBudgetOctets = Machine.ImageBudgetOctets;"));
assert.ok(sandbox.includes("ImageContractRoot.Hardware.Cpu.ImageBudgetOctets"), "sandbox default budget derives from MachineSpec");
assert.ok(sandbox.includes('role: "exec"') && sandbox.includes("maxEffectiveImageBytes: BigInt(imageBytesMax)"),
  "sandbox validateImage shares executable role/budget checks");
assert.ok(!sandbox.includes("33554432") && !sandbox.includes("16777216"), "sandbox has no duplicated 32/16 MiB image shrink caps");
assert.ok(provisionImages.includes("export function inspectProvisionedImages("));
assert.ok(provisionImages.includes("validateZbinRootfs") && provisionImages.includes("maxEffectiveImageBytes: budget"));
assert.ok(releaseCheck.includes("inspectProvisionedImages(rootfsDir, { required: true })"), "install media uses dependency-aware provisioning closure");
assert.ok(releaseIntegrity.includes("inspectImageBytes"), "release integrity shares ImageContract parsing");
assert.ok(releaseIntegrity.includes('format: "ZBIN"') && releaseIntegrity.includes('format: "ZZAP"'));
assert.ok(releaseIntegrity.includes('(image.format === "ZPB1" || image.format === "ZBIN") && image.kind === 2'),
  "install media accepts shared ZBIN libraries");
assert.ok(releaseIntegrity.includes('image.format === "ZBIN" && image.kind === 3'), "install media accepts ZBIN driver kind 3");
assert.ok(releaseIntegrity.includes('image.format !== "ZBIN" && image.format !== "ZZAP"'), "firmware install media accepts ZBIN/ZZAP executables");
assert.ok(hostBridge.includes("inspectImage"), "host bridge bundles the shared product ImageContract");

/* Budget ceiling is the single generated value in sandbox contract bridge. */
assert.ok(hostBridge.includes("imageBudgetOctets()"));
assert.ok(!releaseCheck.includes("33554432") && !releaseCheck.includes("16777216"), "install media has no legacy 32/16 MiB cap");

console.log(
  "w39-d1close: ZBIN AP reseat through ImageContract/atomic pre-release build, guest archive/object validation, " +
    "library preflight before staging, ZCP3 svc stat/lseek, shared sandbox/provisioning/install-media contract ok",
);
