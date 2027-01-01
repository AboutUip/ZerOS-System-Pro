import assert from 'node:assert/strict';
import { drivePathPattern, operationErrors } from './check-consistency.mjs';

assert.equal(drivePathPattern().test(String.raw`\\u@\\h:\\w\\$`), false);
for (const separator of ['/', '\\', '\\\\']) {
  const absolute = 'D:' + separator + 'build' + separator + 'image';
  assert.equal(drivePathPattern().exec(absolute)[1], absolute);
  assert.equal(drivePathPattern().exec(`out="${absolute}"`)[1], absolute);
}

const rows = [1, 4, 5, 6, 7, 8].map(code => ({ code, name: `op${code}`, contract: 'a -> b' }));
const schema = { tables: [{ name: 'KABIOperation', rows }] };
const registry = rows.map(({ code, name }) => `|<a id="n${code}"></a>${code}|\`${name}\`|a -> b|`).join('\n');
const index = rows.map(({ code, name }) => `- [${name} · ${code}](./KABIOperationRegistry.md#n${code})`).join('\n');
const handlers = 'if (op == 1L || (op >= 4L && op <= 8L)) { return process(); }';
assert.deepEqual(operationErrors(schema, registry, index, handlers), []);
for (const [input, expected] of [
  [[schema, registry.replace('a -> b', 'b -> a'), index, handlers], /registry mismatch/],
  [[schema, registry, index.replace('op4', 'op5'), handlers], /index mismatch/],
  [[schema, registry, index, handlers.replace('8L', '7L') + ' /* op == 8L */'], /missing kernel operation 8/],
  [[schema, registry, index, handlers + ' if (op == 90L) {}'], /unregistered kernel operation 90/],
  [[schema, registry, index, handlers.replace('4L', '9L')], /invalid operation range/],
]) assert.match(operationErrors(...input).join('\n'), expected);
rows.push({ ...rows[0] });
assert.match(operationErrors(schema, registry, index, handlers).join('\n'), /duplicate or invalid/);
console.log('ZKABI2 consistency: code, name, contract, index, coverage and invalid ranges checked');
