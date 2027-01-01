import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const grid = path.join(repo, "ZerOS-PRO/Resource/App/term/Grid");
const suffix = process.platform === "win32" ? ".exe" : "";
const obrc = path.resolve(process.env.OBRC ?? path.join(repo, "Compiler/ObrCompiler", `obrc${suffix}`));
const artifacts = process.env.TERM_GRID_WORKDIR;
const scratch = path.resolve(artifacts || os.tmpdir());
fs.mkdirSync(scratch, { recursive: true });
const work = fs.mkdtempSync(path.join(scratch, "term-grid-"));
if (artifacts) console.log(`Term grid artifacts: ${work}`);
else process.once("exit", () => fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 }));
const output = path.join(work, "test.zbin");

const compile = spawnSync(obrc, [path.join(here, "fixtures/term-grid.obr"), path.join(grid, "termgrid.obr"),
  "-I", grid, "-I", path.join(repo, "ZerOS-PRO/Hardware/Memory"), "-I", path.join(repo, "Compiler/ObrCompiler/lib"),
  "--heap-bytes", "1048576", "-o", output], { cwd: work, encoding: "utf8", windowsHide: true, timeout: 120_000 });
assert.equal(compile.status, 0, `${obrc}\n${compile.stdout}\n${compile.stderr}\n${compile.error ?? ""}`);

const { outputFiles: [runtimeBundle] } = await build({
  stdin: { contents: 'export { ZerOS } from "./Native/ZbinRuntime";', resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu") },
  bundle: true, write: false, format: "esm", platform: "node", target: "es2022",
});
const { ZerOS } = await import(`data:text/javascript;base64,${Buffer.from(runtimeBundle.contents).toString("base64")}`);
const binary = fs.readFileSync(output);
assert.equal(binary.subarray(0, 4).toString("ascii"), "ZBIN");
const ESC = "\x1b";
const BEL = "\x07";
const ST = `${ESC}\\`;
const textInput = (value, terminator = BEL) => `${ESC}]1337;TextInput=${value}${terminator}`;
const frames = [
  `${ESC}[?2004h`, textInput("off"), textInput("text", ST), `${ESC}[>3u`, textInput("secret"),
  textInput("off", ST), `${ESC}[?u`, textInput("text"), textInput("secret", ST), `${ESC}[?2004l`,
];
const ignored = [
  `${ESC}]0;ignored${ST}`, textInput("other!"), textInput("text "), textInput("secret;extra", ST),
  textInput("secret", "\x18"), textInput("text", "\x1a"), textInput(`secret${ESC}`),
  `${ESC}P${textInput("secret")}${ST}`, textInput("off" + "X".repeat(128), ST),
];
const fixtures = [
  `A中${ESC}[38;2;1;2;3;48;5;196m😀${ESC}[0m!${ignored.join("")}${frames.join("")}`,
  "one\r\ntwo\r\n三\r\nfour\r\nfive", "\r\nsix", "\r\nseven", `${ESC}[?1049hALT`, `${ESC}[?1049l`,
  `A中B${ESC}[1;3H${ESC}[X`, `${ESC}[2;5H`, `${ESC}[?25l`, `${ESC}cabcd中XYZ`,
  Buffer.concat([Buffer.from([0xf0, 0x9f, 65, 0xc2, 66]),
    Buffer.from(`${ESC}[${"7".repeat(155)}m${ESC}]hidden\x07${ESC}Pignored${ESC}\\Z`)]),
  `ABCD${ESC}[2;1HB${ESC}[3;1HC${ESC}[4;1HD${ESC}[2;3r${ESC}[?6h${ESC}[2;1H\nX` +
    `${ESC}7${ESC}[?6l${ESC}8${ESC}[1;2H中${ESC}[1;3H${ESC}[@${ESC}[?6l${ESC}[1;2H${ESC}[2P`,
  "\r\na", `${ESC}[?12l`, `${ESC}[?12h`, `${ESC}]1337;CursorBlink=250${ST}`,
  `${ESC}]1337;CursorBlink=99${BEL}${ESC}]1337;CursorBlink=5001${BEL}${ESC}]1337;CursorBlink=+500${BEL}`,
  `${ESC}]1337;CursorBlink=0${BEL}`, `${ESC}[2C${ESC}[2D`,
].map((value) => Buffer.from(value));
let frameOffset = Buffer.byteLength(`A中${ESC}[38;2;1;2;3;48;5;196m😀${ESC}[0m!${ignored.join("")}`);
const frameEnds = frames.map((frame) => (frameOffset += Buffer.byteLength(frame)));
const observed = [];
const copies = [];
function execute(mode) {
  function svc(envelope) {
    const view = Buffer.from(envelope);
    const op = Number(view.readBigInt64LE(0));
    const arg = Number(view.readBigInt64LE(8));
    const address = view.readBigUInt64LE(16);
    const length = view.readBigUInt64LE(24);
    if (op === 5) return BigInt(mode);
    if (op === 6) {
      assert.equal(observed.at(-1).length, frameEnds.filter((end) => end <= arg).length, `after byte ${arg}`);
      return 0n;
    }
    if (op === 0) {
      const value = fixtures[arg];
      assert.ok(value && value.length <= Number(length));
      installed.memory.writeRange(address, BigInt(value.length), value);
      return BigInt(value.length);
    }
    if (op === 3) {
      assert.equal(arg, observed.length);
      observed.push([]);
    } else {
      const value = Buffer.from(installed.memory.readRange(address, length));
      if (op === 1) observed.at(-1).push(value.toString("utf8"));
      else if (op === 2) copies.push([arg, value.toString("utf8")]);
      else if (op === 4) console.error(`unexpected row at split ${arg}: ${value.toString("hex")}`);
      else assert.fail(`unexpected test operation ${op}`);
    }
    return 0n;
  }
  const runtime = new ZerOS.Hardware.Cpu.ZbinRuntime({ platform: { svc } });
  const installed = runtime.loadExecutable(binary);
  const { core } = installed;
  let result;
  for (let slice = 0; slice < 128; slice += 1) {
    result = core.runSlice(1_000_000);
    if (result.kind !== "limit" && result.kind !== "yield") break;
  }
  assert.equal(result.kind, "halt", JSON.stringify(result, (_, value) => typeof value === "bigint" ? String(value) : value));
  assert.equal(core.getRegister(0), 0n, `Obr terminal grid assertion number (fixture mode ${mode})`);
}

execute(0);
execute(1);
execute(2);
execute(3);
execute(4);
assert.equal(observed.length, fixtures[0].length + 2);
for (const group of observed) assert.deepEqual(group, frames);
assert.deepEqual(copies, [...observed.map(() => [0, "中😀"]), [1, "two\n三"], [2, "abcd中XYZ"]]);
console.log("term-grid: Obr/ZBIN checks passed");
