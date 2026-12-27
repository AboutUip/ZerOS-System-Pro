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
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { kernelTarget, kernelZbinArgs, paths } from "../../../../Toolchain/Build/Plan.mjs";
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
    "  --full              全量内核编译（ZBIN 默认路径；--legacy 下为旧全量编译）",
    "  --zbin              显式选择 ZBIN/ZCP3 内核构建（现为默认）",
    "  --legacy            切换回旧 ZPB1/ZNB1/ZLO1 内核链路（.zlo/缓存/obrld）",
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
    full: false,
    zbin: false,
    legacy: false,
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
  if (options.legacy && options.zbin) throw new Error("--legacy 不能与 --zbin 同时使用");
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
   CPU install/seat and provisioning (effective imageBytes, exact structure). */
async function validateKernelImage(file) {
  const host = await import("../../../../Toolchain/image-contract-host.mjs");
  const bytes = new Uint8Array(fs.readFileSync(file));
  const inspection = host.inspectImageBytes(bytes, {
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

async function fullBuild(output, debug, zbin = true) {
  const mode = zbin ? [...kernelZbinArgs] : ["--legacy"];
  const args = [obrc, ...target.sources, ...mode, ...(debug ? ["-debug"] : []), ...target.linkFlags, ...target.includes.flatMap((dir) => ["-I", dir]), "-o", output];
  await run(args, zbin ? "ZBIN 全量内核编译" : "旧全量内核编译");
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
    await clearLinkCache(options.cacheDir);
    process.stdout.write(`kernel link-cache cleared ${relative(options.cacheDir)}\n`);
    return;
  }
  if (!fs.existsSync(obrc)) throw new Error(`找不到 ${obrc}`);
  if (options.legacy && !fs.existsSync(obrld)) throw new Error(`找不到 ${obrld}`);
  if (!options.legacy && options.objectLink) throw new Error("--object 只用于旧链路（请加 --legacy）");
  if (options.objectLink && options.full) throw new Error("--object 不能与 --full 同用");
  if (options.objectLink && options.verifyFull) throw new Error("--object 暂不支持 --verify-full（对象级产物不保证与源码级全量逐字节一致）");

  const started = Date.now();
  if (!options.legacy) {
    if (options.dryRun) {
      process.stdout.write(`zbin: ${target.output}\n`);
      return;
    }
    fs.mkdirSync(path.dirname(target.output), { recursive: true });
    await fullBuild(target.output, options.debug, true);
    const fullInspection = await validateKernelImage(target.output);
    process.stdout.write(
      `kernel image ok format=${fullInspection.format} fileBytes=${fullInspection.fileBytes.toString()} effectiveImageBytes=${fullInspection.effectiveImageBytes.toString()}\n`,
    );
    const builtHash = hashFile(target.output);
    let verify = "";
    if (options.verifyFull) {
      const fullPath = path.join(options.cacheDir, `verify-${process.pid}-${Date.now()}`);
      await fullBuild(fullPath, options.debug, true);
      const fullHash = hashFile(fullPath);
      fs.rmSync(fullPath, { force: true });
      fs.rmSync(`${fullPath}.debug`, { force: true });
      if (fullHash !== builtHash) throw new Error(`verify full kernel hash mismatch full=${fullHash} built=${builtHash}`);
      verify = ` full=${fullHash}`;
    }
    process.stdout.write(`kernel-full ok ${relative(target.output)} sha256=${builtHash}${verify} ms=${Date.now() - started}\n`);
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
