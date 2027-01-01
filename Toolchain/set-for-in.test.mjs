/* Compile and execute the set-for-in fixture on ZCP3 and check located type errors. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stdlibTest } from "./stdlib-test-runtime.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
const { work, compile, compileFile, execute } = await stdlibTest("set-for-in");

try {
  const fixture = path.join(here, "fixtures/set-for-in.obr");
  const compilerFixture = path.join(repo, "Compiler/ObrCompiler/tests/set-for-in.obr");
  for (const [label, source] of [["set-for-in", fixture], ["compiler-set-for-in", compilerFixture]]) {
    assert.equal(execute(label, compileFile(source, label), {}, {}, 96_000_000), 0n);
  }

  const negatives = [
    ["scalar", `deRfun main(): int {
      set[int] values = new set[int]();
      for (long value in values) return 1;
      return 0;
    }`, /for-in 变量类型和集合元素类型不一致/u],
    ["enum", `enum Stage: long { First = 1 }
      deRfun main(): int {
        set[Stage] values = new set[Stage]();
        for (long value in values) return 1;
        return 0;
      }`, /for-in 变量类型和集合元素类型不一致/u],
    ["pointer", `deRfun main(): int {
      set[long*] values = new set[long*]();
      for (int* value in values) return 1;
      return 0;
    }`, /for-in 变量类型和集合元素类型不一致/u],
    ["class", `class Base {}
      class Sub : Base {}
      deRfun main(): int {
        set[Base] values = new set[Base]();
        for (Sub value in values) return 1;
        return 0;
      }`, /for-in 变量类型和集合元素类型不一致/u],
    ["function-signature", `deRfun identity(long value): long { return value; }
      deRfun main(): int {
        set[fn(long):long] values = new set[fn(long):long]();
        for (var[fn(long):int] value in values) return 1;
        return 0;
      }`, /for-in 变量类型和集合元素类型不一致/u],
    ["existing-variable", `deRfun main(): int {
      set[int] values = new set[int]();
      long existing = 0L;
      for (existing in values) return 1;
      return 0;
    }`, /for-in 变量类型和集合元素类型不一致/u],
    ["add-pointer", `deRfun main(): int {
        long first = 1L;
        int second = 2;
        set[long*] values = new set[long*]();
        values.add(&second);
        return 0;
      }`, /add 的元素类型不一致/u],
    ["subscript-pointer", `deRfun main(): int {
        int key = 2;
        long value = 3L;
        map[long*, long*] values = new map[long*, long*]();
        values[&key] = &value;
        return 0;
      }`, /下标的键类型不一致/u],
    ["list-pointer", `deRfun main(): int {
        list[long*] values = new list[long*]();
        for (int* value in values) return 1;
        return 0;
      }`, /for-in 变量类型和集合元素类型不一致/u],
    ["struct", `struct Pair { long x; }
      deRfun main(): int {
        set[Pair] values = new set[Pair]();
        for (var[Pair] value in values) return 1;
        return 0;
      }`, /set for-in 的元素不能是 struct、union 或 span/u],
    ["union", `union Number { long x; }
      deRfun main(): int {
        set[Number] values = new set[Number]();
        for (var[Number] value in values) return 1;
        return 0;
      }`, /set for-in 的元素不能是 struct、union 或 span|集合的键不能是 union|集合元素不能是 union/u],
  ];
  for (const [name, source, diagnostic] of negatives) {
    const result = compile(`set-for-in-${name}`, source, { status: 1 });
    assert.match(result.stderr || result.stdout, diagnostic, `${name} diagnostic`);
  }
  console.log("set-for-in: ZCP3 execution, mutation rules, exact typing and aggregate rejection ok");
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
