/** Local, opt-in development/preview launcher. A regular Vite tab has no
 * supervisor binding. The NAS volume must be outside Vite's filesystem allowlist. */
import { once } from "node:events";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isCliMain } from "./Build/CliMain.mjs";
import { createServer, preview } from "vite";
import { launchNasBrowser } from "./nas-kiosk.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

async function selectedPort() {
  // Vite turns 0 into its default port. Never fall back to another listener.
  const socket = net.createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  return port;
}

export async function launchNasVite({ root, built = false, ...options }) {
  const volume = await fs.realpath(root);
  const repo = await fs.realpath(path.resolve(here, ".."));
  const contains = (parent, child) => {
    const relative = path.relative(parent, child);
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  };
  if (contains(repo, volume) || contains(volume, repo)) throw new Error("Use a dedicated volume outside the source tree");
  const configFile = path.join(here, "vite.config.ts");
  const local = { host: "127.0.0.1", port: await selectedPort(), strictPort: true };
  const vite = built ? await preview({ configFile, preview: local })
    : await createServer({ configFile, server: { ...local, hmr: false, fs: {
      deny: [".env", ".env.*", "*.{crt,pem}", "**/.git/**", "**/.zeros-private.json*", "**/Hardware/Nas/Root/**"],
    } } });
  try {
    if (!built) await vite.listen();
    const browser = await launchNasBrowser({ ...options, root: volume, httpServer: vite.httpServer });
    const closed = browser.closed.then(() => vite.close());
    return { closed, reload: browser.reload, async close() { await browser.close(); await closed; } };
  } catch (error) {
    await vite.close();
    throw error;
  }
}

if (isCliMain(import.meta)) {
  const [root, mode] = process.argv.slice(2);
  if (!root || (mode && mode !== "--preview")) throw new Error("Usage: node nas-vite.mjs <volume> [--preview]");
  const session = await launchNasVite({ root, built: mode === "--preview" });
  process.once("SIGINT", session.close);
  process.once("SIGTERM", session.close);
  await session.closed;
}
