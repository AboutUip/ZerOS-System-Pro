#!/usr/bin/env node
/**
 * Worker-core machine profile resolver/emitter.
 *
 * Resolves a profile from ZEROS-PRO/Hardware/Machine/MachineProfiles.json on
 * top of the live 16-core MachineSpec.json (same merge semantics as
 * Toolchain/capacity-profile.test.mjs), validates the fixed boot role map,
 * derives the spawnable worker cores 4..N-1, and produces the profile-specific
 * config inputs (MachineSpec.json, MachineSpec.cores.json,
 * BringupSpec.cores.json, plus the unchanged legacy BringupSpec.json) and
 * deterministic provenance hashes.
 *
 * This file never mutates the live source root through the CLI: --emit without
 * a destination prints JSON, while --emit with --out-root/--root writes into an
 * explicit target (normally an isolated checkout) and refuses the live source
 * root unless --allow-live-root is passed.
 *
 * Usage:
 *   node Toolchain/machine-profile.mjs --list
 *   node Toolchain/machine-profile.mjs --emit=8c-4w
 *   node Toolchain/machine-profile.mjs --emit=8c-4w --out-root=<clone-root>
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { derive } from "./gen-machine-layout.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = path.resolve(here, "..");
export const PROFILE_DOC_SCHEMA = "zeros.machine.profiles/1";
export const EMIT_SCHEMA = "zeros.machine.profile-emit/1";
export const LIST_SCHEMA = "zeros.machine.profile-list/1";
export const PROVENANCE_SCHEMA = "zeros.machine.profile-provenance/1";
export const SCALING_PROFILE_LABELS = Object.freeze({
  "1": "5c-1w",
  "4": "8c-4w",
  "7": "11c-7w",
  "16": "16c-8gib",
});
export const PROFILE_LABEL_BY_NAME = Object.freeze({
  "5c-1w": "1",
  "8c-4w": "4",
  "11c-7w": "7",
  "16c-8gib": "16",
});
export const ROLE_MODEL = Object.freeze({
  residentCore: 2,
  sandboxCore: 1,
  loaderCore: 3,
  minCoreCount: 5,
  firstUserCore: 3,
  firstWorkerCore: 4,
});

const PROFILE_REL = "ZEROS-PRO/Hardware/Machine/MachineProfiles.json";
const SPEC_REL = "ZEROS-PRO/Hardware/Machine/MachineSpec.json";
const BRINGUP_REL = "ZEROS-PRO/Hardware/Machine/BringupSpec.json";
const CORES_SPEC_REL = "ZEROS-PRO/Hardware/Machine/MachineSpec.cores.json";
const CORES_BRINGUP_REL = "ZEROS-PRO/Hardware/Machine/BringupSpec.cores.json";
const PROVENANCE_FILE = "profile-provenance.json";

function fail(message) {
  throw new Error(`[machine-profile] ${message}`);
}

function readJson(file, label) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    fail(`${label} read failed (${file}): ${error instanceof Error ? error.message : String(error)}`);
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    fail(`${label} parse failed (${file}): ${error instanceof Error ? error.message : String(error)}`);
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail(`${label} must be a JSON object (${file})`);
  }
  return value;
}

function sha256Text(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

export function shortHash(value) {
  return sha256Text(JSON.stringify(value)).slice(0, 16);
}

export function fullHash(value) {
  return sha256Text(JSON.stringify(value));
}

function jsonText(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function range(start, endExclusive) {
  const out = [];
  for (let value = start; value < endExclusive; value += 1) out.push(value);
  return out;
}

export function applyProfileOverrides(baseSpec, profile) {
  const spec = structuredClone(baseSpec);
  const overrides = structuredClone(profile?.overrides ?? {});
  if (overrides.ram !== undefined) {
    spec.ram = { ...spec.ram, ...overrides.ram };
    delete overrides.ram;
  }
  Object.assign(spec, overrides);
  return spec;
}

function readSources(repoRoot) {
  const root = path.resolve(repoRoot ?? DEFAULT_REPO_ROOT);
  const profileDoc = readJson(path.join(root, PROFILE_REL), "MachineProfiles.json");
  if (profileDoc.schema !== PROFILE_DOC_SCHEMA) {
    fail(`MachineProfiles.json schema must be ${PROFILE_DOC_SCHEMA}, got ${String(profileDoc.schema)}`);
  }
  if (!Array.isArray(profileDoc.profiles) || profileDoc.profiles.length === 0) {
    fail("MachineProfiles.json profiles must be a non-empty array");
  }
  const baseSpec = readJson(path.join(root, SPEC_REL), "MachineSpec.json");
  const bringupSpec = readJson(path.join(root, BRINGUP_REL), "BringupSpec.json");
  const coresSpec = readJson(path.join(root, CORES_SPEC_REL), "MachineSpec.cores.json");
  const coresBringup = readJson(path.join(root, CORES_BRINGUP_REL), "BringupSpec.cores.json");
  if (coresSpec.schema !== "zeros.machine.cores-profile/1") {
    fail(`MachineSpec.cores.json schema must be zeros.machine.cores-profile/1, got ${String(coresSpec.schema)}`);
  }
  if (coresBringup.schema !== "zeros.bringup.cores/1") {
    fail(`BringupSpec.cores.json schema must be zeros.bringup.cores/1, got ${String(coresBringup.schema)}`);
  }
  return { root, profileDoc, baseSpec, bringupSpec, coresSpec, coresBringup };
}

/**
 * Validate the worker-core role map required by the line-107 scaling profiles.
 * Returns the derived workerCores 4..N-1 together with the layout when valid.
 */
