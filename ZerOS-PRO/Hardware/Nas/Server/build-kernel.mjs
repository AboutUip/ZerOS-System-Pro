#!/usr/bin/env node
/**
 * 内核快速构建入口。
 *
 * 默认：ZBIN/ZCP3 全量内核编译（`-zbin --heap-bytes 33554432 --bit-address-memory`）。
 * `--legacy`：旧链路，每个内核源文件 `obrc -c -S --legacy` -> `.zlo` 后 `obrld --legacy -slot 2`。
 * `--full`：在 ZBIN 默认路径下等同默认；在 `--legacy` 下走旧整根一次编译。
 * 默认并行度是宿主可用并行度；`--jobs 1` 可强制串行。所有产物顺序在链接时固定。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { kernelTarget, kernelZbinArgs, paths } from "../../../../Toolchain/Build/Plan.mjs";
import { cacheKey, commitCache, defaultCacheDir, hashFile, pruneCache, readCache, sha256 } from "../../../../Toolchain/Build/Cache.mjs";
import { clearLinkCache, linkKey, readLinkCache, writeLinkCache } from "../../../../Toolchain/Build/LinkCache.mjs";
import { resolveJobs, runPool } from "../../../../Toolchain/Build/Pool.mjs";
import {
  ZbinBuildCache,
  buildZbinSourceTargetInput,
  collectZbinOutputArtifacts,
  inspectZbinExecutableBytes,
  pruneZbinCache,
  resolveZbinCacheDir,
  resolveZbinCacheMaxBytes,
  validateZbinArtifactBundle,
  writeZbinArtifactBundle,
} from "../../../../Toolchain/Build/ZbinSupport.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../../..");
const p = paths(repoRoot);
let target = kernelTarget(repoRoot);
const exe = process.platform === "win32" ? ".exe" : "";
const obrc = path.join(p.compiler, `obrc${exe}`);
const obrld = path.join(p.compiler, `obrld${exe}`);

function usage() {
  return [
    "用法：node ZerOS-PRO/Hardware/Nas/Server/build-kernel.mjs [选项]",
    "  --full              全量内核编译（ZBIN 默认路径；--legacy 下为旧全量编译）",
    "  --zbin              显式选择 ZBIN/ZCP3 内核构建（现为默认）",
    "  --legacy            切换回旧 ZPB1/ZNB1/ZLO1 内核链路（.zlo/缓存/obrld）",
    "  --object            对象级链接（实验；对象用 -c 编译，不走 -S）",
    "  --jobs N|auto       并行编译数（ZBIN 内容缓存按整目标构建；保留参数兼容）",
    "  --cache-dir DIR     缓存目录；ZBIN 默认 .cache/zbin（可由 ZEROS_ZBIN_CACHE_DIR 覆盖），legacy 默认 .cache/obr",
    "  --cache-max-bytes N 构建后按条目写入时间裁剪缓存；0 表示不限制",
    "  --force             忽略缓存读取，重新全量构建并刷新缓存条目",
    "  --dry-run           只打印 ZBIN 目标路径",
    "  --verbose           打印缓存命中/重编",
    "  --debug             传入 -debug（产物和最终 .debug 侧车都进入缓存）",
    "  --link-cache        启用旧链路最终链接结果缓存（默认开启）",
    "  --no-link-cache     关闭旧链路最终链接结果缓存",
    "  --clear-link-cache  清空旧链路链接结果缓存后退出",
    "  --verify-full       增量构建后再跑一次全量，比较输出哈希",
  ].join("\n");
}

function parseArgs(argv) {
  const options = {
    full: false,
    zbin: false,
    legacy: false,
    jobs: "auto",
    cacheDir: null,
    cacheDirSet: false,
    force: false,
    dryRun: false,
    verbose: false,
    debug: false,
    objectLink: false,
    verifyFull: false,
    linkCache: true,
    clearLinkCache: false,
    cacheMaxBytes: 0,
    cacheMaxBytesSet: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--full") options.full = true;
    else if (arg === "--zbin") options.zbin = true;
    else if (arg === "--legacy") options.legacy = true;
    else if (arg === "--force") options.force = true;
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--verbose") options.verbose = true;
    else if (arg === "--debug") options.debug = true;
    else if (arg === "--object") options.objectLink = true;
    else if (arg === "--verify-full") options.verifyFull = true;
    else if (arg === "--link-cache") options.linkCache = true;
    else if (arg === "--no-link-cache") options.linkCache = false;
    else if (arg === "--clear-link-cache") options.clearLinkCache = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--jobs" || arg === "--cache-dir" || arg === "--cache-max-bytes") {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${arg} 缺少值`);
      index += 1;
      if (arg === "--jobs") options.jobs = value;
      else if (arg === "--cache-dir") {
        options.cacheDir = path.resolve(repoRoot, value);
        options.cacheDirSet = true;
      } else {
        const bytes = Number(value);
        if (!Number.isInteger(bytes) || bytes < 0) throw new Error(`--cache-max-bytes 必须是非负整数，收到 ${value}`);
        options.cacheMaxBytes = bytes;
        options.cacheMaxBytesSet = true;
      }
    } else {
      throw new Error(`未知参数 ${arg}`);
    }
  }
  if (options.legacy && options.zbin) throw new Error("--legacy 不能与 --zbin 同时使用");
  if (!options.cacheDirSet) {
    options.cacheDir = options.legacy ? defaultCacheDir(repoRoot) : resolveZbinCacheDir(repoRoot, { env: process.env });
  }
  if (!options.legacy && !options.cacheMaxBytesSet) {
    options.cacheMaxBytes = resolveZbinCacheMaxBytes(null, { env: process.env });
  }
  options.jobs = resolveJobs(options.jobs);
  return options;
}

function run(args, label) {
  return new Promise((resolve, reject) => {
    const child = spawn(args[0], args.slice(1), { cwd: repoRoot, windowsHide: true });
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
      reject(new Error(`${label}\n${detail}`));
    });
  });
}

function relative(file) {
  return path.relative(repoRoot, file).split(path.sep).join("/");
}

/* Every kernel output goes through the same shared ImageContract as Boot/Load,
   CPU install/seat and provisioning (effective imageBytes, exact structure).
   If the host bridge cannot load its esbuild dependency (bare checkout), fall
   back to the strictly parsed ZBIN container checks. */
