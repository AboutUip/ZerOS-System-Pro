/**
 * curl/netlib dynamic-link + ABI contract regression.
 *
 * Static/compile checks (no kernel boot required):
 *  - Plan.mjs declares lib/curl (shared, output Root/lib/curl) and bin/curl
 *    (PIE thin wrapper, output Root/bin/curl); bin/curl does not statically
 *    link netlib/nic/tcp/http/tls; lib/curl does not statically bundle netlib;
 *  - lib/netlib includes the x509 source and keeps its old 39 exports plus the
 *    frozen HTTP v2 / TLS-option additions; netlib.zdll is ZPB1 v3 kind=2 with
 *    zero dynamic imports and curl_* free export surface;
 *  - lib/curl.zdll is ZPB1 v3 kind=2, exports only curl_* symbols and imports
 *    netlib dynamically (all netlib imports resolve to lib/netlib exports);
 *  - bin/curl is a PIE whose only dynamic import module is curl;
 *  - a fixed legacy caller binary (compiled once against the old netlib export
 *    surface) still resolves every import against the newly compiled
 *    netlib.zdll (additive ABI, swap-library-without-recompile invariant).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { guestTargets } from "./Build/Plan.mjs";

function readName(bytes, at) {
  const length = bytes[at];
  assert.ok(length >= 1 && length <= 64, `bad ZPB1 name length ${length} at ${at}`);
  assert.ok(at + 1 + length <= bytes.length, "truncated ZPB1 name");
  const name = bytes.subarray(at + 1, at + 1 + length).toString("ascii");
  return { name, next: at + 1 + length };
}

function parseImage(bytes) {
  assert.equal(bytes.subarray(0, 4).toString("ascii"), "ZPB1");
  const version = bytes.readUInt16LE(4);
  assert.equal(bytes.readUInt16LE(6), 1, "ZPB1 endian");
  const steps = bytes.readUInt32LE(8);
  const span = bytes.readUInt32LE(12);
  assert.ok(version === 3 && span <= bytes.length - 16, "ZPB1 v3 header");
  let cursor = 16 + span;
  const kind = bytes.readUInt16LE(cursor);
  assert.equal(bytes.readUInt16LE(cursor + 2), 0, "ZPB1 flags");
  cursor += 4;
  const exportCount = bytes.readUInt32LE(cursor);
  const importCount = bytes.readUInt32LE(cursor + 4);
  const relocCount = bytes.readUInt32LE(cursor + 8);
  cursor += 12;
  assert.ok(exportCount <= 65536 && importCount <= 65536 && relocCount <= 65536);
  const symbols = [];
  const seen = new Set();
  for (let index = 0; index < exportCount; index += 1) {
    const parsed = readName(bytes, cursor);
    cursor = parsed.next;
    const site = bytes.readUInt32LE(cursor);
    cursor += 4;
    assert.ok(site < steps, `export ${parsed.name} site out of range`);
    assert.ok(!seen.has(parsed.name), `duplicate export ${parsed.name}`);
    seen.add(parsed.name);
    symbols.push({ name: parsed.name, site });
  }
  const imports = [];
  for (let index = 0; index < importCount; index += 1) {
    const symbol = readName(bytes, cursor);
    cursor = symbol.next;
    const module = readName(bytes, cursor);
    cursor = module.next;
    const site = bytes.readUInt32LE(cursor);
    cursor += 4;
    assert.ok(site < steps, `import ${symbol.name} site out of range`);
    imports.push({ name: symbol.name, module: module.name, site });
  }
  cursor += relocCount * 14;
  assert.equal(cursor, bytes.length, "ZPB1 trailing bytes");
  return { format: "ZPB1", version, kind, steps, symbols, imports };
}

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const suffix = process.platform === "win32" ? ".exe" : "";
const obrc = process.env.OBRC ?? path.join(repo, "Compiler/ObrCompiler", `obrc${suffix}`);
const curlSource = path.join(repo, "Driver/Curl/curl.obr");
const wrapperSource = path.join(repo, "ZerOS-PRO/Resource/Bin/curl.obr");
if (!fs.existsSync(curlSource) || !fs.existsSync(wrapperSource)) {
  console.log("curl-dyn: skipped (curl implementation not merged yet)");
  process.exit(0);
}

assert.ok(fs.existsSync(obrc), `obrc is missing at ${obrc}`);
const nicDir = path.join(repo, "Driver/Nic");
const includeDirs = [
  path.join(repo, "Driver/Curl"),
  nicDir,
  path.join(repo, "ZerOS-PRO/Hardware/Memory"),
  path.join(repo, "ZerOS-PRO/Hardware/Motherboard"),
  path.join(repo, "Compiler/ObrCompiler/lib"),
  path.join(repo, "ZerOS-PRO/Resource/Bin"),
  path.join(repo, "ZerOS-PRO/Resource/Bin/lib"),
  path.join(repo, "ZerOS-PRO/Resource/User"),
];

const targets = guestTargets(repo);
const netlibTarget = targets.find((entry) => entry.id === "lib/netlib");
assert.ok(netlibTarget !== undefined, "Plan.mjs must declare lib/netlib");
assert.ok(netlibTarget.linkFlags.includes("-shared"), "lib/netlib must be shared");
assert.equal(netlibTarget.output, path.join(repo, "ZerOS-PRO/Hardware/Nas/Root/lib/netlib"));
const netlibSourceNames = netlibTarget.sources.map((file) => path.basename(file));
for (const required of [
  "netlib.obr", "net.obr", "niclocal.obr", "dhcp.obr", "dns.obr", "tcp.obr",
  "http.obr", "httpreq.obr", "tls.obr", "https.obr", "proc.obr",
]) {
  assert.ok(netlibSourceNames.includes(required), `lib/netlib must include ${required}`);
}
assert.ok(
  netlibSourceNames.some((name) => /x509/i.test(name)),
  `lib/netlib must include the x509 certificate source, got ${JSON.stringify(netlibSourceNames)}`,
);
for (const forbidden of ["niclib.obr", "wifi.obr", "wifi.mr", "sse.obr", "mcp.obr"]) {
  assert.ok(!netlibSourceNames.includes(forbidden), `lib/netlib must not include ${forbidden}`);
}

const curlTarget = targets.find((entry) => entry.id === "lib/curl");
assert.ok(curlTarget !== undefined, "Plan.mjs must declare lib/curl");
assert.ok(curlTarget.linkFlags.includes("-shared"), "lib/curl must be a shared library target");
assert.equal(curlTarget.output, path.join(repo, "ZerOS-PRO/Hardware/Nas/Root/lib/curl"));
const curlSourceNames = curlTarget.sources.map((file) => path.basename(file));
assert.ok(curlSourceNames.includes("curl.obr"), "lib/curl must include Driver/Curl/curl.obr");
assert.ok(
  curlTarget.sources.some((file) => path.resolve(file) === path.resolve(curlSource)),
  "lib/curl must compile Driver/Curl/curl.obr",
);
for (const forbidden of ["netlib.obr", "net.obr", "niclocal.obr", "tcp.obr", "http.obr", "httpreq.obr", "tls.obr", "https.obr", "dhcp.obr", "dns.obr", "niclib.obr"]) {
  assert.ok(!curlSourceNames.includes(forbidden), `lib/curl must not statically bundle netlib source ${forbidden}`);
}

const binTarget = targets.find((entry) => entry.id === "bin/curl");
assert.ok(binTarget !== undefined, "Plan.mjs must declare bin/curl");
assert.equal(binTarget.output, path.join(repo, "ZerOS-PRO/Hardware/Nas/Root/bin/curl"));
assert.ok(binTarget.linkFlags.includes("-pie"), "bin/curl must be PIE");
const binSourceNames = binTarget.sources.map((file) => path.basename(file));
assert.ok(binSourceNames.includes("curl.obr"), "bin/curl must compile a curl.obr entry source");
assert.ok(
  binTarget.sources.some((file) => path.resolve(file) === path.resolve(wrapperSource)),
  "bin/curl must compile ZerOS-PRO/Resource/Bin/curl.obr",
);
for (const forbidden of [
  "netlib.obr", "net.obr", "niclocal.obr", "niclib.obr", "tcp.obr", "http.obr",
  "httpreq.obr", "tls.obr", "https.obr", "dhcp.obr", "dns.obr",
]) {
  assert.ok(!binSourceNames.includes(forbidden), `bin/curl must not statically link ${forbidden}`);
}

const wrapperText = fs.readFileSync(wrapperSource, "utf8");
assert.match(wrapperText, /^#DYN$/m, "Resource/Bin/curl.obr must use #DYN");
assert.match(wrapperText, /^import\s+curl\s*;$/m, "Resource/Bin/curl.obr must import curl");
assert.ok(!/\bnetlib::/.test(wrapperText), "bin/curl wrapper must not call netlib directly");

fs.mkdirSync(path.join(repo, ".tmp-cx"), { recursive: true });
const work = fs.mkdtempSync(path.join(repo, ".tmp-cx", "curl-dyn-"));

function runCompiler(args, label) {
  const result = spawnSync(obrc, args, { cwd: repo, encoding: "utf8", windowsHide: true });
  assert.equal(
    result.status,
    0,
    `${label} compile failed\n${result.stdout ?? ""}${result.stderr ?? ""}`,
  );
  return result;
}

const OLD_NETLIB_EXPORTS = [
  "netlib_reset", "netlib_start", "netlib_startFile", "netlib_useRadio", "netlib_snapshot",
  "netlib_resolve", "netlib_pingOpen", "netlib_pingSend", "netlib_pingPoll", "netlib_pingStats",
  "netlib_tcpConnect", "netlib_tcpSend", "netlib_tcpRecv", "netlib_udpSend", "netlib_udpRecv",
  "netlib_httpRequest", "netlib_httpsRequest", "netlib_httpOpen", "netlib_httpsOpen",
  "netlib_httpRead", "netlib_httpsRead", "netlib_httpClose", "netlib_httpsClose",
];
const NEW_NETLIB_EXPORTS = [
  "netlib_apiVersion", "netlib_setOption", "netlib_setTextOption",
  "netlib_httpOpenEx", "netlib_httpOpenUpload", "netlib_httpWrite", "netlib_httpFinish",
  "netlib_httpStatus", "netlib_httpHeaderCount", "netlib_httpHeaderName",
  "netlib_httpHeaderValue", "netlib_httpHeaderGet", "netlib_httpAbort",
];

try {
  /* 1. lib/netlib.zdll: shared, zero imports, legacy + v2 exports */
  const netlibOut = path.join(work, "netlib.zdll");
  runCompiler([...netlibTarget.sources, "--legacy", ...netlibTarget.flags, "-o", netlibOut], "lib/netlib");
  const netlibImage = parseImage(fs.readFileSync(netlibOut));
  assert.equal(netlibImage.format, "ZPB1");
  assert.equal(netlibImage.version, 3);
  assert.equal(netlibImage.kind, 2, "netlib.zdll must be shared kind=2");
  assert.equal(netlibImage.imports.length, 0, "netlib.zdll must have zero dynamic imports");
  const netlibExports = netlibImage.symbols.map((symbol) => symbol.name);
  assert.ok(netlibExports.every((name) => name.startsWith("netlib_")), "netlib exports must be netlib_*");
  assert.ok(netlibExports.length >= 39 + NEW_NETLIB_EXPORTS.length - 0, `netlib export count ${netlibExports.length} too small`);
  for (const name of [...OLD_NETLIB_EXPORTS, ...NEW_NETLIB_EXPORTS]) {
    assert.ok(netlibExports.includes(name), `netlib.zdll missing export ${name}`);
  }
  const netlibMetaPath = `${netlibOut}.obrmeta`;
  assert.ok(fs.existsSync(netlibMetaPath), "netlib.zdll.obrmeta must be emitted");
  assert.equal(
    fs.readFileSync(netlibMetaPath, "utf8"),
    "obr-module-meta 1\nmodule netlib\nversion 0.0.0\nabi 1\n",
    "netlib.zdll .obrmeta contract",
  );

  /* 2. lib/curl.zdll: shared, only curl_* exports, dynamic netlib imports */
  const curlOut = path.join(work, "curl.zdll");
  runCompiler([...curlTarget.sources, "--legacy", ...curlTarget.flags, "-o", curlOut], "lib/curl");
  const curlImage = parseImage(fs.readFileSync(curlOut));
  assert.equal(curlImage.format, "ZPB1");
  assert.equal(curlImage.version, 3);
  assert.equal(curlImage.kind, 2, "curl.zdll must be shared kind=2");
  const curlExports = curlImage.symbols.map((symbol) => symbol.name);
  assert.ok(curlExports.length >= 1, "curl.zdll must export at least curl_run");
  assert.ok(curlExports.every((name) => name.startsWith("curl_")), `curl.zdll exports must all be curl_*: ${JSON.stringify(curlExports)}`);
  assert.ok(curlExports.includes("curl_run"), `curl.zdll must export curl_run, got ${JSON.stringify(curlExports)}`);
  const curlModules = [...new Set(curlImage.imports.map((entry) => entry.module))];
  assert.ok(curlModules.includes("netlib"), `curl.zdll must dynamically import netlib, got ${JSON.stringify(curlModules)}`);
  const netlibExportSet = new Set(netlibExports);
  for (const entry of curlImage.imports) {
    if (entry.module === "netlib") {
      assert.ok(netlibExportSet.has(entry.name), `curl.zdll imports ${entry.name}, not exported by netlib.zdll`);
    }
    assert.ok(!entry.module.startsWith("nic"), `curl.zdll must not import raw nic module ${entry.module}`);
  }
  const curlMetaPath = `${curlOut}.obrmeta`;
  assert.ok(fs.existsSync(curlMetaPath), "curl.zdll.obrmeta must be emitted");
  const curlMeta = fs.readFileSync(curlMetaPath, "utf8");
  assert.match(curlMeta, /^obr-module-meta 1\nmodule curl\nversion [0-9.]+\nabi 1\n$/, "curl.zdll .obrmeta contract");

  /* 3. bin/curl: PIE with only curl dynamic imports */
  const binOut = path.join(work, "curl.bin");
  runCompiler([...binTarget.sources, "--legacy", ...binTarget.flags, "-o", binOut], "bin/curl");
  const binImage = parseImage(fs.readFileSync(binOut));
  assert.equal(binImage.format, "ZPB1");
  assert.equal(binImage.version, 3);
  assert.equal(binImage.kind, 1, "bin/curl must be a PIE executable (kind=1)");
  const binModules = [...new Set(binImage.imports.map((entry) => entry.module))];
  assert.deepEqual(binModules, ["curl"], `bin/curl dependency closure must be only curl, got ${JSON.stringify(binModules)}`);
  const curlExportSet = new Set(curlExports);
  for (const entry of binImage.imports) {
    assert.ok(entry.name.startsWith("curl_"), `bin/curl imports unexpected symbol ${entry.name}`);
    assert.ok(curlExportSet.has(entry.name), `bin/curl imports ${entry.name}, not exported by curl.zdll`);
  }

  /* 4. Fixed pre-existing caller binary: old netlib API only, imports still resolved by new lib.
        We also compare against the committed Root/lib/netlib.zdll when present to prove the
        new zdll is a superset of the previously shipped export list. */
  const legacyProbeSource = `#VERSION 2
#DYN
import netlib;

deRfun main(): int {
  NetState st;
  PingOptions opt;
  PingReply reply;
  PingStats stats;
  HttpResult result;
  long value = 0L;
  long count = 0L;
  netlib::reset();
  count = netlib::start(1000L);
  count = netlib::startFile("/etc/network.conf", 1000L);
  count = netlib::snapshot(&st);
  count = netlib::parseIp("10.0.0.2", &value);
  count = netlib::resolve("peer.test", 500L, &value);
  count = netlib::header("X-Test", "netlib");
  count = netlib::clearHeaders();
  count = netlib::pingDefaults(&opt);
  count = netlib::pingOpen("peer.test", &opt, "", &value);
  count = netlib::pingSend(1L);
  count = netlib::pingPoll(1L, 10L, &reply);
  count = netlib::pingStats(1L, &stats);
  count = netlib::pingClose(1L);
  count = netlib::tcpConnect("peer.test", 80L, 500L);
  count = netlib::tcpSend(1L, 0L, 1L, 500L);
  count = netlib::tcpRecv(1L, 0L, 1L, 500L);
  count = netlib::tcpClose(1L);
  count = netlib::udpSend("peer.test", 9000L, 7L, 0L, 0L, 500L);
  count = netlib::udpRecv(9000L, 0L, 1L, 500L, &value, &value);
  count = netlib::httpRequest("GET", "http://peer.test/", "", "", 0L, 0L, 0L, 0L, 500L, &result);
  count = netlib::httpsRequest("GET", "https://peer.test/", "", "", 0L, 0L, 0L, 0L, 500L, &result);
  count = netlib::httpOpen("GET", "http://peer.test/", "", "", 0L, 0L, 500L, &result);
  count = netlib::httpsOpen("GET", "https://peer.test/", "", "", 0L, 0L, 500L, &result);
  count = netlib::httpRead(1L, 0L, 1L, 500L);
  count = netlib::httpsRead(1L, 0L, 1L, 500L);
  count = netlib::httpClose(1L);
  count = netlib::httpsClose(1L);
  return (int)(count - count);
}
`;
  const legacyProbePath = path.join(work, "legacy-netlib-probe.obr");
  fs.writeFileSync(legacyProbePath, legacyProbeSource, "utf8");
  const legacyProbeOut = path.join(work, "legacy-netlib-probe");
  runCompiler(
    [legacyProbePath, "--legacy", "-pie", "-slot", "0", ...includeDirs.flatMap((dir) => ["-I", dir]), "-o", legacyProbeOut],
    "legacy-netlib caller probe",
  );
  const legacyBytes = fs.readFileSync(legacyProbeOut);
  const legacyImage = parseImage(legacyBytes);
  assert.equal(legacyImage.kind, 1);
  const legacyModules = [...new Set(legacyImage.imports.map((entry) => entry.module))];
  assert.deepEqual(legacyModules, ["netlib"], "legacy probe must only import netlib");
  assert.ok(legacyImage.imports.length > 0, "legacy probe must have dynamic imports");
  for (const entry of legacyImage.imports) {
    assert.ok(netlibExportSet.has(entry.name), `new netlib.zdll no longer exports ${entry.name} needed by fixed legacy binary`);
  }
  const shippedPath = path.join(repo, "ZerOS-PRO/Hardware/Nas/Root/lib/netlib.zdll");
  if (fs.existsSync(shippedPath)) {
    try {
      const shipped = parseImage(fs.readFileSync(shippedPath));
      for (const symbol of shipped.symbols) {
        if (symbol.name.startsWith("netlib_")) {
          assert.ok(netlibExportSet.has(symbol.name), `new netlib.zdll dropped shipped export ${symbol.name}`);
        }
      }
      assert.ok(shipped.symbols.length > 0, "shipped netlib.zdll parsed");
    } catch (error) {
      assert.fail(`existing Root/lib/netlib.zdll is not parseable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  console.log(
    `curl-dyn ok: lib/netlib (${netlibExports.length} exports, 0 imports, x509), `
    + `lib/curl (${curlExports.length} exports, modules=${JSON.stringify(curlModules)}), `
    + `bin/curl (PIE, imports=${binImage.imports.length} curl symbols), fixed legacy caller (${legacyImage.imports.length} imports) resolves`,
  );
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
