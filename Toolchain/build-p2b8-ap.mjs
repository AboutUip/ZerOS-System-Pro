import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/* P2b-8 per-AP acknowledgment image. Each core gets its own ZNB1 with
   kcpuBase = (core+1)*slotBits and -slot core for its compiler stack. */
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const compiler = path.join(repo, "Compiler", "ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
const root = path.join(repo, "ZEROS-PRO", "Hardware", "Nas", "Root");
const temp = path.join(repo, "dev", "Temp", "p2b8-ap");
const includes = [
  path.join(repo, "Compiler", "ObrCompiler", "lib"),
  path.join(repo, "ZEROS-PRO", "Hardware", "Memory"),
  path.join(repo, "ZEROS-PRO", "Hardware", "Motherboard"),
];
const slotBits = 268435456;
const reserveBits = 1048576;
const bootStackTopOffset = 393216;
fs.mkdirSync(temp, { recursive: true });

for (let core = 1; core <= 7; core += 1) {
  const kcpu = (core + 1) * slotBits;
  const source = `import memory;
import obr.os;

const long KcpuBaseBits = ${String(kcpu)}L;
const long StackTopBits = ${String(kcpu + bootStackTopOffset)}L;
const long AckMagicBits = ${String(2048)}L;
const long AckValueBits = ${String(2112)}L;
const long AckCpuBits = ${String(2176)}L;
const long AckNonceBits = ${String(2240)}L;
const long NonceBits = ${String(960)}L;

deRfun main(): int {
  long magic = memory::load64(KcpuBaseBits);
  long version = memory::load64(KcpuBaseBits + 64L);
  long cpu = memory::load64(KcpuBaseBits + 128L);
  long nonce = memory::load64(KcpuBaseBits + NonceBits);
  if (magic == 0x5550434BL && version == 1L && cpu == ${String(core)}L) {
    memory::store64(0x32435041L, KcpuBaseBits + AckMagicBits);
    memory::store64(1L, KcpuBaseBits + AckValueBits);
    memory::store64(${String(core)}L, KcpuBaseBits + AckCpuBits);
    memory::store64(nonce, KcpuBaseBits + AckNonceBits);
  } else {
    memory::store64(0L, KcpuBaseBits + AckMagicBits);
    memory::store64(0L, KcpuBaseBits + AckValueBits);
    memory::store64(${String(core)}L, KcpuBaseBits + AckCpuBits);
    memory::store64(0L, KcpuBaseBits + AckNonceBits);
  }
  obr::os::yield();
  return 0;
}
`;
  const sourcePath = path.join(temp, `apboot.p2b8.${String(core)}.obr`);
  const stem = path.join(temp, `apboot.p2b8.${String(core)}`);
  fs.writeFileSync(sourcePath, source, "utf8");
  const result = spawnSync(compiler, [
    sourcePath,
    "-slot", String(core),
    ...includes.flatMap((dir) => ["-I", dir]),
    "-o", stem,
  ], { encoding: "utf8" });
  if (result.status !== 0) {
    process.stderr.write(result.stderr || result.stdout || `apboot.p2b8.${String(core)} compile failed\n`);
    process.exit(result.status ?? 1);
  }
  const image = fs.readFileSync(stem);
  if (image.length < 12 || image.subarray(0, 4).toString("latin1") !== "ZNB1") {
    throw new Error(`apboot.p2b8.${String(core)} is not ZNB1`);
  }
  const output = path.join(root, "boot", `apboot.p2b8.${String(core)}`);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, image);
  const digest = crypto.createHash("sha256").update(image).digest("hex");
  process.stdout.write(`p2b8-ap core=${String(core)} bytes=${String(image.length)} kcpu=${String(kcpu)} sha256=${digest}\n`);
}
