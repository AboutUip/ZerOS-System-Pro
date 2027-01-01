/** Exercise the Obr image validator used by Boot/Load and the guest loader. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { compilerTool, loadHardware, p, repo } from "./Build/CheckRuntime.mjs";
import { kernelZbinArgs } from "./Build/Plan.mjs";
import { imageBudgetOctets, inspectImageBytes } from "./image-contract-host.mjs";
import { buildLibraryPayload, buildRoleExecutable, MATRIX_SIZES_MIB, MIB } from "./zbin-load-fixtures.mjs";

const work = fs.mkdtempSync(path.join(process.env.ZEROS_BUILD_TEST_TMP || os.tmpdir(), "l60-boot-install-"));
try {
  const object = path.join(work, "imagecheck.zlo");
  const executable = path.join(work, "imagecheck.zbin");
  const exec = path.join(p.product, "Kernel", "Exec");
  const options = { stdio: "inherit", timeout: 90000 };
  execFileSync(compilerTool("obrc"), [path.join(exec, "imagecheck.obr"), "-c", ...kernelZbinArgs,
    "-I", exec, "-I", path.join(p.product, "Kernel", "Mm"), "-I", p.memory, "-I", p.lib, "-o", object], options);
  assert.equal(inspectImageBytes(fs.readFileSync(object), { role: "any" }).kind, 4);
  execFileSync(compilerTool("obrld"), [object, "--entry", "imagecheckValidAt", "-o", executable], options);
  const validator = fs.readFileSync(executable);
  assert.equal(inspectImageBytes(validator, { role: "exec" }).kind, 1);

  const { Runtime } = await loadHardware();
  const ctx = { repo, workDir: work, tool: compilerTool("zbin-tool"), counter: 0 };
  const budget = BigInt(imageBudgetOctets());
  assert.equal(budget, 64n * MIB);
  const fixture = buildRoleExecutable(ctx, inspectImageBytes, "kernel", 2n * MIB).bytes;
  const section = inspectImageBytes(fixture, { role: "exec" }).zbin.sections.find(({ type }) => type === 1);
  const end = Number(section.offset + section.fileSize);
  const halt = fixture.subarray(end - 16, end);
  const inputAddress = 0x10000000n;
  const returnAddress = 0x30000000n;
  function guestCheck(bytes, role, status, size = bytes.length) {
    const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const runtime = new Runtime.Hardware.Cpu.ZbinRuntime({ extraMappings: [{
      kind: "bridge", start: inputAddress, length: BigInt(bytes.length), readable: true, writable: false,
      read(offset, width) {
        const byte = Number(offset);
        if (width === 8) return data.getBigUint64(byte, true);
        if (width === 4) return BigInt(data.getUint32(byte, true));
        if (width === 2) return BigInt(data.getUint16(byte, true));
        assert.equal(width, 1);
        return BigInt(data.getUint8(byte));
      },
    }, { start: returnAddress, memory: halt, readable: true, writable: false, executable: true }] });
    const { core } = runtime.loadExecutable(validator, { addressSpace: { start: 0x1000n, end: inputAddress } });
    core.setRegister(1, inputAddress);
    core.setRegister(2, BigInt(size));
    core.setRegister(3, BigInt(role));
    core.setRegister(62, returnAddress);
    const result = core.runSlice(1000000);
    assert.equal(result.kind, "halt", result.fault?.message);
    assert.equal(BigInt.asIntN(64, core.getRegister(0)), status, `Obr imagecheck role=${role} size=${size}`);
  }

  for (const mib of MATRIX_SIZES_MIB) {
    const target = BigInt(mib) * MIB;
    for (const [name, role] of [["kernel", 1], ["user", 1], ["ap", 1], ["driver", 3], ["library", 2]]) {
      const { bytes } = name === "library"
        ? buildLibraryPayload(ctx, inspectImageBytes, target)
        : buildRoleExecutable(ctx, inspectImageBytes, name, target);
      guestCheck(bytes, role, 0n);
      if (role !== 1) guestCheck(bytes, 1, -8n);
      if (mib === 64) {
        const over = Buffer.from(bytes);
        const dataSection = inspectImageBytes(bytes, { role: "any" }).zbin.sections.find((item) => item.type === 3);
        over.writeBigUInt64LE(dataSection.memorySize + 1n, 64 + dataSection.index * 48 + 24);
        guestCheck(over, role, -7n);
      }
    }
  }
  guestCheck(fixture.subarray(0, -1), 1, -8n);
  guestCheck(Buffer.concat([fixture, Buffer.alloc(1)]), 1, -8n);
  guestCheck(fixture, 1, -7n, Number(budget + 1n));
  console.log("l60-boot-install: real freestanding Obr imagecheck; 20 exact boundary/role cases; wrong-role, truncated, trailing and oversized ZBIN rejected");
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
