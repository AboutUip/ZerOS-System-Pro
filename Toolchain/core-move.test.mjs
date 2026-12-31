/**
 * C2 interpreter move path regression (L18/L19):
 * - CoreDispatch no longer keeps a per-byte BigInt-keyed local move flight;
 * - interpreter moves return to CpuRuntime.programMove;
 * - programMove chunks both overlap directions at <=1 MiB, never full-length temp.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const core = fs.readFileSync(path.join(repo, "ZerOS-PRO/Hardware/Cpu/Host/CoreDispatch.ts"), "utf8");
const runtime = fs.readFileSync(path.join(repo, "ZerOS-PRO/Hardware/Cpu/Bootstrap/CpuRuntime.ts"), "utf8");
const strip = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
const coreCode = strip(core);
const runtimeCode = strip(runtime);

for (const symbol of [
  "moveFlight",
  "prepareMove",
  "firstMissingMove",
  "commitMoveBytes",
  "postMoveLoad",
  "finishMoveFlight",
  "moveBitsFit",
  "moveRangeSpecial",
  "moveBoundFault",
]) {
  assert.ok(!coreCode.includes(symbol), `CoreDispatch local move remnant ${symbol} must be removed`);
}
assert.ok(!/op\s*===\s*"move"/.test(coreCode), "CoreDispatch must not intercept move with a per-byte local path");
assert.ok(/step\.Op\s*===\s*"move"/.test(runtimeCode), "CpuRuntime must route move steps to programMove");
assert.ok(runtimeCode.includes("async function programMove("), "programMove exists");
assert.ok(runtimeCode.includes("const MoveChunkOctets = 1048576;"), "programMove chunk cap is 1 MiB");
assert.ok(!/countNum\s*<=\s*InstallOctetLimit/.test(runtimeCode), "programMove must not use the old full-length <=16MiB branch");
assert.ok((runtimeCode.match(/Math\.min\(MoveChunkOctets/g) ?? []).length >= 2, "forward and backward move loops both cap chunks");
assert.ok(runtimeCode.includes("const backward = to > from && to < from + spanBits;"), "overlap direction check remains");

assert.ok(core.includes("const forward = toLoc <= fromLoc || toLoc >= fromLoc + countNum;"), "direct-guest move uses memmove forward/backward direction");

/* -------------------------------------------------------------------------- */
/* Runtime check: CoreDispatch direct-guest overlapping move both directions   */
/* across 4 KiB page boundaries.                                              */
/* -------------------------------------------------------------------------- */

