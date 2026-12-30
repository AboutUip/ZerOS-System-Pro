/* Exercise production command parsers on the native CPU with a small recording filesystem. */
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
const work = path.join(repo, "dev/tmp", `file-options-native-${String(process.pid)}`);
fs.mkdirSync(work, { recursive: true });

const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as Run } from "./Native/NativeRun";
      import { ZerOS as State } from "./Structure/NativeState";
      export const runNative = Run.Hardware.Cpu.runNative;
      export const nativeFaultDetail = Run.Hardware.Cpu.nativeFaultDetail;
      export const fresh = State.Hardware.Cpu.freshNativeState;`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "file-options-native-entry.ts",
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
const body = (name) => library(name + ".obr").replace(/^(?:#VERSION 2|import [^;]+;).*$/gmu, "");
try {
  fs.writeFileSync(path.join(work, "fixture.mr"), [
    ...["env/cli", "time/calendar", "fs/info", "fs/dir", "fs/item", "text/lead", "text/num", "sys/status"].map((name) => library(name + ".mr")),
    `namespace obr {
      namespace proc { deRfun home(): long; }
      namespace text { deRfun span(string text): long; }
      namespace print { deRfun text(long home, string text): long; }
    }`,
  ].join("\n"));
  const real = command("realpath");
  const rm = command("rm");
  const image = compile("file-options", [
    "#VERSION 2\nimport memory;\nimport fixture;",
    body("env/cli"), body("text/num"), body("time/calendar"), body("text/lead"), body("sys/status"),
    slice(command("chmod"), "deRfun readOctal(", "deRfun loadMode("),
    slice(command("ls"), "deRfun shortName(", "deRfun main("),
    slice(command("stat"), "deRfun kindName(", "deRfun formatted("),
    slice(command("touch"), "deRfun twoDigits(", "deRfun plant("),
    slice(real, "deRfun pushComp(", "deRfun main("),
    slice(rm, "deRfun allSlash(", "deRfun ask("),
    rm.slice(rm.indexOf("deRfun removeOne(")).replace("deRfun main(", "deRfun runRm("),
    read(path.join(here, "fixtures/file-options-native.obr")),
  ].join("\n"));
  assert.equal(execute("file-options", image), 0n, "guest file command regression case");
  console.log("file-options-native: option order, recursive removal, protected paths, path resolution, dates, stat fields, permissions and listing flags passed");
  // Keep the command bodies intact except for the program entry point. Only the
  // process window and filesystem are replaced by recording implementations.
  const headers = ["env/cli", "sys/status", "sys/print", "sys/atomic", "sys/oct",
    "proc/proc", "proc/exit", "text/text", "fs/ops"];
  fs.writeFileSync(path.join(work, "fixture.mr"), headers.map((n) => library(n + ".mr")).join("\n"));
  for (const name of ["cp", "mv"]) {
    // [arguments, status, mutation sequence, bytes copied]
    const cases = [
      [["/a", "-nv", "/out"], 0, 0, 0],
      [["-u", "/a", "/out"], 0, 0, 0],
      [["-i", "/a", "/out"], 0, 0, 0],
      [["-T", "/a", "/out"], 1, 0, 0],
      [["/a", "/./a"], name === "cp" ? 1 : 0, 0, 0],
      [["-vt/out", "/a", "/b"], 0, 12, 6],
      [["/a", "--target-directory=/out", "/b", "-n"], 0, 2, 3],
      [["-T", "-t/out", "/a"], 1, 0, 0],
      [["/a", "/b", "/missing"], 1, 0, 0],
      [["/a", "/out/a"], 0, 1, 3],
      [["/dir", "/dir/sub", ...(name === "cp" ? ["-R"] : [])], 1, 0, 0],
    ];
    if (name === "mv") {
      cases.push([["-v", "/dir", "/dir"], 0, 0, 0],
        [["-t", "/dir", "/dir"], 1, 0, 0], [["/a", "/a"], 0, 0, 0]);
    }
    if (name === "cp") {
      cases.push([["-a", "/dir", "/new"], 0, 31546547, 3],
        [["--preserve=timestamps", "/a", "/out/a"], 0, 16, 3]);
    }
    const checks = cases.map(([args, status, sequence, bytes], i) => {
      const items = [name, ...args];
      return [
        "resetRecording();",
        `array[string] args${i} = new array[string](${items.length});`,
        ...items.map((arg, j) => `args${i}[${j}] = ${JSON.stringify(arg)};`),
        `if (runCommand(args${i}) != ${status} || memory::load64(ExitCode) != ${status}L) { return ${i * 10 + 1}; }`,
        `if (memory::load64(Changes) != ${sequence}L) { return ${i * 10 + 2}; }`,
        `if (memory::load64(Received) != ${name === "cp" ? bytes : 0}L || memory::load64(Unexpected) != 0L) { return ${i * 10 + 3}; }`,
      ].join("\n");
    });
    const program = command(name).replace(/^(?:#VERSION 2|#DYN|import [^;]+;).*$/gmu, "")
      .replace("deRfun main(", "deRfun runCommand(");
    const binary = compile(name, [
      "#VERSION 2\nimport memory;\nimport fixture;",
      ...["env/cli", "sys/status", "sys/atomic", "sys/oct", "text/text"].map(body),
      read(path.join(here, "fixtures/copy-move-native.obr")), program,
      "deRfun main(): int {", ...checks, "return 0; }",
    ].join("\n"));
    const code = Number(execute(name, binary));
    const args = cases[Math.floor(code / 10)]?.[0].join(" ");
    assert.equal(code, 0, `${name} ${args} failed: ${["", "exit status", "mutation order", "file contents"][code % 10]}`);
    console.log(`file-options-native: ${name} passed ${cases.length} command cases`);
  }
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
