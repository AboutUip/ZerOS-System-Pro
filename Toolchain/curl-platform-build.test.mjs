/**
 * Curl platform build/provision contract:
 * - Plan.mjs adds Driver/Nic/x509.obr to lib/netlib and declares lib/curl;
 * - Resource/Bin/curl only imports the curl dynamic library (no static net);
 * - build-guest legacy serial path carries the same x509/curl sources;
 * - the default CA bundle resource is installed/synced by provision.mjs
 *   without touching sibling user certificates.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { guestTargets, paths } from "./Build/Plan.mjs";
import { seedCaBundle } from "../ZerOS-PRO/Hardware/Nas/Server/provision.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");
const p = paths(repo);
const targets = guestTargets(repo);

const netlib = targets.find((target) => target.id === "lib/netlib");
assert.ok(netlib !== undefined, "lib/netlib target exists");
const netlibSources = netlib.sources.map((file) => path.basename(file));
assert.ok(netlibSources.includes("x509.obr"), "lib/netlib includes Driver/Nic/x509.obr");
assert.ok(netlibSources.includes("tls.obr") && netlibSources.includes("https.obr"), "lib/netlib keeps tls/https sources");
assert.ok(netlib.linkFlags.includes("-shared"), "lib/netlib is a shared library");

const curl = targets.find((target) => target.id === "lib/curl");
assert.ok(curl !== undefined, "lib/curl target exists");
assert.equal(curl.output, path.join(p.root, "lib", "curl"), "lib/curl output path");
assert.deepEqual(curl.linkFlags, ["-shared", "-slot", "0"], "lib/curl link flags");
const curlSources = curl.sources.map((file) => path.basename(file));
for (const required of ["curl.obr", "proc.obr", "text.obr", "num.obr"]) {
  assert.ok(curlSources.includes(required), `lib/curl includes ${required}`);
}
for (const absent of ["print.obr", "exit.obr", "netlib.obr", "tls.obr", "x509.obr"]) {
  assert.ok(!curlSources.includes(absent), `lib/curl must not statically link ${absent}`);
}
assert.equal(curl.sources[0], path.join(p.curl, "curl.obr"), "lib/curl starts with Driver/Curl/curl.obr");
for (const dir of [p.curl, p.nic, p.memory, p.board, p.lib]) {
  assert.ok(curl.includes.includes(dir), `lib/curl include dir ${dir}`);
}

const curlBinPath = path.join(p.product, "Resource", "Bin", "curl.obr");
if (fs.existsSync(curlBinPath)) {
  const binCurl = targets.find((target) => target.id === "bin/curl");
  assert.ok(binCurl !== undefined, "bin/curl target discovered from Resource/Bin");
  const binSources = binCurl.sources.map((file) => path.basename(file));
  assert.ok(binSources.includes("curl.obr"), "bin/curl keeps thin curl.obr source");
  assert.ok(binCurl.includes.includes(p.curl), "bin/curl can resolve Driver/Curl declarations");
  for (const forbidden of ["netlib.obr", "net.obr", "niclib.obr"]) {
    assert.ok(!binSources.includes(forbidden), `bin/curl must not statically link ${forbidden}`);
  }
  const text = read("ZerOS-PRO/Resource/Bin/curl.obr");
  assert.match(text, /^#DYN$/m, "Resource/Bin/curl.obr uses #DYN");
  assert.match(text, /\bimport\s+curl\s*;/u, "Resource/Bin/curl.obr imports curl module");
  assert.ok(!/\bimport\s+netlib\s*;/u.test(text), "Resource/Bin/curl.obr does not import netlib directly");
  assert.ok(!/\bimport\s+net\s*;/u.test(text), "Resource/Bin/curl.obr does not import static net");
}

const interactive = read("Toolchain/Build/Interactive.mjs");
assert.ok(interactive.includes('"curl"'), "Interactive dynamic module set includes curl");
assert.ok(interactive.includes('"lib/curl"'), "Interactive planned targets include lib/curl");
assert.ok(interactive.includes('path.join(p.curl, "curl.obr")'), "Interactive units resolves Driver/Curl/curl.obr");
assert.ok(interactive.includes("p.curl"), "Interactive include path includes Driver/Curl");

const buildGuest = read("ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs");
assert.ok(buildGuest.includes("path.resolve(nicDriver, \"x509.obr\")"), "legacy serial build includes x509.obr");
assert.ok(buildGuest.includes("path.resolve(curlDriver, \"curl.obr\")"), "legacy serial build compiles lib/curl");
assert.ok(buildGuest.includes("writeSharedModuleMeta"), "build-guest writes shared module .obrmeta on cache hits");

const defaultPlan = spawnSync(
  process.execPath,
  [path.join(repo, "ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs"), "--dry-run"],
  { cwd: repo, encoding: "utf8", windowsHide: true, timeout: 120000 },
);
assert.equal(defaultPlan.status, 0, defaultPlan.stderr || defaultPlan.stdout);
assert.match(defaultPlan.stdout, /^full: lib\/curl -> /m, "default guest plan builds lib/curl");
assert.match(defaultPlan.stdout, /^full: lib\/netlib -> /m, "default guest plan builds lib/netlib");

const caResource = path.join(p.product, "Resource", "Etc", "ssl", "ca-bundle.pem");
assert.ok(fs.existsSync(caResource), "CA bundle resource exists");
const caBytes = fs.readFileSync(caResource);
const caText = caBytes.toString("utf8");
assert.equal(caText.includes("\r"), false, "CA bundle uses LF line endings");
assert.ok(caText.startsWith("-----BEGIN CERTIFICATE-----\n"), "CA bundle starts with a PEM certificate");
assert.ok(caText.endsWith("-----END CERTIFICATE-----\n"), "CA bundle ends with newline after a certificate");
assert.ok((caText.match(/-----BEGIN CERTIFICATE-----/gu) ?? []).length > 50, "CA bundle contains the system root set");

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-ca-bundle-"));
try {
  const customDir = path.join(tempRoot, "etc", "ssl", "certs");
  fs.mkdirSync(customDir, { recursive: true });
  const customPath = path.join(customDir, "user-custom.pem");
  fs.writeFileSync(customPath, "user custom certificate\n", "utf8");
  seedCaBundle(tempRoot);
  const dest = path.join(customDir, "ca-bundle.pem");
  assert.deepEqual(fs.readFileSync(dest), caBytes, "seedCaBundle installs default CA bundle");
  fs.writeFileSync(dest, "stale system bundle\n", "utf8");
  seedCaBundle(tempRoot);
  assert.deepEqual(fs.readFileSync(dest), caBytes, "seedCaBundle refreshes changed default bundle");
  assert.equal(fs.readFileSync(customPath, "utf8"), "user custom certificate\n", "seedCaBundle preserves sibling user certs");
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}

console.log(
  "curl-platform-build: lib/netlib x509 + lib/curl Plan/Interactive/build-guest targets, thin bin/curl dependency, " +
    "CA bundle resource and provision sync ok",
);
