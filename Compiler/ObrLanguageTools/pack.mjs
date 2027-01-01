// 打包 VSIX：先用 vsce 生成标准 manifest，再以固定时间戳和固定压缩级别重写 ZIP，
// 使同一源码的两次构建得到逐字节一致的扩展包。
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { deflateRawSync } from "node:zlib";
import { isCliMain } from "../../Toolchain/Build/CliMain.mjs";

const here = dirname(fileURLToPath(import.meta.url));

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

function collectFiles(root) {
  const out = [];
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(full);
      } else if (entry.isFile()) {
        out.push(relative(root, full).replace(/\\/g, "/"));
      }
    }
  };
  visit(root);
  out.sort((left, right) => left.localeCompare(right, "en"));
  return out;
}

function writeDeterministicZip(outPath, root) {
  const names = collectFiles(root);
  const entries = [];
  for (const name of names) {
    const data = readFileSync(join(root, ...name.split("/")));
    const compressed = deflateRawSync(data, { level: 9 });
    entries.push({
      name,
      data,
      compressed: compressed.length < data.length ? compressed : data,
      method: compressed.length < data.length ? 8 : 0,
      crc: crc32(data),
    });
  }
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(entry.method, 8);
    /* 固定 DOS 时间/日期：1980-01-01 00:00:00，保证两次构建逐字节一致。 */
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x0021, 12);
    local.writeUInt32LE(entry.crc, 14);
    local.writeUInt32LE(entry.compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, name, entry.compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(entry.method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x0021, 14);
    central.writeUInt32LE(entry.crc, 16);
    central.writeUInt32LE(entry.compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);
    offset += local.length + name.length + entry.compressed.length;
  }
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  writeFileSync(outPath, Buffer.concat([...localParts, ...centralParts, end]));
}

function pack(outputDir) {
  const stage = mkdtempSync(join(tmpdir(), "obr-tools-"));
  const extract = mkdtempSync(join(tmpdir(), "obr-tools-extract-"));
  try {
    const pkg = JSON.parse(readFileSync(join(here, "package.json"), "utf8"));
    delete pkg.scripts;
    for (const asset of ["src", "syntaxes", "codecs", "icons", "theme.json", "language.json", "README.md"]) {
      cpSync(join(here, asset), join(stage, asset), { recursive: true });
    }
    cpSync(resolve(here, "../../LICENSE"), join(stage, "LICENSE"));
    writeFileSync(join(stage, "package.json"), JSON.stringify(pkg, null, 2));
    writeFileSync(join(stage, ".vscodeignore"), "**/*.vsix\n**/*.test.js\n**/*.log\n");
    const args = ["package", "--no-dependencies", "--allow-missing-repository", "--out", "extension.vsix"];
    const windows = process.platform === "win32";
    execFileSync(windows ? "cmd.exe" : "vsce", windows ? ["/d", "/c", "vsce.cmd", ...args] : args,
      { cwd: stage, stdio: "inherit" });
    if (windows) execFileSync("tar.exe", ["-xf", join(stage, "extension.vsix"), "-C", extract], { stdio: "pipe" });
    else execFileSync("unzip", ["-q", join(stage, "extension.vsix"), "-d", extract], { stdio: "pipe" });
    const output = join(outputDir, `${pkg.name}-${pkg.version}.vsix`);
    writeDeterministicZip(output, extract);
    console.log(output);
  } finally {
    rmSync(stage, { recursive: true, force: true });
    rmSync(extract, { recursive: true, force: true });
  }
}

if (isCliMain(import.meta)) {
  const args = process.argv.slice(2);
  const usage = "Usage: pack.mjs [output-directory]";
  if (args.length > 1) throw new Error(usage);
  if (args[0] === "--help" || args[0] === "-h") console.log(usage);
  else pack(args[0] === undefined ? here : resolve(args[0]));
}