async function validateKernelImage(file) {
  const bytes = fs.readFileSync(file);
  let host = null;
  try {
    host = await import("../../../../Toolchain/image-contract-host.mjs");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes("esbuild")) throw error;
  }
  const inspection = host === null
    ? inspectZbinExecutableBytes(bytes)
    : host.inspectImageBytes(new Uint8Array(bytes), {
        role: "exec",
        maxEffectiveImageBytes: BigInt(host.imageBudgetOctets()),
      });
  if (inspection.kind !== 1 || !inspection.executable || !inspection.loadable) {
    throw new Error(`内核映像不是可装入的可执行映像 format=${inspection.format} kind=${String(inspection.kind)}`);
  }
  return inspection;
}

function importNames(text) {
  const names = [];
  for (const match of text.matchAll(/^\s*import\s+([A-Za-z_][A-Za-z0-9_.]*)\s*;/gm)) names.push(match[1]);
  return names;
}

const SiblingImplementations = new Set(["obr.sys.math", "obr.sys.os", "obr.sys.smp", "obr.draw.font", "obr.draw.ui", "obr.gpu"]);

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

function headerHashes(source, includes, extraHeaders = []) {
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
  for (const name of extraHeaders) visit(name);
  return {
    hashes: [...seen.entries()].sort(([left], [right]) => left.localeCompare(right)),
    missing: missing.sort(),
  };
}

function publicHeadersFor(source) {
  const dir = path.dirname(source);
  const rel = path.relative(repoRoot, dir).split(path.sep).join("/");
  if (!rel.startsWith("ZerOS-PRO/Kernel/") && !rel.startsWith("Driver/")) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".mr"))
    .map((name) => name.slice(0, -3))
    .sort();
}

