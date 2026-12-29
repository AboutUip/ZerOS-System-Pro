/* Native termio/syscall159/command regressions with recording ABI and kernel doubles.
   No PTY is emulated here: the kernel fixture checks the production fd-to-node/path
   helper directly, while the command fixture executes the real tty implementation. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const lib = path.join(repo, "Compiler/ObrCompiler/lib/obr");
const compiler = path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
const memoryDir = path.join(repo, "ZerOS-PRO/Hardware/Memory");
const work = path.join(repo, "dev/tmp", `termio-native-${String(process.pid)}`);
fs.mkdirSync(work, { recursive: true });

const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as Run } from "./Native/NativeRun";
      import { ZerOS as State } from "./Structure/NativeState";
      export const runNative = Run.Hardware.Cpu.runNative;
      export const nativeFaultDetail = Run.Hardware.Cpu.nativeFaultDetail;
      export const fresh = State.Hardware.Cpu.freshNativeState;`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "termio-native-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const runtime = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { runNative, fresh, nativeFaultDetail } = runtime;

const read = (file) => fs.readFileSync(file, "utf8").replace(/\r\n/gu, "\n");
const withoutImports = (text) => text.split("\n").filter((line) => !/^import\s/u.test(line.trim())).join("\n");
const fixtureBody = (text) => withoutImports(text).replace(/^#VERSION 2\s*/u, "");
const slice = (text, startMarker, endMarker) => {
  const start = text.indexOf(startMarker);
  const end = text.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0 && end > start, `fixture source markers: ${startMarker}`);
  return text.slice(start, end);
};
const compile = (name, source) => {
  const input = path.join(work, `${name}.obr`);
  const output = path.join(work, name);
  fs.writeFileSync(input, source, "utf8");
  const result = spawnSync(compiler, [
    input, "--legacy", "-zap", "-slot", "0", "-I", memoryDir, "-o", output,
  ], { encoding: "utf8", timeout: 120000, windowsHide: true });
  assert.equal(result.status, 0, `${name}: ${result.stderr || result.stdout}`);
  const image = fs.readFileSync(output);
  assert.equal(image.subarray(0, 4).toString("ascii"), "ZNB1", `${name} uses the native executor`);
  return image;
};
const execute = (name, image) => {
  const memory = new Uint8Array(32 * 1024 * 1024);
  memory.set(image, 0);
  const result = runNative(fresh(96n), {
    limitBit: BigInt(memory.length) * 8n,
    load: (bit) => memory[Number(bit / 8n)] ?? 0,
    store: (bit, value) => { memory[Number(bit / 8n)] = value & 255; },
  }, 50_000_000);
  assert.equal(result.kind, "halt", `${name}: ${nativeFaultDetail?.() ?? "native fault"}`);
  return BigInt.asIntN(64, result.state.reg[0]);
};

