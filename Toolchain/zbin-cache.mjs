#!/usr/bin/env node
/**
 * Local inspection/maintenance CLI for the shared ZBIN content-addressed cache.
 *
 * Usage:
 *   node Toolchain/zbin-cache.mjs <path|stats|list|verify|prune|clear>
 *     [--cache-dir <dir>] [--cache-max-bytes <n>] [--json]
 *
 * The cache directory follows the same policy as ZbinSupport: --cache-dir >
 * ZEROS_ZBIN_CACHE_DIR > <repo>/.cache/zbin.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  clearZbinCache,
  listZbinCache,
  pruneZbinCache,
  resolveZbinCacheDir,
  resolveZbinCacheMaxBytes,
  verifyZbinCache,
} from "./Build/ZbinSupport.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");

function usage() {
  process.stdout.write(
    "usage: node Toolchain/zbin-cache.mjs <path|stats|list|verify|prune|clear> " +
      "[--cache-dir <dir>] [--cache-max-bytes <n>] [--json]\n",
  );
}

function parseArgs(argv) {
  const options = {
    command: null,
    cacheDir: null,
    cacheDirSet: false,
    cacheMaxBytes: null,
    cacheMaxBytesSet: false,
    json: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "-h" || arg === "--help") options.help = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--cache-dir" || arg === "--cache-max-bytes") {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${arg} requires a value`);
      index += 1;
      if (arg === "--cache-dir") {
        options.cacheDir = value;
        options.cacheDirSet = true;
      } else {
        options.cacheMaxBytes = value;
        options.cacheMaxBytesSet = true;
      }
    } else if (!arg.startsWith("--") && options.command === null) {
      options.command = arg;
    } else {
      throw new Error(`zbin-cache: unknown argument ${arg}`);
    }
  }
  return options;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function printEntry(entry) {
  if (entry.corrupt) {
    process.stdout.write(`corrupt ${entry.key} ${entry.reason ?? ""}\n`);
    return;
  }
  const names = entry.artifacts.map((artifact) => artifact.name).join(",");
  process.stdout.write(
    `${entry.key} action=${entry.action ?? "?"} target=${entry.target ?? "?"} ` +
      `artifacts=${entry.artifacts.length} bytes=${formatBytes(entry.bytes)} [${names}]\n`,
  );
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help || options.command === null) {
    usage();
    process.exitCode = options.help ? 0 : 2;
    return;
  }
  const cacheDir = resolveZbinCacheDir(repoRoot, {
    cacheDir: options.cacheDirSet ? options.cacheDir : null,
    env: process.env,
  });
  const maxBytes = resolveZbinCacheMaxBytes(
    options.cacheMaxBytesSet ? options.cacheMaxBytes : null,
    { env: process.env },
  );
  if (options.command === "path") {
    if (options.json) process.stdout.write(`${JSON.stringify({ cacheDir })}\n`);
    else process.stdout.write(`${cacheDir}\n`);
    return;
  }
  if (options.command === "stats" || options.command === "list") {
    const listing = await listZbinCache(cacheDir);
    if (options.command === "list") {
      if (options.json) process.stdout.write(`${JSON.stringify(listing, null, 2)}\n`);
      else {
        process.stdout.write(`cache=${cacheDir} entries=${listing.count} corrupt=${listing.corrupt}\n`);
        for (const entry of listing.entries) printEntry(entry);
      }
      return;
    }
    const summary = {
      cacheDir,
      entries: listing.count,
      validManifests: listing.valid,
      corruptManifests: listing.corrupt,
      artifacts: listing.artifacts,
      bytes: listing.bytes,
    };
    if (options.json) process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    else {
      process.stdout.write(
        `cache=${cacheDir} entries=${summary.entries} corrupt=${summary.corruptManifests} ` +
          `artifacts=${summary.artifacts} bytes=${formatBytes(summary.bytes)}\n`,
      );
    }
    return;
  }
  if (options.command === "verify") {
    const result = await verifyZbinCache(cacheDir);
    if (options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else {
      process.stdout.write(
        `cache=${cacheDir} verified=${result.valid} corrupt=${result.corrupt} ` +
          `removedCorrupt=${result.corrupt}\n`,
      );
      for (const detail of result.details) {
        if (detail.status === "ok") continue;
        process.stdout.write(`corrupt ${detail.key} ${detail.reason ?? detail.status}\n`);
      }
    }
    process.exitCode = result.corrupt > 0 ? 1 : 0;
    return;
  }
  if (options.command === "prune") {
    if (maxBytes <= 0) throw new Error("zbin-cache prune requires --cache-max-bytes > 0 or ZEROS_ZBIN_CACHE_MAX_BYTES");
    const result = await pruneZbinCache(cacheDir, maxBytes);
    if (options.json) process.stdout.write(`${JSON.stringify(result)}\n`);
    else process.stdout.write(`pruned files=${result.removed} bytes=${result.bytes} max=${maxBytes}\n`);
    return;
  }
  if (options.command === "clear") {
    if (!fs.existsSync(cacheDir)) {
      const result = { removed: 0, bytes: 0 };
      if (options.json) process.stdout.write(`${JSON.stringify(result)}\n`);
      else process.stdout.write(`cleared cache=${cacheDir} files=0 bytes=0\n`);
      return;
    }
    const result = await clearZbinCache(cacheDir);
    if (options.json) process.stdout.write(`${JSON.stringify(result)}\n`);
    else process.stdout.write(`cleared cache=${cacheDir} files=${result.removed} bytes=${result.bytes}\n`);
    return;
  }
  throw new Error(`zbin-cache: unknown command ${options.command}`);
}

main().catch((error) => {
  process.stderr.write(`zbin-cache: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
