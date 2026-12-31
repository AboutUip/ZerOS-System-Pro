import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TextDecoder } from "node:util";

/* Default ZBIN/ZCP3 kernel build flags shared by build-kernel and build-guest. */
export const kernelZbinArgs = ["-zbin", "--heap-bytes", "33554432", "--bit-address-memory"];

/* Driver metadata contract (`/drivers/<name>.zo.drvmeta`):
   first line is the schema marker, then `key value` lines in UTF-8 with LF endings. */
export const driverMetaSchema = "obr-driver-meta 1";

function metaToken(value, what) {
  const text = String(value ?? "");
  if (text.length === 0 || /\s/u.test(text) || text.includes("\u0000")) {
    throw new Error(`driver metadata ${what} must be a single non-empty token`);
  }
  return text;
}

export function formatDriverMeta(meta) {
  if (meta === null || typeof meta !== "object") {
    throw new Error("driver metadata must be an object");
  }
  const moduleName = metaToken(meta.module, "module");
  if (moduleName.length > 64) {
    throw new Error("driver metadata module must be at most 64 bytes");
  }
  const version = String(meta.version ?? "1.0.0");
  if (!/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(version)) {
    throw new Error(`driver metadata version must be x.y.z, got ${version}`);
  }
  const abi = Number(meta.abi ?? 1);
  if (abi !== 1) {
    throw new Error(`driver metadata abi must be 1, got ${String(meta.abi)}`);
  }
  const matches = Array.isArray(meta.matches) ? meta.matches : [];
  if (matches.length === 0) {
    throw new Error("driver metadata requires at least one match line");
  }
  const lines = [driverMetaSchema, `module ${moduleName}`, `version ${version}`, `abi ${abi}`];
  for (const match of matches) {
    if (match === null || typeof match !== "object") {
      throw new Error("driver metadata match must be an object");
    }
    const tokens = [`class=${metaToken(match.class, "match class")}`];
    for (const key of ["protocol", "vendor", "device"]) {
      if (match[key] !== undefined && match[key] !== null && String(match[key]).length > 0) {
        tokens.push(`${key}=${metaToken(match[key], `match ${key}`)}`);
      }
    }
    lines.push(`match ${tokens.join(" ")}`);
  }
  const provides = meta.provides === undefined
    ? []
    : Array.isArray(meta.provides) ? meta.provides : [meta.provides];
  for (const capability of provides) {
    lines.push(`provides ${metaToken(capability, "provides")}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Validate the on-disk `.drvmeta` contract accepted by drvman:
 * `obr-driver-meta 1` marker, single-token module/version/abi lines, one or
 * more `match` lines with `class=` plus optional protocol/vendor/device
 * tokens, optional `provides` lines, strict UTF-8 and LF-only endings.
 */
export function validateDriverMetaText(text, what = "driver metadata") {
  if (typeof text !== "string") throw new Error(`${what} must be UTF-8 text`);
  if (text.includes("\r")) throw new Error(`${what} must use LF line endings`);
  if (text.includes("\u0000")) throw new Error(`${what} must not contain NUL`);
  if (!text.endsWith("\n")) throw new Error(`${what} must end with LF`);
  const lines = text.slice(0, -1).split("\n");
  if (lines.length === 0 || lines[0] !== driverMetaSchema) {
    throw new Error(`${what} has invalid schema marker`);
  }
  const parsed = { module: null, version: null, abi: null, matches: [], provides: [] };
  let haveModule = false;
  let haveVersion = false;
  let haveAbi = false;
  const tokenOk = (value) => {
    if (value.length === 0 || /\s/u.test(value)) return false;
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i);
      if (code < 32 || code === 127) return false;
    }
    return true;
  };
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.length === 0) throw new Error(`${what} contains an empty line`);
    const space = line.indexOf(" ");
    if (space <= 0 || space >= line.length - 1) {
      throw new Error(`${what} line ${index + 1} must be "key value"`);
    }
    const key = line.slice(0, space);
    const rawValue = line.slice(space + 1);
    if (rawValue.length === 0) throw new Error(`${what} line ${index + 1} has an empty value`);
    if (key === "module") {
      if (haveModule || !tokenOk(rawValue) || rawValue.length > 64) {
        throw new Error(`${what} has invalid or duplicate module`);
      }
      parsed.module = rawValue;
      haveModule = true;
    } else if (key === "version") {
      if (haveVersion || !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(rawValue)) {
        throw new Error(`${what} has invalid or duplicate version`);
      }
      parsed.version = rawValue;
      haveVersion = true;
    } else if (key === "abi") {
      if (haveAbi || !/^\d+$/.test(rawValue) || Number(rawValue) !== 1) {
        throw new Error(`${what} has invalid or duplicate abi (must be 1)`);
      }
      parsed.abi = 1;
      haveAbi = true;
    } else if (key === "match") {
      const spec = rawValue.trim();
      if (spec.length === 0) throw new Error(`${what} has an empty match line`);
      const tokens = spec.split(/\s+/);
      const seenKeys = new Set();
      let hasClass = false;
      for (const token of tokens) {
        const eq = token.indexOf("=");
        if (eq <= 0 || eq >= token.length - 1) {
          throw new Error(`${what} has malformed match token ${JSON.stringify(token)}`);
        }
        const field = token.slice(0, eq);
        const value = token.slice(eq + 1);
        if (!["class", "protocol", "vendor", "device"].includes(field)) {
          throw new Error(`${what} has unknown match field ${JSON.stringify(field)}`);
        }
        if (seenKeys.has(field) || !tokenOk(value)) {
          throw new Error(`${what} has duplicate or invalid match value for ${field}`);
        }
        seenKeys.add(field);
        if (field === "class") hasClass = true;
      }
      if (!hasClass) throw new Error(`${what} match line requires class=...`);
      parsed.matches.push(spec);
    } else if (key === "provides") {
      if (!tokenOk(rawValue)) throw new Error(`${what} has invalid provides token`);
      parsed.provides.push(rawValue);
    } else {
      throw new Error(`${what} has unknown key ${JSON.stringify(key)}`);
    }
  }
  if (!haveModule || !haveVersion || !haveAbi || parsed.matches.length === 0) {
    throw new Error(`${what} requires module, version, abi and at least one match`);
  }
  return parsed;
}

export function validateDriverMetaBytes(bytes, what = "driver metadata") {
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${what} is not valid UTF-8`);
  }
  return validateDriverMetaText(text, what);
}

