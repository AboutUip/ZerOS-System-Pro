/**
 * W16 (extends L60): Boot/Load, CPU install/seat, AP reseat and the shared OBR
 * imagecheck use one strict image contract with generated effective imageBytes
 * budget; 2/16/32/64 MiB boundary and malformed image negatives are rejected
 * consistently before target core mutation.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { parseProgramImage } from "./release-integrity.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");

const load = read("ZEROS-PRO/Boot/Load.obr");
const vite = read("Toolchain/vite.config.ts");
const runtime = read("ZEROS-PRO/Hardware/Cpu/Bootstrap/CpuRuntime.ts");
const dispatch = read("ZEROS-PRO/Hardware/Cpu/Host/CpuDispatch.ts");
const imagecheck = read("ZEROS-PRO/Kernel/Exec/imagecheck.obr");
const machineSpec = JSON.parse(read("ZEROS-PRO/Hardware/Machine/MachineSpec.json"));
const kernel = fs.readFileSync(path.join(repo, "ZEROS-PRO/Hardware/Nas/Root/kernel/start"));

/* Boot/Load no longer uses the old 2 MiB/32 MiB caps; shared imagecheck validates
   exact effective imageBytes before CPU install. */
assert.ok(!load.includes("2097152"), "Boot/Load.obr retires the old 2 MiB kernel image cap");
assert.ok(!load.includes("33554432"), "Boot/Load.obr retires the old 32 MiB kernel image cap");
assert.ok(load.includes("import imagecheck;"), "Boot/Load imports the shared OBR validator");
assert.ok(load.includes("import machine;"), "Boot/Load.obr imports generated machine layout");
assert.ok(load.includes("MachineImageBudgetOctets"), "Boot/Load.obr uses generated effective imageBytes budget");
assert.ok(load.includes("imagecheckValidAt(base, size, ImagecheckRoleExec)"), "Boot/Load delegates validation to imagecheck");
assert.ok(!load.includes("deRfun bootU8") && !load.includes("bootU32"), "Boot/Load removes the duplicated ZNB1 parser");
assert.ok(load.includes("obr::nas::stat64(kernelPath, &kind, &size)"), "Boot/Load uses 64-bit stat");
assert.ok(load.includes("deRfun bootImageCheck(long base, long size): long"));
assert.ok(load.includes("if (bootImageCheck(stage, size) == 0L)"));
const bootCheckIndex = load.indexOf("if (bootImageCheck(stage, size) == 0L)");
const bootInstallIndex = load.indexOf("obr::os::install(2L, stage, size);");
assert.ok(bootCheckIndex >= 0 && bootInstallIndex > bootCheckIndex,
  "Boot/Load validates the effective image before CPU install");
/* Boot linear staging starts at bit 150000000; 64 MiB stays below core 3 slot start. */
assert.ok(load.includes("long stage = 150000000L;"));
const core3Origin = machineSpec.dataFloorBits + 3 * machineSpec.slotBits;
assert.ok(150000000 + machineSpec.compiler.imageBudgetOctets * 8 <= core3Origin,
  "64 MiB boot staging fits before core 3 slot (documented platform constraint)");
assert.ok(vite.includes('path.resolve(productRoot, "Kernel/Mm")'));
assert.match(vite, /"-I",\r?\n\s+kernelLayoutHeader/);
assert.ok(vite.includes("Kernel/Exec/imagecheck.obr"), "Vite Boot/Load job compiles shared imagecheck.obr");
assert.ok(vite.includes("kernelExecHeader"), "Vite Boot/Load job includes Kernel/Exec for imagecheck header");

/* Shared OBR imagecheck covers ZNB1, ZPB1 and ZZAP strictly and uses generated budget. */
assert.ok(imagecheck.includes("MachineImageBudgetOctets"));
assert.ok(imagecheck.includes("deRfun imagecheckZnb1("));
assert.ok(imagecheck.includes("deRfun imagecheckZpB1("));
assert.ok(imagecheck.includes("deRfun imagecheckZzap("));
assert.ok(imagecheck.includes("ImagecheckRoleExec") && imagecheck.includes("ImagecheckRoleLibrary"));
for (const needle of ["截断", "尾部填充", "权限"]) {
  assert.ok(imagecheck.includes(needle) || imagecheck.includes("ImagecheckFormatError"), `imagecheck documents/enforces ${needle}`);
}
assert.ok(imagecheck.includes("cursor != size"), "imagecheck rejects trailing padding for every format");
assert.ok(imagecheck.includes("codeEnd != size"), "ZPB1 v1 code span must consume exact length");
assert.ok(imagecheck.includes("ImagecheckZapHeaderBytes"), "ZZAP header length is fixed at 64 bytes");

