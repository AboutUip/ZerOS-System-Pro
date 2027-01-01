import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
const idPattern = /^[a-z0-9][a-z0-9:_-]*$/;

function requireScript(cwd, script) {
  if (typeof script !== "string" || !/^[-./\w]+\.(?:mjs|cjs|js)$/.test(script) || path.isAbsolute(script)) {
    throw new Error(`Invalid Node script: ${JSON.stringify(script)}`);
  }
  const relative = path.relative(path.dirname(cwd), path.resolve(cwd, script));
  if (relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || relative === "..") {
    throw new Error(`Script is outside the repository: ${script}`);
  }
  if (!fs.statSync(path.resolve(cwd, script), { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Missing Node script: ${path.resolve(cwd, script)}`);
  }
  return relative.split(path.sep).join("/");
}

// Only inspect the file operands of the retained NAS script. npm still owns
// its execution, including the original node --test invocation and flags.
function npmScriptFiles(cwd, name, scripts) {
  const command = scripts?.[name];
  if (typeof command !== "string" || !command.trim()) throw new Error(`Missing npm script: ${name}`);
  return command.split(/\s+&&\s+/).flatMap((part) => {
    const [node, first, ...rest] = part.trim().split(/\s+/);
    if (node !== "node" || !first) throw new Error(`Cannot validate npm ${name} command: ${part}`);
    const files = first === "--test" ? rest.filter((arg) => !arg.startsWith("-")) : [first];
    if (!files.length) throw new Error(`No test files in npm ${name} command: ${part}`);
    return files.map((file) => requireScript(cwd, file));
  });
}

export function loadTestPlan(repoRoot = repo) {
  const cwd = path.join(repoRoot, "Toolchain");
  const readJson = (file) => JSON.parse(fs.readFileSync(path.join(cwd, file), "utf8"));
  const plan = readJson("test-plan.json");
  const { scripts } = readJson("package.json");
  if (scripts?.test !== "node ./test-runner.mjs") throw new Error("npm test must invoke test-runner.mjs");
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) throw new Error("Expected a grouped test plan");
  const ids = new Set();
  const steps = [];
  for (const [group, entries] of Object.entries(plan)) {
    if (!idPattern.test(group) || !Array.isArray(entries) || !entries.length) throw new Error(`Invalid group: ${group}`);
    for (const entry of entries) {
      const npm = entry?.npm;
      let id;
      let args;
      let files;
      if (npm === "nas:test" && Object.keys(entry).length === 1) {
        id = npm;
        args = ["run", npm];
        files = npmScriptFiles(cwd, npm, scripts);
      } else {
        args = Array.isArray(entry) ? entry : [entry];
        const [script, ...flags] = args;
        if (flags.some((flag) => typeof flag !== "string" || flag.includes("\0"))) throw new Error(`Invalid argv for ${script}`);
        files = [requireScript(cwd, script)];
        id = path.basename(script).replace(/(?:\.test)?\.(?:mjs|cjs|js)$/, "").toLowerCase();
        if (flags.includes("--check")) id += "-check";
      }
      if (!idPattern.test(id) || ids.has(id)) throw new Error(`Invalid or duplicate test ID: ${id}`);
      ids.add(id);
      steps.push({ id, group, cwd, args, npm, files });
    }
  }
  if (steps.at(-1)?.npm !== "nas:test") throw new Error("nas:test must be the last plan entry");
  return steps;
}

function npmCli() {
  const bin = path.dirname(process.execPath);
  const roots = [bin, ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean)];
  const candidates = [process.env.npm_execpath, path.resolve(bin, "../lib/node_modules/npm/bin/npm-cli.js")];
  for (const root of roots) {
    candidates.push(path.join(root, "node_modules/npm/bin/npm-cli.js"));
    const shim = path.join(root, "npm");
    if (fs.existsSync(shim)) candidates.push(fs.realpathSync(shim));
  }
  const cli = candidates.find((candidate) => candidate && /\.(?:mjs|cjs|js)$/.test(candidate) && fs.statSync(candidate, { throwIfNoEntry: false })?.isFile());
  if (!cli) throw new Error("npm CLI not found; invoke this plan with npm test");
  return cli;
}

function runStep(step) {
  try {
    const args = step.npm ? [npmCli(), ...step.args] : step.args;
    return spawnSync(process.execPath, args, { cwd: step.cwd, stdio: "inherit", windowsHide: true });
  } catch (error) {
    return { status: null, error };
  }
}

function main() {
  const { values } = parseArgs({ options: {
    help: { type: "boolean" }, list: { type: "boolean" }, check: { type: "boolean" },
    group: { type: "string", multiple: true }, only: { type: "string", multiple: true },
    "keep-going": { type: "boolean" },
  } });
  if (values.help) {
    console.log("Usage: node Toolchain/test-runner.mjs [--list | --check] [--group NAME] [--only ID] [--keep-going]\nGroups and IDs may be repeated; selections are combined in plan order.");
    return 0;
  }
  const steps = loadTestPlan();
  const groups = values.group ?? [];
  const ids = values.only ?? [];
  for (const group of groups) if (!steps.some((step) => step.group === group)) throw new Error(`Unknown group: ${group}`);
  for (const id of ids) if (!steps.some((step) => step.id === id)) throw new Error(`Unknown test: ${id}`);
  const isSubset = groups.length + ids.length > 0;
  const selected = isSubset ? steps.filter((step) => groups.includes(step.group) || ids.includes(step.id)) : steps;
  if (values.list) {
    for (const step of selected) {
      console.log(`${step.group}\t${step.id}\t${step.npm ? "npm" : "node"} ${step.args.map((arg) => JSON.stringify(arg)).join(" ")}`);
    }
  }
  if (values.list || values.check) {
    console.log(`Plan validated: ${selected.length}/${steps.length} listed; no suites executed`);
    return 0;
  }

  let passed = 0;
  let failed = 0;
  for (const [index, step] of selected.entries()) {
    console.log(`\n[${index + 1}/${selected.length}] ${step.group}/${step.id}`);
    const result = runStep(step);
    const detail = result.error?.message ?? (result.signal ? `signal ${result.signal}` : `exit ${result.status}`);
    console.log(`${step.id}: ${detail}`);
    if (result.status === 0) passed++;
    else {
      failed++;
      if (!values["keep-going"]) break;
    }
  }
  console.log(`${isSubset ? "Selected subset" : "Full plan"}: ${passed} passed, ${failed} failed, ${selected.length - passed - failed} not run; ${selected.length}/${steps.length} selected`);
  return failed ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(`test-runner: ${error.message}`);
    process.exitCode = 2;
  }
}