async function fullBuild(output, debug, zbin = true, toolPath = obrc, modeArgs = kernelZbinArgs) {
  const mode = zbin ? [...modeArgs] : ["--legacy"];
  const args = [toolPath, ...target.sources, ...mode, ...(debug ? ["-debug"] : []), ...target.linkFlags, ...target.includes.flatMap((dir) => ["-I", dir]), "-o", output];
  await run(args, zbin ? "ZBIN 全量内核编译" : "旧全量内核编译");
}

function kernelModeArgs(buildTarget) {
  return Array.isArray(buildTarget.zbinArgs) ? buildTarget.zbinArgs : kernelZbinArgs;
}

function loadKernelPlanOverride() {
  const planFile = process.env.ZEROS_ZBIN_KERNEL_PLAN;
  if (!planFile) return null;
  const absolute = path.resolve(planFile);
  const base = path.dirname(absolute);
  const raw = JSON.parse(fs.readFileSync(absolute, "utf8"));
  if (raw === null || typeof raw !== "object") throw new Error("ZEROS_ZBIN_KERNEL_PLAN must contain an object");
  const sources = (Array.isArray(raw.sources) ? raw.sources : []).map((entry) => path.resolve(base, String(entry)));
  if (sources.length === 0) throw new Error("ZEROS_ZBIN_KERNEL_PLAN requires a non-empty sources array");
  const includes = (Array.isArray(raw.includes) ? raw.includes : []).map((entry) => path.resolve(base, String(entry)));
  const linkFlags = (Array.isArray(raw.linkFlags) ? raw.linkFlags : []).map((flag) => String(flag));
  if (typeof raw.output !== "string" || raw.output.length === 0) {
    throw new Error("ZEROS_ZBIN_KERNEL_PLAN requires an output path");
  }
  const output = path.resolve(base, raw.output);
  let zbinArgs = kernelZbinArgs;
  if (Array.isArray(raw.zbinArgs)) zbinArgs = raw.zbinArgs.map((flag) => String(flag));
  else if (raw.heapBytes !== undefined || raw.bitAddressMemory !== undefined) {
    zbinArgs = [
      "-zbin",
      "--heap-bytes",
      String(raw.heapBytes ?? 33554432),
      ...((raw.bitAddressMemory ?? true) ? ["--bit-address-memory"] : []),
    ];
  }
  return { id: String(raw.id ?? "kernel"), sources, includes, linkFlags, output, zbinArgs };
}

function resolveZbinToolOverride(envName, fallback) {
  const value = process.env[envName];
  if (typeof value !== "string" || value.trim().length === 0) return fallback;
  return path.resolve(repoRoot, value.trim());
}