export function formatDriversIndex(names) {
  const unique = [...new Set((Array.isArray(names) ? names : []).map((name) => String(name)))];
  for (const name of unique) {
    if (name.length === 0 || name.includes("/") || name.includes("\\") || name.includes("\u0000")
        || name === "." || name === "..") {
      throw new Error(`drivers index entry must be a relative filename, got ${JSON.stringify(name)}`);
    }
    if (!name.endsWith(".drvmeta")) {
      throw new Error(`drivers index entry must name a .drvmeta file, got ${JSON.stringify(name)}`);
    }
  }
  unique.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  return unique.length === 0 ? "" : `${unique.join("\n")}\n`;
}

export function paths(repoRoot) {
  const product = path.join(repoRoot, "ZerOS-PRO");
  const root = path.join(product, "Hardware", "Nas", "Root");
  const compiler = path.join(repoRoot, "Compiler", "ObrCompiler");
  return {
    repoRoot,
    product,
    root,
    compiler,
    lib: path.join(compiler, "lib"),
    memory: path.join(product, "Hardware", "Memory"),
    board: path.join(product, "Hardware", "Motherboard"),
    display: path.join(repoRoot, "Driver", "Display"),
    gpu: path.join(repoRoot, "Driver", "Gpu"),
    nic: path.join(repoRoot, "Driver", "Nic"),
    curl: path.join(repoRoot, "Driver", "Curl"),
    time: path.join(repoRoot, "Driver", "Time"),
  };
}

/**
 * Boot three ROM stages (Logo/Bios/Load). The same list is compiled into the
 * firmware module and validated through the shared ImageContract.
 */
