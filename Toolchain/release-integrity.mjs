/**
 * H1 release integrity checks.
 *
 * Validates the payload beyond file hashes:
 *   - every executable/object image header, link directory and relocation table;
 *   - import -> /lib/<module>.zdll export dependency closure;
 *   - firmware images (Logo/Bios/Load), root volume layout and required images;
 *   - protocol registry, document/schema hashes and software format registry;
 *   - SDK manifest exact closure, compiler copies and self-contained headers;
 *   - language-tools VSIX contents and SDK copy equality;
 *   - launcher relocation (no hard-coded source checkout paths).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { readZipDirectory } from "./release-zip.mjs";
import { inspectImageBytes } from "./image-contract-host.mjs";

export function sha256Bytes(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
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

function safeRelative(relative) {
  if (typeof relative !== "string" || relative.length === 0) return false;
  if (relative.includes("\\") || relative.startsWith("/") || relative.includes("\0")) return false;
  const parts = relative.split("/");
  return parts.every((part) => part.length > 0 && part !== "." && part !== "..");
}

function readName(bytes, at, limit, label) {
  if (at >= limit) throw new Error(`${label} name missing`);
  const length = bytes[at];
  if (length < 1 || length > 64) throw new Error(`${label} name length ${length}`);
  if (at + 1 + length > limit) throw new Error(`${label} name truncated`);
  let name = "";
  for (let index = 0; index < length; index += 1) {
    const code = bytes[at + 1 + index];
    if (code < 0x21 || code > 0x7e) throw new Error(`${label} name has non-printable byte`);
    name += String.fromCharCode(code);
  }
  return { name, next: at + 1 + length };
}

/**
 * Parse and validate a ZBIN/ZPB1/ZNB1/ZZAP program image.
 * ZBIN is delegated to the shared product ImageContract; ZPB1 v3 carries the
 * instruction byte span, so every link directory field and relocation can be
 * checked without executing instructions.
 */
