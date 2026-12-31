/**
 * Phase 3 ping 构建与动态依赖契约回归：
 * - Plan 的 bin/ping 只静态带 ping 必需的库，不再把 net.obr/niclib.obr 拖进来；
 *   ip/arp/netecho 仍保留旧 net/niclib 静态依赖；
 * - ping.obr 使用 #DYN import netlib，不 import net、不碰 net::/nic:: 原始接口；
 * - 按 Plan 源/flags 真编译 ping（legacy），ZPB1 v3 kind=1 的依赖闭包只有 netlib，
 *   导入的符号全是 netlib.zdll 导出的 netlib_*；
 * - /lib/netlib.zdll 仍为 ZPB1 v3 kind=2，54 个 netlib_* 导出、0 动态导入，.obrmeta 正确。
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

const targets = guestTargets(repo);
const ping = targets.find((entry) => entry.id === "bin/ping");
assert.ok(ping !== undefined, "Plan.mjs must declare bin/ping");
assert.equal(ping.output, path.join(repo, "ZerOS-PRO/Hardware/Nas/Root/bin/ping"));
const pingSourceFiles = ping.sources.map((file) => path.basename(file));
assert.ok(pingSourceFiles.includes("ping.obr"), "bin/ping source includes ping.obr");
assert.ok(pingSourceFiles.includes("proc.obr"), "bin/ping source includes proc.obr");
assert.ok(pingSourceFiles.includes("text.obr"), "bin/ping source includes text.obr");
assert.ok(pingSourceFiles.includes("print.obr"), "bin/ping source includes print.obr");
assert.ok(pingSourceFiles.includes("exit.obr"), "bin/ping source includes exit.obr");
for (const forbidden of ["net.obr", "niclib.obr", "tcp.obr", "http.obr", "tls.obr", "https.obr", "dhcp.obr", "dns.obr"]) {
  assert.ok(!pingSourceFiles.includes(forbidden), `bin/ping must not statically link ${forbidden}`);
}
for (const id of ["bin/ip", "bin/arp", "app/netecho"]) {
  const target = targets.find((entry) => entry.id === id);
  assert.ok(target !== undefined, `Plan target ${id} exists`);
  const names = target.sources.map((file) => path.basename(file));
  assert.ok(names.includes("net.obr") && names.includes("niclib.obr"), `${id} keeps static net.obr + niclib.obr`);
}
const netlibTarget = targets.find((entry) => entry.id === "lib/netlib");
assert.ok(netlibTarget !== undefined && netlibTarget.linkFlags.includes("-shared"));
assert.equal(netlibTarget.output, path.join(repo, "ZerOS-PRO/Hardware/Nas/Root/lib/netlib"));
const netlibSources = netlibTarget.sources.map((file) => path.basename(file));
for (const required of ["netlib.obr", "net.obr", "niclocal.obr", "dhcp.obr", "dns.obr", "tcp.obr", "http.obr", "httpreq.obr", "tls.obr", "https.obr", "proc.obr"]) {
  assert.ok(netlibSources.includes(required), `lib/netlib includes ${required}`);
}

const pingSource = fs.readFileSync(path.join(repo, "ZerOS-PRO/Resource/Bin/ping.obr"), "utf8");
assert.match(pingSource, /^#DYN$/m, "ping.obr uses #DYN");
assert.match(pingSource, /^import netlib;$/m, "ping.obr imports netlib");
assert.ok(!/^import net;$/m.test(pingSource), "ping.obr must not import static net");
assert.ok(!/\bnet::/.test(pingSource), "ping.obr must not call net::*");
assert.ok(!/\bnic::/.test(pingSource), "ping.obr must not call nic::*");
assert.ok(!pingSource.includes("wireText"), "ping.obr must not touch wireText");
assert.ok(!pingSource.includes("nic::send") && !pingSource.includes("nic::recv"), "ping.obr must not queue raw frames");

fs.mkdirSync(path.join(repo, ".tmp-cx"), { recursive: true });
const work = fs.mkdtempSync(path.join(repo, ".tmp-cx", "ping-dyn-"));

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
  runCompiler([...netlibTarget.sources, "--legacy", ...netlibTarget.flags, "-o", library], "lib/netlib");
  const libraryImage = parseImage(fs.readFileSync(library));
  assert.equal(libraryImage.kind, 2, "netlib.zdll must be shared library kind=2");
  assert.equal(libraryImage.imports.length, 0, "netlib.zdll must have zero dynamic imports");
  const exports = libraryImage.exports.map((entry) => entry.name);
  assert.equal(exports.length, 54, `netlib export count ${exports.length}`);
  assert.ok(exports.every((name) => name.startsWith("netlib_")));
  assert.equal(
    fs.readFileSync(`${library}.obrmeta`, "utf8"),
    "obr-module-meta 1\nmodule netlib\nversion 0.0.0\nabi 1\n",
    "netlib.zdll .obrmeta contract",
  );

  const pingBinary = path.join(work, "ping");
  runCompiler([...ping.sources, "--legacy", ...ping.flags, "-o", pingBinary], "bin/ping");
  const pingImage = parseImage(fs.readFileSync(pingBinary));
  assert.equal(pingImage.format, "ZPB1");
  assert.equal(pingImage.version, 3);
  assert.equal(pingImage.kind, 1, "plan-built ping must be PIE executable kind=1");
  assert.ok(pingImage.imports.length > 0, "ping must dynamically import netlib symbols");
  const modules = [...new Set(pingImage.imports.map((entry) => entry.module))];
  assert.deepEqual(modules, ["netlib"], `ping #DYN closure must be only netlib, got ${JSON.stringify(modules)}`);
  const exportSet = new Set(exports);
  for (const entry of pingImage.imports) {
    assert.ok(entry.name.startsWith("netlib_"), `unexpected ping import ${entry.name}`);
    assert.ok(exportSet.has(entry.name), `ping imports ${entry.name}, not exported by netlib.zdll`);
  }
  const importedNames = new Set(pingImage.imports.map((entry) => entry.name));
  for (const required of [
    "netlib_start", "netlib_snapshot", "netlib_pingDefaults", "netlib_pingOpen",
    "netlib_pingSend", "netlib_pingPoll", "netlib_pingOutstanding",
    "netlib_pingOldestSeq", "netlib_pingStats", "netlib_pingClose",
  ]) {
    assert.ok(importedNames.has(required), `ping must bind ${required}`);
  }
  for (const forbidden of ["netlib_tcpConnect", "netlib_httpsRequest", "net_load", "nic_probe", "tcp_connect"]) {
    assert.ok(!importedNames.has(forbidden), `ping must not import ${forbidden}`);
  }
  console.log(`ping-dyn ok: bin/ping Plan closure=[netlib] (${pingImage.imports.length} imports, ${importedNames.size} unique symbols); netlib 54 exports/0 imports; ip/arp/netecho keep static net`);
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
