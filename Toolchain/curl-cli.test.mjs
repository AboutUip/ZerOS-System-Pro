/**
 * curl 库与 /bin/curl 薄命令的静态/编译契约测试：
 * - Driver/Curl/curl.obr 以 --legacy -shared -slot 0 编成 ZPB1 kind=2；
 *   导出只有 curl_*；动态导入模块只有 netlib（且绑定冻结 v2 API）；
 * - ZerOS-PRO/Resource/Bin/curl.obr 以 --legacy -pie -slot 0 编成 kind=1；
 *   动态导入只有 curl、只调用 curl::run；
 * - 源码只用高层 netlib API，不 import net/nic/tcp/http/tls/x509 等底层模块，
 *   不在动态库里使用 const string（-shared 不支持）。
 * 不访问网络；运行时端到端由 curl-e2e/netlib 合并后的测试覆盖。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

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
  const exports = [];
  const seen = new Set();
  for (let index = 0; index < exportCount; index += 1) {
    const parsed = readName(bytes, cursor);
    cursor = parsed.next;
    const site = bytes.readUInt32LE(cursor);
    cursor += 4;
    assert.ok(site < steps, `export ${parsed.name} site out of range`);
    assert.ok(!seen.has(parsed.name), `duplicate export ${parsed.name}`);
    seen.add(parsed.name);
    exports.push({ name: parsed.name, site });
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
  return { format: "ZPB1", version, kind, steps, exports, imports };
}

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const suffix = process.platform === "win32" ? ".exe" : "";
const obrc = process.env.OBRC ?? path.join(repo, "Compiler/ObrCompiler", `obrc${suffix}`);
assert.ok(fs.existsSync(obrc), `obrc is missing at ${obrc}`);
const libObr = path.join(repo, "Compiler/ObrCompiler/lib/obr");
const includeDirs = [
  path.join(repo, "Driver/Curl"),
  path.join(repo, "Driver/Nic"),
  path.join(repo, "ZerOS-PRO/Hardware/Memory"),
  path.join(repo, "ZerOS-PRO/Hardware/Motherboard"),
  path.join(repo, "Compiler/ObrCompiler/lib"),
];
const includes = includeDirs.flatMap((dir) => ["-I", dir]);
const curlSource = fs.readFileSync(path.join(repo, "Driver/Curl/curl.obr"), "utf8");
const curlHeader = fs.readFileSync(path.join(repo, "Driver/Curl/curl.mr"), "utf8");
const cmdSource = fs.readFileSync(path.join(repo, "ZerOS-PRO/Resource/Bin/curl.obr"), "utf8");

/* 静态约束 */
assert.match(curlSource, /^#VERSION 2$/m);
assert.match(curlSource, /^#DYN$/m);
assert.match(curlSource, /^import netlib;$/m);
for (const forbidden of [
  /^import\s+(net|nic|tcp|http|https|tls|x509|dns|dhcp|httpreq|fetch|wifi)\s*;/mu,
  /\bnet::(load|send|recv|ready|configure)\b/u,
  /\bnic::/u,
  /\btcp::/u,
  /\btls::/u,
]) {
  assert.ok(!forbidden.test(curlSource), `curl.obr must only use netlib high-level API: ${forbidden}`);
}
assert.ok(!/^\s*const\s+string\s+/mu.test(curlSource), "dynamic library must not use const string");
assert.match(curlSource, /deRfun\s+curl::run\(\)\s*:\s*long/u);
assert.match(curlSource, /deRfun\s+curl::version\(\)\s*:\s*string/u);
assert.match(curlHeader, /namespace\s+curl/u);
assert.match(curlHeader, /deRfun\s+run\(\)\s*:\s*long\s*;/u);
assert.match(curlHeader, /deRfun\s+version\(\)\s*:\s*string\s*;/u);
assert.match(cmdSource, /^#VERSION 2$/m);
assert.match(cmdSource, /^#DYN$/m);
assert.match(cmdSource, /^import curl;$/m);
assert.match(cmdSource, /return\s+\(int\)curl::run\(\)\s*;/u);
assert.ok(!/curl::(version|parse|transfer)/u.test(cmdSource), "thin command only calls curl::run");

fs.mkdirSync(path.join(repo, ".tmp-cx"), { recursive: true });
const work = fs.mkdtempSync(path.join(repo, ".tmp-cx", "curl-cli-"));
function runCompiler(args, label) {
  const result = spawnSync(obrc, args, { cwd: repo, encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, `${label} compile failed\n${result.stdout ?? ""}${result.stderr ?? ""}`);
}

try {
  const libSources = [
    path.join(repo, "Driver/Curl/curl.obr"),
    path.join(libObr, "proc/proc.obr"),
    path.join(libObr, "text/text.obr"),
    path.join(libObr, "text/num.obr"),
  ];
  const library = path.join(work, "curl.zdll");
  runCompiler([...libSources, "--legacy", "-shared", "-slot", "0", ...includes, "-o", library], "lib/curl");
  const libImage = parseImage(fs.readFileSync(library));
  assert.equal(libImage.kind, 2, "curl.zdll must be shared library kind=2");
  const exports = libImage.exports.map((entry) => entry.name);
  assert.deepEqual([...exports].sort(), ["curl_run", "curl_version"], "curl.zdll exports only curl_*");
  assert.ok(exports.every((name) => name.startsWith("curl_")));
  const modules = [...new Set(libImage.imports.map((entry) => entry.module))];
  assert.deepEqual(modules, ["netlib"], `curl.zdll #DYN closure must be only netlib, got ${JSON.stringify(modules)}`);
  assert.ok(libImage.imports.every((entry) => entry.name.startsWith("netlib_")), "all imports are netlib_*");
  const imported = new Set(libImage.imports.map((entry) => entry.name));
  for (const required of [
    "netlib_start", "netlib_setOption", "netlib_setTextOption",
    "netlib_httpOpenEx", "netlib_httpOpenUpload", "netlib_httpWrite",
    "netlib_httpFinish", "netlib_httpRead", "netlib_httpHeaderCount",
    "netlib_httpHeaderName", "netlib_httpHeaderValue",
    "netlib_clearHeaders", "netlib_header", "netlib_httpClose", "netlib_httpAbort",
  ]) {
    assert.ok(imported.has(required), `curl.zdll must bind ${required}`);
  }
  for (const forbidden of ["netlib_tcpConnect", "netlib_httpsRequest", "netlib_httpRequest", "net_load", "nic_probe"]) {
    assert.ok(!imported.has(forbidden), `curl.zdll must not import ${forbidden}`);
  }

  const command = path.join(work, "curl");
  runCompiler([
    path.join(repo, "ZerOS-PRO/Resource/Bin/curl.obr"),
    "--legacy", "-pie", "-slot", "0", ...includes, "-o", command,
  ], "bin/curl");
  const cmdImage = parseImage(fs.readFileSync(command));
  assert.equal(cmdImage.kind, 1, "bin/curl must be PIE executable kind=1");
  assert.equal(cmdImage.exports.length, 0, "bin/curl exports nothing");
  assert.equal(cmdImage.imports.length, 1, "bin/curl imports only curl::run");
  assert.equal(cmdImage.imports[0].name, "curl_run");
  assert.equal(cmdImage.imports[0].module, "curl");
  console.log(
    `curl-cli ok: curl.zdll kind=2 exports=[${exports.join(",")}] imports=${libImage.imports.length} (only netlib); ` +
    `bin/curl kind=1 imports=[curl_run@curl]`,
  );
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
