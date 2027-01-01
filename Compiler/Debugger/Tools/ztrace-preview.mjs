import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { browserExecutable } from "../../../Toolchain/browser-executable.mjs";
import { guestFile, isolatedGuestRoot } from "../../../Toolchain/i1-guest-root.mjs";
import { firmwareTargets, guestTargets } from "../../../Toolchain/Build/Plan.mjs";
import { bindNasPage } from "../../../Toolchain/nas-launch.mjs";
import { nasBrowserPipe } from "../../../Toolchain/nas-kiosk.mjs";
import { inspectGrid, prepareClipboard } from "../../../Toolchain/terminal-browser-observe.mjs";
import { startServer } from "../../../ZerOS-PRO/Hardware/Nas/Server/serve.mjs";
import { seedVolumeMeta } from "../../../ZerOS-PRO/Hardware/Nas/Server/provision.mjs";
import { validateBootRomImages, validateProvisionedImages } from "../../../ZerOS-PRO/Hardware/Nas/Server/provision-images.mjs";
import { plantCorpusHome } from "./ztrace-home.mjs";
import { REPO_ROOT } from "./ztrace-guest.mjs";

const toolchain = path.join(REPO_ROOT, "Toolchain");
const product = path.join(REPO_ROOT, "ZerOS-PRO");
const require = createRequire(path.join(toolchain, "package.json"));

