/*
 * P2b-2b stage-2 AP trampoline 构建。
 * 这是一个独立产物：core 3 在 KCPU-shaped 启动块上读 nonce、写 ack、yield。
 * 必须不含 stage-1 的 svc token；不改变 P2a/P2b-1/stage-1 产物。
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
const temp = path.join(repo, "dev", "Temp", "p2b2b-ap");
const source = path.join(user, "apboot.p2b2b.obr");
const output = path.join(root, "boot", "apboot.p2b2b");
const stem = path.join(temp, "apboot.p2b2b");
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
  process.stderr.write(result.stderr || result.stdout || "apboot.p2b2b 编译失败\n");
  process.exit(result.status ?? 1);
}

const zapPath = `${stem}.zap`;
const text = fs.readFileSync(zapPath, "utf8");
if (!/\byield\b/.test(text)) throw new Error("apboot.p2b2b 缺少 yield");
if (!/\bstore\.64\b/.test(text) && !/\bsti\.64\b/.test(text)) throw new Error("apboot.p2b2b 缺少 ack store");
if (!/\bsvc\b/.test(text)) {
  /* 正确：stage-2 不应有 svc */
} else {
  throw new Error("apboot.p2b2b 不得包含 svc（stage-1 token 已退役）");
}
if (text.includes("20530")) throw new Error("apboot.p2b2b 不得包含 stage-1 token 20530");
if (!/\b1431323467\b/.test(text)) throw new Error("apboot.p2b2b 缺少 KCPU magic 0x5550434B");
if (!/\b843272257\b/.test(text)) throw new Error("apboot.p2b2b 缺少 ack magic 0x32435041");

const image = buildZapImage(text, { abiHash: Buffer.alloc(16) });
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, image);
const digest = crypto.createHash("sha256").update(image).digest("hex");
process.stdout.write(`p2b2b-ap bytes=${image.length} sha256=${digest} output=${path.relative(repo, output)}\n`);
