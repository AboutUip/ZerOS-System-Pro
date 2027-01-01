# MachineSpec：机器布局唯一事实源

`MachineSpec.json` 是这一份 ZerOS 机器布局的当前配置输入。内存容量、CPU 地址宽度、
核槽、内核表尺寸、动态区容量、映像暂存及任务窗口都从这里派生。
`addressUnit` 明写地址线单位；当前是 `"bit"`，所以 `LineBits = 2^AddressBits`，
字节容量是 `LineBits / 8`。这是物理总线的建模单位。ZCP3 监督可见的 `[0, LineBytes)`
映射、ZBIN 安装、任务窗口和 ZKABI2 向量均用字节坐标；物理桥在接入位总线时换算。
Obr 内核直接取 `MachineRamBytes` 等字节常量，结构体 `sizeof/offsetof` 的位数另行换算。

## 三层职责

1. **协议不变量与平台合同**：`clock`、`irq`、`iommu`、`mmioAperture`、`entropy`、
   `devices`、地址区间不重叠、IOMMU 覆盖和 BringupSpec 兼容性由
   `Toolchain/spec-check.mjs` 按协议约束检查，不绑定某一档核数或内存大小。
2. **当前机器资源**：`MachineSpec.json` + `BringupSpec.json` 是当前构建配置；
   `Toolchain/gen-machine-layout.mjs` 派生运行时、内核和 NAS 常量。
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

3. 重新构建独立客根：

   ```sh
    node ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs --root <isolated-root>
   ```

4. 跑门禁：

   ```sh
   node Toolchain/gate.mjs --only 2,3
   ```

`build-guest.mjs` 会先跑 `gen-machine-layout.mjs --check`；生成物过期时直接失败，
避免 CPU 与内核采用不同版本的任务窗口。
两个生成器都支持 `--check` 与 `--root=<repo>`，用于在临时根目录校验生成物和变异。

## 生成物

| 文件 | 用途 |
| --- | --- |
| `ZerOS-PRO/Hardware/Machine/MachineLayout.generated.ts` | TypeScript 运行时（MemoryConfig / CpuConfig / KernelWindow / CoreDispatch / CpuRuntime） |
| `ZerOS-PRO/Hardware/Machine/TrapCtl.generated.ts` | TrapCtl 字节布局及物理总线派生量 |
| `ZerOS-PRO/Hardware/Machine/ApBoot.generated.ts` | AP 启动记录和 KCPU 布局 |
| `ZerOS-PRO/Kernel/Mm/machine.mr` | 内核全部 `Machine*` 标量布局常量 |
| `Compiler/ObrCompiler/lib/obr/sys/nas.obr` 的 `nas-hold` 块 | NAS 目录窗地址 |
| `ZerOS-PRO/Hardware/Machine/MachineLayout.cores.generated.ts` | 核心示例档布局（`CoreLayout`） |
| `ZerOS-PRO/Hardware/Machine/ApBoot.cores.generated.ts` | 核心示例档 AP 布局（`CoreApBoot`） |

**不要手改生成物。** 改 `MachineSpec.json` / `BringupSpec.json` 再跑主生成器；改
`MachineSpec.cores.json` / `BringupSpec.cores.json` 再跑 `node Toolchain/gen-core-layout.mjs`。
`MachineSpec.cores.json` 现在只保留 `schema/addressBits/coreCount/residentCore/
sandboxCore/sandboxMode/loaderCore/userCores/dataFloorBits/slotBits`，旧的 RAM 镜像、
映像暂存副本和其它旧段已删除。

## 不变量

生成器在写入前会检查：

- `RamBits <= LineBits`；
- `RamBytes <= LineBytes`，且 `LineBytes == LineBits / 8`；
- `TaskPoolLimitBits == RamBits`，文件映射止于 `MapArenaEndBits == TaskPoolOriginBits`；
- 入口保留区、Wire 镜像起点和映像起点有序，最小分配量子按页对齐；
- 映射区放得下 `FontFileOctetsMax`；
- 浅切块长不超过 Uint32；
- 任务表、VFS 和内核动态区位于监督槽内，动态区由 `kernel.arenaBytes` 限定，末端在 TrapCtl 之前；
- 映像暂存、名称暂存和装入缓存各自保留；内核按生成的字节起点和跨度装入，不把这些区域分配给普通任务；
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

- 改 RAM 不会改地址宽度、核槽距、任务窗口内偏移和监督数据区；
- 浅切块数由策略派生，不再和 `UnitCount` 绑死；
- `vfs.obr` / `console.obr` 的尺寸函数与 Spec 一致。

`Toolchain/machine-source.test.mjs`（接入 `npm test`）验证：

- 主布局生成物（TS/内核）的 spec hash、`RamBytes/CoreCount` 与派生值一致，
  TrapCtl/ApBoot 的 BringupSpec hash 与字段一致，`nas.obr` 的 nas-hold 值与派生一致；
- 7 份生成物逐一改一个值都会被 `--check --root=<tmp>` 判为 stale，删除生成物会失败，
  `--write --root=<tmp>` 可逐字节恢复；
- 4 类输入文件（`MachineSpec.json`、`BringupSpec.json`、`MachineSpec.cores.json`、
  `BringupSpec.cores.json`）的有效变更会触发 stale，无效变更（RAM 超过地址线、
  TrapCtl 字段重叠、loaderCore 越界、maxAps 不一致）会被拒绝；
- 旧 v2 草案、`gen-p2b8-layout*` 和核心示例档中的旧 2 MiB 映像字段不存在。

## 机器槽与进程窗口

机器槽与监督保留区属于机器配置。受管进程的 `bound` 窗口按装载映像及依赖分配，
由内核以字节起点和跨度交给 CPU；不能从核心编号推算进程地址。进程没有运行时，
调度器可以保存其执行上下文；下一次换入复用该进程的窗口。参见[固件与 CPU 交接](../../Boot/README.md)。

`taskWindow` 的四个数都是字节，偏移相对于任务 `bound` 起点，终点不包含在区间中：

| 字段 | 默认值 | 用途 |
|---|---:|---|
| `entryOffsetBytes` | 1 MiB | 内核构造入口块的起点，保留五字头、绑定和变长参数/环境向量 |
| `entryLimitBytes` | 2 MiB | OS 47 只读快照的上界，也是打包 Wire 镜像允许的最小偏移 |
| `imageOffsetBytes` | 4 MiB | 初始 ZBIN 布局起点，节对齐按实际绝对地址计算 |
| `quantumBytes` | 8 MiB | 预留按量子向上取整，容量按缓存之后到 RAM 末端的完整量子数计算 |

初始预留只覆盖前缀、主映像、保护页、栈和依赖闭包。OS 49 的匿名虚拟范围单独计费。
Wire 只对窗口内且不碰入口保留区、设备或在途授权的完整范围使用直接镜像。高虚址、冲突或引用
只读入口的请求在窗口内寻找空闲物理区间，仅复制已授权内容并重写镜像中的指针，回传按原始授权和有效长度执行。
`kernel.imageStageOctets` 与 `kernel.imageBudgetOctets` 分别定义暂存和有效映像预算，均为 64 MiB。
