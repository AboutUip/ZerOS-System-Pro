/**
 * NAS provisioning image contract gate.
 *
 * Validates every installed image under the guest root with the shared product
 * ImageContract (effective imageBytes, role, structure, ZBIN dependency closure)
 * before boot. The same shared contract also validates the three Boot ROM
 * stages (Logo/Bios/Load) when they are present in Toolchain/Zap.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  imageBudgetOctets,
  inspectImageBytes,
  validateRootfsImages,
} from "../../../../Toolchain/image-contract-host.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const defaultRoot = path.resolve(here, "../Root");

export const RequiredBootImages = [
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

export const FirmwareStages = ["Logo", "Bios", "Load"];

function isMetadata(name) {
  return name.endsWith(".debug") || name.endsWith(".manifest") || name.endsWith(".json");
}

function walkImageFiles(root, relativeDir, filter, out) {
  const base = path.join(root, ...relativeDir.split("/"));
  if (!fs.existsSync(base) || !fs.statSync(base).isDirectory()) return;
  for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
    const relative = `${relativeDir}/${entry.name}`;
    if (entry.isDirectory()) {
      walkImageFiles(root, relative, filter, out);
      continue;
    }
    if (!entry.isFile() || isMetadata(entry.name) || !filter(relativeDir, entry.name)) continue;
    out.push(relative);
  }
}

function imageEntries(root) {
  const entries = [];
  for (const dir of ["kernel", "os", "app", "bin"]) {
    walkImageFiles(root, dir, () => true, entries);
  }
  walkImageFiles(root, "lib", (dir, name) => dir === "lib" && name.endsWith(".zdll"), entries);
  walkImageFiles(root, "drivers", (_dir, name) => name.endsWith(".zo"), entries);
  entries.sort((left, right) => left.localeCompare(right, "en"));
  return entries;
}

function roleFor(relative) {
  if (relative.startsWith("lib/") && relative.endsWith(".zdll")) {
    return {
      role: "library",
      moduleName: path.posix.basename(relative).slice(0, -".zdll".length),
    };
  }
  if (relative.startsWith("drivers/") && relative.endsWith(".zo")) {
    return { role: "driver" };
  }
  return { role: "exec" };
}

function readBytes(file) {
  return new Uint8Array(fs.readFileSync(file));
}

function isZbin(bytes) {
  return bytes.length >= 4
    && bytes[0] === 0x5a && bytes[1] === 0x42 && bytes[2] === 0x49 && bytes[3] === 0x4e;
}

function hasZbinImage(root) {
  for (const relative of imageEntries(root)) {
    const file = path.join(root, ...relative.split("/"));
    const fd = fs.openSync(file, "r");
    const head = Buffer.alloc(4);
    try {
      const read = fs.readSync(fd, head, 0, 4, 0);
      if (read === 4 && head.toString("latin1") === "ZBIN") return true;
    } finally {
      fs.closeSync(fd);
    }
  }
  return false;
}

/**
 * Dependency-aware rootfs scan used when any ZBIN image is installed.
 * Shared libraries are collected first so ZBIN imports resolve in any file
 * order (including reverse dependency input order) and missing modules or
 * cycles surface as structured ImageContract failures instead of false
 * "unsupported format" results.
 */
