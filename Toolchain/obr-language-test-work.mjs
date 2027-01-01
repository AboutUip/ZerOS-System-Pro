import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function languageTestWork(prefix) {
  const systemTemp = os.tmpdir();
  // Older Windows compiler builds cannot resolve imports in non-ASCII paths.
  const defaultRoot = process.platform === "win32" && /[^\x00-\x7f]/.test(systemTemp)
    ? fileURLToPath(new URL("../", import.meta.url))
    : systemTemp;
  const root = path.resolve(process.env.OBR_TEST_TMPDIR ?? defaultRoot);
  fs.mkdirSync(root, { recursive: true });
  return fs.mkdtempSync(path.join(root, `${prefix}-`));
}
