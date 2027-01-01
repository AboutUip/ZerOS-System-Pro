/* Compile and execute the span-for-in fixture on ZCP3 and check located type errors. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stdlibTest } from "./stdlib-test-runtime.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const { work, compile, compileFile, execute } = await stdlibTest("span-for-in");

try {
  const fixture = path.join(here, "fixtures/span-for-in.obr");
  const image = compileFile(fixture, "span-for-in");
  assert.equal(execute("span-for-in", image), 0n);

  const negatives = [
    ["byte-long", `#VERSION 2
      deRfun main(): int {
        byte value = (byte)1;
        span[byte] values = span[byte]((long)&value, 1L);
        for (long item in values) return 1;
        return 0;
      }`],
    ["enum-long", `#VERSION 2
      enum Stage: long { First = 1 }
      deRfun main(): int {
        Stage value = Stage::First;
        span[Stage] values = span[Stage]((long)&value, 1L);
        for (long item in values) return 1;
        return 0;
      }`],
    ["function-signature", `#VERSION 2
      deRfun identity(long value): long { return value; }
      deRfun main(): int {
        var[fn(long):long] callback = &identity;
        span[fn(long):long] values = span[fn(long):long]((long)&callback, 1L);
        for (var[fn(long):int] item in values) return 1;
        return 0;
      }`],
    ["pointer-pointee", `#VERSION 2
      deRfun main(): int {
        long value = 0L;
        span[long*] values = span[long*]((long)&value, 1L);
        for (int* item in values) return 1;
        return 0;
      }`],
  ];
  for (const [name, source] of negatives) {
    const result = compile(`span-for-in-${name}`, source, { status: 1 });
    assert.match(result.stderr || result.stdout, /for-in 变量类型和集合元素类型不一致/u, `${name} diagnostic`);
  }
  console.log("span-for-in: ZCP3 execution and exact element typing ok");
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
