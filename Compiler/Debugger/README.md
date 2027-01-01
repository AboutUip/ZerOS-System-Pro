# ZTrace Debugger

本目录是 ZerOS 调试器的独立工程目录，和 `ObrCompiler`、`Installer`、[ObrLanguageTools](../ObrLanguageTools/README.md) 并列。

## 名称

- 产品名：**ZTrace**
- 命令行：`ztrace`
- 采集 schema：**v1.1 使用 `zeros.ztrace.capture/2`**；v1.0 的 `/1` 仍可读
- 后续可视化层如需独立品牌，可用 `ZTrace Studio`；运行时记录器可用 `ZTrace Recorder`

选择 `ZTrace` 是为了延续现有 `ztrace.mjs`、capture schema 和文档，不在 v2 前制造改名成本。

## 边界

- 必须运行在客程序、宿主 trace 页或硬件线程内的实现，继续留在 `ZerOS-PRO/Hardware/Diagnostics/`，不迁入本目录。
- 本目录只承载调试器自身的工具、格式、CLI、查看器、测试和文档。
- v1.1 工具已统一放在 `Compiler/Debugger/Tools/`；本目录是唯一工具入口。

## 工具

| 工具 | 回答 |
|------|------|
| [ztrace.mjs](./Tools/ztrace.mjs) | 从预览页抓取启动报告和逐条命令的原始 trace，输出 `capture.json`、`report.txt`、`capture.log`；按提示符事件判断命令完成 |
| [ztrace-check.mjs](./Tools/ztrace-check.mjs) | 校验 `capture.json` 的 schema、命令 status、report、raw entries 和停机快照字段 |
| [ztrace-corpus.json](./Tools/ztrace-corpus.json) / [ztrace-corpus.mjs](./Tools/ztrace-corpus.mjs) | 171 条 `/bin` 命令的全量完成语料、进程级硬超时和逐条汇总 |
| [ztrace-diff.mjs](./Tools/ztrace-diff.mjs) | 对比两份 capture 的结构、事件码、报告段落和停机签名；`--check` 用作门禁 |
| [ztrace-gate.mjs](./Tools/ztrace-gate.mjs) | 组合结构校验、特性段、语料覆盖和可选基线 diff |
| [ztrace-sched-gate.mjs](./Tools/ztrace-sched-gate.mjs) | 调度门禁：检出客调用已交出却没有回复、监督核随后消失的卡死 |
| [ztrace-scope.mjs](./Tools/ztrace-scope.mjs) | ObservationScope 工具侧第 1/2 步：按观测域筛选 capture（窗口/core/op/service/pid/At/span），svc 配对判读，命名 scope 会话（定义/激活/停用/审计日志）与任务域动态成员；`--out-file` 写 UTF-8 + BOM 报告；只读，不改产品 |
| [ztrace-scope-test.mjs](./Tools/ztrace-scope-test.mjs) | ZKABI2 调用配对、跨命令隔离、故障窗口和 PID 筛选 |
| [ztrace-scope-session-test.mjs](./Tools/ztrace-scope-session-test.mjs) | ztrace-scope 第 2 步自证：诊断字反解、任务图缺边、会话落盘/审计、动态切换、direct/core-attributed 分离 |
| [ztrace-perf.mjs](./Tools/ztrace-perf.mjs) | 程序性能入口：调用 ztrace 抓 warmup/baseline/repeat，输出 `perf.txt`、`perf.json` 和原始 capture；每个样本独立会话 |
| [ztrace-perf-core.mjs](./Tools/ztrace-perf-core.mjs) | 性能归因纯函数：Command/Install/Svc/Exec/Insn/Port/CoreStop 窗口、阶段、指标、聚合和报告 |
| [ztrace-perf-image.mjs](./Tools/ztrace-perf-image.mjs) | ZBIN 映像检查、ZCP3 静态指令统计、调试侧车校验与 PC 定位 |
| [ztrace-zbin-map.mjs](./Tools/ztrace-zbin-map.mjs) | 离线查看程序或共享库的段、符号、反汇编、源码行和错误栈 |
| [ztrace-perf-test.mjs](./Tools/ztrace-perf-test.mjs) | 编译器生成的可执行程序和共享库、映像/侧车失配、ZCP3 实际故障 PC、窗口归因和性能统计 |

