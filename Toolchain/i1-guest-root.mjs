import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { paths as buildPaths } from "./Build/Plan.mjs";

export function isolatedGuestRoot(repoRoot, configured = process.env.ZEROS_GUEST_ROOT) {
  if (!configured) throw new Error("Set ZEROS_GUEST_ROOT to the absolute path of a disposable guest root built for acceptance.");
  const root = buildPaths(repoRoot, { root: configured }).root;
  const defaultRoot = path.join(repoRoot, "ZerOS-PRO", "Hardware", "Nas", "Root");
  const contains = (base, candidate) => {
    const relative = path.relative(base, candidate);
    return !relative || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
  };
  if (contains(defaultRoot, root) || contains(root, defaultRoot)) {
    throw new Error("ZEROS_GUEST_ROOT must be isolated from the default NAS root.");
  }
  if (fs.existsSync(root)) {
    const realRoot = fs.realpathSync.native(root);
    if (contains(defaultRoot, realRoot) || contains(realRoot, defaultRoot)) {
      throw new Error("ZEROS_GUEST_ROOT must not resolve into the default NAS root.");
    }
  }
  return root;
}

export function guestFile(root, guestPath) {
  if (!guestPath.startsWith("/") || guestPath.includes("\\") || guestPath.split("/").includes("..")) {
    throw new Error(`invalid absolute guest path: ${guestPath}`);
  }
  return path.join(root, ...guestPath.split("/").filter(Boolean));
}

export function isZbin(file) {
  let descriptor;
  try {
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return false;
    descriptor = fs.openSync(file, "r");
    const header = Buffer.alloc(4);
    return fs.readSync(descriptor, header) === 4 && header.toString("ascii") === "ZBIN";
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

export function requireGuestImages(root, images = ["/kernel/start", "/os/sh"]) {
  for (const image of images) {
    if (!isZbin(guestFile(root, image))) throw new Error(`Missing or invalid ZBIN ${image} in ${root}; build the isolated guest root first.`);
  }
}

export async function requireBuiltGuest(repoRoot, root, images) {
  requireGuestImages(root, images);
  const validator = path.join(repoRoot, "ZerOS-PRO", "Hardware", "Nas", "Server", "provision-images.mjs");
  const { validateProvisionedImages } = await import(pathToFileURL(validator).href);
  return validateProvisionedImages(root, { complete: true });
}

const terminalServices = [1, 3].map(console => `[i1-console-${console}]\nexec=/bin/term\narg=/os/sh\nuser=0\ngroup=0\nconsole=${console}\nrestart=never\nenabled=yes\n`).join("\n");

export function requireTerminalGuest(root) {
  requireGuestImages(root, ["/bin/term", "/os/sh"]);
  const init = fs.readFileSync(guestFile(root, "/etc/init.conf"), "utf8");
  const shellOnFirstConsole = init.split(/^\s*\[/m).some(section => /^exec=\/bin\/term\s*$/m.test(section)
    && /^arg=\/os\/sh\s*$/m.test(section) && /^console=1\s*$/m.test(section) && !/^enabled=no\s*$/m.test(section));
  if (!shellOnFirstConsole) throw new Error("Run i1-guest-root.mjs --configure-terminal on the disposable full root before browser sampling.");
}

function terminalMeasurementConfig(original) {
  const sections = original.split(/(?=^\[[^\r\n]+\]\s*$)/m);
  const retained = sections.filter(section => {
    const tty = /^\s*console\s*=\s*(\d+)\s*$/m.exec(section);
    if (!tty || tty[1] === "0") return true;
    if (tty[1] === "1" || tty[1] === "3") return false;
    if (/^\s*enabled\s*=\s*no\s*$/m.test(section)) return true;
    throw new Error(`Additional active tty${tty[1]} interferes with the two-console measurement`);
  });
  return `${retained.join("").trimEnd()}\n\n${terminalServices}`;
}

export function configureTerminal(root, restore) {
  const init = guestFile(root, "/etc/init.conf");
  const backup = guestFile(root, "/etc/init.conf.i1-original");
  if (restore) {
    if (fs.readFileSync(init, "utf8") !== terminalMeasurementConfig(fs.readFileSync(backup, "utf8"))) {
      throw new Error("Current init.conf changed; original saved as init.conf.i1-original");
    }
    fs.renameSync(backup, init);
  } else {
    const prepared = terminalMeasurementConfig(fs.readFileSync(init, "utf8"));
    fs.copyFileSync(init, backup, fs.constants.COPYFILE_EXCL);
    const next = `${backup}.next`;
    let created = false;
    try {
      const handle = fs.openSync(next, "wx");
      created = true;
      try { fs.writeFileSync(handle, prepared); } finally { fs.closeSync(handle); }
      fs.renameSync(next, init);
    } catch (error) {
      if (created) fs.rmSync(next);
      fs.rmSync(backup);
      throw error;
    }
  }
}

export function nasArguments(server, root, port) {
  return [fileURLToPath(import.meta.url), server, root, String(port)];
}

export function prepareEvidenceDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true });
  if (fs.readdirSync(directory).length !== 0) {
    throw new Error(`Evidence output must be a new or empty directory: ${directory}`);
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const [serverFile, root, port] = process.argv.slice(2);
  if (serverFile === "--configure-terminal" || serverFile === "--restore-terminal") {
    const repo = fileURLToPath(new URL("../", import.meta.url));
    const guest = isolatedGuestRoot(repo);
    await requireBuiltGuest(repo, guest, ["/kernel/start", "/bin/term", "/os/sh"]);
    configureTerminal(guest, serverFile === "--restore-terminal");
    process.stdout.write(`${guest}\n`);
  } else {
    const sourceRoot = path.resolve(path.dirname(serverFile), "../../../..");
    const guestRoot = isolatedGuestRoot(sourceRoot, root);
    requireGuestImages(guestRoot);
    const { startServer } = await import(pathToFileURL(serverFile).href);
    await startServer(guestRoot, Number(port));
  }
}
