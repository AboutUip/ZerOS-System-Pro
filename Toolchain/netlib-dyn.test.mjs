/**
 * netlib 静态/动态链接契约回归：
 * - Plan 目标 `lib/netlib` 存在，源只包含高层库及内部显式依赖；
 * - 编出的 /lib/netlib.zdll 是 ZPB1 v3 kind=2，只导出 netlib_*，零导入；
 * - `.obrmeta` 名/版本/ABI 正确，供动态装载器预检；
 * - `#DYN import netlib;` 调用者只产生 module=netlib 的导入，符号全部来自
 *   该库导出，且不把 nic/net/tcp 等底层模块拖进依赖闭包。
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

/* Shared-library images may carry zero-addend data relocations; only the link
   directory shape is needed here. */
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
assert.ok(fs.existsSync(obrc), `obrc is missing at ${obrc}`);
const nicDir = path.join(repo, "Driver/Nic");
const includeDirs = [
  nicDir,
  path.join(repo, "ZerOS-PRO/Hardware/Memory"),
  path.join(repo, "ZerOS-PRO/Hardware/Motherboard"),
  path.join(repo, "Compiler/ObrCompiler/lib"),
];

const target = guestTargets(repo).find((entry) => entry.id === "lib/netlib");
assert.ok(target !== undefined, "Plan.mjs must declare lib/netlib");
assert.ok(target.linkFlags.includes("-shared"), "lib/netlib must be a shared library target");
assert.equal(target.output, path.join(repo, "ZerOS-PRO/Hardware/Nas/Root/lib/netlib"));
const sourceNames = target.sources.map((file) => path.basename(file));
for (const required of ["netlib.obr", "net.obr", "niclocal.obr", "dhcp.obr", "dns.obr", "tcp.obr", "http.obr", "httpreq.obr", "tls.obr", "https.obr", "proc.obr"]) {
  assert.ok(sourceNames.includes(required), `lib/netlib must include ${required}`);
}
for (const forbidden of ["niclib.obr", "wifi.obr", "wifi.mr", "sse.obr", "mcp.obr"]) {
  assert.ok(!sourceNames.includes(forbidden), `lib/netlib must not include ${forbidden}`);
}
assert.ok(!target.sources.some((file) => file.includes(`${path.sep}wifi.`)), "lib/netlib must not depend on wifi sources");

fs.mkdirSync(path.join(repo, ".tmp-cx"), { recursive: true });
const work = fs.mkdtempSync(path.join(repo, ".tmp-cx", "netlib-dyn-"));

function runCompiler(args, label) {
  const result = spawnSync(obrc, args, { cwd: repo, encoding: "utf8", windowsHide: true });
  assert.equal(
    result.status,
    0,
    `${label} compile failed\n${result.stdout ?? ""}${result.stderr ?? ""}`,
  );
  return result;
}

