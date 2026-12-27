/**
 * L78 regression: IOMMU domainCount is configurable beyond the 16-domain
 * MachineSpec default for IommuDevice/IommuLookup, and 32-bit naturally
 * aligned MMIO accepts legal accesses while rejecting bad width/alignment/range.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as IH } from "./Iommu/Host/IommuDevice";
      import { ZerOS as IC } from "./Iommu/Config/IommuConfig";
      import { ZerOS as IR } from "./Iommu/Enum/IommuRegister";
      import { ZerOS as IB } from "./Iommu/Enum/CtrlBit";
      import { ZerOS as IInv } from "./Iommu/Enum/InvalidateBit";
      import { ZerOS as IA } from "./Iommu/Enum/BusAccess";
      import { ZerOS as IP } from "./Iommu/Enum/MapPerm";
      import { ZerOS as IHF } from "./Iommu/Enum/MmioFault";
      import { ZerOS as IHR } from "./Iommu/Enum/HostReason";
      import { ZerOS as ISB } from "./Iommu/Enum/StatusBit";
      import { ZerOS as IHIT } from "./Dma/Enum/MapHit";
      import { ZerOS as IL } from "./Dma/Host/IommuLookup";
      export const createIommuDevice = IH.Hardware.Iommu.createIommuDevice;
      export const IommuConfig = IC.Hardware.Iommu;
      export const IommuRegister = IR.Hardware.Iommu.IommuRegister;
      export const CtrlBit = IB.Hardware.Iommu.CtrlBit;
      export const BusAccess = IA.Hardware.Iommu.BusAccess;
      export const MapPerm = IP.Hardware.Iommu.MapPerm;
      export const MmioFault = IHF.Hardware.Iommu.MmioFault;
      export const BindReason = IHR.Hardware.Iommu.BindReason;
      export const MapReason = IHR.Hardware.Iommu.MapReason;
      export const StatusBit = ISB.Hardware.Iommu.StatusBit;
      export const MapHit = IHIT.Hardware.Dma.MapHit;
      export const createIommuLookup = IL.Hardware.Dma.createIommuLookup;`,
    resolveDir: path.resolve(here, "../ZEROS-PRO/Hardware"),
    sourcefile: "iommu-domains-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const host = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const {
  createIommuDevice, IommuConfig, IommuRegister, CtrlBit, BusAccess, MapPerm,
  MmioFault, BindReason, MapReason, StatusBit, MapHit, createIommuLookup,
} = host;

const rd = (device, offset, bits = 32) => {
  const result = device.read(offset, bits);
  assert.equal(result.ok, true, `read ${offset} failed: ${result.fault}`);
  return result.value;
};
const wr = (device, offset, bits, value) => {
  const result = device.write(offset, bits, value);
  assert.equal(result.ok, true, `write ${offset} failed: ${result.fault}`);
  return result;
};

/* Default remains the 16-domain MachineSpec calibration. */
{
  const device = createIommuDevice();
  assert.equal(rd(device, IommuRegister.DomainCount), 16);
  assert.equal(device.bind(0x10).domain, 0);
  const pages = new Map([[0x20000000, new Uint8Array(IommuConfig.PageBytes)]]);
  assert.doesNotThrow(() => createIommuLookup(device, 15, pages));
  assert.throws(() => createIommuLookup(device, 16, pages), /domain is outside the block/);
}

