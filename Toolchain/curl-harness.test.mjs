/**
 * Self-test for the curl deterministic harness.
 *
 * Compiles a small netlib-based probe and exercises the harness services that
 * curl relies on: process args/env, guest files (read/write/append), stdout/
 * stderr/stdin, HTTP/HTTPS GET/POST, chunked responses, and streamed 128KiB
 * transfers through virtual TCP flow control.  Runs without the curl sources,
 * so it guards the fixture itself before the curl implementation lands.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { readFileSync } from "node:fs";
import {
  compileSources, includeDirs, makeScratch, removeScratch, runGuestScenario,
  resultFile, resultFileText, repo, ca2Pem,
} from "./curl-harness.mjs";

const scratch = makeScratch("curl-harness-");
const nicDir = path.join(repo, "Driver/Nic");

const probeSource = `#VERSION 2
#DYN
import netlib;
import obr.proc.proc;
import obr.sys.print;
import obr.sys.stderr;
import obr.sys.stdin;
import obr.text.num;
import obr.fs.file;
import obr.env.env;
import obr.env.args;
import obr.fs.item;
import obr.proc.exit;
import memory;

deRfun bodyText(long base, long count): string {
  string out = "";
  long index = 0L;
  while (index < count) {
    long value = memory::loadOctet(base + index * 8L) & 255L;
    out = out + (char)value;
    index = index + 1L;
  }
  return out;
}

deRfun main(array[string] args): int {
  long home = obr::proc::home();
  string op = args[1];
  if (op == "files") {
    string text = obr::file::read("/tmp/in.txt");
    obr::file::write("/tmp/out.txt", "[" + text + "]");
    obr::file::append("/tmp/out.txt", "+tail");
    obr::print::text(home, "arg=" + args[2] + "\\n");
    obr::print::text(home, "env=" + obr::env::get("CURL_TEST") + "\\n");
    obr::print::flush(home);
    return 0;
  }
  if (op == "stdout") {
    obr::print::text(home, "line1\\n");
    obr::print::text(home, args[2] + "\\n");
    obr::print::flush(home);
    obr::stderr::write("err1\\n");
    obr::stderr::flush();
    return 7;
  }
  if (op == "http" || op == "https") {
    long init = netlib::startFile("/etc/network.conf", 2000L);
    HttpResult result;
    long status = 0L;
    if (op == "http") {
      status = netlib::httpRequest("GET", args[2], "", "", 0L, 0L, home + 8000000L, 16384L, 5000L, &result);
    } else {
      status = netlib::httpsRequest("GET", args[2], "", "", 0L, 0L, home + 8000000L, 16384L, 5000L, &result);
    }
    obr::print::text(home, "init=" + obr::num::text(init) + "\\n");
    obr::print::text(home, "st=" + obr::num::text(status) + " code=" + obr::num::text(result.status) + " len=" + obr::num::text(result.bodyLen) + "\\n");
    obr::print::text(home, bodyText(home + 8000000L, result.bodyLen));
    obr::print::flush(home);
    return 0;
  }
  if (op == "post") {
    netlib::startFile("/etc/network.conf", 2000L);
    long len = (long)length(args[3]);
    long at = home + 9000000L;
    long index = 0L;
    while (index < len) {
      memory::storeOctet((long)args[3][(int)index] & 255L, at + index * 8L);
      index = index + 1L;
    }
    HttpResult result;
    long status = netlib::httpRequest("POST", args[2], "X-Custom", "yes", at, len, home + 8000000L, 16384L, 5000L, &result);
    obr::print::text(home, "st=" + obr::num::text(status) + " code=" + obr::num::text(result.status) + " len=" + obr::num::text(result.bodyLen) + "\\n");
    obr::print::text(home, bodyText(home + 8000000L, result.bodyLen));
    obr::print::flush(home);
    return 0;
  }
  if (op == "stream") {
    netlib::startFile("/etc/network.conf", 2000L);
    HttpResult result;
    long handle = netlib::httpOpen("GET", args[2], "", "", 0L, 0L, 5000L, &result);
    long total = 0L;
    long sum = 0L;
    long chunk = 0L;
    while (handle > 0L) {
      long got = netlib::httpRead(handle, home + 8000000L, 4096L, 5000L);
      if (got <= 0L) break;
      total = total + got;
      long k = 0L;
      while (k < got) {
        sum = sum + (memory::loadOctet(home + 8000000L + k * 8L) & 255L);
        k = k + 1L;
      }
      chunk = chunk + 1L;
      if (total > 1000000L) break;
    }
    if (handle > 0L) netlib::httpClose(handle);
    obr::print::text(home, "code=" + obr::num::text(result.status) + " len=" + obr::num::text(result.bodyLen) + " total=" + obr::num::text(total) + " chunks=" + obr::num::text(chunk) + " sum=" + obr::num::text(sum) + "\\n");
    obr::print::flush(home);
    return 0;
  }
  if (op == "stdin") {
    long got = obr::stdin::readInto(0L, home + 8000000L, 128L);
    obr::print::text(home, "got=" + obr::num::text(got) + "\\n");
    if (got > 0L) obr::print::text(home, bodyText(home + 8000000L, got));
    obr::print::flush(home);
    return 0;
  }
  return 2;
}
`;

const probePath = path.join(scratch, "harness-probe.obr");
const probeOut = path.join(scratch, "harness-probe");
const { writeFileSync } = await import("node:fs");
writeFileSync(probePath, probeSource, "utf8");

try {
  compileSources([
    probePath,
    path.join(nicDir, "netlib.obr"),
    path.join(nicDir, "net.obr"),
    path.join(nicDir, "niclocal.obr"),
    path.join(nicDir, "dhcp.obr"),
    path.join(nicDir, "dns.obr"),
    path.join(nicDir, "tcp.obr"),
    path.join(nicDir, "http.obr"),
    path.join(nicDir, "httpreq.obr"),
    path.join(nicDir, "x509.obr"),
    path.join(nicDir, "tls.obr"),
    path.join(nicDir, "https.obr"),
    path.join(repo, "Compiler/ObrCompiler/lib/obr/proc/proc.obr"),
    path.join(repo, "Compiler/ObrCompiler/lib/obr/sys/print.obr"),
    path.join(repo, "Compiler/ObrCompiler/lib/obr/proc/exit.obr"),
  ], probeOut, { includeDirs });
  const image = readFileSync(probeOut);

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

  /* 5. HTTPS via virtual TLS server (legacy netlib handshake path) */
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
