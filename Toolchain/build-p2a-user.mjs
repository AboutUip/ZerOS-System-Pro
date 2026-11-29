import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildZapImage } from "./zap-image.mjs";

/* P2a 用户态映像：所有程序按目标核心 slot 编译成 ZAP 文本，再包成 zeros.zap/1。
   核心 3 = 引导 shell；核心 4/5 = 命令左/右（pipe）。 */
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const compiler = path.join(repo, "Compiler", "ObrCompiler", "obrc.exe");
const user = path.join(repo, "ZerOS-PRO", "Resource", "User");
const lib = path.join(repo, "Compiler", "ObrCompiler", "lib");
const root = path.join(repo, "ZerOS-PRO", "Hardware", "Nas", "Root");
const temp = path.join(repo, "dev", "Temp", "p2a-user");

const includes = [
  user,
  lib,
  path.join(repo, "ZerOS-PRO", "Hardware", "Memory"),
  path.join(repo, "ZerOS-PRO", "Hardware", "Motherboard"),
];

const common = [path.join(user, "obr.sys.obr"), path.join(lib, "obr.text.obr")];
const programs = [
  { name: "sh", source: "sh.obr", slot: 3, output: path.join(root, "os", "sh.p2a") },
  { name: "echo", source: "echo.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "echo") },
  { name: "echo", source: "echo.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "echo") },
  { name: "cat", source: "cat.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "cat") },
  { name: "cat", source: "cat.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "cat") },
  { name: "ls", source: "ls.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "ls") },
  { name: "ls", source: "ls.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "ls") },
  { name: "id", source: "id.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "id") },
  { name: "id", source: "id.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "id") },
  { name: "kill", source: "kill.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "kill") },
  { name: "kill", source: "kill.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "kill") },
  { name: "audit", source: "audit.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "audit") },
  { name: "audit", source: "audit.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "audit") },
  { name: "bench", source: "bench.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "bench") },
  { name: "bench", source: "bench.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "bench") },
  { name: "benchfull", source: "benchfull.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "benchfull") },
  { name: "benchfull", source: "benchfull.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "benchfull") },
  { name: "hello", source: "hello.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "hello") },
  { name: "hello", source: "hello.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "hello") },
  { name: "sigtest", source: "sigtest.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "sigtest") },
  { name: "sigtest", source: "sigtest.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "sigtest") },
  { name: "rand", source: "rand.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "rand") },
  { name: "rand", source: "rand.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "rand") },
  { name: "ptytest", source: "ptytest.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "ptytest") },
  { name: "ptytest", source: "ptytest.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "ptytest") },
  { name: "authtest", source: "authtest.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "authtest") },
  { name: "authtest", source: "authtest.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "authtest") },
  { name: "true", source: "true.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "true") },
  { name: "true", source: "true.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "true") },
  { name: "false", source: "false.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "false") },
  { name: "false", source: "false.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "false") },
  { name: "pwd", source: "pwd.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "pwd") },
  { name: "pwd", source: "pwd.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "pwd") },
  { name: "uname", source: "uname.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "uname") },
  { name: "uname", source: "uname.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "uname") },
  { name: "whoami", source: "whoami.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "whoami") },
  { name: "whoami", source: "whoami.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "whoami") },
  { name: "sleep", source: "sleep.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "sleep") },
  { name: "sleep", source: "sleep.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "sleep") },
  { name: "randtest", source: "randtest.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "randtest") },
  { name: "randtest", source: "randtest.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "randtest") },
  { name: "permtest", source: "permtest.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "permtest") },
  { name: "permtest", source: "permtest.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "permtest") },
  { name: "stat", source: "stat.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "stat") },
  { name: "stat", source: "stat.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "stat") },
  { name: "chmod", source: "chmod.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "chmod") },
  { name: "chmod", source: "chmod.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "chmod") },
  { name: "chown", source: "chown.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "chown") },
  { name: "chown", source: "chown.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "chown") },
  { name: "mkdir", source: "mkdir.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "mkdir") },
  { name: "mkdir", source: "mkdir.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "mkdir") },
  { name: "rm", source: "rm.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "rm") },
  { name: "rm", source: "rm.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "rm") },
  { name: "mv", source: "mv.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "mv") },
  { name: "mv", source: "mv.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "mv") },
  { name: "shatest", source: "shatest.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "shatest"), extra: [path.join(user, "sha256.obr")] },
  { name: "shatest", source: "shatest.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "shatest"), extra: [path.join(user, "sha256.obr")] },
  { name: "pbkdf2test", source: "pbkdf2test.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "pbkdf2test"), extra: [path.join(user, "sha256.obr"), path.join(user, "pbkdf2.obr")] },
  { name: "pbkdf2test", source: "pbkdf2test.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "pbkdf2test"), extra: [path.join(user, "sha256.obr"), path.join(user, "pbkdf2.obr")] },
  { name: "base64test", source: "base64test.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "base64test"), extra: [path.join(user, "base64.obr")] },
  { name: "base64test", source: "base64test.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "base64test"), extra: [path.join(user, "base64.obr")] },
  { name: "passwd", source: "passwd.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "passwd"), extra: [path.join(user, "sha256.obr"), path.join(user, "pbkdf2.obr"), path.join(user, "base64.obr")] },
  { name: "passwd", source: "passwd.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "passwd"), extra: [path.join(user, "sha256.obr"), path.join(user, "pbkdf2.obr"), path.join(user, "base64.obr")] },
  { name: "sutest", source: "sutest.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "sutest"), extra: [path.join(user, "sha256.obr"), path.join(user, "pbkdf2.obr"), path.join(user, "base64.obr")] },
  { name: "sutest", source: "sutest.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "sutest"), extra: [path.join(user, "sha256.obr"), path.join(user, "pbkdf2.obr"), path.join(user, "base64.obr")] },
  { name: "su", source: "su.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "su"), extra: [path.join(user, "sha256.obr"), path.join(user, "pbkdf2.obr"), path.join(user, "base64.obr")] },
  { name: "su", source: "su.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "su"), extra: [path.join(user, "sha256.obr"), path.join(user, "pbkdf2.obr"), path.join(user, "base64.obr")] },
  { name: "login", source: "login.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "login") },
  { name: "login", source: "login.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "login") },
  { name: "who", source: "who.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "who") },
  { name: "who", source: "who.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "who") },
  { name: "last", source: "last.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "last") },
  { name: "last", source: "last.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "last") },
  { name: "getty", source: "getty.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "getty") },
  { name: "getty", source: "getty.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "getty") },
  { name: "ulimit", source: "ulimit.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "ulimit") },
  { name: "ulimit", source: "ulimit.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "ulimit") },
  { name: "ps", source: "ps.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "ps") },
  { name: "ps", source: "ps.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "ps") },
  { name: "free", source: "free.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "free") },
  { name: "free", source: "free.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "free") },
  { name: "df", source: "df.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "df") },
  { name: "df", source: "df.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "df") },
  { name: "tty", source: "tty.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "tty") },
  { name: "tty", source: "tty.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "tty") },
  { name: "cp", source: "cp.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "cp") },
  { name: "cp", source: "cp.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "cp") },
  { name: "touch", source: "touch.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "touch") },
  { name: "touch", source: "touch.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "touch") },
  { name: "head", source: "head.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "head") },
  { name: "head", source: "head.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "head") },
  { name: "wc", source: "wc.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "wc") },
  { name: "wc", source: "wc.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "wc") },
  { name: "grep", source: "grep.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "grep") },
  { name: "grep", source: "grep.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "grep") },
  { name: "uptime", source: "uptime.obr", slot: 4, output: path.join(root, "boot", "p2a", "bin", "4", "uptime") },
  { name: "uptime", source: "uptime.obr", slot: 5, output: path.join(root, "boot", "p2a", "bin", "5", "uptime") },
];

fs.mkdirSync(temp, { recursive: true });
if (!fs.existsSync(compiler)) {
  console.error(`找不到 ${compiler}`);
  process.exit(2);
}

for (const program of programs) {
  const stem = path.join(temp, `${program.name}-${program.slot}`);
  const args = [
    path.join(user, program.source),
    ...common,
    ...(program.extra ?? []),
    "-slot",
    String(program.slot),
    "-zap",
    ...includes.flatMap((dir) => ["-I", dir]),
    "-o",
    stem,
  ];
  const result = spawnSync(compiler, args, { encoding: "utf8" });
  if (result.status !== 0) {
    process.stderr.write(result.stderr || result.stdout || `obrc failed: ${program.name}\n`);
    process.exit(result.status ?? 1);
  }
  const zapPath = `${stem}.zap`;
  const text = fs.readFileSync(zapPath, "utf8");
  const image = buildZapImage(text, { abiHash: Buffer.alloc(16) });
  fs.mkdirSync(path.dirname(program.output), { recursive: true });
  fs.writeFileSync(program.output, image);
  const digest = crypto.createHash("sha256").update(image).digest("hex");
  process.stdout.write(`p2a-user ${program.name}@${program.slot} bytes=${image.length} sha256=${digest}\n`);
}

/* 存在即选 P2a；删除此文件即回旧内核。 */
fs.mkdirSync(path.join(root, "boot"), { recursive: true });
fs.writeFileSync(path.join(root, "boot", "kernel-select"), "p2a\n");
process.stdout.write("p2a-user selected /kernel/start.p2a\n");

