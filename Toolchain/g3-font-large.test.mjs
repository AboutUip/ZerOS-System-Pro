/**
 * G3 large-font host-path regression.
 *
 * Exercises the real CoreDispatch Worker module (bundled for Node) together
 * with the real software FontSession/Ttf parser:
 *   - >32 MiB font face is read from guest linear memory in dynamic chunks,
 *     forwarded to the GPU command without a fixed 32 MiB cap, and opens in
 *     the font session to rasterize a glyph;
 *   - >4096 scalar FontDraw batch is read and forwarded intact, then rasterizes
 *     every glyph with the expected pen advance;
 *   - a rejected >4096 batch leaves the pen unchanged;
 *   - declared lengths outside the machine address line are rejected before
 *     allocating/reading and forwarded as a GPU-rejected command with no id or
 *     ink, while a real board read failure fails the core command atomically
 *     and the next valid read still succeeds;
 *   - CpuRuntime/NativeCore/WebGpuAccel source audit: no hidden FontDraw 4096
 *     cap, no fixed 32 MiB font gate, no fixed 16 MiB/16K texture ceiling, and
 *     dynamic chunked span helpers remain wired.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");

/* -------------------------------------------------------------------------- */
/* 1. Static source audit                                                      */
/* -------------------------------------------------------------------------- */

const coreDispatch = read("ZerOS-PRO/Hardware/Cpu/Host/CoreDispatch.ts");
const cpuRuntime = read("ZerOS-PRO/Hardware/Cpu/Bootstrap/CpuRuntime.ts");
const nativeCore = read("ZerOS-PRO/Hardware/Cpu/Native/NativeCore.ts");
const webGpuAccel = read("ZerOS-PRO/Hardware/Gpu/Bootstrap/WebGpuAccel.ts");

assert.ok(!coreDispatch.includes("FontFileOctets"), "CoreDispatch no longer imports the 32 MiB guest staging constant");
assert.ok(!coreDispatch.includes("second > 4096"), "CoreDispatch no longer has a fixed 4096 scalar FontDraw cap");
assert.ok(coreDispatch.includes("const StreamChunkBytes = 1048576;"), "CoreDispatch has an explicit stream chunk size");
assert.ok(coreDispatch.includes("function stepFontSpan(): void"), "CoreDispatch streams font bytes incrementally");
assert.ok(coreDispatch.includes("Machine.LineBits"), "CoreDispatch font length boundary follows the machine address line");
assert.ok(coreDispatch.includes("fontChunks"), "CoreDispatch collects actual received chunks instead of preallocating the declared length");
assert.ok(!coreDispatch.includes("GuestReadMaxBytes"), "CoreDispatch no longer has the hidden 64 MiB guest read cap");

assert.ok(!cpuRuntime.includes("glyphs <= 4096"), "CpuRuntime no longer caps FontDraw at 4096 scalars");
assert.ok(cpuRuntime.includes("const ReadChunkOctets = 4194304;"), "CpuRuntime has chunked cross-core span reads");
assert.ok(cpuRuntime.includes("function readSpanOnce("), "CpuRuntime keeps single-chunk span read plus chunked wrapper");
assert.ok(!cpuRuntime.includes("pixels > 16777216"), "CpuRuntime texture upload uses the registered GpuConfig pixel bound");
assert.ok(!cpuRuntime.includes("byteLength > 67108864"), "CpuRuntime texture upload no longer has the hidden 64 MiB cap");
assert.ok(!cpuRuntime.includes("vertexBytes + indexBytes > 67108864"), "CpuRuntime triangles no longer have the hidden 64 MiB cap");
assert.ok(!cpuRuntime.includes("+ instanceBytes > 67108864"), "CpuRuntime instances no longer have the hidden 64 MiB cap");

assert.ok(!nativeCore.includes("glyphs <= 4096"), "NativeCore no longer caps FontDraw at 4096 scalars");
assert.ok(nativeCore.includes("function recallContiguousSpan("), "NativeCore collects cached scalar spans dynamically");
assert.ok(!nativeCore.includes("const bytes = new Uint8Array(octets);"), "NativeCore no longer preallocates the declared batch before finding cached bytes");

assert.ok(!webGpuAccel.includes("w > 16384 || h > 16384"), "WebGpuAccel texture upload uses the registered GpuConfig edge bound");
assert.ok(!webGpuAccel.includes("pixels > 16777216"), "WebGpuAccel texture upload uses the registered GpuConfig pixel bound");
assert.ok(webGpuAccel.includes("FramePixelMaxCount"), "WebGpuAccel references the registered pixel capacity");

