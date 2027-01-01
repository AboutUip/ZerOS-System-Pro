/** LightDM session adapter for the inherited-pipe NAS launcher. */
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { isCliMain } from "../../Toolchain/Build/CliMain.mjs";
import { launchNasBrowser } from "../../Toolchain/nas-kiosk.mjs";

const install = fileURLToPath(new URL("../../", import.meta.url));
const volume = path.join(install, "ZerOS-PRO/Hardware/Nas/Root");
const types = new Map([
  [".html", "text/html; charset=utf-8"], [".js", "text/javascript"], [".css", "text/css"],
  [".wasm", "application/wasm"], [".png", "image/png"], [".svg", "image/svg+xml"], [".woff2", "font/woff2"],
]);

export function kioskAssets(assets) {
  return http.createServer(async (request, response) => {
    try {
      const route = request.url?.split("?", 1)[0];
      const name = route === "/" ? "index.html" : route?.slice(1);
      const mime = name && types.get(path.extname(name));
      if (request.method !== "GET" || !mime || !/^(?:index\.html|assets\/[A-Za-z0-9_.-]+)$/u.test(name)) throw new Error();
      const file = await fs.realpath(path.join(assets, name));
      const relative = path.relative(assets, file);
      const stat = await fs.stat(file);
      if (relative !== name || !stat.isFile() || stat.nlink !== 1) throw new Error();
      const bytes = await fs.readFile(file);
      response.writeHead(200, { "Content-Type": mime, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" });
      response.end(bytes);
    } catch {
      if (!response.headersSent) response.writeHead(404);
      response.end();
    }
  });
}

// The installer's `node -e` dependency probe supplies this path in argv[1].
// Only LightDM's direct entry point owns the HTTP listener and browser.
if (isCliMain(import.meta)) {
  const server = kioskAssets(await fs.realpath(path.join(install, "web")));
  try {
    server.listen(8080, "127.0.0.1");
    await once(server, "listening");
    const browser = await launchNasBrowser({ root: await fs.realpath(volume), httpServer: server,
      executable: "/usr/local/bin/zeros-chromium" });
    let shuttingDown = false;
    const shutdown = () => {
      shuttingDown = true;
      void browser.close().catch(error => console.error("kiosk shutdown failed:", error.message));
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    try {
      await browser.closed;
    } finally {
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
    }
    if (!shuttingDown) throw new Error("Trusted browser session closed unexpectedly");
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
