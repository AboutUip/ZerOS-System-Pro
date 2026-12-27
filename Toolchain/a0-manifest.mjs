/**
 * A0 reproducible-input collector for ZAP-Rewrite.
 *
 * Captures the dirty worktree at file granularity (HEAD is not enough), host
 * and toolchain versions, compile inputs/options, timezone/ICU data, font and
 * NAS dataset hashes, deterministic seeds, sealed legacy artifacts, and the
 * existing old-system capture index. Output is written under dev/Debug only.
 *
 * Usage:
 *   node Toolchain/a0-manifest.mjs [--out dev/Debug/ZAP-Rewrite/<stamp>] [--no-seal]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const args = process.argv.slice(2);
function arg(name, fallback) {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
}
const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
const outDir = path.resolve(repo, arg("--out", `dev/Debug/ZAP-Rewrite/${stamp}-a0`));
const seal = !args.includes("--no-seal");
fs.mkdirSync(outDir, { recursive: true });

const P0_SHA = "6335bd6001a0c3d672533d8a15e1542320da27dd235d3ee2755e39936f35454c";
const P2A_SHA = "a6b4fb9b78aadf69a39e4ad56763a4f445d908d85ab24e514dadb04a72439c79";

function run(command, commandArgs, options = {}) {
  try {
    return execFileSync(command, commandArgs, {
      cwd: repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
      timeout: 120000,
      ...options,
    }).trim();
  } catch (error) {
    return null;
  }
}

function firstLine(text) {
  return text === null ? null : text.split(/\r?\n/)[0] ?? null;
}

function sha256FileSync(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(file);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function hashEntries(entries) {
  const results = new Array(entries.length);
  let cursor = 0;
  const workers = Array.from({ length: 8 }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= entries.length) return;
      results[index] = await entries[index]();
    }
  });
  await Promise.all(workers);
  return results;
}

function walkFiles(root) {
  const files = [];
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile()) files.push(full);
      else if (entry.isSymbolicLink()) files.push(full);
    }
  };
  if (fs.existsSync(root)) visit(root);
  return files.sort();
}

function rel(file) {
  return path.relative(repo, file).replace(/\\/g, "/");
}

/* ------------------------------ host / tools ------------------------------ */

const host = {
  platform: process.platform,
  arch: process.arch,
  cpu: os.cpus()[0]?.model ?? null,
  logicalCores: os.cpus().length,
  ramBytes: os.totalmem(),
  osRelease: os.release(),
  osVersion: os.version(),
  hostname: os.hostname(),
  user: os.userInfo().username,
  gpu: (() => {
    const raw = run("powershell", [
      "-NoProfile", "-Command",
      "Get-CimInstance Win32_VideoController | Select-Object Name,DriverVersion,AdapterRAM | ConvertTo-Json -Compress",
    ]);
    if (raw === null) return null;
    try { return JSON.parse(raw); } catch { return raw; }
  })(),
  osCaption: run("powershell", [
    "-NoProfile", "-Command",
    "(Get-CimInstance Win32_OperatingSystem | Select-Object Caption,Version,BuildNumber | ConvertTo-Json -Compress)",
  ]),
};
if (host.osCaption !== null) {
  try { host.osCaption = JSON.parse(host.osCaption); } catch { /* keep raw */ }
}

