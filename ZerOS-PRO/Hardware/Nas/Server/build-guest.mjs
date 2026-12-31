/**
 * 把内核和用户态编进 NAS 的客根。
 * 在仓库根目录执行：node ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs
 *
 * 入口是 -slot 2 的原生映像。会装到核心 4 至 7 的程序是 -pie -slot 0。
 * Resource/Bin 里带 main 的每个 .obr 编成 /bin/同名文件，并链上 arg.obr 与 lib/obr/proc/proc.obr。
 * obr.sys.print、obr.sys.oct、obr.fs.path、obr.text.line 分别编成 /lib 下的同名 .zdll，不链进这些程序。
 * Driver/Nic/niclib 编成 /lib/nic.zdll；Driver/Nic/netlib 编成 /lib/netlib.zdll；Driver/Time/time 编成 /lib/time.zdll；
 * Driver/Nic/niccore 链接进内核。离线时区数据库由 provision.mjs 安装。
 * Resource/App 的每个子目录是一个程序：带 main 的那份是入口，目录树里其余 .obr 都链进去。
 * 正式 `/drivers` 只安装产品驱动；`Driver/Test` 夹具不进入正式客根（旧遗留产物会在构建时清理）。
 * 本机红测/诊断程序放在本地工作区（ZEROS_DEV_ROOT，不随仓库交付），默认不参与标准构建；
 * 需要时用本地工作区的 App/build.mjs 按名字单独编进 /app。
 * sh 的客路径仍是 /os/sh。其它程序写成 /app/目录名。*-check.obr 只在宿主编过，不装进客根。
 * 不写 .zap。编完再跑 provision.mjs，已有的 /boot/display 和 /boot/debug 不覆盖。
 * 默认走旧 ZPB1/ZNB1/ZLO1 客程序构建（现有 Obr 用户态仍使用位地址/KABI 兼容 ABI）；--zbin 选择 ZBIN/ZCP3 并行客程序构建。
 * 默认非内核目标（含 `/drivers` 输入驱动）走 legacy，产出可运行的 ZPB1 `.zo`；`--zbin` 的 `-driver` kind=3 驱动当前仅做编译/打包/缓存校验（ZBIN 客运行时 ABI 不支持旧位地址 home 与 57/170/171 服务），不是可运行产品路径。
 * 默认不生成 .debug；需要 B2 源行映射时显式加 --debug-maps。
 * 普通构建会删除旧的 kernel/start.debug 和 os/sh.debug，避免用旧表错误归属源行。
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  formatDriverMeta,
  formatDriversIndex,
  guestTargets,
  kernelZbinArgs,
  materializeTemporary,
  validateDriverMetaBytes,
} from "../../../../Toolchain/Build/Plan.mjs";
import { cacheKey, commitCache, defaultCacheDir, hashFile, pruneCache, readCache, sha256 } from "../../../../Toolchain/Build/Cache.mjs";
import { clearLinkCache, linkKey, readLinkCache, writeLinkCache } from "../../../../Toolchain/Build/LinkCache.mjs";
import { resolveJobs, runPool } from "../../../../Toolchain/Build/Pool.mjs";
import {
  ZbinBuildCache,
  buildZbinSourceTargetInput,
  collectZbinOutputArtifacts,
  pruneZbinCache,
  resolveZbinCacheDir,
  resolveZbinCacheMaxBytes,
  validateZbinArtifactBundle,
  writeZbinArtifactBundle,
} from "../../../../Toolchain/Build/ZbinSupport.mjs";

const SiblingImplementations = new Set(["obr.sys.math", "obr.sys.os", "obr.sys.smp", "obr.draw.font", "obr.draw.ui", "obr.gpu"]);
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../../../..");
const product = path.resolve(repo, "ZerOS-PRO");
const root = path.resolve(here, "../Root");
const compiler = path.resolve(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
const lib = path.resolve(repo, "Compiler/ObrCompiler/lib");
const memory = path.resolve(product, "Hardware/Memory");
const board = path.resolve(product, "Hardware/Motherboard");
const nicDriver = path.resolve(repo, "Driver/Nic");
const curlDriver = path.resolve(repo, "Driver/Curl");
const inputDriver = path.resolve(repo, "Driver/Input");
const gpuDriver = path.resolve(repo, "Driver/Gpu");
const timeDriver = path.resolve(repo, "Driver/Time");
const resourceBin = path.resolve(product, "Resource/Bin");

function isInside(parent, candidate) {
  const rel = path.relative(path.resolve(parent), path.resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/* 构建产物和清单只允许写到目标 Root/自定义输出目录，禁止覆盖只读源树 Resource/Bin。 */
function assertOutputPathAllowed(filePath, what) {
  if (isInside(resourceBin, filePath)) {
    throw new Error(`${what} 拒绝写入源文件目录 Resource/Bin: ${filePath}`);
  }
}

