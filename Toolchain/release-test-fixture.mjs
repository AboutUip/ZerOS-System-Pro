/**
 * Minimal valid release stage builder shared by H1 release tests.
 * It is intentionally small but exercises every integrity check: firmware,
 * ZPB1/ZNB1 images with relocations, dynamic import closure, protocol hashes,
 * VSIX entries and SDK manifest closure.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDeterministicZip } from "./release-zip.mjs";
import { writeManifest } from "./release-check.mjs";

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function zName(name, chunks) {
  const bytes = Buffer.from(name, "ascii");
  if (bytes.length < 1 || bytes.length > 64) throw new Error(`bad fixture name ${name}`);
  chunks.push(Buffer.from([bytes.length]), bytes);
}

function zpb1({ version = 3, kind = 1, steps = 2, exports = [], imports = [], relocs = [] } = {}) {
  /* Each fixture instruction is a valid two-byte ProgramBinary halt (opcode 1). */
  const count = Math.max(1, steps);
  const payload = Buffer.alloc(count * 2);
  for (let index = 0; index < count; index += 1) {
    payload.writeUInt16LE(1, index * 2);
  }
  const header = Buffer.alloc(16);
  header.write("ZPB1", 0, "latin1");
  header.writeUInt16LE(version, 4);
  header.writeUInt16LE(1, 6);
  header.writeUInt32LE(steps, 8);
  header.writeUInt32LE(payload.length, 12);
  const link = [];
  const linkHeader = Buffer.alloc(16);
  linkHeader.writeUInt16LE(kind, 0);
  linkHeader.writeUInt16LE(0, 2);
  linkHeader.writeUInt32LE(exports.length, 4);
  linkHeader.writeUInt32LE(imports.length, 8);
  linkHeader.writeUInt32LE(relocs.length, 12);
  link.push(linkHeader);
  for (const item of exports) {
    zName(item.name, link);
    const at = Buffer.alloc(4);
    at.writeUInt32LE(item.index, 0);
    link.push(at);
  }
  for (const item of imports) {
    zName(item.name, link);
    zName(item.module, link);
    const at = Buffer.alloc(4);
    at.writeUInt32LE(item.site, 0);
    link.push(at);
  }
  for (const item of relocs) {
    const at = Buffer.alloc(14);
    at.writeUInt32LE(item.site, 0);
    at[4] = item.field;
    at[5] = 0;
    at.writeBigInt64LE(BigInt(item.addend), 6);
    link.push(at);
  }
  return Buffer.concat([header, payload, ...link]);
}

function znb1(code = Buffer.from([0xf4])) {
  const header = Buffer.alloc(12);
  header.write("ZNB1", 0, "latin1");
  header.writeUInt16LE(1, 4);
  header.writeUInt16LE(0, 6);
  header.writeUInt32LE(code.length, 8);
  return Buffer.concat([header, code]);
}

function writeFile(root, relative, data) {
  const full = path.join(root, ...relative.split("/"));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  if (Buffer.isBuffer(data)) fs.writeFileSync(full, data);
  else fs.writeFileSync(full, String(data));
}

function writeJson(root, relative, value) {
  writeFile(root, relative, `${JSON.stringify(value, null, 2)}\n`);
}

function makeSdkManifest(sdkDir, version, vsixName, vsixSha) {
  const files = [];
  const directories = [];
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const relative = path.relative(sdkDir, full).split(path.sep).join("/");
      if (relative === "SDK-MANIFEST.json") continue;
      if (entry.isDirectory()) {
        directories.push(relative);
        visit(full);
      } else if (entry.isFile()) {
        files.push(relative);
      }
    }
  };
  visit(sdkDir);
  files.sort((a, b) => a.localeCompare(b, "en"));
  directories.sort((a, b) => a.localeCompare(b, "en"));
  const entries = files.map((name) => {
    const bytes = fs.readFileSync(path.join(sdkDir, ...name.split("/")));
    return { path: name, size: bytes.length, sha256: sha256(bytes) };
  });
  const tree = crypto.createHash("sha256");
  for (const entry of entries) tree.update(`${entry.sha256}  ${entry.path}\n`);
  const manifest = {
    schema: "zeros.sdk.manifest/1",
    version,
    treeSha256: tree.digest("hex"),
    directories,
    files: entries,
    languageTools: { name: "objective-r-file-support", version: "1.0.0", vsix: vsixName, vsixSha256: vsixSha },
  };
  const ordered = {};
  for (const key of Object.keys(manifest).sort()) ordered[key] = manifest[key];
  fs.writeFileSync(path.join(sdkDir, "SDK-MANIFEST.json"), `${JSON.stringify(ordered, null, 2)}\n`);
}