function validateZbinRootfs(root) {
  const problems = [];
  const formats = {};
  let checked = 0;
  const budget = BigInt(imageBudgetOctets());
  const zbinLibraries = new Map();
  const entries = imageEntries(root);

  for (const relative of entries) {
    if (!relative.startsWith("lib/") || !relative.endsWith(".zdll")) continue;
    const file = path.join(root, ...relative.split("/"));
    try {
      const bytes = readBytes(file);
      if (!isZbin(bytes)) continue;
      const inspection = inspectImageBytes(bytes, {
        role: "any",
        maxEffectiveImageBytes: budget,
      });
      if (inspection.format === "ZBIN" && inspection.kind === 2) {
        const moduleName = path.posix.basename(relative).slice(0, -".zdll".length);
        zbinLibraries.set(moduleName, bytes);
      }
    } catch {
      /* second pass reports the structured validation error for this file */
    }
  }

  for (const relative of entries) {
    const file = path.join(root, ...relative.split("/"));
    const bytes = readBytes(file);
    const { role, moduleName } = roleFor(relative);
    const libraries = [];
    for (const [name, image] of zbinLibraries) {
      if (role === "library" && name === moduleName) continue;
      libraries.push({ name, image });
    }
    const options = { role, maxEffectiveImageBytes: budget };
    if (moduleName !== undefined) options.moduleName = moduleName;
    if (libraries.length > 0) options.libraries = libraries;
    try {
      const inspection = inspectImageBytes(bytes, options);
      checked += 1;
      formats[inspection.format] = (formats[inspection.format] ?? 0) + 1;
      if (BigInt(inspection.fileBytes) <= 0n || BigInt(inspection.effectiveImageBytes) <= 0n) {
        problems.push(`image ${relative}: zero imageBytes`);
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      problems.push(`image ${relative}: ${detail}`);
    }
  }
  return { ok: problems.length === 0, checked, formats, problems };
}

export function inspectProvisionedImages(rootInput = defaultRoot, options = {}) {
  const root = path.resolve(rootInput);
  const result = hasZbinImage(root) ? validateZbinRootfs(root) : validateRootfsImages(root);
  const problems = [...result.problems];
  if (options.required !== false) {
    for (const relative of RequiredBootImages) {
      const full = path.join(root, ...relative.split("/"));
      if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
        problems.push(`required image missing: ${relative}`);
      }
    }
  }
  return {
    ok: problems.length === 0,
    checked: result.checked,
    formats: result.formats,
    problems,
    requiredChecked: options.required !== false,
  };
}

export function validateProvisionedImages(rootInput = defaultRoot, options = {}) {
  const result = inspectProvisionedImages(rootInput, options);
  if (!result.ok) {
    throw new Error(`provision image contract failed:\n${result.problems.join("\n")}`);
  }
  return result;
}

/**
 * Validate the three Boot ROM images with the same shared ImageContract used
 * by Boot/Load, CPU install/seat and provisioning. Every stage must be a valid
 * executable image within the shared effective imageBytes budget.
 */
export function inspectBootRomImages(directoryInput) {
  const directory = path.resolve(directoryInput);
  const images = {};
  const formats = {};
  const problems = [];
  const budget = BigInt(imageBudgetOctets());
  let checked = 0;
  for (const name of FirmwareStages) {
    const file = path.join(directory, name);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
      problems.push(`firmware image missing: ${name}`);
      continue;
    }
    try {
      const bytes = readBytes(file);
      const inspection = inspectImageBytes(bytes, {
        role: "exec",
        maxEffectiveImageBytes: budget,
      });
      if (inspection.kind !== 1 || !inspection.executable || !inspection.loadable) {
        problems.push(`firmware ${name}: expected loadable executable kind 1`);
        continue;
      }
      checked += 1;
      formats[inspection.format] = (formats[inspection.format] ?? 0) + 1;
      images[name] = {
        format: inspection.format,
        version: inspection.version,
        kind: inspection.kind,
        fileBytes: inspection.fileBytes.toString(),
        effectiveImageBytes: inspection.effectiveImageBytes.toString(),
        readOnlyImage: inspection.readOnlyImage,
      };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      problems.push(`firmware ${name}: ${detail}`);
    }
  }
  return { ok: problems.length === 0, checked, formats, images, problems };
}

export function validateBootRomImages(directoryInput) {
  const result = inspectBootRomImages(directoryInput);
  if (!result.ok) {
    throw new Error(`provision firmware contract failed:\n${result.problems.join("\n")}`);
  }
  return result;
}

function parseArgs(argv) {
  const options = { root: defaultRoot, firmware: null, required: true };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--firmware") {
      const value = argv[index + 1];
      if (value === undefined) throw new Error("--firmware requires a directory");
      options.firmware = path.resolve(value);
      index += 1;
    } else if (arg === "--no-required") {
      options.required = false;
    } else if (arg.startsWith("--")) {
      throw new Error(`unknown option ${arg}`);
    } else if (options.root === defaultRoot) {
      options.root = path.resolve(arg);
    } else {
      throw new Error(`unexpected argument ${arg}`);
    }
  }
  return options;
}

function isDirectRun() {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  return pathToFileURL(path.resolve(entry)).href === pathToFileURL(fileURLToPath(import.meta.url)).href;
}

if (isDirectRun()) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const result = validateProvisionedImages(options.root, { required: options.required });
    process.stdout.write(`provision images ok checked=${String(result.checked)} formats=${JSON.stringify(result.formats)}\n`);
    if (options.firmware !== null) {
      const firmware = validateBootRomImages(options.firmware);
      process.stdout.write(
        `provision firmware ok checked=${String(firmware.checked)} formats=${JSON.stringify(firmware.formats)}\n`,
      );
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
