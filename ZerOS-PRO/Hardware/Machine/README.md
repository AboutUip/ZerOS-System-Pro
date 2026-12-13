# MachineSpec：机器布局唯一事实源

`MachineSpec.json` 是这一份 ZerOS 机器布局的唯一输入。内存容量、CPU 地址宽度、
核槽、兼容尾区、编译器窗口、内核表尺寸、终端几何和任务窗口标定都从这里派生。

## 改布局的流程

1. 只改 `MachineSpec.json`。
2. 运行：

   ```sh
   node Toolchain/gen-machine-layout.mjs
   ```

3. 重新构建编译器（如果改了 `compiler` 段）：

   ```sh
   powershell -ExecutionPolicy Bypass -File Compiler/ObrCompiler/build.ps1 -NoTest
   ```

4. 重新构建客根：

   ```sh
   node ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs
   ```

5. 跑门禁：

   ```sh
   node Toolchain/gate.mjs --only 2,3
   ```

`build-guest.mjs` 会先跑 `gen-machine-layout.mjs --check`；生成物过期时直接失败，
不会把旧的 `kSlot` / `kCompatTail` / `kSpan` 编进客根。

## 生成物

| 文件 | 用途 |
| --- | --- |
| `ZerOS-PRO/Hardware/Machine/MachineLayout.generated.ts` | TypeScript 运行时（MemoryConfig / CpuConfig / KernelWindow / CoreDispatch / CpuRuntime） |
| `Compiler/ObrCompiler/src/codegen/Layout.generated.hpp` | C++ 编译器（Layout.hpp / Peephole.cpp） |
| `ZerOS-PRO/Kernel/Proc/task.obr` 的 `@generated` 标记块 | 内核 `kFloor/kSlot/kSpan/kSupervisor/kCompatTail/kCompilerSp/taskLimit/slotLimit/taskStride/tableBase` |
| `Compiler/ObrCompiler/lib/obr/sys/nas.obr` 的 `nas-hold` 块 | NAS 目录窗地址 |
| `ZerOS-PRO/Kernel/Font/font.obr` 的 `font-base` 块 | 字体表地址 |
| `ZerOS-PRO/Kernel/Test/suite.obr` 的 `suite-scratch` 块 | 自检暂存地址 |

**不要手改生成物。** 改 `MachineSpec.json`，再跑生成器。

八核启动用的是另一份输入：`MachineSpec.cores.json` 和 `BringupSpec.cores.json`。生成器是 `node Toolchain/gen-core-layout.mjs`。它只写 `MachineLayout.cores.generated.ts`、`ApBoot.cores.generated.ts` 和 `Layout.cores.generated.hpp`，不覆盖上面这套。

## 不变量

生成器在写入前会检查：

- `RamBits <= LineBits`；
- `MapEndBits + CompatTailBits == RamBits`；
- `CompatTailBits == CompatSpaceBytes × 8`；
- 映射区放得下 `FontFileOctetsMax`；
- 浅切块长不超过 Uint32；
- 编译器映像、映像暂存、任务表、VFS、终端格子和属性阵不越出各自窗口；
- `imageStageOrigin + imageStageBits` 不越过核心 4 的栈；
- NAS 目录窗在监督核槽尾。

`Toolchain/machine-layout.test.mjs` 还会验证：

- 改 RAM 不会改 `LineBits / SlotBits / Compiler* / Supervisor* / Window*`；
- 浅切块数由策略派生，不再和 `UnitCount` 绑死；
- `vfs.obr` / `console.obr` 的尺寸函数与 Spec 一致。

## 与 32 MiB 方案的关系

`MachineSpec.json` 现在仍保留每核 `slotBits = 32 MiB` 和 `window.bits = 512 KiB`
这两条官方标定。根除 32 MiB、全局池、段表和双调度路径的方案在
本地规划 `Window and Scheduler Eradication`（不交付），后续实施时再把
`window` 段替换成 `region` 策略。
