"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const dir = path.resolve(__dirname, "../syntaxes");
const grammar = JSON.parse(fs.readFileSync(path.join(dir, "obr.tmLanguage.json"), "utf8"));
const mrGrammar = JSON.parse(fs.readFileSync(path.join(dir, "mr.tmLanguage.json"), "utf8"));
const zapGrammar = JSON.parse(fs.readFileSync(path.join(dir, "zap.tmLanguage.json"), "utf8"));

test("platform uses the existing ZAP instruction scope, including in embedded ZAP", () => {
  const instruction = zapGrammar.patterns.find(p => p.name === "keyword.control.instruction.zap");
  assert.equal(new RegExp(instruction.match).exec("  platform r1, r2, r3, 0, 0, 0x00010001")[0].trim(), "platform");
  assert.ok(grammar.patterns.some(p => p.include === "#zapBlock"));
  assert.deepEqual(grammar.repository.zapBlock.patterns, [{ include: zapGrammar.scopeName }]);
});

function collect(object, out = []) {
  if (!object || typeof object !== "object") return out;
  if (typeof object.match === "string" || typeof object.begin === "string") out.push(object);
  for (const value of Object.values(object)) {
    if (Array.isArray(value)) for (const item of value) collect(item, out);
    else if (value && typeof value === "object") collect(value, out);
  }
  return out;
}
const patterns = collect(grammar);
function hasScope(text, scope, value) {
  return patterns.some(p => {
    const source = p.match || p.begin;
    if (!source) return false;
    const match = new RegExp(source).exec(text);
    if (!match) return false;
    if (p.name && p.name === scope && (!value || match[0].includes(value))) return true;
    for (const [group, capture] of Object.entries(p.captures || p.beginCaptures || {})) {
      if (capture.name === scope && match[Number(group)] && (!value || match[Number(group)] === value)) return true;
    }
    return false;
  });
}

test("TextMate grammar 是合法 JSON 且所有正则可用", () => {
  assert.equal(grammar.scopeName, "source.obr");
  assert.equal(grammar.name, "Obr");
  assert.deepEqual(mrGrammar.patterns, [{ include: "source.obr" }]);
  assert.ok(Array.isArray(grammar.patterns) && grammar.patterns.length > 10);
  for (const pattern of patterns) {
    for (const key of ["match", "begin", "end"]) {
      if (typeof pattern[key] === "string") assert.doesNotThrow(() => new RegExp(pattern[key]), `${key}: ${pattern[key]}`);
    }
  }
});

test("最新关键字、类型、注解、预处理与字面量后缀有对应 scope", () => {
  for (const word of ["if", "else", "switch", "case", "default", "fallthrough", "try", "catch", "throw",
    "await", "defer", "assert", "panic", "using", "namespace", "return", "lambda"]) {
    assert.ok(hasScope(word, "keyword.control.obr", word), word);
  }
  for (const word of ["public", "private", "static", "const", "volatile", "out", "ref", "async"]) {
    assert.ok(hasScope(word, "storage.modifier.obr", word), word);
  }
  for (const word of ["ushort", "uint", "ulong", "usize", "isize", "float32", "int", "long", "double", "boolean", "char", "string", "void"]) {
    assert.ok(hasScope(word, "storage.type.obr", word), word);
  }
  assert.ok(hasScope("long double", "storage.type.obr", "long"));
  assert.ok(hasScope("long double", "storage.type.obr", "double"));
  for (const annotation of ["@Fails", "@Packed", "@Overwrite", "@Destruct", "@Friend", "@Callfun"]) {
    assert.ok(hasScope(annotation, "storage.modifier.annotation.obr", annotation), annotation);
  }
  assert.ok(hasScope("#VERSION 2", "keyword.control.directive.obr", "VERSION"));
  assert.ok(hasScope("#LINK /a.obr", "keyword.control.directive.obr", "LINK"));
  assert.ok(hasScope("#DYN", "keyword.control.directive.obr", "DYN"));
  assert.ok(hasScope("__zap__ {", "meta.embedded.block.zap", "__zap__"));
  for (const literal of ["0xFF", "65535U", "9223372036854775807L", "42UL", "42LU", "42ULL",
    "1.5F32", "1e-30LD", "1.25D", "1e308D"]) {
    assert.ok(hasScope(literal, "constant.numeric.obr", literal), literal);
  }
  assert.ok(hasScope("// note", "comment.line.double-slash.obr"));
  assert.ok(hasScope("/* block */", "comment.block.obr"));
  assert.ok(hasScope("\"str\"", "string.quoted.double.obr"));
  assert.ok(hasScope("'x'", "string.quoted.single.obr"));
  assert.ok(hasScope("\"a\\n\"", "constant.character.escape.obr", "\\n"));
});

test("新类型构造、指针、元组、using/namespace 与声明高亮且避免关键字过度匹配", () => {
  for (const text of ["Option[long]", "Result[long, string]", "complex[double]", "fixed[16]",
    "vector[int, 4]", "tuple[int, long]", "array[int, 4]", "span[byte]", "map[string, long]"]) {
    const name = text.slice(0, text.indexOf("["));
    assert.ok(hasScope(text, "storage.type.obr", name), text);
  }
  assert.ok(hasScope("fn(long): long", "storage.type.obr", "fn"));
  assert.ok(hasScope("closure(long, long): long", "storage.type.obr", "closure"));
  assert.ok(hasScope("long***", "keyword.operator.pointer.obr", "***"));
  assert.ok(hasScope("const volatile long double**", "keyword.operator.pointer.obr", "**"));
  assert.ok(hasScope("Pair**", "keyword.operator.pointer.obr", "**"));
  assert.ok(hasScope("var (a, b) = pair;", "meta.tuple.destructuring.obr"));
  assert.ok(hasScope("(a, b)", "meta.tuple.literal.obr"));
  assert.ok(hasScope("using Alias = Option[long];", "entity.name.type.alias.obr", "Alias"));
  assert.ok(hasScope("using namespace app::math;", "entity.name.namespace.obr", "app::math"));
  assert.ok(hasScope("using app::math::add;", "entity.name.namespace.obr", "app::math::add"));
  assert.ok(hasScope("namespace app {", "entity.name.namespace.obr", "app"));
  assert.ok(hasScope("@Packed struct Wire", "entity.name.type.obr", "Wire"));
  assert.ok(hasScope("deRfun app::work(): void {}", "entity.name.function.obr", "app::work"));
  assert.ok(hasScope("deRfun work(): void {}", "entity.name.function.obr", "work"));
  assert.equal(hasScope("format", "keyword.control.obr", "for"), false);
  assert.equal(hasScope("Option = 1;", "storage.type.obr", "Option"), false);
  const keyword = patterns.find(p => p.name === "keyword.control.obr").match;
  assert.equal(new RegExp(keyword).test("format"), false);
  const constructor = patterns.find(p => p.name === "storage.type.obr" && p.match.includes("Option")).match;
  assert.equal(new RegExp(constructor).test("Option = 1;"), false);
});