export function validateProfileSpec(spec) {
  const reasons = [];
  if (spec === null || typeof spec !== "object" || Array.isArray(spec)) {
    return {
      ok: false,
      reasons: ["spec must be an object"],
      coreCount: null,
      userCores: [],
      workerCores: [],
      layout: null,
      ramBytes: null,
    };
  }
  const coreCount = spec.coreCount;
  if (!Number.isSafeInteger(coreCount) || coreCount < ROLE_MODEL.minCoreCount) {
    reasons.push(`coreCount must be an integer >= ${String(ROLE_MODEL.minCoreCount)}, got ${String(coreCount)}`);
  }
  if (spec.residentCore !== ROLE_MODEL.residentCore) {
    reasons.push(`residentCore must be ${String(ROLE_MODEL.residentCore)}, got ${String(spec.residentCore)}`);
  }
  if (spec.sandboxCore !== ROLE_MODEL.sandboxCore) {
    reasons.push(`sandboxCore must be ${String(ROLE_MODEL.sandboxCore)}, got ${String(spec.sandboxCore)}`);
  }
  if (spec.loaderCore !== ROLE_MODEL.loaderCore) {
    reasons.push(`loaderCore must be ${String(ROLE_MODEL.loaderCore)}, got ${String(spec.loaderCore)}`);
  }
  const userCores = Array.isArray(spec.userCores) ? [...spec.userCores] : [];
  if (!Array.isArray(spec.userCores)) {
    reasons.push("userCores must be an array");
  } else if (Number.isSafeInteger(coreCount) && coreCount >= ROLE_MODEL.minCoreCount) {
    const expected = range(ROLE_MODEL.firstUserCore, coreCount);
    const same = userCores.length === expected.length && userCores.every((core, index) => core === expected[index]);
    if (!same) {
      reasons.push(`userCores must be exactly ${JSON.stringify(expected)}, got ${JSON.stringify(spec.userCores)}`);
    }
  }
  const workerCores = Number.isSafeInteger(coreCount) && coreCount >= ROLE_MODEL.minCoreCount
    ? range(ROLE_MODEL.firstWorkerCore, coreCount)
    : [];
  let layout = null;
  let ramBytes = null;
  try {
    layout = derive(spec);
    ramBytes = layout.ramBytes;
  } catch (error) {
    reasons.push(`layout derive failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (layout !== null) {
    const derivedUsers = layout.userCores;
    const expected = Array.isArray(spec.userCores) ? spec.userCores : [];
    if (derivedUsers.length !== expected.length || derivedUsers.some((core, index) => core !== expected[index])) {
      reasons.push(`derived userCores ${JSON.stringify(derivedUsers)} disagree with spec ${JSON.stringify(expected)}`);
    }
    if (workerCores.some((core) => !derivedUsers.includes(core))) {
      reasons.push("derived workerCores must be a subset of layout.userCores");
    }
  }
  return {
    ok: reasons.length === 0,
    reasons,
    coreCount,
    residentCore: spec.residentCore,
    sandboxCore: spec.sandboxCore,
    loaderCore: spec.loaderCore,
    userCores,
    workerCores,
    layout,
    ramBytes,
  };
}

function buildCoreConfigs(profileName, spec, templates) {
  const coreCount = spec.coreCount;
  const coresSpec = {
    schema: templates.coresSpec.schema,
    addressBits: spec.addressBits ?? templates.coresSpec.addressBits,
    coreCount,
    residentCore: spec.residentCore,
    sandboxCore: spec.sandboxCore,
    sandboxMode: "off",
    loaderCore: spec.loaderCore,
    userCores: [...spec.userCores],
    dataFloorBits: templates.coresSpec.dataFloorBits,
    slotBits: templates.coresSpec.slotBits,
  };
  if (coresSpec.addressBits !== spec.addressBits) {
    fail(`profile ${profileName}: addressBits mismatch with core layout template`);
  }
  if (coresSpec.dataFloorBits !== spec.dataFloorBits || coresSpec.slotBits !== spec.slotBits) {
    fail(`profile ${profileName}: dataFloorBits/slotBits mismatch with core layout template`);
  }
  const template = structuredClone(templates.coresBringup);
  const apBoot = template.apBoot;
  if (apBoot === null || typeof apBoot !== "object" || Array.isArray(apBoot)) {
    fail("BringupSpec.cores.json apBoot must be an object");
  }
  const coresBringup = {
    schema: template.schema,
    tvbr: {
      ...template.tvbr,
      cores: range(0, coreCount),
    },
    apBoot: {
      probeCores: range(1, coreCount),
      record: {
        ...apBoot.record,
        maxAps: coreCount - 1,
      },
      kcpu: {
        ...apBoot.kcpu,
        maxAps: coreCount - 1,
      },
      startupWindow: structuredClone(apBoot.startupWindow),
      userWindow: structuredClone(apBoot.userWindow),
      deadlineMs: apBoot.deadlineMs,
    },
  };
  return { coresSpec, coresBringup };
}

function makeProvenance(resolved) {
  const hashes = {
    machineSpecHash: shortHash(resolved.spec),
    machineSpecSha256: fullHash(resolved.spec),
    bringupSpecHash: shortHash(resolved.bringupSpec),
    bringupSpecSha256: fullHash(resolved.bringupSpec),
    coresSpecHash: shortHash(resolved.coresSpec),
    coresSpecSha256: fullHash(resolved.coresSpec),
    coresBringupHash: shortHash(resolved.coresBringup),
    coresBringupSha256: fullHash(resolved.coresBringup),
    layoutHash: shortHash(resolved.layout),
    layoutSha256: fullHash(resolved.layout),
  };
  return {
    schema: PROVENANCE_SCHEMA,
    profileName: resolved.name,
    coreCount: resolved.coreCount,
    residentCore: resolved.residentCore,
    sandboxCore: resolved.sandboxCore,
    loaderCore: resolved.loaderCore,
    userCores: [...resolved.userCores],
    workerCores: [...resolved.workerCores],
    ramBytes: resolved.ramBytes,
    specHash: hashes.machineSpecHash,
    layoutHash: hashes.layoutHash,
    hashes,
  };
}

export function resolveProfile(profileName, options = {}) {
  if (typeof profileName !== "string" || profileName.trim().length === 0) {
    fail("profile name must be a non-empty string");
  }
  const repoRoot = path.resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const sources = readSources(repoRoot);
  const wanted = profileName.trim();
  const labelProfile = SCALING_PROFILE_LABELS[wanted];
  const name = labelProfile ?? wanted;
  const profile = sources.profileDoc.profiles.find((item) => item?.name === name);
  if (profile === undefined) {
    const available = sources.profileDoc.profiles.map((item) => item?.name).filter((item) => typeof item === "string");
    fail(`unknown profile ${JSON.stringify(profileName)}; available: ${available.join(", ")}`);
  }
  const spec = applyProfileOverrides(sources.baseSpec, profile);
  const validation = validateProfileSpec(spec);
  if (!validation.ok) {
    fail(`profile ${name} is not a valid worker-core profile: ${validation.reasons.join("; ")}`);
  }
  const { coresSpec, coresBringup } = buildCoreConfigs(name, spec, sources);
  const resolved = {
    name,
    description: typeof profile.description === "string" ? profile.description : "",
    label: PROFILE_LABEL_BY_NAME[name] ?? null,
    repoRoot,
    spec,
    bringupSpec: structuredClone(sources.bringupSpec),
    coresSpec,
    coresBringup,
    layout: validation.layout,
    validation,
    coreCount: spec.coreCount,
    residentCore: spec.residentCore,
    sandboxCore: spec.sandboxCore,
    loaderCore: spec.loaderCore,
    userCores: [...spec.userCores],
    workerCores: [...validation.workerCores],
    ramBytes: validation.ramBytes,
  };
  resolved.provenance = makeProvenance(resolved);
  return resolved;
}

export function listProfiles(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? options.root ?? DEFAULT_REPO_ROOT);
  const sources = readSources(repoRoot);
  const entries = sources.profileDoc.profiles.map((profile) => {
    const name = typeof profile?.name === "string" ? profile.name : "";
    const spec = applyProfileOverrides(sources.baseSpec, profile);
    let validation;
    try {
      validation = validateProfileSpec(spec);
    } catch (error) {
      validation = {
        ok: false,
        reasons: [error instanceof Error ? error.message : String(error)],
        coreCount: spec.coreCount,
        userCores: Array.isArray(spec.userCores) ? spec.userCores : [],
        workerCores: [],
        ramBytes: null,
      };
    }
    return {
      name,
      description: typeof profile?.description === "string" ? profile.description : "",
      scalingLabel: PROFILE_LABEL_BY_NAME[name] ?? null,
      coreCount: spec.coreCount ?? null,
      residentCore: spec.residentCore ?? null,
      sandboxCore: spec.sandboxCore ?? null,
      loaderCore: spec.loaderCore ?? null,
      userCores: Array.isArray(spec.userCores) ? [...spec.userCores] : [],
      workerCores: [...validation.workerCores],
      ramBytes: validation.ramBytes,
      validWorkerProfile: validation.ok,
      reasons: validation.reasons,
    };
  });
  return {
    schema: LIST_SCHEMA,
    source: path.relative(repoRoot, path.join(repoRoot, PROFILE_REL)).split(path.sep).join("/"),
    scalingLabels: { ...SCALING_PROFILE_LABELS },
    profiles: entries,
  };
}

function emitBundle(resolved) {
  return {
    schema: EMIT_SCHEMA,
    profile: {
      name: resolved.name,
      description: resolved.description,
      label: resolved.label,
      coreCount: resolved.coreCount,
      residentCore: resolved.residentCore,
      sandboxCore: resolved.sandboxCore,
      loaderCore: resolved.loaderCore,
      userCores: [...resolved.userCores],
      workerCores: [...resolved.workerCores],
      ramBytes: resolved.ramBytes,
    },
    configs: {
      "MachineSpec.json": resolved.spec,
      "BringupSpec.json": resolved.bringupSpec,
      "MachineSpec.cores.json": resolved.coresSpec,
      "BringupSpec.cores.json": resolved.coresBringup,
    },
    provenance: resolved.provenance,
  };
}

export function emitProfile(profileName, options = {}) {
  const resolved = resolveProfile(profileName, { repoRoot: options.repoRoot });
  return emitBundle(resolved);
}

export function writeProfileToRoot(profileName, targetRoot, options = {}) {
  if (typeof targetRoot !== "string" || targetRoot.trim().length === 0) {
    fail("target root is required for writing profile configs");
  }
  const repoRoot = path.resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const root = path.resolve(targetRoot);
  if (!options.allowLiveRoot && root === repoRoot) {
    fail(`refusing to overwrite live source root ${root}; pass an isolated clone via --out-root/--root (or --allow-live-root explicitly)`);
  }
  const resolved = resolveProfile(profileName, { repoRoot });
  const bundle = emitBundle(resolved);
  const machineDir = path.join(root, "ZEROS-PRO", "Hardware", "Machine");
  fs.mkdirSync(machineDir, { recursive: true });
  const files = [];
  const writeOne = (fileName, value) => {
    const text = jsonText(value);
    const full = path.join(machineDir, fileName);
    fs.writeFileSync(full, text, "utf8");
    files.push({
      path: path.relative(root, full).split(path.sep).join("/"),
      bytes: Buffer.byteLength(text, "utf8"),
      sha256: sha256Text(text),
    });
  };
  for (const fileName of ["MachineSpec.json", "BringupSpec.json", "MachineSpec.cores.json", "BringupSpec.cores.json"]) {
    writeOne(fileName, bundle.configs[fileName]);
  }
  writeOne(PROVENANCE_FILE, resolved.provenance);
  return {
    ...bundle,
    written: {
      root,
      machineDir: path.relative(root, machineDir).split(path.sep).join("/"),
      files,
    },
  };
}

export function usage() {
  return [
    "Machine profile resolver/emitter",
    "Usage: node Toolchain/machine-profile.mjs --list [--repo=<dir>]",
    "       node Toolchain/machine-profile.mjs --emit=<profile> [--out-root=<dir>]",
    "",
    "Options:",
    "  --list                  Print profiles and validation status as JSON (no writes)",
    "  --emit=<profile>        Emit profile configs/provenance as JSON when no destination is given",
    "  --out-root=<dir>        With --emit, write configs into <dir>/ZEROS-PRO/Hardware/Machine",
    "  --root=<dir>            Alias for --out-root with --emit; source repo with --list",
    "  --repo=<dir>            Source repo for MachineProfiles.json/MachineSpec.json templates",
    "  --allow-live-root       Explicitly allow writing configs into the live source root (not for tests)",
    "  --help, -h              Show this help",
    "",
    "Scaling labels: 1=5c-1w, 4=8c-4w, 7=11c-7w, 16=16c-8gib.",
  ].join("\n");
}

function parseArgs(argv) {
  const options = {
    list: false,
    emit: null,
    outRoot: null,
    repoRoot: null,
    allowLiveRoot: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    if (arg === "--list") {
      options.list = true;
      continue;
    }
    if (arg === "--allow-live-root") {
      options.allowLiveRoot = true;
      continue;
    }
    const equal = arg.indexOf("=");
    const flag = equal >= 0 ? arg.slice(0, equal) : arg;
    const takeValue = () => {
      const value = equal >= 0 ? arg.slice(equal + 1) : argv[++index];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`${flag} requires a value`);
      }
      return value;
    };
    if (flag === "--emit") options.emit = takeValue();
    else if (flag === "--out-root" || flag === "--root") options.outRoot = path.resolve(takeValue());
    else if (flag === "--repo") options.repoRoot = path.resolve(takeValue());
    else throw new Error(`unknown argument ${JSON.stringify(arg)}`);
  }
  return options;
}

function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  }
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  try {
    if (options.list) {
      const listed = listProfiles({ repoRoot: options.repoRoot, root: options.outRoot });
      process.stdout.write(`${JSON.stringify(listed, null, 2)}\n`);
      return;
    }
    if (options.emit !== null) {
      if (options.outRoot !== null) {
        const written = writeProfileToRoot(options.emit, options.outRoot, {
          repoRoot: options.repoRoot,
          allowLiveRoot: options.allowLiveRoot,
        });
        process.stdout.write(`${JSON.stringify(written, null, 2)}\n`);
      } else {
        const emitted = emitProfile(options.emit, { repoRoot: options.repoRoot });
        process.stdout.write(`${JSON.stringify(emitted, null, 2)}\n`);
      }
      return;
    }
    process.stderr.write(`${usage()}\n`);
    process.exitCode = 2;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
