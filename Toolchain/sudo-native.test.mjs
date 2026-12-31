/* Run the production sudo entry point on the native CPU with recording account and terminal services. */
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import console from "node:console";
import process from "node:process";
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
const work = path.join(repo, "dev/tmp", `sudo-native-${String(process.pid)}`);
fs.mkdirSync(work, { recursive: true });

const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as Run } from "./Native/NativeRun";
      import { ZerOS as State } from "./Structure/NativeState";
      export const runNative = Run.Hardware.Cpu.runNative;
      export const nativeFaultDetail = Run.Hardware.Cpu.nativeFaultDetail;
      export const fresh = State.Hardware.Cpu.freshNativeState;`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "sudo-native-entry.ts",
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

const command = (name) => read(path.join(repo, "ZerOS-PRO/Resource/Bin", name + ".obr"));
const library = (name) => read(path.join(lib, name));
try {
  // sudo: the recording exec returns failure instead of replacing the test process.
  // Verify the event trace separately so a failed exec cannot mask a denied request.
  fs.writeFileSync(path.join(work, "fixture.mr"),
    ["proc/proc", "proc/exit", "term/termio", "text/text"].map(n => library(n + ".mr")).join("\n"));
  const accountLib = read(path.join(repo, "ZerOS-PRO/Resource/Bin/lib/userlib.obr"));
  const helpers = ["ubFind", "ubTrimLine", "ubFieldOf", "ubParseDec", "ubDec", "ubTextOct",
    "ubArgsClear", "ubEnvAdd", "ubReadStringBits"].map(name => slice(accountLib, "deRfun " + name + "(", "\n}").concat("\n}"));
  const sudoCases = [
    // scenario, arguments, status, expected events (see fixtures/sudo-native.obr)
    [10, ["id", "中"], 1, 12345], [0, ["-V"], 0, 7], [0, ["-h"], 0, 7],
    [0, [], 1, 0], [0, ["-u"], 1, 0], [0, ["-E", "id"], 1, 0],
    [0, ["-n", "id"], 1, 0], [0, ["-nS", "id"], 1, 0],
    [0, ["-u", "guest", "id"], 1, 0], [0, ["-s"], 1, 0],
    [0, ["-i"], 1, 0], [0, ["-lv"], 1, 0], [0, ["-v", "id"], 1, 0],
    [0, ["-l"], 0, 127], [0, ["-l", "sh"], 1, 0], [0, ["-v"], 0, 12],
    [0, ["--user=root", "/bin/id"], 1, 12345], [0, ["-u#0", "id"], 1, 12345],
    [0, ["--user", "nobody", "id"], 1, 0], [0, ["/tmp/id"], 1, 0],
    [1, ["-n", "id"], 1, 5], [1, ["-iu", "guest"], 1, 3465],
    [2, ["id"], 1, 0], [2, ["-S", "id"], 1, 12345],
    [3, ["-n", "id"], 1, 345], [3, ["-n", "sh"], 1, 0],
    [4, ["id"], 1, 0], [5, ["id"], 1, 0], [6, ["id"], 1, 121212],
    [7, ["id"], 1, 123], [8, ["id"], 1, 1234], [9, ["-H", "--", "id", "-u"], 1, 12345],
  ];
  const sudoChecks = sudoCases.map(([scenario, args, status, trace], i) => {
    const items = ["sudo", ...args];
    return [
      `reset(${scenario}L);`,
      `array[string] args${i} = new array[string](${items.length});`,
      ...items.map((arg, j) => `args${i}[${j}] = ${JSON.stringify(arg)};`),
      `if (runCommand(args${i}) != ${status}) { return ${i * 10 + 1}; }`,
      `if (memory::load64(Events) != ${trace}L) { return ${i * 10 + 2}; }`,
      `if (memory::load64(Echo) != 7L) { return ${i * 10 + 3}; }`,
    ].join("\n");
  });
  const sudoProgram = command("sudo").replace(/^(?:#VERSION 2|#DYN|import [^;]+;).*$/gmu, "")
    .replace("deRfun main(", "deRfun runCommand(");
  const sudoImage = compile("sudo", [
    "#VERSION 2\nimport memory;\nimport fixture;", ...helpers,
    library("text/text.obr").replace(/^import [^;]+;.*$/gmu, ""),
    read(path.join(here, "fixtures/sudo-native.obr")), sudoProgram,
    "deRfun main(): int {", ...sudoChecks, "return 0; }",
  ].join("\n"));
  const sudoCode = Number(execute("sudo", sudoImage));
  assert.equal(sudoCode, 0, `sudo case ${JSON.stringify(sudoCases[Math.floor(sudoCode / 10)])} failed: ${["", "exit status", "authorization trace", "echo restore"][sudoCode % 10]}`);
  console.log(`sudo-native: ${sudoCases.length} cases passed`);
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