export function parseProgramImage(bytes) {
  if (bytes.length < 12) throw new Error("image shorter than 12 bytes");
  const magic = bytes.subarray(0, 4).toString("latin1");
  if (magic === "ZBIN") {
    const inspected = inspectImageBytes(bytes, { role: "any" });
    if (inspected.format !== "ZBIN" || inspected.zbin === null) {
      throw new Error("invalid ZBIN image");
    }
    const zbin = inspected.zbin;
    const symbols = zbin.exports.map((item) => ({
      name: item.name,
      index: item.sectionIndex ?? 0,
    }));
    const imports = zbin.imports.map((item) => ({
      name: item.name,
      module: item.moduleName ?? "",
      site: item.sectionIndex ?? 0,
    }));
    const relocs = zbin.relocations.map((item) => ({
      index: item.sectionIndex,
      field: item.sectionType === 1 ? 1 : 0,
      addend: item.addend,
    }));
    const code = zbin.sections.find((section) => section.type === 1);
    return {
      format: "ZBIN",
      version: inspected.version,
      kind: inspected.kind,
      codeBytes: code === undefined ? 0 : Number(code.fileSize),
      steps: 0,
      symbols,
      imports,
      relocs,
      relocFields: {
        0: relocs.filter((item) => item.field === 0).length,
        1: relocs.filter((item) => item.field === 1).length,
      },
      effectiveImageBytes: inspected.effectiveImageBytes,
    };
  }
  if (magic === "ZZAP") {
    const inspected = inspectImageBytes(bytes, { role: "any" });
    if (inspected.format !== "ZZAP" || inspected.zap === null) {
      throw new Error("invalid ZZAP image");
    }
    return {
      format: "ZZAP",
      version: inspected.version,
      kind: 1,
      codeBytes: bytes.length - 64,
      steps: inspected.zap.lines.length,
      symbols: [],
      imports: [],
      relocs: [],
      relocFields: { 0: 0, 1: 0 },
      effectiveImageBytes: inspected.effectiveImageBytes,
    };
  }
  if (magic === "ZNB1") {
    const version = bytes.readUInt16LE(4);
    const flags = bytes.readUInt16LE(6);
    const codeLength = bytes.readUInt32LE(8);
    if (version !== 1 || flags !== 0) throw new Error(`bad ZNB1 header version=${version} flags=${flags}`);
    if (codeLength < 1 || 12 + codeLength > bytes.length) throw new Error(`ZNB1 code length ${codeLength} out of bounds`);
    let cursor = 12 + codeLength;
    let symbols = [];
    if (cursor !== bytes.length) {
      if (cursor + 4 > bytes.length) throw new Error("ZNB1 symbol table truncated");
      const count = bytes.readUInt32LE(cursor);
      cursor += 4;
      if (count > 65536) throw new Error(`ZNB1 symbol count ${count} too large`);
      const seen = new Set();
      for (let index = 0; index < count; index += 1) {
        const parsed = readName(bytes, cursor, bytes.length, "ZNB1 symbol");
        const name = parsed.name;
        cursor = parsed.next;
        if (cursor + 4 > bytes.length) throw new Error("ZNB1 symbol offset truncated");
        const offset = bytes.readUInt32LE(cursor);
        cursor += 4;
        if (offset >= codeLength) throw new Error(`ZNB1 symbol ${name} offset ${offset} out of code`);
        if (seen.has(name)) throw new Error(`ZNB1 duplicate export ${name}`);
        seen.add(name);
        symbols.push({ name, offset });
      }
      if (cursor + 8 > bytes.length) throw new Error("ZNB1 trailer truncated");
      const reserved0 = bytes.readUInt32LE(cursor);
      const reserved1 = bytes.readUInt32LE(cursor + 4);
      cursor += 8;
      if (reserved0 !== 0 || reserved1 !== 0) throw new Error("ZNB1 trailing reserved words non-zero");
    }
    if (cursor !== bytes.length) throw new Error(`ZNB1 trailing bytes at ${cursor} of ${bytes.length}`);
    return {
      format: "ZNB1",
      version,
      kind: 1,
      codeBytes: codeLength,
      steps: 0,
      symbols,
      imports: [],
      relocs: [],
      relocFields: { 0: 0, 1: 0 },
    };
  }
  if (magic !== "ZPB1") throw new Error(`unknown image magic ${JSON.stringify(magic)}`);
  if (bytes.length < 16) throw new Error("ZPB1 image too short");
  const version = bytes.readUInt16LE(4);
  const endian = bytes.readUInt16LE(6);
  if (endian !== 1) throw new Error(`ZPB1 unsupported endian ${endian}`);
  if (version !== 1 && version !== 2 && version !== 3) throw new Error(`ZPB1 unsupported version ${version}`);
  const steps = bytes.readUInt32LE(8);
  if (version !== 3) {
    throw new Error(`ZPB1 v${version} has no instruction span for relocation validation`);
  }
  const span = bytes.readUInt32LE(12);
  if (span > bytes.length - 16) throw new Error(`ZPB1 instruction span ${span} exceeds file`);
  let cursor = 16 + span;
  const kind = bytes.readUInt16LE(cursor);
  const flags = bytes.readUInt16LE(cursor + 2);
  if ((kind !== 1 && kind !== 2) || flags !== 0) {
    throw new Error(`ZPB1 bad link directory kind=${kind} flags=${flags}`);
  }
  cursor += 4;
  const exportCount = bytes.readUInt32LE(cursor);
  const importCount = bytes.readUInt32LE(cursor + 4);
  const relocCount = bytes.readUInt32LE(cursor + 8);
  cursor += 12;
  if (exportCount > 65536 || importCount > 65536 || relocCount > 65536) {
    throw new Error(`ZPB1 directory count out of range exports=${exportCount} imports=${importCount} relocs=${relocCount}`);
  }
  const symbols = [];
  const exportNames = new Set();
  for (let index = 0; index < exportCount; index += 1) {
    const parsed = readName(bytes, cursor, bytes.length, "ZPB1 export");
    cursor = parsed.next;
    if (cursor + 4 > bytes.length) throw new Error("ZPB1 export index truncated");
    const site = bytes.readUInt32LE(cursor);
    cursor += 4;
    if (site >= steps) throw new Error(`ZPB1 export ${parsed.name} site ${site} >= steps ${steps}`);
    if (exportNames.has(parsed.name)) throw new Error(`ZPB1 duplicate export ${parsed.name}`);
    exportNames.add(parsed.name);
    symbols.push({ name: parsed.name, index: site });
  }
  const imports = [];
  for (let index = 0; index < importCount; index += 1) {
    const symbol = readName(bytes, cursor, bytes.length, "ZPB1 import symbol");
    cursor = symbol.next;
    const module = readName(bytes, cursor, bytes.length, "ZPB1 import module");
    cursor = module.next;
    if (cursor + 4 > bytes.length) throw new Error("ZPB1 import site truncated");
    const site = bytes.readUInt32LE(cursor);
    cursor += 4;
    if (site >= steps) throw new Error(`ZPB1 import ${symbol.name} site ${site} >= steps ${steps}`);
    if (!/^[A-Za-z0-9_.-]+$/.test(module.name)) throw new Error(`ZPB1 bad module name ${JSON.stringify(module.name)}`);
    imports.push({ name: symbol.name, module: module.name, site });
  }
  const relocs = [];
  const relocFields = { 0: 0, 1: 0 };
  for (let index = 0; index < relocCount; index += 1) {
    if (cursor + 14 > bytes.length) throw new Error("ZPB1 relocation truncated");
    const site = bytes.readUInt32LE(cursor);
    const field = bytes[cursor + 4];
    const pad = bytes[cursor + 5];
    const addend = bytes.readBigInt64LE(cursor + 6);
    cursor += 14;
    if (site >= steps) throw new Error(`ZPB1 relocation site ${site} >= steps ${steps}`);
    if ((field !== 0 && field !== 1) || pad !== 0) {
      throw new Error(`ZPB1 bad relocation field=${field} pad=${pad}`);
    }
    if (field === 0) {
      if (addend <= 0n) throw new Error(`ZPB1 data relocation addend ${String(addend)} not positive`);
    } else if (addend < 0n || addend >= BigInt(steps)) {
      throw new Error(`ZPB1 code relocation addend ${String(addend)} outside steps ${steps}`);
    }
    relocFields[field] += 1;
    relocs.push({ index: site, field, addend });
  }
  if (cursor !== bytes.length) throw new Error(`ZPB1 trailing bytes at ${cursor} of ${bytes.length}`);
  return {
    format: "ZPB1",
    version,
    kind,
    codeBytes: span,
    steps,
    symbols,
    imports,
    relocs,
    relocFields,
  };
}

