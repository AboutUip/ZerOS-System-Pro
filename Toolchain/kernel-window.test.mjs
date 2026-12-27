/**
 * 8 GiB 机器布局的启动窗口检查。
 *
 * KernelWindowCheck 是固件上电前跑的同一份检查；这里在 Node 里直接调用，
 * 证明 RAM 抬到 8 GiB 后映射区、任务池、VFS、终端和编译器栈仍不相交。
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const { outputFiles } = await build({
  entryPoints: [path.resolve(here, "../ZerOS-PRO/Hardware/Cpu/Test/KernelWindowCheck.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
module.ZerOS.Hardware.Cpu.runKernelWindowCheck();
console.log("kernel-window: 8 GiB layout ok");
