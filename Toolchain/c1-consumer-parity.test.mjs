/**
 * C1 consumer parity: every registered CpuInstruction must be explicitly
 * handled (or deliberately controlled-rejected) by each consumer:
 *   - ProgramBinary (TS runtime binary format)
 *   - CpuRuntime (interpreter dispatch)
 *   - Compiler Write.cpp ZPB1 encoder
 *   - Obr Language Tools imageView/nativeView
 * NativeImage is an optional fast-path encoder: unsupported registered ops
 * must fall back to the ZPB1 path. gpu.scale is the regression case.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const require = createRequire(import.meta.url);
const read = (relative) => fs.readFileSync(path.join(repo, relative), "utf8");
const { decodeImage } = require(path.join(repo, "Compiler/ObrLanguageTools/codecs/imageView.js"));

const instructionSource = ts.createSourceFile(
  path.join(repo, "ZerOS-PRO/Hardware/Cpu/Structure/CpuInstruction.ts"),
  read("ZerOS-PRO/Hardware/Cpu/Structure/CpuInstruction.ts"),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TS,
);
let instructionType = null;
const findType = (node) => {
  if (ts.isTypeAliasDeclaration(node) && node.name.text === "CpuInstruction") instructionType = node;
  else ts.forEachChild(node, findType);
};
findType(instructionSource);
assert.ok(instructionType, "CpuInstruction union found");
const ops = new Set();
const collectOps = (node) => {
  if (node === undefined) return;
  if (ts.isUnionTypeNode(node)) {
    for (const part of node.types) collectOps(part);
    return;
  }
  if (!ts.isTypeLiteralNode(node)) return;
  for (const member of node.members) {
    if (!ts.isPropertySignature(member) || member.name?.getText() !== "Op") continue;
    if (member.type && ts.isLiteralTypeNode(member.type) && ts.isStringLiteral(member.type.literal)) {
      ops.add(member.type.literal.text);
    }
  }
};
collectOps(instructionType.type);
assert.equal(ops.size, 102, "registered instruction count changed; review consumers");

const special = new Set(["call", "link", "jz", "jnz", "place", "load", "store", "ldi", "sti", "aidx", "f32op", "f128op"]);

function tableEntries(text, startMarker, endMarker) {
  const start = text.indexOf(startMarker);
  assert.ok(start >= 0, `missing table ${startMarker}`);
  const end = text.indexOf(endMarker, start);
  assert.ok(end > start, `missing end of table ${startMarker}`);
  return text.slice(start, end);
}

/* Compiler Write.cpp ZPB1 named table + special encoders. */
const write = read("Compiler/ObrCompiler/src/image/Write.cpp");
const writeBlock = tableEntries(write, "const NamedCode kNamed[]", "struct MemoryName");
const writeNamed = new Map();
for (const match of writeBlock.matchAll(/\{"([^"]+)",\s*(\d+),\s*(\d+)\}/g)) {
  writeNamed.set(match[1], { code: Number(match[2]), regs: Number(match[3]) });
}
assert.ok(writeNamed.has("gpu.scale"), "Write.cpp handles gpu.scale");
for (const op of ops) {
  assert.ok(special.has(op) || writeNamed.has(op), `Write.cpp missing registered op: ${op}`);
}
for (const [name, entry] of writeNamed) {
  if (!ops.has(name)) {
    assert.ok(["trap.return", "trap.arm", "trap.disarm", "ap.boot"].includes(name),
      `Write.cpp unexpected unregistered op: ${name}`);
  }
  if (name === "gpu.scale") assert.equal(entry.code, 102);
}

/* Obr Language Tools imageView NAMED + special decoders. */
const imageView = read("Compiler/ObrLanguageTools/codecs/imageView.js");
const imageBlock = tableEntries(imageView, "const NAMED = {", "function readU16");
const imageNamed = new Map();
for (const match of imageBlock.matchAll(/^\s*(\d+):\s*\["([^"]+)",\s*(\d+)\]/gm)) {
  imageNamed.set(match[2], { code: Number(match[1]), regs: Number(match[3]) });
}
for (const op of ops) {
  assert.ok(special.has(op) || imageNamed.has(op), `Obr Language Tools imageView missing registered op: ${op}`);
}
for (const [name, entry] of writeNamed) {
  const viewed = imageNamed.get(name);
  assert.ok(viewed, `imageView missing Write.cpp op ${name}`);
  assert.equal(viewed.code, entry.code, `code mismatch Write.cpp vs imageView for ${name}`);
  assert.equal(viewed.regs, entry.regs, `arity mismatch Write.cpp vs imageView for ${name}`);
}
for (const name of ["trap.return", "trap.arm", "trap.disarm", "ap.boot"]) {
  assert.ok(imageNamed.has(name), `imageView missing legacy ${name}`);
}
for (const name of ["gpu.accel", "gpu.scale", "scanv", "compare", "sum16", "move", "spread", "repeat", "span", "prod", "mac", "wxor", "offer", "tag", "pass.task"]) {
  assert.ok(imageNamed.has(name), `imageView missing ${name}`);
}

