/* Self-test of the ZCP3 process, file and Ethernet fixture. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ca2Pem, compileSources, compileLibrary, compileNetlib, makeScratch, removeScratch, repo,
  resultFileText, runGuestScenario } from './curl-harness.mjs';

const scratch = makeScratch('curl-harness-');
try {
  const source = path.join(repo, 'Toolchain/fixtures/curl-harness-probe.obr');
  const bytes = readFileSync(compileSources([source], path.join(scratch, 'probe.zbin')));
  const print = compileLibrary('obr.sys.print', [path.join(repo, 'Compiler/ObrCompiler/lib/obr/sys/print.obr')], scratch);
  const image = { bytes, libraries: [print, compileNetlib(scratch)] };
  /* 1. args + env + guest files read/write/append */
  {
    const result = await runGuestScenario(image, {
      name: "files",
      args: ["files", "hello-arg"],
      env: { CURL_TEST: "env-value" },
      files: { "/tmp/in.txt": "guest-input" },
    });
    assert.equal(result.status, 0);
    assert.match(result.stdoutText, /arg=hello-arg/);
    assert.match(result.stdoutText, /env=env-value/);
    assert.equal(resultFileText(result, "/tmp/out.txt"), "[guest-input]+tail");
  }

  /* 2. stdout/stderr separation and exit code */
  {
    const result = await runGuestScenario(image, {
      name: "stdout",
      args: ["stdout", "second"],
    });
    assert.equal(result.status, 7);
    assert.equal(result.stdoutText, "line1\nsecond\n");
    assert.equal(result.stderrText, "err1\n");
  }

  /* 3. stdin */
  {
    const result = await runGuestScenario(image, {
      name: "stdin",
      args: ["stdin"],
      stdin: "pipe-data",
    });
    assert.equal(result.status, 0);
    assert.equal(result.stdoutText, "got=9\npipe-data");
  }

  /* 4. HTTP GET + POST */
  {
    const result = await runGuestScenario(image, {
      name: "http-get",
      args: ["http", "http://peer.test/hello"],
    });
    assert.equal(result.status, 0);
    assert.match(result.stdoutText, /init=0\nst=200 code=200 len=12\nhello world\n/);
    assert.equal(result.requests[0].headers.host, "peer.test");
  }
  {
    const result = await runGuestScenario(image, {
      name: "http-post",
      args: ["post", "http://peer.test/echo", "posted-body"],
    });
    assert.equal(result.status, 0);
    assert.match(result.stdoutText, /st=200 code=200 len=11\nposted-body/);
    assert.equal(result.requests[0].method, "POST");
    assert.equal(result.requests[0].bodyText, "posted-body");
    assert.equal(result.requests[0].headers["x-custom"], "yes");
  }

  /* 5. HTTPS via virtual TLS server */
  {
    const result = await runGuestScenario(image, {
      name: "https-get",
      args: ["https", "https://server.test/hello"],
      peer: { tlsIdentity: "valid" },
    });
    assert.equal(result.status, 0);
    assert.match(result.stdoutText, /init=0\nst=200 code=200 len=12\nhello world\n/);
    assert.equal(result.requests[0].tls, true);
  }

  /* 6. chunked response */
  {
    const result = await runGuestScenario(image, {
      name: "http-chunked",
      args: ["http", "http://peer.test/chunked"],
    });
    assert.equal(result.status, 0);
    assert.match(result.stdoutText, /code=200 len=20\nhello chunked world\n/);
  }

  /* 7. 128KiB streamed response exercises TCP flow control */
  {
    const expected = Buffer.alloc(131072);
    for (let index = 0; index < expected.length; index += 1) expected[index] = index & 255;
    let sum = 0;
    for (const value of expected) sum += value;
    const result = await runGuestScenario(image, {
      name: "http-stream",
      args: ["stream", "http://peer.test/big?size=131072"],
    });
    assert.equal(result.status, 0);
    assert.match(result.stdoutText, new RegExp(`code=200 .*total=131072 .*sum=${sum}\\n`));
  }

  /* 8. deferred response uses virtual time, not real sleeps */
  {
    const result = await runGuestScenario(image, {
      name: "http-delay",
      args: ["http", "http://peer.test/slow?ms=120"],
    });
    assert.equal(result.status, 0);
    assert.match(result.stdoutText, /code=200/);
    assert.ok(result.elapsed >= 120, `virtual elapsed ${result.elapsed}`);
    assert.ok(result.waitLog.some((ms) => ms > 0), "wait log recorded");
  }

  /* 9. proxy CONNECT + CA2 fixture load sanity (no proxy use yet) */
  {
    assert.match(ca2Pem().toString("utf8"), /BEGIN CERTIFICATE/);
  }

  console.log("curl-harness self-test ok");
} finally {
  removeScratch(scratch);
}
