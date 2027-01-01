/** Execute the existing Obr transfer against the real DMA device and shared RAM. */
import assert from "node:assert/strict";
import path from "node:path";
import { compileCheck, hardware, loadHardware, p, repo } from "./CheckRuntime.mjs";

const driver = path.join(p.product, "Kernel/Drv");
const image = compileCheck("transfer", [path.join(hardware, "Dma/Test/Transfer.obr"),
  ...["dmaid", "dmaq", "dmacopy"].map((name) => path.join(driver, `${name}.obr`))],
["-I", driver, "-I", p.memory]);
const { Runtime, Device, Window, Config, Registers, Queue, Checks } = await loadHardware({
  Device: "Dma/Host/DmaDevice", Window: "Dma/Config/DmaWindow", Config: "Dma/Config/DmaConfig",
  Registers: "Dma/Enum/DmaRegister", Queue: "Dma/Host/DmaQueue", Checks: "Dma/Test/DmaSelfCheck",
});
const device = Device.Hardware.Dma.createDmaDevice();
const config = Config.Hardware.Dma;
const base = Window.Hardware.Dma.BarBaseBytes;
assert.equal(base % 4096, 0);
for (const [at, bits] of [[0, 64], [0, 16], [1, 32], [Window.Hardware.Dma.BarSizeBytes, 32]]) {
  assert.equal(device.read(at, bits).ok, false);
  assert.equal(device.write(at, bits, 0).ok, false);
}
const completed = config.RegBlockOffset + Registers.Hardware.Dma.DmaRegister.Completed;
const doorbell = config.RegBlockOffset + config.RegBlockSizeBytes;
const ring = 0x100000;
const payload = 0x200000;
const samples = [];
let posted = false;
let retired = 0;

const mappings = [[ring, config.DescriptorBytes * 4, true], [payload, 16, false]].map(([iova, length, fromDev]) => {
  const memory = new Uint8Array(length);
  device.mapRegion({ iova, length, bytes: memory, toDev: true, fromDev });
  const data = new DataView(memory.buffer);
  return {
    kind: "bridge", start: BigInt(iova), length: BigInt(length), readable: true, writable: true,
    read(offset, width) {
      assert.equal(offset % BigInt(width), 0n);
      const byte = Number(offset);
      if (width === 8) return data.getBigUint64(byte, true);
      assert.equal(width, 4);
      return BigInt(data.getUint32(byte, true));
    },
    write(offset, value, width) {
      assert.equal(offset % BigInt(width), 0n);
      const byte = Number(offset);
      if (width === 8) data.setBigUint64(byte, value, true);
      else {
        assert.equal(width, 4);
        data.setUint32(byte, Number(BigInt.asUintN(32, value)), true);
      }
    },
  };
});
mappings.push({
  kind: "bridge", start: BigInt(base), length: BigInt(Window.Hardware.Dma.BarSizeBytes), readable: true, writable: true,
  read(offset, width) {
    assert.equal(width, 4);
    assert.equal(offset % 4n, 0n);
    const byte = Number(offset);
    const value = device.read(byte, 32);
    assert.ok(value.ok);
    if (posted && byte === completed) {
      samples.push(value.value);
      // Latch the value before ticking the real device, just like the original MMIO test.
      if (samples.length === 1) retired = device.service(0, 1);
    }
    return BigInt(value.value);
  },
  write(offset, value, width) {
    assert.equal(width, 4);
    assert.equal(offset % 4n, 0n);
    const byte = Number(offset);
    assert.ok(device.write(byte, 32, Number(BigInt.asUintN(32, value))).ok);
    if (byte === doorbell) posted = true;
  },
});
const installed = new Runtime.Hardware.Cpu.ZbinRuntime({ extraMappings: mappings }).loadExecutable(image);
const outcome = installed.core.runSlice(1000000);
assert.equal(outcome.kind, "halt", outcome.fault?.message);
assert.deepEqual(samples, [0, 1]);
assert.equal(retired, 1);
assert.equal(device.service(0, 1), 0);
assert.equal(installed.core.getRegister(0), 0n);
posted = false;
assert.deepEqual([...Queue.Hardware.Dma.lastToDevPayload()], Array.from({ length: 16 }, (_, i) => i + 1));
const negative = compileCheck('faults', [path.join(repo, 'Toolchain/fixtures/kabi-device-dma.obr'),
  ...['dmaid', 'dmaq', 'dmafault', 'dmadir'].map(name => path.join(driver, `${name}.obr`))], ['-I', driver, '-I', p.memory]);
const descriptors = Buffer.alloc(config.DescriptorBytes * 4);
const forbidden = Buffer.alloc(4, 0xa5);
device.mapRegion({ iova: 0x300000, length: descriptors.length, bytes: descriptors, toDev: true, fromDev: true });
device.mapRegion({ iova: 0x400000, length: forbidden.length, bytes: forbidden, toDev: true, fromDev: false });
let faults = 0;
let armed = false;
const mmio = mappings.at(-1);
const faultMap = { ...mmio,
  read(offset, width) {
    const value = mmio.read(offset, width);
    if (armed && Number(offset) === completed) {
      armed = false;
      assert.equal(value, 0n);
      device.service(0, 1);
      faults++;
    }
    return value;
  },
  write(offset, value, width) {
    assert.equal(width, 4);
    assert.equal(offset % 4n, 0n);
    assert.ok(device.write(Number(offset), 32, Number(BigInt.asUintN(32, value))).ok);
    if (Number(offset) === doorbell) armed = true;
  },
};
const probe = new Runtime.Hardware.Cpu.ZbinRuntime({ extraMappings: [faultMap,
  { kind: 'ram', start: 0x300000n, memory: descriptors, readable: true, writable: true, executable: false },
] }).loadExecutable(negative);
const faultResult = probe.core.runSlice(1000000);
assert.equal(faultResult.kind, 'halt', faultResult.fault?.message);
assert.equal(probe.core.getRegister(0), 0n, 'unmapped and wrong-direction descriptors must fail in hardware');
assert.equal(faults, 2);
assert.deepEqual(forbidden, Buffer.alloc(4, 0xa5));
const checks = Checks.Hardware.Dma.runDmaSelfCheck();
console.log(JSON.stringify({ samples, retired, bytes: 16, faults, r0: 0, cases: checks.cases }));