export function readImageFile(file) {
  return parseProgramImage(fs.readFileSync(file));
}

function listFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function rel(root, file) {
  return path.relative(root, file).split(path.sep).join("/");
}

function checkRootfs(root, problems, summary) {
  const rootDir = path.join(root, "ZerOS-PRO", "Hardware", "Nas", "Root");
  const libDir = path.join(rootDir, "lib");
  const metaPath = path.join(rootDir, ".zeros-meta.json");
  if (!fs.existsSync(metaPath)) {
    problems.push("rootfs .zeros-meta.json missing");
  } else {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf8").replace(/^\uFEFF/, ""));
      if (meta === null || typeof meta !== "object" || Array.isArray(meta)) {
        problems.push("rootfs .zeros-meta.json is not an object");
      }
    } catch {
      problems.push("rootfs .zeros-meta.json is not valid JSON");
    }
  }
  const modules = new Map();
  const requiredRoot = [
    "kernel/start",
    "kernel/init",
    "os/sh",
    "os/display",
    "os/session",
    "bin/ls",
    "bin/true",
    "lib/nic.zdll",
    "lib/time.zdll",
  ];
  for (const name of requiredRoot) {
    if (!fs.existsSync(path.join(rootDir, ...name.split("/")))) {
      problems.push(`rootfs missing required image ${name}`);
    }
  }
  /* Shared libraries first so imports can be resolved against real exports. */
  if (fs.existsSync(libDir)) {
    for (const entry of fs.readdirSync(libDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".zdll")) continue;
      const full = path.join(libDir, entry.name);
      const moduleName = entry.name.slice(0, -".zdll".length);
      try {
        const image = readImageFile(full);
        const sharedLibrary = (image.format === "ZPB1" || image.format === "ZBIN") && image.kind === 2;
        if (!sharedLibrary) {
          problems.push(`rootfs library ${entry.name} is not a shared library (format=${image.format} kind=${image.kind})`);
        }
        modules.set(moduleName, {
          name: moduleName,
          path: `ZerOS-PRO/Hardware/Nas/Root/lib/${entry.name}`,
          sha256: sha256File(full),
          exports: image.symbols.map((item) => item.name),
          image,
        });
      } catch (error) {
        problems.push(`rootfs library ${entry.name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  const binaries = [];
  const addBinary = (full, expected) => {
    if (!fs.existsSync(full)) return null;
    if (!fs.statSync(full).isFile()) return null;
    try {
      const image = readImageFile(full);
      const relative = rel(root, full);
      if (expected.kind !== undefined && image.kind !== expected.kind) {
        const driverZbin = relative.includes("/drivers/") && image.format === "ZBIN" && image.kind === 3;
        if (!driverZbin) {
          problems.push(`${relative} expected link kind ${expected.kind}, got ${image.kind}`);
        }
      }
      if (expected.format !== undefined && image.format !== expected.format) {
        problems.push(`${relative} expected format ${expected.format}, got ${image.format}`);
      }
      binaries.push({ path: relative, image });
      return image;
    } catch (error) {
      problems.push(`${rel(root, full)}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  };
  const walkBinaryDir = (dir, expected, filter = () => true) => {
    const base = path.join(rootDir, dir);
    if (!fs.existsSync(base)) return;
    for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        /* kernel/drv contains pulse-style binaries; recursion is intended. */
        walkBinaryDir(path.join(dir, entry.name).replace(/\\/g, "/"), expected, filter);
        continue;
      }
      if (!entry.isFile() || !filter(entry.name)) continue;
      addBinary(path.join(base, entry.name), expected);
    }
  };
  walkBinaryDir("kernel", {});
  walkBinaryDir("os", {});
  walkBinaryDir("app", {});
  walkBinaryDir("bin", {});
  walkBinaryDir("drivers", { kind: 1 }, (name) => name.endsWith(".zo"));
  for (const [moduleName, info] of modules) {
    /* Shared library exports already validated by parser; keep summary deterministic. */
    info.exports.sort();
  }
  const imports = [];
  const exportNamesByModule = new Map();
  for (const [moduleName, info] of modules) {
    exportNamesByModule.set(moduleName, new Set(info.exports));
    for (const imported of info.image.imports) {
      imports.push({ from: info.path, ...imported });
    }
  }
  for (const item of binaries) {
    for (const imported of item.image.imports) {
      imports.push({ from: item.path, ...imported });
    }
  }
  const unresolved = [];
  for (const imported of imports) {
    const module = modules.get(imported.module);
    if (module === undefined) {
      unresolved.push(`${imported.from}: module /lib/${imported.module}.zdll missing for ${imported.name}`);
    } else if (!exportNamesByModule.get(imported.module)?.has(imported.name)) {
      unresolved.push(`${imported.from}: /lib/${imported.module}.zdll does not export ${imported.name}`);
    }
  }
  for (const item of unresolved) problems.push(item);
  const firmware = {};
  for (const name of ["Logo", "Bios", "Load"]) {
    const full = path.join(root, "Toolchain", "Zap", name);
    if (!fs.existsSync(full)) {
      problems.push(`firmware image Toolchain/Zap/${name} missing`);
      continue;
    }
    try {
      const image = readImageFile(full);
      if (image.format !== "ZPB1" && image.format !== "ZNB1" && image.format !== "ZBIN" && image.format !== "ZZAP") {
        throw new Error("not a ZAP image");
      }
      if (image.kind !== 1) throw new Error(`expected executable kind 1, got ${image.kind}`);
      firmware[name] = {
        format: image.format,
        version: image.version,
        bytes: fs.statSync(full).size,
        sha256: sha256File(full),
        relocations: image.relocs.length,
      };
    } catch (error) {
      problems.push(`firmware Toolchain/Zap/${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  let relocTotal = 0;
  let field0 = 0;
  let field1 = 0;
  for (const item of binaries) {
    relocTotal += item.image.relocs.length;
    field0 += item.image.relocFields[0];
    field1 += item.image.relocFields[1];
  }
  for (const info of modules.values()) {
    relocTotal += info.image.relocs.length;
    field0 += info.image.relocFields[0];
    field1 += info.image.relocFields[1];
  }
  const moduleClosure = [...modules.values()]
    .map((info) => ({ name: info.name, path: info.path, sha256: info.sha256, exports: info.exports }))
    .sort((left, right) => left.name.localeCompare(right.name, "en"));
  const dependencyDigest = sha256Bytes(Buffer.from(JSON.stringify(moduleClosure), "utf8"));
  summary.rootfs = {
    requiredMissing: requiredRoot.filter((name) => !fs.existsSync(path.join(rootDir, ...name.split("/")))),
    executableImages: binaries.length,
    sharedLibraries: modules.size,
    imports: imports.length,
    unresolvedImports: unresolved.length,
    firmware,
  };
  summary.binaries = {
    validated: binaries.length + modules.size,
    relocations: relocTotal,
    field0,
    field1,
    imports: imports.length,
    exports: [...modules.values()].reduce((sum, info) => sum + info.exports.length, 0),
  };
  summary.relocation = { total: relocTotal, data: field0, code: field1, valid: unresolved.length === 0 };
  summary.dependencyClosure = {
    modules: moduleClosure.length,
    imports: imports.length,
    unresolved: unresolved.length,
    digest: dependencyDigest,
    closure: moduleClosure,
  };
}

/** Validate protocol registry + active docs/schemas + format registry and compute a stable fingerprint. */
export function computeProtocolFingerprint(rootInput) {
  const root = path.resolve(rootInput);
  const protocolRoot = path.join(root, "Documents", "Protocol");
  const registryPath = path.join(protocolRoot, "protocols.json");
  if (!fs.existsSync(registryPath)) return null;
  const bytes = fs.readFileSync(registryPath);
  let registry;
  try {
    registry = JSON.parse(bytes.toString("utf8"));
  } catch {
    return { ok: false, error: "protocols.json is not valid JSON", problems: ["protocols.json is not valid JSON"] };
  }
  const problems = [];
  if (typeof registry.schema !== "string" || !registry.schema.startsWith("zeros.protocol.registry/")) {
    problems.push(`unexpected protocol registry schema ${JSON.stringify(registry.schema)}`);
  }
  if (!Array.isArray(registry.protocols)) {
    return { ok: false, error: "protocols.json has no protocols array", problems: ["protocols.json has no protocols array"] };
  }
  const canonical = [];
  for (const item of registry.protocols) {
    if (item === null || typeof item !== "object") {
      problems.push("protocols array contains non-object");
      continue;
    }
    const id = typeof item.id === "string" ? item.id : "";
    const document = typeof item.document === "string" ? item.document : "";
    const documentSha256 = typeof item.documentSha256 === "string" ? item.documentSha256 : "";
    const schema = item.schema !== null && typeof item.schema === "object" ? item.schema : {};
    const schemaPath = typeof schema.path === "string" ? schema.path : "";
    const schemaSha256 = typeof schema.sha256 === "string" ? schema.sha256 : "";
    if (id.length === 0) problems.push("protocol missing id");
    if (!safeRelative(document)) problems.push(`${id || "?"}: unsafe protocol document path ${JSON.stringify(document)}`);
    if (!safeRelative(schemaPath)) problems.push(`${id || "?"}: unsafe protocol schema path ${JSON.stringify(schemaPath)}`);
    const docFull = path.join(protocolRoot, ...document.split("/"));
    if (!fs.existsSync(docFull) || !fs.statSync(docFull).isFile()) {
      problems.push(`${id || "?"}: protocol document missing ${document}`);
    } else if (sha256File(docFull) !== documentSha256) {
      problems.push(`${id || "?"}: documentSha256 mismatch ${document}`);
    }
    if (schemaPath.length > 0) {
      const schemaFull = path.join(root, ...schemaPath.split("/"));
      if (!fs.existsSync(schemaFull) || !fs.statSync(schemaFull).isFile()) {
        problems.push(`${id || "?"}: protocol schema missing ${schemaPath}`);
      } else {
        const schemaBytes = fs.readFileSync(schemaFull);
        if (sha256Bytes(schemaBytes) !== schemaSha256) {
          problems.push(`${id || "?"}: schema sha256 mismatch ${schemaPath}`);
        }
        try {
          const schemaJson = JSON.parse(schemaBytes.toString("utf8"));
          if (schemaJson.id !== id) problems.push(`${id || "?"}: schema id ${JSON.stringify(schemaJson.id)} mismatch`);
          if (schemaJson.document !== document) problems.push(`${id || "?"}: schema document mismatch`);
          if (typeof schemaJson.documentSha256 === "string" && schemaJson.documentSha256 !== documentSha256) {
            problems.push(`${id || "?"}: schema documentSha256 mismatch`);
          }
        } catch {
          problems.push(`${id || "?"}: schema JSON invalid`);
        }
      }
    } else {
      problems.push(`${id || "?"}: protocol schema path missing`);
    }
    canonical.push({
      id,
      document,
      documentSha256,
      schemaPath,
      schemaVersion: Number.isInteger(schema.version) ? schema.version : 0,
      schemaSha256,
    });
  }
  canonical.sort((left, right) => left.id.localeCompare(right.id, "en"));
  const tombstones = Array.isArray(registry.tombstones) ? registry.tombstones : [];
  const canonicalTombstones = tombstones.map((item) => ({
    id: typeof item?.id === "string" ? item.id : "",
    document: typeof item?.document === "string" ? item.document : "",
    schemaSha256: typeof item?.schemaSha256 === "string" ? item.schemaSha256 : "",
    replacedBy: typeof item?.replacedBy === "string" ? item.replacedBy : "",
    withdrawnIn: typeof item?.withdrawnIn === "string" ? item.withdrawnIn : "",
  })).sort((left, right) => left.id.localeCompare(right.id, "en"));
  const formatsPath = path.join(protocolRoot, "Software", "formats.json");
  let formatsSha256 = null;
  if (!fs.existsSync(formatsPath)) {
    problems.push("software formats registry Documents/Protocol/Software/formats.json missing");
  } else {
    const formatBytes = fs.readFileSync(formatsPath);
    formatsSha256 = sha256Bytes(formatBytes);
    try {
      const formats = JSON.parse(formatBytes.toString("utf8"));
      if (!Array.isArray(formats.formats) || formats.formats.length === 0) {
        problems.push("software formats registry has no formats");
      } else {
        for (const format of formats.formats) {
          if (typeof format.spec !== "string" || !safeRelative(format.spec)) {
            problems.push(`software format ${String(format.id)} has unsafe spec path`);
            continue;
          }
          const specPath = path.join(protocolRoot, "Software", ...format.spec.split("/"));
          if (!fs.existsSync(specPath)) problems.push(`software format ${String(format.id)} spec missing ${format.spec}`);
          else if (typeof format.magic === "string" && !fs.readFileSync(specPath, "utf8").includes(format.magic)) {
            problems.push(`software format ${String(format.id)} spec does not mention ${format.magic}`);
          }
        }
      }
    } catch {
      problems.push("software formats registry is not valid JSON");
    }
  }
  const canonicalRegistry = {
    protocols: canonical,
    tombstones: canonicalTombstones,
    formatsSha256,
  };
  return {
    ok: problems.length === 0,
    problems,
    registrySha256: sha256Bytes(bytes),
    count: canonical.length,
    tombstoneCount: canonicalTombstones.length,
    formatsSha256,
    fingerprint: sha256Bytes(Buffer.from(JSON.stringify(canonicalRegistry), "utf8")),
  };
}

function checkLanguageTools(root, version, problems, summary) {
  const toolsDir = path.join(root, "Compiler", "ObrLanguageTools");
  const packagePath = path.join(toolsDir, "package.json");
  if (!fs.existsSync(packagePath)) {
    problems.push("language tools package.json missing");
    return;
  }
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(packagePath, "utf8"));
  } catch {
    problems.push("language tools package.json invalid JSON");
    return;
  }
  if (pkg.name !== "objective-r-file-support" || pkg.publisher !== "kitepromiss") {
    problems.push(`unexpected language tools identity ${String(pkg.publisher)}.${String(pkg.name)}`);
  }
  const vsixName = `${pkg.name}-${pkg.version}.vsix`;
  const vsixPath = path.join(toolsDir, vsixName);
  if (!fs.existsSync(vsixPath)) {
    problems.push(`language tools VSIX missing ${vsixName}`);
    return;
  }
  const sdkVsix = path.join(root, "SDK", "language-tools", vsixName);
  const vsixSha = sha256File(vsixPath);
  if (!fs.existsSync(sdkVsix)) {
    problems.push(`SDK language tools VSIX missing ${vsixName}`);
  } else if (sha256File(sdkVsix) !== vsixSha) {
    problems.push("SDK language tools VSIX differs from Compiler/ObrLanguageTools copy");
  }
  let listing;
  try {
    listing = readZipDirectory(vsixPath);
    for (const problem of listing.problems) problems.push(`language tools VSIX: ${problem}`);
  } catch (error) {
    problems.push(`language tools VSIX: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  const entries = new Set(listing.entries.filter((entry) => entry.kind === "file").map((entry) => entry.name));
  const requiredEntries = [
    "extension.vsixmanifest",
    "[Content_Types].xml",
    "extension/package.json",
    `extension/${String(pkg.main ?? "").replace(/^\.\//, "")}`,
    "extension/language.json",
    "extension/theme.json",
    "extension/syntaxes/obr.tmLanguage.json",
    "extension/syntaxes/mr.tmLanguage.json",
    "extension/syntaxes/zap.tmLanguage.json",
  ];
  for (const name of requiredEntries) {
    if (!entries.has(name)) problems.push(`language tools VSIX missing ${name}`);
  }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-vsix-check-"));
  try {
    execFileSync("tar.exe", ["-xf", vsixPath, "-C", temp], { stdio: "pipe" });
    const innerPackagePath = path.join(temp, "extension", "package.json");
    if (fs.existsSync(innerPackagePath)) {
      const inner = JSON.parse(fs.readFileSync(innerPackagePath, "utf8"));
      if (inner.scripts !== undefined) problems.push("language tools VSIX includes package scripts");
      if (inner.name !== pkg.name || inner.version !== pkg.version || inner.publisher !== pkg.publisher) {
        problems.push("language tools VSIX manifest identity differs from source package.json");
      }
      const main = typeof inner.main === "string" ? inner.main.replace(/^\.\//, "") : "";
      if (!main || !entries.has(`extension/${main}`)) problems.push(`language tools VSIX main missing ${main}`);
      const contrib = inner.contributes ?? {};
      for (const language of contrib.languages ?? []) {
        if (typeof language.configuration === "string" && !entries.has(`extension/${language.configuration.replace(/^\.\//, "")}`)) {
          problems.push(`language tools VSIX missing language config ${language.configuration}`);
        }
      }
      for (const grammar of contrib.grammars ?? []) {
        if (typeof grammar.path === "string" && !entries.has(`extension/${grammar.path.replace(/^\.\//, "")}`)) {
          problems.push(`language tools VSIX missing grammar ${grammar.path}`);
        }
      }
      const theme = contrib.iconThemes?.[0];
      if (theme !== undefined && typeof theme.path === "string") {
        const themePath = path.join(temp, "extension", theme.path);
        if (!fs.existsSync(themePath)) {
          problems.push(`language tools VSIX missing theme ${theme.path}`);
        } else {
          try {
            const themeJson = JSON.parse(fs.readFileSync(themePath, "utf8"));
            for (const def of Object.values(themeJson.iconDefinitions ?? {})) {
              if (typeof def?.iconPath === "string") {
                const clean = def.iconPath.replace(/^\.\//, "");
                if (!entries.has(`extension/${clean}`)) problems.push(`language tools VSIX missing icon ${clean}`);
              }
            }
          } catch {
            problems.push("language tools VSIX theme.json invalid");
          }
        }
      }
    } else {
      problems.push("language tools VSIX extension/package.json missing after extraction");
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
  summary.languageTools = {
    name: pkg.name,
    version: pkg.version,
    vsix: vsixName,
    sha256: vsixSha,
    entries: listing.entries.length,
    files: listing.fileCount,
    directories: listing.directoryCount,
    sdkCopyMatches: fs.existsSync(sdkVsix) && sha256File(sdkVsix) === vsixSha,
  };
}

function checkSdk(root, version, problems, summary) {
  const sdkDir = path.join(root, "SDK");
  const manifestPath = path.join(sdkDir, "SDK-MANIFEST.json");
  if (!fs.existsSync(manifestPath)) {
    problems.push("SDK/SDK-MANIFEST.json missing");
    return;
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch {
    problems.push("SDK/SDK-MANIFEST.json invalid JSON");
    return;
  }
  if (manifest.schema !== "zeros.sdk.manifest/1") problems.push(`SDK manifest schema ${String(manifest.schema)}`);
  if (manifest.version !== version) problems.push(`SDK manifest version ${String(manifest.version)} != release ${version}`);
  if (!Array.isArray(manifest.files)) {
    problems.push("SDK manifest files missing");
    return;
  }
  const expected = new Map(manifest.files.map((entry) => [entry.path, entry]));
  const actualFiles = [];
  const actualDirs = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const relative = path.relative(sdkDir, full).split(path.sep).join("/");
      if (relative === "SDK-MANIFEST.json") continue;
      if (entry.isDirectory()) {
        actualDirs.push(relative);
        walk(full);
      } else if (entry.isFile()) {
        actualFiles.push(relative);
      } else {
        problems.push(`SDK special entry ${relative}`);
      }
    }
  };
  walk(sdkDir);
  actualFiles.sort((left, right) => left.localeCompare(right, "en"));
  actualDirs.sort((left, right) => left.localeCompare(right, "en"));
  if (actualFiles.length !== expected.size) problems.push(`SDK file count ${actualFiles.length} != manifest ${expected.size}`);
  for (const name of actualFiles) {
    const entry = expected.get(name);
    if (entry === undefined) {
      problems.push(`SDK extra file ${name}`);
      continue;
    }
    const full = path.join(sdkDir, ...name.split("/"));
    const size = fs.statSync(full).size;
    const digest = sha256File(full);
    if (size !== entry.size) problems.push(`SDK size mismatch ${name}`);
    if (digest !== entry.sha256) problems.push(`SDK sha256 mismatch ${name}`);
  }
  for (const name of expected.keys()) {
    if (!actualFiles.includes(name)) problems.push(`SDK missing file ${name}`);
  }
  const manifestDirs = Array.isArray(manifest.directories) ? manifest.directories : [];
  if (JSON.stringify(manifestDirs) !== JSON.stringify(actualDirs)) {
    problems.push("SDK directory list mismatch");
  }
  const hash = crypto.createHash("sha256");
  for (const name of actualFiles) {
    const full = path.join(sdkDir, ...name.split("/"));
    hash.update(`${sha256File(full)}  ${name}\n`);
  }
  const treeSha = hash.digest("hex");
  if (manifest.treeSha256 !== treeSha) problems.push(`SDK tree digest ${treeSha} != ${String(manifest.treeSha256)}`);
  if (manifest.languageTools?.vsixSha256 !== undefined) {
    const sdkVsix = path.join(sdkDir, "language-tools", `${manifest.languageTools.name ?? "objective-r-file-support"}-${manifest.languageTools.version ?? "1.0.0"}.vsix`);
    if (!fs.existsSync(sdkVsix) || sha256File(sdkVsix) !== manifest.languageTools.vsixSha256) {
      problems.push("SDK manifest languageTools.vsixSha256 mismatch");
    }
  }
  for (const required of ["bin/obrc.exe", "bin/obrld.exe", "bin/obrar.exe", "include/memory.mr", "lib/obr/sys/nas.mr"]) {
    if (!fs.existsSync(path.join(sdkDir, ...required.split("/")))) problems.push(`SDK missing ${required}`);
  }
  for (const exe of ["obrc.exe", "obrld.exe", "obrar.exe"]) {
    const sdkExe = path.join(sdkDir, "bin", exe);
    const relExe = path.join(root, "Compiler", "ObrCompiler", exe);
    if (fs.existsSync(sdkExe) && fs.existsSync(relExe) && sha256File(sdkExe) !== sha256File(relExe)) {
      problems.push(`SDK ${exe} differs from Compiler/ObrCompiler/${exe}`);
    }
  }
  summary.sdk = {
    version: manifest.version,
    files: manifest.files.length,
    directories: manifestDirs.length,
    treeSha256: treeSha,
    headers: actualFiles.filter((name) => name.startsWith("include/") && name.endsWith(".mr")).length,
    libraryFiles: actualFiles.filter((name) => name.startsWith("lib/")).length,
    docsFiles: actualFiles.filter((name) => name.startsWith("docs/")).length,
    languageToolsVsixSha256: manifest.languageTools?.vsixSha256 ?? null,
  };
}

function checkRelocationScan(root, problems, summary) {
  const files = ["Start-ZerOS.ps1", "Start-ZerOS.bat"];
  const leaks = [];
  let scanned = 0;
  for (const relative of files) {
    const full = path.join(root, relative);
    if (!fs.existsSync(full)) continue;
    scanned += 1;
    const text = fs.readFileSync(full, "utf8");
    const drivePath = /(?<![A-Za-z])[A-Za-z]:[\\/][^\s"'`)]*/.exec(text);
    if (drivePath !== null) {
      leaks.push(`${relative}: absolute path ${drivePath[0]}`);
    }
    if (relative === "Start-ZerOS.ps1" && !text.includes("Find-Root")) {
      leaks.push(`${relative}: missing dynamic Find-Root resolution`);
    }
    if (relative === "Start-ZerOS.bat" && !text.includes("%~dp0")) {
      leaks.push(`${relative}: missing %~dp0 script-relative launch`);
    }
  }
  const forbiddenEnv = process.env.ZEROS_RELEASE_FORBIDDEN_PATHS ?? "";
  for (const raw of forbiddenEnv.split(path.delimiter).map((item) => item.trim()).filter(Boolean)) {
    const needle = path.resolve(raw);
    for (const relative of ["SDK/SDK-MANIFEST.json", "RELEASE-MANIFEST.json", "Start-ZerOS.ps1", "Start-ZerOS.bat"]) {
      const full = path.join(root, relative);
      if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue;
      if (full.endsWith(".json")) continue;
      const text = fs.readFileSync(full, "utf8");
      if (text.includes(needle) || text.includes(needle.replace(/\\/g, "/"))) {
        leaks.push(`${relative}: leaks source path ${needle}`);
      }
    }
  }
  for (const leak of leaks) problems.push(`relocation: ${leak}`);
  summary.relocationScan = { filesScanned: scanned, leakedPaths: leaks.length };
}

export function verifyReleaseIntegrity(stageDirInput, options = {}) {
  const root = path.resolve(stageDirInput);
  const problems = [];
  const summary = {};
  try {
    checkRootfs(root, problems, summary);
  } catch (error) {
    problems.push(`rootfs check failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  let protocol = null;
  try {
    protocol = computeProtocolFingerprint(root);
    if (protocol === null) {
      problems.push("Documents/Protocol/protocols.json missing");
    } else {
      for (const problem of protocol.problems ?? []) problems.push(`protocol: ${problem}`);
      summary.protocol = {
        count: protocol.count ?? 0,
        tombstoneCount: protocol.tombstoneCount ?? 0,
        registrySha256: protocol.registrySha256 ?? null,
        formatsSha256: protocol.formatsSha256 ?? null,
        fingerprint: protocol.fingerprint ?? null,
      };
    }
  } catch (error) {
    problems.push(`protocol check failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    checkLanguageTools(root, options.version ?? "1.0.0", problems, summary);
  } catch (error) {
    problems.push(`language tools check failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    checkSdk(root, options.version ?? "1.0.0", problems, summary);
  } catch (error) {
    problems.push(`SDK check failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    checkRelocationScan(root, problems, summary);
  } catch (error) {
    problems.push(`relocation scan failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  summary.schema = "zeros.release.integrity/1";
  summary.ok = problems.length === 0;
  summary.problems = problems;
  return { ok: problems.length === 0, problems, summary, protocol };
}
