/**
 * 把内核和用户态编进 NAS 的客根。
 * 在仓库根目录执行：node ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs
 *
 * 入口是 -slot 2 的原生映像。会装到核心 4 至 7 的程序是 -pie -slot 0。
 * Resource/Bin 里带 main 的每个 .obr 编成 /bin/同名文件，并链上 arg.obr 与 lib/obr/proc/proc.obr。
 * obr.sys.print、obr.sys.oct、obr.fs.path、obr.text.line 分别编成 /lib 下的同名 .zdll，不链进这些程序。
 * Driver/Nic/niclib 编成 /lib/nic.zdll；Driver/Time/time 编成 /lib/time.zdll；
 * Driver/Nic/niccore 链接进内核。离线时区数据库由 provision.mjs 安装。
 * Resource/App 的每个子目录是一个程序：带 main 的那份是入口，目录树里其余 .obr 都链进去。
 * 本机红测/诊断程序放在本地工作区（ZEROS_DEV_ROOT，不随仓库交付），默认不参与标准构建；
 * 需要时用本地工作区的 App/build.mjs 按名字单独编进 /app。
 * sh 的客路径仍是 /os/sh。其它程序写成 /app/目录名。*-check.obr 只在宿主编过，不装进客根。
 * 不写 .zap。编完再跑 provision.mjs，已有的 /boot/display 和 /boot/debug 不覆盖。
 * 默认不生成 .debug；需要 B2 源行映射时显式加 --debug-maps。
 * 普通构建会删除旧的 kernel/start.debug 和 os/sh.debug，避免用旧表错误归属源行。
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { guestTargets, materializeTemporary } from "../../../../Toolchain/Build/Plan.mjs";
import { cacheKey, commitCache, defaultCacheDir, hashFile, pruneCache, readCache, sha256 } from "../../../../Toolchain/Build/Cache.mjs";
import { clearLinkCache, linkKey, readLinkCache, writeLinkCache } from "../../../../Toolchain/Build/LinkCache.mjs";
import { resolveJobs, runPool } from "../../../../Toolchain/Build/Pool.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../../../..");
const product = path.resolve(repo, "ZerOS-PRO");
const root = path.resolve(here, "../Root");
const compiler = path.resolve(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
const lib = path.resolve(repo, "Compiler/ObrCompiler/lib");
const memory = path.resolve(product, "Hardware/Memory");
const board = path.resolve(product, "Hardware/Motherboard");
const nicDriver = path.resolve(repo, "Driver/Nic");
const inputDriver = path.resolve(repo, "Driver/Input");
const gpuDriver = path.resolve(repo, "Driver/Gpu");
const testDriver = path.resolve(repo, "Driver/Test");
const timeDriver = path.resolve(repo, "Driver/Time");

function parseOptions(argv) {
  const options = {
    debugMaps: false,
    jobs: "auto",
    serial: false,
    verify: false,
    incremental: false,
    full: false,
    force: false,
    dryRun: false,
    verbose: false,
    cacheDir: defaultCacheDir(repo),
    cacheDirSet: false,
    cacheMaxBytes: 0,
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
      }
    }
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
if (!debugMaps) {
  for (const file of debugFiles) {
    fs.rmSync(file, { force: true });
  }
}

/* 默认走 modern 全量并行；--serial 明确回退到下面的旧串行路径。
   --incremental 是迭代快路径：对象缓存 + 链接缓存，obrld 仍按完整程序重建，产物与全量逐字节一致。 */
const modern = !options.serial && (options.incremental || options.full || options.force || options.dryRun
  || options.verify || options.verbose || options.jobs !== 1 || options.cacheDirSet || options.linkCache || options.clearLinkCache);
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
  fs.mkdirSync(path.dirname(output), { recursive: true });
  try {
    run([...sources, ...extra, "-o", output]);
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
  return [...text.matchAll(/^\s*import\s+([A-Za-z_][A-Za-z0-9_.]*)\s*;/gm)].map((match) => match[1]);
}

