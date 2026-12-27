/**
 * W22 ZBIN/ZCP3 runtime probe.
 *
 * Generates a real ZBIN executable (CODE/RO/DATA/STR/SYM/REL with two kind-1
 * relocations), loads it through ZbinRuntime/ZbinImage/ImageContract into a
 * read-only image mapping + writable DATA/stack, executes it on Zcp3Core, and
 * prints observable output/state as deterministic JSON.
 */
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const { outputFiles } = await build({
  stdin: {
    contents: `
      import { ZerOS as CoreRoot } from "./Native/Zcp3Core";
      import { ZerOS as RuntimeRoot } from "./Native/ZbinRuntime";
      export const Core = CoreRoot.Hardware.Cpu;
      export const Runtime = RuntimeRoot.Hardware.Cpu;
    `,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "zcp3-probe-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const { Core, Runtime } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);
const { encodeZcp3 } = Core;
const { ZbinRuntime } = Runtime;

function instr(opcode, D = 0, A = 0, B = 0, C = 0, W = 0, I = 0n) {
  return { opcode, D, A, B, C, W, I: BigInt.asUintN(64, BigInt(I)) };
}

function concatParts(...parts) {
  const arrays = parts.map((part) => (part instanceof Uint8Array ? part : Uint8Array.from(part)));
  let total = 0;
  for (const array of arrays) total += array.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const array of arrays) {
    out.set(array, at);
    at += array.length;
  }
  return out;
}

function writeWord(bytes, offset, value) {
  let current = BigInt.asUintN(64, BigInt(value));
  for (let index = 0; index < 8; index += 1) {
    bytes[offset + index] = Number(current & 0xffn);
    current >>= 8n;
  }
}

function u16(value) {
  return Uint8Array.from([value & 0xff, (value >>> 8) & 0xff]);
}

function u64(value) {
  const out = new Uint8Array(8);
  writeWord(out, 0, value);
  return out;
}

function alignUp(value, alignment) {
  const remainder = value % alignment;
  return remainder === 0n ? value : value + (alignment - remainder);
}

function buildZbin({ kind, sections, entry, stackBytes }) {
  const placed = [];
  let cursor = 64n + BigInt(sections.length) * 48n;
  for (const section of sections) {
    const data = section.bytes;
    const alignment = section.type === 1 ? 16n : 1n;
    const offset = alignUp(cursor, alignment);
    const fileSize = BigInt(data.length);
    const memorySize = section.memorySize ?? fileSize;
    const rights = section.type === 1 ? 5n : section.type === 3 ? 3n : 1n;
    placed.push({ type: section.type, data, offset, fileSize, memorySize, rights });
    cursor = offset + fileSize;
  }
  const header = concatParts(
    Uint8Array.from(Buffer.from("ZBIN", "latin1")),
    u16(1),
    u16(kind),
    u64(cursor),
    u64(entry),
    u64(64n),
    u64(BigInt(placed.length)),
    u64(stackBytes),
    u64(0n),
    u64(0n),
  );
  const directory = new Uint8Array(placed.length * 48);
  placed.forEach((section, index) => {
    const at = index * 48;
    writeWord(directory, at, BigInt(section.type));
    writeWord(directory, at + 8, section.offset);
    writeWord(directory, at + 16, section.fileSize);
    writeWord(directory, at + 24, section.memorySize);
    writeWord(directory, at + 32, section.type === 1 ? 16n : 1n);
    writeWord(directory, at + 40, section.rights);
  });
  const parts = [header, directory];
  let position = 64n + BigInt(placed.length) * 48n;
  for (const section of placed) {
    const gap = Number(section.offset - position);
    if (gap > 0) parts.push(new Uint8Array(gap));
    parts.push(section.data);
    position = section.offset + section.fileSize;
  }
  return concatParts(...parts);
}

function strTable(names) {
  const parts = [];
  const offsets = new Map();
  let offset = 0n;
  for (const name of names) {
    const bytes = Uint8Array.from(Buffer.from(name, "utf8"));
    const entry = concatParts(u64(BigInt(bytes.length)), bytes);
    offsets.set(name, offset);
    parts.push(entry);
    offset += BigInt(entry.length);
  }
  return { bytes: concatParts(...parts), offsets };
}

function symEntry(nameOffset, section, offset, size, binding, module) {
  return concatParts(
    u64(nameOffset),
    u64(section),
    u64(offset),
    u64(size),
    u64(binding),
    u64(module),
  );
}

function relEntry(section, offset, symbol, kind, addend) {
  return concatParts(u64(section), u64(offset), u64(symbol), u64(kind), u64(addend));
}

const program = [
  instr(1, 1, 0, 0, 0, 0, 0n), // const r1, I patched to RO "input"
  instr(1, 2, 0, 0, 0, 0, 0n), // const r2, I patched to DATA "output"
  instr(18, 3, 1, 0, 0, 8, 0n), // load r3 = [r1] (21)
  instr(3, 4, 3, 3), // r4 = r3 + r3 (42)
  instr(1, 5, 0, 0, 0, 0, 0x0a4b4f2d3350435an), // "ZCP3-OK\n" little-endian
  instr(19, 0, 2, 5, 0, 8, 8n), // output+8 = ASCII word
  instr(19, 0, 2, 4, 0, 8, 0n), // output+0 = 42
  instr(1, 6, 0, 0, 0, 0, 8n),
  instr(4, 7, 63, 6), // r7 = r63 - 8
  instr(19, 0, 7, 4, 0, 8, 0n), // stack word = 42
  instr(40),
];
const code = concatParts(...program.map((item) => encodeZcp3(item)));
const strings = strTable(["input", "output"]);
const sym = concatParts(
  symEntry(strings.offsets.get("input"), 1, 0n, 8n, 1n, 0n),
  symEntry(strings.offsets.get("output"), 2, 0n, 16n, 1n, 0n),
);
const rel = concatParts(
  relEntry(0, 8, 0, 1, 0),
  relEntry(0, 24, 1, 1, 0),
);
const image = buildZbin({
  kind: 1,
  sections: [
    { type: 1, bytes: code },
    { type: 2, bytes: u64(21n) },
    { type: 3, bytes: new Uint8Array(16), memorySize: 16n },
    { type: 4, bytes: strings.bytes },
    { type: 5, bytes: sym },
    { type: 6, bytes: rel },
  ],
  entry: 0n,
  stackBytes: 4096n,
});

const runtime = new ZbinRuntime();
const inspected = runtime.inspect(image, { role: "exec" });
const installed = runtime.loadExecutable(image, {
  sourceFile: "probe.zasm",
  sourceSites: program.map((_, index) => ({ line: index + 1, function: "probe" })),
});
const run = installed.core.runSlice(1000);
const inputAddress = installed.exportAddress(null, "input");
const outputAddress = installed.exportAddress(null, "output");
const outputBytes = installed.readMemory(outputAddress, 16);
const stackWord = installed.wordAt(installed.stackTop - 8n);
const rights = installed.memory.describeMappings().map((item) => ({
  label: item.label,
  kind: item.kind,
  start: `0x${item.start.toString(16)}`,
  length: item.length.toString(),
  rights: `${item.readable ? "r" : "-"}${item.writable ? "w" : "-"}${item.executable ? "x" : "-"}`,
}));
const summary = {
  ok: true,
  format: inspected.format,
  imageKind: inspected.zbin.kindName,
  imageBytes: image.length,
  imageSha256: crypto.createHash("sha256").update(image).digest("hex"),
  entry: `0x${installed.entry.toString(16)}`,
  stackTop: `0x${(installed.stackTop ?? 0n).toString(16)}`,
  modules: installed.modules.map((module) => module.moduleName ?? "main"),
  moduleOrder: installed.moduleOrder,
  relocationsApplied: installed.relocationPatches,
  relocatedInput: `0x${(inputAddress ?? 0n).toString(16)}`,
  relocatedOutput: `0x${(outputAddress ?? 0n).toString(16)}`,
  runKind: run.kind,
  steps: run.steps,
  retired: installed.core.state().retired,
  registers: {
    r3: installed.core.getRegister(3).toString(),
    r4: installed.core.getRegister(4).toString(),
  },
  outputWord: installed.wordAt(outputAddress).toString(),
  outputBytesHex: Buffer.from(outputBytes).toString("hex"),
  outputText: Buffer.from(outputBytes.subarray(8, 16)).toString("utf8"),
  stackWord: stackWord.toString(),
  cache: runtime.cacheStats(),
  mappings: rights,
};
if (summary.runKind !== "halt" || summary.outputWord !== "42" || summary.stackWord !== "42") {
  console.error(JSON.stringify(summary, null, 2));
  process.exitCode = 1;
} else {
  console.log(JSON.stringify(summary, null, 2));
}
