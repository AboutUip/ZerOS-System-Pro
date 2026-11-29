/**
 * M-H panic 退出码口径探针（guest vs 裸映像）。
 *   node Compiler/ObrCompiler/tools/panic-exit-probe.mjs
 *
 * 背景：核上的 schedSweep 把普通 halt 固定成 procExit(core, 0)，靠 halt 表达不了
 * 非 0 退出。编译器对 guest 程序（build-guest 给每个用户程序的 `-pie -slot 0`，
 * 或编译单元声明了 svc 面）把 panic 收尾改成「写 fd 2 → 服务 28，退出码 255」；
 * 裸映像/纯 CPU 仿真保持 halt + rax = -1。
 *
 * 断言：
 *  1) 裸映像：panic-runtime 的 __panic 块没有 svc，只有 halt；沙盒跑出 exit=-1；
 *  2) guest：__panic 块按顺序有 服务 65（取 home）、服务 8（写 fd 2）、
 *     +128=255、服务 28（交退出码），最后仍留 halt 兜底；
 *  3) assert 失败走同一 __panic：assert-pass 编成 guest 同样带服务 28；
 *  4) defer 不回归：defer-order 裸映像仍 exit=0（四出口例）。
 *
 * 沙盒检查需要一个本地 runner。路径由 ZEROS_DEV_ROOT 指定（未设置时为仓库根
 * 已忽略的默认本地目录）；runner 缺失时跳过沙盒项并打印原因，编译/反汇编检查照常执行。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..", "..");
const devRoot = process.env.ZEROS_DEV_ROOT
  ? path.resolve(process.env.ZEROS_DEV_ROOT)
  : path.join(root, "dev");
const obrc = path.join(root, "Compiler/ObrCompiler/obrc.exe");
const examples = path.join(root, "Compiler/ObrCompiler/examples");
const runner = path.join(devRoot, "Debug/obr-m1/run-image.mjs");
const sandboxAvailable = fs.existsSync(runner);
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "obrc-panic-"));

let failed = 0;
function check(name, ok, detail) {
  if (ok) {
    console.log(`过 ${name}`);
  } else {
    failed += 1;
    console.log(`挂 ${name}${detail ? "  " + detail : ""}`);
  }
}

/* 编一份带 .zap 的映像，返回 { status, diag, zap }。 */
function compile(source, extra) {
  const name = path.basename(source, ".obr");
  const out = path.join(scratch, `${name}-${extra.length ? "guest" : "bare"}`);
  const result = spawnSync(obrc, [`Compiler/ObrCompiler/examples/${source}`, ...extra, "-o", out, "-zap"], {
    cwd: root,
    encoding: "utf8",
  });
  const zapPath = `${out}.zap`;
  const zap = fs.existsSync(zapPath) ? fs.readFileSync(zapPath, "utf8") : "";
  return { status: result.status, diag: ((result.stderr || "") + (result.stdout || "")).trim(), out, zap };
}

/* __panic 块：从 `__panic:` 到文件末尾（它是最后一组例程）。 */
function panicBlock(zap) {
  const lines = zap.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === "__panic:");
  return start < 0 ? [] : lines.slice(start).map((line) => line.trim()).filter(Boolean);
}

function hasSequence(lines, sequence) {
  for (let at = 0; at + sequence.length <= lines.length; at += 1) {
    let same = true;
    for (let i = 0; i < sequence.length; i += 1) {
      if (lines[at + i] !== sequence[i]) {
        same = false;
        break;
      }
    }
    if (same) return at;
  }
  return -1;
}

/* 沙盒：裸映像必须 halt 且 rax = -1。 */
function sandboxExit(image) {
  if (!sandboxAvailable) return null;
  const run = spawnSync(process.execPath, [runner, image], { encoding: "utf8", timeout: 60000 });
  const match = /exit=(-?\d+)/.exec(run.stdout || "");
  return match ? Number(match[1]) : null;
}

function skipSandbox(name) {
  console.log(`跳过 ${name}：本地 runner 不存在（${runner}）；设置 ZEROS_DEV_ROOT 可启用`);
}

const bare = compile("panic-runtime.obr", []);
check("裸映像 panic-runtime 编译通过", bare.status === 0, bare.diag);

const bareBlock = panicBlock(bare.zap);
check("裸映像 __panic 不发 svc", bareBlock.every((line) => !line.startsWith("svc ")), bareBlock.join(" | "));
check("裸映像 __panic 以 halt 收尾", bareBlock.includes("halt"), bareBlock.join(" | "));
if (sandboxAvailable) {
  const bareExit = sandboxExit(bare.out);
  check("裸映像沙盒 rax = -1", bareExit === -1, `exit=${bareExit}`);
} else {
  skipSandbox("裸映像沙盒 rax = -1");
}

const guest = compile("panic-runtime.obr", ["-pie", "-slot", "0"]);
check("guest panic-runtime 编译通过", guest.status === 0, guest.diag);

const guestBlock = panicBlock(guest.zap);
const home = hasSequence(guestBlock, ["place r1, 65", "svc r0, r1"]);
const write = hasSequence(guestBlock, ["place r1, 8", "svc r0, r1"]);
/* 退出码整段：窗口 +128 = 255，然后服务 28。 */
const exitAt = hasSequence(guestBlock, [
  "place r5, 128",
  "add r5, r3, r5",
  "place r0, 255",
  "sti.64 r0, r5",
  "place r1, 28",
  "svc r0, r1",
]);
check("guest __panic 用服务 65 取窗口", home >= 0, guestBlock.join(" | "));
check("guest __panic 用服务 8 写 fd 2", write >= 0, guestBlock.join(" | "));
check("guest __panic 把 255 写进窗口 +128 后调服务 28", exitAt >= 0, guestBlock.join(" | "));
check("guest __panic 在写 fd 2 之后才退出", exitAt > write && write >= 0, `write@${write} exit@${exitAt}`);
check("guest __panic 仍留 halt 兜底", guestBlock.includes("halt"), guestBlock.join(" | "));

const assertGuest = compile("assert-pass.obr", ["-pie", "-slot", "0"]);
check("guest assert-pass 编译通过", assertGuest.status === 0, assertGuest.diag);
check(
  "assert 失败走同一 __panic（服务 28）",
  hasSequence(panicBlock(assertGuest.zap), ["place r1, 28", "svc r0, r1"]) >= 0
);

const deferBare = compile("defer-order.obr", []);
check("defer-order 编译通过", deferBare.status === 0, deferBare.diag);
if (sandboxAvailable) {
  const deferExit = sandboxExit(deferBare.out);
  check("defer/析构四出口不回归（exit=0）", deferExit === 0, `exit=${deferExit}`);
} else {
  skipSandbox("defer/析构四出口不回归（exit=0）");
}

fs.rmSync(scratch, { recursive: true, force: true });
console.log(`\npanic 退出码探针：${failed === 0 ? "全部通过" : `${failed} 项失败`}`);
process.exit(failed === 0 ? 0 : 1);
