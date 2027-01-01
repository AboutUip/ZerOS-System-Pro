# ZTrace 检测点清单（当前实现）

> 列出可定位的写入与采集入口；字段语义见 [Observability](./Observability.md)，未覆盖项见 [Coverage](./Coverage.md)。旧报告中的名字不自动成为当前检测点。

| 点 | 当前写入或读取位置 | 可核对的产物与限制 |
|---|---|---|
| 启动 | `Hardware/Debug/Host/BootTrace.ts`，页面与主板启动标记 | `__zerosBoot` / `boot.marks`；以实际出现的阶段为准 |
| Shell 回显、提示符、退出状态 | `Compiler/Debugger/Tools/ztrace.mjs`、`ztrace-completion.mjs`，复用 `Toolchain/terminal-browser-observe.mjs` 的只读网格 | `completion`、`exitCode`、`exitCodeSource`、`windows`、`failureStage`；不是 CPU 命令 span |
| 分发与装入 | `Hardware/Cpu/Bootstrap/CpuRuntime.ts` 的分发和装入点 | `Dispatch`；装入有父服务 span 才有 `Install/InstallEnd`。配对缺失时不估造队列或装入耗时 |
| 核心停机、任务诊断 | `Hardware/Motherboard/Seat/CpuSeat.ts`、`Hardware/Cpu/Host/PageCoreStop.ts` | `CoreStop`、现有 `stops` 快照；有任务诊断字时解码 `TaskWait/TaskExit/TaskSleep/TaskWake`，不是完整进程账本 |
| 失败 | `CpuRuntime.ts`、`Hardware/Debug/Host/DebugLog.ts` 和 `DebugSurface.ts` | `HostEvent fault`、`faults`；按窗口区分 boot/command。快照和源位置取实际字段 |
| 扩展口与帧 | `Hardware/Cpu/Host/CoreDispatch.ts`、`Hardware/Motherboard/Host/BoardDispatch.ts` | `Port/PortEnd`、`Exchange/ExchangeReply`、`Frame/FrameEnd`；页面发起的交换不强配父 span |
| GPU 与页面接帧 | `CpuRuntime.ts`、`Hardware/Gpu/Host/GpuDispatch.ts`、`Hardware/Display/Host/AcceptGpuFrame.ts` | `Gpu/GpuEnd`、`GpuStage/GpuPhase`、`HostEvent display`；GPU 阶段与页面帧边界分别读 |
| 页面键盘与指针 | `Hardware/Display/Host/PublishKeyboard.ts`、`PublishPointer.ts` | 页面侧 `Input`、`keyboard-page`、`pointer-page`；ZKP2/ZPP2 线格式分别投递，不承诺终端消费配对 |
| 输入环与游标 | `Hardware/Motherboard/Host/BoardDispatch.ts`、`Hardware/Input/Host/InputWirePublisher.ts`、`InputRingPage.ts` | PerfProbe `host-key`、`ring-key`、`guest-input` 等。游标推进不是 Shell 回显，旧 `KeyConsumed` 不能补足这条路径 |
| 工作线程与失败边界 | `Hardware/Diagnostics/Host/WorkerTrace.ts`、`BoardDispatch.ts`、`AcceptGpuFrame.ts` | `Worker`、`HostMessage`、`HostReject`；未挂页前的生命周期不会补记，拒绝不是完整传递回执 |
| 页计数 | `Hardware/Diagnostics/Host/TracePage.ts` | 实际 `Records/Pending/Dropped/Written/Overwritten/Rejected/Capacity/PageBytes/Audit`；不判命令完成 |
| 语料覆盖 | `Compiler/Debugger/Tools/ztrace-corpus.mjs`、`ztrace-corpus.json` | `corpus-summary.json` 与 `capture.json` 对照；少采、重复、无退出状态、超时、非零分开报告 |

只有满足配对前提时，才把报告的 `queue` 或 `wait spans` 当作对应记录间隔。`memory batches`、`instruction samples`、`process exits`、`input spans` 等报告段有数据才可解读，不因存在消费者或兼容枚举便列为现行采集保证。详见 [Coverage](./Coverage.md)。新增或删除写入点要同时核对报告、采集与覆盖说明。
