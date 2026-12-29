/**
 * ProgramBinary 的真实编码/解码往返测试（ZAP-Rewrite C1）。
 *
 * coverage 测试只比对源码分支；这里用 esbuild 打包真实 TypeScript
 * 实现，编码 scanv / compare / sum16 再解码，证明新增块指令确实进入 ZPB1。
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const { outputFiles } = await build({
  entryPoints: [path.resolve(here, "../ZerOS-PRO/Hardware/Cpu/Structure/ProgramBinary.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { encodeProgramBinary, decodeProgramBinary } = module.ZerOS.Hardware.Cpu;

const steps = [
  { Op: "gpu.scale", Node: 5, Scale: 3 },
  { Op: "scanv", Result: 0, Address: 1, Count: 2, State: 3, Needle: 4 },
  { Op: "compare", Result: 4, Left: 5, Right: 6, Count: 7 },
  { Op: "sum16", Result: 1, Address: 2, Count: 3, Seed: 4 },
  { Op: "f32op", Destination: 1, Left: 2, Right: 3, Subop: 0 },
  { Op: "f128op", Destination: 4, Left: 5, Right: 6, Subop: 14 },
  { Op: "halt" },
];
const image = encodeProgramBinary(steps);
const decoded = decodeProgramBinary(image);
assert.deepEqual(decoded, steps);

const scale = decoded[0];
assert.deepEqual(scale, { Op: "gpu.scale", Node: 5, Scale: 3 });

const scanv = decoded[1];
assert.equal(scanv.Op, "scanv");
assert.equal(scanv.Result, 0);
assert.equal(scanv.Address, 1);
assert.equal(scanv.Count, 2);
assert.equal(scanv.State, 3);
assert.equal(scanv.Needle, 4);

const compare = decoded[2];
assert.deepEqual(compare, { Op: "compare", Result: 4, Left: 5, Right: 6, Count: 7 });

const sum16 = decoded[3];
assert.deepEqual(sum16, { Op: "sum16", Result: 1, Address: 2, Count: 3, Seed: 4 });

const f32op = decoded[4];
assert.deepEqual(f32op, { Op: "f32op", Destination: 1, Left: 2, Right: 3, Subop: 0 });

const f128op = decoded[5];
assert.deepEqual(f128op, { Op: "f128op", Destination: 4, Left: 5, Right: 6, Subop: 14 });

console.log("program-binary-roundtrip: scanv / compare / sum16 / f32op / f128op 编码/解码往返一致");
