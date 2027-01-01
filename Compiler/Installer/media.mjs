/** Build-host-only snapshot and ISO payload checks. Does not install or start services. */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const sourceEntries = ["Compiler", "Documents", "Driver", "Toolchain", "ZerOS-PRO", "LICENSE", "README.md", "package.json", "eslint.config.js"];
const localDirs = new Set(["node_modules", ".git", ".cache", ".cursor", ".vscode", ".idea", "__pycache__", "dev", "work", "out", "build-lib", "target"]);
const privateData = /(?:^|\/)(?:\.zeros-private\.json[^/]*|\.ime(?:-[^/]*)?|data\.idx|\.rime|rime|user\.db|installation\.yaml|user\.yaml|[^/]+\.(?:dict\.yaml|userdb(?:\.txt)?|rime(?:db)?|table\.bin|prism\.bin|reverse\.bin))(?:\/|$)/i;
const privateIndexMagic = "IME1";
const diagnosticData = /(?:^|\/)(?:big512\.bin|zxd2-data\.txt|boot\.log|crash\.log)$/i;
const localCredentials = /(?:^|\/)(?:\.env(?:\.[^/]*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.[^/]*)?|[^/]+\.(?:key|pfx|p12|ppk|pem))$/i;
const retiredMagics = new Set(["ZPB1", "ZNB1", "ZLO1", "ZLA1", "ZZAP"]);
const romStages = ["Logo", "Bios", "Load"];
const nas = "ZerOS-PRO/Hardware/Nas";
const guestVolume = `${nas}/Root`;
const caResource = "ZerOS-PRO/Resource/Etc/ssl/ca-bundle.pem";
const guestCa = "etc/ssl/certs/ca-bundle.pem";
const accounts = ["passwd", "shadow", "group", "sudoers"];

function within(parent, child) {
  const relative = path.relative(parent, child);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
}

function protectedGuestRoots(repo) {
  const roots = [path.resolve(repo, guestVolume)];
  if (process.env.ZEROS_GUEST_ROOT) roots.push(path.resolve(process.env.ZEROS_GUEST_ROOT));
  return roots;
}

function entries(root, relative, visitor, exclude = () => false) {
  if (exclude(relative)) return;
  if (/[\n\r\\]/u.test(relative)) throw new Error(`unsupported media path: ${JSON.stringify(relative)}`);
  const full = path.join(root, relative);
  const stat = fs.lstatSync(full);
  if (!stat.isDirectory() && !stat.isFile()) throw new Error(`link or special file is not a media input: ${relative}`);
  visitor(full, relative, stat.isDirectory());
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(full).sort()) entries(root, relative ? `${relative}/${name}` : name, visitor, exclude);
  }
}

function magic(file) {
  const fd = fs.openSync(file, "r");
  try {
    const bytes = Buffer.alloc(4);
    return bytes.toString("latin1", 0, fs.readSync(fd, bytes));
  } finally {
    fs.closeSync(fd);
  }
}

