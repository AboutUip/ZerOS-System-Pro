/** Host and guest agree on executable, library and driver roles; objects/archives are tool inputs only. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { inspectImageBytes } from "./image-contract-host.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const suffix = process.platform === "win32" ? ".exe" : "";
const compiler = path.resolve(process.env.OBRC ?? path.join(repo, "Compiler/ObrCompiler", `obrc${suffix}`));
const archiver = path.resolve(process.env.OBRAR ?? path.join(path.dirname(compiler), `obrar${suffix}`));
const work = fs.mkdtempSync(path.join(os.tmpdir(), "w39-zbin-roles-"));
try {
  const run = (tool, args) => execFileSync(tool, args, { cwd: work, windowsHide: true });
  fs.writeFileSync(path.join(work, "unit.obr"), "#VERSION 2\nexport deRfun main(): int { return 0; }\n");
  const images = new Map();
  for (const [kind, options] of [[1, []], [2, ["-shared"]], [3, ["-driver"]], [4, ["-c"]]]) {
    run(compiler, ["unit.obr", ...options, "-o", `unit-${kind}.zlo`]);
    const image = fs.readFileSync(path.join(work, `unit-${kind}.zlo`));
    assert.equal(inspectImageBytes(image).kind, kind);
    images.set(kind, image);
  }
  run(archiver, ["r", "bundle.zla", "unit-4.zlo"]);
  const archive = fs.readFileSync(path.join(work, "bundle.zla"));
  assert.equal(inspectImageBytes(archive).zbin.members[0].object.kind, 4);
  const truncatedArchive = archive.subarray(0, -1);
  assert.throws(() => inspectImageBytes(truncatedArchive), { code: "ZBIN_TRUNCATED" });
  images.set(5, archive);
  fs.writeFileSync(path.join(work, "probe.obr"), `#VERSION 2
import imagecheck;
import memory;
deRfun main(): int { return (int)imagecheckValidAt(16L, memory::load64(0L), memory::load64(8L)); }
`);
  const execDir = path.join(repo, "ZerOS-PRO/Kernel/Exec");
  run(compiler, ["probe.obr", path.join(execDir, "imagecheck.obr"), "--freestanding", "-I", execDir,
    "-I", path.join(repo, "ZerOS-PRO/Kernel/Mm"), "-I", path.join(repo, "ZerOS-PRO/Hardware/Memory"), "-o", "probe.zbin"]);
  await build({ stdin: { contents: 'export { ZerOS } from "./ZbinRuntime";', sourcefile: "w39-runtime.ts",
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu/Native") }, bundle: true,
  outfile: path.join(work, "runtime.mjs"), format: "esm", platform: "node" });
  const { ZerOS } = await import(pathToFileURL(path.join(work, "runtime.mjs")));
  const probe = fs.readFileSync(path.join(work, "probe.zbin"));
  function validate(bytes, role) {
    const data = Buffer.alloc(bytes.length + 16);
    data.writeBigUInt64LE(BigInt(bytes.length), 0);
    data.writeBigUInt64LE(BigInt(role), 8);
    bytes.copy(data, 16);
    const bridge = { kind: "ram", start: 0n, memory: data, readable: true, writable: false, executable: false };
    const runtime = new ZerOS.Hardware.Cpu.ZbinRuntime({
      addressSpace: { start: 0x10000000000n, end: 0x10100000000n }, extraMappings: [bridge],
    });
    const { core } = runtime.loadExecutable(probe, { supervisor: true });
    const step = core.runSlice(2_000_000);
    assert.equal(step.kind, "halt", step.fault?.message);
    return Number(BigInt.asIntN(32, core.getRegister(0)));
  }
  for (const [kind, image] of images) {
    for (const [role, name] of [[1, "exec"], [2, "library"], [3, "driver"]]) {
      assert.equal(validate(image, role), role === kind ? 0 : -8, `guest kind=${kind} role=${name}`);
      const host = () => inspectImageBytes(image, { role: name, moduleName: "unit" });
      if (role === kind) assert.equal(host().kind, kind);
      else assert.throws(host, { code: kind >= 4 ? "ZBIN_NOT_LOADABLE" : "ZBIN_ROLE" });
    }
  }
  assert.equal(validate(images.get(3).subarray(0, -1), 3), -8, "truncated driver");
  assert.equal(validate(truncatedArchive, 1), -8, "truncated archive is not a runnable image");
  assert.equal(validate(images.get(1), 0), -8, "no untyped guest loader role");
  assert.equal(validate(Buffer.from("5a4e42310100000001000000f4", "hex"), 1), -8, "retired image header");
  console.log("w39-d1close: executed production guest image validator for all 5 ZBIN kinds, wrong roles and malformed inputs");
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
}
