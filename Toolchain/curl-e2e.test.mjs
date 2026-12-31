/**
 * curl command end-to-end verification on the deterministic native harness.
 *
 * Compiles the merged Driver/Curl + Resource/Bin/curl wrapper statically with
 * netlib (the same code as the zdll targets) and runs the guest binary against
 * the in-process virtual Ethernet/HTTP/HTTPS/proxy peer.  Covers P0 semantics
 * (methods, headers/auth, output modes, uploads/downloads, streaming, redirects,
 * cookies, compression, range/resume, TLS verification, errors/exit codes,
 * unsupported option/protocol rejection) plus optional CLI features (proxy,
 * retry, write-out, multipart) which are skipped only when explicitly rejected
 * with exit 2 and an "unsupported" diagnostic.
 */
import assert from "node:assert/strict";
import path from "node:path";
import {
  ca2Pem, compileCurlImage, curlSourcesAvailable, defaultCaBundle, homeBit, makeScratch,
  removeScratch, resultFile, resultFileText, runGuestScenario,
} from "./curl-harness.mjs";

if (!(await curlSourcesAvailable())) {
  console.log("curl-e2e: skipped (curl implementation not merged yet)");
  process.exit(0);
}

const scratch = makeScratch("curl-e2e-");
let image = null;
let sectionCount = 0;

function patternBytes(size) {
  const out = Buffer.alloc(size);
  for (let index = 0; index < size; index += 1) out[index] = index & 255;
  return out;
}
function failWith(result, message) {
  throw new Error(`${message}\nstatus=${result.status}\n--- stdout ---\n${result.stdoutText}\n--- stderr ---\n${result.stderrText}\n--- requests ---\n${JSON.stringify(result.requests.map((r) => ({ method: r.method, target: r.target, tls: r.tls, viaProxy: r.viaProxy, headers: r.headers, bodyLen: r.body.length })), null, 2)}`);
}
function expectStatus(result, expected, label) {
  if (result.status !== expected) failWith(result, `${label}: expected exit ${expected}, got ${result.status}`);
}
function expectMatch(result, regex, label) {
  if (!regex.test(result.stderrText)) failWith(result, `${label}: stderr does not match ${regex}`);
}
function optionalUnsupported(result) {
  return result.status === 2 && /unsupported|not supported|unknown option|invalid option|unrecognized/i.test(result.stderrText);
}
async function curl(args, options = {}) {
  const result = await runGuestScenario(image, {
    name: options.name ?? `curl ${args.join(" ")}`,
    args,
    peer: options.peer,
    files: options.files,
    dirs: options.dirs,
    cwd: options.cwd,
    stdin: options.stdin,
    env: options.env,
    config: options.config,
    rttMs: options.rttMs,
    trace: options.trace,
  });
  return result;
}
function section(title) {
  sectionCount += 1;
  console.log(`curl-e2e: [${sectionCount}] ${title}`);
}
function headerValues(request, name) {
  return request.headersAll?.[name.toLowerCase()] ?? [];
}