export function firmwareTargets(repoRoot) {
  const p = paths(repoRoot);
  const product = p.product;
  const kernel = path.join(product, "Kernel");
  const gpuDriver = path.join(p.repoRoot, "Driver/Gpu/gl.obr");
  const includes = [
    path.join(product, "Hardware/Gpu"),
    path.join(p.repoRoot, "Driver/Gpu"),
    p.board,
    p.memory,
    path.join(kernel, "Fs"),
    path.join(kernel, "Mm"),
    path.join(kernel, "Exec"),
  ];
  const outputDir = path.join(p.repoRoot, "Toolchain", "Zap");
  const make = (id, sources, exportName, slot, role) => {
    const linkFlags = slot === undefined ? [] : ["-slot", String(slot)];
    return {
      id,
      name: id,
      sources,
      includes,
      linkFlags,
      flags: [...includes.flatMap((dir) => ["-I", dir]), ...linkFlags, "-debug"],
      output: path.join(outputDir, id),
      exportName,
      slot: slot ?? null,
      imageRole: role,
      debug: true,
    };
  };
  return [
    make(
      "Bios",
      [
        path.join(product, "Boot/Bios.obr"),
        path.join(product, "Boot/Keys.obr"),
        path.join(product, "Boot/Splash.obr"),
        path.join(product, "Boot/Panel.obr"),
        path.join(product, "Boot/SetupPanel.obr"),
        path.join(product, "Boot/Clear.obr"),
        path.join(p.repoRoot, "Driver/Pointer/pointer.obr"),
        path.join(p.lib, "obr/draw/widget.obr"),
        path.join(p.lib, "obr/sys/nas.obr"),
        path.join(p.display, "panel.obr"),
        gpuDriver,
      ],
      "biosProgram",
      undefined,
      "exec",
    ),
    make(
      "Logo",
      [path.join(product, "Boot/Logo.obr"), gpuDriver],
      "logoProgram",
      undefined,
      "exec",
    ),
    make(
      "Load",
      [
        path.join(product, "Boot/Load.obr"),
        path.join(kernel, "Exec/imagecheck.obr"),
        path.join(p.lib, "obr/sys/nas.obr"),
      ],
      "loadProgram",
      3,
      "exec",
    ),
  ];
}

export function kernelTarget(repoRoot) {
  /* 默认目标就是现在的 Kernel，产物写到 kernel/start。 */
  const target = kernelSources(repoRoot);
  target.id = "kernel";
  /* 已经写好的五份 DMA 窗口口，紧挨着软件槽表 zdma.obr。
     已经写好的六份 IOMMU 窗口口，紧挨着软件域表 ziommu.obr。
     驱动阶段还没有做完。 */
  const kernel = path.join(paths(repoRoot).product, "Kernel");
  const dmaAnchor = path.join(kernel, "Drv", "zdma.obr");
  const dmaExtra = [
    "dmaid.obr",
    "dmaq.obr",
    "dmacopy.obr",
    "dmafault.obr",
    "dmadir.obr",
  ].map((name) => path.join(kernel, "Drv", name));
  const dmaAt = target.sources.indexOf(dmaAnchor);
  if (dmaAt < 0) throw new Error("kernelTarget 缺少 zdma.obr");
  const haveDma = new Set(target.sources);
  const addDma = dmaExtra.filter((file) => !haveDma.has(file));
  target.sources.splice(dmaAt + 1, 0, ...addDma);
  const anchor = path.join(kernel, "Drv", "ziommu.obr");
  const extra = [
    "iommuid.obr",
    "iommuen.obr",
    "iommuready.obr",
    "iommufault.obr",
    "iommumap.obr",
    "iommuperm.obr",
  ].map((name) => path.join(kernel, "Drv", name));
  const at = target.sources.indexOf(anchor);
  if (at < 0) throw new Error("kernelTarget 缺少 ziommu.obr");
  const have = new Set(target.sources);
  const add = extra.filter((file) => !have.has(file));
  target.sources.splice(at + 1, 0, ...add);
  return target;
}

