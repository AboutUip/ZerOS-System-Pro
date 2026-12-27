# MachineSpec：机器布局唯一事实源

`MachineSpec.json` 是这一份 ZerOS 机器布局的当前配置输入。内存容量、CPU 地址宽度、
核槽、兼容尾区、编译器窗口、内核表尺寸、终端几何和任务窗口标定都从这里派生。
`addressUnit` 明写地址线单位；当前是 `"bit"`，所以 `LineBits = 2^AddressBits`，
字节容量是 `LineBits / 8`。不要再靠字段名猜 bit 还是 byte。

## 三层职责

1. **协议不变量与平台合同**：`clock`、`irq`、`iommu`、`mmioAperture`、`entropy`、
   `devices`、地址区间不重叠、IOMMU 覆盖和 BringupSpec 兼容性由
   `Toolchain/spec-check.mjs` 按协议约束检查，不绑定某一档核数或内存大小。
2. **当前机器资源**：`MachineSpec.json` + `BringupSpec.json` 是当前构建配置；
   `Toolchain/gen-machine-layout.mjs` 派生运行时、编译器、内核和 NAS 常量。
3. **示例/回归配置**：`MachineProfiles.json` 只覆盖可变资源字段（1/4/7/8/16 核、
   768/1554 MiB 非整幂内存、4/8/16 GiB 等档位），每档都复制 `MachineSpec.json`
   后用真实 `spec-check.mjs` 验证；`MachineSpec.cores.json`（schema
   `zeros.machine.cores-profile/1`）是只保留核心拓扑字段的示例档，由
   `Toolchain/gen-core-layout.mjs` 生成 cores-only 常量，不再携带旧编译器/2 MiB 映像副本。

## 改布局的流程

1. 改 `MachineSpec.json`（当前资源）或 `MachineSpec.cores.json`（核心示例档）。
2. 运行：

   ```sh
   node Toolchain/gen-machine-layout.mjs
   node Toolchain/gen-core-layout.mjs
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
两个生成器都支持 `--check` 与 `--root=<repo>`，用于在临时根目录校验生成物和变异。

## 生成物

| 文件 | 用途 |
| --- | --- |
| `ZerOS-PRO/Hardware/Machine/MachineLayout.generated.ts` | TypeScript 运行时（MemoryConfig / CpuConfig / KernelWindow / CoreDispatch / CpuRuntime） |
| `ZerOS-PRO/Hardware/Machine/TrapCtl.generated.ts` | TrapCtl 字段位地址 |
| `ZerOS-PRO/Hardware/Machine/ApBoot.generated.ts` | AP 启动记录和 KCPU 布局 |
| `Compiler/ObrCompiler/src/codegen/Layout.generated.hpp` | C++ 编译器（Layout.hpp / Peephole.cpp） |
| `ZerOS-PRO/Kernel/Mm/machine.mr` | 内核全部 `Machine*` 标量布局常量 |
| `Compiler/ObrCompiler/lib/obr/sys/nas.obr` 的 `nas-hold` 块 | NAS 目录窗地址 |
| `ZerOS-PRO/Hardware/Machine/MachineLayout.cores.generated.ts` | 核心示例档布局（`CoreLayout`） |
| `ZerOS-PRO/Hardware/Machine/ApBoot.cores.generated.ts` | 核心示例档 AP 布局（`CoreApBoot`） |
| `Compiler/ObrCompiler/src/codegen/Layout.cores.generated.hpp` | 核心示例档 C++ 常量 |

**不要手改生成物。** 改 `MachineSpec.json` / `BringupSpec.json` 再跑主生成器；改
`MachineSpec.cores.json` / `BringupSpec.cores.json` 再跑 `node Toolchain/gen-core-layout.mjs`。
`MachineSpec.cores.json` 现在只保留 `schema/addressBits/coreCount/residentCore/
sandboxCore/sandboxMode/loaderCore/userCores/dataFloorBits/slotBits`，旧的 RAM 镜像、
`compiler.imageStageOctets=2 MiB` 副本和其它旧段已删除；旧的 `gen-p2b8-layout*` 入口不再存在。

## 不变量

生成器在写入前会检查：

- `RamBits <= LineBits`；
- `RamBytes <= LineBytes`，且 `LineBytes == LineBits / 8`；
- `MapEndBits + CompatTailBits == RamBits`；
- `CompatTailBits == CompatSpaceBytes × 8`；
- 映射区放得下 `FontFileOctetsMax`；
- 浅切块长不超过 Uint32；
- 编译器映像、任务表、VFS 和控制台动态区不越出各自窗口；
- 映像暂存独占任务池起点，至少容纳 64 MiB 有效映像矩阵，`imageStageOriginBits + imageStageBits + imageStageScratchBits + loaderCacheBits <= taskPoolLimitBits`；装入缓存使用独立 `loaderCacheOriginBits` 区域，不再借用监督核槽尾；
- 任务池可用起点接在映像暂存与名字暂存之后，不把暂存区分配给终端；
- NAS 目录窗留在监督核槽尾，不与用户映像暂存重叠。

`MachineSpec.json` 同时是设备与平台不变量的唯一事实源：`clock`、`irq`、`iommu`、
`mmioAperture`、`entropy`、`devices` 与资源布局一起校验。`Toolchain/spec-check.mjs`
检查字段契约、地址区间不重叠、IOMMU 覆盖和 BringupSpec 兼容性，不读取已删除的旧 v2 草案，
也不把核数、内存大小或旧固定页表预算写死成唯一模型。改资源组合时可运行
`node Toolchain/spec-check.mjs --spec=<file>` 验证该档；`Toolchain/capacity-profile.test.mjs`
逐档实测 `MachineProfiles.json` 的 1/4/7/8/16 核和非整幂 768/1554 MiB 配置，并真实调用
`spec-check.mjs` 接受每一档。

`Toolchain/machine-layout.test.mjs` 还会验证：

- 改 RAM 不会改 `LineBits / SlotBits / Compiler* / Supervisor* / Window*`；
- 浅切块数由策略派生，不再和 `UnitCount` 绑死；
- `vfs.obr` / `console.obr` 的尺寸函数与 Spec 一致。

`Toolchain/machine-source.test.mjs`（接入 `npm test`）验证：

- 3 份主布局生成物（TS/内核/C++）的 spec hash、`RamBytes/CoreCount` 与派生值一致，
  TrapCtl/ApBoot 的 BringupSpec hash 与字段一致，`nas.obr` 的 nas-hold 值与派生一致；
- 9 份生成物逐一改一个值都会被 `--check --root=<tmp>` 判为 stale，删除生成物会失败，
  `--write --root=<tmp>` 可逐字节恢复；
- 4 类输入文件（`MachineSpec.json`、`BringupSpec.json`、`MachineSpec.cores.json`、
  `BringupSpec.cores.json`）的有效变更会触发 stale，无效变更（RAM 超过地址线、
  TrapCtl 字段重叠、loaderCore 越界、maxAps 不一致）会被拒绝；
- 旧 v2 草案、`gen-p2b8-layout*` 和核心示例档中的旧 2 MiB 映像字段不存在。

## 与 32 MiB 方案的关系

`MachineSpec.json` 现在仍保留每核 `slotBits = 32 MiB` 和 `window.bits = 512 KiB`
这两条官方标定。根除 32 MiB、全局池、段表和双调度路径的方案在
本地规划 `Window and Scheduler Eradication`（不交付），后续实施时再把
`window` 段替换成 `region` 策略。