const toolVersions = {
  node: process.version,
  npm: firstLine(run("npm", ["--version"])),
  git: firstLine(run("git", ["--version"])),
  rustc: firstLine(run("rustc", ["--version"])),
  cargo: firstLine(run("cargo", ["--version"])),
  cmake: firstLine(run("cmake", ["--version"])),
  gpp: firstLine(run("g++", ["--version"])),
  cl: firstLine(run("cl", [])),
  powershell: firstLine(run("powershell", ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.ToString()"])),
  ztrace: firstLine(run("node", ["Compiler/Debugger/Tools/ztrace.mjs", "--help"])),
  typescript: (() => {
    try { return JSON.parse(fs.readFileSync(path.join(repo, "Toolchain/node_modules/typescript/package.json"), "utf8")).version; }
    catch { return null; }
  })(),
  vite: (() => {
    try { return JSON.parse(fs.readFileSync(path.join(repo, "Toolchain/node_modules/vite/package.json"), "utf8")).version; }
    catch { return null; }
  })(),
  esbuild: (() => {
    try { return JSON.parse(fs.readFileSync(path.join(repo, "Toolchain/node_modules/esbuild/package.json"), "utf8")).version; }
    catch { return null; }
  })(),
};

/* ---------------------------------- git ---------------------------------- */

const gitHead = run("git", ["rev-parse", "HEAD"]);
const gitBranch = run("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
const gitStatusText = run("git", ["-c", "core.quotepath=false", "status", "--porcelain=v1", "--untracked-files=all"]) ?? "";
const statusLines = gitStatusText.split(/\r?\n/).filter(Boolean);
const tracked = (run("git", ["ls-files", "-z"]) ?? "").split("\0").filter(Boolean);
const untracked = (run("git", ["ls-files", "--others", "--exclude-standard", "-z"]) ?? "").split("\0").filter(Boolean);
const allWorktree = [...new Set([...tracked, ...untracked])].sort();
const trackedSet = new Set(tracked);

const worktreeFiles = await hashEntries(allWorktree.map((name) => async () => {
  const full = path.join(repo, name);
  if (!fs.existsSync(full)) {
    return { path: name, tracked: trackedSet.has(name), exists: false, size: null, sha256: null };
  }
  const stat = fs.lstatSync(full);
  if (stat.isSymbolicLink()) {
    return { path: name, tracked: trackedSet.has(name), exists: true, symlink: fs.readlinkSync(full), size: stat.size, sha256: null };
  }
  const sha256 = stat.size > 16 * 1024 * 1024 ? await sha256File(full) : sha256FileSync(full);
  return { path: name, tracked: trackedSet.has(name), exists: true, size: stat.size, sha256 };
}));

const gitInfo = {
  head: gitHead,
  branch: gitBranch,
  statusCount: statusLines.length,
  status: statusLines,
  statusKinds: statusLines.reduce((acc, line) => {
    const key = line.slice(0, 2).replace(/ /g, ".");
    acc[key] = (acc[key] ?? 0) + 1;
    return acc;
  }, {}),
  trackedCount: tracked.length,
  untrackedCount: untracked.length,
  worktreeFileCount: worktreeFiles.length,
  worktreeTotalBytes: worktreeFiles.reduce((sum, item) => sum + (item.size ?? 0), 0),
  trackedModifiedHashes: worktreeFiles.filter((item) => item.tracked && statusLines.some((line) => line.endsWith(` ${item.path}`) || line.endsWith(`\t${item.path}`) || line.slice(3) === item.path)).slice(0, 500),
};

/* --------------------------- config / compile ---------------------------- */

function readJsonOrNull(relativePath) {
  try { return JSON.parse(fs.readFileSync(path.join(repo, relativePath), "utf8")); }
  catch { return null; }
}
function readTextOrNull(relativePath) {
  try { return fs.readFileSync(path.join(repo, relativePath), "utf8"); }
  catch { return null; }
}

const compileInputPaths = [
  "package.json",
  "Toolchain/package.json",
  "Toolchain/tsconfig.json",
  "Toolchain/tsconfig.node.json",
  "Toolchain/vite.config.ts",
  "Compiler/ObrCompiler/CMakeLists.txt",
  "Compiler/ObrCompiler/CMakePresets.json",
  "Compiler/ObrCompiler/build.ps1",
  "Compiler/ObrCompiler/build.sh",
  "ZerOS-PRO/Hardware/Nic/Server/Cargo.toml",
  "ZerOS-PRO/Hardware/Nic/Server/Cargo.lock",
  "Driver/Nic/Cargo.toml",
  "Driver/Nic/Cargo.lock",
  "Toolchain/Build/Plan.mjs",
  "Toolchain/gate.mjs",
];
const compileInputs = compileInputPaths.map((name) => {
  const full = path.join(repo, name);
  if (!fs.existsSync(full)) return { path: name, exists: false };
  const stat = fs.statSync(full);
  return {
    path: name,
    exists: true,
    size: stat.size,
    sha256: sha256FileSync(full),
  };
});
const tsconfig = readJsonOrNull("Toolchain/tsconfig.json");
const cmakePresets = readJsonOrNull("Compiler/ObrCompiler/CMakePresets.json");
const compileOptions = {
  tsconfigCompilerOptions: tsconfig?.compilerOptions ?? null,
  tsconfigInclude: tsconfig?.include ?? null,
  cmakePresets: cmakePresets ?? null,
  cmakeLists: readTextOrNull("Compiler/ObrCompiler/CMakeLists.txt"),
  cargoToml: readTextOrNull("ZerOS-PRO/Hardware/Nic/Server/Cargo.toml"),
  driverNicCargoToml: readTextOrNull("Driver/Nic/Cargo.toml"),
  relevantEnvironment: Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(TZ|LANG|LC_|NODE_|NPM_|CMAKE_|CXX|CC|C_FLAGS|CXX_FLAGS|RUST|CARGO|SOURCE_DATE_EPOCH|ZEROS)/.test(key)).sort()),
};

/* ------------------------- timezone / fonts / seeds ----------------------- */

const timeZone = Intl.DateTimeFormat().resolvedOptions();
const supportedTimeZones = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
const timezone = {
  environmentTZ: process.env.TZ ?? null,
  resolvedZone: timeZone.timeZone,
  locale: timeZone.locale,
  calendar: timeZone.calendar,
  numberingSystem: timeZone.numberingSystem,
  offsetMinutes: new Date().getTimezoneOffset(),
  offsetString: new Date().toString(),
  windowsZone: run("powershell", ["-NoProfile", "-Command", "[System.TimeZoneInfo]::Local.Id"]),
  culture: run("powershell", ["-NoProfile", "-Command", "(Get-Culture).Name"]),
  icu: process.versions.icu ?? null,
  unicode: process.versions.unicode ?? null,
  cldr: process.versions.cldr ?? null,
  tz: process.versions.tz ?? null,
  supportedZoneCount: supportedTimeZones.length,
  supportedZoneDigest: crypto.createHash("sha256").update(supportedTimeZones.join("\n")).digest("hex"),
  additionalWindowsTzdataFiles: (() => {
    const dir = process.env.WINDIR ? path.join(process.env.WINDIR, "Globalization", "ICU") : null;
    if (dir === null || !fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).map((name) => {
      const full = path.join(dir, name);
      try { const stat = fs.statSync(full); return { path: full, size: stat.size, sha256: stat.isFile() ? sha256FileSync(full) : null }; }
      catch { return null; }
    }).filter(Boolean);
  })(),
};

const fontRoots = [
  path.join(repo, "ZerOS-PRO/Resource/Font"),
  path.join(repo, "ZerOS-PRO/Hardware/Nas/Root/font"),
];
const fontFiles = [...new Set(fontRoots.flatMap(walkFiles))].sort();
const fonts = await hashEntries(fontFiles.map((file) => async () => {
  const stat = fs.statSync(file);
  return { path: rel(file), size: stat.size, sha256: await sha256File(file) };
}));
const systemFontDir = process.env.WINDIR ? path.join(process.env.WINDIR, "Fonts") : null;
const systemFonts = systemFontDir !== null && fs.existsSync(systemFontDir)
  ? fs.readdirSync(systemFontDir).filter((name) => /\.(ttf|ttc|otf)$/i.test(name)).sort().map((name) => name)
  : [];

const seedMatches = [];
const sourceExtensions = /\.(mjs|cjs|js|ts|tsx|obr|mr|cpp|hpp|h|rs|json|cmake|ps1|sh)$/i;
for (const item of worktreeFiles) {
  if (!item.exists || item.size === null || item.size > 2 * 1024 * 1024) continue;
  if (/^(dev|node_modules|\\.git)\b/.test(item.path) || !sourceExtensions.test(item.path)) continue;
  let text;
  try { text = fs.readFileSync(path.join(repo, item.path), "utf8"); }
  catch { continue; }
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/\bseed\b|\bSeed\b/.test(line) && /(=|:)\s*(-?0x[0-9a-fA-F]+|-?\d+)/.test(line)) {
      seedMatches.push({ path: item.path, line: index + 1, text: line.trim().slice(0, 200) });
      if (seedMatches.length >= 200) break;
    }
  }
  if (seedMatches.length >= 200) break;
}
const randomSources = [];
for (const item of worktreeFiles) {
  if (!item.exists || item.size === null || item.size > 2 * 1024 * 1024) continue;
  if (/^(dev|node_modules|\\.git)\b/.test(item.path) || !sourceExtensions.test(item.path)) continue;
  let text;
  try { text = fs.readFileSync(path.join(repo, item.path), "utf8"); }
  catch { continue; }
  if (/Math\.random|crypto\.getRandomValues|randomFill|randomBytes|OsRandom/.test(text)) randomSources.push(item.path);
}