function copy(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

function outputDir(input) {
  const out = path.resolve(input);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.mkdirSync(out);
  return out;
}

export function snapshotSource(repoInput, outInput) {
  const repo = path.resolve(repoInput);
  const protectedRoots = protectedGuestRoots(repo);
  if (protectedRoots.some(root => within(root, path.resolve(outInput)))) throw new Error("source snapshot output is inside a working guest root");
  const out = outputDir(outInput);
  const exclude = name => path.relative(out, path.join(repo, name)) === "" ||
    protectedRoots.some(root => path.relative(root, path.join(repo, name)) === "") ||
    name === "Toolchain/Dist" || name === "Toolchain/Zap" || name === "Compiler/ObrCompiler/build" ||
    name.split("/").some(part => localDirs.has(part.toLowerCase())) || privateData.test(name) || diagnosticData.test(name) ||
    (localCredentials.test(name) && name !== caResource) ||
    /\.(?:iso|vsix|exe|dll|so|o|obj|pdb|ilk|exp|zap|zo|zbin|zdll|zla|zlo|debug|tar\.gz|tgz|zip|log)(?:\.sha256)?$/i.test(name) ||
    /^Compiler\/ObrCompiler\/(?:obrc|obrld|obrar|zbin-tool|zcp3-tool)(?:-[^/]+)?$/.test(name);

  for (const relative of sourceEntries) {
    entries(repo, relative, (full, name, dir) => {
      if (dir) fs.mkdirSync(path.join(out, name), { recursive: true });
      else {
        const header = magic(full);
        if (header !== "ZBIN" && header !== privateIndexMagic && !retiredMagics.has(header) && header !== "\x7fELF" && !header.startsWith("MZ")) {
          copy(full, path.join(out, name));
        }
      }
    }, exclude);
  }
  for (const name of ["Toolchain/package-lock.json", "Toolchain/build-sdk.mjs", "Compiler/Installer/target-install.sh", "Compiler/Installer/media-build.sh",
    "Compiler/ObrCompiler/build.sh", `${nas}/Server/build-guest.mjs`, "Documents/Protocol/protocols.json"]) {
    if (!fs.statSync(path.join(out, name), { throwIfNoEntry: false })?.isFile()) throw new Error(`source snapshot missing ${name}`);
  }
}

export async function verifyCleanGuestInputs(repo, guest, rom) {
  const roots = protectedGuestRoots(repo);
  if (roots.some(root => within(root, path.resolve(guest))) || roots.some(root => within(root, fs.realpathSync(guest)))) {
    throw new Error("installer requires an isolated guest root");
  }
  entries(guest, "", (file, relative, dir) => {
    if (privateData.test(relative) || diagnosticData.test(relative) || (localCredentials.test(relative) && relative !== guestCa)) {
      throw new Error(`guest payload contains local or diagnostic data: ${relative}`);
    }
    if (dir) return;
    if (relative === guestCa && !fs.readFileSync(file).equals(fs.readFileSync(path.join(repo, caResource)))) {
      throw new Error("guest CA bundle differs from source seed");
    }
    if (/^(?:home|temp|tmp|var\/log)\//.test(relative)) throw new Error(`guest payload contains runtime data: ${relative}`);
    if (accounts.some(name => relative === `etc/${name}`)) {
      const seed = path.join(repo, "ZerOS-PRO/Resource/Etc", path.basename(relative));
      if (!fs.readFileSync(file).equals(fs.readFileSync(seed))) throw new Error(`guest account database differs from source seed: ${relative}`);
    }
    const header = magic(file);
    if (header === privateIndexMagic) throw new Error(`guest payload contains a private IME index: ${relative}`);
    if (retiredMagics.has(header)) throw new Error(`guest payload contains a retired image: ${relative}`);
  });
  const { inspectReleaseGuest } = await import(pathToFileURL(path.join(repo, "Toolchain/release-integrity.mjs")));
  const { inspectBootRomImages } = await import(pathToFileURL(path.join(repo, nas, "Server/provision-images.mjs")));
  for (const result of [inspectReleaseGuest(guest), inspectBootRomImages(rom)]) {
    if (!result.ok) throw new Error(result.problems.join("\n"));
  }
}

const digest = bytes => createHash("sha256").update(bytes).digest("hex");

async function stagePayload(repo, guest, rom, outInput, vsix) {
  await verifyCleanGuestInputs(repo, guest, rom);
  const out = outputDir(outInput);
  const tooling = path.join(repo, "Toolchain");
  if (!fs.statSync(path.join(tooling, "Dist/index.html"), { throwIfNoEntry: false })?.isFile()) throw new Error("Vite produced no Dist/index.html");
  const { buildSdk, checkSdkSample } = await import(pathToFileURL(path.join(tooling, "build-sdk.mjs")));
  const esbuild = await import(pathToFileURL(path.join(tooling, "node_modules/esbuild/lib/main.js")));
  const { metafile } = await esbuild.build({
    entryPoints: ["Compiler/Installer/kiosk-session.mjs", "Toolchain/release-check.mjs", "ZerOS-PRO/Hardware/Cpu/Native/ImageContract.ts"],
    absWorkingDir: repo, bundle: true, platform: "node", format: "esm", packages: "external", metafile: true, write: false, outdir: "unused",
  });
  const runtimeFiles = Object.keys(metafile.inputs);
  for (const name of ["Toolchain/nas-kiosk.mjs", "Toolchain/nas-launch.mjs", "Toolchain/browser-executable.mjs", `${nas}/Server/nas-private.mjs`]) {
    if (!runtimeFiles.includes(name)) throw new Error(`kiosk runtime closure is missing ${name}`);
  }
  for (const name of runtimeFiles) copy(path.join(repo, name), path.join(out, name));
  for (const name of ["package.json", "Driver/Display/panel.obr", "ZerOS-PRO/Hardware/Display/Config/DisplayConfig.ts"]) {
    copy(path.join(repo, name), path.join(out, name));
  }
  for (const name of ["esbuild", `@esbuild/${process.platform}-${process.arch}`]) {
    fs.cpSync(path.join(tooling, "node_modules", name), path.join(out, "Toolchain/node_modules", name), { recursive: true });
  }
  // The server's default paths and static imports are relative to the product layout.
  fs.cpSync(guest, path.join(out, guestVolume), { recursive: true });
  fs.cpSync(path.join(tooling, "Dist"), path.join(out, "web"), { recursive: true });
  for (const name of romStages) copy(path.join(rom, name), path.join(out, "Toolchain/Zap", name));
  buildSdk(path.join(out, "SDK"), { repo, vsix });
  const sample = path.join(path.dirname(out), "sdk-sample.zbin");
  checkSdkSample(path.join(out, "SDK"), sample);
  fs.unlinkSync(sample);
  execFileSync(process.execPath, [path.join(out, "Toolchain/release-check.mjs"), "guest", path.join(out, guestVolume),
    path.join(out, "Toolchain/Zap")], { cwd: out, stdio: "inherit" });
  // Reproduce the target's chroot dependency probe with the deployed path as
  // argv[1]. Importing the module must be safe before X11 or LightDM exists.
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { pathToFileURL } from 'node:url';
    import { Server } from 'node:net';
    Server.prototype.listen = () => { throw new Error('kiosk import tried to bind a port'); };
    const api = await import(pathToFileURL(process.argv[1]));
    if (typeof api.kioskAssets !== 'function') throw new Error('kiosk entry is incomplete');
  `, path.join(out, "Compiler/Installer/kiosk-session.mjs")], { cwd: out, stdio: "inherit", timeout: 30000 });
  const sums = [];
  entries(out, "", (file, relative, dir) => {
    if (privateData.test(relative) || diagnosticData.test(relative) ||
        (localCredentials.test(relative) && relative !== `${guestVolume}/${guestCa}`)) {
      throw new Error(`unexpected ISO payload path: ${relative}`);
    }
    if (dir) return;
    const header = magic(file);
    if (header === privateIndexMagic || retiredMagics.has(header)) throw new Error(`unexpected ISO payload file: ${relative}`);
    sums.push(`${digest(fs.readFileSync(file))}  ${relative}`);
  });
  fs.writeFileSync(path.join(out, "SHA256SUMS"), `${sums.join("\n")}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, repo, ...args] = process.argv.slice(2);
  if (mode === "snapshot" && args.length === 1) snapshotSource(repo, args[0]);
  else if (mode === "stage" && args.length === 4) await stagePayload(path.resolve(repo), ...args.map(arg => path.resolve(arg)));
  else throw new Error("usage: media.mjs snapshot <repo> <new-output> | stage <repo> <guest> <rom> <new-output> <vsix>");
}