const entrySource = `
export { ZerOS as CoreDispatchMod } from "./ZerOS-PRO/Hardware/Cpu/Host/CoreDispatch";
export { ZerOS as RamPagePoolMod } from "./ZerOS-PRO/Hardware/Memory/Space/RamPagePool";
`;
const { outputFiles } = await build({
  stdin: {
    contents: entrySource,
    resolveDir: repo,
    sourcefile: "core-guest-move-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const loaded = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { acceptCoreMessage } = loaded.CoreDispatchMod.Hardware.Cpu;
const poolApi = loaded.RamPagePoolMod.Hardware.Memory;
const { directoryBytes } = poolApi.RamPagePoolConstants;

const PageBytes = 4096;
const BasePage = 64;
const PageCount = 4;
const boundBytes = PageBytes * PageCount;
const boundOriginBits = BigInt(BasePage * PageBytes * 8);
const boundLengthBits = BigInt(boundBytes * 8);

const poolBuffer = new SharedArrayBuffer(PageCount * PageBytes);
const directoryBuffer = new SharedArrayBuffer(directoryBytes);
assert.equal(poolApi.residentRamPages(BasePage, PageCount), -1, 'unbound directory is unknown');
poolApi.bindRamPageView(poolBuffer, directoryBuffer);
assert.equal(poolApi.residentRamPages(BasePage, PageCount), 0, 'query does not allocate');
assert.equal(poolApi.bindRamPageAllocator(poolBuffer, directoryBuffer), true, "bind RAM page allocator");
const pages = [];
for (let index = 0; index < PageCount; index += 1) {
  const page = poolApi.allocateRamPage(BasePage + index);
  assert.ok(page !== null, `allocate shared RAM page ${String(BasePage + index)}`);
  pages.push(page);
}
assert.equal(poolApi.residentRamPages(BasePage, PageCount), PageCount);
assert.equal(poolApi.residentRamPages(-1, 2), -1);
assert.equal(poolApi.allocateRamPage(BasePage + PageCount), null);
assert.equal(poolApi.residentRamPages(BasePage, PageCount + 1), PageCount + 1, 'private fallback is counted');
assert.equal(poolApi.ramPageBytes(BigInt((BasePage + PageCount) * PageBytes)), null, 'private page stays on bridge');

function fillPattern() {
  for (let index = 0; index < boundBytes; index += 1) {
    pages[index >> 12][index & 4095] = (index * 37 + 11) & 255;
  }
}

function windowBytes() {
  const out = new Uint8Array(boundBytes);
  for (let index = 0; index < boundBytes; index += 1) {
    out[index] = pages[index >> 12][index & 4095];
  }
  return out;
}

function expectedMoved(fromByte, toByte, count) {
  const original = windowBytes();
  const expected = new Uint8Array(original);
  expected.set(original.subarray(fromByte, fromByte + count), toByte);
  return { original, expected };
}

function createHarness() {
  const boardChannel = new MessageChannel();
  const cpuChannel = new MessageChannel();
  const boardIn = boardChannel.port1;
  const boardOut = boardChannel.port2;
  const cpuIn = cpuChannel.port1;
  const cpuOut = cpuChannel.port2;
  const cpuMessages = [];
  const waiters = [];
  const deliverCpu = (record) => {
    cpuMessages.push(record);
    for (let index = 0; index < waiters.length; index += 1) {
      const waiter = waiters[index];
      if (waiter === undefined || !waiter.accept(record)) continue;
      waiters.splice(index, 1);
      index -= 1;
      clearTimeout(waiter.timer);
      waiter.resolve(record);
    }
  };
  boardOut.onmessage = (event) => {
    const record = event.data;
    if (record !== null && typeof record === "object" && typeof record.kind === "string") {
      /* No board interactions are expected for register-only + direct guest moves. */
      boardOut.postMessage({ kind: `${record.kind}-result`, ok: false, message: "unexpected board request in move test" });
    }
  };
  boardOut.start();
  cpuOut.onmessage = (event) => deliverCpu(event.data);
  cpuOut.start();
  acceptCoreMessage({
    kind: "core",
    ordinal: 3,
    boardPort: boardIn,
    cpuPort: cpuIn,
    ramPool: poolBuffer,
    ramDirectory: directoryBuffer,
  });
  cpuOut.postMessage({ kind: "state", running: true });
  function nextCpu(accept, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const waiter = { accept, resolve, timer: 0 };
      waiter.timer = setTimeout(() => {
        const index = waiters.indexOf(waiter);
        if (index >= 0) waiters.splice(index, 1);
        reject(new Error("timed out waiting for CoreDispatch burst reply"));
      }, timeoutMs);
      waiters.push(waiter);
    });
  }
  async function runSteps(steps, expectedExecuted) {
    const reply = nextCpu((record) => record.kind === "burst");
    cpuOut.postMessage({
      kind: "burst",
      cursor: 0,
      limit: 1000,
      boundOrigin: boundOriginBits,
      boundLength: boundLengthBits,
      guest: true,
      steps,
    });
    const result = await reply;
    assert.equal(result.ok, true, `burst failed: ${String(result.message)}`);
    assert.equal(result.executed, expectedExecuted, "wide operator must be absorbed in the core");
    assert.equal(result.cursor, expectedExecuted, "burst stops at trailing halt");
    assert.equal(result.stop, "halt");
    return result;
  }
  async function runMove(toByte, fromByte, count) {
    const toBit = boundOriginBits + BigInt(toByte) * 8n;
    const fromBit = boundOriginBits + BigInt(fromByte) * 8n;
    const steps = [
      { Op: "place", Register: 1, Data: toBit },
      { Op: "place", Register: 2, Data: fromBit },
      { Op: "place", Register: 3, Data: BigInt(count) },
      { Op: "move", Result: 7, To: 1, From: 2, Count: 3 },
      { Op: "halt" },
    ];
    const result = await runSteps(steps, 4);
    assert.equal(result.registers?.[7], BigInt(count), "move result is byte count");
  }
  return { runSteps, runMove, close() { boardIn.close(); boardOut.close(); cpuIn.close(); cpuOut.close(); } };
}

const harness = createHarness();
try {
  /* destination < source: overlapping move must copy forward without clobbering source. */
  fillPattern();
  {
    const fromByte = 5000;
    const toByte = 3000;
    const count = 4000;
    const { expected } = expectedMoved(fromByte, toByte, count);
    await harness.runMove(toByte, fromByte, count);
    assert.deepEqual(windowBytes(), expected, "overlapping dest<source across pages copies forward");
  }
  /* destination > source: overlapping move must copy backward without clobbering source. */
  fillPattern();
  {
    const fromByte = 3000;
    const toByte = 5000;
    const count = 4000;
    const { expected } = expectedMoved(fromByte, toByte, count);
    await harness.runMove(toByte, fromByte, count);
    assert.deepEqual(windowBytes(), expected, "overlapping dest>source across pages copies backward");
  }
  /* wide operators: prod/mac/wxor absorb directly in the core and cross pages. */
  fillPattern();
  {
    const destByte = 3896;
    const leftByte = 100;
    const rightByte = 700;
    const n = 16;
    const bit = (byteOff) => boundOriginBits + BigInt(byteOff) * 8n;
    const view = windowBytes();
    const words = (offset, count) => {
      const dv = new DataView(view.buffer, view.byteOffset + offset, count * 8);
      return Array.from({ length: count }, (_, i) => dv.getBigUint64(i * 8, true));
    };
    const leftWords = words(leftByte, n);
    const rightWords = words(rightByte, n);
    const steps = [
      { Op: "place", Register: 1, Data: bit(destByte) },
      { Op: "place", Register: 2, Data: bit(leftByte) },
      { Op: "place", Register: 3, Data: bit(rightByte) },
      { Op: "place", Register: 4, Data: BigInt(n) },
      { Op: "prod", Result: 7, Dest: 1, Left: 2, Right: 3, Count: 4 },
      { Op: "halt" },
    ];
    const result = await harness.runSteps(steps, 5);
    assert.equal(result.registers?.[7], BigInt(n), "prod result is word count");
    const mask = (1n << 64n) - 1n;
    const expected = new Array(n * 2).fill(0n);
    for (let i = 0; i < n; i += 1) {
      for (let j = 0; j < n; j += 1) {
        expected[i + j] = ((expected[i + j] ?? 0n) + (leftWords[i] ?? 0n) * (rightWords[j] ?? 0n)) & mask;
      }
    }
    const out = new DataView(windowBytes().buffer);
    for (let i = 0; i < n * 2; i += 1) {
      assert.equal(out.getBigUint64(destByte + i * 8, true), expected[i], `prod limb ${String(i)}`);
    }
    const zeroSteps = [
      { Op: "place", Register: 1, Data: bit(destByte) },
      { Op: "place", Register: 2, Data: bit(leftByte) },
      { Op: "place", Register: 3, Data: bit(rightByte) },
      { Op: "place", Register: 4, Data: 0n },
      { Op: "prod", Result: 7, Dest: 1, Left: 2, Right: 3, Count: 4 },
      { Op: "halt" },
    ];
    const zero = await harness.runSteps(zeroSteps, 5);
    assert.equal(zero.registers?.[7], 0n, "zero-length prod returns 0");
    assert.deepEqual(windowBytes(), new Uint8Array(out.buffer, out.byteOffset, boundBytes), "zero-length prod writes nothing");
    const invalidSteps = [
      { Op: "place", Register: 1, Data: bit(destByte) },
      { Op: "place", Register: 2, Data: bit(leftByte) },
      { Op: "place", Register: 3, Data: bit(rightByte) },
      { Op: "place", Register: 4, Data: 33n },
      { Op: "prod", Result: 7, Dest: 1, Left: 2, Right: 3, Count: 4 },
      { Op: "halt" },
    ];
    const invalid = await harness.runSteps(invalidSteps, 5);
    assert.equal(invalid.registers?.[7], -22n, "oversized prod reports -22");
  }
  {
    const destByte = 4000;
    const srcByte = 1500;
    const n = 12;
    const scalar = 0x123456789n;
    const bit = (byteOff) => boundOriginBits + BigInt(byteOff) * 8n;
    const before = new DataView(windowBytes().buffer);
    const destWords = Array.from({ length: n }, (_, i) => before.getBigUint64(destByte + i * 8, true));
    const srcWords = Array.from({ length: n }, (_, i) => before.getBigUint64(srcByte + i * 8, true));
    const steps = [
      { Op: "place", Register: 1, Data: bit(destByte) },
      { Op: "place", Register: 2, Data: scalar },
      { Op: "place", Register: 3, Data: bit(srcByte) },
      { Op: "place", Register: 4, Data: BigInt(n) },
      { Op: "mac", Result: 7, Dest: 1, Scalar: 2, Src: 3, Count: 4 },
      { Op: "halt" },
    ];
    const result = await harness.runSteps(steps, 5);
    assert.equal(result.registers?.[7], BigInt(n), "mac result is word count");
    const mask = (1n << 64n) - 1n;
    const out = new DataView(windowBytes().buffer);
    for (let i = 0; i < n; i += 1) {
      const expected = ((destWords[i] ?? 0n) + scalar * (srcWords[i] ?? 0n)) & mask;
      assert.equal(out.getBigUint64(destByte + i * 8, true), expected, `mac limb ${String(i)}`);
    }
  }
  {
    const destByte = 3904;
    const srcByte = 2200;
    const n = 24;
    const bit = (byteOff) => boundOriginBits + BigInt(byteOff) * 8n;
    const before = windowBytes();
    const steps = [
      { Op: "place", Register: 1, Data: bit(destByte) },
      { Op: "place", Register: 2, Data: bit(srcByte) },
      { Op: "place", Register: 3, Data: BigInt(n) },
      { Op: "wxor", Result: 7, Dest: 1, Src: 2, Count: 3 },
      { Op: "halt" },
    ];
    const result = await harness.runSteps(steps, 4);
    assert.equal(result.registers?.[7], BigInt(n), "wxor result is word count");
    const after = windowBytes();
    for (let i = 0; i < n * 8; i += 1) {
      assert.equal(after[destByte + i], before[destByte + i] ^ before[srcByte + i], `wxor byte ${String(i)}`);
    }
  }
} finally {
  harness.close();
}

console.log("core-move: no local BigInt-key per-byte move; host programMove chunked <=1MiB both directions; direct-guest overlaps both directions across pages; direct-guest prod/mac/wxor absorb without falling back");
/* CoreDispatch owns module-level MessageChannel state; exit cleanly after assertions. */
process.exit(0);
