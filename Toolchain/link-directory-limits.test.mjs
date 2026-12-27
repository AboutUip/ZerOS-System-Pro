/**
 * L61: ZPB1 link directory has one ceiling (65536) for exports, imports and relocs
 * across compiler writer, native writer, CPU decoder, kernel dynbind and system loader.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");

const write = read("Compiler/ObrCompiler/src/image/Write.cpp");
assert.match(write, /constexpr std::size_t kLinkDirectoryMax = 65536;/);
assert.match(write, /exports\.size\(\) > kLinkDirectoryMax/);
assert.match(write, /imports\.size\(\) > kLinkDirectoryMax/);
assert.ok(!/exports\.size\(\) > 256|imports\.size\(\) > 256|exports\.size\(\) > 8192|imports\.size\(\) > 8192/.test(write));
assert.match(write, /relocs\.size\(\) > kLinkDirectoryMax/);

const nativeImage = read("Compiler/ObrCompiler/src/image/NativeImage.cpp");
assert.match(nativeImage, /constexpr std::size_t kLinkDirectoryMax = 65536;/);
assert.match(nativeImage, /symbols\.size\(\) > kLinkDirectoryMax/);

const binary = read("ZerOS-PRO/Hardware/Cpu/Structure/ProgramBinary.ts");
assert.match(binary, /const LinkDirectoryMax = 65536;/);
assert.match(binary, /const LinkExportMax = LinkDirectoryMax;/);
assert.match(binary, /const LinkImportMax = LinkDirectoryMax;/);
assert.match(binary, /const LinkRelocMax = LinkDirectoryMax;/);
assert.ok(!/const Link(?:Export|Import|Reloc)Max = (?:256|8192)/.test(binary));

const dynbind = read("ZerOS-PRO/Kernel/Exec/dynbind.obr");
assert.match(dynbind, /const long LinkDirectoryMax = 65536L;/);
assert.match(dynbind, /exports > LinkDirectoryMax \|\| imports > LinkDirectoryMax/);
assert.ok(!/exports > 65536L \|\| imports > 65536L/.test(dynbind));

const systemLoader = read("ZerOS-PRO/System/Loader/loader.obr");
assert.match(systemLoader, /const long LinkDirectoryMax = 65536L;/);
assert.match(systemLoader, /exports > LinkDirectoryMax \|\| imports > LinkDirectoryMax/);
assert.ok(!/exports > 256L|imports > 256L/.test(systemLoader), "system loader no longer rejects at 256");
assert.ok(!/slot \* 576L/.test(systemLoader), "system loader module names are packed dynamically, not fixed 256 slots");
assert.match(systemLoader, /StashNamesAt \+ used \+ need > StashPathAt/);

/* Type-check the edited System loader in a temporary harness with imageAt/pullAt stubs. */
const compiler = path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
const work = path.join(repo, "dev", "tmp", `link-directory-${String(process.pid)}`);
fs.mkdirSync(work, { recursive: true });
try {
  const harness = `${systemLoader.replace(/^#LINK.*$/m, "")}
deRfun imageAt(): long { return 0L; }
deRfun pullAt(long path, long* size): long { return 0L; }
deRfun main(): int { return (int)bindLibs(0L, 0L, 0L); }
`;
  const source = path.join(work, "loader.obr");
  fs.writeFileSync(source, harness, "utf8");
  fs.writeFileSync(path.join(work, "exec.mr"), "\n", "utf8");
  const compiled = spawnSync(compiler, [
    source, "--legacy", path.join(repo, "ZerOS-PRO/Kernel/Exec/imagecheck.obr"), "-pie", "-slot", "0",
    "-I", path.join(repo, "ZerOS-PRO/Hardware/Memory"),
    "-I", path.join(repo, "ZerOS-PRO/Kernel/Mm"),
    "-I", path.join(repo, "ZerOS-PRO/Kernel/Exec"),
    "-I", path.join(repo, "Compiler/ObrCompiler/lib"),
    "-I", work,
    "-o", path.join(work, "loader"),
  ], { encoding: "utf8" });
  assert.equal(compiled.status, 0, `System loader harness failed to compile: ${compiled.stderr || compiled.stdout}`);
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}

/* Decode real ProgramBinary implementation and exercise exact boundary 65535/65536/65537. */
const { outputFiles } = await build({
  entryPoints: [path.join(repo, "ZerOS-PRO/Hardware/Cpu/Structure/ProgramBinary.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { decodeProgramImage } = module.ZerOS.Hardware.Cpu;

function makeImage({ exports = 0, imports = 0, relocs = 0 }) {
  const chunks = [];
  const header = Buffer.alloc(12 + 2 + 16);
  header.write("ZPB1", 0, "ascii");
  header.writeUInt16LE(2, 4);
  header.writeUInt16LE(1, 6);
  header.writeUInt32LE(1, 8);
  header.writeUInt16LE(1, 12); // halt
  header.writeUInt16LE(1, 14); // kind 1
  header.writeUInt16LE(0, 16); // flags
  header.writeUInt32LE(exports, 18);
  header.writeUInt32LE(imports, 22);
  header.writeUInt32LE(relocs, 26);
  chunks.push(header);
  if (exports > 0) {
    const one = Buffer.alloc(6);
    one[0] = 1;
    one[1] = 0x61; // 'a'
    one.writeUInt32LE(0, 2);
    const all = Buffer.alloc(one.length * exports);
    for (let index = 0; index < exports; index += 1) one.copy(all, index * one.length);
    chunks.push(all);
  }
  if (imports > 0) {
    const one = Buffer.alloc(8);
    one[0] = 1;
    one[1] = 0x61;
    one[2] = 1;
    one[3] = 0x62;
    one.writeUInt32LE(0, 4);
    const all = Buffer.alloc(one.length * imports);
    for (let index = 0; index < imports; index += 1) one.copy(all, index * one.length);
    chunks.push(all);
  }
  if (relocs > 0) {
    const one = Buffer.alloc(14);
    one.writeUInt32LE(0, 0);
    one[4] = 0;
    one.writeBigInt64LE(0n, 6);
    const all = Buffer.alloc(one.length * relocs);
    for (let index = 0; index < relocs; index += 1) one.copy(all, index * one.length);
    chunks.push(all);
  }
  return Buffer.concat(chunks);
}

function rejects(input, needle) {
  assert.throws(() => decodeProgramImage(new Uint8Array(input)), (error) => {
    assert.match(String(error?.message ?? error), needle);
    return true;
  });
}

function decodedCount(image, kind) {
  if (kind === "exports") return image.symbols.length;
  if (kind === "imports") return image.imports.length;
  return image.relocs.length;
}
for (const kind of ["exports", "imports", "relocs"]) {
  const atLimit = makeImage({ [kind]: 65536 });
  const decoded = decodeProgramImage(new Uint8Array(atLimit));
  assert.equal(decodedCount(decoded, kind), 65536, `${kind} at 65536 accepted`);
  const over = makeImage({ [kind]: 65537 });
  rejects(over, kind === "relocs" ? /重定位太多/ : /符号太多/);
  const below = makeImage({ [kind]: 65535 });
  assert.equal(decodedCount(decodeProgramImage(new Uint8Array(below)), kind), 65535);
}

console.log("link-directory-limits: export/import/reloc 65536 boundary uniform across compiler, NativeImage, ProgramBinary, dynbind and System loader");
