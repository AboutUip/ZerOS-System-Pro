/*
 * P2b-2 阶段 1 AP trampoline 构建。
 *
 * 这是一个独立产物：core 3 先执行它完成真实取指/写数据/yield，再由 BSP
 * 装入用户 shell。它不进入 build-p2a-user 的默认 shell 列表，也不改变
 * /boot/kernel-select 或 P2a 产物。
 *
 * 用法：node Toolchain/build-p2b2-ap.mjs
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildZapImage } from "./zap-image.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const compiler = path.join(repo, "Compiler", "ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
const user = path.join(repo, "ZerOS-PRO", "Resource", "User");
const lib = path.join(repo, "Compiler", "ObrCompiler", "lib");
const root = path.join(repo, "ZerOS-PRO", "Hardware", "Nas", "Root");
const temp = path.join(repo, "dev", "Temp", "p2b2-ap");
const source = path.join(user, "apboot.obr");
const output = path.join(root, "boot", "apboot.p2b2");
const stem = path.join(temp, "apboot");
const includes = [
  user,
  lib,
  path.join(repo, "ZerOS-PRO", "Hardware", "Memory"),
  path.join(repo, "ZerOS-PRO", "Hardware", "Motherboard"),
];

if (!fs.existsSync(compiler)) {
  console.error(`找不到编译器 ${compiler}`);
  process.exit(2);
}
fs.mkdirSync(temp, { recursive: true });

const args = [
  source,
  "-slot", "3",
  "-zap",
  ...includes.flatMap((dir) => ["-I", dir]),
  "-o", stem,
];
const result = spawnSync(compiler, args, { encoding: "utf8" });
if (result.status !== 0) {
  process.stderr.write(result.stderr || result.stdout || "apboot 编译失败\n");
  process.exit(result.status ?? 1);
}

const zapPath = `${stem}.zap`;
const text = fs.readFileSync(zapPath, "utf8");
/* 负增长检查：trampoline 必须发 boot token 并 yield，否则 build 直接失败。 */
if (!/\byield\b/.test(text)) throw new Error("apboot.zap 缺少 yield");
if (!/\bsvc\b/.test(text)) throw new Error("apboot.zap 缺少 svc");
if (!/\b20530\b/.test(text)) throw new Error("apboot.zap 缺少 boot token 0x5032");
const image = buildZapImage(text, { abiHash: Buffer.alloc(16) });
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, image);
const digest = crypto.createHash("sha256").update(image).digest("hex");
process.stdout.write(`p2b2-ap bytes=${image.length} sha256=${digest} output=${path.relative(repo, output)}\n`);
