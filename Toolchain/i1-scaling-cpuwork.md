# I1 `cpuwork`（ZCP3 / ZKABI2）

`/bin/cpuwork <totalUnits> <workers> <unitInner> [ready]` 是可独立编译的普通客机命令。`workers` 是包括主线程在内的线程数（1–32），不接受旧核号列表。实例：

| 负载 | 参数 | 采样要求 |
|---|---|---|
| 标准短负载 | `112000 1 8`、`112000 4 8`、`112000 7 8` | 同一制品、等量计算；正式采样仍为 5 轮，每轮 5 次预热和 30 次计分 |
| 16 总核环境的旧绝对负载配置 | `112000 12 8` | 12 表示线程数；机器总核数和可用用户核需独立确认 |
| 后台非阻塞负载 | `840000 7 8 ready` | 清除隔离根中上一次 `/tmp/zcw.ready`；等本次标记后发出前台任务，并记录是否在后台结束前启动及完成 |

工作单元、混合算法和 32 位加法校验保持原样。余数依次分给前几个线程，主线程完成第一段；子线程用 `finish` 返回完整校验和，主线程 `join` 后再释放各自栈。`ready` 在所有子线程成功启动后写入并关闭；调用方以该文件作为协调点，使用完毕清理。创建部分失败时继续回收已启动线程；不确定的 `join` 或创建完成状态不提前释放可能仍在使用的栈，由进程退出兜底。任何失败都没有 `ok=1` 行。

`elapsed_ns` 用真实 ZKABI2 `clock` 的单调时钟，涵盖栈分配、建线程、计算、`join` 和释放；`ready` 模式也包含标记文件写入。`HOSTBEGIN` / `HOSTEND` 和各 worker 明细通过生产 stdout 输出；结果明细在计时窗口外。宿主若另外测量，保留独立的 `hostWallMs`；报告不可把夹具单宿主线程取时、后台模式的就绪点或逻辑调度轮次当作产品核级吞吐。输出的 `tid` 是线程号，`worker` 是分片编号，二者都不是核号。

当前用户态 ZKABI2 `thread` 接受入口、栈和参数，没有绑定指定 CPU 的参数。本入口也没有实际执行核的逐线程观测，所以 `coresObserved` 为 `null`。可用 `i1-scaling-cpuwork.mjs` 校验原始 stdout 的分片、线程号、逐片与合计校验和；它同时生成与分片数无关的结果 SHA-256。向 `i1-scaling-evaluator.mjs` 提供 `schema: "zeros.performance.i1-scaling-run/1"`、`workload: {"placement":"scheduler-managed"}`、`samples`（每项含 `workers`、`round`、`phase`、`status`、`exitCode`、`stdout`，可附 `hostWallMs`）。报告只给线程数诊断分位数，固定 1/4/7 核、16 总核绝对指标及非阻塞验收状态保持未签收。正式验收还需核放置和前后台重叠的独立产品证据。

在 `Byte/Source` 运行以下离线命令；产物放 `Byte/J`，不用构建或修改客根：

```powershell
$env:OBRC = (Resolve-Path ../C/bin/obrc.exe).Path
$env:ZEROS_M_TEST_TMP = (Resolve-Path ../J).Path
& $env:OBRC Toolchain/cpuwork.obr -I Compiler/ObrCompiler/lib -I ZerOS-PRO/Hardware/Memory -debug -o ../J/cpuwork.zbin
node --test Toolchain/cpuwork.test.mjs Toolchain/i1-scaling-evaluator.test.mjs
```

独立测试执行生产 ZBIN/ZCP3，并通过生产 ZKABI2 编解码检查服务请求；设备和调度边界由离线夹具接管，未运行浏览器或产品客根。真机输入观察已核对：`i1-input-latency-probe.mjs` 经 `i1-terminal-observe.mjs` 引入 H 的 `terminal-browser-observe.mjs::inspectGrid`。它按字节读取控制台目录、表项、行距和格子，仅在调用 `ReadKernel` 时换算成物理位地址；不修改共同 helper。
