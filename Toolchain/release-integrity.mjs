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
import { extractZip, readZipDirectory } from "./release-zip.mjs";
import { inspectImageBytes } from "./image-contract-host.mjs";
import { FirmwareStages, inspectProvisionedImages, isInstalledImagePath } from "../ZerOS-PRO/Hardware/Nas/Server/provision-images.mjs";

export const ReleaseGuestImages = {
  exec: ["kernel/start", "os/sh", "bin/login", "bin/term", "bin/ime", "bin/ls", "bin/true"],
  library: ["nic", "time", "obr.input", "obr.input.layout", "obr.term.key", "obr.keymap", "obr.clipboard", "obr.ime"]
    .map(module => `lib/${module}.zdll`),
};

const guestVolume = "ZerOS-PRO/Hardware/Nas/Root";
const seedDirectory = "ZerOS-PRO/Resource/Etc";
const accountSeeds = new Set(["etc/passwd", "etc/shadow", "etc/group", "etc/sudoers"]);
const retiredImages = new Set(["ZPB1", "ZNB1", "ZLO1", "ZLA1", "ZZAP"]);
const privateName = /^(?:\.rime|rime|\.ime(?:-.*)?|\.ssh|\.gnupg|\.npmrc|\.netrc|\.env(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?|user\.db|installation\.yaml|user\.yaml|[^/]+\.(?:dict\.yaml|userdb(?:\.txt)?|rime(?:db)?|ime|table\.bin|prism\.bin|reverse\.bin|key|pfx|p12|ppk))$/i;
const runtimeData = /^(?:home|root|temp|tmp|var\/(?:log|tmp))(?:\/|$)/i;
const runtimeDirectories = new Set(["home", "home/root", "home/guest", "temp", "tmp", "var/log", "var/tmp"]);
const diagnosticName = /^(?:big512\.bin|zxd2-data\.txt|boot\.log|crash\.log|start\.p0)$/i;
const localDirs = new Set([".git", ".cache", ".cursor", ".vscode", ".idea", ".vs", ".vite", ".vite-temp", "__pycache__"]);
const intermediate = /\.(?:iso|o|obj|pdb|ilk|exp|zap|zla|zlo|debug|pyc|pyo|tar\.gz|tgz|zip|log)(?:\.sha256)?$/i;
const compilerProduct = /^Compiler\/ObrCompiler\/(?:obrc|obrld|obrar|zbin-tool|zcp3-tool)\.exe$|^Compiler\/ObrCompiler\/(?:libgcc_s_seh-1|libstdc\+\+-6|libwinpthread-1)\.dll$/i;
const privateKey = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/u;

function filePrefix(file) {
  const fd = fs.openSync(file, "r");
  try {
    const bytes = Buffer.allocUnsafe(8192);
    return bytes.subarray(0, fs.readSync(fd, bytes));
  } finally {
    fs.closeSync(fd);
  }
}

function payloadProblem(name, stat, prefix, guestPath = null) {
  const parts = name.split("/");
  const base = parts.at(-1);
  if (parts.some(part => /^\.zeros-private\.json(?:\.cache)?(?:\.tmp-.*)?$/i.test(part))) return "private data in volume metadata";
  if (parts.some(part => privateName.test(part) || /[<>:"|?*\x00-\x1f\\]|[ .]$/u.test(part))) return "private data or unsupported Windows path";
  if (guestPath !== null && runtimeData.test(guestPath) && (!stat.isDirectory() || !runtimeDirectories.has(guestPath))) return "guest runtime data";
  if (diagnosticName.test(base)) return "diagnostic-only ZXD2 fixture or runtime residue";
  if (!stat.isFile()) return null;
  const publicCa = name === `${seedDirectory}/ssl/ca-bundle.pem` || guestPath === "etc/ssl/certs/ca-bundle.pem";
  if (/\.pem$/i.test(base) && !publicCa) return "local credential data";
  const magic = prefix.toString("latin1", 0, 4);
  if (retiredImages.has(magic)) return "retired image (expected a ZBIN image at executable paths)";
  // imeLoadFinish checks little-endian 0x31454D49, independent of the index filename.
  if (magic === "IME1" || magic === "ZIM1" || /^data\.idx$/i.test(base)) return "input method index data";
  const text = prefix.toString("utf8");
  if (privateKey.test(text)) return "local credential data";
  if (/^\s*#\s*Rime dictionary\b/im.test(text) ||
      /(?:^|\n)---[^\S\r\n]*\r?\n[\s\S]*?\n(?:sort:\s*(?:by_weight|original)|use_preset_vocabulary:|import_tables:)/i.test(text)) return "input method dictionary data";
  if (intermediate.test(base) || guestPath === null && /\.(?:zo|zbin|zdll)$/i.test(base)) return "build or test residue";
  if (guestPath !== null && magic === "ZBIN" && prefix.length >= 8 && prefix.readUInt16LE(6) > 3) return "non-loadable guest build artifact";
  if (magic === "ZBIN" && (guestPath === null ? !/^Toolchain\/Zap\/(?:Logo|Bios|Load)$/u.test(name) :
    !isInstalledImagePath(guestPath))) return "unexpected compiled guest image";
  return null;
}

function visitReleaseTree(root, relative, visit, exclude = () => false) {
  if (exclude(relative)) return;
  const full = path.join(root, relative);
  const stat = fs.lstatSync(full);
  if (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)) throw new Error("release input contains a link or special entry");
  if (visit(full, relative, stat) !== false && stat.isDirectory()) {
    for (const name of fs.readdirSync(full).sort()) visitReleaseTree(root, relative ? `${relative}/${name}` : name, visit, exclude);
  }
}

export function copyReleaseSources(repo, target, { products = false, guest } = {}) {
  const excludedRoots = [target, guest, process.env.ZEROS_GUEST_ROOT].filter(Boolean).map(dir => rel(repo, path.resolve(dir)).toLowerCase());
  const exclude = name => {
    const lower = name.toLowerCase();
    return excludedRoots.includes(lower) || lower === guestVolume.toLowerCase() || lower === "toolchain/zap" ||
      /^(?:compiler\/installer\/(?:out|work)|compiler\/obrcompiler\/(?:build|build-lib|next|out)|zeros-pro\/hardware\/nic\/server\/target)$/i.test(name) ||
      name.split("/").some(part => localDirs.has(part.toLowerCase()) || part.toLowerCase() === "dev") ||
      (!products && lower === "toolchain/dist");
  };
  const entries = ["Documents", "Driver", "Toolchain", "ZerOS-PRO", "LICENSE", "README.md", "package.json", "eslint.config.js",
    ...(products ? ["Compiler/Debugger", "Compiler/ObrCompiler", "Compiler/ObrLanguageTools"] : ["Compiler", "Release"])];
  for (const entry of entries) visitReleaseTree(repo, entry, (file, name, stat) => {
    if (payloadProblem(name, stat, Buffer.alloc(0)) || /(?:^|\/)(?:home|\.local\/share)(?:\/|$)/i.test(name)) return false;
    if (stat.isFile()) {
      const prefix = filePrefix(file);
      if (payloadProblem(name, stat, prefix)) return false;
      if (name === `${seedDirectory}/ssl/ca-bundle.pem` && privateKey.test(fs.readFileSync(file, "utf8"))) return false;
      if (/\.vsix$/i.test(name) || /^Compiler\/ObrCompiler\/(?:obrc|obrld|obrar|zbin-tool|zcp3-tool)$/i.test(name)) return;
      const bundled = /^Toolchain\/node_modules\//.test(name) || products && compilerProduct.test(name);
      if (!bundled && (/\.(?:exe|dll|so|zbin|zdll|zo)$/i.test(name) || prefix.toString("latin1", 0, 2) === "MZ" ||
          prefix.toString("latin1", 0, 4) === "\x7fELF")) return;
    }
    const dest = path.join(target, name);
    if (stat.isDirectory()) fs.mkdirSync(dest, { recursive: true });
    else {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(file, dest);
    }
  }, exclude);
}

function checkPayload(root, { guest = false, seedRoot } = {}) {
  const problems = new Set();
  try {
    visitReleaseTree(root, "", (file, name, stat) => {
      if (!name) return;
      const guestPath = guest ? name : name.toLowerCase().startsWith(`${guestVolume.toLowerCase()}/`) ? name.slice(guestVolume.length + 1) : null;
      const problem = payloadProblem(name, stat, Buffer.alloc(0), guestPath) ??
        (stat.isFile() ? payloadProblem(name, stat, filePrefix(file), guestPath) : null);
      if (problem) problems.add(problem === "retired image (expected a ZBIN image at executable paths)" && guestPath?.startsWith("bin/") ?
        `${guestPath}: expected a ZBIN image (retired image)` : problem);
      if (problem) return false;
      const caBundle = guestPath === "etc/ssl/certs/ca-bundle.pem";
      const account = accountSeeds.has(guestPath?.toLowerCase());
      if (stat.isFile() && (caBundle || name === `${seedDirectory}/ssl/ca-bundle.pem`) && privateKey.test(fs.readFileSync(file, "utf8"))) {
        problems.add("local credential data in public CA bundle");
      }
      if (stat.isFile() && seedRoot && (account || caBundle)) {
        const seed = path.join(seedRoot, seedDirectory, caBundle ? "ssl/ca-bundle.pem" : path.basename(guestPath.toLowerCase()));
        if (!fs.lstatSync(seed, { throwIfNoEntry: false })?.isFile() || sha256File(file) !== sha256File(seed)) {
          problems.add(caBundle ? "guest public CA bundle differs from source seed" : "guest account database differs from source seed");
        }
      }
      if (stat.isFile() && guestPath === ".zeros-meta.json") {
        let metadata;
        try { metadata = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/u, "")); }
        catch { problems.add("guest volume metadata is invalid JSON"); }
        for (const key of Object.keys(metadata ?? {})) {
          const relative = key.replace(/^\//u, "");
          if (runtimeData.test(relative) && !runtimeDirectories.has(relative)) problems.add("guest metadata contains runtime data");
        }
      }
      if (!guest && guestPath === null && /(?:^|\/)(?:home|\.local\/share)(?:\/|$)/i.test(name)) problems.add("source contains user home data");
      if (!guest && guestPath === null && stat.isFile() && /\.vsix$/i.test(name) &&
          !/^(?:Compiler\/ObrLanguageTools|SDK\/language-tools)\/objective-r-file-support-[\w.-]+\.vsix$/u.test(name)) {
        problems.add("unexpected VSIX artifact");
      }
    });
  } catch (error) {
    problems.add(error.code === "ENOENT" ? "release payload missing" : error.code ? "release payload unreadable" : error.message);
  }
  return [...problems];
}

export function inspectReleaseGuest(root, { seedRoot } = {}) {
  const payload = checkPayload(root, { guest: true, seedRoot });
  if (payload.length) return { ok: false, problems: payload, checked: 0, formats: {}, requiredMissing: [], requiredChecked: false };
  // Use provisioning for the full image/role/dependency and driver index scan.
  // The release boot set is the terminal-based layout listed above.
  const inspected = inspectProvisionedImages(root, { required: false });
  const requiredMissing = Object.values(ReleaseGuestImages).flat()
    .filter(name => !fs.statSync(path.join(root, name), { throwIfNoEntry: false })?.isFile());
  const problems = [...inspected.problems, ...requiredMissing.map(name => `required image missing: ${name}`)];
  return { ...inspected, ok: problems.length === 0, problems, requiredMissing, requiredChecked: true };
}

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

/** Release payloads use ZBIN; delegate structural and optional load-role checks to ImageContract. */
export function parseProgramImage(bytes, options = {}) {
  const octets = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (octets.toString("latin1", 0, 4) !== "ZBIN") throw new Error("expected a ZBIN image");
  const inspected = inspectImageBytes(octets, options);
  if (inspected.format !== "ZBIN" || inspected.zbin === null) throw new Error("invalid ZBIN image");
  const zbin = inspected.zbin;
  const symbols = zbin.exports.map(item => ({ name: item.name, index: item.sectionIndex ?? 0 }));
  const imports = zbin.imports.map(item => ({ name: item.name, module: item.moduleName ?? "" }));
  const relocs = zbin.relocations.map(item => ({
    index: item.sectionIndex,
    field: item.sectionType === 1 ? 1 : 0,
    addend: item.addend,
  }));
  const codeBytes = Number(zbin.sections.find(section => section.type === 1)?.fileSize ?? 0n);
  return {
    format: inspected.format,
    version: inspected.version,
    kind: inspected.kind,
    codeBytes,
    steps: codeBytes / 16,
    symbols,
    imports,
    relocs,
    relocFields: {
      0: relocs.filter(item => item.field === 0).length,
      1: relocs.filter(item => item.field === 1).length,
    },
    effectiveImageBytes: inspected.effectiveImageBytes,
  };
}

export function readImageFile(file, options) {
  return parseProgramImage(fs.readFileSync(file), options);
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
  const contract = inspectReleaseGuest(rootDir, { seedRoot: root });
  for (const problem of contract.problems) problems.push(`image: ${problem}`);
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
  /* Shared libraries first so imports can be resolved against real exports. */
  if (fs.existsSync(libDir)) {
    for (const entry of fs.readdirSync(libDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".zdll")) continue;
      const full = path.join(libDir, entry.name);
      const moduleName = entry.name.slice(0, -".zdll".length);
      try {
        const image = readImageFile(full);
        if (image.kind !== 2) continue;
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
  const addBinary = (full, expectedKind) => {
    try {
      const image = readImageFile(full);
      if (image.kind === expectedKind) binaries.push({ path: rel(root, full), image });
    } catch { /* The provisioning contract reports malformed files and role errors. */ }
  };
  const walkBinaryDir = (dir, filter = () => true) => {
    const base = path.join(rootDir, dir);
    if (!fs.existsSync(base)) return;
    const expectedKind = dir === "kernel/drv" || dir.startsWith("kernel/drv/") ||
      dir === "drivers" || dir.startsWith("drivers/") ? 3 : 1;
    for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        walkBinaryDir(`${dir}/${entry.name}`, filter);
        continue;
      }
      if (!entry.isFile() || /\.(?:debug|manifest|json|obrmeta|drvmeta)$/u.test(entry.name) || !filter(entry.name)) continue;
      addBinary(path.join(base, entry.name), expectedKind);
    }
  };
  for (const dir of ["kernel", "os", "app", "bin"]) walkBinaryDir(dir);
  walkBinaryDir("drivers", name => name.endsWith(".zo"));
  for (const info of modules.values()) {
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
  const zapDir = path.join(root, "Toolchain", "Zap");
  if (fs.existsSync(zapDir)) {
    for (const entry of fs.readdirSync(zapDir, { withFileTypes: true })) {
      if (!entry.isFile() || !FirmwareStages.includes(entry.name)) problems.push(`unexpected firmware payload Toolchain/Zap/${entry.name}`);
    }
  }
  for (const name of FirmwareStages) {
    const full = path.join(zapDir, name);
    if (!fs.existsSync(full)) {
      problems.push(`firmware image Toolchain/Zap/${name} missing`);
      continue;
    }
    try {
      const image = readImageFile(full, { role: "exec" });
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
    requiredMissing: contract.requiredMissing,
    executableImages: binaries.filter(item => item.image.kind === 1).length,
    driverImages: binaries.filter(item => item.image.kind === 3).length,
    checkedImages: contract.checked,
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
  summary.relocation = { total: relocTotal, data: field0, code: field1, valid: contract.ok && unresolved.length === 0 };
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

function checkLanguageTools(root, problems, summary) {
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
  const listing = inspectLanguageToolsArchive(toolsDir, pkg, vsixPath, problems);
  if (!listing) return;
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

export function inspectLanguageToolsArchive(toolsDir, pkg, vsixPath, problems) {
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
    "extension/src/compiler.js",
    "extension/src/preview.js",
    "extension/src/protocolConstants.generated.js",
    "extension/codecs/zbinView.js",
    "extension/codecs/debugSidecar.js",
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
    extractZip(vsixPath, temp);
    for (const problem of checkPayload(temp)) problems.push(`language tools VSIX: ${problem}`);
    for (const dir of ["src", "codecs"]) {
      const source = listFiles(path.join(toolsDir, dir));
      const prefix = `extension/${dir}/`;
      const expected = new Set(source.map(file => `extension/${rel(toolsDir, file)}`));
      for (const name of entries) {
        if (name.startsWith(prefix) && !expected.has(name)) problems.push(`language tools VSIX unexpected ${name}`);
      }
      for (const file of source) {
        const name = `extension/${rel(toolsDir, file)}`;
        const full = path.join(temp, name);
        if (!entries.has(name) || sha256File(file) !== sha256File(full)) {
          problems.push(`language tools VSIX differs from source ${name}`);
        }
      }
    }
    const innerPackagePath = path.join(temp, "extension", "package.json");
    if (fs.existsSync(innerPackagePath)) {
      const inner = JSON.parse(fs.readFileSync(innerPackagePath, "utf8"));
      if (inner.scripts !== undefined) problems.push("language tools VSIX includes package scripts");
      if (inner.name !== pkg.name || inner.version !== pkg.version || inner.publisher !== pkg.publisher) {
        problems.push("language tools VSIX manifest identity differs from source package.json");
      }
      if (JSON.stringify(inner.contributes) !== JSON.stringify(pkg.contributes)) {
        problems.push("language tools VSIX contributions differ from source package.json");
      }
      const main = typeof inner.main === "string" ? inner.main.replace(/^\.\//, "") : "";
      if (!main || !entries.has(`extension/${main}`)) problems.push(`language tools VSIX main missing ${main}`);
      if (inner.main !== pkg.main) problems.push("language tools VSIX entry point differs from source package.json");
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
  return listing;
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
  if (manifest.dependencies?.protocolFingerprint !== summary.protocol?.fingerprint) {
    problems.push("SDK manifest protocol fingerprint differs from the release registry");
  }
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
    const name = manifest.languageTools.vsix;
    const sdkVsix = path.join(sdkDir, "language-tools", typeof name === "string" ? path.basename(name) : "");
    if (name !== summary.languageTools?.vsix || !fs.existsSync(sdkVsix) || sha256File(sdkVsix) !== manifest.languageTools.vsixSha256) {
      problems.push("SDK manifest languageTools.vsixSha256 mismatch");
    }
  } else {
    problems.push("SDK manifest languageTools.vsixSha256 missing");
  }
  for (const required of ["bin/obrc.exe", "bin/obrld.exe", "bin/obrar.exe", "include/memory.mr", "lib/obr/sys/nas.mr"]) {
    if (!fs.existsSync(path.join(sdkDir, ...required.split("/")))) problems.push(`SDK missing ${required}`);
  }
  for (const exe of ["obrc.exe", "obrld.exe", "obrar.exe", "libgcc_s_seh-1.dll", "libstdc++-6.dll", "libwinpthread-1.dll"]) {
    const sdkExe = path.join(sdkDir, "bin", exe);
    const relExe = path.join(root, "Compiler", "ObrCompiler", exe);
    if (fs.existsSync(sdkExe) && fs.existsSync(relExe) && sha256File(sdkExe) !== sha256File(relExe)) {
      problems.push(`SDK ${exe} differs from Compiler/ObrCompiler/${exe}`);
    }
  }
  function checkSourceCopies(prefix, sources, label) {
    for (const name of actualFiles.filter(name => name.startsWith(`${prefix}/`))) {
      const relative = name.slice(prefix.length + 1);
      const source = sources.get(relative);
      if (!source || sha256File(path.join(sdkDir, name)) !== sha256File(source)) {
        problems.push(`SDK ${label} differs from staged sources`);
        return;
      }
      sources.delete(relative);
    }
    if (sources.size) problems.push(`SDK ${label} is missing staged source files`);
  }
  for (const [prefix, sourcePath, label] of [["lib", "Compiler/ObrCompiler/lib", "library"], ["docs", "Documents", "documentation"]]) {
    const source = path.join(root, sourcePath);
    checkSourceCopies(prefix, new Map(listFiles(source).map(file => [rel(source, file), file])), label);
  }
  const headers = new Map();
  for (const directory of ["ZerOS-PRO/Hardware", "Driver", "ZerOS-PRO/Boot"]) {
    if (!fs.existsSync(path.join(root, directory))) continue;
    visitReleaseTree(root, directory, (file, name, stat) => {
      if (stat.isFile() && path.extname(name) === ".mr") {
        const basename = path.basename(name);
        if (headers.has(basename)) problems.push("duplicate staged SDK header basename");
        headers.set(basename, file);
      }
    }, name => name === guestVolume);
  }
  checkSourceCopies("include", headers, "headers");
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
  const problems = checkPayload(root);
  const summary = {};
  if (problems.includes("release input contains a link or special entry")) return { ok: false, problems, summary };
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
    checkLanguageTools(root, problems, summary);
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