function headerHashes(source, includes) {
  const directories = [path.dirname(source), ...includes];
  const seen = new Map();
  const missing = [];
  function visit(name) {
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
    for (const inner of importNames(text)) visit(inner);
  }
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

async function compileFullTarget(target, output) {
  fs.mkdirSync(path.dirname(output), { recursive: true });
  try {
    await runAsync([compiler, ...target.sources, ...target.flags, "-o", output], target.id);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${target.sources[0]}\n${detail}`);
  }
  finalizeTarget(target, output);
}

function removeObsoleteNicArtifacts() {
  for (const file of [
    path.resolve(root, "lib/nicflat.zdll"),
    path.resolve(root, "drivers/nic-v2.zo"),
    path.resolve(root, "drivers/nic-v2.manifest"),
  ]) {
    fs.rmSync(file, { force: true });
  }
}

function runProvision() {
  const provision = spawnSync(process.execPath, [path.resolve(here, "provision.mjs")], { encoding: "utf8" });
  if (provision.status !== 0) {
    const detail = (provision.stderr || provision.stdout || provision.error?.message || "provision 失败").trim();
    throw new Error(detail);
  }
}

/* 验证增量/链接产物与整单元编译逐字节一致。当前只验内核：它跨模块最多，启动路径最敏感。
   --verify 是门禁用，不进入默认构建；全量并行构建也可以加，代价是再编一次内核。 */
async function verifyKernel(targets) {
  const target = targets.find((item) => item.id === "kernel");
  if (target === undefined) throw new Error("verify: 目标表里没有 kernel");
  const temporary = path.join(os.tmpdir(), `zeros-verify-kernel-${process.pid}-${Date.now()}`);
  try {
    await runAsync([compiler, ...target.sources, ...target.flags, "-o", temporary], "verify/kernel");
    const want = sha256(fs.readFileSync(target.output));
    const got = sha256(fs.readFileSync(temporary));
    if (want !== got) {
      throw new Error(`verify kernel: 全量编译与当前产物不一致 want=${want} got=${got}`);
    }
    process.stdout.write(`verify kernel ok sha256=${want}\n`);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

async function runModernBuild(options) {
  const incremental = options.incremental && !options.full;
  if (options.clearLinkCache) {
    await clearLinkCache(options.cacheDir);
    process.stdout.write(`guest link-cache cleared ${relative(options.cacheDir)}\n`);
    return 0;
  }
  const targets = guestTargets(repo, { debugMaps: options.debugMaps });
  if (options.dryRun) {
    process.stdout.write(`mode=${incremental ? "incremental" : "full"} jobs=${options.jobs} targets=${targets.length}\n`);
    for (const target of targets) {
      const output = target.temporary ? target.outputName : relative(target.output);
      process.stdout.write(`${incremental ? "zlo" : "full"}: ${target.id} -> ${output} sources=${target.sources.length}\n`);
    }
    return 0;
  }
  if (!fs.existsSync(compiler)) throw new Error(`找不到宿主编译器 ${compiler}`);
  const obrld = path.join(path.dirname(compiler), process.platform === "win32" ? "obrld.exe" : "obrld");
  if (incremental && !fs.existsSync(obrld)) throw new Error(`找不到 ${obrld}`);
  const started = Date.now();
  let hits = 0;
  let misses = 0;
  let linkHits = 0;

  if (!incremental) {
    await runPool(targets, options.jobs, async (target) => {
      const temporary = target.temporary === true;
      const output = materializeTemporary(target);
      try {
        await compileFullTarget(target, output);
      } finally {
        if (temporary) fs.rmSync(path.dirname(output), { recursive: true, force: true });
      }
    });
    if (options.verify) await verifyKernel(targets);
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
    await runAsync([compiler, "-c", "-S", source, "-o", temp, "-version", "2", ...includes.flatMap((dir) => ["-I", dir])], relative(source));
    const committed = await commitCache(options.cacheDir, key, temp, {
      compiler: compilerHash,
      source: relative(source),
      sourceHash: sha256(fs.readFileSync(source)),
      headers: headers.hashes,
      missingHeaders: headers.missing,
      includes: includes.map(relative),
      flags: ["-c", "-S"],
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
    try {
      for (const source of target.sources) {
        const sourceRelative = relative(source);
        const headers = headerHashes(source, target.includes);
        const key = cacheKey({
          format: "zlo1",
          abiVersion: 1,
          languageVersion: 2,
          compiler: compilerHash,
          source: sourceRelative,
          sourceHash: sha256(fs.readFileSync(source)),
          headers: headers.hashes,
          includes: target.includes.map(relative),
          flags: ["-c", "-S"],
        });
        if (!inflight.has(key)) inflight.set(key, buildObject(source, target.includes, key, headers));
        objects.push(await inflight.get(key));
      }
      fs.mkdirSync(path.dirname(output), { recursive: true });
      const dynamic = target.sources.some((source) => fs.readFileSync(source, "utf8").includes("#DYN"));
      const linkFlags = [...target.linkFlags, ...(dynamic ? ["--dynamic"] : [])];
      const writtenOutput = target.linkFlags.includes("-shared") && !output.endsWith(".zdll") ? `${output}.zdll` : output;
      const key = linkKey(objects, [...linkFlags, `linker:${linkerHash}`], target.id);
      let linkHit = false;
      if (options.linkCache && !options.force && !options.debugMaps) {
        linkHit = await readLinkCache(options.cacheDir, key, writtenOutput);
        if (linkHit) linkHits += 1;
      }
      if (!linkHit) {
        try {
          await runAsync([obrld, ...objects, ...linkFlags, "-o", output], target.id);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          throw new Error(`${target.id}\n${detail}`);
        }
        if (options.linkCache && !options.debugMaps) await writeLinkCache(options.cacheDir, key, writtenOutput, { target: target.id });
      }
      finalizeTarget(target, writtenOutput);
    } finally {
      if (temporary) fs.rmSync(path.dirname(output), { recursive: true, force: true });
    }
  });
  if (options.verify) await verifyKernel(targets);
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
    path.resolve(kernel, "Fs/conline.obr"),
    path.resolve(kernel, "Fs/frame.obr"),
    path.resolve(kernel, "Fs/comm.obr"),
    path.resolve(kernel, "Exec/exec.obr"),
    path.resolve(kernel, "Exec/flat.obr"),
    path.resolve(kernel, "Exec/drv.obr"),
    path.resolve(kernel, "Exec/boot.obr"),
    path.resolve(kernel, "Exec/spawn.obr"),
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

const userIncludes = ["-pie", "-slot", "0", "-I", memory, "-I", board, "-I", nicDriver, "-I", timeDriver];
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
compile(
  [path.resolve(testDriver, "flatmark.obr")],
  path.resolve(zoDir, "flat-v1.zo"),
  [...userIncludes, "-flat"],
);
fs.chmodSync(path.resolve(zoDir, "flat-v1.zo"), 0o755);
/* 150 任务运行红测的工作负载：flat yield 循环，跑完即退。 */
const zoLoop = path.resolve(zoDir, "flatloop.zo");
compile([path.resolve(testDriver, "flatloop.obr")], zoLoop, [...userIncludes, "-flat"]);
fs.chmodSync(zoLoop, 0o755);
compile([path.resolve(testDriver, "handover.obr")], path.resolve(zoDir, "handover.zo"), [...userIncludes, "-flat"]);
fs.chmodSync(path.resolve(zoDir, "handover.zo"), 0o755);
compile([path.resolve(testDriver, "holdover.obr")], path.resolve(zoDir, "holdover.zo"), [...userIncludes, "-flat"]);
fs.chmodSync(path.resolve(zoDir, "holdover.zo"), 0o755);
compile([path.resolve(inputDriver, "inputdev.obr")], path.resolve(zoDir, "inputdev.zo"), [...userIncludes, "-flat"]);
fs.chmodSync(path.resolve(zoDir, "inputdev.zo"), 0o755);
compile([path.resolve(inputDriver, "kbd.obr")], path.resolve(zoDir, "kbd.zo"), [...userIncludes, "-flat"]);
fs.chmodSync(path.resolve(zoDir, "kbd.zo"), 0o755);
compile([path.resolve(inputDriver, "mouse.obr")], path.resolve(zoDir, "mouse.zo"), [...userIncludes, "-flat"]);
compile([path.resolve(gpuDriver, "gpu.obr")], path.resolve(zoDir, "gpu.zo"), [...userIncludes, "-flat"]);
compile([path.resolve(testDriver, "gpuflat.obr")], path.resolve(zoDir, "gpuflat.zo"), [...userIncludes, "-flat"]);
compile([path.resolve(testDriver, "flatwrite.obr")], path.resolve(zoDir, "flatwrite.zo"), [...userIncludes, "-flat"]);
fs.chmodSync(path.resolve(zoDir, "flatwrite.zo"), 0o755);
fs.chmodSync(path.resolve(zoDir, "gpuflat.zo"), 0o755);
fs.chmodSync(path.resolve(zoDir, "gpu.zo"), 0o755);
fs.chmodSync(path.resolve(zoDir, "mouse.zo"), 0o755);
for (const plain of ["plaina", "plainb", "plainc", "bad", "depbad", "capbad"]) {
  compile([path.resolve(testDriver, `${plain}.obr`)], path.resolve(zoDir, `${plain}.zo`), [...userIncludes, "-flat"]);
  fs.chmodSync(path.resolve(zoDir, `${plain}.zo`), 0o755);
}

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
