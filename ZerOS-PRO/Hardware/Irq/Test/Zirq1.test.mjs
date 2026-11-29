/**
 * node:test wrapper for the ZIRQ1 M1 case table.
 * Run from the repo root:
 *   node --test ZerOS-PRO/Hardware/Irq/Test/Zirq1.test.mjs
 */

import test from "node:test";

import { cases } from "./Zirq1Cases.mjs";

for (const testCase of cases) {
  test(testCase.name, () => {
    testCase.run();
  });
}
