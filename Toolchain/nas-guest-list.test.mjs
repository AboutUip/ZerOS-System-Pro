/**
 * 用系统映像的 ZBIN/ZCP3 编译参数核对客机 NAS list/release 入口。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const scratch = path.resolve(process.env.NAS_TEST_WORK || os.tmpdir());
fs.mkdirSync(scratch, { recursive: true });
const work = fs.mkdtempSync(path.join(scratch, "nas-guest-list-"));
const source = path.join(work, "list.obr");
const image = path.join(work, "list.zbin");
try {
  fs.writeFileSync(source, `#VERSION 2
import obr.sys.nas;
import memory;

deRfun main(): int {
  long snapshot = 0L;
  long next = 0L;
  long ended = 0L;
  long counted = 1052672L;
  memory::store64(1L, counted);
  memory::storeOctet(47L, counted + 8L);
  var[span[byte]] buf = span[byte](1048576L, 4096L);
  long total = 0L;
  long body = 0L;
  long status = obr::nas::listAt(counted, 0L, 0L, 4071L, buf, &snapshot, &next, &ended, &total, &body);
  if (status != 0L) return (int)status;
  if (snapshot < 1L || next < 0L || total < 0L) return 90;
  long kind = 0L;
  long size = 0L;
  long stat = obr::nas::stat64("/", &kind, &size);
  if (stat != 0L || kind != 2L) return 91;
  return (int)obr::nas::release(snapshot);
}
`, "utf8");
  const compiler = process.env.OBRC ?? path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
  const built = spawnSync(compiler, [
    source,
    "-I", path.join(repo, "Compiler/ObrCompiler/lib"),
    "-I", path.join(repo, "ZerOS-PRO/Hardware/Motherboard"),
    "-I", path.join(repo, "ZerOS-PRO/Hardware/Memory"),
    "--freestanding",
    "-o", image,
  ], { encoding: "utf8" });
  assert.equal(built.status, 0, `${built.error ?? ""}\n${built.stdout}\n${built.stderr}`);
  assert.equal(fs.readFileSync(image).subarray(0, 4).toString("ascii"), "ZBIN");
  console.log("nas-guest-list: list/release compiled as a ZCP3 system image");
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
}
