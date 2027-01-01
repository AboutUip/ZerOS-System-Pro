/* Compile and execute the map-for-in fixture on ZCP3 and check located type errors. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stdlibTest } from "./stdlib-test-runtime.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
const { work, compile, compileFile, execute } = await stdlibTest("map-for-in");

try {
  const fixture = path.join(here, "fixtures/map-for-in.obr");
  const compilerFixture = path.join(repo, "Compiler/ObrCompiler/tests/map-for-in.obr");
  for (const [label, source] of [["map-for-in", fixture], ["compiler-map-for-in", compilerFixture]]) {
    assert.equal(execute(label, compileFile(source, label), {}, {}, 96_000_000), 0n);
  }

  const negatives = [
    ["scalar", `deRfun main(): int {
      map[int, long] values = new map[int, long]();
      for (long key in values) return 1;
      return 0;
    }`, /for-in 变量类型和集合元素类型不一致/u],
    ["enum", `enum Stage: long { First = 1 }
      deRfun main(): int {
        map[Stage, long] values = new map[Stage, long]();
        for (long key in values) return 1;
        return 0;
      }`, /for-in 变量类型和集合元素类型不一致/u],
    ["pointer", `deRfun main(): int {
      map[long*, long] values = new map[long*, long]();
      for (int* key in values) return 1;
      return 0;
    }`, /for-in 变量类型和集合元素类型不一致/u],
    ["volatile-pointer", `deRfun main(): int {
      map[long*, long] values = new map[long*, long]();
      volatile long* existing = null;
      for (existing in values) return 1;
      return 0;
    }`, /for-in 变量类型和集合元素类型不一致/u],
    ["class-derived", `class Base {}
      class Sub : Base {}
      deRfun main(): int {
        map[Base, long] values = new map[Base, long]();
        for (Sub key in values) return 1;
        return 0;
      }`, /for-in 变量类型和集合元素类型不一致/u],
    ["class-base", `class Base {}
      class Sub : Base {}
      deRfun main(): int {
        map[Sub, long] values = new map[Sub, long]();
        for (Base key in values) return 1;
        return 0;
      }`, /for-in 变量类型和集合元素类型不一致/u],
    ["function-signature", `deRfun identity(long value): long { return value; }
      deRfun main(): int {
        map[fn(long):long, long] values = new map[fn(long):long, long]();
        for (var[fn(long):int] key in values) return 1;
        return 0;
      }`, /for-in 变量类型和集合元素类型不一致/u],
    ["existing-variable", `deRfun main(): int {
      map[int, long] values = new map[int, long]();
      long existing = 0L;
      for (existing in values) return 1;
      return 0;
    }`, /for-in 变量类型和集合元素类型不一致/u],
    ["struct", `struct Pair { long x; }
      deRfun main(): int {
        map[Pair, long] values = new map[Pair, long]();
        for (var[Pair] key in values) return 1;
        return 0;
      }`, /map for-in 的键不能是 struct、union 或 span|集合的键不能是结构体/u],
    ["union", `union Number { long x; }
      deRfun main(): int {
        map[Number, long] values = new map[Number, long]();
        for (var[Number] key in values) return 1;
        return 0;
      }`, /map for-in 的键不能是 struct、union 或 span|集合的键不能是 union|集合元素不能是 union/u],
  ];
  for (const [name, source, diagnostic] of negatives) {
    const result = compile(`map-for-in-${name}`, source, { status: 1 });
    assert.match(result.stderr || result.stdout, diagnostic, `${name} diagnostic`);
  }
  console.log("map-for-in: ZCP3 key-only execution, map[key] values, mutation rules, exact typing and aggregate rejection ok");
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
