/**
 * MMIO 窗口与 8 GiB RAM 的边界检查。
 *
 * 设备 BAR 必须整体落在 RAM 之外、地址线之内；否则 36 位升到 37 位后
 * 原来的 3.5 GiB 窗口会掉进物理内存。
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as MachineRoot } from "../Machine/MachineLayout.generated";
      import { ZerOS as IommuConfig } from "../Iommu/Config/IommuConfig";
      import { ZerOS as EntropyConfig } from "../Entropy/Config/EntropyConfig";
      import { ZerOS as ClockWindow } from "../Clock/Config/ClockWindow";
      import { ZerOS as DmaWindow } from "../Dma/Config/DmaWindow";
      import { ZerOS as IommuWindow } from "../Iommu/Config/IommuWindow";
      import { ZerOS as Zxd2Window } from "../Expansion/Config/Zxd2Window";
      export const Machine = MachineRoot.Hardware.Machine;
      export const Aperture = IommuConfig.Hardware.Iommu;
      export const Bars = {
        entropy: EntropyConfig.Hardware.Entropy.BarBaseBytes,
        clock: ClockWindow.Hardware.Clock.BarBaseBytes,
        dma: DmaWindow.Hardware.Dma.BarBaseBytes,
        iommu: IommuWindow.Hardware.Iommu.BarBaseBytes,
        zxd2: Zxd2Window.Hardware.Expansion.BarBaseBytes,
      };`,
    resolveDir: path.resolve(here, "../ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "mmio-aperture-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { Machine, Aperture, Bars } = module;

assert.equal(Machine.RamBytes, 8 * 1024 ** 3);
assert.equal(Machine.LineBytes, 16 * 1024 ** 3);
assert.ok(Aperture.ApertureBase >= Machine.RamBytes, "MMIO 窗口必须在 RAM 之上");
const apertureEnd = Aperture.ApertureBase + Aperture.ApertureBytes;
assert.ok(apertureEnd <= Machine.LineBytes, "MMIO 窗口必须在地址线之内");
for (const [name, base] of Object.entries(Bars)) {
  assert.ok(base >= Aperture.ApertureBase && base < apertureEnd, `${name} BAR 必须在 MMIO 窗口内`);
}
console.log(`mmio-aperture: RAM ${Machine.RamBytes / 1024 ** 3} GiB, aperture ${Aperture.ApertureBase / 1024 ** 3} GiB`);
