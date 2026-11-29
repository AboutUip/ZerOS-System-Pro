#!/usr/bin/env node
/**
 * 内核快速构建入口。
 *
 * 默认：每个内核源文件 `obrc -c -S` -> `.zlo`（源对象，跳过代码生成），内容缓存命中则复用，最后 `obrld -slot 2` 全量重建内核。
 * `--full`：仍走旧的整根内核一次编译路径，不需要 .zlo/缓存/obrld。
 * 默认并行度是宿主可用并行度；`--jobs 1` 可强制串行。所有产物顺序在链接时固定。
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { kernelTarget, p2aKernelTarget, p2b1KernelTarget, p2b2KernelTarget, p2b2bKernelTarget, p2b2cKernelTarget, p2b2dKernelTarget, p2b2dSlot0KernelTarget, p2b8Core0KernelTarget, p2b8Ap1KernelTarget, p2b8KernelTarget, p2b8IrqKernelTarget, p2b8Irq4KernelTarget, p2b8IpiKernelTarget, p2b8SmpKernelTarget, p2b8ShellKernelTarget, p2b8Shell4KernelTarget, p2b8AffKernelTarget, p2b8AffProdKernelTarget, p2b8SoloKernelTarget, p2b8ScaffoldKernelTarget, paths } from "../../../../Toolchain/Build/Plan.mjs";
import { cacheKey, commitCache, defaultCacheDir, hashFile, pruneCache, readCache, sha256 } from "../../../../Toolchain/Build/Cache.mjs";
import { clearLinkCache, linkKey, readLinkCache, writeLinkCache } from "../../../../Toolchain/Build/LinkCache.mjs";
import { resolveJobs, runPool } from "../../../../Toolchain/Build/Pool.mjs";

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
    "  --kernel NAME       old(default), p2a, p2b8, p2b8-irq, p2b8-irq4, p2b8-shell4, p2b8-solo, ...",
    "",
    "  --full              旧全量内核编译（不用 .zlo/缓存/obrld）",
    "  --object            对象级链接（实验；对象用 -c 编译，不走 -S）",
    "  --jobs N|auto       并行编译数；默认 auto",
    "  --cache-dir DIR     缓存目录；默认 .cache/obr",
    "  --cache-max-bytes N 构建后按最久未用裁剪缓存；0 表示不限制",
    "  --force             忽略缓存，全部重编",
    "  --dry-run           只打印对象和链接命令",
    "  --verbose           打印每个对象命中/重编",
    "  --debug             传入 -debug（对象和最终 .debug）",
    "  --link-cache        启用最终链接结果缓存（默认开启）",
    "  --no-link-cache     关闭最终链接结果缓存",
    "  --clear-link-cache  清空链接结果缓存后退出",
    "  --verify-full       增量构建后再跑一次全量，比较输出哈希",
  ].join("\n");
}

function parseArgs(argv) {
  const options = {
    kernel: "old",
    full: false,
    jobs: "auto",
    cacheDir: defaultCacheDir(repoRoot),
    force: false,
    dryRun: false,
    verbose: false,
    debug: false,
    objectLink: false,
    verifyFull: false,
    linkCache: true,
    clearLinkCache: false,
    cacheMaxBytes: 0,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--kernel" || arg.startsWith("--kernel=")) {
      const value = arg === "--kernel" ? argv[index + 1] : arg.slice("--kernel=".length);
      if (arg === "--kernel") index += 1;
      const known = new Set([
        "old", "p2a", "p2b1", "p2b2", "p2b2b", "p2b2c", "p2b2d", "p2b8-scaffold",
        "p2b2d-slot0", "p2b8-core0", "p2b8-ap1", "p2b8", "p2b8-irq", "p2b8-irq4",
        "p2b8-ipi", "p2b8-smp", "p2b8-shell", "p2b8-shell4", "p2b8-aff", "p2b8-affprod", "p2b8-solo",
      ]);
      if (value === undefined || !known.has(value)) throw new Error(`--kernel 收到未知值 ${String(value)}`);
      options.kernel = value;
    }
    else if (arg === "--full") options.full = true;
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
      else if (arg === "--cache-dir") options.cacheDir = path.resolve(repoRoot, value);
      else {
        const bytes = Number(value);
        if (!Number.isInteger(bytes) || bytes < 0) throw new Error(`--cache-max-bytes 必须是非负整数，收到 ${value}`);
        options.cacheMaxBytes = bytes;
      }
    } else {
      throw new Error(`未知参数 ${arg}`);
    }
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

function importNames(text) {
  const names = [];
  for (const match of text.matchAll(/^\s*import\s+([A-Za-z_][A-Za-z0-9_.]*)\s*;/gm)) names.push(match[1]);
  return names;
}

function headerHashes(source, includes, extraHeaders = []) {
  const directories = [path.dirname(source), ...includes];
  const seen = new Map();
  const missing = [];
  function visit(name, from) {
    if (seen.has(name)) return;
    let found = null;
    for (const directory of directories) {
      const candidate = path.join(directory, `${name}.mr`);
      if (fs.existsSync(candidate)) {
        found = candidate;
        break;
      }
    }
    if (found === null) {
      seen.set(name, null);
      missing.push(name);
      return;
    }
    const text = fs.readFileSync(found, "utf8");
    seen.set(name, sha256(text));
    for (const inner of importNames(text)) visit(inner, found);
  }
  for (const name of importNames(fs.readFileSync(source, "utf8"))) visit(name, source);
  for (const name of extraHeaders) visit(name, source);
  return {
    hashes: [...seen.entries()].sort(([left], [right]) => left.localeCompare(right)),
    missing: missing.sort(),
  };
}

/* 内核/驱动源文件经常不 import 自己目录的模块头（例如 frame.obr 实现 fs.mr 的
   frameEpoch）。分离编译时把这些目录头作为 public-header 传给 obrc。 */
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

