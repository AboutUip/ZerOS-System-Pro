/**
 * W39 guest ZBIN object/archive validation probe (isolated NAS port 18778).
 *
 * Builds a real ZBIN kind 4 object with zbin-tool, derives kind 5 archive
 * vectors (valid, duplicate/slash/NUL/invalid-UTF8 names, nested archive
 * member, truncated member, empty members), stages them in guest /temp and
 * executes a real OBR probe linked with Kernel/Exec/imagecheck.obr through the
 * built headless product machine.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const suffix = process.platform === "win32" ? ".exe" : "";
const obrc = path.join(repo, "Compiler/ObrCompiler", `obrc${suffix}`);
const zbinTool = path.join(repo, "Compiler/ObrCompiler", `zbin-tool${suffix}`);
const rootDir = path.join(repo, "ZEROS-PRO/Hardware/Nas/Root");
const rootTemp = path.join(rootDir, "temp");
const rootBin = path.join(rootDir, "bin");
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "w39-guest-probe-"));
const createdRootFiles = [];
const nasPort = 18778;
const evidence = { ok: false, schema: "zeros.w39.d1close-guest-probe/1", nasPort };

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}
function u64(value) {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(BigInt.asUintN(64, BigInt(value)), 0);
  return out;
}
function concat(...parts) {
  return Buffer.concat(parts.map((part) => Buffer.from(part)));
}
function alignUp(value, alignment) {
  const remainder = value % alignment;
  return remainder === 0 ? value : value + alignment - remainder;
}
function buildArchiveMembers(entries) {
  const parts = [];
  for (const entry of entries) {
    const nameBytes = Buffer.isBuffer(entry.name) ? entry.name : Buffer.from(entry.name, "utf8");
    const object = Buffer.from(entry.bytes);
    parts.push(u64(entry.nameLength ?? nameBytes.length), nameBytes, u64(entry.objectLength ?? object.length), object);
  }
  return concat(...parts);
}
function buildArchive(entries) {
  const members = buildArchiveMembers(entries);
  const header = Buffer.alloc(64);
  header.write("ZBIN", 0, "latin1");
  header.writeUInt16LE(1, 4);
  header.writeUInt16LE(5, 6);
  const metadataBytes = 64 + 48;
  const sectionOffset = alignUp(metadataBytes, 8);
  const total = sectionOffset + members.length;
  header.writeBigUInt64LE(BigInt(total), 8);
  header.writeBigUInt64LE(0n, 16);
  header.writeBigUInt64LE(64n, 24);
  header.writeBigUInt64LE(1n, 32);
  header.writeBigUInt64LE(0n, 40);
  header.writeBigUInt64LE(0n, 48);
  header.writeBigUInt64LE(0n, 56);
  const directory = Buffer.alloc(48);
  directory.writeBigUInt64LE(7n, 0);
  directory.writeBigUInt64LE(BigInt(sectionOffset), 8);
  directory.writeBigUInt64LE(BigInt(members.length), 16);
  directory.writeBigUInt64LE(BigInt(members.length), 24);
  directory.writeBigUInt64LE(8n, 32);
  directory.writeBigUInt64LE(1n, 40);
  return concat(header, directory, Buffer.alloc(sectionOffset - metadataBytes), members);
}
function runTool(tool, args) {
  const result = spawnSync(tool, args, { cwd: work, encoding: "utf8", windowsHide: true, timeout: 120000 });
  assert.equal(result.status, 0, `${path.basename(tool)} ${args.join(" ")} failed:\n${result.stdout}\n${result.stderr}`);
  return result;
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
async function waitFor(predicate, label, timeout = 180000, interval = 500) {
  const started = Date.now();
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() - started > timeout) throw new Error(`timeout waiting ${label}`);
    await sleep(interval);
  }
}

const probeSource = `#VERSION 2
import imagecheck;
import memory;
import obr.sys.print;
import obr.proc.proc;
import obr.proc.exit;

deRfun readFixture(long home, string path, long* outSize): long {
  long n = (long)length(path);
  memory::store64(n, home + 16384L);
  long index = 0L;
  while (index < n) {
    memory::storeOctet((long)path[index] & 255L, home + 16384L + 64L + index * 8L);
    index = index + 1L;
  }
  if (obr::proc::stat(home) != 0L) return 1L;
  long kind = obr::proc::slot(home, 128L);
  long size = obr::proc::slot(home, 192L);
  if (kind != 1L || size < 1L || size > 600000L) return 1L;
  if (obr::proc::open(home, 0L) != 0L) return 1L;
  long fd = obr::proc::slot(home, 192L);
  long buffer = obr::proc::bytes(home);
  if (obr::proc::readInto(home, fd, 0L, buffer, size) != 0L) {
    obr::proc::close(home, fd);
    return 1L;
  }
  long got = obr::proc::slot(home, 320L);
  obr::proc::close(home, fd);
  if (got != size) return 1L;
  *outSize = size;
  return 0L;
}

deRfun printCode(long home, string name, long value): void {
  obr::print::text(home, name);
  obr::print::text(home, "=");
  if (value == 0L) { obr::print::text(home, "0"); }
  else if (value == -7L) { obr::print::text(home, "-7"); }
  else if (value == -8L) { obr::print::text(home, "-8"); }
  else if (value == -38L) { obr::print::text(home, "-38"); }
  else { obr::print::text(home, "other"); }
  obr::print::text(home, "\\n");
}

deRfun checkFile(long home, long role, string name, string path): void {
  long size = 0L;
  if (readFixture(home, path, &size) != 0L) {
    printCode(home, name, -99L);
    obr::print::flush(home);
    return;
  }
  long buffer = obr::proc::bytes(home);
  printCode(home, name, imagecheckValidAt(buffer, size, role));
  obr::print::flush(home);
}

deRfun main(array[string] args): int {
  long home = obr::proc::home();
  printCode(home, "start", 0L);
  obr::print::flush(home);
  checkFile(home, ImagecheckRoleAny, "obj_any", "/temp/w39-object.zlo");
  checkFile(home, ImagecheckRoleExec, "obj_exec", "/temp/w39-object.zlo");
  checkFile(home, ImagecheckRoleAny, "arc_ok", "/temp/w39-archive.zla");
  checkFile(home, ImagecheckRoleExec, "arc_exec", "/temp/w39-archive.zla");
  checkFile(home, ImagecheckRoleAny, "arc_dup", "/temp/w39-archive-dup.zla");
  checkFile(home, ImagecheckRoleAny, "arc_slash", "/temp/w39-archive-slash.zla");
  checkFile(home, ImagecheckRoleAny, "arc_empty_name", "/temp/w39-archive-empty-name.zla");
  checkFile(home, ImagecheckRoleAny, "arc_nul", "/temp/w39-archive-nul.zla");
  checkFile(home, ImagecheckRoleAny, "arc_bad_utf8", "/temp/w39-archive-bad-utf8.zla");
  checkFile(home, ImagecheckRoleAny, "arc_nested", "/temp/w39-archive-nested.zla");
  checkFile(home, ImagecheckRoleAny, "arc_trunc", "/temp/w39-archive-trunc.zla");
  checkFile(home, ImagecheckRoleAny, "arc_empty", "/temp/w39-archive-empty.zla");
  obr::print::flush(home);
  obr::exit::once(0L);
  return 0;
}
`;

let session = null;
let server = null;
try {
  fs.writeFileSync(path.join(work, "obj.zasm"), [
    ".kind object",
    ".entry 0",
    ".stack 0",
    ".data 0102030405060708",
    ".datamem 8",
    ".export obj_code code 0 16",
    ".export obj_data data 0 8",
    "halt",
    "",
  ].join("\n"), "utf8");
  runTool(zbinTool, ["build", "obj.zasm", "--kind", "object", "-o", "obj.zlo", "--json"]);
  runTool(zbinTool, ["archive", "--member", "first.zlo=obj.zlo", "-o", "arc.zla", "--json"]);
  const object = fs.readFileSync(path.join(work, "obj.zlo"));
  const zbinToolArchive = fs.readFileSync(path.join(work, "arc.zla"));

  const archiveValid = buildArchive([
    { name: "first.zlo", bytes: object },
    { name: "second.zlo", bytes: object },
  ]);
  const archiveDup = buildArchive([
    { name: "dup.zlo", bytes: object },
    { name: "dup.zlo", bytes: object },
  ]);
  const archiveSlash = buildArchive([{ name: "bad/member.zlo", bytes: object }]);
  const archiveEmptyName = buildArchive([{ name: "", bytes: object }]);
  const archiveNul = buildArchive([{ name: Buffer.from([0x61, 0x00, 0x62]), bytes: object }]);
  const archiveBadUtf8 = buildArchive([{ name: Buffer.from([0x61, 0xff, 0x62]), bytes: object }]);
  const archiveNested = buildArchive([{ name: "nested.zla", bytes: archiveValid }]);
  const archiveTrunc = buildArchive([{ name: "trunc.zlo", bytes: object }]);
  archiveTrunc.writeBigUInt64LE(BigInt(object.length + 4), archiveTrunc.length - object.length - 8);
  const archiveEmpty = buildArchive([]);

  const fixtures = {
    "w39-object.zlo": object,
    "w39-archive.zla": archiveValid,
    "w39-archive-dup.zla": archiveDup,
    "w39-archive-slash.zla": archiveSlash,
    "w39-archive-empty-name.zla": archiveEmptyName,
    "w39-archive-nul.zla": archiveNul,
    "w39-archive-bad-utf8.zla": archiveBadUtf8,
    "w39-archive-nested.zla": archiveNested,
    "w39-archive-trunc.zla": archiveTrunc,
    "w39-archive-empty.zla": archiveEmpty,
    "w39-tool-archive.zla": zbinToolArchive,
  };
  fs.mkdirSync(rootTemp, { recursive: true });
  for (const [name, bytes] of Object.entries(fixtures)) {
    const target = path.join(rootTemp, name);
    fs.writeFileSync(target, bytes);
    createdRootFiles.push(target);
  }
  evidence.fixtures = Object.fromEntries(
    Object.entries(fixtures).map(([name, bytes]) => [name, { bytes: bytes.length, sha256: sha256(bytes) }]),
  );

  const probeFile = path.join(work, "w39probe.obr");
  fs.writeFileSync(probeFile, probeSource, "utf8");
  const probeBinary = path.join(rootBin, "w39probe");
  runTool(obrc, [
    probeFile,
    "--legacy",
    path.join(repo, "ZEROS-PRO/Kernel/Exec/imagecheck.obr"),
    path.join(repo, "Compiler/ObrCompiler/lib/obr/sys/print.obr"),
    path.join(repo, "Compiler/ObrCompiler/lib/obr/proc/proc.obr"),
    path.join(repo, "Compiler/ObrCompiler/lib/obr/proc/exit.obr"),
    "-I", path.join(repo, "ZEROS-PRO/Kernel/Exec"),
    "-I", path.join(repo, "ZEROS-PRO/Kernel/Mm"),
    "-I", path.join(repo, "ZEROS-PRO/Hardware/Memory"),
    "-I", path.join(repo, "ZEROS-PRO/Hardware/Motherboard"),
    "-I", path.join(repo, "Compiler/ObrCompiler/lib"),
    "-pie", "-slot", "0",
    "-o", probeBinary,
  ]);
  createdRootFiles.push(probeBinary);

  const srcBuild = path.join(repo, "dev/Debug/headless-boot/build");
  const outBuild = path.join(work, "headless");
  fs.mkdirSync(outBuild, { recursive: true });
  for (const name of fs.readdirSync(srcBuild)) {
    const from = path.join(srcBuild, name);
    if (!fs.statSync(from).isFile()) continue;
    const to = path.join(outBuild, name);
    if (name.endsWith(".mjs")) {
      const text = fs.readFileSync(from, "utf8").split("ws://127.0.0.1:8765/fs").join(`ws://127.0.0.1:${String(nasPort)}/fs`);
      fs.writeFileSync(to, text);
    } else {
      fs.copyFileSync(from, to);
    }
  }
  const manifestPath = path.join(outBuild, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  manifest.workerEntry = path.join(repo, "dev/Debug/headless-boot/lib/worker-entry.mjs");
  manifest.outputDir = outBuild;
  manifest.machine = path.join(outBuild, "Machine.mjs");
  for (const key of Object.keys(manifest.bundles)) {
    manifest.bundles[key] = path.join(outBuild, path.basename(manifest.bundles[key]));
  }
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  globalThis.__zerosHeadless = {
    workerEntry: manifest.workerEntry,
    readyKind: manifest.readyKind,
    faultKind: manifest.faultKind,
    bundles: manifest.bundles,
  };

  const serve = await import(pathToFileURL(path.join(repo, "ZEROS-PRO/Hardware/Nas/Server/serve.mjs")).href);
  const provision = await import(pathToFileURL(path.join(repo, "ZEROS-PRO/Hardware/Nas/Server/provision.mjs")).href);
  provision.seedDisplay();
  provision.seedDebug();
  const started = await serve.startServer(rootDir, nasPort);
  server = started.server;
  const machine = await import(pathToFileURL(path.join(outBuild, "Machine.mjs")).href);
  session = await machine.start({ width: 640, height: 480, hertz: 60, quietFrames: true });
  await waitFor(() => session.bootMarks().some((m) => m.Name === "prompt"), "shell prompt", 150000, 1000);
  await session.feed("w39probe\n", 20);
  await waitFor(async () => (await session.readGridText()).text.includes("arc_empty=-8"), "w39probe output", 60000, 400);
  await sleep(400);
  const grid = (await session.readGridText()).text;
  const expected = {
    obj_any: "0",
    obj_exec: "-8",
    arc_ok: "0",
    arc_exec: "-8",
    arc_dup: "-8",
    arc_slash: "-8",
    arc_empty_name: "-8",
    arc_nul: "-8",
    arc_bad_utf8: "-8",
    arc_nested: "-8",
    arc_trunc: "-8",
    arc_empty: "-8",
  };
  const parsed = {};
  for (const [key, want] of Object.entries(expected)) {
    const match = new RegExp(`^${key}=(.+)$`, "mu").exec(grid);
    const got = match?.[1] ?? "missing";
    parsed[key] = got;
    assert.equal(got, want, `guest imagecheck ${key} expected ${want}, got ${got}`);
  }
  evidence.imagecheck = parsed;
  evidence.grid = grid;
  evidence.ok = true;
  process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
} catch (error) {
  evidence.error = error instanceof Error ? `${error.stack ?? error.message}` : String(error);
  try { evidence.grid = (await session?.readGridText?.())?.text ?? null; } catch { /* ignore */ }
  process.stderr.write(`${evidence.error}\n`);
  process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
  process.exitCode = 1;
} finally {
  try { session?.stop?.(); } catch { /* closed */ }
  try { server?.close?.(); } catch { /* closed */ }
  for (const file of createdRootFiles) {
    try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
  }
  try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ }
  await sleep(300);
  process.exit(process.exitCode ?? 0);
}