工具的前置、参数和输出见 [ZTrace 运行手册](../../Documents/Debug/Implementation/Runbook.md)。`ztrace`、`ztrace-perf` 和 `ztrace-corpus` 读取同一个 `ZEROS_GUEST_ROOT`；应使预览使用的 NAS 指向同一个客根。语料 runner 会写测试文件，要求显式设置隔离客根。

## 性能剖析（ztrace-perf）

`ztrace-perf` 是 ZTrace 的性能子产品线，回答“一个可执行程序的耗时到底在哪”，不是替代 `ztrace`：

```powershell
node Compiler\Debugger\Tools\ztrace-perf.mjs --program /bin/id --repeat 3 --profile deep
```

它把命令窗口拆成 shell/spawn/install/program/teardown，把 program 再分为 services/wait/display/residual，并报告：

- ZBIN 类型、ZCP3 CODE 字节数、静态指令及助记符计数；运行时有 `Exec` 时报告执行计数；
- 目标核与内核核执行分离；同核共享时明确标 `shared-core`；
- 服务次数、排队、inclusive 时长、端口字节、目标核访存批次；
- 两种 profile 都读取目标旁的 `.debug`，也可用 `--map` 指定；用原始 `obrc -debug` 产物。侧车版本、映像类型、CODE 长度或 CODE 哈希不一致时拒绝。`--profile deep` 增加基线样本；
- `--code-base` 提供实际 CODE 装载字节地址。只有落在 CODE 内且 16 字节对齐的 `Insn.A0` PC 才映射；缺采样或装载数据时，报告标注限制；
- `--probe` 读取硬件 PerfProbe：`page-key → host-key → ring-key → guest → console-dirty → gpu-present → frame-present → host-frame → raf`，用于输入到显示分段；`--probe-mode counter` 只写计数，`--probe-mode off` 真正不建探针页；
- `--scenario <file>` 把场景交给 `ztrace --scenario`，用 CDP `Input.dispatchKeyEvent` 执行 `key/text/wait/mark`（软件注入；不是物理键盘）；示例见 `Tools/ztrace-perf-scenario-ed.json`；
- 多次样本的中位数/范围，无效样本和重试记录，以及自动候选结论（最多 E2）；
- `--compare` 对两份结果做噪声范围判断，差值不超过两边范围一半时标 `within-noise`。

性能脚本适用于低/中 trace 量且能回到提示符的程序；高输出、高采样导致的 `dropped` 或超时样本会判为无效并重试。

## 离线定位

```powershell
node Compiler/Debugger/Tools/ztrace-zbin-map.mjs view $image --debug "$image.debug"
node Compiler/Debugger/Tools/ztrace-zbin-map.mjs line --image $image --debug "$image.debug" --line 2
node Compiler/Debugger/Tools/ztrace-zbin-map.mjs stack --image $image --debug "$image.debug" --code-base $base --pc $faultPc --pc $callerPc
```

`$image` 是 `obrc -debug` 的输出。`line` 返回侧车坐标；`stack` 按输入顺序映射已收集的运行时 PC，不负责展开栈。`$base` 取对应模块运行时 CODE 映射起点，不是入口 PC。跨模块的帧分别用对应程序或共享库映像定位。

## 当前阶段

**ZTrace v1.1 已交付（2026-11-02，工作区基线）；v2 P4 进行中。**

- v1.1 合同：`Documents/Debug/Implementation/V1.1.md`
- 计划：本地计划（不交付）
- 入口条件摘要：`Documents/Debug/Roadmap.md` 第 5 节 G0–G7
- v1.1 运行入口是 `Compiler/Debugger/Tools/`；不迁移 Hardware 实现，不改 v1.1 CLI/schema。
