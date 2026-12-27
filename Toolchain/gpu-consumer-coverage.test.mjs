/**
 * C1 consumer coverage for registered gpu.* CPU instructions: every op in the
 * CpuInstruction union must have an explicit handler or controlled rejection
 * in CpuRuntime (step.Op), CoreDispatch (gpuOp / captureAccel) and GpuDispatch
 * (message kind / gpuOp). Static parsing catches dropped routes like the
 * legacy gpu.scale message path without relying on a single command E2E.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (relative) => fs.readFileSync(path.join(repo, relative), "utf8");

function parse(relative) {
  return ts.createSourceFile(
    path.join(repo, relative),
    read(relative),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
}

function findTypeAlias(source, name) {
  let found = null;
  const visit = (node) => {
    if (ts.isTypeAliasDeclaration(node) && node.name.text === name) found = node;
    else ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function collectOps(typeNode, out) {
  if (typeNode === undefined) return;
  if (ts.isUnionTypeNode(typeNode)) {
    for (const item of typeNode.types) collectOps(item, out);
    return;
  }
  if (!ts.isTypeLiteralNode(typeNode)) return;
  for (const member of typeNode.members) {
    if (!ts.isPropertySignature(member) || member.name?.getText() !== "Op") continue;
    const type = member.type;
    if (type !== undefined && ts.isLiteralTypeNode(type) && ts.isStringLiteral(type.literal)) {
      out.add(type.literal.text);
    }
  }
}

const instructionSource = parse("ZerOS-PRO/Hardware/Cpu/Structure/CpuInstruction.ts");
const allOps = new Set();
collectOps(findTypeAlias(instructionSource, "CpuInstruction")?.type, allOps);
const gpuOps = [...allOps].filter((op) => op.startsWith("gpu.")).sort();
const suffixes = gpuOps.map((op) => op.slice(4));
assert.ok(gpuOps.length >= 17, `expected at least 17 gpu ops, got ${String(gpuOps.length)}`);

/* CpuRuntime: exact step.Op === "gpu.*" branch. */
const runtimeSource = read("ZerOS-PRO/Hardware/Cpu/Bootstrap/CpuRuntime.ts");
const runtimeOps = new Set();
for (const match of runtimeSource.matchAll(/step\.Op === "(gpu\.[^"]+)"/g)) {
  runtimeOps.add(match[1]);
}
const missingRuntime = gpuOps.filter((op) => !runtimeOps.has(op));
assert.deepEqual(missingRuntime, [], `CpuRuntime does not handle: ${missingRuntime.join(", ")}`);

/* CoreDispatch: gpuOp === / !== branches include all suffixes; accel capture is explicit. */
const coreSource = read("ZerOS-PRO/Hardware/Cpu/Host/CoreDispatch.ts");
const coreBranches = new Set();
for (const match of coreSource.matchAll(/gpuOp (?:===|!==) "([^"]+)"/g)) {
  coreBranches.add(match[1]);
}
const missingCore = suffixes.filter((name) => !coreBranches.has(name) && name !== "accel");
assert.deepEqual(missingCore, [], `CoreDispatch does not route: ${missingCore.join(", ")}`);
assert.ok(coreSource.includes("\"gpu.accel\""), "CoreDispatch handles gpu.accel");
assert.ok(coreSource.includes("opCode >= 44n && opCode <= 49n"), "CoreDispatch excludes memory GPU ops from batch queue");

/* GpuDispatch worker: message kind / gpuOp routes include all suffixes. */
const dispatchSource = read("ZerOS-PRO/Hardware/Gpu/Host/GpuDispatch.ts");
const dispatchKinds = new Set();
for (const match of dispatchSource.matchAll(/(?:kind|gpuOp) === "([^"]+)"/g)) {
  dispatchKinds.add(match[1]);
}
const missingDispatch = suffixes.filter((name) => !dispatchKinds.has(name));
assert.deepEqual(missingDispatch, [], `GpuDispatch does not route: ${missingDispatch.join(", ")}`);

/* Every gpu op has a format branch in CpuInstruction. */
const formatSource = instructionSource.getFullText();
for (const op of gpuOps) {
  assert.ok(formatSource.includes(`instruction.Op === "${op}"`) || op === "gpu.store" || op === "gpu.present",
    `formatCpuInstruction missing ${op}`);
}

console.log(`gpu-consumer-coverage: ${String(gpuOps.length)} gpu instructions covered in CpuRuntime/CoreDispatch/GpuDispatch`);