function relativeTo(base, target) {
  const relative = path.relative(base, target);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`) ? relative : null;
}

export function regularFile(base, relative) {
  let file = base;
  const parts = relative.split(path.sep);
  for (const [index, part] of parts.entries()) {
    if (!part || part === "." || part === ".." || part.includes(":")) throw new Error("Invalid installation path");
    file = path.join(file, part);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!(index === parts.length - 1 ? stat.isFile() : stat.isDirectory())) throw new Error(`Non-regular path: ${relative}`);
  }
  return file;
}

export function previewInputs() {
  const directory = name => {
    if (!process.env[name] || !path.isAbsolute(process.env[name])) throw new Error(`Set ${name} to an absolute installation directory`);
    const input = isolatedGuestRoot(REPO_ROOT, process.env[name]);
    const real = fs.realpathSync(input);
    if (!fs.statSync(real).isDirectory()) throw new Error(`${name} is not a directory`);
    return isolatedGuestRoot(REPO_ROOT, real);
  };
  const source = directory("ZEROS_GUEST_ROOT");
  const rom = directory("ZEROS_FIRMWARE_DIR");
  const firmware = firmwareTargets(REPO_ROOT).map(job => job.name);
  for (const name of firmware) {
    if (!regularFile(rom, name)) throw new Error(`Missing ROM: ${name}`);
    regularFile(rom, `${name}.debug`);
  }
  validateBootRomImages(rom);
  return { source, rom, firmware };
}

export function assertOutput(inputs, out) {
  let parent = out;
  while (!fs.existsSync(parent)) parent = path.dirname(parent);
  const resolved = path.resolve(fs.realpathSync(parent), path.relative(parent, out));
  isolatedGuestRoot(REPO_ROOT, resolved);
  if ([inputs.source, inputs.rom].some(input => relativeTo(input, resolved) !== null)) {
    throw new Error("Output must be outside both read-only installation directories");
  }
}

function copy(base, dest, relative) {
  const file = regularFile(base, relative);
  if (file === null) return;
  const target = path.join(dest, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(file, target, fs.constants.COPYFILE_EXCL);
}

function stage(work, { source, rom, firmware }, { fixtures, fixtureInput }) {
  const root = path.join(work, "Root");
  const binaries = new Set([path.join("drivers", "drivers.index")]);
  for (const target of guestTargets(REPO_ROOT, { root: source })) {
    if (!target.output) continue;
    for (const file of [target.output, ...(target.aliases ?? [])]) {
      const relative = relativeTo(source, file);
      if (!relative) throw new Error("Unexpected installation target");
      binaries.add(relative);
      if (relative.startsWith(`drivers${path.sep}`)) binaries.add(`${relative}.drvmeta`);
    }
  }
  const fonts = fs.readdirSync(path.join(product, "Resource", "Font"));
  for (const name of fonts.filter(name => /\.(ttf|otf)$/iu.test(name))) binaries.add(path.join("font", name));
  for (const file of binaries) copy(source, root, file);
  const etc = path.join(root, "etc");
  for (const name of ["os-release", "terminal.conf", "rc", "environment", "profile", "shrc"]) {
    copy(path.join(product, "Resource", "Etc"), etc, name);
  }
  fs.writeFileSync(path.join(etc, "init.conf"), "[console-shell]\nexec=/bin/term\narg=/os/sh\nuser=0\ngroup=0\nconsole=1\nrestart=never\nenabled=yes\n");
  fs.writeFileSync(path.join(etc, "passwd"), "root:0:0:/home/root:/os/sh\n");
  fs.writeFileSync(path.join(etc, "group"), "root:x:0:root\n");
  fs.writeFileSync(path.join(etc, "shadow"), "root:!\n");
  for (const name of ["boot", "home/root", "temp/test", "tmp", "var/log"]) fs.mkdirSync(path.join(root, name), { recursive: true });
  fs.writeFileSync(path.join(root, "boot/debug"), Buffer.from([1]));
  fs.writeFileSync(path.join(root, "boot/display"), Buffer.from([0, 4, 0, 3, 1]));
  if (fixtures) plantCorpusHome(root);
  if (fixtureInput !== null && !regularFile(root, path.relative(root, guestFile(root, fixtureInput)))) {
    throw new Error("Requested stdin fixture is missing from the synthetic guest");
  }
  seedVolumeMeta(root);
  validateProvisionedImages(root);
  const firmwareDir = path.join(work, "firmware");
  for (const name of firmware) {
    copy(rom, firmwareDir, name);
    copy(rom, firmwareDir, `${name}.debug`);
  }
  validateBootRomImages(firmwareDir);
  return { root, firmwareDir };
}

export async function withPreview(inputs, options, signal, run) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-ztrace-"));
  let nas, vite, pageServer, sink, browser, pipe, binding;
  const abort = () => { binding?.close(); void pipe?.shutdown(); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    const { root, firmwareDir } = stage(work, inputs, options);
    const exe = browserExecutable(options.chrome ?? undefined);
    const { createServer } = await import(pathToFileURL(require.resolve("vite")).href);
    const { WebSocketServer } = require("ws");
    nas = await startServer(root, 0);
    sink = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(sink, "listening");
    const sinkUrl = `ws://127.0.0.1:${sink.address().port}/`;
    const oldDir = process.env.ZEROS_FIRMWARE_DIR;
    const oldPrebuilt = process.env.ZEROS_FIRMWARE_PREBUILT;
    try {
      process.env.ZEROS_FIRMWARE_DIR = firmwareDir;
      process.env.ZEROS_FIRMWARE_PREBUILT = "1";
      vite = await createServer({
        configFile: path.join(toolchain, "vite.config.ts"), configLoader: "runner", envDir: false,
        logLevel: "silent", cacheDir: path.join(work, "vite"),
        server: { middlewareMode: true, hmr: false, watch: null,
          headers: { "Content-Security-Policy": `connect-src 'self' ws://127.0.0.1:${nas.port} ${sinkUrl}` },
          fs: { deny: [".env", ".env.*", "*.pem", "*.crt", "**/.git/**", "**/.zeros-private.json*",
            "**/Hardware/Nas/Root/**", `${inputs.source.replaceAll("\\", "/")}/**`] } },
        plugins: [{ name: "ztrace-loopback", enforce: "pre", transform(code, id) {
          if (id.endsWith("/Nic/Config/NicConfig.ts")) {
            const endpoint = "ws://127.0.0.1:8766/";
            if (!code.includes(endpoint)) throw new Error("Unknown NIC configuration; refusing live network");
            return code.replaceAll(endpoint, sinkUrl);
          }
        } }],
      });
      pageServer = http.createServer(vite.middlewares);
      pageServer.listen(0, "127.0.0.1");
      await once(pageServer, "listening");
    } finally {
      process.env.ZEROS_FIRMWARE_DIR = oldDir;
      if (oldPrebuilt === undefined) delete process.env.ZEROS_FIRMWARE_PREBUILT;
      else process.env.ZEROS_FIRMWARE_PREBUILT = oldPrebuilt;
    }
    signal.throwIfAborted();
    const profile = path.join(work, "chrome");
    browser = spawn(exe, ["--headless=new", "--no-first-run", "--no-default-browser-check",
      "--disable-background-networking", "--remote-debugging-pipe", `--user-data-dir=${profile}`,
      "--window-size=1024,768", "about:blank"], {
      windowsHide: true, stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
      env: { ...process.env, HOME: profile, XDG_CONFIG_HOME: profile, XDG_CACHE_HOME: profile,
        XDG_DATA_HOME: profile, XDG_STATE_HOME: profile },
    });
    pipe = nasBrowserPipe(browser, () => binding?.close());
    const { send: sendToPage, onEvent } = await pipe.attach();
    const send = async (method, params, abort) => {
      abort?.throwIfAborted();
      const reply = await sendToPage(method, params);
      abort?.throwIfAborted();
      return reply;
    };
    const evaluate = async (expression, abort) => {
      const reply = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, abort);
      if (reply.exceptionDetails) throw new Error("Page evaluation failed");
      return reply.result.value;
    };
    const clipboard = await prepareClipboard(send, evaluate);
    const query = `?g3r=1&perf=${options.probeMode}`;
    binding = await bindNasPage({ nas, httpServer: pageServer, send, onEvent, query,
      onFailure: () => { void pipe.shutdown(); } });
    const traceModule = `/@fs/${path.join(product, "Hardware/Diagnostics/Host/TracePage.ts").replaceAll("\\", "/")}`;
    await run({ send, evaluate, root, browser: exe, clipboard,
      url: `http://127.0.0.1:${pageServer.address().port}/${query}`,
      nasPort: nas.port,
      grid: () => evaluate(`(${inspectGrid})(0)`),
      traceNow: () => evaluate(`import(${JSON.stringify(traceModule)}).then(m => m.ZerOS.Hardware.Diagnostics.traceNow())`),
    });
  } finally {
    signal.removeEventListener("abort", abort);
    binding?.close();
    try {
      if (browser?.pid && browser.exitCode === null && browser.signalCode === null) {
        const exited = once(browser, "exit");
        const kill = setTimeout(() => browser.kill(), 3000);
        try { void pipe?.shutdown(); await exited; } finally { clearTimeout(kill); }
      }
    } finally {
      try {
        await Promise.all([vite?.close(), nas?.close(), pageServer && new Promise(resolve => pageServer.close(resolve)), sink && new Promise(resolve => {
          for (const client of sink.clients) client.terminate();
          sink.close(resolve);
        })]);
      } finally {
        fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    }
  }
}