export function kernelSources(repoRoot) {
  const p = paths(repoRoot);
  const kernel = path.join(p.product, "Kernel");
  return {
    id: "kernel",
    sources: [
      path.join(kernel, "Init", "start.obr"),
      path.join(kernel, "Init", "handoff.obr"),
      path.join(kernel, "Init", "bootlog.obr"),
      path.join(kernel, "Init", "readiness.obr"),
      path.join(kernel, "Init", "errscreen.obr"),
      path.join(kernel, "Test", "bootcheck.obr"),
      path.join(kernel, "Sys", "dispatch.obr"),
      path.join(kernel, "Proc", "terminals.obr"),
      path.join(kernel, "Exec", "spawn.obr"),
      path.join(kernel, "Sched", "park.obr"),
      path.join(kernel, "Arch", "trap.obr"),
      path.join(kernel, "Sys", "session.obr"),
      path.join(kernel, "Sys", "auth.obr"),
      path.join(kernel, "Sys", "account.obr"),
      path.join(kernel, "Sys", "service.obr"),
      path.join(kernel, "Sys", "security.obr"),
      path.join(kernel, "Sys", "fsmeta.obr"),
      path.join(kernel, "Sys", "syscall.obr"),
      path.join(kernel, "Sys", "user.obr"),
      path.join(kernel, "Sys", "audit.obr"),
      path.join(kernel, "Mm", "vm.obr"),
      path.join(kernel, "Mm", "pages.obr"),
      path.join(kernel, "Mm", "arena.obr"),
      path.join(kernel, "Mm", "charge.obr"),
      path.join(kernel, "Obj", "lock.obr"),
      path.join(kernel, "Obj", "slockdep.obr"),
      path.join(kernel, "Proc", "proc.obr"),
      path.join(kernel, "Sched", "sched.obr"),
      path.join(kernel, "Sched", "swaitq.obr"),
      path.join(kernel, "Sched", "rt.obr"),
      path.join(kernel, "Sched", "cpu.obr"),
      /* 下一次内核链接带上中断分发。
         irqdispatch.obr 导出 zirqTrapEntry。
         向量 50 调用 clkirq.obr 的 clkIrqAccount。
         向量 52 调用 rng.obr 的 rngIrqReseed。
         zirq.obr 仍是控制器表，入口在分发文件里。
         驱动阶段还没有收口。 */
      path.join(kernel, "Drv", "rng.obr"),
      path.join(kernel, "Drv", "clk.obr"),
      path.join(kernel, "Drv", "clkoffset.obr"),
      path.join(kernel, "Drv", "cryptodev.obr"),
      path.join(kernel, "Drv", "clkdeadline.obr"),
      path.join(kernel, "Drv", "clkirq.obr"),
      path.join(kernel, "Drv", "irqdispatch.obr"),
      path.join(kernel, "Drv", "zxd2.obr"),
      path.join(kernel, "Drv", "zirq.obr"),
      path.join(kernel, "Drv", "zbar.obr"),
      path.join(kernel, "Drv", "zdma.obr"),
      path.join(kernel, "Drv", "ziommu.obr"),
      path.join(kernel, "Drv", "nic.obr"),
      path.join(p.nic, "niccore.obr"),
      path.join(kernel, "Drv", "nicguest.obr"),
      path.join(kernel, "Drv", "shellbridge.obr"),
      path.join(kernel, "Drv", "shellcap.obr"),
      path.join(kernel, "Drv", "devicebus.obr"),
      path.join(kernel, "Drv", "inputhub.obr"),
      path.join(kernel, "Drv", "drvman.obr"),
      path.join(kernel, "Drv", "gpu.obr"),
      path.join(kernel, "Fs", "vfs.obr"),
      path.join(kernel, "Fs", "vfs", "Node.obr"),
      path.join(kernel, "Fs", "vfs", "Path.obr"),
      path.join(kernel, "Fs", "vfs", "Perm.obr"),
      path.join(kernel, "Fs", "vfs", "Init.obr"),
      path.join(kernel, "Fs", "ptty.obr"),
      path.join(kernel, "Fs", "fd.obr"),
      path.join(kernel, "Fs", "nasfd.obr"),
      path.join(kernel, "Fs", "opens.obr"),
      path.join(kernel, "Sys", "sysshow.obr"),
      path.join(kernel, "Sys", "crashlog.obr"),
      path.join(kernel, "Fs", "pipe.obr"),
      path.join(kernel, "Fs", "conscroll.obr"),
      path.join(kernel, "Fs", "termface.obr"),
      path.join(kernel, "Fs", "termtheme.obr"),
      path.join(p.display, "monocell.obr"),
      path.join(kernel, "Fs", "console.obr"),
      path.join(kernel, "Fs", "congrid.obr"),
      path.join(kernel, "Fs", "inputwire.obr"),
      path.join(kernel, "Fs", "keyboard.obr"),
      path.join(kernel, "Fs", "vfs", "GuestDir.obr"),
      path.join(kernel, "Fs", "vfs", "GuestStat.obr"),
      path.join(kernel, "Fs", "conline.obr"),
      path.join(kernel, "Shell", "shell.obr"),
      path.join(kernel, "Exec", "imagecheck.obr"),
      path.join(kernel, "Exec", "loader.obr"),
      path.join(kernel, "Exec", "dynbind.obr"),
      path.join(kernel, "Exec", "guestsvc.obr"),
      path.join(kernel, "Test", "bench.obr"),
      path.join(p.lib, "obr", "text", "text.obr"),
      path.join(p.lib, "obr", "sys", "nas.obr"),
    ],
    includes: [
      path.join(kernel, "Init"),
      path.join(kernel, "Arch"),
      path.join(kernel, "Mm"),
      path.join(kernel, "Obj"),
      path.join(kernel, "Proc"),
      path.join(kernel, "Sched"),
      path.join(kernel, "Fs"),
      path.join(kernel, "Fs", "vfs"),
      path.join(kernel, "Sys"),
      path.join(kernel, "Drv"),
      path.join(kernel, "Exec"),
      path.join(kernel, "Test"),
      path.join(kernel, "Shell"),
      path.join(kernel, "Lib"),
      path.join(p.product, "Hardware"),
      p.display,
      p.memory,
      p.board,
      p.nic,
      p.lib,
    ],
    linkFlags: ["-slot", "2"],
    output: path.join(p.root, "kernel", "start"),
  };
}

