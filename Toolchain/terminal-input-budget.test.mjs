import assert from 'node:assert/strict';
import { inputBudget } from './terminal-input-budget.mjs';

const sample = { count:1000, p50:101, p95:170, p99:200, max:500 };
assert.equal(inputBudget(sample).passed, true);
assert.equal(inputBudget(sample).longTerm.met, false);
assert.equal(inputBudget({ n:1000, p50:20, p95:33, p99:50, max:120 }).longTerm.met, true);
assert.equal(inputBudget({ ...sample, max:500.001 }).passed, false);
assert.equal(inputBudget({ ...sample, count:999 }).passed, false);
assert.equal(inputBudget({ ...sample, count:999 }, 999).passed, false);
assert.equal(inputBudget(sample, 1001).passed, false);
assert.equal(inputBudget({ ...sample, p99:NaN }).passed, false);
assert.equal(inputBudget({ ...sample, max:180 }).passed, false);
assert.equal(inputBudget(null).passed, false);
console.log('PASS phase-one keyboard budget: complete sample, inclusive maximum, percentile order and missing frames');
