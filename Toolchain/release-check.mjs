/**
 * H1 release manifest/verifier.
 *
 * Usage:
 *   node Toolchain/release-check.mjs manifest <stageDir> [--version 1.0.0]
 *   node Toolchain/release-check.mjs verify <stageDir|zip>
 *
 * A manifest lists every payload file (size + SHA-256), every directory entry,
 * the tree/directory digests, protocol fingerprint and payload integrity
 * summary. No timestamp/host fields are included so two identical stages
 * produce the same manifest and tree digest.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isCliMain } from "./Build/CliMain.mjs";
import { computeProtocolFingerprint, copyReleaseSources, inspectReleaseGuest, ReleaseGuestImages, verifyReleaseIntegrity } from "./release-integrity.mjs";
import { inspectBootRomImages } from "../ZerOS-PRO/Hardware/Nas/Server/provision-images.mjs";
import { extractZip, readZipDirectory } from "./release-zip.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
export const ManifestName = "RELEASE-MANIFEST.json";
export const SumsName = "SHA256SUMS";
const Excluded = new Set([ManifestName, SumsName]);

function within(parent, child) {
  const relative = path.relative(parent, child);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
}

function isWorkingRoot(input) {
  const configured = process.env.ZEROS_GUEST_ROOT;
  const roots = [path.join(repo, "ZerOS-PRO/Hardware/Nas/Root"), ...(configured ? [path.resolve(configured)] : [])];
  return roots.some(root => within(root, input));
}

export const RequiredFiles = [
  "ZerOS-PRO/Hardware/Nas/Root/.zeros-meta.json",
  "ZerOS-PRO/Hardware/Nas/Root/etc/rc",
  "ZerOS-PRO/Hardware/Nas/Root/etc/init.conf",
  ...Object.values(ReleaseGuestImages).flat().map(name => `ZerOS-PRO/Hardware/Nas/Root/${name}`),
  "ZerOS-PRO/Hardware/Nas/Server/serve.mjs",
  "Toolchain/nas-kiosk.mjs",
  "Toolchain/nas-launch.mjs",
  "Toolchain/browser-executable.mjs",
  "Toolchain/release-check.mjs",
  "Toolchain/vite.config.ts",
  "Toolchain/node_modules/vite/bin/vite.js",
  "Toolchain/Dist/index.html",
  "Toolchain/Zap/Logo",
  "Toolchain/Zap/Bios",
  "Toolchain/Zap/Load",
  "Compiler/ObrCompiler/obrc.exe",
  "Compiler/ObrCompiler/obrld.exe",
  "Compiler/ObrCompiler/obrar.exe",
  "Compiler/ObrCompiler/libgcc_s_seh-1.dll",
  "Compiler/ObrCompiler/libstdc++-6.dll",
  "Compiler/ObrCompiler/libwinpthread-1.dll",
  "Compiler/ObrLanguageTools/package.json",
  "Documents/Protocol/protocols.json",
  "Documents/Protocol/Software/formats.json",
  "Documents/Skills/ObrLanguage/SKILL.md",
  "SDK/SDK-MANIFEST.json",
  "SDK/README.md",
  "SDK/examples/hello.obr",
  "SDK/bin/obrc.exe",
  "SDK/bin/obrld.exe",
  "SDK/bin/obrar.exe",
  "SDK/bin/libgcc_s_seh-1.dll",
  "SDK/bin/libstdc++-6.dll",
  "SDK/bin/libwinpthread-1.dll",
  "SDK/include/memory.mr",
  "SDK/include/board.mr",
  "SDK/include/gpu.mr",
  "Tools/node/node.exe",
  "Tools/nic/zeros-nic.exe",
  "VERSION",
  "Start-ZerOS.ps1",
  "Start-ZerOS.bat",
  "WINDOWS-README.md",
];

function runGit(args) {
  try {
    return execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch {
    return null;
  }
}

export function sha256File(file) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const read = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (read <= 0) break;
      hash.update(chunk.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function sha256Bytes(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function safeRelative(relative) {
  if (typeof relative !== "string" || relative.length === 0) return false;
  if (relative.includes("\\") || relative.startsWith("/") || relative.includes("\0")) return false;
  const parts = relative.split("/");
  return parts.every((part) => part.length > 0 && part !== "." && part !== "..");
}

function walkEntries(root) {
  const files = [];
  const directories = [];
  const links = [];
  if (!fs.lstatSync(root).isDirectory()) return { files, directories, links: ["release root"] };
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const relative = path.relative(root, full).replace(/\\/g, "/");
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink() || stat.isFile() && stat.nlink !== 1) {
        links.push(relative);
        continue;
      }
      if (stat.isDirectory()) {
        directories.push(relative);
        visit(full);
      } else if (stat.isFile()) {
        if (!Excluded.has(relative)) files.push(relative);
      } else {
        links.push(relative);
      }
    }
  };
  visit(root);
  files.sort((left, right) => left.localeCompare(right, "en"));
  directories.sort((left, right) => left.localeCompare(right, "en"));
  links.sort((left, right) => left.localeCompare(right, "en"));
  return { files, directories, links };
}

export function treeDigest(files) {
  const hash = crypto.createHash("sha256");
  for (const file of files) {
    hash.update(`${file.sha256}  ${file.path}\n`);
  }
  return hash.digest("hex");
}

export function directoryDigest(directories) {
  const hash = crypto.createHash("sha256");
  for (const directory of directories) {
    hash.update(`${directory}\n`);
  }
  return hash.digest("hex");
}

export { computeProtocolFingerprint };

export function buildManifest(stageDir, version = "1.0.0", { gitProvenance = false } = {}) {
  const root = path.resolve(stageDir);
  const walked = walkEntries(root);
  if (walked.links.length > 0) {
    throw new Error("release stage contains links or special entries");
  }
  const lowered = new Map();
  for (const name of [...walked.files, ...walked.directories]) {
    if (!safeRelative(name)) {
      throw new Error(`unsafe release path ${name}`);
    }
    const key = name.toLowerCase();
    if (lowered.has(key)) {
      throw new Error(`case-insensitive path collision ${lowered.get(key)} / ${name}`);
    }
    lowered.set(key, name);
  }
  const files = walked.files.map((name) => {
    const full = path.join(root, ...name.split("/"));
    return { path: name, size: fs.statSync(full).size, sha256: sha256File(full) };
  });
  const missing = RequiredFiles.filter((name) => !files.some((file) => file.path === name));
  const status = gitProvenance ? runGit(["status", "--porcelain=v1", "--untracked-files=no"]) ?? "" : "";
  const protocolFingerprint = computeProtocolFingerprint(root);
  const integrity = verifyReleaseIntegrity(root, { version });
  return {
    schema: "zeros.release.manifest/1",
    version,
    gitHead: gitProvenance ? runGit(["rev-parse", "HEAD"]) : null,
    dirty: status.length > 0,
    treeSha256: treeDigest(files),
    directoryDigest: directoryDigest(walked.directories),
    protocolFingerprint,
    integrity: integrity.summary,
    directories: walked.directories,
    files,
    missingRequired: missing,
  };
}

export function writeManifest(stageDir, version = "1.0.0", options) {
  const root = path.resolve(stageDir);
  const manifest = buildManifest(root, version, options);
  const ordered = Object.keys(manifest).sort();
  const normalized = {};
  for (const key of ordered) normalized[key] = manifest[key];
  fs.writeFileSync(path.join(root, ManifestName), `${JSON.stringify(normalized, null, 2)}\n`);
  const sums = manifest.files.map((file) => `${file.sha256}  ${file.path}`).join("\n") + "\n";
  fs.writeFileSync(path.join(root, SumsName), sums);
  return manifest;
}

export function verifyStage(stageDir) {
  const root = path.resolve(stageDir);
  const walked = walkEntries(root);
  if (walked.links.length > 0) return { ok: false, problems: ["release stage contains links or special entries"], manifest: null };
  const manifestPath = path.join(root, ManifestName);
  const sumsPath = path.join(root, SumsName);
  if (!fs.existsSync(manifestPath)) throw new Error(`missing ${ManifestName}`);
  if (!fs.existsSync(sumsPath)) throw new Error(`missing ${SumsName}`);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (manifest.schema !== "zeros.release.manifest/1") throw new Error(`bad manifest schema ${String(manifest.schema)}`);
  if (!Array.isArray(manifest.files)) throw new Error("manifest files is not an array");
  const expected = new Map();
  for (const entry of manifest.files) {
    if (entry === null || typeof entry !== "object" || !safeRelative(entry.path)) {
      throw new Error(`bad manifest file entry ${JSON.stringify(entry)}`);
    }
    if (expected.has(entry.path)) throw new Error(`duplicate manifest file entry ${entry.path}`);
    if (!Number.isInteger(entry.size) || entry.size < 0 || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
      throw new Error(`bad manifest file metadata ${entry.path}`);
    }
    expected.set(entry.path, entry);
  }
  if (!Array.isArray(manifest.directories)) throw new Error("manifest directories is not an array");
  for (const directory of manifest.directories) {
    if (!safeRelative(directory)) throw new Error(`bad manifest directory ${JSON.stringify(directory)}`);
  }
  if (new Set(manifest.directories).size !== manifest.directories.length) {
    throw new Error("duplicate manifest directory entry");
  }
  const actualNames = walked.files;
  const problems = [];
  for (const forbidden of [
    "ZerOS-PRO/Hardware/Nas/Root/tmp/big512.bin",
    "ZerOS-PRO/Hardware/Nas/Root/tmp/zxd2-data.txt",
  ]) {
    if (actualNames.includes(forbidden)) {
      problems.push(`diagnostic-only ZXD2 fixture present in normal release: ${forbidden}`);
    }
  }
  if (actualNames.length !== expected.size) {
    problems.push(`file count ${actualNames.length} != manifest ${expected.size}`);
  }
  const seenLower = new Map();
  for (const name of [...actualNames, ...walked.directories]) {
    if (!safeRelative(name)) {
      problems.push(`unsafe path ${name}`);
    }
    const key = name.toLowerCase();
    if (seenLower.has(key) && seenLower.get(key) !== name) {
      problems.push(`case-insensitive path collision ${seenLower.get(key)} / ${name}`);
    } else {
      seenLower.set(key, name);
    }
  }
  const expectedDirectories = new Set(manifest.directories);
  const actualDirectorySet = new Set(walked.directories);
  for (const directory of walked.directories) {
    if (!expectedDirectories.has(directory)) problems.push(`extra directory ${directory}`);
  }
  for (const directory of manifest.directories) {
    if (!actualDirectorySet.has(directory)) problems.push(`missing directory ${directory}`);
  }
  const actualDirectoryDigest = directoryDigest(walked.directories);
  if (typeof manifest.directoryDigest !== "string") {
    problems.push("manifest directoryDigest missing");
  } else if (actualDirectoryDigest !== manifest.directoryDigest) {
    problems.push(`directory digest ${actualDirectoryDigest} != ${String(manifest.directoryDigest)}`);
  }
  const actualFiles = [];
  for (const name of actualNames) {
    const entry = expected.get(name);
    if (entry === undefined) {
      problems.push(`extra file ${name}`);
      continue;
    }
    const full = path.join(root, ...name.split("/"));
    const size = fs.statSync(full).size;
    const digest = sha256File(full);
    actualFiles.push({ path: name, size, sha256: digest });
    if (size !== entry.size) problems.push(`size mismatch ${name}`);
    if (digest !== entry.sha256) problems.push(`sha256 mismatch ${name}`);
  }
  for (const name of expected.keys()) {
    if (!actualNames.includes(name)) problems.push(`missing file ${name}`);
  }
  const actualTree = treeDigest(actualFiles);
  if (actualTree !== manifest.treeSha256) problems.push(`tree digest ${actualTree} != ${String(manifest.treeSha256)}`);

  const actualProtocol = computeProtocolFingerprint(root);
  if (actualProtocol === null) {
    problems.push("protocol fingerprint missing protocols.json");
  } else if (actualProtocol.error !== undefined) {
    problems.push(`protocol fingerprint invalid: ${actualProtocol.error}`);
  } else {
    if (!manifest.protocolFingerprint || typeof manifest.protocolFingerprint !== "object") {
      problems.push("manifest protocolFingerprint missing");
    } else {
      for (const key of ["registrySha256", "formatsSha256", "count", "tombstoneCount", "fingerprint"]) {
        if (manifest.protocolFingerprint[key] !== actualProtocol[key]) {
          problems.push(`protocol ${key} mismatch`);
        }
      }
    }
    for (const problem of actualProtocol.problems ?? []) problems.push(`protocol: ${problem}`);
  }

  const actualIntegrity = verifyReleaseIntegrity(root, { version: manifest.version });
  for (const problem of actualIntegrity.problems) problems.push(`integrity: ${problem}`);
  if (!manifest.integrity || manifest.integrity.schema !== "zeros.release.integrity/1") {
    problems.push("manifest integrity summary missing");
  } else {
    if (manifest.integrity.ok !== true) problems.push("manifest integrity summary is not ok");
    const comparisons = [
      ["rootfs", "executableImages", actualIntegrity.summary.rootfs?.executableImages],
      ["rootfs", "driverImages", actualIntegrity.summary.rootfs?.driverImages],
      ["rootfs", "sharedLibraries", actualIntegrity.summary.rootfs?.sharedLibraries],
      ["binaries", "validated", actualIntegrity.summary.binaries?.validated],
      ["binaries", "relocations", actualIntegrity.summary.binaries?.relocations],
      ["binaries", "imports", actualIntegrity.summary.binaries?.imports],
      ["dependencyClosure", "digest", actualIntegrity.summary.dependencyClosure?.digest],
      ["dependencyClosure", "unresolved", actualIntegrity.summary.dependencyClosure?.unresolved],
      ["sdk", "treeSha256", actualIntegrity.summary.sdk?.treeSha256],
      ["languageTools", "sha256", actualIntegrity.summary.languageTools?.sha256],
      ["protocol", "fingerprint", actualIntegrity.summary.protocol?.fingerprint],
    ];
    for (const [section, key, value] of comparisons) {
      if (manifest.integrity[section]?.[key] !== value) {
        problems.push(`integrity ${section}.${key} mismatch`);
      }
    }
  }

  const sums = fs.readFileSync(sumsPath, "utf8").trimEnd().split(/\r?\n/).filter(Boolean);
  if (sums.length !== manifest.files.length) problems.push(`SHA256SUMS line count ${sums.length}`);
  const seenSums = new Set();
  for (const line of sums) {
    const match = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
    if (match === null) {
      problems.push(`bad SHA256SUMS line ${line}`);
      continue;
    }
    if (seenSums.has(match[2])) problems.push(`duplicate SHA256SUMS line ${match[2]}`);
    seenSums.add(match[2]);
    const entry = expected.get(match[2]);
    if (entry === undefined || entry.sha256 !== match[1]) problems.push(`SHA256SUMS mismatch ${match[2]}`);
  }
  const missing = RequiredFiles.filter((name) => !actualNames.includes(name));
  if (missing.length > 0) problems.push(`missing required files: ${missing.join(", ")}`);
  return {
    ok: problems.length === 0,
    problems,
    manifest,
    actualTree,
    actualDirectoryDigest,
    protocolFingerprint: actualProtocol,
    integrity: actualIntegrity,
  };
}

export function verifyZip(zipPath) {
  const zipAbs = path.resolve(zipPath);
  let zipListing;
  try {
    zipListing = readZipDirectory(zipAbs);
  } catch (error) {
    return {
      ok: false,
      problems: [`zip: ${error instanceof Error ? error.message : String(error)}`],
      manifest: null,
      actualTree: null,
      protocolFingerprint: null,
      zip: null,
    };
  }
  const zipProblems = zipListing.problems.map((problem) => `zip: ${problem}`);
  if (zipProblems.length > 0) return { ok: false, problems: zipProblems, manifest: null, zip: null };
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-release-verify-"));
  try {
    extractZip(zipAbs, temp);
    const entries = fs.readdirSync(temp);
    const root = entries.length === 1 && fs.statSync(path.join(temp, entries[0])).isDirectory()
      ? path.join(temp, entries[0])
      : temp;
    const result = verifyStage(root);
    result.zip = {
      files: zipListing.fileCount,
      directories: zipListing.directoryCount,
      entries: zipListing.entries.length,
    };
    return result;
  } catch (error) {
    return { ok: false, problems: [`zip payload: ${error.message}`], manifest: null, zip: null };
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

async function main(argv) {
  const command = argv[0];
  const target = argv[1];
  if (command === undefined || target === undefined) {
    process.stderr.write("usage: release-check.mjs manifest|verify <dir|zip> [--version x] | guest <root> <firmware-dir> [--isolated] | stage-sources <stage> <guest-root> | launcher <stage>\n");
    process.exitCode = 2;
    return;
  }
  const versionIndex = argv.indexOf("--version");
  const version = versionIndex >= 0 && argv[versionIndex + 1] !== undefined ? argv[versionIndex + 1] : "1.0.0";
  if (command === "launcher" && argv.length === 2) {
    const entry = path.resolve(target, "Toolchain", "nas-kiosk.mjs");
    const { launchNasKiosk } = await import(pathToFileURL(entry).href);
    if (typeof launchNasKiosk !== "function") throw new Error("trusted NAS launcher export missing");
    console.log("trusted launcher modules ok (offline)");
    return;
  }
  if (command === "stage-sources" && argv.length === 3) {
    const stage = path.resolve(target);
    if (!fs.lstatSync(argv[2]).isDirectory()) throw new Error("release guest root must be a regular directory");
    const guest = fs.realpathSync(argv[2]);
    const stagePath = path.join(fs.realpathSync(path.dirname(stage)), path.basename(stage));
    if (isWorkingRoot(path.resolve(argv[2])) || isWorkingRoot(guest) || isWorkingRoot(stagePath) ||
        within(guest, stagePath) || within(stagePath, guest) || fs.lstatSync(stage, { throwIfNoEntry: false })) {
      throw new Error("release staging requires a new directory outside the isolated guest root");
    }
    const inspected = inspectReleaseGuest(guest, { seedRoot: repo });
    if (!inspected.ok) throw new Error(inspected.problems.join("\n"));
    copyReleaseSources(repo, stage, { products: true, guest });
    fs.cpSync(guest, path.join(stage, "ZerOS-PRO/Hardware/Nas/Root"), { recursive: true, errorOnExist: true, force: false });
    return;
  }
  if (command === "manifest") {
    const manifest = writeManifest(target, version, { gitProvenance: argv.includes("--git-provenance") });
    process.stdout.write(`release manifest: files=${manifest.files.length} directories=${manifest.directories.length} tree=${manifest.treeSha256} protocol=${manifest.protocolFingerprint?.fingerprint ?? "none"} integrity=${manifest.integrity?.ok === true} missingRequired=${manifest.missingRequired.length}\n`);
    if (manifest.integrity?.ok !== true) {
      for (const problem of manifest.integrity?.problems ?? ["integrity summary missing"]) {
        process.stderr.write(`- ${problem}\n`);
      }
      process.exitCode = 1;
    }
    if (manifest.missingRequired.length > 0) {
      process.stderr.write(`missing required: ${manifest.missingRequired.join(", ")}\n`);
      process.exitCode = 1;
    }
    return;
  }
  if (command === "verify") {
    const result = /\.zip$/i.test(target) ? verifyZip(target) : verifyStage(target);
    process.stdout.write(`release verify: ok=${result.ok} files=${result.manifest?.files.length ?? 0} directories=${result.manifest?.directories.length ?? 0} tree=${result.actualTree ?? "none"} protocol=${result.protocolFingerprint?.fingerprint ?? "none"} relocations=${result.integrity?.summary?.binaries?.relocations ?? 0} imports=${result.integrity?.summary?.binaries?.imports ?? 0} sdk=${result.integrity?.summary?.sdk?.treeSha256 ?? "none"}\n`);
    if (!result.ok) {
      for (const problem of result.problems) process.stderr.write(`- ${problem}\n`);
      process.exitCode = 1;
    }
    return;
  }
  if (command === "guest" && (argv.length === 3 || (argv.length === 4 && argv[3] === "--isolated"))) {
    if (argv[3] === "--isolated" && (isWorkingRoot(path.resolve(target)) || isWorkingRoot(fs.realpathSync(target)))) {
      console.error("release guest check requires an isolated guest root");
      process.exitCode = 1;
      return;
    }
    const firmwareDir = fs.lstatSync(argv[2], { throwIfNoEntry: false });
    const unsafeFirmware = firmwareDir && (!firmwareDir.isDirectory() || fs.readdirSync(argv[2]).some(name => {
      const stat = fs.lstatSync(path.join(argv[2], name));
      return !stat.isFile() || stat.nlink !== 1;
    }));
    const firmware = unsafeFirmware ? { ok: false, problems: ["firmware contains links or special entries"] } : inspectBootRomImages(argv[2]);
    for (const [label, result] of [["images", inspectReleaseGuest(target, argv[3] === "--isolated" ? { seedRoot: repo } : {})], ["firmware", firmware]]) {
      if (result.ok) console.log(`provision ${label} ok checked=${result.checked} formats=${JSON.stringify(result.formats)}`);
      else {
        console.error(result.problems.join("\n"));
        process.exitCode = 1;
      }
    }
    return;
  }
  process.stderr.write(`unknown command ${command}\n`);
  process.exitCode = 2;
}

if (isCliMain(import.meta)) {
  await main(process.argv.slice(2));
}
