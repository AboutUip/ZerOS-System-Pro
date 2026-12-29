/**
 * Real guest probe for safe binary xattr APIs (isolated NAS port 18779).
 * Requires the untracked dev/Debug/headless-boot support directory and build.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const suffix = process.platform === "win32" ? ".exe" : "";
const obrc = path.join(repo, "Compiler/ObrCompiler", `obrc${suffix}`);
const rootDir = path.join(repo, "ZerOS-PRO/Hardware/Nas/Root");
const rootBin = path.join(rootDir, "bin");
const rootTemp = path.join(rootDir, "temp");
const headless = path.join(repo, "dev/Debug/headless-boot");
const srcBuild = path.join(headless, "build");
const workerEntry = path.join(headless, "lib/worker-entry.mjs");
const work = fs.mkdtempSync(path.join(repo, "dev/tmp", "xattr-guest-"));
const createdRootFiles = [];
const nasPort = 18779;
const evidence = { ok: false, schema: "zeros.xattr-guest-probe/1", nasPort };
let server = null;
let session = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, label, timeout = 180000, interval = 500) {
  const started = Date.now();
  for (;;) {
    if (await predicate()) return;
    if (Date.now() - started > timeout) throw new Error(`timeout waiting ${label}`);
    await sleep(interval);
  }
}

const probeSource = `#VERSION 2
import obr.fs.attr;
import obr.mem.heap;
import obr.sys.print;
import obr.proc.proc;
import obr.proc.exit;

const string Target = "/temp/xattr-guest-target";

deRfun finish(long code): int {
  long home = obr::proc::home();
  if (code == 0L) { obr::print::text(home, "XATTR_GUEST_OK\\n"); }
  else { obr::print::text(home, "XATTR_GUEST_FAIL\\n"); }
  obr::print::flush(home);
  obr::exit::once(code);
  return 0;
}

deRfun main(): int {
  try {
    list[string] initial = obr::attr::names(Target);
    if (length(initial) != 0) { return finish(10); }

    array[long] empty = new array[long](0);
    obr::attr::setBytes(Target, "user.z_empty", empty, obr::attr::Create);
    array[long] emptyGot = obr::attr::getBytes(Target, "user.z_empty");
    if (length(emptyGot) != 0) { return finish(11); }

    array[long] binary = new array[long](5);
    binary[0] = 0L; binary[1] = 255L; binary[2] = 128L; binary[3] = 0L; binary[4] = 65L;
    obr::attr::setBytes(Target, "user.z_binary", binary, obr::attr::Create);
    array[long] binaryGot = obr::attr::getBytes(Target, "user.z_binary");
    if (length(binaryGot) != 5 || binaryGot[0] != 0L || binaryGot[1] != 255L
      || binaryGot[2] != 128L || binaryGot[3] != 0L || binaryGot[4] != 65L) { return finish(12); }

    array[long] big = new array[long](4096);
    int index = 0;
    while (index < 4096) { big[index] = (long)(index % 256); index = index + 1; }
    obr::attr::setBytes(Target, "user.z_big", big, obr::attr::Create);
    array[long] bigGot = obr::attr::getBytes(Target, "user.z_big");
    if (length(bigGot) != 4096) { return finish(13); }
    index = 0;
    while (index < 4096) {
      if (bigGot[index] != (long)(index % 256)) { return finish(14); }
      index = index + 1;
    }

    try {
      obr::attr::setBytes(Target, "user.z_binary", binary, obr::attr::Create);
      return finish(20);
    } catch (fail e) {
      if (e.code != -17L) { return finish(21); }
    }

    array[long] replacement = new array[long](3);
    replacement[0] = 9L; replacement[1] = 0L; replacement[2] = 254L;
    obr::attr::setBytes(Target, "user.z_binary", replacement, obr::attr::Replace);
    binaryGot = obr::attr::getBytes(Target, "user.z_binary");
    if (length(binaryGot) != 3 || binaryGot[0] != 9L || binaryGot[1] != 0L || binaryGot[2] != 254L) {
      return finish(22);
    }

    try {
      obr::attr::setBytes(Target, "user.z_absent", replacement, obr::attr::Replace);
      return finish(23);
    } catch (fail e) {
      if (e.code != -61L) { return finish(24); }
    }
    try {
      obr::attr::setBytes("/temp/xattr-no-such-file", "user.z_absent", replacement, obr::attr::Replace);
      return finish(25);
    } catch (fail e) {
      if (e.code != -61L) { return finish(26); }
    }
    try {
      array[long] absent = obr::attr::getBytes(Target, "user.z_absent");
      return finish(27);
    } catch (fail e) {
      if (e.code != -61L) { return finish(28); }
    }
    try {
      obr::attr::setBytes(Target, "user.z_binary", replacement, 3L);
      return finish(29);
    } catch (fail e) {
      if (e.code != -22L) { return finish(30); }
    }

    long raw = obr::mem::alloc(8L);
    if (raw == 0L) { return finish(31); }
    long got = 99L;
    try {
      obr::attr::getXattr(Target, "user.z_binary", raw, 1L, got);
      obr::mem::free(raw, 8L);
      return finish(32);
    } catch (fail e) {
      if (e.code != -34L) { obr::mem::free(raw, 8L); return finish(33); }
    }
    try {
      obr::attr::listXattr(Target, raw, 1L, got);
      obr::mem::free(raw, 8L);
      return finish(34);
    } catch (fail e) {
      if (e.code != -34L) { obr::mem::free(raw, 8L); return finish(35); }
    }
    if (obr::mem::free(raw, 8L) != 0L) { return finish(36); }

    list[string] names = obr::attr::names(Target);
    long foundEmpty = 0L; long foundBinary = 0L; long foundBig = 0L;
    int at = 0;
    while (at < length(names)) {
      if (names[at] == "user.z_empty") { foundEmpty = 1L; }
      if (names[at] == "user.z_binary") { foundBinary = 1L; }
      if (names[at] == "user.z_big") { foundBig = 1L; }
      at = at + 1;
    }
    if (foundEmpty != 1L || foundBinary != 1L || foundBig != 1L) { return finish(40); }

    obr::attr::removeXattr(Target, "user.z_binary");
    try {
      binaryGot = obr::attr::getBytes(Target, "user.z_binary");
      return finish(41);
    } catch (fail e) {
      if (e.code != -61L) { return finish(42); }
    }
    try {
      obr::attr::removeXattr(Target, "user.z_binary");
      return finish(43);
    } catch (fail e) {
      if (e.code != -61L) { return finish(44); }
    }
    obr::attr::removeXattr(Target, "user.z_empty");
    obr::attr::removeXattr(Target, "user.z_big");
    return finish(0);
  } catch (fail e) {
    return finish(100);
  }
}
`;

try {
  assert.ok(fs.existsSync(path.join(srcBuild, "Machine.mjs")), `missing headless build: ${srcBuild}`);
  assert.ok(fs.existsSync(workerEntry), `missing headless worker entry: ${workerEntry}`);
  fs.mkdirSync(rootBin, { recursive: true });
  fs.mkdirSync(rootTemp, { recursive: true });
  const probeFile = path.join(work, "xattr-guest.obr");
  const probeBinary = path.join(rootBin, "xattrguest");
  const targetFile = path.join(rootTemp, "xattr-guest-target");
  fs.writeFileSync(probeFile, probeSource, "utf8");
  fs.writeFileSync(targetFile, Buffer.alloc(0));
  createdRootFiles.push(targetFile);
  const compiled = spawnSync(obrc, [
    probeFile, "--legacy",
    path.join(repo, "Compiler/ObrCompiler/lib/obr/sys/print.obr"),
    path.join(repo, "Compiler/ObrCompiler/lib/obr/proc/exit.obr"),
    "-I", path.join(repo, "Compiler/ObrCompiler/lib"),
    "-I", path.join(repo, "ZerOS-PRO/Hardware/Memory"),
    "-I", path.join(repo, "ZerOS-PRO/Hardware/Motherboard"),
    "-I", path.join(repo, "ZerOS-PRO/Kernel/Exec"),
    "-I", path.join(repo, "ZerOS-PRO/Kernel/Mm"),
    "-pie", "-slot", "0", "-o", probeBinary,
  ], { cwd: work, encoding: "utf8", windowsHide: true, timeout: 120000 });
  assert.equal(compiled.status, 0, `guest probe compile failed:\n${compiled.stdout}\n${compiled.stderr}`);
  createdRootFiles.push(probeBinary);

  const outBuild = path.join(work, "headless");
  fs.mkdirSync(outBuild, { recursive: true });
  for (const name of fs.readdirSync(srcBuild)) {
    const from = path.join(srcBuild, name);
    if (!fs.statSync(from).isFile()) continue;
    const to = path.join(outBuild, name);
    if (name.endsWith(".mjs")) {
      const text = fs.readFileSync(from, "utf8").split("ws://127.0.0.1:8765/fs").join(`ws://127.0.0.1:${nasPort}/fs`);
      fs.writeFileSync(to, text);
    } else {
      fs.copyFileSync(from, to);
    }
  }
  const manifestPath = path.join(outBuild, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  manifest.workerEntry = workerEntry;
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

  const serve = await import(pathToFileURL(path.join(repo, "ZerOS-PRO/Hardware/Nas/Server/serve.mjs")).href);
  const provision = await import(pathToFileURL(path.join(repo, "ZerOS-PRO/Hardware/Nas/Server/provision.mjs")).href);
  provision.seedDisplay();
  provision.seedDebug();
  const started = await serve.startServer(rootDir, nasPort);
  server = started.server;
  const machine = await import(pathToFileURL(path.join(outBuild, "Machine.mjs")).href);
  session = await machine.start({ width: 640, height: 480, hertz: 60, quietFrames: true });
  await waitFor(() => session.bootMarks().some((mark) => mark.Name === "prompt"), "shell prompt", 150000, 1000);
  await session.feed("xattrguest\n", 20);
  await waitFor(async () => /XATTR_GUEST_(?:OK|FAIL)/u.test((await session.readGridText()).text), "xattr guest result", 90000, 400);
  await sleep(400);
  const grid = (await session.readGridText()).text;
  evidence.grid = grid;
  assert.ok(grid.includes("XATTR_GUEST_OK"), "real guest xattr probe failed");
  evidence.ok = true;
  process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
} catch (error) {
  evidence.error = error instanceof Error ? `${error.stack ?? error.message}` : String(error);
  try { evidence.grid = (await session?.readGridText?.())?.text ?? null; } catch { /* no guest grid */ }
  process.stderr.write(`${evidence.error}\n`);
  process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
  process.exitCode = 1;
} finally {
  try { session?.stop?.(); } catch { /* already stopped */ }
  try { server?.close?.(); } catch { /* already closed */ }
  for (const file of createdRootFiles) {
    try { fs.rmSync(file, { force: true }); } catch { /* best effort */ }
  }
  try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* best effort */ }
  await sleep(300);
  process.exit(process.exitCode ?? 0);
}
