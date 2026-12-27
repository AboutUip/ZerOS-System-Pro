/**
 * B1 item 1 isolation audit: the remaining ZMP1 bit-address protocols must be
 * strictly isolated compatibility adapters, while production byte-u64 paths
 * do not depend on bit math, Cells materialization, or legacy span wrappers.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (relative) => fs.readFileSync(path.join(repo, relative), "utf8");

const unit = read("ZerOS-PRO/Hardware/Memory/Unit/MemoryUnit.ts");
const controller = read("ZerOS-PRO/Hardware/Memory/Controller/MemoryController.ts");
const blockSpan = read("ZerOS-PRO/Hardware/Memory/Structure/BlockSpan.ts");
const compat = read("ZerOS-PRO/Hardware/Memory/Compatibility/Zmp1BitProtocol.ts");
const space = read("ZerOS-PRO/Hardware/Memory/Space/SparseByteSpace.ts");
const byteAddress = read("ZerOS-PRO/Hardware/Memory/Structure/ByteAddress.ts");
const channel = read("ZerOS-PRO/Hardware/Memory/Host/ChannelServer.ts");
const link = read("ZerOS-PRO/Hardware/Motherboard/Host/MemoryLink.ts");
const linearMap = read("ZerOS-PRO/Hardware/Cpu/Map/LinearMap.ts");
const vm = read("ZerOS-PRO/Kernel/Mm/vm.obr");

/* No whole-unit contiguous Cells/backing entry remains on MemoryUnit. */
assert.ok(!unit.includes("public get Cells"), "MemoryUnit must not expose a contiguous Cells getter");
assert.ok(!unit.includes("private backing"), "MemoryUnit must not keep a contiguous backing array");
assert.ok(!unit.includes("new Uint8Array(this.SizeBytes)"), "MemoryUnit must not allocate a whole unit array");
assert.ok(!unit.includes("commit()"), "MemoryUnit must not keep the Cells materialization commit entry");
assert.ok(unit.includes("createSparseByteSpace(4096)"), "MemoryUnit uses 4 KiB sparse page backing");
assert.ok(unit.includes("Compatibility/Zmp1BitProtocol"), "unit bit ports use isolated ZMP1 bit conversion");
assert.ok(unit.includes("splitUnitBitCell") && unit.includes("readBitFromOctet") && unit.includes("writeBitInOctet"));

/* Bit-line ports and clear helpers must go through the compatibility module. */
assert.ok(controller.includes("Compatibility/Zmp1BitProtocol"));
assert.ok(controller.includes("splitLinearBitAddress"));
assert.ok(!controller.includes("gated % 8n") && !controller.includes("gated / 8n"), "controller no longer does raw bit-address division");
assert.ok(!controller.includes("linearBit / 8n") && !controller.includes("linearBit % 8n"), "clear site uses isolated splitter");
assert.ok(compat.includes("byteAddressOfBit") && compat.includes("splitLinearBitAddress") && compat.includes("splitUnitBitCell"));

/* BlockSpan is legacy ZMP1 compatibility and is not imported by byte paths. */
assert.ok(blockSpan.includes("ZMP1 §4.20 兼容层") && blockSpan.includes("兼容边界"));
assert.ok(!space.includes("BlockSpan") && !byteAddress.includes("BlockSpan") && !linearMap.includes("BlockSpan"));
assert.ok(!link.includes("BlockSpan") && !channel.includes("BlockSpan") && !compat.includes("BlockSpan"));
const blockSpanImporters = [];
const walk = (dir) => {
  for (const name of fs.readdirSync(path.join(repo, dir), { withFileTypes: true })) {
    const rel = path.join(dir, name.name).split(path.sep).join("/");
    if (name.isDirectory()) walk(rel);
    else if (/\.(ts|mjs|js)$/.test(name.name)) {
      const text = read(rel);
      if (/from\s+["'][^"']*BlockSpan["']|import\s+[^;]*BlockSpan/.test(text)) blockSpanImporters.push(rel);
    }
  }
};
walk("ZerOS-PRO");
walk("Toolchain");
for (const importer of blockSpanImporters) {
  assert.ok(
    importer === "ZerOS-PRO/Hardware/Memory/Block/MemoryBlock.ts"
      || importer === "ZerOS-PRO/Hardware/Memory/Controller/MemoryController.ts"
      || importer.startsWith("ZerOS-PRO/Hardware/Memory/Test/"),
    `unexpected BlockSpan importer outside ZMP1 compatibility/tests: ${importer}`,
  );
}

/* MemoryLink only exposes byte-u64 span APIs; width-1 channel remains explicit. */
for (const legacy of ["public writeSpan(", "public writeSpans(", "public moveSpan(", "public readSpan(", "public readSpanInto("]) {
  assert.ok(!link.includes(legacy), `legacy bit span adapter still present: ${legacy}`);
  assert.ok(!channel.includes(legacy) && !unit.includes(legacy));
}
assert.ok(link.includes("public writeByteSpan(") && link.includes("public writeByteSpans("));
assert.ok(link.includes("public moveByteSpan(") && link.includes("public readByteSpan(") && link.includes("public readByteSpanInto("));
assert.ok(link.includes("if (width === 1)") && link.includes("return requireByteOfBit(address);"));
assert.ok(!space.includes(".Cells") && !linearMap.includes(".Cells") && !channel.includes(".Cells") && !link.includes(".Cells"));

/* K/Mm copyMove is byte-u64 and has no byte->bit multiplication. */
assert.ok(vm.includes("memory::moveBytes(to, from, count)"));
assert.ok(!vm.includes("memory::move("), "vm.obr no longer calls legacy bit-address memory::move");
assert.ok(!vm.includes("* 8L") && !vm.includes("VmBitShiftLimitBytes"), "copyMove has no byte->bit multiplication or shift-limit constant");
assert.ok(vm.includes("copyMove((long)&dstCell / 8L, (long)&srcCell / 8L, 1L)"), "only remaining /8L is the explicit pointer-to-byte conversion in vmFaultProbe");
assert.ok(read("ZerOS-PRO/Hardware/Memory/memory.mr").includes("deRfun moveBytes("));

console.log(`legacy-bit-isolation: Cells/backing removed, bit ports isolated, BlockSpan importers=${blockSpanImporters.length}, MemoryLink byte spans only, vm.obr byte moveBytes`);
