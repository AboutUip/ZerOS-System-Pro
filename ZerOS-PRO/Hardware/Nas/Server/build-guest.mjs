/** Build the NAS guest root from the ZCP3/ZBIN target plan. */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isCliMain } from "../../../../Toolchain/Build/CliMain.mjs";
import { guestTargets, kernelTarget, paths, takeGuestRoot } from "../../../../Toolchain/Build/Plan.mjs";
import { resolveJobs } from "../../../../Toolchain/Build/Pool.mjs";
import { hashFile } from "../../../../Toolchain/Build/Cache.mjs";
import { buildGuestImages, resolveZbinCacheDir, resolveZbinCacheMaxBytes } from "../../../../Toolchain/Build/ZbinSupport.mjs";

const repo = fileURLToPath(new URL("../../../../", import.meta.url));

function parseOptions(argv, entry, repoRoot) {
  const args = [...argv];
  const options = { root: takeGuestRoot(args), jobs: "auto", selected: [] };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    switch (arg) {
      case "--full": options.full = true; break;
      case "--incremental": options.incremental = true; break;
      case "--serial": options.serial = true; break;
      case "--force": options.force = true; break;
      case "--verify": options.verify = true; break;
      case "--debug": options.debug = true; break;
      case "--debug-maps": options.debugMaps = true; break;
      case "--check": options.check = true; break;
      case "--dry-run": options.dryRun = true; break;
      case "--verbose": options.verbose = true; break;
      case "--help":
      case "-h": options.help = true; break;
      case "--jobs":
      case "--cache-dir":
      case "--cache-max-bytes": {
        const value = args[++index];
        if (!value || value.startsWith("--")) throw new Error(`${arg} requires a value`);
        if (arg === "--jobs") options.jobs = value;
        if (arg === "--cache-dir") options.cacheDir = value;
        if (arg === "--cache-max-bytes") options.cacheMaxBytes = value;
        break;
      }
      default:
        if (arg.startsWith("-") || entry === "build-kernel") throw new Error(`unknown argument ${arg}`);
        options.selected.push(arg);
    }
  }
  if (options.full && options.incremental) throw new Error("--full and --incremental are mutually exclusive");
  options.jobs = resolveJobs(options.jobs);
  if (options.serial) options.jobs = 1;
  options.incremental = !options.full && (options.incremental || entry === "build-kernel");
  options.cacheDir = resolveZbinCacheDir(repoRoot, options);
  options.cacheMaxBytes = resolveZbinCacheMaxBytes(options.cacheMaxBytes);
  return options;
}

function selectTargets(plan, selected, root) {
  const byName = new Map(plan.map((target) => [target.id, target]));
  for (const target of plan.filter((target) => target.kind === 2)) {
    byName.set(`lib/${path.basename(target.output)}`, target);
  }
  for (const target of plan) {
    for (const alias of target.aliases ?? []) {
      const id = path.relative(root, alias).split(path.sep).join("/");
      if (byName.has(id)) throw new Error(`application alias collides with another target: ${id}`);
      byName.set(id, target);
    }
  }
  return [...new Set(selected.map((id) => {
    const target = byName.get(id);
    if (!target) throw new Error(`unknown target ${id}`);
    return target;
  }))];
}

export async function runBuildCli(entry, args = process.argv.slice(2), { repoRoot = repo } = {}) {
  try {
    const options = parseOptions(args, entry, repoRoot);
    if (options.help) {
      console.log(`${entry}: [--root ABS] [--full|--incremental] [--jobs N|auto|--serial] [--debug|--debug-maps] [--verify] [--check] [--dry-run] [--cache-dir DIR] [--cache-max-bytes N] [--force] [--verbose]${entry === "build-kernel" ? "" : " [target ...]"}`);
      return;
    }
    const retiredPlan = entry === "build-kernel" ? "ZEROS_ZBIN_KERNEL_PLAN" : "ZEROS_ZBIN_GUEST_PLAN";
    if (process.env[retiredPlan]?.trim()) {
      throw new Error(`${retiredPlan} is retired; use --root for an isolated product build`);
    }
    const p = paths(repoRoot, options);
    let plan = entry === "build-kernel" ? [kernelTarget(repoRoot, options)] : guestTargets(repoRoot, options);
    if (entry === "interactive") plan = plan.filter((target) => /^(os|app|bin|lib)\//u.test(target.id));
    const selected = options.selected.length ? selectTargets(plan, options.selected, p.root) : plan;
    const targets = options.debug ? selected.map((target) => target.debug ? target : {
      ...target, debug: true, flags: [...target.flags, "-debug"],
    }) : selected;
    const mode = options.incremental ? "zbin-cache" : "zbin-full";
    if (options.dryRun) {
      console.log(`mode=${mode} jobs=${options.jobs} targets=${targets.length}`);
      for (const target of targets) {
        const aliases = target.aliases?.length ? ` aliases=${target.aliases.join(",")}` : "";
        console.log(`zbin: ${target.id} -> ${target.output || target.outputName} sources=${target.sources.length} kind=${target.kind}${aliases}`);
      }
      return;
    }
    const started = Date.now();
    const complete = entry === "build-guest" && options.selected.length === 0;
    const { validateBuildImages } = await import("./provision-images.mjs");
    const installedLibraries = new Map();
    const stats = await buildGuestImages({
      ...options,
      repoRoot,
      root: p.root,
      targets,
      driverTargets: plan.filter((target) => target.kind === 3),
      validate: (stage) => {
        validateBuildImages(stage, p.root, { complete });
        if (options.check) return;
        for (const target of targets) {
          if (target.kind !== 2 || !target.output) continue;
          const name = path.basename(target.output);
          installedLibraries.set(name, hashFile(path.join(stage, 'lib', name)));
        }
      },
      onFailure: (target, error) => console.error(`${target.id}: ${error.message}`),
    });
    if (!options.check && entry !== "build-kernel") {
      const provision = await import("./provision.mjs");
      provision.repairInstalledLibraryModes(p.root, installedLibraries);
      if (complete) {
        const summary = provision.provisionGuestRoot(p.root);
        console.log(`provision images ok checked=${summary.checked} formats=${JSON.stringify(summary.formats)}`);
      } else {
        if (targets.some((target) => target.id === "os/sh")) {
          provision.copyFonts(p.root);
          provision.seedProfile(p.root);
        }
      }
    }
    const cache = options.incremental ? ` hits=${stats.hits} misses=${stats.misses} corrupt=${stats.corrupt}` : "";
    console.log(`${entry} ok mode=${mode} targets=${targets.length}${cache} jobs=${options.jobs} ms=${Date.now() - started}${options.check ? " check" : ""}`);
  } catch (error) {
    console.error(`${entry}: ${error.failures ? `${error.failures.length} build tasks failed` : error.message}`);
    process.exitCode = 1;
  }
}

if (isCliMain(import.meta)) {
  await runBuildCli("build-guest");
}
