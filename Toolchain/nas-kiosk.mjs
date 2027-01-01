/** Trusted local launch. Use a freshly created Chromium process and its
 * inherited pipes, never an existing profile or a network debugging server. */
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isCliMain } from "./Build/CliMain.mjs";
import { browserExecutable } from "./browser-executable.mjs";
import { startNasPage } from "./nas-launch.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

export function nasBrowserPipe(child, onDisconnect) {
  const input = child.stdio[3];
  const output = child.stdio[4];
  let serial = 0;
  let partial = "";
  let closed = false;
  let targetSession;
  const listeners = new Set();
  const pending = new Map();
  function disconnect() {
    if (closed) return;
    closed = true;
    listeners.clear();
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(new Error("Browser pipe closed"));
    }
    pending.clear();
    onDisconnect();
  }
  input.on("error", disconnect);
  output.on("error", disconnect);
  output.on("end", disconnect);
  child.on("error", disconnect);
  child.on("exit", disconnect);
  output.setEncoding("utf8");
  output.on("data", data => {
    const messages = (partial + data).split("\0");
    partial = messages.pop();
    for (const message of messages) {
      let response;
      try { response = JSON.parse(message); } catch { disconnect(); return; }
      if (response.id !== undefined) {
        const item = pending.get(response.id);
        if (!item) continue;
        pending.delete(response.id);
        clearTimeout(item.timer);
        if (response.error) item.reject(new Error(`Browser rejected ${item.method}`));
        else item.resolve(response.result);
      } else if (targetSession && response.sessionId === targetSession) {
        for (const listener of listeners) listener(response);
      } else if (targetSession && response.method === "Target.detachedFromTarget" && response.params.sessionId === targetSession) {
        disconnect();
      }
    }
  });
  function send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      if (closed) { reject(new Error("Browser pipe closed")); return; }
      const id = ++serial;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Browser timeout: ${method}`));
      }, 15000);
      pending.set(id, { method, resolve, reject, timer });
      input.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    });
  }
  return {
    async attach() {
      const { targetInfos } = await send("Target.getTargets");
      const pages = targetInfos.filter(t => t.type === "page");
      if (pages.length !== 1 || pages[0].url !== "about:blank") throw new Error("Expected one fresh launch target");
      const attached = await send("Target.attachToTarget", { targetId: pages[0].targetId, flatten: true });
      targetSession = attached.sessionId;
      return {
        send: (method, params) => send(method, params, targetSession),
        onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      };
    },
    shutdown: () => send("Browser.close").catch(() => {}),
  };
}

/** Supply the already listening Vite/preview server, or the local static
 * server below. The caller must own both the server and every served asset. */
export async function launchNasBrowser({ root, httpServer, executable = browserExecutable(), headless = false,
  query = "", temporary = process.env.ZEROS_TEST_TMP || os.tmpdir() }) {
  if (!root || !path.isAbsolute(root)) throw new Error("An explicit absolute NAS volume is required");
  const profile = await fs.mkdtemp(path.join(temporary, "zeros-kiosk-"));
  const child = spawn(executable, ["--remote-debugging-pipe", `--user-data-dir=${profile}`, "--no-first-run",
    "--no-default-browser-check", "--disable-background-networking", "--disable-extensions", "--disable-sync",
    ...(headless ? ["--headless=new"] : ["--kiosk"]), "about:blank"],
  { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], windowsHide: headless });
  let machine;
  let stopping;
  let resolveClosed;
  const closed = new Promise(resolve => { resolveClosed = resolve; });
  const pipe = nasBrowserPipe(child, () => { void close(); });
  function close() {
    stopping ??= (async () => {
      try {
        await machine?.close();
        if (child.pid && child.exitCode === null && child.signalCode === null) {
          const kill = setTimeout(() => child.kill(), 3000);
          const exit = once(child, "exit");
          await pipe.shutdown();
          await exit;
          clearTimeout(kill);
        }
      } finally {
        try {
          await fs.rm(profile, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 });
        } finally {
          resolveClosed();
        }
      }
    })();
    return stopping;
  }
  try {
    const channel = await pipe.attach();
    machine = await startNasPage({ root, httpServer, ...channel, query, onFailure: () => { void close(); } });
    if (stopping) { await machine.close(); throw new Error("Browser stopped during launch"); }
    return { close, closed, reload: machine.reload };
  } catch (error) {
    await close();
    throw error;
  }
}

const types = new Map([[".html", "text/html; charset=utf-8"], [".js", "text/javascript"], [".css", "text/css"],
  [".wasm", "application/wasm"], [".png", "image/png"], [".svg", "image/svg+xml"], [".woff2", "font/woff2"]]);

/** A packaged kiosk needs Node, Chromium, the trusted Dist files and the NAS
 * server modules. No Vite or external browser debugging listener is required. */
export async function launchNasKiosk({ root, dist = path.join(here, "Dist"), ...options }) {
  const assets = await fs.realpath(dist);
  const volume = await fs.realpath(root);
  const outside = (from, to) => {
    const relative = path.relative(from, to);
    return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  };
  if (!outside(assets, volume) || !outside(volume, assets)) throw new Error("Dist and NAS must be separate");
  const server = http.createServer(async (request, response) => {
    try {
      const route = decodeURIComponent(request.url.split("?")[0]);
      const name = route === "/" ? "index.html" : route.slice(1);
      const mime = types.get(path.extname(name));
      if (request.method !== "GET" || !mime || !/^(?:index\.html|assets\/[A-Za-z0-9_.-]+)$/u.test(name)) throw new Error();
      const file = await fs.realpath(path.join(assets, name));
      if (outside(assets, file) || (await fs.stat(file)).nlink !== 1) throw new Error();
      const bytes = await fs.readFile(file);
      response.writeHead(200, { "Content-Type": mime, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" });
      response.end(bytes);
    } catch { response.writeHead(404); response.end(); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const stop = () => { server.close(); server.closeAllConnections(); };
  try {
    const browser = await launchNasBrowser({ ...options, root: volume, httpServer: server });
    void browser.closed.then(stop);
    return browser;
  } catch (error) { stop(); throw error; }
}

if (isCliMain(import.meta)) {
  const [root, dist] = process.argv.slice(2);
  if (!root) throw new Error("Usage: node nas-kiosk.mjs <volume> [trusted-dist]");
  const kiosk = await launchNasKiosk({ root: path.resolve(root), dist });
  process.once("SIGINT", kiosk.close);
  process.once("SIGTERM", kiosk.close);
  await kiosk.closed;
}
