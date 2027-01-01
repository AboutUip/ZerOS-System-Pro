import assert from 'node:assert/strict';
import path from 'node:path';
import { compileCommand, compileLibrary, compileNetlib, importsOf, makeScratch, removeScratch, repo, runGuestScenario } from './curl-harness.mjs';

const work = makeScratch('ping-dyn-');
try {
  const netlib = compileNetlib(work);
  const image = compileCommand('ping', work);
  const imports = new Set(importsOf(image.bytes).map(symbol => symbol.moduleName));
  assert.ok(imports.has('netlib'), 'ping imports netlib');
  for (const name of imports) assert.ok(['netlib', 'time', 'obr.sys.print'].includes(name), `unexpected import ${name}`);
  image.libraries.push(netlib, compileLibrary('time', [path.join(repo, 'Driver/Time/time.obr')], work));
  if (imports.has('obr.sys.print')) image.libraries.push(compileLibrary('obr.sys.print',
    [path.join(repo, 'Compiler/ObrCompiler/lib/obr/sys/print.obr')], work));
  const result = await runGuestScenario(image, { argv: ['ping', '--version'] });
  assert.equal(result.status, 0);
  assert.match(result.stdoutText, /ping \(ZerOS netlib\)/);
  assert.equal(result.services.has(22), false);
  console.log('ping-dyn: named netlib dependency and real --version entry');
} finally {
  removeScratch(work);
}
