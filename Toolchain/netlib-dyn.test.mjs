import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { compileNetlib, compileSources, exportsOf, importsOf, makeScratch, parseZbin, removeScratch, runGuestScenario, runtimeTools } from './curl-harness.mjs';

const work = makeScratch('netlib-dyn-');
try {
  const library = compileNetlib(work);
  assert.equal(parseZbin(library.bytes).kind, 2);
  assert.equal(importsOf(library.bytes).length, 0);
  const exports = exportsOf(library.bytes);
  assert.equal(exports.length, 54);
  assert.ok(exports.every(name => name.startsWith('netlib_')));

  const source = path.join(work, 'probe.obr');
  writeFileSync(source, `#VERSION 2
#DYN
import netlib;
deRfun main(): int {
  long ip = 0L;
  if (netlib::apiVersion() != 3L) { return 1; }
  if (netlib::parseIp("10.0.0.2", &ip) != 0L || ip != 167772162L) { return 2; }
  return 0;
}
`);
  const bytes = readFileSync(compileSources([source], path.join(work, 'probe.zbin')));
  assert.deepEqual(importsOf(bytes).map(symbol => symbol.moduleName), ['netlib', 'netlib']);
  const { Runtime } = await runtimeTools();
  const retired = Buffer.alloc(64);
  retired.write('ZPB1');
  assert.throws(() => new Runtime().loadExecutable(retired), { code: 'IMAGE_MAGIC' });
  assert.throws(() => new Runtime().loadExecutable(bytes, { libraries: [{ name: 'netlib', bytes: retired }] }), { code: 'IMAGE_MAGIC' });
  const result = await runGuestScenario({ bytes, libraries: [library] });
  assert.equal(result.status, 0);
  assert.equal(result.services.has(22), false);
  console.log('netlib-dyn: 54 named exports, actual v3 calls, retired formats rejected');
} finally {
  removeScratch(work);
}
