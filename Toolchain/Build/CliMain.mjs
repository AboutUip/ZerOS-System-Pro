import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Older Node versions canonicalize the module URL, but can leave argv[1] as an alias. */
export function isCliMain(meta, entry = process.argv[1]) {
  if (typeof meta.main === "boolean") return meta.main;
  // In eval/print mode argv[1] is an argument to the snippet, not an entry file.
  if (!entry || process.execArgv.some(arg => /^(?:-e|-p|--eval|--print)(?:=|$)/.test(arg))) return false;
  try {
    return realpathSync.native(entry) === realpathSync.native(fileURLToPath(meta.url));
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  }
}