try {
  const library = path.join(work, "netlib.zdll");
  runCompiler(
    [
      ...target.sources,
      "--legacy",
      ...target.flags,
      "-o",
      library,
    ],
    "lib/netlib",
  );

  const libraryBytes = fs.readFileSync(library);
  const image = parseImage(libraryBytes);
  assert.equal(image.format, "ZPB1");
  assert.equal(image.version, 3);
  assert.equal(image.kind, 2, "netlib.zdll must be a shared library (kind=2)");
  assert.equal(image.imports.length, 0, "netlib.zdll must bundle all sources with zero dynamic imports");

  const exports = image.symbols.map((symbol) => symbol.name);
  assert.equal(exports.length, 54, `netlib export count changed: ${exports.length}`);
  assert.ok(exports.every((name) => name.startsWith("netlib_")), "netlib.zdll exports must all be netlib_*");
  for (const required of [
    "netlib_reset", "netlib_start", "netlib_startFile", "netlib_useRadio", "netlib_snapshot",
    "netlib_resolve", "netlib_pingOpen", "netlib_pingSend", "netlib_pingPoll", "netlib_pingStats",
    "netlib_tcpConnect", "netlib_tcpSend", "netlib_tcpRecv", "netlib_udpSend", "netlib_udpRecv",
    "netlib_httpRequest", "netlib_httpsRequest", "netlib_httpOpen", "netlib_httpsOpen",
    "netlib_httpRead", "netlib_httpsRead", "netlib_httpClose", "netlib_httpsClose",
    "netlib_apiVersion", "netlib_setOption", "netlib_setTextOption",
    "netlib_httpOpenEx", "netlib_httpOpenUpload", "netlib_httpWrite",
    "netlib_httpFinish", "netlib_httpStatus", "netlib_httpHeaderCount",
    "netlib_httpHeaderName", "netlib_httpHeaderValue", "netlib_httpHeaderGet",
    "netlib_httpAbort", "netlib_httpPreconnect", "netlib_httpReused",
  ]) {
    assert.ok(exports.includes(required), `missing netlib export ${required}`);
  }
  for (const forbidden of ["nic_probe", "nic_send", "nic_configure", "net_load", "tcp_connect", "https_open"]) {
    assert.ok(!exports.includes(forbidden), `netlib.zdll must not expose ${forbidden}`);
  }

  const metaPath = `${library}.obrmeta`;
  assert.ok(fs.existsSync(metaPath), "netlib.zdll.obrmeta must be emitted");
  assert.equal(
    fs.readFileSync(metaPath, "utf8"),
    "obr-module-meta 1\nmodule netlib\nversion 0.0.0\nabi 1\n",
    "netlib.zdll .obrmeta contract",
  );

  const probeSource = `#VERSION 2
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
  count = netlib::useStatic(0L, 1L, 101L, 24L, 102L, 0L);
  count = netlib::useVirtualNamed("lab", 1L, 101L, 24L, 102L, 0L);
  count = netlib::useUdp(101L, 9000L, 1L, 101L, 24L, 102L, 0L);
  count = netlib::useDhcp(0L, 1L, 1000L);
  count = netlib::useDhcpNamed("lab", 1L, 1000L);
  count = netlib::useRadio(1000L);
  count = netlib::snapshot(&st);
  count = netlib::parseIp("10.0.0.2", &value);
  count = netlib::resolve("peer.test", 500L, &value);
  count = netlib::header("X-Test", "netlib");
  count = netlib::clearHeaders();
  count = netlib::pingDefaults(&opt);
  count = netlib::pingOpen("peer.test", &opt, "", &value);
  count = netlib::pingOpenIp(101L, &opt, "");
  count = netlib::pingSend(1L);
  count = netlib::pingPoll(1L, 10L, &reply);
  count = netlib::pingOutstanding(1L);
  count = netlib::pingOldestSeq(1L);
  count = netlib::pingStats(1L, &stats);
  count = netlib::pingClose(1L);
  count = netlib::tcpConnect("peer.test", 80L, 500L);
  count = netlib::tcpConnectIp(101L, 80L, 500L);
  count = netlib::tcpSend(1L, 0L, 1L, 500L);
  count = netlib::tcpRecv(1L, 0L, 1L, 500L);
  count = netlib::tcpClose(1L);
  count = netlib::tcpCloseTimeout(1L, 0L);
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
  const probePath = path.join(work, "netlib-probe.obr");
  fs.writeFileSync(probePath, probeSource, "utf8");
  const probeOutput = path.join(work, "netlib-probe");
  runCompiler(
    [
      probePath,
      "--legacy",
      "-pie",
      "-slot",
      "0",
      ...includeDirs.flatMap((dir) => ["-I", dir]),
      "-o",
      probeOutput,
    ],
    "#DYN import netlib probe",
  );

  const probe = parseImage(fs.readFileSync(probeOutput));
  assert.equal(probe.format, "ZPB1");
  assert.equal(probe.version, 3);
  assert.equal(probe.kind, 1);
  assert.ok(probe.imports.length > 0, "probe must have dynamic imports");
  const modules = [...new Set(probe.imports.map((entry) => entry.module))];
  assert.deepEqual(modules, ["netlib"], `probe dependency closure must be only netlib, got ${JSON.stringify(modules)}`);
  const exportSet = new Set(exports);
  for (const entry of probe.imports) {
    assert.ok(entry.name.startsWith("netlib_"), `unexpected imported symbol ${entry.name}`);
    assert.ok(exportSet.has(entry.name), `probe imports ${entry.name}, not exported by netlib.zdll`);
  }
  assert.ok(probe.imports.some((entry) => entry.name === "netlib_pingPoll"), "probe must bind pingPoll dynamic symbol");
  assert.ok(probe.imports.some((entry) => entry.name === "netlib_httpsRequest"), "probe must bind httpsRequest dynamic symbol");

  console.log(`netlib-dyn ok: lib/netlib target, ZPB1 v3 kind=2, ${exports.length} netlib_* exports, 0 imports, .obrmeta, #DYN closure=[netlib] (${probe.imports.length} symbols)`);
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
