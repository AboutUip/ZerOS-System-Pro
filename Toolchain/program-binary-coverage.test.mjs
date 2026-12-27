/**
 * ProgramBinary 编解码覆盖检查（ZAP-Rewrite C1）。
 *
 * 从 CpuInstruction 的 Op 联合取全部指令名，再分别核对 encodeOne 的
 * switch 和 readOne 的对象字面量。任何新增指令只在类型里登记、却漏了
 * 编码或解码，都会在这里失败，不依赖 `as never` 或人工清单。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const here = path.dirname(fileURLToPath(import.meta.url));
const instructionPath = path.resolve(here, "../ZerOS-PRO/Hardware/Cpu/Structure/CpuInstruction.ts");
const binaryPath = path.resolve(here, "../ZerOS-PRO/Hardware/Cpu/Structure/ProgramBinary.ts");

function parse(file) {
  return ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function findFunction(source, name) {
  let found = null;
  const visit = (node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node;
    else ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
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

/** Op 在联合的每个对象类型里都是字符串字面量。 */
function collectOpUnion(typeNode, out) {
  if (typeNode === undefined) return;
  if (ts.isUnionTypeNode(typeNode)) {
    for (const item of typeNode.types) collectOpUnion(item, out);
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

function stringLiteral(node) {
  return node !== undefined && ts.isStringLiteral(node) ? node.text : null;
}

const instructionSource = parse(instructionPath);
const instructionType = findTypeAlias(instructionSource, "CpuInstruction");
assert.ok(instructionType, "找不到 CpuInstruction 类型");
const allOps = new Set();
collectOpUnion(instructionType.type, allOps);
assert.ok(allOps.size > 80, `指令联合太小：${String(allOps.size)}`);

const binarySource = parse(binaryPath);

/* encodeOne: switch (step.Op) { case "..." } */
const encodeFunction = findFunction(binarySource, "encodeOne");
assert.ok(encodeFunction, "找不到 encodeOne");
const encoded = new Set();
let seenSwitch = false;
const visitEncode = (node) => {
  if (ts.isSwitchStatement(node)
    && ts.isPropertyAccessExpression(node.expression)
    && node.expression.expression.getText() === "step"
    && node.expression.name.text === "Op") {
    seenSwitch = true;
    for (const clause of node.caseBlock.clauses) {
      if (!ts.isCaseClause(clause)) continue;
      const op = stringLiteral(clause.expression);
      if (op !== null) encoded.add(op);
    }
  }
  ts.forEachChild(node, visitEncode);
};
visitEncode(encodeFunction);
assert.ok(seenSwitch, "encodeOne 里没有 switch (step.Op)");

/* readOne: return { Op: "..." }，以及 if (code === ...) return { Op: "..." }。 */
const readFunction = findFunction(binarySource, "readOne");
assert.ok(readFunction, "找不到 readOne");
const decoded = new Set();
const visitRead = (node) => {
  if (ts.isObjectLiteralExpression(node)) {
    for (const property of node.properties) {
      if (!ts.isPropertyAssignment(property) || property.name.getText() !== "Op") continue;
      const op = stringLiteral(property.initializer);
      if (op !== null) decoded.add(op);
    }
  }
  ts.forEachChild(node, visitRead);
};
visitRead(readFunction);

const missingEncode = [...allOps].filter((op) => !encoded.has(op)).sort();
const missingDecode = [...allOps].filter((op) => !decoded.has(op)).sort();
const unknownEncode = [...encoded].filter((op) => !allOps.has(op)).sort();
const unknownDecode = [...decoded].filter((op) => !allOps.has(op)).sort();
assert.deepEqual(missingEncode, [], `encodeOne 漏了：${missingEncode.join(", ")}`);
assert.deepEqual(missingDecode, [], `readOne 漏了：${missingDecode.join(", ")}`);
assert.deepEqual(unknownEncode, [], `encodeOne 多出未登记指令：${unknownEncode.join(", ")}`);
assert.deepEqual(unknownDecode, [], `readOne 多出未登记指令：${unknownDecode.join(", ")}`);

/* formatCpuInstruction: every union member must have a format branch (store is the final fallback). */
const formatFunction = findFunction(instructionSource, "formatCpuInstruction");
assert.ok(formatFunction, "找不到 formatCpuInstruction");
const formatted = new Set();
const visitFormat = (node) => {
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken) {
    const left = node.left;
    const right = node.right;
    if (ts.isPropertyAccessExpression(left) && left.name.text === "Op" && ts.isStringLiteral(right)) {
      formatted.add(right.text);
    }
  }
  ts.forEachChild(node, visitFormat);
};
visitFormat(formatFunction);
const missingFormat = [...allOps].filter((op) => !formatted.has(op) && op !== "store").sort();
assert.deepEqual(missingFormat, [], `formatCpuInstruction 漏掉：${missingFormat.join(", ")}`);

/* parseCpuInstruction: every union member must be recognized by a head comparison. */
const parseFunction = findFunction(instructionSource, "parseCpuInstruction");
assert.ok(parseFunction, "找不到 parseCpuInstruction");
const parsed = new Set();
const visitParse = (node) => {
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken) {
    if (ts.isIdentifier(node.left) && node.left.text === "head" && ts.isStringLiteral(node.right)) {
      parsed.add(node.right.text);
    }
  }
  ts.forEachChild(node, visitParse);
};
visitParse(parseFunction);
/* ldi/sti/load/store parse via prefix families; tag/pass.task are binary/native-only encodings. */
const parseFamilies = new Set(["ldi", "sti", "load", "store", "tag", "pass.task"]);
const missingParse = [...allOps].filter((op) => !parsed.has(op) && !parseFamilies.has(op)).sort();
assert.deepEqual(missingParse, [], `parseCpuInstruction 漏掉：${missingParse.join(", ")}`);

console.log(`program-binary-coverage: ${String(allOps.size)} 条指令全部可编码、可解码`);