/* Configurable 32 domains: bind all, use domain 31, reject domain 32. */
{
  const device = createIommuDevice({ domainCount: 32 });
  assert.equal(rd(device, IommuRegister.DomainCount), 32);
  for (let index = 0; index < 32; index += 1) {
    const bound = device.bind(0x100 + index);
    assert.equal(bound.ok, true, `bind device ${index}`);
    assert.equal(bound.domain, index);
  }
  const full = device.bind(0x900);
  assert.equal(full.ok, false);
  assert.equal(full.reason, BindReason.Full);
  assert.equal((rd(device, IommuRegister.Status) & StatusBit.CountMask) >>> StatusBit.CountShift, 32);

  wr(device, IommuRegister.Ctrl, 32, CtrlBit.Enable);
  const pa = 0x20000000;
  const iova = IommuConfig.GuardBytes;
  const mapped = device.map(31, iova, pa, MapPerm.Both);
  assert.equal(mapped.ok, true);
  const translated = device.translate(31, iova + 0x123, BusAccess.Read, 0);
  assert.equal(translated.ok, true);
  assert.equal(translated.pa, pa + 0x123);
  const badTranslate = device.translate(32, iova, BusAccess.Read, 0);
  assert.equal(badTranslate.ok, false);
  assert.equal(badTranslate.reason, "bad-domain");
  assert.equal(device.map(32, iova, pa, MapPerm.Both).reason, MapReason.BadDomain);

  const pages = new Map([[pa, new Uint8Array(IommuConfig.PageBytes)]]);
  const lookup = createIommuLookup(device, 31, pages, { domainCount: 32 });
  assert.equal(lookup(iova, 16, true, false).hit, MapHit.Ok);
  assert.throws(() => createIommuLookup(device, 32, pages, { domainCount: 32 }), /domain is outside the block/);
  assert.throws(() => createIommuDevice({ domainCount: 0 }), RangeError);
  assert.throws(() => createIommuDevice({ domainCount: 256 }), RangeError);
  assert.throws(() => createIommuLookup(device, 0, pages, { domainCount: 256 }), /domainCount/);
}

/* A second expansion to 64 domains proves no new 32-domain hardcode. */
{
  const device = createIommuDevice({ domainCount: 64 });
  assert.equal(rd(device, IommuRegister.DomainCount), 64);
  for (let index = 0; index < 64; index += 1) {
    const bound = device.bind(0x200 + index);
    assert.equal(bound.ok, true, `bind64 device ${index}`);
    assert.equal(bound.domain, index);
  }
  assert.equal(device.bind(0xa00).reason, BindReason.Full);
  wr(device, IommuRegister.Ctrl, 32, CtrlBit.Enable);
  const pa = 0x21000000;
  const iova = IommuConfig.GuardBytes;
  assert.equal(device.map(63, iova, pa, MapPerm.Both).ok, true);
  assert.equal(device.translate(63, iova + 0x456, BusAccess.Read, 0).pa, pa + 0x456);
  assert.equal(device.translate(64, iova, BusAccess.Read, 0).reason, "bad-domain");
  const pages = new Map([[pa, new Uint8Array(IommuConfig.PageBytes)]]);
  const lookup = createIommuLookup(device, 63, pages, { domainCount: 64 });
  assert.equal(lookup(iova, 16, false, true).hit, MapHit.Ok);
  assert.throws(() => createIommuLookup(device, 64, pages, { domainCount: 64 }), /domain is outside the block/);
}

/* MMIO is 32-bit naturally aligned; bad width/alignment/range fault without reading as zero. */
{
  const device = createIommuDevice();
  assert.equal(rd(device, IommuRegister.Ctrl), 0);
  assert.doesNotThrow(() => wr(device, IommuRegister.Ctrl, 32, CtrlBit.Enable));
  assert.equal(rd(device, IommuRegister.Ctrl) & CtrlBit.Enable, CtrlBit.Enable);
  for (const bits of [8, 16, 64]) {
    const result = device.read(IommuRegister.Ctrl, bits);
    assert.equal(result.ok, false);
    assert.equal(result.fault, MmioFault.Width);
  }
  for (const offset of [1, 2, 3]) {
    const result = device.read(offset, 32);
    assert.equal(result.ok, false);
    assert.equal(result.fault, MmioFault.Misaligned);
  }
  assert.equal(device.read(-4, 32).fault, MmioFault.OutOfRange);
  assert.equal(device.read(IommuConfig.BlockBytes, 32).fault, MmioFault.OutOfRange);
  assert.equal(device.read(IommuConfig.BlockBytes - 4, 32).ok, true);
  const badWrite = device.write(1, 32, 1);
  assert.equal(badWrite.ok, false);
  assert.equal(badWrite.fault, MmioFault.Misaligned);
}

console.log("iommu-domains: configurable domainCount 16/32/64 bind/translate/lookup; 32-bit natural MMIO ok");