async function fullBuild(output, debug) {
  const args = [obrc, ...target.sources, ...(debug ? ["-debug"] : []), ...target.linkFlags, ...target.includes.flatMap((dir) => ["-I", dir]), "-o", output];
  await run(args, "全量内核编译");
}

async function linkObjects(objects, output, debug, objectLink) {
  const args = [obrld, ...objects, ...target.linkFlags, ...(debug ? ["-debug"] : []), ...(objectLink ? ["--object"] : []), "-o", output];
  await run(args, "内核链接");
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.kernel === "p2a") target = p2aKernelTarget(repoRoot);
  if (options.kernel === "p2b1") target = p2b1KernelTarget(repoRoot);
  if (options.kernel === "p2b2") target = p2b2KernelTarget(repoRoot);
  if (options.kernel === "p2b2b") target = p2b2bKernelTarget(repoRoot);
  if (options.kernel === "p2b2c") target = p2b2cKernelTarget(repoRoot);
  if (options.kernel === "p2b2d") target = p2b2dKernelTarget(repoRoot);
  if (options.kernel === "p2b8-scaffold") target = p2b8ScaffoldKernelTarget(repoRoot);
  if (options.kernel === "p2b2d-slot0") target = p2b2dSlot0KernelTarget(repoRoot);
  if (options.kernel === "p2b8-core0") target = p2b8Core0KernelTarget(repoRoot);
  if (options.kernel === "p2b8-ap1") target = p2b8Ap1KernelTarget(repoRoot);
  if (options.kernel === "p2b8") target = p2b8KernelTarget(repoRoot);
  if (options.kernel === "p2b8-irq") target = p2b8IrqKernelTarget(repoRoot);
  if (options.kernel === "p2b8-irq4") target = p2b8Irq4KernelTarget(repoRoot);
  if (options.kernel === "p2b8-ipi") target = p2b8IpiKernelTarget(repoRoot);
  if (options.kernel === "p2b8-smp") target = p2b8SmpKernelTarget(repoRoot);
  if (options.kernel === "p2b8-shell") target = p2b8ShellKernelTarget(repoRoot);
  if (options.kernel === "p2b8-shell4") target = p2b8Shell4KernelTarget(repoRoot);
  if (options.kernel === "p2b8-aff") target = p2b8AffKernelTarget(repoRoot);
  if (options.kernel === "p2b8-affprod") target = p2b8AffProdKernelTarget(repoRoot);
  if (options.kernel === "p2b8-solo") target = p2b8SoloKernelTarget(repoRoot);
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  if (options.clearLinkCache) {
    await clearLinkCache(options.cacheDir);
    process.stdout.write(`kernel link-cache cleared ${relative(options.cacheDir)}\n`);
    return;
  }
  if (!fs.existsSync(obrc)) throw new Error(`找不到 ${obrc}`);
  if (!options.full && !fs.existsSync(obrld)) throw new Error(`找不到 ${obrld}`);
  if (options.objectLink && options.full) throw new Error("--object 不能与 --full 同用");
  if (options.objectLink && options.verifyFull) throw new Error("--object 暂不支持 --verify-full（对象级产物不保证与源码级全量逐字节一致）");

  const started = Date.now();
  if (options.full) {
    if (options.dryRun) {
      process.stdout.write(`full: ${target.output}\n`);
      return;
    }
    fs.mkdirSync(path.dirname(target.output), { recursive: true });
    await fullBuild(target.output, options.debug);
    process.stdout.write(`kernel-full ok ${relative(target.output)} sha256=${hashFile(target.output)} ms=${Date.now() - started}\n`);
    return;
  }

  const compilerHash = hashFile(obrc);
  const linkerHash = hashFile(obrld);
  const objects = [];
  /* --object 走完整 -c 对象（含 CODE），且用最终 -slot/-pie/-flat 布局编译，
     对象里的派生地址（kStatic±槽、kUi+单元）不需要再做文本重定位。
     默认 -S 只写源/头摘要，供 obrld 源码级重建。 */
  const objectFlags = options.objectLink
    ? [...(options.debug ? ["-c", "-debug"] : ["-c"]), ...target.linkFlags]
    : (options.debug ? ["-c", "-S", "-debug"] : ["-c", "-S"]);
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
  const key = linkKey(objects, [...target.linkFlags, ...(options.debug ? ["-debug"] : []), ...(options.objectLink ? ["--object"] : []), `linker:${linkerHash}`], target.id);
  let linkHit = false;
  if (options.linkCache && !options.force && !options.debug) {
    linkHit = await readLinkCache(options.cacheDir, key, target.output);
  }
  if (!linkHit) {
    await linkObjects(objects, target.output, options.debug, options.objectLink);
    if (options.linkCache && !options.debug) await writeLinkCache(options.cacheDir, key, target.output, { target: target.id });
  }
  const hash = hashFile(target.output);
  let verify = "";
  if (options.verifyFull) {
    const fullPath = path.join(options.cacheDir, `verify-${process.pid}-${Date.now()}`);
    await fullBuild(fullPath, options.debug);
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