function parseOptions(argv) {
  const options = {
    debugMaps: false,
    jobs: "auto",
    serial: false,
    verify: false,
    incremental: false,
    full: false,
    zbin: false,
    legacy: false,
    force: false,
    dryRun: false,
    verbose: false,
    cacheDir: null,
    cacheDirSet: false,
    cacheMaxBytes: 0,
    cacheMaxBytesSet: false,
    linkCache: false,
    clearLinkCache: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--debug-maps") options.debugMaps = true;
    else if (arg === "--serial") options.serial = true;
    else if (arg === "--verify") options.verify = true;
    else if (arg === "--incremental") options.incremental = true;
    else if (arg === "--full") options.full = true;
    else if (arg === "--zbin") options.zbin = true;
    else if (arg === "--legacy") options.legacy = true;
    else if (arg === "--force") options.force = true;
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--verbose") options.verbose = true;
    else if (arg === "--link-cache") options.linkCache = true;
    else if (arg === "--clear-link-cache") options.clearLinkCache = true;
    else if (arg === "--jobs" || arg === "--cache-dir" || arg === "--cache-max-bytes") {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${arg} 缺少值`);
      index += 1;
      if (arg === "--jobs") options.jobs = value;
      else if (arg === "--cache-dir") {
        options.cacheDir = path.resolve(repo, value);
        options.cacheDirSet = true;
      } else {
        const bytes = Number(value);
        if (!Number.isInteger(bytes) || bytes < 0) throw new Error(`--cache-max-bytes 必须是非负整数，收到 ${value}`);
        options.cacheMaxBytes = bytes;
        options.cacheMaxBytesSet = true;
      }
    }
  }
  if (options.legacy && options.zbin) throw new Error("--legacy 不能与 --zbin 同时使用");
  if (options.serial && options.zbin) throw new Error("--serial 不能与 --zbin 同时使用");
  if (options.serial) options.legacy = true;
  /* Shipped Obr userland still uses the legacy bit-address home/KABI ABI.
     Keep legacy guest outputs as the product default; new ZCP3/ZBIN guests
     remain available through the explicit --zbin path. */
  options.zbin = options.zbin && !options.serial;
  options.legacy = !options.zbin;
  if (!options.cacheDirSet) {
    options.cacheDir = options.zbin ? resolveZbinCacheDir(repo, { env: process.env }) : defaultCacheDir(repo);
  }
  if (options.zbin && !options.cacheMaxBytesSet) {
    options.cacheMaxBytes = resolveZbinCacheMaxBytes(null, { env: process.env });
  }
  options.jobs = resolveJobs(options.jobs);
  if (options.serial) options.jobs = 1;
  /* 增量路径的对象只作语法/缓存键，obrld 会按完整程序重建；链接缓存是最终产物级别的缓存，
     默认跟 --incremental 一起开，避免每次重新链接 206 个目标。 */
  if (options.incremental) options.linkCache = true;
  return options;
}

const options = parseOptions(process.argv.slice(2));
const debugMaps = options.debugMaps;
const debugFiles = [
  path.resolve(root, "kernel/start.debug"),
  path.resolve(root, "os/sh.debug"),
];
if (!debugMaps && !process.env.ZEROS_ZBIN_GUEST_PLAN) {
  for (const file of debugFiles) {
    fs.rmSync(file, { force: true });
  }
}

/* 默认是 modern 全量并行 legacy 客程序构建；不加并行选项时走旧串行路径；--zbin 选择 ZBIN 并行构建。
   --incremental 是迭代快路径：ZBIN 按目标内容缓存，旧链路用对象缓存 + 链接缓存。 */
const modernRequested = options.incremental || options.full || options.force || options.dryRun
  || options.verify || options.verbose || options.jobs !== 1 || options.cacheDirSet || options.linkCache || options.clearLinkCache;
const modern = !options.serial && (!options.legacy || modernRequested);
if (modern) {
  const code = await runModernBuild(options);
  process.exit(code);
}

const kernelIncludes = [
  "Init",
  "Proc",
  "Mm",
  "Sched",
  "Fs",
  "Exec",
  "Font",
  "Text",
  "Test",
].map((name) => path.resolve(product, "Kernel", name));

function run(args) {
  const result = spawnSync(compiler, args, { encoding: "utf8" });
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || result.error?.message || "obrc 失败").trim();
    throw new Error(detail);
  }
}

function compile(sources, output, extra) {
  assertOutputPathAllowed(output, "legacy build output");
  fs.mkdirSync(path.dirname(output), { recursive: true });
  try {
    run([...sources, "--legacy", ...extra, "-o", output]);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${sources[0]}\n${detail}`);
  }
}

function relative(file) {
  return path.relative(repo, file).split(path.sep).join("/");
}

function runAsync(args, label) {
  return new Promise((resolve, reject) => {
    const child = spawn(args[0], args.slice(1), { cwd: repo, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr?.on("data", (chunk) => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      const detail = (stderr || stdout || `${label} 失败（退出码 ${code}）`).trim();
      reject(new Error(detail));
    });
  });
}

function importNames(text) {
  const names = [];
  for (const match of text.matchAll(/^\s*import\s+([A-Za-z_][A-Za-z0-9_.]*)\s*;/gm)) names.push(match[1]);
  return names;
}

function headerRelatives(name) {
  const relatives = [`${name}.mr`];
  if (name.includes(".")) relatives.push(`${name.replace(/\./g, "/")}.mr`);
  return relatives;
}

function resolveHeaderFile(name, directories) {
  for (const directory of directories) {
    for (const relative of headerRelatives(name)) {
      const candidate = path.join(directory, relative);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function headerHashes(source, includes) {
  const directories = [path.dirname(source), ...includes];
  const seen = new Map();
  const seenFiles = new Set();
  const missing = [];
  let visit = null;
  const visitFileImports = (file) => {
    if (seenFiles.has(file)) return;
    seenFiles.add(file);
    for (const inner of importNames(fs.readFileSync(file, "utf8"))) visit(inner);
  };
  visit = (name) => {
    if (seen.has(name)) return;
    const found = resolveHeaderFile(name, directories);
    if (found === null) {
      seen.set(name, null);
      missing.push(name);
      return;
    }
    seen.set(name, "#visiting");
    const text = fs.readFileSync(found, "utf8");
    let digest = sha256(text);
    const base = found.endsWith(".mr") ? found.slice(0, -3) : found;
    const manifestPath = `${base}.manifest`;
    if (fs.existsSync(manifestPath)) {
      const manifest = fs.readFileSync(manifestPath, "utf8");
      digest = sha256(`${digest}\nmanifest\n${manifest}`);
      for (const line of manifest.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("impl ")) continue;
        const impl = trimmed.slice("impl ".length).trim();
        if (impl.length === 0) continue;
        const implPath = path.resolve(path.dirname(manifestPath), impl);
        if (!fs.existsSync(implPath)) continue;
        digest = sha256(`${digest}\nimpl\n${implPath}\n${fs.readFileSync(implPath, "utf8")}`);
        visitFileImports(implPath);
      }
    }
    if (SiblingImplementations.has(name)) {
      const sibling = `${base}.obr`;
      if (fs.existsSync(sibling)) {
        digest = sha256(`${digest}\nobr\n${fs.readFileSync(sibling, "utf8")}`);
        visitFileImports(sibling);
      }
    }
    seen.set(name, digest);
    for (const inner of importNames(text)) visit(inner);
  };
  for (const name of importNames(fs.readFileSync(source, "utf8"))) visit(name);

  return {
    hashes: [...seen.entries()].sort(([left], [right]) => left.localeCompare(right)),
    missing: missing.sort(),
  };
}

function finalizeTarget(target, output) {
  if (target.copyTo) {
    for (const copy of target.copyTo) {
      fs.copyFileSync(output, copy);
      if (target.chmod !== undefined) fs.chmodSync(copy, target.chmod);
    }
  }
  if (target.chmod !== undefined && fs.existsSync(output)) fs.chmodSync(output, target.chmod);
}

/* Write one `/drivers/<name>.zo.drvmeta` next to the compiled driver image;
   non-driver targets remove any stale sidecar left at the same output path. */
function writeDriverMetaSidecar(target, outputPath) {
  if (typeof outputPath !== "string" || outputPath.length === 0) return null;
  const metaPath = `${outputPath}.drvmeta`;
  assertOutputPathAllowed(metaPath, "driver metadata");
  if (!target || target.driverMeta === undefined || target.driverMeta === null) {
    fs.rmSync(metaPath, { force: true });
    return null;
  }
  fs.mkdirSync(path.dirname(metaPath), { recursive: true });
  fs.writeFileSync(metaPath, formatDriverMeta(target.driverMeta), "utf8");
  if (target.chmod !== undefined) fs.chmodSync(metaPath, 0o644);
  return metaPath;
}

/* Shared libraries always carry the deterministic `.obrmeta` sidecar, including
   link-cache hits where the linker is not invoked in the final output directory. */
function writeSharedModuleMeta(target, outputPath) {
  if (!target || !Array.isArray(target.linkFlags) || !target.linkFlags.includes("-shared")) return null;
  if (typeof outputPath !== "string" || !outputPath.endsWith(".zdll") || target.temporary === true) return null;
  const metaPath = `${outputPath}.obrmeta`;
  assertOutputPathAllowed(metaPath, "module metadata");
  const moduleName = path.basename(outputPath).slice(0, -5);
  fs.mkdirSync(path.dirname(metaPath), { recursive: true });
  fs.writeFileSync(metaPath, `obr-module-meta 1\nmodule ${moduleName}\nversion 0.0.0\nabi 1\n`, "utf8");
  if (target.chmod !== undefined) fs.chmodSync(metaPath, 0o644);
  return metaPath;
}

/* Regenerate `/drivers/drivers.index` from the current non-temporary driver
   targets only. Stale `.drvmeta` files in managed output directories are
   removed, expected sidecars must exist and match the target's metadata, and
   temporary build outputs are never indexed. */
function writeDriversIndexes(targets) {
  const expectedByDir = new Map();
  for (const target of targets) {
    if (!target || target.driverMeta === undefined || target.driverMeta === null) continue;
    if (target.temporary === true) continue;
    if (typeof target.output !== "string" || target.output.length === 0) {
      throw new Error(`driver target ${target.id ?? "?"} has driverMeta but no output path`);
    }
    const canonical = formatDriverMeta(target.driverMeta);
    const metaPath = `${target.output}.drvmeta`;
    assertOutputPathAllowed(metaPath, "driver metadata index");
    const directory = path.resolve(path.dirname(metaPath));
    const name = path.basename(metaPath);
    let expected = expectedByDir.get(directory);
    if (!expected) {
      expected = new Map();
      expectedByDir.set(directory, expected);
    }
    if (expected.has(name)) {
      throw new Error(`duplicate driver metadata output ${name} in ${directory}`);
    }
    expected.set(name, { metaPath, canonical, target });
  }
  for (const [directory, expected] of expectedByDir) {
    if (!fs.existsSync(directory)) {
      throw new Error(`driver output directory missing: ${directory}`);
    }
    const names = [];
    for (const [name, entry] of expected) {
      if (!fs.existsSync(entry.metaPath)) {
        throw new Error(`missing driver metadata sidecar ${entry.metaPath}`);
      }
      const bytes = fs.readFileSync(entry.metaPath);
      validateDriverMetaBytes(bytes, `driver metadata ${name}`);
      if (!bytes.equals(Buffer.from(entry.canonical, "utf8"))) {
        throw new Error(`driver metadata sidecar ${entry.metaPath} does not match target ${entry.target.id ?? name}`);
      }
      names.push(name);
    }
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".drvmeta")) continue;
      if (!expected.has(entry.name)) {
        fs.rmSync(path.join(directory, entry.name), { force: true });
      }
    }
    const indexPath = path.join(directory, "drivers.index");
    assertOutputPathAllowed(indexPath, "drivers index");
    fs.writeFileSync(indexPath, formatDriversIndex(names), "utf8");
  }
}

