/**
 * Minimal valid release stage builder shared by H1 release tests.
 * It is intentionally small but exercises every integrity check: firmware,
 * ZBIN images with relocations, dynamic import closure, protocol hashes,
 * VSIX entries and SDK manifest closure.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDeterministicZip } from "./release-zip.mjs";
import { computeProtocolFingerprint, writeManifest } from "./release-check.mjs";

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function words(...values) {
  const bytes = Buffer.alloc(values.length * 8);
  values.forEach((value, index) => bytes.writeBigUInt64LE(BigInt(value), index * 8));
  return bytes;
}

function zbin({ kind = 1, exportName, importName, moduleName } = {}) {
  const code = Buffer.alloc(importName ? 32 : 16);
  if (importName) code[0] = 1; // const r0, relocated address
  code[code.length - 16] = 40; // halt
  const sections = [{ type: 1, align: 16, rights: 5, data: code }];
  if (importName) sections.push({ type: 3, align: 8, rights: 3, data: Buffer.alloc(8) });
  if (exportName || importName) {
    const symbol = Buffer.from(exportName ?? importName, "utf8");
    const strings = [words(symbol.length), symbol];
    if (importName) {
      const module = Buffer.from(moduleName, "utf8");
      strings.push(words(module.length), module);
    }
    sections.push({ type: 4, align: 8, rights: 1, data: Buffer.concat(strings) });
    sections.push({ type: 5, align: 8, rights: 1, data: importName
      ? words(0, 0, 0, 0, 2, 8 + symbol.length + 1)
      : words(0, 0, 0, 16, 1, 0) });
  }
  if (importName) {
    sections.push({ type: 6, align: 8, rights: 1, data: words(0, 8, 0, 1, 0, 1, 0, 0, 1, 0) });
  }
  const header = Buffer.alloc(64);
  header.write("ZBIN");
  header.writeUInt16LE(1, 4);
  header.writeUInt16LE(kind, 6);
  header.writeBigUInt64LE(64n, 24);
  header.writeBigUInt64LE(BigInt(sections.length), 32);
  if (kind === 1 || kind === 3) header.writeBigUInt64LE(4096n, 40);
  const directory = [];
  const payload = [];
  let offset = 64 + sections.length * 48;
  for (const { type, align, rights, data } of sections) {
    const padding = (align - offset % align) % align;
    offset += padding;
    directory.push(words(type, offset, data.length, data.length, align, rights));
    payload.push(Buffer.alloc(padding), data);
    offset += data.length;
  }
  header.writeBigUInt64LE(BigInt(offset), 8);
  return Buffer.concat([header, ...directory, ...payload]);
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

function makeSdkManifest(sdkDir, version, toolsPkg, vsixName, vsixSha, protocolFingerprint) {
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
    dependencies: { protocolFingerprint },
    languageTools: { id: `${toolsPkg.publisher}.${toolsPkg.name}`, version: toolsPkg.version, vsix: vsixName, vsixSha256: vsixSha },
  };
  const ordered = {};
  for (const key of Object.keys(manifest).sort()) ordered[key] = manifest[key];
  fs.writeFileSync(path.join(sdkDir, "SDK-MANIFEST.json"), `${JSON.stringify(ordered, null, 2)}\n`);
}

export const FixtureGuestImages = {
  exec: ["kernel/start", "os/sh", "bin/ls", "bin/true", "bin/login", "bin/term", "bin/ime", "app/term", "app/ime"],
  driver: ["kernel/drv/pulse", "drivers/example.zo"],
  library: ["lib/nic.zdll", "lib/time.zdll", "lib/obr.input.zdll", "lib/obr.input.layout.zdll", "lib/obr.term.key.zdll",
    "lib/obr.keymap.zdll", "lib/obr.clipboard.zdll", "lib/obr.ime.zdll"],
};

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

  const nicLibrary = zbin({ kind: 2, exportName: "nicInit" });
  const linked = zbin({ importName: "nicInit", moduleName: "nic" });
  const timeLibrary = zbin({ kind: 2, exportName: "timeNow" });
  writeFile(stage, "ZerOS-PRO/Hardware/Nas/Root/kernel/start", zbin());
  writeFile(stage, "ZerOS-PRO/Hardware/Nas/Root/etc/init.conf", "[console-login]\nexec=/bin/term\narg=/bin/login\nuser=65534\ngroup=65534\nconsole=1\nrestart=always\nenabled=yes\n");
  for (const name of ["input", "input.layout", "term.key", "keymap", "clipboard", "ime"]) {
    writeFile(stage, `ZerOS-PRO/Hardware/Nas/Root/lib/obr.${name}.zdll`, zbin({ kind: 2, exportName: "fixtureEntry" }));
  }
  for (const name of ["term", "ime"]) {
    const app = zbin({ importName: "fixtureEntry", moduleName: `obr.${name === "term" ? "input" : "ime"}` });
    writeFile(stage, `ZerOS-PRO/Hardware/Nas/Root/bin/${name}`, app);
    writeFile(stage, `ZerOS-PRO/Hardware/Nas/Root/app/${name}`, app);
  }
  writeFile(stage, "ZerOS-PRO/Hardware/Nas/Root/bin/login", linked);
  writeFile(stage, "ZerOS-PRO/Hardware/Nas/Root/os/sh", linked);
  writeFile(stage, "ZerOS-PRO/Hardware/Nas/Root/bin/ls", linked);
  writeFile(stage, "ZerOS-PRO/Hardware/Nas/Root/bin/true", zbin());
  writeFile(stage, "ZerOS-PRO/Hardware/Nas/Root/kernel/drv/pulse", zbin({ kind: 3 }));
  writeFile(stage, "ZerOS-PRO/Hardware/Nas/Root/drivers/example.zo", zbin({ kind: 3, importName: "nicInit", moduleName: "nic" }));
  writeFile(stage, "ZerOS-PRO/Hardware/Nas/Root/drivers/example.zo.drvmeta",
    "obr-driver-meta 1\nmodule example\nversion 1.0.0\nabi 2\nmatch class=input.synthetic protocol=TEST\nprovides test\n");
  writeFile(stage, "ZerOS-PRO/Hardware/Nas/Root/drivers/drivers.index", "example.zo.drvmeta\n");
  writeFile(stage, "ZerOS-PRO/Hardware/Nas/Root/lib/nic.zdll", nicLibrary);
  writeFile(stage, "ZerOS-PRO/Hardware/Nas/Root/lib/time.zdll", timeLibrary);
  writeFile(stage, "ZerOS-PRO/Hardware/Nas/Root/etc/os-release", "NAME=ZerOS\nVERSION=1.0.0\n");
  writeFile(stage, "ZerOS-PRO/Hardware/Nas/Root/etc/rc", "# ready\n");
  writeFile(stage, "ZerOS-PRO/Hardware/Nas/Root/.zeros-meta.json", "{}\n");
  writeFile(stage, "ZerOS-PRO/Hardware/Nas/Server/serve.mjs", "// fixture serve\n");
  writeFile(stage, "Toolchain/nas-kiosk.mjs", "import './nas-launch.mjs';\nimport './browser-executable.mjs';\nexport function launchNasKiosk() { throw new Error('fixture must not be launched'); }\n");
  writeFile(stage, "Toolchain/nas-launch.mjs", "import '../ZerOS-PRO/Hardware/Nas/Server/serve.mjs';\n");
  writeFile(stage, "Toolchain/browser-executable.mjs", "// fixture browser lookup\n");
  writeFile(stage, "Toolchain/release-check.mjs", "// fixture release checker\n");
  writeFile(stage, "Toolchain/vite.config.ts", "// fixture Vite config\n");
  writeFile(stage, "WINDOWS-README.md", "# Windows trusted launch fixture\n");
  writeFile(stage, "Toolchain/node_modules/vite/bin/vite.js", "// fixture vite\n");
  writeFile(stage, "Toolchain/Dist/index.html", "<!doctype html><title>ZerOS fixture</title>\n");
  for (const name of ["Logo", "Bios", "Load"]) writeFile(stage, `Toolchain/Zap/${name}`, zbin());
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
    for (const relative of ["src/extension.js", "src/compiler.js", "src/preview.js", "src/protocolConstants.generated.js",
      "codecs/zbinView.js", "codecs/debugSidecar.js"]) {
      const contents = "// release verifier fixture\n";
      writeFile(stage, `Compiler/ObrLanguageTools/${relative}`, contents);
      writeFile(vsixSource, `extension/${relative}`, contents);
    }
    writeFile(vsixSource, "extension/language.json", "{}\n");
    writeFile(vsixSource, "extension/theme.json", JSON.stringify({ iconDefinitions: {} }) + "\n");
    writeFile(vsixSource, "extension/syntaxes/obr.tmLanguage.json", "{}\n");
    writeFile(vsixSource, "extension/syntaxes/mr.tmLanguage.json", "{}\n");
    writeFile(vsixSource, "extension/syntaxes/zap.tmLanguage.json", "{}\n");
    const vsixName = `${toolsPkg.name}-${toolsPkg.version}.vsix`;
    const vsixPath = path.join(stage, "Compiler", "ObrLanguageTools", vsixName);
    fs.mkdirSync(path.dirname(vsixPath), { recursive: true });
    createDeterministicZip(vsixSource, vsixPath);
    const vsixBytes = fs.readFileSync(vsixPath);
    writeFile(stage, `SDK/language-tools/${vsixName}`, vsixBytes);

    /* SDK payload. */
    writeFile(stage, "SDK/include/memory.mr", "// fixture memory\n");
    writeFile(stage, "SDK/include/board.mr", "// fixture board\n");
    writeFile(stage, "SDK/include/gpu.mr", "// fixture gpu\n");
    for (const name of ["board", "gpu", "memory"]) writeFile(stage, `ZerOS-PRO/Hardware/Fixture/${name}.mr`, `// fixture ${name}\n`);
    writeFile(stage, "SDK/lib/obr/sys/nas.mr", "// fixture nas lib\n");
    writeFile(stage, "Compiler/ObrCompiler/lib/obr/sys/nas.mr", "// fixture nas lib\n");
    writeFile(stage, "SDK/README.md", "# SDK fixture\n");
    writeFile(stage, "SDK/examples/hello.obr", "#VERSION 2\ndeRfun main(): int { return 0; }\n");
    fs.cpSync(path.join(stage, "Documents"), path.join(stage, "SDK/docs"), { recursive: true });
    makeSdkManifest(path.join(stage, "SDK"), version, toolsPkg, vsixName, sha256(vsixBytes), computeProtocolFingerprint(stage).fingerprint);
  } finally {
    fs.rmSync(vsixSource, { recursive: true, force: true });
  }
  const manifest = writeManifest(stage, version, { gitProvenance: false });
  if (manifest.missingRequired.length > 0 || manifest.integrity?.ok !== true) {
    throw new Error(`fixture release invalid: missing=${manifest.missingRequired.join(",")} problems=${(manifest.integrity?.problems ?? []).join("; ")}`);
  }
  return stage;
}