/* -------------------------------------------------------------------------- */
/* 2. Load real CoreDispatch + FontSession + font fixture                      */
/* -------------------------------------------------------------------------- */

const entrySource = `
export { ZerOS as CoreDispatchMod } from "./ZerOS-PRO/Hardware/Cpu/Host/CoreDispatch";
export { ZerOS as FontSessionMod } from "./ZerOS-PRO/Hardware/Gpu/Font/FontSession";
export { ZerOS as TtfCheckMod } from "./ZerOS-PRO/Hardware/Gpu/Test/TtfCheck";
`;
const { outputFiles } = await build({
  stdin: {
    contents: entrySource,
    resolveDir: repo,
    sourcefile: "g3-font-large-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const loaded = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { acceptCoreMessage } = loaded.CoreDispatchMod.Hardware.Cpu;
const { createFontSession, fontParameter } = loaded.FontSessionMod.Hardware.Gpu;
const { squareFontBytes } = loaded.TtfCheckMod.Hardware.Gpu;

const baseFont = squareFontBytes();
const bigFontLength = 32 * 1024 * 1024 + 4096;
const bigFont = new Uint8Array(bigFontLength);
bigFont.set(baseFont, 0);
assert.ok(bigFont.length > 32 * 1024 * 1024, "fixture exceeds 32 MiB");
const scalarCount = 16384;
const scalarBytes = new Uint8Array(scalarCount * 4);
for (let index = 0; index < scalarCount; index += 1) {
  scalarBytes[index * 4] = 0x41;
}
const badScalarBytes = new Uint8Array(scalarBytes);
new DataView(badScalarBytes.buffer).setUint32((scalarCount - 1) * 4, 0xd800, true);

const scalarOffset = Math.ceil(bigFontLength / 8) * 8;
const badOffset = scalarOffset + scalarBytes.length;
const memorySize = badOffset + badScalarBytes.length + 64;
const memory = new Uint8Array(memorySize);
memory.set(bigFont, 0);
memory.set(scalarBytes, scalarOffset);
memory.set(badScalarBytes, badOffset);

const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const memoryBefore = sha256(memory);

/* -------------------------------------------------------------------------- */
/* 3. CoreDispatch harness with a virtual linear memory board                  */
/* -------------------------------------------------------------------------- */

function createHarness() {
  const boardChannel = new MessageChannel();
  const cpuChannel = new MessageChannel();
  const boardIn = boardChannel.port1;
  const boardOut = boardChannel.port2;
  const cpuIn = cpuChannel.port1;
  const cpuOut = cpuChannel.port2;
  const loads = [];
  const gpus = [];
  const cpuMessages = [];
  let failNextLoad = false;
  const waiters = [];

  function deliverCpu(record) {
    cpuMessages.push(record);
    for (let index = 0; index < waiters.length; index += 1) {
      const waiter = waiters[index];
      if (waiter === undefined || !waiter.accept(record)) {
        continue;
      }
      waiters.splice(index, 1);
      index -= 1;
      clearTimeout(waiter.timer);
      waiter.resolve(record);
    }
  }

  boardOut.onmessage = (event) => {
    const record = event.data;
    if (record === null || typeof record !== "object") {
      return;
    }
    if (record.kind === "load-span") {
      loads.push({ address: record.address, length: record.length });
      const offset = Number(record.address / 8n);
      if (
        failNextLoad
        || !Number.isSafeInteger(offset)
        || offset < 0
        || record.length < 1
        || offset + record.length > memory.length
      ) {
        failNextLoad = false;
        boardOut.postMessage({
          kind: "load-span-result",
          ok: false,
          bytes: null,
          message: "font memory access failed (simulated board read failure)",
          tag: record.tag,
        });
        return;
      }
      boardOut.postMessage({
        kind: "load-span-result",
        ok: true,
        bytes: memory.slice(offset, offset + record.length),
        message: "",
        tag: record.tag,
      });
      return;
    }
    if (record.kind === "gpu") {
      gpus.push(record);
      boardOut.postMessage({ kind: "exec-result", ok: true, isStore: false, value: 0n, message: "" });
    }
  };
  boardOut.start();

  cpuOut.onmessage = (event) => {
    const record = event.data;
    if (record !== null && typeof record === "object") {
      deliverCpu(record);
    }
  };
  cpuOut.start();

  acceptCoreMessage({ kind: "core", ordinal: 3, boardPort: boardIn, cpuPort: cpuIn });
  cpuOut.postMessage({ kind: "state", running: true });

  function nextCpu(accept, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      const waiter = {
        accept,
        resolve,
        timer: 0,
      };
      waiter.timer = setTimeout(() => {
        const index = waiters.indexOf(waiter);
        if (index >= 0) {
          waiters.splice(index, 1);
        }
        reject(new Error("timed out waiting for CoreDispatch reply"));
      }, timeoutMs);
      waiters.push(waiter);
    });
  }

  async function sendAccel(operation, a, b, c, d) {
    const cpuBefore = cpuMessages.length;
    const resultWait = nextCpu((record) => record.kind === "result" || record.kind === "fault");
    cpuOut.postMessage({
      kind: "gpu",
      gpuOp: "accel",
      resolved: true,
      register: 0,
      operation: BigInt(operation),
      a,
      b,
      c,
      d,
    });
    const result = await resultWait;
    assert.ok(cpuMessages.length > cpuBefore || result.kind === "result" || result.kind === "fault");
    return result;
  }

  return {
    loads,
    gpus,
    sendAccel,
    setFailNextLoad(value) {
      failNextLoad = value;
    },
    close() {
      boardIn.close();
      boardOut.close();
      cpuIn.close();
      cpuOut.close();
    },
  };
}

const harness = createHarness();
try {
  const session = createFontSession();

  /* >32 MiB FontFace through CoreDispatch real read path. */
  const faceResult = await harness.sendAccel(40, 0n, fontParameter(bigFontLength), fontParameter(8), 0n);
  assert.equal(faceResult.ok, true, `core font face read failed: ${faceResult.message}`);
  assert.equal(harness.gpus.length, 1, "board receives one FontFace command");
  const faceCommand = harness.gpus[0];
  assert.ok(faceCommand.bytes instanceof Uint8Array, "FontFace carries the font bytes");
  assert.equal(faceCommand.bytes.length, bigFontLength);
  assert.equal(sha256(faceCommand.bytes), sha256(memory.subarray(0, bigFontLength)), "font bytes arrive intact");
  assert.ok(harness.loads.length > 1, ">32 MiB font is read in multiple chunks");
  assert.equal(harness.loads.reduce((sum, item) => sum + item.length, 0), bigFontLength);
  assert.ok(harness.loads.every((item) => item.length <= 1048576), "chunk reads stay at the streaming granularity");
  assert.equal(harness.loads[0].address, 0n);

  const opened = session.command(40, faceCommand.a, faceCommand.b, faceCommand.c, faceCommand.d, faceCommand.bytes);
  assert.equal(opened.ok, true, "real font session opens the >32 MiB face");
  assert.equal(opened.id, 1);
  assert.equal(session.command(41, fontParameter(1), fontParameter(4), fontParameter(12), 0n, null).ok, true);
  const bigGlyph = session.command(42, fontParameter(0), fontParameter(1), 0n, 0n, Uint8Array.of(0x41, 0, 0, 0));
  assert.equal(bigGlyph.ok, true);
  assert.equal(bigGlyph.ink.length, 1);
  assert.equal(bigGlyph.ink[0].width, 8);
  assert.equal(bigGlyph.ink[0].height, 8);
  assert.equal(bigGlyph.ink[0].coverage.every((value) => value === 255), true);

  /* >4096 scalar FontDraw batch through CoreDispatch and the same face. */
  harness.gpus.length = 0;
  harness.loads.length = 0;
  const scalarBit = BigInt(scalarOffset) * 8n;
  const drawResult = await harness.sendAccel(
    42,
    fontParameter(Number(scalarBit)),
    fontParameter(scalarCount),
    0n,
    0n,
  );
  assert.equal(drawResult.ok, true, `core font draw read failed: ${drawResult.message}`);
  assert.equal(harness.gpus.length, 1, "board receives one FontDraw command");
  const drawCommand = harness.gpus[0];
  assert.ok(drawCommand.bytes instanceof Uint8Array, "FontDraw carries scalar bytes");
  assert.equal(drawCommand.bytes.length, scalarCount * 4);
  assert.equal(
    sha256(drawCommand.bytes),
    sha256(memory.subarray(scalarOffset, scalarOffset + scalarBytes.length)),
    "all >4096 scalars arrive intact",
  );
  const drawn = session.command(42, drawCommand.a, drawCommand.b, drawCommand.c, drawCommand.d, drawCommand.bytes);
  assert.equal(drawn.ok, true, "real font session draws the >4096 scalar batch");
  assert.equal(drawn.ink.length, scalarCount);
  const firstStamp = drawn.ink[0];
  const lastStamp = drawn.ink[scalarCount - 1];
  assert.equal(firstStamp.width, 8);
  assert.equal(firstStamp.height, 8);
  assert.equal(lastStamp.x, firstStamp.x + (scalarCount - 1) * 8);
  assert.equal(lastStamp.coverage.every((value) => value === 255), true);
  const penAfterValid = lastStamp.x + 8;

  /* Invalid scalar deep in a large batch rejects atomically and does not move the pen. */
  harness.gpus.length = 0;
  harness.loads.length = 0;
  const badBit = BigInt(badOffset) * 8n;
  const badResult = await harness.sendAccel(
    42,
    fontParameter(Number(badBit)),
    fontParameter(scalarCount),
    0n,
    0n,
  );
  assert.equal(badResult.ok, true, "the host forwards the whole batch for the device to reject");
  assert.equal(harness.gpus.length, 1);
  const badCommand = harness.gpus[0];
  assert.equal(badCommand.bytes.length, scalarCount * 4, "invalid batch is not truncated early");
  const rejected = session.command(42, badCommand.a, badCommand.b, badCommand.c, badCommand.d, badCommand.bytes);
  assert.equal(rejected.ok, false, "surrogate scalar rejects the whole large batch");
  const afterBad = session.command(42, fontParameter(0), fontParameter(1), 0n, 0n, Uint8Array.of(0x41, 0, 0, 0));
  assert.equal(afterBad.ok, true);
  assert.equal(afterBad.ink[0].x, penAfterValid, "failed large batch leaves the pen unchanged");

  /* Declared length outside the machine address line is rejected before reading/allocating. */
  harness.gpus.length = 0;
  harness.loads.length = 0;
  const hugeCount = 1_000_000_000_000;
  const hugeResult = await harness.sendAccel(
    42,
    fontParameter(0),
    fontParameter(hugeCount),
    0n,
    0n,
  );
  assert.equal(hugeResult.ok, true, "out-of-line request is forwarded for GPU rejection");
  assert.equal(harness.loads.length, 0, "no memory read starts for an out-of-line length");
  assert.equal(harness.gpus.length, 1);
  assert.equal(harness.gpus[0].bytes, undefined, "no bytes are attached to an invalid length");
  const hugeRejected = session.command(
    42,
    harness.gpus[0].a,
    harness.gpus[0].b,
    harness.gpus[0].c,
    harness.gpus[0].d,
    harness.gpus[0].bytes ?? null,
  );
  assert.equal(hugeRejected.ok, false, "real font session rejects the malformed command without truncation");

  /* A real board read failure fails atomically, then the next command succeeds. */
  harness.gpus.length = 0;
  harness.loads.length = 0;
  harness.setFailNextLoad(true);
  const failed = await harness.sendAccel(
    42,
    fontParameter(Number(scalarBit)),
    fontParameter(1),
    0n,
    0n,
  );
  assert.equal(failed.ok, false, "board read failure fails the core command");
  assert.match(failed.message, /font memory access failed/, "keeps the documented failure wording");
  assert.equal(harness.gpus.length, 0, "failed font memory read never reaches the board command path");
  const recovered = await harness.sendAccel(
    42,
    fontParameter(Number(scalarBit)),
    fontParameter(1),
    0n,
    0n,
  );
  assert.equal(recovered.ok, true, "the core is not stuck after a font read failure");
  assert.equal(harness.gpus.length, 1, "next valid font command reaches the board");
  assert.equal(harness.gpus[0].bytes.length, 4);
  assert.deepEqual(Array.from(harness.gpus[0].bytes), [0x41, 0, 0, 0]);

  /* Reads are read-only with respect to linear memory. */
  assert.equal(sha256(memory), memoryBefore, "font reads never mutate guest linear memory");
} finally {
  harness.close();
}

console.log(
  `g3-font-large: CoreDispatch streamed >32MiB font (${String(bigFontLength)} B) and ${String(scalarCount)}-scalar FontDraw through real FontSession; chunked reads, atomic rejection and recovery verified`,
);
/* CoreDispatch owns a module-level poll channel for the browser worker; close the Node test cleanly. */
process.exit(0);
