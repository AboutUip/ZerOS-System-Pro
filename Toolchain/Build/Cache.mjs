import crypto from "node:crypto";
import fs from "node:fs";

export function sha256(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

export function hashFile(file) {
  return sha256(fs.readFileSync(file));
}