function isDriverTarget(target) {
  return target.driver === true
    || (target.driverMeta !== undefined && target.driverMeta !== null);
}

function zbinCompileFlags(target) {
  return [
    "-zbin",
    ...(target.id === "kernel" ? kernelZbinArgs.slice(1) : []),
    ...(isDriverTarget(target) ? ["-driver"] : []),
    ...target.flags,
  ];
}

function zbinTargetKind(target, flags = zbinCompileFlags(target)) {
  if (isDriverTarget(target) || flags.includes("-driver") || flags.includes("--driver")) return "driver";
  if (target.linkFlags.includes("-shared") || flags.includes("-shared")) return "shared";
  return "executable";
}

function compileTargetArgs(target, zbin) {
  const extra = zbin ? zbinCompileFlags(target) : ["--legacy", ...target.flags];
  return [compiler, ...target.sources, ...extra];
}

async function compileTargetToFile(target, output, zbin = true) {
  const writtenOutput = target.linkFlags.includes("-shared") && !output.endsWith(".zdll") ? `${output}.zdll` : output;
  assertOutputPathAllowed(writtenOutput, "build output");
  fs.mkdirSync(path.dirname(writtenOutput), { recursive: true });
  try {
    await runAsync([...compileTargetArgs(target, zbin), "-o", writtenOutput], target.id);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${target.sources[0]}\n${detail}`);
  }
  return writtenOutput;
}

async function compileFullTarget(target, output, zbin = false) {
  const writtenOutput = await compileTargetToFile(target, output, zbin);
  finalizeTarget(target, writtenOutput);
  if (target.temporary !== true) writeDriverMetaSidecar(target, writtenOutput);
  writeSharedModuleMeta(target, writtenOutput);
  return writtenOutput;
}

function removeObsoleteNicArtifacts() {
  for (const file of [
    path.resolve(root, "lib/nicflat.zdll"),
    path.resolve(root, "drivers/nic-v2.zo"),
    path.resolve(root, "drivers/nic-v2.manifest"),
  ]) {
    fs.rmSync(file, { force: true });
  }
  /* 历史构建曾把 Driver/Test 夹具装进正式 /drivers；清理旧产物，
     正式构建只保留产品驱动与带 .drvmeta 清单的驱动。 */
  for (const name of [
    "bad", "capbad", "depbad", "flat-v1", "flatloop", "flatwrite",
    "gpuflat", "handover", "holdover", "plaina", "plainb", "plainc",
  ]) {
    fs.rmSync(path.resolve(root, `drivers/${name}.zo`), { force: true });
  }
  /* 历史测试/崩溃运行遗留在正式客根的夹具和日志不随产品发布。 */
  fs.rmSync(path.resolve(root, "test"), { recursive: true, force: true });
  fs.rmSync(path.resolve(root, "var/log/crash.log"), { force: true });
  /* ZXD2 完整自检夹具只在诊断启动时按 /boot/diagnostics 生成，正常客根不保留 512 MiB 测试数据。 */
  fs.rmSync(path.resolve(root, "tmp/big512.bin"), { force: true });
  fs.rmSync(path.resolve(root, "tmp/zxd2-data.txt"), { force: true });
}

function runProvision() {
  const provision = spawnSync(process.execPath, [path.resolve(here, "provision.mjs")], { encoding: "utf8" });
  if (provision.status !== 0) {
    const detail = (provision.stderr || provision.stdout || provision.error?.message || "provision 失败").trim();
    throw new Error(detail);
  }
  if (provision.stdout && provision.stdout.trim().length > 0) {
    process.stdout.write(provision.stdout);
  }
}

/* 验证增量/链接产物与整单元编译逐字节一致。当前只验内核：它跨模块最多，启动路径最敏感。
   --verify 是门禁用，不进入默认构建；全量并行构建也可以加，代价是再编一次内核。 */
async function verifyKernel(targets) {
  const target = targets.find((item) => item.id === "kernel");
  if (target === undefined) throw new Error("verify: 目标里没有 kernel");
  const temporary = path.join(os.tmpdir(), `zeros-verify-kernel-${process.pid}-${Date.now()}`);
  try {
    const installed = fs.existsSync(target.output) ? fs.readFileSync(target.output) : null;
    const installedZbin = installed !== null
      && installed.length >= 4
      && installed[0] === 0x5a && installed[1] === 0x42 && installed[2] === 0x49 && installed[3] === 0x4e;
    const modeArgs = installedZbin ? [...kernelZbinArgs] : ["--legacy"];
    await runAsync([compiler, ...target.sources, ...modeArgs, ...target.flags, "-o", temporary], "verify/kernel");
    const want = sha256(fs.readFileSync(target.output));
    const got = sha256(fs.readFileSync(temporary));
    if (want !== got) {
      throw new Error(`verify kernel: 全量输出与当前产物不一致 want=${want} got=${got}`);
    }
    process.stdout.write(`verify kernel ok sha256=${want}\n`);
  } finally {
    fs.rmSync(temporary, { force: true });
    fs.rmSync(`${temporary}.debug`, { force: true });
  }
}

/* Legacy guest incremental kernel cache key (Cache.mjs .cache/obr zlo format).
   Kept byte-for-byte compatible with the old backend; new ZBIN builds use
   ZbinSupport.buildZbinSourceTargetInput instead. */
function zbinTargetKey(target, compilerHash) {
  const flags = [
    "-zbin",
    ...(target.id === "kernel" ? kernelZbinArgs.slice(1) : []),
    ...(target.driver === true ? ["-driver"] : []),
    ...target.linkFlags,
  ];
  const sources = target.sources.map((source) => ({
    path: relative(source),
    sha256: hashFile(source),
    headers: headerHashes(source, target.includes),
  }));
  return cacheKey({
    format: "zbin1",
    abiVersion: 1,
    languageVersion: 2,
    compiler: compilerHash,
    target: target.id,
    flags,
    includes: target.includes.map(relative),
    sources,
  });
}

async function runZbinBuild(options, targets, started, planOverride = null) {
  const incremental = options.incremental && !options.full;
  const compilerHash = hashFile(compiler);
  const compilerIdentity = { tool: "obrc", identity: compilerHash, tag: "" };
  const cache = incremental
    ? new ZbinBuildCache({
        cacheDir: options.cacheDir,
        maxBytes: options.cacheMaxBytes,
        read: !options.force,
        write: true,
        force: options.force,
      })
    : null;
  let hits = 0;
  let misses = 0;
  let corrupt = 0;
  if (incremental) fs.mkdirSync(options.cacheDir, { recursive: true });
  await runPool(targets, options.jobs, async (target) => {
    const temporary = target.temporary === true;
    const output = materializeTemporary(target);
    const writtenOutput = target.linkFlags.includes("-shared") && !output.endsWith(".zdll") ? `${output}.zdll` : output;
    try {
      if (!incremental || temporary) {
        await compileFullTarget(target, output, true);
        return;
      }
      const flags = zbinCompileFlags(target);
      const kind = zbinTargetKind(target, flags);
      const expectDebug = flags.includes("-debug");
      const primaryName = path.basename(writtenOutput);
      const input = buildZbinSourceTargetInput({
        repoRoot: repo,
        action: "zbin:build",
        targetId: target.id,
        kind,
        compiler: compilerIdentity,
        flags,
        includes: target.includes,
        sources: target.sources,
        options: {
          outputName: primaryName,
          ...(target.driverMeta !== undefined && target.driverMeta !== null ? { driverMeta: target.driverMeta } : {}),
        },
      });
      const requireDriverMeta = target.driverMeta !== undefined && target.driverMeta !== null;
      const validateArtifacts = (artifacts) =>
        validateZbinArtifactBundle({
          artifacts,
          primaryName,
          expectedKind: kind,
          requireDebug: expectDebug,
          requireDriverMeta,
        });
      const cached = await cache.lookup(input, { validateArtifacts });
      if (cached.hit) {
        writeZbinArtifactBundle({ artifacts: cached.artifacts, outputPath: writtenOutput, primaryName });
        finalizeTarget(target, writtenOutput);
        writeDriverMetaSidecar(target, writtenOutput);
        writeSharedModuleMeta(target, writtenOutput);
        hits += 1;
        if (options.verbose) process.stdout.write(`hit  ${target.id}\n`);
        return;
      }
      if (cached.status === "corrupt") {
        corrupt += 1;
        process.stderr.write(`build-guest: recovered corrupt ZBIN cache entry for ${target.id}: ${cached.reason ?? "unknown"}\n`);
      }
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-zbin-cache-"));
      try {
        const tempOutput = path.join(tempDir, primaryName);
        const tempWritten = await compileTargetToFile(target, tempOutput, true);
        if (path.basename(tempWritten) !== primaryName) {
          throw new Error(`unexpected temporary output name ${tempWritten}`);
        }
        if (requireDriverMeta) writeDriverMetaSidecar(target, tempWritten);
        const artifacts = collectZbinOutputArtifacts(tempWritten, primaryName, { requireDebug: expectDebug });
        validateZbinArtifactBundle({
          artifacts,
          primaryName,
          expectedKind: kind,
          requireDebug: expectDebug,
          requireDriverMeta,
        });
        await cache.store(input, artifacts);
        writeZbinArtifactBundle({ artifacts, outputPath: writtenOutput, primaryName });
        finalizeTarget(target, writtenOutput);
        writeSharedModuleMeta(target, writtenOutput);
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
      misses += 1;
      if (options.verbose) process.stdout.write(`miss ${target.id}\n`);
    } finally {
      if (temporary) fs.rmSync(path.dirname(output), { recursive: true, force: true });
    }
  });
  if (options.verify) await verifyKernel(targets);
  writeDriversIndexes(targets);
  if (options.cacheMaxBytes > 0) {
    if (cache !== null) await cache.prune();
    else await pruneZbinCache(options.cacheDir, options.cacheMaxBytes);
  }
  if (planOverride === null) {
    removeObsoleteNicArtifacts();
    runProvision();
  } else {
    if (!planOverride.skipObsoleteCleanup) removeObsoleteNicArtifacts();
    if (!planOverride.skipProvision) runProvision();
  }
  const cacheStatus = incremental ? ` hits=${hits} misses=${misses}${corrupt > 0 ? ` corrupt=${corrupt}` : ""}` : "";
  process.stdout.write(`guest ok mode=${incremental ? "zbin-cache" : "zbin-full"} targets=${targets.length}${cacheStatus} jobs=${options.jobs} ms=${Date.now() - started}\n`);
  return 0;
}

function loadGuestPlanOverride() {
  const planFile = process.env.ZEROS_ZBIN_GUEST_PLAN;
  if (!planFile) return null;
  const absolute = path.resolve(planFile);
  const base = path.dirname(absolute);
  const plan = JSON.parse(fs.readFileSync(absolute, "utf8"));
  if (!plan || typeof plan !== "object" || !Array.isArray(plan.targets) || plan.targets.length === 0) {
    throw new Error("ZEROS_ZBIN_GUEST_PLAN requires a non-empty targets array");
  }
  const targets = plan.targets.map((raw, index) => {
    if (raw === null || typeof raw !== "object") {
      throw new Error(`ZEROS_ZBIN_GUEST_PLAN targets[${index}] must be an object`);
    }
    const id = String(raw.id ?? `target-${index}`);
    const sources = (Array.isArray(raw.sources) ? raw.sources : []).map((entry) => path.resolve(base, String(entry)));
    if (sources.length === 0) throw new Error(`ZEROS_ZBIN_GUEST_PLAN target ${id} requires sources`);
    const includes = (Array.isArray(raw.includes) ? raw.includes : []).map((entry) => path.resolve(base, String(entry)));
    const linkFlags = (Array.isArray(raw.linkFlags) ? raw.linkFlags : []).map((flag) => String(flag));
    const extraFlags = (Array.isArray(raw.extraFlags) ? raw.extraFlags : []).map((flag) => String(flag));
    const flags = Array.isArray(raw.flags)
      ? raw.flags.map((flag) => String(flag))
      : [...includes.flatMap((dir) => ["-I", dir]), ...linkFlags, ...extraFlags];
    const output = raw.output === undefined || raw.output === null || raw.output === ""
      ? ""
      : path.resolve(base, String(raw.output));
    const target = { ...raw, id, sources, includes, linkFlags, flags, output };
    if (target.driverMeta !== undefined && target.driverMeta !== null) {
      formatDriverMeta(target.driverMeta);
      if (target.temporary !== true && output.length === 0) {
        throw new Error(`ZEROS_ZBIN_GUEST_PLAN target ${id} has driverMeta but no output path`);
      }
      if (output.length > 0) target.driverMetaOutput = `${output}.drvmeta`;
    }
    return target;
  });
  return {
    targets,
    skipProvision: plan.skipProvision !== false,
    skipObsoleteCleanup: plan.skipObsoleteCleanup !== false,
  };
}

async function runModernBuild(options) {
  if (options.clearLinkCache) {
    const linkCacheDir = options.cacheDirSet ? options.cacheDir : defaultCacheDir(repo);
    await clearLinkCache(linkCacheDir);
    process.stdout.write(`guest link-cache cleared ${relative(linkCacheDir)}\n`);
    return 0;
  }
  const guestPlan = options.zbin ? loadGuestPlanOverride() : null;
  const targets = guestPlan !== null ? guestPlan.targets : guestTargets(repo, { debugMaps: options.debugMaps });
  if (options.dryRun) {
    const zbinIncremental = options.zbin && options.incremental && !options.full;
    const legacyIncremental = !options.zbin && options.incremental && !options.full;
    const mode = options.zbin ? (zbinIncremental ? "zbin-cache" : "zbin-full") : (legacyIncremental ? "incremental" : "full");
    process.stdout.write(`mode=${mode} jobs=${options.jobs} targets=${targets.length}\n`);
    for (const target of targets) {
      const output = target.temporary ? target.outputName : relative(target.output);
      /* The shipped kernel is always ZBIN/ZCP3 even when guest userland is
         built in legacy mode; --serial keeps the historical all-legacy path. */
      const kernelZbin = target.id === "kernel" && !options.serial;
      const kind = kernelZbin
        ? (options.zbin && zbinIncremental ? "zbin-cache" : "zbin")
        : options.zbin
          ? (zbinIncremental ? "zbin-cache" : "zbin")
          : (legacyIncremental ? "zlo" : "full");
      process.stdout.write(`${kind}: ${target.id} -> ${output} sources=${target.sources.length}\n`);
    }
    return 0;
  }
  if (!fs.existsSync(compiler)) throw new Error(`找不到宿主编译器 ${compiler}`);
  const started = Date.now();
  if (options.zbin) return await runZbinBuild(options, targets, started, guestPlan);

  const incremental = options.incremental && !options.full;
  const obrld = path.join(path.dirname(compiler), process.platform === "win32" ? "obrld.exe" : "obrld");
  if (incremental && !fs.existsSync(obrld)) throw new Error(`找不到 ${obrld}`);
  let hits = 0;
  let misses = 0;
  let linkHits = 0;

  if (!incremental) {
    await runPool(targets, options.jobs, async (target) => {
      const temporary = target.temporary === true;
      const output = materializeTemporary(target);
      try {
        await compileFullTarget(target, output, target.id === "kernel");
      } finally {
        if (temporary) fs.rmSync(path.dirname(output), { recursive: true, force: true });
      }
    });
    if (options.verify) await verifyKernel(targets);
    writeDriversIndexes(targets);
    removeObsoleteNicArtifacts();
    runProvision();
    process.stdout.write(`guest ok mode=full targets=${targets.length} jobs=${options.jobs} ms=${Date.now() - started}\n`);
    return 0;
  }

  const compilerHash = hashFile(compiler);
  const linkerHash = hashFile(obrld);
  fs.mkdirSync(options.cacheDir, { recursive: true });
  const inflight = new Map();
  async function buildObject(source, includes, key, headers) {
    if (!options.force) {
      const cached = await readCache(options.cacheDir, key);
      if (cached !== null) {
        hits += 1;
        if (options.verbose) process.stdout.write(`hit  ${relative(source)}\n`);
        return cached.path;
      }
    }
    const temp = path.join(options.cacheDir, `${key}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`);
    fs.mkdirSync(path.dirname(temp), { recursive: true });
    await runAsync([compiler, "-c", "-S", "--legacy", source, "-o", temp, "-version", "2", ...includes.flatMap((dir) => ["-I", dir])], relative(source));
    const committed = await commitCache(options.cacheDir, key, temp, {
      compiler: compilerHash,
      source: relative(source),
      sourceHash: sha256(fs.readFileSync(source)),
      headers: headers.hashes,
      missingHeaders: headers.missing,
      includes: includes.map(relative),
      flags: ["-c", "-S", "--legacy"],
      languageVersion: 2,
      format: "zlo1",
    });
    misses += 1;
    if (options.verbose) process.stdout.write(`miss ${relative(source)}\n`);
    return committed.path;
  }
  await runPool(targets, options.jobs, async (target) => {
    const temporary = target.temporary === true;
    const output = materializeTemporary(target);
    const objects = [];
    const headerKeys = [];
    try {
      if (target.id === "kernel") {
        /* Kernel format stays ZBIN/ZCP3 while guest userland keeps the legacy
           object/link cache pipeline. Reuse the ZBIN content cache so repeated
           guest builds do not recompile the kernel every time. */
        const writtenOutput = target.linkFlags.includes("-shared") && !output.endsWith(".zdll") ? `${output}.zdll` : output;
        const debugRequested = target.debug === true || options.debugMaps;
        const cacheable = !temporary && !options.force && !debugRequested;
        if (cacheable) {
          const key = zbinTargetKey(target, compilerHash);
          const cached = await readCache(options.cacheDir, key);
          if (cached !== null) {
            fs.mkdirSync(path.dirname(writtenOutput), { recursive: true });
            fs.copyFileSync(cached.path, writtenOutput);
            fs.rmSync(`${writtenOutput}.debug`, { force: true });
            finalizeTarget(target, writtenOutput);
            hits += 1;
            if (options.verbose) process.stdout.write(`hit  ${target.id}\n`);
            return;
          }
          const tempDir = path.join(options.cacheDir, `.zbin-tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
          fs.mkdirSync(tempDir, { recursive: true });
          try {
            const tempOutput = path.join(tempDir, path.basename(writtenOutput));
            await compileFullTarget(target, tempOutput, true);
            const committed = await commitCache(options.cacheDir, key, tempOutput, {
              compiler: compilerHash,
              target: target.id,
              flags: "-zbin",
              includes: target.includes.map(relative),
              sources: target.sources.map(relative),
              format: "zbin1",
            });
            fs.mkdirSync(path.dirname(writtenOutput), { recursive: true });
            fs.copyFileSync(committed.path, writtenOutput);
            fs.rmSync(`${writtenOutput}.debug`, { force: true });
            finalizeTarget(target, writtenOutput);
          } finally {
            fs.rmSync(tempDir, { recursive: true, force: true });
          }
          misses += 1;
          if (options.verbose) process.stdout.write(`miss ${target.id}\n`);
          return;
        }
        await compileFullTarget(target, output, true);
        fs.rmSync(`${output}.debug`, { force: true });
        finalizeTarget(target, output);
        return;
      }
      for (const source of target.sources) {
        const sourceRelative = relative(source);
        const headers = headerHashes(source, target.includes);
        headerKeys.push({ source: sourceRelative, hashes: headers.hashes, missing: headers.missing });
        const key = cacheKey({
          format: "zlo1",
          abiVersion: 1,
          languageVersion: 2,
          compiler: compilerHash,
          source: sourceRelative,
          sourceHash: sha256(fs.readFileSync(source)),
          headers: headers.hashes,
          includes: target.includes.map(relative),
          flags: ["-c", "-S", "--legacy"],
        });
        if (!inflight.has(key)) inflight.set(key, buildObject(source, target.includes, key, headers));
        objects.push(await inflight.get(key));
      }
      fs.mkdirSync(path.dirname(output), { recursive: true });
      const dynamic = target.sources.some((source) => fs.readFileSync(source, "utf8").includes("#DYN"));
      const linkFlags = ["--legacy", ...target.linkFlags, ...(dynamic ? ["--dynamic"] : [])];
      const linkIncludes = target.includes.flatMap((dir) => ["-I", dir]);
      const writtenOutput = target.linkFlags.includes("-shared") && !output.endsWith(".zdll") ? `${output}.zdll` : output;
      /* -c -S 对象只有入口源；obrld 会按清单拉入 impl 源。链接缓存键必须同时含头/清单/impl 摘要，
         否则改实现文件后仍会命中旧产物。 */
      const headerKey = sha256(JSON.stringify(headerKeys));
      const keyParts = [...linkFlags, ...target.includes, `headers:${headerKey}`, `linker:${linkerHash}`];
      if (target.driverMeta !== undefined && target.driverMeta !== null) {
        keyParts.push(`driverMeta:${sha256(formatDriverMeta(target.driverMeta))}`);
      }
      const key = linkKey(objects, keyParts, target.id);
      let linkHit = false;
      if (options.linkCache && !options.force && !options.debugMaps) {
        linkHit = await readLinkCache(options.cacheDir, key, writtenOutput);
        if (linkHit) linkHits += 1;
      }
      if (!linkHit) {
        try {
          await runAsync([obrld, ...objects, ...linkFlags, ...linkIncludes, "-o", output], target.id);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          throw new Error(`${target.id}\n${detail}`);
        }
        if (options.linkCache && !options.debugMaps) await writeLinkCache(options.cacheDir, key, writtenOutput, { target: target.id });
      }
      finalizeTarget(target, writtenOutput);
      if (target.temporary !== true) writeDriverMetaSidecar(target, writtenOutput);
      writeSharedModuleMeta(target, writtenOutput);
    } finally {
      if (temporary) fs.rmSync(path.dirname(output), { recursive: true, force: true });
    }
  });
  if (options.verify) await verifyKernel(targets, false);
  writeDriversIndexes(targets);
  if (options.cacheMaxBytes > 0) await pruneCache(options.cacheDir, options.cacheMaxBytes);
  removeObsoleteNicArtifacts();
  runProvision();
  const linkStatus = options.linkCache ? ` linkHits=${linkHits}` : "";
  process.stdout.write(`guest ok mode=incremental targets=${targets.length} hits=${hits} misses=${misses}${linkStatus} jobs=${options.jobs} ms=${Date.now() - started}\n`);
  return 0;
}