try {
  const termio = withoutImports(read(path.join(lib, "term/termio.obr")));
  const publicSlice = slice(termio,
    "@Fails deRfun obr::termio::isTerminal(",
    "@Fails deRfun obr::termio::path():");
  fs.writeFileSync(path.join(work, "fixture.mr"), [
    read(path.join(lib, "sys/status.mr")),
    read(path.join(lib, "term/termio.mr")),
    "namespace obr { namespace abi {",
    "deRfun termMode(long fd, long* mode): long;",
    "deRfun termPath(string* out): long;",
    "deRfun termPathAt(long fd, string* out): long;",
    "} }",
  ].join("\n"), "utf8");
  const publicImage = compile("termio-public-native", [
    "#VERSION 2\nimport memory;\nimport fixture;",
    fixtureBody(read(path.join(here, "fixtures/termio-native.obr"))),
    publicSlice,
  ].join("\n"));
  assert.equal(execute("termio-public-native", publicImage), 0n, "public termio recording ABI fixture exit code");

  const syscall = read(path.join(repo, "ZerOS-PRO/Kernel/Sys/syscall.obr"));
  const kernelSlice = slice(syscall,
    "deRfun syscallTtyName(",
    "deRfun syscallDispatch(");
  assert.equal(kernelSlice.includes("pttyNumber"), false, "fd terminal path does not synthesize a PTY number");
  assert.ok(syscall.includes("return syscallTtyName(procCurrentPid(), fdTable, a0, a1, a2);"),
    "syscall159 forwards both the legacy selector and fd");
  fs.writeFileSync(path.join(work, "fixture.mr"),
    "deRfun syscallTtyName(long pid, long fdTable, long address, long fd, long byFd): long;\n", "utf8");
  const kernelImage = compile("termio-kernel-native", [
    "#VERSION 2\nimport memory;\nimport fixture;",
    fixtureBody(read(path.join(here, "fixtures/termio-kernel-native.obr"))),
    kernelSlice,
  ].join("\n"));
  assert.equal(execute("termio-kernel-native", kernelImage), 0n, "kernel syscall159 fixture exit code");

  const signalSlice = slice(syscall,
    "deRfun syscallPtySignal(",
    "deRfun syscallGroupExists(");
  fs.writeFileSync(path.join(work, "fixture.mr"),
    "deRfun syscallPtySignal(long fdTable, long fd): void;\n", "utf8");
  const signalImage = compile("pty-signal-native", [
    "#VERSION 2\nimport memory;\nimport fixture;",
    fixtureBody(read(path.join(here, "fixtures/pty-signal-native.obr"))),
    signalSlice,
  ].join("\n"));
  assert.equal(execute("pty-signal-native", signalImage), 0n, "shared PTY signal helper fixture exit code");
  const guestsvc = read(path.join(repo, "ZerOS-PRO/Kernel/Exec/guestsvc.obr"));
  assert.ok(guestsvc.includes("syscallPtySignal(table, fd);"), "guest write services use the shared PTY signal helper");
  assert.ok(syscall.includes("syscallPtySignal(fdTable, a0);"), "synchronous write uses the shared PTY signal helper");

  const testCommand = read(path.join(repo, "ZerOS-PRO/Resource/Bin/test.obr"));
  const terminalTest = slice(testCommand,
    "@Fails deRfun terminalTest(",
    "@Fails deRfun unary(");
  assert.ok(testCommand.includes("return terminalTest(fd)?;"), "test -t forwards the parsed descriptor");
  assert.ok(testCommand.includes("return stop(2L);"), "test keeps expression error exit status 2");
  const ttyCommand = withoutImports(read(path.join(repo, "ZerOS-PRO/Resource/Bin/tty.obr")))
    .replace(/^#VERSION 2\s*$/gmu, "")
    .replace(/^#DYN\s*$/gmu, "")
    .replace("deRfun main(", "deRfun ttyMain(");
  fs.writeFileSync(path.join(work, "fixture.mr"), [
    read(path.join(lib, "term/termio.mr")),
    "@Fails deRfun terminalTest(long fd): long;",
    "deRfun ttyMain(array[string] args): int;",
    "namespace obr { namespace fd { @Fails deRfun write(long fd, string text): long; } }",
    "namespace obr { namespace proc { deRfun home(): long; } }",
    "namespace obr { namespace print { deRfun text(long home, string text): long; deRfun flush(long home): long; } }",
    "namespace obr { namespace exit { deRfun once(long code): long; } }",
  ].join("\n"), "utf8");
  const commandImage = compile("termio-commands-native", [
    "#VERSION 2\nimport memory;\nimport fixture;",
    fixtureBody(read(path.join(here, "fixtures/termio-commands-native.obr"))),
    terminalTest,
    ttyCommand,
  ].join("\n"));
  assert.equal(execute("termio-commands-native", commandImage), 0n, "test/tty command fixture exit code");

  const abi = read(path.join(lib, "abi/core.obr"));
  assert.ok(abi.includes("abiSyscall(159L, bits / 8L, fd, byFd, 0L, 0L, 0L)"),
    "private ABI passes fd and selector directly to syscall159");
  assert.ok(abi.includes("return abiTermPath(0L, 0L, out);") && abi.includes("return abiTermPath(fd, 1L, out);"),
    "legacy and fd-aware termPath forms remain distinct");
  console.log("termio-native: fd>2, canonical paths/errors, shared PTY signal delivery for sync and guest writes, tty consumers ok");
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
