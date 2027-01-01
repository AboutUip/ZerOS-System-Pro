/**
 * W22 ZCP3 executor + ZBIN runtime loader regression.
 *
 * Covers:
 * - the 57 registered ZCP3 opcodes/names against InstructionRegistry.md,
 *   strict 16 B encode/decode and located negative decode cases;
 * - 64-bit register/PC/arithmetic/float/branch/link semantics and faults;
 * - RAM/RO/RX/MMIO memory rules, atomics, block instructions with prevalidation;
 * - trapset/trapret/fault/service trap frames, yield/halt, bounded slices and
 *   preemption hooks;
 * - ZbinRuntime installation from ImageContract/ZbinImage plans with readonly
 *   image mappings, relocated ZBIN/ZCP3 execution, content-keyed parse cache,
 *   and atomic library replacement preserving the old image on failure.
 */
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import console from "node:console";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");

async function loadBundle() {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import { ZerOS as CoreRoot } from "./Native/Zcp3Core";
        import { ZerOS as RuntimeRoot } from "./Native/ZbinRuntime";
        export const Core = CoreRoot.Hardware.Cpu;
        export const Runtime = RuntimeRoot.Hardware.Cpu;
      `,
      resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
      sourcefile: "zcp3-exec-entry.ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "es2022",
  });
  const url = "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64");
  return await import(url);
}

const { Core, Runtime } = await loadBundle();
const {
  Zcp3Opcodes,
  Zcp3Status,
  Zcp3Fault,
  Zcp3Memory,
  Zcp3MemoryConfigError,
  Zcp3MemoryAccessError,
  Zcp3Core,
  encodeZcp3,
  decodeZcp3,
  findZcp3Opcode,
} = Core;
const { ZbinRuntime, ZbinRuntimeError } = Runtime;

const U64_MAX = (1n << 64n) - 1n;
const SEED = 0x12345678n;

function instr(opcode, D = 0, A = 0, B = 0, C = 0, W = 0, I = 0n) {
  return {
    opcode,
    D,
    A,
    B,
    C,
    W,
    I: BigInt.asUintN(64, BigInt(I)),
  };
}

function encodeProgram(program) {
  const parts = program.map((item) => encodeZcp3(item));
  const out = new Uint8Array(parts.length * 16);
  for (let index = 0; index < parts.length; index += 1) {
    out.set(parts[index], index * 16);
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

function readWord(bytes, offset) {
  let value = 0n;
  for (let index = 7; index >= 0; index -= 1) {
    value = (value << 8n) | BigInt(bytes[offset + index] ?? 0);
  }
  return value;
}

function writeU32(bytes, offset, value) {
  let current = value >>> 0;
  for (let index = 0; index < 4; index += 1) {
    bytes[offset + index] = current & 0xff;
    current >>>= 8;
  }
}

function readU32(bytes, offset) {
  return (
    ((bytes[offset] ?? 0)
      | ((bytes[offset + 1] ?? 0) << 8)
      | ((bytes[offset + 2] ?? 0) << 16)
      | ((bytes[offset + 3] ?? 0) << 24)) >>> 0
  );
}

function writeBytes(bytes, offset, values) {
  bytes.set(Uint8Array.from(values), offset);
}

function readBytes(bytes, offset, length) {
  return [...bytes.subarray(offset, offset + length)];
}

function expectFault(fn, expected = {}) {
  let caught = null;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof Zcp3Fault, `expected Zcp3Fault, got ${caught?.constructor?.name}: ${caught?.message ?? String(caught)}`);
  if (expected.status !== undefined) {
    assert.equal(caught.status, expected.status, `${caught.message}: status ${caught.statusName} != ${expected.status}`);
  }
  if (expected.statusName !== undefined) assert.equal(caught.statusName, expected.statusName);
  if (expected.code !== undefined) assert.equal(caught.code, expected.code, caught.message);
  if (expected.field !== undefined) assert.equal(caught.field, expected.field, caught.message);
  if (expected.pc !== undefined) assert.equal(caught.pc, expected.pc, caught.message);
  if (expected.address !== undefined) assert.equal(caught.address, expected.address, caught.message);
  if (expected.instructionIndex !== undefined) assert.equal(caught.instructionIndex, expected.instructionIndex);
  if (expected.line !== undefined) assert.equal(caught.source?.line, expected.line, caught.message);
  if (expected.file !== undefined) assert.equal(caught.source?.file, expected.file, caught.message);
  if (expected.fn !== undefined) assert.equal(caught.source?.functionName, expected.fn, caught.message);
  if (expected.mnemonic !== undefined) assert.equal(caught.mnemonic, expected.mnemonic, caught.message);
  if (expected.detailIncludes !== undefined) assert.match(caught.detail, new RegExp(expected.detailIncludes));
  return caught;
}

function expectOutcomeFault(outcome, expected = {}) {
  assert.equal(outcome.kind, "fault", `expected fault outcome, got ${outcome.kind}`);
  assert.ok(outcome.fault instanceof Zcp3Fault);
  if (expected.status !== undefined) assert.equal(outcome.fault.status, expected.status, outcome.fault.message);
  if (expected.statusName !== undefined) assert.equal(outcome.fault.statusName, expected.statusName);
  if (expected.code !== undefined) assert.equal(outcome.fault.code, expected.code, outcome.fault.message);
  if (expected.field !== undefined) assert.equal(outcome.fault.field, expected.field, outcome.fault.message);
  if (expected.pc !== undefined) assert.equal(outcome.fault.pc, expected.pc, outcome.fault.message);
  if (expected.mnemonic !== undefined) assert.equal(outcome.fault.mnemonic, expected.mnemonic, outcome.fault.message);
  if (expected.line !== undefined) assert.equal(outcome.fault.source?.line, expected.line, outcome.fault.message);
  if (expected.file !== undefined) assert.equal(outcome.fault.source?.file, expected.file, outcome.fault.message);
  if (expected.fn !== undefined) assert.equal(outcome.fault.source?.functionName, expected.fn, outcome.fault.message);
  return outcome.fault;
}

const CODE_SIZE = 0x4000;
const DATA_BASE = 0x10000n;
const DATA_SIZE = 0x10000;
const RO_BASE = 0x20000n;
const RO_SIZE = 0x4000;
const STACK_BASE = 0x30000n;
const STACK_SIZE = 0x4000;
const STACK_TOP = STACK_BASE + BigInt(STACK_SIZE);

function makeEnv() {
  const code = new Uint8Array(CODE_SIZE);
  const data = new Uint8Array(DATA_SIZE);
  const ro = new Uint8Array(RO_SIZE);
  const stack = new Uint8Array(STACK_SIZE);
  let device = null;
  let deviceState = null;
  const mappings = [
    { kind: "ram", start: 0n, memory: code, readable: true, writable: false, executable: true, label: "code" },
    { kind: "ram", start: DATA_BASE, memory: data, readable: true, writable: true, executable: false, label: "data" },
    { kind: "ram", start: RO_BASE, memory: ro, readable: true, writable: false, executable: false, label: "ro" },
    { kind: "ram", start: STACK_BASE, memory: stack, readable: true, writable: true, executable: false, label: "stack" },
  ];
  const env = {
    code,
    data,
    ro,
    stack,
    deviceOutput: [],
    installDevice(extra) {
      deviceState = {
        output: [],
        bytes: new Uint8Array(extra.size ?? 64),
        reads: 0,
        writes: 0,
        ...extra,
      };
      device = {
        kind: "device",
        start: extra.start ?? 0x80000n,
        length: BigInt(extra.size ?? 64),
        readable: extra.readable ?? true,
        writable: extra.writable ?? true,
        executable: false,
        label: "mmio",
        read: deviceState.read,
        write: deviceState.write,
      };
      env.deviceOutput = deviceState.output;
      return deviceState;
    },
    memory() {
      const all = [...mappings];
      if (device !== null) all.push(device);
      return new Zcp3Memory(all);
    },
    core(coreOptions = {}) {
      return new Zcp3Core(env.memory(), {
        pc: 0n,
        codeBase: 0n,
        stackTop: STACK_TOP,
        blockBytes: 1024n * 1024n,
        vectors: 16n,
        registers: [0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n,
          0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n,
          0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n,
          0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, STACK_TOP],
        ...coreOptions,
      });
    },
  };
  return env;
}

const coverage = new Set();

function installProgram(env, program) {
  const bytes = encodeProgram(program);
  env.code.set(bytes, 0);
  for (const item of program) coverage.add(item.opcode);
  return bytes;
}

function runProgram(program, options = {}) {
  const env = makeEnv();
  installProgram(env, program);
  if (options.setup !== undefined) options.setup(env);
  const core = env.core(options.coreOptions ?? {});
  if (options.prepare !== undefined) options.prepare(core, env);
  const result = core.runSlice(options.maxSteps ?? 100000, options.hooks ?? {});
  return { env, core, result };
}

function runSingle(instruction, arg = {}) {
  const options = typeof arg === "function" ? { prepare: arg } : arg;
  const env = makeEnv();
  installProgram(env, [instruction]);
  if (options.setup !== undefined) options.setup(env);
  const core = env.core(options.coreOptions ?? {});
  if (options.prepare !== undefined) options.prepare(core, env);
  const outcome = core.step();
  return { env, core, outcome };
}

function expectStatus(outcome, kind) {
  assert.equal(outcome.kind, kind, `expected ${kind}, got ${outcome.kind}${outcome.fault ? `: ${outcome.fault.message}` : ""}`);
}

/* -------------------------------------------------------------------------- */
/* 1. Registry, strict codec, located errors                                  */
/* -------------------------------------------------------------------------- */

{
  const registryMd = fs.readFileSync(
    path.join(repo, "Documents/Protocol/PhysicalHardware/Cpu/InstructionRegistry.md"),
    "utf8",
  );
  const rows = [];
  for (const line of registryMd.split(/\r?\n/)) {
    if (!line.startsWith("|<a id=\"n")) continue;
    const match = /^\|<a id="n(\d+)"><\/a>(\d+)\|`([^`]+)`\|/.exec(line);
    assert.ok(match, `cannot parse registry row: ${line}`);
    rows.push({ anchor: Number(match[1]), code: Number(match[2]), name: match[3] });
  }
  assert.equal(rows.length, 57);
  assert.equal(Zcp3Opcodes.length, 57);
  for (let index = 0; index < 57; index += 1) {
    assert.equal(Zcp3Opcodes[index].opcode, index);
    assert.equal(Zcp3Opcodes[index].opcode, rows[index].code);
    assert.equal(Zcp3Opcodes[index].name, rows[index].name);
  }
  assert.equal(findZcp3Opcode(52)?.name, "trapset");
  assert.equal(findZcp3Opcode(53)?.name, "sum16");
  assert.equal(findZcp3Opcode(54)?.name, "f32op");
  assert.equal(findZcp3Opcode(55)?.name, "f128op");
  assert.equal(findZcp3Opcode(56)?.name, "platform");
  assert.equal(findZcp3Opcode(57), null);

  const exampleBytes = Uint8Array.from([
    0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x2a, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  ]);
  const encodedExample = encodeZcp3(instr(1, 1, 0, 0, 0, 0, 42n));
  assert.deepEqual([...encodedExample], [...exampleBytes]);
  assert.deepEqual(decodeZcp3(encodedExample), instr(1, 1, 0, 0, 0, 0, 42n));

  /* All 57 sample instructions encode/decode byte-roundtrip. */
  for (const info of Zcp3Opcodes) {
    const reg = (mask, value) => ((info.uses & mask) !== 0 ? value : 0);
    const D = reg(Core.Zcp3UsesD, 1);
    const A = reg(Core.Zcp3UsesA, 2);
    const B = reg(Core.Zcp3UsesB, Math.max(info.minB, 3));
    const C = reg(Core.Zcp3UsesC, Math.max(info.minC, 4));
    const W = (info.uses & Core.Zcp3UsesW) !== 0 ? 8 : 0;
    let I = 0n;
    if ((info.uses & Core.Zcp3UsesI) !== 0) {
      if (info.signedI) I = 16n;
      else if (info.name === "const") I = 42n;
      else {
        const low = info.minI;
        const high = info.maxI < 8n ? info.maxI : 8n;
        I = low > 8n ? low : (high < low ? low : 1n);
      }
    }
    const sample = instr(info.opcode, D, A, B, C, W, I);
    const bytes = encodeZcp3(sample);
    assert.equal(bytes.length, 16, `${info.name} encodes 16 bytes`);
    assert.deepEqual(decodeZcp3(bytes), sample, `${info.name} byte roundtrip`);
  }

  for (const badSize of [0, 1, 15, 17]) {
    expectFault(() => decodeZcp3(new Uint8Array(badSize)), {
      status: Zcp3Status.Invalid,
      code: "InvalidInstructionSize",
      field: "-",
    });
  }
  const unknown = new Uint8Array(16);
  unknown[0] = 57;
  expectFault(() => decodeZcp3(unknown), {
    status: Zcp3Status.Unsupported,
    statusName: "UNSUPPORTED",
    code: "UnknownOpcode",
    field: "opcode",
  });
  const reserved = encodeZcp3(instr(0));
  reserved[7] = 1;
  expectFault(() => decodeZcp3(reserved), {
    status: Zcp3Status.Invalid,
    code: "ReservedByteNonZero",
    field: "reserved",
  });
  const badNop = encodeZcp3(instr(0));
  badNop[2] = 1;
  expectFault(() => decodeZcp3(badNop), { status: Zcp3Status.Invalid, code: "NopNonZero", field: "D" });
  const badNopImm = encodeZcp3(instr(0));
  badNopImm[8] = 1;
  expectFault(() => decodeZcp3(badNopImm), { status: Zcp3Status.Invalid, code: "NopNonZero", field: "I" });
  const badReg = encodeZcp3(instr(3, 0, 1, 2));
  badReg[2] = 64;
  expectFault(() => decodeZcp3(badReg), { status: Zcp3Status.Invalid, code: "RegisterOutOfRange", field: "D" });
  const unusedReg = encodeZcp3(instr(3, 1, 2, 3));
  unusedReg[5] = 1;
  expectFault(() => decodeZcp3(unusedReg), { status: Zcp3Status.Invalid, code: "UnusedFieldNonZero", field: "C" });
  const widthNotAllowed = encodeZcp3(instr(3, 1, 2, 3));
  widthNotAllowed[6] = 1;
  expectFault(() => decodeZcp3(widthNotAllowed), { status: Zcp3Status.Invalid, code: "WidthNotAllowed", field: "W" });
  const unusedImm = encodeZcp3(instr(3, 1, 2, 3));
  unusedImm[8] = 1;
  expectFault(() => decodeZcp3(unusedImm), { status: Zcp3Status.Invalid, code: "UnusedFieldNonZero", field: "I" });
  const badWidth = encodeZcp3(instr(18, 1, 2, 0, 0, 8));
  badWidth[6] = 3;
  expectFault(() => decodeZcp3(badWidth), { status: Zcp3Status.Invalid, code: "InvalidWidth", field: "W" });
  expectFault(() => encodeZcp3(instr(33, 1, 2, 3, 4, 0, 0n)), {
    status: Zcp3Status.Invalid,
    code: "FieldConstraint",
    field: "I",
  });
  expectFault(() => encodeZcp3(instr(48, 1, 2, 3, 4, 0, 0n)), {
    status: Zcp3Status.Invalid,
    code: "FieldConstraint",
    field: "I",
  });
  expectFault(() => encodeZcp3(instr(37, 1, 2, 3, 4, 0, 0n)), {
    status: Zcp3Status.Invalid,
    code: "FieldConstraint",
    field: "I",
  });
  expectFault(() => encodeZcp3(instr(50, 1, 2, 3, 4, 0, 6n)), {
    status: Zcp3Status.Invalid,
    code: "FieldConstraint",
    field: "I",
  });
  expectFault(() => encodeZcp3(instr(51, 1, 2, 3, 4, 0, 4n)), {
    status: Zcp3Status.Invalid,
    code: "FieldConstraint",
    field: "I",
  });
  expectFault(() => encodeZcp3(instr(36, 1, 2, 3, 0)), {
    status: Zcp3Status.Invalid,
    code: "FieldConstraint",
    field: "C",
  });
  expectFault(() => encodeZcp3(instr(38, 1, 2, 0, 4)), {
    status: Zcp3Status.Invalid,
    code: "FieldConstraint",
    field: "B",
  });
  expectFault(() => encodeZcp3(instr(2, 1, 64)), {
    status: Zcp3Status.Invalid,
    code: "RegisterOutOfRange",
    field: "A",
  });
  const locatedBytes = encodeZcp3(instr(18, 1, 2, 0, 0, 1));
  locatedBytes[6] = 3;
  const located = expectFault(() => decodeZcp3(locatedBytes, {
    pc: 0x120n,
    instructionIndex: 18,
    source: { file: "demo.obr", line: 77, functionName: "fn" },
  }), {
    status: Zcp3Status.Invalid,
    code: "InvalidWidth",
    field: "W",
    pc: 0x120n,
    instructionIndex: 18,
  });
  assert.match(located.message, /demo\.obr:77/);
  assert.match(located.message, /pc=0x0000000000000120/);
}

/* -------------------------------------------------------------------------- */
/* 2. Integer/register/PC/branch/link semantics and negative faults           */
/* -------------------------------------------------------------------------- */

{
  const { core, result } = runProgram([
    instr(0), // nop
    instr(1, 1, 0, 0, 0, 0, 42n), // const r1=42
    instr(2, 2, 1), // mov r2=r1
    instr(3, 3, 1, 2), // add r3=84
    instr(4, 4, 1, 2), // sub r4=42-42=0
    instr(5, 5, 1, 2), // mul r5=1764
    instr(6, 6, 1, 2), // udiv r6=1
    instr(7, 7, 1, 2), // sdiv r7=1
    instr(8, 8, 1, 2), // rem r8=0
    instr(9, 9, 1, 2), // and r9=42
    instr(10, 10, 1, 2), // or r10=42
    instr(11, 11, 1, 2), // xor r11=0
    instr(12, 12, 1, 2), // shl r12=42<<42? 42 low6=42 -> huge
    instr(13, 13, 1, 2), // shr
    instr(14, 14, 1, 2), // sar
    instr(15, 15, 1, 2), // eq r15=1
    instr(16, 16, 1, 2), // lt r16=0
    instr(17, 17, 1, 2), // ult r17=0
    instr(40),
  ]);
  expectStatus(result, "halt");
  assert.equal(core.getRegister(1), 42n);
  assert.equal(core.getRegister(2), 42n);
  assert.equal(core.getRegister(3), 84n);
  assert.equal(core.getRegister(4), 0n);
  assert.equal(core.getRegister(5), 1764n);
  assert.equal(core.getRegister(6), 1n);
  assert.equal(core.getRegister(7), 1n);
  assert.equal(core.getRegister(8), 0n);
  assert.equal(core.getRegister(9), 42n);
  assert.equal(core.getRegister(10), 42n);
  assert.equal(core.getRegister(11), 0n);
  assert.equal(core.getRegister(12), BigInt.asUintN(64, 42n << 42n));
  assert.equal(core.getRegister(13), 0n);
  assert.equal(core.getRegister(14), 0n);
  assert.equal(core.getRegister(15), 1n);
  assert.equal(core.getRegister(16), 0n);
  assert.equal(core.getRegister(17), 0n);
  assert.equal(core.pc, 19n * 16n);
  assert.equal(result.state.retired, 19);
}

{
  /* A/B/C read old values, D last: add r1,r1,r1 and sibling overwrite order. */
  const { core, result } = runProgram([
    instr(1, 1, 0, 0, 0, 0, 7n),
    instr(3, 1, 1, 1), // r1 = 7+7 = 14
    instr(3, 2, 1, 1), // r2 = 28
    instr(4, 1, 1, 2), // r1 = 14-28 = -14 (wraps)
    instr(40),
  ]);
  expectStatus(result, "halt");
  assert.equal(core.getRegister(1), BigInt.asUintN(64, -14n));
  assert.equal(core.getRegister(2), 28n);
}

{
  /* Signed and unsigned division/remainder, truncation toward zero, modulo arithmetic. */
  const { core, result } = runProgram([
    instr(1, 1, 0, 0, 0, 0, BigInt.asUintN(64, -7n)),
    instr(1, 2, 0, 0, 0, 0, 2n),
    instr(7, 3, 1, 2), // sdiv -7/2 = -3
    instr(6, 4, 1, 2), // udiv huge/2
    instr(8, 5, 1, 2), // rem unsigned
    instr(1, 6, 0, 0, 0, 0, BigInt.asUintN(64, -(1n << 63n))),
    instr(1, 7, 0, 0, 0, 0, U64_MAX),
    instr(7, 8, 6, 7), // INT_MIN / -1 wraps raw 0x8000...
    instr(1, 9, 0, 0, 0, 0, 65n),
    instr(12, 10, 9, 0, 0, 0, 0n), // shift by r0=0 keeps 65
    instr(1, 11, 0, 0, 0, 0, 63n),
    instr(12, 12, 1, 11), // shl by 63
    instr(13, 13, 12, 11), // shr back
    instr(1, 14, 0, 0, 0, 0, BigInt.asUintN(64, -8n)),
    instr(1, 15, 0, 0, 0, 0, 1n),
    instr(14, 16, 14, 15), // sar -8 >> 1 = -4
    instr(1, 17, 0, 0, 0, 0, 5n),
    instr(1, 18, 0, 0, 0, 0, 3n),
    instr(16, 19, 14, 17), // lt signed -8 < 5 = 1
    instr(17, 20, 14, 17), // ult huge < 5 = 0
    instr(40),
  ]);
  expectStatus(result, "halt");
  assert.equal(core.getRegister(3), BigInt.asUintN(64, -3n));
  assert.equal(core.getRegister(4), (U64_MAX - 7n + 1n) / 2n);
  assert.equal(core.getRegister(5), (U64_MAX - 7n + 1n) % 2n);
  assert.equal(core.getRegister(8), 0x8000000000000000n);
  assert.equal(core.getRegister(10), 65n); // shift by 0 when B=0
  assert.equal(core.getRegister(12), 1n << 63n);
  assert.equal(core.getRegister(13), 1n);
  assert.equal(core.getRegister(16), BigInt.asUintN(64, -4n));
  assert.equal(core.getRegister(19), 1n);
  assert.equal(core.getRegister(20), 0n);
}

{
  /* Divide by zero: INVALID, D/PC unchanged, structured fault. */
  for (const opcode of [6, 7, 8]) {
    const { core, outcome } = runSingle(
      instr(opcode, 5, 1, 2),
      (core) => {
        core.setRegister(1, 9n);
        core.setRegister(2, 0n);
        core.setRegister(5, SEED);
      },
    );
    assert.equal(outcome.kind, "fault");
    const fault = expectOutcomeFault(outcome, {
      status: Zcp3Status.Invalid,
      statusName: "INVALID",
      code: "INVALID",
      pc: 0n,
      mnemonic: Zcp3Opcodes[opcode].name,
    });
    assert.match(fault.detail, /zero/);
    assert.equal(core.getRegister(5), SEED);
    assert.equal(core.pc, 0n);
    assert.equal(core.state().faulted, true);
    assert.equal(core.state().halted, true);
  }
}

{
  /* Explicit control-flow program with known indices. */
  const controlProgram = [
    instr(1, 1, 0, 0, 0, 0, 0n), // 0 pc 0x00
    instr(23, 0, 1, 0, 0, 0, 16n), // 1 jz nextPc(0x20)+16=0x30
    instr(1, 2, 0, 0, 0, 0, 99n), // 2 skipped
    instr(24, 0, 1, 0, 0, 0, 16n), // 3 jnz r1=0 not taken -> 0x40
    instr(1, 3, 0, 0, 0, 0, 7n), // 4
    instr(1, 4, 0, 0, 0, 0, 0xB0n), // 5 r4=0xB0 (call target)
    instr(26, 62, 4, 0, 0, 0, 0n), // 6 call r62 = next 0x70, pc=0xB0
    instr(1, 5, 0, 0, 0, 0, 123n), // 7 returned here
    instr(40), // 8
    instr(0), // 9
    instr(0), // 10
    instr(25, 0, 62, 0, 0, 0, 0n), // 11 return via jump r62+0
    instr(40), // 12
  ];
  const { core, result } = runProgram(controlProgram, { maxSteps: 100 });
  expectStatus(result, "halt");
  assert.equal(core.getRegister(2), 0n);
  assert.equal(core.getRegister(3), 7n);
  assert.equal(core.getRegister(5), 123n);
  assert.equal(core.getRegister(62), 7n * 16n);
  assert.equal(core.pc, 9n * 16n);
}

{
  /* Branch target errors happen before call modifies link register. */
  const { core, outcome } = runSingle(
    instr(26, 62, 1, 0, 0, 0, 0n), // call r62, target r1+0
    (core) => {
      core.setRegister(1, 0x101n); // misaligned
      core.setRegister(62, 777n);
    },
  );
  expectOutcomeFault(outcome, { status: Zcp3Status.Fault, statusName: "FAULT", pc: 0n });
  assert.equal(core.getRegister(62), 777n);
  assert.equal(core.pc, 0n);

  const jumpToData = runSingle(
    instr(25, 0, 1, 0, 0, 0, 0n),
    (core) => core.setRegister(1, DATA_BASE),
  );
  expectOutcomeFault(jumpToData.outcome, { status: Zcp3Status.Denied, statusName: "DENIED" });

  const jumpOverflow = runSingle(
    instr(25, 0, 1, 0, 0, 0, 16n),
    (core) => core.setRegister(1, U64_MAX - 8n),
  );
  expectOutcomeFault(jumpOverflow.outcome, { status: Zcp3Status.Overflow, statusName: "OVERFLOW" });

  const jumpMisaligned = runSingle(
    instr(25, 0, 1, 0, 0, 0, 0n),
    (core) => core.setRegister(1, 0x18n),
  );
  expectOutcomeFault(jumpMisaligned.outcome, { status: Zcp3Status.Fault, statusName: "FAULT" });
}

{
  /* PC misalignment, fetch into non-executable, fetch unmapped, decode faults in core. */
  const misaligned = makeEnv();
  const misalignedCore = new Zcp3Core(misaligned.memory(), { pc: 8n });
  const misalignedOutcome = misalignedCore.step();
  expectOutcomeFault(misalignedOutcome, { status: Zcp3Status.Fault, statusName: "FAULT", pc: 8n });
  assert.equal(misalignedCore.pc, 8n);

  const dataFetchCore = new Zcp3Core(makeEnv().memory(), { pc: DATA_BASE });
  expectOutcomeFault(dataFetchCore.step(), { status: Zcp3Status.Denied, statusName: "DENIED", pc: DATA_BASE });

  const unmappedCore = new Zcp3Core(makeEnv().memory(), { pc: 0x90000n });
  expectOutcomeFault(unmappedCore.step(), { status: Zcp3Status.Fault, statusName: "FAULT", pc: 0x90000n });

  const badCode = new Uint8Array(16);
  badCode[0] = 57;
  const decodeEnv = makeEnv();
  decodeEnv.code.set(badCode, 0);
  const decodeCore = new Zcp3Core(decodeEnv.memory(), { pc: 0n, codeBase: 0n });
  expectOutcomeFault(decodeCore.step(), {
    status: Zcp3Status.Unsupported,
    statusName: "UNSUPPORTED",
    code: "UnknownOpcode",
    field: "opcode",
    pc: 0n,
    mnemonic: null,
  });
}

/* -------------------------------------------------------------------------- */
/* 3. Memory widths, readonly/executable mappings, addresses, MMIO, atomics   */
/* -------------------------------------------------------------------------- */

{
  const { core, result, env } = runProgram([
    instr(1, 1, 0, 0, 0, 0, DATA_BASE),
    instr(1, 2, 0, 0, 0, 0, 0x1122334455667788n),
    instr(19, 0, 1, 2, 0, 8, 0n), // store 8 bytes LE
    instr(1, 3, 0, 0, 0, 0, 0x11223344aabbccddn),
    instr(19, 0, 1, 3, 0, 4, 8n), // store low 4 bytes at +8
    instr(18, 4, 1, 0, 0, 1, 0n),
    instr(18, 5, 1, 0, 0, 2, 1n),
    instr(18, 6, 1, 0, 0, 4, 3n),
    instr(18, 7, 1, 0, 0, 8, 8n),
    instr(40),
  ]);
  expectStatus(result, "halt");
  assert.equal(core.getRegister(4), 0x88n);
  assert.equal(core.getRegister(5), 0x6677n);
  assert.equal(core.getRegister(6), 0x22334455n);
  assert.equal(core.getRegister(7), 0xaabbccddn);
  assert.deepEqual(readBytes(env.data, 0, 12), [
    0x88, 0x77, 0x66, 0x55, 0x44, 0x33, 0x22, 0x11,
    0xdd, 0xcc, 0xbb, 0xaa,
  ]);
}

{
  /* Readonly mapping rejects store and keeps bytes; unmapped/gap/overflow faults. */
  const storeRo = runProgram([
    instr(1, 1, 0, 0, 0, 0, RO_BASE),
    instr(1, 2, 0, 0, 0, 0, 0x9999n),
    instr(19, 0, 1, 2, 0, 8, 0n),
    instr(40),
  ], {
    setup(env) {
      writeBytes(env.ro, 0, [1, 2, 3, 4, 5, 6, 7, 8]);
    },
  });
  expectStatus(storeRo.result, "fault");
  expectOutcomeFault({ kind: "fault", fault: storeRo.result.fault }, {
    status: Zcp3Status.Denied,
    statusName: "DENIED",
    pc: 32n,
    mnemonic: "store",
  });
  assert.deepEqual(readBytes(storeRo.env.ro, 0, 8), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(storeRo.core.pc, 32n);

  const storeCode = runSingle(
    instr(19, 0, 1, 2, 0, 8, 0n),
    (core) => {
      core.setRegister(1, 0n);
      core.setRegister(2, 0x55n);
    },
  );
  expectOutcomeFault(storeCode.outcome, { status: Zcp3Status.Denied, statusName: "DENIED" });

  const loadGap = runSingle(
    instr(18, 5, 1, 0, 0, 4, 0n),
    (core) => {
      core.setRegister(1, RO_BASE + BigInt(RO_SIZE) - 2n);
      core.setRegister(5, SEED);
    },
  );
  const gapFault = expectOutcomeFault(loadGap.outcome, { status: Zcp3Status.Fault, statusName: "FAULT" });
  assert.equal(gapFault.address, RO_BASE + BigInt(RO_SIZE));
  assert.equal(loadGap.core.getRegister(5), SEED);

  const loadUnmapped = runSingle(
    instr(18, 5, 1, 0, 0, 8, 0n),
    (core) => {
      core.setRegister(1, 0x90000n);
      core.setRegister(5, SEED);
    },
  );
  expectOutcomeFault(loadUnmapped.outcome, { status: Zcp3Status.Fault, statusName: "FAULT" });
  assert.equal(loadUnmapped.core.getRegister(5), SEED);

  const loadWrap = runSingle(
    instr(18, 5, 1, 0, 0, 1, 1n),
    (core) => {
      core.setRegister(1, U64_MAX);
      core.setRegister(5, SEED);
    },
  );
  expectOutcomeFault(loadWrap.outcome, { status: Zcp3Status.Overflow, statusName: "OVERFLOW" });
  assert.equal(loadWrap.core.getRegister(5), SEED);

  const loadNegative = runSingle(
    instr(18, 5, 1, 0, 0, 1, -1n),
    (core) => {
      core.setRegister(1, 0n);
    },
  );
  expectOutcomeFault(loadNegative.outcome, { status: Zcp3Status.Overflow, statusName: "OVERFLOW" });
}

{
  /* MMIO device callback widths and side-effect restrictions. */
  let devState = null;
  const mmio = runProgram([
    instr(1, 1, 0, 0, 0, 0, 0x80000n),
    instr(18, 2, 1, 0, 0, 4, 4n), // load 32 bits from device +4
    instr(1, 3, 0, 0, 0, 0, 0xa5n),
    instr(19, 0, 1, 3, 0, 1, 8n), // store low byte to device +8
    instr(40),
  ], {
    setup(env) {
      devState = env.installDevice({
        start: 0x80000n,
        size: 64,
        read(offset, width) {
          devState.reads += 1;
          assert.equal(width, 4);
          return 0x12345678n + offset;
        },
        write(offset, value, width) {
          devState.writes += 1;
          devState.output.push({ offset, value, width });
        },
      });
    },
  });
  expectStatus(mmio.result, "halt");
  assert.equal(mmio.core.getRegister(2), 0x1234567cn);
  assert.equal(devState.reads, 1);
  assert.equal(devState.writes, 1);
  assert.deepEqual(devState.output, [{ offset: 8n, value: 0xa5n, width: 1 }]);

  let blockedWrites = 0;
  const roDevice = runProgram([
    instr(1, 1, 0, 0, 0, 0, 0x80000n),
    instr(1, 2, 0, 0, 0, 0, 7n),
    instr(19, 0, 1, 2, 0, 8, 0n),
    instr(40),
  ], {
    setup(env) {
      env.installDevice({
        start: 0x80000n,
        size: 64,
        readable: true,
        writable: false,
        write() {
          blockedWrites += 1;
        },
      });
    },
  });
  expectStatus(roDevice.result, "fault");
  expectOutcomeFault({ kind: "fault", fault: roDevice.result.fault }, { status: Zcp3Status.Denied });
  assert.equal(blockedWrites, 0);

  const jumpDevice = runSingle(
    instr(25, 0, 1, 0, 0, 0, 0n),
    {
      setup(env) {
        env.installDevice({ start: 0x80000n, size: 64 });
      },
      prepare(core) {
        core.setRegister(1, 0x80000n);
      },
    },
  );
  expectOutcomeFault(jumpDevice.outcome, { status: Zcp3Status.Denied, statusName: "DENIED" });

  const fetchDevice = runSingle(
    instr(18, 2, 1, 0, 0, 1, 0n),
    {
      setup(env) {
        env.installDevice({ start: 0x80000n, size: 64 });
      },
      prepare(core) {
        core.setRegister(1, 0x80000n);
        core.setPc(0x80000n);
      },
    },
  );
  expectOutcomeFault(fetchDevice.outcome, { status: Zcp3Status.Denied, statusName: "DENIED" });

  const blockDevice = runSingle(
    instr(29, 4, 1, 2, 3),
    {
      setup(env) {
        env.installDevice({ start: 0x80000n, size: 64 });
      },
      prepare(core) {
        core.setRegister(1, 0x80000n);
        core.setRegister(2, DATA_BASE);
        core.setRegister(3, 4n);
        core.setRegister(4, SEED);
      },
    },
  );
  expectOutcomeFault(blockDevice.outcome, { status: Zcp3Status.Denied, statusName: "DENIED" });
  assert.equal(blockDevice.core.getRegister(4), SEED);

  const atomicDevice = runSingle(
    instr(21, 4, 1, 2),
    {
      setup(env) {
        env.installDevice({ start: 0x80000n, size: 64 });
      },
      prepare(core) {
        core.setRegister(1, 0x80000n);
        core.setRegister(2, 1n);
        core.setRegister(4, SEED);
      },
    },
  );
  expectOutcomeFault(atomicDevice.outcome, { status: Zcp3Status.Denied, statusName: "DENIED" });
}

{
  /* Memory configuration invariants: no W+X, no overlaps, device not executable. */
  const ram = (start, size, flags) => ({
    kind: "ram",
    start,
    memory: new Uint8Array(size),
    readable: flags.includes("r"),
    writable: flags.includes("w"),
    executable: flags.includes("x"),
  });
  assert.throws(
    () => new Zcp3Memory([ram(0n, 16, "rwx")]),
    (error) => error instanceof Zcp3MemoryConfigError && error.code === "MEMORY_MAP_WX",
  );
  assert.throws(
    () => new Zcp3Memory([ram(0n, 16, "r"), ram(8n, 16, "r")]),
    (error) => error instanceof Zcp3MemoryConfigError && error.code === "MEMORY_MAP_OVERLAP",
  );
  assert.throws(
    () => new Zcp3Memory([{
      kind: "device", start: 0n, length: 8n, readable: true, writable: false, executable: true,
    }]),
    (error) => error instanceof Zcp3MemoryConfigError && error.code === "MEMORY_MAP_EXEC",
  );
  assert.throws(
    () => new Zcp3Memory([ram(U64_MAX, 16, "r")]),
    (error) => error instanceof Zcp3MemoryConfigError && error.code === "MEMORY_MAP_RANGE",
  );
  assert.throws(
    () => new Zcp3Memory([ram(-1n, 16, "r")]),
    (error) => error instanceof Zcp3MemoryConfigError && error.code === "MEMORY_MAP_ADDRESS",
  );
  assert.throws(
    () => new Zcp3Memory([{ kind: "device", start: 0n, length: 0n, readable: true, writable: false }]),
    (error) => error instanceof Zcp3MemoryConfigError && error.code === "MEMORY_MAP_LENGTH",
  );
}

{
  /* CAS/fetchadd: old value result, compare-swap, wrap, alignment and RO denial, fence hook. */
  let fenceCalls = 0;
  const atomics = runProgram([
    instr(1, 1, 0, 0, 0, 0, DATA_BASE),
    instr(1, 7, 0, 0, 0, 0, 0x1111n),
    instr(1, 8, 0, 0, 0, 0, 0x2222n),
    instr(20, 4, 1, 7, 8), // cas success
    instr(1, 9, 0, 0, 0, 0, 0x9999n),
    instr(1, 10, 0, 0, 0, 0, 0x3333n),
    instr(20, 5, 1, 9, 10), // cas mismatch, no write
    instr(1, 11, 0, 0, 0, 0, 1n),
    instr(21, 6, 1, 11), // fetchadd +1
    instr(22), // fence
    instr(40),
  ], {
    setup(env) {
      writeWord(env.data, 0, 0x1111n);
    },
    coreOptions: {
      platform: {
        fence() {
          fenceCalls += 1;
        },
      },
    },
  });
  expectStatus(atomics.result, "halt");
  assert.equal(atomics.core.getRegister(4), 0x1111n);
  assert.equal(atomics.core.getRegister(5), 0x2222n);
  assert.equal(atomics.core.getRegister(6), 0x2222n);
  assert.equal(readWord(atomics.env.data, 0), 0x2223n);
  assert.equal(fenceCalls, 1);

  const wrap = runProgram([
    instr(1, 1, 0, 0, 0, 0, DATA_BASE),
    instr(1, 2, 0, 0, 0, 0, 2n),
    instr(21, 3, 1, 2),
    instr(40),
  ], {
    setup(env) {
      writeWord(env.data, 0, U64_MAX);
    },
  });
  expectStatus(wrap.result, "halt");
  assert.equal(wrap.core.getRegister(3), U64_MAX);
  assert.equal(readWord(wrap.env.data, 0), 1n);

  const unaligned = runSingle(
    instr(20, 4, 1, 2, 3),
    (core) => {
      core.setRegister(1, DATA_BASE + 4n);
      core.setRegister(4, SEED);
    },
  );
  expectOutcomeFault(unaligned.outcome, { status: Zcp3Status.Fault, statusName: "FAULT" });
  assert.equal(unaligned.core.getRegister(4), SEED);

  const roCas = runSingle(
    instr(20, 4, 1, 2, 3),
    (core) => {
      core.setRegister(1, RO_BASE);
      core.setRegister(4, SEED);
    },
  );
  expectOutcomeFault(roCas.outcome, { status: Zcp3Status.Denied, statusName: "DENIED" });
  assert.equal(roCas.core.getRegister(4), SEED);

  const unalignedAdd = runSingle(
    instr(21, 4, 1, 2),
    (core) => {
      core.setRegister(1, DATA_BASE + 1n);
      core.setRegister(4, SEED);
    },
  );
  expectOutcomeFault(unalignedAdd.outcome, { status: Zcp3Status.Fault, statusName: "FAULT" });
}

/* -------------------------------------------------------------------------- */
/* 4. Floating point binary64 semantics                                      */
/* -------------------------------------------------------------------------- */

function doubleBits(value) {
  const buffer = new ArrayBuffer(8);
  const view = new DataView(buffer);
  view.setFloat64(0, value, true);
  return view.getBigUint64(0, true);
}

function bitsDouble(bits) {
  const buffer = new ArrayBuffer(8);
  const view = new DataView(buffer);
  view.setBigUint64(0, BigInt.asUintN(64, BigInt(bits)), true);
  return view.getFloat64(0, true);
}

{
  const { core, result } = runProgram([
    instr(1, 1, 0, 0, 0, 0, doubleBits(1.5)),
    instr(1, 2, 0, 0, 0, 0, doubleBits(2.25)),
    instr(41, 3, 1, 2), // fadd 3.75
    instr(42, 4, 1, 2), // fsub -0.75
    instr(43, 5, 1, 2), // fmul 3.375
    instr(44, 6, 1, 2), // fdiv 2/3
    instr(45, 7, 1, 2), // flt 1
    instr(45, 8, 2, 1), // flt 0
    instr(1, 9, 0, 0, 0, 0, doubleBits(Number.NaN)),
    instr(45, 10, 9, 1), // NaN comparison 0
    instr(1, 11, 0, 0, 0, 0, BigInt.asUintN(64, -5n)),
    instr(46, 12, 11), // itof -5.0
    instr(1, 13, 0, 0, 0, 0, doubleBits(3.9)),
    instr(47, 14, 13), // ftoi 3
    instr(1, 15, 0, 0, 0, 0, doubleBits(-3.9)),
    instr(47, 16, 15), // ftoi -3
    instr(1, 17, 0, 0, 0, 0, 0n),
    instr(44, 18, 17, 17), // 0/0 -> canonical NaN
    instr(1, 19, 0, 0, 0, 0, doubleBits(1.0)),
    instr(44, 20, 19, 17), // 1/0 -> +inf, no trap
    instr(40),
  ]);
  expectStatus(result, "halt");
  assert.equal(bitsDouble(core.getRegister(3)), 3.75);
  assert.equal(bitsDouble(core.getRegister(4)), -0.75);
  assert.equal(bitsDouble(core.getRegister(5)), 3.375);
  assert.equal(bitsDouble(core.getRegister(6)), 1.5 / 2.25);
  assert.equal(core.getRegister(7), 1n);
  assert.equal(core.getRegister(8), 0n);
  assert.equal(core.getRegister(10), 0n);
  assert.equal(bitsDouble(core.getRegister(12)), -5);
  assert.equal(core.getRegister(14), 3n);
  assert.equal(core.getRegister(16), BigInt.asUintN(64, -3n));
  assert.equal(core.getRegister(18), 0x7ff8000000000000n);
  assert.equal(core.getRegister(20), doubleBits(Number.POSITIVE_INFINITY));

  const nanCanonical = runProgram([
    instr(1, 1, 0, 0, 0, 0, 0x7ff0000000000001n),
    instr(1, 2, 0, 0, 0, 0, doubleBits(1.0)),
    instr(41, 3, 1, 2),
    instr(40),
  ]);
  expectStatus(nanCanonical.result, "halt");
  assert.equal(nanCanonical.core.getRegister(3), 0x7ff8000000000000n);

  const minI64 = runProgram([
    instr(1, 1, 0, 0, 0, 0, doubleBits(-9223372036854775808)),
    instr(47, 2, 1),
    instr(40),
  ]);
  expectStatus(minI64.result, "halt");
  assert.equal(minI64.core.getRegister(2), 0x8000000000000000n);

  for (const [bits, status] of [
    [doubleBits(Number.NaN), Zcp3Status.Invalid],
    [doubleBits(Number.POSITIVE_INFINITY), Zcp3Status.Invalid],
    [doubleBits(Number.NEGATIVE_INFINITY), Zcp3Status.Invalid],
    [doubleBits(9223372036854775808), Zcp3Status.Overflow],
    [doubleBits(-9223372036854777856), Zcp3Status.Overflow],
  ]) {
    const outcome = runSingle(
      instr(47, 2, 1),
      (core) => {
        core.setRegister(1, bits);
        core.setRegister(2, SEED);
      },
    );
    expectOutcomeFault(outcome.outcome, { status });
    assert.equal(outcome.core.getRegister(2), SEED);
  }
}

/* -------------------------------------------------------------------------- */
/* 4b. f32op / f128op extension instructions                                  */
/* -------------------------------------------------------------------------- */

{
  const f32 = runProgram([
    instr(1, 0, 0, 0, 0, 0, 0x3fc00000n), // 1.5
    instr(1, 1, 0, 0, 0, 0, 0x40100000n), // 2.25
    instr(54, 2, 0, 1, 0, 0, 0n), // add 3.75
    instr(54, 3, 0, 1, 0, 0, 1n), // sub -0.75
    instr(54, 4, 0, 1, 0, 0, 2n), // mul 3.375
    instr(54, 5, 0, 1, 0, 0, 3n), // div 2/3
    instr(54, 6, 0, 1, 0, 0, 4n), // eq 0
    instr(54, 7, 0, 1, 0, 0, 5n), // lt 1
    instr(54, 8, 1, 0, 0, 0, 6n), // le 0
    instr(1, 9, 0, 0, 0, 0, 0n),
    instr(54, 10, 9, 9, 0, 0, 3n), // 0/0 canonical NaN
    instr(1, 11, 0, 0, 0, 0, 0x3f800000n),
    instr(54, 12, 11, 9, 0, 0, 3n), // 1/0 +inf
    instr(1, 13, 0, 0, 0, 0, 0x80000000n),
    instr(54, 14, 13, 13, 0, 0, 0n), // -0 + -0 = -0
    instr(1, 15, 0, 0, 0, 0, 1n),
    instr(54, 16, 15, 15, 0, 0, 0n), // min subnormal + itself
    instr(1, 17, 0, 0, 0, 0, BigInt.asUintN(64, -5n)),
    instr(54, 18, 17, 17, 0, 0, 7n), // i64 -> binary32
    instr(1, 19, 0, 0, 0, 0, 0xc079999an), // -3.9f
    instr(54, 20, 19, 19, 0, 0, 9n), // f32 -> i64 trunc
    instr(1, 21, 0, 0, 0, 0, doubleBits(1.5)),
    instr(54, 22, 21, 21, 0, 0, 11n), // binary64 -> binary32
    instr(54, 23, 22, 22, 0, 0, 12n), // binary32 -> binary64
    instr(40),
  ]);
  expectStatus(f32.result, "halt");
  assert.equal(f32.core.getRegister(2), 0x40700000n);
  assert.equal(f32.core.getRegister(3), 0xbf400000n);
  assert.equal(f32.core.getRegister(4), 0x40580000n);
  assert.equal(f32.core.getRegister(5), 0x3f2aaaabn);
  assert.equal(f32.core.getRegister(6), 0n);
  assert.equal(f32.core.getRegister(7), 1n);
  assert.equal(f32.core.getRegister(8), 0n);
  assert.equal(f32.core.getRegister(10), 0x7fc00000n);
  assert.equal(f32.core.getRegister(12), 0x7f800000n);
  assert.equal(f32.core.getRegister(14), 0x80000000n);
  assert.equal(f32.core.getRegister(16), 2n);
  assert.equal(f32.core.getRegister(18), 0xc0a00000n);
  assert.equal(f32.core.getRegister(20), BigInt.asUintN(64, -3n));
  assert.equal(f32.core.getRegister(22), 0x3fc00000n);
  assert.equal(f32.core.getRegister(23), doubleBits(1.5));

  for (const [subop, bits, status] of [
    [9, 0x7fc00000n, Zcp3Status.Invalid],
    [9, 0x7f800000n, Zcp3Status.Invalid],
    [9, 0x5f000000n, Zcp3Status.Overflow],
    [10, 0xbf400000n, Zcp3Status.Overflow],
  ]) {
    const outcome = runSingle(
      instr(54, 2, 1, 1, 0, 0, BigInt(subop)),
      (core) => {
        core.setRegister(1, bits);
        core.setRegister(2, SEED);
      },
    );
    expectOutcomeFault(outcome.outcome, { status });
    assert.equal(outcome.core.getRegister(2), SEED);
  }

  expectFault(() => encodeZcp3(instr(54, 1, 2, 3, 0, 0, 13n)), {
    status: Zcp3Status.Invalid,
    code: "FieldConstraint",
    field: "I",
  });
}

{
  const f128 = runProgram([
    instr(1, 0, 0, 0, 0, 0, 0n),
    instr(1, 1, 0, 0, 0, 0, 0x3fff800000000000n), // 1.5
    instr(1, 2, 0, 0, 0, 0, 0n),
    instr(1, 3, 0, 0, 0, 0, 0x4000000000000000n), // 2.0
    instr(55, 4, 0, 2, 0, 0, 0n), // add 3.5
    instr(1, 6, 0, 0, 0, 0, 0n),
    instr(1, 7, 0, 0, 0, 0, 0x3fff000000000000n), // 1.0
    instr(1, 8, 0, 0, 0, 0, 0n),
    instr(1, 9, 0, 0, 0, 0, 0x4000800000000000n), // 3.0
    instr(55, 10, 6, 8, 0, 0, 3n), // 1/3
    instr(55, 12, 0, 2, 0, 0, 4n), // eq 0
    instr(55, 14, 0, 2, 0, 0, 5n), // lt 1
    instr(55, 16, 2, 0, 0, 0, 6n), // le 0
    instr(1, 18, 0, 0, 0, 0, doubleBits(1.5)),
    instr(55, 20, 18, 18, 0, 0, 11n), // binary64 -> binary128
    instr(55, 22, 20, 20, 0, 0, 12n), // binary128 -> binary64
    instr(1, 24, 0, 0, 0, 0, 0n),
    instr(1, 25, 0, 0, 0, 0, 0n),
    instr(55, 26, 6, 24, 0, 0, 3n), // 1/0 +inf
    instr(55, 28, 24, 24, 0, 0, 3n), // 0/0 canonical NaN
    instr(1, 30, 0, 0, 0, 0, 0x3fc00000n),
    instr(55, 32, 30, 32, 0, 0, 13n), // f32 -> binary128
    instr(55, 34, 32, 34, 0, 0, 14n), // binary128 -> f32
    instr(1, 36, 0, 0, 0, 0, BigInt.asUintN(64, -5n)),
    instr(55, 38, 36, 38, 0, 0, 7n), // i64 -> binary128
    instr(1, 40, 0, 0, 0, 0, 0x3333333333333333n),
    instr(1, 41, 0, 0, 0, 0, 0xc000f33333333333n), // -3.9
    instr(55, 42, 40, 44, 0, 0, 9n), // binary128 -> i64 trunc
    instr(40),
  ]);
  expectStatus(f128.result, "halt");
  assert.equal(f128.core.getRegister(4), 0n);
  assert.equal(f128.core.getRegister(5), 0x4000c00000000000n);
  assert.equal(f128.core.getRegister(10), 0x5555555555555555n);
  assert.equal(f128.core.getRegister(11), 0x3ffd555555555555n);
  assert.equal(f128.core.getRegister(12), 0n);
  assert.equal(f128.core.getRegister(13), 0n);
  assert.equal(f128.core.getRegister(14), 1n);
  assert.equal(f128.core.getRegister(15), 0n);
  assert.equal(f128.core.getRegister(16), 0n);
  assert.equal(f128.core.getRegister(17), 0n);
  assert.equal(f128.core.getRegister(20), 0n);
  assert.equal(f128.core.getRegister(21), 0x3fff800000000000n);
  assert.equal(f128.core.getRegister(22), doubleBits(1.5));
  assert.equal(f128.core.getRegister(23), 0n);
  assert.equal(f128.core.getRegister(26), 0n);
  assert.equal(f128.core.getRegister(27), 0x7fff000000000000n);
  assert.equal(f128.core.getRegister(28), 0n);
  assert.equal(f128.core.getRegister(29), 0x7fff800000000000n);
  assert.equal(f128.core.getRegister(32), 0n);
  assert.equal(f128.core.getRegister(33), 0x3fff800000000000n);
  assert.equal(f128.core.getRegister(34), 0x3fc00000n);
  assert.equal(f128.core.getRegister(35), 0n);
  assert.equal(f128.core.getRegister(38), 0n);
  assert.equal(f128.core.getRegister(39), 0xc001400000000000n);
  assert.equal(f128.core.getRegister(42), BigInt.asUintN(64, -3n));
  assert.equal(f128.core.getRegister(43), 0n);

  const edgePair = instr(55, 62, 0, 2, 0, 0, 0n);
  assert.deepEqual(decodeZcp3(encodeZcp3(edgePair)), edgePair);

  for (const [opcode, D, A, B, I, field] of [
    [55, 63, 2, 4, 0n, "D"],
    [55, 2, 63, 4, 0n, "A"],
    [55, 2, 4, 63, 0n, "B"],
  ]) {
    expectFault(() => encodeZcp3(instr(opcode, D, A, B, 0, 0, I)), {
      status: Zcp3Status.Invalid,
      code: "RegisterOutOfRange",
      field,
    });
  }
  expectFault(() => encodeZcp3(instr(55, 2, 4, 6, 0, 0, 15n)), {
    status: Zcp3Status.Invalid,
    code: "FieldConstraint",
    field: "I",
  });

  const unsignedTrap = runSingle(instr(55, 10, 4, 6, 0, 0, 10n), (core) => {
    core.setRegister(4, 0n);
    core.setRegister(5, 0xbfff000000000000n); // -1.0
    core.setRegister(6, 0n);
    core.setRegister(7, 0n);
    core.setRegister(10, SEED);
  });
  expectOutcomeFault(unsignedTrap.outcome, { status: Zcp3Status.Overflow });
  assert.equal(unsignedTrap.core.getRegister(10), SEED);
  assert.equal(unsignedTrap.core.getRegister(11), 0n);
}

/* -------------------------------------------------------------------------- */
/* 5. Block instructions: prevalidation, aliasing, UTF-8/state, vector limits  */
/* -------------------------------------------------------------------------- */

{
  /* move: overlapping forward/backward, zero length, RO/MMIO rejection. */
  const overlap = runProgram([instr(29, 4, 1, 2, 3), instr(40)], {
    setup(env) {
      writeBytes(env.data, 0, [0, 1, 2, 3, 4]);
    },
    prepare(core) {
      core.setRegister(1, DATA_BASE + 1n);
      core.setRegister(2, DATA_BASE);
      core.setRegister(3, 4n);
    },
  });
  expectStatus(overlap.result, "halt");
  assert.deepEqual(readBytes(overlap.env.data, 0, 5), [0, 0, 1, 2, 3]);
  assert.equal(overlap.core.getRegister(4), 4n);

  const backward = runProgram([instr(29, 4, 1, 2, 3), instr(40)], {
    setup(env) {
      writeBytes(env.data, 0, [0, 1, 2, 3, 4]);
    },
    prepare(core) {
      core.setRegister(1, DATA_BASE);
      core.setRegister(2, DATA_BASE + 1n);
      core.setRegister(3, 4n);
    },
  });
  expectStatus(backward.result, "halt");
  assert.deepEqual(readBytes(backward.env.data, 0, 5), [1, 2, 3, 4, 4]);

  const zeroMove = runProgram([instr(29, 4, 1, 2, 3), instr(40)], {
    prepare(core) {
      core.setRegister(1, 0x90000n);
      core.setRegister(2, 0x90000n);
      core.setRegister(3, 0n);
      core.setRegister(4, SEED);
    },
  });
  expectStatus(zeroMove.result, "halt");
  assert.equal(zeroMove.core.getRegister(4), 0n);

  const roMove = runProgram([instr(29, 4, 1, 2, 3), instr(40)], {
    setup(env) {
      writeBytes(env.data, 0, [1, 2, 3, 4]);
    },
    prepare(core) {
      core.setRegister(1, RO_BASE);
      core.setRegister(2, DATA_BASE);
      core.setRegister(3, 4n);
      core.setRegister(4, SEED);
    },
  });
  expectStatus(roMove.result, "fault");
  expectOutcomeFault({ kind: "fault", fault: roMove.result.fault }, { status: Zcp3Status.Denied });
  assert.equal(roMove.core.getRegister(4), SEED);
  assert.deepEqual(readBytes(roMove.env.ro, 0, 4), [0, 0, 0, 0]);

  const moveWrap = runSingle(instr(29, 4, 1, 2, 3), (core) => {
    core.setRegister(1, DATA_BASE);
    core.setRegister(2, DATA_BASE);
    core.setRegister(3, U64_MAX);
  });
  expectOutcomeFault(moveWrap.outcome, { status: Zcp3Status.Overflow, statusName: "OVERFLOW" });
}

{
  /* repeat: low byte fill, zero length, RO rejected without write. */
  const rep = runProgram([instr(30, 4, 1, 2, 3), instr(40)], {
    prepare(core) {
      core.setRegister(1, DATA_BASE + 2n);
      core.setRegister(2, 0x123n);
      core.setRegister(3, 3n);
    },
  });
  expectStatus(rep.result, "halt");
  assert.deepEqual(readBytes(rep.env.data, 0, 6), [0, 0, 0x23, 0x23, 0x23, 0]);
  assert.equal(rep.core.getRegister(4), 3n);

  const zeroRep = runProgram([instr(30, 4, 1, 2, 3), instr(40)], {
    prepare(core) {
      core.setRegister(1, 0x90000n);
      core.setRegister(2, 0x55n);
      core.setRegister(3, 0n);
      core.setRegister(4, SEED);
    },
  });
  expectStatus(zeroRep.result, "halt");
  assert.equal(zeroRep.core.getRegister(4), 0n);

  const roRep = runSingle(instr(30, 4, 1, 2, 3), (core) => {
    core.setRegister(1, RO_BASE);
    core.setRegister(2, 0x55n);
    core.setRegister(3, 4n);
    core.setRegister(4, SEED);
  });
  expectOutcomeFault(roRep.outcome, { status: Zcp3Status.Denied });
  assert.equal(roRep.core.getRegister(4), SEED);
}

{
  /* movev: table snapshot, sequential entries, prevalidate all, zero, overflow. */
  const tableAt = 0x100;
  const sequential = runProgram([instr(31, 5, 1, 2), instr(40)], {
    setup(env) {
      writeWord(env.data, tableAt, DATA_BASE + 0x10n);
      writeWord(env.data, tableAt + 8, DATA_BASE + 0x20n);
      writeWord(env.data, tableAt + 16, 4n);
      writeWord(env.data, tableAt + 24, DATA_BASE + 0x14n);
      writeWord(env.data, tableAt + 32, DATA_BASE + 0x10n);
      writeWord(env.data, tableAt + 40, 4n);
      writeBytes(env.data, 0x20, [1, 2, 3, 4]);
    },
    prepare(core) {
      core.setRegister(1, DATA_BASE + BigInt(tableAt));
      core.setRegister(2, 2n);
    },
  });
  expectStatus(sequential.result, "halt");
  assert.deepEqual(readBytes(sequential.env.data, 0x10, 8), [1, 2, 3, 4, 1, 2, 3, 4]);
  assert.equal(sequential.core.getRegister(5), 8n);

  const snapshot = runProgram([instr(31, 5, 1, 2), instr(40)], {
    setup(env) {
      writeWord(env.data, tableAt, DATA_BASE + BigInt(tableAt));
      writeWord(env.data, tableAt + 8, DATA_BASE + 0x20n);
      writeWord(env.data, tableAt + 16, 4n);
      writeWord(env.data, tableAt + 24, DATA_BASE + 0x30n);
      writeWord(env.data, tableAt + 32, DATA_BASE + 0x24n);
      writeWord(env.data, tableAt + 40, 4n);
      writeBytes(env.data, 0x20, [1, 2, 3, 4, 5, 6, 7, 8]);
    },
    prepare(core) {
      core.setRegister(1, DATA_BASE + BigInt(tableAt));
      core.setRegister(2, 2n);
    },
  });
  expectStatus(snapshot.result, "halt");
  assert.deepEqual(readBytes(snapshot.env.data, 0x30, 4), [5, 6, 7, 8]);
  assert.deepEqual(readBytes(snapshot.env.data, tableAt, 4), [1, 2, 3, 4]);
  assert.equal(snapshot.core.getRegister(5), 8n);

  const prevalidate = runProgram([instr(31, 5, 1, 2), instr(40)], {
    setup(env) {
      writeWord(env.data, tableAt, DATA_BASE + 0x40n);
      writeWord(env.data, tableAt + 8, DATA_BASE + 0x20n);
      writeWord(env.data, tableAt + 16, 4n);
      writeWord(env.data, tableAt + 24, RO_BASE);
      writeWord(env.data, tableAt + 32, DATA_BASE + 0x20n);
      writeWord(env.data, tableAt + 40, 4n);
      writeBytes(env.data, 0x20, [1, 2, 3, 4]);
      writeBytes(env.data, 0x40, [0xee, 0xee, 0xee, 0xee]);
    },
    prepare(core) {
      core.setRegister(1, DATA_BASE + BigInt(tableAt));
      core.setRegister(2, 2n);
      core.setRegister(5, SEED);
    },
  });
  expectStatus(prevalidate.result, "fault");
  expectOutcomeFault({ kind: "fault", fault: prevalidate.result.fault }, {
    status: Zcp3Status.Denied,
    statusName: "DENIED",
  });
  assert.deepEqual(readBytes(prevalidate.env.data, 0x40, 4), [0xee, 0xee, 0xee, 0xee]);
  assert.equal(prevalidate.core.getRegister(5), SEED);

  const zeroMovev = runProgram([instr(31, 5, 1, 2), instr(40)], {
    prepare(core) {
      core.setRegister(1, 0x90000n);
      core.setRegister(2, 0n);
      core.setRegister(5, SEED);
    },
  });
  expectStatus(zeroMovev.result, "halt");
  assert.equal(zeroMovev.core.getRegister(5), 0n);

  const countOverflow = runSingle(instr(31, 5, 1, 2), (core) => {
    core.setRegister(1, DATA_BASE);
    core.setRegister(2, U64_MAX);
  });
  expectOutcomeFault(countOverflow.outcome, { status: Zcp3Status.Overflow });

  const tableMmio = runSingle(
    instr(31, 5, 1, 2),
    {
      setup(env) {
        env.installDevice({ start: 0x80000n, size: 64 });
      },
      prepare(core) {
        core.setRegister(1, 0x80000n);
        core.setRegister(2, 1n);
      },
    },
  );
  expectOutcomeFault(tableMmio.outcome, { status: Zcp3Status.Denied });
}

{
  /* compare/locate/span semantics and zero-length no-access. */
  const cmp = runProgram([
    instr(1, 1, 0, 0, 0, 0, DATA_BASE),
    instr(1, 2, 0, 0, 0, 0, DATA_BASE + 0x10n),
    instr(1, 3, 0, 0, 0, 0, 3n),
    instr(32, 4, 1, 2, 3), // abc vs abd -> -1
    instr(32, 5, 1, 1, 3), // equal -> 0
    instr(32, 6, 2, 1, 3), // abd > abc -> 1
    instr(1, 7, 0, 0, 0, 0, 0x90000n),
    instr(1, 9, 0, 0, 0, 0, 0n),
    instr(32, 8, 7, 7, 9), // count 0 no access
    instr(40),
  ], {
    setup(env) {
      writeBytes(env.data, 0, [97, 98, 99]);
      writeBytes(env.data, 0x10, [97, 98, 100]);
    },
  });
  expectStatus(cmp.result, "halt");
  assert.equal(cmp.core.getRegister(4), U64_MAX);
  assert.equal(cmp.core.getRegister(5), 0n);
  assert.equal(cmp.core.getRegister(6), 1n);
  assert.equal(cmp.core.getRegister(8), 0n);

  const locate = runProgram([
    instr(1, 1, 0, 0, 0, 0, DATA_BASE),
    instr(1, 2, 0, 0, 0, 0, 4n),
    instr(1, 3, 0, 0, 0, 0, 0x141n),
    instr(33, 5, 1, 2, 3, 0, 1n),
    instr(33, 6, 1, 2, 3, 0, 2n),
    instr(33, 7, 1, 2, 3, 0, 3n),
    instr(33, 8, 1, 2, 3, 0, 4n),
    instr(1, 9, 0, 0, 0, 0, 0n),
    instr(33, 10, 1, 9, 3, 0, 1n),
    instr(40),
  ], {
    setup(env) {
      writeBytes(env.data, 0, [65, 66, 65, 65]);
    },
  });
  expectStatus(locate.result, "halt");
  assert.equal(locate.core.getRegister(5), 0n);
  assert.equal(locate.core.getRegister(6), 2n);
  assert.equal(locate.core.getRegister(7), 3n);
  assert.equal(locate.core.getRegister(8), U64_MAX);
  assert.equal(locate.core.getRegister(10), U64_MAX);

  const span = runProgram([
    instr(1, 1, 0, 0, 0, 0, DATA_BASE),
    instr(1, 2, 0, 0, 0, 0, 4n),
    instr(1, 3, 0, 0, 0, 0, 7n),
    instr(49, 4, 1, 2, 3), // prefix 3
    instr(1, 5, 0, 0, 0, 0, DATA_BASE + 3n),
    instr(1, 6, 0, 0, 0, 0, 1n),
    instr(49, 7, 5, 6, 3), // first mismatch -> 0
    instr(1, 8, 0, 0, 0, 0, 0n),
    instr(49, 9, 1, 8, 3), // count 0 -> 0
    instr(40),
  ], {
    setup(env) {
      writeBytes(env.data, 0, [7, 7, 7, 9]);
    },
  });
  expectStatus(span.result, "halt");
  assert.equal(span.core.getRegister(4), 3n);
  assert.equal(span.core.getRegister(7), 0n);
  assert.equal(span.core.getRegister(9), 0n);
}

{
  /* sum16: big-endian 16-bit one's-complement accumulator, seed folding, odd byte. */
  const sum16Ref = (bytes, seed = 0n) => {
    let acc = 0n;
    for (let shift = 0n; shift < 64n; shift += 16n) acc += (seed >> shift) & 0xffffn;
    for (let index = 0; index + 1 < bytes.length; index += 2) {
      acc += (BigInt(bytes[index]) << 8n) | BigInt(bytes[index + 1]);
    }
    if ((bytes.length & 1) === 1) acc += BigInt(bytes[bytes.length - 1]) << 8n;
    while (acc > 0xffffn) acc = (acc & 0xffffn) + (acc >> 16n);
    return acc;
  };
  const sum16DataAt = 0x501;
  const sum16 = runProgram([
    instr(1, 1, 0, 0, 0, 0, DATA_BASE + BigInt(sum16DataAt)),
    instr(1, 2, 0, 0, 0, 0, 4n),
    instr(1, 3, 0, 0, 0, 0, 0n),
    instr(53, 4, 1, 2, 3), // 0x1234 + 0xabcd = 0xbe01
    instr(1, 2, 0, 0, 0, 0, 3n),
    instr(53, 5, 1, 2, 3), // odd trailing 0xab as high byte -> 0x1234 + 0xab00 = 0xbd34
    instr(1, 3, 0, 0, 0, 0, 0x1ffffffffffffn),
    instr(1, 2, 0, 0, 0, 0, 4n),
    instr(53, 6, 1, 2, 3), // seed chunks fold to 1, + 0xbe01 = 0xbe02
    instr(1, 3, 0, 0, 0, 0, U64_MAX),
    instr(1, 2, 0, 0, 0, 0, 0n),
    instr(1, 1, 0, 0, 0, 0, 0x90000n), // count 0 ignores unmapped address
    instr(53, 7, 1, 2, 3), // fold(4*0xffff) = 0xffff
    instr(1, 3, 0, 0, 0, 0, 0x123456789abcdef0n),
    instr(53, 8, 1, 2, 3), // zero count still folds seed -> 0xe259
    instr(1, 2, 0, 0, 0, 0, 268435457n),
    instr(53, 9, 1, 2, 3), // over block limit: D=u64(-22), no access
    instr(1, 2, 0, 0, 0, 0, U64_MAX), // signed-negative count bit pattern
    instr(53, 10, 1, 2, 3), // D=u64(-22)
    instr(40),
  ], {
    setup(env) {
      writeBytes(env.data, sum16DataAt, [0x12, 0x34, 0xab, 0xcd, 0, 0, 0, 0]);
    },
  });
  expectStatus(sum16.result, "halt");
  assert.equal(sum16.core.getRegister(4), 0xbe01n);
  assert.equal(sum16.core.getRegister(5), 0xbd34n);
  assert.equal(sum16.core.getRegister(6), 0xbe02n);
  assert.equal(sum16.core.getRegister(7), 0xffffn);
  assert.equal(sum16.core.getRegister(8), 0xe259n);
  assert.equal(sum16.core.getRegister(9), BigInt.asUintN(64, -22n));
  assert.equal(sum16.core.getRegister(10), BigInt.asUintN(64, -22n));
  assert.equal(sum16Ref([0x12, 0x34, 0xab, 0xcd], 0n), 0xbe01n);
  assert.equal(sum16Ref([0x12, 0x34, 0xab], 0n), 0xbd34n);
  assert.equal(sum16Ref([0x12, 0x34, 0xab, 0xcd], 0x1ffffffffffffn), 0xbe02n);
  assert.equal(sum16Ref([], 0x123456789abcdef0n), 0xe259n);
  assert.deepEqual(readBytes(sum16.env.data, sum16DataAt, 4), [0x12, 0x34, 0xab, 0xcd]);

  const sum16Ro = runProgram([instr(53, 4, 1, 2, 3), instr(40)], {
    setup(env) {
      writeBytes(env.ro, 0, [0x12, 0x34]);
    },
    prepare(core) {
      core.setRegister(1, RO_BASE);
      core.setRegister(2, 2n);
      core.setRegister(3, 0n);
    },
  });
  expectStatus(sum16Ro.result, "halt");
  assert.equal(sum16Ro.core.getRegister(4), 0x1234n);

  const sum16Limit = runSingle(instr(53, 4, 1, 2, 3), (core) => {
    core.setRegister(1, DATA_BASE);
    core.setRegister(2, 268435456n); // inclusive limit reaches memory check and faults
    core.setRegister(3, 0n);
    core.setRegister(4, SEED);
  });
  expectOutcomeFault(sum16Limit.outcome, { status: Zcp3Status.Fault, mnemonic: "sum16" });
  assert.equal(sum16Limit.core.getRegister(4), SEED);
  assert.equal(sum16Limit.core.pc, 0n);

  const sum16Device = runSingle(instr(53, 4, 1, 2, 3), {
    setup(env) {
      env.installDevice({ start: 0x80000n, size: 64 });
    },
    prepare(core) {
      core.setRegister(1, 0x80000n);
      core.setRegister(2, 2n);
      core.setRegister(3, 0n);
      core.setRegister(4, SEED);
    },
  });
  expectOutcomeFault(sum16Device.outcome, { status: Zcp3Status.Denied, mnemonic: "sum16" });
  assert.equal(sum16Device.core.getRegister(4), SEED);

  const sum16Wrap = runSingle(instr(53, 4, 1, 2, 3), (core) => {
    core.setRegister(1, U64_MAX);
    core.setRegister(2, 2n);
    core.setRegister(3, 0n);
    core.setRegister(4, SEED);
  });
  expectOutcomeFault(sum16Wrap.outcome, { status: Zcp3Status.Overflow });
  assert.equal(sum16Wrap.core.getRegister(4), SEED);
}

{
  /* spread: cyclic pattern, pattern snapshot before overlap write, zero/denial. */
  const spread = runProgram([instr(48, 4, 1, 2, 3, 0, 3n), instr(40)], {
    setup(env) {
      writeBytes(env.data, 0x20, [1, 2, 3]);
    },
    prepare(core) {
      core.setRegister(1, DATA_BASE + 0x40n);
      core.setRegister(2, DATA_BASE + 0x20n);
      core.setRegister(3, 8n);
    },
  });
  expectStatus(spread.result, "halt");
  assert.deepEqual(readBytes(spread.env.data, 0x40, 8), [1, 2, 3, 1, 2, 3, 1, 2]);
  assert.equal(spread.core.getRegister(4), 8n);

  const overlapSpread = runProgram([instr(48, 4, 1, 2, 3, 0, 4n), instr(40)], {
    setup(env) {
      writeBytes(env.data, 0x20, [9, 8, 7, 6]);
    },
    prepare(core) {
      core.setRegister(1, DATA_BASE + 0x20n);
      core.setRegister(2, DATA_BASE + 0x20n);
      core.setRegister(3, 6n);
    },
  });
  expectStatus(overlapSpread.result, "halt");
  assert.deepEqual(readBytes(overlapSpread.env.data, 0x20, 6), [9, 8, 7, 6, 9, 8]);

  const zeroSpread = runProgram([instr(48, 4, 1, 2, 3, 0, 3n), instr(40)], {
    prepare(core) {
      core.setRegister(1, 0x90000n);
      core.setRegister(2, 0x90000n);
      core.setRegister(3, 0n);
      core.setRegister(4, SEED);
    },
  });
  expectStatus(zeroSpread.result, "halt");
  assert.equal(zeroSpread.core.getRegister(4), 0n);

  const roSpread = runSingle(instr(48, 4, 1, 2, 3, 0, 1n), (core) => {
    core.setRegister(1, RO_BASE);
    core.setRegister(2, DATA_BASE);
    core.setRegister(3, 4n);
    core.setRegister(4, SEED);
  });
  expectOutcomeFault(roSpread.outcome, { status: Zcp3Status.Denied });
  assert.equal(roSpread.core.getRegister(4), SEED);
}

{
  /* scanv: exact doc vector, invalid second block preserves first state, overflow/overlap. */
  const stateAt = 0x100;
  const dataAt = 0x200;
  const initState = (env) => {
    writeWord(env.data, stateAt + 11 * 8, 65n);
  };
  const first = runProgram([
    instr(1, 1, 0, 0, 0, 0, DATA_BASE + BigInt(dataAt)),
    instr(1, 2, 0, 0, 0, 0, 2n),
    instr(1, 3, 0, 0, 0, 0, DATA_BASE + BigInt(stateAt)),
    instr(34, 4, 1, 2, 3),
    instr(40),
  ], {
    setup(env) {
      initState(env);
      writeBytes(env.data, dataAt, [0x41, 0xe4]);
    },
  });
  expectStatus(first.result, "halt");
  assert.equal(first.core.getRegister(4), 2n);
  const firstState = first.env.data.slice(stateAt, stateAt + 96);
  const firstWords = Array.from({ length: 12 }, (_, index) => readWord(firstState, index * 8));
  assert.deepEqual(firstWords.slice(0, 6), [0n, 1n, 2n, 1n, 1n, 1n]);
  assert.equal(firstWords[6], 1n);
  assert.equal(firstWords[7], 2n);
  assert.equal(firstWords[8], 2n);
  assert.equal(firstWords[9], 4n);
  assert.equal(firstWords[11], 65n);

  const full = runProgram([
    instr(1, 1, 0, 0, 0, 0, DATA_BASE + BigInt(dataAt)),
    instr(1, 2, 0, 0, 0, 0, 2n),
    instr(1, 3, 0, 0, 0, 0, DATA_BASE + BigInt(stateAt)),
    instr(34, 4, 1, 2, 3),
    instr(1, 1, 0, 0, 0, 0, DATA_BASE + BigInt(dataAt + 2)),
    instr(1, 2, 0, 0, 0, 0, 4n),
    instr(34, 4, 1, 2, 3),
    instr(40),
  ], {
    setup(env) {
      initState(env);
      writeBytes(env.data, dataAt, [0x41, 0xe4, 0xb8, 0xad, 0x0a, 0x42]);
    },
  });
  expectStatus(full.result, "halt");
  assert.equal(full.core.getRegister(4), 4n);
  const fullWords = Array.from({ length: 12 }, (_, index) => readWord(full.env.data, stateAt + index * 8));
  assert.deepEqual(fullWords.slice(0, 6), [1n, 2n, 4n, 4n, 4n, 1n]);
  assert.equal(fullWords[8], 0n);
  assert.equal(fullWords[9], 0n);
  assert.equal(fullWords[11], 65n);

  const invalidSecond = runProgram([
    instr(1, 1, 0, 0, 0, 0, DATA_BASE + BigInt(dataAt)),
    instr(1, 2, 0, 0, 0, 0, 2n),
    instr(1, 3, 0, 0, 0, 0, DATA_BASE + BigInt(stateAt)),
    instr(34, 4, 1, 2, 3),
    instr(1, 1, 0, 0, 0, 0, DATA_BASE + BigInt(dataAt + 2)),
    instr(1, 2, 0, 0, 0, 0, 1n),
    instr(34, 4, 1, 2, 3),
    instr(40),
  ], {
    setup(env) {
      initState(env);
      writeBytes(env.data, dataAt, [0x41, 0xe4, 0xff]);
    },
  });
  expectStatus(invalidSecond.result, "fault");
  expectOutcomeFault({ kind: "fault", fault: invalidSecond.result.fault }, {
    status: Zcp3Status.Invalid,
    statusName: "INVALID",
    pc: 6n * 16n,
  });
  assert.equal(invalidSecond.core.getRegister(4), 2n);
  assert.deepEqual(
    [...invalidSecond.env.data.slice(stateAt, stateAt + 96)],
    [...firstState],
  );

  const overlap = runProgram([instr(34, 4, 1, 2, 3), instr(40)], {
    prepare(core) {
      core.setRegister(1, DATA_BASE);
      core.setRegister(2, 1n);
      core.setRegister(3, DATA_BASE);
      core.setRegister(4, SEED);
    },
  });
  expectStatus(overlap.result, "fault");
  expectOutcomeFault({ kind: "fault", fault: overlap.result.fault }, { status: Zcp3Status.Invalid });
  assert.equal(overlap.core.getRegister(4), SEED);

  const overflow = runProgram([instr(34, 4, 1, 2, 3), instr(40)], {
    setup(env) {
      writeWord(env.data, stateAt, BigInt(Number.MAX_SAFE_INTEGER));
      writeWord(env.data, stateAt + 11 * 8, 0n);
      writeBytes(env.data, 0, [0x0a]);
    },
    prepare(core) {
      core.setRegister(1, DATA_BASE);
      core.setRegister(2, 1n);
      core.setRegister(3, DATA_BASE + BigInt(stateAt));
      core.setRegister(4, SEED);
    },
  });
  expectStatus(overflow.result, "fault");
  expectOutcomeFault({ kind: "fault", fault: overflow.result.fault }, { status: Zcp3Status.Overflow });
  assert.equal(overflow.core.getRegister(4), SEED);
  assert.equal(readWord(overflow.env.data, stateAt), BigInt(Number.MAX_SAFE_INTEGER));

  const badNeedle = runProgram([instr(34, 4, 1, 2, 3), instr(40)], {
    setup(env) {
      writeWord(env.data, stateAt + 11 * 8, 256n);
      writeBytes(env.data, 0, [0x41]);
    },
    prepare(core) {
      core.setRegister(1, DATA_BASE);
      core.setRegister(2, 1n);
      core.setRegister(3, DATA_BASE + BigInt(stateAt));
    },
  });
  expectStatus(badNeedle.result, "fault");
  expectOutcomeFault({ kind: "fault", fault: badNeedle.result.fault }, { status: Zcp3Status.Invalid });

  const zeroScanv = runProgram([instr(34, 4, 1, 2, 3), instr(40)], {
    prepare(core) {
      core.setRegister(1, 0x90000n);
      core.setRegister(2, 0n);
      core.setRegister(3, 0x90000n);
      core.setRegister(4, SEED);
    },
  });
  expectStatus(zeroScanv.result, "halt");
  assert.equal(zeroScanv.core.getRegister(4), 0n);
}

{
  /* scan I=0..5: only selected counter/cross-block state changes; non-scalar skips UTF-8. */
  const stateAt = 0x300;
  const dataAt = 0x400;
  function runScan(selector, input, initialWords) {
    const stateSetup = (env) => {
      const words = initialWords ?? new Array(12).fill(0n).map((_, index) => (index === 11 ? 0x62n : 0n));
      for (let index = 0; index < 12; index += 1) {
        writeWord(env.data, stateAt + index * 8, words[index]);
      }
      writeBytes(env.data, dataAt, input);
    };
    const program = [
      instr(1, 1, 0, 0, 0, 0, DATA_BASE + BigInt(dataAt)),
      instr(1, 2, 0, 0, 0, 0, BigInt(input.length)),
      instr(1, 3, 0, 0, 0, 0, DATA_BASE + BigInt(stateAt)),
      instr(50, 4, 1, 2, 3, 0, BigInt(selector)),
      instr(40),
    ];
    const out = runProgram(program, {
      setup: stateSetup,
      prepare(core) {
        core.setRegister(4, SEED);
      },
    });
    const words = Array.from({ length: 12 }, (_, index) => readWord(out.env.data, stateAt + index * 8));
    return { ...out, words };
  }

  const input = [0x61, 0x20, 0x62, 0x0a, 0x63, 0xff];
  const linesOut = runScan(0, input);
  expectStatus(linesOut.result, "halt");
  assert.equal(linesOut.core.getRegister(4), 6n);
  assert.equal(linesOut.words[0], 1n);
  assert.deepEqual(linesOut.words.slice(1), [0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0x62n]);

  const wordsOut = runScan(1, input);
  expectStatus(wordsOut.result, "halt");
  assert.equal(wordsOut.core.getRegister(4), 6n);
  assert.equal(wordsOut.words[1], 3n);
  assert.equal(wordsOut.words[6], 1n);
  assert.deepEqual(
    wordsOut.words.filter((_, index) => index !== 1 && index !== 6 && index !== 11),
    new Array(9).fill(0n),
  );

  const longestOut = runScan(2, input);
  expectStatus(longestOut.result, "halt");
  assert.equal(longestOut.words[2], 3n);
  assert.equal(longestOut.words[7], 2n);
  assert.deepEqual(
    longestOut.words.filter((_, index) => index !== 2 && index !== 7 && index !== 11),
    new Array(9).fill(0n),
  );

  const scalarInput = [0x61, 0x20, 0x62, 0x0a, 0xc3, 0xa9];
  const scalarOut = runScan(3, scalarInput);
  expectStatus(scalarOut.result, "halt");
  assert.equal(scalarOut.words[3], 5n);
  assert.equal(scalarOut.words[8], 0n);
  assert.equal(scalarOut.words[9], 0n);
  assert.deepEqual(
    scalarOut.words.filter((_, index) => index !== 3 && index !== 8 && index !== 9 && index !== 10 && index !== 11),
    new Array(7).fill(0n),
  );

  const partialScalar = runScan(3, [0xc3]);
  expectStatus(partialScalar.result, "halt");
  assert.equal(partialScalar.words[3], 0n);
  assert.equal(partialScalar.words[8], 1n);
  assert.equal(partialScalar.words[9], 3n);

  const otherOut = runScan(4, input);
  expectStatus(otherOut.result, "halt");
  assert.equal(otherOut.words[4], 2n);
  assert.deepEqual(
    otherOut.words.filter((_, index) => index !== 4 && index !== 11),
    new Array(10).fill(0n),
  );

  const hitsOut = runScan(5, input);
  expectStatus(hitsOut.result, "halt");
  assert.equal(hitsOut.words[5], 1n);
  assert.deepEqual(
    hitsOut.words.filter((_, index) => index !== 5 && index !== 11),
    new Array(10).fill(0n),
  );

  const invalidScalar = runScan(3, [0xff]);
  expectStatus(invalidScalar.result, "fault");
  expectOutcomeFault({ kind: "fault", fault: invalidScalar.result.fault }, { status: Zcp3Status.Invalid });
  assert.deepEqual(invalidScalar.words, new Array(12).fill(0n).map((_, index) => (index === 11 ? 0x62n : 0n)));

  const badState = runScan(1, [0x61], [0n, 0n, 0n, 0n, 0n, 0n, 2n, 0n, 0n, 0n, 0n, 0x62n]);
  expectStatus(badState.result, "fault");
  expectOutcomeFault({ kind: "fault", fault: badState.result.fault }, { status: Zcp3Status.Invalid });

  const overflowWords = new Array(12).fill(0n).map((_, index) => {
    if (index === 0) return BigInt(Number.MAX_SAFE_INTEGER);
    if (index === 11) return 0x62n;
    return 0n;
  });
  const overflowScan = runScan(0, [0x0a], overflowWords);
  expectStatus(overflowScan.result, "fault");
  expectOutcomeFault({ kind: "fault", fault: overflowScan.result.fault }, { status: Zcp3Status.Overflow });
  assert.deepEqual(overflowScan.words, overflowWords);

  const zeroScan = runProgram([instr(50, 4, 1, 2, 3, 0, 0n), instr(40)], {
    prepare(core) {
      core.setRegister(1, 0x90000n);
      core.setRegister(2, 0n);
      core.setRegister(3, 0x90000n);
      core.setRegister(4, SEED);
    },
  });
  expectStatus(zeroScan.result, "halt");
  assert.equal(zeroScan.core.getRegister(4), 0n);

  const overlapScan = runSingle(instr(50, 4, 1, 2, 3, 0, 0n), (core, env) => {
    env.data.fill(0x41, 0, 96);
    core.setRegister(1, DATA_BASE);
    core.setRegister(2, 1n);
    core.setRegister(3, DATA_BASE);
  });
  expectOutcomeFault(overlapScan.outcome, { status: Zcp3Status.Invalid });
}

{
  /* transcode: UTF-8 <-> u32, BOM preserved, SMALL/INVALID/overlap no writes. */
  const recordAt = 0x100;
  const inputAt = 0x200;
  const outputAt = 0x300;
  const writeRecord = (env, target, capacity, direction) => {
    writeWord(env.data, recordAt, target);
    writeWord(env.data, recordAt + 8, capacity);
    writeWord(env.data, recordAt + 16, direction);
  };
  function runTranscode(inputBytes, setupRecord, options = {}) {
    const program = [
      instr(1, 1, 0, 0, 0, 0, DATA_BASE + BigInt(inputAt)),
      instr(1, 2, 0, 0, 0, 0, BigInt(inputBytes.length)),
      instr(1, 3, 0, 0, 0, 0, DATA_BASE + BigInt(recordAt)),
      instr(35, 4, 1, 2, 3),
      instr(40),
    ];
    return runProgram(program, {
      setup(env) {
        setupRecord(env);
        writeBytes(env.data, inputAt, inputBytes);
      },
      prepare: options.prepare,
    });
  }
  const forward = runTranscode([0x41, 0xe4, 0xb8, 0xad], (env) => {
    writeRecord(env, DATA_BASE + BigInt(outputAt), 8n, 0n);
  });
  expectStatus(forward.result, "halt");
  assert.equal(forward.core.getRegister(4), 8n);
  assert.equal(readU32(forward.env.data, outputAt), 0x41);
  assert.equal(readU32(forward.env.data, outputAt + 4), 0x4e2d);

  const backward = runTranscode([0x41, 0x00, 0x00, 0x00, 0x2d, 0x4e, 0x00, 0x00], (env) => {
    writeRecord(env, DATA_BASE + BigInt(outputAt), 5n, 1n);
    writeWord(env.data, outputAt + 16, 0n);
  });
  expectStatus(backward.result, "halt");
  assert.equal(backward.core.getRegister(4), 4n);
  assert.deepEqual(readBytes(backward.env.data, outputAt, 4), [0x41, 0xe4, 0xb8, 0xad]);

  const bom = runTranscode([0xef, 0xbb, 0xbf], (env) => {
    writeRecord(env, DATA_BASE + BigInt(outputAt), 4n, 0n);
  });
  expectStatus(bom.result, "halt");
  assert.equal(bom.core.getRegister(4), 4n);
  assert.equal(readU32(bom.env.data, outputAt), 0xfeff);

  const small = runTranscode([0x41, 0xe4, 0xb8, 0xad], (env) => {
    writeRecord(env, DATA_BASE + BigInt(outputAt), 7n, 0n);
    writeBytes(env.data, outputAt, [0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa]);
  }, {
    prepare(core) {
      core.setRegister(4, SEED);
    },
  });
  expectStatus(small.result, "fault");
  const smallFault = expectOutcomeFault({ kind: "fault", fault: small.result.fault }, {
    status: Zcp3Status.Small,
    statusName: "SMALL",
  });
  assert.match(smallFault.detail, /8/);
  assert.equal(small.core.getRegister(4), SEED);
  assert.deepEqual(readBytes(small.env.data, outputAt, 8), new Array(8).fill(0xaa));

  const invalidUtf8 = runTranscode([0xc0, 0x80, 0x41, 0x41, 0x41], (env) => {
    writeRecord(env, DATA_BASE + BigInt(outputAt), 8n, 0n);
  });
  expectStatus(invalidUtf8.result, "fault");
  expectOutcomeFault({ kind: "fault", fault: invalidUtf8.result.fault }, { status: Zcp3Status.Invalid });

  const backwardInvalid = runTranscode([0x41, 0x00, 0x00, 0x00, 0x00, 0xd8, 0x00, 0x00], (env) => {
    writeRecord(env, DATA_BASE + BigInt(outputAt), 8n, 1n);
  });
  expectStatus(backwardInvalid.result, "fault");
  expectOutcomeFault({ kind: "fault", fault: backwardInvalid.result.fault }, { status: Zcp3Status.Invalid });

  const backwardMisaligned = runTranscode([1, 2, 3], (env) => {
    writeRecord(env, DATA_BASE + BigInt(outputAt), 8n, 1n);
  });
  expectStatus(backwardMisaligned.result, "fault");
  expectOutcomeFault({ kind: "fault", fault: backwardMisaligned.result.fault }, { status: Zcp3Status.Invalid });

  const overlapTarget = runTranscode([0x41, 0x42], (env) => {
    writeRecord(env, DATA_BASE + BigInt(inputAt) + 1n, 8n, 0n);
  });
  expectStatus(overlapTarget.result, "fault");
  expectOutcomeFault({ kind: "fault", fault: overlapTarget.result.fault }, { status: Zcp3Status.Invalid });
  assert.deepEqual(readBytes(overlapTarget.env.data, inputAt, 2), [0x41, 0x42]);

  const zeroInput = runProgram([
    instr(1, 1, 0, 0, 0, 0, DATA_BASE + BigInt(inputAt)),
    instr(1, 2, 0, 0, 0, 0, 0n),
    instr(1, 3, 0, 0, 0, 0, 0x90000n),
    instr(35, 4, 1, 2, 3),
    instr(40),
  ], {
    prepare(core) {
      core.setRegister(4, SEED);
    },
  });
  expectStatus(zeroInput.result, "halt");
  assert.equal(zeroInput.core.getRegister(4), 0n);
}

{
  /* vector: four ops mod 2^32, aliasing/disjoint rule, empty descriptors, blockBytes. */
  const descAt = 0x100;
  const baseA = DATA_BASE + 0x200n;
  const baseB = DATA_BASE + 0x220n;
  const baseC = DATA_BASE + 0x240n;
  function runVector(selector, options = {}) {
    const program = [
      instr(1, 1, 0, 0, 0, 0, DATA_BASE + BigInt(descAt)),
      instr(1, 2, 0, 0, 0, 0, DATA_BASE + BigInt(descAt + 16)),
      instr(1, 3, 0, 0, 0, 0, DATA_BASE + BigInt(descAt + 32)),
      instr(51, 4, 1, 2, 3, 0, BigInt(selector)),
      instr(40),
    ];
    return runProgram(program, {
      setup(env) {
        const a = options.a ?? [1, 2, 0xffffffff];
        const b = options.b ?? [3, 4, 1];
        const aBase = options.aBase ?? baseA;
        const bBase = options.bBase ?? baseB;
        const cBase = options.cBase ?? baseC;
        const count = options.count ?? 3n;
        const countB = options.countB ?? count;
        const countC = options.countC ?? count;
        writeWord(env.data, descAt, aBase);
        writeWord(env.data, descAt + 8, count);
        writeWord(env.data, descAt + 16, bBase);
        writeWord(env.data, descAt + 24, countB);
        writeWord(env.data, descAt + 32, cBase);
        writeWord(env.data, descAt + 40, countC);
        for (let index = 0; index < a.length; index += 1) writeU32(env.data, Number(aBase - DATA_BASE) + index * 4, a[index]);
        for (let index = 0; index < b.length; index += 1) writeU32(env.data, Number(bBase - DATA_BASE) + index * 4, b[index]);
      },
      coreOptions: options.coreOptions ?? {},
    });
  }

  const add = runVector(0);
  expectStatus(add.result, "halt");
  assert.equal(add.core.getRegister(4), 3n);
  assert.deepEqual([0, 1, 2].map((index) => readU32(add.env.data, 0x240 + index * 4)), [4, 6, 0]);

  const sub = runVector(1);
  expectStatus(sub.result, "halt");
  assert.deepEqual([0, 1, 2].map((index) => readU32(sub.env.data, 0x240 + index * 4)), [
    (1 - 3) >>> 0, (2 - 4) >>> 0, (0xffffffff - 1) >>> 0,
  ]);

  const mul = runVector(2);
  expectStatus(mul.result, "halt");
  assert.deepEqual([0, 1, 2].map((index) => readU32(mul.env.data, 0x240 + index * 4)), [3, 8, 0xffffffff]);

  const xor = runVector(3);
  expectStatus(xor.result, "halt");
  assert.deepEqual([0, 1, 2].map((index) => readU32(xor.env.data, 0x240 + index * 4)), [
    1 ^ 3, 2 ^ 4, (0xffffffff ^ 1) >>> 0,
  ]);

  const inPlace = runVector(0, { a: [1, 2, 3], b: [10, 20, 30], cBase: baseA, bBase: baseB });
  expectStatus(inPlace.result, "halt");
  assert.equal(inPlace.core.getRegister(4), 3n);
  assert.deepEqual([0, 1, 2].map((index) => readU32(inPlace.env.data, 0x200 + index * 4)), [11, 22, 33]);

  const mismatch = runVector(0, { countB: 2n });
  expectStatus(mismatch.result, "fault");
  expectOutcomeFault({ kind: "fault", fault: mismatch.result.fault }, { status: Zcp3Status.Invalid });

  const partialOverlap = runVector(0, { cBase: baseA + 4n });
  expectStatus(partialOverlap.result, "fault");
  expectOutcomeFault({ kind: "fault", fault: partialOverlap.result.fault }, { status: Zcp3Status.Invalid });
  assert.deepEqual([0, 1, 2].map((index) => readU32(partialOverlap.env.data, 0x200 + index * 4)), [1, 2, 0xffffffff]);

  const empty = runVector(0, {
    count: 0n, countB: 0n, countC: 0n, aBase: 0x90000n, bBase: 0x90000n, cBase: 0x90000n,
  });
  expectStatus(empty.result, "halt");
  assert.equal(empty.core.getRegister(4), 0n);

  const limit = runVector(0, { coreOptions: { blockBytes: 8n } });
  expectStatus(limit.result, "fault");
  expectOutcomeFault({ kind: "fault", fault: limit.result.fault }, { status: Zcp3Status.Overflow });

  const roTarget = runVector(0, { cBase: RO_BASE });
  expectStatus(roTarget.result, "fault");
  expectOutcomeFault({ kind: "fault", fault: roTarget.result.fault }, { status: Zcp3Status.Denied });
  assert.deepEqual(readBytes(roTarget.env.ro, 0, 12), new Array(12).fill(0));

  const descDevice = runSingle(
    instr(51, 4, 1, 2, 3, 0, 0n),
    {
      setup(env) {
        env.installDevice({ start: 0x80000n, size: 64 });
      },
      prepare(core) {
        core.setRegister(1, 0x80000n);
        core.setRegister(2, DATA_BASE);
        core.setRegister(3, DATA_BASE);
      },
    },
  );
  expectOutcomeFault(descDevice.outcome, { status: Zcp3Status.Denied });
}

/* -------------------------------------------------------------------------- */
/* 6. Yield/halt/slices, preemption, trapset/trapret, svc, queue hooks        */
/* -------------------------------------------------------------------------- */

{
  const yielded = runProgram([
    instr(1, 1, 0, 0, 0, 0, 5n),
    instr(28),
    instr(1, 1, 0, 0, 0, 0, 6n),
    instr(40),
  ], { maxSteps: 10 });
  expectStatus(yielded.result, "yield");
  assert.equal(yielded.result.steps, 2);
  assert.equal(yielded.core.pc, 2n * 16n);
  assert.equal(yielded.core.getRegister(1), 5n);
  assert.equal(yielded.core.state().halted, false);
  const resumed = yielded.core.runSlice(10);
  assert.equal(resumed.kind, "halt");
  assert.equal(resumed.steps, 2);
  assert.equal(yielded.core.getRegister(1), 6n);
  assert.equal(yielded.core.pc, 4n * 16n);
  const afterHalt = yielded.core.runSlice(5);
  assert.equal(afterHalt.kind, "halt");
  assert.equal(afterHalt.steps, 0);
  assert.equal(yielded.core.step().kind, "halt");
}

{
  /* Bounded slices and preemption at instruction boundaries. */
  const loop = [instr(25, 0, 0, 0, 0, 0, 0n)];
  const limited = runProgram(loop, { maxSteps: 5 });
  assert.equal(limited.result.kind, "limit");
  assert.equal(limited.result.steps, 5);
  assert.equal(limited.core.pc, 0n);
  assert.equal(limited.core.state().retired, 5);

  let checks = 0;
  const seenOutcomes = [];
  const preempted = runProgram(loop, {
    maxSteps: 100,
    hooks: {
      shouldPreempt() {
        checks += 1;
        return checks > 2;
      },
      onStep(outcome) {
        seenOutcomes.push(outcome.kind);
      },
    },
  });
  assert.equal(preempted.result.kind, "preempted");
  assert.equal(preempted.result.steps, 2);
  assert.equal(preempted.core.pc, 0n);
  assert.equal(preempted.core.state().retired, 2);
  assert.deepEqual(seenOutcomes, ["continue", "continue"]);
  const afterPreempt = preempted.core.runSlice(3);
  assert.equal(afterPreempt.kind, "limit");
  assert.equal(afterPreempt.steps, 3);
  assert.equal(preempted.core.state().retired, 5);

  const immediatePreempt = runProgram(loop, {
    maxSteps: 10,
    hooks: {
      shouldPreempt() {
        return true;
      },
    },
  });
  assert.equal(immediatePreempt.result.kind, "preempted");
  assert.equal(immediatePreempt.result.steps, 0);
  assert.equal(immediatePreempt.core.state().retired, 0);
}

{
  /* trapset + fault trap delivery + trapret frame validation and resumePC rewrite. */
  const program = new Array(24).fill(instr(0));
  program[0] = instr(1, 10, 0, 0, 0, 0, 0x100n);
  program[1] = instr(1, 11, 0, 0, 0, 0, STACK_TOP);
  program[2] = instr(52, 0, 10, 11); // trapset entry=r10 stack=r11
  program[3] = instr(1, 12, 0, 0, 0, 0, RO_BASE);
  program[4] = instr(1, 13, 0, 0, 0, 0, 0x11223344n);
  program[5] = instr(19, 0, 12, 13, 0, 8, 0n); // fault at pc 0x50
  program[6] = instr(1, 14, 0, 0, 0, 0, 0xdeadn); // skipped via resumePC rewrite
  program[7] = instr(1, 5, 0, 0, 0, 0, 0x55n);
  program[8] = instr(40);
  program[16] = instr(1, 20, 0, 0, 0, 0, 0x70n);
  program[17] = instr(19, 0, 1, 20, 0, 8, 70n * 8n);
  program[18] = instr(39, 0, 1, 0, 0, 0, 0n); // trapret r1
  const recovered = runProgram(program, {
    setup(env) {
      writeBytes(env.ro, 0, [9, 9, 9, 9, 9, 9, 9, 9]);
    },
    coreOptions: { mode: 1, sourceSites: new Array(24).fill(null) },
    maxSteps: 100,
  });
  expectStatus(recovered.result, "halt");
  assert.equal(recovered.core.getRegister(5), 0x55n);
  assert.equal(recovered.core.getRegister(14), 0n);
  assert.equal(recovered.core.state().mode, 1);
  assert.equal(recovered.core.state().trapDepth, 0);
  assert.equal(recovered.core.state().trapStackTop, STACK_TOP);
  assert.equal(recovered.core.pc, 9n * 16n);
  assert.deepEqual(readBytes(recovered.env.ro, 0, 8), [9, 9, 9, 9, 9, 9, 9, 9]);
  const frameOffset = STACK_SIZE - 592;
  assert.equal(readWord(recovered.env.stack, frameOffset + 64 * 8), 0x50n);
  assert.equal(readWord(recovered.env.stack, frameOffset + 65 * 8), 1n);
  assert.equal(readWord(recovered.env.stack, frameOffset + 68 * 8), BigInt(Zcp3Status.Denied));
  assert.equal(readWord(recovered.env.stack, frameOffset + 69 * 8), RO_BASE);
  assert.equal(readWord(recovered.env.stack, frameOffset + 70 * 8), 0x70n);
  assert.equal(readWord(recovered.env.stack, frameOffset + 72 * 8), 1n);
  assert.equal(readWord(recovered.env.stack, frameOffset + 73 * 8), STACK_TOP);
}

{
  /* svc service trap: r2=1, frame reason=0 detail=envelope, trapret writes frame r5. */
  const program = new Array(24).fill(instr(0));
  program[0] = instr(1, 10, 0, 0, 0, 0, 0x100n);
  program[1] = instr(1, 11, 0, 0, 0, 0, STACK_TOP);
  program[2] = instr(52, 0, 10, 11);
  program[3] = instr(1, 12, 0, 0, 0, 0, DATA_BASE);
  program[4] = instr(27, 5, 12, 0, 0, 0, 0n); // svc D=r5 A=r12
  program[5] = instr(40);
  program[16] = instr(1, 21, 0, 0, 0, 0, DATA_BASE + 0x40n);
  program[17] = instr(19, 0, 21, 2, 0, 8, 0n); // data[0x40] = r2 (trap kind)
  program[18] = instr(1, 20, 0, 0, 0, 0, 42n);
  program[19] = instr(19, 0, 1, 20, 0, 8, 5n * 8n); // frame r5 = 42
  program[20] = instr(39, 0, 1, 0, 0, 0, 0n);
  const serviced = runProgram(program, {
    setup(env) { writeWord(env.data, 88, DATA_BASE + 128n); },
    coreOptions: { mode: 1, sourceSites: new Array(24).fill(null) },
    maxSteps: 100,
  });
  expectStatus(serviced.result, "halt");
  assert.equal(serviced.core.getRegister(5), 42n);
  assert.equal(serviced.core.state().mode, 1);
  assert.equal(serviced.core.state().trapDepth, 0);
  assert.equal(serviced.core.pc, 6n * 16n);
  assert.equal(readWord(serviced.env.data, 0x40), 1n);
  const frameOffset = STACK_SIZE - 592;
  assert.equal(readWord(serviced.env.stack, frameOffset + 64 * 8), 0x40n);
  assert.equal(readWord(serviced.env.stack, frameOffset + 65 * 8), 1n);
  assert.equal(readWord(serviced.env.stack, frameOffset + 68 * 8), 0n);
  assert.equal(readWord(serviced.env.stack, frameOffset + 69 * 8), DATA_BASE);
  assert.equal(readWord(serviced.env.stack, frameOffset + 70 * 8), 0x50n);
}

{
  /* User svc platform hook; missing handler/misaligned/unmapped rejections. */
  let svcCalls = 0;
  let seen = null;
  const hooked = runProgram([
    instr(1, 1, 0, 0, 0, 0, DATA_BASE),
    instr(27, 5, 1, 0, 0, 0, 0n),
    instr(40),
  ], {
    setup(env) {
      writeWord(env.data, 88, DATA_BASE + 128n);
      env.data[0] = 0xab;
    },
    coreOptions: {
      platform: {
        svc(envelope, address) {
          svcCalls += 1;
          seen = { length: envelope.length, first: envelope[0], address };
          return 7n;
        },
      },
    },
  });
  expectStatus(hooked.result, "halt");
  assert.equal(hooked.core.getRegister(5), 7n);
  assert.equal(svcCalls, 1);
  assert.deepEqual(seen, { length: 96, first: 0xab, address: DATA_BASE });

  const noHook = runProgram([
    instr(1, 1, 0, 0, 0, 0, DATA_BASE),
    instr(27, 5, 1, 0, 0, 0, 0n),
    instr(40),
  ], {
    setup(env) { writeWord(env.data, 88, DATA_BASE + 128n); },
    prepare(core) {
      core.setRegister(5, SEED);
    },
  });
  expectStatus(noHook.result, "fault");
  expectOutcomeFault({ kind: "fault", fault: noHook.result.fault }, {
    status: Zcp3Status.Unsupported,
    statusName: "UNSUPPORTED",
    pc: 16n,
    mnemonic: "svc",
  });
  assert.equal(noHook.core.getRegister(5), SEED);

  let hookCalls = 0;
  const misaligned = runSingle(
    instr(27, 5, 1, 0, 0, 0, 0n),
    {
      prepare(core) {
        core.setRegister(1, DATA_BASE + 1n);
        core.setRegister(5, SEED);
      },
      coreOptions: {
        platform: {
          svc() {
            hookCalls += 1;
            return 0n;
          },
        },
      },
    },
  );
  expectOutcomeFault(misaligned.outcome, { status: Zcp3Status.Fault, statusName: "FAULT" });
  assert.equal(hookCalls, 0);
  assert.equal(misaligned.core.getRegister(5), SEED);

  const unmapped = runSingle(
    instr(27, 5, 1, 0, 0, 0, 0n),
    (core) => {
      core.setRegister(1, 0x90000n);
      core.setRegister(5, SEED);
    },
  );
  expectOutcomeFault(unmapped.outcome, { status: Zcp3Status.Fault });
  assert.equal(unmapped.core.getRegister(5), SEED);
}

{
  /* trapset/trapret privilege, field alignment, no active frame, and fatal trap-stack exhaustion. */
  const userTrapSet = runSingle(instr(52, 0, 1, 2), (core) => {
    core.setRegister(1, 0x10n);
    core.setRegister(2, STACK_TOP);
  });
  expectOutcomeFault(userTrapSet.outcome, { status: Zcp3Status.Denied, statusName: "DENIED" });

  const userTrapRet = runSingle(instr(39, 0, 1), (core) => {
    core.setRegister(1, STACK_TOP - 592n);
  });
  expectOutcomeFault(userTrapRet.outcome, { status: Zcp3Status.Denied, statusName: "DENIED" });

  const supervisorCases = [
    [{ entry: 0n, stack: STACK_TOP }, Zcp3Status.Invalid],
    [{ entry: 0x21n, stack: STACK_TOP }, Zcp3Status.Fault],
    [{ entry: 0x10n, stack: STACK_TOP + 8n }, Zcp3Status.Fault],
    [{ entry: 0x10n, stack: 0x100n }, Zcp3Status.Invalid],
    [{ entry: DATA_BASE, stack: STACK_TOP }, Zcp3Status.Denied],
  ];
  for (const [values, status] of supervisorCases) {
    const out = runSingle(instr(52, 0, 1, 2), {
      coreOptions: { mode: 1 },
      prepare(core) {
        core.setRegister(1, values.entry);
        core.setRegister(2, values.stack);
      },
    });
    expectOutcomeFault(out.outcome, { status });
  }

  const noActiveFrame = runProgram([
    instr(1, 1, 0, 0, 0, 0, STACK_TOP - 592n),
    instr(39, 0, 1),
    instr(40),
  ], { coreOptions: { mode: 1 } });
  expectStatus(noActiveFrame.result, "fault");
  expectOutcomeFault({ kind: "fault", fault: noActiveFrame.result.fault }, {
    status: Zcp3Status.Denied,
    statusName: "DENIED",
    pc: 16n,
    mnemonic: "trapret",
  });

  const nested = new Array(20).fill(instr(0));
  nested[0] = instr(1, 10, 0, 0, 0, 0, 0x100n);
  nested[1] = instr(1, 11, 0, 0, 0, 0, STACK_BASE + 592n);
  nested[2] = instr(52, 0, 10, 11);
  nested[3] = instr(1, 12, 0, 0, 0, 0, RO_BASE);
  nested[4] = instr(1, 13, 0, 0, 0, 0, 1n);
  nested[5] = instr(19, 0, 12, 13, 0, 8, 0n);
  nested[16] = instr(6, 1, 1, 0); // handler faults divide-by-zero; no room for 2nd frame
  const exhausted = runProgram(nested, { coreOptions: { mode: 1 }, maxSteps: 100 });
  expectStatus(exhausted.result, "fault");
  expectOutcomeFault({ kind: "fault", fault: exhausted.result.fault }, {
    status: Zcp3Status.Invalid,
    statusName: "INVALID",
    pc: 0x100n,
  });
  assert.equal(exhausted.core.state().faulted, true);
  assert.equal(exhausted.core.state().trapDepth, 1);
  assert.equal(exhausted.core.state().pc, 0x100n);
}

{
  /* Source locations on runtime faults and decode faults inside the core. */
  const faultWithSites = runProgram([
    instr(1, 1, 0, 0, 0, 0, RO_BASE),
    instr(1, 2, 0, 0, 0, 0, 1n),
    instr(19, 0, 1, 2, 0, 8, 0n),
    instr(40),
  ], {
    coreOptions: {
      sourceFile: "demo.obr",
      sourceSites: [
        { line: 10, function: "main" },
        { line: 11, function: "main", file: "override.obr" },
        { line: 12, function: "faulty" },
      ],
    },
  });
  expectStatus(faultWithSites.result, "fault");
  const fault = expectOutcomeFault({ kind: "fault", fault: faultWithSites.result.fault }, {
    status: Zcp3Status.Denied,
    pc: 32n,
    mnemonic: "store",
    line: 12,
    file: "demo.obr",
    fn: "faulty",
  });
  assert.equal(fault.instructionIndex, 2);
  assert.match(fault.message, /demo\.obr:12/);
  assert.match(fault.message, /pc=0x0000000000000020/);

  const decodeEnv = makeEnv();
  const invalidInstruction = encodeZcp3(instr(18, 1, 2, 0, 0, 1));
  invalidInstruction[6] = 3;
  decodeEnv.code.set(invalidInstruction, 0);
  const decodeCore = new Zcp3Core(decodeEnv.memory(), {
    pc: 0n,
    codeBase: 0n,
    sourceFile: "bad.obr",
    sourceSites: [{ line: 20, function: "decodeFn" }],
  });
  const decodeOutcome = decodeCore.step();
  expectOutcomeFault(decodeOutcome, {
    status: Zcp3Status.Invalid,
    code: "InvalidWidth",
    field: "W",
    pc: 0n,
    line: 20,
    file: "bad.obr",
    fn: "decodeFn",
  });
}

{
  /* submit/complete/waitany through a bound queue platform hook; controlled rejections. */
  const submitSeen = [];
  const submitted = runProgram([
    instr(1, 1, 0, 0, 0, 0, 5n),
    instr(1, 2, 0, 0, 0, 0, DATA_BASE + 0x100n),
    instr(1, 3, 0, 0, 0, 0, 2n),
    instr(36, 4, 1, 2, 3),
    instr(40),
  ], {
    setup(env) {
      writeBytes(env.data, 0x100, [0x11, 0x22, 0x33]);
      env.data[0x100 + 96] = 0x44;
    },
    coreOptions: {
      platform: {
        queue: {
          submit(binding, envelopes) {
            submitSeen.push({ binding, count: envelopes.length, first: envelopes[0][0], second: envelopes[1][0] });
            return 1n;
          },
          complete() {
            return [];
          },
          waitAny() {
            return null;
          },
        },
      },
    },
  });
  expectStatus(submitted.result, "halt");
  assert.equal(submitted.core.getRegister(4), 1n);
  assert.deepEqual(submitSeen, [{ binding: 5n, count: 2, first: 0x11, second: 0x44 }]);

  let submitHookCalls = 0;
  const submitNoPlatform = runProgram([
    instr(1, 1, 0, 0, 0, 0, 5n),
    instr(1, 2, 0, 0, 0, 0, DATA_BASE + 0x100n),
    instr(1, 3, 0, 0, 0, 0, 1n),
    instr(36, 4, 1, 2, 3),
    instr(40),
  ], {
    prepare(core) {
      core.setRegister(4, SEED);
    },
  });
  expectStatus(submitNoPlatform.result, "fault");
  expectOutcomeFault({ kind: "fault", fault: submitNoPlatform.result.fault }, {
    status: Zcp3Status.Unsupported,
    mnemonic: "submit",
  });
  assert.equal(submitNoPlatform.core.getRegister(4), SEED);

  const submitTooMany = runSingle(
    instr(36, 4, 1, 2, 3),
    {
      prepare(core) {
        core.setRegister(1, 5n);
        core.setRegister(2, DATA_BASE);
        core.setRegister(3, 3n);
      },
      coreOptions: {
        vectors: 2n,
        platform: {
          queue: {
            submit() {
              submitHookCalls += 1;
              return 0n;
            },
            complete() {
              return [];
            },
            waitAny() {
              return null;
            },
          },
        },
      },
    },
  );
  expectOutcomeFault(submitTooMany.outcome, { status: Zcp3Status.Invalid });
  assert.equal(submitHookCalls, 0);

  const submitMisaligned = runSingle(instr(36, 4, 1, 2, 3), (core) => {
    core.setRegister(1, 5n);
    core.setRegister(2, DATA_BASE + 1n);
    core.setRegister(3, 1n);
  });
  expectOutcomeFault(submitMisaligned.outcome, { status: Zcp3Status.Fault });

  const submitBadHook = runSingle(
    instr(36, 4, 1, 2, 3),
    {
      prepare(core) {
        core.setRegister(1, 5n);
        core.setRegister(2, DATA_BASE);
        core.setRegister(3, 1n);
        core.setRegister(4, SEED);
      },
      coreOptions: {
        platform: {
          queue: {
            submit() {
              return 2n;
            },
            complete() {
              return [];
            },
            waitAny() {
              return null;
            },
          },
        },
      },
    },
  );
  expectOutcomeFault(submitBadHook.outcome, { status: Zcp3Status.Invalid });
  assert.equal(submitBadHook.core.getRegister(4), SEED);

  let completeSeen = null;
  const cq0 = new Uint8Array(64).fill(0x11);
  const cq1 = new Uint8Array(64).fill(0x22);
  const completed = runProgram([
    instr(1, 1, 0, 0, 0, 0, 5n),
    instr(1, 2, 0, 0, 0, 0, 3n),
    instr(1, 3, 0, 0, 0, 0, DATA_BASE + 0x200n),
    instr(37, 4, 1, 2, 3, 0, 2n),
    instr(40),
  ], {
    coreOptions: {
      platform: {
        queue: {
          submit() {
            return 0n;
          },
          complete(binding, queue, capacity) {
            completeSeen = { binding, queue, capacity };
            return [cq0, cq1];
          },
          waitAny() {
            return null;
          },
        },
      },
    },
  });
  expectStatus(completed.result, "halt");
  assert.equal(completed.core.getRegister(4), 2n);
  assert.deepEqual(completeSeen, { binding: 5n, queue: 3n, capacity: 2 });
  assert.deepEqual(readBytes(completed.env.data, 0x200, 64), new Array(64).fill(0x11));
  assert.deepEqual(readBytes(completed.env.data, 0x240, 64), new Array(64).fill(0x22));

  const completeNoPlatform = runProgram([
    instr(1, 1, 0, 0, 0, 0, 5n),
    instr(1, 2, 0, 0, 0, 0, 3n),
    instr(1, 3, 0, 0, 0, 0, DATA_BASE + 0x200n),
    instr(37, 4, 1, 2, 3, 0, 1n),
    instr(40),
  ], {
    prepare(core) {
      core.setRegister(4, SEED);
    },
  });
  expectOutcomeFault({ kind: "fault", fault: completeNoPlatform.result.fault }, {
    status: Zcp3Status.Unsupported,
    mnemonic: "complete",
  });

  const completeCapacity = runSingle(instr(37, 4, 1, 2, 3, 0, 3n), {
    coreOptions: { vectors: 2n },
    prepare(core) {
      core.setRegister(1, 5n);
      core.setRegister(2, 3n);
      core.setRegister(3, DATA_BASE + 0x200n);
    },
  });
  expectOutcomeFault(completeCapacity.outcome, { status: Zcp3Status.Invalid });

  const completeMisaligned = runSingle(instr(37, 4, 1, 2, 3, 0, 1n), (core) => {
    core.setRegister(1, 5n);
    core.setRegister(2, 3n);
    core.setRegister(3, DATA_BASE + 4n);
  });
  expectOutcomeFault(completeMisaligned.outcome, { status: Zcp3Status.Fault });

  const completeRo = runSingle(instr(37, 4, 1, 2, 3, 0, 1n), (core) => {
    core.setRegister(1, 5n);
    core.setRegister(2, 3n);
    core.setRegister(3, RO_BASE);
  });
  expectOutcomeFault(completeRo.outcome, { status: Zcp3Status.Denied });

  const completeTooMany = runSingle(instr(37, 4, 1, 2, 3, 0, 1n), {
    prepare(core) {
      core.setRegister(1, 5n);
      core.setRegister(2, 3n);
      core.setRegister(3, DATA_BASE + 0x200n);
    },
    coreOptions: {
      platform: {
        queue: {
          submit() {
            return 0n;
          },
          complete() {
            return [cq0, cq1];
          },
          waitAny() {
            return null;
          },
        },
      },
    },
  });
  expectOutcomeFault(completeTooMany.outcome, { status: Zcp3Status.Invalid });
  assert.deepEqual(readBytes(completeTooMany.env.data, 0x200, 64), new Array(64).fill(0));

  const completeBadSize = runSingle(instr(37, 4, 1, 2, 3, 0, 1n), {
    prepare(core) {
      core.setRegister(1, 5n);
      core.setRegister(2, 3n);
      core.setRegister(3, DATA_BASE + 0x200n);
    },
    coreOptions: {
      platform: {
        queue: {
          submit() {
            return 0n;
          },
          complete() {
            return [new Uint8Array(32)];
          },
          waitAny() {
            return null;
          },
        },
      },
    },
  });
  expectOutcomeFault(completeBadSize.outcome, { status: Zcp3Status.Invalid });
  assert.deepEqual(readBytes(completeBadSize.env.data, 0x200, 64), new Array(64).fill(0));

  let waitSeen = null;
  const waitTable = 0x300;
  const waitProgram = [
    instr(1, 1, 0, 0, 0, 0, DATA_BASE + BigInt(waitTable)),
    instr(1, 2, 0, 0, 0, 0, 2n),
    instr(1, 3, 0, 0, 0, 0, 0x12345n),
    instr(38, 4, 1, 2, 3),
    instr(40),
  ];
  const waitReady = runProgram(waitProgram, {
    setup(env) {
      writeWord(env.data, waitTable, 5n);
      writeWord(env.data, waitTable + 8, 1n);
      writeWord(env.data, waitTable + 16, 6n);
      writeWord(env.data, waitTable + 24, 2n);
    },
    coreOptions: {
      platform: {
        queue: {
          submit() {
            return 0n;
          },
          complete() {
            return [];
          },
          waitAny(items, deadline) {
            waitSeen = { items, deadline };
            return 1;
          },
        },
      },
    },
  });
  expectStatus(waitReady.result, "halt");
  assert.equal(waitReady.core.getRegister(4), 1n);
  assert.equal(waitSeen.deadline, 0x12345n);
  assert.deepEqual(waitSeen.items, [{ binding: 5n, queue: 1n }, { binding: 6n, queue: 2n }]);

  const waitTimeout = runProgram(waitProgram, {
    setup(env) {
      writeWord(env.data, waitTable, 5n);
      writeWord(env.data, waitTable + 8, 1n);
      writeWord(env.data, waitTable + 16, 6n);
      writeWord(env.data, waitTable + 24, 2n);
    },
    coreOptions: {
      platform: {
        queue: {
          submit() {
            return 0n;
          },
          complete() {
            return [];
          },
          waitAny() {
            return null;
          },
        },
      },
    },
  });
  expectStatus(waitTimeout.result, "halt");
  assert.equal(waitTimeout.core.getRegister(4), U64_MAX);

  const waitNegative = runProgram(waitProgram, {
    setup(env) {
      writeWord(env.data, waitTable, 5n);
      writeWord(env.data, waitTable + 8, 1n);
      writeWord(env.data, waitTable + 16, 6n);
      writeWord(env.data, waitTable + 24, 2n);
    },
    coreOptions: {
      platform: {
        queue: {
          submit() {
            return 0n;
          },
          complete() {
            return [];
          },
          waitAny() {
            return -1n;
          },
        },
      },
    },
  });
  expectStatus(waitNegative.result, "halt");
  assert.equal(waitNegative.core.getRegister(4), U64_MAX);

  const waitBadIndex = runProgram(waitProgram, {
    setup(env) {
      writeWord(env.data, waitTable, 5n);
      writeWord(env.data, waitTable + 8, 1n);
      writeWord(env.data, waitTable + 16, 6n);
      writeWord(env.data, waitTable + 24, 2n);
    },
    coreOptions: {
      platform: {
        queue: {
          submit() {
            return 0n;
          },
          complete() {
            return [];
          },
          waitAny() {
            return 5;
          },
        },
      },
    },
  });
  expectStatus(waitBadIndex.result, "fault");
  expectOutcomeFault({ kind: "fault", fault: waitBadIndex.result.fault }, { status: Zcp3Status.Invalid });

  const waitNoPlatform = runProgram(waitProgram, {
    setup(env) {
      writeWord(env.data, waitTable, 5n);
      writeWord(env.data, waitTable + 8, 1n);
      writeWord(env.data, waitTable + 16, 6n);
      writeWord(env.data, waitTable + 24, 2n);
    },
  });
  expectOutcomeFault({ kind: "fault", fault: waitNoPlatform.result.fault }, {
    status: Zcp3Status.Unsupported,
    mnemonic: "waitany",
  });

  const waitMisaligned = runSingle(instr(38, 4, 1, 2, 3), (core) => {
    core.setRegister(1, DATA_BASE + 1n);
    core.setRegister(2, 1n);
    core.setRegister(3, 0n);
  });
  expectOutcomeFault(waitMisaligned.outcome, { status: Zcp3Status.Fault });

  const waitTooMany = runSingle(instr(38, 4, 1, 2, 3), {
    coreOptions: { vectors: 1n },
    prepare(core) {
      core.setRegister(1, DATA_BASE);
      core.setRegister(2, 2n);
      core.setRegister(3, 0n);
    },
  });
  expectOutcomeFault(waitTooMany.outcome, { status: Zcp3Status.Invalid });
}

/* -------------------------------------------------------------------------- */
/* 7. ZBIN runtime loader: relocation, readonly image, cache, atomic replace   */
/* -------------------------------------------------------------------------- */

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

function utf8Bytes(text) {
  return Uint8Array.from(Buffer.from(text, "utf8"));
}

function u16Bytes(value) {
  return Uint8Array.from([value & 0xff, (value >>> 8) & 0xff]);
}

function u64Bytes(value) {
  const out = new Uint8Array(8);
  writeWord(out, 0, value);
  return out;
}

function alignUpBig(value, alignment) {
  const remainder = value % alignment;
  return remainder === 0n ? value : value + (alignment - remainder);
}

function buildZbinContainer({ kind, sections, entry = 0n, stackBytes = 0n }) {
  const placed = [];
  let cursor = 64n + BigInt(sections.length) * 48n;
  for (const section of sections) {
    const data = section.bytes instanceof Uint8Array ? section.bytes : Uint8Array.from(section.bytes);
    const alignment = section.alignment ?? (section.type === 1 ? 16n : 1n);
    const offset = alignUpBig(cursor, alignment);
    const fileSize = BigInt(data.length);
    const memorySize = section.memorySize ?? fileSize;
    const rights = section.rights ?? (section.type === 1 ? 5n : section.type === 3 ? 3n : 1n);
    placed.push({ type: section.type, data, alignment, offset, fileSize, memorySize, rights });
    cursor = offset + fileSize;
  }
  const fileBytes = cursor;
  const header = concatParts(
    Uint8Array.from(Buffer.from("ZBIN", "latin1")),
    u16Bytes(1),
    u16Bytes(kind),
    u64Bytes(fileBytes),
    u64Bytes(entry),
    u64Bytes(64n),
    u64Bytes(BigInt(placed.length)),
    u64Bytes(stackBytes),
    u64Bytes(0n),
    u64Bytes(0n),
  );
  const directory = new Uint8Array(placed.length * 48);
  placed.forEach((section, index) => {
    const at = index * 48;
    writeWord(directory, at, BigInt(section.type));
    writeWord(directory, at + 8, section.offset);
    writeWord(directory, at + 16, section.fileSize);
    writeWord(directory, at + 24, section.memorySize);
    writeWord(directory, at + 32, section.alignment);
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
  assert.equal(position, fileBytes);
  return concatParts(...parts);
}

function makeStrTable(names) {
  const parts = [];
  const offsets = new Map();
  let offset = 0n;
  for (const name of names) {
    const bytes = utf8Bytes(name);
    const entry = concatParts(u64Bytes(BigInt(bytes.length)), bytes);
    if (!offsets.has(name)) offsets.set(name, offset);
    parts.push(entry);
    offset += BigInt(entry.length);
  }
  return { bytes: concatParts(...parts), offsets };
}

function makeSymEntry({ nameOffset, section, offset, size, binding, module }) {
  return concatParts(
    u64Bytes(nameOffset),
    u64Bytes(section),
    u64Bytes(offset),
    u64Bytes(size),
    u64Bytes(binding),
    u64Bytes(module),
  );
}

function makeRelEntry({ section, offset, symbol, kind = 1n, addend = 0n }) {
  return concatParts(
    u64Bytes(section),
    u64Bytes(offset),
    u64Bytes(symbol),
    u64Bytes(kind),
    u64Bytes(addend),
  );
}

function buildZbinImage({
  kind = 1,
  code,
  ro = null,
  data = null,
  dataMemorySize = null,
  symbols = [],
  relocations = [],
  entry = 0n,
  stackBytes = 0n,
}) {
  const names = [];
  const addName = (name) => {
    if (!names.includes(name)) names.push(name);
  };
  for (const symbol of symbols) {
    addName(symbol.name);
    if (typeof symbol.moduleName === "string") addName(symbol.moduleName);
  }
  const strings = names.length > 0 || relocations.length > 0 ? makeStrTable(names) : null;
  const sectionTypes = [1];
  if (ro !== null) sectionTypes.push(2);
  if (data !== null) sectionTypes.push(3);
  if (strings !== null) sectionTypes.push(4);
  if (symbols.length > 0) sectionTypes.push(5);
  if (relocations.length > 0) sectionTypes.push(6);
  const symParts = [];
  for (const symbol of symbols) {
    const table = strings;
    assert.ok(table !== null);
    const binding = symbol.binding ?? 0;
    const nameOffset = table.offsets.get(symbol.name);
    assert.ok(nameOffset !== undefined);
    let section = 0n;
    let offset = 0n;
    let size = 0n;
    let module = 0n;
    if (binding === 2) {
      if (typeof symbol.moduleName === "string") {
        const moduleOffset = table.offsets.get(symbol.moduleName);
        assert.ok(moduleOffset !== undefined);
        module = moduleOffset + 1n;
      }
    } else {
      section = BigInt(symbol.section);
      offset = symbol.offset ?? 0n;
      size = symbol.size ?? 16n;
    }
    symParts.push(makeSymEntry({
      nameOffset,
      section,
      offset,
      size,
      binding: BigInt(binding),
      module,
    }));
  }
  const relParts = [];
  for (const rel of relocations) {
    relParts.push(makeRelEntry({
      section: rel.section ?? 0n,
      offset: rel.offset ?? 0n,
      symbol: rel.symbol ?? 0n,
      kind: rel.kind ?? 1n,
      addend: rel.addend ?? 0n,
    }));
  }
  const sections = [{ type: 1, bytes: code }];
  if (ro !== null) sections.push({ type: 2, bytes: ro });
  if (data !== null) {
    sections.push({
      type: 3,
      bytes: data,
      ...(dataMemorySize !== null ? { memorySize: dataMemorySize } : {}),
    });
  }
  if (strings !== null) sections.push({ type: 4, bytes: strings.bytes });
  if (symbols.length > 0) sections.push({ type: 5, bytes: concatParts(...symParts) });
  if (relocations.length > 0) sections.push({ type: 6, bytes: concatParts(...relParts) });
  return buildZbinContainer({ kind, sections, entry, stackBytes });
}

/* Main relocated executable: load input RO word, double it, store DATA + stack, halt. */
const mainProgram = [
  instr(1, 1, 0, 0, 0, 0, 0n), // I patched to input symbol
  instr(1, 2, 0, 0, 0, 0, 0n), // I patched to output symbol
  instr(18, 3, 1, 0, 0, 8, 0n), // r3 = [r1]
  instr(3, 4, 3, 3), // r4 = r3 * 2
  instr(19, 0, 2, 4, 0, 8, 0n), // [r2] = r4
  instr(1, 5, 0, 0, 0, 0, 8n),
  instr(4, 6, 63, 5), // r6 = r63 - 8
  instr(19, 0, 6, 4, 0, 8, 0n), // stack word = r4
  instr(40),
];
function buildMainImage(inputValue = 21n) {
  return buildZbinImage({
    kind: 1,
    code: encodeProgram(mainProgram),
    ro: u64Bytes(inputValue),
    data: new Uint8Array(8),
    dataMemorySize: 16n,
    symbols: [
      { name: "input", section: 1, offset: 0n, size: 8n, binding: 1 },
      { name: "output", section: 2, offset: 0n, size: 8n, binding: 1 },
    ],
    relocations: [
      { section: 0n, offset: 8n, symbol: 0n, kind: 1n, addend: 0n },
      { section: 0n, offset: 24n, symbol: 1n, kind: 1n, addend: 0n },
    ],
    entry: 0n,
    stackBytes: 4096n,
  });
}

{
  const mainImage = buildMainImage(21n);
  const runtime = new ZbinRuntime();
  const inspected = runtime.inspect(mainImage, { role: "exec" });
  assert.equal(inspected.format, "ZBIN");
  assert.equal(inspected.kind, 1);
  assert.equal(inspected.readOnlyImage, true);
  assert.equal(inspected.zbin?.entry, 0n);
  assert.ok(inspected.plan !== null);
  assert.equal(inspected.plan.readonlyImage, true);
  assert.ok(inspected.plan.mappings.every((mapping) => !(mapping.writable && mapping.executable)));
  const missAfterInspect = runtime.cacheStats();
  assert.deepEqual([missAfterInspect.hits, missAfterInspect.misses], [0, 1]);
  runtime.inspect(Uint8Array.from(mainImage), { role: "exec" });
  const contentHit = runtime.cacheStats();
  assert.deepEqual([contentHit.hits, contentHit.misses], [1, 1]);
  runtime.inspect(buildMainImage(22n), { role: "exec" });
  const contentMiss = runtime.cacheStats();
  assert.deepEqual([contentMiss.hits, contentMiss.misses], [1, 2]);

  const sourceSites = mainProgram.map((_, index) => ({
    line: 100 + index,
    function: "main",
    file: "main.obr",
  }));
  const installed = runtime.loadExecutable(mainImage, {
    sourceSites,
    sourceFile: "main.obr",
  });
  assert.equal(runtime.current(), installed);
  assert.equal(installed.readonlyImage, true);
  assert.equal(installed.relocationPatches, 2);
  assert.equal(installed.entry, installed.plan.entry?.address);
  assert.equal(installed.stackTop, installed.plan.stack?.topAddress ?? null);
  assert.equal(installed.core.pc, installed.entry);
  assert.equal(installed.core.state().mode, 0);
  assert.equal(installed.core.getRegister(63), installed.stackTop);
  assert.equal(installed.core.getRegister(1), 0n);
  assert.ok(installed.plan.stack !== null);
  assert.ok(installed.plan.stack.guard.bytes > 0n);

  const inputAddress = installed.exportAddress(null, "input");
  const outputAddress = installed.exportAddress(null, "output");
  assert.notEqual(inputAddress, null);
  assert.notEqual(outputAddress, null);
  assert.equal(inputAddress, installed.plan.main.mappings.find((mapping) => mapping.sectionType === 2)?.address);
  assert.equal(outputAddress, installed.plan.main.mappings.find((mapping) => mapping.sectionType === 3)?.address);
  assert.equal(installed.wordAt(installed.entry + 8n), inputAddress);
  assert.equal(installed.wordAt(installed.entry + 24n), outputAddress);
  assert.equal(installed.wordAt(inputAddress), 21n);
  assert.equal(installed.wordAt(outputAddress), 0n);

  const mappingDescriptions = installed.memory.describeMappings();
  const byLabel = new Map(mappingDescriptions.map((item) => [item.label, item]));
  const codeDesc = byLabel.get("main:CODE");
  const roDesc = byLabel.get("main:RO");
  const dataDesc = byLabel.get("main:DATA");
  const stackDesc = byLabel.get("main:stack");
  assert.ok(codeDesc !== undefined && codeDesc.readable && !codeDesc.writable && codeDesc.executable);
  assert.ok(roDesc !== undefined && roDesc.readable && !roDesc.writable && !roDesc.executable);
  assert.ok(dataDesc !== undefined && dataDesc.readable && dataDesc.writable && !dataDesc.executable);
  assert.ok(stackDesc !== undefined && stackDesc.readable && stackDesc.writable && !stackDesc.executable);
  assert.ok(mappingDescriptions.every((item) => !(item.writable && item.executable)));

  const spaceLabels = (installed.space.mappings ?? []).map((range) => range.label);
  assert.ok(spaceLabels.includes("main:CODE"));
  assert.ok(spaceLabels.includes("main:RO"));
  assert.ok(spaceLabels.includes("main:DATA"));
  assert.ok(spaceLabels.includes("main:stack"));
  assert.ok(spaceLabels.includes("main:stack-guard"));

  assert.throws(
    () => installed.readMemory(installed.plan.stack.guard.address, 1),
    (error) => error instanceof Zcp3MemoryAccessError && error.status === Zcp3Status.Fault,
  );

  const outcome = installed.core.runSlice(1000);
  expectStatus(outcome, "halt");
  assert.equal(installed.core.getRegister(3), 21n);
  assert.equal(installed.core.getRegister(4), 42n);
  assert.equal(installed.wordAt(outputAddress), 42n);
  assert.equal(installed.wordAt(installed.stackTop - 8n), 42n);
  assert.equal(installed.core.state().retired, 9);
  assert.equal(runtime.current(), installed);
}

{
  /* Readonly image mapping rejects store in a real ZBIN executable with source location. */
  const roStoreProgram = [
    instr(1, 1, 0, 0, 0, 0, 0n), // I patched to RO symbol
    instr(1, 2, 0, 0, 0, 0, 0x99n),
    instr(19, 0, 1, 2, 0, 8, 0n), // store to RO -> DENIED
    instr(40),
  ];
  const roImage = buildZbinImage({
    kind: 1,
    code: encodeProgram(roStoreProgram),
    ro: Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]),
    symbols: [{ name: "roArea", section: 1, offset: 0n, size: 8n, binding: 1 }],
    relocations: [{ section: 0n, offset: 8n, symbol: 0n, kind: 1n, addend: 0n }],
    stackBytes: 4096n,
  });
  const runtime = new ZbinRuntime();
  const installed = runtime.loadExecutable(roImage, {
    sourceFile: "ro-store.obr",
    sourceSites: [
      { line: 10, function: "main" },
      { line: 11, function: "main" },
      { line: 12, function: "writeRo" },
      { line: 13, function: "main" },
    ],
  });
  const roAddress = installed.exportAddress(null, "roArea");
  assert.notEqual(roAddress, null);
  const result = installed.core.runSlice(100);
  expectStatus(result, "fault");
  const fault = expectOutcomeFault({ kind: "fault", fault: result.fault }, {
    status: Zcp3Status.Denied,
    statusName: "DENIED",
    pc: 32n,
    mnemonic: "store",
    line: 12,
    file: "ro-store.obr",
    fn: "writeRo",
  });
  assert.equal(fault.instructionIndex, 2);
  assert.deepEqual([...installed.readMemory(roAddress, 8)], [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(installed.core.state().faulted, true);

  /* Failed reload keeps current installation unchanged. */
  assert.throws(() => runtime.loadExecutable(roImage.slice(0, roImage.length - 1)), (error) => {
    assert.ok(typeof error.code === "string" && error.code.length > 0);
    return true;
  });
  assert.equal(runtime.current(), installed);
  assert.deepEqual([...installed.readMemory(roAddress, 8)], [1, 2, 3, 4, 5, 6, 7, 8]);
}

{
  /* Atomic driver/exec role handling and base-space conflict rejection. */
  const haltImage = buildZbinImage({
    kind: 1,
    code: encodeProgram([instr(40)]),
    stackBytes: 4096n,
  });
  const driverImage = buildZbinImage({
    kind: 3,
    code: encodeProgram([instr(40)]),
    stackBytes: 4096n,
  });
  const runtime = new ZbinRuntime();
  assert.throws(
    () => runtime.loadExecutable(driverImage, { role: "exec" }),
    (error) => error.code === "ZBIN_ROLE",
  );
  assert.equal(runtime.current(), null);
  const driver = runtime.loadExecutable(driverImage, { role: "driver" });
  assert.throws(() => runtime.loadExecutable(driverImage, { role: "driver", supervisor: true }), /supervisor/);
  assert.equal(runtime.current(), driver);
  assert.equal(driver.main.image.kind, 3);
  assert.equal(driver.core.runSlice(10).kind, "halt");

  const conflictRuntime = new ZbinRuntime({
    space: {
      mappings: [],
      leases: [{ start: 0n, length: 4096n, label: "busy-lease" }],
    },
  });
  assert.throws(
    () => conflictRuntime.loadExecutable(haltImage),
    (error) => error.code === "ZBIN_TARGET_CONFLICT",
  );
  assert.equal(conflictRuntime.current(), null);
}

{
  /* Shared library dependency relocation, cache reuse, and atomic replacement. */
  const libA = buildZbinImage({
    kind: 2,
    code: encodeProgram([instr(40)]),
    ro: u64Bytes(21n),
    symbols: [{ name: "libvalue", section: 1, offset: 0n, size: 8n, binding: 1 }],
  });
  const libB = buildZbinImage({
    kind: 2,
    code: encodeProgram([instr(40)]),
    ro: u64Bytes(99n),
    symbols: [{ name: "libvalue", section: 1, offset: 0n, size: 8n, binding: 1 }],
  });
  const libBad = buildZbinImage({
    kind: 2,
    code: encodeProgram([instr(40)]),
    ro: u64Bytes(7n),
    symbols: [{ name: "other", section: 1, offset: 0n, size: 8n, binding: 1 }],
  });
  const mainLib = buildZbinImage({
    kind: 1,
    code: encodeProgram([
      instr(1, 1, 0, 0, 0, 0, 0n), // I patched to imported libvalue
      instr(18, 2, 1, 0, 0, 8, 0n),
      instr(3, 3, 2, 2), // r3 = 2 * libvalue
      instr(40),
    ]),
    symbols: [{ name: "libvalue", binding: 2, moduleName: "liba" }],
    relocations: [{ section: 0n, offset: 8n, symbol: 0n, kind: 1n, addend: 0n }],
    stackBytes: 4096n,
  });

  const runtime = new ZbinRuntime();
  assert.equal(runtime.installLibrary("liba", libA), null);
  assert.equal(runtime.current(), null);
  assert.deepEqual(runtime.libraryNames(), ["liba"]);
  assert.throws(() => runtime.replaceLibrary("missing", libA), (error) => {
    return error instanceof ZbinRuntimeError && error.code === "ZBIN_RUNTIME_LIBRARY";
  });
  assert.throws(() => runtime.installLibrary("bad", Uint8Array.from([1, 2, 3])), (error) => {
    assert.ok(typeof error.code === "string" && error.code.length > 0);
    return true;
  });
  assert.deepEqual(runtime.libraryNames(), ["liba"]);

  const instA = runtime.loadExecutable(mainLib);
  const libAddrA = instA.exportAddress("liba", "libvalue");
  assert.notEqual(libAddrA, null);
  assert.equal(instA.wordAt(libAddrA), 21n);
  assert.equal(instA.moduleOrder.includes("liba"), true);
  const resultA = instA.core.runSlice(100);
  expectStatus(resultA, "halt");
  assert.equal(instA.core.getRegister(3), 42n);

  const oldLibSpaceSnapshot = JSON.stringify(instA.space, (_, value) => (typeof value === "bigint" ? value.toString() : value));
  const instB = runtime.replaceLibrary("liba", libB);
  assert.ok(instB !== null);
  assert.notEqual(instB, instA);
  assert.equal(runtime.current(), instB);
  const libAddrB = instB.exportAddress("liba", "libvalue");
  assert.notEqual(libAddrB, null);
  assert.equal(instB.wordAt(libAddrB), 99n);
  assert.equal(instA.wordAt(libAddrA), 21n, "old installation keeps old library bytes");
  assert.equal(instA.core.getRegister(3), 42n);
  assert.equal(
    JSON.stringify(instA.space, (_, value) => (typeof value === "bigint" ? value.toString() : value)),
    oldLibSpaceSnapshot,
  );
  assert.equal(instB.core.state().retired, 0);

  assert.throws(() => runtime.replaceLibrary("liba", libBad), (error) => {
    assert.equal(error.code, "ZBIN_UNRESOLVED_SYMBOL");
    return true;
  });
  assert.equal(runtime.current(), instB);
  assert.deepEqual(runtime.libraryNames(), ["liba"]);
  assert.equal(instB.wordAt(libAddrB), 99n);
  assert.equal(instB.core.state().retired, 0, "failed replacement leaves new core untouched");
  assert.equal(instB.core.runSlice(100).kind, "halt");
  assert.equal(instB.core.getRegister(3), 198n);

  assert.throws(() => runtime.replaceLibrary("liba", libB.slice(0, libB.length - 1)), (error) => {
    assert.ok(typeof error.code === "string" && error.code.length > 0);
    return true;
  });
  assert.equal(runtime.current(), instB);

  /* Inline libraries option validates/plans in one atomic load. */
  const inlineRuntime = new ZbinRuntime();
  const inline = inlineRuntime.loadExecutable(mainLib, {
    libraries: [{ name: "liba", bytes: libA }],
  });
  assert.equal(inlineRuntime.current(), inline);
  assert.equal(inline.core.runSlice(100).kind, "halt");
  assert.equal(inline.core.getRegister(3), 42n);
}

{
  const runtime = new ZbinRuntime();
  for (const magic of ["ZZAP", "ZPB1", "ZNB1"]) {
    const bytes = new Uint8Array(64);
    bytes.set(Buffer.from(magic));
    assert.throws(() => runtime.inspect(bytes, { role: "exec" }), error => error.code === "IMAGE_MAGIC");
    assert.throws(() => runtime.loadExecutable(bytes), error => error.code === "IMAGE_MAGIC");
  }
  assert.equal(runtime.current(), null);
}

{
  const bytes = buildZbinImage({ kind: 1, stackBytes: 4096n,
    code: encodeProgram([instr(56, 5, 0, 0, 0, 0, 0x10024n), instr(40)]) });
  let calls = 0;
  const runtime = new ZbinRuntime({ platform: { platformCall() { calls++; return 7; } } });
  for (const supervisor of [false, true, false]) {
    const image = runtime.loadExecutable(bytes, supervisor ? { supervisor: true } : {});
    image.core.setRegister(0, 0n);
    const result = image.runSlice(2);
    if (supervisor) assert.equal(image.core.getRegister(5), 7n);
    else assert.equal(result.fault.status, Zcp3Status.Denied);
  }
  assert.equal(calls, 1);
}

/* §3.2: exercise both compact dispatch and the observed single-step path. */
for (const hooks of [{}, { onStep() {} }]) {
  const op = (selector) => instr(56, 5, 1, 2, 0, 0, selector);
  const query = op(0x20001n);
  assert.throws(() => encodeZcp3(op(1n << 32n)), { field: "I" });
  assert.equal(decodeZcp3(encodeZcp3(op(0xffffffffn))).I, 0xffffffffn);
  let calls = 0;
  const reject = (mode, selector, address, count, expected, change) => {
    const env = makeEnv();
    env.installDevice({ read() { assert.fail("platform read MMIO"); }, write() { assert.fail(); } });
    installProgram(env, [op(selector)]);
    if (change) env.code[change[0]] = change[1];
    const core = env.core({ mode, platform: { platformCall() { calls++; return 0; } } });
    core.setRegister(1, address);
    core.setRegister(2, count);
    core.setRegister(5, SEED);
    const result = core.runSlice(1, hooks);
    assert.equal(result.fault?.status, expected, result.fault?.detail);
    assert.equal(result.state.retired, 0);
    assert.equal(result.state.pc, 0n);
    assert.equal(core.getRegister(5), SEED);
    assert.equal(calls, 0);
  };
  for (const change of [[2,64], [3,64], [4,64], [5,1], [6,8], [7,1], [12,1]]) {
    reject(1, query.I, DATA_BASE, 3n, Zcp3Status.Invalid, change);
    reject(0, query.I, 0x80000n, 3n, Zcp3Status.Denied, change);
  }
  reject(0, query.I, DATA_BASE, 3n, Zcp3Status.Denied);
  reject(0, 0xffffffffn, 1n, 129n, Zcp3Status.Denied);
  for (const [a, b] of [[0n,3n], [DATA_BASE,0n], [DATA_BASE,2n], [DATA_BASE,129n], [DATA_BASE+1n,3n], [(1n<<64n)-8n,3n]]) {
    reject(1, query.I, a, b, Zcp3Status.Invalid);
  }
  for (const a of [0x80000n, 0x90000n, STACK_TOP - 8n]) reject(1, query.I, a, 3n, Zcp3Status.Fault);
  reject(1, 0x10004n, 0n, 0n, Zcp3Status.Unsupported);
  reject(1, 0xffffffffn, 0n, 0n, Zcp3Status.Unsupported);
  const empty = op(0x10024n);
  assert.equal(runProgram([empty], { hooks, coreOptions: { mode: 1 } }).result.fault.status, Zcp3Status.Unsupported);
  const sync = runProgram([empty, instr(40)], { hooks, coreOptions: { mode: 1, platform: {
    platformCall(g, o, args, core, a) {
      assert.deepEqual([g, o, [...args], a], [1n, 36n, [], 0n]);
      assert.throws(() => core.runSlice(1), /recursive/);
      return -13;
    },
  } } });
  assert.equal(sync.core.getRegister(5), BigInt.asUintN(64, -13n));
  for (const fail of [false, true]) {
    const env = makeEnv();
    installProgram(env, [query, instr(40), instr(39, 0, 1)]);
    const values = [1n, SEED, 0x8000000000000001n];
    values.forEach((v, i) => writeWord(env.data, 4088 + 8*i, v));
    calls = 0;
    const core = env.core({ mode: 1, platform: { platformCall(g, o, args, source, a) {
      calls++;
      assert.equal(source, core);
      assert.deepEqual([g, o, [...args], a], [2n, 1n, values, DATA_BASE + 4088n]);
      assert.ok(Object.isFrozen(args));
      return null;
    } } });
    core.armInterruptTrapStack(STACK_TOP);
    core.setRegister(1, DATA_BASE + 4088n);
    core.setRegister(2, 3n);
    core.setRegister(5, SEED);
    assert.equal(core.runSlice(4, hooks).kind, "service-wait");
    const call = core.pendingPlatformCall;
    env.data.fill(0);
    assert.equal(core.enterExternalTrap(32n, 0n), false);
    assert.equal(core.runSlice(4, hooks).kind, "service-wait");
    assert.equal(core.state().retired, 0);
    assert.equal(core.state().pc, 0n);
    assert.deepEqual([...call.args], values);
    assert.throws(() => core.completePlatformCall({ ...call }, 0n), /stale/);
    core.completePlatformCall(call, fail ? new Core.Zcp3ExecError(Zcp3Status.Denied, "async denied") : -1n);
    assert.throws(() => core.completePlatformCall(call, 0n), /stale/);
    assert.equal(core.runSlice(1, { ...hooks, shouldPreempt: () => true }).kind, "preempted");
    const result = core.runSlice(1, hooks);
    assert.equal(result.kind, fail ? "fault" : "limit");
    if (fail) assert.equal(result.fault.status, Zcp3Status.Denied);
    assert.equal(result.state.pc, fail ? 0n : 16n);
    assert.equal(result.state.retired, fail ? 0 : 1);
    assert.equal(core.getRegister(5), fail ? SEED : (1n<<64n)-1n);
    assert.equal(core.pendingPlatformCall, null);
    assert.equal(calls, 1);
    if (!fail) {
      assert.equal(core.enterExternalTrap(32n, 0n), true);
      assert.equal(core.runSlice(2, hooks).kind, "halt");
      assert.equal(core.getRegister(5), (1n << 64n) - 1n);
      assert.equal(calls, 1);
    }
  }
  const trapped = runProgram([empty, instr(40)], { maxSteps: 1, hooks,
    coreOptions: { mode: 1, trapEntry: 16n, trapStackTop: STACK_TOP, platform: { platformCall: () => null } } });
  trapped.core.completePlatformCall(trapped.core.pendingPlatformCall, new Core.Zcp3ExecError(Zcp3Status.Fault, "device failed"));
  const trap = trapped.core.runSlice(1, hooks);
  assert.equal(trap.state.trapDepth, 1);
  assert.equal(trap.state.pc, 16n);
  assert.equal(trap.state.retired, 0);
  assert.equal(trapped.core.getRegister(2), 2n);
  for (const cq of [0n, RO_BASE, DATA_BASE + 128n]) {
    let wire = 0;
    const { result } = runProgram([instr(27, 5, 1), instr(40)], {
      hooks, setup(env) { writeWord(env.data, 0, 0x4f4252n); writeWord(env.data, 88, cq); },
      prepare(core) { core.setRegister(1, DATA_BASE); },
      coreOptions: { mode: 1, platform: { svc() { wire++; return 0; }, platformCall() { assert.fail(); } } },
    });
    assert.equal(wire, cq === DATA_BASE + 128n ? 1 : 0);
    assert.equal(result.kind, wire ? "halt" : "fault");
  }
}

/* Every registered opcode was exercised by an executed/attempted program above. */
const missingOpcodes = [];
for (const info of Zcp3Opcodes) {
  if (!coverage.has(info.opcode)) missingOpcodes.push(`${info.opcode.toString()}:${info.name}`);
}
assert.deepEqual(missingOpcodes, [], `unexercised opcodes: ${missingOpcodes.join(",")}`);

console.log(
  `zcp3-exec: 57/57 opcodes exercised; encoder/decoder, memory/MMIO/atomics, blocks, traps, ` +
    `queue hooks, and ZBIN runtime loader ok`,
);