if (!fs.existsSync(compiler)) {
  throw new Error(`找不到宿主编译器 ${compiler}`);
}

const kernel = path.resolve(product, "Kernel");
compile(
  [
    path.resolve(kernel, "Init/start.obr"),
    path.resolve(kernel, "Proc/task.obr"),
    path.resolve(kernel, "Proc/pool.obr"),
    path.resolve(kernel, "Proc/sig.obr"),
    path.resolve(kernel, "Mm/mm.obr"),
    path.resolve(kernel, "Mm/window.obr"),
    path.resolve(kernel, "Sched/sched.obr"),
    path.resolve(kernel, "Fs/vfs.obr"),
    path.resolve(kernel, "Fs/pipe.obr"),
    path.resolve(kernel, "Fs/dev.obr"),
    path.resolve(kernel, "Fs/console.obr"),
    path.resolve(kernel, "Fs/congrid.obr"),
    path.resolve(kernel, "Fs/conline.obr"),
    path.resolve(kernel, "Fs/frame.obr"),
    path.resolve(kernel, "Fs/comm.obr"),
    path.resolve(kernel, "Exec/exec.obr"),
    path.resolve(kernel, "Exec/flat.obr"),
    path.resolve(kernel, "Exec/drv.obr"),
    path.resolve(kernel, "Exec/boot.obr"),
    path.resolve(kernel, "Exec/spawn.obr"),
    path.resolve(kernel, "Exec/imagecheck.obr"),
    path.resolve(product, "System/Loader/loader.obr"),
    path.resolve(kernel, "Font/font.obr"),
    path.resolve(kernel, "Text/utf8.obr"),
    path.resolve(kernel, "Test/suite.obr"),
    path.resolve(lib, "obr", "sys", "nas.obr"),
    path.resolve(nicDriver, "niccore.obr"),
  ],
  path.resolve(root, "kernel/start"),
  [...(debugMaps ? ["-debug"] : []), "-slot", "2", ...kernelIncludes.flatMap((dir) => ["-I", dir]), "-I", path.resolve(product, "System/Loader"), "-I", memory, "-I", board, "-I", nicDriver],
);

