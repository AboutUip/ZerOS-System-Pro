import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildZapImage } from "./zap-image.mjs";

const benchSource = `import obr.sys;

deRfun main(): int {
  const long BenchCalls = 1000L;
  const long BenchWarm = 200L;
  long sum = 0L;
  /* 预热不计入样本：JIT/缓存热起来后再进同步窗口。 */
  long warm = 0L;
  while (warm < BenchWarm) {
    sum = sum + obr::sys::getpid();
    warm = warm + 1L;
  }
  /* 启动栅栏：等壳 arm 后所有测量核一起到达，最后一个到达者放行。 */
  obr::sys::invoke(0x7DL, 3L, 0L, 0L, 0L, 0L, 0L);
  long sample = 0L;
  while (sample < 5L) {
    long index = 0L;
    while (index < BenchCalls) {
      sum = sum + obr::sys::getpid();
      index = index + 1L;
    }
    obr::sys::invoke(0x7EL, sample, 0L, 0L, 0L, 0L, 0L);
    sample = sample + 1L;
  }
  /* 结束栅栏：所有核都采完再退出，避免 SIGCHLD 插进别人的采样窗口。 */
  obr::sys::invoke(0x7DL, 4L, 0L, 0L, 0L, 0L, 0L);
  obr::sys::exit(sum - sum);
  return 0;
}
`;

/* P2b-8 per-user-core ZZAP images. Each core gets the same `true` program
   compiled for its slot, so the kernel can spawn a real user task there. */
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const compiler = path.join(repo, "Compiler", "ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
const user = path.join(repo, "ZerOS-PRO", "Resource", "User");
const lib = path.join(repo, "Compiler", "ObrCompiler", "lib");
const root = path.join(repo, "ZerOS-PRO", "Hardware", "Nas", "Root");
const temp = path.join(repo, "dev", "Temp", "p2b8-user");
const includes = [
  user,
  lib,
  path.join(repo, "ZerOS-PRO", "Hardware", "Memory"),
  path.join(repo, "ZerOS-PRO", "Hardware", "Motherboard"),
];
const common = [path.join(user, "P2b8", "obr.sys.obr"), path.join(lib, "obr.text.obr")];
fs.mkdirSync(temp, { recursive: true });
const benchPath = path.join(temp, "smpbench.obr");
fs.writeFileSync(benchPath, benchSource, "utf8");

for (let core = 1; core <= 7; core += 1) {
  const stem = path.join(temp, `true-${String(core)}`);
  const result = spawnSync(compiler, [
    path.join(user, "true.obr"),
    ...common,
    "-slot", String(core),
    "-zap",
    ...includes.flatMap((dir) => ["-I", dir]),
    "-o", stem,
  ], { encoding: "utf8" });
  if (result.status !== 0) {
    process.stderr.write(result.stderr || result.stdout || `true@${String(core)} compile failed\n`);
    process.exit(result.status ?? 1);
  }
  const zap = fs.readFileSync(`${stem}.zap`, "utf8");
  const image = buildZapImage(zap, { abiHash: Buffer.alloc(16) });
  const output = path.join(root, "boot", "p2b8", "bin", String(core), "true");
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, image);
  const digest = crypto.createHash("sha256").update(image).digest("hex");
  process.stdout.write(`p2b8-user true@${String(core)} bytes=${String(image.length)} sha256=${digest}\n`);
}

for (let core = 1; core <= 7; core += 1) {
  const stem = path.join(temp, `smpbench-${String(core)}`);
  const result = spawnSync(compiler, [
    benchPath,
    ...common,
    "-slot", String(core),
    "-zap",
    ...includes.flatMap((dir) => ["-I", dir]),
    "-o", stem,
  ], { encoding: "utf8" });
  if (result.status !== 0) {
    process.stderr.write(result.stderr || result.stdout || `smpbench@${String(core)} compile failed\n`);
    process.exit(result.status ?? 1);
  }
  const zap = fs.readFileSync(`${stem}.zap`, "utf8");
  const image = buildZapImage(zap, { abiHash: Buffer.alloc(16) });
  const output = path.join(root, "boot", "p2b8", "bin", String(core), "smpbench");
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, image);
  const digest = crypto.createHash("sha256").update(image).digest("hex");
  process.stdout.write(`p2b8-user smpbench@${String(core)} bytes=${String(image.length)} sha256=${digest}\n`);
}

/* Pure 7-core coordinator: core1 spawns the missing core3 task after the shell
   exits, arms the count barrier with the expected number of measured cores,
   runs the same 5x1000 workload, flushes and exits. Spawn/arm are outside the
   measured window; core1 itself is one of the measured cores. */
function coordSource(cores) {
  return `import memory;
import obr.sys;
import obr.text;

deRfun main(): int {
  long home = obr::sys::home();
  long path = home + 16384L;
  obr::text::put(path, "/boot/p2b8/bin/3/smpbench");
  long pid = 0L;
  long tries = 0L;
  while (pid < 1L && tries < 400L) {
    pid = obr::sys::spawnAt(home, path, -1L, -1L, 3L);
    if (pid < 1L) {
      obr::sys::yield();
    }
    tries = tries + 1L;
  }
  if (pid < 1L) {
    obr::sys::exit(1L);
  }
  const long BenchCalls = 1000L;
  const long BenchWarm = 200L;
  long sum = 0L;
  long warm = 0L;
  while (warm < BenchWarm) {
    sum = sum + obr::sys::getpid();
    warm = warm + 1L;
  }
  obr::sys::invoke(0x7DL, 1L, ${String(cores)}L, 0L, 0L, 0L, 0L);
  obr::sys::invoke(0x7DL, 3L, 0L, 0L, 0L, 0L, 0L);
  long sample = 0L;
  while (sample < 5L) {
    long index = 0L;
    while (index < BenchCalls) {
      sum = sum + obr::sys::getpid();
      index = index + 1L;
    }
    obr::sys::invoke(0x7EL, sample, 0L, 0L, 0L, 0L, 0L);
    sample = sample + 1L;
  }
  obr::sys::invoke(0x7DL, 4L, 0L, 0L, 0L, 0L, 0L);
  obr::sys::invoke(0x7FL, 0L, 0L, 0L, 0L, 0L, 0L);
  obr::sys::exit(sum - sum);
  return 0;
}
`;
}

for (const cores of [4, 7]) {
  const sourcePath = path.join(temp, `smpcoord-${String(cores)}.obr`);
  fs.writeFileSync(sourcePath, coordSource(cores), "utf8");
  const stem = path.join(temp, `smpcoord-${String(cores)}`);
  const result = spawnSync(compiler, [
    sourcePath,
    ...common,
    "-slot", "1",
    "-zap",
    ...includes.flatMap((dir) => ["-I", dir]),
    "-o", stem,
  ], { encoding: "utf8" });
  if (result.status !== 0) {
    process.stderr.write(result.stderr || result.stdout || `smpcoord@${String(cores)} compile failed\n`);
    process.exit(result.status ?? 1);
  }
  const zap = fs.readFileSync(`${stem}.zap`, "utf8");
  const image = buildZapImage(zap, { abiHash: Buffer.alloc(16) });
  const output = path.join(root, "boot", "p2b8", "bin", "1", `smpcoord${String(cores)}`);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, image);
  const digest = crypto.createHash("sha256").update(image).digest("hex");
  process.stdout.write(`p2b8-user smpcoord${String(cores)} bytes=${String(image.length)} sha256=${digest}\n`);
}
