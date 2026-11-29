import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

export function sha256(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

export function hashFile(file) {
  return sha256(fs.readFileSync(file));
}

export function cacheKey(parts) {
  return sha256(JSON.stringify(parts));
}

export function defaultCacheDir(repoRoot) {
  return path.join(repoRoot, ".cache", "obr");
}

export function cachePaths(cacheDir, key) {
  const shard = key.slice(0, 2);
  return {
    object: path.join(cacheDir, shard, `${key}.zlo`),
    meta: path.join(cacheDir, shard, `${key}.json`),
    temp: path.join(cacheDir, shard, `${key}.tmp-${process.pid}-${Date.now()}`),
  };
}

/** 命中时验证对象存在、元数据 key 一致、内容哈希一致；损坏自动当未命中。 */
export async function readCache(cacheDir, key) {
  const paths = cachePaths(cacheDir, key);
  try {
    const meta = JSON.parse(await fsp.readFile(paths.meta, "utf8"));
    if (meta.key !== key) return null;
    const data = await fsp.readFile(paths.object);
    if (meta.sha256 !== sha256(data)) return null;
    return { path: paths.object, meta };
  } catch {
    return null;
  }
}

export async function commitCache(cacheDir, key, tempPath, meta) {
  const paths = cachePaths(cacheDir, key);
  await fsp.mkdir(path.dirname(paths.object), { recursive: true });
  const record = { ...meta, key, sha256: hashFile(tempPath), bytes: fs.statSync(tempPath).size };
  await fsp.writeFile(paths.meta, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  try {
    await fsp.rename(tempPath, paths.object);
  } catch (error) {
    if (error?.code !== "EEXIST" && error?.code !== "EPERM") throw error;
    await fsp.rm(paths.object, { force: true });
    await fsp.rename(tempPath, paths.object);
  }
  return { path: paths.object, meta: record };
}

export async function pruneCache(cacheDir, maxBytes) {
  if (!maxBytes || maxBytes <= 0) return { removed: 0, bytes: 0 };
  const entries = [];
  async function walk(dir) {
    let names = [];
    try {
      names = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of names) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else {
        const stat = await fsp.stat(full);
        entries.push({ full, size: stat.size, at: stat.mtimeMs });
      }
    }
  }
  await walk(cacheDir);
  entries.sort((left, right) => left.at - right.at);
  let total = entries.reduce((sum, entry) => sum + entry.size, 0);
  let removed = 0;
  let bytes = 0;
  for (const entry of entries) {
    if (total <= maxBytes) break;
    await fsp.rm(entry.full, { force: true });
    total -= entry.size;
    removed += 1;
    bytes += entry.size;
  }
  return { removed, bytes };
}
