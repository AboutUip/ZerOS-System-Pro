/**
 * 在隔离总线上运行真正的 Obr 提交/取回代码。设备映射引用执行器使用的同一段内存；
 * 不向驱动写答案，不建第二棵 IOMMU 表，不改变已启动系统的 MMIO 状态。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { paths } from "./Plan.mjs";

const p = paths(fileURLToPath(new URL("../../", import.meta.url)));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-dma-"));
const driver = path.join(p.product, "Kernel/Drv");
const hw = path.join(p.product, "Hardware");
try {
  const file = path.join(temp, "transfer");
  execFileSync(path.join(p.compiler, process.platform === "win32" ? "obrc.exe" : "obrc"), [
    path.join(hw, "Dma/Test/Transfer.obr"),
    "--legacy",
    ...["dmaid", "dmaq", "dmacopy"].map(name => path.join(driver, name + ".obr")),
    "-I", driver, "-I", p.memory, "-o", file,
  ], { stdio: "inherit" });
  const bundle = path.join(temp, "bus.mjs");
  await build({
    stdin: {
      contents: `export { ZerOS as Cpu } from "./Cpu/Native/NativeRun";
        export { ZerOS as State } from "./Cpu/Structure/NativeState";
        export { ZerOS as Gate } from "./Cpu/Native/DmaGate";
        export { ZerOS as Device } from "./Dma/Host/DmaDevice";
        export { ZerOS as Window } from "./Dma/Config/DmaWindow";
        export { ZerOS as Cfg } from "./Dma/Config/DmaConfig";
        export { ZerOS as Reg } from "./Dma/Enum/DmaRegister";
        export { ZerOS as Queue } from "./Dma/Host/DmaQueue";
        export { ZerOS as Checks } from "./Dma/Test/DmaSelfCheck";`,
      resolveDir: hw,
    },
    platform: "node", bundle: true, format: "esm", outfile: bundle,
  });
  const { Cpu, State, Gate, Device, Window, Cfg, Reg, Queue, Checks } = await import(pathToFileURL(bundle));
  const cpu = Cpu.Hardware.Cpu;
  const device = Device.Hardware.Dma.createDmaDevice();
  const gate = Gate.Hardware.Cpu.createDmaGate();
  const base = Window.Hardware.Dma.BarBaseBytes;
  const config = Cfg.Hardware.Dma;
  const completed = config.RegBlockOffset + Reg.Hardware.Dma.DmaRegister.Completed;
  const ram = new Uint8Array(32 * 1024 * 1024);
  const image = fs.readFileSync(file);
  assert.equal(image.toString("ascii", 0, 4), "ZNB1");
  ram.set(image);
  const ring = 0x100000, payload = 0x200000;
  for (const [iova, length, fromDev] of [[ring, config.DescriptorBytes * 4, true], [payload, 16, false]]) {
    device.mapRegion({ iova, length, bytes: ram.subarray(iova, iova + length), toDev: true, fromDev });
  }
  const state = State.Hardware.Cpu.freshNativeState(96n);
  const port = {
    limitBit: 1n << 48n,
    load(bit) {
      const offset = Number(bit / 8n);
      assert.ok(offset >= 0 && offset < ram.length);
      return ram[offset];
    },
    store(bit, value) {
      const offset = Number(bit / 8n);
      assert.ok(offset >= 0 && offset < ram.length);
      ram[offset] = value;
    },
    loadWide: (bit, count) => gate.loadWide(bit, count),
    storeWide: (bit, count, value) => gate.storeWide(bit, count, value),
  };
  let posted = false, retired = 0, halted = false;
  const samples = [];
  for (let step = 0; step < 1000000; step++) {
    try {
      const result = cpu.stepNative(state, port);
      if (result === "halt") { halted = true; break; }
      assert.equal(result, "cont", cpu.nativeFaultDetail());
    } catch (error) {
      if (!cpu.isNativeMiss(error) || !gate.claims(error.bit)) throw error;
      const ok = await gate.finish(error.bit, async (address, length) => {
        assert.equal(length, 4);
        const offset = Number(address / 8n) - base;
        const value = device.read(offset, 32);
        assert.ok(value.ok);
        const bytes = new Uint8Array(4);
        new DataView(bytes.buffer).setUint32(0, value.value, true);
        if (posted && offset === completed) {
          samples.push(value.value);
          // 先锁存门铃后的计数，再让设备跑一拍。重试必须使用锁存值，不能重读。
          if (samples.length === 1) retired = device.service(0, 1);
        }
        return bytes;
      }, async (address, bytes) => {
        const offset = Number(address / 8n) - base;
        assert.equal(bytes.length, 4);
        const value = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true);
        assert.ok(device.write(offset, 32, value).ok);
        if (offset === config.RegBlockOffset + config.RegBlockSizeBytes) posted = true;
      });
      assert.ok(ok);
    }
  }
  assert.ok(halted);
  assert.deepEqual(samples, [0, 1]);
  assert.equal(retired, 1);
  assert.equal(device.service(0, 1), 0);
  assert.equal(state.reg[0], 0n);
  assert.deepEqual([...Queue.Hardware.Dma.lastToDevPayload()], Array.from({ length: 16 }, (_, i) => i + 1));
  const checks = Checks.Hardware.Dma.runDmaSelfCheck();
  console.log(JSON.stringify({ samples, retired, bytes: 16, rax: Number(state.reg[0]), cases: checks.cases }));
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
