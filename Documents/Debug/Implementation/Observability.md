# ZTrace 观测设施（当前实现）

> 实现说明，不是协议。采集步骤见 [Runbook](./Runbook.md)，实际写入点见 [Points](./Points.md)，历史约定见 [V1](./V1.md) 和 [V1.1](./V1.1.md)。

## 调试页与采集

页面按客卷的 `/boot/debug` 开关装卸诊断页。`ztrace.mjs` 在独立临时客根中启用调试，使用新浏览器、独立回环预览与 NAS；不要求修改安装源。页面通过 `ZerOSDebug.trace.report()`、`dump()`、`status()`、`clear()` 暴露文本、原始记录、计数和清理接口。相关实现为 `Hardware/Display/Host/PageHost.ts`、`Hardware/Debug/Host/DebugSurface.ts` 和 `Hardware/Diagnostics/Host/TracePage.ts`。

`TraceConfig.ts` 定义当前共享页 v4：1280 B 头部、每条记录 48 B。容量可随预算变化，以 `Capacity` 和 `PageBytes` 为准。各格以序号发布；未完成写入不能当作记录。记录含 `Op`、`Layer`、有符号 `Core`（宿主事件可为 −1）、会话起点后的微秒 `At`、`A0/A1` 及其高字、`Span/Parent` 和 64 位请求号。保留原始宽字段；不要把低字、核号、span 号当作任务身份。

`status()` 提供 `Records`、`Pending`、`Dropped`、`Written`、`Overwritten`、`Rejected`、`Capacity`、`PageBytes` 和 `Audit`。普通环满时覆盖旧记录；审计模式满时拒绝新记录。`Dropped` 包含覆盖和拒绝。`Pending` 只统计 trace 写入路径观察到的待回复服务，非完整系统调用账本，也不是 Shell 完成信号。页头字 8、15 已保留不用；现行接口没有提示符计数或上次 Shell 退出码。

## 命令与源码证据

- `ztrace` 以只读终端网格核对完整回显和可见提示符，再用独立随机标记读取 Shell `$?`。提示符可以紧跟无尾换行的输出。`completion=terminal-grid` 与 `exitCodeSource=shell-status` 要一起看；未验证的退出码保持空值。`exitEvents` 只记录实际出现的任务/进程退出事件，不能替代 Shell 状态。
- 现行 Shell 不发命令开始/结束 span。`windows.source=submit-to-visible-prompt` 是从提交到网格可见的外部时间上界，含显示和轮询；无配对 span 时 `commandMs` 为空。`At` 的时基与启动标记中的页面时间不是同一坐标，按各工具说明解读。
- `TraceReport.ts` 按实际事件生成段落；认识某个事件码、存在报告分支，均不证明现行路径有写入方。`Dispatch` 只有与调用记录按 span 配上才能计算排队；`Install` 只在有父服务 span 时记录。`other spans` 保留无命令父节点的观测，不补造因果。
- `stops` 和 `faults` 分别读取已有停机现场与失败记录；`ztrace` 区分启动与命令窗口。核、PC、寄存器、请求号、`HostStack/GuestStack` 或栈字节只在记录实际提供时使用。采样不是逐指令跟踪；不可用核号或时间邻近推定任务身份。
- 当次 ZBIN 的 `obr-zbin-debug 1` 侧车可由 `ztrace-zbin-map.mjs` 与映像核对后做 PC/行映射；重定位需实际 CODE 基址。页面 `loadTraceMaps` 仍有旧格式读取路径，它与离线 ZBIN 侧车不是同一接口。报告中的 `source maps` 状态不能证明目标程序已映射，也不能用旧表替代匹配校验。

## 输入与显示的可见边界

浏览器物理键和提交文本经 `PublishKeyboard.ts` 进入 ZKP2，指针经 `PublishPointer.ts` 进入 ZPP2。`BoardDispatch.ts` 把线格式交给主板输入发布器；用户态 `term` 通过 `obr::input` 监听并解码原始记录，再决定布局、快捷键和 PTY 写入。旧监督态 Break 桥及其 `6592` 共享字已退役，不是现行输入的配置或排错入口。

| 边界 | 现行可观察证据 | 不能推出 |
|---|---|---|
| 浏览器发布 | 键盘物理事件可有 `Input` / `HostEvent keyboard-page`；指针按下、松开、滚轮可有 `Input` / `pointer-page`；不是每条文本或移动记录都有同样的 trace | 主板已接收、应用已消费 |
| 主板与输入环 | 独立 PerfProbe 的 `page-key`、`host-key`、`ring-key`，以及 `InputRingPage.ts` 在键盘输入环消费游标变化时记录的 `guest-input` | 每条按键已被 term、Shell 或前台应用处理；不同记录层的编号不能自动视为同一身份 |
| 用户态与屏幕 | 只读终端网格可直接验收实际回显和提示符。帧探针有 `console-dirty`、`gpu-present`、`frame-present`、`host-frame`、`raf` 等标记 | 帧是指定按键的回显，或物理屏幕已显示 |

当前键盘没有 `KeyConsumed` 写入点；兼容报告的 `input spans` 与 perf 的 `guestMs` 仍查旧消费事件，不能用来承诺 ZKP2 的逐键消费时延。也不把 `pointer spans` 解析分支当作现行 ZPP2 到终端的配对证据。输入可靠性与网格观察应使用对应专项，不把缺失指标当作零。

PerfProbe 是独立诊断页。`ztrace-perf --probe` 请求快照，`--probe-mode event|counter|off` 选择模式；计数模式不写事件环，关闭模式不建探针页。容量、丢失、配对覆盖及空值以当前快照和报告为准。当前源码与命令复现入口见 [Runbook](./Runbook.md)。