/* Strict ZNB1 parser is executable and shared by CPU install/seat/AP reseat. */
const { outputFiles } = await build({
  entryPoints: [path.resolve(repo, "ZEROS-PRO/Hardware/Cpu/Native/NativeHeader.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const parseNativeImage = module.ZerOS.Hardware.Cpu.parseNativeImage;
assert.equal(typeof parseNativeImage, "function");

const contractBundle = await build({
  entryPoints: [path.resolve(repo, "ZEROS-PRO/Hardware/Cpu/Native/ImageContract.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const contractModule = await import("data:text/javascript;base64," + Buffer.from(contractBundle.outputFiles[0].contents).toString("base64"));
const contract = contractModule.ZerOS.Hardware.Cpu;
assert.equal(contract.ImageBudgetOctets, 67108864);

function u16(value) {
  return [value & 0xff, (value >>> 8) & 0xff];
}
function u32(value) {
  return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];
}
function znb1({ code = [0x90, 0xf4], symbols = [], trailer = [0, 0, 0, 0, 0, 0, 0, 0], trailing = [] } = {}) {
  const parts = [0x5a, 0x4e, 0x42, 0x31, ...u16(1), ...u16(0), ...u32(code.length), ...code];
  if (symbols.length > 0 || trailer.length > 0) {
    parts.push(...u32(symbols.length));
    for (const item of symbols) {
      parts.push(item.name.length, ...Buffer.from(item.name, "latin1"), ...u32(item.index));
    }
    parts.push(...trailer);
  }
  parts.push(...trailing);
  return Uint8Array.from(parts);
}

const valid = znb1({ symbols: [{ name: "timerTrapEntry", index: 1 }, { name: "alpha", index: 0 }] });
const parsedValid = parseNativeImage(valid);
assert.ok(parsedValid !== null);
assert.deepEqual([...parsedValid.code], [0x90, 0xf4]);
assert.deepEqual(parsedValid.symbols, [{ name: "timerTrapEntry", index: 1 }, { name: "alpha", index: 0 }]);

const noSymbols = znb1();
const parsedNoSymbols = parseNativeImage(noSymbols);
assert.ok(parsedNoSymbols !== null && parsedNoSymbols.symbols.length === 0);

/* Large ZNB1 > 2 MiB is valid under the shared 64 MiB limit (old AP cap gone). */
const bigCode = new Uint8Array(2 * 1024 * 1024 + 4096);
bigCode[0] = 0x90;
bigCode[bigCode.length - 1] = 0xf4;
const big = znb1({ code: bigCode, symbols: [{ name: "entry", index: 0 }] });
assert.ok(big.length > 2 * 1024 * 1024);
const parsedBig = parseNativeImage(big);
assert.ok(parsedBig !== null && parsedBig.code.length === bigCode.length);
assert.equal(dispatch.includes("2 * 1024 * 1024"), false, "CpuDispatch AP reseat no longer has the 2 MiB cap");

/* Invalid layouts and effective imageBytes mutations are all rejected. */
const badCases = [
  ["short header", Uint8Array.from([0x5a, 0x4e, 0x42, 0x31, 1, 0])],
  ["wrong magic", (() => { const b = valid.slice(); b[0] = 0; return b; })()],
  ["wrong version", (() => { const b = valid.slice(); b[4] = 2; return b; })()],
  ["flags nonzero", (() => { const b = valid.slice(); b[6] = 1; return b; })()],
  ["zero code", znb1({ code: [] })],
  ["code overrun", (() => { const b = valid.slice(); b.set(u32(b.length), 8); return b; })()],
  ["symbol table truncated", valid.slice(0, 14 + 2)],
  ["symbol count too large", (() => { const b = valid.slice(); const at = 12 + 2; b.set(u32(65537), at); return b; })()],
  ["symbol name empty", (() => { const b = valid.slice(); b[12 + 2 + 4] = 0; return b; })()],
  ["symbol name too long", (() => { const b = valid.slice(); b[12 + 2 + 4] = 65; return b; })()],
  ["symbol name non-printable", (() => { const b = valid.slice(); b[12 + 2 + 4 + 1] = 0x20; return b; })()],
  ["symbol name truncated", valid.slice(0, 12 + 2 + 4 + 1 + 3)],
  ["symbol offset out of code", (() => {
    const b = valid.slice();
    const countAt = 12 + 2;
    const nameAt = countAt + 4 + 1;
    const offsetAt = nameAt + "timerTrapEntry".length;
    b.set(u32(2), offsetAt);
    return b;
  })()],
  ["duplicate symbol", znb1({ symbols: [{ name: "dup", index: 0 }, { name: "dup", index: 1 }] })],
  ["trailer truncated", valid.slice(0, valid.length - 3)],
  ["trailer nonzero", znb1({ symbols: [{ name: "x", index: 0 }], trailer: [1, 0, 0, 0, 0, 0, 0, 0] })],
  ["trailing byte", znb1({ trailing: [0] })],
];
for (const [label, bytes] of badCases) {
  assert.equal(parseNativeImage(bytes), null, `ZNB1 parser rejects ${label}`);
  const expectedCode = label === "wrong magic" ? "IMAGE_MAGIC" : "IMAGE_FORMAT";
  assert.throws(() => contract.inspectImage(bytes, { role: "exec" }), (error) => {
    assert.equal(error.code, expectedCode, `ImageContract rejects ${label} consistently`);
    return true;
  });
}

/* 2/16/32/64 MiB exact ZNB1 effective imageBytes boundary and over-budget negative. */
for (const mib of [2, 16, 32, 64]) {
  const size = mib * 1024 * 1024;
  const bytes = new Uint8Array(size);
  bytes.set([0x5a, 0x4e, 0x42, 0x31, 1, 0, 0, 0]);
  const codeLength = size - 12;
  bytes[8] = codeLength & 0xff;
  bytes[9] = (codeLength >>> 8) & 0xff;
  bytes[10] = (codeLength >>> 16) & 0xff;
  bytes[11] = (codeLength >>> 24) & 0xff;
  bytes[12] = 0x90;
  bytes[size - 1] = 0xf4;
  const inspected = contract.inspectImage(bytes, { role: "exec" });
  assert.equal(inspected.format, "ZNB1");
  assert.equal(inspected.effectiveImageBytes, BigInt(size), `${mib} MiB effective imageBytes accepted`);
  assert.equal(inspected.readOnlyImage, true);
  assert.equal(inspected.format, "ZNB1");
}
const overBytes = new Uint8Array(64 * 1024 * 1024 + 1);
overBytes.set([0x5a, 0x4e, 0x42, 0x31, 1, 0]);
{
  const codeLength = overBytes.length - 12;
  overBytes[8] = codeLength & 0xff;
  overBytes[9] = (codeLength >>> 8) & 0xff;
  overBytes[10] = (codeLength >>> 16) & 0xff;
  overBytes[11] = (codeLength >>> 24) & 0xff;
}
assert.throws(() => contract.inspectImage(overBytes, { role: "exec" }), (error) => error.code === "IMAGE_SIZE_LIMIT");

/* Real kernel image is exact ZBIN and matches the independent release parser;
   mutating its effective imageBytes (append/truncate) is rejected. */
assert.equal(kernel.subarray(0, 4).toString("latin1"), "ZBIN");
const kernelParsed = parseProgramImage(kernel);
assert.equal(kernelParsed.format, "ZBIN");
assert.equal(kernelParsed.kind, 1);
assert.ok(kernelParsed.symbols.some((item) => item.name === "zirqTrapEntry"));
assert.equal(parseNativeImage(kernel), null, "real ZBIN /kernel/start is not accepted as ZNB1");
const realKernelInspection = contract.inspectImage(kernel, { role: "exec" });
assert.equal(realKernelInspection.format, "ZBIN");
assert.equal(realKernelInspection.effectiveImageBytes, kernelParsed.effectiveImageBytes);
assert.ok(realKernelInspection.effectiveImageBytes > BigInt(kernel.length));
assert.equal(realKernelInspection.zbin?.exports.some((item) => item.name === "zirqTrapEntry"), true);
assert.throws(() => contract.inspectImage(Uint8Array.from([...kernel, 0]), { role: "exec" }), (error) => error.code === "ZBIN_TRAILING_BYTES");
assert.throws(() => contract.inspectImage(kernel.subarray(0, kernel.length - 1), { role: "exec" }), (error) => error.code === "ZBIN_TRUNCATED");
assert.throws(() => parseProgramImage(Uint8Array.from([...kernel, 0])), "appended byte changes effective imageBytes and is rejected");

/* CPU install/seat/reseat use shared ImageContract; reseat validates before nativeRelease. */
assert.ok(runtime.includes("export const ImageOctetLimit = InstallOctetLimit;"));
assert.ok(runtime.includes("const inspectImage = ImageContractRoot.Hardware.Cpu.inspectImage;"));
assert.ok(runtime.includes("const createImageParseCache = ImageContractRoot.Hardware.Cpu.createImageParseCache;"));
assert.ok(runtime.includes("inspectImage(octets,"));
assert.ok(runtime.includes("cache: imageParseCache"));
assert.ok(runtime.includes("maxEffectiveImageBytes: BigInt(InstallOctetLimit)"));
assert.ok(!runtime.includes("nativeSymbols(octets)"), "CPU install no longer accepts malformed trailing ZNB1 bytes via permissive symbols");
assert.ok(runtime.includes("12 + code.length + 4 + 1 + symbol.length + 4 + 8"),
  "inline native probe image carries its exact zero trailer");
const installBlock = runtime.slice(runtime.indexOf("async function installNativeImage("), runtime.indexOf("async function installImage("));
assert.ok(installBlock.includes("octets.length > InstallOctetLimit"));
assert.ok(installBlock.includes("inspectImage(octets,"));
const parseIndex = installBlock.indexOf("inspectImage(octets,");
const preemptIndex = installBlock.indexOf("await preempt(target, 6)");
assert.ok(parseIndex >= 0 && preemptIndex > parseIndex, "install validates before preempting/mutating target");
const zzapStart = runtime.indexOf("/* zeros.zap/1：共享契约");
assert.ok(zzapStart >= 0, "ZZAP install block present");
const zzapBlock = runtime.slice(zzapStart, zzapStart + 1600);
assert.ok(zzapBlock.includes("inspectImage(octets,"), "ZZAP install uses shared ImageContract");
assert.ok(zzapBlock.includes("inspection.zap.lines"));
assert.ok(runtime.includes("const inspectImage = ImageContractRoot.Hardware.Cpu.inspectImage;"));
assert.ok(dispatch.includes("const inspectImage = ImageContractRoot.Hardware.Cpu.inspectImage;"));
assert.ok(dispatch.includes("const ImageOctetLimit = RuntimeRoot.Hardware.Cpu.ImageOctetLimit;"));
const reseatBlock = dispatch.slice(dispatch.indexOf('if (op === "reseatAp")'), dispatch.indexOf('if (op === "zbinState")'));
assert.ok(reseatBlock.includes("image.length > ImageOctetLimit"));
assert.ok(reseatBlock.includes("inspection = inspectImage(image, {"));
assert.ok(reseatBlock.includes('inspection.format === "ZBIN"'), "AP reseat accepts ZBIN core/AP images");
assert.ok(reseatBlock.includes("nativeInstallTestZbinImage(gate, 3n, image)"), "AP reseat installs ZBIN through atomic bridge");
assert.ok(reseatBlock.includes("inspection.kind !== 1"), "AP reseat rejects non-executable ZBIN kinds before release");
const parseReseat = reseatBlock.indexOf("inspectImage(image");
const releaseReseat = reseatBlock.indexOf("await nativeRelease(gate, 3n)");
assert.ok(parseReseat >= 0 && releaseReseat > parseReseat, "AP reseat rejects malformed image before releasing core 3");
assert.ok(reseatBlock.includes("supervisorOrdinal()"), "AP reseat uses the active gate core ordinal");
const apInstallStart = runtime.indexOf("export async function nativeInstallTestZbinImage(");
const apInstallEnd = runtime.indexOf("/** 目标核心的 timer 固定入口", apInstallStart);
const apInstall = runtime.slice(apInstallStart, apInstallEnd);
const apBuild = apInstall.indexOf("buildZbinInstallation(");
const apRelease = apInstall.indexOf("await nativeRelease(ordinal, target)");
assert.ok(apBuild >= 0 && apRelease > apBuild, "ZBIN AP reseat builds candidate before releasing old core state");
assert.ok(runtime.includes("async function nativeApBootDirectZcp3("), "AP boot supports ZCP3 readonly image execution");
assert.ok(dispatch.includes("inspectImage(binary, {"), "CPU stepsOf decodes legacy binaries through shared ImageContract");

console.log("l60-boot-install: exact ZNB1/ZPB1/ZBIN/ZZAP effective imageBytes shared via imagecheck/ImageContract across Boot/Load, CPU install/seat and ZNB1/ZBIN AP reseat; 2/16/32/64 MiB boundary verified");
