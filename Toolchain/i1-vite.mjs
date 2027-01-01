import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const livePorts = new Set([5173, 5181, 8765, 8766, 9421]);

export function probePort(kind, fallback, env = process.env) {
  const key = `ZEROS_I1_${kind.toUpperCase()}_PORT`;
  const port = Number(env[key] ?? fallback);
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535 || livePorts.has(port)) {
    throw new Error(`${key} must be a non-product port between 1024 and 65535`);
  }
  return port;
}

export function probePorts({ nic = false } = {}, env = process.env) {
  const ports = { preview: probePort("preview", 15181, env), nas: probePort("nas", 18765, env), forbiddenPreview: 5173 };
  if (nic) ports.nic = probePort("nic", 18766, env);
  if (new Set(Object.values(ports)).size !== Object.keys(ports).length) throw new Error("I1 probe ports must be distinct");
  return Object.freeze(ports);
}

export function isolatedViteArguments(viteCli, ports, nicEnabled = false) {
  return [fileURLToPath(import.meta.url), viteCli, String(ports.preview), String(ports.nas), String(nicEnabled ? ports.nic : ports.preview)];
}

export function redirectGuestEndpoints(code, id, ports) {
  const targets = [
    ["/Nas/Config/NasConfig.ts", "ws://127.0.0.1:8765/", ports.nas],
    ["/Nic/Config/NicConfig.ts", "ws://127.0.0.1:8766/", ports.nic],
  ];
  const source = id.replaceAll("\\", "/").split("?", 1)[0];
  const target = targets.find(([suffix]) => source.endsWith(suffix));
  if (!target) return null;
  const [, endpoint, port] = target;
  if (!code.includes(endpoint)) throw new Error(`Current device endpoint changed in ${source}`);
  return code.replaceAll(endpoint, `ws://127.0.0.1:${port}/`);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const [viteCli, preview, nas, nic] = process.argv.slice(2);
  const ports = { preview: Number(preview), nas: Number(nas), nic: Number(nic) };
  for (const [kind, port] of Object.entries(ports)) probePort(kind, port, {});
  const { createServer } = await import(pathToFileURL(path.resolve(path.dirname(viteCli), "../dist/node/index.js")).href);
  const { WebSocketServer } = createRequire(path.resolve("package.json"))("ws");
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-i1-vite-"));
  const cleanup = () => fs.rmSync(work, { force: true, recursive: true, maxRetries: 3 });
  process.once("exit", cleanup);
  process.env.ZEROS_FIRMWARE_DIR ??= path.join(work, "firmware");
  const sink = new WebSocketServer({ noServer: true });
  const vite = await createServer({
    configFile: path.resolve("vite.config.ts"), cacheDir: path.join(work, "cache"),
    server: { host: "127.0.0.1", port: ports.preview, strictPort: true, hmr: false, watch: null },
    plugins: [{
      name: "i1-isolated-endpoints", enforce: "pre",
      transform: (code, id) => redirectGuestEndpoints(code, id, ports),
      configureServer(server) {
        server.httpServer.on("upgrade", (request, socket, head) => {
          const endpoint = new URL(request.url, "http://127.0.0.1").pathname;
          if (ports.nic === ports.preview && ["/nic", "/nic2"].includes(endpoint)) {
            sink.handleUpgrade(request, socket, head, client => client.close(4000, "not part of this probe"));
          }
        });
      },
    }],
  });
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, async () => { for (const socket of sink.clients) socket.terminate(); await vite.close(); process.exit(); });
  }
  await vite.listen();
  vite.printUrls();
}