const userIncludes = ["-pie", "-slot", "0", "-I", memory, "-I", board, "-I", nicDriver, "-I", curlDriver, "-I", timeDriver];
const proc = path.resolve(lib, "obr", "proc", "proc.obr");
const text = path.resolve(lib, "obr", "text", "text.obr");
const base = path.resolve(lib, "obr", "text", "base.obr");

compile(
  [path.resolve(product, "System/Init/init.obr"), proc, text],
  path.resolve(root, "kernel/init"),
  userIncludes,
);
function walkFiles(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.resolve(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
}

function includeArgs(dir) {
  const dirs = [];
  function visit(current) {
    dirs.push(current);
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        visit(path.resolve(current, entry.name));
      }
    }
  }
  visit(dir);
  return dirs.flatMap((item) => ["-I", item]);
}

const appRoot = path.resolve(product, "Resource/App");
const guestLibs = [
  path.resolve(lib, "obr", "text", "line.obr"),
  path.resolve(lib, "obr", "fs", "path.obr"),
  path.resolve(lib, "obr", "sys", "oct.obr"),
];
for (const entry of fs.readdirSync(appRoot, { withFileTypes: true })) {
  if (!entry.isDirectory()) {
    continue;
  }
  const dir = path.resolve(appRoot, entry.name);
  const files = [];
  walkFiles(dir, files);
  const obrs = files.filter((full) => full.endsWith(".obr"));
  const checks = obrs.filter((full) => path.basename(full).endsWith("-check.obr"));
  const bodies = obrs.filter((full) => !path.basename(full).endsWith("-check.obr"));
  let mainFile = null;
  const extras = [];
  for (const full of bodies) {
    const source = fs.readFileSync(full, "utf8");
    if (source.includes("deRfun main")) {
      if (mainFile !== null) {
        throw new Error(`${entry.name} 里有两份 main`);
      }
      mainFile = full;
    } else {
      extras.push(full);
    }
  }
  /* App 也可以静态链初版网络栈；只有源码真的 import 才追加，老 App 零变化。 */
  const appText = bodies.map((full) => fs.readFileSync(full, "utf8")).join("\n");
  const appExtras = [];
  if (appText.includes("import net")) {
    appExtras.push(path.resolve(nicDriver, "net.obr"), path.resolve(nicDriver, "niclib.obr"));
  }
  if (appText.includes("import obr.sys.print")) {
    appExtras.push(path.resolve(lib, "obr", "sys", "print.obr"));
  }
  if (mainFile !== null) {
    const guest = entry.name === "sh" ? path.resolve(root, "os/sh") : path.resolve(root, "app", entry.name);
    const debug = debugMaps && entry.name === "sh" ? ["-debug"] : [];
    compile([mainFile, ...extras, ...appExtras, proc], guest, [...debug, ...userIncludes, ...includeArgs(dir)]);
  }
  for (const full of checks) {
    const checkDir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-app-"));
    try {
      compile(
        [full, ...extras, ...appExtras, ...guestLibs],
        path.resolve(checkDir, path.basename(full).slice(0, -4)),
        [...includeArgs(dir), "-I", memory],
      );
    } finally {
      fs.rmSync(checkDir, { recursive: true, force: true });
    }
  }
}
compile(
  [path.resolve(product, "System/Session/session.obr"), proc, text],
  path.resolve(root, "os/session"),
  userIncludes,
);
compile(
  [path.resolve(product, "System/Display/display.obr"), proc],
  path.resolve(root, "os/display"),
  userIncludes,
);
compile(
  [path.resolve(kernel, "Idle/idle.obr")],
  path.resolve(root, "kernel/idle"),
  userIncludes,
);
compile(
  [path.resolve(kernel, "Drv/pulse.obr")],
  path.resolve(root, "kernel/drv/pulse"),
  userIncludes,
);

