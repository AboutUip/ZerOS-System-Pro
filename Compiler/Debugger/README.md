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
| [ztrace-scope-test.mjs](./Tools/ztrace-scope-test.mjs) | ztrace-scope 第 1 步自证：用旧卡死与修复后 capture 断言不制造误判 |
| [ztrace-scope-session-test.mjs](./Tools/ztrace-scope-session-test.mjs) | ztrace-scope 第 2 步自证：诊断字反解、任务图缺边、会话落盘/审计、动态切换、direct/core-attributed 分离 |
| [ztrace-perf.mjs](./Tools/ztrace-perf.mjs) | 程序性能入口：调用原 ztrace 抓 warmup/baseline/repeat，输出 `perf.txt`、`perf.json` 和原始 capture；每个样本独立会话，支持 `--profile deep` 生成并校验 `.debug` |
| [ztrace-perf-core.mjs](./Tools/ztrace-perf-core.mjs) | 性能归因纯函数：Command/Install/Svc/Exec/Insn/Port/CoreStop 窗口、阶段、指标、聚合和报告 |
| [ztrace-perf-image.mjs](./Tools/ztrace-perf-image.mjs) | ZPB1/ZNB1 头部、Guest 程序解析、临时 `obrc -debug -zap` 与哈希校验 |
| [ztrace-perf-test.mjs](./Tools/ztrace-perf-test.mjs) | 性能分析自证：合成 capture、窗口/背景排除、统计、镜像头和 `.debug` 解析 |

工具的前置、参数和输出说明见 `Documents/Debug/Implementation/Runbook.md`。性能入口不修改 `ztrace.mjs`；它是同目录兄弟 CLI，内部调用原采集器。

## 性能剖析（ztrace-perf）

`ztrace-perf` 是 ZTrace 的性能子产品线，回答“一个可执行程序的耗时到底在哪”，不是替代 `ztrace`：

```powershell
node Compiler\Debugger\Tools\ztrace-perf.mjs --program /bin/id --repeat 3 --profile deep
```

它把命令窗口拆成 shell/spawn/install/program/teardown，把 program 再分为 services/wait/display/residual，并报告：

- ZPB1 解释器或 ZNB1 原生、静态指令/字节、实际执行和静态/动态比；
- 目标核与内核核执行分离；同核共享时明确标 `shared-core`；
- 服务次数、排队、inclusive 时长、端口字节、目标核访存批次；
- `--profile deep` 用同源 `obrc -debug -zap` 重建目标，哈希一致才映射函数/源行；
- `--probe` 读取硬件 PerfProbe：`page-key → host-key → ring-key → guest → console-dirty → gpu-present → frame-present → host-frame → raf`，用于输入到显示分段；`--probe-mode counter` 只写计数，`--probe-mode off` 真正不建探针页；
- `--scenario <file>` 把场景交给 `ztrace --scenario`，用 CDP `Input.dispatchKeyEvent` 执行 `key/text/wait/mark`（软件注入；不是物理键盘）；示例见 `Tools/ztrace-perf-scenario-ed.json`；
- 多次样本的中位数/范围，无效样本和重试记录，以及自动候选结论（最多 E2）；
- `--compare` 对两份结果做噪声范围判断，差值不超过两边范围一半时标 `within-noise`。

入口不写 Root、不改内核、不改 `ztrace.mjs`。实现说明和验收证据见本地计划 `ZTrace-Perf`（不交付）。生产适用范围是低/中 trace 量且能回到提示符的程序；高输出/高采样导致的 `dropped`/超时样本会判 invalid 并重试，不伪造成功。

## 当前阶段

**ZTrace v1.1 已交付（2026-11-02，工作区基线）；v2 P4 进行中。**

- v1.1 合同：`Documents/Debug/Implementation/V1.1.md`
- 计划：本地计划（不交付）
- 入口条件摘要：`Documents/Debug/Roadmap.md` 第 5 节 G0–G7
- v1.1 运行入口是 `Compiler/Debugger/Tools/`；不迁移 Hardware 实现，不改 v1.1 CLI/schema。
