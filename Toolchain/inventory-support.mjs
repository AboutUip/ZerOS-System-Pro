import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

export const repo = fileURLToPath(new URL("../", import.meta.url));
export const gate = "node Toolchain/gate.mjs";
export const read = (root, file) => fs.readFileSync(path.join(root, file), "utf8");
export const json = (root, file) => JSON.parse(read(root, file));
export const relative = (root, file) => path.relative(root, file).split(path.sep).join("/");
export const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

const excludedDirectory = /^(?:dev|node_modules|target|build|dist|\.git)$/i;
export function sourcePath(file) {
  return !file.split("/").some((part) => !part || part === "." || part === ".." || excludedDirectory.test(part))
    && !/^ZerOS-PRO\/Hardware\/Nas\/Root(?:\/|$)/.test(file)
    && !/[:\\]/.test(file);
}

export function files(root, dir, include) {
  const result = [];
  function walk(current) {
    for (const entry of fs.readdirSync(path.join(root, current), { withFileTypes: true })) {
      const file = `${current}/${entry.name}`;
      if (!sourcePath(file)) continue;
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile() && include(file)) result.push(file);
    }
  }
  walk(dir);
  return result.sort();
}

export function indexed(records, key, label) {
  const entries = new Map();
  for (const record of records) {
    const id = key(record);
    if (entries.has(id)) throw new Error(`duplicate ${label}: ${id}`);
    entries.set(id, record);
  }
  return entries;
}

export function requireKeys(actual, expected, label) {
  const missing = [...expected.keys()].filter((key) => !actual.has(key));
  const unexpected = [...actual.keys()].filter((key) => !expected.has(key));
  if (missing.length || unexpected.length) {
    throw new Error(`${label} mismatch: missing [${missing.join(", ")}]; unexpected [${unexpected.join(", ")}]`);
  }
}

export function validateSnapshot(inventory, expected) {
  const sections = new Set([...Object.keys(inventory), ...Object.keys(expected)]);
  const mismatches = [...sections].filter((section) => !isDeepStrictEqual(inventory[section], expected[section]));
  if (mismatches.length) throw new Error(`inventory differs from source: ${mismatches.join(", ")}`);
}

export const generatedFiles = (stem, inventory, render) => [
  [`Documents/Migration/${stem}.json`, `${JSON.stringify(inventory, null, 2)}\n`],
  [`Documents/Migration/${stem}.md`, render(inventory)],
];

export function checkGenerated(root, outputs) {
  const stale = outputs.filter(([file, text]) => !fs.existsSync(path.join(root, file)) || read(root, file) !== text);
  if (stale.length) throw new Error(stale.map(([file]) => `stale: ${file}`).join("\n"));
}

export function runInventoryCli(url, stem, build, render) {
  if (!process.argv[1] || path.resolve(process.argv[1]) !== fileURLToPath(url)) return;
  const args = process.argv.slice(2);
  const modes = args.filter((arg) => arg === "--write" || arg === "--check");
  const roots = args.filter((arg) => arg.startsWith("--root=") && arg.length > "--root=".length);
  if (modes.length !== 1 || roots.length > 1 || modes.length + roots.length !== args.length) {
    console.error(`usage: ${path.basename(fileURLToPath(url))} --write | --check [--root=<repo>]`);
    process.exitCode = 2;
    return;
  }
  const root = roots.length ? path.resolve(roots[0].slice("--root=".length)) : repo;
  try {
    const inventory = build(root);
    const outputs = generatedFiles(stem, inventory, render);
    if (modes[0] === "--write") {
      for (const [file, text] of outputs) fs.writeFileSync(path.join(root, file), text, "utf8");
    } else {
      checkGenerated(root, outputs);
    }
    console.log(`[${path.basename(fileURLToPath(url), ".mjs")}] ${modes[0] === "--write" ? "wrote" : "up to date"}: ${JSON.stringify(inventory.summary)}`);
  } catch (error) {
    console.error(`${path.basename(fileURLToPath(url))}: ${error.message}`);
    process.exitCode = 1;
  }
}
