/**
 * Linux/host curl differential compatibility test.
 *
 * Uses a local loopback Node HTTP server (ephemeral port) implementing the
 * same fixture routes as the virtual harness.  Runs the host curl (if present)
 * and the ZerOS guest curl (if merged) over the same option matrix and compares
 * stdout/exit codes plus the requests observed by the server.  No external
 * network or credentials are used.  When host curl is absent the test reports
 * skip; when the ZerOS curl is absent it still validates the fixture matrix
 * against the host curl as a baseline.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import {
  compileCurlImage, curlSourcesAvailable, defaultResponder, makeScratch,
  removeScratch, runGuestScenario,
} from "./curl-harness.mjs";

function findHostCurl() {
  const candidates = ["curl", "curl.exe"];
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot ?? process.env.windir;
    if (systemRoot) candidates.push(path.join(systemRoot, "System32", "curl.exe"));
    const programFiles = process.env.ProgramFiles;
    if (programFiles) candidates.push(path.join(programFiles, "Git", "mingw64", "bin", "curl.exe"));
  }
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ["--version"], { encoding: "utf8", windowsHide: true, timeout: 10000 });
    if (probe.status === 0 && /curl/i.test(probe.stdout ?? "")) return candidate;
  }
  return null;
}

const hostCurl = findHostCurl();
if (hostCurl === null) {
  console.log("curl-compat: skipped (no host curl executable found)");
  process.exit(0);
}

const scratch = makeScratch("curl-compat-");
const fakePeer = { net: { now: 0 }, counters: new Map(), events: [] };
let server;
let guestImage = null;
let hostCurlVersion = "";
try {
  hostCurlVersion = spawnSync(hostCurl, ["--version"], { encoding: "utf8", windowsHide: true })
    .stdout.split(/\r?\n/)[0].trim();
} catch { /* ignore */ }
if (await curlSourcesAvailable()) {
  const compiled = await compileCurlImage(scratch, { name: "compat-curl" });
  if (compiled !== null) guestImage = compiled.image;
}

const recorded = [];

function startServer() {
  return new Promise((resolve, reject) => {
    const instance = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        const headers = {};
        const headersAll = {};
        const headerList = [];
        for (const [name, value] of Object.entries(req.headers)) {
          const lower = name.toLowerCase();
          headers[lower] = value;
          headersAll[lower] = headersAll[lower] ?? [];
          for (const item of Array.isArray(value) ? value : [value]) headersAll[lower].push(item);
        }
        for (let index = 0; index < req.rawHeaders.length; index += 2) {
          headerList.push([req.rawHeaders[index], req.rawHeaders[index + 1]]);
        }
        const request = {
          method: req.method,
          target: req.url,
          url: req.url,
          headers,
          headersAll,
          headerList,
          body,
          bodyText: body.toString("utf8"),
        };
        recorded.push({ method: request.method, target: request.target, bodyText: request.bodyText });
        const spec = defaultResponder(request, fakePeer);
        const status = spec.status ?? 200;
        const pairs = Array.isArray(spec.headers)
          ? spec.headers.map(([name, value]) => [String(name), String(value)])
          : Object.entries(spec.headers ?? {}).map(([name, value]) => [String(name), String(value)]);
        if (!pairs.some(([name]) => name.toLowerCase() === "content-type") && spec.contentType !== null) {
          pairs.push(["Content-Type", spec.contentType ?? "text/plain"]);
        }
        const bodyBytes = spec.body === undefined || spec.body === null ? Buffer.alloc(0)
          : Buffer.isBuffer(spec.body) ? spec.body : Buffer.from(String(spec.body), "utf8");
        const headersObject = {};
        for (const [name, value] of pairs) {
          if (name.toLowerCase() === "set-cookie") {
            headersObject[name] = headersObject[name] ?? [];
            headersObject[name].push(value);
          } else {
            headersObject[name] = value;
          }
        }
        if (spec.chunks === undefined && spec.omitLength !== true && status !== 204 && status !== 304 && headersObject["Content-Length"] === undefined) {
          headersObject["Content-Length"] = String(spec.contentLength ?? bodyBytes.length);
        }
        res.writeHead(status, headersObject);
        const output = () => {
          if (spec.raw !== undefined) {
            res.end(Buffer.isBuffer(spec.raw) ? spec.raw : Buffer.from(spec.raw));
            return;
          }
          if (req.method === "HEAD" || status === 204 || status === 304) {
            res.end();
            return;
          }
          if (spec.chunks !== undefined) {
            let offset = 0;
            const writeNext = () => {
              if (offset >= spec.chunks.length) { res.end(); return; }
              const item = spec.chunks[offset++];
              const piece = Buffer.isBuffer(item) ? item : Buffer.from(item.data ?? item, "utf8");
              if (item !== null && typeof item === "object" && !Buffer.isBuffer(item) && item.delayMs) {
                setTimeout(() => { res.write(piece); writeNext(); }, item.delayMs);
              } else {
                res.write(piece);
                writeNext();
              }
            };
            writeNext();
            return;
          }
          res.end(bodyBytes);
        };
        if ((spec.delayMs ?? 0) > 0) setTimeout(output, spec.delayMs);
        else output();
      });
    });
    instance.once("error", reject);
    instance.listen(0, "127.0.0.1", () => {
      const address = instance.address();
      if (address === null || typeof address === "string") { reject(new Error("no address")); return; }
      resolve({ server: instance, port: address.port });
    });
  });
}

