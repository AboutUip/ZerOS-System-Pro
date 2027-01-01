import { createHash } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { syncPrivateDirectory } from "./nas-host-persistence.mjs";
import { NasStatusOk, NasStatusNotFound, NasStatusIo, NasStatusLost,
  NasStatusBadArgument, NasStatusDenied, NasStatusResource } from "./nas-frame.mjs";

export const PrivateMetadataName = ".zeros-private.json";
export const ImageCacheMetadataName = `${PrivateMetadataName}.cache`;
const MaxBytes = 4096;
const MaxRecords = 8;

function validId(uid) {
  return Number.isInteger(uid) && uid >= 0 && uid <= 0xffffffff;
}

function validField(field, minBytes = 1) {
  if (typeof field !== "string" || field.length < 4 || field.length > 5464) return false;
  const bytes = Buffer.from(field, "base64");
  return bytes.length >= minBytes && bytes.length <= MaxBytes && bytes.toString("base64") === field;
}

function serialize(records) {
  const checksum = createHash("sha256").update(JSON.stringify(records)).digest("hex");
  return `${JSON.stringify({ version: 1, records, checksum })}\n`;
}

/* The trusted local volume has one canonical representation. No sidecar
   parsing error, including a decoder exception, may reach a diagnostic. */
async function readRecords(target, minScopeBytes) {
  let file;
  let exists = false;
  try {
    const info = await fs.lstat(target, { bigint: true });
    exists = true;
    if (!info.isFile() || info.nlink !== 1n) return null;
    file = await fs.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = await file.stat({ bigint: true });
    if (opened.ino !== info.ino || opened.dev !== info.dev || opened.nlink !== 1n) return null;
    const raw = await file.readFile();
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
    const { version, records } = JSON.parse(text);
    if (version !== 1 || !Array.isArray(records) || serialize(records) !== text) return null;
    const subjects = new Map();
    for (const entry of records) {
      if (Object.keys(entry).join(",") !== "uid,scope,value" || !validId(entry.uid)
          || !validField(entry.scope, minScopeBytes) || !validField(entry.value)) return null;
      const scopes = subjects.get(entry.uid) ?? new Set();
      if (scopes.size >= MaxRecords || scopes.has(entry.scope)) return null;
      scopes.add(entry.scope);
      subjects.set(entry.uid, scopes);
    }
    return { records, identity: opened };
  } catch (error) {
    return error?.code === "ENOENT" && !exists ? { records: [], identity: null } : null;
  } finally {
    await file?.close().catch(() => {});
  }
}

export async function privateRecord(base, request, authorized, writeAtomic, injectFault) {
  if (!authorized) return { status: NasStatusDenied };
  const { uid, action, scope, value } = request;
  const cache = action === 4 || action === 5;
  const write = action === 2 || action === 5;
  const minScopeBytes = cache ? 33 : 1;
  if (!validId(uid) || !Number.isInteger(action) || action < 0 || action > 5
      || !(scope instanceof Uint8Array) || !(value instanceof Uint8Array)
      || scope.length > MaxBytes || value.length > MaxBytes
      || (action === 0 ? scope.length !== 0 : scope.length < minScopeBytes)
      || write !== (value.length > 0)) {
    return { status: NasStatusBadArgument };
  }
  // The supervisor supplies the complete prefixed scope and UID. Neither is a host path.
  const target = path.join(base, cache ? ImageCacheMetadataName : PrivateMetadataName);
  const current = await readRecords(target, minScopeBytes);
  if (current === null) return { status: NasStatusIo };
  const { records, identity } = current;
  if (action === 0) return { status: NasStatusOk, dataBytes: Buffer.alloc(0) };
  const name = Buffer.from(scope).toString("base64");
  const index = records.findIndex((entry) => entry.uid === uid && entry.scope === name);
  if (!write && index < 0) return { status: NasStatusNotFound };
  if (action === 1 || action === 4) return { status: NasStatusOk, dataBytes: Buffer.from(records[index].value, "base64") };
  if (cache) {
    // Store oldest first. Replacement is a new write; reads never change order.
    if (index >= 0) records.splice(index, 1);
    else if (records.filter((entry) => entry.uid === uid).length >= MaxRecords) {
      records.splice(records.findIndex((entry) => entry.uid === uid), 1);
    }
    records.push({ uid, scope: name, value: Buffer.from(value).toString("base64") });
  } else if (write) {
    if (index < 0 && records.filter((entry) => entry.uid === uid).length >= MaxRecords) {
      return { status: NasStatusResource };
    }
    records[index < 0 ? records.length : index] = { uid, scope: name, value: Buffer.from(value).toString("base64") };
  } else {
    records.splice(index, 1);
  }
  let published = false;
  try {
    const checkTarget = cache ? async () => {
      const next = await fs.lstat(target, { bigint: true }).catch((error) => {
        if (error?.code === "ENOENT") return null;
        throw error;
      });
      if (identity === null ? next !== null : next === null || !next.isFile() || next.nlink !== 1n
          || next.dev !== identity.dev || next.ino !== identity.ino) throw new Error("cache target changed");
    } : undefined;
    const saved = await writeAtomic(target, serialize(records), "privateRecord", () => { published = true; }, checkTarget);
    if (!published) return { status: NasStatusIo };
    await injectFault("privateRecordDirectory");
    if (!saved || (process.platform === "win32" && !await syncPrivateDirectory(base))) return { status: NasStatusLost };
    return { status: NasStatusOk, dataBytes: Buffer.alloc(0) };
  } catch {
    return { status: published ? NasStatusLost : NasStatusIo };
  }
}
