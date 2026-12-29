/**
 * L77 regression: DMA queue batchBytes is configurable up to 32-bit LENGTH;
 * default 1 MiB remains the reference calibration, not a protocol hard cap.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as Q } from "./Dma/Host/DmaQueue";
      import { ZerOS as C } from "./Dma/Config/DmaConfig";
      import { ZerOS as R } from "./Dma/Enum/DmaRegister";
      import { ZerOS as F } from "./Dma/Enum/DescriptorField";
      import { ZerOS as B } from "./Dma/Enum/DescriptorBit";
      import { ZerOS as D } from "./Dma/Enum/DmaBit";
      import { ZerOS as E } from "./Dma/Enum/RegisterEffect";
      import { ZerOS as H } from "./Dma/Enum/MapHit";
      export const createDmaQueue = Q.Hardware.Dma.createDmaQueue;
      export const lastToDevPayload = Q.Hardware.Dma.lastToDevPayload;
      export const toDevReadSerial = Q.Hardware.Dma.toDevReadSerial;
      export const DmaConfig = C.Hardware.Dma;
      export const DmaRegister = R.Hardware.Dma.DmaRegister;
      export const DescriptorField = F.Hardware.Dma.DescriptorField;
      export const FlagBit = B.Hardware.Dma.FlagBit;
      export const StatusBit = B.Hardware.Dma.StatusBit;
      export const DmaEnableBit = D.Hardware.Dma.DmaEnableBit;
      export const DmaErrorBit = D.Hardware.Dma.DmaErrorBit;
      export const RegisterEffect = E.Hardware.Dma.RegisterEffect;
      export const MapHit = H.Hardware.Dma.MapHit;`,
    resolveDir: path.resolve(here, "../ZerOS-PRO/Hardware"),
    sourcefile: "dma-batch-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const host = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const {
  createDmaQueue, lastToDevPayload, toDevReadSerial, DmaConfig, DmaRegister,
  DescriptorField, FlagBit, StatusBit, DmaEnableBit, DmaErrorBit, RegisterEffect, MapHit,
} = host;

const ringIova = 0x100000;
const bufIova = 0x200000;
const big = DmaConfig.LengthMaxBytes + 1;

function setup(options) {
  const count = 4;
  const ring = new Uint8Array(count * DmaConfig.DescriptorBytes);
  const data = new Uint8Array(big).fill(0x5a);
  for (let index = 0; index < data.length; index += 4096) data[index] = (index / 4096) & 0xff;
  const lookup = (iova, length, toDev, fromDev) => {
    if (iova === ringIova && iova + length <= ringIova + ring.length && toDev && fromDev) {
      return { hit: MapHit.Ok, span: { bytes: ring, offset: iova - ringIova } };
    }
    if (iova === bufIova && iova + length <= bufIova + data.length && (toDev || fromDev)) {
      return { hit: MapHit.Ok, span: { bytes: data, offset: iova - bufIova } };
    }
    return { hit: MapHit.Missing, span: null };
  };
  const queue = createDmaQueue(lookup, options);
  const write = (register, value) => {
    assert.equal(queue.write(register, value), RegisterEffect.Applied);
  };
  const read = (register) => queue.read(register);
  write(DmaRegister.RingBaseLo, ringIova);
  write(DmaRegister.RingBaseHi, 0);
  write(DmaRegister.RingSize, 2);
  write(DmaRegister.DmaEnable, DmaEnableBit.Enable);
  const post = (slot, length, flag, cookie) => {
    const view = new DataView(ring.buffer, ring.byteOffset, ring.byteLength);
    const at = slot * DmaConfig.DescriptorBytes;
    view.setUint32(at + DescriptorField.IovaLo, bufIova, true);
    view.setUint32(at + DescriptorField.IovaHi, 0, true);
    view.setUint32(at + DescriptorField.Length, length, true);
    view.setUint16(at + DescriptorField.Flags, flag, true);
    view.setUint16(at + DescriptorField.Status, StatusBit.Own, true);
    view.setBigUint64(at + DescriptorField.Cookie, cookie, true);
    view.setBigUint64(at + DescriptorField.Reserved, 0n, true);
  };
  return { queue, ring, data, write, read, post };
}

/* Default calibration rejects >1 MiB descriptor with OutOfRange. */
{
  const probe = setup();
  probe.post(0, big, FlagBit.ToDev, 0x11n);
  probe.write(DmaRegister.Tail, 1);
  assert.equal(probe.queue.service(1), 1);
  const status = probe.ring[DescriptorField.Status];
  assert.equal(status & StatusBit.Done, StatusBit.Done);
  assert.equal(status & StatusBit.Error, StatusBit.Error);
  assert.notEqual(probe.read(DmaRegister.ErrorCode) & DmaErrorBit.OutOfRange, 0);
}

/* Configured batchBytes accepts >1 MiB descriptor and transfers full bytes. */
{
  const probe = setup({ batchBytes: 2 * 1024 * 1024 });
  probe.post(0, big, FlagBit.ToDev, 0x21n);
  probe.post(1, big, FlagBit.FromDev, 0x22n);
  probe.write(DmaRegister.Tail, 2);
  assert.equal(probe.queue.service(2), 2);
  assert.equal(probe.read(DmaRegister.Completed), 2);
  assert.equal(probe.ring[0 * DmaConfig.DescriptorBytes + DescriptorField.Status], StatusBit.Done);
  assert.equal(probe.ring[1 * DmaConfig.DescriptorBytes + DescriptorField.Status], StatusBit.Done);
  assert.equal(lastToDevPayload().length, big);
  assert.deepEqual(Array.from(lastToDevPayload().subarray(0, 32)), Array.from(probe.data.subarray(0, 32)));
  assert.equal(lastToDevPayload()[4096], probe.data[4096]);
  assert.equal(toDevReadSerial(), 1);
}

assert.throws(() => createDmaQueue(() => ({ hit: MapHit.Missing, span: null }), { batchBytes: 0 }), RangeError);
assert.throws(() => createDmaQueue(() => ({ hit: MapHit.Missing, span: null }), { batchBytes: 2 ** 32 }), RangeError);

console.log("dma-batch: default 1MiB calibration; configurable batchBytes >1MiB descriptor ok");
