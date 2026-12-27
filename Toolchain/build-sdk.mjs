/**
 * Build the self-contained Obr SDK directory.
 *
 * Usage:
 *   node Toolchain/build-sdk.mjs <sdkDir> [--repo <repoRoot>] [--version 1.0.0]
 *
 * Layout:
 *   bin/             obrc, obrld, obrar and MinGW runtime DLLs
 *   include/         public hardware/driver headers (memory, board, gpu, ...)
 *   lib/             Obr standard library (headers, implementations, manifests)
 *   docs/            copy of Documents (protocols, skills, debug guides)
 *   language-tools/  Obr Language Tools VSIX
 *   examples/        buildable sample
 *   sdk.json         machine-readable layout and dependency summary
 *   SDK-MANIFEST.json exact file/directory closure
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { computeProtocolFingerprint } from "./release-integrity.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const defaultRepo = path.resolve(here, "..");

function sha256Bytes(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function hashFile(file) {
  return sha256Bytes(fs.readFileSync(file));
}

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function copyTree(from, to, filter = () => true) {
  if (!fs.existsSync(from)) throw new Error(`missing source ${from}`);
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (!filter(source, entry)) continue;
    if (entry.isDirectory()) copyTree(source, target, filter);
    else if (entry.isFile()) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(source, target);
    }
  }
}

function parseArgs(argv) {
  const args = { sdkDir: null, repo: defaultRepo, version: "1.0.0" };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--repo" || arg === "--version") {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${arg} requires a value`);
      index += 1;
      if (arg === "--repo") args.repo = path.resolve(value);
      else args.version = value;
    } else if (!arg.startsWith("--") && args.sdkDir === null) {
      args.sdkDir = path.resolve(arg);
    } else {
      throw new Error(`unknown argument ${arg}`);
    }
  }
  if (args.sdkDir === null) throw new Error("usage: build-sdk.mjs <sdkDir> [--repo root] [--version x]");
  if (!/^[0-9A-Za-z][0-9A-Za-z._-]*$/.test(args.version)) throw new Error(`invalid version ${args.version}`);
  return args;
}

export function buildSdk(sdkDirInput, options = {}) {
  const repo = path.resolve(options.repo ?? defaultRepo);
  const version = options.version ?? "1.0.0";
  const sdkDir = path.resolve(sdkDirInput);
  const compilerDir = path.join(repo, "Compiler", "ObrCompiler");
  const toolsDir = path.join(repo, "Compiler", "ObrLanguageTools");
  const pkg = JSON.parse(fs.readFileSync(path.join(toolsDir, "package.json"), "utf8"));
  const vsixName = `${pkg.name}-${pkg.version}.vsix`;
  const vsixSource = path.join(toolsDir, vsixName);
  if (!fs.existsSync(vsixSource)) {
    throw new Error(`language tools VSIX missing: ${vsixSource}; run node Compiler/ObrLanguageTools/pack.mjs first`);
  }
  if (fs.existsSync(sdkDir)) fs.rmSync(sdkDir, { recursive: true, force: true });
  fs.mkdirSync(sdkDir, { recursive: true });

  /* Compiler binaries and runtime DLLs. */
  const binDir = path.join(sdkDir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const compilerFiles = [];
  for (const name of ["obrc.exe", "obrld.exe", "obrar.exe", "libgcc_s_seh-1.dll", "libstdc++-6.dll", "libwinpthread-1.dll"]) {
    const source = path.join(compilerDir, name);
    if (!fs.existsSync(source)) throw new Error(`compiler file missing: ${source}`);
    fs.copyFileSync(source, path.join(binDir, name));
    compilerFiles.push({ name, size: fs.statSync(source).size, sha256: hashFile(source) });
  }

  /* Obr standard library. */
  copyTree(path.join(compilerDir, "lib"), path.join(sdkDir, "lib"));

  /* Public headers from hardware/drivers/firmware. */
  const includeDir = path.join(sdkDir, "include");
  fs.mkdirSync(includeDir, { recursive: true });
  const headerSources = [];
  for (const root of [path.join(repo, "ZerOS-PRO", "Hardware"), path.join(repo, "Driver"), path.join(repo, "ZerOS-PRO", "Boot")]) {
    for (const full of walkFiles(root)) {
      if (full.endsWith(".mr")) headerSources.push(full);
    }
  }
  const headers = new Map();
  for (const source of headerSources) {
    const base = path.basename(source);
    if (headers.has(base)) {
      throw new Error(`duplicate public header basename ${base}: ${headers.get(base)} / ${source}`);
    }
    headers.set(base, source);
    fs.copyFileSync(source, path.join(includeDir, base));
  }
  for (const required of ["memory.mr", "board.mr", "gpu.mr"]) {
    if (!headers.has(required)) throw new Error(`required public header missing: ${required}`);
  }

  /* Language tools + docs. */
  fs.mkdirSync(path.join(sdkDir, "language-tools"), { recursive: true });
  fs.copyFileSync(vsixSource, path.join(sdkDir, "language-tools", vsixName));
  copyTree(path.join(repo, "Documents"), path.join(sdkDir, "docs"));

  /* Sample and README. */
  const examplesDir = path.join(sdkDir, "examples");
  fs.mkdirSync(examplesDir, { recursive: true });
  fs.writeFileSync(path.join(examplesDir, "hello.obr"), "#VERSION 2\ndeRfun main(): int {\n  return 0;\n}\n");
  fs.writeFileSync(path.join(sdkDir, "README.md"), [
    "# ZerOS Obr SDK",
    "",
    `Version ${version}`,
    "",
    "## Layout",
    "",
    "- `bin/` — `obrc`, `obrld`, `obrar` and the MinGW runtime DLLs they need.",
    "- `include/` — public hardware, driver and firmware headers (`memory.mr`, `board.mr`, `gpu.mr`, ...).",
    "- `lib/` — the Obr standard library in module layout (`lib/obr/...`).",
    "- `docs/` — protocol documents, Obr language/library skills and debug guides.",
    "- `language-tools/` — VSIX for VS Code / Cursor (`kitepromiss.objective-r-file-support`).",
    "- `examples/hello.obr` — minimal buildable program.",
    "- `SDK-MANIFEST.json` — exact file/directory closure and digests.",
    "",
    "## Build a program",
    "",
    "```powershell",
    `& .\\bin\\obrc.exe .\\examples\\hello.obr -I .\\include -I .\\lib -pie -slot 0 -o .\\hello`,
    "```",
    "",
  ].join("\n"));

  const protocol = computeProtocolFingerprint(repo);
  fs.writeFileSync(path.join(sdkDir, "sdk.json"), `${JSON.stringify({
    schema: "zeros.sdk.config/1",
    version,
    compiler: {
      obrc: "bin/obrc.exe",
      obrld: "bin/obrld.exe",
      obrar: "bin/obrar.exe",
      runtimeDlls: ["bin/libgcc_s_seh-1.dll", "bin/libstdc++-6.dll", "bin/libwinpthread-1.dll"],
    },
    includePaths: ["include", "lib"],
    docs: "docs",
    examples: ["examples/hello.obr"],
    languageTools: {
      id: `${pkg.publisher}.${pkg.name}`,
      version: pkg.version,
      path: `language-tools/${vsixName}`,
      sha256: hashFile(vsixSource),
    },
    headers: [...headers.keys()].sort((left, right) => left.localeCompare(right, "en")),
    protocolFingerprint: protocol?.fingerprint ?? null,
  }, null, 2)}\n`);

  /* Exact SDK manifest excludes itself. */
  const files = [];
  const directories = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const relative = path.relative(sdkDir, full).split(path.sep).join("/");
      if (relative === "SDK-MANIFEST.json") continue;
      if (entry.isDirectory()) {
        directories.push(relative);
        walk(full);
      } else if (entry.isFile()) {
        files.push(relative);
      } else {
        throw new Error(`SDK contains special entry ${relative}`);
      }
    }
  };
  walk(sdkDir);
  files.sort((left, right) => left.localeCompare(right, "en"));
  directories.sort((left, right) => left.localeCompare(right, "en"));
  const fileEntries = files.map((name) => {
    const full = path.join(sdkDir, ...name.split("/"));
    return { path: name, size: fs.statSync(full).size, sha256: hashFile(full) };
  });
  const treeHash = crypto.createHash("sha256");
  for (const entry of fileEntries) treeHash.update(`${entry.sha256}  ${entry.path}\n`);
  const manifest = {
    schema: "zeros.sdk.manifest/1",
    version,
    treeSha256: treeHash.digest("hex"),
    directories,
    files: fileEntries,
    dependencies: {
      compiler: compilerFiles.sort((left, right) => left.name.localeCompare(right.name, "en")),
      headers: [...headers.keys()].sort((left, right) => left.localeCompare(right, "en")),
      standardLibraryFiles: files.filter((name) => name.startsWith("lib/")).length,
      docsFiles: files.filter((name) => name.startsWith("docs/")).length,
      protocolFingerprint: protocol?.fingerprint ?? null,
    },
    languageTools: {
      id: `${pkg.publisher}.${pkg.name}`,
      version: pkg.version,
      vsix: vsixName,
      vsixSha256: hashFile(vsixSource),
    },
  };
  const ordered = {};
  for (const key of Object.keys(manifest).sort()) ordered[key] = manifest[key];
  fs.writeFileSync(path.join(sdkDir, "SDK-MANIFEST.json"), `${JSON.stringify(ordered, null, 2)}\n`);
  return {
    sdkDir,
    files: fileEntries.length,
    directories: directories.length,
    treeSha256: manifest.treeSha256,
    manifest,
  };
}

function main(argv) {
  const args = parseArgs(argv);
  const result = buildSdk(args.sdkDir, { repo: args.repo, version: args.version });
  process.stdout.write(`sdk ok files=${result.files} directories=${result.directories} tree=${result.treeSha256} path=${result.sdkDir}\n`);
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
