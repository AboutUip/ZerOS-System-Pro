/** Compiler relocation provenance, for both whole-source and object-linked ZBIN. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { compilerTool, loadHardware } from "./Build/CheckRuntime.mjs";
import { inspectImageBytes } from "./image-contract-host.mjs";

const work = fs.mkdtempSync(path.join(process.env.ZEROS_BUILD_TEST_TMP || os.tmpdir(), "l64-zbin-"));
try {
  // This probe deliberately addresses a fixed mapping outside the installation.
  const source = path.join(work, 'fixed-pointer.obr');
  fs.writeFileSync(source, `deRfun main(): int {
  int n = 7;
  int* p = &n;
  *p = 4;
  if (n != 4) return 2;
  long* cell = (long*)4096L;
  *cell = 42L;
  if (*cell != 42L) return 3;
  long mark = 0x657061637345L;
  if (mark != 0x657061637345L) return 9;
  int color = 0xFFFFFF;
  if (color != 16777215) return 10;
  static var[int] kept = 1;
  int* s = &kept;
  *s = 9;
  if (kept != 9) return 11;
  return 70;
}\n`);
  const full = path.join(work, "full");
  const object = path.join(work, "ptr.zlo");
  const linked = path.join(work, "linked");
  const options = { stdio: "inherit", timeout: 60000 };
  execFileSync(compilerTool("obrc"), [source, "--freestanding", "-o", full], options);
  execFileSync(compilerTool("obrc"), [source, "-c", "--freestanding", "-o", object], options);
  assert.equal(inspectImageBytes(fs.readFileSync(object), { role: "any" }).kind, 4);
  execFileSync(compilerTool("obrld"), [object, "-o", linked], options);

  const { Runtime } = await loadHardware();
  for (const output of [full, linked]) {
    const bytes = fs.readFileSync(output);
    const inspection = inspectImageBytes(bytes, { role: "exec" });
    assert.equal(inspection.format, "ZBIN");
    assert.equal(inspection.kind, 1);
    assert.ok(inspection.zbin.relocations.length > 0, "static and code addresses retain explicit provenance");
    const code = inspection.zbin.sections.find(({ type }) => type === 1);
    const start = Number(code.offset);
    const relocated = new Set(inspection.zbin.relocations.filter(({ sectionType }) => sectionType === code.type)
      .map(({ offset }) => Number(offset)));
    for (const literal of [4096n, 0x657061637345n, 0xffffffn]) {
      assert.ok(Array.from({ length: Number(code.fileSize) / 16 }, (_, index) => index * 16 + 8)
        .some((offset) => bytes.readBigUInt64LE(start + offset) === literal && !relocated.has(offset)),
      `numeric literal ${literal} survives outside relocation entries`);
    }
    for (const base of [0x10000n, 0x40000000n]) {
      const memory = new Uint8Array(8);
      const config = { addressSpace: { start: base, end: base + 0x10000000n } };
      const runtime = new Runtime.Hardware.Cpu.ZbinRuntime({ extraMappings: [
        { start: 4096n, memory, readable: true, writable: true, executable: false },
      ] });
      const image = runtime.loadExecutable(bytes, config);
      assert.equal(image.core.runSlice(1000000).kind, "halt");
      assert.equal(image.core.getRegister(0), 70n);
      assert.equal(new DataView(memory.buffer).getBigUint64(0, true), 42n);
      const missing = new Runtime.Hardware.Cpu.ZbinRuntime().loadExecutable(bytes, config);
      assert.match(missing.core.runSlice(1000000).fault?.message ?? "", /unmapped memory/u);
    }
  }
  console.log("l64-explicit-reloc: full/object ZBIN static relocation and unchanged literals at two load bases; unmapped pointer faults");
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
