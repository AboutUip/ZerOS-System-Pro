import fs from "node:fs";
import path from "node:path";
import { TextDecoder } from "node:util";

/* The supervisor is a freestanding byte-addressed ZCP3 executable. */
export const kernelZbinArgs = Object.freeze(["-zbin", "--freestanding", "--heap-bytes", "33554432"]);

export function resolveObrc(repoRoot, env = process.env) {
  const override = env.ZEROS_ZBIN_OBRC?.trim() || env.OBRC?.trim();
  return path.resolve(repoRoot, override || path.join("Compiler", "ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc"));
}

/* Driver metadata contract (`/drivers/<name>.zo.drvmeta`):
   first line is the schema marker, then `key value` lines in UTF-8 with LF endings. */
export const driverMetaSchema = "obr-driver-meta 1";
export const driverMetaAbi = 2;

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
  const abi = Number(meta.abi ?? driverMetaAbi);
  if (abi !== driverMetaAbi) {
    throw new Error(`driver metadata abi must be ${driverMetaAbi}, got ${String(meta.abi)}`);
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
      if (haveAbi || !/^\d+$/.test(rawValue) || Number(rawValue) !== driverMetaAbi) {
        throw new Error(`${what} has invalid or duplicate abi (must be ${driverMetaAbi})`);
      }
      parsed.abi = driverMetaAbi;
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

export function takeGuestRoot(argv) {
  const index = argv.indexOf("--root");
  if (index === -1) return undefined;
  const [, root] = argv.splice(index, 2);
  if (!root || !path.isAbsolute(root)) throw new Error("--root requires an absolute path");
  if (argv.includes("--root")) throw new Error("--root may only be specified once");
  return root;
}

export function paths(repoRoot, { root: outputRoot = process.env.ZEROS_GUEST_ROOT || undefined } = {}) {
  const product = path.join(repoRoot, "ZerOS-PRO");
  if (outputRoot !== undefined && !path.isAbsolute(outputRoot)) {
    throw new Error("ZEROS_GUEST_ROOT requires an absolute path");
  }
  const root = outputRoot === undefined ? path.join(product, "Hardware", "Nas", "Root") : path.normalize(outputRoot);
  const compiler = path.join(repoRoot, "Compiler", "ObrCompiler");
  const resource = path.join(product, "Resource");
  for (const source of [resource, compiler]) {
    const relative = path.relative(source, root);
    if (!relative || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) {
      throw new Error(`guest root must not be inside the source tree: ${root}`);
    }
  }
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
  const make = (id, sources, exportName) => {
    return {
      id,
      name: id,
      sources,
      includes,
      linkFlags: [],
      flags: ["-zbin", "--freestanding", ...includes.flatMap((dir) => ["-I", dir]), "-debug"],
      output: path.join(outputDir, id),
      exportName,
      kind: 1,
      imageRole: "exec",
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
    ),
    make(
      "Logo",
      [path.join(product, "Boot/Logo.obr"), gpuDriver],
      "logoProgram",
    ),
    make(
      "Load",
      [
        path.join(product, "Boot/Load.obr"),
        path.join(kernel, "Exec/imagecheck.obr"),
        path.join(p.lib, "obr/sys/nas.obr"),
      ],
      "loadProgram",
    ),
  ];
}

export function kernelTarget(repoRoot, options) {
  const target = kernelSources(repoRoot, options);
  return { ...target, flags: targetFlags(target) };
}

export function kernelSources(repoRoot, { root, debugMaps = false } = {}) {
  const p = paths(repoRoot, { root });
  const kernel = path.join(p.product, "Kernel");
  // The kernel ABI is split by subsystem. Include each handler exactly once;
  // isolated build-plan fixtures can omit the kernel source tree altogether.
  const sys = path.join(kernel, "Sys");
  const handlers = fs.existsSync(sys) ? fs.readdirSync(sys).filter(name => /^kabi\w*\.obr$/u.test(name)).sort() : [];
  return {
    id: "kernel",
    modeFlags: kernelZbinArgs,
    sources: [
      path.join(kernel, "Init", "start.obr"),
      path.join(kernel, "Init", "handoff.obr"),
      path.join(kernel, "Init", "bootlog.obr"),
      path.join(kernel, "Init", "readiness.obr"),
      path.join(kernel, "Init", "errscreen.obr"),
      path.join(kernel, "Test", "bootcheck.obr"),
      path.join(kernel, "Sys", "dispatch.obr"),
      ...handlers.map(name => path.join(sys, name)),
      path.join(kernel, "Proc", "terminals.obr"),
      path.join(kernel, "Proc", "entry.obr"),
      path.join(kernel, "Exec", "spawn.obr"),
      path.join(kernel, "Exec", "exec-launch.obr"),
      path.join(kernel, "Sched", "park.obr"),
      path.join(kernel, "Arch", "trap.obr"),
      path.join(kernel, "Sys", "session.obr"),
      path.join(kernel, "Sys", "auth.obr"),
      path.join(kernel, "Sys", "account.obr"),
      path.join(kernel, "Sys", "service.obr"),
      path.join(kernel, "Sys", "security.obr"),
      path.join(kernel, "Sys", "fsmeta.obr"),
      path.join(kernel, "Sys", "syscall.obr"),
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
      path.join(kernel, "Drv", "dmaid.obr"),
      path.join(kernel, "Drv", "dmaq.obr"),
      path.join(kernel, "Drv", "dmacopy.obr"),
      path.join(kernel, "Drv", "dmafault.obr"),
      path.join(kernel, "Drv", "dmadir.obr"),
      path.join(kernel, "Drv", "ziommu.obr"),
      path.join(kernel, "Drv", "iommuid.obr"),
      path.join(kernel, "Drv", "iommuen.obr"),
      path.join(kernel, "Drv", "iommuready.obr"),
      path.join(kernel, "Drv", "iommufault.obr"),
      path.join(kernel, "Drv", "iommumap.obr"),
      path.join(kernel, "Drv", "iommuperm.obr"),
      path.join(kernel, "Drv", "nic.obr"),
      path.join(kernel, "Drv", "devicebus.obr"),
      path.join(kernel, "Drv", "devicegrid.obr"),
      path.join(kernel, "Drv", "netchannel.obr"),
      path.join(kernel, "Drv", "gpuqueue.obr"),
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
      path.join(kernel, "Lib"),
      path.join(p.product, "Hardware"),
      p.display,
      p.memory,
      p.board,
      p.nic,
      p.lib,
    ],
    kind: 1,
    debug: debugMaps,
    linkFlags: [],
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
    const children = fs.readdirSync(current, { withFileTypes: true })
      .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
    for (const child of children) {
      visit(path.resolve(current, child));
    }
  }
  visit(dir);
  return dirs;
}

function hasMain(source) {
  const code = source.replace(/"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/gu, " ");
  return /\bdeRfun\s+main\s*\(/u.test(code);
}

function targetFlags({ includes, linkFlags, debug }) {
  return [...includes.flatMap((dir) => ["-I", dir]), ...linkFlags, ...(debug ? ["-debug"] : [])];
}

// Guest entry paths are declared here for both build publication and provisioning.
const applicationEntries = new Map([
  ["sh", { id: "os/sh" }],
  ["vim", { aliases: ["bin/vim"] }],
  ["ime", { aliases: ["bin/ime"] }],
  ["term", { aliases: ["bin/term"] }],
]);

export function applicationInstall(root, name) {
  const entry = applicationEntries.get(name);
  const id = entry?.id ?? `app/${name}`;
  return {
    id,
    output: path.join(root, id),
    aliases: (entry?.aliases ?? []).map((alias) => path.join(root, alias)),
  };
}

export function applicationAliases(root) {
  return [...applicationEntries.keys()].map((name) => applicationInstall(root, name))
    .filter(({ aliases }) => aliases.length > 0);
}

function standardLibraries(directories) {
  const files = [];
  for (const directory of directories) {
    if (fs.existsSync(directory)) walkFiles(directory, files);
  }
  const libraries = new Map();
  for (const file of files.filter((candidate) => candidate.endsWith(".manifest")).sort()) {
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/u).map((line) => line.trim());
    const values = (key) => lines.filter((line) => line === key || line.startsWith(`${key} `) || line.startsWith(`${key}\t`))
      .map((line) => line.slice(key.length).trim());
    const declarations = values("zdll");
    if (declarations.length === 0) continue;
    const modules = values("module");
    const versions = values("version");
    const abis = values("abi");
    const [name] = modules;
    if (modules.length !== 1 || !/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/u.test(name) || declarations.length !== 1
        || declarations[0] !== `${name}.zdll` || versions.length > 1 || abis.length > 1) {
      throw new Error(`invalid shared library manifest: ${file}`);
    }
    // A manifest impl would link source into importers. Only the library build owns its entry source.
    if (values("impl").length) throw new Error(`shared library manifest must not declare impl: ${file}`);
    if (libraries.has(name)) throw new Error(`duplicate shared library manifest: ${name}`);
    libraries.set(name, {
      file,
      source: file.replace(/\.manifest$/u, ".obr"),
      linkFlags: ["-module-name", name, "-module-version", versions[0] ?? "0.0.0", "-module-abi", abis[0] ?? "1"],
    });
  }
  return libraries;
}

export function guestTargets(repoRoot, { root, debugMaps = false } = {}) {
  const p = paths(repoRoot, { root });
  const kernel = path.join(p.product, "Kernel");
  const kernelBase = kernelTarget(repoRoot, { root: p.root, debugMaps });
  const targets = [kernelBase];
  const resource = path.join(p.product, "Resource");
  const bin = path.join(resource, "Bin");
  const packagedDrivers = [p.nic, p.curl, p.time];
  const userIncludeDirs = [p.memory, p.board, ...packagedDrivers, p.lib, p.display, p.gpu,
    path.join(p.product, "Hardware/Gpu"), bin, path.join(bin, "lib"), path.join(resource, "Procps")];
  const declaredLibraries = standardLibraries([path.join(p.lib, "obr"), ...packagedDrivers]);
  const appRoot = path.join(resource, "App");
  const targetBuilds = new Map([
    ["app/vim", { heapBytes: 48 * 1024 * 1024 }],
    // Concurrent retained text, parsed JSON, an encoded tool batch and UI state.
    ["app/pi", { heapBytes: 16 * 1024 * 1024 }],
    // gpuchannel has no public manifest yet; both GPU apps use the same implementation.
    ["app/gpudraw", { modules: [path.join(appRoot, "gpucompute", "gpuchannel.obr")] }],
  ]);
  const make = (id, sources, output, includeDirsList, meta = {}) => {
    const { heapBytes, modules = [] } = targetBuilds.get(id) ?? {};
    const includes = [...new Set([...includeDirsList, ...modules.map((file) => path.dirname(file))])];
    const kind = meta.kind ?? 1;
    const linkFlags = kind === 2 ? ["-shared", ...(meta.moduleFlags ?? [])] : kind === 3 ? ["-driver"] : [];
    const target = {
      id,
      sources: [...sources, ...modules],
      output,
      includes,
      linkFlags,
      kind,
      ...meta,
    };
    const flags = targetFlags(target);
    if (heapBytes !== undefined) flags.push("--heap-bytes", String(heapBytes));
    targets.push({ ...target, flags });
  };

  const idle = path.join(kernel, "Idle/idle.obr");
  if (fs.existsSync(idle)) {
    make("kernel/idle", [idle], path.join(p.root, "kernel/idle"), userIncludeDirs);
  }
  const pulse = path.join(kernel, "Drv/pulse.obr");
  if (fs.existsSync(pulse)) {
    make("kernel/drv/pulse", [pulse], path.join(p.root, "kernel/drv/pulse"), userIncludeDirs, { kind: 3, driver: true });
  }

  const apps = fs.readdirSync(appRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory())
    .map((entry) => entry.name).sort();
  for (const app of apps) {
    const dir = path.join(appRoot, app);
    const files = [];
    walkFiles(dir, files);
    const obrs = files.filter((full) => full.endsWith(".obr")).sort();
    const checks = obrs.filter((full) => path.basename(full).endsWith("-check.obr"));
    const bodies = obrs.filter((full) => !path.basename(full).endsWith("-check.obr"));
    let mainFile = null;
    const extras = [];
    for (const full of bodies) {
      if (hasMain(fs.readFileSync(full, "utf8"))) {
        if (mainFile !== null) throw new Error(`${app} 里有两份 main`);
        mainFile = full;
      } else extras.push(full);
    }
    const appIncludes = includeDirs(dir);
    if (mainFile !== null) {
      const { id, output, aliases } = applicationInstall(p.root, app);
      const debug = debugMaps && id === "os/sh";
      make(
        id,
        [mainFile, ...extras],
        output,
        [...userIncludeDirs, ...appIncludes],
        { debug, aliases },
      );
    }
    checks.forEach((full, index) => {
      make(
        `${app}/check/${index}`,
        [full, ...extras],
        "",
        [...appIncludes, ...userIncludeDirs],
        { temporary: true, outputName: path.basename(full, ".obr") },
      );
    });
  }

  for (const [name, { file, source, linkFlags }] of declaredLibraries) {
    // The public NIC library and the stack's private NIC implementation share nic.mr.
    const entry = file === path.join(p.nic, "nic.manifest") ? path.join(p.nic, "niclib.obr") : source;
    make(`lib/${name}`, [entry], path.join(p.root, "lib", `${name}.zdll`), userIncludeDirs, { kind: 2, manifest: file, moduleFlags: linkFlags });
  }
  // Exit is available as a public library, while its existing static manifest serves ordinary callers.
  if (!declaredLibraries.has("obr.proc.exit")) {
    make("lib/obr.proc.exit", [path.join(p.lib, "obr", "proc", "exit.obr")], path.join(p.root, "lib/obr.proc.exit.zdll"),
      userIncludeDirs, { kind: 2 });
  }

  /* Only deployable drivers belong in the guest root. */
  const driverTargets = [
    ["nic-v1", path.join(p.nic, "niczo.obr"), path.join(p.root, "drivers/nic-v1.zo")],
    ["inputdev", path.join(repoRoot, "Driver/Input/inputdev.obr"), path.join(p.root, "drivers/inputdev.zo"), {
      driverMeta: {
        module: "inputdev",
        version: "1.0.0",
        abi: driverMetaAbi,
        matches: [{ class: "input.synthetic", protocol: "TEST" }],
        provides: ["test"],
      },
    }],
    ["kbd", path.join(repoRoot, "Driver/Input/kbd.obr"), path.join(p.root, "drivers/kbd.zo"), {
      driverMeta: {
        module: "kbd",
        version: "1.0.0",
        abi: driverMetaAbi,
        matches: [{ class: "input.keyboard", protocol: "ZKP2" }],
        provides: ["input"],
      },
    }],
    ["mouse", path.join(repoRoot, "Driver/Input/mouse.obr"), path.join(p.root, "drivers/mouse.zo"), {
      driverMeta: {
        module: "mouse",
        version: "1.0.0",
        abi: driverMetaAbi,
        matches: [{ class: "input.pointer", protocol: "ZPP2" }],
        provides: ["input"],
      },
    }],
  ];
  for (const [id, source, output, extra = {}] of driverTargets) {
    const meta = { chmod: 0o755, driver: true, kind: 3, ...extra };
    if (meta.driverMeta !== undefined) {
      /* 校验格式并固定清单输出路径，供镜像根 /drivers 打包与缓存侧车使用。 */
      formatDriverMeta(meta.driverMeta);
      meta.driverMetaOutput = `${output}.drvmeta`;
    }
    make(`drivers/${id}`, [source], output, userIncludeDirs, meta);
  }

  for (const name of fs.readdirSync(bin).filter((item) => item.endsWith(".obr")).sort()) {
    const file = path.join(bin, name);
    if (!hasMain(fs.readFileSync(file, "utf8"))) continue;
    const id = `bin/${path.basename(name, ".obr")}`;
    make(id, [file], path.join(p.root, id), userIncludeDirs);
  }

  return targets;
}
