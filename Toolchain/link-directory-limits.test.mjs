/** ZBIN directory growth: the retired 65536 entry ceiling does not carry over. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compilerTool, loadHardware, repo } from "./Build/CheckRuntime.mjs";
import { inspectImageBytes } from "./image-contract-host.mjs";
import { buildZasmFixture } from "./zbin-load-fixtures.mjs";

const work = fs.mkdtempSync(path.join(process.env.ZEROS_BUILD_TEST_TMP || os.tmpdir(), "zbin-directory-"));
const ctx = { repo, workDir: work, tool: compilerTool("zbin-tool"), counter: 0 };
const make = (name, body) => buildZasmFixture(ctx, {
  name, kind: "executable", basePc: "0x0", sites: "1\tdirectory\tentry\n",
  source: [".kind executable", ".entry 0", ".stack 65536", ...body, "halt", ""].join("\n"),
}).bytes;

try {
  const { Runtime } = await loadHardware();
  for (const count of [65535, 65536, 65537]) {
    const exports = make(`exports-${count}`, Array.from({ length: count }, (_, i) => `.export exp${i} code 0 16`));
    assert.equal(inspectImageBytes(exports, { role: "exec" }).zbin.exports.length, count);
    const imports = make(`imports-${count}`, Array.from({ length: count }, (_, i) => `.import imp${i} dependency`));
    assert.equal(inspectImageBytes(imports, { role: "any" }).zbin.imports.length, count);
    assert.throws(() => inspectImageBytes(imports, { role: "exec" }), { code: "ZBIN_MISSING_DEPENDENCY" });
    const relocs = make(`relocs-${count}`, [`.data ${"00".repeat(count * 8)}`, ".export entry code 0 16",
      ...Array.from({ length: count }, (_, i) => `.reloc data ${i * 8} 0 address 0`)]);
    const parsed = inspectImageBytes(relocs, { role: "exec" });
    assert.equal(parsed.zbin.relocations.length, count);
    const image = new Runtime.Hardware.Cpu.ZbinRuntime().loadExecutable(relocs, {
      addressSpace: { start: 0x10000n, end: 0x10000000n },
    });
    const last = image.plan.mappings.find((mapping) => mapping.name === "DATA").address + BigInt((count - 1) * 8);
    assert.equal(image.wordAt(last), 0x10000n, "last relocation is applied");
    assert.equal(image.core.runSlice(10).kind, "halt");

    const bad = Buffer.from(relocs);
    const lastRecord = parsed.zbin.relocations.at(-1);
    bad.writeBigUInt64LE(lastRecord.offset - 8n, Number(lastRecord.fileOffset + 8n));
    assert.throws(() => inspectImageBytes(bad, { role: "exec" }), { code: "ZBIN_REL_OVERLAP" });
    console.log(`link-directory: ${count} exports/imports/relocations accepted; missing import and overlapping relocation rejected`);
  }
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
