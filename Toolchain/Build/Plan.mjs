import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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
    nic: path.join(repoRoot, "Driver", "Nic"),
    time: path.join(repoRoot, "Driver", "Time"),
  };
}

export function kernelTarget(repoRoot) {
  /* 旧内核已封存在 ZerOS-PRO/Kernel-20261209.zip。默认目标改走现在的 Kernel，
     产物仍是 start.p2a，不写冻结的 kernel/start。 */
  const target = p2aKernelTarget(repoRoot);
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

export function p2aKernelTarget(repoRoot) {
  const p = paths(repoRoot);
  const kernel = path.join(p.product, "Kernel");
  return {
    id: "kernel2",
    sources: [
      path.join(kernel, "Init", "start.obr"),
      path.join(kernel, "Arch", "trap.obr"),
      path.join(kernel, "Sys", "session.obr"),
      path.join(kernel, "Sys", "auth.obr"),
      path.join(kernel, "Sys", "syscall.obr"),
      path.join(kernel, "Sys", "user.obr"),
      path.join(kernel, "Sys", "audit.obr"),
      path.join(kernel, "Mm", "vm.obr"),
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
      path.join(kernel, "Drv", "clkdeadline.obr"),
      path.join(kernel, "Drv", "clkirq.obr"),
      path.join(kernel, "Drv", "irqdispatch.obr"),
      path.join(kernel, "Drv", "zirq.obr"),
      path.join(kernel, "Drv", "zbar.obr"),
      path.join(kernel, "Drv", "zdma.obr"),
      path.join(kernel, "Drv", "ziommu.obr"),
      path.join(kernel, "Drv", "nic.obr"),
      path.join(kernel, "Drv", "gpu.obr"),
      path.join(kernel, "Fs", "vfs.obr"),
      path.join(kernel, "Fs", "vfs", "Node.obr"),
      path.join(kernel, "Fs", "vfs", "Path.obr"),
      path.join(kernel, "Fs", "vfs", "Perm.obr"),
      path.join(kernel, "Fs", "vfs", "Init.obr"),
      path.join(kernel, "Fs", "ptty.obr"),
      path.join(kernel, "Fs", "fd.obr"),
      path.join(kernel, "Fs", "conscroll.obr"),
      path.join(kernel, "Fs", "console.obr"),
      path.join(kernel, "Fs", "conline.obr"),
      path.join(kernel, "Shell", "shell.obr"),
      path.join(kernel, "Exec", "loader.obr"),
      path.join(kernel, "Test", "bench.obr"),
      path.join(p.lib, "obr.text.obr"),
      path.join(p.lib, "obr.nas.obr"),
    ],
    includes: [
      path.join(kernel, "Init"),
      path.join(kernel, "Arch"),
      path.join(kernel, "Mm"),
      path.join(kernel, "Obj"),
      path.join(kernel, "Proc"),
      path.join(kernel, "Sched"),
      path.join(kernel, "Fs"),
      path.join(kernel, "Sys"),
      path.join(kernel, "Drv"),
      path.join(kernel, "Exec"),
      path.join(kernel, "Test"),
      path.join(kernel, "Shell"),
      path.join(kernel, "Lib"),
      p.memory,
      p.board,
      p.lib,
    ],
    linkFlags: ["-slot", "2"],
    output: path.join(p.root, "kernel", "start.p2a"),
  };
}

export function p2b1KernelTarget(repoRoot) {
  const p = paths(repoRoot);
  const base = p2aKernelTarget(repoRoot);
  const start = path.join(p.product, "Kernel", "Init", "start.obr");
  const spike = path.join(p.product, "Kernel", "Init", "start.p2b1.obr");
  const bench = path.join(p.product, "Kernel", "Test", "bench.obr");
  return {
    ...base,
    id: "kernel2-p2b1",
    sources: base.sources.filter((file) => file !== bench).map((file) => (file === start ? spike : file)),
    output: path.join(p.root, "kernel", "start.p2b1"),
  };
}

export function p2b2KernelTarget(repoRoot) {
  const p = paths(repoRoot);
  const base = p2b1KernelTarget(repoRoot);
  const previous = path.join(p.product, "Kernel", "Init", "start.p2b1.obr");
  const next = path.join(p.product, "Kernel", "Init", "start.p2b2.obr");
  return {
    ...base,
    id: "kernel2-p2b2",
    sources: base.sources.map((file) => (file === previous ? next : file)),
    output: path.join(p.root, "kernel", "start.p2b2"),
  };
}

export function p2b2bKernelTarget(repoRoot) {
  const p = paths(repoRoot);
  const base = p2b2KernelTarget(repoRoot);
  const previous = path.join(p.product, "Kernel", "Init", "start.p2b2.obr");
  const next = path.join(p.product, "Kernel", "Init", "start.p2b2b.obr");
  return {
    ...base,
    id: "kernel2-p2b2b",
    sources: base.sources.map((file) => (file === previous ? next : file)),
    output: path.join(p.root, "kernel", "start.p2b2b"),
  };
}

export function p2b2cKernelTarget(repoRoot) {
  const p = paths(repoRoot);
  const base = p2b2bKernelTarget(repoRoot);
  const previous = path.join(p.product, "Kernel", "Init", "start.p2b2b.obr");
  const next = path.join(p.product, "Kernel", "Init", "start.p2b2c.obr");
  return {
    ...base,
    id: "kernel2-p2b2c",
    sources: base.sources.map((file) => (file === previous ? next : file)),
    output: path.join(p.root, "kernel", "start.p2b2c"),
  };
}

export function p2b2dKernelTarget(repoRoot) {
  const p = paths(repoRoot);
  const base = p2b2bKernelTarget(repoRoot);
  const previous = path.join(p.product, "Kernel", "Init", "start.p2b2b.obr");
  const next = path.join(p.product, "Kernel", "Init", "start.p2b2d.obr");
  return {
    ...base,
    id: "kernel2-p2b2d",
    sources: base.sources.map((file) => (file === previous ? next : file)),
    output: path.join(p.root, "kernel", "start.p2b2d"),
  };
}

export function p2b8Ap1KernelTarget(repoRoot) {
  const p = paths(repoRoot);
  const base = p2b2dKernelTarget(repoRoot);
  const previous = path.join(p.product, "Kernel", "Init", "start.p2b2d.obr");
  const next = path.join(p.product, "Kernel", "Init", "start.p2b8.ap1.obr");
  return {
    ...base,
    id: "kernel2-p2b8-ap1",
    linkFlags: ["-slot", "0"],
    sources: base.sources.map((file) => (file === previous ? next : file)),
    output: path.join(p.root, "kernel", "start.p2b8.ap1"),
  };
}

export function p2b8KernelTarget(repoRoot) {
  const p = paths(repoRoot);
  const base = p2b2dKernelTarget(repoRoot);
  const previous = path.join(p.product, "Kernel", "Init", "start.p2b2d.obr");
  const next = path.join(p.product, "Kernel", "Init", "start.p2b8.obr");
  const userOld = path.join(p.product, "Kernel", "Sys", "user.obr");
  const userNew = path.join(p.product, "Kernel", "Sys", "user.p2b8.obr");
  return {
    ...base,
    id: "kernel2-p2b8",
    linkFlags: ["-slot", "0"],
    sources: base.sources.map((file) => (file === previous ? next : file === userOld ? userNew : file)),
    output: path.join(p.root, "kernel", "start.p2b8"),
  };
}

export function p2b8ShellKernelTarget(repoRoot) {
  const p = paths(repoRoot);
  const base = p2b2dKernelTarget(repoRoot);
  const previous = path.join(p.product, "Kernel", "Init", "start.p2b2d.obr");
  const next = path.join(p.product, "Kernel", "Init", "start.p2b8.shell.obr");
  const userOld = path.join(p.product, "Kernel", "Sys", "user.obr");
  const userNew = path.join(p.product, "Kernel", "Sys", "user.p2b8.obr");
  return {
    ...base,
    id: "kernel2-p2b8-shell",
    linkFlags: ["-slot", "0"],
    sources: base.sources.map((file) => (file === previous ? next : file === userOld ? userNew : file)),
    output: path.join(p.root, "kernel", "start.p2b8.shell"),
  };
}

export function p2b8Shell4KernelTarget(repoRoot) {
  const p = paths(repoRoot);
  const base = p2b2dKernelTarget(repoRoot);
  const previous = path.join(p.product, "Kernel", "Init", "start.p2b2d.obr");
  const next = path.join(p.product, "Kernel", "Init", "start.p2b8.shell4.obr");
  const userOld = path.join(p.product, "Kernel", "Sys", "user.obr");
  const userNew = path.join(p.product, "Kernel", "Sys", "user.p2b8.obr");
  return {
    ...base,
    id: "kernel2-p2b8-shell4",
    linkFlags: ["-slot", "0"],
    sources: base.sources.map((file) => (file === previous ? next : file === userOld ? userNew : file)),
    output: path.join(p.root, "kernel", "start.p2b8.shell4"),
  };
}

/* P2b-AFF test kernel: minimal 7-user-core boot + thread affinity selftest +
   real user afftest on core5. Drivers/NIC/GPU/ZIRQ/shell are excluded. */
export function p2b8AffKernelTarget(repoRoot) {
  const p = paths(repoRoot);
  const base = p2b2dKernelTarget(repoRoot);
  const kernel = path.join(p.product, "Kernel");
  return {
    ...base,
    id: "kernel2-p2b8-aff",
    linkFlags: ["-slot", "0"],
    sources: [
      path.join(kernel, "Init", "start.p2b8.aff.obr"),
      path.join(kernel, "Arch", "trap.obr"),
      path.join(kernel, "Sys", "session.obr"),
      path.join(kernel, "Sys", "auth.obr"),
      path.join(kernel, "Sys", "syscall.obr"),
      path.join(kernel, "Sys", "user.p2b8.obr"),
      path.join(kernel, "Sys", "audit.obr"),
      path.join(kernel, "Mm", "vm.obr"),
      path.join(kernel, "Obj", "lock.obr"),
      path.join(kernel, "Obj", "slockdep.obr"),
      path.join(kernel, "Proc", "proc.obr"),
      path.join(kernel, "Sched", "sched.obr"),
      path.join(kernel, "Sched", "swaitq.obr"),
      path.join(kernel, "Sched", "rt.obr"),
      path.join(kernel, "Sched", "cpu.obr"),
      path.join(kernel, "Drv", "rng.obr"),
      path.join(kernel, "Fs", "vfs.obr"),
      path.join(kernel, "Fs", "vfs", "Node.obr"),
      path.join(kernel, "Fs", "vfs", "Path.obr"),
      path.join(kernel, "Fs", "vfs", "Perm.obr"),
      path.join(kernel, "Fs", "vfs", "Init.obr"),
      path.join(kernel, "Fs", "ptty.obr"),
      path.join(kernel, "Fs", "fd.obr"),
      path.join(kernel, "Fs", "conscroll.obr"),
      path.join(kernel, "Fs", "console.obr"),
      path.join(kernel, "Exec", "loader.obr"),
      path.join(kernel, "Test", "affinity.obr"),
      path.join(p.lib, "obr.text.obr"),
      path.join(p.lib, "obr.nas.obr"),
    ],
    output: path.join(p.root, "kernel", "start.p2b8.aff"),
  };
}

/* Product AFF variant: shell4 minus NIC/GPU/ZBAR/ZDMA/ZIOMMU (AFF does not
   need those seats); keeps ZIRQ/AP, shell, VFS/fd/console and the affinity ABI. */
export function p2b8AffProdKernelTarget(repoRoot) {
  const p = paths(repoRoot);
  const base = p2b8Shell4KernelTarget(repoRoot);
  const kernel = path.join(p.product, "Kernel");
  const shellStart = path.join(kernel, "Init", "start.p2b8.shell4.obr");
  const next = path.join(kernel, "Init", "start.p2b8.affprod.obr");
  const drop = new Set([
    path.join(kernel, "Drv", "nic.obr"),
    path.join(kernel, "Drv", "gpu.obr"),
    path.join(kernel, "Drv", "zbar.obr"),
    path.join(kernel, "Drv", "zdma.obr"),
    path.join(kernel, "Drv", "ziommu.obr"),
  ]);
  return {
    ...base,
    id: "kernel2-p2b8-affprod",
    sources: base.sources
      .filter((file) => !drop.has(file))
      .map((file) => (file === shellStart ? next : file)),
    output: path.join(p.root, "kernel", "start.p2b8.affprod"),
  };
}

export function p2b8Irq4KernelTarget(repoRoot) {
  const p = paths(repoRoot);
  const base = p2b2dKernelTarget(repoRoot);
  const previous = path.join(p.product, "Kernel", "Init", "start.p2b2d.obr");
  const next = path.join(p.product, "Kernel", "Init", "start.p2b8.irq4.obr");
  const userOld = path.join(p.product, "Kernel", "Sys", "user.obr");
  const userNew = path.join(p.product, "Kernel", "Sys", "user.p2b8.obr");
  return {
    ...base,
    id: "kernel2-p2b8-irq4",
    linkFlags: ["-slot", "0"],
    sources: base.sources.map((file) => (file === previous ? next : file === userOld ? userNew : file)),
    output: path.join(p.root, "kernel", "start.p2b8.irq4"),
  };
}

export function p2b8SoloKernelTarget(repoRoot) {
  const p = paths(repoRoot);
  const base = p2b2dKernelTarget(repoRoot);
  const previous = path.join(p.product, "Kernel", "Init", "start.p2b2d.obr");
  const next = path.join(p.product, "Kernel", "Init", "start.p2b8.solo.obr");
  const userOld = path.join(p.product, "Kernel", "Sys", "user.obr");
  const userNew = path.join(p.product, "Kernel", "Sys", "user.p2b8.obr");
  return {
    ...base,
    id: "kernel2-p2b8-solo",
    linkFlags: ["-slot", "0"],
    sources: base.sources.map((file) => (file === previous ? next : file === userOld ? userNew : file)),
    output: path.join(p.root, "kernel", "start.p2b8.solo"),
  };
}

export function p2b8IrqKernelTarget(repoRoot) {
  const p = paths(repoRoot);
  const base = p2b2dKernelTarget(repoRoot);
  const previous = path.join(p.product, "Kernel", "Init", "start.p2b2d.obr");
  const next = path.join(p.product, "Kernel", "Init", "start.p2b8.irq.obr");
  return {
    ...base,
    id: "kernel2-p2b8-irq",
    linkFlags: ["-slot", "0"],
    sources: base.sources.map((file) => (file === previous ? next : file)),
    output: path.join(p.root, "kernel", "start.p2b8.irq"),
  };
}

export function p2b8IpiKernelTarget(repoRoot) {
  const p = paths(repoRoot);
  const base = p2b2dKernelTarget(repoRoot);
  const previous = path.join(p.product, "Kernel", "Init", "start.p2b2d.obr");
  const next = path.join(p.product, "Kernel", "Init", "start.p2b8.ipi.obr");
  return {
    ...base,
    id: "kernel2-p2b8-ipi",
    linkFlags: ["-slot", "0"],
    sources: base.sources.map((file) => (file === previous ? next : file)),
    output: path.join(p.root, "kernel", "start.p2b8.ipi"),
  };
}

export function p2b8SmpKernelTarget(repoRoot) {
  const p = paths(repoRoot);
  const base = p2b2dKernelTarget(repoRoot);
  const previous = path.join(p.product, "Kernel", "Init", "start.p2b2d.obr");
  const next = path.join(p.product, "Kernel", "Init", "start.p2b8.smp.obr");
  return {
    ...base,
    id: "kernel2-p2b8-smp",
    linkFlags: ["-slot", "0"],
    sources: base.sources.map((file) => (file === previous ? next : file)),
    output: path.join(p.root, "kernel", "start.p2b8.smp"),
  };
}

export function p2b8Core0KernelTarget(repoRoot) {
  const p = paths(repoRoot);
  const base = p2b2dKernelTarget(repoRoot);
  const previous = path.join(p.product, "Kernel", "Init", "start.p2b2d.obr");
  const next = path.join(p.product, "Kernel", "Init", "start.p2b8.core0.obr");
  return {
    ...base,
    id: "kernel2-p2b8-core0",
    linkFlags: ["-slot", "0"],
    sources: base.sources.map((file) => (file === previous ? next : file)),
    output: path.join(p.root, "kernel", "start.p2b8.core0"),
  };
}

export function p2b2dSlot0KernelTarget(repoRoot) {
  const p = paths(repoRoot);
  const base = p2b2dKernelTarget(repoRoot);
  return {
    ...base,
    id: "kernel2-p2b2d-slot0",
    linkFlags: ["-slot", "0"],
    output: path.join(p.root, "kernel", "start.p2b2d.slot0"),
  };
}

export function p2b8ScaffoldKernelTarget(repoRoot) {
  const p = paths(repoRoot);
  const base = p2b2dKernelTarget(repoRoot);
  const previous = path.join(p.product, "Kernel", "Init", "start.p2b2d.obr");
  const next = path.join(p.product, "Kernel", "Init", "start.p2b8.scaffold.obr");
  return {
    ...base,
    id: "kernel2-p2b8-scaffold",
    linkFlags: ["-slot", "0"],
    sources: base.sources.map((file) => (file === previous ? next : file)),
    output: path.join(p.root, "kernel", "start.p2b8.scaffold"),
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

/* `build-guest` 的目标图。默认全量入口仍按原顺序调用 obrc；显式
   --jobs/--incremental/--dry-run 时才使用这里的记录。 */
export function guestTargets(repoRoot, { debugMaps = false } = {}) {
  const p = paths(repoRoot);
  const kernel = path.join(p.product, "Kernel");
  const targets = [];
  const kernelBase = kernelTarget(repoRoot);
  const kernelIncludes = kernelBase.includes;
  const userIncludeDirs = [p.memory, p.board, p.nic, p.time, p.lib];
  const userIncludes = userIncludeDirs.flatMap((dir) => ["-I", dir]);
  const sharedIncludeDirs = [p.memory, p.board, p.lib];
  const sharedIncludes = sharedIncludeDirs.flatMap((dir) => ["-I", dir]);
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

  const proc = path.join(p.lib, "obr.proc.obr");
  const text = path.join(p.lib, "obr.text.obr");
  const base = path.join(p.lib, "obr.base.obr");

  make("kernel/init", [path.join(p.product, "System/Init/init.obr"), proc, text], path.join(p.root, "kernel/init"), userIncludeDirs, ["-pie", "-slot", "0"]);
  make("os/session", [path.join(p.product, "System/Session/session.obr"), proc, text], path.join(p.root, "os/session"), userIncludeDirs, ["-pie", "-slot", "0"]);
  make("os/display", [path.join(p.product, "System/Display/display.obr"), proc], path.join(p.root, "os/display"), userIncludeDirs, ["-pie", "-slot", "0"]);
  make("kernel/idle", [path.join(kernel, "Idle/idle.obr")], path.join(p.root, "kernel/idle"), userIncludeDirs, ["-pie", "-slot", "0"]);
  make("kernel/drv/pulse", [path.join(kernel, "Drv/pulse.obr")], path.join(p.root, "kernel/drv/pulse"), userIncludeDirs, ["-pie", "-slot", "0"]);

  const appRoot = path.join(p.product, "Resource/App");
  const guestLibs = ["obr.line.obr", "obr.path.obr", "obr.oct.obr"].map((name) => path.join(p.lib, name));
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
    if (appText.includes("import net")) appExtras.push(path.join(p.nic, "net.obr"), path.join(p.nic, "niclib.obr"));
    if (appText.includes("import obr.print")) appExtras.push(path.join(p.lib, "obr.print.obr"));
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
        [...appIncludes, p.memory, p.lib],
        [],
        { meta: { temporary: true, outputName: path.basename(full, ".obr") } },
      );
    });
  }

  const sharedLibs = [
    ["lib/obr.print", [path.join(p.lib, "obr.print.obr"), proc], sharedIncludeDirs],
    ["lib/obr.oct", [path.join(p.lib, "obr.oct.obr")], sharedIncludeDirs],
    ["lib/obr.path", [path.join(p.lib, "obr.path.obr")], sharedIncludeDirs],
    ["lib/obr.line", [path.join(p.lib, "obr.line.obr")], sharedIncludeDirs],
    ["lib/obr.io", [path.join(p.lib, "obr.io.obr"), path.join(p.lib, "obr.print.obr"), proc, path.join(p.lib, "obr.oct.obr"), text], sharedIncludeDirs],
    ["lib/nic", [path.join(p.nic, "niclib.obr")], [p.nic, p.memory, p.board]],
    ["lib/time", [path.join(p.time, "time.obr"), proc], [p.time, p.memory, p.board, p.lib]],
  ];
  for (const [id, sources, dirs] of sharedLibs) {
    make(id, sources, path.join(p.root, id), dirs, ["-shared", "-slot", "0"]);
  }

  const driverTargets = [
    ["nic-v1", path.join(p.nic, "niczo.obr"), path.join(p.root, "drivers/nic-v1.zo")],
    ["flat-v1", path.join(repoRoot, "Driver/Test/flatmark.obr"), path.join(p.root, "drivers/flat-v1.zo")],
    ["flatloop", path.join(repoRoot, "Driver/Test/flatloop.obr"), path.join(p.root, "drivers/flatloop.zo")],
    ["handover", path.join(repoRoot, "Driver/Test/handover.obr"), path.join(p.root, "drivers/handover.zo")],
    ["holdover", path.join(repoRoot, "Driver/Test/holdover.obr"), path.join(p.root, "drivers/holdover.zo")],
    ["inputdev", path.join(repoRoot, "Driver/Input/inputdev.obr"), path.join(p.root, "drivers/inputdev.zo")],
    ["kbd", path.join(repoRoot, "Driver/Input/kbd.obr"), path.join(p.root, "drivers/kbd.zo")],
    ["mouse", path.join(repoRoot, "Driver/Input/mouse.obr"), path.join(p.root, "drivers/mouse.zo")],
    ["gpu", path.join(repoRoot, "Driver/Gpu/gpu.obr"), path.join(p.root, "drivers/gpu.zo")],
    ["gpuflat", path.join(repoRoot, "Driver/Test/gpuflat.obr"), path.join(p.root, "drivers/gpuflat.zo")],
    ["flatwrite", path.join(repoRoot, "Driver/Test/flatwrite.obr"), path.join(p.root, "drivers/flatwrite.zo")],
  ];
  for (const name of ["plaina", "plainb", "plainc", "bad", "depbad", "capbad"]) {
    driverTargets.push([name, path.join(repoRoot, "Driver/Test", `${name}.obr`), path.join(p.root, "drivers", `${name}.zo`)]);
  }
  for (const [id, source, output, extra = {}] of driverTargets) {
    make(`drivers/${id}`, [source], output, userIncludeDirs, ["-pie", "-slot", "0", "-flat"], { meta: { chmod: 0o755, ...extra } });
  }

  const bin = path.join(p.product, "Resource/Bin");
  const arg = path.join(bin, "arg.obr");
  for (const name of fs.readdirSync(bin).filter((item) => item.endsWith(".obr") && item !== "arg.obr")) {
    const file = path.join(bin, name);
    const source = fs.readFileSync(file, "utf8");
    if (!source.includes("deRfun main")) continue;
    const extra = [];
    if (source.includes("import obr.text")) extra.push(text);
    if (source.includes("import obr.base")) extra.push(base);
    if (source.includes("import obr.fmt")) extra.push(path.join(p.lib, "obr.fmt.obr"), text);
    if (source.includes("import net")) extra.push(path.join(p.nic, "net.obr"), path.join(p.nic, "niclib.obr"));
    if (source.includes("import obr.print")) extra.push(path.join(p.lib, "obr.print.obr"));
    const binlib = path.join(bin, "lib", "binutil.obr");
    if (source.includes("import binutil") || source.includes("import terminfo") || source.includes("import sccslib") || source.includes("import nqslib")) extra.push(binlib);
    if (source.includes("import terminfo")) extra.push(path.join(bin, "lib", "terminfo.obr"));
    if (source.includes("import nqslib")) extra.push(path.join(bin, "lib", "nqslib.obr"));
    if (source.includes("import editlib")) extra.push(path.join(bin, "lib", "editlib.obr"));
    if (source.includes("import screen")) extra.push(path.join(bin, "lib", "screen.obr"));
    if (source.includes("import sccslib")) extra.push(path.join(bin, "lib", "sccslib.obr"));
    make(`bin/${name.slice(0, -4)}`, [file, arg, proc, ...new Set(extra)], path.join(p.root, "bin", name.slice(0, -4)), [...userIncludeDirs, bin, path.join(bin, "lib")], ["-pie", "-slot", "0"]);
  }

  return targets;
}

export function materializeTemporary(target) {
  if (!target.temporary) return target.output;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-app-"));
  return path.join(dir, target.outputName);
}
