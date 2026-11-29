/**
 * 删除台账完整性检查（P1 阶段）。
 *
 * 只验证每行有精确路径/符号/owner/phase/测试，phase 合法，allowlist 结构合法；
 * 真正的“符号已不存在”由 P2/P4/P7 的 AST/生成物/消费者检查执行。
 * 台账在 ZEROS_DEV_ROOT 指定的本地工作区；未设置时沿用仓库根已忽略的默认本地目录。
 * 本地台账不存在时（干净克隆）跳过并说明，不让 CI 因本地材料缺失而红。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const devRoot = process.env.ZEROS_DEV_ROOT
  ? path.resolve(process.env.ZEROS_DEV_ROOT)
  : path.join(repoRoot, "dev");
const ledgerPath = path.join(devRoot, "Plan/Deletion-Ledger.md");
const allowlistPath = path.join(here, "deletion-allowlist.json");

if (!fs.existsSync(ledgerPath)) {
  process.stdout.write(
    `deletion-ledger: local ledger absent; skip (${ledgerPath}; set ZEROS_DEV_ROOT to enable)\n`
  );
  process.exit(0);
}

const allowedPhases = new Set(["P1-recorded", "P2", "P2c", "P3", "P4", "P4.4", "P7"]);
const failures = [];

const allowlist = JSON.parse(fs.readFileSync(allowlistPath, "utf8"));
if (allowlist.schema !== "zeros.deletion.allowlist/1") {
  failures.push("deletion-allowlist.json schema 必须是 zeros.deletion.allowlist/1");
}
if (!Array.isArray(allowlist.entries)) {
  failures.push("deletion-allowlist.json entries 必须是数组");
} else {
  for (const entry of allowlist.entries) {
    if (
      typeof entry.path !== "string"
      || typeof entry.symbol !== "string"
      || typeof entry.reason !== "string"
      || typeof entry.phase !== "string"
      || typeof entry.expires !== "string"
    ) {
      failures.push("deletion-allowlist 条目必须是 {path,symbol,reason,phase,expires}");
    }
  }
}

let rows = 0;
for (const line of fs.readFileSync(ledgerPath, "utf8").split(/\r?\n/)) {
  if (!line.startsWith("|")) continue;
  const cells = line.split("|").map((cell) => cell.trim());
  if (cells.length < 7) continue;
  if (cells[1] === "#" || cells[1].startsWith("---")) continue;
  rows += 1;
  const [, id, target, symbol, owner, phase, test] = cells;
  if (!/^\d+$/.test(id)) failures.push(`ledger 行 ${id}: 序号必须是数字`);
  for (const [name, value] of [
    ["路径", target],
    ["符号/字段", symbol],
    ["owner", owner],
    ["phase", phase],
    ["测试/门禁", test],
  ]) {
    if (value.length === 0) failures.push(`ledger 行 ${id}: 缺 ${name}`);
  }
  if (!allowedPhases.has(phase)) failures.push(`ledger 行 ${id}: 未知 phase ${phase}`);
}
if (rows === 0) failures.push("deletion ledger 没有数据行");

if (failures.length > 0) {
  for (const message of failures) process.stderr.write(`${message}\n`);
  process.stderr.write(`deletion-ledger failed: ${failures.length} 处\n`);
  process.exit(1);
}
process.stdout.write(`deletion-ledger ok: ${rows} 行\n`);
