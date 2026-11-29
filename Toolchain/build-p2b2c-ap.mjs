/*
 * P2b-2c native AP timer/IRQ probe build.
 * ZNB1, not ZAP. Installed by start.p2b2c via obr.os::install.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const compiler = path.join(repo, "Compiler", "ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
const source = path.join(repo, "ZerOS-PRO", "Resource", "User", "apirq.p2b2c.obr");
const output = path.join(repo, "ZerOS-PRO", "Hardware", "Nas", "Root", "boot", "apirq.p2b2c");
const temp = path.join(repo, "dev", "Temp", "p2b2c-ap");
const stem = path.join(temp, "apirq.p2b2c");
const includes = [
  path.join(repo, "ZerOS-PRO", "Resource", "User"),
  path.join(repo, "Compiler", "ObrCompiler", "lib"),
  path.join(repo, "ZerOS-PRO", "Hardware", "Memory"),
  path.join(repo, "ZerOS-PRO", "Hardware", "Motherboard"),
];

if (!fs.existsSync(compiler)) {
  console.error(`找不到编译器 ${compiler}`);
  process.exit(2);
}
fs.mkdirSync(temp, { recursive: true });

const sourceText = fs.readFileSync(source, "utf8");
const mainAt = sourceText.search(/deRfun\s+main\s*\(/);
const timerAt = sourceText.search(/export\s+deRfun\s+timerTrapEntry\s*\(/);
if (mainAt < 0 || timerAt < 0 || mainAt > timerAt) {
  throw new Error("apirq.p2b2c 必须 main 在前、timerTrapEntry 在后");
}
if (/\bsvc\s*\(/.test(sourceText)) throw new Error("apirq.p2b2c 不得调用 svc");

const result = spawnSync(compiler, [
  source,
  "-slot", "3",
  ...includes.flatMap((dir) => ["-I", dir]),
  "-o", stem,
], { encoding: "utf8" });
if (result.status !== 0) {
  process.stderr.write(result.stderr || result.stdout || "apirq.p2b2c 编译失败\n");
  process.exit(result.status ?? 1);
}

const image = fs.readFileSync(stem);
if (image.length < 12 || image.subarray(0, 4).toString("latin1") !== "ZNB1") {
  throw new Error("apirq.p2b2c 不是 ZNB1");
}
if (image.readUInt16LE(4) !== 1 || image.readUInt16LE(6) !== 0) {
  throw new Error("apirq.p2b2c 头版本/标志不符");
}
const codeLength = image.readUInt32LE(8);
if (codeLength < 10 || 12 + codeLength > image.length) throw new Error("apirq.p2b2c code length 非法");
let cursor = 12 + codeLength;
if (cursor + 4 > image.length) throw new Error("apirq.p2b2c 缺少导出表");
const count = image.readUInt32LE(cursor);
cursor += 4;
let timerIndex = -1;
for (let index = 0; index < count; index += 1) {
  const nameLength = image[cursor] ?? 0;
  cursor += 1;
  if (nameLength < 1 || cursor + nameLength + 4 > image.length) throw new Error("apirq.p2b2c 导出表损坏");
  const name = image.subarray(cursor, cursor + nameLength).toString("latin1");
  cursor += nameLength;
  const symbolIndex = image.readUInt32LE(cursor);
  cursor += 4;
  if (name === "timerTrapEntry") timerIndex = symbolIndex;
}
if (timerIndex < 10 || timerIndex >= codeLength) throw new Error(`timerTrapEntry 索引非法 ${timerIndex}`);

fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, image);
const digest = crypto.createHash("sha256").update(image).digest("hex");
process.stdout.write(`p2b2c-ap bytes=${image.length} code=${codeLength} timer=${timerIndex} sha256=${digest} output=${path.relative(repo, output)}\n`);
