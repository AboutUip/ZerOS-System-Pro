# 当前构建与协议能力清单

- [命令与制品](./CommandInventory.md)（[JSON](./CommandInventory.json)，`zeros.migration.command-inventory/2`）：实际客机与 ROM 构建计划、源文件摘要、安装路径与别名、暂存检查镜像、ZBIN kind 与编译器链接参数。命令入口与 ZTrace 语料按名称双向核对；各类非命令目标与应用入口、动态库清单、显式接线及制备要求交叉核对。源码选项是字面量，ZTrace 退出码是用例的预期值。I/O 块长专项门禁见 `Toolchain/command-stream-block.test.mjs`。
- [协议与能力](./OperationInventory.md)（[JSON](./OperationInventory.json)，`zeros.migration.operation-inventory/2`）：登记的活动 schema、配置、操作码、状态、功能接点、平台设备、库与驱动、命令以及协议消费者。登记消费者是源码中可定位的声明；字面引用和编入目标的引用分别列出。跨层功能和引用说明用于定位验收，不能替代整机运行证据。
- 协议退役依据来自 `Documents/Protocol/protocols.json` 的 tombstone 以及 ZKABI2 §3 的未登记服务拒绝规则。新能力先更新规范、登记表、schema 和反例，再接入消费者。`HistoricalHelpSamples.json` 保留为独立历史资料，生成清单和测试都不读取它。

构建计划、源文件、规范登记或语料变更后，在仓库根重生清单：

```sh
node Toolchain/command-inventory.mjs --write
node Toolchain/operation-inventory.mjs --write
```

只检查生成物与源是否一致时用 `--check`。完整验收入口会运行工具链回归（含两套清单和负变异）、隔离客根重建、整机启动和语言工具测试：

```sh
node Toolchain/gate.mjs
```
