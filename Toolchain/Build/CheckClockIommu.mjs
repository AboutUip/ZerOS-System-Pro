/** 驱动验收入口：执行现有时钟客程序和 IOMMU 正负例，不改持久设备或旧采集。 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { paths } from "./Plan.mjs";

const root = paths(fileURLToPath(new URL("../../", import.meta.url)));
const hw = path.join(root.product, "Hardware");
const driver = path.join(root.product, "Kernel/Drv");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-clock-"));
try {
  const bundle = path.join(temp, "devices.mjs");
  await build({
    stdin: {
      contents: `export { ZerOS as Timer } from "./Cpu/Test/ClkDeadlineCheck";
        export { ZerOS as Iommu } from "./Iommu/Test/IommuSelfCheck";
        export { ZerOS as Combined } from "./Dma/Test/DmaIommuSelfCheck";`,
      resolveDir: hw,
    },
    platform: "node", bundle: true, format: "esm", outfile: bundle,
  });
  const image = path.join(temp, "clock");
  execFileSync(path.join(root.compiler, process.platform === "win32" ? "obrc.exe" : "obrc"), [
    path.join(hw, "Clock/Test/ClkDeadline.obr"), "--legacy", path.join(driver, "clk.obr"), path.join(driver, "clkdeadline.obr"),
    "-I", driver, "-I", root.memory, "-o", image,
  ], { stdio: "inherit" });
  globalThis.postMessage ??= () => {};
  const { Timer, Iommu, Combined } = await import(pathToFileURL(bundle));
  const clock = await Timer.Hardware.Cpu.runClkDeadlineCheck(fs.readFileSync(image));
  for (const key of ["pastDue", "cancelQuiet", "futureHeld", "futureQuiet", "offsetQuiet"]) {
    assert.equal(clock[key], true, key);
  }
  assert.equal(clock.rax, 0);
  assert.equal(clock.reads, 46);
  assert.equal(clock.writes, 9);
  const mapping = Iommu.Hardware.Iommu.runIommuSelfCheck();
  const dma = Combined.Hardware.Dma.runDmaIommuSelfCheck();
  console.log(JSON.stringify({ reads: clock.reads, writes: clock.writes, cancelQuiet: clock.cancelQuiet,
    rax: clock.rax, iommu: mapping.cases, dma: dma.cases }));
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