/* ------------------------------ NAS dataset ------------------------------- */

const nasRoot = path.join(repo, "ZerOS-PRO/Hardware/Nas/Root");
const nasFiles = walkFiles(nasRoot);
const nasEntries = await hashEntries(nasFiles.map((file) => async () => {
  const stat = fs.statSync(file);
  return {
    path: path.relative(nasRoot, file).replace(/\\/g, "/"),
    size: stat.size,
    sha256: await sha256File(file),
  };
}));
const nasMeta = readJsonOrNull("ZerOS-PRO/Hardware/Nas/Root/.zeros-meta.json");
const nasDataset = {
  root: rel(nasRoot),
  fileCount: nasEntries.length,
  totalBytes: nasEntries.reduce((sum, item) => sum + item.size, 0),
  meta: nasMeta,
  files: nasEntries,
};

/* ------------------------ sealed legacy artifacts ------------------------- */

const sealedSources = [
  {
    id: "p0-known-good-image",
    kind: "legacy-image",
    from: "dev/Artifacts/start-p0-backup.bin",
    to: "old-images/P0-start-1596959.bin",
    expectedSha256: P0_SHA,
  },
  {
    id: "p2a-known-good-image",
    kind: "legacy-image",
    from: "dev/Temp/start.p2a.A6B4FB9B.bak",
    to: "old-images/P2a-start-2093862.bin",
    expectedSha256: P2A_SHA,
  },
  {
    id: "old-kernel-freeze",
    kind: "legacy-image",
    from: "dev/Debug/vim-freeze-20261213/old-kernel",
    to: "old-images/old-kernel-1478037.bin",
    expectedSha256: null,
  },
  {
    id: "old-release-root-volume",
    kind: "legacy-volume",
    from: "dev/Release/ZerOS-1.0.0-windows/ZerOS-PRO/Hardware/Nas/Root",
    to: "old-volume-root",
    expectedSha256: null,
  },
  {
    id: "old-browser-captures-20261213",
    kind: "legacy-browser-capture",
    from: "dev/Debug/perf-20261213",
    to: "old-browser-captures-20261213",
    expectedSha256: null,
  },
  {
    id: "known-good-notes",
    kind: "legacy-note",
    from: "dev/Artifacts",
    to: "legacy-known-good-notes",
    expectedSha256: null,
  },
];

