# 迁移归档 · 旧操作/系统调用/启动故障路径/库/设备/命令选项

本目录是 A1-operation-inventory 的迁移归档。机器源为
[`OperationInventory.json`](./OperationInventory.json)（schema
`zeros.migration.operation-inventory/1`），可读摘要为
[`OperationInventory.md`](./OperationInventory.md)。

## 归档规则

每个旧条目必须落入以下三类之一，判定与证据均在 JSON 条目内：

- `new-operation`：映射到当前活跃协议登记的操作（`newOperations` 必须能在
  `Documents/Protocol/PhysicalHardware/**` schema 表或活跃协议 ID 中解析）。
- `guest-combination`：由当前新操作组合实现（`composedOf` 必须非空且全部可解析），
  不应复活旧编号或旧协议专用快路径。
- `explicit-cancel`：旧条目显式取消，必须携带 `productSignoff`
  （`record` / `owner` / `date` / 说明）。旧协议 tombstone 的签收来自
  `Documents/Protocol/protocols.json#tombstones/<id>`；未实现旧内核服务调用点按
  `Documents/Protocol/PhysicalHardware/Cpu/ZKABI2.md §3` 取消。

缺能力时必须先补协议正文、Registry/Index、schema 与反例，再开发对应新操作；
当前归档没有未登记的 `missingCapabilities`。登记表 `consumers` 与源码引用只是
接点，不代表运行时实现完成。

## 覆盖范围与守卫

- 21 个 withdrawn 协议 → 后继活跃协议；
- 239 项当前新协议操作（54 CPU 指令、10 Draw/计算、56 KABI 系统调用、
  18 状态、101 设备/端点操作）；
- 88 个旧 `SyscallNo` 枚举、45 个旧内核服务号、52 处未实现旧服务调用点；
- 12 条引导/故障路径、506 个活动库/驱动制品、62 个 legacy userland 副本；
- 1 个平台设备（`trng0`）、20 个协议端点；
- 188 条命令及 1386 个命令选项字面量（全部绑定 `ztrace-corpus.json`）；
- 20 个协议的登记消费者、源码 ID 引用与构建源消费者；
- 构建守卫：226 个构建目标的 355 个源文件中旧协议 ID 命中 0、legacy userland
  副本命中 0，`Resource/User` 历史副本不进入构建。

## E2 命令与构建制品归档

`CommandInventory.json`（schema `zeros.migration.command-inventory/1`）与
`CommandInventory.md` 是 E2-command-inventory 的归档：

- 实际构建清单来自 `Toolchain/Build/Plan.mjs` 的 `guestTargets`：226 个 target、
  355 个源文件；`Resource/Bin` 源树共 204 个文件，其中源文件 202 个
  （195 `.obr` + 7 `.mr`，另有 2 个非源文件），对应 188 条命令（命令数 != 源文件数）。
- 旧 176 项帮助样本快照在 `HistoricalHelpSamples.json`（全部匹配当前命令；
  新增 12 条命令单列）。
- 每个 target 记录调用者、链接方式、选项（188 命令共 1386 个字面量）、输出、状态、
  边界与业务正例/负例；命令正例绑定 `ztrace-corpus.json`，负例记录未知选项非零探针
  契约；非命令制品引用构建/装载/CTest 门禁。
- L02 块长扫描：202 份 Bin 源直接 I/O 固定 `4096L` 命中 0，`obr::proc::ioOctets()`
  统一为 262144；语义 4096 事实与 `dd` 记录块长边界单列。

```sh
node Toolchain/command-inventory.mjs --write
node Toolchain/command-inventory.mjs --check
node Toolchain/command-inventory.test.mjs
```

## 复现

```sh
node Toolchain/operation-inventory.mjs --write   # 重新生成归档
node Toolchain/operation-inventory.mjs --check   # 生成物必须与源一致
node Toolchain/operation-inventory.test.mjs      # 结构、完整性、负变异、stale 检测
```
