import assert from 'node:assert/strict';
import { compileCurlImage, makeScratch, removeScratch, runGuestScenario, runtimeTools } from './curl-harness.mjs';

const work = makeScratch('curl-dyn-');
try {
  const { image } = compileCurlImage(work);
  const { Runtime } = await runtimeTools();
  const [curl] = image.libraries;
  assert.throws(() => new Runtime().loadExecutable(image.bytes, { libraries: [curl] }), /netlib/i);
  assert.throws(() => new Runtime().loadExecutable(image.bytes, { libraries: [] }), /curl/i);
  const result = await runGuestScenario(image, { args: ['--version'] });
  assert.equal(result.status, 0);
  assert.match(result.stdoutText, /netlib\/3/);
  assert.equal(result.stderrText, '');
  assert.equal(result.services.has(22), false);
  for (const [args, status] of [
    [['--http2', 'http://peer.test/hello'], 2], [['-6', 'http://peer.test/hello'], 2],
    [['--definitely-not-a-curl-option'], 2], [[], 2],
    [['-sS', 'file:///tmp/in.txt'], 1], [['-sS', 'ftp://peer.test/x'], 1],
  ]) {
    const rejection = await runGuestScenario(image, { args });
    assert.equal(rejection.status, status, rejection.stderrText);
    assert.ok(rejection.stderrText.length);
    assert.deepEqual(rejection.requests, []);
  }
  console.log('curl-dyn: transitive named imports, missing dependencies, --version, six CLI rejections');
} finally {
  removeScratch(work);
}
