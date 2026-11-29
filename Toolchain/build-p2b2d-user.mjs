import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildZapImage } from "./zap-image.mjs";

/* P2b-2d 用户态探针映像：
   - /os/sh.p2b2d：sh.obr 的测试变体，多一个 irqprobe builtin；
   - /boot/zapirq.p2b2d、/boot/zapirqipi.p2b2d：直线 ZAP trap body。
   生产 /os/sh.p2a、/bin、P2a hash 不变。 */

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const compiler = path.join(repo, "Compiler", "ObrCompiler", "obrc.exe");
const user = path.join(repo, "ZerOS-PRO", "Resource", "User");
const lib = path.join(repo, "Compiler", "ObrCompiler", "lib");
const root = path.join(repo, "ZerOS-PRO", "Hardware", "Nas", "Root");
const temp = path.join(repo, "dev", "Temp", "p2b2d-user");

const includes = [
  user,
  lib,
  path.join(repo, "ZerOS-PRO", "Hardware", "Memory"),
  path.join(repo, "ZerOS-PRO", "Hardware", "Motherboard"),
];

function fail(message) {
  console.error(`p2b2d-user: ${message}`);
  process.exit(1);
}

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function copyHandler(source, target) {
  const text = fs.readFileSync(source, "utf8");
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0 && !line.startsWith("#"));
  if (lines.length < 1 || lines.length > 64) fail(`${path.basename(source)} has ${String(lines.length)} instructions`);
  const allow = /^(place|add|sub|and|or|xor|shl|shr|eq|lt|le|gt|ge|not|ldi\.(octet|16|32|64)|sti\.(octet|16|32|64)|load\.(octet|16|32|64)|store\.(octet|16|32|64))\b/u;
  for (const line of lines) {
    if (!allow.test(line)) fail(`${path.basename(source)} rejects: ${line}`);
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${lines.join("\n")}\n`, "utf8");
  process.stdout.write(`p2b2d-user handler ${path.basename(target)} instructions=${String(lines.length)} sha256=${sha256(fs.readFileSync(target))}\n`);
}

const shellSource = path.join(user, "sh.obr");
let shell = fs.readFileSync(shellSource, "utf8");

const probeFunction = `/* P2b-2d test builtin: 在自己的用户窗口内等待 timer/IPI trap 计数器。
   只用公开 memory/obr.sys API；不读 KCPU、不读窗口外、不用内核 offset。 */
deRfun irqProbe(long home): long {
  /* 测试 shell 的 32 MiB loader slot：最后 4 KiB 是 vIRQ 页。
     用户 API 不暴露 slot 长度，这里是探针专用的冻结常量；host 在 trap.arm 再校验窗口。 */
  long page = home + 268402688L;
  long spin = 0L;
  while (spin < 160000000L && memory::load64(page + 64L) < 300L) {
    spin = spin + 1L;
  }
  long timer = memory::load64(page + 64L);
  long ack = memory::load64(page + 128L);
  long ipi = memory::load64(page + 512L);
  /* 2/1 拓扑负例：核心 4 不在 host/guest online 掩码里，spawn 必须拒绝。 */
  long offline = obr::sys::spawn(home, "/bin/true", -1L, -1L, 4L);
  memory::store64(offline, home + 3712L);
  memory::store64(offline == -16L ? 0xA5A5L : 0xDEADL, home + 3776L);
  if (timer >= 300L && ack == timer && ipi >= 1L && offline == -16L) {
    memory::store64(0L, home + 3648L);
    obr::sys::puts(1L, home, "IRQ PROBE OK\\n");
    return 0L;
  }
  memory::store64(1L, home + 3648L);
  obr::sys::puts(2L, home, "IRQ PROBE FAIL\\n");
  return 1L;
}

`;

const parseAnchor = "deRfun parseSegment(long home, long lineStart, long lineEnd): void {";
if (!shell.includes(parseAnchor)) fail("parseSegment anchor missing");
if (shell.includes("irqProbe(")) fail("sh.obr already contains irqProbe");
shell = shell.replace(parseAnchor, `${probeFunction}${parseAnchor}`);

const rcRunAnchor = "  runScript(home, total);";
if (!shell.includes(rcRunAnchor)) fail("runScript(main) anchor missing");
shell = shell.replace(rcRunAnchor, `  /* P2b-2e 2/1：只有 1 个用户 CPU，/etc/rc 不在这里驱动外部命令。
     直接跑 300 次 timer/IPI trap，再进入交互提示符。 */
  memory::store64(irqProbe(home), home + 3600L);`);

const rcAnchor = "  /* rc-test: the full P2a test set (formerly all of /etc/rc). The kernel keeps";
if (!shell.includes(rcAnchor)) fail("rc-test anchor missing");
shell = shell.replace(rcAnchor, `  if (wordEq(wordAt(home, 0L), wordLen(home, 0L), "irqprobe") == 1L) {
    memory::store64(irqProbe(home), home + 3600L);
    return 0L;
  }
${rcAnchor}`);

fs.mkdirSync(temp, { recursive: true });
const probeSource = path.join(temp, "sh.p2b2d.obr");
fs.writeFileSync(probeSource, shell, "utf8");

const stem = path.join(temp, "sh-3");
const args = [
  probeSource,
  path.join(user, "obr.sys.obr"),
  path.join(lib, "obr.text.obr"),
  "-slot", "3",
  "-zap",
  ...includes.flatMap((dir) => ["-I", dir]),
  "-o", stem,
];
const result = spawnSync(compiler, args, { encoding: "utf8" });
if (result.status !== 0) {
  process.stderr.write(result.stderr || result.stdout || "obrc failed\n");
  process.exit(result.status ?? 1);
}
const zapText = fs.readFileSync(`${stem}.zap`, "utf8");
const image = buildZapImage(zapText, { abiHash: Buffer.alloc(16) });
if (!zapText.includes("268402688") || !zapText.includes("160000000")) {
  fail("compiled shell has no irqProbe body");
}
const shellOut = path.join(root, "os", "sh.p2b2d");
fs.mkdirSync(path.dirname(shellOut), { recursive: true });
fs.writeFileSync(shellOut, image);
process.stdout.write(`p2b2d-user sh bytes=${String(image.length)} sha256=${sha256(image)} zap=${String(zapText.length)}\n`);

copyHandler(path.join(user, "zapirq.p2b2d.zap"), path.join(root, "boot", "zapirq.p2b2d"));
copyHandler(path.join(user, "zapirqipi.p2b2d.zap"), path.join(root, "boot", "zapirqipi.p2b2d"));
copyHandler(path.join(user, "zapirqext.p2b2d.zap"), path.join(root, "boot", "zapirqext.p2b2d"));