compile(
  [path.resolve(lib, "obr", "sys", "print.obr"), proc],
  path.resolve(root, "lib/obr.sys.print"),
  ["-shared", "-slot", "0", "-I", memory, "-I", board],
);
compile(
  [path.resolve(lib, "obr", "sys", "oct.obr")],
  path.resolve(root, "lib/obr.sys.oct"),
  ["-shared", "-slot", "0", "-I", memory, "-I", board],
);
compile(
  [path.resolve(lib, "obr", "fs", "path.obr")],
  path.resolve(root, "lib/obr.fs.path"),
  ["-shared", "-slot", "0", "-I", memory, "-I", board],
);
compile(
  [path.resolve(lib, "obr", "text", "line.obr")],
  path.resolve(root, "lib/obr.text.line"),
  ["-shared", "-slot", "0", "-I", memory, "-I", board],
);
/* M-I：obr.sys.io 是带缓冲/设备状态的 .zdll，源码面依赖 print/proc/oct/text。 */
compile(
  [
    path.resolve(lib, "obr", "sys", "io.obr"),
    path.resolve(lib, "obr", "sys", "print.obr"),
    proc,
    path.resolve(lib, "obr", "sys", "oct.obr"),
    text,
  ],
  path.resolve(root, "lib/obr.sys.io"),
  ["-shared", "-slot", "0", "-I", memory, "-I", board],
);
compile(
  [path.resolve(nicDriver, "niclib.obr")],
  path.resolve(root, "lib/nic"),
  ["-shared", "-slot", "0", "-I", nicDriver, "-I", memory, "-I", board],
);
compile(
  [
    path.resolve(nicDriver, "netlib.obr"),
    path.resolve(nicDriver, "net.obr"),
    path.resolve(nicDriver, "niclocal.obr"),
    path.resolve(nicDriver, "dhcp.obr"),
    path.resolve(nicDriver, "dns.obr"),
    path.resolve(nicDriver, "tcp.obr"),
    path.resolve(nicDriver, "http.obr"),
    path.resolve(nicDriver, "httpreq.obr"),
    path.resolve(nicDriver, "tls.obr"),
    path.resolve(nicDriver, "x509.obr"),
    path.resolve(nicDriver, "https.obr"),
    proc,
  ],
  path.resolve(root, "lib/netlib"),
  ["-shared", "-slot", "0", "-I", nicDriver, "-I", memory, "-I", board, "-I", lib],
);
compile(
  [
    path.resolve(curlDriver, "curl.obr"),
    path.resolve(lib, "obr", "proc", "proc.obr"),
    path.resolve(lib, "obr", "text", "text.obr"),
    path.resolve(lib, "obr", "text", "num.obr"),
    path.resolve(lib, "obr", "sys", "print.obr"),
    path.resolve(lib, "obr", "proc", "exit.obr"),
  ],
  path.resolve(root, "lib/curl"),
  ["-shared", "-slot", "0", "-I", curlDriver, "-I", nicDriver, "-I", memory, "-I", board, "-I", lib],
);
removeObsoleteNicArtifacts();
compile(
  [path.resolve(timeDriver, "time.obr"), proc],
  path.resolve(root, "lib/time"),
  ["-shared", "-slot", "0", "-I", timeDriver, "-I", memory, "-I", board],
);
/* 网卡热驱动测试程序。.zo 是标准 Obr PIE；只保留一个可执行驱动。 */
const zoDir = path.resolve(root, "drivers");
fs.mkdirSync(zoDir, { recursive: true });
const zoV1 = path.resolve(zoDir, "nic-v1.zo");
compile([path.resolve(nicDriver, "niczo.obr")], zoV1, [...userIncludes, "-flat"]);
fs.chmodSync(zoV1, 0o755);
compile([path.resolve(inputDriver, "inputdev.obr")], path.resolve(zoDir, "inputdev.zo"), [...userIncludes, "-flat"]);
fs.chmodSync(path.resolve(zoDir, "inputdev.zo"), 0o755);
compile([path.resolve(inputDriver, "kbd.obr")], path.resolve(zoDir, "kbd.zo"), [...userIncludes, "-flat"]);
fs.chmodSync(path.resolve(zoDir, "kbd.zo"), 0o755);
compile([path.resolve(inputDriver, "mouse.obr")], path.resolve(zoDir, "mouse.zo"), [...userIncludes, "-flat"]);
compile([path.resolve(gpuDriver, "gpu.obr")], path.resolve(zoDir, "gpu.zo"), [...userIncludes, "-flat"]);
fs.chmodSync(path.resolve(zoDir, "gpu.zo"), 0o755);
fs.chmodSync(path.resolve(zoDir, "mouse.zo"), 0o755);
const serialDrivers = guestTargets(repo, { debugMaps }).filter((target) => target.driverMeta !== undefined);
for (const target of serialDrivers) {
  if (target.output && fs.existsSync(target.output)) writeDriverMetaSidecar(target, target.output);
}
writeDriversIndexes(serialDrivers);

