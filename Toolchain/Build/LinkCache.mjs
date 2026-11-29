import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

export function linkKey(objects, linkFlags, label = "") {
  const hash = crypto.createHash("sha256");
  hash.update("ZLA-link-1\0");
  for (const object of objects) {
    const data = fs.readFileSync(object);
    hash.update(crypto.createHash("sha256").update(data).digest());
  }
  hash.update(JSON.stringify(linkFlags));
  /* 同一组对象可能产出多个路径（例如 nic / nicflat）。标签让缓存条目分开，
     避免两个目标同时写同一个临时文件。 */
  hash.update(label);
  return hash.digest("hex");
}

function paths(cacheDir, key) {
  const dir = path.join(cacheDir, "links", key.slice(0, 2));
  return {
    dir,
    output: path.join(dir, `${key}.bin`),
    meta: path.join(dir, `${key}.json`),
    temp: path.join(dir, `${key}.tmp-${process.pid}-${Date.now()}`),
  };
}

/** 命中时校验产物哈希；缺失/损坏自动当未命中。 */
export async function readLinkCache(cacheDir, key, output) {
  const item = paths(cacheDir, key);
  try {
    const meta = JSON.parse(await fsp.readFile(item.meta, "utf8"));
    if (meta.key !== key) return false;
    const data = await fsp.readFile(item.output);
    const digest = crypto.createHash("sha256").update(data).digest("hex");
    if (meta.sha256 !== digest) return false;
    await fsp.mkdir(path.dirname(output), { recursive: true });
    await fsp.writeFile(output, data);
    return true;
  } catch {
    return false;
  }
}

export async function writeLinkCache(cacheDir, key, output, meta = {}) {
  const item = paths(cacheDir, key);
  await fsp.mkdir(item.dir, { recursive: true });
  await fsp.copyFile(output, item.temp);
  const data = await fsp.readFile(item.temp);
  const record = {
    ...meta,
    key,
    sha256: crypto.createHash("sha256").update(data).digest("hex"),
    bytes: data.length,
  };
  await fsp.writeFile(item.meta, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  try {
    await fsp.rename(item.temp, item.output);
  } catch (error) {
    if (error?.code !== "EEXIST" && error?.code !== "EPERM") throw error;
    await fsp.rm(item.output, { force: true });
    await fsp.rename(item.temp, item.output);
  }
  return record;
}

export async function clearLinkCache(cacheDir) {
  await fsp.rm(path.join(cacheDir, "links"), { recursive: true, force: true });
}
