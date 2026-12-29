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
assert.equal(poolApi.bindRamPageAllocator(poolBuffer, directoryBuffer), true, "bind RAM page allocator");
const pages = [];
for (let index = 0; index < PageCount; index += 1) {
  const page = poolApi.allocateRamPage(BasePage + index);
  assert.ok(page !== null, `allocate shared RAM page ${String(BasePage + index)}`);
  pages.push(page);
}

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
    assert.equal(result.executed, 4, "direct guest move must be absorbed in the core");
    assert.equal(result.cursor, 4, "burst stops at trailing halt");
    assert.equal(result.stop, "halt");
    assert.equal(result.registers?.[7], BigInt(count), "move result is byte count");
  }
  return { runMove, close() { boardIn.close(); boardOut.close(); cpuIn.close(); cpuOut.close(); } };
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
} finally {
  harness.close();
}

console.log("core-move: no local BigInt-key per-byte move; host programMove chunked <=1MiB both directions; direct-guest overlaps both directions across pages");
/* CoreDispatch owns module-level MessageChannel state; exit cleanly after assertions. */
process.exit(0);
