import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildZapImage } from "./zap-image.mjs";

/* P2b-8 shell variant: after /etc/rc, run `smp`, which spawns the real
   per-core `true` user task on cores 1,2,4..7 and waits for each exit. */
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const compiler = path.join(repo, "Compiler", "ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
const user = path.join(repo, "ZerOS-PRO", "Resource", "User");
const lib = path.join(repo, "Compiler", "ObrCompiler", "lib");
const root = path.join(repo, "ZEROS-PRO", "Hardware", "Nas", "Root");
const temp = path.join(repo, "dev", "Temp", "p2b8-shell");
const includes = [
  user,
  lib,
  path.join(repo, "ZerOS-PRO", "Hardware", "Memory"),
  path.join(repo, "ZerOS-PRO", "Hardware", "Motherboard"),
];
fs.mkdirSync(temp, { recursive: true });

let source = fs.readFileSync(path.join(user, "sh.obr"), "utf8");
const smp = `deRfun runSmp(long home): long {
  long bad = 0L;
  long spawned = 0L;
  long core = 1L;
  while (core < 5L) {
    if (core != 3L) {
      long base = home + 16384L;
      if (core == 1L) {
        obr::text::put(base, "/boot/p2b8/bin/1/smpcoord4");
      } else {
        obr::text::put(base, "/boot/p2b8/bin/1/smpbench");
        memory::storeOctet(48L + core, base + 64L + 15L * 8L);
      }
      long pid = obr::sys::spawnAt(home, base, -1L, -1L, core);
      if (pid < 0L) {
        bad = bad + 1L;
        obr::sys::puts(2L, home, "smp spawn failed\\n");
      } else {
        spawned = spawned + 1L;
      }
    }
    core = core + 1L;
  }
  /* 交给 core1 coordinator：它等 core3 空出后补 spawn、arm、采样、落盘。 */
  obr::sys::exit(bad == 0L ? 0L : 1L);
  return bad;
}

`;
source = source.replace("deRfun runCommand(long home, long words", smp + "deRfun runCommand(long home, long words");
source = source.replace(
  "  runScript(home, total);\n",
  "  runScript(home, total);\n  if (runSmp(home) != 0L) {\n    obr::sys::exit(1L);\n  }\n",
);
const sourcePath = path.join(temp, "sh.p2b8.4.obr");
const stem = path.join(temp, "sh.p2b8.4");
fs.writeFileSync(sourcePath, source, "utf8");
const result = spawnSync(compiler, [
  sourcePath,
  path.join(user, "P2b8", "obr.sys.obr"),
  path.join(lib, "obr.text.obr"),
  "-slot", "3",
  "-zap",
  ...includes.flatMap((dir) => ["-I", dir]),
  "-o", stem,
], { encoding: "utf8" });
if (result.status !== 0) {
  process.stderr.write(result.stderr || result.stdout || "sh.p2b8 compile failed\n");
  process.exit(result.status ?? 1);
}
const image = buildZapImage(fs.readFileSync(`${stem}.zap`, "utf8"), { abiHash: Buffer.alloc(16) });
const output = path.join(root, "os", "sh.p2b8.4");
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, image);
const digest = crypto.createHash("sha256").update(image).digest("hex");
process.stdout.write(`p2b8-shell bytes=${String(image.length)} sha256=${digest}\n`);
