import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { REPO_ROOT } from "./ztrace-guest.mjs";

/** Give the capture process time to dispose of Chrome/NAS before hard kill. */
export async function runCaptureChild(args, timeout, { stream = false } = {}) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ztrace-child-"));
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, args, {
        cwd: REPO_ROOT, windowsHide: true,
        env: { ...process.env, TMPDIR: scratch, TMP: scratch, TEMP: scratch },
        stdio: stream ? ["ignore", "inherit", "inherit", "ipc"] : ["ignore", "ignore", "ignore", "ipc"],
      });
      let killed = false;
      let force;
      const watchdog = setTimeout(() => {
        killed = true;
        if (child.connected) child.send("stop-capture", () => {});
        force = setTimeout(() => child.kill(), 20000);
      }, timeout);
      let failure;
      child.once("error", error => { failure = error; });
      child.once("close", code => {
        clearTimeout(watchdog);
        clearTimeout(force);
        if (failure) reject(failure);
        else resolve({ code, killed });
      });
    });
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