const bin = path.resolve(product, "Resource/Bin");
const arg = path.resolve(bin, "arg.obr");
const names = fs.readdirSync(bin).filter((name) => name.endsWith(".obr") && name !== "arg.obr");
for (const name of names) {
  const source = fs.readFileSync(path.resolve(bin, name), "utf8");
  if (!source.includes("deRfun main")) {
    continue;
  }
  const guest = name.slice(0, -4);
  const extra = [];
  if (source.includes("import obr.text.text")) {
    extra.push(text);
  }
  if (source.includes("import obr.text.base")) {
    extra.push(base);
  }
  /* M-I：obr.text.fmt 是无状态源码库；obr.sys.io 走 .zdll，不需要把源码并进程序。 */
  if (source.includes("import obr.text.fmt")) {
    extra.push(path.resolve(lib, "obr", "text", "fmt.obr"), text);
  }
  /* 初版用户态网络命令：静态链 net + niclib；输出走 print 源库。 */
  if (source.includes("import net")) {
    extra.push(path.resolve(nicDriver, "net.obr"), path.resolve(nicDriver, "niclib.obr"));
  }
  if (source.includes("import obr.sys.print")) {
    extra.push(path.resolve(lib, "obr", "sys", "print.obr"));
  }
  if (source.includes("import obr.sys.oct")) {
    extra.push(path.resolve(lib, "obr", "sys", "oct.obr"));
  }
  if (source.includes("import obr.proc.exit")) {
    extra.push(path.resolve(lib, "obr", "proc", "exit.obr"));
  }
  if (source.includes("import time")) {
    extra.push(path.resolve(timeDriver, "time.obr"));
  }
  /* Bin/lib 下的公共源：按 import 追加，老命令不 import 就不进编译单元。
     同一公共源可能被多条 import 规则命中（如 binutil+nqslib），去重防重复定义。 */
  const binlib = path.resolve(bin, "lib", "binutil.obr");
  if (source.includes("import binutil") || source.includes("import terminfo") || source.includes("import sccslib") || source.includes("import nqslib")) {
    extra.push(binlib);
  }
  if (source.includes("import terminfo")) {
    extra.push(path.resolve(bin, "lib", "terminfo.obr"));
  }
  if (source.includes("import nqslib")) {
    extra.push(path.resolve(bin, "lib", "nqslib.obr"));
  }
  if (source.includes("import editlib")) {
    extra.push(path.resolve(bin, "lib", "editlib.obr"));
  }
  if (source.includes("import screen")) {
    extra.push(path.resolve(bin, "lib", "screen.obr"));
  }
  if (source.includes("import sccslib")) {
    extra.push(path.resolve(bin, "lib", "sccslib.obr"));
  }
  if (source.includes("import userlib")) {
    extra.push(path.resolve(bin, "lib", "userlib.obr"));
  }
  compile(
    /* 同一公共源可能被多条 import 规则命中（obr.text.fmt 会带 obr.text.text），按路径去重防重复定义。 */
    [path.resolve(bin, name), arg, proc, ...new Set(extra)],
    path.resolve(root, "bin", guest),
    [...userIncludes, "-I", bin, "-I", path.resolve(bin, "lib")],
  );
}

const provision = spawnSync(process.execPath, [path.resolve(here, "provision.mjs")], { encoding: "utf8" });
if (provision.status !== 0) {
  const detail = (provision.stderr || provision.stdout || provision.error?.message || "provision 失败").trim();
  throw new Error(detail);
}
if (provision.stdout && provision.stdout.trim().length > 0) {
  process.stdout.write(provision.stdout);
}