function copyLegacy(source, destination) {
  const src = path.join(repo, source);
  const dst = path.join(outDir, "sealed", destination);
  if (!fs.existsSync(src)) return { present: false };
  const stat = fs.statSync(src);
  if (dest_path_exists_and_size_matches(dst, src)) return { present: true, cached: true };
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  if (stat.isDirectory()) {
    fs.rmSync(dst, { recursive: true, force: true });
    fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
  } else {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
  return { present: true, cached: false };
}

function dest_path_exists_and_size_matches(dst, src) {
  if (!fs.existsSync(dst)) return false;
  const a = fs.statSync(dst);
  const b = fs.statSync(src);
  if (a.isDirectory() !== b.isDirectory()) return false;
  if (a.isFile()) return a.size === b.size;
  return true;
}

const sealedEntries = [];
if (seal) {
  for (const source of sealedSources) {
    const copyResult = copyLegacy(source.from, source.to);
    if (!copyResult.present) {
      sealedEntries.push({ ...source, present: false });
      continue;
    }
    const sealedPath = path.join(outDir, "sealed", source.to);
    const stat = fs.statSync(sealedPath);
    if (stat.isDirectory()) {
      const files = walkFiles(sealedPath);
      const hashed = await hashEntries(files.map((file) => async () => {
        const st = fs.statSync(file);
        return { path: path.relative(sealedPath, file).replace(/\\/g, "/"), size: st.size, sha256: await sha256File(file) };
      }));
      sealedEntries.push({
        ...source,
        present: true,
        sealedPath: rel(sealedPath),
        fileCount: hashed.length,
        totalBytes: hashed.reduce((sum, item) => sum + item.size, 0),
        files: hashed,
      });
    } else {
      sealedEntries.push({
        ...source,
        present: true,
        sealedPath: rel(sealedPath),
        size: stat.size,
        sha256: await sha256File(sealedPath),
      });
    }
  }
}
const protectedImages = [
  { path: "dev/Artifacts/start-p0-backup.bin", expected: P0_SHA, actual: fs.existsSync(path.join(repo, "dev/Artifacts/start-p0-backup.bin")) ? sha256FileSync(path.join(repo, "dev/Artifacts/start-p0-backup.bin")) : null },
  { path: "dev/Temp/start.p2a.A6B4FB9B.bak", expected: P2A_SHA, actual: fs.existsSync(path.join(repo, "dev/Temp/start.p2a.A6B4FB9B.bak")) ? sha256FileSync(path.join(repo, "dev/Temp/start.p2a.A6B4FB9B.bak")) : null },
  { path: "ZerOS-PRO/Hardware/Nas/Root/kernel/start.p0", expected: P0_SHA, actual: fs.existsSync(path.join(repo, "ZerOS-PRO/Hardware/Nas/Root/kernel/start.p0")) ? sha256FileSync(path.join(repo, "ZerOS-PRO/Hardware/Nas/Root/kernel/start.p0")) : null },
].map((item) => ({ ...item, unchanged: item.actual === item.expected }));
const sealedManifest = {
  schema: "zeros.zap-rewrite.a0-sealed/1",
  capturedAt: new Date().toISOString(),
  note: "Legacy images, old release volume and old browser captures are copied independently under sealed/. Old browser profile was temporary and removed by the capture tool; only its capture/report/log state remains.",
  protectedImages,
  entries: sealedEntries,
};

/* --------------------------- old baseline index --------------------------- */

const debugRoot = path.join(repo, "dev/Debug");
const captureIndex = [];
const captureFiles = [];
const visitCaptures = (dir) => {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch { return; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "target" || entry.name === "sealed") continue;
      visitCaptures(full);
    } else if (entry.name === "capture.json") {
      captureFiles.push(full);
    }
  }
};
visitCaptures(debugRoot);
for (const file of captureFiles.sort()) {
  let stat;
  try { stat = fs.statSync(file); } catch { continue; }
  if (stat.size > 32 * 1024 * 1024) continue;
  let capture;
  try { capture = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { continue; }
  const commands = Array.isArray(capture.commands) ? capture.commands : [];
  const measured = commands
    .filter((command) => typeof command.windows?.commandMs === "number")
    .map((command) => ({
      command: command.command,
      commandMs: command.windows.commandMs,
      elapsedMs: command.elapsedMs ?? null,
      exitCode: command.exitCode ?? null,
      promptAt: command.windows.promptAt ?? null,
      commandStartAt: command.windows.commandStartAt ?? null,
    }));
  if (measured.length === 0) continue;
  const reportFile = path.join(path.dirname(file), "report.txt");
  const report = fs.existsSync(reportFile) ? fs.readFileSync(reportFile, "utf8") : (capture.commands?.[0]?.report ?? "");
  captureIndex.push({
    path: rel(file),
    startedAt: capture.startedAt ?? null,
    url: capture.url ?? null,
    git: capture.git ?? null,
    environment: capture.environment ?? null,
    commands: measured,
    reportPath: fs.existsSync(reportFile) ? rel(reportFile) : null,
    bootMs: capture.boot?.totalMs ?? capture.boot?.total ?? null,
    reportBootMs: (() => {
      const match = /boot:\s*total\s+([0-9.]+)ms/.exec(report);
      return match ? Number(match[1]) : null;
    })(),
    outputCaptured: commands.every((command) => command.outputCaptured !== false),
    traceOn: true,
  });
}
captureIndex.sort((left, right) => String(left.startedAt).localeCompare(String(right.startedAt)));

const oldPrimary = captureIndex.filter((item) => item.path.startsWith("dev/Debug/perf-20261213/"));
function summarizeCommands(captures) {
  const groups = new Map();
  for (const capture of captures) {
    for (const command of capture.commands) {
      const key = command.command;
      const group = groups.get(key) ?? { command: key, count: 0, minMs: Infinity, maxMs: 0, values: [], failures: 0 };
      group.count += 1;
      group.minMs = Math.min(group.minMs, command.commandMs);
      group.maxMs = Math.max(group.maxMs, command.commandMs);
      group.values.push(command.commandMs);
      if (command.exitCode !== 0 && command.exitCode !== null) group.failures += 1;
      groups.set(key, group);
    }
  }
  return [...groups.values()].map((group) => {
    const sorted = [...group.values].sort((left, right) => left - right);
    const rank = (quantile) => sorted[Math.min(sorted.length - 1, Math.ceil(quantile * sorted.length) - 1)] ?? 0;
    return {
      command: group.command,
      count: group.count,
      minMs: group.minMs,
      medianMs: rank(0.5),
      p95Ms: rank(0.95),
      maxMs: group.maxMs,
      failures: group.failures,
    };
  }).sort((left, right) => left.command.localeCompare(right.command));
}
const allCommandText = captureIndex.flatMap((item) => item.commands.map((command) => command.command));
function hasPattern(pattern) {
  return allCommandText.some((command) => pattern.test(command));
}
const decisiveBaselineAvailability = {
  "1 MiB move": hasPattern(/\bmove\b/i),
  "1 MiB cp": hasPattern(/\bcp\b/),
  "1 MiB wc": hasPattern(/\bwc\b/),
  "1 MiB head": hasPattern(/\bhead\b/),
  "6.3 MiB file": hasPattern(/\bfile\b/),
  "thousand-entry ls": hasPattern(/\bls\b.*\/(bin|test|home)/),
  "controlled loopback transfer": hasPattern(/\b(ping|nc|ncat|listen|listen|segment-peer|segment-client)\b/),
  "2K scroll": hasPattern(/\b(scroll|clear|less|more)\b/),
};
const baseline = {
  schema: "zeros.zap-rewrite.a0-baseline/1",
  capturedAt: new Date().toISOString(),
  note: "Index of previously captured old-system runs available on this machine. The 20261213 captures are primary; commandMs is the old system's trace-on command window to prompt, not a fresh trace-off run. Missing decisive items are listed explicitly and are not replaced with zeros.",
  primaryOldSystemCaptures: oldPrimary,
  primaryOldSystemSummary: summarizeCommands(oldPrimary),
  allCommandSummary: summarizeCommands(captureIndex),
  decisiveBaselineAvailability,
  missingDecisiveBaselineItems: Object.entries(decisiveBaselineAvailability).filter(([, ok]) => !ok).map(([name]) => name),
  allCaptureCount: captureIndex.length,
  allCaptures: captureIndex,
};

/* ------------------------------- outputs --------------------------------- */

const inputs = {
  schema: "zeros.zap-rewrite.a0-input-manifest/1",
  capturedAt: new Date().toISOString(),
  repo,
  git: gitInfo,
  host,
  toolVersions,
  compileOptions,
  compileInputs,
  timezone,
  fonts: {
    assetFonts: fonts,
    systemFontDirectory: systemFontDir,
    systemFontFileCount: systemFonts.length,
    systemFontFiles: systemFonts,
  },
  nasDataset: {
    ...nasDataset,
    files: nasDataset.files,
  },
  seeds: {
    deterministicSeedMatches: seedMatches,
    randomSourceFiles: randomSources.sort(),
  },
  worktreeFiles,
};

fs.writeFileSync(path.join(outDir, "inputs.json"), `${JSON.stringify(inputs, null, 2)}\n`);
fs.writeFileSync(path.join(outDir, "baseline.json"), `${JSON.stringify(baseline, null, 2)}\n`);
fs.writeFileSync(path.join(outDir, "sealed-manifest.json"), `${JSON.stringify(sealedManifest, null, 2)}\n`);

const summary = {
  outDir: rel(outDir),
  head: gitHead,
  statusEntries: statusLines.length,
  worktreeFiles: worktreeFiles.length,
  worktreeBytes: gitInfo.worktreeTotalBytes,
  nasFiles: nasDataset.fileCount,
  nasBytes: nasDataset.totalBytes,
  fonts: fonts.map((font) => ({ path: font.path, size: font.size, sha256: font.sha256 })),
  protectedImagesOk: protectedImages.every((image) => image.unchanged),
  sealedEntries: sealedManifest.entries.filter((entry) => entry.present).map((entry) => entry.id),
  oldCapturesIndexed: captureIndex.length,
  primaryOldSystemCaptures: oldPrimary.length,
  primaryOldSystemSummary: baseline.primaryOldSystemSummary,
  missingDecisiveBaselineItems: baseline.missingDecisiveBaselineItems,
  seeds: seedMatches.length,
  randomSourceFiles: randomSources.length,
};
fs.writeFileSync(path.join(outDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
fs.writeFileSync(path.join(outDir, "README.md"), [
  "# A0 reproducible input snapshot",
  "",
  `Generated by \`node Toolchain/a0-manifest.mjs --out ${rel(outDir)}\`.`,
  "",
  "- `inputs.json`: HEAD + dirty worktree file hashes, host/tool versions, compile inputs/options, timezone/ICU, fonts, NAS dataset hashes, seeds.",
  "- `baseline.json`: indexed old-system captures (primary 20261213) and explicit missing decisive items.",
  "- `sealed-manifest.json`: independent sealed legacy images/volume/browser captures and protected P0/P2a hash check.",
  "- `summary.json`: compact counts and hashes for review.",
  "",
  `P0/P2a unchanged: \`${protectedImages.every((image) => image.unchanged)}\`.`,
  "",
].join("\n"));

console.log(JSON.stringify(summary, null, 2));
