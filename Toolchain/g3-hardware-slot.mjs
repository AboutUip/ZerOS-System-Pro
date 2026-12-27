/**
 * G1 + G3 2K external hardware-slot entry script.
 *
 * Usage:
 *   node Toolchain/g3-hardware-slot.mjs --plan
 *   node Toolchain/g3-hardware-slot.mjs --serve [--port 4178] [--out <report.json>]
 *
 * `--plan` prints the required metric/evidence checklist and explicitly marks
 * real browser/WebGPU evidence as pending an external hardware slot. `--serve`
 * bundles Toolchain/g3-hardware-slot-page.mjs with esbuild, serves a local page
 * with COOP/COEP headers, exposes /meta.json and accepts the page's measured
 * report on POST /__report (written to --out when provided, otherwise a temp
 * file). No measurement is synthesized or cached by this script.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");

export const ACCEPTANCE_MAX_WIDTH = 2560;
export const ACCEPTANCE_MAX_HEIGHT = 1600;

export const requiredMetrics = {
  environment: [
    "userAgent",
    "platform",
    "hardwareConcurrency",
    "devicePixelRatio",
    "screen width/height",
    "crossOriginIsolated",
    "webgpuAvailable",
  ],
  adapter: [
    "adapter info vendor/architecture/device/description",
    "adapter and device limits (maxTextureDimension2D, maxBufferSize, maxStorageBufferBindingSize, ...)",
    "features",
    "isFallbackAdapter",
    "hardwareAdapter (false for SwiftShader/software fallback)",
  ],
  fonts: [
    "screen 5x7 glyph atlas pixel samples",
    "fontBytes (>32 MiB)",
    "fontDrawScalars (>4096)",
    "Chinese UTF-16 scalars (U+4E2D/U+6587) pixel samples",
    "faceId/cjkFaceId",
    "submitMs",
  ],
  compute: [
    "elements>=1048576",
    "dispatch ops add/sub/mul/xor with checksum and timings { uploadMs, submitMs, waitMs, downloadMs, cleanupMs, totalMs, computeNs }",
    "reduce ops add/min/max/xor with checksum and timings { uploadMs, submitMs, waitMs, downloadMs, cleanupMs, totalMs, computeNs }",
    "timestamp-query flag (computeNs=0 when unavailable; never estimated)",
    "real gpuComputeDispatch/gpuComputeReduce route verification checksums",
  ],
  crossover: [
    "elements 4096/65536/1048576/4194304",
    "webgpuTotalMs vs referenceTotalMs measured by gpuComputeProfile",
    "chosen route and selected route verified by real dispatch/reduce checksums",
  ],
  draw: [
    "logical texture slice (128x128+ under forced small effective limit, seam pixels)",
    "atlas/>32MiB font/>4096 scalars/Chinese pixels",
    "2 instanced triangles with transforms/colors pixel checks",
    "resource textureGeneration/drawFence/retiredTilesPending deferred destroy",
    "browser device.lost promise observation and rebuilt frame pixel/SHA-256",
    "alpha blend, depth test, occlusion pixel checks",
  ],
  display: [
    "front/background queue separation, 3-surface rotation 0-1-2-0, 2 independent outputs, damage union, old-frame discard feedback",
    "2K 2560x1440 max 2560x1600 resolution probes and resolution changes",
    "60 s mixed scroll/input/window at 2560x1440: frameIntervalMs p50/p95/p99/max, submitMs p50/p95/p99/max, droppedFrameRatio, firstFrameMs, fps, readbacksBytes=0, copiesBytes=0 steady, raw sample arrays + SHA-256",
    "2K triple-buffer three-surface rotation 60 s >=30 fps",
    "high refresh rAF cadence detectedHz/frameIntervalMs; report 120 Hz if panel supports it",
  ],
  softwareFallback: [
    "separate ?mode=software / GPU-disabled report kind=software-fallback",
    "basic CPU reference draw, compute rejected UNSUPPORTED, display swapchain, input and CJK font checks",
    "never mixed into hardware verdict",
  ],
};

export const plan = {
  kind: "g1-g3-hardware-slot-plan",
  status: "pending-external-hardware-slot",
  acceptanceMaxResolution: { width: ACCEPTANCE_MAX_WIDTH, height: ACCEPTANCE_MAX_HEIGHT },
  note: "Real browser/WebGPU 2K (2560x1440, max 2560x1600) hardware evidence must be captured on an external hardware slot; this workspace has no browser/GPU slot. Values are never fabricated; missing capability is reported as an explicit failure.",
  commands: {
    showPlan: "node Toolchain/g3-hardware-slot.mjs --plan",
    serveHarness: "node Toolchain/g3-hardware-slot.mjs --serve --port 4178 --out dev/Debug/ZAP-Rewrite/20261220-w36-g1/browser-g1-g3-report.json",
    headedBrowser: "Open http://127.0.0.1:4178/?seconds=60 in foreground Chrome/Edge on the external hardware slot (window <= 2560x1600); the page POSTs the measured report to /__report.",
    softwareFallback: "Open http://127.0.0.1:4178/?mode=software in a separate GPU-disabled profile/window; it emits kind=software-fallback.",
  },
  requiredMetrics,
  passCriteria: [
    "adapter.ok === true, adapter.hardwareAdapter === true and adapter.isFallbackAdapter !== true",
    "fonts.ok === true with fontBytes > 32 MiB, fontDrawScalars > 4096, atlas/Chinese pixel samples matched",
    "compute.ok === true with elements >= 1048576 and all dispatch/reduce ops matching checksums with real timings",
    "crossover.ok === true with 4096/65536/1048576/4194304 profiles and verified chosen routes",
    "draw.ok === true (slice/atlas/instances/resourceFence/deviceLoss/rasterSemantics each ok)",
    "display.swapchain.ok === true; mixed60s.ok === true (2560x1440, elapsed >= duration, readbacksBytes=0, copiesBytes=0, no errors); tripleBuffer2K.ok === true (3 surfaces, >=30 fps); highRefresh120.ok === true (measurement valid; meets120 reported when panel supports 120 Hz)",
    "hardware verdict excludes software fallback report; softwareFallback.ok is reported separately only for ?mode=software",
  ],
  pending: [
    "real browser + WebGPU hardware adapter execution",
    "2K (2560x1440, max 2560x1600) real frame draw/present, 60 s mixed workload and triple-buffer metrics",
    "real browser device.lost/rebuild evidence",
    "external hardware evidence capture (saved measured JSON report + browser/GPU/driver/OS details)",
  ],
};

export function parseArgs(argv) {
  const options = { mode: null, port: 4178, out: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--plan" || arg === "--checklist") {
      options.mode = "plan";
    } else if (arg === "--serve") {
      options.mode = "serve";
    } else if (arg === "--help" || arg === "-h") {
      options.mode = "help";
    } else if (arg === "--port") {
      const value = Number(argv[index + 1]);
      if (!Number.isInteger(value) || value < 1 || value > 65535) {
        throw new Error("--port must be an integer 1..65535");
      }
      options.port = value;
      index += 1;
    } else if (arg === "--out") {
      const value = argv[index + 1];
      if (typeof value !== "string" || value.length === 0) {
        throw new Error("--out requires a file path");
      }
      options.out = value;
      index += 1;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (options.mode === null) options.mode = "help";
  return options;
}

export function htmlPage() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>ZerOS G1/G3 2K Hardware Slot Harness</title>
  <style>
    body { font-family: ui-monospace, Consolas, monospace; margin: 16px; background: #101722; color: #d8e2f0; }
    h1 { font-size: 18px; margin: 0 0 8px; }
    #toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 8px 0 12px; }
    button { background: #1d2b3d; color: #d8e2f0; border: 1px solid #37506d; padding: 6px 10px; cursor: pointer; }
    #status { color: #9fd3ff; margin: 8px 0; }
    #stageWrap { background: #06090d; border: 1px solid #29384b; padding: 4px; margin-bottom: 12px; overflow: auto; }
    #stage { display: block; width: 92%; max-height: 84vh; height: auto; background: #000; image-rendering: pixelated; }
    pre { white-space: pre-wrap; word-break: break-word; background: #0b1119; border: 1px solid #29384b; padding: 12px; max-height: 70vh; overflow: auto; }
  </style>
</head>
<body>
  <h1>ZerOS G1/G3 2K external hardware-slot harness</h1>
  <div id="toolbar">
    <button id="download" type="button">Download JSON</button>
    <button id="copy" type="button">Copy JSON</button>
    <span>Report globals: <code>__G1_G3_HARDWARE_REPORT__</code> / <code>__G3_HARDWARE_REPORT__</code></span>
  </div>
  <div id="status">loading...</div>
  <div id="stageWrap"><canvas id="stage" width="640" height="360"></canvas></div>
  <p>Measures this browser's real WebGPU adapter: 1M compute + crossover, logical texture slicing, atlas/>32MiB font/>4096 glyphs/CJK, instances, device.lost rebuild, 2K 60 s mixed/triple-buffer and high refresh cadence. Add <code>?seconds=60</code> (default 60) or <code>?mode=software</code> for the separate GPU-disabled fallback report. The page auto-saves the measured report to the local server via POST /__report.</p>
  <pre id="report">{}</pre>
  <script type="module" src="/harness.js"></script>
</body>
</html>`;
}

export async function buildHarnessPage(repoDir = repo, entry = path.join(here, "g3-hardware-slot-page.mjs")) {
  const result = await build({
    entryPoints: [entry],
    absWorkingDir: repoDir,
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    target: "es2022",
    logLevel: "silent",
  });
  const file = result.outputFiles?.[0];
  if (file === undefined) {
    throw new Error("esbuild produced no harness bundle");
  }
  return file.text;
}

function collectMeta(repoDir = repo) {
  let head = null;
  let dirty = null;
  try {
    head = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10000,
    }).trim();
    const status = execFileSync("git", ["-C", repoDir, "status", "--porcelain"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10000,
    });
    dirty = status.trim().length > 0;
  } catch {
    head = null;
    dirty = null;
  }
  return {
    available: head !== null && dirty !== null,
    head,
    dirty,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    time: new Date().toISOString(),
  };
}

function readBody(request, limitBytes = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    request.on("data", (chunk) => {
      total += chunk.length;
      if (total > limitBytes) {
        reject(new Error("report body exceeds limit"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

export async function createHarnessServer(options = {}) {
  const repoDir = options.repoDir ?? repo;
  const bundle = options.bundle ?? await buildHarnessPage(repoDir);
  const outPath = options.outPath === null || options.outPath === undefined
    ? null
    : path.resolve(options.outPath);
  const meta = options.meta ?? collectMeta(repoDir);
  const log = options.log ?? ((line) => process.stdout.write(`${line}\n`));
  const savedPaths = [];
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const headers = {
      "cross-origin-opener-policy": "same-origin",
      "cross-origin-embedder-policy": "require-corp",
      "cache-control": "no-store",
    };
    if (request.method === "POST" && url.pathname === "/__report") {
      void (async () => {
        try {
          const body = await readBody(request);
          const report = JSON.parse(body);
          if (typeof report !== "object" || report === null || Array.isArray(report)) {
            response.writeHead(400, { ...headers, "content-type": "application/json; charset=utf-8" });
            response.end(JSON.stringify({ ok: false, error: "report must be a JSON object" }));
            return;
          }
          const target = outPath ?? path.join(os.tmpdir(), `g1-g3-hardware-report-${String(Date.now())}.json`);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, "utf8");
          savedPaths.push(target);
          log(`saved G1/G3 hardware-slot report: ${target}`);
          response.writeHead(200, { ...headers, "content-type": "application/json; charset=utf-8" });
          response.end(JSON.stringify({ ok: true, path: target, bytes: Buffer.byteLength(JSON.stringify(report)) }));
        } catch (error) {
          response.writeHead(400, { ...headers, "content-type": "application/json; charset=utf-8" });
          response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
        }
      })();
      return;
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { ...headers, "content-type": "text/plain; charset=utf-8" });
      response.end("method not allowed");
      return;
    }
    if (url.pathname === "/") {
      response.writeHead(200, { ...headers, "content-type": "text/html; charset=utf-8" });
      response.end(htmlPage());
      return;
    }
    if (url.pathname === "/harness.js") {
      response.writeHead(200, { ...headers, "content-type": "text/javascript; charset=utf-8" });
      response.end(bundle);
      return;
    }
    if (url.pathname === "/meta.json") {
      response.writeHead(200, { ...headers, "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify(meta));
      return;
    }
    if (url.pathname === "/__health") {
      response.writeHead(200, { ...headers, "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ ok: true, outPath, savedCount: savedPaths.length }));
      return;
    }
    response.writeHead(404, { ...headers, "content-type": "text/plain; charset=utf-8" });
    response.end("not found");
  });
  const port = options.port ?? 4178;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, options.host ?? "127.0.0.1", resolve);
  });
  const address = server.address();
  const actualPort = typeof address === "object" && address !== null ? address.port : port;
  return {
    server,
    port: actualPort,
    outPath,
    bundle,
    meta,
    savedPaths,
    url: `http://127.0.0.1:${String(actualPort)}/`,
    close: () => new Promise((resolve) => {
      if (typeof server.closeAllConnections === "function") server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

async function serve(options) {
  const harness = await createHarnessServer({
    port: options.port,
    outPath: options.out === null ? null : path.resolve(process.cwd(), options.out),
  });
  process.stdout.write(`G1/G3 hardware-slot harness ready: ${harness.url}?seconds=60\n`);
  process.stdout.write(`Report extraction: POST /__report -> ${harness.outPath ?? "(temp file; use --out to choose path)"}\n`);
  process.stdout.write("Open it in foreground Chrome/Edge with hardware WebGPU (window at most 2560x1600); Ctrl+C to stop.\n");
  process.stdout.write(`${harness.url}?mode=software for the separate GPU-disabled fallback report.\n`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.mode === "plan") {
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
    return;
  }
  if (options.mode === "help") {
    process.stdout.write(
      "usage:\n  node Toolchain/g3-hardware-slot.mjs --plan\n  node Toolchain/g3-hardware-slot.mjs --serve [--port 4178] [--out report.json]\n",
    );
    return;
  }
  await serve(options);
}

const invokedPath = process.argv[1] === undefined ? null : pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedPath === import.meta.url) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
