/**
 * protocol:check 负向夹具。
 *
 * 必须失败的场景：
 *   1. 删除一个消费者文件；
 *   2. 改名消费者符号；
 *   3. withdrawn 协议仍带消费者；
 *   4. 手改生成的 Registry.md；
 *   5. tombstone 复用活协议 ID；
 *   6. 正文页眉状态与 registry status 不一致；
 *   7. 正文、操作登记或索引漂移，ZBIN 头错误。
 *
 * 每个场景复制一份临时协议树，跑 `protocol-check --phase=consumers --root=<tmp>`；
 * 只要有一个场景意外通过，本脚本失败。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const checker = path.join(here, "protocol-check.mjs");
const registryPath = path.join(repoRoot, "Documents/Protocol/protocols.json");
const registry = JSON.parse(fs.readFileSync(registryPath, "utf8"));

function copyTree(root) {
  fs.cpSync(path.join(repoRoot, "Documents/Protocol"), path.join(root, "Documents/Protocol"), { recursive: true });
  fs.copyFileSync(path.join(repoRoot, "README.md"), path.join(root, "README.md"));
  for (const protocol of registry.protocols) {
    for (const consumer of protocol.consumers ?? []) {
      const destination = path.join(root, consumer.path);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.copyFileSync(path.join(repoRoot, consumer.path), destination);
    }
  }
}

function expectFailure(name, mutate) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `zeros-protocol-negative-${name}-`));
  try {
    copyTree(root);
    mutate(root);
    const result = spawnSync(process.execPath, [checker, "--phase=consumers", `--root=${root}`], { encoding: "utf8" });
    if (result.status === 0) {
      process.stderr.write(`protocol-check negative: ${name} 意外通过\n`);
      return false;
    }
    return true;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const target = registry.protocols.find((protocol) => (protocol.consumers ?? []).length > 0);
if (target === undefined) {
  process.stderr.write("protocol-check negative: 没有带消费者的协议，无法生成夹具\n");
  process.exit(1);
}
const consumer = target.consumers[0];

const cases = [
  ["delete-consumer", (root) => {
    fs.rmSync(path.join(root, consumer.path));
  }],
  ["rename-symbol", (root) => {
    const file = path.join(root, consumer.path);
    const text = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, text.split(consumer.symbol).join(`${consumer.symbol}Renamed`));
  }],
  ["withdrawn-with-consumer", (root) => {
    const file = path.join(root, "Documents/Protocol/protocols.json");
    const document = JSON.parse(fs.readFileSync(file, "utf8"));
    const protocol = document.protocols.find((entry) => entry.id === target.id);
    protocol.status = "withdrawn";
    fs.writeFileSync(file, `${JSON.stringify(document, null, 2)}\n`);
  }],
  ["hand-edited-registry", (root) => {
    const file = path.join(root, "Documents/Protocol/Registry.md");
    fs.appendFileSync(file, "\n<!-- hand edit -->\n");
  }],
  ["tombstone-reuse", (root) => {
    const file = path.join(root, "Documents/Protocol/protocols.json");
    const document = JSON.parse(fs.readFileSync(file, "utf8"));
    document.tombstones.push({
      id: target.id,
      shortName: target.shortName,
      fullName: target.fullName,
      withdrawnIn: "P1",
      reason: "negative fixture",
      replacedBy: "none",
      document: target.document,
      schemaSha256: target.schema.sha256,
    });
    fs.writeFileSync(file, `${JSON.stringify(document, null, 2)}\n`);
  }],
  ["status-header-mismatch", (root) => {
    const file = path.join(root, "Documents/Protocol", target.document);
    const text = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, text.replace("> 规范状态：**规范性（Normative）**", "> 规范状态：**旧版（Legacy）**"));
  }],
  ["body-drift", (root) => fs.appendFileSync(path.join(root, "Documents/Protocol", target.document), "\ninvalid\n")],
  ...["Registry", "Index"].map((suffix) => [`instruction-${suffix}`, (root) => {
    const file = path.join(root, `Documents/Protocol/PhysicalHardware/Cpu/Instruction${suffix}.md`);
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replaceAll("movev", "invalid"));
  }]),
  ...[["magic", 0], ["version", 4], ["kind", 6], ["directory", 24], ["overflow", 39], ["reserved", 56]].map(
    ([name, offset]) => [`zbin-${name}`, (root) => {
      const file = path.join(root, "Documents/Protocol/Software/formats.json");
      const doc = JSON.parse(fs.readFileSync(file, "utf8"));
      const header = Buffer.from(doc.formats[0].fixtureHex, "hex");
      header[offset] ^= 255;
      doc.formats[0].fixtureHex = header.toString("hex");
      fs.writeFileSync(file, JSON.stringify(doc));
    }],
  ),
];

let failed = 0;
for (const [name, mutate] of cases) {
  if (!expectFailure(name, mutate)) failed += 1;
}
if (failed > 0) {
  process.stderr.write(`protocol-check negative failed: ${failed}/${cases.length}\n`);
  process.exit(1);
}
process.stdout.write(`protocol-check negative ok: ${cases.length}/${cases.length}\n`);
