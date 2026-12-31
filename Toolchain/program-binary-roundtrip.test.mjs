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

// The core worker receives large, already relocated programs as plain ZPB1.
// Exercise buffer growth, addresses above 32 bits, both immediate tags and
// branches into the appended library rather than just the original main.
const placed = Array.from({ length: 16000 }, (_, index) => {
  switch (index % 5) {
    case 0: return { Op: "load", Opcode: 8, Address: 6443499520n + BigInt(index * 8), Register: 2 };
    case 1: return { Op: "store", Opcode: 8, Address: 8589934592n, Register: 3 };
    case 2: return { Op: "place", Register: 4, Data: -(1n << 63n) };
    case 3: return { Op: "place", Register: 5, Data: (1n << 64n) - 1n };
    default: return { Op: "call", Register: 6, Target: 15998 };
  }
});
const wire = encodeProgramBinary(placed);
assert.deepEqual(decodeProgramBinary(wire), placed);
assert.throws(() => decodeProgramBinary(wire.subarray(0, wire.length - 1)));
console.log("program-binary-roundtrip: block, floating-point and large relocated instructions round-trip");
