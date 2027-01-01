/**
 * Deterministic ZIP writer/reader for releases.
 *
 * Usage:
 *   node Toolchain/release-zip.mjs create <stageDir> <zipPath>
 *   node Toolchain/release-zip.mjs list <zipPath>
 *
 * Fixed timestamps, sorted entries (files and explicit directories), fixed
 * deflate level and no host metadata make two builds byte-identical. The
 * reader validates entry paths, duplicates, case collisions and links before
 * release-check extracts a package.
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { deflateRawSync } from "node:zlib";
import { isCliMain } from "./Build/CliMain.mjs";

function byteCompare(left, right) {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    crc ^= bytes[index];
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) !== 0 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function collectEntries(root) {
  const files = [];
  const directories = [];
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const relative = path.relative(root, full).replace(/\\/g, "/");
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        throw new Error(`release zip refuses symbolic link ${relative}`);
      }
      if (stat.isDirectory()) {
        directories.push(relative);
        visit(full);
      } else if (stat.isFile()) {
        files.push(relative);
      } else {
        throw new Error(`release zip refuses special entry ${relative}`);
      }
    }
  };
  visit(root);
  files.sort(byteCompare);
  directories.sort(byteCompare);
  return { files, directories };
}

function writeEntry(parts, options) {
  const name = Buffer.from(options.name, "utf8");
  const data = options.data;
  const isDirectory = options.directory === true;
  const compressed = isDirectory ? Buffer.alloc(0) : deflateRawSync(data, { level: 9 });
  const useCompressed = !isDirectory && compressed.length < data.length;
  const payload = isDirectory ? Buffer.alloc(0) : (useCompressed ? compressed : data);
  const method = isDirectory ? 0 : (useCompressed ? 8 : 0);
  const crc = isDirectory ? 0 : crc32(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x0800, 6);
  local.writeUInt16LE(method, 8);
  local.writeUInt16LE(0, 10);
  local.writeUInt16LE(0x0021, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(payload.length, 18);
  local.writeUInt32LE(isDirectory ? 0 : data.length, 22);
  local.writeUInt16LE(name.length, 26);
  local.writeUInt16LE(0, 28);
  const offset = parts.offset;
  parts.chunks.push(local, name, payload);
  parts.offset += local.length + name.length + payload.length;

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0x0800, 8);
  central.writeUInt16LE(method, 10);
  central.writeUInt16LE(0, 12);
  central.writeUInt16LE(0x0021, 14);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(payload.length, 20);
  central.writeUInt32LE(isDirectory ? 0 : data.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt16LE(0, 30);
  central.writeUInt16LE(0, 32);
  central.writeUInt16LE(0, 34);
  central.writeUInt16LE(0, 36);
  central.writeUInt32LE(isDirectory ? 0x10 : 0, 38);
  central.writeUInt32LE(offset, 42);
  parts.central.push(central, name);
}

export function createDeterministicZip(stageDirInput, zipPathInput) {
  const root = path.resolve(stageDirInput);
  const zipPath = path.resolve(zipPathInput);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`stage directory not found: ${root}`);
  }
  const { files, directories } = collectEntries(root);
  const total = files.length + directories.length;
  if (total > 0xffff) {
    throw new Error(`zip entry count ${total} exceeds 65535`);
  }
  const parts = { chunks: [], central: [], offset: 0 };
  /* Directories first is valid ZIP; extraction creates them before files. */
  for (const directory of directories) {
    writeEntry(parts, { name: `${directory}/`, directory: true, data: Buffer.alloc(0) });
  }
  for (const name of files) {
    const full = path.join(root, ...name.split("/"));
    const data = fs.readFileSync(full);
    if (data.length > 0xffffffff) throw new Error(`file too large for zip: ${name}`);
    writeEntry(parts, { name, directory: false, data });
  }
  const centralSize = parts.central.reduce((sum, chunk) => sum + chunk.length, 0);
  if (parts.offset > 0xffffffff || centralSize > 0xffffffff) {
    throw new Error("release archive exceeds 32-bit zip limits");
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(total, 8);
  end.writeUInt16LE(total, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(parts.offset, 16);
  end.writeUInt16LE(0, 20);
  fs.mkdirSync(path.dirname(zipPath), { recursive: true });
  const temp = `${zipPath}.${process.pid}.tmp`;
  fs.writeFileSync(temp, Buffer.concat([...parts.chunks, ...parts.central, end]));
  fs.renameSync(temp, zipPath);
  return {
    zip: zipPath,
    bytes: fs.statSync(zipPath).size,
    files: files.length,
    directories: directories.length,
    entries: total,
  };
}

export function extractZip(zipPathInput, destinationInput) {
  const zipPath = path.resolve(zipPathInput);
  const destination = path.resolve(destinationInput);
  if (process.platform !== "win32") {
    execFileSync("unzip", ["-q", zipPath, "-d", destination], { stdio: "pipe" });
    return;
  }
  /* Windows bsdtar extracts ZIP; Git's GNU tar cannot. Passing only the basename
     also prevents bsdtar from treating a drive-letter path as a remote archive. */
  const windowsRoot = process.env.SystemRoot ?? process.env.WINDIR
    ?? path.join(path.parse(process.execPath).root, "Windows");
  const tar = path.join(windowsRoot, "System32", "tar.exe");
  execFileSync(tar, ["-xf", path.basename(zipPath), "-C", destination], {
    cwd: path.dirname(zipPath),
    stdio: "pipe",
  });
}

export function readZipDirectory(zipPathInput) {
  const zipPath = path.resolve(zipPathInput);
  const data = fs.readFileSync(zipPath);
  if (data.length < 22) throw new Error("zip truncated");
  let eocd = -1;
  const min = Math.max(0, data.length - 22 - 0xffff);
  for (let at = data.length - 22; at >= min; at -= 1) {
    if (data.readUInt32LE(at) === 0x06054b50) {
      const commentLength = data.readUInt16LE(at + 20);
      if (at + 22 + commentLength === data.length) {
        eocd = at;
        break;
      }
    }
  }
  if (eocd < 0) throw new Error("zip end-of-central-directory not found");
  const disk = data.readUInt16LE(eocd + 4);
  const cdDisk = data.readUInt16LE(eocd + 6);
  const diskEntries = data.readUInt16LE(eocd + 8);
  const total = data.readUInt16LE(eocd + 10);
  const centralSize = data.readUInt32LE(eocd + 12);
  const centralOffset = data.readUInt32LE(eocd + 16);
  if (disk !== 0 || cdDisk !== 0 || diskEntries !== total) throw new Error("multi-disk zip is not supported");
  if (centralOffset + centralSize > eocd) throw new Error("zip central directory out of bounds");
  const entries = [];
  const seenLower = new Map();
  const problems = [];
  let cursor = centralOffset;
  for (let index = 0; index < total; index += 1) {
    if (cursor + 46 > centralOffset + centralSize || data.readUInt32LE(cursor) !== 0x02014b50) {
      problems.push("central directory entry truncated");
      break;
    }
    const madeBy = data.readUInt16LE(cursor + 4);
    const flags = data.readUInt16LE(cursor + 8);
    const method = data.readUInt16LE(cursor + 10);
    const compressed = data.readUInt32LE(cursor + 20);
    const uncompressed = data.readUInt32LE(cursor + 24);
    const nameLength = data.readUInt16LE(cursor + 28);
    const extraLength = data.readUInt16LE(cursor + 30);
    const commentLength = data.readUInt16LE(cursor + 32);
    const external = data.readUInt32LE(cursor + 38);
    const localOffset = data.readUInt32LE(cursor + 42);
    const end = cursor + 46 + nameLength + extraLength + commentLength;
    if (end > centralOffset + centralSize) {
      problems.push("central directory name/extra truncated");
      break;
    }
    const rawName = data.subarray(cursor + 46, cursor + 46 + nameLength);
    let name = rawName.toString((flags & 0x0800) !== 0 ? "utf8" : "latin1");
    cursor = end;
    name = name.replace(/\\/g, "/");
    while (name.startsWith("./")) name = name.slice(2);
    if (name === "." || name === "./" || name === "") continue;
    const unixMode = (madeBy >> 8) === 3 ? (external >>> 16) & 0xffff : 0;
    const directory = name.endsWith("/") || (external & 0x10) !== 0 || (unixMode & 0xf000) === 0x4000;
    const normalized = directory ? name.replace(/\/+$/, "") : name;
    if (normalized.length === 0) continue;
    if (normalized.includes("\0") || normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
      problems.push(`unsafe zip path ${JSON.stringify(normalized)}`);
    }
    const segments = normalized.split("/");
    if (segments.some((part) => part === "" || part === "." || part === "..")) {
      problems.push(`unsafe zip segment ${JSON.stringify(normalized)}`);
    }
    if ((unixMode & 0xf000) === 0xa000) {
      problems.push(`symbolic link in zip ${normalized}`);
    }
    if ((unixMode & 0xf000) !== 0 && (unixMode & 0xf000) !== 0x4000 && (unixMode & 0xf000) !== 0x8000) {
      problems.push(`special entry in zip ${normalized}`);
    }
    if (localOffset + 30 > centralOffset || data.readUInt32LE(localOffset) !== 0x04034b50) {
      problems.push(`bad local header for ${normalized}`);
    }
    const key = normalized.toLowerCase();
    if (seenLower.has(key)) {
      problems.push(`duplicate/case-colliding zip path ${seenLower.get(key)} / ${normalized}`);
    } else {
      seenLower.set(key, normalized);
    }
    entries.push({
      name: normalized,
      kind: directory ? "directory" : "file",
      bytes: directory ? 0 : uncompressed,
      compressed,
      method,
    });
  }
  if (cursor !== centralOffset + centralSize) {
    problems.push("central directory size mismatch");
  }
  return { entries, problems, fileCount: entries.filter((entry) => entry.kind === "file").length, directoryCount: entries.filter((entry) => entry.kind === "directory").length };
}

function main(argv) {
  const [command, first, second] = argv;
  if (command === "create" && first && second) {
    const result = createDeterministicZip(first, second);
    process.stdout.write(`zip ok files=${result.files} directories=${result.directories} bytes=${result.bytes} path=${result.zip}\n`);
    return;
  }
  if (command === "list" && first) {
    const result = readZipDirectory(first);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (result.problems.length > 0) process.exitCode = 1;
    return;
  }
  process.stderr.write("usage: release-zip.mjs create <stageDir> <zipPath> | list <zipPath>\n");
  process.exitCode = 2;
}

if (isCliMain(import.meta)) {
  main(process.argv.slice(2));
}
