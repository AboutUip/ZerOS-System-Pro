/**
 * Build the self-contained Obr SDK directory.
 *
 * Usage:
 *   node Toolchain/build-sdk.mjs <sdkDir> [--repo <repoRoot>] [--compiler-dir <dir>] [--vsix <file>] [--version 1.0.0]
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
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isCliMain } from "./Build/CliMain.mjs";
import { computeProtocolFingerprint, inspectLanguageToolsArchive, readImageFile } from "./release-integrity.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const defaultRepo = path.resolve(here, "..");
const windowsDlls = ["libgcc_s_seh-1.dll", "libstdc++-6.dll", "libwinpthread-1.dll"];

export function sdkCompilerFiles(platform = process.platform) {
  if (platform === "linux") return ["obrc", "obrld", "obrar"];
  if (platform === "win32") return ["obrc.exe", "obrld.exe", "obrar.exe", ...windowsDlls];
  throw new Error(`unsupported SDK compiler platform: ${platform}`);
}

export function sdkSampleArgs(output) {
  return [path.join("examples", "hello.obr"), "-I", "include", "-I", "lib", "-o", output];
}

export function checkSdkSample(sdkDirInput, output, platform = process.platform) {
  const sdkDir = path.resolve(sdkDirInput);
  const compiler = path.join(sdkDir, "bin", sdkCompilerFiles(platform)[0]);
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^(?:OBR|ZEROS_ZBIN_)/i.test(name) || (platform === "win32" && /^path$/i.test(name))) delete env[name];
  }
  if (platform === "win32") env.Path = [path.dirname(compiler),
    ...(process.env.SystemRoot ? [path.join(process.env.SystemRoot, "System32")] : [])].join(path.delimiter);
  const stdout = execFileSync(compiler, sdkSampleArgs(path.resolve(output)), { cwd: sdkDir, env, windowsHide: true, encoding: "utf8" });
  return { stdout, image: readImageFile(output, { role: "exec" }) };
}

function sha256Bytes(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function hashFile(file) {
  return sha256Bytes(fs.readFileSync(file));
}

function walkFiles(dir, excludedDirs, out = []) {
  if (excludedDirs.has(dir)) return out;
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, excludedDirs, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

export function sdkPublicHeaderPaths(repo) {
  const excludedDirs = new Set(["ZerOS-PRO/Hardware/Nas/Root", "ZerOS-PRO/Hardware/Nic/Server/target"]
    .map(relative => path.join(repo, relative)));
  if (process.env.ZEROS_GUEST_ROOT) excludedDirs.add(path.resolve(process.env.ZEROS_GUEST_ROOT));
  return ["ZerOS-PRO/Hardware", "Driver", "ZerOS-PRO/Boot"].flatMap(relative =>
    walkFiles(path.join(repo, relative), excludedDirs).filter(file => file.endsWith(".mr")));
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
    if (arg === "--repo" || arg === "--version" || arg === "--vsix" || arg === "--compiler-dir") {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${arg} requires a value`);
      index += 1;
      if (arg === "--repo") args.repo = path.resolve(value);
      else if (arg === "--vsix") args.vsix = path.resolve(value);
      else if (arg === "--compiler-dir") args.compilerDir = path.resolve(value);
      else args.version = value;
    } else if (!arg.startsWith("--") && args.sdkDir === null) {
      args.sdkDir = path.resolve(arg);
    } else {
      throw new Error(`unknown argument ${arg}`);
    }
  }
  if (args.sdkDir === null) throw new Error("usage: build-sdk.mjs <sdkDir> [--repo root] [--compiler-dir dir] [--vsix file] [--version x]");
  if (!/^[0-9A-Za-z][0-9A-Za-z._-]*$/.test(args.version)) throw new Error(`invalid version ${args.version}`);
  return args;
}

export function buildSdk(sdkDirInput, options = {}) {
  const repo = path.resolve(options.repo ?? defaultRepo);
  const version = options.version ?? "1.0.0";
  const platform = options.platform ?? process.platform;
  const binaries = sdkCompilerFiles(platform);
  const sdkDir = path.resolve(sdkDirInput);
  const compilerDir = path.join(repo, "Compiler", "ObrCompiler");
  const compilerProducts = path.resolve(options.compilerDir ?? compilerDir);
  const toolsDir = path.join(repo, "Compiler", "ObrLanguageTools");
  const pkg = JSON.parse(fs.readFileSync(path.join(toolsDir, "package.json"), "utf8"));
  const vsixName = `${pkg.name}-${pkg.version}.vsix`;
  const vsixSource = path.resolve(options.vsix ?? path.join(toolsDir, vsixName));
  if (!fs.existsSync(vsixSource)) {
    throw new Error(`language tools VSIX missing: ${vsixSource}; run node Compiler/ObrLanguageTools/pack.mjs first`);
  }
  const vsixProblems = [];
  inspectLanguageToolsArchive(toolsDir, pkg, vsixSource, vsixProblems);
  if (vsixProblems.length) throw new Error(`rebuild the Obr Language Tools VSIX: ${vsixProblems.join("; ")}`);
  const protocol = computeProtocolFingerprint(repo);
  if (!protocol?.ok) throw new Error(`invalid SDK protocol input: ${protocol?.problems.join("; ") ?? "protocol registry missing"}`);
  for (const name of binaries) {
    const source = path.join(compilerProducts, name);
    if (!fs.statSync(source, { throwIfNoEntry: false })?.isFile()) throw new Error(`compiler file missing: ${source}`);
  }
  if (fs.existsSync(sdkDir)) fs.rmSync(sdkDir, { recursive: true, force: true });
  fs.mkdirSync(sdkDir, { recursive: true });

  /* Compiler binaries and runtime DLLs. */
  const binDir = path.join(sdkDir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const compilerFiles = [];
  for (const name of binaries) {
    const source = path.join(compilerProducts, name);
    fs.copyFileSync(source, path.join(binDir, name));
    compilerFiles.push({ name, size: fs.statSync(source).size, sha256: hashFile(source) });
  }

  /* Obr standard library. */
  copyTree(path.join(compilerDir, "lib"), path.join(sdkDir, "lib"));

  /* Public headers from hardware/drivers/firmware. */
  const includeDir = path.join(sdkDir, "include");
  fs.mkdirSync(includeDir, { recursive: true });
  const headers = new Map();
  for (const source of sdkPublicHeaderPaths(repo)) {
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
  fs.writeFileSync(path.join(examplesDir, "hello.obr"), "#VERSION 2\nimport memory;\nimport obr.sys.math;\ndeRfun main(): int {\n  return obr::math::abs(0);\n}\n");
  fs.writeFileSync(path.join(sdkDir, "README.md"), [
    "# ZerOS Obr SDK",
    "",
    `Version ${version}`,
    "",
    "## Layout",
    "",
    "- `bin/` — `obrc`, `obrld`, `obrar` and any platform runtime dependencies.",
    "- `include/` — public hardware, driver and firmware headers (`memory.mr`, `board.mr`, `gpu.mr`, ...).",
    "- `lib/` — the Obr standard library in module layout (`lib/obr/...`).",
    "- `docs/` — protocol documents, Obr language/library skills and debug guides.",
    "- `language-tools/` — VSIX for VS Code / Cursor (`kitepromiss.objective-r-file-support`).",
    "- `examples/hello.obr` — minimal buildable program.",
    "- `SDK-MANIFEST.json` — exact file/directory closure and digests.",
    "",
    "## Build a program",
    "",
    platform === "win32" ? "```powershell" : "```sh",
    `${platform === "win32" ? "& .\\bin\\obrc.exe" : "./bin/obrc"} ${sdkSampleArgs("hello.zbin").join(" ")}`,
    "```",
    "",
  ].join("\n"));

  fs.writeFileSync(path.join(sdkDir, "sdk.json"), `${JSON.stringify({
    schema: "zeros.sdk.config/1",
    version,
    compiler: {
      obrc: `bin/${binaries[0]}`,
      obrld: `bin/${binaries[1]}`,
      obrar: `bin/${binaries[2]}`,
      runtimeDlls: binaries.slice(3).map(name => `bin/${name}`),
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
    protocolFingerprint: protocol.fingerprint,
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
      protocolFingerprint: protocol.fingerprint,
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
  const result = buildSdk(args.sdkDir, args);
  process.stdout.write(`sdk ok files=${result.files} directories=${result.directories} tree=${result.treeSha256} path=${result.sdkDir}\n`);
}

if (isCliMain(import.meta)) {
  main(process.argv.slice(2));
}
