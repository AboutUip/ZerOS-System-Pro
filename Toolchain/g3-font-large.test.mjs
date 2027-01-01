/** Read a large font and scalar batch via the production NAS store, then rasterize them. */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { createStore } from "../ZerOS-PRO/Hardware/Nas/Server/nas-fs.mjs";

const gpu = fileURLToPath(new URL("../ZerOS-PRO/Hardware/Gpu/", import.meta.url));
const { outputFiles } = await build({
  stdin: { resolveDir: gpu, contents: `
    export { ZerOS as Font } from "./Font/FontSession";
    export { ZerOS as Fixture } from "./Test/TtfCheck";
    export { ZerOS as Opcodes } from "./Enum/AccelOp";` },
  bundle: true, write: false, format: "esm", platform: "node",
});
const { Font, Fixture, Opcodes } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);
const { createFontSession, fontParameter: word } = Font.Hardware.Gpu;
const { squareFontBytes } = Fixture.Hardware.Gpu;
const { AccelOp: op } = Opcodes.Hardware.Gpu;

const fontBytes = 32 * 1024 * 1024 + 4096;
const transferMax = 512 * 1024 * 1024;
const scalarCount = 16384;
const scalars = Buffer.alloc(scalarCount * 4);
for (let offset = 0; offset < scalars.length; offset += 4) scalars.writeUInt32LE(0x41, offset);
const invalid = Buffer.from(scalars);
invalid.writeUInt32LE(0xd800, invalid.length - 4);
const font = Buffer.alloc(fontBytes);
font.set(squareFontBytes());
font[font.length - 1] = 0x5a;
const hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "g3-font-resource-"));
const store = createStore(root);
try {
  const resource = path.join(root, "font-resource");
  const fd = fs.openSync(resource, "w");
  try {
    fs.ftruncateSync(fd, transferMax);
    const write = (bytes, offset) => assert.equal(fs.writeSync(fd, bytes, 0, bytes.length, offset), bytes.length);
    write(font, 0);
    write(scalars, fontBytes);
    write(invalid, fontBytes + scalars.length);
    write(Buffer.from([0xca, 0xfe]), transferMax - 2);
  } finally {
    fs.closeSync(fd);
  }

  const info = await store.call({ op: "stat", path: "/font-resource" });
  assert.equal(info.status, 0);
  assert.equal(info.size, transferMax);
  const opened = await store.call({ op: "open", path: "/font-resource", mode: 0 });
  assert.equal(opened.status, 0);
  const { handle } = opened;
  const read = (offset, length, readScratch) => store.call({ op: "read", handle, offset, length, readScratch });
  const scratch = Buffer.allocUnsafe(transferMax);
  {
    const maximum = await read(0, transferMax, scratch);
    assert.equal(maximum.status, 0);
    assert.equal(maximum.length, transferMax);
    assert.equal(maximum.dataBytes.buffer, scratch.buffer);
    assert.equal(hash(maximum.dataBytes.subarray(0, fontBytes)), hash(font));
    assert.deepEqual([...maximum.dataBytes.subarray(-2)], [0xca, 0xfe]);
  }
  assert.notEqual((await read(0, transferMax + 1)).status, 0);
  assert.notEqual((await read(-1, 4)).status, 0);
  const readExact = async (offset, length) => {
    const result = await read(offset, length);
    assert.equal(result.status, 0);
    assert.equal(result.length, length);
    return result.dataBytes;
  };
  const actualFont = await readExact(0, fontBytes);
  assert.equal(hash(actualFont), hash(font));

  const session = createFontSession();
  const face = session.command(op.FontFace, 0n, word(fontBytes), word(8), 0n, actualFont);
  assert.equal(face.ok, true);
  assert.equal(face.id, 1);
  assert.equal(session.command(op.FontSelect, word(face.id), word(4), word(12), 0n, null).ok, true);
  const draw = (count, bytes) => session.command(op.FontDraw, 0n, word(count), 0n, 0n, bytes);

  const actualScalars = await readExact(fontBytes, scalars.length);
  assert.deepEqual(actualScalars, scalars);
  const drawn = draw(scalarCount, actualScalars);
  assert.equal(drawn.ok, true);
  assert.equal(drawn.ink.length, scalarCount);
  for (const [i, stamp] of drawn.ink.entries()) {
    assert.equal(stamp.x, 4 + i * 8);
    assert.equal(stamp.width, 8);
    assert.equal(stamp.height, 8);
    assert.ok(stamp.coverage.every(value => value === 255));
  }
  const invalidScalars = await readExact(fontBytes + scalars.length, invalid.length);
  for (const result of [draw(scalarCount, invalidScalars), draw(1e12, null), draw(scalarCount, actualScalars.subarray(0, -4))]) {
    assert.equal(result.ok, false);
    assert.equal(result.ink, undefined, "rejected commands emit no ink");
  }
  const eof = await read(transferMax - 2, 4);
  assert.equal(eof.status, 0);
  assert.equal(eof.length, 2, "EOF exposes a short resource read without fabricated bytes");
  const next = draw(1, await readExact(fontBytes, 4));
  assert.equal(next.ok, true);
  assert.equal(next.ink[0].x, 4 + scalarCount * 8, "rejected commands leave the pen unchanged");
  assert.equal(hash(await readExact(0, fontBytes)), hash(font));
  assert.equal((await store.call({ op: "close", handle })).status, 0);
  assert.notEqual((await read(0, 4)).status, 0, "closed handle cannot read");
  console.log(`g3-font-large: NAS read ${transferMax} B and real FontSession rasterized ${scalarCount} scalars from a ${fontBytes} B font`);
} finally {
  await store.closeAll();
  fs.rmSync(root, { recursive: true, force: true });
}