async function verifyFullKernel(builtHash, debug, toolPath, modeArgs) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-kernel-verify-"));
  try {
    const fullPath = path.join(tempDir, path.basename(target.output));
    await fullBuild(fullPath, debug, true, toolPath, modeArgs);
    const fullHash = hashFile(fullPath);
    if (fullHash !== builtHash) {
      throw new Error(`verify full kernel hash mismatch full=${fullHash} built=${builtHash}`);
    }
    if (debug) {
      const builtDebug = fs.existsSync(`${target.output}.debug`) ? hashFile(`${target.output}.debug`) : null;
      const fullDebug = fs.existsSync(`${fullPath}.debug`) ? hashFile(`${fullPath}.debug`) : null;
      if (builtDebug !== fullDebug) {
        throw new Error(`verify full kernel debug hash mismatch built=${builtDebug} full=${fullDebug}`);
      }
    }
    return ` full=${fullHash}`;
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

async function linkObjects(objects, output, debug, objectLink) {
  const args = [obrld, ...objects, "--legacy", ...target.linkFlags, ...(debug ? ["-debug"] : []), ...(objectLink ? ["--object"] : []), ...target.includes.flatMap((dir) => ["-I", dir]), "-o", output];
  await run(args, "旧内核链接");
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  if (options.clearLinkCache) {
    const linkCacheDir = options.cacheDirSet ? options.cacheDir : defaultCacheDir(repoRoot);
    await clearLinkCache(linkCacheDir);
    process.stdout.write(`kernel link-cache cleared ${relative(linkCacheDir)}\n`);
    return;
  }
  if (!options.legacy) {
    const override = loadKernelPlanOverride();
    if (override !== null) target = override;
  }
  const activeObrc = options.legacy ? obrc : resolveZbinToolOverride("ZEROS_ZBIN_OBRC", obrc);
  if (!fs.existsSync(activeObrc)) throw new Error(`找不到 ${activeObrc}`);
  if (options.legacy && !fs.existsSync(obrld)) throw new Error(`找不到 ${obrld}`);
  if (!options.legacy && options.objectLink) throw new Error("--object 只用于旧链路（请加 --legacy）");
  if (options.objectLink && options.full) throw new Error("--object 不能与 --full 同用");
  if (options.objectLink && options.verifyFull) throw new Error("--object 暂不支持 --verify-full（对象级产物不保证与源码级全量逐字节一致）");

  const started = Date.now();
  if (!options.legacy) {
    const modeArgs = kernelModeArgs(target);
    if (options.dryRun) {
      process.stdout.write(`zbin: ${target.output}\n`);
      return;
    }
    fs.mkdirSync(path.dirname(target.output), { recursive: true });
    if (options.full) {
      await fullBuild(target.output, options.debug, true, activeObrc, modeArgs);
      if (!options.debug) fs.rmSync(`${target.output}.debug`, { force: true });
      const fullInspection = await validateKernelImage(target.output);
      process.stdout.write(
        `kernel image ok format=${fullInspection.format} fileBytes=${fullInspection.fileBytes.toString()} effectiveImageBytes=${fullInspection.effectiveImageBytes.toString()}\n`,
      );
      const builtHash = hashFile(target.output);
      let verify = "";
      if (options.verifyFull) verify = await verifyFullKernel(builtHash, options.debug, activeObrc, modeArgs);
      if (options.cacheMaxBytes > 0) await pruneZbinCache(options.cacheDir, options.cacheMaxBytes);
      process.stdout.write(`kernel-full ok ${relative(target.output)} sha256=${builtHash}${verify} ms=${Date.now() - started}\n`);
      return;
    }
    const cache = new ZbinBuildCache({
      cacheDir: options.cacheDir,
      maxBytes: options.cacheMaxBytes,
      read: !options.force,
      write: true,
      force: options.force,
    });
    const compilerHash = hashFile(activeObrc);
    const flags = [...modeArgs, ...(options.debug ? ["-debug"] : []), ...target.linkFlags];
    const primaryName = path.basename(target.output);
    const input = buildZbinSourceTargetInput({
      repoRoot,
      action: "zbin:build",
      targetId: target.id,
      kind: "executable",
      compiler: { tool: "obrc", identity: compilerHash, tag: "" },
      flags,
      includes: target.includes,
      sources: target.sources,
      options: { outputName: primaryName },
    });
    const requireDebug = Boolean(options.debug);
    const validateArtifacts = (artifacts) =>
      validateZbinArtifactBundle({ artifacts, primaryName, expectedKind: "executable", requireDebug });
    const cached = await cache.lookup(input, { validateArtifacts });
    let builtHash;
    let hits = 0;
    let misses = 0;
    let corrupt = 0;
    let cacheStatus = "miss";
    if (cached.hit) {
      writeZbinArtifactBundle({ artifacts: cached.artifacts, outputPath: target.output, primaryName });
      builtHash = hashFile(target.output);
      hits = 1;
      cacheStatus = "hit";
      if (options.verbose) process.stdout.write(`hit  ${target.id}\n`);
    } else {
      if (cached.status === "corrupt") {
        corrupt = 1;
        process.stderr.write(`build-kernel: recovered corrupt ZBIN cache entry: ${cached.reason ?? "unknown"}\n`);
      }
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-kernel-cache-"));
      try {
        const tempOutput = path.join(tempDir, primaryName);
        await fullBuild(tempOutput, options.debug, true, activeObrc, modeArgs);
        const artifacts = collectZbinOutputArtifacts(tempOutput, primaryName, { requireDebug });
        validateZbinArtifactBundle({ artifacts, primaryName, expectedKind: "executable", requireDebug });
        await cache.store(input, artifacts);
        writeZbinArtifactBundle({ artifacts, outputPath: target.output, primaryName });
        builtHash = hashFile(target.output);
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
      misses = 1;
      if (options.verbose) process.stdout.write(`miss ${target.id}\n`);
    }
    const inspection = await validateKernelImage(target.output);
    process.stdout.write(
      `kernel image ok format=${inspection.format} fileBytes=${inspection.fileBytes.toString()} effectiveImageBytes=${inspection.effectiveImageBytes.toString()}\n`,
    );
    let verify = "";
    if (options.verifyFull) verify = await verifyFullKernel(builtHash, options.debug, activeObrc, modeArgs);
    if (options.cacheMaxBytes > 0) await cache.prune();
    const cacheInfo = ` cache=${cacheStatus} hits=${hits} misses=${misses}${corrupt > 0 ? ` corrupt=${corrupt}` : ""} key=${cached.key}`;
    process.stdout.write(`kernel-full ok ${relative(target.output)} sha256=${builtHash}${verify}${cacheInfo} ms=${Date.now() - started}\n`);
    return;
  }
  if (options.full) {
    if (options.dryRun) {
      process.stdout.write(`full: ${target.output}\n`);
      return;
    }
    fs.mkdirSync(path.dirname(target.output), { recursive: true });
    await fullBuild(target.output, options.debug, false);
    const fullInspection = await validateKernelImage(target.output);
    process.stdout.write(
      `kernel image ok format=${fullInspection.format} fileBytes=${fullInspection.fileBytes.toString()} effectiveImageBytes=${fullInspection.effectiveImageBytes.toString()}\n`,
    );
    const builtHash = hashFile(target.output);
    let verify = "";
    if (options.verifyFull) {
      const fullPath = path.join(options.cacheDir, `verify-${process.pid}-${Date.now()}`);
      await fullBuild(fullPath, options.debug, false);
      const fullHash = hashFile(fullPath);
      fs.rmSync(fullPath, { force: true });
      fs.rmSync(`${fullPath}.debug`, { force: true });
      if (fullHash !== builtHash) throw new Error(`verify full kernel hash mismatch full=${fullHash} built=${builtHash}`);
      verify = ` full=${fullHash}`;
    }
    process.stdout.write(`kernel-full ok ${relative(target.output)} sha256=${builtHash}${verify} ms=${Date.now() - started}\n`);
    return;
  }


  const compilerHash = hashFile(obrc);
  const linkerHash = hashFile(obrld);
  const objects = [];
  /* --object 走完整 -c 对象（含 CODE），且用最终 -slot/-pie/-flat 布局编译，
     对象里的派生地址（kStatic±槽、kUi+单元）不需要再做文本重定位。
     默认 -S 只写源/头摘要，供 obrld 源码级重建。 */
  const objectFlags = options.objectLink
    ? [...(options.debug ? ["-c", "-debug"] : ["-c"]), "--legacy", ...target.linkFlags]
    : [...(options.debug ? ["-c", "-S", "-debug"] : ["-c", "-S"]), "--legacy"];
  const tasks = target.sources.map((source) => {
    const relativeSource = relative(source);
    const publicHeaders = publicHeadersFor(source);
    const headers = headerHashes(source, target.includes, publicHeaders);
    const sourceHash = sha256(fs.readFileSync(source));
    /* --object 的常量区/static 切片由 obrld 根据 .zlo 布局元信息统一分配；
       这里只按最终布局编译，不传固定 -const-base/-static-base。 */
    const flags = objectFlags;
    const key = cacheKey({
      format: "zlo1",
      languageVersion: 2,
      compiler: compilerHash,
      source: relativeSource,
      sourceHash,
      headers: headers.hashes,
      publicHeaders,
      flags,
    });
    return { source, relativeSource, sourceHash, headers, publicHeaders, flags, key };
  });

  if (options.dryRun) {
    for (const task of tasks) process.stdout.write(`zlo: ${task.relativeSource} key=${task.key.slice(0, 12)}\n`);
    process.stdout.write(`link: ${target.linkFlags.join(" ")} -> ${relative(target.output)}\n`);
    return;
  }

  fs.mkdirSync(options.cacheDir, { recursive: true });
  let hits = 0;
  const results = await runPool(tasks, options.jobs, async (task) => {
    if (!options.force) {
      const cached = await readCache(options.cacheDir, task.key);
      if (cached !== null) {
        hits += 1;
        if (options.verbose) process.stdout.write(`hit  ${task.relativeSource}\n`);
        return cached.path;
      }
    }
    const temp = path.join(options.cacheDir, `${task.key}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`);
    fs.mkdirSync(path.dirname(temp), { recursive: true });
    const args = [obrc, ...task.flags, task.source, "-o", temp, "-version", "2", ...(options.debug ? ["-debug"] : []), ...task.publicHeaders.flatMap((name) => ["-public-header", name]), ...target.includes.flatMap((dir) => ["-I", dir])];
    await run(args, `编译 ${task.relativeSource}`);
    const committed = await commitCache(options.cacheDir, task.key, temp, {
      compiler: compilerHash,
      source: task.relativeSource,
      sourceHash: task.sourceHash,
      headers: task.headers.hashes,
      publicHeaders: task.publicHeaders,
      missingHeaders: task.headers.missing,
      flags: task.flags,
      languageVersion: 2,
      format: "zlo1",
    });
    fs.rmSync(`${temp}.debug`, { force: true });
    if (options.verbose) process.stdout.write(`miss ${task.relativeSource}\n`);
    return committed.path;
  });
  objects.push(...results);
  fs.mkdirSync(path.dirname(target.output), { recursive: true });
  /* -S 对象不含清单 impl 正文；把每个源的头/清单/impl 摘要带进链接键，避免改实现后命中旧链接缓存。 */
  const headerKey = sha256(JSON.stringify(tasks.map((task) => ({
    source: task.relativeSource,
    hashes: task.headers.hashes,
    publicHeaders: task.publicHeaders,
    missing: task.headers.missing,
  }))));
  const key = linkKey(objects, ["--legacy", ...target.linkFlags, ...(options.debug ? ["-debug"] : []), ...(options.objectLink ? ["--object"] : []), ...target.includes, `headers:${headerKey}`, `linker:${linkerHash}`], target.id);
  let linkHit = false;
  if (options.linkCache && !options.force && !options.debug) {
    linkHit = await readLinkCache(options.cacheDir, key, target.output);
  }
  if (!linkHit) {
    await linkObjects(objects, target.output, options.debug, options.objectLink);
    if (options.linkCache && !options.debug) await writeLinkCache(options.cacheDir, key, target.output, { target: target.id });
  }
  const inspection = await validateKernelImage(target.output);
  process.stdout.write(
    `kernel image ok format=${inspection.format} fileBytes=${inspection.fileBytes.toString()} effectiveImageBytes=${inspection.effectiveImageBytes.toString()}\n`,
  );
  const hash = hashFile(target.output);
  let verify = "";
  if (options.verifyFull) {
    const fullPath = path.join(options.cacheDir, `verify-${process.pid}-${Date.now()}`);
    await fullBuild(fullPath, options.debug, false);
    const fullHash = hashFile(fullPath);
    fs.rmSync(fullPath, { force: true });
    fs.rmSync(`${fullPath}.debug`, { force: true });
    if (fullHash !== hash) throw new Error(`增量与全量内核哈希不一致 incremental=${hash} full=${fullHash}`);
    verify = ` full=${fullHash}`;
  }
  if (options.cacheMaxBytes > 0) await pruneCache(options.cacheDir, options.cacheMaxBytes);
  const linkStatus = options.linkCache ? ` link=${linkHit ? "hit" : "miss"}` : "";
  process.stdout.write(`kernel ok objects=${objects.length} hits=${hits}${linkStatus} sha256=${hash}${verify} ms=${Date.now() - started}\n`);
}

main().catch((error) => {
  process.stderr.write(`build-kernel: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
