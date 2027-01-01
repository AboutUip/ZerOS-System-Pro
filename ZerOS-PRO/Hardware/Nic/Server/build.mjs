/**
 * 用已安装的 Rust 工具链离线构建和测试网卡。
 * Windows 默认用 x86_64-pc-windows-gnu；本机缺 MSVC link.exe 时也能编。
 * 用法：
 *   node ZerOS-PRO/Hardware/Nic/Server/build.mjs
 *   node ZerOS-PRO/Hardware/Nic/Server/build.mjs --test [过滤条件]
 *   node ZerOS-PRO/Hardware/Nic/Server/build.mjs --run
 */

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isCliMain } from "../../../../Toolchain/Build/CliMain.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const windows = process.platform === "win32";
const target = windows ? "x86_64-pc-windows-gnu" : null;
const targetDir = path.join(here, "target");
const releaseBinary = target
  ? path.join(target, "release", "zeros-nic.exe")
  : path.join("release", "zeros-nic");
const isAsciiPath = (value) => path.isAbsolute(value) && /^[\x20-\x7e]+$/.test(value);

function makeLinkScratch() {
  for (const root of [os.tmpdir(), targetDir]) {
    if (!isAsciiPath(root)) continue;
    try {
      fs.mkdirSync(root, { recursive: true });
      const real = fs.realpathSync.native(root);
      if (isAsciiPath(real)) return fs.mkdtempSync(path.join(real, "zeros-nic-"));
    } catch (error) {
      if (!["EACCES", "EPERM", "ENOENT", "ENOTDIR", "EROFS"].includes(error.code)) throw error;
    }
  }
  throw new Error("Windows GNU 构建需要可写的 ASCII 真实路径。请将 TEMP 和 TMP 或构建快照放在实际的 ASCII 目录下。");
}

function publishBinary(source, destination) {
  const directory = path.dirname(destination);
  fs.mkdirSync(directory, { recursive: true });
  const staging = fs.mkdtempSync(path.join(directory, ".zeros-nic-"));
  try {
    const staged = path.join(staging, path.basename(destination));
    fs.copyFileSync(source, staged);
    fs.renameSync(staged, destination);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

export function buildNic({ testArgs } = {}) {
  const test = testArgs !== undefined;
  const args = [test ? "test" : "build", "--manifest-path", path.join(here, "Cargo.toml"),
    "--offline", "--locked", "--bin", "zeros-nic"];
  if (!test) args.push("--release");
  if (target) args.push("--target", target);

  const env = { ...process.env };
  const scratch = windows ? makeLinkScratch() : null;
  try {
    const buildDir = scratch ? path.join(scratch, "target") : targetDir;
    if (scratch) {
      // GNU ld must be able to read both Cargo's objects and rustc's temporary objects.
      env.TEMP = scratch;
      env.TMP = scratch;
      env.CARGO_BUILD_BUILD_DIR = buildDir;
      const targetLib = execFileSync(env.RUSTC || "rustc",
        ["--print", "target-libdir", "--target", target], { cwd: here, env, encoding: "utf8" }).trim();
      if (!path.isAbsolute(targetLib) || !fs.existsSync(path.join(targetLib, "rsbegin.o"))) {
        throw new Error(`未找到 Rust GNU 目标标准库。请检查所用工具链的 ${target} target。`);
      }
      if (!isAsciiPath(targetLib) || !isAsciiPath(fs.realpathSync.native(targetLib))) {
        // Keep the installed sysroot untouched. Only the target's linker inputs are needed.
        const sysroot = path.join(scratch, "sysroot");
        fs.cpSync(path.dirname(targetLib), path.join(sysroot, "lib", "rustlib", target), { recursive: true });
        const flags = env.CARGO_ENCODED_RUSTFLAGS?.split("\x1f") ?? env.RUSTFLAGS?.split(/\s+/) ?? [];
        env.CARGO_ENCODED_RUSTFLAGS = [...flags.filter(Boolean), "--sysroot", sysroot].join("\x1f");
      }
    }

    args.push("--target-dir", buildDir);
    if (testArgs?.length) args.push("--", ...testArgs);
    execFileSync("cargo", args, { cwd: here, env, stdio: "inherit" });
    if (test) return;

    const binary = path.join(targetDir, releaseBinary);
    if (scratch) publishBinary(path.join(buildDir, releaseBinary), binary);
    fs.accessSync(binary, fs.constants.X_OK);
    return binary;
  } finally {
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  }
}

if (isCliMain(import.meta)) {
  try {
    const [mode, ...args] = process.argv.slice(2);
    if (mode === "--help" || mode === "-h") {
      console.log("Usage: build.mjs [--test [filter] | --run [args]]");
    } else if (mode === "--test") {
      buildNic({ testArgs: args });
    } else {
      const binary = buildNic();
      process.stdout.write(`${binary}\n`);
      if (mode === "--run") {
        const run = spawnSync(binary, args, { cwd: here, stdio: "inherit" });
        if (run.error) throw run.error;
        process.exitCode = run.status ?? 1;
      }
    }
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = error.status ?? 1;
  }
}
