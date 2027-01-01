import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const configuredRoot = process.env.ZEROS_GUEST_ROOT;
if (configuredRoot && !path.isAbsolute(configuredRoot)) {
  throw new Error("ZEROS_GUEST_ROOT requires an absolute path");
}
export const DEFAULT_GUEST_ROOT = path.join(REPO_ROOT, "ZerOS-PRO/Hardware/Nas/Root");
export const GUEST_ROOT = configuredRoot ? path.resolve(configuredRoot) : DEFAULT_GUEST_ROOT;
