/* rename phase-1 runtime gate: real native VFS + real NAS store + syscall wiring. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { kernelTarget, paths } from "./Build/Plan.mjs";
import { createStore } from "../ZerOS-PRO/Hardware/Nas/Server/nas-fs.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const p = paths(repo);
const outDir = path.join(repo, ".cache", "rename-runtime");
fs.mkdirSync(outDir, { recursive: true });
const output = path.join(outDir, "renamecheck");
const target = kernelTarget(repo);
const sources = target.sources.filter((file) => path.basename(file) !== "start.obr");
sources.push(path.join(repo, "ZerOS-PRO/Kernel/Test/renamecheck.obr"));
const compiler = process.env.OBRC || path.join(p.compiler, process.platform === "win32" ? "obrc.exe" : "obrc");
execFileSync(compiler, [
  ...sources,
  "--legacy",
  ...target.linkFlags,
  ...target.includes.flatMap((dir) => ["-I", dir]),
  "-o", output,
], { cwd: repo, stdio: "pipe", maxBuffer: 16 * 1024 * 1024 });

const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as Run } from "./Native/NativeRun";
      import { ZerOS as State } from "./Structure/NativeState";
      export const run = Run.Hardware.Cpu.runNative;
      export const fresh = State.Hardware.Cpu.freshNativeState;
      export const detail = Run.Hardware.Cpu.nativeFaultDetail;`,
    resolveDir: path.join(p.product, "Hardware/Cpu"),
    sourcefile: "rename-runtime-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const { run, fresh, detail } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);
const image = fs.readFileSync(output);
assert.equal(image.toString("ascii", 0, 4), "ZNB1", "rename fixture must use the native executor");
const memory = new Uint8Array(256 * 1024 * 1024);
memory.set(image);
const port = {
  limitBit: BigInt(memory.byteLength) * 8n,
  codeBuffer: image,
  codeBaseBit: 0,
  load: (bit) => memory[Number(bit / 8n)],
  store: (bit, value) => { memory[Number(bit / 8n)] = value; },
};
const result = run(fresh(96n), port, 1_000_000_000);
assert.equal(result.kind, "halt", `rename native execution fault: ${detail?.() ?? "unknown"}; rip=${result.state.rip}; regs=${result.state.reg.join(",")}`);
if (result.state.reg[0] !== 0n) {
  for (const base of [630400000, 630466000, 644431168, 644496896]) {
    const byte = base / 8;
    const count = Number(Buffer.from(memory.buffer, byte, 8).readBigUInt64LE());
    const needDir = Number(Buffer.from(memory.buffer, byte - 8, 8).readBigUInt64LE());
    let text = "";
    if (count >= 0 && count <= 8192) {
      for (let index = 0; index < count; index += 1) text += String.fromCharCode(memory[byte + 8 + index]);
    }
    console.error(`rename scratch ${base}: count=${count}, needDir=${needDir}, text=${JSON.stringify(text)}`);
  }
}
assert.equal(result.state.reg[0], 0n, `renamecheck case ${result.state.reg[0].toString()} failed`);

/* NAS evidence uses the actual host-backed store, including stable identity and open handles. */
const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-rename-runtime-"));
const bytes = (text) => new TextEncoder().encode(text);
try {
  const store = createStore(root);
  assert.equal((await store.call({ op: "mkdir", path: "/tree" })).status, 0);
  assert.equal((await store.call({ op: "mkdir", path: "/tree/sub" })).status, 0);
  const made = await store.call({ op: "open", path: "/tree/sub/leaf", mode: 2 });
  assert.equal(made.status, 0);
  assert.equal((await store.call({
    op: "write", handle: made.handle, offset: 0, dataBytes: bytes("source"),
  }, { binary: true })).status, 0);
  const before = await store.call({ op: "statx", path: "/tree/sub/leaf" });
  assert.equal((await store.call({ op: "setxattr", path: "/tree/sub/leaf", name: "user.note", dataBytes: bytes("keep") })).status, 0);
  const withXattr = await store.call({ op: "statx", path: "/tree/sub/leaf" });
  assert.equal((await store.call({ op: "rename", from: "/tree/sub/leaf", to: "/tree/sub/leaf" })).status, 0);
  const noOp = await store.call({ op: "statx", path: "/tree/sub/leaf" });
  assert.equal(noOp.generation, withXattr.generation, "same-path NAS rename is a metadata/event no-op");
  assert.equal(noOp.ino, withXattr.ino);
  assert.equal((await store.call({ op: "rename", from: "/tree/sub/leaf", to: "/tree/sub/leaf2" })).status, 0);
  const openMoved = await store.call({ op: "statx", path: "/tree/sub/leaf2" });
  assert.equal(openMoved.ino, before.ino, "open source file keeps its inode across rename");
  const readSource = await store.call({ op: "read", handle: made.handle, offset: 0, length: 6 }, { binary: true });
  assert.equal(Buffer.from(readSource.dataBytes).toString("utf8"), "source", "open source follows file rename");
  assert.equal((await store.call({ op: "close", handle: made.handle })).status, 0);
  /* Windows cannot reliably rename a directory while a descendant handle is open. */
  assert.equal((await store.call({ op: "rename", from: "/tree", to: "/moved" })).status, 0);
  const moved = await store.call({ op: "statx", path: "/moved/sub/leaf2" });
  assert.equal(moved.ino, before.ino, "directory rename preserves descendant inode");
  const xattr = await store.call({ op: "getxattr", path: "/moved/sub/leaf2", name: "user.note" });
  assert.equal(Buffer.from(xattr.dataBytes).toString("utf8"), "keep");

  const src = await store.call({ op: "open", path: "/src", mode: 2 });
  const dst = await store.call({ op: "open", path: "/dst", mode: 2 });
  await store.call({ op: "write", handle: src.handle, offset: 0, dataBytes: bytes("new") }, { binary: true });
  await store.call({ op: "write", handle: dst.handle, offset: 0, dataBytes: bytes("old") }, { binary: true });
  assert.equal((await store.call({ op: "rename", from: "/src", to: "/dst" })).status, 0);
  const oldRead = await store.call({ op: "read", handle: dst.handle, offset: 0, length: 3 }, { binary: true });
  assert.equal(Buffer.from(oldRead.dataBytes).toString("utf8"), "old", "overwritten open object retains old body");
  await store.call({ op: "write", handle: dst.handle, offset: 0, dataBytes: bytes("X") }, { binary: true });
  assert.equal(fs.readFileSync(path.join(root, "dst"), "utf8"), "new", "retired handle write cannot pollute replacement path");
  assert.equal((await store.call({ op: "close", handle: src.handle })).status, 0, "source handle closes cleanly");
  assert.equal((await store.call({ op: "close", handle: dst.handle })).status, 0, "retired target handle closes cleanly");
  await store.closeAll();
} finally {
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch (error) {
    if (error?.code !== "EPERM" && error?.code !== "ENOTEMPTY") throw error;
    console.warn(`rename-runtime: temporary directory cleanup deferred: ${error.code}`);
  }
}

/* The native matrix covers VFS; these assertions pin the second backend's syscall route. */
const syscall = fs.readFileSync(path.join(repo, "ZerOS-PRO/Kernel/Sys/syscall.obr"), "utf8");
const fd = fs.readFileSync(path.join(repo, "ZerOS-PRO/Kernel/Fs/fd.obr"), "utf8");
assert.ok(syscall.includes("long result = syscallRename(pid, a0, a1);"), "syscall 78 uses shared rename route");
assert.ok(syscall.includes("obr::nas::renameAt(oldCounted, newCounted)"), "NAS receives normalized counted paths");
assert.ok(syscall.includes("if (oldPath == newPath)"), "same canonical path is handled before NAS rename");
assert.ok(syscall.includes("return -18L;"), "mixed VFS/NAS routes return EXDEV");
assert.ok(fd.includes("deRfun fdNasRenamePaths(string oldPath, string newPath): void"), "open NAS hashes follow source subtree");
console.log("rename-runtime: native VFS path/type/permission/OFD/cwd/metadata/events + NAS identity/no-op/overwrite + syscall routing pass");