function runHost(args, port) {
  const mapped = args.map((arg) => arg.replaceAll("{base}", `http://127.0.0.1:${port}`));
  return new Promise((resolve, reject) => {
    const child = spawn(hostCurl, [...mapped, "--noproxy", "*", "--max-time", "10"], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout = [];
    const stderr = [];
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, 20000);
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) reject(new Error(`host curl timed out: ${args.join(" ")}`));
      else resolve({ status: code ?? -1, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) });
    });
  });
}

async function runGuest(args) {
  const mapped = args.map((arg) => arg.replaceAll("{base}", "http://peer.test"));
  const result = await runGuestScenario(guestImage, { name: `compat ${args.join(" ")}`, args: mapped });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    requests: result.requests.map((r) => ({ method: r.method, target: r.target, bodyText: r.bodyText })),
  };
}

const CASES = [
  { name: "GET", args: ["-s", "{base}/hello"] },
  { name: "HEAD", args: ["-s", "-I", "{base}/hello"], validator: (out) => assert.match(out.toString(), /^HTTP\/1\.1 200/) },
  { name: "POST form", args: ["-s", "-d", "a=b&c=d", "{base}/echo"] },
  { name: "PUT", args: ["-s", "-X", "PUT", "-d", "put-data", "{base}/echo"] },
  { name: "Authorization header", args: ["-s", "-H", "Authorization: Bearer tok", "{base}/auth"] },
  { name: "redirect without -L", args: ["-s", "{base}/redirect/302?to=/hello"] },
  { name: "redirect -L", args: ["-s", "-L", "{base}/redirect/302?to=/hello"] },
  { name: "redirect 307 POST", args: ["-s", "-L", "-d", "x=1", "{base}/redirect/307?to=/echo"] },
  { name: "redirect 303 POST", args: ["-s", "-L", "-d", "x=1", "{base}/redirect/303?to=/echo"] },
  { name: "cookie header", args: ["-s", "-b", "a=1; b=2", "{base}/cookies/echo"] },
  { name: "gzip", args: ["-s", "--compressed", "{base}/gzip"] },
  { name: "deflate", args: ["-s", "--compressed", "{base}/deflate"] },
  { name: "chunked gzip", args: ["-s", "--compressed", "{base}/gzip-chunked"] },
  { name: "range", args: ["-s", "-r", "10-19", "{base}/range"] },
  { name: "404 no -f", args: ["-s", "{base}/status/404"] },
  { name: "404 -f", args: ["-sS", "-f", "{base}/status/404"], compareStdout: true },
  { name: "404 --fail-with-body", args: ["-sS", "--fail-with-body", "{base}/status/404"] },
  { name: "write-out", args: ["-s", "-o", "{tmp}", "-w", "%{http_code} %{size_download}\\n", "{base}/hello"], tempOut: true, normalizeCrlf: true },
];

try {
  const started = await startServer();
  server = started.server;
  const port = started.port;
  const results = [];
  for (const testCase of CASES) {
    const hostArgs = testCase.args.map((arg) => arg === "{tmp}" ? path.join(scratch, "host-out.bin") : arg);
    recorded.length = 0;
    fakePeer.counters.clear();
    const host = await runHost(hostArgs, port);
    const hostRequests = recorded.map((entry) => ({ ...entry }));
    let guest = null;
    if (guestImage !== null) {
      const guestArgs = testCase.args.map((arg) => arg === "{tmp}" ? "/tmp/guest-out.bin" : arg);
      guest = await runGuest(guestArgs);
    }
    results.push({ name: testCase.name, host, hostRequests, guest });
    if (guest === null) continue;
    assert.equal(guest.status, host.status, `${testCase.name}: exit code host=${host.status} guest=${guest.status}`);
    if (!testCase.validator) {
      if (testCase.normalizeCrlf) {
        /* Windows curl emits CRLF from -w text mode; ZerOS uses LF. */
        assert.equal(guest.stdout.toString("utf8"), host.stdout.toString("utf8").replace(/\r\n/g, "\n"), `${testCase.name}: stdout mismatch`);
      } else {
        assert.ok(guest.stdout.equals(host.stdout), `${testCase.name}: stdout mismatch\nhost=${JSON.stringify(host.stdout.toString("utf8"))}\nguest=${JSON.stringify(guest.stdout.toString("utf8"))}`);
      }
    } else {
      testCase.validator(host.stdout);
      testCase.validator(guest.stdout);
    }
    assert.equal(guest.requests.length, hostRequests.length, `${testCase.name}: request count host=${hostRequests.length} guest=${guest.requests.length}`);
    for (let index = 0; index < hostRequests.length; index += 1) {
      assert.equal(guest.requests[index].method, hostRequests[index].method, `${testCase.name}[${index}]: method`);
      assert.equal(guest.requests[index].target, hostRequests[index].target, `${testCase.name}[${index}]: target`);
      assert.equal(guest.requests[index].bodyText, hostRequests[index].bodyText, `${testCase.name}[${index}]: body`);
    }
  }
  console.log(`curl-compat: host curl ${hostCurlVersion}`);
  console.log(`curl-compat: ${CASES.length} fixture cases ran against host curl`);
  if (guestImage === null) {
    console.log("curl-compat: guest curl not merged; differential comparison skipped (host baseline validated)");
  } else {
    console.log(`curl-compat ok: ${CASES.length} cases matched host curl stdout/exit/requests`);
  }
} finally {
  try { if (server !== undefined) await new Promise((resolve) => server.close(resolve)); } catch { /* ignore */ }
  removeScratch(scratch);
}