function walkFiles(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.resolve(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
}

function includeDirs(dir) {
  const dirs = [];
  function visit(current) {
    dirs.push(current);
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) visit(path.resolve(current, entry.name));
    }
  }
  visit(dir);
  return dirs;
}

function hasMain(file) {
  return fs.readFileSync(file, "utf8").includes("deRfun main");
}

export function guestTargets(repoRoot, { debugMaps = false } = {}) {
  const p = paths(repoRoot);
  const kernel = path.join(p.product, "Kernel");
  const targets = [];
  const kernelBase = kernelTarget(repoRoot);
  const kernelIncludes = kernelBase.includes;
  const userIncludeDirs = [p.memory, p.board, p.nic, p.curl, p.time, p.lib];
  const sharedIncludeDirs = [p.memory, p.board, p.lib];
  const make = (id, sources, output, includeDirsList, linkFlags, extra = {}) => {
    const includes = [...new Set(includeDirsList)];
    targets.push({
      id,
      sources,
      output,
      includes,
      /* 全量路径仍是一条 obrc 命令；链接参数和包含目录一起传。 */
      flags: [...includes.flatMap((dir) => ["-I", dir]), ...linkFlags, ...(extra.extraFlags ?? [])],
      linkFlags,
      ...extra.meta,
    });
  };

  make(
    "kernel",
    kernelBase.sources,
    kernelBase.output,
    kernelIncludes,
    [...(debugMaps ? ["-debug"] : []), "-slot", "2"],
    { compilePrefix: debugMaps ? ["-debug"] : [], meta: { debug: debugMaps } },
  );

  const proc = path.join(p.lib, "obr", "proc", "proc.obr");
  const text = path.join(p.lib, "obr", "text", "text.obr");
  const base = path.join(p.lib, "obr", "text", "base.obr");

  make("kernel/init", [path.join(p.product, "System/Init/init.obr"), proc, text], path.join(p.root, "kernel/init"), userIncludeDirs, ["-pie", "-slot", "0"]);
  make("os/session", [path.join(p.product, "System/Session/session.obr"), proc, text], path.join(p.root, "os/session"), userIncludeDirs, ["-pie", "-slot", "0"]);
  make("os/display", [path.join(p.product, "System/Display/display.obr"), proc], path.join(p.root, "os/display"), userIncludeDirs, ["-pie", "-slot", "0"]);
  const idle = path.join(kernel, "Idle/idle.obr");
  if (fs.existsSync(idle)) {
    make("kernel/idle", [idle], path.join(p.root, "kernel/idle"), userIncludeDirs, ["-pie", "-slot", "0"]);
  }
  const pulse = path.join(kernel, "Drv/pulse.obr");
  if (fs.existsSync(pulse)) {
    make("kernel/drv/pulse", [pulse], path.join(p.root, "kernel/drv/pulse"), userIncludeDirs, ["-pie", "-slot", "0"]);
  }

  const appRoot = path.join(p.product, "Resource/App");
  const guestLibs = [
    path.join(p.lib, "obr", "text", "line.obr"),
    path.join(p.lib, "obr", "fs", "path.obr"),
    path.join(p.lib, "obr", "sys", "oct.obr"),
  ];
  for (const entry of fs.readdirSync(appRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(appRoot, entry.name);
    const files = [];
    walkFiles(dir, files);
    const obrs = files.filter((full) => full.endsWith(".obr"));
    const checks = obrs.filter((full) => path.basename(full).endsWith("-check.obr"));
    const bodies = obrs.filter((full) => !path.basename(full).endsWith("-check.obr"));
    let mainFile = null;
    const extras = [];
    for (const full of bodies) {
      if (hasMain(full)) {
        if (mainFile !== null) throw new Error(`${entry.name} 里有两份 main`);
        mainFile = full;
      } else extras.push(full);
    }
    const appIncludes = includeDirs(dir);
    /* App 也可以静态链初版网络栈；只有源码真的 import 才追加，老 App 零变化。 */
    const appText = bodies.map((full) => fs.readFileSync(full, "utf8")).join("\n");
    const appExtras = [];
    if (/\bimport\s+net\s*;/u.test(appText)) appExtras.push(path.join(p.nic, "net.obr"), path.join(p.nic, "niclib.obr"));
    if (appText.includes("import obr.sys.print")) appExtras.push(path.join(p.lib, "obr", "sys", "print.obr"));
    if (mainFile !== null) {
      const guest = entry.name === "sh" ? path.join(p.root, "os/sh") : path.join(p.root, "app", entry.name);
      const debug = debugMaps && entry.name === "sh";
      make(
        entry.name === "sh" ? "os/sh" : `app/${entry.name}`,
        [mainFile, ...extras, ...appExtras, proc],
        guest,
        [...userIncludeDirs, ...appIncludes],
        [...(debug ? ["-debug"] : []), "-pie", "-slot", "0"],
        { compilePrefix: debug ? ["-debug"] : [], meta: { debug } },
      );
    }
    checks.forEach((full, index) => {
      make(
        `${entry.name}/check/${index}`,
        [full, ...extras, ...appExtras, ...guestLibs],
        "",
        [...appIncludes, ...userIncludeDirs, path.join(p.product, "Resource/User")],
        [],
        { meta: { temporary: true, outputName: path.basename(full, ".obr") } },
      );
    });
  }

  const sharedLibs = [
    ["lib/obr.sys.print", [path.join(p.lib, "obr", "sys", "print.obr"), proc], sharedIncludeDirs],
    ["lib/obr.sys.oct", [path.join(p.lib, "obr", "sys", "oct.obr")], sharedIncludeDirs],
    ["lib/obr.fs.path", [path.join(p.lib, "obr", "fs", "path.obr")], sharedIncludeDirs],
    ["lib/obr.text.line", [path.join(p.lib, "obr", "text", "line.obr")], sharedIncludeDirs],
    ["lib/obr.proc.exit", [path.join(p.lib, "obr", "proc", "exit.obr")], sharedIncludeDirs],
    ["lib/obr.sys.io", [path.join(p.lib, "obr", "sys", "io.obr"), path.join(p.lib, "obr", "sys", "print.obr"), proc, path.join(p.lib, "obr", "sys", "oct.obr"), text], sharedIncludeDirs],
    ["lib/nic", [path.join(p.nic, "niclib.obr")], [p.nic, p.memory, p.board]],
    ["lib/netlib", [
      path.join(p.nic, "netlib.obr"),
      path.join(p.nic, "net.obr"),
      path.join(p.nic, "niclocal.obr"),
      path.join(p.nic, "dhcp.obr"),
      path.join(p.nic, "dns.obr"),
      path.join(p.nic, "tcp.obr"),
      path.join(p.nic, "http.obr"),
      path.join(p.nic, "httpreq.obr"),
      path.join(p.nic, "tls.obr"),
      path.join(p.nic, "x509.obr"),
      path.join(p.nic, "https.obr"),
      proc,
    ], [p.nic, p.memory, p.board, p.lib]],
    ["lib/curl", [
      path.join(p.curl, "curl.obr"),
      path.join(p.lib, "obr", "proc", "proc.obr"),
      path.join(p.lib, "obr", "text", "text.obr"),
      path.join(p.lib, "obr", "text", "num.obr"),
    ], [p.curl, p.nic, p.memory, p.board, p.lib]],
    ["lib/time", [path.join(p.time, "time.obr"), proc], [p.time, p.memory, p.board, p.lib]],
  ];
  for (const [id, sources, dirs] of sharedLibs) {
    make(id, sources, path.join(p.root, id), dirs, ["-shared", "-slot", "0"]);
  }

  /* 只把正式产品驱动装进客根 /drivers；Driver/Test 的加载/失败/handover 夹具
     不进入正式构建计划，需要时由测试在临时 Root 中单独编译。
     产品默认 build-guest（legacy）把这些目标编成 ZPB1 运行时 `.zo`；
     `--zbin` 路径追加 -driver 编成 ZBIN kind=3（当前仅编译/打包/缓存校验）。 */
  const driverTargets = [
    ["nic-v1", path.join(p.nic, "niczo.obr"), path.join(p.root, "drivers/nic-v1.zo")],
    ["inputdev", path.join(repoRoot, "Driver/Input/inputdev.obr"), path.join(p.root, "drivers/inputdev.zo"), {
      driverMeta: {
        module: "inputdev",
        version: "1.0.0",
        abi: 1,
        matches: [{ class: "input.synthetic", protocol: "TEST" }],
        provides: ["test"],
      },
    }],
    ["kbd", path.join(repoRoot, "Driver/Input/kbd.obr"), path.join(p.root, "drivers/kbd.zo"), {
      driverMeta: {
        module: "kbd",
        version: "1.0.0",
        abi: 1,
        matches: [{ class: "input.keyboard", protocol: "ZKP2" }],
        provides: ["input"],
      },
    }],
    ["mouse", path.join(repoRoot, "Driver/Input/mouse.obr"), path.join(p.root, "drivers/mouse.zo"), {
      driverMeta: {
        module: "mouse",
        version: "1.0.0",
        abi: 1,
        matches: [{ class: "input.pointer", protocol: "ZPP2" }],
        provides: ["input"],
      },
    }],
    ["gpu", path.join(repoRoot, "Driver/Gpu/gpu.obr"), path.join(p.root, "drivers/gpu.zo")],
  ];
  for (const [id, source, output, extra = {}] of driverTargets) {
    const meta = { chmod: 0o755, driver: true, ...extra };
    if (meta.driverMeta !== undefined) {
      /* 校验格式并固定清单输出路径，供镜像根 /drivers 打包与缓存侧车使用。 */
      formatDriverMeta(meta.driverMeta);
      meta.driverMetaOutput = `${output}.drvmeta`;
    }
    make(`drivers/${id}`, [source], output, userIncludeDirs, ["-pie", "-slot", "0", "-flat"], { meta });
  }

  const bin = path.join(p.product, "Resource/Bin");
  const binIncludes = [...userIncludeDirs, path.join(p.product, "Resource/User")];
  for (const name of fs.readdirSync(bin).filter((item) => item.endsWith(".obr"))) {
    const file = path.join(bin, name);
    const source = fs.readFileSync(file, "utf8");
    if (!source.includes("deRfun main")) continue;
    const extra = [];
    if (source.includes("import obr.text.text")) extra.push(text);
    if (source.includes("import obr.text.base")) extra.push(base);
    if (source.includes("import obr.text.fmt")) extra.push(path.join(p.lib, "obr", "text", "fmt.obr"), text);
    if (/\bimport\s+netcli\s*;/u.test(source)) {
      extra.push(path.join(p.nic, "tcp.obr"), path.join(p.nic, "dns.obr"), path.join(bin, "lib", "netcli.obr"));
    }
    if (/\bimport\s+net\s*;/u.test(source)) extra.push(path.join(p.nic, "net.obr"), path.join(p.nic, "niclib.obr"));
    if (source.includes("import obr.sys.print")) extra.push(path.join(p.lib, "obr", "sys", "print.obr"));
    if (source.includes("import obr.sys.oct")) extra.push(path.join(p.lib, "obr", "sys", "oct.obr"));
    if (source.includes("import obr.proc.exit")) extra.push(path.join(p.lib, "obr", "proc", "exit.obr"));
    if (source.includes("import time")) extra.push(path.join(p.time, "time.obr"));
    const binlib = path.join(bin, "lib", "binutil.obr");
    if (source.includes("import binutil") || source.includes("import terminfo") || source.includes("import sccslib") || source.includes("import nqslib")) extra.push(binlib);
    if (source.includes("import terminfo")) extra.push(path.join(bin, "lib", "terminfo.obr"));
    if (source.includes("import nqslib")) extra.push(path.join(bin, "lib", "nqslib.obr"));
    if (source.includes("import editlib")) extra.push(path.join(bin, "lib", "editlib.obr"));
    if (source.includes("import screen")) extra.push(path.join(bin, "lib", "screen.obr"));
    if (source.includes("import sccslib")) extra.push(path.join(bin, "lib", "sccslib.obr"));
    if (source.includes("import userlib")) extra.push(path.join(bin, "lib", "userlib.obr"));
    const binDirs = new Set([...binIncludes, bin, path.join(bin, "lib")]);
    if (source.includes("import procview;")) {
      const monitors = path.join(p.product, "Resource/Procps");
      binDirs.add(monitors);
      extra.push(path.join(monitors, "procview.obr"), text, path.join(p.lib, "obr/sys/print.obr"));
    }
    if (source.includes("import panel")) {
      extra.push(path.join(p.display, "panel.obr"), path.join(p.gpu, "gl.obr"));
      binDirs.add(p.display);
      binDirs.add(p.gpu);
      binDirs.add(path.join(p.product, "Hardware/Gpu"));
    } else if (source.includes("import gl")) {
      extra.push(path.join(p.gpu, "gl.obr"));
      binDirs.add(p.gpu);
      binDirs.add(path.join(p.product, "Hardware/Gpu"));
    }
    make(`bin/${name.slice(0, -4)}`, [file, proc, ...new Set(extra)], path.join(p.root, "bin", name.slice(0, -4)), [...binDirs], ["-pie", "-slot", "0"]);
  }

  return targets;
}

export function materializeTemporary(target) {
  if (!target.temporary) return target.output;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-app-"));
  return path.join(dir, target.outputName);
}
