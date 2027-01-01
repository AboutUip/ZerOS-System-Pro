import assert from 'node:assert/strict';
import path from 'node:path';
import { compileCommand, compileLibrary, exportsOf, importsOf, makeScratch, parseZbin, removeScratch, repo } from './curl-harness.mjs';

const work = makeScratch('curl-cli-');
try {
  const library = compileLibrary('curl', [path.join(repo, 'Driver/Curl/curl.obr')], work);
  assert.equal(parseZbin(library.bytes).kind, 2);
  assert.deepEqual(exportsOf(library.bytes).sort(), ['curl_run', 'curl_version']);
  const imports = importsOf(library.bytes);
  assert.deepEqual([...new Set(imports.map(symbol => symbol.moduleName))], ['netlib']);
  for (const name of ['start', 'apiVersion', 'setOption', 'setTextOption', 'httpOpenEx', 'httpOpenUpload',
    'httpRead', 'httpWrite', 'httpFinish', 'httpHeaderCount', 'httpHeaderName', 'httpHeaderValue',
    'clearHeaders', 'header', 'httpClose', 'httpAbort']) {
    assert.ok(imports.some(symbol => symbol.name === `netlib_${name}`), `missing ${name}`);
  }
  assert.ok(!imports.some(symbol => /netlib_(tcp|httpRequest|httpsRequest)/.test(symbol.name)));
  const command = compileCommand('curl', work);
  assert.equal(parseZbin(command.bytes).kind, 1);
  assert.deepEqual(exportsOf(command.bytes), ['main']);
  assert.deepEqual(importsOf(command.bytes).map(({ moduleName, name }) => [moduleName, name]), [['curl', 'curl_run']]);
  console.log('curl-cli: ZBIN exports and curl → netlib import boundary verified');
} finally {
  removeScratch(work);
}