try {
  const compiled = await compileCurlImage(scratch, { name: "curl-probe" });
  assert.ok(compiled !== null, "curl sources present but compileCurlImage returned null");
  image = compiled.image;

  /* 1. Basic GET, stdout, -s/-S/-v */
  section("GET stdout and -s/-S/-v");
  {
    const r = await curl(["-s", "http://peer.test/hello"]);
    expectStatus(r, 0, "GET hello");
    assert.equal(r.stdoutText, "hello world\n", "GET stdout body");
    assert.equal(r.stderrText, "", "-s suppresses stderr");
    assert.equal(r.requests.length, 1);
    assert.equal(r.requests[0].method, "GET");
    assert.equal(r.requests[0].url, "/hello");
    assert.equal(r.requests[0].headers.host, "peer.test");
  }
  {
    const r = await curl(["-sS", "http://missing.invalid/"]);
    expectStatus(r, 6, "resolve failure");
    assert.ok(r.stderrText.length > 0, "-sS shows error message");
    expectMatch(r, /resolve|name|host|unknown|not known/i, "resolve error text");
    assert.equal(r.requests.length, 0);
  }
  {
    const r = await curl(["-s", "http://missing.invalid/"]);
    expectStatus(r, 6, "resolve failure with -s");
    assert.equal(r.stderrText, "", "-s silences diagnostics");
  }
  {
    const r = await curl(["-v", "http://peer.test/hello"]);
    expectStatus(r, 0, "verbose GET");
    assert.equal(r.stdoutText, "hello world\n");
    assert.match(r.stderrText, /GET/, "-v shows request line");
    assert.match(r.stderrText, /200/, "-v shows response status");
  }

  /* 2. Methods */
  section("HTTP methods GET/POST/PUT/PATCH/DELETE/OPTIONS/HEAD");
  for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
    const args = ["-s", "-X", method];
    if (method !== "GET" && method !== "OPTIONS" && method !== "DELETE" && method !== "HEAD") {
      args.push("-d", `body-${method}`);
    }
    args.push("http://peer.test/echo");
    const r = await curl(args, { name: `method ${method}` });
    expectStatus(r, 0, `method ${method}`);
    assert.equal(r.requests.length, 1, `${method} request count`);
    assert.equal(r.requests[0].method, method, `${method} request method`);
    if (method === "POST" || method === "PUT" || method === "PATCH") {
      assert.equal(r.requests[0].bodyText, `body-${method}`, `${method} request body`);
      assert.equal(r.stdoutText, `body-${method}`, `${method} echo response`);
    }
  }
  {
    const r = await curl(["-s", "-I", "http://peer.test/hello"]);
    expectStatus(r, 0, "HEAD -I");
    assert.equal(r.requests.length, 1);
    assert.equal(r.requests[0].method, "HEAD");
    assert.match(r.stdoutText, /^HTTP\/1\.1 200/, "HEAD outputs status line");
    assert.match(r.stdoutText, /X-Reply: yes/i, "HEAD outputs response headers");
    assert.match(r.stdoutText, /Content-Length: 12/i, "HEAD outputs Content-Length");
    assert.ok(!r.stdoutText.includes("hello world\n"), "HEAD has no body");
  }

  /* 3. Headers, Authorization, response header output */
  section("request/response headers and basic auth");
  {
    const r = await curl([
      "-s", "-H", "X-Custom: hello", "-H", "Accept: application/json",
      "-A", "zeros-curl-test", "-H", "Authorization: Bearer tok",
      "http://peer.test/echo",
    ]);
    expectStatus(r, 0, "custom headers");
    const req = r.requests[0];
    assert.equal(req.headers["x-custom"], "hello");
    assert.equal(req.headers.accept, "application/json");
    assert.equal(req.headers["user-agent"], "zeros-curl-test");
    assert.equal(req.headers.authorization, "Bearer tok");
  }
  {
    const r = await curl(["-s", "-u", "user:pass", "http://peer.test/basic"]);
    expectStatus(r, 0, "-u basic auth");
    assert.equal(r.stdoutText, "basic ok\n");
    assert.equal(r.requests[0].headers.authorization, "Basic " + Buffer.from("user:pass").toString("base64"));
  }
  {
    const r = await curl(["-s", "-i", "http://peer.test/hello"]);
    expectStatus(r, 0, "-i include headers");
    assert.match(r.stdoutText, /^HTTP\/1\.1 200/);
    assert.match(r.stdoutText, /X-Reply: yes/i);
    assert.match(r.stdoutText, /hello world\n$/);
  }
  {
    const r = await curl(["-s", "-D", "/tmp/headers.txt", "http://peer.test/hello"]);
    expectStatus(r, 0, "-D file");
    assert.equal(r.stdoutText, "hello world\n");
    const headers = resultFileText(r, "/tmp/headers.txt");
    assert.ok(headers !== null, "-D file exists");
    assert.match(headers, /^HTTP\/1\.1 200/);
    assert.match(headers, /X-Reply: yes/i);
  }
  {
    const r = await curl(["-s", "-D", "-", "http://peer.test/hello"]);
    expectStatus(r, 0, "-D -");
    assert.match(r.stdoutText, /^HTTP\/1\.1 200/);
    assert.ok(r.stdoutText.includes("hello world\n"), "-D - includes body");
  }

  /* 4. Output options */
  section("-o / -O / --output-dir");
  {
    const r = await curl(["-s", "-o", "/tmp/out.txt", "http://peer.test/hello"]);
    expectStatus(r, 0, "-o file");
    assert.equal(r.stdoutText, "");
    assert.equal(resultFileText(r, "/tmp/out.txt"), "hello world\n");
  }
  {
    const r = await curl(["-s", "-O", "http://peer.test/hello"], { cwd: "/tmp" });
    expectStatus(r, 0, "-O");
    assert.equal(r.stdoutText, "");
    assert.equal(resultFileText(r, "/tmp/hello"), "hello world\n");
  }
  {
    const r = await curl(["-s", "-O", "--output-dir", "/tmp/outdir", "http://peer.test/hello"], {
      cwd: "/tmp",
      dirs: ["/tmp/outdir"],
    });
    expectStatus(r, 0, "-O --output-dir");
    assert.equal(r.stdoutText, "");
    assert.equal(resultFileText(r, "/tmp/outdir/hello"), "hello world\n");
  }

  /* 5. Uploads */
  section("upload: -d / --data-binary / --data-urlencode / -G / -T");
  {
    const r = await curl(["-s", "-d", "a=b&c=d", "http://peer.test/echo"]);
    expectStatus(r, 0, "-d form post");
    assert.equal(r.requests[0].method, "POST");
    assert.equal(r.requests[0].bodyText, "a=b&c=d");
    assert.equal(r.requests[0].headers["content-type"], "application/x-www-form-urlencoded");
    assert.equal(r.stdoutText, "a=b&c=d");
  }
  {
    const binary = Buffer.from([0, 1, 2, 65, 66, 0, 255, 254, 10, 13, 0, 99]);
    const r = await curl(["-s", "--data-binary", "@/tmp/input.bin", "-o", "/tmp/echo.bin", "http://peer.test/echo"], {
      files: { "/tmp/input.bin": binary },
    });
    expectStatus(r, 0, "--data-binary @file");
    assert.equal(r.requests[0].method, "POST");
    assert.deepEqual(r.requests[0].body, binary);
    assert.deepEqual(resultFile(r, "/tmp/echo.bin"), binary);
  }
  {
    const r = await curl(["-s", "--data-urlencode", "name=hello world", "http://peer.test/echo"]);
    expectStatus(r, 0, "--data-urlencode");
    assert.ok(r.requests[0].bodyText.includes("name=hello%20world"), `got body ${JSON.stringify(r.requests[0].bodyText)}`);
  }
  {
    const r = await curl(["-s", "-G", "-d", "q=hello", "-d", "x=1", "http://peer.test/echo"]);
    expectStatus(r, 0, "-G query");
    assert.equal(r.requests[0].method, "GET");
    assert.ok(r.requests[0].target.startsWith("/echo?"), `target ${r.requests[0].target}`);
    const query = new URLSearchParams(r.requests[0].target.split("?")[1]);
    assert.equal(query.get("q"), "hello");
    assert.equal(query.get("x"), "1");
    assert.equal(r.requests[0].body.length, 0);
  }
  {
    const upload = Buffer.from("file-upload-body\n", "utf8");
    const r = await curl(["-s", "-T", "/tmp/upload.txt", "http://peer.test/echo"], {
      files: { "/tmp/upload.txt": upload },
    });
    expectStatus(r, 0, "-T upload");
    assert.equal(r.requests[0].method, "PUT");
    assert.deepEqual(r.requests[0].body, upload);
    assert.equal(r.stdoutText, upload.toString("utf8"));
  }
  {
    const r = await curl(["-s", "-T", "-", "http://peer.test/echo"], { stdin: "stdin-upload" });
    expectStatus(r, 0, "-T - stdin upload");
    assert.equal(r.requests[0].method, "PUT");
    assert.equal(r.requests[0].bodyText, "stdin-upload");
    assert.equal(r.stdoutText, "stdin-upload");
  }
  {
    const r = await curl(["-s", "-F", "field=value", "-F", "file=@/tmp/tiny.txt", "http://peer.test/echo"], {
      files: { "/tmp/tiny.txt": "file-content" },
    });
    if (optionalUnsupported(r)) {
      console.log("curl-e2e: -F multipart unsupported (explicit exit 2)");
    } else {
      expectStatus(r, 0, "-F multipart");
      const req = r.requests[0];
      assert.equal(req.method, "POST");
      assert.match(req.headers["content-type"] ?? "", /^multipart\/form-data;\s*boundary=/i);
      assert.match(req.bodyText, /name="field"/);
      assert.match(req.bodyText, /value/);
      assert.match(req.bodyText, /name="file"; filename="tiny\.txt"/);
      assert.match(req.bodyText, /file-content/);
    }
  }

  /* 6. Large streaming upload/download and bounded memory */
  section("large streamed upload/download and memory bound");
  {
    const large = patternBytes(256 * 1024);
    const r = await curl(["-s", "-T", "/tmp/large.bin", "-o", "/tmp/large-echo.bin", "http://peer.test/echo"], {
      files: { "/tmp/large.bin": large },
    });
    expectStatus(r, 0, "256KiB upload");
    assert.equal(r.requests[0].method, "PUT");
    assert.equal(r.requests[0].body.length, large.length);
    assert.ok(r.requests[0].body.equals(large), "large upload body matches");
    assert.ok(resultFile(r, "/tmp/large-echo.bin").equals(large), "large upload echo matches");
    const heapBytes = Number(r.guest.heap - (homeBit + 16777216n)) / 8;
    assert.ok(heapBytes < 16 * 1024 * 1024, `256KiB upload heap usage ${heapBytes} bytes is not bounded`);
  }
  {
    const expected = patternBytes(512 * 1024);
    const r = await curl(["-s", "-o", "/tmp/big.bin", "http://peer.test/big?size=524288"]);
    expectStatus(r, 0, "512KiB download");
    assert.equal(r.stdoutText, "");
    const file = resultFile(r, "/tmp/big.bin");
    assert.ok(file !== null && file.length === expected.length, "big download length");
    assert.ok(file.equals(expected), "big download bytes match");
    const heapBytes = Number(r.guest.heap - (homeBit + 16777216n)) / 8;
    assert.ok(heapBytes < 16 * 1024 * 1024, `512KiB download heap usage ${heapBytes} bytes is not bounded`);
  }

  /* 7. Redirects */
  section("redirect rules 301/302/303/307/308, cross-host auth, max-redirs");
  {
    const r = await curl(["-s", "http://peer.test/redirect/302?to=/hello"]);
    expectStatus(r, 0, "redirect without -L");
    assert.equal(r.requests.length, 1);
    assert.equal(r.stdoutText, "redirect 302\n");
  }
  {
    const r = await curl(["-s", "-L", "http://peer.test/redirect/302?to=/hello"]);
    expectStatus(r, 0, "redirect -L");
    assert.equal(r.requests.length, 2);
    assert.equal(r.requests[0].url.startsWith("/redirect/302"), true);
    assert.equal(r.requests[1].url, "/hello");
    assert.equal(r.stdoutText, "hello world\n");
  }
  for (const code of [301, 302, 303]) {
    const r = await curl(["-s", "-L", "-d", "x=1", `http://peer.test/redirect/${code}?to=/echo`]);
    expectStatus(r, 0, `redirect ${code} POST`);
    assert.equal(r.requests.length, 2, `${code} request count`);
    assert.equal(r.requests[1].method, "GET", `${code} changes method to GET`);
    assert.equal(r.requests[1].body.length, 0, `${code} drops body`);
  }
  for (const code of [307, 308]) {
    const r = await curl(["-s", "-L", "-d", "x=1", `http://peer.test/redirect/${code}?to=/echo`]);
    expectStatus(r, 0, `redirect ${code} POST`);
    assert.equal(r.requests.length, 2, `${code} request count`);
    assert.equal(r.requests[1].method, "POST", `${code} keeps POST`);
    assert.equal(r.requests[1].bodyText, "x=1", `${code} keeps body`);
    assert.equal(r.stdoutText, "x=1");
  }
  {
    const r = await curl([
      "-s", "-L", "-H", "Authorization: secret", "-H", "X-Custom: keep",
      "http://peer.test/redirect/302?to=http://other.test/headers",
    ]);
    expectStatus(r, 0, "cross-host redirect");
    assert.equal(r.requests.length, 2);
    assert.equal(r.requests[1].headers.host, "other.test");
    assert.equal(r.requests[1].headers.authorization, undefined, "Authorization stripped across hosts");
  }
  {
    const r = await curl(["-sS", "-L", "--max-redirs", "2", "http://peer.test/redirect-loop"]);
    expectStatus(r, 47, "too many redirects");
    assert.ok(r.requests.length >= 2 && r.requests.length <= 4, `max-redirs requests=${r.requests.length}`);
    assert.ok(r.stderrText.length > 0);
  }

  /* 8. Cookies */
  section("cookies -b/-c/jar/redirect/domain");
  {
    const r = await curl(["-s", "-b", "a=1; b=2", "http://peer.test/cookies/echo"]);
    expectStatus(r, 0, "-b string");
    const cookie = r.requests[0].headers.cookie ?? "";
    assert.ok(cookie.includes("a=1") && cookie.includes("b=2"), `cookie header ${JSON.stringify(cookie)}`);
    assert.ok(r.stdoutText.includes("cookie="));
  }
  {
    const r = await curl(["-s", "-c", "/tmp/jar.txt", "http://peer.test/cookies/set"]);
    expectStatus(r, 0, "-c jar write");
    assert.equal(r.stdoutText, "cookie set\n");
    const jar = resultFileText(r, "/tmp/jar.txt");
    assert.ok(jar !== null, "cookie jar written");
    assert.match(jar, /sid/);
    assert.match(jar, /abc123/);
    assert.match(jar, /peer\.test/);
    assert.match(jar, /theme/);
  }
  {
    const r = await curl(["-s", "-L", "-c", "/tmp/jar.txt", "-b", "/tmp/jar.txt", "http://peer.test/cookies/redirect"]);
    expectStatus(r, 0, "cookie jar redirect");
    assert.equal(r.requests.length, 2);
    assert.ok((r.requests[1].headers.cookie ?? "").includes("session=xyz"), "cookie sent on redirect");
    assert.ok(r.stdoutText.includes("session=xyz"), `cookie echo response ${JSON.stringify(r.stdoutText)}`);
    const jar = resultFileText(r, "/tmp/jar.txt");
    assert.match(jar, /session/);
    assert.match(jar, /xyz/);
  }
  {
    const jar = "# Netscape HTTP Cookie File\nother.test\tFALSE\t/\tFALSE\t0\tscoped=yes\n";
    const r = await curl(["-s", "-b", "/tmp/jar.txt", "http://peer.test/cookies/echo"], {
      files: { "/tmp/jar.txt": jar },
    });
    expectStatus(r, 0, "cookie jar domain scope");
    assert.ok(!(r.requests[0].headers.cookie ?? "").includes("scoped=yes"), "foreign-domain jar cookie not sent");
  }

  /* 9. Compression */
  section("--compressed gzip/deflate/chunked");
  {
    const r = await curl(["-s", "--compressed", "http://peer.test/gzip"]);
    expectStatus(r, 0, "gzip");
    assert.equal(r.stdoutText, "hello gzip world\n");
    assert.match(r.requests[0].headers["accept-encoding"] ?? "", /gzip/i, "Accept-Encoding advertises gzip");
  }
  {
    const r = await curl(["-s", "--compressed", "http://peer.test/deflate"]);
    expectStatus(r, 0, "deflate");
    assert.equal(r.stdoutText, "hello deflate world\n");
  }
  {
    const r = await curl(["-s", "--compressed", "http://peer.test/gzip-chunked"]);
    expectStatus(r, 0, "gzip over chunked");
    assert.equal(r.stdoutText, "hello chunked gzip\n");
  }
  {
    const expected = patternBytes(131072);
    const r = await curl(["-s", "--compressed", "-o", "/tmp/gz-big.bin", "http://peer.test/gzip-big?size=131072"]);
    expectStatus(r, 0, "large gzip stream");
    const file = resultFile(r, "/tmp/gz-big.bin");
    assert.ok(file !== null && file.equals(expected), "large gzip decompressed bytes");
  }

  /* 10. Range / resume */
  section("Range and -C - resume");
  const rangeData = Buffer.from(Array.from({ length: 1024 }, (_, index) => 65 + (index % 26)));
  {
    const r = await curl(["-s", "-r", "10-19", "http://peer.test/range"]);
    expectStatus(r, 0, "range request");
    assert.equal(r.requests[0].headers.range, "bytes=10-19");
    assert.deepEqual(r.stdout, rangeData.subarray(10, 20));
  }
  {
    const r = await curl(["-s", "-o", "/tmp/resume.bin", "-C", "-", "http://peer.test/range"], {
      files: { "/tmp/resume.bin": rangeData.subarray(0, 100) },
    });
    expectStatus(r, 0, "-C - resume");
    assert.equal(r.requests[0].headers.range, "bytes=100-");
    const file = resultFile(r, "/tmp/resume.bin");
    assert.ok(file !== null && file.equals(rangeData), "resumed file matches");
  }

  /* 11. TLS verification */
  section("TLS certificate verification and -k/--cacert");
  {
    const r = await curl(["-s", "https://server.test/hello"]);
    expectStatus(r, 0, "HTTPS valid cert");
    assert.equal(r.stdoutText, "hello world\n");
    assert.equal(r.requests[0].tls, true);
  }
  {
    const r = await curl(["-s", "-d", "secure-body", "https://server.test/echo"]);
    expectStatus(r, 0, "HTTPS POST");
    assert.equal(r.requests[0].tls, true);
    assert.equal(r.requests[0].method, "POST");
    assert.equal(r.requests[0].bodyText, "secure-body");
    assert.equal(r.stdoutText, "secure-body");
  }
  {
    const expected = patternBytes(131072);
    const r = await curl(["-s", "-o", "/tmp/https-big.bin", "https://server.test/big?size=131072"]);
    expectStatus(r, 0, "HTTPS large download");
    assert.ok(resultFile(r, "/tmp/https-big.bin").equals(expected), "HTTPS large body");
  }
  for (const [identity, label, url] of [
    ["selfsigned", "self-signed cert", "https://server.test/hello"],
    ["expired", "expired cert", "https://server.test/hello"],
    ["wronghost", "hostname mismatch cert", "https://server.test/hello"],
    ["tampered", "tampered cert", "https://server.test/hello"],
    ["valid", "hostname SAN mismatch", "https://wrong.test/hello"],
  ]) {
    const r = await curl(["-sS", url], { name: label, peer: { tlsIdentity: identity } });
    expectStatus(r, 60, label);
    assert.equal(r.stdoutText, "", `${label}: no body on verify failure`);
    expectMatch(r, /cert|verif|ssl|tls|host|expired|authorit/i, label);
    assert.equal(r.requests.length, 0, `${label}: no HTTP request sent`);
  }
  {
    const r = await curl(["-s", "-k", "https://server.test/hello"], { peer: { tlsIdentity: "selfsigned" } });
    expectStatus(r, 0, "-k self-signed");
    assert.equal(r.stdoutText, "hello world\n");
    assert.equal(r.requests[0].tls, true);
  }
  {
    const r = await curl(["-s", "-k", "https://server.test/hello"], { peer: { tlsIdentity: "expired" } });
    expectStatus(r, 0, "-k expired");
    assert.equal(r.stdoutText, "hello world\n");
  }
  {
    const r = await curl(["-sS", "https://server.test/hello"], { peer: { tlsIdentity: "ca2" } });
    expectStatus(r, 60, "untrusted CA default");
  }
  {
    const r = await curl(["-s", "--cacert", "/tmp/ca2.pem", "https://server.test/hello"], {
      peer: { tlsIdentity: "ca2" },
      files: { "/tmp/ca2.pem": ca2Pem() },
    });
    expectStatus(r, 0, "--cacert CA2");
    assert.equal(r.stdoutText, "hello world\n");
  }
  {
    const r = await curl(["-s", "--cacert", "/tmp/ca1.pem", "https://server.test/hello"], {
      files: { "/tmp/ca1.pem": defaultCaBundle() },
    });
    expectStatus(r, 0, "--cacert CA1");
    assert.equal(r.stdoutText, "hello world\n");
  }

  /* 12. Proxy (optional unless implemented; explicit exit 2 accepted as unsupported) */
  section("proxy absolute-form, CONNECT, auth, environment");
  {
    const probe = await curl(["-s", "--proxy", "http://peer.test:3128", "http://target.test/proxy-test"]);
    if (optionalUnsupported(probe)) {
      console.log("curl-e2e: proxy CLI unsupported (explicit exit 2); skipping proxy scenarios");
    } else {
      expectStatus(probe, 0, "HTTP proxy absolute-form");
      assert.equal(probe.requests.length, 1);
      assert.equal(probe.requests[0].viaProxy, true);
      assert.equal(probe.requests[0].target, "http://target.test/proxy-test");
      assert.match(probe.stdoutText, /^via-proxy target=http:\/\/target\.test\/proxy-test/);

      const envProbe = await curl(["-s", "http://target.test/proxy-test"], {
        env: { http_proxy: "http://peer.test:3128" },
      });
      expectStatus(envProbe, 0, "http_proxy environment");
      assert.equal(envProbe.requests[0].viaProxy, true);
      assert.match(envProbe.stdoutText, /^via-proxy /);

      const httpsProxy = await curl(["-s", "--proxy", "http://peer.test:3128", "https://server.test/hello"]);
      expectStatus(httpsProxy, 0, "HTTPS CONNECT proxy");
      assert.equal(httpsProxy.requests[0].method, "CONNECT");
      assert.equal(httpsProxy.requests[0].target, "server.test:443");
      assert.equal(httpsProxy.requests[1].tls, true);
      assert.equal(httpsProxy.requests[1].url, "/hello");
      assert.equal(httpsProxy.stdoutText, "hello world\n");

      const authNoCreds = await curl(["-sS", "-f", "--proxy", "http://peer.test:3128", "http://target.test/proxy-test"], {
        peer: { proxyAuth: "proxyuser:proxypass" },
      });
      assert.notEqual(authNoCreds.status, 0, "proxy auth required with -f must fail");
      expectMatch(authNoCreds, /407|proxy|auth/i, "proxy auth error text");
      const connectNoCreds = await curl([
        "-sS", "--proxy", "http://peer.test:3128", "https://server.test/hello",
      ], { peer: { proxyAuth: "proxyuser:proxypass" } });
      assert.notEqual(connectNoCreds.status, 0, "CONNECT proxy auth required must fail");
      expectMatch(connectNoCreds, /407|proxy|auth|connect/i, "CONNECT proxy auth error text");

      const authOk = await curl([
        "-s", "--proxy", "http://peer.test:3128", "--proxy-user", "proxyuser:proxypass",
        "http://target.test/proxy-test",
      ], { peer: { proxyAuth: "proxyuser:proxypass" } });
      if (!optionalUnsupported(authOk)) {
        expectStatus(authOk, 0, "proxy auth success");
        assert.equal(authOk.requests[0].viaProxy, true);
        assert.equal(authOk.requests[0].headers["proxy-authorization"], "Basic " + Buffer.from("proxyuser:proxypass").toString("base64"));
      } else {
        console.log("curl-e2e: --proxy-user unsupported (explicit exit 2)");
      }
    }
  }

  /* 13. Timeouts and retry */
  section("timeouts (-m/--connect-timeout) and retry (429/503 + Retry-After)");
  {
    const r = await curl(["-sS", "-m", "1", "http://peer.test/slow?ms=5000"]);
    expectStatus(r, 28, "-m timeout");
    assert.equal(r.stdoutText, "");
    assert.ok(r.stderrText.length > 0);
    expectMatch(r, /timeout|timed out/i, "timeout error text");
    assert.ok(r.elapsed >= 900 && r.elapsed <= 1800, `virtual timeout elapsed=${r.elapsed}`);
    const hundredWaits = r.waitLog.filter((ms) => ms >= 90 && ms <= 110).length;
    assert.ok(hundredWaits <= 2, `timeout used ${hundredWaits} fixed ~100ms waits: ${JSON.stringify(r.waitLog)}`);
  }
  {
    const r = await curl(["-sS", "--connect-timeout", "1", "http://peer.test/hello"], {
      peer: { tcpSilent: true },
    });
    expectStatus(r, 28, "--connect-timeout");
    assert.equal(r.requests.length, 0);
    expectMatch(r, /timeout|timed out|connect/i, "connect timeout error text");
    assert.ok(r.elapsed >= 900 && r.elapsed <= 2500, `connect timeout elapsed=${r.elapsed}`);
    assert.ok(r.waitLog.length < 50, `connect timeout wait count ${r.waitLog.length}`);
  }
  {
    const r = await curl(["-sS", "--retry", "2", "http://peer.test/retry?key=e2e503&fail=2&status=503&retryAfter=1"]);
    if (optionalUnsupported(r)) {
      console.log("curl-e2e: --retry unsupported (explicit exit 2)");
    } else {
      expectStatus(r, 0, "--retry 503");
      assert.equal(r.requests.length, 3, "three attempts for two 503s");
      assert.equal(r.stdoutText, "retried after 2\n");
      assert.ok(r.elapsed >= 1800, `Retry-After delays applied (elapsed=${r.elapsed})`);
      const attempts = r.events.filter((event) => event.peer === "retry-attempt");
      assert.equal(attempts.length, 3);
    }
  }
  {
    const r = await curl(["-sS", "--retry", "1", "http://peer.test/retry?key=e2e429&fail=1&status=429&retryAfter=1"]);
    if (optionalUnsupported(r)) {
      console.log("curl-e2e: --retry 429 unsupported (explicit exit 2)");
    } else {
      expectStatus(r, 0, "--retry 429");
      assert.equal(r.requests.length, 2, "two attempts for one 429");
      assert.equal(r.stdoutText, "retried after 1\n");
    }
  }

  /* 14. write-out */
  section("-w write-out variables");
  {
    const r = await curl([
      "-s", "-o", "/tmp/wo.txt", "-w", "%{http_code} %{size_download} %{url_effective} %{content_type}\\n",
      "http://peer.test/hello",
    ]);
    if (optionalUnsupported(r)) {
      console.log("curl-e2e: -w/--write-out unsupported (explicit exit 2)");
    } else {
      expectStatus(r, 0, "-w write-out");
      assert.equal(r.stdoutText.trim(), "200 12 http://peer.test/hello text/plain");
      assert.equal(resultFileText(r, "/tmp/wo.txt"), "hello world\n");
    }
  }

  /* 15. HTTP error exit codes and -f/--fail-with-body */
  section("-f / --fail-with-body and error exit codes");
  {
    const r = await curl(["-s", "-o", "/tmp/404.txt", "-w", "%{http_code}", "http://peer.test/status/404"]);
    expectStatus(r, 0, "404 without -f");
    assert.equal(r.stdoutText, "404");
    assert.equal(resultFileText(r, "/tmp/404.txt"), "status 404\n");
  }
  {
    const r = await curl(["-sS", "-f", "http://peer.test/status/404"]);
    expectStatus(r, 22, "-f 404");
    assert.equal(r.stdoutText, "");
    assert.ok(r.stderrText.length > 0);
  }
  {
    const r = await curl(["-sS", "--fail-with-body", "http://peer.test/status/404"]);
    expectStatus(r, 22, "--fail-with-body 404");
    assert.equal(r.stdoutText, "status 404\n");
    assert.ok(r.stderrText.length > 0);
  }
  {
    const r = await curl(["-sS", "http://peer.test:9/"], { peer: { refusePorts: [9] } });
    expectStatus(r, 7, "connection refused");
    assert.equal(r.requests.length, 0);
    expectMatch(r, /connect|refused|failed/i, "connect error text");
  }

  /* 16. Unsupported options / protocols / usage */
  section("unsupported options and protocols rejected explicitly");
  for (const [label, args] of [
    ["--http2", ["-s", "--http2", "http://peer.test/hello"]],
    ["-6", ["-s", "-6", "http://peer.test/hello"]],
    ["unknown option", ["-s", "--definitely-not-a-curl-option", "http://peer.test/hello"]],
    ["missing URL", ["-s"]],
  ]) {
    const r = await curl(args, { name: `unsupported ${label}` });
    expectStatus(r, 2, `unsupported ${label}`);
    assert.ok(r.stderrText.length > 0, `${label}: diagnostic on stderr`);
    assert.equal(r.requests.length, 0, `${label}: no network request`);
  }
  /* Real curl reports CURLE_UNSUPPORTED_PROTOCOL (1) for unsupported URL schemes. */
  for (const [label, args] of [
    ["file://", ["-sS", "file:///tmp/in.txt"]],
    ["ftp://", ["-sS", "ftp://peer.test/x"]],
  ]) {
    const r = await curl(args, { name: `unsupported protocol ${label}` });
    expectStatus(r, 1, `unsupported protocol ${label}`);
    assert.ok(r.stderrText.length > 0, `${label}: diagnostic on stderr`);
    assert.equal(r.requests.length, 0, `${label}: no network request`);
  }

  console.log(`curl-e2e ok: ${sectionCount} sections passed`);
} finally {
  removeScratch(scratch);
}
