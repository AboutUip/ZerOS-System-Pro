/**
 * C1 x G1 joint regression: compile the guest ZGP2 textured-triangle app with
 * the real obrc from Obr source to a ZPB1 image, decode it back through both
 * the runtime ProgramBinary decoder and the Obr Language Tools image viewer,
 * and verify the text disassembly. Verifies the new chain uses ordinary Obr
 * arithmetic and the existing gpu.accel instruction (no revived legacy
 * gpu.scale opcode), and that the Obr library wrapper emits actual gpu.accel
 * instructions in the disassembly. Final pixels are checked by the headless
 * E2E evidence in dev/Debug.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const require = createRequire(import.meta.url);
const { decodeImage, formatImageText } = require(path.join(repo, "Compiler/ObrLanguageTools/codecs/imageView.js"));
const work = path.join(repo, "dev", "tmp", `gpu-guest-draw-${String(process.pid)}`);
const image = path.join(work, "gpudraw");
const compiler = path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
const lib = path.join(repo, "Compiler/ObrCompiler/lib");
const product = path.join(repo, "ZerOS-PRO");

const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as Binary } from "./Structure/ProgramBinary";
      import { ZerOS as Instr } from "./Structure/CpuInstruction";
      export const decodeProgramImage = Binary.Hardware.Cpu.decodeProgramImage;
      export const formatCpuInstruction = Instr.Hardware.Cpu.formatCpuInstruction;`,
    resolveDir: path.join(product, "Hardware/Cpu"),
    sourcefile: "gpu-guest-draw-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { decodeProgramImage, formatCpuInstruction } = module;

fs.mkdirSync(work, { recursive: true });
try {
  const built = spawnSync(compiler, [
    path.join(product, "Resource/App/gpudraw/gpudraw.obr"),
    "--legacy",
    path.join(lib, "obr/proc/proc.obr"),
    path.join(lib, "obr/sys/print.obr"),
    "-pie",
    "-slot", "0",
    "-I", path.join(product, "Hardware/Memory"),
    "-I", path.join(product, "Hardware/Motherboard"),
    "-I", path.join(repo, "Driver/Nic"),
    "-I", path.join(repo, "Driver/Time"),
    "-I", lib,
    "-zap",
    "-o", image,
  ], { encoding: "utf8" });
  assert.equal(built.status, 0, built.stderr || built.stdout);
  const binary = fs.readFileSync(image);
  assert.equal(binary.subarray(0, 4).toString("hex"), "5a504231", "compiler emits a ZPB1 image");
  assert.ok(binary.length > 1024, "guest draw image is not empty");

  const zap = fs.readFileSync(`${image}.zap`, "utf8");
  const accelLines = zap.split(/\r?\n/).filter((line) => /^gpu\.accel r6,/.test(line.trim()));
  assert.ok(accelLines.length >= 4, "text disassembly contains gpu.accel commands");
  assert.match(zap, /^or r0, r6, r6$/m, "gpu.accel result is copied from r6 like other intrinsics");
  assert.ok(!zap.includes("gpu.scale"), "new guest chain does not revive the legacy gpu.scale opcode");
  assert.ok(!zap.includes("gpu.present"), "textured triangle path uses gpu.accel pixel readback, not legacy scene present");

  const u8 = new Uint8Array(binary);
  const count = new DataView(binary.buffer, binary.byteOffset, binary.byteLength).getUint32(8, true);
  const parsed = decodeProgramImage(u8);
  assert.equal(parsed.steps.length, count, "ProgramBinary decode matches header instruction count");
  const formatted = parsed.steps.map(formatCpuInstruction);
  const decodedAccel = formatted.filter((line) => /^gpu\.accel r6,/.test(line));
  assert.ok(decodedAccel.length >= 4, "ProgramBinary decode/formatted disassembly contains gpu.accel");
  assert.ok(!formatted.some((line) => line.startsWith("gpu.scale")), "decoded steps do not revive gpu.scale");

  const viewed = decodeImage(u8);
  assert.equal(viewed.ok, true, viewed.error);
  assert.equal(viewed.version, 3, "Obr Language Tools decodes ZPB1 version 3");
  assert.equal(viewed.steps.length, parsed.steps.length, "Obr Language Tools decodes every instruction");
  assert.ok(viewed.steps.filter((step) => /^gpu\.accel /.test(step.text)).length >= 4, "Obr Language Tools listing contains gpu.accel");
  assert.ok(!viewed.steps.some((step) => /^gpu\.scale /.test(step.text)), "Obr Language Tools listing has no gpu.scale");
  const listed = formatImageText(u8, "");
  assert.match(listed, /版本 3/);
  assert.ok(listed.includes("gpu.accel"));
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}

console.log("gpu-guest-draw: gpudraw compiled to ZPB1; ProgramBinary and Obr Language Tools decoded/disassembled gpu.accel");
