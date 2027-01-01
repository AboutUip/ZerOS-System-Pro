/**
 * 8 GiB 机器布局的启动窗口检查。
 *
 * KernelWindowCheck 是固件上电前跑的同一份检查；这里在 Node 里直接调用，
 * 校验映射区、任务池、VFS、终端、TrapCtl、AP 与 NAS 的物理边界。
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const options = {
  entryPoints: [path.resolve(here, "../ZerOS-PRO/Hardware/Cpu/Test/KernelWindowCheck.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
};
async function loadGate(plugins = []) {
  const { outputFiles } = await build({ ...options, plugins });
  const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
  return module.ZerOS.Hardware.Cpu.runKernelWindowCheck;
}
(await loadGate())();

const machineHeader = await fs.readFile(path.resolve(here, "../ZerOS-PRO/Kernel/Mm/machine.mr"), "utf8");
const layoutSource = await fs.readFile(path.resolve(here, "../ZerOS-PRO/Hardware/Machine/MachineLayout.generated.ts"), "utf8");
for (const name of ["SupervisorOrigin", "SupervisorSlotEnd", "ConsoleArenaEnd", "NasHold", "LoaderCacheOrigin"]) {
  const physical = layoutSource.match(new RegExp(`export const ${name}Bits = (\\d+);`));
  const supervisor = machineHeader.match(new RegExp(`const long Machine${name}Bytes = (\\d+)L;`));
  assert.ok(physical && supervisor, `${name} is exported at both boundaries`);
  assert.equal(BigInt(supervisor[1]) * 8n, BigInt(physical[1]), `${name} preserves the physical location`);
}

const badCacheOrigin = await loadGate([{
  name: "misplaced-loader-cache",
  setup(builder) {
    builder.onLoad({ filter: /MachineLayout\.generated\.ts$/ }, async ({ path: filename }) => {
      const source = await fs.readFile(filename, "utf8");
      const origin = /LoaderCacheOriginBits = (\d+);/;
      assert.match(source, origin);
      return { contents: source.replace(origin, (_, bits) => `LoaderCacheOriginBits = ${Number(bits) - 8};`), loader: "ts" };
    });
  },
}]);
assert.throws(badCacheOrigin, /装入缓存起点/);
for (const field of ['TaskEntryOffsetBytes','TaskEntryLimitBytes','TaskImageOffsetBytes','TaskWindowQuantumBytes','VmPageBytes']) {
  const ts = layoutSource.match(new RegExp(`export const ${field} = (\\d+);`));
  const obr = machineHeader.match(new RegExp(`const long Machine${field} = (\\d+)L;`));
  assert.ok(ts && obr, field);
  assert.equal(ts[1], obr[1]);
  const invalid = await loadGate([{name:'invalid-task-layout',setup(builder){
    builder.onLoad({filter:/MachineLayout\.generated\.ts$/},()=>({loader:'ts',
      contents:layoutSource.replace(ts[0],`export const ${field} = ${Number(ts[1])+1};`)}));
  }}]);
  assert.throws(invalid,/invalid task window/);
}
console.log("kernel-window: 8 GiB boot gate, staging collision and five invalid task/page layouts checked");
