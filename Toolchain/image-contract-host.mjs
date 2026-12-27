/**
 * Host bridge to the single product image contract (ZerOS/Hardware/Cpu/Native/ImageContract.ts).
 * Bundles once with esbuild's synchronous API and exposes synchronous validation for
 * NAS provisioning, release/install media verification and Toolchain tests.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
let contractApi = null;

function loadContract() {
  if (contractApi !== null) return contractApi;
  const result = buildSync({
    entryPoints: [path.join(repo, "ZerOS-PRO/Hardware/Cpu/Native/ImageContract.ts")],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    target: "node22",
    absWorkingDir: repo,
    logLevel: "silent",
  });
  const module = { exports: {} };
  const require = createRequire(import.meta.url);
  const fn = new Function("module", "exports", "require", "__filename", "__dirname", result.outputFiles[0].text);
  fn(module, module.exports, require, path.join(repo, "image-contract-host.js"), repo);
  const api = module.exports?.ZerOS?.Hardware?.Cpu;
  if (api === undefined || typeof api.inspectImage !== "function") {
    throw new Error("image-contract-host: bundled ImageContract exports are incomplete");
  }
  contractApi = api;
  return contractApi;
}

function hostOptions(options = {}) {
  const next = { ...options };
  if (typeof next.maxEffectiveImageBytes === "number") {
    next.maxEffectiveImageBytes = BigInt(next.maxEffectiveImageBytes);
  }
  if (typeof next.memoryLimitBytes === "number") {
    next.memoryLimitBytes = BigInt(next.memoryLimitBytes);
  }
  if (typeof next.pageBytes === "number") {
    next.pageBytes = BigInt(next.pageBytes);
  }
  return next;
}

export function imageBudgetOctets() {
  return loadContract().ImageBudgetOctets;
}

export function inspectImageBytes(bytes, options = {}) {
  const api = loadContract();
  return api.inspectImage(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), hostOptions(options));
}

export function inspectImageFile(file, options = {}) {
  return inspectImageBytes(fs.readFileSync(file), options);
}

/**
 * Validate every installed payload image under a NAS root using the same contract as
 * runtime loaders. Returns deterministic problems instead of throwing on the first bad file.
 */
export function validateRootfsImages(rootInput) {
  const root = path.resolve(rootInput);
  const problems = [];
  const formats = {};
  let checked = 0;

  const validate = (relative, options) => {
    const full = path.join(root, ...relative.split("/"));
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return;
    try {
      const image = inspectImageFile(full, options);
      checked += 1;
      formats[image.format] = (formats[image.format] ?? 0) + 1;
      if (BigInt(image.fileBytes) <= 0n || BigInt(image.effectiveImageBytes) <= 0n) {
        problems.push(`image ${relative}: zero imageBytes`);
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      problems.push(`image ${relative}: ${detail}`);
    }
  };

  const walk = (relativeDir, optionsForFile, filter) => {
    const base = path.join(root, ...relativeDir.split("/"));
    if (!fs.existsSync(base) || !fs.statSync(base).isDirectory()) return;
    for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
      const relative = `${relativeDir}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(relative, optionsForFile, filter);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!filter(entry.name)) continue;
      const chosen = optionsForFile(entry.name, relative);
      if (chosen === null) continue;
      validate(relative, chosen);
    }
  };

  const isMetadata = (name) => name.endsWith(".debug") || name.endsWith(".manifest") || name.endsWith(".json");
  const execOptions = () => ({ role: "exec" });
  const libraryOptions = (name) => ({
    role: "library",
    moduleName: name.slice(0, -".zdll".length),
  });
  const driverOptions = () => ({ role: "driver" });

  for (const dir of ["kernel", "os", "app", "bin"]) {
    walk(dir, execOptions, (name) => !isMetadata(name));
  }
  walk("lib", (name) => libraryOptions(name), (name) => name.endsWith(".zdll"));
  walk("drivers", driverOptions, (name) => name.endsWith(".zo") && !isMetadata(name));

  return { ok: problems.length === 0, checked, formats, problems };
}
