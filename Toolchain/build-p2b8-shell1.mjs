import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildZapImage } from "./zap-image.mjs";

/* P2b-8 1/1 baseline shell: unmodified sh compiled for core 1. */
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const compiler = path.join(repo, "Compiler", "ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
const user = path.join(repo, "ZerOS-PRO", "Resource", "User");
const lib = path.join(repo, "Compiler", "ObrCompiler", "lib");
const root = path.join(repo, "ZerOS-PRO", "Hardware", "Nas", "Root");
const temp = path.join(repo, "dev", "Temp", "p2b8-shell1");
const includes = [
  user,
  lib,
  path.join(repo, "ZerOS-PRO", "Hardware", "Memory"),
  path.join(repo, "ZerOS-PRO", "Hardware", "Motherboard"),
];
fs.mkdirSync(temp, { recursive: true });
let source = fs.readFileSync(path.join(user, "sh.obr"), "utf8");
source = source.replace(
  "  runScript(home, total);\n",
  "  runScript(home, total);\n  long benchWarm = 0L;\n  while (benchWarm < 200L) {\n    obr::sys::getpid();\n    benchWarm = benchWarm + 1L;\n  }\n  obr::sys::invoke(0x7DL, 1L, 1L, 0L, 0L, 0L, 0L);\n  obr::sys::invoke(0x7DL, 3L, 0L, 0L, 0L, 0L, 0L);\n  long benchSample = 0L;\n  while (benchSample < 5L) {\n    long benchIndex = 0L;\n    while (benchIndex < 1000L) {\n      obr::sys::getpid();\n      benchIndex = benchIndex + 1L;\n    }\n    obr::sys::invoke(0x7EL, benchSample, 0L, 0L, 0L, 0L, 0L);\n    benchSample = benchSample + 1L;\n  }\n  obr::sys::invoke(0x7DL, 4L, 0L, 0L, 0L, 0L, 0L);\n  obr::sys::invoke(0x7FL, 0L, 0L, 0L, 0L, 0L, 0L);\n",
);
const sourcePath = path.join(temp, "sh.p2b8.1.obr");
fs.writeFileSync(sourcePath, source, "utf8");
const stem = path.join(temp, "sh.p2b8.1");
const result = spawnSync(compiler, [
  sourcePath,
  path.join(user, "P2b8", "obr.sys.obr"),
  path.join(lib, "obr.text.obr"),
  "-slot", "1",
  "-zap",
  ...includes.flatMap((dir) => ["-I", dir]),
  "-o", stem,
], { encoding: "utf8" });
if (result.status !== 0) {
  process.stderr.write(result.stderr || result.stdout || "sh.p2b8.1 compile failed\n");
  process.exit(result.status ?? 1);
}
const image = buildZapImage(fs.readFileSync(`${stem}.zap`, "utf8"), { abiHash: Buffer.alloc(16) });
const output = path.join(root, "os", "sh.p2b8.1");
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, image);
const digest = crypto.createHash("sha256").update(image).digest("hex");
process.stdout.write(`p2b8-shell1 bytes=${String(image.length)} sha256=${digest}\n`);
