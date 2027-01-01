/** Reproducible inputs for current ZCP3/ZBIN/ZKABI2 measurements. */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { isolatedGuestRoot, prepareEvidenceDirectory, requireBuiltGuest } from "./i1-guest-root.mjs";
import { probePort, probePorts } from "./i1-vite.mjs";
import { firmwareTargets, resolveObrc } from "./Build/Plan.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const sourceInputs = ["Toolchain/vite.config.ts", "Toolchain/Build", "Toolchain/package.json", "Toolchain/package-lock.json",
  "ZerOS-PRO/Hardware/Display", "ZerOS-PRO/Hardware/Diagnostics", "ZerOS-PRO/Hardware/Input",
  "ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs", "ZerOS-PRO/Hardware/Nas/Server/provision-images.mjs",
  "ZerOS-PRO/Hardware/Machine", "ZerOS-PRO/Hardware/Cpu", "ZerOS-PRO/Boot", "ZerOS-PRO/Kernel",
  "ZerOS-PRO/Resource/App/term", "ZerOS-PRO/Resource/App/sh", "Driver/Gpu", "Driver/Nic", "Compiler/ObrCompiler/lib"];
const guestInputs = ["kernel", "os", "bin", "app", "lib", "drivers", "font", "usr/share/zoneinfo",
  "boot/display", "boot/debug", "etc/init.conf", "etc/shrc"];

async function fingerprint(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile()) throw new Error(`Not a regular measurement input: ${file}`);
  const hash = crypto.createHash("sha256");
  for await (const block of fs.createReadStream(file)) hash.update(block);
  return { bytes: stat.size, sha256: hash.digest("hex") };
}

export async function collectFingerprints(root, inputs) {
  const files = [];
  function visit(relative) {
    const file = path.join(root, relative);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) { files.push({ path: relative, missing: true }); return; }
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(file).sort()) visit(`${relative}/${name}`);
    } else if (stat.isFile()) files.push({ path: relative });
    else throw new Error(`Non-regular input under measurement root: ${file}`);
  }
  for (const input of inputs) visit(input);
  for (const file of files) if (!file.missing) Object.assign(file, await fingerprint(path.join(root, file.path)));
  return files;
}

async function main() {
  const { values } = parseArgs({ options: {
    out: { type: "string" }, root: { type: "string" }, chrome: { type: "string" }, "nic-bin": { type: "string" },
    firmware: { type: "string" },
  } });
  if (!values.out) throw new Error("Usage: node Toolchain/a0-manifest.mjs --out=<empty-dir> [--root=<source>] [--chrome=<exe>] [--nic-bin=<exe>]");
  const source = path.resolve(values.root ?? repo);
  const guest = isolatedGuestRoot(source);
  const images = await requireBuiltGuest(source, guest);
  const compiler = resolveObrc(source);
  const binaries = { compiler, chrome: values.chrome, nic: values["nic-bin"] };
  const tools = Object.fromEntries(await Promise.all(Object.entries(binaries).map(async ([name, file]) => [name,
    file ? { path: path.resolve(file), ...await fingerprint(path.resolve(file)) } : null])));
  for (const name of ["vite", "esbuild", "typescript"]) {
    const file = path.join(source, "Toolchain/node_modules", name, "package.json");
    tools[name] = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).version : null;
  }
  const probes = fs.readdirSync(path.join(source, "Toolchain")).filter(name => /^i1-.*\.mjs$/.test(name)).sort();
  const files = await collectFingerprints(source, [...sourceInputs, ...probes.map(name => `Toolchain/${name}`), "Toolchain/a0-manifest.mjs"]);
  const volume = await collectFingerprints(guest, guestInputs);
  const firmware = values.firmware ? Object.fromEntries(await Promise.all(firmwareTargets(source).map(async ({ name }) => [
    name, await fingerprint(path.join(values.firmware, name)),
  ]))) : null;
  const inputs = {
    schema: "zeros.performance.a0-input-manifest/2", capturedAt: new Date().toISOString(),
    sourceRoot: source, guestRoot: guest, imageValidation: images, tools,
    clocks: { wall: "monotonic host/browser time", virtual: "simulated link time; diagnostic only" },
    ports: { ...probePorts({ nic: true }), debug: probePort("debug", 19421) },
    host: { platform: process.platform, arch: process.arch, release: os.release(), cpu: os.cpus()[0]?.model ?? null,
      logicalCores: os.cpus().length, memoryBytes: os.totalmem(), versions: process.versions,
      locale: Intl.DateTimeFormat().resolvedOptions() },
    sourceFiles: files, guestFiles: volume, firmware,
  };
  const out = isolatedGuestRoot(source, path.resolve(values.out));
  const relative = path.relative(guest, out);
  if (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`)) throw new Error("--out must be outside the guest root");
  prepareEvidenceDirectory(out);
  fs.writeFileSync(path.join(out, "inputs.json"), `${JSON.stringify(inputs, null, 2)}\n`, { flag: "wx" });
  const summary = { schema: "zeros.performance.a0-input-summary/2", guestImages: images.checked, guestFiles: volume.length,
    sourceFiles: files.length, firmwareIncluded: firmware !== null };
  fs.writeFileSync(path.join(out, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, { flag: "wx" });
  const sums = await Promise.all(["inputs.json", "summary.json"].map(async name => `${(await fingerprint(path.join(out, name))).sha256}  ${name}`));
  fs.writeFileSync(path.join(out, "SHA256SUMS"), `${sums.join("\n")}\n`, { flag: "wx" });
  console.log(JSON.stringify({ out, ...summary }));
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) await main();