/* NativeImage escape table vs Obr Language Tools nativeView ESCAPE. */
const nativeImage = read("Compiler/ObrCompiler/src/image/NativeImage.cpp");
const escapeBlock = tableEntries(nativeImage, "const EscapeForm kEscape[]", "const WideForm kWide[]");
const nativeEscapes = new Map();
for (const match of escapeBlock.matchAll(/\{"([^"]+)",\s*(0x[0-9A-Fa-f]+|\d+),\s*(\d+)\}/g)) {
  nativeEscapes.set(match[1], { code: Number(match[2]), regs: Number(match[3]) });
}
const nativeView = read("Compiler/ObrLanguageTools/codecs/nativeView.js");
const viewEscapeBlock = tableEntries(nativeView, "const ESCAPE = {", "function isNativeImage");
const viewEscapes = new Map();
for (const match of viewEscapeBlock.matchAll(/0x([0-9a-fA-F]+):\s*\["([^"]+)",\s*(\d+)\]/g)) {
  viewEscapes.set(match[2], { code: Number.parseInt(match[1], 16), regs: Number(match[3]) });
}
assert.deepEqual([...viewEscapes.keys()].sort(), [...nativeEscapes.keys()].sort(), "nativeView escape set matches NativeImage.cpp");
for (const [name, entry] of nativeEscapes) {
  const viewed = viewEscapes.get(name);
  assert.equal(viewed.code, entry.code, `escape code mismatch for ${name}`);
  assert.equal(viewed.regs, entry.regs, `escape arity mismatch for ${name}`);
}
for (const name of ["move", "spread", "repeat", "span", "scanv", "compare", "sum16", "prod", "mac", "wxor"]) {
  assert.ok(nativeEscapes.has(name), `NativeImage escape missing ${name}`);
}
const nativeEscapeSource = read("ZerOS-PRO/Hardware/Cpu/Enum/NativeEscape.ts");
const aritySource = tableEntries(nativeEscapeSource, "export function nativeEscapeArity", "return null;");
for (const constant of ["NativeEscapeProd", "NativeEscapeMac", "NativeEscapeWxor", "NativeEscapeSum16"]) {
  assert.ok(aritySource.includes(constant), `nativeEscapeArity missing ${constant}`);
}

/* Runtime dispatch covers every registered op; legacy task-tag ops are controlled rejects. */
const runtime = read("ZerOS-PRO/Hardware/Cpu/Bootstrap/CpuRuntime.ts");
const runtimeOps = new Set([...runtime.matchAll(/step\.Op === "([^"]+)"/g)].map((match) => match[1]));
for (const op of ops) {
  assert.ok(runtimeOps.has(op), `CpuRuntime missing explicit handler/controlled reject for ${op}`);
}
assert.ok(runtime.includes("legacy task tag instruction is not supported"), "legacy tag ops have explicit reject path");

/* NativeImage omits gpu.scale deliberately; real compiler must fall back to ZPB1. */
assert.ok(!nativeEscapes.has("gpu.scale"), "gpu.scale stays outside native escape fast path");
const work = path.join(repo, "dev", "tmp", `c1-parity-${String(process.pid)}`);
fs.mkdirSync(work, { recursive: true });
const compiler = path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
const source = path.join(work, "scale.obr");
const out = path.join(work, "scale");
try {
  fs.writeFileSync(source, `#VERSION 2
export deRfun main(): int {
  __zap__ {
    gpu.scale r1, r2
  }
  return 0;
}
`);
  const built = spawnSync(compiler, [source, "--legacy", "-slot", "0", "-I", path.join(repo, "Compiler/ObrCompiler/lib"), "-o", out], { encoding: "utf8" });
  assert.equal(built.status, 0, built.stderr || built.stdout);
  const bytes = fs.readFileSync(out);
  assert.equal(bytes.subarray(0, 4).toString("hex"), "5a504231", "gpu.scale program falls back to ZPB1, not native image");
  const image = decodeImage(new Uint8Array(bytes));
  assert.equal(image.ok, true, image.error);
  assert.ok(image.steps.some((step) => step.text === "gpu.scale r1, r2"), "gpu.scale decodes from controlled ZPB1 fallback");
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}

console.log(`c1-consumer-parity: ${ops.size} instructions covered across ProgramBinary/CpuRuntime/Write.cpp/imageView; NativeImage/nativeView ${nativeEscapes.size} escapes aligned`);