export function makeReleaseStage(stageInput, version = "1.0.0", options = {}) {
  const stage = path.resolve(stageInput);
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(stage, { recursive: true });
  const tag = options.tag ?? `${version}:${path.basename(stage)}`;
  const dllNames = ["libgcc_s_seh-1.dll", "libstdc++-6.dll", "libwinpthread-1.dll"];
  const compilerBytes = {};
  for (const name of ["obrc.exe", "obrld.exe", "obrar.exe"]) {
    compilerBytes[name] = Buffer.from(`MZ-fixture-${name}-${tag}\n`, "latin1");
    writeFile(stage, `Compiler/ObrCompiler/${name}`, compilerBytes[name]);
  }
  for (const name of dllNames) {
    compilerBytes[name] = Buffer.from(`MZ-fixture-${name}-${tag}\n`, "latin1");
    writeFile(stage, `Compiler/ObrCompiler/${name}`, compilerBytes[name]);
    writeFile(stage, `SDK/bin/${name}`, compilerBytes[name]);
  }
  for (const name of ["obrc.exe", "obrld.exe", "obrar.exe"]) {
    writeFile(stage, `SDK/bin/${name}`, compilerBytes[name]);
  }

  const nicLibrary = zpb1({ kind: 2, steps: 2, exports: [{ name: "nicInit", index: 0 }] });
  const linked = zpb1({
    kind: 1,
    steps: 2,
    imports: [{ name: "nicInit", module: "nic", site: 0 }],
    relocs: [{ site: 0, field: 0, addend: 1048576 }, { site: 1, field: 1, addend: 0 }],
  });
  const timeLibrary = zpb1({ kind: 2, steps: 2, exports: [{ name: "timeNow", index: 0 }] });
  writeFile(stage, "ZerOS-PRO/Hardware/Nas/Root/kernel/start", znb1());
  writeFile(stage, "ZerOS-PRO/Hardware/Nas/Root/kernel/init", linked);
  writeFile(stage, "ZerOS-PRO/Hardware/Nas/Root/os/sh", linked);
  writeFile(stage, "ZerOS-PRO/Hardware/Nas/Root/os/display", linked);
  writeFile(stage, "ZerOS-PRO/Hardware/Nas/Root/os/session", linked);
  writeFile(stage, "ZerOS-PRO/Hardware/Nas/Root/bin/ls", linked);
  writeFile(stage, "ZerOS-PRO/Hardware/Nas/Root/bin/true", zpb1({ kind: 1, steps: 1, exports: [] }));
  writeFile(stage, "ZerOS-PRO/Hardware/Nas/Root/lib/nic.zdll", nicLibrary);
  writeFile(stage, "ZerOS-PRO/Hardware/Nas/Root/lib/time.zdll", timeLibrary);
  writeFile(stage, "ZerOS-PRO/Hardware/Nas/Root/etc/os-release", "NAME=ZerOS\nVERSION=1.0.0\n");
  writeFile(stage, "ZerOS-PRO/Hardware/Nas/Root/etc/rc", "# ready\n");
  /* Fixture uses compact placeholders for the two boot-test files; integrity checks
     only validate presence/size/head/tail when the real 512 MiB fixture is present. */
  writeFile(stage, "ZerOS-PRO/Hardware/Nas/Root/tmp/big512.bin", Buffer.from("FIXTURE-BIG512\n"));
  writeFile(stage, "ZerOS-PRO/Hardware/Nas/Root/tmp/zxd2-data.txt", "hello zxd2");
  writeFile(stage, "ZerOS-PRO/Hardware/Nas/Root/.zeros-meta.json", "{}\n");
  writeFile(stage, "ZerOS-PRO/Hardware/Nas/Server/serve.mjs", "// fixture serve\n");
  writeFile(stage, "Toolchain/node_modules/vite/bin/vite.js", "// fixture vite\n");
  writeFile(stage, "Toolchain/Zap/Logo", znb1());
  writeFile(stage, "Toolchain/Zap/Bios", zpb1({ kind: 1, steps: 1, exports: [] }));
  writeFile(stage, "Toolchain/Zap/Load", znb1());
  writeFile(stage, "Tools/node/node.exe", Buffer.from(`MZ-node-${tag}\n`));
  writeFile(stage, "Tools/nic/zeros-nic.exe", Buffer.from(`MZ-nic-${tag}\n`));
  writeFile(stage, "VERSION", `${version}\n`);
  writeFile(stage, "Start-ZerOS.ps1", "$Root = Find-Root (Split-Path -Parent $MyInvocation.MyCommand.Path)\nWrite-Host \"check ok root=$Root\"\n");
  writeFile(stage, "Start-ZerOS.bat", "@echo off\ncd /d \"%~dp0\"\n");

  /* Protocol registry: one valid active protocol + one software format. */
  const docText = `# ZMP2\n${tag}\n`;
  const docBytes = Buffer.from(docText, "utf8");
  const docSha = sha256(docBytes);
  const schemaValue = {
    schema: "zeros.protocol.schema/1",
    id: "ZMP2",
    version: 2,
    fullName: "ZerOS Memory Protocol",
    document: "PhysicalHardware/Memory/ZMP2.md",
    documentSha256: docSha,
    tables: [],
  };
  const schemaText = `${JSON.stringify(schemaValue, null, 2)}\n`;
  const schemaSha = sha256(Buffer.from(schemaText, "utf8"));
  writeFile(stage, "Documents/Protocol/PhysicalHardware/Memory/ZMP2.md", docBytes);
  writeFile(stage, "Documents/Protocol/PhysicalHardware/Memory/ZMP2.schema.json", schemaText);
  writeFile(stage, "Documents/Protocol/Software/ExecutableImage.md", "# ZBIN fixture\n");
  writeJson(stage, "Documents/Protocol/protocols.json", {
    schema: "zeros.protocol.registry/2",
    registryVersion: 3,
    protocols: [
      {
        id: "ZMP2",
        document: "PhysicalHardware/Memory/ZMP2.md",
        documentSha256: docSha,
        schema: {
          path: "Documents/Protocol/PhysicalHardware/Memory/ZMP2.schema.json",
          version: 2,
          sha256: schemaSha,
        },
      },
    ],
    tombstones: [],
  });
  writeJson(stage, "Documents/Protocol/Software/formats.json", {
    schema: "zeros.protocol.formats/1",
    registryVersion: 3,
    formats: [{ id: "zbin-executable", magic: "ZBIN", spec: "ExecutableImage.md" }],
  });
  writeFile(stage, "Documents/Skills/ObrLanguage/SKILL.md", "# Obr fixture\n");

  /* Language tools package + deterministic VSIX. */
  const toolsPkg = {
    name: "objective-r-file-support",
    publisher: "kitepromiss",
    version: "1.0.0",
    main: "./src/extension.js",
    contributes: {
      languages: [{ id: "objective-r-obr", extensions: [".obr"], configuration: "./language.json" }],
      grammars: [{ language: "objective-r-obr", scopeName: "source.obr", path: "./syntaxes/obr.tmLanguage.json" }],
      iconThemes: [{ id: "objective-r-icons", label: "Obr", path: "./theme.json" }],
    },
  };
  writeJson(stage, "Compiler/ObrLanguageTools/package.json", toolsPkg);
  const vsixSource = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-fixture-vsix-"));
  try {
    writeFile(vsixSource, "extension.vsixmanifest", "<PackageManifest/>\n");
    writeFile(vsixSource, "[Content_Types].xml", "<Types/>\n");
    const innerPkg = { name: toolsPkg.name, publisher: toolsPkg.publisher, version: toolsPkg.version, main: toolsPkg.main, contributes: toolsPkg.contributes };
    writeJson(vsixSource, "extension/package.json", innerPkg);
    writeFile(vsixSource, "extension/src/extension.js", "export function activate() {}\n");
    writeFile(vsixSource, "extension/language.json", "{}\n");
    writeFile(vsixSource, "extension/theme.json", JSON.stringify({ iconDefinitions: {} }) + "\n");
    writeFile(vsixSource, "extension/syntaxes/obr.tmLanguage.json", "{}\n");
    writeFile(vsixSource, "extension/syntaxes/mr.tmLanguage.json", "{}\n");
    writeFile(vsixSource, "extension/syntaxes/zap.tmLanguage.json", "{}\n");
    const vsixName = "objective-r-file-support-1.0.0.vsix";
    const vsixPath = path.join(stage, "Compiler", "ObrLanguageTools", vsixName);
    fs.mkdirSync(path.dirname(vsixPath), { recursive: true });
    createDeterministicZip(vsixSource, vsixPath);
    const vsixBytes = fs.readFileSync(vsixPath);
    writeFile(stage, `SDK/language-tools/${vsixName}`, vsixBytes);

    /* SDK payload. */
    writeFile(stage, "SDK/include/memory.mr", "// fixture memory\n");
    writeFile(stage, "SDK/include/board.mr", "// fixture board\n");
    writeFile(stage, "SDK/include/gpu.mr", "// fixture gpu\n");
    writeFile(stage, "SDK/lib/obr/sys/nas.mr", "// fixture nas lib\n");
    writeFile(stage, "SDK/README.md", "# SDK fixture\n");
    writeFile(stage, "SDK/examples/hello.obr", "#VERSION 2\ndeRfun main(): int { return 0; }\n");
    writeFile(stage, "SDK/docs/README.md", "# docs fixture\n");
    makeSdkManifest(path.join(stage, "SDK"), version, vsixName, sha256(vsixBytes));
  } finally {
    fs.rmSync(vsixSource, { recursive: true, force: true });
  }
  const manifest = writeManifest(stage, version);
  if (manifest.missingRequired.length > 0 || manifest.integrity?.ok !== true) {
    throw new Error(`fixture release invalid: missing=${manifest.missingRequired.join(",")} problems=${(manifest.integrity?.problems ?? []).join("; ")}`);
  }
  return stage;
}
